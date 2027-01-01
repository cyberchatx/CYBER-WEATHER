/**
 * CYBER WEATHER Risk 1–10 Engine (strictly labeled "nicht amtlich").
 *
 * Thresholds aligned to MeteoSchweiz "Beschreibung der Warnschwellen" (Stand Mai 2021):
 *   https://www.natural-hazards.ch/content/dam/de/umgang-naturgefahren/gefahrenstufen/Beschreibung_Warnschwellen_de_2021.pdf
 *
 * Exact level mapping:
 *   - Stufe 1 (Grün):      1–3  (keine Warnung, nur in der App)
 *   - Stufe 2 (Gelb):      4–6  (Push erlaubt)
 *   - Stufe 3 (Orange):    7–8  (Push erlaubt)
 *   - Stufe 4 (Rot):       9    (Push erlaubt)
 *   - Stufe 5 (Dunkelrot): 10   (Push erlaubt)
 *
 * No invented warning thresholds:
 *   - Where MeteoSchweiz defines NO Stufe 2 or Stufe 5 (e.g. Gewitter only 3–4,
 *     Hitze only 3–4, Bodenfrost only Stufe 2, Glätte max. Stufe 2 except widespread
 *     freezing rain), this engine does NOT invent extra levels.
 *   - Any unavoidable model/grid proxy (e.g. 20 km neighbour check for "verbreitet",
 *     Open-Meteo soil_temperature_0cm as proxy for 5 cm ground frost, linear sub-band
 *     spread inside 4–6 and 7–8) is explicitly flagged in `customSupplements`.
 *
 * Hard safety invariant: final score is NEVER lower than an active official warning:
 *   - Official Minor / Moderate (Stufe 2, Gelb) -> minimum 4
 *   - Official Severe (Stufe 3, Orange)         -> minimum 7
 *   - Official Extreme (Stufe 4–5, Rot)         -> minimum 9
 */

export const RISK_BAND = {
  GREEN: "GREEN",
  YELLOW: "YELLOW",
  RED: "RED",
};

export const RISK_LABEL_NON_OFFICIAL = "nicht amtlich";

export const THRESHOLDS_SOURCE_VERSION =
  "MeteoSchweiz Warnschwellen (Stand Mai 2021; keine neuere Beschreibung_Warnschwellen_de_*.pdf gefunden)";

