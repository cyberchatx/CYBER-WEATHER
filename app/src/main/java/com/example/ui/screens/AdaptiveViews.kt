package com.example.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.AutoGraph
import androidx.compose.material.icons.rounded.CompareArrows
import androidx.compose.material.icons.rounded.ErrorOutline
import androidx.compose.material.icons.rounded.History
import androidx.compose.material.icons.rounded.Schedule
import androidx.compose.material.icons.rounded.Shield
import androidx.compose.material.icons.rounded.Verified
import androidx.compose.material.icons.rounded.Warning
import androidx.compose.material3.FilterChip
import androidx.compose.material3.FilterChipDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.example.data.model.AdapterHealthRecord
import com.example.data.model.AggregatedForecastRecord
import com.example.data.model.AuditLogRecord
import com.example.data.model.ErrorRecord
import com.example.data.model.JobRunRecord
import com.example.data.model.LocationLearningStateRecord
import com.example.data.model.ModelForecastSeries
import com.example.data.model.ModelVersionRecord
import com.example.data.model.RejectedConfigRecord
import com.example.data.model.SparkUsageRecord
import com.example.data.model.StationDashboardState
import com.example.ui.components.CyberFormatters
import com.example.ui.theme.CyberAmber
import com.example.ui.theme.CyberBorder
import com.example.ui.theme.CyberCrimson
import com.example.ui.theme.CyberCyan
import com.example.ui.theme.CyberEmerald
import com.example.ui.theme.CyberSurface
import com.example.ui.theme.CyberSurfaceElevated
import com.example.ui.theme.CyberSurfaceHigh
import com.example.ui.theme.CyberTextMuted
import com.example.ui.theme.CyberTextPrimary
import com.example.ui.theme.CyberTextSecondary
import com.example.ui.theme.JetBrainsMonoFontFamily
import com.example.ui.viewmodel.UiState
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.math.sqrt

private val dayFmt: DateTimeFormatter = DateTimeFormatter.ofPattern("EEE dd.MM.", Locale.GERMANY)

private val HORIZON_FILTERS = listOf(
    "ALL" to "Alle",
    "0_6h" to "0–6 h",
    "6_24h" to "6–24 h",
    "1_3d" to "1–3 Tage",
    "4_7d" to "4–7 Tage"
)

private val SOURCE_ATTRIBUTION_LIST = listOf(
    Triple("open_meteo", "Open-Meteo (ECMWF/ICON/GFS)", "CC BY 4.0 · non-commercial free tier"),
    Triple("met_norway", "MET Norway Locationforecast 2.0", "CC BY 4.0 / NLOD · kein Yr-Branding"),
    Triple("bright_sky_dwd", "Bright Sky / DWD Open Data", "CC BY 4.0 · Fair-Use-Instanz"),
    Triple("nws_gov", "NWS api.weather.gov (US)", "Public Domain · nur USA")
)

private fun computeStdDev(values: List<Double>): Double? {
    if (values.size < 2) return null
    val mean = values.average()
    val variance = values.sumOf { (it - mean) * (it - mean) } / values.size
    return sqrt(variance)
}

private fun computeMedian(values: List<Double>): Double? {
    if (values.isEmpty()) return null
    val sorted = values.sorted()
    val mid = sorted.size / 2
    return if (sorted.size % 2 == 0) (sorted[mid - 1] + sorted[mid]) / 2.0 else sorted[mid]
}

/**
 * Flags temperature outliers using MAD (Median Absolute Deviation) when >= 3 sources exist.
 * Returns indices of outlier values.
 */
private fun detectTempOutlierIndices(values: List<Double>): Set<Int> {
    if (values.size < 3) return emptySet()
    val median = computeMedian(values) ?: return emptySet()
    val deviations = values.map { abs(it - median) }
    val mad = computeMedian(deviations) ?: return emptySet()
    if (mad < 0.35) return emptySet()
    return values.indices.filter { abs(values[it] - median) > 3.0 * (1.4826 * mad) }.toSet()
}

private fun computeConfidencePct(tempSpreadStd: Double?, availableSources: Int): Int? {
    if (tempSpreadStd == null || availableSources <= 0) return null
    val sourceFactor = (availableSources.coerceAtMost(4) / 4.0) * 35.0
    val spreadFactor = (1.0 - (tempSpreadStd / 5.0).coerceIn(0.0, 1.0)) * 65.0
    return (sourceFactor + spreadFactor).roundToInt().coerceIn(5, 98)
}

private fun formatHorizonLabel(bucket: String): String = when (bucket) {
    "0_6h" -> "0–6 h"
    "6_24h" -> "6–24 h"
    "1_3d" -> "1–3 Tage"
    "4_7d" -> "4–7 Tage"
    else -> bucket
}

