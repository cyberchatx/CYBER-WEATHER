import test from "node:test";
import assert from "node:assert/strict";

import {
  buildChLiGridCells,
  cellForLatLon,
  estimateDailyOpenMeteoBudget,
  isInsideSwitzerlandOrLiechtenstein,
  isVerbanoOrMaggia,
  isWestChExcludingFribourg,
  isFribourg,
} from "../src/grid.js";
import {
  computeCellRisk,
  detectWidespreadFreezingRainCells,
  isInGroundFrostSeason,
  RISK_BAND,
  RISK_LABEL_NON_OFFICIAL,
  officialFloorFromSeverity,
  scoreWindGust,
  scoreHeavyRain,
  scoreSnow,
  scoreBlackIce,
  scoreThunderstorm,
  scoreHeat,
  scoreGroundFrost,
} from "../src/risk.js";
import {
  decideNotificationAction,
  resolvePushTarget,
  evaluateWatchdog,
} from "../src/notifications.js";
import { parseMeteoAlarmAtom, evaluateFeedForCell } from "../src/meteoalarm.js";

// =============================================================================
// 1. GRID & REGIONAL POLYGONS & FREE-TIER BUDGET
// =============================================================================
test("Grid covers CH + LI with ~20km cells, regional flags, and valid FCM topics", () => {
  const cells = buildChLiGridCells();
  assert.ok(cells.length >= 90 && cells.length <= 160, `Expected 90..160 cells, got ${cells.length}`);
  for (const c of cells) {
    assert.match(c.topic, /^[a-zA-Z0-9-_.~%]+$/);
  }
  const zrh = cellForLatLon(47.4582, 8.5555);
  const gva = cellForLatLon(46.2381, 6.1090);
  const vaduz = cellForLatLon(47.1410, 9.5209);
  assert.ok(zrh && gva && vaduz);
  assert.notEqual(zrh.cellId, gva.cellId);
  assert.equal(isInsideSwitzerlandOrLiechtenstein(40.7128, -74.006), false);

  // Regional checks: Locarno (Verbano/Maggia), Fribourg vs Geneva
  assert.equal(isVerbanoOrMaggia(46.1709, 8.7995), true);
  assert.equal(isVerbanoOrMaggia(47.3769, 8.5417), false);
  assert.equal(isFribourg(46.8065, 7.1620), true);
  assert.equal(isWestChExcludingFribourg(46.8065, 7.1620), false);
  assert.equal(isWestChExcludingFribourg(46.2044, 6.1432), true);
});

test("Open-Meteo daily budget stays under 10,000 free-tier limit (6 vars incl. soil_temperature_0cm)", () => {
  const cells = buildChLiGridCells();
  const budget = estimateDailyOpenMeteoBudget({ cellCount: cells.length, riskVarsCount: 6 });
  assert.equal(budget.withinFreeTier, true, `Total calls ${budget.totalEstimatedWeightedCalls} exceed 10,000`);
});

