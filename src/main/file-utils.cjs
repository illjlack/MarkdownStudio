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

async function snapshot(filename, maxBytes = MAX_DOCUMENT_BYTES, { canonicalOnly = false } = {}) {
  const input = validatePath(filename);
  const real = await fsp.realpath(input);
  if (canonicalOnly && fileKey(real) !== fileKey(input)) throw new ConflictError();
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
        !sameIdentity(identity(b), identity(disk)) || fileKey(realNow) !== fileKey(real)) throw new ConflictError();
    return { path: real, bytes, sha256: hash(bytes), stat: identity(b) };
  } finally { await fd.close(); }
}
async function readDocument(filename, options = {}) {
  extensionAllowed(filename);
  const snap = await snapshot(filename, MAX_DOCUMENT_BYTES, options);
  extensionAllowed(snap.path);
  const format = decodeDocument(snap.bytes);
  const parent = await fsp.realpath(path.dirname(snap.path));
  return { ...snap, ...format, parent };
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
    const current = await snapshot(record.path);
    return fileKey(current.path) === fileKey(record.path) && sameIdentity(current.stat, record.stat) && current.sha256 === record.sha256;
  } catch { return false; }
}

async function destinationInfo(filename, extensions) {
  const input = validatePath(filename);
  extensionAllowed(input, extensions);
  const parent = await fsp.realpath(path.dirname(input));
  const candidate = path.join(parent, path.basename(input));
  try {
    // Fail closed on symlinks/reparse targets, rather than overwriting a second
    // path the user did not select in the save/export dialog.
    const lstat = await fsp.lstat(candidate);
    if (lstat.isSymbolicLink() || !lstat.isFile()) throw new Error('不能覆盖符号链接或非普通文件。');
    const real = await fsp.realpath(candidate);
    if (fileKey(real) !== fileKey(candidate)) throw new Error('目标路径已改变。');
    return { path: candidate, stat: identity(lstat) };
  } catch (e) {
    if (e.code === 'ENOENT') return { path: candidate, stat: null };
    throw e;
  }
}
async function destinationUnchanged(dest) {
  try {
    const st = await fsp.lstat(dest.path);
    return !!dest.stat && st.isFile() && !st.isSymbolicLink() && sameIdentity(identity(st), dest.stat) &&
      fileKey(await fsp.realpath(dest.path)) === fileKey(dest.path);
  } catch (e) { return !dest.stat && e.code === 'ENOENT'; }
}
async function atomicWrite(filename, bytes, { beforeCommit = async () => true, exists = true, mode } = {}) {
  const target = validatePath(filename);
  const directory = path.dirname(target);
  const temporary = path.join(directory, '.markdown-studio-' + crypto.randomUUID() + '.tmp');
  let fd;
  let created = false;
  try {
    fd = await fsp.open(temporary, 'wx', typeof mode === 'number' ? mode & 0o777 : 0o600);
    created = true;
    await fd.writeFile(bytes);
    await fd.sync();
    await fd.close(); fd = null;
    if (!await beforeCommit()) throw new ConflictError();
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
  } finally {
    if (fd) await fd.close().catch(() => {});
    // Only a uniquely named file we exclusively created, never a selected file.
    if (created) await fsp.unlink(temporary).catch((e) => { if (e.code !== 'ENOENT') throw e; });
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
  if (!value || value.includes(':') || value.startsWith('/') || value.includes('\0') ||
      value.split('/').some((s) => s === '..' || /^[\u0000-\u001f]/.test(s))) return null;
  return value.split('/').join(path.sep);
}
function validImageBytes(bytes, mime) {
  if (mime === 'image/png') return bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
  if (mime === 'image/jpeg') return bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (mime === 'image/gif') return ['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6));
  if (mime === 'image/webp') return bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
  if (mime === 'image/bmp') return bytes.toString('ascii', 0, 2) === 'BM';
  if (mime === 'image/x-icon') return bytes.length >= 6 && bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 1 && bytes[3] === 0;
  return false;
}
async function readLocalAsset(record, relativePath) {
  const rel = relativeAssetPath(relativePath);
  if (!record || !rel) return null;
  try {
    const candidate = path.resolve(record.parent, rel);
    if (!within(record.parent, candidate)) return null;
    const actual = await fsp.realpath(candidate);
    if (!within(record.parent, actual)) return null;
    const mime = IMAGE_TYPES[path.extname(actual).toLowerCase()];
    if (!mime) return null; // SVG files are deliberately unsupported in MVP.
    const snap = await snapshot(actual, 16 * 1024 * 1024);
    if (!within(record.parent, snap.path) || !validImageBytes(snap.bytes, mime)) return null;
    return 'data:' + mime + ';base64,' + snap.bytes.toString('base64');
  } catch { return null; }
}

module.exports = {
  MAX_DOCUMENT_BYTES, DOC_EXTENSIONS, ConflictError, fileKey, validatePath, validateText, within,
  normalize, normalizedEol, normalizedEncoding, decodeDocument, encodeDocument, readDocument,
  toFileInfo, saveData, unchanged, destinationInfo, destinationUnchanged, atomicWrite, readLocalAsset,
  validImageBytes
};