@Composable
fun AdaptiveStatusBanner(
    dashboardState: UiState<StationDashboardState>,
    modelVersionsState: UiState<List<ModelVersionRecord>>,
    auditLogsState: UiState<List<AuditLogRecord>>,
    modifier: Modifier = Modifier
) {
    val versions = (modelVersionsState as? UiState.Success)?.data.orEmpty()
    val logs = (auditLogsState as? UiState.Success)?.data.orEmpty()
    val activeVersion = versions.firstOrNull { it.status == "ACTIVE" }
    val shadowVersion = versions.firstOrNull { it.status == "SHADOW" }
    val lastRollbackLog = logs.firstOrNull { it.eventType.contains("ROLLBACK", ignoreCase = true) }
    val lastRollbackVersion = versions.firstOrNull { it.status == "ROLLED_BACK" }

    val liveSeries = (dashboardState as? UiState.Success)?.data?.modelSeries.orEmpty().filter { it.available }
    val firstTemps = liveSeries.mapNotNull { it.points.firstOrNull()?.tempC }
    val confidence = computeConfidencePct(computeStdDev(firstTemps), liveSeries.size)

    Surface(
        shape = RoundedCornerShape(16.dp),
        color = CyberSurfaceElevated.copy(alpha = 0.94f),
        modifier = modifier
            .fillMaxWidth()
            .border(1.dp, CyberCyan.copy(alpha = 0.35f), RoundedCornerShape(16.dp))
            .testTag("adaptive_status_banner")
    ) {
        Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically
            ) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Icon(Icons.Rounded.Shield, contentDescription = null, tint = CyberCyan, modifier = Modifier.size(16.dp))
                    Spacer(modifier = Modifier.width(6.dp))
                    Text(
                        text = "ADAPTIVES MODELL-SYSTEM",
                        style = MaterialTheme.typography.labelSmall.copy(letterSpacing = 1.2.sp, fontWeight = FontWeight.Bold),
                        color = CyberCyan
                    )
                }
                Text(
                    text = if (confidence != null) "Vertrauen $confidence%" else "Vertrauen —",
                    style = MaterialTheme.typography.labelSmall.copy(fontFamily = JetBrainsMonoFontFamily, fontWeight = FontWeight.Bold),
                    color = when {
                        confidence == null -> CyberTextMuted
                        confidence >= 75 -> CyberEmerald
                        confidence >= 50 -> CyberAmber
                        else -> CyberCrimson
                    }
                )
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                BannerPill(
                    label = "AKTIV",
                    value = activeVersion?.versionId ?: "Start (gleich)",
                    color = CyberEmerald,
                    modifier = Modifier.weight(1f)
                )
                BannerPill(
                    label = "SCHATTEN",
                    value = shadowVersion?.let { "${it.versionId} (${it.consecutiveBetterCycles}/3)" } ?: "Keiner",
                    color = if (shadowVersion != null) CyberAmber else CyberTextMuted,
                    modifier = Modifier.weight(1f)
                )
            }

            val rollbackText = when {
                lastRollbackLog != null -> "Letzter Rollback: ${lastRollbackLog.reason.ifBlank { lastRollbackLog.toVersionId }} (${CyberFormatters.formatLocalTime(lastRollbackLog.timestampEpochSec)})"
                lastRollbackVersion != null -> "Letzter Rollback: ${lastRollbackVersion.versionId} · ${lastRollbackVersion.rollbackReason.ifBlank { "Fehler > 5% in 3 Zyklen" }}"
                else -> "Letzter Rollback: Keiner protokolliert"
            }
            Text(
                text = rollbackText,
                style = MaterialTheme.typography.labelSmall,
                color = if (lastRollbackLog != null || lastRollbackVersion != null) CyberAmber else CyberTextMuted,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis
            )
        }
    }
}

@Composable
private fun BannerPill(label: String, value: String, color: Color, modifier: Modifier = Modifier) {
    Surface(
        shape = RoundedCornerShape(10.dp),
        color = CyberSurfaceHigh,
        modifier = modifier
    ) {
        Column(modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp)) {
            Text(label, style = MaterialTheme.typography.labelSmall.copy(fontSize = 10.sp), color = CyberTextMuted)
            Text(
                text = value,
                style = MaterialTheme.typography.labelMedium.copy(fontFamily = JetBrainsMonoFontFamily, fontWeight = FontWeight.SemiBold),
                color = color,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis
            )
        }
    }
}

@Composable
fun HourlyForecastView(
    dashboardState: UiState<StationDashboardState>,
    modelVersionsState: UiState<List<ModelVersionRecord>>,
    auditLogsState: UiState<List<AuditLogRecord>>,
    modifier: Modifier = Modifier
) {
    val state = dashboardState as? UiState.Success
    val series = state?.data?.modelSeries.orEmpty().filter { it.available }
    val rows = remember(series) {
        val byEpoch = sortedMapOf<Long, MutableList<Pair<ModelForecastSeries, Int>>>()
        series.forEach { s ->
            s.points.forEachIndexed { idx, p ->
                byEpoch.getOrPut(p.validEpochSec) { mutableListOf() }.add(s to idx)
            }
        }
        byEpoch.entries.take(48).map { (epoch, entries) ->
            val temps = entries.mapNotNull { (s, i) -> s.points[i].tempC }
            val winds = entries.mapNotNull { (s, i) -> s.points[i].windKmh }
            val precips = entries.mapNotNull { (s, i) -> s.points[i].precipMm }
            val probs = entries.mapNotNull { (s, i) -> s.points[i].precipProbPct }
            val tempSpread = computeStdDev(temps)
            val outliers = detectTempOutlierIndices(temps)
            HourlyAggregateRow(
                epochSec = epoch,
                tempMean = temps.takeIf { it.isNotEmpty() }?.average(),
                tempSpread = tempSpread,
                windMean = winds.takeIf { it.isNotEmpty() }?.average(),
                precipMean = precips.takeIf { it.isNotEmpty() }?.average(),
                precipProbMean = probs.takeIf { it.isNotEmpty() }?.average(),
                sourceCount = entries.size,
                outlierCount = outliers.size,
                confidencePct = computeConfidencePct(tempSpread, entries.size)
            )
        }
    }

    LazyColumn(
        modifier = modifier.fillMaxSize().testTag("hourly_forecast_view"),
        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp)
    ) {
        item {
            Column {
                Text(
                    text = "STUNDENPROGNOSEN · 48 H",
                    style = MaterialTheme.typography.labelMedium.copy(letterSpacing = 2.sp),
                    color = CyberCyan
                )
                Text(
                    text = state?.data?.target?.displayName ?: "Stundenverlauf",
                    style = MaterialTheme.typography.headlineMedium,
                    color = CyberTextPrimary
                )
                Spacer(modifier = Modifier.height(4.dp))
                Text(
                    text = "Mittelwert & Streuung über ${series.size} verfügbare Live-Modelle · Datenalter: ${CyberFormatters.formatDataAge(state?.data?.fetchedAtEpochSec)}",
                    style = MaterialTheme.typography.labelSmall,
                    color = CyberTextSecondary
                )
            }
        }
        item {
            AdaptiveStatusBanner(
                dashboardState = dashboardState,
                modelVersionsState = modelVersionsState,
                auditLogsState = auditLogsState
            )
        }
        if (rows.isEmpty()) {
            item {
                EmptyDataCard("Keine Live-Stundendaten verfügbar. Bitte im Reiter „Aktuell“ aktualisieren.")
            }
        } else {
            items(rows, key = { it.epochSec }) { row ->
                Surface(
                    shape = RoundedCornerShape(14.dp),
                    color = CyberSurfaceElevated,
                    modifier = Modifier.fillMaxWidth().border(1.dp, CyberBorder, RoundedCornerShape(14.dp))
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = 14.dp, vertical = 12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween
                    ) {
                        Column(modifier = Modifier.weight(1.1f)) {
                            Text(
                                text = CyberFormatters.formatLocalTime(row.epochSec),
                                style = MaterialTheme.typography.titleMedium.copy(fontFamily = JetBrainsMonoFontFamily, fontSize = 14.sp),
                                color = CyberTextPrimary
                            )
                            Text(
                                text = "${row.sourceCount} Quellen" + if (row.outlierCount > 0) " · ${row.outlierCount} Ausreisser" else "",
                                style = MaterialTheme.typography.labelSmall,
                                color = if (row.outlierCount > 0) CyberAmber else CyberTextMuted
                            )
                        }
                        Column(horizontalAlignment = Alignment.End, modifier = Modifier.weight(0.9f)) {
                            Text(
                                text = "${CyberFormatters.formatTemp(row.tempMean)}°C",
                                style = MaterialTheme.typography.titleMedium.copy(fontFamily = JetBrainsMonoFontFamily, fontWeight = FontWeight.Bold),
                                color = CyberCyan
                            )
                            Text(
                                text = row.tempSpread?.let { "±${"%.1f".format(Locale.GERMANY, it)}°C" } ?: "±—",
                                style = MaterialTheme.typography.labelSmall,
                                color = CyberTextSecondary
                            )
                        }
                        Column(horizontalAlignment = Alignment.End, modifier = Modifier.weight(1f)) {
                            Text(
                                text = "${CyberFormatters.formatPrecip(row.precipMean)} mm",
                                style = MaterialTheme.typography.labelMedium.copy(fontFamily = JetBrainsMonoFontFamily),
                                color = if ((row.precipMean ?: 0.0) >= 0.2) CyberCyan else CyberTextSecondary
                            )
                            Text(
                                text = "${row.precipProbMean?.roundToInt()?.toString() ?: "—"}% · ${CyberFormatters.formatWind(row.windMean)} km/h",
                                style = MaterialTheme.typography.labelSmall,
                                color = CyberTextMuted
                            )
                        }
                    }
                }
            }
        }
    }
}

