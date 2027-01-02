package com.example.data.model

import androidx.annotation.Keep
import com.google.firebase.Timestamp
import com.google.firebase.firestore.DocumentId
import com.google.firebase.firestore.IgnoreExtraProperties
import com.google.firebase.firestore.ServerTimestamp

enum class Region(val labelDe: String, val shortCode: String) {
    EUROPE("Europa", "EU"),
    NORTH_AMERICA("Nordamerika", "NA"),
    SOUTH_AMERICA("Südamerika", "SA"),
    ASIA("Asien", "AS"),
    AFRICA("Afrika", "AF"),
    OCEANIA("Ozeanien", "OC");

    companion object {
        fun fromRaw(raw: String?): Region =
            entries.firstOrNull { it.name == raw } ?: EUROPE

        fun inferFromLatLon(lat: Double, lon: Double): Region = when {
            lat >= 34.0 && lon in -12.0..45.0 -> EUROPE
            lat >= 12.0 && lon in -170.0..-50.0 -> NORTH_AMERICA
            lat < 12.0 && lon in -90.0..-30.0 -> SOUTH_AMERICA
            lat < -10.0 && lon >= 110.0 -> OCEANIA
            lat in -36.0..34.0 && lon in -20.0..52.0 -> AFRICA
            else -> ASIA
        }
    }
}

enum class WeatherMetric(val labelDe: String, val unit: String) {
    TEMPERATURE("Temperatur", "°C"),
    WIND("Wind 10m", "km/h"),
    RAIN("Niederschlag", "mm");

    companion object {
        fun fromRaw(raw: String?): WeatherMetric =
            entries.firstOrNull { it.name == raw } ?: TEMPERATURE
    }
}

enum class ModelSourceBasis(val labelDe: String) {
    PREVIOUS_RUNS_API("Open-Meteo Previous Runs"),
    LIVE_METAR_PAIRED("Live METAR-Vergleich");

    companion object {
        fun fromRaw(raw: String?): ModelSourceBasis =
            entries.firstOrNull { it.name == raw } ?: PREVIOUS_RUNS_API
    }
}

enum class WeatherModelSpec(
    val apiId: String,
    val displayName: String,
    val provider: String,
    val regionalOnly: Boolean = false
) {
    ECMWF_IFS("ecmwf_ifs025", "ECMWF IFS", "EZMW / Europa"),
    ECMWF_AIFS("ecmwf_aifs025_single", "ECMWF AIFS", "EZMW KI-Modell"),
    ICON_GLOBAL("icon_global", "ICON", "DWD Global"),
    GFS_GLOBAL("gfs_global", "GFS", "NOAA USA"),
    ICON_CH2("meteoswiss_icon_ch2", "ICON-CH2", "MeteoSchweiz", regionalOnly = true),
    AROME_FRANCE("meteofrance_arome_france", "AROME", "Météo-France", regionalOnly = true);

    companion object {
        fun fromApiId(id: String): WeatherModelSpec? =
            entries.firstOrNull { it.apiId == id }
    }
}

data class AirportStation(
    val icao: String,
    val city: String,
    val countryCode: String,
    val lat: Double,
    val lon: Double,
    val region: Region,
    val isEurope: Boolean
)

/**
 * 20 global airport stations: 10 in Europe, 10 across all other 5 inhabited continents.
 */
