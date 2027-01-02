/**
 * Spark-Free-Tier-optimized Firestore storage layer for CYBER WEATHER background jobs.
 *
 * Design principles:
 *   - MAX 5 active rounded locations (0.1° privacy grid, deduplicated from `user_locations`).
 *   - Exactly 1 IMMUTABLE document per source and run in `source_runs_server`
 *     (all canonical lead hours packed into `points[]` instead of 14 separate docs).
 *   - Exactly 1 compact evaluation ledger per location/day in `evaluations_server`
 *     so the same forecast is NEVER evaluated twice across retries/catch-ups.
 *   - Daily error statistics (`daily_stats_server`): 1 doc per
 *     (dateUtc, locationId, sourceId, parameter, horizonBucket) for cheap daily learning.
 *   - Old raw docs compacted/pruned to stay comfortably within Spark limits (1 GiB, 20k writes/d).
 */

import { sanitizeDocId, createImmutable } from "../../functions/src/storage.js";
import { normalizeLocationDoc, inferRegionFromLatLon, clampLatLon, makeRoundedLocationId } from "../../functions/src/location_registry.js";
import { estimateDocBytes, utcDateKey } from "./usage_meter.js";

export const MAX_TRACKED_LOCATIONS = 5;

const DEFAULT_FALLBACK_STATIONS = [
  { icao: "LSZH", city: "Zürich", countryCode: "CH", region: "EUROPE", lat: 47.46, lon: 8.55 },
  { icao: "LSGG", city: "Genf", countryCode: "CH", region: "EUROPE", lat: 46.24, lon: 6.11 },
];

export const RETENTION_DAYS = Object.freeze({
  sourceRuns: 14,
  aggregatedArchive: 30,
  observations: 30,
  evaluations: 14,
  jobRuns: 30,
  dailyStatsBeforeMonthlyRollup: 180,
});

function roundNum(v, decimals = 1) {
  if (v == null || !Number.isFinite(Number(v))) return null;
  const f = 10 ** decimals;
  return Math.round(Number(v) * f) / f;
}

export function compactForecastPoint(pt) {
  return {
    v: Number(pt.validEpochSec),
    lh: Number(pt.leadHours),
    hb: String(pt.horizonBucket || "0_6h"),
    t: roundNum(pt.temperatureC, 1),
    fl: roundNum(pt.feelsLikeC, 1),
    pp: roundNum(pt.precipProbPct, 0),
    pm: roundNum(pt.precipMm, 2),
    ws: roundNum(pt.windSpeedKmh, 1),
    wd: pt.windDirectionDeg != null && Number.isFinite(Number(pt.windDirectionDeg))
      ? ((Math.round(Number(pt.windDirectionDeg)) % 360) + 360) % 360
      : null,
    pr: roundNum(pt.pressureHpa, 1),
    hu: roundNum(pt.humidityPct, 0),
    cc: roundNum(pt.cloudCoverPct, 0),
  };
}

export function expandForecastPoint(cp, meta) {
  return {
    sourceId: meta.sourceId,
    locationId: meta.locationId,
    stationId: meta.stationId || meta.locationId,
    region: meta.region || "EUROPE",
    issuedEpochSec: meta.issuedHourEpochSec,
    validEpochSec: cp.v,
    leadHours: cp.lh,
    horizonBucket: cp.hb,
    modelVersionId: meta.modelVersionId || "",
    temperatureC: cp.t,
    feelsLikeC: cp.fl,
    precipProbPct: cp.pp,
    precipMm: cp.pm,
    windSpeedKmh: cp.ws,
    windDirectionDeg: cp.wd,
    pressureHpa: cp.pr,
    humidityPct: cp.hu,
    cloudCoverPct: cp.cc,
  };
}

/**
 * Reads active rounded user locations from `user_locations`, deduplicates by `locationId`,
 * and caps strictly at MAX_TRACKED_LOCATIONS (5) to protect Spark Free Tier quotas.
 */
