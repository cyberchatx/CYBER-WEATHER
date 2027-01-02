/**
 * Hourly 20-airport collector & daily Previous Runs weighting job for CYBER WEATHER.
 * Uses strictly real data from Open-Meteo and aviationweather.gov. Zero mock/AI data.
 */

let cachedFieldValue = null;
async function getServerTimestamp() {
  if (!cachedFieldValue) {
    const mod = await import("firebase-admin/firestore");
    cachedFieldValue = mod.FieldValue;
  }
  return cachedFieldValue.serverTimestamp();
}

export const STATIONS_20 = [
  // Europe (10)
  { icao: "LSZH", city: "Zürich", countryCode: "CH", lat: 47.4582, lon: 8.5555, region: "EUROPE", isEurope: true },
  { icao: "LSGG", city: "Genf", countryCode: "CH", lat: 46.2381, lon: 6.1090, region: "EUROPE", isEurope: true },
  { icao: "EDDF", city: "Frankfurt", countryCode: "DE", lat: 50.0379, lon: 8.5622, region: "EUROPE", isEurope: true },
  { icao: "EDDM", city: "München", countryCode: "DE", lat: 48.3537, lon: 11.7750, region: "EUROPE", isEurope: true },
  { icao: "LFPG", city: "Paris CDG", countryCode: "FR", lat: 49.0097, lon: 2.5479, region: "EUROPE", isEurope: true },
  { icao: "EGLL", city: "London Heathrow", countryCode: "GB", lat: 51.4700, lon: -0.4543, region: "EUROPE", isEurope: true },
  { icao: "EHAM", city: "Amsterdam", countryCode: "NL", lat: 52.3105, lon: 4.7683, region: "EUROPE", isEurope: true },
  { icao: "LOWW", city: "Wien", countryCode: "AT", lat: 48.1103, lon: 16.5697, region: "EUROPE", isEurope: true },
  { icao: "LEMD", city: "Madrid", countryCode: "ES", lat: 40.4983, lon: -3.5676, region: "EUROPE", isEurope: true },
  { icao: "LIMC", city: "Mailand Malpensa", countryCode: "IT", lat: 45.6301, lon: 8.7255, region: "EUROPE", isEurope: true },
  // Other 5 inhabited continents (10)
  { icao: "KJFK", city: "New York JFK", countryCode: "US", lat: 40.6413, lon: -73.7781, region: "NORTH_AMERICA", isEurope: false },
  { icao: "KORD", city: "Chicago O'Hare", countryCode: "US", lat: 41.9742, lon: -87.9073, region: "NORTH_AMERICA", isEurope: false },
  { icao: "CYYZ", city: "Toronto Pearson", countryCode: "CA", lat: 43.6777, lon: -79.6248, region: "NORTH_AMERICA", isEurope: false },
  { icao: "SBGR", city: "São Paulo", countryCode: "BR", lat: -23.4356, lon: -46.4731, region: "SOUTH_AMERICA", isEurope: false },
  { icao: "SAEZ", city: "Buenos Aires", countryCode: "AR", lat: -34.8222, lon: -58.5358, region: "SOUTH_AMERICA", isEurope: false },
  { icao: "RJTT", city: "Tokio Haneda", countryCode: "JP", lat: 35.5494, lon: 139.7798, region: "ASIA", isEurope: false },
  { icao: "WSSS", city: "Singapur Changi", countryCode: "SG", lat: 1.3644, lon: 103.9915, region: "ASIA", isEurope: false },
  { icao: "OMDB", city: "Dubai", countryCode: "AE", lat: 25.2532, lon: 55.3657, region: "ASIA", isEurope: false },
  { icao: "FAOR", city: "Johannesburg", countryCode: "ZA", lat: -26.1392, lon: 28.2460, region: "AFRICA", isEurope: false },
  { icao: "YSSY", city: "Sydney", countryCode: "AU", lat: -33.9399, lon: 151.1753, region: "OCEANIA", isEurope: false },
];

const WEATHER_MODELS = [
  { apiId: "ecmwf_ifs025", regionalOnly: false },
  { apiId: "ecmwf_aifs025_single", regionalOnly: false },
  { apiId: "icon_global", regionalOnly: false },
  { apiId: "gfs_global", regionalOnly: false },
  { apiId: "meteoswiss_icon_ch2", regionalOnly: true },
  { apiId: "meteofrance_arome_france", regionalOnly: true },
];

const LEAD_TARGETS = [0, 6, 12, 24, 36, 48, 72];
const USER_AGENT = "CyberWeatherFunctions/1.0";

function sanitizeId(raw) {
  return String(raw).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 120);
}

function parseOpenMeteoUtcEpoch(iso) {
  if (!iso || typeof iso !== "string") return null;
  const normalized = iso.length === 16 ? `${iso}:00Z` : iso;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

async function fetchJson(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const resp = await fetch(url, { headers: { "User-Agent": USER_AGENT, Accept: "application/json" }, signal: controller.signal });
    if (!resp.ok) throw new Error(`HTTP ${resp.status} von ${new URL(url).host}`);
    return await resp.json();
  } finally {
    clearTimeout(timer);
  }
}

