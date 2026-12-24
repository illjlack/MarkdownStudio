'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createSandbox, BOM, normalize, markdownBytes } = require('./fixture-helpers.cjs');
const f = require('../src/main/file-utils.cjs');

test('file layer preserves bytes for BOM, mixed line endings, non-ASCII and embedded separators', async () => {
  const s = createSandbox();
  const bytes = Buffer.concat([BOM, Buffer.from('\uFEFF正文\u2028后\r\n第二行\n第三行\r最后', 'utf8')]);
  const mixed = path.join(s.docDir, '实际保真测试.md');
  fs.writeFileSync(mixed,bytes);
  const rec=await f.readDocument(mixed);
  assert.equal(rec.text,'\uFEFF正文\u2028后\n第二行\n第三行\n最后');
  assert.equal(rec.bom,true);
  assert.equal(rec.eol,'\r\n');
  assert.deepEqual(f.saveData(rec,rec.text),bytes);
  const normal=await f.readDocument(s.file);
  assert.deepEqual(f.saveData(normal,normal.text),s.original);
  const changed=normal.text+'\n中文编辑';
  assert.deepEqual(f.saveData(normal,changed),markdownBytes(changed,{bom:true,eol:'\r\n'}));
});

test('UTF-16 BOM roundtrip and rejected binary or malformed UTF8', () => {
  const body='中文 mixed English。';
  const le=Buffer.concat([Buffer.from([255,254]),Buffer.from(body,'utf16le')]);
  const be=Buffer.concat([Buffer.from([254,255]),Buffer.from(body,'utf16le').swap16()]);
  for(const [bytes,encoding] of [[le,'utf16le'],[be,'utf16be']]){
    const doc=f.decodeDocument(bytes);
    assert.equal(doc.text,body);
    assert.equal(doc.encoding,encoding);
    assert.deepEqual(f.encodeDocument(doc.text,doc),bytes);
  }
  assert.throws(()=>f.decodeDocument(Buffer.from([0xff,0x61,0xc0])));
  assert.throws(()=>f.decodeDocument(Buffer.from([0,0,0,1])));
});

test('content and identity both protect against same-size external overwrite', async () => {
  const s=createSandbox();
  const p=path.join(s.docDir,'same-size.md');
  fs.writeFileSync(p,'original text');
  const rec=await f.readDocument(p);
  assert.equal(await f.unchanged(rec,rec.stat.mtimeMs),true);
  fs.writeFileSync(p,'replaced text');
  fs.utimesSync(p,new Date(rec.stat.mtimeMs),new Date(rec.stat.mtimeMs));
  assert.equal((await f.readDocument(p)).bytes.length,rec.bytes.length);
  assert.equal(await f.unchanged(rec,rec.stat.mtimeMs),false);
});

test('atomic write aborts on conflict and never overwrites a newly created target', async () => {
  const s=createSandbox();
  const dest=path.join(s.outputDir,'atomic QA.md');
  await f.atomicWrite(dest,Buffer.from('first'),{exists:false});
  assert.equal(fs.readFileSync(dest,'utf8'),'first');
  await assert.rejects(f.atomicWrite(dest,Buffer.from('new'),{exists:false}),{name:'ConflictError'});
  await assert.rejects(f.atomicWrite(dest,Buffer.from('bad'),{exists:true,beforeCommit:async()=>false}),{name:'ConflictError'});
  assert.equal(fs.readFileSync(dest,'utf8'),'first');
  await f.atomicWrite(dest,Buffer.from('good'),{exists:true,beforeCommit:async()=>true});
  assert.equal(fs.readFileSync(dest,'utf8'),'good');
  assert.ok(fs.readdirSync(s.outputDir).every(name=>!name.endsWith('.tmp')));
});

test('destination snapshot notices an unexpected new file', async () => {
  const s=createSandbox();
  const dest=path.join(s.outputDir,'new request.md');
  const snap=await f.destinationInfo(dest);
  assert.equal(snap.stat,null);
  assert.equal(await f.destinationUnchanged(snap),true);
  fs.writeFileSync(dest,'outside writer','utf8');
  assert.equal(await f.destinationUnchanged(snap),false);
});

test('relative image is reachable by Unicode and URL-encoded names, unsafe variants blocked', async () => {
  const s=createSandbox();
  const rec=await f.readDocument(s.file);
  const data=await f.readLocalAsset(rec,'assets/测试图.png');
  assert.match(data,/^data:image\/png;base64,/);
  assert.deepEqual(Buffer.from(data.split(',')[1],'base64'),fs.readFileSync(s.image));
  assert.equal(await f.readLocalAsset(rec,'assets/'+encodeURIComponent('测试图.png')),data);
  for(const p of ['../outside-qa.png','%2e%2e/outside-qa.png','assets/../../outside-qa.png',
    'file:///C:/NOT-EXIST/test.png','https://example.invalid/qa.png',s.outsideImage]) {
    assert.equal(await f.readLocalAsset(rec,p),null,p);
  }
  const svg=path.join(s.docDir,'assets','unsafe.svg');
  fs.writeFileSync(svg,'<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>','utf8');
  assert.equal(await f.readLocalAsset(rec,'assets/unsafe.svg'),null);
});

test('junction/symlink realpath escape is not treated as a local image', async (t)=>{
  const s=createSandbox();
  const link=path.join(s.docDir,'outside-linked');
  try{
    fs.symlinkSync(s.dir,link,process.platform==='win32'?'junction':'dir');
  }catch(e){
    t.skip('Cannot create test-only symlink or directory junction: '+e.code);return;
  }
  const rec=await f.readDocument(s.file);
  assert.equal(await f.readLocalAsset(rec,'outside-linked/outside-qa.png'),null);
});
