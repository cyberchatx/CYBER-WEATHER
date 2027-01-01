package com.example.ui.components

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.unit.dp
import com.example.data.model.ModelForecastSeries
import com.example.data.model.WeatherModelSpec
import com.example.ui.theme.CyberBorder
import com.example.ui.theme.CyberSurfaceElevated
import com.example.ui.theme.CyberTextMuted
import com.example.ui.theme.CyberTextPrimary
import com.example.ui.theme.CyberTextSecondary
import com.example.ui.theme.ModelColorAifs
import com.example.ui.theme.ModelColorArome
import com.example.ui.theme.ModelColorEcmwfIfs
import com.example.ui.theme.ModelColorGfs
import com.example.ui.theme.ModelColorIcon
import com.example.ui.theme.ModelColorIconCh2
import kotlin.math.ceil
import kotlin.math.floor

fun modelColor(spec: WeatherModelSpec): Color = when (spec) {
    WeatherModelSpec.ECMWF_IFS -> ModelColorEcmwfIfs
    WeatherModelSpec.ECMWF_AIFS -> ModelColorAifs
    WeatherModelSpec.ICON_GLOBAL -> ModelColorIcon
    WeatherModelSpec.GFS_GLOBAL -> ModelColorGfs
    WeatherModelSpec.ICON_CH2 -> ModelColorIconCh2
    WeatherModelSpec.AROME_FRANCE -> ModelColorArome
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun MultiModelTemperatureChart(
    seriesList: List<ModelForecastSeries>,
    selectedLeadHours: Int,
    modifier: Modifier = Modifier
) {
    val activeSeries = seriesList.filter { it.available && it.points.any { p -> p.tempC != null && p.leadHours in 0..72 } }
    val allTemps = activeSeries.flatMap { s -> s.points.filter { it.leadHours in 0..72 }.mapNotNull { it.tempC } }

    Column(
        modifier = modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(18.dp))
            .background(CyberSurfaceElevated.copy(alpha = 0.88f))
            .border(1.dp, CyberBorder, RoundedCornerShape(18.dp))
            .padding(16.dp)
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically
        ) {
            Text(
                text = "MODELLVERGLEICH · 72H TEMPERATUR",
                style = MaterialTheme.typography.labelMedium,
                color = CyberTextSecondary
            )
            if (allTemps.isNotEmpty()) {
                Text(
                    text = "${CyberFormatters.formatTemp(allTemps.min())}..${CyberFormatters.formatTemp(allTemps.max())}°C",
                    style = MaterialTheme.typography.labelMedium,
                    color = CyberTextPrimary
                )
            }
        }

        Spacer(modifier = Modifier.height(12.dp))

        if (activeSeries.isEmpty() || allTemps.isEmpty()) {
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(160.dp),
                contentAlignment = Alignment.Center
            ) {
                Text(
                    text = "Keine 72h-Prognosedaten verfügbar.",
                    style = MaterialTheme.typography.bodyMedium,
                    color = CyberTextMuted
                )
            }
            return@Column
        }

        val minT = floor(allTemps.min() - 1.0).toFloat()
        val maxT = ceil(allTemps.max() + 1.0).toFloat().coerceAtLeast(minT + 2f)

        Box(modifier = Modifier.fillMaxWidth()) {
            Canvas(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(168.dp)
            ) {
                val w = size.width
                val h = size.height
                val padLeft = 10f
                val padRight = 10f
                val padTop = 12f
                val padBottom = 16f
                val chartW = (w - padLeft - padRight).coerceAtLeast(1f)
                val chartH = (h - padTop - padBottom).coerceAtLeast(1f)

                // Horizontal grid lines (4 steps)
                val gridColor = Color(0xFF1E324E)
                for (i in 0..3) {
                    val y = padTop + chartH * (i / 3f)
                    drawLine(
                        color = gridColor,
                        start = Offset(padLeft, y),
                        end = Offset(w - padRight, y),
                        strokeWidth = 1f
                    )
                }

                // Vertical lead-hour marker line
                val leadX = padLeft + (selectedLeadHours.coerceIn(0, 72) / 72f) * chartW
                drawLine(
                    color = Color(0xFF00F0FF).copy(alpha = 0.5f),
                    start = Offset(leadX, padTop),
                    end = Offset(leadX, h - padBottom),
                    strokeWidth = 2.5f
                )

                // Draw each model separately
                for (series in activeSeries) {
                    val pts = series.points.filter { it.leadHours in 0..72 && it.tempC != null }
                    if (pts.size < 2) continue
                    val path = Path()
                    val strokeColor = modelColor(series.spec)
                    pts.forEachIndexed { idx, p ->
                        val x = padLeft + (p.leadHours.coerceIn(0, 72) / 72f) * chartW
                        val normY = ((p.tempC!!.toFloat() - minT) / (maxT - minT)).coerceIn(0f, 1f)
                        val y = padTop + (1f - normY) * chartH
                        if (idx == 0) path.moveTo(x, y) else path.lineTo(x, y)
                    }
                    drawPath(
                        path = path,
                        color = strokeColor.copy(alpha = 0.9f),
                        style = Stroke(width = 3.2f, cap = StrokeCap.Round, join = StrokeJoin.Round)
                    )
                }
            }
        }

        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween
        ) {
            listOf("0h", "24h", "48h", "72h").forEach { lbl ->
                Text(
                    text = lbl,
                    style = MaterialTheme.typography.labelSmall,
                    color = if (lbl == "${selectedLeadHours}h") ModelColorEcmwfIfs else CyberTextMuted
                )
            }
        }

        Spacer(modifier = Modifier.height(10.dp))

        FlowRow(
            horizontalArrangement = Arrangement.spacedBy(12.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp)
        ) {
            activeSeries.forEach { s ->
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Box(
                        modifier = Modifier
                            .size(8.dp)
                            .clip(CircleShape)
                            .background(modelColor(s.spec))
                    )
                    Spacer(modifier = Modifier.width(5.dp))
                    Text(
                        text = s.spec.displayName,
                        style = MaterialTheme.typography.labelSmall,
                        color = CyberTextSecondary
                    )
                }
            }
        }
    }
}