// =============================================================================
// 2. GRENZWERTE JE STUFE — METEOSCHWEIZ MAY 2021
// =============================================================================
test("Schnee 24h boundary tests: Deutschschweiz/FR (10/15/30/50), West/Süd (8/12/30/50), Höhe 800/1600 m", () => {
  // Deutschschweiz & FR under 800 m: 10 / 15 / 30 / 50 cm
  assert.equal(scoreSnow(9.9, 500, { isSouthAlps: false, isWestChExclFr: false }), 1);
  assert.equal(scoreSnow(10.0, 500, { isSouthAlps: false, isWestChExclFr: false }), 4); // Stufe 2
  assert.equal(scoreSnow(14.9, 799, { isSouthAlps: false, isWestChExclFr: false }), 6); // Stufe 2
  assert.equal(scoreSnow(15.0, 799, { isSouthAlps: false, isWestChExclFr: false }), 7); // Stufe 3
  assert.equal(scoreSnow(29.9, 500, { isSouthAlps: false, isWestChExclFr: false }), 8); // Stufe 3
  assert.equal(scoreSnow(30.0, 500, { isSouthAlps: false, isWestChExclFr: false }), 9); // Stufe 4
  assert.equal(scoreSnow(49.9, 500, { isSouthAlps: false, isWestChExclFr: false }), 9); // Stufe 4
  assert.equal(scoreSnow(50.0, 500, { isSouthAlps: false, isWestChExclFr: false }), 10); // Stufe 5

  // Übrige Westschweiz under 800 m: 8 / 12 / 30 / 50 cm
  assert.equal(scoreSnow(7.9, 450, { isSouthAlps: false, isWestChExclFr: true }), 1);
  assert.equal(scoreSnow(8.0, 450, { isSouthAlps: false, isWestChExclFr: true }), 4);
  assert.equal(scoreSnow(11.9, 450, { isSouthAlps: false, isWestChExclFr: true }), 6);
  assert.equal(scoreSnow(12.0, 450, { isSouthAlps: false, isWestChExclFr: true }), 7);
  assert.equal(scoreSnow(29.9, 450, { isSouthAlps: false, isWestChExclFr: true }), 8);
  assert.equal(scoreSnow(30.0, 450, { isSouthAlps: false, isWestChExclFr: true }), 9);
  assert.equal(scoreSnow(50.0, 450, { isSouthAlps: false, isWestChExclFr: true }), 10);

  // Alpensüdseite under 1600 m uses 8 / 12 / 30 / 50 cm
  assert.equal(scoreSnow(7.9, 1599, { isSouthAlps: true }), 1);
  assert.equal(scoreSnow(8.0, 1599, { isSouthAlps: true }), 4);
  assert.equal(scoreSnow(12.0, 1599, { isSouthAlps: true }), 7);
  assert.equal(scoreSnow(30.0, 1599, { isSouthAlps: true }), 9);
  assert.equal(scoreSnow(50.0, 1599, { isSouthAlps: true }), 10);

  // Cutoff check: North 800 m switches to mountain threshold (20/40/60/90), South 1600 m switches too
  assert.equal(scoreSnow(15.0, 800, { isSouthAlps: false }), 1);
  assert.equal(scoreSnow(20.0, 800, { isSouthAlps: false }), 4);
  assert.equal(scoreSnow(12.0, 1600, { isSouthAlps: true }), 1);
  assert.equal(scoreSnow(20.0, 1600, { isSouthAlps: true }), 4);
});

test("Regen 24h boundary tests: Nord (30/50/80/120), Süd (70/100/130/160), Verbano/Maggiatal (110/150/200/250)", () => {
  // Nord
  assert.equal(scoreHeavyRain(29.9, { isSouthAlps: false }), 1);
  assert.equal(scoreHeavyRain(30.0, { isSouthAlps: false }), 4);
  assert.equal(scoreHeavyRain(50.0, { isSouthAlps: false }), 7);
  assert.equal(scoreHeavyRain(80.0, { isSouthAlps: false }), 9);
  assert.equal(scoreHeavyRain(120.0, { isSouthAlps: false }), 10);

  // Süd (ohne Verbano/Maggia): 70 / 100 / 130 / 160 mm
  assert.equal(scoreHeavyRain(69.9, { isSouthAlps: true, isVerbanoMaggia: false }), 1);
  assert.equal(scoreHeavyRain(70.0, { isSouthAlps: true, isVerbanoMaggia: false }), 4);
  assert.equal(scoreHeavyRain(99.9, { isSouthAlps: true, isVerbanoMaggia: false }), 6);
  assert.equal(scoreHeavyRain(100.0, { isSouthAlps: true, isVerbanoMaggia: false }), 7);
  assert.equal(scoreHeavyRain(129.9, { isSouthAlps: true, isVerbanoMaggia: false }), 8);
  assert.equal(scoreHeavyRain(130.0, { isSouthAlps: true, isVerbanoMaggia: false }), 9);
  assert.equal(scoreHeavyRain(159.9, { isSouthAlps: true, isVerbanoMaggia: false }), 9);
  assert.equal(scoreHeavyRain(160.0, { isSouthAlps: true, isVerbanoMaggia: false }), 10);

  // Verbano / Maggiatal: 110 / 150 / 200 / 250 mm
  assert.equal(scoreHeavyRain(109.9, { isSouthAlps: true, isVerbanoMaggia: true }), 1);
  assert.equal(scoreHeavyRain(110.0, { isSouthAlps: true, isVerbanoMaggia: true }), 4);
  assert.equal(scoreHeavyRain(149.9, { isSouthAlps: true, isVerbanoMaggia: true }), 6);
  assert.equal(scoreHeavyRain(150.0, { isSouthAlps: true, isVerbanoMaggia: true }), 7);
  assert.equal(scoreHeavyRain(199.9, { isSouthAlps: true, isVerbanoMaggia: true }), 8);
  assert.equal(scoreHeavyRain(200.0, { isSouthAlps: true, isVerbanoMaggia: true }), 9);
  assert.equal(scoreHeavyRain(249.9, { isSouthAlps: true, isVerbanoMaggia: true }), 9);
  assert.equal(scoreHeavyRain(250.0, { isSouthAlps: true, isVerbanoMaggia: true }), 10);
});

