/**
 * Rounded location registry and nearest real weather-station observation lookup.
 *
 * Privacy guarantee:
 *   - User coordinates are ALWAYS rounded to 0.1° (~11 km grid) before storage or use.
 *   - Backend deduplicates users by rounded locationId and never exposes user UIDs in
 *     shared weather collections.
 * Ground-truth guarantee:
 *   - Only real weather-station measurements (METAR from aviationweather.gov) are used.
 *   - If no real station reported within the search radius / 2h window, returns null.
 */

export function roundCoord(value, decimals = 1) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const f = 10 ** decimals;
  return Math.round(n * f) / f;
}

export function clampLatLon(lat, lon) {
  const rLat = roundCoord(lat, 1);
  const rLon = roundCoord(lon, 1);
  if (rLat == null || rLon == null) return null;
  if (rLat < -90 || rLat > 90 || rLon < -180 || rLon > 180) return null;
  return { lat: rLat, lon: rLon };
}

export function makeRoundedLocationId(lat, lon) {
  const c = clampLatLon(lat, lon);
  if (!c) return null;
  const ns = c.lat >= 0 ? "N" : "S";
  const ew = c.lon >= 0 ? "E" : "W";
  const latStr = Math.abs(c.lat).toFixed(1).replace(".", "_");
  const lonStr = Math.abs(c.lon).toFixed(1).replace(".", "_");
  return `LOC_${latStr}${ns}_${lonStr}${ew}`;
}

export function inferRegionFromLatLon(lat, lon) {
  if (lat >= 34 && lon >= -12 && lon <= 45) return "EUROPE";
  if (lat >= 12 && lon >= -170 && lon <= -50) return "NORTH_AMERICA";
  if (lat < 12 && lon >= -90 && lon <= -30) return "SOUTH_AMERICA";
  if (lat < -10 && lon >= 110) return "OCEANIA";
  if (lat >= -36 && lat <= 34 && lon >= -20 && lon <= 52) return "AFRICA";
  return "ASIA";
}

export function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function normalizeLocationDoc(raw) {
  if (!raw || raw.enabled === false) return null;
  const c = clampLatLon(raw.latRounded ?? raw.lat, raw.lonRounded ?? raw.lon);
  if (!c) return null;
  const locationId = makeRoundedLocationId(c.lat, c.lon);
  const countryCode = String(raw.countryCode || "").toUpperCase().slice(0, 2);
  const allowedRegions = new Set(["EUROPE", "NORTH_AMERICA", "SOUTH_AMERICA", "ASIA", "AFRICA", "OCEANIA"]);
  const region = allowedRegions.has(raw.region) ? raw.region : inferRegionFromLatLon(c.lat, c.lon);
  const label = String(raw.label || locationId).trim().slice(0, 80);
  const stationHint = typeof raw.stationIcao === "string" && /^[A-Z]{4}$/.test(raw.stationIcao.toUpperCase())
    ? raw.stationIcao.toUpperCase()
    : null;
  return {
    locationId,
    id: locationId,
    lat: c.lat,
    lon: c.lon,
    label,
    countryCode,
    region,
    stationIcao: stationHint,
    isUserLocation: true,
  };
}

/**
 * Reads all enabled user-saved rounded locations and deduplicates them by locationId.
 * Falls back to the provided defaultStations ONLY when no user has saved a location yet
 * (explicitly tagged `isUserLocation: false` so provenance is transparent).
 */
export async function collectActiveTrackedLocations(db, defaultStations = []) {
  const byId = new Map();
  try {
    const snap = await db.collection("user_locations").where("enabled", "==", true).limit(200).get();
    for (const doc of snap.docs) {
      const loc = normalizeLocationDoc(doc.data());
      if (loc && !byId.has(loc.locationId)) {
        byId.set(loc.locationId, loc);
      }
    }
  } catch (err) {
    // Let caller log/decide; do not silently swallow unexpected errors unless empty collection
    throw err;
  }

  if (byId.size > 0) {
    return Array.from(byId.values());
  }

  // Transparent fallback to default reference stations until a user shares/selects a location
  for (const st of defaultStations) {
    const c = clampLatLon(st.lat, st.lon);
    if (!c) continue;
    const locId = st.icao || makeRoundedLocationId(c.lat, c.lon);
    if (!byId.has(locId)) {
      byId.set(locId, {
        locationId: locId,
        id: locId,
        lat: c.lat,
        lon: c.lon,
        label: st.city || locId,
        countryCode: st.countryCode || "",
        region: st.region || inferRegionFromLatLon(c.lat, c.lon),
        stationIcao: st.icao || null,
        isUserLocation: false,
      });
    }
  }
  return Array.from(byId.values());
}

