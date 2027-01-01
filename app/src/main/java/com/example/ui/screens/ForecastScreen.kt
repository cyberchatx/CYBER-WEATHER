package com.example.ui.screens

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.OpenInNew
import androidx.compose.material.icons.rounded.Air
import androidx.compose.material.icons.rounded.CheckCircle
import androidx.compose.material.icons.rounded.CloudOff
import androidx.compose.material.icons.rounded.Info
import androidx.compose.material.icons.rounded.LocationOn
import androidx.compose.material.icons.rounded.NotificationsActive
import androidx.compose.material.icons.rounded.NotificationsOff
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.Search
import androidx.compose.material.icons.rounded.Sensors
import androidx.compose.material.icons.rounded.Warning
import androidx.compose.material.icons.rounded.WaterDrop
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.FilterChipDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.example.R
import com.example.data.alerts.CyberWeatherGrid
import com.example.data.engine.ScoringEngine
import com.example.data.network.MeteoAlarmParser
import com.example.data.model.AirportStation
import com.example.data.model.GeocodedPlace
import com.example.data.model.LocationTarget
import com.example.data.model.ModelForecastSeries
import com.example.data.model.RiskCellSnapshot
import com.example.data.model.StationDashboardState
import com.example.data.model.StationRegistry
import com.example.data.model.WarningFeedResult
import com.example.data.model.WeatherMetric
import com.example.ui.components.CyberFormatters
import com.example.ui.components.MultiModelTemperatureChart
import com.example.ui.components.modelColor
import com.example.ui.theme.CyberAmber
import com.example.ui.theme.CyberBorder
import com.example.ui.theme.CyberCrimson
import com.example.ui.theme.CyberCyan
import com.example.ui.theme.CyberEmerald
import com.example.ui.theme.CyberObsidian
import com.example.ui.theme.CyberSurface
import com.example.ui.theme.CyberSurfaceElevated
import com.example.ui.theme.CyberSurfaceHigh
import com.example.ui.theme.CyberTextMuted
import com.example.ui.theme.CyberTextPrimary
import com.example.ui.theme.CyberTextSecondary
import com.example.ui.theme.JetBrainsMonoFontFamily
import com.example.ui.viewmodel.UiState