object StationRegistry {
    val stations20: List<AirportStation> = listOf(
        // Europe (10)
        AirportStation("LSZH", "Zürich", "CH", 47.4582, 8.5555, Region.EUROPE, true),
        AirportStation("LSGG", "Genf", "CH", 46.2381, 6.1090, Region.EUROPE, true),
        AirportStation("EDDF", "Frankfurt", "DE", 50.0379, 8.5622, Region.EUROPE, true),
        AirportStation("EDDM", "München", "DE", 48.3537, 11.7750, Region.EUROPE, true),
        AirportStation("LFPG", "Paris CDG", "FR", 49.0097, 2.5479, Region.EUROPE, true),
        AirportStation("EGLL", "London Heathrow", "GB", 51.4700, -0.4543, Region.EUROPE, true),
        AirportStation("EHAM", "Amsterdam", "NL", 52.3105, 4.7683, Region.EUROPE, true),
        AirportStation("LOWW", "Wien", "AT", 48.1103, 16.5697, Region.EUROPE, true),
        AirportStation("LEMD", "Madrid", "ES", 40.4983, -3.5676, Region.EUROPE, true),
        AirportStation("LIMC", "Mailand Malpensa", "IT", 45.6301, 8.7255, Region.EUROPE, true),
        // Other continents (10 — covering NA, SA, AS, AF, OC)
        AirportStation("KJFK", "New York JFK", "US", 40.6413, -73.7781, Region.NORTH_AMERICA, false),
        AirportStation("KORD", "Chicago O'Hare", "US", 41.9742, -87.9073, Region.NORTH_AMERICA, false),
        AirportStation("CYYZ", "Toronto Pearson", "CA", 43.6777, -79.6248, Region.NORTH_AMERICA, false),
        AirportStation("SBGR", "São Paulo", "BR", -23.4356, -46.4731, Region.SOUTH_AMERICA, false),
        AirportStation("SAEZ", "Buenos Aires", "AR", -34.8222, -58.5358, Region.SOUTH_AMERICA, false),
        AirportStation("RJTT", "Tokio Haneda", "JP", 35.5494, 139.7798, Region.ASIA, false),
        AirportStation("WSSS", "Singapur Changi", "SG", 1.3644, 103.9915, Region.ASIA, false),
        AirportStation("OMDB", "Dubai", "AE", 25.2532, 55.3657, Region.ASIA, false),
        AirportStation("FAOR", "Johannesburg", "ZA", -26.1392, 28.2460, Region.AFRICA, false),
        AirportStation("YSSY", "Sydney", "AU", -33.9399, 151.1753, Region.OCEANIA, false)
    )

    val byIcao: Map<String, AirportStation> = stations20.associateBy { it.icao }
}

sealed class LocationTarget(
    open val id: String,
    open val displayName: String,
    open val countryCode: String,
    open val lat: Double,
    open val lon: Double,
    open val region: Region,
    open val hasMetarStation: Boolean
) {
    data class Station(val airport: AirportStation) : LocationTarget(
        id = airport.icao,
        displayName = "${airport.city} (${airport.icao})",
        countryCode = airport.countryCode,
        lat = airport.lat,
        lon = airport.lon,
        region = airport.region,
        hasMetarStation = true
    )

    data class CustomPlace(
        override val id: String,
        override val displayName: String,
        override val countryCode: String,
        override val lat: Double,
        override val lon: Double,
        override val region: Region
    ) : LocationTarget(
        id = id,
        displayName = displayName,
        countryCode = countryCode,
        lat = lat,
        lon = lon,
        region = region,
        hasMetarStation = false
    )
}

// --- Firestore Data Models (strict 1:1 parity with firestore.rules) ---

@Keep
@IgnoreExtraProperties
data class ForecastRecord(
    @DocumentId val id: String = "",
    val stationId: String = "",
    val region: String = Region.EUROPE.name,
    val model: String = "",
    val runEpochSec: Long = 0L,
    val validEpochSec: Long = 0L,
    val leadHours: Long = 0L,
    val tempC: Double? = null,
    val windKmh: Double? = null,
    val precipMm: Double? = null,
    val precipProbPct: Double? = null,
    @ServerTimestamp val createdAt: Timestamp? = null
)

@Keep
@IgnoreExtraProperties
data class ObservationRecord(
    @DocumentId val id: String = "",
    val stationId: String = "",
    val region: String = Region.EUROPE.name,
    val obsEpochSec: Long = 0L,
    val tempC: Double? = null,
    val windKmh: Double? = null,
    val windDirDeg: Long? = null,
    val rainObserved: Boolean = false,
    val wxString: String? = null,
    val rawOb: String = "",
    @ServerTimestamp val createdAt: Timestamp? = null
)

@Keep
@IgnoreExtraProperties
data class CollectionRun(
    @DocumentId val id: String = "",
    val source: String = "ANDROID_CLIENT",
    val status: String = "OK",
    val stationsProcessed: Long = 0L,
    val forecastsSaved: Long = 0L,
    val forecastsSkippedDup: Long = 0L,
    val observationsSaved: Long = 0L,
    val observationsSkippedDup: Long = 0L,
    val warningsFetched: Long = 0L,
    val errorCount: Long = 0L,
    val errors: List<String> = emptyList(),
    val durationMs: Long = 0L,
    @ServerTimestamp val createdAt: Timestamp? = null
)

@Keep
@IgnoreExtraProperties
data class ModelWeightSnapshot(
    @DocumentId val id: String = "",
    val scopeId: String = "",
    val region: String = Region.EUROPE.name,
    val metric: String = WeatherMetric.TEMPERATURE.name,
    val leadBucketHours: Long = 24L,
    val model: String = "",
    val sourceBasis: String = ModelSourceBasis.PREVIOUS_RUNS_API.name,
    val weight: Double = 0.0,
    val bias: Double? = null,
    val mae: Double? = null,
    val rmse: Double? = null,
    val brierScore: Double? = null,
    val falseAlarmRate: Double? = null,
    val sampleCount: Long = 0L,
    val mixBeatsBestSingle: Boolean = false,
    val outOfSampleBestSingleMae: Double? = null,
    val outOfSampleMixMae: Double? = null,
    @ServerTimestamp val updatedAt: Timestamp? = null
)

