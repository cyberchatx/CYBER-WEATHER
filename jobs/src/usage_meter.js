/**
 * Tracks Firestore read/write/delete counts and approximate bytes against
 * Firebase Spark Free Tier daily quotas:
 *   - 50,000 reads / day
 *   - 20,000 writes / day
 *   - 20,000 deletes / day
 *   - 1 GiB stored data
 */

export const SPARK_LIMITS = Object.freeze({
  readsPerDay: 50000,
  writesPerDay: 20000,
  deletesPerDay: 20000,
  storageBytes: 1024 * 1024 * 1024,
});

export function utcDateKey(epochSec = Math.floor(Date.now() / 1000)) {
  return new Date(epochSec * 1000).toISOString().slice(0, 10);
}

export function estimateDocBytes(obj) {
  try {
    return Buffer.byteLength(JSON.stringify(obj ?? {}), "utf8") + 64;
  } catch {
    return 256;
  }
}

export class SparkUsageMeter {
  constructor(nowEpochSec = Math.floor(Date.now() / 1000)) {
    this.dateUtc = utcDateKey(nowEpochSec);
    this.reads = 0;
    this.writes = 0;
    this.deletes = 0;
    this.bytesWritten = 0;
  }

  addRead(count = 1) {
    this.reads += Math.max(0, Number(count) || 0);
  }

  addWrite(count = 1, approxBytes = 0) {
    this.writes += Math.max(0, Number(count) || 0);
    this.bytesWritten += Math.max(0, Number(approxBytes) || 0);
  }

  addDelete(count = 1) {
    this.deletes += Math.max(0, Number(count) || 0);
  }

  snapshot() {
    return {
      dateUtc: this.dateUtc,
      reads: this.reads,
      writes: this.writes,
      deletes: this.deletes,
      bytesWritten: this.bytesWritten,
    };
  }
}

export function buildUsagePercentages({ readsToday, writesToday, deletesToday, estimatedStorageBytes = 0 }) {
  const pct = (val, limit) => Math.round((Math.max(0, val) / limit) * 1000) / 10;
  return {
    readsPct: pct(readsToday, SPARK_LIMITS.readsPerDay),
    writesPct: pct(writesToday, SPARK_LIMITS.writesPerDay),
    deletesPct: pct(deletesToday, SPARK_LIMITS.deletesPerDay),
    storagePct: pct(estimatedStorageBytes, SPARK_LIMITS.storageBytes),
  };
}

/**
 * Adds this run's measured operations into `spark_usage_server/{dateUtc}` and mirrors
 * a compact summary to `spark_usage_server/latest` so the app status screen needs only 1 read.
 */
export async function flushSparkUsage(db, meter, meta = {}, { serverTimestampFn = null } = {}) {
  const nowEpochSec = meta.finishedAtEpochSec || Math.floor(Date.now() / 1000);
  const dateUtc = utcDateKey(nowEpochSec);
  const dayRef = db.collection("spark_usage_server").doc(dateUtc);
  const latestRef = db.collection("spark_usage_server").doc("latest");

  const prevSnap = await dayRef.get();
  meter.addRead(1);
  // Count the 2 writes we are about to perform for usage tracking itself
  meter.addWrite(2, 512);

  const prev = prevSnap.exists ? prevSnap.data() : {};
  const readsToday = (Number(prev.readsToday) || 0) + meter.reads;
  const writesToday = (Number(prev.writesToday) || 0) + meter.writes;
  const deletesToday = (Number(prev.deletesToday) || 0) + meter.deletes;
  const bytesToday = (Number(prev.bytesWrittenToday) || 0) + meter.bytesWritten;
  const runsToday = (Number(prev.runsToday) || 0) + 1;
  const failuresToday = (Number(prev.failuresToday) || 0) + (meta.status === "ERROR" ? 1 : 0);
  const pcts = buildUsagePercentages({
    readsToday,
    writesToday,
    deletesToday,
    estimatedStorageBytes: Number(prev.estimatedStorageBytes) || bytesToday,
  });

  const tsVal = serverTimestampFn ? serverTimestampFn() : new Date(nowEpochSec * 1000).toISOString();
  const payload = {
    dateUtc,
    readsToday,
    writesToday,
    deletesToday,
    bytesWrittenToday: bytesToday,
    runsToday,
    failuresToday,
    ...pcts,
    sparkLimits: SPARK_LIMITS,
    lastRunJobId: meta.jobId || "",
    lastRunStatus: meta.status || "OK",
    lastRunEpochSec: nowEpochSec,
    lastRunUtc: new Date(nowEpochSec * 1000).toISOString(),
    lastRunReads: meter.reads,
    lastRunWrites: meter.writes,
    lastRunDeletes: meter.deletes,
    consecutiveFailures: Number(meta.consecutiveFailures || 0),
    missedHoursCaughtUp: Number(meta.missedHoursCaughtUp || 0),
    trackedLocationsCount: Number(meta.trackedLocationsCount || 0),
    lastError: String(meta.lastError || "").slice(0, 300),
    updatedAt: tsVal,
  };

  await dayRef.set(payload, { merge: true });
  await latestRef.set(payload, { merge: true });
  return payload;
}
