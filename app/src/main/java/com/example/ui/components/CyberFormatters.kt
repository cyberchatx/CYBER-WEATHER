package com.example.ui.components

import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale
import kotlin.math.abs

object CyberFormatters {
    private val localTimeFmt = DateTimeFormatter.ofPattern("dd.MM. HH:mm", Locale.GERMANY)
    private val hourOnlyFmt = DateTimeFormatter.ofPattern("HH:mm", Locale.GERMANY)

    fun formatLocalTime(epochSec: Long?): String {
        if (epochSec == null || epochSec <= 0L) return "—"
        return Instant.ofEpochSecond(epochSec)
            .atZone(ZoneId.systemDefault())
            .format(localTimeFmt)
    }

    fun formatHour(epochSec: Long): String =
        Instant.ofEpochSecond(epochSec)
            .atZone(ZoneId.systemDefault())
            .format(hourOnlyFmt)

    fun formatDataAge(epochSec: Long?, nowEpochSec: Long = Instant.now().epochSecond): String {
        if (epochSec == null || epochSec <= 0L) return "Unbekannt"
        val diff = (nowEpochSec - epochSec).coerceAtLeast(0L)
        return when {
            diff < 60L -> "vor ${diff}s"
            diff < 3600L -> "vor ${diff / 60L} min"
            diff < 86400L -> "vor ${diff / 3600L} h ${(diff % 3600L) / 60L} min"
            else -> "vor ${diff / 86400L} d"
        }
    }

    fun formatTemp(value: Double?): String =
        if (value == null || !value.isFinite()) "—" else "%.1f".format(Locale.GERMANY, value)

    fun formatSigned(value: Double?, unit: String = ""): String {
        if (value == null || !value.isFinite()) return "—"
        val prefix = if (value > 0.0) "+" else ""
        return "$prefix%.1f$unit".format(Locale.GERMANY, value)
    }

    fun formatWind(value: Double?): String =
        if (value == null || !value.isFinite()) "—" else "%.0f".format(Locale.GERMANY, value)

    fun formatPrecip(value: Double?): String =
        if (value == null || !value.isFinite()) "—" else "%.1f".format(Locale.GERMANY, value)

    fun formatPct(value: Double?): String =
        if (value == null || !value.isFinite()) "—" else "%.0f%%".format(Locale.GERMANY, value * 100.0)

    fun formatScore(value: Double?): String =
        if (value == null || !value.isFinite()) "—" else "%.3f".format(Locale.GERMANY, value)

    fun formatAbsDelta(a: Double?, b: Double?, unit: String): String {
        if (a == null || b == null || !a.isFinite() || !b.isFinite()) return "—"
        val d = abs(a - b)
        return "%.1f $unit".format(Locale.GERMANY, d)
    }
}
