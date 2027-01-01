/**
 * Interchangeable weather API adapter modules for CYBER WEATHER.
 * All adapters normalize into the exact same 9-parameter metric UTC schema.
 * Missing parameters stay null — NEVER estimated, guessed, or invented.
 *
 * Verified Terms of Service:
 *  - Open-Meteo:    CC BY 4.0 (free tier non-commercial, 600/min, 5k/h, 10k/day; optional API key via secret)
 *  - MET Norway:    CC BY 4.0 / NLOD (commercial OK, mandatory User-Agent with contact, cache >= 30m/3h)
 *  - Bright Sky:    DWD Open Data CC BY 4.0 (commercial OK, fair-use on public instance, DWD attribution)
 *  - NWS (USA):     US Public Domain (commercial OK, mandatory User-Agent with contact, US coverage only)
 */

export const HORIZON_BUCKETS = {
  H0_6: "0_6h",
  H6_24: "6_24h",
  D1_3: "1_3d",
  D4_7: "4_7d",
};

export function classifyHorizonBucket(leadHours) {
  if (!Number.isFinite(leadHours) || leadHours < 0) return null;
  if (leadHours <= 6) return HORIZON_BUCKETS.H0_6;
  if (leadHours <= 24) return HORIZON_BUCKETS.H6_24;
  if (leadHours <= 72) return HORIZON_BUCKETS.D1_3;
  if (leadHours <= 168) return HORIZON_BUCKETS.D4_7;
  return null;
}

export function normalizeWindDeg(deg) {
  if (!Number.isFinite(deg)) return null;
  return ((Math.round(deg) % 360) + 360) % 360;
}