export const THRESHOLDS_TABLE = {
  windGustKmh: {
    source: "MeteoSchweiz 2021 Böenspitzen (Übergangshöhe 1000 m Nord, 1600 m Alpen/Süd)",
    lowland: { s2: 70, s3: 90, s4: 110, s5: 140 },
    mountain: { s2: 100, s3: 130, s4: 160, s5: 200 },
    customSupplement: "Keine Zusatzstufen; Sub-Skala innerhalb Stufe 2 (4–6) und Stufe 3 (7–8) linear interpoliert (eigene Ergänzung).",
  },
  heavyRain24hMm: {
    source: "MeteoSchweiz 2021 Regen 24 h",
    north: { s2: 30, s3: 50, s4: 80, s5: 120 },
    south: { s2: 70, s3: 100, s4: 130, s5: 160 },
    verbanoMaggia: { s2: 110, s3: 150, s4: 200, s5: 250 },
    customSupplement: "Keine Zusatz-Stundenschwelle erfunden (Starkregen/h nur bei Gewitter). Region Verbano/Maggiatal auf 20-km-Raster angenähert (eigene Ergänzung).",
  },
  snow24hCm: {
    source: "MeteoSchweiz 2021 Neuschnee 24 h (< 800 m Nord / < 1600 m Süd)",
    germanChAndFr: { s2: 10, s3: 15, s4: 30, s5: 50 },
    westChAndSouth: { s2: 8, s3: 12, s4: 30, s5: 50 },
    mountain: { s2: 20, s3: 40, s4: 60, s5: 90 },
    customSupplement: "Bergschwellen (>= 800 m Nord / >= 1600 m Süd) aus veröffentlichter MeteoSchweiz-Übersicht ergänzt (nicht im Tiefland-Auszug enthalten). FR/Westschweiz-Abgrenzung auf 20-km-Raster angenähert (eigene Ergänzung).",
  },
  blackIce: {
    source: "MeteoSchweiz 2021 Glätte & vereisender Regen (nur < 800 m Nord / < 1600 m Süd)",
    criteria: "Vereisender Regen: lokal = Stufe 2 (4–6), verbreitet (<= 2 mm) = Stufe 3 (7–8), verbreitet (> 2 mm) = Stufe 4 (9). Übrige Glätte: höchstens Stufe 2 (4–5). Über 800 m (Süden 1600 m): keine Glätte-Warnung.",
    customSupplement: "'Verbreitet' wird aus >= 2 Nachbarzellen im 20-km-Raster geschätzt (eigene Ergänzung, ohne Nachbarprüfung konservativ 'lokal').",
  },
  thunderstorm: {
    source: "MeteoSchweiz 2021 Gewitter (nur Stufe 3 und Stufe 4 definiert)",
    s3: { gustKmh: 90, rainMmH: 30 },
    s4: { gustKmhExclusive: 120, rainMmHExclusive: 50 },
    customSupplement: "Keine Stufe 2 oder Stufe 5 erfunden. WMO 95/96/99 unterhalb 90 km/h bzw. 30 mm/h bleibt Grün (1).",
  },
  heatMeanTempC: {
    source: "MeteoSchweiz 2021 Hitze (T_mean 24 h; nur Stufe 3 und Stufe 4)",
    s3: { meanTempC: 25, days: 3 },
    s4: { meanTempC: 27, days: 3 },
    customSupplement: "Keine Stufe 2 oder Stufe 5 erfunden. 1–2 Tage >= 25 °C bleiben Grün (1).",
  },
  groundFrost: {
    source: "MeteoSchweiz 2021 Bodenfrost (kein Luftfrost-Alarm!)",
    criteria: "Nur 15.03.–31.10., nur < 600 m, nur Bodentemperatur < 0 °C -> Stufe 2 (4).",
    customSupplement: "Open-Meteo liefert soil_temperature_0cm statt 5-cm-Luftthermometer über Gras (Proxy = eigene Ergänzung; fehlt soilTemp, kein Fallback auf Lufttemperatur 2 m!).",
  },
};

export function bandForScore(score) {
  if (score >= 7) return RISK_BAND.RED;
  if (score >= 4) return RISK_BAND.YELLOW;
  return RISK_BAND.GREEN;
}

export function bandRank(band) {
  if (band === RISK_BAND.RED) return 3;
  if (band === RISK_BAND.YELLOW) return 2;
  return 1;
}

/**
 * Exact level -> Risk 1–10 conversion:
 *   Stufe 1 -> 1 (Grün)
 *   Stufe 2 -> 4..6 (Gelb)
 *   Stufe 3 -> 7..8 (Rot)
 *   Stufe 4 -> 9 (Rot)
 *   Stufe 5 -> 10 (Rot)
 */
export function levelToScore(level, fractionWithinBand = 0) {
  if (level >= 5) return 10;
  if (level === 4) return 9;
  if (level === 3) return fractionWithinBand >= 0.5 ? 8 : 7;
  if (level === 2) {
    if (fractionWithinBand >= 0.67) return 6;
    if (fractionWithinBand >= 0.33) return 5;
    return 4;
  }
  return 1;
}

function scoreAscendingThresholds(value, th) {
  if (!Number.isFinite(value) || value < 0) return null;
  if (value >= th.s5) return 10;
  if (value >= th.s4) return 9;
  if (value >= th.s3) return levelToScore(3, (value - th.s3) / (th.s4 - th.s3));
  if (value >= th.s2) return levelToScore(2, (value - th.s2) / (th.s3 - th.s2));
  return 1;
}

export function scoreWindGust(gustKmh, elevationM = 500, isAlpsOrSouth = false) {
  const cutoff = isAlpsOrSouth ? 1600 : 1000;
  const th = elevationM >= cutoff ? THRESHOLDS_TABLE.windGustKmh.mountain : THRESHOLDS_TABLE.windGustKmh.lowland;
  return scoreAscendingThresholds(gustKmh, th);
}