@Keep
@IgnoreExtraProperties
data class VerificationConfig(
    @DocumentId val id: String = "",
    val independentAuditConfirmed: Boolean = false,
    val auditReportUrl: String = "",
    val auditorName: String = "",
    val auditConfirmedDateIso: String = "",
    val leadingProviderMaeTemp: Double = 0.0,
    val leadingProviderName: String = "",
    val externalCollectorUrl: String = "",
    @ServerTimestamp val updatedAt: Timestamp? = null
)

@Keep
@IgnoreExtraProperties
data class MixForecastRecord(
    @DocumentId val id: String = "",
    val stationId: String = "",
    val region: String = Region.EUROPE.name,
    val runEpochSec: Long = 0L,
    val validEpochSec: Long = 0L,
    val leadHours: Long = 24L,
    val tempC: Double? = null,
    val tempUncertaintyC: Double? = null,
    val tempUsedMix: Boolean = false,
    val tempSourceLabel: String = "",
    val windKmh: Double? = null,
    val windUncertaintyKmh: Double? = null,
    val windUsedMix: Boolean = false,
    val precipMm: Double? = null,
    val precipUsedMix: Boolean = false,
    val modelCount: Long = 0L,
    val warningStatus: String = "NO_DATA",
    val warningSource: String = "",
    @ServerTimestamp val createdAt: Timestamp? = null
)

data class CollectionGap(
    val fromEpochSec: Long,
    val toEpochSec: Long,
    val durationMinutes: Int
)

@Keep
@IgnoreExtraProperties
data class RiskCellSnapshot(
    @DocumentId val id: String = "",
    val cellId: String = "",
    val topic: String = "",
    val lat: Double = 0.0,
    val lon: Double = 0.0,
    val elevationM: Double = 500.0,
    val score: Long? = null,
    val band: String = "",
    val rawModelScore: Long? = null,
    val officialFloor: Long? = null,
    val dominantHazard: String = "none",
    val officialStatus: String = "NO_DATA",
    val officialSource: String = "",
    val riskIsOfficial: Boolean = false,
    val riskLabel: String = "nicht amtlich",
    val dataAvailable: Boolean = false,
    val dataComplete: Boolean = false,
    val forecastUpdatedEpochSec: Long = 0L,
    val officialUpdatedEpochSec: Long = 0L,
    @ServerTimestamp val updatedAt: Timestamp? = null
)

@Keep
@IgnoreExtraProperties
data class SystemHeartbeat(
    @DocumentId val id: String = "",
    val lastAttemptEpochSec: Long = 0L,
    val lastSuccessEpochSec: Long = 0L,
    val lastStatus: String = "",
    val lastDetail: String = "",
    @ServerTimestamp val updatedAt: Timestamp? = null
)

@Keep
@IgnoreExtraProperties
data class ModelVersionRecord(
    @DocumentId val id: String = "",
    val versionId: String = "",
    val status: String = "ACTIVE", // ACTIVE | SHADOW | VALIDATED_PREVIOUS | ROLLED_BACK | REJECTED
    val weights: Map<String, Double> = emptyMap(),
    val usedLearning: Boolean = false,
    val consecutiveBetterCycles: Long = 0L,
    val consecutiveWorseCycles: Long = 0L,
    val consecutiveRollbackCycles: Long = 0L,
    val baselineError: Double? = null,
    val lastActiveError: Double? = null,
    val lastShadowError: Double? = null,
    val lastCycleError: Double? = null,
    val rollbackReason: String = "",
    val note: String = "",
    val createdAtEpochSec: Long = 0L,
    val promotedAtEpochSec: Long = 0L,
    val rolledBackAtEpochSec: Long = 0L,
    @ServerTimestamp val createdAt: Timestamp? = null
)

@Keep
@IgnoreExtraProperties
data class AuditLogRecord(
    @DocumentId val id: String = "",
    val eventType: String = "",
    val fromVersionId: String = "",
    val toVersionId: String = "",
    val reason: String = "",
    val activeCycleError: Double? = null,
    val shadowCycleError: Double? = null,
    val degradePct: Double? = null,
    val timestampEpochSec: Long = 0L,
    val timestampUtc: String = "",
    @ServerTimestamp val createdAt: Timestamp? = null
)

