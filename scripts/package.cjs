'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const { stageNativeRuntime, verifyRuntime, verifyAsar } = require('./native-runtime.cjs');
const { readSourceIcon, verifyPackagedIcon } = require('./icon-gate.cjs');

async function writeNotices(root, stage, lock) {
  const notices = [
    '# Third-party notices for Markdown Studio',
    'Bundled public runtime packages. Electron/Chromium license files are included in the distribution.'
  ];
  for (const [key, entry] of Object.entries(lock.packages || {})) {
    if (!key || entry.dev === true || !key.startsWith('node_modules/')) continue;
    const dir = path.join(root,key);
    let meta;
    try { meta=JSON.parse(await fs.readFile(path.join(dir,'package.json'),'utf8')); }
    catch { continue; }
    let names=[];
    try { names=await fs.readdir(dir); } catch {}
    notices.push('\n=== '+meta.name+' '+meta.version+' ('+(typeof meta.license==='string'?meta.license:JSON.stringify(meta.license||'see package'))+') ===');
    for (const name of names.filter(n=>/^(licen[cs]e|copying|notice)([._-].*|$)/i.test(n))) {
      try {
        const st=await fs.lstat(path.join(dir,name));
        if(st.isFile()&&!st.isSymbolicLink()&&st.size<1048576)notices.push(await fs.readFile(path.join(dir,name),'utf8'));
      }catch{}
    }
  }
  notices.push('\n=== Project third-party compatibility patches ===\n'+await fs.readFile(path.join(root,'docs','third-party-patches.md'),'utf8'));
  await fs.writeFile(path.join(stage,'THIRD_PARTY_LICENSES.txt'),notices.join('\n'),'utf8');
}

async function main() {
  const root=path.join(__dirname,'..');
  const pkg=JSON.parse(await fs.readFile(path.join(root,'package.json'),'utf8'));
  const lock=JSON.parse(await fs.readFile(path.join(root,'package-lock.json'),'utf8'));
  const icon=await readSourceIcon(await fs.realpath(root));
  const releaseRoot=path.join(root,'release');
  const release=path.join(releaseRoot,'v'+pkg.version+'-'+new Date().toISOString().replace(/[:.]/g,'-'));
  await fs.mkdir(releaseRoot,{recursive:true});
  // Isolate staging from the checkout and its node_modules. Only a package
  // that passes the final ASAR gate moves into a visible release directory.
  const stage=await fs.mkdtemp(path.join(os.tmpdir(),'mds-package-stage-'));
  let pendingRelease;
  try {
    pendingRelease=await fs.mkdtemp(path.join(releaseRoot,'.package-in-progress-'));
    await fs.mkdir(path.join(stage,'dist'));
    // build.cjs emits these self-contained files; never copy stale artifacts
    // or arbitrary documents sitting in the developer's dist directory.
    const dist=await fs.realpath(path.join(root,'dist'));
    if(path.relative(path.join(await fs.realpath(root),'dist'),dist)!=='')throw Error('Build output directory was redirected');
    for(const file of ['index.html','app.js','app.css','css-data.js']){
      const input=path.join(dist,file),st=await fs.lstat(input);
      if(!st.isFile()||st.isSymbolicLink()||path.relative(input,await fs.realpath(input))!=='') {
        throw Error('Unsafe build output: '+file);
      }
      await fs.copyFile(input,path.join(stage,'dist',file));
    }
    const audit=await stageNativeRuntime(root,stage,pkg,lock);
    await writeNotices(root,stage,lock);
    console.log('Native production packages staged: '+audit.packages.map(p=>p.name+'@'+p.version).join(', '));
    console.log(verifyRuntime(stage,audit));
    const args=[
      path.join(root,'node_modules/@electron/packager/bin/electron-packager.mjs'),
      stage,'MarkdownStudio','--platform=win32','--arch=x64',
      '--electron-version='+pkg.devDependencies.electron,
      '--out='+pendingRelease,'--asar','--no-prune',
      '--app-version='+pkg.version,'--win32metadata.CompanyName=Markdown Studio','--icon='+icon.ico,
      '--extra-resource='+icon.ico,'--extra-resource='+icon.png
    ];
    const zipDir=path.join(root,'artifacts'),zipName='electron-v'+pkg.devDependencies.electron+'-win32-x64.zip';
    try {
      const z=path.join(zipDir,zipName);
      const hash=crypto.createHash('sha256').update(await fs.readFile(z)).digest('hex');
      const checks=JSON.parse(await fs.readFile(path.join(root,'node_modules/electron/checksums.json'),'utf8'));
      if(hash!==checks[zipName])throw Error('Local Electron archive checksum mismatch');
      args.push('--electron-zip-dir='+zipDir);
    }catch(e){if(e.code!=='ENOENT')throw e;}
    const child=spawnSync(process.execPath,args,{cwd:root,stdio:'inherit'});
    if(child.error||child.status!==0)throw Error('Packager failed: '+(child.error?.message||child.status));
    const product='MarkdownStudio-win32-x64';
    const exe=path.join(pendingRelease,product,'MarkdownStudio.exe');
    const resources=path.join(pendingRelease,product,'resources');
    console.log(await verifyPackagedIcon(exe,resources,icon,pkg.version));
    const packagedAsar=path.join(resources,'app.asar');
    console.log('Final app.asar '+await verifyAsar(packagedAsar,audit));
    await fs.rename(pendingRelease,release);
    pendingRelease=null;
    console.log('PORTABLE_EXE='+path.join(release,product,'MarkdownStudio.exe'));
  } finally {
    // Only paths returned by our mkdtemp calls, never user files or old releases.
    await fs.rm(stage,{recursive:true,force:true});
    if(pendingRelease)await fs.rm(pendingRelease,{recursive:true,force:true});
  }
}
main().catch(e=>{console.error(e);process.exitCode=1;});
