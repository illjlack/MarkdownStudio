import { EditorSelection } from '@codemirror/state';
import { isolateHistory } from '@codemirror/commands';
import { syntaxTree } from '@codemirror/language';
import { BlockType, EditorView } from '@codemirror/view';
import { parseEditableTable, prepareCellChange } from './table-cell-model.js';
import { renderTableCell } from './preview.js';

// One staged cell editor per CodeMirror view. Its draft is never source and
// never read from rendered HTML. The only commit is a validated CM transaction.
const managers = new WeakMap();
const mounts = new WeakMap();
const codeControl = 'button.cm-live-code-language,button.cm-live-code-add-body';
const scopeOf = interaction => typeof interaction.assetScope === 'function'
  ? interaction.assetScope() : interaction.assetScope;

function notifySettled(view) {
  const manager=managers.get(view);
  if(!manager||manager.active||manager.navigation)return;
  // App-level queued external file opens must resume after Esc/cancel as
  // well as after an IME ends. Never call application handlers inside a CM
  // dispatch or between a committed cell and its pending Tab destination.
  queueMicrotask(()=>{
    if(managers.get(view)===manager&&!manager.active&&!manager.navigation){
      const EventType=view.dom.ownerDocument.defaultView.CustomEvent;
      view.dom.dispatchEvent(new EventType('mds-table-cell-settled',{bubbles:true}));
    }
  });
}

function focusCell(mount, row, col) {
  const cell = mount.cells[row]?.[col];
  if (!cell) return false;
  for (const r of mount.cells) for (const c of r) c.tabIndex = c === cell ? 0 : -1;
  cell.focus({ preventScroll: true });
  cell.scrollIntoView({block:'nearest',inline:'nearest'});
  return true;
}

function identity(mount) {
  const { from, to, source } = mount.record.block;
  return { from, to, source, scope: mount.record.mountedScope };
}

function sameIdentity(a, b) {
  return a.from === b.from && a.source === b.source && Object.is(a.scope, b.scope);
}

function currentValue(active) {
  return active.input ? active.input.value : active.value;
}

// A staged draft belongs to the input until a verified CM transaction.
// Report only its location and modified flag, never send draft text.
function reportCell(active) {
  const {row, col, mount} = active;
  mount.interaction.onCellState?.(row + 1, col + 1,
    currentValue(active) !== mount.model.rows[row][col].value);
}

// An independent navigation gesture may arrive after compositionend but
// before its zero-delay settling timer. Consume the final field value now,
// otherwise the browser can Tab to a button that the commit then removes.
function settleCompositionForNavigation(active) {
  if (!active.ending || active.composing) return;
  clearTimeout(active.endTimer);
  active.endTimer = null;
  active.ending = false;
  active.commitOnBlur = false;
  active.value = currentValue(active);
}

function showError(active, text, focus = false) {
  active.message = text;
  if (active.error) {
    active.error.textContent = text;
    active.error.hidden = !text;
    active.input?.setAttribute('aria-invalid', text ? 'true' : 'false');
  }
  if (focus && active.input?.isConnected) active.input.focus({ preventScroll: true });
  else if (focus && !active.input) {
    // A virtualized widget may have left the viewport. Keep its draft in
    // memory and bring the original block back so the user can correct it.
    const { from } = identity(active.mount);
    active.mount.view.dispatch({ effects: EditorView.scrollIntoView(
      Math.min(from, active.mount.view.state.doc.length), { y: 'center' }
    ) });
  }
}

function removeInput(active) {
  clearTimeout(active.endTimer);
  active.endTimer = null;
  clearTimeout(active.rejectedTimer);
  active.rejectedTimer = null;
  if (active.cell?.isConnected && active.nodes) {
    active.cell.classList.remove('cm-live-cell-active');
    active.cell.replaceChildren(...active.nodes);
  }
  active.input = null;
  active.error = null;
  active.cell = null;
  active.nodes = null;
}

function nextCell(mount, row, col, key, backward = false) {
  if (key === 'Enter') {
    const next = row + (backward ? -1 : 1);
    return next >= 0 && next < mount.model.rows.length ? { row: next, col } : null;
  }
  const count = mount.model.rows.length * mount.model.columns;
  const at = row * mount.model.columns + col + (backward ? -1 : 1);
  return at >= 0 && at < count ? {
    row: Math.floor(at / mount.model.columns), col: at % mount.model.columns,
  } : null;
}

