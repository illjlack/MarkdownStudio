import { Annotation, Compartment, EditorSelection, EditorState, Prec } from '@codemirror/state';
import {
  EditorView, drawSelection, dropCursor, highlightActiveLine,
  highlightActiveLineGutter, keymap, lineNumbers, placeholder,
} from '@codemirror/view';
import { defaultHighlightStyle, indentOnInput, syntaxHighlighting } from '@codemirror/language';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import {
  defaultKeymap, history, historyKeymap, indentWithTab, isolateHistory, redo, undo,
} from '@codemirror/commands';
import { highlightSelectionMatches, openSearchPanel, search, searchKeymap } from '@codemirror/search';
import { liveEditExtension } from './live-edit.js';

// Markdown is the canonical document. Loading another file resets the previous
// history and never reports a programmatic replacement as a user edit.
const programmaticLoad = Annotation.define();
const BACKTICK = String.fromCharCode(96);
const lf = (value) => String(value ?? '').replace(/\r\n?/g, '\n');
const bound = (number, minimum, maximum) => Math.min(maximum, Math.max(minimum, number));

const editorTheme = EditorView.theme({
  '&': {
    height: '100%', width: '100%', minHeight: '0', color: '#242424',
    backgroundColor: '#fff', fontSize: '14px',
    fontFamily: "'Cascadia Code', Consolas, 'Microsoft YaHei UI', monospace",
  },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { overflow: 'auto', lineHeight: '1.72', fontFamily: 'inherit' },
  '.cm-content': { padding: '20px 15px 60px', caretColor: '#171717' },
  '.cm-line': { padding: '0 4px' },
  '.cm-gutters': { backgroundColor: '#fafafa', color: '#a0a0a0', borderRight: '1px solid #eee' },
  '.cm-lineNumbers .cm-gutterElement': { padding: '0 9px 0 7px' },
  '.cm-activeLine': { backgroundColor: 'rgba(32, 32, 32, 0.035)' },
  '.cm-activeLineGutter': { backgroundColor: '#efefef', color: '#585858' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: '#2e2e2e' },
  '.cm-placeholder': { color: '#aaa', fontStyle: 'normal' },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground': { backgroundColor: '#dce6f8' },
  '.cm-selectionMatch': { backgroundColor: '#e8eef8' },
  '.cm-searchMatch': { backgroundColor: '#fff0b9', outline: '1px solid #eed58a' },
  '.cm-searchMatch.cm-searchMatch-selected': { backgroundColor: '#ffdd83' },
  '.cm-panels': {
    backgroundColor: '#fafafa', color: '#333',
    fontFamily: 'system-ui, "Microsoft YaHei UI", sans-serif',
  },
  '.cm-panels.cm-panels-bottom': { borderTop: '1px solid #ddd' },
  '.cm-panel.cm-search': { padding: '9px 32px 8px 10px', lineHeight: '1.9' },
  '.cm-panel.cm-search input.cm-textfield': {
    border: '1px solid #d1d1d1', borderRadius: '4px', background: '#fff',
    padding: '4px 6px', maxWidth: 'min(35vw, 180px)',
  },
  '.cm-panel.cm-search button.cm-button': {
    border: '1px solid #ddd', borderRadius: '4px', background: '#fff',
    color: '#333', padding: '3px 8px',
  },
});

const phrases = EditorState.phrases.of({
  Find: '查找', Replace: '替换', next: '下一个', previous: '上一个',
  all: '全部', 'match case': '区分大小写', regexp: '正则', word: '整词',
  replace: '替换', 'replace all': '全部替换', close: '关闭',
  'Go to line': '跳转到行', go: '跳转',
});

function replaceRange(view, from, to, insert, selectStart, selectEnd = selectStart) {
  view.dispatch({
    changes: { from, to, insert },
    selection: EditorSelection.single(from + selectStart, from + selectEnd),
    annotations: isolateHistory.of('full'),
    userEvent: 'input.format',
    scrollIntoView: true,
  });
  return true;
}

