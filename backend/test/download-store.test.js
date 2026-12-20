"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { readQueue, writeQueue, retained } = require("../download-store");
const SERVER = path.join(__dirname, "..", "server.js");

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(fn, msg) {
  const deadline = Date.now() + 7000;
  let last;
  while (Date.now() < deadline) {
    try { if ((last = await fn())) return last; }
    catch (err) { last = err; }
    await sleep(30);
  }
  assert.fail(msg + (last instanceof Error ? ": " + last.message : ""));
}
async function freePort() {
  const listener = net.createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  return port;
}

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fl-download-queue-"));
  const music = path.join(root, "music"), config = path.join(root, "config");
  const storage = path.join(config, "download-queue.json");
  fs.mkdirSync(music); fs.mkdirSync(config);
  fs.writeFileSync(path.join(config, "settings.json"), JSON.stringify({ duplicateMode: "standard", maxConcurrentDownloads: 1 }));
  const port = await freePort();
  let child;
  let closed;
  let cookie;
  async function stop() {
    if (!child) return;
    child.kill("SIGKILL");
    await closed;
    child = null;
  }
  t.after(async () => { await stop(); fs.rmSync(root, { recursive: true, force: true }); });
  const api = (route, method = "GET", data) => fetch("http://127.0.0.1:" + port + route, {
    method, headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
    ...(data ? { body: JSON.stringify(data) } : {}),
  });
  async function start(preload, initial = false) {
    const log = [];
    child = spawn(process.execPath, [...(preload ? ["--require", preload] : []), SERVER], {
      env: { ...process.env, PORT: String(port), MUSIC_DIR: music, CONFIG_DIR: config, DISABLE_AUTH: "false" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    closed = once(child, "close");
    child.stderr.on("data", data => log.push(String(data)));
    try { await waitFor(async () => (await api("/api/health")).ok, "server starts"); }
    catch (err) { throw new Error(err.message + " " + log.join("")); }
    const signIn = await api("/api/auth/" + (initial ? "setup" : "login"), "POST", {
      username: "tester", password: "fixture-password-123",
    });
    assert.equal(signIn.status, 200);
    cookie = signIn.headers.get("set-cookie").split(";")[0];
  }
  const track = title => ({ query: title, title, artist: "Fixture Artist" });
  function addAudio(title) {
    const dir = path.join(music, "Fixture Artist");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, title + ".mp3"), "fixture");
  }
  const activity = async () => (await api("/api/activity")).json();
  return { root, music, storage, start, stop, api, track, addAudio, activity };
}

test("abrupt restart preserves queued work, Activity and a waiting M3U with repeats", { timeout: 20000 }, async t => {
  const f = await fixture(t);
  const mock = path.join(f.root, "hold-yt.cjs");
  fs.writeFileSync(mock, `
    const Module = require("node:module");
    const load = Module._load;
    Module._load = function(id, ...args) {
      if (id === "yt-dlp-exec") return () => new Promise(() => {});
      return load.call(this, id, ...args);
    };
  `);
  f.addAudio("Already here");
  await f.start(mock, true);
  let result = await f.api("/api/download", "POST", f.track("Already here"));
  assert.equal(result.status, 200);
  const doneId = (await result.json()).id;
  await waitFor(async () => (await f.activity()).items.some(x => x.id === doneId && x.status === "skipped"), "first job skipped");
  result = await f.api("/api/playlist/download", "POST", { id: "p1", name: "Restart songs", tracks: [
    f.track("First"), f.track("Second"), f.track("First"),
  ] });
  assert.equal(result.status, 200);
  const exportId = (await result.json()).id;
  const snapshot = readQueue(f.storage);
  assert.equal(snapshot.jobs.length, 2);
  assert.equal(snapshot.exports.length, 1);
  assert.equal(snapshot.exports[0].trackIds[0], snapshot.exports[0].trackIds[2]);
  assert.equal(snapshot.records.find(x => x.title === "First").status, "downloading");
  assert.equal(snapshot.records.find(x => x.title === "Second").status, "queued");
  await f.stop();
  f.addAudio("First"); f.addAudio("Second");
  await f.start();
  const resultAfter = await waitFor(async () => {
    const a = await f.activity();
    return a.items.some(x => x.id === exportId && x.status === "completed") ? a : null;
  }, "resumed export completes");
  assert.equal(resultAfter.items.find(x => x.id === doneId).status, "skipped");
  assert.equal(resultAfter.items.find(x => x.title === "First").recovered, true);
  assert.equal(resultAfter.items.find(x => x.title === "Second").status, "skipped");
  const m3u = path.join(f.music, "Playlists", "Restart songs [p1].m3u");
  assert.equal(fs.readFileSync(m3u, "utf8"), "#EXTM3U\n../Fixture Artist/First.mp3\n../Fixture Artist/Second.mp3\n../Fixture Artist/First.mp3\n");
  assert.equal((await f.api("/api/activity", "DELETE")).status, 200);
  await f.stop();
  await f.start();
  assert.deepEqual((await f.activity()).items, []);
});

