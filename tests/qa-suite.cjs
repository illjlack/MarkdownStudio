'use strict';
// Reproducible quality gate. Absence or failure of a required suite is a failure;
// do not call --baseline or --cloud a release-complete test.
const {spawn}=require('node:child_process');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const crypto=require('node:crypto');
const root=path.resolve(__dirname,'..');
const args=process.argv.slice(2);
const suite=args.includes('--desktop')?'desktop':'cloud';
const baseline=args.includes('--baseline');
const known=new Set(['--desktop','--cloud','--baseline']);
if(args.some(a=>!known.has(a))||args.includes('--desktop')&&args.includes('--cloud')){
  console.error('Usage: node tests/qa-suite.cjs --cloud|--desktop [--baseline]');process.exit(2);
}
const reportDir=fs.mkdtempSync(path.join(os.tmpdir(),'markdown-studio-suite-'));
const results=[];
console.log(`QA ${suite} ${baseline?'BASELINE ONLY':'RELEASE GATE'}; reports ${reportDir}`);
function sha(p){return fs.existsSync(p)?crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'):null;}
async function run(name,argv,timeout=240000){
  const start=Date.now(), logPath=path.join(reportDir,name+'.log');
  const stream=fs.createWriteStream(logPath);
  let tail='';
  const addTail=chunk=>{tail=(tail+chunk.toString('utf8')).slice(-24000)};
  const res=await new Promise(resolve=>{
    const childEnv={...process.env};
    if(childEnv.QA_CHROMIUM_EXE&&!childEnv.MDS_CHROMIUM_EXECUTABLE)childEnv.MDS_CHROMIUM_EXECUTABLE=childEnv.QA_CHROMIUM_EXE;
    const proc=spawn(process.execPath,argv,{cwd:root,env:childEnv,stdio:['ignore','pipe','pipe']});
    let timed=false,spawnErr=null;
    const timer=setTimeout(()=>{timed=true;proc.kill('SIGTERM');},timeout);
    proc.stdout.on('data',chunk=>{addTail(chunk);process.stdout.write(chunk);stream.write(chunk)});
    proc.stderr.on('data',chunk=>{addTail(chunk);process.stderr.write(chunk);stream.write(chunk)});
    proc.on('error',e=>{spawnErr=e.message;});
    proc.on('close',(code,signal)=>{clearTimeout(timer);stream.end();resolve({code,signal,timed,spawnErr});});
  });
  const plain=tail.replace(/\x1b\[[0-9;]*m/g,'');
  const count=key=>{const m=plain.match(new RegExp('(?:^|\\n)(?:ℹ|#|i)\\s+'+key+'\\s+(\\d+)(?:\\s|$)','m'));return m?Number(m[1]):null;};
  let counts=null;
  if(name==='unit')counts={tests:count('tests'),pass:count('pass'),fail:count('fail'),skipped:count('skipped'),todo:count('todo')};
  else{
    const m=plain.match(/QA (?:summary )?(\d+) pass \/ (\d+) fail(?: \/ (\d+) skipped)?/);
    const direct=plain.match(/Renderer incrementality\/release QA (\d+) pass/);
    const workspace=plain.match(/Workspace renderer: PASS \((\d+) scenarios\)/);
    if(m)counts={pass:Number(m[1]),fail:Number(m[2]),skipped:Number(m[3]||0)};
    else if(direct||workspace)counts={pass:Number((direct||workspace)[1]),fail:0};
  }
  const incomplete=!baseline&&(counts?.skipped>0||counts?.todo>0||(name==='unit'&&(!Number.isInteger(counts?.tests)||counts?.pass!==counts?.tests)));
  const r={name,status:res.code===0&&!res.timed&&!res.spawnErr&&!incomplete?'pass':'fail',elapsedMs:Date.now()-start,...res,log:logPath,counts};
  if(incomplete)r.reason='required tests skipped/TODO or incomplete result counts';
  results.push(r);console.log(`=== ${r.status.toUpperCase()} ${name} ===`);
}
function missing(names){
  const absent=names.filter(n=>!fs.existsSync(path.join(root,'tests',n)));
  for(const n of absent){console.error('MISSING REQUIRED:',n);results.push({name:n,status:'fail',reason:'missing required suite'});}
  return absent.length>0;
}
(async()=>{
  try{
    const baseUnits=['fixtures.test.cjs','file-layer.test.cjs','session-recovery.test.cjs','session-state.test.cjs'];
    const newUnits=['workspace-multitab.test.cjs','workspace-boundary.test.cjs','asset-boundary.test.cjs'];
    const baseBrowser=['renderer-smoke.cjs','offline-portability.cjs','recovery-renderer-smoke.cjs','live-edit-browser.cjs'];
    const newBrowser=['workspace-renderer-smoke.cjs','multi-tab-renderer-smoke.cjs','renderer-incremental.cjs','assets-export.integration.cjs','media-portability.cjs','long-app-smoke.cjs','direct-block-edit-browser.cjs','direct-block-app-smoke.cjs','inline-live-browser.cjs','active-diagram-preview.cjs','fenced-code-header-browser.cjs','shell-layout-browser.cjs','table-composition-browser.cjs','frame-layout-browser.cjs'];
    const units=baseline?baseUnits:[...new Set([...baseUnits,...newUnits,...fs.readdirSync(__dirname).filter(n=>n.endsWith('.test.cjs'))])];
    const browser=baseline?baseBrowser:[...baseBrowser,...newBrowser];
    missing(units); missing(browser);
    const presentUnits=units.filter(n=>fs.existsSync(path.join(__dirname,n)));
    if(presentUnits.length)await run('unit',['--test','--test-reporter=spec',...presentUnits.map(n=>path.join('tests',n))]);
    if(!fs.existsSync(path.join(root,'dist','index.html'))){
      results.push({name:'build',status:'fail',reason:'built app missing; run npm run build'});
      console.error('MISSING BUILD: npm run build');
    }else{
      for(const n of browser.filter(n=>fs.existsSync(path.join(__dirname,n))))await run(path.basename(n,'.cjs'),[path.join('tests',n)]);
      if(suite==='desktop'){
        await run('electron-smoke',['tests/smoke.cjs'],360000);
        if(!baseline){
          const desktopNew='desktop-release-smoke.cjs';
          if(!missing([desktopNew]))await run('desktop-release-smoke',[path.join('tests',desktopNew)],480000);
        }
      }
    }
  }catch(e){results.push({name:'runner',status:'fail',reason:String(e.message||e)});}
  finally{
    const report={mode:suite,baseline,timestamp:new Date().toISOString(),appVersion:require('../package.json').version,platform:process.platform,nodeVersion:process.version,distSha256:sha(path.join(root,'dist','app.js')),results,
      notVerified:suite==='cloud'?['native Electron/OS environment','physical IME/DPI/clipboard/codec','PDF visual']:['physical IME/DPI/clipboard/codec','PDF visual']};
    fs.writeFileSync(path.join(reportDir,'suite-report.json'),JSON.stringify(report,null,2),'utf8');
    const passed=results.filter(r=>r.status==='pass').length,failed=results.filter(r=>r.status==='fail').length;
    console.log(`QA summary ${passed} executed suites pass / ${failed} failures; ${reportDir}`);
    console.log('NOT VERIFIED:',report.notVerified.join('; '));
    process.exitCode=failed||!passed?1:0;
  }
})();