test("Wind Böen boundary tests: Flachland (70/90/110/140) & Berg (100/130/160/200)", () => {
  assert.equal(scoreWindGust(69.9, 500, false), 1);
  assert.equal(scoreWindGust(70.0, 500, false), 4);
  assert.equal(scoreWindGust(90.0, 500, false), 7);
  assert.equal(scoreWindGust(110.0, 500, false), 9);
  assert.equal(scoreWindGust(140.0, 500, false), 10);

  assert.equal(scoreWindGust(99.9, 1000, false), 1);
  assert.equal(scoreWindGust(100.0, 1000, false), 4);
  assert.equal(scoreWindGust(130.0, 1600, true), 7);
  assert.equal(scoreWindGust(160.0, 1600, true), 9);
  assert.equal(scoreWindGust(200.0, 1600, true), 10);
});

test("Glätte & vereisender Regen boundary tests (800/1600 m cutoff, lokal vs verbreitet, > 2 mm)", () => {
  const frLocal = [{ tempC: -1, precipMm: 3.0, weatherCode: 66 }];
  // Local freezing rain -> Stufe 2 (5) even when > 2 mm
  assert.equal(scoreBlackIce(frLocal, { elevationM: 500, isSouthAlps: false, isWidespreadFreezingRain: false }), 5);
  // Widespread <= 2 mm -> Stufe 3 (7)
  const fr2mm = [{ tempC: -1, precipMm: 2.0, weatherCode: 66 }];
  assert.equal(scoreBlackIce(fr2mm, { elevationM: 500, isSouthAlps: false, isWidespreadFreezingRain: true }), 7);
  // Widespread > 2 mm -> Stufe 4 (9)
  const frOver2mm = [{ tempC: -1, precipMm: 2.01, weatherCode: 66 }];
  assert.equal(scoreBlackIce(frOver2mm, { elevationM: 500, isSouthAlps: false, isWidespreadFreezingRain: true }), 9);

  // Other slipperiness capped strictly at Stufe 2 (4)
  const wetFreeze = [{ tempC: -2, precipMm: 10.0, snowCm: 0, weatherCode: 61 }];
  assert.equal(scoreBlackIce(wetFreeze, { elevationM: 800, isSouthAlps: false }), 4);
  // No slipperiness above 800 m (North) or 1600 m (South)
  assert.equal(scoreBlackIce(frOver2mm, { elevationM: 801, isSouthAlps: false, isWidespreadFreezingRain: true }), 1);
  assert.equal(scoreBlackIce(frOver2mm, { elevationM: 1600, isSouthAlps: true, isWidespreadFreezingRain: true }), 9);
  assert.equal(scoreBlackIce(frOver2mm, { elevationM: 1601, isSouthAlps: true, isWidespreadFreezingRain: true }), 1);

  // Neighbour widespread detection proxy
  const widespread = detectWidespreadFreezingRainCells([
    { cell: { cellId: "c1", row: 5, col: 5 }, hourlyNext24h: frLocal },
    { cell: { cellId: "c2", row: 5, col: 6 }, hourlyNext24h: frLocal },
    { cell: { cellId: "c3", row: 6, col: 5 }, hourlyNext24h: frLocal },
    { cell: { cellId: "far", row: 10, col: 10 }, hourlyNext24h: frLocal },
  ]);
  assert.equal(widespread.has("c1"), true);
  assert.equal(widespread.has("far"), false);
});

