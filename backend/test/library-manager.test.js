"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { createLibraryManager, TRASH, RETENTION_MS } = require("../library-manager");

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fl-library-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const dir of ["Artist", "Playlists"]) fs.mkdirSync(path.join(root, dir));
  fs.writeFileSync(path.join(root, "Artist", "Track.mp3"), "audio");
  fs.writeFileSync(path.join(root, "Artist", "Track.lrc"), "lyrics");
  fs.writeFileSync(path.join(root, "Playlists", "Mix [abc].m3u"), "#EXTM3U\n../Artist/Track.mp3\n");
  return { root, m: createLibraryManager(root), at: rel => path.join(root, rel) };
}

test("trash persists across managers and restores audio with lyrics", t => {
  const { root, m, at } = fixture(t);
  const item = m.moveToTrash("Artist/Track.mp3");
  assert.equal(fs.existsSync(at("Artist/Track.mp3")), false);
  assert.equal(fs.existsSync(at("Artist/Track.lrc")), false);
  assert.equal(fs.readFileSync(at(TRASH + "/" + item.id + "/audio"), "utf8"), "audio");
  const restarted = createLibraryManager(root);
  assert.equal(restarted.listTrash()[0].expiresAt, item.deletedAt + RETENTION_MS);
  restarted.restore(item.id);
  assert.equal(fs.readFileSync(at("Artist/Track.mp3"), "utf8"), "audio");
  assert.equal(fs.readFileSync(at("Artist/Track.lrc"), "utf8"), "lyrics");
  assert.deepEqual(restarted.listTrash(), []);
});

test("expiry removes only entries at least 30 days old", t => {
  const { m, at } = fixture(t);
  const audio = m.moveToTrash("Artist/Track.mp3");
  const playlist = m.trashPlaylist("Mix [abc].m3u");
  const manifest = at(TRASH + "/" + audio.id + "/entry.json");
  const info = JSON.parse(fs.readFileSync(manifest, "utf8"));
  const now = playlist.deletedAt;
  info.deletedAt = now - RETENTION_MS + 1;
  fs.writeFileSync(manifest, JSON.stringify(info));
  assert.deepEqual(m.expireTrash(now).removed, []);
  assert.deepEqual(m.expireTrash(now + 1).removed, [audio.id]);
  assert.equal(fs.existsSync(at(TRASH + "/" + audio.id)), false);
  assert.equal(m.listTrash()[0].id, playlist.id);
  assert.equal(fs.existsSync(at("Artist/Track.mp3")), false);
});

test("restore refuses a replacement and preserves the trashed original", t => {
  const { m, at } = fixture(t);
  const item = m.moveToTrash("Artist/Track.mp3");
  fs.writeFileSync(at("Artist/Track.mp3"), "new recording");
  assert.throws(() => m.restore(item.id), /overwrite/);
  assert.equal(fs.readFileSync(at("Artist/Track.mp3"), "utf8"), "new recording");
  assert.equal(fs.readFileSync(at(TRASH + "/" + item.id + "/audio"), "utf8"), "audio");
  m.purge(item.id);
  assert.equal(fs.readFileSync(at("Artist/Track.mp3"), "utf8"), "new recording");
});

test("shared lyrics remain until the final audio format is trashed", t => {
  const { m, at } = fixture(t);
  fs.writeFileSync(at("Artist/Track.flac"), "flac");
  m.moveToTrash("Artist/Track.mp3");
  assert.equal(fs.existsSync(at("Artist/Track.lrc")), true);
  m.moveToTrash("Artist/Track.flac");
  assert.equal(fs.existsSync(at("Artist/Track.lrc")), false);
});

test("rejects escaping paths and symlinked directories and files", { skip: process.platform === "win32" }, t => {
  const { m, at } = fixture(t);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "fl-outside-"));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.writeFileSync(path.join(outside, "Other.mp3"), "outside");
  fs.symlinkSync(outside, at("Link"), "dir");
  fs.symlinkSync(path.join(outside, "Other.mp3"), at("Artist/Link.mp3"));
  assert.throws(() => m.moveToTrash("../Other.mp3"), /Invalid/);
  assert.throws(() => m.moveToTrash("Link/Other.mp3"), /Unsafe/);
  assert.throws(() => m.moveToTrash("Artist/Link.mp3"), /Unsafe/);
  fs.symlinkSync(outside, at(TRASH), "dir");
  assert.throws(() => m.moveToTrash("Artist/Track.mp3"), /Unsafe/);
  assert.equal(fs.readFileSync(at("Artist/Track.mp3"), "utf8"), "audio");
  assert.equal(fs.readFileSync(path.join(outside, "Other.mp3"), "utf8"), "outside");
});

