'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const files = require('../src/main/file-utils.cjs');
const { SessionState, STATE_NAME, MAX_DRAFTS } = require('../src/main/session-state.cjs');
const { WorkspaceTree } = require('../src/main/workspace-tree.cjs');
const { parseOpenWith, ExternalOpenQueue, MAX_EXTERNAL_OPENS } = require('../src/main/external-open.cjs');

async function fixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'mds-multi-tab-')));
  t.after(() => fs.rm(root, {recursive: true, force: true}));
  const profile = path.join(root, 'profile'), docDir = path.join(root, 'docs');
  await fs.mkdir(docDir);
  const a = path.join(docDir, '文件甲.md'), b = path.join(docDir, '文件乙.md');
  await fs.writeFile(a, files.encodeDocument('甲原文\n下一行', {bom:true,eol:'\r\n',encoding:'utf16be'}));
  await fs.writeFile(b, '乙原文\n');
  return {
    root, profile, docDir, a, b,
    aRecord: await files.readDocument(a), bRecord: await files.readDocument(b),
    state: new SessionState(profile), stateFile: path.join(profile, STATE_NAME)
  };
}
const draft = (tabId, record, text) => ({ ...(tabId === undefined ? {} : {tabId}), ...files.toFileInfo(record), text });
const blank = (tabId, text) => ({tabId,path:null,name:'未命名.md',text,bom:false,eol:'LF',encoding:'utf8',mtimeMs:null});
const disk = async f => JSON.parse(await fs.readFile(f.stateFile, 'utf8'));