export async function loadCappedTrackedLocations(db, meter, { maxLocations = MAX_TRACKED_LOCATIONS, fallbackStations = DEFAULT_FALLBACK_STATIONS } = {}) {
  const cap = Math.max(1, Math.min(MAX_TRACKED_LOCATIONS, Number(maxLocations) || MAX_TRACKED_LOCATIONS));
  const snap = await db.collection("user_locations").where("enabled", "==", true).limit(50).get();
  meter?.addRead(Math.max(1, snap.size));

  const byId = new Map();
  for (const doc of snap.docs) {
    const raw = doc.data();
    const norm = normalizeLocationDoc(raw);
    if (!norm) continue;
    const updatedAt = Number(raw?.updatedAtEpochSec || 0);
    const prev = byId.get(norm.locationId);
    if (!prev || updatedAt > prev.updatedAtEpochSec) {
      byId.set(norm.locationId, { ...norm, updatedAtEpochSec: updatedAt });
    }
  }

  if (byId.size > 0) {
    const sorted = Array.from(byId.values()).sort((a, b) => b.updatedAtEpochSec - a.updatedAtEpochSec);
    return {
      locations: sorted.slice(0, cap),
      totalUniqueFound: sorted.length,
      cappedCount: Math.max(0, sorted.length - cap),
      usedFallback: false,
    };
  }

  const fallback = fallbackStations.slice(0, cap).map((st) => {
    const c = clampLatLon(st.lat, st.lon);
    const locationId = st.icao || makeRoundedLocationId(c.lat, c.lon);
    return {
      locationId,
      id: locationId,
      lat: c.lat,
      lon: c.lon,
      label: st.city || locationId,
      countryCode: st.countryCode || "",
      region: st.region || inferRegionFromLatLon(c.lat, c.lon),
      stationIcao: st.icao || null,
      isUserLocation: false,
      updatedAtEpochSec: 0,
    };
  });
  return {
    locations: fallback,
    totalUniqueFound: fallback.length,
    cappedCount: 0,
    usedFallback: true,
  };
}

/**
 * Saves 1 IMMUTABLE document per source & run in `source_runs_server`.
 * Never overwrites existing run documents.
 */
export async function saveSourceRunImmutable(db, meter, runPayload, opts = {}) {
  const id = sanitizeDocId(`${runPayload.locationId}_${runPayload.sourceId}_${runPayload.issuedHourEpochSec}`);
  const docData = {
    locationId: runPayload.locationId,
    sourceId: runPayload.sourceId,
    region: runPayload.region,
    latRounded: runPayload.latRounded,
    lonRounded: runPayload.lonRounded,
    issuedHourEpochSec: runPayload.issuedHourEpochSec,
    modelVersionId: runPayload.modelVersionId,
    points: (runPayload.points || []).map(compactForecastPoint),
    pointCount: (runPayload.points || []).length,
  };
  const outcome = await createImmutable(db, "source_runs_server", id, docData, opts);
  if (outcome === "SAVED") meter?.addWrite(1, estimateDocBytes(docData));
  else meter?.addRead(1);
  return { id, outcome };
}

/**
 * Saves 1 IMMUTABLE combined forecast document per location & run in `aggregated_forecasts_archive_server`,
 * and updates the single latest display doc in `aggregated_forecasts_server/{locationId}`.
 */