private data class HourlyAggregateRow(
    val epochSec: Long,
    val tempMean: Double?,
    val tempSpread: Double?,
    val windMean: Double?,
    val precipMean: Double?,
    val precipProbMean: Double?,
    val sourceCount: Int,
    val outlierCount: Int,
    val confidencePct: Int?
)

@Composable
fun SevenDayForecastView(
    dashboardState: UiState<StationDashboardState>,
    modelVersionsState: UiState<List<ModelVersionRecord>>,
    auditLogsState: UiState<List<AuditLogRecord>>,
    modifier: Modifier = Modifier
) {
    val state = dashboardState as? UiState.Success
    val series = state?.data?.modelSeries.orEmpty().filter { it.available }
    val days = remember(series) {
        val zone = ZoneId.systemDefault()
        val byDate = sortedMapOf<String, Pair<Long, MutableList<com.example.data.model.HourlyForecastPoint>>>()
        series.forEach { s ->
            s.points.forEach { p ->
                val dateKey = Instant.ofEpochSecond(p.validEpochSec).atZone(zone).toLocalDate().toString()
                byDate.getOrPut(dateKey) { p.validEpochSec to mutableListOf() }.second.add(p)
            }
        }
        byDate.entries.take(7).mapIndexed { idx, (_, pair) ->
            val (firstEpoch, pts) = pair
            val temps = pts.mapNotNull { it.tempC }
            val winds = pts.mapNotNull { it.windKmh }
            val probs = pts.mapNotNull { it.precipProbPct }
            val perSourcePrecip = series.mapNotNull { s ->
                val dayPts = s.points.filter {
                    Instant.ofEpochSecond(it.validEpochSec).atZone(zone).toLocalDate() ==
                        Instant.ofEpochSecond(firstEpoch).atZone(zone).toLocalDate()
                }
                val sum = dayPts.mapNotNull { it.precipMm }
                if (sum.isEmpty()) null else sum.sum()
            }
            val avgTempBySource = series.mapNotNull { s ->
                val dayTemps = s.points.filter {
                    Instant.ofEpochSecond(it.validEpochSec).atZone(zone).toLocalDate() ==
                        Instant.ofEpochSecond(firstEpoch).atZone(zone).toLocalDate()
                }.mapNotNull { it.tempC }
                dayTemps.takeIf { it.isNotEmpty() }?.average()
            }
            val spread = computeStdDev(avgTempBySource)
            DayAggregateRow(
                dayIndex = idx,
                horizonBucket = if (idx < 3) "1–3 Tage" else "4–7 Tage",
                label = Instant.ofEpochSecond(firstEpoch).atZone(zone).format(dayFmt),
                minTemp = temps.minOrNull(),
                maxTemp = temps.maxOrNull(),
                precipMm = perSourcePrecip.takeIf { it.isNotEmpty() }?.average(),
                maxProbPct = probs.maxOrNull(),
                maxWindKmh = winds.maxOrNull(),
                tempSpread = spread,
                confidencePct = computeConfidencePct(spread, avgTempBySource.size),
                sourceCount = avgTempBySource.size
            )
        }
    }

    LazyColumn(
        modifier = modifier.fillMaxSize().testTag("seven_day_forecast_view"),
        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp)
    ) {
        item {
            Column {
                Text(
                    text = "7-TAGE-AUSBLICK",
                    style = MaterialTheme.typography.labelMedium.copy(letterSpacing = 2.sp),
                    color = CyberCyan
                )
                Text(
                    text = state?.data?.target?.displayName ?: "7 Tage",
                    style = MaterialTheme.typography.headlineMedium,
                    color = CyberTextPrimary
                )
                Spacer(modifier = Modifier.height(4.dp))
                Text(
                    text = "Keine perfekte Prognose behauptet — Modellstreuung nimmt mit dem Horizont (1–3 Tage vs. 4–7 Tage) zu.",
                    style = MaterialTheme.typography.labelSmall,
                    color = CyberTextSecondary
                )
            }
        }
        item {
            AdaptiveStatusBanner(
                dashboardState = dashboardState,
                modelVersionsState = modelVersionsState,
                auditLogsState = auditLogsState
            )
        }
        if (days.isEmpty()) {
            item {
                EmptyDataCard("Noch keine 7-Tage-Daten geladen. Wähle einen Ort und aktualisiere die Prognose.")
            }
        } else {
            val shortHorizon = days.filter { it.dayIndex < 3 }
            val longHorizon = days.filter { it.dayIndex >= 3 }
            if (shortHorizon.isNotEmpty()) {
                item { SectionHeaderLabel("HORIZONT 1–3 TAGE") }
                items(shortHorizon, key = { it.label }) { DaySummaryCard(it) }
            }
            if (longHorizon.isNotEmpty()) {
                item { SectionHeaderLabel("HORIZONT 4–7 TAGE") }
                items(longHorizon, key = { it.label }) { DaySummaryCard(it) }
            }
        }
    }
}

