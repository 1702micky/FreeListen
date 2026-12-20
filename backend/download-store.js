"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const MAX_RETRY_JOB_BYTES = 8192;
const MAX_RETRY_ENTRIES = 300;
const STATES = new Set(["queued", "downloading", "completed", "failed", "skipped"]);
const isActive = record => record.status === "queued" || record.status === "downloading";
const list = rows => Array.isArray(rows) ? rows : [];
const validId = id => Number.isSafeInteger(id) && id > 0;
const badState = () => { throw new Error("Invalid FreeListen download queue snapshot"); };

function validate(state) {
  if (!state || ![1, 2].includes(state.version) || !validId(state.nextId) ||
      !["visible", "records", "jobs", "exports"].every(key => Array.isArray(state[key]))) badState();
  const records = new Map();
  for (const record of state.records) {
    if (!record || !validId(record.id) || record.id >= state.nextId || records.has(record.id) ||
        !STATES.has(record.status) || typeof record.title !== "string") badState();
    records.set(record.id, record);
  }
  if (new Set(state.visible).size !== state.visible.length || state.visible.some(id => !records.has(id))) badState();
  const visible = new Set(state.visible);
  if (state.retries !== undefined) {
    if (!Array.isArray(state.retries) || state.retries.length > MAX_RETRY_ENTRIES) badState();
    const seen = new Set();
    for (const entry of state.retries) {
      if (!entry || seen.has(entry.id) || !visible.has(entry.id) || records.get(entry.id)?.status !== "failed" ||
          !entry.job || typeof entry.job !== "object" || Array.isArray(entry.job) ||
          Buffer.byteLength(JSON.stringify(entry.job)) > MAX_RETRY_JOB_BYTES) badState();
      seen.add(entry.id);
    }
  }
  for (const record of records.values()) {
    if (record.retryId !== undefined && (!validId(record.retryId) || record.retryId === record.id || record.retryId >= state.nextId)) badState();
  }
  const live = new Set();
  for (const entry of state.jobs) {
    const record = entry && records.get(entry.id);
    if (!record || !isActive(record) || live.has(record.id) || typeof entry.key !== "string" ||
        typeof entry.job?.query !== "string" || typeof entry.job?.tags?.title !== "string" ||
        typeof entry.job?.tags?.artist !== "string" || !entry.job?.identity) badState();
    live.add(record.id);
  }
  const exportIds = new Set();
  const exportRows = new Set();
  for (const entry of state.exports) {
    const record = entry && records.get(entry.recordId);
    if (!record || !isActive(record) || live.has(record.id) || !/^[A-Za-z0-9]{1,64}$/.test(entry.id) ||
        exportIds.has(entry.id) || !["waiting", "writing"].includes(entry.phase) ||
        typeof entry.name !== "string" || !Array.isArray(entry.trackIds) || !entry.trackIds.length ||
        entry.trackIds.length > 2000 || entry.trackIds.some(id => !records.has(id)) ||
        (entry.exportM3U !== undefined && typeof entry.exportM3U !== "boolean")) badState();
    exportRows.add(record.id);
    exportIds.add(entry.id);
    live.add(record.id);
  }
  if (state.playlistPreparations !== undefined) {
    if (!Array.isArray(state.playlistPreparations) || state.playlistPreparations.length > 12) badState();
    for (const entry of state.playlistPreparations) {
      const record = entry && records.get(entry.recordId);
      if (!record || !isActive(record) || live.has(record.id) || !/^[A-Za-z0-9]{22}$/.test(entry.id) ||
          exportIds.has(entry.id)) badState();
      exportRows.add(record.id);
      exportIds.add(entry.id);
      live.add(record.id);
    }
  }
  if (state.exports.some(e => e.trackIds.some(id => exportRows.has(id)))) badState();
  if ([...records.values()].some(record => isActive(record) && !live.has(record.id))) badState();
  return state;
}

function readQueue(file) {
  let payload;
  try { payload = fs.readFileSync(file, "utf8"); }
  catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
  return validate(JSON.parse(payload));
}

function writeQueue(file, state) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const temp = path.join(dir, `.${path.basename(file)}-${crypto.randomUUID()}.tmp`);
  let fd;
  try {
    fd = fs.openSync(temp, "wx", 0o600);
    fs.writeFileSync(fd, JSON.stringify(state));
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(temp, file);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    try { fs.unlinkSync(temp); } catch (err) { if (err.code !== "ENOENT") throw err; }
  }
  // Core durability is the synced file plus atomic rename. Some mounts don't
  // support fsync for directories; never signal a rolled-back write after a
  // rename already succeeded.
  try {
    const dirFd = fs.openSync(dir, "r");
    try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
  } catch (err) {
    if (!["EINVAL", "ENOTSUP", "EBADF", "EISDIR"].includes(err.code)) {
      console.warn("Could not sync FreeListen queue directory:", err.code || err.message);
    }
  }
}

function retained(records, limit) {
  const all = list(records);
  const recent = all.filter(record => !isActive(record))
    .sort((a, b) => (b.finishedAt || 0) - (a.finishedAt || 0) || b.id - a.id);
  if (recent.length <= limit) return { items: all, truncated: false };
  const keep = new Set(recent.slice(0, limit).map(record => record.id));
  return { items: all.filter(record => isActive(record) || keep.has(record.id)), truncated: true };
}

module.exports = { readQueue, writeQueue, isActive, retained, MAX_RETRY_JOB_BYTES };