test('v1 is read and protected; migration to v2 preserves legacy and independent new tabs', async t=>{
  const f = await fixture(t);
  await f.state.saveDraft(draft(undefined,f.aRecord,'旧版草稿'),f.aRecord);
  assert.equal((await disk(f)).version,1);
  assert.equal((await disk(f)).draft.text,'旧版草稿');
  const next = new SessionState(f.profile);
  let confirmations = 0;
  assert.deepEqual(await next.recoverDrafts(meta=>{
    confirmations++;assert.equal(meta.length,1);assert.equal(meta[0].tabId,'legacy');
    assert.deepEqual(Object.keys(meta[0]).sort(),['name','tabId','updatedAt']);
    return 'later';
  }),[]);
  assert.equal(confirmations,1);
  assert.equal(await next.saveDraft(draft('legacy',f.aRecord,'误覆盖'),f.aRecord),false);
  assert.equal(await next.clearDraft({tabId:'legacy'}),false);
  assert.equal(await next.saveDraft(draft('tab-b',f.bRecord,'新版乙草稿'),f.bRecord),true);
  const version2=await disk(f);
  assert.equal(version2.version,2);
  assert.deepEqual(version2.drafts.map(d=>[d.tabId,d.text]),[['legacy','旧版草稿'],['tab-b','新版乙草稿']]);
  const recovered=await new SessionState(f.profile).recoverDrafts(()=> 'restore');
  assert.equal(recovered.length,2);
  assert.equal(recovered[0].info.tabId,'legacy');
  assert.equal(recovered[0].info.encoding,'utf16be');
  assert.equal(recovered[0].info.eol,'\r\n');
  assert.equal(recovered[1].info.tabId,'tab-b');
  assert.deepEqual(await fs.readFile(f.a),f.aRecord.bytes);
  assert.deepEqual(await fs.readFile(f.b),f.bRecord.bytes);
});
test('per-tab clear tickets prevent cross-tab or later-version erasure, clean undo is per identity', async t=>{
  const f=await fixture(t);
  await Promise.all([
    f.state.saveDraft(draft('A',f.aRecord,'A1'),f.aRecord),
    f.state.saveDraft(draft('B',f.bRecord,'B1'),f.bRecord)
  ]);
  const [aTicket,bTicket]=await Promise.all([f.state.captureClear('A'), f.state.captureClear('B')]);
  assert.equal(await f.state.grantClear(aTicket,'B'),false);
  await f.state.saveDraft(draft('B',f.bRecord,'B2'),f.bRecord);
  assert.equal(await f.state.grantClear(bTicket,'B'),false);
  assert.equal(await f.state.grantClear(aTicket,'A'),true);
  assert.equal(await f.state.clearDraft({tabId:'A'}),true);
  assert.equal(await f.state.clearDraft({tabId:'B', cleanCurrent:{path:f.a,name:path.basename(f.a)}}),false);
  assert.deepEqual((await disk(f)).drafts.map(d=>d.text),['B2']);
  assert.equal(await f.state.clearDraft({tabId:'B',cleanCurrent:{path:f.b,name:path.basename(f.b)}}),true);
  assert.deepEqual((await disk(f)).drafts,[]);
});
test('deferred old drafts are unchanged by aggregate discard of new tabs, then recover together after reboot', async t=>{
  const f=await fixture(t);
  await f.state.saveDraft(blank('defer','保留旧草稿'),null);
  const next=new SessionState(f.profile);
  assert.deepEqual(await next.recoverDrafts(()=> 'later'),[]);
  await next.saveDraft(blank('new','新会话草稿'),null);
  await next.saveDraft(blank('newer','另一个草稿'),null);
  await next.clearConfirmedTabs(['defer','new']);
  assert.deepEqual((await disk(f)).drafts.map(d=>d.tabId),['defer','newer']);
  assert.deepEqual((await new SessionState(f.profile).recoverDrafts(()=> 'restore')).map(r=>[r.info.tabId,r.info.text]),
    [['defer','保留旧草稿'],['newer','另一个草稿']]);
});
test('recovery external conflict detaches one tab while other authorized original format is preserved', async t=>{
  const f=await fixture(t);
  await f.state.saveDraft(draft('changed',f.aRecord,'甲未保存编辑'),f.aRecord);
  await f.state.saveDraft(draft('intact',f.bRecord,'乙未保存编辑'),f.bRecord);
  await fs.writeFile(f.a,'external');
  let confirmations=0;
  const results=await new SessionState(f.profile).recoverDrafts(meta=>{confirmations++;assert.equal(meta.length,2);return 'restore';});
  assert.equal(confirmations,1);
  assert.equal(results[0].info.path,null);
  assert.equal(results[0].info.originalPath,f.a);
  assert.equal(results[0].info.conflict,true);
  assert.equal(results[0].record,null);
  assert.equal(results[1].info.conflict,false);
  assert.equal(results[1].info.path,f.b);
  assert.ok(results[1].record);
  assert.equal(await fs.readFile(f.a,'utf8'),'external');
  assert.deepEqual(await fs.readFile(f.b),f.bRecord.bytes);
});
test('duplicate historical drafts of the same original are not both authorized to overwrite', async t=>{
  const f=await fixture(t);
  await f.state.saveDraft(draft('one',f.aRecord,'版本一'),f.aRecord);
  await f.state.saveDraft(draft('two',f.aRecord,'版本二'),f.aRecord);
  const out=await new SessionState(f.profile).recoverDrafts(()=> 'restore');
  assert.equal(out[0].info.path,f.a);
  assert.equal(out[1].info.path,null);
  assert.equal(out[1].info.originalPath,f.a);
  assert.equal(out[1].info.conflict,true);
  assert.equal(out[1].info.text,'版本二');
});
test('size-bounded tab IDs and full draft count refuse additional entries without eviction', async t=>{
  const f=await fixture(t);
  for (const id of ['', 'bad/id', '__long'.repeat(30), 32]) {
    await assert.rejects(async()=>f.state.saveDraft(blank(id,'坏草稿'),null),/标签页/);
  }
  for(let i=0;i<MAX_DRAFTS;i++)assert.equal(await f.state.saveDraft(blank('tab-'+i,'content '+i),null),true);
  assert.equal(await f.state.saveDraft(blank('overflow','拒绝'),null),false);
  const items=(await disk(f)).drafts;
  assert.equal(items.length,MAX_DRAFTS);
  assert.equal(items[0].text,'content 0');
  assert.equal(items.at(-1).text,'content '+(MAX_DRAFTS-1));
  assert.equal((await new SessionState(f.profile).recoverDrafts(()=> 'restore')).length,MAX_DRAFTS);
});
test('malformed v2 duplicate IDs fail closed rather than overwrite stored state', async t=>{
  const f=await fixture(t);
  await f.state.saveDraft(blank('one','safe'),null);
  const old=await disk(f);
  old.drafts.push({...old.drafts[0],text:'duplicate'});
  await fs.writeFile(f.stateFile,JSON.stringify(old));
  const next=new SessionState(f.profile);
  await assert.rejects(next.recoverDrafts(()=>{throw Error('bad state should not prompt');}));
  await assert.rejects(next.saveDraft(blank('new','cannot override'),null));
  assert.deepEqual(await disk(f),old);
});
test('workspace tree reserves generated assets folders; explicitly selected other folder remains navigable',async t=>{
  const f=await fixture(t);
  const managed=path.join(f.docDir,'文件甲.assets');
  await fs.mkdir(managed);
  const attached=path.join(managed,'附件.md');
  await fs.writeFile(attached,'attachment body');
  const tree=new WorkspaceTree();
  const root=await tree.openRoot(f.docDir);
  assert.ok(!root.children.some(item=>item.name.endsWith('.assets')));
  assert.equal(await tree.openDocument({rootPath:root.rootPath,path:attached}),null);
  const selected=await tree.openRoot(managed);
  assert.equal((await tree.openDocument({rootPath:selected.rootPath,path:attached})).text,'attachment body');
});
test('Windows Open-with accepts only packaged explicit local Markdown argument, queues bounded unique casefolded files',()=>{
  const opts={packaged:true,platform:'win32'};
  const exe='C:\\Program Files\\Markdown Studio\\Markdown Studio.exe';
  const good='C:\\Documents\\报告.md';
  assert.equal(parseOpenWith([exe,'--open-with',good],opts),good);
  assert.equal(parseOpenWith([exe,'--open-with',good,'--original-process-start-time=12345'],opts),good);
  assert.equal(parseOpenWith([exe,'--open-with','\\\\server\\share\\file.markdown'],opts),'\\\\server\\share\\file.markdown');
  for (const args of [[exe,good],[exe,'--other',good],[exe,'--open-with','relative.md'],[exe,'--open-with','C:relative.md'],
    [exe,'--open-with','\\rootrelative.md'],[exe,'--open-with','C:\\x.txt'],[exe,'--open-with','C:\\x.md:hidden'],
    [exe,'--open-with','\\\\?\\C:\\x.md'],[exe,'--open-with',good,'--arbitrary'],[exe,'--open-with',good,'C:\\extra.md']]) {
    assert.equal(parseOpenWith(args,opts),null,args.join(' '));
  }
  assert.equal(parseOpenWith([exe,'--open-with',good],{...opts,packaged:false}),null);
  assert.equal(parseOpenWith([exe,'--open-with',good],{...opts,platform:'linux'}),null);
  const queue=new ExternalOpenQueue(opts);
  assert.equal(queue.enqueue([exe,'--open-with',good]),true);
  assert.equal(queue.enqueue([exe,'--open-with',good.toUpperCase()]),true);
  for(let i=1;i<MAX_EXTERNAL_OPENS;i++)assert.equal(queue.enqueue([exe,'--open-with','C:\\new'+i+'.md']),true);
  assert.equal(queue.enqueue([exe,'--open-with','C:\\overflow.md']),false);
  assert.equal(queue.drain().length,MAX_EXTERNAL_OPENS);
  assert.deepEqual(queue.drain(),[]);
});

