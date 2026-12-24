'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const files = require('./file-utils.cjs');

const STATE_NAME = 'markdown-studio-state-v1.json';
const MAX_STATE_BYTES = 32 * 1024 * 1024;
const MAX_RECENT = 12;
const STATE_EXT = new Set(['.json']);
const FORMATS = new Set(['utf8', 'utf16le', 'utf16be']);
const EOLS = new Set(['\n', '\r\n', '\r', 'LF', 'CRLF', 'CR']);
const DRAFT_KEYS = ['path', 'name', 'text', 'bom', 'eol', 'encoding', 'mtimeMs'];
const STAT_KEYS = ['size', 'mtimeMs', 'ctimeMs', 'dev', 'ino'];
const corrupt = () => new Error('本地草稿/最近文件数据无效，原数据未覆盖。');

function shape(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key));
}
function validTime(value) {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 8.64e15;
}
function validName(value) {
  return typeof value === 'string' && value.length >= 1 && value.length <= 255 && !/[\/\\\x00-\x1f\x7f]/.test(value);
}
function documentPath(input) {
  const result = files.validatePath(input);
  if (!files.DOC_EXTENSIONS.has(path.extname(result).toLowerCase())) throw corrupt();
  return result;
}
function baselineFor(record) {
  return {
    sha256: record.sha256,
    stat: Object.fromEntries(STAT_KEYS.map((key) => [key, record.stat[key]]))
  };
}
function validateBaseline(baseline, mtimeMs) {
  if (!shape(baseline, ['sha256', 'stat']) ||
      typeof baseline.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(baseline.sha256) ||
      !shape(baseline.stat, STAT_KEYS)) throw corrupt();
  const { size, dev, ino, ctimeMs, mtimeMs: originalMtime } = baseline.stat;
  if (!Number.isSafeInteger(size) || size < 0 || size > files.MAX_DOCUMENT_BYTES ||
      !Number.isInteger(dev) || dev < 0 || !Number.isInteger(ino) || ino < 0 ||
      !validTime(ctimeMs) || !validTime(originalMtime) || originalMtime !== mtimeMs) throw corrupt();
  return baseline;
}
function validateDraft(args) {
  if (!shape(args, DRAFT_KEYS) || !validName(args.name) || typeof args.bom !== 'boolean' ||
      !EOLS.has(args.eol) || !FORMATS.has(args.encoding) ||
      (args.encoding !== 'utf8' && !args.bom)) throw new Error('无效的草稿格式。');
  const text = files.normalize(files.validateText(args.text));
  if (text.includes('\0')) throw new Error('无效的草稿文本。');
  const p = args.path === null ? null : documentPath(args.path);
  if (p === null ? args.mtimeMs !== null :
      !validTime(args.mtimeMs) || path.basename(p) !== args.name) throw new Error('无效的草稿文件信息。');
  return {
    path: p, name: args.name, text, bom: args.bom,
    eol: files.normalizedEol(args.eol), encoding: args.encoding, mtimeMs: args.mtimeMs
  };
}
function createDraft(args, record) {
  const draft = validateDraft(args);
  if (draft.path !== null) {
    if (!record || files.fileKey(record.path) !== files.fileKey(draft.path) ||
        record.stat.mtimeMs !== draft.mtimeMs || record.bom !== draft.bom ||
        record.eol !== draft.eol || record.encoding !== draft.encoding) {
      throw new Error('草稿来源未授权或文件版本不一致。');
    }
    draft.path = record.path;
  }
  return { ...draft, baseline: draft.path === null ? null : baselineFor(record), updatedAt: Date.now() };
}
function validateSavedDraft(value) {
  if (!shape(value, [...DRAFT_KEYS, 'baseline', 'updatedAt']) || !validTime(value.updatedAt)) throw corrupt();
  const draft = validateDraft(Object.fromEntries(DRAFT_KEYS.map((key) => [key, value[key]])));
  if (draft.path === null) {
    if (value.baseline !== null) throw corrupt();
  } else {
    validateBaseline(value.baseline, draft.mtimeMs);
  }
  return { ...draft, baseline: value.baseline, updatedAt: value.updatedAt };
}
function validateRecent(value) {
  if (!shape(value, ['path', 'name', 'openedAt']) || !validTime(value.openedAt) || !validName(value.name)) throw corrupt();
  const p = documentPath(value.path);
  if (path.basename(p) !== value.name) throw corrupt();
  return { path: p, name: value.name, openedAt: value.openedAt };
}
function decodeState(buffer) {
  let parsed;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer));
  } catch { throw corrupt(); }
  if (!shape(parsed, ['version', 'recent', 'draft']) || parsed.version !== 1 ||
      !Array.isArray(parsed.recent) || parsed.recent.length > MAX_RECENT) throw corrupt();
  const entries = parsed.recent.map(validateRecent);
  if (new Set(entries.map((entry) => files.fileKey(entry.path))).size !== entries.length) throw corrupt();
  return { version: 1, recent: entries, draft: parsed.draft === null ? null : validateSavedDraft(parsed.draft) };
}

async function readState(userData) {
  await fsp.mkdir(userData, { recursive: true, mode: 0o700 });
  const filename = path.join(await fsp.realpath(userData), STATE_NAME);
  const dest = await files.destinationInfo(filename, STATE_EXT);
  if (!dest.stat) return { dest, data: { version: 1, recent: [], draft: null } };
  if (dest.stat.size > MAX_STATE_BYTES) throw corrupt();
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  const fd = await fsp.open(dest.path, flags);
  let bytes;
  try {
    const st = await fd.stat();
    if (!st.isFile() || st.size !== dest.stat.size || st.ino !== dest.stat.ino ||
        st.dev !== dest.stat.dev || st.mtimeMs !== dest.stat.mtimeMs || st.ctimeMs !== dest.stat.ctimeMs) throw corrupt();
    bytes = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await fd.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) throw corrupt();
      offset += bytesRead;
    }
    const after = await fd.stat();
    if (after.size !== st.size || after.mtimeMs !== st.mtimeMs || after.ctimeMs !== st.ctimeMs ||
        !await files.destinationUnchanged(dest)) throw corrupt();
  } finally { await fd.close(); }
  return { dest, data: decodeState(bytes) };
}

