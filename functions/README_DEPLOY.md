# CYBER WEATHER — Deployment-Anleitung (Cloud Functions & FCM)

Dieses Backend kann in AI Studio **nicht direkt bereitgestellt oder für FCM/Blaze freigeschaltet werden**, da dafür der Firebase-Blaze-Tarif, Secret Manager, Cloud Scheduler und Firebase Cloud Messaging in deinem eigenen Projekt erforderlich sind. Der komplette, getestete Code liegt einsatzbereit in `/functions/` und `/firestore.rules`.

**Projekt-ID:** `gen-lang-client-0123654135`  
**Firestore-Datenbank:** `ai-studio-android-cyberwea-39b6b8cf-3660-4696-965b-752a831d41c0`  
**Region:** `europe-west6` (Zürich)

---

## 1. Voraussetzungen in der Firebase / Google Cloud Console

1. **Blaze-Tarif aktivieren:** Firebase Console → Projekt `gen-lang-client-0123654135` → *Usage and billing* → auf **Blaze (Pay-as-you-go)** umstellen (mit niedrigem Budget-Alarm z. B. 5 CHF/Monat).
2. **APIs aktivieren** (Google Cloud Console → *APIs & Services*):
   - Cloud Functions API
   - Cloud Build API
   - Cloud Scheduler API
   - Secret Manager API
   - Firebase Cloud Messaging API (V1)
3. **Firebase Cloud Messaging (FCM):** Firebase Console → *Project Settings* → *Cloud Messaging* prüfen, ob die Firebase Cloud Messaging API (V1) aktiv ist.

---

## 2. Lokal installieren & anmelden

```bash
npm install -g firebase-tools
firebase login
firebase use gen-lang-client-0123654135

cd functions
npm install
npm test
cd ..
```

---

## 3. Secrets in Secret Manager anlegen

**Keine Secrets im Code oder in Git speichern!**

1. Öffne die Android-App **CYBER WEATHER** → Tab **Status** → kopiere deinen **FCM-Gerätetoken**.
2. Setze den Test-Token als Secret:

```bash
firebase functions:secrets:set TEST_DEVICE_FCM_TOKEN
```

3. *(Optional, empfohlen für den 15-Minuten-Totmannschalter / Watchdog)* Webhook-URL setzen (z. B. Slack, Discord, Pushover oder Mail-Relay):

```bash
firebase functions:secrets:set ALERT_WEBHOOK_URL
```

4. *(Empfohlen für MET Norway & NWS Pflicht-User-Agent)* Kontakt-E-Mail setzen:

```bash
firebase functions:secrets:set WEATHER_CONTACT_EMAIL
```

5. *(Optional, nur bei kommerziellem Open-Meteo-Tarif)* API-Key serverseitig setzen:

```bash
firebase functions:secrets:set OPEN_METEO_API_KEY
```

*(Wenn kein `ALERT_WEBHOOK_URL` gesetzt werden soll, bitte vor dem Deploy einen leeren String setzen oder das Secret im Code optional behandeln — der Watchdog schickt dir auf jeden Fall einen FCM-Push an `TEST_DEVICE_FCM_TOKEN`.)*

---

## 4. Deployen

```bash
firebase deploy --only firestore:rules,functions
```

Nach dem Deploy laufen automatisch 9 geplante Cloud Functions (Region `europe-west6`):

