/**
 * DAILY Spark-compatible learning, rollback, diagnosis, backtest & compaction job
 * for CYBER WEATHER (runs via GitHub Actions cron once per day).
 *
 * Reads ONLY compact `daily_stats_server` docs (instead of thousands of raw error docs),
 * enforces all safety gates:
 *   - 3-cycle rollback to BEST validated version if ACTIVE is > 5% worse
 *   - Root-cause failure diagnosis (source, parameter, horizon, weather regime)
 *   - Permanent SHA-256 rejection memory (`rejected_configs_server`)
 *   - Historical backtest BEFORE entering SHADOW mode
 *   - 3-cycle SHADOW promotion gate
 *   - Compaction/pruning of old raw docs + monthly rollup retention (180d -> permanent)
 */

import { pathToFileURL } from "node:url";
import {
  computeLearnedWeights,
  evaluateShadowCycle,
  evaluateRollbackCycle,
  pickBestValidatedVersion,
} from "../../functions/src/learning.js";
import {
  configFingerprint,
  analyzeRollbackFailure,
  backtestCandidateOnHistory,
} from "../../functions/src/diagnostics.js";
import {
  sanitizeDocId,
  createImmutable,
  saveRejectedConfig,
  saveJobRunRecord,
  appendAuditLog,
} from "../../functions/src/storage.js";
import { SparkUsageMeter, flushSparkUsage, estimateDocBytes } from "./usage_meter.js";
import {
  loadCappedTrackedLocations,
  buildLearningInputsFromDailyStats,
  compactSparkArchive,
} from "./spark_store.js";
import { ensureLocationActiveVersionSpark, normalizeBiasesBySource } from "./hourly_job.js";
import { initSparkAdminFirestore } from "./firebase_client.js";

const DEFAULT_ADAPTER_IDS = ["open_meteo", "met_norway", "bright_sky_dwd", "nws_gov"];

function evalWeightedMae(weights, tempStatsBySource) {
  let wSum = 0;
  let errSum = 0;
  for (const [src, st] of Object.entries(tempStatsBySource)) {
    const w = weights?.[src];
    if (Number.isFinite(st?.mae) && Number.isFinite(w) && w > 0) {
      errSum += w * st.mae;
      wSum += w;
    }
  }
  return wSum > 0 ? Math.round((errSum / wSum) * 1000) / 1000 : null;
}

