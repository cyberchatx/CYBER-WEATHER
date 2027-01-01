package com.example.data.network

import com.example.data.model.AirportStation
import com.example.data.model.GeocodedPlace
import com.example.data.model.HourlyForecastPoint
import com.example.data.model.LiveMetarObservation
import com.example.data.model.LiveWarningItem
import com.example.data.model.ModelForecastSeries
import com.example.data.model.PreviousRunSample
import com.example.data.model.WarningFeedResult
import com.example.data.model.WeatherModelSpec
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.net.URLEncoder
import java.time.Instant
import java.time.LocalDateTime
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.concurrent.TimeUnit
import kotlin.math.roundToInt

/**
 * Real-data HTTP client for Open-Meteo Forecast API, Open-Meteo Previous Runs API,
 * AviationWeather.gov METAR API, BrightSky (DWD) alerts, NOAA/NWS alerts, and Geocoding.
 * Zero mock data. Returns honest errors or WarningFeedResult.NoData when unavailable.
 */
class WeatherApiClient {

    private val client = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(20, TimeUnit.SECONDS)
        .writeTimeout(15, TimeUnit.SECONDS)
        .build()

    private val userAgent = "CyberWeatherAndroid/1.0 (contact: support@cyberweather.invalid)"

    // In-memory cache (~4m30s) so switching between CH/LI locations reuses the ~2.7 MB feed
    // while a 5-minute periodic refresh always pulls fresh data from MeteoAlarm.
    private val meteoAlarmLock = Any()
    private var cachedChLiFeed: MeteoAlarmParser.ParsedAtomFeed? = null
    private var cachedChLiFetchedAtEpoch: Long = 0L
    private val cachedCapDetails = mutableMapOf<String, Pair<Long, MeteoAlarmParser.CapDetailInfo>>()
    private val meteoAlarmCacheTtlSec: Long = 270L

    private val openMeteoTimeFmt: DateTimeFormatter =
        DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm")

    private fun parseOpenMeteoUtcEpoch(iso: String): Long? = try {
        LocalDateTime.parse(iso.take(16), openMeteoTimeFmt).toEpochSecond(ZoneOffset.UTC)
    } catch (_: Exception) {
        try {
            Instant.parse(iso).epochSecond
        } catch (_: Exception) {
            null
        }
    }

    private fun JSONArray.optNullableDouble(index: Int): Double? {
        if (index < 0 || index >= length() || isNull(index)) return null
        val v = optDouble(index, Double.NaN)
        return if (v.isFinite()) v else null
    }

