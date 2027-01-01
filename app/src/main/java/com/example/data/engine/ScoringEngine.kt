package com.example.data.engine

import com.example.data.model.BlendedValueEstimate
import com.example.data.model.BucketEvaluationResult
import com.example.data.model.ComputedModelScore
import com.example.data.model.ModelSourceBasis
import com.example.data.model.PreviousRunSample
import com.example.data.model.Region
import com.example.data.model.SloganEvaluation
import com.example.data.model.VerificationConfig
import com.example.data.model.WeatherMetric
import com.example.data.model.WeatherModelSpec
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.pow
import kotlin.math.sqrt

/**
 * Pure statistical scoring, bias correction, out-of-sample gating, and slogan verification engine.
 * Zero mock data. Zero AI estimation. Every decision is mathematically reproducible.
 */
object ScoringEngine {

    private const val MIN_TOTAL_SAMPLES_FOR_SPLIT = 10
    private const val TRAIN_FRACTION = 0.60
    private const val RAIN_THRESHOLD_MM = 0.1
    private const val RAIN_ALARM_MM = 0.2
    const val MIN_CONTINENT_SAMPLES = 100
    const val MIN_DATA_SPAN_DAYS = 365.0
    private const val Z_95 = 1.96

    /**
     * Evaluates all available models for a given scope (station or region), metric, and lead bucket
     * using strict chronological 60/40 train/holdout split.
     *
     * Mix is enabled (`mixBeatsBestSingle = true`) ONLY if the bias-corrected weighted mix strictly
     * achieves a lower error than the best single bias-corrected model on UNSEEN holdout timestamps.
     */
    fun evaluateBucket(
        scopeId: String,
        region: Region,
        metric: WeatherMetric,
        leadBucketHours: Int,
        samplesByModel: Map<WeatherModelSpec, List<PreviousRunSample>>,
        sourceBasis: ModelSourceBasis = ModelSourceBasis.PREVIOUS_RUNS_API
    ): BucketEvaluationResult {
        // Build valid aligned sample maps per model
        val validByModel = samplesByModel.mapValues { (_, list) ->
            list.mapNotNull { s ->
                val obs = when (metric) {
                    WeatherMetric.TEMPERATURE -> s.observedTempC
                    WeatherMetric.WIND -> s.observedWindKmh
                    WeatherMetric.RAIN -> s.observedPrecipMm
                }
                val fc = when (metric) {
                    WeatherMetric.TEMPERATURE -> s.forecastTempC
                    WeatherMetric.WIND -> s.forecastWindKmh
                    WeatherMetric.RAIN -> s.forecastPrecipMm
                }
                if (obs != null && fc != null && obs.isFinite() && fc.isFinite()) {
                    Triple(s.validEpochSec, obs, fc)
                } else null
            }.sortedBy { it.first }
        }.filterValues { it.size >= MIN_TOTAL_SAMPLES_FOR_SPLIT }

        if (validByModel.isEmpty()) {
            return BucketEvaluationResult(
                scopeId = scopeId,
                region = region,
                metric = metric,
                leadBucketHours = leadBucketHours,
                modelScores = emptyList(),
                bestSingleModel = null,
                mixBeatsBestSingle = false,
                outOfSampleBestSingleError = null,
                outOfSampleMixError = null,
                outOfSampleMargin = null,
                outOfSampleSampleCount = 0,
                sourceBasis = sourceBasis
            )
        }

        // Chronological split on union of timestamps
        val allTimes = validByModel.values.flatten().map { it.first }.distinct().sorted()
        val splitIndex = max(1, (allTimes.size * TRAIN_FRACTION).toInt()).coerceAtMost(allTimes.size - 1)
        val splitEpoch = allTimes[splitIndex]

        // Step 1: Fit bias & inverse-MSE weights ONLY on training partition
        val trainBiasByModel = mutableMapOf<WeatherModelSpec, Double>()
        val trainErrorByModel = mutableMapOf<WeatherModelSpec, Double>()
        val modelAllScores = mutableMapOf<WeatherModelSpec, ComputedModelScore>()

        for ((model, series) in validByModel) {
            val train = series.filter { it.first < splitEpoch }
            if (train.size < 4) continue

            val bias = if (metric == WeatherMetric.RAIN) {
                0.0 // Never apply additive negative bias to precipitation
            } else {
                train.map { it.third - it.second }.average()
            }
            val trainErrors = train.map { (_, obs, fc) ->
                val corr = if (metric == WeatherMetric.RAIN) fc else (fc - bias)
                (corr - obs)
            }
            val trainScore = if (metric == WeatherMetric.RAIN) {
                computeBrierScore(train.map { it.third }, train.map { it.second })
            } else {
                sqrt(trainErrors.map { it * it }.average())
            }

            trainBiasByModel[model] = bias
            trainErrorByModel[model] = trainScore.coerceAtLeast(0.05)

            val allCorrected = series.map { (_, obs, fc) ->
                val corr = if (metric == WeatherMetric.WIND) max(0.0, fc - bias) else if (metric == WeatherMetric.RAIN) fc else (fc - bias)
                obs to corr
            }
            val mae = allCorrected.map { abs(it.second - it.first) }.average()
            val rmse = sqrt(allCorrected.map { (it.second - it.first).pow(2) }.average())
            val brier = if (metric == WeatherMetric.RAIN) {
                computeBrierScore(allCorrected.map { it.second }, allCorrected.map { it.first })
            } else null
            val far = if (metric == WeatherMetric.RAIN) {
                computeFalseAlarmRate(allCorrected.map { it.second }, allCorrected.map { it.first })
            } else null

            modelAllScores[model] = ComputedModelScore(
                model = model,
                metric = metric,
                leadBucketHours = leadBucketHours,
                weight = 0.0, // populated below
                bias = bias,
                mae = mae,
                rmse = rmse,
                brierScore = brier,
                falseAlarmRate = far,
                sampleCount = series.size
            )
        }

        if (trainErrorByModel.isEmpty()) {
            return BucketEvaluationResult(
                scopeId = scopeId,
                region = region,
                metric = metric,
                leadBucketHours = leadBucketHours,
                modelScores = emptyList(),
                bestSingleModel = null,
                mixBeatsBestSingle = false,
                outOfSampleBestSingleError = null,
                outOfSampleMixError = null,
                outOfSampleMargin = null,
                outOfSampleSampleCount = 0,
                sourceBasis = sourceBasis
            )
        }

        // Inverse-square error weighting (stabilized)
        val rawInvWeights = trainErrorByModel.mapValues { (_, err) -> 1.0 / (err * err + 0.01) }
        val weightSum = rawInvWeights.values.sum()
        val weightsByModel = rawInvWeights.mapValues { (_, w) -> if (weightSum > 0.0) w / weightSum else 0.0 }

        val finalScores = modelAllScores.map { (model, score) ->
            score.copy(weight = weightsByModel[model] ?: 0.0)
        }.sortedByDescending { it.weight }

        val bestSingleModel = trainErrorByModel.minByOrNull { it.value }?.key

        // Step 2: Strict UNSEEN holdout validation (timestamps >= splitEpoch)
        val testByTime = mutableMapOf<Long, MutableMap<WeatherModelSpec, Pair<Double, Double>>>()
        for ((model, series) in validByModel) {
            if (model !in weightsByModel) continue
            series.filter { it.first >= splitEpoch }.forEach { (epoch, obs, fc) ->
                testByTime.getOrPut(epoch) { mutableMapOf() }[model] = obs to fc
            }
        }

        val alignedTest = testByTime.values.filter { map ->
            bestSingleModel != null && map.containsKey(bestSingleModel) && map.size >= 2
        }

        if (alignedTest.size < 4 || bestSingleModel == null) {
            return BucketEvaluationResult(
                scopeId = scopeId,
                region = region,
                metric = metric,
                leadBucketHours = leadBucketHours,
                modelScores = finalScores,
                bestSingleModel = bestSingleModel,
                mixBeatsBestSingle = false,
                outOfSampleBestSingleError = null,
                outOfSampleMixError = null,
                outOfSampleMargin = null,
                outOfSampleSampleCount = alignedTest.size,
                sourceBasis = sourceBasis
            )
        }

        val singleErrors = mutableListOf<Double>()
        val mixErrors = mutableListOf<Double>()
        val singleRainFc = mutableListOf<Double>()
        val mixRainFc = mutableListOf<Double>()
        val rainObs = mutableListOf<Double>()

        for (entry in alignedTest) {
            val obs = entry.values.first().first
            val bestRaw = entry[bestSingleModel]!!.second
            val bestBias = trainBiasByModel[bestSingleModel] ?: 0.0
            val bestCorr = when (metric) {
                WeatherMetric.RAIN -> bestRaw
                WeatherMetric.WIND -> max(0.0, bestRaw - bestBias)
                WeatherMetric.TEMPERATURE -> bestRaw - bestBias
            }

            var wSum = 0.0
            var acc = 0.0
            for ((model, pair) in entry) {
                val w = weightsByModel[model] ?: continue
                val b = trainBiasByModel[model] ?: 0.0
                val c = when (metric) {
                    WeatherMetric.RAIN -> pair.second
                    WeatherMetric.WIND -> max(0.0, pair.second - b)
                    WeatherMetric.TEMPERATURE -> pair.second - b
                }
                acc += w * c
                wSum += w
            }
            val mixVal = if (wSum > 0.0) acc / wSum else bestCorr

            if (metric == WeatherMetric.RAIN) {
                singleRainFc += bestCorr
                mixRainFc += mixVal
                rainObs += obs
            } else {
                singleErrors += abs(bestCorr - obs)
                mixErrors += abs(mixVal - obs)
            }
        }

        val oosSingle = if (metric == WeatherMetric.RAIN) {
            computeBrierScore(singleRainFc, rainObs)
        } else {
            singleErrors.average()
        }
        val oosMix = if (metric == WeatherMetric.RAIN) {
            computeBrierScore(mixRainFc, rainObs)
        } else {
            mixErrors.average()
        }

        val margin = oosSingle - oosMix
        val mixBeats = margin > 1e-4 && finalScores.size >= 2

        return BucketEvaluationResult(
            scopeId = scopeId,
            region = region,
            metric = metric,
            leadBucketHours = leadBucketHours,
            modelScores = finalScores,
            bestSingleModel = bestSingleModel,
            mixBeatsBestSingle = mixBeats,
            outOfSampleBestSingleError = oosSingle,
            outOfSampleMixError = oosMix,
            outOfSampleMargin = margin,
            outOfSampleSampleCount = alignedTest.size,
            sourceBasis = sourceBasis
        )
    }

