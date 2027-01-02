/**
 * Controlled self-learning, error analysis, shadow-mode promotion, and automatic rollback engine.
 *
 * Guarantees:
 *   - Uses ONLY real station observations as ground truth (never another forecast)
 *   - Metrics: MAE, Bias, Brier Score (rain probability), circular angular error (wind direction)
 *   - Grouped by sourceId, parameter, region, and horizon (0_6h, 6_24h, 1_3d, 4_7d)
 *   - Minimum sample count before learning (otherwise strict equal weights)
 *   - Weight bounds [5%, 60%], exponential recency decay, max ±10 percentage points per cycle
 *   - Shadow version runs parallel against ACTIVE; promoted ONLY after 3 consecutive better cycles
 *   - Automatic rollback if ACTIVE error is > 5% worse than last validated version in 3 consecutive cycles
 *   - Every promotion, rejection, and rollback emits an immutable structured audit log with rationale
 */

import { angularErrorDeg } from "./aggregation.js";
import { classifyWeatherRegime, configFingerprint } from "./diagnostics.js";

export const LEARNING_DEFAULTS = {
  minSamples: 30,
  minWeight: 0.05,
  maxWeight: 0.60,
  maxStepDelta: 0.10,
  halfLifeDays: 14,
  biasShrinkage: 0.5,
  requiredShadowCycles: 3,
  requiredRollbackCycles: 3,
  rollbackDegradeThreshold: 0.05, // > 5% worse
};

export function computePairError({ forecast, observation, region, nowEpochSec = Math.floor(Date.now() / 1000) }) {
  if (!forecast || !observation) return [];
  const base = {
    sourceId: forecast.sourceId,
    locationId: forecast.locationId,
    region: region || forecast.region || observation.region || "EUROPE",
    horizonBucket: forecast.horizonBucket,
    modelVersionId: forecast.modelVersionId || "",
    weatherRegime: classifyWeatherRegime(observation),
    forecastIssuedEpochSec: forecast.issuedEpochSec,
    validEpochSec: forecast.validEpochSec,
    obsEpochSec: observation.obsEpochSec,
    evaluatedAtEpochSec: nowEpochSec,
  };
  const records = [];

  const scalarPairs = [
    ["temperatureC", forecast.temperatureC, observation.tempC],
    ["windSpeedKmh", forecast.windSpeedKmh, observation.windKmh],
    ["pressureHpa", forecast.pressureHpa, observation.pressureHpa],
    ["humidityPct", forecast.humidityPct, observation.humidityPct],
    ["precipMm", forecast.precipMm, observation.precipMm],
  ];

  for (const [parameter, fc, obs] of scalarPairs) {
    if (!Number.isFinite(fc) || !Number.isFinite(obs)) continue;
    const signedError = Math.round((fc - obs) * 1000) / 1000;
    records.push({
      ...base,
      parameter,
      forecastValue: fc,
      observedValue: obs,
      signedError,
      absError: Math.abs(signedError),
      brierTerm: null,
      windAngleErrorDeg: null,
    });
  }

  // Brier score term for precipitation probability against binary observed rain
  if (Number.isFinite(forecast.precipProbPct) && typeof observation.rainObserved === "boolean") {
    const p = Math.min(1, Math.max(0, forecast.precipProbPct / 100));
    const y = observation.rainObserved ? 1 : 0;
    const brierTerm = Math.round((p - y) ** 2 * 10000) / 10000;
    records.push({
      ...base,
      parameter: "precipProbPct",
      forecastValue: forecast.precipProbPct,
      observedValue: y,
      signedError: Math.round((p - y) * 1000) / 1000,
      absError: Math.abs(p - y),
      brierTerm,
      windAngleErrorDeg: null,
    });
  }

  // Circular angular error for wind direction (handles 350° vs 10° = 20° error!)
  if (Number.isFinite(forecast.windDirectionDeg) && Number.isFinite(observation.windDirDeg)) {
    const angErr = angularErrorDeg(forecast.windDirectionDeg, observation.windDirDeg);
    if (angErr != null) {
      records.push({
        ...base,
        parameter: "windDirectionDeg",
        forecastValue: forecast.windDirectionDeg,
        observedValue: observation.windDirDeg,
        signedError: null,
        absError: Math.round(angErr * 10) / 10,
        brierTerm: null,
        windAngleErrorDeg: Math.round(angErr * 10) / 10,
      });
    }
  }

  return records;
}

