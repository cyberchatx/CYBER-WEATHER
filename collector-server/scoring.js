/**
 * Deterministic scoring, bias correction, out-of-sample gating, and Mix-Prognose computation.
 * Zero mock data. Zero AI/LLM estimation.
 */

const MIN_SAMPLES = 10;
const TRAIN_FRACTION = 0.6;
const RAIN_THRESHOLD_MM = 0.1;
const RAIN_ALARM_MM = 0.2;

export function precipMmToProb(mm) {
  if (mm <= 0) return 0.05;
  if (mm < 0.1) return 0.18;
  if (mm < 0.5) return 0.45;
  if (mm < 2.0) return 0.72;
  if (mm < 5.0) return 0.88;
  return 0.96;
}

export function computeBrierScore(forecastMm, observedMm) {
  if (!forecastMm.length || forecastMm.length !== observedMm.length) return 0;
  let sumSq = 0;
  for (let i = 0; i < forecastMm.length; i++) {
    const p = precipMmToProb(forecastMm[i]);
    const o = observedMm[i] > RAIN_THRESHOLD_MM ? 1 : 0;
    sumSq += (p - o) * (p - o);
  }
  return sumSq / forecastMm.length;
}

export function computeFalseAlarmRate(forecastMm, observedMm) {
  if (!forecastMm.length || forecastMm.length !== observedMm.length) return 0;
  let alarms = 0;
  let falseAlarms = 0;
  for (let i = 0; i < forecastMm.length; i++) {
    if (forecastMm[i] >= RAIN_ALARM_MM) {
      alarms++;
      if (observedMm[i] <= RAIN_THRESHOLD_MM) falseAlarms++;
    }
  }
  return alarms === 0 ? 0 : falseAlarms / alarms;
}

function mean(arr) {
  return arr.reduce((a, b) => a + b, 0) / arr.length;
}

function stdDev(arr) {
  if (arr.length < 2) return null;
  const m = mean(arr);
  return Math.sqrt(mean(arr.map((v) => (v - m) * (v - m))));
}

/**
 * Evaluates a single (scope, metric, leadBucket) using strict chronological 60/40 train/holdout split.
 * mixBeatsBestSingle is true ONLY when the bias-corrected weighted mix strictly beats the best single
 * model on UNSEEN holdout timestamps.
 */
