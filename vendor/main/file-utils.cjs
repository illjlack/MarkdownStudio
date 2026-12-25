'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const MAX_DOCUMENT_BYTES = 24 * 1024 * 1024;
const DOC_EXTENSIONS = new Set(['.md', '.markdown', '.mdown', '.mkd', '.mkdn', '.txt']);

class ConflictError extends Error {
  constructor() {
    super('磁盘文件已发生变化。请另存为新文件或重新打开原文件。');
    this.name = 'ConflictError';
  }
}

const fileKey = (value) => {
  const p = path.resolve(value);
  return process.platform === 'win32' ? p.toLowerCase() : p;
};
function within(root, target) {
  const rel = path.relative(fileKey(root), fileKey(target));
  return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
}
function validatePath(input) {
  if (typeof input !== 'string' || !input || input.length > 32767 || input.includes('\0') || !path.isAbsolute(input)) {
    throw new Error('无效的文件路径。');
  }
  // ADS paths can expose a different stream than the selected file on Windows.
  if (process.platform === 'win32' && input.replace(/^[A-Za-z]:/, '').includes(':')) {
    throw new Error('不支持备用数据流路径。');
  }
  return path.resolve(input);
}
function validateText(text, cap = MAX_DOCUMENT_BYTES) {
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > cap) {
    throw new Error('文本为空或超过文档大小限制。');
  }
  if (text.includes('\0') || (typeof text.isWellFormed === 'function' && !text.isWellFormed())) {
    throw new Error('文档含 NUL 或无效 Unicode 字符，未保存；请移除异常字符。');
  }
  return text;
}
function extensionAllowed(filename, extensions = DOC_EXTENSIONS) {
  if (!extensions.has(path.extname(filename).toLowerCase())) throw new Error('不支持该文件类型。');
}
function decideEol(source) {
  const crlf = (source.match(/\r\n/g) || []).length;
  const stripped = source.replace(/\r\n/g, '');
  const lf = (stripped.match(/\n/g) || []).length;
  const cr = (stripped.match(/\r/g) || []).length;
  if (crlf > 0 && crlf >= lf && crlf >= cr) return '\r\n';
  if (cr > 0 && cr > lf) return '\r';
  return '\n';
}
function normalize(text) { return text.replace(/\r\n|\r/g, '\n'); }
function decodeDocument(bytes) {
  let encoding = 'utf8';
  let bom = false;
  let offset = 0;
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    bom = true; offset = 3;
  } else if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    bom = true; offset = 2; encoding = 'utf16le';
  } else if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    bom = true; offset = 2; encoding = 'utf16be';
  }
  let rawText;
  try {
    const label = { utf8: 'utf-8', utf16le: 'utf-16le', utf16be: 'utf-16be' }[encoding];
    rawText = new TextDecoder(label, { fatal: true, ignoreBOM: true }).decode(bytes.subarray(offset));
  } catch {
    throw new Error('文件不是有效的 UTF-8 或带 BOM 的 UTF-16 文本，未修改原文件。');
  }
  if (rawText.includes('\0')) throw new Error('文件含二进制数据，未修改原文件。');
  return { text: normalize(rawText), eol: decideEol(rawText), bom, encoding };
}
function normalizedEncoding(encoding) {
  return ['utf8', 'utf16le', 'utf16be'].includes(encoding) ? encoding : 'utf8';
}
function normalizedEol(eol) {
  return ['\r\n', 'CRLF'].includes(eol) ? '\r\n' : ['\r', 'CR'].includes(eol) ? '\r' : '\n';
}
function encodeDocument(text, format = {}) {
  text = normalize(validateText(text));
  const raw = text.replace(/\n/g, normalizedEol(format.eol));
  const encoding = normalizedEncoding(format.encoding);
  let data = Buffer.from(raw, encoding === 'utf8' ? 'utf8' : 'utf16le');
  if (encoding === 'utf16be') data.swap16();
  // UTF-16 with no BOM is ambiguous, so always emit a BOM for UTF-16.
  if (format.bom || encoding !== 'utf8') {
    const prefix = encoding === 'utf8' ? Buffer.from([0xef, 0xbb, 0xbf]) :
      encoding === 'utf16le' ? Buffer.from([0xff, 0xfe]) : Buffer.from([0xfe, 0xff]);
    data = Buffer.concat([prefix, data]);
  }
  if (data.length > MAX_DOCUMENT_BYTES) throw new Error('文档编码后超过大小限制。');
  return data;
}
function identity(st) {
  return { size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, dev: st.dev, ino: st.ino, mode: st.mode };
}
function sameIdentity(a, b) {
  return Boolean(a && b && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs && a.dev === b.dev && a.ino === b.ino);
}
function hash(data) { return crypto.createHash('sha256').update(data).digest('hex'); }
function sameNode(a, b) { return !!a && !!b && a.dev === b.dev && a.ino === b.ino; }
async function captureDirectory(directory) {
  const p = validatePath(directory);
  try {
    const st = await fsp.lstat(p);
    if (!st.isDirectory() || st.isSymbolicLink() || fileKey(await fsp.realpath(p)) !== fileKey(p)) {
      throw new ConflictError();
    }
    return { path: p, dev: st.dev, ino: st.ino };
  } catch { throw new ConflictError(); }
}
async function directoryUnchanged(expected) {
  if (!expected) return false;
  try { return sameNode(expected, await captureDirectory(expected.path)); }
  catch { return false; }
}


