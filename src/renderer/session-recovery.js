/**
 * Local crash draft coordinator. Source documents are never auto-saved.
 * Serialize renderer-side draft writes, so closing out one document cannot
 * accidentally erase a later edit while the main-process state I/O is pending.
 */
export function createRecoveryCoordinator(native, { getSession, isDirty, setStatus, delay = 350, tabId = null }) {
  let timer = null;
  let generation = 0;
  let chain = Promise.resolve();
  function queue(work) {
    chain = chain.catch(() => {}).then(work);
    return chain;
  }
  function clear() {
    clearTimeout(timer);
    const current = ++generation;
    if (!native?.clearDraft) return Promise.resolve(false);
    return queue(async () => {
      // A newer change may have scheduled an edit, but clearing the last
      // persisted document before persisting the new snapshot is still valid.
      let ok = false;
      try { ok = !!(await native.clearDraft(...(tabId === null ? [] : [tabId]))); } catch { /* don't lose source text */ }
      if (generation === current) setStatus(ok ? '' : '保留以前的草稿', !ok);
      return ok;
    });
  }
  function writeSnapshot(current) {
    if (generation !== current || !isDirty() || !native?.saveDraft) return Promise.resolve(false);
    const s = getSession();
    const snapshot = {
      path: s.path || null, name: s.name, text: s.text, bom: !!s.bom,
      eol: s.eol, encoding: s.encoding, mtimeMs: s.mtimeMs,
      ...(tabId === null ? {} : {tabId})
    };
    return queue(async () => {
      if (generation !== current) return false;
      let ok = false;
      try { ok = !!(await native.saveDraft(snapshot)); } catch { /* editor remains usable */ }
      if (generation === current) setStatus(ok ? '恢复草稿已保护' : '未能保护草稿，请手动保存', !ok);
      return ok;
    });
  }
  function changed() {
    if (!native?.saveDraft || !native?.clearDraft) return;
    clearTimeout(timer);
    if (!isDirty()) { void clear(); return; }
    const current = ++generation;
    setStatus('保护草稿中…', false);
    timer = setTimeout(() => { void writeSnapshot(current); }, delay);
  }
  // Complete the latest draft write before a native save/discard confirmation.
  // The main process can then bind permission to that exact draft revision.
  function flush() {
    clearTimeout(timer);
    if (!isDirty() || !native?.saveDraft) return chain;
    const current = ++generation;
    return writeSnapshot(current);
  }
  return { changed, clear, flush };
}
