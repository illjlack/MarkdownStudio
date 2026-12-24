'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const files=require('../src/main/file-utils.cjs');
const assets=require('../src/main/assets.cjs');

async function setup(t) {
  const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'mds-asset-migration-')));
  // This is exclusively our newly created synthetic fixture directory.
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const old=path.join(root,'old'),next=path.join(root,'new');
  await fs.mkdir(old);await fs.mkdir(next);
  const doc=path.join(old,'技术 #说明.md');
  await fs.writeFile(doc,'# fixture\n');
  const record=await files.readDocument(doc);
  const img=await fs.readFile(path.join(__dirname,'../fixtures/assets/测试图.png'));
  const clip=await fs.readFile(path.join(__dirname,'../fixtures/media/静音合成片.webm'));
  const image=await assets.importAssetBytes(record,img,'图片 #1 (示例).png','image');
  const video=await assets.importAssetBytes(record,clip,'静音视频.webm','video');
  const attBytes=Buffer.from('合成附件，仅测试。\n');
  const attachment=await assets.importAssetBytes(record,attBytes,'说明.txt','attachment');
  const unreferenced=await assets.importAssetBytes(record,Buffer.from('不在文档内引用'),'unreferenced.txt','attachment');
  await fs.mkdir(path.join(old,'legacy'));
  await fs.writeFile(path.join(old,'legacy','old image.png'),img);
  const md=[
    '# 新的文档',
    '![]('+image.path+')',
    '![测试视频](video:'+video.path+')',
    '[说明][attachment-ref]',
    '',
    '[attachment-ref]: attachment:'+attachment.path,
    '![外部相对图](legacy/old%20image.png)',
    '',
    '~~~md',
    '[不是引用](attachment:'+unreferenced.path+')',
    '~~~',
    '![](https://example.invalid/no.png)',
  ].join('\n');
  return {root,old,next,doc,record,img,clip,attBytes,image,video,attachment,unreferenced,md};
}
const local=(parent,item)=>path.join(parent,...item.path.split('/').map(decodeURIComponent));
test('SaveAs preserves relative references in same-folder rename and across folder copy',async t=>{
  const f=await setup(t);
  const rename=path.join(f.old,'renamed.md');
  const tx0=await assets.migrateReferencedAssets(f.record,rename,f.md);
  assert.equal(tx0.copied,0);
  await fs.writeFile(rename,f.md);
  const r0=await files.readDocument(rename);
  assert.equal((await assets.resolveAsset(r0,f.attachment.path,'attachment')).size,f.attBytes.length);
  const dest=path.join(f.next,'saved.md');
  const tx=await assets.migrateReferencedAssets(f.record,dest,f.md);
  assert.equal(tx.copied,4);
  // Simulate the caller's successful Save As after migration.
  await fs.writeFile(dest,f.md);
  const r=await files.readDocument(dest);
  for (const [asset,kind,data] of [[f.image,'image',f.img],[f.video,'video',f.clip],[f.attachment,'attachment',f.attBytes]]) {
    assert.deepEqual((await assets.readAssetForDownload(r,asset.path,kind)).bytes,data);
    assert.deepEqual(await fs.readFile(local(f.old,asset)),data);
  }
  assert.deepEqual(await fs.readFile(path.join(f.next,'legacy','old image.png')),f.img);
  await assert.rejects(fs.lstat(local(f.next,f.unreferenced)),{code:'ENOENT'});
  // A second Save As reuses identical destination data, no overwrites.
  assert.equal((await assets.migrateReferencedAssets(f.record,dest,f.md)).copied,0);
});
test('Migration conflict and caller rollback leave original and unrelated files unchanged',async t=>{
  const f=await setup(t),dest=path.join(f.next,'saved.md');
  const target=local(f.next,f.attachment);
  await fs.mkdir(path.dirname(target));
  await fs.writeFile(target,'unrelated existing different file');
  const marker=path.join(f.next,'leave.txt');await fs.writeFile(marker,'do not touch');
  await assert.rejects(assets.migrateReferencedAssets(f.record,dest,f.md),/不能安全另存资源/);
  assert.equal(await fs.readFile(target,'utf8'),'unrelated existing different file');
  assert.equal(await fs.readFile(marker,'utf8'),'do not touch');
  await assert.rejects(fs.lstat(local(f.next,f.image)),{code:'ENOENT'});
  await assert.rejects(fs.lstat(local(f.next,f.video)),{code:'ENOENT'});
  // Remove only this test's synthetic conflicting fixture; no user data.
  await fs.unlink(target);
  const tx=await assets.migrateReferencedAssets(f.record,dest,f.md);
  assert.equal(tx.copied,4);
  await tx.rollback();
  for(const item of [f.image,f.video,f.attachment]) await assert.rejects(fs.lstat(local(f.next,item)),{code:'ENOENT'});
  assert.equal(await fs.readFile(marker,'utf8'),'do not touch');
  assert.deepEqual(await fs.readFile(local(f.old,f.image)),f.img);
});
test('Generated asset paths never traverse or follow links, even in same-parent docs',async t=>{
  const f=await setup(t);
  const [dir,name]=f.attachment.path.split('/').map(decodeURIComponent);
  const ungenerated=path.join(f.old,dir,'unmanaged.txt');await fs.writeFile(ungenerated,'not imported');
  assert.equal(await assets.resolveAsset(f.record,dir+'/unmanaged.txt','attachment'),null);
  assert.equal(await assets.resolveAsset(f.record,dir+'/%2e%2e%2f'+encodeURIComponent(name),'attachment'),null);
  const newDoc=path.join(f.next,'other.md');await fs.writeFile(newDoc,'# elsewhere');
  const other=await files.readDocument(newDoc);
  assert.equal(await assets.resolveAsset(other,f.attachment.path,'attachment'),null);
  await assert.rejects(assets.migrateReferencedAssets(f.record,path.join(f.next,'target.md'),'![](../secret.png)'),/路径/);
});