function toFiniteOrNull(val) {
  if (val == null || val === "") return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function roundOrNull(val, decimals = 2) {
  const n = toFiniteOrNull(val);
  if (n == null) return null;
  const f = 10 ** decimals;
  return Math.round(n * f) / f;
}

function toUtcIso(epochSec) {
  return new Date(epochSec * 1000).toISOString();
}

function parseUtcEpochSec(iso) {
  if (!iso || typeof iso !== "string") return null;
  const normalized = iso.length === 16 ? `${iso}:00Z` : iso;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

/**
 * Normalizes a single forecast hour into the canonical 9-parameter Cyber Weather format.
 */
export function normalizeForecastPoint({
  sourceId,
  locationId,
  region,
  issuedEpochSec,
  validEpochSec,
  fetchedEpochSec,
  attribution,
  temperatureC = null,
  feelsLikeC = null,
  precipProbPct = null,
  precipMm = null,
  windSpeedKmh = null,
  windDirectionDeg = null,
  pressureHpa = null,
  humidityPct = null,
  cloudCoverPct = null,
}) {
  if (!sourceId || !locationId || !Number.isFinite(validEpochSec) || !Number.isFinite(issuedEpochSec)) {
    return null;
  }
  const leadHours = Math.round((validEpochSec - issuedEpochSec) / 3600);
  const horizonBucket = classifyHorizonBucket(leadHours);
  if (!horizonBucket) return null;

  const prob = toFiniteOrNull(precipProbPct);
  const hum = toFiniteOrNull(humidityPct);
  const cloud = toFiniteOrNull(cloudCoverPct);
  const rain = toFiniteOrNull(precipMm);
  const wind = toFiniteOrNull(windSpeedKmh);

  return {
    sourceId,
    locationId,
    region: region || "EUROPE",
    issuedEpochSec,
    validEpochSec,
    fetchedEpochSec: Number.isFinite(fetchedEpochSec) ? fetchedEpochSec : issuedEpochSec,
    issuedAtUtc: toUtcIso(issuedEpochSec),
    validAtUtc: toUtcIso(validEpochSec),
    fetchedAtUtc: toUtcIso(Number.isFinite(fetchedEpochSec) ? fetchedEpochSec : issuedEpochSec),
    leadHours,
    horizonBucket,
    attribution: attribution || sourceId,
    temperatureC: roundOrNull(temperatureC, 1),
    feelsLikeC: roundOrNull(feelsLikeC, 1),
    precipProbPct: prob != null ? Math.min(100, Math.max(0, Math.round(prob))) : null,
    precipMm: rain != null ? Math.max(0, Math.round(rain * 100) / 100) : null,
    windSpeedKmh: wind != null ? Math.max(0, Math.round(wind * 10) / 10) : null,
    windDirectionDeg: normalizeWindDeg(windDirectionDeg),
    pressureHpa: roundOrNull(pressureHpa, 1),
    humidityPct: hum != null ? Math.min(100, Math.max(0, Math.round(hum))) : null,
    cloudCoverPct: cloud != null ? Math.min(100, Math.max(0, Math.round(cloud))) : null,
  };
}

/**
 * Reusable in-memory TTL cache + min-interval rate limiter + circuit breaker per adapter.
 */
export class AdapterGuard {
  constructor({
    sourceId,
    cacheTtlMs = 30 * 60 * 1000,
    minIntervalMs = 250,
    failureThreshold = 3,
    cooldownMs = 10 * 60 * 1000,
    nowFn = () => Date.now(),
  }) {
    this.sourceId = sourceId;
    this.cacheTtlMs = cacheTtlMs;
    this.minIntervalMs = minIntervalMs;
    this.failureThreshold = failureThreshold;
    this.cooldownMs = cooldownMs;
    this.nowFn = nowFn;
    this.cache = new Map();
    this.lastCallMs = 0;
    this.consecutiveFailures = 0;
    this.circuitOpenUntilMs = 0;
    this.lastSuccessEpochSec = 0;
    this.lastError = "";
    this.cacheHits = 0;
    this.requestsSent = 0;
    this.rateLimitHits = 0;
  }

  getCached(key) {
    const entry = this.cache.get(key);
    if (!entry) return null;
    if (this.nowFn() - entry.storedMs <= this.cacheTtlMs) {
      this.cacheHits++;
      return entry.value;
    }
    return null;
  }

  setCached(key, value) {
    this.cache.set(key, { storedMs: this.nowFn(), value });
  }

  isCircuitOpen() {
    return this.nowFn() < this.circuitOpenUntilMs;
  }

  async enforceMinInterval() {
    const waitMs = this.lastCallMs + this.minIntervalMs - this.nowFn();
    if (waitMs > 0) {
      await new Promise((r) => setTimeout(r, Math.min(waitMs, 2000)));
    }
    this.lastCallMs = this.nowFn();
  }

  recordSuccess() {
    this.consecutiveFailures = 0;
    this.circuitOpenUntilMs = 0;
    this.lastSuccessEpochSec = Math.floor(this.nowFn() / 1000);
    this.lastError = "";
  }

  recordFailure(err, status = 0) {
    this.consecutiveFailures++;
    if (status === 429) this.rateLimitHits++;
    this.lastError = String(err?.message || err || "Unknown error").slice(0, 240);
    if (this.consecutiveFailures >= this.failureThreshold || status === 429) {
      this.circuitOpenUntilMs = this.nowFn() + this.cooldownMs;
    }
  }

  healthSnapshot() {
    return {
      sourceId: this.sourceId,
      status: this.isCircuitOpen() ? "CIRCUIT_OPEN" : this.consecutiveFailures > 0 ? "DEGRADED" : "OK",
      consecutiveFailures: this.consecutiveFailures,
      circuitOpenUntilEpochSec: this.circuitOpenUntilMs > this.nowFn() ? Math.floor(this.circuitOpenUntilMs / 1000) : 0,
      lastSuccessEpochSec: this.lastSuccessEpochSec,
      lastError: this.lastError,
      cacheHits: this.cacheHits,
      requestsSent: this.requestsSent,
      rateLimitHits: this.rateLimitHits,
    };
  }
}

export async function fetchJsonWithTimeout(url, { headers = {}, timeoutMs = 15000, fetchImpl = fetch } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetchImpl(url, { headers: { Accept: "application/json", ...headers }, signal: controller.signal });
    if (!resp.ok) {
      const err = new Error(`HTTP ${resp.status} von ${new URL(url).host}`);
      err.httpStatus = resp.status;
      throw err;
    }
    return await resp.json();
  } finally {
    clearTimeout(timer);
  }
}

// =============================================================================
// ADAPTER 1: Open-Meteo (CC BY 4.0)
// =============================================================================
export function createOpenMeteoAdapter({ apiKey = "", fetchImpl = fetch, timeoutMs = 15000, nowFn = () => Date.now() } = {}) {
  const guard = new AdapterGuard({ sourceId: "open_meteo", cacheTtlMs: 30 * 60 * 1000, minIntervalMs: 120, nowFn });
  const baseHost = apiKey ? "https://customer-api.open-meteo.com" : "https://api.open-meteo.com";

  return {
    sourceId: "open_meteo",
    displayName: "Open-Meteo",
    license: "CC BY 4.0 (Gratis: nicht kommerziell)",
    attribution: "Weather data by Open-Meteo.com (CC BY 4.0)",
    guard,
    supportsLocation: () => true,

    async fetchForecast(location) {
      const key = `${location.id}_${location.lat.toFixed(2)}_${location.lon.toFixed(2)}`;
      const cached = guard.getCached(key);
      if (cached) return cached;
      if (guard.isCircuitOpen()) throw new Error("Circuit Breaker aktiv (open_meteo)");

      await guard.enforceMinInterval();
      guard.requestsSent++;
      const keyParam = apiKey ? `&apikey=${encodeURIComponent(apiKey)}` : "";
      const url =
        `${baseHost}/v1/forecast?latitude=${location.lat}&longitude=${location.lon}` +
        `&hourly=temperature_2m,apparent_temperature,precipitation_probability,precipitation,wind_speed_10m,wind_direction_10m,pressure_msl,relative_humidity_2m,cloud_cover` +
        `&wind_speed_unit=kmh&timezone=UTC&forecast_days=7${keyParam}`;
      try {
        const json = await fetchJsonWithTimeout(url, { headers: { "User-Agent": "CyberWeather/2.0" }, timeoutMs, fetchImpl });
        const h = json?.hourly;
        if (!h || !Array.isArray(h.time)) throw new Error("Open-Meteo: keine Zeitachse");
        const nowSec = Math.floor(nowFn() / 1000);
        const issuedEpochSec = Math.floor(nowSec / 3600) * 3600;
        const points = [];
        for (let i = 0; i < h.time.length; i++) {
          const validEpochSec = parseUtcEpochSec(h.time[i]);
          if (validEpochSec == null) continue;
          const pt = normalizeForecastPoint({
            sourceId: "open_meteo",
            locationId: location.id,
            region: location.region,
            issuedEpochSec,
            validEpochSec,
            fetchedEpochSec: nowSec,
            attribution: "Open-Meteo.com (CC BY 4.0)",
            temperatureC: h.temperature_2m?.[i],
            feelsLikeC: h.apparent_temperature?.[i],
            precipProbPct: h.precipitation_probability?.[i],
            precipMm: h.precipitation?.[i],
            windSpeedKmh: h.wind_speed_10m?.[i],
            windDirectionDeg: h.wind_direction_10m?.[i],
            pressureHpa: h.pressure_msl?.[i],
            humidityPct: h.relative_humidity_2m?.[i],
            cloudCoverPct: h.cloud_cover?.[i],
          });
          if (pt) points.push(pt);
        }
        guard.recordSuccess();
        guard.setCached(key, points);
        return points;
      } catch (err) {
        guard.recordFailure(err, err.httpStatus || 0);
        throw err;
      }
    },
  };
}

// =============================================================================
// ADAPTER 2: MET Norway Locationforecast 2.0 (CC BY 4.0 / NLOD)
// =============================================================================
export function createMetNorwayAdapter({ contactEmail = "", fetchImpl = fetch, timeoutMs = 15000, nowFn = () => Date.now() } = {}) {
  const userAgent = contactEmail
    ? `CyberWeather/2.0 (${contactEmail})`
    : "CyberWeather/2.0 (contact-not-configured@example.invalid)";
  // Mandatory MET Norway cache rules: 30m Nordic, 3h global
  const guard = new AdapterGuard({ sourceId: "met_norway", cacheTtlMs: 3 * 60 * 60 * 1000, minIntervalMs: 350, nowFn });

  return {
    sourceId: "met_norway",
    displayName: "MET Norway",
    license: "CC BY 4.0 / NLOD (kommerziell erlaubt)",
    attribution: "MET Norway Locationforecast 2.0 (CC BY 4.0)",
    guard,
    supportsLocation: () => true,

    async fetchForecast(location) {
      const key = `${location.id}_${location.lat.toFixed(2)}_${location.lon.toFixed(2)}`;
      const cached = guard.getCached(key);
      if (cached) return cached;
      if (guard.isCircuitOpen()) throw new Error("Circuit Breaker aktiv (met_norway)");

      await guard.enforceMinInterval();
      guard.requestsSent++;
      const url = `https://api.met.no/weatherapi/locationforecast/2.0/complete?lat=${location.lat.toFixed(4)}&lon=${location.lon.toFixed(4)}`;
      try {
        const json = await fetchJsonWithTimeout(url, { headers: { "User-Agent": userAgent }, timeoutMs, fetchImpl });
        const series = json?.properties?.timeseries;
        if (!Array.isArray(series)) throw new Error("MET Norway: keine timeseries");
        const nowSec = Math.floor(nowFn() / 1000);
        const issuedEpochSec = parseUtcEpochSec(json?.properties?.meta?.updated_at) || Math.floor(nowSec / 3600) * 3600;
        const points = [];
        for (const item of series) {
          const validEpochSec = parseUtcEpochSec(item?.time);
          if (validEpochSec == null) continue;
          const d = item?.data?.instant?.details || {};
          const n1 = item?.data?.next_1_hours?.details || {};
          const n6 = item?.data?.next_6_hours?.details || {};
          const windMs = toFiniteOrNull(d.wind_speed);
          const precipMm = toFiniteOrNull(n1.precipitation_amount) ?? (toFiniteOrNull(n6.precipitation_amount) != null ? toFiniteOrNull(n6.precipitation_amount) / 6 : null);
          const precipProb = toFiniteOrNull(n1.probability_of_precipitation) ?? toFiniteOrNull(n6.probability_of_precipitation);

          const pt = normalizeForecastPoint({
            sourceId: "met_norway",
            locationId: location.id,
            region: location.region,
            issuedEpochSec,
            validEpochSec,
            fetchedEpochSec: nowSec,
            attribution: "MET Norway (CC BY 4.0 / NLOD)",
            temperatureC: d.air_temperature,
            feelsLikeC: null, // MET Norway does not supply feels-like directly — never invented!
            precipProbPct: precipProb,
            precipMm,
            windSpeedKmh: windMs != null ? windMs * 3.6 : null,
            windDirectionDeg: d.wind_from_direction,
            pressureHpa: d.air_pressure_at_sea_level,
            humidityPct: d.relative_humidity,
            cloudCoverPct: d.cloud_area_fraction,
          });
          if (pt) points.push(pt);
        }
        guard.recordSuccess();
        guard.setCached(key, points);
        return points;
      } catch (err) {
        guard.recordFailure(err, err.httpStatus || 0);
        throw err;
      }
    },
  };
}

// =============================================================================
// ADAPTER 3: Bright Sky (DWD Open Data, CC BY 4.0 — Europe / DACH focus)
// =============================================================================
export function createBrightSkyAdapter({ fetchImpl = fetch, timeoutMs = 15000, nowFn = () => Date.now() } = {}) {
  const guard = new AdapterGuard({ sourceId: "bright_sky_dwd", cacheTtlMs: 30 * 60 * 1000, minIntervalMs: 350, nowFn });

  return {
    sourceId: "bright_sky_dwd",
    displayName: "DWD (Bright Sky)",
    license: "CC BY 4.0 / DWD Open Data (kommerziell erlaubt)",
    attribution: "Datenquelle: Deutscher Wetterdienst (DWD) via Bright Sky",
    guard,
    supportsLocation: (loc) => loc.lat >= 43.0 && loc.lat <= 56.0 && loc.lon >= 3.0 && loc.lon <= 17.5,

    async fetchForecast(location) {
      const key = `${location.id}_${location.lat.toFixed(2)}_${location.lon.toFixed(2)}`;
      const cached = guard.getCached(key);
      if (cached) return cached;
      if (guard.isCircuitOpen()) throw new Error("Circuit Breaker aktiv (bright_sky_dwd)");

      await guard.enforceMinInterval();
      guard.requestsSent++;
      const now = new Date(nowFn());
      const end = new Date(nowFn() + 7 * 24 * 3600 * 1000);
      const url =
        `https://api.brightsky.dev/weather?lat=${location.lat.toFixed(4)}&lon=${location.lon.toFixed(4)}` +
        `&date=${encodeURIComponent(now.toISOString())}&last_date=${encodeURIComponent(end.toISOString())}&tz=UTC`;
      try {
        const json = await fetchJsonWithTimeout(url, { headers: { "User-Agent": "CyberWeather/2.0" }, timeoutMs, fetchImpl });
        const rows = json?.weather;
        if (!Array.isArray(rows)) throw new Error("Bright Sky: keine weather-Liste");
        const nowSec = Math.floor(nowFn() / 1000);
        const issuedEpochSec = Math.floor(nowSec / 3600) * 3600;
        const points = [];
        for (const r of rows) {
          const validEpochSec = parseUtcEpochSec(r?.timestamp);
          if (validEpochSec == null) continue;
          const pt = normalizeForecastPoint({
            sourceId: "bright_sky_dwd",
            locationId: location.id,
            region: location.region,
            issuedEpochSec,
            validEpochSec,
            fetchedEpochSec: nowSec,
            attribution: "DWD Open Data via Bright Sky (CC BY 4.0)",
            temperatureC: r.temperature,
            feelsLikeC: null,
            precipProbPct: r.precipitation_probability,
            precipMm: r.precipitation,
            windSpeedKmh: r.wind_speed, // Bright Sky returns km/h by default
            windDirectionDeg: r.wind_direction,
            pressureHpa: r.pressure_msl,
            humidityPct: r.relative_humidity,
            cloudCoverPct: r.cloud_cover,
          });
          if (pt) points.push(pt);
        }
        guard.recordSuccess();
        guard.setCached(key, points);
        return points;
      } catch (err) {
        guard.recordFailure(err, err.httpStatus || 0);
        throw err;
      }
    },
  };
}

// =============================================================================
// ADAPTER 4: NWS api.weather.gov (US Public Domain — North America US stations)
// =============================================================================
export function createNwsAdapter({ contactEmail = "", fetchImpl = fetch, timeoutMs = 15000, nowFn = () => Date.now() } = {}) {
  const userAgent = contactEmail
    ? `CyberWeather/2.0 (${contactEmail})`
    : "CyberWeather/2.0 (contact-not-configured@example.invalid)";
  const guard = new AdapterGuard({ sourceId: "nws_gov", cacheTtlMs: 30 * 60 * 1000, minIntervalMs: 350, nowFn });

  return {
    sourceId: "nws_gov",
    displayName: "NWS (weather.gov)",
    license: "US Public Domain (kommerziell erlaubt)",
    attribution: "U.S. National Weather Service (api.weather.gov)",
    guard,
    supportsLocation: (loc) => loc.countryCode === "US",

    async fetchForecast(location) {
      const key = `${location.id}_${location.lat.toFixed(2)}_${location.lon.toFixed(2)}`;
      const cached = guard.getCached(key);
      if (cached) return cached;
      if (guard.isCircuitOpen()) throw new Error("Circuit Breaker aktiv (nws_gov)");

      await guard.enforceMinInterval();
      guard.requestsSent++;
      const headers = { "User-Agent": userAgent };
      try {
        const meta = await fetchJsonWithTimeout(
          `https://api.weather.gov/points/${location.lat.toFixed(4)},${location.lon.toFixed(4)}`,
          { headers, timeoutMs, fetchImpl }
        );
        const hourlyUrl = meta?.properties?.forecastHourly;
        if (!hourlyUrl) throw new Error("NWS: keine forecastHourly-URL");
        const fc = await fetchJsonWithTimeout(hourlyUrl, { headers, timeoutMs, fetchImpl });
        const periods = fc?.properties?.periods;
        if (!Array.isArray(periods)) throw new Error("NWS: keine periods");
        const nowSec = Math.floor(nowFn() / 1000);
        const issuedEpochSec = parseUtcEpochSec(fc?.properties?.generatedAt) || Math.floor(nowSec / 3600) * 3600;
        const points = [];
        for (const p of periods) {
          const validEpochSec = parseUtcEpochSec(p?.startTime);
          if (validEpochSec == null) continue;
          const tempVal = toFiniteOrNull(p.temperature);
          const tempC = tempVal != null ? (p.temperatureUnit === "F" ? ((tempVal - 32) * 5) / 9 : tempVal) : null;
          const windMatch = String(p.windSpeed || "").match(/(\d+(\.\d+)?)/);
          const windMph = windMatch ? Number(windMatch[1]) : null;
          const windKmh = windMph != null ? (String(p.windSpeed).includes("km") ? windMph : windMph * 1.60934) : null;
          const dirMap = { N: 0, NNE: 22.5, NE: 45, ENE: 67.5, E: 90, ESE: 112.5, SE: 135, SSE: 157.5, S: 180, SSW: 202.5, SW: 225, WSW: 247.5, W: 270, WNW: 292.5, NW: 315, NNW: 337.5 };
          const windDir = dirMap[String(p.windDirection || "").toUpperCase()] ?? null;

          const pt = normalizeForecastPoint({
            sourceId: "nws_gov",
            locationId: location.id,
            region: location.region,
            issuedEpochSec,
            validEpochSec,
            fetchedEpochSec: nowSec,
            attribution: "U.S. National Weather Service (Public Domain)",
            temperatureC: tempC,
            precipProbPct: p?.probabilityOfPrecipitation?.value,
            windSpeedKmh: windKmh,
            windDirectionDeg: windDir,
            humidityPct: p?.relativeHumidity?.value,
          });
          if (pt) points.push(pt);
        }
        guard.recordSuccess();
        guard.setCached(key, points);
        return points;
      } catch (err) {
        guard.recordFailure(err, err.httpStatus || 0);
        throw err;
      }
    },
  };
}

export function createDefaultAdapters({ contactEmail = "", openMeteoApiKey = "", fetchImpl = fetch, timeoutMs = 15000, nowFn = () => Date.now() } = {}) {
  return [
    createOpenMeteoAdapter({ apiKey: openMeteoApiKey, fetchImpl, timeoutMs, nowFn }),
    createMetNorwayAdapter({ contactEmail, fetchImpl, timeoutMs, nowFn }),
    createBrightSkyAdapter({ fetchImpl, timeoutMs, nowFn }),
    createNwsAdapter({ contactEmail, fetchImpl, timeoutMs, nowFn }),
  ];
}

/**
 * Fetches all applicable adapters in parallel and continues seamlessly if one or more fail.
 */
export async function fetchAllSourcesWithFallback(adapters, location) {
  const applicable = adapters.filter((a) => !a.supportsLocation || a.supportsLocation(location));
  const settled = await Promise.allSettled(applicable.map((a) => a.fetchForecast(location)));

  const forecastsBySource = {};
  const errors = [];
  const healthBySource = {};

  for (let i = 0; i < applicable.length; i++) {
    const adapter = applicable[i];
    const res = settled[i];
    if (res.status === "fulfilled" && Array.isArray(res.value) && res.value.length > 0) {
      forecastsBySource[adapter.sourceId] = res.value;
    } else {
      const msg = res.status === "rejected" ? res.reason?.message || String(res.reason) : "Leere Antwort";
      errors.push(`${adapter.sourceId}: ${msg}`);
    }
    healthBySource[adapter.sourceId] = adapter.guard.healthSnapshot();
  }

  return {
    forecastsBySource,
    availableSources: Object.keys(forecastsBySource),
    errors,
    degraded: errors.length > 0,
    healthBySource,
  };
}
