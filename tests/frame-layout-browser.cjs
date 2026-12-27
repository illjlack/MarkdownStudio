'use strict';
// Exercise the built desktop renderer. The document comes from a stub bridge
// so this test can run offline without Electron or a writable user profile.
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright-core');
const { clickControl } = require('./ui-controls.cjs');

const root = path.resolve(__dirname, '..');
const source = [
  '# 测试', '', '目标文字 00', '',
  ...[1, 2].flatMap(n => [
    '| 名称 | 状态 | 说明 |', '| --- | --- | --- |',
    '| 表格编辑 | 通过 | 中文输入、按键选词与原有内容的连续编辑、剪贴测试 |',
    '', '目标文字 0' + n, '',
  ]),
].join('\n');

async function nextLayout(page) {
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
}

async function checkCell(page, table) {
  const cell = table.locator('[data-cell-row="1"][data-cell-column="2"]');
  const rects = () => table.locator('tbody td').evaluateAll(cells => cells.map(el => {
    const { x, y, width, height } = el.getBoundingClientRect();
    return [x, y, width, height];
  }));
  const before = await rects();
  assert.equal(before.length, 3);
  await cell.click();
  const field = cell.locator('.cm-live-cell-input:focus');
  await field.waitFor();
  const focus = await field.evaluate(input => {
    const outer = getComputedStyle(input.closest('td'));
    const inner = getComputedStyle(input);
    return {
      outerRing: outer.outlineStyle !== 'none' && parseFloat(outer.outlineWidth) > 0,
      innerRing: inner.outlineStyle !== 'none' || inner.boxShadow !== 'none' ||
        ['Top','Right','Bottom','Left'].some(side => parseFloat(inner['border' + side + 'Width']) > 0),
    };
  });
  assert.deepEqual(focus, { outerRing:true, innerRing:false }, 'only the cell should draw the focus ring');
  const status=page.locator('#status');
  const original=await status.textContent();
  await page.keyboard.insertText('改');
  assert.equal(await status.textContent(),'单元格未保存');
  assert(await page.locator('#dirty-dot').isVisible());
  for (const state of ['editing', 'cancelled']) {
    if (state === 'cancelled') {
      await field.press('Escape');
      await cell.locator('.cm-live-cell-input').waitFor({state:'detached'});
      assert.equal(await status.textContent(), original);
      assert(await page.locator('#dirty-dot').isHidden());
    }
    await nextLayout(page);
    assert.deepEqual(await rects(), before, 'row geometry changed while ' + state);
  }
}

async function checkSearch(page, panel) {
  await nextLayout(page);
  const issues = await panel.evaluate(el => {
    const box = el.getBoundingClientRect();
    const pane = document.getElementById('editor-pane').getBoundingClientRect();
    const divider = document.getElementById('splitter').getBoundingClientRect();
    const preview = document.getElementById('preview-pane').getBoundingClientRect();
    const problems = [];
    if (pane.width <= 0 || divider.width <= 0 || preview.width <= 0 || pane.right > divider.left + 1 ||
        divider.right > preview.left + 1 || preview.right > innerWidth + 1) {
      problems.push('split panes overlap or exceed the window');
    }
    if (el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1 ||
        box.left < pane.left - 1 || box.right > pane.right + 1 || box.top < pane.top - 1 || box.bottom > pane.bottom + 1) {
      problems.push('panel outside source pane or overflowing');
    }
    const controls = [...el.querySelectorAll('button,label,input.cm-textfield')];
    const seen = [];
    for (const node of controls) {
      const name = node.name || node.textContent.trim();
      const r = node.getBoundingClientRect();
      if (!r.width || !r.height || r.left < box.left - 1 || r.right > box.right + 1 ||
          r.top < box.top - 1 || r.bottom > box.bottom + 1 || node.scrollWidth > node.clientWidth + 1) {
        problems.push(name + ' clipped');
      }
      for (const other of seen) {
        if (r.left < other.r.right && r.right > other.r.left &&
            r.top < other.r.bottom && r.bottom > other.r.top) {
          problems.push(name + ' overlaps ' + other.name);
        }
      }
      seen.push({name, r});
    }
    return {width: pane.width, problems};
  });
  assert.deepEqual(issues.problems, [], 'search layout at pane width ' + issues.width + ': ' + issues.problems.join(', '));
}

async function main() {
  const browser = await chromium.launch({
    executablePath:process.env.QA_CHROMIUM_EXE || chromium.executablePath(),
    headless:true, args:['--disable-gpu'],
  });
  try {
    const page = await browser.newPage({offline:true, viewport:{width:1130, height:850}});
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.setDefaultTimeout(6000);
    await page.addInitScript(doc => {
      window.markdownNative = {
        openFile:async () => doc, setDocumentState() {}, onMenuAction() {}, confirmDiscard:async () => true,
      };
    }, {name:'frame.md', path:path.join(root, 'frame.md'), text:source, bom:false, eol:'\n', encoding:'utf8', mtimeMs:1});
    await page.goto(pathToFileURL(path.join(root, 'dist/index.html')).href);
    await clickControl(page, 'mode-live');
    await clickControl(page, 'open');
    const tables = page.locator('.cm-live-rich-block[data-table-editing=direct]');
    await tables.nth(1).waitFor();
    await nextLayout(page);

    // Vertical margins around rich widgets used to send this click to line 16.
    const target = page.locator('.cm-line').filter({hasText:'目标文字 02'});
    const x = await target.evaluate(el => {
      const text = document.createTreeWalker(el, NodeFilter.SHOW_TEXT).nextNode();
      const range = document.createRange();
      range.setStart(text, 0);
      range.setEnd(text, 2);
      return range.getBoundingClientRect().right - el.getBoundingClientRect().left;
    });
    await target.click({position:{x, y:14}});
    assert.equal(await page.locator('#position').textContent(), 'Ln 15, Col 3');

    await page.setViewportSize({width:640, height:740});
    await nextLayout(page);
    await checkCell(page, tables.first());
    await clickControl(page, 'mode-split');
    await page.locator('.cm-content').focus();
    await page.keyboard.press('Control+f');
    const panel = page.locator('#editor .cm-search');
    await panel.locator('input[name=search]:focus').waitFor();
    await panel.locator('input[name=replace]').waitFor();
    assert.match(await panel.innerText(), /整词/);
    for (const width of [640, 880, 1650, 650]) {
      await page.setViewportSize({width, height:740});
      await checkSearch(page, panel);
    }
    // Exercise the splitter at 37% (about 241px) and at its 22% lower limit.
    const splitter = page.locator('#splitter');
    await splitter.focus();
    for (let i = 1; i <= 7; i++) {
      await page.keyboard.press('ArrowLeft');
      if (i === 2 || i === 7) await checkSearch(page, panel);
    }
    assert.ok((await panel.boundingBox()).width < 160);
    assert.deepEqual(errors, []);
    console.log('PASS live click after tables, single focus ring, stable cells and split search layout');
  } finally {
    await browser.close();
  }
}
main().catch(error => {console.error(error);process.exitCode = 1;});
