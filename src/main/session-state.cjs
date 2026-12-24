'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const files = require('./file-utils.cjs');

const STATE_NAME = 'markdown-studio-state-v1.json';
// Keep the original filename so a 0.2 profile is directly migrated without
// copying or deleting its only recovery file.
const MAX_STATE_BYTES = 64 * 1024 * 1024;
const MAX_DRAFTS = 24;
const LEGACY_TAB = 'legacy';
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
function validateTabId(value = LEGACY_TAB) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(value)) {
    throw new Error('无效的标签页标识。');
  }
  return value;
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
  if (!parsed || !Array.isArray(parsed.recent) || parsed.recent.length > MAX_RECENT) throw corrupt();
  const entries = parsed.recent.map(validateRecent);
  if (new Set(entries.map((entry) => files.fileKey(entry.path))).size !== entries.length) throw corrupt();
  if (parsed.version === 1 && shape(parsed, ['version', 'recent', 'draft'])) {
    return { version: 1, recent: entries, drafts: parsed.draft === null ? [] :
      [{ tabId: LEGACY_TAB, ...validateSavedDraft(parsed.draft) }] };
  }
  if (parsed.version !== 2 || !shape(parsed, ['version', 'recent', 'drafts']) ||
      !Array.isArray(parsed.drafts) || parsed.drafts.length > MAX_DRAFTS) throw corrupt();
  const drafts = parsed.drafts.map((item) => {
    if (!shape(item, ['tabId', ...DRAFT_KEYS, 'baseline', 'updatedAt'])) throw corrupt();
    const { tabId, ...draft } = item;
    return { tabId: validateTabId(tabId), ...validateSavedDraft(draft) };
  });
  if (new Set(drafts.map((draft) => draft.tabId)).size !== drafts.length) throw corrupt();
  return { version: 2, recent: entries, drafts };
}

