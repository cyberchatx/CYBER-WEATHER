# CYBER WEATHER Collector Server

Dieser Node.js-Server teilt **exakt dieselbe Firestore-Datenbank** wie die Android-App:
- Projekt-ID: `gen-lang-client-0123654135`
- Datenbank-ID: `ai-studio-android-cyberwea-39b6b8cf-3660-4696-965b-752a831d41c0`

Alle Server-Sammlungen (`forecasts_server`, `observations_server`, `mix_forecasts_server`, `model_weights_server`, `collection_runs_server`) sind in `firestore.rules` für Clients **strikt schreibgeschützt** (`allow create, update, delete: if false`). Nur dieser Server darf über den Firebase Admin SDK schreiben.

## Endpunkte
- `POST /api/collect` — geschützt mit `Authorization: Bearer $COLLECT_SECRET` (kein `setInterval`!)
- `GET /` — Statusseite (Lücken > 90 min, Fehlerprotokoll, 20-Stationen-Abdeckung)
- `GET /api/status` — JSON-Status inkl. Zeitlücken und Stationsalter
- `GET /api/gaps` — JSON der erkannten Lauf-Lücken
- `GET /api/mix/:stationId` — gespeicherte Mix-Prognosen einer Station
- `GET /healthz` — Health-Check

## Deployment (Google Cloud Run)
1. Secret setzen (niemals im Repo speichern!):
   ```bash
   export COLLECT_SECRET="$(openssl rand -hex 32)"
   gcloud run deploy cyber-weather-collector \
     --source ./collector-server \
     --region europe-west2 \
     --set-env-vars "FIRESTORE_PROJECT_ID=gen-lang-client-0123654135,FIRESTORE_DATABASE_ID=ai-studio-android-cyberwea-39b6b8cf-3660-4696-965b-752a831d41c0,COLLECT_SECRET=${COLLECT_SECRET}" \
     --allow-unauthenticated
   ```
2. Stündlichen externen Cron-Job (z. B. Cloud Scheduler) anlegen:
   ```bash
   gcloud scheduler jobs create http cyber-weather-hourly \
     --schedule="5 * * * *" \
     --uri="https://<DEINE-CLOUD-RUN-URL>/api/collect" \
     --http-method=POST \
     --headers="Authorization=Bearer ${COLLECT_SECRET}"
   ```
3. URL in der Android-App im Tab **Status** optional zum Testen eintragen (Secret wird dort nur im RAM verwendet).