function wrapInline(view, left, right, fallback) {
  const { from, to } = view.state.selection.main;
  const doc = view.state.doc;
  const text = doc.sliceString(from, to);

  // Toggle exactly the same surrounding markers, not nested markdown.
  if (
    text.length > 0 && from >= left.length && to + right.length <= doc.length &&
    doc.sliceString(from - left.length, from) === left &&
    doc.sliceString(to, to + right.length) === right
  ) {
    return replaceRange(view, from - left.length, to + right.length, text, 0, text.length);
  }
  if (text.length >= left.length + right.length && text.startsWith(left) && text.endsWith(right)) {
    const inner = text.slice(left.length, text.length - right.length);
    return replaceRange(view, from, to, inner, 0, inner.length);
  }
  const body = text || fallback;
  return replaceRange(view, from, to, left + body + right, left.length, left.length + body.length);
}

function applyLinePrefix(view, pattern, prefix) {
  const state = view.state;
  const { from, to, anchor, head } = state.selection.main;
  const first = state.doc.lineAt(from);
  // Selection ending precisely before the next line does not include that line.
  const endPosition = to > from && to === state.doc.lineAt(to).from ? to - 1 : to;
  const last = state.doc.lineAt(endPosition);
  const lines = [];
  for (let number = first.number; number <= last.number; number += 1) {
    const line = state.doc.line(number);
    // Do not modify intermediate blank lines; an empty current line still gets a marker.
    if (line.text.trim().length || first.number === last.number) lines.push(line);
  }
  if (!lines.length) return false;
  const remove = lines.every((line) => pattern.test(line.text));
  const specs = [];
  for (const line of lines) {
    const indent = line.text.match(/^[ \t]*/)[0].length;
    const at = line.from + indent;
    const marker = line.text.slice(indent).match(pattern);
    if (remove && marker) {
      specs.push({ from: at, to: at + marker[0].length, insert: '' });
    } else if (!remove && !marker) {
      specs.push({ from: at, insert: prefix });
    }
  }
  if (!specs.length) return false;
  const changes = state.changes(specs);
  view.dispatch({
    changes,
    selection: EditorSelection.single(changes.mapPos(anchor, 1), changes.mapPos(head, 1)),
    annotations: isolateHistory.of('full'),
    userEvent: 'input.format',
    scrollIntoView: true,
  });
  return true;
}

function fenceFor(text) {
  const longest = [...text.matchAll(new RegExp(BACKTICK + '+', 'g'))].reduce(
    (maximum, match) => Math.max(maximum, match[0].length), 0,
  );
  return BACKTICK.repeat(Math.max(3, longest + 1));
}

// Standalone blocks keep adjacent text, and the placeholder remains selected.
function insertBlock(view, from, to, block, selectFrom, selectTo = selectFrom) {
  const doc = view.state.doc;
  const prev = doc.sliceString(Math.max(0, from - 2), from);
  const next = doc.sliceString(to, Math.min(doc.length, to + 2));
  const leading = from === 0 || prev.endsWith('\n\n')
    ? '' : prev.endsWith('\n') ? '\n' : '\n\n';
  const trailing = to === doc.length || next.startsWith('\n\n')
    ? '' : next.startsWith('\n') ? '\n' : '\n\n';
  return replaceRange(view, from, to, leading + block + trailing,
    leading.length + selectFrom, leading.length + selectTo);
}

function fencedBlock(view, language, fallback) {
  const { from, to } = view.state.selection.main;
  const content = view.state.doc.sliceString(from, to) || fallback;
  const fence = fenceFor(content);
  const prefix = fence + language + '\n';
  const block = prefix + content + (content.endsWith('\n') ? '' : '\n') + fence;
  return insertBlock(view, from, to, block, prefix.length, prefix.length + content.length);
}

function mathBlock(view) {
  const { from, to } = view.state.selection.main;
  const body = view.state.doc.sliceString(from, to) || 'E=mc^2';
  const prefix = '$$\n';
  const block = prefix + body + (body.endsWith('\n') ? '' : '\n') + '$$';
  return insertBlock(view, from, to, block, prefix.length, prefix.length + body.length);
}

function addLink(view) {
  const { from, to } = view.state.selection.main;
  const label = (view.state.doc.sliceString(from, to) || '链接文字')
    .replace(/\\/g, '\\\\').replace(/[\[\]]/g, '\\$&');
  const prefix = '[' + label + '](';
  // Do not invent a link destination. Leave the caret between parentheses.
  return replaceRange(view, from, to, prefix + ')', prefix.length);
}

