'use strict';
const {clickControl}=require('./ui-controls.cjs');
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs');
const {pathToFileURL}=require('node:url');
// Actual built application, independent synthetic bridge. No native OS claim.
const root=path.resolve(__dirname,'..');
const {chromium}=require('playwright-core');
const dist=process.env.MDS_TEST_DIST||path.join(root,'dist');
const browserExe=process.env.QA_CHROMIUM_EXE||process.env.MDS_CHROMIUM_EXECUTABLE||
  ['/usr/bin/chromium','/usr/bin/google-chrome','C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'].find(p=>fs.existsSync(p))||
  chromium.executablePath();
const source=[
 '# 直接编辑独立验收','',
 '| H1 | H2 | H3 |',
 '| :--- | ---: | :---: |',
 '|  alpha  | y\\|z | `a\\|b` |',
 '| beta |   | gamma |','',
 '## 不可猜测的列边界','',
 '| A | B |','| --- | --- |','| left'+'\\'.repeat(2)+'|right |','',
 '## 不规则表','',
 '| A | B |','| --- | --- |','| short |','| extra | x | y |','',
 '## Mermaid','',
 '```mermaid','flowchart TD',' A[起点] --> B[结束]','```','',
 '## 公式','',
 '$$','x=1','$$','',
 '## 尾部','保持 Markdown 原始空行。',''
].join('\n');
const file={path:'/qa/direct-review.md',name:'direct-review.md',text:source,bom:true,eol:'\r\n',encoding:'utf8',mtimeMs:100};
const errors=[], remote=[], passed=[];
const step=async(name,fn)=>{try{await fn();passed.push(name);console.log('PASS',name)}catch(e){console.error('FAIL',name,e);throw e}};
function bootstrap(info){
  const q=window.__directReview={info,states:[],drafts:{},saved:[],html:null,menu:null,closeProbe:null,closeDeferred:null,assetCalls:[],external:[],externalNotify:null};
  window.markdownNative={
    setOpenTabs:s=>q.states.push(s),
    recoverDrafts:async()=>[],
    openFile:async()=>q.info,
    saveFile:async args=>{q.saved.push(args);return {...q.info,text:args.text,path:args.path,name:q.info.name,mtimeMs:args.mtimeMs+1};},
    saveAs:async args=>{q.saved.push(args);return {...q.info,text:args.text,mtimeMs:120};},
    saveDraft:async args=>{q.drafts[args.tabId]=args;return true},
    clearDraft:async id=>{delete q.drafts[id];return true},
    confirmDiscard:async()=>false,
    listRecent:async()=>[],
    openRecent:async()=>null,
    readAsset:async()=>null,
    resolveAsset:async()=>null,
    exportHtml:async args=>{q.html=args;return 'fixture.html';},
    exportPdf:async args=>{q.html=args;return 'fixture.pdf';},
    onMenuAction:cb=>q.menu=cb,
    onCloseProbe:cb=>q.closeProbe=cb,
    onCloseDeferred:cb=>q.closeDeferred=cb,
    importAssets:async args=>{q.assetCalls.push(args);return {path:'review.assets/fixture.png',name:'fixture.png',kind:'image'};},
    importAssetBytes:async args=>{q.assetCalls.push({kind:args.kind,size:args.bytes.length});return {path:'review.assets/fixture.png',name:'fixture.png',kind:'image'};},
    onExternalOpen:cb=>q.externalNotify=cb,
    drainExternalOpen:async()=>q.external.splice(0,q.external.length)
  };
}
async function open(browser,{width=1366,height=1800,dpi=1}={}){
 const context=await browser.newContext({offline:true,viewport:{width,height},deviceScaleFactor:dpi});
 await context.addInitScript(bootstrap,file);
 const page=await context.newPage();
 page.on('pageerror',e=>errors.push(e.stack||e.message));
 page.on('request',r=>{if(/^https?:/i.test(r.url()))remote.push(r.url())});
 await page.goto(pathToFileURL(path.join(dist,'index.html')).href);
 await clickControl(page,'open');
 await page.waitForFunction(()=>document.querySelector('#file-name')?.textContent==='direct-review.md');
 await clickControl(page,'mode-live');
 await page.waitForFunction(()=>document.querySelector('[data-table-editing="direct"]'),{},{timeout:20000});
 return {context,page};
}
const direct=p=>p.locator('[data-table-editing="direct"]').first();
const cell=(p,row,col)=>direct(p).locator('[data-cell-row="'+row+'"][data-cell-column="'+col+'"]');
const input=p=>p.locator('input.cm-live-cell-input, textarea.cm-live-cell-input');
async function edit(p,row,col){
 await cell(p,row,col).click();
 await input(p).waitFor({state:'visible'});
 return input(p);
}
async function lastSaved(p){return p.evaluate(()=>window.__directReview.saved.at(-1)?.text);}
async function save(p,expected){
 const prev=await p.evaluate(()=>window.__directReview.saved.length);
 await p.evaluate(()=>window.__directReview.menu('save'));
 await p.waitForFunction(n=>window.__directReview.saved.length>n,prev,{timeout:10000});
 assert.equal(await lastSaved(p),expected);
 const format=await p.evaluate(()=>{const x=window.__directReview.saved.at(-1);return [x.bom,x.eol,x.encoding]});
 assert.deepEqual(format,[true,'\r\n','utf8']);
 await p.waitForFunction(()=>!document.querySelector('#workspace').dataset.busy);
}
async function live(p){
 await clickControl(p,'mode-live');
 await direct(p).waitFor({state:'visible'});
}
(async()=>{
 assert.ok(fs.existsSync(browserExe));assert.ok(fs.existsSync(path.join(dist,'index.html')));
 const browser=await chromium.launch({executablePath:browserExe,headless:true,args:['--disable-gpu']});
 let session;
 try{
  session=await open(browser);const p=session.page;
  let expected=source;
  await step('direct-cell source mapping and fail-closed renderer mismatch/irregular rows',async()=>{
   await p.waitForFunction(()=>document.querySelectorAll('[data-table-editing]').length>=3,{},{timeout:20000});
   const directCount=await p.locator('[data-table-editing="direct"]').count();
   assert.equal(directCount,1,'only genuine rectangular table may be direct');
   assert.ok(await p.locator('[data-table-editing="source-only"]').count()>=2,'ambiguous + irregular tables should expose source-only fallback');
   assert.equal(await cell(p,1,0).textContent(),'alpha');
   assert.equal(await cell(p,1,1).textContent(),'y|z');
  });
  await step('single cell commit changes exact source and undo/redo retains original whitespace/escaping',async()=>{
   let i=await edit(p,1,0);assert.equal(await i.inputValue(),'alpha');
   await i.fill('中文 **粗体**');await i.press('Enter');
   expected=expected.replace('|  alpha  |','|  中文 **粗体**  |');
   await save(p,expected);
   await p.evaluate(()=>window.__directReview.menu('undo'));
   await save(p,source);
   await p.evaluate(()=>window.__directReview.menu('redo'));
   await save(p,expected);
  });
  await step('escaped pipe raw input and Escape cancellation',async()=>{
   let i=await edit(p,1,1);assert.equal(await i.inputValue(),'y\\|z');
   await i.fill('discard me');await i.press('Escape');
   await p.waitForFunction(()=>!document.querySelector('.cm-live-cell-input'));
   assert.equal(await p.locator('#dirty-dot').isHidden(),true);
   assert.equal(await cell(p,1,1).textContent(),'y|z');
  });
  await step('direct-cell toolbar/paste guard never modifies unrelated source caret; multiline input rejected',async()=>{
   const before=await p.evaluate(()=>window.__directReview.saved.length);
   let i=await edit(p,1,0);const original=await i.inputValue();
   await i.fill('staged draft');
   await clickControl(p,'button[data-format=bold]',{selector:true});
   assert.ok(await i.isVisible());assert.equal(await i.inputValue(),'staged draft');
   assert.ok((await p.getByTestId('status').textContent()).includes('单元格'));
   await clickControl(p,'insert-image');
   assert.ok(await i.isVisible());assert.equal(await p.evaluate(()=>window.__directReview.assetCalls.length),0);
   const imageBlocked=await i.evaluate(el=>{
     const data=new DataTransfer();data.items.add(new File([new Uint8Array([137,80,78,71])],'paste.png',{type:'image/png'}));
     const event=new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data});el.dispatchEvent(event);return event.defaultPrevented;
   });
   assert.equal(imageBlocked,true);assert.equal(await p.evaluate(()=>window.__directReview.assetCalls.length),0);
   const multiBlocked=await i.evaluate(el=>{
     const data=new DataTransfer();data.setData('text/plain','one\ntwo');
     const event=new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data});el.dispatchEvent(event);return event.defaultPrevented;
   });
   assert.equal(multiBlocked,true);assert.equal(await i.inputValue(),'staged draft');
   await i.evaluate(el=>{
     el.dispatchEvent(new InputEvent('beforeinput',{bubbles:true,cancelable:false,inputType:'insertText',data:'bad\nline'}));
     el.value='badline';el.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText',data:'bad\nline'}));
   });
   assert.equal(await i.inputValue(),'staged draft');
   await i.press('Escape');assert.equal(await cell(p,1,0).textContent(),original.replace(/\*\*/g,''));
   assert.equal(await p.evaluate(()=>window.__directReview.saved.length),before);
   assert.equal(await p.locator('#dirty-dot').isHidden(),true);
  });
  await step('invalid raw delimiter prevents commit, native Save and close cannot omit pending cell',async()=>{
   const prev=await p.evaluate(()=>window.__directReview.saved.length);
   let i=await edit(p,1,1);
   await i.fill('a|b');await i.press('Enter');
   assert.ok(await i.isVisible());
   assert.ok(await p.locator('.cm-live-cell-error').isVisible());
   await p.evaluate(()=>window.__directReview.menu('save'));
   await p.waitForTimeout(200);
   assert.equal(await p.evaluate(()=>window.__directReview.saved.length),prev);
   assert.equal(await p.evaluate(()=>window.__directReview.closeProbe()),null);
   await p.evaluate(()=>window.__directReview.closeDeferred('busy'));
   await i.press('Escape');
   assert.equal(await p.locator('#dirty-dot').isHidden(),true);
  });
  await step('Tab/Shift+Tab navigate and preserve two distinct source ranges, including empty cell',async()=>{
   let i=await edit(p,2,0);assert.equal(await i.inputValue(),'beta');
   await i.fill('beta2');await i.press('Tab');
   await input(p).waitFor({state:'visible'});
   i=input(p);assert.equal(await i.inputValue(),'');
   await i.fill('填入');await i.press('Shift+Tab');
   await input(p).waitFor({state:'visible'});
   i=input(p);assert.equal(await i.inputValue(),'beta2');
   await i.press('Escape');
   expected=expected.replace('| beta |   | gamma |','| beta2 | 填入  | gamma |');
   await save(p,expected);
  });
  await step('active valid cell native save commits latest draft and export includes current cell',async()=>{
   let i=await edit(p,1,2);assert.equal(await i.inputValue(),'`a\\|b`');
   await i.fill('`新\\|值`');
   expected=expected.replace('`a\\|b`','`新\\|值`');
   await save(p,expected);
   await clickControl(p,'export-html');
   await p.waitForFunction(()=>!!window.__directReview.html);
   assert.ok(await p.evaluate(()=>window.__directReview.html.html.includes('新|值')));
  });
  await step('composition candidate Enter does not commit and native close waits',async()=>{
   let i=await edit(p,2,2);assert.equal(await i.inputValue(),'gamma');
   const prev=await p.evaluate(()=>window.__directReview.saved.length);
   await i.evaluate(el=>el.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true,data:''})));
   await i.fill('正在输入');
   await i.press('Enter');
   assert.ok(await i.isVisible());
   assert.equal(await p.evaluate(()=>window.__directReview.closeProbe()),null);
   assert.equal(await p.evaluate(()=>window.__directReview.saved.length),prev);
   await i.evaluate(el=>el.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true,data:'正在输入'})));
   await p.waitForTimeout(60);
   await i.press('Enter');
   expected=expected.replace('| beta2 | 填入  | gamma |','| beta2 | 填入  | 正在输入 |');
   await save(p,expected);
  });
  await step('diagram/body and block-formula quick edit target source content, not delimiters',async()=>{
   const mermaid=p.locator('.cm-live-rich-block[data-kind="mermaid"] .cm-live-edit-block');
   await mermaid.scrollIntoViewIfNeeded();await mermaid.click();
   const line=expected.split('\n').findIndex(x=>x==='flowchart TD')+1;
   await p.waitForFunction(n=>document.querySelector('#position').textContent.startsWith('Ln '+n+','),line);
   await p.waitForTimeout(100);
   console.log('Mermaid quick caret before input',await p.evaluate(()=>{const x=getSelection();return {position:document.querySelector('#position').textContent,anchor:x?.anchorNode?.textContent?.slice(0,100),offset:x?.anchorOffset,focus:x?.focusNode?.textContent?.slice(0,100),focusOffset:x?.focusOffset}}));
   await p.keyboard.press('Home');
   assert.equal(await p.locator('#position').textContent(),'Ln '+line+', Col 1');
   await p.keyboard.insertText('%% 审查\n');
   expected=expected.replace('flowchart TD','%% 审查\nflowchart TD');
   await save(p,expected);
   const formula=p.locator('.cm-live-rich-block[data-kind="math-block"] .cm-live-edit-block');
   await formula.scrollIntoViewIfNeeded();await formula.click();
   const mathLine=expected.split('\n').findIndex(x=>x==='x=1')+1;
   await p.waitForFunction(n=>document.querySelector('#position').textContent.startsWith('Ln '+n+','),mathLine);
   await p.waitForTimeout(120);
   console.log('Formula quick caret before End',await p.evaluate(()=>{const x=getSelection();return {position:document.querySelector('#position').textContent,anchor:x?.anchorNode?.textContent?.slice(0,100),offset:x?.anchorOffset}}));
   await p.keyboard.press('End');
   await p.waitForTimeout(80);
   console.log('Formula caret after End',await p.evaluate(()=>{const x=getSelection();return {position:document.querySelector('#position').textContent,anchor:x?.anchorNode?.textContent?.slice(0,100),offset:x?.anchorOffset}}));
   await p.keyboard.insertText('+2');
   expected=expected.replace('x=1','x=1+2');
   await save(p,expected);
  });
  await step('queued OS open deferred by invalid direct cell resumes after Escape',async()=>{
   let i=await edit(p,1,1);await i.fill('bad|cell');
   await p.evaluate(()=>{const q=window.__directReview;q.external.push({...q.info,path:'/qa/external.md',name:'external.md',text:'# 外部文件'});q.externalNotify()});
   await p.waitForTimeout(500);
   assert.equal(await p.getByTestId('file-name').textContent(),'direct-review.md');
   await i.press('Escape');
   await p.waitForFunction(()=>document.querySelector('#file-name').textContent==='external.md',{},{timeout:5000});
  });
  await session.context.close();session=null;
  await step('125%, 150%, 200% synthetic DPI and narrow viewport cell input is keyboard reachable',async()=>{
   for(const dpi of [1.25,1.5,2]){
    session=await open(browser,{width:390,height:850,dpi});
    const pg=session.page;
    await cell(pg,0,0).focus();
    await pg.keyboard.press('ArrowDown');
    assert.equal(await cell(pg,1,0).evaluate(el=>document.activeElement===el),true);
    await pg.keyboard.press('F2');
    const i=input(pg);await i.waitFor({state:'visible'});const box=await i.boundingBox();
    assert.ok(box&&box.width>20&&box.height>10);
    const within=await i.evaluate(el=>{const r=el.getBoundingClientRect();return r.left<innerWidth&&r.right>0&&r.top<innerHeight&&r.bottom>0;});
    assert.ok(within,'input should not be fully clipped at DPI '+dpi);
    await i.fill('DPI '+dpi);
    await i.press('Escape');
    await pg.waitForFunction(()=>!document.querySelector('.cm-live-cell-input'));
    assert.equal(await pg.locator('#dirty-dot').isHidden(),true);
    await session.context.close();session=null;
   }
  });
  await step('pointer can directly edit the final column header even at narrow high DPI',async()=>{
   session=await open(browser,{width:390,height:850,dpi:1.5});const page=session.page;
   const last=cell(page,0,2);await last.scrollIntoViewIfNeeded();await last.hover();
   const hit=await last.evaluate(el=>{const r=el.getBoundingClientRect(),x=Math.min(innerWidth-2,Math.max(1,r.left+r.width/2)),y=r.top+r.height/2;const hit=document.elementFromPoint(x,y);return {cell:r.toJSON(),hit:hit?.outerHTML.slice(0,160),inside:el.contains(hit)}});
   console.log('last header pointer target',hit);
   assert.ok(hit.inside,'source reveal control must not cover the direct-edit target');
   await last.click();await input(page).waitFor({state:'visible'});assert.equal(await input(page).inputValue(),'H3');
   await input(page).press('Escape');
   const first=await edit(page,1,0);await first.fill('直接编辑中文 **示例**');
   await last.scrollIntoViewIfNeeded();await last.hover();
   const activeHit=await last.evaluate(el=>{const r=el.getBoundingClientRect(),x=Math.min(innerWidth-2,Math.max(1,r.left+r.width/2)),y=r.top+r.height/2;const hit=document.elementFromPoint(x,y);return {cell:r.toJSON(),hit:hit?.outerHTML.slice(0,160),inside:el.contains(hit)}});
   console.log('last header pointer target while preceding draft active',activeHit);
   assert.ok(activeHit.inside,'source reveal button must not steal pointer while editing another cell');
   await last.click();await input(page).waitFor({state:'visible'});assert.equal(await input(page).inputValue(),'H3');
   await input(page).press('Escape');await session.context.close();session=null;
  });
  if(process.env.DIRECT_REVIEW_VISUALS){
   const output=process.env.DIRECT_REVIEW_VISUALS;fs.mkdirSync(output,{recursive:true});
   for(const size of [{width:1366,height:850,dpi:1},{width:390,height:850,dpi:1.5}]){
    session=await open(browser,size);const pg=session.page;
    const field=await edit(pg,1,0);await field.fill('直接编辑中文 **示例**');
    await pg.screenshot({path:path.join(output,'direct-cell-'+size.width+'.png')});
    await field.press('Escape');await session.context.close();session=null;
   }
  }
  assert.deepEqual(errors,[]);assert.deepEqual(remote,[]);
  console.log('Independent direct-block UX app review',passed.length,'PASS, zero remote/page errors.');
 }finally{await session?.context.close().catch(()=>{});await browser.close();}
})().catch(e=>{console.error('Independent direct-block review',passed.length,'PASS before failure',e,{errors,remote});process.exitCode=1});
