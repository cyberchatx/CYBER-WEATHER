/**
 * Initializes firebase-admin strictly from environment variables (GitHub Secrets).
 * Uses lazy dynamic import so pure Node.js unit/E2E tests run without firebase-admin installed.
 * Never stores credentials in files or logs secret contents.
 */

export const DEFAULT_DATABASE_ID = "ai-studio-android-cyberwea-39b6b8cf-3660-4696-965b-752a831d41c0";

export function parseServiceAccountFromEnv(env = process.env) {
  const raw = String(env.FIREBASE_SERVICE_ACCOUNT_JSON || "").trim();
  if (!raw) {
    throw new Error(
      "Missing FIREBASE_SERVICE_ACCOUNT_JSON env var. Configure it as a GitHub Repository Secret."
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("FIREBASE_SERVICE_ACCOUNT_JSON is not valid JSON.");
  }
  if (!parsed.project_id || !parsed.client_email || !parsed.private_key) {
    throw new Error(
      "FIREBASE_SERVICE_ACCOUNT_JSON is missing required fields (project_id, client_email, private_key)."
    );
  }
  // Support escaped newlines from single-line secret inputs
  if (typeof parsed.private_key === "string") {
    parsed.private_key = parsed.private_key.replace(/\\n/g, "\n");
  }
  return parsed;
}

export async function initSparkAdminFirestore(env = process.env) {
  const { initializeApp, cert, getApps } = await import("firebase-admin/app");
  const { getFirestore, FieldValue } = await import("firebase-admin/firestore");
  const serviceAccount = parseServiceAccountFromEnv(env);
  const databaseId = String(env.FIRESTORE_DATABASE_ID || DEFAULT_DATABASE_ID).trim() || DEFAULT_DATABASE_ID;
  const app =
    getApps().length > 0
      ? getApps()[0]
      : initializeApp({
          credential: cert(serviceAccount),
          projectId: serviceAccount.project_id,
        });
  const db = databaseId === "(default)" ? getFirestore(app) : getFirestore(app, databaseId);
  return {
    app,
    db,
    projectId: serviceAccount.project_id,
    databaseId,
    serverTimestampFn: () => FieldValue.serverTimestamp(),
  };
}
