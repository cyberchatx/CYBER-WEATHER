/**
 * Post-rollback failure diagnosis, weather-regime classification, rejected-config
 * fingerprinting, and historical backtesting for CYBER WEATHER.
 */

import { createHash } from "node:crypto";

/**
 * Derives a clear, transparent weather regime from real station observations.
 */
export function classifyWeatherRegime(observation) {
  if (!observation) return "UNKNOWN";
  const temp = observation.tempC;
  const wind = observation.windKmh;
  const rain = observation.rainObserved === true || (Number.isFinite(observation.precipMm) && observation.precipMm >= 0.5);
  const wx = String(observation.wxString || "");

  if (Number.isFinite(wind) && wind >= 40) return "WINDY_GUSTY";
  if (/TS/.test(wx) || (Number.isFinite(observation.precipMm) && observation.precipMm >= 3.0)) return "HEAVY_RAIN";
  if (rain) return "RAIN_WET";
  if (Number.isFinite(temp) && temp <= 0.5) return "FROST_COLD";
  if (Number.isFinite(temp) && temp >= 28.0) return "HEAT_WARM";
  if (Number.isFinite(wind) && wind <= 12 && !rain) return "CALM_DRY";
  return "MIXED_STANDARD";
}

/**
 * Deterministic SHA-256 fingerprint of rounded weights + biases so rejected
 * configurations are remembered permanently and NEVER reused.
 */
export function configFingerprint(weights = {}, biases = {}) {
  const canonicalWeights = {};
  for (const k of Object.keys(weights).sort()) {
    const v = Number(weights[k]);
    canonicalWeights[k] = Number.isFinite(v) ? Math.round(v * 100) / 100 : 0; // 1 PP resolution prevents trivial re-proposals
  }
  const canonicalBiases = {};
  for (const k of Object.keys(biases).sort()) {
    const inner = biases[k];
    if (inner && typeof inner === "object") {
      canonicalBiases[k] = {};
      for (const ik of Object.keys(inner).sort()) {
        const iv = Number(inner[ik]);
        canonicalBiases[k][ik] = Number.isFinite(iv) ? Math.round(iv * 10) / 10 : 0;
      }
    } else if (Number.isFinite(Number(inner))) {
      canonicalBiases[k] = Math.round(Number(inner) * 10) / 10;
    }
  }
  const payload = JSON.stringify({ w: canonicalWeights, b: canonicalBiases });
  return createHash("sha256").update(payload).digest("hex").slice(0, 24);
}

/**
 * Analyzes where a rolled-back version performed badly across:
 *   - sourceId
 *   - parameter
 *   - horizonBucket
 *   - weatherRegime
 * Returns ranked root causes and multiplicative error penalties per source to feed
 * directly into the next learning step from the restored validated version.
 */
export function analyzeRollbackFailure(errorRecords, { badVersionId = "", badWeights = {} } = {}) {
  const bySource = new Map();
  const byParam = new Map();
  const byHorizon = new Map();
  const byRegime = new Map();
  const byBucket = new Map();

  const add = (map, key, absErr) => {
    if (!key || !Number.isFinite(absErr)) return;
    const prev = map.get(key) || { count: 0, sum: 0 };
    prev.count++;
    prev.sum += absErr;
    map.set(key, prev);
  };

  const versionMatches = badVersionId
    ? errorRecords.filter((r) => r.modelVersionId === badVersionId)
    : [];
  const usedSharedHistory = versionMatches.length === 0 && errorRecords.length > 0;
  const targetRecords = versionMatches.length > 0 ? versionMatches : errorRecords;

  for (const r of targetRecords) {
    const err = Number.isFinite(r.absError) ? r.absError : null;
    if (err == null) continue;
    add(bySource, r.sourceId, err);
    add(byParam, r.parameter, err);
    add(byHorizon, r.horizonBucket, err);
    add(byRegime, r.weatherRegime || "UNKNOWN", err);
    add(byBucket, `${r.sourceId}|${r.parameter}|${r.horizonBucket}|${r.weatherRegime || "UNKNOWN"}`, err);
  }

  const rank = (map) =>
    Array.from(map.entries())
      .map(([key, v]) => ({ key, sampleCount: v.count, meanAbsError: Math.round((v.sum / v.count) * 1000) / 1000 }))
      .sort((a, b) => b.meanAbsError - a.meanAbsError);

  const rankedSources = rank(bySource);
  const rankedParams = rank(byParam);
  const rankedHorizons = rank(byHorizon);
  const rankedRegimes = rank(byRegime);
  const worstBuckets = rank(byBucket).slice(0, 5);

  // Derive targeted failure penalties (1.0 = neutral, > 1.0 = down-weight source in next learning cycle)
  const failurePenalties = {};
  const sourceMean = rankedSources.length > 0
    ? rankedSources.reduce((a, s) => a + s.meanAbsError, 0) / rankedSources.length
    : 0;
  for (const s of rankedSources) {
    const overWeighted = Number(badWeights[s.key] || 0) >= 0.35;
    if (sourceMean > 0 && s.meanAbsError > sourceMean * 1.1) {
      failurePenalties[s.key] = overWeighted ? 1.35 : 1.2;
    } else {
      failurePenalties[s.key] = 1.0;
    }
  }

  const worstSource = rankedSources[0] || null;
  const worstParam = rankedParams[0] || null;
  const worstHorizon = rankedHorizons[0] || null;
  const worstRegime = rankedRegimes[0] || null;

  const basisNote = usedSharedHistory ? " (Basis: gemeinsame Quellen-Fehlerhistorie)" : "";
  const summary = worstSource
    ? `Hauptfehler bei ${badVersionId || "schlechter Version"}${basisNote}: Quelle ${worstSource.key} (MAE ${worstSource.meanAbsError}), Parameter ${worstParam?.key || "—"}, Horizont ${worstHorizon?.key || "—"}, Wetterlage ${worstRegime?.key || "—"}.`
    : `Keine detaillierten Fehlerdatensätze für ${badVersionId || "schlechte Version"} verfügbar.`;

  return {
    badVersionId,
    usedSharedHistory,
    summary,
    bySource: rankedSources,
    byParameter: rankedParams,
    byHorizon: rankedHorizons,
    byWeatherRegime: rankedRegimes,
    worstBuckets,
    failurePenalties,
  };
}

