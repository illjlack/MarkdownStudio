'use strict';
const {clickControl}=require('./ui-controls.cjs');
// Fallback Chromium-only QA of the *actual bundled renderer*, not Electron IPC.
// Run when Electron binary is unavailable or to isolate renderer behaviour.
const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const {pathToFileURL}=require('node:url');
const {performance}=require('node:perf_hooks');
const {chromium}=require('playwright-core');
const {root,createSandbox}=require('./fixture-helpers.cjs');

const s=createSandbox();
const exe=process.env.QA_CHROMIUM_EXE || [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
].find(p=>fs.existsSync(p));
const results=[], remote=[], errors=[], logs=[];
let browser, context, page;
async function step(name,fn,essential=false){
  const t=performance.now();
  try{const detail=await fn();const result={name,status:'pass',elapsedMs:Math.round(performance.now()-t),detail};results.push(result);console.log('PASS '+name+(detail?' '+JSON.stringify(detail):''));}
  catch(e){results.push({name,status:'fail',error:e.message});console.log('FAIL '+name+' '+e.message);if(essential)throw e;}
}
function reading(){return page.locator('.reading-content').first();}
async function text(value,timeout=25000){
  await page.waitForFunction(v=>document.querySelector('.reading-content')?.textContent.includes(v),value,{timeout});
}
async function saveScreenshot(name){await page.screenshot({path:path.join(s.outputDir,name),timeout:15000});}

