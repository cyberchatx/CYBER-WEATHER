package com.example

import com.example.data.model.WarningFeedResult
import com.example.data.network.MeteoAlarmParser
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.Instant
import java.time.ZoneId

/**
 * Unit tests for official CH/LI MeteoAlarm Atom & CAP parsing.
 * Synthetic XML test fixtures live STRICTLY inside this test file — never in app/src/main.
 */
class MeteoAlarmParserTest {

    // Simple square polygon covering Zurich test area (lat 47.0..48.0, lon 8.0..9.0)
    private val zurichPoly = "47.0,8.0 47.0,9.0 48.0,9.0 48.0,8.0 47.0,8.0"
    private val nowEpoch = Instant.parse("2027-01-01T19:20:00Z").epochSecond

    private fun buildFeed(
        feedUpdated: String = "2027-01-01T19:05:00Z",
        entriesXml: String
    ): String = (
        """<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:cap="urn:oasis:names:tc:emergency:cap:1.2">
  <title>MeteoAlarm - Alerting Europe for Extreme Weather</title>
  <updated>$feedUpdated</updated>
  $entriesXml
</feed>"""
        ).trim()

    private fun entry(
        id: String,
        event: String = "Strong gale",
        areaDesc: String = "Effretikon",
        severity: String = "Severe",
        status: String = "Actual",
        msgType: String = "Alert",
        responseType: String = "",
        references: String = "",
        sent: String = "2027-01-01T10:00:00+00:00",
        onset: String = "2027-01-01T11:00:00+00:00",
        expires: String = "2027-01-02T07:00:00+00:00",
        polygon: String = zurichPoly,
        webHref: String = "https://meteoalarm.org?polygon=test-uuid,0,0,0",
        capHref: String = "https://feeds.meteoalarm.org/api/v1/warnings/feeds-switzerland/test-uuid"
    ): String = """
        <entry>
          <id>$id</id>
          <updated>$sent</updated>
          <title>$event</title>
          <link rel="alternate" href="$webHref" />
          <link rel="related" type="application/cap+xml" href="$capHref" />
          <cap:identifier>$id</cap:identifier>
          <cap:event>$event</cap:event>
          <cap:areaDesc>$areaDesc</cap:areaDesc>
          <cap:severity>$severity</cap:severity>
          <cap:status>$status</cap:status>
          <cap:message_type>$msgType</cap:message_type>
          ${if (responseType.isNotBlank()) "<cap:responseType>$responseType</cap:responseType>" else ""}
          ${if (references.isNotBlank()) "<cap:references>$references</cap:references>" else ""}
          <cap:sent>$sent</cap:sent>
          <cap:onset>$onset</cap:onset>
          <cap:expires>$expires</cap:expires>
          ${if (polygon.isNotBlank()) "<cap:polygon>$polygon</cap:polygon>" else ""}
        </entry>
    """.trimIndent()

