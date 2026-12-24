'use strict';
// Actual bundled app, synthetic documents and native-dialog bridge only.
// MDS_BASELINE_DIST is optional exact 0.4 build for same-source visual evidence.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {pathToFileURL}=require('node:url');
const {chromium}=require('playwright-core');
const {clickControl}=require('./ui-controls.cjs');
const root=path.resolve(__dirname,'..');
const dist=process.env.MDS_TEST_DIST||path.join(root,'dist');
const browserExe=process.env.QA_CHROMIUM_EXE||process.env.MDS_CHROMIUM_EXECUTABLE||chromium.executablePath();
const output=process.env.MDS_QA_SHELL_SCREENSHOTS||fs.mkdtempSync(path.join(os.tmpdir(),'mds-shell-layout-'));
fs.mkdirSync(output,{recursive:true});
const source=[
 '# 技术方案 · 合成示例','','本文用于界面与阅读体验测试。正文是唯一保存的数据，不需要额外的编辑容器。','',
 '## 1 总体流程','','通过统一的文件入口打开文档，在编辑与阅读之间自由切换。','',
 '\`\`\`mermaid','flowchart TD',' A[文件选择] --> B[Markdown 原文]',' B --> C[即时编辑]',' B --> D[离线阅读]',' C --> E[保存]',' D --> E','\`\`\`','',
 '## 2 接口与约束','','| 模块 | 能力 |','| --- | --- |','| 编辑 | 标准 Markdown |','| 阅读 | 表格及流程图 |','',
 '## 3 结论','','保留原文，减少干扰。','','SHELL-EDIT-TARGET'
].join('\n');
const file=(name,text)=>({path:'/qa/'+name,name,text,bom:false,eol:'LF',encoding:'utf8',mtimeMs:100});
const first=file('技术方案-合成.md',source),second=file('第二份-合成.md','# 第二份合成文档\n\nSECOND-SHELL-MARKER\n');
const results=[],errors=[],remote=[];
let preferred=null;
function bootstrap(config) {
  const q=window.__shellQA={...config,chosen:config.first,states:[],saves:[],menu:null,discard:false,exports:[],drafts:{},treeCalls:[]};
  window.markdownNative={
    setOpenTabs:s=>q.states.push(s),recoverDrafts:async()=>[],saveDraft:async d=>{q.drafts[d.tabId]=d;return true},
    clearDraft:async id=>{delete q.drafts[id];return true},confirmDiscard:async()=>q.discard,
    openFile:async()=>q.chosen,openRecent:async()=>q.second,listRecent:async()=>[q.second],
    openFolder:async()=>({rootPath:'/qa',rootName:'QA',children:[
      ...[q.first,q.second].map(doc=>({type:'file',name:doc.name,path:doc.path})),
      {type:'file',name:'temporary-unavailable.md',path:'/qa/temporary-unavailable.md'}
    ]}),
    openFolderFile:async args=>{q.treeCalls.push(args.path);return [q.first,q.second].find(doc=>doc.path===args.path)||null},

    saveFile:async d=>{q.saves.push(d);return {...q.chosen,...d,name:d.path.split('/').at(-1),mtimeMs:d.mtimeMs+1}},
    saveAs:async d=>{q.saves.push(d);return {...q.chosen,...d,path:'/qa/save-as.md',name:'save-as.md',mtimeMs:101}},
    onMenuAction:fn=>q.menu=fn,readAsset:async()=>null,resolveAsset:async()=>null,
    exportHtml:async args=>{q.exports.push(args);return 'fixture.html'},
    exportPdf:async args=>{q.exports.push(args);return 'fixture.pdf'}
  };
  if(config.prefs){
    window.markdownNative.getViewMode=async()=>{const value=await window.__getShellView();if(config.readDelay)await new Promise(r=>setTimeout(r,config.readDelay));return value;};
    window.markdownNative.setViewMode=v=>window.__setShellView(v);
  }
}
async function mount(browser,target,{prefs=true,width=1366,height=850,readDelay=0}={}){
  const ctx=await browser.newContext({offline:true,viewport:{width,height}});
  if(prefs){
    await ctx.exposeFunction('__getShellView',()=>preferred);
    await ctx.exposeFunction('__setShellView',v=>{preferred=v;return true;});
  }
  await ctx.addInitScript(bootstrap,{first,second,prefs,readDelay});
  const p=await ctx.newPage();
  p.on('pageerror',e=>errors.push(e.message));p.on('request',r=>{if(/^https?:/i.test(r.url()))remote.push(r.url())});
  await p.goto(pathToFileURL(path.join(target,'index.html')).href);
  await p.waitForFunction(()=>!!document.querySelector('.cm-content')&&window.__shellQA.states.length);
  return {p,ctx};
}
async function mode(p,name){await p.waitForFunction(n=>document.querySelector('#workspace')?.dataset.mode===n,name)}
async function active(p,name){await p.waitForFunction(n=>document.querySelector('#file-name')?.textContent===n,name)}
async function open(p,which=first){
  await p.evaluate(f=>window.__shellQA.chosen=f,which);
  await clickControl(p,'open');await active(p,which.name);
  await p.waitForFunction(()=>!document.querySelector('#workspace').dataset.busy);
}
async function step(name,fn){const detail=await fn();results.push({name,detail});console.log('PASS',name,JSON.stringify(detail||{}));}
async function screenshot(p,name){await p.screenshot({path:path.join(output,name)});}
async function geometry(p){
  return p.evaluate(()=>{
    const b=id=>{const r=document.getElementById(id)?.getBoundingClientRect();return r?[r.x,r.y,r.width,r.height]:null};
    const controls=[...document.querySelectorAll('.quiet-control,.chrome-popup > summary')].map(e=>{
      const r=e.getBoundingClientRect();const hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);
      return {id:e.dataset.testid,x:r.x,right:r.right,height:r.height,visible:r.height>0,clickable:!!hit&&e.contains(hit)};
    });
    return {width:innerWidth,height:innerHeight,scrollWidth:document.documentElement.scrollWidth,
      workspace:b('workspace'),footer:document.querySelector('.statusbar')?.getBoundingClientRect().height,
      tabVisible:!!document.querySelector('.document-tabs')?.getBoundingClientRect().height,controls};
  });
}
(async()=>{
  assert.ok(fs.existsSync(browserExe)&&fs.existsSync(path.join(dist,'index.html')));
  const browser=await chromium.launch({executablePath:browserExe,headless:true,args:['--disable-gpu']});
  try{
    const {p,ctx}=await mount(browser,dist);
    await step('default live, no top branding/toolbar/duplicate document title, single tab strip collapsed',async()=>{
      await mode(p,'live');await open(p);await p.waitForFunction(()=>document.querySelector('.cm-live-rich-block svg'),{},{timeout:20000});
      const g=await geometry(p);assert.equal(g.workspace[1],0);assert.equal(g.tabVisible,false);assert.equal(g.footer,34);
      assert.equal(await p.locator('.topbar,.brand,.docbar').count(),0);
      assert.equal(await p.locator('#editor-label').isVisible(),false);
      assert.equal(await p.getByRole('tab').count(),0);
      assert.match(await p.title(),/技术方案-合成\.md/);
      assert.equal(await p.locator('#file-name').getAttribute('class'),'sr-only');
      assert.ok(await p.getByTestId('open').isHidden()&&await p.locator('#format-tools').isHidden());
      assert.ok(g.controls.every(c=>c.visible&&c.clickable));
      for(const [width,height] of [[1366,850],[760,700],[390,850]]){
        await p.setViewportSize({width,height});
        await screenshot(p,'after-'+width+'-live.png');
      }
      await p.setViewportSize({width:1366,height:850});
      return g;
    });
    await step('real disclosure keyboard focus, tab into actual command, Escape and click-away',async()=>{
      const toggle=p.getByTestId('file-menu-toggle');
      await toggle.focus();await p.keyboard.press('Shift+Tab');await p.keyboard.press('Tab');
      assert.equal(await p.evaluate(()=>document.activeElement.dataset.testid),'file-menu-toggle');
      const focusPaint=await toggle.evaluate(e=>{const s=getComputedStyle(e);return [s.outlineStyle,s.outlineOffset,s.outlineColor]});
      assert.deepEqual(focusPaint,['solid','-2px','rgb(82, 111, 141)']);
      await p.keyboard.press('Enter');assert.ok(await p.getByTestId('new').isVisible());
      await p.keyboard.press('Tab');assert.equal(await p.evaluate(()=>document.activeElement.dataset.testid),'new');
      await p.keyboard.press('Escape');assert.ok(await p.getByTestId('new').isHidden());
      assert.equal(await p.evaluate(()=>document.activeElement.dataset.testid),'file-menu-toggle');
      await p.getByTestId('format-menu-toggle').click();assert.ok(await p.locator('[data-format=bold]').isVisible());
      await p.getByTestId('sidebar-toggle').click();assert.ok(await p.locator('#format-tools').isHidden());
      await p.getByTestId('sidebar-toggle').click();
      return {keyboard:true,realButtons:true};
    });
    await step('mode selection persisted and restored across a fresh renderer context; menus reflect actual view',async()=>{
      await clickControl(p,'mode-editor');await mode(p,'editor');
      assert.equal(preferred,'editor');assert.equal(await p.locator('#view-menu-label').textContent(),'源码');
      const reopened=await mount(browser,dist);try{
        await mode(reopened.p,'editor');
        await clickControl(reopened.p,'mode-reading');await mode(reopened.p,'reading');
        assert.equal(preferred,'reading');assert.ok(await reopened.p.locator('#editor-pane').isHidden());
        await clickControl(reopened.p,'mode-live');assert.equal(preferred,'live');
      }finally{await reopened.ctx.close()}
      await clickControl(p,'mode-live');await mode(p,'live');
      preferred='reading';
      const delayed=await mount(browser,dist,{readDelay:1000});
      try{
        await clickControl(delayed.p,'mode-editor');await mode(delayed.p,'editor');
        await delayed.p.waitForTimeout(1100);
        assert.equal(await delayed.p.locator('#workspace').getAttribute('data-mode'),'editor','late preference must not overwrite user choice');
      }finally{await delayed.ctx.close()}
      await clickControl(p,'mode-live');await mode(p,'live');
      return {restored:'editor',latest:preferred,lateReadCannotSteal:true};
    });
    await step('format/native menu and save operate on the same source; dirty indicator stays visible',async()=>{
      await clickControl(p,'mode-editor');const cm=p.locator('.cm-content[contenteditable=true]');
      await cm.click();await p.keyboard.press('Control+End');await p.keyboard.press('Home');await p.keyboard.press('Shift+End');
      await clickControl(p,'button[data-format=bold]',{selector:true});
      await p.waitForFunction(()=>window.__shellQA.states.at(-1).tabs[0].dirty);
      assert.ok(await p.locator('#dirty-dot').isVisible());await clickControl(p,'save');
      await p.waitForFunction(()=>window.__shellQA.saves.length>0);
      assert.ok((await p.evaluate(()=>window.__shellQA.saves.at(-1).text)).endsWith('**SHELL-EDIT-TARGET**'));
      await p.evaluate(()=>window.__shellQA.menu('showFiles'));
      assert.ok(await p.getByTestId('open-folder').isVisible());
      await p.evaluate(()=>window.__shellQA.menu('showOutline'));
      assert.ok(await p.getByTestId('outline').isVisible());
      await clickControl(p,'mode-live');await mode(p,'live');
      return {activeSource:true,menuBridge:true};
    });
    await step('multi tabs appear, switch normally, Ctrl+Tab and close restore quiet single-document layout',async()=>{
      await open(p,second);assert.equal(await p.getByRole('tab').count(),2);
      await screenshot(p,'after-1366-tabs.png');
      await p.keyboard.press('Control+Tab');await active(p,first.name);
      await p.getByRole('tab',{name:second.name,exact:true}).click();await active(p,second.name);
      await p.getByRole('button',{name:'关闭 '+second.name,exact:true}).click();await active(p,first.name);
      assert.equal(await p.locator('[role=tab]').count(),1);assert.equal(await p.getByRole('tab').count(),0);
      assert.equal((await geometry(p)).workspace[1],0);
      return {visibleTabs:0,retainedDocument:first.name};
    });
    await step('responsive 1366, 760, 390 and 320 CSS pixels: controls, all popups, mobile side drawer',async()=>{
      const checks=[];
      for(const [width,height] of [[1366,850],[760,700],[390,850],[320,500]]){
        await p.setViewportSize({width,height});
        await screenshot(p,'responsive-'+width+'-live.png');
        const g=await geometry(p);assert.ok(g.scrollWidth<=width+2);assert.ok(g.controls.every(c=>c.x>=0&&c.right<=width+2&&c.visible&&c.clickable));
        for(const name of ['file','format','view']){
          await p.getByTestId(name+'-menu-toggle').click();
          const panel=p.locator('[data-shell-menu='+name+'] > .shell-panel');
          const b=await panel.boundingBox();assert.ok(b&&b.x>=0&&b.x+b.width<=width+1&&b.y>=0&&b.y+b.height<height);
          await p.getByTestId(name+'-menu-toggle').click();
        }
        if(width<=760){
          await p.getByTestId('sidebar-toggle').click();assert.ok(await p.getByTestId('sidebar-files').isVisible());
          await screenshot(p,'after-'+width+'-drawer.png');
          await p.keyboard.press('Escape');assert.equal(await p.getByTestId('sidebar-toggle').getAttribute('aria-expanded'),'false');
        }
        checks.push({width,footer:g.footer,controls:g.controls.length});
      }
      return checks;
    });
    await step('recent item selectable from actual File menu and data path unchanged',async()=>{
      await clickControl(p,'recent');
      await p.getByRole('button',{name:second.name,exact:true}).click();await active(p,second.name);
      assert.equal(await p.getByRole('tab').count(),2);
      assert.ok(await p.getByTestId('new').isHidden());
      return {recent:true};
    });
    await step('mobile file drawer closes on successful existing/current tab selection; failed opens preserve focus and drawer',async()=>{
      await p.setViewportSize({width:390,height:850});
      await clickControl(p,'mode-reading');
      await p.getByTestId('sidebar-toggle').click();
      await clickControl(p,'sidebar-files');
      const refresh=p.getByTestId('folder-refresh');
      assert.ok(await refresh.isDisabled());
      await refresh.hover();
      assert.equal(await refresh.evaluate(e=>getComputedStyle(e).backgroundColor),'rgba(0, 0, 0, 0)');
      await clickControl(p,'open-folder');
      await p.waitForFunction(()=>!document.querySelector('#workspace').dataset.busy);
      const toggle=p.getByTestId('sidebar-toggle');
      const row=doc=>p.locator('[data-tree-file="'+doc.path+'"]');
      assert.equal(await toggle.getAttribute('aria-expanded'),'true');
      await row(first).click();await active(p,first.name);
      await p.waitForFunction(()=>!document.querySelector('#workspace').dataset.busy);
      assert.equal(await toggle.getAttribute('aria-expanded'),'false');
      assert.equal(await p.evaluate(()=>document.activeElement.id),'outline-toggle');
      assert.equal(await p.getByRole('tab').count(),2);
      await toggle.click();assert.equal(await row(first).getAttribute('aria-current'),'true');
      await row(first).click();await p.waitForFunction(()=>!document.querySelector('#workspace').dataset.busy);
      assert.equal(await toggle.getAttribute('aria-expanded'),'false');
      await toggle.click();
      await p.locator('[data-tree-file="/qa/temporary-unavailable.md"]').click();
      await p.waitForFunction(()=>!document.querySelector('#workspace').dataset.busy);
      assert.equal(await toggle.getAttribute('aria-expanded'),'true');
      assert.equal(await p.getByTestId('status').getAttribute('data-error'),'true');
      assert.deepEqual(await p.evaluate(()=>window.__shellQA.treeCalls),['/qa/temporary-unavailable.md']);
      await row(second).focus();await p.keyboard.press('Escape');
      assert.equal(await toggle.getAttribute('aria-expanded'),'false');
      assert.equal(await p.evaluate(()=>document.activeElement.id),'outline-toggle');
      await toggle.click();await p.locator('#sidebar-shade').click({position:{x:375,y:300}});
      assert.equal(await toggle.getAttribute('aria-expanded'),'false');
      return {existingAndCurrent:true,failedKept:true,noDuplicateRead:true,focusRestored:true};
    });
    if(process.env.MDS_BASELINE_DIST){
      const base=await mount(browser,process.env.MDS_BASELINE_DIST,{prefs:false});
      try{
        await open(base.p);await clickControl(base.p,'mode-live');await mode(base.p,'live');
        await base.p.waitForFunction(()=>document.querySelector('.cm-live-rich-block svg'),{},{timeout:20000});
        for(const [width,height] of [[1366,850],[760,700],[390,850]]){
          await base.p.setViewportSize({width,height});
          await screenshot(base.p,'before-'+width+'-live.png');
        }
      }finally{await base.ctx.close();}
    }
    await ctx.close();assert.deepEqual(errors,[]);assert.deepEqual(remote,[]);
    fs.writeFileSync(path.join(output,'shell-layout-report.json'),JSON.stringify({results,errors,remote},null,2));
    console.log('QA',results.length,'pass / 0 fail;',output);
  }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