/**
 * Replays historical paired forecast/observation records on the EXACT SAME timestamps
 * to compare a candidate version (weights + biases) against the currently active/validated
 * baseline BEFORE allowing the candidate into shadow mode.
 *
 * historyPairs: [{ validEpochSec, observedValue, bySource: { [sourceId]: forecastValue } }]
 */
export function backtestCandidateOnHistory({
  historyPairs,
  candidateWeights = {},
  candidateBiases = {},
  baselineWeights = {},
  baselineBiases = {},
  parameter = "temperatureC",
  minPairs = 5,
}) {
  if (!Array.isArray(historyPairs) || historyPairs.length < minPairs) {
    return {
      passed: false,
      candidateMae: null,
      baselineMae: null,
      improvementPct: 0,
      sampleCount: Array.isArray(historyPairs) ? historyPairs.length : 0,
      reason: `Zu wenige historische Vergleichspaare für Backtest (${Array.isArray(historyPairs) ? historyPairs.length : 0} < ${minPairs}).`,
    };
  }

  const predict = (bySource, weights, biases) => {
    let wSum = 0;
    let vSum = 0;
    for (const [src, rawVal] of Object.entries(bySource || {})) {
      if (!Number.isFinite(rawVal)) continue;
      const w = Number.isFinite(weights[src]) && weights[src] > 0 ? weights[src] : 0;
      if (w <= 0) continue;
      const b = Number.isFinite(biases?.[src]?.[parameter])
        ? biases[src][parameter]
        : Number.isFinite(biases?.[parameter]?.[src])
          ? biases[parameter][src]
          : 0;
      const effBias = parameter === "precipMm" ? Math.min(0, b) : b;
      vSum += w * (rawVal - effBias);
      wSum += w;
    }
    return wSum > 0 ? vSum / wSum : null;
  };

  let candErrSum = 0;
  let baseErrSum = 0;
  let n = 0;

  for (const pair of historyPairs) {
    if (!Number.isFinite(pair?.observedValue)) continue;
    const cPred = predict(pair.bySource, candidateWeights, candidateBiases);
    const bPred = predict(pair.bySource, baselineWeights, baselineBiases);
    if (cPred == null || bPred == null) continue;
    candErrSum += Math.abs(cPred - pair.observedValue);
    baseErrSum += Math.abs(bPred - pair.observedValue);
    n++;
  }

  if (n < minPairs) {
    return {
      passed: false,
      candidateMae: null,
      baselineMae: null,
      improvementPct: 0,
      sampleCount: n,
      reason: `Zu wenige gemeinsame Backtest-Paare (${n} < ${minPairs}).`,
    };
  }

  const candidateMae = Math.round((candErrSum / n) * 1000) / 1000;
  const baselineMae = Math.round((baseErrSum / n) * 1000) / 1000;
  const improvementPct = baselineMae > 0
    ? Math.round(((baselineMae - candidateMae) / baselineMae) * 1000) / 10
    : 0;
  const passed = candidateMae < baselineMae;

  return {
    passed,
    candidateMae,
    baselineMae,
    improvementPct,
    sampleCount: n,
    reason: passed
      ? `Backtest bestanden (${n} Paare): Kandidat MAE ${candidateMae} < Basis ${baselineMae} (${improvementPct > 0 ? "+" : ""}${improvementPct}% besser).`
      : `Backtest abgelehnt (${n} Paare): Kandidat MAE ${candidateMae} >= Basis ${baselineMae}.`,
  };
}
