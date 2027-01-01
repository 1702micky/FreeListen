const express = require("express");
const path = require("path");
const fs = require("fs");
const os = require("os");
const crypto = require("crypto");
const { exportPlaylist } = require("./playlist-export");
const { readQueue, writeQueue, isActive, retained, MAX_RETRY_JOB_BYTES } = require("./download-store");
const { createLibraryManager, TRASH } = require("./library-manager");
const { createMergeManager } = require("./duplicate-merge");
const { createDuplicateIndex, compatible, songKey, sourceIds, durationMs, MODES: DUPLICATE_MODES } = require("./duplicate-index");
const { execFile } = require("child_process");
const ytDlp = require("yt-dlp-exec");
const { makeTransfer, providerFor, runTransfer } = require("./download-telemetry");
const { missingOutputMessage } = require("./conversion-diagnostics");
const { createRecordingMatcher, recordingUrl: canonicalRecordingUrl } = require("./recording-matching");
const ffmpegPath = require("ffmpeg-static");
const { spotifyAlbumId, fetchSpotifyAlbum } = require("./spotify-album");

const app = express();
// No CORS middleware on purpose. The frontend is served from this same origin
// below, and GET /api/settings returns the saved Spotify secret and
// ListenBrainz token. With Access-Control-Allow-Origin: * and no auth, any
// page in any tab could read those off a known host and port.
// Large playlists can exceed the normal 100 KB JSON request limit.
app.use("/api/playlist/download", express.json({ limit: "2mb" }));
app.use("/api/library/matches", express.json({ limit: "2mb" }));
app.use("/api/library/album-status", express.json({ limit: "1mb" }));
app.use("/api/library/playlists", express.json({ limit: "4mb" }));
app.use("/api/library/trash/bulk", express.json({ limit: "1mb" }));
app.use(express.json());
app.use(express.static(path.join(__dirname, "..", "frontend")));

const PORT = process.env.PORT || 5051;

// Docker bind mounts already exist, and mkdirSync throws EEXIST on those
// even with recursive:true.
function ensureDir(dir) {
  if (fs.existsSync(dir)) return;
  fs.mkdirSync(dir, { recursive: true });
}

const SAVE_DIR = process.env.MUSIC_DIR || path.join(os.homedir(), "Downloads", "Music");
ensureDir(SAVE_DIR);
const libraryManager = createLibraryManager(SAVE_DIR);
const mergeManager = createMergeManager(SAVE_DIR, libraryManager);
function expireLibraryTrash() {
  try {
    const merges = mergeManager.expire();
    if (merges.removed.length) console.log("Expired duplicate merges:", merges.removed.length);
    for (const error of merges.errors) console.warn("Merge expiry failed:", error.id, error.error);
    const { removed, errors } = libraryManager.expireTrash();
    if (removed.length) console.log("Expired trash entries:", removed.length);
    for (const error of errors) console.warn("Trash expiry failed:", error.id, error.error);
  } catch (err) { console.warn("Trash expiry failed:", err.message); }
}

// Preferred playlist source: full playlists, no credentials. When unset or
// unreachable, /api/playlist falls back to the embed page or the Web API.
const PLAYLIST_BACKEND_URL = process.env.PLAYLIST_BACKEND_URL || "";

// Env vars seed the settings; anything saved through the UI then wins.
const CONFIG_DIR = process.env.CONFIG_DIR || __dirname;
const SETTINGS_FILE = path.join(CONFIG_DIR, "settings.json");
const DOWNLOAD_STORE_FILE = path.join(CONFIG_DIR, "download-queue.json");

// Ogg/Opus's muxer rejects an attached video stream, so Opus gets tags but
// no artwork.
const AUDIO_FORMATS = ["mp3", "flac", "opus", "m4a"];
const SUPPORTS_EMBEDDED_ART = { mp3: true, flac: true, m4a: true, opus: false };
// mp3 is LAME's 0(best)-9(worst) VBR scale; flac is lossless; opus and m4a
// take a target bitrate.
const DEFAULT_QUALITY = { mp3: "4", flac: "", opus: "192K", m4a: "192K" };

// How a one-off download is filed. "single" is Artist/Title with no album
// tag, so music servers list it by song name. Album downloads ignore this.
const SINGLE_FILING_MODES = ["single", "album"];
const DOWNLOAD_SOURCES = ["youtube", "soundcloud"];
const LYRICS_MODES = ["off", "embedded", "lrc", "both"];
const MAX_CONCURRENCY_LIMIT = 5;

// yt-dlp pseudo-URL prefixes. Both take "<prefix><n>:<query>" and return the
// top n results, so switching source is a prefix change and nothing else.
const SOURCE_SEARCH_PREFIX = { youtube: "ytsearch", soundcloud: "scsearch" };

// Path templates. A "/" starts a new folder; the last segment is the
// filename, and the extension is appended from the chosen audio format.
const DEFAULT_ALBUM_TEMPLATE = "{artist}/{album}/{track} - {title}";
const DEFAULT_SINGLE_TEMPLATE = "{artist}/{title}";
const TEMPLATE_TOKENS = ["artist", "album", "title", "track", "year", "genre"];

// coverArtUrl arrives in the download request body, and the server fetches it.
// Without a allowlist that is an SSRF: a caller could point it at a router
// admin page or a cloud metadata endpoint, and read the response back out of
// the saved file through /api/library/art. Only the hosts this app actually
// sources art from are permitted. Cover Art Archive redirects into
// archive.org's storage nodes, so those have to be here too.
const COVER_ART_HOSTS = ["coverartarchive.org", "archive.org", "scdn.co"];
const MAX_COVER_ART_BYTES = 10 * 1024 * 1024;

function allowedCoverArtUrl(value) {
  if (typeof value !== "string" || !value.trim()) return false;
  let url;
  try { url = new URL(value); } catch { return false; }
  if (url.protocol !== "https:") return false;
  const host = url.hostname.toLowerCase();
  return host === "image-cdn-fa.spotifycdn.com"
    || COVER_ART_HOSTS.some(h => host === h || host.endsWith(`.${h}`));
}

// LRCLIB needs no key and asks that clients identify themselves.
const LRCLIB_UA = "FreeListen (https://github.com/Alextheguy1/FreeListen)";

// /api/get wants an exact artist, track, album and duration match, so it is
// tried first and /api/search picks up the rest. Lyrics are optional: any
// failure here leaves the download alone.
async function fetchLyrics(tags) {
  const q = new URLSearchParams({ artist_name: tags.artist || "", track_name: tags.title || "" });
  if (tags.album) q.set("album_name", tags.album);
  const opts = { headers: { "User-Agent": LRCLIB_UA } };

  try {
    const exact = await fetch(`https://lrclib.net/api/get?${q}`, opts);
    if (exact.ok) {
      const hit = await exact.json();
      if (!hit.instrumental && (hit.syncedLyrics || hit.plainLyrics)) return hit;
    }

    const search = await fetch(`https://lrclib.net/api/search?${q}`, opts);
    if (!search.ok) return null;
    const results = await search.json();
    if (!Array.isArray(results)) return null;
    // Prefer a result that carries timings, since that is what a .lrc is for.
    return results.find(r => !r.instrumental && r.syncedLyrics)
      || results.find(r => !r.instrumental && r.plainLyrics)
      || null;
  } catch (err) {
    console.warn(`Lyrics lookup failed for "${tags.title}":`, err.message || err);
    return null;
  }
}

function loadSettings() {
  let saved = {};
  try { saved = JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8")); } catch {}
  const audioFormat = AUDIO_FORMATS.includes(saved.audioFormat) ? saved.audioFormat
    : AUDIO_FORMATS.includes(process.env.AUDIO_FORMAT) ? process.env.AUDIO_FORMAT : "mp3";
  return {
    spotifyClientId: saved.spotifyClientId ?? process.env.SPOTIFY_CLIENT_ID ?? "",
    spotifyClientSecret: saved.spotifyClientSecret ?? process.env.SPOTIFY_CLIENT_SECRET ?? "",
    listenbrainzToken: saved.listenbrainzToken ?? process.env.LISTENBRAINZ_TOKEN ?? "",
    audioFormat,
    audioQuality: typeof saved.audioQuality === "string" && saved.audioQuality
      ? saved.audioQuality : (process.env.AUDIO_QUALITY || DEFAULT_QUALITY[audioFormat]),
    duplicateMode: DUPLICATE_MODES.includes(saved.duplicateMode) ? saved.duplicateMode : "smart",
    singleFiling: SINGLE_FILING_MODES.includes(saved.singleFiling) ? saved.singleFiling
      : SINGLE_FILING_MODES.includes(process.env.SINGLE_FILING) ? process.env.SINGLE_FILING : "single",
    authUsername: typeof saved.authUsername === "string" ? saved.authUsername : "",
    authSalt: typeof saved.authSalt === "string" ? saved.authSalt : "",
    authHash: typeof saved.authHash === "string" ? saved.authHash : "",
    albumTemplate: validTemplate(saved.albumTemplate) ? saved.albumTemplate : DEFAULT_ALBUM_TEMPLATE,
    singleTemplate: validTemplate(saved.singleTemplate) ? saved.singleTemplate : DEFAULT_SINGLE_TEMPLATE,
    maxConcurrentDownloads: clampConcurrency(saved.maxConcurrentDownloads ?? process.env.MAX_CONCURRENT_DOWNLOADS),
    lyrics: LYRICS_MODES.includes(saved.lyrics) ? saved.lyrics : "off",
    downloadSource: DOWNLOAD_SOURCES.includes(saved.downloadSource) ? saved.downloadSource : "youtube",
  };
}

function clampConcurrency(v) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) return 1;
  return Math.min(n, MAX_CONCURRENCY_LIMIT);
}

// A template is a relative path of "/"-separated segments. Backslashes, "..",
// a leading "/" and a drive letter are all refused outright rather than
// sanitized, so a bad template is reported instead of silently rewritten.
function validTemplate(t) {
  if (typeof t !== "string" || !t.trim()) return false;
  if (t.includes("\\") || t.startsWith("/") || /^[a-zA-Z]:/.test(t)) return false;
  const segments = t.split("/").map(s => s.trim()).filter(Boolean);
  if (!segments.length) return false;
  if (segments.some(s => /^\.+$/.test(s))) return false;
  // Must end up with something per track, not just folders.
  if (!/\{(title|track)\}/.test(segments[segments.length - 1])) return false;
  for (const token of t.match(/\{(\w+)\}/g) || []) {
    if (!TEMPLATE_TOKENS.includes(token.slice(1, -1))) return false;
  }
  return true;
}

let settings = loadSettings();
let spotifyToken = null; // { value, expiresAt } - cached Spotify app access token

function persistSettings() {
  ensureDir(CONFIG_DIR);
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2), { mode: 0o600 });
}

// ---------------- Authentication ----------------
// Credentials are chosen by whoever completes first-run setup. Until that
// happens the app is unconfigured, and the middleware below answers every
// route except setup with 403, so the window before setup cannot be used to
// download, delete or read saved API keys.

const AUTH_DISABLED = process.env.DISABLE_AUTH === "true";
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const sessions = new Map(); // token -> expiry epoch ms