@Keep
@IgnoreExtraProperties
data class ErrorRecord(
    @DocumentId val id: String = "",
    val sourceId: String = "",
    val locationId: String = "",
    val region: String = Region.EUROPE.name,
    val horizonBucket: String = "6_24h",
    val parameter: String = "temperatureC",
    val signedError: Double? = null,
    val absError: Double? = null,
    val brierTerm: Double? = null,
    val windAngleErrorDeg: Double? = null,
    val obsEpochSec: Long = 0L,
    @ServerTimestamp val createdAt: Timestamp? = null
)

@Keep
@IgnoreExtraProperties
data class AdapterHealthRecord(
    @DocumentId val id: String = "",
    val sourceId: String = "",
    val status: String = "OK", // OK | DEGRADED | CIRCUIT_OPEN
    val consecutiveFailures: Long = 0L,
    val circuitOpenUntilEpochSec: Long = 0L,
    val lastSuccessEpochSec: Long = 0L,
    val lastError: String = "",
    val cacheHits: Long = 0L,
    val requestsSent: Long = 0L,
    val rateLimitHits: Long = 0L,
    val updatedAtEpochSec: Long = 0L,
    @ServerTimestamp val updatedAt: Timestamp? = null
)

@Keep
@IgnoreExtraProperties
data class AggregatedForecastRecord(
    @DocumentId val id: String = "",
    val locationId: String = "",
    val city: String = "",
    val region: String = Region.EUROPE.name,
    val modelVersionId: String = "",
    val activeWeights: Map<String, Double> = emptyMap(),
    val sourcesAvailable: List<String> = emptyList(),
    val degraded: Boolean = false,
    val sourceErrors: List<String> = emptyList(),
    val updatedAtEpochSec: Long = 0L,
    @ServerTimestamp val updatedAt: Timestamp? = null
)

@Keep
@IgnoreExtraProperties
data class JobRunRecord(
    @DocumentId val id: String = "",
    val jobId: String = "",
    val status: String = "",
    val locationsProcessed: Long = 0L,
    val forecastsSaved: Long = 0L,
    val comparisonsCount: Long = 0L,
    val errorsSaved: Long = 0L,
    val duplicatesSkipped: Long = 0L,
    val activeVersionId: String = "",
    val action: String = "",
    val lastError: String = "",
    val detail: String = "",
    val finishedAtEpochSec: Long = 0L,
    val finishedAtUtc: String = ""
)

@Keep
@IgnoreExtraProperties
data class RejectedConfigRecord(
    @DocumentId val id: String = "",
    val locationId: String = "",
    val fingerprint: String = "",
    val versionId: String = "",
    val reason: String = "",
    val diagnosisSummary: String = "",
    val timestampEpochSec: Long = 0L
)

@Keep
@IgnoreExtraProperties
data class LocationLearningStateRecord(
    @DocumentId val id: String = "",
    val locationId: String = "",
    val activeVersionId: String = "",
    val activeWeights: Map<String, Double> = emptyMap(),
    val shadowVersionId: String = "",
    val lastRollbackEpochSec: Long = 0L,
    val lastRollbackReason: String = "",
    val lastDiagnosisSummary: String = "",
    val rejectedCount: Long = 0L,
    val totalErrorsAnalyzed: Long = 0L
)

@Keep
@IgnoreExtraProperties
data class SparkUsageRecord(
    @DocumentId val id: String = "",
    val dateUtc: String = "",
    val readsToday: Long = 0L,
    val writesToday: Long = 0L,
    val deletesToday: Long = 0L,
    val bytesWrittenToday: Long = 0L,
    val runsToday: Long = 0L,
    val failuresToday: Long = 0L,
    val readsPct: Double = 0.0,
    val writesPct: Double = 0.0,
    val deletesPct: Double = 0.0,
    val storagePct: Double = 0.0,
    val lastRunJobId: String = "",
    val lastRunStatus: String = "",
    val lastRunEpochSec: Long = 0L,
    val lastRunUtc: String = "",
    val consecutiveFailures: Long = 0L,
    val missedHoursCaughtUp: Long = 0L,
    val trackedLocationsCount: Long = 0L,
    val lastError: String = ""
)

// --- Live Transient Domain Models ---

data class HourlyForecastPoint(
    val validEpochSec: Long,
    val leadHours: Int,
    val tempC: Double?,
    val windKmh: Double?,
    val precipMm: Double?,
    val precipProbPct: Double?
)