test('new SaveAs/export destination parent replaced by symlink or same-spelled directory cannot publish outside approved folder',async t=>{
  const f=await fixture(t);
  for(const replacement of ['ordinary','symlink']){
    const parent=path.join(f.root,'approved-'+replacement), moved=parent+'-moved', outside=path.join(f.root,'outside-'+replacement);
    await fs.mkdir(parent);await fs.mkdir(outside);
    const target=path.join(parent,'output.md');
    const dest=await files.destinationInfo(target);
    assert.equal(await files.destinationUnchanged(dest),true);
    await fs.rename(parent,moved);
    if(replacement==='symlink'){
      try{await fs.symlink(outside,parent,process.platform==='win32'?'junction':'dir');}
      catch(e){if(process.platform==='win32'){t.diagnostic('synthetic junction unavailable: '+e.code);continue;}throw e;}
    }else await fs.mkdir(parent);
    assert.equal(await files.destinationUnchanged(dest),false);
    await assert.rejects(files.atomicWrite(dest.path,Buffer.from('approved data'),{
      exists:false,beforeCommit:()=>files.destinationUnchanged(dest)
    }),{name:'ConflictError'});
    assert.deepEqual(await fs.readdir(moved),[]);
    assert.deepEqual(await fs.readdir(outside),[]);
    assert.deepEqual(await fs.readdir(parent),[]);
  }
});