function authConfigured() {
  return !!(settings.authUsername && settings.authHash && settings.authSalt);
}

function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString("hex");
}

function passwordMatches(password) {
  const expected = Buffer.from(settings.authHash, "hex");
  const actual = Buffer.from(hashPassword(password, settings.authSalt), "hex");
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

function issueSession() {
  const token = crypto.randomBytes(32).toString("hex");
  sessions.set(token, Date.now() + SESSION_TTL_MS);
  return token;
}

function validSession(token) {
  const expiry = token && sessions.get(token);
  if (!expiry) return false;
  if (expiry < Date.now()) { sessions.delete(token); return false; }
  return true;
}

function readCookie(req, name) {
  const raw = req.headers.cookie;
  if (!raw) return null;
  for (const part of raw.split(";")) {
    const i = part.indexOf("=");
    if (i > -1 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1));
  }
  return null;
}

// SameSite=Strict means a cross-site request never carries the cookie, which
// is what stops another page driving this API in a logged-in browser.
function setSessionCookie(res, token) {
  res.setHeader("Set-Cookie",
    `fl_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL_MS / 1000}`);
}

function clearSessionCookie(res) {
  res.setHeader("Set-Cookie", "fl_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0");
}

// /api/health stays open because the container healthcheck curls it with no
// credentials. It reports liveness only.
// Paths are relative to the /api mount point below, not absolute.
const OPEN_ROUTES = new Set(["/health", "/auth/status", "/auth/setup", "/auth/login"]);

app.use("/api", (req, res, next) => {
  if (AUTH_DISABLED || OPEN_ROUTES.has(req.path)) return next();
  if (!authConfigured()) {
    return res.status(403).json({ error: "Setup required", setupRequired: true });
  }
  if (!validSession(readCookie(req, "fl_session"))) {
    return res.status(401).json({ error: "Not signed in" });
  }
  next();
});

app.get("/api/auth/status", (req, res) => {
  res.json({
    configured: authConfigured(),
    authenticated: AUTH_DISABLED || validSession(readCookie(req, "fl_session")),
    authDisabled: AUTH_DISABLED,
    username: settings.authUsername || null,
  });
});

app.post("/api/auth/setup", (req, res) => {
  if (authConfigured()) return res.status(409).json({ error: "Already set up" });
  const username = String(req.body?.username ?? "").trim();
  const password = String(req.body?.password ?? "");
  if (username.length < 3) return res.status(400).json({ error: "Username must be at least 3 characters" });
  if (password.length < 8) return res.status(400).json({ error: "Password must be at least 8 characters" });

  const salt = crypto.randomBytes(16).toString("hex");
  settings = { ...settings, authUsername: username, authSalt: salt, authHash: hashPassword(password, salt) };
  try {
    persistSettings();
  } catch (err) {
    settings = { ...settings, authUsername: "", authSalt: "", authHash: "" };
    return res.status(500).json({ error: `Could not write ${SETTINGS_FILE}: ${err.message || err}` });
  }
  setSessionCookie(res, issueSession());
  res.json({ ok: true });
});

app.post("/api/auth/login", (req, res) => {
  if (!authConfigured()) return res.status(403).json({ error: "Setup required", setupRequired: true });
  const username = String(req.body?.username ?? "").trim();
  const password = String(req.body?.password ?? "");
  const userOk = username === settings.authUsername;
  // Hash regardless of whether the username matched, so a wrong username and
  // a wrong password take the same time to reject.
  const passOk = passwordMatches(password);
  if (!userOk || !passOk) return res.status(401).json({ error: "Wrong username or password" });
  setSessionCookie(res, issueSession());
  res.json({ ok: true });
});

app.post("/api/auth/logout", (req, res) => {
  const token = readCookie(req, "fl_session");
  if (token) sessions.delete(token);
  clearSessionCookie(res);
  res.json({ ok: true });
});

// Version and commit are baked in at image build time. Without them the only
// way to tell which build is running is to grep the served HTML for a CSS
// rule, which is how three separate "did the update apply?" questions went.
const VERSION = require("./package.json").version;
const BUILD_COMMIT = process.env.BUILD_COMMIT || "dev";

// Liveness probe for container healthchecks. Touches no disk and no upstream
// API, so it reports on this server rather than on MusicBrainz.
app.get("/api/health", (req, res) => {
  res.json({ ok: true, version: VERSION, commit: BUILD_COMMIT, queued: pending.length, active: activeJobs });
});

// Never returns the saved credentials, only whether each one is set. The UI
// shows "set"/"not set" and sends a replacement when the user types one.
app.get("/api/settings", (req, res) => {
  res.json({
    audioFormat: settings.audioFormat,
    audioQuality: settings.audioQuality,
    singleFiling: settings.singleFiling,
    duplicateMode: settings.duplicateMode,
    spotifyClientIdSet: !!settings.spotifyClientId,
    spotifyClientSecretSet: !!settings.spotifyClientSecret,
    listenbrainzTokenSet: !!settings.listenbrainzToken,
    authUsername: settings.authUsername || null,
    albumTemplate: settings.albumTemplate,
    singleTemplate: settings.singleTemplate,
    defaultAlbumTemplate: DEFAULT_ALBUM_TEMPLATE,
    defaultSingleTemplate: DEFAULT_SINGLE_TEMPLATE,
    templateTokens: TEMPLATE_TOKENS,
    maxConcurrentDownloads: settings.maxConcurrentDownloads,
    maxConcurrencyLimit: MAX_CONCURRENCY_LIMIT,
    lyrics: settings.lyrics,
    downloadSource: settings.downloadSource,
  });
});

// A secret is replaced only when a non-empty string arrives, and cleared only
// on an explicit null. The UI never holds the saved value, so it sends nothing
// for a field the user did not touch.
function nextSecret(body, key, current) {
  if (!(key in body)) return current;
  if (body[key] === null) return "";
  const v = typeof body[key] === "string" ? body[key].trim() : "";
  return v || current;
}

app.post("/api/settings", (req, res) => {
  const body = req.body || {};
  const clean = v => (typeof v === "string" ? v.trim() : undefined);
  const audioFormat = AUDIO_FORMATS.includes(body.audioFormat) ? body.audioFormat : settings.audioFormat;
  // Quality is format-specific, so a value left over from switching formats
  // falls back to the new format's default instead of reaching ffmpeg.
  const rawQuality = clean(body.audioQuality);
  const qualityValid = rawQuality != null && (/^[0-9]$/.test(rawQuality) || /^\d+K$/i.test(rawQuality));
  const previous = settings;
  settings = {
    ...settings,
    spotifyClientId: nextSecret(body, "spotifyClientId", settings.spotifyClientId),
    spotifyClientSecret: nextSecret(body, "spotifyClientSecret", settings.spotifyClientSecret),
    listenbrainzToken: nextSecret(body, "listenbrainzToken", settings.listenbrainzToken),
    audioFormat,
    audioQuality: qualityValid ? rawQuality : DEFAULT_QUALITY[audioFormat],
    duplicateMode: DUPLICATE_MODES.includes(body.duplicateMode) ? body.duplicateMode : settings.duplicateMode,
    singleFiling: SINGLE_FILING_MODES.includes(body.singleFiling) ? body.singleFiling : settings.singleFiling,
    maxConcurrentDownloads: "maxConcurrentDownloads" in body
      ? clampConcurrency(body.maxConcurrentDownloads) : settings.maxConcurrentDownloads,
    lyrics: LYRICS_MODES.includes(body.lyrics) ? body.lyrics : settings.lyrics,
    downloadSource: DOWNLOAD_SOURCES.includes(body.downloadSource) ? body.downloadSource : settings.downloadSource,
  };

  // A bad template is reported rather than quietly replaced with the default,
  // so a typo does not silently refile the next download somewhere else.
  for (const [key, fallback] of [["albumTemplate", DEFAULT_ALBUM_TEMPLATE], ["singleTemplate", DEFAULT_SINGLE_TEMPLATE]]) {
    if (!(key in body)) continue;
    const value = typeof body[key] === "string" ? body[key].trim() : "";
    if (!value) { settings[key] = fallback; continue; }
    if (!validTemplate(value)) {
      settings = previous;
      return res.status(400).json({
        error: `That ${key === "albumTemplate" ? "album" : "single"} template is not usable. `
          + `Use "/" for folders, end with {title} or {track}, and only these tokens: `
          + TEMPLATE_TOKENS.map(t => `{${t}}`).join(" "),
      });
    }
    settings[key] = value;
  }

  spotifyToken = null; // credentials may have changed - drop the cached token
  try {
    persistSettings();
    res.json({ ok: true });
  } catch (err) {
    settings = previous;
    // Usually /config not being writable by the container's uid.
    console.error("Saving settings failed:", err.message || err);
    res.status(500).json({ error: `Could not write ${SETTINGS_FILE}: ${err.message || err}` });
  }
});

// Proxied rather than called from the page, so the ListenBrainz token stays
// on the server. The browser used to send it itself, which meant the token
// had to be handed out by GET /api/settings.
app.get("/api/listenbrainz/top-recordings/:artistMbid", async (req, res) => {
  const mbid = req.params.artistMbid;
  if (!/^[0-9a-f-]{36}$/i.test(mbid)) return res.status(400).json({ error: "Bad artist id" });

  const url = `https://api.listenbrainz.org/1/popularity/top-recordings-for-artist/${mbid}`;
  const opts = settings.listenbrainzToken
    ? { headers: { Authorization: `Token ${settings.listenbrainzToken}` } }
    : {};
  try {
    let upstream = await fetch(url, opts);
    // ListenBrainz gates this endpoint against scrapers and can 401 or 429 a
    // legitimate request even with a token. One retry clears most of them.
    if (upstream.status === 401 || upstream.status === 429) {
      await new Promise(r => setTimeout(r, 2000));
      upstream = await fetch(url, opts);
    }
    if (!upstream.ok) {
      const hint = settings.listenbrainzToken
        ? "it may still be rate-limiting this endpoint, try again shortly"
        : "add a free token on the Settings page";
      return res.status(502).json({ error: `ListenBrainz error (${upstream.status}): ${hint}` });
    }
    res.json(await upstream.json());
  } catch (err) {
    res.status(502).json({ error: `ListenBrainz request failed: ${err.message || err}` });
  }
});

app.post("/api/auth/password", (req, res) => {
  const current = String(req.body?.currentPassword ?? "");
  const next = String(req.body?.newPassword ?? "");
  if (!passwordMatches(current)) return res.status(401).json({ error: "Current password is wrong" });
  if (next.length < 8) return res.status(400).json({ error: "New password must be at least 8 characters" });

  const previous = settings;
  const salt = crypto.randomBytes(16).toString("hex");
  settings = { ...settings, authSalt: salt, authHash: hashPassword(next, salt) };
  try {
    persistSettings();
  } catch (err) {
    settings = previous;
    return res.status(500).json({ error: `Could not write ${SETTINGS_FILE}: ${err.message || err}` });
  }
  // Every other session is now stale; keep only the one that made the change.
  const keep = readCookie(req, "fl_session");
  for (const token of [...sessions.keys()]) if (token !== keep) sessions.delete(token);
  res.json({ ok: true });
});

