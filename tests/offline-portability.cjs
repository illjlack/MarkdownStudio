'use strict';
const {clickControl}=require('./ui-controls.cjs');
// Cross-platform Chromium acceptance of actual bundled renderer and exported file.
// Native dialogs/export writes are intercepted. File reading/asset resolution use
// the same production file-utils functions as Electron. No Windows PC is required.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL, fileURLToPath } = require('node:url');
const { performance } = require('node:perf_hooks');
const { chromium } = require('playwright-core');
const { createSandbox, markdownBytes, root } = require('./fixture-helpers.cjs');
const { readDocument, toFileInfo, readLocalAsset } = require('../src/main/file-utils.cjs');
const s = createSandbox();
const output = s.outputDir;
const exe = process.env.QA_CHROMIUM_EXE || [
  '/usr/bin/chromium','/usr/bin/chromium-browser','/usr/bin/google-chrome',
  '/opt/google/chrome/chrome',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
].find(p => fs.existsSync(p));
const paragraph = '最新未保存正文 PORTABILITY-文本-2026';
const oldNode = '待替代旧版节点';
const newNode = '新图终点-2026';
const graphLine = node => 'A["合成起点"] --> B["'+node+'"]';
const source = s.source+'\n\n## 离线最后审阅\n\n```mermaid\nflowchart TD\n'+graphLine(oldNode)+'\n```';
const originalBytes = markdownBytes(source, {bom:true,eol:'\r\n'});
fs.writeFileSync(s.file,originalBytes);
const results = [], allRemote = [], allErrors = [], allConsole = [];
let browser, writer, reader, oldDocDir;
async function step(name,fn){
  const t=performance.now();
  try{
    const detail=await fn();
    const r={name,status:'pass',elapsedMs:Math.round(performance.now()-t),detail};
    results.push(r);console.log('PASS',name,JSON.stringify(detail||{}));
    return detail;
  }catch(error){
    results.push({name,status:'fail',error:String(error?.message||error).slice(0,1200)});
    throw error;
  }
}
function trace(page,label){
  const urls=[];
  page.on('request',r=>{
    urls.push(r.url());
    if(/^https?:/i.test(r.url()))allRemote.push({label,url:r.url()});
  });
  page.on('pageerror',e=>allErrors.push({label,error:e.message}));
  page.on('console',m=>{if(m.type()==='error')allConsole.push({label,error:m.text()});});
  return urls;
}
function isFileRequestFor(url, expected){
  try{return url.startsWith('file:')&&path.resolve(fileURLToPath(url))===path.resolve(expected);}
  catch{return false;}
}
async function screenshot(page,name){await page.screenshot({path:path.join(output,name),timeout:15000});}

