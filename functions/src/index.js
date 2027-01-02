/**
 * CYBER WEATHER — Firebase Cloud Functions (Gen 2, europe-west6 Zürich)
 *
 * Schedules:
 *   1. checkOfficialWarnings5m  — every 5 minutes  (MeteoAlarm CH/LI Atom -> official warnings + floor + FCM)
 *   2. updateForecastRisk30m    — every 30 minutes (Open-Meteo batched ~20 km CH/LI grid -> Risk 1–10 + FCM)
 *   3. hourlyCollector          — every hour       (20 global airports Open-Meteo + METAR -> Trefferquote archive)
 *   4. dailyPreviousRunsWeights — daily 01:30 UTC  (Open-Meteo Previous Runs -> weights & bias)
 *   5. heartbeatWatchdog5m      — every 5 minutes  (Dead-man-switch alarm if > 15 min without successful run)
 *
 * Security invariants:
 *   - ZERO hardcoded secrets: TEST_DEVICE_FCM_TOKEN & ALERT_WEBHOOK_URL live in Firebase Secret Manager.
 *   - Android app is STRICTLY read-only in Firestore; only Admin SDK writes here.
 *   - Server NEVER stores user locations (clients subscribe to anonymous FCM cell topics cw_chli_rXX_cYY).
 *   - Test mode defaults to TRUE until explicitly disabled in system_config_server/alerts.
 */

import { initializeApp } from "firebase-admin/app";
import { getFirestore, FieldValue } from "firebase-admin/firestore";
import { getMessaging } from "firebase-admin/messaging";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { defineSecret } from "firebase-functions/params";
import { logger } from "firebase-functions";

import { buildChLiGridCells } from "./grid.js";
import { fetchLiveMeteoAlarmFeed, evaluateFeedForCell, METEOALARM_SOURCE_LABEL } from "./meteoalarm.js";
import { computeCellRisk, detectWidespreadFreezingRainCells, RISK_LABEL_NON_OFFICIAL } from "./risk.js";
import { decideNotificationAction, resolvePushTarget, evaluateWatchdog } from "./notifications.js";
import { runHourlyCollection, runDailyPreviousRunsWeights } from "./collector.js";
import {
  runMultiSourceIngest,
  runHourlyVerificationJob,
  runDailyLearningAndHealingJob,
  runCompactionJob,
} from "./adaptive_jobs.js";

const REGION = "europe-west6"; // Zürich
const DATABASE_ID = "ai-studio-android-cyberwea-39b6b8cf-3660-4696-965b-752a831d41c0";

const TEST_DEVICE_FCM_TOKEN = defineSecret("TEST_DEVICE_FCM_TOKEN");
const ALERT_WEBHOOK_URL = defineSecret("ALERT_WEBHOOK_URL");
const WEATHER_CONTACT_EMAIL = defineSecret("WEATHER_CONTACT_EMAIL");
const OPEN_METEO_API_KEY = defineSecret("OPEN_METEO_API_KEY");

const app = initializeApp();
const db = getFirestore(app, DATABASE_ID);
const messaging = getMessaging(app);

const CH_LI_CELLS = buildChLiGridCells();

async function loadAlertConfig() {
  const snap = await db.collection("system_config_server").doc("alerts").get();
  if (!snap.exists) {
    // Safe default: test mode ON until user explicitly unlocks production!
    return { testMode: true };
  }
  const d = snap.data() || {};
  return { testMode: d.testMode !== false };
}

async function sendFcmIfAllowed({ cellId, topic, decision, config, testDeviceToken }) {
  if (!decision.shouldSend) return { sent: false, mode: "SKIPPED" };
  const target = resolvePushTarget({ topic, testMode: config.testMode, testDeviceToken });
  if (!target.canSend) {
    logger.warn("Push suppressed (no valid target)", { cellId, mode: target.mode, reason: target.reason });
    return { sent: false, mode: target.mode };
  }
  const message = {
    notification: {
      title: decision.title,
      body: decision.body,
    },
    data: {
      cellId,
      action: decision.action,
      eventKey: decision.eventKey || "",
      isOfficial: "false",
      label: RISK_LABEL_NON_OFFICIAL,
    },
    android: {
      priority: decision.action === "SEND_CLEAR" ? "normal" : "high",
      notification: {
        channelId: "cyber_weather_alerts",
      },
    },
    ...(target.mode === "TOPIC" ? { topic: target.topic } : { token: target.token }),
  };
  await messaging.send(message);
  return { sent: true, mode: target.mode };
}

