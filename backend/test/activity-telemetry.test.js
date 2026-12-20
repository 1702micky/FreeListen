"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { PassThrough } = require("node:stream");
const Module = require("node:module");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "free-activity-transfer-"));
process.env.MUSIC_DIR = path.join(tmp, "music");
process.env.CONFIG_DIR = path.join(tmp, "config");
process.env.DISABLE_AUTH = "false";
const control = {};
const fake = () => { throw new Error("Expected a streamed download"); };
fake.exec = (target, flags) => {
  const running = new Promise((resolve, reject) => { control.finish = reject; });
  running.stdout = new PassThrough();
  running.stderr = new PassThrough();
  control.running = running;
  control.target = target;
  control.flags = flags;
  return running;
};
const load = Module._load;
let app;
try {
  Module._load = function(specifier, ...args) {
    return specifier === "yt-dlp-exec" ? fake : load.call(this, specifier, ...args);
  };
  ({ app } = require("../server"));
} finally { Module._load = load; }

async function until(fn, desc) {
  for (let i = 0; i < 80; i++) {
    const found = await fn();
    if (found) return found;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail(desc);
}

test("Activity shows live transfer data without persisting it in the queue", async t => {
  const server = app.listen(0, "127.0.0.1");
  t.after(() => {
    control.finish?.(new Error("Requested format is not available"));
    server.closeAllConnections();
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  await new Promise(resolve => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  function post(route, body, cookie) {
    return fetch(base + route, { method: "POST",
      headers: { "Content-Type": "application/json", ...(cookie && { Cookie: cookie }) },
      body: JSON.stringify(body) });
  }
  const who = await post("/api/auth/setup", { username: "testuser", password: "my-synthetic-pass" });
  assert.equal(who.status, 200);
  const cookie = who.headers.get("set-cookie").split(";")[0];
  const result = await post("/api/download", {
    query: "Test", title: "Test", artist: "Tester",
    recordingUrl: "https://www.youtube.com/watch?v=AbC123Def45&si=ignore-me",
  }, cookie);
  assert.equal(result.status, 200);
  const { id } = await result.json();
  const record = async () => {
    const res = await fetch(base + "/api/activity", { headers: { Cookie: cookie } });
    return (await res.json()).items.find(r => r.id === id);
  };
  await until(() => Boolean(control.running), "extractor not started");
  assert.equal(control.target, "https://www.youtube.com/watch?v=AbC123Def45");
  assert.equal(control.flags.newline, true);
  let live = await record();
  assert.equal(live.transfer.provider, "youtube");
  assert.equal(live.transfer.phase, "searching");
  const file = path.join(process.env.CONFIG_DIR, "download-queue.json");
  const before = fs.readFileSync(file, "utf8");
  control.running.stdout.write("FREELISTEN-PROGRESS|d|downloading|256|1024|NA|1200.5\n");
  live = await until(async () => {
    const row = await record();
    return row.transfer?.phase === "downloading" && row;
  }, "transfer did not update");
  assert.equal(live.transfer.percent, 25);
  assert.equal(live.transfer.bytesPerSecond, 1200.5);
  assert.equal(live.transfer.pageUrl, control.target);
  assert.equal(fs.readFileSync(file, "utf8"), before);
  control.running.stderr.write("FREELISTEN-PROGRESS|p|started\n");
  live = await until(async () => {
    const row = await record();
    return row.transfer?.phase === "converting" && row;
  }, "conversion did not update");
  assert.equal(live.transfer.bytesPerSecond, null);
  control.finish(new Error("Requested format is not available"));
  const ended = await until(async () => {
    const row = await record();
    return row.status === "failed" && row;
  }, "terminal failure not visible");
  assert.match(ended.error, /Requested format/);
  assert.equal(ended.transfer, undefined);
});