export async function saveAggregatedRunSpark(db, meter, { location, issuedHourEpochSec, modelVersion, biasesApplied, availableSources, degraded, sourceErrors, points }, opts = {}) {
  const archiveId = sanitizeDocId(`${location.locationId}_${modelVersion.versionId}_${issuedHourEpochSec}`);
  const compactPoints = (points || []).map((p) => ({
    v: p.validEpochSec,
    t: roundNum(p.temperatureC, 1),
    tStd: roundNum(p.temperatureSpreadStd, 2),
    ws: roundNum(p.windSpeedKmh, 1),
    wd: p.windDirectionDeg != null ? Math.round(p.windDirectionDeg) : null,
    pp: roundNum(p.precipProbPct, 0),
    pm: roundNum(p.precipMm, 2),
    conf: p.confidencePct ?? null,
    out: (p.outlierSources || []).length,
  }));

  const archiveDoc = {
    locationId: location.locationId,
    label: location.label,
    region: location.region,
    issuedHourEpochSec,
    modelVersionId: modelVersion.versionId,
    activeWeights: modelVersion.weights || {},
    biasesApplied: biasesApplied || {},
    sourcesAvailable: availableSources || [],
    degraded: Boolean(degraded),
    points: compactPoints,
  };

  const outcome = await createImmutable(db, "aggregated_forecasts_archive_server", archiveId, archiveDoc, opts);
  if (outcome === "SAVED") meter?.addWrite(1, estimateDocBytes(archiveDoc));
  else meter?.addRead(1);

  const tsVal = opts.serverTimestampFn ? opts.serverTimestampFn() : new Date(issuedHourEpochSec * 1000).toISOString();
  const liveDoc = {
    locationId: location.locationId,
    city: location.label,
    region: location.region,
    latRounded: location.lat,
    lonRounded: location.lon,
    modelVersionId: modelVersion.versionId,
    activeWeights: modelVersion.weights || {},
    activeBiases: biasesApplied || {},
    sourcesAvailable: availableSources || [],
    degraded: Boolean(degraded),
    sourceErrors: (sourceErrors || []).slice(0, 6),
    points: compactPoints.slice(0, 24),
    updatedAtEpochSec: issuedHourEpochSec,
    updatedAt: tsVal,
  };
  await db.collection("aggregated_forecasts_server").doc(sanitizeDocId(location.locationId)).set(liveDoc);
  meter?.addWrite(1, estimateDocBytes(liveDoc));

  return { archiveId, outcome };
}

/**
 * Saves 1 IMMUTABLE real observation document per station & rounded hour.
 */
export async function saveHourlyObservationImmutable(db, meter, obs, location, opts = {}) {
  const obsHourEpochSec = Math.floor(obs.obsEpochSec / 3600) * 3600;
  const id = sanitizeDocId(`${obs.stationId}_${obsHourEpochSec}`);
  const docData = {
    stationId: obs.stationId,
    locationId: location.locationId,
    region: location.region,
    distanceKm: obs.distanceKm ?? null,
    obsEpochSec: obs.obsEpochSec,
    obsHourEpochSec,
    obsAtUtc: obs.obsAtUtc,
    tempC: obs.tempC ?? null,
    windKmh: obs.windKmh ?? null,
    windDirDeg: obs.windDirDeg ?? null,
    pressureHpa: obs.pressureHpa ?? null,
    precipMm: obs.precipMm ?? null,
    rainObserved: Boolean(obs.rainObserved),
    wxString: obs.wxString || "",
    weatherRegime: obs.weatherRegime || "MIXED_STANDARD",
    source: obs.source || "aviationweather_metar",
  };
  const outcome = await createImmutable(db, "observations_server", id, docData, opts);
  if (outcome === "SAVED") meter?.addWrite(1, estimateDocBytes(docData));
  else meter?.addRead(1);
  return { id, outcome };
}

/**
 * Reads/writes a single compact evaluation ledger per (locationId, dateUtc) so the exact
 * same forecast point is NEVER evaluated twice — using only 1 read + 1 write per hour.
 */
export async function loadEvaluationLedger(db, meter, locationId, dateUtc) {
  const id = sanitizeDocId(`${locationId}_${dateUtc}`);
  const snap = await db.collection("evaluations_server").doc(id).get();
  meter?.addRead(1);
  const existing = snap.exists ? snap.data()?.evaluatedKeys || [] : [];
  return { id, keys: new Set(existing) };
}

export async function saveEvaluationLedger(db, meter, ledgerId, locationId, dateUtc, keySet, opts = {}) {
  const keys = Array.from(keySet);
  const tsVal = opts.serverTimestampFn ? opts.serverTimestampFn() : new Date().toISOString();
  const docData = {
    locationId,
    dateUtc,
    evaluatedKeys: keys.slice(-2000),
    evaluatedCount: keys.length,
    updatedAt: tsVal,
  };
  await db.collection("evaluations_server").doc(ledgerId).set(docData, { merge: false });
  meter?.addWrite(1, estimateDocBytes(docData));
}

/**
 * Merges newly computed pair errors into compact daily statistics (`daily_stats_server`).
 * 1 document per (dateUtc, locationId, sourceId, parameter, horizonBucket).
 * Keeps a bounded sample list (`recentSamples`, max 4/day/doc) for backtesting & bias checks.
 */
