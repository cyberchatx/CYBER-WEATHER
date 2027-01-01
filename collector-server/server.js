import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { initializeApp, applicationDefault } from "firebase-admin/app";
import { getFirestore, FieldValue } from "firebase-admin/firestore";
import { STATIONS_20, WEATHER_MODELS, LEAD_TARGETS } from "./stations.js";
import { evaluateBucket, estimateMixValue, detectGaps } from "./scoring.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const PORT = Number(process.env.PORT || 8080);
const PROJECT_ID = process.env.FIRESTORE_PROJECT_ID || "gen-lang-client-0123654135";
const DATABASE_ID =
  process.env.FIRESTORE_DATABASE_ID || "ai-studio-android-cyberwea-39b6b8cf-3660-4696-965b-752a831d41c0";
const COLLECT_SECRET = process.env.COLLECT_SECRET || "";
const GAP_THRESHOLD_MINUTES = Number(process.env.GAP_THRESHOLD_MINUTES || 90);
const USER_AGENT = "CyberWeatherCollector/1.0 (https://cyberweather.invalid)";

// Connect Admin SDK to the EXACT same named Firestore database as the Android app
const firebaseApp = initializeApp({
  credential: applicationDefault(),
  projectId: PROJECT_ID,
});
const db = getFirestore(firebaseApp, DATABASE_ID);

const app = express();
app.use(express.json({ limit: "64kb" }));

// Basic security headers
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  next();
});

app.use(express.static(path.join(__dirname, "public")));

// --- Security helper: constant-time Bearer token check ---
function isAuthorizedCollectorRequest(req) {
  if (!COLLECT_SECRET) return { ok: false, status: 503, error: "COLLECT_SECRET ist nicht konfiguriert." };
  const authHeader = req.get("Authorization") || "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  if (!token) return { ok: false, status: 401, error: "Fehlender Bearer-Token." };
  const a = Buffer.from(token, "utf8");
  const b = Buffer.from(COLLECT_SECRET, "utf8");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, status: 403, error: "Ungültiger Bearer-Token." };
  }
  return { ok: true };
}

function sanitizeId(raw) {
  return String(raw).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 120);
}

function parseOpenMeteoUtcEpoch(iso) {
  if (!iso || typeof iso !== "string") return null;
  const normalized = iso.length === 16 ? `${iso}:00Z` : iso;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

async function fetchJson(url, accept = "application/json") {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const resp = await fetch(url, {
      headers: { "User-Agent": USER_AGENT, Accept: accept },
      signal: controller.signal,
    });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status} von ${new URL(url).host}`);
    }
    return await resp.json();
  } finally {
    clearTimeout(timer);
  }
}

async function createImmutable(collectionName, docId, payload) {
  try {
    await db.collection(collectionName).doc(sanitizeId(docId)).create({
      ...payload,
      createdAt: FieldValue.serverTimestamp(),
    });
    return "SAVED";
  } catch (err) {
    // Firestore gRPC code 6 = ALREADY_EXISTS -> duplicate cleanly ignored
    if (err && (err.code === 6 || String(err.message || "").includes("ALREADY_EXISTS"))) {
      return "DUP";
    }
    throw err;
  }
}

async function fetchMetarsBatch(stations) {
  const ids = stations.map((s) => s.icao).join(",");
  const url = `https://aviationweather.gov/api/data/metar?ids=${encodeURIComponent(ids)}&format=json&hours=2`;
  const data = await fetchJson(url);
  const byIcao = new Map();
  if (!Array.isArray(data)) return byIcao;

  for (const row of data) {
    const icao = String(row.icaoId || "").toUpperCase();
    const obsEpochSec = Number(row.obsTime || 0);
    if (icao.length < 4 || !Number.isFinite(obsEpochSec) || obsEpochSec <= 0) continue;
    const prev = byIcao.get(icao);
    if (prev && prev.obsEpochSec >= obsEpochSec) continue;

    const wxString = String(row.wxString || "").trim().slice(0, 64);
    const wspdKt = row.wspd == null ? null : Number(row.wspd);
    const windKmh = Number.isFinite(wspdKt) ? Math.round(wspdKt * 1.852 * 10) / 10 : null;
    const tempC = row.temp == null ? null : Number(row.temp);
    const windDirDeg = row.wdir == null ? null : Number(row.wdir);
    const hasPrecip = row.precip != null && Number(row.precip) > 0;
    const rainCode = /RA|DZ|TS|SH|SN/.test(wxString);

    byIcao.set(icao, {
      stationId: icao,
      obsEpochSec,
      tempC: Number.isFinite(tempC) ? tempC : null,
      windKmh,
      windDirDeg: Number.isFinite(windDirDeg) && windDirDeg >= 0 && windDirDeg <= 360 ? Math.round(windDirDeg) : null,
      rainObserved: hasPrecip || rainCode,
      wxString,
      rawOb: String(row.rawOb || `METAR ${icao}`).slice(0, 512),
    });
  }
  return byIcao;
}

