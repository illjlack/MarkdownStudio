'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const fsp=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const {fixtureDir}=require('./fixture-helpers.cjs');
const files=require('../src/main/file-utils.cjs');
const assets=require('../src/main/assets.cjs');
const mediaDir=path.join(fixtureDir,'media');
const png=fs.readFileSync(path.join(fixtureDir,'assets','测试图.png'));
const webm=fs.readFileSync(path.join(mediaDir,'静音合成片.webm'));
const mp4=fs.readFileSync(path.join(mediaDir,'静音合成片.mp4'));
const textFile=path.join(mediaDir,'合成附件 #1.txt');
const pdfFile=path.join(mediaDir,'合成空白页.pdf');
const zipFile=path.join(mediaDir,'合成附件.zip');
async function fixture(t){
  const dir=await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(),'mds-asset-qa-')));
  const docs=path.join(dir,'授权文档 路径');await fsp.mkdir(docs);
  const outside=path.join(dir,'用户选择 导入');await fsp.mkdir(outside);
  const doc=path.join(docs,'中文 # 示例.md');await fsp.writeFile(doc,'# Original\n');
  const record=await files.readDocument(doc);
  const image=path.join(outside,'同名 图片 #（1）.png');await fsp.writeFile(image,png);
  t.after(()=>fsp.rm(dir,{recursive:true,force:true}));
  return {dir,docs,outside,doc,record,image};
}
function decoded(rel){
  const parts=rel.split('/').map(decodeURIComponent);
  assert.equal(parts.length,2);assert.ok(parts[0].endsWith('.assets'));
  for(const segment of parts)assert.ok(segment!=='..'&&segment!=='.'&&!/[\\/]/.test(segment));
  return parts;
}
function local(f,result){return path.join(f.docs,...decoded(result.path));}
function bytesOfData(dataUrl){return Buffer.from(dataUrl.slice(dataUrl.indexOf(',')+1),'base64');}
async function rejectSafe(record,relativePath,kind){
  assert.equal(await assets.resolveAsset(record,relativePath,kind),null,'disallowed asset: '+relativePath);
  await assert.rejects(assets.readAssetForDownload(record,relativePath,kind));
}
test('image imports create distinct encoded relative names; original bytes and MD never touched',async t=>{
  const f=await fixture(t);
  const a=await assets.importAsset(f.record,f.image,'image');
  const b=await assets.importAsset(f.record,f.image,'image');
  assert.notEqual(a.path,b.path,'two imports of same file cannot overwrite each other');
  assert.equal(a.name,path.basename(f.image).replace('#','_'));assert.equal(a.mime,'image/png');assert.equal(a.size,png.length);
  assert.ok(a.path.includes('%')&&!a.path.includes(' ')&&!a.path.includes('#'));
  assert.equal(decoded(a.path)[0],decoded(b.path)[0]);
  for(const entry of [a,b]){
    assert.deepEqual(await fsp.readFile(local(f,entry)),png);
    const resolved=await assets.resolveAsset(f.record,entry.path,'image');
    assert.equal(resolved.mime,'image/png');assert.deepEqual(bytesOfData(resolved.dataUrl),png);
  }
  assert.deepEqual(await fsp.readFile(f.image),png);
  assert.equal(await fsp.readFile(f.doc,'utf8'),'# Original\n');
  const c=await assets.importAssetBytes(f.record,new Uint8Array(png),'../恶意目录/粘贴图 #.png','image');
  assert.deepEqual(await fsp.readFile(local(f,c)),png);
  assert.ok(!c.path.includes('../')&&!c.path.includes('..%2F'));
});

test('silent WebM/MP4 and opaque TXT/PDF/ZIP attachments preserve imported bytes and safe MIME',async t=>{
  const f=await fixture(t);
  for(const [file,kind,mime] of [
    [path.join(mediaDir,'静音合成片.webm'),'video','video/webm'],
    [path.join(mediaDir,'静音合成片.mp4'),'video','video/mp4'],
    [textFile,'attachment','application/octet-stream'],
    [pdfFile,'attachment','application/octet-stream'],
    [zipFile,'attachment','application/octet-stream']
  ]){
    const before=await fsp.readFile(file);
    const item=await assets.importAsset(f.record,file,kind);
    assert.equal(item.mime,mime);assert.equal(item.kind,kind);
    assert.deepEqual(await fsp.readFile(local(f,item)),before);
    const resolved=await assets.resolveAsset(f.record,item.path,kind);
    assert.equal(resolved.mime,mime);
    assert.ok(resolved.dataUrl.startsWith('data:'+mime+';base64,'));
    assert.deepEqual(bytesOfData(resolved.dataUrl),before);
    const data=await assets.readAssetForDownload(f.record,item.path,kind);
    assert.equal(data.mime,mime);assert.deepEqual(data.bytes,before);
    assert.deepEqual(await fsp.readFile(file),before,'source asset unmodified');
  }
});