async function snapshot(filename, maxBytes = MAX_DOCUMENT_BYTES, { canonicalOnly = false } = {}) {
  const input = validatePath(filename);
  const real = await fsp.realpath(input);
  if (canonicalOnly && fileKey(real) !== fileKey(input)) throw new ConflictError();
  const parentIdentity = await captureDirectory(path.dirname(real));
  const selected = await fsp.lstat(real);
  if (!selected.isFile() || selected.isSymbolicLink()) throw new Error('只能打开普通文件。');
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  const fd = await fsp.open(real, flags);
  try {
    const a = await fd.stat();
    if (!sameIdentity(identity(selected), identity(a))) throw new ConflictError();
    if (!a.isFile()) throw new Error('只能打开普通文件。');
    if (a.size > maxBytes) throw new Error('文件超过大小限制。');
    // Length-limited read prevents growth between stat and read from being unbounded.
    const bytes = Buffer.allocUnsafe(a.size);
    let pos = 0;
    while (pos < bytes.length) {
      const { bytesRead } = await fd.read(bytes, pos, bytes.length - pos, pos);
      if (bytesRead === 0) break;
      pos += bytesRead;
    }
    const b = await fd.stat();
    const disk = await fsp.stat(real);
    const realNow = await fsp.realpath(filename);
    if (pos !== bytes.length || !sameIdentity(identity(a), identity(b)) ||
        !sameIdentity(identity(b), identity(disk)) || fileKey(realNow) !== fileKey(real) ||
        !await directoryUnchanged(parentIdentity)) throw new ConflictError();
    return { path: real, bytes, sha256: hash(bytes), stat: identity(b), parentIdentity };
  } finally { await fd.close(); }
}
async function readDocument(filename, options = {}) {
  extensionAllowed(filename);
  const snap = await snapshot(filename, MAX_DOCUMENT_BYTES, options);
  extensionAllowed(snap.path);
  const format = decodeDocument(snap.bytes);
  return { ...snap, ...format, parent: snap.parentIdentity.path };
}
function toFileInfo(record) {
  return {
    path: record.path, name: path.basename(record.path), text: record.text,
    bom: record.bom, eol: record.eol, encoding: record.encoding, mtimeMs: record.stat.mtimeMs
  };
}
function saveData(record, text) {
  const normalized = normalize(validateText(text));
  // Unmodified text preserves *all* original bytes, including mixed line endings.
  return normalized === record.text ? record.bytes : encodeDocument(normalized, record);
}
async function unchanged(record, expectedMtime) {
  if (typeof expectedMtime !== 'number' || !Number.isFinite(expectedMtime) ||
      expectedMtime !== record.stat.mtimeMs) return false;
  try {
    if (record.parentIdentity && !await directoryUnchanged(record.parentIdentity)) return false;
    const current = await snapshot(record.path, MAX_DOCUMENT_BYTES, { canonicalOnly: true });
    return fileKey(current.path) === fileKey(record.path) && sameIdentity(current.stat, record.stat) &&
      (!record.parentIdentity || sameNode(current.parentIdentity, record.parentIdentity)) && current.sha256 === record.sha256;
  } catch { return false; }
}

