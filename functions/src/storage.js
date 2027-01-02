/**
 * Idempotent Firestore storage helpers and 90-day raw-data compaction for CYBER WEATHER.
 * Uses deterministic document IDs + create() so retried Cloud Functions jobs NEVER double-count.
 */

let cachedFieldValue = null;
async function getServerTimestamp(overrideFn) {
  if (overrideFn) return overrideFn();
  if (!cachedFieldValue) {
    const mod = await import("firebase-admin/firestore");
    cachedFieldValue = mod.FieldValue;
  }
  return cachedFieldValue.serverTimestamp();
}

export function sanitizeDocId(raw) {
  return String(raw).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 120);
}

/**
 * Creates a document ONLY if it does not already exist (idempotent write-once semantics).
 */
export async function createImmutable(db, collectionName, docId, payload, { serverTimestampFn } = {}) {
  try {
    const ts = await getServerTimestamp(serverTimestampFn);
    await db.collection(collectionName).doc(sanitizeDocId(docId)).create({
      ...payload,
      createdAt: ts,
    });
    return "SAVED";
  } catch (err) {
    if (err && (err.code === 6 || String(err.message || "").includes("ALREADY_EXISTS"))) {
      return "DUP";
    }
    throw err;
  }
}

export function forecastDocId(point) {
  return sanitizeDocId(`${point.sourceId}_${point.locationId}_${point.issuedEpochSec}_${point.validEpochSec}`);
}

export function errorDocId(errRecord) {
  return sanitizeDocId(
    `${errRecord.sourceId}_${errRecord.locationId}_${errRecord.parameter}_${errRecord.validEpochSec}_${errRecord.obsEpochSec}`
  );
}

export async function saveForecastPointsIdempotent(db, points, opts = {}) {
  let saved = 0;
  let dup = 0;
  for (const pt of points) {
    const res = await createImmutable(db, "forecasts_server", forecastDocId(pt), pt, opts);
    if (res === "SAVED") saved++;
    else dup++;
  }
  return { saved, dup };
}

export function aggregatedForecastArchiveId(agg) {
  return sanitizeDocId(`${agg.locationId}_${agg.modelVersionId || "v0"}_${agg.issuedEpochSec}_${agg.validEpochSec}`);
}

/**
 * Permanently archives an aggregated forecast (NEVER overwrites previous forecasts).
 */
export async function saveAggregatedForecastImmutable(db, agg, opts = {}) {
  return createImmutable(db, "aggregated_forecasts_archive_server", aggregatedForecastArchiveId(agg), agg, opts);
}

/**
 * Records an immutable receipt marking a forecast document as evaluated so the
 * exact same forecast is NEVER scored twice — while keeping the forecast document immutable.
 */
export async function createEvaluationReceiptIdempotent(db, forecastDocIdStr, payload, opts = {}) {
  return createImmutable(db, "evaluations_server", sanitizeDocId(forecastDocIdStr), payload, opts);
}

export async function saveRejectedConfig(db, { locationId, fingerprint, versionId, weights, biases, reason, diagnosis, timestampEpochSec }, opts = {}) {
  const id = sanitizeDocId(`${locationId}_${fingerprint}`);
  return createImmutable(
    db,
    "rejected_configs_server",
    id,
    {
      locationId,
      fingerprint,
      versionId: versionId || "",
      weights: weights || {},
      biases: biases || {},
      reason: String(reason || "").slice(0, 500),
      diagnosisSummary: diagnosis?.summary || "",
      timestampEpochSec: timestampEpochSec || Math.floor(Date.now() / 1000),
    },
    opts
  );
}

export async function saveJobRunRecord(db, jobId, payload, opts = {}) {
  const ts = payload.finishedAtEpochSec || Math.floor(Date.now() / 1000);
  const runDocId = sanitizeDocId(`${jobId}_${ts}`);
  const summary = {
    jobId,
    status: payload.status || "OK",
    locationsProcessed: Number(payload.locationsProcessed || 0),
    forecastsSaved: Number(payload.forecastsSaved || 0),
    comparisonsCount: Number(payload.comparisonsCount || 0),
    errorsSaved: Number(payload.errorsSaved || 0),
    duplicatesSkipped: Number(payload.duplicatesSkipped || 0),
    activeVersionId: payload.activeVersionId || "",
    action: payload.action || "",
    lastError: String(payload.lastError || "").slice(0, 300),
    detail: String(payload.detail || "").slice(0, 300),
    finishedAtEpochSec: ts,
    finishedAtUtc: new Date(ts * 1000).toISOString(),
  };
  await createImmutable(db, "job_runs_server", runDocId, summary, opts);
  const tsField = await getServerTimestamp(opts.serverTimestampFn);
  await db.collection("system_heartbeats_server").doc(sanitizeDocId(jobId)).set(
    {
      lastAttemptEpochSec: ts,
      ...(summary.status !== "ERROR" ? { lastSuccessEpochSec: ts } : {}),
      lastStatus: summary.status,
      lastDetail: summary.detail || summary.lastError,
      comparisonsCount: summary.comparisonsCount,
      locationsProcessed: summary.locationsProcessed,
      activeVersionId: summary.activeVersionId,
      updatedAt: tsField,
    },
    { merge: true }
  );
  return summary;
}

