/**
 * Notification state machine enforcing:
 *   - Push starting at YELLOW (4–6) or RED (7–10); GREEN (1–3) is app-only
 *   - Notify ONLY on new warning event, escalated band (GREEN->YELLOW/RED, YELLOW->RED),
 *     new official warning ID, or verified Entwarnung (YELLOW/RED -> GREEN)
 *   - NEVER send duplicates for the same state
 *   - NEVER send Entwarnung when forecast or official warning data is missing/stale
 *   - Test mode sends ONLY to admin test device token until explicitly unlocked
 */

import { RISK_BAND, RISK_LABEL_NON_OFFICIAL, bandRank } from "./risk.js";

const HAZARD_LABELS_DE = {
  wind: "Wind / Sturm",
  heavyRain: "Starkregen",
  snow: "Schneefall",
  blackIce: "Glätte",
  thunderstorm: "Gewitter",
  heat: "Hitze",
  groundFrost: "Bodenfrost",
  frost: "Bodenfrost",
  official_warning: "Amtliche Warnung",
  none: "Keine besondere Gefahr",
};

export function decideNotificationAction({
  cellId,
  previousState = null,
  riskResult,
  officialIds = [],
  nowEpochSec,
}) {
  const prevBand = previousState?.lastNotifiedBand || RISK_BAND.GREEN;
  const prevScore = Number.isFinite(previousState?.lastNotifiedScore) ? previousState.lastNotifiedScore : 0;
  const prevOfficialIds = new Set(Array.isArray(previousState?.lastOfficialIds) ? previousState.lastOfficialIds : []);

  // Critical safety rule: NEVER send Entwarnung or downgrade state when data is missing/stale
  if (!riskResult || !riskResult.dataAvailable) {
    return {
      action: "SUPPRESS_DATA_OUTAGE",
      shouldSend: false,
      reason: "Daten fehlen oder sind veraltet — keine Entwarnung gesendet.",
      nextState: {
        lastNotifiedBand: prevBand,
        lastNotifiedScore: prevScore,
        lastOfficialIds: Array.from(prevOfficialIds),
        lastNotifiedEventKey: previousState?.lastNotifiedEventKey || "",
        lastNotifiedEpochSec: previousState?.lastNotifiedEpochSec || 0,
      },
    };
  }

  const newBand = riskResult.band;
  const newScore = riskResult.score;
  const sortedOfficialIds = Array.from(new Set(officialIds)).sort();
  const hasNewOfficialId = sortedOfficialIds.some((id) => !prevOfficialIds.has(id));

  // Transition to GREEN (1–3)
  if (newBand === RISK_BAND.GREEN) {
    if (bandRank(prevBand) > bandRank(RISK_BAND.GREEN)) {
      // Only send Entwarnung if BOTH official feed and forecast data are complete/verified!
      if (!riskResult.dataComplete) {
        return {
          action: "SUPPRESS_INCOMPLETE_CLEAR",
          shouldSend: false,
          reason: "Unvollständige Daten — keine vorzeitige Entwarnung.",
          nextState: {
            lastNotifiedBand: prevBand,
            lastNotifiedScore: prevScore,
            lastOfficialIds: Array.from(prevOfficialIds),
            lastNotifiedEventKey: previousState?.lastNotifiedEventKey || "",
            lastNotifiedEpochSec: previousState?.lastNotifiedEpochSec || 0,
          },
        };
      }
      const eventKey = `${cellId}:CLEAR:${sortedOfficialIds.join(",")}`;
      if (previousState?.lastNotifiedEventKey === eventKey) {
        return {
          action: "SUPPRESS_DUPLICATE",
          shouldSend: false,
          reason: "Entwarnung bereits versendet.",
          nextState: previousState,
        };
      }
      return {
        action: "SEND_CLEAR",
        shouldSend: true,
        title: `Entwarnung · Risiko ${newScore}/10 (Grün, ${RISK_LABEL_NON_OFFICIAL})`,
        body: `Keine aktive Warnung mehr für Feld ${cellId}. Hinweis: Kein Alarmdienst.`,
        eventKey,
        nextState: {
          lastNotifiedBand: RISK_BAND.GREEN,
          lastNotifiedScore: newScore,
          lastOfficialIds: [],
          lastNotifiedEventKey: eventKey,
          lastNotifiedEpochSec: nowEpochSec,
        },
      };
    }

    return {
      action: "SUPPRESS_GREEN_APP_ONLY",
      shouldSend: false,
      reason: "Grün (1–3) wird nur in der App angezeigt.",
      nextState: {
        lastNotifiedBand: RISK_BAND.GREEN,
        lastNotifiedScore: newScore,
        lastOfficialIds: [],
        lastNotifiedEventKey: previousState?.lastNotifiedEventKey || "",
        lastNotifiedEpochSec: previousState?.lastNotifiedEpochSec || 0,
      },
    };
  }

  // YELLOW (4–6) or RED (7–10)
  const bandIncreased = bandRank(newBand) > bandRank(prevBand);
  const shouldNotify = bandIncreased || hasNewOfficialId;
  const eventKey = `${cellId}:${newBand}:${riskResult.dominantHazard}:${sortedOfficialIds.join(",")}`;

  if (!shouldNotify || previousState?.lastNotifiedEventKey === eventKey) {
    return {
      action: "SUPPRESS_DUPLICATE",
      shouldSend: false,
      reason: "Stufe bereits gemeldet oder nicht höher — keine Doppelmeldung.",
      nextState: {
        // Keep highest notified band while still elevated unless verified clear
        lastNotifiedBand: bandRank(newBand) >= bandRank(prevBand) ? newBand : prevBand,
        lastNotifiedScore: Math.max(prevScore, newScore),
        lastOfficialIds: sortedOfficialIds.length > 0 ? sortedOfficialIds : Array.from(prevOfficialIds),
        lastNotifiedEventKey: previousState?.lastNotifiedEventKey || eventKey,
        lastNotifiedEpochSec: previousState?.lastNotifiedEpochSec || 0,
      },
    };
  }

  const bandDe = newBand === RISK_BAND.RED ? "ROT" : "GELB";
  const hazardDe = HAZARD_LABELS_DE[riskResult.dominantHazard] || "Wettergefahr";
  const officialNote =
    riskResult.officialStatus === "ACTIVE"
      ? ` Amtliche Quelle: MeteoSchweiz via MeteoAlarm (${riskResult.maxOfficialSeverity}).`
      : "";

  return {
    action: bandIncreased ? "SEND_ESCALATION" : "SEND_NEW_OFFICIAL",
    shouldSend: true,
    title: `${bandDe} · Risiko ${newScore}/10 (${RISK_LABEL_NON_OFFICIAL}) — ${hazardDe}`,
    body: `Feld ${cellId}.${officialNote} Kein Alarmdienst: Für Alarme MeteoSchweiz-App oder Alertswiss nutzen.`,
    eventKey,
    nextState: {
      lastNotifiedBand: newBand,
      lastNotifiedScore: newScore,
      lastOfficialIds: sortedOfficialIds,
      lastNotifiedEventKey: eventKey,
      lastNotifiedEpochSec: nowEpochSec,
    },
  };
}

