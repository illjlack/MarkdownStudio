'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {fixtureDir, fixtureName, BOM, normalize, markdownBytes, syntheticLongDocument, createSandbox} =
  require('./fixture-helpers.cjs');
test('synthetic fixture covers the Markdown rendering features', () => {
  const source = fs.readFileSync(path.join(fixtureDir, fixtureName), 'utf8');
  assert.match(source, /中文与 English/);
  assert.match(source, /\| 模块 \| 说明 \| 状态 \|/);
  assert.equal((source.match(/\x60{3}mermaid/g) || []).length, 3);
  assert.match(source, /this_is_deliberately_invalid_graph_code/);
  assert.equal((source.match(/^### 重复标题\r?$/gm) || []).length, 2);
  assert.match(source, /TAIL-VALID-2026/);
  assert.match(source, /\$E = mc\^2\$/);
  assert.match(source, /assets\/测试图\.png/);
  assert.match(source, /javascript:alert/);
});
test('synthetic image is a valid PNG with expected size dimensions', () => {
  const png = fs.readFileSync(path.join(fixtureDir, 'assets', '测试图.png'));
  assert.deepEqual(png.subarray(0,8), Buffer.from([137,80,78,71,13,10,26,10]));
  assert.equal(png.toString('ascii',12,16), 'IHDR');
  assert.equal(png.readUInt32BE(16), 96);
  assert.equal(png.readUInt32BE(20), 64);
});
test('fixture helpers create BOM+CRLF and LF with Unicode and no hidden transformations', () => {
  const {file, original, source, lfFile, security, longFile, longText, outsideImage, unauthorizedFile} =
    createSandbox();
  const actual = fs.readFileSync(file);
  assert.deepEqual(actual, original);
  assert.deepEqual(actual.subarray(0,3), BOM);
  assert.equal(normalize(actual.toString('utf8')), source);
  assert.equal(actual.toString('utf8').replace(/\r\n/g, '').includes('\n'), false);
  assert.deepEqual(fs.readFileSync(lfFile), markdownBytes(security));
  assert.equal(fs.readFileSync(longFile, 'utf8'), longText);
  assert.ok(fs.statSync(outsideImage).size > 0);
  assert.equal(fs.readFileSync(unauthorizedFile, 'utf8'), 'QA-OUTSIDE-DO-NOT-CHANGE\n');
});
test('long doc generator is deterministic and within the acceptance range', () => {
  const doc = syntheticLongDocument(155000);
  assert.ok(doc.length >= 155000 && doc.length < 160000, 'target character count');
  assert.ok(doc.endsWith('**QA-LONG-END-2026**\n'));
  assert.equal(doc, syntheticLongDocument(155000));
  assert.equal(normalize(markdownBytes(doc, {bom:true,eol:'\r\n'}).toString('utf8')),doc);
});
