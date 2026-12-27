// A host may request Save between compositionend and CodeMirror's final
// DOM observer update. Keep the same input boundary in both applications.
export function createCompositionGate(commit) {
  let composing = false, pending = false, timer = null;
  function clear() {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  }
  function flush(changes) {
    clear();
    if (!pending) return;
    pending = false;
    commit(changes);
  }
  function defer() {
    clear();
    timer = setTimeout(flush, 0);
  }
  const active = view => composing || !!view?.composing || !!view?.compositionStarted;
  return {
    active,
    busy: view => active(view) || pending,
    reset() { clear(); composing = pending = false; },
    events: {
      compositionstart() { composing = true; clear(); return false; },
      compositionend() { composing = false; defer(); return false; },
      blur() { if (pending && !composing) defer(); return false; },
    },
    changed(update) {
      const single = !pending && update.transactions.length === 1;
      pending = true;
      if (!composing && !update.view.composing) flush(single ? update.changes : null);
    },
    settle(view) {
      if (active(view)) return false;
      if (pending && timer !== null) flush();
      return !pending;
    },
  };
}

// The native field owns the actual undo stack. Chromium sometimes selects
// the length of the phonetic spelling on undo, including after Escape.
// Restore only the previous selection for a matching pair of values.
export function trackConversions(input) {
  const marks = [];
  let start;
  return {
    begin() {
      start = {before:input.value, from:input.selectionStart, to:input.selectionEnd, direction:input.selectionDirection};
    },
    end() {
      if (start && input.value.length <= 16384 && start.before.length <= 16384) {
        marks.push({...start, after:input.value});
        if (marks.length > 32) marks.shift();
      }
      start = undefined;
    },
    undo(previous) {
      const mark = marks.findLast(m => m.after === previous && m.before === input.value);
      if (mark) input.setSelectionRange(mark.from, mark.to, mark.direction);
    },
  };
}