test("Gewitter boundary tests: NUR Stufe 3 (ab 90 km/h oder 30 mm/h) & Stufe 4 (> 120 km/h oder > 50 mm/h)", () => {
  // No invented Stufe 2!
  assert.equal(scoreThunderstorm([{ weatherCode: 95, gustKmh: 89.9, precipMm: 29.9 }]), 1);
  // Stufe 3 exact boundaries
  assert.equal(scoreThunderstorm([{ weatherCode: 95, gustKmh: 90.0, precipMm: 5 }]), 7);
  assert.equal(scoreThunderstorm([{ weatherCode: 95, gustKmh: 120.0, precipMm: 5 }]), 8); // exact 120 is still S3!
  assert.equal(scoreThunderstorm([{ weatherCode: 95, gustKmh: 40, precipMm: 30.0 }]), 7);
  assert.equal(scoreThunderstorm([{ weatherCode: 95, gustKmh: 40, precipMm: 50.0 }]), 8); // exact 50 is still S3!
  // Stufe 4 strictly > 120 km/h or > 50 mm/h
  assert.equal(scoreThunderstorm([{ weatherCode: 95, gustKmh: 120.1, precipMm: 5 }]), 9);
  assert.equal(scoreThunderstorm([{ weatherCode: 95, gustKmh: 40, precipMm: 50.1 }]), 9);
  // Non-thunderstorm weather code does not trigger thunderstorm warning
  assert.equal(scoreThunderstorm([{ weatherCode: 61, gustKmh: 130, precipMm: 60 }]), 1);
});

test("Hitze boundary tests: NUR Stufe 3 (>=25°C x3d) & Stufe 4 (>=27°C x3d), keine Stufe 2", () => {
  assert.equal(scoreHeat([28.0, 28.0]), 1); // only 2 days -> no warning!
  assert.equal(scoreHeat([25.0, 25.0, 24.9]), 1);
  assert.equal(scoreHeat([25.0, 25.0, 25.0]), 7); // Stufe 3
  assert.equal(scoreHeat([26.9, 27.0, 27.0]), 8); // still Stufe 3 (not all 3 >= 27)
  assert.equal(scoreHeat([27.0, 27.0, 27.0]), 9); // Stufe 4
});

test("Bodenfrost boundary tests: KEIN Luftfrost, nur 15.03.–31.10., < 600 m, Stufe 2 (4)", () => {
  assert.equal(isInGroundFrostSeason("2027-03-14"), false);
  assert.equal(isInGroundFrostSeason("2027-03-15"), true);
  assert.equal(isInGroundFrostSeason("2027-07-01"), true);
  assert.equal(isInGroundFrostSeason("2027-10-31"), true);
  assert.equal(isInGroundFrostSeason("2027-11-01"), false);

  assert.equal(scoreGroundFrost(-1.0, { elevationM: 599, dateIso: "2027-03-14" }), 1); // out of season
  assert.equal(scoreGroundFrost(-1.0, { elevationM: 599, dateIso: "2027-03-15" }), 4); // exact start, <600m -> S2
  assert.equal(scoreGroundFrost(-0.1, { elevationM: 599, dateIso: "2027-10-31" }), 4); // exact end, <600m -> S2
  assert.equal(scoreGroundFrost(-5.0, { elevationM: 599, dateIso: "2027-04-20" }), 4); // max Stufe 2!
  assert.equal(scoreGroundFrost(0.0, { elevationM: 599, dateIso: "2027-04-20" }), 1);  // >= 0 no frost
  assert.equal(scoreGroundFrost(-2.0, { elevationM: 600, dateIso: "2027-04-20" }), 1); // >= 600 m no ground frost alarm
  assert.equal(scoreGroundFrost(-2.0, { elevationM: 400, dateIso: "2027-11-01" }), 1); // out of season

  // NO air-frost fallback when soilTempC is missing (even if tempC is -12 °C in April!)
  const airOnlyCold = computeCellRisk({
    elevationM: 400,
    referenceDateIso: "2027-04-15",
    forecastAvailable: true,
    hourlyNext24h: [{ tempC: -12, precipMm: 0, snowCm: 0, gustKmh: 10, weatherCode: 0 }],
    dailyMeanTempsC: [-5],
    officialStatus: "CLEAR",
  });
  assert.equal(airOnlyCold.hazards.groundFrost, null);
  assert.equal(airOnlyCold.score, 1);
  assert.equal(airOnlyCold.band, RISK_BAND.GREEN);
  assert.equal(airOnlyCold.riskLabel, RISK_LABEL_NON_OFFICIAL);
});

