'use strict';
const {clickControl}=require('./ui-controls.cjs');
// Real Electron process + actual IPC (including file tree, tabs and media).
// Only native chooser/confirmation/clipboard are intercepted, inside the test
// process. Requires a desktop-capable host; cloud sandbox failure is UNVERIFIED,
// never a reason to disable product security or fall back silently.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {performance}=require('node:perf_hooks');
const {_electron}=require('playwright-core');
const {createSandbox,markdownBytes,root,fixtureDir}=require('./fixture-helpers.cjs');
const files=require('../src/main/file-utils.cjs');
const {STATE_NAME}=require('../src/main/session-state.cjs');
const s=createSandbox(), profile=s.profileDir;
const a=s.file,b=path.join(s.docDir,'第二文档.md');
const aText='# 原生桌面 A\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n公式 $x^2$.\n\n```mermaid\nflowchart TD\nA[开始] --> B[结束]\n```\n';
const bText='# 原生桌面 B\n\n原始文本。\n';
const oldA=markdownBytes(aText,{bom:true,eol:'\r\n'}),oldB=files.encodeDocument(bText,{bom:true,encoding:'utf16be',eol:'\r\n'});
fs.writeFileSync(a,oldA);fs.writeFileSync(b,oldB);
const image=s.image,video=path.join(fixtureDir,'media','静音合成片.webm'),attachment=path.join(fixtureDir,'media','合成附件 #1.txt');
const selectedPath=path.join(s.dir,'原生桌面另存目录');fs.mkdirSync(selectedPath);
const saveAsPath=path.join(selectedPath,'另存 A.md'),downloadPath=path.join(s.outputDir,'附件下载.txt');
const htmlPath=path.join(s.outputDir,'原生独立 HTML.html'),pdfPath=path.join(s.outputDir,'原生 PDF.pdf');
const recoveredPath=path.join(s.outputDir,'恢复另存.md');
const markA='NATIVE-甲-2026',markB='NATIVE-乙-2026',recoveryMarker='NATIVE-恢复-2026';
const packedArg=process.argv.indexOf('--packed');
const executable=packedArg>=0?path.resolve(process.argv[packedArg+1]||''):require('electron');
const results=[],remote=[],errors=[];
let electron,page;
async function step(name,fn){
  const t=performance.now();
  try{const detail=await fn();results.push({name,status:'pass',elapsedMs:Math.round(performance.now()-t),detail});console.log('PASS',name,JSON.stringify(detail||{}));}
  catch(e){results.push({name,status:'fail',error:String(e.message||e).slice(0,2000)});throw e;}
}
async function setConfig(obj){await electron.evaluate((_,x)=>Object.assign(globalThis.__releaseQA,x),obj);}
async function launch(recover=false){
  assert.ok(executable&&fs.existsSync(executable),'Electron runtime/packed executable missing');
  electron=await _electron.launch({executablePath:executable,args:packedArg>=0?['--disable-gpu']:['--disable-gpu',root],cwd:root,env:{...process.env,MARKDOWN_STUDIO_USER_DATA:profile},timeout:60000});
  await electron.evaluate(({app,dialog,clipboard},config)=>{
    globalThis.__releaseQA={...config,messages:[],openCalls:[],saveCalls:[]};
    dialog.showOpenDialog=async function(...args){
      const qa=globalThis.__releaseQA,opts=args.find(x=>x&&Array.isArray(x.properties))||{};
      qa.openCalls.push({title:opts.title,properties:opts.properties});
      return {canceled:false,filePaths:qa.paths.slice()};
    };
    dialog.showSaveDialog=async function(...args){
      const qa=globalThis.__releaseQA;qa.saveCalls.push(qa.savePath);return {canceled:false,filePath:qa.savePath};
    };
    dialog.showMessageBox=async function(...args){
      const qa=globalThis.__releaseQA,opts=args.find(x=>x&&Array.isArray(x.buttons))||{};
      qa.messages.push({title:opts.title,message:opts.message,buttons:opts.buttons});
      const title=String(opts.title||''),buttons=opts.buttons||[];
      if(/恢复/.test(title)&&qa.recover)return {response:0,checkboxChecked:false};
      const discard=buttons.findIndex(b=>/放弃|不保存/.test(b));
      const cancel=buttons.findIndex(b=>/取消|返回|下次/.test(b));
      return {response:qa.allowDiscard&&discard>=0?discard:cancel>=0?cancel:0,checkboxChecked:false};
    };
    clipboard.writeImage=()=>{};clipboard.writeText=()=>{};
    return app.getPath('userData');
  },{paths:[s.docDir],savePath:saveAsPath,allowDiscard:false,recover});
  page=await electron.firstWindow({timeout:60000});
  page.on('request',r=>{if(/^https?:/i.test(r.url()))remote.push(r.url());});
  page.on('pageerror',e=>errors.push(e.message));
  await page.waitForFunction(()=>!!window.markdownNative&&!!document.querySelector('.cm-content[contenteditable=true]'),{},{timeout:30000});
  await clickControl(page,'mode-split');
  const data=await electron.evaluate(({BrowserWindow,app})=>{const pref=BrowserWindow.getAllWindows()[0].webContents.getLastWebPreferences();return {profile:app.getPath('userData'),nodeIntegration:pref.nodeIntegration,contextIsolation:pref.contextIsolation,sandbox:pref.sandbox};});
  assert.equal(path.resolve(data.profile).toLowerCase(),path.resolve(profile).toLowerCase());
  assert.deepEqual([data.nodeIntegration,data.contextIsolation,data.sandbox],[false,true,true]);
  return data;
}
async function closeAbrupt(){
  if(!electron)return;
  try{await electron.evaluate(({BrowserWindow,app})=>{for(const win of BrowserWindow.getAllWindows())win.destroy();app.exit(0);});}catch{}
  await electron.close().catch(()=>{});electron=null;page=null;
}
async function waitText(v){await page.waitForFunction(text=>document.querySelector('.reading-content')?.textContent.includes(text),v,{timeout:25000});}
async function waitIdle(){await page.waitForFunction(()=>document.querySelector('#workspace')?.dataset.busy!=='true',{},{timeout:25000});}
async function waitName(n){await page.waitForFunction(name=>document.querySelector('#file-name')?.textContent===name,n,{timeout:20000});await waitIdle();}
async function snap(name){await page.screenshot({path:path.join(s.outputDir,name),timeout:15000});}
async function selectEnd(){const cm=page.locator('.cm-content[contenteditable=true]').first();await cm.click();await page.keyboard.press('Control+End');await page.keyboard.press('Enter');}
async function append(text){await selectEnd();await page.keyboard.insertText(text);await waitText(text);}
async function clickTree(file){await page.locator('#file-tree').getByRole('button',{name:path.basename(file),exact:true}).click();await waitName(path.basename(file));}
async function clickTab(file){await page.getByRole('tab',{name:path.basename(file),exact:true}).click();await waitName(path.basename(file));}
async function waitFile(filename,min=1,timeout=30000){
  const until=Date.now()+timeout;while(Date.now()<until){try{const bytes=fs.readFileSync(filename);if(bytes.length>=min)return bytes;}catch{}await new Promise(r=>setTimeout(r,100));}
  throw Error('Native output missing: '+path.basename(filename));
}
async function waitDraft(predicate,why,timeout=15000){
  const until=Date.now()+timeout;let last=[];
  while(Date.now()<until){
    try{const state=JSON.parse(fs.readFileSync(path.join(profile,STATE_NAME),'utf8'));last=state.drafts||[];if(predicate(last))return last;}catch{}
    await new Promise(r=>setTimeout(r,80));
  }
  throw Error('Native draft invariant failed: '+why+' '+JSON.stringify(last.map(d=>({name:d.name,id:d.tabId}))));
}
(async()=>{
  try{
    console.log('Native desktop release QA (isolated Electron actual IPC)',s.outputDir);
    await step('actual native launch with safe BrowserWindow preferences',()=>launch());
    await step('real IPC file tree, duplicate focus, two independent dirty tabs and no outside read',async()=>{
      await clickControl(page,'sidebar-files');await setConfig({paths:[s.docDir]});await clickControl(page,'open-folder');
      await page.waitForFunction(n=>document.querySelector('#folder-name')?.textContent===n,path.basename(s.docDir));
      await clickTree(a);await append(markA);await clickTree(b);await append(markB);
      await clickTree(a);await waitText(markA);assert.equal(await page.getByRole('tab').count(),2);
      const invalid=await page.evaluate(async ({base,outside})=>{
        try{return await window.markdownNative.openFolderFile({rootPath:base,path:outside});}catch{return null;}
      },{base:s.docDir,outside:s.unauthorizedFile});
      assert.equal(invalid,null);
      await waitDraft(ds=>ds.length===2&&ds.some(d=>d.text.includes(markA))&&ds.some(d=>d.text.includes(markB)),'both tabs protected');
      assert.deepEqual(fs.readFileSync(a),oldA);assert.deepEqual(fs.readFileSync(b),oldB);
      await snap('01-native-tabs-tree.png');
    });
    await step('native actual asset selection/preview/attachment save and relative Save As migration',async()=>{
      for(const [id,file] of [['insert-image',image],['insert-video',video],['insert-attachment',attachment]]){
        await selectEnd();await page.keyboard.press('Enter');await setConfig({paths:[file]});await clickControl(page,id);
        await page.waitForFunction(()=>document.querySelector('#status')?.textContent.includes('已插入'),{},{timeout:30000});await waitIdle();
      }
      await page.waitForFunction(()=>document.querySelector('.reading-content video')?.videoWidth===96&&!!document.querySelector('.reading-content img[data-asset-status=ready]')&&!!document.querySelector('.mds-attachment[href^="data:application/octet-stream"]'),{},{timeout:30000});
      await setConfig({savePath:downloadPath});await page.locator('.reading-content .mds-attachment').click();
      assert.deepEqual(await waitFile(downloadPath),fs.readFileSync(attachment));
      await setConfig({savePath:saveAsPath});await clickControl(page,'save-as');await waitName(path.basename(saveAsPath));
      const record=await files.readDocument(saveAsPath);
      const text=record.text;
      assert.ok(text.includes(markA)&&text.includes('video:')&&text.includes('attachment:')&&text.includes('.assets/'));
      assert.ok(!text.includes(s.docDir)&&!text.includes(attachment)&&record.bom&&record.eol==='\r\n');
      assert.deepEqual(fs.readFileSync(a),oldA);assert.deepEqual(fs.readFileSync(b),oldB);
      assert.deepEqual(fs.readFileSync(saveAsPath),markdownBytes(text,{bom:true,eol:'\r\n'}));
      await page.waitForFunction(()=>document.querySelector('.reading-content video')?.videoWidth===96,{},{timeout:30000});
      await waitDraft(ds=>ds.length===1&&ds[0].text.includes(markB),'saved A cleared only A draft');
      await snap('02-native-relative-assets.png');
      return {savedBytes:record.bytes.length};
    });
    await step('native actual HTML and PDF outputs include safe embedded data and correct PDF structure',async()=>{
      await setConfig({savePath:htmlPath});await clickControl(page,'export-html');const html=(await waitFile(htmlPath,1000)).toString('utf8');await waitIdle();
      const inspected=await page.evaluate(source=>{
        const d=new DOMParser().parseFromString(source,'text/html'),main=d.querySelector('main.reading-content'),v=main?.querySelector('video'),a=main?.querySelector('.mds-attachment');
        return {video:v?.getAttribute('src'),autoplay:v?.autoplay,controls:v?.controls,attachment:a?.getAttribute('href'),name:a?.download,
          img:main?.querySelector('img')?.src,active:d.querySelectorAll('script,iframe,object,embed').length,mediaPolicy:[...d.querySelectorAll('meta[http-equiv="Content-Security-Policy"]')].every(x=>x.content.includes('media-src data:'))};
      },html);
      const data=url=>Buffer.from(url.slice(url.indexOf(',')+1),'base64');
      assert.deepEqual(data(inspected.video),fs.readFileSync(video));assert.deepEqual(data(inspected.img),fs.readFileSync(image));assert.deepEqual(data(inspected.attachment),fs.readFileSync(attachment));
      assert.equal(inspected.controls,true);assert.equal(inspected.autoplay,false);assert.equal(inspected.active,0);assert.ok(inspected.name&&inspected.mediaPolicy);
      await setConfig({savePath:pdfPath});await clickControl(page,'export-pdf');const pdf=await waitFile(pdfPath,1000,60000);await waitIdle();
      assert.equal(pdf.subarray(0,5).toString(),'%PDF-');assert.ok(pdf.subarray(-500).toString('latin1').includes('%%EOF'));
      return {htmlBytes:Buffer.byteLength(html),pdfBytes:pdf.length,pdfVisual:'pending manual review'};
    });
    await step('targeted dirty-tab close cancellation, explicit discard and independent recovery draft',async()=>{
      const close=page.getByRole('button',{name:'关闭 '+path.basename(b)+'（未保存）',exact:true});
      await setConfig({allowDiscard:false});await close.click();await waitIdle();
      await page.waitForFunction(()=>document.querySelectorAll('[role=tab]').length===2);
      await waitDraft(ds=>ds.length===1&&ds[0].text.includes(markB),'cancel preserves B');
      await setConfig({allowDiscard:true});await close.click();await waitIdle();
      await page.waitForFunction(()=>document.querySelectorAll('[role=tab]').length===1);
      await waitDraft(ds=>ds.length===0,'confirmed discard clears only B');
      assert.deepEqual(fs.readFileSync(b),oldB);
      await clickControl(page,'new');await append(recoveryMarker);
      await waitDraft(ds=>ds.length===1&&ds[0].text.includes(recoveryMarker),'durable new unsaved doc');
      await snap('03-before-native-restart.png');await closeAbrupt();
    });
    await step('actual Electron restart with recover prompt and Save As protected data',async()=>{
      await launch(true);await waitText(recoveryMarker);
      assert.ok(await page.locator('#dirty-dot').isVisible());
      const msgs=await electron.evaluate(()=>globalThis.__releaseQA.messages);
      assert.ok(msgs.some(m=>/恢复/.test(m.title)),'explicit native recovery confirmation intercepted');
      await setConfig({savePath:recoveredPath});await clickControl(page,'save');await waitName(path.basename(recoveredPath));
      const recovered=(await waitFile(recoveredPath)).toString('utf8');
      assert.ok(recovered.includes(recoveryMarker));
      await waitDraft(ds=>ds.length===0,'successful recovery save clears draft');
      await snap('04-after-native-recovery.png');
      assert.deepEqual(remote,[]);assert.deepEqual(errors,[]);
      return {recoveredBytes:Buffer.byteLength(recovered),remoteRequests:0,rendererErrors:0};
    });
    await step('native OS-window close flushes latest editor text; cancel keeps it, confirmed discard clears only the target draft',async()=>{
      await clickControl(page,'new');await waitIdle();
      await selectEnd();
      const latest='OS-CLOSE-LATEST-2026';
      const messageCount=await electron.evaluate(()=>globalThis.__releaseQA.messages.length);
      await setConfig({allowDiscard:false});
      // Real OS window close entry while the delayed draft write may be pending.
      await page.keyboard.insertText(latest);
      await electron.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().find(w=>w.isVisible()).close());
      const until=Date.now()+15000;
      let newMessages=[];
      while(Date.now()<until){
        newMessages=await electron.evaluate((_,n)=>globalThis.__releaseQA.messages.slice(n),messageCount);
        if(newMessages.some(m=>(m.buttons||[]).some(b=>/取消|返回/.test(b))))break;
        await new Promise(r=>setTimeout(r,80));
      }
      assert.ok(newMessages.some(m=>(m.buttons||[]).some(b=>/取消|返回/.test(b))),'real native close decision requested');
      assert.equal(page.isClosed(),false,'cancel must leave app open');
      await waitText(latest);
      await waitDraft(ds=>ds.length===1&&ds[0].text.includes(latest),'latest edit durable after OS close cancellation');
      await snap('05-native-close-cancel.png');
      await setConfig({allowDiscard:true});
      try{await electron.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().find(w=>w.isVisible()).close());}catch{}
      await waitDraft(ds=>ds.length===0,'explicit window discard clears current dirty draft');
      const closeDeadline=Date.now()+15000;
      while(!page.isClosed()&&Date.now()<closeDeadline)await new Promise(r=>setTimeout(r,100));
      assert.equal(page.isClosed(),true,'confirmed native close really closes test window');
      assert.deepEqual(remote,[]);assert.deepEqual(errors,[]);
      return {latestFlushed:true,cancelPreserved:true,confirmedClose:true};
    });
  }catch(e){
    console.error('FAIL',String(e.message||e).slice(0,2000));try{if(page)await snap('failure.png');}catch{};process.exitCode=1;
  }finally{
    await closeAbrupt();
    fs.writeFileSync(path.join(s.outputDir,'desktop-release-report.json'),JSON.stringify({results,remote,errors,executable},null,2),'utf8');
    console.log('Native desktop QA',results.filter(x=>x.status==='pass').length+' pass / '+results.filter(x=>x.status==='fail').length+' fail',s.outputDir);
  }
})();
