"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "free-album-status-"));
process.env.MUSIC_DIR = path.join(tmp, "music");
process.env.CONFIG_DIR = path.join(tmp, "config");
const { app } = require("../server");

let listener, url, cookie;
test.before(async () => {
  listener = app.listen(0, "127.0.0.1");
  await new Promise(resolve => listener.once("listening", resolve));
  url = `http://127.0.0.1:${listener.address().port}`;
  const result = await post("/api/auth/setup", { username: "albumtest", password: "album-test-password" });
  assert.equal(result.status, 200);
  cookie = result.headers.get("set-cookie").split(";")[0];
});
test.after(async () => {
  if (listener) {
    listener.closeAllConnections();
    await new Promise(resolve => listener.close(resolve));
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

function post(route, body) {
  return fetch(url + route, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(cookie && { Cookie: cookie }) },
    body: JSON.stringify(body),
  });
}

function track(number, title, artist = "Track performer") {
  return { query: title, title, artist, album: "Album", albumArtist: "Album Artist", trackNumber: number };
}

test("album availability only counts files at the expected album destination", async () => {
  const album = path.join(process.env.MUSIC_DIR, "Album Artist", "Album");
  const elsewhere = path.join(process.env.MUSIC_DIR, "Track performer", "Album");
  fs.mkdirSync(album, { recursive: true });
  fs.mkdirSync(elsewhere, { recursive: true });
  fs.writeFileSync(path.join(album, "01 - First.flac"), "existing");
  fs.writeFileSync(path.join(elsewhere, "02 - Second.mp3"), "wrong folder");
  fs.symlinkSync(path.join(tmp, "outside.mp3"), path.join(album, "03 - Third.mp3"));
  fs.writeFileSync(path.join(tmp, "outside.mp3"), "outside the library");
  const res = await post("/api/library/album-status", { tracks: [track(1, "First"), track(2, "Second"), track(3, "Third")] });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.deepEqual(data.statuses, ["present", "missing", "missing"]);
  assert.ok(!JSON.stringify(data).includes(tmp));
});

test("album availability rejects malformed rows and unbounded batches", async () => {
  for (const tracks of [null, [], [track(0, "Invalid")], [{ ...track(1, "Test"), album: null }], Array(501).fill(track(1, "Test"))]) {
    const res = await post("/api/library/album-status", { tracks });
    assert.equal(res.status, 400);
  }
});

test("recording lookup validates input before external work", async () => {
  assert.equal((await post("/api/recording/matches", { title: "", artist: "Test" })).status, 400);
  assert.equal((await post("/api/download", { ...track(1, "Test"), recordingUrl: "https://example.com/recording" })).status, 400);
});
