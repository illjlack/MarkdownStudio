const fs=require('node:fs/promises');const path=require('node:path');const os=require('node:os');const {spawnSync}=require('node:child_process');const crypto=require('node:crypto');
async function main(){
 const root=path.join(__dirname,'..'),pkg=JSON.parse(await fs.readFile(path.join(root,'package.json'),'utf8')), lock=JSON.parse(await fs.readFile(path.join(root,'package-lock.json'),'utf8'));
 const release=path.join(root,'release','v'+pkg.version+'-'+new Date().toISOString().replace(/[:.]/g,'-'));
 const stage=await fs.mkdtemp(path.join(root,'artifacts','package-stage-'));
 await fs.cp(path.join(root,'dist'),path.join(stage,'dist'),{recursive:true});
 await fs.mkdir(path.join(stage,'src'),{recursive:true});
 for(const f of ['main.cjs','preload.cjs'])await fs.copyFile(path.join(root,'src',f),path.join(stage,'src',f));
 await fs.cp(path.join(root,'src','main'),path.join(stage,'src','main'),{recursive:true});
 await fs.writeFile(path.join(stage,'package.json'),JSON.stringify({name:pkg.name,version:pkg.version,description:pkg.description,main:pkg.main,private:true},null,2));
 let notices=['# Third-party notices for Markdown Studio','Bundled public runtime packages. Electron/Chromium license files are included in the distribution.'];
 for(const [key,entry] of Object.entries(lock.packages||{})){if(!key||entry.dev===true||!key.startsWith('node_modules/'))continue;const dir=path.join(root,key);let meta;try{meta=JSON.parse(await fs.readFile(path.join(dir,'package.json'),'utf8'))}catch{continue}let files=[];try{files=await fs.readdir(dir)}catch{};notices.push('\n=== '+meta.name+' '+meta.version+' ('+(typeof meta.license==='string'?meta.license:JSON.stringify(meta.license||'see package'))+') ===');for(const n of files.filter(n=>/^(licen[cs]e|copying|notice)([._-].*|$)/i.test(n))){try{const st=await fs.stat(path.join(dir,n));if(st.isFile()&&st.size<1048576)notices.push(await fs.readFile(path.join(dir,n),'utf8'))}catch{}}}
 notices.push('\n=== Project third-party compatibility patches ===\n'+await fs.readFile(path.join(root,'docs','third-party-patches.md'),'utf8'));
 await fs.writeFile(path.join(stage,'THIRD_PARTY_LICENSES.txt'),notices.join('\n'),'utf8');
 const args=[path.join(root,'node_modules/@electron/packager/bin/electron-packager.mjs'),stage,'MarkdownStudio','--platform=win32','--arch=x64','--electron-version='+pkg.devDependencies.electron,'--out='+release,'--asar','--no-prune'];
 const zipDir=path.join(root,'artifacts'),zipName='electron-v'+pkg.devDependencies.electron+'-win32-x64.zip';
 try {const z=path.join(zipDir,zipName),hash=crypto.createHash('sha256').update(await fs.readFile(z)).digest('hex'),checks=JSON.parse(await fs.readFile(path.join(root,'node_modules/electron/checksums.json'),'utf8'));if(hash!==checks[zipName])throw Error('Local Electron archive checksum mismatch');args.push('--electron-zip-dir='+zipDir)}catch(e){if(e.code!=='ENOENT')throw e}
 const child=spawnSync(process.execPath,args,{cwd:root,stdio:'inherit'});if(child.status!==0)throw Error('Packager failed with '+child.status);const exe=path.join(release,'MarkdownStudio-win32-x64','MarkdownStudio.exe');await fs.access(exe); console.log('PORTABLE_EXE='+exe);
}
main().catch(e=>{console.error(e);process.exitCode=1});
