/**
 * Official MeteoAlarm Atom feed fetcher and polygon matcher for Switzerland & Liechtenstein.
 * Uses the wildcard Accept header and strictly filters expired, cancelled, and superseded alerts.
 */

import { isPointInPolygon } from "./grid.js";

export const METEOALARM_CH_URL = "https://feeds.meteoalarm.org/feeds/meteoalarm-legacy-atom-switzerland";
export const METEOALARM_SOURCE_LABEL = "MeteoSchweiz via MeteoAlarm";
export const METEOALARM_MAX_AGE_SEC = 60 * 60; // 60 min staleness threshold

function extractTagText(block, tagName) {
  const re = new RegExp(
    `<(?:[a-zA-Z0-9_-]+:)?${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:[a-zA-Z0-9_-]+:)?${tagName}>`,
    "i"
  );
  const m = block.match(re);
  return m ? decodeXmlEntities(m[1].trim()) : "";
}

function extractAllTagTexts(block, tagName) {
  const re = new RegExp(
    `<(?:[a-zA-Z0-9_-]+:)?${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:[a-zA-Z0-9_-]+:)?${tagName}>`,
    "gi"
  );
  const out = [];
  let m;
  while ((m = re.exec(block)) !== null) {
    out.push(m[1].trim());
  }
  return out;
}

function extractPolygonWebLink(block) {
  const re = /<link\s+([^>]*?)\/?>/gi;
  let m;
  let fallback = "";
  while ((m = re.exec(block)) !== null) {
    const attrs = m[1];
    const hrefM = attrs.match(/href="([^"]+)"/i);
    const typeM = attrs.match(/type="([^"]+)"/i);
    if (!hrefM) continue;
    const href = decodeXmlEntities(hrefM[1].trim());
    if (!href.startsWith("https://")) continue;
    if (typeM && typeM[1].toLowerCase() === "application/cap+xml") continue;
    if (href.includes("polygon=")) return href;
    if (!fallback) fallback = href;
  }
  return fallback || "https://www.meteoalarm.org";
}

function decodeXmlEntities(s) {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

export function parseCapPolygon(raw) {
  const pts = [];
  for (const tok of String(raw || "").trim().split(/\s+/)) {
    const parts = tok.split(",");
    if (parts.length !== 2) continue;
    const lat = Number(parts[0]);
    const lon = Number(parts[1]);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    if (lat < -90 || lat > 90 || lon < -180 || lon > 180) continue;
    pts.push([lat, lon]);
  }
  return pts.length >= 3 ? pts : [];
}

function extractRefIds(raw) {
  const ids = new Set();
  for (const tok of String(raw || "").trim().split(/\s+/)) {
    const parts = tok.replace(/"/g, "").split(",");
    const id = parts.length >= 2 ? parts[1].trim() : parts[0].trim();
    if (id) ids.add(id);
  }
  return ids;
}

export function parseMeteoAlarmAtom(xmlText) {
  const text = String(xmlText || "").trim();
  if (!text.includes("<feed") || !text.includes("</feed>")) {
    throw new Error("Ungültiges oder unvollständiges MeteoAlarm-XML.");
  }
  const entryParts = text.split(/<entry(?:\s[^>]*)?>/i);
  const header = entryParts[0] || "";
  const feedUpdatedIso = extractTagText(header, "updated");
  const feedUpdatedMs = Date.parse(feedUpdatedIso);
  const feedUpdatedEpochSec = Number.isFinite(feedUpdatedMs) ? Math.floor(feedUpdatedMs / 1000) : null;

  const entries = [];
  let validPolygonEntryCount = 0;
  for (let i = 1; i < entryParts.length; i++) {
    const block = entryParts[i].split(/<\/entry>/i)[0] || "";
    const polygons = extractAllTagTexts(block, "polygon").map(parseCapPolygon).filter((p) => p.length >= 3);
    if (polygons.length > 0) validPolygonEntryCount++;
    entries.push({
      identifier: extractTagText(block, "identifier"),
      event: extractTagText(block, "event"),
      title: extractTagText(block, "title"),
      areaDesc: extractTagText(block, "areaDesc"),
      severity: extractTagText(block, "severity"),
      status: extractTagText(block, "status"),
      msgType: extractTagText(block, "message_type") || extractTagText(block, "msgType"),
      responseType: extractTagText(block, "responseType"),
      references: extractTagText(block, "references"),
      sentIso: extractTagText(block, "sent") || extractTagText(block, "updated"),
      onsetIso: extractTagText(block, "onset"),
      expiresIso: extractTagText(block, "expires"),
      linkUrl: extractPolygonWebLink(block),
      polygons,
    });
  }
  return { feedUpdatedIso, feedUpdatedEpochSec, entries, validPolygonEntryCount };
}

export function evaluateFeedForCell(feed, lat, lon, nowEpochSec) {
  if (!feed || !feed.feedUpdatedEpochSec) {
    return { status: "NO_DATA", alerts: [], reason: "Feed ohne gültigen Zeitstempel." };
  }
  if (nowEpochSec - feed.feedUpdatedEpochSec > METEOALARM_MAX_AGE_SEC) {
    return { status: "NO_DATA", alerts: [], reason: "MeteoAlarm-Feed veraltet (> 60 Min.)." };
  }
  if (feed.entries.length > 0 && feed.validPolygonEntryCount === 0) {
    return { status: "NO_DATA", alerts: [], reason: "Keine gültigen Polygone im Feed." };
  }

  const superseded = new Set();
  for (const e of feed.entries) {
    const mt = e.msgType.toLowerCase();
    const rt = e.responseType.toLowerCase();
    if (mt === "cancel" || rt === "allclear" || mt === "update") {
      for (const id of extractRefIds(e.references)) superseded.add(id);
    }
  }

  const alerts = [];
  for (const e of feed.entries) {
    if (!e.polygons.some((p) => isPointInPolygon(lat, lon, p))) continue;
    if (e.identifier && superseded.has(e.identifier)) continue;
    if (e.status && e.status.toLowerCase() !== "actual") continue;
    if (e.msgType.toLowerCase() === "cancel" || e.responseType.toLowerCase() === "allclear") continue;
    const expMs = Date.parse(e.expiresIso);
    if (!Number.isFinite(expMs)) {
      return { status: "NO_DATA", alerts: [], reason: "Warnung ohne gültige Ablaufzeit." };
    }
    if (Math.floor(expMs / 1000) <= nowEpochSec) continue;
    alerts.push({
      identifier: e.identifier,
      headline: e.event || e.title || "Amtliche Wetterwarnung",
      severity: e.severity || "Unknown",
      areaDesc: e.areaDesc || "",
      onsetIso: e.onsetIso,
      expiresIso: e.expiresIso,
      sentIso: e.sentIso,
      linkUrl: e.linkUrl,
      source: METEOALARM_SOURCE_LABEL,
    });
  }

  return {
    status: alerts.length > 0 ? "ACTIVE" : "CLEAR",
    alerts,
    feedUpdatedEpochSec: feed.feedUpdatedEpochSec,
    source: METEOALARM_SOURCE_LABEL,
  };
}

export async function fetchLiveMeteoAlarmFeed(userAgent = "CyberWeatherFunctions/1.0") {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25000);
  try {
    const resp = await fetch(METEOALARM_CH_URL, {
      headers: { "User-Agent": userAgent, Accept: "*/*" },
      signal: controller.signal,
    });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status} von feeds.meteoalarm.org`);
    }
    const xml = await resp.text();
    return parseMeteoAlarmAtom(xml);
  } finally {
    clearTimeout(timer);
  }
}
