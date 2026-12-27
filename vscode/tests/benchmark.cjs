'use strict';
// node tests/benchmark.cjs [project root or extracted VSIX directory] [--baseline]
// Uses the actual compiled provider + webview, a memory-only TextDocument and
// headless Chrome. Timings exclude native VS Code, physical IME and disk I/O.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { chromium } = require('playwright-core');
const base = path.resolve(process.argv.slice(2).find(arg=>arg!=='--baseline') || path.join(__dirname, '..'));
const root = fs.existsSync(path.join(base, 'extension/dist')) ? path.join(base, 'extension') : base;
const exe = [process.env.QA_CHROMIUM_EXE,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  chromium.executablePath()].find(p => p && fs.existsSync(p));

const sample = Array.from({length: 360}, (_, i) => [
  '## ' + (i + 1) + ' 窗口可见性切换', '',
  '在**双栏布局**和 `WindowManager` 回调中记录窗口状态，比较首次启动与恢复时的行为。', '',
  '- [x] 注册监听并更新当前窗口的焦点状态',
  '- [ ] 使用测试窗口重复打开和关闭，确认通知次数。', '',
  '```cpp', 'void UpdateWindow(int id) {', '    auto window = GetWindow(id);',
  '    if (window && window->IsVisible()) {', '        window->RequestFocus();',
  '    }', '}', '```', '',
  '| 场景 | 结果 |', '| --- | --- |', '| 启动 | 通过 |', '| 切换 | 通过 |', ''
].join('\n')).join('\n') + [
  '', '## 实测', '', '| 测试项 | 状态 |', '| --- | --- |', '| 长文输入 | 待测 |', '',
  '```mermaid', 'flowchart LR', '  A[启动] --> B[测试]', '```', '',
  '```cpp', 'int sampleCount = 0; // 测试记录', '```', '', '文档结束'
].join('\n');

// Only implement the provider APIs used for in-memory editing of LF text.
async function connect(page) {
  let provider, receive, changed;
  const doc = {uri:{scheme:'untitled', path:'benchmark.md'}, version:1, eol:1,
    text:sample, getText(){return this.text}};
  const api = {
    Uri:{joinPath:path.join}, EndOfLine:{LF:1, CRLF:2}, ViewColumn:{Active:-1, Beside:-2},
    Range:class {constructor(a,b,c,d){this.start=[a,b];this.end=[c,d]}},
    WorkspaceEdit:class {replace(uri,range,insert){Object.assign(this,{range,insert})}},
    window:{ registerCustomEditorProvider(id,p){provider=p} }, commands:{registerCommand(){}},
    workspace:{
      onDidChangeTextDocument(fn){changed=fn}, onDidSaveTextDocument(){},
      async applyEdit({range,insert}) {
        function offset([line,col]) {
          let n=0;
          for(let i=0;i<line;i++) n=doc.text.indexOf('\n',n)+1;
          return n+col;
        }
        doc.text=doc.text.slice(0,offset(range.start))+insert+doc.text.slice(offset(range.end));
        doc.version++;doc.isDirty=true;
        changed({document:doc,contentChanges:[{text:insert}]});
        return true;
      }
    }
  };
  const load=Module._load;
  Module._load=function(id,...args){return id==='vscode'?api:load.call(this,id,...args)};
  try {require(path.join(root,'dist/extension.cjs')).activate({extensionUri:root,subscriptions:[]})}
  finally {Module._load=load}
  const origin='http://mds.test';
  const webview={
    cspSource:origin, asWebviewUri:file=>origin+'/'+path.basename(file),
    onDidReceiveMessage(fn){receive=fn},
    postMessage:msg=>page.evaluate(m=>window.postMessage(m,'*'),msg)
  };
  provider.resolveCustomTextEditor(doc,{active:true,onDidDispose(){},webview});
  await page.exposeFunction('sendToProvider',msg=>receive(msg));
  await page.addInitScript(()=>{window.acquireVsCodeApi=()=>({postMessage:window.sendToProvider})});
  await page.route('**/*', route=>{
    const url=route.request().url();
    if(url===origin+'/')return route.fulfill({contentType:'text/html; charset=utf-8',body:webview.html});
    if(url===origin+'/editor.css'||url===origin+'/editor.js')
      return route.fulfill({path:path.join(root,'dist',path.basename(url))});
    return route.abort();
  });
  await page.goto(origin+'/');
  return doc;
}

function summary(ms) {
  const values=ms.sort((a,b)=>a-b);
  const percentile=q=>Number(values[Math.ceil(q*values.length)-1].toFixed(2));
  return {n:ms.length,medianMs:percentile(.5),p95Ms:percentile(.95)};
}

