package com.example.data.alerts

import kotlin.math.abs
import kotlin.math.floor

/**
 * Deterministic ~20 km grid mapper for Switzerland & Liechtenstein.
 * Exact Kotlin mirror of functions/src/grid.js.
 * Computed STRICTLY on-device so the server NEVER receives or stores user locations;
 * the app only subscribes to the resulting anonymous FCM topic (e.g. cw_chli_r09_c10).
 */
object CyberWeatherGrid {
    const val LAT_MIN = 45.80
    const val LAT_MAX = 47.82
    const val LON_MIN = 5.90
    const val LON_MAX = 10.52
    const val LAT_STEP = 0.18
    const val LON_STEP = 0.26
    const val TOPIC_PREFIX = "cw_chli"

    private val chLiBorderPolygon: List<Pair<Double, Double>> = listOf(
        46.12 to 5.88,
        46.50 to 6.02,
        46.92 to 6.45,
        47.52 to 6.82,
        47.66 to 7.52,
        47.86 to 8.55,
        47.64 to 9.25,
        47.55 to 9.68,
        47.34 to 9.62,
        47.12 to 9.68,
        47.02 to 10.58,
        46.52 to 10.58,
        46.22 to 10.22,
        46.18 to 9.55,
        45.78 to 9.15,
        46.02 to 8.60,
        45.82 to 8.05,
        45.80 to 7.10,
        45.98 to 6.72,
        46.12 to 5.88
    )

    data class GridCell(
        val cellId: String,
        val topic: String,
        val row: Int,
        val col: Int,
        val centerLat: Double,
        val centerLon: Double
    )

    private fun isPointInPolygon(lat: Double, lon: Double, polygon: List<Pair<Double, Double>>): Boolean {
        if (!lat.isFinite() || !lon.isFinite() || polygon.size < 3) return false
        var inside = false
        var j = polygon.size - 1
        for (i in polygon.indices) {
            val (yi, xi) = polygon[i]
            val (yj, xj) = polygon[j]
            val dx = xj - xi
            val dy = yj - yi
            val lenSq = dx * dx + dy * dy
            if (lenSq <= 1e-18) {
                if (abs(lat - yi) <= 1e-9 && abs(lon - xi) <= 1e-9) return true
            } else {
                val cross = (lat - yi) * dx - (lon - xi) * dy
                if (abs(cross) <= 1e-9) {
                    val dot = (lon - xi) * dx + (lat - yi) * dy
                    if (dot >= -1e-9 && dot <= lenSq + 1e-9) return true
                }
                val intersects = ((yi > lat) != (yj > lat)) && (lon < (dx * (lat - yi)) / dy + xi)
                if (intersects) inside = !inside
            }
            j = i
        }
        return inside
    }

    fun isInsideChLi(lat: Double, lon: Double): Boolean =
        isPointInPolygon(lat, lon, chLiBorderPolygon)

    fun cellForLatLon(lat: Double, lon: Double): GridCell? {
        if (!isInsideChLi(lat, lon)) return null
        val row = floor((lat - LAT_MIN) / LAT_STEP).toInt().coerceAtLeast(0)
        val col = floor((lon - LON_MIN) / LON_STEP).toInt().coerceAtLeast(0)
        val rStr = row.toString().padStart(2, '0')
        val cStr = col.toString().padStart(2, '0')
        val id = "${TOPIC_PREFIX}_r${rStr}_c${cStr}"
        return GridCell(
            cellId = id,
            topic = id,
            row = row,
            col = col,
            centerLat = LAT_MIN + row * LAT_STEP + LAT_STEP / 2.0,
            centerLon = LON_MIN + col * LON_STEP + LON_STEP / 2.0
        )
    }
}
