"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const net = require("node:net");
const { once } = require("node:events");

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function freePort() {
  const listener = net.createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  return port;
}

test("playlist API preserves order and existing files beyond the Activity limit", { timeout: 30000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fl-m3u-api-"));
  const music = path.join(root, "music"), config = path.join(root, "config");
  fs.mkdirSync(path.join(music, "Fixture Artist"), { recursive: true });
  fs.mkdirSync(config);
  const titles = Array.from({ length: 305 }, (_, i) => "Track " + String(i).padStart(3, "0"));
  for (const title of titles) fs.writeFileSync(path.join(music, "Fixture Artist", title + ".mp3"), "fixture");
  fs.writeFileSync(path.join(config, "settings.json"), JSON.stringify({ singleFiling: "single", audioFormat: "mp3", maxConcurrentDownloads: 3 }));
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(__dirname, "..", "server.js")], {
    env: { ...process.env, PORT: String(port), MUSIC_DIR: music, CONFIG_DIR: config, DISABLE_AUTH: "false" },
    stdio: "ignore"
  });
  const closed = once(child, "close");
  t.after(async () => { child.kill(); await closed; fs.rmSync(root, { recursive: true, force: true }); });
  const base = "http://127.0.0.1:" + port;
  let ready = false;
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(base + "/api/health")).ok) { ready = true; break; } } catch {}
    await sleep(100);
  }
  assert.ok(ready, "server starts");
  let cookie;
  const post = (route, body) => fetch(base + route, {
    method: "POST", headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
    body: JSON.stringify(body)
  });
  const ordered = [titles[304], ...titles.slice(0, 304), titles[0]];
  const tracks = ordered.map(title => ({ title, artist: "Fixture Artist", query: title }));
  const batch = { name: "API fixture", id: "fixture123", tracks };
  assert.equal((await post("/api/playlist/download", batch)).status, 403);
  const setup = await post("/api/auth/setup", { username: "tester", password: "fixture-password-123" });
  assert.equal(setup.status, 200);
  cookie = setup.headers.get("set-cookie").split(";")[0];
  assert.equal((await post("/api/playlist/download", { ...batch, id: "../escape" })).status, 400);
  assert.equal((await post("/api/playlist/download", { ...batch, tracks: [tracks[0], {}] })).status, 400);
  const queued = await post("/api/playlist/download", batch);
  assert.equal(queued.status, 200);
  const result = await queued.json();
  assert.equal(result.count, tracks.length);
  const expected = path.join(music, "Playlists", "API fixture [fixture123].m3u");
  for (let i = 0; i < 100 && !fs.existsSync(expected); i++) await sleep(100);
  assert.ok(fs.existsSync(expected), "playlist is exported");
  assert.equal(fs.readFileSync(expected, "utf8"), ["#EXTM3U", ...ordered.map(title => "../Fixture Artist/" + title + ".mp3"), ""].join("\n"));
  assert.equal(fs.readdirSync(path.join(music, "Fixture Artist")).length, titles.length);
  const activity = await (await fetch(base + "/api/activity", { headers: { Cookie: cookie } })).json();
  assert.equal(activity.items.find(item => item.id === result.id)?.status, "completed");
  const target = "/api/library/playlists/" + encodeURIComponent(path.basename(expected)) + "/tracks/";
  const readPlan = async () => {
    const response = await post(target + "trash-preview", {});
    assert.equal(response.status, 200);
    return response.json();
  };
  const initial = await readPlan();
  assert.equal(initial.move.length, 305);
  const shared = path.join(music, "Playlists", "Shared.m3u8");
  fs.writeFileSync(shared, "../Fixture Artist/" + titles[0] + ".mp3\n");
  assert.equal((await post(target + "trash", { token: initial.token, confirm: true })).status, 409);
  const plan = await readPlan();
  assert.equal(plan.move.length, 304);
  assert.deepEqual(plan.skipped.shared, ["Fixture Artist/" + titles[0] + ".mp3"]);
  assert.equal((await post(target + "trash", { token: plan.token })).status, 400);
  const moved = await post(target + "trash", { token: plan.token, confirm: true });
  assert.equal(moved.status, 200);
  const movedBody = await moved.json();
  assert.equal(movedBody.moved.length, 304);
  assert.equal(fs.readdirSync(path.join(music, "Fixture Artist")).length, 1);
  assert.ok(fs.existsSync(expected), "source playlist kept for restore");
  assert.ok(fs.existsSync(shared), "shared playlist untouched");
  const restored = await post("/api/library/trash/" + movedBody.moved[0].id + "/restore", {});
  assert.equal(restored.status, 200);
  assert.ok(fs.existsSync(path.join(music, movedBody.moved[0].path)));
});
