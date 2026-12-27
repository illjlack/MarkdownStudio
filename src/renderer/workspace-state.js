// An editor tab owns one canonical Markdown source, the last successfully
// persisted source baseline, and transient view/recovery state. No renderer
// generated HTML is ever stored as the document.
export const MAX_TABS = 24;
let sequence = 0;
const validId = /^[A-Za-z0-9_-]{1,64}$/;
const makeId = () => globalThis.crypto?.randomUUID?.() || ('tab-' + Date.now() + '-' + ++sequence);
export const normalize = value => String(value ?? '').replace(/\r\n?/g, '\n');
export const dirty = tab => !!tab?.forcedDirty || (!!tab && tab.text !== tab.base);
export function documentKey(path) {
  if (typeof path !== 'string' || !path) return null;
  // Native returns canonical, absolute, real paths. Keep case-sensitive Unix
  // paths distinct, but Windows drive and UNC paths compare case-insensitively.
  if (/^(?:[A-Za-z]:[\\/]|[\\/]{2})/.test(path)) return path.replace(/\//g,'\\').toLowerCase();
  return path;
}
export function createTab(info = {}, { placeholder = false, id = info.tabId } = {}) {
  const text = normalize(info.text);
  if (id !== undefined && (typeof id !== 'string' || !validId.test(id))) throw new Error('无效的标签 ID');
  return {
    id: id || makeId(),
    path: info.path || null, name: info.name || '未命名.md', text, base: text,
    bom: !!info.bom, eol: info.eol || 'LF', encoding: info.encoding || 'utf8',
    mtimeMs: info.path ? (info.mtimeMs ?? null) : null,
    forcedDirty: !!info.recovered, conflict: !!info.conflict, placeholder,
    editorSnapshot: null, previewScroll: 0, editVersion: 0, assetVersion: 0,
    pendingIME:false, imeEpoch:0, cellDraft:false, needsLiveRefresh:false,
    draftStatus: '', draftError: false, draft: null,
  };
}
export const isWelcome = tab => !!tab?.placeholder && !tab.path && !dirty(tab);
export function destinationMatches(tabs, path, exceptId = null) {
  const key = documentKey(path);
  return key === null ? null : tabs.find(t => t.id !== exceptId && documentKey(t.path) === key) || null;
}
export function nativeTabState(tabs, activeId) {
  return { activeId, tabs: tabs.map(tab => ({id:tab.id,path:tab.path,name:tab.name,dirty:dirty(tab)||tab.pendingIME||!!tab.cellDraft,editVersion:tab.editVersion})) };
}
