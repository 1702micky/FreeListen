"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const net = require("node:net");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { readQueue } = require("../download-store");
const SERVER = path.join(__dirname, "..", "server.js");

const id = "0123456789012345678901";
const SECOND = "1234567890123456789012";
const FIRST = "2345678901234567890123";
const validUrl = `https://open.spotify.com/intl-it/playlist/${id}?si=tracking`;
const tracks = [SECOND, FIRST, SECOND].map((id, i) => ({
  id, title: i === 1 ? "First" : "Second", artist: "Fixture Artist", album: null, year: null,
  trackNumber: null, durationMs: null,
}));
async function until(fn, msg) {
  const end = Date.now() + 7000;
  let last;
  while (Date.now() < end) {
    try { if ((last = await fn())) return last; }
    catch (err) { last = err; }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail(msg + (last instanceof Error ? ": " + last.message : ""));
}
async function listening(listener) {
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  return listener.address().port;
}

async function fixture(t, duplicateMode = "standard") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fl-playlist-prep-"));
  const music = path.join(root, "music"), config = path.join(root, "config");
  const journal = path.join(config, "download-queue.json");
  const playlist = path.join(music, "Playlists", `Durable playlist [${id}].m3u`);
  fs.mkdirSync(path.join(music, "Fixture Artist"), { recursive: true });
  fs.mkdirSync(config);
  for (const title of ["First", "Second"]) fs.writeFileSync(path.join(music, "Fixture Artist", title + ".mp3"), "fixture");
  fs.writeFileSync(path.join(config, "settings.json"), JSON.stringify({ duplicateMode, singleFiling: "single" }));
  const mock = path.join(root, "source.cjs");
  const audioLog = path.join(root, "unexpected-audio");
  fs.writeFileSync(mock, `
    const Module = require("node:module"), fs = require("node:fs");
    const load = Module._load;
    Module._load = function(id, ...args) {
      if (id === "yt-dlp-exec") return () => {
        fs.writeFileSync(process.env.TEST_AUDIO_LOG, "synthetic audio stub");
        if (process.env.TEST_PAUSE_AUDIO === "yes") return new Promise(() => {});
        return Promise.reject(new Error("Video unavailable: network disabled test"));
      };
      return load.call(this, id, ...args);
    };
  `);
  const settings = { hold: false, pauseAudio: false, truncated: false, override: null };
  const proxyCalls = [];
  const proxy = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    proxyCalls.push(url.pathname);
    if (url.pathname === "/api/playlist") {
      assert.equal(url.searchParams.get("url"), `https://open.spotify.com/playlist/${id}`);
      if (settings.hold) return;
      return res.setHeader("Content-Type","application/json")
        .end(JSON.stringify(settings.override || { name: "Durable playlist", tracks, truncated: settings.truncated }));
    }
    res.setHeader("Content-Type", "application/json").end(JSON.stringify({ album: "Album fixture", year: "2012", durationMs: 120000 }));
  });
  const proxyPort = await listening(proxy);
  const listener = net.createServer();
  const apiPort = await listening(listener);
  await new Promise(resolve => listener.close(resolve));

  let child;
  let closed;
  let cookie;
  async function stop() {
    if (!child) return;
    child.kill("SIGKILL");
    await closed;
    child = null;
  }
  t.after(async () => {
    await stop();
    proxy.closeAllConnections();
    await new Promise(resolve => proxy.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const api = (route, method = "GET", data, auth = true) => fetch("http://127.0.0.1:" + apiPort + route, {
    method, headers: { "Content-Type": "application/json", ...(auth && cookie ? { Cookie: cookie } : {}) },
    ...(data ? { body: JSON.stringify(data) } : {}),
  });
  async function start(initial = false) {
    const log = [];
    child = spawn(process.execPath, ["--require", mock, SERVER], {
      env: { ...process.env, PORT: String(apiPort), MUSIC_DIR: music, CONFIG_DIR: config, DISABLE_AUTH: "false",
        PLAYLIST_BACKEND_URL: "http://127.0.0.1:" + proxyPort, TEST_AUDIO_LOG: audioLog,
        TEST_PAUSE_AUDIO: settings.pauseAudio ? "yes" : "no" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    closed = once(child, "close");
    child.stderr.on("data", data => log.push(String(data)));
    try { await until(async () => (await api("/api/health")).ok, "server starts"); }
    catch (err) { throw new Error(err.message + " " + log.join("")); }
    const signIn = await api("/api/auth/" + (initial ? "setup" : "login"), "POST", {
      username: "tester", password: "fixture-password-123",
    });
    assert.equal(signIn.status, 200);
    cookie = signIn.headers.get("set-cookie").split(";")[0];
  }
  const prepare = (url = validUrl, auth) => api("/api/playlist/prepare", "POST", { url }, auth);
  const activity = async () => (await api("/api/activity")).json();
  return { journal, playlist, audioLog, settings, proxyCalls, api, activity, prepare, start, stop };
}

test("single ACK persists before Spotify completes and survives SIGKILL with ordered, repeated M3U tracks", { timeout: 25000 }, async t => {
  const f = await fixture(t);
  f.settings.hold = true;
  await f.start(true);
  assert.equal((await f.prepare(validUrl, false)).status, 401);
  for (const invalid of [
    `https://example.net/playlist/${id}`, `https://open.spotify.com.example.net/playlist/${id}`,
    `https://open.spotify.com@127.0.0.1/playlist/${id}`, `http://open.spotify.com/playlist/${id}`,
    `https://open.spotify.com/album/${id}`, "spotify:playlist:too-short",
  ]) assert.equal((await f.prepare(invalid)).status, 400);
  const response = await f.prepare();
  assert.equal(response.status, 202);
  const result = await response.json();
  assert.deepEqual(result, { ok: true, id: 1, count: null, duplicate: false });
  const saved = readQueue(f.journal);
  assert.equal(saved.version, 2);
  assert.deepEqual(saved.playlistPreparations, [{ id, recordId: result.id }]);
  assert.equal(saved.records[0].phase, "preparing");
  const duplicate = await (await f.prepare(`spotify:playlist:${id}`)).json();
  assert.deepEqual(duplicate, { ok: true, id: result.id, count: null, duplicate: true });
  assert.equal((await f.api("/api/activity", "DELETE")).status, 200);
  assert.equal((await f.activity()).items[0].phase, "preparing");
  await until(() => f.proxyCalls.length === 1, "provider request was launched");
  await f.stop(); // The first browser request already returned; no client owns the job.
  f.settings.hold = false;
  await f.start();
  const batch = await until(async () => (await f.activity()).items.find(x => x.id === result.id && x.status === "completed"),
    "M3U preparation and download resumed");
  assert.equal(batch.kind, "playlist");
  assert.equal(batch.phase, "finished");
  assert.equal(batch.total, 3);
  assert.equal(batch.prepared, 3);
  assert.equal(f.proxyCalls.filter(x => x === `/api/track/${SECOND}`).length, 1, "repeated tracks share enrichment");
  assert.equal(fs.readFileSync(f.playlist, "utf8"),
    "#EXTM3U\n../Fixture Artist/Second.mp3\n../Fixture Artist/First.mp3\n../Fixture Artist/Second.mp3\n");
  assert.equal(fs.existsSync(f.audioLog), false);
  assert.deepEqual(readQueue(f.journal).playlistPreparations, []);
});

test("incomplete or partially invalid provider listing queues only known tracks and writes no M3U", { timeout: 20000 }, async t => {
  const f = await fixture(t);
  f.settings.override = { name: "Durable playlist", tracks: [tracks[0], { title: null }, tracks[1]], truncated: false };
  fs.mkdirSync(path.dirname(f.playlist));
  fs.writeFileSync(f.playlist, "Existing full playlist stays untouched");
  await f.start(true);
  const response = await f.prepare();
  assert.equal(response.status, 202);
  const { id } = await response.json();
  const batch = await until(async () => (await f.activity()).items.find(x => x.id === id && x.phase === "finished"),
    "partial batch finishes");
  assert.equal(batch.status, "completed");
  assert.equal(batch.total, 2);
  assert.equal(batch.truncated, true);
  assert.match(batch.detail, /no M3U was written/);
  assert.equal(fs.readFileSync(f.playlist, "utf8"), "Existing full playlist stays untouched");
  assert.deepEqual(fs.readdirSync(path.dirname(f.playlist)), [path.basename(f.playlist)]);
  assert.equal(fs.existsSync(f.audioLog), false);
});

test("prepare never acknowledges or contacts Spotify if journal persistence fails", { timeout: 15000 }, async t => {
  const f = await fixture(t);
  await f.start(true);
  fs.mkdirSync(f.journal);
  const response = await f.prepare();
  assert.equal(response.status, 503);
  assert.match((await response.json()).error, /Nothing was added/);
  assert.deepEqual(f.proxyCalls, []);
  assert.deepEqual((await f.activity()).items, []);
});

test("repeated Spotify track ID shares one job per batch even with duplicates disabled", { timeout: 15000 }, async t => {
  const f = await fixture(t, "disabled");
  f.settings.pauseAudio = true;
  await f.start(true);
  assert.equal((await f.prepare()).status, 202);
  const saved = await until(() => {
    const state = readQueue(f.journal);
    return state?.exports.length ? state : null;
  }, "playlist staged ordered references");
  assert.equal(saved.jobs.length, 2);
  assert.equal(saved.exports[0].trackIds.length, 3);
  assert.equal(saved.exports[0].trackIds[0], saved.exports[0].trackIds[2]);
  assert.notEqual(saved.exports[0].trackIds[0], saved.exports[0].trackIds[1]);
});