    @Test
    fun insidePolygon_returnsActiveWarningWithRequiredAttributionAndNotices() {
        val feedXml = buildFeed(entriesXml = entry(id = "ch.alert.1"))
        val feed = MeteoAlarmParser.parseAtomFeed(feedXml)
        val capXml = """
            <?xml version="1.0" encoding="utf-8"?>
            <alert xmlns="urn:oasis:names:tc:emergency:cap:1.2">
              <identifier>ch.alert.1</identifier>
              <sent>2027-01-01T11:00:00+01:00</sent>
              <status>Actual</status>
              <msgType>Alert</msgType>
              <info>
                <language>en</language>
                <headline>Strong gale</headline>
                <description>English text</description>
                <severity>Severe</severity>
              </info>
              <info>
                <language>de</language>
                <headline>Starke Windböen</headline>
                <description>Starker Wind im Testgebiet.</description>
                <instruction>Lose Gegenstände sichern.</instruction>
                <severity>Severe</severity>
                <parameter>
                  <valueName>awareness_level</valueName>
                  <value>3; orange; Severe</value>
                </parameter>
              </info>
            </alert>
        """.trimIndent()
        val capDetail = MeteoAlarmParser.parseCapDetailXml(capXml)!!
        val result = MeteoAlarmParser.evaluateFeedForLocation(
            feed = feed,
            lat = 47.4582,
            lon = 8.5555,
            nowEpochSec = nowEpoch,
            capDetailsByUrl = mapOf(
                "https://feeds.meteoalarm.org/api/v1/warnings/feeds-switzerland/test-uuid" to capDetail
            )
        )

        assertTrue(result is WarningFeedResult.Active)
        val active = result as WarningFeedResult.Active
        assertEquals("MeteoSchweiz via MeteoAlarm", active.source)
        assertEquals(1, active.alerts.size)
        val alert = active.alerts.first()
        assertEquals("Starke Windböen", alert.headline)
        assertEquals("Starker Wind im Testgebiet.", alert.description)
        assertEquals("Lose Gegenstände sichern.", alert.instruction)
        assertTrue(alert.severity.contains("Stufe 3"))
        assertEquals("Effretikon", alert.areaName)
        assertEquals("https://meteoalarm.org?polygon=test-uuid,0,0,0", alert.linkUrl)
        assertTrue(active.delayNotice!!.contains("www.meteoalarm.org"))
        assertEquals("Kein Alarmdienst. Für Alarme MeteoSchweiz-App oder Alertswiss nutzen", active.disclaimer)
    }

    @Test
    fun outsidePolygon_returnsVerifiedClearWithStandTimeAndNotices() {
        val feedXml = buildFeed(
            feedUpdated = "2027-01-01T19:05:22Z", // 20:05 CET (Europe/Zurich)
            entriesXml = entry(id = "ch.alert.1")
        )
        val feed = MeteoAlarmParser.parseAtomFeed(feedXml)
        val result = MeteoAlarmParser.evaluateFeedForLocation(
            feed = feed,
            lat = 46.2381, // Geneva — outside Zurich test polygon
            lon = 6.1090,
            nowEpochSec = nowEpoch,
            displayZoneId = ZoneId.of("Europe/Zurich")
        )

        assertTrue(result is WarningFeedResult.VerifiedClear)
        val clear = result as WarningFeedResult.VerifiedClear
        assertEquals("Keine Warnung gemeldet (Stand 20:05)", clear.customMessage)
        assertEquals("MeteoSchweiz via MeteoAlarm", clear.source)
        assertTrue(clear.delayNotice!!.contains("www.meteoalarm.org"))
        assertEquals("Kein Alarmdienst. Für Alarme MeteoSchweiz-App oder Alertswiss nutzen", clear.disclaimer)
    }

    @Test
    fun expiredWarning_isFilteredOut() {
        val feedXml = buildFeed(
            entriesXml = entry(
                id = "ch.expired.1",
                onset = "2026-12-31T08:00:00+00:00",
                expires = "2026-12-31T16:05:00+00:00"
            )
        )
        val feed = MeteoAlarmParser.parseAtomFeed(feedXml)
        val result = MeteoAlarmParser.evaluateFeedForLocation(feed, 47.4582, 8.5555, nowEpoch)
        assertTrue(result is WarningFeedResult.VerifiedClear)
        assertEquals(
            "Keine Warnung gemeldet (Stand 20:05)",
            (result as WarningFeedResult.VerifiedClear).customMessage
        )
    }

