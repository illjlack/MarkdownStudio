'use strict';
const {clickControl}=require('./ui-controls.cjs');
// Actual app UI + production file/asset layer in Chromium, intercepted native dialogs.
// Silent synthetic media only. Does NOT claim Electron IPC, OS clipboard or codec parity.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const fsp=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const {pathToFileURL,fileURLToPath}=require('node:url');
const {chromium}=require('playwright-core');
const {createSandbox,markdownBytes,root,fixtureDir}=require('./fixture-helpers.cjs');
const files=require('../src/main/file-utils.cjs');
const assets=require('../src/main/assets.cjs');
const s=createSandbox();
const sourceDir=s.docDir;
const destDir=path.join(s.dir,'另存后的目录');fs.mkdirSync(destDir);
const destDoc=path.join(destDir,'另存 中文.md');
const syntheticImage=s.image;
const syntheticVideo=path.join(fixtureDir,'media','静音合成片.webm');
const syntheticAttachment=path.join(fixtureDir,'media','合成附件 #1.txt');
const attachmentBytes=fs.readFileSync(syntheticAttachment);
const imageBytes=fs.readFileSync(syntheticImage);
const videoBytes=fs.readFileSync(syntheticVideo);
const original=markdownBytes('# 中文媒体测试\n\n[本地锚点](#视频和附件)\n\n## 视频和附件\n\n',{bom:true,eol:'\r\n'});
fs.writeFileSync(s.file,original);
const bad=path.join(sourceDir,'恶意媒体.md');
fs.writeFileSync(bad,'# 安全媒体测试\n\n![远程视频](video:https://example.invalid/never.webm)\n\n[逃逸附件](attachment:../unauthorized.md)\n\n[非授权脚本](attachment:javascript:alert(1))\n\n<video src="https://example.invalid/raw.mp4" autoplay onerror="window.__bad=true"></video>\n\n安全尾部-2026\n');
const chrome=process.env.QA_CHROMIUM_EXE||['/usr/bin/chromium','/usr/bin/google-chrome','C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'].find(p=>fs.existsSync(p));
const results=[], remote=[], errors=[];
let browser,context,page,activeRecord,activeState,chosen=s.file;
const importResults=[], exportCalls=[], saveAssetCalls=[], saveAsCalls=[];
let exported, pdfHtml, outputHtml, originalMoved,destMoved, latestDraft;
async function step(name,fn){
  const t=Date.now();
  try{const detail=await fn();results.push({name,status:'pass',elapsedMs:Date.now()-t,detail});console.log('PASS',name,JSON.stringify(detail||{}));}
  catch(e){results.push({name,status:'fail',error:String(e.message||e).slice(0,1400)});throw e;}
}
const auth=doc=>{assert.ok(activeRecord&&files.fileKey(doc)===files.fileKey(activeRecord.path),'test bridge owns only explicit active file');return activeRecord;};
function trace(p,label){
  const requests=[];
  p.on('request',r=>{requests.push(r.url());if(/^https?:/i.test(r.url()))remote.push({label,url:r.url()});});
  p.on('pageerror',e=>errors.push({label,error:e.message}));
  return requests;
}
async function snapshot(p,name){await p.screenshot({path:path.join(s.outputDir,name),timeout:15000});}
async function output(marker){await page.waitForFunction(m=>document.querySelector('.reading-content')?.textContent.includes(m),marker,{timeout:15000});}
async function selectEnd(blank=true){
  const cm=page.locator('.cm-content[contenteditable=true]').first();await cm.click();
  await page.keyboard.press('Control+End');
  if(blank){await page.keyboard.press('Enter');await page.keyboard.press('Enter');}
}
async function waitImported(n){
  await page.waitForFunction(()=>document.querySelector('#status')?.textContent.includes('已插入'),{},{timeout:15000});
  const deadline=Date.now()+15000;
  while(importResults.length<n&&Date.now()<deadline)await new Promise(r=>setTimeout(r,80));
  assert.equal(importResults.length,n);
  await page.waitForFunction(()=>!document.querySelector('.reading-content [data-asset-status=pending]')&&!!document.querySelector('.reading-content img'),{},{timeout:20000});
}
function decodeData(v){return Buffer.from(v.slice(v.indexOf(',')+1),'base64');}
function requestIsFile(url,p){try{return url.startsWith('file:')&&path.resolve(fileURLToPath(url))===path.resolve(p);}catch{return false;}}
function recordForSaved(){assert.ok(activeRecord);return files.toFileInfo(activeRecord);}