async function restoreDraft(draft) {
  let record = null;
  if (draft.path !== null) {
    try {
      const candidate = await files.readDocument(draft.path, { canonicalOnly: true });
      if (candidate.sha256 === draft.baseline.sha256 &&
          STAT_KEYS.every((key) => candidate.stat[key] === draft.baseline.stat[key]) &&
          candidate.bom === draft.bom && candidate.eol === draft.eol &&
          candidate.encoding === draft.encoding) record = candidate;
    } catch { /* Original missing, replaced, moved or inaccessible: detached recovery. */ }
  }
  const conflict = draft.path !== null && !record;
  const info = {
    path: record ? record.path : null,
    name: draft.name,
    text: draft.text, bom: draft.bom, eol: draft.eol, encoding: draft.encoding,
    mtimeMs: record ? record.stat.mtimeMs : null,
    recovered: true, originalPath: draft.path, conflict
  };
  return { info, record };
}

/**
 * One local state file, serialized, size limited and atomically replaced.
 * Unknown/corrupt/external state is never rewritten. An unresolved startup
 * draft freezes save/clear operations, but does not stop ordinary documents.
 */
class SessionState {
  constructor(userData) {
    this.userData = files.validatePath(userData);
    this.chain = Promise.resolve();
    this.loaded = null;
    this.recoveryPending = false;
    this.draftRevision = 0;
    this.clearPermit = null;
  }
  run(handler) {
    const task = this.chain.then(async () => {
      if (!this.loaded) {
        this.loaded = await readState(this.userData);
        this.recoveryPending = this.loaded.data.draft !== null;
      }
      return handler(this.loaded.data);
    });
    this.chain = task.catch(() => {});
    return task;
  }
  async commit(next) {
    const bytes = Buffer.from(JSON.stringify(next), 'utf8');
    if (bytes.length > MAX_STATE_BYTES) throw new Error('草稿超过本地恢复数据大小限制。');
    const dest = this.loaded.dest;
    await files.atomicWrite(dest.path, bytes, {
      beforeCommit: () => files.destinationUnchanged(dest), exists: !!dest.stat, mode: 0o600
    });
    const current = await files.destinationInfo(dest.path, STATE_EXT);
    if (!current.stat) throw new Error('本地恢复数据提交失败。');
    this.loaded = { dest: current, data: next };
  }
  listRecent() {
    return this.run((state) => state.recent.map((entry) => ({ ...entry })));
  }
  rememberRecent(filename) {
    const p = documentPath(filename);
    const entry = validateRecent({ path: p, name: path.basename(p), openedAt: Date.now() });
    return this.run(async (state) => {
      const recent = [entry, ...state.recent.filter((old) => files.fileKey(old.path) !== files.fileKey(p))]
        .slice(0, MAX_RECENT);
      await this.commit({ ...state, recent });
      return true;
    });
  }
  openRecent(request) {
    return this.run(async (state) => {
      const p = documentPath(request);
      const entry = state.recent.find((item) => files.fileKey(item.path) === files.fileKey(p));
      if (!entry) return null;
      // Canonical-only read rejects a replaced symlink/directory before reading.
      return files.readDocument(entry.path, { canonicalOnly: true });
    });
  }
  saveDraft(args, record) {
    const draft = createDraft(args, record);
    return this.run(async (state) => {
      if (this.recoveryPending) return false;
      await this.commit({ ...state, draft });
      this.draftRevision++;
      this.clearPermit = null;
      return true;
    });
  }
  recoverDraft(decide) {
    return this.run(async (state) => {
      if (!this.recoveryPending || state.draft === null) return null;
      const choice = await decide({ name: state.draft.name, updatedAt: state.draft.updatedAt });
      if (choice === 'later') return null;
      if (choice === 'discard') {
        await this.commit({ ...state, draft: null });
        this.recoveryPending = false;
        this.draftRevision++;
        this.clearPermit = null;
        return null;
      }
      if (choice !== 'restore') return null;
      const restored = await restoreDraft(state.draft);
      this.recoveryPending = false;
      return restored;
    });
  }
  captureClear() {
    return this.run(() => this.recoveryPending ? null : this.draftRevision);
  }
  grantClear(ticket) {
    return this.run(() => {
      if (ticket === null || this.recoveryPending || ticket !== this.draftRevision) return false;
      this.clearPermit = ticket;
      return true;
    });
  }
  clearDraft({ cleanCurrent = null } = {}) {
    return this.run(async (state) => {
      if (this.recoveryPending) return false;
      if (state.draft === null) return true;
      // A clean, non-pending active document represents actual undo-to-base.
      // Otherwise a verified save/discard grants only its exact draft version.
      const clean = cleanCurrent && cleanCurrent.name === state.draft.name &&
        (state.draft.path === null ? cleanCurrent.path === null :
          typeof cleanCurrent.path === 'string' && files.fileKey(state.draft.path) === files.fileKey(cleanCurrent.path));
      if (!clean && this.clearPermit !== this.draftRevision) return false;
      await this.commit({ ...state, draft: null });
      this.draftRevision++;
      this.clearPermit = null;
      return true;
    });
  }
}

module.exports = { SessionState, STATE_NAME, MAX_STATE_BYTES, MAX_RECENT };