function addTable(view) {
  const { to } = view.state.selection.main;
  const table = '| 列 1 | 列 2 |\n| --- | --- |\n| 内容 | 内容 |';
  // When text is selected, insert after it rather than discarding it.
  return insertBlock(view, to, to, table, 2, 5);
}

function formatMarkdown(view, kind) {
  // The editor/browser manage IME composition. Never mutate the document while
  // a Chinese input candidate is still being composed.
  if (view.composing || view.compositionStarted) return false;
  switch (kind) {
    case 'bold': return wrapInline(view, '**', '**', '粗体文字');
    case 'italic': return wrapInline(view, '*', '*', '斜体文字');
    case 'heading': return applyLinePrefix(view, /^[ \t]*#{1,6}[ \t]+/, '## ');
    case 'quote': return applyLinePrefix(view, /^[ \t]*>[ \t]?/, '> ');
    case 'list': return applyLinePrefix(view, /^[ \t]*[-+*][ \t]+/, '- ');
    case 'link': return addLink(view);
    case 'table': return addTable(view);
    case 'mermaid': return fencedBlock(view, 'mermaid', 'flowchart TD\n  A[开始] --> B[结束]');
    case 'codeBlock':
    case 'code-block': return fencedBlock(view, '', 'code');
    case 'code': {
      const { from, to } = view.state.selection.main;
      const selected = view.state.doc.sliceString(from, to);
      if (selected.includes('\n') || selected.includes(BACKTICK)) {
        return fencedBlock(view, '', 'code');
      }
      return wrapInline(view, BACKTICK, BACKTICK, 'code');
    }
    case 'mathBlock':
    case 'math-block': return mathBlock(view);
    case 'math': {
      const { from, to } = view.state.selection.main;
      const selected = view.state.doc.sliceString(from, to);
      return !selected || selected.includes('\n') ? mathBlock(view)
        : wrapInline(view, '$', '$', 'E=mc^2');
    }
    default: return false;
  }
}

/** Selection callbacks receive (line, column, offset), with 1-based line/column. */
export function createEditor(container, { onChange, onSelectionChange, liveEdit = false } = {}) {
  if (!container || typeof container.appendChild !== 'function') {
    throw new TypeError('createEditor requires a DOM container');
  }
  let view;
  const liveMode = new Compartment();
  let liveEnabled = !!liveEdit;
  let destroyed = false;
  let composing = false;
  let compositionTimer = null;
  let pendingUserEdit = false;
  let lastText = '';

  const clearTimer = () => {
    if (compositionTimer !== null) clearTimeout(compositionTimer);
    compositionTimer = null;
  };
  function notifySelection(state) {
    const offset = state.selection.main.head;
    const line = state.doc.lineAt(offset);
    onSelectionChange?.(line.number, offset - line.from + 1, offset);
  }
  function flushUserEdit() {
    if (!view || destroyed || !pendingUserEdit) return;
    pendingUserEdit = false;
    const text = view.state.doc.toString();
    if (text === lastText) return;
    lastText = text;
    onChange?.(text);
  }
  function invalidatePending(text) {
    clearTimer();
    composing = false;
    pendingUserEdit = false;
    lastText = text;
  }

  const extensions = [
    // The document layer tracks BOM/original EOL; editor source has LF.
    EditorState.lineSeparator.of('\n'),
    EditorState.tabSize.of(4),
    phrases,
    lineNumbers(),
    highlightActiveLineGutter(),
    history(),
    drawSelection(),
    dropCursor(),
    indentOnInput(),
    highlightActiveLine(),
    highlightSelectionMatches(),
    search({ top: false }),
    markdown({ base: markdownLanguage }),
    syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
    EditorView.lineWrapping,
    placeholder('在这里编写 Markdown...'),
    editorTheme,
    Prec.high(keymap.of([
      { key: 'Mod-b', run: (editor) => formatMarkdown(editor, 'bold') },
      { key: 'Mod-i', run: (editor) => formatMarkdown(editor, 'italic') },
      { key: 'Mod-k', run: (editor) => formatMarkdown(editor, 'link') },
      { key: 'Mod-e', run: (editor) => formatMarkdown(editor, 'code') },
    ])),
    keymap.of([
      ...searchKeymap, ...historyKeymap, ...defaultKeymap, indentWithTab,
    ]),
    EditorView.domEventHandlers({
      compositionstart() {
        composing = true;
        clearTimer();
        return false; // Do not intercept native IME events.
      },
      compositionend() {
        composing = false;
        clearTimer();
        // Final input/DOM-observer transactions can run after compositionend.
        compositionTimer = setTimeout(() => {
          compositionTimer = null;
          flushUserEdit();
        }, 0);
        return false;
      },
      blur() {
        if (pendingUserEdit && !composing) {
          clearTimer();
          compositionTimer = setTimeout(() => {
            compositionTimer = null;
            flushUserEdit();
          }, 0);
        }
        return false;
      },
    }),
    EditorView.updateListener.of((update) => {
      if (update.docChanged) {
        const userChange = update.transactions.some(
          (transaction) => transaction.docChanged && !transaction.annotation(programmaticLoad),
        );
        if (userChange) {
          pendingUserEdit = true;
          // Hold preview/dirty callbacks during composition. No DOM rewriting,
          // selection forcing, or editor recreation during ordinary input.
          if (!composing && !update.view.composing) {
            clearTimer();
            flushUserEdit();
          }
        }
      }
      if (update.selectionSet || update.docChanged) notifySelection(update.state);
    }),
  ];

  const createState = (text) => EditorState.create({
    doc: text,
    // Place the optional reading theme first so it can override source-only
    // presentation settings without changing the source editor extensions.
    extensions: [liveMode.of(liveEnabled ? liveEditExtension() : []), ...extensions],
  });
  view = new EditorView({ state: createState(''), parent: container });

  function requireAlive() {
    if (destroyed) throw new Error('Markdown editor has been destroyed');
  }

  return {
    getText() {
      requireAlive();
      return view.state.doc.toString();
    },
    setText(text, { preserveHistory = false } = {}) {
      requireAlive();
      const next = lf(text);
      invalidatePending(next);
      if (!preserveHistory) {
        // New file, new history: Ctrl+Z must never restore another file.
        view.setState(createState(next));
        notifySelection(view.state);
      } else if (view.state.doc.toString() !== next) {
        // Same-file replacement is an isolated undoable change. It does not
        // emit a user-edit callback until the user actually undoes/redoes it.
        const cursor = Math.min(view.state.selection.main.head, next.length);
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: next },
          selection: EditorSelection.cursor(cursor),
          annotations: [programmaticLoad.of(true), isolateHistory.of('full')],
        });
      }
    },
    // Opt-in visual mode, not a document conversion. Reconfiguring does not
    // replace the EditorState or reset history/selection.
    setLiveEdit(enabled) {
      requireAlive();
      const next = !!enabled;
      if (next === liveEnabled) return true;
      if (composing || view.composing || view.compositionStarted || pendingUserEdit) return false;
      view.dispatch({ effects: liveMode.reconfigure(next ? liveEditExtension() : []) });
      liveEnabled = next;
      return true;
    },
    isLiveEdit() {
      requireAlive();
      return liveEnabled;
    },
    focus() {
      requireAlive();
      view.focus();
    },
    undo() {
      requireAlive();
      if (view.composing || view.compositionStarted) return false;
      const changed = undo(view);
      view.focus();
      return changed;
    },
    redo() {
      requireAlive();
      if (view.composing || view.compositionStarted) return false;
      const changed = redo(view);
      view.focus();
      return changed;
    },
    find() {
      requireAlive();
      return openSearchPanel(view);
    },
    gotoLine(line) {
      requireAlive();
      const number = Number.isFinite(Number(line)) ? Math.trunc(Number(line)) : 1;
      const position = view.state.doc.line(bound(number, 1, view.state.doc.lines)).from;
      view.dispatch({
        selection: EditorSelection.cursor(position),
        effects: EditorView.scrollIntoView(position, { y: 'center' }),
      });
      view.focus();
    },
    insertMarkdown(kind) {
      requireAlive();
      const changed = formatMarkdown(view, kind);
      if (changed) view.focus();
      return changed;
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      clearTimer();
      view.destroy();
    },
  };
}
