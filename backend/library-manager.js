"use strict";
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const TRASH = ".freelisten-trash";
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const AUDIO = /\.(mp3|flac|opus|m4a)$/i;
const PLAYLIST = /\.m3u8?$/i;
const MAX_PLAYLIST = 2 * 1024 * 1024;
function fail(message, status = 400) {
  throw Object.assign(new Error(message), { status });
}
function stat(file) {
  try { return fs.lstatSync(file); }
  catch (err) { if (err.code === "ENOENT") return null; throw err; }
}
function createLibraryManager(directory) {
  const root = fs.realpathSync(directory);
  function checked(relative, { create = false, missing = false, internal = false } = {}) {
    if (typeof relative !== "string" || relative.includes("\\") || /[\x00-\x1f]/.test(relative)) fail("Invalid path");
    const parts = relative.split("/");
    if (parts.some(p => !p || p === "." || p === "..") || (!internal && parts[0].toLowerCase() === TRASH)) fail("Invalid path");
    let current = root;
    for (let i = 0; i < parts.length; i++) {
      current = path.join(current, parts[i]);
      const s = stat(current);
      if (s && (s.isSymbolicLink() || (i < parts.length - 1 && !s.isDirectory()))) fail("Unsafe path");
      if (!s && i < parts.length - 1 && create) fs.mkdirSync(current, { mode: 0o755 });
      else if (!s && !missing && i < parts.length - 1) fail("File not found", 404);
    }
    return current;
  }
  function file(relative, options) {
    const absolute = checked(relative, options);
    const s = stat(absolute);
    if (!s) fail("File not found", 404);
    if (!s.isFile()) fail("Not a regular file");
    return absolute;
  }
  function trashRoot(create = false) {
    const folder = checked(TRASH, { internal: true, missing: true });
    if (!stat(folder) && create) fs.mkdirSync(folder, { mode: 0o700 });
    const s = stat(folder);
    if (s && !s.isDirectory()) fail("Unsafe trash folder");
    return folder;
  }
  function entry(id) {
    if (typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id)) fail("Invalid trash ID");
    const folder = checked(TRASH + "/" + id, { internal: true });
    if (!stat(folder)?.isDirectory()) fail("Trash entry not found", 404);
    const manifest = file(TRASH + "/" + id + "/entry.json", { internal: true });
    const info = JSON.parse(fs.readFileSync(manifest, "utf8"));
    if (info.id !== id || !["audio", "playlist"].includes(info.kind)) fail("Invalid trash entry");
    checked(info.path, { missing: true });
    if (info.kind === "audio" ? !AUDIO.test(info.path) : !validPlaylistPath(info.path)) fail("Invalid trash entry");
    if (info.lyric && (info.kind !== "audio" || info.lyric !== info.path.replace(AUDIO, ".lrc"))) fail("Invalid trash entry");
    const parts = [{ name: "audio", target: info.path }];
    if (info.lyric) parts.push({ name: "lyrics", target: info.lyric });
    for (const p of parts) {
      p.source = checked(TRASH + "/" + id + "/" + p.name, { internal: true, missing: true });
      const s = stat(p.source);
      if (s && !s.isFile()) fail("Unsafe trash entry");
      p.exists = Boolean(s);
    }
    return { folder, manifest, info, parts };
  }
  function validPlaylistPath(rel) {
    return typeof rel === "string" && /^Playlists\/[^/\\]+$/i.test(rel) && rel.startsWith("Playlists/") && PLAYLIST.test(rel);
  }
  function moveToTrash(rel, kind = "audio", options = {}) {
    if (kind === "audio" ? !AUDIO.test(rel) : !validPlaylistPath(rel)) fail("Not a supported library file");
    const source = file(rel);
    const id = options.id || crypto.randomUUID();
    if (!/^[a-f0-9-]{36}$/.test(id)) fail("Invalid trash ID");
    let lyric = null;
    if (kind === "audio") {
      const candidate = rel.replace(AUDIO, ".lrc");
      const candidatePath = checked(candidate);
      const s = stat(candidatePath);
      if (s?.isSymbolicLink()) fail("Unsafe lyrics path");
      const base = path.basename(source).replace(AUDIO, "");
      const siblings = fs.readdirSync(path.dirname(source));
      const shared = siblings.some(n => n !== path.basename(source) && AUDIO.test(n) && n.replace(AUDIO, "") === base);
      if (s?.isFile() && !shared) lyric = candidate;
    }
    const folder = path.join(trashRoot(true), id);
    fs.mkdirSync(folder, { mode: 0o700 });
    const info = { id, kind, path: rel, lyric, deletedAt: Date.now(), size: fs.statSync(source).size,
      ...(options.mergeId ? { mergeId: options.mergeId } : {}) };
    const manifest = path.join(folder, "entry.json");
    try {
      fs.writeFileSync(manifest, JSON.stringify(info), { flag: "wx", mode: 0o600 });
      fs.renameSync(source, path.join(folder, "audio"));
    } catch (err) {
      if (!stat(path.join(folder, "audio"))) {
        try { fs.unlinkSync(manifest); } catch {}
        try { fs.rmdirSync(folder); } catch {}
      }
      throw err;
    }
    let warning;
    if (lyric) {
      try { fs.renameSync(file(lyric), path.join(folder, "lyrics")); }
      catch (err) { warning = "Audio moved to trash; lyrics left in place: " + err.message; }
    }
    return { ...info, warning };
  }
  function listTrash() {
    const folder = trashRoot();
    if (!stat(folder)) return [];
    return fs.readdirSync(folder, { withFileTypes: true })
      .filter(e => e.isDirectory() && /^[a-f0-9-]{36}$/.test(e.name))
      .map(e => {
        try { const r = entry(e.name); return { ...r.info, expiresAt: r.info.deletedAt + RETENTION_MS, remaining: r.parts.filter(p => p.exists).map(p => p.name) }; }
        catch (err) { return { id: e.name, error: "Unreadable trash entry: " + err.message }; }
      })
      .filter(e => e.error || e.remaining.length)
      .sort((a, b) => (b.deletedAt || 0) - (a.deletedAt || 0));
  }
  function cleanEntry(e) {
    if (!e.parts.some(p => stat(p.source))) {
      fs.unlinkSync(e.manifest);
      fs.rmdirSync(e.folder);
    }
  }
  function prepareRestore(id, mergeId) {
    const e = entry(id);
    if (e.info.mergeId && e.info.mergeId !== mergeId) fail("Restore this file using Undo merge", 409);
    const parts = e.parts.filter(p => p.exists);
    if (!parts.length) fail("No files to restore", 404);
    for (const p of parts) {
      p.dest = checked(p.target, { missing: true });
      const s = stat(p.dest);
      if (s) {
        const original = stat(p.source);
        if (!s.isFile() || s.dev !== original.dev || s.ino !== original.ino) fail("Restore would overwrite an existing file: " + p.target, 409);
      }
    }
    return { e, parts };
  }
  function restore(id, mergeId) {
    const { e, parts } = prepareRestore(id, mergeId);
    const linked = [];
    try {
      for (const p of parts) {
        p.dest = checked(p.target, { missing: true, create: true });
        if (!stat(p.dest)) {
          fs.linkSync(p.source, p.dest);
          linked.push(p);
        }
      }
    } catch (err) {
      for (const p of linked.reverse()) {
        try { fs.unlinkSync(p.dest); } catch {}
      }
      throw err;
    }
    for (const p of parts) fs.unlinkSync(p.source);
    cleanEntry(e);
    return e.info;
  }
  function purge(id, mergeId) {
    const e = entry(id);
    if (e.info.mergeId && e.info.mergeId !== mergeId) fail("Merged files expire together after 30 days", 409);
    for (const p of e.parts) if (p.exists) fs.unlinkSync(p.source);
    cleanEntry(e);
    return e.info;
  }
  function expireTrash(now = Date.now()) {
    const removed = [], errors = [];
    for (const item of listTrash()) {
      if (item.mergeId || item.error || !Number.isFinite(item.deletedAt) || item.deletedAt > now - RETENTION_MS) continue;
      try { purge(item.id); removed.push(item.id); }
      catch (err) { errors.push({ id: item.id, error: err.message }); }
    }
    return { removed, errors };
  }
  function playlistRelative(name) {
    if (typeof name !== "string" || !name.trim() || name !== name.trim() ||
        /[<>:"/\\|?*\x00-\x1f]/.test(name) || name.startsWith(".") ||
        Buffer.byteLength(name) > 240 || !PLAYLIST.test(name)) fail("Invalid playlist filename (.m3u or .m3u8 required)");
    return "Playlists/" + name;
  }
  function listPlaylists() {
    const dir = checked("Playlists", { missing: true });
    const s = stat(dir);
    if (!s) return [];
    if (!s.isDirectory()) fail("Unsafe playlist folder");
    return fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isFile() && PLAYLIST.test(e.name))
      .map(e => ({ name: e.name, size: fs.statSync(path.join(dir, e.name)).size }))
      .sort((a,b) => a.name.localeCompare(b.name));
  }
  function readPlaylist(name) {
    const absolute = file(playlistRelative(name));
    if (fs.statSync(absolute).size > MAX_PLAYLIST) fail("Playlist is too large to edit");
    const content = fs.readFileSync(absolute, "utf8");
    return { name, content, revision: crypto.createHash("sha256").update(content).digest("hex") };
  }
  function savePlaylist(name, content, revision) {
    const previous = readPlaylist(name);
    if (previous.revision !== revision) fail("Playlist changed; reopen before saving", 409);
    if (typeof content !== "string" || Buffer.byteLength(content) > MAX_PLAYLIST || content.includes("\0")) fail("Invalid playlist content");
    const absolute = file(playlistRelative(name));
    const lines = content.replace(/^\uFEFF/, "").split(/\r?\n/);
    for (const line of lines) {
      const value = line.trim();
      if (!value || value.startsWith("#")) continue;
      if (path.isAbsolute(value) || /[\\:\x00-\x1f]/.test(value)) fail("Only local relative audio paths are allowed");
      const resolved = path.resolve(path.dirname(absolute), value);
      const rel = path.relative(root, resolved).split(path.sep).join("/");
      if (!AUDIO.test(rel)) fail("Only local audio paths are allowed");
      checked(rel, { missing: true });
    }
    const temp = path.join(path.dirname(absolute), ".playlist-edit-" + crypto.randomUUID());
    try {
      fs.writeFileSync(temp, content, { flag: "wx", encoding: "utf8", mode: fs.statSync(absolute).mode & 0o777 });
      fs.renameSync(temp, absolute);
    } finally { try { fs.unlinkSync(temp); } catch {} }
    return readPlaylist(name);
  }
  function renamePlaylist(name, newName) {
    const source = file(playlistRelative(name));
    const dest = checked(playlistRelative(newName), { missing: true });
    if (source === dest) return;
    if (stat(dest)) fail("Playlist already exists", 409);
    fs.linkSync(source, dest);
    try { fs.unlinkSync(source); } catch (err) { try { fs.unlinkSync(dest); } catch {} throw err; }
  }
  return { moveToTrash, listTrash, restore, purge, expireTrash, listPlaylists, readPlaylist, savePlaylist, renamePlaylist,
    checkRestore: (id, mergeId) => prepareRestore(id, mergeId).e.info,
    inspectTrash: id => entry(id).info,
    trashPlaylist: name => moveToTrash(playlistRelative(name), "playlist"),
    resolveAudio: rel => { if (!AUDIO.test(rel)) fail("Invalid audio path"); return file(rel); } };
}
module.exports = { createLibraryManager, TRASH, RETENTION_MS };
