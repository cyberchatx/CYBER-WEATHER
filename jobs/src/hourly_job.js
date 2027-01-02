/**
 * Combined HOURLY Spark-compatible job for CYBER WEATHER (runs via GitHub Actions cron).
 *
 * Performs BOTH tasks in a single economical run:
 *   1. Fetch forecasts from all independent API adapters for up to 5 active rounded locations
 *      and persist 1 IMMUTABLE document per source & run (`source_runs_server`) plus 1
 *      IMMUTABLE combined aggregate (`aggregated_forecasts_archive_server`), applying each
 *      location's active learned weights AND bias corrections.
 *   2. Catch up delayed/missed runs (bounded to 12 hours), fetch real METAR observations
 *      from the nearest weather station, score all due unevaluated forecasts using a single
 *      compact evaluation ledger per location/day (`evaluations_server`), and merge errors
 *      into compact daily stats (`daily_stats_server`).
 *   3. Record job run metadata, failures, missed hours caught up, and exact Spark usage.
 */

import { pathToFileURL } from "node:url";
import { createDefaultAdapters, fetchAllSourcesWithFallback } from "../../functions/src/adapters.js";
import { aggregatePointForecasts } from "../../functions/src/aggregation.js";
import { computePairError } from "../../functions/src/learning.js";
import { classifyWeatherRegime, configFingerprint } from "../../functions/src/diagnostics.js";
import { fetchNearestMetarObservation } from "../../functions/src/location_registry.js";
import { sanitizeDocId, createImmutable, saveJobRunRecord, appendAuditLog } from "../../functions/src/storage.js";
import { SparkUsageMeter, flushSparkUsage, utcDateKey, estimateDocBytes } from "./usage_meter.js";
import {
  loadCappedTrackedLocations,
  saveSourceRunImmutable,
  saveAggregatedRunSpark,
  saveHourlyObservationImmutable,
  loadEvaluationLedger,
  saveEvaluationLedger,
  mergeDailyErrorStats,
  expandForecastPoint,
} from "./spark_store.js";
import { initSparkAdminFirestore } from "./firebase_client.js";

const DEFAULT_ADAPTER_IDS = ["open_meteo", "met_norway", "bright_sky_dwd", "nws_gov"];
const MAX_CATCHUP_HOURS = 12;
const CANONICAL_LEADS = new Set([0, 1, 3, 6, 12, 18, 24, 36, 48, 72, 96, 120, 144, 168]);

function getEqualWeights(sourceIds) {
  const w = sourceIds.length > 0 ? 1 / sourceIds.length : 1;
  const out = {};
  for (const s of sourceIds) out[s] = Number(w.toFixed(4));
  return out;
}

