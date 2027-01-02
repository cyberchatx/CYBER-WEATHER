/**
 * Multi-source weather aggregation engine for CYBER WEATHER:
 *   - Weighted mean per scalar parameter with damped bias correction
 *   - MAD-based outlier detection (flags outliers transparently, never silently hides them)
 *   - Circular mean & spread for wind direction (handles 350° / 10° wrap-around correctly!)
 *   - Confidence score (0–100%) reflecting inter-source spread, source count, and data age
 */

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

export function angularErrorDeg(a, b) {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  const diff = Math.abs((((a - b) % 360) + 360) % 360);
  return Math.min(diff, 360 - diff);
}

export function circularMeanDegrees(entries) {
  // entries: [{ deg, weight }]
  let sinSum = 0;
  let cosSum = 0;
  let totalW = 0;
  for (const e of entries) {
    if (!Number.isFinite(e?.deg) || !Number.isFinite(e?.weight) || e.weight <= 0) continue;
    const rad = e.deg * DEG_TO_RAD;
    sinSum += e.weight * Math.sin(rad);
    cosSum += e.weight * Math.cos(rad);
    totalW += e.weight;
  }
  if (totalW === 0 || (Math.abs(sinSum) < 1e-12 && Math.abs(cosSum) < 1e-12)) return null;
  const meanRad = Math.atan2(sinSum, cosSum);
  return ((meanRad * RAD_TO_DEG) % 360 + 360) % 360;
}

export function circularSpreadDegrees(entries, meanDeg) {
  if (!Number.isFinite(meanDeg)) return null;
  let wSum = 0;
  let errSum = 0;
  for (const e of entries) {
    if (!Number.isFinite(e?.deg) || !Number.isFinite(e?.weight) || e.weight <= 0) continue;
    const err = angularErrorDeg(e.deg, meanDeg);
    if (err == null) continue;
    errSum += e.weight * err;
    wSum += e.weight;
  }
  return wSum > 0 ? Math.round((errSum / wSum) * 10) / 10 : null;
}

function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

/**
 * Robust outlier detector via Median Absolute Deviation (MAD).
 * Requires >= 3 sources so a single dissenting voice among 2 is NOT falsely flagged.
 */
export function detectOutliersMAD(entries, minAbsThreshold = 2.0) {
  // entries: [{ sourceId, value }]
  const valid = entries.filter((e) => Number.isFinite(e?.value));
  if (valid.length < 3) {
    return { outliers: [], inliers: valid };
  }
  const med = median(valid.map((v) => v.value));
  const absDevs = valid.map((v) => Math.abs(v.value - med));
  const mad = median(absDevs) ?? 0;
  const scaledSigma = 1.4826 * mad;
  const cutoff = Math.max(minAbsThreshold, 3 * scaledSigma);

  const outliers = [];
  const inliers = [];
  for (const v of valid) {
    if (Math.abs(v.value - med) > cutoff) {
      outliers.push({ sourceId: v.sourceId, value: v.value, median: med, deviation: Math.abs(v.value - med) });
    } else {
      inliers.push(v);
    }
  }
  // Safety guard: never drop everything
  if (inliers.length === 0) return { outliers: [], inliers: valid };
  return { outliers, inliers };
}

const SCALAR_SPECS = [
  { key: "temperatureC", minOutlierTol: 2.5, maxSpreadForConf: 6.0, clampMin: -90, clampMax: 65, decimals: 1, allowNegBias: true },
  { key: "feelsLikeC", minOutlierTol: 3.0, maxSpreadForConf: 7.0, clampMin: -100, clampMax: 75, decimals: 1, allowNegBias: true },
  { key: "precipProbPct", minOutlierTol: 35, maxSpreadForConf: 60, clampMin: 0, clampMax: 100, decimals: 0, allowNegBias: true },
  { key: "precipMm", minOutlierTol: 4.0, maxSpreadForConf: 8.0, clampMin: 0, clampMax: 500, decimals: 2, allowNegBias: false },
  { key: "windSpeedKmh", minOutlierTol: 15, maxSpreadForConf: 30, clampMin: 0, clampMax: 400, decimals: 1, allowNegBias: true },
  { key: "pressureHpa", minOutlierTol: 6.0, maxSpreadForConf: 12, clampMin: 850, clampMax: 1090, decimals: 1, allowNegBias: true },
  { key: "humidityPct", minOutlierTol: 20, maxSpreadForConf: 40, clampMin: 0, clampMax: 100, decimals: 0, allowNegBias: true },
  { key: "cloudCoverPct", minOutlierTol: 35, maxSpreadForConf: 60, clampMin: 0, clampMax: 100, decimals: 0, allowNegBias: true },
];

/**
 * Aggregates normalized forecast points from multiple independent sources for one timestamp.
 * Computes weighted mean, MAD outliers, circular wind mean, spread (uncertainty), and confidencePct.
 */
