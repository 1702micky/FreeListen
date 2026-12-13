"use strict";
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const VERSION = 1;
const AUDIO = /\.(mp3|flac|opus|m4a)$/i;
const TRASH = ".freelisten-trash";
const MODES = ["standard", "smart", "disabled"];

// Do not strip punctuation, accents, or version suffixes: live, remix,
// acoustic and remastered recordings must not be collapsed into a song title.
const normalize = v => typeof v === "string" ? v.normalize("NFC").trim().replace(/\s+/g, " ").toLowerCase() : "";
const songKey = t => normalize(t.artist) && normalize(t.title)
  ? JSON.stringify([normalize(t.artist), normalize(t.title)]) : "";
function durationMs(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 1000 && value <= 86400000
    ? Math.round(value) : null;
}
function closeDuration(a, b) {
  a = durationMs(a); b = durationMs(b);
  return !a || !b || Math.abs(a - b) <= Math.min(12000, Math.max(4000, Math.min(a,b) * .03));
}
function sourceIds(value) {
  const result = {};
  if (typeof value?.spotify === "string" && /^[A-Za-z0-9]{22}$/.test(value.spotify)) result.spotify = value.spotify;
  if (typeof value?.musicbrainz === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value.musicbrainz)) result.musicbrainz = value.musicbrainz.toLowerCase();
  return result;
}
function sameId(a,b) {
  const x = sourceIds(a), y = sourceIds(b);
  return Object.keys(x).some(k => x[k] === y[k]);
}
function conflictingId(a,b) {
  const x = sourceIds(a), y = sourceIds(b);
  return Object.keys(x).some(k => y[k] && x[k] !== y[k]);
}
function editionMarkers(album) {
  return (normalize(album).match(/\b(live|remix(?:es|ed)?|acoustic|demo(?:s)?|karaoke|instrumental|remaster(?:ed)?|re-recorded|reprise)\b/g) || []).sort().join("|");
}
function compatible(candidate, target) {
  if (!songKey(target) || songKey(candidate) !== songKey(target)) return false;
  if (conflictingId(candidate.ids, target.ids) || !closeDuration(candidate.durationMs, target.durationMs)) return false;
  const a = normalize(candidate.album), b = normalize(target.album);
  if (target.preserveAlbum && (!a || a !== b)) return false;
  if (!sameId(candidate.ids, target.ids) && editionMarkers(a) !== editionMarkers(b)) return false;
  if (a && b && a !== b && !sameId(candidate.ids, target.ids) &&
      !(durationMs(candidate.durationMs) && durationMs(target.durationMs))) return false;
  return true;
}
function chooseMatch(candidates, target) {
  const compatibleItems = candidates.filter(c => compatible(c,target));
  if (!compatibleItems.length) return null;
  const ids = compatibleItems.filter(c => sameId(c.ids, target.ids));
  if (ids.length) return ids.sort((a,b) => a.path.localeCompare(b.path))[0];
  const album = normalize(target.album);
  const sameAlbum = album ? compatibleItems.filter(c => normalize(c.album) === album) : [];
  const pool = sameAlbum.length ? sameAlbum : compatibleItems;
  // With no shared identifier, ambiguity between different known recordings
  // is a reason to download rather than silently choose the wrong one.
  for (let i=0;i<pool.length;i++) for(let j=i+1;j<pool.length;j++) {
    if (!closeDuration(pool[i].durationMs,pool[j].durationMs) || conflictingId(pool[i].ids,pool[j].ids)) return null;
    const a=normalize(pool[i].album), b=normalize(pool[j].album);
    if (a && b && a!==b && !(durationMs(pool[i].durationMs) && durationMs(pool[j].durationMs))) return null;
  }
  return [...pool].sort((a,b) => Number(Boolean(b.durationMs))-Number(Boolean(a.durationMs)) || a.path.localeCompare(b.path))[0];
}

