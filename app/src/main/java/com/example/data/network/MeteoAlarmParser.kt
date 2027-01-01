package com.example.data.network

import com.example.data.model.LiveWarningItem
import com.example.data.model.WarningFeedResult
import org.xml.sax.Attributes
import org.xml.sax.EntityResolver
import org.xml.sax.InputSource
import org.xml.sax.helpers.DefaultHandler
import java.io.ByteArrayInputStream
import java.io.InputStream
import java.io.StringReader
import java.nio.charset.StandardCharsets
import java.time.Instant
import java.time.OffsetDateTime
import java.time.ZoneId
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter
import java.util.Locale
import javax.xml.parsers.SAXParserFactory

/**
 * Streaming, XXE-safe parser and point-in-polygon matcher for the official
 * MeteoAlarm legacy Atom feed for Switzerland & Liechtenstein:
 * https://feeds.meteoalarm.org/feeds/meteoalarm-legacy-atom-switzerland
 *
 * Strictly zero mock data, zero AI/estimation. Returns WarningFeedResult.NoData
 * ("Keine Warndaten") whenever the feed is missing, malformed, stale, or unmappable.
 */
object MeteoAlarmParser {

    const val FEED_URL = "https://feeds.meteoalarm.org/feeds/meteoalarm-legacy-atom-switzerland"
    const val SOURCE_LABEL = "MeteoSchweiz via MeteoAlarm"
    const val METEOALARM_WEB_URL = "https://www.meteoalarm.org"
    const val ALARM_DISCLAIMER = "Kein Alarmdienst. Für Alarme MeteoSchweiz-App oder Alertswiss nutzen"
    const val DELAY_NOTICE =
        "Hinweis: Durch die Weiterleitung kann es zu Verzögerungen kommen (Ziel Ø < 5 Min., max. 10 Min.). Aktuellste Informationen unter www.meteoalarm.org."
    const val MAX_FEED_AGE_SECONDS = 60L * 60L // 60 minutes

    private val zurichZone: ZoneId = ZoneId.of("Europe/Zurich")
    private val standTimeFmt: DateTimeFormatter = DateTimeFormatter.ofPattern("HH:mm", Locale.GERMANY)

    data class LatLon(val lat: Double, val lon: Double)

    data class RawEntry(
        val identifier: String,
        val title: String,
        val event: String,
        val areaDesc: String,
        val severity: String,
        val status: String,
        val msgType: String,
        val responseType: String,
        val references: String,
        val sentIso: String,
        val updatedIso: String,
        val onsetIso: String,
        val expiresIso: String,
        val polygonsRaw: List<String>,
        val webLink: String,
        val capXmlUrl: String
    ) {
        val parsedPolygons: List<List<LatLon>> by lazy {
            polygonsRaw.mapNotNull { parsePolygon(it).takeIf { pts -> pts.size >= 3 } }
        }
    }

    data class ParsedAtomFeed(
        val feedUpdatedIso: String,
        val feedUpdatedEpochSec: Long?,
        val entries: List<RawEntry>,
        val validPolygonEntryCount: Int
    )

    data class CapDetailInfo(
        val identifier: String = "",
        val status: String = "",
        val msgType: String = "",
        val references: String = "",
        val sentIso: String = "",
        val headline: String = "",
        val description: String = "",
        val instruction: String = "",
        val severity: String = "",
        val awarenessLevel: String = "",
        val responseType: String = "",
        val onsetIso: String = "",
        val expiresIso: String = "",
        val webUrl: String = ""
    )

    /**
     * Parses a space-separated CAP polygon string ("lat,lon lat,lon ...").
     * Returns an empty list if invalid or fewer than 3 valid vertices.
     */
    fun parsePolygon(raw: String): List<LatLon> {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return emptyList()
        val points = mutableListOf<LatLon>()
        for (token in trimmed.split(Regex("\\s+"))) {
            val parts = token.split(',')
            if (parts.size != 2) continue
            val lat = parts[0].toDoubleOrNull() ?: continue
            val lon = parts[1].toDoubleOrNull() ?: continue
            if (!lat.isFinite() || !lon.isFinite()) continue
            if (lat !in -90.0..90.0 || lon !in -180.0..180.0) continue
            points += LatLon(lat, lon)
        }
        return if (points.size >= 3) points else emptyList()
    }