export async function saveErrorRecordsIdempotent(db, records, opts = {}) {
  let saved = 0;
  let dup = 0;
  for (const rec of records) {
    const res = await createImmutable(db, "errors_server", errorDocId(rec), rec, opts);
    if (res === "SAVED") saved++;
    else dup++;
  }
  return { saved, dup };
}

export async function appendAuditLog(db, logEntry, opts = {}) {
  const ts = logEntry.timestampEpochSec || Math.floor(Date.now() / 1000);
  const id = sanitizeDocId(`${logEntry.eventType || "EVENT"}_${ts}_${logEntry.toVersionId || logEntry.locationId || logEntry.sourceId || "sys"}`);
  await createImmutable(db, "logs_server", id, {
    ...logEntry,
    timestampEpochSec: ts,
    timestampUtc: new Date(ts * 1000).toISOString(),
  }, opts);
  return id;
}

/**
 * Compacts raw error documents older than retentionDays (default 90 days) into monthly
 * rollups in `error_rollups_server`, then deletes compacted raw docs in bounded batches
 * to keep Firestore storage and query costs low.
 */
export async function compactOldErrors(db, { retentionDays = 90, nowEpochSec = Math.floor(Date.now() / 1000), maxDocs = 400, serverTimestampFn } = {}) {
  const cutoffSec = nowEpochSec - retentionDays * 86400;
  const snap = await db
    .collection("errors_server")
    .where("obsEpochSec", "<", cutoffSec)
    .orderBy("obsEpochSec", "asc")
    .limit(maxDocs)
    .get();

  if (snap.empty) return { compacted: 0, rollupsUpdated: 0 };

  const buckets = new Map();
  for (const doc of snap.docs) {
    const d = doc.data();
    const month = new Date((d.obsEpochSec || cutoffSec) * 1000).toISOString().slice(0, 7);
    const key = sanitizeDocId(`${month}_${d.region}_${d.sourceId}_${d.parameter}_${d.horizonBucket}`);
    let b = buckets.get(key);
    if (!b) {
      b = {
        month,
        region: d.region,
        sourceId: d.sourceId,
        parameter: d.parameter,
        horizonBucket: d.horizonBucket,
        count: 0,
        sumAbsErr: 0,
        sumSignedErr: 0,
        sumBrier: 0,
        sumAngle: 0,
        signedCount: 0,
        brierCount: 0,
        angleCount: 0,
      };
      buckets.set(key, b);
    }
    b.count++;
    if (Number.isFinite(d.absError)) b.sumAbsErr += d.absError;
    if (Number.isFinite(d.signedError)) {
      b.sumSignedErr += d.signedError;
      b.signedCount++;
    }
    if (Number.isFinite(d.brierTerm)) {
      b.sumBrier += d.brierTerm;
      b.brierCount++;
    }
    if (Number.isFinite(d.windAngleErrorDeg)) {
      b.sumAngle += d.windAngleErrorDeg;
      b.angleCount++;
    }
  }

  for (const [rollupId, b] of buckets.entries()) {
    const ref = db.collection("error_rollups_server").doc(rollupId);
    await db.runTransaction(async (tx) => {
      const existing = await tx.get(ref);
      const prev = existing.exists ? existing.data() : {};
      const sampleCount = (prev.sampleCount || 0) + b.count;
      const sumAbsErr = (prev.sumAbsErr || 0) + b.sumAbsErr;
      const sumSignedErr = (prev.sumSignedErr || 0) + b.sumSignedErr;
      const signedCount = (prev.signedCount || 0) + b.signedCount;
      const sumBrier = (prev.sumBrier || 0) + b.sumBrier;
      const brierCount = (prev.brierCount || 0) + b.brierCount;
      const sumAngle = (prev.sumAngle || 0) + b.sumAngle;
      const angleCount = (prev.angleCount || 0) + b.angleCount;
      tx.set(ref, {
        month: b.month,
        region: b.region,
        sourceId: b.sourceId,
        parameter: b.parameter,
        horizonBucket: b.horizonBucket,
        sampleCount,
        sumAbsErr,
        sumSignedErr,
        signedCount,
        sumBrier,
        brierCount,
        sumAngle,
        angleCount,
        mae: sampleCount > 0 ? Math.round((sumAbsErr / sampleCount) * 1000) / 1000 : null,
        bias: signedCount > 0 ? Math.round((sumSignedErr / signedCount) * 1000) / 1000 : null,
        brierScore: brierCount > 0 ? Math.round((sumBrier / brierCount) * 10000) / 10000 : null,
        windAngleErrorDeg: angleCount > 0 ? Math.round((sumAngle / angleCount) * 10) / 10 : null,
        updatedAt: await getServerTimestamp(serverTimestampFn),
      });
    });
  }

  // Delete compacted raw error documents in a batch
  const batch = db.batch();
  for (const doc of snap.docs) batch.delete(doc.ref);
  await batch.commit();

  return { compacted: snap.docs.length, rollupsUpdated: buckets.size };
}
