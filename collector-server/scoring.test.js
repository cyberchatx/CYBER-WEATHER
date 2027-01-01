import { test } from "node:test";
import assert from "node:assert/strict";
import { detectGaps, evaluateBucket, computeBrierScore, computeFalseAlarmRate } from "./scoring.js";

test("detectGaps identifies missing hourly windows over threshold", () => {
  const now = 1798800000;
  // Gap of 180 min between now and now-10800
  const gaps = detectGaps([now, now - 10800, now - 14400], 90);
  assert.equal(gaps.length, 1);
  assert.equal(gaps[0].durationMinutes, 180);
});

test("evaluateBucket disables mix when holdout error is worse than best single model", () => {
  const base = 1700000000;
  const good = [];
  const noisy = [];
  for (let i = 0; i < 30; i++) {
    const t = base + i * 3600;
    const obs = 10 + (i % 5);
    good.push({ validEpochSec: t, obsT: obs, fcT: obs + 0.05 });
    noisy.push({ validEpochSec: t, obsT: obs, fcT: obs + (i < 18 ? 1.0 : -6.0) });
  }
  const res = evaluateBucket({
    scopeId: "LSZH",
    region: "EUROPE",
    metric: "TEMPERATURE",
    leadBucketHours: 24,
    samplesByModel: { ecmwf_ifs025: good, gfs_global: noisy },
  });
  assert.equal(res.bestSingleModel, "ecmwf_ifs025");
  assert.equal(res.mixBeatsBestSingle, false);
});

test("brier and false alarm rate match exact math", () => {
  const b = computeBrierScore([0, 6], [0, 3]);
  assert.ok(Math.abs(b - 0.00205) < 0.0001);
  assert.equal(computeFalseAlarmRate([1, 2, 0], [0, 1.5, 0]), 0.5);
});
