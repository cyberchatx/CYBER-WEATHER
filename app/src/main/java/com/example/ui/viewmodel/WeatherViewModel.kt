package com.example.ui.viewmodel

import android.util.Log
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.example.data.alerts.CyberWeatherGrid
import com.example.data.engine.ScoringEngine
import com.example.data.firebase.WeatherRepository
import com.example.data.model.AdapterHealthRecord
import com.example.data.model.AggregatedForecastRecord
import com.example.data.model.AirportStation
import com.example.data.model.AuditLogRecord
import com.example.data.model.BucketEvaluationResult
import com.example.data.model.CollectionGap
import com.example.data.model.CollectionRun
import com.example.data.model.ErrorRecord
import com.example.data.model.ForecastRecord
import com.example.data.model.GeocodedPlace
import com.example.data.model.JobRunRecord
import com.example.data.model.LocationLearningStateRecord
import com.example.data.model.LocationTarget
import com.example.data.model.MixForecastRecord
import com.example.data.model.ModelSourceBasis
import com.example.data.model.ModelVersionRecord
import com.example.data.model.ModelWeightSnapshot
import com.example.data.model.ObservationRecord
import com.example.data.model.Region
import com.example.data.model.RejectedConfigRecord
import com.example.data.model.RiskCellSnapshot
import com.example.data.model.SloganEvaluation
import com.example.data.model.SparkUsageRecord
import com.example.data.model.StationDashboardState
import com.example.data.model.StationRegistry
import com.example.data.model.SystemHeartbeat
import com.example.data.model.VerificationConfig
import com.example.data.model.WeatherMetric
import com.example.data.network.WeatherApiClient
import com.google.firebase.firestore.FirebaseFirestoreException
import com.google.firebase.messaging.FirebaseMessaging
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import java.time.Instant
import kotlin.math.abs

sealed interface UiState<out T> {
    data object Loading : UiState<Nothing>
    data class Success<T>(val data: T) : UiState<T>
    data class Error(val message: String) : UiState<Nothing>
}

data class CollectionProgress(
    val isRunning: Boolean = false,
    val currentIndex: Int = 0,
    val totalCount: Int = 0,
    val currentStation: String = "",
    val lastSummary: String? = null,
    val lastError: String? = null
)

