/* Real Chromium regression, synthetic files only.
 * QA_CHROMIUM_EXE=/path/to/chrome-headless-shell node tests/live-edit-browser.cjs
 */
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs');
const {chromium}=require('playwright-core');
const {build}=require('esbuild');
const {applyCodeMirrorPatch}=require('../scripts/patch-codemirror.cjs');

const fixture=[
  '# 标题 **加粗** ##',
  '',
  '正文 *斜体* 与 `code`，公式 $x^2$。',
  '多行内容包含 **粗体**。',
  '',
  '[文字链接](https://example.invalid) 和 ~~删除线~~。',
  '',
  '> 引用 **加粗**',
  '> 后续内容',
  '',
  '- 无序条目',
  '  - 内层条目',
  '- 第二项',
  '',
  '1. 有序条目',
  '2. 第二项',
  '',
  '- [ ] 待完成任务',
  '- [x] 已完成任务',
  '',
  '```js',
  'const answer = 42;',
  '```',
  '',
  '| A | B |',
  '| - | - |',
  '| x | y |',
  '',
  '$$',
  'x^2+1',
  '$$',
  '',
  '```mermaid',
  'flowchart TD',
  ' A-->B',
  '```',
  '',
  '![本地图像](images/a.png)',
  '',
  '[本地附件](attachment:assets/doc.pdf)',
  '',
  '中文输入',
].join('\n');
const lineOf=(needle,text=fixture)=>text.split('\n').findIndex(line=>line.includes(needle))+1;