test('Save As rescues edited text when original MD is deleted, renamed, or replaced',async t=>{
  const f=await setup(t);
  const text='# 本地编辑尚未保存\n事实仍然存在';
  // Simulate external deletion/rename; the authorized original directory remains.
  await fs.rename(f.doc,f.doc+'.external-backup');
  for(const destination of [path.join(f.old,'rescue-same.md'),path.join(f.next,'rescue-cross.md')]){
    const dest=await files.destinationInfo(destination,files.DOC_EXTENSIONS);
    const tx=await assets.migrateReferencedAssets(f.record,dest.path,text,{destinationParentIdentity:dest.parentIdentity});
    assert.equal(tx.copied,0);
    await files.atomicWrite(dest.path,files.encodeDocument(text,f.record),{
      exists:false,beforeCommit:()=>files.destinationUnchanged(dest)
    });
    assert.equal((await files.readDocument(dest.path)).text,text);
  }
  // External replacement at the old name cannot authorize any new folder;
  // source text is never read again for the user's editor rescue.
  await fs.writeFile(f.doc,'external replacement');
  const target=path.join(f.next,'rescue-with-assets.md');
  const dest=await files.destinationInfo(target,files.DOC_EXTENSIONS);
  const tx=await assets.migrateReferencedAssets(f.record,dest.path,f.md,{destinationParentIdentity:dest.parentIdentity});
  assert.equal(tx.copied,4);
  assert.equal(await fs.readFile(f.doc,'utf8'),'external replacement');
  await tx.rollback();
  assert.deepEqual(await fs.readFile(local(f.old,f.attachment)),f.attBytes);
  await fs.unlink(f.doc);
  const imagesStillHere=await assets.migrateReferencedAssets(f.record,target,f.md,{destinationParentIdentity:dest.parentIdentity});
  assert.equal(imagesStillHere.copied,4);
  await imagesStillHere.rollback();
});
test('Original parent replacement revokes asset scope but plain-text rescue is still possible',async t=>{
  const f=await setup(t);
  const oldParent=f.old;
  const previous=oldParent+'-moved';
  await fs.rename(oldParent,previous);
  await fs.mkdir(oldParent);
  await fs.writeFile(f.doc,'replacement in different parent');
  await fs.mkdir(path.dirname(local(oldParent,f.attachment)));
  await fs.writeFile(local(oldParent,f.attachment),'unrelated new-folder data');
  assert.equal(await assets.resolveAsset(f.record,f.attachment.path,'attachment'),null);
  await assert.rejects(assets.importAssetBytes(f.record,f.img,'image.png','image'),/目录/);
  const dest=await files.destinationInfo(path.join(f.next,'rescued.md'),files.DOC_EXTENSIONS);
  await assert.rejects(assets.migrateReferencedAssets(f.record,dest.path,f.md,{destinationParentIdentity:dest.parentIdentity}),/目录/);
  assert.equal((await assets.migrateReferencedAssets(f.record,dest.path,'# text only',{destinationParentIdentity:dest.parentIdentity})).copied,0);
  assert.deepEqual(await fs.readdir(f.next),[]);
  assert.equal(await fs.readFile(local(oldParent,f.attachment),'utf8'),'unrelated new-folder data');
});
test('Destination parent identity is captured by the save dialog: reject changed directory before sidecar publication',async t=>{
  const f=await setup(t);
  const dest=await files.destinationInfo(path.join(f.next,'target.md'),files.DOC_EXTENSIONS);
  await fs.rename(f.next,f.next+'-moved');
  await fs.mkdir(f.next);
  await assert.rejects(assets.migrateReferencedAssets(f.record,dest.path,f.md,{destinationParentIdentity:dest.parentIdentity}),/目标目录已改变/);
  assert.deepEqual(await fs.readdir(f.next),[]);
  assert.deepEqual(await fs.readdir(f.next+'-moved'),[]);
});
