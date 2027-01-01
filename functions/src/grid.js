/**
 * Switzerland & Liechtenstein ~20 km grid generator and FCM topic mapper.
 * Grid cell IDs are deterministic so the Android app computes and subscribes
 * to its FCM topic strictly on-device — the server NEVER stores user locations.
 */

export const GRID_CONFIG = {
  latMin: 45.80,
  latMax: 47.82,
  lonMin: 5.90,
  lonMax: 10.52,
  // 0.18 deg lat ≈ 20.0 km; 0.26 deg lon ≈ 19.8 km at 46.8°N
  latStep: 0.18,
  lonStep: 0.26,
  topicPrefix: "cw_chli",
};

// Simplified conservative outer border polygon for Switzerland + Liechtenstein
// (slightly padded by ~0.12° so border towns like Geneva, Basel, Chiasso, Vaduz are always included).
const CH_LI_BORDER_POLYGON = [
  [46.12, 5.88],
  [46.50, 6.02],
  [46.92, 6.45],
  [47.52, 6.82],
  [47.66, 7.52],
  [47.86, 8.55],
  [47.64, 9.25],
  [47.55, 9.68],
  [47.34, 9.62], // Liechtenstein north/east edge
  [47.12, 9.68],
  [47.02, 10.58], // Grisons / Engadin east
  [46.52, 10.58],
  [46.22, 10.22],
  [46.18, 9.55],
  [45.78, 9.15], // Chiasso south
  [46.02, 8.60],
  [45.82, 8.05],
  [45.80, 7.10],
  [45.98, 6.72],
  [46.12, 5.88],
];

// Alpine crest / South-side polygon used for regional rain & snow thresholds
// (MeteoSchweiz uses higher rain/snow height cutoffs south of the Alps / Simplon / Ticino).
const SOUTH_ALPS_POLYGON = [
  [46.28, 8.00],
  [46.58, 8.45],
  [46.62, 9.35],
  [46.45, 9.75],
  [46.18, 10.25],
  [45.78, 9.18],
  [45.82, 8.00],
  [46.28, 8.00],
];

// Approximate Verbano / Valle Maggia polygon (Locarno, Ascona, Brissago, Maggiatal)
// for MeteoSchweiz 2021 rain thresholds: 110 / 150 / 200 / 250 mm in 24h.
// Note: Approximate 20 km grid mapping (official warning regions use exact canton polygons).
const VERBANO_MAGGIA_POLYGON = [
  [46.10, 8.42],
  [46.50, 8.42],
  [46.50, 8.92],
  [46.10, 8.92],
  [46.10, 8.42],
];

// Approximate Canton Fribourg polygon (uses Deutschschweiz snow thresholds 10/15/30/50 cm).
const FRIBOURG_POLYGON = [
  [46.46, 6.82],
  [46.96, 6.80],
  [47.00, 7.36],
  [46.58, 7.38],
  [46.46, 7.05],
  [46.46, 6.82],
];

// Approximate Romandie / Westschweiz outer polygon (GE, VD, NE, JU, Lower Valais)
// for snow thresholds 8/12/30/50 cm when NOT inside Fribourg.
const WEST_CH_POLYGON = [
  [45.95, 5.88],
  [46.50, 6.02],
  [47.52, 6.82],
  [47.52, 7.50],
  [47.16, 7.45],
  [46.98, 7.12],
  [46.46, 7.12],
  [46.10, 7.38],
  [45.80, 7.10],
  [45.95, 5.88],
];

export function isPointInPolygon(lat, lon, polygon) {
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || !Array.isArray(polygon) || polygon.length < 3) {
    return false;
  }
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const yi = polygon[i][0];
    const xi = polygon[i][1];
    const yj = polygon[j][0];
    const xj = polygon[j][1];
    const dx = xj - xi;
    const dy = yj - yi;
    const lenSq = dx * dx + dy * dy;
    if (lenSq <= 1e-18) {
      if (Math.abs(lat - yi) <= 1e-9 && Math.abs(lon - xi) <= 1e-9) return true;
      continue;
    }
    const cross = (lat - yi) * dx - (lon - xi) * dy;
    if (Math.abs(cross) <= 1e-9) {
      const dot = (lon - xi) * dx + (lat - yi) * dy;
      if (dot >= -1e-9 && dot <= lenSq + 1e-9) return true;
    }
    const intersects = (yi > lat) !== (yj > lat) && lon < (dx * (lat - yi)) / dy + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

export function isInsideSwitzerlandOrLiechtenstein(lat, lon) {
  return isPointInPolygon(lat, lon, CH_LI_BORDER_POLYGON);
}

export function isSouthOfAlps(lat, lon) {
  return isPointInPolygon(lat, lon, SOUTH_ALPS_POLYGON);
}