    @Test
    fun cancelledAndSupersededWarnings_areFilteredOut() {
        val entries = listOf(
            // Original alert superseded by Update referencing ch.orig.1
            entry(id = "ch.orig.1", event = "Old storm", sent = "2027-01-01T08:00:00+00:00"),
            entry(
                id = "ch.upd.1",
                event = "Updated storm",
                msgType = "Update",
                references = "meteoalarm.cap@meteoswiss.ch,ch.orig.1,2027-01-01T08:00:00+00:00",
                sent = "2027-01-01T12:00:00+00:00"
            ),
            // Alert cancelled explicitly by Cancel referencing ch.tocancel.1
            entry(id = "ch.tocancel.1", event = "Ice", sent = "2027-01-01T09:00:00+00:00"),
            entry(
                id = "ch.cancel.1",
                event = "Ice",
                msgType = "Cancel",
                references = "meteoalarm.cap@meteoswiss.ch,ch.tocancel.1,2027-01-01T09:00:00+00:00",
                sent = "2027-01-01T13:00:00+00:00"
            ),
            // AllClear entry
            entry(
                id = "ch.allclear.1",
                event = "Wind",
                responseType = "AllClear",
                sent = "2027-01-01T14:00:00+00:00"
            ),
            // Non-Actual status entry
            entry(
                id = "ch.test.1",
                event = "Test alert",
                status = "Test",
                sent = "2027-01-01T15:00:00+00:00"
            )
        ).joinToString("\n")

        val feed = MeteoAlarmParser.parseAtomFeed(buildFeed(entriesXml = entries))
        val result = MeteoAlarmParser.evaluateFeedForLocation(feed, 47.4582, 8.5555, nowEpoch)

        assertTrue(result is WarningFeedResult.Active)
        val active = result as WarningFeedResult.Active
        assertEquals(1, active.alerts.size)
        assertEquals("Updated storm", active.alerts.first().headline)
    }

    @Test
    fun staleFeedOrMissingTimestampOrUnmappablePolygon_returnsNoData() {
        // 1. Stale feed (2 hours old)
        val staleFeed = MeteoAlarmParser.parseAtomFeed(
            buildFeed(feedUpdated = "2027-01-01T17:00:00Z", entriesXml = entry(id = "ch.1"))
        )
        val staleRes = MeteoAlarmParser.evaluateFeedForLocation(staleFeed, 47.4582, 8.5555, nowEpoch)
        assertTrue(staleRes is WarningFeedResult.NoData)
        assertEquals(
            "Kein Alarmdienst. Für Alarme MeteoSchweiz-App oder Alertswiss nutzen",
            (staleRes as WarningFeedResult.NoData).disclaimer
        )

        // 2. Missing updated timestamp
        val noTsFeed = MeteoAlarmParser.parseAtomFeed(
            buildFeed(feedUpdated = "", entriesXml = entry(id = "ch.1"))
        )
        assertTrue(
            MeteoAlarmParser.evaluateFeedForLocation(noTsFeed, 47.4582, 8.5555, nowEpoch)
                is WarningFeedResult.NoData
        )

        // 3. Unmappable entry (no polygon)
        val noPolyFeed = MeteoAlarmParser.parseAtomFeed(
            buildFeed(entriesXml = entry(id = "ch.1", polygon = ""))
        )
        assertTrue(
            MeteoAlarmParser.evaluateFeedForLocation(noPolyFeed, 47.4582, 8.5555, nowEpoch)
                is WarningFeedResult.NoData
        )
    }

    @Test(expected = org.xml.sax.SAXParseException::class)
    fun malformedXml_throwsAndIsNeverTreatedAsNoWarning() {
        MeteoAlarmParser.parseAtomFeed("<feed><entry><unclosed>")
    }

    @Test
    fun pointInPolygon_handlesInsideOutsideAndEdge() {
        val poly = MeteoAlarmParser.parsePolygon(zurichPoly)
        assertTrue(MeteoAlarmParser.isPointInPolygon(47.5, 8.5, poly))
        assertTrue(MeteoAlarmParser.isPointInPolygon(47.0, 8.5, poly)) // boundary
        assertFalse(MeteoAlarmParser.isPointInPolygon(46.2, 6.1, poly))
    }
}