export async function mergeDailyErrorStats(db, meter, errorRecords, opts = {}) {
  if (!errorRecords || errorRecords.length === 0) return { docsUpdated: 0 };

  const buckets = new Map();
  for (const r of errorRecords) {
    const dateUtc = utcDateKey(r.obsEpochSec || r.validEpochSec);
    const id = sanitizeDocId(`${dateUtc}_${r.locationId}_${r.sourceId}_${r.parameter}_${r.horizonBucket}`);
    let b = buckets.get(id);
    if (!b) {
      b = {
        id,
        dateUtc,
        obsEpochSec: r.obsEpochSec || r.validEpochSec,
        locationId: r.locationId,
        region: r.region || "EUROPE",
        sourceId: r.sourceId,
        parameter: r.parameter,
        horizonBucket: r.horizonBucket,
        count: 0,
        sumAbsErr: 0,
        sumSignedErr: 0,
        sumBrier: 0,
        sumAngle: 0,
        signedCount: 0,
        brierCount: 0,
        angleCount: 0,
        regimeCounts: {},
        versionCounts: {},
        newSamples: [],
      };
      buckets.set(id, b);
    }
    b.count++;
    if (r.obsEpochSec && r.obsEpochSec > b.obsEpochSec) b.obsEpochSec = r.obsEpochSec;
    if (Number.isFinite(r.absError)) b.sumAbsErr += r.absError;
    if (Number.isFinite(r.signedError)) {
      b.sumSignedErr += r.signedError;
      b.signedCount++;
    }
    if (Number.isFinite(r.brierTerm)) {
      b.sumBrier += r.brierTerm;
      b.brierCount++;
    }
    if (Number.isFinite(r.windAngleErrorDeg)) {
      b.sumAngle += r.windAngleErrorDeg;
      b.angleCount++;
    }
    const regime = r.weatherRegime || "MIXED_STANDARD";
    b.regimeCounts[regime] = (b.regimeCounts[regime] || 0) + 1;
    if (r.modelVersionId) {
      b.versionCounts[r.modelVersionId] = (b.versionCounts[r.modelVersionId] || 0) + 1;
    }
    if (
      r.parameter === "temperatureC" &&
      Number.isFinite(r.observedValue) &&
      Number.isFinite(r.forecastValue) &&
      b.newSamples.length < 4
    ) {
      b.newSamples.push({
        v: Number(r.validEpochSec),
        o: Number(r.observedValue),
        f: Number(r.forecastValue),
        mv: String(r.modelVersionId || ""),
      });
    }
  }

  let docsUpdated = 0;
  for (const b of buckets.values()) {
    const ref = db.collection("daily_stats_server").doc(b.id);
    const snap = await ref.get();
    meter?.addRead(1);
    const prev = snap.exists ? snap.data() : {};

    const sampleCount = (Number(prev.sampleCount) || 0) + b.count;
    const sumAbsErr = (Number(prev.sumAbsErr) || 0) + b.sumAbsErr;
    const sumSignedErr = (Number(prev.sumSignedErr) || 0) + b.sumSignedErr;
    const signedCount = (Number(prev.signedCount) || 0) + b.signedCount;
    const sumBrier = (Number(prev.sumBrier) || 0) + b.sumBrier;
    const brierCount = (Number(prev.brierCount) || 0) + b.brierCount;
    const sumAngle = (Number(prev.sumAngle) || 0) + b.sumAngle;
    const angleCount = (Number(prev.angleCount) || 0) + b.angleCount;

    const regimeCounts = { ...(prev.regimeCounts || {}) };
    for (const [k, v] of Object.entries(b.regimeCounts)) regimeCounts[k] = (regimeCounts[k] || 0) + v;

    const versionCounts = { ...(prev.versionCounts || {}) };
    for (const [k, v] of Object.entries(b.versionCounts)) versionCounts[k] = (versionCounts[k] || 0) + v;

    const existingSamples = Array.isArray(prev.recentSamples) ? prev.recentSamples : [];
    const seenValid = new Set(existingSamples.map((s) => s.v));
    const mergedSamples = [...existingSamples];
    for (const s of b.newSamples) {
      if (!seenValid.has(s.v) && mergedSamples.length < 4) {
        mergedSamples.push(s);
        seenValid.add(s.v);
      }
    }

    const tsVal = opts.serverTimestampFn ? opts.serverTimestampFn() : new Date().toISOString();
    const docData = {
      dateUtc: b.dateUtc,
      obsEpochSec: b.obsEpochSec,
      locationId: b.locationId,
      region: b.region,
      sourceId: b.sourceId,
      parameter: b.parameter,
      horizonBucket: b.horizonBucket,
      sampleCount,
      sumAbsErr: Math.round(sumAbsErr * 1000) / 1000,
      sumSignedErr: Math.round(sumSignedErr * 1000) / 1000,
      signedCount,
      sumBrier: Math.round(sumBrier * 10000) / 10000,
      brierCount,
      sumAngle: Math.round(sumAngle * 10) / 10,
      angleCount,
      mae: sampleCount > 0 ? Math.round((sumAbsErr / sampleCount) * 1000) / 1000 : null,
      bias: signedCount > 0 ? Math.round((sumSignedErr / signedCount) * 1000) / 1000 : null,
      brierScore: brierCount > 0 ? Math.round((sumBrier / brierCount) * 10000) / 10000 : null,
      windAngleErrorDeg: angleCount > 0 ? Math.round((sumAngle / angleCount) * 10) / 10 : null,
      regimeCounts,
      versionCounts,
      recentSamples: mergedSamples,
      updatedAt: tsVal,
    };

    await ref.set(docData);
    meter?.addWrite(1, estimateDocBytes(docData));
    docsUpdated++;
  }
  return { docsUpdated };
}

