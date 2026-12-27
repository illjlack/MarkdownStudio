'use strict';
// Native body editing regression in real Chromium. Fixtures are synthetic;
// click coordinates come from DOM glyph rectangles, not CM source coordinates.
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs');
const {pathToFileURL}=require('node:url');
const {chromium}=require('playwright-core');
const {build}=require('esbuild');
const {applyCodeMirrorPatch}=require('../scripts/patch-codemirror.cjs');
const root=path.resolve(__dirname,'..');
const F='```';
const sample=[F+'javascript','const title = "Hello Markdown";','console.log(title);',F].join('\n');
const fixture=['前文 **保留**。','',sample,'','后文。',''].join('\n');
const body=fixture.indexOf('const title'),bodyEnd=fixture.indexOf('\n'+F,body);
const open=fixture.indexOf(F),closeEnd=bodyEnd+1+F.length;
const header=p=>p.locator('.cm-live-code-language');
const rich=p=>p.locator('.cm-live-rich-block[data-kind=fenced-code]');
const errors=[],remote=[];let passed=0;
const test=async(name,fn)=>{await fn();passed++;console.log('PASS '+name)};
async function editorPage(browser,bundle,{width=1366,height=950,dpi=1.25}={}){
 const context=await browser.newContext({offline:true,viewport:{width,height},deviceScaleFactor:dpi});
 const page=await context.newPage();
 page.on('pageerror',e=>errors.push(e.stack||e.message));
 page.on('console',e=>{if(e.type()==='error')errors.push(e.text())});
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
async function select(p,a,b=a){
 await p.evaluate(({a,b})=>{view.dispatch({selection:{anchor:a,head:b},scrollIntoView:true});editor.focus()},{a,b});
 await p.waitForTimeout(20);
}
const value=p=>p.evaluate(()=>editor.getText());
const changes=p=>p.evaluate(()=>window.changes.slice());
const cursor=p=>p.evaluate(()=>view.state.selection.main.head);
const cursorLine=p=>p.evaluate(()=>view.state.doc.lineAt(view.state.selection.main.head).number);
const caret=p=>p.evaluate(()=>{const x=view.state.selection.main.head,l=view.state.doc.lineAt(x),r=view.coordsAtPos(x);return{line:l.number,col:x-l.from,x:r.left,y:(r.top+r.bottom)/2}});
const geometry=p=>p.locator('.cm-live-code-body').evaluateAll(es=>es.map(e=>{const b=e.getBoundingClientRect();return [b.x,b.y,b.width,b.height]}));
async function lineDOM(p,n){
 return p.evaluate(n=>{const l=view.state.doc.line(n);const at=view.domAtPos(l.from);const el=at.node.nodeType===Node.TEXT_NODE?at.node.parentElement:at.node;return el.closest('.cm-line')?.innerText||''},n);
}
async function quiet(p,label='javascript'){
 assert.equal(await header(p).first().textContent(),label);
 assert.equal(await rich(p).count(),0);
 assert.ok(!(await p.locator('.cm-live-code-header,.cm-live-code-footer,.cm-live-code-empty').allTextContents()).join('').includes(F),'literal fence exposed');
}
async function clean(p,s){
 assert.equal(await value(p),s);assert.deepEqual(await changes(p),[]);assert.equal(await p.evaluate(()=>editor.undo()),false);
}
async function capture(p,name){
 const dir=process.env.MDS_CODE_HEADER_SCREENSHOTS;if(!dir)return;
 fs.mkdirSync(dir,{recursive:true});await p.screenshot({path:path.join(dir,name+'.png')});
}
// A real DOM Range at a text glyph boundary (not view.coordsAtPos). Clicking
// this point must land at its original source column, including indentation.
async function glyph(p,bodyIndex,col){
 return p.locator('.cm-live-code-body').nth(bodyIndex).evaluate((el,col)=>{
  const walker=document.createTreeWalker(el,NodeFilter.SHOW_TEXT);let n,offset=col;
  while(n=walker.nextNode()){
   if(offset<=n.length){
    const range=document.createRange();range.setStart(n,offset);range.collapse(true);
    const rect=range.getBoundingClientRect();
    if(rect.height)return {x:rect.left+.15,y:(rect.top+rect.bottom)/2};
   }
   offset-=n.length;
  }
  throw Error('Missing physical DOM glyph '+col);
 },col);
}
async function clickGlyph(p,bodyIndex,col,line){
 const xy=await glyph(p,bodyIndex,col);
 await p.mouse.click(xy.x,xy.y); await p.waitForTimeout(30);
 const at=await caret(p);
 assert.deepEqual([at.line,at.col],[line,col],JSON.stringify({xy,at}));
 assert.ok(Math.abs(at.x-xy.x)<1.5,JSON.stringify({xy,at}));
 assert.ok(Math.abs(at.y-xy.y)<3,JSON.stringify({xy,at}));
 return at;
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
 const context=await browser.newContext({offline:true,viewport:{width:1366,height:950},deviceScaleFactor:1.25});
 await context.addInitScript(nativeStub,{path:'/qa/code-body.md',name:'code-body.md',text:sample,bom:true,eol:'\r\n',encoding:'utf8',mtimeMs:100});
 const p=await context.newPage();p.on('pageerror',e=>errors.push(e.stack||e.message));p.on('request',r=>{if(/^https?:/i.test(r.url()))remote.push(r.url())});
 try{
  await p.goto(pathToFileURL(path.join(root,'dist','index.html')).href);
  await clickControl(p,'open');await p.waitForFunction(()=>document.querySelector('#file-name')?.textContent==='code-body.md');
  await clickControl(p,'mode-live');
  await p.locator('.cm-live-code-body').nth(1).waitFor({state:'visible'});
  assert.equal(await p.locator('#position').textContent(),'Ln 2, Col 1');
  const before=await geometry(p);await capture(p,'actual-app-code-idle');
  for(const [i,col] of [[0,1],[0,11],[0,29],[1,1],[1,9],[1,18]]){
    const xy=await glyph(p,i,col);await p.mouse.click(xy.x,xy.y);await p.waitForTimeout(30);
    assert.equal(await p.locator('#position').textContent(),'Ln '+(i+2)+', Col '+(col+1));
    assert.deepEqual(await geometry(p),before);
  }
  await capture(p,'actual-app-code-active');
  await header(p).click();assert.equal(await p.locator('.cm-live-code-header').innerText(),F+'javascript');
  assert.equal(await p.locator('#position').textContent(),'Ln 1, Col 4');
  await capture(p,'actual-app-explicit-opening-fence');
  await p.keyboard.press('Home');await p.keyboard.press('Shift+End');await p.keyboard.insertText(F+'cpp');
  assert.equal(await p.locator('.cm-live-code-header').innerText(),F+'cpp');
  await p.keyboard.press('Escape');await quiet(p,'cpp');
  const xy=await glyph(p,1,9);await p.mouse.click(xy.x,xy.y);
  await p.keyboard.press('End');await p.keyboard.insertText(' // edited');
  const expected=sample.replace(F+'javascript',F+'cpp').replace('console.log(title);','console.log(title); // edited');
  await clickControl(p,'save');await p.waitForFunction(()=>__headerReview.saved.length>0);
  const saved=await p.evaluate(()=>__headerReview.saved.at(-1));
  assert.equal(saved.text,expected);assert.deepEqual([saved.bom,saved.eol,saved.encoding],[true,'\r\n','utf8']);
  await clickControl(p,'export-html');await p.waitForFunction(()=>!!__headerReview.html);
  assert.ok((await p.evaluate(()=>__headerReview.html.html)).includes('// edited'));
  await quiet(p,'cpp');
  await capture(p,'actual-app-code-save');
 }finally{await context.close()}
}
(async()=>{
 applyCodeMirrorPatch(root);
 const bundle=await build({stdin:{contents:`import {createEditor} from './src/renderer/editor.js';
   import {EditorView} from '@codemirror/view';
   window.changes=[];window.copied=null;
   window.editor=createEditor(document.querySelector('#editor'),{onChange:text=>changes.push(text)});
   window.view=EditorView.findFromDOM(document.querySelector('.cm-editor'));
   document.addEventListener('copy',e=>window.copied=e.clipboardData?.getData('text/plain'));
   `,resolveDir:root},bundle:true,write:false,format:'iife',outdir:'code-body-test',logLevel:'silent',loader:{'.woff':'dataurl','.woff2':'dataurl','.ttf':'dataurl'}});
 const browser=await chromium.launch({executablePath:process.env.QA_CHROMIUM_EXE||chromium.executablePath(),headless:true,args:['--disable-gpu']});
 let session;
 try{
  session=await editorPage(browser,bundle);const p=session.page;
  await test('real glyph clicks on both user-example lines preserve line/column and geometry from inactive/active states',async()=>{
   await prepare(p);await quiet(p);
   const before=await geometry(p);await capture(p,'code-body-inactive');
   for(const [line,col] of [[4,1],[4,11],[4,29],[5,1],[5,9],[5,18]]){
    await select(p,1);
    await clickGlyph(p,line-4,col,line);
    assert.deepEqual(await geometry(p),before,'focus changed physical code geometry');
    await quiet(p);
    await clean(p,fixture);
   }
   for(const [line,col] of [[4,6],[5,3],[4,30],[5,15]]) {
    await clickGlyph(p,line-4,col,line);
    assert.deepEqual(await geometry(p),before);
   }
   await capture(p,'code-body-focused');await clean(p,fixture);
   const nativeColors=await p.locator('.cm-live-code-body').first().evaluate(el=>[...el.querySelectorAll('span')].map(x=>({s:x.textContent,color:getComputedStyle(x).color})));
   assert(nativeColors.some(x=>x.s==='const'&&x.color!=='rgb(32, 33, 36)'),JSON.stringify(nativeColors));
  });
  await test('literal user sample pasted from empty live editor, click body and edit exact source',async()=>{
   await prepare(p,'',0);
   await p.keyboard.insertText(sample);
   assert.equal(await value(p),sample);await quiet(p);
   await clickGlyph(p,1,9,3);
   const at=await cursor(p);await p.keyboard.insertText('X');
   assert.equal(await value(p),sample.slice(0,at)+'X'+sample.slice(at));
   await p.evaluate(()=>editor.undo());assert.equal(await value(p),sample);
  });
  await test('real clicks in indentation and across spaces use canonical body positions',async()=>{
   const src=['before','',F+'javascript','    const x = 1;','  console.log(x);',F,'after'].join('\n');
   await prepare(p,src,1);const before=await geometry(p);
   for(const [i,col] of [[0,1],[0,3],[0,4],[0,9],[1,1],[1,2],[1,14]]){
    await clickGlyph(p,i,col,i+4);assert.deepEqual(await geometry(p),before);await quiet(p);
   }
   await clean(p,src);
  });
  await test('actual pointer drag selects body text and Tab indentation glyphs retain source offsets',async()=>{
   await prepare(p);
   const a=await glyph(p,0,6),z=await glyph(p,1,11);
   await p.mouse.move(a.x,a.y);await p.mouse.down();await p.mouse.move(z.x,z.y,{steps:12});await p.mouse.up();
   const selection=await p.evaluate(()=>editor.getSelection());
   const wanted=fixture.slice(body+6,fixture.indexOf('console.log')+11);
   assert.equal(fixture.slice(selection.from,selection.to),wanted);await p.keyboard.press('Control+c');
   assert.equal(await p.evaluate(()=>copied),wanted);await quiet(p);await clean(p,fixture);
   const tabbed=[F+'javascript','\tconst value=1;','\t  console.log(value);',F].join('\n');
   await prepare(p,tabbed,tabbed.indexOf('const'));
   // Target actual text glyph after CM's tab-rendering span. Text-node
   // offsets here are deliberately not derived from CM coordinates.
   const xy=await p.locator('.cm-live-code-body').first().evaluate(el=>{
    const w=document.createTreeWalker(el,NodeFilter.SHOW_TEXT);let n;
    while(n=w.nextNode())if(n.textContent==='const'){const r=document.createRange();r.setStart(n,2);r.collapse(true);const b=r.getBoundingClientRect();return{x:b.left+.1,y:(b.top+b.bottom)/2};}
    throw Error('No native const token');
   });
   await p.mouse.click(xy.x,xy.y);assert.equal(await cursor(p),tabbed.indexOf('const')+2);await clean(p,tabbed);
  });
  await test('arrow navigation enters and leaves body without exposing fences or selecting phantom rows',async()=>{
   await prepare(p,fixture,fixture.indexOf('\n\n')+1);
   await p.keyboard.press('ArrowDown');assert.equal(await cursorLine(p),4);
   await p.keyboard.press('ArrowUp');assert.equal(await cursorLine(p),2);
   await p.keyboard.press('ArrowRight');assert.equal(await cursor(p),body);
   await p.keyboard.press('ArrowLeft');assert.equal(await cursorLine(p),2);
   await select(p,bodyEnd);await p.keyboard.press('ArrowDown');assert.equal(await cursorLine(p),7);
   await p.keyboard.press('ArrowUp');assert.equal(await cursorLine(p),5);
   await p.keyboard.press('End');await p.keyboard.press('ArrowRight');assert.equal(await cursorLine(p),7);
   await p.keyboard.press('ArrowLeft');assert.equal(await cursor(p),bodyEnd);
   await quiet(p);await clean(p,fixture);
  });
  await test('explicit header click reveals exact opening fence, Home/End and language editing preserve body geometry',async()=>{
   await prepare(p,fixture,body);const before=await geometry(p);await header(p).click();
   assert.equal(await cursor(p),fixture.indexOf('javascript'));assert.equal(await lineDOM(p,3),F+'javascript');
   assert.deepEqual(await geometry(p),before);assert.equal(await lineDOM(p,6),'');
   await capture(p,'explicit-opening-fence-source');
   await p.keyboard.press('Home');assert.equal(await cursor(p),open);
   await p.keyboard.press('Backspace');assert.equal(await value(p),fixture);
   await p.keyboard.press('Shift+End');await p.keyboard.press('Control+c');
   assert.equal(await p.evaluate(()=>copied),F+'javascript');
   await p.keyboard.press('Home');for(let i=0;i<3;i++)await p.keyboard.press('ArrowRight');
   assert.equal(await cursor(p),fixture.indexOf('javascript'));
   await p.keyboard.press('Shift+End');await p.keyboard.insertText('typescript');
   const expected=fixture.replace('javascript','typescript');assert.equal(await value(p),expected);
   assert.equal(await lineDOM(p,3),F+'typescript');
   await p.keyboard.press('End');await p.keyboard.press('Delete');assert.equal(await value(p),expected);
   await p.keyboard.press('Enter');await quiet(p,'typescript');assert.equal(await cursorLine(p),4);
   assert.deepEqual(await geometry(p),before);
   await p.evaluate(()=>editor.undo());assert.equal(await value(p),fixture);await select(p,body);await quiet(p);
   await p.evaluate(()=>editor.redo());assert.equal(await value(p),expected);
   await p.evaluate(()=>editor.undo());assert.equal(await value(p),fixture);
  });
  await test('exact original backtick length, tilde, indentation, trailing spaces and explicit header glyph clicks',async()=>{
   const variants=[
    {top:'  '+F+'`cpp  ',bottom:'  '+F+'`',label:'cpp'},
    {top:' ~~~python  ',bottom:' ~~~~~',label:'python'},
    {top:F,bottom:F,label:'代码'},
   ];
   for(const {top,bottom,label} of variants){
    const src=['前文','',top,'    int value = 1;',bottom,'','后文'].join('\n');
    await prepare(p,src,1);await quiet(p,label);const before=await geometry(p);
    await header(p).click();assert.equal(await lineDOM(p,3),top);
    assert.equal(await lineDOM(p,5),'');assert.deepEqual(await geometry(p),before);
    // Click an actual raw opening-fence glyph boundary, not a programmatic
    // source offset; the selection must point into the original delimiter.
    const xy=await p.locator('.cm-live-code-header').evaluate(el=>{
     const walker=document.createTreeWalker(el,NodeFilter.SHOW_TEXT);let n;
     while(n=walker.nextNode()){
      const at=n.textContent.search(/[`~]/);if(at<0)continue;
      const r=document.createRange();r.setStart(n,at+1);r.collapse(true);
      const b=r.getBoundingClientRect();return{x:b.left+.1,y:(b.top+b.bottom)/2};
     }throw Error('missing raw opening glyph');
    });
    await p.mouse.click(xy.x,xy.y);assert.equal(await cursor(p),src.indexOf(top)+top.search(/[`~]/)+1);
    await p.keyboard.press('Home');await p.keyboard.press('Shift+End');await p.keyboard.press('Control+c');
    assert.equal(await p.evaluate(()=>copied),top);
    await p.keyboard.press('Escape');await quiet(p,label);assert.deepEqual(await geometry(p),before);await clean(p,src);
   }
  });
  await test('deliberate opening delimiter removal falls back raw; keyboard undo/redo and repair retain explicit header',async()=>{
   await prepare(p,fixture,body);await header(p).click();await p.keyboard.press('Home');
   for(let i=0;i<3;i++)await p.keyboard.press('Shift+ArrowRight');
   await p.keyboard.press('Delete');
   const removed=fixture.slice(0,open)+fixture.slice(open+3);
   assert.equal(await value(p),removed);assert.equal(await lineDOM(p,3),'javascript');
   assert.equal(await p.locator('.cm-live-code-body').count(),0);
   await p.keyboard.press('Control+z');assert.equal(await value(p),fixture);
   assert.equal(await lineDOM(p,3),F+'javascript');assert.equal(await header(p).count(),0);
   await p.keyboard.press(process.platform==='win32'?'Control+y':'Control+Shift+z');assert.equal(await value(p),removed);
   await p.keyboard.press('Home');await p.keyboard.insertText(F);assert.equal(await value(p),fixture);
   assert.equal(await lineDOM(p,3),F+'javascript');assert.equal(await header(p).count(),0);
   // Deleting the entire opening line is an ordinary, exact source edit.
   await p.keyboard.press('Home');await p.keyboard.press('Shift+End');await p.keyboard.press('Backspace');
   const noHeader=fixture.slice(0,open)+fixture.slice(fixture.indexOf('\n',open));
   assert.equal(await value(p),noHeader);assert.equal(await p.locator('.cm-live-code-body').count(),0);
   await p.keyboard.press('Control+z');assert.equal(await value(p),fixture);assert.equal(await lineDOM(p,3),F+'javascript');
   await p.keyboard.press('Escape');await quiet(p);
   assert.equal(await value(p),fixture);
   // Undo a deliberately invalid header *after* exiting the explicit edit.
   // A newly recognized hidden opener must not strand the native IME caret.
   await prepare(p,fixture,body);await header(p).click();
   await p.keyboard.press('Home');for(let i=0;i<3;i++)await p.keyboard.press('Shift+ArrowRight');
   await p.keyboard.press('Delete');assert.equal(await value(p),removed);
   await p.keyboard.press('Escape');await p.keyboard.press('Control+z');
   assert.equal(await value(p),fixture);await quiet(p);
   await p.waitForTimeout(20);assert.equal(await cursorLine(p),4,'Undo restored valid block; caret must be native body, not hidden opener');
   const at=await cursor(p),cdp=await p.context().newCDPSession(p);
   await cdp.send('Input.imeSetComposition',{text:'zhong',selectionStart:5,selectionEnd:5});
   await cdp.send('Input.insertText',{text:'中'});await p.waitForTimeout(150);await cdp.detach();
   assert.equal(await value(p),fixture.slice(0,at)+'中'+fixture.slice(at));
   assert.equal(await p.evaluate(()=>editor.isInputPending()),false);
  });
  await test('header language deletion, body click, toolbar blur and Chinese IME are lossless; Escape exits not undo',async()=>{
   await prepare(p,fixture,body);const before=await geometry(p);await header(p).click();
   await p.keyboard.press('Shift+End');await p.keyboard.press('Delete');
   const noLang=fixture.replace(F+'javascript',F);assert.equal(await value(p),noLang);
   assert.equal(await lineDOM(p,3),F);
   await p.keyboard.press('Escape');await quiet(p,'代码');
   assert.equal(await value(p),noLang);await p.evaluate(()=>editor.undo());assert.equal(await value(p),fixture);
   await select(p,body);await header(p).click();
   // Blur to a real other focusable control collapses the valid header
   // without stealing focus or changing any canonical source bytes.
   await p.evaluate(()=>{const b=document.createElement('button');b.id='outside-header';b.textContent='other';
      b.style.cssText='position:absolute;right:0;top:0;z-index:10';document.body.append(b)});
   await p.locator('#outside-header').click();await header(p).waitFor({state:'visible'});
   assert.equal(await p.evaluate(()=>document.activeElement.id),'outside-header');
   assert.equal(await value(p),fixture);assert.deepEqual(await geometry(p),before);
   await header(p).click();
   const at=await cursor(p),cdp=await p.context().newCDPSession(p);await p.evaluate(()=>changes.length=0);
   await cdp.send('Input.imeSetComposition',{text:'zhong',selectionStart:5,selectionEnd:5});
   assert.equal(await value(p),fixture.slice(0,at)+'zhong'+fixture.slice(at));assert.deepEqual(await changes(p),[]);
   assert.equal(await lineDOM(p,3),F+'zhongjavascript');
   await cdp.send('Input.insertText',{text:'中'});await p.waitForTimeout(150);await cdp.detach();
   const expected=fixture.slice(0,at)+'中'+fixture.slice(at);
   assert.equal(await value(p),expected);assert.deepEqual(await changes(p),[expected]);
   assert.equal(await p.evaluate(()=>editor.isInputPending()),false);assert.equal(await lineDOM(p,3),F+'中javascript');
   await p.keyboard.press('Escape');await quiet(p,'中javascript');assert.equal(await value(p),expected);
   await p.evaluate(()=>editor.undo());assert.equal(await value(p),fixture);await select(p,body);await quiet(p);
   // A real body click, rather than header blur, also ends explicit editing.
   await header(p).click();await clickGlyph(p,1,9,5);await quiet(p);assert.equal(await value(p),fixture);
   await p.evaluate(()=>document.querySelector('#outside-header')?.remove());
  });
  await test('body typing, Enter, multiline paste, selection copy and Undo/Redo preserve full source',async()=>{
   await prepare(p,fixture,body+6);await p.keyboard.insertText('new_');
   const edited=fixture.slice(0,body+6)+'new_'+fixture.slice(body+6);assert.equal(await value(p),edited);await quiet(p);
   await p.evaluate(()=>editor.undo());assert.equal(await value(p),fixture);
   await p.evaluate(()=>editor.redo());assert.equal(await value(p),edited);
   await prepare(p,fixture,body);await p.keyboard.press('End');
   const at=await cursor(p),paste='\nconst another = 1;\n';
   await p.keyboard.insertText(paste);const multi=fixture.slice(0,at)+paste+fixture.slice(at);
   assert.equal(await value(p),multi);assert.equal((await changes(p)).at(-1),multi);
   await p.evaluate(()=>editor.undo());assert.equal(await value(p),fixture);
   await select(p,body);await p.keyboard.press('End');const end=await cursor(p);
   await p.keyboard.press('Enter');assert.equal(await value(p),fixture.slice(0,end)+'\n'+fixture.slice(end));
   await p.evaluate(()=>editor.undo());assert.equal(await value(p),fixture);
   await select(p,body,bodyEnd);await p.keyboard.press('Control+c');assert.equal(await p.evaluate(()=>copied),fixture.slice(body,bodyEnd));
   await p.keyboard.insertText('newCode();');assert.equal(await value(p),fixture.slice(0,body)+'newCode();'+fixture.slice(bodyEnd));
   await p.evaluate(()=>editor.undo());assert.equal(await value(p),fixture);
  });
  await test('boundary deletion, Ctrl+word deletion, and deletion of all body chars never damage fences',async()=>{
   await prepare(p,fixture,body);
   await p.keyboard.press('Backspace');await p.keyboard.press('Control+Backspace');assert.equal(await value(p),fixture);
   await select(p,bodyEnd);await p.keyboard.press('Delete');await p.keyboard.press('Control+Delete');assert.equal(await value(p),fixture);
   await clean(p,fixture);
   await select(p,body,bodyEnd);await p.keyboard.press('Backspace');
   const empty=fixture.slice(0,body)+fixture.slice(bodyEnd);assert.equal(await value(p),empty);
   assert.equal(await p.locator('.cm-live-code-body').count(),1);await quiet(p);
   await p.keyboard.press('Backspace');await p.keyboard.press('Delete');assert.equal(await value(p),empty);
   await p.waitForTimeout(600);await p.keyboard.insertText('hello()');assert.equal(await value(p),fixture.slice(0,body)+'hello()'+fixture.slice(bodyEnd));
   await p.evaluate(()=>editor.undo());assert.equal(await value(p),empty);
   await p.evaluate(()=>editor.undo());assert.equal(await value(p),fixture);
  });
  await test('whole block/document copy and delete are canonical, partial fence-crossing deletion is refused',async()=>{
   await prepare(p,fixture,body);await select(p,open,closeEnd);await quiet(p);
   await p.keyboard.press('Control+c');assert.equal(await p.evaluate(()=>copied),fixture.slice(open,closeEnd));
   await p.keyboard.press('Backspace');assert.equal(await value(p),fixture.slice(0,open)+fixture.slice(closeEnd));
   await p.evaluate(()=>editor.undo());assert.equal(await value(p),fixture);
   await select(p,open-1,body+3);await p.keyboard.press('Delete');assert.equal(await value(p),fixture);
   assert.equal(await p.evaluate(()=>editor.insertText('blocked')),false);assert.equal(await value(p),fixture);
   await select(p,body);await p.keyboard.press('Control+a');await p.keyboard.press('Control+c');assert.equal(await p.evaluate(()=>copied),fixture);
   await p.keyboard.press('Delete');assert.equal(await value(p),'');await p.evaluate(()=>editor.undo());assert.equal(await value(p),fixture);
  });
  await test('native Chinese composition at start, middle, end keeps source shape and commits once',async()=>{
   for(const at of [body,body+6,bodyEnd]){
    await prepare(p,fixture,at);const cdp=await p.context().newCDPSession(p);
    await cdp.send('Input.imeSetComposition',{text:'zhong',selectionStart:5,selectionEnd:5});
    assert.equal(await value(p),fixture.slice(0,at)+'zhong'+fixture.slice(at));assert.deepEqual(await changes(p),[]);
    await cdp.send('Input.imeSetComposition',{text:'zhongwen',selectionStart:8,selectionEnd:8});
    assert.equal(await value(p),fixture.slice(0,at)+'zhongwen'+fixture.slice(at));assert.deepEqual(await changes(p),[]);
    assert.equal(await p.evaluate(()=>editor.captureState()),null);
    await cdp.send('Input.insertText',{text:'中文'});await p.waitForTimeout(150);await cdp.detach();
    const expected=fixture.slice(0,at)+'中文'+fixture.slice(at);
    assert.equal(await value(p),expected);assert.deepEqual(await changes(p),[expected]);await quiet(p);
    await p.evaluate(()=>editor.undo());assert.equal(await value(p),fixture);
   }
  });
  await test('EOF code, trailing blanks, explicit Ctrl+End and appended text keep every delimiter and newline',async()=>{
   for(const ending of ['', '\n\n']){
    const doc=sample+ending;await prepare(p,doc,doc.indexOf('const'));await quiet(p);
    await p.keyboard.press('Control+End');assert.equal(await cursor(p),doc.length);
    await p.keyboard.press('Enter');const afterEnter=doc+'\n';assert.equal(await value(p),afterEnter);
    await p.waitForTimeout(600);await p.keyboard.insertText('LATEST-EOF');
    const afterText=afterEnter+'LATEST-EOF';assert.equal(await value(p),afterText);
    await p.evaluate(()=>editor.undo());assert.equal(await value(p),afterEnter);
    await p.evaluate(()=>editor.undo());assert.equal(await value(p),doc);
    await p.evaluate(()=>editor.redo());assert.equal(await value(p),afterEnter);
    await p.evaluate(()=>editor.redo());assert.equal(await value(p),afterText);
   }
   await prepare(p,sample,sample.indexOf('console.log'));await p.keyboard.press('End');
   const bodyEndAt=await cursor(p);await p.keyboard.press('ArrowDown');assert.equal(await cursor(p),sample.length);
   assert.equal(await p.locator('.cm-live-code-after').count(),1);await quiet(p);await clean(p,sample);
   await p.keyboard.press('ArrowUp');assert.equal(await cursor(p),bodyEndAt);await p.keyboard.press('ArrowRight');
   assert.equal(await cursor(p),sample.length);await p.keyboard.type('outside');
   assert.equal(await value(p),sample+'\noutside');await p.evaluate(()=>editor.undo());assert.equal(await value(p),sample);
  });
  await test('empty no-body code placeholder creates only on explicit intent and supports native body editing',async()=>{
   const doc=F+'js\n'+F;
   await prepare(p,doc,0);await quiet(p,'js');await clean(p,doc);
   await p.locator('.cm-live-code-add-body').click();
   assert.equal(await value(p),F+'js\n\n'+F);await quiet(p,'js');
   await p.keyboard.insertText('code');assert.equal(await value(p),F+'js\ncode\n'+F);
   await p.evaluate(()=>editor.undo());if(await value(p)!==doc)await p.evaluate(()=>editor.undo());assert.equal(await value(p),doc);
   await prepare(p,doc,0);await p.keyboard.type('abc');assert.equal(await value(p),F+'js\nabc\n'+F);
  });
  await test('fresh code-only load and safe virtual empty/EOF affordances avoid phantom-position IME',async()=>{
   const compose=async(text='中文')=>{
    const cdp=await p.context().newCDPSession(p);
    await cdp.send('Input.imeSetComposition',{text:'zhong',selectionStart:5,selectionEnd:5});
    await cdp.send('Input.insertText',{text});await p.waitForTimeout(150);await cdp.detach();
   };
   // No programmatic select/goto before the first input: loading alone must
   // put the real caret in body text instead of an invisible opener.
   await p.evaluate(s=>{editor.setText(s);editor.focus();changes.length=0},sample);
   assert.equal(await cursor(p),sample.indexOf('const'));await compose();
   const fresh=sample.replace('const title','中文const title');
   assert.equal(await value(p),fresh);assert.deepEqual(await changes(p),[fresh]);
   assert.equal(await p.evaluate(()=>editor.isInputPending()),false);await p.evaluate(()=>editor.undo());assert.equal(await value(p),sample);
   const empty=F+'js\n'+F;
   await p.evaluate(s=>{editor.setText(s);editor.focus();changes.length=0},empty);
   await p.waitForFunction(()=>document.activeElement?.classList.contains('cm-live-code-add-body'));
   // A focused placeholder is not an editable closing delimiter. Native
   // composition sent there cannot mutate Markdown or leave an IME lock.
   await compose();assert.equal(await value(p),empty);assert.deepEqual(await changes(p),[]);
   assert.equal(await p.evaluate(()=>editor.isInputPending()),false);
   await p.keyboard.press('Enter');await compose('中');
   assert.equal(await value(p),F+'js\n中\n'+F);assert.equal(await p.evaluate(()=>editor.isInputPending()),false);
   await p.evaluate(()=>editor.undo());if(await value(p)!==empty)await p.evaluate(()=>editor.undo());assert.equal(await value(p),empty);
   await prepare(p,sample,sample.indexOf('console'));await p.keyboard.press('End');await p.keyboard.press('ArrowDown');
   await p.waitForFunction(()=>document.activeElement?.classList.contains('cm-live-code-continue'));
   await compose('中');assert.equal(await value(p),sample);assert.equal(await p.evaluate(()=>editor.isInputPending()),false);
   await p.keyboard.press('Enter');await compose('中');assert.equal(await value(p),sample+'\n中');
   assert.equal(await p.evaluate(()=>editor.isInputPending()),false);
   await prepare(p,empty,0);
   await p.evaluate(()=>{const event=new DataTransfer();event.setData('text/plain','line1\nline2');
     document.activeElement.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:event}));});
   assert.equal(await value(p),F+'js\nline1\nline2\n'+F);
  });
  await test('tilde/unknown, unclosed/nested fallback, Source mode and Mermaid/math independent',async()=>{
   for(const [doc,label,at] of [['~~~\ntext\n~~~','代码',4],['~~~unknown-language\ntext\n~~~','unknown-language',20]]){
    await prepare(p,doc,at);await quiet(p,label);await clean(p,doc);
   }
   const malformed=F+'javascript\nconst x = 1;';
   await prepare(p,malformed,malformed.indexOf('const'));
   assert.equal(await header(p).count(),0);assert.equal(await lineDOM(p,1),F+'javascript');await clean(p,malformed);
   const nested='> '+F+'js\n> const x = 1;\n> '+F;
   await prepare(p,nested,nested.indexOf('const'));
   assert.equal(await header(p).count(),0);assert.equal((await lineDOM(p,1)).includes(F+'js'),true);await clean(p,nested);
   const mixed=[fixture,F+'mermaid','flowchart TD',' A[输入] --> B[输出]',F,'','$$','x^2','$$',''].join('\n');
   await prepare(p,mixed,mixed.indexOf('flowchart TD'));
   await p.locator('.cm-live-active-diagram[data-kind=mermaid]').waitFor({state:'visible'});
   assert.equal(await lineDOM(p,mixed.split('\n').findIndex(l=>l===F+'mermaid')+1),F+'mermaid');await quiet(p);
   await select(p,mixed.indexOf('x^2'));assert.equal(await lineDOM(p,mixed.split('\n').findIndex(l=>l==='$$')+1),'$$');await clean(p,mixed);
   await p.evaluate(()=>editor.setLiveEdit(false));assert.equal(await p.locator('.cm-live-code-body').count(),0);
   assert.equal(await lineDOM(p,3),F+'javascript');assert.equal(await value(p),mixed);
   await p.evaluate(()=>editor.setLiveEdit(true));await quiet(p);assert.equal(await value(p),mixed);
  });
  await session.context.close();session=null;
  await test('narrow 390px / 150% synthetic DPI, real wrapped code glyphs and stable geometry',async()=>{
   session=await editorPage(browser,bundle,{width:390,height:850,dpi:1.5});const pg=session.page;
   const src=[F+'javascript','  const title = "Hello Markdown, this is a longer wrapped code line for checking alignment";','  console.log(title);',F].join('\n');
   await prepare(pg,src,src.indexOf('const'));const before=await geometry(pg);
   for(const [i,col] of [[0,2],[0,10],[0,55],[0,87],[1,4],[1,19]]){await clickGlyph(pg,i,col,i+2);assert.deepEqual(await geometry(pg),before);}
   await quiet(pg);await clean(pg,src);await capture(pg,'code-body-narrow-dpi150');
   assert.ok(await pg.evaluate(()=>document.documentElement.scrollWidth<=390));
   await session.context.close();session=null;
  });
  await test('bundled actual app six physical clicks + real menu Save and latest HTML export',()=>actualApp(browser));
  assert.deepEqual(errors,[]);assert.deepEqual(remote,[]);
  console.log('Fenced code native body: '+passed+' pass / 0 fail, zero outside requests/page errors');
 }finally{await session?.context.close().catch(()=>{});await browser.close()}
})().catch(e=>{console.error('Fenced code native body failed after '+passed+' scenarios',e,{errors,remote});process.exitCode=1});