    /**
     * Ray-casting point-in-polygon check with boundary segment tolerance.
     * Coordinates are (lat, lon) with y = lat, x = lon.
     */
    fun isPointInPolygon(lat: Double, lon: Double, polygon: List<LatLon>): Boolean {
        if (!lat.isFinite() || !lon.isFinite() || polygon.size < 3) return false
        var inside = false
        var j = polygon.size - 1
        for (i in polygon.indices) {
            val pi = polygon[i]
            val pj = polygon[j]
            if (isPointOnSegment(lat, lon, pj.lat, pj.lon, pi.lat, pi.lon)) {
                return true
            }
            val intersects = ((pi.lat > lat) != (pj.lat > lat)) &&
                (lon < (pj.lon - pi.lon) * (lat - pi.lat) / (pj.lat - pi.lat) + pi.lon)
            if (intersects) inside = !inside
            j = i
        }
        return inside
    }

    private fun isPointOnSegment(
        py: Double,
        px: Double,
        ay: Double,
        ax: Double,
        by: Double,
        bx: Double
    ): Boolean {
        val eps = 1e-9
        val dx = bx - ax
        val dy = by - ay
        val lenSq = dx * dx + dy * dy
        if (lenSq <= 1e-18) {
            return kotlin.math.abs(py - ay) <= eps && kotlin.math.abs(px - ax) <= eps
        }
        val cross = (py - ay) * dx - (px - ax) * dy
        if (kotlin.math.abs(cross) > eps) return false
        val dot = (px - ax) * dx + (py - ay) * dy
        if (dot < -eps) return false
        return dot <= lenSq + eps
    }

    fun parseIsoToEpochSec(raw: String?): Long? {
        val s = raw?.trim().orEmpty()
        if (s.isEmpty()) return null
        return try {
            OffsetDateTime.parse(s).toEpochSecond()
        } catch (_: Exception) {
            try {
                Instant.parse(s).epochSecond
            } catch (_: Exception) {
                try {
                    ZonedDateTime.parse(s).toEpochSecond()
                } catch (_: Exception) {
                    null
                }
            }
        }
    }

    /**
     * Parses CAP references string ("sender,identifier,sent sender,identifier,sent ...").
     */
    fun extractReferencedIdentifiers(referencesRaw: String): Set<String> {
        val s = referencesRaw.trim()
        if (s.isEmpty()) return emptySet()
        val ids = mutableSetOf<String>()
        for (token in s.split(Regex("\\s+"))) {
            val clean = token.trim().trim('"')
            if (clean.isEmpty()) continue
            val parts = clean.split(',')
            val refId = if (parts.size >= 2) parts[1].trim() else clean
            if (refId.isNotEmpty()) ids += refId
        }
        return ids
    }

    fun sanitizeHttpsUrl(raw: String?): String {
        val clean = raw?.trim().orEmpty()
        return if (clean.startsWith("https://")) clean else METEOALARM_WEB_URL
    }

    fun formatSeverityDe(severity: String, awarenessLevel: String = ""): String {
        val base = when (severity.trim().lowercase(Locale.ROOT)) {
            "extreme" -> "Extrem (Extreme)"
            "severe" -> "Stark (Severe)"
            "moderate" -> "Mässig (Moderate)"
            "minor" -> "Gering (Minor)"
            else -> severity.trim().ifBlank { "Unbekannt" }
        }
        val levelNum = awarenessLevel.split(';').firstOrNull()?.trim()?.takeIf {
            it.isNotEmpty() && it.all(Char::isDigit)
        }
        return if (levelNum != null) "Stufe $levelNum · $base" else base
    }

    private fun severityRank(severity: String): Int = when (severity.trim().lowercase(Locale.ROOT)) {
        "extreme" -> 4
        "severe" -> 3
        "moderate" -> 2
        "minor" -> 1
        else -> 0
    }