    /**
     * Fetches hourly forecasts per model separately from Open-Meteo.
     * Queries regional models (ICON-CH2, AROME) only in Europe to avoid unnecessary failures and respect free-tier quotas.
     */
    suspend fun fetchMultiModelForecast(
        lat: Double,
        lon: Double,
        includeRegionalEurope: Boolean
    ): Result<Pair<Long, List<ModelForecastSeries>>> = withContext(Dispatchers.IO) {
        try {
            val requestedModels = WeatherModelSpec.entries.filter {
                !it.regionalOnly || includeRegionalEurope
            }
            val modelsParam = requestedModels.joinToString(",") { it.apiId }
            val url = "https://api.open-meteo.com/v1/forecast" +
                "?latitude=$lat&longitude=$lon" +
                "&hourly=temperature_2m,wind_speed_10m,precipitation,precipitation_probability" +
                "&models=$modelsParam" +
                "&wind_speed_unit=kmh&timezone=UTC&forecast_days=4"

            val body = executeGet(url)
            val json = JSONObject(body)
            val hourly = json.optJSONObject("hourly")
                ?: return@withContext Result.failure(IllegalStateException("Open-Meteo lieferte kein 'hourly'-Feld."))
            val times = hourly.optJSONArray("time")
                ?: return@withContext Result.failure(IllegalStateException("Open-Meteo lieferte keine Zeitachse."))

            val fetchedAtEpoch = Instant.now().epochSecond
            val runEpoch = (fetchedAtEpoch / 3600L) * 3600L

            val seriesList = WeatherModelSpec.entries.map { spec ->
                if (!requestedModels.contains(spec)) {
                    return@map ModelForecastSeries(
                        spec = spec,
                        available = false,
                        points = emptyList(),
                        note = "Außerhalb des Modellgebiets"
                    )
                }

                val suffix = "_${spec.apiId}"
                val temps = hourly.optJSONArray("temperature_2m$suffix")
                    ?: if (requestedModels.size == 1) hourly.optJSONArray("temperature_2m") else null
                val winds = hourly.optJSONArray("wind_speed_10m$suffix")
                    ?: if (requestedModels.size == 1) hourly.optJSONArray("wind_speed_10m") else null
                val precips = hourly.optJSONArray("precipitation$suffix")
                    ?: if (requestedModels.size == 1) hourly.optJSONArray("precipitation") else null
                val probs = hourly.optJSONArray("precipitation_probability$suffix")
                    ?: if (requestedModels.size == 1) hourly.optJSONArray("precipitation_probability") else null

                val points = mutableListOf<HourlyForecastPoint>()
                var nonNullCount = 0
                for (i in 0 until times.length()) {
                    val epoch = parseOpenMeteoUtcEpoch(times.optString(i)) ?: continue
                    val leadHours = ((epoch - runEpoch) / 3600L).toInt()
                    val t = temps?.optNullableDouble(i)
                    val w = winds?.optNullableDouble(i)
                    val p = precips?.optNullableDouble(i)
                    val pp = probs?.optNullableDouble(i)
                    if (t != null || w != null || p != null) nonNullCount++
                    points += HourlyForecastPoint(
                        validEpochSec = epoch,
                        leadHours = leadHours,
                        tempC = t,
                        windKmh = w,
                        precipMm = p,
                        precipProbPct = pp
                    )
                }

                if (nonNullCount == 0) {
                    ModelForecastSeries(
                        spec = spec,
                        available = false,
                        points = emptyList(),
                        note = "Nicht verfügbar für diese Koordinaten"
                    )
                } else {
                    ModelForecastSeries(
                        spec = spec,
                        available = true,
                        points = points.filter { it.leadHours in 0..84 }
                    )
                }
            }

            Result.success(runEpoch to seriesList)
        } catch (e: Exception) {
            Result.failure(e)
        }
    }