async function recordHeartbeat(docId, ok, detail = "") {
  const nowSec = Math.floor(Date.now() / 1000);
  const payload = {
    lastAttemptEpochSec: nowSec,
    lastStatus: ok ? "OK" : "ERROR",
    lastDetail: String(detail || "").slice(0, 300),
    updatedAt: FieldValue.serverTimestamp(),
  };
  if (ok) payload.lastSuccessEpochSec = nowSec;
  await db.collection("system_heartbeats_server").doc(docId).set(payload, { merge: true });
}

async function fetchOpenMeteoRiskBatch(batchCells) {
  const lats = batchCells.map((c) => c.lat.toFixed(4)).join(",");
  const lons = batchCells.map((c) => c.lon.toFixed(4)).join(",");
  // 6 compact variables (weight factor = 1 <= 10 vars!), 3 days (3-day heat streak), 1 model = free-tier friendly!
  // soil_temperature_0cm serves as proxy for 5 cm ground frost (flagged in customSupplementsUsed).
  const url =
    `https://api.open-meteo.com/v1/forecast` +
    `?latitude=${lats}&longitude=${lons}` +
    `&hourly=temperature_2m,precipitation,snowfall,wind_gusts_10m,weather_code,soil_temperature_0cm` +
    `&models=icon_seamless&wind_speed_unit=kmh&forecast_days=3&timezone=UTC`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25000);
  try {
    const resp = await fetch(url, {
      headers: { "User-Agent": "CyberWeatherFunctions/1.0", Accept: "application/json" },
      signal: controller.signal,
    });
    if (!resp.ok) throw new Error(`Open-Meteo HTTP ${resp.status}`);
    const json = await resp.json();
    const list = Array.isArray(json) ? json : [json];
    return list;
  } finally {
    clearTimeout(timer);
  }
}

function extractCellForecastInput(item) {
  const h = item?.hourly;
  if (!h || !Array.isArray(h.time)) return { available: false, hourlyNext24h: [], dailyMeanTempsC: [] };
  const hourlyNext24h = [];
  const dayBuckets = new Map();

  for (let i = 0; i < h.time.length; i++) {
    const tempC = h.temperature_2m?.[i];
    const precipMm = h.precipitation?.[i] ?? 0;
    const snowCm = h.snowfall?.[i] ?? 0; // Open-Meteo snowfall unit is already cm!
    const gustKmh = h.wind_gusts_10m?.[i];
    const weatherCode = h.weather_code?.[i] ?? 0;
    const soilTempC = h.soil_temperature_0cm?.[i];
    if (i < 24) {
      hourlyNext24h.push({ tempC, precipMm, snowCm, gustKmh, weatherCode, soilTempC });
    }
    const dayKey = String(h.time[i]).slice(0, 10);
    if (Number.isFinite(tempC)) {
      const arr = dayBuckets.get(dayKey) || [];
      arr.push(tempC);
      dayBuckets.set(dayKey, arr);
    }
  }
  const dailyMeanTempsC = Array.from(dayBuckets.values())
    .slice(0, 3)
    .map((arr) => arr.reduce((a, b) => a + b, 0) / arr.length);

  return {
    available: hourlyNext24h.length > 0,
    hourlyNext24h,
    dailyMeanTempsC,
    referenceDateIso: String(h.time[0] || "").slice(0, 10),
    elevationM: Number.isFinite(item?.elevation) ? Number(item.elevation) : 500,
  };
}

