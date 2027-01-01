import test from "node:test";
import assert from "node:assert/strict";

import {
  AdapterGuard,
  classifyHorizonBucket,
  normalizeForecastPoint,
  fetchAllSourcesWithFallback,
} from "../src/adapters.js";
import {
  angularErrorDeg,
  circularMeanDegrees,
  detectOutliersMAD,
  aggregatePointForecasts,
} from "../src/aggregation.js";
import {
  computePairError,
  aggregateErrorMetrics,
  computeLearnedWeights,
  evaluateShadowCycle,
  evaluateRollbackCycle,
} from "../src/learning.js";
import { forecastDocId, errorDocId } from "../src/storage.js";

// =============================================================================
// PHASE 1: ADAPTERS, NORMALIZATION, HORIZONS & FALLBACK
// =============================================================================
test("Horizon classification maps exact 4 buckets: 0_6h, 6_24h, 1_3d, 4_7d", () => {
  assert.equal(classifyHorizonBucket(0), "0_6h");
  assert.equal(classifyHorizonBucket(6), "0_6h");
  assert.equal(classifyHorizonBucket(7), "6_24h");
  assert.equal(classifyHorizonBucket(24), "6_24h");
  assert.equal(classifyHorizonBucket(25), "1_3d");
  assert.equal(classifyHorizonBucket(72), "1_3d");
  assert.equal(classifyHorizonBucket(73), "4_7d");
  assert.equal(classifyHorizonBucket(168), "4_7d");
  assert.equal(classifyHorizonBucket(169), null);
});

test("AdapterGuard caches, handles HTTP 429 rate-limit, and opens circuit breaker", () => {
  let fakeNow = 1_000_000;
  const g = new AdapterGuard({ sourceId: "test_api", cacheTtlMs: 60_000, failureThreshold: 2, cooldownMs: 120_000, nowFn: () => fakeNow });
  g.setCached("k1", [{ temp: 12 }]);
  assert.deepEqual(g.getCached("k1"), [{ temp: 12 }]);
  fakeNow += 61_000;
  assert.equal(g.getCached("k1"), null); // expired

  g.recordFailure(new Error("boom"), 500);
  assert.equal(g.isCircuitOpen(), false);
  g.recordFailure(new Error("rate limited"), 429);
  assert.equal(g.isCircuitOpen(), true);
  assert.equal(g.healthSnapshot().rateLimitHits, 1);
  assert.equal(g.healthSnapshot().status, "CIRCUIT_OPEN");

  fakeNow += 121_000;
  assert.equal(g.isCircuitOpen(), false); // half-open recovery
});

test("fetchAllSourcesWithFallback continues cleanly when one adapter fails", async () => {
  const mkPt = (src, temp) =>
    normalizeForecastPoint({
      sourceId: src,
      locationId: "LSZH",
      region: "EUROPE",
      issuedEpochSec: 1798800000,
      validEpochSec: 1798803600,
      temperatureC: temp,
      windSpeedKmh: 10,
      windDirectionDeg: 350,
    });
  const okAdapter = {
    sourceId: "open_meteo",
    guard: new AdapterGuard({ sourceId: "open_meteo" }),
    fetchForecast: async () => [mkPt("open_meteo", 8.2)],
  };
  const brokenAdapter = {
    sourceId: "met_norway",
    guard: new AdapterGuard({ sourceId: "met_norway" }),
    fetchForecast: async () => {
      throw new Error("Timeout");
    },
  };
  const res = await fetchAllSourcesWithFallback([okAdapter, brokenAdapter], { id: "LSZH" });
  assert.deepEqual(res.availableSources, ["open_meteo"]);
  assert.equal(res.degraded, true);
  assert.equal(res.errors.length, 1);
});

// =============================================================================
// PHASE 2: IDEMPOTENT DOCUMENT KEYS
// =============================================================================
test("Deterministic IDs prevent duplicate writes on job retry", () => {
  const p = normalizeForecastPoint({
    sourceId: "open_meteo",
    locationId: "LSZH",
    region: "EUROPE",
    issuedEpochSec: 1798800000,
    validEpochSec: 1798821600,
    temperatureC: 5.0,
  });
  assert.equal(forecastDocId(p), forecastDocId({ ...p }));
  const errs = computePairError({
    forecast: p,
    observation: { obsEpochSec: 1798821600, tempC: 4.5, rainObserved: false },
  });
  assert.equal(errorDocId(errs[0]), errorDocId({ ...errs[0] }));
});

// =============================================================================
// PHASE 3: AGGREGATION, CIRCULAR WIND, OUTLIERS & ERROR METRICS
// =============================================================================
test("Circular wind direction handles 350° and 10° wrap-around correctly (0° North, NOT 180° South)", () => {
  const mean = circularMeanDegrees([
    { deg: 350, weight: 0.5 },
    { deg: 10, weight: 0.5 },
  ]);
  assert.ok(mean < 1 || mean > 359, `Expected ~0° North, got ${mean}`);
  assert.equal(angularErrorDeg(350, 10), 20);
  assert.equal(angularErrorDeg(10, 350), 20);
  assert.equal(angularErrorDeg(0, 180), 180);
});