    private fun createSafeSaxParser() = SAXParserFactory.newInstance().apply {
        isNamespaceAware = true
        isValidating = false
        try { setFeature("http://apache.org/xml/features/disallow-doctype-decl", true) } catch (_: Exception) {}
        try { setFeature("http://xml.org/sax/features/external-general-entities", false) } catch (_: Exception) {}
        try { setFeature("http://xml.org/sax/features/external-parameter-entities", false) } catch (_: Exception) {}
        try { setFeature("http://apache.org/xml/features/nonvalidating/load-external-dtd", false) } catch (_: Exception) {}
    }.newSAXParser()

    private val emptyEntityResolver = EntityResolver { _, _ -> InputSource(StringReader("")) }

    fun parseAtomFeed(xml: String): ParsedAtomFeed =
        parseAtomFeed(ByteArrayInputStream(xml.toByteArray(StandardCharsets.UTF_8)))

    fun parseAtomFeed(stream: InputStream): ParsedAtomFeed {
        val entries = mutableListOf<RawEntry>()
        var feedUpdated = ""

        val handler = object : DefaultHandler() {
            var inEntry = false
            val buf = StringBuilder()

            var identifier = ""
            var title = ""
            var event = ""
            var areaDesc = ""
            var severity = ""
            var status = ""
            var msgType = ""
            var responseType = ""
            var references = ""
            var sentIso = ""
            var updatedIso = ""
            var onsetIso = ""
            var expiresIso = ""
            val polygons = mutableListOf<String>()
            var webLink = ""
            var capXmlUrl = ""

            private fun resetEntry() {
                identifier = ""
                title = ""
                event = ""
                areaDesc = ""
                severity = ""
                status = ""
                msgType = ""
                responseType = ""
                references = ""
                sentIso = ""
                updatedIso = ""
                onsetIso = ""
                expiresIso = ""
                polygons.clear()
                webLink = ""
                capXmlUrl = ""
            }

            override fun resolveEntity(publicId: String?, systemId: String?): InputSource =
                emptyEntityResolver.resolveEntity(publicId, systemId)

            override fun startElement(uri: String?, localName: String?, qName: String?, attributes: Attributes?) {
                val tag = (localName?.takeIf { it.isNotEmpty() } ?: qName?.substringAfter(':') ?: "").lowercase(Locale.ROOT)
                buf.setLength(0)
                if (tag == "entry") {
                    inEntry = true
                    resetEntry()
                } else if (inEntry && tag == "link" && attributes != null) {
                    val href = attributes.getValue("href")?.trim().orEmpty()
                    val type = attributes.getValue("type")?.trim().orEmpty()
                    val rel = attributes.getValue("rel")?.trim().orEmpty()
                    if (type.equals("application/cap+xml", ignoreCase = true) && href.startsWith("https://")) {
                        capXmlUrl = href
                    } else if (href.startsWith("https://")) {
                        if (href.contains("polygon=")) {
                            webLink = href
                        } else if (webLink.isEmpty() && (rel.isEmpty() || rel.equals("alternate", ignoreCase = true))) {
                            webLink = href
                        }
                    }
                }
            }

            override fun characters(ch: CharArray?, start: Int, length: Int) {
                if (ch != null && length > 0) {
                    buf.append(ch, start, length)
                }
            }

            override fun endElement(uri: String?, localName: String?, qName: String?) {
                val tag = (localName?.takeIf { it.isNotEmpty() } ?: qName?.substringAfter(':') ?: "").lowercase(Locale.ROOT)
                val text = buf.toString().trim()
                if (!inEntry) {
                    if (tag == "updated" && feedUpdated.isEmpty() && text.isNotEmpty()) {
                        feedUpdated = text
                    }
                    buf.setLength(0)
                    return
                }

                when (tag) {
                    "identifier" -> if (text.isNotEmpty()) identifier = text
                    "title" -> if (text.isNotEmpty()) title = text
                    "event" -> if (text.isNotEmpty()) event = text
                    "areadesc" -> if (text.isNotEmpty()) areaDesc = text
                    "severity" -> if (text.isNotEmpty()) severity = text
                    "status" -> if (text.isNotEmpty()) status = text
                    "message_type", "msgtype" -> if (text.isNotEmpty()) msgType = text
                    "responsetype" -> if (text.isNotEmpty()) responseType = text
                    "references" -> if (text.isNotEmpty()) references = text
                    "sent" -> if (text.isNotEmpty()) sentIso = text
                    "updated" -> if (text.isNotEmpty()) updatedIso = text
                    "onset" -> if (text.isNotEmpty()) onsetIso = text
                    "expires" -> if (text.isNotEmpty()) expiresIso = text
                    "polygon" -> if (text.isNotEmpty()) polygons += text
                    "entry" -> {
                        entries += RawEntry(
                            identifier = identifier,
                            title = title,
                            event = event,
                            areaDesc = areaDesc,
                            severity = severity,
                            status = status,
                            msgType = msgType,
                            responseType = responseType,
                            references = references,
                            sentIso = sentIso,
                            updatedIso = updatedIso,
                            onsetIso = onsetIso,
                            expiresIso = expiresIso,
                            polygonsRaw = polygons.toList(),
                            webLink = webLink,
                            capXmlUrl = capXmlUrl
                        )
                        inEntry = false
                    }
                }
                buf.setLength(0)
            }
        }

        val parser = createSafeSaxParser()
        val inputSource = InputSource(stream).apply { encoding = "UTF-8" }
        parser.parse(inputSource, handler)

        val validPolygonCount = entries.count { it.parsedPolygons.isNotEmpty() }
        return ParsedAtomFeed(
            feedUpdatedIso = feedUpdated,
            feedUpdatedEpochSec = parseIsoToEpochSec(feedUpdated),
            entries = entries,
            validPolygonEntryCount = validPolygonCount
        )
    }

