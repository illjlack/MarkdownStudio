'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {ViewSettings,VIEW_FILE}=require('../src/main/view-settings.cjs');
async function fixture(t){
  const base=await fs.mkdtemp(path.join(os.tmpdir(),'mds-view-'));
  t.after(()=>fs.rm(base,{recursive:true,force:true}));
  const profile=path.join(await fs.realpath(base),'profile');
  return {profile,filename:path.join(profile,VIEW_FILE),base};
}
test('view pref absent is default, valid selections persist across independent application instances',async t=>{
  const {profile,filename}=await fixture(t);
  const pref=new ViewSettings(profile);
  assert.equal(await pref.get(),null);
  await assert.rejects(fs.access(filename));
  assert.equal(await pref.set('split'),true);
  assert.equal(await new ViewSettings(profile).get(),'split');
  assert.equal(await fs.readFile(filename,'utf8'),'"split"');
  await Promise.all(['editor','reading','live'].map(view=>pref.set(view)));
  assert.equal(await new ViewSettings(profile).get(),'live');
  assert.deepEqual(await fs.readdir(profile),[VIEW_FILE]);
});
test('invalid value or malformed/oversize existing preference never overwrites arbitrary profile content',async t=>{
  const {profile,filename}=await fixture(t);
  const pref=new ViewSettings(profile);await pref.set('reading');
  await assert.rejects(pref.set({path:'other.md',value:'live'}),/无效/);
  await assert.rejects(pref.set('external'),/无效/);
  assert.equal(await pref.get(),'reading');
  for(const bytes of ['not-json','"undocumented"','"'+('x'.repeat(100))+'"']){
    await fs.writeFile(filename,bytes);
    assert.equal(await pref.get(),null);
    await assert.rejects(pref.set('live'));
    assert.equal(await fs.readFile(filename,'utf8'),bytes);
  }
});
test('pref file never follows redirect: test portable path rejection and preserve external sentinel',async t=>{
  const {profile,filename,base}=await fixture(t);const pref=new ViewSettings(profile);
  await fs.mkdir(profile);
  const outside=path.join(await fs.realpath(base),'sentinel.json');await fs.writeFile(outside,'"split"');
  try{await fs.symlink(outside,filename,'file');}
  catch(e){
    // Windows without symlink creation rights: exercise unsupported non-file
    // without requiring elevation; native symlink behavior covered in cloud.
    if(!['EPERM','EACCES','ENOSYS'].includes(e.code))throw e;
    await fs.mkdir(filename);
  }
  assert.equal(await pref.get(),null);
  await assert.rejects(pref.set('reading'));
  assert.equal(await fs.readFile(outside,'utf8'),'"split"');
});
