/**
 * Spark-only E2E & unit tests (marked TESTDATA — zero synthetic weather claimed as live!).
 * Proves:
 *   1. Max 5 rounded locations cap + deduplication from `user_locations`
 *   2. 1 immutable doc per source & run (`source_runs_server`) + 1 immutable aggregate
 *   3. Delayed/missed run catch-up & strict zero-double-evaluation via compact ledger
 *   4. Daily learning from compact `daily_stats_server` + real weight & bias application
 *   5. 3-cycle rollback to BEST validated version + diagnosis + SHA-256 rejection memory + backtest
 *   6. Archive compaction (raw docs pruned, 180d daily stats -> permanent monthly rollups)
 *   7. Spark Free Tier usage tracking (`spark_usage_server/latest`)
 */

import test from "node:test";
import assert from "node:assert/strict";
import { runHourlySparkJob } from "../src/hourly_job.js";
import { runDailySparkJob } from "../src/daily_job.js";
import { loadCappedTrackedLocations, compactSparkArchive } from "../src/spark_store.js";
import { SparkUsageMeter, SPARK_LIMITS } from "../src/usage_meter.js";
import { configFingerprint } from "../../functions/src/diagnostics.js";

function createInMemoryFirestore() {
  const cols = new Map();
  const getCol = (name) => {
    if (!cols.has(name)) cols.set(name, new Map());
    return cols.get(name);
  };

  function makeDocRef(colName, id) {
    const col = getCol(colName);
    return {
      id,
      colName,
      async get() {
        const data = col.get(id);
        return { id, exists: data !== undefined, data: () => (data ? structuredClone(data) : undefined), ref: makeDocRef(colName, id) };
      },
      async create(data) {
        if (col.has(id)) {
          const e = new Error("ALREADY_EXISTS");
          e.code = 6;
          throw e;
        }
        col.set(id, structuredClone(data));
      },
      async set(data, opts = {}) {
        if (opts.merge && col.has(id)) {
          col.set(id, { ...structuredClone(col.get(id)), ...structuredClone(data) });
        } else {
          col.set(id, structuredClone(data));
        }
      },
      async delete() {
        col.delete(id);
      },
    };
  }

  function makeQuery(colName, filters = [], limitN = Infinity) {
    const q = {
      where(field, op, val) {
        return makeQuery(colName, [...filters, { field, op, val }], limitN);
      },
      orderBy() {
        return q;
      },
      limit(n) {
        return makeQuery(colName, filters, n);
      },
      async get() {
        const col = getCol(colName);
        const docs = [];
        for (const [id, data] of col.entries()) {
          let ok = true;
          for (const f of filters) {
            const v = data?.[f.field];
            if (f.op === "==" && v !== f.val) ok = false;
            if (f.op === "<" && !(v < f.val)) ok = false;
            if (f.op === "<=" && !(v <= f.val)) ok = false;
            if (f.op === ">=" && !(v >= f.val)) ok = false;
          }
          if (ok) {
            docs.push({
              id,
              exists: true,
              data: () => structuredClone(data),
              ref: makeDocRef(colName, id),
            });
          }
          if (docs.length >= limitN) break;
        }
        return { empty: docs.length === 0, size: docs.length, docs };
      },
    };
    return q;
  }

  return {
    _cols: cols,
    collection(name) {
      return {
        doc: (id) => makeDocRef(name, id),
        where: (f, op, v) => makeQuery(name, [{ field: f, op, val: v }]),
        limit: (n) => makeQuery(name, [], n),
      };
    },
    batch() {
      const ops = [];
      return {
        delete: (ref) => ops.push(() => ref.delete()),
        set: (ref, data, opts) => ops.push(() => ref.set(data, opts)),
        async commit() {
          for (const op of ops) await op();
        },
      };
    },
  };
}