/**
 * ViewModel operating strictly read-only against Firestore (server writes exclusively via Cloud Functions).
 * Fetches live Open-Meteo / METAR / MeteoAlarm directly for display, and manages anonymous local FCM
 * cell-topic subscriptions without ever sending user location coordinates to the backend.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class WeatherViewModel(
    private val repository: WeatherRepository,
    private val apiClient: WeatherApiClient,
    private val currentUserId: String
) : ViewModel() {

    private val _selectedTarget = MutableStateFlow<LocationTarget>(
        LocationTarget.Station(StationRegistry.stations20.first()) // LSZH Zürich
    )
    val selectedTarget: StateFlow<LocationTarget> = _selectedTarget.asStateFlow()

    private val _selectedLeadHours = MutableStateFlow(24)
    val selectedLeadHours: StateFlow<Int> = _selectedLeadHours.asStateFlow()

    private val _selectedRegionFilter = MutableStateFlow<Region?>(null)
    val selectedRegionFilter: StateFlow<Region?> = _selectedRegionFilter.asStateFlow()

    private val _dashboardState = MutableStateFlow<UiState<StationDashboardState>>(UiState.Loading)
    val dashboardState: StateFlow<UiState<StationDashboardState>> = _dashboardState.asStateFlow()

    private val _collectionProgress = MutableStateFlow(CollectionProgress())
    val collectionProgress: StateFlow<CollectionProgress> = _collectionProgress.asStateFlow()

    private val _searchResults = MutableStateFlow<List<GeocodedPlace>>(emptyList())
    val searchResults: StateFlow<List<GeocodedPlace>> = _searchResults.asStateFlow()

    private val _searchError = MutableStateFlow<String?>(null)
    val searchError: StateFlow<String?> = _searchError.asStateFlow()

    private val _isSearching = MutableStateFlow(false)
    val isSearching: StateFlow<Boolean> = _isSearching.asStateFlow()

    private val _externalCronStatus = MutableStateFlow<String?>(null)
    val externalCronStatus: StateFlow<String?> = _externalCronStatus.asStateFlow()

    private val _isTriggeringCron = MutableStateFlow(false)
    val isTriggeringCron: StateFlow<Boolean> = _isTriggeringCron.asStateFlow()

    private val _subscribedTopic = MutableStateFlow<String?>(null)
    val subscribedTopic: StateFlow<String?> = _subscribedTopic.asStateFlow()

    private val _topicStatusMessage = MutableStateFlow<String?>(null)
    val topicStatusMessage: StateFlow<String?> = _topicStatusMessage.asStateFlow()

    private val _fcmToken = MutableStateFlow<String?>(null)
    val fcmToken: StateFlow<String?> = _fcmToken.asStateFlow()

    // Strictly read-only Firestore streams (written ONLY by Cloud Functions Admin SDK)
    val serverRunsState: StateFlow<UiState<List<CollectionRun>>> = repository.observeServerRuns()
        .map<List<CollectionRun>, UiState<List<CollectionRun>>> { UiState.Success(it) }
        .catch { err -> emit(unwrapFlowError("serverRuns", err)) }
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5000L), UiState.Loading)

    val serverMixState: StateFlow<UiState<List<MixForecastRecord>>> = repository.observeServerMixForecasts()
        .map<List<MixForecastRecord>, UiState<List<MixForecastRecord>>> { UiState.Success(it) }
        .catch { err -> emit(unwrapFlowError("serverMix", err)) }
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5000L), UiState.Loading)

    val recentForecastsState: StateFlow<UiState<List<ForecastRecord>>> = repository.observeServerForecasts()
        .map<List<ForecastRecord>, UiState<List<ForecastRecord>>> { UiState.Success(it) }
        .catch { err -> emit(unwrapFlowError("serverForecasts", err)) }
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5000L), UiState.Loading)

    val recentObservationsState: StateFlow<UiState<List<ObservationRecord>>> = repository.observeServerObservations()
        .map<List<ObservationRecord>, UiState<List<ObservationRecord>>> { UiState.Success(it) }
        .catch { err -> emit(unwrapFlowError("serverObservations", err)) }
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5000L), UiState.Loading)

    val modelWeightsState: StateFlow<UiState<List<ModelWeightSnapshot>>> = repository.observeServerModelWeights()
        .map<List<ModelWeightSnapshot>, UiState<List<ModelWeightSnapshot>>> { UiState.Success(it) }
        .catch { err -> emit(unwrapFlowError("serverWeights", err)) }
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5000L), UiState.Loading)

    val verificationConfigState: StateFlow<UiState<VerificationConfig?>> = repository.observeServerVerificationConfig()
        .map<VerificationConfig?, UiState<VerificationConfig?>> { UiState.Success(it) }
        .catch { err -> emit(unwrapFlowError("verificationConfig", err)) }
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5000L), UiState.Loading)

    val systemHeartbeatsState: StateFlow<UiState<List<SystemHeartbeat>>> = repository.observeSystemHeartbeats()
        .map<List<SystemHeartbeat>, UiState<List<SystemHeartbeat>>> { UiState.Success(it) }
        .catch { err -> emit(unwrapFlowError("systemHeartbeats", err)) }
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5000L), UiState.Loading)

    val modelVersionsState: StateFlow<UiState<List<ModelVersionRecord>>> = repository.observeModelVersions()
        .map<List<ModelVersionRecord>, UiState<List<ModelVersionRecord>>> { UiState.Success(it) }
        .catch { err -> emit(unwrapFlowError("modelVersions", err)) }
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5000L), UiState.Loading)

    val auditLogsState: StateFlow<UiState<List<AuditLogRecord>>> = repository.observeAuditLogs()
        .map<List<AuditLogRecord>, UiState<List<AuditLogRecord>>> { UiState.Success(it) }
        .catch { err -> emit(unwrapFlowError("auditLogs", err)) }
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5000L), UiState.Loading)

    val errorsState: StateFlow<UiState<List<ErrorRecord>>> = repository.observeErrors()
        .map<List<ErrorRecord>, UiState<List<ErrorRecord>>> { UiState.Success(it) }
        .catch { err -> emit(unwrapFlowError("errors", err)) }
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5000L), UiState.Loading)

    val adapterHealthState: StateFlow<UiState<List<AdapterHealthRecord>>> = repository.observeAdapterHealth()
        .map<List<AdapterHealthRecord>, UiState<List<AdapterHealthRecord>>> { UiState.Success(it) }
        .catch { err -> emit(unwrapFlowError("adapterHealth", err)) }
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5000L), UiState.Loading)

    val aggregatedForecastState: StateFlow<UiState<AggregatedForecastRecord?>> = _selectedTarget
        .flatMapLatest { target ->
            repository.observeAggregatedForecast(target.id)
                .map<AggregatedForecastRecord?, UiState<AggregatedForecastRecord?>> { UiState.Success(it) }
                .catch { err -> emit(unwrapFlowError("aggregatedForecast", err)) }
        }
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5000L), UiState.Loading)

    val jobRunsState: StateFlow<UiState<List<JobRunRecord>>> = repository.observeJobRuns()
        .map<List<JobRunRecord>, UiState<List<JobRunRecord>>> { UiState.Success(it) }
        .catch { err -> emit(unwrapFlowError("jobRuns", err)) }
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5000L), UiState.Loading)

    val rejectedConfigsState: StateFlow<UiState<List<RejectedConfigRecord>>> = repository.observeRejectedConfigs()
        .map<List<RejectedConfigRecord>, UiState<List<RejectedConfigRecord>>> { UiState.Success(it) }
        .catch { err -> emit(unwrapFlowError("rejectedConfigs", err)) }
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5000L), UiState.Loading)

    val locationLearningStatesState: StateFlow<UiState<List<LocationLearningStateRecord>>> = repository.observeLocationLearningStates()
        .map<List<LocationLearningStateRecord>, UiState<List<LocationLearningStateRecord>>> { UiState.Success(it) }
        .catch { err -> emit(unwrapFlowError("locationLearningStates", err)) }
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5000L), UiState.Loading)

    val sparkUsageState: StateFlow<UiState<SparkUsageRecord?>> = repository.observeSparkUsage()
        .map<SparkUsageRecord?, UiState<SparkUsageRecord?>> { UiState.Success(it) }
        .catch { err -> emit(unwrapFlowError("sparkUsage", err)) }
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5000L), UiState.Loading)

    // Backwards-compatible alias pointing at server runs
    val recentRunsState: StateFlow<UiState<List<CollectionRun>>> = serverRunsState

    // Live Risk 1–10 snapshot for selected CH/LI 20km grid cell
    val riskCellState: StateFlow<UiState<RiskCellSnapshot?>> = _selectedTarget
        .flatMapLatest { target ->
            val cell = CyberWeatherGrid.cellForLatLon(target.lat, target.lon)
            if (cell == null) {
                flowOf<UiState<RiskCellSnapshot?>>(UiState.Success(null))
            } else {
                repository.observeRiskCell(cell.cellId)
                    .map<RiskCellSnapshot?, UiState<RiskCellSnapshot?>> { UiState.Success(it) }
                    .catch { err -> emit(unwrapFlowError("riskCell", err)) }
            }
        }
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5000L), UiState.Loading)

    val serverGaps: StateFlow<List<CollectionGap>> = serverRunsState
        .map { state ->
            val runs = (state as? UiState.Success)?.data.orEmpty()
            val epochs = runs.mapNotNull { it.createdAt?.seconds }.sortedDescending()
            val gaps = mutableListOf<CollectionGap>()
            for (i in 0 until epochs.size - 1) {
                val delta = epochs[i] - epochs[i + 1]
                if (delta > 90L * 60L) {
                    gaps += CollectionGap(
                        fromEpochSec = epochs[i + 1],
                        toEpochSec = epochs[i],
                        durationMinutes = (delta / 60L).toInt()
                    )
                }
            }
            gaps
        }
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5000L), emptyList())

    val sloganEvaluation: StateFlow<SloganEvaluation> = combine(
        recentObservationsState,
        recentForecastsState,
        modelWeightsState,
        verificationConfigState
    ) { obsState, fcState, weightState, cfgState ->
        val observations = (obsState as? UiState.Success)?.data.orEmpty()
        val forecasts = (fcState as? UiState.Success)?.data.orEmpty()
        val weights = (weightState as? UiState.Success)?.data.orEmpty()
        val config = (cfgState as? UiState.Success)?.data

        val allEpochs = buildList {
            observations.forEach { if (it.obsEpochSec > 0L) add(it.obsEpochSec) }
            forecasts.forEach { if (it.validEpochSec > 0L) add(it.validEpochSec) }
        }
        val spanDays = if (allEpochs.size >= 2) {
            (allEpochs.max() - allEpochs.min()).toDouble() / 86400.0
        } else 0.0

        val continentCounts = mutableMapOf<Region, Int>()
        Region.entries.forEach { r ->
            continentCounts[r] = observations.count { it.region == r.name }
        }

        val tempWeights = weights.filter { it.metric == WeatherMetric.TEMPERATURE.name && it.mae != null }
        val ourMae = tempWeights.mapNotNull { it.outOfSampleMixMae ?: it.mae }.takeIf { it.isNotEmpty() }?.average()
        val totalSamples = tempWeights.groupBy { it.scopeId }.values.sumOf { it.maxOfOrNull { r -> r.sampleCount.toInt() } ?: 0 }
        val stdErr = tempWeights.mapNotNull { it.rmse }.takeIf { it.isNotEmpty() }?.average()

        ScoringEngine.evaluateSloganGate(
            dataSpanDays = spanDays,
            continentSampleCounts = continentCounts,
            ourTempMae = ourMae,
            ourTempErrorStdDev = stdErr,
            pairedSampleCount = totalSamples,
            verificationConfig = config
        )
    }.stateIn(
        viewModelScope,
        SharingStarted.WhileSubscribed(5000L),
        ScoringEngine.evaluateSloganGate(0.0, emptyMap(), null, null, 0, null)
    )

    private var activeLoadJob: Job? = null
    private var activeSearchJob: Job? = null
    private var warningRefreshJob: Job? = null

    init {
        refreshSelectedLocation()
    }

    private fun startWarningAutoRefresh(target: LocationTarget) {
        warningRefreshJob?.cancel()
        if (target.countryCode.uppercase() !in setOf("CH", "LI", "DE", "US")) return
        warningRefreshJob = viewModelScope.launch {
            while (isActive) {
                delay(WARNING_REFRESH_INTERVAL_MS)
                val latestWarn = apiClient.fetchOfficialWarnings(
                    countryCode = target.countryCode,
                    lat = target.lat,
                    lon = target.lon,
                    forceRefresh = true
                )
                val current = _dashboardState.value
                if (current is UiState.Success && current.data.target.id == target.id) {
                    _dashboardState.value = UiState.Success(
                        current.data.copy(warningFeed = latestWarn)
                    )
                }
            }
        }
    }

    fun selectStation(station: AirportStation) {
        _selectedTarget.value = LocationTarget.Station(station)
        repository.saveRoundedUserLocation(
            lat = station.lat,
            lon = station.lon,
            label = "${station.city} (${station.icao})",
            countryCode = station.countryCode,
            region = station.region.name,
            stationIcao = station.icao
        )
        refreshSelectedLocation()
    }

    fun selectCustomPlace(place: GeocodedPlace) {
        val region = Region.inferFromLatLon(place.lat, place.lon)
        val safeId = "PLACE_${place.countryCode}_${abs(place.name.hashCode())}"
        _selectedTarget.value = LocationTarget.CustomPlace(
            id = safeId,
            displayName = place.label,
            countryCode = place.countryCode,
            lat = place.lat,
            lon = place.lon,
            region = region
        )
        repository.saveRoundedUserLocation(
            lat = place.lat,
            lon = place.lon,
            label = place.label,
            countryCode = place.countryCode,
            region = region.name,
            stationIcao = null
        )
        _searchResults.value = emptyList()
        refreshSelectedLocation()
    }

    fun selectLeadHours(hours: Int) {
        _selectedLeadHours.value = hours
    }

    fun selectRegionFilter(region: Region?) {
        _selectedRegionFilter.value = region
    }

    fun searchPlaces(query: String) {
        activeSearchJob?.cancel()
        if (query.trim().length < 2) {
            _searchResults.value = emptyList()
            _searchError.value = null
            return
        }
        activeSearchJob = viewModelScope.launch {
            _isSearching.value = true
            _searchError.value = null
            apiClient.searchPlaces(query)
                .onSuccess { _searchResults.value = it }
                .onFailure { _searchError.value = it.message ?: "Ortssuche fehlgeschlagen." }
            _isSearching.value = false
        }
    }

    /**
     * Subscribes anonymously to the ~20km CH/LI FCM topic computed locally on-device.
     * Server NEVER receives or stores user location coordinates!
     */
    fun subscribeToSelectedCellTopic() {
        val target = _selectedTarget.value
        val cell = CyberWeatherGrid.cellForLatLon(target.lat, target.lon)
        if (cell == null) {
            _topicStatusMessage.value = "FCM-Felder sind aktuell nur für Schweiz & Liechtenstein aktiv."
            return
        }
        val prevTopic = _subscribedTopic.value
        val messaging = FirebaseMessaging.getInstance()
        if (prevTopic != null && prevTopic != cell.topic) {
            messaging.unsubscribeFromTopic(prevTopic)
        }
        messaging.subscribeToTopic(cell.topic)
            .addOnSuccessListener {
                _subscribedTopic.value = cell.topic
                _topicStatusMessage.value = "Anonym abonniert: ${cell.topic} (kein Standort gespeichert)."
            }
            .addOnFailureListener { err ->
                _topicStatusMessage.value = "Topic-Abo fehlgeschlagen: ${err.message ?: "FCM nicht konfiguriert"}"
            }
    }

    fun unsubscribeFromCellTopic() {
        val topic = _subscribedTopic.value ?: return
        FirebaseMessaging.getInstance().unsubscribeFromTopic(topic)
            .addOnSuccessListener {
                _subscribedTopic.value = null
                _topicStatusMessage.value = "Topic-Abo beendet ($topic)."
            }
            .addOnFailureListener { err ->
                _topicStatusMessage.value = "Abmelden fehlgeschlagen: ${err.message}"
            }
    }

    /**
     * Reads this device's FCM registration token locally so the owner can paste it
     * into Firebase Secret Manager (TEST_DEVICE_FCM_TOKEN) for Test Mode.
     * Token is NEVER written to Firestore by the app.
     */
    fun loadFcmToken() {
        FirebaseMessaging.getInstance().token
            .addOnSuccessListener { token -> _fcmToken.value = token }
            .addOnFailureListener { err ->
                _topicStatusMessage.value = "FCM-Token nicht verfügbar: ${err.message ?: "Firebase Console prüfen"}"
            }
    }

    /**
     * Fetches live Open-Meteo forecasts, METAR observations, official warnings,
     * and Previous Runs scores strictly in-memory for instant UI display.
     * Does NOT write to Firestore (app is strictly read-only!).
     */
    fun refreshSelectedLocation() {
        val target = _selectedTarget.value
        activeLoadJob?.cancel()
        activeLoadJob = viewModelScope.launch {
            _dashboardState.value = UiState.Loading
            val errors = mutableListOf<String>()
            val includeEuRegional = target.region == Region.EUROPE

            coroutineScope {
                val fcDeferred = async {
                    apiClient.fetchMultiModelForecast(target.lat, target.lon, includeEuRegional)
                }
                val metarDeferred = async {
                    if (target is LocationTarget.Station) {
                        apiClient.fetchMetars(listOf(target.airport.icao))
                    } else null
                }
                val warnDeferred = async {
                    apiClient.fetchOfficialWarnings(target.countryCode, target.lat, target.lon)
                }
                val prevDeferred = async {
                    apiClient.fetchPreviousRunsSamples(target.lat, target.lon, includeEuRegional)
                }

                val fcResult = fcDeferred.await()
                val metarResult = metarDeferred.await()
                val warnResult = warnDeferred.await()
                val prevResult = prevDeferred.await()

                val seriesList = fcResult.getOrNull()?.second.orEmpty()
                fcResult.onFailure { errors += "Open-Meteo: ${it.message ?: "Abruf fehlgeschlagen"}" }

                var metarError: String? = null
                val metarObs = if (target is LocationTarget.Station) {
                    metarResult?.getOrNull()?.get(target.airport.icao)
                        .also { obs ->
                            if (obs == null && metarResult?.isSuccess == true) {
                                metarError = "Keine aktuelle METAR-Meldung für ${target.airport.icao} (letzte 2 h)."
                            }
                        }
                } else null
                metarResult?.onFailure {
                    metarError = "METAR-Abruf fehlgeschlagen: ${it.message ?: "Fehler"}"
                    errors += metarError!!
                }

                val evaluations = mutableListOf<BucketEvaluationResult>()
                var usingRegionalFallback = !target.hasMetarStation

                prevResult.onSuccess { bucketSamples ->
                    val scopeId = if (target.hasMetarStation) target.id else "REGION_${target.region.name}"
                    for (leadBucket in listOf(24, 48, 72)) {
                        val samplesByModel = bucketSamples[leadBucket].orEmpty()
                        for (metric in WeatherMetric.entries) {
                            evaluations += ScoringEngine.evaluateBucket(
                                scopeId = scopeId,
                                region = target.region,
                                metric = metric,
                                leadBucketHours = leadBucket,
                                samplesByModel = samplesByModel,
                                sourceBasis = ModelSourceBasis.PREVIOUS_RUNS_API
                            )
                        }
                    }
                }.onFailure {
                    errors += "Previous Runs API: ${it.message ?: "Fehler"}"
                    usingRegionalFallback = true
                }

                _dashboardState.value = if (seriesList.isEmpty() && metarObs == null && errors.isNotEmpty()) {
                    UiState.Error(errors.joinToString("\n"))
                } else {
                    UiState.Success(
                        StationDashboardState(
                            target = target,
                            fetchedAtEpochSec = Instant.now().epochSecond,
                            modelSeries = seriesList,
                            metar = metarObs,
                            metarError = metarError,
                            warningFeed = warnResult,
                            evaluations = evaluations,
                            usingRegionalFallback = usingRegionalFallback,
                            errors = errors
                        )
                    )
                }
                startWarningAutoRefresh(target)
            }
        }
    }

    /**
     * Strictly read-only notice: hourly 20-station archival writes happen ONLY in Cloud Functions.
     */
    fun collectAll20Stations() {
        _collectionProgress.value = CollectionProgress(
            isRunning = false,
            lastSummary = "Nur-Lesen aktiv: Die Android-App darf nicht in Firestore schreiben. Die stündliche 20-Stationen-Sammlung läuft serverseitig in Firebase Cloud Functions (hourlyCollector)."
        )
    }

    fun saveVerificationConfig(@Suppress("UNUSED_PARAMETER") config: VerificationConfig, onDone: (Result<Unit>) -> Unit) {
        onDone(
            Result.failure(
                IllegalStateException("Nur-Lesen aktiv: verification_config_server/audit kann nur serverseitig (Firebase Console / Admin SDK) geändert werden.")
            )
        )
    }

    fun triggerExternalCollector(endpointUrl: String, bearerToken: String) {
        viewModelScope.launch {
            _isTriggeringCron.value = true
            _externalCronStatus.value = null
            apiClient.triggerExternalCollector(endpointUrl, bearerToken)
                .onSuccess { msg -> _externalCronStatus.value = "Erfolg: $msg" }
                .onFailure { err -> _externalCronStatus.value = "Fehler: ${err.message}" }
            _isTriggeringCron.value = false
        }
    }

    private fun <T> unwrapFlowError(label: String, error: Throwable): UiState<T> {
        val fsError = generateSequence(error) { it.cause }
            .filterIsInstance<FirebaseFirestoreException>()
            .firstOrNull()
        if (fsError == null && error is CancellationException) throw error
        val root = fsError ?: error
        Log.w(TAG, "Stream error in $label", root)
        return UiState.Error(root.message ?: "Fehler beim Lesen aus Firestore ($label)")
    }

    private companion object {
        const val TAG = "WeatherVM"
        const val WARNING_REFRESH_INTERVAL_MS = 5L * 60L * 1000L // 5 minutes
    }
}