export function evaluateBucket({ scopeId, region, metric, leadBucketHours, samplesByModel }) {
  const validByModel = new Map();
  for (const [modelId, list] of Object.entries(samplesByModel || {})) {
    const valid = [];
    for (const s of list) {
      const obs = metric === "TEMPERATURE" ? s.obsT : metric === "WIND" ? s.obsW : s.obsP;
      const fc = metric === "TEMPERATURE" ? s.fcT : metric === "WIND" ? s.fcW : s.fcP;
      if (Number.isFinite(obs) && Number.isFinite(fc)) {
        valid.push({ t: s.validEpochSec, obs, fc });
      }
    }
    if (valid.length >= MIN_SAMPLES) {
      valid.sort((a, b) => a.t - b.t);
      validByModel.set(modelId, valid);
    }
  }

  if (validByModel.size === 0) {
    return {
      scopeId,
      region,
      metric,
      leadBucketHours,
      scores: [],
      bestSingleModel: null,
      mixBeatsBestSingle: false,
      outOfSampleBestSingleMae: null,
      outOfSampleMixMae: null,
    };
  }

  const allTimes = Array.from(
    new Set(Array.from(validByModel.values()).flatMap((s) => s.map((x) => x.t)))
  ).sort((a, b) => a - b);

  const splitIdx = Math.min(allTimes.length - 1, Math.max(1, Math.floor(allTimes.length * TRAIN_FRACTION)));
  const splitEpoch = allTimes[splitIdx];

  const trainBias = new Map();
  const trainErr = new Map();
  const partialScores = [];

  for (const [modelId, series] of validByModel.entries()) {
    const train = series.filter((x) => x.t < splitEpoch);
    if (train.length < 4) continue;

    const bias = metric === "RAIN" ? 0 : mean(train.map((x) => x.fc - x.obs));
    const corrTrain = train.map((x) => ({
      obs: x.obs,
      fc: metric === "RAIN" ? x.fc : metric === "WIND" ? Math.max(0, x.fc - bias) : x.fc - bias,
    }));
    const scoreTrain =
      metric === "RAIN"
        ? computeBrierScore(corrTrain.map((x) => x.fc), corrTrain.map((x) => x.obs))
        : Math.sqrt(mean(corrTrain.map((x) => (x.fc - x.obs) * (x.fc - x.obs))));

    trainBias.set(modelId, bias);
    trainErr.set(modelId, Math.max(0.05, scoreTrain));

    const corrAll = series.map((x) => ({
      obs: x.obs,
      fc: metric === "RAIN" ? x.fc : metric === "WIND" ? Math.max(0, x.fc - bias) : x.fc - bias,
    }));
    const mae = mean(corrAll.map((x) => Math.abs(x.fc - x.obs)));
    const rmse = Math.sqrt(mean(corrAll.map((x) => (x.fc - x.obs) * (x.fc - x.obs))));
    const brierScore =
      metric === "RAIN" ? computeBrierScore(corrAll.map((x) => x.fc), corrAll.map((x) => x.obs)) : null;
    const falseAlarmRate =
      metric === "RAIN" ? computeFalseAlarmRate(corrAll.map((x) => x.fc), corrAll.map((x) => x.obs)) : null;

    partialScores.push({ model: modelId, bias, mae, rmse, brierScore, falseAlarmRate, sampleCount: series.length });
  }

  if (trainErr.size === 0) {
    return {
      scopeId,
      region,
      metric,
      leadBucketHours,
      scores: [],
      bestSingleModel: null,
      mixBeatsBestSingle: false,
      outOfSampleBestSingleMae: null,
      outOfSampleMixMae: null,
    };
  }

  let invSum = 0;
  const invMap = new Map();
  let bestSingleModel = null;
  let bestErr = Infinity;
  for (const [m, e] of trainErr.entries()) {
    const inv = 1 / (e * e + 0.01);
    invMap.set(m, inv);
    invSum += inv;
    if (e < bestErr) {
      bestErr = e;
      bestSingleModel = m;
    }
  }

  const weights = new Map();
  for (const [m, inv] of invMap.entries()) {
    weights.set(m, invSum > 0 ? inv / invSum : 0);
  }

  const scores = partialScores
    .map((s) => ({ ...s, weight: weights.get(s.model) || 0 }))
    .sort((a, b) => b.weight - a.weight);

  // Unseen holdout validation
  const byTime = new Map();
  for (const [m, series] of validByModel.entries()) {
    if (!weights.has(m)) continue;
    for (const x of series) {
      if (x.t < splitEpoch) continue;
      if (!byTime.has(x.t)) byTime.set(x.t, new Map());
      byTime.get(x.t).set(m, { obs: x.obs, fc: x.fc });
    }
  }

  const aligned = Array.from(byTime.values()).filter((map) => map.has(bestSingleModel) && map.size >= 2);
  if (aligned.length < 4) {
    return {
      scopeId,
      region,
      metric,
      leadBucketHours,
      scores,
      bestSingleModel,
      mixBeatsBestSingle: false,
      outOfSampleBestSingleMae: null,
      outOfSampleMixMae: null,
    };
  }

  const singleErrs = [];
  const mixErrs = [];
  const singleRain = [];
  const mixRain = [];
  const obsRain = [];

  for (const entry of aligned) {
    const first = entry.values().next().value;
    const obs = first.obs;
    const bestRaw = entry.get(bestSingleModel).fc;
    const bestBias = trainBias.get(bestSingleModel) || 0;
    const bestCorr = metric === "RAIN" ? bestRaw : metric === "WIND" ? Math.max(0, bestRaw - bestBias) : bestRaw - bestBias;

    let wSum = 0;
    let acc = 0;
    for (const [m, pair] of entry.entries()) {
      const w = weights.get(m) || 0;
      const b = trainBias.get(m) || 0;
      const c = metric === "RAIN" ? pair.fc : metric === "WIND" ? Math.max(0, pair.fc - b) : pair.fc - b;
      acc += w * c;
      wSum += w;
    }
    const mixVal = wSum > 0 ? acc / wSum : bestCorr;

    if (metric === "RAIN") {
      singleRain.push(bestCorr);
      mixRain.push(mixVal);
      obsRain.push(obs);
    } else {
      singleErrs.push(Math.abs(bestCorr - obs));
      mixErrs.push(Math.abs(mixVal - obs));
    }
  }

  const oosSingle = metric === "RAIN" ? computeBrierScore(singleRain, obsRain) : mean(singleErrs);
  const oosMix = metric === "RAIN" ? computeBrierScore(mixRain, obsRain) : mean(mixErrs);
  const mixBeatsBestSingle = oosSingle - oosMix > 1e-4 && scores.length >= 2;

  return {
    scopeId,
    region,
    metric,
    leadBucketHours,
    scores,
    bestSingleModel,
    mixBeatsBestSingle,
    outOfSampleBestSingleMae: oosSingle,
    outOfSampleMixMae: oosMix,
  };
}

