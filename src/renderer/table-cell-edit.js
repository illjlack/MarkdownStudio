import { trackConversions } from '../../shared/renderer/composition.js';
import { EditorSelection } from '@codemirror/state';
import { isolateHistory } from '@codemirror/commands';
import { EditorView } from '@codemirror/view';
import { parseEditableTable, prepareCellChange } from '../../shared/renderer/table-cell-model.js';

// One staged cell editor per CodeMirror view. Its draft is never source and
// never read from rendered HTML. The only commit is a validated CM transaction.
const managers = new WeakMap();
const mounts = new WeakMap();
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

function reportDraft(active) {
  const {mount,row,col} = active;
  mount.interaction.onCellDraft?.(!active.closed && currentValue(active) !== mount.model.rows[row][col].value);
}

function removeInput(active) {
  if (active.closed) reportDraft(active);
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

// Hit-test while the original text is still laid out. Committing a previous
// cell can move this one. DOM and input offsets both count UTF-16 code units,
// but formatted Markdown and escapes have no such 1:1 position mapping.
function plainCellCaret(mount, row, col, event) {
  if (event.type === 'click' && !event.detail) return;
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
  if (nav.focusOnly) focusCell(mount, nav.row, nav.col);
  else beginCell(mount, nav.row, nav.col, {select:!nav.selection, selection:nav.selection, caret:nav.caret});
}

function beginCell(mount, row, col, { restored = null, select = false, selection, caret } = {}) {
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
  reportDraft(active);
  const guard = () => manager.active === active && !active.closed;
  const conversions = trackConversions(input);
  const history = active.history = {edited:false, undo:false, redo:0};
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
    if (event.inputType === 'historyUndo') {
      history.redo++;
      history.undo = input.value !== value;
      conversions.undo(active.value);
    } else if (event.inputType === 'historyRedo') {
      history.undo = true;
      history.redo = Math.max(0, history.redo - 1);
    } else if (event.isTrusted) {
      history.edited = history.undo = true;
      history.redo = 0;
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
    reportDraft(active);
    event.stopPropagation();
  });
  input.addEventListener('compositionstart', () => {
    if (!guard()) return;
    conversions.begin();
    active.composing = true;
    active.ending = false;
    clearTimeout(active.endTimer);
  });
  input.addEventListener('compositionend', () => {
    if (!guard()) return;
    conversions.end();
    active.composing = false;
    active.ending = true;
    clearTimeout(active.endTimer);
    active.endTimer = setTimeout(() => {
      if (!guard()) return;
      active.ending = false;
      active.value = active.input?.value ?? active.value;
      reportDraft(active);
      if (active.commitOnBlur && active.input !== doc.activeElement) {
        active.commitOnBlur = false;
        finishTableCell(mount.view, { focus: false });
      }
    }, 0);
  });
  input.addEventListener('keydown', event => {
    if (!guard()) return;
    if (!event.isComposing && event.keyCode !== 229 && event.key === 'Tab') {
      settleCompositionForNavigation(active);
    }
    // Enter can confirm a Chinese IME candidate. Let the input own it until
    // the browser's compositionend and final input event have both settled.
    if (event.isComposing || active.composing || active.ending || event.keyCode === 229) {
      event.stopPropagation();
      return;
    }
    if ((event.ctrlKey || event.metaKey) && !event.altKey) {
      const key = event.key.toLowerCase();
      if (key === 'z' || key === 'y') {
        event.stopPropagation();
        if (!(key === 'z' && !event.shiftKey ? history.undo : history.redo)) event.preventDefault();
        return;
      }
    }
    if (event.key === 'Escape') {
      event.preventDefault(); event.stopPropagation();
      cancelTableCell(mount.view, { focus: true });
      return;
    }
    if ((event.key === 'Enter' || event.key === 'Tab') && !event.ctrlKey && !event.metaKey) {
      event.preventDefault(); event.stopPropagation();
      finishTableCell(mount.view, {
        next: nextCell(active.mount, active.row, active.col, event.key, event.shiftKey),
        focus: true, explicit: true,
      });
      return;
    }
    // Native text-field navigation, selection and undo remain in the draft.
    // Global application shortcuts such as Ctrl+S and Ctrl+Tab still work.
    if (!event.ctrlKey && !event.metaKey) event.stopPropagation();
  });
  input.addEventListener('blur', () => {
    if (!guard() || active.closed) return;
    if (active.composing || active.ending) { active.commitOnBlur = true; return; }
    finishTableCell(mount.view, { focus: false });
  });
  if (restored?.message) showError(active, restored.message);
  input.focus({ preventScroll: true });
  if (selection) input.setSelectionRange(selection.start,selection.end,selection.direction);
  else if (caret !== undefined) input.setSelectionRange(caret,caret);
  else if (select) input.select();
  else input.setSelectionRange(input.value.length,input.value.length);
  // The loading placeholder for a redrawn table can temporarily collapse
  // its height and clamp the scroller. Keep the saved row in the same
  // visual position before ensuring that its caret remains visible.
  if (selection?.rowY != null) {
    const scroller = mount.view.scrollDOM;
    const rowY = cell.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    scroller.scrollTop += rowY - selection.rowY;
  }
  cell.scrollIntoView({block:'nearest',inline:'nearest'});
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
      event.preventDefault(); event.stopImmediatePropagation();
      if (target !== active.cell) {
        const row = Number(target.dataset.cellRow), col = Number(target.dataset.cellColumn);
        finishTableCell(view, {
          next: {row, col, caret:plainCellCaret(active.mount,row,col,event)},
          focus: true, explicit: true,
        });
      }
      return;
    }
    if (root === active.mount.root && event.target?.closest?.('.cm-live-edit-block')) {
      event.preventDefault(); event.stopImmediatePropagation();
      finishTableCell(view, { reveal: true, focus: true, explicit: true });
      return;
    }
    if (!finishTableCell(view, {focus:false})) {
      // Don't move the underlying editor caret past an invalid/unfinished
      // staged edit. The draft is visible (or restored on scroll).
      event.preventDefault(); event.stopImmediatePropagation();
    }
  };
  view.dom.addEventListener('pointerdown', manager.capture, true);
  managers.set(view, manager);
  return manager;
}