async function run(page) {
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  const doc=await connect(page);
  const synced=()=>page.waitForSelector('#mds-editor[data-mode="live"][data-sync-state="synced"]');
  const exact=async expected=>{
    await synced();
    assert.ok(doc.text===expected,'Markdown mismatch after revision '+doc.version);
    assert.ok(await page.locator('.cm-scroller').evaluate(el=>el.scrollTop>el.scrollHeight/2),'jumped to top');
  };
  await synced();
  await page.keyboard.press('Control+End');
  const code=page.locator('.cm-live-code-body').filter({hasText:'sampleCount'});
  await code.waitFor();
  const chart=page.locator('.cm-live-rich-block[data-kind="mermaid"]');
  await chart.locator('svg').waitFor();
  const position=page.locator('#mds-position');
  const codeLine=sample.split('\n').findIndex(row=>row.startsWith('int sampleCount'))+1;
  const focusCode=async()=>{
    await code.scrollIntoViewIfNeeded();
    const position=await code.evaluate(el=>{
      const walker=document.createTreeWalker(el,NodeFilter.SHOW_TEXT);
      let col=10,node;
      while(node=walker.nextNode()) {
        if(node.length<col){col-=node.length;continue}
        const range=document.createRange();
        range.setStart(node,col);range.collapse(true);
        const glyph=range.getBoundingClientRect(),row=el.getBoundingClientRect();
        return {x:glyph.left-row.left+.15,y:glyph.top-row.top+glyph.height/2};
      }
      throw Error('Missing code glyph');
    });
    await code.click({position});
  };
  await focusCode();
  const clicked=await position.textContent();
  // 0.1.0 maps clicks below tables and diagrams to later lines. Record that
  // defect, then use the same keyboard-only setup on both builds for timing.
  await page.keyboard.press('Control+End');
  for(let i=0;i<'文档结束'.length+2;i++)await page.keyboard.press('ArrowLeft');
  const here=await position.textContent();
  assert.ok(here.startsWith('Ln '+codeLine+','),here);
  for(let i=0;i<4;i++)await page.keyboard.press(i%2?'ArrowRight':'ArrowLeft');

  // Measure in the page from the native event to the editor's position DOM
  // update. This includes synchronous CM work, excludes browser paint and RPC.
  await page.evaluate(()=>{
    let start;
    window.times={move:[],input:[]};
    for(const type of ['keydown','beforeinput'])document.addEventListener(type,e=>{
      const kind=e.type==='beforeinput'?'input':e.key.startsWith('Arrow')?'move':null;
      if(kind)start={kind,time:performance.now()};
    },true);
    new MutationObserver(()=>{
      if(start)window.times[start.kind].push(performance.now()-start.time);
      start=null;
    }).observe(document.querySelector('#mds-position'),{childList:true,characterData:true,subtree:true});
  });
  for(let i=0;i<40;i++)await page.keyboard.press(i%2?'ArrowRight':'ArrowLeft');
  assert.equal(await position.textContent(),here);
  const input='连续输入代码块并核验内容 abcdefghijklmnopqrstuvwxyz0123456789';
  for(const char of input)await page.keyboard.insertText(char);
  let expected=sample.replace('测试记录','测试记录'+input);
  await exact(expected);
  const times=await page.evaluate(()=>window.times);
  assert.equal(times.move.length,40);
  assert.equal(times.input.length,input.length);

  await page.locator('[data-cell-row="1"][data-cell-column="1"]').filter({hasText:'待测'}).click();
  const cell=page.locator('.cm-live-cell-input');
  await cell.fill('已验证');
  await cell.press('Enter');
  expected=expected.replace('待测','已验证');
  await exact(expected);
  await chart.locator('.cm-live-edit-block').click();
  await page.keyboard.press('Home');
  await page.keyboard.insertText('%% 测试流程图\n');
  expected=expected.replace('flowchart LR','%% 测试流程图\nflowchart LR');
  await exact(expected);
  await focusCode();
  await chart.locator('svg').waitFor();
  const frames=await page.locator('.cm-scroller').evaluate(async el=>{
    const frame=()=>new Promise(resolve=>requestAnimationFrame(resolve));
    const initial=el.scrollTop;
    let prev=await frame();
    const times=[];
    for(let i=0;i<40;i++){
      el.scrollTop-=320;
      const now=await frame();times.push(now-prev);prev=now;
    }
    if(el.scrollTop>=initial-1000)throw Error('Scroller did not move');
    return times;
  });
  await exact(expected);
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({
    version:require(path.join(root,'package.json')).version, browser:page.context().browser().version(),
    chars:sample.length, lines:sample.split('\n').length, codeLine, clicked, move:summary(times.move), input:summary(times.input),
    scrollFrame:summary(frames), exactCodeTableMermaid:true
  }));
  if(!process.argv.includes('--baseline'))assert.equal(clicked,'Ln '+codeLine+', Col 11','Wrong code click');
}

(async()=>{
  if(!exe)throw Error('Set QA_CHROMIUM_EXE to your Chromium executable');
  const browser=await chromium.launch({executablePath:exe,headless:true});
  try {await run(await browser.newPage({viewport:{width:1100,height:920}}))}
  finally {await browser.close()}
})().catch(error=>{console.error(error);process.exitCode=1});
