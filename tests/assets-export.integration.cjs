'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const fss=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {chromium}=require('playwright-core');
const esbuild=require('esbuild');
const root=path.join(__dirname,'..');

async function main() {
  const executablePath=process.env.QA_CHROMIUM_EXE||process.env.MDS_CHROMIUM_EXECUTABLE||'/usr/bin/chromium';
  if(!fss.existsSync(executablePath))throw new Error('Set QA_CHROMIUM_EXE to a local Chromium/Chrome path');
  const built=await esbuild.build({stdin:{
    contents:"import {renderMarkdown} from './src/renderer/preview.js';import {buildExportHtml,exportDocument} from './shared/renderer/export.js';window.__mdsTest={renderMarkdown,buildExportHtml,exportDocument};",
    resolveDir:root,sourcefile:'assets-export-test.js'},bundle:true,platform:'browser',format:'iife',write:false,outdir:'dist-test-unused',
    loader:{'.woff2':'dataurl','.woff':'dataurl','.ttf':'dataurl','.png':'dataurl','.svg':'dataurl'},logLevel:'silent'});
  const js=built.outputFiles.find(f=>f.path.endsWith('.js')).text;
  const css=built.outputFiles.find(f=>f.path.endsWith('.css')).text;
  const data=async (file,mime)=>'data:'+mime+';base64,'+(await fs.readFile(path.join(root,'fixtures',file))).toString('base64');
  const image=await data('assets/测试图.png','image/png');
  const video=await data('media/静音合成片.webm','video/webm');
  const attachmentBytes=await fs.readFile(path.join(root,'fixtures/media/合成附件 #1.txt'));
  const attachment='data:application/octet-stream;base64,'+attachmentBytes.toString('base64');
  const md=[
    '# 资源测试','普通文本 **粗体** 与公式 $E=mc^2$。',
    '| 指标 | 数值 |','| - | - |','| 成功 | 1 |','','~~~mermaid','flowchart LR',' A[入口] --> B[业务]','~~~','',
    '![图片](synthetic.assets/image.png)','','![短片](video:synthetic.assets/video.webm)','','[下载说明](attachment:synthetic.assets/note.txt)'
  ].join('\n');
  const browser=await chromium.launch({executablePath,headless:true,args:['--no-sandbox','--disable-dev-shm-usage']});
  const tmp=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'mds-export-media-')));
  const context=await browser.newContext({viewport:{width:760,height:800},acceptDownloads:true});
  const page=await context.newPage();
  let requests=0;
  await context.route(/^https?:\/\//,route=>{requests++;return route.abort()});
  try {
    await page.setContent('<!doctype html><html lang="zh-CN"><body><main class="reading-content" id="preview"></main></body></html>');
    await page.addStyleTag({content:css});
    await page.addScriptTag({content:js});
    const rendered=await page.evaluate(async ({md,image,video,attachment,css})=>{
      const c=document.querySelector('#preview');
      const r=await window.__mdsTest.renderMarkdown(md,c,{resolveAsset:async()=>image,
        resolveMedia:async(p,kind)=>({dataUrl:kind==='video'?video:attachment})});
      // Real renderer output, not handcrafted media markup.
      const result={errors:r.errors,svg:c.querySelectorAll('.diagram>svg').length,
        katex:c.querySelectorAll('.katex').length,table:c.querySelectorAll('table').length,
        img:c.querySelector('img.inline-image')?.naturalWidth,
        video:c.querySelector('video')?.readyState,
        download:c.querySelector('.mds-attachment')?.getAttribute('download')};
      const html=window.__mdsTest.buildExportHtml({container:c,title:'资源测试',cssText:css,format:'html'});
      const pdfDom=window.__mdsTest.buildExportHtml({container:c,title:'资源测试',cssText:css,format:'pdf'});
      return {result,html,pdfDom};
    },{md,image,video,attachment,css});
    assert.deepEqual(rendered.result.errors,[]);
    assert.equal(rendered.result.svg,1);assert.ok(rendered.result.katex);assert.equal(rendered.result.table,1);
    assert.ok(rendered.result.img);assert.ok(rendered.result.video>=1);assert.equal(rendered.result.download,'note.txt');
    const htmlFile=path.join(tmp,'standalone.html');
    await fs.writeFile(htmlFile,rendered.html);
    // A fresh offline context opens only the exported file; no source assets or
    // app bundle are available here, and no script is required.
    await page.goto(require('node:url').pathToFileURL(htmlFile).href);
    await page.locator('video').waitFor();
    await page.waitForFunction(()=>document.querySelector('video')?.readyState>=1);
    const offline=await page.evaluate(()=>({
      svg:document.querySelectorAll('.diagram>svg').length,katex:document.querySelectorAll('.katex').length,
      imageWidth:document.querySelector('img')?.naturalWidth,videoReady:document.querySelector('video').readyState,
      paused:document.querySelector('video').paused,autoplay:document.querySelector('video').autoplay,
      duration:document.querySelector('video').duration,
      hasControls:document.querySelector('video').controls,scriptCount:document.querySelectorAll('script').length,
      attachmentHref:document.querySelector('a.mds-attachment').href,
      markerCount:document.querySelectorAll('svg marker').length,
    }));
    assert.ok(offline.svg&&offline.katex&&offline.imageWidth&&offline.markerCount);
    assert.ok(offline.paused&&!offline.autoplay&&offline.hasControls&&offline.duration>0&&offline.scriptCount===0);
    assert.equal(offline.attachmentHref,attachment);
    // Real user-like click must produce a download from the single HTML.
    const download=page.waitForEvent('download');
    await page.locator('a.mds-attachment').click();
    const dl=await download;assert.equal(dl.suggestedFilename(),'note.txt');
    const downloaded=await fs.readFile(await dl.path());assert.deepEqual(downloaded,attachmentBytes);
    const pdfPage=await context.newPage();
    await pdfPage.setContent(rendered.pdfDom);
    assert.equal(await pdfPage.locator('video').count(),0);
    assert.equal(await pdfPage.locator('a[download]').count(),0);
    assert.equal(await pdfPage.locator('.mds-export-media-placeholder').count(),2);
    assert.ok((await pdfPage.locator('body').innerText()).includes('PDF 不包含可播放/可下载资源'));
    const pdf=await pdfPage.pdf({printBackground:true,preferCSSPageSize:true});
    assert.ok(pdf.subarray(0,4).toString()==='%PDF');
    await pdfPage.close();
    // Failure before any native write/save picker if a referenced media item
    // is missing or the single HTML would exceed the documented limit.
    const failPage=await context.newPage();
    await failPage.setContent('<main id="preview" class="reading-content"></main>');
    await failPage.addScriptTag({content:js});
    const failure=await failPage.evaluate(async()=>{
      const c=document.querySelector('#preview');
      const render=window.__mdsTest;
      let nativeCalls=0;
      const native={exportHtml:async()=>{nativeCalls++;return 'bad'}};
      const result=[];
      async function attempt(){
        try {await render.exportDocument({container:c,title:'fail',format:'html',native,cssText:'body{}'});return 'succeeded';}
        catch(e){return e.message;}
      }
      c.innerHTML='<span class="mds-video" data-asset-status="unavailable" data-asset-path="x.assets/no.webm">视频不存在</span>';
      result.push(await attempt());
      c.innerHTML='<span class="missing-image" data-image-status="unavailable" data-asset-path="missing.png">图片不存在</span>';
      result.push(await attempt());
      c.replaceChildren();
      const href='data:application/octet-stream;base64,'+'A'.repeat(34*1024*1024);
      for(let i=0;i<2;i++){
        const a=document.createElement('a');a.className='mds-attachment';a.dataset.assetPath='big'+i;a.dataset.assetStatus='ready';a.href=href;a.download='big.txt';a.textContent='big';c.append(a);
      }
      result.push(await attempt());
      return {result,nativeCalls};
    });
    await failPage.close();
    assert.equal(failure.nativeCalls,0);assert.match(failure.result[0],/无法生成完整离线 HTML/);
    assert.match(failure.result[1],/无法生成完整离线 HTML/);assert.match(failure.result[2],/64 MiB/);
    assert.equal(requests,0);
    console.log(JSON.stringify({status:'PASS',rendered:rendered.result,offline:{...offline,attachmentHref:'verified exact data URL'},htmlBytes:Buffer.byteLength(rendered.html),pdfBytes:pdf.length,downloadBytes:downloaded.length,failures:failure,networkRequests:requests}));
  } finally {await context.close();await browser.close();await fs.rm(tmp,{recursive:true,force:true});}
}
main().catch(e=>{console.error(e);process.exitCode=1});
