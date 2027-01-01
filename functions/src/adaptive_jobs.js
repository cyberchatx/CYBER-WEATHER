/**
 * Scheduled adaptive multi-source ingestion, evaluation, shadow-mode learning,
 * automatic >5% 3-cycle rollback, and 90-day raw-data compaction orchestrator.
 */

import { FieldValue } from "firebase-admin/firestore";
import { STATIONS_20 } from "./collector.js";
import { createDefaultAdapters, fetchAllSourcesWithFallback } from "./adapters.js";
import { aggregatePointForecasts } from "./aggregation.js";
import {
  computePairError,
  aggregateErrorMetrics,
  computeLearnedWeights,
  evaluateShadowCycle,
  evaluateRollbackCycle,
} from "./learning.js";
import {
  saveForecastPointsIdempotent,
  saveErrorRecordsIdempotent,
  appendAuditLog,
  compactOldErrors,
  sanitizeDocId,
} from "./storage.js";

const DEFAULT_ADAPTER_IDS = ["open_meteo", "met_norway", "bright_sky_dwd", "nws_gov"];

function getEqualWeights(sourceIds) {
  const w = sourceIds.length > 0 ? 1 / sourceIds.length : 1;
  const out = {};
  for (const s of sourceIds) out[s] = Number(w.toFixed(4));
  return out;
}

async function ensureActiveModelVersion(db, nowEpochSec) {
  const snap = await db.collection("model_versions_server").where("status", "==", "ACTIVE").limit(1).get();
  if (!snap.empty) return { id: snap.docs[0].id, ...snap.docs[0].data() };

  const initial = {
    versionId: "v1_equal_init",
    status: "ACTIVE",
    weights: getEqualWeights(DEFAULT_ADAPTER_IDS),
    biases: {},
    usedLearning: false,
    consecutiveBetterCycles: 0,
    consecutiveWorseCycles: 0,
    consecutiveRollbackCycles: 0,
    baselineError: null,
    createdAtEpochSec: nowEpochSec,
    note: "Initiale Gleichgewichtung (noch zu wenige echte Messpaare).",
  };
  await db.collection("model_versions_server").doc(initial.versionId).set({
    ...initial,
    createdAt: FieldValue.serverTimestamp(),
  });
  await appendAuditLog(db, {
    eventType: "VERSION_INIT",
    toVersionId: initial.versionId,
    timestampEpochSec: nowEpochSec,
    reason: initial.note,
  });
  return { id: initial.versionId, ...initial };
}

/**
 * Fetches all applicable independent weather API adapters per airport, persists normalized
 * immutable forecast snapshots (selected canonical lead hours to keep Firestore compact),
 * writes aggregated mixes with uncertainty & outlier flags, and updates adapter health.
 */
export async function runMultiSourceIngest(db, { contactEmail = "", openMeteoApiKey = "" } = {}) {
  const nowEpochSec = Math.floor(Date.now() / 1000);
  const adapters = createDefaultAdapters({ contactEmail, openMeteoApiKey });
  const activeVersion = await ensureActiveModelVersion(db, nowEpochSec);

  let forecastsSaved = 0;
  let forecastsDup = 0;
  let aggregatedSaved = 0;
  const allErrors = [];
  const latestHealth = {};
  const canonicalLeads = new Set([0, 1, 3, 6, 12, 18, 24, 36, 48, 72, 96, 120, 144, 168]);

  for (const st of STATIONS_20) {
    const loc = { id: st.icao, lat: st.lat, lon: st.lon, region: st.region, countryCode: st.countryCode };
    const result = await fetchAllSourcesWithFallback(adapters, loc);
    Object.assign(latestHealth, result.healthBySource);
    allErrors.push(...result.errors);

    // Save compact immutable snapshots for error evaluation
    const compactPoints = [];
    const byValidEpoch = new Map();
    for (const [src, list] of Object.entries(result.forecastsBySource)) {
      for (const pt of list) {
        if (canonicalLeads.has(pt.leadHours)) compactPoints.push(pt);
        // Group next 7 days by exact hour UTC for live aggregation
        if (pt.leadHours >= 0 && pt.leadHours <= 168 && (pt.leadHours <= 48 || pt.leadHours % 6 === 0)) {
          const arr = byValidEpoch.get(pt.validEpochSec) || [];
          arr.push(pt);
          byValidEpoch.set(pt.validEpochSec, arr);
        }
      }
    }

    const savedRes = await saveForecastPointsIdempotent(db, compactPoints);
    forecastsSaved += savedRes.saved;
    forecastsDup += savedRes.dup;

    // Aggregate hourly points & persist compact summary per station
    const hourlyAgg = [];
    const sortedEpochs = Array.from(byValidEpoch.keys()).sort((a, b) => a - b);
    for (const epoch of sortedEpochs) {
      const agg = aggregatePointForecasts({
        points: byValidEpoch.get(epoch),
        weightsBySource: activeVersion.weights || {},
        biasesBySource: activeVersion.biases || {},
        nowEpochSec,
      });
      if (agg) hourlyAgg.push(agg);
    }

    if (hourlyAgg.length > 0) {
      await db.collection("aggregated_forecasts_server").doc(sanitizeDocId(st.icao)).set({
        locationId: st.icao,
        city: st.city,
        region: st.region,
        modelVersionId: activeVersion.versionId,
        activeWeights: activeVersion.weights || {},
        sourcesAvailable: result.availableSources,
        degraded: result.degraded,
        sourceErrors: result.errors.slice(0, 8),
        points: hourlyAgg.slice(0, 72),
        updatedAtEpochSec: nowEpochSec,
        updatedAt: FieldValue.serverTimestamp(),
      });
      aggregatedSaved++;
    }
  }

  for (const [srcId, h] of Object.entries(latestHealth)) {
    await db.collection("adapter_health_server").doc(sanitizeDocId(srcId)).set({
      ...h,
      updatedAtEpochSec: nowEpochSec,
      updatedAt: FieldValue.serverTimestamp(),
    });
  }

  if (allErrors.length > 0) {
    await appendAuditLog(db, {
      eventType: "ADAPTER_DEGRADED",
      timestampEpochSec: nowEpochSec,
      reason: `${allErrors.length} Adapter-Fehler beim Abruf: ${allErrors.slice(0, 3).join(" | ")}`,
    });
  }

  return {
    activeVersionId: activeVersion.versionId,
    forecastsSaved,
    forecastsDup,
    aggregatedSaved,
    adapterErrorCount: allErrors.length,
  };
}

