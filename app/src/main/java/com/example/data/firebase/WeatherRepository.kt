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
