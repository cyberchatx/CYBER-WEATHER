package com.example

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Analytics
import androidx.compose.material.icons.outlined.CalendarMonth
import androidx.compose.material.icons.outlined.CloudQueue
import androidx.compose.material.icons.outlined.CompareArrows
import androidx.compose.material.icons.outlined.MonitorHeart
import androidx.compose.material.icons.outlined.Schedule
import androidx.compose.material.icons.rounded.Analytics
import androidx.compose.material.icons.rounded.CalendarMonth
import androidx.compose.material.icons.rounded.Cloud
import androidx.compose.material.icons.rounded.CompareArrows
import androidx.compose.material.icons.rounded.MonitorHeart
import androidx.compose.material.icons.rounded.Schedule
import androidx.compose.material3.FilterChip
import androidx.compose.material3.FilterChipDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.NavigationBarItemDefaults
import androidx.compose.material3.NavigationRail
import androidx.compose.material3.NavigationRailItem
import androidx.compose.material3.NavigationRailItemDefaults
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.credentials.CredentialManager
import androidx.lifecycle.ViewModelProvider.AndroidViewModelFactory.Companion.APPLICATION_KEY
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import com.example.data.alerts.CyberWeatherMessagingService
import com.example.data.firebase.WeatherRepository
import com.example.data.network.WeatherApiClient
import com.example.ui.auth.AuthScreen
import com.example.ui.auth.performSignOut
import com.example.ui.screens.AccuracyScreen
import com.example.ui.screens.AdaptiveStatusBanner
import com.example.ui.screens.ForecastScreen
import com.example.ui.screens.HourlyForecastView
import com.example.ui.screens.SevenDayForecastView
import com.example.ui.screens.SourceComparisonView
import com.example.ui.screens.StatusScreen
import com.example.ui.theme.CyberCyan
import com.example.ui.theme.CyberObsidian
import com.example.ui.theme.CyberSurface
import com.example.ui.theme.CyberTextMuted
import com.example.ui.theme.CyberTextSecondary
import com.example.ui.theme.CyberWeatherTheme
import com.example.ui.viewmodel.WeatherViewModel
import com.google.firebase.Firebase
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.auth.auth
import com.google.firebase.firestore.FirebaseFirestore

private enum class CyberView(
    val labelRes: Int,
    val selectedIcon: ImageVector,
    val unselectedIcon: ImageVector,
    val testTag: String
) {
    CURRENT(R.string.nav_current, Icons.Rounded.Cloud, Icons.Outlined.CloudQueue, "view_current"),
    HOURLY(R.string.nav_hourly, Icons.Rounded.Schedule, Icons.Outlined.Schedule, "view_hourly"),
    SEVEN_DAY(R.string.nav_7day, Icons.Rounded.CalendarMonth, Icons.Outlined.CalendarMonth, "view_7day"),
    SOURCES(R.string.nav_sources, Icons.Rounded.CompareArrows, Icons.Outlined.CompareArrows, "view_sources"),
    ACCURACY(R.string.nav_accuracy, Icons.Rounded.Analytics, Icons.Outlined.Analytics, "view_accuracy"),
    STATUS(R.string.nav_status, Icons.Rounded.MonitorHeart, Icons.Outlined.MonitorHeart, "view_status")
}

private enum class PhoneTab(
    val labelRes: Int,
    val selectedIcon: ImageVector,
    val unselectedIcon: ImageVector,
    val testTag: String
) {
    WEATHER(R.string.nav_weather, Icons.Rounded.Cloud, Icons.Outlined.CloudQueue, "tab_weather"),
    SOURCES(R.string.nav_sources, Icons.Rounded.CompareArrows, Icons.Outlined.CompareArrows, "tab_sources"),
    ACCURACY(R.string.nav_accuracy, Icons.Rounded.Analytics, Icons.Outlined.Analytics, "tab_accuracy"),
    STATUS(R.string.nav_status, Icons.Rounded.MonitorHeart, Icons.Outlined.MonitorHeart, "tab_status")
}

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        CyberWeatherMessagingService.ensureNotificationChannel(this)
        enableEdgeToEdge()
        setContent {
            CyberWeatherTheme {
                CyberWeatherRoot()
            }
        }
    }
}