/**
 * Regen 24 h (MeteoSchweiz 2021):
 *   - Nord:             30 / 50 / 80 / 120 mm
 *   - Süd:              70 / 100 / 130 / 160 mm
 *   - Verbano/Maggia:  110 / 150 / 200 / 250 mm
 * No unverified hourly non-thunderstorm spike threshold added!
 */
export function scoreHeavyRain(precip24hMm, { isSouthAlps = false, isVerbanoMaggia = false } = {}) {
  let th = THRESHOLDS_TABLE.heavyRain24hMm.north;
  if (isVerbanoMaggia) th = THRESHOLDS_TABLE.heavyRain24hMm.verbanoMaggia;
  else if (isSouthAlps) th = THRESHOLDS_TABLE.heavyRain24hMm.south;
  return scoreAscendingThresholds(precip24hMm, th);
}

/**
 * Neuschnee 24 h (MeteoSchweiz 2021):
 *   - Deutschschweiz & FR (< 800 m):               10 / 15 / 30 / 50 cm
 *   - Übrige Westschweiz (< 800 m) & Süd (< 1600 m): 8 / 12 / 30 / 50 cm
 *   - Berge (>= 800 m Nord / >= 1600 m Süd):       20 / 40 / 60 / 90 cm (supplemented from overview)
 */
export function scoreSnow(snow24hCm, elevationM = 500, { isSouthAlps = false, isWestChExclFr = false } = {}) {
  const cutoff = isSouthAlps ? 1600 : 800;
  let th;
  if (elevationM >= cutoff) {
    th = THRESHOLDS_TABLE.snow24hCm.mountain;
  } else if (isWestChExclFr || isSouthAlps) {
    th = THRESHOLDS_TABLE.snow24hCm.westChAndSouth;
  } else {
    th = THRESHOLDS_TABLE.snow24hCm.germanChAndFr;
  }
  return scoreAscendingThresholds(snow24hCm, th);
}

export function hasFreezingRainInHours(hourlyPoints) {
  if (!Array.isArray(hourlyPoints)) return false;
  return hourlyPoints.some((pt) => {
    const code = pt?.weatherCode ?? 0;
    return code === 56 || code === 57 || code === 66 || code === 67;
  });
}

/**
 * Custom grid-level approximation (eigene Ergänzung): marks cells with freezing rain
 * as "widespread" if >= 2 neighbouring cells (row/col distance <= 1) also show freezing rain.
 */
export function detectWidespreadFreezingRainCells(cellEntries) {
  const freezingCoords = new Set();
  const byCell = new Map();
  for (const entry of cellEntries) {
    if (hasFreezingRainInHours(entry.hourlyNext24h)) {
      freezingCoords.add(`${entry.cell.row}:${entry.cell.col}`);
      byCell.set(entry.cell.cellId, entry.cell);
    }
  }
  const widespreadIds = new Set();
  for (const [cellId, cell] of byCell.entries()) {
    let neighbors = 0;
    for (let dr = -1; dr <= 1; dr++) {
      for (let dc = -1; dc <= 1; dc++) {
        if (dr === 0 && dc === 0) continue;
        if (freezingCoords.has(`${cell.row + dr}:${cell.col + dc}`)) neighbors++;
      }
    }
    if (neighbors >= 2) widespreadIds.add(cellId);
  }
  return widespreadIds;
}

/**
 * Glätte & vereisender Regen (MeteoSchweiz 2021):
 *   - Über 800 m (Süden: 1600 m): keine Glätte-Warnung -> 1
 *   - Vereisender Regen (WMO 56, 57, 66, 67):
 *       * lokal (isWidespread = false):               Stufe 2 (5; 4 bei < 0.5 mm)
 *       * verbreitet (isWidespread = true, <= 2 mm):  Stufe 3 (7)
 *       * verbreitet (isWidespread = true, > 2 mm):   Stufe 4 (9)
 *   - Übrige Glätte (Niederschlag/Schnee bei T <= 0 °C): höchstens Stufe 2 (4)
 */