async function createImmutable(db, collectionName, docId, payload) {
  try {
    await db.collection(collectionName).doc(sanitizeId(docId)).create({
      ...payload,
      createdAt: FieldValue.serverTimestamp(),
    });
    return "SAVED";
  } catch (err) {
    if (err && (err.code === 6 || String(err.message || "").includes("ALREADY_EXISTS"))) {
      return "DUP";
    }
    throw err;
  }
}

export async function runHourlyCollection(db) {
  const startedMs = Date.now();
  const runEpochSec = Math.floor(startedMs / 1000 / 3600) * 3600;
  const errors = [];
  let forecastsSaved = 0;
  let forecastsSkippedDup = 0;
  let observationsSaved = 0;
  let observationsSkippedDup = 0;

  // 1. Batched METAR fetch (1 HTTP request/hour for all 20 airports)
  try {
    const ids = STATIONS_20.map((s) => s.icao).join(",");
    const metarData = await fetchJson(`https://aviationweather.gov/api/data/metar?ids=${encodeURIComponent(ids)}&format=json&hours=2`);
    const byIcao = new Map();
    if (Array.isArray(metarData)) {
      for (const row of metarData) {
        const icao = String(row.icaoId || "").toUpperCase();
        const obsEpochSec = Number(row.obsTime || 0);
        if (icao.length < 4 || !Number.isFinite(obsEpochSec) || obsEpochSec <= 0) continue;
        const prev = byIcao.get(icao);
        if (prev && prev.obsEpochSec >= obsEpochSec) continue;
        byIcao.set(icao, row);
      }
    }
    for (const st of STATIONS_20) {
      const row = byIcao.get(st.icao);
      if (!row) {
        errors.push(`${st.icao}: Keine METAR-Meldung (2 h)`);
        continue;
      }
      const wspdKt = row.wspd == null ? null : Number(row.wspd);
      const wxString = String(row.wxString || "").trim().slice(0, 64);
      const payload = {
        stationId: st.icao,
        region: st.region,
        obsEpochSec: Number(row.obsTime),
        rainObserved: (row.precip != null && Number(row.precip) > 0) || /RA|DZ|TS|SH|SN/.test(wxString),
        wxString,
        rawOb: String(row.rawOb || `METAR ${st.icao}`).slice(0, 512),
      };
      if (row.temp != null && Number.isFinite(Number(row.temp))) payload.tempC = Number(row.temp);
      if (Number.isFinite(wspdKt)) payload.windKmh = Math.round(wspdKt * 1.852 * 10) / 10;
      if (row.wdir != null && Number.isFinite(Number(row.wdir))) payload.windDirDeg = Math.round(Number(row.wdir));

      const outcome = await createImmutable(db, "observations_server", `${st.icao}_${payload.obsEpochSec}`, payload);
      if (outcome === "SAVED") observationsSaved++;
      else observationsSkippedDup++;
    }
  } catch (err) {
    errors.push(`METAR Batch: ${err.message}`);
  }

  // 2. Per-model forecasts from Open-Meteo (compact canonical lead hours only)
  for (const st of STATIONS_20) {
    try {
      const models = WEATHER_MODELS.filter((m) => !m.regionalOnly || st.isEurope);
      const modelsParam = models.map((m) => m.apiId).join(",");
      const url =
        `https://api.open-meteo.com/v1/forecast` +
        `?latitude=${st.lat}&longitude=${st.lon}` +
        `&hourly=temperature_2m,wind_speed_10m,precipitation,precipitation_probability` +
        `&models=${modelsParam}&wind_speed_unit=kmh&timezone=UTC&forecast_days=4`;
      const json = await fetchJson(url);
      const hourly = json.hourly;
      if (!hourly || !Array.isArray(hourly.time)) throw new Error("Ohne Zeitachse");

      for (const m of models) {
        const sfx = `_${m.apiId}`;
        const temps = hourly[`temperature_2m${sfx}`];
        const winds = hourly[`wind_speed_10m${sfx}`];
        const precips = hourly[`precipitation${sfx}`];
        const probs = hourly[`precipitation_probability${sfx}`];
        for (let i = 0; i < hourly.time.length; i++) {
          const validEpochSec = parseOpenMeteoUtcEpoch(hourly.time[i]);
          if (validEpochSec == null) continue;
          const leadHours = Math.round((validEpochSec - runEpochSec) / 3600);
          if (!LEAD_TARGETS.includes(leadHours)) continue;
          const payload = {
            stationId: st.icao,
            region: st.region,
            model: m.apiId,
            runEpochSec,
            validEpochSec,
            leadHours,
          };
          if (temps?.[i] != null && Number.isFinite(Number(temps[i]))) payload.tempC = Number(temps[i]);
          if (winds?.[i] != null && Number.isFinite(Number(winds[i]))) payload.windKmh = Number(winds[i]);
          if (precips?.[i] != null && Number.isFinite(Number(precips[i]))) payload.precipMm = Number(precips[i]);
          if (probs?.[i] != null && Number.isFinite(Number(probs[i]))) payload.precipProbPct = Number(probs[i]);
          if (payload.tempC == null && payload.windKmh == null && payload.precipMm == null) continue;

          const out = await createImmutable(db, "forecasts_server", `${st.icao}_${m.apiId}_${runEpochSec}_${validEpochSec}`, payload);
          if (out === "SAVED") forecastsSaved++;
          else forecastsSkippedDup++;
        }
      }
    } catch (err) {
      errors.push(`${st.icao} Open-Meteo: ${err.message}`);
    }
  }

  const durationMs = Date.now() - startedMs;
  const status = errors.length === 0 ? "OK" : forecastsSaved + observationsSaved > 0 ? "PARTIAL" : "ERROR";
  const summary = {
    source: "CLOUD_FUNCTIONS_HOURLY",
    status,
    runEpochSec,
    stationsProcessed: STATIONS_20.length,
    forecastsSaved,
    forecastsSkippedDup,
    observationsSaved,
    observationsSkippedDup,
    warningsFetched: 0,
    errorCount: errors.length,
    errors: errors.slice(0, 20),
    durationMs,
  };
  await createImmutable(db, "collection_runs_server", `run_${startedMs}`, summary);
  return summary;
}