| Funktion | Intervall | Aufgabe |
|---|---|---|
| `checkOfficialWarnings5m` | alle 5 Min. | MeteoAlarm CH/LI Atom-Feed (`Accept: */*`), Polygon-Matching, Mindeststufe erzwingen, Push/Entwarnung |
| `updateForecastRisk30m` | alle 30 Min. | Open-Meteo Batch für alle **141 Felder** (~20 km CH/LI), Risiko 1–10 (`nicht amtlich`), Push/Entwarnung |
| `hourlyCollector` | stündlich | 20 Flughäfen weltweit (Open-Meteo + METAR `aviationweather.gov`) für „Unsere Trefferquote“ |
| `dailyPreviousRunsWeights` | täglich 01:30 UTC | Open-Meteo Previous Runs API für Startgewichte & Bias-Korrektur |
| `heartbeatWatchdog5m` | alle 5 Min. | Totmannschalter: Alarm an dich, falls > 15 Min. kein erfolgreicher Lauf erfolgt (30 Min. Cooldown) |
| `multiSourceIngestHourly` | stündlich (`15 * * * *`) | Unabhängige Adapter je gerundetem Standort (`user_locations`, 0,1°), unveränderliche Speicherung von API- & Gesamtprognosen inkl. Lernversion & Bias-Anwendung |
| `hourlyVerificationJob` | stündlich (`45 * * * *`) | Nächste echte Wetterstation (METAR) je Standort, abgelaufene Zielzeiten prüfen (nie doppelt dank `evaluations_server`), dauerhafte Fehlerhistorie inkl. Wetterlage |
| `dailyLearningJob` | täglich (`0 2 * * *`) | Pro Standort aus voller Fehlerhistorie lernen, Backtest vor Schattenbetrieb, Rollback auf besten validierten Stand (`> 5 %` in 3 Zyklen), Fehlerdiagnose & Sperre verworfener Konfigurationen |
| `compactOldDataDaily` | täglich 03:15 UTC | Verdichtet Roh-Fehlerdaten älter als 90 Tage in `error_rollups_server` zur Kostenbegrenzung |

---

## 5. Testmodus prüfen & erst danach freigeben

Standardmässig ist **`testMode = true`**. Solange `system_config_server/alerts` nicht existiert oder `testMode` nicht explizit `false` ist, gehen **alle Push-Meldungen ausschliesslich an dein Testgerät** (`TEST_DEVICE_FCM_TOKEN`) — niemals an öffentliche Topics.

**Erst wenn du alle Tests auf deinem Gerät erfolgreich geprüft hast:**
1. Firebase Console → Firestore Database → Datenbank `ai-studio-android-cyberwea-39b6b8cf-3660-4696-965b-752a831d41c0`
2. Sammlung `system_config_server` → Dokument `alerts` anlegen
3. Feld `testMode` (Boolean) = `false` setzen

Ab diesem Moment werden Meldungen an die anonymen Zellen-Topics (`cw_chli_rXX_cYY`) gesendet. Der Server speichert dabei **keine Benutzerstandorte**.

---

## 6. Externes Notfall-Monitoring (E-Mail an `djcyberpanther1598@gmail.com`)

Falls Cloud Functions komplett ausfallen sollten (sodass selbst `heartbeatWatchdog5m` nicht mehr läuft), richte zusätzlich in Google Cloud Monitoring ein externes Alerting ein:
- Google Cloud Console → *Monitoring* → *Alerting* → *Notification Channels* → E-Mail `djcyberpanther1598@gmail.com` hinzufügen.
- Alert Policy für Metrik `cloudfunctions.googleapis.com/function/execution_count` auf `checkOfficialWarnings5m`: **Absence of data for 15 minutes** → E-Mail senden.

---

## 7. Kosten- & Gratis-Limit-Hinweis

- **Open-Meteo Gratis-Tarif** (nicht kommerziell, max. 10.000 gewichtete Abrufe/Tag):
  - 141 Felder × 48 Läufe/Tag (alle 30 Min., 5 stündliche Variablen) = **6.768** Abrufe/Tag (288 Batch-HTTP-Requests/Tag)
  - 20 Flughäfen × 24 h = **480** Abrufe/Tag
  - Previous Runs (täglich, Faktor 2) = **40** Abrufe/Tag
  - **Gesamt: ~7.288 / 10.000 Abrufe pro Tag** (~27 % Reserve)
- **Achtung:** Google Cloud NAT/egress IPs können geteilt werden, und bei **kommerzieller Nutzung** verlangt Open-Meteo einen kostenpflichtigen API-Plan (`OPEN_METEO_API_KEY`).
- **MeteoAlarm Atom-Feed:** 288 Abrufe/Tag (alle 5 Min.)
- **aviationweather.gov METAR:** 24 gebündelte Abrufe/Tag (1×/Stunde)
