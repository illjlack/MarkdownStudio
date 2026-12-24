/* Experimental live editing regression; real Chromium required.
 * QA_CHROMIUM_EXE=/path/to/chrome-headless-shell node tests/live-edit-browser.cjs
 */
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright-core');
const { build } = require('esbuild');

const fixture = [
  '# 标题 **加粗** ##',
  '',
  '正文 *斜体* 与 `code`。',
  '多行内容包含 **粗体**。',
  '',
  '- 无序条目',
  '- 第二项',
  '',
  '1. 有序条目',
  '2. 第二项',
  '',
  '- [ ] 任务仍保留源文档',
  '',
  '```mermaid',
  'flowchart TD',
  '```',
  '',
  '| A | B |',
  '| - | - |',
  '| x | y |',
  '',
  '中文输入',
].join('\n');

async function main() {
  const root = path.resolve(__dirname, '..');
  const executablePath = process.env.QA_CHROMIUM_EXE || chromium.executablePath();
  const bundle = (await build({
    stdin: {
      contents: `import { createEditor } from './src/renderer/editor.js';
        window.changes=[];window.selections=[];window.copied=null;
        window.editor=createEditor(document.getElementById('editor'), {
          onChange: text => changes.push(text),
          onSelectionChange: (line, column, offset) => selections.push({line,column,offset})
        });
        document.addEventListener('copy', e=>{window.copied=e.clipboardData?.getData('text/plain')}, false);`,
      resolveDir: root,
    },
    bundle: true,
    write: false,
    format: 'iife',
    logLevel: 'silent',
  })).outputFiles[0].text;
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--disable-gpu'] });
  const errors = [];
  try {
    const page = await browser.newPage({ viewport: { width: 1100, height: 840 } });
    page.on('pageerror', err => errors.push(err.message));
    page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
    await page.setContent('<style>body{margin:0}#editor{height:100vh;width:100vw}</style><div id="editor"></div>');
    await page.addScriptTag({ content: bundle });
    const getText = () => page.evaluate(() => editor.getText());
    const getLine = n => page.locator('.cm-line').nth(n - 1).innerText();
    const goto = n => page.evaluate(number => editor.gotoLine(number), n);
    const edits = () => page.evaluate(() => changes.slice());
    const lastSelection = () => page.evaluate(() => selections.at(-1));
    const setLive = enabled => page.evaluate(value => editor.setLiveEdit(value), enabled);
    const reset = async (text = fixture, line = 22) => {
      await page.evaluate(({ doc, lineNo }) => { editor.setText(doc); editor.gotoLine(lineNo); changes.length=0; }, {doc:text,lineNo:line});
      await page.waitForTimeout(30);
    };

    // Whole source and view configuration are independent.
    await reset();
    assert.equal(await getLine(1), '# 标题 **加粗** ##');
    assert.equal(await setLive(true), true);
    await page.waitForTimeout(50);
    assert.equal(await getText(), fixture);
    assert.deepEqual(await edits(), []);
    assert.equal(await getLine(1), '标题 加粗');
    assert.equal(await getLine(3), '正文 斜体 与 code。');
    assert.equal(await getLine(4), '多行内容包含 粗体。');
    assert.equal(await getLine(6), '• 无序条目');
    assert.equal(await getLine(9), '1. 有序条目');
    assert.equal(await getLine(12), '- [ ] 任务仍保留源文档');
    assert.equal(await getLine(14), '```mermaid');
    assert.equal(await getLine(18), '| A | B |');
    assert.equal(await page.locator('.cm-editor').evaluate(e => e.classList.contains('cm-live-edit')), true);
    const headingSize = await page.locator('.cm-line').first().evaluate(e => getComputedStyle(e).fontSize);
    assert(Number.parseFloat(headingSize) > 24);

    // Inactive -> active transitions reveal the entire paragraph; selection
    // by clicking a rendered line and source insertion remain native CM.
    await goto(4);
    assert.equal(await getLine(3), '正文 *斜体* 与 `code`。');
    assert.equal(await getLine(4), '多行内容包含 **粗体**。');
    await page.locator('.cm-line').first().click({position:{x:28,y:10}});
    assert.equal((await lastSelection()).line, 1);
    assert.equal(await getLine(1), '# 标题 **加粗** ##');
    assert.equal(await page.locator('.cm-line').first().evaluate(e => getComputedStyle(e).fontSize), headingSize);
    await page.keyboard.press('Home');
    await page.keyboard.insertText('新');
    assert.equal(await getText(), '新' + fixture);
    await page.evaluate(() => editor.undo());
    assert.equal(await getText(), fixture);
    await page.evaluate(() => editor.redo());
    assert.equal(await getText(), '新' + fixture);

    // Toggling does not add history steps, move the caret, or emit edits.
    const beforeSwitch = await edits();
    const cursorBeforeSwitch = await lastSelection();
    assert.equal(await setLive(false), true);
    assert.equal(await getLine(3), '正文 *斜体* 与 `code`。');
    assert.equal(await page.locator('.cm-gutters').isVisible(), true);
    assert.equal(await setLive(true), true);
    assert.deepEqual(await edits(), beforeSwitch);
    assert.deepEqual(await lastSelection(), cursorBeforeSwitch);
    await page.evaluate(() => editor.undo());
    assert.equal(await getText(), fixture);
    await page.evaluate(() => editor.redo());
    assert.equal(await getText(), '新' + fixture);

    // A bullet widget must never become part of the Markdown document when
    // clicked and edited. The line is raw by the time the caret enters it.
    await reset();
    await goto(5);
    await page.keyboard.press('ArrowDown');
    assert.equal((await lastSelection()).line, 6);
    assert.equal(await getLine(6), '- 无序条目');
    await goto(22);
    await page.locator('.cm-live-bullet').first().click();
    assert.equal((await lastSelection()).line, 6);
    assert.equal(await getLine(6), '- 无序条目');
    await page.keyboard.press('End');
    await page.keyboard.insertText('追加');
    assert.equal(await getText(), fixture.replace('- 无序条目','- 无序条目追加'));
    await page.keyboard.press('Control+z');
    assert.equal(await getText(), fixture);

    // Full-document selection reveals source; copying cannot serialize the
    // decorative rendered DOM. Escaping/backticks/list markers survive.
    await page.keyboard.press('Control+a');
    assert.equal(await getLine(1), '# 标题 **加粗** ##');
    await page.keyboard.press('Control+c');
    assert.equal(await page.evaluate(() => copied), fixture);
    await page.keyboard.press('Backspace');
    assert.equal(await getText(), '');
    await page.evaluate(() => editor.undo());
    assert.equal(await getText(), fixture);

    // Native IME composition in a raw active block; no intermediate
    // publication, mode reconfigure during composition, or lost character.
    await reset(fixture, 22);
    const client = await page.context().newCDPSession(page);
    await client.send('Input.imeSetComposition', { text:'zhong', selectionStart:5, selectionEnd:5 });
    assert.equal(await getText(), fixture.replace('中文输入', 'zhong中文输入'));
    assert.deepEqual(await edits(), []);
    assert.equal(await setLive(false), false);
    await client.send('Input.insertText', { text:'中' });
    await page.waitForTimeout(120);
    const committed = fixture.replace('中文输入', '中中文输入');
    assert.equal(await getText(), committed);
    assert.deepEqual(await edits(), [committed]);
    assert.equal(await setLive(false), true);
    await page.evaluate(() => editor.undo());
    assert.equal(await getText(), fixture);
    await setLive(true);

    // A programmatic new document remains live but resets undo history,
    // and source text is still the sole document representation.
    await reset('## 新文件\n\n正文', 3);
    assert.equal(await getLine(1), '新文件');
    assert.equal(await page.evaluate(() => editor.undo()), false);
    assert.deepEqual(await edits(), []);
    assert.equal(await getText(), '## 新文件\n\n正文');
    await page.evaluate(() => editor.setText('## 新文件\n\n修订', {preserveHistory:true}));
    assert.equal(await getText(), '## 新文件\n\n修订');
    assert.deepEqual(await edits(), []);
    await page.evaluate(() => editor.undo());
    assert.equal(await getText(), '## 新文件\n\n正文');

    // Search UI can locate a syntax marker while the document is rendered.
    await reset();
    await page.evaluate(() => editor.find());
    const search = page.locator('.cm-search input[name="search"]');
    await search.fill('**');
    await page.locator('.cm-search button[name="next"]').click();
    assert.equal(await getLine(1), '# 标题 **加粗** ##');
    await page.keyboard.press('Escape');
    assert.equal(await getText(), fixture);
    assert.deepEqual(await edits(), []);

    // Thin windows must keep content inside the scroll pane. Long unbroken
    // raw markup still wraps using CodeMirror's original line wrapping.
    await page.setViewportSize({width:390,height:760});
    await reset('# 长标题\n\n' + '非常长的文本'.repeat(80) + '\n\n```\n' + 'abc123'.repeat(180) + '\n```\n\n当前编辑',9);
    await page.waitForTimeout(80);
    const width = await page.locator('.cm-scroller').evaluate(e => ({client:e.clientWidth,scroll:e.scrollWidth}));
    assert(width.scroll <= width.client + 3, JSON.stringify(width));

    // Large files use viewport-based decorations, not whole-document DOM.
    const large = Array.from({length:2500}, (_, i) => `## 段落 ${i}\n\n内容 **粗体** ${i}\n`).join('\n');
    await reset(large,5000);
    assert.equal(await getText(), large);
    const linesRendered = await page.locator('.cm-line').count();
    assert(linesRendered < 2000, 'Viewport should not render every line: '+linesRendered);
    assert.deepEqual(await edits(), []);
    assert.deepEqual(errors, []);
    await page.evaluate(() => editor.destroy());
    assert.equal(await page.locator('.cm-editor').count(), 0);
    console.log('PASS live edit browser regression (syntax, raw block, click/typing, selection/clipboard, undo/redo, toggles, CDP composition, search, narrow/large documents)');
  } finally {
    await browser.close();
  }
}

main().catch(error=>{ console.error(error); process.exitCode=1; });