// yt-dlp needs Deno to decrypt some YouTube format URLs. bin/ holds a
// portable copy, added to PATH for that child process only.
const DENO_DIR = path.join(__dirname, "bin");
const ytDlpEnv = { ...process.env, PATH: `${DENO_DIR}${path.delimiter}${process.env.PATH}` };

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    execFile(ffmpegPath, args, { maxBuffer: 1024 * 1024 * 20 }, (err, stdout, stderr) => {
      if (err) reject(new Error(stderr?.split("\n").slice(-5).join("\n") || err.message));
      else resolve();
    });
  });
}

// Muxes the encoded audio into a new container with -c copy, so tagging never
// re-encodes. Opus skips art regardless of canEmbedArt.
async function embedMetadata(srcPath, destPath, format, tags, coverBuffer, lyricsText) {
  const canEmbedArt = !!coverBuffer && SUPPORTS_EMBEDDED_ART[format];
  const coverPath = canEmbedArt ? `${srcPath}.cover.jpg` : null;

  async function run(withArt) {
    const args = ["-y", "-i", srcPath];
    if (withArt) args.push("-i", coverPath, "-map", "0:a", "-map", "1:v");
    args.push("-c", "copy");
    if (format === "mp3") args.push("-id3v2_version", "3");
    const meta = { title: tags.title, artist: tags.artist };
    if (tags.album) meta.album = tags.album;
    if (tags.albumArtist) meta.album_artist = tags.albumArtist;
    if (tags.year) meta.date = tags.year;
    if (tags.genre) meta.genre = tags.genre;
    if (tags.trackNumber) meta.track = tags.trackNumber;
    // "lyrics" is what ffmpeg maps to USLT for id3 and to a LYRICS vorbis
    // comment for flac and opus, which is what Navidrome reads.
    if (lyricsText) meta.lyrics = lyricsText;
    for (const [k, v] of Object.entries(meta)) args.push("-metadata", `${k}=${v}`);
    if (withArt) {
      args.push("-metadata:s:v", "title=Album cover", "-metadata:s:v", "comment=Cover (front)",
        "-disposition:v:0", "attached_pic");
    }
    args.push(destPath);
    await runFfmpeg(args);
  }

  try {
    if (canEmbedArt) fs.writeFileSync(coverPath, coverBuffer);
    try {
      await run(canEmbedArt);
    } catch (err) {
      // A bad image response shouldn't fail the download; retry text-only.
      if (!canEmbedArt) throw err;
      console.warn(`Tag embed with cover art failed for "${tags.title}", retrying without it:`, err.message);
      await run(false);
    }
  } finally {
    if (coverPath) fs.rm(coverPath, () => {});
  }
}

// Uses `ffmpeg -i` rather than ffprobe, because ffprobe-static has no Linux
// ARM64 build. ffmpeg exits non-zero with no output file, but prints both
// container and per-stream tags to stderr first; Opus keeps them per-stream.
function probeMetadata(filePath) {
  return new Promise(resolve => {
    execFile(ffmpegPath, ["-i", filePath], { maxBuffer: 1024 * 1024 * 10 }, (err, stdout, stderr) => {
      const tags = {};
      // The cover art is a stream carrying its own title ("Album cover"), so
      // skip its metadata block or it overwrites the real track title.
      let inNonAudioStream = false;
      for (const line of (stderr || "").split(/\r?\n/)) {
        if (/^\s+Stream #\d+:\d+.*:\s*Audio:/.test(line)) inNonAudioStream = false;
        else if (/^\s+Stream #\d+:\d+.*:\s*(Video|Subtitle|Data):/.test(line)) inNonAudioStream = true;
        if (inNonAudioStream) continue;
        const m = line.match(/^\s{2,}([A-Za-z][\w -]*?)\s{2,}:\s(.*)$/);
        if (m) tags[m[1].trim().toLowerCase()] = m[2].trim();
      }
      const duration = (stderr || "").match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
      resolve({
        durationMs: duration ? durationMs((Number(duration[1])*3600 + Number(duration[2])*60 + Number(duration[3]))*1000) : null,
        ids: sourceIds({ musicbrainz: tags.musicbrainz_trackid || tags["musicbrainz track id"] }),
        title: tags.title || null,
        artist: tags.artist || null,
        albumArtist: tags.album_artist || tags.albumartist || tags["album artist"] || null,
        album: tags.album || null,
        year: (tags.date || "").slice(0, 4) || null,
        genre: tags.genre || null,
      });
    });
  });
}

// Lifts the stored JPEG/PNG out with -c copy. Files with no embedded picture
// make ffmpeg exit non-zero, which is normal here and not worth logging.
function extractCoverArt(filePath) {
  return new Promise(resolve => {
    execFile(ffmpegPath, ["-i", filePath, "-an", "-c:v", "copy", "-f", "image2", "pipe:1"],
      { maxBuffer: 1024 * 1024 * 20, encoding: "buffer" },
      (err, stdout) => resolve(!err && stdout?.length ? stdout : null));
  });
}

// Cached by path and mtime, so a re-scan only re-probes changed files.
const tagCache = new Map(); // absPath -> { mtimeMs, tags }
const duplicateIndex = createDuplicateIndex({ root: SAVE_DIR, cacheFile: path.join(CONFIG_DIR, "duplicate-index.json"), probe: probeMetadata });
const artCache = new Map(); // absPath -> { mtimeMs, buf } (buf null = no art)
async function readAudioTags(filePath, mtimeMs) {
  const cached = tagCache.get(filePath);
  if (cached && cached.mtimeMs === mtimeMs) return cached.tags;
  const tags = await probeMetadata(filePath);
  tagCache.set(filePath, { mtimeMs, tags });
  return tags;
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

// Strips separators and the characters Windows rejects. The trailing rule
// matters most: "." and ".." survive every other replacement here, and a
// single ".." as an artist name walks the save path up a level.
function sanitizeForFilename(s) {
  return String(s)
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "")
    .trim()
    .replace(/\s+/g, " ")
    .replace(/^\.+$/, "");
}

const AUDIO_EXT_RE = new RegExp(`\\.(${AUDIO_FORMATS.join("|")})$`, "i");

// Matches on sanitized filename, ignoring case, a trailing " (2)" and the
// extension, so switching audio format doesn't re-download the library.
function findExistingDownload(dir, baseName) {
  const target = baseName.toLowerCase();
  let entries;
  try { entries = fs.readdirSync(dir); } catch { return null; } // dir may not exist yet
  for (const entry of entries) {
    const m = entry.match(AUDIO_EXT_RE);
    if (!m) continue;
    const stem = entry.slice(0, -m[0].length).toLowerCase().replace(/\s\(\d+\)$/, "");
    if (stem === target) return entry;
  }
  return null;
}

// Renders a template into { dir, baseName }. The album template is used when
// the track has an album, the single template otherwise, so the two defaults
// reproduce the old Artist/Album/NN - Title and Artist/Title layouts.
//
// A token that resolves to nothing leaves a dangling separator behind, so
// "{track} - {title}" with no track number yields "Title" rather than
// " - Title". Segments that end up empty are dropped instead of becoming an
// empty folder name.
function renderDestination(tags, trackNumber) {
  const n = Number(trackNumber);
  const values = {
    artist: (tags.album && tags.albumArtist) || tags.artist || "",
    album: tags.album || "",
    title: tags.title || "",
    track: Number.isInteger(n) && n > 0 && n < 1000 ? String(n).padStart(2, "0") : "",
    year: tags.year || "",
    genre: tags.genre || "",
  };

  const template = tags.album
    ? (validTemplate(settings.albumTemplate) ? settings.albumTemplate : DEFAULT_ALBUM_TEMPLATE)
    : (validTemplate(settings.singleTemplate) ? settings.singleTemplate : DEFAULT_SINGLE_TEMPLATE);

  const segments = template.split("/").map(segment => {
    const filled = segment.replace(/\{(\w+)\}/g, (m, key) => (key in values ? values[key] : m));
    return sanitizeForFilename(
      filled
        .replace(/\s*[-_]\s*$/, "")
        .replace(/^\s*[-_]\s*/, "")
        .replace(/\s{2,}/g, " ")
    );
  }).filter(Boolean);

  if (!segments.length) segments.push("Unknown Artist", "track");
  const baseName = segments.pop() || "track";
  const dir = path.join(SAVE_DIR, ...segments);

  // The write path has no equivalent of resolveLibraryPath, so it checks
  // containment itself rather than trusting the sanitizer to have caught
  // everything.
  const root = path.resolve(SAVE_DIR);
  const resolved = path.resolve(dir);
  if ((resolved !== root && !resolved.startsWith(root + path.sep)) ||
      path.relative(root, resolved).split(path.sep)[0].toLowerCase() === TRASH) {
    console.warn(`Refused a destination outside the library: ${dir}`);
    return { dir: path.join(SAVE_DIR, "Unknown Artist"), baseName };
  }
  return { dir, baseName };
}

// Relative to SAVE_DIR, forward slashes on any host OS. The frontend uses it
// as the library item's id.
function relKey(absPath) {
  return path.relative(SAVE_DIR, absPath).split(path.sep).join("/");
}

function walkAudioFiles(dir) {
  let results = [];
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return results; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory() && entry.name !== TRASH) results = results.concat(walkAudioFiles(full));
    else if (entry.isFile() && AUDIO_EXT_RE.test(entry.name)) results.push(full);
  }
  return results;
}

// Prunes empty Album/Artist folders after a delete. Never removes SAVE_DIR.
function cleanupEmptyDirs(dir) {
  const root = path.resolve(SAVE_DIR);
  let current = path.resolve(dir);
  while (current !== root && current.startsWith(root + path.sep)) {
    let entries;
    try { entries = fs.readdirSync(current); } catch { break; }
    if (entries.length > 0) break;
    fs.rmdirSync(current);
    current = path.dirname(current);
  }
}

// Keep every unfinished item visible, plus a bounded persistent history.
const MAX_ACTIVITY = 300;
let activity = [];
let nextActivityId = 1;
let historyTruncated = false;

function addActivity(entry) {
  const record = {
    id: nextActivityId++, status: "queued",
    queuedAt: Date.now(), startedAt: null, finishedAt: null, error: null, ...entry,
  };
  activity.unshift(record);
  return record;
}

function finishActivity(record, status, extra = {}) {
  record.status = status;
  record.finishedAt = Date.now();
  Object.assign(record, extra);
  const task = queueJobs.get(record.id);
  if (status === "failed" && task) {
    if (task.writeStarted) record.retryBlocked = "possible-library-write";
    else {
      const job = retryRecipe(task.job);
      if (job) {
        retryJobs.set(record.id, job);
        record.canRetry = true;
      }
    }
  }
  queueJobs.delete(record.id);
  saveQueueOrPause();
  queueMicrotask(processPlaylistExports);
}

// Live transfer data is separate from durable queue/history rows.
const liveTransfers = new WeakMap();

