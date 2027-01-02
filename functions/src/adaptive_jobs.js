/**
 * Complete per-location backend pipeline for CYBER WEATHER (runs even when app is closed):
 *
 *   1. runMultiSourceIngest (hourly `15 * * * *`):
 *      - Reads active rounded user locations (0.1° grid, deduplicated; fallback to STATIONS_20 only if none saved)
 *      - Fetches all applicable independent weather API adapters per location
 *      - Stores EVERY API forecast + EVERY combined aggregate forecast IMMUTABLY (never overwrites!)
 *        with locationId, issuedEpochSec, validEpochSec, modelVersionId, effectiveWeights, biasesApplied
 *
 *   2. runHourlyVerificationJob (hourly `45 * * * *`):
 *      - Fetches real observations from the nearest weather station (METAR) per rounded location
 *      - Evaluates expired forecasts (validEpochSec <= nowEpochSec)
 *      - Writes an immutable receipt in `evaluations_server/{forecastDocId}` so the EXACT SAME
 *        forecast is NEVER evaluated twice (while keeping forecast docs untouched)
 *      - Classifies weatherRegime from real observation & saves errors permanently to `errors_server`
 *
 *   3. runDailyLearningAndHealingJob (daily `0 2 * * *`):
 *      - Runs per tracked location from FULL persisted error history
 *      - Rolls back to the BEST validated version if ACTIVE is > 5% worse in 3 consecutive cycles
 *      - Runs post-rollback failure diagnosis (source, parameter, horizon, weather regime)
 *      - Remembers rejected/rolled-back config fingerprints in `rejected_configs_server` (never reused)
 *      - Learns an improved candidate from the restored validated version using failure penalties
 *      - Backtests candidate on historical paired data BEFORE entering shadow mode
 *      - Runs parallel SHADOW mode; promotes ONLY after 3 consecutive better cycles
 *      - Never deletes any model version; logs every promotion/rejection/rollback with rationale
 */

import { STATIONS_20 } from "./collector.js";
import { createDefaultAdapters, fetchAllSourcesWithFallback } from "./adapters.js";
import { aggregatePointForecasts } from "./aggregation.js";
import {
  computePairError,
  aggregateErrorMetrics,
  computeLearnedWeights,
  evaluateShadowCycle,
  evaluateRollbackCycle,
  pickBestValidatedVersion,
} from "./learning.js";
import {
  classifyWeatherRegime,
  configFingerprint,
  analyzeRollbackFailure,
  backtestCandidateOnHistory,
} from "./diagnostics.js";
import {
  collectActiveTrackedLocations,
  fetchNearestMetarObservation,
} from "./location_registry.js";
import {
  forecastDocId,
  saveForecastPointsIdempotent,
  saveAggregatedForecastImmutable,
  createEvaluationReceiptIdempotent,
  saveErrorRecordsIdempotent,
  saveRejectedConfig,
  saveJobRunRecord,
  appendAuditLog,
  compactOldErrors,
  sanitizeDocId,
  createImmutable,
} from "./storage.js";

const DEFAULT_ADAPTER_IDS = ["open_meteo", "met_norway", "bright_sky_dwd", "nws_gov"];

let cachedFieldValue = null;
async function getServerTimestamp(overrideFn) {
  if (overrideFn) return overrideFn();
  if (!cachedFieldValue) {
    const mod = await import("firebase-admin/firestore");
    cachedFieldValue = mod.FieldValue;
  }
  return cachedFieldValue.serverTimestamp();
}

function getEqualWeights(sourceIds) {
  const w = sourceIds.length > 0 ? 1 / sourceIds.length : 1;
  const out = {};
  for (const s of sourceIds) out[s] = Number(w.toFixed(4));
  return out;
}

function normalizeBiasesBySource(biases = {}, defaultParam = "temperatureC") {
  // Ensures { [sourceId]: { [param]: number } } regardless of storage shape
  const out = {};
  for (const [k, v] of Object.entries(biases || {})) {
    if (!v || typeof v !== "object") continue;
    if (k === defaultParam || ["temperatureC", "feelsLikeC", "windSpeedKmh", "pressureHpa", "humidityPct", "cloudCoverPct"].includes(k)) {
      for (const [srcId, bVal] of Object.entries(v)) {
        if (!Number.isFinite(bVal)) continue;
        out[srcId] = { ...(out[srcId] || {}), [k]: bVal };
      }
    } else {
      out[k] = { ...(out[k] || {}), ...v };
    }
  }
  return out;
}