private data class DayAggregateRow(
    val dayIndex: Int,
    val horizonBucket: String,
    val label: String,
    val minTemp: Double?,
    val maxTemp: Double?,
    val precipMm: Double?,
    val maxProbPct: Double?,
    val maxWindKmh: Double?,
    val tempSpread: Double?,
    val confidencePct: Int?,
    val sourceCount: Int
)

@Composable
private fun DaySummaryCard(day: DayAggregateRow) {
    val confColor = when {
        day.confidencePct == null -> CyberTextMuted
        day.confidencePct >= 75 -> CyberEmerald
        day.confidencePct >= 50 -> CyberAmber
        else -> CyberCrimson
    }
    Surface(
        shape = RoundedCornerShape(16.dp),
        color = CyberSurfaceElevated,
        modifier = Modifier.fillMaxWidth().border(1.dp, CyberBorder, RoundedCornerShape(16.dp))
    ) {
        Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically
            ) {
                Column {
                    Text(day.label, style = MaterialTheme.typography.titleMedium, color = CyberTextPrimary)
                    Text(
                        text = "${day.horizonBucket} · ${day.sourceCount} Quellen",
                        style = MaterialTheme.typography.labelSmall,
                        color = CyberTextMuted
                    )
                }
                Text(
                    text = "${CyberFormatters.formatTemp(day.minTemp)}° / ${CyberFormatters.formatTemp(day.maxTemp)}°C",
                    style = MaterialTheme.typography.titleMedium.copy(fontFamily = JetBrainsMonoFontFamily, fontWeight = FontWeight.Bold),
                    color = CyberCyan
                )
            }
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween
            ) {
                Text(
                    text = "Regen: ${CyberFormatters.formatPrecip(day.precipMm)} mm (max ${day.maxProbPct?.roundToInt()?.toString() ?: "—"}%)",
                    style = MaterialTheme.typography.labelSmall,
                    color = CyberTextSecondary
                )
                Text(
                    text = "Wind bis ${CyberFormatters.formatWind(day.maxWindKmh)} km/h",
                    style = MaterialTheme.typography.labelSmall,
                    color = CyberTextSecondary
                )
            }
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically
            ) {
                Text(
                    text = "Streuung: ${day.tempSpread?.let { "±${"%.1f".format(Locale.GERMANY, it)}°C" } ?: "—"}",
                    style = MaterialTheme.typography.labelSmall,
                    color = CyberTextMuted
                )
                Text(
                    text = day.confidencePct?.let { "Vertrauen $it%" } ?: "Vertrauen —",
                    style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.Bold),
                    color = confColor
                )
            }
        }
    }
}

