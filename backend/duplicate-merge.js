"use strict";
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { TextDecoder } = require("node:util");
const { TRASH, RETENTION_MS } = require("./library-manager");

const MAX_PLAYLIST = 2 * 1024 * 1024;
const MAX_BACKUP = 32 * 1024 * 1024;
const hash = data => crypto.createHash("sha256").update(data).digest("hex");
function fail(message, status=409) { throw Object.assign(new Error(message), { status }); }
function stat(file) {
  try { return fs.lstatSync(file); }
  catch(err) { if(err.code==="ENOENT") return null; throw err; }
}
function createMergeManager(directory, library, { now=Date.now }={}) {
  const root=fs.realpathSync(directory);
  const journalRel=TRASH+"/merges";
  function checked(relative, {missing=false, internal=false}={}) {
    if(typeof relative!=="string" || /[\\\x00-\x1f]/.test(relative)) fail("Invalid path",400);
    const parts=relative.split("/");
    if(parts.some(p=>!p||p==="."||p==="..") || (!internal && parts.some(p=>p.toLowerCase()===TRASH))) fail("Invalid path",400);
    let full=root;
    for(let i=0;i<parts.length;i++){
      full=path.join(full,parts[i]);
      const s=stat(full);
      if(!s && !missing) fail("Missing file: "+relative,404);
      if(s && (s.isSymbolicLink() || (i<parts.length-1 && !s.isDirectory()))) fail("Unsafe path: "+relative);
    }
    return full;
  }
  function journalDirectory(create=false) {
    for(const relative of [TRASH,journalRel]){
      const full=checked(relative,{missing:true,internal:true});
      if(!stat(full) && create) fs.mkdirSync(full,{mode:0o700});
      if(stat(full) && !stat(full).isDirectory()) fail("Invalid merge journal directory");
    }
    return checked(journalRel,{missing:true,internal:true});
  }
  function journalPath(id) {
    if(typeof id!=="string" || !/^[a-f0-9-]{36}$/.test(id)) fail("Invalid merge ID",400);
    return checked(journalRel+"/"+id+".json",{missing:true,internal:true});
  }
  function atomicWrite(file,data,mode=0o600) {
    const temp=path.join(path.dirname(file),".merge-"+crypto.randomUUID()+".tmp");
    try {
      const fd=fs.openSync(temp,"wx",mode);
      try { fs.writeFileSync(fd,data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      fs.renameSync(temp,file);
    } finally { try {fs.unlinkSync(temp);} catch{} }
  }
  function writeJournal(j) {
    journalDirectory(true);
    atomicWrite(journalPath(j.id),JSON.stringify(j));
  }
  function readJournal(id) {
    const p=journalPath(id);
    if(!stat(p)?.isFile()) fail("Merge not found",404);
    const j=JSON.parse(fs.readFileSync(p,"utf8"));
    if(j.id!==id || !Array.isArray(j.removed) || !Array.isArray(j.playlists) ||
      !["pending","merged","undoing","expiring"].includes(j.state)) fail("Invalid merge journal");
    return j;
  }
  function summaries() {
    const dir=journalDirectory();
    if(!stat(dir)) return [];
    return fs.readdirSync(dir,{withFileTypes:true}).filter(e=>e.isFile() && /^[a-f0-9-]{36}\.json$/.test(e.name)).map(e=>{
      const id=e.name.slice(0,-5);
      try {
        const j=readJournal(id);
        return {id,keep:j.keep,removed:j.removed.map(r=>r.path),playlistCount:j.playlists.length,
          references:j.references,state:j.state,createdAt:j.createdAt,expiresAt:j.expiresAt};
      } catch(err){return {id,error:err.message};}
    }).sort((a,b)=>(b.createdAt||0)-(a.createdAt||0));
  }
  function audioStamp(relative) {
    const p=library.resolveAudio(relative);
    const s=fs.statSync(p);
    return [s.dev,s.ino,s.size,s.mtimeMs].join(":");
  }
  function playlistFiles(dir=root, result=[]) {
    for(const e of fs.readdirSync(dir,{withFileTypes:true})){
      if(e.name.toLowerCase()===TRASH) continue;
      const full=path.join(dir,e.name);
      if(e.isSymbolicLink()){
        if(/\.m3u8?$/i.test(e.name)) fail("Symlinked playlist cannot be updated safely: "+e.name);
        continue;
      }
      if(e.isDirectory()) playlistFiles(full,result);
      else if(e.isFile() && /\.m3u8?$/i.test(e.name)) result.push(path.relative(root,full).split(path.sep).join("/"));
    }
    return result.sort();
  }
  function readPlaylist(relative) {
    if(!/\.m3u8?$/i.test(relative)) fail("Invalid playlist path",400);
    const full=checked(relative);
    const s=stat(full);
    if(!s?.isFile() || s.size>MAX_PLAYLIST) fail("Playlist is not a regular file or is too large: "+relative);
    const bytes=fs.readFileSync(full);
    let text;
    try { text=new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(bytes); }
    catch {fail("Playlist is not UTF-8: "+relative);}
    if(text.includes("\0")) fail("Invalid playlist: "+relative);
    return { full,bytes,text,mode:s.mode&0o777 };
  }
  function rewritePlaylist(relative, text, keep, removed) {
    const dir=path.dirname(path.join(root,relative)), keepFull=path.join(root,keep);
    let count=0;
    // Keep original BOM, line endings, comments, order and repeated entries.
    const output=text.split(/(\r\n|\n|\r)/).map((line,i)=>{
      if(i%2) return line;
      const bom=i===0&&line.startsWith("\uFEFF")?"\uFEFF":"";
      const body=bom?line.slice(1):line;
      const value=body.trim();
      if(!value||value.startsWith("#")||/^[a-z][a-z0-9+.-]*:/i.test(value)||value.startsWith("//")) return line;
      const full=path.resolve(dir,value.replace(/\\/g,"/"));
      if(!removed.has(full)) return line;
      let target=path.isAbsolute(value)?keepFull:path.relative(dir,keepFull).split(path.sep).join("/");
      if(target.startsWith("#")) target="./"+target;
      count++;
      return bom+body.slice(0,body.indexOf(value))+target+body.slice(body.indexOf(value)+value.length);
    }).join("");
    return {output,count};
  }
  function plan(keep, remove) {
    if(typeof keep!=="string" || !Array.isArray(remove) || !remove.length || remove.length>100 ||
      remove.some(p=>typeof p!=="string"||p===keep) || new Set(remove).size!==remove.length) fail("Select a keeper and distinct copies",400);
    const stamps=[keep,...remove].map(p=>({path:p,stamp:audioStamp(p)}));
    const removed=new Set(remove.map(p=>path.join(root,p)));
    const playlists=[];
    let backupBytes=0, references=0;
    for(const rel of playlistFiles()){
      const p=readPlaylist(rel), change=rewritePlaylist(rel,p.text,keep,removed);
      if(!change.count) continue;
      const after=Buffer.from(change.output,"utf8");
      if(after.length>MAX_PLAYLIST) fail("Updated playlist would exceed size limit: "+rel);
      backupBytes+=p.bytes.length+after.length;
      if(backupBytes>MAX_BACKUP) fail("Merge backup would exceed size limit");
      references+=change.count;
      playlists.push({path:rel,before:p.bytes.toString("base64"),after:after.toString("base64"),mode:p.mode,count:change.count});
    }
    const token=hash(JSON.stringify({keep,remove,stamps,playlists}));
    return {keep,remove,stamps,playlists,references,token};
  }
  function preview(keep,remove) {
    const p=plan(keep,remove);
    return {keep:p.keep,remove:p.remove,token:p.token,references:p.references,
      playlists:p.playlists.map(({path,count})=>({path,count}))};
  }
  function comparePlaylist(p) {
    const current=readPlaylist(p.path).bytes.toString("base64");
    if(current===p.before) return "before";
    if(current===p.after) return "after";
    fail("Playlist changed since merge; no overwrite: "+p.path);
  }
  function replacePlaylist(p,from,to) {
    const actual=comparePlaylist(p);
    if(actual===to) return;
    if(actual!==from) fail("Playlist changed: "+p.path);
    const current=readPlaylist(p.path);
    atomicWrite(current.full,Buffer.from(p[to],"base64"),current.mode);
  }
  function undo(id,{rollback=false}={}) {
    const j=readJournal(id);
    if(j.state==="expiring") fail("Merge is expiring; undo is no longer available");
    if(j.state==="merged" && now()>=j.expiresAt && !rollback) fail("Merge undo period has expired");
    // All checks before any write. A subsequent playlist edit must never be lost.
    for(const p of j.playlists) comparePlaylist(p);
    for(const r of j.removed){
      const inTrash=library.listTrash().find(item=>item.id===r.id && item.mergeId===id && !item.error);
      if(inTrash) {
        library.checkRestore(r.id,id);
        continue;
      }
      if(audioStamp(r.path)!==r.stamp) fail("Original file is missing or changed: "+r.path);
    }
    j.state="undoing";writeJournal(j);
    // Restore audio first: at every intermediate point the keeper still exists.
    for(const r of j.removed){
      const inTrash=library.listTrash().find(item=>item.id===r.id && item.mergeId===id && !item.error);
      if(inTrash) library.restore(r.id,id);
    }
    for(const p of j.playlists) replacePlaylist(p,"after","before");
    fs.unlinkSync(journalPath(id));
    return {id,restored:j.removed.map(r=>r.path),playlistCount:j.playlists.length};
  }
  function merge(keep,remove,token) {
    const p=plan(keep,remove);
    if(typeof token!=="string"||token!==p.token) fail("Library or playlists changed. Preview the merge again.");
    // Refuse to chain merges while a previous interrupted transaction needs recovery.
    if(summaries().some(j=>j.error||j.state==="pending"||j.state==="undoing")) fail("Recover the interrupted merge in Trash first");
    const id=crypto.randomUUID(), createdAt=now();
    const j={id,keep,state:"pending",createdAt,expiresAt:createdAt+RETENTION_MS,
      removed:p.stamps.slice(1).map(r=>({...r,id:crypto.randomUUID()})),
      playlists:p.playlists,references:p.references};
    writeJournal(j);
    try {
      // Update references first. A crash here leaves all audio files in place.
      for(const playlist of j.playlists) replacePlaylist(playlist,"before","after");
      for(const r of j.removed){
        if(audioStamp(r.path)!==r.stamp) fail("Audio changed during merge: "+r.path);
        const item=library.moveToTrash(r.path,"audio",{id:r.id,mergeId:id});
        if(item.warning) fail(item.warning);
      }
      j.state="merged";writeJournal(j);
      return {id,keep,removed:remove,playlistCount:p.playlists.length,references:p.references,expiresAt:j.expiresAt};
    } catch(err){
      try {undo(id,{rollback:true});}
      catch(rollbackError){fail("Merge interrupted; use Undo merge in Trash ("+id+"). "+err.message+"; "+rollbackError.message);}
      fail("Merge cancelled and rolled back: "+err.message);
    }
  }
  function expire() {
    const removed=[], errors=[];
    for(const summary of summaries()){
      if(summary.error || !["merged","expiring"].includes(summary.state) || now()<summary.expiresAt) continue;
      try{
        const j=readJournal(summary.id);
        j.state="expiring";writeJournal(j);
        for(const r of j.removed){
          const item=library.listTrash().find(x=>x.id===r.id);
          if(item?.error) fail(item.error);
          if(item && item.mergeId!==j.id) fail("Trash group mismatch");
          if(item) library.purge(r.id,j.id);
        }
        fs.unlinkSync(journalPath(j.id));removed.push(j.id);
      }catch(err){errors.push({id:summary.id,error:err.message});}
    }
    return {removed,errors};
  }
  return {preview,merge,undo,summaries,expire};
}
module.exports={createMergeManager};
