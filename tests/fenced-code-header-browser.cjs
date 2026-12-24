'use strict';
// Real Chromium native editor regression. All input documents are synthetic.
// QA_CHROMIUM_EXE=/path/to/chrome-headless-shell node tests/fenced-code-header-browser.cjs
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs');
const {pathToFileURL}=require('node:url');
const {chromium}=require('playwright-core');
const {build}=require('esbuild');
const {applyCodeMirrorPatch}=require('../scripts/patch-codemirror.cjs');
const root=path.resolve(__dirname,'..');
const fence='```';
const fixture=[
 '# 代码示例','',
 '普通段落 **保持格式**。','',
 fence+'javascript',
 'const answer = 42;',
 'const name = "你好";',
 fence,'',
 '另一段文字。','',
 '~~~python',
 'print("safe")',
 '~~~','',
 fence+'mermaid','flowchart TD',' A[输入] --> B[输出]',fence,'',
 '$$','x^2','$$','',
 '尾部文字。',''
].join('\n');
const opener=fixture.indexOf(fence+'javascript');
const body=fixture.indexOf('const answer');
const closing=fixture.indexOf(fence,opener+fence.length);
const openerLine=5,bodyLine=6,lastBodyLine=7,closingLine=8;
assert.equal(fixture.split('\n')[closingLine-1],fence);
const header=p=>p.locator('.cm-live-code-language');
const rich=p=>p.locator('.cm-live-rich-block[data-kind=fenced-code]');
const errors=[],remote=[];
let passed=0;
const test=async(name,fn)=>{await fn();passed++;console.log('PASS '+name)};
async function editorPage(browser,bundle,{width=1366,height=1000,dpi=1}={}){
 const context=await browser.newContext({offline:true,viewport:{width,height},deviceScaleFactor:dpi});
 const page=await context.newPage();
 page.on('pageerror',e=>errors.push(e.stack||e.message));
 page.on('request',r=>{if(/^https?:/i.test(r.url()))remote.push(r.url())});
 await page.setContent('<!doctype html><style>html,body{margin:0}#editor{height:100vh;width:100vw}</style><div id="editor"></div>');
 await page.addStyleTag({content:bundle.outputFiles.find(f=>f.path.endsWith('.css')).text});
 await page.addScriptTag({content:bundle.outputFiles.find(f=>f.path.endsWith('.js')).text});
 return{page,context};
}
async function prepare(p,source=fixture,pos=1){
 await p.evaluate(({source,pos})=>{editor.setText(source);editor.setLiveEdit(true);view.dispatch({selection:{anchor:pos},scrollIntoView:true});editor.focus();changes.length=0;window.copied=null},{source,pos});
 await p.waitForTimeout(40);
}
async function select(p,a,b=a){await p.evaluate(({a,b})=>{view.dispatch({selection:{anchor:a,head:b},scrollIntoView:true});editor.focus()},{a,b});}
const value=p=>p.evaluate(()=>editor.getText());
const changes=p=>p.evaluate(()=>window.changes.slice());
const cursor=p=>p.evaluate(()=>view.state.selection.main.head);
const cursorLine=p=>p.evaluate(()=>view.state.doc.lineAt(view.state.selection.main.head).number);
async function lineDOM(p,n){
 return p.evaluate(n=>{const l=view.state.doc.line(n);const at=view.domAtPos(l.from);const el=at.node.nodeType===Node.TEXT_NODE?at.node.parentElement:at.node;return el.closest('.cm-line')?.innerText||''},n);
}
async function waitHeader(p,label){
 await header(p).first().waitFor({state:'visible'});assert.equal(await header(p).first().textContent(),label);
}
async function clean(p,s){
 assert.equal(await value(p),s);assert.deepEqual(await changes(p),[]);assert.equal(await p.evaluate(()=>editor.undo()),false);
}
async function leaveAndEnter(p,label,source=fixture){
 await select(p,0);const block=rich(p).first();await block.waitFor({state:'visible'});await block.locator('.cm-live-edit-block').click();await waitHeader(p,label);assert.equal(await value(p),source);
}
async function capture(p,name){
 const dir=process.env.MDS_CODE_HEADER_SCREENSHOTS;if(!dir)return;
 fs.mkdirSync(dir,{recursive:true});await p.screenshot({path:path.join(dir,name+'.png')});
}
function nativeStub(info){
 const q=window.__headerReview={info,saved:[],states:[],menu:null,html:null};
 window.markdownNative={
  setOpenTabs:s=>q.states.push(s),recoverDrafts:async()=>[],openFile:async()=>q.info,
  saveFile:async args=>{q.saved.push(args);return {...q.info,path:args.path,text:args.text,mtimeMs:q.saved.length+100}},
  saveAs:async args=>{q.saved.push(args);return {...q.info,path:args.path||q.info.path,text:args.text,mtimeMs:q.saved.length+100}},
  saveDraft:async()=>true,clearDraft:async()=>true,confirmDiscard:async()=>false,
  listRecent:async()=>[],readAsset:async()=>null,resolveAsset:async()=>null,
  onMenuAction:cb=>q.menu=cb,onCloseProbe:()=>{},onCloseDeferred:()=>{},onExternalOpen:()=>{},drainExternalOpen:async()=>[],
  getViewMode:async()=>null,setViewMode:async()=>true,exportHtml:async arg=>{q.html=arg;return 'fixture.html'},
 };
}
async function actualApp(browser){
 const {clickControl}=require('./ui-controls.cjs');
 const context=await browser.newContext({offline:true,viewport:{width:1440,height:1000}});
 await context.addInitScript(nativeStub,{path:'/qa/code-header.md',name:'code-header.md',text:fixture,bom:true,eol:'\r\n',encoding:'utf8',mtimeMs:100});
 const p=await context.newPage();p.on('pageerror',e=>errors.push(e.stack||e.message));p.on('request',r=>{if(/^https?:/i.test(r.url()))remote.push(r.url())});
 try{
  await p.goto(pathToFileURL(path.join(root,'dist','index.html')).href);
  await clickControl(p,'open');await p.waitForFunction(()=>document.querySelector('#file-name')?.textContent==='code-header.md');
  await clickControl(p,'mode-live');
  const block=rich(p).first();await block.waitFor({state:'visible'});await block.locator('.cm-live-edit-block').click();await waitHeader(p,'javascript');
  assert.equal(await p.locator('#position').textContent(),'Ln 6, Col 1');
  // Actual keyboard editing in a source-preserving rich block.
  await p.keyboard.press('End');await p.keyboard.insertText(' // edited');
  const expected=fixture.replace('const answer = 42;','const answer = 42; // edited');
  await clickControl(p,'save');await p.waitForFunction(()=>__headerReview.saved.length>0);
  const saved=await p.evaluate(()=>__headerReview.saved.at(-1));
  assert.equal(saved.text,expected);assert.deepEqual([saved.bom,saved.eol,saved.encoding],[true,'\r\n','utf8']);
  await clickControl(p,'export-html');await p.waitForFunction(()=>!!__headerReview.html);
  assert.ok((await p.evaluate(()=>__headerReview.html.html)).includes('// edited'));
  await waitHeader(p,'javascript');await capture(p,'fenced-code-active-app-1440');
 }finally{await context.close()}
}
(async()=>{
 // This is the same deterministic pinned patch used by every production build.
 applyCodeMirrorPatch(root);
 const bundle=await build({stdin:{contents:`import {createEditor} from './src/renderer/editor.js';
   import {EditorView} from '@codemirror/view';
   window.changes=[];window.copied=null;
   window.editor=createEditor(document.querySelector('#editor'),{onChange:text=>changes.push(text)});
   window.view=EditorView.findFromDOM(document.querySelector('.cm-editor'));
   document.addEventListener('copy',e=>window.copied=e.clipboardData?.getData('text/plain'));
   `,resolveDir:root},bundle:true,write:false,format:'iife',outdir:'code-header-test',logLevel:'silent',loader:{'.woff':'dataurl','.woff2':'dataurl','.ttf':'dataurl'}});
 const browser=await chromium.launch({executablePath:process.env.QA_CHROMIUM_EXE||chromium.executablePath(),headless:true,args:['--disable-gpu']});
 let session;
 try{
  session=await editorPage(browser,bundle);const p=session.page;
  await test('actual code widget click exposes editable highlighted body and quiet language header only',async()=>{
   await prepare(p);await rich(p).first().locator('.cm-live-edit-block').click();await waitHeader(p,'javascript');
   assert.equal(await cursor(p),body);
   assert.equal((await lineDOM(p,openerLine)).trim(),'javascript');
   assert.equal(await lineDOM(p,bodyLine),'const answer = 42;');
   assert.equal((await lineDOM(p,closingLine)).trim(),'');
   const nativeColors=await p.evaluate(n=>{const pos=view.state.doc.line(n).from;const at=view.domAtPos(pos);const e=at.node.nodeType===3?at.node.parentElement:at.node;return [...e.closest('.cm-line').querySelectorAll('span')].map(el=>({s:el.textContent,color:getComputedStyle(el).color}))},bodyLine);
   assert(nativeColors.some(x=>x.s==='const'&&x.color!=='rgb(32, 33, 36)'),JSON.stringify(nativeColors));
   assert.equal(await rich(p).count(),1);
   assert.equal(await p.locator('.cm-live-rich-block[data-kind=mermaid]').count(),1);
   assert.equal(await p.locator('.cm-line.cm-activeLine').evaluate(e=>getComputedStyle(e).backgroundColor),'rgba(0, 0, 0, 0)');
   await clean(p,fixture);await capture(p,'fenced-code-active-1366');
  });
  await test('keyboard can enter both actual fences; leaving them hides the characters again',async()=>{
   await prepare(p,fixture,body);await waitHeader(p,'javascript');
   await p.keyboard.press('ArrowUp');assert.equal(await cursorLine(p),openerLine);
   assert.equal(await lineDOM(p,openerLine),fence+'javascript');assert.equal(await header(p).count(),0);
   await p.keyboard.press('ArrowDown');assert.equal(await cursorLine(p),bodyLine);await waitHeader(p,'javascript');
   await select(p,fixture.indexOf('const name'));await p.keyboard.press('ArrowDown');
   assert.equal(await cursorLine(p),closingLine);assert.equal(await lineDOM(p,closingLine),fence);
   await p.keyboard.press('ArrowUp');assert.equal(await cursorLine(p),lastBodyLine);assert.equal((await lineDOM(p,closingLine)).trim(),'');
   await select(p,0);assert.equal(await header(p).count(),0);assert.equal(await rich(p).count(),2);
   await clean(p,fixture);
  });
  await test('language label click enters canonical info string; language edit, history and re-render are exact',async()=>{
   await prepare(p,fixture,body);await waitHeader(p,'javascript');await header(p).click();
   assert.equal(await cursor(p),fixture.indexOf('javascript'));assert.equal(await lineDOM(p,openerLine),fence+'javascript');
   await p.keyboard.press('Shift+End');await p.keyboard.insertText('typescript');
   const expected=fixture.replace('javascript','typescript');assert.equal(await value(p),expected);assert.equal((await changes(p)).at(-1),expected);
   await select(p,expected.indexOf('const answer'));await waitHeader(p,'typescript');
   await p.evaluate(()=>editor.undo());assert.equal(await value(p),fixture);
   await select(p,body);await waitHeader(p,'javascript');
   await p.evaluate(()=>editor.redo());assert.equal(await value(p),expected);
   await p.evaluate(()=>editor.undo());assert.equal(await value(p),fixture);
  });
  await test('native body input and multiline paste preserve both hidden delimiters and whitespace',async()=>{
   await prepare(p,fixture,body+6);await p.keyboard.insertText('new_');
   const edited=fixture.slice(0,body+6)+'new_'+fixture.slice(body+6);
   assert.equal(await value(p),edited);assert.equal((await changes(p)).at(-1),edited);
   assert.equal(await header(p).textContent(),'javascript');assert.equal((await lineDOM(p,closingLine)).trim(),'');
   await p.evaluate(()=>editor.undo());assert.equal(await value(p),fixture);
   await p.evaluate(()=>editor.redo());assert.equal(await value(p),edited);
   await prepare(p,fixture,body);await p.keyboard.press('End');
   const at=await cursor(p),paste='\nconst another = 1;\n';
   await p.keyboard.insertText(paste);const multi=fixture.slice(0,at)+paste+fixture.slice(at);
   assert.equal(await value(p),multi);assert.equal((await changes(p)).at(-1),multi);
   await p.evaluate(()=>editor.undo());assert.equal(await value(p),fixture);
  });
  await test('native Chinese composition maps header/closing safely and publishes only final source',async()=>{
   const offset=fixture.indexOf('你好')+1;await prepare(p,fixture,offset);
   const cdp=await p.context().newCDPSession(p);
   await cdp.send('Input.imeSetComposition',{text:'zhong',selectionStart:5,selectionEnd:5});
   assert.equal(await value(p),fixture.slice(0,offset)+'zhong'+fixture.slice(offset));
   assert.deepEqual(await changes(p),[]);assert.equal(await header(p).textContent(),'javascript');
   assert.equal(await p.evaluate(()=>editor.captureState()),null);
   await cdp.send('Input.insertText',{text:'中'});await p.waitForTimeout(150);await cdp.detach();
   const expected=fixture.slice(0,offset)+'中'+fixture.slice(offset);
   assert.equal(await value(p),expected);assert.deepEqual(await changes(p),[expected]);
   assert.equal((await lineDOM(p,closingLine)).trim(),'');
   await p.evaluate(()=>editor.undo());assert.equal(await value(p),fixture);
  });
  await test('source selection across fences exposes raw delimiters, copies exact bytes, deletes and undoes',async()=>{
   await prepare(p,fixture,body);const end=closing+fence.length;
   await select(p,opener,end);
   assert.equal(await header(p).count(),0);
   assert.equal(await lineDOM(p,openerLine),fence+'javascript');assert.equal(await lineDOM(p,closingLine),fence);
   await p.keyboard.press('Control+c');assert.equal(await p.evaluate(()=>copied),fixture.slice(opener,end));
   await p.keyboard.press('Backspace');assert.equal(await value(p),fixture.slice(0,opener)+fixture.slice(end));
   await p.evaluate(()=>editor.undo());assert.equal(await value(p),fixture);
   await select(p,body);await p.keyboard.press('Control+a');await p.keyboard.press('Control+c');assert.equal(await p.evaluate(()=>copied),fixture);
  });
  await test('EOF code fences and trailing blanks survive native Enter, input, Undo/Redo and body edit',async()=>{
   for(const ending of ['', '\n\n']){
    const doc=[fence+'js','const a = 1;',fence].join('\n')+ending;
    await prepare(p,doc,doc.indexOf('const'));await waitHeader(p,'js');assert.equal(await value(p),doc);
    await p.keyboard.press('Control+End');assert.equal(await cursor(p),doc.length);
    await p.keyboard.press('Enter');const afterEnter=doc+'\n';assert.equal(await value(p),afterEnter);
    await p.waitForTimeout(600);await p.keyboard.insertText('LATEST-EOF');
    const afterText=afterEnter+'LATEST-EOF';assert.equal(await value(p),afterText);
    await p.evaluate(()=>editor.undo());assert.equal(await value(p),afterEnter);
    await p.evaluate(()=>editor.undo());assert.equal(await value(p),doc);
    await p.evaluate(()=>editor.redo());assert.equal(await value(p),afterEnter);
    await p.evaluate(()=>editor.redo());assert.equal(await value(p),afterText);
    await prepare(p,doc,doc.indexOf('a ='));await p.keyboard.insertText('new_');
    assert.equal(await value(p),doc.replace('a =','new_a ='));
    await p.evaluate(()=>editor.undo());assert.equal(await value(p),doc);
   }
  });
  await test('tilde/plain/unknown languages, unclosed/empty/nested fallback and Mermaid/math remain unchanged',async()=>{
   for(const [doc,label,at] of [['~~~\ntext\n~~~','代码',4],['~~~unknown-language\ntext\n~~~','unknown-language',20]]){
    await prepare(p,doc,at);await waitHeader(p,label);assert.equal((await lineDOM(p,3)).trim(),'');await clean(p,doc);
   }
   const malformed=fence+'javascript\nconst x = 1;';
   await prepare(p,malformed,malformed.indexOf('const'));
   assert.equal(await header(p).count(),0);assert.equal(await lineDOM(p,1),fence+'javascript');await clean(p,malformed);
   const empty=fence+'js\n'+fence;
   await prepare(p,empty,empty.length);assert.equal(await header(p).count(),0);assert.equal(await lineDOM(p,1),fence+'js');await clean(p,empty);
   const nested='> '+fence+'js\n> const x = 1;\n> '+fence;
   await prepare(p,nested,nested.indexOf('const'));
   assert.equal(await header(p).count(),0);assert.equal((await lineDOM(p,1)).includes(fence+'js'),true);await clean(p,nested);
   await prepare(p,fixture,fixture.indexOf('flowchart TD'));
   assert.equal(await header(p).count(),0);
   await p.locator('.cm-live-active-diagram[data-kind=mermaid]').waitFor({state:'visible'});
   assert.equal(await lineDOM(p,16),fence+'mermaid');
   await select(p,fixture.indexOf('x^2'));assert.equal(await header(p).count(),0);
   assert.equal(await lineDOM(p,21),'$$');assert.equal(await lineDOM(p,23),'$$');await clean(p,fixture);
  });
  await session.context.close();session=null;
  await test('narrow 390 CSS / 150% synthetic DPI header remains visible and clickable',async()=>{
   session=await editorPage(browser,bundle,{width:390,height:850,dpi:1.5});const pg=session.page;
   await prepare(pg,fixture,body);await waitHeader(pg,'javascript');
   const r=await header(pg).boundingBox();assert.ok(r.width>20&&r.x>=0&&r.x+r.width<=390);
   await capture(pg,'fenced-code-active-390');await header(pg).click();assert.equal(await cursor(pg),opener+fence.length);
   assert.equal(await lineDOM(pg,openerLine),fence+'javascript');await clean(pg,fixture);
   await session.context.close();session=null;
  });
  await test('bundled actual app real menu Save + HTML export retain exact source while code header is active',()=>actualApp(browser));
  assert.deepEqual(errors,[]);assert.deepEqual(remote,[]);
  console.log('Fenced code header: '+passed+' pass / 0 fail, zero outside requests/page errors');
 }finally{await session?.context.close().catch(()=>{});await browser.close()}
})().catch(e=>{console.error('Fenced code header failed after '+passed+' scenarios',e,{errors,remote});process.exitCode=1});