async function fetchForecastForStation(station, runEpochSec) {
  const models = WEATHER_MODELS.filter((m) => !m.regionalOnly || station.isEurope);
  const modelsParam = models.map((m) => m.apiId).join(",");
  const url =
    `https://api.open-meteo.com/v1/forecast` +
    `?latitude=${station.lat}&longitude=${station.lon}` +
    `&hourly=temperature_2m,wind_speed_10m,precipitation,precipitation_probability` +
    `&models=${modelsParam}&wind_speed_unit=kmh&timezone=UTC&forecast_days=4`;

  const json = await fetchJson(url);
  const hourly = json.hourly;
  if (!hourly || !Array.isArray(hourly.time)) {
    throw new Error(`Open-Meteo ohne Zeitachse für ${station.icao}`);
  }

  const byModel = [];
  for (const model of models) {
    const sfx = `_${model.apiId}`;
    const temps = hourly[`temperature_2m${sfx}`];
    const winds = hourly[`wind_speed_10m${sfx}`];
    const precips = hourly[`precipitation${sfx}`];
    const probs = hourly[`precipitation_probability${sfx}`];
    if (!temps && !winds && !precips) continue;

    const points = [];
    for (let i = 0; i < hourly.time.length; i++) {
      const validEpochSec = parseOpenMeteoUtcEpoch(hourly.time[i]);
      if (validEpochSec == null) continue;
      const leadHours = Math.round((validEpochSec - runEpochSec) / 3600);
      if (!LEAD_TARGETS.includes(leadHours)) continue;
      const tempC = temps && temps[i] != null && Number.isFinite(Number(temps[i])) ? Number(temps[i]) : null;
      const windKmh = winds && winds[i] != null && Number.isFinite(Number(winds[i])) ? Number(winds[i]) : null;
      const precipMm = precips && precips[i] != null && Number.isFinite(Number(precips[i])) ? Number(precips[i]) : null;
      const precipProbPct = probs && probs[i] != null && Number.isFinite(Number(probs[i])) ? Number(probs[i]) : null;
      if (tempC == null && windKmh == null && precipMm == null) continue;
      points.push({ validEpochSec, leadHours, tempC, windKmh, precipMm, precipProbPct });
    }
    if (points.length) {
      byModel.push({ model: model.apiId, points });
    }
  }
  return byModel;
}

