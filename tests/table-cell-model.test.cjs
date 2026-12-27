'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const load=()=>import('../shared/renderer/table-cell-model.js');

test('one cell source splice preserves padding, escaped pipes, code, alignment, Unicode and all untouched source',async()=>{
  const {parseEditableTable,prepareCellChange}=await load();
  const src='|  标题😀  | B |\n| :--- | ---: |\n|  x  | y\\|z |\n|    | `code\\|pipe` |';
  const model=parseEditableTable(src);
  assert.equal(model.columns,2);
  assert.deepEqual(model.rows.map(row=>row.map(c=>c.value)),[['标题😀','B'],['x','y\\|z'],['','`code\\|pipe`']]);
  const first=prepareCellChange(model,1,0,'内容😀');
  assert.equal(first.source,src.replace('|  x  |','|  内容😀  |'));
  assert.equal(src.slice(first.from,first.to),'x');
  const escaped=prepareCellChange(first.model,1,1,'a\\|b');
  assert.equal(escaped.source,first.source.replace('y\\|z','a\\|b'));
  const empty=prepareCellChange(escaped.model,2,0,'填充');
  assert.equal(empty.source,escaped.source.replace('|    |','|  填充  |'));
  const head=prepareCellChange(empty.model,0,0,'new');
  assert.equal(head.source,empty.source.replace('标题😀','new'));
  const clear=prepareCellChange(head.model,1,0,'');
  assert.equal(clear.source,head.source.replace('|  内容😀  |','|    |'));
});

test('unsafe table geometry or source ambiguity falls back rather than guessing',async()=>{
  const {parseEditableTable,prepareCellChange}=await load();
  const ambiguous='| A | B |\n| --- | --- |\n| left'+'\\'.repeat(2)+'|right |';
  for(const unsupported of [
    'A | B\n---|---\nx|y',
    '| A | B |\n| --- | --- |\n| x |',
    '| A | B |\n| --- | --- |\n| x | y | z |',
    '| A | B |\n| --- | x |\n| x | y |',
    ambiguous,
  ]) assert.equal(parseEditableTable(unsupported),null,unsupported);
  const model=parseEditableTable('|a|b|\n|-|-|\n||y|');
  assert.equal(model.rows[1][0].value,'');
  assert.equal(prepareCellChange(model,1,0,'x').source,'|a|b|\n|-|-|\n|x|y|');
  for(const invalid of ['bad|pipe','bad\nline','bad\rline','ends\\','ends'+'\\'.repeat(2)]) {
    assert.ok(prepareCellChange(model,1,0,invalid).error,invalid);
  }
  assert.ok(prepareCellChange(model,9,0,'bad').error);
});
