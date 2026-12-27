'use strict';
// Desktop menu commands use editor.undo/redo and captureState, while the
// Chromium input also has native keyboard history. Exercise both routes.
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright-core');
const { build } = require('esbuild');
const { applyCodeMirrorPatch } = require('../scripts/patch-codemirror.cjs');

async function main() {
  const root = path.resolve(__dirname, '..');
  applyCodeMirrorPatch(root);
  const bundle = await build({
    stdin: {
      contents: "import './src/renderer/app.css';" +
        "import {createEditor} from './src/renderer/editor.js';" +
        "window.changes=[];window.editor=createEditor(document.getElementById('editor')," +
        "{liveEdit:true,onChange:text=>changes.push(text)});",
      resolveDir: root,
    },
    bundle:true, write:false, outdir:'table-composition-test', format:'iife', logLevel:'silent',
    loader:{'.woff':'dataurl','.woff2':'dataurl','.ttf':'dataurl'},
  });
  const browser = await chromium.launch({
    executablePath:process.env.QA_CHROMIUM_EXE || chromium.executablePath(),
    headless:true, args:['--disable-gpu'],
  });
  try {
    const page = await browser.newPage({viewport:{width:640,height:840}, offline:true});
    page.setDefaultTimeout(4000);
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.setContent('<!doctype html><input id="other"><div id="workspace"><div id="editor" style="height:760px;width:100%"></div></div>');
    await page.addStyleTag({content:bundle.outputFiles.find(f=>f.path.endsWith('.css')).text});
    await page.addScriptTag({content:bundle.outputFiles.find(f=>f.path.endsWith('.js')).text});
    const cdp = await page.context().newCDPSession(page);
    const cell = page.locator('[data-cell-row="1"][data-cell-column="1"]');
    const input = page.locator('.cm-live-cell-input:focus');
    const start = text => cdp.send('Input.imeSetComposition',{text,selectionStart:text.length,selectionEnd:text.length});
    const commit = text => cdp.send('Input.insertText',{text});
    const select = (start,end=start,direction='forward') =>
      input.evaluate((el,args)=>el.setSelectionRange(...args),[start,end,direction]);
    const selection = () => input.evaluate(el=>[el.selectionStart,el.selectionEnd,el.selectionDirection]);
    const capture = () => page.evaluate(()=>!!editor.captureState(true));
    const source = () => page.evaluate(()=>editor.getText());
    const menu = action => page.evaluate(action=>editor[action](),action);
    const original = '测试连续中文输入、格内撤销与复制粘贴后的选区恢复。'.repeat(4);
    const doc = '# 示例\n\n| 名称 | 内容 | 状态 |\n| --- | --- | --- |\n| 甲 | '+original+' | 草稿 |\n\n尾行';
    await page.evaluate(doc=>{editor.setText(doc);editor.gotoLine(1)},doc);
    await page.locator('#other').focus();
    await page.keyboard.insertText('保留之前的输入');
    await cell.waitFor();
    const geometry = await cell.boundingBox();
    // Click in a wrapped line, then click the same point again. The second
    // click must never re-open the field with the whole cell selected.
    const hit = await cell.evaluate(td=>{
      const range=document.createRange();
      range.setStart(td.firstChild,50);range.setEnd(td.firstChild,51);
      const r=range.getBoundingClientRect();
      return {x:r.left+1,y:r.top+r.height/2};
    });
    for (let i=0;i<2;i++) {
      await page.mouse.click(hit.x,hit.y);
      assert.deepEqual((await selection()).slice(0,2),[50,50]);
    }
    await page.keyboard.press('Control+z');
    assert.equal(await page.locator('#other').inputValue(),'保留之前的输入');
    await select(11);
    await start('ceshi');
    assert.equal(await capture(),false,'a candidate must remain private');
    await commit('测试');
    await start('nihao');
    await commit('你好');
    const first=original.slice(0,11)+'测试'+original.slice(11);
    assert.equal(await input.inputValue(),original.slice(0,11)+'测试你好'+original.slice(11));
    await start('hao');await start(''); // Cancel the current candidate.
    await menu('undo');
    assert.deepEqual(await selection(),[15,15,'forward']);
    await page.keyboard.press('Control+z');
    assert.equal(await input.inputValue(),first);
    assert.deepEqual(await selection(),[13,13,'forward']);
    await menu('undo');
    assert.equal(await input.inputValue(),original);
    assert.deepEqual(await selection(),[11,11,'forward']);
    await menu('undo');
    assert.equal(await page.locator('#other').inputValue(),'保留之前的输入');
    assert.equal(await source(),doc);
    await menu('redo');
    assert.equal(await input.inputValue(),first);
    await menu('undo');
    await select(10,13,'backward');
    await start('ceshi');await commit('测试');
    await menu('undo');
    assert.equal(await input.inputValue(),original);
    assert.deepEqual(await selection(),[10,13,'backward']);
    assert.deepEqual(await page.evaluate(()=>changes),[]);
    console.log('PASS native and desktop menu history restore caret and backward selection');

    assert.equal(await input.evaluate(el=>el.localName),'textarea');
    const active = await cell.boundingBox();
    for (const key of ['x','y','width','height']) assert.ok(Math.abs(active[key]-geometry[key])<=1,key+' changed');
    const rejected = await input.evaluate(el=>{
      const event=new InputEvent('beforeinput',{inputType:'insertLineBreak',bubbles:true,cancelable:true});
      return !el.dispatchEvent(event);
    });
    assert(rejected);
    assert.equal(await input.inputValue(),original);
    await select(11);
    await start('ceshi');
    await page.evaluate(()=>document.addEventListener('compositionend',()=>{
      queueMicrotask(()=>{window.saved=!!editor.captureState(true)});
    },{once:true}));
    await commit('测试');
    assert(await page.evaluate(()=>window.saved),'immediate save after conversion');
    assert.equal(await source(),doc.replace(original,first));
    assert.deepEqual(await selection(),[13,13,'forward']);
    assert.equal(await capture(),true);
    await page.keyboard.insertText('改');
    assert.equal(await input.inputValue(),first.slice(0,13)+'改'+first.slice(13));
    await input.press('Escape');
    await menu('undo');assert.equal(await source(),doc);
    await menu('redo');assert.equal(await source(),doc.replace(original,first));
    console.log('PASS wrapped cell geometry, immediate save, resumed typing and document history');

    await cell.click();
    await select(3);
    await start('nihao');
    await page.evaluate(()=>document.addEventListener('compositionend',event=>{
      const el=event.target;
      queueMicrotask(()=>el.dispatchEvent(new KeyboardEvent('keydown',{key:'Tab',bubbles:true,cancelable:true})));
    },{once:true}));
    await commit('你好');
    assert.equal(await input.inputValue(),'草稿');
    assert.equal(await source(),doc.replace(original,first.slice(0,3)+'你好'+first.slice(3)));
    assert.deepEqual(errors,[]);
    console.log('PASS Tab immediately after composition commits once and edits the next cell');

    await input.press('Escape');
    const longDoc = ['# 表格','','| 版本 | 说明 | 状态 |','| --- | --- | --- |',
      ...Array.from({length:200},(_,i)=>'| '+i+' | 测试中文 | 草稿 |'),'','结尾'].join('\n');
    await page.evaluate(text=>{editor.setText(text);editor.gotoLine(1)},longDoc);
    const tail=page.locator('[data-cell-row="198"][data-cell-column="1"]');
    await tail.click();await select(2);
    await start('nihao');await commit('你好');
    const y=(await tail.boundingBox()).y;
    assert(await capture());
    assert.deepEqual(await selection(),[4,4,'forward']);
    assert.equal(await source(),longDoc.replace('| 197 | 测试中文 |','| 197 | 测试你好中文 |'));
    await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
    assert(Math.abs((await tail.boundingBox()).y-y)<=1,'saving a tall table should preserve row position');
    assert.deepEqual(errors,[]);
    console.log('PASS long table save retains the row position and caret');
    await cdp.detach();
  } finally { await browser.close(); }
}

main().catch(e=>{console.error(e);process.exitCode=1;});