async function listLocationVersions(db, meter, locationId) {
  const snap = await db
    .collection("model_versions_server")
    .where("locationId", "==", locationId)
    .limit(50)
    .get();
  meter.addRead(Math.max(1, snap.size));
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

async function loadRejectedFingerprints(db, meter, locationId) {
  const snap = await db
    .collection("rejected_configs_server")
    .where("locationId", "==", locationId)
    .limit(100)
    .get();
  meter.addRead(Math.max(1, snap.size));
  const set = new Set();
  for (const doc of snap.docs) {
    const fp = doc.data()?.fingerprint;
    if (fp) set.add(fp);
  }
  return set;
}

async function updatePointer(db, meter, locationId, payload, opts) {
  const tsVal = opts.serverTimestampFn ? opts.serverTimestampFn() : new Date().toISOString();
  const docData = { locationId, ...payload, updatedAt: tsVal };
  await db.collection("location_learning_state_server").doc(sanitizeDocId(locationId)).set(docData, { merge: true });
  meter.addWrite(1, estimateDocBytes(docData));
}

export async function runDailySparkJob(
  db,
  {
    locationsOverride = null,
    learningConfig = {},
    backtestMinPairs = 5,
    nowEpochSecOverride = null,
    serverTimestampFn = null,
    maxLocations = 5,
    skipCompaction = false,
  } = {}
) {
  const opts = serverTimestampFn ? { serverTimestampFn } : {};
  const nowEpochSec = nowEpochSecOverride ?? Math.floor(Date.now() / 1000);
  const meter = new SparkUsageMeter(nowEpochSec);

  const locations = locationsOverride
    ? locationsOverride.slice(0, maxLocations)
    : (await loadCappedTrackedLocations(db, meter, { maxLocations })).locations;

  const resultsByLocation = [];
  let totalComparisons = 0;

  for (const loc of locations) {
    // 1. Read ONLY compact daily stats for this location (last 180 days)
    const statsSnap = await db
      .collection("daily_stats_server")
      .where("locationId", "==", loc.locationId)
      .limit(400)
      .get();
    meter.addRead(Math.max(1, statsSnap.size));
    const dailyDocs = statsSnap.docs.map((d) => d.data());

    const {
      tempStatsBySource,
      pseudoErrors,
      historyPairs,
      totalComparisons: locComp,
    } = buildLearningInputsFromDailyStats(dailyDocs, { nowEpochSec, halfLifeDays: 14 });
    totalComparisons += locComp;

    const activeVersion = await ensureLocationActiveVersionSpark(db, meter, loc.locationId, nowEpochSec, opts);
    const versions = await listLocationVersions(db, meter, loc.locationId);
    const fullActive = versions.find((v) => v.versionId === activeVersion.versionId) || activeVersion;
    const rejectedFingerprints = await loadRejectedFingerprints(db, meter, loc.locationId);

    const activeErr = evalWeightedMae(fullActive.weights || {}, tempStatsBySource);
    const bestValidated = pickBestValidatedVersion(versions);
    const shadowVer = versions.find((v) => v.status === "SHADOW") || null;

    let action = "NO_DATA";
    let diagnosis = null;
    let backtestResult = null;
    let currentActive = fullActive;

    // 2. Rollback check against BEST validated version (>5% worse in 3 consecutive cycles)
    if (bestValidated && activeErr != null) {
      const baseline = Number.isFinite(bestValidated.baselineError)
        ? bestValidated.baselineError
        : evalWeightedMae(bestValidated.weights || {}, tempStatsBySource);

      const rb = evaluateRollbackCycle({
        activeVersion: currentActive,
        validatedPrevious: bestValidated,
        activeCycleError: activeErr,
        previousBaselineError: baseline,
        nowEpochSec,
      });

      if (rb.action === "ROLLBACK") {
        await db.collection("model_versions_server").doc(currentActive.versionId).set(rb.updatedRolledBack, { merge: true });
        await db.collection("model_versions_server").doc(bestValidated.versionId).set(rb.updatedRestored, { merge: true });
        meter.addWrite(2, 600);

        diagnosis = analyzeRollbackFailure(pseudoErrors, {
          badVersionId: currentActive.versionId,
          badWeights: currentActive.weights || {},
        });

        const badFp = currentActive.fingerprint || configFingerprint(currentActive.weights || {}, currentActive.biases || {});
        rejectedFingerprints.add(badFp);
        await saveRejectedConfig(db, {
          locationId: loc.locationId,
          fingerprint: badFp,
          versionId: currentActive.versionId,
          weights: currentActive.weights || {},
          biases: currentActive.biases || {},
          reason: rb.auditLog.reason,
          diagnosis,
          timestampEpochSec: nowEpochSec,
        }, opts);
        meter.addWrite(1, 500);

        await appendAuditLog(db, {
          ...rb.auditLog,
          locationId: loc.locationId,
          diagnosisSummary: diagnosis.summary,
          worstSource: diagnosis.bySource[0]?.key || "",
          worstParam: diagnosis.byParameter[0]?.key || "",
          worstHorizon: diagnosis.byHorizon[0]?.key || "",
          worstRegime: diagnosis.byWeatherRegime[0]?.key || "",
        }, opts);
        meter.addWrite(1, 400);

        currentActive = rb.updatedRestored;
        action = "ROLLBACK";

        // Learn improved candidate from restored validated version using diagnosis penalties
        const improved = computeLearnedWeights({
          sourceIds: DEFAULT_ADAPTER_IDS,
          statsBySource: tempStatsBySource,
          previousWeights: bestValidated.weights || {},
          failurePenalties: diagnosis.failurePenalties,
          rejectedFingerprints,
          parameter: "temperatureC",
          config: learningConfig,
        });

        if (improved.usedLearning) {
          const candBiases = improved.biases
            ? Object.fromEntries(Object.entries(improved.biases).map(([s, b]) => [s, { temperatureC: b }]))
            : {};
          backtestResult = backtestCandidateOnHistory({
            historyPairs,
            candidateWeights: improved.weights,
            candidateBiases: candBiases,
            baselineWeights: bestValidated.weights || {},
            baselineBiases: normalizeBiasesBySource(bestValidated.biases || {}),
            parameter: "temperatureC",
            minPairs: backtestMinPairs,
          });

          if (backtestResult.passed) {
            const nextId = sanitizeDocId(`v_heal_${loc.locationId}_${nowEpochSec}`);
            await createImmutable(db, "model_versions_server", nextId, {
              versionId: nextId,
              locationId: loc.locationId,
              status: "SHADOW",
              weights: improved.weights,
              biases: candBiases,
              fingerprint: improved.fingerprint,
              usedLearning: true,
              healedFromVersionId: currentActive.versionId,
              failureDiagnosisSummary: diagnosis.summary,
              backtestMae: backtestResult.candidateMae,
              backtestBaselineMae: backtestResult.baselineMae,
              consecutiveBetterCycles: 0,
              consecutiveWorseCycles: 0,
              consecutiveRollbackCycles: 0,
              createdAtEpochSec: nowEpochSec,
              note: `Nach Rollback erstellt & Backtest bestanden: ${backtestResult.reason}`,
            }, opts);
            meter.addWrite(1, 600);
            await appendAuditLog(db, {
              eventType: "HEALED_SHADOW_CREATED",
              locationId: loc.locationId,
              fromVersionId: currentActive.versionId,
              toVersionId: nextId,
              timestampEpochSec: nowEpochSec,
              reason: `${diagnosis.summary} | ${backtestResult.reason}`,
            }, opts);
            meter.addWrite(1, 350);
          } else {
            await appendAuditLog(db, {
              eventType: "CANDIDATE_BACKTEST_REJECTED",
              locationId: loc.locationId,
              fromVersionId: bestValidated.versionId,
              timestampEpochSec: nowEpochSec,
              reason: backtestResult.reason,
            }, opts);
            meter.addWrite(1, 300);
          }
        }

        await updatePointer(db, meter, loc.locationId, {
          activeVersionId: currentActive.versionId,
          activeWeights: currentActive.weights || {},
          activeBiases: normalizeBiasesBySource(currentActive.biases || {}),
          lastRollbackEpochSec: nowEpochSec,
          lastRollbackReason: rb.auditLog.reason,
          lastDiagnosisSummary: diagnosis.summary,
          rejectedCount: rejectedFingerprints.size,
          totalErrorsAnalyzed: locComp,
        }, opts);

        resultsByLocation.push({
          locationId: loc.locationId,
          action,
          activeVersionId: currentActive.versionId,
          diagnosis,
          backtestResult,
          rejectedCount: rejectedFingerprints.size,
        });
        continue;
      } else if (rb.updatedActive) {
        await db.collection("model_versions_server").doc(currentActive.versionId).set(rb.updatedActive, { merge: true });
        meter.addWrite(1, 350);
        currentActive = rb.updatedActive;
        action = rb.action;
      }
    }

    // 3. Evaluate existing SHADOW candidate (3-cycle promotion gate)
    if (shadowVer && activeErr != null) {
      const shadowErr = evalWeightedMae(shadowVer.weights || {}, tempStatsBySource);
      const res = evaluateShadowCycle({
        activeVersion: currentActive,
        shadowVersion: shadowVer,
        activeCycleError: activeErr,
        shadowCycleError: shadowErr,
        nowEpochSec,
      });

      if (res.action === "PROMOTE_SHADOW") {
        await db.collection("model_versions_server").doc(shadowVer.versionId).set(res.updatedShadow, { merge: true });
        await db.collection("model_versions_server").doc(currentActive.versionId).set(res.updatedPreviousActive, { merge: true });
        meter.addWrite(2, 600);
        await appendAuditLog(db, { ...res.auditLog, locationId: loc.locationId }, opts);
        meter.addWrite(1, 300);
        currentActive = res.updatedShadow;
        action = "PROMOTE_SHADOW";
      } else if (res.action === "REJECT_SHADOW") {
        await db.collection("model_versions_server").doc(shadowVer.versionId).set(res.updatedShadow, { merge: true });
        meter.addWrite(1, 350);
        const rejFp = shadowVer.fingerprint || configFingerprint(shadowVer.weights || {}, shadowVer.biases || {});
        rejectedFingerprints.add(rejFp);
        await saveRejectedConfig(db, {
          locationId: loc.locationId,
          fingerprint: rejFp,
          versionId: shadowVer.versionId,
          weights: shadowVer.weights || {},
          biases: shadowVer.biases || {},
          reason: res.auditLog.reason,
          timestampEpochSec: nowEpochSec,
        }, opts);
        meter.addWrite(1, 400);
        await appendAuditLog(db, { ...res.auditLog, locationId: loc.locationId }, opts);
        meter.addWrite(1, 300);
        action = "REJECT_SHADOW";
      } else if (res.updatedShadow) {
        await db.collection("model_versions_server").doc(shadowVer.versionId).set(res.updatedShadow, { merge: true });
        meter.addWrite(1, 350);
        action = "CONTINUE_SHADOW";
      }
    } else if (!shadowVer && action !== "ROLLBACK_WATCH") {
      // 4. Propose learned candidate, guard rejected fingerprints, backtest BEFORE shadow
      const candidate = computeLearnedWeights({
        sourceIds: DEFAULT_ADAPTER_IDS,
        statsBySource: tempStatsBySource,
        previousWeights: currentActive.weights || {},
        rejectedFingerprints,
        parameter: "temperatureC",
        config: learningConfig,
      });

      if (candidate.usedLearning) {
        const candBiases = Object.fromEntries(
          Object.entries(candidate.biases || {}).map(([s, b]) => [s, { temperatureC: b }])
        );
        backtestResult = backtestCandidateOnHistory({
          historyPairs,
          candidateWeights: candidate.weights,
          candidateBiases: candBiases,
          baselineWeights: currentActive.weights || {},
          baselineBiases: normalizeBiasesBySource(currentActive.biases || {}),
          parameter: "temperatureC",
          minPairs: backtestMinPairs,
        });

        if (backtestResult.passed) {
          const nextId = sanitizeDocId(`v_${loc.locationId}_${nowEpochSec}`);
          await createImmutable(db, "model_versions_server", nextId, {
            versionId: nextId,
            locationId: loc.locationId,
            status: "SHADOW",
            weights: candidate.weights,
            biases: candBiases,
            fingerprint: candidate.fingerprint,
            usedLearning: true,
            backtestMae: backtestResult.candidateMae,
            backtestBaselineMae: backtestResult.baselineMae,
            consecutiveBetterCycles: 0,
            consecutiveWorseCycles: 0,
            consecutiveRollbackCycles: 0,
            createdAtEpochSec: nowEpochSec,
            note: `${candidate.reason} | ${backtestResult.reason}`,
          }, opts);
          meter.addWrite(1, 600);
          await appendAuditLog(db, {
            eventType: "SHADOW_CREATED",
            locationId: loc.locationId,
            fromVersionId: currentActive.versionId,
            toVersionId: nextId,
            timestampEpochSec: nowEpochSec,
            reason: `Backtest bestanden: ${backtestResult.reason}`,
          }, opts);
          meter.addWrite(1, 300);
          action = "SHADOW_CREATED";
        } else {
          await appendAuditLog(db, {
            eventType: "CANDIDATE_BACKTEST_REJECTED",
            locationId: loc.locationId,
            fromVersionId: currentActive.versionId,
            timestampEpochSec: nowEpochSec,
            reason: backtestResult.reason,
          }, opts);
          meter.addWrite(1, 300);
          action = "BACKTEST_REJECTED";
        }
      } else if (candidate.blockedByRejectedHistory) {
        action = "SKIPPED_REJECTED_CONFIG";
      }
    }

    await updatePointer(db, meter, loc.locationId, {
      activeVersionId: currentActive.versionId,
      activeWeights: currentActive.weights || {},
      activeBiases: normalizeBiasesBySource(currentActive.biases || {}),
      shadowVersionId: shadowVer?.versionId || "",
      rejectedCount: rejectedFingerprints.size,
      totalErrorsAnalyzed: locComp,
    }, opts);

    resultsByLocation.push({
      locationId: loc.locationId,
      action,
      activeVersionId: currentActive.versionId,
      backtestResult,
      rejectedCount: rejectedFingerprints.size,
    });
  }

  // 5. Compact raw data & roll daily stats > 180d into permanent monthly rollups
  const compaction = skipCompaction
    ? { deletedSourceRuns: 0, deletedAggArchive: 0, deletedObservations: 0, deletedJobRuns: 0, deletedEvaluations: 0, compactedDailyStats: 0, rollupsUpdated: 0 }
    : await compactSparkArchive(db, meter, { nowEpochSec, ...opts });

  const primary = resultsByLocation[0] || { action: "NO_LOCATIONS", activeVersionId: "" };
  const detail = `${locations.length} Orte gelernt · ${totalComparisons} Vergleiche (Tagesstats) · Aktion: ${primary.action} · Bereinigt: ${compaction.deletedSourceRuns + compaction.deletedObservations + compaction.deletedAggArchive} Rohdocs`;

  await saveJobRunRecord(db, "daily_spark_job", {
    status: "OK",
    locationsProcessed: locations.length,
    comparisonsCount: totalComparisons,
    activeVersionId: primary.activeVersionId,
    action: primary.action,
    detail,
    finishedAtEpochSec: nowEpochSec,
  }, opts);
  meter.addWrite(2, 512);

  const usageSummary = await flushSparkUsage(db, meter, {
    jobId: "daily_spark_job",
    status: "OK",
    finishedAtEpochSec: nowEpochSec,
    consecutiveFailures: 0,
    trackedLocationsCount: locations.length,
  }, opts);

  return {
    status: "OK",
    locationsProcessed: locations.length,
    action: primary.action,
    activeVersionId: primary.activeVersionId,
    totalComparisons,
    resultsByLocation,
    compaction,
    usageSummary,
  };
}

async function cliMain() {
  const { db, projectId, databaseId, serverTimestampFn } = await initSparkAdminFirestore(process.env);
  console.log(`[daily_spark_job] Starte für Projekt=${projectId}, DB=${databaseId}`);
  const result = await runDailySparkJob(db, { serverTimestampFn });
  console.log(JSON.stringify(result, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  cliMain().catch((err) => {
    console.error("[daily_spark_job] FATAL:", err.message);
    process.exit(1);
  });
}