test("MAD outlier detection flags bad source transparently when >= 3 sources exist", () => {
  const res = detectOutliersMAD([
    { sourceId: "a", value: 10.0 },
    { sourceId: "b", value: 10.4 },
    { sourceId: "c", value: 10.2 },
    { sourceId: "bad", value: 29.0 },
  ], 2.5);
  assert.equal(res.outliers.length, 1);
  assert.equal(res.outliers[0].sourceId, "bad");
  assert.equal(res.inliers.length, 3);

  // Never falsely flag with only 2 sources
  const two = detectOutliersMAD([
    { sourceId: "a", value: 10.0 },
    { sourceId: "b", value: 25.0 },
  ], 2.5);
  assert.equal(two.outliers.length, 0);
});

test("Aggregation computes weighted mean, outliers, circular wind, and lower confidence on wide spread", () => {
  const base = { locationId: "LSZH", region: "EUROPE", issuedEpochSec: 1000, validEpochSec: 4600, fetchedEpochSec: 1000 };
  const tight = aggregatePointForecasts({
    nowEpochSec: 1000,
    points: [
      normalizeForecastPoint({ ...base, sourceId: "s1", temperatureC: 12.0, windDirectionDeg: 350, windSpeedKmh: 20 }),
      normalizeForecastPoint({ ...base, sourceId: "s2", temperatureC: 12.2, windDirectionDeg: 10, windSpeedKmh: 21 }),
      normalizeForecastPoint({ ...base, sourceId: "s3", temperatureC: 12.1, windDirectionDeg: 0, windSpeedKmh: 19 }),
    ],
  });
  const wide = aggregatePointForecasts({
    nowEpochSec: 1000,
    points: [
      normalizeForecastPoint({ ...base, sourceId: "s1", temperatureC: 5.0, windDirectionDeg: 20, windSpeedKmh: 10 }),
      normalizeForecastPoint({ ...base, sourceId: "s2", temperatureC: 18.0, windDirectionDeg: 200, windSpeedKmh: 55 }),
    ],
  });
  assert.equal(tight.values.windDirectionDeg, 0);
  assert.ok(tight.confidencePct > wide.confidencePct, `Expected tight (${tight.confidencePct}) > wide (${wide.confidencePct})`);
});

test("Error analysis computes MAE, Bias, Brier score, and circular wind error from real observations", () => {
  const fc = normalizeForecastPoint({
    sourceId: "open_meteo",
    locationId: "LSZH",
    region: "EUROPE",
    issuedEpochSec: 1000,
    validEpochSec: 8200,
    temperatureC: 11.0,
    precipProbPct: 80,
    windDirectionDeg: 350,
  });
  const obs = { obsEpochSec: 8200, tempC: 10.0, windDirDeg: 10, rainObserved: true };
  const errs = computePairError({ forecast: fc, observation: obs });
  const temp = errs.find((e) => e.parameter === "temperatureC");
  const prob = errs.find((e) => e.parameter === "precipProbPct");
  const wdir = errs.find((e) => e.parameter === "windDirectionDeg");

  assert.equal(temp.signedError, 1.0);
  assert.equal(temp.absError, 1.0);
  assert.equal(prob.brierTerm, 0.04); // (0.8 - 1)^2 = 0.04
  assert.equal(wdir.windAngleErrorDeg, 20);

  const metrics = aggregateErrorMetrics(errs, { nowEpochSec: 8200 });
  assert.equal(metrics.find((m) => m.parameter === "temperatureC").mae, 1.0);
  assert.equal(metrics.find((m) => m.parameter === "precipProbPct").brierScore, 0.04);
  assert.equal(metrics.find((m) => m.parameter === "windDirectionDeg").windAngleErrorDeg, 20);
});

// =============================================================================
// PHASE 4: CONTROLLED SELF-LEARNING
// =============================================================================
test("Self-learning keeps equal weights below MIN_SAMPLES and enforces bounds + max step delta", () => {
  const notEnough = computeLearnedWeights({
    sourceIds: ["a", "b", "c"],
    statsBySource: {
      a: { mae: 0.5, sampleCount: 10 },
      b: { mae: 5.0, sampleCount: 50 },
      c: { mae: 2.0, sampleCount: 50 },
    },
  });
  assert.equal(notEnough.usedLearning, false);
  assert.equal(notEnough.weights.a, notEnough.weights.b);

  // With enough samples, step delta capped to ±0.10 and weights bounded in [0.05, 0.60]
  const learned = computeLearnedWeights({
    sourceIds: ["a", "b", "c"],
    previousWeights: { a: 0.34, b: 0.33, c: 0.33 },
    statsBySource: {
      a: { mae: 0.2, bias: 1.0, sampleCount: 60 },
      b: { mae: 10.0, bias: -2.0, sampleCount: 60 },
      c: { mae: 1.0, bias: 0.0, sampleCount: 60 },
    },
    parameter: "temperatureC",
  });
  assert.equal(learned.usedLearning, true);
  assert.ok(learned.weights.a <= 0.60 && learned.weights.a >= 0.05);
  assert.ok(learned.weights.b >= 0.05 && learned.weights.b <= 0.60);
  assert.ok(Math.abs(learned.weights.a - 0.34) <= 0.11, "Step delta should be capped ~±10 PP");
  assert.equal(learned.biases.a, 0.5); // damped 50% shrinkage
});