async function destinationInfo(filename, extensions) {
  const input = validatePath(filename);
  extensionAllowed(input, extensions);
  const parent = await fsp.realpath(path.dirname(input));
  const parentIdentity = await captureDirectory(parent);
  const candidate = path.join(parent, path.basename(input));
  let stat = null;
  try {
    // Fail closed on symlinks/reparse targets, rather than overwriting a second
    // path the user did not select in the save/export dialog.
    const lstat = await fsp.lstat(candidate);
    if (lstat.isSymbolicLink() || !lstat.isFile()) throw new Error('不能覆盖符号链接或非普通文件。');
    if (fileKey(await fsp.realpath(candidate)) !== fileKey(candidate)) throw new ConflictError();
    stat = identity(lstat);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  if (!await directoryUnchanged(parentIdentity)) throw new ConflictError();
  return { path: candidate, stat, parentIdentity };
}
async function destinationUnchanged(dest) {
  if (!dest?.parentIdentity || fileKey(path.dirname(dest.path)) !== fileKey(dest.parentIdentity.path) ||
      !await directoryUnchanged(dest.parentIdentity)) return false;
  try {
    const st = await fsp.lstat(dest.path);
    return !!dest.stat && st.isFile() && !st.isSymbolicLink() && sameIdentity(identity(st), dest.stat) &&
      fileKey(await fsp.realpath(dest.path)) === fileKey(dest.path) &&
      await directoryUnchanged(dest.parentIdentity);
  } catch (e) {
    return !dest.stat && e.code === 'ENOENT' && await directoryUnchanged(dest.parentIdentity);
  }
}
async function atomicWrite(filename, bytes, { beforeCommit = async () => true, exists = true, mode } = {}) {
  const target = validatePath(filename);
  const directory = path.dirname(target);
  const directoryIdentity = await captureDirectory(directory);
  const temporary = path.join(directory, '.markdown-studio-' + crypto.randomUUID() + '.tmp');
  let fd, temporaryIdentity;
  let committed = false;
  const checkDirectory = () => directoryUnchanged(directoryIdentity);
  const checkTemporary = async () => {
    if (!temporaryIdentity || !await checkDirectory()) return false;
    try {
      const st = await fsp.lstat(temporary);
      return st.isFile() && !st.isSymbolicLink() && sameNode(st, temporaryIdentity) &&
        fileKey(await fsp.realpath(temporary)) === fileKey(temporary);
    } catch { return false; }
  };
  try {
    // Validate both the user-selected destination snapshot and its real parent
    // before creating *any* temporary file. Recheck after opening the fd before
    // copying document bytes, and once more just before atomic publication.
    // Node has no portable dirfd-relative rename/link; malicious concurrent
    // namespace mutation at the final syscall remains a platform limitation.
    if (!await beforeCommit() || !await checkDirectory()) throw new ConflictError();
    fd = await fsp.open(temporary, 'wx', typeof mode === 'number' ? mode & 0o777 : 0o600);
    temporaryIdentity = await fd.stat();
    if (!await checkTemporary()) throw new ConflictError();
    await fd.writeFile(bytes);
    await fd.sync();
    await fd.close(); fd = null;
    if (!await beforeCommit() || !await checkTemporary()) throw new ConflictError();
    if (exists) {
      // The OS rename commits a completed file atomically. Never delete the
      // destination as a fallback if rename fails (e.g. Windows file locked).
      await fsp.rename(temporary, target);
    } else {
      // An exclusive hard link is an atomic no-overwrite publication. Failure
      // on an unsupported file system is reported without clobbering a target.
      try { await fsp.link(temporary, target); }
      catch (e) { if (e.code === 'EEXIST') throw new ConflictError(); throw e; }
    }
    committed = true;
    // Best-effort directory fsync makes the rename/link durable on supported
    // filesystems. Windows does not generally permit opening a directory fd.
    try {
      if (await checkDirectory()) {
        const dirFd = await fsp.open(directory, fs.constants.O_RDONLY);
        try { if (sameNode(await dirFd.stat(), directoryIdentity)) await dirFd.sync(); }
        finally { await dirFd.close(); }
      }
    } catch {}
  } finally {
    if (fd) await fd.close().catch(() => {});
    // Never remove a path after the parent or the temporary inode is replaced,
    // even if a previously created temp file remains in the old directory.
    if (await checkTemporary()) await fsp.unlink(temporary).catch((e) => {
      if (e.code !== 'ENOENT' && !committed) throw e;
    });
  }
}
const IMAGE_TYPES = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp', '.ico': 'image/x-icon'
};
function relativeAssetPath(relativePath) {
  if (typeof relativePath !== 'string' || relativePath.length === 0 || relativePath.length > 4096) return null;
  // Drop query/fragment before decoding to allow e.g. an encoded %23 in names.
  let value;
  try { value = decodeURIComponent(relativePath.split(/[?#]/, 1)[0]); }
  catch { return null; }
  value = value.replace(/\\/g, '/');
  if (!value || value.includes(':') || value.startsWith('/') || /[\x00-\x1f\x7f]/.test(value) ||
      /%(?:2e|2f|5c|00|3a)/i.test(value) ||
      value.split('/').some((s) => !s || s === '..' || (process.platform === 'win32' && /[. ]$/.test(s)))) return null;
  return value.split('/').join(path.sep);
}
const MAX_IMAGE_AXIS = 16384;
const MAX_IMAGE_PIXELS = 64 * 1024 * 1024;
function reasonableDimensions(width, height) {
  return Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0 &&
    width <= MAX_IMAGE_AXIS && height <= MAX_IMAGE_AXIS && width * height <= MAX_IMAGE_PIXELS;
}
function bmpDimensions(bytes, offset = 14) {
  const header = bytes.readUInt32LE(offset);
  if (header === 12) return [bytes.readUInt16LE(offset+4), bytes.readUInt16LE(offset+6)];
  if (header < 40 || offset + header > bytes.length) return null;
  return [bytes.readInt32LE(offset+4), Math.abs(bytes.readInt32LE(offset+8))];
}
function jpegDimensions(bytes) {
  const sof = new Set([0xc0,0xc1,0xc2,0xc3,0xc5,0xc6,0xc7,0xc9,0xca,0xcb,0xcd,0xce,0xcf]);
  for (let i=2; i+4<bytes.length;) {
    if (bytes[i++]!==0xff) return null;
    while (bytes[i]===0xff) i++;
    const marker=bytes[i++];
    if (marker===0xda || marker===0xd9) return null;
    if (marker===0x01 || (marker>=0xd0 && marker<=0xd7)) continue;
    const len=bytes.readUInt16BE(i);
    if (len<2 || i+len>bytes.length) return null;
    if (sof.has(marker)) return len>=8 ? [bytes.readUInt16BE(i+5),bytes.readUInt16BE(i+3)] : null;
    i+=len;
  }
  return null;
}
function webpDimensions(bytes) {
  const kind=bytes.toString('ascii',12,16);
  if (kind==='VP8X') return [bytes.readUIntLE(24,3)+1,bytes.readUIntLE(27,3)+1];
  if (kind==='VP8L' && bytes[20]===0x2f) {
    const wh=bytes.readUInt32LE(21);
    return [(wh&0x3fff)+1,((wh>>>14)&0x3fff)+1];
  }
  if (kind==='VP8 ' && bytes.subarray(23,26).equals(Buffer.from([0x9d,0x01,0x2a]))) {
    return [bytes.readUInt16LE(26)&0x3fff,bytes.readUInt16LE(28)&0x3fff];
  }
  return null;
}
function validIco(bytes) {
  if (bytes.length<22 || bytes.readUInt16LE(0)!==0 || bytes.readUInt16LE(2)!==1) return false;
  const count=bytes.readUInt16LE(4);
  if (!count || count>32 || 6+16*count>bytes.length) return false;
  for (let i=0;i<count;i++) {
    const j=6+16*i, width=bytes[j]||256,height=bytes[j+1]||256;
    const size=bytes.readUInt32LE(j+8), offset=bytes.readUInt32LE(j+12);
    if (offset<6+16*count || size<12 || offset+size>bytes.length) return false;
    const entry=bytes.subarray(offset,offset+size);
    if (entry.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) {
      if (!validImageBytes(entry,'image/png') || entry.readUInt32BE(16)!==width || entry.readUInt32BE(20)!==height) return false;
    } else {
      const d=bmpDimensions(entry,0);
      if (!d || d[0]!==width || (d[1]!==height && d[1]!==height*2)) return false;
    }
  }
  return true;
}
function validImageBytes(bytes, mime) {
  try {
    let d;
    if (mime === 'image/png') {
      if (bytes.length<33 || !bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])) ||
          bytes.readUInt32BE(8)!==13 || bytes.toString('ascii',12,16)!=='IHDR') return false;
      d=[bytes.readUInt32BE(16),bytes.readUInt32BE(20)];
    } else if (mime==='image/jpeg') {
      if (bytes.length<12 || bytes[0]!==0xff || bytes[1]!==0xd8 || bytes[2]!==0xff) return false;
      d=jpegDimensions(bytes);
    } else if (mime==='image/gif') {
      if (bytes.length<13 || !['GIF87a','GIF89a'].includes(bytes.toString('ascii',0,6))) return false;
      d=[bytes.readUInt16LE(6),bytes.readUInt16LE(8)];
    } else if (mime==='image/webp') {
      if (bytes.length<26 || bytes.toString('ascii',0,4)!=='RIFF' || bytes.toString('ascii',8,12)!=='WEBP') return false;
      d=webpDimensions(bytes);
    } else if (mime==='image/bmp') {
      if (bytes.length<26 || bytes.toString('ascii',0,2)!=='BM') return false;
      d=bmpDimensions(bytes);
    } else if (mime==='image/x-icon') return validIco(bytes);
    else return false;
    return !!d && reasonableDimensions(...d);
  } catch { return false; }
}
async function readLocalAsset(record, relativePath) {
  const rel = relativeAssetPath(relativePath);
  if (!record || !rel) return null;
  try {
    if (record.parentIdentity && !await directoryUnchanged(record.parentIdentity)) return null;
    const candidate = path.resolve(record.parent, rel);
    if (!within(record.parent, candidate)) return null;
    const actual = await fsp.realpath(candidate);
    if (!within(record.parent, actual)) return null;
    const mime = IMAGE_TYPES[path.extname(actual).toLowerCase()];
    if (!mime) return null; // SVG files are deliberately unsupported in MVP.
    const snap = await snapshot(actual, 16 * 1024 * 1024);
    if (!within(record.parent, snap.path) || !validImageBytes(snap.bytes, mime) ||
        (record.parentIdentity && !await directoryUnchanged(record.parentIdentity))) return null;
    return 'data:' + mime + ';base64,' + snap.bytes.toString('base64');
  } catch { return null; }
}

module.exports = {
  MAX_DOCUMENT_BYTES, DOC_EXTENSIONS, ConflictError, fileKey, validatePath, validateText, within,
  normalize, normalizedEol, normalizedEncoding, decodeDocument, encodeDocument, readDocument,
  toFileInfo, saveData, unchanged, destinationInfo, destinationUnchanged, atomicWrite, readLocalAsset,
  validImageBytes, directoryUnchanged
};
