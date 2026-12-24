'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const crypto=require('node:crypto');
const {applyCodeMirrorPatch}=require('../scripts/patch-codemirror.cjs');
const root=path.join(__dirname,'..');
const sha=b=>crypto.createHash('sha256').update(b).digest('hex');
const rels=['dist/index.js','dist/index.cjs'];
const originals=[
  '24357f9c0ded9bf4b96d544f9ba27e9ed37f1e5d27145b9cd24e0c4a6fb6d861',
  '56e57e402e35781cb7b5c061fad3aea21078d3fa3ae10ebb08336e232206b0ca',
];
const patched=[
  '8a31aeb20c52b93a6a6a9961bacf23ce8b113080982c576dda6145f7e3a65738',
  'fdbe810f2f3618e8a2074918fbb5e5c76944f7e8ee5af3d6ca1f61b6bc61d7e3',
];
const nonce='                (widgets || (widgets = [])).push(tile);\n            cur = next;\n';

function fixture(t){
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'mds-cm-patch-'));
  const installed=path.join(tmp,'node_modules','@codemirror','view');
  fs.mkdirSync(path.join(installed,'dist'),{recursive:true});
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
  for(const f of ['package.json','package-lock.json'])fs.copyFileSync(path.join(root,f),path.join(tmp,f));
  const official=path.join(root,'node_modules','@codemirror','view');
  fs.copyFileSync(path.join(official,'package.json'),path.join(installed,'package.json'));
  rels.forEach((file,i)=>{
    const bytes=fs.readFileSync(path.join(official,file),'utf8');
    const raw=sha(bytes)===patched[i]?bytes.replace(nonce,'                (widgets || (widgets = [])).push(tile);\n'):bytes;
    assert.equal(sha(raw),originals[i],'fixture is exactly the verified upstream file');
    fs.writeFileSync(path.join(installed,file),raw);
  });
  return {tmp,installed};
}

test('known upstream bytes are patched in both module formats, idempotent',t=>{
  const {tmp,installed}=fixture(t);
  assert.deepEqual(applyCodeMirrorPatch(tmp),{version:'6.44.4',changed:2,verified:2});
  rels.forEach((f,i)=>assert.equal(sha(fs.readFileSync(path.join(installed,f))),patched[i]));
  assert.deepEqual(applyCodeMirrorPatch(tmp),{version:'6.44.4',changed:0,verified:2});
});

test('one changed dependency file fails closed without patching the other',t=>{
  const {tmp,installed}=fixture(t);
  fs.appendFileSync(path.join(installed,rels[1]),'\n// unexpected bytes\n');
  assert.throws(()=>applyCodeMirrorPatch(tmp),/unexpected SHA-256/);
  assert.equal(sha(fs.readFileSync(path.join(installed,rels[0]))),originals[0]);
});

test('unknown installed version and changed archive lock integrity are rejected',t=>{
  const {tmp,installed}=fixture(t);
  const pkgFile=path.join(installed,'package.json');
  const metadata=JSON.parse(fs.readFileSync(pkgFile,'utf8'));
  fs.writeFileSync(pkgFile,JSON.stringify({...metadata,version:'6.44.5'}));
  assert.throws(()=>applyCodeMirrorPatch(tmp),/Expected precisely/);
  fs.writeFileSync(pkgFile,JSON.stringify(metadata));
  const lockFile=path.join(tmp,'package-lock.json');
  const lock=JSON.parse(fs.readFileSync(lockFile,'utf8'));
  lock.packages['node_modules/@codemirror/view'].integrity='sha512-unexpected';
  fs.writeFileSync(lockFile,JSON.stringify(lock));
  assert.throws(()=>applyCodeMirrorPatch(tmp),/Expected precisely/);
  assert.equal(sha(fs.readFileSync(path.join(installed,rels[0]))),originals[0]);
});
