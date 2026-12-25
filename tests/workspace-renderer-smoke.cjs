'use strict';
const {clickControl}=require('./ui-controls.cjs');
// E2E on the real, built renderer with explicit synthetic native fixtures.
// Tests UI behavior, not OS dialogs/IPC security (those have separate tests).
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs');
const {pathToFileURL}=require('node:url');
const {chromium}=require('playwright-core');
const root=path.resolve(__dirname,'..');
const dist=process.env.MDS_TEST_DIST||path.join(root,'dist');
const exe=process.env.QA_CHROMIUM_EXE||['/usr/bin/chromium','/usr/bin/google-chrome',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'].find(p=>fs.existsSync(p));
const fixturePng=fs.readFileSync(path.join(root,'fixtures/assets/测试图.png')).toString('base64');
const mediaSource=['# Media budget','',...Array.from({length:4},(_,i)=>['![图 '+(i+1)+'](assets/'+(i+1)+'.png)','']).flat(),'## 末尾',''].join('\n');
const files={
  '/qa/alpha.md':{name:'alpha.md',text:'# Alpha\n\nA-BODY',path:'/qa/alpha.md',bom:false,eol:'\n',encoding:'utf8',mtimeMs:101},
  '/qa/sub/beta.md':{name:'beta.md',text:'# Beta\n\nB-BODY',path:'/qa/sub/beta.md',bom:false,eol:'\n',encoding:'utf8',mtimeMs:201},
  '/qa/gamma.md':{name:'gamma.md',text:[
    '# 项目工作记录','', 'EXTERNAL-FILE','',
    '以下为独立合成文档，用于检查 Markdown Studio 的实际阅读、文件导航和即时编辑效果。','',
    '## 方案要点','',
    '- Markdown 原文是唯一数据源。','- 实时渲染表格、数学公式及 Mermaid 流程图。','- 文件与资源可离线访问、保存和导出。','',
    '| 模块 | 能力 |','| --- | --- |','| 工作区 | 多标签与文件树 |','| 编辑器 | 独立撤销历史 |','| 渲染 | 图表与语法高亮 |','',
    '## 数据流','', '```mermaid','flowchart LR',' A[Markdown 原文] --> B[共享渲染器]',' B --> C[即时编辑]',' B --> D[离线 HTML]','```','',
    '公式示例：$E=mc^2$'
  ].join('\n'),path:'/qa/gamma.md',bom:false,eol:'\n',encoding:'utf8',mtimeMs:401},
};
files['/qa/heavy.md']={name:'heavy.md',text:mediaSource,path:'/qa/heavy.md',bom:false,eol:'\n',encoding:'utf8',mtimeMs:501};
files['/qa/export-media.md']={...files['/qa/heavy.md'],name:'export-media.md',path:'/qa/export-media.md',mtimeMs:601};
const folder={rootPath:'/qa',rootName:'QA',truncated:false,children:[
  {type:'directory',name:'sub',path:'/qa/sub',children:[{type:'file',name:'beta.md',path:'/qa/sub/beta.md'}]},
  {type:'file',name:'alpha.md',path:'/qa/alpha.md'},
  {type:'file',name:'gamma.md',path:'/qa/gamma.md'}
]};
function stub(config){
  const q=window.__workspaceStub={...config,drafts:{},states:[],discard:false,closed:[],clear:[],saveCalls:[],
    selected:'/qa/alpha.md',lastExport:null,recent:[config.files['/qa/alpha.md'],config.files['/qa/sub/beta.md']],
    recoveryFinished:false,delaySave:false,resolveSave:null,delaySaveAs:false,resolveSaveAs:null,saveAsPath:'/qa/new.md',delayExport:false,resolveExport:null,exportObservation:null,delayClear:null,resolveClear:null,events:[],assetCalls:[],assetBytes:[],assetReads:[],externalFiles:[],notifyExternal:null,notifyCloseDeferred:null,probeClose:null,menuAction:null,heavyUrl:null};
  window.markdownNative={
    setOpenTabs:state=>{q.states.push(state)},
    recoverDrafts:async()=>{q.recoveryFinished=true;return q.restored||[]},
    saveDraft:async info=>{q.drafts[info.tabId]=info;return true},
    clearDraft:async id=>{q.clear.push(id);if(q.delayClear===id)await new Promise(res=>q.resolveClear=res);delete q.drafts[id];return true},
    confirmDiscard:async id=>{q.closed.push(id);return q.discard},
    openFolder:async()=>q.folder,
    refreshFolder:async rootPath=>{q.events.push(['refreshFolder',rootPath]);return q.folder},
    closeFolder:async rootPath=>{q.events.push(['closeFolder',rootPath]);return true},
    openFolderFile:async args=>{q.events.push(['openFolderFile',args.path]);return q.files[args.path]||null},
    openFile:async()=>q.files[q.selected],
    openRecent:async p=>q.files[p],
    listRecent:async()=>q.recent,
    saveAs:async a=>{
      q.saveCalls.push(a);
      if(q.delaySaveAs)await new Promise(resolve=>q.resolveSaveAs=resolve);
      return {path:q.saveAsPath,name:q.saveAsPath.split('/').at(-1),mtimeMs:301,bom:false,eol:'\n',encoding:'utf8'};
    },
    saveFile:async a=>{
      q.saveCalls.push(a);
      if(q.delaySave)await new Promise(resolve=>q.resolveSave=resolve);
      return {path:a.path,name:a.suggestedName,mtimeMs:a.mtimeMs+1,bom:a.bom,eol:a.eol,encoding:a.encoding};
    },
    importAssets:async({documentPath,kind})=>{
      q.assetCalls.push({documentPath,kind});const ext={image:'png',video:'mp4',attachment:'zip'}[kind];
      return [{path:'alpha.assets/resource.'+ext,name:'资源 '+ext,kind,mime:'application/octet-stream',size:10},{name:'failed',error:'fixture failure'}];
    },
    importAssetBytes:async a=>{
      q.assetBytes.push({documentPath:a.documentPath,kind:a.kind,name:a.name,size:a.bytes.length});
      return {path:'alpha.assets/'+(a.kind==='image'?'clipboard.png':'dropped.zip'),name:a.name,kind:a.kind,mime:'application/octet-stream',size:a.bytes.length};
    },
    readAsset:async args=>{
      q.assetReads.push(args);
      if(args.docPath==='/qa/heavy.md'){
        // All four distinct URLs return a valid PNG with a synthetic tail.
        // Its actual decoded bytes count toward the renderer's 96 MiB pool,
        // but the visible image stays tiny. No real user data is involved.
        if(!q.heavyUrl){
          const png=atob(config.fixturePng);
          q.heavyUrl='data:image/png;base64,'+btoa(png+'\0'.repeat(14*1024*1024-png.length));
        }
        return q.heavyUrl;
      }
      if(args.docPath==='/qa/export-media.md')return 'data:image/png;base64,'+config.fixturePng;
      return null;
    },resolveAsset:async()=>null,
    onExternalOpen:callback=>{q.notifyExternal=callback},
    onCloseDeferred:callback=>{q.notifyCloseDeferred=callback},
    onCloseProbe:callback=>{q.probeClose=callback},
    drainExternalOpen:async()=>q.externalFiles.splice(0,q.externalFiles.length),
    exportHtml:async a=>{
      q.lastExport=a;q.exportObservation={liveWidgets:document.querySelectorAll('.cm-live-rich-block').length,
        fullImages:document.querySelectorAll('#preview img[src]').length,inert:document.querySelector('#editor-pane').inert};
      if(q.delayExport)await new Promise(resolve=>q.resolveExport=resolve);
      return 'fixture.html';
    },
    exportPdf:async a=>{q.lastExport=a;return 'fixture.pdf'},
    onMenuAction:callback=>{q.menuAction=callback},
  };
}
const errors=[], requests=[];
const screenshotDir=process.env.MDS_QA_SCREENSHOTS;
if(screenshotDir)fs.mkdirSync(screenshotDir,{recursive:true});
async function pageFor(browser,restored=[]){
  const context=await browser.newContext({offline:true,viewport:{width:1366,height:850}});
  await context.addInitScript(stub,{files,folder,restored,fixturePng});
  const page=await context.newPage();
  page.on('pageerror',e=>errors.push(e.stack||e.message));
  page.on('request',r=>{if(/^https?:/i.test(r.url()))requests.push(r.url())});
  await page.goto(pathToFileURL(path.join(dist,'index.html')).href);
  await page.waitForFunction(()=>window.__workspaceStub?.recoveryFinished&&document.querySelector('.cm-content'));
  await clickControl(page,'mode-split');
  return {context,page};
}
async function reading(page,needle,has=true){
  await page.waitForFunction(({needle,has})=>!!document.querySelector('#preview')&&(document.querySelector('#preview').textContent.includes(needle)===has),{needle,has},{timeout:15000});
}
async function active(page,name){
  await page.waitForFunction(n=>document.querySelector('#file-name')?.textContent===n,name);
}
async function append(page,value){
  const cm=page.locator('.cm-content[contenteditable=true]').first();
  await cm.click();await page.keyboard.press('Control+End');await page.keyboard.insertText(value);
  await reading(page,value);
}
async function tab(page,name){await page.getByRole('tab',{name,exact:true}).click();await active(page,name)}
async function states(page){return page.evaluate(()=>window.__workspaceStub.states.at(-1))}
async function step(name,fn){await fn();console.log('PASS',name)}
(async()=>{
  assert.ok(exe,'Chromium required');assert.ok(fs.existsSync(path.join(dist,'index.html')),'build first');
  const browser=await chromium.launch({executablePath:exe,headless:true,args:['--disable-gpu']});
  let session;
  try{
    session=await pageFor(browser);
    const p=session.page;
    let a,b;
    await step('folder tree opens nested files once and replaces untouched welcome',async()=>{
      await clickControl(p,'sidebar-files');
      await clickControl(p,'open-folder');
      await p.locator('[data-tree-file="/qa/alpha.md"]').click();
      await active(p,'alpha.md');await reading(p,'A-BODY');
      assert.equal(await p.locator('[role=tab]').count(),1);assert.equal(await p.getByRole('tab').count(),0);
      a=(await states(p)).activeId;
      assert.equal(await p.locator('[data-tree-file="/qa/alpha.md"]').getAttribute('aria-current'),'true');
      await append(p,' A_EDIT');
      await p.locator('.tree-directory summary').click();
      await p.locator('[data-tree-file="/qa/sub/beta.md"]').click();
      await active(p,'beta.md');await reading(p,'B-BODY');
      b=(await states(p)).activeId;assert.notEqual(a,b);
      await append(p,' B_EDIT');
      assert.equal(await p.getByRole('tab').count(),2);
    });
    await step('tab switching preserves real CodeMirror undo history, text and individual recovery drafts',async()=>{
      await tab(p,'alpha.md');await reading(p,'A_EDIT');
      await p.keyboard.press('Control+z');await reading(p,'A_EDIT',false);
      await tab(p,'beta.md');await reading(p,'B_EDIT');
      await p.keyboard.press('Control+z');await reading(p,'B_EDIT',false);
      await p.keyboard.press(process.platform==='win32'?'Control+y':'Control+Shift+z');await reading(p,'B_EDIT');
      await tab(p,'alpha.md');await p.keyboard.press(process.platform==='win32'?'Control+y':'Control+Shift+z');await reading(p,'A_EDIT');
      await p.waitForFunction(({a,b})=>window.__workspaceStub.drafts[a]?.text.includes('A_EDIT')&&window.__workspaceStub.drafts[b]?.text.includes('B_EDIT'),{a,b});
      const map=await p.evaluate(()=>window.__workspaceStub.drafts);
      assert.ok(!map[a].text.includes('B_EDIT')&&!map[b].text.includes('A_EDIT'));
      assert.deepEqual((await states(p)).tabs.map(t=>t.dirty),[true,true]);
    });
    await step('save writes a frozen source snapshot and blocks tab switch; later edit remains dirty',async()=>{
      await p.evaluate(()=>{window.__workspaceStub.delaySave=true});
      await clickControl(p,'save');
      await p.waitForFunction(()=>typeof window.__workspaceStub.resolveSave==='function');
      assert.equal(await p.evaluate(()=>window.__workspaceStub.probeClose()),null,'busy save must defer native close');
      await append(p,' LATER_EDIT');
      await p.getByRole('tab',{name:'beta.md',exact:true}).click();
      assert.equal((await states(p)).activeId,a);
      await p.evaluate(()=>{window.__workspaceStub.delaySave=false;window.__workspaceStub.resolveSave()});
      await p.waitForFunction(()=>!document.querySelector('#workspace').dataset.busy);
      const payload=await p.evaluate(()=>window.__workspaceStub.saveCalls.at(-1));
      assert.equal(payload.tabId,a);assert.ok(payload.text.includes('A_EDIT'));assert.ok(!payload.text.includes('LATER_EDIT'));
      assert.ok(await p.locator('#dirty-dot').isVisible());
      await p.waitForFunction(id=>window.__workspaceStub.drafts[id]?.text.includes('LATER_EDIT'),a);
    });
    await step('duplicate folder open activates existing tab, dirty close cancellation and discard are targeted',async()=>{
      await p.locator('[data-tree-file="/qa/sub/beta.md"]').click();await active(p,'beta.md');
      assert.equal(await p.getByRole('tab').count(),2);await reading(p,'B_EDIT');
      const close=p.getByRole('button',{name:'关闭 beta.md（未保存）',exact:true});
      await close.click();await p.waitForFunction(()=>!document.querySelector('#workspace').dataset.busy);
      assert.equal(await p.getByRole('tab').count(),2);
      await p.evaluate(()=>{window.__workspaceStub.discard=true});await close.click();
      await active(p,'alpha.md');assert.equal(await p.locator('[role=tab]').count(),1);assert.equal(await p.getByRole('tab').count(),0);
      const q=await p.evaluate(()=>({closed:window.__workspaceStub.closed,clear:window.__workspaceStub.clear,drafts:window.__workspaceStub.drafts}));
      assert.equal(q.closed.at(-1),b);assert.equal(q.clear.at(-1),b);assert.ok(q.drafts[a]?.text.includes('LATER_EDIT'));
    });
    await step('relative media source inserted with successful item only; export uses latest text',async()=>{
      const cm=p.locator('.cm-content[contenteditable=true]').first();
      await cm.click();await p.keyboard.press('Control+End');await p.keyboard.press('Enter');
      for(const kind of ['image','video','attachment']){
        await clickControl(p,'insert-'+kind);
        await p.waitForFunction(()=>!document.querySelector('#workspace').dataset.busy);
        await p.keyboard.press('Enter');
      }
      await clickControl(p,'save');await p.waitForFunction(()=>!document.querySelector('#workspace').dataset.busy);
      const payload=await p.evaluate(()=>window.__workspaceStub.saveCalls.at(-1));
      assert.ok(payload.text.includes('![资源 png](alpha.assets/resource.png)'));
      assert.ok(payload.text.includes('![资源 mp4](video:alpha.assets/resource.mp4)'));
      assert.ok(payload.text.includes('[资源 zip](attachment:alpha.assets/resource.zip)'));
      assert.ok(!payload.text.includes('failed'));
      // Explicit ClipboardEvent contains only this synthetic image. Native
      // receives bytes plus the current granted document, not an arbitrary path.
      await cm.evaluate(el=>{
        const data=new DataTransfer();
        data.items.add(new File([new Uint8Array([137,80,78,71])],'clipboard.png',{type:'image/png'}));
        el.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data}));
      });
      await p.waitForFunction(()=>window.__workspaceStub.assetBytes.length===1);
      await p.waitForFunction(()=>!document.querySelector('#workspace').dataset.busy);
      await p.keyboard.press('Enter');
      await cm.evaluate(el=>{
        const data=new DataTransfer();
        data.items.add(new File([new Uint8Array([80,75,3,4])],'dropped.zip',{type:'application/zip'}));
        const rect=el.getBoundingClientRect();
        el.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:data,clientX:rect.left+8,clientY:rect.top+8}));
      });
      await p.waitForFunction(()=>window.__workspaceStub.assetBytes.length===2);
      await p.waitForFunction(()=>!document.querySelector('#workspace').dataset.busy);
      await clickControl(p,'save-as');await active(p,'new.md');
      await p.waitForFunction(()=>!document.querySelector('#workspace').dataset.busy);
      const as=await p.evaluate(()=>window.__workspaceStub.saveCalls.at(-1));
      assert.equal(as.sourcePath,'/qa/alpha.md');
      assert.ok(as.text.includes('clipboard.png')&&as.text.includes('dropped.zip'));
      const bytes=await p.evaluate(()=>window.__workspaceStub.assetBytes);
      assert.deepEqual(bytes.map(x=>[x.documentPath,x.kind,x.size]),[['/qa/alpha.md','image',4],['/qa/alpha.md','attachment',4]]);
      // Retrieval failure is expected for these synthetic resources; no media
      // export assertion for this mock. Reopen beta and test latest text export.
      await p.locator('[data-tree-file="/qa/sub/beta.md"]').click();await active(p,'beta.md');
      await p.locator('.cm-content[contenteditable=true]').click();
      await p.keyboard.press('Control+End');await p.keyboard.insertText(' EXPORT_NOW');
      await clickControl(p,'export-html');
      await p.waitForFunction(()=>!!window.__workspaceStub.lastExport,{},{timeout:25000});
      const html=await p.evaluate(()=>window.__workspaceStub.lastExport.html);
      assert.ok(html.includes('EXPORT_NOW'));assert.ok(!html.includes('LATER_EDIT'));
    });
    await step('unsaved media insertion cancels automatic placement if Save As changes selection',async()=>{
      await clickControl(p,'new');await active(p,'未命名.md');
      const cm=p.locator('.cm-content[contenteditable=true]');
      await cm.click();await p.keyboard.insertText('Alpha Beta');
      // Settle the initial render and record its actual node. Save As changes
      // its resource scope and must render a fresh node even for plain text.
      await p.waitForFunction(()=>[...document.querySelectorAll('#preview p')].some(n=>n.textContent==='Alpha Beta'));
      await p.evaluate(()=>{window.__guardPreviewBefore=[...document.querySelectorAll('#preview p')].find(n=>n.textContent==='Alpha Beta')});
      await p.keyboard.press('Control+Home');
      for(let i=0;i<5;i++)await p.keyboard.press('Shift+ArrowRight');
      const before=await p.evaluate(()=>window.__workspaceStub.assetCalls.length);
      await p.evaluate(()=>{const q=window.__workspaceStub;q.delaySaveAs=true;q.resolveSaveAs=null;q.saveAsPath='/qa/guarded.md'});
      await clickControl(p,'insert-image');
      await p.waitForFunction(()=>typeof window.__workspaceStub.resolveSaveAs==='function');
      await cm.click();await p.keyboard.press('Control+End');
      for(let i=0;i<4;i++)await p.keyboard.press('Shift+ArrowLeft');
      await p.evaluate(()=>{const q=window.__workspaceStub;q.delaySaveAs=false;q.resolveSaveAs()});
      await active(p,'guarded.md');await p.waitForFunction(()=>!document.querySelector('#workspace').dataset.busy);
      assert.equal(await p.evaluate(()=>window.__workspaceStub.assetCalls.length),before,'must not import at new selection');
      assert.ok((await cm.textContent()).includes('Alpha Beta'));
      // Wait for the *actual* queued preview to replace the old path-scoped
      // node, not just for native Save As to finish. There are no media or
      // graph jobs in this fixture; two animation frames also drain the
      // rendering completion microtasks before checking the status.
      await p.waitForFunction(()=>window.__guardPreviewBefore&&!window.__guardPreviewBefore.isConnected&&
        [...document.querySelectorAll('#preview p')].some(n=>n.textContent==='Alpha Beta'));
      await p.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
      assert.ok((await p.getByTestId('status').textContent()).includes('编辑位置发生变化'),'late render must preserve operation warning');
      assert.equal(await p.getByTestId('status').getAttribute('data-error'),'true');
      assert.equal(await p.evaluate(()=>window.__workspaceStub.assetCalls.length),before,'no delayed import');
      // A newer explicit action is allowed to replace the prior warning.
      await clickControl(p,'save');
      await p.waitForFunction(()=>!document.querySelector('#workspace').dataset.busy&&document.querySelector('#status').textContent==='文档尚未修改');
      assert.equal(await p.getByTestId('status').getAttribute('data-error'),'false');
      await p.getByRole('button',{name:'关闭 guarded.md',exact:true}).click();
      await p.waitForFunction(()=>!document.querySelector('#workspace').dataset.busy);
      assert.equal(await p.getByRole('tab').count(),2);
    });
    await step('folder refresh and close retain active docs; narrow sidebar is reachable without horizontal overflow',async()=>{
      await clickControl(p,'folder-refresh');
      await p.waitForFunction(()=>window.__workspaceStub.events.some(e=>e[0]==='refreshFolder'));
      await clickControl(p,'folder-close');
      await p.waitForFunction(()=>!document.querySelector('#workspace').dataset.busy);
      assert.equal(await p.getByRole('tab').count(),2);
      await p.setViewportSize({width:390,height:850});
      const toggle=p.getByTestId('sidebar-toggle');
      await toggle.click();
      assert.ok(await p.getByTestId('open-folder').isVisible());
      assert.equal(await toggle.getAttribute('aria-expanded'),'true');
      await clickControl(p,'sidebar-outline');
      assert.ok(await p.getByTestId('outline').isVisible());
      await p.keyboard.press('Escape');
      assert.equal(await toggle.getAttribute('aria-expanded'),'false');
      const widths=await p.evaluate(()=>[document.documentElement.scrollWidth,document.body.scrollWidth,innerWidth]);
      assert.ok(widths[0]<=widths[2]+2&&widths[1]<=widths[2]+2,JSON.stringify(widths));
    });
    await step('external OS import waits for busy save and preserves dirty existing tabs',async()=>{
      await p.setViewportSize({width:1366,height:850});
      await p.evaluate(()=>{window.__workspaceStub.delaySave=true});
      const old=(await states(p)).activeId;
      await clickControl(p,'save');
      await p.waitForFunction(()=>typeof window.__workspaceStub.resolveSave==='function');
      await append(p,' EXTERNAL_RACE');
      await p.evaluate(()=>{const q=window.__workspaceStub;q.externalFiles.push(q.files['/qa/gamma.md']);q.notifyExternal()});
      assert.equal((await states(p)).activeId,old);
      await p.evaluate(()=>{window.__workspaceStub.delaySave=false;window.__workspaceStub.resolveSave()});
      await active(p,'gamma.md');await reading(p,'EXTERNAL-FILE');
      assert.equal(await p.getByRole('tab').count(),3);
      assert.ok((await states(p)).tabs.find(t=>t.id===old).dirty);
      if(screenshotDir){
        await clickControl(p,'sidebar-files');
        await clickControl(p,'open-folder');
        await p.waitForFunction(()=>!document.querySelector('#workspace').dataset.busy);
        await clickControl(p,'mode-live');
        await p.waitForFunction(()=>document.querySelector('.cm-live-rich-block[data-render-state="ready"]'),{},{timeout:20000});
        await p.screenshot({path:path.join(screenshotDir,'workspace-live-1366.png')});
        await p.setViewportSize({width:390,height:850});
        await p.waitForTimeout(300);
        await p.screenshot({path:path.join(screenshotDir,'workspace-live-390.png')});
        await clickControl(p,'sidebar-toggle');
        await p.screenshot({path:path.join(screenshotDir,'workspace-sidebar-390.png')});
        await p.keyboard.press('Escape');
        await p.setViewportSize({width:1366,height:850});
        await clickControl(p,'mode-split');
      }
      await tab(p,'beta.md');await reading(p,'EXTERNAL_RACE');
    });
    await step('edit during async confirmed close is retained, not silently discarded',async()=>{
      await append(p,' CLOSE_FIRST');
      const id=(await states(p)).activeId;
      await p.evaluate(id=>{const q=window.__workspaceStub;q.discard=true;q.delayClear=id;q.resolveClear=null},id);
      await p.getByRole('button',{name:'关闭 beta.md（未保存）',exact:true}).click();
      await p.waitForFunction(()=>typeof window.__workspaceStub.resolveClear==='function');
      await append(p,' CLOSE_RACE');
      await p.evaluate(()=>{const q=window.__workspaceStub;q.delayClear=null;q.resolveClear()});
      await p.waitForFunction(()=>!document.querySelector('#workspace').dataset.busy);
      assert.equal(await p.getByRole('tab').count(),3);
      assert.equal((await states(p)).activeId,id);
      assert.ok((await p.title()).includes(await p.getByTestId('file-name').textContent())&&await p.locator('#dirty-dot').isVisible());
      await p.waitForFunction(id=>window.__workspaceStub.drafts[id]?.text.includes('CLOSE_RACE'),id);
    });
    await step('overlapping synthetic composition events retain native close guard; deferred close flushes new drafts',async()=>{
      await tab(p,'gamma.md');
      const current=(await states(p)).activeId;
      // Dispatch to the app container to exercise its native-dirty timing
      // logic independently of OS IME/CodeMirror event simulation.
      await p.locator('#editor').evaluate(el=>{
        el.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));
        el.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true}));
        el.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));
      });
      await p.waitForTimeout(100);
      assert.ok((await states(p)).tabs.find(t=>t.id===current).dirty,'old compositionend must not clear second candidate');
      await p.locator('#editor').evaluate(el=>el.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true})));
      await p.waitForFunction(id=>window.__workspaceStub.states.at(-1).tabs.find(t=>t.id===id).dirty===false,current);
      // Emulate main's cancelled-close signal and require current dirty tab
      // content to be made durable again, even without another edit.
      await tab(p,'beta.md');
      const id=(await states(p)).activeId;
      await p.evaluate(id=>{const q=window.__workspaceStub;delete q.drafts[id];q.notifyCloseDeferred()},id);
      await p.waitForFunction(id=>window.__workspaceStub.drafts[id]?.text.includes('CLOSE_RACE'),id);
      const snapshot=await p.evaluate(()=>window.__workspaceStub.probeClose());
      assert.equal(snapshot.activeId,id);assert.ok(snapshot.tabs.find(t=>t.id===id).dirty);
      assert.ok(snapshot.tabs.find(t=>t.id===id).editVersion>0);
      assert.ok(await p.locator('#editor-pane').evaluate(el=>el.inert));
      await p.getByRole('tab',{name:'gamma.md',exact:true}).click();
      assert.equal((await states(p)).activeId,id,'tab mutation blocked while native close snapshot pending');
      await p.evaluate(()=>window.__workspaceStub.notifyCloseDeferred('cancelled'));
      assert.equal(await p.locator('#editor-pane').evaluate(el=>el.inert),false);
      assert.equal(await p.getByTestId('status').getAttribute('data-error'),'false');
    });
    await session.context.close();session=null;
    await step('multidocument recovery retains native tab IDs and dirty state, no save',async()=>{
      session=await pageFor(browser,[{...files['/qa/alpha.md'],tabId:'restore-a',text:'# Recovered A',recovered:true},{...files['/qa/sub/beta.md'],tabId:'restore-b',text:'# Recovered B',recovered:true}]);
      const page=session.page;
      await reading(page,'Recovered B');
      assert.deepEqual((await states(page)).tabs.map(t=>[t.id,t.dirty]),[['restore-a',true],['restore-b',true]]);
      await tab(page,'alpha.md');await reading(page,'Recovered A');
      assert.equal(await page.evaluate(()=>window.__workspaceStub.saveCalls.length),0);
    });
    await session.context.close();session=null;
    await step('hidden outline-only uses no IPC, four 14 MiB visible images fit, full export suspends and restores live widgets',async()=>{
      session=await pageFor(browser);const page=session.page;
      await page.setViewportSize({width:1366,height:1800});
      await clickControl(page,'mode-editor');
      await page.evaluate(()=>{window.__workspaceStub.selected='/qa/heavy.md'});
      await clickControl(page,'open');await active(page,'heavy.md');
      await page.waitForFunction(()=>document.querySelector('#outline').textContent.includes('Media budget'));
      const cm=page.locator('.cm-content[contenteditable=true]');
      await cm.click();await page.keyboard.press('Control+End');await page.keyboard.insertText('\n## 最新标题');
      await page.waitForFunction(()=>document.querySelector('#outline').textContent.includes('最新标题'));
      assert.equal(await page.locator('#preview').evaluate(el=>el.childElementCount),0);
      assert.equal(await page.evaluate(()=>window.__workspaceStub.assetReads.filter(a=>a.docPath==='/qa/heavy.md').length),0);
      await clickControl(page,'mode-live');
      await page.waitForFunction(()=>[...document.querySelectorAll('.cm-live-rich-block img')].filter(x=>x.complete&&x.naturalWidth>0).length===4,{},{timeout:90000});
      assert.equal(await page.locator('#preview').evaluate(el=>el.childElementCount),0);
      assert.equal(await page.evaluate(()=>window.__workspaceStub.assetReads.filter(a=>a.docPath==='/qa/heavy.md').length),4);
      // Switch back to full reading: the live widgets release their budget,
      // all four full preview assets rehydrate from the same current source.
      await clickControl(page,'mode-reading');await reading(page,'最新标题');
      await page.waitForFunction(()=>[...document.querySelectorAll('#preview img')].filter(x=>x.complete&&x.naturalWidth>0).length===4,{},{timeout:90000});
      await clickControl(page,'mode-editor');
      assert.equal(await page.locator('#preview').evaluate(el=>el.childElementCount),0);
      // Use small actual synthetic PNGs for full HTML (56 MiB raw would
      // exceed the separate 64 MiB portable-HTML cap after base64 expansion).
      await page.evaluate(()=>{const q=window.__workspaceStub;q.selected='/qa/export-media.md';q.heavyUrl=null});
      await clickControl(page,'open');await active(page,'export-media.md');
      await clickControl(page,'mode-live');
      await page.waitForFunction(()=>[...document.querySelectorAll('.cm-live-rich-block img')].filter(x=>x.complete&&x.naturalWidth>0).length===4,{},{timeout:25000});
      await cm.click();await page.keyboard.press('Control+End');
      await page.keyboard.press('Enter');await page.keyboard.insertText('LATEST-LIVE-EXPORT');
      await page.evaluate(()=>{window.__workspaceStub.delayExport=true});
      await clickControl(page,'export-html');
      await page.waitForFunction(()=>typeof window.__workspaceStub.resolveExport==='function',{},{timeout:30000});
      const evidence=await page.evaluate(()=>({observation:window.__workspaceStub.exportObservation,
        latest:window.__workspaceStub.lastExport.html.includes('LATEST-LIVE-EXPORT'),
        images:(window.__workspaceStub.lastExport.html.match(/<img\b[^>]+src="data:image\/png;base64,/g)||[]).length}));
      assert.deepEqual(evidence,{observation:{liveWidgets:0,fullImages:4,inert:true},latest:true,images:4});
      await page.evaluate(()=>{const q=window.__workspaceStub;q.menuAction('undo');q.delayExport=false;q.resolveExport()});
      await page.waitForFunction(()=>!document.querySelector('#workspace').dataset.busy);
      await page.waitForFunction(()=>[...document.querySelectorAll('.cm-live-rich-block img')].filter(x=>x.complete&&x.naturalWidth>0).length===4,{},{timeout:25000});
      assert.equal(await page.locator('#preview').evaluate(el=>el.childElementCount),0);
      assert.equal(await page.locator('#editor-pane').evaluate(el=>el.inert),false);
      await clickControl(page,'mode-editor');
      assert.ok((await cm.textContent()).includes('LATEST-LIVE-EXPORT'),'menu undo blocked during export');
      await clickControl(page,'save');await page.waitForFunction(()=>!document.querySelector('#workspace').dataset.busy);
      const actualSource=await page.evaluate(()=>window.__workspaceStub.saveCalls.at(-1)?.text);
      assert.equal(actualSource,mediaSource+'\nLATEST-LIVE-EXPORT','canonical bytes must match original plus exact inserted marker');
      // Native multiline insertText is a different browser path than Enter;
      // it must preserve exactly the requested line breaks as well.
      await clickControl(page,'mode-live');
      await page.waitForFunction(()=>[...document.querySelectorAll('.cm-live-rich-block img')].filter(x=>x.complete&&x.naturalWidth>0).length===4,{},{timeout:25000});
      await page.keyboard.press('Control+End');
      await page.keyboard.insertText('\nMULTI-LIVE-A\nMULTI-LIVE-B');
      await page.evaluate(()=>{window.__workspaceStub.lastExport=null});
      await clickControl(page,'export-html');
      await page.waitForFunction(()=>!!window.__workspaceStub.lastExport,{},{timeout:30000});
      assert.ok(await page.evaluate(()=>{const q=window.__workspaceStub;return q.lastExport.html.includes('MULTI-LIVE-A')&&q.lastExport.html.includes('MULTI-LIVE-B')&&q.exportObservation.fullImages===4}));
      await page.waitForFunction(()=>!document.querySelector('#workspace').dataset.busy);
      await clickControl(page,'mode-editor');
      await clickControl(page,'save');await page.waitForFunction(()=>!document.querySelector('#workspace').dataset.busy);
      assert.equal(await page.evaluate(()=>window.__workspaceStub.saveCalls.at(-1).text),actualSource+'\nMULTI-LIVE-A\nMULTI-LIVE-B','native multiline input preserves exact line endings and original blocks');
    });
    assert.deepEqual(errors,[]);assert.deepEqual(requests,[]);
    console.log('Workspace renderer: PASS (12 scenarios)');
  }finally{
    await session?.context.close().catch(()=>{});await browser.close();
  }
})().catch(e=>{console.error('Workspace renderer FAIL',e);console.error({errors,requests});process.exitCode=1});