function mountIsCurrent(mount) {
  const id = identity(mount);
  return mount.record.alive && Object.is(id.scope, scopeOf(mount.interaction)) &&
    mount.view.state.doc.sliceString(id.from, id.to) === id.source;
}

// A GFM table may consume a following line even if it contains no pipes.
// Keep a blank separator and never move into an adjacent code fence.
function paragraphTarget(mount, before) {
  const {state} = mount.view;
  const {from, to} = mount.record.block;
  const at = before ? from : to;
  const available = before ? at : state.doc.length - at;
  const nearby = before ? state.doc.sliceString(Math.max(0, at - 4), at)
    : state.doc.sliceString(at, Math.min(at + 4, state.doc.length));
  const breaks = (before ? /\n*$/.exec(nearby) : /^\n*/.exec(nearby))[0].length;
  const head = before ? from - 2 : to + 2;
  if (breaks === 2 && available > 2) {
    let node = syntaxTree(state).resolve(head, before ? -1 : 1);
    while (node.parent && node.parent.name !== 'Document') node = node.parent;
    if (node.name === 'Paragraph') return {head};
  }
  // Reuse blank lines. Only an explicit Enter/click may add missing ones.
  const count = Math.max(0, (available === breaks ? 2 : 4) - breaks);
  return {head: before ? head + count : head, changes: count ? {from: at, insert: '\n'.repeat(count)} : null};
}

function leaveTable(mount, direction, row, col) {
  if (!mountIsCurrent(mount)) return;
  const { view, root } = mount;
  const before = direction < 0;
  const target = paragraphTarget(mount, before);
  if (!target.changes) {
    view.dispatch({ selection: EditorSelection.cursor(target.head), scrollIntoView: true, userEvent: 'select.keyboard' });
    view.focus();
    return;
  }
  const button = root.ownerDocument.createElement('button');
  button.type = 'button';
  button.className = 'cm-live-table-exit';
  button.textContent = before ? '在表格前插入正文' : '继续正文';
  button.title = '按 Enter 添加段落，Esc 返回表格';
  button.addEventListener('click', event => {
    event.stopPropagation();
    if (!mountIsCurrent(mount) || mount.interaction.isComposing?.()) return;
    const {head, changes} = paragraphTarget(mount, before);
    view.dispatch({
      changes: changes || undefined,
      selection: EditorSelection.cursor(head),
      userEvent: 'input.tableExit', scrollIntoView: true,
    });
    view.focus();
  });
  button.addEventListener('keydown', event => {
    if (event.key === 'Escape' || event.key === (before ? 'ArrowDown' : 'ArrowUp')) {
      event.preventDefault(); event.stopPropagation();
      focusCell(mount, row, col);
    }
  });
  button.addEventListener('blur', () => { button.remove(); view.requestMeasure(); }, { once: true });
  if (before) root.prepend(button);
  else root.append(button);
  button.focus({preventScroll:true});
  button.scrollIntoView({block:'nearest',inline:'nearest'});
  view.requestMeasure();
}

// Hit-test while the original text is still laid out. Committing a previous
// cell can move this one. DOM and input offsets both count UTF-16 code units,
// but formatted Markdown and escapes have no such 1:1 position mapping.
function plainCellCaret(mount, row, col, event) {
  if (!event.detail) return;
  const text = mount.cells[row][col].firstChild;
  if (text?.nodeType !== 3 || text.nextSibling || text.data !== mount.model.rows[row][col].value) return;
  const doc = text.ownerDocument;
  const {clientX:x, clientY:y} = event;
  const hit = doc.caretPositionFromPoint?.(x, y);
  if (hit) return hit.offsetNode === text ? hit.offset : undefined;
  const range = doc.caretRangeFromPoint?.(x, y);
  if (range?.startContainer === text) return range.startOffset;
}

function navigate(mount, nav) {
  if (nav.exit) leaveTable(mount, nav.exit, nav.row, nav.col);
  else if (nav.focusOnly) focusCell(mount, nav.row, nav.col);
  else beginCell(mount, nav.row, nav.col, {select:!nav.selection, selection:nav.selection, caret:nav.caret});
}

