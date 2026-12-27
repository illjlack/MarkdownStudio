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
 const saves=[];
 let provider,applyDelay=0,recoverDelay=0,chosen=null,applyStarted=0,html='';
 class Uri{constructor(scheme,filename){this.scheme=scheme;this.fsPath=filename;this.path=filename;this.authority='';this.query='';this.fragment=''}
  static file(f){return new Uri('file',f)}static joinPath(u,...parts){return this.file(path.join(u.fsPath,...parts))}
  toString(){return this.scheme+':'+this.fsPath}}
 class Range{constructor(line,character,endLine,endCharacter){this.start={line,character};this.end={line:endLine,character:endCharacter}}}
 class WorkspaceEdit{entries=[];replace(uri,range,insert){this.entries.push({uri,range,insert})}}
 const doc={uri:Uri.file(file),version:1,isDirty:false,isClosed:false,eol:2,languageId:'markdown',text:initial,saved:initial,getText(){return this.text},
  async save(){this.saved=this.text;saves.push(this.saved);await fs.writeFile(file,Buffer.concat([Buffer.from([239,187,191]),Buffer.from(this.text)]));this.isDirty=false;save.fire(this);return true}};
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
 return{file,doc,external,drafts,clipboard,saves,html,close(){close.fire()},choose(p){chosen=p},set delay(v){applyDelay=v},set recoverDelay(v){recoverDelay=v},get applyStarted(){return applyStarted}};
}
(async()=>{
 // Hosted Windows runners can use a DOS short name for TEMP. The provider
 // expects canonical local paths, just like the asset-policy unit tests.
 const dir=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'mds-extension-browser-'));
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
  await step('theme change keeps the active table draft, size and selection at 390 px',async()=>{
   const size=()=>cell().evaluate(el=>[el.offsetWidth,el.offsetHeight]);
   const dimensions=await size();
   await cell().click();
   const input=page.locator('.cm-live-cell-input');
   await input.fill('临时内容');await input.press('ArrowLeft');
   const version=host.doc.version;
   assert.deepEqual(await size(),dimensions);
   for(const [kind,bg,fg] of [['dark','#172230','#dae2ed'],['light','#f2f1ed','#1a1920'],['high-contrast','#000000','#ffffff']]){
    const result=await page.evaluate(({kind,bg,fg})=>{
     document.body.className='vscode-'+kind;
     document.documentElement.style.setProperty('--vscode-editor-background',bg);
     document.documentElement.style.setProperty('--vscode-editor-foreground',fg);
     const css=selector=>getComputedStyle(document.querySelector(selector));
     const active=document.activeElement;
     return [css('.cm-editor').backgroundColor===css('body').backgroundColor,
       css('.cm-editor').color===css('body').color,css('.cm-editor').backgroundColor,
       active.value,active.selectionStart];
    },{kind,bg,fg});
    const rgb='rgb('+bg.slice(1).match(/../g).map(hex=>parseInt(hex,16)).join(', ')+')';
    assert.deepEqual(result,[true,true,rgb,'临时内容',3]);
    assert.deepEqual(await size(),dimensions);
   }
   await input.press('Escape');
   assert.equal(host.doc.version,version);
  });
  await step('Tab and arrows navigate cells, validate input and leave a final table without implicit edits',async()=>{
   let want='# 表格测试\n\n| 一 | 二 |\n| --- | --- |\n| 东 | 西 |\n| 南 | 北 |';
   host.external(want.replace(/\n/g,'\r\n'));await exact(want);
   const input=page.locator('.cm-live-cell-input');
   await cell().click();
   await input.fill('a|b');await input.press('Tab');
   await page.locator('.cm-live-cell-error:visible').waitFor();
   assert.equal(text(),want);
   await input.fill('西');await input.press('ArrowDown');
   assert.equal(await input.inputValue(),'北');
   await input.press('Shift+Tab');assert.equal(await input.inputValue(),'南');
   await input.fill('新');await input.press('Tab');await input.waitFor();
   want=want.replace('南','新');await exact(want);
   assert.equal(await input.inputValue(),'北');
   await input.fill('旧');await input.press('Tab');
   want=want.replace('北','旧');await exact(want);
   const exit=page.locator('.cm-live-table-exit:focus');
   await exit.waitFor();await exit.press('Escape');
   assert.equal(text(),want);
   await page.keyboard.press('ArrowDown');await exit.waitFor();
   await exit.press('Enter');await exact(want+'\n\n');
   await page.keyboard.insertText('表格后正文');
   await exact(want+'\n\n表格后正文');
   await cell().click();await input.press('ArrowDown');await input.press('Tab');
   await page.locator('.cm-content:focus').waitFor();
   assert.equal(text(),want+'\n\n表格后正文');
   await page.keyboard.insertText('新');
   await exact(want+'\n\n新表格后正文');
   await page.locator('[data-table-editing=direct]').waitFor();
  });
  await step('code Enter stays in the fence and Ctrl+Enter continues below, including EOF',async()=>{
   let want='# 代码\n\n'+F+'js\nconst count = 1;\n'+F;
   host.external(want.replace(/\n/g,'\r\n'));await exact(want);
   await page.locator('.cm-live-code-body').click();
   await page.keyboard.press('End');await page.keyboard.press('Enter');
   await page.keyboard.insertText('count + 1;');
   want=want.replace('1;\n','1;\ncount + 1;\n');
   await exact(want);
   await page.keyboard.press('Control+Enter');await exact(want+'\n');
   await page.keyboard.insertText('下文');await exact(want+'\n下文');
   await page.locator('.cm-live-code-body').last().click();
   await page.keyboard.press('Control+Enter');
   assert.equal(await page.locator('#mds-position').textContent(),'Ln 7, Col 1');
   assert.equal(text(),want+'\n下文');
  });
  await step('wide diagram, syntax error and recovery keep the previous graph and caret',async()=>{
   const code='flowchart LR\n  A[输入] --> B[读取] --> C[加工] --> D[审核] --> E[确认] --> F[输出]';
   const want='# 长流程图\n\n'+F+'mermaid\n'+code+'\n'+F;
   host.external(want.replace(/\n/g,'\r\n'));await exact(want);
   const chart=page.locator('.cm-live-rich-block[data-kind=mermaid]');
   await chart.locator('svg').waitFor();
   assert(await chart.locator('figure').evaluate(el=>el.scrollWidth>el.clientWidth&&el.querySelector('svg').clientWidth>=Number(el.dataset.naturalWidth)*.79));
   await chart.locator('.cm-live-edit-block').click();
   const active=page.locator('.cm-live-active-diagram');
   await active.locator('svg').waitFor();
   const prior=await active.locator('svg').elementHandle();
   for(let i=0;i<3;i++){
    await page.keyboard.press('Home');await page.keyboard.insertText('!');
    await page.locator('.cm-live-active-diagram[data-render-state=error][data-stale=true]').waitFor();
    assert(await prior.evaluate(svg=>svg.isConnected));
    assert.equal(await page.locator('body>div>svg').count(),0);
    assert.equal(await page.locator('#mds-position').textContent(),'Ln 4, Col 2');
    await page.keyboard.press('Backspace');
    await page.locator('.cm-live-active-diagram[data-render-state=ready]').waitFor();
    await exact(want);
   }
   await active.locator('.cm-live-diagram-exit').click();
   await exact(want+'\n');await page.keyboard.insertText('图后');await exact(want+'\n图后');
  });
  await step('empty rows, trailing LF and a following fence stay outside the new paragraph',async()=>{
   const table='# 空表\n\n| 一 | 二 |\n| --- | --- |\n|   |   |\n| 东 | 西 |';
   const code=F+'js\nconst next = 1;\n'+F;
   for(const suffix of ['\n','\n'+code,'\n\n'+code]){
    host.external((table+suffix).replace(/\n/g,'\r\n'));await exact(table+suffix);
    await cell().click();
    const input=page.locator('.cm-live-cell-input');
    assert(await input.evaluate(el=>el.getBoundingClientRect().bottom<=el.closest('tr').getBoundingClientRect().bottom));
    await input.press('ArrowDown');await input.press('Tab');
    await page.locator('.cm-live-table-exit:focus').waitFor();
    assert.equal(text(),table+suffix);
    await page.keyboard.press('Enter');await page.keyboard.insertText('新段落');
    await exact(table+'\n\n新段落'+(suffix.includes(code)?'\n\n'+code:''));
    await page.locator('[data-table-editing=direct]').waitFor();
   }
  });
  await step('Ctrl+Enter between adjacent fences leaves the second code body intact',async()=>{
   for(const first of [F+'js\none();\n'+F,F+'mermaid\nflowchart LR\n A-->B\n'+F]){
    const before='# 相邻块\n\n'+first;
    const after=F+'js\ntwo();\n'+F;
    host.external((before+'\n'+after).replace(/\n/g,'\r\n'));await exact(before+'\n'+after);
    await page.locator('.cm-content').focus();await page.keyboard.press('Control+Home');
    if(first.includes('mermaid'))await page.locator('[data-kind=mermaid] .cm-live-edit-block').click();
    else await page.locator('.cm-live-code-body').first().click();
    await page.keyboard.press('Control+Enter');await page.keyboard.insertText('隔开');
    await exact(before+'\n隔开\n'+after);
   }
  });
  await step('Tab retains keyboard focus when a cell edit requires source mode',async()=>{
   const start='# 表格\n\n| 一 | 二 |\n| --- | --- |\n| 原值 | 下一格 |';
   for (const value of ['[a]','video:abc']){
    host.external(start.replace(/\n/g,'\r\n'));await exact(start);
    await page.locator('.cm-content').focus();await page.keyboard.press('Control+Home');
    await page.locator('[data-cell-row="1"][data-cell-column="0"]').click();
    const field=page.locator('.cm-live-cell-input');
    await field.fill(value);await field.press('Tab');
    const want=start.replace('原值',value);await exact(want);
    await page.locator('.cm-content:focus').waitFor({timeout:3000});
    await page.keyboard.insertText('新');
    await exact(want.replace('下一格','新下一格'));
   }
  });
  await step('growing a cell preserves the clicked code, diagram or second table target',async()=>{
   const row='| A | B |\n| --- | --- |\n';
   const doc='# 组合编辑\n\n'+row+'| a0 | b0 |\n\n'+F+'cpp\nint x = 1;\n'+F+'\n\n'+
     F+'mermaid\nflowchart LR\n  A-->B\n'+F+'\n\n'+row+'| z0 | z1 |\n\n结束';
   const cells=page.locator('[data-cell-row="1"][data-cell-column="0"]');
   const input=page.locator('.cm-live-cell-input');
   for(const width of [780,390]){
    await page.setViewportSize({width,height:1450});
    for(const target of ['code','diagram','table']){
     host.external(doc.replace(/\n/g,'\r\n'));await exact(doc);
     await page.locator('.cm-content').focus();await page.keyboard.press('Control+Home');
     await page.locator('[data-kind=mermaid] svg').waitFor();
     const value='测'.repeat(88);
     await cells.first().click();await input.fill(value);
     let want=doc.replace('a0',value);
     if(target==='code'){
      const point=await codeGlyph(0,4);
      await page.mouse.click(point.x,point.y);await page.keyboard.insertText('P');
      want=want.replace('int x','int Px');
     }else if(target==='diagram'){
      await page.locator('[data-kind=mermaid] .cm-live-edit-block').click();
      await page.keyboard.insertText('%% 注释\n');
      want=want.replace('flowchart','%% 注释\nflowchart');
     }else{
      await cells.last().click();assert.equal(await input.inputValue(),'z0');
      await input.fill('目标');await input.press('Tab');await input.press('Escape');
      want=want.replace('z0','目标');
     }
     await exact(want);
    }
   }
  });
  await step('reading returns to the visible section, hides the retained panel and refreshes changed text',async()=>{
   await page.setViewportSize({width:680,height:720});
   const doc=Array.from({length:120},(_,i)=>'## 段落 '+i+'\n\n文字'+i+'\n').join('\n');
   host.external(doc.replace(/\n/g,'\r\n'));await exact(doc);
   await page.locator('.cm-content').focus();await page.keyboard.press('Control+Home');
   const heading=page.locator('#mds-preview h2').nth(55);
   await page.locator('#mds-mode-reading').click();
   await heading.evaluate(el=>el.scrollIntoView({block:'center'}));
   const original=await heading.elementHandle();
   for(let i=0;i<3;i++){
    await page.locator('#mds-mode-live').click();
    await page.locator('#mds-reading').waitFor({state:'hidden',timeout:2000});
    await page.waitForFunction(()=>[...document.querySelectorAll('.cm-live-h2')].some(el=>
     el.textContent.includes('段落 55')&&el.getBoundingClientRect().top>=0&&el.getBoundingClientRect().bottom<innerHeight-34),null,{timeout:3000});
    await page.locator('#mds-mode-reading').click();
    assert(await original.evaluate(el=>el.isConnected&&el.getBoundingClientRect().top>=0&&el.getBoundingClientRect().bottom<innerHeight-34));
   }
   await page.locator('#mds-mode-live').click();
   const changed=doc.replace('段落 55','更新的段落');
   host.external(changed.replace(/\n/g,'\r\n'));await exact(changed);
   await page.locator('#mds-mode-reading').click();
   assert.equal(await heading.textContent(),'更新的段落');
   await page.locator('#mds-mode-live').click();
   await exact(changed);
  });
  await step('Tab immediately after compositionend commits once and focuses the next cell',async()=>{
   const doc='首行\n\n| A | B |\n| --- | --- |\n| 原值 | 下一格 |';
   host.external(doc.replace(/\n/g,'\r\n'));await exact(doc);
   await page.locator('.cm-content').focus();await page.keyboard.press('Control+Home');
   await page.locator('[data-cell-row="1"][data-cell-column="0"]').click();
   const input=page.locator('.cm-live-cell-input');
   const before=host.doc.version;
   assert(await input.evaluate(el=>{
    el.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));
    el.value='中文';
    el.dispatchEvent(new InputEvent('input',{bubbles:true,isComposing:true,data:'中文'}));
    el.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true,data:'中文'}));
    return !el.dispatchEvent(new KeyboardEvent('keydown',{key:'Tab',bubbles:true,cancelable:true}));
   }));
   await page.locator('.cm-live-cell-input:focus').waitFor({timeout:3000});
   assert.equal(await input.inputValue(),'下一格');
   await exact(doc.replace('原值','中文'));
   assert.equal(host.doc.version,before+1);
   await input.press('Escape');await page.keyboard.press('Control+z');await exact(doc);
   await page.keyboard.press('Control+y');await exact(doc.replace('原值','中文'));
   await page.locator('[data-cell-column="1"]:focus').waitFor({timeout:3000});
   await page.keyboard.press('F2');assert.equal(await input.inputValue(),'下一格');
   await input.press('Escape');
  });
  await step('vertical navigation never splits an emoji, supplementary character or combining sequence',async()=>{
   for(const glyph of ['😀','𠀀','e\u0301','👩‍💻']){
    const doc='hello world\n|'+glyph+'|B|\n|---|---|\n|𠀀|D|\n\nend';
    host.external(doc.replace(/\n/g,'\r\n'));await exact(doc);
    await page.locator('.cm-content').focus();await page.keyboard.press('Control+Home');
    await page.locator('[data-table-editing="direct"]').waitFor();
    for(const k of ['ArrowRight','ArrowRight','ArrowDown'])await page.keyboard.press(k);
    assert.equal(await page.locator('#mds-position').textContent(),'Ln 2, Col '+(glyph.length+2));
    await page.keyboard.press('Enter');await exact(doc.replace(glyph,glyph+'\n'));
   }
  });
  await step('receiving a burst of source edits coalesces reading and exports the latest revision',async()=>{
   const doc='# 同步更新\n\n测试文字 ';
   host.external((doc+'0').replace(/\n/g,'\r\n'));await exact(doc+'0');
   await page.locator('#mds-mode-reading').click();
   await page.locator('#mds-preview[data-render-state=ready]').waitFor();
   await page.evaluate(()=>{
    window.changesSeen=0;
    window.watch=new MutationObserver(()=>window.changesSeen++);
    window.watch.observe(document.querySelector('#mds-preview'),{childList:true});
   });
   for(let i=1;i<=24;i++)host.external((doc+i).replace(/\n/g,'\r\n'));
   await exact(doc+'24');
   const file=path.join(dir,'latest.html');host.choose(file);
   await page.locator('#mds-export-html').click();
   await until(async()=>{try{return (await fs.readFile(file,'utf8')).includes('测试文字 24')}catch{return false}},'latest export');
   const count=await page.evaluate(()=>{window.watch.disconnect();return window.changesSeen});
   assert(count>0&&count<24,'Unexpected render count '+count);
   assert.equal(await page.locator('#mds-preview p').textContent(),'测试文字 24');
   await page.locator('#mds-mode-live').click();
  });
  await step('reading takes PageDown and follows a long list or table row across modes',async()=>{
   const target='编号-087';
   for(const table of [false,true]){
    const doc='# 明细\n\n'+(table?'| 序号 | 数据 |\n| --- | --- |\n':'')+
     Array.from({length:180},(_,i)=>{
      const label='编号-'+String(i).padStart(3,'0');
      return table?'| '+label+' | 内容 |':'- '+label;
     }).join('\n')+'\n\n结束';
    host.external(doc.replace(/\n/g,'\r\n'));await exact(doc);
    await page.locator('.cm-content').focus();await page.keyboard.press('Control+Home');
    await page.locator('#mds-mode-reading').click();
    await page.locator('#mds-reading:focus').waitFor({timeout:2000});
    await page.evaluate(()=>{
     const sc=document.querySelector('#mds-reading');
     window.pageDone=new Promise(resolve=>sc.addEventListener('scrollend',resolve,{once:true}));
    });
    await page.keyboard.press('PageDown');
    await page.waitForFunction(()=>document.querySelector('#mds-reading').scrollTop>100,null,{timeout:3000});
    await page.evaluate(()=>Promise.race([window.pageDone,new Promise(resolve=>setTimeout(resolve,800))]));
    const line=page.locator(table?'#mds-preview tr':'#mds-preview li').filter({hasText:target});
    await line.evaluate(el=>el.scrollIntoView({block:'center'}));
    await page.locator('#mds-mode-live').click();
    const selector=table?'.cm-live-rich-block tr':'.cm-line';
    await page.waitForFunction(({selector,target})=>[...document.querySelectorAll(selector)].some(el=>
      el.textContent.includes(target)&&el.getBoundingClientRect().top>0&&el.getBoundingClientRect().bottom<innerHeight-34),
      {selector,target},{timeout:3500});
    await page.locator('#mds-mode-reading').click();
    const box=await line.boundingBox();
    assert(box&&box.y>=0&&box.y+box.height<685,JSON.stringify({table,box}));
    await page.locator('#mds-mode-live').click();await exact(doc);
   }
  });
  await step('rapid view changes and resource refresh release stale work without losing local assets',async()=>{
   const doc='# 压力测试\n\n'+Array.from({length:12},(_,i)=>'![图'+i+'](picture.png)').join('\n\n')+
    '\n\n'+F+'mermaid\nflowchart LR\n  A-->B\n'+F+'\n\n结束';
   host.external(doc.replace(/\n/g,'\r\n'));await exact(doc);
   await page.locator('.cm-content').focus();await page.keyboard.press('Control+Home');
   const version=host.doc.version;
   await page.evaluate(async()=>{
    const click=id=>document.getElementById('mds-'+id).click();
    for(let i=0;i<12;i++){
     click('mode-reading');
     await new Promise(r=>setTimeout(r,8));
     if(i%3===0)click('refresh');
     click(i%2?'mode-live':'mode-source');
    }
    click('mode-reading');
   });
   await page.locator('#mds-preview[data-render-state=ready]').waitFor({timeout:12000});
   assert.equal(await page.locator('#mds-preview img.inline-image[src^="data:image/png"]').count(),12);
   assert.equal(await page.locator('#mds-preview figure.diagram svg').count(),1);
   await page.locator('#mds-mode-live').click();
   await page.locator('#mds-reading').waitFor({state:'hidden'});
   assert.equal(await page.locator('#mds-preview img[src]').count(),0);
   await exact(doc);assert.equal(host.doc.version,version);
  });
  await step('held undo or redo preserves every step and intervening save boundaries',async()=>{
    await page.locator('#mds-mode-source').click();
    const sample=n=>'# 序号 '+n;
    for(let n=0;n<=30;n++)host.external(sample(n));
    await exact(sample(30));
    const before=host.saves.length;
    await page.evaluate(()=>{
      const run=(key,count=1)=>{
        for(let n=0;n<count;n++)document.dispatchEvent(new KeyboardEvent('keydown',{key,ctrlKey:true,cancelable:true}));
      };
      run('z',24);run('s',3);run('z',6);run('s');run('y',30);run('s');
    });
    await until(()=>host.saves.length>=before+3,'three separate native saves');
    await exact(sample(30));
    assert.deepEqual(host.saves.slice(before),[sample(6),sample(0),sample(30)]);
    await until(async()=> (await fs.readFile(host.file)).subarray(3).toString()===sample(30),'last disk revision');
  });
  const graphs=(tag,n)=>'# Document '+tag+'\n\n'+Array.from({length:n},(_,k)=>F+'mermaid\nflowchart LR\nA['+tag+k+'] --> B[Done]\n'+F+'\n').join('\n');
  const toSource=async next=>{
    await page.locator('#mds-mode-source').click();
    host.external(next.replace(/\n/g,'\r\n'));await exact(next);
  };
  await step('early cancellation during first diagram prevents stale DOM and permits re-entry',async()=>{
    const a=graphs('Cancel',9);
    await toSource(a);
    const seen=await page.evaluate(()=>new Promise(resolve=>{
      const p=document.querySelector('#mds-preview');
      const watch=new MutationObserver(()=>{
        const n=p.querySelectorAll('figure svg').length;
        if(n){watch.disconnect();document.querySelector('#mds-mode-source').click();resolve(n)}
      });
      watch.observe(p,{childList:true,subtree:true});
      document.getElementById('mds-mode-reading').click();
    }));
    assert.equal(seen,1);
    await page.waitForTimeout(180);
    assert.equal(await page.locator('#mds-preview figure, body>div>svg').count(),0);
    await page.locator('#mds-mode-reading').click();
    await page.locator('#mds-preview[data-render-state=ready]').waitFor();
    assert.equal(await page.locator('#mds-preview figure svg').count(),9);
    await exact(a);
  });
  await step('mid-batch source update supersedes scheduled graph work',async()=>{
    await toSource(graphs('Old',9));
    await page.evaluate(()=>document.getElementById('mds-mode-reading').click());
    const b=graphs('New',3);
    host.external(b.replace(/\n/g,'\r\n'));await exact(b);
    await page.locator('#mds-preview[data-render-state=ready] h1:has-text("Document New")').waitFor();
    await page.waitForTimeout(150);
    assert.equal(await page.locator('#mds-preview figure svg').count(),3);
    assert.equal(await page.locator('#mds-preview .diagram-placeholder, body>div>svg').count(),0);
    assert.equal((await page.locator('#mds-preview').textContent()).includes('Old'),false);
    await exact(b);
  });
  await step('export during preliminary text render waits for the entire ordered diagram sequence',async()=>{
    const c=graphs('Ordered',7),f=path.join(dir,'diagrams.html');
    await toSource(c);host.choose(f);
    const partial=await page.evaluate(()=>{
      document.getElementById('mds-mode-reading').click();
      document.getElementById('mds-export-html').click();
      return document.getElementById('mds-preview').dataset.renderState;
    });
    assert.equal(partial,'pending');
    await until(async()=>{try{return (await fs.stat(f)).size>1000}catch{return false}},'full graph export',20000);
    const html=await fs.readFile(f,'utf8');
    const order=await page.evaluate(markup=>Array.from(new DOMParser().parseFromString(markup,'text/html').querySelectorAll('figure svg'),n=>n.textContent.match(/Ordered\d+/)?.[0]),html);
    assert.deepEqual(order,Array.from({length:7},(_,i)=>'Ordered'+i));await exact(c);
  });

  await step('unsupported image references explain the restriction without fetching the file',async()=>{
    await toSource('# 图片\n\n![上级](../outside.png)\n\n![图](plot.svg)\n\n![网络](https://example.invalid/a.png)\n\n![相对](picture.png)');
    await page.locator('#mds-mode-reading').click();
    await page.locator('#mds-preview[data-render-state=ready]').waitFor();
    const failed=page.locator('#mds-preview .missing-image');
    assert.equal(await failed.count(),3);
    assert.deepEqual(await failed.evaluateAll(nodes=>nodes.map(n=>n.getAttribute('aria-label'))),
      ['上级（图片位于文档目录之外）','图（本地 SVG 暂不预览，可使用 PNG）','网络（未加载网络图片）']);
    assert.equal(await page.locator('#mds-preview img.inline-image[src^="data:image/png"]').count(),1);
  });

  await step('Ctrl+S preserves the cell, selection and next Tab, with native history after save',async()=>{
    const start='# 连续输入\n\n| A | B |\n| --- | --- |\n| 甲 | 乙 |\n\n末行';
    await toSource(start);
    await page.locator('.cm-content').focus();await page.keyboard.press('Control+Home');
    await page.locator('#mds-mode-live').click();
    const field=page.locator('.cm-live-cell-input:focus');
    const first=page.locator('[data-cell-row="1"][data-cell-column="0"]');
    await first.click();await field.fill('中🙂文');
    await field.evaluate(el=>el.setSelectionRange(1,3,'backward'));
    const want=start.replace('甲','中🙂文');
    for(let i=0;i<2;i++){
      const saves=host.saves.length;
      await page.keyboard.press('Control+s');await exact(want);
      await until(()=>host.saves.length>saves,'cell save');
      await page.waitForFunction(()=>!document.getElementById('mds-save').disabled);
      assert.equal(host.doc.saved,want.replace(/\n/g,'\r\n'));
      assert.deepEqual(await field.evaluate(el=>[el.selectionStart,el.selectionEnd,el.selectionDirection]),[1,3,'backward']);
    }
    await page.keyboard.insertText('XYZ');await page.keyboard.press('Tab');
    await exact(want.replace('🙂','XYZ'));
    assert.equal(await field.inputValue(),'乙');
    await field.fill('a\\|b');await page.keyboard.press('Control+s');
    const left=want.replace('🙂','XYZ');
    await exact(left.replace('乙','a\\|b'));
    assert.equal(await field.inputValue(),'a\\|b');
    await page.keyboard.press('Control+z');await exact(left);
    await page.keyboard.press('Control+y');await exact(left.replace('乙','a\\|b'));
  });
  // Hold a save until the next keystrokes have been issued. Timing sleeps
  // would let this race pass accidentally on a slower machine.
  async function whileSaving(base, input){
    await toSource(base);await page.locator('.cm-content').focus();
    await page.keyboard.press('Control+End');await page.keyboard.insertText('A');await exact(base+'A');
    const original=host.doc.save, before=host.saves.length;
    let release,started=false;
    const gate=new Promise(r=>{release=r});
    host.doc.save=async function(){started=true;await gate;return original.call(this)};
    try {
      await page.keyboard.press('Control+s');await until(()=>started,'save started');
      await input();
    } finally {host.doc.save=original;release()}
    await until(()=>host.saves.length>before,'first save');
    return before;
  }
  await step('a delayed save cannot move a queued undo past new input',async()=>{
    const before=await whileSaving('base',async()=>{
      await page.keyboard.press('Control+z');await page.keyboard.insertText('X');
    });
    await exact('baseAX');
    await page.waitForFunction(()=>document.querySelector('#mds-status').textContent.includes('已取消'),null,{timeout:3000});
    assert.deepEqual(host.saves.slice(before),['baseA']);assert.equal(host.doc.isDirty,true);
    await page.keyboard.press('Control+s');await until(()=>host.doc.saved==='baseAX');
  });
  await step('a second save takes its own revision even while the first save is blocked',async()=>{
    const before=await whileSaving('revision',async()=>{
      await page.keyboard.insertText('B');await page.keyboard.press('Control+s');
      await page.keyboard.insertText('C');
    });
    await exact('revisionABC');
    await until(()=>host.saves.length>=before+2,'second save');
    assert.deepEqual(host.saves.slice(before),['revisionA','revisionAB']);
    assert.equal(host.doc.isDirty,true);
    await page.waitForFunction(()=>document.querySelector('#mds-status').textContent.includes('尚未保存'));
    assert.equal((await fs.readFile(host.file)).subarray(3).toString(),'revisionAB');
  });
  await page.locator('#mds-mode-live').click();
  await step('editing the Mermaid language retains its raw opener across the first letter and backspace',async()=>{
   const source='# 图表\n\n'+F+'mermaid\nflowchart LR\n  A-->B\n'+F;
   const begin=async()=>{
    host.external(source.replace(/\n/g,'\r\n'));await exact(source);
    await page.locator('.cm-content').focus();await page.keyboard.press('Control+Home');
    await page.locator('[data-kind=mermaid] .cm-live-edit-block').click();
    await page.keyboard.press('ArrowUp');await page.keyboard.press('End');
   };
   await begin();
   await page.keyboard.press('Control+Shift+ArrowLeft');await page.keyboard.type('python');
   await exact(source.replace('mermaid','python'));
   assert.equal(await page.locator('.cm-live-code-header').innerText(),F+'python');
   await page.keyboard.press('Enter');
   assert.equal(await page.locator('#mds-position').textContent(),'Ln 4, Col 1');
   await begin();
   await page.keyboard.press('Backspace');await page.keyboard.press('Backspace');
   await exact(source.replace('mermaid','merma'));
   await page.keyboard.press('Escape');
   assert.equal(await page.locator('.cm-live-code-language').textContent(),'merma');
  });
  await step('Find exposes only a matching code header and preserves body text on rename',async()=>{
   const source='# 代码\n\n'+F+'javascript\nalert(1)\n'+F;
   host.external(source.replace(/\n/g,'\r\n'));await exact(source);
   const find=async query=>{
    await page.locator('.cm-content').focus();await page.keyboard.press('Control+Home');
    await page.keyboard.press('Control+f');
    const input=page.locator('.cm-search input[name=search]').first();
    await input.fill(query);await input.press('End');await input.press('Enter');await page.keyboard.press('Escape');
   };
   await find('javascript');
   assert.equal(await page.locator('.cm-live-code-header').innerText(),F+'javascript');
   await page.keyboard.type('python');
   const want=source.replace('javascript','python');await exact(want);
   await page.keyboard.press('Escape');
   await find('python\\nalert');
   assert.equal(await page.locator('#mds-position').textContent(),'Ln 4, Col 6');
   assert.equal(await page.locator('.cm-live-code-language').textContent(),'python');
   await page.keyboard.press('Control+Home');await page.keyboard.press('ArrowDown');await page.keyboard.press('ArrowDown');
   assert.equal(await page.locator('#mds-position').textContent(),'Ln 4, Col 1');
   await exact(want);
  });

  await step('saving near the end of a tall grid keeps its DOM, rich text and immediate next input',async()=>{
    await page.setViewportSize({width:390,height:840});
    const rows=Array.from({length:232},(_,i)=>'| '+i+' | 原文 | 这是窄窗口中换行的较长单元格 |');
    const source='# 长表\n\n| A | B | C |\n| --- | --- | --- |\n'+rows.join('\n')+'\n\n文末';
    await toSource(source);
    await page.locator('.cm-content').focus();await page.keyboard.press('Control+Home');
    await page.locator('#mds-mode-live').click();
    const cell=page.locator('[data-cell-row="230"][data-cell-column="1"]');
    const field=page.locator('.cm-live-cell-input:focus');
    await cell.click();
    const old=await cell.elementHandle();
    await field.fill('**粗体**');await page.keyboard.press('ArrowLeft');await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('Control+s');await page.keyboard.insertText('继续');
    const saved=source.replace('| 229 | 原文','| 229 | **粗体**');
    await exact(saved);
    assert.equal(await field.inputValue(),'**粗体继续**');
    assert(await old.evaluate(e=>e.isConnected),'saving a cell rebuilt the table');
    await until(()=>host.doc.saved===saved.replace(/\n/g,'\r\n'),'first revision on disk');
    await page.keyboard.press('Tab');await exact(saved.replace('**粗体**','**粗体继续**'));
    assert.equal(await cell.locator('strong').textContent(),'粗体继续');
    await page.keyboard.press('Shift+Tab');await field.fill('a\\|b');
    await page.keyboard.press('Control+s');await page.keyboard.press('Escape');
    await exact(saved.replace('**粗体**','a\\|b'));
    assert.equal(await cell.textContent(),'a|b');
    assert(await old.evaluate(e=>e.isConnected));
    await old.dispose();
  });
  await step('a search result after tall tables stays on screen once the tables render',async()=>{
    await page.setViewportSize({width:390,height:840});
    const table=n=>['| 标题 | 数据 | 备注 |','| --- | --- | --- |',
     ...Array.from({length:n},(_,i)=>'| '+i+' | '+'窄窗口换行内容'.repeat(4)+' | '+'1234_A_'.repeat(5)+' |')].join('\n');
    const target='let target_758239 = "unique";';
    const doc=Array.from({length:150},(_,i)=>['## 小节','','段落','',F+'shell','echo hi',F,'',
     '文字','',table(9),'','文字','',table(2),'','下一段','',F+'shell',
     ...Array.from({length:11},(_,j)=>i===149&&j===6?target:'echo item_'+j),F,''].join('\n')).join('\n');
    await toSource(doc);
    await page.locator('.cm-content').focus();await page.keyboard.press('Control+Home');
    await page.locator('#mds-mode-live').click();
    await page.keyboard.press('Control+f');
    const input=page.locator('.cm-search input[name=search]').first();
    await input.fill('target_758239');await input.press('End');await input.press('Enter');await page.keyboard.press('Escape');
    const line=page.locator('.cm-live-code-body').filter({hasText:target});
    await line.waitFor({timeout:3000});
    // Catch late reflow after the initial jump to the match.
    await page.waitForTimeout(500);
    assert(await line.evaluate(el=>{
     const box=el.getBoundingClientRect(),viewport=el.closest('.cm-scroller').getBoundingClientRect();
     return box.top>=viewport.top&&box.bottom<=viewport.bottom;
    }));
    const scroller=page.locator('.cm-scroller');
    // Measuring virtualized tables above the viewport can change both
    // scrollHeight and scrollTop. The target is near the fixed document end.
    const endGap=()=>scroller.evaluate(el=>el.scrollHeight-el.scrollTop-el.clientHeight);
    const initial=await endGap();
    await scroller.hover();await page.mouse.wheel(0,-1800);
    await page.waitForTimeout(350);
    assert(await endGap()>initial+800,'search should not pull back after scrolling');
    assert(await line.evaluateAll(nodes=>nodes.every(el=>
      el.getBoundingClientRect().top>el.closest('.cm-scroller').getBoundingClientRect().bottom
    )),'target should remain below the viewport after scrolling up');
    await exact(doc);
  });
  await step('Mermaid respects custom label colors across themes and zoom enlarges wide diagrams',async()=>{
    const before=page.viewportSize();
    const original=await page.evaluate(()=>[document.body.className,document.body.style.cssText]);
    const doc=['# 图表','',F+'mermaid','flowchart LR',
      'A[接收需求] --> B[分析问题] --> C[设计方案] --> D[开发修改] --> E[评审代码] --> F[版本编译] --> G[实板验收] --> H[合入主干] --> I[发布版本]',
      'style B fill:#f7ffe0,stroke:#88a81c,color:#172500',F,''].join('\n');
    await page.setViewportSize({width:390,height:740});
    await toSource(doc);
    await page.locator('#mds-mode-reading').click();
    const chart=page.locator('#mds-preview[data-render-state=ready] figure.diagram').first();
    const svg=chart.locator(':scope > svg');
    await svg.waitFor();
    for(const [kind,fg,bg] of [['dark','#dddddd','#1f1f1f'],['high-contrast','#ffffff','#000000'],['light','#222222','#ffffff']]){
      const colors=await svg.evaluate((s,[kind,fg,bg])=>{
        document.body.className='vscode-'+kind;
        document.body.style.setProperty('--vscode-editor-foreground',fg);
        document.body.style.setProperty('--vscode-editor-background',bg);
        const label=word=>getComputedStyle([...s.querySelectorAll('g.node')].find(n=>n.textContent.includes(word)).querySelector('text tspan')).fill;
        return [label('接收需求'),label('分析问题'),getComputedStyle(document.body).color];
      },[kind,fg,bg]);
      assert.deepEqual(colors,[colors[2],'rgb(23, 37, 0)',colors[2]]);
    }
    const width=await svg.evaluate(s=>s.clientWidth);
    assert(await chart.evaluate(f=>f.scrollWidth>f.clientWidth&&f.querySelector('svg').clientWidth>=.79*Number(f.dataset.naturalWidth)));
    const action=(root,key)=>root.locator('[data-mds-action="'+key+'"]').click();
    await action(chart,'zoom');
    const modal=page.locator('.mds-zoom-dialog[open]');
    const image=modal.locator('img');
    await image.evaluate(i=>i.decode());
    assert(await image.evaluate((i,w)=>i.clientWidth>w&&i.parentElement.scrollWidth>i.parentElement.clientWidth,width));
    await action(modal,'fit');
    assert(await image.evaluate(i=>i.clientWidth<=i.parentElement.clientWidth));
    await page.keyboard.press('Escape');
    await action(chart,'fit');
    assert(await chart.evaluate(f=>f.scrollWidth<=f.clientWidth+1));
    await action(chart,'original');
    assert(await chart.evaluate(f=>Math.abs(f.querySelector('svg').clientWidth-Number(f.dataset.naturalWidth))<1));
    await exact(doc);
    await page.evaluate(([kind,style])=>{document.body.className=kind;document.body.style.cssText=style},original);
    await page.setViewportSize(before);
    await page.locator('#mds-mode-source').click();
  });
  await step('first click places a caret in plain table text, including after a pending cell edit',async()=>{
    const previous=page.viewportSize();
    await page.setViewportSize({width:390,height:820});
    const start='# 定位\n\n| A | B |\n| --- | --- |\n| 中🙂文测试 | 修改这里 |\n| **强调** | 下一格 |';
    await toSource(start);
    await page.locator('.cm-content').focus();await page.keyboard.press('Control+Home');
    await page.locator('#mds-mode-live').click();
    const field=page.locator('.cm-live-cell-input:focus');
    const range=()=>field.evaluate(el=>[el.selectionStart,el.selectionEnd]);
    const clickAt=async (col,offset)=>{
      const target=page.locator('[data-cell-row="1"][data-cell-column="'+col+'"]');
      await target.scrollIntoViewIfNeeded();
      const {x,y}=await target.evaluate((el,n)=>{
        const r=document.createRange();r.setStart(el.firstChild,n);r.collapse(true);
        const b=r.getBoundingClientRect();return {x:b.left+0.5,y:(b.top+b.bottom)/2};
      },offset);
      await page.mouse.click(x,y);assert.deepEqual(await range(),[offset,offset]);
    };
    const expansion='甲'.repeat(65); // Force column reflow on commit.
    await clickAt(0,3);await page.keyboard.insertText(expansion);
    await clickAt(1,2);await page.keyboard.insertText('乙');
    await page.keyboard.press('Tab');assert.deepEqual(await range(),[0,'**强调**'.length]);
    await page.keyboard.press('Escape');
    await page.locator('[data-cell-row="2"][data-cell-column="0"] strong').click();
    assert.deepEqual(await range(),[6,6]);await page.keyboard.press('Escape');
    await exact(start.replace('🙂','🙂'+expansion).replace('修改','修改乙'));
    await page.setViewportSize(previous);
  });
  await step('wrapped code and Chinese soft breaks keep the same record visible in all three modes',async()=>{
    const previous=page.viewportSize();
    await page.setViewportSize({width:480,height:840});
    const long='请先确认上个请求已经结束，再逐项核对这一轮的返回码和窗口创建时间，避免混用不同请求的测试结果。';
    const visible=({target,align})=>{
      const read=document.querySelector('#mds-editor').dataset.mode==='reading';
      const scroll=document.querySelector(read?'#mds-reading':'.cm-scroller');
      const box=scroll.getBoundingClientRect();
      const walker=document.createTreeWalker(scroll,NodeFilter.SHOW_TEXT);
      let node;
      while(node=walker.nextNode()){
        const index=node.data.indexOf(target);
        if(index<0)continue;
        const range=document.createRange();range.setStart(node,index);range.setEnd(node,index+target.length);
        const rect=range.getBoundingClientRect();
        if(align)scroll.scrollTop+=rect.top-box.top-scroll.clientHeight/2+6;
        return rect.height>0&&rect.top>=box.top&&rect.bottom<=box.bottom;
      }
      return false;
    };
    for(const code of [true,false]){
      const rows=Array.from({length:code?120:90},(_,i)=>code?
        'check(item_'+i+');'+(i<50?' // '+long:''):'item_'+i+' '+long);
      const doc=['# 连续操作记录','',...(code?[F+'ts',...rows,F]:rows),'','结束'].join('\n');
      const target=code?'item_62':'item_42';
      await toSource(doc);await page.locator('.cm-content').focus();await page.keyboard.press('Control+Home');
      const version=host.doc.version;
      await page.locator('#mds-mode-reading').click();
      await page.locator('#mds-preview[data-render-state=ready]').waitFor();
      await page.evaluate(visible,{target,align:true});
      for(const mode of ['source','live','reading']){
        await page.locator('#mds-mode-'+mode).click();
        await page.waitForFunction(visible,{target},{timeout:3500});
      }
      await exact(doc);assert.equal(host.doc.version,version);
    }
    await page.locator('#mds-mode-source').click();
    await page.setViewportSize(previous);
  });
  await step('a new cell draft takes priority over delayed save feedback and pointer save keeps the caret',async()=>{
    const source='# 反馈\n\n| 名称 | 结果 |\n| --- | --- |\n| 启动 | 旧值 |\n\n正文';
    await toSource(source);await page.locator('.cm-content').focus();await page.keyboard.press('Control+Home');
    await page.locator('#mds-mode-live').click();
    const status=page.locator('#mds-status'),position=page.locator('#mds-position');
    const field=page.locator('.cm-live-cell-input:focus');
    await cell().click();await field.fill('已通过');
    assert.equal(await status.textContent(),'单元格未保存');
    assert.equal(await position.textContent(),'表格 2 行 2 列');
    const save=host.doc.save;
    let release,started=false;
    const gate=new Promise(r=>{release=r});
    host.doc.save=async function(){started=true;await gate;return save.call(this)};
    try{
      await page.keyboard.press('Control+s');await until(()=>started,'cell save began');
      await field.fill('尚未确认');
      assert.equal(await status.textContent(),'单元格未保存');
    }finally{host.doc.save=save;release()}
    await page.waitForFunction(()=>!document.getElementById('mds-save').disabled);
    assert.equal(await status.textContent(),'单元格未保存');
    const saved=source.replace('旧值','已通过');
    assert.equal(host.doc.saved,saved.replace(/\n/g,'\r\n'));await exact(saved);
    await page.keyboard.press('Escape');
    assert.equal(await status.textContent(),'已保存');
    assert.match(await position.textContent(),/^Ln /);
    await cell().click();await field.fill('无效|内容');await page.keyboard.press('Control+s');
    assert(await page.locator('.cm-live-cell-error').isVisible());
    await field.fill('改正');assert.equal(await status.textContent(),'单元格未保存');
    await page.keyboard.press('Escape');assert.equal(await status.textContent(),'已保存');
    await cell().click();await field.fill('新值');await page.keyboard.press('ArrowLeft');
    await page.locator('#mds-save').click();
    await page.keyboard.insertText('的');
    assert.equal(await field.inputValue(),'新的值');
    await until(()=>host.doc.saved.includes('新值'),'pointer save');
    assert.equal(await status.textContent(),'单元格未保存');
    await page.keyboard.press('Tab');await exact(source.replace('旧值','新的值'));
    await page.waitForFunction(()=>document.getElementById('mds-status').textContent.includes('尚未保存'));
    assert.equal(await field.count(),0);
  });
  await step('view controls stay fixed at split and full widths; labels describe the active mode',async()=>{
    const size=page.viewportSize();
    await toSource('# 中文标题\n\n在分栏中查找。');
    await page.locator('.cm-content').focus();await page.keyboard.press('Control+f');
    const panel=page.locator('.cm-search');
    assert((await panel.innerText()).includes('整词'));await page.keyboard.press('Escape');
    for(const width of [320,390,540,541,920]){
      await page.setViewportSize({width,height:720});
      let initial;
      for(const mode of ['live','reading','source']){
        await page.locator('#mds-mode-'+mode).click();
        const m=await page.locator('#mds-footer').evaluate(el=>{
          const group=el.querySelector('[role=group]').getBoundingClientRect();
          return [group.left,group.top,el.offsetHeight,el.scrollWidth<=el.clientWidth+1];
        });
        assert.equal(m[3],true);
        initial??=m;assert.deepEqual(m,initial);
        assert.equal(await page.locator('#mds-position').isVisible(),width>540&&mode!=='reading');
      }
    }
    await page.setViewportSize(size);
  });
  await step('a table draft keeps its exact editing position through reading, live and source',async()=>{
    const size=page.viewportSize();await page.setViewportSize({width:480,height:840});
    const rows=Array.from({length:230},(_,i)=>'| item-'+i+' | '+i+' ms | 这里是较长的一行启动调试记录，点击后可以直接编辑。 |');
    let doc='# 测试\n\n| 项目 | 耗时 | 详情 |\n| --- | --- | --- |\n'+rows.join('\n')+'\n\n结束';
    await toSource(doc);await page.locator('.cm-content').focus();await page.keyboard.press('Control+Home');
    await page.locator('#mds-mode-live').click();
    const cell=page.locator('[data-cell-row="176"][data-cell-column="1"]');
    const field=page.locator('.cm-live-cell-input:focus');
    await cell.evaluate(el=>el.scrollIntoView({block:'center'}));
    await page.locator('#mds-refresh').click();
    await page.waitForTimeout(300);
    assert(await cell.evaluate(el=>{
      const b=el.getBoundingClientRect();return b.bottom>0&&b.top<innerHeight-40;
    }),'refresh reset the scroll position');
    await cell.click();
    await field.fill('175 ms新增');await field.evaluate(el=>el.setSelectionRange(6,8,'backward'));
    await page.locator('#mds-mode-reading').click();
    doc=doc.replace('| 175 ms |','| 175 ms新增 |');await exact(doc);
    await page.locator('#mds-mode-live').click();
    await field.waitFor({timeout:3000});
    assert.deepEqual(await field.evaluate(el=>[el.value,el.selectionStart,el.selectionEnd,el.selectionDirection]),['175 ms新增',6,8,'backward']);
    await page.keyboard.insertText('实测');
    await page.locator('#mds-mode-source').click();
    doc=doc.replace('175 ms新增','175 ms实测');await exact(doc);
    await page.keyboard.insertText('@');
    await exact(doc.replace('175 ms实测','175 ms实测@'));
    await page.setViewportSize(size);
  });
  await step('wide tables expose the native Shift-wheel gesture only when clipped, in both views',async()=>{
    const size=page.viewportSize(), narrow={width:390,height:700};
    const row=value=>'| '+Array(10).fill(value).join(' | ')+' |';
    const doc=['# 发布清单','',row('项目'),row('---'),...Array(40).fill(row('测试'))].join('\n');
    await page.setViewportSize(narrow);await toSource(doc);
    await page.locator('.cm-content').focus();await page.keyboard.press('Control+Home');
    for(const mode of ['live','reading']){
      await page.locator('#mds-mode-'+mode).click();
      const box=page.locator(mode==='live'?'#mds-editor .table-scroll':'#mds-preview .table-scroll');
      await box.waitFor();await page.mouse.move(185,260);
      const hint=()=>box.evaluate(el=>!!el.closest('[title]')?.title.includes('Shift'));
      await until(hint,'wide table mouse hint');
      const top=()=>box.evaluate(el=>el.closest('.cm-scroller,#mds-reading').scrollTop);
      const y=await top();
      assert(await box.evaluate(el=>el.getBoundingClientRect().bottom>innerHeight));
      await page.keyboard.down('Shift');
      try{await page.mouse.wheel(0,100)}finally{await page.keyboard.up('Shift')}
      await until(()=>box.evaluate(el=>el.scrollLeft>50),'Shift+wheel');
      await page.mouse.wheel(100,0);
      await until(()=>box.evaluate(el=>el.scrollLeft>150),'trackpad horizontal delta');
      assert.equal(await top(),y);
      await page.mouse.wheel(0,140);
      await until(async()=>await top()>y+50,'ordinary vertical wheel');
      await page.setViewportSize({width:880,height:700});
      await until(async()=>!await hint(),'hint disappears when the table fits');
      await page.setViewportSize(narrow);
    }
    await exact(doc);await page.setViewportSize(size);
  });

  await step('reading and exporting leave the unsaved Markdown status visible',async()=>{
    const doc='# 尚未保存的修改\n\n准备发布';
    await toSource(doc);
    const status=page.locator('#mds-status');
    for(let i=0;i<2;i++){
      await page.locator('#mds-mode-reading').click();
      await page.locator('#mds-preview[data-render-state=ready]').waitFor();
      assert.match(await status.innerText(),/尚未保存/);
      if(!i)await page.locator('#mds-mode-live').click();
    }
    host.choose(path.join(dir,'unsaved-export.html'));
    await page.locator('#mds-export-html').click();
    await until(async()=>/HTML 已保存/.test(await status.textContent()),'export result');
    assert.match(await status.innerText(),/Markdown 未保存/);
    assert.notEqual(host.doc.saved,doc.replace(/\n/g,'\r\n'));
    await page.locator('#mds-save').click();
    await until(async()=>await status.textContent()==='已保存','actual Markdown save');
    assert.equal(await status.getAttribute('data-unsaved'),'false');
  });
  await step('grouped diagram keeps open arrows and copy feedback does not shift or pollute SVG',async()=>{
    const size=page.viewportSize();
    await toSource(['# 检查','',F+'mermaid','%% 复核','graph LR','subgraph Stage[编辑区]',
      'A[草稿] <--> B[复核]','end','B --> C[归档]',F].join('\n'));
    await page.locator('#mds-mode-reading').click();
    const figure=page.locator('#mds-preview[data-render-state=ready] figure.diagram');
    const bar=figure.locator('.mds-diagram-actions');
    await bar.waitFor();
    // Follow the rewritten SVG references, including the webview theme overrides.
    const arrows=await figure.locator('svg path.flowchart-link[marker-start]').evaluate(edge=>
      ['marker-start','marker-end'].map(attr=>{
        const id=edge.getAttribute(attr).match(/#([^)'"]+)/)[1];
        const path=edge.ownerSVGElement.getElementById(id).querySelector('path');
        return getComputedStyle(path).fill;
      }));
    assert.deepEqual(arrows,['none','none']);
    for(const width of [320,390,740]){
      await page.setViewportSize({width,height:710});
      const rects=await bar.locator('button').evaluateAll(items=>items.map(b=>[b.offsetTop,b.offsetWidth,b.getAttribute('aria-label'),b.title]));
      assert.equal(rects.length,6);assert.equal(new Set(rects.map(r=>r[0])).size,1);
      assert(rects.every(([,w,a,t])=>w>=26&&a&&t));
      const button=bar.getByRole('button',{name:'复制 SVG'});
      await button.focus();
      const top=()=>figure.locator(':scope > svg').evaluate(n=>n.getBoundingClientRect().top);
      const y=await top(),copies=host.clipboard.length;
      await button.press('Enter');
      await until(()=>host.clipboard.length===copies+1,'SVG copied');
      await until(async()=>/已复制/.test(await bar.innerText()),'SVG feedback');
      assert(await button.evaluate(b=>b===document.activeElement),'keyboard copy dropped focus');
      assert(await bar.locator('[role=status]').evaluate(e=>e.scrollWidth<=e.clientWidth+1),'clipped feedback');
      await page.keyboard.press('Tab');
      assert(await bar.getByRole('button',{name:'保存 PNG'}).evaluate(b=>b===document.activeElement));
      assert.equal(await top(),y);assert(!host.clipboard.at(-1).includes('mds-icon'));
    }
    await page.setViewportSize(size);
  });
  await step('search and replace fields line up without clipping in split editors',async()=>{
    const size=page.viewportSize();
    await toSource('# 查找示例\n\n检查内容');
    await page.locator('.cm-content').focus();await page.keyboard.press('Control+f');
    const panel=page.locator('.cm-search');
    for(const width of [320,390,540,621,920]){
      await page.setViewportSize({width,height:640});
      const result=await panel.evaluate(el=>{
        const a=el.querySelector('input[name=search]').getBoundingClientRect();
        const b=el.querySelector('input[name=replace]').getBoundingClientRect();
        return a.x===b.x&&a.width===b.width&&a.width>=80&&el.scrollWidth<=el.clientWidth+1;
      });
      assert(result,'misaligned at '+width);
    }
    await page.keyboard.press('Escape');await page.setViewportSize(size);
  });
  await step('a second click in wrapped table text keeps the draft and never selects the entire cell',async()=>{
    const size=page.viewportSize();await page.setViewportSize({width:390,height:740});
    const long='核对窗口位置与刷新结果'.repeat(6);
    const doc='# 复查\n\n| 项目 | 进度 | 处理结果 |\n| --- | --- | --- |\n| A | 等待 | '+long+' |\n| B | 通过 | 完成 |';
    await toSource(doc);await page.locator('.cm-content').focus();await page.keyboard.press('Control+Home');
    await page.locator('#mds-mode-live').click();
    const target=page.locator('[data-cell-row="1"][data-cell-column="2"]');
    const field=page.locator('.cm-live-cell-input:focus');
    const {x,y}=await target.evaluate(el=>{
      const r=document.createRange();r.setStart(el.firstChild,34);r.collapse(true);
      const p=r.getBoundingClientRect();return {x:p.left+0.4,y:(p.top+p.bottom)/2};
    });
    await page.mouse.click(x,y);await page.keyboard.insertText('甲');
    await page.mouse.click(x,y);await page.keyboard.insertText('乙');
    const changed=long.slice(0,34)+'乙甲'+long.slice(34);
    assert.equal(await field.inputValue(),changed);
    assert.equal(text(),doc);
    assert(await field.evaluate(el=>{
      const transfer=new DataTransfer();transfer.setData('text/plain','不能\n分行');
      return !el.dispatchEvent(new ClipboardEvent('paste',{clipboardData:transfer,bubbles:true,cancelable:true}));
    }));
    assert.equal(await field.inputValue(),changed);
    await field.evaluate(el=>el.setSelectionRange(34,36,'backward'));
    await page.keyboard.press('Control+s');await exact(doc.replace(long,changed));
    await page.waitForFunction(()=>!document.getElementById('mds-save').disabled);
    assert.deepEqual(await field.evaluate(el=>[el.selectionStart,el.selectionEnd,el.selectionDirection]),[34,36,'backward']);
    await page.keyboard.press('ArrowDown');assert.equal(await field.inputValue(),'完成');
    await page.keyboard.press('Escape');await page.setViewportSize(size);
  });

  await step('Shift+Up/Down selects code without hidden delimiters and linewise cut preserves both fences',async()=>{
    const clip=type=>page.locator('.cm-content').evaluate((el,type)=>{
      const data=new DataTransfer();
      el.dispatchEvent(new ClipboardEvent(type,{clipboardData:data,bubbles:true,cancelable:true}));
      return data.getData('text/plain');
    },type);
    const wrap=body=>'开头\n\n'+F+'js\n'+body+'\n'+F+'\n\n结尾';
    const source=wrap('first();\nlast();');
    await toSource(source);
    await page.locator('.cm-content').focus();await page.keyboard.press('Control+Home');
    await page.locator('#mds-mode-live').click();
    const body=page.locator('.cm-live-code-body');
    await body.first().click();await page.keyboard.press('End');await page.keyboard.press('Shift+ArrowUp');
    assert.equal(await clip('copy'),'first();');
    await body.last().click();await page.keyboard.press('Home');await page.keyboard.press('Shift+ArrowDown');
    assert.equal(await clip('copy'),'last();');
    await page.keyboard.insertText('updated();');await exact(wrap('first();\nupdated();'));
    assert.equal(await clip('cut'),'updated();');await exact(wrap('first();'));
    assert.equal(await clip('cut'),'first();');await exact(wrap(''));
    await page.keyboard.insertText('again();');await exact(wrap('again();'));
    await page.keyboard.press('Control+a');
    assert.equal(await clip('copy'),wrap('again();'));
  });
  await step('clicking the current mode, refreshing and saving keep keyboard ownership',async()=>{
    const size=page.viewportSize();await page.setViewportSize({width:390,height:550});
    let doc='正文\n\n'+('后续段落\n\n'.repeat(80));
    await toSource(doc);
    for(const mode of ['source','live']){
      await page.locator('#mds-mode-'+mode).click();
      await page.locator('.cm-content').focus();await page.keyboard.press('Control+Home');
      for(const id of ['mode-'+mode,'refresh']){
        await page.locator('#mds-'+id).click();
        assert(await page.locator('.cm-content:focus').count());
        await page.keyboard.press('k');doc=doc.replace('正文','k正文');await exact(doc);
      }
    }
    await page.locator('#mds-mode-reading').click();
    for(const id of ['mode-reading','refresh','save']){
      await page.locator('#mds-'+id).click();
      await page.locator('#mds-preview[data-render-state=ready]').waitFor();
      assert(await page.locator('#mds-reading:focus').count());
    }
    await page.keyboard.press('PageDown');
    await until(()=>page.locator('#mds-reading').evaluate(el=>el.scrollTop>100),'reading page down');
    await exact(doc);await page.setViewportSize(size);
  });
  await step('resource refresh keeps an active cell and its real selection',async()=>{
    let doc='标题\n\n| 章节 | 进度 |\n| --- | --- |\n| 验收 | 初稿 |';
    await toSource(doc);
    await page.locator('.cm-content').focus();await page.keyboard.press('Control+Home');
    await page.locator('#mds-mode-live').click();
    await page.locator('[data-cell-row="1"][data-cell-column="1"]').first().click();
    const field=page.locator('.cm-live-cell-input:focus');
    await field.fill('已经复测');await field.evaluate(el=>el.setSelectionRange(2,4,'backward'));
    await page.locator('#mds-refresh').click();
    await field.waitFor({timeout:2500});
    assert.deepEqual(await field.evaluate(el=>[el.value,el.selectionStart,el.selectionEnd,el.selectionDirection]),['已经复测',2,4,'backward']);
    await page.keyboard.press('x');await page.keyboard.press('Control+s');
    await exact(doc.replace('初稿','已经x'));
    await page.keyboard.press('Escape');
  });
  await step('soft wraps align below list text in narrow live views without editing the document',async()=>{
    const size=page.viewportSize();await page.setViewportSize({width:320,height:980});
    // An ordered list starting at 12 cannot interrupt a paragraph. Keep
    // the nested bullet together, then explicitly start the numbered list.
    const doc='# 标题\n\n'+['- ','  - ','\n12. ','13. ','\n- [x] '].map(prefix=>prefix+'检查视图和布局的细节'.repeat(5)).join('\n');
    await toSource(doc);
    await page.locator('.cm-content').focus();await page.keyboard.press('Control+Home');
    await page.locator('#mds-mode-live').click();
    const gaps=await page.locator('.cm-live-list-row').evaluateAll(rows=>rows.map(row=>{
      const walker=document.createTreeWalker(row,NodeFilter.SHOW_TEXT);
      let node;while((node=walker.nextNode())&&!node.data.includes('检查')){}
      const r=document.createRange();r.setStart(node,node.data.indexOf('检查'));r.setEnd(node,node.length);
      const rects=[...r.getClientRects()];return Math.abs(rects[0].x-rects[1].x);
    }));
    assert.equal(gaps.length,5);assert(gaps.every(g=>g<3),JSON.stringify(gaps));await exact(doc);
    await page.setViewportSize(size);
  });
  await step('undoing a pinyin conversion restores the preedit caret, then editing another cell keeps host undo',async()=>{
    const previous=page.viewportSize(), cdp=await page.context().newCDPSession(page);
    try{
      await page.setViewportSize({width:390,height:740});
      const long='调整中文段落内容与布局'.repeat(5);
      const doc='# 表格\n\n| 名称 | 内容 | 状态 |\n| --- | --- | --- |\n| 甲 | '+long+' | 通过 |';
      await toSource(doc);await page.locator('.cm-content').focus();await page.keyboard.press('Control+Home');
      await page.locator('#mds-mode-live').click();
      const field=page.locator('.cm-live-cell-input:focus');
      await page.locator('[data-cell-row="1"][data-cell-column="1"]').click();
      await field.evaluate(el=>{
        el.setSelectionRange(11,11);
        // Model the outer workbench claiming a history shortcut that escapes
        // from the field. The listener disappears with this table widget.
        el.parentElement.addEventListener('keydown',event=>{
          if(event.ctrlKey&&['z','y'].includes(event.key))event.preventDefault();
        });
      });
      for(const [pinyin,word] of [['ceshi','测试'],['biaoge','表格']]){
        await cdp.send('Input.imeSetComposition',{text:pinyin,selectionStart:pinyin.length,selectionEnd:pinyin.length});
        await cdp.send('Input.insertText',{text:word});
      }
      await field.evaluate(()=>new Promise(done=>setTimeout(done,0)));
      for(const pos of [13,11]){
        await page.keyboard.press('Control+z');
        assert.deepEqual(await field.evaluate(el=>[el.selectionStart,el.selectionEnd]),[pos,pos]);
      }
      assert.equal(await field.inputValue(),long);
      await page.keyboard.press('Control+y');
      assert.equal(await field.inputValue(),long.slice(0,11)+'测试'+long.slice(11));
      await page.keyboard.press('Control+z');
      await field.evaluate(el=>el.setSelectionRange(10,13,'backward'));
      await cdp.send('Input.imeSetComposition',{text:'ceshi',selectionStart:5,selectionEnd:5});
      await cdp.send('Input.insertText',{text:'测试'});
      await page.keyboard.press('Control+z');
      assert.equal(await field.inputValue(),long);
      assert.deepEqual(await field.evaluate(el=>[el.selectionStart,el.selectionEnd,el.selectionDirection]),[10,13,'backward']);
      await field.evaluate(el=>el.setSelectionRange(11,11));
      await page.keyboard.insertText('改');
      const change=doc.replace(long,long.slice(0,11)+'改'+long.slice(11));
      await page.keyboard.press('Tab');await exact(change);
      assert.equal(await field.inputValue(),'通过');
      await page.keyboard.press('Control+z');await exact(doc);
      await page.locator('[data-cell-column="2"]:focus').waitFor({timeout:3000});
      await page.keyboard.press('Control+y');await exact(change);
    }finally{await cdp.detach();await page.setViewportSize(previous)}
  });
  await step('a save queued at compositionend sees the committed code input exactly once',async()=>{
    const doc='# 组合输入\n\n'+F+'js\nrun();\n'+F+'\n\n尾注';
    await toSource(doc);
    await page.locator('#mds-mode-live').click();
    await page.locator('.cm-live-code-body').click();
    const cdp=await page.context().newCDPSession(page);
    try {
      const before=host.saves.length,version=host.doc.version;
      for(const type of ['rawKeyDown','keyUp'])await cdp.send('Input.dispatchKeyEvent',{type,key:'End',code:'End',windowsVirtualKeyCode:35});
      await cdp.send('Input.imeSetComposition',{text:'h',selectionStart:1,selectionEnd:1});
      await cdp.send('Input.imeSetComposition',{text:'han',selectionStart:3,selectionEnd:3});
      assert.equal(host.doc.version,version);
      await page.evaluate(()=>document.addEventListener('compositionend',()=>{
        queueMicrotask(()=>document.getElementById('mds-save').click());
      },{once:true}));
      await cdp.send('Input.insertText',{text:'汉'});
      const want=doc.replace('run();','run();汉');
      await exact(want);
      await until(()=>host.saves.length===before+1,'save after compositionend',2000);
      assert.equal(host.saves.at(-1).replace(/\r\n/g,'\n'),want);
      assert.equal(host.doc.version,version+1);
    } finally {await cdp.detach()}
  });
  await step('immediate save of a just-converted table cell includes the word and keeps focus',async()=>{
    const doc='首行\n\n| A | B |\n| --- | --- |\n| 原值 | 下一格 |';
    await toSource(doc);await page.locator('#mds-mode-live').click();
    await page.locator('[data-cell-row="1"][data-cell-column="0"]').click();
    const field=page.locator('.cm-live-cell-input:focus');
    const before=host.saves.length;
    await field.evaluate(el=>{
      el.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));
      el.value='原值中文';
      el.dispatchEvent(new InputEvent('input',{bubbles:true,isComposing:true,data:'中文'}));
      el.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true,data:'中文'}));
      el.dispatchEvent(new KeyboardEvent('keydown',{key:'s',ctrlKey:true,bubbles:true,cancelable:true}));
    });
    const want=doc.replace('原值','原值中文');
    await exact(want);
    await until(()=>host.saves.length===before+1,'cell save after compositionend');
    assert.equal(host.saves.at(-1).replace(/\r\n/g,'\n'),want);
    assert.equal(await field.inputValue(),'原值中文');
    await field.press('Escape');
  });
  assert.deepEqual(errors,[]);assert.deepEqual(requests,[]);
  console.log('Compiled webview + provider '+passed+'/53, zero page errors/remote requests. Native desktop host not simulated by this gate.');
 }finally{host.close();await context.close();await browser.close();await fs.rm(dir,{recursive:true,force:true});}
})().catch(err=>{console.error(err);process.exitCode=1});