@Composable
fun ForecastScreen(
    selectedTarget: LocationTarget,
    selectedLeadHours: Int,
    dashboardState: UiState<StationDashboardState>,
    riskCellState: UiState<RiskCellSnapshot?>,
    subscribedTopic: String?,
    topicStatusMessage: String?,
    searchResults: List<GeocodedPlace>,
    searchError: String?,
    isSearching: Boolean,
    onSelectStation: (AirportStation) -> Unit,
    onSelectLeadHours: (Int) -> Unit,
    onSearchQuery: (String) -> Unit,
    onSelectCustomPlace: (GeocodedPlace) -> Unit,
    onSubscribeTopic: () -> Unit,
    onUnsubscribeTopic: () -> Unit,
    onRefresh: () -> Unit,
    modifier: Modifier = Modifier
) {
    var showSearchDialog by remember { mutableStateOf(false) }

    LazyColumn(
        modifier = modifier.fillMaxSize(),
        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp)
    ) {
        // Header Bar with Location Search & Refresh
        item {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = "CYBER WEATHER",
                        style = MaterialTheme.typography.labelMedium.copy(letterSpacing = 2.sp),
                        color = CyberCyan
                    )
                    Text(
                        text = selectedTarget.displayName,
                        style = MaterialTheme.typography.headlineLarge,
                        color = CyberTextPrimary,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                }
                Row(verticalAlignment = Alignment.CenterVertically) {
                    IconButton(
                        onClick = { showSearchDialog = true },
                        modifier = Modifier.testTag("location_search_button")
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Search,
                            contentDescription = "Ort ohne Station suchen",
                            tint = CyberCyan
                        )
                    }
                    IconButton(
                        onClick = onRefresh,
                        modifier = Modifier.testTag("refresh_weather_button")
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Refresh,
                            contentDescription = stringResource(R.string.btn_refresh),
                            tint = CyberTextPrimary
                        )
                    }
                }
            }
        }

        // Station Strip (20 Airports: 10 EU + 10 World)
        item {
            LazyRow(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                contentPadding = PaddingValues(end = 8.dp)
            ) {
                items(StationRegistry.stations20, key = { it.icao }) { st ->
                    val selected = selectedTarget is LocationTarget.Station && selectedTarget.airport.icao == st.icao
                    FilterChip(
                        selected = selected,
                        onClick = { onSelectStation(st) },
                        label = {
                            Text(
                                text = "${st.icao} · ${st.city}",
                                style = MaterialTheme.typography.labelMedium
                            )
                        },
                        colors = FilterChipDefaults.filterChipColors(
                            containerColor = CyberSurface,
                            labelColor = CyberTextSecondary,
                            selectedContainerColor = CyberCyan.copy(alpha = 0.18f),
                            selectedLabelColor = CyberCyan
                        ),
                        border = FilterChipDefaults.filterChipBorder(
                            enabled = true,
                            selected = selected,
                            borderColor = CyberBorder,
                            selectedBorderColor = CyberCyan
                        ),
                        modifier = Modifier.testTag("station_chip_${st.icao}")
                    )
                }
            }
        }

        // Non-station fallback notice
        if (!selectedTarget.hasMetarStation) {
            item {
                Surface(
                    color = CyberAmber.copy(alpha = 0.12f),
                    shape = RoundedCornerShape(12.dp),
                    modifier = Modifier
                        .fillMaxWidth()
                        .border(1.dp, CyberAmber.copy(alpha = 0.45f), RoundedCornerShape(12.dp))
                ) {
                    Row(
                        modifier = Modifier.padding(12.dp),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Icon(Icons.Rounded.LocationOn, contentDescription = null, tint = CyberAmber)
                        Spacer(modifier = Modifier.width(8.dp))
                        Text(
                            text = "Ort ohne METAR-Station — nutzt Regionsgewichte (${selectedTarget.region.labelDe}).",
                            style = MaterialTheme.typography.bodyMedium,
                            color = CyberAmber
                        )
                    }
                }
            }
        }

        when (dashboardState) {
            is UiState.Loading -> {
                item {
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(260.dp),
                        contentAlignment = Alignment.Center
                    ) {
                        Column(horizontalAlignment = Alignment.CenterHorizontally) {
                            CircularProgressIndicator(color = CyberCyan, strokeWidth = 3.dp)
                            Spacer(modifier = Modifier.height(12.dp))
                            Text(
                                text = "Lade Open-Meteo Modelle & METAR…",
                                style = MaterialTheme.typography.bodyMedium,
                                color = CyberTextSecondary
                            )
                        }
                    }
                }
            }

            is UiState.Error -> {
                item {
                    ErrorBanner(message = dashboardState.message)
                }
            }

            is UiState.Success -> {
                val data = dashboardState.data

                // Lead time selector (24h / 48h / 72h)
                item {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        listOf(24, 48, 72).forEach { hrs ->
                            val active = selectedLeadHours == hrs
                            Surface(
                                shape = RoundedCornerShape(12.dp),
                                color = if (active) CyberCyan else CyberSurfaceElevated,
                                modifier = Modifier
                                    .weight(1f)
                                    .height(48.dp)
                                    .clip(RoundedCornerShape(12.dp))
                                    .border(
                                        1.dp,
                                        if (active) CyberCyan else CyberBorder,
                                        RoundedCornerShape(12.dp)
                                    )
                                    .clickable { onSelectLeadHours(hrs) }
                                    .testTag("lead_hours_${hrs}")
                            ) {
                                Box(contentAlignment = Alignment.Center) {
                                    Text(
                                        text = "+${hrs}h",
                                        style = MaterialTheme.typography.labelLarge.copy(
                                            fontWeight = FontWeight.Bold
                                        ),
                                        color = if (active) CyberObsidian else CyberTextPrimary
                                    )
                                }
                            }
                        }
                    }
                }

                // Compute live estimates for selected lead bucket
                val tempEval = data.evaluations.firstOrNull {
                    it.metric == WeatherMetric.TEMPERATURE && it.leadBucketHours == selectedLeadHours
                }
                val windEval = data.evaluations.firstOrNull {
                    it.metric == WeatherMetric.WIND && it.leadBucketHours == selectedLeadHours
                }
                val rainEval = data.evaluations.firstOrNull {
                    it.metric == WeatherMetric.RAIN && it.leadBucketHours == selectedLeadHours
                }

                val tempRaw = data.modelSeries.mapNotNull { s ->
                    val pt = s.points.minByOrNull { kotlin.math.abs(it.leadHours - selectedLeadHours) }
                    pt?.tempC?.let { s.spec to it }
                }
                val windRaw = data.modelSeries.mapNotNull { s ->
                    val pt = s.points.minByOrNull { kotlin.math.abs(it.leadHours - selectedLeadHours) }
                    pt?.windKmh?.let { s.spec to it }
                }
                val rainRaw = data.modelSeries.mapNotNull { s ->
                    val pt = s.points.minByOrNull { kotlin.math.abs(it.leadHours - selectedLeadHours) }
                    pt?.precipMm?.let { s.spec to it }
                }

                val tempEst = ScoringEngine.estimateLiveValue(
                    tempRaw, tempEval, WeatherMetric.TEMPERATURE, data.usingRegionalFallback
                )
                val windEst = ScoringEngine.estimateLiveValue(
                    windRaw, windEval, WeatherMetric.WIND, data.usingRegionalFallback
                )
                val rainEst = ScoringEngine.estimateLiveValue(
                    rainRaw, rainEval, WeatherMetric.RAIN, data.usingRegionalFallback
                )

                // Hero Temperature Card (MASSIVE tabular numbers + Uncertainty + Mix Gate Badge + Data Age)
                item {
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(22.dp))
                            .background(
                                Brush.linearGradient(
                                    listOf(CyberSurfaceHigh, CyberSurface)
                                )
                            )
                            .border(1.dp, CyberCyan.copy(alpha = 0.42f), RoundedCornerShape(22.dp))
                            .padding(20.dp)
                    ) {
                        Column(modifier = Modifier.fillMaxWidth()) {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.SpaceBetween,
                                verticalAlignment = Alignment.CenterVertically
                            ) {
                                Surface(
                                    shape = RoundedCornerShape(100.dp),
                                    color = if (tempEst.usedMix) CyberEmerald.copy(alpha = 0.16f) else CyberAmber.copy(alpha = 0.16f),
                                    modifier = Modifier.border(
                                        1.dp,
                                        if (tempEst.usedMix) CyberEmerald.copy(alpha = 0.5f) else CyberAmber.copy(alpha = 0.5f),
                                        RoundedCornerShape(100.dp)
                                    )
                                ) {
                                    Text(
                                        text = if (tempEst.usedMix) "MIX AKTIV" else "EINZELMODELL",
                                        style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.Bold),
                                        color = if (tempEst.usedMix) CyberEmerald else CyberAmber,
                                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp)
                                    )
                                }
                                Text(
                                    text = "Stand ${CyberFormatters.formatDataAge(data.fetchedAtEpochSec)}",
                                    style = MaterialTheme.typography.labelSmall,
                                    color = CyberTextSecondary
                                )
                            }

                            Spacer(modifier = Modifier.height(10.dp))

                            Row(
                                verticalAlignment = Alignment.Bottom,
                                horizontalArrangement = Arrangement.spacedBy(10.dp)
                            ) {
                                Text(
                                    text = CyberFormatters.formatTemp(tempEst.value),
                                    style = MaterialTheme.typography.displayLarge.copy(
                                        fontSize = 68.sp,
                                        lineHeight = 70.sp,
                                        fontFamily = JetBrainsMonoFontFamily
                                    ),
                                    color = CyberTextPrimary
                                )
                                Column(modifier = Modifier.padding(bottom = 12.dp)) {
                                    Text(
                                        text = "°C",
                                        style = MaterialTheme.typography.headlineMedium,
                                        color = CyberCyan
                                    )
                                    Text(
                                        text = if (tempEst.uncertaintyHalfWidth != null)
                                            "±${CyberFormatters.formatTemp(tempEst.uncertaintyHalfWidth)}°C"
                                        else "± —",
                                        style = MaterialTheme.typography.labelMedium,
                                        color = CyberTextSecondary
                                    )
                                }
                            }

                            Spacer(modifier = Modifier.height(8.dp))

                            Text(
                                text = tempEst.activeModelLabel,
                                style = MaterialTheme.typography.titleMedium,
                                color = CyberCyan
                            )
                            Text(
                                text = tempEst.rationale,
                                style = MaterialTheme.typography.bodyMedium,
                                color = CyberTextSecondary
                            )

                            Spacer(modifier = Modifier.height(12.dp))

                            // Live METAR observation readout (real measurement comparison!)
                            val metar = data.metar
                            Surface(
                                shape = RoundedCornerShape(12.dp),
                                color = CyberObsidian.copy(alpha = 0.65f),
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .border(1.dp, CyberBorder, RoundedCornerShape(12.dp))
                            ) {
                                Column(modifier = Modifier.padding(12.dp)) {
                                    Row(
                                        modifier = Modifier.fillMaxWidth(),
                                        horizontalArrangement = Arrangement.SpaceBetween,
                                        verticalAlignment = Alignment.CenterVertically
                                    ) {
                                        Row(verticalAlignment = Alignment.CenterVertically) {
                                            Icon(
                                                imageVector = Icons.Rounded.Sensors,
                                                contentDescription = null,
                                                tint = if (metar != null) CyberEmerald else CyberTextMuted,
                                                modifier = Modifier.size(16.dp)
                                            )
                                            Spacer(modifier = Modifier.width(6.dp))
                                            Text(
                                                text = "LIVE METAR (aviationweather.gov)",
                                                style = MaterialTheme.typography.labelSmall,
                                                color = CyberTextSecondary
                                            )
                                        }
                                        if (metar != null) {
                                            Text(
                                                text = CyberFormatters.formatDataAge(metar.obsEpochSec),
                                                style = MaterialTheme.typography.labelSmall,
                                                color = CyberEmerald
                                            )
                                        }
                                    }
                                    Spacer(modifier = Modifier.height(6.dp))
                                    if (metar != null) {
                                        Row(
                                            modifier = Modifier.fillMaxWidth(),
                                            horizontalArrangement = Arrangement.SpaceBetween
                                        ) {
                                            Text(
                                                text = "${CyberFormatters.formatTemp(metar.tempC)}°C",
                                                style = MaterialTheme.typography.titleMedium.copy(fontFamily = JetBrainsMonoFontFamily),
                                                color = CyberTextPrimary
                                            )
                                            Text(
                                                text = "${CyberFormatters.formatWind(metar.windKmh)} km/h",
                                                style = MaterialTheme.typography.titleMedium.copy(fontFamily = JetBrainsMonoFontFamily),
                                                color = CyberTextPrimary
                                            )
                                            Text(
                                                text = if (metar.rainObserved) "Niederschlag" else "Trocken",
                                                style = MaterialTheme.typography.labelLarge,
                                                color = if (metar.rainObserved) CyberCyan else CyberTextSecondary
                                            )
                                        }
                                        Spacer(modifier = Modifier.height(4.dp))
                                        Text(
                                            text = metar.rawOb,
                                            style = MaterialTheme.typography.labelSmall,
                                            color = CyberTextMuted,
                                            maxLines = 2,
                                            overflow = TextOverflow.Ellipsis
                                        )
                                    } else {
                                        Text(
                                            text = data.metarError ?: if (data.target.hasMetarStation)
                                                "Kein METAR-Messwert verfügbar."
                                            else "Für Orte ohne Flughafen gibt es keine METAR-Direktmessung.",
                                            style = MaterialTheme.typography.bodyMedium,
                                            color = CyberTextMuted
                                        )
                                    }
                                }
                            }
                        }
                    }
                }

                // Risk 1–10 (strictly labeled "nicht amtlich") + anonymous FCM ~20km CH/LI Topic
                val chLiCell = CyberWeatherGrid.cellForLatLon(data.target.lat, data.target.lon)
                if (chLiCell != null) {
                    item {
                        RiskAndTopicCard(
                            cell = chLiCell,
                            riskCellState = riskCellState,
                            subscribedTopic = subscribedTopic,
                            topicStatusMessage = topicStatusMessage,
                            onSubscribeTopic = onSubscribeTopic,
                            onUnsubscribeTopic = onUnsubscribeTopic
                        )
                    }
                }

                // Official Warnings Banner (NEVER shows "Keine Warnung" without verified feed!)
                item {
                    WarningBannerCard(warningFeed = data.warningFeed)
                }

                // Wind & Rain Big Number Cards
                item {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(12.dp)
                    ) {
                        BigMetricTile(
                            icon = Icons.Rounded.Air,
                            label = "WIND (+${selectedLeadHours}H)",
                            value = CyberFormatters.formatWind(windEst.value),
                            unit = "km/h",
                            uncertainty = windEst.uncertaintyHalfWidth?.let { "±${CyberFormatters.formatWind(it)} km/h" } ?: "± —",
                            modeLabel = if (windEst.usedMix) "Mix" else "Einzelmodell",
                            accent = CyberCyan,
                            modifier = Modifier.weight(1f)
                        )
                        BigMetricTile(
                            icon = Icons.Rounded.WaterDrop,
                            label = "REGEN (+${selectedLeadHours}H)",
                            value = CyberFormatters.formatPrecip(rainEst.value),
                            unit = "mm/h",
                            uncertainty = rainEst.uncertaintyHalfWidth?.let { "±${CyberFormatters.formatPrecip(it)} mm" } ?: "± —",
                            modeLabel = if (rainEst.usedMix) "Mix" else "Einzelmodell",
                            accent = CyberEmerald,
                            modifier = Modifier.weight(1f)
                        )
                    }
                }

                // Multi-model 72h spaghetti chart
                item {
                    MultiModelTemperatureChart(
                        seriesList = data.modelSeries,
                        selectedLeadHours = selectedLeadHours
                    )
                }

                // Per-model breakdown with weights & bias
                item {
                    Text(
                        text = "EINZELMODELLE · GEWICHTE & BIAS (+${selectedLeadHours}H)",
                        style = MaterialTheme.typography.labelMedium,
                        color = CyberTextSecondary
                    )
                }
                items(data.modelSeries, key = { it.spec.apiId }) { series ->
                    val score = tempEval?.modelScores?.firstOrNull { it.model == series.spec }
                    ModelBreakdownCard(
                        series = series,
                        selectedLeadHours = selectedLeadHours,
                        weight = score?.weight,
                        bias = score?.bias,
                        mae = score?.mae,
                        isBest = tempEval?.bestSingleModel == series.spec
                    )
                }

                // Verbatim API Errors (never hidden or fabricated)
                if (data.errors.isNotEmpty()) {
                    item {
                        ErrorBanner(message = data.errors.joinToString("\n"))
                    }
                }
            }
        }
    }

    if (showSearchDialog) {
        AlertDialog(
            onDismissRequest = { showSearchDialog = false },
            containerColor = CyberSurfaceElevated,
            title = {
                Text(
                    text = "Ort ohne Station suchen",
                    style = MaterialTheme.typography.headlineMedium,
                    color = CyberTextPrimary
                )
            },
            text = {
                var query by remember { mutableStateOf("") }
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    OutlinedTextField(
                        value = query,
                        onValueChange = {
                            query = it
                            onSearchQuery(it)
                        },
                        label = { Text("Stadt oder Ort") },
                        singleLine = true,
                        colors = OutlinedTextFieldDefaults.colors(
                            focusedBorderColor = CyberCyan,
                            unfocusedBorderColor = CyberBorder,
                            focusedTextColor = CyberTextPrimary,
                            unfocusedTextColor = CyberTextPrimary
                        ),
                        modifier = Modifier
                            .fillMaxWidth()
                            .testTag("place_search_input")
                    )
                    if (isSearching) {
                        LinearProgressIndicator(modifier = Modifier.fillMaxWidth(), color = CyberCyan)
                    }
                    searchError?.let {
                        Text(text = it, color = CyberCrimson, style = MaterialTheme.typography.bodyMedium)
                    }
                    searchResults.forEach { place ->
                        Surface(
                            shape = RoundedCornerShape(10.dp),
                            color = CyberSurface,
                            modifier = Modifier
                                .fillMaxWidth()
                                .clickable {
                                    onSelectCustomPlace(place)
                                    showSearchDialog = false
                                }
                                .padding(vertical = 2.dp)
                        ) {
                            Text(
                                text = place.label,
                                style = MaterialTheme.typography.bodyLarge,
                                color = CyberTextPrimary,
                                modifier = Modifier.padding(12.dp)
                            )
                        }
                    }
                    if (!isSearching && query.length >= 2 && searchResults.isEmpty() && searchError == null) {
                        Text(
                            text = "Keine Treffer über Open-Meteo Geocoding gefunden.",
                            style = MaterialTheme.typography.bodyMedium,
                            color = CyberTextMuted
                        )
                    }
                }
            },
            confirmButton = {
                TextButton(onClick = { showSearchDialog = false }) {
                    Text("Schließen", color = CyberCyan)
                }
            }
        )
    }
}