/**
 * Aggregates raw error records into MAE, Bias, Brier Score, and angular wind error,
 * weighted by exponential recency decay (newer errors count stronger).
 */
export function aggregateErrorMetrics(errorRecords, { nowEpochSec = Math.floor(Date.now() / 1000), halfLifeDays = 14 } = {}) {
  const groups = new Map();
  const lambda = Math.LN2 / (halfLifeDays * 86400);

  for (const r of errorRecords) {
    const key = `${r.region}__${r.horizonBucket}__${r.parameter}__${r.sourceId}`;
    let g = groups.get(key);
    if (!g) {
      g = {
        region: r.region,
        horizonBucket: r.horizonBucket,
        parameter: r.parameter,
        sourceId: r.sourceId,
        count: 0,
        wSum: 0,
        wAbsErr: 0,
        wSignedErr: 0,
        wBrier: 0,
        wAngle: 0,
        hasSigned: 0,
        hasBrier: 0,
        hasAngle: 0,
      };
      groups.set(key, g);
    }
    const ageSec = Math.max(0, nowEpochSec - (r.obsEpochSec || r.evaluatedAtEpochSec || nowEpochSec));
    const w = Math.exp(-lambda * ageSec);
    g.count++;
    g.wSum += w;
    if (Number.isFinite(r.absError)) g.wAbsErr += w * r.absError;
    if (Number.isFinite(r.signedError)) {
      g.wSignedErr += w * r.signedError;
      g.hasSigned += w;
    }
    if (Number.isFinite(r.brierTerm)) {
      g.wBrier += w * r.brierTerm;
      g.hasBrier += w;
    }
    if (Number.isFinite(r.windAngleErrorDeg)) {
      g.wAngle += w * r.windAngleErrorDeg;
      g.hasAngle += w;
    }
  }

  return Array.from(groups.values()).map((g) => ({
    region: g.region,
    horizonBucket: g.horizonBucket,
    parameter: g.parameter,
    sourceId: g.sourceId,
    sampleCount: g.count,
    mae: g.wSum > 0 ? Math.round((g.wAbsErr / g.wSum) * 1000) / 1000 : null,
    bias: g.hasSigned > 0 ? Math.round((g.wSignedErr / g.hasSigned) * 1000) / 1000 : null,
    brierScore: g.hasBrier > 0 ? Math.round((g.wBrier / g.hasBrier) * 10000) / 10000 : null,
    windAngleErrorDeg: g.hasAngle > 0 ? Math.round((g.wAngle / g.hasAngle) * 10) / 10 : null,
  }));
}

function clampAndRenormalize(weights, boundsByKey) {
  const keys = Object.keys(weights);
  if (keys.length === 0) return {};
  if (keys.length === 1) return { [keys[0]]: 1 };

  let w = {};
  for (const k of keys) {
    const { min: effMin, max: effMax } = boundsByKey[k];
    w[k] = Math.min(effMax, Math.max(effMin, weights[k]));
  }
  // Iterative redistribution to hit sum === 1.0 while strictly respecting per-key box bounds
  for (let iter = 0; iter < 16; iter++) {
    const sum = keys.reduce((acc, k) => acc + w[k], 0);
    const diff = 1 - sum;
    if (Math.abs(diff) < 1e-6) break;
    const adjustable = keys.filter((k) => {
      const { min: effMin, max: effMax } = boundsByKey[k];
      return diff > 0 ? w[k] < effMax - 1e-6 : w[k] > effMin + 1e-6;
    });
    if (adjustable.length === 0) break;
    const step = diff / adjustable.length;
    for (const k of adjustable) {
      const { min: effMin, max: effMax } = boundsByKey[k];
      w[k] = Math.min(effMax, Math.max(effMin, w[k] + step));
    }
  }
  const rounded = {};
  let runningSum = 0;
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (i === keys.length - 1) {
      // Absorb tiny rounding residual without violating box bounds
      const { min: effMin, max: effMax } = boundsByKey[k];
      rounded[k] = Math.round(Math.min(effMax, Math.max(effMin, 1 - runningSum)) * 10000) / 10000;
    } else {
      rounded[k] = Math.round(w[k] * 10000) / 10000;
      runningSum += rounded[k];
    }
  }
  return rounded;
}