@Composable
fun SourceComparisonView(
    dashboardState: UiState<StationDashboardState>,
    aggregatedForecastState: UiState<AggregatedForecastRecord?>,
    modelVersionsState: UiState<List<ModelVersionRecord>>,
    auditLogsState: UiState<List<AuditLogRecord>>,
    modifier: Modifier = Modifier
) {
    val liveData = (dashboardState as? UiState.Success)?.data
    val series = liveData?.modelSeries.orEmpty()
    val aggregated = (aggregatedForecastState as? UiState.Success)?.data
    val activeVersion = (modelVersionsState as? UiState.Success)?.data?.firstOrNull { it.status == "ACTIVE" }
    val weightsMap = aggregated?.activeWeights?.takeIf { it.isNotEmpty() }
        ?: activeVersion?.weights.orEmpty()

    val firstTemps = series.filter { it.available }.mapNotNull { it.points.firstOrNull()?.tempC }
    val outlierIdx = detectTempOutlierIndices(firstTemps)
    val availableWithTemp = series.filter { it.available && it.points.firstOrNull()?.tempC != null }

    LazyColumn(
        modifier = modifier.fillMaxSize().testTag("source_comparison_view"),
        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)
    ) {
        item {
            Column {
                Text(
                    text = "QUELLENVERGLEICH & GEWICHTE",
                    style = MaterialTheme.typography.labelMedium.copy(letterSpacing = 2.sp),
                    color = CyberCyan
                )
                Text(
                    text = liveData?.target?.displayName ?: "Unabhängige Quellen",
                    style = MaterialTheme.typography.headlineMedium,
                    color = CyberTextPrimary
                )
            }
        }
        item {
            AdaptiveStatusBanner(
                dashboardState = dashboardState,
                modelVersionsState = modelVersionsState,
                auditLogsState = auditLogsState
            )
        }

        // Server-side Active Adapter Weights
        item {
            Surface(
                shape = RoundedCornerShape(16.dp),
                color = CyberSurfaceElevated,
                modifier = Modifier.fillMaxWidth().border(1.dp, CyberCyan.copy(alpha = 0.35f), RoundedCornerShape(16.dp))
            ) {
                Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Icon(Icons.Rounded.CompareArrows, contentDescription = null, tint = CyberCyan, modifier = Modifier.size(18.dp))
                        Spacer(modifier = Modifier.width(8.dp))
                        Text("Aktive Quellengewichte (Server)", style = MaterialTheme.typography.titleMedium, color = CyberTextPrimary)
                    }
                    if (aggregated?.degraded == true) {
                        Text(
                            text = "Eingeschränkt: Mindestens eine Quelle ausgefallen — Berechnung läuft mit übrigen Quellen weiter.",
                            style = MaterialTheme.typography.labelSmall,
                            color = CyberAmber
                        )
                    }
                    if (weightsMap.isEmpty()) {
                        Text(
                            text = "Noch keine gelernten Gewichte in Firestore (bis ≥ 30 Messungen je Quelle gilt Gleichgewichtung 5%–60%).",
                            style = MaterialTheme.typography.bodyMedium,
                            color = CyberTextSecondary
                        )
                    } else {
                        weightsMap.entries.sortedByDescending { it.value }.forEach { (sourceId, w) ->
                            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.SpaceBetween
                                ) {
                                    Text(sourceId, style = MaterialTheme.typography.labelMedium, color = CyberTextPrimary)
                                    Text(
                                        text = "${(w * 100.0).roundToInt()}%",
                                        style = MaterialTheme.typography.labelMedium.copy(fontFamily = JetBrainsMonoFontFamily, fontWeight = FontWeight.Bold),
                                        color = CyberCyan
                                    )
                                }
                                LinearProgressIndicator(
                                    progress = { w.toFloat().coerceIn(0f, 1f) },
                                    modifier = Modifier.fillMaxWidth().height(6.dp).clip(RoundedCornerShape(4.dp)),
                                    color = CyberCyan,
                                    trackColor = CyberSurfaceHigh
                                )
                            }
                        }
                    }
                    if (aggregated != null && aggregated.sourceErrors.isNotEmpty()) {
                        HorizontalDivider(color = CyberBorder)
                        aggregated.sourceErrors.take(4).forEach { err ->
                            Text("• $err", style = MaterialTheme.typography.labelSmall, color = CyberCrimson)
                        }
                    }
                }
            }
        }

        // Live Model Values + MAD Outlier Check
        item { SectionHeaderLabel("LIVE-EINZELMODELLE & AUSREISSERPRÜFUNG (MAD)") }
        if (series.isEmpty()) {
            item { EmptyDataCard("Keine Live-Modelldaten geladen.") }
        } else {
            items(series, key = { it.spec.apiId }) { s ->
                val p0 = s.points.firstOrNull()
                val idx = availableWithTemp.indexOfFirst { it.spec.apiId == s.spec.apiId }
                val isOutlier = idx >= 0 && outlierIdx.contains(idx)
                Surface(
                    shape = RoundedCornerShape(14.dp),
                    color = CyberSurfaceElevated,
                    modifier = Modifier.fillMaxWidth().border(
                        1.dp,
                        if (isOutlier) CyberAmber else CyberBorder,
                        RoundedCornerShape(14.dp)
                    )
                ) {
                    Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically
                        ) {
                            Text(
                                text = "${s.spec.displayName} (${s.spec.provider})",
                                style = MaterialTheme.typography.titleMedium,
                                color = if (s.available) CyberTextPrimary else CyberTextMuted
                            )
                            Text(
                                text = when {
                                    !s.available -> "AUSFALL"
                                    isOutlier -> "AUSREISSER"
                                    else -> "OK"
                                },
                                style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.Bold),
                                color = when {
                                    !s.available -> CyberCrimson
                                    isOutlier -> CyberAmber
                                    else -> CyberEmerald
                                }
                            )
                        }
                        if (s.available && p0 != null) {
                            Text(
                                text = "Temp: ${CyberFormatters.formatTemp(p0.tempC)}°C · Wind: ${CyberFormatters.formatWind(p0.windKmh)} km/h · Regen: ${CyberFormatters.formatPrecip(p0.precipMm)} mm (${p0.precipProbPct?.roundToInt()?.toString() ?: "—"}%)",
                                style = MaterialTheme.typography.labelMedium.copy(fontFamily = JetBrainsMonoFontFamily),
                                color = CyberCyan
                            )
                        } else {
                            Text(
                                text = s.note ?: "Keine Daten für diese Position — andere Quellen aktiv.",
                                style = MaterialTheme.typography.labelSmall,
                                color = CyberTextMuted
                            )
                        }
                    }
                }
            }
        }

        // Verified API ToS & Attribution
        item { SectionHeaderLabel("QUELLENANGABEN & LIZENZEN (TOS)") }
        items(SOURCE_ATTRIBUTION_LIST, key = { it.first }) { (id, name, tos) ->
            Surface(
                shape = RoundedCornerShape(12.dp),
                color = CyberSurface,
                modifier = Modifier.fillMaxWidth().border(1.dp, CyberBorder, RoundedCornerShape(12.dp))
            ) {
                Column(modifier = Modifier.padding(12.dp)) {
                    Text(name, style = MaterialTheme.typography.titleSmall, color = CyberTextPrimary)
                    Text("$id · $tos", style = MaterialTheme.typography.labelSmall, color = CyberTextSecondary)
                }
            }
        }
    }
}