// =============================================================================
// 1. OFFICIAL WARNINGS (every 5 minutes — MeteoAlarm CH/LI)
// =============================================================================
export const checkOfficialWarnings5m = onSchedule(
  {
    region: REGION,
    schedule: "every 5 minutes",
    timeZone: "Europe/Zurich",
    memory: "512MiB",
    timeoutSeconds: 120,
    secrets: [TEST_DEVICE_FCM_TOKEN],
  },
  async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    try {
      const feed = await fetchLiveMeteoAlarmFeed();
      if (!feed.feedUpdatedEpochSec) {
        throw new Error("MeteoAlarm-Feed ohne gültigen updated-Zeitstempel.");
      }

      const config = await loadAlertConfig();
      const token = TEST_DEVICE_FCM_TOKEN.value() || "";
      let activeCells = 0;
      let pushesSent = 0;

      for (const cell of CH_LI_CELLS) {
        const official = evaluateFeedForCell(feed, cell.lat, cell.lon, nowSec);
        if (official.status === "ACTIVE") activeCells++;

        const docRef = db.collection("risk_cells_server").doc(cell.cellId);
        let decision = null;

        await db.runTransaction(async (tx) => {
          const snap = await tx.get(docRef);
          const prev = snap.exists ? snap.data() : null;

          // Combine latest cached 30m forecast score with fresh 5m official warning floor
          const cachedForecastAvailable =
            prev?.forecastUpdatedEpochSec != null && nowSec - prev.forecastUpdatedEpochSec <= 90 * 60;

          const risk = computeCellRisk({
            elevationM: prev?.elevationM ?? 500,
            isSouthAlps: cell.isSouthAlps,
            isVerbanoMaggia: cell.isVerbanoMaggia,
            isWestChExclFr: cell.isWestChExclFr,
            forecastAvailable: false, // use cached rawModelScore below when fresh
            officialStatus: official.status,
            officialAlerts: official.alerts,
          });

          // Preserve fresh 30m model score if available
          let mergedRisk = risk;
          if (cachedForecastAvailable && Number.isFinite(prev?.rawModelScore)) {
            const officialFloor = official.status === "ACTIVE" ? risk.officialFloor : 1;
            const finalScore = Math.min(10, Math.max(prev.rawModelScore, officialFloor));
            mergedRisk = {
              ...risk,
              dataAvailable: official.status !== "NO_DATA",
              dataComplete: official.status !== "NO_DATA",
              score: official.status === "NO_DATA" ? null : finalScore,
              band: official.status === "NO_DATA" ? null : finalScore >= 7 ? "RED" : finalScore >= 4 ? "YELLOW" : "GREEN",
              rawModelScore: prev.rawModelScore,
              officialFloor,
              dominantHazard: officialFloor > prev.rawModelScore ? "official_warning" : prev.dominantHazard,
              raisedByOfficial: officialFloor > prev.rawModelScore,
              hazards: prev.hazards || risk.hazards,
            };
          }

          decision = decideNotificationAction({
            cellId: cell.cellId,
            previousState: prev,
            riskResult: mergedRisk,
            officialIds: official.alerts.map((a) => a.identifier).filter(Boolean),
            nowEpochSec: nowSec,
          });

          tx.set(
            docRef,
            {
              cellId: cell.cellId,
              topic: cell.topic,
              lat: cell.lat,
              lon: cell.lon,
              officialStatus: official.status,
              officialSource: METEOALARM_SOURCE_LABEL,
              officialAlerts: official.alerts.slice(0, 6),
              officialUpdatedEpochSec: feed.feedUpdatedEpochSec,
              riskIsOfficial: false,
              riskLabel: RISK_LABEL_NON_OFFICIAL,
              ...(mergedRisk.score != null ? { score: mergedRisk.score, band: mergedRisk.band } : {}),
              dominantHazard: mergedRisk.dominantHazard,
              ...decision.nextState,
              updatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true }
          );
        });

        if (decision?.shouldSend) {
          const pushRes = await sendFcmIfAllowed({
            cellId: cell.cellId,
            topic: cell.topic,
            decision,
            config,
            testDeviceToken: token,
          });
          if (pushRes.sent) pushesSent++;
        }
      }

      await recordHeartbeat("warnings_5m", true, `${CH_LI_CELLS.length} Felder, ${activeCells} mit Warnung, ${pushesSent} Push.`);
    } catch (err) {
      logger.error("checkOfficialWarnings5m failed", err);
      await recordHeartbeat("warnings_5m", false, err.message);
      throw err;
    }
  }
);

