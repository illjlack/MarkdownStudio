'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const files = require('./file-utils.cjs');

const MiB = 1024 * 1024;
const LIMITS = Object.freeze({ image: 16 * MiB, video: 32 * MiB, attachment: 32 * MiB });
const PREVIEW_LIMIT = 32 * MiB;
const CLIPBOARD_LIMIT = 20 * MiB;
const IMAGE_MIME = Object.freeze({
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp', '.ico': 'image/x-icon'
});
const VIDEO_MIME = Object.freeze({ '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm' });
const TEXT_EXT = new Set(['.txt','.md','.markdown','.csv','.tsv','.log','.json']);
const ZIP_EXT = new Set(['.zip','.docx','.xlsx','.pptx','.odt','.ods','.odp']);
const OLE_EXT = new Set(['.doc','.xls','.ppt']);
const OTHER_ATTACHMENTS = new Set(['.pdf','.7z','.rar','.gz','.tgz','.tar']);
const EXTENSIONS = Object.freeze({
  image: Object.keys(IMAGE_MIME), video: Object.keys(VIDEO_MIME),
  attachment: [...Object.keys(IMAGE_MIME), ...Object.keys(VIDEO_MIME), ...TEXT_EXT, ...ZIP_EXT, ...OLE_EXT, ...OTHER_ATTACHMENTS],
});