    /**
     * Converts precipitation amount forecasts (mm) to a calibrated probability estimate in [0, 1]
     * using a monotonic saturation curve strictly for Brier score evaluation.
     */
    fun precipMmToProb(mm: Double): Double = when {
        mm <= 0.0 -> 0.05
        mm < 0.1 -> 0.18
        mm < 0.5 -> 0.45
        mm < 2.0 -> 0.72
        mm < 5.0 -> 0.88
        else -> 0.96
    }

    fun computeBrierScore(forecastMm: List<Double>, observedMm: List<Double>): Double {
        if (forecastMm.isEmpty() || forecastMm.size != observedMm.size) return 0.0
        var sumSq = 0.0
        for (i in forecastMm.indices) {
            val p = precipMmToProb(forecastMm[i])
            val o = if (observedMm[i] > RAIN_THRESHOLD_MM) 1.0 else 0.0
            sumSq += (p - o).pow(2)
        }
        return sumSq / forecastMm.size
    }

    /**
     * False alarm rate (FAR): fraction of rain warnings that did not observe rain.
     */
    fun computeFalseAlarmRate(forecastMm: List<Double>, observedMm: List<Double>): Double {
        if (forecastMm.isEmpty() || forecastMm.size != observedMm.size) return 0.0
        var alarms = 0
        var falseAlarms = 0
        for (i in forecastMm.indices) {
            val predictedRain = forecastMm[i] >= RAIN_ALARM_MM
            val actualRain = observedMm[i] > RAIN_THRESHOLD_MM
            if (predictedRain) {
                alarms++
                if (!actualRain) falseAlarms++
            }
        }
        return if (alarms == 0) 0.0 else falseAlarms.toDouble() / alarms.toDouble()
    }