@Composable
private fun RiskAndTopicCard(
    cell: CyberWeatherGrid.GridCell,
    riskCellState: UiState<RiskCellSnapshot?>,
    subscribedTopic: String?,
    topicStatusMessage: String?,
    onSubscribeTopic: () -> Unit,
    onUnsubscribeTopic: () -> Unit
) {
    val context = LocalContext.current
    val notifPermLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { granted ->
        if (granted) onSubscribeTopic()
    }

    val snapshot = (riskCellState as? UiState.Success)?.data
    val score = snapshot?.score?.toInt()
    val bandColor = when {
        score == null -> CyberTextMuted
        score >= 7 -> CyberCrimson
        score >= 4 -> CyberAmber
        else -> CyberEmerald
    }
    val bandLabel = when {
        score == null -> "KEINE DATEN"
        score >= 7 -> "ROT"
        score >= 4 -> "GELB"
        else -> "GRÜN (nur App)"
    }
    val isSubscribed = subscribedTopic == cell.topic

    Surface(
        shape = RoundedCornerShape(16.dp),
        color = CyberSurfaceElevated.copy(alpha = 0.92f),
        modifier = Modifier
            .fillMaxWidth()
            .border(1.dp, bandColor.copy(alpha = 0.55f), RoundedCornerShape(16.dp))
            .testTag("risk_cell_card")
    ) {
        Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = "RISIKO 1–10 · nicht amtlich",
                        style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.Bold),
                        color = CyberCyan
                    )
                    Text(
                        text = "$bandLabel · Feld ${cell.cellId}",
                        style = MaterialTheme.typography.titleMedium,
                        color = bandColor
                    )
                }
                Text(
                    text = score?.let { "$it/10" } ?: "—",
                    style = MaterialTheme.typography.headlineLarge.copy(fontFamily = JetBrainsMonoFontFamily),
                    color = bandColor
                )
            }
            Text(
                text = if (snapshot == null || !snapshot.dataAvailable) {
                    "Noch kein Cloud-Functions-Lauf in risk_cells_server/${cell.cellId}. Eigene Werte erscheinen hier als \"nicht amtlich\" (nie tiefer als amtliche Warnung)."
                } else {
                    "Stand: ${CyberFormatters.formatLocalTime(snapshot.updatedAt?.seconds)} · " +
                        "Modell: ${snapshot.rawModelScore ?: "—"}/10 · Amtlicher Boden: ${snapshot.officialFloor ?: "—"}/10 · " +
                        "Hauptfaktor: ${snapshot.dominantHazard} (nicht amtlich)"
                },
                style = MaterialTheme.typography.bodyMedium,
                color = CyberTextSecondary
            )
            if (isSubscribed) {
                OutlinedButton(
                    onClick = onUnsubscribeTopic,
                    modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp).testTag("fcm_unsubscribe_button")
                ) {
                    Icon(Icons.Rounded.NotificationsOff, contentDescription = null, tint = CyberTextSecondary, modifier = Modifier.size(18.dp))
                    Spacer(modifier = Modifier.width(8.dp))
                    Text("Push-Abo für ${cell.topic} beenden", color = CyberTextPrimary)
                }
            } else {
                Button(
                    onClick = {
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
                            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
                        ) {
                            notifPermLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
                        } else {
                            onSubscribeTopic()
                        }
                    },
                    colors = ButtonDefaults.buttonColors(containerColor = CyberCyan, contentColor = CyberObsidian),
                    modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp).testTag("fcm_subscribe_button")
                ) {
                    Icon(Icons.Rounded.NotificationsActive, contentDescription = null, modifier = Modifier.size(18.dp))
                    Spacer(modifier = Modifier.width(8.dp))
                    Text("Push ab Gelb abonnieren (anonym)")
                }
            }
            if (!topicStatusMessage.isNullOrBlank()) {
                Text(text = topicStatusMessage, style = MaterialTheme.typography.labelSmall, color = CyberEmerald)
            }
        }
    }
}

