package com.example.data.firebase

import com.example.data.model.AdapterHealthRecord
import com.example.data.model.AggregatedForecastRecord
import com.example.data.model.AuditLogRecord
import com.example.data.model.CollectionRun
import com.example.data.model.ErrorRecord
import com.example.data.model.ForecastRecord
import com.example.data.model.MixForecastRecord
import com.example.data.model.ModelVersionRecord
import com.example.data.model.ModelWeightSnapshot
import com.example.data.model.ObservationRecord
import com.example.data.model.RiskCellSnapshot
import com.example.data.model.SystemHeartbeat
import com.example.data.model.VerificationConfig
import com.google.firebase.Firebase
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.auth.auth
import com.google.firebase.firestore.DocumentSnapshot
import com.google.firebase.firestore.FirebaseFirestore
import com.google.firebase.firestore.FirebaseFirestoreException
import com.google.firebase.firestore.Query
import com.google.firebase.firestore.snapshots
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.emitAll
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.map

/**
 * STRICTLY READ-ONLY Firestore repository backed by the provisioned named database ID.
 * By security policy (enforced in firestore.rules), the Android app CANNOT write anywhere
 * in Firestore — only Firebase Cloud Functions (Admin SDK) write weather, risk, and audit data.
 */
class WeatherRepository(
    private val db: FirebaseFirestore,
    private val auth: FirebaseAuth = Firebase.auth
) {

    private fun requireUserId(): String {
        val uid = auth.currentUser?.uid
        check(!uid.isNullOrBlank()) { "Anmeldung mit Google erforderlich." }
        return uid
    }

    fun observeServerRuns(limit: Long = 20): Flow<List<CollectionRun>> = flow {
        val uid = requireUserId()
        val path = "collection_runs_server"
        emitAll(
            db.collection(path)
                .orderBy("createdAt", Query.Direction.DESCENDING)
                .limit(limit)
                .snapshots()
                .map { snap -> snap.toObjects(CollectionRun::class.java, DocumentSnapshot.ServerTimestampBehavior.ESTIMATE) }
                .catch { error -> logFlowErrorAndRethrow(error, OperationType.LIST, path, uid) }
        )
    }

    fun observeServerMixForecasts(limit: Long = 60): Flow<List<MixForecastRecord>> = flow {
        val uid = requireUserId()
        val path = "mix_forecasts_server"
        emitAll(
            db.collection(path)
                .orderBy("runEpochSec", Query.Direction.DESCENDING)
                .limit(limit)
                .snapshots()
                .map { snap -> snap.toObjects(MixForecastRecord::class.java, DocumentSnapshot.ServerTimestampBehavior.ESTIMATE) }
                .catch { error -> logFlowErrorAndRethrow(error, OperationType.LIST, path, uid) }
        )
    }

    fun observeServerForecasts(limit: Long = 500): Flow<List<ForecastRecord>> = flow {
        val uid = requireUserId()
        val path = "forecasts_server"
        emitAll(
            db.collection(path)
                .orderBy("validEpochSec", Query.Direction.DESCENDING)
                .limit(limit)
                .snapshots()
                .map { snap -> snap.toObjects(ForecastRecord::class.java, DocumentSnapshot.ServerTimestampBehavior.ESTIMATE) }
                .catch { error -> logFlowErrorAndRethrow(error, OperationType.LIST, path, uid) }
        )
    }

    fun observeServerObservations(limit: Long = 500): Flow<List<ObservationRecord>> = flow {
        val uid = requireUserId()
        val path = "observations_server"
        emitAll(
            db.collection(path)
                .orderBy("obsEpochSec", Query.Direction.DESCENDING)
                .limit(limit)
                .snapshots()
                .map { snap -> snap.toObjects(ObservationRecord::class.java, DocumentSnapshot.ServerTimestampBehavior.ESTIMATE) }
                .catch { error -> logFlowErrorAndRethrow(error, OperationType.LIST, path, uid) }
        )
    }

    fun observeServerModelWeights(): Flow<List<ModelWeightSnapshot>> = flow {
        val uid = requireUserId()
        val path = "model_weights_server"
        emitAll(
            db.collection(path)
                .snapshots()
                .map { snap -> snap.toObjects(ModelWeightSnapshot::class.java, DocumentSnapshot.ServerTimestampBehavior.ESTIMATE) }
                .catch { error -> logFlowErrorAndRethrow(error, OperationType.LIST, path, uid) }
        )
    }

    fun observeServerVerificationConfig(): Flow<VerificationConfig?> = flow {
        val uid = requireUserId()
        val path = "verification_config_server/audit"
        emitAll(
            db.collection("verification_config_server").document("audit")
                .snapshots()
                .map { snap ->
                    if (snap.exists()) snap.toObject(VerificationConfig::class.java, DocumentSnapshot.ServerTimestampBehavior.ESTIMATE)
                    else null
                }
                .catch { error -> logFlowErrorAndRethrow(error, OperationType.GET, path, uid) }
        )
    }

    fun observeRiskCell(cellId: String): Flow<RiskCellSnapshot?> = flow {
        val uid = requireUserId()
        val safeId = cellId.replace(Regex("[^a-zA-Z0-9_\\-]"), "_").take(120)
        val path = "risk_cells_server/$safeId"
        emitAll(
            db.collection("risk_cells_server").document(safeId)
                .snapshots()
                .map { snap ->
                    if (snap.exists()) snap.toObject(RiskCellSnapshot::class.java, DocumentSnapshot.ServerTimestampBehavior.ESTIMATE)
                    else null
                }
                .catch { error -> logFlowErrorAndRethrow(error, OperationType.GET, path, uid) }
        )
    }

    fun observeSystemHeartbeats(): Flow<List<SystemHeartbeat>> = flow {
        val uid = requireUserId()
        val path = "system_heartbeats_server"
        emitAll(
            db.collection(path)
                .snapshots()
                .map { snap -> snap.toObjects(SystemHeartbeat::class.java, DocumentSnapshot.ServerTimestampBehavior.ESTIMATE) }
                .catch { error -> logFlowErrorAndRethrow(error, OperationType.LIST, path, uid) }
        )
    }

    fun observeModelVersions(limit: Long = 20): Flow<List<ModelVersionRecord>> = flow {
        val uid = requireUserId()
        val path = "model_versions_server"
        emitAll(
            db.collection(path)
                .orderBy("createdAtEpochSec", Query.Direction.DESCENDING)
                .limit(limit)
                .snapshots()
                .map { snap -> snap.toObjects(ModelVersionRecord::class.java, DocumentSnapshot.ServerTimestampBehavior.ESTIMATE) }
                .catch { error -> logFlowErrorAndRethrow(error, OperationType.LIST, path, uid) }
        )
    }

    fun observeAuditLogs(limit: Long = 30): Flow<List<AuditLogRecord>> = flow {
        val uid = requireUserId()
        val path = "logs_server"
        emitAll(
            db.collection(path)
                .orderBy("timestampEpochSec", Query.Direction.DESCENDING)
                .limit(limit)
                .snapshots()
                .map { snap -> snap.toObjects(AuditLogRecord::class.java, DocumentSnapshot.ServerTimestampBehavior.ESTIMATE) }
                .catch { error -> logFlowErrorAndRethrow(error, OperationType.LIST, path, uid) }
        )
    }

    fun observeErrors(limit: Long = 250): Flow<List<ErrorRecord>> = flow {
        val uid = requireUserId()
        val path = "errors_server"
        emitAll(
            db.collection(path)
                .orderBy("obsEpochSec", Query.Direction.DESCENDING)
                .limit(limit)
                .snapshots()
                .map { snap -> snap.toObjects(ErrorRecord::class.java, DocumentSnapshot.ServerTimestampBehavior.ESTIMATE) }
                .catch { error -> logFlowErrorAndRethrow(error, OperationType.LIST, path, uid) }
        )
    }

    fun observeAdapterHealth(): Flow<List<AdapterHealthRecord>> = flow {
        val uid = requireUserId()
        val path = "adapter_health_server"
        emitAll(
            db.collection(path)
                .snapshots()
                .map { snap -> snap.toObjects(AdapterHealthRecord::class.java, DocumentSnapshot.ServerTimestampBehavior.ESTIMATE) }
                .catch { error -> logFlowErrorAndRethrow(error, OperationType.LIST, path, uid) }
        )
    }

    fun observeAggregatedForecast(locationId: String): Flow<AggregatedForecastRecord?> = flow {
        val uid = requireUserId()
        val safeId = locationId.replace(Regex("[^a-zA-Z0-9_\\-]"), "_").take(120)
        val path = "aggregated_forecasts_server/$safeId"
        emitAll(
            db.collection("aggregated_forecasts_server").document(safeId)
                .snapshots()
                .map { snap ->
                    if (snap.exists()) snap.toObject(AggregatedForecastRecord::class.java, DocumentSnapshot.ServerTimestampBehavior.ESTIMATE)
                    else null
                }
                .catch { error -> logFlowErrorAndRethrow(error, OperationType.GET, path, uid) }
        )
    }

    fun observeJobRuns(limit: Long = 30): Flow<List<com.example.data.model.JobRunRecord>> = flow {
        val uid = requireUserId()
        val path = "job_runs_server"
        emitAll(
            db.collection(path)
                .orderBy("finishedAtEpochSec", Query.Direction.DESCENDING)
                .limit(limit)
                .snapshots()
                .map { snap -> snap.toObjects(com.example.data.model.JobRunRecord::class.java, DocumentSnapshot.ServerTimestampBehavior.ESTIMATE) }
                .catch { error -> logFlowErrorAndRethrow(error, OperationType.LIST, path, uid) }
        )
    }

    fun observeRejectedConfigs(limit: Long = 30): Flow<List<com.example.data.model.RejectedConfigRecord>> = flow {
        val uid = requireUserId()
        val path = "rejected_configs_server"
        emitAll(
            db.collection(path)
                .orderBy("timestampEpochSec", Query.Direction.DESCENDING)
                .limit(limit)
                .snapshots()
                .map { snap -> snap.toObjects(com.example.data.model.RejectedConfigRecord::class.java, DocumentSnapshot.ServerTimestampBehavior.ESTIMATE) }
                .catch { error -> logFlowErrorAndRethrow(error, OperationType.LIST, path, uid) }
        )
    }

    fun observeLocationLearningStates(): Flow<List<com.example.data.model.LocationLearningStateRecord>> = flow {
        val uid = requireUserId()
        val path = "location_learning_state_server"
        emitAll(
            db.collection(path)
                .snapshots()
                .map { snap -> snap.toObjects(com.example.data.model.LocationLearningStateRecord::class.java, DocumentSnapshot.ServerTimestampBehavior.ESTIMATE) }
                .catch { error -> logFlowErrorAndRethrow(error, OperationType.LIST, path, uid) }
        )
    }

    fun observeSparkUsage(): Flow<com.example.data.model.SparkUsageRecord?> = flow {
        val uid = requireUserId()
        val path = "spark_usage_server/latest"
        emitAll(
            db.collection("spark_usage_server").document("latest")
                .snapshots()
                .map { snap ->
                    if (snap.exists()) snap.toObject(com.example.data.model.SparkUsageRecord::class.java, DocumentSnapshot.ServerTimestampBehavior.ESTIMATE)
                    else null
                }
                .catch { error -> logFlowErrorAndRethrow(error, OperationType.GET, path, uid) }
        )
    }

    /**
     * Saves the user's selected location rounded to 0.1° (~11 km privacy grid) into
     * their private `user_locations/{uid}` document so scheduled Cloud Functions can
     * fetch, verify, and learn for that location even when the app is closed.
     */
    fun saveRoundedUserLocation(
        lat: Double,
        lon: Double,
        label: String,
        countryCode: String,
        region: String,
        stationIcao: String? = null
    ) {
        val uid = auth.currentUser?.uid ?: return
        val latRounded = kotlin.math.round(lat * 10.0) / 10.0
        val lonRounded = kotlin.math.round(lon * 10.0) / 10.0
        val ns = if (latRounded >= 0.0) "N" else "S"
        val ew = if (lonRounded >= 0.0) "E" else "W"
        val latStr = "%.1f".format(java.util.Locale.US, kotlin.math.abs(latRounded)).replace(".", "_")
        val lonStr = "%.1f".format(java.util.Locale.US, kotlin.math.abs(lonRounded)).replace(".", "_")
        val locationId = "LOC_${latStr}${ns}_${lonStr}${ew}"
        val payload = hashMapOf<String, Any>(
            "locationId" to locationId,
            "latRounded" to latRounded,
            "lonRounded" to lonRounded,
            "enabled" to true,
            "label" to label.trim().take(80),
            "countryCode" to countryCode.uppercase().take(2),
            "region" to region,
            "updatedAtEpochSec" to (System.currentTimeMillis() / 1000L)
        )
        if (!stationIcao.isNullOrBlank() && stationIcao.length == 4) {
            payload["stationIcao"] = stationIcao.uppercase()
        }
        db.collection("user_locations").document(uid).set(payload)
    }

    private fun logFlowErrorAndRethrow(
        error: Throwable,
        op: OperationType,
        path: String,
        uid: String
    ) {
        val fsError = generateSequence(error) { it.cause }
            .filterIsInstance<FirebaseFirestoreException>()
            .firstOrNull()
        if (fsError == null && error is CancellationException) throw error
        val toLog = fsError ?: (error as? Exception)
        if (toLog != null && auth.currentUser?.uid == uid) {
            handleFirestoreError(toLog, op, path)
        }
        throw error
    }
}
