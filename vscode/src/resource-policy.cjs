'use strict';

// Read-only resource capability for one opened local Markdown document.
// No arbitrary absolute path, URL fetch, shell, workspace-wide resource root,
// or write path is exposed to the renderer. MDS type validators are vendored.
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const MarkdownIt = require('markdown-it');
const footnote = require('markdown-it-footnote');
const filePolicy = require('../vendor/main/file-utils.cjs');
const assetPolicy = require('../vendor/main/assets.cjs');

const limits = Object.freeze({image: 16 * 1024 * 1024, video: 32 * 1024 * 1024, attachment: 32 * 1024 * 1024});
const IMAGE_MIME = Object.freeze({
  '.png':'image/png', '.jpg':'image/jpeg', '.jpeg':'image/jpeg', '.gif':'image/gif',
  '.webp':'image/webp', '.bmp':'image/bmp', '.ico':'image/x-icon',
});
const VIDEO_MIME = Object.freeze({'.mp4':'video/mp4', '.m4v':'video/mp4', '.webm':'video/webm'});
const RESERVED = /^(?:CON|PRN|AUX|NUL|COM[1-9\u00b9\u00b2\u00b3]|LPT[1-9\u00b9\u00b2\u00b3])(?:\.|$)/i;
const MANAGED = /-[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}\.[^.]+$/i;
const MAX_MATH = 10000;
const MAX_REFS = 4096;
const MAX_TEXT_BYTES = 24 * 1024 * 1024;
const scopeSet = new WeakSet();

function fileKey(value) {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}
function localAbsolute(value) {
  if (typeof value !== 'string' || value.length > 32767 || !value || /[\x00-\x1f\x7f]/.test(value)) return false;
  if (process.platform === 'win32') {
    // Ordinary drive-rooted path only; no UNC/device/ADS/drive-relative path.
    return /^[a-z]:[\\/]/i.test(value) && !value.slice(2).includes(':');
  }
  return value.startsWith('/') && !value.startsWith('//') && !value.includes('\\');
}
function sameNode(a,b) { return !!a && !!b && a.dev === b.dev && a.ino === b.ino; }
function sameFile(a,b) {
  return sameNode(a,b) && a.size===b.size && a.mtimeMs===b.mtimeMs && a.ctimeMs===b.ctimeMs &&
    a.isFile() && b.isFile() && !a.isSymbolicLink() && !b.isSymbolicLink();
}
async function canonical(filename) {
  return localAbsolute(filename) && fileKey(await fsp.realpath(filename)) === fileKey(filename);
}
// Check each directory entry before realpath, so a known symlink/junction is
// rejected without intentionally following an external or UNC target.
async function ordinaryDirectory(directory) {
  if (!localAbsolute(directory)) return null;
  const resolved = path.resolve(directory);
  const root = path.parse(resolved).root;
  let current = root;
  let st = await fsp.lstat(current);
  if (!st.isDirectory() || st.isSymbolicLink()) return null;
  for (const part of path.relative(root,resolved).split(path.sep).filter(Boolean)) {
    current = path.join(current,part);
    st = await fsp.lstat(current);
    if (!st.isDirectory() || st.isSymbolicLink()) return null;
  }
  if (!await canonical(resolved)) return null;
  return st;
}
async function createResourceScope(uriLike) {
  try {
    if (!uriLike || uriLike.scheme !== 'file' || uriLike.authority || uriLike.query || uriLike.fragment ||
        !localAbsolute(uriLike.fsPath)) return null;
    const documentPath = path.resolve(uriLike.fsPath);
    if (!filePolicy.DOC_EXTENSIONS.has(path.extname(documentPath).toLowerCase())) return null;
    const parent = path.dirname(documentPath);
    const parentStat = await ordinaryDirectory(parent);
    if (!parentStat) return null;
    const documentStat = await fsp.lstat(documentPath);
    if (!documentStat.isFile() || documentStat.isSymbolicLink() || !await canonical(documentPath)) return null;
    if (!sameNode(parentStat,await ordinaryDirectory(parent))) return null;
    const scope = Object.freeze({path:documentPath,parent,
      parentIdentity:Object.freeze({path:parent,dev:parentStat.dev,ino:parentStat.ino})});
    scopeSet.add(scope);
    return scope;
  } catch { return null; }
}
async function currentScope(scope) {
  if (!scope || !scopeSet.has(scope)) return false;
  try {
    if (!sameNode(scope.parentIdentity,await ordinaryDirectory(scope.parent))) return false;
    // VS Code may atomically replace the Markdown file when saving; do not
    // couple authorization to that inode. The document must still be ordinary.
    const st = await fsp.lstat(scope.path);
    return st.isFile() && !st.isSymbolicLink() && await canonical(scope.path);
  } catch { return false; }
}

