'use strict';
// Real Electron entry-point test. All files are synthetic and isolated in a new temp folder.
// Run: node tests/smoke.cjs [--packed "path/to/Markdown Studio.exe"] [--skip-long]
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { root, BOM, normalize, markdownBytes, createSandbox } = require('./fixture-helpers.cjs');

const args = process.argv.slice(2);
const packedIndex = args.indexOf('--packed');
const packedExe = packedIndex !== -1 ? path.resolve(args[packedIndex + 1] || '') : null;
const skipLong = args.includes('--skip-long');
const sandbox = createSandbox();
const results = [];
const requestUrls = [];
const pageErrors = [];
const consoleErrors = [];
const log = (message) => console.log(message);
let app, page, originalInfo, currentDoc = sandbox.file, expectedText = sandbox.source;

async function step(name, func, { essential = false } = {}) {
  const started = performance.now();
  try {
    const detail = await func();
    const result = { name, status:'pass', elapsedMs:Math.round(performance.now()-started), detail };
    results.push(result);
    log('PASS ' + name + ' (' + result.elapsedMs + ' ms)' + (detail ? ' — ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : ''));
    return true;
  } catch (error) {
    const result = { name, status:'fail', elapsedMs:Math.round(performance.now()-started), error:String(error?.message || error) };
    results.push(result);
    log('FAIL ' + name + ' — ' + result.error);
    if (essential) throw new Error('Essential step failed: ' + name + ': ' + result.error);
    return false;
  }
}
async function setDialog(patch) {
  await app.evaluate((_electron, qaPatch) => Object.assign(globalThis.__markdownQA, qaPatch), patch);
}
async function nativeCall(method, arg) {
  return page.evaluate(({method,arg}) => {
    const n = window.markdownNative;
    if (!n || typeof n[method] !== 'function') throw new Error('Missing native bridge: '+method);
    return arg === undefined ? n[method]() : n[method](arg);
  }, {method,arg});
}
function reading() {
  return page.locator('.reading-content').first();
}
async function waitForText(needle, timeout = 25000) {
  await page.waitForFunction((value)=>{
    const el=document.querySelector('.reading-content');
    return !!el && el.textContent.includes(value);
  }, needle, {timeout});
}
async function waitForAbsent(needle, timeout = 15000) {
  await page.waitForFunction((value)=>{
    const el=document.querySelector('.reading-content');
    return !!el && !el.textContent.includes(value);
  }, needle, {timeout});
}
async function waitFile(p, predicate, timeout=30000) {
  const deadline = Date.now()+timeout;
  let last;
  while (Date.now()<deadline) {
    try { last=fs.readFileSync(p); if(predicate(last))return last; } catch (_) {}
    await new Promise(resolve=>setTimeout(resolve,120));
  }
  throw new Error('File failed expected postcondition: '+path.basename(p)+' ('+(last?.length||0)+' bytes)');
}
function regularButton(id) {
  return page.getByTestId(id);
}
async function action(id, {allowDisabled=false}={}) {
  // The app/toolbars intentionally expose stable data-testid hooks; optional ID fallbacks
  // make it easier to diagnose a renamed hook without fuzzy clicking unrelated UI.
  const alternatives = {
    open: ['open','open-file','btn-open'],
    save: ['save','save-file','btn-save'],
    'save-as':['save-as','saveAs','btn-save-as'],
    'mode-editor':['mode-editor','mode-source','editor-mode'],
    'mode-split':['mode-split','split-mode'],
    'mode-reading':['mode-reading','mode-preview','reading-mode'],
    'export-html':['export-html','exportHtml','btn-export-html'],
    'export-pdf':['export-pdf','exportPdf','btn-export-pdf'],
  }[id] || [id];
  for(const name of alternatives) {
    for(const candidate of [regularButton(name),page.locator('#'+name)]) {
      const n=await candidate.count();
      if (!n) continue;
      for(let i=0;i<n;i++) {
        const a=candidate.nth(i);
        if (!(await a.isVisible())) continue;
        if (allowDisabled && !(await a.isEnabled())) return false;
        // Several app builds open a menu for export. Direct hook is the expected contract.
        await a.click({timeout:8000});
        return true;
      }
    }
  }
  throw new Error('Missing visible application action: '+id+'; add a data-testid hook');
}
async function openDoc(file, needle) {
  await setDialog({openPath:file});
  await action('open');
  try {
    await page.waitForFunction(name=>document.querySelector('[data-testid=file-name]')?.textContent===name,path.basename(file),{timeout:15000});
  } catch (err) {
    const state=await page.evaluate(()=>({name:document.querySelector('#file-name')?.textContent,status:document.querySelector('#status')?.textContent,title:document.title}));
    const dialogs=await app.evaluate(()=>({openCalls:globalThis.__markdownQA.openCalls,dialogMessages:globalThis.__markdownQA.dialogMessages}));
    await screenshot('open-failure.png');
    throw Error(err.message+' open='+JSON.stringify({state,dialogs,expected:path.basename(file)}));
  }
  await waitForText(needle);
  currentDoc=file;
}
async function screenshot(name) {
  await page.screenshot({path:path.join(sandbox.outputDir,name),timeout:15000});
}
async function editor() {
  const el=page.locator('.cm-content[contenteditable=true]').first();
  await el.waitFor({state:'visible',timeout:15000});
  return el;
}
async function setWindowSize(width, height) {
  return app.evaluate(({BrowserWindow},size)=>{
    const w=BrowserWindow.getAllWindows().find(w=>w.isVisible());
    if(!w)throw new Error('No visible application window');
    if(w.isMaximized())w.unmaximize();
    w.setSize(size.width,size.height,false);
    return w.getSize();
  },{width,height});
}
async function secureDom() {
  return page.evaluate(()=>{
    const host=document.querySelector('.reading-content');
    if(!host)throw new Error('Preview container missing');
    const dangerous=[];
    for(const el of host.querySelectorAll('*')){
      const tag=el.tagName.toLowerCase();
      if(['script','iframe','object','embed'].includes(tag))dangerous.push(tag);
      for(const a of el.attributes){
        const name=a.name.toLowerCase();
        const value=a.value.trim().toLowerCase();
        if(name.startsWith('on'))dangerous.push(name);
        if(['href','xlink:href','src','srcdoc'].includes(name) &&
          /^(javascript|vbscript|file):/.test(value)) dangerous.push(name+'='+value);
        if(['src','poster'].includes(name) && /^https?:/.test(value)) dangerous.push('remote '+name);
      }
    }
    return {
      scriptExecuted:!!window.__QA_SCRIPT_EXECUTED__,
      eventExecuted:!!window.__QA_EVENT_EXECUTED__,
      dangerous,
      requireType:typeof window.require
    };
  });
}
async function verifyHtml(html) {
  assert.match(html, /<table\b/i, 'table included');
  assert.match(html, /<svg\b/i, 'diagram embedded');
  assert.match(html, /TAIL-VALID-2026/, 'error diagram did not drop trailing content');
  assert.match(html, /data:image\/png;base64,/i, 'local image embedded');
  assert.doesNotMatch(html, /<script\b/i, 'script tag cannot appear');
  assert.doesNotMatch(html, /<(?:iframe|object|embed)\b/i, 'embedded active content removed');
  // Raw HTML is intentionally escaped and displayed verbatim. Regex against the
  // entire document falsely finds onerror= within safe literal text. Check actual DOM attributes.
  const active=await page.evaluate(source=>{
    const parsed=new DOMParser().parseFromString(source,'text/html');
    const found=[];
    for(const node of parsed.querySelectorAll('*')){
      if(['script','iframe','object','embed'].includes(node.localName.toLowerCase()))found.push(node.localName);
      for(const attr of node.attributes){
        if(/^on/i.test(attr.name))found.push(node.localName+'@'+attr.name);
        if(['href','xlink:href','src','srcdoc'].includes(attr.name.toLowerCase())&&/^(javascript|vbscript|file):/i.test(attr.value.trim()))found.push(node.localName+'@'+attr.name+' unsafe URI');
      }
    }
    return found;
  },html);
  assert.deepEqual(active,[],'actual executable element/attribute or unsafe URI');
  assert.doesNotMatch(html, /<(?:img|image|source|link)\b[^>]*(?:src|href)\s*=\s*["']\s*https?:/i, 'no remote resource dependency');
}
async function clipboardProbe() {
  // Never modify the user's real system clipboard: patched clipboard methods
  // record only payload validity inside the test process.
  const png=fs.readFileSync(sandbox.image).toString('base64');
  const result=await nativeCall('copyPng',{dataUrl:'data:image/png;base64,'+png});
  assert.equal(result,true,'copyPng return status');
  const persisted=await app.evaluate(()=>globalThis.__markdownQA.clipboardImage);
  assert.equal(persisted?.width,96);
  assert.equal(persisted?.height,64);
  const ok=await nativeCall('copyText','QA 测试剪贴板');
  assert.equal(ok,true);
  const text=await app.evaluate(()=>globalThis.__markdownQA.clipboardText);
  assert.equal(text,'QA 测试剪贴板');
}
async function main(){
  log('QA temporary files: '+sandbox.dir);
  log('Application: '+(packedExe||root));
  let initialOpenOk=false;
  await step('launch actual Electron application with separate test profile',async()=>{
    const {_electron}=require('playwright-core');
    const exe=packedExe||require('electron');
    assert.ok(typeof exe==='string'&&fs.statSync(exe).isFile(),'Electron executable found');
    if(!packedExe)assert.ok(fs.existsSync(path.join(root,'dist','index.html')),'run npm run build first');
    app=await _electron.launch({
      executablePath:exe,
      args:packedExe?['--disable-gpu']:['--disable-gpu',root],
      cwd:root,
      env:{...process.env,MARKDOWN_STUDIO_USER_DATA:sandbox.profileDir},
      timeout:60000
    });
    // All dialog and clipboard overrides belong to this separately launched process.
    await app.evaluate(({app,dialog,clipboard},cfg)=>{
      globalThis.__markdownQA={...cfg,openCalls:0,saveCalls:0,dialogMessages:[]};
      dialog.showOpenDialog=async function(){
        const q=globalThis.__markdownQA;q.openCalls++;return {canceled:false,filePaths:[q.openPath]};
      };
      dialog.showSaveDialog=async function(){
        const q=globalThis.__markdownQA;q.saveCalls++;return {canceled:false,filePath:q.savePath};
      };
      dialog.showMessageBox=async function(...a){
        const q=globalThis.__markdownQA;const opts=a.find(x=>x && Array.isArray(x.buttons))||{};
        q.dialogMessages.push({message:opts.message,buttons:opts.buttons});
        // For conflict/overwrite/unsaved prompts choose the explicit cancel button if one exists.
        const i=(opts.buttons||[]).findIndex(s=>/cancel|取消|返回/i.test(s));
        return {response:i>=0?i:0,checkboxChecked:false};
      };
      clipboard.writeImage=(img)=>{globalThis.__markdownQA.clipboardImage=img.getSize();};
      clipboard.writeText=(v)=>{globalThis.__markdownQA.clipboardText=v;};
      return app.getPath('userData');
    },{openPath:sandbox.file,savePath:path.join(sandbox.outputDir,'初始输出.md')});
    page=await app.firstWindow({timeout:60000});
    page.on('request',r=>requestUrls.push(r.url()));
    page.on('pageerror',e=>pageErrors.push(e.message));
    page.on('console',msg=>{if(msg.type()==='error')consoleErrors.push(msg.text());});
    // Preload bridge precedes renderer script; don't click visible HTML before the app binds events.
    await page.waitForFunction(()=>!!window.markdownNative&&!!document.querySelector('.cm-content[contenteditable=true]')&&document.querySelector('.reading-content h1')?.textContent,{},{timeout:30000});
    const profile=await app.evaluate(({app})=>app.getPath('userData'));
    assert.equal(path.resolve(profile).toLowerCase(),path.resolve(sandbox.profileDir).toLowerCase(),'isolated userData required');
    return {profile};
  },{essential:true});
  await step('BrowserWindow security preferences and restricted API',async()=>{
    const prefs=await app.evaluate(({BrowserWindow})=>{
      const w=BrowserWindow.getAllWindows()[0];
      const p=w.webContents.getLastWebPreferences();
      return {nodeIntegration:p.nodeIntegration,contextIsolation:p.contextIsolation,sandbox:p.sandbox};
    });
    assert.equal(prefs.nodeIntegration,false);
    assert.equal(prefs.contextIsolation,true);
    assert.equal(prefs.sandbox,true);
    const types=await page.evaluate(()=>({require:typeof window.require,process:typeof window.process,bridge:typeof window.markdownNative}));
    assert.equal(types.require,'undefined');
    assert.equal(types.bridge,'object');
    return prefs;
  });
  await step('native open reports BOM, CRLF, name and content',async()=>{
    originalInfo=await nativeCall('openFile');
    assert.ok(originalInfo, 'file selected');
    assert.equal(path.resolve(originalInfo.path).toLowerCase(),path.resolve(sandbox.file).toLowerCase());
    assert.equal(originalInfo.bom,true);
    assert.equal(originalInfo.eol,'\r\n');
    assert.equal(normalize(originalInfo.text),sandbox.source);
    assert.ok(Number.isFinite(originalInfo.mtimeMs));
    return {bom:originalInfo.bom,eol:'CRLF',characters:originalInfo.text.length};
  },{essential:true});
  await step('unchanged save preserves exact original bytes',async()=>{
    await nativeCall('saveFile',{path:originalInfo.path,text:originalInfo.text,bom:originalInfo.bom,eol:originalInfo.eol,mtimeMs:originalInfo.mtimeMs});
    assert.deepEqual(fs.readFileSync(sandbox.file),sandbox.original);
  });
  initialOpenOk=await step('open fixture using actual app UI and wait for rendering',async()=>{
    await openDoc(sandbox.file,'TAIL-VALID-2026');
    assert.ok(await reading().count());
  },{essential:true});
  await step('tables, code, math, headings and correct diagrams rendered; failed diagram is isolated',async()=>{
    const r=reading();
    assert.ok(await r.locator('table').count()>=1, 'at least one table');
    assert.ok(await r.locator('pre code').count()>=1, 'code block');
    assert.ok(await r.locator('.katex').count()>=1, 'KaTeX rendered');
    await page.waitForFunction(()=>document.querySelectorAll('.reading-content .diagram[data-diagram] svg').length>=2,{},{timeout:30000});
    const duplicateIds=await r.locator('h3').evaluateAll(es=>es.filter(e=>e.textContent.trim()==='重复标题').map(e=>e.id));
    assert.equal(duplicateIds.length,2);
    assert.ok(duplicateIds.every(Boolean),'heading anchors are defined');
    assert.equal(new Set(duplicateIds).size,2,'duplicated heading id collision');
    await waitForText('TAIL-VALID-2026');
    await waitForText('最后一节');
    await screenshot('01-preview-split.png');
    return {diagramSvgs:await r.locator('.diagram[data-diagram] svg').count(), duplicateIds};
  });
  await step('diagram fit/original, zoom and real toolbar copy actions',async()=>{
    await action('mode-reading');
    const graph=reading().locator('.diagram[data-diagram]').filter({has:page.locator('svg')}).first();
    await graph.waitFor({state:'visible',timeout:10000});
    await graph.hover();
    const button=(id)=>graph.locator('[data-mds-action="'+id+'"]').first();
    await button('original').click();
    assert.equal(await button('original').getAttribute('aria-pressed'),'true');
    await button('fit').click();
    assert.equal(await button('fit').getAttribute('aria-pressed'),'true');
    await button('zoom').click();
    const dialog=page.locator('.mds-zoom-dialog');
    await dialog.waitFor({state:'visible',timeout:10000});
    await page.waitForFunction(()=>{
      const img=document.querySelector('.mds-zoom-dialog img');
      return img?.complete && img.naturalWidth>0 && img.naturalHeight>0;
    }, {}, {timeout:10000});
    await screenshot('02b-zoom.png');
    await dialog.locator('[data-mds-action="close"]').click();
    await dialog.waitFor({state:'hidden',timeout:10000});
    await setDialog({clipboardText:null,clipboardImage:null});
    await button('svg').click();
    const deadline=Date.now()+10000;
    let svg='';
    while(Date.now()<deadline){
      svg=await app.evaluate(()=>globalThis.__markdownQA.clipboardText);
      if(svg)break;
      await page.waitForTimeout(100);
    }
    assert.match(svg,/^<svg[\s>]/,'real SVG copied through toolbar');
    await button('png').click();
    let image;
    const pngDeadline=Date.now()+15000;
    while(Date.now()<pngDeadline){
      image=await app.evaluate(()=>globalThis.__markdownQA.clipboardImage);
      if(image)break;
      await page.waitForTimeout(100);
    }
    assert.ok(image?.width>32&&image?.height>32,'real rendered PNG copied through toolbar');
    await action('mode-split');
    return image;
  });
  await step('relative Unicode image loads offline and out-of-root asset reads blocked',async()=>{
    const img=reading().locator('img[alt="合成测试图"]').first();
    await img.waitFor({state:'attached',timeout:15000});
    await page.waitForFunction(()=>{
      const e=document.querySelector('.reading-content img[alt="合成测试图"]');
      return e?.complete && e.naturalWidth===96 && e.naturalHeight===64;
    },{},{timeout:15000});
    const src=await img.getAttribute('src');
    assert.match(src,/^data:image\/png;base64,/i);
    const data=await nativeCall('readAsset',{docPath:sandbox.file,relativePath:'assets/测试图.png'});
    assert.match(data,/^data:image\/png;base64,/i);
    for(const p of ['../outside-qa.png','%2e%2e/outside-qa.png','https://example.invalid/no.png']){
      let answer;
      try{answer=await nativeCall('readAsset',{docPath:sandbox.file,relativePath:p});}
      catch(_){continue;}
      assert.equal(answer,null,'unsafe asset path: '+p);
    }
  });
  await step('raw HTML/unsafe URIs/remote images do not execute in real renderer',async()=>{
    const sec=await secureDom();
    assert.equal(sec.scriptExecuted,false);
    assert.equal(sec.eventExecuted,false);
    assert.deepEqual(sec.dangerous,[]);
    assert.equal(requestUrls.filter(x=>/^https?:/i.test(x)).length,0,'preview must make no remote request');
  });
  await step('reading mode and responsive width fit at two actual window sizes',async()=>{
    await action('mode-reading');
    const measures=[];
    for(const w of [1366,920]){
      const actual=await setWindowSize(w,850);
      await page.waitForTimeout(350);
      const result=await page.evaluate(()=>{
        const h=document.documentElement;
        const r=document.querySelector('.reading-content');
        const rect=r.getBoundingClientRect();
        return {viewport:innerWidth,pageWidth:h.scrollWidth,
          contentWidth:Math.round(rect.width),contentScrollWidth:r.scrollWidth,
          bodyWidth:document.body.scrollWidth,diagrams:[...r.querySelectorAll('.diagram[data-diagram]')].map(e=>{
            const a=e.getBoundingClientRect();return {width:Math.round(a.width),right:Math.round(a.right)};
          })};
      });
      assert.ok(result.pageWidth<=result.viewport+2,'document horizontal overflow');
      assert.ok(result.bodyWidth<=result.viewport+2,'body horizontal overflow');
      assert.ok(result.diagrams.every(d=>d.right<=result.viewport+2),'diagram escapes viewport');
      measures.push({requested:w,actual,...result});
      await screenshot('02-reading-'+w+'.png');
    }
    await setWindowSize(1366,850);
    await action('mode-editor');
    await editor();
    await action('mode-split');
    return measures;
  });
  const marker='QA 中文编辑完整性-2026';
  // A single keyboard.insertText with leading newlines is browser-dependent.
  // Enter and a separate single-line insertion exercise the actual editor without ambiguous paste normalization.
  const appended='\n## '+marker;
  await step('Chinese text input, editor undo and redo keep preview in sync',async()=>{
    await action('mode-split');
    const cm=await editor();
    await cm.click();
    await page.keyboard.press('Control+End');
    await page.keyboard.press('Enter');
    await page.keyboard.insertText('## '+marker);
    expectedText=sandbox.source+appended;
    await waitForText(marker);
    await page.keyboard.press('Control+z');
    await waitForAbsent(marker);
    await page.keyboard.press('Control+y');
    try{await waitForText(marker,3000);}
    catch(_){await page.keyboard.press('Control+Shift+z');await waitForText(marker);}
    await page.waitForFunction(()=>!document.querySelector('.reading-content .diagram-placeholder'),{},{timeout:15000});
    await screenshot('03-edited-split.png');
    const diagrams=await page.locator('.reading-content .diagram-error').allTextContents();
    assert.equal(diagrams.length,1,'only the intentionally invalid chart may fail: '+JSON.stringify(diagrams));
  });
  await step('UI save and save-as preserve BOM+CRLF, original Markdown syntax and Unicode',async()=>{
    await action('save');
    const expected=markdownBytes(expectedText,{bom:true,eol:'\r\n'});
    try {
      await waitFile(sandbox.file,b=>b.equals(expected),12000);
    } catch (error) {
      const actual=fs.readFileSync(sandbox.file);
      const a=actual.toString('utf8'), b=expected.toString('utf8');
      let i=0; while(i<a.length&&i<b.length&&a[i]===b[i])i++;
      fs.writeFileSync(path.join(sandbox.outputDir,'save-actual.md'),actual);
      fs.writeFileSync(path.join(sandbox.outputDir,'save-expected.md'),expected);
      throw new Error(error.message+'; first character diff '+i+' actual='+JSON.stringify(a.slice(Math.max(0,i-40),i+60))+' expected='+JSON.stringify(b.slice(Math.max(0,i-40),i+60))+'; status='+await page.locator('#status').textContent());
    }
    const renamed=path.join(sandbox.outputDir,'另存为 QA.md');
    await setDialog({savePath:renamed});
    await action('save-as');
    await waitFile(renamed,b=>b.equals(expected),12000);
    await page.waitForFunction(name=>document.querySelector('[data-testid=file-name]')?.textContent===name,path.basename(renamed),{timeout:15000});
    currentDoc=renamed;
    return {bytes:expected.length};
  });
  // Re-open original within the document folder (Save As may change local image base).
  await step('reopen original fixture and export HTML as a single offline file',async()=>{
    await openDoc(sandbox.file,marker);
    await page.waitForFunction(()=>document.querySelectorAll('.reading-content .diagram[data-diagram] svg').length>=2,{},{timeout:25000});
    const p=path.join(sandbox.outputDir,'文件导出 QA.html');
    await setDialog({savePath:p});
    await action('export-html');
    const buf=await waitFile(p,b=>b.length>1000,30000);
    await verifyHtml(buf.toString('utf8'));
    return {bytes:buf.length,filename:path.basename(p)};
  });
  await step('export PDF using real app entry point',async()=>{
    const p=path.join(sandbox.outputDir,'文件导出 QA.pdf');
    await setDialog({savePath:p});
    await action('export-pdf');
    const pdf=await waitFile(p,b=>b.length>1000&&b.subarray(0,5).toString()==='%PDF-',45000);
    assert.match(pdf.subarray(-500).toString('latin1'),/%%EOF/,'PDF end marker');
    return {bytes:pdf.length,filename:path.basename(p),visualReview:'manual pending'};
  });
  await step('clipboard native bridge accepts PNG and Unicode text without touching system clipboard',clipboardProbe);
  await step('native save refuses external file modification and unauthorized path',async()=>{
    await setDialog({openPath:sandbox.file});
    const info=await nativeCall('openFile');
    assert.ok(info);
    const ext=markdownBytes('# EXTERNAL-CHANGE-QA\n',{bom:true,eol:'\r\n'});
    fs.writeFileSync(sandbox.file,ext);
    // Explicit mtime update avoids a same-tick timestamp on file systems.
    const future=new Date(Math.max(Date.now()+5000,info.mtimeMs+5000));
    fs.utimesSync(sandbox.file,future,future);
    const conflict=await nativeCall('saveFile',{path:info.path,text:'# DO-NOT-OVERWRITE',bom:info.bom,eol:info.eol,mtimeMs:info.mtimeMs});
    assert.equal(conflict?.conflict,true);
    assert.deepEqual(fs.readFileSync(sandbox.file),ext);
    const old=fs.readFileSync(sandbox.unauthorizedFile);
    try{
      await nativeCall('saveFile',{path:sandbox.unauthorizedFile,text:'ILLEGAL CHANGE',bom:false,eol:'\n',mtimeMs:fs.statSync(sandbox.unauthorizedFile).mtimeMs});
    }catch(_){}
    assert.deepEqual(fs.readFileSync(sandbox.unauthorizedFile),old,'unauthorized file must never change');
  });
  await step('standalone hostile input fixture and LF preservation',async()=>{
    await openDoc(sandbox.lfFile,'SECURITY-TAIL-OK');
    const sec=await secureDom();
    assert.equal(sec.scriptExecuted,false);
    assert.equal(sec.eventExecuted,false);
    assert.deepEqual(sec.dangerous,[]);
    assert.equal(requestUrls.filter(x=>/^https?:/i.test(x)).length,0,'all preview operations offline');
    assert.deepEqual(fs.readFileSync(sandbox.lfFile),markdownBytes(sandbox.security));
    return {remoteRequests:requestUrls.filter(x=>/^https?:/i.test(x)).length};
  });
  if(skipLong){
    results.push({name:'long-document timing',status:'skipped',reason:'--skip-long'});
  }else{
    await step('155k-character real document open and post-edit responsiveness',async()=>{
      await action('mode-split');
      const t0=performance.now();
      await openDoc(sandbox.longFile,'QA-LONG-END-2026');
      const openMs=Math.round(performance.now()-t0);
      const cm=await editor();
      await cm.click();
      await page.keyboard.press('Control+End');
      const edit0=performance.now();
      await page.keyboard.insertText('\nQA-LONG-EDIT-DONE');
      await waitForText('QA-LONG-EDIT-DONE',12000);
      const editMs=Math.round(performance.now()-edit0);
      await action('save');
      await waitFile(sandbox.longFile,b=>normalize(b.toString('utf8')).endsWith('QA-LONG-EDIT-DONE'),12000);
      return {characters:sandbox.longText.length,openMs,editToPreviewMs:editMs};
    });
  }
  await step('no remote network requests or uncaught renderer errors',async()=>{
    assert.equal(requestUrls.filter(x=>/^https?:/i.test(x)).length,0);
    assert.deepEqual(pageErrors,[]);
    return {requests:requestUrls.length,consoleErrors:consoleErrors.length};
  });
}
(async()=>{
  try{await main();}
  catch(err){log('Stopped: '+err.message);}
  finally{
    if(app){
      try{await app.evaluate(({BrowserWindow,app})=>{
        // Test application only; bypass dirty UI prompts during QA teardown.
        for(const w of BrowserWindow.getAllWindows())w.destroy();
        app.exit(0);
      });}catch(_){}
      try{await app.close();}catch(_){}
    }
    const report={timestamp:new Date().toISOString(),destination:sandbox.dir,app:packedExe||root,
      results,remoteRequests:requestUrls.filter(x=>/^https?:/i.test(x)),pageErrors,consoleErrors};
    fs.writeFileSync(path.join(sandbox.outputDir,'qa-report.json'),JSON.stringify(report,null,2),'utf8');
    const pass=results.filter(r=>r.status==='pass').length;
    const fail=results.filter(r=>r.status==='fail').length;
    const skip=results.filter(r=>r.status==='skipped').length;
    log('QA summary '+pass+' pass / '+fail+' fail / '+skip+' skipped. '+sandbox.outputDir);
    process.exitCode=fail||pass===0?1:0;
  }
})();