@Composable
private fun WarningBannerCard(warningFeed: WarningFeedResult) {
    val context = LocalContext.current
    fun openHttpsLink(rawUrl: String) {
        if (!rawUrl.startsWith("https://")) return
        runCatching {
            val intent = Intent(Intent.ACTION_VIEW, Uri.parse(rawUrl))
            context.startActivity(intent)
        }
    }

    val (bg, border, tint, icon, title, subtitle) = when (warningFeed) {
        is WarningFeedResult.Active -> WarningStyle(
            CyberCrimson.copy(alpha = 0.14f),
            CyberCrimson.copy(alpha = 0.6f),
            CyberCrimson,
            Icons.Rounded.Warning,
            "${warningFeed.alerts.size} amtliche Warnung(en)",
            "Quelle: ${warningFeed.source} · Stand ${CyberFormatters.formatLocalTime(warningFeed.fetchedAtEpochSec)}"
        )
        is WarningFeedResult.VerifiedClear -> WarningStyle(
            CyberEmerald.copy(alpha = 0.12f),
            CyberEmerald.copy(alpha = 0.45f),
            CyberEmerald,
            Icons.Rounded.CheckCircle,
            warningFeed.customMessage ?: stringResource(R.string.verified_no_warning),
            "Quelle: ${warningFeed.source} · Stand ${CyberFormatters.formatLocalTime(warningFeed.fetchedAtEpochSec)}"
        )
        is WarningFeedResult.NoData -> WarningStyle(
            CyberAmber.copy(alpha = 0.12f),
            CyberAmber.copy(alpha = 0.45f),
            CyberAmber,
            Icons.Rounded.CloudOff,
            stringResource(R.string.no_warning_data),
            buildString {
                if (!warningFeed.source.isNullOrBlank()) append("Quelle: ${warningFeed.source} · ")
                append(warningFeed.reason)
            }
        )
    }

    val delayNotice = when (warningFeed) {
        is WarningFeedResult.Active -> warningFeed.delayNotice
        is WarningFeedResult.VerifiedClear -> warningFeed.delayNotice
        is WarningFeedResult.NoData -> warningFeed.delayNotice
    }
    val disclaimer = when (warningFeed) {
        is WarningFeedResult.Active -> warningFeed.disclaimer
        is WarningFeedResult.VerifiedClear -> warningFeed.disclaimer
        is WarningFeedResult.NoData -> warningFeed.disclaimer
    }

    Surface(
        shape = RoundedCornerShape(16.dp),
        color = bg,
        modifier = Modifier
            .fillMaxWidth()
            .border(1.dp, border, RoundedCornerShape(16.dp))
            .testTag("warning_banner")
    ) {
        Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Icon(imageVector = icon, contentDescription = null, tint = tint, modifier = Modifier.size(22.dp))
                Spacer(modifier = Modifier.width(10.dp))
                Column(modifier = Modifier.weight(1f)) {
                    Text(text = title, style = MaterialTheme.typography.titleMedium, color = tint)
                    Text(text = subtitle, style = MaterialTheme.typography.bodyMedium, color = CyberTextSecondary)
                }
            }
            if (warningFeed is WarningFeedResult.Active) {
                warningFeed.alerts.forEach { alert ->
                    val onsetEpoch = MeteoAlarmParser.parseIsoToEpochSec(alert.effectiveIso)
                    val expiresEpoch = MeteoAlarmParser.parseIsoToEpochSec(alert.expiresIso)
                    val sentEpoch = MeteoAlarmParser.parseIsoToEpochSec(alert.sentIso)
                    Surface(
                        color = CyberObsidian.copy(alpha = 0.6f),
                        shape = RoundedCornerShape(10.dp),
                        modifier = Modifier
                            .fillMaxWidth()
                            .border(1.dp, CyberBorder.copy(alpha = 0.6f), RoundedCornerShape(10.dp))
                    ) {
                        Column(
                            modifier = Modifier.padding(12.dp),
                            verticalArrangement = Arrangement.spacedBy(5.dp)
                        ) {
                            Text(
                                text = alert.headline,
                                style = MaterialTheme.typography.titleMedium,
                                color = CyberTextPrimary
                            )
                            Text(
                                text = buildString {
                                    append("Stufe: ${alert.severity}")
                                    if (alert.areaName.isNotBlank()) append(" · Gebiet: ${alert.areaName}")
                                },
                                style = MaterialTheme.typography.labelMedium,
                                color = CyberAmber
                            )
                            if (alert.description.isNotBlank()) {
                                Text(
                                    text = alert.description,
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = CyberTextSecondary
                                )
                            }
                            if (alert.instruction.isNotBlank() && !alert.description.contains(alert.instruction)) {
                                Text(
                                    text = alert.instruction,
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = CyberTextPrimary
                                )
                            }
                            if (onsetEpoch != null || expiresEpoch != null) {
                                Text(
                                    text = "Gültig: ${CyberFormatters.formatLocalTime(onsetEpoch)} – ${CyberFormatters.formatLocalTime(expiresEpoch)}",
                                    style = MaterialTheme.typography.labelSmall,
                                    color = CyberTextSecondary
                                )
                            }
                            if (sentEpoch != null) {
                                Text(
                                    text = "Ausgabezeit: ${CyberFormatters.formatLocalTime(sentEpoch)}",
                                    style = MaterialTheme.typography.labelSmall,
                                    color = CyberTextMuted
                                )
                            }
                            if (alert.linkUrl.startsWith("https://")) {
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    modifier = Modifier
                                        .heightIn(min = 48.dp)
                                        .clip(RoundedCornerShape(8.dp))
                                        .clickable { openHttpsLink(alert.linkUrl) }
                                        .padding(end = 8.dp)
                                        .testTag("warning_link_button")
                                ) {
                                    Icon(
                                        imageVector = Icons.AutoMirrored.Rounded.OpenInNew,
                                        contentDescription = "Amtliche Warnung im Browser öffnen",
                                        tint = CyberCyan,
                                        modifier = Modifier.size(16.dp)
                                    )
                                    Spacer(modifier = Modifier.width(6.dp))
                                    Text(
                                        text = "Originalwarnung bei MeteoAlarm öffnen",
                                        style = MaterialTheme.typography.labelMedium.copy(
                                            textDecoration = TextDecoration.Underline
                                        ),
                                        color = CyberCyan
                                    )
                                }
                            }
                        }
                    }
                }
            }
            if (!delayNotice.isNullOrBlank()) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 48.dp)
                        .clip(RoundedCornerShape(8.dp))
                        .clickable { openHttpsLink(MeteoAlarmParser.METEOALARM_WEB_URL) }
                        .padding(vertical = 4.dp)
                        .testTag("warning_delay_notice")
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Info,
                        contentDescription = null,
                        tint = CyberTextMuted,
                        modifier = Modifier.size(16.dp)
                    )
                    Spacer(modifier = Modifier.width(6.dp))
                    Text(
                        text = delayNotice,
                        style = MaterialTheme.typography.labelSmall,
                        color = CyberTextSecondary
                    )
                }
            }
            if (!disclaimer.isNullOrBlank()) {
                Surface(
                    shape = RoundedCornerShape(8.dp),
                    color = CyberObsidian.copy(alpha = 0.7f),
                    modifier = Modifier
                        .fillMaxWidth()
                        .border(1.dp, CyberAmber.copy(alpha = 0.35f), RoundedCornerShape(8.dp))
                        .testTag("warning_alarm_disclaimer")
                ) {
                    Text(
                        text = disclaimer,
                        style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                        color = CyberAmber,
                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 8.dp)
                    )
                }
            }
        }
    }
}