export function scoreBlackIce(hourlyPoints, { elevationM = 500, isSouthAlps = false, isWidespreadFreezingRain = false } = {}) {
  if (!Array.isArray(hourlyPoints) || hourlyPoints.length === 0) return null;
  const cutoff = isSouthAlps ? 1600 : 800;
  if (elevationM > cutoff) return 1;

  let maxScore = 1;
  let totalFreezingRainMm = 0;
  let sawFreezingRain = false;

  for (const pt of hourlyPoints) {
    const t = pt.tempC;
    const p = Number.isFinite(pt.precipMm) ? pt.precipMm : 0;
    const sn = Number.isFinite(pt.snowCm) ? pt.snowCm : 0;
    const code = pt.weatherCode ?? 0;

    const isFreezingRain = code === 56 || code === 57 || code === 66 || code === 67;
    if (isFreezingRain) {
      sawFreezingRain = true;
      totalFreezingRainMm += Number.isFinite(pt.freezingRainMm) ? pt.freezingRainMm : p;
    } else if (Number.isFinite(t) && t <= 0.0 && (p >= 0.1 || sn >= 0.1)) {
      // Other slipperiness strictly capped at Stufe 2 (score 4)
      maxScore = Math.max(maxScore, 4);
    }
  }

  if (sawFreezingRain) {
    if (isWidespreadFreezingRain) {
      // Strictly > 2 mm for Stufe 4 (9); <= 2 mm is Stufe 3 (7)
      maxScore = Math.max(maxScore, totalFreezingRainMm > 2.0 ? 9 : 7);
    } else {
      // Local freezing rain is Stufe 2 (4..5)
      maxScore = Math.max(maxScore, totalFreezingRainMm >= 0.5 ? 5 : 4);
    }
  }

  return maxScore;
}

/**
 * Gewitter (MeteoSchweiz 2021 — NUR Stufe 3 und Stufe 4):
 *   - Stufe 3 (7–8): Gewitter (WMO 95/96/99) UND (Böen >= 90 km/h ODER Regen >= 30 mm/h)
 *   - Stufe 4 (9):   Gewitter (WMO 95/96/99) UND (Böen > 120 km/h ODER Regen > 50 mm/h)
 *   - Keine Stufe 2, keine Stufe 5 erfunden!
 */
export function scoreThunderstorm(hourlyPoints) {
  if (!Array.isArray(hourlyPoints) || hourlyPoints.length === 0) return null;
  let maxScore = 1;
  for (const pt of hourlyPoints) {
    const code = pt.weatherCode ?? 0;
    const isThunder = code === 95 || code === 96 || code === 99;
    if (!isThunder) continue;

    const gust = Number.isFinite(pt.gustKmh) ? pt.gustKmh : 0;
    const rainH = Number.isFinite(pt.precipMm) ? pt.precipMm : 0;

    if (gust > 120 || rainH > 50) {
      maxScore = Math.max(maxScore, 9); // Stufe 4
    } else if (gust >= 90 || rainH >= 30) {
      const highS3 = gust >= 105 || rainH >= 40;
      maxScore = Math.max(maxScore, highS3 ? 8 : 7); // Stufe 3
    }
  }
  return maxScore;
}

/**
 * Hitze (MeteoSchweiz 2021 — NUR Stufe 3 und Stufe 4):
 *   - Stufe 3 (7–8): >= 3 aufeinanderfolgende Tage mit T_mean >= 25 °C
 *   - Stufe 4 (9):   >= 3 aufeinanderfolgende Tage mit T_mean >= 27 °C
 *   - Keine Stufe 2 (1–2 Tage) und keine Stufe 5 erfunden!
 */