test("Risk is NEVER lower than active official MeteoAlarm warning", () => {
  assert.equal(officialFloorFromSeverity("Moderate"), 4);
  assert.equal(officialFloorFromSeverity("Severe"), 7);
  assert.equal(officialFloorFromSeverity("Extreme"), 9);

  const calmBase = {
    elevationM: 500,
    referenceDateIso: "2027-05-01",
    forecastAvailable: true,
    hourlyNext24h: [{ tempC: 12, soilTempC: 11, precipMm: 0, snowCm: 0, gustKmh: 15, weatherCode: 0 }],
    dailyMeanTempsC: [12],
    officialStatus: "ACTIVE",
  };
  const y = computeCellRisk({ ...calmBase, officialAlerts: [{ severity: "Moderate", identifier: "ch.mod.1" }] });
  assert.equal(y.score, 4);
  assert.equal(y.band, RISK_BAND.YELLOW);
  assert.equal(y.raisedByOfficial, true);

  const o = computeCellRisk({ ...calmBase, officialAlerts: [{ severity: "Severe", identifier: "ch.sev.1" }] });
  assert.equal(o.score, 7);
  assert.equal(o.band, RISK_BAND.RED);

  const r = computeCellRisk({ ...calmBase, officialAlerts: [{ severity: "Extreme", identifier: "ch.ext.1" }] });
  assert.equal(r.score, 9);
  assert.equal(r.band, RISK_BAND.RED);
});

// =============================================================================
// 3. DOPPELMELDUNGEN & TEST MODE (testMode defaults true)
// =============================================================================
test("Notifications prevent duplicates, push only on escalation/new/Entwarnung, GREEN app-only", () => {
  const now = 1798830000;
  const d0 = decideNotificationAction({
    cellId: "cw_chli_r09_c10",
    previousState: null,
    riskResult: { dataAvailable: true, dataComplete: true, score: 2, band: RISK_BAND.GREEN, dominantHazard: "wind", officialStatus: "CLEAR" },
    nowEpochSec: now,
  });
  assert.equal(d0.shouldSend, false);
  assert.equal(d0.action, "SUPPRESS_GREEN_APP_ONLY");

  const d1 = decideNotificationAction({
    cellId: "cw_chli_r09_c10",
    previousState: d0.nextState,
    riskResult: { dataAvailable: true, dataComplete: true, score: 5, band: RISK_BAND.YELLOW, dominantHazard: "wind", officialStatus: "ACTIVE", maxOfficialSeverity: "Moderate" },
    officialIds: ["ch.1"],
    nowEpochSec: now + 300,
  });
  assert.equal(d1.shouldSend, true);
  assert.equal(d1.action, "SEND_ESCALATION");

  const d2 = decideNotificationAction({
    cellId: "cw_chli_r09_c10",
    previousState: d1.nextState,
    riskResult: { dataAvailable: true, dataComplete: true, score: 5, band: RISK_BAND.YELLOW, dominantHazard: "wind", officialStatus: "ACTIVE", maxOfficialSeverity: "Moderate" },
    officialIds: ["ch.1"],
    nowEpochSec: now + 600,
  });
  assert.equal(d2.shouldSend, false);
  assert.equal(d2.action, "SUPPRESS_DUPLICATE");

  const d3 = decideNotificationAction({
    cellId: "cw_chli_r09_c10",
    previousState: d2.nextState,
    riskResult: { dataAvailable: true, dataComplete: true, score: 8, band: RISK_BAND.RED, dominantHazard: "wind", officialStatus: "ACTIVE", maxOfficialSeverity: "Severe" },
    officialIds: ["ch.1"],
    nowEpochSec: now + 900,
  });
  assert.equal(d3.shouldSend, true);
  assert.equal(d3.action, "SEND_ESCALATION");

  const d4 = decideNotificationAction({
    cellId: "cw_chli_r09_c10",
    previousState: d3.nextState,
    riskResult: { dataAvailable: true, dataComplete: true, score: 2, band: RISK_BAND.GREEN, dominantHazard: "none", officialStatus: "CLEAR" },
    officialIds: [],
    nowEpochSec: now + 1200,
  });
  assert.equal(d4.shouldSend, true);
  assert.equal(d4.action, "SEND_CLEAR");

  const d5 = decideNotificationAction({
    cellId: "cw_chli_r09_c10",
    previousState: d4.nextState,
    riskResult: { dataAvailable: true, dataComplete: true, score: 2, band: RISK_BAND.GREEN, dominantHazard: "none", officialStatus: "CLEAR" },
    officialIds: [],
    nowEpochSec: now + 1500,
  });
  assert.equal(d5.shouldSend, false);
});