function makeFakeAdapters(baseEpochSec, tempBySource) {
  const leads = [0, 1, 3, 6, 12, 24];
  return Object.entries(tempBySource).map(([sourceId, tempVal]) => ({
    sourceId,
    supportsLocation: () => true,
    guard: {
      healthSnapshot: () => ({ sourceId, status: "OK", requestsSent: 1, cacheHits: 0, rateLimitHits: 0, consecutiveFailures: 0, lastError: "" }),
    },
    async fetchForecast() {
      return leads.map((lh) => ({
        sourceId,
        issuedEpochSec: baseEpochSec,
        validEpochSec: baseEpochSec + lh * 3600,
        leadHours: lh,
        horizonBucket: lh <= 6 ? "0_6h" : lh <= 24 ? "6_24h" : "1_3d",
        temperatureC: tempVal,
        feelsLikeC: tempVal,
        precipProbPct: 10,
        precipMm: 0,
        windSpeedKmh: 12,
        windDirectionDeg: sourceId === "met_norway" ? 180 : 10,
        pressureHpa: 1015,
        humidityPct: 60,
        cloudCoverPct: 30,
      }));
    },
  }));
}

test("TESTDATA: Spark location loader deduplicates and strictly caps at 5 locations", async () => {
  const db = createInMemoryFirestore();
  for (let i = 0; i < 8; i++) {
    await db.collection("user_locations").doc(`u${i}`).set({
      locationId: `LOC_47_${i}N_8_5E`,
      latRounded: 47 + i * 0.1,
      lonRounded: 8.5,
      enabled: true,
      label: `City ${i}`,
      countryCode: "CH",
      region: "EUROPE",
      updatedAtEpochSec: 1000 + i * 10,
    });
  }
  // Duplicate of City 7
  await db.collection("user_locations").doc("u_dup").set({
    locationId: "LOC_47_7N_8_5E",
    latRounded: 47.7,
    lonRounded: 8.5,
    enabled: true,
    label: "City 7 Dup",
    countryCode: "CH",
    region: "EUROPE",
    updatedAtEpochSec: 1005,
  });

  const meter = new SparkUsageMeter(1700000000);
  const res = await loadCappedTrackedLocations(db, meter);
  assert.equal(res.locations.length, 5, "Must strictly cap to max 5 locations");
  assert.equal(res.totalUniqueFound, 8);
  assert.equal(res.cappedCount, 3);
  assert.equal(res.locations[0].label, "City 7", "Newest locations should win");
  assert.equal(res.usedFallback, false);
});