async function listLocationVersions(db, locationId) {
  const snap = await db
    .collection("model_versions_server")
    .where("locationId", "==", locationId)
    .limit(100)
    .get();
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

async function loadRejectedFingerprints(db, locationId) {
  const snap = await db
    .collection("rejected_configs_server")
    .where("locationId", "==", locationId)
    .limit(200)
    .get();
  const set = new Set();
  for (const doc of snap.docs) {
    const fp = doc.data()?.fingerprint;
    if (fp) set.add(fp);
  }
  return set;
}

async function updateLocationLearningPointer(db, locationId, statePayload, storageOpts) {
  const ts = await getServerTimestamp(storageOpts.serverTimestampFn);
  await db.collection("location_learning_state_server").doc(sanitizeDocId(locationId)).set(
    {
      locationId,
      ...statePayload,
      updatedAt: ts,
    },
    { merge: true }
  );
}

/**
 * Ensures an immutable initial ACTIVE model version exists for a specific location.
 */
export async function ensureLocationActiveVersion(db, locationId, nowEpochSec, storageOpts = {}) {
  const versions = await listLocationVersions(db, locationId);
  const active = versions.find((v) => v.status === "ACTIVE");
  if (active) return active;

  const initWeights = getEqualWeights(DEFAULT_ADAPTER_IDS);
  const versionId = sanitizeDocId(`v1_init_${locationId}`);
  const initial = {
    versionId,
    locationId,
    status: "ACTIVE",
    weights: initWeights,
    biases: {},
    fingerprint: configFingerprint(initWeights, {}),
    usedLearning: false,
    consecutiveBetterCycles: 0,
    consecutiveWorseCycles: 0,
    consecutiveRollbackCycles: 0,
    baselineError: null,
    createdAtEpochSec: nowEpochSec,
    note: `Initiale Gleichgewichtung für ${locationId} (noch zu wenige echte Messpaare).`,
  };
  await createImmutable(db, "model_versions_server", versionId, initial, storageOpts);
  await updateLocationLearningPointer(db, locationId, {
    activeVersionId: versionId,
    activeWeights: initWeights,
    activeBiases: {},
    shadowVersionId: "",
  }, storageOpts);
  await appendAuditLog(db, {
    eventType: "VERSION_INIT",
    locationId,
    toVersionId: versionId,
    timestampEpochSec: nowEpochSec,
    reason: initial.note,
  }, storageOpts);
  return { id: versionId, ...initial };
}

// =============================================================================
// 1. HOURLY MULTI-SOURCE FORECAST INGEST (per rounded location, NEVER overwrites)
// =============================================================================
export async function runMultiSourceIngest(
  db,
  {
    contactEmail = "",
    openMeteoApiKey = "",
    adaptersOverride = null,
    locationsOverride = null,
    nowEpochSecOverride = null,
    serverTimestampFn = null,
  } = {}
) {
  const storageOpts = serverTimestampFn ? { serverTimestampFn } : {};
  const nowEpochSec = nowEpochSecOverride ?? Math.floor(Date.now() / 1000);
  const issuedEpochSec = Math.floor(nowEpochSec / 3600) * 3600;
  const adapters = adaptersOverride || createDefaultAdapters({ contactEmail, openMeteoApiKey });
  const locations = locationsOverride || (await collectActiveTrackedLocations(db, STATIONS_20));

  let forecastsSaved = 0;
  let forecastsDup = 0;
  let aggregatesSaved = 0;
  let aggregatesDup = 0;
  const allErrors = [];
  const latestHealth = {};
  const canonicalLeads = new Set([0, 1, 3, 6, 12, 18, 24, 36, 48, 72, 96, 120, 144, 168]);
  let lastVersionId = "";

  for (const loc of locations) {
    const activeVersion = await ensureLocationActiveVersion(db, loc.locationId, nowEpochSec, storageOpts);
    lastVersionId = activeVersion.versionId;
    const normalizedBiases = normalizeBiasesBySource(activeVersion.biases || {});

    const result = await fetchAllSourcesWithFallback(adapters, loc);
    Object.assign(latestHealth, result.healthBySource);
    allErrors.push(...result.errors.map((e) => `${loc.locationId}: ${e}`));

    // Tag EVERY raw API forecast with locationId + active modelVersionId and persist immutably
    const taggedPoints = [];
    const byValidEpoch = new Map();
    for (const [, list] of Object.entries(result.forecastsBySource)) {
      for (const rawPt of list) {
        const pt = {
          ...rawPt,
          locationId: loc.locationId,
          stationId: loc.stationIcao || loc.locationId,
          region: loc.region,
          latRounded: loc.lat,
          lonRounded: loc.lon,
          issuedEpochSec: rawPt.issuedEpochSec || issuedEpochSec,
          modelVersionId: activeVersion.versionId,
        };
        if (canonicalLeads.has(pt.leadHours)) {
          taggedPoints.push(pt);
        }
        if (pt.leadHours >= 0 && pt.leadHours <= 168 && (pt.leadHours <= 48 || pt.leadHours % 6 === 0)) {
          const arr = byValidEpoch.get(pt.validEpochSec) || [];
          arr.push(pt);
          byValidEpoch.set(pt.validEpochSec, arr);
        }
      }
    }

    const savedRes = await saveForecastPointsIdempotent(db, taggedPoints, storageOpts);
    forecastsSaved += savedRes.saved;
    forecastsDup += savedRes.dup;

    // Build combined forecasts using THIS location's ACTIVE learned weights AND biases
    const hourlyAgg = [];
    const sortedEpochs = Array.from(byValidEpoch.keys()).sort((a, b) => a - b);
    for (const epoch of sortedEpochs) {
      const agg = aggregatePointForecasts({
        points: byValidEpoch.get(epoch),
        weightsBySource: activeVersion.weights || {},
        biasesBySource: normalizedBiases,
        nowEpochSec,
      });
      if (!agg) continue;
      const archived = {
        ...agg,
        locationId: loc.locationId,
        label: loc.label,
        issuedEpochSec,
        modelVersionId: activeVersion.versionId,
        activeWeights: activeVersion.weights || {},
        sourcesAvailable: result.availableSources,
        degraded: result.degraded,
      };
      hourlyAgg.push(archived);
      if (canonicalLeads.has(byValidEpoch.get(epoch)[0]?.leadHours)) {
        const archOutcome = await saveAggregatedForecastImmutable(db, archived, storageOpts);
        if (archOutcome === "SAVED") aggregatesSaved++;
        else aggregatesDup++;
      }
    }

    if (hourlyAgg.length > 0) {
      const tsField = await getServerTimestamp(serverTimestampFn);
      await db.collection("aggregated_forecasts_server").doc(sanitizeDocId(loc.locationId)).set({
        locationId: loc.locationId,
        city: loc.label,
        region: loc.region,
        latRounded: loc.lat,
        lonRounded: loc.lon,
        modelVersionId: activeVersion.versionId,
        activeWeights: activeVersion.weights || {},
        activeBiases: normalizedBiases,
        sourcesAvailable: result.availableSources,
        degraded: result.degraded,
        sourceErrors: result.errors.slice(0, 8),
        points: hourlyAgg.slice(0, 72),
        updatedAtEpochSec: nowEpochSec,
        updatedAt: tsField,
      });
    }
  }

  const tsField = await getServerTimestamp(serverTimestampFn);
  for (const [srcId, h] of Object.entries(latestHealth)) {
    await db.collection("adapter_health_server").doc(sanitizeDocId(srcId)).set({
      ...h,
      updatedAtEpochSec: nowEpochSec,
      updatedAt: tsField,
    });
  }

  if (allErrors.length > 0) {
    await appendAuditLog(db, {
      eventType: "ADAPTER_DEGRADED",
      timestampEpochSec: nowEpochSec,
      reason: `${allErrors.length} Adapter-Fehler beim Abruf: ${allErrors.slice(0, 3).join(" | ")}`,
    }, storageOpts);
  }

  const status = aggregatesSaved + aggregatesDup === 0 && locations.length > 0 ? "ERROR" : allErrors.length > 0 ? "PARTIAL" : "OK";
  await saveJobRunRecord(db, "multi_source_ingest", {
    status,
    locationsProcessed: locations.length,
    forecastsSaved,
    duplicatesSkipped: forecastsDup + aggregatesDup,
    activeVersionId: lastVersionId,
    lastError: allErrors[0] || "",
    detail: `${locations.length} Orte, +${forecastsSaved} API-FC, +${aggregatesSaved} Mix-Archiv, ${allErrors.length} Adapter-Fehler`,
    finishedAtEpochSec: nowEpochSec,
  }, storageOpts);

  return {
    locationsProcessed: locations.length,
    activeVersionId: lastVersionId,
    forecastsSaved,
    forecastsDup,
    aggregatesSaved,
    aggregatesDup,
    adapterErrorCount: allErrors.length,
  };
}

// =============================================================================
// 2. HOURLY VERIFICATION (nearest real weather station, NEVER double-evaluates)
// =============================================================================
export async function runHourlyVerificationJob(
  db,
  {
    locationsOverride = null,
    fetchObservationFn = null,
    nowEpochSecOverride = null,
    serverTimestampFn = null,
  } = {}
) {
  const storageOpts = serverTimestampFn ? { serverTimestampFn } : {};
  const nowEpochSec = nowEpochSecOverride ?? Math.floor(Date.now() / 1000);
  const windowStart = nowEpochSec - 7 * 86400;
  const locations = locationsOverride || (await collectActiveTrackedLocations(db, STATIONS_20));

  let observationsSaved = 0;
  let comparisonsCount = 0;
  let errorsSaved = 0;
  let errorsDup = 0;
  let skippedAlreadyEvaluated = 0;
  const jobErrors = [];

  for (const loc of locations) {
    // 1. Fetch nearest real weather station observation (never another forecast!)
    let obs = null;
    try {
      obs = fetchObservationFn
        ? await fetchObservationFn(loc, nowEpochSec)
        : await fetchNearestMetarObservation(loc.lat, loc.lon, { stationIcao: loc.stationIcao });
    } catch (err) {
      jobErrors.push(`${loc.locationId}: ${err.message}`);
    }

    if (obs && Number.isFinite(obs.obsEpochSec)) {
      const obsPayload = {
        ...obs,
        locationId: loc.locationId,
        region: loc.region,
        weatherRegime: classifyWeatherRegime(obs),
      };
      const obsRes = await createImmutable(
        db,
        "observations_server",
        sanitizeDocId(`${obs.stationId}_${obs.obsEpochSec}`),
        obsPayload,
        storageOpts
      );
      if (obsRes === "SAVED") observationsSaved++;
    }

    // 2. Load recent real observations matching this location (nearest station or locationId)
    const obsSnap = await db
      .collection("observations_server")
      .where("obsEpochSec", ">=", windowStart)
      .limit(400)
      .get();
    const locObs = obsSnap.docs
      .map((d) => d.data())
      .filter(
        (o) =>
          o.locationId === loc.locationId ||
          (loc.stationIcao && o.stationId === loc.stationIcao) ||
          (obs?.stationId && o.stationId === obs.stationId)
      );
    if (locObs.length === 0) continue;

    // 3. Load expired forecasts for this location
    const fcSnap = await db
      .collection("forecasts_server")
      .where("locationId", "==", loc.locationId)
      .where("validEpochSec", "<=", nowEpochSec)
      .limit(400)
      .get();

    for (const doc of fcSnap.docs) {
      const fc = doc.data();
      if (!fc.sourceId || (fc.validEpochSec || 0) < windowStart) continue;
      const fcKey = doc.id || forecastDocId(fc);

      // Strict no-double-evaluation check via immutable receipt in evaluations_server
      const existingReceipt = await db.collection("evaluations_server").doc(sanitizeDocId(fcKey)).get();
      if (existingReceipt.exists) {
        skippedAlreadyEvaluated++;
        continue;
      }

      // Match closest real station observation within ±30 min
      let bestObs = null;
      let bestDiff = 1801;
      for (const o of locObs) {
        const diff = Math.abs((o.obsEpochSec || 0) - (fc.validEpochSec || 0));
        if (diff < bestDiff) {
          bestDiff = diff;
          bestObs = o;
        }
      }
      if (!bestObs) continue;

      const pairErrors = computePairError({
        forecast: { ...fc, locationId: loc.locationId },
        observation: bestObs,
        region: loc.region,
        nowEpochSec,
      });
      if (pairErrors.length === 0) continue;

      const receiptOutcome = await createEvaluationReceiptIdempotent(
        db,
        fcKey,
        {
          forecastDocId: fcKey,
          locationId: loc.locationId,
          sourceId: fc.sourceId,
          modelVersionId: fc.modelVersionId || "",
          stationId: bestObs.stationId || "",
          validEpochSec: fc.validEpochSec,
          obsEpochSec: bestObs.obsEpochSec,
          weatherRegime: classifyWeatherRegime(bestObs),
          errorCount: pairErrors.length,
          evaluatedAtEpochSec: nowEpochSec,
        },
        storageOpts
      );
      if (receiptOutcome === "DUP") {
        skippedAlreadyEvaluated++;
        continue;
      }

      const savedErr = await saveErrorRecordsIdempotent(db, pairErrors, storageOpts);
      errorsSaved += savedErr.saved;
      errorsDup += savedErr.dup;
      comparisonsCount++;
    }
  }

  const status = jobErrors.length === 0 ? "OK" : comparisonsCount > 0 || observationsSaved > 0 ? "PARTIAL" : "ERROR";
  await saveJobRunRecord(db, "hourly_verification", {
    status,
    locationsProcessed: locations.length,
    comparisonsCount,
    errorsSaved,
    duplicatesSkipped: skippedAlreadyEvaluated + errorsDup,
    lastError: jobErrors[0] || "",
    detail: `${comparisonsCount} neue Vergleiche, +${errorsSaved} Fehler, ${skippedAlreadyEvaluated} übersprungen (bereits geprüft)`,
    finishedAtEpochSec: nowEpochSec,
  }, storageOpts);

  return {
    locationsProcessed: locations.length,
    observationsSaved,
    comparisonsCount,
    errorsSaved,
    errorsDup,
    skippedAlreadyEvaluated,
    jobErrors,
  };
}

// =============================================================================
// 3. DAILY LEARNING, BEST-VERSION ROLLBACK, DIAGNOSIS, BACKTEST & SHADOW MODE
// =============================================================================
function buildHistoryPairs(errorRecords, parameter = "temperatureC") {
  const byEpoch = new Map();
  for (const r of errorRecords) {
    if (r.parameter !== parameter) continue;
    if (!Number.isFinite(r.observedValue) || !Number.isFinite(r.forecastValue)) continue;
    const key = `${r.validEpochSec}`;
    let entry = byEpoch.get(key);
    if (!entry) {
      entry = { validEpochSec: r.validEpochSec, observedValue: r.observedValue, bySource: {} };
      byEpoch.set(key, entry);
    }
    entry.bySource[r.sourceId] = r.forecastValue;
  }
  return Array.from(byEpoch.values()).filter((p) => Object.keys(p.bySource).length >= 2);
}

function evalWeightedMae(weights, tempStatsBySource) {
  let wSum = 0;
  let errSum = 0;
  for (const [src, st] of Object.entries(tempStatsBySource)) {
    const w = weights?.[src];
    if (Number.isFinite(st?.mae) && Number.isFinite(w) && w > 0) {
      errSum += w * st.mae;
      wSum += w;
    }
  }
  return wSum > 0 ? Math.round((errSum / wSum) * 1000) / 1000 : null;
}

export async function runDailyLearningAndHealingJob(
  db,
  {
    locationsOverride = null,
    learningConfig = {},
    backtestMinPairs = 5,
    nowEpochSecOverride = null,
    serverTimestampFn = null,
  } = {}
) {
  const storageOpts = serverTimestampFn ? { serverTimestampFn } : {};
  const nowEpochSec = nowEpochSecOverride ?? Math.floor(Date.now() / 1000);
  const locations = locationsOverride || (await collectActiveTrackedLocations(db, STATIONS_20));

  const resultsByLocation = [];
  let totalComparisons = 0;

  for (const loc of locations) {
    // 1. Load FULL persisted error history for this location
    const errSnap = await db
      .collection("errors_server")
      .where("locationId", "==", loc.locationId)
      .limit(1500)
      .get();
    const allLocErrors = errSnap.docs.map((d) => d.data());
    totalComparisons += allLocErrors.length;

    const stats = aggregateErrorMetrics(allLocErrors, { nowEpochSec, halfLifeDays: 14 });
    const tempBySource = {};
    for (const s of stats) {
      if (s.parameter === "temperatureC") {
        const prev = tempBySource[s.sourceId];
        if (!prev || s.sampleCount > prev.sampleCount) tempBySource[s.sourceId] = s;
      }
    }

    const activeVersion = await ensureLocationActiveVersion(db, loc.locationId, nowEpochSec, storageOpts);
    const versions = await listLocationVersions(db, loc.locationId);
    const rejectedFingerprints = await loadRejectedFingerprints(db, loc.locationId);
    const historyPairs = buildHistoryPairs(allLocErrors, "temperatureC");

    const activeErr = evalWeightedMae(activeVersion.weights || {}, tempBySource);
    const bestValidated = pickBestValidatedVersion(versions);
    const shadowVer = versions.find((v) => v.status === "SHADOW") || null;

    let action = "NO_DATA";
    let diagnosis = null;
    let backtestResult = null;
    let currentActive = activeVersion;

    // 2. Check automatic rollback of ACTIVE against BEST validated version (>5% worse in 3 cycles)
    if (bestValidated && activeErr != null) {
      const baseline = Number.isFinite(bestValidated.baselineError)
        ? bestValidated.baselineError
        : evalWeightedMae(bestValidated.weights || {}, tempBySource);

      const rb = evaluateRollbackCycle({
        activeVersion: currentActive,
        validatedPrevious: bestValidated,
        activeCycleError: activeErr,
        previousBaselineError: baseline,
        nowEpochSec,
      });

      if (rb.action === "ROLLBACK") {
        // Persist rollback (never delete any version!)
        await db.collection("model_versions_server").doc(currentActive.versionId).set(rb.updatedRolledBack, { merge: true });
        await db.collection("model_versions_server").doc(bestValidated.versionId).set(rb.updatedRestored, { merge: true });

        // Run root-cause diagnosis: source, parameter, horizon, weather regime
        diagnosis = analyzeRollbackFailure(allLocErrors, {
          badVersionId: currentActive.versionId,
          badWeights: currentActive.weights || {},
        });

        // Remember rejected config fingerprint permanently so it is NEVER reused
        const badFp = currentActive.fingerprint || configFingerprint(currentActive.weights || {}, currentActive.biases || {});
        rejectedFingerprints.add(badFp);
        await saveRejectedConfig(db, {
          locationId: loc.locationId,
          fingerprint: badFp,
          versionId: currentActive.versionId,
          weights: currentActive.weights || {},
          biases: currentActive.biases || {},
          reason: rb.auditLog.reason,
          diagnosis,
          timestampEpochSec: nowEpochSec,
        }, storageOpts);

        await appendAuditLog(db, {
          ...rb.auditLog,
          locationId: loc.locationId,
          diagnosisSummary: diagnosis.summary,
          worstSource: diagnosis.bySource[0]?.key || "",
          worstParam: diagnosis.byParameter[0]?.key || "",
          worstHorizon: diagnosis.byHorizon[0]?.key || "",
          worstRegime: diagnosis.byWeatherRegime[0]?.key || "",
        }, storageOpts);

        currentActive = rb.updatedRestored;
        action = "ROLLBACK";

        // Immediately learn an improved candidate from the restored validated version using diagnosis penalties
        const improved = computeLearnedWeights({
          sourceIds: DEFAULT_ADAPTER_IDS,
          statsBySource: tempBySource,
          previousWeights: bestValidated.weights || {},
          failurePenalties: diagnosis.failurePenalties,
          rejectedFingerprints,
          parameter: "temperatureC",
          config: learningConfig,
        });

        if (improved.usedLearning) {
          backtestResult = backtestCandidateOnHistory({
            historyPairs,
            candidateWeights: improved.weights,
            candidateBiases: improved.biases,
            baselineWeights: bestValidated.weights || {},
            baselineBiases: bestValidated.biases || {},
            parameter: "temperatureC",
            minPairs: backtestMinPairs,
          });
          if (backtestResult.passed) {
            const nextId = sanitizeDocId(`v_heal_${loc.locationId}_${nowEpochSec}`);
            await createImmutable(db, "model_versions_server", nextId, {
              versionId: nextId,
              locationId: loc.locationId,
              status: "SHADOW",
              weights: improved.weights,
              biases: improved.biases ? Object.fromEntries(Object.entries(improved.biases).map(([s, b]) => [s, { temperatureC: b }])) : {},
              fingerprint: improved.fingerprint,
              usedLearning: true,
              healedFromVersionId: currentActive.versionId,
              failureDiagnosisSummary: diagnosis.summary,
              backtestMae: backtestResult.candidateMae,
              backtestBaselineMae: backtestResult.baselineMae,
              consecutiveBetterCycles: 0,
              consecutiveWorseCycles: 0,
              consecutiveRollbackCycles: 0,
              createdAtEpochSec: nowEpochSec,
              note: `Nach Rollback erstellt & Backtest bestanden: ${backtestResult.reason}`,
            }, storageOpts);
            await appendAuditLog(db, {
              eventType: "HEALED_SHADOW_CREATED",
              locationId: loc.locationId,
              fromVersionId: currentActive.versionId,
              toVersionId: nextId,
              timestampEpochSec: nowEpochSec,
              reason: `${diagnosis.summary} | ${backtestResult.reason}`,
            }, storageOpts);
          } else {
            await appendAuditLog(db, {
              eventType: "CANDIDATE_BACKTEST_REJECTED",
              locationId: loc.locationId,
              fromVersionId: bestValidated.versionId,
              timestampEpochSec: nowEpochSec,
              reason: backtestResult.reason,
            }, storageOpts);
          }
        }

        await updateLocationLearningPointer(db, loc.locationId, {
          activeVersionId: currentActive.versionId,
          activeWeights: currentActive.weights || {},
          activeBiases: normalizeBiasesBySource(currentActive.biases || {}),
          lastRollbackEpochSec: nowEpochSec,
          lastRollbackReason: rb.auditLog.reason,
          lastDiagnosisSummary: diagnosis.summary,
          rejectedCount: rejectedFingerprints.size,
        }, storageOpts);

        resultsByLocation.push({
          locationId: loc.locationId,
          action,
          activeVersionId: currentActive.versionId,
          diagnosis,
          backtestResult,
          rejectedCount: rejectedFingerprints.size,
        });
        continue;
      } else if (rb.updatedActive) {
        await db.collection("model_versions_server").doc(currentActive.versionId).set(rb.updatedActive, { merge: true });
        currentActive = rb.updatedActive;
        action = rb.action;
      }
    }

    // 3. Evaluate existing SHADOW candidate (promotes ONLY after 3 consecutive better cycles)
    if (shadowVer && activeErr != null) {
      const shadowErr = evalWeightedMae(shadowVer.weights || {}, tempBySource);
      const res = evaluateShadowCycle({
        activeVersion: currentActive,
        shadowVersion: shadowVer,
        activeCycleError: activeErr,
        shadowCycleError: shadowErr,
        nowEpochSec,
      });

      if (res.action === "PROMOTE_SHADOW") {
        await db.collection("model_versions_server").doc(shadowVer.versionId).set(res.updatedShadow, { merge: true });
        await db.collection("model_versions_server").doc(currentActive.versionId).set(res.updatedPreviousActive, { merge: true });
        await appendAuditLog(db, { ...res.auditLog, locationId: loc.locationId }, storageOpts);
        currentActive = res.updatedShadow;
        action = "PROMOTE_SHADOW";
      } else if (res.action === "REJECT_SHADOW") {
        await db.collection("model_versions_server").doc(shadowVer.versionId).set(res.updatedShadow, { merge: true });
        const rejFp = shadowVer.fingerprint || configFingerprint(shadowVer.weights || {}, shadowVer.biases || {});
        rejectedFingerprints.add(rejFp);
        await saveRejectedConfig(db, {
          locationId: loc.locationId,
          fingerprint: rejFp,
          versionId: shadowVer.versionId,
          weights: shadowVer.weights || {},
          biases: shadowVer.biases || {},
          reason: res.auditLog.reason,
          timestampEpochSec: nowEpochSec,
        }, storageOpts);
        await appendAuditLog(db, { ...res.auditLog, locationId: loc.locationId }, storageOpts);
        action = "REJECT_SHADOW";
      } else if (res.updatedShadow) {
        await db.collection("model_versions_server").doc(shadowVer.versionId).set(res.updatedShadow, { merge: true });
        action = "CONTINUE_SHADOW";
      }
    } else if (!shadowVer && action !== "ROLLBACK_WATCH") {
      // 4. Propose a new learned candidate, check rejected history, and BACKTEST before shadow mode
      const candidate = computeLearnedWeights({
        sourceIds: DEFAULT_ADAPTER_IDS,
        statsBySource: tempBySource,
        previousWeights: currentActive.weights || {},
        rejectedFingerprints,
        parameter: "temperatureC",
        config: learningConfig,
      });

      if (candidate.usedLearning) {
        const candBiasesBySource = Object.fromEntries(
          Object.entries(candidate.biases || {}).map(([s, b]) => [s, { temperatureC: b }])
        );
        backtestResult = backtestCandidateOnHistory({
          historyPairs,
          candidateWeights: candidate.weights,
          candidateBiases: candBiasesBySource,
          baselineWeights: currentActive.weights || {},
          baselineBiases: normalizeBiasesBySource(currentActive.biases || {}),
          parameter: "temperatureC",
          minPairs: backtestMinPairs,
        });

        if (backtestResult.passed) {
          const nextId = sanitizeDocId(`v_${loc.locationId}_${nowEpochSec}`);
          await createImmutable(db, "model_versions_server", nextId, {
            versionId: nextId,
            locationId: loc.locationId,
            status: "SHADOW",
            weights: candidate.weights,
            biases: candBiasesBySource,
            fingerprint: candidate.fingerprint,
            usedLearning: true,
            backtestMae: backtestResult.candidateMae,
            backtestBaselineMae: backtestResult.baselineMae,
            consecutiveBetterCycles: 0,
            consecutiveWorseCycles: 0,
            consecutiveRollbackCycles: 0,
            createdAtEpochSec: nowEpochSec,
            note: `${candidate.reason} | ${backtestResult.reason}`,
          }, storageOpts);
          await appendAuditLog(db, {
            eventType: "SHADOW_CREATED",
            locationId: loc.locationId,
            fromVersionId: currentActive.versionId,
            toVersionId: nextId,
            timestampEpochSec: nowEpochSec,
            reason: `Backtest bestanden: ${backtestResult.reason}`,
          }, storageOpts);
          action = "SHADOW_CREATED";
        } else {
          await appendAuditLog(db, {
            eventType: "CANDIDATE_BACKTEST_REJECTED",
            locationId: loc.locationId,
            fromVersionId: currentActive.versionId,
            timestampEpochSec: nowEpochSec,
            reason: backtestResult.reason,
          }, storageOpts);
          action = "BACKTEST_REJECTED";
        }
      } else if (candidate.blockedByRejectedHistory) {
        action = "SKIPPED_REJECTED_CONFIG";
      }
    }

    await updateLocationLearningPointer(db, loc.locationId, {
      activeVersionId: currentActive.versionId,
      activeWeights: currentActive.weights || {},
      activeBiases: normalizeBiasesBySource(currentActive.biases || {}),
      rejectedCount: rejectedFingerprints.size,
      totalErrorsAnalyzed: allLocErrors.length,
    }, storageOpts);

    resultsByLocation.push({
      locationId: loc.locationId,
      action,
      activeVersionId: currentActive.versionId,
      backtestResult,
      rejectedCount: rejectedFingerprints.size,
    });
  }

  const primary = resultsByLocation[0] || { action: "NO_LOCATIONS", activeVersionId: "" };
  await saveJobRunRecord(db, "daily_learning", {
    status: "OK",
    locationsProcessed: locations.length,
    comparisonsCount: totalComparisons,
    activeVersionId: primary.activeVersionId,
    action: primary.action,
    detail: `${locations.length} Orte gelernt, ${totalComparisons} Fehlerhistorien-Einträge, letzte Aktion: ${primary.action}`,
    finishedAtEpochSec: nowEpochSec,
  }, storageOpts);

  return {
    locationsProcessed: locations.length,
    action: primary.action,
    activeVersionId: primary.activeVersionId,
    resultsByLocation,
  };
}

// Backwards-compatible alias
export const runEvaluateAndLearnCycle = runDailyLearningAndHealingJob;

export async function runCompactionJob(db, { nowEpochSecOverride = null, serverTimestampFn = null } = {}) {
  const storageOpts = serverTimestampFn ? { serverTimestampFn } : {};
  const nowEpochSec = nowEpochSecOverride ?? Math.floor(Date.now() / 1000);
  const res = await compactOldErrors(db, { retentionDays: 90, nowEpochSec, ...storageOpts });
  if (res.compacted > 0) {
    await appendAuditLog(db, {
      eventType: "DATA_COMPACTED",
      timestampEpochSec: nowEpochSec,
      reason: `${res.compacted} alte Fehler-Rohdaten (> 90 Tage) in ${res.rollupsUpdated} Monats-Rollups verdichtet.`,
    }, storageOpts);
  }
  await saveJobRunRecord(db, "data_compaction", {
    status: "OK",
    comparisonsCount: res.compacted,
    detail: `${res.compacted} verdichtet -> ${res.rollupsUpdated} Rollups`,
    finishedAtEpochSec: nowEpochSec,
  }, storageOpts);
  return res;
}