test('directory swapped during final publication guard cannot publish or delete replacement temporary files', async t=>{
  const f=await fixture(t);
  const parent=path.join(f.root,'approved'),moved=parent+'-moved',outside=path.join(f.root,'outside');
  await fs.mkdir(parent);await fs.mkdir(outside);
  const dest=await files.destinationInfo(path.join(parent,'doc.md'));
  let checks=0;
  await assert.rejects(files.atomicWrite(dest.path,Buffer.from('user bytes'),{exists:false,beforeCommit:async()=>{
    checks++;
    if(checks===2){
      // Simulate race after temp bytes have been safely written in selected
      // original directory but before publication. Replacement contains an
      // unrelated file and must not be modified.
      await fs.rename(parent,moved);await fs.mkdir(parent);
      await fs.writeFile(path.join(parent,'unrelated.md'),'outside data');
    }
    return files.destinationUnchanged(dest);
  }}),{name:'ConflictError'});
  assert.equal(checks,2);
  assert.deepEqual(await fs.readdir(parent),['unrelated.md']);
  assert.equal(await fs.readFile(path.join(parent,'unrelated.md'),'utf8'),'outside data');
  await assert.rejects(fs.access(path.join(parent,'doc.md')));
  await assert.rejects(fs.access(path.join(moved,'doc.md')));
});

test('unreadable NUL and unpaired Unicode surrogate are rejected before save/encode/draft publication',async t=>{
  const f=await fixture(t);
  const old=Buffer.from(await fs.readFile(f.a));
  for(const text of ['good\0bad','bad\ud800']){
    assert.throws(()=>files.saveData(f.aRecord,text),/NUL|Unicode/);
    assert.throws(()=>files.encodeDocument(text,{encoding:'utf16be',bom:true}),/NUL|Unicode/);
    await assert.rejects(async()=>f.state.saveDraft(draft('bad',f.aRecord,text),f.aRecord),/NUL|Unicode/);
  }
  assert.deepEqual(await fs.readFile(f.a),old);
});
test('ordinary relative image names encoded once with #/% and oversized image dimensions handled safely',async t=>{
  const f=await fixture(t);
  const fixtureImage=await fs.readFile(path.join(__dirname,'..','fixtures','assets','测试图.png'));
  const valid=path.join(f.docDir,'图片#1%.png');
  await fs.writeFile(valid,fixtureImage);
  assert.match(await files.readLocalAsset(f.aRecord,encodeURIComponent(path.basename(valid))),/^data:image\/png;base64,/);
  const huge=Buffer.from(fixtureImage);
  huge.writeUInt32BE(100000,16);huge.writeUInt32BE(100000,20);
  await fs.writeFile(path.join(f.docDir,'huge.png'),huge);
  assert.equal(await files.readLocalAsset(f.aRecord,'huge.png'),null);
  assert.equal(await files.readLocalAsset(f.aRecord,'%252e%252e/huge.png'),null);
});

test('exact Windows Electron second-instance Open-with argv normalizes only the observed framework token',()=> {
  const opts={packaged:true,platform:'win32'},forwarded={...opts,forwarded:true};
  const exe='MarkdownStudio.exe',flag='--allow-file-access-from-files';
  const good='C:\\qa space\\合成文档.md',extra='C:\\qa\\another.markdown';
  const observed=[exe,'--open-with',flag,good];
  assert.equal(parseOpenWith(observed,forwarded),good);
  assert.equal(parseOpenWith([...observed,'--original-process-start-time=123456'],forwarded),good);
  assert.equal(parseOpenWith(observed,opts),null,'raw startup does not accept the framework token');
  assert.equal(parseOpenWith(observed,{...forwarded,packaged:false}),null);
  assert.equal(parseOpenWith(observed,{...forwarded,platform:'linux'}),null);
  for(const bad of [
    [exe,'--open-with',flag,flag,good],
    [exe,'--open-with',good,flag],
    [exe,flag,'--open-with',good],
    [exe,'--open-with',flag+'=true',good],
    [exe,'--open-with',flag,'--arbitrary',good],
    [exe,'--open-with',flag,good,extra],
    [exe,'--open-with',flag,good,'--original-process-start-time=no'],
    [...observed,'--original-process-start-time=1','--original-process-start-time=2'],
    [exe,'--open-with',flag,'relative.md'],
    [exe,'--open-with',flag,'C:relative.md'],
    [exe,'--open-with',flag,'C:\\qa\\x.md:hidden'],
    [exe,'--open-with',flag,'C:\\qa\\x.txt'],
    [exe,'--open-with',flag,'\\\\?\\C:\\qa\\x.md'],
    [exe,flag,good],
    [exe,'--open-with',flag]
  ])assert.equal(parseOpenWith(bad,forwarded),null,JSON.stringify(bad));
  const queue=new ExternalOpenQueue(opts);
  assert.equal(queue.enqueue(observed),false);
  assert.equal(queue.enqueue(observed,{forwarded:true}),true);
  assert.equal(queue.enqueue([exe,'--open-with',flag,good.toUpperCase()],{forwarded:true}),true);
  assert.deepEqual(queue.drain(),[good],'same explicitly selected document dedupes');
});