/**
 * Fetches the nearest real METAR weather-station observation from aviationweather.gov
 * within a bounding box around (lat, lon). Returns null if no real station reported.
 */
export async function fetchNearestMetarObservation(
  lat,
  lon,
  {
    stationIcao = null,
    fetchImpl = fetch,
    timeoutMs = 15000,
    maxRadiusDeg = 1.5,
    maxDistanceKm = 150,
    hoursBack = 2,
  } = {}
) {
  const url = stationIcao
    ? `https://aviationweather.gov/api/data/metar?ids=${encodeURIComponent(stationIcao)}&format=json&hours=${hoursBack}`
    : `https://aviationweather.gov/api/data/metar?bbox=${(lat - maxRadiusDeg).toFixed(2)},${(lon - maxRadiusDeg).toFixed(2)},${(lat + maxRadiusDeg).toFixed(2)},${(lon + maxRadiusDeg).toFixed(2)}&format=json&hours=${hoursBack}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetchImpl(url, {
      headers: { "User-Agent": "CyberWeatherFunctions/2.0", Accept: "application/json" },
      signal: controller.signal,
    });
    if (!resp.ok) {
      throw new Error(`METAR HTTP ${resp.status}`);
    }
    const rows = await resp.json();
    if (!Array.isArray(rows) || rows.length === 0) return null;

    let best = null;
    let bestDistKm = Infinity;
    for (const row of rows) {
      const obsEpochSec = Number(row?.obsTime || 0);
      const rLat = Number(row?.lat);
      const rLon = Number(row?.lon);
      if (!Number.isFinite(obsEpochSec) || obsEpochSec <= 0) continue;
      const distKm = Number.isFinite(rLat) && Number.isFinite(rLon)
        ? haversineKm(lat, lon, rLat, rLon)
        : (stationIcao ? 0 : Infinity);
      if (distKm > maxDistanceKm) continue;
      if (distKm < bestDistKm || (Math.abs(distKm - bestDistKm) < 1 && obsEpochSec > (best?.obsEpochSec || 0))) {
        bestDistKm = distKm;
        const wspdKt = row.wspd == null ? null : Number(row.wspd);
        const wxString = String(row.wxString || "").trim().slice(0, 64);
        const tempC = row.temp != null && Number.isFinite(Number(row.temp)) ? Number(row.temp) : null;
        const pressureHpa = row.altim != null && Number.isFinite(Number(row.altim)) ? Number(row.altim) : null;
        const windKmh = Number.isFinite(wspdKt) ? Math.round(wspdKt * 1.852 * 10) / 10 : null;
        const windDirDeg = row.wdir != null && Number.isFinite(Number(row.wdir)) ? ((Math.round(Number(row.wdir)) % 360) + 360) % 360 : null;
        const precipMm = row.precip != null && Number.isFinite(Number(row.precip)) ? Math.max(0, Number(row.precip)) : null;

        best = {
          stationId: String(row.icaoId || stationIcao || "UNKNOWN").toUpperCase(),
          distanceKm: Number(bestDistKm.toFixed(1)),
          obsEpochSec,
          obsAtUtc: new Date(obsEpochSec * 1000).toISOString(),
          tempC,
          windKmh,
          windDirDeg,
          pressureHpa,
          precipMm,
          rainObserved: (precipMm != null && precipMm > 0) || /RA|DZ|TS|SH|SN/.test(wxString),
          wxString,
          rawOb: String(row.rawOb || "").slice(0, 512),
          source: "aviationweather_metar",
        };
      }
    }
    return best;
  } finally {
    clearTimeout(timer);
  }
}