data class ModelForecastSeries(
    val spec: WeatherModelSpec,
    val available: Boolean,
    val points: List<HourlyForecastPoint>,
    val note: String? = null
)

data class LiveMetarObservation(
    val icao: String,
    val obsEpochSec: Long,
    val tempC: Double?,
    val windKmh: Double?,
    val windDirDeg: Int?,
    val rainObserved: Boolean,
    val wxString: String,
    val rawOb: String,
    val fetchedAtEpochSec: Long
)

data class LiveWarningItem(
    val headline: String,
    val description: String,
    val severity: String,
    val areaName: String,
    val effectiveIso: String,
    val expiresIso: String,
    val source: String,
    val sentIso: String = "",
    val linkUrl: String = "",
    val severityLevel: String = "",
    val instruction: String = ""
)

sealed interface WarningFeedResult {
    data class Active(
        val source: String,
        val alerts: List<LiveWarningItem>,
        val fetchedAtEpochSec: Long,
        val delayNotice: String? = null,
        val disclaimer: String? = null,
        val feedUpdatedEpochSec: Long? = null
    ) : WarningFeedResult

    data class VerifiedClear(
        val source: String,
        val fetchedAtEpochSec: Long,
        val customMessage: String? = null,
        val delayNotice: String? = null,
        val disclaimer: String? = null,
        val feedUpdatedEpochSec: Long? = null
    ) : WarningFeedResult

    data class NoData(
        val reason: String,
        val source: String? = null,
        val disclaimer: String? = null,
        val delayNotice: String? = null
    ) : WarningFeedResult
}

data class GeocodedPlace(
    val name: String,
    val admin: String,
    val countryCode: String,
    val lat: Double,
    val lon: Double
) {
    val label: String
        get() = listOfNotNull(name.takeIf { it.isNotBlank() }, admin.takeIf { it.isNotBlank() }, countryCode.takeIf { it.isNotBlank() })
            .joinToString(", ")
}

data class PreviousRunSample(
    val validEpochSec: Long,
    val observedTempC: Double?,
    val forecastTempC: Double?,
    val observedWindKmh: Double?,
    val forecastWindKmh: Double?,
    val observedPrecipMm: Double?,
    val forecastPrecipMm: Double?
)

data class ComputedModelScore(
    val model: WeatherModelSpec,
    val metric: WeatherMetric,
    val leadBucketHours: Int,
    val weight: Double,
    val bias: Double,
    val mae: Double,
    val rmse: Double,
    val brierScore: Double?,
    val falseAlarmRate: Double?,
    val sampleCount: Int
)

data class BucketEvaluationResult(
    val scopeId: String,
    val region: Region,
    val metric: WeatherMetric,
    val leadBucketHours: Int,
    val modelScores: List<ComputedModelScore>,
    val bestSingleModel: WeatherModelSpec?,
    val mixBeatsBestSingle: Boolean,
    val outOfSampleBestSingleError: Double?,
    val outOfSampleMixError: Double?,
    val outOfSampleMargin: Double?,
    val outOfSampleSampleCount: Int,
    val sourceBasis: ModelSourceBasis
)

data class BlendedValueEstimate(
    val value: Double?,
    val uncertaintyHalfWidth: Double?,
    val usedMix: Boolean,
    val activeModelLabel: String,
    val rationale: String,
    val rawModelValues: List<Pair<WeatherModelSpec, Double>>
)

data class SloganEvaluation(
    val canShowWorldBestSlogan: Boolean,
    val headlineText: String,
    val hasTwelveMonthsData: Boolean,
    val dataSpanDays: Double,
    val allContinentsCovered: Boolean,
    val coveredContinents: Set<Region>,
    val missingContinents: Set<Region>,
    val statisticallyAheadOfLeaders: Boolean,
    val ourMaeTemp: Double?,
    val leaderMaeTemp: Double?,
    val ciMargin95: Double?,
    val statsReason: String,
    val independentlyConfirmed: Boolean,
    val auditReportUrl: String,
    val auditSummary: String,
    val blockers: List<String>
) {
    companion object {
        const val SLOGAN_WORLD_BEST = "Die zuverlässigste Wetter-App weltweit"
        const val SLOGAN_MEASURING = "Wir messen uns"
    }
}

data class StationDashboardState(
    val target: LocationTarget,
    val fetchedAtEpochSec: Long?,
    val modelSeries: List<ModelForecastSeries>,
    val metar: LiveMetarObservation?,
    val metarError: String?,
    val warningFeed: WarningFeedResult,
    val evaluations: List<BucketEvaluationResult>,
    val usingRegionalFallback: Boolean,
    val errors: List<String>
)