app.get("/api/activity", (req, res) => {
  const items = activity.map(record => {
    const transfer = record.status === "downloading" ? liveTransfers.get(record)?.snapshot() : null;
    return transfer ? { ...record, transfer } : record;
  });
  res.json({ items, queued: pending.length, active: activeJobs,
    historyLimit: MAX_ACTIVITY, historyTruncated, queueStorageWarning: Boolean(queueStorageError) });
});

app.delete("/api/activity", (req, res) => {
  // Do not touch unfinished work or private results needed by waiting M3Us.
  const before = activity;
  const wasTruncated = historyTruncated;
  activity = activity.filter(isActive);
  historyTruncated = false;
  if (!saveQueueOrPause()) {
    activity = before;
    historyTruncated = wasTruncated;
    return res.status(503).json({ error: "Could not save the cleared history. Try again when queue storage is available." });
  }
  res.json({ ok: true });
});

app.get("/api/library", async (req, res) => {
  try {
    const files = walkAudioFiles(SAVE_DIR);
    const items = await mapLimit(files, 6, async filePath => {
      const stat = fs.statSync(filePath);
      const tags = await readAudioTags(filePath, stat.mtimeMs);
      const filename = path.basename(filePath);
      return {
        path: relKey(filePath),
        filename,
        title: tags.title || filename.replace(AUDIO_EXT_RE, ""),
        artist: tags.artist || null,
        albumArtist: tags.albumArtist || null,
        album: tags.album || null,
        year: tags.year || null,
        genre: tags.genre || null,
        size: stat.size,
        modified: stat.mtimeMs,
      };
    });
    items.sort((a, b) => b.modified - a.modified);
    res.json({ items, dir: SAVE_DIR });
  } catch (err) {
    console.error("Library listing failed:", err.message || err);
    res.status(500).json({ error: err.message || "Library listing failed" });
  }
});

// Resolves a client-supplied relative path, or null if it escapes SAVE_DIR or
// isn't audio. Every route taking a frontend path goes through this.
function resolveLibraryPath(relpath) {
  try { return libraryManager.resolveAudio(relpath); } catch { return null; }
}

// Cached by path and mtime, so scrolling the grid doesn't spawn an ffmpeg
// per tile.
app.get("/api/library/art/:relpath", async (req, res) => {
  const resolved = resolveLibraryPath(req.params.relpath);
  if (!resolved || !fs.existsSync(resolved)) return res.status(404).end();
  try {
    const { mtimeMs } = fs.statSync(resolved);
    let hit = artCache.get(resolved);
    if (!hit || hit.mtimeMs !== mtimeMs) {
      hit = { mtimeMs, buf: await extractCoverArt(resolved) };
      artCache.set(resolved, hit);
    }
    if (!hit.buf) return res.status(404).end();
    res.set("Content-Type", "image/jpeg");
    res.set("Cache-Control", "private, max-age=86400");
    res.send(hit.buf);
  } catch (err) {
    console.error("Cover art read failed:", err.message || err);
    res.status(404).end();
  }
});

// Library mutations use the authenticated API and never overwrite on restore.
function libraryAction(res, callback) {
  try { res.json(callback()); }
  catch (err) {
    console.error("Library action failed:", err.message);
    res.status(err.status || 500).json({ error: err.message || "Library action failed" });
  }
}
function trashAudio(rel) {
  const resolved = libraryManager.resolveAudio(rel);
  const item = libraryManager.moveToTrash(rel);
  tagCache.delete(resolved);
  artCache.delete(resolved);
  duplicateIndex.invalidate(rel);
  return item;
}
app.get("/api/library/duplicates", async (req, res) => {
  try {
    const groups = await duplicateIndex.duplicates();
    for (const group of groups) for (const item of group.items) {
      const file = libraryManager.resolveAudio(item.path);
      const indexed = duplicateIndex.get(item.path);
      item.size = fs.statSync(file).size;
      item.format = path.extname(file).slice(1).toUpperCase();
      item.bitrate = item.durationMs ? Math.round(item.size * 8 / item.durationMs) : null;
      item.ids = indexed?.ids || {};
    }
    res.json({ groups });
  }
  catch (err) { res.status(500).json({ error: err.message || "Index scan failed" }); }
});
app.post("/api/library/matches", async (req, res) => {
  const tracks = req.body?.tracks;
  if (!Array.isArray(tracks) || tracks.length > 2000) return res.status(400).json({ error: "Invalid tracks" });
  if (settings.duplicateMode !== "smart") return res.json({ matches: [] });
  try {
    await duplicateIndex.refresh(true);
    res.json({ matches: tracks.flatMap((track, i) => {
      const job = parseDownload(track);
      const match = duplicateIndex.lookup(job.identity);
      return match ? [i] : [];
    }) });
  } catch (err) { res.status(400).json({ error: err.message || "Match lookup failed" }); }
});
// Only count files in the exact album destination, not recordings found
// elsewhere in the library. A matching filename does not verify its audio.
app.post("/api/library/album-status", (req, res) => {
  const tracks = req.body?.tracks;
  if (!Array.isArray(tracks) || tracks.length < 1 || tracks.length > 500) {
    return res.status(400).json({ error: "Expected 1–500 album tracks" });
  }
  try {
    const active = activeDownloadsByDestination();
    const ids = [];
    const statuses = tracks.map(track => {
      if (!track || !Number.isInteger(track.trackNumber) || track.trackNumber < 1 || track.trackNumber >= 1000) {
        throw new Error("An album track number is required");
      }
      const job = parseDownload({ ...track, partOfAlbum: true });
      if (!job.tags.album) throw new Error("An album title is required");
      const { dir, baseName } = renderDestination(job.tags, job.trackNumber);
      const file = findExistingDownload(dir, baseName);
      if (file && resolveLibraryPath(relKey(path.join(dir, file)))) {
        ids.push(null);
        return "present";
      }
      const record = active.get(jobKey(job.tags, job.trackNumber));
      ids.push(record?.id ?? null);
      return record?.status || "missing";
    });
    res.json({ statuses, ids });
  } catch (err) {
    res.status(400).json({ error: err.message || "Album check failed" });
  }
});

function requireIdleLibrary() {
  if (activeJobs || pending.length || activePlaylistExports.size || playlistPreparations.size) {
    throw Object.assign(new Error("Wait for downloads and playlist exports to finish"), { status: 409 });
  }
}
function validateMergeGroup(keep, remove) {
  if (typeof keep !== "string" || !Array.isArray(remove) || !remove.length || remove.length > 100 ||
      remove.some(p => typeof p !== "string" || p === keep) || new Set(remove).size !== remove.length) {
    throw Object.assign(new Error("Select a keeper and distinct copies"), { status: 400 });
  }
  const reference = duplicateIndex.get(keep);
  if (!reference || !songKey(reference)) throw Object.assign(new Error("Refresh the duplicates list; keeper changed"), { status: 409 });
  for (const p of remove) {
    const item = duplicateIndex.get(p);
    if (!item || songKey(item) !== songKey(reference)) throw Object.assign(new Error("Files are no longer in the same duplicate group"), { status: 409 });
  }
  return remove.filter(p => !compatible(duplicateIndex.get(p), reference) ||
    !compatible(reference, duplicateIndex.get(p)));
}
app.post("/api/library/duplicates/preview", (req, res) => libraryAction(res, () => {
  requireIdleLibrary();
  const { keep, remove } = req.body || {};
  const warnings = validateMergeGroup(keep, remove);
  return { ...mergeManager.preview(keep, remove), warnings };
}));
app.post("/api/library/duplicates/merge", (req, res) => libraryAction(res, () => {
  requireIdleLibrary();
  const { keep, remove, token, confirm } = req.body || {};
  if (confirm !== true) throw Object.assign(new Error("Confirmation required"), { status: 400 });
  validateMergeGroup(keep, remove);
  try { return { merge: mergeManager.merge(keep, remove, token) }; }
  finally { duplicateIndex.invalidate(); }
}));
app.post("/api/library/merges/:id/undo", (req, res) => libraryAction(res, () => {
  requireIdleLibrary();
  if (req.body?.confirm !== true) throw Object.assign(new Error("Confirmation required"), { status: 400 });
  try { return { merge: mergeManager.undo(req.params.id) }; }
  finally { duplicateIndex.invalidate(); }
}));
app.get("/api/library/trash", (req, res) => libraryAction(res, () => ({
  items: libraryManager.listTrash(), merges: mergeManager.summaries()
})));
app.post("/api/library/trash/bulk", (req, res) => libraryAction(res, () => {
  const paths = req.body?.paths;
  if (!Array.isArray(paths) || !paths.length || paths.length > 500 || paths.some(p => typeof p !== "string")) {
    throw Object.assign(new Error("Select between 1 and 500 files"), { status: 400 });
  }
  const moved = [], errors = [];
  for (const p of new Set(paths)) {
    try { moved.push(trashAudio(p)); }
    catch (err) { errors.push({ path: p, error: err.message }); }
  }
  return { moved, errors };
}));
app.post("/api/library/trash/:id/restore", (req, res) => libraryAction(res, () => {
  const item = libraryManager.restore(req.params.id);
  if (item.kind === "audio") duplicateIndex.invalidate(item.path);
  return { item };
}));
app.post("/api/library/trash/:id/purge", (req, res) => libraryAction(res, () => {
  if (req.body?.confirm !== true) throw Object.assign(new Error("Confirmation required"), { status: 400 });
  return { item: libraryManager.purge(req.params.id) };
}));
app.get("/api/library/playlists", (req, res) => libraryAction(res, () => ({ items: libraryManager.listPlaylists() })));
app.get("/api/library/playlists/:name", (req, res) => libraryAction(res, () => libraryManager.readPlaylist(req.params.name)));
app.put("/api/library/playlists/:name", (req, res) => libraryAction(res, () => libraryManager.savePlaylist(req.params.name, req.body?.content, req.body?.revision)));
app.post("/api/library/playlists/:name/rename", (req, res) => libraryAction(res, () => {
  libraryManager.renamePlaylist(req.params.name, req.body?.name);
  return { ok: true };
}));
app.post("/api/library/playlists/:name/tracks/trash-preview", (req, res) =>
  libraryAction(res, () => {
    requireIdleLibrary();
    return libraryManager.playlistTrackPlan(req.params.name);
  }));
app.post("/api/library/playlists/:name/tracks/trash", (req, res) => libraryAction(res, () => {
  requireIdleLibrary();
  if (req.body?.confirm !== true) throw Object.assign(new Error("Confirmation required"), { status: 400 });
  try {
    const result = libraryManager.applyPlaylistTrackTrash(req.params.name, req.body?.token);
    for (const item of result.moved) {
      const absolute = path.join(SAVE_DIR, item.path);
      tagCache.delete(absolute);
      artCache.delete(absolute);
    }
    return result;
  } finally { duplicateIndex.invalidate(); }
}));
app.delete("/api/library/playlists/:name", (req, res) => libraryAction(res, () => ({ item: libraryManager.trashPlaylist(req.params.name) })));
// Keep the existing single-file API, but change its destructive operation to trash.
app.delete("/api/library/:relpath", (req, res) => libraryAction(res, () => ({ ok: true, item: trashAudio(req.params.relpath) })));