// =============================================================================
// 2. FORECAST RISK GRID (every 30 minutes — ~20 km CH/LI batched Open-Meteo)
// =============================================================================
export const updateForecastRisk30m = onSchedule(
  {
    region: REGION,
    schedule: "every 30 minutes",
    timeZone: "Europe/Zurich",
    memory: "512MiB",
    timeoutSeconds: 180,
    secrets: [TEST_DEVICE_FCM_TOKEN],
  },
  async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    try {
      const config = await loadAlertConfig();
      const token = TEST_DEVICE_FCM_TOKEN.value() || "";
      const batchSize = 25;
      let updatedCells = 0;
      let pushesSent = 0;

      // Fetch all batches first so widespread freezing rain can be checked across neighbouring 20 km cells.
      const cellEntries = [];
      for (let i = 0; i < CH_LI_CELLS.length; i += batchSize) {
        const batch = CH_LI_CELLS.slice(i, i + batchSize);
        const results = await fetchOpenMeteoRiskBatch(batch);
        for (let j = 0; j < batch.length; j++) {
          const fc = extractCellForecastInput(results[j]);
          cellEntries.push({ cell: batch[j], fc, hourlyNext24h: fc.hourlyNext24h });
        }
      }

      const widespreadFreezingIds = detectWidespreadFreezingRainCells(cellEntries);

      for (const { cell, fc } of cellEntries) {
        const docRef = db.collection("risk_cells_server").doc(cell.cellId);
        let decision = null;

        await db.runTransaction(async (tx) => {
          const snap = await tx.get(docRef);
          const prev = snap.exists ? snap.data() : null;
          const officialFresh =
            prev?.officialUpdatedEpochSec != null && nowSec - prev.officialUpdatedEpochSec <= 60 * 60;
          const officialStatus = officialFresh ? prev.officialStatus || "NO_DATA" : "NO_DATA";
          const officialAlerts = officialFresh && Array.isArray(prev?.officialAlerts) ? prev.officialAlerts : [];

          const risk = computeCellRisk({
            elevationM: fc.elevationM,
            isSouthAlps: cell.isSouthAlps,
            isVerbanoMaggia: cell.isVerbanoMaggia,
            isWestChExclFr: cell.isWestChExclFr,
            isWidespreadFreezingRain: widespreadFreezingIds.has(cell.cellId),
            referenceDateIso: fc.referenceDateIso,
            forecastAvailable: fc.available,
            hourlyNext24h: fc.hourlyNext24h,
            dailyMeanTempsC: fc.dailyMeanTempsC,
            officialStatus,
            officialAlerts,
          });

          decision = decideNotificationAction({
            cellId: cell.cellId,
            previousState: prev,
            riskResult: risk,
            officialIds: officialAlerts.map((a) => a.identifier).filter(Boolean),
            nowEpochSec: nowSec,
          });

          tx.set(
            docRef,
            {
              cellId: cell.cellId,
              topic: cell.topic,
              lat: cell.lat,
              lon: cell.lon,
              elevationM: fc.elevationM,
              isSouthAlps: cell.isSouthAlps,
              isVerbanoMaggia: cell.isVerbanoMaggia,
              isWestChExclFr: cell.isWestChExclFr,
              riskIsOfficial: false,
              riskLabel: RISK_LABEL_NON_OFFICIAL,
              thresholdsVersion: risk.thresholdsVersion,
              customSupplementsUsed: risk.customSupplementsUsed,
              dataAvailable: risk.dataAvailable,
              dataComplete: risk.dataComplete,
              ...(risk.score != null ? { score: risk.score, band: risk.band } : {}),
              ...(risk.rawModelScore != null ? { rawModelScore: risk.rawModelScore } : {}),
              ...(risk.officialFloor != null ? { officialFloor: risk.officialFloor } : {}),
              dominantHazard: risk.dominantHazard,
              hazards: risk.hazards,
              forecastUpdatedEpochSec: fc.available ? nowSec : prev?.forecastUpdatedEpochSec || 0,
              ...decision.nextState,
              updatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true }
          );
        });

        updatedCells++;
        if (decision?.shouldSend) {
          const pushRes = await sendFcmIfAllowed({
            cellId: cell.cellId,
            topic: cell.topic,
            decision,
            config,
            testDeviceToken: token,
          });
          if (pushRes.sent) pushesSent++;
        }
      }

      await recordHeartbeat("forecast_risk_30m", true, `${updatedCells} Felder aktualisiert, ${pushesSent} Push.`);
    } catch (err) {
      logger.error("updateForecastRisk30m failed", err);
      await recordHeartbeat("forecast_risk_30m", false, err.message);
      throw err;
    }
  }
);

