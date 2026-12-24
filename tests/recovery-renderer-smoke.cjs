'use strict';
const {clickControl}=require('./ui-controls.cjs');
// P1 renderer/native session-layer integration in a fresh headless browser:
// real SessionState/file-utils, but explicit mocked dialog choices + IPC bridge.
// Synthetic data only; never access a real userData directory or user document.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright-core');
const { createSandbox, markdownBytes, root } = require('./fixture-helpers.cjs');
const files = require('../src/main/file-utils.cjs');
const { SessionState, STATE_NAME } = require('../src/main/session-state.cjs');

const s=createSandbox();
const profile=s.profileDir;
const sourceA='# 中文恢复样例\n\n保持原始 **Markdown** 与 `code`。\n';
const sourceB='# 最近打开 B\n\n另一份独立合成文档。\n';
const a=s.file, b=path.join(s.docDir,'最近打开 B.md'), target=path.join(s.outputDir,'另存恢复中文.md');
const initialA=markdownBytes(sourceA,{bom:true,eol:'\r\n'});
const initialB=markdownBytes(sourceB);
fs.writeFileSync(a,initialA);fs.writeFileSync(b,initialB);
const marker='恢复测试-中文-未保存-123';
const expected=sourceA+'\n'+marker;
const external=markdownBytes('# 外部编辑，请勿覆盖\n');
const exe=process.env.QA_CHROMIUM_EXE||['/usr/bin/chromium','/usr/bin/google-chrome','C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe']
  .find(f=>fs.existsSync(f));
const stateFile=path.join(profile,STATE_NAME);
const results=[], errors=[], remote=[];
let browser, current, p;
function diskState(){return JSON.parse(fs.readFileSync(stateFile,'utf8'));}
async function step(name,fn){
  const t=Date.now();
  try{
    const detail=await fn();results.push({name,status:'pass',elapsedMs:Date.now()-t,detail});console.log('PASS',name,JSON.stringify(detail||{}));
  }catch(error){results.push({name,status:'fail',error:String(error?.message||error).slice(0,1200)});throw error;}
}
async function session(choice, selected=a){
  const state=new SessionState(profile);
  const context=await browser.newContext({offline:true,viewport:{width:1366,height:850}});
  const opened=new Map();
  const q={state,selected,active:null,choice,choices:[],saveCalls:[],calls:[],context};
  async function load(record){
    if(!record)return null;
    opened.set(files.fileKey(record.path),record);
    await state.rememberRecent(record.path);
    return files.toFileInfo(record);
  }
  await context.exposeFunction('__qaNative',async (method,args)=>{
    q.calls.push(method);
    switch(method){
      case 'openFile':return load(await files.readDocument(q.selected));
      case 'openRecent':return load(await state.openRecent(args));
      case 'listRecent':return state.listRecent();
      case 'recoverDraft':{
        const recovered=await state.recoverDraft(meta=>{
          q.choices.push(meta);return q.choice;
        });
        if(recovered?.record)opened.set(files.fileKey(recovered.record.path),recovered.record);
        return recovered?.info||null;
      }
      case 'saveDraft':return state.saveDraft(args,args.path===null?null:opened.get(files.fileKey(args.path)));
      case 'readAsset':return files.readLocalAsset(opened.get(files.fileKey(args.docPath)),args.relativePath);
      case 'setDocumentState':q.active=args;return true;
      case 'clearDraft':return state.clearDraft({cleanCurrent:q.active&&!q.active.dirty?q.active:null});
      case 'confirmDiscard':return false; // no implicit discard in test
      case 'saveFile':q.saveCalls.push({method,args});throw Error('Unexpected direct-source save');
      case 'saveAs':{
        q.saveCalls.push({method,args});
        assert.equal(args.path,null,'detached recovery must use Save As');
        assert.equal(args.sourcePath,null,'conflict cannot authorize source');
        const ticket=await state.captureClear();
        assert.ok(!fs.existsSync(target),'test destination must be new');
        await files.atomicWrite(target,files.encodeDocument(args.text,args),{exists:false});
        const newRecord=await files.readDocument(target);
        const info=await load(newRecord);
        await state.grantClear(ticket);
        return info;
      }
      default:throw Error('Unexpected test bridge method '+method);
    }
  });
  await context.addInitScript(()=>{
    window.__qaRecoverDone=false;
    const invoke=(method,args)=>window.__qaNative(method,args);
    window.markdownNative={
      openFile:()=>invoke('openFile'),
      openRecent:path=>invoke('openRecent',path),listRecent:()=>invoke('listRecent'),
      recoverDraft:async()=>{try{return await invoke('recoverDraft');}finally{window.__qaRecoverDone=true;}},
      saveDraft:d=>invoke('saveDraft',d),clearDraft:()=>invoke('clearDraft'),
      readAsset:x=>invoke('readAsset',x),setDocumentState:x=>invoke('setDocumentState',x),
      confirmDiscard:()=>invoke('confirmDiscard'),onMenuAction:()=>{},
      saveFile:x=>invoke('saveFile',x),saveAs:x=>invoke('saveAs',x)
    };
  });
  const page=await context.newPage();
  page.on('pageerror',e=>errors.push(e.message));
  page.on('request',r=>{if(/^https?:/i.test(r.url()))remote.push(r.url());});
  await page.goto(pathToFileURL(path.join(root,'dist/index.html')).href);
  await page.waitForFunction(()=>window.__qaRecoverDone&&!!document.querySelector('.cm-content[contenteditable=true]'),{},{timeout:20000});
  await clickControl(page,'mode-split');
  q.page=page;
  current=q;p=page;
  return q;
}
async function closeSession(){await current.context.close();current=null;p=null;}
async function openSelected(filename,text){
  current.selected=filename;
  await clickControl(p,'open');
  await p.waitForFunction(name=>document.querySelector('#file-name')?.textContent===name,path.basename(filename));
  await waitReading(text);
}
async function waitReading(str){
  await p.waitForFunction(value=>document.querySelector('.reading-content')?.textContent.includes(value),str,{timeout:15000});
}
async function append(str){
  const cm=p.locator('.cm-content[contenteditable=true]').first();
  await cm.click();await p.keyboard.press('Control+End');await p.keyboard.press('Enter');await p.keyboard.insertText(str);
  await waitReading(str);
}
async function waitDraft(status){
  await p.waitForFunction(value=>document.querySelector('#draft-state')?.textContent.includes(value),status,{timeout:12000});
}
async function recentOpen(filename,needle){
  await clickControl(p,'recent');
  const name=path.basename(filename);
  await p.getByRole('button',{name,exact:true}).click();
  await p.waitForFunction(n=>document.querySelector('#file-name')?.textContent===n,name);
  await waitReading(needle);
}
async function snap(name){await p.screenshot({path:path.join(s.outputDir,name)});}

