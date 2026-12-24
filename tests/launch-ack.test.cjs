'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {performance}=require('node:perf_hooks');
const {ACK_NAME,MAX_ACK_BYTES,createChallenge,validChallenge,sameChallenge,LaunchAcknowledgement,conflictMessage}=require('../src/main/launch-ack.cjs');
const VERSION='0.5.1';
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function fixture(t){
  const base=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'mds-launch-ack-')));
  t.after(()=>fs.rm(base,{recursive:true,force:true}));
  const profile=path.join(base,'profile');
  await fs.mkdir(profile);
  return {base,profile,file:path.join(profile,ACK_NAME)};
}
test('exact same-version fresh challenge is the only success; old/unknown/stale launchers retain their profile',async t=>{
  const {profile,file}=await fixture(t);
  const primary=new LaunchAcknowledgement(profile),secondary=new LaunchAcknowledgement(profile);
  const old=createChallenge('0.4.0'),one=createChallenge(VERSION),two=createChallenge(VERSION);
  assert.match(one.nonce,/^[a-f0-9]{32}$/);assert.notEqual(one.nonce,two.nonce);
  assert.equal(await primary.acknowledge(old,VERSION),false);
  assert.equal(await secondary.waitFor(one,{timeoutMs:60}),false);
  await assert.rejects(fs.access(file)); // failed lock reader has no mutation
  const waiting=secondary.waitFor(one,{timeoutMs:1200});
  await sleep(25);assert.equal(await primary.acknowledge(one,VERSION),true);
  assert.equal(await waiting,true);
  const bytes=await fs.readFile(file);
  assert.ok(bytes.length<=MAX_ACK_BYTES);assert.deepEqual(JSON.parse(bytes),one);
  assert.equal(await secondary.waitFor(two,{timeoutMs:60}),false,'stale same-version record may not be accepted');
  const sameNonceWrongVersion={...one,version:'0.5.0'};
  assert.equal(await secondary.waitFor(sameNonceWrongVersion,{timeoutMs:60}),false);
  assert.deepEqual(await fs.readFile(file),bytes);assert.deepEqual(await fs.readdir(profile),[ACK_NAME]);
});
test('strict challenge shape prevents arbitrary filenames, malformed versions and bounded queue overflow',async t=>{
  const {profile,file}=await fixture(t);
  const primary=new LaunchAcknowledgement(profile),one=createChallenge(VERSION);
  for(const bad of [null,{}, {...one,path:'../other.json'}, {...one,nonce:'../outside'}, {...one,nonce:'a'.repeat(1024)},
    {...one,version:'<script>'}, {...one,protocol:'wrong'}, []]){
    assert.equal(validChallenge(bad),false);
    assert.equal(await primary.acknowledge(bad,VERSION),false);
  }
  await assert.rejects(fs.access(file));
  const requests=Array.from({length:12},()=>createChallenge(VERSION));
  const results=await Promise.all(requests.map(x=>primary.acknowledge(x,VERSION)));
  assert.equal(results.filter(Boolean).length,8,'bounded pending queue');
  const final=JSON.parse(await fs.readFile(file));
  assert.ok(sameChallenge(final,requests[7]));
  assert.equal(await primary.waitFor(requests[0],{timeoutMs:60}),false);
  assert.equal(await primary.waitFor(requests[7],{timeoutMs:60}),true);
  assert.deepEqual(await fs.readdir(profile),[ACK_NAME],'one fixed marker only and no orphan temporary file');
});
test('failed lock only polls fixed response; malformed, oversized, symlink or absent profile not modified',async t=>{
  const {base,profile,file}=await fixture(t);
  const guard=new LaunchAcknowledgement(profile),one=createChallenge(VERSION);
  for(const content of ['not json','{"unrelated":true}','a'.repeat(MAX_ACK_BYTES+1)]){
    await fs.writeFile(file,content);
    assert.equal(await guard.waitFor(one,{timeoutMs:70}),false);
    assert.equal(await guard.acknowledge(one,VERSION),false);
    assert.equal(await fs.readFile(file,'utf8'),content);
  }
  await fs.unlink(file);
  const sentinel=path.join(base,'sentinel.json');const bytes=JSON.stringify(one);await fs.writeFile(sentinel,bytes);
  try{await fs.symlink(sentinel,file,'file')}
  catch(e){
    if(!['EPERM','EACCES','ENOSYS'].includes(e.code))throw e;
    // Windows without link creation permission: directory rejection still
    // exercises same non-regular-file boundary without skipping/elevation.
    await fs.mkdir(file);
  }
  assert.equal(await guard.waitFor(one,{timeoutMs:70}),false);
  assert.equal(await guard.acknowledge(one,VERSION),false);
  assert.equal(await fs.readFile(sentinel,'utf8'),bytes);
  const missing=path.join(base,'missing-profile');
  const absent=new LaunchAcknowledgement(missing);
  assert.equal(await absent.waitFor(one,{timeoutMs:70}),false);
  await assert.rejects(fs.access(missing));
});
test('wall-clock deadline is bounded even if a read stalls; conflict copy accurate for legacy open-with',async t=>{
  const {profile}=await fixture(t);const guard=new LaunchAcknowledgement(profile);
  guard.snapshot=()=>new Promise(()=>{});
  const start=performance.now();
  assert.equal(await guard.waitFor(createChallenge(VERSION),{timeoutMs:80}),false);
  assert.ok(performance.now()-start<1000,'read stall must not hide notice indefinitely');
  const {title,message}=conflictMessage(VERSION);
  assert.match(title,/0\.5\.1 未启动/);
  assert.match(message,/已有窗口.*版本/);
  assert.match(message,/先保存文档并正常退出旧版/);
  assert.match(message,/请检查已有窗口是否打开了该文件/);
});