async function getSpotifyToken() {
  if (spotifyToken && Date.now() < spotifyToken.expiresAt) return spotifyToken.value;
  const auth = Buffer.from(`${settings.spotifyClientId}:${settings.spotifyClientSecret}`).toString("base64");
  const res = await fetch("https://accounts.spotify.com/api/token", {
    method: "POST",
    headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: "grant_type=client_credentials", signal: AbortSignal.timeout(10000), redirect: "error",
  });
  if (!res.ok) throw new Error(`Spotify auth failed (${res.status})`);
  const data = await res.json();
  spotifyToken = { value: data.access_token, expiresAt: Date.now() + (data.expires_in - 60) * 1000 };
  return spotifyToken.value;
}

const MAX_PLAYLIST_TRACKS = 500;
const MAX_PLAYLIST_BATCH_TRACKS = 2000;
const MAX_PLAYLIST_PREPARATIONS = 12;

function spotifyPlaylistId(raw) {
  if (typeof raw !== "string" || raw.length > 2048) return null;
  raw = raw.trim();
  const uri = /^spotify:playlist:([A-Za-z0-9]{22})$/.exec(raw);
  if (uri) return uri[1];
  try {
    const url = new URL(raw);
    if (url.origin !== "https://open.spotify.com" || url.username || url.password) return null;
    return /^\/(?:(?:embed|intl-[a-z]{2}(?:-[a-z]{2})?)\/)?playlist\/([A-Za-z0-9]{22})\/?$/i.exec(url.pathname)?.[1] || null;
  } catch { return null; }
}

// Full pagination, used when SPOTIFY_CLIENT_ID/SECRET are configured.
async function fetchPlaylistViaOfficialApi(playlistId) {
  const token = await getSpotifyToken();
  const headers = { Authorization: `Bearer ${token}` };
  const request = { headers, signal: AbortSignal.timeout(15000), redirect: "error" };

  const metaRes = await fetch(`https://api.spotify.com/v1/playlists/${playlistId}?fields=name,tracks.total`, request);
  if (!metaRes.ok) throw new Error(`Spotify error (${metaRes.status})`);
  const meta = await metaRes.json();

  const tracks = [];
  let omitted = false;
  const seenPages = new Set();
  const pagePath = `/v1/playlists/${playlistId}/tracks`;
  let next = `https://api.spotify.com${pagePath}`
    + `?limit=100&fields=next,items(track(id,name,type,is_local,duration_ms,track_number,artists(name),album(name,release_date,images)))`;
  while (next && tracks.length < MAX_PLAYLIST_TRACKS) {
    const pageUrl = new URL(next);
    if (pageUrl.origin !== "https://api.spotify.com" || pageUrl.username || pageUrl.password ||
        pageUrl.pathname !== pagePath || seenPages.has(pageUrl.href) || seenPages.size >= 12) {
      omitted = true;
      break;
    }
    seenPages.add(pageUrl.href);
    const pageRes = await fetch(pageUrl, request);
    if (!pageRes.ok) throw new Error(`Spotify error (${pageRes.status})`);
    const page = await pageRes.json();
    if (!Array.isArray(page.items)) throw new Error("Missing Spotify playlist page");
    for (const item of page.items) {
      if (tracks.length >= MAX_PLAYLIST_TRACKS) { omitted = true; break; }
      const t = item?.track;
      if (!t || !t.name || t.is_local || (t.type && t.type !== "track")) { omitted = true; continue; }
      // Spotify lists images largest-first; index 1 is the 300px medium.
      const images = t.album?.images || [];
      tracks.push({
        id: t.id || null,
        durationMs: durationMs(t.duration_ms),
        title: t.name,
        artist: (t.artists || []).map(a => a.name).join(", "),
        album: t.album?.name || null,
        year: (t.album?.release_date || "").slice(0, 4) || null,
        trackNumber: Number.isInteger(t.track_number) ? t.track_number : null,
        coverArtUrl: images[1]?.url || images[0]?.url || null,
      });
    }
    next = page.next;
  }

  return { name: meta.name, tracks,
    truncated: omitted || !!next || (Number.isInteger(meta.tracks?.total) && tracks.length < meta.tracks.total) };
}

// Spotify's public embed page server-renders the track list into a
// __NEXT_DATA__ blob. It offers no pagination call, so this caps near 50.
async function fetchPlaylistViaEmbed(playlistId) {
  const res = await fetch(`https://open.spotify.com/embed/playlist/${playlistId}`, {
    headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36" },
    signal: AbortSignal.timeout(12000), redirect: "error",
  });
  if (!res.ok) throw new Error(`Spotify embed page error (${res.status})`);
  const html = await res.text();
  const match = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
  if (!match) throw new Error("Could not find playlist data on Spotify's embed page (its layout may have changed)");

  const data = JSON.parse(match[1]);
  const entity = data?.props?.pageProps?.state?.data?.entity;
  if (!entity) throw new Error("That playlist isn't public, or doesn't exist");

  if (!Array.isArray(entity.trackList)) throw new Error("Spotify did not return a track list.");
  const tracks = entity.trackList
    .filter(t => t?.title && !/^spotify:(episode|local):/.test(t.uri || ""))
    .map(t => ({ id: /^spotify:track:([A-Za-z0-9]{22})$/.exec(t.uri)?.[1] || null,
      durationMs: durationMs(t.duration), title: t.title, artist: t.subtitle || "Unknown artist", album: null, year: null }));

  return { name: entity.name || "Playlist", tracks,
    truncated: entity.trackList.length >= 50 || tracks.length !== entity.trackList.length ||
      (Number.isInteger(entity.totalTracks) && tracks.length < entity.totalTracks) };
}

async function resolveSpotifyPlaylist(id) {
  if (PLAYLIST_BACKEND_URL) {
    try {
      const url = `https://open.spotify.com/playlist/${id}`;
      const proxy = await fetch(`${PLAYLIST_BACKEND_URL}/api/playlist?url=${encodeURIComponent(url)}`,
        { signal: AbortSignal.timeout(15000), redirect: "error" });
      const result = await proxy.json();
      if (proxy.ok && Array.isArray(result.tracks)) return result;
      console.warn("Playlist service returned an invalid response, falling back.");
    } catch (err) {
      console.warn("Playlist service unreachable, falling back:", err.name || "provider error");
    }
  }
  return (settings.spotifyClientId && settings.spotifyClientSecret)
    ? fetchPlaylistViaOfficialApi(id) : fetchPlaylistViaEmbed(id);
}

app.get("/api/playlist", async (req, res) => {
  const id = spotifyPlaylistId(req.query.url);
  if (!id) return res.status(400).json({ error: "That doesn't look like a Spotify playlist link." });
  try {
    res.json(await resolveSpotifyPlaylist(id));
  } catch (err) {
    console.error("Playlist fetch failed:", err.message || err);
    res.status(502).json({ error: "Could not load this Spotify playlist. Check that the link is public and try again." });
  }
});

app.get("/api/spotify/album", async (req, res) => {
  const id = spotifyAlbumId(req.query.url);
  if (!id) return res.status(400).json({ error: "That doesn't look like a Spotify album link." });
  try {
    const getToken = settings.spotifyClientId && settings.spotifyClientSecret ? getSpotifyToken : undefined;
    res.json(await fetchSpotifyAlbum(id, { getToken }));
  } catch (err) {
    console.error("Spotify album fetch failed:", err.message || err);
    res.status(502).json({ error: "Could not load this Spotify album. Check that the link is public and try again." });
  }
});

// playlist-backend's listing carries no album or year, and each lookup takes
// 2 to 5 seconds, so the frontend asks per track at download time. The embed
// and official-API sources already return album data in the listing.
app.get("/api/playlist/track/:id", async (req, res) => {
  if (!PLAYLIST_BACKEND_URL) return res.status(404).json({ error: "Not available" });
  try {
    const proxyRes = await fetch(`${PLAYLIST_BACKEND_URL}/api/track/${encodeURIComponent(req.params.id)}`);
    const data = await proxyRes.json().catch(() => ({}));
    if (!proxyRes.ok) throw new Error(data.error || `Track lookup failed (${proxyRes.status})`);
    res.json(data);
  } catch (err) {
    console.error("Track enrichment failed:", err.message || err);
    res.status(500).json({ error: err.message || "Track lookup failed" });
  }
});

// ---------------- Download queue ----------------
// Requests enqueue and return; this worker drains the queue in the background.
const pending = [];
let activeJobs = 0;
// Each job runs yt-dlp plus ffmpeg, and a burst is the quickest way to get
// throttled, so the default stays at one and the ceiling is low.

// Identifies a track by where it lands on disk, so the same song queued twice
// resolves to one entry.
function jobKey(tags, trackNumber) {
  const { dir, baseName } = renderDestination(tags, trackNumber);
  return `${dir}|${baseName}`.toLowerCase();
}

// Queued or downloading now. The on-disk check in attemptDownload can't catch
// these, since nothing is written yet.
const inFlight = new Map(); // jobKey -> activity record
const queueJobs = new Map(); // id -> { job, record, key, writeStarted }
const retryJobs = new Map(); // retained failed audio rows only; never exposed by the Activity API
const activePlaylistExports = new Map(); // Spotify id -> { id, name, record, records, phase }
const playlistPreparations = new Map(); // Spotify id -> { id, record } (read-only preparation is replayable)
let preparingPlaylist = false;
let queueStorageError = null;
let queueStorageTimer = null;
let queueReadBlocked = false;

function saveQueueOrPause() {
  if (queueReadBlocked) return false; // Never replace an unreadable existing snapshot.
  const keep = retained(activity, MAX_ACTIVITY);
  const items = new Map(keep.items.map(record => [record.id, record]));
  const retries = keep.items.flatMap(record => {
    const job = retryJobs.get(record.id);
    return job && record.status === "failed" && record.retryId === undefined ? [{ id: record.id, job }] : [];
  });
  for (const task of queueJobs.values()) items.set(task.record.id, task.record);
  for (const prep of playlistPreparations.values()) items.set(prep.record.id, prep.record);
  for (const batch of activePlaylistExports.values()) {
    items.set(batch.record.id, batch.record);
    for (const record of batch.records) items.set(record.id, record);
  }
  try {
    writeQueue(DOWNLOAD_STORE_FILE, {
      // Older builds must fail closed while there is acknowledged prep or
      // an explicitly no-export batch, rather than replaying a truncated
      // playlist as an ordinary full M3U export after a rollback.
      version: playlistPreparations.size || [...activePlaylistExports.values()].some(batch => batch.exportM3U === false) ? 2 : 1,
      nextId: nextActivityId, historyTruncated: historyTruncated || keep.truncated,
      visible: keep.items.map(record => record.id), records: [...items.values()], retries,
      jobs: [...queueJobs.values()].map(({ record, job, key, writeStarted }) =>
        ({ id: record.id, job, key, writeStarted })),
      exports: [...activePlaylistExports.values()].map(({ record, records, id, name, phase, exportM3U }) =>
        ({ recordId: record.id, trackIds: records.map(item => item.id), id, name, phase, exportM3U })),
      playlistPreparations: [...playlistPreparations.values()].map(({ id, record }) => ({ id, recordId: record.id })),
    });
    activity = keep.items;
    const retainedRetries = new Set(retries.map(item => item.id));
    for (const id of retryJobs.keys()) if (!retainedRetries.has(id)) retryJobs.delete(id);
    historyTruncated ||= keep.truncated;
    queueStorageError = null;
    if (queueStorageTimer) clearTimeout(queueStorageTimer);
    queueStorageTimer = null;
    return true;
  } catch (err) {
    if (!queueStorageError) console.error("Download queue persistence paused:", err.code || err.message);
    queueStorageError = err;
    if (!queueStorageTimer) {
      queueStorageTimer = setTimeout(() => {
        queueStorageTimer = null;
        if (!saveQueueOrPause()) return;
        pumpQueue();
        processPlaylistExports();
        pumpPlaylistPreparations();
      }, 5000);
      queueStorageTimer.unref();
    }
    return false;
  }
}

