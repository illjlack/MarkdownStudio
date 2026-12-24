'use strict';
// Build-side PE validation; this module does not ship inside the application.
// Electron Packager already pins resedit and pe-library in the dev lockfile.
const fs=require('node:fs/promises');
const path=require('node:path');
const assert=require('node:assert/strict');
const ICON_SIZES=Object.freeze([16,20,24,32,40,48,64,128,256]);
const PNG_HEADER=Buffer.from([137,80,78,71,13,10,26,10]);
function validatePng(bytes,size){
  assert.ok(bytes.length>=33&&bytes.subarray(0,8).equals(PNG_HEADER),'Icon frame must be PNG');
  assert.equal(bytes.toString('ascii',12,16),'IHDR');
  assert.equal(bytes.readUInt32BE(16),size,'Icon PNG width');
  assert.equal(bytes.readUInt32BE(20),size,'Icon PNG height');
  assert.equal(bytes[24],8,'Icon PNG color depth');
  assert.equal(bytes[25],6,'Icon PNG must have RGBA alpha');
}
function readIcoFrames(bytes){
  assert.ok(Buffer.isBuffer(bytes)&&bytes.length>=6&&bytes.length<=1024*1024,'Invalid ICO length');
  assert.equal(bytes.readUInt16LE(0),0);assert.equal(bytes.readUInt16LE(2),1,'Must be icon, not cursor');
  assert.equal(bytes.readUInt16LE(4),ICON_SIZES.length,'Missing icon sizes');
  let expectedOffset=6+16*ICON_SIZES.length;
  assert.ok(bytes.length>expectedOffset);
  const map=new Map();
  for(const i of ICON_SIZES.keys()){
    const size=ICON_SIZES[i],r=6+16*i;
    assert.equal(bytes[r]||256,size);assert.equal(bytes[r+1]||256,size);
    assert.equal(bytes.readUInt16LE(r+4),1);assert.equal(bytes.readUInt16LE(r+6),32);
    const length=bytes.readUInt32LE(r+8),offset=bytes.readUInt32LE(r+12);
    assert.equal(offset,expectedOffset,'Unexpected overlapping or missing ICO frame');
    assert.ok(offset+length<=bytes.length,'Truncated icon frame');
    const frame=bytes.subarray(offset,offset+length);
    validatePng(frame,size);map.set(size,frame);expectedOffset+=length;
  }
  assert.equal(expectedOffset,bytes.length,'Unexpected trailing icon data');
  return map;
}
async function verifyEmbeddedFrames(entries,frames){
  const {Resource}=await import('resedit');
  const groups=Resource.IconGroupEntry.fromEntries(entries);
  assert.equal(groups.length,1,'Unexpected Windows application icon groups');
  const group=groups[0], seen=new Set();
  assert.equal(group.icons.length,frames.size,'Packaged PE missing requested icon sizes');
  for(const icon of group.icons){
    const size=icon.width||256;
    assert.equal(icon.height||256,size);
    assert.ok(frames.has(size)&&!seen.has(size),'Unexpected or duplicate PE icon size');
    assert.equal(icon.bitCount,32);
    const matches=entries.filter(e=>e.type===3&&e.lang===group.lang&&e.id===icon.iconID);
    assert.equal(matches.length,1,'Missing PE icon resource');
    const actual=Buffer.from(matches[0].bin);
    assert.equal(icon.dataSize,actual.length);
    assert.ok(actual.equals(frames.get(size)),'Packaged PE icon differs from source at '+size+' px');
    seen.add(size);
  }
}
async function readRegularCanonical(filename){
  const st=await fs.lstat(filename);
  assert.ok(st.isFile()&&!st.isSymbolicLink()&&path.relative(filename,await fs.realpath(filename))==='','Unsafe icon asset');
  return fs.readFile(filename);
}
async function readSourceIcon(root){
  const ico=path.join(root,'assets','app.ico'),png=path.join(root,'assets','app.png');
  const [icoBytes,pngBytes]=await Promise.all([readRegularCanonical(ico),readRegularCanonical(png)]);
  const frames=readIcoFrames(icoBytes);
  assert.ok(pngBytes.equals(frames.get(256)),'Window PNG does not match the application ICO');
  return {ico,png,icoBytes,pngBytes,frames};
}
async function verifyPackagedIcon(exePath,resourcesDir,source,version){
  const {NtExecutable,NtExecutableResource,Resource}=await import('resedit');
  const exe=NtExecutable.from(await fs.readFile(exePath));
  const {entries}=NtExecutableResource.from(exe);
  await verifyEmbeddedFrames(entries,source.frames);
  // Verify actual native resource files used by BrowserWindow (not a web favicon).
  assert.ok((await fs.readFile(path.join(resourcesDir,'app.ico'))).equals(source.icoBytes),'Window ICO missing or differs');
  assert.ok((await fs.readFile(path.join(resourcesDir,'app.png'))).equals(source.pngBytes),'Window PNG missing or differs');
  const versions=Resource.VersionInfo.fromEntries(entries);
  assert.equal(versions.length,1);
  const languages=versions[0].getAllLanguagesForStringValues();
  assert.ok(languages.length>0);
  for(const lang of languages){
    const info=versions[0].getStringValues(lang);
    assert.equal(info.FileVersion,version,'Executable file version differs');
    assert.equal(info.ProductVersion,version,'Executable product version differs');
  }
  return 'Native icon '+[...source.frames.keys()].join('/')+' px embedded byte-for-byte, window resources and PE version '+version+' verified';
}
module.exports={ICON_SIZES,readIcoFrames,verifyEmbeddedFrames,readSourceIcon,verifyPackagedIcon};
