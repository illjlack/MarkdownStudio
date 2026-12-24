'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const {readIcoFrames,ICON_SIZES,readSourceIcon,verifyEmbeddedFrames}=require('../scripts/icon-gate.cjs');
const root=path.resolve(__dirname,'..');
test('original checked-in Windows icon includes all DPI sizes and matching standalone 256 PNG',async()=>{
  const source=await readSourceIcon(root);
  assert.deepEqual([...source.frames.keys()],ICON_SIZES);
  assert.ok(source.frames.get(256).equals(source.pngBytes));
  for(const mutate of [
    b=>b.writeUInt16LE(8,4),
    b=>b[6]=20,
    b=>b.writeUInt32LE(0,6+12),
    b=>b[b.readUInt32LE(6+12)+25]=2,
  ]){
    const copy=Buffer.from(source.icoBytes);mutate(copy);
    assert.throws(()=>readIcoFrames(copy));
  }
  assert.throws(()=>readIcoFrames(source.icoBytes.subarray(0,-1)));
});
test('native PE icon gate detects missing sizes, wrong bytes and unexpected second icon groups',async()=>{
  const source=await readSourceIcon(root);
  const {Data,Resource}=await import('resedit');
  const data=Data.IconFile.from(source.icoBytes).icons.map(x=>x.data);
  const entries=[];
  Resource.IconGroupEntry.replaceIconsForResource(entries,1,1033,data);
  await verifyEmbeddedFrames(entries,source.frames);
  await assert.rejects(verifyEmbeddedFrames(entries.filter(e=>e.type!==14),source.frames));
  const wrong=entries.map(e=>({...e,bin:e.bin.slice(0)}));
  const image=wrong.find(e=>e.type===3);
  new Uint8Array(image.bin)[image.bin.byteLength-1]^=1;
  await assert.rejects(verifyEmbeddedFrames(wrong,source.frames),/differs/);
  const wrongCount=[];
  Resource.IconGroupEntry.replaceIconsForResource(wrongCount,1,1033,data.slice(1));
  await assert.rejects(verifyEmbeddedFrames(wrongCount,source.frames),/missing requested/);
  Resource.IconGroupEntry.replaceIconsForResource(entries,2,1033,data);
  await assert.rejects(verifyEmbeddedFrames(entries,source.frames),/Unexpected Windows/);
});