function activeDownloadsByDestination() {
  const result = new Map();
  for (const { job, record } of queueJobs.values()) {
    const key = jobKey(job.tags, job.trackNumber);
    if (!result.has(key) || record.status === "downloading") result.set(key, record);
  }
  return result;
}

function activeDownloadAt(destinationKey) {
  return activeDownloadsByDestination().get(destinationKey) || null;
}

function downloadQueueKey(job, qualifyRecording = true) {
  const mode = job.duplicateMode;
  if (mode === "disabled") return crypto.randomUUID();
  const destinationKey = jobKey(job.tags, job.trackNumber);
  const key = mode === "smart"
    ? JSON.stringify([destinationKey, songKey(job.identity), job.identity.ids, job.identity.durationMs, job.identity.preserveAlbum])
    : destinationKey;
  // A verified candidate must never attach to an in-flight job for a
  // different candidate (including an unchecked plain-text search).
  return qualifyRecording && job.recordingUrl ? JSON.stringify([key, job.recordingUrl]) : key;
}

function retryRecipe(raw) {
  if (!raw || typeof raw.query !== "string" || !raw.query.trim() ||
      typeof raw.tags?.title !== "string" || !raw.tags.title.trim() ||
      typeof raw.tags?.artist !== "string" || !raw.tags.artist.trim() ||
      !DUPLICATE_MODES.includes(raw.duplicateMode)) return null;
  const recordingUrl = raw.recordingUrl == null ? null : canonicalRecordingUrl(raw.recordingUrl);
  if (raw.recordingUrl != null && !recordingUrl) return null;
  const tags = { title: raw.tags.title, artist: raw.tags.artist };
  for (const field of ["album", "albumArtist", "year", "genre", "trackNumber"]) {
    if (typeof raw.tags[field] === "string") tags[field] = raw.tags[field];
  }
  const track = ["number", "string"].includes(typeof raw.trackNumber) ? Number(raw.trackNumber) : NaN;
  const trackNumber = Number.isInteger(track) && track > 0 && track < 1000 ? track : null;
  const job = {
    query: raw.query, tags, trackNumber, recordingUrl,
    coverArtUrl: allowedCoverArtUrl(raw.coverArtUrl) ? raw.coverArtUrl : null,
    identity: { title: tags.title, artist: tags.artist,
      album: typeof raw.identity?.album === "string" ? raw.identity.album : null,
      durationMs: durationMs(raw.identity?.durationMs), ids: sourceIds(raw.identity?.ids),
      preserveAlbum: raw.identity?.preserveAlbum === true },
    duplicateMode: raw.duplicateMode,
  };
  return Buffer.byteLength(JSON.stringify(job)) <= MAX_RETRY_JOB_BYTES ? job : null;
}

function stageDownload(job, retryOf) {
  const key = downloadQueueKey(job);
  const already = inFlight.get(key);
  if (already) return { record: already, duplicate: true };
  if (job.recordingUrl && job.duplicateMode !== "disabled") {
    // Pre-retry releases persisted a key without the candidate. Keep a
    // pending job's original key, but only adopt it for the same recording.
    const older = inFlight.get(downloadQueueKey(job, false));
    if (older && queueJobs.get(older.id)?.job.recordingUrl === job.recordingUrl) {
      return { record: older, duplicate: true };
    }
  }

  const record = addActivity({ title: job.tags.title, artist: job.tags.artist, album: job.tags.album || null,
    ...(retryOf === undefined ? {} : { retryOf }) });
  const task = { job, record, key, writeStarted: false };
  inFlight.set(key, record);
  queueJobs.set(record.id, task);
  pending.push(task);
  return { record, duplicate: false };
}

function undoStaging(prevPending, previewFirstId) {
  for (const task of pending.splice(prevPending)) {
    inFlight.delete(task.key);
    queueJobs.delete(task.record.id);
  }
  activity = activity.filter(record => record.id < previewFirstId);
  nextActivityId = previewFirstId;
}

function pumpQueue() {
  while (!queueStorageError && activeJobs < clampConcurrency(settings.maxConcurrentDownloads) && pending.length) {
    const task = pending.shift();
    const { job, record, key } = task;
    record.status = "downloading";
    record.startedAt = Date.now();
    if (!saveQueueOrPause()) {
      record.status = "queued";
      record.startedAt = null;
      pending.unshift(task);
      break;
    }
    activeJobs++;
    runDownloadJob(job, record)
      .catch(err => {
        console.error("Download job crashed:", err);
        if (isActive(record)) finishActivity(record, "failed", { error: downloadErrorText(err) });
      })
      .finally(() => { inFlight.delete(key); activeJobs--; pumpQueue(); });
  }
}

// A crash before this marker can safely retry an interrupted worker. Once
// library I/O may have started, do not replay automatically: a file may
// already exist (or its copy may have been interrupted).
function markLibraryWrite(record) {
  const task = queueJobs.get(record.id);
  if (!task) throw new Error("Download queue record missing before library write");
  task.writeStarted = true;
  if (saveQueueOrPause()) return;
  task.writeStarted = false;
  throw Object.assign(new Error("Cannot save download state before writing to the library."), { code: "QUEUE_STORAGE" });
}

function restoreDownloadQueue() {
  let snapshot;
  try { snapshot = readQueue(DOWNLOAD_STORE_FILE); }
  catch (err) {
    console.error("Could not restore the FreeListen download queue. Its file was left untouched:", err.message);
    queueReadBlocked = true;
    queueStorageError = err;
    return;
  }
  if (!snapshot) return;
  nextActivityId = snapshot.nextId;
  historyTruncated = Boolean(snapshot.historyTruncated);
  const records = new Map(snapshot.records.map(record => [record.id, record]));
  activity = snapshot.visible.map(id => records.get(id));
  for (const record of activity) delete record.canRetry;
  for (const entry of snapshot.retries || []) {
    const record = records.get(entry.id);
    const job = retryRecipe(entry.job);
    if (!job || record.retryBlocked || record.retryId !== undefined) continue;
    retryJobs.set(record.id, job);
    record.canRetry = true;
  }
  let changed = false;
  function interrupt(record, error) {
    Object.assign(record, { status: "failed", finishedAt: Date.now(), error });
    if (record.kind === "playlist") Object.assign(record, { phase: "finished", detail: error });
    if (!activity.includes(record)) activity.unshift(record);
    changed = true;
  }
  for (const saved of snapshot.jobs) {
    const record = records.get(saved.id);
    const task = { record, job: saved.job, key: saved.key, writeStarted: saved.writeStarted === true };
    if (record.status === "downloading" && task.writeStarted) {
      record.retryBlocked = "possible-library-write";
      interrupt(record, "Interrupted while saving to the library. Check the destination before retrying.");
      continue;
    }
    if (record.status === "downloading") {
      Object.assign(record, { status: "queued", startedAt: null, recovered: true });
      changed = true;
    }
    inFlight.set(task.key, record);
    queueJobs.set(record.id, task);
    pending.push(task);
  }
  for (const saved of snapshot.exports) {
    const record = records.get(saved.recordId);
    if (saved.phase === "writing") {
      record.retryBlocked = "playlist-export";
      interrupt(record, "Interrupted while writing the M3U. Check Library → Playlists before retrying.");
      continue;
    }
    activePlaylistExports.set(saved.id, { id: saved.id, name: saved.name, record,
      records: saved.trackIds.map(id => records.get(id)), phase: "waiting", exportM3U: saved.exportM3U !== false });
  }
  for (const saved of snapshot.playlistPreparations || []) {
    const record = records.get(saved.recordId);
    Object.assign(record, { detail: "Resuming playlist preparation on the server…", prepared: 0 });
    playlistPreparations.set(saved.id, { id: saved.id, record });
  }
  if (changed) saveQueueOrPause();
}

const recordingMatcher = createRecordingMatcher({
  getSource: () => settings.downloadSource,
  execute: (target, flags, timeout) => ytDlp(target, flags, { env: ytDlpEnv, timeout }),
});

app.post("/api/recording/matches", async (req, res) => {
  try {
    res.json(await recordingMatcher.lookup(req.body));
  } catch (error) {
    if (error.status === 400 || error.status === 429) return res.status(error.status).json({ error: error.message });
    console.error("Recording lookup unavailable:", error.shortMessage || error.name || "provider error");
    res.status(502).json({ error: "Could not check recordings from the current source. Try again later." });
  }
});

function parseDownload(body) {
  const { query, title, artist, album, albumArtist, year, genre, trackNumber, coverArtUrl, partOfAlbum } = body || {};
  if (typeof query !== "string" || !query.trim()) throw new Error("query is required");
  if (typeof title !== "string" || !title.trim() || typeof artist !== "string" || !artist.trim()) {
    throw new Error("title and artist are required");
  }

  // "Download album" always files as an album; the setting governs one-offs.
  const asAlbumTrack = partOfAlbum === true || settings.singleFiling === "album";

  const tags = { title, artist };
  if (asAlbumTrack && typeof album === "string" && album.trim()) {
    tags.album = album.trim();
    if (typeof albumArtist === "string" && albumArtist.trim()) tags.albumArtist = albumArtist.trim();
  }
  if (typeof year === "string" && /^\d{4}$/.test(year)) tags.year = year;
  if (typeof genre === "string" && genre.trim()) tags.genre = genre.trim();
  const trackNum = Number(trackNumber);
  if (asAlbumTrack && Number.isInteger(trackNum) && trackNum > 0 && trackNum < 1000) {
    tags.trackNumber = String(trackNum);
  }

  const identity = { title, artist, album: typeof album === "string" ? album : null,
    durationMs: durationMs(body.durationMs), ids: sourceIds(body.sourceIds), preserveAlbum: partOfAlbum === true };
  const recordingUrl = body.recordingUrl == null ? null : canonicalRecordingUrl(body.recordingUrl);
  if (body.recordingUrl != null && !recordingUrl) throw new Error("Invalid recording link");
  return { query, tags, coverArtUrl, recordingUrl, trackNumber: asAlbumTrack ? trackNumber : null,
    identity, duplicateMode: settings.duplicateMode };
}