/**
 * Evaluates stored forecasts against real METAR observations, updates SHADOW candidate
 * (3-cycle promotion rule), and checks ACTIVE vs VALIDATED_PREVIOUS (>5% worse 3-cycle rollback).
 */
export async function runEvaluateAndLearnCycle(db) {
  const nowEpochSec = Math.floor(Date.now() / 1000);
  const windowStart = nowEpochSec - 3 * 86400;

  const obsSnap = await db
    .collection("observations_server")
    .where("obsEpochSec", ">=", windowStart)
    .orderBy("obsEpochSec", "desc")
    .limit(400)
    .get();
  const fcSnap = await db
    .collection("forecasts_server")
    .where("validEpochSec", ">=", windowStart)
    .where("validEpochSec", "<=", nowEpochSec)
    .orderBy("validEpochSec", "desc")
    .limit(1000)
    .get();

  const obsByStation = new Map();
  for (const doc of obsSnap.docs) {
    const o = doc.data();
    const list = obsByStation.get(o.stationId) || [];
    list.push(o);
    obsByStation.set(o.stationId, list);
  }

  const pairErrors = [];
  for (const doc of fcSnap.docs) {
    const fc = doc.data();
    const stationObs = obsByStation.get(fc.stationId || fc.locationId);
    if (!stationObs || !fc.sourceId) continue;
    // Match closest real observation within +/- 30 min
    let bestObs = null;
    let bestDiff = 1801;
    for (const o of stationObs) {
      const diff = Math.abs((o.obsEpochSec || 0) - (fc.validEpochSec || 0));
      if (diff < bestDiff) {
        bestDiff = diff;
        bestObs = o;
      }
    }
    if (!bestObs) continue;
    pairErrors.push(...computePairError({ forecast: fc, observation: bestObs, region: fc.region, nowEpochSec }));
  }

  const savedErr = await saveErrorRecordsIdempotent(db, pairErrors);

  // Compute recency-weighted error stats across last 30 days
  const stats = aggregateErrorMetrics(pairErrors, { nowEpochSec, halfLifeDays: 14 });
  const tempBySource = {};
  for (const s of stats) {
    if (s.parameter === "temperatureC") {
      const prev = tempBySource[s.sourceId];
      if (!prev || s.sampleCount > prev.sampleCount) tempBySource[s.sourceId] = s;
    }
  }

  const activeVersion = await ensureActiveModelVersion(db, nowEpochSec);
  const candidate = computeLearnedWeights({
    sourceIds: DEFAULT_ADAPTER_IDS,
    statsBySource: tempBySource,
    previousWeights: activeVersion.weights || {},
    parameter: "temperatureC",
  });

  // Compute weighted cycle MAE for ACTIVE vs SHADOW/PREVIOUS on same temperature pairs
  const evalMeanError = (weights) => {
    const errs = [];
    for (const [src, st] of Object.entries(tempBySource)) {
      if (Number.isFinite(st.mae) && Number.isFinite(weights[src])) {
        errs.push({ w: weights[src], e: st.mae });
      }
    }
    const wSum = errs.reduce((a, x) => a + x.w, 0);
    return wSum > 0 ? errs.reduce((a, x) => a + x.w * x.e, 0) / wSum : null;
  };

  const activeErr = evalMeanError(activeVersion.weights || {});
  const shadowSnap = await db.collection("model_versions_server").where("status", "==", "SHADOW").limit(1).get();
  const prevSnap = await db.collection("model_versions_server").where("status", "==", "VALIDATED_PREVIOUS").orderBy("demotedAtEpochSec", "desc").limit(1).get();

  let actionSummary = "NO_DATA";

  // 1. Check automatic rollback of ACTIVE against last validated version (>5% worse for 3 cycles)
  if (!prevSnap.empty && activeErr != null) {
    const prevDoc = prevSnap.docs[0];
    const prevVer = { id: prevDoc.id, ...prevDoc.data() };
    const baseline = Number.isFinite(prevVer.baselineError) ? prevVer.baselineError : evalMeanError(prevVer.weights || {});
    const rb = evaluateRollbackCycle({
      activeVersion,
      validatedPrevious: prevVer,
      activeCycleError: activeErr,
      previousBaselineError: baseline,
      nowEpochSec,
    });
    if (rb.action === "ROLLBACK") {
      await db.collection("model_versions_server").doc(activeVersion.versionId).set(rb.updatedRolledBack, { merge: true });
      await db.collection("model_versions_server").doc(prevVer.versionId).set(rb.updatedRestored, { merge: true });
      await appendAuditLog(db, rb.auditLog);
      return { errorsSaved: savedErr.saved, errorsDup: savedErr.dup, action: "ROLLBACK", activeVersionId: prevVer.versionId };
    } else if (rb.updatedActive) {
      await db.collection("model_versions_server").doc(activeVersion.versionId).set(rb.updatedActive, { merge: true });
      actionSummary = rb.action;
    }
  }

  // 2. Evaluate existing SHADOW candidate OR create a new SHADOW candidate when enough real data exists
  if (!shadowSnap.empty && activeErr != null) {
    const shDoc = shadowSnap.docs[0];
    const shadowVer = { id: shDoc.id, ...shDoc.data() };
    const shadowErr = evalMeanError(shadowVer.weights || {});
    const res = evaluateShadowCycle({
      activeVersion,
      shadowVersion: shadowVer,
      activeCycleError: activeErr,
      shadowCycleError: shadowErr,
      nowEpochSec,
    });
    if (res.action === "PROMOTE_SHADOW") {
      await db.collection("model_versions_server").doc(shadowVer.versionId).set(res.updatedShadow, { merge: true });
      await db.collection("model_versions_server").doc(activeVersion.versionId).set(res.updatedPreviousActive, { merge: true });
      await appendAuditLog(db, res.auditLog);
      actionSummary = "PROMOTE_SHADOW";
    } else if (res.action === "REJECT_SHADOW") {
      await db.collection("model_versions_server").doc(shadowVer.versionId).set(res.updatedShadow, { merge: true });
      await appendAuditLog(db, res.auditLog);
      actionSummary = "REJECT_SHADOW";
    } else if (res.updatedShadow) {
      await db.collection("model_versions_server").doc(shadowVer.versionId).set(res.updatedShadow, { merge: true });
      actionSummary = "CONTINUE_SHADOW";
    }
  } else if (candidate.usedLearning) {
    const nextVersionId = `v_${nowEpochSec}`;
    const shadowDoc = {
      versionId: nextVersionId,
      status: "SHADOW",
      weights: candidate.weights,
      biases: { temperatureC: candidate.biases },
      usedLearning: true,
      consecutiveBetterCycles: 0,
      consecutiveWorseCycles: 0,
      consecutiveRollbackCycles: 0,
      createdAtEpochSec: nowEpochSec,
      note: candidate.reason,
    };
    await db.collection("model_versions_server").doc(nextVersionId).set({
      ...shadowDoc,
      createdAt: FieldValue.serverTimestamp(),
    });
    await appendAuditLog(db, {
      eventType: "SHADOW_CREATED",
      fromVersionId: activeVersion.versionId,
      toVersionId: nextVersionId,
      timestampEpochSec: nowEpochSec,
      reason: `Neue Schatten-Version angelegt: ${candidate.reason}`,
    });
    actionSummary = "SHADOW_CREATED";
  }

  return {
    errorsSaved: savedErr.saved,
    errorsDup: savedErr.dup,
    statsGroups: stats.length,
    action: actionSummary,
    activeVersionId: activeVersion.versionId,
  };
}

export async function runCompactionJob(db) {
  const res = await compactOldErrors(db, { retentionDays: 90 });
  if (res.compacted > 0) {
    await appendAuditLog(db, {
      eventType: "DATA_COMPACTED",
      timestampEpochSec: Math.floor(Date.now() / 1000),
      reason: `${res.compacted} alte Fehler-Rohdaten (> 90 Tage) in ${res.rollupsUpdated} Monats-Rollups verdichtet.`,
    });
  }
  return res;
}
