'use strict';
// Cloud synthetic real-Chromium direct complex block editing regression.
const assert=require('node:assert/strict');
const path=require('node:path');
const {chromium}=require('playwright-core');
const {build}=require('esbuild');
const {applyCodeMirrorPatch}=require('../scripts/patch-codemirror.cjs');

const tableText=[
  '# 直接编辑',
  '',
  '|  A😀  | B |',
  '| :--- | ---: |',
  '|  x  | y\\|z |',
  '|    | `code\\|pipe` |',
  '',
  '结束',
].join('\n');

async function main(){
  const root=path.resolve(__dirname,'..');
  applyCodeMirrorPatch(root);
  const bundle=await build({stdin:{
    contents:`import {createEditor} from './src/renderer/editor.js';
      import {EditorView} from '@codemirror/view';
      window.changes=[];window.positions=[];
      window.editor=createEditor(document.getElementById('editor'),{liveEdit:true,
        onChange:t=>changes.push(t),onSelectionChange:(...p)=>positions.push(p)});
      window.view=EditorView.findFromDOM(document.querySelector('.cm-editor'));`,
    resolveDir:root,
  },bundle:true,write:false,outdir:'direct-test-bundle',format:'iife',logLevel:'silent',
    loader:{'.woff':'dataurl','.woff2':'dataurl','.ttf':'dataurl'}});
  const browser=await chromium.launch({
    executablePath:process.env.QA_CHROMIUM_EXE||chromium.executablePath(),
    headless:true,args:['--disable-gpu'],
  });
  const errors=[];
  try{
    const page=await browser.newPage({viewport:{width:1100,height:850}});
    page.on('pageerror',e=>errors.push(e.stack||String(e)));
    page.on('console',m=>{if(m.type()==='error')errors.push(m.text())});
    await page.setContent('<!doctype html><style>body{margin:0}#editor{height:100vh;width:100vw}</style><div id="editor"></div>');
    await page.addStyleTag({content:bundle.outputFiles.find(f=>f.path.endsWith('.css')).text});
    await page.addScriptTag({content:bundle.outputFiles.find(f=>f.path.endsWith('.js')).text});
    const input=page.locator('.cm-live-cell-input');
    const table=page.locator('[data-kind=table].cm-live-rich-block');
    const cell=(r,c)=>table.locator(`[data-cell-row="${r}"][data-cell-column="${c}"]`);
    const getText=()=>page.evaluate(()=>editor.getText());
    const edits=()=>page.evaluate(()=>changes.slice());
    const goto=n=>page.evaluate(n=>editor.gotoLine(n),n);
    const reset=async(text=tableText,line=1)=>{
      await page.evaluate(({text,line})=>{editor.setText(text);editor.gotoLine(line);changes.length=0},{text,line});
      await page.waitForTimeout(40);
    };
    const ready=()=>page.locator('[data-table-editing=direct]').first().waitFor();
    const open=async(r,c)=>{await cell(r,c).click();await input.waitFor({state:'visible'});};
    const active=()=>page.evaluate(()=>({row:document.activeElement.parentElement?.dataset.cellRow,
      col:document.activeElement.parentElement?.dataset.cellColumn,value:document.activeElement.value}));
    const pending=()=>page.evaluate(()=>editor.isInputPending());

    // Rendered HTML and source geometry agree; editing only one cell never
    // reserializes the table. Commit, navigation and native CM history.
    await reset();await ready();
    assert.equal(await cell(1,1).textContent(),'y|z');
    await open(1,0);assert.equal(await input.inputValue(),'x');
    await input.fill('内容😀');assert.equal(await pending(),true);
    assert.equal(await getText(),tableText);assert.deepEqual(await edits(),[]);
    await page.keyboard.press('Tab');await input.waitFor();
    const first=tableText.replace('|  x  |','|  内容😀  |');
    assert.equal(await getText(),first);
    assert.deepEqual(await active(),{row:'1',col:'1',value:'y\\|z'});
    await input.fill('escaped\\|value');await page.keyboard.press('Enter');await input.waitFor();
    const second=first.replace('y\\|z','escaped\\|value');
    assert.equal(await getText(),second);
    assert.deepEqual(await active(),{row:'2',col:'1',value:'`code\\|pipe`'});
    await page.keyboard.press('Shift+Tab');await input.waitFor();
    assert.deepEqual(await active(),{row:'2',col:'0',value:''});
    await input.fill('空格');await page.keyboard.press('Tab');await input.waitFor();
    const third=second.replace('|    |','|  空格  |');
    assert.equal(await getText(),third);
    await input.fill('discarded');await page.keyboard.press('Escape');
    assert.equal(await input.count(),0);
    assert.equal(await getText(),third);assert.equal(await pending(),false);
    assert.deepEqual(await edits(),[first,second,third]);
    for(const expected of [second,first,tableText]){
      await page.evaluate(()=>editor.undo());
      assert.equal(await getText(),expected);
    }
    for(const expected of [first,second,third]){
      await page.evaluate(()=>editor.redo());
      assert.equal(await getText(),expected);
    }

    // Clicking another cell is a deliberate commit and retarget, not a
    // source caret move or second accidental transaction.
    await reset();await ready();await open(1,0);await input.fill('mouse');
    await cell(0,1).click();await input.waitFor();
    assert.equal(await getText(),tableText.replace('|  x  |','|  mouse  |'));
    assert.deepEqual(await active(),{row:'0',col:'1',value:'B'});
    await input.fill('blur');
    await page.locator('.cm-line').first().click();
    const blurred=tableText.replace('|  x  |','|  mouse  |').replace('|  A😀  | B |','|  A😀  | blur |');
    assert.equal(await getText(),blurred);
    assert.equal(await input.count(),0);

    // Invalid separators/newline input cannot corrupt structure. Save/close/
    // mode transitions cannot discard a staged invalid cell.
    await reset();await ready();await open(1,1);
    await input.fill('bad|column');await page.keyboard.press('Enter');
    assert.match(await page.locator('.cm-live-cell-error').innerText(),/竖线/);
    assert.equal(await getText(),tableText);
    assert.equal(await page.evaluate(()=>editor.captureState()),null);
    assert.equal(await page.evaluate(()=>editor.setLiveEdit(false)),false);
    assert.equal(await page.evaluate(()=>editor.setText('other document')),false);
    assert.equal(await page.evaluate(()=>editor.isTableCellEditing()),true);
    await input.fill('safe');const pasteRejected=await input.evaluate(el=>{
      const clip=new DataTransfer();clip.setData('text/plain','first\nsecond');
      const event=new ClipboardEvent('paste',{clipboardData:clip,bubbles:true,cancelable:true});
      return !el.dispatchEvent(event)&&el.value==='safe';
    });
    assert.equal(pasteRejected,true);await page.keyboard.press('Escape');
    assert.equal(await getText(),tableText);
    assert.deepEqual(await edits(),[]);

    // Capture (as used by save/export/switch) commits once, retains the
    // original history per tab and never emits a false programmatic edit.
    await reset();await ready();await open(1,0);await input.fill('saved');
    const saved=tableText.replace('|  x  |','|  saved  |');
    await page.evaluate(()=>{window.first=editor.captureState();});
    assert.equal(await getText(),saved);
    assert.equal(await pending(),false);assert.deepEqual(await edits(),[saved]);
    await page.evaluate(()=>{window.second=editor.captureState()});
    assert.deepEqual(await edits(),[saved]);
    await page.evaluate(()=>{editor.setText('Other tab');editor.gotoLine(1);editor.insertText('B ');window.other=editor.captureState();changes.length=0;editor.restoreState(first)});
    assert.equal(await getText(),saved);
    assert.deepEqual(await edits(),[]);
    await page.evaluate(()=>editor.undo());
    assert.equal(await getText(),tableText);
    await page.evaluate(()=>editor.redo());
    assert.equal(await getText(),saved);
    await page.evaluate(()=>editor.restoreState(other));
    assert.equal(await getText(),'B Other tab');
    await page.evaluate(()=>editor.undo());
    assert.equal(await getText(),'Other tab');

    // Native Chinese IME inside the actual table input: no source update or
    // mode/tab switching until the candidate is committed and the cell saved.
    await reset();await ready();await open(1,0);await input.fill('IME');
    await page.keyboard.press('End');
    const cdp=await page.context().newCDPSession(page);
    await cdp.send('Input.imeSetComposition',{text:'zhong',selectionStart:5,selectionEnd:5});
    assert.equal(await input.inputValue(),'IMEzhong');
    assert.equal(await pending(),true);
    assert.equal(await page.evaluate(()=>editor.captureState()),null);
    assert.equal(await page.evaluate(()=>editor.setLiveEdit(false)),false);
    assert.equal(await getText(),tableText);
    await cdp.send('Input.insertText',{text:'中'});await page.waitForTimeout(80);
    assert.equal(await input.inputValue(),'IME中');
    assert.equal(await getText(),tableText);assert.deepEqual(await edits(),[]);
    await page.keyboard.press('Enter');await input.waitFor();
    const chinese=tableText.replace('|  x  |','|  IME中  |');
    assert.equal(await getText(),chinese);assert.deepEqual(await edits(),[chinese]);
    await page.keyboard.press('Escape');await cdp.detach();
    await page.evaluate(()=>editor.undo());assert.equal(await getText(),tableText);

    // Deliberate source fallback: rectangular mapping must be unambiguous.
    for(const raw of [
      'A | B\n--- | ---\nx | y',
      '| A | B |\n| --- | --- |\n| x |',
      '| A | B |\n| --- | --- |\n| x | y | z |',
      '| A | B |\n| --- | --- |\n| left'+'\\'.repeat(2)+'|right |',
    ]){
      const doc='# top\n\n'+raw+'\n\nend';
      await reset(doc);await table.waitFor();
      await page.locator('[data-table-editing=source-only]').waitFor();
      await table.locator('.cm-live-edit-block').click();
      assert.equal(await table.count(),0);
      assert.equal(await getText(),doc);assert.deepEqual(await edits(),[]);
    }

    // A scroll/viewport detachment must not discard a staged cell. Whether
    // native blur commits first or a detached draft is retained, the exact
    // edit is present when capture succeeds.
    const large=tableText+'\n\n'+Array.from({length:1600},(_,i)=>'paragraph '+i+'\n').join('\n');
    await reset(large);await ready();await open(1,0);await input.fill('retained');
    await page.evaluate(()=>{view.scrollDOM.scrollTop=view.scrollDOM.scrollHeight;});
    await page.waitForTimeout(150);
    assert.equal(await page.evaluate(()=>!!editor.captureState()),true);
    assert.equal(await getText(),large.replace('|  x  |','|  retained  |'));
    await page.evaluate(()=>editor.undo());
    assert.equal(await getText(),large);

    // Body-directed quick source entries; immediate Home/End operate on the
    // physical formula/code line, and leaving it regenerates the preview.
    const complex=[
      '# Complex',
      '',
      '```mermaid',
      'flowchart TD',
      ' A-->B',
      '```',
      '',
      '$$',
      'x=1',
      '$$',
      '',
      'inline $E=mc^2$',
      '',
      'end',
    ].join('\n');
    await reset(complex);
    const rich=kind=>page.locator(`[data-kind="${kind}"].cm-live-rich-block,[data-kind="${kind}"].cm-live-inline-rich`);
    await rich('mermaid').locator('svg').waitFor();
    await rich('mermaid').locator('.cm-live-edit-block').click();
    assert.equal((await page.evaluate(()=>positions.at(-1)))[0],4);
    await page.keyboard.press('Home');
    assert.equal((await page.evaluate(()=>positions.at(-1)))[0],4);
    assert.equal((await page.evaluate(()=>positions.at(-1)))[1],1);
    await page.keyboard.press('End');
    assert.deepEqual((await page.evaluate(()=>positions.at(-1))).slice(0,2),[4,13]);
    // Edit the body at its next line, preserving fences and other blocks.
    await goto(5);await page.keyboard.press('End');await page.keyboard.insertText(' -->C');
    const mermaidChanged=complex.replace(' A-->B',' A-->B -->C');
    assert.equal(await getText(),mermaidChanged);
    await goto(1);await rich('mermaid').locator('svg').waitFor();
    await rich('math-block').locator('.cm-live-edit-block').click();
    assert.deepEqual((await page.evaluate(()=>positions.at(-1))).slice(0,2),[9,1]);
    await page.keyboard.press('End');
    assert.deepEqual((await page.evaluate(()=>positions.at(-1))).slice(0,2),[9,4]);
    await page.keyboard.insertText('+2');
    const formulaChanged=mermaidChanged.replace('x=1','x=1+2');
    assert.equal(await getText(),formulaChanged);
    await goto(1);await rich('math-block').locator('.katex').waitFor();
    await rich('math-inline').click();
    const formulaPos=formulaChanged.indexOf('$E=mc^2$')+1;
    assert.equal((await page.evaluate(()=>editor.getSelection())).head,formulaPos);
    assert.equal(await getText(),formulaChanged);

    // Focus keyboard navigation in a narrow table remains within viewport.
    await page.setViewportSize({width:390,height:680});
    await reset(tableText);await ready();
    const lastHeader=cell(0,1);
    await lastHeader.scrollIntoViewIfNeeded();await lastHeader.hover();
    assert.equal(await lastHeader.evaluate(el=>{
      const r=el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(Math.min(innerWidth-2,Math.max(1,r.left+r.width/2)),r.top+r.height/2));
    }),true,'source edit control must not cover a direct cell');
    await lastHeader.click();await input.waitFor();
    assert.equal(await input.inputValue(),'B');await page.keyboard.press('Escape');
    await cell(0,0).focus();await page.keyboard.press('ArrowRight');
    await page.keyboard.press('F2');await input.waitFor();
    assert.deepEqual(await active(),{row:'0',col:'1',value:'B'});
    const bounds=await input.boundingBox();
    assert(bounds&&bounds.x>=0&&bounds.x+bounds.width<=391);
    await page.keyboard.press('Escape');
    assert.equal(await getText(),tableText);
    assert.deepEqual(errors,[]);
    console.log('PASS direct complex block browser regression: source-preserving table commits/navigation/IME/save/undo/fallback/virtualization and diagram/formula body shortcuts.');
  }finally{await browser.close();}
}

main().catch(error=>{console.error(error);process.exitCode=1});