app.post("/api/download", (req, res) => {
  let job;
  try { job = parseDownload(req.body); }
  catch (err) { return res.status(400).json({ error: err.message }); }
  const firstId = nextActivityId;
  const prevPending = pending.length;
  const { record, duplicate } = stageDownload(job);
  if (queueStorageError || (!duplicate && !saveQueueOrPause())) {
    undoStaging(prevPending, firstId);
    return res.status(503).json({ error: "Download queue storage is unavailable. Nothing was added." });
  }
  pumpQueue();
  res.json({ ok: true, queued: !duplicate, duplicate, id: record.id, position: pending.length });
});

app.post("/api/activity/:id/retry", (req, res) => {
  const rawId = req.params.id;
  const id = Number(rawId);
  if (!/^[1-9]\d*$/.test(rawId) || !Number.isSafeInteger(id)) return res.status(400).json({ error: "Invalid Activity ID." });
  const original = activity.find(item => item.id === id);
  if (!original) return res.status(404).json({ error: "That Activity item is no longer in history." });
  if (original.status !== "failed") return res.status(409).json({ error: "Only failed downloads can be retried." });
  if (original.retryId !== undefined) {
    return res.json({ ok: true, queued: false, duplicate: true, id: original.retryId, position: pending.length });
  }
  if (original.retryBlocked === "possible-library-write" || /^(Interrupted while saving to the library)/.test(original.error || "")) {
    return res.status(409).json({ error: "A file may already have been written. Check the destination before starting a new download." });
  }
  if (original.retryBlocked === "playlist-export" || (original.artist === "M3U playlist export" && !retryJobs.has(id))) {
    return res.status(409).json({ error: "Check Library → Playlists and reopen the playlist to start a new export." });
  }
  const job = retryJobs.get(id);
  if (!job) return res.status(409).json({ error: "This older or unsupported item cannot be retried. Start a new download." });
  if (queueStorageError) return res.status(503).json({ error: "Download queue storage is unavailable. Nothing was added." });

  if (job.duplicateMode !== "disabled" && job.recordingUrl) {
    const destinationKey = jobKey(job.tags, job.trackNumber);
    if ([...queueJobs.values()].some(task => task.job.recordingUrl !== job.recordingUrl &&
        jobKey(task.job.tags, task.job.trackNumber) === destinationKey)) {
      return res.status(409).json({ error: "A different recording for this destination is already queued. Retry after it finishes." });
    }
  }

  const firstId = nextActivityId;
  const prevPending = pending.length;
  const { record, duplicate } = stageDownload(job, id);
  original.retryId = record.id;
  original.canRetry = false;
  if (!saveQueueOrPause()) {
    delete original.retryId;
    original.canRetry = true;
    undoStaging(prevPending, firstId);
    return res.status(503).json({ error: "Download queue storage is unavailable. Nothing was added." });
  }
  pumpQueue();
  res.json({ ok: true, queued: !duplicate, duplicate, id: record.id, position: pending.length });
});

app.post("/api/playlist/download", (req, res) => {
  const { id, name, tracks } = req.body || {};
  if (typeof id !== "string" || !/^[A-Za-z0-9]{1,64}$/.test(id) ||
      typeof name !== "string" || !Array.isArray(tracks) || !tracks.length || tracks.length > 2000) {
    return res.status(400).json({ error: "Invalid playlist or track count (1–2000)" });
  }
  if (activePlaylistExports.has(id) || playlistPreparations.has(id)) return res.status(409).json({ error: "Playlist export already running" });
  let jobs;
  try { jobs = tracks.map(parseDownload); }
  catch (err) { return res.status(400).json({ error: err.message }); }
  const firstId = nextActivityId;
  const prevPending = pending.length;
  const record = addActivity({ title: name, artist: "M3U playlist export", status: "downloading", startedAt: Date.now(),
    retryBlocked: "playlist-export" });
  // Keep the exact Spotify order, including repeated positions sharing a job.
  const records = jobs.map(job => stageDownload(job).record);
  activePlaylistExports.set(id, { id, name, record, records, phase: "waiting" });
  if (queueStorageError || !saveQueueOrPause()) {
    activePlaylistExports.delete(id);
    undoStaging(prevPending, firstId);
    return res.status(503).json({ error: "Download queue storage is unavailable. Nothing was added." });
  }
  pumpQueue();
  res.json({ ok: true, count: jobs.length, id: record.id });
});

app.post("/api/playlist/prepare", (req, res) => {
  const id = spotifyPlaylistId(req.body?.url);
  if (!id) return res.status(400).json({ error: "That doesn't look like a Spotify playlist link." });
  const active = playlistPreparations.get(id) || activePlaylistExports.get(id);
  if (active) return res.status(202).json({ ok: true, id: active.record.id, count: active.record.total ?? null, duplicate: true });
  if (queueStorageError) return res.status(503).json({ error: "Download queue storage is unavailable. Nothing was added." });
  if (playlistPreparations.size >= MAX_PLAYLIST_PREPARATIONS) {
    return res.status(429).json({ error: "Too many playlists are pending preparation. Try again after one finishes." });
  }
  const firstId = nextActivityId;
  const record = addActivity({ title: "Spotify playlist", artist: "Playlist download", kind: "playlist",
    phase: "preparing", detail: "Playlist added. The server will look up the tracks.", status: "downloading",
    startedAt: Date.now(), retryBlocked: "playlist-export" });
  playlistPreparations.set(id, { id, record });
  if (!saveQueueOrPause()) {
    playlistPreparations.delete(id);
    undoStaging(pending.length, firstId);
    return res.status(503).json({ error: "Download queue storage is unavailable. Nothing was added." });
  }
  res.status(202).json({ ok: true, id: record.id, count: null, duplicate: false });
  setImmediate(pumpPlaylistPreparations);
});

function playlistTrackInput(track) {
  if (typeof track?.title !== "string" || !track.title.trim() || track.title.length > 500) return null;
  const title = track.title.trim();
  const artist = typeof track.artist === "string" && track.artist.trim() && track.artist.length <= 500
    ? track.artist.trim() : "Unknown artist";
  const album = typeof track.album === "string" && track.album.trim() && track.album.length <= 500 ? track.album.trim() : null;
  const year = typeof track.year === "string" && /^\d{4}$/.test(track.year) ? track.year : null;
  return { title, artist, album, year, query: `${artist} ${title} lyrics`,
    trackNumber: Number.isInteger(track.trackNumber) && track.trackNumber > 0 && track.trackNumber < 1000 ? track.trackNumber : null,
    durationMs: durationMs(track.durationMs), sourceIds: sourceIds({ spotify: track.id }),
    coverArtUrl: typeof track.coverArtUrl === "string" && track.coverArtUrl.length <= 1024 && allowedCoverArtUrl(track.coverArtUrl)
      ? track.coverArtUrl : null };
}

async function preparePlaylist({ id, record }) {
  const raw = await resolveSpotifyPlaylist(id);
  if (!Array.isArray(raw?.tracks)) throw new Error("No usable Spotify track list.");
  const tracks = raw.tracks.slice(0, MAX_PLAYLIST_BATCH_TRACKS).map(playlistTrackInput).filter(Boolean);
  if (!tracks.length) throw new Error("No downloadable tracks are available for this playlist.");
  const truncated = raw.truncated !== false || tracks.length !== raw.tracks.length;
  const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim().slice(0, 300) : "Spotify playlist";
  Object.assign(record, { title: name, total: tracks.length, prepared: 0, truncated,
    detail: "Preparing track metadata on the server…" });

  // One library scan, then bounded best-effort enrichment for tracks which
  // are not already reusable. The actual download rechecks matches.
  let useIndex = settings.duplicateMode === "smart";
  if (useIndex) {
    try { await duplicateIndex.refresh(true); }
    catch (err) { useIndex = false; console.warn("Playlist library preflight failed:", err.code || err.name); }
  }
  const enrichment = new Map();
  const budget = AbortSignal.timeout(25000);
  await mapLimit(tracks, 4, async track => {
    const trackId = track.sourceIds.spotify;
    const existing = useIndex && duplicateIndex.lookup(parseDownload(track).identity);
    if (!existing && !track.album && trackId && PLAYLIST_BACKEND_URL && !budget.aborted) {
      let lookup = enrichment.get(trackId);
      if (!lookup) {
        lookup = fetch(`${PLAYLIST_BACKEND_URL}/api/track/${trackId}`, {
          signal: AbortSignal.any([budget, AbortSignal.timeout(4500)]), redirect: "error",
        }).then(res => res.ok ? res.json() : null).catch(() => null);
        enrichment.set(trackId, lookup);
      }
      const meta = await lookup;
      if (typeof meta?.album === "string" && meta.album.trim() && meta.album.length <= 500) track.album = meta.album.trim();
      if (typeof meta?.year === "string" && /^\d{4}$/.test(meta.year)) track.year = meta.year;
      if (!track.durationMs) track.durationMs = durationMs(meta?.durationMs);
    }
    record.prepared++;
  });

  // Move prep to the ordinary durable worker queue in a single transaction.
  // Until this save succeeds downloads cannot run. A restart either repeats
  // only network reads or resumes the ordered queued tracks, never both.
  const jobs = tracks.map(parseDownload);
  const firstId = nextActivityId;
  const prevPending = pending.length;
  const preparationDetail = record.detail;
  const repeatedTracks = new Map();
  const records = jobs.map(job => {
    // Repeated entries must retain all their positions in the M3U, but a
    // stable Spotify track ID needs only one audio job within this batch even
    // when library duplicate detection is disabled.
    const trackId = job.identity.ids.spotify;
    if (trackId && repeatedTracks.has(trackId)) return repeatedTracks.get(trackId);
    const queued = stageDownload(job).record;
    if (trackId) repeatedTracks.set(trackId, queued);
    return queued;
  });
  Object.assign(record, { phase: "waiting", detail: truncated
    ? "Spotify returned an incomplete list. Available tracks queued; no M3U will be written."
    : "Tracks queued. The M3U will be written when they finish." });
  playlistPreparations.delete(id);
  activePlaylistExports.set(id, { id, name, record, records, phase: "waiting", exportM3U: !truncated });
  if (queueStorageError || !saveQueueOrPause()) {
    undoStaging(prevPending, firstId);
    activePlaylistExports.delete(id);
    playlistPreparations.set(id, { id, record });
    Object.assign(record, { phase: "preparing", detail: preparationDetail });
    return;
  }
  pumpQueue();
  processPlaylistExports();
}

function pumpPlaylistPreparations() {
  if (queueStorageError || preparingPlaylist || !playlistPreparations.size) return;
  const prep = playlistPreparations.values().next().value;
  preparingPlaylist = true;
  preparePlaylist(prep).catch(err => {
    console.warn("FreeListen playlist preparation failed:", err.code || err.name);
    playlistPreparations.delete(prep.id);
    const message = err.message === "No downloadable tracks are available for this playlist." ? err.message
      : "Could not prepare this playlist. Check that it is public and queue it again.";
    finishActivity(prep.record, "failed", { phase: "finished", error: message, detail: message });
  }).finally(() => {
    preparingPlaylist = false;
    setImmediate(pumpPlaylistPreparations);
  });
}

