'use strict';
const {clickControl}=require('./ui-controls.cjs');
// Full integration renderer stress, two synthetic large tabs. Reports measured
// times, uses bounded timeouts as a hang guard (not a hardware performance claim).
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {pathToFileURL}=require('node:url');
const {performance}=require('node:perf_hooks');
const {chromium}=require('playwright-core');
const {createSandbox,syntheticLongDocument,markdownBytes,root}=require('./fixture-helpers.cjs');
const files=require('../src/main/file-utils.cjs');
const s=createSandbox();
const sources=[{file:s.longFile,text:syntheticLongDocument(155000),tail:'END-FIRST-155K'},
  {file:path.join(s.docDir,'超长 500K.md'),text:syntheticLongDocument(500000),tail:'END-SECOND-500K'}];
for(const d of sources){d.text+='\n'+d.tail+'\n';fs.writeFileSync(d.file,markdownBytes(d.text));}
const exe=process.env.QA_CHROMIUM_EXE||['/usr/bin/chromium','/usr/bin/google-chrome','C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'].find(f=>fs.existsSync(f));
const results=[],remote=[],errors=[],drafts=new Map();let browser,page,context,current=sources[0],active,exported;
async function step(name,fn){const t=performance.now();try{const detail=await fn();results.push({name,status:'pass',elapsedMs:Math.round(performance.now()-t),detail});console.log('PASS',name,JSON.stringify(detail));}
catch(e){results.push({name,status:'fail',error:String(e.message||e).slice(0,1200)});throw e;}}
async function preview(text){await page.waitForFunction(marker=>document.querySelector('#preview')?.textContent.includes(marker),text,{timeout:25000});}
async function waitDraft(expected,doc){
  const until=Date.now()+12000;let last;
  while(Date.now()<until){last=[...drafts.values()].find(d=>d.path&&files.fileKey(d.path)===files.fileKey(doc.file))?.text;if(last===expected)return;await new Promise(r=>setTimeout(r,100));}
  throw Error('canonical draft differs for '+path.basename(doc.file)+' expected chars '+expected.length+' actual '+last?.length);
}
async function open(d){current=d;const t=performance.now();await clickControl(page,'open');await preview(d.tail);return Math.round(performance.now()-t);}
async function clickTab(d){const t=performance.now();await page.getByRole('tab',{name:path.basename(d.file),exact:true}).click();await preview(d.tail);return Math.round(performance.now()-t);}
(async()=>{
  try{
    console.log('Large app document QA',s.outputDir);
    assert.ok(exe&&fs.existsSync(exe));browser=await chromium.launch({executablePath:exe,headless:true,args:['--disable-gpu']});
    context=await browser.newContext({offline:true,viewport:{width:1366,height:850}});
    await context.exposeFunction('__longNative',async(name,args)=>{
      if(name==='open')return files.toFileInfo(await files.readDocument(current.file));
      if(name==='saveDraft'){drafts.set(args.tabId,args);return true;}
      if(name==='clearDraft'){drafts.delete(args);return true;}
      if(name==='tabs'){active=args;return true;}
      if(name==='export'){exported=args.html;return 'long.html';}
      throw Error('unexpected long QA method '+name);
    });
    await context.addInitScript(()=>{
      const call=(n,a)=>window.__longNative(n,a);
      window.markdownNative={openFile:()=>call('open'),setOpenTabs:a=>call('tabs',a),recoverDrafts:async()=>[],
        saveDraft:a=>call('saveDraft',a),clearDraft:a=>call('clearDraft',a),exportHtml:a=>call('export',a),
        confirmDiscard:async()=>false,onMenuAction:()=>{}};
    });
    page=await context.newPage();page.on('request',r=>{if(/^https?:/i.test(r.url()))remote.push(r.url());});
    page.on('pageerror',e=>errors.push(e.message));
    await page.goto(pathToFileURL(path.join(root,'dist/index.html')).href);
    await clickControl(page,'mode-split');
    await page.waitForFunction(()=>!!document.querySelector('.cm-content[contenteditable=true]'));
    await step('actual 155k and 500k mixed documents opened in separate tabs',async()=>{
      const times=[];
      for(const d of sources)times.push({chars:d.text.length,openMs:await open(d)});
      assert.equal(await page.getByRole('tab').count(),2);
      assert.equal(active.tabs.length,2);
      return {times};
    });
    await step('rapid edits on 500k document converge on exact canonical text and final preview',async()=>{
      const d=sources[1],cm=page.locator('.cm-content[contenteditable=true]').first();
      await cm.click();await page.keyboard.press('Control+End');await page.keyboard.press('Enter');
      const prefix='LARGE-LATEST-';const t=performance.now();
      for(const fragment of [prefix,'甲','乙','丙','-2026'])await page.keyboard.insertText(fragment);
      const marker=prefix+'甲乙丙-2026';
      await preview(marker);
      const editMs=Math.round(performance.now()-t);
      d.edited=d.text+'\n'+marker;
      await waitDraft(d.edited,d);
      assert.equal(fs.readFileSync(d.file,'utf8'),d.text,'editing must not rewrite disk');
      const sizes=await page.evaluate(()=>({view:innerWidth,width:document.documentElement.scrollWidth,lines:document.querySelectorAll('.cm-line').length}));
      assert.ok(sizes.width<=sizes.view+2);assert.ok(sizes.lines<250,'editor viewport virtualization expected');
      return {chars:d.edited.length,editToLatestPreviewMs:editMs,renderedEditorLines:sizes.lines};
    });
    await step('tab round trip retains document-specific dirty source and latest HTML immediately after edit',async()=>{
      const switchA=await clickTab(sources[0]);assert.ok(!await page.locator('#dirty-dot').isVisible());
      const switchB=await clickTab(sources[1]);assert.ok(await page.locator('#dirty-dot').isVisible());await preview('LARGE-LATEST-甲乙丙-2026');
      const cm=page.locator('.cm-content[contenteditable=true]').first();await cm.click();await page.keyboard.press('Control+End');await page.keyboard.insertText('-FINAL');
      const t=performance.now();
      await page.evaluate(()=>document.querySelector('[data-testid=export-html]').click());
      const dl=Date.now()+45000;while(!exported&&Date.now()<dl)await new Promise(r=>setTimeout(r,80));
      assert.ok(exported?.includes('LARGE-LATEST-甲乙丙-2026-FINAL'),'export must not lag revision');
      assert.ok(exported.includes(sources[1].tail)&&!exported.includes(sources[0].tail));
      await waitDraft(sources[1].edited+'-FINAL',sources[1]);
      assert.deepEqual(remote,[]);assert.deepEqual(errors,[]);
      assert.equal(fs.readFileSync(sources[1].file,'utf8'),sources[1].text);
      await page.screenshot({path:path.join(s.outputDir,'long-app-final.png')});
      return {switchAms:switchA,switchBms:switchB,exportMs:Math.round(performance.now()-t),htmlBytes:Buffer.byteLength(exported),network:0};
    });
  }catch(e){console.error('FAIL',String(e.message||e).slice(0,1200));process.exitCode=1;
    try{if(page)await page.screenshot({path:path.join(s.outputDir,'failure.png')});}catch{}}
  finally{await browser?.close().catch(()=>{});fs.writeFileSync(path.join(s.outputDir,'long-app-report.json'),JSON.stringify({results,remote,errors,platform:process.platform,node:process.version},null,2));
    console.log('Long app QA',results.filter(x=>x.status==='pass').length+' pass / '+results.filter(x=>x.status==='fail').length+' fail',s.outputDir);}
})();
