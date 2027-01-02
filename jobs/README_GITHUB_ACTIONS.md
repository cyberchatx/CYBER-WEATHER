# CYBER WEATHER — Hintergrundjobs ohne Firebase-Blaze (Spark + GitHub Actions)

Diese Variante benötigt **weder** den Firebase-Blaze-Tarif **noch** Cloud Functions.
Firebase bleibt vollständig im kostenlosen **Spark-Tarif** (Firestore, Auth, optional Hosting).
Alle Hintergrundjobs laufen über **GitHub Actions Cron** als Node.js-Skripte mit `firebase-admin`.

## Benötigte Ordner im privaten GitHub-Repository
- `jobs/` (`package.json`, `src/hourly_job.js`, `src/daily_job.js`, `src/spark_store.js`, `src/usage_meter.js`, `src/firebase_client.js`)
- `functions/src/` (reine JS-Adapter-, Aggregations-, Lern- & Diagnose-Module — **kein** `npm install` in `functions/` nötig!)
- `.github/workflows/weather-hourly.yml`
- `.github/workflows/weather-daily.yml`

## Schritt-für-Schritt-Einrichtung

### 1. Privates GitHub-Repository anlegen
1. Öffne [github.com/new](https://github.com/new).
2. Name z. B. `cyber-weather-jobs`, Sichtbarkeit **Private** wählen.
3. Code hochladen (`git push`), sodass `jobs/`, `functions/src/` und `.github/workflows/` enthalten sind.
   *(Hinweis: Niemals eine `.json`-Service-Account-Datei committen! Sie steht bereits in `.gitignore`.)*

### 2. Firebase Service-Account-Key erstellen (Spark-Tarif reicht)
1. Öffne die **Firebase Console** → Projekt `gen-lang-client-0123654135`.
2. Zahnrad-Symbol → **Project settings** → Tab **Service accounts**.
3. Klicke **Generate new private key** → `.json`-Datei lokal herunterladen.
4. Datei sicher aufbewahren und **nach dem Eintragen als GitHub Secret lokal löschen** (oder verschlüsselt sichern).

### 3. GitHub Repository Secrets anlegen
Im privaten Repository: **Settings → Secrets and variables → Actions → New repository secret**:

| Secret-Name | Pflicht | Inhalt |
|---|---|---|
| `FIREBASE_SERVICE_ACCOUNT_JSON` | **Pflicht** | Kompletter Inhalt der heruntergeladenen Service-Account-JSON-Datei |
| `FIRESTORE_DATABASE_ID` | Optional | `ai-studio-android-cyberwea-39b6b8cf-3660-4696-965b-752a831d41c0` (ist auch als Standard hinterlegt) |
| `WEATHER_CONTACT_EMAIL` | Empfohlen | Kontakt-E-Mail für den `User-Agent` von MET Norway / NWS (z. B. deine E-Mail) |
| `OPEN_METEO_API_KEY` | Optional | Nur falls du einen eigenen Open-Meteo-Key hast (sonst leer lassen) |

### 4. Workflows aktivieren & ersten Testlauf starten
1. Im privaten Repository auf den Tab **Actions** wechseln.
2. Falls angezeigt, **I understand my workflows, go ahead and enable them** bestätigen.
3. **Weather Hourly Ingest & Verification (Spark)** auswählen → **Run workflow** → auf grünen Haken prüfen.
4. Danach **Weather Daily Learning, Rollback & Compaction (Spark)** auswählen → **Run workflow**.
5. In der App unter **Status** erscheinen anschließend:
   - Letzter Job-Lauf, Nachhol-Stunden & Fehlschläge (`job_runs_server`, `system_heartbeats_server`)
   - Aktive Version, Gewichte, Fehlerbasis, Rollbacks & gesperrte Konfigurationen
   - Geschätzter Spark-Tagesverbrauch (`spark_usage_server/latest`: Reads / Writes / Deletes in %)

## Wichtiger Hinweis zu GitHub Actions Cron
- Zeitpläne (`cron: '15 * * * *'` und `cron: '15 2 * * *'`) können sich auf GitHub je nach Auslastung um einige Minuten verzögern oder selten ausfallen.
- Der stündliche Job erkennt verpasste Stunden automatisch über `lastSuccessHourEpochSec` und holt Beobachtungen & fällige Vergleiche beim nächsten Lauf nach (gedeckelt auf max. 12 Stunden Nachholfenster).
- Ein kompaktes Tages-Ledger (`evaluations_server/{locationId}_{dateUtc}`) verhindert doppelte Auswertungen.
- **Standorte:** Maximal 5 aktive, auf `0.1°` gerundete Standorte aus `user_locations` werden pro Lauf verarbeitet.
- **Geschätzter Spark-Verbrauch bei 5 Standorten:** ~600–1.000 Writes/Tag (< 5 % des 20.000-Writes/Tag-Limits) und ~1.500–3.000 Reads/Tag (< 6 % des 50.000-Reads/Tag-Limits).

## Hinweis zur Sicherheitsgrenze bei GitHub
- Ein privates GitHub-Repository schützt Code und Logs. GitHub Actions im Free-Tarif bietet 2.000 kostenlose Minuten/Monat für private Repos (bei ~30 s/Lauf ≈ 370 Min./Monat für 24 stündliche + 1 täglichen Lauf).