export function isVerbanoOrMaggia(lat, lon) {
  return isPointInPolygon(lat, lon, VERBANO_MAGGIA_POLYGON);
}

export function isFribourg(lat, lon) {
  return isPointInPolygon(lat, lon, FRIBOURG_POLYGON);
}

export function isWestChExcludingFribourg(lat, lon) {
  return isPointInPolygon(lat, lon, WEST_CH_POLYGON) && !isFribourg(lat, lon);
}

export function buildTopicForRowCol(row, col) {
  const rStr = String(row).padStart(2, "0");
  const cStr = String(col).padStart(2, "0");
  return `${GRID_CONFIG.topicPrefix}_r${rStr}_c${cStr}`;
}

export function buildChLiGridCells() {
  const cells = [];
  const rows = Math.floor((GRID_CONFIG.latMax - GRID_CONFIG.latMin) / GRID_CONFIG.latStep) + 1;
  const cols = Math.floor((GRID_CONFIG.lonMax - GRID_CONFIG.lonMin) / GRID_CONFIG.lonStep) + 1;

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const lat = Number((GRID_CONFIG.latMin + r * GRID_CONFIG.latStep + GRID_CONFIG.latStep / 2).toFixed(4));
      const lon = Number((GRID_CONFIG.lonMin + c * GRID_CONFIG.lonStep + GRID_CONFIG.lonStep / 2).toFixed(4));
      if (!isInsideSwitzerlandOrLiechtenstein(lat, lon)) continue;
      const cellId = buildTopicForRowCol(r, c);
      cells.push({
        cellId,
        topic: cellId,
        row: r,
        col: c,
        lat,
        lon,
        isSouthAlps: isSouthOfAlps(lat, lon),
        isVerbanoMaggia: isVerbanoOrMaggia(lat, lon),
        isWestChExclFr: isWestChExcludingFribourg(lat, lon),
      });
    }
  }
  return cells;
}

/**
 * Deterministic client-side lookup (identical formula ported to Kotlin CyberWeatherGrid.kt).
 */
export function cellForLatLon(lat, lon) {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  if (!isInsideSwitzerlandOrLiechtenstein(lat, lon)) return null;
  const row = Math.max(0, Math.floor((lat - GRID_CONFIG.latMin) / GRID_CONFIG.latStep));
  const col = Math.max(0, Math.floor((lon - GRID_CONFIG.lonMin) / GRID_CONFIG.lonStep));
  const centerLat = Number((GRID_CONFIG.latMin + row * GRID_CONFIG.latStep + GRID_CONFIG.latStep / 2).toFixed(4));
  const centerLon = Number((GRID_CONFIG.lonMin + col * GRID_CONFIG.lonStep + GRID_CONFIG.lonStep / 2).toFixed(4));
  const cellId = buildTopicForRowCol(row, col);
  return {
    cellId,
    topic: cellId,
    row,
    col,
    lat: centerLat,
    lon: centerLon,
    isSouthAlps: isSouthOfAlps(centerLat, centerLon),
    isVerbanoMaggia: isVerbanoOrMaggia(centerLat, centerLon),
    isWestChExclFr: isWestChExcludingFribourg(centerLat, centerLon),
  };
}

/**
 * Estimates daily Open-Meteo weighted calls to verify compliance with the free non-commercial tier (10,000/day).
 */
export function estimateDailyOpenMeteoBudget({ cellCount, riskIntervalMinutes = 30, riskVarsCount = 6, stationCount = 20, prevRunsPerDay = 1 }) {
  const riskRunsPerDay = Math.floor(1440 / riskIntervalMinutes);
  const riskHttpBatchesPerRun = Math.ceil(cellCount / 25);
  // Open-Meteo counts coordinates x ceil(vars/10) for weighted usage
  const riskWeightFactor = Math.ceil(riskVarsCount / 10);
  const riskCoordCallsPerDay = cellCount * riskRunsPerDay * riskWeightFactor;
  const riskHttpRequestsPerDay = riskHttpBatchesPerRun * riskRunsPerDay;
  // Hourly 20-station collector (4 vars, 4 days, 6 models -> conservative 1 call per station/run)
  const collectorCallsPerDay = stationCount * 24;
  // Previous Runs API (12 vars -> weight factor 2, 14 days)
  const prevRunsCallsPerDay = stationCount * prevRunsPerDay * 2;
  const totalEstimatedWeightedCalls = riskCoordCallsPerDay + collectorCallsPerDay + prevRunsCallsPerDay;
  return {
    cellCount,
    riskRunsPerDay,
    riskHttpRequestsPerDay,
    riskCoordCallsPerDay,
    collectorCallsPerDay,
    prevRunsCallsPerDay,
    totalEstimatedWeightedCalls,
    freeTierDailyLimit: 10000,
    withinFreeTier: totalEstimatedWeightedCalls < 10000,
  };
}