test("Recency decay weights newer errors more strongly than old errors", () => {
  const now = 100 * 86400;
  const oldErr = { region: "EUROPE", horizonBucket: "6_24h", parameter: "temperatureC", sourceId: "s1", obsEpochSec: now - 42 * 86400, absError: 10.0, signedError: 10.0 };
  const newErr = { region: "EUROPE", horizonBucket: "6_24h", parameter: "temperatureC", sourceId: "s1", obsEpochSec: now - 100, absError: 1.0, signedError: 1.0 };
  const res = aggregateErrorMetrics([oldErr, newErr], { nowEpochSec: now, halfLifeDays: 14 });
  assert.ok(res[0].mae < 2.5, `Expected recency-weighted MAE closer to 1.0 than 5.5, got ${res[0].mae}`);
});

// =============================================================================
// PHASE 5: SHADOW MODE PROMOTION & AUTOMATIC ROLLBACK
// =============================================================================
test("Shadow version is promoted ONLY after 3 consecutive better cycles with audit log", () => {
  let active = { versionId: "v1", status: "ACTIVE" };
  let shadow = { versionId: "v2", status: "SHADOW", consecutiveBetterCycles: 0, consecutiveWorseCycles: 0 };

  const c1 = evaluateShadowCycle({ activeVersion: active, shadowVersion: shadow, activeCycleError: 2.0, shadowCycleError: 1.8, nowEpochSec: 100 });
  assert.equal(c1.action, "CONTINUE_SHADOW");
  const c2 = evaluateShadowCycle({ activeVersion: active, shadowVersion: c1.updatedShadow, activeCycleError: 2.0, shadowCycleError: 1.7, nowEpochSec: 200 });
  assert.equal(c2.action, "CONTINUE_SHADOW");
  const c3 = evaluateShadowCycle({ activeVersion: active, shadowVersion: c2.updatedShadow, activeCycleError: 2.0, shadowCycleError: 1.6, nowEpochSec: 300 });
  assert.equal(c3.action, "PROMOTE_SHADOW");
  assert.equal(c3.updatedShadow.status, "ACTIVE");
  assert.equal(c3.updatedPreviousActive.status, "VALIDATED_PREVIOUS");
  assert.equal(c3.auditLog.eventType, "VERSION_PROMOTED");
  assert.ok(c3.auditLog.reason.includes("3"));
});

test("Automatic rollback triggers ONLY after 3 consecutive cycles > 5% worse than validated baseline", () => {
  const prev = { versionId: "v1", status: "VALIDATED_PREVIOUS", baselineError: 2.0 };
  let active = { versionId: "v2", status: "ACTIVE", consecutiveRollbackCycles: 0 };

  // +4.9% (2.098 vs 2.0) -> HEALTHY, no rollback!
  const ok = evaluateRollbackCycle({ activeVersion: active, validatedPrevious: prev, activeCycleError: 2.098, previousBaselineError: 2.0, nowEpochSec: 100 });
  assert.equal(ok.action, "HEALTHY");

  // +5.1% (2.102 vs 2.0) -> needs 3 consecutive cycles!
  const w1 = evaluateRollbackCycle({ activeVersion: ok.updatedActive, validatedPrevious: prev, activeCycleError: 2.102, previousBaselineError: 2.0, nowEpochSec: 200 });
  assert.equal(w1.action, "ROLLBACK_WATCH");
  const w2 = evaluateRollbackCycle({ activeVersion: w1.updatedActive, validatedPrevious: prev, activeCycleError: 2.15, previousBaselineError: 2.0, nowEpochSec: 300 });
  assert.equal(w2.action, "ROLLBACK_WATCH");
  const w3 = evaluateRollbackCycle({ activeVersion: w2.updatedActive, validatedPrevious: prev, activeCycleError: 2.20, previousBaselineError: 2.0, nowEpochSec: 400 });
  assert.equal(w3.action, "ROLLBACK");
  assert.equal(w3.updatedRolledBack.status, "ROLLED_BACK");
  assert.equal(w3.updatedRestored.status, "ACTIVE");
  assert.equal(w3.auditLog.eventType, "AUTO_ROLLBACK");
  assert.ok(w3.auditLog.degradePct > 5);
});
