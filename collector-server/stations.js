export const WEATHER_MODELS = [
  { apiId: "ecmwf_ifs025", displayName: "ECMWF IFS", regionalOnly: false },
  { apiId: "ecmwf_aifs025_single", displayName: "ECMWF AIFS", regionalOnly: false },
  { apiId: "icon_global", displayName: "ICON", regionalOnly: false },
  { apiId: "gfs_global", displayName: "GFS", regionalOnly: false },
  { apiId: "meteoswiss_icon_ch2", displayName: "ICON-CH2", regionalOnly: true },
  { apiId: "meteofrance_arome_france", displayName: "AROME", regionalOnly: true },
];

/**
 * Identical 20 airport stations as the Android app:
 * 10 in Europe, 10 across all other 5 inhabited continents.
 */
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
  // Other continents (10 — NA, SA, AS, AF, OC)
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

export const LEAD_TARGETS = [0, 6, 12, 24, 36, 48, 72];
