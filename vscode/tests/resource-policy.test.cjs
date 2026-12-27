'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const policy=require('../src/resource-policy.cjs');

const ID='12345678-1234-4567-8abc-1234567890ab';
const PNG=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2n8kAAAAASUVORK5CYII=','base64');
const MP4=Buffer.from('000000106674797069736f6d00000000','hex'); // signature test, not playable media
const uri=fsPath=>({scheme:'file',authority:'',fsPath,query:'',fragment:''});
const req=(kind,relativePath)=>({kind,relativePath});
const key=(kind,relativePath)=>kind+'\0'+relativePath;
async function fixture(t){
  const root=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'mds-vscode-assets-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const dir=path.join(root,'docs');await fs.mkdir(dir);
  const doc=path.join(dir,'page.md');await fs.writeFile(doc,'# Markdown');
  const scope=await policy.createResourceScope(uri(doc));
  assert.ok(scope);
  return {root,dir,doc,scope};
}
test('scope requires a genuine ordinary opened local Markdown file',async t=>{
  const {doc,scope,root}=await fixture(t);
  assert.ok(Object.isFrozen(scope));
  assert.ok(Object.isFrozen(scope.parentIdentity));
  for(const invalid of [
    {scheme:'vscode-remote',authority:'ssh-remote+machine',fsPath:doc},
    {scheme:'untitled',fsPath:doc},
    {scheme:'file',authority:'server',fsPath:doc},
    {scheme:'file',fsPath:'//server/share/test.md'},
    {scheme:'file',fsPath:'\\\\server\\share\\test.md'},
    {scheme:'file',fsPath:'\\\\?\\C:\\folder\\test.md'},
    {scheme:'file',fsPath:'C:relative.md'},
    {scheme:'file',fsPath:doc,query:'x'},
    {scheme:'file',fsPath:doc,fragment:'x'},
    uri('relative.md'),uri(path.join(root,'missing.md')),
    uri(root),
  ])assert.equal(await policy.createResourceScope(invalid),null,JSON.stringify(invalid));
  const nonMarkdown=path.join(root,'not.md.png');await fs.writeFile(nonMarkdown,PNG);
  assert.equal(await policy.createResourceScope(uri(nonMarkdown)),null);
});
test('real Markdown parser handles image/reference definitions, tables and footnotes; ignores literal/HTML/math',()=>{
  const source=[
    '![local](./assets/a.png?cache=1#view)',
    '![with reference][pic]',
    '[pic]: images/my%20photo%23%25.png',
    '| Visual | Value |','| --- | --- |','| ![cell](table.png) | ok |',
    'Footnote.[^note]','[^note]: ![foot](foot.png)',
    '![video](video:page.assets/clip-'+ID+'.mp4)',
    '[download](attachment:page.assets/report-'+ID+'.txt)',
    'A standard [link](unrelated.png)',
    '<img src="raw.png">',
    '`![code](code.png)`',
    '```md','![fence](fence.png)','```',
    '$![math](math.png)$',
    '$$','![display](display.png)','$$',
    '![alt ![nested](nested.png)](outer.png)',
  ].join('\n\n');
  const refs=policy.references(source);
  for(const expected of [
    key('image','assets/a.png'),key('image','images/my%20photo%23%25.png'),
    key('image','table.png'),key('image','foot.png'),key('image','outer.png'),
    key('video','page.assets/clip-'+ID+'.mp4'),key('attachment','page.assets/report-'+ID+'.txt'),
  ])assert.ok(refs.has(expected),expected+' missing: '+JSON.stringify([...refs]));
  for(const invalid of ['unrelated.png','raw.png','code.png','fence.png','math.png','display.png','nested.png'])
    assert.ok(!refs.has(key('image',invalid)),invalid+' must not be authorized');
});
test('canonical one-decode paths preserve spaces, encoded #, literal % and non-ASCII',async t=>{
  const {dir,scope}=await fixture(t);
  const imageDir=path.join(dir,'中文 图');await fs.mkdir(imageDir);
  await fs.writeFile(path.join(imageDir,'序号#%图.png'),PNG);
  const relative='中文%20图/序号%23%25图.png';
  const canonical='%E4%B8%AD%E6%96%87%20%E5%9B%BE/%E5%BA%8F%E5%8F%B7%23%25%E5%9B%BE.png';
  const refs=policy.references('![img](./'+relative+'?v=2#large)');
  assert.deepEqual([...refs],[key('image',canonical)]);
  assert.equal(await policy.readResource(scope,req('image',canonical),refs),'data:image/png;base64,'+PNG.toString('base64'));
  assert.equal(await policy.readResource(scope,req('image',relative),refs),'data:image/png;base64,'+PNG.toString('base64'));
  assert.equal(await policy.readResource({...scope},req('image',canonical),refs),null,'forged scope');
});
test('unreferenced, traversal, encoded traversal, remote and unsafe requests are rejected',async t=>{
  const {root,dir,scope}=await fixture(t);
  await fs.writeFile(path.join(root,'outside.png'),PNG);
  await fs.writeFile(path.join(dir,'visible.png'),PNG);
  await fs.writeFile(path.join(dir,'private.png'),PNG);
  const attacks=[
    '../outside.png','%2e%2e/outside.png','%252e%252e/outside.png','%2e%2e%5coutside.png',
    '..%20/outside.png','..%2e/outside.png','/outside.png','%2foutside.png','%5coutside.png',
    '//host/share/one.png','https://example.invalid/no.png','file:///tmp/a.png',
    'C:/Temp/a.png','C%3A/a.png','%00.png','visible.png%3Astream','NUL.png','COM1.png',
    'bad%ZZ.png','weird%2520.png',
  ];
  const refs=policy.references(['![ok](visible.png)',...attacks.map(x=>'![bad]('+x+')')].join('\n\n'));
  // Markdown-it escapes a malformed literal percent as %25; that is a
  // legitimate file name, not a second decode or a traversal. Raw invalid
  // %-escapes below still fail closed.
  assert.deepEqual([...refs],[key('image','visible.png'),key('image','bad%25ZZ.png')]);
  for(const relativePath of [...attacks,'private.png'])
    assert.equal(await policy.readResource(scope,req('image',relativePath),refs),null,relativePath);
  assert.equal(await policy.readResource(scope,req('__proto__','visible.png'),refs),null);
  assert.equal(await policy.readResource(scope,req(['image'],'visible.png'),refs),null);
  assert.equal(await policy.readResource(scope,req('image','visible.png'),new Set()),null);
  assert.equal(await policy.readResource(scope,req('image','visible.png'),{has:()=>true}),null);
});
test('symlink/junction to outside or inside and symlink Markdown sources fail closed',async t=>{
  const {root,dir,doc,scope}=await fixture(t);
  const outside=path.join(root,'outside');await fs.mkdir(outside);
  await fs.writeFile(path.join(outside,'secret.png'),PNG);
  await fs.writeFile(path.join(dir,'ordinary.png'),PNG);
  try {
    await fs.symlink(path.join(outside,'secret.png'),path.join(dir,'outside.png'),'file');
    await fs.symlink(path.join(dir,'ordinary.png'),path.join(dir,'inside.png'),'file');
    await fs.symlink(outside,path.join(dir,'shortcut'),process.platform==='win32'?'junction':'dir');
    await fs.symlink(doc,path.join(dir,'alias.md'),'file');
  } catch(e) {
    if(['EPERM','EACCES','ENOSYS'].includes(e.code)){t.skip('Synthetic symlinks not permitted on this host');return;}
    throw e;
  }
  const refs=policy.references('![1](outside.png)\n![2](inside.png)\n![3](shortcut/secret.png)');
  for(const relativePath of ['outside.png','inside.png','shortcut/secret.png']){
    assert.ok(refs.has(key('image',relativePath)));
    assert.equal(await policy.readResource(scope,req('image',relativePath),refs),null);
  }
  assert.equal(await policy.createResourceScope(uri(path.join(dir,'alias.md'))),null);
  assert.equal(await policy.createResourceScope(uri(path.join(dir,'shortcut','aliased.md'))),null);
});
test('bound directory identity survives ordinary document save but refuses replacement directory',async t=>{
  const {root,dir,doc,scope}=await fixture(t);
  const refs=policy.references('![img](pic.png)');
  await fs.writeFile(path.join(dir,'pic.png'),PNG);
  const saved=path.join(dir,'temp.md');await fs.writeFile(saved,'edited');
  await fs.rename(saved,doc);
  assert.ok(await policy.readResource(scope,req('image','pic.png'),refs));
  const former=path.join(root,'former');await fs.rename(dir,former);
  await fs.mkdir(dir);await fs.writeFile(doc,'new');await fs.writeFile(path.join(dir,'pic.png'),PNG);
  assert.equal(await policy.readResource(scope,req('image','pic.png'),refs),null);
  const newlyOpened=await policy.createResourceScope(uri(doc));assert.ok(newlyOpened);
  assert.ok(await policy.readResource(newlyOpened,req('image','pic.png'),refs));
});
test('managed video/attachment require generated names, correct signatures, matching kind and refs',async t=>{
  const {dir,scope}=await fixture(t);
  const assetDir=path.join(dir,'page.assets');await fs.mkdir(assetDir);
  const video='page.assets/clip-'+ID+'.mp4',attached='page.assets/report-'+ID+'.txt';
  const bad='page.assets/bad-'+ID+'.txt';
  const text=Buffer.from('安全的附件\n','utf8');
  await fs.writeFile(path.join(dir,video),MP4);
  await fs.writeFile(path.join(dir,attached),text);
  await fs.writeFile(path.join(dir,bad),Buffer.from([0,255,128]));
  await fs.writeFile(path.join(assetDir,'plain.txt'),text);
  const refs=policy.references('![clip](video:'+video+')\n[report](attachment:'+attached+')\n[bad](attachment:'+bad+')\n[plain](attachment:page.assets/plain.txt)');
  const v=await policy.readResource(scope,req('video',video),refs);
  assert.equal(v.dataUrl,'data:video/mp4;base64,'+MP4.toString('base64'));
  assert.equal(v.name,'clip.mp4');
  const a=await policy.readResource(scope,req('attachment',attached),refs);
  assert.equal(a.dataUrl,'data:application/octet-stream;base64,'+text.toString('base64'));
  assert.equal(a.name,'report.txt');
  const download=await policy.readAttachmentBytes(scope,req('attachment',attached),refs);
  assert.ok(download.bytes.equals(text));assert.equal(download.kind,'attachment');
  assert.equal(await policy.readResource(scope,req('attachment',bad),refs),null);
  assert.equal(await policy.readResource(scope,req('attachment','page.assets/plain.txt'),refs),null);
  assert.equal(await policy.readResource(scope,req('attachment',video),refs),null);
  assert.equal(await policy.readAttachmentBytes(scope,req('video',video),refs),null);
  assert.equal(await policy.readAttachmentBytes(scope,req('attachment',attached),new Set()),null);
});
test('size, file type and raster dimension checks fail before returning any data',async t=>{
  const {dir,scope}=await fixture(t);
  const oversized='large.png',malformed='malformed.png',hugeDimensions='huge.png',unsafeSvg='unsafe.svg';
  await fs.writeFile(path.join(dir,oversized),PNG);
  await fs.truncate(path.join(dir,oversized),policy.limits.image+1);
  await fs.writeFile(path.join(dir,malformed),'not a PNG');
  const bad=Buffer.from(PNG);bad.writeUInt32BE(1000000,16);
  await fs.writeFile(path.join(dir,hugeDimensions),bad);
  await fs.writeFile(path.join(dir,unsafeSvg),'<svg xmlns="http://www.w3.org/2000/svg"><script>throw 1</script></svg>');
  const refs=policy.references([oversized,malformed,hugeDimensions,unsafeSvg].map(x=>'![x]('+x+')').join('\n'));
  for(const relativePath of [oversized,malformed,hugeDimensions,unsafeSvg])
    assert.equal(await policy.readResource(scope,req('image',relativePath),refs),null,relativePath);
});