/** Non-mutating: needed by native close probes and IME settling. */
export function isTableCellEditing(view) {
  return !!managers.get(view)?.active;
}

// Electron's native Edit menu routes undo/redo through the editor API.
// The DOM history is global to the document. Never walk past this input's
// first edit into an unrelated field, or into the underlying Markdown.
export function runTableCellHistory(view, action) {
  const active = managers.get(view)?.active;
  const input = active?.input;
  if (!input || input.ownerDocument.activeElement !== input) return false;
  if (active.composing) return true;
  const history = active.history;
  if (!history.edited) {
    // A restored, uncommitted draft no longer has native history.
    return active.interrupted || input.value !== active.mount.model.rows[active.row][active.col].value;
  }
  if (action === 'undo' ? history.undo : history.redo) input.ownerDocument.execCommand(action);
  return true;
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

export function tableCellInputPending(view) {
  const active = managers.get(view)?.active;
  return !!active && (active.composing || active.ending || active.interrupted ||
    currentValue(active) !== active.mount.model.rows[active.row][active.col].value);
}

/** Commit a draft or return false without losing it. */
export function finishTableCell(view, {next = null, focus = false, explicit = false, reveal = false, settleEnded = false, keepFocus = false} = {}) {
  const manager = managers.get(view);
  const active = manager?.active;
  if (!manager) return true;
  if (!active) {
    if (!keepFocus && !next && manager.navigation) { manager.navigation = null; notifySettled(view); }
    return true;
  }
  if (settleEnded || keepFocus) settleCompositionForNavigation(active);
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
  const input = active.input;
  const resume = keepFocus && input && input.ownerDocument.activeElement === input;
  if (resume && input.value === mount.model.rows[active.row][active.col].value) return true;
  const result = prepareCellChange(mount.model, active.row, active.col, currentValue(active));
  if (result.error) { showError(active, result.error, true); return false; }
  if (resume) {
    // Leading spaces may become Markdown cell padding on commit.
    const target = result.model.rows[active.row][active.col];
    const padding = target.from - result.from;
    const offset = pos => Math.min(target.value.length, Math.max(0, pos - padding));
    const rowY = active.cell.getBoundingClientRect().top - view.scrollDOM.getBoundingClientRect().top;
    next = {row:active.row, col:active.col, selection:{
      rowY:rowY >= 0 && rowY < view.scrollDOM.clientHeight ? rowY : null,
      start:offset(input.selectionStart), end:offset(input.selectionEnd), direction:input.selectionDirection,
    }};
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
  active.closed = true;
  manager.active = null;
  manager.navigation = next ? {
    from: id.from, source: result.source, scope: id.scope, row: next.row, col: next.col,
    selection:next.selection, caret:next.caret,
  } : focus && !reveal ? {
    from: id.from, source: result.source, scope: id.scope,
    row: active.row, col: active.col, focusOnly: true,
  } : null;
  removeInput(active);
  if (transaction) {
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
    }
  }
  if(reveal){manager.navigation=null;view.focus();notifySettled(view);return true;}
  if (!result.changed && manager.navigation) {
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

/** Attach direct editing only to a verified isolated rectangular table. */
export function installTableCells(root, record, view, interaction) {
  const source = record.block.source;
  const model = parseEditableTable(source);
  const tables = record.content.querySelectorAll('table');
  // Embedded media and attachments have their own interactive controls;
  // don't conflate a click to play/download with direct cell editing.
  if (!model || tables.length !== 1 || /!\[|(?:video|attachment):/i.test(source)) {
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
      if (manager.active?.cell === cell) {
        manager.active.input?.focus({preventScroll:true});
        return;
      }
      beginCell(mount, r, c, {caret:plainCellCaret(mount,r,c,event)});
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
  return true;
}

/** A widget can virtualize off-screen. Never discard its staged text. */
export function detachTableCells(root) {
  const mount = mounts.get(root);
  if (!mount) return;
  const manager = managers.get(mount.view);
  const active = manager?.active;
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
  if (manager.active) {
    manager.active.closed = true;
    removeInput(manager.active);
  }
  managers.delete(view);
}