/**
 * Fetches Open-Meteo Previous Runs once per day (keeps free-tier budget healthy!)
 * and computes per-station inverse-MAE weights + bias correction.
 */
export async function runDailyPreviousRunsWeights(db) {
  const errors = [];
  let updated = 0;

  for (const st of STATIONS_20) {
    try {
      const models = WEATHER_MODELS.filter((m) => !m.regionalOnly || st.isEurope);
      const modelsParam = models.map((m) => m.apiId).join(",");
      const url =
        `https://previous-runs-api.open-meteo.com/v1/forecast` +
        `?latitude=${st.lat}&longitude=${st.lon}` +
        `&hourly=temperature_2m,temperature_2m_previous_day1,wind_speed_10m,wind_speed_10m_previous_day1,precipitation,precipitation_previous_day1` +
        `&models=${modelsParam}&past_days=14&forecast_days=1&wind_speed_unit=kmh&timezone=UTC`;
      const json = await fetchJson(url);
      const hourly = json.hourly;
      if (!hourly || !Array.isArray(hourly.time)) continue;

      for (const [metric, obsKey, fcKey] of [
        ["TEMPERATURE", "temperature_2m", "temperature_2m_previous_day1"],
        ["WIND", "wind_speed_10m", "wind_speed_10m_previous_day1"],
        ["RAIN", "precipitation", "precipitation_previous_day1"],
      ]) {
        const scores = [];
        for (const m of models) {
          const obsArr = hourly[`${obsKey}_${m.apiId}`];
          const fcArr = hourly[`${fcKey}_${m.apiId}`];
          if (!obsArr || !fcArr) continue;
          let n = 0;
          let sumErr = 0;
          let sumAbs = 0;
          let sumSq = 0;
          for (let i = 0; i < obsArr.length; i++) {
            const o = Number(obsArr[i]);
            const f = Number(fcArr[i]);
            if (!Number.isFinite(o) || !Number.isFinite(f)) continue;
            const err = f - o;
            sumErr += err;
            sumAbs += Math.abs(err);
            sumSq += err * err;
            n++;
          }
          if (n < 24) continue;
          const mae = sumAbs / n;
          scores.push({
            model: m.apiId,
            bias: sumErr / n,
            mae,
            rmse: Math.sqrt(sumSq / n),
            sampleCount: n,
          });
        }
        if (scores.length === 0) continue;
        const invSum = scores.reduce((acc, s) => acc + 1 / Math.max(s.mae, 0.05), 0);
        for (const s of scores) {
          const weight = (1 / Math.max(s.mae, 0.05)) / invSum;
          const docId = sanitizeId(`${st.icao}_${metric}_24_${s.model}`);
          await db.collection("model_weights_server").doc(docId).set({
            scopeId: st.icao,
            region: st.region,
            metric,
            leadBucketHours: 24,
            model: s.model,
            sourceBasis: "PREVIOUS_RUNS_API",
            weight: Number(weight.toFixed(4)),
            bias: Number(s.bias.toFixed(3)),
            mae: Number(s.mae.toFixed(3)),
            rmse: Number(s.rmse.toFixed(3)),
            sampleCount: s.sampleCount,
            mixBeatsBestSingle: false,
            updatedAt: await getServerTimestamp(),
          });
          updated++;
        }
      }
    } catch (err) {
      errors.push(`${st.icao} PreviousRuns: ${err.message}`);
    }
  }
  return { updated, errorCount: errors.length, errors: errors.slice(0, 20) };
}