private data class WarningStyle(
    val bg: Color,
    val border: Color,
    val tint: Color,
    val icon: ImageVector,
    val title: String,
    val subtitle: String
)

@Composable
private fun BigMetricTile(
    icon: ImageVector,
    label: String,
    value: String,
    unit: String,
    uncertainty: String,
    modeLabel: String,
    accent: Color,
    modifier: Modifier = Modifier
) {
    Surface(
        shape = RoundedCornerShape(18.dp),
        color = CyberSurfaceElevated.copy(alpha = 0.9f),
        modifier = modifier.border(1.dp, CyberBorder, RoundedCornerShape(18.dp))
    ) {
        Column(modifier = Modifier.padding(14.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Icon(icon, contentDescription = null, tint = accent, modifier = Modifier.size(16.dp))
                Spacer(modifier = Modifier.width(6.dp))
                Text(label, style = MaterialTheme.typography.labelSmall, color = CyberTextSecondary)
            }
            Spacer(modifier = Modifier.height(8.dp))
            Row(verticalAlignment = Alignment.Bottom) {
                Text(
                    text = value,
                    style = MaterialTheme.typography.displayMedium.copy(fontSize = 36.sp),
                    color = CyberTextPrimary
                )
                Spacer(modifier = Modifier.width(4.dp))
                Text(
                    text = unit,
                    style = MaterialTheme.typography.labelMedium,
                    color = accent,
                    modifier = Modifier.padding(bottom = 6.dp)
                )
            }
            Spacer(modifier = Modifier.height(4.dp))
            Text(
                text = "$uncertainty · $modeLabel",
                style = MaterialTheme.typography.labelSmall,
                color = CyberTextMuted
            )
        }
    }
}

