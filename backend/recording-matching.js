"use strict";

const SEARCH_COUNT = 8;
const CACHE_MS = 10 * 60 * 1000;
const TIMEOUT_MS = 25_000;
const MINUTE_MS = 60_000;
const MAX_DURATION_MS = 240 * MINUTE_MS;
const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/;
const SOUNDCLOUD_PATH = /^\/[a-z0-9_-]{1,100}\/[a-z0-9_-]{1,160}\/?$/i;

function recordingUrl(raw) {
  if (typeof raw !== "string" || raw.length > 1000) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" || url.port || url.username || url.password) return null;
    if (url.hostname === "www.youtube.com" && url.pathname === "/watch") {
      const id = url.searchParams.get("v");
      if (YOUTUBE_ID.test(id || "")) return "https://www.youtube.com/watch?v=" + id;
    }
    if (url.hostname === "soundcloud.com" && SOUNDCLOUD_PATH.test(url.pathname) &&
        !/^\/(?:discover|search|you|pages|stations|charts|stream|upload|settings)\//i.test(url.pathname)) {
      return "https://soundcloud.com" + url.pathname.replace(/\/$/, "");
    }
  } catch {}
  return null;
}

function trackInput(raw) {
  function field(name) {
    if (typeof raw?.[name] !== "string") return null;
    const value = raw[name].trim();
    return value && value.length <= 280 && !/[\u0000-\u001f\u007f]/.test(value) ? value : null;
  }
  const title = field("title"), artist = field("artist");
  if (!title || !artist) return null;
  const durationMs = validDuration(raw.durationMs);
  return { title, artist, durationMs };
}

function validDuration(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= MAX_DURATION_MS
    ? Math.round(value) : null;
}

function words(raw) {
  return String(raw || "").normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase()
    .match(/[\p{L}\p{N}]+/gu) || [];
}

function normalized(raw) {
  return words(raw).join(" ");
}

function containsName(credit, artist) {
  const people = artist.split(/[,;]|\s(?:&|feat\.?)\s/i).map(normalized).filter(Boolean);
  return people.length > 0 && people.every(name => (" " + normalized(credit) + " ").includes(" " + name + " "));
}

function catalogNumber(raw) {
  return normalized(raw).match(/\b(bwv|kv|k|rv|hwv|hob|d|op|woo)\s*(\d{1,5}[a-z]?)\b/)?.slice(1).join(" ") || null;
}

const ROMAN = { i: 1, ii: 2, iii: 3, iv: 4, v: 5, vi: 6, vii: 7, viii: 8, ix: 9, x: 10 };
const NAMED_MOVEMENT = /\b(?:movement|movimento|mvt)\s*\.?\s*(\d{1,2}|viii|vii|iii|vi|iv|ii|ix|x|v|i)\b/i;
const INDEXED_MOVEMENT = /([:;])\s*(?:no\.?\s*|n\.\s*)?(\d{1,2}|viii|vii|iii|vi|iv|ii|ix|x|v|i)(?=[.\s,):\-])/i;
function movement(raw) {
  const title = String(raw || "").toLowerCase();
  const named = NAMED_MOVEMENT.exec(title);
  const indexed = INDEXED_MOVEMENT.exec(title);
  const value = named?.[1] || indexed?.[2];
  return value ? ROMAN[value] || Number(value) || null : null;
}

function movementRange(raw) {
  const match = /[:;]\s*(\d{1,2})\s*[-–—]\s*(\d{1,2})(?=\D|$)/.exec(String(raw || ""));
  return match ? match[1] + "-" + match[2] : null;
}

function titleTokens(raw) {
  // Normalize "No. 1" and "I." to the same evidence. The index itself is
  // checked separately, and numeric ranges retain both numbers as words.
  const title = String(raw || "");
  if (movementRange(title)) return words(title);
  return words(title.replace(NAMED_MOVEMENT, " ").replace(INDEXED_MOVEMENT, "$1 "));
}

const VARIANT = /\b(?:live|remix|nightcore|karaoke|cover|sped up|slowed down|instrumental version|8d audio)\b/g;
function variants(raw) {
  // "Recital live" is relevant; "Album Cover" describes artwork, not audio.
  return new Set(normalized(raw).replace(/\balbum cover\b/g, "").match(VARIANT) || []);
}

function providerCandidate(entry, source) {
  if (!entry || typeof entry !== "object" || typeof entry.title !== "string" || !entry.title.trim()) return null;
  if (entry.is_live || entry.live_status === "is_live" || entry.live_status === "is_upcoming") return null;
  const url = source === "youtube" && typeof entry.id === "string" && YOUTUBE_ID.test(entry.id)
    ? "https://www.youtube.com/watch?v=" + entry.id
    : recordingUrl(entry.webpage_url || entry.url);
  if (!url || (source === "youtube" ? !url.startsWith("https://www.youtube.com/") : !url.startsWith("https://soundcloud.com/"))) {
    return null;
  }
  return {
    url,
    title: entry.title.trim().slice(0, 400),
    artist: [entry.artist, entry.creator, entry.uploader, entry.channel].find(x => typeof x === "string" && x.trim())?.trim().slice(0, 200) || "",
    durationMs: validDuration(typeof entry.duration === "number" ? entry.duration * 1000 : null),
  };
}