(async()=>{
  try{
    console.log('Renderer QA only (native IPC stub); output: '+s.outputDir);
    await step('launch built app renderer in installed Chromium, network blocked',async()=>{
      assert.ok(exe&&fs.existsSync(exe),'installed Chromium/QA_CHROMIUM_EXE missing');
      assert.ok(fs.existsSync(path.join(root,'dist/index.html')),'run npm run build');
      browser=await chromium.launch({executablePath:exe,headless:true,args:['--disable-gpu']});
      context=await browser.newContext({viewport:{width:1366,height:850},offline:true});
      await context.addInitScript(cfg=>{
        const q={...cfg,opened:false,lastSaved:null,html:null,pdf:null,svg:null,png:null};
        window.__qa=q;
        window.markdownNative={
          openFile:async()=>{q.opened=true;return {name:'synthetic.md',path:'C:/qa/synthetic.md',text:q.source,bom:true,eol:'\r\n',encoding:'utf8',mtimeMs:123};},
          saveFile:async args=>{q.lastSaved=args;return {name:'synthetic.md',path:'C:/qa/synthetic.md',...args,mtimeMs:124};},
          saveAs:async args=>{q.lastSaved=args;return {name:'synthetic-copy.md',path:'C:/qa/synthetic-copy.md',...args,mtimeMs:125};},
          readAsset:async ({relativePath})=> {
            try{return decodeURI(relativePath).includes('assets/测试图.png')?q.image:null;}catch{return null;}
          },
          exportHtml:async({html})=>{q.html=html;return 'qa.html';},
          exportPdf:async({html})=>{q.pdf=html;return 'qa.pdf';},
          copyPng:async({dataUrl})=>{q.png=dataUrl;return true;},
          copyText:async(svg)=>{q.svg=svg;return true;},
          setDocumentState:()=>{},onMenuAction:()=>{},confirmDiscard:async()=>true
        };
      },{source:s.source,image:'data:image/png;base64,'+fs.readFileSync(s.image).toString('base64')});
      page=await context.newPage();
      page.on('request',r=>{if(/^https?:/i.test(r.url()))remote.push(r.url());});
      page.on('pageerror',e=>errors.push(e.message));
      page.on('console',msg=>{if(msg.type()==='error')logs.push(msg.text());});
      await page.goto(pathToFileURL(path.join(root,'dist/index.html')).href);
      await clickControl(page,'mode-split');
      await clickControl(page,'open');
      await text('TAIL-VALID-2026');
    },true);
    await step('valid diagrams render, invalid diagram isolated, local image/KaTeX/tables present',async()=>{
      await page.waitForFunction(()=>document.querySelectorAll('.reading-content .diagram[data-diagram] svg').length>=2,{},{timeout:30000});
      const r=reading();
      assert.ok(await r.locator('table').count()>=1);
      assert.ok(await r.locator('pre code').count()>=1);
      assert.ok(await r.locator('.katex').count()>=1);
      await page.waitForFunction(()=>document.querySelector('.reading-content img[alt="合成测试图"]')?.naturalWidth===96,{},{timeout:15000});
      const ids=await r.locator('h3').evaluateAll(es=>es.filter(e=>e.textContent.trim()==='重复标题').map(e=>e.id));
      assert.ok(ids.length===2&&ids.every(Boolean)&&new Set(ids).size===2);
      return {diagramSvgs:await r.locator('.diagram[data-diagram] svg').count(), ids};
    });
    await step('safe DOM and no remote requests under blocked network',async()=>{
      const r=await page.evaluate(()=>{
        const el=document.querySelector('.reading-content');
        return {scripts:el.querySelectorAll('script,iframe,object,embed').length,
          active:Array.from(el.querySelectorAll('*')).flatMap(x=>[...x.attributes].filter(a=>/^on/i.test(a.name)||(/^(href|src|xlink:href)$/i.test(a.name)&&/^(javascript|vbscript|file):/i.test(a.value))).map(a=>a.name+'='+a.value)),
          scriptExecuted:!!window.__QA_SCRIPT_EXECUTED__,eventExecuted:!!window.__QA_EVENT_EXECUTED__};
      });
      assert.equal(r.scripts,0);assert.deepEqual(r.active,[]);assert.equal(r.scriptExecuted,false);assert.equal(r.eventExecuted,false);assert.deepEqual(remote,[]);
      return r;
    });
    await step('single reading mode and responsive diagram layout',async()=>{
      await clickControl(page,'mode-reading');
      const results=[];
      for(const width of [1600,1366,920,780,640,390]){
        await page.setViewportSize({width,height:850});
        await page.waitForTimeout(300);
        const result=await page.evaluate(()=>{
          const h=document.documentElement;
          const r=document.querySelector('.reading-content');
          const controls=[...document.querySelectorAll('.statusbar > #outline-toggle,.shell-controls .chrome-popup > summary')].map(e=>{
            const b=e.getBoundingClientRect();
            const visible=b.width>0&&b.height>0&&getComputedStyle(e).visibility==='visible';
            const hit=document.elementFromPoint(b.left+b.width/2,b.top+b.height/2);
            return {name:e.dataset.testid,left:Math.round(b.left),right:Math.round(b.right),bottom:Math.round(b.bottom),visible,clickable:!!hit&&(hit===e||e.contains(hit))};
          });
          return {viewport:innerWidth,pageWidth:h.scrollWidth,bodyWidth:document.body.scrollWidth,controls,
            readingWidth:Math.round(r.getBoundingClientRect().width),
            overflow:[...document.querySelectorAll('.statusbar,.statusbar *,.workspace,.outline-pane,.preview-pane')].filter(e=>e.getBoundingClientRect().right>innerWidth+2).map(e=>({tag:e.tagName,cls:e.className.toString(),right:Math.round(e.getBoundingClientRect().right),label:e.textContent.slice(0,80)})).slice(0,12),
            diagrams:[...r.querySelectorAll('.diagram[data-diagram]')].map(x=>Math.round(x.getBoundingClientRect().right))};
        });
        await saveScreenshot('renderer-reading-'+width+'.png');
        assert.ok(result.pageWidth<=result.viewport+2,'horizontal overflow: '+JSON.stringify(result));
        assert.ok(result.bodyWidth<=result.viewport+2,'body overflow: '+JSON.stringify(result));
        assert.ok(result.diagrams.every(x=>x<=result.viewport+2),'diagram escapes window: '+JSON.stringify(result));
        assert.ok(result.controls.every(c=>c.visible&&c.clickable&&c.left>=0&&c.right<=result.viewport+2),'statusbar controls clipped or obscured: '+JSON.stringify(result.controls));
        if(width===390&&await page.getByTestId('recent').count()){
          await clickControl(page,'recent');
          const recent=await page.locator('#recent-list').boundingBox();
          assert.ok(recent&&recent.x>=0&&recent.x+recent.width<=width+2&&recent.y>=0,'recent popup clipped in narrow window');
          await saveScreenshot('renderer-recent-390.png');
          await clickControl(page,'recent');
          await page.getByTestId('file-menu-toggle').click();
        }
        results.push({...result,controls:result.controls.map(c=>({name:c.name,right:c.right,clickable:c.clickable}))});
      }
      return results;
    });
    await step('actual diagram toolbar zoom and copy to intercepted PNG/SVG',async()=>{
      await page.setViewportSize({width:1366,height:850});
      const graph=reading().locator('.diagram[data-diagram]').filter({has:page.locator('svg')}).first();
      await graph.hover();
      const button=n=>graph.locator('[data-mds-action="'+n+'"]').first();
      await button('original').click();
      assert.equal(await button('original').getAttribute('aria-pressed'),'true');
      await button('fit').click();
      assert.equal(await button('fit').getAttribute('aria-pressed'),'true');
      await button('zoom').click();
      const modal=page.locator('.mds-zoom-dialog');
      await modal.waitFor({state:'visible'});
      await page.waitForFunction(()=>document.querySelector('.mds-zoom-dialog img')?.naturalWidth>0,{},{timeout:10000});
      await saveScreenshot('renderer-zoom.png');
      await modal.locator('[data-mds-action="close"]').click();
      await modal.waitFor({state:'hidden'});
      await button('svg').click();
      await page.waitForFunction(()=>window.__qa.svg!==null,{},{timeout:15000});
      const svg=await page.evaluate(()=>window.__qa.svg);
      assert.match(svg,/^<svg[\s>]/);
      await button('png').click();
      await page.waitForFunction(()=>window.__qa.png!==null,{},{timeout:15000});
      const png=await page.evaluate(()=>window.__qa.png);
      assert.match(png,/^data:image\/png;base64,/);
      const bytes=Buffer.from(png.split(',')[1],'base64');
      assert.ok(bytes.length>500);
      fs.writeFileSync(path.join(s.outputDir,'diagram-copy.png'),bytes);
      fs.writeFileSync(path.join(s.outputDir,'diagram-copy.svg'),svg,'utf8');
      return {pngBytes:bytes.length,svgBytes:svg.length};
    });
    await step('rendered export contains offline CSS, Mermaid, local image and no active content',async()=>{
      await clickControl(page,'export-html');
      await page.waitForFunction(()=>window.__qa.html!==null,{},{timeout:30000});
      const html=await page.evaluate(()=>window.__qa.html);
      assert.match(html,/<table\b/);
      assert.match(html,/<svg\b/);
      assert.match(html,/data:image\/png;base64,/);
      assert.match(html,/TAIL-VALID-2026/);
      assert.doesNotMatch(html,/<script\b/i);
      assert.doesNotMatch(html,/<(?:iframe|object|embed)\b/i);
      assert.match(html,/\.reading-content\b/);
      // KaTeX offline fonts are necessary: export cannot point at dist/ or CDN assets.
      assert.match(html,/@font-face/i,'export must include KaTeX fonts');
      assert.match(html,/url\(["']?data:/i,'export must embed the font data');
      const p=path.join(s.outputDir,'renderer-export.html');
      fs.writeFileSync(p,html,'utf8');
      const other=await context.newPage();
      try{
        await other.goto(pathToFileURL(p).href);
        await other.locator('main.reading-content').waitFor({state:'attached'});
        await other.screenshot({path:path.join(s.outputDir,'renderer-export.png')});
      }finally{await other.close();}
      return {bytes:Buffer.byteLength(html)};
    });
    await step('actual editor input and undo/redo update preview; no native claim',async()=>{
      await clickControl(page,'mode-split');
      const cm=page.locator('.cm-content[contenteditable=true]').first();
      await cm.click();await page.keyboard.press('Control+End');
      await page.keyboard.insertText('\n\nQA-BROWSER-中文编辑');
      await text('QA-BROWSER-中文编辑');
      await page.keyboard.press('Control+z');
      await page.waitForFunction(()=>!document.querySelector('.reading-content')?.textContent.includes('QA-BROWSER-中文编辑'));
      await page.keyboard.press('Control+y');
      try{await text('QA-BROWSER-中文编辑',3000);}catch(_){await page.keyboard.press('Control+Shift+z');await text('QA-BROWSER-中文编辑');}
      await clickControl(page,'save');
      await page.waitForFunction(()=>!!window.__qa.lastSaved);
      const payload=await page.evaluate(()=>window.__qa.lastSaved);
      assert.ok(payload.text.endsWith('QA-BROWSER-中文编辑'));
      assert.equal(payload.bom,true);
      await saveScreenshot('renderer-edited-split.png');
    });
    await step('renderer has no uncaught errors or attempted remote network',async()=>{
      assert.deepEqual(errors,[]);assert.deepEqual(remote,[]);
      return {consoleErrorCount:logs.length};
    });
  }catch(e){console.log('Stopped:',e.message);}
  finally{
    if(browser)await browser.close().catch(()=>{});
    fs.writeFileSync(path.join(s.outputDir,'renderer-qa.json'),JSON.stringify({results,remote,errors,logs},null,2),'utf8');
    const pass=results.filter(r=>r.status==='pass').length,fail=results.filter(r=>r.status==='fail').length;
    console.log('Renderer-only QA '+pass+' pass / '+fail+' fail; '+s.outputDir);
    process.exitCode=fail||pass===0?1:0;
  }
})();