test("edit, rename and trash playlists without changing audio", t => {
  const { m, at } = fixture(t);
  const old = "Mix [abc].m3u";
  const first = m.readPlaylist(old);
  assert.equal(m.listPlaylists()[0].name, old);
  assert.throws(() => m.savePlaylist(old, "#EXTM3U\n../../escape.mp3\n", first.revision), /Invalid/);
  assert.throws(() => m.savePlaylist(old, "https://example.com/song.mp3\n", first.revision), /relative/);
  const edited = m.savePlaylist(old, "#EXTM3U\n../Artist/Track.mp3\n../Artist/Track.mp3\n", first.revision);
  assert.notEqual(edited.revision, first.revision);
  assert.throws(() => m.savePlaylist(old, "", first.revision), /changed/);
  fs.writeFileSync(at("Playlists/Occupied.m3u"), "#EXTM3U\n");
  assert.throws(() => m.renamePlaylist(old, "Occupied.m3u"), /exists/);
  m.renamePlaylist(old, "New name.m3u");
  assert.equal(fs.existsSync(at("Playlists/" + old)), false);
  const item = m.trashPlaylist("New name.m3u");
  assert.equal(item.kind, "playlist");
  assert.equal(fs.readFileSync(at("Artist/Track.mp3"), "utf8"), "audio");
  m.restore(item.id);
  assert.equal(m.readPlaylist("New name.m3u").content, edited.content);
});

test("frontend scripts parse successfully", () => {
  const html = fs.readFileSync(path.join(__dirname, "../../frontend/index.html"), "utf8");
  const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
  assert.ok(scripts.length);
  for (const match of scripts) new vm.Script(match[1]);
});

test("playlist trash protects shared aliases and ignores unsafe or missing tracks", t => {
  const { root, m, at } = fixture(t);
  const name = "Mix [abc].m3u";
  fs.writeFileSync(at("Artist/Solo.flac"), "solo");
  fs.writeFileSync(at("Artist/Solo.lrc"), "solo lyrics");
  fs.writeFileSync(at("Artist/Unrelated.mp3"), "unrelated");
  fs.symlinkSync("Track.mp3", at("Artist/Alias.mp3"));
  fs.mkdirSync(at("Nested"));
  fs.writeFileSync(at("Nested/Shared.m3u8"), "\uFEFF#EXTM3U\r\n..\\Artist\\Alias.mp3\r\n");
  const original = [
    "#EXTM3U", "../Artist/Track.mp3", "../Artist/Solo.flac", "../Artist/Solo.flac",
    "../Artist/Missing.mp3", "../Artist/Alias.mp3", "../../Outside.mp3", "https://example.test/stream", ""
  ].join("\r\n");
  fs.writeFileSync(at("Playlists/" + name), original);
  const plan = m.playlistTrackPlan(name);
  assert.deepEqual(plan.move, ["Artist/Solo.flac"]);
  assert.deepEqual(plan.skipped.shared, ["Artist/Track.mp3"]);
  assert.deepEqual(plan.skipped.missing, ["Artist/Missing.mp3"]);
  assert.equal(plan.skipped.unsafe.length, 3);
  assert.equal(fs.existsSync(at(TRASH)), false);
  assert.throws(() => m.applyPlaylistTrackTrash(name), /preview required/);
  const result = m.applyPlaylistTrackTrash(name, plan.token);
  assert.equal(result.moved.length, 1);
  assert.equal(fs.readFileSync(at("Playlists/" + name), "utf8"), original);
  assert.equal(fs.existsSync(at("Artist/Solo.lrc")), false);
  assert.equal(fs.existsSync(at("Artist/Unrelated.mp3")), true);
  assert.equal(fs.existsSync(at("Artist/Track.mp3")), true);
  createLibraryManager(root).restore(result.moved[0].id);
  assert.equal(fs.readFileSync(at("Artist/Solo.flac"), "utf8"), "solo");
  assert.equal(fs.readFileSync(at("Artist/Solo.lrc"), "utf8"), "solo lyrics");
});

test("playlist trash rejects stale confirmation and unreadable reference playlists", t => {
  const { m, at } = fixture(t);
  const name = "Mix [abc].m3u";
  const first = m.playlistTrackPlan(name);
  fs.writeFileSync(at("Playlists/Other.m3u8"), "../Artist/Track.mp3\n");
  assert.throws(() => m.applyPlaylistTrackTrash(name, first.token), { status: 409 });
  fs.writeFileSync(at("Playlists/Other.m3u8"), Buffer.from([255, 254, 0]));
  assert.throws(() => m.playlistTrackPlan(name), /non-UTF-8/);
  fs.unlinkSync(at("Playlists/Other.m3u8"));
  fs.symlinkSync(name, at("Playlists/Other.m3u8"));
  assert.throws(() => m.playlistTrackPlan(name), /Cannot safely read playlist/);
  assert.equal(fs.existsSync(at(TRASH)), false);
});

test("playlist trash rolls back prior moves after a later file fails", t => {
  const { m, at } = fixture(t);
  const name = "Mix [abc].m3u";
  fs.writeFileSync(at("Artist/Z.mp3"), "second");
  fs.appendFileSync(at("Playlists/" + name), "../Artist/Z.mp3\n");
  const plan = m.playlistTrackPlan(name);
  assert.throws(() => m.applyPlaylistTrackTrash(name, plan.token, relative => {
    if (relative === "Artist/Z.mp3") throw new Error("fixture I/O failure");
    return m.moveToTrash(relative);
  }), /No tracks left in Trash/);
  assert.equal(fs.readFileSync(at("Artist/Track.mp3"), "utf8"), "audio");
  assert.equal(fs.readFileSync(at("Artist/Track.lrc"), "utf8"), "lyrics");
  assert.deepEqual(m.listTrash(), []);
});