function rankRecordings(track, entries, source) {
  const titleWords = [...new Set(titleTokens(track.title))];
  const wantedRange = movementRange(track.title);
  const wantedNumber = catalogNumber(track.title), wantedMovement = wantedRange ? null : movement(track.title);
  const wantedVariants = variants(track.title);
  const seen = new Set();
  const found = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    const candidate = providerCandidate(entry, source);
    if (!candidate || seen.has(candidate.url)) continue;
    seen.add(candidate.url);
    const itemWords = new Set(titleTokens(candidate.title));
    const overlap = titleWords.length ? titleWords.filter(word => itemWords.has(word)).length / titleWords.length : 0;
    const number = catalogNumber(candidate.title);
    const index = movement(candidate.title), range = movementRange(candidate.title);
    const performer = containsName(candidate.artist, track.artist) || containsName(candidate.title, track.artist);
    const diff = track.durationMs && candidate.durationMs ? Math.abs(track.durationMs - candidate.durationMs) : null;
    const close = diff !== null && diff <= Math.min(8000, Math.max(3000, track.durationMs * 0.035));
    const durationWayOff = diff !== null && diff > Math.max(20_000, track.durationMs * 0.18);
    const conflicting = Boolean((wantedNumber && number && wantedNumber !== number) ||
      (wantedMovement && index && wantedMovement !== index) ||
      (wantedRange && range && wantedRange !== range) || durationWayOff ||
      [...variants(candidate.title)].some(word => !wantedVariants.has(word)));
    if (conflicting || overlap < 0.55) continue;
    const confirmedTitle = overlap === 1 && (!wantedNumber || number === wantedNumber) &&
      (!wantedMovement || index === wantedMovement) && (!wantedRange || range === wantedRange);
    const safe = confirmedTitle && performer && close;
    const score = Math.round(overlap * 45 + (performer ? 30 : 0) + (close ? 25 : 0));
    const missing = [];
    if (!confirmedTitle) missing.push("title/movement");
    if (!performer) missing.push("performer");
    if (!close) missing.push("duration");
    found.push({ ...candidate, score, reason: safe ? "Title, performer and duration match" : "Check " + missing.join(", "), safe });
  }
  found.sort((a, b) => Number(b.safe) - Number(a.safe) || b.score - a.score);
  const confirmed = found.filter(x => x.safe);
  const publicResult = ({ safe, ...candidate }) => candidate;
  if (confirmed.length === 1) {
    return { status: "matched", selected: publicResult(confirmed[0]), alternatives: found.slice(0, 5).map(publicResult) };
  }
  return { status: found.length ? "ambiguous" : "not_found", selected: null, alternatives: found.slice(0, 5).map(publicResult) };
}

function createRecordingMatcher({ execute, getSource, now = Date.now, timeout = TIMEOUT_MS }) {
  const cache = new Map(), pending = new Map();
  async function lookup(raw) {
    const track = trackInput(raw);
    if (!track) { const error = new Error("Provide a title and performer."); error.status = 400; throw error; }
    const source = getSource() === "soundcloud" ? "soundcloud" : "youtube";
    const key = JSON.stringify([source, normalized(track.title), normalized(track.artist), track.durationMs]);
    const old = cache.get(key);
    if (old && old.expiry > now()) return old.value;
    if (pending.has(key)) return pending.get(key);
    if (pending.size >= 3) { const error = new Error("Recording lookups are busy. Try again shortly."); error.status = 429; throw error; }
    const job = Promise.resolve().then(async () => {
      const query = [track.title, track.artist].join(" ");
      const prefix = source === "soundcloud" ? "scsearch" : "ytsearch";
      const result = await execute(prefix + SEARCH_COUNT + ":" + query, {
        dumpSingleJson: true, flatPlaylist: true, skipDownload: true, noWarnings: true,
        ignoreConfig: true, socketTimeout: 8,
      }, timeout);
      if (!Array.isArray(result?.entries)) throw new Error("Invalid result from recording provider.");
      const value = rankRecordings(track, result.entries, source);
      if (cache.size >= 128) cache.delete(cache.keys().next().value);
      cache.set(key, { expiry: now() + CACHE_MS, value });
      return value;
    });
    pending.set(key, job);
    try { return await job; }
    finally { pending.delete(key); }
  }
  return { lookup };
}

module.exports = { createRecordingMatcher, rankRecordings, recordingUrl, trackInput };