(async()=>{
  try{
    console.log('Recovery renderer smoke (Chromium + real file/session layer; IPC dialogs mocked)',s.outputDir);
    assert.ok(exe&&fs.existsSync(exe),'installed Chrome or QA_CHROMIUM_EXE required');
    browser=await chromium.launch({executablePath:exe,headless:true,args:['--disable-gpu']});
    await step('user edits file; local recovery snapshot durable without editing source; MRU order',async()=>{
      await session('unexpected',b);
      assert.equal(current.choices.length,0);
      await openSelected(b,'最近打开 B');
      await openSelected(a,'中文恢复样例');
      await append(marker);
      await waitDraft('恢复草稿已保护');
      const data=diskState();
      assert.equal(data.draft.text,expected);
      assert.equal(data.draft.name,path.basename(a));
      assert.equal(data.draft.bom,true);assert.equal(data.draft.eol,'\r\n');
      assert.deepEqual(data.recent.map(x=>x.name),[path.basename(a),path.basename(b)]);
      assert.deepEqual(fs.readFileSync(a),initialA);
      assert.ok(await p.locator('#dirty-dot').isVisible());
      await snap('01-protected-draft.png');
      await closeSession(); // Simulated crash/restart (no normal close prompt).
      return {draftChars:data.draft.text.length,sourceUnchanged:true,recent:data.recent.map(x=>x.name)};
    });
    await step('startup Later choice preserves earlier draft even after opening/editing another recent file',async()=>{
      await session('later');
      assert.equal(current.choices.length,1,'only one consent prompt');
      assert.equal(current.choices[0].name,path.basename(a));
      assert.deepEqual(Object.keys(current.choices[0]).sort(),['name','updatedAt']);
      assert.ok(!(await p.locator('.reading-content').textContent()).includes(marker),'Later does not restore');
      await recentOpen(b,'最近打开 B');
      await append('第二份未保存内容');
      await waitDraft('未能保护草稿');
      assert.equal(diskState().draft.text,expected,'pending old draft is not overwritten');
      assert.deepEqual(fs.readFileSync(b),initialB);
      assert.equal(diskState().recent[0].name,path.basename(b));
      await snap('02-later-draft-protected.png');
      await closeSession();
    });
    await step('explicit Restore returns original matching source + dirty editor, no implicit save',async()=>{
      await session('restore');
      await waitReading(marker);
      assert.equal(await p.locator('#file-name').textContent(),path.basename(a));
      assert.ok(await p.locator('#dirty-dot').isVisible());
      assert.equal(current.active.path,(await files.readDocument(a)).path);
      assert.equal(current.active.dirty,true);
      assert.deepEqual(fs.readFileSync(a),initialA);
      assert.equal(diskState().draft.text,expected,'restoring alone does not clear durable draft');
      assert.equal(current.saveCalls.length,0);
      await snap('03-restored-matching.png');
      await closeSession();
    });
    await step('external source changed, Restore detaches and Save routes to new chosen file only',async()=>{
      fs.writeFileSync(a,external);
      await session('restore');
      await waitReading(marker);
      await p.waitForFunction(()=>document.querySelector('#status')?.textContent.includes('原文件已变化')||document.querySelector('#draft-state')?.textContent.includes('已恢复草稿'));
      assert.equal(current.active.path,null);
      assert.ok(await p.locator('#dirty-dot').isVisible());
      // Optional live editing is a view only: toggles must preserve dirty status/source.
      if(await p.getByTestId('mode-live').count()){
        await clickControl(p,'mode-live');
        await p.waitForFunction(()=>document.querySelector('#workspace')?.dataset.mode==='live');
        await clickControl(p,'mode-split');
      }
      assert.equal(current.active.path,null);
      await snap('04-restored-detached.png');
      await clickControl(p,'save');
      await p.waitForFunction(name=>document.querySelector('#file-name')?.textContent===name,path.basename(target));
      await p.waitForFunction(()=>document.querySelector('#dirty-dot')?.hidden);
      // Draft clear is async, wait for actual persistent state, not UI only.
      const deadline=Date.now()+8000;
      while(diskState().draft!==null&&Date.now()<deadline)await new Promise(r=>setTimeout(r,80));
      assert.equal(diskState().draft,null,'clear occurs only after successful new-file save');
      assert.equal(current.saveCalls.length,1);assert.equal(current.saveCalls[0].method,'saveAs');
      assert.deepEqual(fs.readFileSync(target),markdownBytes(expected,{bom:true,eol:'\r\n'}));
      assert.deepEqual(fs.readFileSync(a),external);
      assert.equal(diskState().recent[0].name,path.basename(target));
      await snap('05-saved-detached.png');
      await closeSession();
    });
    await step('clean restart has no recovery prompt; recent saved copy opens byte-for-byte',async()=>{
      await session('unexpected');
      assert.equal(current.choices.length,0);
      await recentOpen(target,marker);
      assert.equal(await p.locator('#file-name').textContent(),path.basename(target));
      assert.ok(await p.locator('#dirty-dot').isHidden());
      assert.deepEqual(fs.readFileSync(target),markdownBytes(expected,{bom:true,eol:'\r\n'}));
      assert.deepEqual(remote,[]);assert.deepEqual(errors,[]);
      return {remoteRequests:remote.length,rendererErrors:errors.length,bytes:fs.statSync(target).size};
    });
  }catch(error){console.error('FAIL',String(error.message||error).slice(0,1200));try{if(p)await snap('failure.png');}catch{};process.exitCode=1;}
  finally{
    await browser?.close().catch(()=>{});
    fs.writeFileSync(path.join(s.outputDir,'recovery-renderer-report.json'),JSON.stringify({results,errors,remote},null,2));
    console.log('Recovery renderer QA',results.filter(x=>x.status==='pass').length+' pass / '+results.filter(x=>x.status==='fail').length+' fail',s.outputDir);
  }
})();
