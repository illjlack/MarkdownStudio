'use strict';
// Executed by package.cjs in a clean Node process against the staged app and
// the extracted final ASAR. Only project-generated synthetic test data.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createRequire } = require('node:module');

const root = require('node:fs').realpathSync(process.argv[2]);
const audit = JSON.parse(process.argv[3]);
const nodeModules = path.join(root,'node_modules');
const absoluteKey = key => path.resolve(root,...key.split('/'));
const relativeKey = p => path.relative(root,p).split(path.sep).join('/');
function inside(parent,child) {
  const relative = path.relative(parent,child);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..'+path.sep));
}
async function actualPackages(directory) {
  const found = [];
  let entries;
  try { entries = await fs.readdir(directory,{withFileTypes:true}); }
  catch (err) { if(err.code==='ENOENT')return found;throw err; }
  async function scanPackage(p) {
    const st = await fs.lstat(p);
    assert.ok(st.isDirectory()&&!st.isSymbolicLink(),'not an ordinary package directory: '+p);
    found.push(relativeKey(p));
    assert.ok(await fs.readFile(path.join(p,'package.json'),'utf8'),'package metadata missing');
    found.push(...await actualPackages(path.join(p,'node_modules')));
  }
  for (const entry of entries) {
    const p = path.join(directory,entry.name);
    if (entry.name.startsWith('@')) {
      assert.ok(entry.isDirectory()&&!entry.isSymbolicLink(),'invalid scope');
      for (const child of await fs.readdir(p)) await scanPackage(path.join(p,child));
    } else await scanPackage(p);
  }
  return found;
}
function verifyResolution(req, name, expectedKey) {
  const actual = req.resolve(name);
  assert.ok(inside(absoluteKey(expectedKey),actual),'Module '+name+' resolved outside packaged dependency '+expectedKey+': '+actual);
}
async function main() {
  const manifest=JSON.parse(await fs.readFile(path.join(root,'package.json'),'utf8'));
  assert.deepEqual(manifest.dependencies || {},Object.fromEntries(Object.entries(audit.roots).map(([name,r])=>[name,r.version])));
  const expectedKeys=audit.packages.map(p=>p.key).sort();
  assert.deepEqual((await actualPackages(nodeModules)).sort(),expectedKeys,'missing or excess packaged node_modules');
  for(const entry of audit.packages){
    const installedPath=absoluteKey(entry.key);
    assert.ok(inside(nodeModules,installedPath));
    const pkg=JSON.parse(await fs.readFile(path.join(installedPath,'package.json'),'utf8'));
    assert.equal(pkg.name,entry.name);
    assert.equal(pkg.version,entry.version);
  }
  const nativeRequire=createRequire(path.join(root,'src','main.cjs'));
  for(const specifier of audit.specifiers){
    const name=specifier.startsWith('@')?specifier.split('/').slice(0,2).join('/'):specifier.split('/')[0];
    verifyResolution(nativeRequire,specifier,audit.roots[name].key);
  }
  for(const edge of audit.edges){
    const req=createRequire(path.join(absoluteKey(edge.from),'package.json'));
    verifyResolution(req,edge.name,edge.to);
  }
  const files=nativeRequire('./main/file-utils.cjs');
  const assets=nativeRequire('./main/assets.cjs');
  // This actual production lazy path loads markdown-it and parses resolved
  // reference-style image links; an omitted dependency cannot pass the gate.
  const temp=await fs.mkdtemp(path.join(os.tmpdir(),'mds-packaged-runtime-test-'));
  try{
    const src=path.join(temp,'source'),dest=path.join(temp,'destination');
    await fs.mkdir(src);await fs.mkdir(dest);await fs.mkdir(path.join(src,'assets'));
    const sourceDoc=path.join(src,'original.md'),targetDoc=path.join(dest,'copy.md');
    const text='# Native package Save As test\n\n![test][asset]\n\n[asset]: assets/pixel.png\n';
    const image=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aB9sAAAAASUVORK5CYII=','base64');
    await fs.writeFile(sourceDoc,text);await fs.writeFile(path.join(src,'assets','pixel.png'),image);
    const record=await files.readDocument(sourceDoc),target=await files.destinationInfo(targetDoc);
    const txn=await assets.migrateReferencedAssets(record,target.path,text,{destinationParentIdentity:target.parentIdentity});
    assert.equal(txn.copied,1,'the actual native asset migrator copied a referenced local image');
    try{await files.atomicWrite(target.path,Buffer.from(text),{exists:false,beforeCommit:()=>files.destinationUnchanged(target)});}
    catch(err){await txn.rollback();throw err;}
    assert.equal(await fs.readFile(targetDoc,'utf8'),text);
    assert.equal(await fs.readFile(sourceDoc,'utf8'),text);
    assert.deepEqual(await fs.readFile(path.join(dest,'assets','pixel.png')),image);
  }finally{await fs.rm(temp,{recursive:true,force:true});}
  console.log('PACKAGED_NATIVE_RUNTIME_PASS packages='+audit.packages.length+' (isolated migration + Save As)');
}
main().catch(err=>{console.error(err);process.exitCode=1;});