export function normalizeBiasesBySource(biases = {}) {
  const paramKeys = new Set([
    "temperatureC",
    "feelsLikeC",
    "windSpeedKmh",
    "pressureHpa",
    "humidityPct",
    "cloudCoverPct",
  ]);
  const out = {};
  for (const [k, v] of Object.entries(biases || {})) {
    if (!v || typeof v !== "object") continue;
    if (paramKeys.has(k)) {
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

export async function ensureLocationActiveVersionSpark(db, meter, locationId, nowEpochSec, opts = {}) {
  const pointerRef = db.collection("location_learning_state_server").doc(sanitizeDocId(locationId));
  const pointerSnap = await pointerRef.get();
  meter?.addRead(1);
  if (pointerSnap.exists) {
    const p = pointerSnap.data();
    if (p?.activeVersionId && p?.activeWeights) {
      return {
        versionId: p.activeVersionId,
        locationId,
        status: "ACTIVE",
        weights: p.activeWeights,
        biases: p.activeBiases || {},
      };
    }
  }

  // First-time init (write-once immutable initial model version)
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
  const outcome = await createImmutable(db, "model_versions_server", versionId, initial, opts);
  if (outcome === "SAVED") meter?.addWrite(1, estimateDocBytes(initial));

  const tsVal = opts.serverTimestampFn ? opts.serverTimestampFn() : new Date(nowEpochSec * 1000).toISOString();
  const pointerDoc = {
    locationId,
    activeVersionId: versionId,
    activeWeights: initWeights,
    activeBiases: {},
    shadowVersionId: "",
    rejectedCount: 0,
    totalErrorsAnalyzed: 0,
    updatedAt: tsVal,
  };
  await pointerRef.set(pointerDoc, { merge: true });
  meter?.addWrite(1, estimateDocBytes(pointerDoc));

  await appendAuditLog(db, {
    eventType: "VERSION_INIT",
    locationId,
    toVersionId: versionId,
    timestampEpochSec: nowEpochSec,
    reason: initial.note,
  }, opts);
  meter?.addWrite(1, 256);

  return initial;
}

export async function runHourlySparkJob(
  db,
  {
    contactEmail = "",
    openMeteoApiKey = "",
    adaptersOverride = null,
    locationsOverride = null,
    fetchObservationsFn = null,
    nowEpochSecOverride = null,
    serverTimestampFn = null,
    maxLocations = 5,
  } = {}
) {
  const opts = serverTimestampFn ? { serverTimestampFn } : {};
  const nowEpochSec = nowEpochSecOverride ?? Math.floor(Date.now() / 1000);
  const currentHourEpochSec = Math.floor(nowEpochSec / 3600) * 3600;
  const meter = new SparkUsageMeter(nowEpochSec);

  // 1. Read runner state to detect missed / delayed runs
  const stateRef = db.collection("system_heartbeats_server").doc("hourly_spark_job");
  const stateSnap = await stateRef.get();
  meter.addRead(1);
  const prevState = stateSnap.exists ? stateSnap.data() : {};
  const lastSuccessHour = Number(prevState.lastSuccessHourEpochSec || 0);
  const rawMissedHours = lastSuccessHour > 0
    ? Math.max(0, Math.floor((currentHourEpochSec - lastSuccessHour) / 3600) - 1)
    : 0;
  const catchupHours = Math.min(MAX_CATCHUP_HOURS, rawMissedHours);
  const metarHoursBack = Math.min(24, Math.max(3, catchupHours + 3));
  const prevConsecutiveFailures = Number(prevState.consecutiveFailures || 0);

  // 2. Read max 5 active deduplicated rounded locations from Firestore
  let locationsResult;
  if (locationsOverride) {
    const capped = locationsOverride.slice(0, maxLocations);
    locationsResult = {
      locations: capped,
      totalUniqueFound: locationsOverride.length,
      cappedCount: Math.max(0, locationsOverride.length - capped.length),
      usedFallback: false,
    };
  } else {
    locationsResult = await loadCappedTrackedLocations(db, meter, { maxLocations });
  }

  const adapters = adaptersOverride || createDefaultAdapters({ contactEmail, openMeteoApiKey });
  const dateUtc = utcDateKey(nowEpochSec);

  let sourceRunsSaved = 0;
  let sourceRunsDup = 0;
  let aggregatesSaved = 0;
  let observationsSaved = 0;
  let comparisonsCount = 0;
  let skippedAlreadyEvaluated = 0;
  let dailyStatDocsUpdated = 0;
  const adapterErrors = [];
  const jobErrors = [];
  const latestHealth = {};
  let lastVersionId = "";

  for (const loc of locationsResult.locations) {
    try {
      // A. Load active model version (only 1 read via pointer doc!)
      const activeVersion = await ensureLocationActiveVersionSpark(db, meter, loc.locationId, nowEpochSec, opts);
      lastVersionId = activeVersion.versionId;
      const normalizedBiases = normalizeBiasesBySource(activeVersion.biases || {});

      // B. Fetch multi-source forecasts with timeout/cache/circuit-breaker fallback
      const result = await fetchAllSourcesWithFallback(adapters, loc);
      Object.assign(latestHealth, result.healthBySource);
      adapterErrors.push(...result.errors.map((e) => `${loc.locationId}: ${e}`));

      const byValidEpoch = new Map();
      for (const [srcId, list] of Object.entries(result.forecastsBySource)) {
        const canonicalPoints = [];
        for (const rawPt of list) {
          const pt = {
            ...rawPt,
            locationId: loc.locationId,
            stationId: loc.stationIcao || loc.locationId,
            region: loc.region,
            latRounded: loc.lat,
            lonRounded: loc.lon,
            issuedEpochSec: currentHourEpochSec,
            modelVersionId: activeVersion.versionId,
          };
          if (CANONICAL_LEADS.has(pt.leadHours)) {
            canonicalPoints.push(pt);
          }
          if (pt.leadHours >= 0 && pt.leadHours <= 168 && (pt.leadHours <= 48 || pt.leadHours % 6 === 0)) {
            const arr = byValidEpoch.get(pt.validEpochSec) || [];
            arr.push(pt);
            byValidEpoch.set(pt.validEpochSec, arr);
          }
        }
        if (canonicalPoints.length > 0) {
          const sr = await saveSourceRunImmutable(db, meter, {
            locationId: loc.locationId,
            sourceId: srcId,
            region: loc.region,
            latRounded: loc.lat,
            lonRounded: loc.lon,
            issuedHourEpochSec: currentHourEpochSec,
            modelVersionId: activeVersion.versionId,
            points: canonicalPoints,
          }, opts);
          if (sr.outcome === "SAVED") sourceRunsSaved++;
          else sourceRunsDup++;
        }
      }

      // C. Combine using ACTIVE learned weights + biases, save 1 immutable archive + 1 live pointer
      const combinedPoints = [];
      let sampleBiasesApplied = {};
      for (const epoch of Array.from(byValidEpoch.keys()).sort((a, b) => a - b)) {
        const agg = aggregatePointForecasts({
          points: byValidEpoch.get(epoch),
          weightsBySource: activeVersion.weights || {},
          biasesBySource: normalizedBiases,
          nowEpochSec,
        });
        if (!agg) continue;
        if (Object.keys(sampleBiasesApplied).length === 0 && agg.biasesApplied) {
          sampleBiasesApplied = agg.biasesApplied;
        }
        combinedPoints.push(agg);
      }
      if (combinedPoints.length > 0) {
        const aggRes = await saveAggregatedRunSpark(db, meter, {
          location: loc,
          issuedHourEpochSec: currentHourEpochSec,
          modelVersion: activeVersion,
          biasesApplied: sampleBiasesApplied,
          availableSources: result.availableSources,
          degraded: result.degraded,
          sourceErrors: result.errors,
          points: combinedPoints,
        }, opts);
        if (aggRes.outcome === "SAVED") aggregatesSaved++;
      }

      // D. Fetch real nearest weather-station observations (covers catch-up hours too!)
      let fetchedObsList = [];
      try {
        if (fetchObservationsFn) {
          const resObs = await fetchObservationsFn(loc, { nowEpochSec, hoursBack: metarHoursBack });
          fetchedObsList = Array.isArray(resObs) ? resObs : resObs ? [resObs] : [];
        } else {
          const single = await fetchNearestMetarObservation(loc.lat, loc.lon, {
            stationIcao: loc.stationIcao,
            hoursBack: metarHoursBack,
          });
          if (single) fetchedObsList = [single];
        }
      } catch (err) {
        jobErrors.push(`${loc.locationId} METAR: ${err.message}`);
      }

      for (const obs of fetchedObsList) {
        if (!obs || !Number.isFinite(obs.obsEpochSec)) continue;
        const enriched = { ...obs, weatherRegime: classifyWeatherRegime(obs) };
        const obsRes = await saveHourlyObservationImmutable(db, meter, enriched, loc, opts);
        if (obsRes.outcome === "SAVED") observationsSaved++;
      }

      // E. Match due unevaluated forecasts from recent `source_runs_server` against real observations
      const obsWindowStart = nowEpochSec - Math.max(48, metarHoursBack + 24) * 3600;
      const obsSnap = await db
        .collection("observations_server")
        .where("locationId", "==", loc.locationId)
        .where("obsEpochSec", ">=", obsWindowStart)
        .limit(60)
        .get();
      meter.addRead(Math.max(1, obsSnap.size));
      const locObs = obsSnap.docs.map((d) => d.data());
      if (locObs.length === 0) continue;

      const ledger = await loadEvaluationLedger(db, meter, loc.locationId, dateUtc);
      const runsSnap = await db
        .collection("source_runs_server")
        .where("locationId", "==", loc.locationId)
        .where("issuedHourEpochSec", ">=", nowEpochSec - 72 * 3600)
        .limit(48)
        .get();
      meter.addRead(Math.max(1, runsSnap.size));

      const newErrorsBatch = [];
      let ledgerDirty = false;
      for (const rDoc of runsSnap.docs) {
        const run = rDoc.data();
        const pts = Array.isArray(run.points) ? run.points : [];
        for (const cp of pts) {
          if (!Number.isFinite(cp.v) || cp.v > nowEpochSec) continue;
          const evalKey = `${run.sourceId}|${run.issuedHourEpochSec}|${cp.v}`;
          if (ledger.keys.has(evalKey)) {
            skippedAlreadyEvaluated++;
            continue;
          }
          // Find closest real station observation within ±30 min
          let bestObs = null;
          let bestDiff = 1801;
          for (const o of locObs) {
            const diff = Math.abs((o.obsEpochSec || 0) - cp.v);
            if (diff < bestDiff) {
              bestDiff = diff;
              bestObs = o;
            }
          }
          if (!bestObs) continue;

          const expanded = expandForecastPoint(cp, run);
          const pairErrors = computePairError({
            forecast: expanded,
            observation: bestObs,
            region: loc.region,
            nowEpochSec,
          });
          if (pairErrors.length === 0) continue;

          const regime = classifyWeatherRegime(bestObs);
          for (const pe of pairErrors) {
            newErrorsBatch.push({ ...pe, weatherRegime: regime, modelVersionId: run.modelVersionId || "" });
          }
          ledger.keys.add(evalKey);
          ledgerDirty = true;
          comparisonsCount++;
        }
      }

      if (ledgerDirty) {
        await saveEvaluationLedger(db, meter, ledger.id, loc.locationId, dateUtc, ledger.keys, opts);
      }
      if (newErrorsBatch.length > 0) {
        const mRes = await mergeDailyErrorStats(db, meter, newErrorsBatch, opts);
        dailyStatDocsUpdated += mRes.docsUpdated;
      }
    } catch (err) {
      jobErrors.push(`${loc.locationId}: ${err.message}`);
    }
  }

  // Write compact adapter health docs
  const tsVal = opts.serverTimestampFn ? opts.serverTimestampFn() : new Date(nowEpochSec * 1000).toISOString();
  for (const [srcId, h] of Object.entries(latestHealth)) {
    const hDoc = { ...h, updatedAtEpochSec: nowEpochSec, updatedAt: tsVal };
    await db.collection("adapter_health_server").doc(sanitizeDocId(srcId)).set(hDoc);
    meter.addWrite(1, estimateDocBytes(hDoc));
  }

  const allErrors = [...jobErrors, ...adapterErrors];
  const hasRealProgress = sourceRunsSaved + sourceRunsDup + comparisonsCount + observationsSaved > 0;
  const status = !hasRealProgress && jobErrors.length > 0
    ? "ERROR"
    : allErrors.length > 0
      ? "PARTIAL"
      : "OK";
  const consecutiveFailures = status === "ERROR" ? prevConsecutiveFailures + 1 : 0;

  if (allErrors.length > 0) {
    await appendAuditLog(db, {
      eventType: status === "ERROR" ? "HOURLY_JOB_ERROR" : "ADAPTER_DEGRADED",
      timestampEpochSec: nowEpochSec,
      reason: `${allErrors.length} Hinweise: ${allErrors.slice(0, 3).join(" | ")}`,
    }, opts);
    meter.addWrite(1, 256);
  }

  const detailParts = [
    `${locationsResult.locations.length} Orte` + (locationsResult.cappedCount > 0 ? ` (${locationsResult.cappedCount} gekappt, Max 5)` : ""),
    `+${sourceRunsSaved} Quellen-Läufe`,
    `+${aggregatesSaved} Mix`,
    `${comparisonsCount} Vergleiche`,
    `${skippedAlreadyEvaluated} dup`,
    catchupHours > 0 ? `Nachholung: ${catchupHours}h` : null,
  ].filter(Boolean);

  await saveJobRunRecord(db, "hourly_spark_job", {
    status,
    locationsProcessed: locationsResult.locations.length,
    forecastsSaved: sourceRunsSaved,
    comparisonsCount,
    errorsSaved: dailyStatDocsUpdated,
    duplicatesSkipped: sourceRunsDup + skippedAlreadyEvaluated,
    activeVersionId: lastVersionId,
    lastError: allErrors[0] || "",
    detail: detailParts.join(" · "),
    finishedAtEpochSec: nowEpochSec,
  }, opts);
  meter.addWrite(2, 512);

  await stateRef.set(
    {
      lastAttemptEpochSec: nowEpochSec,
      ...(status !== "ERROR" ? { lastSuccessEpochSec: nowEpochSec, lastSuccessHourEpochSec: currentHourEpochSec } : {}),
      lastStatus: status,
      consecutiveFailures,
      missedHoursCaughtUp: catchupHours,
      lastError: allErrors[0] || "",
      locationsCount: locationsResult.locations.length,
      usedFallbackLocations: locationsResult.usedFallback,
      updatedAt: tsVal,
    },
    { merge: true }
  );
  meter.addWrite(1, 256);

  const usageSummary = await flushSparkUsage(db, meter, {
    jobId: "hourly_spark_job",
    status,
    finishedAtEpochSec: nowEpochSec,
    consecutiveFailures,
    missedHoursCaughtUp: catchupHours,
    trackedLocationsCount: locationsResult.locations.length,
    lastError: allErrors[0] || "",
  }, opts);

  return {
    status,
    locationsProcessed: locationsResult.locations.length,
    cappedCount: locationsResult.cappedCount,
    missedHoursCaughtUp: catchupHours,
    sourceRunsSaved,
    sourceRunsDup,
    aggregatesSaved,
    observationsSaved,
    comparisonsCount,
    skippedAlreadyEvaluated,
    dailyStatDocsUpdated,
    consecutiveFailures,
    errors: allErrors,
    usageSummary,
  };
}

async function cliMain() {
  const { db, projectId, databaseId, serverTimestampFn } = await initSparkAdminFirestore(process.env);
  console.log(`[hourly_spark_job] Starte für Projekt=${projectId}, DB=${databaseId}`);
  const result = await runHourlySparkJob(db, {
    contactEmail: process.env.WEATHER_CONTACT_EMAIL || "",
    openMeteoApiKey: process.env.OPEN_METEO_API_KEY || "",
    serverTimestampFn,
  });
  console.log(JSON.stringify(result, null, 2));
  if (result.status === "ERROR") {
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  cliMain().catch((err) => {
    console.error("[hourly_spark_job] FATAL:", err.message);
    process.exit(1);
  });
}
