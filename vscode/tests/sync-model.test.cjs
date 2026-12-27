'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {MAX_TEXT_BYTES, normalize, validateText, matchesEdit, diff, validatePatch, applyPatch, positionAtLF, mapOffset, isSafeRevision} = require('../src/sync-model.cjs');

test('LF coordinates preserve CRLF source positions and UTF-16 columns', () => {
  const lf = normalize('第一行\r\nA😀乙\r\n');
  assert.equal(lf, '第一行\nA😀乙\n');
  assert.deepEqual(positionAtLF(lf, 3), {line:0,character:3});
  assert.deepEqual(positionAtLF(lf, 4), {line:1,character:0});
  assert.deepEqual(positionAtLF(lf, 7), {line:1,character:3});
  assert.deepEqual(positionAtLF(lf, 9), {line:2,character:0});
  assert.throws(() => positionAtLF(lf, 6)); // between emoji surrogate halves
  assert.throws(() => positionAtLF('abc\r\ndef', 5));
  assert.throws(() => positionAtLF(lf, 10));
  assert.equal(normalize('a\rb\r\nc'), 'a\nb\nc');
});

test('diff preserves exact untouched delimiters, blank lines, trailing line ending and BOM character', () => {
  const a = '\ufeff# 合成\n\n```cpp\n  int a = 7;\n\n```\n';
  const b = a.replace('7', '9');
  assert.deepEqual(diff(a,b), {from:a.indexOf('7'),to:a.indexOf('7')+1,insert:'9'});
  assert.equal(applyPatch(a,diff(a,b)), b);
  assert.equal(diff(b,b), null);
  assert.equal(applyPatch('',diff('','😀')), '😀');
  assert.equal(applyPatch('😀',diff('😀','')), '');
  assert.equal(applyPatch('a\n',diff('a\n','a')), 'a');
});

test('minimal diff never splits shared high or low surrogate', () => {
  assert.deepEqual(diff('x😀y','x😁y'), {from:1,to:3,insert:'😁'});
  assert.deepEqual(diff('x\u{10000}y','x\u{10400}y'), {from:1,to:3,insert:'\u{10400}'});
  assert.deepEqual(diff('A😀B','A😀😁B'), {from:3,to:3,insert:'😁'});
  assert.equal(applyPatch('x😀y',{from:1,to:3,insert:'你好'}),'x你好y');
});

test('reject malformed, fractional, unsafe, reversed, surrogate-splitting and raw CR edits', () => {
  const base = 'a😀b';
  for (const p of [null, [], {},{from:-1,to:0,insert:''},{from:0.5,to:1,insert:''},
    {from:0,to:Number.MAX_SAFE_INTEGER+1,insert:''},{from:1,to:5,insert:''},
    {from:3,to:1,insert:''},{from:2,to:2,insert:'x'},{from:1,to:2,insert:''},
    {from:0,to:0,insert:'\ud800'},{from:0,to:0,insert:'\udc00'},{from:0,to:0,insert:'\r\n'},
    {from:0,to:0,insert:'\0'},{from:0,to:0,insert:42},{from:'0',to:0,insert:''}]) {
    assert.equal(validatePatch(base,p),false);
    assert.throws(()=>applyPatch(base,p),TypeError);
  }
  assert.equal(validatePatch(base,{from:0,to:0,insert:''}),true);
  assert.equal(applyPatch(base,{from:0,to:4,insert:''}),'');
  assert.equal(validateText('\ud800'),false);
  assert.equal(validateText('\udc00'),false);
  assert.equal(validateText(''),true);
  assert.throws(()=>diff('\ud800',''),TypeError);
  assert.throws(()=>normalize(null),TypeError);
  assert.equal(isSafeRevision(0),true);
  for (const n of [-1,1.2,NaN,Infinity,'1',Number.MAX_SAFE_INTEGER+1]) assert.equal(isSafeRevision(n),false);
});

test('validate both input and resulting UTF-8 byte limits, not just JavaScript length', () => {
  const cap = '甲'.repeat(MAX_TEXT_BYTES/3);
  assert.equal(validateText(cap),true);
  assert.equal(validateText(cap+'a'),false);
  assert.equal(validatePatch(cap,{from:0,to:0,insert:'a'}),false);
  assert.equal(validatePatch(cap,{from:0,to:1,insert:'a'}),true);
  assert.equal(validateText('a'.repeat(MAX_TEXT_BYTES)),true);
  assert.equal(validateText('a'.repeat(MAX_TEXT_BYTES+1)),false);
  const emoji = '😀'.repeat(MAX_TEXT_BYTES/4);
  assert.equal(validateText(emoji),true);
  assert.equal(validateText(emoji+'b'),false);
});

test('mapping preserves unaffected cursor positions and explicit affinity', () => {
  const p = {from:3,to:5,insert:'😀x'};
  assert.equal(mapOffset(2,p),2);
  assert.equal(mapOffset(3,p,-1),3);
  assert.equal(mapOffset(3,p,1),6);
  assert.equal(mapOffset(4,p,-1),3);
  assert.equal(mapOffset(4,p,1),6);
  assert.equal(mapOffset(5,p,1),6);
  assert.equal(mapOffset(8,p),9);
  assert.equal(mapOffset(3,{from:3,to:3,insert:'*'},-1),3);
  assert.equal(mapOffset(3,{from:3,to:3,insert:'*'},1),4);
  assert.throws(()=>mapOffset(0,p,0));
});

test('deterministic Unicode reconstruction property', () => {
  const chars = ['a','b','\n',' ','甲','😀','😁','\u{10000}','\u{10400}','\u0301','\ufeff','`','|','$'];
  let seed = 20261224;
  function next(n) { seed = (Math.imul(seed,1664525)+1013904223)>>>0; return seed%n; }
  function make(n) { return Array.from({length:n},()=>chars[next(chars.length)]).join(''); }
  for (let i=0;i<1500;++i) {
    const before = make(next(60)), after = make(next(60));
    const patch = diff(before,after);
    if (patch === null) assert.equal(before,after);
    else {
      assert.equal(validatePatch(before,patch),true);
      assert.equal(applyPatch(before,patch),after);
      assert.equal(before.slice(0,patch.from),after.slice(0,patch.from));
      assert.equal(before.slice(patch.to),after.slice(patch.from+patch.insert.length));
    }
    const codepoints = Array.from(before);
    const start = next(codepoints.length+1), end = start+next(codepoints.length-start+1);
    const replacement = codepoints.slice(0,start).join('')+make(next(10))+codepoints.slice(end).join('');
    const local = diff(before,replacement);
    if (local) assert.equal(applyPatch(before,local),replacement);
    else assert.equal(before,replacement);
  }
});

test('direct edits must describe both complete texts and preserve UTF-16 boundaries',()=>{
  const before='a😀b\n中文';
  assert.ok(matchesEdit(before,'a😀bc\n中文',{from:4,to:4,insert:'c'}));
  assert.ok(matchesEdit(before,'a甲b\n中文',{from:1,to:3,insert:'甲'}));
  assert.ok(!matchesEdit(before,'a😀bc\n中文',{from:3,to:3,insert:'c'}));
  assert.ok(!matchesEdit('😀😀','😀',{from:1,to:3,insert:''}));
  assert.ok(!matchesEdit(before,before,null));
});
