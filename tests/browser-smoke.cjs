'use strict';
// Actual compiled webview + actual compiled provider, with a deterministic
// VS Code API transport/model double. Native Extension Host QA is separate.
const assert=require('node:assert/strict');
const path=require('node:path');
const os=require('node:os');
const fs=require('node:fs/promises');
const Module=require('node:module');
const {chromium}=require('playwright-core');
const root=path.resolve(__dirname,'..');
const F='\x60\x60\x60';
const fixture=[
 '# Markdown Studio 即时编辑','','普通 **粗体** 与 '+String.fromCharCode(96)+'inline'+String.fromCharCode(96)+'、$x^2$。','',
 '| 项目 | 结果 |','| --- | --- |','| 表格 | old |','',
 F+'javascript','const title = "Hello Markdown";','console.log(title);',F,'',
 F+'mermaid','flowchart TD','  A[开始] --> B[结束]',F,'',
 '$$','x=1','$$','',
 '![本地图像](picture.png)','','![remote](https://example.invalid/p.png)','',
 '最后一行',''
].join('\n');
function signal(){const listeners=new Set();return{event(fn){listeners.add(fn);return{dispose(){listeners.delete(fn)}}},fire(x){for(const fn of [...listeners])fn(x)}}}
async function until(fn,label='asynchronous state',timeout=10000){
 const end=Date.now()+timeout;while(Date.now()<end){const value=await fn();if(value)return value;await new Promise(r=>setTimeout(r,25))}
 throw Error('Timed out: '+label);
}
async function makeHost(dir,page){
 const file=path.join(dir,'sample.md'),initial=fixture.replace(/\n/g,'\r\n');
 await fs.writeFile(file,Buffer.concat([Buffer.from([239,187,191]),Buffer.from(initial)]));
 await fs.writeFile(path.join(dir,'picture.png'),Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jQ3sAAAAASUVORK5CYII=','base64'));
 const change=signal(),save=signal(),incoming=signal(),close=signal(),drafts=[],clipboard=[],history=[],redo=[];
 let provider,applyDelay=0,recoverDelay=0,chosen=null,applyStarted=0,html='';
 class Uri{constructor(scheme,filename){this.scheme=scheme;this.fsPath=filename;this.path=filename;this.authority='';this.query='';this.fragment=''}
  static file(f){return new Uri('file',f)}static joinPath(u,...parts){return this.file(path.join(u.fsPath,...parts))}
  toString(){return this.scheme+':'+this.fsPath}}
 class Range{constructor(line,character,endLine,endCharacter){this.start={line,character};this.end={line:endLine,character:endCharacter}}}
 class WorkspaceEdit{entries=[];replace(uri,range,insert){this.entries.push({uri,range,insert})}}
 const doc={uri:Uri.file(file),version:1,isDirty:false,isClosed:false,eol:2,languageId:'markdown',text:initial,saved:initial,getText(){return this.text},
  async save(){this.saved=this.text;await fs.writeFile(file,Buffer.concat([Buffer.from([239,187,191]),Buffer.from(this.text)]));this.isDirty=false;save.fire(this);return true}};
 function external(next,{record=true}={}){
  if(doc.text===next)return;
  if(record){history.push(doc.text);redo.length=0}
  doc.text=next;doc.version++;doc.isDirty=next!==doc.saved;
  change.fire({document:doc,contentChanges:[{text:next}]});
 }
 function offset(p){const rows=doc.text.split('\r\n');let pos=p.character;assert(p.line<rows.length&&p.character<=rows[p.line].length);for(let i=0;i<p.line;i++)pos+=rows[i].length+2;return pos}
 const api={Uri,Range,WorkspaceEdit,EndOfLine:{LF:1,CRLF:2},ViewColumn:{Active:-1,Beside:-2},
  workspace:{textDocuments:[doc],onDidChangeTextDocument:change.event,onDidSaveTextDocument:save.event,
   async applyEdit(edit){const e=edit.entries[0];assert.equal(e.uri.fsPath,file);const ver=doc.version,a=offset(e.range.start),b=offset(e.range.end);
    const next=doc.text.slice(0,a)+e.insert+doc.text.slice(b);applyStarted++;if(applyDelay)await new Promise(r=>setTimeout(r,applyDelay));
    if(doc.version!==ver||doc.isClosed)return false;external(next);return true;},
   async openTextDocument({content,language}){assert.equal(language,'markdown');if(recoverDelay)await new Promise(r=>setTimeout(r,recoverDelay));const d={uri:new Uri('untitled','recovery'),getText:()=>content};drafts.push(d);return d;}},
  window:{registerCustomEditorProvider(id,p,o){assert.equal(id,'mds.editor');assert.equal(o.supportsMultipleEditorsPerDocument,false);provider=p;return{dispose(){}}},
   async showTextDocument(d){return{document:d}},async showSaveDialog(){return chosen?Uri.file(chosen):undefined},async showWarningMessage(){return '覆盖'},showInformationMessage(){return Promise.resolve()}},
  env:{clipboard:{async writeText(t){clipboard.push(t)}}},
  commands:{registerCommand(){return{dispose(){}}},async executeCommand(c){if(c==='undo'&&history.length){redo.push(doc.text);external(history.pop(),{record:false})}else if(c==='redo'&&redo.length){history.push(doc.text);external(redo.pop(),{record:false})}}}};
 const realLoad=Module._load;Module._load=function(id,...rest){return id==='vscode'?api:realLoad.call(this,id,...rest)};
 let ext;try{ext=require(path.join(root,'dist','extension.cjs'));}finally{Module._load=realLoad}
 ext.activate({extensionUri:Uri.file(root),subscriptions:[]});
 const panel={active:true,onDidDispose:close.event,webview:{
  cspSource:'http://mds.test',asWebviewUri(u){return{toString:()=> 'http://mds.test/'+path.basename(u.fsPath)}},
  onDidReceiveMessage:incoming.event,async postMessage(msg){await page.evaluate(m=>window.postMessage(m,'*'),msg);return true},
  set html(value){html=value},get html(){return html}
 }};
 provider.resolveCustomTextEditor(doc,panel);
 await page.exposeFunction('mdsTestSend',msg=>{incoming.fire(msg)});
 await page.addInitScript(()=>{window.acquireVsCodeApi=()=>({postMessage:m=>{void window.mdsTestSend(m)}})});
 return{file,doc,external,drafts,clipboard,html,close(){close.fire()},choose(p){chosen=p},set delay(v){applyDelay=v},set recoverDelay(v){recoverDelay=v},get applyStarted(){return applyStarted}};
}
(async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'mds-extension-browser-'));
 const exe=process.env.QA_CHROMIUM_EXE||chromium.executablePath();
 const browser=await chromium.launch({executablePath:exe,headless:true,args:['--disable-gpu']});
 let passed=0;const errors=[],requests=[];
 const step=async(name,fn)=>{await fn();passed++;console.log('PASS '+name)};
 const context=await browser.newContext({viewport:{width:1366,height:1500},deviceScaleFactor:1.25});
 const page=await context.newPage();page.on('pageerror',e=>errors.push(e.stack||e.message));
 const host=await makeHost(dir,page);
 await page.route('**/*',async route=>{
  const url=route.request().url();
  if(url==='http://mds.test/')return route.fulfill({contentType:'text/html; charset=utf-8',body:host.html});
  if(url==='http://mds.test/editor.js'||url==='http://mds.test/editor.css')return route.fulfill({path:path.join(root,'dist',url.split('/').at(-1)),contentType:url.endsWith('.js')?'application/javascript':'text/css'});
  requests.push(url);return route.abort();
 });
 const synced=()=>page.waitForFunction(()=>document.querySelector('#mds-editor')?.dataset.syncState==='synced');
 const text=()=>host.doc.text.replace(/\r\n/g,'\n');
 const expected=()=>text();
 async function exact(want){await until(()=>text()===want,'exact VS Code source');await page.waitForFunction(v=>document.querySelector('#mds-editor').dataset.syncState==='synced'&&Number(document.querySelector('#mds-editor').dataset.documentVersion)===v,host.doc.version);assert.equal(text(),want)}
 const header=()=>page.locator('.cm-live-code-language').first();
 const cell=()=>page.locator('[data-table-editing="direct"] [data-cell-row="1"][data-cell-column="1"]').first();
 const codeGlyph=async(i,col)=>page.locator('.cm-live-code-body').nth(i).evaluate((el,col)=>{const w=document.createTreeWalker(el,NodeFilter.SHOW_TEXT);let n;while(n=w.nextNode()){if(col<=n.length){const r=document.createRange();r.setStart(n,col);r.collapse(true);const b=r.getBoundingClientRect();if(b.height)return{x:b.left+.15,y:(b.top+b.bottom)/2}}col-=n.length}throw Error('missing glyph')},col);
 try{
  await page.goto('http://mds.test/');await synced();
  await step('actual live renderer starts by default, quiet heading/code/math/table/Mermaid with local asset',async()=>{
   assert.equal(await page.locator('#mds-editor').getAttribute('data-mode'),'live');
   assert.equal(await header().textContent(),'javascript');
   assert(!((await page.locator('.cm-live-code-header,.cm-live-code-footer').allTextContents()).join('')).includes(F));
   await page.locator('.cm-live-inline-rich .katex').first().waitFor({state:'visible'});
   await page.locator('.cm-live-rich-block[data-kind=mermaid] svg').first().waitFor({state:'visible',timeout:15000});
   await cell().waitFor({state:'visible'});
   await page.locator('.cm-live-rich-block img.inline-image').first().waitFor({state:'visible',timeout:15000});
   assert.equal(text(),fixture);
   if(process.env.MDS_VSCODE_SCREENSHOTS)await page.screenshot({path:path.join(process.env.MDS_VSCODE_SCREENSHOTS,'live.png')});
  });
  await step('real code glyph click stays on intended body row; explicit full header and edits exact CRLF source',async()=>{
   const xy=await codeGlyph(1,9);await page.mouse.click(xy.x,xy.y);
   const line=fixture.split('\n').findIndex(x=>x.startsWith('console.log'))+1;
   await page.waitForFunction(l=>document.querySelector('#mds-position').textContent==='Ln '+l+', Col 10',line);
   await page.keyboard.press('End');await page.keyboard.insertText(' // edited');
   let want=fixture.replace('console.log(title);','console.log(title); // edited');await exact(want);
   await header().click();assert.equal(await page.locator('.cm-live-code-header').innerText(),F+'javascript');
   if(process.env.MDS_VSCODE_SCREENSHOTS)await page.screenshot({path:path.join(process.env.MDS_VSCODE_SCREENSHOTS,'explicit-header.png')});
   await page.keyboard.press('Home');await page.keyboard.press('Shift+End');await page.keyboard.insertText(F+'cpp');
   want=want.replace(F+'javascript',F+'cpp');await exact(want);await page.keyboard.press('Escape');assert.equal(await header().textContent(),'cpp');
  });
  await step('Ctrl+Z then Ctrl+Y route native host history; no local duplicate history',async()=>{
   const after=text();const xy=await codeGlyph(1,9);await page.mouse.click(xy.x,xy.y);
   await page.keyboard.press('Control+z');await exact(after.replace(F+'cpp',F+'javascript'));
   await page.keyboard.press('Control+y');await exact(after);
  });
  await step('direct table cell edit commits on Ctrl+S, exact source+BOM+CRLF',async()=>{
   const before=text();await cell().click();const input=page.locator('.cm-live-cell-input');await input.waitFor({state:'visible'});
   await input.fill('新值');await input.press('Control+s');
   const want=before.replace('| 表格 | old |','| 表格 | 新值 |');await exact(want);
   await until(()=>host.doc.saved===host.doc.text,'save after cell commit');
   const disk=await fs.readFile(host.file);assert.equal(disk.subarray(0,3).toString('hex'),'efbbbf');
   assert.equal(disk.subarray(3).toString('utf8'),want.replace(/\n/g,'\r\n'));
  });
  await step('active Mermaid and block formula edit actual Markdown and keep rendered companions',async()=>{
   let want=text();
   const mermaid=page.locator('.cm-live-rich-block[data-kind="mermaid"] .cm-live-edit-block');
   await mermaid.scrollIntoViewIfNeeded();await mermaid.click();
   const line=want.split('\n').findIndex(x=>x==='flowchart TD')+1;
   await page.waitForFunction(n=>document.querySelector('#mds-position').textContent.startsWith('Ln '+n+','),line);
   await page.keyboard.press('Home');await page.keyboard.insertText('%% review\n');
   want=want.replace('flowchart TD','%% review\nflowchart TD');await exact(want);
   const formula=page.locator('.cm-live-rich-block[data-kind="math-block"] .cm-live-edit-block');
   await formula.scrollIntoViewIfNeeded();await formula.click();
   const mathLine=want.split('\n').findIndex(x=>x==='x=1')+1;
   await page.waitForFunction(n=>document.querySelector('#mds-position').textContent.startsWith('Ln '+n+','),mathLine);
   await page.keyboard.press('End');await page.keyboard.insertText('+2');
   want=want.replace('x=1','x=1+2');await exact(want);
  });
  await step('source mode and external VS Code source edit synchronize without conversion',async()=>{
   await page.locator('#mds-mode-source').click();
   assert.equal(await page.locator('#mds-editor').getAttribute('data-mode'),'source');
   assert((await page.locator('.cm-content').innerText()).includes(F+'cpp'));
   const want=text().replace('最后一行','外部编辑');
   host.external(want.replace(/\n/g,'\r\n'));await page.waitForFunction(()=>document.querySelector('.cm-content').textContent.includes('外部编辑'));
   await page.waitForFunction(v=>document.querySelector('#mds-editor').dataset.syncState==='synced'&&Number(document.querySelector('#mds-editor').dataset.documentVersion)===v,host.doc.version);assert.equal(text(),want);
   await page.locator('#mds-mode-live').click();assert.equal(await header().textContent(),'cpp');
  });
  await step('reading rendering and actual offline HTML export preserve assets, equations and diagrams',async()=>{
   await page.locator('#mds-mode-reading').click();
   await page.waitForFunction(()=>document.querySelector('#mds-preview').dataset.renderState==='ready',null,{timeout:20000});
   assert(await page.locator('#mds-preview .katex').count());assert(await page.locator('#mds-preview figure.diagram svg').count());
   assert((await page.locator('#mds-preview img.inline-image').first().getAttribute('src')).startsWith('data:image/png;base64,'));
   if(process.env.MDS_VSCODE_SCREENSHOTS)await page.screenshot({path:path.join(process.env.MDS_VSCODE_SCREENSHOTS,'reading.png')});
   const sourceBeforeExport=text();const exportPath=path.join(dir,'exported.html');host.choose(exportPath);
   await page.locator('#mds-export-html').click();
   await until(async()=>{try{return (await fs.stat(exportPath)).size>1000}catch{return false}},'exported HTML',20000);
   const html=await fs.readFile(exportPath,'utf8');
   assert(html.includes("script-src 'none'"));assert(html.includes('新值'));assert(html.includes('data:image/png;base64,'));assert(!/<script[\s>]/i.test(html));
   assert.equal(text(),sourceBeforeExport);
   await page.locator('#mds-mode-source').click();
  });
  await step('external change while patch in flight produces visible conflict, exact recovery copy and input fence',async()=>{
   const before=text(),count=host.applyStarted;host.delay=250;
   await page.locator('.cm-content').click();await page.keyboard.press('Control+End');await page.keyboard.insertText('LOCAL edit');
   await until(()=>host.applyStarted>count,'pending WorkspaceEdit');
   const remote=before.replace('外部编辑','另一窗口修改');host.external(remote.replace(/\n/g,'\r\n'));
   await page.locator('#mds-conflict').waitFor({state:'visible'});await until(()=>host.applyStarted>count);
   await page.waitForTimeout(350);assert.equal(text(),remote);
   host.recoverDelay=300;
   await page.locator('#mds-recover').click();
   assert(await page.locator('#mds-editor').evaluate(el=>el.inert));
   await page.keyboard.type('SHOULD NOT BE LOST');
   await until(()=>host.drafts.length===1,'recovery VS Code untitled');
   assert.equal(host.drafts[0].getText(),before+'LOCAL edit');
   await page.locator('#mds-conflict').waitFor({state:'hidden'});await synced();assert.equal(text(),remote);
   host.delay=0;
  });
  await step('narrow 390 CSS pixel viewport retains editor and all view controls',async()=>{
   await page.setViewportSize({width:390,height:650});await page.locator('#mds-mode-live').click();
   assert.equal(await page.locator('#mds-editor').getAttribute('data-mode'),'live');
   assert(await page.locator('#mds-mode-source').isVisible());assert(await page.locator('#mds-mode-reading').isVisible());
   assert(await page.locator('#mds-footer').evaluate(el=>el.scrollWidth<=el.clientWidth+1));
   if(process.env.MDS_VSCODE_SCREENSHOTS)await page.screenshot({path:path.join(process.env.MDS_VSCODE_SCREENSHOTS,'narrow.png')});
  });
  assert.deepEqual(errors,[]);assert.deepEqual(requests,[]);
  console.log('Compiled webview + provider '+passed+'/9, zero page errors/remote requests. Native desktop host not simulated by this gate.');
 }finally{host.close();await context.close();await browser.close();await fs.rm(dir,{recursive:true,force:true});}
})().catch(err=>{console.error(err);process.exitCode=1});
