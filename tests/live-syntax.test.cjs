'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {EditorSelection,EditorState}=require('@codemirror/state');
const {syntaxTree}=require('@codemirror/language');
const {markdown,markdownLanguage}=require('@codemirror/lang-markdown');
const state=(doc,selection)=>EditorState.create({doc,selection,extensions:markdown({base:markdownLanguage})});
const owners=(s)=>{
  let result=[];
  syntaxTree(s).iterate({enter(ref){if(['StrongEmphasis','Emphasis','InlineCode'].includes(ref.name))result.push({name:ref.name,from:ref.from,to:ref.to})}});
  return result;
};

test('minimal inline geometry uses directional shared boundaries and UTF-16 source positions',async()=>{
  const {inlineActivation,sourceTouched}=await import('../shared/renderer/live-syntax.js');
  const doc='😀 **甲**`乙`';
  const p=doc.indexOf('`乙`');
  for(const assoc of [-1,0,1]){
    const s=state(doc,EditorSelection.create([EditorSelection.cursor(p,assoc)]));
    const [bold,code]=owners(s);
    assert.equal(bold.to,code.from);
    const active=inlineActivation(s,syntaxTree(s));
    assert.equal(active(bold),assoc<0);
    assert.equal(active(code),assoc>=0);
    assert.equal(sourceTouched(bold,s.selection),true);
    assert.equal(sourceTouched(code,s.selection),true);
  }
  const onlyBefore=state(doc,{anchor:0,head:doc.indexOf('**')});
  assert.equal(sourceTouched(owners(onlyBefore)[0],onlyBefore.selection),false);
  const active=inlineActivation(onlyBefore,syntaxTree(onlyBefore));
  assert(owners(onlyBefore).every(node=>!active(node)));
});

test('nested single-owner selection preserves parent marks; crossed units reveal actual intersection',async()=>{
  const {inlineActivation}=await import('../shared/renderer/live-syntax.js');
  const doc='one **outer *inner* tail** and `code`';
  const at=doc.indexOf('inner');
  const inside=state(doc,{anchor:at,head:at+2});
  const [outer,inner,code]=owners(inside);
  let active=inlineActivation(inside,syntaxTree(inside));
  assert.equal(active(outer),false);assert.equal(active(inner),true);assert.equal(active(code),false);
  // Rich replacements (e.g. nested image/attachment labels) cannot stay
  // hidden while their descendant's source is selected.
  assert.equal(active(outer,true),true);
  const crossed=state(doc,{anchor:at,head:doc.indexOf('tail')+2});
  active=inlineActivation(crossed,syntaxTree(crossed));
  assert.equal(active(outer),true);assert.equal(active(inner),true);assert.equal(active(code),false);
  const plain=state(doc,{anchor:1});active=inlineActivation(plain,syntaxTree(plain));
  assert(owners(plain).every(node=>!active(node)));
});