    /**
     * Fetches Open-Meteo Previous Runs API data (past 14 days) to compute real initial weights,
     * bias correction, and strict out-of-sample validation for lead buckets 24h, 48h, and 72h.
     */
    suspend fun fetchPreviousRunsSamples(
        lat: Double,
        lon: Double,
        includeRegionalEurope: Boolean
    ): Result<Map<Int, Map<WeatherModelSpec, List<PreviousRunSample>>>> = withContext(Dispatchers.IO) {
        try {
            val requestedModels = WeatherModelSpec.entries.filter {
                !it.regionalOnly || includeRegionalEurope
            }
            val modelsParam = requestedModels.joinToString(",") { it.apiId }
            val vars = listOf(
                "temperature_2m", "temperature_2m_previous_day1", "temperature_2m_previous_day2", "temperature_2m_previous_day3",
                "wind_speed_10m", "wind_speed_10m_previous_day1", "wind_speed_10m_previous_day2", "wind_speed_10m_previous_day3",
                "precipitation", "precipitation_previous_day1", "precipitation_previous_day2", "precipitation_previous_day3"
            ).joinToString(",")

            val url = "https://previous-runs-api.open-meteo.com/v1/forecast" +
                "?latitude=$lat&longitude=$lon" +
                "&hourly=$vars&models=$modelsParam" +
                "&past_days=14&forecast_days=1&wind_speed_unit=kmh&timezone=UTC"

            val body = executeGet(url)
            val json = JSONObject(body)
            val hourly = json.optJSONObject("hourly")
                ?: return@withContext Result.failure(IllegalStateException("Previous Runs API lieferte kein 'hourly'-Feld."))
            val times = hourly.optJSONArray("time")
                ?: return@withContext Result.failure(IllegalStateException("Previous Runs API lieferte keine Zeitachse."))

            val bucketMap = mutableMapOf<Int, MutableMap<WeatherModelSpec, List<PreviousRunSample>>>(
                24 to mutableMapOf(),
                48 to mutableMapOf(),
                72 to mutableMapOf()
            )

            for (spec in requestedModels) {
                val sfx = "_${spec.apiId}"
                val obsT = hourly.optJSONArray("temperature_2m$sfx")
                val obsW = hourly.optJSONArray("wind_speed_10m$sfx")
                val obsP = hourly.optJSONArray("precipitation$sfx")
                if (obsT == null && obsW == null && obsP == null) continue

                for (day in 1..3) {
                    val leadBucket = day * 24
                    val fcT = hourly.optJSONArray("temperature_2m_previous_day$day$sfx")
                    val fcW = hourly.optJSONArray("wind_speed_10m_previous_day$day$sfx")
                    val fcP = hourly.optJSONArray("precipitation_previous_day$day$sfx")
                    if (fcT == null && fcW == null && fcP == null) continue

                    val samples = mutableListOf<PreviousRunSample>()
                    for (i in 0 until times.length()) {
                        val epoch = parseOpenMeteoUtcEpoch(times.optString(i)) ?: continue
                        val oT = obsT?.optNullableDouble(i)
                        val fT = fcT?.optNullableDouble(i)
                        val oW = obsW?.optNullableDouble(i)
                        val fW = fcW?.optNullableDouble(i)
                        val oP = obsP?.optNullableDouble(i)
                        val fP = fcP?.optNullableDouble(i)
                        if ((oT != null && fT != null) || (oW != null && fW != null) || (oP != null && fP != null)) {
                            samples += PreviousRunSample(
                                validEpochSec = epoch,
                                observedTempC = oT,
                                forecastTempC = fT,
                                observedWindKmh = oW,
                                forecastWindKmh = fW,
                                observedPrecipMm = oP,
                                forecastPrecipMm = fP
                            )
                        }
                    }
                    if (samples.isNotEmpty()) {
                        bucketMap[leadBucket]?.put(spec, samples)
                    }
                }
            }

            Result.success(bucketMap)
        } catch (e: Exception) {
            Result.failure(e)
        }
    }

    /**
     * Fetches real METAR observations from aviationweather.gov (batches multiple ICAO codes cleanly).
     */
    suspend fun fetchMetars(icaoIds: List<String>): Result<Map<String, LiveMetarObservation>> = withContext(Dispatchers.IO) {
        if (icaoIds.isEmpty()) return@withContext Result.success(emptyMap())
        try {
            val idsParam = icaoIds.joinToString(",") { it.trim().uppercase() }
            val url = "https://aviationweather.gov/api/data/metar?ids=$idsParam&format=json&hours=2"
            val body = executeGet(url)
            if (body.isBlank() || body.trim() == "[]") {
                return@withContext Result.success(emptyMap())
            }
            val arr = JSONArray(body)
            val nowEpoch = Instant.now().epochSecond
            val result = mutableMapOf<String, LiveMetarObservation>()

            for (i in 0 until arr.length()) {
                val obj = arr.optJSONObject(i) ?: continue
                val icao = obj.optString("icaoId").uppercase()
                if (icao.length < 4) continue
                val obsEpoch = obj.optLong("obsTime", 0L)
                if (obsEpoch <= 0L) continue

                // Keep newest observation per ICAO
                val existing = result[icao]
                if (existing != null && existing.obsEpochSec >= obsEpoch) continue

                val tempC = if (obj.isNull("temp")) null else obj.optDouble("temp", Double.NaN).takeIf { it.isFinite() }
                val wspdKt = if (obj.isNull("wspd")) null else obj.optDouble("wspd", Double.NaN).takeIf { it.isFinite() }
                val windKmh = wspdKt?.let { (it * 1.852 * 10.0).roundToInt() / 10.0 }
                val wdir = if (obj.isNull("wdir")) null else obj.optInt("wdir", -1).takeIf { it in 0..360 }
                val wxString = obj.optString("wxString", "").trim()
                val rawOb = obj.optString("rawOb", "").trim().take(500)
                val hasPrecipVal = !obj.isNull("precip") && obj.optDouble("precip", 0.0) > 0.0
                val rainCode = wxString.contains("RA") || wxString.contains("DZ") ||
                    wxString.contains("TS") || wxString.contains("SH") || wxString.contains("SN")

                result[icao] = LiveMetarObservation(
                    icao = icao,
                    obsEpochSec = obsEpoch,
                    tempC = tempC,
                    windKmh = windKmh,
                    windDirDeg = wdir,
                    rainObserved = hasPrecipVal || rainCode,
                    wxString = wxString,
                    rawOb = rawOb.ifBlank { "METAR $icao" },
                    fetchedAtEpochSec = nowEpoch
                )
            }

            Result.success(result)
        } catch (e: Exception) {
            Result.failure(e)
        }
    }