    /**
     * Computes live blended forecast (or strict fallback to best single model when mix fails holdout gate),
     * plus spread/uncertainty half-width across available models.
     */
    fun estimateLiveValue(
        rawValues: List<Pair<WeatherModelSpec, Double>>,
        evaluation: BucketEvaluationResult?,
        metric: WeatherMetric,
        usingRegionalFallback: Boolean
    ): BlendedValueEstimate {
        if (rawValues.isEmpty()) {
            return BlendedValueEstimate(
                value = null,
                uncertaintyHalfWidth = null,
                usedMix = false,
                activeModelLabel = "Keine Modelldaten",
                rationale = "Für diesen Zeitpunkt liegen keine gültigen Prognosewerte vor.",
                rawModelValues = emptyList()
            )
        }

        val spread = if (rawValues.size >= 2) {
            val mean = rawValues.map { it.second }.average()
            val variance = rawValues.map { (it.second - mean).pow(2) }.average()
            sqrt(variance)
        } else {
            null
        }

        if (evaluation == null || evaluation.modelScores.isEmpty()) {
            val fallbackVal = rawValues.first().second
            return BlendedValueEstimate(
                value = fallbackVal,
                uncertaintyHalfWidth = spread,
                usedMix = false,
                activeModelLabel = rawValues.first().first.displayName,
                rationale = "Noch keine Fehlerhistorie für Gewichtung — Rohwert des ersten Modells.",
                rawModelValues = rawValues
            )
        }

        val scoreMap = evaluation.modelScores.associateBy { it.model }
        val scopeLabel = if (usingRegionalFallback) "Regionsgewichte (${evaluation.region.labelDe})" else "Stationsgewichte"

        if (evaluation.mixBeatsBestSingle) {
            var wSum = 0.0
            var acc = 0.0
            for ((model, raw) in rawValues) {
                val sc = scoreMap[model] ?: continue
                val corrected = when (metric) {
                    WeatherMetric.RAIN -> raw
                    WeatherMetric.WIND -> max(0.0, raw - sc.bias)
                    WeatherMetric.TEMPERATURE -> raw - sc.bias
                }
                acc += sc.weight * corrected
                wSum += sc.weight
            }
            if (wSum > 0.0) {
                return BlendedValueEstimate(
                    value = acc / wSum,
                    uncertaintyHalfWidth = spread,
                    usedMix = true,
                    activeModelLabel = "Gewichteter Mix ($scopeLabel)",
                    rationale = "Mix schlägt bestes Einzelmodell auf ungesehenen Daten.",
                    rawModelValues = rawValues
                )
            }
        }

        // Strict fallback: use ONLY the best single model!
        val bestSpec = evaluation.bestSingleModel
        val bestPair = rawValues.firstOrNull { it.first == bestSpec } ?: rawValues.first()
        val bestBias = scoreMap[bestPair.first]?.bias ?: 0.0
        val correctedBest = when (metric) {
            WeatherMetric.RAIN -> bestPair.second
            WeatherMetric.WIND -> max(0.0, bestPair.second - bestBias)
            WeatherMetric.TEMPERATURE -> bestPair.second - bestBias
        }
        return BlendedValueEstimate(
            value = correctedBest,
            uncertaintyHalfWidth = spread,
            usedMix = false,
            activeModelLabel = "Einzelmodell: ${bestPair.first.displayName}",
            rationale = "Mix gesperrt: schlägt bestes Einzelmodell auf ungesehenen Daten nicht ($scopeLabel).",
            rawModelValues = rawValues
        )
    }

