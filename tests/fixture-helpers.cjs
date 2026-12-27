'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const fixtureDir = path.join(root, 'fixtures');
const fixtureName = '技术文档-合成样例.md';
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
function normalize(text) {
  return text.replace(/^\uFEFF/, '').replace(/\r\n|\r/g, '\n');
}
function markdownBytes(text, { bom = false, eol = '\n' } = {}) {
  assert.ok(eol === '\n' || eol === '\r\n', 'expected LF or CRLF');
  return Buffer.concat([bom ? BOM : Buffer.alloc(0), Buffer.from(normalize(text).replace(/\n/g, eol), 'utf8')]);
}
function syntheticLongDocument(targetChars = 155000) {
  const chunk = (i) => [
    '## QA 长文段落 ' + i,
    '',
    '这是合成的中英文技术说明。中文编辑不应丢字，English text remains intact。' +
      '测试滚动、目录定位、快速查找、渲染和原始格式。'.repeat(5),
    '',
    '| 项目 | 说明 | 序号 |',
    '| --- | --- | ---: |',
    '| QA | 完全合成 | ' + i + ' |',
    '',
  ].join('\n');
  let text = '# Markdown Studio 长文测试\n\n';
  let n = 1;
  while (text.length < targetChars) text += chunk(n++);
  return text + '\n\n**QA-LONG-END-2026**\n';
}
function createSandbox() {
  // Unique directory in OS temp; never read or overwrite an actual user's document.
  // Keep the fixture and its adjacent assets in the same canonical scope,
  // even when Windows supplies an 8.3 spelling of the TEMP directory.
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'markdown-studio-qa-'));
  const docDir = path.join(dir, '测试目录—空格');
  const profileDir = path.join(dir, 'electron-profile');
  const outputDir = path.join(dir, 'outputs');
  for (const p of [docDir, profileDir, outputDir, path.join(docDir, 'assets')]) {
    fs.mkdirSync(p, { recursive: true });
  }
  const source = normalize(fs.readFileSync(path.join(fixtureDir, fixtureName), 'utf8'));
  const security = normalize(fs.readFileSync(path.join(fixtureDir, 'security.md'), 'utf8'));
  const file = path.join(docDir, '测试文档 BOM CRLF.md');
  const lfFile = path.join(docDir, 'security LF.md');
  const longFile = path.join(docDir, '长文 QA.md');
  const image = path.join(docDir, 'assets', '测试图.png');
  const outsideImage = path.join(dir, 'outside-qa.png');
  const unauthorizedFile = path.join(dir, 'unauthorized.md');
  const original = markdownBytes(source, { bom: true, eol: '\r\n' });
  fs.writeFileSync(file, original);
  fs.writeFileSync(lfFile, markdownBytes(security));
  const longText = syntheticLongDocument();
  fs.writeFileSync(longFile, markdownBytes(longText));
  fs.copyFileSync(path.join(fixtureDir, 'assets', '测试图.png'), image);
  fs.copyFileSync(image, outsideImage);
  fs.writeFileSync(unauthorizedFile, 'QA-OUTSIDE-DO-NOT-CHANGE\n', 'utf8');
  return { dir, docDir, profileDir, outputDir, file, lfFile, longFile, image,
    source, security, longText, original, outsideImage, unauthorizedFile };
}
module.exports = { root, fixtureDir, fixtureName, BOM, normalize, markdownBytes, syntheticLongDocument, createSandbox };