    /**
     * Parses a linked CAP detail XML document (prefers German `<language>de</language>` info block).
     */
    fun parseCapDetailXml(xml: String): CapDetailInfo? =
        parseCapDetailXml(ByteArrayInputStream(xml.toByteArray(StandardCharsets.UTF_8)))

    fun parseCapDetailXml(stream: InputStream): CapDetailInfo? {
        data class InfoBlock(
            var language: String = "",
            var headline: String = "",
            var description: String = "",
            var instruction: String = "",
            var severity: String = "",
            var awarenessLevel: String = "",
            var responseType: String = "",
            var onsetIso: String = "",
            var expiresIso: String = "",
            var webUrl: String = ""
        )

        var identifier = ""
        var status = ""
        var msgType = ""
        var references = ""
        var sentIso = ""
        val infos = mutableListOf<InfoBlock>()

        val handler = object : DefaultHandler() {
            var inInfo = false
            var inParameter = false
            var paramName = ""
            var paramValue = ""
            var currentInfo: InfoBlock? = null
            val buf = StringBuilder()

            override fun resolveEntity(publicId: String?, systemId: String?): InputSource =
                emptyEntityResolver.resolveEntity(publicId, systemId)

            override fun startElement(uri: String?, localName: String?, qName: String?, attributes: Attributes?) {
                val tag = (localName?.takeIf { it.isNotEmpty() } ?: qName?.substringAfter(':') ?: "").lowercase(Locale.ROOT)
                buf.setLength(0)
                when (tag) {
                    "info" -> {
                        inInfo = true
                        currentInfo = InfoBlock()
                    }
                    "parameter" -> if (inInfo) {
                        inParameter = true
                        paramName = ""
                        paramValue = ""
                    }
                }
            }

            override fun characters(ch: CharArray?, start: Int, length: Int) {
                if (ch != null && length > 0) buf.append(ch, start, length)
            }

            override fun endElement(uri: String?, localName: String?, qName: String?) {
                val tag = (localName?.takeIf { it.isNotEmpty() } ?: qName?.substringAfter(':') ?: "").lowercase(Locale.ROOT)
                val text = buf.toString().trim()
                if (!inInfo) {
                    when (tag) {
                        "identifier" -> if (text.isNotEmpty()) identifier = text
                        "status" -> if (text.isNotEmpty()) status = text
                        "msgtype" -> if (text.isNotEmpty()) msgType = text
                        "references" -> if (text.isNotEmpty()) references = text
                        "sent" -> if (text.isNotEmpty()) sentIso = text
                    }
                } else {
                    val info = currentInfo
                    if (inParameter) {
                        when (tag) {
                            "valuename" -> paramName = text
                            "value" -> paramValue = text
                            "parameter" -> {
                                if (paramName.equals("awareness_level", ignoreCase = true) && info != null) {
                                    info.awarenessLevel = paramValue
                                }
                                inParameter = false
                            }
                        }
                    } else if (info != null) {
                        when (tag) {
                            "language" -> info.language = text
                            "headline" -> info.headline = text
                            "description" -> info.description = text
                            "instruction" -> info.instruction = text
                            "severity" -> info.severity = text
                            "responsetype" -> info.responseType = text
                            "onset" -> info.onsetIso = text
                            "expires" -> info.expiresIso = text
                            "web" -> info.webUrl = text
                            "info" -> {
                                infos += info
                                currentInfo = null
                                inInfo = false
                            }
                        }
                    }
                }
                buf.setLength(0)
            }
        }

        val parser = createSafeSaxParser()
        val inputSource = InputSource(stream).apply { encoding = "UTF-8" }
        parser.parse(inputSource, handler)

        val chosen = infos.firstOrNull { it.language.lowercase(Locale.ROOT).startsWith("de") }
            ?: infos.firstOrNull { it.language.lowercase(Locale.ROOT).startsWith("en") }
            ?: infos.firstOrNull()

        return CapDetailInfo(
            identifier = identifier,
            status = status,
            msgType = msgType,
            references = references,
            sentIso = sentIso,
            headline = chosen?.headline.orEmpty(),
            description = chosen?.description.orEmpty(),
            instruction = chosen?.instruction.orEmpty(),
            severity = chosen?.severity.orEmpty(),
            awarenessLevel = chosen?.awarenessLevel.orEmpty(),
            responseType = chosen?.responseType.orEmpty(),
            onsetIso = chosen?.onsetIso.orEmpty(),
            expiresIso = chosen?.expiresIso.orEmpty(),
            webUrl = chosen?.webUrl.orEmpty()
        )
    }