    /**
     * Fetches official weather warnings verbatim with source attribution.
     *  - Switzerland (CH) & Liechtenstein (LI): MeteoSchweiz via MeteoAlarm Atom Feed (Accept: star/star)
     *  - Germany (DE): DWD via BrightSky API (official German warnings verbatim)
     *  - USA (US): NOAA / NWS active alerts API (official verbatim)
     *  - All other regions or any fetch error: strictly WarningFeedResult.NoData ("Keine Warndaten"), NEVER "Keine Warnung"!
     */
    suspend fun fetchOfficialWarnings(
        countryCode: String,
        lat: Double,
        lon: Double,
        forceRefresh: Boolean = false
    ): WarningFeedResult = withContext(Dispatchers.IO) {
        val nowEpoch = Instant.now().epochSecond
        when (countryCode.uppercase()) {
            "CH", "LI" -> fetchMeteoAlarmChLiAlerts(lat, lon, nowEpoch, forceRefresh)
            "DE" -> fetchBrightSkyDwdAlerts(lat, lon, nowEpoch)
            "US" -> fetchNwsAlerts(lat, lon, nowEpoch)
            else -> WarningFeedResult.NoData(
                reason = "Für Land $countryCode ist noch kein offizieller Warn-Feed angebunden."
            )
        }
    }

    private fun fetchMeteoAlarmChLiAlerts(
        lat: Double,
        lon: Double,
        nowEpoch: Long,
        forceRefresh: Boolean
    ): WarningFeedResult {
        return try {
            val feed = getOrLoadMeteoAlarmFeed(nowEpoch, forceRefresh)
            val candidates = MeteoAlarmParser.findCandidateEntriesForPoint(feed, lat, lon, nowEpoch)
            val capDetails = mutableMapOf<String, MeteoAlarmParser.CapDetailInfo>()

            for (entry in candidates.take(8)) {
                val capUrl = entry.capXmlUrl
                if (!capUrl.startsWith("https://")) continue
                val cached = synchronized(meteoAlarmLock) {
                    cachedCapDetails[capUrl]?.takeIf { !forceRefresh && (nowEpoch - it.first) < meteoAlarmCacheTtlSec }?.second
                }
                if (cached != null) {
                    capDetails[capUrl] = cached
                } else {
                    try {
                        val xml = executeGet(capUrl, accept = "*/*")
                        val parsed = MeteoAlarmParser.parseCapDetailXml(xml)
                        if (parsed != null) {
                            synchronized(meteoAlarmLock) {
                                if (cachedCapDetails.size > 64) cachedCapDetails.clear()
                                cachedCapDetails[capUrl] = nowEpoch to parsed
                            }
                            capDetails[capUrl] = parsed
                        }
                    } catch (_: Exception) {
                        // Do NOT fabricate text; Atom entry fields remain verbatim fallback.
                    }
                }
            }

            MeteoAlarmParser.evaluateFeedForLocation(
                feed = feed,
                lat = lat,
                lon = lon,
                nowEpochSec = nowEpoch,
                capDetailsByUrl = capDetails
            )
        } catch (e: Exception) {
            WarningFeedResult.NoData(
                reason = "MeteoAlarm-Abruf fehlgeschlagen: ${e.message ?: "Unbekannter Fehler"}",
                source = MeteoAlarmParser.SOURCE_LABEL,
                disclaimer = MeteoAlarmParser.ALARM_DISCLAIMER,
                delayNotice = MeteoAlarmParser.DELAY_NOTICE
            )
        }
    }