/**
 * Computes new bounded, gradually-adapted weights and damped bias corrections for one scope.
 * Falls back to exact equal weighting if ANY source lacks minSamples observations.
 */
export function computeLearnedWeights({
  sourceIds,
  statsBySource = {},
  previousWeights = {},
  failurePenalties = {},
  rejectedFingerprints = new Set(),
  parameter = "temperatureC",
  config = {},
}) {
  const cfg = { ...LEARNING_DEFAULTS, ...config };
  const unique = Array.from(new Set(sourceIds)).filter(Boolean);
  if (unique.length === 0) return { weights: {}, biases: {}, fingerprint: "", usedLearning: false, blockedByRejectedHistory: false, reason: "Keine Quellen." };

  const equalW = 1 / unique.length;
  const equalMap = {};
  for (const s of unique) equalMap[s] = Math.round(equalW * 10000) / 10000;

  // Check minimum sample count before adapting weights
  const enoughData = unique.every((s) => (statsBySource[s]?.sampleCount ?? 0) >= cfg.minSamples);
  if (!enoughData) {
    return {
      weights: equalMap,
      biases: {},
      fingerprint: configFingerprint(equalMap, {}),
      usedLearning: false,
      blockedByRejectedHistory: false,
      reason: `Zu wenige Messungen (< ${cfg.minSamples} pro Quelle) — Gleichgewichtung aktiv.`,
    };
  }

  // Raw inverse-error target weights (amplified by post-rollback failurePenalties when present)
  const inv = {};
  const biases = {};
  for (const s of unique) {
    const st = statsBySource[s];
    const baseErr = parameter === "precipProbPct"
      ? (st.brierScore ?? st.mae ?? 0.25)
      : parameter === "windDirectionDeg"
        ? (st.windAngleErrorDeg ?? st.mae ?? 45)
        : (st.mae ?? 1);
    const penalty = Number.isFinite(failurePenalties[s]) && failurePenalties[s] > 0 ? failurePenalties[s] : 1.0;
    inv[s] = 1 / Math.max(baseErr * penalty, 0.05);

    if (Number.isFinite(st.bias) && parameter !== "precipMm" && parameter !== "precipProbPct" && parameter !== "windDirectionDeg") {
      biases[s] = Math.round(st.bias * cfg.biasShrinkage * 1000) / 1000;
    } else {
      biases[s] = 0;
    }
  }

  const invSum = unique.reduce((acc, s) => acc + inv[s], 0);
  const rawTargets = {};
  for (const s of unique) rawTargets[s] = inv[s] / invSum;

  // Strict per-source box bounds combining global [minWeight, maxWeight] and ±maxStepDelta
  const effMinGlobal = Math.min(cfg.minWeight, 1 / unique.length);
  const effMaxGlobal = Math.max(cfg.maxWeight, 1 / unique.length);
  const stepped = {};
  const boundsByKey = {};
  for (const s of unique) {
    const prev = Number.isFinite(previousWeights[s]) ? previousWeights[s] : equalW;
    const lo = Math.max(effMinGlobal, prev - cfg.maxStepDelta);
    const hi = Math.min(effMaxGlobal, prev + cfg.maxStepDelta);
    boundsByKey[s] = { min: Math.min(lo, prev), max: Math.max(hi, prev) };
    stepped[s] = Math.min(boundsByKey[s].max, Math.max(boundsByKey[s].min, rawTargets[s]));
  }

  let bounded = clampAndRenormalize(stepped, boundsByKey);
  const biasEnvelope = { [parameter]: biases };
  let fp = configFingerprint(bounded, biasEnvelope);
  let blockedByRejectedHistory = false;

  // If this exact candidate configuration was previously rejected/rolled back, damp 50% back toward previousWeights
  if (rejectedFingerprints && rejectedFingerprints.has(fp)) {
    blockedByRejectedHistory = true;
    const damped = {};
    for (const s of unique) {
      const prev = Number.isFinite(previousWeights[s]) ? previousWeights[s] : equalW;
      damped[s] = prev + (bounded[s] - prev) * 0.5;
    }
    const candidate2 = clampAndRenormalize(damped, boundsByKey);
    const fp2 = configFingerprint(candidate2, biasEnvelope);
    if (!rejectedFingerprints.has(fp2)) {
      bounded = candidate2;
      fp = fp2;
    } else {
      return {
        weights: previousWeights && Object.keys(previousWeights).length > 0 ? previousWeights : equalMap,
        biases: {},
        fingerprint: configFingerprint(previousWeights, {}),
        usedLearning: false,
        blockedByRejectedHistory: true,
        reason: `Kandidat übersprungen: Konfiguration (${fp}) wurde bereits früher verworfen/zurückgerollt.`,
      };
    }
  }

  return {
    weights: bounded,
    biases,
    fingerprint: fp,
    usedLearning: true,
    blockedByRejectedHistory,
    reason: blockedByRejectedHistory
      ? `Abgewandelter Kandidat (verworfenes Muster vermieden, N >= ${cfg.minSamples}, max ±${Math.round(cfg.maxStepDelta * 100)} PP).`
      : `Inverse Fehlergewichtung (N >= ${cfg.minSamples}, Min ${Math.round(cfg.minWeight * 100)}%, Max ${Math.round(cfg.maxWeight * 100)}%, max ±${Math.round(cfg.maxStepDelta * 100)} PP/Zyklus).`,
  };
}