test('asset kind/MIME/container and decompressed image dimension controls reject invalid or active source',async t=>{
  const f=await fixture(t);
  const malicious=Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  const oversizedDimensions=Buffer.from(png);oversizedDimensions.writeUInt32BE(999999,16);
  for(const [buf,name,kind] of [
    [malicious,'code.svg','image'],[malicious,'pretend.png','image'],
    [malicious,'web.html','attachment'],[malicious,'run.exe','attachment'],
    [malicious,'fake.mp4','video'],[malicious,'fake.webm','video'],
    [malicious,'fake.pdf','attachment'],[malicious,'fake.zip','attachment'],
    [Buffer.from([0xff,0xfe,0,0]),'invalid.txt','attachment'],
    [oversizedDimensions,'huge.png','image'],[Buffer.alloc(0),'empty.png','image'],
    [png,'misnamed.webm','video'],[webm,'huh.png','image']
  ])await assert.rejects(assets.importAssetBytes(f.record,buf,name,kind),undefined,name);
  await assert.rejects(assets.importAssetBytes(f.record,png,'good.png','not-a-kind'));
  // Source MD remains untouched; rejected bytes must not be written as assets.
  assert.deepEqual(await fsp.readdir(f.docs),[path.basename(f.doc)]);
});

test('size limits cap actual file import, byte clipboard import, inline preview without losing downloadable resource',async t=>{
  const f=await fixture(t);
  const huge=path.join(f.outside,'over-limit.webm');
  const fd=await fsp.open(huge,'w');await fd.truncate(assets.LIMITS.video+1);await fd.close();
  await assert.rejects(assets.importAsset(f.record,huge,'video'),/大小限制/);
  await assert.rejects(assets.importAssetBytes(f.record,Buffer.alloc(assets.CLIPBOARD_LIMIT+1),'large.txt','attachment'),/大小限制/);
  const v=await assets.importAssetBytes(f.record,webm,'video.webm','video');
  const limited=await assets.resolveAsset(f.record,v.path,'video',100);
  assert.equal(limited.tooLarge,true);assert.equal(limited.dataUrl,null);assert.equal(limited.size,webm.length);
  await assert.rejects(assets.readAssetForDownload(f.record,v.path,'video',100));
  const download=await assets.readAssetForDownload(f.record,v.path,'video');
  assert.deepEqual(download.bytes,webm);
});

test('ordinary outside-relative pictures remain allowed only through legacy document reader; owned media paths fail closed',async t=>{
  const f=await fixture(t),a=await assets.importAsset(f.record,f.image,'image'),[dir,name]=decoded(a.path);
  const separate=path.join(f.dir,'另一独立授权目录');await fsp.mkdir(separate);
  const second=path.join(separate,'另一文档.md');await fsp.writeFile(second,'# Other');const other=await files.readDocument(second);
  await rejectSafe(other,a.path,'image');
  for(const v of [
    '../'+name,dir+'/../'+name,dir+'/%2e%2e',dir+'/%2F'+encodeURIComponent(name),
    dir+'/%5c'+encodeURIComponent(name),dir+'/'+encodeURIComponent(name)+'?x=1',
    'https://example.invalid/no.png','file:///C:/path.png',local(f,a),
    encodeURIComponent(dir)+'/%00fake.png'
  ])await rejectSafe(f.record,v,'image');
  await rejectSafe(f.record,a.path,'video');
  // Explicit same-parent generated asset references are an allowed portability
  // feature. Non-generated arbitrary files in sibling .assets are not media.
  const sibling=path.join(f.docs,'sibling.assets');await fsp.mkdir(sibling);
  await fsp.writeFile(path.join(sibling,'loose.webm'),webm);
  await fsp.writeFile(path.join(sibling,'loose.txt'),'UNIMPORTED TEXT');
  await rejectSafe(f.record,'sibling.assets/loose.webm','video');
  await rejectSafe(f.record,'sibling.assets/loose.txt','attachment');
  // Native owned media must also have passed safe UUID publication.
  await fsp.writeFile(path.join(f.docs,dir,'loose.webm'),webm);
  await fsp.writeFile(path.join(f.docs,dir,'loose.txt'),'UNIMPORTED TEXT');
  const enc=encodeURIComponent(dir);
  await rejectSafe(f.record,enc+'/loose.webm','video');
  await rejectSafe(f.record,enc+'/loose.txt','attachment');
  const legacyDir=path.join(f.docs,'legacy');await fsp.mkdir(legacyDir);
  const legacyFile=path.join(legacyDir,'old.png');await fsp.writeFile(legacyFile,png);
  assert.deepEqual(bytesOfData(await files.readLocalAsset(f.record,'legacy/old.png')),png);
  assert.equal(await assets.resolveAsset(f.record,'legacy/old.png','image'),null,'owned assets API is intentionally scoped');
});