// =============================================================================
// 3. HOURLY 20-STATION COLLECTOR (for Trefferquote)
// =============================================================================
export const hourlyCollector = onSchedule(
  {
    region: REGION,
    schedule: "0 * * * *",
    timeZone: "UTC",
    memory: "512MiB",
    timeoutSeconds: 300,
  },
  async () => {
    try {
      const summary = await runHourlyCollection(db);
      await recordHeartbeat("hourly_collector", summary.status !== "ERROR", `${summary.status} (+${summary.forecastsSaved} FC, +${summary.observationsSaved} METAR)`);
    } catch (err) {
      logger.error("hourlyCollector failed", err);
      await recordHeartbeat("hourly_collector", false, err.message);
      throw err;
    }
  }
);

// =============================================================================
// 4. DAILY PREVIOUS RUNS WEIGHTS (quota-friendly 1x/day)
// =============================================================================
export const dailyPreviousRunsWeights = onSchedule(
  {
    region: REGION,
    schedule: "30 1 * * *",
    timeZone: "UTC",
    memory: "512MiB",
    timeoutSeconds: 300,
  },
  async () => {
    const res = await runDailyPreviousRunsWeights(db);
    await recordHeartbeat("daily_weights", res.errorCount === 0, `${res.updated} Gewichte, ${res.errorCount} Fehler`);
  }
);

// =============================================================================
// 5. DEAD-MAN-SWITCH WATCHDOG (alarm if > 15 min without a successful run)
// =============================================================================
export const heartbeatWatchdog5m = onSchedule(
  {
    region: REGION,
    schedule: "every 5 minutes",
    timeZone: "Europe/Zurich",
    memory: "256MiB",
    timeoutSeconds: 60,
    secrets: [TEST_DEVICE_FCM_TOKEN, ALERT_WEBHOOK_URL],
  },
  async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const hbSnap = await db.collection("system_heartbeats_server").doc("warnings_5m").get();
    const alarmSnap = await db.collection("system_alerts_server").doc("watchdog_last").get();

    const lastSuccess = hbSnap.exists ? hbSnap.data()?.lastSuccessEpochSec ?? 0 : 0;
    const lastAlarm = alarmSnap.exists ? alarmSnap.data()?.lastAlarmEpochSec ?? 0 : 0;

    const result = evaluateWatchdog({
      lastSuccessEpochSec: lastSuccess,
      lastAlarmEpochSec: lastAlarm,
      nowEpochSec: nowSec,
      maxSilenceSec: 15 * 60,
      cooldownSec: 30 * 60,
    });

    if (!result.shouldAlarm) return;

    logger.error("WATCHDOG ALARM", result);
    await db.collection("system_alerts_server").doc("watchdog_last").set({
      lastAlarmEpochSec: nowSec,
      reason: result.reason,
      silenceMinutes: result.silenceMinutes,
      updatedAt: FieldValue.serverTimestamp(),
    });

    const token = TEST_DEVICE_FCM_TOKEN.value() || "";
    if (token) {
      try {
        await messaging.send({
          token,
          notification: {
            title: "CYBER WEATHER BACKEND-ALARM",
            body: result.reason,
          },
          data: { type: "WATCHDOG_ALARM" },
          android: { priority: "high" },
        });
      } catch (err) {
        logger.error("Failed to send watchdog FCM alarm", err);
      }
    }

    const webhook = ALERT_WEBHOOK_URL.value() || "";
    if (webhook.startsWith("https://")) {
      try {
        await fetch(webhook, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            text: `CYBER WEATHER BACKEND-ALARM: ${result.reason}`,
            timestamp: new Date(nowSec * 1000).toISOString(),
          }),
        });
      } catch (err) {
        logger.error("Failed to send watchdog webhook", err);
      }
    }
  }
);

