'use strict';
const {clickControl}=require('./ui-controls.cjs');
// Full app renderer with real WorkspaceTree, SessionState and file-utils.
// Native file dialog, confirm choices and IPC transport intentionally intercepted.
// No claims about actual Electron window or userData.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const fsp=require('node:fs/promises');
const path=require('node:path');
const {pathToFileURL}=require('node:url');
const {chromium}=require('playwright-core');
const {createSandbox,markdownBytes,root}=require('./fixture-helpers.cjs');
const files=require('../src/main/file-utils.cjs');
const {SessionState,STATE_NAME}=require('../src/main/session-state.cjs');
const {WorkspaceTree}=require('../src/main/workspace-tree.cjs');
const s=createSandbox();
const profile=s.profileDir;
const stateFile=path.join(profile,STATE_NAME);
const a=s.file, nested=path.join(s.docDir,'子目录'), b=path.join(nested,'文档 B.md'), c=path.join(s.docDir,'文档 C.md');
fs.mkdirSync(nested);
const sourceA='# 文档 A\n\n甲 **粗体** 与 Markdown。\n';
const sourceB='# 文档 B\n\n乙文字与 `code`。\n';
const sourceC='# 文档 C\n\n丙文本。\n';
const baseA=markdownBytes(sourceA,{bom:true,eol:'\r\n'});
const baseB=files.encodeDocument(sourceB,{bom:true,eol:'\r\n',encoding:'utf16be'});
const baseC=markdownBytes(sourceC);
fs.writeFileSync(a,baseA);fs.writeFileSync(b,baseB);fs.writeFileSync(c,baseC);
const ma='甲未保存-A-2026',mb='乙未保存-B-2026',mc='丙后来-C-2026',mu1='未命名甲-UNT1-2026',mu2='未命名乙-UNT2-2026';
const target=path.join(s.outputDir,'B 恢复另存.md');
const changedB=Buffer.from('# 外部 B，不要覆盖\n','utf8');
const exe=process.env.QA_CHROMIUM_EXE||['/usr/bin/chromium','/usr/bin/google-chrome','C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'].find(x=>fs.existsSync(x));
let browser,ctx,q,p;
const results=[],errors=[],remote=[];
function disk(){return JSON.parse(fs.readFileSync(stateFile,'utf8'));}
function drafts(){const data=disk();return Array.isArray(data.drafts)?data.drafts:[];}
function marker(x){return drafts().find(d=>d.text.includes(x));}
async function waitDisk(predicate,description,timeout=12000){
  const until=Date.now()+timeout;
  let last;
  while(Date.now()<until){try{last=drafts();if(predicate(last))return last;}catch{}await new Promise(r=>setTimeout(r,80));}
  throw Error('Persistent condition failed: '+description+'; drafts='+JSON.stringify(last?.map(d=>({name:d.name,tabId:d.tabId,textLength:d.text.length}))));
}
async function step(name,fn){
  const t=Date.now();try{const detail=await fn();results.push({name,status:'pass',elapsedMs:Date.now()-t,detail});console.log('PASS',name,JSON.stringify(detail||{}));}
  catch(e){results.push({name,status:'fail',error:String(e.message||e).slice(0,1300)});throw e;}
}
function appTabs(){return p.locator('[role=tab]');}
function selectedTab(){return p.locator('[role=tab][aria-selected=true]');}
async function readText(text){await p.waitForFunction(v=>document.querySelector('.reading-content')?.textContent.includes(v),text,{timeout:15000});}
async function absentText(text){await p.waitForFunction(v=>!document.querySelector('.reading-content')?.textContent.includes(v),text,{timeout:12000});}
async function awaitTab(name){await p.waitForFunction(n=>document.querySelector('#file-name')?.textContent===n,name);}
async function clickTab(name){
  await p.getByRole('tab',{name,exact:true}).click();await awaitTab(name);
}
async function clickTree(name){
  await p.locator('#file-tree').getByRole('button',{name,exact:true}).click();await awaitTab(name);
}
async function openFolder(){
  await clickControl(p,'sidebar-files');
  await clickControl(p,'open-folder');
  await p.waitForFunction(n=>document.querySelector('#folder-name')?.textContent===n,path.basename(s.docDir));
}
async function append(text){
  const cm=p.locator('.cm-content[contenteditable=true]').first();await cm.click();
  await p.keyboard.press('Control+End');await p.keyboard.press('Enter');await p.keyboard.insertText(text);await readText(text);
}
async function allTabNames(){return appTabs().allTextContents();}
async function snap(name){await p.screenshot({path:path.join(s.outputDir,name),timeout:15000});}
async function launch(choice='unexpected'){
  const state=new SessionState(profile),tree=new WorkspaceTree(),records=new Map();
  q={state,tree,records,choice,consents:[],discard:false,discardCalls:[],openLog:[],saveCalls:[],tabs:[],activeId:null,selected:a};
  function byId(id){return q.tabs.find(t=>t.id===id);}
  async function load(r){
    if(!r)return null;
    records.set(files.fileKey(r.path),r);
    await state.rememberRecent(r.path);
    return files.toFileInfo(r);
  }
  function auth(args){
    const active=byId(args.tabId);
    assert.ok(active,'tab scoped callback requires known tab ID');
    if(args.path!==null)assert.equal(files.fileKey(active.path),files.fileKey(args.path),'tab/path pair');
    const rec=args.path?records.get(files.fileKey(args.path)):null;
    if(args.path)assert.ok(rec,'explicit selected path required');
    return rec;
  }
  ctx=await browser.newContext({offline:true,viewport:{width:1366,height:850}});
  await ctx.exposeFunction('__tabsNative',async(method,args)=>{
    switch(method){
      case 'openFolder':return tree.openRoot(s.docDir);
      case 'openFolderFile':q.openLog.push(args.path);return load(await tree.openDocument(args));
      case 'refreshFolder':return tree.refresh(args);
      case 'closeFolder':return tree.close(args);
      case 'openFile':q.openLog.push(q.selected);return load(await files.readDocument(q.selected));
      case 'listRecent':return state.listRecent();
      case 'openRecent':return load(await state.openRecent(args));
      case 'setOpenTabs':q.tabs=args.tabs;q.activeId=args.activeId;return true;
      case 'recoverDrafts':{
        const recovered=await state.recoverDrafts(meta=>{q.consents.push(meta);return q.choice;});
        for(const item of recovered)if(item.record)records.set(files.fileKey(item.record.path),item.record);
        return recovered.map(x=>x.info);
      }
      case 'saveDraft':return state.saveDraft(args,auth(args));
      case 'clearDraft':{
        const t=byId(args);
        return state.clearDraft({tabId:args,cleanCurrent:t&&!t.dirty?t:null});
      }
      case 'confirmDiscard':{
        assert.ok(byId(args),'only existing target tab may be discarded');
        q.discardCalls.push(args);
        if(!q.discard)return false;
        return state.grantClear(await state.captureClear(args),args);
      }
      case 'saveFile':{
        const rec=auth(args);q.saveCalls.push({method,tabId:args.tabId,path:args.path,text:args.text});
        if(!await files.unchanged(rec,args.mtimeMs))return {conflict:true};
        const ticket=await state.captureClear(args.tabId);
        await files.atomicWrite(rec.path,files.saveData(rec,args.text),{exists:true,beforeCommit:()=>files.unchanged(rec,args.mtimeMs)});
        const updated=await files.readDocument(rec.path);
        const info=await load(updated);await state.grantClear(ticket,args.tabId);
        return info;
      }
      case 'saveAs':{
        auth(args);q.saveCalls.push({method,tabId:args.tabId,path:args.path,text:args.text});
        assert.equal(args.path,null,'only detached conflict uses Save As in this test');
        const ticket=await state.captureClear(args.tabId);
        await files.atomicWrite(target,files.encodeDocument(args.text,args),{exists:false});
        const info=await load(await files.readDocument(target));await state.grantClear(ticket,args.tabId);
        return info;
      }
      case 'readAsset':{const rec=records.get(files.fileKey(args.docPath));return rec?files.readLocalAsset(rec,args.relativePath):null;}
      default:throw Error('unexpected QA native '+method);
    }
  });
  await ctx.addInitScript(()=>{
    window.__multiReady=false;
    const call=(n,a)=>window.__tabsNative(n,a);
    window.markdownNative={
      openFolder:()=>call('openFolder'),openFolderFile:a=>call('openFolderFile',a),refreshFolder:a=>call('refreshFolder',a),closeFolder:a=>call('closeFolder',a),
      openFile:()=>call('openFile'),listRecent:()=>call('listRecent'),openRecent:a=>call('openRecent',a),
      setOpenTabs:a=>call('setOpenTabs',a),recoverDrafts:async()=>{try{return await call('recoverDrafts');}finally{window.__multiReady=true;}},
      saveDraft:a=>call('saveDraft',a),clearDraft:a=>call('clearDraft',a),confirmDiscard:a=>call('confirmDiscard',a),
      saveFile:a=>call('saveFile',a),saveAs:a=>call('saveAs',a),readAsset:a=>call('readAsset',a),onMenuAction:()=>{}
    };
  });
  p=await ctx.newPage();p.on('pageerror',e=>errors.push(e.message));p.on('request',r=>{if(/^https?:/i.test(r.url()))remote.push(r.url());});
  await p.goto(pathToFileURL(path.join(root,'dist/index.html')).href);
  await p.waitForFunction(()=>window.__multiReady&&!!document.querySelector('.cm-content[contenteditable=true]'),{},{timeout:20000});
  // Recover startup may still be painting; wait for initial transaction to complete.
  await p.waitForFunction(()=>document.querySelectorAll('[role=tab]').length>=1);
  await clickControl(p,'mode-split');
}
async function closeCtx(){await ctx.close();ctx=null;p=null;q=null;}
(async()=>{
  let aid,bid,u1id,u2id,uid1,uid2;
  try{
    console.log('Multi-tab renderer QA (real file/tree/session layers; intercepted IPC)',s.outputDir);
    assert.ok(exe&&fs.existsSync(exe),'QA_CHROMIUM_EXE required');
    browser=await chromium.launch({executablePath:exe,headless:true,args:['--disable-gpu']});
    await step('real folder tree opens Chinese and nested documents, duplicate focus and independent edit/undo',async()=>{
      await launch();assert.equal(q.consents.length,0);
      await openFolder();await clickTree(path.basename(a));await append(ma);
      await p.locator('#file-tree summary').filter({hasText:'子目录'}).click();
      await clickTree(path.basename(b));await append(mb);
      await waitDisk(ds=>ds.length===2&&marker(ma)&&marker(mb),'two distinct durable drafts');
      aid=marker(ma).tabId;bid=marker(mb).tabId;assert.notEqual(aid,bid);
      assert.equal(await appTabs().count(),2);
      const openedBefore=q.openLog.length;
      await clickTree(path.basename(a));await readText(ma);assert.equal(q.openLog.length,openedBefore,'tree duplicate focuses existing tab');
      assert.equal(await appTabs().count(),2);
      // A's own edit history survives switch to B. B's unsaved edit remains.
      await p.locator('.cm-content').click();await p.keyboard.press('Control+z');await absentText(ma);
      await p.keyboard.press('Control+y');try{await readText(ma);}catch{await p.keyboard.press('Control+Shift+z');await readText(ma);}
      await clickTab(path.basename(b));await readText(mb);
      await clickTab(path.basename(a));await readText(ma);
      assert.deepEqual(fs.readFileSync(a),baseA);assert.deepEqual(fs.readFileSync(b),baseB);
      await snap('01-tree-tabs.png');
    });
    await step('two untitled documents have unique draft IDs; cancel closing inactive B retains all texts',async()=>{
      await clickControl(p,'new');await append(mu1);uid1=await selectedTab().textContent();
      await clickControl(p,'new');await append(mu2);uid2=await selectedTab().textContent();
      assert.notEqual(uid1,uid2);assert.equal(await appTabs().count(),4);
      await waitDisk(ds=>ds.length===4&&marker(ma)&&marker(mb)&&marker(mu1)&&marker(mu2),'four drafts');
      u1id=marker(mu1).tabId;u2id=marker(mu2).tabId;
      assert.equal(new Set([aid,bid,u1id,u2id]).size,4);
      await p.getByRole('button',{name:'关闭 '+path.basename(b)+'（未保存）',exact:true}).click();
      const deadline=Date.now()+8000;
      while(!q.discardCalls.length&&Date.now()<deadline)await new Promise(r=>setTimeout(r,60));
      assert.deepEqual(q.discardCalls,[bid],'confirmation targets inactive B only');
      assert.equal(await appTabs().count(),4);
      await readText(mu2);assert.ok(marker(mb));
      // Narrow drawer opens and existing selected document can be switched through tree.
      await p.setViewportSize({width:390,height:850});
      await clickControl(p,'sidebar-toggle');
      await p.waitForFunction(()=>document.querySelector('#workspace')?.classList.contains('sidebar-mobile-open'));
      await snap('02-mobile-tree-tabs.png');
      await clickTree(path.basename(a));await readText(ma);
      // Program should remain operable at editor narrow viewport.
      const bounds=await p.evaluate(()=>({view:innerWidth,width:document.documentElement.scrollWidth}));
      assert.ok(bounds.width<=bounds.view+2);
      await p.setViewportSize({width:1366,height:850});
      await waitDisk(ds=>ds.length===4&&marker(ma)&&marker(mb)&&marker(mu1)&&marker(mu2),'all drafts before crash');
      assert.deepEqual(fs.readFileSync(a),baseA);assert.deepEqual(fs.readFileSync(b),baseB);
      await closeCtx(); // simulated sudden renderer/host loss, no normal discard prompt.
      return {distinctDrafts:4,uniqueUntitled:[uid1,uid2]};
    });
    await step('Later restart preserves four previous drafts, newly edited C owns separate new ID',async()=>{
      await launch('later');assert.equal(q.consents.length,1);assert.equal(q.consents[0].length,4);
      assert.equal(await appTabs().count(),1);assert.equal(await p.getByRole('tab').count(),0);
      await openFolder();await clickTree(path.basename(c));await append(mc);
      await waitDisk(ds=>ds.length===5&&marker(mc)&&marker(ma)&&marker(mb)&&marker(mu1)&&marker(mu2),'deferred previous IDs plus new C');
      assert.deepEqual(fs.readFileSync(c),baseC);
      await closeCtx();
      fs.writeFileSync(b,changedB); // only synthetic original B is externally changed.
    });
    await step('Restore all: original A/C matched, changed B detached, both untitled recover independently',async()=>{
      await launch('restore');
      await p.waitForFunction(()=>document.querySelectorAll('[role=tab]').length===5,{},{timeout:20000});
      assert.equal(q.consents.length,1);assert.equal(q.consents[0].length,5);
      const names=await allTabNames();
      for(const name of [path.basename(a),path.basename(b),path.basename(c),uid1,uid2])assert.ok(names.includes(name),name);
      await clickTab(path.basename(a));await readText(ma);
      assert.equal(files.fileKey(q.tabs.find(t=>t.id===aid).path),files.fileKey(a));
      assert.ok((q.tabs.find(t=>t.id===aid)).dirty);
      await clickTab(path.basename(b));await readText(mb);
      assert.equal(q.tabs.find(t=>t.id===bid).path,null,'detached B cannot write changed source');
      await clickTab(uid1);await readText(mu1);await clickTab(uid2);await readText(mu2);
      await clickTab(path.basename(c));await readText(mc);
      assert.equal(files.fileKey(q.tabs.find(t=>t.name===path.basename(c)).path),files.fileKey(c));
      assert.deepEqual(fs.readFileSync(a),baseA);assert.deepEqual(fs.readFileSync(b),changedB);assert.deepEqual(fs.readFileSync(c),baseC);
      await snap('03-five-recovered-tabs.png');
      return {recovered:5,changedBDetached:true,allDirty:q.tabs.every(t=>t.dirty)};
    });
    await step('Save A normally and detached B through Save As; clear only those drafts; confirm close one untitled only',async()=>{
      await clickTab(path.basename(a));await clickControl(p,'save');
      await p.waitForFunction(()=>document.querySelector('#dirty-dot')?.hidden);
      await waitDisk(ds=>ds.length===4&&!marker(ma),'A saved/cleared');
      assert.deepEqual(fs.readFileSync(a),markdownBytes(sourceA+'\n'+ma,{bom:true,eol:'\r\n'}));
      await clickTab(path.basename(b));await clickControl(p,'save');await awaitTab(path.basename(target));
      await waitDisk(ds=>ds.length===3&&!marker(mb),'B detached saved/cleared');
      assert.deepEqual(fs.readFileSync(target),files.encodeDocument(sourceB+'\n'+mb,{bom:true,encoding:'utf16be',eol:'\r\n'}));
      assert.deepEqual(fs.readFileSync(b),changedB);
      assert.deepEqual(q.saveCalls.map(x=>[x.method,x.tabId]),[['saveFile',aid],['saveAs',bid]]);
      await clickTab(uid2);await readText(mu2);
      q.discard=true;await p.getByRole('button',{name:'关闭 '+uid1+'（未保存）',exact:true}).click();
      await p.waitForFunction(()=>document.querySelectorAll('[role=tab]').length===4);
      await waitDisk(ds=>ds.length===2&&!marker(mu1)&&marker(mu2)&&marker(mc),'only untitled 1 cleared');
      assert.equal(q.discardCalls.at(-1),u1id);await readText(mu2);
      await snap('04-saved-targeted-close.png');
      await closeCtx();
      return {A:fs.statSync(a).size,B:fs.statSync(target).size,remaining:2};
    });
    await step('next restart Discard clears remaining drafts deliberately and recent saved files remain openable',async()=>{
      await launch('discard');
      assert.equal(q.consents.length,1);assert.equal(q.consents[0].length,2);
      await waitDisk(ds=>ds.length===0,'explicit discard');
      await clickControl(p,'recent');
      await p.getByRole('button',{name:path.basename(target),exact:true}).click();await awaitTab(path.basename(target));await readText(mb);
      assert.equal(await appTabs().count(),1);assert.equal(await p.getByRole('tab').count(),0);
      assert.ok(await p.locator('#dirty-dot').isHidden());
      assert.deepEqual(fs.readFileSync(b),changedB);
      assert.deepEqual(remote,[]);assert.deepEqual(errors,[]);
      return {remoteRequests:0,rendererErrors:0};
    });
  }catch(e){
    console.error('FAIL',String(e.message||e).slice(0,1500));try{if(p)await snap('failure.png');}catch{}
    process.exitCode=1;
  }finally{
    await browser?.close().catch(()=>{});
    fs.writeFileSync(path.join(s.outputDir,'multi-tab-report.json'),JSON.stringify({results,errors,remote},null,2),'utf8');
    console.log('Multi-tab QA',results.filter(x=>x.status==='pass').length+' pass / '+results.filter(x=>x.status==='fail').length+' fail',s.outputDir);
  }
})();