test("recovery never replays a possibly committed M3U or library write", { timeout: 20000 }, async t => {
  const f = await fixture(t);
  const playlist = path.join(f.music, "Playlists", "Edited [m1].m3u");
  fs.mkdirSync(path.dirname(playlist));
  fs.writeFileSync(playlist, "user edits");
  writeQueue(f.storage, {
    version: 1, nextId: 3, visible: [2, 1],
    records: [
      { id: 1, title: "Unknown track write", status: "downloading" },
      { id: 2, title: "Edited", status: "downloading" },
    ],
    jobs: [{ id: 1, key: "t", writeStarted: true, job: { query: "x", tags: { title: "x", artist: "y" }, identity: {} } }],
    exports: [{ id: "m1", name: "Edited", recordId: 2, trackIds: [1], phase: "writing" }],
  });
  await f.start(null, true);
  const a = await f.activity();
  assert.match(a.items.find(x => x.id === 1).error, /Interrupted while saving/);
  assert.match(a.items.find(x => x.id === 2).error, /Interrupted while writing/);
  assert.ok(a.items.every(x => x.status === "failed"));
  assert.equal(fs.readFileSync(playlist, "utf8"), "user edits");
});

test("queue storage failure does not acknowledge or start a new job", { timeout: 15000 }, async t => {
  const f = await fixture(t);
  await f.start(null, true);
  fs.mkdirSync(f.storage);
  let response = await f.api("/api/download", "POST", f.track("Do not download"));
  assert.equal(response.status, 503);
  assert.match((await response.json()).error, /Nothing was added/);
  response = await f.api("/api/playlist/download", "POST", { id: "abc", name: "Do not export", tracks: [f.track("Do not download")] });
  assert.equal(response.status, 503);
  const a = await f.activity();
  assert.deepEqual(a.items, []);
  assert.equal(a.queueStorageWarning, true);
  assert.equal(a.active, 0);
});

test("activity limit never hides unfinished work and old terminal entries are bounded", () => {
  const queued = Array.from({ length: 301 }, (_, id) => ({ id, status: "queued" }));
  const old = [{ id: 1000, status: "failed", finishedAt: 200 }, { id: 1001, status: "completed", finishedAt: 100 }];
  const active = { id: 1002, status: "downloading" };
  assert.deepEqual(retained([...old, ...queued, active], 1), { items: [old[0], ...queued, active], truncated: true });
});

test("unreadable saved queue stays untouched while Activity explains the pause", { timeout: 15000 }, async t => {
  const f = await fixture(t);
  const corrupted = '{"version":1,"incomplete":';
  fs.writeFileSync(f.storage, corrupted);
  await f.start(null, true);
  assert.equal((await f.activity()).queueStorageWarning, true);
  assert.equal((await f.api("/api/download", "POST", f.track("Do not start"))).status, 503);
  assert.equal((await f.api("/api/activity", "DELETE")).status, 503);
  assert.equal(fs.readFileSync(f.storage, "utf8"), corrupted);
});