const ILLEGAL = /[<>:"/\\|?*#%\u0000-\u001f\u007f]/g;
const RESERVED = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;
const safePart = (value, fallback, cap = 100) => {
  let name = String(value || '').replace(ILLEGAL, '_').trim().replace(/^\.+|[. ]+$/g, '');
  // Keep the UTF-8 filename byte length portable across Windows/Unix.
  while (Buffer.byteLength(name, 'utf8') > cap) name = Array.from(name).slice(0, -1).join('');
  if (!name || RESERVED.test(name)) name = fallback;
  return name;
};
function checkedKind(kind) {
  if (!Object.prototype.hasOwnProperty.call(LIMITS, kind)) throw new Error('不支持该资源类型。');
  return kind;
}
function typeFor(name, kind) {
  checkedKind(kind);
  const ext = path.extname(name).toLowerCase();
  if (!EXTENSIONS[kind].includes(ext)) throw new Error('不支持该资源的文件类型。');
  // Attachments are intentionally never previewed as HTML, PDF, scripts or
  // Office documents. Their data URLs and offline downloads are opaque bytes.
  return { ext, mime: kind === 'attachment' ? 'application/octet-stream' :
    kind === 'image' ? IMAGE_MIME[ext] : VIDEO_MIME[ext] };
}
function byteCap(kind, requested) {
  const cap = LIMITS[checkedKind(kind)];
  return Number.isSafeInteger(requested) && requested > 0 ? Math.min(requested, cap) : cap;
}
function leafName(filename) {
  if (typeof filename !== 'string' || !filename || filename.length > 4096 || filename.includes('\0')) throw new Error('无效的资源名称。');
  // Explicit byte import may carry a user-supplied name; it cannot set a path.
  const base = filename.replace(/\\/g, '/').split('/').pop();
  const extension = path.extname(base).toLowerCase();
  return safePart(path.basename(base, path.extname(base)), 'asset') + extension;
}
const fileId = st => [st.dev, st.ino, st.size, st.mtimeMs, st.ctimeMs].join(':');
const directoryId = st => [st.dev, st.ino].join(':');
const canonical = async p => files.fileKey(await fsp.realpath(p)) === files.fileKey(p);

function authorizedRecord(record) {
  if (!record || typeof record.path !== 'string' || typeof record.parent !== 'string' || !record.parentIdentity) throw new Error('请先保存当前 Markdown 文档。');
  const doc=files.validatePath(record.path), parent=files.validatePath(record.parent);
  const parentIdentity=record.parentIdentity;
  if (files.fileKey(path.dirname(doc))!==files.fileKey(parent) || !files.DOC_EXTENSIONS.has(path.extname(doc).toLowerCase()) ||
      typeof parentIdentity.path!=='string' || files.fileKey(parentIdentity.path)!==files.fileKey(parent) ||
      !Number.isInteger(parentIdentity.dev) || !Number.isInteger(parentIdentity.ino)) throw new Error('文档目录未授权或已经移动。');
  return {doc,parent,parentIdentity};
}
async function documentRoot(record,{requireDocument=true}={}) {
  const {doc,parent,parentIdentity}=authorizedRecord(record);
  if (!await files.directoryUnchanged(parentIdentity)) throw new Error('文档的原授权目录已改变，请重新选择目录。');
  if (requireDocument) {
    const st=await fsp.lstat(doc);
    if (!st.isFile() || st.isSymbolicLink() || !await canonical(doc)) throw new Error('文档已移动或路径发生变化。');
  }
  if (!await files.directoryUnchanged(parentIdentity)) throw new Error('文档目录发生变化。');
  const rawStem = path.parse(doc).name;
  const base = safePart(rawStem, 'document', 90);
  const ext = path.extname(doc);
  // Canonical simple .md names are human-friendly. Altered/truncated stems
  // and alternative extensions get a deterministic collision-resistant suffix.
  const suffix = base===rawStem && ext==='.md' ? '' :
    '-' + crypto.createHash('sha256').update(path.basename(doc),'utf8').digest('hex').slice(0,16);
  const dirName = base + suffix + '.assets';
  const root = path.join(parent, dirName);
  return { parent, parentId: directoryId(parentIdentity), root, dirName };
}
async function verifiedRoot(descriptor, { create = false } = {}) {
  const { parent, parentId, root } = descriptor;
  const parentStat = await fsp.lstat(parent);
  if (!parentStat.isDirectory() || parentStat.isSymbolicLink() || directoryId(parentStat) !== parentId || !await canonical(parent)) {
    throw new Error('文档目录发生变化。');
  }
  if (create) {
    try { await fsp.mkdir(root, { mode: 0o700 }); }
    catch (err) { if (err.code !== 'EEXIST') throw err; }
  }
  const st = await fsp.lstat(root);
  if (!st.isDirectory() || st.isSymbolicLink() || !await canonical(root)) throw new Error('资源目录不能是符号链接或重定向路径。');
  return { ...descriptor, rootId: directoryId(st) };
}
async function unchangedRoot(descriptor) {
  try { return (await verifiedRoot(descriptor)).rootId === descriptor.rootId; }
  catch { return false; }
}
function encodedPath(dirName, name) {
  // Markdown destinations need parentheses, apostrophes and spaces encoded too.
  const enc = value => encodeURIComponent(value).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  return enc(dirName) + '/' + enc(name);
}
function parsedPath(relativePath) {
  if (typeof relativePath !== 'string' || !relativePath.length || relativePath.length > 4096 ||
      /[\\?#\u0000-\u001f\u007f]/.test(relativePath)) throw new Error('资源相对路径无效。');
  const parts = relativePath.split('/');
  if (parts.length !== 2) throw new Error('资源必须存放于文档相邻的资源目录。');
  let directory, name;
  try { [directory, name] = parts.map(p => decodeURIComponent(p)); }
  catch { throw new Error('资源相对路径编码无效。'); }
  const bad = /[<>:"/\\|?*#%\u0000-\u001f\u007f]/;
  const safe = part => part && !part.startsWith('.') && !bad.test(part) &&
    !/[. ]$/.test(part) && !RESERVED.test(part) && Buffer.byteLength(part,'utf8')<=255;
  // A saved/renamed/moved MD keeps its existing relative URLs. Sibling asset
  // directories only qualify via the generated UUID filename convention.
  const generated = /-[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}\.[^.]+$/i.test(name);
  if (!safe(directory) || !safe(name) || !directory.endsWith('.assets') ||
      !generated) throw new Error('资源不在受支持的相邻资源目录内。');
  return {directory,name};
}
function validVideo(bytes, ext) {
  if (ext === '.webm') return bytes.length > 16 && bytes.subarray(0,4).equals(Buffer.from([0x1a,0x45,0xdf,0xa3])) &&
    bytes.subarray(4,Math.min(4096,bytes.length)).includes(Buffer.from('webm'));
  return bytes.length >= 16 && bytes.toString('ascii',4,8) === 'ftyp' && bytes.readUInt32BE(0) >= 12 &&
    bytes.readUInt32BE(0) <= bytes.length;
}
// One shared native image validator enforces the same signature and dimensions
// for both imported assets and pre-existing document-relative images.
function validImage(bytes, mime) { return files.validImageBytes(bytes,mime); }
function validAssetBytes(bytes, ext) {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) return false;
  if (IMAGE_MIME[ext]) return validImage(bytes, IMAGE_MIME[ext]);
  if (VIDEO_MIME[ext]) return validVideo(bytes, ext);
  if (TEXT_EXT.has(ext)) {
    try { return !new TextDecoder('utf-8', { fatal: true }).decode(bytes).includes('\0'); }
    catch { return false; }
  }
  if (ZIP_EXT.has(ext)) return bytes.length >= 4 && ['504b0304','504b0506','504b0708'].includes(bytes.subarray(0,4).toString('hex'));
  if (OLE_EXT.has(ext)) return bytes.subarray(0,8).toString('hex') === 'd0cf11e0a1b11ae1';
  if (ext === '.pdf') return bytes.toString('ascii',0,5) === '%PDF-';
  if (ext === '.7z') return bytes.subarray(0,6).toString('hex') === '377abcaf271c';
  if (ext === '.rar') return bytes.subarray(0,7).toString('hex') === '526172211a0700' ||
    bytes.subarray(0,8).toString('hex') === '526172211a070100';
  if (ext === '.gz' || ext === '.tgz') return bytes.subarray(0,3).toString('hex') === '1f8b08';
  if (ext === '.tar') return bytes.length >= 512 && bytes.toString('ascii',257,262) === 'ustar';
  return false;
}
async function readStableFile(filename, maxBytes, { root, allowLarge = false } = {}) {
  filename = files.validatePath(filename);
  if (root && (!files.within(root.root, filename) || !await unchangedRoot(root))) throw new Error('资源目录发生变化。');
  if (!await canonical(filename)) throw new Error('资源不能是符号链接或重定向路径。');
  const st = await fsp.lstat(filename);
  if (!st.isFile() || st.isSymbolicLink()) throw new Error('只能导入普通文件。');
  if (!st.size || st.size > maxBytes) {
    if (allowLarge && st.size > maxBytes) return { size: st.size, tooLarge: true };
    throw new Error('资源为空或超过大小限制。');
  }
  const fd = await fsp.open(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  try {
    const before = await fd.stat();
    if (!before.isFile() || fileId(before) !== fileId(st)) throw new Error('资源在读取过程中发生变化。');
    const bytes = Buffer.allocUnsafe(before.size);
    let pos = 0;
    while (pos < bytes.length) {
      const read = await fd.read(bytes,pos,bytes.length-pos,pos);
      if (!read.bytesRead) break;
      pos += read.bytesRead;
    }
    const after = await fd.stat();
    const now = await fsp.lstat(filename);
    if (pos !== bytes.length || !now.isFile() || now.isSymbolicLink() || fileId(before) !== fileId(after) ||
        fileId(after) !== fileId(now) || !await canonical(filename) || (root && !await unchangedRoot(root))) {
      throw new Error('资源在读取过程中发生变化。');
    }
    return { bytes, size: bytes.length };
  } finally { await fd.close(); }
}
function validateBytes(bytes, info, cap) {
  if (bytes.length > cap || bytes.length === 0) throw new Error('资源为空或超过大小限制。');
  if (!validAssetBytes(bytes, info.ext)) throw new Error('资源内容与文件类型不匹配，或图片尺寸超过限制。');
}
async function publish(record, name, kind, bytes) {
  const info = typeFor(name, kind);
  validateBytes(bytes,info,LIMITS[kind]);
  const root = await verifiedRoot(await documentRoot(record),{create:true});
  // Random suffix avoids basename collisions without clobbering an existing
  // reference. Atomic exclusive publication is the final no-overwrite guard.
  const stem = safePart(path.basename(name,path.extname(name)),'asset',100);
  const stored = stem + '-' + crypto.randomUUID() + info.ext;
  const target = path.join(root.root,stored);
  if (!files.within(root.root,target) || !await unchangedRoot(root)) throw new Error('资源目录发生变化。');
  await files.atomicWrite(target,bytes,{exists:false,beforeCommit:()=>unchangedRoot(root)});
  if (!await unchangedRoot(root) || !await canonical(target)) throw new Error('资源目录发生变化。');
  return { path: encodedPath(root.dirName,stored), name, kind, mime:info.mime, size:bytes.length };
}
async function importAsset(record, sourcePath, kind) {
  checkedKind(kind);
  await documentRoot(record);
  const source = files.validatePath(sourcePath);
  const name = leafName(path.basename(source));
  const info = typeFor(name,kind);
  const { bytes } = await readStableFile(source,LIMITS[kind]);
  validateBytes(bytes, info, LIMITS[kind]);
  return publish(record,name,kind,bytes);
}
function asBytes(input) {
  if (Buffer.isBuffer(input)) return input;
  if (ArrayBuffer.isView(input) && !(input instanceof DataView)) return Buffer.from(input.buffer,input.byteOffset,input.byteLength);
  if (input instanceof ArrayBuffer) return Buffer.from(input);
  throw new Error('无效的资源数据。');
}
async function importAssetBytes(record, input, filename, kind) {
  checkedKind(kind);
  const bytes = asBytes(input);
  if (bytes.length > Math.min(CLIPBOARD_LIMIT,LIMITS[kind])) throw new Error('粘贴或拖入的资源超过大小限制，请使用文件选择。');
  const name = leafName(filename);
  return publish(record,name,kind,bytes);
}
async function locate(record, relativePath, kind) {
  checkedKind(kind);
  const descriptor=await documentRoot(record,{requireDocument:false});
  const {directory,name:stored}=parsedPath(relativePath);
  const root=await verifiedRoot({...descriptor,dirName:directory,root:path.join(descriptor.parent,directory)});
  const info = typeFor(stored,kind);
  const file = path.join(root.root,stored);
  const shownName = stored.replace(/-[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}(?=\.[^.]+$)/i,'');
  return { root, file, info, kind, path: encodedPath(root.dirName,stored), name: leafName(shownName) };
}
async function readAssetForDownload(record, relativePath, kind, maxBytes) {
  const target = await locate(record,relativePath,kind);
  const cap = byteCap(kind,maxBytes);
  const { bytes, size } = await readStableFile(target.file,cap,{root:target.root});
  validateBytes(bytes,target.info,cap);
  return { bytes,size,path:target.path,name:target.name,kind,mime:target.info.mime };
}
async function resolveAsset(record, relativePath, kind, maxBytes = PREVIEW_LIMIT) {
  try {
    const target = await locate(record,relativePath,kind);
    const cap = byteCap(kind,maxBytes);
    const data = await readStableFile(target.file,cap,{root:target.root,allowLarge:true});
    if (data.size > LIMITS[kind]) return null;
    const result = { path:target.path,name:target.name,kind,mime:target.info.mime,size:data.size };
    if (data.tooLarge) return { ...result,dataUrl:null,tooLarge:true };
    if (!validAssetBytes(data.bytes,target.info.ext)) return null;
    return { ...result,dataUrl:'data:' + target.info.mime + ';base64,' + data.bytes.toString('base64') };
  } catch { return null; }
}


const MAX_MIGRATION_BYTES = 128 * MiB;
function localImageParts(raw) {
  // Existing ordinary Markdown images can reference local siblings, not
  // just imported assets. Copy only safe, explicitly referenced images.
  if (!raw || typeof raw !== 'string' || /^(?:[a-z][a-z0-9+.-]*:|[\\/]|#)/i.test(raw)) return null;
  const uri = raw.split(/[?#]/,1)[0];
  const parts = uri.split('/');
  const normalized = [];
  for (const part of parts) {
    let name;
    try { name=decodeURIComponent(part); } catch { throw new Error('图片路径编码无效，不能安全另存。'); }
    if (name==='.') continue;
    if (!name || name.startsWith('.') || /[<>:"/\\|?*\u0000-\u001f\u007f]/.test(name) || /%[a-f\d]{2}/i.test(name) ||
        /[. ]$/.test(name) || RESERVED.test(name) || Buffer.byteLength(name,'utf8')>255) {
      throw new Error('图片路径不适合可移植另存，请先重新插入图片。');
    }
    normalized.push(name);
  }
  if (!normalized.length) throw new Error('图片路径无效。');
  typeFor(normalized.at(-1),'image');
  return normalized;
}
function referencedAssets(markdown) {
  const MarkdownIt=require('markdown-it');
  const parser=new MarkdownIt({html:false});
  const refs=new Map();
  function visit(tokens) {
    for (const token of tokens||[]) {
      let kind=null, raw='';
      if (token.type==='image') {
        raw=token.attrGet('src')||'';
        if (/^video:/i.test(raw)) { kind='video';raw=raw.slice(6); }
        else { kind='image'; }
      } else if (token.type==='link_open' && /^attachment:/i.test(token.attrGet('href')||'')) {
        kind='attachment';raw=token.attrGet('href').slice(11);
      }
      if (kind && !refs.has(kind+'\0'+raw)) refs.set(kind+'\0'+raw,{kind,raw});
      if (token.children) visit(token.children);
    }
  }
  visit(parser.parse(files.validateText(markdown),{}));
  return Array.from(refs.values());
}
async function verifiedDir(dir) {
  const st=await fsp.lstat(dir);
  if (!st.isDirectory() || st.isSymbolicLink() || !await canonical(dir)) throw new Error('资源目标目录不是普通的实际目录。');
  return {path:dir,id:directoryId(st)};
}
async function dirMatches(d) {
  try { return (await verifiedDir(d.path)).id===d.id; } catch { return false; }
}
async function subordinateDir(root,parts,created) {
  let current=root;
  for (const name of parts) {
    if (!await dirMatches(root) || !await dirMatches(current)) throw new Error('另存资源目录发生变化。');
    const next=path.join(current.path,name);
    let made=false;
    try { await fsp.mkdir(next,{mode:0o700});made=true; }
    catch(err) { if (err.code!=='EEXIST') throw err; }
    current=await verifiedDir(next);
    if (made) created.push(current);
  }
  return current;
}
async function migrateReferencedAssets(record,destPath,markdown,{destinationParentIdentity}={}) {
  // Caller already has an authorized source record and confirmed destination
  // from the native Save As dialog. Preserve relative URLs exactly. Never
  // recursively copy a directory or import unrelated neighboring files.
  const authorized=authorizedRecord(record);
  const destination=files.validatePath(destPath);
  const targetParent=path.dirname(destination);
  const noCopy={copied:0,rollback:async()=>{}};
  const refs=referencedAssets(markdown).map(ref=>({...ref,parts:ref.kind==='image'?localImageParts(ref.raw):null}))
    .filter(ref=>ref.kind!=='image'||ref.parts);
  // A deleted/moved/replaced original document must not prevent rescuing
  // text. No asset reads or writes are required for a plain document.
  if (!refs.length) return noCopy;
  // Relative links do not change during a same-directory Save As. Still
  // require the original parent identity when actual assets are referenced.
  const source=await documentRoot(record,{requireDocument:false});
  if (files.fileKey(targetParent)===files.fileKey(authorized.parent)) return noCopy;
  const targetRoot=await verifiedDir(targetParent);
  if (destinationParentIdentity && (files.fileKey(destinationParentIdentity.path)!==files.fileKey(targetRoot.path)||
      directoryId(destinationParentIdentity)!==targetRoot.id || !await files.directoryUnchanged(destinationParentIdentity))) {
    throw new Error('另存目标目录已改变，请重新选择。');
  }
  const plans=new Map();
  let total=0;
  for (const {kind,raw,parts:initialParts} of refs) {
    let parts=initialParts,bytes;
    if (kind==='image') {
      if (!await files.directoryUnchanged(authorized.parentIdentity)) throw new Error('文档资源目录发生变化。');
      const image=path.join(source.parent,...parts);
      if (!files.within(source.parent,image)) throw new Error('图片引用超出文档目录。');
      const info=typeFor(parts.at(-1),kind);
      const data=await readStableFile(image,LIMITS.image);
      if (!await files.directoryUnchanged(authorized.parentIdentity)) throw new Error('文档资源目录发生变化。');
      validateBytes(data.bytes,info,LIMITS.image);
      bytes=data.bytes;
    } else {
      const item=await locate(record,raw,kind);
      parts=[item.root.dirName,path.basename(item.file)];
      const data=await readStableFile(item.file,LIMITS[kind],{root:item.root});
      validateBytes(data.bytes,item.info,LIMITS[kind]);
      bytes=data.bytes;
    }
    const key=files.fileKey(path.join(targetRoot.path,...parts));
    if (key===files.fileKey(destination)) throw new Error('引用资源与另存目标文件冲突。');
    const prior=plans.get(key);
    if (prior) {
      if (!prior.bytes.equals(bytes)) throw new Error('资源路径发生冲突。');
      continue;
    }
    total+=bytes.length;
    if (total>MAX_MIGRATION_BYTES) throw new Error('另存资源总大小超过 128 MiB，请拆分文档。');
    plans.set(key,{parts,bytes});
  }
  const createdFiles=[],createdDirs=[];
  async function rollback() {
    // Only undo files/directories this transaction exclusively created,
    // under still-identical paths; never remove other files or recurse.
    for (const item of createdFiles.slice().reverse()) {
      try {
        if (!await dirMatches(targetRoot) || !await dirMatches(item.parent)) continue;
        const st=await fsp.lstat(item.path);
        if (st.isFile() && !st.isSymbolicLink() && fileId(st)===item.id && await canonical(item.path)) {
          await fsp.unlink(item.path);
        }
      } catch {}
    }
    for (const dir of createdDirs.slice().reverse()) {
      try { if (await dirMatches(targetRoot) && await dirMatches(dir)) await fsp.rmdir(dir.path); } catch {}
    }
  }
  try {
    for (const {parts,bytes} of plans.values()) {
      if (!await dirMatches(targetRoot)) throw new Error('另存目标目录发生变化。');
      const dir=await subordinateDir(targetRoot,parts.slice(0,-1),createdDirs);
      if (!await dirMatches(targetRoot) || !await dirMatches(dir)) throw new Error('另存资源目录发生变化。');
      const filename=path.join(dir.path,parts.at(-1));
      if (!files.within(targetRoot.path,filename)) throw new Error('另存资源路径无效。');
      try {
        // Reusing exactly identical data is okay. Any differing or redirecting
        // destination is a conflict; no destination bytes are overwritten.
        const existing=await readStableFile(filename,bytes.length);
        if (!existing.bytes.equals(bytes)) throw new Error('目标中存在同名但内容不同的资源：'+parts.at(-1));
        continue;
      } catch (err) {
        if (err.code!=='ENOENT') throw new Error('不能安全另存资源「'+parts.at(-1)+'」：'+err.message);
      }
      await files.atomicWrite(filename,bytes,{exists:false,beforeCommit:async()=>await dirMatches(targetRoot)&&await dirMatches(dir)});
      const st=await fsp.lstat(filename);
      if (!st.isFile() || st.isSymbolicLink() || !await canonical(filename)) throw new Error('资源目标路径发生变化。');
      createdFiles.push({path:filename,id:fileId(st),parent:dir});
    }
    return {copied:createdFiles.length,rollback};
  } catch(err) { await rollback();throw err; }
}

module.exports = { LIMITS, PREVIEW_LIMIT, CLIPBOARD_LIMIT, EXTENSIONS,
  importAsset, importAssetBytes, resolveAsset, readAssetForDownload, readAssetBytes:readAssetForDownload, validAssetBytes, migrateReferencedAssets };
