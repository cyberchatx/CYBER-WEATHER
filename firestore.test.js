import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import {
  initializeTestEnvironment,
  assertSucceeds,
  assertFails,
} from "@firebase/rules-unit-testing";

const DATABASE_ID = "ai-studio-android-cyberwea-39b6b8cf-3660-4696-965b-752a831d41c0";
const RULES = readFileSync("firestore.rules", "utf8");

let testEnv;

test.before(async () => {
  testEnv = await initializeTestEnvironment({
    projectId: "gen-lang-client-0123654135",
    firestore: {
      rules: RULES,
      host: "127.0.0.1",
      port: 8085,
    },
  });
});

test.after(async () => {
  if (testEnv) await testEnv.cleanup();
});

test.beforeEach(async () => {
  await testEnv.clearFirestore();
  // Seed sample server docs via disabled-rules admin context
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await db.doc("risk_cells_server/cw_chli_r09_c10").set({
      cellId: "cw_chli_r09_c10",
      score: 4,
      band: "YELLOW",
      riskLabel: "nicht amtlich",
    });
    await db.doc("system_config_server/alerts").set({ testMode: true });
    await db.doc("forecasts_server/LSZH_ecmwf_ifs025_1700000000_1700086400").set({
      stationId: "LSZH",
      model: "ecmwf_ifs025",
    });
    await db.doc("system_heartbeats_server/warnings_5m").set({
      lastSuccessEpochSec: 1798830000,
    });
  });
});

test("Signed-in app can READ public server collections", async () => {
  const userDb = testEnv.authenticatedContext("user-1").firestore();
  await assertSucceeds(userDb.doc("risk_cells_server/cw_chli_r09_c10").get());
  await assertSucceeds(userDb.collection("risk_cells_server").get());
  await assertSucceeds(userDb.doc("forecasts_server/LSZH_ecmwf_ifs025_1700000000_1700086400").get());
  await assertSucceeds(userDb.doc("system_heartbeats_server/warnings_5m").get());
});

test("Unauthenticated client CANNOT read or write anything", async () => {
  const anonDb = testEnv.unauthenticatedContext().firestore();
  await assertFails(anonDb.doc("risk_cells_server/cw_chli_r09_c10").get());
  await assertFails(anonDb.doc("forecasts_server/LSZH_ecmwf_ifs025_1700000000_1700086400").get());
  await assertFails(anonDb.doc("risk_cells_server/cw_chli_r09_c10").set({ score: 1 }));
});

test("App WRITE attempts are ALWAYS denied across ALL collections (strict read-only)", async () => {
  const userDb = testEnv.authenticatedContext("user-1").firestore();
  // Create/update/delete on server collections
  await assertFails(userDb.doc("risk_cells_server/cw_chli_r09_c10").update({ score: 1, band: "GREEN" }));
  await assertFails(userDb.doc("risk_cells_server/cw_chli_r09_c10").delete());
  await assertFails(userDb.doc("risk_cells_server/cw_chli_r01_c01").set({ score: 10 }));
  await assertFails(userDb.doc("forecasts_server/fake_doc").set({ tempC: 99 }));
  await assertFails(userDb.doc("observations_server/fake_obs").set({ tempC: 99 }));
  await assertFails(userDb.doc("mix_forecasts_server/fake_mix").set({ tempC: 99 }));
  await assertFails(userDb.doc("model_weights_server/fake_w").set({ weight: 1 }));
  await assertFails(userDb.doc("collection_runs_server/fake_run").set({ status: "OK" }));
  await assertFails(userDb.doc("system_heartbeats_server/warnings_5m").set({ lastSuccessEpochSec: 9999999999 }));
  // Legacy user paths also strictly denied!
  await assertFails(userDb.doc("users/user-1/forecasts/f1").set({ stationId: "LSZH" }));
  await assertFails(userDb.doc("users/user-1/verification_config/audit").set({ independentAuditConfirmed: true }));
});

test("Internal admin config (testMode) & watchdog alerts cannot be read or modified by app", async () => {
  const userDb = testEnv.authenticatedContext("user-1").firestore();
  await assertFails(userDb.doc("system_config_server/alerts").get());
  await assertFails(userDb.doc("system_config_server/alerts").set({ testMode: false }));
  await assertFails(userDb.doc("system_alerts_server/watchdog_last").get());
  await assertFails(userDb.doc("system_alerts_server/watchdog_last").set({ lastAlarmEpochSec: 0 }));
});
