'use strict';
// Deterministic renderer regressions; only synthetic fixtures, no native IPC.
// QA_CHROMIUM_EXE must point at a locally available Chromium/Chrome engine.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {pathToFileURL}=require('node:url');
const esbuild=require('esbuild');
const {chromium}=require('playwright-core');
const root=path.resolve(__dirname,'..');
const executablePath=process.env.QA_CHROMIUM_EXE||[
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome','/usr/bin/chromium'
].find(p=>fs.existsSync(p));
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'mds-incremental-qa-'));
let browser;
const results=[];
async function step(name,fn){
  const result=await fn();results.push({name,detail:result});
  console.log('PASS '+name+' '+JSON.stringify(result));
}
(async()=>{
  assert.ok(executablePath,'Set QA_CHROMIUM_EXE to an installed Chromium engine');
  await esbuild.build({
    stdin:{contents:`import {renderMarkdown,renderReadonlyBlock,disposeRenderedContent,rendererMetrics,parseMarkdownOutline} from './src/renderer/preview.js';
window.qaRenderer={renderMarkdown,renderReadonlyBlock,disposeRenderedContent,rendererMetrics,parseMarkdownOutline};`,resolveDir:root,sourcefile:'renderer-incremental-test.js'},
    bundle:true,outfile:path.join(tmp,'entry.js'),platform:'browser',target:'chrome130',
    loader:{'.woff2':'dataurl','.woff':'dataurl','.ttf':'dataurl'},logLevel:'warning'
  });
  fs.writeFileSync(path.join(tmp,'index.html'),'<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="entry.css"><main id="r"></main><script src="entry.js"></script>');
  browser=await chromium.launch({executablePath,headless:true,args:['--disable-gpu','--no-sandbox']});
  const page=await browser.newPage({offline:true,viewport:{width:1366,height:850}});
  const remote=[],uncaught=[];
  page.on('request',r=>{if(/^https?:/i.test(r.url()))remote.push(r.url());});
  page.on('pageerror',e=>uncaught.push(e.message));
  await page.goto(pathToFileURL(path.join(tmp,'index.html')).href);
  await step('long mixed document: exact one-block edit and responsive scrolling',async()=>{
    const result=await page.evaluate(async()=>{
      const {renderMarkdown,disposeRenderedContent}=qaRenderer;
      const el=document.querySelector('#r'),chunks=[];
      for(let i=0;i<800;i++)chunks.push([
        '## QA section '+i,'',
        '这是合成技术说明。 Markdown **strong** and $x^2+1$ with [ref][source].','',
        '| 项目 | 说明 | 序号 |','| --- | --- | ---: |','| QA | 完全合成 | '+i+' |','',
        '~~~javascript','const rec = {title: "text", idx: '+i+'};','console.log(rec);','~~~',''
      ].join('\n'));
      let source='# QA 长文性能\n\n'+chunks.join('\n')+'\n\n~~~mermaid\nflowchart TD\nA-->B\n~~~\n\nTAIL-VALID\n\n[source]: https://example.invalid/reference\n';
      const run=async(text)=>{
        const start=performance.now(), result=await renderMarkdown(text,el,{assetScope:'long'});
        return {ms:Math.round(performance.now()-start),outline:result.outline.length,errors:result.errors.length,stats:result.stats};
      };
      const first=await run(source),edits=[];
      const heading=el.querySelector('#md-qa-section-700'),graph=el.querySelector('.diagram>svg');
      for(let i=0;i<5;i++){source=source.replace('这是合成技术说明。','最新修改 '+i);edits.push(await run(source));}
      const unchanged=heading===el.querySelector('#md-qa-section-700')&&graph===el.querySelector('.diagram>svg');
      const frames=[], scroller=document.scrollingElement;
      for(let i=1;i<=16;i++){
        const start=performance.now();
        scroller.scrollTop=(scroller.scrollHeight-innerHeight)*i/16;
        await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
        frames.push(Math.round(performance.now()-start));
      }
      const scrollEnd=scroller.scrollTop,scrollHeight=scroller.scrollHeight-innerHeight;
      const actualLatest=el.textContent.includes('最新修改 4');
      disposeRenderedContent(el);
      return {characters:source.length,first,edits,unchanged,actualLatest,scrollHeight,scrollEnd,scrollFrameMedianMs:frames.sort((x,y)=>x-y)[Math.floor(frames.length/2)],scrollFrameMaxMs:frames.at(-1)};
    });
    assert.equal(result.first.errors,0);assert.equal(result.first.outline,801);
    assert.ok(result.unchanged&&result.actualLatest);
    assert.ok(result.edits.every(x=>x.errors===0 && x.stats.renderedBlocks===1 &&
      x.stats.reusedBlocks===x.stats.parsedBlocks-1 && x.stats.diagramsHydrated===0));
    assert.ok(Math.abs(result.scrollEnd-result.scrollHeight)<3,'long document failed to scroll to bottom');
    // Times vary by CPU; structural reuse and complete scroll are hard gates.
    return result;
  });
  await step('incremental Markdown equals clean render including refs, footnotes, lists and shifted source lines',async()=>{
    const result=await page.evaluate(async()=>{
      const {renderMarkdown,disposeRenderedContent,parseMarkdownOutline}=qaRenderer;
      const a=document.querySelector('#r'),b=document.createElement('main');document.body.append(b);
      const source=['# 重复','','[内部](#重复-2) [引用][id]。','','- [x] 任务','- 列表','  - 子项','','> 引用 **粗体**','','| A | B |','|---|---|','| [引用][id] | $x^2$ |','','脚注 [^note]。','','~~~js','const x=1;','~~~','','## 重复','','[id]: https://example.invalid/old','','[^note]: 脚注说明'].join('\n');
      const changed=source.replace('# 重复','# 重复\n\n新的前文').replace('/old','/new').replace('脚注说明','新的脚注说明').replace('const x=1;','const x=2;');
      await renderMarkdown(source,a,{assetScope:'same'});
      const inc=await renderMarkdown(changed,a,{assetScope:'same'});
      const fresh=await renderMarkdown(changed,b,{assetScope:'same'});
      const parsed=parseMarkdownOutline(changed);
      const result={equal:a.innerHTML===b.innerHTML&&JSON.stringify(inc.outline)===JSON.stringify(fresh.outline),outlineOnlyEqual:JSON.stringify(parsed)===JSON.stringify(fresh.outline),errors:inc.errors.length,stats:inc.stats,footnotes:a.querySelectorAll('.footnotes').length};
      disposeRenderedContent(a);disposeRenderedContent(b);b.remove();return result;
    });
    assert.ok(result.equal&&result.outlineOnlyEqual);assert.equal(result.errors,0);assert.equal(result.footnotes,1);
    return result;
  });
  await step('local asset scope, read-only disposal, stale async and bounded resource retention',async()=>{
    const video='data:video/webm;base64,'+fs.readFileSync(path.join(root,'fixtures/media/静音合成片.webm')).toString('base64');
    const img='data:image/png;base64,'+fs.readFileSync(path.join(root,'fixtures/assets/测试图.png')).toString('base64');
    const result=await page.evaluate(async({video,img})=>{
      const {renderMarkdown,renderReadonlyBlock,disposeRenderedContent,rendererMetrics}=qaRenderer;
      const a=document.querySelector('#r'), attach='data:application/octet-stream;base64,QUJDRA==';
      const src='![图像](doc.assets/a.png)\n\n![静音视频](video:doc.assets/a.webm)\n\n[附件](attachment:doc.assets/a.txt)';
      let reads=0;
      const opts=scope=>({assetScope:scope,resolveAsset:async()=>{reads++;return img;},resolveMedia:async(_,kind)=>{reads++;return kind==='video'?video:attach;}});
      await renderMarkdown(src,a,opts('doc-a'));
      const origVideo=a.querySelector('video'),origImg=a.querySelector('img'),origAttachment=a.querySelector('a.mds-attachment');
      const videoCorrect=origVideo?.controls&&origVideo.paused&&!origVideo.autoplay&&origVideo.readyState>=1;
      await renderMarkdown(src+'\n\n新版本',a,opts('doc-a'));
      const reused=origVideo===a.querySelector('video')&&origImg===a.querySelector('img')&&reads===3;
      await renderMarkdown(src,a,opts('doc-b'));
      const swapped=origVideo!==a.querySelector('video')&&reads===6;
      const released= !origVideo.hasAttribute('src')&&!origImg.hasAttribute('src')&&!origAttachment.hasAttribute('href')&&origVideo.paused;
      const widget=document.createElement('div');document.body.append(widget);
      let pending;
      const p=renderReadonlyBlock('![迟到的图](doc.assets/slow.png)',widget,{kind:'image-block',assetScope:'doc-a',resolveAsset:()=>new Promise(r=>{pending=r;})});
      // The resolver starts asynchronously. Disposing before it returns must
      // prevent any late image from entering this or a replacement widget.
      await new Promise(r=>setTimeout(r,20));disposeRenderedContent(widget);pending?.(img);const stale=(await p).stale;
      await renderReadonlyBlock('新挂载内容\n---',widget,{kind:'setext-heading',assetScope:'doc-b'});
      const newWidget=!widget.querySelector('img')&&widget.textContent.includes('新挂载内容');
      disposeRenderedContent(widget);widget.remove();disposeRenderedContent(a);
      return {videoCorrect,reused,swapped,released,stale,newWidget,metrics:rendererMetrics(a)};
    },{video,img});
    assert.ok(result.videoCorrect&&result.reused&&result.swapped&&result.released&&result.stale&&result.newWidget,JSON.stringify(result));
    assert.equal(result.metrics.assetBytes,0);assert.equal(result.metrics.blocks,0);return result;
  });
  await step('ICO imported/native image MIME renders in the shared reader',async()=>{
    const files=require('../src/main/file-utils.cjs');
    const png=fs.readFileSync(path.join(root,'fixtures/assets/测试图.png'));
    // Synthetic 1-image ICO with an embedded PNG. Native checks the ICO
    // container bounds and PNG contents, browser decodes the actual pixels.
    const header=Buffer.alloc(22);header.writeUInt16LE(1,2);header.writeUInt16LE(1,4);
    header[6]=png.readUInt32BE(16)%256;header[7]=png.readUInt32BE(20)%256;
    header.writeUInt16LE(1,10);header.writeUInt16LE(32,12);
    header.writeUInt32LE(png.length,14);header.writeUInt32LE(22,18);
    const docDir=path.join(tmp,'ico-test');fs.mkdirSync(docDir);
    fs.writeFileSync(path.join(docDir,'icon.ico'),Buffer.concat([header,png]));
    fs.writeFileSync(path.join(docDir,'doc.md'),'# Synthetic ICO');
    const record=await files.readDocument(path.join(docDir,'doc.md'));
    const data=await files.readLocalAsset(record,'icon.ico');
    assert.match(data,/^data:image\/x-icon;base64,/);
    const result=await page.evaluate(async(data)=>{
      const {renderMarkdown,disposeRenderedContent}=qaRenderer,a=document.querySelector('#r');
      const out=await renderMarkdown('![合成 ICO](icon.ico)',a,{assetScope:'ico',resolveAsset:async()=>data});
      const img=a.querySelector('img'),result={width:img?.naturalWidth,errors:out.errors.length};
      disposeRenderedContent(a);return result;
    },data);
    assert.ok(result.width>0);assert.equal(result.errors,0);return result;
  });
  await step('canonical image URLs preserve encoded #, percent and space through native file-utils',async()=>{
    const files=require('../src/main/file-utils.cjs');
    const docDir=path.join(tmp,'path-test'),assetDir=path.join(docDir,'media');
    fs.mkdirSync(assetDir,{recursive:true});
    const filename='图# 100% 一.png',canonical='media/'+encodeURIComponent(filename);
    fs.copyFileSync(path.join(root,'fixtures/assets/测试图.png'),path.join(assetDir,filename));
    const documentPath=path.join(docDir,'doc.md');
    fs.writeFileSync(documentPath,'# Synthetic path test');
    const record=await files.readDocument(documentPath),requests=[];
    await page.exposeFunction('__resolveCanonicalImage',async(relativePath)=>{
      requests.push(relativePath);return files.readLocalAsset(record,relativePath);
    });
    const result=await page.evaluate(async(canonical)=>{
      const {renderMarkdown,disposeRenderedContent}=qaRenderer,a=document.querySelector('#r');
      const source=[
        '![编码文件名]('+canonical+')',
        '![带 URL 查询片段]('+canonical+'?cache=1#section)',
        '![父目录](media/../outside.png)',
        '![双重编码](media/%252e%252e/outside.png)',
        '![Windows尾空格](media/..%20/outside.png)',
      ].join('\n\n');
      const out=await renderMarkdown(source,a,{assetScope:'path',resolveAsset:window.__resolveCanonicalImage});
      const result={images:a.querySelectorAll('img.inline-image').length,
        failed:a.querySelectorAll('.missing-image').length,
        decoded:[...a.querySelectorAll('img')].every(x=>x.naturalWidth>0),
        errors:out.errors.length};
      disposeRenderedContent(a);return result;
    },canonical);
    assert.equal(result.images,2);assert.equal(result.failed,3);assert.equal(result.errors,3);assert.ok(result.decoded);
    assert.ok(requests.length>0&&requests.every(x=>x===canonical),JSON.stringify(requests));
    return result;
  });
  await step('unsafe paths/MIME blocked and valid sibling graph survives',async()=>{
    const result=await page.evaluate(async()=>{
      const {renderMarkdown,disposeRenderedContent}=qaRenderer,a=document.querySelector('#r');
      let calls=[];
      const source=['[远程](attachment:https://example.invalid/a.txt)','[遍历](attachment:../secret)','[双解码](attachment:%252e%252e/a)','[Windows尾空格](attachment:..%20/a)','![远程视频](video:https://example.invalid/a.webm)','![恶意数据](video:doc.assets/a.webm)','<script>window.__bad=true</script>','~~~mermaid\n%%{init: {"securityLevel":"loose"}}%%\nflowchart TD\nA-->B\n~~~','~~~mermaid\nflowchart TD\nA-->B\n~~~','尾部内容'].join('\n\n');
      const out=await renderMarkdown(source,a,{assetScope:'hostile',resolveMedia:async(p,k)=>{calls.push([p,k]);return 'data:text/html;base64,PHNjcmlwdD4=';}});
      const answer={calls,errors:out.errors.length,script:a.querySelectorAll('script,video,iframe,object,embed').length,svg:a.querySelectorAll('.diagram>svg').length,tail:a.textContent.includes('尾部内容'),executed:!!window.__bad};
      disposeRenderedContent(a);return answer;
    });
    assert.deepEqual(result.calls,[['doc.assets/a.webm','video']]);assert.ok(result.errors>=6);
    assert.equal(result.script,0);assert.equal(result.svg,1);assert.ok(result.tail&&!result.executed);return result;
  });
  await step('diagram LRU entry/byte cap, widget IDs and cumulative media cap',async()=>{
    const result=await page.evaluate(async()=>{
      const {renderMarkdown,renderReadonlyBlock,disposeRenderedContent,rendererMetrics}=qaRenderer;
      const a=document.querySelector('#r'),w1=document.createElement('div'),w2=document.createElement('div');document.body.append(w1,w2);
      const graph='~~~mermaid\nflowchart TD\nA-->B\n~~~';
      await Promise.all([renderReadonlyBlock(graph,w1,{kind:'mermaid'}),renderReadonlyBlock(graph,w2,{kind:'mermaid'})]);
      const id1=w1.querySelector('svg')?.id,id2=w2.querySelector('svg')?.id;
      disposeRenderedContent(w1);const otherAlive=!!w2.querySelector('svg');
      disposeRenderedContent(w2);w1.remove();w2.remove();
      const many=Array.from({length:36},(_,i)=>'~~~mermaid\nflowchart TD\nA[cache-'+i+']-->B\n~~~').join('\n\n');
      const rendered=await renderMarkdown(many,a,{assetScope:'cache'}),graphCount=a.querySelectorAll('.diagram>svg').length,metrics=rendererMetrics(a);
      disposeRenderedContent(a);
      const data='data:application/octet-stream;base64,'+'A'.repeat(32*1024*1024);
      let inFlight=0,maxInFlight=0;
      const opts={assetScope:'budget',resolveMedia:async()=>{inFlight++;maxInFlight=Math.max(maxInFlight,inFlight);await new Promise(r=>setTimeout(r,25));inFlight--;return data;}};
      const source='[A](attachment:a.txt)\n\n[B](attachment:b.txt)\n\n[C](attachment:c.txt)';
      const budget=await renderMarkdown(source,a,opts);
      const retained=[...a.querySelectorAll('.mds-attachment')].filter(x=>x.dataset.assetStatus==='ready');
      const bytes=rendererMetrics(a).assetBytes;
      await renderMarkdown(source+'\n\n[D](attachment:d.txt)',a,opts);
      const laterReady=a.querySelectorAll('.mds-attachment[data-asset-status=ready]').length;
      disposeRenderedContent(a);
      return {graphCount,graphErrors:rendered.errors.length,metrics,uniqueWidgetIds:!!id1&&!!id2&&id1!==id2,otherAlive,firstReady:retained.length,laterReady,maxInFlight,budgetErrors:budget.errors.length,bytes,disposed:retained.every(x=>!x.hasAttribute('href')),after:rendererMetrics(a)};
    });
    assert.equal(result.graphCount,36);assert.equal(result.graphErrors,0);
    assert.ok(result.metrics.graphEntries<=32&&result.metrics.graphBytes<=10_000_000);
    assert.ok(result.uniqueWidgetIds&&result.otherAlive);
    assert.equal(result.firstReady,2);assert.equal(result.laterReady,2);assert.equal(result.budgetErrors,1);
    assert.ok(result.maxInFlight<=3&&result.bytes<=64*1024*1024&&result.disposed);
    assert.equal(result.after.assetBytes,0);assert.equal(result.after.blocks,0);
    return result;
  });
  await step('global semaphore/96MiB capacity across widgets and rapid superseded revisions',async()=>{
    const png='data:image/png;base64,'+fs.readFileSync(path.join(root,'fixtures/assets/测试图.png')).toString('base64');
    const result=await page.evaluate(async(png)=>{
      const {renderMarkdown,renderReadonlyBlock,disposeRenderedContent,rendererMetrics}=qaRenderer;
      const mounts=Array.from({length:6},()=>document.createElement('div'));mounts.forEach(x=>document.body.append(x));
      const data='data:application/octet-stream;base64,'+'A'.repeat(32*1024*1024);
      let active=0,maxActive=0,reads=0;
      const tracker=async(value,delay)=>{
        active++;reads++;maxActive=Math.max(maxActive,active);
        await new Promise(r=>setTimeout(r,delay));active--;return value;
      };
      await Promise.all(mounts.map((node,i)=>renderReadonlyBlock('[附件](attachment:x'+i+'.txt)',node,{kind:'attachment',assetScope:'global-'+i,resolveMedia:()=>tracker(data,40)})));
      const ready=mounts.filter(x=>x.querySelector('.mds-attachment[data-asset-status=ready]'));
      const cap=rendererMetrics(mounts[0]);
      disposeRenderedContent(ready[0]);disposeRenderedContent(ready[1]);
      const remaining=rendererMetrics(mounts[0]);
      const replacement=document.createElement('div');document.body.append(replacement);
      await renderReadonlyBlock('[新附件](attachment:new.txt)',replacement,{assetScope:'new',resolveMedia:()=>tracker(data,10)});
      const accepted=!!replacement.querySelector('.mds-attachment[data-asset-status=ready]');
      for(const el of [...mounts,replacement]){disposeRenderedContent(el);el.remove();}
      const cleared=rendererMetrics(replacement);

      // Across many pending revisions and containers, stale waiters should
      // never invoke IPC, and only the latest version may populate DOM.
      const hosts=Array.from({length:4},()=>document.createElement('div'));hosts.forEach(x=>document.body.append(x));
      const tasks=[];reads=0;
      for(let rev=0;rev<8;rev++){
        for(let n=0;n<hosts.length;n++){
          tasks.push(renderMarkdown('![rev-'+rev+'](a'+rev+'.png)',hosts[n],{assetScope:'r-'+rev,resolveAsset:()=>tracker(png,70)}));
        }
        await new Promise(r=>setTimeout(r,5));
      }
      const outcomes=await Promise.all(tasks),latest=hosts.every(h=>h.querySelector('img')?.alt==='rev-7');
      const stale=outcomes.filter(x=>x.stale).length,settled=rendererMetrics(hosts[0]);
      for(const h of hosts){disposeRenderedContent(h);h.remove();}
      return {ready:ready.length,cap,remaining,accepted,cleared,latest,stale,rapidReads:reads,maxActive,settled,final:rendererMetrics(hosts[0])};
    },png);
    assert.equal(result.ready,4);
    assert.equal(result.cap.globalAssetBytes,96*1024*1024);
    assert.equal(result.remaining.globalAssetBytes,48*1024*1024);assert.ok(result.accepted);
    assert.equal(result.cleared.globalAssetBytes,0);
    assert.ok(result.latest&&result.stale===28);
    assert.ok(result.rapidReads<32&&result.maxActive<=3);
    assert.equal(result.settled.activeAssetJobs,0);assert.equal(result.settled.waitingAssetJobs,0);
    assert.equal(result.final.globalAssetBytes,0);return result;
  });
  assert.deepEqual(remote,[]);assert.deepEqual(uncaught,[]);
  console.log('Renderer incrementality/release QA '+results.length+' pass; zero remote requests or uncaught errors.');
})().catch(error=>{console.error(error);process.exitCode=1;}).finally(async()=>{
  if(browser)await browser.close().catch(()=>{});
  fs.rmSync(tmp,{recursive:true,force:true});
});
