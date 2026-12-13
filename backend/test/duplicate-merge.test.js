"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const os=require("node:os");
const {createLibraryManager,TRASH,RETENTION_MS}=require("../library-manager");
const {createMergeManager}=require("../duplicate-merge");
function fixture(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"fl-merge-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const keep="Artist/Album/01 - Café.flac", remove="Artist/Café.mp3", third="Another/Café.m4a";
  const at=p=>path.join(root,p);
  function put(p,body){fs.mkdirSync(path.dirname(at(p)),{recursive:true});fs.writeFileSync(at(p),body);}
  put(keep,"flac");put(remove,"mp3");put(third,"m4a");put("Artist/Café.lrc","lyrics");
  const original="\uFEFF#EXTM3U\r\n#EXTINF:200,Café\r\n../"+remove+"\r\n../"+remove+"\r\n../"+keep+"\r\n../"+third+"\r\nhttps://example.com/audio.mp3\r\n";
  put("Playlists/Mix [id].m3u",original);
  put("Other/Nested/List.m3u8","../../"+remove+"\n"+at(remove)+"\n");
  put("Playlists/Unrelated.m3u","#EXTM3U\n../"+third+"\n");
  const library=createLibraryManager(root);
  let clock=Date.now();
  const manager=createMergeManager(root,library,{now:()=>clock});
  return {root,at,put,keep,remove,third,original,library,manager,setTime:v=>clock=v};
}
test("merge rewrites nested, repeated and absolute M3U references, preserves BOM and unrelated files, undo restores bytes and lyrics",t=>{
  const f=fixture(t);
  const p=f.manager.preview(f.keep,[f.remove]);
  assert.equal(p.references,4);assert.equal(p.playlists.length,2);
  assert.equal(fs.readFileSync(f.at("Playlists/Mix [id].m3u"),"utf8"),f.original);
  const merged=f.manager.merge(f.keep,[f.remove],p.token);
  assert.equal(fs.existsSync(f.at(f.remove)),false);
  assert.equal(fs.existsSync(f.at("Artist/Café.lrc")),false);
  assert.equal(fs.readFileSync(f.at(f.keep),"utf8"),"flac");
  assert.equal(fs.readFileSync(f.at("Playlists/Mix [id].m3u"),"utf8"),f.original.split("../"+f.remove).join("../"+f.keep));
  assert.equal(fs.readFileSync(f.at("Other/Nested/List.m3u8"),"utf8"),"../../"+f.keep+"\n"+f.at(f.keep)+"\n");
  assert.equal(fs.readFileSync(f.at("Playlists/Unrelated.m3u"),"utf8"),"#EXTM3U\n../"+f.third+"\n");
  const trash=f.library.listTrash()[0];
  assert.equal(trash.mergeId,merged.id);
  assert.throws(()=>f.library.restore(trash.id),/Undo merge/);
  assert.throws(()=>f.library.purge(trash.id),/expire together/);
  assert.equal(f.library.expireTrash(Date.now()+RETENTION_MS+1).removed.length,0);
  const restarted=createMergeManager(f.root,createLibraryManager(f.root));
  assert.equal(restarted.summaries()[0].id,merged.id);
  restarted.undo(merged.id);
  assert.equal(fs.readFileSync(f.at(f.remove),"utf8"),"mp3");
  assert.equal(fs.readFileSync(f.at("Artist/Café.lrc"),"utf8"),"lyrics");
  assert.equal(fs.readFileSync(f.at("Playlists/Mix [id].m3u"),"utf8"),f.original);
  assert.equal(fs.readFileSync(f.at("Other/Nested/List.m3u8"),"utf8"),"../../"+f.remove+"\n"+f.at(f.remove)+"\n");
  assert.deepEqual(restarted.summaries(),[]);assert.deepEqual(f.library.listTrash(),[]);
});
test("stale preview rejects new playlist references and changed file contents",t=>{
  const f=fixture(t);const p=f.manager.preview(f.keep,[f.remove]);
  f.put("New.m3u",f.remove+"\n");
  assert.throws(()=>f.manager.merge(f.keep,[f.remove],p.token),/Preview/);
  assert.ok(fs.existsSync(f.at(f.remove)));assert.deepEqual(f.manager.summaries(),[]);
  const p2=f.manager.preview(f.keep,[f.remove]);f.put(f.remove,"changed audio");
  assert.throws(()=>f.manager.merge(f.keep,[f.remove],p2.token),/Preview/);
  assert.equal(fs.readFileSync(f.at(f.remove),"utf8"),"changed audio");
});
test("undo rejects intervening playlist edits and destination collisions before modifying anything",t=>{
  const f=fixture(t);
  const p=f.manager.preview(f.keep,[f.remove,f.third]);const m=f.manager.merge(f.keep,[f.remove,f.third],p.token);
  const playlist="Playlists/Mix [id].m3u";const merged=fs.readFileSync(f.at(playlist),"utf8");
  f.put(playlist,merged+"# external edit\n");
  assert.throws(()=>f.manager.undo(m.id),/Playlist changed/);
  assert.equal(fs.existsSync(f.at(f.remove)),false);assert.equal(fs.existsSync(f.at(f.third)),false);
  f.put(playlist,merged);f.put(f.third,"new replacement");
  assert.throws(()=>f.manager.undo(m.id),/overwrite/);
  assert.equal(fs.existsSync(f.at(f.remove)),false);
  assert.equal(fs.readFileSync(f.at(f.third),"utf8"),"new replacement");
  fs.unlinkSync(f.at(f.third));f.manager.undo(m.id);
  assert.equal(fs.readFileSync(f.at(f.third),"utf8"),"m4a");
});
test("failure during a later trash move rolls back earlier moves and all M3U edits",t=>{
  const f=fixture(t);
  const wrapped={...f.library,moveToTrash:(rel,...args)=>{
    if(rel===f.third)throw Error("simulated disk failure");
    return f.library.moveToTrash(rel,...args);
  }};
  const manager=createMergeManager(f.root,wrapped);
  const p=manager.preview(f.keep,[f.remove,f.third]);
  assert.throws(()=>manager.merge(f.keep,[f.remove,f.third],p.token),/rolled back/);
  assert.equal(fs.readFileSync(f.at(f.remove),"utf8"),"mp3");
  assert.equal(fs.readFileSync(f.at(f.third),"utf8"),"m4a");
  assert.equal(fs.readFileSync(f.at("Playlists/Mix [id].m3u"),"utf8"),f.original);
  assert.deepEqual(manager.summaries(),[]);assert.deepEqual(f.library.listTrash(),[]);
});
test("30-day expiry removes grouped copies and journal but keeps rewritten playlists and keeper",t=>{
  const f=fixture(t);const p=f.manager.preview(f.keep,[f.remove]);
  const m=f.manager.merge(f.keep,[f.remove],p.token);
  f.setTime(m.expiresAt-1);assert.deepEqual(f.manager.expire().removed,[]);
  f.setTime(m.expiresAt);assert.throws(()=>f.manager.undo(m.id),/expired/);
  assert.deepEqual(f.manager.expire().removed,[m.id]);
  assert.deepEqual(f.library.listTrash(),[]);assert.deepEqual(f.manager.summaries(),[]);
  assert.equal(fs.existsSync(f.at(f.remove)),false);
  assert.equal(fs.readFileSync(f.at(f.keep),"utf8"),"flac");
  assert.ok(!fs.readFileSync(f.at("Playlists/Mix [id].m3u"),"utf8").includes("../"+f.remove));
});
test("non-UTF8 or symlinked playlists abort safely before changes",t=>{
  const f=fixture(t);f.put("Playlists/Invalid.m3u",Buffer.from([0xff,0xfe]));
  assert.throws(()=>f.manager.preview(f.keep,[f.remove]),/not UTF-8/);
  fs.unlinkSync(f.at("Playlists/Invalid.m3u"));
  if(process.platform!=="win32"){
    fs.symlinkSync(f.at("Playlists/Unrelated.m3u"),f.at("Playlists/Link.m3u"));
    assert.throws(()=>f.manager.preview(f.keep,[f.remove]),/Symlinked/);
  }
  assert.ok(fs.existsSync(f.at(f.remove)));assert.deepEqual(f.manager.summaries(),[]);
});
test("an interrupted merge can be undone from persisted journal after restart",t=>{
  const f=fixture(t);
  const wrapped={...f.library,moveToTrash:(rel,...args)=>{
    if(rel===f.third)throw Error("simulated failure");
    return f.library.moveToTrash(rel,...args);
  },checkRestore:()=>{throw Error("temporarily unavailable");}};
  const manager=createMergeManager(f.root,wrapped);
  const p=manager.preview(f.keep,[f.remove,f.third]);
  assert.throws(()=>manager.merge(f.keep,[f.remove,f.third],p.token),/Merge interrupted/);
  const j=manager.summaries()[0];assert.equal(j.state,"pending");
  assert.equal(fs.existsSync(f.at(f.remove)),false);
  const restarted=createMergeManager(f.root,f.library);
  restarted.undo(j.id);
  assert.equal(fs.readFileSync(f.at(f.remove),"utf8"),"mp3");
  assert.equal(fs.readFileSync(f.at("Playlists/Mix [id].m3u"),"utf8"),f.original);
  assert.deepEqual(restarted.summaries(),[]);
});
