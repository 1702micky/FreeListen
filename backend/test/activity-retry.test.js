"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { readQueue, writeQueue } = require("../download-store");
const SERVER = path.join(__dirname, "..", "server.js");

const recording = "https://www.youtube.com/watch?v=abcdefghijk";
const alternative = "https://www.youtube.com/watch?v=lmnopqrstuv";
const firstTrack = {
  query: "private retry query fixture", title: "Test Sonata", artist: "Performer",
  album: "Selected edition", albumArtist: "Composer", partOfAlbum: true,
  trackNumber: 7, durationMs: 120000, year: "2012", recordingUrl: recording,
  sourceIds: { spotify: "1234567890123456789012" },
};

async function waitFor(fn, msg) {
  const end = Date.now() + 7000;
  let last;
  while (Date.now() < end) {
    try { if ((last = await fn())) return last; }
    catch (err) { last = err; }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail(msg + (last instanceof Error ? ": " + last.message : ""));
}

async function fixture(t, duplicateMode = "disabled") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fl-retry-"));
  const music = path.join(root, "music"), config = path.join(root, "config");
  const storage = path.join(config, "download-queue.json");
  fs.mkdirSync(music); fs.mkdirSync(config);
  fs.writeFileSync(path.join(config, "settings.json"), JSON.stringify({ duplicateMode, maxConcurrentDownloads: 1 }));
  const preload = path.join(root, "source.cjs"), observed = path.join(root, "executions.jsonl");
  fs.writeFileSync(preload, `
    const Module = require("node:module"), fs = require("node:fs");
    const load = Module._load;
    Module._load = function(id, ...args) {
      if (id === "yt-dlp-exec") return (target) => {
        fs.appendFileSync(process.env.TEST_SOURCE_LOG, JSON.stringify(target) + "\\n");
        if (process.env.TEST_HOLD_SOURCE === "yes") return new Promise(() => {});
        return Promise.reject(new Error("Video unavailable: synthetic failure"));
      };
      return load.call(this, id, ...args);
    };
  `);
  const socket = net.createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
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
  const api = (route, method = "GET", data, auth = true) => fetch("http://127.0.0.1:" + port + route, {
    method, headers: { "Content-Type": "application/json", ...(auth && cookie ? { Cookie: cookie } : {}) },
    ...(data ? { body: JSON.stringify(data) } : {}),
  });
  async function start({ hold = false, initial = false } = {}) {
    const log = [];
    child = spawn(process.execPath, ["--require", preload, SERVER], {
      env: { ...process.env, PORT: String(port), MUSIC_DIR: music, CONFIG_DIR: config, DISABLE_AUTH: "false",
        TEST_SOURCE_LOG: observed, TEST_HOLD_SOURCE: hold ? "yes" : "no" },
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
  const activity = async () => (await api("/api/activity")).json();
  const executions = () => fs.readFileSync(observed, "utf8").trim().split("\n").map(line => JSON.parse(line));
  const retry = (id, injection, auth) => api(`/api/activity/${id}/retry`, "POST", injection, auth);
  async function enqueue(data = firstTrack) {
    const response = await api("/api/download", "POST", data);
    assert.equal(response.status, 200);
    return response.json();
  }
  async function failed(id) {
    return waitFor(async () => (await activity()).items.find(x => x.id === id && x.status === "failed"), "download failed");
  }
  return { storage, api, activity, executions, retry, enqueue, failed, start, stop };
}

test("retry survives restart, retains the exact candidate and is durable/idempotent even without duplicate detection",
  { timeout: 25000 }, async t => {
  const f = await fixture(t);
  await f.start({ initial: true });
  const first = await f.enqueue();
  assert.equal((await f.failed(first.id)).canRetry, true);
  assert.deepEqual(f.executions(), [recording]);
  const publicActivity = JSON.stringify(await f.activity());
  assert.doesNotMatch(publicActivity, /private retry query fixture|abcdefghijk|recordingUrl|duplicateMode/);
  assert.equal((await f.retry(first.id, {}, false)).status, 401);
  assert.equal((await f.retry("1e0")).status, 400);
  assert.equal((await f.retry(999999)).status, 404);

  await f.stop();
  await f.start({ hold: true });
  const response = await f.retry(first.id, { recordingUrl: alternative, query: "must be ignored" });
  assert.equal(response.status, 200);
  const retry = await response.json();
  assert.equal(retry.queued, true);
  assert.notEqual(retry.id, first.id);
  const repeated = await (await f.retry(first.id)).json();
  assert.deepEqual({ ...repeated, position: 0 }, { ok: true, id: retry.id, queued: false, duplicate: true, position: 0 });
  await waitFor(() => f.executions().length === 2, "pinned source used again");
  assert.deepEqual(f.executions(), [recording, recording]);
  const journal = readQueue(f.storage);
  const queued = journal.jobs.find(x => x.id === retry.id).job;
  assert.equal(queued.recordingUrl, recording);
  assert.equal(queued.tags.album, "Selected edition");
  assert.equal(queued.tags.albumArtist, "Composer");
  assert.equal(queued.tags.year, "2012");
  assert.equal(queued.trackNumber, 7);
  assert.equal(queued.identity.durationMs, 120000);
  assert.equal(queued.identity.ids.spotify, firstTrack.sourceIds.spotify);
  assert.equal(queued.duplicateMode, "disabled");
  assert.equal(journal.retries.some(x => x.id === first.id), false);

  await f.stop();
  await f.start({ hold: true });
  assert.equal((await (await f.retry(first.id)).json()).id, retry.id);
  assert.equal((await f.retry(retry.id)).status, 409);
  const a = await f.activity();
  assert.equal(a.items.find(x => x.id === first.id).retryId, retry.id);
  assert.equal(a.items.find(x => x.id === retry.id).retryOf, first.id);
  assert.equal((await f.api("/api/activity", "DELETE")).status, 200);
  assert.equal((await f.retry(first.id)).status, 404);
  assert.deepEqual(readQueue(f.storage).retries, []);
  assert.equal((await f.activity()).items.length, 1, "clearing history keeps live retry");
});

test("adopts a matching active job, but not a different candidate at the same destination", { timeout: 25000 }, async t => {
  const f = await fixture(t, "standard");
  await f.start({ initial: true });
  const mismatch = await f.enqueue();
  await f.failed(mismatch.id);
  const same = await f.enqueue({ ...firstTrack, title: "Second movement" });
  await f.failed(same.id);
  await f.stop();
  await f.start({ hold: true });
  await f.enqueue({ ...firstTrack, recordingUrl: alternative });
  const unavailable = await f.retry(mismatch.id);
  assert.equal(unavailable.status, 409);
  assert.match((await unavailable.json()).error, /different recording/);
  const active = await f.enqueue({ ...firstTrack, title: "Second movement" });
  const adopted = await (await f.retry(same.id)).json();
  assert.equal(adopted.id, active.id);
  assert.equal(adopted.queued, false);
  assert.equal(adopted.duplicate, true);
  assert.equal((await f.activity()).items.length, 4);
});

test("older, exported, and possibly written entries never enqueue blindly", { timeout: 20000 }, async t => {
  const f = await fixture(t);
  writeQueue(f.storage, {
    version: 1, nextId: 5, visible: [4, 3, 2, 1],
    records: [
      { id: 1, title: "Old failure", status: "failed" },
      { id: 2, title: "Unknown track write", status: "downloading" },
      { id: 3, title: "Unknown playlist write", status: "downloading" },
      { id: 4, title: "Completed", status: "completed" },
    ],
    jobs: [{ id: 2, key: "t", writeStarted: true,
      job: { query: "x", tags: { title: "x", artist: "y" }, identity: {}, duplicateMode: "standard" } }],
    exports: [{ id: "m1", name: "Edited", recordId: 3, trackIds: [2], phase: "writing" }],
  });
  await f.start({ initial: true });
  for (const [id, message] of [
    [1, /older or unsupported/], [2, /check the destination/i], [3, /start a new export/], [4, /only failed/i],
  ]) {
    const response = await f.retry(id);
    assert.equal(response.status, 409);
    assert.match((await response.json()).error, message);
  }
  assert.equal((await f.activity()).active, 0);
});

test("persistence failure does not consume the failed row's one retry", { timeout: 15000 }, async t => {
  const f = await fixture(t);
  await f.start({ initial: true });
  const first = await f.enqueue();
  await f.failed(first.id);
  fs.renameSync(f.storage, f.storage + ".saved");
  fs.mkdirSync(f.storage);
  const response = await f.retry(first.id);
  assert.equal(response.status, 503);
  assert.match((await response.json()).error, /Nothing was added/);
  const a = await f.activity();
  assert.equal(a.items.length, 1);
  assert.equal(a.items[0].canRetry, true);
  assert.equal(a.items[0].retryId, undefined);
  assert.equal(f.executions().length, 1);
});