@Composable
private fun ModelBreakdownCard(
    series: ModelForecastSeries,
    selectedLeadHours: Int,
    weight: Double?,
    bias: Double?,
    mae: Double?,
    isBest: Boolean
) {
    val pt = series.points.minByOrNull { kotlin.math.abs(it.leadHours - selectedLeadHours) }
    val traceColor = modelColor(series.spec)

    Surface(
        shape = RoundedCornerShape(14.dp),
        color = CyberSurface.copy(alpha = 0.9f),
        modifier = Modifier
            .fillMaxWidth()
            .border(
                1.dp,
                if (isBest) CyberCyan.copy(alpha = 0.65f) else CyberBorder,
                RoundedCornerShape(14.dp)
            )
    ) {
        Column(modifier = Modifier.padding(12.dp)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically
            ) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Box(
                        modifier = Modifier
                            .size(9.dp)
                            .clip(CircleShape)
                            .background(if (series.available) traceColor else CyberTextMuted)
                    )
                    Spacer(modifier = Modifier.width(8.dp))
                    Column {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Text(
                                text = series.spec.displayName,
                                style = MaterialTheme.typography.titleMedium,
                                color = if (series.available) CyberTextPrimary else CyberTextMuted
                            )
                            if (isBest && series.available) {
                                Spacer(modifier = Modifier.width(6.dp))
                                Text(
                                    text = "BEST",
                                    style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.Bold),
                                    color = CyberCyan,
                                    modifier = Modifier
                                        .clip(RoundedCornerShape(4.dp))
                                        .background(CyberCyan.copy(alpha = 0.14f))
                                        .padding(horizontal = 5.dp, vertical = 1.dp)
                                )
                            }
                        }
                        Text(
                            text = if (series.available) series.spec.provider else (series.note ?: "Nicht verfügbar"),
                            style = MaterialTheme.typography.labelSmall,
                            color = CyberTextMuted
                        )
                    }
                }
                if (series.available && pt != null) {
                    Column(horizontalAlignment = Alignment.End) {
                        Text(
                            text = "${CyberFormatters.formatTemp(pt.tempC)}°C",
                            style = MaterialTheme.typography.titleMedium.copy(fontFamily = JetBrainsMonoFontFamily),
                            color = CyberTextPrimary
                        )
                        Text(
                            text = "${CyberFormatters.formatWind(pt.windKmh)} km/h · ${CyberFormatters.formatPrecip(pt.precipMm)} mm",
                            style = MaterialTheme.typography.labelSmall,
                            color = CyberTextSecondary
                        )
                    }
                }
            }
            if (series.available && weight != null) {
                Spacer(modifier = Modifier.height(8.dp))
                LinearProgressIndicator(
                    progress = { weight.toFloat().coerceIn(0f, 1f) },
                    color = traceColor,
                    trackColor = CyberSurfaceHigh,
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(5.dp)
                        .clip(RoundedCornerShape(100.dp))
                )
                Spacer(modifier = Modifier.height(5.dp))
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween
                ) {
                    Text(
                        text = "Gewicht: ${CyberFormatters.formatPct(weight)}",
                        style = MaterialTheme.typography.labelSmall,
                        color = CyberTextSecondary
                    )
                    Text(
                        text = "Bias: ${CyberFormatters.formatSigned(bias, "°C")}",
                        style = MaterialTheme.typography.labelSmall,
                        color = CyberTextSecondary
                    )
                    Text(
                        text = "MAE: ${CyberFormatters.formatTemp(mae)}°C",
                        style = MaterialTheme.typography.labelSmall,
                        color = CyberTextSecondary
                    )
                }
            }
        }
    }
}

@Composable
fun ErrorBanner(message: String, modifier: Modifier = Modifier) {
    Surface(
        shape = RoundedCornerShape(14.dp),
        color = CyberCrimson.copy(alpha = 0.14f),
        modifier = modifier
            .fillMaxWidth()
            .border(1.dp, CyberCrimson.copy(alpha = 0.55f), RoundedCornerShape(14.dp))
    ) {
        Row(modifier = Modifier.padding(12.dp), verticalAlignment = Alignment.Top) {
            Icon(Icons.Rounded.Warning, contentDescription = null, tint = CyberCrimson, modifier = Modifier.size(20.dp))
            Spacer(modifier = Modifier.width(8.dp))
            Text(
                text = message,
                style = MaterialTheme.typography.bodyMedium,
                color = CyberCrimson
            )
        }
    }
}