function processPlaylistExports() {
  if (queueStorageError) return;
  for (const [id, batch] of activePlaylistExports) {
    if (batch.phase !== "waiting" || batch.records.some(isActive)) continue;
    const record = batch.record;
    if (batch.exportM3U === false) {
      const failures = batch.records.filter(item => item.status === "failed").length;
      const detail = `Spotify returned an incomplete list. ${batch.records.length - failures}/${batch.records.length} available tracks finished; no M3U was written.`;
      activePlaylistExports.delete(id);
      finishActivity(record, failures ? "failed" : "completed", { phase: "finished", detail,
        ...(failures ? { error: `${failures} track(s) failed. See Activity for details.` } : {}) });
      if (queueStorageError) return;
      continue;
    }
    batch.phase = "writing";
    if (record.kind === "playlist") Object.assign(record, { phase: "writing", detail: "Writing the M3U playlist…" });
    if (!saveQueueOrPause()) {
      batch.phase = "waiting";
      if (record.kind === "playlist") Object.assign(record, { phase: "waiting", detail: "Waiting for storage before writing M3U." });
      return;
    }
    const { name, records } = batch;
    let status, extra;
    try {
      const result = exportPlaylist(SAVE_DIR, { name, id, records });
      status = result.missing ? "failed" : "completed";
      extra = { filename: result.filename, ...(result.missing ? { error: `${result.missing} track(s) missing; partial playlist saved` } : {}) };
    } catch (err) {
      status = "failed";
      extra = { error: err.message || String(err) };
    }
    activity = [record, ...activity.filter(item => item !== record)];
    activePlaylistExports.delete(id);
    if (record.kind === "playlist") Object.assign(extra, { phase: "finished",
      detail: status === "completed" ? "The M3U is ready in Library → Playlists." : (extra.error || "M3U export failed.") });
    finishActivity(record, status, extra);
    if (queueStorageError) return;
  }
}

// Retried once: YouTube downloads fail transiently often enough to warrant it.
// execa puts the exit code in message and the useful text in stderr, so a
// bare message is "Command failed with exit code 1" plus the whole command
// line. This pulls out yt-dlp's own ERROR line instead.
function downloadErrorText(err) {
  const stderr = typeof err?.stderr === "string" ? err.stderr : "";
  const line = stderr.split(String.fromCharCode(10)).map(l => l.trim()).filter(Boolean)
    .reverse()
    .find(l => /^ERROR[:\s]/i.test(l));
  // "ERROR: [soundcloud] 718846078: This video is DRM protected" becomes
  // "This video is DRM protected".
  if (line) {
    return line
      .replace(/^ERROR:?\s*/i, "")
      .replace(/^\[[^\]]+\]\s*/, "")
      .replace(/^[\w-]+:\s*/, "")
      .trim();
  }
  return err?.shortMessage || err?.message || String(err);
}

// Retrying is only worth it for transient failures. A DRM-protected track,
// which is most of SoundCloud's commercial catalogue, fails identically every
// time, so it is reported straight away rather than after a second attempt.
// The check runs over stderr too, since that is where yt-dlp says why.
function isPermanentFailure(err) {
  const haystack = [err?.stderr, err?.shortMessage, err?.message].filter(Boolean).join(" ");
  return /DRM protected|is not available|Private video|members-only|removed by the uploader|Video unavailable|requested format is not available/i.test(haystack);
}

async function runDownloadJob(job, record) {
  try {
    await attemptDownload(job, record);
  } catch (err) {
    const message = downloadErrorText(err);
    if (isPermanentFailure(err) || err.code === "QUEUE_STORAGE" || queueJobs.get(record.id)?.writeStarted) {
      console.error(`Failed ("${job.query}"):`, message);
      finishActivity(record, "failed", { error: message });
      return;
    }
    console.warn(`Retrying "${job.query}" after: ${message}`);
    await new Promise(r => setTimeout(r, 3000));
    try {
      await attemptDownload(job, record);
    } catch (err2) {
      const message2 = downloadErrorText(err2);
      console.error(`Failed ("${job.query}"):`, message2);
      finishActivity(record, "failed", { error: message2 });
    }
  }
}

async function attemptDownload(job, record) {
  const { query, tags, trackNumber, coverArtUrl } = job;
  const { title, artist } = tags;

  const format = AUDIO_FORMATS.includes(settings.audioFormat) ? settings.audioFormat : "mp3";
  const quality = settings.audioQuality || DEFAULT_QUALITY[format];

  const { dir: destDir, baseName } = renderDestination(tags, trackNumber);

  const mode = job.duplicateMode;
  function checkExisting() {
    if (mode === "disabled") return null;
    // Prefer a valid destination match; then search other folders.
    const existing = findExistingDownload(destDir, baseName);
    if (existing) {
      const relative = relKey(path.join(destDir, existing));
      if (resolveLibraryPath(relative)) {
        const indexed = mode === "smart" ? duplicateIndex.get(relative) : null;
        if (mode !== "smart" || !indexed || !songKey(indexed) || compatible(indexed, job.identity)) return relative;
      }
    }
    return mode === "smart" ? duplicateIndex.lookup(job.identity)?.path || null : null;
  }
  function skip(relative) {
    console.log("Skipped (already have it):", relative);
    finishActivity(record, "skipped", { filename: path.basename(relative), libraryPath: relative });
  }
  if (mode === "smart") await duplicateIndex.refresh();
  const existing = checkExisting();
  if (existing) { skip(existing); return; }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ytdl-"));
  const cleanup = () => fs.rm(tmpDir, { recursive: true, force: true }, () => {});

  try {
    // yt-dlp's "ytsearchN:" pseudo-URL searches and downloads the top match,
    // with no API key or quota.
    const ytDlpOpts = {
      output: path.join(tmpDir, "%(id)s.%(ext)s"),
      extractAudio: true,
      audioFormat: format,
      ffmpegLocation: ffmpegPath,
      noPlaylist: true,
    };
    // FLAC has no quality knob. The others take an mp3 VBR level or a "<N>K"
    // bitrate, which ffmpeg tells apart by shape.
    if (format !== "flac" && quality) ytDlpOpts.audioQuality = quality;
    const prefix = SOURCE_SEARCH_PREFIX[settings.downloadSource] || SOURCE_SEARCH_PREFIX.youtube;
    const selected = job.recordingUrl == null ? null : canonicalRecordingUrl(job.recordingUrl);
    if (job.recordingUrl != null && !selected) throw new Error("Invalid recording link");
    const transfer = makeTransfer(providerFor(selected, settings.downloadSource), selected);
    liveTransfers.set(record, transfer);
    await runTransfer(ytDlp, selected || `${prefix}1:${query}`, ytDlpOpts, { env: ytDlpEnv }, update => transfer.accept(update));

    const entries = fs.readdirSync(tmpDir);
    const produced = entries.find(f => f.toLowerCase().endsWith(`.${format}`));
    if (!produced) throw new Error(missingOutputMessage(entries, format));
    const rawPath = path.join(tmpDir, produced);
    transfer.tagging();

    // Best-effort: a missing/unreachable cover shouldn't fail the download.
    let coverBuffer = null;
    if (allowedCoverArtUrl(coverArtUrl) && SUPPORTS_EMBEDDED_ART[format]) {
      try {
        const imgRes = await fetch(coverArtUrl, { redirect: "follow" });
        const finalUrl = imgRes.url || coverArtUrl;
        // A redirect can leave the allowlist, so re-check where we landed.
        if (imgRes.ok && allowedCoverArtUrl(finalUrl)) {
          const len = Number(imgRes.headers.get("content-length") || 0);
          if (len <= MAX_COVER_ART_BYTES) {
            const buf = Buffer.from(await imgRes.arrayBuffer());
            if (buf.length <= MAX_COVER_ART_BYTES) coverBuffer = buf;
          }
        } else if (imgRes.ok) {
          console.warn(`Cover art redirected off-allowlist for "${title}": ${finalUrl}`);
        }
      } catch (e) {
        console.warn(`Cover art fetch failed for "${title}":`, e.message || e);
      }
    }

    const lyricsMode = LYRICS_MODES.includes(settings.lyrics) ? settings.lyrics : "off";
    const lyrics = lyricsMode === "off" ? null : await fetchLyrics(tags);
    const embedLyrics = lyrics && (lyricsMode === "embedded" || lyricsMode === "both")
      ? (lyrics.plainLyrics || lyrics.syncedLyrics)
      : null;

    const taggedPath = path.join(tmpDir, `tagged.${format}`);
    await embedMetadata(rawPath, taggedPath, format, tags, coverBuffer, embedLyrics);

    // Re-check before writing in case the same track landed mid-download. A
    // match means it is the same track, so drop this copy rather than saving
    // a second "Title (2)".
    ensureDir(destDir);
    const metadata = mode === "smart" ? await probeMetadata(taggedPath) : null;
    if (mode === "smart") await duplicateIndex.refresh();
    const landedMeanwhile = checkExisting();
    if (landedMeanwhile) { skip(landedMeanwhile); return; }
    // Never overwrite an existing file, even when duplicate detection is disabled.
    markLibraryWrite(record);
    let destPath, actualBaseName;
    for (let i=1; ; i++) {
      actualBaseName = i === 1 ? baseName : baseName + " (" + i + ")";
      destPath = path.join(destDir, actualBaseName + "." + format);
      try { fs.copyFileSync(taggedPath, destPath, fs.constants.COPYFILE_EXCL); break; }
      catch (err) { if (err.code !== "EEXIST") throw err; }
    }
    if (mode === "smart") duplicateIndex.remember(relKey(destPath), {
      ...tags, durationMs: metadata?.durationMs, ids: job.identity.ids
    }); else duplicateIndex.invalidate();

    // A .lrc sits next to the track; music servers pick it up by filename.
    if (lyrics && (lyricsMode === "lrc" || lyricsMode === "both")) {
      const lrcBody = lyrics.syncedLyrics || lyrics.plainLyrics;
      if (lrcBody) {
        try {
          fs.writeFileSync(path.join(destDir, `${actualBaseName}.lrc`), lrcBody, "utf8");
        } catch (err) {
          console.warn(`Could not write .lrc for "${tags.title}":`, err.message || err);
        }
      }
    }

    console.log(`Saved: ${relKey(destPath)}`);
    finishActivity(record, "completed", { filename: path.basename(destPath), libraryPath: relKey(destPath) });
  } finally {
    liveTransfers.delete(record);
    cleanup();
  }
}

// Only listen when started directly, so the test suite can require this file
// for its pure helpers without a server appearing on a port.
restoreDownloadQueue();
queueMicrotask(() => { pumpQueue(); processPlaylistExports(); pumpPlaylistPreparations(); });

if (require.main === module) {
  expireLibraryTrash();
  setInterval(expireLibraryTrash, 60 * 60 * 1000).unref();
  app.listen(PORT, () => console.log(`Download backend listening on http://localhost:${PORT}`));
}

module.exports = {
  app,
  allowedCoverArtUrl,
  sanitizeForFilename,
  validTemplate,
  renderDestination,
  clampConcurrency,
  isPermanentFailure,
  downloadErrorText,
  hashPassword,
  // renderDestination reads the live settings object, so tests need a way to
  // choose templates without going through the HTTP API.
  _setSettingsForTest: patch => { settings = { ...settings, ...patch }; },
};