(async()=>{
  let movedFile, originalName, bytes;
  try{
    console.log('Offline portability QA (Chromium + file-utils; native bridge intercepted):',output);
    await step('open real Unicode-named BOM/CRLF fixture in actual renderer',async()=>{
      assert.ok(exe&&fs.existsSync(exe),'set QA_CHROMIUM_EXE to an installed Chromium/Chrome');
      const dist=path.join(s.dir,'bundle-snapshot');
      fs.cpSync(path.join(root,'dist'),dist,{recursive:true});
      assert.ok(fs.existsSync(path.join(dist,'index.html')),'build first (npm run build)');
      const record=await readDocument(s.file);
      const info=toFileInfo(record);
      assert.equal(info.name,path.basename(s.file));
      assert.equal(info.bom,true);
      assert.equal(info.eol,'\r\n');
      originalName=info.name;
      browser=await chromium.launch({executablePath:exe,headless:true,args:['--disable-gpu']});
      writer=await browser.newContext({offline:true,viewport:{width:1366,height:850}});
      await writer.exposeFunction('__qaAsset',async ({docPath,relativePath})=>{
        assert.equal(docPath,info.path,'asset read scoped to selected doc');
        // Slow real local I/O to ensure export waits for current revision's assets.
        await new Promise(r=>setTimeout(r,60));
        return readLocalAsset(record,relativePath);
      });
      await writer.addInitScript(cfg=>{
        window.__qa={html:null,exportCalls:0,saveCalls:0,opened:0,info:cfg};
        window.markdownNative={
          openFile:async()=>{window.__qa.opened++;return cfg;},
          readAsset:args=>window.__qaAsset(args),
          saveFile:async()=>{window.__qa.saveCalls++;throw Error('Unexpected save');},
          saveAs:async()=>{window.__qa.saveCalls++;throw Error('Unexpected saveAs');},
          exportHtml:async args=>{window.__qa.html=args;window.__qa.exportCalls++;return 'synthetic-export.html';},
          setDocumentState:()=>{},onMenuAction:()=>{},confirmDiscard:async()=>true
        };
      },info);
      const p=await writer.newPage();trace(p,'editor');
      await p.goto(pathToFileURL(path.join(dist,'index.html')).href);
      await clickControl(p,'mode-split');
      await p.waitForFunction(()=>!!document.querySelector('.cm-content[contenteditable=true]')&&!!document.querySelector('.reading-content h1'));
      await clickControl(p,'open');
      await p.waitForFunction(name=>document.querySelector('[data-testid=file-name]')?.textContent===name,info.name);
      await p.waitForFunction(node=>{
        const r=document.querySelector('.reading-content');
        return r?.querySelectorAll('.diagram[data-diagram] svg').length===3&&r.querySelector('img[alt="合成测试图"]')?.naturalWidth===96&&r.querySelector('.diagram:last-of-type svg')?.textContent.includes(node);
      },oldNode,{timeout:30000});
      return {name:info.name,characters:info.text.length,diagramCount:3,assetSource:'real file-utils'};
    });
    await step('edit unsaved text and final graph, click Export immediately',async()=>{
      const p=writer.pages()[0];
      const cm=p.locator('.cm-content[contenteditable=true]').first();
      await cm.click();
      await p.keyboard.press('Control+End');
      await p.keyboard.press('Enter');
      await p.keyboard.press('Enter');
      await p.keyboard.insertText(paragraph);
      // Last line is the new paragraph, then blank line, closing fence,
      // and final graph edge. Change the edge in one editor transaction.
      await p.keyboard.press('Control+End');
      await p.keyboard.press('ArrowUp');
      await p.keyboard.press('ArrowUp');
      await p.keyboard.press('ArrowUp');
      await p.keyboard.press('Home');
      await p.keyboard.press('Shift+End');
      await p.keyboard.insertText(graphLine(newNode));
      // Trigger the genuine app button while the debounce/current async render may
      // still be pending. No sleep or waitForText after the last edit.
      const click=await p.evaluate((fresh)=>{
        const dirty=!document.querySelector('#dirty-dot')?.hidden;
        const previewHasLatest=!![...document.querySelectorAll('.reading-content .diagram[data-diagram] svg')].at(-1)?.textContent.includes(fresh);
        const status=document.querySelector('#status')?.textContent;
        document.querySelector('[data-testid=export-html]').click();
        return {dirty,previewHasLatest,status};
      },newNode);
      assert.equal(click.dirty,true,'document must still be dirty at click');
      await p.waitForFunction(()=>window.__qa.exportCalls===1,{},{timeout:30000});
      const q=await p.evaluate(()=>({args:window.__qa.html,saveCalls:window.__qa.saveCalls}));
      assert.equal(q.saveCalls,0,'export must not implicitly save Markdown');
      assert.deepEqual(fs.readFileSync(s.file),originalBytes,'source Markdown unchanged');
      const dirty=await p.locator('#dirty-dot').isVisible();
      assert.equal(dirty,true,'export does not clear dirty flag');
      assert.equal(q.args.suggestedName,path.basename(originalName,path.extname(originalName))+'.html');
      const html=q.args.html;
      const stage=path.join(output,q.args.suggestedName);
      fs.writeFileSync(stage,html,'utf8');bytes=Buffer.byteLength(html);
      const semantic=await p.evaluate(({html,paragraph,newNode,oldNode})=>{
        const doc=new DOMParser().parseFromString(html,'text/html');
        const r=doc.querySelector('main.reading-content');
        const svg=[...r.querySelectorAll('.diagram[data-diagram] svg')];
        return {paragraph:r.textContent.includes(paragraph),svgCount:svg.length,finalGraph:svg.at(-1)?.textContent,hasNew:svg.at(-1)?.textContent.includes(newNode),hasOld:r.textContent.includes(oldNode)};
      },{html,paragraph,newNode,oldNode});
      assert.equal(semantic.paragraph,true,'export included latest unsaved paragraph');
      assert.equal(semantic.svgCount,3,'three valid diagrams exported');
      assert.equal(semantic.hasNew,true,'export final graph text: '+JSON.stringify(semantic.finalGraph));
      assert.equal(semantic.hasOld,false,'stale graph label excluded');
      const external=fs.mkdtempSync(path.join(os.tmpdir(),'markdown-studio-offline-relocated-'));
      movedFile=path.join(external,path.basename(stage));
      fs.renameSync(stage,movedFile);
      // Relocate original source folder (only synthetic material) so the old
      // document and relative image URLs cannot accidentally keep working.
      oldDocDir=path.join(s.dir,'synthetic-original-relocated');
      fs.renameSync(s.docDir,oldDocDir);
      assert.ok(!fs.existsSync(s.file)&&!fs.existsSync(s.image));
      await screenshot(p,'unsaved-export-editor.png');
      await writer.close();writer=null;
      await browser.close();browser=null;
      return {immediateClick:click,htmlBytes:bytes,relocated:movedFile,sourceUnchanged:true,stillDirty:true};
    });
    await step('fresh browser opens lone relocated HTML offline with all data intact',async()=>{
      // Fresh process/profile, not a second tab of the editor browser.
      browser=await chromium.launch({executablePath:exe,headless:true,args:['--disable-gpu']});
      reader=await browser.newContext({offline:true,viewport:{width:920,height:850}});
      const p=await reader.newPage();const urls=trace(p,'relocated');
      await p.goto(pathToFileURL(movedFile).href);
      await p.waitForFunction(()=>document.querySelector('main.reading-content img[alt="合成测试图"]')?.naturalWidth===96);
      await p.evaluate(()=>document.fonts.ready);
      const findings=await p.evaluate(({paragraph,newNode,oldNode})=>{
        const r=document.querySelector('main.reading-content');
        const svg=[...r.querySelectorAll('.diagram[data-diagram] svg')];
        const img=r.querySelector('img[alt="合成测试图"]');
        const anchors=[...r.querySelectorAll('a[href^="#"]')].map(a=>{
          const href=a.getAttribute('href');let id;
          try{id=decodeURIComponent(href.slice(1));}catch{id=href.slice(1);}
          return {id,resolves:!!document.getElementById(id),label:a.textContent};
        });
        const active=[...document.querySelectorAll('*')].flatMap(n=>[...n.attributes]
          .filter(a=>/^on/i.test(a.name)||(/^(href|src|xlink:href)$/i.test(a.name)&&/^(javascript|vbscript|file):/i.test(a.value.trim())))
          .map(a=>n.localName+'@'+a.name));
        return {
          title:document.title,paragraph:r.textContent.includes(paragraph),svgCount:svg.length,
          newGraph:svg.at(-1)?.textContent.includes(newNode),oldAbsent:!r.textContent.includes(oldNode),
          image:img.src,bitmapSize:[img.naturalWidth,img.naturalHeight],
          tables:r.querySelectorAll('table').length,math:r.querySelectorAll('.katex').length,
          anchors,active,activeElements:document.querySelectorAll('script,iframe,object,embed,link[rel=stylesheet]').length,
          bridge:typeof window.markdownNative,viewport:innerWidth,scrollWidth:document.documentElement.scrollWidth,
          embeddedFonts:[...document.querySelectorAll('style')].some(st=>/@font-face/i.test(st.textContent)&&/url\(["']?data:font/i.test(st.textContent)),
          stylesheets:document.querySelectorAll('style').length
        };
      },{paragraph,newNode,oldNode});
      assert.equal(findings.title,path.basename(originalName,path.extname(originalName)));
      assert.equal(findings.paragraph,true);assert.equal(findings.svgCount,3);
      assert.equal(findings.newGraph,true);assert.equal(findings.oldAbsent,true);
      assert.equal(findings.image,'data:image/png;base64,'+fs.readFileSync(path.join(oldDocDir,'assets','测试图.png')).toString('base64'));
      assert.deepEqual(findings.bitmapSize,[96,64]);assert.ok(findings.tables>=1);assert.ok(findings.math>=1);
      assert.ok(findings.anchors.length>=1&&findings.anchors.every(a=>a.resolves),'offline anchors resolve');
      assert.deepEqual(findings.active,[]);assert.equal(findings.activeElements,0);
      assert.equal(findings.bridge,'undefined','new profile has no app IPC stub');
      assert.ok(findings.scrollWidth<=findings.viewport+2,'relocated page fits width');
      assert.equal(findings.embeddedFonts,true,'offline fonts included');
      const actualAnchor=p.getByRole('link',{name:'本页锚点',exact:true});
      await actualAnchor.click();
      await p.waitForFunction(()=>decodeURIComponent(location.hash.slice(1))==='md-3-重复标题');
      await screenshot(p,'relocated-offline.png');
      await p.locator('main.reading-content .diagram[data-diagram] svg').last().scrollIntoViewIfNeeded();
      await screenshot(p,'relocated-final-graph.png');
      assert.deepEqual(allRemote,[]);
      assert.deepEqual(allErrors,[]);
      const unexpected=urls.filter(u=>!isFileRequestFor(u,movedFile)&&!/^(?:data|blob):/i.test(u));
      assert.deepEqual(unexpected,[],'single HTML must not request other disk files or remote resources');
      delete findings.image;
      return {...findings,requestedFiles:urls.filter(u=>u.startsWith('file:')).length,remoteRequests:allRemote.length,consoleErrors:allConsole.length,htmlBytes:bytes};
    });
  }catch(error){
    console.error('FAIL',String(error?.message||error).slice(0,1200));
    try{const p=writer?.pages()[0]||reader?.pages()[0];if(p)await screenshot(p,'failure.png');}catch{}
    process.exitCode=1;
  }finally{
    await browser?.close().catch(()=>{});
    fs.writeFileSync(path.join(output,'portability-report.json'),JSON.stringify({results,allRemote,allErrors,allConsole,movedFile},null,2),'utf8');
    console.log('Portability QA',results.filter(x=>x.status==='pass').length+' pass / '+results.filter(x=>x.status==='fail').length+' fail',output);
  }
})();