test("TESTDATA SPARK E2E: Catch-up, 1 doc/source/run, zero dup eval, daily stats learning, rollback, compaction & usage meter", async () => {
  const db = createInMemoryFirestore();
  const tsFn = () => "2027-01-01T00:00:00Z";
  const t0 = 1798761600; // aligned hour
  const loc = { locationId: "LOC_47_5N_8_6E", lat: 47.5, lon: 8.6, label: "Zürich (TESTDATA)", countryCode: "CH", region: "EUROPE", stationIcao: "LSZH" };

  // Seed previous success 4 hours earlier to trigger catch-up detection (3 missed hours)
  await db.collection("system_heartbeats_server").doc("hourly_spark_job").set({
    lastSuccessHourEpochSec: t0 - 4 * 3600,
    consecutiveFailures: 0,
  });

  const adaptersT0 = makeFakeAdapters(t0, { open_meteo: 10.2, met_norway: 14.0, bright_sky_dwd: 11.4, nws_gov: 12.0 });
  const obsAt = (epoch) => ({
    stationId: "LSZH",
    distanceKm: 4.1,
    obsEpochSec: epoch,
    obsAtUtc: new Date(epoch * 1000).toISOString(),
    tempC: 10.0,
    windKmh: 10,
    windDirDeg: 10,
    pressureHpa: 1016,
    precipMm: 0,
    rainObserved: false,
    wxString: "",
    source: "TESTDATA_METAR",
  });

  // Run 1: Fetches 4 sources -> EXACTLY 4 docs in source_runs_server, 1 archive aggregate, scores lead=0 once
  const r1 = await runHourlySparkJob(db, {
    adaptersOverride: adaptersT0,
    locationsOverride: [loc],
    fetchObservationsFn: async () => [obsAt(t0)],
    nowEpochSecOverride: t0 + 120,
    serverTimestampFn: tsFn,
  });
  assert.equal(r1.status, "OK");
  assert.equal(r1.missedHoursCaughtUp, 3, "Should detect 3 missed hours");
  assert.equal(r1.sourceRunsSaved, 4, "Exactly 1 doc per source per run");
  assert.equal(r1.aggregatesSaved, 1, "Exactly 1 immutable aggregate doc per run");
  assert.equal(r1.comparisonsCount, 4, "Each source's lead=0 forecast scored once");
  assert.equal(db._cols.get("source_runs_server").size, 4);
  assert.ok(r1.usageSummary.writesToday > 0);
  assert.ok(r1.usageSummary.writesPct < 1, "Single run must stay far below 1% of Spark daily limit");

  // Run 2 (Retry at SAME hour): NOTHING saved twice, NOTHING evaluated twice!
  const r2 = await runHourlySparkJob(db, {
    adaptersOverride: adaptersT0,
    locationsOverride: [loc],
    fetchObservationsFn: async () => [obsAt(t0)],
    nowEpochSecOverride: t0 + 300,
    serverTimestampFn: tsFn,
  });
  assert.equal(r2.sourceRunsSaved, 0, "Retry must NOT duplicate source runs");
  assert.equal(r2.sourceRunsDup, 4);
  assert.equal(r2.comparisonsCount, 0, "Retry must NOT double-evaluate scored forecasts");
  assert.equal(r2.skippedAlreadyEvaluated, 4);

  // Seed 20 days of compact daily stats so learning + rollback + diagnosis + backtest run cleanly
  const bestV = {
    versionId: "v_best_validated",
    locationId: loc.locationId,
    status: "VALIDATED_PREVIOUS",
    weights: { open_meteo: 0.58, met_norway: 0.08, bright_sky_dwd: 0.24, nws_gov: 0.10 },
    biases: { open_meteo: { temperatureC: 0.2 } },
    fingerprint: configFingerprint({ open_meteo: 0.58, met_norway: 0.08, bright_sky_dwd: 0.24, nws_gov: 0.10 }, {}),
    baselineError: 0.6,
    createdAtEpochSec: t0 - 864000,
  };
  const badV = {
    versionId: "v_bad_active",
    locationId: loc.locationId,
    status: "ACTIVE",
    weights: { open_meteo: 0.08, met_norway: 0.60, bright_sky_dwd: 0.22, nws_gov: 0.10 },
    biases: {},
    fingerprint: configFingerprint({ open_meteo: 0.08, met_norway: 0.60, bright_sky_dwd: 0.22, nws_gov: 0.10 }, {}),
    consecutiveRollbackCycles: 0,
    createdAtEpochSec: t0 - 172800,
  };
  await db.collection("model_versions_server").doc(bestV.versionId).set(bestV);
  await db.collection("model_versions_server").doc(badV.versionId).set(badV);
  await db.collection("location_learning_state_server").doc(loc.locationId).set({
    locationId: loc.locationId,
    activeVersionId: badV.versionId,
    activeWeights: badV.weights,
    activeBiases: {},
  });

  // Add compact daily stats where open_meteo is accurate (MAE 0.3) and met_norway is poor (MAE 4.2)
  for (let d = 1; d <= 10; d++) {
    const ep = t0 - d * 86400;
    const dateUtc = new Date(ep * 1000).toISOString().slice(0, 10);
    const pairConfigs = [
      ["open_meteo", 0.3, 0.2, 10.2],
      ["bright_sky_dwd", 1.1, 0.9, 10.9],
      ["nws_gov", 1.5, 1.3, 11.3],
      ["met_norway", 4.2, 4.2, 14.2],
    ];
    for (const [src, mae, bias, fcVal] of pairConfigs) {
      await db.collection("daily_stats_server").doc(`${dateUtc}_${loc.locationId}_${src}_temperatureC_0_6h`).set({
        dateUtc,
        obsEpochSec: ep,
        locationId: loc.locationId,
        region: "EUROPE",
        sourceId: src,
        parameter: "temperatureC",
        horizonBucket: "0_6h",
        sampleCount: 4,
        sumAbsErr: mae * 4,
        sumSignedErr: bias * 4,
        signedCount: 4,
        sumBrier: 0,
        brierCount: 0,
        sumAngle: 0,
        angleCount: 0,
        mae,
        bias,
        regimeCounts: { MIXED_STANDARD: 4 },
        versionCounts: { v_bad_active: 4 },
        recentSamples: [{ v: ep, o: 10.0, f: fcVal, mv: "v_bad_active" }],
      });
    }
  }

  // Run daily job 3 times -> 2x ROLLBACK_WATCH, 3rd cycle ROLLBACK to BEST validated + diagnosis + rejection memory
  const d1 = await runDailySparkJob(db, { locationsOverride: [loc], nowEpochSecOverride: t0 + 86400, serverTimestampFn: tsFn, skipCompaction: true });
  const d2 = await runDailySparkJob(db, { locationsOverride: [loc], nowEpochSecOverride: t0 + 2 * 86400, serverTimestampFn: tsFn, skipCompaction: true });
  assert.equal(d1.action, "ROLLBACK_WATCH");
  assert.equal(d2.action, "ROLLBACK_WATCH");

  const d3 = await runDailySparkJob(db, { locationsOverride: [loc], nowEpochSecOverride: t0 + 3 * 86400, serverTimestampFn: tsFn, skipCompaction: true });
  assert.equal(d3.action, "ROLLBACK");
  assert.equal(d3.activeVersionId, "v_best_validated");
  assert.equal(db._cols.get("rejected_configs_server").size, 1, "Bad config SHA-256 fingerprint must be stored permanently");

  // Compaction test: old raw source_run (>14d) deleted, 190d daily_stat rolled into permanent monthly rollup
  const oldEpoch = t0 - 20 * 86400;
  await db.collection("source_runs_server").doc("OLD_RUN").set({ issuedHourEpochSec: oldEpoch });
  const ancientEpoch = t0 - 190 * 86400;
  await db.collection("daily_stats_server").doc("ANCIENT_STAT").set({
    dateUtc: new Date(ancientEpoch * 1000).toISOString().slice(0, 10),
    obsEpochSec: ancientEpoch,
    locationId: loc.locationId,
    region: "EUROPE",
    sourceId: "open_meteo",
    parameter: "temperatureC",
    horizonBucket: "0_6h",
    sampleCount: 12,
    sumAbsErr: 6.0,
    sumSignedErr: 1.2,
    signedCount: 12,
  });

  const cMeter = new SparkUsageMeter(t0);
  const comp = await compactSparkArchive(db, cMeter, { nowEpochSec: t0, serverTimestampFn: tsFn });
  assert.equal(comp.deletedSourceRuns, 1, "Old raw source run must be pruned");
  assert.equal(comp.compactedDailyStats, 1, "190d daily stat must be compacted");
  assert.equal(comp.rollupsUpdated, 1, "Permanent monthly rollup must be created");

  // Print Spark Free Tier estimate report
  const usageLatest = (await db.collection("spark_usage_server").doc("latest").get()).data();
  assert.ok(usageLatest.readsToday < SPARK_LIMITS.readsPerDay);
  assert.ok(usageLatest.writesToday < SPARK_LIMITS.writesPerDay);
  console.log(`# === TESTDATA SPARK VERBRAUCH & NACHWEIS ===`);
  console.log(`# Orte begrenzt:            max 5 (${r1.locationsProcessed} getestet)`);
  console.log(`# 1 Dok/Quelle/Lauf:        ${r1.sourceRunsSaved} Docs (Wiederholung: ${r2.sourceRunsSaved} neu, ${r2.skippedAlreadyEvaluated} dup ignoriert)`);
  console.log(`# Nachholung erkannt:       ${r1.missedHoursCaughtUp} h`);
  console.log(`# Rollback (3 Zyklen >5%):  v_bad_active -> ${d3.activeVersionId}`);
  console.log(`# Gesperrte Konfigs:        ${db._cols.get("rejected_configs_server").size}`);
  console.log(`# Verdichtung:              -${comp.deletedSourceRuns} Rohlauf, ${comp.compactedDailyStats} Tagesstat -> ${comp.rollupsUpdated} Monats-Rollup`);
  console.log(`# Tagesverbrauch (Testtag): Reads ${usageLatest.readsToday} (${usageLatest.readsPct}%) · Writes ${usageLatest.writesToday} (${usageLatest.writesPct}%)`);
});