/**
 * Resolves FCM target respecting strict test mode:
 * while testMode !== false, sends ONLY to admin testDeviceToken (never public topics).
 */
export function resolvePushTarget({ topic, testMode = true, testDeviceToken = "" }) {
  if (testMode !== false) {
    const cleanToken = String(testDeviceToken || "").trim();
    if (!cleanToken) {
      return { canSend: false, mode: "TEST_MODE_NO_TOKEN", reason: "TEST_DEVICE_FCM_TOKEN fehlt." };
    }
    return { canSend: true, mode: "TEST_DEVICE", token: cleanToken };
  }
  const cleanTopic = String(topic || "").trim();
  if (!/^[a-zA-Z0-9-_.~%]+$/.test(cleanTopic)) {
    return { canSend: false, mode: "INVALID_TOPIC", reason: "Ungültiger Topic-Name." };
  }
  return { canSend: true, mode: "TOPIC", topic: cleanTopic };
}

/**
 * Dead-man-switch evaluator: alarms if > 15 minutes (900 s) elapsed since last successful run.
 */
export function evaluateWatchdog({
  lastSuccessEpochSec,
  lastAlarmEpochSec = 0,
  nowEpochSec,
  maxSilenceSec = 15 * 60,
  cooldownSec = 30 * 60,
}) {
  if (!Number.isFinite(lastSuccessEpochSec) || lastSuccessEpochSec <= 0) {
    const inCooldown = lastAlarmEpochSec > 0 && nowEpochSec - lastAlarmEpochSec < cooldownSec;
    return {
      shouldAlarm: !inCooldown,
      silenceMinutes: null,
      reason: "Noch kein erfolgreicher Backend-Lauf protokolliert.",
    };
  }
  const silenceSec = nowEpochSec - lastSuccessEpochSec;
  if (silenceSec <= maxSilenceSec) {
    return { shouldAlarm: false, silenceMinutes: Math.floor(silenceSec / 60), reason: "OK" };
  }
  const inCooldown = lastAlarmEpochSec > 0 && nowEpochSec - lastAlarmEpochSec < cooldownSec;
  return {
    shouldAlarm: !inCooldown,
    silenceMinutes: Math.floor(silenceSec / 60),
    reason: `Kein erfolgreicher Lauf seit ${Math.floor(silenceSec / 60)} Minuten (Limit: ${Math.floor(maxSilenceSec / 60)} Min.).`,
  };
}