// Same split-before-decode and canonical encoded URL convention as MDS
// preview.js safeLocalPath. Reject Windows ambiguous names on all platforms.
// Never decode a resulting canonical path twice.
function safeRelative(raw,kind) {
  if (typeof raw !== 'string' || !raw || raw.length > 16384 ||
      typeof kind!=='string' || !Object.hasOwn(limits,kind)) return null;
  const relative = kind==='image' ? raw.split(/[?#]/,1)[0] : raw;
  if (kind!=='image' && /[?#]/.test(relative)) return null;
  let decoded;
  try { decoded = decodeURIComponent(relative); } catch { return null; }
  if (!decoded || decoded.length>4096 || /^[\\/]|^[a-z][a-z0-9+.-]*:/i.test(decoded) ||
      /[\x00-\x1f\x7f:?*"<>|]/.test(decoded) || /%[a-f0-9]{2}/i.test(decoded)) return null;
  const parts = decoded.split(/[\\/]/).filter(part=>part && part!=='.');
  if (!parts.length || parts.some(part=>part==='..' || /[ .]$/.test(part) || RESERVED.test(part) ||
      Buffer.byteLength(part,'utf8')>255)) return null;
  const leaf = parts.at(-1);
  const ext = path.extname(leaf).toLowerCase();
  if (!assetPolicy.EXTENSIONS[kind].includes(ext)) return null;
  if (kind!=='image' && (parts.length!==2 || !parts[0].endsWith('.assets') || !MANAGED.test(leaf) ||
      parts.some(part=>part.startsWith('.') || /[#%]/.test(part)))) return null;
  let encoded;
  try { encoded=parts.map(encodeURIComponent).join('/'); } catch { return null; }
  if (!encoded || encoded.length>4096) return null;
  return {encoded,parts,leaf,ext};
}
const resourceKey = (kind,encoded) => kind+'\0'+encoded;

// Match the MDS Markdown parser's math exclusions so an image/link that is
// merely text inside math is not a resource capability. These two token rules
// follow accepted 0.5.4 preview.js; no KaTeX/Mermaid execution in the host.
function escapedAt(s,pos) {
  let n=0; while(pos>0 && s[--pos]==='\\') n++;
  return n%2===1;
}
function mathInline(state,silent) {
  const s=state.src,p=state.pos,end=state.posMax;
  if(s[p]!=='$' || s[p+1]==='$' || p+1>=end || /\s/.test(s[p+1]))return false;
  let q=p+1;
  while(q<end && q-p<=MAX_MATH){
    if(s[q]==='\n'||s[q]==='\r')return false;
    if(s[q]==='$'&&!escapedAt(s,q)){
      if(q>p+1&&!/\s/.test(s[q-1])&&s[q+1]!=='$'&&!/\d/.test(s[q+1]||'')){
        if(!silent){const tok=state.push('math_inline','math',0);tok.content=s.slice(p+1,q)}
        state.pos=q+1;return true;
      }
      return false;
    }
    q++;
  }
  return false;
}
function mathBlock(state,startLine,endLine,silent){
  if(state.sCount[startLine]-state.blkIndent>=4)return false;
  const lineText=n=>state.src.slice(state.bMarks[n]+state.tShift[n],state.eMarks[n]);
  const first=lineText(startLine).trim();
  if(!first.startsWith('$$')||first.startsWith('$$$'))return false;
  let stopLine;
  if(first.length>4&&first.endsWith('$$')&&!escapedAt(first,first.length-2))stopLine=startLine+1;
  else{
    stopLine=startLine+1;let total=first.length-2,closed=false;
    while(stopLine<endLine&&total<=MAX_MATH){
      const row=lineText(stopLine),t=row.trimEnd();
      if(t.endsWith('$$')&&!escapedAt(t,t.length-2)){stopLine++;closed=true;break}
      total+=row.length+1;stopLine++;
    }
    if(!closed)return false;
  }
  if(silent)return true;
  const tok=state.push('math_block','math',0);
  tok.block=true;tok.map=[startLine,stopLine];state.line=stopLine;return true;
}
const parser=new MarkdownIt('commonmark',{html:false,linkify:true,typographer:false,breaks:false,xhtmlOut:false});
parser.enable(['table','strikethrough','linkify']).use(footnote);
parser.block.ruler.before('fence','math_block',mathBlock,{alt:['paragraph','reference','blockquote','list']});
parser.inline.ruler.before('escape','math_inline',mathInline);

function references(normalizedMarkdown) {
  const result=new Set();
  if(typeof normalizedMarkdown!=='string' || Buffer.byteLength(normalizedMarkdown,'utf8')>MAX_TEXT_BYTES ||
      normalizedMarkdown.includes('\0')) return result;
  try {
    function visit(tokens) {
      for(const token of tokens||[]){
        if(result.size>=MAX_REFS)return;
        let kind,raw;
        if(token.type==='image'){
          raw=token.attrGet('src')||'';
          if(/^video:/i.test(raw)){kind='video';raw=raw.slice(raw.indexOf(':')+1)}
          else kind='image';
        } else if(token.type==='link_open'){
          const href=token.attrGet('href')||'';
          if(/^attachment:/i.test(href)){kind='attachment';raw=href.slice(href.indexOf(':')+1)}
        }
        if(kind){
          const safe=safeRelative(raw,kind);
          if(safe)result.add(resourceKey(kind,safe.encoded));
        }
        // An image's children are alt text, never separately hydrated images.
        if(token.type!=='image'&&token.children)visit(token.children);
      }
    }
    visit(parser.parse(normalizedMarkdown,{}));
    return result;
  } catch { return new Set(); }
}
function authorized(scope,request,allowlist) {
  if (!scope || !scopeSet.has(scope) || !(allowlist instanceof Set) ||
      !request || typeof request!=='object' || typeof request.kind!=='string' || !Object.hasOwn(limits,request.kind)) return null;
  const safe=safeRelative(request.relativePath,request.kind);
  // Exact canonical path equivalence only; allowlist is host-owned and
  // derived from the accepted TextDocument revision, never a renderer field.
  return safe && allowlist.has(resourceKey(request.kind,safe.encoded)) ? safe : null;
}
async function verifyAssetPath(scope,parts) {
  if (!await currentScope(scope)) return null;
  const chain = [];
  let current = scope.parent;
  for (let i=0;i<parts.length;i++){
    current = path.join(current,parts[i]);
    if(!filePolicy.within(scope.parent,current))return null;
    const st=await fsp.lstat(current);
    const last=i===parts.length-1;
    if(st.isSymbolicLink()||(last?!st.isFile():!st.isDirectory()))return null;
    chain.push({path:current,st});
  }
  if(!await canonical(current))return null;
  if(!sameNode(scope.parentIdentity,await ordinaryDirectory(scope.parent)))return null;
  return chain;
}
function sameChain(a,b){
  if(!a||!b||a.length!==b.length)return false;
  return a.every((item,i)=> item.path===b[i].path && (i===a.length-1?
    sameFile(item.st,b[i].st):sameNode(item.st,b[i].st)));
}
async function readStable(scope,safe,kind){
  const chain=await verifyAssetPath(scope,safe.parts);
  if(!chain)return null;
  const {path:filename,st}=chain.at(-1);
  const cap=limits[kind];
  if(!Number.isSafeInteger(st.size)||st.size<=0||st.size>cap)return null;
  const fd=await fsp.open(filename,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW||0)|(fs.constants.O_NONBLOCK||0));
  try{
    const before=await fd.stat();
    if(!sameFile(st,before)||!sameChain(chain,await verifyAssetPath(scope,safe.parts)))return null;
    const bytes=Buffer.allocUnsafe(before.size);
    let pos=0;
    while(pos<bytes.length){
      const {bytesRead}=await fd.read(bytes,pos,bytes.length-pos,pos);
      if(!bytesRead)break;
      pos+=bytesRead;
    }
    if(pos!==bytes.length||!sameFile(before,await fd.stat())||!sameChain(chain,await verifyAssetPath(scope,safe.parts)))return null;
    const mime=kind==='image'?IMAGE_MIME[safe.ext]:kind==='video'?VIDEO_MIME[safe.ext]:'application/octet-stream';
    if(!mime||!(kind==='image'?filePolicy.validImageBytes(bytes,mime):assetPolicy.validAssetBytes(bytes,safe.ext)))return null;
    const name=kind==='image'?safe.leaf:safe.leaf.replace(/-[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}(?=\.[^.]+$)/i,'');
    // Portable Node APIs cannot eliminate the final concurrent rename race
    // like descriptor-relative openat. Validate all identities both sides
    // of the bounded FD read and never disclose bytes on a mismatch.
    return {bytes,size:bytes.length,path:safe.encoded,name,kind,mime};
  } finally { await fd.close(); }
}
async function readResource(scope,request,allowlist){
  try{
    const safe=authorized(scope,request,allowlist);
    if(!safe)return null;
    const result=await readStable(scope,safe,request.kind);
    if(!result)return null;
    const {bytes,...meta}=result;
    const dataUrl='data:'+meta.mime+';base64,'+bytes.toString('base64');
    return request.kind==='image'?dataUrl:{...meta,dataUrl};
  }catch{return null}
}
async function readAttachmentBytes(scope,request,allowlist){
  try{
    if(request?.kind!=='attachment')return null;
    const safe=authorized(scope,request,allowlist);
    return safe?await readStable(scope,safe,'attachment'):null;
  }catch{return null}
}
module.exports={createResourceScope,references,readResource,readAttachmentBytes,limits};