// =============================================================================
// 6. MULTI-SOURCE ADAPTIVE INGEST (hourly — Open-Meteo, MET Norway, Bright Sky, NWS)
// =============================================================================
export const multiSourceIngestHourly = onSchedule(
  {
    region: REGION,
    schedule: "15 * * * *",
    timeZone: "UTC",
    memory: "512MiB",
    timeoutSeconds: 300,
    secrets: [WEATHER_CONTACT_EMAIL, OPEN_METEO_API_KEY],
  },
  async () => {
    try {
      const res = await runMultiSourceIngest(db, {
        contactEmail: WEATHER_CONTACT_EMAIL.value() || "",
        openMeteoApiKey: OPEN_METEO_API_KEY.value() || "",
      });
      logger.info("multiSourceIngestHourly completed", res);
    } catch (err) {
      logger.error("multiSourceIngestHourly failed", err);
      await recordHeartbeat("multi_source_ingest", false, err.message);
      throw err;
    }
  }
);

// =============================================================================
// 7. HOURLY VERIFICATION (expired target times vs nearest real weather station)
// =============================================================================
export const hourlyVerificationJob = onSchedule(
  {
    region: REGION,
    schedule: "45 * * * *",
    timeZone: "UTC",
    memory: "512MiB",
    timeoutSeconds: 300,
  },
  async () => {
    try {
      const res = await runHourlyVerificationJob(db);
      logger.info("hourlyVerificationJob completed", res);
    } catch (err) {
      logger.error("hourlyVerificationJob failed", err);
      await recordHeartbeat("hourly_verification", false, err.message);
      throw err;
    }
  }
);

// =============================================================================
// 8. DAILY SELF-LEARNING, ROLLBACK, DIAGNOSIS, BACKTEST & SHADOW MODE (02:00 UTC)
// =============================================================================
export const dailyLearningJob = onSchedule(
  {
    region: REGION,
    schedule: "0 2 * * *",
    timeZone: "UTC",
    memory: "512MiB",
    timeoutSeconds: 300,
  },
  async () => {
    try {
      const res = await runDailyLearningAndHealingJob(db);
      logger.info("dailyLearningJob completed", res);
    } catch (err) {
      logger.error("dailyLearningJob failed", err);
      await recordHeartbeat("daily_learning", false, err.message);
      throw err;
    }
  }
);

// =============================================================================
// 9. DAILY 90-DAY RAW ERROR COMPACTION (cost control)
// =============================================================================
export const compactOldDataDaily = onSchedule(
  {
    region: REGION,
    schedule: "15 3 * * *",
    timeZone: "UTC",
    memory: "512MiB",
    timeoutSeconds: 300,
  },
  async () => {
    try {
      const res = await runCompactionJob(db);
      logger.info("compactOldDataDaily completed", res);
    } catch (err) {
      logger.error("compactOldDataDaily failed", err);
      await recordHeartbeat("data_compaction", false, err.message);
      throw err;
    }
  }
);