export function scoreHeat(dailyMeanTempsC) {
  if (!Array.isArray(dailyMeanTempsC) || dailyMeanTempsC.length === 0) return null;
  const valid = dailyMeanTempsC.filter((v) => Number.isFinite(v));
  if (valid.length === 0) return null;

  let streak25 = 0;
  let streak27 = 0;
  let maxStreak25 = 0;
  let maxStreak27 = 0;
  let maxDay = -999;

  for (const t of valid) {
    if (t > maxDay) maxDay = t;
    streak25 = t >= 25 ? streak25 + 1 : 0;
    streak27 = t >= 27 ? streak27 + 1 : 0;
    maxStreak25 = Math.max(maxStreak25, streak25);
    maxStreak27 = Math.max(maxStreak27, streak27);
  }

  if (maxStreak27 >= 3) return 9; // Stufe 4
  if (maxStreak25 >= 3) return maxDay >= 26.0 ? 8 : 7; // Stufe 3
  return 1;
}

/**
 * Checks whether a date (YYYY-MM-DD or ISO timestamp) lies inside the official
 * MeteoSchweiz ground-frost warning season: 15.03. through 31.10. inclusive.
 */
export function isInGroundFrostSeason(dateIso) {
  if (typeof dateIso !== "string") return false;
  const m = dateIso.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return false;
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 3 || month > 10) return false;
  if (month === 3) return day >= 15;
  return true; // Apr..Oct inclusive (Oct has 31 days)
}

/**
 * Bodenfrost (MeteoSchweiz 2021 — KEIN Luftfrost-Alarm!):
 *   - Nur im Zeitraum 15.03.–31.10.
 *   - Nur unter 600 m (elevationM < 600)
 *   - Nur Bodentemperatur (< 0 °C, offiziell in 5 cm Höhe über Gras)
 *   - Immer Stufe 2 (score = 4)
 *   - Gibt null zurück, falls Bodentemperatur fehlt (kein Fallback auf 2m-Lufttemperatur!).
 */
export function scoreGroundFrost(minSoilTempC, { elevationM = 500, dateIso = "" } = {}) {
  if (!Number.isFinite(minSoilTempC)) return null;
  if (!isInGroundFrostSeason(dateIso)) return 1;
  if (elevationM >= 600) return 1;
  return minSoilTempC < 0.0 ? 4 : 1; // Stufe 2 (4)
}

/**
 * Maps official MeteoAlarm severity to minimum CYBER WEATHER risk score:
 *   - Minor / Moderate (Stufe 2, Gelb) -> >= 4
 *   - Severe (Stufe 3, Orange)         -> >= 7
 *   - Extreme (Stufe 4–5, Rot)         -> >= 9
 */
export function officialFloorFromSeverity(severity) {
  const s = String(severity || "").trim().toLowerCase();
  if (s === "extreme") return 9;
  if (s === "severe") return 7;
  if (s === "moderate" || s === "minor") return 4;
  return 1;
}

/**
 * Computes combined Risk 1–10 for one cell using all 7 hazards (highest wins),
 * then enforces the official MeteoAlarm floor.
 */
