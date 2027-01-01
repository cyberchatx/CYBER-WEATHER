function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = String(text);
  return node;
}

function fmtAgeSec(epochSec) {
  if (!epochSec) return "—";
  const diff = Math.max(0, Math.floor(Date.now() / 1000) - epochSec);
  if (diff < 60) return `vor ${diff}s`;
  if (diff < 3600) return `vor ${Math.floor(diff / 60)} min`;
  return `vor ${Math.floor(diff / 3600)} h ${Math.floor((diff % 3600) / 60)} min`;
}

function fmtTime(epochSec) {
  if (!epochSec) return "—";
  return new Date(epochSec * 1000).toLocaleString("de-DE");
}

function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

async function loadStatus() {
  const errBox = document.getElementById("errorBox");
  errBox.classList.add("hidden");
  try {
    const resp = await fetch("/api/status");
    const data = await resp.json();
    if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);

    const last = data.lastRun;
    document.getElementById("lastRunAge").textContent = last ? fmtAgeSec(last.createdAtEpochSec) : "Kein Lauf";
    const statusEl = document.getElementById("lastRunStatus");
    statusEl.textContent = last ? `${last.status} · ${last.durationMs} ms` : "Noch keine Daten gesammelt";
    statusEl.className = "sub " + (last?.status === "OK" ? "ok" : last?.status === "PARTIAL" ? "warn" : "err");

    const staleStations = (data.stationGaps || []).filter((s) => s.metarMissingOrStale || s.mixMissingOrStale).length;
    document.getElementById("gapCount").textContent = `${(data.runGaps || []).length} / ${staleStations}`;
    document.getElementById("savedCount").textContent = last ? `${last.forecastsSaved} / ${last.mixSaved ?? 0}` : "0 / 0";
    document.getElementById("dupCount").textContent = last
      ? `Duplikate ignoriert: ${(last.forecastsSkippedDup || 0) + (last.observationsSkippedDup || 0) + (last.mixSkippedDup || 0)}`
      : "Duplikate: —";
    document.getElementById("errCount").textContent = last ? String(last.errorCount || 0) : "0";
    document.getElementById("dbId").textContent = `DB: ${String(data.databaseId || "—").slice(0, 28)}…`;

    // Run gaps
    const gapsList = document.getElementById("runGapsList");
    clear(gapsList);
    if (!data.runGaps || data.runGaps.length === 0) {
      gapsList.appendChild(el("div", "row-card ok", "Keine Zeitlücken über dem Schwellwert in den geladenen Läufen."));
    } else {
      for (const g of data.runGaps) {
        gapsList.appendChild(
          el("div", "row-card warn", `Lücke: ${g.durationMinutes} min (${fmtTime(g.fromEpochSec)} → ${fmtTime(g.toEpochSec)})`)
        );
      }
    }

    // 20 Stations coverage table
    const tbody = document.getElementById("stationsBody");
    clear(tbody);
    for (const s of data.stationGaps || []) {
      const tr = document.createElement("tr");
      tr.appendChild(el("td", "", `${s.icao} · ${s.city}`));
      tr.appendChild(el("td", "", s.region));
      tr.appendChild(
        el("td", s.metarMissingOrStale ? "err" : "ok", s.metarAgeMin == null ? "FEHLT" : `${s.metarAgeMin} min`)
      );
      tr.appendChild(
        el("td", s.mixMissingOrStale ? "err" : "ok", s.mixAgeMin == null ? "FEHLT" : `${s.mixAgeMin} min`)
      );
      tr.appendChild(
        el(
          "td",
          "",
          s.tempC == null ? "—" : `${s.tempC.toFixed(1)}°C (${s.tempUsedMix ? "Mix" : "Einzel"})`
        )
      );
      const warnText =
        s.warningStatus === "ACTIVE"
          ? "AKTIVE WARNUNG"
          : s.warningStatus === "VERIFIED_CLEAR"
            ? "Bestätigt frei"
            : "Keine Warndaten";
      tr.appendChild(el("td", s.warningStatus === "ACTIVE" ? "err" : s.warningStatus === "VERIFIED_CLEAR" ? "ok" : "warn", warnText));
      tbody.appendChild(tr);
    }

    // Recent runs + errors verbatim
    const runsList = document.getElementById("runsList");
    clear(runsList);
    if (!data.runs || data.runs.length === 0) {
      runsList.appendChild(el("div", "row-card", "Noch keine Server-Läufe in collection_runs_server vorhanden."));
    } else {
      for (const r of data.runs) {
        const card = el("div", "row-card");
        const titleClass = r.status === "OK" ? "ok" : r.status === "PARTIAL" ? "warn" : "err";
        card.appendChild(el("strong", titleClass, `${r.status} · ${fmtTime(r.createdAtEpochSec)} (${r.stationsProcessed} Stationen)`));
        card.appendChild(
          el(
            "div",
            "sub",
            `+${r.forecastsSaved} Prognosen · +${r.observationsSaved} METAR · +${r.mixSaved || 0} Mix · ${r.errorCount || 0} Fehler`
          )
        );
        for (const e of r.errors || []) {
          card.appendChild(el("div", "err", `• ${e}`));
        }
        runsList.appendChild(card);
      }
    }
  } catch (err) {
    errBox.textContent = `Fehler beim Laden des Status: ${err.message}`;
    errBox.classList.remove("hidden");
  }
}

document.getElementById("refreshBtn").addEventListener("click", loadStatus);
loadStatus();