/**
 * Reconstructs recency-weighted error stats, diagnosis pseudo-records, and historical
 * backtest pairs purely from compact `daily_stats_server` documents.
 */
export function buildLearningInputsFromDailyStats(dailyDocs, { nowEpochSec = Math.floor(Date.now() / 1000), halfLifeDays = 14 } = {}) {
  const bySourceTemp = new Map();
  const pseudoErrors = [];
  const pairsByEpoch = new Map();
  let totalComparisons = 0;

  for (const d of dailyDocs) {
    const count = Number(d.sampleCount || 0);
    if (count <= 0) continue;
    totalComparisons += count;

    const ageDays = Math.max(0, (nowEpochSec - (d.obsEpochSec || nowEpochSec)) / 86400);
    const decay = Math.pow(0.5, ageDays / Math.max(1, halfLifeDays));
    const effectiveW = count * decay;

    if (d.parameter === "temperatureC") {
      let cur = bySourceTemp.get(d.sourceId);
      if (!cur) {
        cur = { sourceId: d.sourceId, parameter: "temperatureC", sampleCount: 0, wSum: 0, wAbsErr: 0, wSignedErr: 0 };
        bySourceTemp.set(d.sourceId, cur);
      }
      cur.sampleCount += count;
      cur.wSum += effectiveW;
      const mae = count > 0 ? Number(d.sumAbsErr || 0) / count : 0;
      const bias = Number(d.signedCount || 0) > 0 ? Number(d.sumSignedErr || 0) / Number(d.signedCount) : 0;
      cur.wAbsErr += effectiveW * mae;
      cur.wSignedErr += effectiveW * bias;

      if (Array.isArray(d.recentSamples)) {
        for (const s of d.recentSamples) {
          const key = `${s.v}`;
          let entry = pairsByEpoch.get(key);
          if (!entry) {
            entry = { validEpochSec: s.v, observedValue: s.o, bySource: {} };
            pairsByEpoch.set(key, entry);
          }
          entry.bySource[d.sourceId] = s.f;
        }
      }
    }

    // Build compact diagnosis record per daily bucket (preserving regime & version attribution)
    const regimes = d.regimeCounts && typeof d.regimeCounts === "object" ? Object.entries(d.regimeCounts) : [["MIXED_STANDARD", count]];
    const topRegime = regimes.sort((a, b) => b[1] - a[1])[0]?.[0] || "MIXED_STANDARD";
    const versionEntries = d.versionCounts && typeof d.versionCounts === "object" ? Object.keys(d.versionCounts) : [""];
    const meanAbs = Number.isFinite(d.mae) ? d.mae : Number(d.sumAbsErr || 0) / count;
    const meanSigned = Number.isFinite(d.bias) ? d.bias : (d.signedCount > 0 ? Number(d.sumSignedErr || 0) / d.signedCount : null);

    for (const mvId of versionEntries.slice(0, 2)) {
      pseudoErrors.push({
        sourceId: d.sourceId,
        parameter: d.parameter,
        horizonBucket: d.horizonBucket,
        weatherRegime: topRegime,
        modelVersionId: mvId || "",
        absError: meanAbs,
        signedError: meanSigned,
        sampleCount: count,
      });
    }
  }

  const tempStatsBySource = {};
  for (const [src, acc] of bySourceTemp.entries()) {
    tempStatsBySource[src] = {
      sourceId: src,
      parameter: "temperatureC",
      sampleCount: acc.sampleCount,
      mae: acc.wSum > 0 ? Math.round((acc.wAbsErr / acc.wSum) * 1000) / 1000 : null,
      bias: acc.wSum > 0 ? Math.round((acc.wSignedErr / acc.wSum) * 1000) / 1000 : null,
    };
  }

  const historyPairs = Array.from(pairsByEpoch.values()).filter((p) => Object.keys(p.bySource).length >= 2);
  return { tempStatsBySource, pseudoErrors, historyPairs, totalComparisons };
}

