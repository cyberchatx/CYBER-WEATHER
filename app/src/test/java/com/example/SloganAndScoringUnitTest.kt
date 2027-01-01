package com.example

import com.example.data.engine.ScoringEngine
import com.example.data.model.PreviousRunSample
import com.example.data.model.Region
import com.example.data.model.SloganEvaluation
import com.example.data.model.StationRegistry
import com.example.data.model.VerificationConfig
import com.example.data.model.WeatherMetric
import com.example.data.model.WeatherModelSpec
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SloganAndScoringUnitTest {

    private fun fullContinents(count: Int = ScoringEngine.MIN_CONTINENT_SAMPLES): Map<Region, Int> =
        Region.entries.associateWith { count }

    private fun validAuditConfig(
        confirmed: Boolean = true,
        reportUrl: String = "https://audit.example.org/cyber-weather-2027.pdf",
        auditor: String = "TÜV / Meteo Audit Lab",
        dateIso: String = "2027-01-01",
        leaderMae: Double = 1.80,
        leaderName: String = "GlobalBench"
    ) = VerificationConfig(
        independentAuditConfirmed = confirmed,
        auditReportUrl = reportUrl,
        auditorName = auditor,
        auditConfirmedDateIso = dateIso,
        leadingProviderMaeTemp = leaderMae,
        leadingProviderName = leaderName
    )

    @Test
    fun `station registry has 20 airports - 10 Europe and 10 across all other continents`() {
        val all = StationRegistry.stations20
        assertEquals(20, all.size)
        assertEquals(10, all.count { it.isEurope })
        assertEquals(10, all.count { !it.isEurope })
        val coveredRegions = all.map { it.region }.toSet()
        assertEquals(Region.entries.toSet(), coveredRegions)
    }

    @Test
    fun `slogan appears ONLY when all 4 conditions hold`() {
        val eval = ScoringEngine.evaluateSloganGate(
            dataSpanDays = 366.0,
            continentSampleCounts = fullContinents(150),
            ourTempMae = 1.10,
            ourTempErrorStdDev = 0.8,
            pairedSampleCount = 500,
            verificationConfig = validAuditConfig(leaderMae = 1.80)
        )
        assertTrue(eval.canShowWorldBestSlogan)
        assertEquals(SloganEvaluation.SLOGAN_WORLD_BEST, eval.headlineText)
        assertTrue(eval.blockers.isEmpty())
    }

    @Test
    fun `slogan never appears with less than 12 months data`() {
        val eval = ScoringEngine.evaluateSloganGate(
            dataSpanDays = 364.9,
            continentSampleCounts = fullContinents(200),
            ourTempMae = 1.0,
            ourTempErrorStdDev = 0.7,
            pairedSampleCount = 500,
            verificationConfig = validAuditConfig(leaderMae = 1.8)
        )
        assertFalse(eval.canShowWorldBestSlogan)
        assertEquals(SloganEvaluation.SLOGAN_MEASURING, eval.headlineText)
        assertFalse(eval.hasTwelveMonthsData)
    }

    @Test
    fun `slogan never appears when any continent lacks coverage`() {
        val missingOceania = fullContinents(200).toMutableMap().apply {
            put(Region.OCEANIA, ScoringEngine.MIN_CONTINENT_SAMPLES - 1)
        }
        val eval = ScoringEngine.evaluateSloganGate(
            dataSpanDays = 400.0,
            continentSampleCounts = missingOceania,
            ourTempMae = 1.0,
            ourTempErrorStdDev = 0.7,
            pairedSampleCount = 500,
            verificationConfig = validAuditConfig(leaderMae = 1.8)
        )
        assertFalse(eval.canShowWorldBestSlogan)
        assertEquals(SloganEvaluation.SLOGAN_MEASURING, eval.headlineText)
        assertTrue(Region.OCEANIA in eval.missingContinents)
    }

    @Test
    fun `slogan automatically removed when statistical lead is lost`() {
        val eval = ScoringEngine.evaluateSloganGate(
            dataSpanDays = 400.0,
            continentSampleCounts = fullContinents(200),
            ourTempMae = 1.85,
            ourTempErrorStdDev = 0.5,
            pairedSampleCount = 500,
            verificationConfig = validAuditConfig(leaderMae = 1.80)
        )
        assertFalse(eval.canShowWorldBestSlogan)
        assertEquals(SloganEvaluation.SLOGAN_MEASURING, eval.headlineText)
        assertFalse(eval.statisticallyAheadOfLeaders)
    }

    @Test
    fun `slogan never appears when lead is within 95 percent confidence interval`() {
        val eval = ScoringEngine.evaluateSloganGate(
            dataSpanDays = 400.0,
            continentSampleCounts = fullContinents(200),
            ourTempMae = 1.75,
            ourTempErrorStdDev = 2.0,
            pairedSampleCount = 36, // CI margin ~0.65C > 0.05C lead
            verificationConfig = validAuditConfig(leaderMae = 1.80)
        )
        assertFalse(eval.canShowWorldBestSlogan)
        assertEquals(SloganEvaluation.SLOGAN_MEASURING, eval.headlineText)
        assertFalse(eval.statisticallyAheadOfLeaders)
    }

    @Test
    fun `slogan never appears without valid HTTPS independent audit confirmation`() {
        val cases = listOf(
            validAuditConfig(confirmed = false),
            validAuditConfig(reportUrl = "http://insecure.example.org/report.pdf"),
            validAuditConfig(reportUrl = ""),
            validAuditConfig(auditor = ""),
            validAuditConfig(dateIso = "")
        )
        for (cfg in cases) {
            val eval = ScoringEngine.evaluateSloganGate(
                dataSpanDays = 400.0,
                continentSampleCounts = fullContinents(200),
                ourTempMae = 1.0,
                ourTempErrorStdDev = 0.5,
                pairedSampleCount = 500,
                verificationConfig = cfg
            )
            assertFalse("Expected slogan blocked for config: $cfg", eval.canShowWorldBestSlogan)
            assertEquals(SloganEvaluation.SLOGAN_MEASURING, eval.headlineText)
        }
    }

    @Test
    fun `mix is blocked when it fails to beat best single model on unseen holdout data`() {
        val baseEpoch = 1700000000L
        // Model A is nearly perfect; Model B is noisy and biased in the opposite direction on holdout
        val perfect = (0 until 30).map { i ->
            PreviousRunSample(
                validEpochSec = baseEpoch + i * 3600L,
                observedTempC = 10.0 + (i % 5),
                forecastTempC = 10.05 + (i % 5),
                observedWindKmh = 10.0,
                forecastWindKmh = 10.0,
                observedPrecipMm = 0.0,
                forecastPrecipMm = 0.0
            )
        }
        val noisy = (0 until 30).map { i ->
            val err = if (i < 18) 1.0 else -6.0
            PreviousRunSample(
                validEpochSec = baseEpoch + i * 3600L,
                observedTempC = 10.0 + (i % 5),
                forecastTempC = 10.0 + (i % 5) + err,
                observedWindKmh = 10.0,
                forecastWindKmh = 10.0,
                observedPrecipMm = 0.0,
                forecastPrecipMm = 0.0
            )
        }
        val res = ScoringEngine.evaluateBucket(
            scopeId = "LSZH",
            region = Region.EUROPE,
            metric = WeatherMetric.TEMPERATURE,
            leadBucketHours = 24,
            samplesByModel = mapOf(
                WeatherModelSpec.ECMWF_IFS to perfect,
                WeatherModelSpec.GFS_GLOBAL to noisy
            )
        )
        assertEquals(WeatherModelSpec.ECMWF_IFS, res.bestSingleModel)
        assertFalse(res.mixBeatsBestSingle)
    }

    @Test
    fun `brier score and false alarm rate match exact math`() {
        val brier = ScoringEngine.computeBrierScore(
            forecastMm = listOf(0.0, 6.0),
            observedMm = listOf(0.0, 3.0)
        )
        // p(0.0)=0.05 -> (0.05-0)^2 = 0.0025; p(6.0)=0.96 -> (0.96-1)^2 = 0.0016; avg = 0.00205
        assertEquals(0.00205, brier, 0.0001)

        val far = ScoringEngine.computeFalseAlarmRate(
            forecastMm = listOf(1.0, 2.0, 0.0),
            observedMm = listOf(0.0, 1.5, 0.0)
        )
        // 2 alarms (1.0, 2.0), 1 false alarm (1.0 vs obs 0.0) -> 0.5
        assertEquals(0.5, far, 0.0001)
    }
}
