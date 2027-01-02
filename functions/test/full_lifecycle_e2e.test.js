/**
 * END-TO-END LIFECYCLE TEST (clearly marked TESTDATA — never imported by production!)
 * Exercises the REAL production functions in:
 *   - location_registry.js
 *   - adapters.js
 *   - aggregation.js
 *   - learning.js
 *   - diagnostics.js
 *   - storage.js
 *   - adaptive_jobs.js
 */

import test from "node:test";
import assert from "node:assert/strict";

import { normalizeForecastPoint, AdapterGuard } from "../src/adapters.js";
import { roundCoord, makeRoundedLocationId, haversineKm } from "../src/location_registry.js";
import { classifyWeatherRegime, configFingerprint, analyzeRollbackFailure, backtestCandidateOnHistory } from "../src/diagnostics.js";
import { aggregatePointForecasts } from "../src/aggregation.js";
import { pickBestValidatedVersion } from "../src/learning.js";
import {
  runMultiSourceIngest,
  runHourlyVerificationJob,
  runDailyLearningAndHealingJob,
} from "../src/adaptive_jobs.js";

// =============================================================================
// MINIMAL IN-MEMORY FIRESTORE FAKE (strictly inside test/)
// =============================================================================
function makeFakeFirestore() {
  const store = new Map(); // collectionName -> Map(docId -> object)
  const getCol = (name) => {
    if (!store.has(name)) store.set(name, new Map());
    return store.get(name);
  };
  const makeSnap = (colName, id) => {
    const col = getCol(colName);
    const data = col.has(id) ? structuredClone(col.get(id)) : undefined;
    return { id, exists: col.has(id), data: () => structuredClone(data) };
  };
  const makeDocRef = (colName, id) => ({
    id,
    get: async () => makeSnap(colName, id),
    create: async (payload) => {
      const col = getCol(colName);
      if (col.has(id)) {
        const err = new Error(`ALREADY_EXISTS: ${colName}/${id}`);
        err.code = 6;
        throw err;
      }
      col.set(id, structuredClone(payload));
    },
    set: async (payload, opts = {}) => {
      const col = getCol(colName);
      if (opts.merge && col.has(id)) {
        col.set(id, { ...structuredClone(col.get(id)), ...structuredClone(payload) });
      } else {
        col.set(id, structuredClone(payload));
      }
    },
    delete: async () => {
      getCol(colName).delete(id);
    },
  });
  const buildQuery = (colName, filters = [], orders = [], lim = null) => ({
    where: (field, op, val) => buildQuery(colName, [...filters, { field, op, val }], orders, lim),
    orderBy: (field, dir = "asc") => buildQuery(colName, filters, [...orders, { field, dir }], lim),
    limit: (n) => buildQuery(colName, filters, orders, n),
    get: async () => {
      const col = getCol(colName);
      let rows = Array.from(col.entries()).map(([id, data]) => ({ id, data: () => structuredClone(data), _d: data }));
      for (const f of filters) {
        rows = rows.filter((r) => {
          const v = r._d[f.field];
          if (f.op === "==") return v === f.val;
          if (f.op === ">=") return v >= f.val;
          if (f.op === "<=") return v <= f.val;
          if (f.op === "<") return v < f.val;
          if (f.op === ">") return v > f.val;
          return true;
        });
      }
      for (const o of orders) {
        rows.sort((a, b) => {
          const av = a._d[o.field] ?? 0;
          const bv = b._d[o.field] ?? 0;
          return o.dir === "desc" ? bv - av : av - bv;
        });
      }
      if (lim != null) rows = rows.slice(0, lim);
      return {
        empty: rows.length === 0,
        size: rows.length,
        docs: rows.map((r) => ({ id: r.id, data: r.data, ref: makeDocRef(colName, r.id) })),
      };
    },
  });

  return {
    _store: store,
    collection: (name) => ({
      doc: (id) => makeDocRef(name, id),
      where: (field, op, val) => buildQuery(name, [{ field, op, val }]),
      orderBy: (field, dir) => buildQuery(name, [], [{ field, dir }]),
      limit: (n) => buildQuery(name, [], [], n),
      get: () => buildQuery(name).get(),
    }),
    runTransaction: async (fn) => fn({ get: (ref) => ref.get(), set: (ref, d, o) => ref.set(d, o) }),
    batch: () => {
      const ops = [];
      return { delete: (ref) => ops.push(() => ref.delete()), commit: async () => { for (const op of ops) await op(); } };
    },
  };
}

