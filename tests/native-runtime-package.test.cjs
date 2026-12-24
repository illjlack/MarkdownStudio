'use strict';
// This gate reproduces the actual ASAR file format on Linux or Windows
// without needing to start Electron or download a Windows executable.
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const {stageNativeRuntime,verifyRuntime,verifyAsar}=require('../scripts/native-runtime.cjs');
const root=path.resolve(__dirname,'..');

test('native package closure contains only locked runtime packages; staged and extracted ASAR execute lazy Save As',async t=>{
  const work=await fs.mkdtemp(path.join(os.tmpdir(),'mds-test-native-package-'));
  t.after(()=>fs.rm(work,{recursive:true,force:true}));
  const stage=path.join(work,'stage');await fs.mkdir(stage);
  const pkg=JSON.parse(await fs.readFile(path.join(root,'package.json'),'utf8'));
  const lock=JSON.parse(await fs.readFile(path.join(root,'package-lock.json'),'utf8'));
  const audit=await stageNativeRuntime(root,stage,pkg,lock);
  assert.ok(audit.packages.some(p=>p.name==='markdown-it'),'production native parser missing');
  assert.ok(audit.packages.some(p=>p.name==='mdurl'),'transitive package missing');
  assert.ok(audit.packages.every(p=>lock.packages[p.key]?.dev!==true),'dev dependency leaked into package');
  assert.ok(!audit.packages.some(p=>['electron','esbuild','playwright-core','@electron/packager','mermaid'].includes(p.name)));
  assert.match(verifyRuntime(stage,audit),/PACKAGED_NATIVE_RUNTIME_PASS/);
  const {createPackage}=await import('@electron/asar');
  const good=path.join(work,'app.asar');
  await createPackage(stage,good);
  assert.match(await verifyAsar(good,audit),/PACKAGED_NATIVE_RUNTIME_PASS/);
  // Simulate the 0.3 packaging defect: lazy require works in the source
  // checkout, but the extracted ASAR has no native parser package.
  const parser=path.join(stage,'node_modules','markdown-it'),hidden=path.join(work,'held-parser');
  await fs.rename(parser,hidden);
  const broken=path.join(work,'missing-parser.asar');
  await createPackage(stage,broken);
  await assert.rejects(verifyAsar(broken,audit),/runtime gate failed/);
  await fs.rename(hidden,parser);
  // Check a transitively missing package also fails the same gate, even if
  // that package happens to be installed in the developer checkout.
  const transitive=path.join(stage,'node_modules','mdurl'),held=path.join(work,'held-mdurl');
  await fs.rename(transitive,held);
  const brokenDependency=path.join(work,'missing-transitive.asar');
  await createPackage(stage,brokenDependency);
  await assert.rejects(verifyAsar(brokenDependency,audit),/runtime gate failed/);
  await fs.rename(held,transitive);
});