test('source symlink, asset-directory symlink and replaced asset leaf rejected',async t=>{
  const f=await fixture(t);
  async function symlink(target,dest,type){
    try{await fsp.symlink(target,dest,type==='dir'&&process.platform==='win32'?'junction':type);}
    catch(e){t.skip('cannot create synthetic links: '+e.code);return false;}
    return true;
  }
  const sourceLink=path.join(f.outside,'link.png');
  if(!await symlink(f.image,sourceLink,'file'))return;
  await assert.rejects(assets.importAsset(f.record,sourceLink,'image'));
  const imported=await assets.importAsset(f.record,f.image,'image'),p=local(f,imported);
  await fsp.unlink(p);
  if(!await symlink(f.image,p,'file'))return;
  await rejectSafe(f.record,imported.path,'image');
  await fsp.rename(path.dirname(p),path.dirname(p)+'-backup');
  const outsideAsset=path.join(f.outside,path.basename(p));await fsp.writeFile(outsideAsset,png);
  if(!await symlink(f.outside,path.dirname(p),'dir'))return;
  const filesBefore=await fsp.readdir(f.outside);
  await rejectSafe(f.record,imported.path,'image');
  await assert.rejects(assets.importAsset(f.record,f.image,'image'));
  assert.deepEqual(await fsp.readdir(f.outside),filesBefore,'never publish into linked outside directory');
  assert.deepEqual(await fsp.readFile(f.image),png);
});

test('colliding sanitized stems and alternate extensions get distinct publication roots; explicit sibling paths remain portable',async t=>{
  const f=await fixture(t);
  // Dot-prefixed files and alternate .markdown are both legitimate document paths.
  // Their destination roots need distinct names to avoid publication collisions.
  // Explicit generated UUID references in another document in the SAME
  // authorized parent directory are allowed for same-directory Save As.
  const names=['same.md','.same.md','same.markdown'];
  const records=[];
  for(const n of names){const p=path.join(f.docs,n);await fsp.writeFile(p,'# '+n);records.push(await files.readDocument(p));}
  const imported=[];
  for(const r of records)imported.push(await assets.importAssetBytes(r,png,'img.png','image'));
  const roots=imported.map(x=>decoded(x.path)[0]);
  assert.equal(new Set(roots).size,roots.length,'asset roots must bind to distinct canonical Markdown names');
  for(let i=0;i<records.length;i++)for(let j=0;j<records.length;j++){
    assert.deepEqual(bytesOfData((await assets.resolveAsset(records[i],imported[j].path,'image')).dataUrl),png);
  }
});