/**
 * Selects the BEST validated version (lowest verified baselineError) among previously
 * validated versions — never blindly picking the most recent if an older one was better.
 */
export function pickBestValidatedVersion(versions = []) {
  const validated = versions.filter(
    (v) => v && v.status === "VALIDATED_PREVIOUS" && Number.isFinite(v.baselineError)
  );
  if (validated.length > 0) {
    return [...validated].sort((a, b) => a.baselineError - b.baselineError)[0];
  }
  const fallback = versions.filter((v) => v && v.status === "VALIDATED_PREVIOUS");
  if (fallback.length === 0) return null;
  return [...fallback].sort((a, b) => (b.demotedAtEpochSec || 0) - (a.demotedAtEpochSec || 0))[0];
}

/**
 * Evaluates a SHADOW model version against the ACTIVE version on the exact same cycle data.
 * Promotes ONLY after 3 consecutive better cycles; rejects after 3 consecutive worse cycles.
 */
export function evaluateShadowCycle({
  activeVersion,
  shadowVersion,
  activeCycleError,
  shadowCycleError,
  nowEpochSec,
  requiredCycles = LEARNING_DEFAULTS.requiredShadowCycles,
}) {
  if (!activeVersion || !shadowVersion || !Number.isFinite(activeCycleError) || !Number.isFinite(shadowCycleError)) {
    return { action: "NO_OP", auditLog: null };
  }

  const prevBetter = Number(shadowVersion.consecutiveBetterCycles || 0);
  const prevWorse = Number(shadowVersion.consecutiveWorseCycles || 0);
  const isBetter = shadowCycleError < activeCycleError;
  const isWorse = shadowCycleError > activeCycleError;

  const betterCycles = isBetter ? prevBetter + 1 : 0;
  const worseCycles = isWorse ? prevWorse + 1 : 0;

  if (betterCycles >= requiredCycles) {
    return {
      action: "PROMOTE_SHADOW",
      updatedShadow: {
        ...shadowVersion,
        status: "ACTIVE",
        consecutiveBetterCycles: betterCycles,
        consecutiveWorseCycles: 0,
        lastActiveError: shadowCycleError,
        promotedAtEpochSec: nowEpochSec,
      },
      updatedPreviousActive: {
        ...activeVersion,
        status: "VALIDATED_PREVIOUS",
        baselineError: activeCycleError,
        consecutiveWorseCycles: 0,
        demotedAtEpochSec: nowEpochSec,
      },
      auditLog: {
        eventType: "VERSION_PROMOTED",
        fromVersionId: activeVersion.versionId,
        toVersionId: shadowVersion.versionId,
        activeCycleError,
        shadowCycleError,
        timestampEpochSec: nowEpochSec,
        reason: `Schatten-Version ${shadowVersion.versionId} war in ${betterCycles} aufeinanderfolgenden Prüfzyklen besser als ${activeVersion.versionId} (${shadowCycleError.toFixed(3)} vs. ${activeCycleError.toFixed(3)}).`,
      },
    };
  }

  if (worseCycles >= requiredCycles) {
    return {
      action: "REJECT_SHADOW",
      updatedShadow: {
        ...shadowVersion,
        status: "REJECTED",
        consecutiveBetterCycles: 0,
        consecutiveWorseCycles: worseCycles,
        rejectedAtEpochSec: nowEpochSec,
      },
      auditLog: {
        eventType: "SHADOW_REJECTED",
        fromVersionId: activeVersion.versionId,
        toVersionId: shadowVersion.versionId,
        activeCycleError,
        shadowCycleError,
        timestampEpochSec: nowEpochSec,
        reason: `Schatten-Version ${shadowVersion.versionId} wurde nach ${worseCycles} schlechteren Prüfzyklen verworfen (${shadowCycleError.toFixed(3)} vs. ${activeCycleError.toFixed(3)}).`,
      },
    };
  }

  return {
    action: "CONTINUE_SHADOW",
    updatedShadow: {
      ...shadowVersion,
      consecutiveBetterCycles: betterCycles,
      consecutiveWorseCycles: worseCycles,
      lastShadowError: shadowCycleError,
      lastComparedActiveError: activeCycleError,
      lastEvaluatedEpochSec: nowEpochSec,
    },
    auditLog: null,
  };
}

