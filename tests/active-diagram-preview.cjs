/* Actual Chromium + CM6 active Mermaid preview regression (synthetic source).
 * QA_CHROMIUM_EXE=... node tests/active-diagram-preview.cjs
 * MDS_ACTIVE_MERMAID_SCREENSHOTS=/path optionally saves evidence screenshots.
 */
'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {chromium}=require('playwright-core');
const {build}=require('esbuild');
const {applyCodeMirrorPatch}=require('../scripts/patch-codemirror.cjs');
const root=path.resolve(__dirname,'..');
const heading='# Mermaid 即时编辑';
const fence='~~~mermaid';
const graph1='flowchart TD\n  A[FirstGood] --> B[Finish]';
const graph2='flowchart LR\n  C[SecondOnly] --> D[SecondEnd]';
const docOf=(one=graph1,two=graph2)=>[heading,'',fence,one,'~~~','','段落保持原文。','',fence,two,'~~~','','尾部文字。',''].join('\n');
const firstBody=doc=>doc.indexOf('\n',doc.indexOf(fence))+1;
const firstEnd=doc=>doc.indexOf('\n~~~',firstBody(doc));
const activeSelector='.cm-live-active-diagram';
let browser;
async function screenshot(page,name){
  const dir=process.env.MDS_ACTIVE_MERMAID_SCREENSHOTS;
  if(dir){fs.mkdirSync(dir,{recursive:true});await page.locator('.cm-editor').screenshot({path:path.join(dir,name+'.png')});}
}
(async()=>{
  applyCodeMirrorPatch(root);
  const bundle=await build({
    stdin:{contents:`import {createEditor} from './src/renderer/editor.js';
    import {EditorView} from '@codemirror/view';
    import {isolateHistory} from '@codemirror/commands';
    import {renderMarkdown,disposeRenderedContent} from './src/renderer/preview.js';
    import {exportDocument} from './shared/renderer/export.js';
    import {ActiveDiagramPreview} from './src/renderer/active-diagram-preview.js';
    window.changes=[];window.assets=[];window.assetScope='document-a';
    window.editor=createEditor(document.getElementById('editor'),{
      onChange:text=>changes.push(text),assetScope:()=>assetScope,
      resolveAsset:async path=>{assets.push(path);return null}
    });
    window.view=EditorView.findFromDOM(document.querySelector('.cm-editor'));
    window.renderLatestExport=async()=>{
      const container=document.getElementById('full');
      const result=await renderMarkdown(editor.getText(),container,{assetScope});
      let html;
      await exportDocument({container,title:'Synthetic active Mermaid',format:'html',
        native:{exportHtml:async args=>{html=args.html;return 'qa.html';}}});
      const out={html,errors:result.errors,svgs:container.querySelectorAll('.diagram>svg').length};
      disposeRenderedContent(container);return out;
    }
    window.replaceUnit=(from,to,text)=>view.dispatch({
      changes:{from,to,insert:text},selection:{anchor:from+text.length},
      annotations:[isolateHistory.of('full')],userEvent:'input.type',scrollIntoView:true
    });
    document.addEventListener('copy',event=>window.copied=event.clipboardData?.getData('text/plain'));
    window.delayedCompositionTest=async()=>{
      // Simulate a platform compositionend which fires before CM's final
      // composing flag clears, without any source update/WidgetType change.
      const source='~~~mermaid\\nflowchart TD\\nA[Delayed]-->B\\n~~~';
      let pending=false;
      const host=document.createElement('div');host.style.position='absolute';host.style.left='-10000px';document.body.append(host);
      const mockView={dom:host,state:{doc:{length:source.length,sliceString:(a,b)=>source.slice(a,b)}},requestMeasure(){}};
      const interaction={assetScope:()=> 'delayed-composition',isComposing:()=>pending};
      const widget=new ActiveDiagramPreview({kind:'mermaid',source,from:0,to:source.length},interaction,0);
      const el=widget.toDOM(mockView);host.append(el);
      const wait=async state=>{const end=performance.now()+8000;while(el.dataset.renderState!==state&&performance.now()<end)await new Promise(r=>setTimeout(r,25));return el.dataset.renderState===state};
      const initially=await wait('ready'),svg=el.querySelector('svg');
      pending=true;host.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));
      host.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true}));
      await new Promise(r=>setTimeout(r,300));
      const still=el.dataset.renderState==='composing'&&el.dataset.stale==='true'&&el.querySelector('svg')===svg;
      pending=false;
      const restored=await wait('ready')&&el.querySelector('svg')===svg;
      widget.destroy(el);host.remove();return {initially,still,restored};
    };
    `,resolveDir:root},
    bundle:true,write:false,outdir:'active-diagram-test-bundle',format:'iife',logLevel:'warning',
    loader:{'.woff':'dataurl','.woff2':'dataurl','.ttf':'dataurl'}
  });
  browser=await chromium.launch({executablePath:process.env.QA_CHROMIUM_EXE||chromium.executablePath(),headless:true,args:['--disable-gpu']});
  const page=await browser.newPage({viewport:{width:1050,height:980},offline:true});
  const errors=[],remote=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.on('request',r=>{if(/^https?:/i.test(r.url()))remote.push(r.url());});
  await page.setContent('<!doctype html><meta charset="utf-8"><style>html,body{margin:0}#editor{height:100vh;width:100vw}#full{display:none}</style><div id="editor"></div><div id="full"></div>');
  await page.addStyleTag({content:bundle.outputFiles.find(x=>x.path.endsWith('.css')).text});
  await page.addScriptTag({content:bundle.outputFiles.find(x=>x.path.endsWith('.js')).text});
  const text=()=>page.evaluate(()=>editor.getText());
  const active=page.locator(activeSelector);
  const state=()=>active.getAttribute('data-render-state');
  const select=async(from,to=from)=>page.evaluate(({from,to})=>{
    view.dispatch({selection:{anchor:from,head:to},scrollIntoView:true});editor.focus()
  },{from,to});
  const prepare=async(doc,pos)=>{
    await page.evaluate(({doc,pos})=>{editor.setText(doc);editor.setLiveEdit(true);view.dispatch({selection:{anchor:pos},scrollIntoView:true});editor.focus();changes.length=0;assets.length=0},{doc,pos});
  };
  const waitReady=async(label)=>page.waitForFunction(({selector,label})=>{
    const root=document.querySelector(selector);
    return root?.dataset.renderState==='ready'&&root.querySelector('figure.diagram>svg')?.textContent.includes(label)
  },{selector:activeSelector,label},{timeout:15000});
  const replaceFirst=async(newBody)=>{
    const source=await text();
    await page.evaluate(({from,to,newBody})=>replaceUnit(from,to,newBody),{from:firstBody(source),to:firstEnd(source),newBody});
  };
  const base=docOf();
  await prepare(base,firstBody(base)+5);
  await waitReady('FirstGood');
  assert.equal(await active.count(),1);
  assert.equal(await active.locator('figure.diagram>svg').count(),1);
  assert.equal(await page.locator('.cm-live-rich-block[data-kind=mermaid] svg').count(),1);
  const raw=await page.evaluate(()=>[...document.querySelectorAll('.cm-line')].map(x=>x.innerText).join('\n'));
  assert.ok(raw.includes(fence)&&raw.includes('A[FirstGood] --> B[Finish]'));
  assert.equal(await text(),base);
  assert.deepEqual(await page.evaluate(()=>changes),[]);
  assert.equal(await page.evaluate(()=>editor.undo()),false);
  const pos=await page.evaluate(()=>view.state.selection.main.head);
  await active.locator('svg').click();
  assert.equal(await page.evaluate(()=>view.state.selection.main.head),pos);
  await screenshot(page,'01-source-and-preview');
  console.log('PASS editable Mermaid source and inline preview are simultaneous; unrelated fence remains rich');

  // Replace actual selected source with malformed Mermaid while retaining the
  // exact previous valid preview DOM; no duplicate raw source or stale export.
  const goodHeight=await active.evaluate(el=>el.getBoundingClientRect().height);
  await page.evaluate(()=>{window.originalActive=document.querySelector('.cm-live-active-diagram');window.lastGoodSvg=originalActive.querySelector('svg');});
  const invalid='flowchart TD\n  A[Broken';
  await replaceFirst(invalid);
  await page.waitForFunction(()=>document.querySelector('.cm-live-active-diagram')?.dataset.renderState==='error',{},{timeout:10000});
  assert.equal(await active.getAttribute('data-stale'),'true');
  assert.ok((await active.locator('.cm-live-active-diagram-status').textContent()).includes('上次成功图'));
  assert.equal(await page.evaluate(()=>lastGoodSvg===document.querySelector('.cm-live-active-diagram svg')),true);
  assert.equal(await page.evaluate(()=>originalActive===document.querySelector('.cm-live-active-diagram')),true);
  assert.ok((await text()).includes(invalid));
  const invalidHeight=await active.evaluate(el=>el.getBoundingClientRect().height);
  assert.ok(Math.abs(goodHeight-invalidHeight)<=2,'last-good preview should not collapse or jump');
  await screenshot(page,'02-invalid-last-good');
  const exported=await page.evaluate(()=>renderLatestExport());
  assert.ok(exported.errors.some(e=>e.type==='mermaid'));
  assert.equal(exported.svgs,1,'only other valid graph exported');
  assert.ok(!exported.html.includes('FirstGood'),'stale active preview was not exported');
  assert.ok(exported.html.includes('Broken')&&exported.html.includes('SecondOnly'));
  console.log('PASS invalid source shows last good with diagnostic; full HTML export uses current invalid source');

  const valid='flowchart TD\n  A[UpdatedValid] --> B[Done]';
  await replaceFirst(valid);await waitReady('UpdatedValid');
  assert.equal(await active.getAttribute('data-stale'),'false');
  assert.ok(!(await active.locator('svg').textContent()).includes('FirstGood'));
  assert.equal(await page.evaluate(()=>editor.undo()),true);
  await page.waitForFunction(()=>document.querySelector('.cm-live-active-diagram')?.dataset.renderState==='error');
  assert.ok((await active.locator('svg').textContent()).includes('UpdatedValid'));
  assert.equal(await page.evaluate(()=>editor.redo()),true);
  await waitReady('UpdatedValid');
  const restored=await text();
  assert.ok(restored.includes(valid));
  console.log('PASS malformed→valid and isolated undo/redo keep canonical source and preview aligned');

  for(let i=0;i<8;i++){
    await replaceFirst('flowchart TD\n  A[Version'+i+'] --> B[Result]');
    await page.waitForTimeout(15);
  }
  await waitReady('Version7');
  await page.waitForTimeout(250);
  assert.ok((await active.locator('svg').textContent()).includes('Version7'));
  assert.ok(!(await active.locator('svg').textContent()).includes('Version6'));
  const latest=await text();
  assert.equal(latest,docOf('flowchart TD\n  A[Version7] --> B[Result]'));
  assert.deepEqual(await page.evaluate(()=>assets),[]);
  console.log('PASS fast edits coalesce and only latest revision updates SVG');

  // Switching active unit and switching document scopes must never retain an
  // old graph. Leaving an invalid first fence shows only its source error.
  const secondAt=latest.indexOf('SecondOnly');
  await select(secondAt);await waitReady('SecondOnly');
  assert.equal(await active.count(),1);
  assert.ok(!(await active.locator('svg').textContent()).includes('Version7'));
  await page.evaluate(()=>{window.assetScope='document-b';});
  const other=docOf('flowchart TD\n  X[NewDocument] --> Y[NewEnd]');
  await prepare(other,firstBody(other)+5);await waitReady('NewDocument');
  assert.equal(await active.getAttribute('data-stale'),'false');
  assert.ok(!(await active.locator('svg').textContent()).includes('Version7'));
  console.log('PASS multiple Mermaid blocks and document scopes remain independent');

  const layers='flowchart TD\n  subgraph Stage[编辑区]\n    A[草稿] -->|送审| B[校对]\n  end\n  B --> C((归档))';
  await replaceFirst(layers);await waitReady('草稿');
  const revised=layers.replace('草稿','修订稿');
  await replaceFirst(revised);await waitReady('修订稿');
  const layout=await active.locator('figure.diagram>svg').evaluate(svg=>{
    const nodes=[...svg.querySelectorAll('g.node')];
    const node=label=>nodes.find(n=>n.textContent.includes(label));
    const [draft,review,last]=['修订稿','校对','归档'].map(node);
    return {
      layered:draft.getBoundingClientRect().bottom<review.getBoundingClientRect().top&&
        review.getBoundingClientRect().bottom<last.getBoundingClientRect().top,
      padded:draft.querySelector('rect.label-container').getBBox().height>=60,
      circle:!!last.querySelector('circle'),
      edges:svg.querySelectorAll('path.flowchart-link').length,
      label:svg.querySelector('.edgeLabels')?.textContent.trim()
    };
  });
  assert.deepEqual(layout,{layered:true,padded:true,circle:true,edges:2,label:'送审'});
  assert.equal(await text(),docOf(revised));
  await replaceFirst('sequenceDiagram\n  Alice->>Bob: ReviewRequest');await waitReady('ReviewRequest');
  assert(await active.locator('svg .actor').count());
  console.log('PASS edits preserve layered groups, padded nodes and labels without changing sequence diagrams');

  // Real browser insertText changes the active fence body (not just a
  // programmatic CM transaction). Both surrounding blank lines remain exact.
  await prepare(base,firstBody(base)+5);await waitReady('FirstGood');
  await select(firstBody(base),firstEnd(base));
  await page.keyboard.insertText(invalid);
  assert.equal(await text(),docOf(invalid));
  await page.waitForFunction(()=>document.querySelector('.cm-live-active-diagram')?.dataset.renderState==='error');
  assert.ok((await active.locator('svg').textContent()).includes('FirstGood'));
  const malformedSource=await text();
  await select(firstBody(malformedSource),firstEnd(malformedSource));
  await page.keyboard.insertText(valid);
  assert.equal(await text(),docOf(valid));
  await waitReady('UpdatedValid');
  // Composition start/end without changes keeps the same good graph, then
  // clears the temporary input-in-progress status. Never rewrite source.
  await page.evaluate(()=>{
    view.contentDOM.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true,data:''}));
  });
  assert.equal(await active.getAttribute('data-stale'),'true');
  await page.evaluate(()=>{
    view.contentDOM.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true,data:''}));
  });
  await waitReady('UpdatedValid');
  assert.equal(await text(),docOf(valid));
  console.log('PASS native active-fence input and composition state preserve exact surrounding source');

  assert.deepEqual(await page.evaluate(()=>delayedCompositionTest()),{initially:true,still:true,restored:true});
  console.log('PASS delayed no-op IME settles without rebuilding or leaving a stale status');

  // Native paste/copy and EOF editing are canonical text operations, despite
  // an extra block widget at the closing fence.
  const eof=[fence,'flowchart LR','  A[EndFence] --> B[Finish]','~~~'].join('\n');
  await prepare(eof,eof.length);
  await waitReady('EndFence');
  await page.keyboard.press('Control+a');await page.keyboard.press('Control+c');
  assert.equal(await page.evaluate(()=>window.copied),eof);
  assert.equal(await text(),eof);
  await select(eof.length);await page.keyboard.press('End');
  await page.keyboard.press('Enter');await page.keyboard.press('Enter');
  await page.keyboard.insertText('AFTER');
  assert.equal(await text(),eof+'\n\nAFTER');
  assert.ok(await page.evaluate(()=>editor.undo()));
  assert.ok(await page.evaluate(()=>editor.undo()));
  assert.equal(await text(),eof);
  console.log('PASS EOF, native copy, Enter and undo do not duplicate or lose source');

  await prepare(base,firstBody(base)+5);await waitReady('FirstGood');
  for(const width of [1050,660,390]){
    await page.setViewportSize({width,height:980});await page.waitForTimeout(150);
    const bounds=await active.evaluate(el=>({
      right:el.getBoundingClientRect().right,viewport:innerWidth,
      graph:el.querySelector('svg')?.getBoundingClientRect().right,
      width:el.getBoundingClientRect().width
    }));
    assert.ok(bounds.width>0&&bounds.right<=width+2&&bounds.graph<=width+2,JSON.stringify(bounds));
    await screenshot(page,'03-width-'+width);
  }
  assert.equal(await active.getAttribute('data-horizontal-scroll'),'false','normal diagram keeps width-fit');
  const chain='flowchart LR\n'+Array.from({length:16},(_,i)=>' n'+i+'[节点 '+i+'] --> n'+(i+1)+'[节点 '+(i+1)+']').join('\n');
  const wideDoc=[fence,chain,'~~~'].join('\n');
  const session=await page.context().newCDPSession(page);
  await session.send('Emulation.setDeviceMetricsOverride',{width:390,height:900,deviceScaleFactor:1.5,mobile:false});
  await prepare(wideDoc,wideDoc.indexOf('节点 0'));
  await waitReady('节点 0');
  await page.waitForFunction(()=>document.querySelector('.cm-live-active-diagram')?.dataset.horizontalScroll==='true');
  const metrics=await active.evaluate(el=>{
    const slot=el.querySelector('.cm-live-active-diagram-graph');
    const figure=slot.querySelector('figure'),svg=figure.querySelector('svg'),outer=document.querySelector('.cm-scroller');
    const b=svg.getBoundingClientRect(),root=el.getBoundingClientRect();
    return {naturalWidth:Number(figure.dataset.naturalWidth),naturalHeight:Number(figure.dataset.naturalHeight),
      svgWidth:b.width,svgHeight:b.height,slotWidth:slot.clientWidth,slotScrollWidth:slot.scrollWidth,
      right:root.right,outerWidth:outer.clientWidth,outerScroll:outer.scrollWidth};
  });
  assert.ok(metrics.svgWidth>=metrics.naturalWidth*.79&&metrics.svgHeight>=metrics.naturalHeight*.79,JSON.stringify(metrics));
  assert.ok(metrics.slotScrollWidth>metrics.slotWidth*2&&metrics.right<=392&&metrics.outerScroll<=metrics.outerWidth+2,JSON.stringify(metrics));
  assert.ok((await active.locator('.cm-live-active-diagram-status').textContent()).includes('左右滚动'));
  await screenshot(page,'04-wide-LR-390');
  const slot=active.locator('.cm-live-active-diagram-graph'),box=await slot.boundingBox();
  const caret=await page.evaluate(()=>view.state.selection.main.head);
  await page.mouse.move(box.x+box.width/2,box.y+box.height/2);
  await page.mouse.wheel(700,0);
  await page.waitForFunction(()=>document.querySelector('.cm-live-active-diagram-graph')?.scrollLeft>100);
  assert.equal(await page.evaluate(()=>view.state.selection.main.head),caret);
  await screenshot(page,'05-wide-LR-scrolled-390');
  assert.equal(await text(),wideDoc);
  await session.detach();
  console.log('PASS wide active LR diagram is readable and inner wheel scroll works',JSON.stringify(metrics));
  assert.deepEqual(errors,[]);assert.deepEqual(remote,[]);
  console.log('PASS responsive widths 1050/660/390, no remote requests or uncaught errors');
})().catch(e=>{console.error(e);process.exitCode=1}).finally(async()=>{
  if(browser)await browser.close().catch(()=>{});
});