test('cross-directory Save As copies only referenced resources, preserves exact relative URLs and can undo exclusively created files',async t=>{
  const f=await fixture(t);
  const i=await assets.importAssetBytes(f.record,png,'图像.png','image');
  const v=await assets.importAssetBytes(f.record,webm,'视频.webm','video');
  const a=await assets.importAsset(f.record,textFile,'attachment');
  const ignored=await assets.importAsset(f.record,pdfFile,'attachment');
  const legacyDir=path.join(f.docs,'old-img');await fsp.mkdir(legacyDir);
  await fsp.writeFile(path.join(legacyDir,'旧.png'),png);
  const md=[
    '# 移动另存', '![图]('+i.path+')', '![视频](video:'+v.path+')',
    '[附件](attachment:'+a.path+')','![旧图](old-img/'+encodeURIComponent('旧.png')+')',
    '![重复]('+i.path+')','![外网](https://example.invalid/no.png)',
    '```md','[字面非引用](attachment:'+ignored.path+')','```'
  ].join('\n');
  const destParent=path.join(f.dir,'另存目录');await fsp.mkdir(destParent);
  const dest=path.join(destParent,'另存.md');
  const moved=await assets.migrateReferencedAssets(f.record,dest,md);
  assert.equal(moved.copied,4,'image, video, attachment, legacy image only; duplicate dedup, fenced literal ignored');
  for(const item of [i,v,a])assert.deepEqual(await fsp.readFile(path.join(destParent,...decoded(item.path))),await fsp.readFile(local(f,item)));
  assert.deepEqual(await fsp.readFile(path.join(destParent,'old-img','旧.png')),png);
  await assert.rejects(fsp.stat(path.join(destParent,...decoded(ignored.path))),{code:'ENOENT'});
  await fsp.writeFile(dest,md);
  const destRec=await files.readDocument(dest);
  assert.deepEqual(bytesOfData((await assets.resolveAsset(destRec,v.path,'video')).dataUrl),webm);
  assert.deepEqual(bytesOfData((await assets.resolveAsset(destRec,a.path,'attachment')).dataUrl),await fsp.readFile(textFile));
  assert.deepEqual(bytesOfData(await files.readLocalAsset(destRec,i.path)),png);
  assert.equal(destRec.text,md);
  assert.equal(await fsp.readFile(f.doc,'utf8'),'# Original\n');
  const again=await assets.migrateReferencedAssets(f.record,dest,md);
  assert.equal(again.copied,0,'identical resources safely reused');
  await again.rollback();
  assert.ok(await assets.resolveAsset(destRec,v.path,'video'),'reuse rollback must not remove these pre-existing assets');
  // Caller can roll back only resources created by its own operation.
  await moved.rollback();
  await assert.rejects(fsp.stat(path.join(destParent,...decoded(i.path))),{code:'ENOENT'});
  assert.equal(await fsp.readFile(dest,'utf8'),md,'asset rollback does not delete document');
  assert.deepEqual(await fsp.readFile(local(f,v)),webm);
});
test('Save As conflict leaves existing bytes intact and rolls back earlier copied assets; traversal and linked destinations fail',async t=>{
  const f=await fixture(t);
  const i=await assets.importAssetBytes(f.record,png,'图.png','image');
  const v=await assets.importAssetBytes(f.record,webm,'视频.webm','video');
  const destParent=path.join(f.dir,'冲突另存');await fsp.mkdir(destParent);
  const dest=path.join(destParent,'另存.md');
  const videoDest=path.join(destParent,...decoded(v.path));
  await fsp.mkdir(path.dirname(videoDest),{recursive:true});
  const conflict=Buffer.from('DO NOT OVERWRITE');
  await fsp.writeFile(videoDest,conflict);
  const md='![图]('+i.path+')\n![视频](video:'+v.path+')';
  await assert.rejects(assets.migrateReferencedAssets(f.record,dest,md));
  assert.deepEqual(await fsp.readFile(videoDest),conflict);
  await assert.rejects(fsp.stat(path.join(destParent,...decoded(i.path))),{code:'ENOENT'});
  const external=path.join(f.dir,'outside.png');await fsp.writeFile(external,png);
  await assert.rejects(assets.migrateReferencedAssets(f.record,dest,'![escape](../outside.png)'));
  const linked=path.join(f.dir,'链接目标');
  try{await fsp.symlink(f.outside,linked,process.platform==='win32'?'junction':'dir');}
  catch(e){t.skip('cannot create synthetic links: '+e.code);return;}
  await assert.rejects(assets.migrateReferencedAssets(f.record,path.join(linked,'copy.md'),'![图]('+i.path+')'));
  assert.equal(await fsp.readFile(f.doc,'utf8'),'# Original\n');
});