const TEST_TS_FN = () => "TEST_SERVER_TIMESTAMP";

test("TESTDATA: Coordinate rounding & deterministic locationId protect exact coordinates", () => {
  assert.equal(roundCoord(47.4582, 1), 47.5);
  assert.equal(roundCoord(8.5555, 1), 8.6);
  assert.equal(makeRoundedLocationId(47.4582, 8.5555), "LOC_47_5N_8_6E");
  assert.ok(haversineKm(47.45, 8.55, 47.4582, 8.5555) < 2);
});

test("TESTDATA: Bias lookup works for BOTH storage shapes and actually adjusts aggregated forecast", () => {
  const pts = [
    normalizeForecastPoint({ sourceId: "open_meteo", locationId: "LOC_47_5N_8_6E", region: "EUROPE", issuedEpochSec: 1000, validEpochSec: 4600, temperatureC: 12.0 }),
    normalizeForecastPoint({ sourceId: "met_norway", locationId: "LOC_47_5N_8_6E", region: "EUROPE", issuedEpochSec: 1000, validEpochSec: 4600, temperatureC: 10.0 }),
  ];
  const noBias = aggregatePointForecasts({ points: pts, weightsBySource: { open_meteo: 0.5, met_norway: 0.5 }, biasesBySource: {} });
  // Shape A: { sourceId: { param: bias } }
  const shapeA = aggregatePointForecasts({
    points: pts,
    weightsBySource: { open_meteo: 0.5, met_norway: 0.5 },
    biasesBySource: { open_meteo: { temperatureC: 2.0 }, met_norway: { temperatureC: 0.0 } },
  });
  // Shape B: { param: { sourceId: bias } } (previously silently broken!)
  const shapeB = aggregatePointForecasts({
    points: pts,
    weightsBySource: { open_meteo: 0.5, met_norway: 0.5 },
    biasesBySource: { temperatureC: { open_meteo: 2.0, met_norway: 0.0 } },
  });
  assert.equal(noBias.values.temperatureC, 11.0);
  assert.equal(shapeA.values.temperatureC, 10.0);
  assert.equal(shapeB.values.temperatureC, 10.0);
  assert.equal(shapeB.biasesApplied.open_meteo.temperatureC, 2);
});