export function computeCellRisk({
  elevationM = 500,
  isSouthAlps = false,
  isVerbanoMaggia = false,
  isWestChExclFr = false,
  isWidespreadFreezingRain = false,
  referenceDateIso = "",
  forecastAvailable = false,
  hourlyNext24h = [],
  dailyMeanTempsC = [],
  officialStatus = "NO_DATA", // "ACTIVE" | "CLEAR" | "NO_DATA"
  officialAlerts = [],
}) {
  let officialFloor = 1;
  let maxOfficialSeverity = "";
  const rankSev = (s) => {
    const l = String(s || "").toLowerCase();
    if (l === "extreme") return 4;
    if (l === "severe") return 3;
    if (l === "moderate") return 2;
    if (l === "minor") return 1;
    return 0;
  };

  if (officialStatus === "ACTIVE" && Array.isArray(officialAlerts)) {
    for (const a of officialAlerts) {
      const f = officialFloorFromSeverity(a.severity);
      if (f > officialFloor) officialFloor = f;
      if (rankSev(a.severity) > rankSev(maxOfficialSeverity)) maxOfficialSeverity = a.severity;
    }
  }

  const hazards = {
    wind: null,
    heavyRain: null,
    snow: null,
    blackIce: null,
    thunderstorm: null,
    heat: null,
    groundFrost: null,
  };

  const customSupplementsUsed = [];

  if (forecastAvailable && Array.isArray(hourlyNext24h) && hourlyNext24h.length > 0) {
    const maxGust = Math.max(...hourlyNext24h.map((p) => (Number.isFinite(p.gustKmh) ? p.gustKmh : -1)));
    const sumRain24 = hourlyNext24h.reduce((acc, p) => acc + (Number.isFinite(p.precipMm) ? p.precipMm : 0), 0);
    const sumSnow24 = hourlyNext24h.reduce((acc, p) => acc + (Number.isFinite(p.snowCm) ? p.snowCm : 0), 0);
    const validSoilTemps = hourlyNext24h
      .map((p) => p.soilTempC)
      .filter((v) => Number.isFinite(v));
    const minSoilTemp = validSoilTemps.length > 0 ? Math.min(...validSoilTemps) : NaN;

    hazards.wind = maxGust >= 0 ? scoreWindGust(maxGust, elevationM, isSouthAlps) : null;
    hazards.heavyRain = scoreHeavyRain(sumRain24, { isSouthAlps, isVerbanoMaggia });
    hazards.snow = scoreSnow(sumSnow24, elevationM, { isSouthAlps, isWestChExclFr });
    hazards.blackIce = scoreBlackIce(hourlyNext24h, { elevationM, isSouthAlps, isWidespreadFreezingRain });
    hazards.thunderstorm = scoreThunderstorm(hourlyNext24h);
    hazards.heat = scoreHeat(dailyMeanTempsC);
    hazards.groundFrost = Number.isFinite(minSoilTemp)
      ? scoreGroundFrost(minSoilTemp, { elevationM, dateIso: referenceDateIso })
      : null;

    if (elevationM >= (isSouthAlps ? 1600 : 800) && hazards.snow >= 4) {
      customSupplementsUsed.push("Schnee-Bergschwelle (20/40/60/90 cm) aus Übersicht ergänzt");
    }
    if (isWidespreadFreezingRain) {
      customSupplementsUsed.push("Verbreiteter vereisender Regen über 20-km-Nachbarzellen angenähert");
    }
    if (hazards.groundFrost != null && hazards.groundFrost >= 4) {
      customSupplementsUsed.push("Bodenfrost nutzt Open-Meteo soil_temperature_0cm als Proxy für 5 cm über Boden");
    }
  }

  let rawModelScore = null;
  let dominantHazard = "none";
  for (const [k, val] of Object.entries(hazards)) {
    if (val == null) continue;
    if (rawModelScore == null || val > rawModelScore) {
      rawModelScore = val;
      dominantHazard = k;
    }
  }

  const dataComplete = forecastAvailable && officialStatus !== "NO_DATA";

  if (rawModelScore == null && officialStatus !== "ACTIVE") {
    return {
      dataAvailable: false,
      dataComplete: false,
      score: null,
      band: null,
      rawModelScore: null,
      officialFloor: null,
      dominantHazard: "unknown",
      hazards,
      riskIsOfficial: false,
      riskLabel: RISK_LABEL_NON_OFFICIAL,
      thresholdsVersion: THRESHOLDS_SOURCE_VERSION,
      customSupplementsUsed,
      officialStatus,
      maxOfficialSeverity: "",
    };
  }

  const baseScore = rawModelScore ?? 1;
  const finalScore = Math.min(10, Math.max(baseScore, officialFloor));
  const raisedByOfficial = officialFloor > baseScore;

  return {
    dataAvailable: true,
    dataComplete,
    score: finalScore,
    band: bandForScore(finalScore),
    rawModelScore,
    officialFloor,
    dominantHazard: raisedByOfficial ? "official_warning" : dominantHazard,
    hazards,
    riskIsOfficial: false,
    riskLabel: RISK_LABEL_NON_OFFICIAL,
    thresholdsVersion: THRESHOLDS_SOURCE_VERSION,
    customSupplementsUsed,
    officialStatus,
    maxOfficialSeverity,
    raisedByOfficial,
  };
}