test("Test mode stays TRUE by default and routes ONLY to admin device token", () => {
  const defaultMode = resolvePushTarget({ topic: "cw_chli_r09_c10", testDeviceToken: "abc-token" });
  assert.equal(defaultMode.mode, "TEST_DEVICE");
  assert.equal(defaultMode.token, "abc-token");
  assert.equal(defaultMode.topic, undefined);

  const noToken = resolvePushTarget({ topic: "cw_chli_r09_c10", testMode: true, testDeviceToken: "" });
  assert.equal(noToken.canSend, false);

  const prod = resolvePushTarget({ topic: "cw_chli_r09_c10", testMode: false, testDeviceToken: "abc-token" });
  assert.equal(prod.mode, "TOPIC");
  assert.equal(prod.topic, "cw_chli_r09_c10");
});

// =============================================================================
// 4. DATENAUSFALL & 15-MIN WATCHDOG
// =============================================================================
test("Data outage NEVER sends Entwarnung and preserves active state", () => {
  const prevRed = {
    lastNotifiedBand: RISK_BAND.RED,
    lastNotifiedScore: 8,
    lastOfficialIds: ["ch.sev.1"],
    lastNotifiedEventKey: "cw_chli_r09_c10:RED:wind:ch.sev.1",
  };
  const outage = decideNotificationAction({
    cellId: "cw_chli_r09_c10",
    previousState: prevRed,
    riskResult: { dataAvailable: false, dataComplete: false, score: null, band: null },
    nowEpochSec: 1798830900,
  });
  assert.equal(outage.shouldSend, false);
  assert.equal(outage.action, "SUPPRESS_DATA_OUTAGE");
  assert.equal(outage.nextState.lastNotifiedBand, RISK_BAND.RED);

  const partialClear = decideNotificationAction({
    cellId: "cw_chli_r09_c10",
    previousState: prevRed,
    riskResult: { dataAvailable: true, dataComplete: false, score: 2, band: RISK_BAND.GREEN, officialStatus: "NO_DATA" },
    nowEpochSec: 1798830900,
  });
  assert.equal(partialClear.shouldSend, false);
  assert.equal(partialClear.action, "SUPPRESS_INCOMPLETE_CLEAR");
  assert.equal(partialClear.nextState.lastNotifiedBand, RISK_BAND.RED);

  const staleFeed = parseMeteoAlarmAtom(
    `<?xml version="1.0"?><feed><updated>2027-01-01T10:00:00Z</updated></feed>`
  );
  const evalStale = evaluateFeedForCell(staleFeed, 47.4582, 8.5555, Math.floor(Date.parse("2027-01-01T12:30:00Z") / 1000));
  assert.equal(evalStale.status, "NO_DATA");
});

test("Watchdog alarms after 15 minutes without successful run with 30m cooldown", () => {
  const now = 1798831000;
  assert.equal(evaluateWatchdog({ lastSuccessEpochSec: now - 600, nowEpochSec: now }).shouldAlarm, false);
  assert.equal(evaluateWatchdog({ lastSuccessEpochSec: now - 960, nowEpochSec: now }).shouldAlarm, true);
  assert.equal(
    evaluateWatchdog({ lastSuccessEpochSec: now - 960, lastAlarmEpochSec: now - 300, nowEpochSec: now }).shouldAlarm,
    false
  );
  assert.equal(
    evaluateWatchdog({ lastSuccessEpochSec: now - 2800, lastAlarmEpochSec: now - 1900, nowEpochSec: now }).shouldAlarm,
    true
  );
});
