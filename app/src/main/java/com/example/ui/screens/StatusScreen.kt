package com.example.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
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
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.Logout
import androidx.compose.material.icons.rounded.CloudUpload
import androidx.compose.material.icons.rounded.Info
import androidx.compose.material.icons.rounded.Sync
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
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
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.example.R
import com.example.data.model.AdapterHealthRecord
import com.example.data.model.AuditLogRecord
import com.example.data.model.CollectionGap
import com.example.data.model.CollectionRun
import com.example.data.model.ForecastRecord
import com.example.data.model.JobRunRecord
import com.example.data.model.LocationLearningStateRecord
import com.example.data.model.MixForecastRecord
import com.example.data.model.ModelVersionRecord
import com.example.data.model.ObservationRecord
import com.example.data.model.RejectedConfigRecord
import com.example.data.model.SparkUsageRecord
import com.example.data.model.StationRegistry
import com.example.data.model.SystemHeartbeat
import com.example.data.model.VerificationConfig
import com.example.ui.components.CyberFormatters
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.text.AnnotatedString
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
import com.example.ui.viewmodel.CollectionProgress
import com.example.ui.viewmodel.UiState

@Composable
fun StatusScreen(
    collectionProgress: CollectionProgress,
    recentRunsState: UiState<List<CollectionRun>>,
    forecastsState: UiState<List<ForecastRecord>>,
    observationsState: UiState<List<ObservationRecord>>,
    serverRunsState: UiState<List<CollectionRun>>,
    serverMixState: UiState<List<MixForecastRecord>>,
    serverGaps: List<CollectionGap>,
    heartbeatsState: UiState<List<SystemHeartbeat>>,
    fcmToken: String?,
    configState: UiState<VerificationConfig?>,
    externalCronStatus: String?,
    isTriggeringCron: Boolean,
    onCollectAll20: () -> Unit,
    onLoadFcmToken: () -> Unit,
    onTriggerExternalCron: (String, String) -> Unit,
    onSignOut: () -> Unit,
    adapterHealthState: UiState<List<AdapterHealthRecord>> = UiState.Success(emptyList()),
    modelVersionsState: UiState<List<ModelVersionRecord>> = UiState.Success(emptyList()),
    auditLogsState: UiState<List<AuditLogRecord>> = UiState.Success(emptyList()),
    jobRunsState: UiState<List<JobRunRecord>> = UiState.Success(emptyList()),
    rejectedConfigsState: UiState<List<RejectedConfigRecord>> = UiState.Success(emptyList()),
    locationLearningStatesState: UiState<List<LocationLearningStateRecord>> = UiState.Success(emptyList()),
    sparkUsageState: UiState<SparkUsageRecord?> = UiState.Success(null),
    modifier: Modifier = Modifier
) {
    val clipboard = LocalClipboardManager.current
    val runs = (recentRunsState as? UiState.Success)?.data.orEmpty()
    val forecasts = (forecastsState as? UiState.Success)?.data.orEmpty()
    val observations = (observationsState as? UiState.Success)?.data.orEmpty()
    val serverRuns = (serverRunsState as? UiState.Success)?.data.orEmpty()
    val serverMix = (serverMixState as? UiState.Success)?.data.orEmpty()
    val heartbeats = (heartbeatsState as? UiState.Success)?.data.orEmpty()
    val lastRun = runs.firstOrNull()
    val savedExternalUrl = (configState as? UiState.Success)?.data?.externalCollectorUrl.orEmpty()

    var cronUrl by remember(savedExternalUrl) { mutableStateOf(savedExternalUrl) }
    var runtimeToken by remember { mutableStateOf("") }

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
                Column {
                    Text(
                        text = "SAMMLER & ARCHIV",
                        style = MaterialTheme.typography.labelMedium.copy(letterSpacing = 2.sp),
                        color = CyberCyan
                    )
                    Text(
                        text = "Systemstatus",
                        style = MaterialTheme.typography.headlineLarge,
                        color = CyberTextPrimary
                    )
                }
                IconButton(
                    onClick = onSignOut,
                    modifier = Modifier.testTag("sign_out_button")
                ) {
                    Icon(
                        imageVector = Icons.AutoMirrored.Rounded.Logout,
                        contentDescription = stringResource(R.string.btn_sign_out),
                        tint = CyberTextSecondary
                    )
                }
            }
        }

        // Big Telemetry Counters
        item {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp)
            ) {
                StatusCounterCard(
                    label = "PROGNOSEN",
                    value = forecasts.size.toString(),
                    sub = "letzte 500 geladen",
                    accent = CyberCyan,
                    modifier = Modifier.weight(1f)
                )
                StatusCounterCard(
                    label = "METAR-WERTE",
                    value = observations.size.toString(),
                    sub = "unveränderlich",
                    accent = CyberEmerald,
                    modifier = Modifier.weight(1f)
                )
            }
        }

        item {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp)
            ) {
                StatusCounterCard(
                    label = "LETZTER ABRUF",
                    value = lastRun?.createdAt?.seconds?.let { CyberFormatters.formatDataAge(it) } ?: "—",
                    sub = lastRun?.status ?: "Noch kein Lauf",
                    accent = when (lastRun?.status) {
                        "OK" -> CyberEmerald
                        "PARTIAL" -> CyberAmber
                        "ERROR" -> CyberCrimson
                        else -> CyberTextMuted
                    },
                    modifier = Modifier.weight(1f)
                )
                StatusCounterCard(
                    label = "DUPLIKATE IGNORIERT",
                    value = lastRun?.let { (it.forecastsSkippedDup + it.observationsSkippedDup).toString() } ?: "0",
                    sub = "letzter Lauf",
                    accent = CyberAmber,
                    modifier = Modifier.weight(1f)
                )
            }
        }

        // Cloud Functions Heartbeats & Test-Mode FCM Token (strictly read-only app!)
        item {
            Surface(
                shape = RoundedCornerShape(18.dp),
                color = CyberSurfaceElevated,
                modifier = Modifier.fillMaxWidth().border(1.dp, CyberCyan.copy(alpha = 0.4f), RoundedCornerShape(18.dp))
            ) {
                Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text(
                        text = "GitHub Actions Cron (Spark-Tarif, ohne Blaze)",
                        style = MaterialTheme.typography.titleMedium,
                        color = CyberTextPrimary
                    )
                    Text(
                        text = "Die Android-App liest Wetter- und Lerndaten nur aus Firestore (und schreibt nur ihren gerundeten 0.1°-Standort). Stündlicher Abruf/Vergleich sowie tägliches Lernen, Rollback und Datenverdichtung laufen per Node.js in GitHub Actions.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = CyberTextSecondary
                    )
                    if (heartbeats.isEmpty()) {
                        Text(
                            text = "Noch keine Heartbeats in system_heartbeats_server — Backend gemäss Anleitung bereitstellen.",
                            style = MaterialTheme.typography.labelSmall,
                            color = CyberAmber
                        )
                    } else {
                        heartbeats.forEach { hb ->
                            Text(
                                text = "• ${hb.id}: ${hb.lastStatus} · letzter OK ${CyberFormatters.formatDataAge(hb.lastSuccessEpochSec.takeIf { it > 0L })} · ${hb.lastDetail}",
                                style = MaterialTheme.typography.labelSmall,
                                color = if (hb.lastStatus == "OK") CyberEmerald else CyberCrimson
                            )
                        }
                    }
                    OutlinedButton(
                        onClick = onLoadFcmToken,
                        modifier = Modifier.fillMaxWidth().height(48.dp).testTag("load_fcm_token_button")
                    ) {
                        Text("FCM-Gerätetoken für Testmodus anzeigen", color = CyberCyan)
                    }
                    if (!fcmToken.isNullOrBlank()) {
                        Text(
                            text = "Test-Token (nur lokal angezeigt, für Secret TEST_DEVICE_FCM_TOKEN): ${fcmToken.take(28)}…",
                            style = MaterialTheme.typography.labelSmall,
                            color = CyberTextSecondary
                        )
                        Button(
                            onClick = { clipboard.setText(AnnotatedString(fcmToken)) },
                            colors = ButtonDefaults.buttonColors(containerColor = CyberCyan, contentColor = CyberObsidian),
                            modifier = Modifier.fillMaxWidth().height(48.dp)
                        ) {
                            Text("Token kopieren")
                        }
                    }
                    collectionProgress.lastSummary?.let {
                        Text(text = it, style = MaterialTheme.typography.labelSmall, color = CyberAmber)
                    }
                }
            }
        }

        // Adaptive Adapter Health, Model Versions & Audit Logs
        item {
            AdaptiveSystemHealthCard(
                adapterHealthState = adapterHealthState,
                modelVersionsState = modelVersionsState,
                auditLogsState = auditLogsState,
                jobRunsState = jobRunsState,
                rejectedConfigsState = rejectedConfigsState,
                locationLearningStatesState = locationLearningStatesState,
                sparkUsageState = sparkUsageState
            )
        }

        // Server-Only Firestore Feed (written exclusively by Node.js Admin SDK)
        item {
            Surface(
                shape = RoundedCornerShape(16.dp),
                color = CyberSurfaceElevated,
                modifier = Modifier.fillMaxWidth().border(1.dp, CyberEmerald.copy(alpha = 0.4f), RoundedCornerShape(16.dp))
            ) {
                Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Text(
                            text = "Server-Sammler (nur Lesen)",
                            style = MaterialTheme.typography.titleMedium,
                            color = CyberEmerald
                        )
                        Text(
                            text = "${serverMix.size} Mix · ${serverGaps.size} Lücken",
                            style = MaterialTheme.typography.labelSmall,
                            color = if (serverGaps.isEmpty()) CyberTextSecondary else CyberAmber
                        )
                    }
                    val lastSrv = serverRuns.firstOrNull()
                    if (lastSrv == null) {
                        Text(
                            text = "Noch kein Lauf in collection_runs_server. Deploye /collector-server/ auf Cloud Run (gleiche Firestore-DB) und richte einen stündlichen Cron-Aufruf auf /api/collect ein.",
                            style = MaterialTheme.typography.bodyMedium,
                            color = CyberTextSecondary
                        )
                    } else {
                        Text(
                            text = "Letzter Server-Lauf: ${lastSrv.status} · ${CyberFormatters.formatLocalTime(lastSrv.createdAt?.seconds)} · +${lastSrv.forecastsSaved} Prognosen, +${lastSrv.observationsSaved} METAR, ${lastSrv.errorCount} Fehler",
                            style = MaterialTheme.typography.bodyMedium,
                            color = CyberTextPrimary
                        )
                        lastSrv.errors.take(4).forEach { e ->
                            Text(text = "• $e", style = MaterialTheme.typography.bodyMedium, color = CyberCrimson)
                        }
                    }
                    if (serverGaps.isNotEmpty()) {
                        serverGaps.take(3).forEach { gap ->
                            Text(
                                text = "Lücke: ${gap.durationMinutes} min (${CyberFormatters.formatLocalTime(gap.fromEpochSec)} → ${CyberFormatters.formatLocalTime(gap.toEpochSec)})",
                                style = MaterialTheme.typography.labelSmall,
                                color = CyberAmber
                            )
                        }
                    }
                }
            }
        }

        // Honest Optional External /api/collect Cron Trigger (Token never stored!)
        item {
            Surface(
                shape = RoundedCornerShape(16.dp),
                color = CyberSurface,
                modifier = Modifier.fillMaxWidth().border(1.dp, CyberBorder, RoundedCornerShape(16.dp))
            ) {
                Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Icon(Icons.Rounded.Info, contentDescription = null, tint = CyberCyan, modifier = Modifier.size(18.dp))
                        Spacer(modifier = Modifier.width(8.dp))
                        Text(
                            text = "Externer Cron-Endpunkt (/api/collect)",
                            style = MaterialTheme.typography.titleMedium,
                            color = CyberTextPrimary
                        )
                    }
                    Text(
                        text = "In dieser Android-App läuft kein lokaler Node.js-Server und kein setInterval. Optional kannst du hier deinen externen HTTPS-Cron-Endpunkt testen. Das Secret wird nur im RAM verwendet und nie gespeichert.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = CyberTextSecondary
                    )
                    OutlinedTextField(
                        value = cronUrl,
                        onValueChange = { cronUrl = it },
                        label = { Text("HTTPS-Endpunkt (/api/collect)") },
                        singleLine = true,
                        colors = OutlinedTextFieldDefaults.colors(
                            focusedBorderColor = CyberCyan,
                            unfocusedBorderColor = CyberBorder,
                            focusedTextColor = CyberTextPrimary,
                            unfocusedTextColor = CyberTextPrimary
                        ),
                        modifier = Modifier.fillMaxWidth()
                    )
                    OutlinedTextField(
                        value = runtimeToken,
                        onValueChange = { runtimeToken = it },
                        label = { Text("Bearer-Secret (nur Laufzeit)") },
                        singleLine = true,
                        visualTransformation = PasswordVisualTransformation(),
                        colors = OutlinedTextFieldDefaults.colors(
                            focusedBorderColor = CyberCyan,
                            unfocusedBorderColor = CyberBorder,
                            focusedTextColor = CyberTextPrimary,
                            unfocusedTextColor = CyberTextPrimary
                        ),
                        modifier = Modifier.fillMaxWidth()
                    )
                    OutlinedButton(
                        onClick = { onTriggerExternalCron(cronUrl, runtimeToken) },
                        enabled = !isTriggeringCron && cronUrl.startsWith("https://"),
                        modifier = Modifier.fillMaxWidth().height(48.dp)
                    ) {
                        Icon(Icons.Rounded.CloudUpload, contentDescription = null, tint = CyberCyan, modifier = Modifier.size(18.dp))
                        Spacer(modifier = Modifier.width(8.dp))
                        Text(if (isTriggeringCron) "Sende…" else "Endpunkt testen", color = CyberCyan)
                    }
                    externalCronStatus?.let {
                        Text(
                            text = it,
                            style = MaterialTheme.typography.labelSmall,
                            color = if (it.startsWith("Erfolg")) CyberEmerald else CyberCrimson
                        )
                    }
                }
            }
        }

        // Collection Run Logs
        item {
            Text(
                text = "LETZTE ABRUFE & FEHLERPROTOKOLL",
                style = MaterialTheme.typography.labelMedium,
                color = CyberTextSecondary
            )
        }
        if (runs.isEmpty()) {
            item {
                Text(
                    text = "Noch keine Sammlungsläufe in Firestore protokolliert.",
                    style = MaterialTheme.typography.bodyMedium,
                    color = CyberTextMuted
                )
            }
        } else {
            items(runs, key = { it.id.ifBlank { it.createdAt?.toString() ?: it.hashCode().toString() } }) { run ->
                val statusColor = when (run.status) {
                    "OK" -> CyberEmerald
                    "PARTIAL" -> CyberAmber
                    else -> CyberCrimson
                }
                Surface(
                    shape = RoundedCornerShape(14.dp),
                    color = CyberSurfaceElevated,
                    modifier = Modifier.fillMaxWidth().border(1.dp, CyberBorder, RoundedCornerShape(14.dp))
                ) {
                    Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween
                        ) {
                            Text(
                                text = "${run.status} · ${run.stationsProcessed} Stationen",
                                style = MaterialTheme.typography.titleMedium,
                                color = statusColor
                            )
                            Text(
                                text = CyberFormatters.formatLocalTime(run.createdAt?.seconds),
                                style = MaterialTheme.typography.labelSmall,
                                color = CyberTextSecondary
                            )
                        }
                        Text(
                            text = "+${run.forecastsSaved} Prognosen (${run.forecastsSkippedDup} dup) · " +
                                "+${run.observationsSaved} METAR (${run.observationsSkippedDup} dup) · " +
                                "${run.durationMs / 1000}s",
                            style = MaterialTheme.typography.labelSmall,
                            color = CyberTextSecondary
                        )
                        if (run.errors.isNotEmpty()) {
                            run.errors.take(4).forEach { err ->
                                Text(
                                    text = "• $err",
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = CyberCrimson
                                )
                            }
                        }
                    }
                }
            }
        }

        // 20-Airport Roster (10 Europe + 10 World)
        item {
            Spacer(modifier = Modifier.height(6.dp))
            Text(
                text = "STATIONSNETZ · 10 EUROPA / 10 WELT",
                style = MaterialTheme.typography.labelMedium,
                color = CyberTextSecondary
            )
        }
        items(StationRegistry.stations20, key = { it.icao }) { st ->
            Surface(
                shape = RoundedCornerShape(12.dp),
                color = CyberSurface,
                modifier = Modifier.fillMaxWidth().border(1.dp, CyberBorder, RoundedCornerShape(12.dp))
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Column {
                        Text(
                            text = "${st.icao} · ${st.city} (${st.countryCode})",
                            style = MaterialTheme.typography.titleMedium,
                            color = CyberTextPrimary
                        )
                        Text(
                            text = "${st.region.labelDe} · ${"%.2f".format(st.lat)}, ${"%.2f".format(st.lon)}",
                            style = MaterialTheme.typography.labelSmall,
                            color = CyberTextMuted
                        )
                    }
                    Text(
                        text = if (st.isEurope) "EU" else st.region.shortCode,
                        style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.Bold),
                        color = if (st.isEurope) CyberCyan else CyberEmerald,
                        modifier = Modifier
                            .clip(RoundedCornerShape(6.dp))
                            .background((if (st.isEurope) CyberCyan else CyberEmerald).copy(alpha = 0.14f))
                            .padding(horizontal = 8.dp, vertical = 4.dp)
                    )
                }
            }
        }
    }
}

@Composable
private fun StatusCounterCard(
    label: String,
    value: String,
    sub: String,
    accent: Color,
    modifier: Modifier = Modifier
) {
    Surface(
        shape = RoundedCornerShape(16.dp),
        color = CyberSurfaceElevated,
        modifier = modifier.border(1.dp, CyberBorder, RoundedCornerShape(16.dp))
    ) {
        Column(modifier = Modifier.padding(14.dp)) {
            Text(label, style = MaterialTheme.typography.labelSmall, color = CyberTextMuted)
            Spacer(modifier = Modifier.height(6.dp))
            Text(
                text = value,
                style = MaterialTheme.typography.headlineMedium.copy(fontFamily = JetBrainsMonoFontFamily, fontSize = 22.sp),
                color = accent,
                maxLines = 1
            )
            Text(sub, style = MaterialTheme.typography.labelSmall, color = CyberTextSecondary)
        }
    }
}