async function main(){
  const root=path.resolve(__dirname,'..');
  applyCodeMirrorPatch(root);
  const executablePath=process.env.QA_CHROMIUM_EXE||chromium.executablePath();
  const videoData='data:video/webm;base64,'+fs.readFileSync(path.join(root,'fixtures','media','静音合成片.webm')).toString('base64');
  const result=await build({
    stdin:{contents:`import {createEditor} from './src/renderer/editor.js';
      import {EditorView} from '@codemirror/view';
      window.changes=[];window.selections=[];window.copied=null;
      window.assetCalls=[];window.assetScope='a';window.assetDelay=false;window.assetWaiters=[];window.saves=[];
      window.assetData='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aY2QAAAAASUVORK5CYII=';
      window.editor=createEditor(document.getElementById('editor'),{
        onChange:text=>changes.push(text),
        onSelectionChange:(line,column,offset)=>selections.push({line,column,offset}),
        assetScope:()=>assetScope,
        resolveAsset:async name=>{assetCalls.push({name,scope:assetScope});
          if(assetDelay)await new Promise(resolve=>assetWaiters.push(resolve));return assetData},
        resolveMedia:async(name,kind)=>kind==='attachment'?{dataUrl:'data:application/octet-stream;base64,JVBERi0xLjQKJUVPRgo='}:kind==='video'?{dataUrl:${JSON.stringify(videoData)}}:null,
        saveAttachment:async name=>{saves.push(name);return true},
      });
      window.view=EditorView.findFromDOM(document.querySelector('.cm-editor'));
      document.addEventListener('copy',e=>{window.copied=e.clipboardData?.getData('text/plain')},false);`,resolveDir:root},
    bundle:true,write:false,outdir:'live-test-bundle',format:'iife',logLevel:'silent',
    loader:{'.woff':'dataurl','.woff2':'dataurl','.ttf':'dataurl'},
  });
  const browser=await chromium.launch({executablePath,headless:true,args:['--disable-gpu']});
  const errors=[];
  try{
    const page=await browser.newPage({viewport:{width:1100,height:1100}});
    page.on('pageerror',err=>errors.push(err.message));
    page.on('console',msg=>{if(msg.type()==='error')errors.push(msg.text());});
    await page.setContent('<!doctype html><style>body{margin:0}#editor{height:100vh;width:100vw}</style><div id="editor"></div>');
    await page.addStyleTag({content:result.outputFiles.find(f=>f.path.endsWith('.css')).text});
    await page.addScriptTag({content:result.outputFiles.find(f=>f.path.endsWith('.js')).text});
    const getText=()=>page.evaluate(()=>editor.getText());
    const selection=()=>page.evaluate(()=>editor.getSelection());
    const edits=()=>page.evaluate(()=>changes.slice());
    const goto=n=>page.evaluate(number=>editor.gotoLine(number),n);
    const setLive=value=>page.evaluate(v=>editor.setLiveEdit(v),value);
    const rich=kind=>page.locator(`[data-kind="${kind}"].cm-live-rich-block, [data-kind="${kind}"].cm-live-inline-rich`);
    const rawLine=n=>page.evaluate(line=>{
      const pos=view.state.doc.line(line).from;
      const at=view.domAtPos(pos);
      const dom=at.node.nodeType===Node.TEXT_NODE?at.node.parentElement:at.node;
      return dom.closest('.cm-line')?.innerText||'';
    },n);
    const ready=kind=>rich(kind).first().locator('[data-asset-status=ready],.katex,table,svg,pre').first().waitFor({timeout:12000});
    const reset=async(text=fixture,line=lineOf('中文输入',text)||1)=>{
      await page.evaluate(({doc,lineNo})=>{editor.setText(doc);editor.gotoLine(lineNo);changes.length=0;},{doc:text,lineNo:line});
      await page.waitForTimeout(40);
    };

    // Plain editor: native multiline insertText must preserve both prior
    // and inserted blank lines; normal Enter and plain typing still use CM.
    const plain='first\n\nlast\n';
    await reset(plain,3);
    await page.keyboard.press('Control+End');
    await page.keyboard.insertText('\nNEW\n\nnext');
    const plainChanged=plain+'\nNEW\n\nnext';
    assert.equal(await getText(),plainChanged);
    assert.equal((await edits()).at(-1),plainChanged);
    await page.evaluate(()=>editor.undo());
    assert.equal(await getText(),plain);
    await page.evaluate(()=>editor.redo());
    assert.equal(await getText(),plainChanged);
    // The document layer preserves the original EOL/BOM separately. CM
    // must always operate in LF and keep every original logical line.
    await reset('first\r\n\r\nlast\r\n',4);
    assert.equal(await getText(),plain);
    await page.keyboard.press('Control+End');
    await page.keyboard.press('Enter');
    await page.keyboard.insertText('actual key path');
    assert.equal(await getText(),plain+'\nactual key path');

    // Source mode and its native Markdown syntax remain intact.
    await reset(fixture,1);
    assert.equal(await rawLine(1),'# 标题 **加粗** ##');
    assert.equal(await setLive(true),true);
    await goto(3);
    assert.equal(await rawLine(1),'标题 加粗');
    assert(!(await rawLine(3)).includes('*斜体*'));
    assert(!(await rawLine(3)).includes('`code`'));
    assert.equal(await rich('math-inline').count(),1);
    assert.equal(await rawLine(4),'多行内容包含 粗体。');
    const headingSize=await page.locator('.cm-live-heading').first().evaluate(e=>getComputedStyle(e).fontSize);
    assert(Number.parseFloat(headingSize)>24);
    await goto(1);
    assert.equal(await rawLine(1),'# 标题 加粗');
    assert.equal(await page.locator('.cm-live-heading').first().evaluate(e=>getComputedStyle(e).fontSize),headingSize);
    assert.equal(await getText(),fixture);
    assert.deepEqual(await edits(),[]);

    // Upstream 6.44.4 EOF/widget traversal regression. This exact native
    // click -> Ctrl+End -> multiline insertion once mutated only the DOM,
    // throwing Invalid array length and silently omitting the user's text.
    // Test final blank line, a final heading, and a final rich block itself.
    const imageMarkdown=['# Media budget','',...Array.from({length:4},(_,i)=>['![图 '+(i+1)+'](assets/'+(i+1)+'.png)','']).flat()];
    for (const [name,source] of [
      ['trailing newline',[...imageMarkdown,'## 末尾',''].join('\n')],
      ['without trailing newline',[...imageMarkdown,'## 末尾'].join('\n')],
      ['widget at document end',imageMarkdown.slice(0,-1).join('\n')],
    ]) {
      await reset(source,1);
      await page.waitForFunction(()=>[...document.querySelectorAll('.cm-live-rich-block img')]
        .filter(img=>img.complete&&img.naturalWidth>0).length===4);
      await page.locator('.cm-content').click();
      await page.keyboard.press('Control+End');
      assert.equal((await selection()).head,source.length,name);
      await page.keyboard.insertText('\nLATEST-LIVE-EXPORT');
      const expected=source+'\nLATEST-LIVE-EXPORT';
      await page.waitForFunction(t=>editor.getText()===t,expected,{timeout:3000});
      assert.equal(await getText(),expected,name);
      assert.equal((await edits()).at(-1),expected,'native source callback '+name);
      assert.equal(errors.length,0,errors.join('\n'));
      await page.evaluate(()=>editor.undo());
      assert.equal(await getText(),source,'Undo '+name);
      await page.evaluate(()=>editor.redo());
      assert.equal(await getText(),expected,'Redo '+name);
    }
    // A Chinese composition in a trailing empty line with earlier widget
    // siblings also must remain native and publish the committed text once.
    const trailing=[...imageMarkdown,'## 末尾',''].join('\n');
    await reset(trailing,1);
    await page.waitForFunction(()=>document.querySelectorAll('.cm-live-rich-block img').length===4);
    await page.locator('.cm-content').click();
    await page.keyboard.press('Control+End');
    const eofComposition=await page.context().newCDPSession(page);
    await eofComposition.send('Input.imeSetComposition',{text:'zhong',selectionStart:5,selectionEnd:5});
    assert.equal(await getText(),trailing+'zhong');
    assert.deepEqual(await edits(),[]);
    await eofComposition.send('Input.insertText',{text:'中'});
    await page.waitForFunction(t=>editor.getText()===t,trailing+'中',{timeout:3000});
    await page.waitForTimeout(120);
    assert.deepEqual(await edits(),[trailing+'中']);
    await eofComposition.detach();
    assert.equal(errors.length,0,errors.join('\n'));
    await reset(fixture,1);

    // Native caret and cross-paragraph reveal for inline formats, links,
    // quotes, lists, and task checkboxes.
    await goto(lineOf('文字链接'));
    assert.equal(await rawLine(lineOf('文字链接')),'[文字链接](https://example.invalid) 和 删除线。');
    await goto(lineOf('引用'));
    assert.equal(await rawLine(lineOf('引用')),'> 引用 加粗');
    assert.equal(await rawLine(lineOf('后续内容')),'后续内容');
    await goto(1);
    assert.equal(await rawLine(lineOf('文字链接')),'文字链接 和 删除线。');
    assert.equal(await rawLine(lineOf('引用')),'引用 加粗');
    assert.equal(await rawLine(lineOf('无序条目')),'• 无序条目');
    assert((await rawLine(lineOf('内层条目'))).includes('• 内层条目'));
    const task=page.locator('.cm-live-task-box[aria-checked=false]').first();
    await task.click();
    const taskDone=fixture.replace('- [ ] 待完成任务','- [x] 待完成任务');
    assert.equal(await getText(),taskDone);
    await page.evaluate(()=>editor.undo());
    assert.equal(await getText(),fixture);
    await page.evaluate(()=>editor.redo());
    assert.equal(await getText(),taskDone);
    await page.evaluate(()=>editor.undo());
    assert.equal(await getText(),fixture);
    await goto(lineOf('无序条目')-1);
    await page.keyboard.press('ArrowDown');
    assert.equal(await rawLine(lineOf('无序条目')),'- 无序条目');
    await page.keyboard.press('End');
    await page.keyboard.insertText('追加');
    assert.equal(await getText(),fixture.replace('- 无序条目','- 无序条目追加'));
    await page.evaluate(()=>editor.undo());
    assert.equal(await getText(),fixture);
    await goto(1);
    await page.locator('.cm-live-bullet').first().click();
    assert.equal(await rawLine(lineOf('无序条目')),'- 无序条目');

    // Rich block widgets use the real shared renderer, including KaTeX,
    // Mermaid, table, local image and explicit attachment. No source rewrite.
    await goto(1);
    await ready('math-inline');
    await page.locator('.cm-live-code-body').first().waitFor({state:'visible'});
    assert.equal(await page.locator('.cm-live-code-language').textContent(),'js');
    assert.equal(await page.locator('.cm-live-code-body').first().innerText(),'const answer = 42;');
    await ready('table');
    assert.equal(await rich('table').locator('td').first().textContent(),'x');
    await goto(lineOf('中文输入'));
    await ready('math-block');
    await ready('mermaid');
    await ready('image-block');
    await ready('attachment-block');
    assert.equal(await rich('image-block').locator('img').count(),1);
    assert.equal(await rich('attachment-block').locator('a.mds-attachment').count(),1);
    assert.equal(await getText(),fixture);

    // Enter table using the actual widget, edit a cell's source, leave and
    // rerender; Undo/Redo correct both canonical text and rendered result.
    await rich('table').locator('.cm-live-edit-block').click();
    assert.equal((await page.evaluate(()=>selections.at(-1))).line,lineOf('| A | B |'));
    assert.equal(await rawLine(lineOf('| A | B |')),'| A | B |');
    await goto(lineOf('| x | y |'));
    await page.keyboard.press('Home');
    await page.keyboard.press('Shift+End');
    assert.equal(await page.evaluate(()=>editor.insertText('| revised | y |')),true);
    const tableChanged=fixture.replace('| x | y |','| revised | y |');
    assert.equal(await getText(),tableChanged);
    await goto(1);
    await ready('table');
    assert.equal(await rich('table').locator('td').first().textContent(),'revised');
    await page.evaluate(()=>editor.undo());
    assert.equal(await getText(),fixture);
    await goto(1);
    await ready('table');
    assert.equal(await rich('table').locator('td').first().textContent(),'x');

    // Source code itself receives native language parser highlighting.
    const codeLine=lineOf('const answer');
    await goto(codeLine);
    assert.equal(await rawLine(codeLine),'const answer = 42;');
    const keyword=await page.evaluate(line=>{
      const at=view.domAtPos(view.state.doc.line(line).from);
      const dom=at.node.nodeType===Node.TEXT_NODE?at.node.parentElement:at.node;
      return [...dom.closest('.cm-line').querySelectorAll('span')].map(e=>({text:e.textContent,color:getComputedStyle(e).color}));
    },codeLine);
    assert(keyword.some(x=>x.text==='const'&&x.color!=='rgb(32, 33, 36)'),JSON.stringify(keyword));
    await goto(codeLine-2);
    await page.keyboard.press('ArrowDown');
    assert.equal((await page.evaluate(()=>selections.at(-1))).line,codeLine);
    assert.equal(await rich('fenced-code').count(),0,'code remains native on entering');
    await goto(codeLine+2);
    await page.keyboard.press('ArrowUp');
    assert.equal((await page.evaluate(()=>selections.at(-1))).line,codeLine);
    assert.equal(await rawLine(codeLine+1),'','ArrowUp skips structural closing fence');
    await goto(codeLine-2);
    await page.keyboard.press('ArrowRight');
    assert.equal(await rawLine(codeLine-1),'js','ArrowRight skips structural opening fence');
    await goto(codeLine-2);
    // A cross-boundary selection copies exact canonical bytes without
    // exposing fence text. A partial Delete must not orphan a delimiter.
    await page.keyboard.press('Shift+ArrowDown');
    await page.keyboard.press('Shift+End');
    const selectedRange=await selection();
    const selectedSource=fixture.slice(selectedRange.from,selectedRange.to);
    assert(selectedSource.includes('```js')&&selectedSource.includes('const answer'));
    assert.equal(await rawLine(codeLine-1),'js');
    await page.keyboard.press('Control+c');
    assert.equal(await page.evaluate(()=>copied), selectedSource);
    await page.keyboard.press('Delete');
    assert.equal(await getText(),fixture,'partial deletion cannot orphan a fence');
    const wholeCode=fixture.indexOf('```js'),wholeEnd=fixture.indexOf('```',wholeCode+3)+3;
    await page.evaluate(({from,to})=>view.dispatch({selection:{anchor:from,head:to}}),{from:wholeCode,to:wholeEnd});
    await page.keyboard.press('Delete');
    assert.equal(await getText(),fixture.slice(0,wholeCode)+fixture.slice(wholeEnd),'whole code block deletion');
    await page.evaluate(()=>editor.undo());
    assert.equal(await getText(),fixture);
    await goto(1);

    // The inline formula widget activates only its source span, not a contenteditable
    // HTML surface. A full-document selection/copy uses only original text.
    await rich('math-inline').click();
    assert.equal(await rawLine(3),'正文 斜体 与 code，公式 $x^2$。');
    await page.keyboard.press('Control+a');
    assert.equal(await rawLine(1),'# 标题 **加粗** ##');
    assert.equal(await rich('table').count(),0);
    assert.equal(await rich('mermaid').count(),0);
    await page.keyboard.press('Control+c');
    assert.equal(await page.evaluate(()=>copied),fixture);
    await page.keyboard.press('Backspace');
    assert.equal(await getText(),'');
    await page.evaluate(()=>editor.undo());
    assert.equal(await getText(),fixture);

    // Composition locks mode switching, tab capture and insertion until the
    // native candidate is committed; no intermediate publication.
    await reset();
    const client=await page.context().newCDPSession(page);
    await client.send('Input.imeSetComposition',{text:'zhong',selectionStart:5,selectionEnd:5});
    const intermediate=fixture.replace('中文输入','zhong中文输入');
    assert.equal(await getText(),intermediate);
    assert.deepEqual(await edits(),[]);
    assert.equal(await setLive(false),false);
    assert.equal(await page.evaluate(()=>editor.captureState()),null);
    assert.equal(await page.evaluate(()=>editor.insertText('bad')),false);
    await client.send('Input.insertText',{text:'中'});
    await page.waitForTimeout(150);
    const committed=fixture.replace('中文输入','中中文输入');
    assert.equal(await getText(),committed);
    assert.deepEqual(await edits(),[committed]);
    assert.equal(await setLive(false),true);
    await page.evaluate(()=>editor.undo());
    assert.equal(await getText(),fixture);
    await setLive(true);

    // Per-tab history and selection are independent; a global view choice
    // remains global. Programmatic switching never emits a user change.
    await reset('## Alpha\n\nfirst',3);
    await page.keyboard.press('End');
    await page.evaluate(()=>editor.insertText(' A',{selectInserted:true}));
    const selA=await selection();
    await page.evaluate(()=>{window.a=editor.captureState();editor.setText('## Beta\n\nsecond');editor.gotoLine(3);changes.length=0;});
    assert.deepEqual(await edits(),[]);
    await page.keyboard.press('End');
    await page.evaluate(()=>editor.insertText(' B',{selectInserted:true}));
    const selB=await selection();
    await page.evaluate(()=>{window.b=editor.captureState();changes.length=0;editor.setLiveEdit(false);});
    assert.equal(await page.evaluate(()=>editor.restoreState(a)),true);
    assert.equal(await getText(),'## Alpha\n\nfirst A');
    assert.deepEqual(await selection(),selA);
    assert.equal(await page.evaluate(()=>editor.isLiveEdit()),false);
    assert.deepEqual(await edits(),[]);
    await page.evaluate(()=>editor.undo());
    assert.equal(await getText(),'## Alpha\n\nfirst');
    await page.evaluate(()=>editor.redo());
    assert.equal(await getText(),'## Alpha\n\nfirst A');
    await page.evaluate(()=>{changes.length=0;editor.setLiveEdit(true);editor.restoreState(b);});
    assert.equal(await getText(),'## Beta\n\nsecond B');
    assert.deepEqual(await selection(),selB);
    assert.equal(await page.evaluate(()=>editor.isLiveEdit()),true);
    assert.deepEqual(await edits(),[]);
    await page.evaluate(()=>editor.undo());
    assert.equal(await getText(),'## Beta\n\nsecond');

    // Same-file programmatic replacement stays quiet and is undoable.
    await reset('## 新文件\n\n正文',3);
    assert.equal(await page.evaluate(()=>editor.undo()),false);
    await page.evaluate(()=>editor.setText('## 新文件\n\n修订',{preserveHistory:true}));
    assert.equal(await getText(),'## 新文件\n\n修订');
    assert.deepEqual(await edits(),[]);
    await page.evaluate(()=>editor.undo());
    assert.equal(await getText(),'## 新文件\n\n正文');

    // Drop coordinates select the target line through CM (not DOM text).
    const targetRect=await page.locator('.cm-line').last().boundingBox();
    assert.equal(await page.evaluate(({x,y})=>editor.moveCursorToPoint(x,y),{x:targetRect.x+8,y:targetRect.y+8}),true);
    assert.equal((await page.evaluate(()=>selections.at(-1))).line,3);
    await reset(fixture,1);

    // Hidden source delimiters remain searchable.
    await page.evaluate(()=>editor.find());
    const search=page.locator('.cm-search input[name=search]');
    await search.fill('**');
    await page.locator('.cm-search button[name=next]').click();
    assert.equal(await rawLine(1),'标题 **加粗**');
    await page.keyboard.press('Escape');
    assert.equal(await getText(),fixture);
    assert.deepEqual(await edits(),[]);

    // A delayed image resolver from an old tab must never replace the new
    // document's DOM, nor trigger a dirty edit. SaveAs can invalidate widgets.
    await page.evaluate(()=>{assetScope='old';assetDelay=true;editor.setText('![old](old.png)\n\nother');editor.gotoLine(3);changes.length=0;});
    await page.waitForFunction(()=>assetWaiters.length>0);
    await page.evaluate(()=>{window.old=editor.captureState();assetScope='new';editor.setText('# New tab\n\nNo media');editor.gotoLine(3);assetDelay=false;for(const resolve of assetWaiters.splice(0))resolve();});
    await page.waitForTimeout(180);
    assert.equal(await getText(),'# New tab\n\nNo media');
    assert.equal(await page.locator('.cm-live-rich-block img').count(),0);
    assert.deepEqual(await edits(),[]);
    await page.evaluate(()=>{assetScope='restore';editor.restoreState(old);});
    await ready('image-block');
    const callsBeforeRefresh=await page.evaluate(()=>assetCalls.length);
    await page.evaluate(()=>{assetScope='save-as';editor.refreshLiveEdit();});
    await page.waitForFunction(n=>assetCalls.length>n,callsBeforeRefresh);
    await ready('image-block');
    // A widget retained by an external reference must release its decoded
    // resource when it leaves the editor, not merely disappear visually.
    await page.evaluate(()=>{window.retainedImage=document.querySelector('.cm-live-rich-block img');});
    await reset('Before ![tiny](images/a.png) and [doc](attachment:assets/doc.pdf) after.\n\n![clip](video:assets/clip.webm)\n\nCurrent line',5);
    assert.equal(await page.evaluate(()=>retainedImage.getAttribute('src')),null);
    await ready('image-inline');
    await ready('attachment-inline');
    const video=rich('video-block').locator('video');
    await video.waitFor({timeout:12000});
    assert.equal(await video.evaluate(v=>v.controls&&!v.autoplay&&v.paused),true);
    await rich('attachment-inline').locator('a.mds-attachment').click();
    await page.waitForFunction(()=>saves.length===1);
    assert.equal(await page.evaluate(()=>saves[0]),'assets/doc.pdf');
    assert.equal(await rich('attachment-inline').count(),1);
    // A video control click must not replace the widget with editable source.
    await video.click({position:{x:10,y:10}});
    assert.equal(await video.count(),1);
    await page.evaluate(()=>{window.retainedVideo=document.querySelector('video');window.retainedAttachment=document.querySelector('a.mds-attachment');});
    await goto(3); // Video source is now active, removing the media widget.
    assert.equal(await video.count(),0);
    assert.equal(await rawLine(3),'![clip](video:assets/clip.webm)');
    assert.equal(await page.evaluate(()=>retainedVideo.paused&&retainedVideo.getAttribute('src')==null),true);
    await reset('another tab');
    assert.equal(await page.evaluate(()=>retainedAttachment.getAttribute('href')),null);
    assert.deepEqual(await edits(),[]);

    // Reference-dependent table and unclosed fence remain source rather than
    // rendering a misleading fragment. This also avoids swallowing new input.
    const ambiguous='| A | B |\n| - | - |\n| [ref][id] | x |\n\n[id]: /target\n\n```mermaid\nflowchart TD\n A-->B\n\nlast';
    await reset(ambiguous,11);
    assert.equal(await rich('table').count(),0);
    assert.equal(await rich('mermaid').count(),0);
    assert.equal(await getText(),ambiguous);

    // Narrow view and long unbroken source wrap; large documents virtualize
    // rich block DOM and preserve the source through repeated edits.
    await page.setViewportSize({width:390,height:760});
    await reset('# 长标题\n\n'+ '非常长的文本'.repeat(80)+'\n\n```\n'+'abc123'.repeat(180)+'\n```\n\n当前编辑',9);
    await page.waitForTimeout(100);
    const width=await page.locator('.cm-scroller').evaluate(e=>({client:e.clientWidth,scroll:e.scrollWidth}));
    assert(width.scroll<=width.client+3,JSON.stringify(width));
    const large=Array.from({length:1600},(_,i)=>`## 段落 ${i}\n\n内容 **粗体** ${i}\n`+(i%10?'':'\n| A | B |\n| --- | --- |\n| x | y |\n')).join('\n');
    await reset(large,3000);
    assert.equal(await getText(),large);
    await goto(1);
    await ready('table');
    const linesRendered=await page.locator('.cm-line').count();
    const blocksRendered=await page.locator('.cm-live-rich-block').count();
    assert(linesRendered<2000&&blocksRendered>0&&blocksRendered<80,JSON.stringify({linesRendered,blocksRendered}));
    await goto(3000);
    const latency=await page.evaluate(()=>{const start=performance.now();editor.insertText('测');return performance.now()-start;});
    assert(latency<1500,'Unexpectedly slow editor update: '+latency.toFixed(1)+' ms');
    await page.evaluate(()=>editor.undo());
    assert.equal(await getText(),large);
    assert.equal(errors.length,0,errors.join('\n'));
    await page.evaluate(()=>editor.destroy());
    assert.equal(await page.locator('.cm-editor').count(),0);
    console.log('PASS live rich editor browser regression; large document edit latency '+latency.toFixed(1)+' ms, rendered '+linesRendered+' lines / '+blocksRendered+' rich blocks (synthetic Cloud Chromium)');
  }finally{await browser.close();}
}
main().catch(error=>{console.error(error);process.exitCode=1});