async function readState(userData) {
  await fsp.mkdir(userData, { recursive: true, mode: 0o700 });
  const filename = path.join(await fsp.realpath(userData), STATE_NAME);
  const dest = await files.destinationInfo(filename, STATE_EXT);
  if (!dest.stat) return { dest, data: { version: 1, recent: [], drafts: [] } };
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
 * One local state file with per-tab versions and recovery locks. Existing v1
 * profiles are accepted directly. Legacy-only callers continue to emit the
 * v1 shape until the first real multi-tab operation, then commit v2 atomically.
 * A deferred old tab never prevents another (different id) from protecting
 * its own edits, and never gets overwritten or cleared by unrelated activity.
 */
class SessionState {
  constructor(userData) {
    this.userData = files.validatePath(userData);
    this.chain = Promise.resolve();
    this.loaded = null;
    this.pending = new Set();
    this.revisions = new Map();
    this.clearPermits = new Map();
  }
  run(handler) {
    const task = this.chain.then(async () => {
      if (!this.loaded) {
        this.loaded = await readState(this.userData);
        this.pending = new Set(this.loaded.data.drafts.map((draft) => draft.tabId));
      }
      return handler(this.loaded.data);
    });
    this.chain = task.catch(() => {});
    return task;
  }
  versionOf(tabId) { return this.revisions.get(tabId) || 0; }
  bump(tabId) {
    this.revisions.set(tabId, this.versionOf(tabId) + 1);
    this.clearPermits.delete(tabId);
  }
  async commit(next, { guard = () => true } = {}) {
    const version = next.version === 2 || next.drafts.some((draft) => draft.tabId !== LEGACY_TAB) ? 2 : 1;
    const checked = { ...next, version };
    let stored = checked;
    if (version === 1) {
      const item = checked.drafts[0];
      const draft = item ? Object.fromEntries(Object.entries(item).filter(([key]) => key !== 'tabId')) : null;
      stored = { version: 1, recent: checked.recent, draft };
    }
    const bytes = Buffer.from(JSON.stringify(stored), 'utf8');
    if (bytes.length > MAX_STATE_BYTES) throw new Error('草稿超过本地恢复数据大小限制。');
    const dest = this.loaded.dest;
    await files.atomicWrite(dest.path, bytes, {
      beforeCommit: async () => guard() && await files.destinationUnchanged(dest) && guard(),
      exists: !!dest.stat, mode: 0o600
    });
    const current = await files.destinationInfo(dest.path, STATE_EXT);
    if (!current.stat) throw new Error('本地恢复数据提交失败。');
    this.loaded = { dest: current, data: checked };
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
      return files.readDocument(entry.path, { canonicalOnly: true });
    });
  }
  saveDraft(args, record) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('无效的草稿。');
    const { tabId: requestedId, ...payload } = args;
    const tabId = validateTabId(requestedId);
    const draft = { tabId, ...createDraft(payload, record) };
    return this.run(async (state) => {
      if (this.pending.has(tabId)) return false;
      const others = state.drafts.filter((old) => old.tabId !== tabId);
      if (others.length >= MAX_DRAFTS) return false;
      await this.commit({ ...state, drafts: [...others, draft] });
      this.bump(tabId);
      return true;
    });
  }
  // Legacy entry-point retains its original one-draft confirmation contract.
  recoverDraft(decide) {
    return this.run(async (state) => {
      const draft = state.drafts.find((item) => item.tabId === LEGACY_TAB && this.pending.has(item.tabId));
      if (!draft) return null;
      const choice = await decide({ name: draft.name, updatedAt: draft.updatedAt });
      if (choice === 'discard') {
        await this.commit({ ...state, drafts: state.drafts.filter((item) => item.tabId !== LEGACY_TAB) });
        this.pending.delete(LEGACY_TAB);
        this.bump(LEGACY_TAB);
        return null;
      }
      if (choice !== 'restore') return null;
      const restored = await restoreDraft(draft);
      this.pending.delete(LEGACY_TAB);
      return restored;
    });
  }
  recoverDrafts(decide) {
    return this.run(async (state) => {
      const pending = state.drafts.filter((item) => this.pending.has(item.tabId));
      if (!pending.length) return [];
      const choice = await decide(pending.map(({ tabId, name, updatedAt }) => ({ tabId, name, updatedAt })));
      if (choice === 'discard') {
        const ids = new Set(pending.map((item) => item.tabId));
        await this.commit({ ...state, drafts: state.drafts.filter((item) => !ids.has(item.tabId)) });
        for (const tabId of ids) {
          this.pending.delete(tabId);
          this.bump(tabId);
        }
        return [];
      }
      if (choice !== 'restore') return [];
      const restored = [];
      const seenPaths = new Set();
      for (const draft of pending) {
        const result = await restoreDraft(draft);
        // If multiple historical editors referred to one physical document,
        // authorize only one to save at that path. Others recover detached.
        if (result.record) {
          const key = files.fileKey(result.record.path);
          if (seenPaths.has(key)) {
            result.record = null;
            result.info.path = null;
            result.info.mtimeMs = null;
            result.info.conflict = true;
          } else seenPaths.add(key);
        }
        restored.push({ record: result.record, info: { tabId: draft.tabId, ...result.info } });
      }
      for (const draft of pending) this.pending.delete(draft.tabId);
      return restored;
    });
  }
  captureClear(tabId = LEGACY_TAB) {
    tabId = validateTabId(tabId);
    return this.run(() => this.pending.has(tabId) ? null : Object.freeze({
      tabId, revision: this.versionOf(tabId)
    }));
  }
  grantClear(ticket, tabId = LEGACY_TAB) {
    tabId = validateTabId(tabId);
    return this.run(() => {
      if (!ticket || ticket.tabId !== tabId || this.pending.has(tabId) ||
          ticket.revision !== this.versionOf(tabId)) return false;
      this.clearPermits.set(tabId, ticket.revision);
      return true;
    });
  }
  clearDraft({ cleanCurrent = null, tabId = LEGACY_TAB } = {}) {
    tabId = validateTabId(tabId);
    return this.run(async (state) => {
      if (this.pending.has(tabId)) return false;
      const draft = state.drafts.find((item) => item.tabId === tabId);
      if (!draft) return true;
      const clean = cleanCurrent && cleanCurrent.name === draft.name &&
        (draft.path === null ? cleanCurrent.path === null :
          typeof cleanCurrent.path === 'string' && files.fileKey(draft.path) === files.fileKey(cleanCurrent.path));
      if (!clean && this.clearPermits.get(tabId) !== this.versionOf(tabId)) return false;
      await this.commit({ ...state, drafts: state.drafts.filter((item) => item.tabId !== tabId) });
      this.bump(tabId);
      return true;
    });
  }
  // Native window-close confirmation authorizes only the listed active tabs.
  // Defer-pending IDs are still untouchable even on aggregate discard.
  clearConfirmedTabs(tabIds, { tickets = null, guard = () => true } = {}) {
    if (!Array.isArray(tabIds) || tabIds.length > MAX_DRAFTS) throw new Error('无效的标签页列表。');
    const requested = new Set(tabIds.map(validateTabId));
    return this.run(async (state) => {
      if (!guard()) return false;
      const cleared = state.drafts.filter((item) => requested.has(item.tabId) && !this.pending.has(item.tabId));
      if (!cleared.length) return true;
      // A concurrently protected edit must not be erased by an older prompt.
      if (tickets && cleared.some(({tabId}) => {
        const ticket = tickets.get(tabId);
        return !ticket || ticket.tabId !== tabId || ticket.revision !== this.versionOf(tabId);
      })) return false;
      const ids = new Set(cleared.map((item) => item.tabId));
      await this.commit({ ...state, drafts: state.drafts.filter((item) => !ids.has(item.tabId)) }, { guard });
      for (const id of ids) this.bump(id);
      return true;
    });
  }
}

module.exports = { SessionState, STATE_NAME, MAX_STATE_BYTES, MAX_RECENT, MAX_DRAFTS, LEGACY_TAB, validateTabId };