export function aggregatePointForecasts({
  points,
  weightsBySource = {},
  biasesBySource = {},
  nowEpochSec = Math.floor(Date.now() / 1000),
}) {
  if (!Array.isArray(points) || points.length === 0) {
    return null;
  }

  const out = {
    locationId: points[0].locationId,
    region: points[0].region,
    validEpochSec: points[0].validEpochSec,
    validAtUtc: points[0].validAtUtc,
    horizonBucket: points[0].horizonBucket,
    sourceCount: points.length,
    sourcesUsed: points.map((p) => p.sourceId),
    values: {},
    spread: {},
    outliers: {},
    biasesApplied: {},
    effectiveWeights: {},
    confidencePct: 0,
    maxDataAgeMin: 0,
  };

  // Normalized weights fallback to exact equal weighting if none provided
  const rawW = points.map((p) => {
    const w = weightsBySource[p.sourceId];
    return Number.isFinite(w) && w > 0 ? w : 1;
  });
  const sumW = rawW.reduce((a, b) => a + b, 0);
  const weightMap = {};
  for (let i = 0; i < points.length; i++) {
    const wNorm = rawW[i] / sumW;
    weightMap[points[i].sourceId] = wNorm;
    out.effectiveWeights[points[i].sourceId] = Number(wNorm.toFixed(4));
  }

  // Max data age across contributing sources
  out.maxDataAgeMin = Math.max(
    0,
    ...points.map((p) => Math.round((nowEpochSec - (p.fetchedEpochSec || nowEpochSec)) / 60))
  );

  const spreadRatios = [];

  for (const spec of SCALAR_SPECS) {
    const candidates = [];
    for (const p of points) {
      let val = p[spec.key];
      if (!Number.isFinite(val)) continue;
      // Support both { [sourceId]: { [param]: bias } } and { [param]: { [sourceId]: bias } }
      const rawBias = Number.isFinite(biasesBySource?.[p.sourceId]?.[spec.key])
        ? biasesBySource[p.sourceId][spec.key]
        : Number.isFinite(biasesBySource?.[spec.key]?.[p.sourceId])
          ? biasesBySource[spec.key][p.sourceId]
          : null;
      if (Number.isFinite(rawBias)) {
        // Never apply negative additive bias correction to precipitation!
        const effectiveBias = spec.allowNegBias ? rawBias : Math.min(0, rawBias);
        if (effectiveBias !== 0) {
          out.biasesApplied[p.sourceId] = {
            ...(out.biasesApplied[p.sourceId] || {}),
            [spec.key]: Number(effectiveBias.toFixed(3)),
          };
        }
        val = val - effectiveBias;
      }
      val = Math.min(spec.clampMax, Math.max(spec.clampMin, val));
      candidates.push({ sourceId: p.sourceId, value: val });
    }
    if (candidates.length === 0) {
      out.values[spec.key] = null;
      out.spread[spec.key] = null;
      continue;
    }

    const { outliers, inliers } = detectOutliersMAD(candidates, spec.minOutlierTol);
    if (outliers.length > 0) {
      out.outliers[spec.key] = outliers.map((o) => ({
        sourceId: o.sourceId,
        value: Math.round(o.value * 10 ** spec.decimals) / 10 ** spec.decimals,
        deviation: Math.round(o.deviation * 10 ** spec.decimals) / 10 ** spec.decimals,
      }));
    }

    let wSum = 0;
    let vSum = 0;
    for (const c of inliers) {
      const w = weightMap[c.sourceId] ?? 1;
      vSum += w * c.value;
      wSum += w;
    }
    const mean = vSum / wSum;
    const varSum = inliers.reduce((acc, c) => acc + (weightMap[c.sourceId] ?? 1) * (c.value - mean) ** 2, 0);
    const stdDev = Math.sqrt(Math.max(0, varSum / wSum));

    const f = 10 ** spec.decimals;
    out.values[spec.key] = Math.round(mean * f) / f;
    out.spread[spec.key] = Math.round(stdDev * f) / f;

    if (inliers.length >= 2) {
      spreadRatios.push(Math.min(1, stdDev / spec.maxSpreadForConf));
    }
  }

  // Circular wind direction aggregation
  const windEntries = points
    .filter((p) => Number.isFinite(p.windDirectionDeg))
    .map((p) => ({ deg: p.windDirectionDeg, weight: weightMap[p.sourceId] ?? 1 }));
  const meanDir = circularMeanDegrees(windEntries);
  out.values.windDirectionDeg = meanDir != null ? Math.round(meanDir) % 360 : null;
  out.spread.windDirectionDeg = meanDir != null ? circularSpreadDegrees(windEntries, meanDir) : null;

  // Transparent confidence score (0–100%): penalizes spread, low source count, and stale data
  const baseCountFactor = Math.min(1, points.length / 3); // 1 source=0.33, 2=0.67, 3+=1.0
  const avgSpreadPenalty = spreadRatios.length > 0 ? spreadRatios.reduce((a, b) => a + b, 0) / spreadRatios.length : 0.35;
  const agePenalty = Math.min(0.4, out.maxDataAgeMin / 600); // >10h old reduces confidence by up to 40%
  const rawConf = (0.45 + 0.55 * baseCountFactor) * (1 - 0.55 * avgSpreadPenalty) * (1 - agePenalty);
  out.confidencePct = Math.round(Math.min(99, Math.max(5, rawConf * 100)));

  return out;
}