/**
 * Automatic rollback evaluator:
 * Rolls back ACTIVE -> VALIDATED_PREVIOUS if ACTIVE error is strictly > 5% worse
 * than the last validated baseline in 3 consecutive evaluation cycles.
 */
export function evaluateRollbackCycle({
  activeVersion,
  validatedPrevious,
  activeCycleError,
  previousBaselineError,
  nowEpochSec,
  degradeThreshold = LEARNING_DEFAULTS.rollbackDegradeThreshold,
  requiredCycles = LEARNING_DEFAULTS.requiredRollbackCycles,
}) {
  if (!activeVersion || !validatedPrevious || !Number.isFinite(activeCycleError) || !Number.isFinite(previousBaselineError) || previousBaselineError <= 0) {
    return { action: "NO_OP", auditLog: null };
  }

  const ratioWorse = (activeCycleError - previousBaselineError) / previousBaselineError;
  const isSignificantlyWorse = ratioWorse > degradeThreshold;
  const prevWorse = Number(activeVersion.consecutiveRollbackCycles || 0);
  const nextWorse = isSignificantlyWorse ? prevWorse + 1 : 0;

  if (nextWorse >= requiredCycles) {
    const pct = (ratioWorse * 100).toFixed(1);
    return {
      action: "ROLLBACK",
      updatedRolledBack: {
        ...activeVersion,
        status: "ROLLED_BACK",
        consecutiveRollbackCycles: nextWorse,
        rolledBackAtEpochSec: nowEpochSec,
        rollbackReason: `Fehler +${pct}% über validiertem Stand in ${nextWorse} Zyklen.`,
      },
      updatedRestored: {
        ...validatedPrevious,
        status: "ACTIVE",
        consecutiveRollbackCycles: 0,
        restoredAtEpochSec: nowEpochSec,
      },
      auditLog: {
        eventType: "AUTO_ROLLBACK",
        fromVersionId: activeVersion.versionId,
        toVersionId: validatedPrevious.versionId,
        activeCycleError,
        previousBaselineError,
        degradePct: Number(pct),
        timestampEpochSec: nowEpochSec,
        reason: `Automatischer Rollback von ${activeVersion.versionId} auf ${validatedPrevious.versionId}: Fehler +${pct}% schlechter (> 5%) in ${nextWorse} aufeinanderfolgenden Prüfzyklen (${activeCycleError.toFixed(3)} vs. ${previousBaselineError.toFixed(3)}).`,
      },
    };
  }

  return {
    action: isSignificantlyWorse ? "ROLLBACK_WATCH" : "HEALTHY",
    updatedActive: {
      ...activeVersion,
      consecutiveRollbackCycles: nextWorse,
      lastCycleError: activeCycleError,
      lastEvaluatedEpochSec: nowEpochSec,
    },
    auditLog: null,
  };
}