async function fetchPreviousRunsEvaluations(station) {
  const models = WEATHER_MODELS.filter((m) => !m.regionalOnly || station.isEurope);
  const modelsParam = models.map((m) => m.apiId).join(",");
  const vars = [
    "temperature_2m", "temperature_2m_previous_day1", "temperature_2m_previous_day2", "temperature_2m_previous_day3",
    "wind_speed_10m", "wind_speed_10m_previous_day1", "wind_speed_10m_previous_day2", "wind_speed_10m_previous_day3",
    "precipitation", "precipitation_previous_day1", "precipitation_previous_day2", "precipitation_previous_day3",
  ].join(",");

  const url =
    `https://previous-runs-api.open-meteo.com/v1/forecast` +
    `?latitude=${station.lat}&longitude=${station.lon}` +
    `&hourly=${vars}&models=${modelsParam}&past_days=14&forecast_days=1&wind_speed_unit=kmh&timezone=UTC`;

  const json = await fetchJson(url);
  const hourly = json.hourly;
  if (!hourly || !Array.isArray(hourly.time)) {
    throw new Error(`Previous Runs API ohne Zeitachse für ${station.icao}`);
  }

  const evaluations = [];
  for (const day of [1, 2, 3]) {
    const leadBucketHours = day * 24;
    const samplesByModel = {};
    for (const model of models) {
      const sfx = `_${model.apiId}`;
      const obsT = hourly[`temperature_2m${sfx}`];
      const fcT = hourly[`temperature_2m_previous_day${day}${sfx}`];
      const obsW = hourly[`wind_speed_10m${sfx}`];
      const fcW = hourly[`wind_speed_10m_previous_day${day}${sfx}`];
      const obsP = hourly[`precipitation${sfx}`];
      const fcP = hourly[`precipitation_previous_day${day}${sfx}`];
      if (!obsT && !obsW && !obsP) continue;

      const list = [];
      for (let i = 0; i < hourly.time.length; i++) {
        const t = parseOpenMeteoUtcEpoch(hourly.time[i]);
        if (t == null) continue;
        list.push({
          validEpochSec: t,
          obsT: obsT?.[i] ?? NaN,
          fcT: fcT?.[i] ?? NaN,
          obsW: obsW?.[i] ?? NaN,
          fcW: fcW?.[i] ?? NaN,
          obsP: obsP?.[i] ?? NaN,
          fcP: fcP?.[i] ?? NaN,
        });
      }
      if (list.length) samplesByModel[model.apiId] = list;
    }

    for (const metric of ["TEMPERATURE", "WIND", "RAIN"]) {
      evaluations.push(
        evaluateBucket({
          scopeId: station.icao,
          region: station.region,
          metric,
          leadBucketHours,
          samplesByModel,
        })
      );
    }
  }
  return evaluations;
}

const METEOALARM_CH_URL = "https://feeds.meteoalarm.org/feeds/meteoalarm-legacy-atom-switzerland";
const METEOALARM_MAX_AGE_SEC = 60 * 60;
let cachedMeteoAlarmRun = { runEpochSec: 0, feed: null };

function extractTagText(block, tagName) {
  const re = new RegExp(`<(?:[a-zA-Z0-9_-]+:)?${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:[a-zA-Z0-9_-]+:)?${tagName}>`, "i");
  const m = block.match(re);
  return m ? m[1].trim() : "";
}

function extractAllTagTexts(block, tagName) {
  const re = new RegExp(`<(?:[a-zA-Z0-9_-]+:)?${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:[a-zA-Z0-9_-]+:)?${tagName}>`, "gi");
  const out = [];
  let m;
  while ((m = re.exec(block)) !== null) {
    out.push(m[1].trim());
  }
  return out;
}

function parseCapPolygon(raw) {
  const pts = [];
  for (const tok of String(raw || "").trim().split(/\s+/)) {
    const parts = tok.split(",");
    if (parts.length !== 2) continue;
    const lat = Number(parts[0]);
    const lon = Number(parts[1]);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    if (lat < -90 || lat > 90 || lon < -180 || lon > 180) continue;
    pts.push([lat, lon]);
  }
  return pts.length >= 3 ? pts : [];
}