(async()=>{
  try{
    console.log('Media portability QA (actual app + real asset/file layer; IPC bridge mocked):',s.outputDir);
    await step('open explicit Chinese Markdown file and import image/video/attachment via genuine UI actions',async()=>{
      assert.ok(chrome&&fs.existsSync(chrome),'set QA_CHROMIUM_EXE');
      browser=await chromium.launch({executablePath:chrome,headless:true,args:['--disable-gpu']});
      context=await browser.newContext({offline:true,viewport:{width:1366,height:850},acceptDownloads:true});
      await context.exposeFunction('__mediaNative',async (method,args)=>{
        switch(method){
          case 'openFile':activeRecord=await files.readDocument(chosen);return recordForSaved();
          case 'readAsset':return files.readLocalAsset(auth(args.docPath),args.relativePath);
          case 'resolveAsset':return assets.resolveAsset(auth(args.documentPath),args.assetPath,args.kind);
          case 'saveAsset':{
            const item=await assets.readAssetForDownload(auth(args.documentPath),args.assetPath,args.kind);
            const target=path.join(s.outputDir,'native-attachment'+path.extname(item.name));
            await files.atomicWrite(target,item.bytes,{exists:false});
            saveAssetCalls.push({target,kind:args.kind,size:item.size});return target;
          }
          case 'importAssets':{
            const source={image:syntheticImage,video:syntheticVideo,attachment:syntheticAttachment}[args.kind];
            assert.ok(source);
            const item=await assets.importAsset(auth(args.documentPath),source,args.kind);
            importResults.push(item);return [item];
          }
          case 'importAssetBytes':{
            // Playwright may transfer a Uint8Array or a plain numeric object.
            const value=args.bytes;
            const bytes=value instanceof Uint8Array?Buffer.from(value):Buffer.from(Array.isArray(value)?value:Object.values(value));
            const item=await assets.importAssetBytes(auth(args.documentPath),bytes,args.name,args.kind);
            importResults.push(item);return item;
          }
          case 'saveAs':{
            auth(args.sourcePath);
            saveAsCalls.push(args);
            const transaction=await assets.migrateReferencedAssets(activeRecord,destDoc,args.text);
            try{
              await files.atomicWrite(destDoc,files.encodeDocument(args.text,args),{exists:false});
            }catch(e){await transaction.rollback();throw e;}
            activeRecord=await files.readDocument(destDoc);return recordForSaved();
          }
          case 'saveFile':throw Error('test should use Save As, not rewrite source');
          case 'exportHtml':exportCalls.push(args);exported=args.html;return 'media-export.html';
          case 'exportPdf':pdfHtml=args.html;return 'media-export.pdf';
          case 'setDocumentState':activeState=args;return true;
          case 'saveDraft':latestDraft=args.text;return true;
          case 'clearDraft':latestDraft=null;return true;
          case 'confirmDiscard':return true; // explicit test-only dialog choice, bad fixture opened after save
          default:throw Error('unexpected test bridge '+method);
        }
      });
      await context.addInitScript(()=>{
        const call=(name,args)=>window.__mediaNative(name,args);
        window.markdownNative={
          openFile:()=>call('openFile'),
          readAsset:args=>call('readAsset',args),resolveAsset:args=>call('resolveAsset',args),
          saveAsset:args=>call('saveAsset',args),importAssets:args=>call('importAssets',args),
          importAssetBytes:args=>call('importAssetBytes',args),
          saveFile:args=>call('saveFile',args),saveAs:args=>call('saveAs',args),
          exportHtml:args=>call('exportHtml',args),exportPdf:args=>call('exportPdf',args),
          setDocumentState:args=>call('setDocumentState',args),
          saveDraft:args=>call('saveDraft',args),clearDraft:()=>call('clearDraft'),
          confirmDiscard:()=>call('confirmDiscard'),onMenuAction:()=>{}
        };
      });
      page=await context.newPage();trace(page,'app');
      await page.goto(pathToFileURL(path.join(root,'dist/index.html')).href);
      await clickControl(page,'mode-split');
      await page.waitForFunction(()=>!!document.querySelector('.cm-content[contenteditable=true]')&&!!document.querySelector('.reading-content h1'));
      await clickControl(page,'open');
      await page.waitForFunction(name=>document.querySelector('#file-name')?.textContent===name,path.basename(s.file));
      for(const [id,n] of [['insert-image',1],['insert-video',2],['insert-attachment',3]]){
        await selectEnd();await clickControl(page,id);
        await waitImported(n);
      }
      await page.waitForFunction(()=>document.querySelector('.reading-content video')?.videoWidth===96&&document.querySelector('.reading-content .mds-attachment[href^="data:application/octet-stream"]'),{},{timeout:15000});
      const media=await page.evaluate(()=>{
        const el=document.querySelector('.reading-content');
        const v=el.querySelector('video'),a=el.querySelector('.mds-attachment'),img=el.querySelector('img');
        return {img:[img.naturalWidth,img.naturalHeight,img.getAttribute('src')],video:[v.videoWidth,v.videoHeight,v.controls,v.autoplay,v.paused,v.src],attachment:[a.getAttribute('href'),a.getAttribute('download')]}
      });
      assert.deepEqual(media.img.slice(0,2),[96,64]);assert.deepEqual(decodeData(media.img[2]),imageBytes);
      assert.deepEqual(media.video.slice(0,5),[96,64,true,false,true]);assert.deepEqual(decodeData(media.video[5]),videoBytes);
      assert.ok(media.attachment[0].startsWith('data:application/octet-stream;base64,'));
      assert.deepEqual(decodeData(media.attachment[0]),attachmentBytes);
      assert.equal(path.basename(media.attachment[1]),media.attachment[1]);
      assert.deepEqual(fs.readFileSync(s.file),original,'importing assets must not write Markdown before save');
      assert.ok(activeState?.dirty);
      await snapshot(page,'01-image-video-attachment.png');
      return {imports:importResults.map(x=>({kind:x.kind,size:x.size})),video:[96,64],sourceUnchanged:true};
    });
    await step('synthetic paste event inserts another image with safe relative path; trusted attachment click invokes real byte reader',async()=>{
      await selectEnd();
      await page.evaluate(data=>{
        const dt=new DataTransfer();dt.items.add(new File([new Uint8Array(data)],'剪贴板.png',{type:'image/png'}));
        document.querySelector('.cm-content').dispatchEvent(new ClipboardEvent('paste',{clipboardData:dt,bubbles:true,cancelable:true}));
      },Array.from(imageBytes));
      await waitImported(4);
      assert.equal(importResults[3].kind,'image');
      assert.notEqual(importResults[0].path,importResults[3].path);
      await page.waitForFunction(()=>document.querySelectorAll('.reading-content img[data-asset-status=ready]').length===2,{},{timeout:20000});
      await page.locator('.reading-content .mds-attachment').first().click();
      const until=Date.now()+10000;
      while(!saveAssetCalls.length&&Date.now()<until)await new Promise(r=>setTimeout(r,60));
      assert.equal(saveAssetCalls.length,1);
      assert.deepEqual(fs.readFileSync(saveAssetCalls[0].target),attachmentBytes);
      assert.ok(page.url().endsWith('dist/index.html'),'attachment click cannot navigate away');
      assert.deepEqual(fs.readFileSync(s.file),original);
      return {pasteAsset:importResults[3].size,downloadedBytes:saveAssetCalls[0].size};
    });
    await step('live rich media click then EOF edit updates canonical Markdown byte-for-byte',async()=>{
      const deadline=Date.now()+12000;
      while((!latestDraft||!importResults.every(x=>latestDraft.includes(x.path)))&&Date.now()<deadline)await new Promise(r=>setTimeout(r,80));
      assert.ok(latestDraft&&importResults.every(x=>latestDraft.includes(x.path)),'capture actual canonical source from draft hook');
      const before=latestDraft, marker='LIVE-CANONICAL-EOF-2026';
      await page.setViewportSize({width:1366,height:1800});
      await clickControl(page,'mode-live');
      const cm=page.locator('.cm-content[contenteditable=true]').first();
      await cm.click();await page.keyboard.press('Control+Home');
      await page.waitForFunction(()=>document.querySelectorAll('.cm-live-rich-block').length>=2,{},{timeout:20000});
      // Click a rendered image block (not a video playback control), then
      // navigate to document EOF. Verify canonical source via the draft payload,
      // not text painted into the contenteditable DOM.
      await page.locator('.cm-live-rich-block[data-kind=image-block] .cm-live-rich-content').first().click();
      await page.keyboard.press('Control+End');
      await page.keyboard.press('Enter');await page.keyboard.insertText(marker);
      const until=Date.now()+16000;
      while(latestDraft!==before+'\n'+marker&&Date.now()<until)await new Promise(r=>setTimeout(r,70));
      assert.equal(latestDraft,before+'\n'+marker,'live edit must preserve canonical source and commit exact EOF change');
      assert.deepEqual(errors,[]);
      await clickControl(page,'mode-split');await output(marker);
      await page.setViewportSize({width:1366,height:850});
      assert.deepEqual(fs.readFileSync(s.file),original);
      return {beforeChars:before.length,afterChars:latestDraft.length};
    });
    await step('export immediately after unsaved text and then Save As migrates only referenced assets',async()=>{
      await selectEnd();await page.keyboard.insertText('最后未保存内容 MEDIA-LATEST-2026');
      const atClick=await page.evaluate(()=>{const current=document.querySelector('.reading-content').textContent.includes('MEDIA-LATEST-2026');document.querySelector('[data-testid=export-html]').click();return current;});
      const deadline=Date.now()+30000;
      while(!exported&&Date.now()<deadline)await new Promise(r=>setTimeout(r,70));
      assert.ok(exported,'HTML export must call the bridge');
      assert.ok(exported.includes('MEDIA-LATEST-2026'));
      assert.ok((await page.locator('#dirty-dot').isVisible()),'dirty after export');
      assert.deepEqual(fs.readFileSync(s.file),original);
      const rel=exportCalls[0].suggestedName;
      assert.equal(rel,path.basename(s.file,'.md')+'.html');
      const exportDir=fs.mkdtempSync(path.join(os.tmpdir(),'mds-media-export-relocated-'));
      outputHtml=path.join(exportDir,rel);fs.writeFileSync(outputHtml,exported,'utf8');
      // No active video/attachment content in PDF HTML. Native PDF shell remains separate.
      await clickControl(page,'export-pdf');
      const pdfDeadline=Date.now()+20000;
      while(!pdfHtml&&Date.now()<pdfDeadline)await new Promise(r=>setTimeout(r,60));
      assert.ok(pdfHtml);
      const pdfDom=await page.evaluate(html=>{
        const d=new DOMParser().parseFromString(html,'text/html');
        return {media:d.querySelectorAll('video,audio,[download]').length,placeholders:[...d.querySelectorAll('.mds-export-media-placeholder')].map(n=>n.textContent)};
      },pdfHtml);
      assert.equal(pdfDom.media,0);assert.ok(pdfDom.placeholders.length>=2);
      assert.ok(pdfDom.placeholders.some(x=>x.includes('视频'))&&pdfDom.placeholders.some(x=>x.includes('附件')));
      await clickControl(page,'save-as');
      await page.waitForFunction(name=>document.querySelector('#file-name')?.textContent===name,path.basename(destDoc));
      await page.waitForFunction(()=>document.querySelector('#dirty-dot')?.hidden);
      assert.equal(saveAsCalls.length,1);
      const text=files.decodeDocument(fs.readFileSync(destDoc)).text;
      for(const item of importResults){
        assert.ok(text.includes(item.path),'actual saved relative reference retained: '+item.kind);
        assert.ok(!item.path.includes('file:')&&!item.path.includes('..'));
        const target=path.join(destDir,...item.path.split('/').map(decodeURIComponent));
        assert.ok(fs.existsSync(target));
      }
      assert.ok(text.includes('video:'+importResults[1].path));
      assert.ok(text.includes('attachment:'+importResults[2].path));
      assert.ok(!text.includes(sourceDir)&&!text.includes(syntheticAttachment));
      assert.deepEqual(fs.readFileSync(destDoc),markdownBytes(text,{bom:true,eol:'\r\n'}));
      assert.deepEqual(fs.readFileSync(s.file),original);
      await page.waitForFunction(()=>document.querySelector('.reading-content video')?.videoWidth===96&&document.querySelectorAll('.reading-content img[data-asset-status=ready]').length===2,{},{timeout:20000});
      await snapshot(page,'02-saved-as-resources.png');
      return {htmlBytes:Buffer.byteLength(exported),pdfPlaceholderCount:pdfDom.placeholders.length,previewHadNewestAtClick:atClick,savedBytes:fs.statSync(destDoc).size};
    });
    await step('unsafe media grammar is visibly blocked, no active elements or remote requests, incomplete HTML export refused',async()=>{
      chosen=bad;await clickControl(page,'open');
      await page.waitForFunction(name=>document.querySelector('#file-name')?.textContent===name,path.basename(bad));
      await output('安全尾部-2026');
      await page.waitForFunction(()=>document.querySelector('.reading-content [data-asset-status=unavailable]'));
      const findings=await page.evaluate(()=>{
        const el=document.querySelector('.reading-content');
        return {video:el.querySelectorAll('video,iframe,object,embed,script').length,
          active:[...el.querySelectorAll('.mds-attachment')].filter(a=>a.hasAttribute('href')).length,
          invalid:el.querySelectorAll('[data-asset-status=unavailable]').length,bad:!!window.__bad};
      });
      assert.equal(findings.video,0);assert.equal(findings.active,0);assert.equal(findings.bad,false);
      assert.ok(findings.invalid>=2,'malformed explicit media references show fallbacks');
      const count=exportCalls.length;await clickControl(page,'export-html');
      await page.waitForFunction(()=>document.querySelector('#status')?.dataset.error==='true'&&document.querySelector('#status')?.textContent.includes('无法生成完整离线 HTML'),{},{timeout:15000});
      assert.equal(exportCalls.length,count,'invalid media cannot silently produce incomplete HTML');
      assert.deepEqual(remote,[]);assert.deepEqual(errors,[]);
      await snapshot(page,'03-blocked-media.png');
      return findings;
    });
    await step('source and Save As assets gone; fresh offline browser plays embedded video and downloads byte-exact attachment',async()=>{
      await context.close();context=null;await browser.close();browser=null;
      originalMoved=path.join(s.dir,'source-relocated');destMoved=path.join(s.dir,'saved-relocated');
      await fsp.rename(sourceDir,originalMoved);await fsp.rename(destDir,destMoved);
      assert.ok(!fs.existsSync(s.file)&&!fs.existsSync(destDoc));
      browser=await chromium.launch({executablePath:chrome,headless:true,args:['--disable-gpu']});
      context=await browser.newContext({offline:true,viewport:{width:920,height:850},acceptDownloads:true});
      const p=await context.newPage();const urls=trace(p,'relocated');
      await p.goto(pathToFileURL(outputHtml).href);
      await p.waitForFunction(()=>document.querySelector('video')?.videoWidth===96&&document.querySelectorAll('main.reading-content img').length===2,{},{timeout:20000});
      const details=await p.evaluate(()=>{
        const main=document.querySelector('main.reading-content');
        const v=main.querySelector('video'),a=main.querySelector('a.mds-attachment');
        const active=[...main.querySelectorAll('*')].flatMap(n=>[...n.attributes].filter(x=>/^on/i.test(x.name)||(/^(src|href|xlink:href)$/i.test(x.name)&&/^(javascript|vbscript|file|https?):/i.test(x.value.trim()))).map(x=>n.localName+'@'+x.name));
        return {video:{data:v.getAttribute('src'),width:v.videoWidth,height:v.videoHeight,controls:v.controls,paused:v.paused,autoplay:v.autoplay},
          attachments:{data:a.getAttribute('href'),download:a.getAttribute('download')},images:[...main.querySelectorAll('img')].map(i=>i.src),latest:main.textContent.includes('MEDIA-LATEST-2026'),
          active,activeElements:document.querySelectorAll('script,iframe,object,embed,link[rel=stylesheet]').length,
          bridge:typeof window.markdownNative,view:innerWidth,width:document.documentElement.scrollWidth};
      });
      assert.deepEqual(decodeData(details.video.data),videoBytes);assert.deepEqual(details.video.width,96);assert.equal(details.video.height,64);
      assert.equal(details.video.controls,true);assert.equal(details.video.autoplay,false);assert.equal(details.video.paused,true);
      assert.equal(details.images.length,2);for(const image of details.images)assert.deepEqual(decodeData(image),imageBytes);
      assert.deepEqual(decodeData(details.attachments.data),attachmentBytes);
      assert.ok(details.attachments.download&&!/[\\/<>:"|?*]/.test(details.attachments.download));
      assert.deepEqual(details.active,[]);assert.equal(details.activeElements,0);assert.equal(details.bridge,'undefined');
      assert.ok(details.latest);assert.ok(details.width<=details.view+2);
      // Explicit playback command inside the test page, no autoplay, muted audio hook,
      // microphone or system volume access. Source has no audio track.
      await p.locator('video').evaluate(v=>v.play());
      await p.waitForFunction(()=>document.querySelector('video').currentTime>0.15,{},{timeout:8000});
      const playback=await p.locator('video').evaluate(v=>v.currentTime);
      await p.locator('video').evaluate(v=>v.pause());
      const [download]=await Promise.all([p.waitForEvent('download'),p.locator('a.mds-attachment').click()]);
      const downloaded=await download.path();
      assert.deepEqual(fs.readFileSync(downloaded),attachmentBytes,'actual browser download bytes');
      await p.getByRole('link',{name:'本地锚点'}).click();
      await p.waitForFunction(()=>decodeURIComponent(location.hash.slice(1))==='md-视频和附件');
      await snapshot(p,'04-offline-relocated-media.png');
      assert.deepEqual(urls.filter(u=>!requestIsFile(u,outputHtml)&&!/^(?:data|blob):/i.test(u)),[]);
      assert.deepEqual(remote,[]);assert.deepEqual(errors,[]);
      return {videoPlaybackSeconds:playback,downloadedBytes:attachmentBytes.length,images:2,sourceFilesRequested:urls.filter(u=>u.startsWith('file:')).length,remoteRequests:0,htmlBytes:Buffer.byteLength(exported)};
    });
  }catch(e){
    console.error('FAIL',String(e.message||e).slice(0,1500));
    try{const p=context?.pages()[0];if(p)await snapshot(p,'failure.png');}catch{}
    process.exitCode=1;
  }finally{
    await browser?.close().catch(()=>{});
    fs.writeFileSync(path.join(s.outputDir,'media-portability-report.json'),JSON.stringify({results,remote,errors,outputHtml},null,2),'utf8');
    console.log('Media portability QA',results.filter(x=>x.status==='pass').length+' pass / '+results.filter(x=>x.status==='fail').length+' fail',s.outputDir);
  }
})();