    private fun getOrLoadMeteoAlarmFeed(nowEpoch: Long, forceRefresh: Boolean): MeteoAlarmParser.ParsedAtomFeed {
        synchronized(meteoAlarmLock) {
            val existing = cachedChLiFeed
            if (!forceRefresh && existing != null && (nowEpoch - cachedChLiFetchedAtEpoch) < meteoAlarmCacheTtlSec) {
                return existing
            }
        }
        val req = Request.Builder()
            .url(MeteoAlarmParser.FEED_URL)
            .header("User-Agent", userAgent)
            .header("Accept", "*/*")
            .get()
            .build()
        val parsed = client.newCall(req).execute().use { resp ->
            if (!resp.isSuccessful) {
                throw IllegalStateException("HTTP ${resp.code} von ${resp.request.url.host}")
            }
            val bodyStream = resp.body?.byteStream()
                ?: throw IllegalStateException("Leere Antwort von MeteoAlarm.")
            MeteoAlarmParser.parseAtomFeed(bodyStream)
        }
        synchronized(meteoAlarmLock) {
            cachedChLiFeed = parsed
            cachedChLiFetchedAtEpoch = nowEpoch
        }
        return parsed
    }

    private fun fetchBrightSkyDwdAlerts(lat: Double, lon: Double, nowEpoch: Long): WarningFeedResult {
        val sourceName = "DWD (via BrightSky)"
        return try {
            val url = "https://api.brightsky.dev/alerts?lat=$lat&lon=$lon"
            val body = executeGet(url)
            val json = JSONObject(body)
            val arr = json.optJSONArray("alerts")
                ?: return WarningFeedResult.NoData("DWD-Antwort ohne 'alerts'-Liste.", sourceName)

            if (arr.length() == 0) {
                return WarningFeedResult.VerifiedClear(sourceName, nowEpoch)
            }

            val items = mutableListOf<LiveWarningItem>()
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                val headlineObj = o.optJSONObject("headline")
                val descObj = o.optJSONObject("description")
                val headline = headlineObj?.optString("de")?.takeIf { it.isNotBlank() }
                    ?: headlineObj?.optString("en")?.takeIf { it.isNotBlank() }
                    ?: o.optString("event", "Amtliche Wetterwarnung")
                val desc = descObj?.optString("de")?.takeIf { it.isNotBlank() }
                    ?: descObj?.optString("en")?.takeIf { it.isNotBlank() }
                    ?: ""
                items += LiveWarningItem(
                    headline = headline,
                    description = desc,
                    severity = o.optString("severity", "unbekannt"),
                    areaName = o.optString("area_name", ""),
                    effectiveIso = o.optString("effective", ""),
                    expiresIso = o.optString("expires", ""),
                    source = sourceName
                )
            }
            WarningFeedResult.Active(sourceName, items, nowEpoch)
        } catch (e: Exception) {
            WarningFeedResult.NoData("Warnabruf fehlgeschlagen: ${e.message ?: "Unbekannter Fehler"}", sourceName)
        }
    }

    private fun fetchNwsAlerts(lat: Double, lon: Double, nowEpoch: Long): WarningFeedResult {
        val sourceName = "NOAA / NWS"
        return try {
            val url = "https://api.weather.gov/alerts/active?point=%.4f,%.4f".format(java.util.Locale.US, lat, lon)
            val body = executeGet(url, accept = "application/geo+json")
            val json = JSONObject(body)
            val features = json.optJSONArray("features")
                ?: return WarningFeedResult.NoData("NWS-Antwort ohne 'features'-Liste.", sourceName)

            if (features.length() == 0) {
                return WarningFeedResult.VerifiedClear(sourceName, nowEpoch)
            }

            val items = mutableListOf<LiveWarningItem>()
            for (i in 0 until features.length()) {
                val props = features.optJSONObject(i)?.optJSONObject("properties") ?: continue
                items += LiveWarningItem(
                    headline = props.optString("headline").ifBlank { props.optString("event", "NWS Alert") },
                    description = props.optString("description", ""),
                    severity = props.optString("severity", "unknown"),
                    areaName = props.optString("areaDesc", ""),
                    effectiveIso = props.optString("effective", ""),
                    expiresIso = props.optString("expires", ""),
                    source = sourceName
                )
            }
            WarningFeedResult.Active(sourceName, items, nowEpoch)
        } catch (e: Exception) {
            WarningFeedResult.NoData("NWS-Warnabruf fehlgeschlagen: ${e.message ?: "Unbekannter Fehler"}", sourceName)
        }
    }

    /**
     * Real Open-Meteo geocoding search for locations without a METAR airport station.
     */
    suspend fun searchPlaces(query: String): Result<List<GeocodedPlace>> = withContext(Dispatchers.IO) {
        val trimmed = query.trim()
        if (trimmed.length < 2) return@withContext Result.success(emptyList())
        try {
            val enc = URLEncoder.encode(trimmed, "UTF-8")
            val url = "https://geocoding-api.open-meteo.com/v1/search?name=$enc&count=6&language=de&format=json"
            val body = executeGet(url)
            val json = JSONObject(body)
            val results = json.optJSONArray("results") ?: return@withContext Result.success(emptyList())
            val list = mutableListOf<GeocodedPlace>()
            for (i in 0 until results.length()) {
                val o = results.optJSONObject(i) ?: continue
                val lat = o.optDouble("latitude", Double.NaN)
                val lon = o.optDouble("longitude", Double.NaN)
                if (!lat.isFinite() || !lon.isFinite()) continue
                list += GeocodedPlace(
                    name = o.optString("name", ""),
                    admin = o.optString("admin1", ""),
                    countryCode = o.optString("country_code", "").uppercase(),
                    lat = lat,
                    lon = lon
                )
            }
            Result.success(list)
        } catch (e: Exception) {
            Result.failure(e)
        }
    }

    /**
     * Triggers an optional user-deployed external /api/collect cron endpoint with a runtime Bearer secret.
     * Secret is NEVER persisted by the app.
     */
    suspend fun triggerExternalCollector(
        endpointUrl: String,
        bearerToken: String
    ): Result<String> = withContext(Dispatchers.IO) {
        val cleanUrl = endpointUrl.trim()
        if (!cleanUrl.startsWith("https://")) {
            return@withContext Result.failure(IllegalArgumentException("Nur HTTPS-Endpunkte sind erlaubt."))
        }
        try {
            val reqBuilder = Request.Builder()
                .url(cleanUrl)
                .header("User-Agent", userAgent)
                .post("{}".toRequestBody("application/json".toMediaType()))
            if (bearerToken.isNotBlank()) {
                reqBuilder.header("Authorization", "Bearer ${bearerToken.trim()}")
            }
            client.newCall(reqBuilder.build()).execute().use { resp ->
                val text = resp.body?.string().orEmpty()
                if (!resp.isSuccessful) {
                    Result.failure(IllegalStateException("HTTP ${resp.code}: ${text.take(240)}"))
                } else {
                    Result.success("HTTP ${resp.code}: ${text.take(240)}")
                }
            }
        } catch (e: Exception) {
            Result.failure(e)
        }
    }

    private fun executeGet(url: String, accept: String = "application/json"): String {
        val req = Request.Builder()
            .url(url)
            .header("User-Agent", userAgent)
            .header("Accept", accept)
            .get()
            .build()
        client.newCall(req).execute().use { resp ->
            val body = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) {
                throw IllegalStateException("HTTP ${resp.code} von ${resp.request.url.host}")
            }
            return body
        }
    }
}