export function estimateMixValue(rawPairs, evaluation, metric) {
  if (!rawPairs.length) {
    return { value: null, uncertainty: null, usedMix: false, sourceLabel: "Keine Modelldaten" };
  }
  const uncertainty = stdDev(rawPairs.map((p) => p.value));
  if (!evaluation || !evaluation.scores.length) {
    return {
      value: rawPairs[0].value,
      uncertainty,
      usedMix: false,
      sourceLabel: `Einzelmodell: ${rawPairs[0].model}`,
    };
  }
  const scoreMap = new Map(evaluation.scores.map((s) => [s.model, s]));

  if (evaluation.mixBeatsBestSingle) {
    let wSum = 0;
    let acc = 0;
    for (const p of rawPairs) {
      const sc = scoreMap.get(p.model);
      if (!sc) continue;
      const corr = metric === "RAIN" ? p.value : metric === "WIND" ? Math.max(0, p.value - sc.bias) : p.value - sc.bias;
      acc += sc.weight * corr;
      wSum += sc.weight;
    }
    if (wSum > 0) {
      return {
        value: acc / wSum,
        uncertainty,
        usedMix: true,
        sourceLabel: "Gewichteter Mix",
      };
    }
  }

  const best = rawPairs.find((p) => p.model === evaluation.bestSingleModel) || rawPairs[0];
  const bias = scoreMap.get(best.model)?.bias || 0;
  const corrected = metric === "RAIN" ? best.value : metric === "WIND" ? Math.max(0, best.value - bias) : best.value - bias;
  return {
    value: corrected,
    uncertainty,
    usedMix: false,
    sourceLabel: `Einzelmodell: ${best.model}`,
  };
}

/**
 * Computes timeline gaps between collection runs or station timestamps exceeding thresholdMinutes.
 */
export function detectGaps(sortedEpochsDesc, thresholdMinutes = 90) {
  const gaps = [];
  const thresholdSec = thresholdMinutes * 60;
  for (let i = 0; i < sortedEpochsDesc.length - 1; i++) {
    const newer = sortedEpochsDesc[i];
    const older = sortedEpochsDesc[i + 1];
    const delta = newer - older;
    if (delta > thresholdSec) {
      gaps.push({
        fromEpochSec: older,
        toEpochSec: newer,
        durationMinutes: Math.round(delta / 60),
      });
    }
  }
  return gaps;
}
