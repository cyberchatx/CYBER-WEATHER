package com.example.ui.screens

import android.content.Intent
import android.net.Uri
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
import androidx.compose.material.icons.rounded.Cancel
import androidx.compose.material.icons.rounded.CheckCircle
import androidx.compose.material.icons.rounded.Edit
import androidx.compose.material.icons.rounded.OpenInNew
import androidx.compose.material.icons.rounded.Verified
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CheckboxDefaults
import androidx.compose.material3.FilterChip
import androidx.compose.material3.FilterChipDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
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
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.example.data.model.ErrorRecord
import com.example.data.model.ModelVersionRecord
import com.example.data.model.ModelWeightSnapshot
import com.example.data.model.Region
import com.example.data.model.SloganEvaluation
import com.example.data.model.VerificationConfig
import com.example.data.model.WeatherMetric
import com.example.ui.components.CyberFormatters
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
fun AccuracyScreen(
    sloganEvaluation: SloganEvaluation,
    modelWeightsState: UiState<List<ModelWeightSnapshot>>,
    verificationConfigState: UiState<VerificationConfig?>,
    selectedRegionFilter: Region?,
    onSelectRegionFilter: (Region?) -> Unit,
    onSaveConfig: (VerificationConfig, (Result<Unit>) -> Unit) -> Unit,
    errorsState: UiState<List<ErrorRecord>> = UiState.Success(emptyList()),
    modelVersionsState: UiState<List<ModelVersionRecord>> = UiState.Success(emptyList()),
    modifier: Modifier = Modifier
) {
    val context = LocalContext.current
    var showAuditDialog by remember { mutableStateOf(false) }
    var saveFeedback by remember { mutableStateOf<String?>(null) }

    val weights = (modelWeightsState as? UiState.Success)?.data.orEmpty()
    val filteredWeights = if (selectedRegionFilter == null) weights else weights.filter { it.region == selectedRegionFilter.name }
    val currentConfig = (verificationConfigState as? UiState.Success)?.data

    LazyColumn(
        modifier = modifier.fillMaxSize(),
        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp)
    ) {
        item {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = "ÖFFENTLICHE PRÜFSEITE",
                        style = MaterialTheme.typography.labelMedium.copy(letterSpacing = 2.sp),
                        color = CyberCyan
                    )
                    Text(
                        text = "Unsere Trefferquote",
                        style = MaterialTheme.typography.headlineLarge,
                        color = CyberTextPrimary
                    )
                }
                IconButton(
                    onClick = { showAuditDialog = true },
                    modifier = Modifier.testTag("edit_audit_config_button")
                ) {
                    Icon(Icons.Rounded.Edit, contentDescription = "Prüfprotokoll bearbeiten", tint = CyberCyan)
                }
            }
        }

        // Dynamic Slogan Gate Hero Banner (ONLY shows world-best slogan if ALL 4 conditions pass!)
        item {
            val isVerified = sloganEvaluation.canShowWorldBestSlogan
            val accent = if (isVerified) CyberEmerald else CyberAmber
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(22.dp))
                    .background(
                        Brush.linearGradient(
                            listOf(accent.copy(alpha = 0.22f), CyberSurfaceElevated)
                        )
                    )
                    .border(1.5.dp, accent.copy(alpha = 0.7f), RoundedCornerShape(22.dp))
                    .padding(18.dp)
                    .testTag("slogan_banner")
            ) {
                Column {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Icon(
                            imageVector = if (isVerified) Icons.Rounded.Verified else Icons.Rounded.CheckCircle,
                            contentDescription = null,
                            tint = accent,
                            modifier = Modifier.size(22.dp)
                        )
                        Spacer(modifier = Modifier.width(8.dp))
                        Text(
                            text = if (isVerified) "STATUS: VERIFIZIERT (4/4)" else "STATUS: IN MESSUNG",
                            style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.Bold),
                            color = accent
                        )
                    }
                    Spacer(modifier = Modifier.height(8.dp))
                    Text(
                        text = sloganEvaluation.headlineText,
                        style = MaterialTheme.typography.headlineLarge.copy(fontSize = 24.sp),
                        color = CyberTextPrimary,
                        modifier = Modifier.testTag("slogan_headline_text")
                    )
                    Spacer(modifier = Modifier.height(6.dp))
                    Text(
                        text = "Datenzeitraum: ${"%.1f".format(sloganEvaluation.dataSpanDays)} / 365 Tage · " +
                            "Kontinente: ${sloganEvaluation.coveredContinents.size} / 6",
                        style = MaterialTheme.typography.labelMedium,
                        color = CyberTextSecondary
                    )
                    if (isVerified && sloganEvaluation.auditReportUrl.isNotBlank()) {
                        Spacer(modifier = Modifier.height(10.dp))
                        TextButton(
                            onClick = {
                                val intent = Intent(Intent.ACTION_VIEW, Uri.parse(sloganEvaluation.auditReportUrl))
                                context.startActivity(intent)
                            }
                        ) {
                            Icon(Icons.Rounded.OpenInNew, contentDescription = null, tint = CyberEmerald, modifier = Modifier.size(16.dp))
                            Spacer(modifier = Modifier.width(6.dp))
                            Text("Unabhängigen Prüfbericht öffnen", color = CyberEmerald)
                        }
                    }
                }
            }
        }

        // 4 Mandatory Slogan Gate Conditions
        item {
            Text(
                text = "BEDINGUNGEN FÜR DEN TOP-SLOGAN",
                style = MaterialTheme.typography.labelMedium,
                color = CyberTextSecondary
            )
        }
        item {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                GateConditionRow(
                    passed = sloganEvaluation.hasTwelveMonthsData,
                    title = "12 Monate verifizierte Daten",
                    detail = "${"%.1f".format(sloganEvaluation.dataSpanDays)} von 365 Tagen im unveränderlichen Archiv"
                )
                GateConditionRow(
                    passed = sloganEvaluation.allContinentsCovered,
                    title = "Alle 6 Kontinente abgedeckt",
                    detail = if (sloganEvaluation.allContinentsCovered)
                        "Alle 6 bewohnten Kontinente ≥100 METAR-Proben."
                    else "Fehlend: ${sloganEvaluation.missingContinents.joinToString(", ") { it.labelDe }}"
                )
                GateConditionRow(
                    passed = sloganEvaluation.statisticallyAheadOfLeaders,
                    title = "Statistisch klar vor führenden Anbietern",
                    detail = sloganEvaluation.statsReason
                )
                GateConditionRow(
                    passed = sloganEvaluation.independentlyConfirmed,
                    title = "Unabhängig bestätigt (mit HTTPS-Bericht)",
                    detail = sloganEvaluation.auditSummary
                )
            }
        }

        saveFeedback?.let { msg ->
            item {
                Surface(
                    color = CyberSurfaceElevated,
                    shape = RoundedCornerShape(10.dp),
                    modifier = Modifier.fillMaxWidth().border(1.dp, CyberCyan.copy(alpha = 0.4f), RoundedCornerShape(10.dp))
                ) {
                    Text(msg, style = MaterialTheme.typography.bodyMedium, color = CyberCyan, modifier = Modifier.padding(10.dp))
                }
            }
        }

        // Adaptive Multi-Source Error Analysis (4 horizons + Shadow 3-cycle progress)
        item {
            AdaptiveAccuracyCard(
                errorsState = errorsState,
                modelVersionsState = modelVersionsState
            )
        }

        // Region Filter Chips
        item {
            Text(
                text = "FEHLERMETRIKEN JE REGION & VORLAUFZEIT",
                style = MaterialTheme.typography.labelMedium,
                color = CyberTextSecondary
            )
            Spacer(modifier = Modifier.height(6.dp))
            LazyRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                item {
                    FilterChip(
                        selected = selectedRegionFilter == null,
                        onClick = { onSelectRegionFilter(null) },
                        label = { Text("Alle", style = MaterialTheme.typography.labelMedium) },
                        colors = FilterChipDefaults.filterChipColors(
                            containerColor = CyberSurface,
                            selectedContainerColor = CyberCyan.copy(alpha = 0.18f),
                            selectedLabelColor = CyberCyan,
                            labelColor = CyberTextSecondary
                        )
                    )
                }
                items(Region.entries) { r ->
                    FilterChip(
                        selected = selectedRegionFilter == r,
                        onClick = { onSelectRegionFilter(r) },
                        label = { Text(r.labelDe, style = MaterialTheme.typography.labelMedium) },
                        colors = FilterChipDefaults.filterChipColors(
                            containerColor = CyberSurface,
                            selectedContainerColor = CyberCyan.copy(alpha = 0.18f),
                            selectedLabelColor = CyberCyan,
                            labelColor = CyberTextSecondary
                        )
                    )
                }
            }
        }

        if (filteredWeights.isEmpty()) {
            item {
                Surface(
                    shape = RoundedCornerShape(16.dp),
                    color = CyberSurfaceElevated,
                    modifier = Modifier.fillMaxWidth().border(1.dp, CyberBorder, RoundedCornerShape(16.dp))
                ) {
                    Text(
                        text = "Noch keine berechneten Modell-Scores für diese Auswahl. Aktualisiere zuerst eine Station im Tab „Wetter“.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = CyberTextMuted,
                        modifier = Modifier.padding(16.dp)
                    )
                }
            }
        } else {
            // Group by Region + Lead Bucket
            val grouped = filteredWeights.groupBy { it.region to it.leadBucketHours }
                .toSortedMap(compareBy({ it.first }, { it.second }))

            grouped.forEach { (key, rows) ->
                item(key = "${key.first}_${key.second}") {
                    val region = Region.fromRaw(key.first)
                    val lead = key.second
                    val tempRows = rows.filter { it.metric == WeatherMetric.TEMPERATURE.name }
                    val windRows = rows.filter { it.metric == WeatherMetric.WIND.name }
                    val rainRows = rows.filter { it.metric == WeatherMetric.RAIN.name }
                    val mixActiveTemp = tempRows.any { it.mixBeatsBestSingle }
                    val bestSingleMae = tempRows.mapNotNull { it.outOfSampleBestSingleMae }.minOrNull()
                    val mixMae = tempRows.mapNotNull { it.outOfSampleMixMae }.minOrNull()

                    Surface(
                        shape = RoundedCornerShape(16.dp),
                        color = CyberSurfaceElevated.copy(alpha = 0.9f),
                        modifier = Modifier.fillMaxWidth().border(1.dp, CyberBorder, RoundedCornerShape(16.dp))
                    ) {
                        Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.SpaceBetween,
                                verticalAlignment = Alignment.CenterVertically
                            ) {
                                Text(
                                    text = "${region.labelDe} · +${lead}h",
                                    style = MaterialTheme.typography.titleMedium,
                                    color = CyberTextPrimary
                                )
                                Text(
                                    text = if (mixActiveTemp) "MIX AKTIV" else "BESTES EINZELMODELL",
                                    style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.Bold),
                                    color = if (mixActiveTemp) CyberEmerald else CyberAmber
                                )
                            }

                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.spacedBy(8.dp)
                            ) {
                                ScoreMiniTile(
                                    label = "TEMP MAE",
                                    value = "${CyberFormatters.formatTemp(tempRows.mapNotNull { it.mae }.averageOrNull())}°C",
                                    sub = "RMSE ${CyberFormatters.formatTemp(tempRows.mapNotNull { it.rmse }.averageOrNull())}",
                                    accent = CyberCyan,
                                    modifier = Modifier.weight(1f)
                                )
                                ScoreMiniTile(
                                    label = "WIND MAE",
                                    value = "${CyberFormatters.formatTemp(windRows.mapNotNull { it.mae }.averageOrNull())}",
                                    sub = "km/h",
                                    accent = CyberEmerald,
                                    modifier = Modifier.weight(1f)
                                )
                                ScoreMiniTile(
                                    label = "BRIER REGEN",
                                    value = CyberFormatters.formatScore(rainRows.mapNotNull { it.brierScore }.averageOrNull()),
                                    sub = "FAR ${CyberFormatters.formatPct(rainRows.mapNotNull { it.falseAlarmRate }.averageOrNull())}",
                                    accent = CyberAmber,
                                    modifier = Modifier.weight(1f)
                                )
                            }

                            if (bestSingleMae != null && mixMae != null) {
                                Text(
                                    text = "Ungesehene Daten (Temp MAE): Bestes Einzelmodell ${CyberFormatters.formatTemp(bestSingleMae)}°C vs. Mix ${CyberFormatters.formatTemp(mixMae)}°C",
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

    if (showAuditDialog) {
        AuditConfigDialog(
            initial = currentConfig,
            onDismiss = { showAuditDialog = false },
            onSave = { updated ->
                onSaveConfig(updated) { res ->
                    saveFeedback = if (res.isSuccess) {
                        "Prüfkonfiguration gespeichert — Slogan-Gate neu berechnet."
                    } else {
                        "Fehler beim Speichern: ${res.exceptionOrNull()?.message}"
                    }
                    showAuditDialog = false
                }
            }
        )
    }
}

private fun List<Double>.averageOrNull(): Double? = if (isEmpty()) null else average()

@Composable
private fun GateConditionRow(passed: Boolean, title: String, detail: String) {
    val color = if (passed) CyberEmerald else CyberCrimson
    Surface(
        shape = RoundedCornerShape(12.dp),
        color = CyberSurface,
        modifier = Modifier.fillMaxWidth().border(1.dp, color.copy(alpha = 0.35f), RoundedCornerShape(12.dp))
    ) {
        Row(
            modifier = Modifier.padding(12.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Icon(
                imageVector = if (passed) Icons.Rounded.CheckCircle else Icons.Rounded.Cancel,
                contentDescription = null,
                tint = color,
                modifier = Modifier.size(20.dp)
            )
            Spacer(modifier = Modifier.width(10.dp))
            Column {
                Text(text = title, style = MaterialTheme.typography.titleMedium, color = CyberTextPrimary)
                Text(text = detail, style = MaterialTheme.typography.bodyMedium, color = CyberTextSecondary)
            }
        }
    }
}

@Composable
private fun ScoreMiniTile(
    label: String,
    value: String,
    sub: String,
    accent: Color,
    modifier: Modifier = Modifier
) {
    Surface(
        shape = RoundedCornerShape(10.dp),
        color = CyberSurfaceHigh,
        modifier = modifier
    ) {
        Column(modifier = Modifier.padding(10.dp)) {
            Text(text = label, style = MaterialTheme.typography.labelSmall, color = CyberTextMuted)
            Spacer(modifier = Modifier.height(4.dp))
            Text(
                text = value,
                style = MaterialTheme.typography.titleMedium.copy(fontFamily = JetBrainsMonoFontFamily),
                color = accent
            )
            Text(text = sub, style = MaterialTheme.typography.labelSmall, color = CyberTextSecondary)
        }
    }
}

@Composable
private fun AuditConfigDialog(
    initial: VerificationConfig?,
    onDismiss: () -> Unit,
    onSave: (VerificationConfig) -> Unit
) {
    var confirmed by remember { mutableStateOf(initial?.independentAuditConfirmed ?: false) }
    var reportUrl by remember { mutableStateOf(initial?.auditReportUrl.orEmpty()) }
    var auditor by remember { mutableStateOf(initial?.auditorName.orEmpty()) }
    var dateIso by remember { mutableStateOf(initial?.auditConfirmedDateIso.orEmpty()) }
    var leaderName by remember { mutableStateOf(initial?.leadingProviderName.orEmpty()) }
    var leaderMaeStr by remember { mutableStateOf(if ((initial?.leadingProviderMaeTemp ?: 0.0) > 0.0) initial!!.leadingProviderMaeTemp.toString() else "") }
    var externalUrl by remember { mutableStateOf(initial?.externalCollectorUrl.orEmpty()) }

    AlertDialog(
        onDismissRequest = onDismiss,
        containerColor = CyberSurfaceElevated,
        title = {
            Text("Audit & Vergleichswerte", style = MaterialTheme.typography.headlineMedium, color = CyberTextPrimary)
        },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(
                    text = "Schaltet den Top-Slogan niemals allein frei — alle 4 Kriterien werden mathematisch geprüft.",
                    style = MaterialTheme.typography.bodyMedium,
                    color = CyberTextSecondary
                )
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Checkbox(
                        checked = confirmed,
                        onCheckedChange = { confirmed = it },
                        colors = CheckboxDefaults.colors(checkedColor = CyberEmerald)
                    )
                    Text("Unabhängig bestätigt", style = MaterialTheme.typography.bodyLarge, color = CyberTextPrimary)
                }
                OutlinedTextField(
                    value = auditor,
                    onValueChange = { auditor = it },
                    label = { Text("Prüfstelle / Auditor") },
                    singleLine = true,
                    colors = cyberFieldColors(),
                    modifier = Modifier.fillMaxWidth()
                )
                OutlinedTextField(
                    value = reportUrl,
                    onValueChange = { reportUrl = it },
                    label = { Text("Berichts-URL (https://...)") },
                    singleLine = true,
                    colors = cyberFieldColors(),
                    modifier = Modifier.fillMaxWidth()
                )
                OutlinedTextField(
                    value = dateIso,
                    onValueChange = { dateIso = it },
                    label = { Text("Bestätigungsdatum (YYYY-MM-DD)") },
                    singleLine = true,
                    colors = cyberFieldColors(),
                    modifier = Modifier.fillMaxWidth()
                )
                OutlinedTextField(
                    value = leaderName,
                    onValueChange = { leaderName = it },
                    label = { Text("Referenzanbieter (z. B. Benchmark)") },
                    singleLine = true,
                    colors = cyberFieldColors(),
                    modifier = Modifier.fillMaxWidth()
                )
                OutlinedTextField(
                    value = leaderMaeStr,
                    onValueChange = { leaderMaeStr = it },
                    label = { Text("Referenz Temp-MAE (°C)") },
                    singleLine = true,
                    colors = cyberFieldColors(),
                    modifier = Modifier.fillMaxWidth()
                )
                OutlinedTextField(
                    value = externalUrl,
                    onValueChange = { externalUrl = it },
                    label = { Text("Optional: Externer /api/collect URL") },
                    singleLine = true,
                    colors = cyberFieldColors(),
                    modifier = Modifier.fillMaxWidth()
                )
            }
        },
        confirmButton = {
            Button(
                onClick = {
                    val mae = leaderMaeStr.replace(",", ".").toDoubleOrNull() ?: 0.0
                    onSave(
                        VerificationConfig(
                            independentAuditConfirmed = confirmed,
                            auditReportUrl = reportUrl.trim(),
                            auditorName = auditor.trim(),
                            auditConfirmedDateIso = dateIso.trim(),
                            leadingProviderMaeTemp = mae.coerceIn(0.0, 100.0),
                            leadingProviderName = leaderName.trim(),
                            externalCollectorUrl = externalUrl.trim()
                        )
                    )
                },
                colors = ButtonDefaults.buttonColors(containerColor = CyberCyan, contentColor = CyberObsidian)
            ) {
                Text("Speichern")
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) {
                Text("Abbrechen", color = CyberTextSecondary)
            }
        }
    )
}

@Composable
private fun cyberFieldColors() = OutlinedTextFieldDefaults.colors(
    focusedBorderColor = CyberCyan,
    unfocusedBorderColor = CyberBorder,
    focusedTextColor = CyberTextPrimary,
    unfocusedTextColor = CyberTextPrimary
)