function beginCell(mount, row, col, { restored = null, select = false, selection, caret, preventScroll = false } = {}) {
  const manager = managers.get(mount.view);
  const cell = mount.cells[row]?.[col];
  if (!cell || !mountIsCurrent(mount) || mount.view.composing || mount.view.compositionStarted ||
      mount.interaction.isComposing?.()) return false;
  if (manager.active && manager.active !== restored) {
    if (manager.active.mount === mount && manager.active.row === row && manager.active.col === col) {
      manager.active.input?.focus({ preventScroll: true });
      return true;
    }
    if (!finishTableCell(mount.view, { focus: false })) return false;
    if (!mountIsCurrent(mount)) return false;
  }
  const value = restored ? restored.value : mount.model.rows[row][col].value;
  const doc = mount.root.ownerDocument;
  // Use the space already occupied by a wrapped row. The source still has
  // exactly one logical line, and short rows keep native single-line editing.
  const wrapped = cell.clientHeight >= 2 * parseFloat(doc.defaultView.getComputedStyle(cell).lineHeight);
  const input = doc.createElement(wrapped ? 'textarea' : 'input');
  if (wrapped) input.rows = 1;
  else input.type = 'text';
  input.className = 'cm-live-cell-input';
  input.value = value;
  input.title = '编辑 Markdown 单元格；Enter/Tab 确认，Esc 取消；竖线用 \\|';
  input.setAttribute('aria-label', '编辑表格第 ' + (row + 1) + ' 行第 ' + (col + 1) + ' 列');
  input.setAttribute('autocomplete', 'off');
  input.spellcheck = false;
  const error = doc.createElement('span');
  error.className = 'cm-live-cell-error';
  error.setAttribute('role', 'alert');
  error.hidden = true;
  const active = restored || {
    row, col, value, composing: false, ending: false, endTimer: null,
    interrupted: false, commitOnBlur: false, closed: false, message: '',
  };
  Object.assign(active, { mount, input, error, cell, nodes: [...cell.childNodes], closed: false });
  manager.active = active;
  manager.navigation = null;
  cell.classList.add('cm-live-cell-active');
  // A native input has an intrinsic width of 20 characters. Keep the
  // original inline layout in flow so Tab never widens the active column.
  const size = doc.createElement('span');
  size.className = 'cm-live-cell-size';
  size.setAttribute('aria-hidden', 'true');
  size.append(...active.nodes);
  cell.replaceChildren(size, input, error);
  const guard = () => manager.active === active && !active.closed;
  // A Chromium IME undo can select the length of the pinyin preedit
  // instead of restoring the caret/selection that preceded conversion.
  // Let the field own its history. Retain only a bounded set of matching
  // conversions in this DOM field, never restore or rewrite its text here.
  let localInput = false, preedit;
  const conversions = [];
  const rejectMultiline = text => {
    if (typeof text !== 'string' || !/[\r\n]/.test(text)) return false;
    showError(active, '单元格仅支持单行粘贴，请编辑原文处理多行内容。');
    return true;
  };
  input.addEventListener('beforeinput', event => {
    const lineBreak = event.inputType === 'insertLineBreak' || event.inputType === 'insertParagraph';
    if (guard() && rejectMultiline(lineBreak ? '\n' : event.data)) {
      if(event.cancelable)event.preventDefault();
      else {
        // A non-cancelable browser mutation could otherwise silently strip
        // newline characters in input[type=text]. Restore the previous draft.
        active.rejectedInputValue=input.value;
        clearTimeout(active.rejectedTimer);
        active.rejectedTimer=setTimeout(()=>{delete active.rejectedInputValue;},0);
      }
    }
    event.stopPropagation();
  });
  input.addEventListener('paste', event => {
    if (!guard()) return;
    if (rejectMultiline(event.clipboardData?.getData('text/plain'))) event.preventDefault();
    event.stopPropagation();
  });
  input.addEventListener('input', event => {
    if (!guard()) return;
    localInput = true;
    if (event.inputType === 'historyUndo') {
      const mark = conversions.findLast(m => m.after === active.value && m.before === input.value);
      if (mark) input.setSelectionRange(mark.start, mark.end, mark.direction);
    }
    if(Object.prototype.hasOwnProperty.call(active,'rejectedInputValue')){
      input.value=active.rejectedInputValue;
      delete active.rejectedInputValue;
      clearTimeout(active.rejectedTimer);
      active.value=input.value;
      showError(active,'单元格仅支持单行内容，已保留原草稿。');
    }else{
      active.value=input.value;
      showError(active,'');
    }
    reportCell(active);
    event.stopPropagation();
  });
  input.addEventListener('compositionstart', () => {
    if (!guard()) return;
    preedit = {before:input.value, start:input.selectionStart, end:input.selectionEnd, direction:input.selectionDirection};
    active.composing = true;
    active.ending = false;
    clearTimeout(active.endTimer);
  });
  input.addEventListener('compositionend', () => {
    if (!guard()) return;
    if (preedit && preedit.before !== input.value && input.value.length <= 16384 && preedit.before.length <= 16384) {
      conversions.push({...preedit, after:input.value});
      if (conversions.length > 32) conversions.shift();
    }
    preedit = undefined;
    active.composing = false;
    active.ending = true;
    clearTimeout(active.endTimer);
    active.endTimer = setTimeout(() => {
      if (!guard()) return;
      active.ending = false;
      active.value = active.input?.value ?? active.value;
      reportCell(active);
      if (active.commitOnBlur && active.input !== doc.activeElement) {
        active.commitOnBlur = false;
        finishTableCell(mount.view, { focus: false });
      }
    }, 0);
  });
  input.addEventListener('keydown', event => {
    if (!guard()) return;
    if (!event.isComposing && event.keyCode !== 229 &&
        (event.key === 'Tab' || event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
      settleCompositionForNavigation(active);
    }
    // Enter can confirm a Chinese IME candidate. Let the input own it until
    // the browser's compositionend and final input event have both settled.
    if (event.isComposing || active.composing || active.ending || event.keyCode === 229) {
      event.stopPropagation();
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault(); event.stopPropagation();
      cancelTableCell(mount.view, { focus: true });
      return;
    }
    // Prevent VS Code from routing an in-field undo to the whole document.
    // A freshly mounted field (including Tab/Enter and Save) has no local
    // history. An interrupted draft must never be discarded by host undo.
    if ((event.ctrlKey || event.metaKey) && !event.altKey) {
      const key = event.key.toLowerCase();
      if (key === 'z' || key === 'y') {
        event.stopPropagation();
        if (localInput || restored || !mount.interaction.onHostHistory) return;
        event.preventDefault();
        cancelTableCell(mount.view, {focus:true});
        mount.interaction.onHostHistory(key === 'z' && !event.shiftKey ? 'undo' : 'redo');
        return;
      }
    }
    const arrow = !event.shiftKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown');
    if ((arrow || event.key === 'Enter' || event.key === 'Tab') && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault(); event.stopPropagation();
      const backward = event.shiftKey || event.key === 'ArrowUp';
      const next = nextCell(active.mount, active.row, active.col, arrow ? 'Enter' : event.key, backward);
      finishTableCell(mount.view, {
        next, exit: next ? 0 : backward ? -1 : 1, focus: true, explicit: true,
      });
      return;
    }
    // Native text-field navigation, selection and undo remain in the draft.
    // Global application shortcuts such as Ctrl+S and Ctrl+Tab still work.
    if (!event.ctrlKey && !event.metaKey) event.stopPropagation();
  });
  input.addEventListener('blur', event => {
    if (!guard() || active.closed) return;
    if (active.composing || active.ending) { active.commitOnBlur = true; return; }
    if (event.relatedTarget === mount.view.contentDOM) {
      // CodeMirror focuses the content DOM before resolving the native
      // mousedown selection. Let it finish hit-testing the original layout.
      queueMicrotask(() => {
        if (guard() && doc.activeElement !== input) finishTableCell(mount.view, {focus:false});
      });
      return;
    }
    finishTableCell(mount.view, { focus: false });
  });
  if (restored?.message) showError(active, restored.message);
  reportCell(active);
  input.focus({ preventScroll: true });
  if(selection)input.setSelectionRange(selection.start,selection.end,selection.direction);
  else if(caret !== undefined)input.setSelectionRange(caret,caret);
  else if(select)input.select();
  else input.setSelectionRange(input.value.length,input.value.length);
  if(!preventScroll)cell.scrollIntoView({block:'nearest',inline:'nearest'});
  mount.view.requestMeasure();
  return true;
}

function managerFor(view) {
  let manager = managers.get(view);
  if (manager) return manager;
  manager = { active: null, navigation: null, capture: null };
  manager.capture = event => {
    if (event.button !== 0) return;
    const active = manager.active;
    if (!active) { manager.navigation = null; return; }
    if (active.input?.contains(event.target)) return;
    settleCompositionForNavigation(active);
    const root = event.target?.closest?.('.cm-live-rich-block');
    const target = event.target?.closest?.('[data-cell-row][data-cell-column]');
    if (root === active.mount.root && target) {
      // Keep focus until click. Committing here can resize the columns
      // before pointerup, retargeting the click to the row (edit source).
      event.preventDefault(); event.stopImmediatePropagation();
      return;
    }
    if (root === active.mount.root && event.target?.closest?.('.cm-live-edit-block')) {
      event.preventDefault(); event.stopImmediatePropagation();
      finishTableCell(view, { reveal: true, focus: true, explicit: true });
      return;
    }
    if (active.input && active.input === view.dom.ownerDocument.activeElement && !active.composing && !active.ending &&
        !active.interrupted && currentValue(active) !== active.mount.model.rows[active.row][active.col].value) {
      // Committing on pointerdown can move the clicked block, even if
      // CodeMirror eventually reuses the same DOM. Rich block and cell
      // click handlers already validate and commit the previous draft.
      if (event.target.closest?.(codeControl) ||
          (root && !event.target.closest('video,a,input,textarea,button:not(.cm-live-edit-block)'))) {
        event.preventDefault();
        return;
      }
      if (event.target?.closest?.('.cm-line') && !event.target.closest('button')) {
        // A valid draft can wait for blur. Invalid input must keep focus
        // instead of letting a native mousedown move the source caret.
        const change = prepareCellChange(active.mount.model, active.row, active.col, currentValue(active));
        if (!change.error && mountIsCurrent(active.mount)) return;
      }
    }
    if (!finishTableCell(view, {focus:false})) {
      // Don't move the underlying editor caret past an invalid/unfinished
      // staged edit. The draft is visible (or restored on scroll).
      event.preventDefault(); event.stopImmediatePropagation();
    }
  };
  manager.codeClick = event => {
    if (!manager.active || event.button !== 0) return;
    const control = event.target.closest?.(codeControl);
    const original = control?.closest('.cm-line');
    if (!original) return;
    // Code buttons own absolute source offsets and can be replaced by the
    // table commit. A cell edit cannot add lines: find its new control on
    // the same physical line, and activate only once on an actual click.
    const line = view.state.doc.lineAt(view.posAtDOM(original)).number;
    const committed = finishTableCell(view, {focus:false});
    if (committed && control.isConnected) return;
    event.preventDefault(); event.stopImmediatePropagation();
    if (!committed) return;
    const {node} = view.domAtPos(view.state.doc.line(line).from);
    const row = (node.nodeType === 1 ? node : node.parentElement)?.closest('.cm-line');
    row?.querySelector(codeControl)?.click();
  };
  view.dom.addEventListener('pointerdown', manager.capture, true);
  view.dom.addEventListener('click', manager.codeClick, true);
  managers.set(view, manager);
  return manager;
}

/** Non-mutating: needed by native close probes and IME settling. */
export function isTableCellEditing(view) {
  return !!managers.get(view)?.active;
}

export function cancelDetachedTableCell(view) {
  const active=managers.get(view)?.active;
  if(!active||active.input?.isConnected)return false;
  return cancelTableCell(view);
}

export function focusActiveTableCell(view) {
  const active=managers.get(view)?.active;
  if(!active)return false;
  if(active.input?.isConnected)active.input.focus({preventScroll:true});
  else showError(active,active.message||'请确认当前单元格编辑。',true);
  return true;
}

// Returning from reading must not scroll to a cell the reader left behind.
// Resolve the new widget by verified document position, never a saved DOM node.
export function restoreVisibleTableCell(view, saved) {
  const manager=managers.get(view);
  if(!manager || manager.active || manager.navigation || !view.hasFocus)return;
  const viewport=view.scrollDOM.getBoundingClientRect();
  for(const root of view.contentDOM.querySelectorAll('[data-table-editing="direct"]')){
    const mount=mounts.get(root);
    if(!mount || mount.record.block.from!==saved.from || !Object.is(identity(mount).scope,saved.scope))continue;
    const cell=mount.cells[saved.row]?.[saved.col];
    if(!cell)return;
    const rect=cell.getBoundingClientRect();
    if(!rect.height || rect.bottom<=viewport.top || rect.top>=viewport.bottom ||
       rect.right<=viewport.left || rect.left>=viewport.right)return;
    beginCell(mount,saved.row,saved.col,{selection:saved.selection,preventScroll:true});
    return;
  }
}

export function tableCellInputPending(view) {
  const active = managers.get(view)?.active;
  return !!active && (active.composing || active.ending || active.interrupted ||
    currentValue(active) !== active.mount.model.rows[active.row][active.col].value);
}

/** Commit a draft or return false without losing it. */
export function finishTableCell(view, {next = null, exit = 0, focus = false, explicit = false, reveal = false, keepFocus = false, remember} = {}) {
  const manager = managers.get(view);
  const active = manager?.active;
  if (!manager) return true;
  if (!active) {
    if (!keepFocus && !next && manager.navigation) { manager.navigation = null; notifySettled(view); }
    return true;
  }
  if (keepFocus || remember) settleCompositionForNavigation(active);
  if (active.composing || active.ending || (active.interrupted && !explicit)) {
    showError(active, '请先完成当前输入；Enter 确认，Esc 取消。', focus);
    return false;
  }
  const mount = active.mount;
  const id = identity(mount);
  if (!Object.is(id.scope, scopeOf(mount.interaction)) ||
      view.state.doc.sliceString(id.from, id.to) !== id.source ||
      mount.model.source !== id.source) {
    showError(active, '表格原文已变化，不能安全提交。请按 Esc 取消后编辑原文。', true);
    return false;
  }
  // Ctrl+S is a commit boundary. Avoid rebuilding an unchanged input.
  const input = active.input;
  const focused = input && input.ownerDocument.activeElement === input;
  const resume = keepFocus && focused;
  if (resume && input.value === mount.model.rows[active.row][active.col].value) return true;
  const result = prepareCellChange(mount.model, active.row, active.col, currentValue(active));
  if (result.error) { showError(active, result.error, true); return false; }
  let saved;
  if (resume || (remember && focused)) {
    // Translate the range if leading spaces became Markdown padding.
    const target = result.model.rows[active.row][active.col];
    const padding = target.from - result.from;
    const offset = pos => Math.min(target.value.length,Math.max(0, pos - padding));
    const location = {row:active.row, col:active.col, selection:{
      start:offset(input.selectionStart), end:offset(input.selectionEnd), direction:input.selectionDirection,
    }};
    if(resume)next=location;
    else saved={...location,from:id.from,scope:id.scope,position:id.from+target.from};
  }
  let transaction = null;
  if (result.changed || reveal) {
    const spec = { annotations: isolateHistory.of('full'), userEvent: 'input.table' };
    if (result.changed) spec.changes = {
      from: id.from + result.from, to: id.from + result.to, insert: result.insert,
    };
    if (reveal) {
      spec.selection = EditorSelection.cursor(id.from + result.from);
      spec.scrollIntoView = true;
    }
    // Build the transaction while the original source is still verified.
    try { transaction = view.state.update(spec); }
    catch { showError(active, '此单元格暂时无法提交，请取消后编辑原文。', true); return false; }
  }
  const oldValue = currentValue(active);
  // All draft information remains recoverable until the transaction has been
  // built. Mark closed before removing the input to ignore re-entrant blur.
  active.value = oldValue;
  const height = result.changed && !reveal ? mount.root.offsetHeight : 0;
  active.closed = true;
  manager.active = null;
  manager.navigation = next ? {
    from: id.from, source: result.source, scope: id.scope, row: next.row, col: next.col, selection:next.selection, caret:next.caret,
  } : focus && !reveal ? {
    from: id.from, source: result.source, scope: id.scope,
    row: active.row, col: active.col, focusOnly: true, exit,
  } : null;
  removeInput(active);
  if (transaction) {
    if (result.changed && !reveal && !hasEmbeddedContent(result.source)) {
      manager.commit = {mount, result, height, row:active.row, col:active.col};
    }
    try { view.dispatch(transaction); }
    catch {
      manager.navigation = null;
      // A failing view update may have committed the source before reporting
      // an error. Never replay the edit against changed text.
      const committed = result.changed && view.state.doc.sliceString(id.from, id.from + result.source.length) === result.source;
      if (!committed) {
        active.closed = false;
        manager.active = active;
        active.message = '提交未完成；已保留单元格草稿。';
        if (mountIsCurrent(mount)) beginCell(mount, active.row, active.col, {restored:active});
        return false;
      }
    } finally { manager.commit = null; }
  }
  if(saved && view.state.doc.sliceString(id.from,id.from+result.source.length)===result.source)
    remember({...saved,doc:view.state.doc});
  if(reveal){manager.navigation=null;view.focus();notifySettled(view);return true;}
  // A reference or an embedded resource can turn the table into source
  // on commit. In that case there is no new editable grid to restore focus.
  if (result.changed && manager.navigation &&
      (hasEmbeddedContent(result.source) || view.lineBlockAt(id.from).type === BlockType.Text)) {
    const nav = manager.navigation;
    manager.navigation = null;
    const target = result.model.rows[nav.row][nav.col];
    const offset = Math.min(nav.selection?.start ?? nav.caret ?? 0, target.value.length);
    view.dispatch({selection:EditorSelection.cursor(id.from + target.from + offset),
      userEvent:'select.keyboard',scrollIntoView:true});
    view.focus();
  }
  if ((!result.changed || mount.model === result.model) && manager.navigation) {
    const nav = manager.navigation; manager.navigation = null;
    navigate(mount, nav);
  }
  view.requestMeasure();
  notifySettled(view);
  return true;
}

export function cancelTableCell(view, {focus = false} = {}) {
  const manager = managers.get(view);
  if (!manager) return true;
  const active = manager.active;
  if (active?.composing || active?.ending) return false;
  manager.active = null;
  manager.navigation = null;
  if (active) {
    active.closed = true;
    removeInput(active);
    if (focus && active.mount.record.alive) focusCell(active.mount, active.row, active.col);
  }
  view.requestMeasure();
  notifySettled(view);
  return true;
}

// Estimating a tall edited table at the ordinary widget cap can put
// the entire viewport past its end. CM would unmount the focused grid.
export function committedTableHeight(view, block) {
  const commit = managers.get(view)?.commit;
  if (commit && commit.mount.record.block.from === block.from && block.source === commit.result.source)
    return commit.height;
}

// Called synchronously from the widget update inside the verified CM
// transaction. External changes, history, refresh and structural edits
// take the normal full render path.
export function updateCommittedCell(root, view, block) {
  const commit = managers.get(view)?.commit;
  if (!commit || mounts.get(root) !== commit.mount) return false;
  const {mount, result, row, col} = commit;
  if (block.from !== mount.record.block.from || block.source !== result.source ||
      view.state.doc.sliceString(block.from,block.to) !== result.source) return false;
  let nodes;
  try { nodes = renderTableCell(result.model.rows[row][col].value); }
  catch { return false; }
  if (!nodes) return false;
  mount.cells[row][col].replaceChildren(...nodes);
  mount.model = result.model;
  return true;
}

function hasEmbeddedContent(source) {
  return /!\[|(?:video|attachment):/i.test(source);
}

/** Attach direct editing only to a verified isolated rectangular table. */
export function installTableCells(root, record, view, interaction) {
  const source = record.block.source;
  const model = parseEditableTable(source);
  const tables = record.content.querySelectorAll('table');
  // Embedded media and attachments have their own interactive controls;
  // don't conflate a click to play/download with direct cell editing.
  if (!model || tables.length !== 1 || hasEmbeddedContent(source)) {
    root.dataset.tableEditing = 'source-only';
    root.title = '复杂表格：点击编辑原文';
    return false;
  }
  const table = tables[0];
  const cells = [...table.rows].map(row => [...row.cells]);
  if (cells.length !== model.rows.length || cells.some(row => row.length !== model.columns)) {
    root.dataset.tableEditing = 'source-only';
    root.title = '表格的渲染单元格与源列数不一致：请编辑原文';
    return false;
  }
  const manager = managerFor(view);
  const mount = { root, record, view, interaction, model, cells };
  mounts.set(root, mount);
  root.dataset.tableEditing = 'direct';
  root.title = '点击单元格直接编辑，Enter/Tab 确认；或编辑原文';
  cells.forEach((row, r) => row.forEach((cell, c) => {
    cell.dataset.cellRow = String(r);
    cell.dataset.cellColumn = String(c);
    cell.tabIndex = r === 0 && c === 0 ? 0 : -1;
    cell.addEventListener('click', event => {
      if (event.target?.closest?.('.cm-live-cell-input,.cm-live-cell-error')) {
        event.stopPropagation(); return;
      }
      event.preventDefault(); event.stopPropagation();
      // Clicking the same cell's padding must not commit the draft, reopen
      // with Tab-style select-all, and let the next key replace the cell.
      if (manager.active?.cell === cell) {
        manager.active.input?.focus({preventScroll:true});
        return;
      }
      const caret = plainCellCaret(mount, r, c, event);
      if (manager.active?.mount === mount) {
        finishTableCell(view, {next:{row:r, col:c, caret}, focus:true, explicit:true});
      } else {
        beginCell(mount, r, c, {caret});
      }
    });
    cell.addEventListener('keydown', event => {
      if (event.target !== cell || event.isComposing) return;
      if (event.key === 'Enter' || event.key === 'F2') {
        event.preventDefault(); event.stopPropagation();
        beginCell(mount, r, c);
      } else if (['ArrowUp','ArrowDown','ArrowLeft','ArrowRight'].includes(event.key)) {
        const dr = event.key === 'ArrowUp' ? -1 : event.key === 'ArrowDown' ? 1 : 0;
        const dc = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0;
        if (cells[r+dr]?.[c+dc]) {
          event.preventDefault(); event.stopPropagation(); focusCell(mount,r+dr,c+dc);
        } else if (dr) {
          event.preventDefault(); event.stopPropagation(); leaveTable(mount,dr,r,c);
        }
      }
    });
  }));
  const active = manager.active;
  if (active && !active.input && sameIdentity(identity(active.mount), identity(mount))) {
    beginCell(mount, active.row, active.col, { restored: active });
  } else if (manager.navigation && sameIdentity(manager.navigation, identity(mount))) {
    const nav = manager.navigation;
    manager.navigation = null;
    const focused = root.ownerDocument.activeElement;
    if (focused === root.ownerDocument.body || focused === view.contentDOM || root.contains(focused)) {
      navigate(mount, nav);
    }
    notifySettled(view);
  }
  interaction.onTableReady?.(record.block.from);
  return true;
}

/** A widget can virtualize off-screen. Never discard its staged text. */
export function detachTableCells(root) {
  const mount = mounts.get(root);
  if (!mount) return;
  const manager = managers.get(mount.view);
  const active = manager?.active;
  const cell = root.ownerDocument.activeElement;
  if (manager && !active && !manager.navigation && root.contains(cell) && cell.matches('[data-cell-row]')) {
    // Undo/redo replaces the table widget. Preserve keyboard navigation
    // across that redraw, never across unrelated documents or later edits.
    const {from, source, scope} = identity(mount);
    const {doc} = mount.view.state;
    if (from <= doc.length) {
      const last = doc.lineAt(from).number + mount.model.rows.length;
      const next = last <= doc.lines && doc.sliceString(from, doc.line(last).to);
      if (next && next !== source) {
        const nav = manager.navigation = {from, source:next, scope, focusOnly:true,
          row:Number(cell.dataset.cellRow), col:Number(cell.dataset.cellColumn)};
        setTimeout(() => { if (manager.navigation === nav) manager.navigation = null; }, 0);
      }
    }
  }
  if (active?.mount === mount && !active.closed) {
    active.value = currentValue(active);
    if (active.composing || active.ending) {
      active.interrupted = true;
      active.message = '输入框移出视口；草稿仍保留，请确认或取消。';
    }
    active.composing = active.ending = false;
    active.commitOnBlur = false;
    // Removing a focused DOM input can synchronously fire blur while the
    // enclosing CM widget is being destroyed. No transaction in that update.
    active.closed = true;
    removeInput(active);
    active.closed = false;
    if (!active.interrupted && active.value === mount.model.rows[active.row][active.col].value) {
      active.closed = true; manager.active = null;
      notifySettled(mount.view);
    }
  }
  mounts.delete(root);
}

export function destroyTableCellManager(view) {
  const manager = managers.get(view);
  if (!manager) return;
  view.dom.removeEventListener('pointerdown', manager.capture, true);
  view.dom.removeEventListener('click', manager.codeClick, true);
  if (manager.active) {
    manager.active.closed = true;
    removeInput(manager.active);
  }
  managers.delete(view);
}