    /**
     * Returns raw Atom entries whose polygon contains (lat, lon) and are not obviously expired,
     * so the network client only fetches CAP detail XMLs for candidate warnings (saving bandwidth).
     */
    fun findCandidateEntriesForPoint(
        feed: ParsedAtomFeed,
        lat: Double,
        lon: Double,
        nowEpochSec: Long
    ): List<RawEntry> {
        return feed.entries.filter { entry ->
            val exp = parseIsoToEpochSec(entry.expiresIso)
            if (exp != null && exp <= nowEpochSec) return@filter false
            entry.parsedPolygons.any { poly -> isPointInPolygon(lat, lon, poly) }
        }
    }

    /**
     * Evaluates a parsed MeteoAlarm Atom feed for a single coordinate (lat, lon).
     * Strictly applies:
     *  - feed timestamp presence & freshness gate (<= maxFeedAgeSec)
     *  - polygon validity gate (unmappable -> WarningFeedResult.NoData)
     *  - expired filtering (expires <= now)
     *  - cancelled / AllClear filtering (status != Actual, msgType == Cancel, responseType == AllClear)
     *  - superseded / replaced filtering (via CAP references & duplicate identifiers & matching newer Cancel/AllClear)
     */
    fun evaluateFeedForLocation(
        feed: ParsedAtomFeed,
        lat: Double,
        lon: Double,
        nowEpochSec: Long,
        capDetailsByUrl: Map<String, CapDetailInfo> = emptyMap(),
        maxFeedAgeSec: Long = MAX_FEED_AGE_SECONDS,
        displayZoneId: ZoneId = zurichZone
    ): WarningFeedResult {
        val updatedEpoch = feed.feedUpdatedEpochSec
            ?: return WarningFeedResult.NoData(
                reason = "MeteoAlarm-Feed ohne gültigen Zeitstempel.",
                source = SOURCE_LABEL,
                disclaimer = ALARM_DISCLAIMER,
                delayNotice = DELAY_NOTICE
            )

        val ageSec = nowEpochSec - updatedEpoch
        if (ageSec > maxFeedAgeSec) {
            val ageMin = (ageSec / 60L).coerceAtLeast(1L)
            return WarningFeedResult.NoData(
                reason = "MeteoAlarm-Feed veraltet ($ageMin Min. alt, Limit ${maxFeedAgeSec / 60L} Min.).",
                source = SOURCE_LABEL,
                disclaimer = ALARM_DISCLAIMER,
                delayNotice = DELAY_NOTICE
            )
        }

        if (feed.entries.isNotEmpty() && feed.validPolygonEntryCount == 0) {
            return WarningFeedResult.NoData(
                reason = "Warngebiete im Feed nicht zuordenbar (keine gültigen Polygone).",
                source = SOURCE_LABEL,
                disclaimer = ALARM_DISCLAIMER,
                delayNotice = DELAY_NOTICE
            )
        }

        // Gather all superseded/cancelled identifiers from ALL entries + loaded CAP details
        val supersededIds = mutableSetOf<String>()
        data class CancellationEvent(val areaDescLower: String, val eventLower: String, val sentEpoch: Long)
        val areaCancellations = mutableListOf<CancellationEvent>()

        for (entry in feed.entries) {
            val detail = capDetailsByUrl[entry.capXmlUrl]
            val msgType = detail?.msgType?.takeIf { it.isNotBlank() } ?: entry.msgType
            val responseType = detail?.responseType?.takeIf { it.isNotBlank() } ?: entry.responseType
            val refs = buildString {
                if (entry.references.isNotBlank()) append(entry.references).append(' ')
                if (detail != null && detail.references.isNotBlank()) append(detail.references)
            }
            val isCancel = msgType.equals("Cancel", ignoreCase = true) ||
                responseType.equals("AllClear", ignoreCase = true)
            val isUpdate = msgType.equals("Update", ignoreCase = true)
            if (isCancel || isUpdate) {
                supersededIds += extractReferencedIdentifiers(refs)
            }
            if (isCancel && entry.areaDesc.isNotBlank() && entry.event.isNotBlank()) {
                val sent = parseIsoToEpochSec(detail?.sentIso?.ifBlank { entry.sentIso })
                    ?: parseIsoToEpochSec(entry.updatedIso)
                    ?: 0L
                areaCancellations += CancellationEvent(
                    areaDescLower = entry.areaDesc.trim().lowercase(Locale.ROOT),
                    eventLower = entry.event.trim().lowercase(Locale.ROOT),
                    sentEpoch = sent
                )
            }
        }

        // Deduplicate by identifier keeping the newest sent/updated entry
        val newestByIdentifier = mutableMapOf<String, Pair<RawEntry, Long>>()
        val unkeyedEntries = mutableListOf<RawEntry>()
        for (entry in feed.entries) {
            val detail = capDetailsByUrl[entry.capXmlUrl]
            val id = detail?.identifier?.takeIf { it.isNotBlank() } ?: entry.identifier.trim()
            val sentEpoch = parseIsoToEpochSec(detail?.sentIso?.ifBlank { entry.sentIso })
                ?: parseIsoToEpochSec(entry.updatedIso)
                ?: 0L
            if (id.isEmpty()) {
                unkeyedEntries += entry
            } else {
                val prev = newestByIdentifier[id]
                if (prev == null || sentEpoch >= prev.second) {
                    newestByIdentifier[id] = entry to sentEpoch
                }
            }
        }
        val deduplicatedEntries = newestByIdentifier.values.map { it.first } + unkeyedEntries

        val activeItems = mutableListOf<Pair<Int, LiveWarningItem>>()
        var unmappableMatchWarning = false

        for (entry in deduplicatedEntries) {
            val polys = entry.parsedPolygons
            if (polys.isEmpty()) {
                if (entry.polygonsRaw.isEmpty()) {
                    unmappableMatchWarning = true
                }
                continue
            }
            val inside = polys.any { isPointInPolygon(lat, lon, it) }
            if (!inside) continue

            val detail = capDetailsByUrl[entry.capXmlUrl]
            val id = detail?.identifier?.takeIf { it.isNotBlank() } ?: entry.identifier.trim()
            if (id.isNotEmpty() && id in supersededIds) continue

            val status = (detail?.status?.takeIf { it.isNotBlank() } ?: entry.status).trim()
            if (status.isNotEmpty() && !status.equals("Actual", ignoreCase = true)) continue

            val msgType = (detail?.msgType?.takeIf { it.isNotBlank() } ?: entry.msgType).trim()
            if (msgType.equals("Cancel", ignoreCase = true)) continue

            val responseType = (detail?.responseType?.takeIf { it.isNotBlank() } ?: entry.responseType).trim()
            if (responseType.equals("AllClear", ignoreCase = true)) continue

            val sentIso = detail?.sentIso?.takeIf { it.isNotBlank() }
                ?: entry.sentIso.takeIf { it.isNotBlank() }
                ?: entry.updatedIso
            val sentEpoch = parseIsoToEpochSec(sentIso) ?: 0L

            // Implicit cancel fallback: matching Cancel/AllClear for same area+event with newer/equal sent time
            val cancelledByArea = areaCancellations.any { c ->
                c.areaDescLower == entry.areaDesc.trim().lowercase(Locale.ROOT) &&
                    c.eventLower == entry.event.trim().lowercase(Locale.ROOT) &&
                    c.sentEpoch >= sentEpoch
            }
            if (cancelledByArea) continue

            val expiresIso = detail?.expiresIso?.takeIf { it.isNotBlank() } ?: entry.expiresIso
            val expiresEpoch = parseIsoToEpochSec(expiresIso)
            if (expiresEpoch == null) {
                return WarningFeedResult.NoData(
                    reason = "Warnung ohne gültige Ablaufzeit — nicht sicher auswertbar.",
                    source = SOURCE_LABEL,
                    disclaimer = ALARM_DISCLAIMER,
                    delayNotice = DELAY_NOTICE
                )
            }
            if (expiresEpoch <= nowEpochSec) continue

            val onsetIso = detail?.onsetIso?.takeIf { it.isNotBlank() } ?: entry.onsetIso
            val rawSeverity = detail?.severity?.takeIf { it.isNotBlank() } ?: entry.severity
            val awareness = detail?.awarenessLevel.orEmpty()
            val headline = detail?.headline?.takeIf { it.isNotBlank() }
                ?: entry.event.takeIf { it.isNotBlank() }
                ?: entry.title.takeIf { it.isNotBlank() }
                ?: "Amtliche Wetterwarnung"
            val description = detail?.description.orEmpty()
            val instruction = detail?.instruction.orEmpty()
            val link = sanitizeHttpsUrl(entry.webLink.ifBlank { detail?.webUrl })

            val item = LiveWarningItem(
                headline = headline,
                description = description,
                severity = formatSeverityDe(rawSeverity, awareness),
                areaName = entry.areaDesc,
                effectiveIso = onsetIso,
                expiresIso = expiresIso,
                source = SOURCE_LABEL,
                sentIso = sentIso,
                linkUrl = link,
                severityLevel = rawSeverity,
                instruction = instruction
            )
            activeItems += severityRank(rawSeverity) to item
        }

        // If all feed entries had zero valid polygons we already returned NoData;
        // if active list is empty and some entries lacked polygons completely, surface honest NoData.
        if (activeItems.isEmpty() && unmappableMatchWarning) {
            return WarningFeedResult.NoData(
                reason = "Warngebiete im Feed teilweise ohne Polygon — keine sichere Zuordnung möglich.",
                source = SOURCE_LABEL,
                disclaimer = ALARM_DISCLAIMER,
                delayNotice = DELAY_NOTICE
            )
        }

        val standHhMm = Instant.ofEpochSecond(updatedEpoch)
            .atZone(displayZoneId)
            .format(standTimeFmt)

        if (activeItems.isEmpty()) {
            return WarningFeedResult.VerifiedClear(
                source = SOURCE_LABEL,
                fetchedAtEpochSec = updatedEpoch,
                customMessage = "Keine Warnung gemeldet (Stand $standHhMm)",
                delayNotice = DELAY_NOTICE,
                disclaimer = ALARM_DISCLAIMER,
                feedUpdatedEpochSec = updatedEpoch
            )
        }

        val sorted = activeItems
            .sortedWith(
                compareByDescending<Pair<Int, LiveWarningItem>> { it.first }
                    .thenBy { parseIsoToEpochSec(it.second.effectiveIso) ?: Long.MAX_VALUE }
            )
            .map { it.second }

        return WarningFeedResult.Active(
            source = SOURCE_LABEL,
            alerts = sorted,
            fetchedAtEpochSec = updatedEpoch,
            delayNotice = DELAY_NOTICE,
            disclaimer = ALARM_DISCLAIMER,
            feedUpdatedEpochSec = updatedEpoch
        )
    }
}