@Composable
private fun CyberWeatherRoot() {
    var currentUser by remember { mutableStateOf(Firebase.auth.currentUser) }
    DisposableEffect(Unit) {
        val listener = FirebaseAuth.AuthStateListener { auth ->
            currentUser = auth.currentUser
        }
        Firebase.auth.addAuthStateListener(listener)
        onDispose { Firebase.auth.removeAuthStateListener(listener) }
    }

    val user = currentUser
    if (user == null) {
        AuthScreen(onAuthSuccess = { currentUser = Firebase.auth.currentUser })
    } else {
        key(user.uid) {
            AuthenticatedCyberWeatherApp(currentUserId = user.uid)
        }
    }
}

@Composable
private fun AuthenticatedCyberWeatherApp(currentUserId: String) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val credentialManager = remember(context) { CredentialManager.create(context) }

    // Parameterized ViewModel keyed by currentUserId with named Firestore database ID
    val viewModel: WeatherViewModel = viewModel(
        key = currentUserId,
        factory = viewModelFactory {
            initializer {
                val app = checkNotNull(this[APPLICATION_KEY]) {
                    "APPLICATION_KEY missing from CreationExtras"
                }
                val databaseId = app.getString(R.string.firestore_database_id)
                val db = FirebaseFirestore.getInstance(databaseId)
                WeatherViewModel(
                    repository = WeatherRepository(db),
                    apiClient = WeatherApiClient(),
                    currentUserId = currentUserId
                )
            }
        }
    )

    var selectedView by remember { mutableStateOf(CyberView.CURRENT) }

    // Return to main "Aktuell" view when pressing Back from secondary views
    BackHandler(enabled = selectedView != CyberView.CURRENT) {
        selectedView = CyberView.CURRENT
    }

    val activePhoneTab = when (selectedView) {
        CyberView.CURRENT, CyberView.HOURLY, CyberView.SEVEN_DAY -> PhoneTab.WEATHER
        CyberView.SOURCES -> PhoneTab.SOURCES
        CyberView.ACCURACY -> PhoneTab.ACCURACY
        CyberView.STATUS -> PhoneTab.STATUS
    }

    val selectedTarget by viewModel.selectedTarget.collectAsStateWithLifecycle()
    val selectedLeadHours by viewModel.selectedLeadHours.collectAsStateWithLifecycle()
    val selectedRegionFilter by viewModel.selectedRegionFilter.collectAsStateWithLifecycle()
    val dashboardState by viewModel.dashboardState.collectAsStateWithLifecycle()
    val collectionProgress by viewModel.collectionProgress.collectAsStateWithLifecycle()
    val searchResults by viewModel.searchResults.collectAsStateWithLifecycle()
    val searchError by viewModel.searchError.collectAsStateWithLifecycle()
    val isSearching by viewModel.isSearching.collectAsStateWithLifecycle()
    val recentRunsState by viewModel.recentRunsState.collectAsStateWithLifecycle()
    val modelWeightsState by viewModel.modelWeightsState.collectAsStateWithLifecycle()
    val verificationConfigState by viewModel.verificationConfigState.collectAsStateWithLifecycle()
    val recentForecastsState by viewModel.recentForecastsState.collectAsStateWithLifecycle()
    val recentObservationsState by viewModel.recentObservationsState.collectAsStateWithLifecycle()
    val serverRunsState by viewModel.serverRunsState.collectAsStateWithLifecycle()
    val serverMixState by viewModel.serverMixState.collectAsStateWithLifecycle()
    val serverGaps by viewModel.serverGaps.collectAsStateWithLifecycle()
    val riskCellState by viewModel.riskCellState.collectAsStateWithLifecycle()
    val heartbeatsState by viewModel.systemHeartbeatsState.collectAsStateWithLifecycle()
    val modelVersionsState by viewModel.modelVersionsState.collectAsStateWithLifecycle()
    val auditLogsState by viewModel.auditLogsState.collectAsStateWithLifecycle()
    val errorsState by viewModel.errorsState.collectAsStateWithLifecycle()
    val adapterHealthState by viewModel.adapterHealthState.collectAsStateWithLifecycle()
    val aggregatedForecastState by viewModel.aggregatedForecastState.collectAsStateWithLifecycle()
    val jobRunsState by viewModel.jobRunsState.collectAsStateWithLifecycle()
    val rejectedConfigsState by viewModel.rejectedConfigsState.collectAsStateWithLifecycle()
    val locationLearningStatesState by viewModel.locationLearningStatesState.collectAsStateWithLifecycle()
    val sparkUsageState by viewModel.sparkUsageState.collectAsStateWithLifecycle()
    val subscribedTopic by viewModel.subscribedTopic.collectAsStateWithLifecycle()
    val topicStatusMessage by viewModel.topicStatusMessage.collectAsStateWithLifecycle()
    val fcmToken by viewModel.fcmToken.collectAsStateWithLifecycle()
    val sloganEvaluation by viewModel.sloganEvaluation.collectAsStateWithLifecycle()
    val externalCronStatus by viewModel.externalCronStatus.collectAsStateWithLifecycle()
    val isTriggeringCron by viewModel.isTriggeringCron.collectAsStateWithLifecycle()

    BoxWithConstraints(
        modifier = Modifier
            .fillMaxSize()
            .background(CyberObsidian)
    ) {
        val useRail = maxWidth >= 600.dp

        Image(
            painter = painterResource(id = R.drawable.cyber_radar_bg_1798830110148),
            contentDescription = null,
            contentScale = ContentScale.Crop,
            modifier = Modifier
                .fillMaxSize()
                .alpha(0.32f)
        )

        Scaffold(
            containerColor = Color.Transparent,
            contentWindowInsets = WindowInsets.statusBars,
            bottomBar = {
                if (!useRail) {
                    NavigationBar(
                        containerColor = CyberSurface.copy(alpha = 0.95f),
                        contentColor = CyberCyan,
                        windowInsets = WindowInsets.navigationBars
                    ) {
                        PhoneTab.entries.forEach { tab ->
                            val selected = activePhoneTab == tab
                            NavigationBarItem(
                                selected = selected,
                                onClick = {
                                    selectedView = when (tab) {
                                        PhoneTab.WEATHER -> if (activePhoneTab == PhoneTab.WEATHER) selectedView else CyberView.CURRENT
                                        PhoneTab.SOURCES -> CyberView.SOURCES
                                        PhoneTab.ACCURACY -> CyberView.ACCURACY
                                        PhoneTab.STATUS -> CyberView.STATUS
                                    }
                                },
                                icon = {
                                    Icon(
                                        imageVector = if (selected) tab.selectedIcon else tab.unselectedIcon,
                                        contentDescription = stringResource(tab.labelRes)
                                    )
                                },
                                label = { Text(stringResource(tab.labelRes), maxLines = 1) },
                                colors = NavigationBarItemDefaults.colors(
                                    selectedIconColor = CyberObsidian,
                                    selectedTextColor = CyberCyan,
                                    indicatorColor = CyberCyan,
                                    unselectedIconColor = CyberTextMuted,
                                    unselectedTextColor = CyberTextMuted
                                ),
                                modifier = Modifier.testTag(tab.testTag)
                            )
                        }
                    }
                }
            }
        ) { innerPadding ->
            Row(
                modifier = Modifier
                    .fillMaxSize()
                    .padding(innerPadding)
            ) {
                if (useRail) {
                    NavigationRail(
                        containerColor = CyberSurface.copy(alpha = 0.95f),
                        contentColor = CyberCyan,
                        modifier = Modifier.windowInsetsPadding(WindowInsets.safeDrawing)
                    ) {
                        CyberView.entries.forEach { view ->
                            val selected = selectedView == view
                            NavigationRailItem(
                                selected = selected,
                                onClick = { selectedView = view },
                                icon = {
                                    Icon(
                                        imageVector = if (selected) view.selectedIcon else view.unselectedIcon,
                                        contentDescription = stringResource(view.labelRes)
                                    )
                                },
                                label = { Text(stringResource(view.labelRes), maxLines = 1) },
                                colors = NavigationRailItemDefaults.colors(
                                    selectedIconColor = CyberObsidian,
                                    selectedTextColor = CyberCyan,
                                    indicatorColor = CyberCyan,
                                    unselectedIconColor = CyberTextMuted,
                                    unselectedTextColor = CyberTextMuted
                                ),
                                modifier = Modifier.testTag(view.testTag)
                            )
                        }
                    }
                }

                Column(modifier = Modifier.weight(1f).fillMaxSize()) {
                    // Phone weather sub-navigation chips: Aktuell | Stunden | 7 Tage
                    if (!useRail && activePhoneTab == PhoneTab.WEATHER) {
                        LazyRow(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 16.dp, vertical = 4.dp),
                            horizontalArrangement = Arrangement.spacedBy(8.dp)
                        ) {
                            items(listOf(CyberView.CURRENT, CyberView.HOURLY, CyberView.SEVEN_DAY)) { sub ->
                                FilterChip(
                                    selected = selectedView == sub,
                                    onClick = { selectedView = sub },
                                    label = {
                                        Text(
                                            text = stringResource(sub.labelRes),
                                            style = MaterialTheme.typography.labelMedium
                                        )
                                    },
                                    colors = FilterChipDefaults.filterChipColors(
                                        containerColor = CyberSurface.copy(alpha = 0.9f),
                                        selectedContainerColor = CyberCyan.copy(alpha = 0.2f),
                                        selectedLabelColor = CyberCyan,
                                        labelColor = CyberTextSecondary
                                    ),
                                    modifier = Modifier.testTag("chip_${sub.testTag}")
                                )
                            }
                        }
                    }

                    Box(modifier = Modifier.weight(1f).fillMaxSize()) {
                        when (selectedView) {
                            CyberView.CURRENT -> Column(modifier = Modifier.fillMaxSize()) {
                                AdaptiveStatusBanner(
                                    dashboardState = dashboardState,
                                    modelVersionsState = modelVersionsState,
                                    auditLogsState = auditLogsState,
                                    modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp)
                                )
                                ForecastScreen(
                                    selectedTarget = selectedTarget,
                                    selectedLeadHours = selectedLeadHours,
                                    dashboardState = dashboardState,
                                    riskCellState = riskCellState,
                                    subscribedTopic = subscribedTopic,
                                    topicStatusMessage = topicStatusMessage,
                                    searchResults = searchResults,
                                    searchError = searchError,
                                    isSearching = isSearching,
                                    onSelectStation = viewModel::selectStation,
                                    onSelectLeadHours = viewModel::selectLeadHours,
                                    onSearchQuery = viewModel::searchPlaces,
                                    onSelectCustomPlace = viewModel::selectCustomPlace,
                                    onSubscribeTopic = viewModel::subscribeToSelectedCellTopic,
                                    onUnsubscribeTopic = viewModel::unsubscribeFromCellTopic,
                                    onRefresh = viewModel::refreshSelectedLocation,
                                    modifier = Modifier.weight(1f)
                                )
                            }

                            CyberView.HOURLY -> HourlyForecastView(
                                dashboardState = dashboardState,
                                modelVersionsState = modelVersionsState,
                                auditLogsState = auditLogsState
                            )

                            CyberView.SEVEN_DAY -> SevenDayForecastView(
                                dashboardState = dashboardState,
                                modelVersionsState = modelVersionsState,
                                auditLogsState = auditLogsState
                            )

                            CyberView.SOURCES -> SourceComparisonView(
                                dashboardState = dashboardState,
                                aggregatedForecastState = aggregatedForecastState,
                                modelVersionsState = modelVersionsState,
                                auditLogsState = auditLogsState
                            )

                            CyberView.ACCURACY -> AccuracyScreen(
                                sloganEvaluation = sloganEvaluation,
                                modelWeightsState = modelWeightsState,
                                verificationConfigState = verificationConfigState,
                                selectedRegionFilter = selectedRegionFilter,
                                onSelectRegionFilter = viewModel::selectRegionFilter,
                                onSaveConfig = viewModel::saveVerificationConfig,
                                errorsState = errorsState,
                                modelVersionsState = modelVersionsState
                            )

                            CyberView.STATUS -> StatusScreen(
                                collectionProgress = collectionProgress,
                                recentRunsState = recentRunsState,
                                forecastsState = recentForecastsState,
                                observationsState = recentObservationsState,
                                serverRunsState = serverRunsState,
                                serverMixState = serverMixState,
                                serverGaps = serverGaps,
                                heartbeatsState = heartbeatsState,
                                fcmToken = fcmToken,
                                configState = verificationConfigState,
                                externalCronStatus = externalCronStatus,
                                isTriggeringCron = isTriggeringCron,
                                onCollectAll20 = viewModel::collectAll20Stations,
                                onLoadFcmToken = viewModel::loadFcmToken,
                                onTriggerExternalCron = viewModel::triggerExternalCollector,
                                onSignOut = { performSignOut(credentialManager, scope) },
                                adapterHealthState = adapterHealthState,
                                modelVersionsState = modelVersionsState,
                                auditLogsState = auditLogsState,
                                jobRunsState = jobRunsState,
                                rejectedConfigsState = rejectedConfigsState,
                                locationLearningStatesState = locationLearningStatesState,
                                sparkUsageState = sparkUsageState
                            )
                        }
                    }
                }
            }
        }
    }
}
