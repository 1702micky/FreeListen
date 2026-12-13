"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const net = require("node:net");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { createDuplicateIndex, chooseMatch, compatible } = require("../duplicate-index");

function fixture(t) {
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),"fl-dupe-"));
  t.after(()=>fs.rmSync(temp,{recursive:true,force:true}));
  const root=path.join(temp,"music"), config=path.join(temp,"config");
  fs.mkdirSync(root); fs.mkdirSync(config);
  const cacheFile=path.join(config,"duplicate-index.json");
  function add(relative, text="audio") {
    const file=path.join(root,relative);
    fs.mkdirSync(path.dirname(file),{recursive:true}); fs.writeFileSync(file,text);
    return file;
  }
  return {root,config,cacheFile,add};
}
const song={title:"Café",artist:"The Artist",durationMs:200000};
const recording={...song, album:"Original",path:"The Artist/Original/01 - Café.mp3"};
test("matches tags across folders and persists the index across restart", async t=>{
  const f=fixture(t); f.add(recording.path); let probes=0;
  const opts={...f,probe:async()=>{probes++;return recording;}};
  let index=createDuplicateIndex(opts);
  const first=await index.find({...song,title:"CAFE\u0301",artist:"the artist"});
  assert.equal(first.path,recording.path); assert.equal(probes,1);
  index=createDuplicateIndex(opts);
  assert.equal((await index.find(song)).path,recording.path); assert.equal(probes,1);
  assert.ok(fs.existsSync(f.cacheFile));
});
test("rejects known different versions, durations, source IDs and wrong full albums",()=>{
  assert.equal(compatible(recording,{...song,title:"Café (Live)"}),false);
  assert.equal(compatible({...recording,album:"Live in Rome"},song),false);
  assert.equal(compatible(recording,{...song,durationMs:260000}),false);
  assert.equal(compatible(recording,{...song,album:"Another album",preserveAlbum:true}),false);
  const a="1111111111111111111111", b="2222222222222222222222";
  assert.equal(compatible({...recording,ids:{spotify:a}},{...song,ids:{spotify:b}}),false);
  assert.equal(compatible(recording,{...song,album:"Compilation"}),true);
  assert.equal(chooseMatch([recording,{...recording,path:"second.mp3",durationMs:260000}],{title:song.title,artist:song.artist}),null);
});
test("stale, moved and changed files are not reused; trash and symlinks are excluded",async t=>{
  const f=fixture(t); const file=f.add(recording.path);
  f.add(".freelisten-trash/hidden.mp3");
  if(process.platform!=="win32")fs.symlinkSync(file,path.join(f.root,"linked.mp3"));
  const seen=[];
  const index=createDuplicateIndex({...f,probe:async p=>{seen.push(p);return recording;}});
  assert.equal((await index.find(song)).path,recording.path);
  assert.deepEqual(seen,[file]);
  fs.renameSync(file,path.join(f.root,".freelisten-trash","moved"));
  assert.equal(await index.find(song),null);
  f.add(recording.path,"new file contents");
  assert.equal(await index.find(song),null,"stale metadata not trusted until rescan");
  await index.refresh(true);
  assert.equal((await index.find(song)).path,recording.path);
  index.invalidate(recording.path);
  assert.equal(index.lookup(song),null);
});
test("new saves are indexed immediately; duplicate report is read-only",async t=>{
  const f=fixture(t); f.add(recording.path);
  const second="Other/Café.mp3"; f.add(second);
  const index=createDuplicateIndex({...f,probe:async()=>recording});
  index.remember(recording.path,recording);
  assert.equal(index.lookup(song).path,recording.path);
  const groups=await index.duplicates();
  assert.equal(groups.length,1); assert.equal(groups[0].items.length,2);
  assert.ok(fs.existsSync(path.join(f.root,second)));
  assert.ok(fs.existsSync(path.join(f.root,recording.path)));
});
test("remembered source identity survives restart and fingerprint changes force re-probe",async t=>{
  const f=fixture(t); f.add(recording.path);
  const id="1111111111111111111111"; let probes=0;
  const opts={...f,probe:async()=>{probes++;return recording;}};
  let index=createDuplicateIndex(opts);
  index.remember(recording.path,{...recording,ids:{spotify:id}});
  index=createDuplicateIndex(opts);
  assert.equal((await index.find({...song,ids:{spotify:id}})).ids.spotify,id);
  assert.equal(probes,0);
  f.add(recording.path,"new and different content");
  await index.refresh(true);
  assert.equal(probes,1);
  assert.equal(index.lookup(song).ids.spotify,undefined);
});

const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function freePort(){
  const s=net.createServer(); s.listen(0,"127.0.0.1"); await once(s,"listening");
  const p=s.address().port; await new Promise(r=>s.close(r));return p;
}
test("real playlist API reuses existing indexed audio from another folder", {timeout:30000}, async t=>{
  const f=fixture(t); const full=f.add(recording.path);
  const st=fs.statSync(full);
  const fingerprint=[st.dev,st.ino,st.size,st.mtimeMs,st.ctimeMs].join(":");
  fs.writeFileSync(f.cacheFile,JSON.stringify({version:1,entries:[{...recording,fingerprint,probed:true}]}));
  fs.writeFileSync(path.join(f.config,"settings.json"),JSON.stringify({singleFiling:"single",duplicateMode:"smart"}));
  const port=await freePort(),base="http://127.0.0.1:"+port;
  const child=spawn(process.execPath,[path.join(__dirname,"..","server.js")],{
    env:{...process.env,MUSIC_DIR:f.root,CONFIG_DIR:f.config,PORT:String(port),DISABLE_AUTH:"false"},stdio:"ignore"});
  const closed=once(child,"close");t.after(async()=>{child.kill();await closed;});
  let ready=false;
  for(let i=0;i<80;i++){try{if((await fetch(base+"/api/health")).ok){ready=true;break;}}catch{}await sleep(100);}
  assert.ok(ready);
  let cookie="";
  async function post(url,body){return fetch(base+url,{method:"POST",headers:{"Content-Type":"application/json",...(cookie?{Cookie:cookie}:{})},body:JSON.stringify(body)});}
  const tracks=[{...song,query:"fixture track"}, {...song,query:"fixture track"}];
  assert.equal((await post("/api/library/matches",{tracks})).status,403);
  const setup=await post("/api/auth/setup",{username:"tester",password:"fixture-password-123"});
  assert.equal(setup.status,200);cookie=setup.headers.get("set-cookie").split(";")[0];
  const matches=await post("/api/library/matches",{tracks});
  assert.deepEqual((await matches.json()).matches,[0,1]);
  const res=await post("/api/playlist/download",{id:"fixture",name:"Mix",tracks});
  assert.equal(res.status,200);
  const playlist=path.join(f.root,"Playlists","Mix [fixture].m3u");
  for(let i=0;i<100&&!fs.existsSync(playlist);i++)await sleep(100);
  assert.ok(fs.existsSync(playlist));
  assert.equal(fs.readFileSync(playlist,"utf8"),"#EXTM3U\n../"+recording.path+"\n../"+recording.path+"\n");
  assert.equal(fs.existsSync(path.join(f.root,"The Artist","Café.mp3")),false);
  assert.equal((await post("/api/settings",{duplicateMode:"standard"})).status,200);
  assert.deepEqual((await (await post("/api/library/matches",{tracks})).json()).matches,[]);
  assert.equal((await post("/api/settings",{duplicateMode:"disabled"})).status,200);
  const settings=await (await fetch(base+"/api/settings",{headers:{Cookie:cookie}})).json();
  assert.equal(settings.duplicateMode,"disabled");
});