async function deleteExpiredDocs(db, meter, collectionName, timeField, cutoffVal, maxDocs = 150) {
  const snap = await db
    .collection(collectionName)
    .where(timeField, "<", cutoffVal)
    .limit(maxDocs)
    .get();
  meter?.addRead(Math.max(1, snap.size));
  if (snap.empty) return 0;

  const batch = db.batch();
  for (const doc of snap.docs) batch.delete(doc.ref);
  await batch.commit();
  meter?.addDelete(snap.size);
  return snap.size;
}

/**
 * Compacts raw operational data and rolls old daily stats (> 180 days) into permanent
 * monthly rollups (`error_rollups_server`) to keep Firestore well within Spark limits.
 */
export async function compactSparkArchive(db, meter, { nowEpochSec = Math.floor(Date.now() / 1000), maxPerCollection = 150, serverTimestampFn = null } = {}) {
  const deletedSourceRuns = await deleteExpiredDocs(
    db, meter, "source_runs_server", "issuedHourEpochSec",
    nowEpochSec - RETENTION_DAYS.sourceRuns * 86400, maxPerCollection
  );
  const deletedAggArchive = await deleteExpiredDocs(
    db, meter, "aggregated_forecasts_archive_server", "issuedHourEpochSec",
    nowEpochSec - RETENTION_DAYS.aggregatedArchive * 86400, maxPerCollection
  );
  const deletedObservations = await deleteExpiredDocs(
    db, meter, "observations_server", "obsEpochSec",
    nowEpochSec - RETENTION_DAYS.observations * 86400, maxPerCollection
  );
  const deletedJobRuns = await deleteExpiredDocs(
    db, meter, "job_runs_server", "finishedAtEpochSec",
    nowEpochSec - RETENTION_DAYS.jobRuns * 86400, maxPerCollection
  );

  // Prune old evaluation ledgers (> 14 days)
  const evalCutoffDate = utcDateKey(nowEpochSec - RETENTION_DAYS.evaluations * 86400);
  const deletedEvaluations = await deleteExpiredDocs(
    db, meter, "evaluations_server", "dateUtc", evalCutoffDate, maxPerCollection
  );

  // Roll daily_stats_server older than 180 days into permanent monthly error_rollups_server
  const rollupCutoffSec = nowEpochSec - RETENTION_DAYS.dailyStatsBeforeMonthlyRollup * 86400;
  const oldStatsSnap = await db
    .collection("daily_stats_server")
    .where("obsEpochSec", "<", rollupCutoffSec)
    .limit(maxPerCollection)
    .get();
  meter?.addRead(Math.max(1, oldStatsSnap.size));

  let compactedDailyStats = 0;
  let rollupsUpdated = 0;
  if (!oldStatsSnap.empty) {
    const monthly = new Map();
    for (const doc of oldStatsSnap.docs) {
      const d = doc.data();
      const month = String(d.dateUtc || utcDateKey(d.obsEpochSec)).slice(0, 7);
      const key = sanitizeDocId(`${month}_${d.locationId}_${d.sourceId}_${d.parameter}_${d.horizonBucket}`);
      let b = monthly.get(key);
      if (!b) {
        b = {
          month,
          locationId: d.locationId,
          region: d.region || "EUROPE",
          sourceId: d.sourceId,
          parameter: d.parameter,
          horizonBucket: d.horizonBucket,
          sampleCount: 0,
          sumAbsErr: 0,
          sumSignedErr: 0,
          signedCount: 0,
          sumBrier: 0,
          brierCount: 0,
          sumAngle: 0,
          angleCount: 0,
        };
        monthly.set(key, b);
      }
      b.sampleCount += Number(d.sampleCount || 0);
      b.sumAbsErr += Number(d.sumAbsErr || 0);
      b.sumSignedErr += Number(d.sumSignedErr || 0);
      b.signedCount += Number(d.signedCount || 0);
      b.sumBrier += Number(d.sumBrier || 0);
      b.brierCount += Number(d.brierCount || 0);
      b.sumAngle += Number(d.sumAngle || 0);
      b.angleCount += Number(d.angleCount || 0);
    }

    const tsVal = serverTimestampFn ? serverTimestampFn() : new Date(nowEpochSec * 1000).toISOString();
    for (const [rollupId, b] of monthly.entries()) {
      const ref = db.collection("error_rollups_server").doc(rollupId);
      const prevSnap = await ref.get();
      meter?.addRead(1);
      const prev = prevSnap.exists ? prevSnap.data() : {};
      const sampleCount = (Number(prev.sampleCount) || 0) + b.sampleCount;
      const sumAbsErr = (Number(prev.sumAbsErr) || 0) + b.sumAbsErr;
      const sumSignedErr = (Number(prev.sumSignedErr) || 0) + b.sumSignedErr;
      const signedCount = (Number(prev.signedCount) || 0) + b.signedCount;
      const sumBrier = (Number(prev.sumBrier) || 0) + b.sumBrier;
      const brierCount = (Number(prev.brierCount) || 0) + b.brierCount;
      const sumAngle = (Number(prev.sumAngle) || 0) + b.sumAngle;
      const angleCount = (Number(prev.angleCount) || 0) + b.angleCount;

      const rollupDoc = {
        month: b.month,
        locationId: b.locationId,
        region: b.region,
        sourceId: b.sourceId,
        parameter: b.parameter,
        horizonBucket: b.horizonBucket,
        sampleCount,
        sumAbsErr: Math.round(sumAbsErr * 1000) / 1000,
        sumSignedErr: Math.round(sumSignedErr * 1000) / 1000,
        signedCount,
        sumBrier: Math.round(sumBrier * 10000) / 10000,
        brierCount,
        sumAngle: Math.round(sumAngle * 10) / 10,
        angleCount,
        mae: sampleCount > 0 ? Math.round((sumAbsErr / sampleCount) * 1000) / 1000 : null,
        bias: signedCount > 0 ? Math.round((sumSignedErr / signedCount) * 1000) / 1000 : null,
        brierScore: brierCount > 0 ? Math.round((sumBrier / brierCount) * 10000) / 10000 : null,
        windAngleErrorDeg: angleCount > 0 ? Math.round((sumAngle / angleCount) * 10) / 10 : null,
        updatedAt: tsVal,
      };
      await ref.set(rollupDoc);
      meter?.addWrite(1, estimateDocBytes(rollupDoc));
      rollupsUpdated++;
    }

    const batch = db.batch();
    for (const doc of oldStatsSnap.docs) batch.delete(doc.ref);
    await batch.commit();
    meter?.addDelete(oldStatsSnap.size);
    compactedDailyStats = oldStatsSnap.size;
  }

  return {
    deletedSourceRuns,
    deletedAggArchive,
    deletedObservations,
    deletedJobRuns,
    deletedEvaluations,
    compactedDailyStats,
    rollupsUpdated,
  };
}