@Composable
fun AdaptiveAccuracyCard(
    errorsState: UiState<List<ErrorRecord>>,
    modelVersionsState: UiState<List<ModelVersionRecord>>,
    modifier: Modifier = Modifier
) {
    var selectedHorizon by remember { mutableStateOf("ALL") }
    val allErrors = (errorsState as? UiState.Success)?.data.orEmpty()
    val filteredErrors = if (selectedHorizon == "ALL") allErrors else allErrors.filter { it.horizonBucket == selectedHorizon }
    val versions = (modelVersionsState as? UiState.Success)?.data.orEmpty()
    val activeVersion = versions.firstOrNull { it.status == "ACTIVE" }
    val shadowVersion = versions.firstOrNull { it.status == "SHADOW" }

    val grouped = remember(filteredErrors) {
        filteredErrors.groupBy { it.sourceId to it.horizonBucket }
            .entries
            .sortedWith(compareBy({ it.key.first }, { it.key.second }))
    }

    Surface(
        shape = RoundedCornerShape(18.dp),
        color = CyberSurfaceElevated,
        modifier = modifier
            .fillMaxWidth()
            .border(1.dp, CyberCyan.copy(alpha = 0.4f), RoundedCornerShape(18.dp))
            .testTag("adaptive_accuracy_card")
    ) {
        Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Icon(Icons.Rounded.AutoGraph, contentDescription = null, tint = CyberCyan, modifier = Modifier.size(18.dp))
                Spacer(modifier = Modifier.width(8.dp))
                Text("Adaptive Fehleranalyse (4 Horizonte)", style = MaterialTheme.typography.titleMedium, color = CyberTextPrimary)
            }

            // Active vs Shadow 3-cycle progress
            Surface(
                shape = RoundedCornerShape(12.dp),
                color = CyberSurfaceHigh,
                modifier = Modifier.fillMaxWidth()
            ) {
                Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween
                    ) {
                        Text(
                            text = "Aktive Version: ${activeVersion?.versionId ?: "Start (Gleichgew.)"}",
                            style = MaterialTheme.typography.labelMedium.copy(fontFamily = JetBrainsMonoFontFamily),
                            color = CyberEmerald
                        )
                        Text(
                            text = activeVersion?.lastCycleError?.let { "Err ${"%.2f".format(Locale.GERMANY, it)}" } ?: "—",
                            style = MaterialTheme.typography.labelSmall,
                            color = CyberTextSecondary
                        )
                    }
                    if (shadowVersion != null) {
                        Text(
                            text = "Schattenbetrieb: ${shadowVersion.versionId} · ${shadowVersion.consecutiveBetterCycles}/3 bessere Zyklen zur Freigabe",
                            style = MaterialTheme.typography.labelSmall,
                            color = CyberAmber
                        )
                        LinearProgressIndicator(
                            progress = { (shadowVersion.consecutiveBetterCycles.toFloat() / 3f).coerceIn(0f, 1f) },
                            modifier = Modifier.fillMaxWidth().height(6.dp).clip(RoundedCornerShape(4.dp)),
                            color = CyberAmber,
                            trackColor = CyberSurface
                        )
                    } else {
                        Text(
                            text = "Kein aktiver Schatten-Kandidat. Freigabe erst nach 3 besseren Prüfzyklen; Rollback bei > 5% Verschlechterung in 3 Zyklen.",
                            style = MaterialTheme.typography.labelSmall,
                            color = CyberTextMuted
                        )
                    }
                }
            }

            LazyRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                items(HORIZON_FILTERS) { (key, label) ->
                    FilterChip(
                        selected = selectedHorizon == key,
                        onClick = { selectedHorizon = key },
                        label = { Text(label, style = MaterialTheme.typography.labelMedium) },
                        colors = FilterChipDefaults.filterChipColors(
                            containerColor = CyberSurface,
                            selectedContainerColor = CyberCyan.copy(alpha = 0.2f),
                            selectedLabelColor = CyberCyan,
                            labelColor = CyberTextSecondary
                        ),
                        modifier = Modifier.testTag("horizon_filter_$key")
                    )
                }
            }

            if (grouped.isEmpty()) {
                Text(
                    text = "Noch keine gepaarten METAR-Fehlerdaten in errors_server für diesen Horizont. Sobald Cloud Functions echte Stationen auswerten, erscheinen MAE, Bias, Brier-Score & Wind-Winkelfehler hier.",
                    style = MaterialTheme.typography.bodyMedium,
                    color = CyberTextMuted
                )
            } else {
                grouped.take(12).forEach { (key, records) ->
                    val mae = records.mapNotNull { it.absError }.takeIf { it.isNotEmpty() }?.average()
                    val bias = records.mapNotNull { it.signedError }.takeIf { it.isNotEmpty() }?.average()
                    val brier = records.mapNotNull { it.brierTerm }.takeIf { it.isNotEmpty() }?.average()
                    val windAngle = records.mapNotNull { it.windAngleErrorDeg }.takeIf { it.isNotEmpty() }?.average()
                    Surface(
                        shape = RoundedCornerShape(12.dp),
                        color = CyberSurface,
                        modifier = Modifier.fillMaxWidth().border(1.dp, CyberBorder, RoundedCornerShape(12.dp))
                    ) {
                        Column(modifier = Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.SpaceBetween
                            ) {
                                Text(
                                    text = "${key.first} · ${formatHorizonLabel(key.second)}",
                                    style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.Bold),
                                    color = CyberTextPrimary
                                )
                                Text(
                                    text = "n=${records.size}",
                                    style = MaterialTheme.typography.labelSmall,
                                    color = CyberTextMuted
                                )
                            }
                            Text(
                                text = "MAE ${CyberFormatters.formatTemp(mae)} · Bias ${CyberFormatters.formatSigned(bias)} · Brier ${CyberFormatters.formatScore(brier)} · Wind° ${windAngle?.roundToInt()?.toString() ?: "—"}°",
                                style = MaterialTheme.typography.labelSmall.copy(fontFamily = JetBrainsMonoFontFamily),
                                color = CyberCyan
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
fun AdaptiveSystemHealthCard(
    adapterHealthState: UiState<List<AdapterHealthRecord>>,
    modelVersionsState: UiState<List<ModelVersionRecord>>,
    auditLogsState: UiState<List<AuditLogRecord>>,
    jobRunsState: UiState<List<JobRunRecord>> = UiState.Success(emptyList()),
    rejectedConfigsState: UiState<List<RejectedConfigRecord>> = UiState.Success(emptyList()),
    locationLearningStatesState: UiState<List<LocationLearningStateRecord>> = UiState.Success(emptyList()),
    sparkUsageState: UiState<SparkUsageRecord?> = UiState.Success(null),
    modifier: Modifier = Modifier
) {
    val adapters = (adapterHealthState as? UiState.Success)?.data.orEmpty()
    val versions = (modelVersionsState as? UiState.Success)?.data.orEmpty()
    val logs = (auditLogsState as? UiState.Success)?.data.orEmpty()
    val jobRuns = (jobRunsState as? UiState.Success)?.data.orEmpty()
    val rejectedConfigs = (rejectedConfigsState as? UiState.Success)?.data.orEmpty()
    val locStates = (locationLearningStatesState as? UiState.Success)?.data.orEmpty()
    val sparkUsage = (sparkUsageState as? UiState.Success)?.data
    val latestByJob = remember(jobRuns) {
        jobRuns.groupBy { it.jobId }.mapValues { (_, list) -> list.maxByOrNull { it.finishedAtEpochSec } }
    }

    Surface(
        shape = RoundedCornerShape(18.dp),
        color = CyberSurfaceElevated,
        modifier = modifier
            .fillMaxWidth()
            .border(1.dp, CyberCyan.copy(alpha = 0.4f), RoundedCornerShape(18.dp))
            .testTag("adaptive_system_health_card")
    ) {
        Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Icon(Icons.Rounded.Verified, contentDescription = null, tint = CyberCyan, modifier = Modifier.size(18.dp))
                Spacer(modifier = Modifier.width(8.dp))
                Text("Adapter-Status, Versionen & Audit-Logs", style = MaterialTheme.typography.titleMedium, color = CyberTextPrimary)
            }

            // Spark Free Tier Usage & GitHub Actions Proof
            SectionHeaderLabel("SPARK-VERBRAUCH & GITHUB ACTIONS")
            if (sparkUsage == null) {
                Text(
                    text = "Noch keine Daten in spark_usage_server/latest — privates GitHub-Repo mit Cron-Workflows einrichten.",
                    style = MaterialTheme.typography.labelSmall,
                    color = CyberTextMuted
                )
            } else {
                val quotaColor = if (sparkUsage.writesPct >= 70.0 || sparkUsage.readsPct >= 70.0) CyberCrimson
                else if (sparkUsage.writesPct >= 40.0 || sparkUsage.readsPct >= 40.0) CyberAmber
                else CyberEmerald
                Text(
                    text = "• Letzter Lauf: ${sparkUsage.lastRunJobId.ifBlank { "—" }} (${sparkUsage.lastRunStatus}) · ${CyberFormatters.formatLocalTime(sparkUsage.lastRunEpochSec)} · Orte: ${sparkUsage.trackedLocationsCount}/5 · Nachholung: ${sparkUsage.missedHoursCaughtUp}h",
                    style = MaterialTheme.typography.labelSmall.copy(fontFamily = JetBrainsMonoFontFamily),
                    color = if (sparkUsage.lastRunStatus == "OK") CyberEmerald else if (sparkUsage.lastRunStatus == "PARTIAL") CyberAmber else CyberCrimson
                )
                Text(
                    text = "• Tagesverbrauch (${sparkUsage.dateUtc}): Reads ${sparkUsage.readsToday} (${sparkUsage.readsPct}%) · Writes ${sparkUsage.writesToday} (${sparkUsage.writesPct}%) · Deletes ${sparkUsage.deletesToday} (${sparkUsage.deletesPct}%)",
                    style = MaterialTheme.typography.labelSmall.copy(fontFamily = JetBrainsMonoFontFamily),
                    color = quotaColor
                )
                Text(
                    text = "• Läufe heute: ${sparkUsage.runsToday} · Fehlschläge heute: ${sparkUsage.failuresToday} · Fehlerfolge: ${sparkUsage.consecutiveFailures}" +
                        if (sparkUsage.lastError.isNotBlank()) " · ${sparkUsage.lastError}" else "",
                    style = MaterialTheme.typography.labelSmall,
                    color = if (sparkUsage.consecutiveFailures > 0 || sparkUsage.failuresToday > 0) CyberCrimson else CyberTextSecondary,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis
                )
            }

            // Job Runs & Comparisons Proof (per scheduled job)
            SectionHeaderLabel("LETZTE JOB-LÄUFE & VERGLEICHE")
            if (latestByJob.isEmpty()) {
                Text(
                    text = "Noch keine Läufe in job_runs_server — GitHub Actions Cron wurde noch nicht ausgeführt.",
                    style = MaterialTheme.typography.labelSmall,
                    color = CyberTextMuted
                )
            } else {
                latestByJob.values.filterNotNull().sortedBy { it.jobId }.forEach { run ->
                    Text(
                        text = "• ${run.jobId}: ${run.status} · ${CyberFormatters.formatLocalTime(run.finishedAtEpochSec)} · Vergleiche: ${run.comparisonsCount} · Fehler: ${run.errorsSaved} · Aktiv: ${run.activeVersionId.ifBlank { "—" }}",
                        style = MaterialTheme.typography.labelSmall.copy(fontFamily = JetBrainsMonoFontFamily),
                        color = if (run.status == "OK") CyberEmerald else if (run.status == "PARTIAL") CyberAmber else CyberCrimson
                    )
                }
            }

            if (locStates.isNotEmpty()) {
                SectionHeaderLabel("STANDORT-LERNSTATUS & AKTIVE GEWICHTE")
                locStates.take(4).forEach { ls ->
                    val wSummary = ls.activeWeights.entries.sortedByDescending { it.value }
                        .joinToString(", ") { "${it.key}=${(it.value * 100.0).roundToInt()}%" }
                    Text(
                        text = "• ${ls.locationId}: v=${ls.activeVersionId} · Gewichte: ${wSummary.ifBlank { "—" }} · Fehlerbasis: ${ls.totalErrorsAnalyzed} · Verworfen: ${ls.rejectedCount}",
                        style = MaterialTheme.typography.labelSmall,
                        color = CyberTextSecondary
                    )
                    if (ls.lastDiagnosisSummary.isNotBlank()) {
                        Text(
                            text = "  Diagnose: ${ls.lastDiagnosisSummary}",
                            style = MaterialTheme.typography.labelSmall,
                            color = CyberAmber
                        )
                    }
                }
            }

            if (rejectedConfigs.isNotEmpty()) {
                SectionHeaderLabel("VERWORFENE KONFIGURATIONEN (GESPERRT)")
                rejectedConfigs.take(5).forEach { rc ->
                    Text(
                        text = "• ${rc.locationId} / ${rc.versionId.ifBlank { rc.fingerprint.take(8) }}: ${rc.reason}",
                        style = MaterialTheme.typography.labelSmall,
                        color = CyberCrimson,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis
                    )
                }
            }

            // Adapter Health
            SectionHeaderLabel("DATENADAPTER & CIRCUIT BREAKER")
            if (adapters.isEmpty()) {
                Text(
                    text = "Noch keine Einträge in adapter_health_server — werden durch multiSourceIngestHourly aktualisiert.",
                    style = MaterialTheme.typography.labelSmall,
                    color = CyberTextMuted
                )
            } else {
                adapters.forEach { a ->
                    val statusColor = when (a.status) {
                        "OK" -> CyberEmerald
                        "DEGRADED" -> CyberAmber
                        else -> CyberCrimson
                    }
                    Surface(
                        shape = RoundedCornerShape(10.dp),
                        color = CyberSurface,
                        modifier = Modifier.fillMaxWidth().border(1.dp, statusColor.copy(alpha = 0.35f), RoundedCornerShape(10.dp))
                    ) {
                        Column(modifier = Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.SpaceBetween
                            ) {
                                Text(a.sourceId.ifBlank { a.id }, style = MaterialTheme.typography.labelMedium, color = CyberTextPrimary)
                                Text(a.status, style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.Bold), color = statusColor)
                            }
                            Text(
                                text = "Anfragen: ${a.requestsSent} · Cache: ${a.cacheHits} · 429-Limits: ${a.rateLimitHits} · Fehlerfolge: ${a.consecutiveFailures}",
                                style = MaterialTheme.typography.labelSmall.copy(fontFamily = JetBrainsMonoFontFamily),
                                color = CyberTextSecondary
                            )
                            if (a.lastError.isNotBlank()) {
                                Text(
                                    text = "Letzter Fehler: ${a.lastError}",
                                    style = MaterialTheme.typography.labelSmall,
                                    color = CyberCrimson,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis
                                )
                            }
                        }
                    }
                }
            }

            // Model Versions
            SectionHeaderLabel("LERNVERSIONEN (SCHATTEN & ROLLBACK)")
            if (versions.isEmpty()) {
                Text(
                    text = "Noch keine Lernversionen in model_versions_server.",
                    style = MaterialTheme.typography.labelSmall,
                    color = CyberTextMuted
                )
            } else {
                versions.take(6).forEach { v ->
                    val vColor = when (v.status) {
                        "ACTIVE" -> CyberEmerald
                        "SHADOW" -> CyberAmber
                        "ROLLED_BACK", "REJECTED" -> CyberCrimson
                        else -> CyberTextSecondary
                    }
                    Surface(
                        shape = RoundedCornerShape(10.dp),
                        color = CyberSurface,
                        modifier = Modifier.fillMaxWidth().border(1.dp, CyberBorder, RoundedCornerShape(10.dp))
                    ) {
                        Column(modifier = Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.SpaceBetween
                            ) {
                                Text(
                                    text = v.versionId.ifBlank { v.id },
                                    style = MaterialTheme.typography.labelMedium.copy(fontFamily = JetBrainsMonoFontFamily),
                                    color = CyberTextPrimary
                                )
                                Text(v.status, style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.Bold), color = vColor)
                            }
                            Text(
                                text = "Besser: ${v.consecutiveBetterCycles}/3 · Rollback-Zyklen: ${v.consecutiveRollbackCycles}/3 · Fehler: ${v.lastCycleError?.let { "%.2f".format(Locale.GERMANY, it) } ?: "—"}",
                                style = MaterialTheme.typography.labelSmall,
                                color = CyberTextSecondary
                            )
                            if (v.rollbackReason.isNotBlank()) {
                                Text(
                                    text = "Rollback-Grund: ${v.rollbackReason}",
                                    style = MaterialTheme.typography.labelSmall,
                                    color = CyberAmber
                                )
                            }
                        }
                    }
                }
            }

            // Audit Logs
            SectionHeaderLabel("UNVERÄNDERLICHES ÄNDERUNGSPROTOKOLL")
            if (logs.isEmpty()) {
                Text(
                    text = "Noch keine Freigabe- oder Rollback-Ereignisse in logs_server.",
                    style = MaterialTheme.typography.labelSmall,
                    color = CyberTextMuted
                )
            } else {
                logs.take(8).forEach { log ->
                    val isRollback = log.eventType.contains("ROLLBACK", ignoreCase = true)
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(vertical = 2.dp),
                        verticalAlignment = Alignment.Top
                    ) {
                        Icon(
                            imageVector = if (isRollback) Icons.Rounded.Warning else Icons.Rounded.History,
                            contentDescription = null,
                            tint = if (isRollback) CyberCrimson else CyberCyan,
                            modifier = Modifier.size(16.dp).padding(top = 2.dp)
                        )
                        Spacer(modifier = Modifier.width(8.dp))
                        Column(modifier = Modifier.weight(1f)) {
                            Text(
                                text = "${log.eventType} · ${CyberFormatters.formatLocalTime(log.timestampEpochSec)}",
                                style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.Bold),
                                color = if (isRollback) CyberCrimson else CyberTextPrimary
                            )
                            Text(
                                text = log.reason,
                                style = MaterialTheme.typography.labelSmall,
                                color = CyberTextSecondary
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun SectionHeaderLabel(text: String) {
    Text(
        text = text,
        style = MaterialTheme.typography.labelSmall.copy(letterSpacing = 1.4.sp, fontWeight = FontWeight.Bold),
        color = CyberTextSecondary,
        modifier = Modifier.padding(top = 4.dp)
    )
}

@Composable
private fun EmptyDataCard(message: String) {
    Surface(
        shape = RoundedCornerShape(16.dp),
        color = CyberSurfaceElevated,
        modifier = Modifier.fillMaxWidth().border(1.dp, CyberBorder, RoundedCornerShape(16.dp))
    ) {
        Row(
            modifier = Modifier.padding(16.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Icon(Icons.Rounded.ErrorOutline, contentDescription = null, tint = CyberAmber, modifier = Modifier.size(20.dp))
            Spacer(modifier = Modifier.width(10.dp))
            Text(message, style = MaterialTheme.typography.bodyMedium, color = CyberTextSecondary)
        }
    }
}
