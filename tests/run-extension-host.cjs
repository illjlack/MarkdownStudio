'use strict';
const path=require('node:path'),os=require('node:os'),fs=require('node:fs/promises');
const {runTests}=require('@vscode/test-electron');
(async()=>{
 const root=path.resolve(__dirname,'..'),temp=await fs.mkdtemp(path.join(os.tmpdir(),'mds-vscode-profile-'));
 try{
  const user=path.join(temp,'user-data'),extensions=path.join(temp,'extensions');
  await fs.mkdir(path.join(user,'User'),{recursive:true});await fs.mkdir(extensions);
  await fs.writeFile(path.join(user,'User','settings.json'),JSON.stringify({'telemetry.telemetryLevel':'off','update.mode':'none','extensions.autoCheckUpdates':false,'extensions.autoUpdate':false,'workbench.startupEditor':'none'}));
  await runTests({
   ...(process.env.MDS_VSCODE_EXE?{vscodeExecutablePath:path.resolve(process.env.MDS_VSCODE_EXE)}:{version:'1.119.0',cachePath:path.join(root,'.vscode-test')}),
   extensionDevelopmentPath:root,extensionTestsPath:path.join(__dirname,'extension-host.cjs'),
   launchArgs:['--user-data-dir',user,'--extensions-dir',extensions,'--skip-welcome','--skip-release-notes','--disable-extensions']
  });
 }finally{await fs.rm(temp,{recursive:true,force:true});}
})().catch(e=>{console.error(e);process.exitCode=1});