function isPointInPolygon(lat, lon, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const yi = poly[i][0];
    const xi = poly[i][1];
    const yj = poly[j][0];
    const xj = poly[j][1];
    const intersect = (yi > lat) !== (yj > lat) && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function parseMeteoAlarmAtom(xmlText) {
  const entryParts = xmlText.split(/<entry(?:\s[^>]*)?>/i);
  const header = entryParts[0] || "";
  const feedUpdatedIso = extractTagText(header, "updated");
  const feedUpdatedMs = Date.parse(feedUpdatedIso);
  const feedUpdatedEpochSec = Number.isFinite(feedUpdatedMs) ? Math.floor(feedUpdatedMs / 1000) : null;

  const entries = [];
  let validPolygonEntryCount = 0;
  for (let i = 1; i < entryParts.length; i++) {
    const block = entryParts[i].split(/<\/entry>/i)[0] || "";
    const polygons = extractAllTagTexts(block, "polygon").map(parseCapPolygon).filter((p) => p.length >= 3);
    if (polygons.length > 0) validPolygonEntryCount++;
    entries.push({
      identifier: extractTagText(block, "identifier"),
      event: extractTagText(block, "event"),
      areaDesc: extractTagText(block, "areaDesc"),
      status: extractTagText(block, "status"),
      msgType: extractTagText(block, "message_type") || extractTagText(block, "msgType"),
      responseType: extractTagText(block, "responseType"),
      references: extractTagText(block, "references"),
      sentIso: extractTagText(block, "sent") || extractTagText(block, "updated"),
      expiresIso: extractTagText(block, "expires"),
      polygons,
    });
  }
  return { feedUpdatedEpochSec, entries, validPolygonEntryCount };
}

function extractRefIds(raw) {
  const ids = new Set();
  for (const tok of String(raw || "").trim().split(/\s+/)) {
    const parts = tok.replace(/"/g, "").split(",");
    const id = parts.length >= 2 ? parts[1].trim() : parts[0].trim();
    if (id) ids.add(id);
  }
  return ids;
}

async function fetchMeteoAlarmChFeed(runEpochSec) {
  if (cachedMeteoAlarmRun.runEpochSec === runEpochSec && cachedMeteoAlarmRun.feed) {
    return cachedMeteoAlarmRun.feed;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25000);
  try {
    const resp = await fetch(METEOALARM_CH_URL, {
      headers: { "User-Agent": USER_AGENT, Accept: "*/*" },
      signal: controller.signal,
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status} von feeds.meteoalarm.org`);
    const xml = await resp.text();
    const feed = parseMeteoAlarmAtom(xml);
    cachedMeteoAlarmRun = { runEpochSec, feed };
    return feed;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchWarningStatus(station, runEpochSec) {
  try {
    if (station.countryCode === "CH" || station.countryCode === "LI") {
      const source = "MeteoSchweiz via MeteoAlarm";
      const feed = await fetchMeteoAlarmChFeed(runEpochSec);
      const nowSec = Math.floor(Date.now() / 1000);
      if (!feed.feedUpdatedEpochSec || nowSec - feed.feedUpdatedEpochSec > METEOALARM_MAX_AGE_SEC) {
        return { warningStatus: "NO_DATA", warningSource: source };
      }
      if (feed.entries.length > 0 && feed.validPolygonEntryCount === 0) {
        return { warningStatus: "NO_DATA", warningSource: source };
      }
      const superseded = new Set();
      for (const e of feed.entries) {
        const isCancel = e.msgType.toLowerCase() === "cancel" || e.responseType.toLowerCase() === "allclear";
        const isUpdate = e.msgType.toLowerCase() === "update";
        if (isCancel || isUpdate) {
          for (const id of extractRefIds(e.references)) superseded.add(id);
        }
      }
      let activeCount = 0;
      for (const e of feed.entries) {
        if (!e.polygons.some((p) => isPointInPolygon(station.lat, station.lon, p))) continue;
        if (e.identifier && superseded.has(e.identifier)) continue;
        if (e.status && e.status.toLowerCase() !== "actual") continue;
        if (e.msgType.toLowerCase() === "cancel" || e.responseType.toLowerCase() === "allclear") continue;
        const expMs = Date.parse(e.expiresIso);
        if (!Number.isFinite(expMs)) return { warningStatus: "NO_DATA", warningSource: source };
        if (Math.floor(expMs / 1000) <= nowSec) continue;
        activeCount++;
      }
      return {
        warningStatus: activeCount > 0 ? "ACTIVE" : "VERIFIED_CLEAR",
        warningSource: source,
      };
    }
    if (station.countryCode === "DE") {
      const data = await fetchJson(`https://api.brightsky.dev/alerts?lat=${station.lat}&lon=${station.lon}`);
      const alerts = Array.isArray(data.alerts) ? data.alerts : null;
      if (!alerts) return { warningStatus: "NO_DATA", warningSource: "DWD (via BrightSky)" };
      return {
        warningStatus: alerts.length > 0 ? "ACTIVE" : "VERIFIED_CLEAR",
        warningSource: "DWD (via BrightSky)",
      };
    }
    if (station.countryCode === "US") {
      const data = await fetchJson(
        `https://api.weather.gov/alerts/active?point=${station.lat.toFixed(4)},${station.lon.toFixed(4)}`,
        "application/geo+json"
      );
      const features = Array.isArray(data.features) ? data.features : null;
      if (!features) return { warningStatus: "NO_DATA", warningSource: "NOAA / NWS" };
      return {
        warningStatus: features.length > 0 ? "ACTIVE" : "VERIFIED_CLEAR",
        warningSource: "NOAA / NWS",
      };
    }
    return { warningStatus: "NO_DATA", warningSource: "" };
  } catch {
    return { warningStatus: "NO_DATA", warningSource: station.countryCode === "CH" || station.countryCode === "LI" ? "MeteoSchweiz via MeteoAlarm" : "" };
  }
}

function nearestLeadBucket(leadHours) {
  if (leadHours <= 36) return 24;
  if (leadHours <= 60) return 48;
  return 72;
}

// =============================================================================
// PROTECTED COLLECTION ENDPOINT (called hourly by external cron — NO setInterval)
// =============================================================================
app.post("/api/collect", async (req, res) => {
  const auth = isAuthorizedCollectorRequest(req);
  if (!auth.ok) {
    return res.status(auth.status).json({ error: auth.error });
  }

  const startedMs = Date.now();
  const runEpochSec = Math.floor(startedMs / 1000 / 3600) * 3600;
  const errors = [];
  let forecastsSaved = 0;
  let forecastsSkippedDup = 0;
  let observationsSaved = 0;
  let observationsSkippedDup = 0;
  let mixSaved = 0;
  let mixSkippedDup = 0;
  let warningsFetched = 0;

  // 1. Batch METAR observations
  let metarMap = new Map();
  try {
    metarMap = await fetchMetarsBatch(STATIONS_20);
    for (const station of STATIONS_20) {
      const obs = metarMap.get(station.icao);
      if (!obs) {
        errors.push(`${station.icao} METAR: Keine aktuelle Meldung (2 h)`);
        continue;
      }
      const outcome = await createImmutable("observations_server", `${station.icao}_${obs.obsEpochSec}`, {
        ...obs,
        region: station.region,
      });
      if (outcome === "SAVED") observationsSaved++;
      else observationsSkippedDup++;
    }
  } catch (err) {
    errors.push(`METAR Batch: ${err.message}`);
  }

  // 2. Per-station Open-Meteo forecasts, Previous Runs scoring & immutable Mix-Prognose
  for (const station of STATIONS_20) {
    try {
      const byModel = await fetchForecastForStation(station, runEpochSec);

      // Save each model's raw forecast immutably
      for (const m of byModel) {
        for (const pt of m.points) {
          const payload = {
            stationId: station.icao,
            region: station.region,
            model: m.model,
            runEpochSec,
            validEpochSec: pt.validEpochSec,
            leadHours: pt.leadHours,
          };
          if (pt.tempC != null) payload.tempC = pt.tempC;
          if (pt.windKmh != null) payload.windKmh = pt.windKmh;
          if (pt.precipMm != null) payload.precipMm = pt.precipMm;
          if (pt.precipProbPct != null) payload.precipProbPct = pt.precipProbPct;

          const outcome = await createImmutable(
            "forecasts_server",
            `${station.icao}_${m.model}_${runEpochSec}_${pt.validEpochSec}`,
            payload
          );
          if (outcome === "SAVED") forecastsSaved++;
          else forecastsSkippedDup++;
        }
      }

      // Compute real Previous Runs evaluations (60/40 holdout mix gate)
      let evaluations = [];
      try {
        evaluations = await fetchPreviousRunsEvaluations(station);
        for (const ev of evaluations) {
          for (const sc of ev.scores) {
            const wId = sanitizeId(`${station.icao}_${ev.metric}_${ev.leadBucketHours}_${sc.model}`);
            await db.collection("model_weights_server").doc(wId).set({
              scopeId: station.icao,
              region: station.region,
              metric: ev.metric,
              leadBucketHours: ev.leadBucketHours,
              model: sc.model,
              sourceBasis: "PREVIOUS_RUNS_API",
              weight: sc.weight,
              bias: sc.bias,
              mae: sc.mae,
              rmse: sc.rmse,
              ...(sc.brierScore != null ? { brierScore: sc.brierScore } : {}),
              ...(sc.falseAlarmRate != null ? { falseAlarmRate: sc.falseAlarmRate } : {}),
              sampleCount: sc.sampleCount,
              mixBeatsBestSingle: ev.mixBeatsBestSingle,
              ...(ev.outOfSampleBestSingleMae != null ? { outOfSampleBestSingleMae: ev.outOfSampleBestSingleMae } : {}),
              ...(ev.outOfSampleMixMae != null ? { outOfSampleMixMae: ev.outOfSampleMixMae } : {}),
              updatedAt: FieldValue.serverTimestamp(),
            });
          }
        }
      } catch (err) {
        errors.push(`${station.icao} PreviousRuns: ${err.message}`);
      }

      // Official warning status (never invents "Keine Warnung"!)
      const warn = await fetchWarningStatus(station, runEpochSec);
      if (warn.warningStatus === "ACTIVE") warningsFetched++;

      // Build & save immutable Mix-Prognose for canonical lead hours (24, 48, 72)
      for (const leadHours of [24, 48, 72]) {
        const tempPairs = [];
        const windPairs = [];
        const rainPairs = [];
        let sampleValidEpoch = null;

        for (const m of byModel) {
          const pt = m.points.find((p) => p.leadHours === leadHours);
          if (!pt) continue;
          sampleValidEpoch = pt.validEpochSec;
          if (pt.tempC != null) tempPairs.push({ model: m.model, value: pt.tempC });
          if (pt.windKmh != null) windPairs.push({ model: m.model, value: pt.windKmh });
          if (pt.precipMm != null) rainPairs.push({ model: m.model, value: pt.precipMm });
        }
        if (sampleValidEpoch == null) continue;

        const bucket = nearestLeadBucket(leadHours);
        const tempEval = evaluations.find((e) => e.metric === "TEMPERATURE" && e.leadBucketHours === bucket);
        const windEval = evaluations.find((e) => e.metric === "WIND" && e.leadBucketHours === bucket);
        const rainEval = evaluations.find((e) => e.metric === "RAIN" && e.leadBucketHours === bucket);

        const tempEst = estimateMixValue(tempPairs, tempEval, "TEMPERATURE");
        const windEst = estimateMixValue(windPairs, windEval, "WIND");
        const rainEst = estimateMixValue(rainPairs, rainEval, "RAIN");

        const mixPayload = {
          stationId: station.icao,
          region: station.region,
          runEpochSec,
          validEpochSec: sampleValidEpoch,
          leadHours,
          tempUsedMix: tempEst.usedMix,
          tempSourceLabel: tempEst.sourceLabel,
          windUsedMix: windEst.usedMix,
          precipUsedMix: rainEst.usedMix,
          modelCount: byModel.length,
          warningStatus: warn.warningStatus,
          warningSource: warn.warningSource,
        };
        if (tempEst.value != null) mixPayload.tempC = Number(tempEst.value.toFixed(2));
        if (tempEst.uncertainty != null) mixPayload.tempUncertaintyC = Number(tempEst.uncertainty.toFixed(2));
        if (windEst.value != null) mixPayload.windKmh = Number(windEst.value.toFixed(2));
        if (windEst.uncertainty != null) mixPayload.windUncertaintyKmh = Number(windEst.uncertainty.toFixed(2));
        if (rainEst.value != null) mixPayload.precipMm = Number(rainEst.value.toFixed(2));

        const out = await createImmutable(
          "mix_forecasts_server",
          `${station.icao}_mix_${runEpochSec}_${sampleValidEpoch}`,
          mixPayload
        );
        if (out === "SAVED") mixSaved++;
        else mixSkippedDup++;
      }
    } catch (err) {
      errors.push(`${station.icao}: ${err.message}`);
    }
  }

  const durationMs = Date.now() - startedMs;
  const status =
    errors.length === 0 ? "OK" : forecastsSaved + observationsSaved + mixSaved > 0 ? "PARTIAL" : "ERROR";

  const runDocId = `run_${startedMs}`;
  const runSummary = {
    source: "NODE_CRON_SERVER",
    status,
    runEpochSec,
    stationsProcessed: STATIONS_20.length,
    forecastsSaved,
    forecastsSkippedDup,
    observationsSaved,
    observationsSkippedDup,
    mixSaved,
    mixSkippedDup,
    warningsFetched,
    errorCount: errors.length,
    errors: errors.slice(0, 25),
    durationMs,
  };
  await createImmutable("collection_runs_server", runDocId, runSummary);

  return res.status(status === "ERROR" ? 500 : 200).json(runSummary);
});

// =============================================================================
// READ-ONLY ENDPOINTS (for Status Web-App & optional inspection)
// =============================================================================
app.get("/healthz", (_req, res) => {
  res.json({ ok: true, databaseId: DATABASE_ID });
});

app.get("/api/status", async (_req, res) => {
  try {
    const runsSnap = await db
      .collection("collection_runs_server")
      .orderBy("createdAt", "desc")
      .limit(30)
      .get();
    const runs = runsSnap.docs.map((d) => {
      const x = d.data();
      return {
        id: d.id,
        ...x,
        createdAtEpochSec: x.createdAt?.seconds ?? x.runEpochSec ?? null,
      };
    });

    const obsSnap = await db
      .collection("observations_server")
      .orderBy("obsEpochSec", "desc")
      .limit(100)
      .get();
    const latestObsByStation = {};
    for (const d of obsSnap.docs) {
      const x = d.data();
      if (!latestObsByStation[x.stationId]) latestObsByStation[x.stationId] = x;
    }

    const mixSnap = await db
      .collection("mix_forecasts_server")
      .orderBy("runEpochSec", "desc")
      .limit(60)
      .get();
    const latestMixByStation = {};
    for (const d of mixSnap.docs) {
      const x = d.data();
      if (x.leadHours === 24 && !latestMixByStation[x.stationId]) latestMixByStation[x.stationId] = x;
    }

    const runEpochs = runs.map((r) => r.createdAtEpochSec).filter((v) => Number.isFinite(v)).sort((a, b) => b - a);
    const runGaps = detectGaps(runEpochs, GAP_THRESHOLD_MINUTES);

    const nowSec = Math.floor(Date.now() / 1000);
    const stationGaps = STATIONS_20.map((st) => {
      const obs = latestObsByStation[st.icao];
      const mix = latestMixByStation[st.icao];
      const metarAgeMin = obs ? Math.round((nowSec - obs.obsEpochSec) / 60) : null;
      const mixAgeMin = mix ? Math.round((nowSec - mix.runEpochSec) / 60) : null;
      return {
        icao: st.icao,
        city: st.city,
        region: st.region,
        metarAgeMin,
        metarMissingOrStale: metarAgeMin == null || metarAgeMin > GAP_THRESHOLD_MINUTES,
        mixAgeMin,
        mixMissingOrStale: mixAgeMin == null || mixAgeMin > GAP_THRESHOLD_MINUTES,
        tempC: mix?.tempC ?? null,
        tempUsedMix: mix?.tempUsedMix ?? null,
        warningStatus: mix?.warningStatus ?? "NO_DATA",
      };
    });

    res.json({
      databaseId: DATABASE_ID,
      projectId: PROJECT_ID,
      serverWriteOnly: true,
      gapThresholdMinutes: GAP_THRESHOLD_MINUTES,
      lastRun: runs[0] || null,
      runCountLoaded: runs.length,
      runGaps,
      stationGaps,
      runs,
    });
  } catch (err) {
    res.status(500).json({ error: err.message || "Fehler beim Lesen von Firestore." });
  }
});

app.get("/api/gaps", async (_req, res) => {
  try {
    const runsSnap = await db
      .collection("collection_runs_server")
      .orderBy("createdAt", "desc")
      .limit(100)
      .get();
    const epochs = runsSnap.docs
      .map((d) => d.data().createdAt?.seconds ?? d.data().runEpochSec)
      .filter((v) => Number.isFinite(v))
      .sort((a, b) => b - a);
    res.json({
      thresholdMinutes: GAP_THRESHOLD_MINUTES,
      gaps: detectGaps(epochs, GAP_THRESHOLD_MINUTES),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/mix/:stationId", async (req, res) => {
  try {
    const icao = String(req.params.stationId || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 12);
    const snap = await db
      .collection("mix_forecasts_server")
      .where("stationId", "==", icao)
      .orderBy("runEpochSec", "desc")
      .limit(12)
      .get();
    res.json({ stationId: icao, items: snap.docs.map((d) => ({ id: d.id, ...d.data() })) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.listen(PORT, () => {
  console.log(`CYBER WEATHER Collector listening on :${PORT} -> Firestore DB ${DATABASE_ID}`);
});
