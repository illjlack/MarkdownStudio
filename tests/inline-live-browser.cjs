/* Actual Chromium native-editor regression: localized live editing, no private files.
 * QA_CHROMIUM_EXE=... node tests/inline-live-browser.cjs
 * Optional visual evidence: MDS_INLINE_SCREENSHOTS=/path (created beforehand)
 * Optional exact baseline checkout: MDS_INLINE_BASELINE=/path
 */
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs');
const {chromium}=require('playwright-core');
const {build}=require('esbuild');
const {applyCodeMirrorPatch}=require('../scripts/patch-codemirror.cjs');
const root=path.resolve(__dirname,'..');
const fixture=[
  '前缀 **粗体**，代码 `hdc list targets`，公式 $x^2$，价格 $20，后缀。',
  '下一行 `next` 和 $y+1$。',
  '',
  '嵌套 **外层 *内层* 尾部** 与 [**链接**](https://example.invalid) ~~删除线~~。',
  '',
  '双反引号 ``a`b``；相邻 **甲**`乙`$z$。',
  '',
  '转义 \\$x\\$，未闭合 $abc',
  '',
  '非法公式 $\\notARealCommand$ 仍可编辑。',
  '',
  '$$','E=mc^2','$$',
  '',
  '# 小标题 **重点** ##',
  '',
  '> 引用 *强调* 与 `quote`',
  '> 第二行 $w$。',
  '',
  '- 清单 `item` 与 **完成**',
].join('\n');
const first=fixture.split('\n')[0];
const idx=(source,token)=>{const p=source.indexOf(token);assert(p>=0,token);return p};
async function makePage(browser,sourceRoot){
  const result=await build({stdin:{contents:`import {createEditor} from './src/renderer/editor.js';
    import {EditorView} from '@codemirror/view';
    window.changes=[]; window.copied=null;
    window.editor=createEditor(document.querySelector('#editor'),{onChange:text=>changes.push(text)});
    window.view=EditorView.findFromDOM(document.querySelector('.cm-editor'));
    document.addEventListener('copy',e=>copied=e.clipboardData?.getData('text/plain'));
    `,resolveDir:sourceRoot},bundle:true,write:false,format:'iife',outdir:'inline-test',logLevel:'silent',
    loader:{'.woff':'dataurl','.woff2':'dataurl','.ttf':'dataurl'}});
  const page=await browser.newPage({viewport:{width:1366,height:960}});
  await page.setContent('<!doctype html><style>html,body{margin:0}#editor{height:100vh;width:100vw}</style><div id="editor"></div>');
  await page.addStyleTag({content:result.outputFiles.find(f=>f.path.endsWith('.css')).text});
  await page.addScriptTag({content:result.outputFiles.find(f=>f.path.endsWith('.js')).text});
  return page;
}
async function prepare(page,source=fixture,pos=1){
  await page.evaluate(({source,pos})=>{editor.setText(source);editor.setLiveEdit(true);view.dispatch({selection:{anchor:pos},scrollIntoView:true});editor.focus();changes.length=0}, {source,pos});
  await page.waitForTimeout(40);
}
async function select(page,a,b=a){await page.evaluate(({a,b})=>{view.dispatch({selection:{anchor:a,head:b},scrollIntoView:true});editor.focus()},{a,b});}
async function text(page){return page.evaluate(()=>editor.getText());}
async function lineDOM(page,n){return page.evaluate(n=>{
  const at=view.domAtPos(view.state.doc.line(n).from); return (at.node.nodeType===3?at.node.parentElement:at.node).closest('.cm-line')?.innerText||'';
},n);}
async function cursor(page){return page.evaluate(()=>view.state.selection.main.head);}
const maths=page=>page.locator('.cm-live-inline-rich[data-kind=math-inline]');
const rawMath=page=>page.locator('.cm-live-inline-math-source');
async function stable(page,expected=fixture){assert.equal(await text(page),expected);assert.deepEqual(await page.evaluate(()=>changes),[]);assert.equal(await page.evaluate(()=>editor.undo()),false);}
async function evidence(page,name){const dir=process.env.MDS_INLINE_SCREENSHOTS;if(dir){await page.locator('.cm-editor').screenshot({path:path.join(dir,name+'.png')});}}
async function main(){
  applyCodeMirrorPatch(root);
  const browser=await chromium.launch({executablePath:process.env.QA_CHROMIUM_EXE||chromium.executablePath(),headless:true,args:['--disable-gpu']});
  const errors=[];
  let count=0;
  const passed=name=>{count++;console.log('PASS '+name)};
  try {
    if(process.env.MDS_INLINE_BASELINE&&process.env.MDS_INLINE_SCREENSHOTS){
      const old=await makePage(browser,process.env.MDS_INLINE_BASELINE);
      await prepare(old,fixture,idx(fixture,'hdc list targets')+4);
      await evidence(old,'before-active-code');await old.close();
    }
    const page=await makePage(browser,root);
    page.on('pageerror',e=>errors.push(e.message));
    page.on('console',e=>{if(e.type()==='error')errors.push(e.text())});
    const code=idx(fixture,'`hdc list targets`'), math=idx(fixture,'$x^2$'), bold=idx(fixture,'**粗体**');
    await prepare(page);
    await page.waitForFunction(()=>document.querySelectorAll('.cm-live-inline-rich .katex').length>=4);
    let line=await lineDOM(page,1);
    assert(line.includes('前缀 粗体，代码 hdc list targets，公式 '));assert(line.includes('价格 $20，后缀。'));
    assert(!line.includes('`hdc list targets`')&&!line.includes('**粗体**'));
    assert.equal(await page.locator('.cm-line.cm-activeLine').evaluate(e=>getComputedStyle(e).backgroundColor),'rgba(0, 0, 0, 0)');
    const rowGeometry=()=>page.locator('.cm-line').first().evaluate(e=>({height:e.getBoundingClientRect().height,top:e.getBoundingClientRect().top,nextTop:e.nextElementSibling?.getBoundingClientRect().top}));
    const plainGeometry=await rowGeometry();
    await evidence(page,'after-plain-caret');
    // Actual rendered code click opens just that source unit.
    await page.locator('.cm-live-inline-code').filter({hasText:'hdc list targets'}).click();
    assert((await cursor(page))>code&&(await cursor(page))<code+18);
    line=await lineDOM(page,1);assert(line.includes('`hdc list targets`')&&!line.includes('**粗体**')&&!line.includes('$x^2$'));
    assert.equal(await page.locator('.cm-line.cm-activeLine').evaluate(e=>getComputedStyle(e).backgroundColor),'rgba(0, 0, 0, 0)');
    assert.equal(await maths(page).first().locator('.katex').count(),1);
    assert(!(await lineDOM(page,2)).includes('`next`'));
    const codeGeometry=await rowGeometry();
    assert(Math.abs(codeGeometry.height-plainGeometry.height)<1,JSON.stringify({plainGeometry,codeGeometry}));
    assert(Math.abs(codeGeometry.nextTop-plainGeometry.nextTop)<1,JSON.stringify({plainGeometry,codeGeometry}));
    await evidence(page,'after-active-code');
    await page.locator('.cm-live-strong').filter({hasText:'粗体'}).first().click();
    line=await lineDOM(page,1);assert(line.includes('**粗体**')&&!line.includes('`hdc list targets`')&&!line.includes('$x^2$'));
    // Actual KaTeX widget click enters exact source rather than whole line.
    await maths(page).first().click();
    assert.equal(await cursor(page),math+1);
    line=await lineDOM(page,1);assert(line.includes('$x^2$')&&!line.includes('`hdc list targets`')&&!line.includes('**粗体**'));
    assert((await rawMath(page).allTextContents()).join('').includes('$x^2$'));
    await evidence(page,'after-active-math');
    await stable(page);passed('plain/code/bold/math click only reveals selected token, no gray/dirty/history');

    // Walk the actual native Arrow path across hidden source markers. The
    // opening and closing delimiters remain addressable and typing can never
    // silently jump through an entire read-only inline math widget.
    const explicitLink='[**链接**](https://example.invalid)';
    for(const [token,at] of [['**粗体**',bold],['`hdc list targets`',code],['$x^2$',math],[explicitLink,idx(fixture,explicitLink)]]){
      await select(page,at-1);let visits=[await cursor(page)];
      for(let i=0;i<token.length+3;i++){await page.keyboard.press('ArrowRight');visits.push(await cursor(page));if(visits.at(-1)>at+token.length)break;}
      assert(visits.includes(at+1)&&visits.includes(at+token.length-1),token+' forward source offsets '+visits);
      if(token===explicitLink)assert(visits.includes(at+token.indexOf('https')+3),token+' URL access '+visits);
      await select(page,at+token.length+1);visits=[await cursor(page)];
      for(let i=0;i<token.length+3;i++){await page.keyboard.press('ArrowLeft');visits.push(await cursor(page));if(visits.at(-1)<at)break;}
      assert(visits.includes(at+1)&&visits.includes(at+token.length-1),token+' backward source offsets '+visits);
      if(token===explicitLink)assert(visits.includes(at+token.indexOf('https')+3),token+' URL access '+visits);
    }
    await stable(page);passed('native left/right can enter both delimiters of code/bold/math/explicit link');

    // Nested syntax: opening only its inner owner retains outer semantic
    // styling. Selection wholly in that child does not expose outer marks.
    const nested=idx(fixture,'内层');
    await select(page,nested+1);
    assert((await lineDOM(page,4)).includes('外层 *内层* 尾部'));
    assert(!(await lineDOM(page,4)).includes('**外层'));
    await select(page,nested,nested+1);
    assert(!(await lineDOM(page,4)).includes('**外层'));
    assert.equal(await page.locator('.cm-live-strong').filter({hasText:'外层'}).count(),1);
    const url=idx(fixture,'https://example.invalid');await select(page,url+5);
    line=await lineDOM(page,4);assert(line.includes('[链接](https://example.invalid)')&&!line.includes('**链接**'));
    await stable(page);passed('nested caret/selection preserves ancestor semantics and unrelated delimiters');

    // Shared endpoints and multi-backtick delimiter handling.
    const adjacent=idx(fixture,'**甲**`乙`$z$');
    await select(page,adjacent+5);
    line=await lineDOM(page,6);assert(line.includes('甲`乙`')&&!line.includes('**甲**'));
    await select(page,idx(fixture,'``a`b``')+3);
    assert((await lineDOM(page,6)).includes('``a`b``'));
    await select(page,idx(fixture,'未闭合')+2);
    assert.equal(await lineDOM(page,8),'转义 \\$x\\$，未闭合 $abc');
    const invalid=idx(fixture,'$\\notARealCommand$');await select(page,invalid+3);
    assert((await lineDOM(page,10)).includes('$\\notARealCommand$'));
    await stable(page);passed('adjacent owners/double backticks, escaped dollars/price, invalid and unfinished math');

    // Native edit inside active code while sibling rich widgets and hidden
    // markers remain on the SAME DOM line. The canonical document and
    // emitted user edit must be exact, including original whitespace.
    await prepare(page,fixture,code+5);
    await page.keyboard.insertText('新增');
    let wanted=fixture.slice(0,code+5)+'新增'+fixture.slice(code+5);
    await page.waitForFunction(t=>editor.getText()===t,wanted);
    assert.equal((await page.evaluate(()=>changes)).at(-1),wanted);
    await page.evaluate(()=>editor.undo());assert.equal(await text(page),fixture);
    await page.evaluate(()=>editor.redo());assert.equal(await text(page),wanted);
    await prepare(page,fixture,math+2);
    await page.keyboard.insertText('z');wanted=fixture.slice(0,math+2)+'z'+fixture.slice(math+2);
    assert.equal(await text(page),wanted);
    await page.evaluate(()=>editor.undo());assert.equal(await text(page),fixture);
    // Incomplete source and restored syntax should remain exactly editable.
    await prepare(page,fixture,code+1);await page.keyboard.press('Backspace');
    wanted=fixture.slice(0,code)+fixture.slice(code+1);assert.equal(await text(page),wanted);
    await page.evaluate(()=>editor.undo());assert.equal(await text(page),fixture);
    // Inline widget at EOF, on the same active line and followed by a
    // trailing blank line: native Enter/multiline input must preserve every
    // separator (historical CM DOMReader bug was exposed by block widgets).
    for(const source of ['end **strong** `code` $q^2$', 'end **strong** `code` $q^2$\n', 'end **strong** `code` $q^2$ west']){
      await prepare(page,source,1);
      await page.keyboard.press('Control+End');await page.keyboard.press('Enter');await page.keyboard.insertText('最后');
      assert.equal(await text(page),source+'\n最后');
      await page.evaluate(()=>editor.undo());
      // Typing and Enter may be grouped as one history event or two; a
      // complete undo must get the byte-exact prior document, never a false
      // success from the DOM text.
      if(await text(page)!==source)await page.evaluate(()=>editor.undo());
      assert.equal(await text(page),source);
    }
    passed('native insertion, marker removal, inline widget EOF and undo/redo keep exact full source');

    // Cross-token selection copy/delete/replace, with all source markers
    // exposed only on overlap. This exercises canonical clipboard semantics.
    const start=bold+2,end=math+4;await prepare(page,fixture,start);await select(page,start,end);
    assert((await lineDOM(page,1)).includes('**粗体**')&&(await lineDOM(page,1)).includes('`hdc list targets`')&&(await lineDOM(page,1)).includes('$x^2$'));
    assert(!(await lineDOM(page,2)).includes('`next`'));
    await page.keyboard.press('Control+c');assert.equal(await page.evaluate(()=>copied),fixture.slice(start,end));
    await page.keyboard.press('Delete');wanted=fixture.slice(0,start)+fixture.slice(end);assert.equal(await text(page),wanted);
    await page.evaluate(()=>editor.undo());assert.equal(await text(page),fixture);
    await select(page,start,idx(fixture,'next')+2);await page.keyboard.press('Control+c');
    assert.equal(await page.evaluate(()=>copied),fixture.slice(start,idx(fixture,'next')+2));
    await prepare(page,fixture,1);
    await page.evaluate(()=>{const data=new DataTransfer();data.setData('text/plain','粘贴\n\n段落');view.contentDOM.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data}))});
    wanted=fixture.slice(0,1)+'粘贴\n\n段落'+fixture.slice(1);assert.equal(await text(page),wanted);
    await page.evaluate(()=>editor.undo());assert.equal(await text(page),fixture);
    passed('cross-token/cross-line copy/delete and multiline paste exact source');

    // Native IME in plaintext and inside a revealed code span: siblings
    // stay mounted, drafts do not publish and final committed text is exact.
    const client=await page.context().newCDPSession(page);
    for(const pos of [1,code+5]){
      await prepare(page,fixture,pos);
      await page.waitForFunction(()=>document.querySelector('.cm-live-inline-rich .katex'));
      await page.evaluate(()=>window.mathWidget=document.querySelector('.cm-live-inline-rich'));
      await client.send('Input.imeSetComposition',{text:'zhong',selectionStart:5,selectionEnd:5});
      assert.equal(await text(page),fixture.slice(0,pos)+'zhong'+fixture.slice(pos));
      assert.deepEqual(await page.evaluate(()=>changes),[]);
      assert.equal(await page.evaluate(()=>mathWidget===document.querySelector('.cm-live-inline-rich')),true);
      assert.equal(await page.evaluate(()=>editor.captureState()),null);
      await client.send('Input.insertText',{text:'中'});
      wanted=fixture.slice(0,pos)+'中'+fixture.slice(pos);
      await page.waitForFunction(t=>editor.getText()===t,wanted);await page.waitForTimeout(150);
      assert.deepEqual(await page.evaluate(()=>changes),[wanted]);
      await page.evaluate(()=>editor.undo());assert.equal(await text(page),fixture);
    }
    await client.detach();passed('native CDP Chinese composition freezes unrelated widgets and commits once');

    // One-line/standalone display math, headings/list/quotes retain existing
    // layout and individual source-prefix access. $$ in prose is deliberately
    // left raw by the existing dialect instead of inventing a new grammar.
    const block=page.locator('.cm-live-rich-block[data-kind=math-block]');
    await prepare(page);await block.locator('.katex-display').waitFor();
    await block.locator('.cm-live-edit-block').click();assert.equal(await cursor(page),idx(fixture,'E=mc^2'));
    await page.keyboard.press('End');await page.keyboard.insertText('+1');
    wanted=fixture.replace('E=mc^2','E=mc^2+1');assert.equal(await text(page),wanted);
    await page.evaluate(()=>editor.undo());assert.equal(await text(page),fixture);
    await prepare(page,'$$x^2$$\n\n正文 $$x^2$$ 原样',10);
    assert.equal(await block.count(),1);assert((await lineDOM(page,3)).includes('$$x^2$$'));
    await prepare(page);const heading=idx(fixture,'小标题');await select(page,heading+1);
    assert.equal(await lineDOM(page,16),'小标题 重点');
    const quote=idx(fixture,'强调');await select(page,quote+1);
    assert.equal(await lineDOM(page,18),'引用 *强调* 与 quote');
    const item=idx(fixture,'item');await select(page,item+2);assert.equal(await lineDOM(page,21),'• 清单 `item` 与 完成');
    await stable(page);passed('display math exact source, heading/quote/list prefixes independent');
    assert.deepEqual(errors,[]);
    console.log(`QA ${count} pass / 0 fail (minimal inline live editing)`);
  }finally{await browser.close();}
}
main().catch(error=>{console.error(error);process.exitCode=1});