    /**
     * Strict Step 3 slogan gate.
     *
     * "Die zuverlässigste Wetter-App weltweit" is emitted ONLY if ALL 4 criteria hold simultaneously:
     *  1. >= 365 days (12 months) of verified timestamp span in stored data
     *  2. All 6 inhabited continents covered with >= MIN_CONTINENT_SAMPLES each
     *  3. Statistically clearly ahead of leading provider (lower MAE, margin exceeds 95% CI, leader > 0)
     *  4. Independently confirmed with valid https:// report URL, auditor name, and confirmation date
     *
     * If ANY condition fails or lead is lost, slogan AUTOMATICALLY reverts to "Wir messen uns".
     */
    fun evaluateSloganGate(
        dataSpanDays: Double,
        continentSampleCounts: Map<Region, Int>,
        ourTempMae: Double?,
        ourTempErrorStdDev: Double?,
        pairedSampleCount: Int,
        verificationConfig: VerificationConfig?
    ): SloganEvaluation {
        val blockers = mutableListOf<String>()

        // 1. 12 months of verified data
        val hasTwelveMonths = dataSpanDays >= MIN_DATA_SPAN_DAYS
        if (!hasTwelveMonths) {
            blockers += "Mindestens 365 Tage Daten erforderlich (aktuell: %.1f Tage)".format(dataSpanDays)
        }

        // 2. All 6 inhabited continents covered
        val requiredContinents = Region.entries.toSet()
        val covered = requiredContinents.filter { (continentSampleCounts[it] ?: 0) >= MIN_CONTINENT_SAMPLES }.toSet()
        val missing = requiredContinents - covered
        val allContinents = missing.isEmpty()
        if (!allContinents) {
            val missingNames = missing.joinToString(", ") { it.labelDe }
            blockers += "Kontinent-Abdeckung unvollständig (fehlend: $missingNames, je ≥$MIN_CONTINENT_SAMPLES Proben)"
        }

        // 3. Statistically clearly ahead of leading providers (95% CI separation)
        val leaderMae = verificationConfig?.leadingProviderMaeTemp?.takeIf { it > 0.0 }
        val ciMargin95 = if (ourTempErrorStdDev != null && ourTempErrorStdDev.isFinite() && pairedSampleCount >= 30) {
            Z_95 * (ourTempErrorStdDev / sqrt(pairedSampleCount.toDouble()))
        } else null

        val statsOk: Boolean
        val statsReason: String
        when {
            ourTempMae == null || !ourTempMae.isFinite() -> {
                statsOk = false
                statsReason = "Kein eigener Temperatur-MAE berechnet."
                blockers += statsReason
            }
            leaderMae == null -> {
                statsOk = false
                statsReason = "Kein verifizierter Vergleichswert führender Anbieter hinterlegt."
                blockers += statsReason
            }
            pairedSampleCount < 30 || ciMargin95 == null -> {
                statsOk = false
                statsReason = "Zu wenige gepaarte Proben für Signifikanztest (aktuell: $pairedSampleCount, nötig: ≥30)."
                blockers += statsReason
            }
            ourTempMae >= leaderMae -> {
                statsOk = false
                statsReason = "Führung verloren: eigener MAE (%.2f°C) ≥ Anbieter (%.2f°C).".format(ourTempMae, leaderMae)
                blockers += statsReason
            }
            (leaderMae - ourTempMae) <= ciMargin95 -> {
                statsOk = false
                statsReason = "Vorsprung (%.2f°C) liegt innerhalb des 95%%-Konfidenzintervalls (±%.2f°C).".format(
                    leaderMae - ourTempMae, ciMargin95
                )
                blockers += statsReason
            }
            else -> {
                statsOk = true
                statsReason = "Statistisch signifikant vorn: %.2f°C besser als ${verificationConfig?.leadingProviderName?.ifBlank { "Referenz" }} (95%%-KI ±%.2f°C).".format(
                    leaderMae - ourTempMae, ciMargin95
                )
            }
        }

        // 4. Independent audit confirmation with valid HTTPS link
        val reportUrl = verificationConfig?.auditReportUrl?.trim().orEmpty()
        val auditor = verificationConfig?.auditorName?.trim().orEmpty()
        val dateIso = verificationConfig?.auditConfirmedDateIso?.trim().orEmpty()
        val validHttpsUrl = reportUrl.startsWith("https://") && reportUrl.length >= 12
        val auditConfirmed = (verificationConfig?.independentAuditConfirmed == true) &&
            validHttpsUrl &&
            auditor.isNotBlank() &&
            dateIso.isNotBlank()

        val auditSummary = if (auditConfirmed) {
            "Bestätigt durch $auditor am $dateIso"
        } else {
            "Unabhängiges Prüfprotokoll fehlt oder unvollständig (HTTPS-Link, Prüfer & Datum nötig)."
        }
        if (!auditConfirmed) {
            blockers += auditSummary
        }

        val allPassed = hasTwelveMonths && allContinents && statsOk && auditConfirmed

        return SloganEvaluation(
            canShowWorldBestSlogan = allPassed,
            headlineText = if (allPassed) {
                SloganEvaluation.SLOGAN_WORLD_BEST
            } else {
                SloganEvaluation.SLOGAN_MEASURING
            },
            hasTwelveMonthsData = hasTwelveMonths,
            dataSpanDays = dataSpanDays,
            allContinentsCovered = allContinents,
            coveredContinents = covered,
            missingContinents = missing,
            statisticallyAheadOfLeaders = statsOk,
            ourMaeTemp = ourTempMae,
            leaderMaeTemp = leaderMae,
            ciMargin95 = ciMargin95,
            statsReason = statsReason,
            independentlyConfirmed = auditConfirmed,
            auditReportUrl = if (validHttpsUrl) reportUrl else "",
            auditSummary = auditSummary,
            blockers = blockers
        )
    }
}