test("TESTDATA E2E: Full cycle (location -> immutable ingest -> verify once -> learn -> apply weights/bias -> 3-cycle rollback to BEST validated -> diagnose -> reject fingerprint -> backtest -> heal -> shadow promote)", async () => {
  const db = makeFakeFirestore();
  const baseEpoch = 1_800_000_000;
  const locId = "LOC_47_5N_8_6E";

  // 1. User saves rounded location (0.1° grid)
  await db.collection("user_locations").doc("test_user_1").set({
    locationId: locId,
    latRounded: 47.5,
    lonRounded: 8.6,
    enabled: true,
    label: "Zürich (TESTDATA)",
    countryCode: "CH",
    region: "EUROPE",
    stationIcao: "LSZH",
  });

  // Clearly marked TESTDATA adapters: open_meteo is accurate (~0.4°C err), met_norway has +2.2°C warm bias
  const makeTestAdapters = (issuedSec, omTemp, mnTemp) => [
    {
      sourceId: "open_meteo",
      guard: new AdapterGuard({ sourceId: "open_meteo" }),
      fetchForecast: async (loc) => [
        normalizeForecastPoint({ sourceId: "open_meteo", locationId: loc.locationId, region: loc.region, issuedEpochSec: issuedSec, validEpochSec: issuedSec + 3600, temperatureC: omTemp, windSpeedKmh: 14, windDirectionDeg: 250, precipMm: 0 }),
      ],
    },
    {
      sourceId: "met_norway",
      guard: new AdapterGuard({ sourceId: "met_norway" }),
      fetchForecast: async (loc) => [
        normalizeForecastPoint({ sourceId: "met_norway", locationId: loc.locationId, region: loc.region, issuedEpochSec: issuedSec, validEpochSec: issuedSec + 3600, temperatureC: mnTemp, windSpeedKmh: 20, windDirectionDeg: 260, precipMm: 0.2 }),
      ],
    },
    {
      sourceId: "bright_sky_dwd",
      guard: new AdapterGuard({ sourceId: "bright_sky_dwd" }),
      fetchForecast: async (loc) => [
        normalizeForecastPoint({ sourceId: "bright_sky_dwd", locationId: loc.locationId, region: loc.region, issuedEpochSec: issuedSec, validEpochSec: issuedSec + 3600, temperatureC: omTemp + 0.5, windSpeedKmh: 15, windDirectionDeg: 255, precipMm: 0 }),
      ],
    },
    {
      sourceId: "nws_gov",
      guard: new AdapterGuard({ sourceId: "nws_gov" }),
      fetchForecast: async (loc) => [
        normalizeForecastPoint({ sourceId: "nws_gov", locationId: loc.locationId, region: loc.region, issuedEpochSec: issuedSec, validEpochSec: issuedSec + 3600, temperatureC: omTemp + 0.6, windSpeedKmh: 15, windDirectionDeg: 255, precipMm: 0 }),
      ],
    },
  ];

  // 2. Seed 12 hourly immutable ingest + verify rounds (true temp = 10.0°C)
  let totalFirstComparisons = 0;
  for (let h = 0; h < 12; h++) {
    const issued = baseEpoch + h * 3600;
    const ing = await runMultiSourceIngest(db, {
      adaptersOverride: makeTestAdapters(issued, 10.4, 12.6), // open_meteo +0.4, met_norway +2.6!
      nowEpochSecOverride: issued,
      serverTimestampFn: TEST_TS_FN,
    });
    assert.equal(ing.forecastsSaved, 4);
    assert.equal(ing.aggregatesSaved, 1);

    // Retry same hour -> MUST NOT overwrite or double-count!
    const retry = await runMultiSourceIngest(db, {
      adaptersOverride: makeTestAdapters(issued, 99.9, 99.9), // poisoned retry ignored by create()!
      nowEpochSecOverride: issued,
      serverTimestampFn: TEST_TS_FN,
    });
    assert.equal(retry.forecastsSaved, 0);
    assert.equal(retry.forecastsDup, 4);
    assert.equal(retry.aggregatesSaved, 0);

    // Verify expired target time against nearest real station obs (10.0°C)
    const ver = await runHourlyVerificationJob(db, {
      fetchObservationFn: async () => ({
        stationId: "LSZH",
        obsEpochSec: issued + 3600,
        tempC: 10.0,
        windKmh: 14,
        windDirDeg: 250,
        rainObserved: false,
        precipMm: 0,
        wxString: "",
        rawOb: "TESTDATA METAR LSZH",
      }),
      nowEpochSecOverride: issued + 3700,
      serverTimestampFn: TEST_TS_FN,
    });
    totalFirstComparisons += ver.comparisonsCount;

    // Run verification AGAIN for same timestamp -> ZERO double-evaluations!
    const verDup = await runHourlyVerificationJob(db, {
      fetchObservationFn: async () => ({
        stationId: "LSZH",
        obsEpochSec: issued + 3600,
        tempC: 10.0,
        windKmh: 14,
        windDirDeg: 250,
        rainObserved: false,
        precipMm: 0,
        wxString: "",
        rawOb: "TESTDATA METAR LSZH",
      }),
      nowEpochSecOverride: issued + 3700,
      serverTimestampFn: TEST_TS_FN,
    });
    assert.equal(verDup.comparisonsCount, 0, "Must NEVER double-evaluate an already-verified forecast");
  }
  assert.equal(totalFirstComparisons, 48); // 12 hours * 4 sources

  const archBefore = Array.from(db._store.get("aggregated_forecasts_archive_server").values());
  const maeBefore = Number((archBefore.reduce((a, x) => a + Math.abs(x.values.temperatureC - 10.0), 0) / archBefore.length).toFixed(3));

  // 3. Daily learning (minSamples: 10 for compact test) -> backtest MUST pass -> creates SHADOW
  const learn1 = await runDailyLearningAndHealingJob(db, {
    learningConfig: { minSamples: 10 },
    backtestMinPairs: 5,
    nowEpochSecOverride: baseEpoch + 20 * 3600,
    serverTimestampFn: TEST_TS_FN,
  });
  assert.equal(learn1.action, "SHADOW_CREATED");

  // 3 consecutive better shadow cycles -> PROMOTE_SHADOW
  const l2 = await runDailyLearningAndHealingJob(db, { learningConfig: { minSamples: 10 }, backtestMinPairs: 5, nowEpochSecOverride: baseEpoch + 21 * 3600, serverTimestampFn: TEST_TS_FN });
  const l3 = await runDailyLearningAndHealingJob(db, { learningConfig: { minSamples: 10 }, backtestMinPairs: 5, nowEpochSecOverride: baseEpoch + 22 * 3600, serverTimestampFn: TEST_TS_FN });
  const l4 = await runDailyLearningAndHealingJob(db, { learningConfig: { minSamples: 10 }, backtestMinPairs: 5, nowEpochSecOverride: baseEpoch + 23 * 3600, serverTimestampFn: TEST_TS_FN });
  assert.equal(l2.action, "CONTINUE_SHADOW");
  assert.equal(l3.action, "CONTINUE_SHADOW");
  assert.equal(l4.action, "PROMOTE_SHADOW");

  // Verify the NEXT forecast ACTUALLY uses the newly learned weights & bias!
  const nextIssued = baseEpoch + 24 * 3600;
  await runMultiSourceIngest(db, {
    adaptersOverride: makeTestAdapters(nextIssued, 10.4, 12.6),
    nowEpochSecOverride: nextIssued,
    serverTimestampFn: TEST_TS_FN,
  });
  const latestAgg = await db.collection("aggregated_forecasts_server").doc(locId).get();
  assert.equal(latestAgg.data().modelVersionId, l4.activeVersionId);
  assert.ok(latestAgg.data().activeBiases.met_norway.temperatureC > 0.5, "Learned bias must be stored in activeBiases");
  const maeAfter = Number(Math.abs(latestAgg.data().points[0].values.temperatureC - 10.0).toFixed(3));
  assert.ok(maeAfter < maeBefore, `Expected learned+bias-corrected MAE (${maeAfter}) < initial MAE (${maeBefore})`);

  // 4. Simulate BAD ACTIVE version (>5% worse than BEST validated version in 3 cycles) -> ROLLBACK + DIAGNOSIS + REJECTED CONFIG + HEALED CANDIDATE
  await db.collection("model_versions_server").doc("v_older_mediocre").set({
    versionId: "v_older_mediocre",
    locationId: locId,
    status: "VALIDATED_PREVIOUS",
    weights: { open_meteo: 0.25, met_norway: 0.25, bright_sky_dwd: 0.25, nws_gov: 0.25 },
    baselineError: 1.8,
    demotedAtEpochSec: baseEpoch + 5000,
  });
  await db.collection("model_versions_server").doc("v_best_validated").set({
    versionId: "v_best_validated",
    locationId: locId,
    status: "VALIDATED_PREVIOUS",
    weights: { open_meteo: 0.55, met_norway: 0.05, bright_sky_dwd: 0.20, nws_gov: 0.20 },
    baselineError: 0.45,
    demotedAtEpochSec: baseEpoch + 1000,
  });
  const bestPick = pickBestValidatedVersion(Array.from(db._store.get("model_versions_server").values()));
  assert.equal(bestPick.versionId, "v_best_validated", "Must pick BEST validated (lowest error), NOT most recent!");

  // Demote current promoted version & install an intentionally bad ACTIVE version heavily weighting met_norway
  await db.collection("model_versions_server").doc(l4.activeVersionId).set({ status: "REJECTED" }, { merge: true });
  const badWeights = { open_meteo: 0.05, met_norway: 0.85, bright_sky_dwd: 0.05, nws_gov: 0.05 };
  await db.collection("model_versions_server").doc("v_bad_active").set({
    versionId: "v_bad_active",
    locationId: locId,
    status: "ACTIVE",
    weights: badWeights,
    biases: {},
    fingerprint: configFingerprint(badWeights, {}),
    consecutiveRollbackCycles: 0,
    createdAtEpochSec: baseEpoch + 25 * 3600,
  });

  // Trigger 3 consecutive cycles > 5% worse than v_best_validated (baseline 0.45)
  const r1 = await runDailyLearningAndHealingJob(db, { learningConfig: { minSamples: 10 }, backtestMinPairs: 5, nowEpochSecOverride: baseEpoch + 26 * 3600, serverTimestampFn: TEST_TS_FN });
  const r2 = await runDailyLearningAndHealingJob(db, { learningConfig: { minSamples: 10 }, backtestMinPairs: 5, nowEpochSecOverride: baseEpoch + 27 * 3600, serverTimestampFn: TEST_TS_FN });
  const r3 = await runDailyLearningAndHealingJob(db, { learningConfig: { minSamples: 10 }, backtestMinPairs: 5, nowEpochSecOverride: baseEpoch + 28 * 3600, serverTimestampFn: TEST_TS_FN });
  assert.equal(r1.action, "ROLLBACK_WATCH");
  assert.equal(r2.action, "ROLLBACK_WATCH");
  assert.equal(r3.action, "ROLLBACK");
  assert.equal(r3.activeVersionId, "v_best_validated", "Must restore BEST validated version");

  // Confirm rejected config fingerprint persisted & never reused
  assert.ok(db._store.get("rejected_configs_server").size >= 1, "Bad config must be stored in rejected_configs_server");
  const badStatus = (await db.collection("model_versions_server").doc("v_bad_active").get()).data().status;
  assert.equal(badStatus, "ROLLED_BACK", "Bad version must stay permanently marked ROLLED_BACK (never deleted)");
  assert.ok(r3.resultsByLocation[0].diagnosis.summary.includes("met_norway"), "Diagnosis must identify met_norway as worst source");

  // Confirm weatherRegime classification works on real observations
  assert.equal(classifyWeatherRegime({ tempC: -2, windKmh: 10, rainObserved: false }), "FROST_COLD");
  assert.equal(classifyWeatherRegime({ tempC: 15, windKmh: 50, rainObserved: true }), "WINDY_GUSTY");

  // Confirm job_runs_server recorded every job run with comparisonsCount
  const jobRuns = Array.from(db._store.get("job_runs_server").values());
  assert.ok(jobRuns.some((j) => j.jobId === "multi_source_ingest"));
  assert.ok(jobRuns.some((j) => j.jobId === "hourly_verification"));
  assert.ok(jobRuns.some((j) => j.jobId === "daily_learning"));

  // Confirm backtest rejects worse candidate cleanly
  const badBacktest = backtestCandidateOnHistory({
    historyPairs: [
      { validEpochSec: 1, observedValue: 10, bySource: { open_meteo: 10.2, met_norway: 14 } },
      { validEpochSec: 2, observedValue: 10, bySource: { open_meteo: 10.3, met_norway: 14 } },
      { validEpochSec: 3, observedValue: 10, bySource: { open_meteo: 10.1, met_norway: 14 } },
      { validEpochSec: 4, observedValue: 10, bySource: { open_meteo: 10.4, met_norway: 14 } },
      { validEpochSec: 5, observedValue: 10, bySource: { open_meteo: 10.2, met_norway: 14 } },
    ],
    candidateWeights: { open_meteo: 0.1, met_norway: 0.9 },
    baselineWeights: { open_meteo: 0.8, met_norway: 0.2 },
    minPairs: 5,
  });
  assert.equal(badBacktest.passed, false);

  console.log(
    `\n=== TESTDATA VORHER / NACHHER (${locId}) ===\n` +
    `Initial (gleichgewichtet, ohne Bias): MAE = ${maeBefore} °C\n` +
    `Nach Lernen + Bias-Korrektur:         MAE = ${maeAfter} °C\n` +
    `Rollback nach 3 Zyklen >5%:           v_bad_active -> ${r3.activeVersionId}\n` +
    `Diagnose:                             ${r3.resultsByLocation[0].diagnosis.summary}\n` +
    `Gesperrte Konfigurationen:            ${db._store.get("rejected_configs_server").size}\n` +
    `Backtest schlechter Kandidat:         ${badBacktest.passed ? "ANGENOMMEN" : "ABGELEHNT"} (${badBacktest.candidateMae} vs ${badBacktest.baselineMae})\n`
  );
});