function createDuplicateIndex({ root, cacheFile, probe, refreshMs = 30000, warn = console.warn }) {
  root = fs.realpathSync(root);
  let entries = new Map(), groups = new Map(), lastScan = -Infinity, revision = 0, pending = null;
  function absolute(relative) {
    if (typeof relative !== "string" || relative.includes("\\") || /[\x00-\x1f]/.test(relative)) return null;
    const parts = relative.split("/");
    if (parts.some(p => !p || p === "." || p === ".." || p.toLowerCase() === TRASH) || !AUDIO.test(relative)) return null;
    let current = root;
    for (const p of parts) {
      current = path.join(current,p);
      let s; try { s = fs.lstatSync(current); } catch { return null; }
      if (s.isSymbolicLink()) return null;
    }
    try { return fs.statSync(current).isFile() ? current : null; } catch { return null; }
  }
  function fingerprint(file) {
    const s = fs.statSync(file);
    return [s.dev,s.ino,s.size,s.mtimeMs,s.ctimeMs].join(":");
  }
  function rebuild() {
    groups = new Map();
    for (const item of entries.values()) {
      const key = songKey(item);
      if (!key) continue;
      if (!groups.has(key)) groups.set(key,[]);
      groups.get(key).push(item);
    }
  }
  function persist() {
    let temp;
    try {
      fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
      temp = cacheFile + "." + crypto.randomUUID() + ".tmp";
      fs.writeFileSync(temp, JSON.stringify({ version: VERSION, entries: [...entries.values()] }), { flag: "wx", mode: 0o600 });
      fs.renameSync(temp,cacheFile);
    } catch (err) { warn("Duplicate index cache unavailable:",err.message); }
    finally { if(temp) try { fs.unlinkSync(temp); } catch {} }
  }
  try {
    const saved=JSON.parse(fs.readFileSync(cacheFile,"utf8"));
    if(saved.version===VERSION && Array.isArray(saved.entries)) {
      for(const item of saved.entries) if(item && typeof item.path==="string" && typeof item.fingerprint==="string") entries.set(item.path,item);
      rebuild();
    }
  } catch {}
  function walk(dir, relative="", result=[]) {
    let children;
    try { children=fs.readdirSync(dir,{withFileTypes:true}); } catch (err) { warn("Duplicate index scan:",err.message); return result; }
    for(const child of children) {
      if(child.name.toLowerCase()===TRASH) continue;
      const rel=relative ? relative+"/"+child.name : child.name;
      if(child.isDirectory()) walk(path.join(dir,child.name),rel,result);
      else if(child.isFile() && AUDIO.test(child.name)) result.push(rel);
    }
    return result;
  }
  async function scan() {
    const startRevision=revision;
    const files=walk(root), next=new Map();
    let cursor=0;
    async function worker() {
      while(cursor<files.length) {
        const rel=files[cursor++], full=absolute(rel);
        if(!full) continue;
        try {
          const stamp=fingerprint(full), old=entries.get(rel);
          if(old?.fingerprint===stamp && old.probed === true) { next.set(rel,old); continue; }
          const tags=await probe(full);
          if(!tags || !absolute(rel) || fingerprint(full)!==stamp) continue;
          next.set(rel,{ path:rel, fingerprint:stamp, probed:true,
            title:tags.title||null, artist:tags.artist||null, album:tags.album||null,
            durationMs:durationMs(tags.durationMs), ids:sourceIds({ ...tags.ids, ...(old?.fingerprint===stamp ? old.ids : {}) }) });
        } catch (err) { warn("Duplicate index probe failed:",rel,err.message); }
      }
    }
    await Promise.all(Array.from({length:Math.min(4,files.length)},worker));
    // A concurrent save/trash/restore must not be lost by a scan.
    if(revision!==startRevision) return false;
    entries=next; rebuild(); lastScan=Date.now(); persist(); return true;
  }
  async function refresh(force=false) {
    if(pending) return pending;
    if(!force && Date.now()-lastScan<refreshMs) return;
    pending=(async()=>{ if(!await scan()) await scan(); })().finally(()=>{pending=null;});
    return pending;
  }
  function valid(item) {
    const full=absolute(item.path);
    try { return full && fingerprint(full)===item.fingerprint; } catch { return false; }
  }
  function lookup(target) {
    return chooseMatch((groups.get(songKey(target))||[]).filter(valid),target);
  }
  async function find(target) { await refresh(); return lookup(target); }
  function get(relative) { const item = entries.get(relative); return item && valid(item) ? item : null; }
  function remember(relative,tags) {
    const full=absolute(relative);
    if(!full) return;
    try {
      entries.set(relative,{ path:relative,fingerprint:fingerprint(full),probed: Boolean(durationMs(tags.durationMs)),
        title:tags.title||null,artist:tags.artist||null,album:tags.album||null,
        durationMs:durationMs(tags.durationMs),ids:sourceIds(tags.ids) });
      revision++; rebuild(); persist();
    } catch(err) { warn("Duplicate index update failed:",err.message); }
  }
  function invalidate(relative) {
    if(relative) entries.delete(relative);
    revision++; lastScan=-Infinity; rebuild(); persist();
  }
  async function duplicates() {
    await refresh(true);
    return [...groups.values()].map(g=>g.filter(valid)).filter(g=>g.length>1)
      .map(g=>({ title:g[0].title,artist:g[0].artist,items:g.map(({path,title,artist,album,durationMs})=>({path,title,artist,album,durationMs})) }));
  }
  return { refresh, find, lookup, get, remember, invalidate, duplicates };
}
module.exports={ createDuplicateIndex, chooseMatch, compatible, songKey, sourceIds, durationMs, closeDuration, MODES };
