import { Annotation, Compartment, EditorSelection, EditorState, Prec } from '@codemirror/state';
import {
  EditorView, drawSelection, dropCursor, highlightActiveLine,
  highlightActiveLineGutter, keymap, lineNumbers, placeholder,
} from '@codemirror/view';
import { classHighlighter } from '@lezer/highlight';
import { ensureSyntaxTree, indentOnInput, StreamLanguage, syntaxHighlighting } from '@codemirror/language';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { javascriptLanguage, typescriptLanguage, jsxLanguage, tsxLanguage } from '@codemirror/lang-javascript';
import { cssLanguage } from '@codemirror/lang-css';
import { htmlLanguage } from '@codemirror/lang-html';
import { pythonLanguage } from '@codemirror/lang-python';
import { jsonLanguage } from '@codemirror/lang-json';
import { cppLanguage } from '@codemirror/lang-cpp';
import { shell } from '@codemirror/legacy-modes/mode/shell';
import {
  defaultKeymap, history, historyKeymap, indentWithTab, isolateHistory, redo, undo,
} from '@codemirror/commands';
import { highlightSelectionMatches, openSearchPanel, search, searchKeymap } from '@codemirror/search';
import { liveEditExtension, liveInvalidateAssets, liveMathGrammar } from './live-edit.js';
import { focusVirtualCodeInsertion } from './live-code-body.js';
import { tableCellInputPending, isTableCellEditing, finishTableCell, focusActiveTableCell, restoreVisibleTableCell, destroyTableCellManager, committedTableHeight } from './table-cell-edit.js';

// Markdown is the canonical document. Loading another file resets the previous
// history and never reports a programmatic replacement as a user edit.
const programmaticLoad = Annotation.define();
const shellLanguage=StreamLanguage.define(shell);
const codeLanguages = new Map([
  ['js',javascriptLanguage],['javascript',javascriptLanguage],['mjs',javascriptLanguage],['cjs',javascriptLanguage],
  ['ts',typescriptLanguage],['typescript',typescriptLanguage],['jsx',jsxLanguage],['tsx',tsxLanguage],
  ['css',cssLanguage],['html',htmlLanguage],['xml',htmlLanguage],['py',pythonLanguage],['python',pythonLanguage],
  ['json',jsonLanguage],['c',cppLanguage],['cpp',cppLanguage],['c++',cppLanguage],['h',cppLanguage],
  ['sh',shellLanguage],['bash',shellLanguage],['shell',shellLanguage],['zsh',shellLanguage],
]);
const languageForFence = info => codeLanguages.get(String(info).trim().toLowerCase().split(/\s+/)[0]) || null;
const BACKTICK = String.fromCharCode(96);
const lf = (value) => String(value ?? '').replace(/\r\n?/g, '\n');
const bound = (number, minimum, maximum) => Math.min(maximum, Math.max(minimum, number));

const editorTheme = EditorView.theme({
  '&': {
    height: '100%', width: '100%', minHeight: '0', color: 'var(--mds-fg)',
    backgroundColor: 'var(--mds-bg)', fontSize: 'var(--vscode-editor-font-size, 14px)',
    fontFamily: 'var(--mds-mono)',
  },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { overflow: 'auto', lineHeight: '1.72', fontFamily: 'inherit' },
  '.cm-content': { padding: '20px 15px 60px', caretColor: 'var(--mds-caret)' },
  '.cm-line': { padding: '0 4px' },
  '.cm-gutters': { backgroundColor: 'var(--vscode-editorGutter-background, var(--mds-bg))', color: 'var(--vscode-editorLineNumber-foreground, var(--mds-muted))', borderRight: '1px solid var(--mds-border)' },
  '.cm-lineNumbers .cm-gutterElement': { padding: '0 9px 0 7px' },
  '.cm-activeLine': { backgroundColor: 'var(--vscode-editor-lineHighlightBackground, var(--mds-subtle))' },
  '.cm-activeLineGutter': { backgroundColor: 'var(--mds-subtle)', color: 'var(--vscode-editorLineNumber-activeForeground, var(--mds-fg))' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--mds-caret)' },
  '.cm-placeholder': { color: 'var(--mds-muted)', fontStyle: 'normal' },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground': { backgroundColor: 'var(--vscode-editor-selectionBackground, #acd6ff)' },
  '.cm-selectionMatch': { backgroundColor: 'var(--vscode-editor-selectionHighlightBackground, var(--mds-subtle))' },
  '.cm-searchMatch': { backgroundColor: 'var(--vscode-editor-findMatchHighlightBackground, #e9a40055)', outline: '1px solid var(--vscode-editor-findMatchBorder, var(--mds-focus))' },
  '.cm-searchMatch.cm-searchMatch-selected': { backgroundColor: 'var(--vscode-editor-findMatchBackground, #e9a40088)' },
  '.cm-panels': {
    backgroundColor: 'var(--mds-panel)', color: 'var(--mds-fg)',
    fontFamily: 'system-ui, "Microsoft YaHei UI", sans-serif',
  },
  '.cm-panels.cm-panels-bottom': { borderTop: '1px solid var(--mds-border)' },
  '.cm-panel.cm-search': { padding: '9px 32px 8px 10px', lineHeight: '1.9' },
  '.cm-panel.cm-search input.cm-textfield': {
    border: '1px solid var(--mds-border)', borderRadius: '4px', background: 'var(--mds-input)', color: 'var(--mds-input-fg)',
    padding: '4px 6px', maxWidth: 'min(35vw, 180px)',
  },
  '.cm-panel.cm-search button.cm-button': {
    border: '1px solid var(--mds-border)', borderRadius: '4px', background: 'var(--mds-bg)',
    color: 'var(--mds-fg)', padding: '3px 8px',
  },
});

const phrases = EditorState.phrases.of({
  Find: '查找', Replace: '替换', next: '下一个', previous: '上一个',
  all: '全选', 'match case': '区分大小写', regexp: '正则', 'by word': '整词',
  replace: '替换', 'replace all': '全部替换', close: '关闭',
  'Go to line': '跳转到行', go: '跳转',
});

function replaceRange(view, from, to, insert, selectStart, selectEnd = selectStart) {
  const transaction=view.state.update({
    changes: { from, to, insert },
    selection: EditorSelection.single(from + selectStart, from + selectEnd),
    annotations: isolateHistory.of('full'),
    userEvent: 'input.format',
    scrollIntoView: true,
  });
  // A protected structural boundary can reject an explicit format/insert.
  // Never tell the caller (e.g. asset insertion) a filtered no-op succeeded.
  view.dispatch(transaction);
  return transaction.docChanged || !!transaction.selection;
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
  // Stream matches rather than materializing a huge array for a long
  // selection with many backticks.
  let longest = 0;
  for (const match of text.matchAll(new RegExp(BACKTICK + '+', 'g'))) {
    longest = Math.max(longest, match[0].length);
  }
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
export function createEditor(container, { onChange, onSelectionChange, onCellState, liveEdit = false, resolveAsset, resolveMedia, saveAttachment, assetScope, onHostHistory } = {}) {
  if (!container || typeof container.appendChild !== 'function') {
    throw new TypeError('createEditor requires a DOM container');
  }
  let view;
  let pendingSearch,searchFrame, alignTableFrame, modeCell, pendingCellMount;
  const snapshots = new WeakMap();
  const liveMode = new Compartment();
  let liveEnabled = !!liveEdit;
  let destroyed = false;
  let composing = false;
  let compositionTimer = null;
  let pendingUserEdit = false;
  let lastText = '';
  // Stable closure for all per-tab EditorStates from this facade. Widgets
  // are mounted only in live mode and stale rendering stops on destroy.
  const liveExtensions = liveEditExtension({
    resolveAsset, resolveMedia, saveAttachment, assetScope, onHostHistory, onCellState,
    tableHeight: block => committedTableHeight(view, block),
    onTableReady: from => pendingCellMount?.(from),
    isComposing: () => composing || !!view?.compositionStarted || !!view?.composing,
    destroyed: () => destroyed,
  });

  const clearTimer = () => {
    if (compositionTimer !== null) clearTimeout(compositionTimer);
    compositionTimer = null;
  };
  function notifySelection(state) {
    const offset = state.selection.main.head;
    const line = state.doc.lineAt(offset);
    onSelectionChange?.(line.number, offset - line.from + 1, offset);
  }
  function flushUserEdit(changes) {
    if (!view || destroyed || !pendingUserEdit) return;
    pendingUserEdit = false;
    const text = view.state.doc.toString();
    if (text === lastText) return;
    lastText = text;
    // A single native edit already has LF/UTF-16 coordinates. Composition
    // and multi-range updates continue through the full text diff.
    let patch;
    if(changes){
      let count=0;
      changes.iterChanges((from,to,_a,_b,inserted)=>{
        patch=++count===1 ? {from,to,insert:inserted.toString()} : undefined;
      });
    }
    onChange?.(text,patch);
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
    ...(onHostHistory ? [] : [history()]),
    drawSelection(),
    dropCursor(),
    indentOnInput(),
    highlightActiveLine(),
    highlightSelectionMatches(),
    search({
      top: false,
      scrollToMatch(range, editor) {
        if (!liveEnabled) return EditorView.scrollIntoView(range);
        // On a cold search, unparsed tables above the match can grow as
        // widgets mount. Give the parser one frame to catch up, then leave
        // space on both sides for wrapped rows.
        ensureSyntaxTree(editor.state, Math.min(range.to, editor.state.doc.length), 16);
        pendingSearch={range,until:performance.now()+1000};
        return EditorView.scrollIntoView(range, { y: 'center' });
      },
    }),
    markdown({ base: markdownLanguage, codeLanguages: languageForFence, extensions: liveMathGrammar }),
    syntaxHighlighting(classHighlighter, { fallback: true }),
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
      ...searchKeymap, ...(onHostHistory ? [] : historyKeymap), ...defaultKeymap, indentWithTab,
    ]),
    EditorView.domEventHandlers({
      beforeinput(event,editor) {
        // Chromium's plaintext contenteditable converts a multiline insertText
        // into DOM blocks. At an existing trailing empty line CodeMirror's
        // native DOM reconciliation can collapse the first inserted newline,
        // even in plain source mode. This event carries the exact committed
        // text, so handle only this unambiguous, cancelable operation as a
        // normal input transaction. IME, ordinary keys, Enter, paste, drop,
        // deletes and replacement/spellcheck input keep CodeMirror's own paths.
        if(!event.cancelable||event.defaultPrevented||event.inputType!=='insertText'||
           event.isComposing||composing||editor.composing||editor.compositionStarted||
           !editor.hasFocus||editor.state.selection.ranges.length!==1||
           typeof event.data!=='string'||!/[\r\n]/.test(event.data))return false;
        const ranges=event.getTargetRanges?.()||[],selection=editor.state.selection.main;
        try{
          if(ranges.length){
            if(ranges.length!==1)return false;
            const range=ranges[0];
            if(editor.posAtDOM(range.startContainer,range.startOffset)!==selection.from||
               editor.posAtDOM(range.endContainer,range.endOffset)!==selection.to)return false;
          }else{
            // An empty target-range list is common for native text input.
            // Only trust the single CM selection if the actual DOM caret/
            // selection maps to exactly the same source positions.
            const dom=editor.root.getSelection?.()||editor.dom.ownerDocument.getSelection();
            if(!dom?.anchorNode||!dom.focusNode||
               !editor.contentDOM.contains(dom.anchorNode)||!editor.contentDOM.contains(dom.focusNode)||
               editor.posAtDOM(dom.anchorNode,dom.anchorOffset)!==selection.anchor||
               editor.posAtDOM(dom.focusNode,dom.focusOffset)!==selection.head)return false;
          }
        }catch{return false;}
        const transaction=editor.state.update({...editor.state.replaceSelection(lf(event.data)),
          userEvent:'input.type',scrollIntoView:true});
        editor.dispatch(transaction);
        event.preventDefault();
        return true;
      },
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
      if(pendingSearch){
        if(update.docChanged||!liveEnabled||!update.state.selection.main.eq(pendingSearch.range))cancelSearchScroll();
        else if(update.geometryChanged||update.viewportChanged)checkSearchLayout();
      }
      if (update.docChanged) {
        modeCell=pendingCellMount=null;
        const userChange = update.transactions.some(
          (transaction) => transaction.docChanged && !transaction.annotation(programmaticLoad),
        );
        if (userChange) {
          const single=!pendingUserEdit && update.transactions.length===1;
          pendingUserEdit = true;
          // Hold preview/dirty callbacks during composition. No DOM rewriting,
          // selection forcing, or editor recreation during ordinary input.
          if (!composing && !update.view.composing) {
            clearTimer();
            flushUserEdit(single ? update.changes : null);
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
    extensions: [liveMode.of(liveEnabled ? liveExtensions : []), ...extensions],
  });
  view = new EditorView({ state: createState(''), parent: container });

  // Tables may replace estimated heights as the parser reaches a distant
  // match. Only keep that match visible while the layout settles. Never
  // scroll back after the user moves the caret or starts scrolling.
  function cancelSearchScroll() {
    if(searchFrame!==undefined)cancelAnimationFrame(searchFrame);
    searchFrame=undefined;
    pendingSearch=undefined;
  }
  function checkSearchLayout(){
    if(searchFrame!==undefined||!pendingSearch)return;
    searchFrame=requestAnimationFrame(()=>{
      searchFrame=undefined;
      if(!pendingSearch)return;
      const {range,until}=pendingSearch;
      if(destroyed||!liveEnabled||performance.now()>until||
          !view.state.selection.main.eq(range)||!view.scrollDOM.clientHeight){
        cancelSearchScroll();return;
      }
      const box=view.coordsAtPos(range.head);
      const viewport=view.scrollDOM.getBoundingClientRect();
      if(box && (box.bottom>viewport.bottom||box.top<viewport.top)){
        view.dispatch({effects:EditorView.scrollIntoView(range,{y:'center'})});
      }
    });
  }
  for(const event of ['wheel','pointerdown','touchstart']){
    view.dom.addEventListener(event,cancelSearchScroll,{capture:true,passive:true});
  }
  function normalizeProjectedCaret(){
    if(!liveEnabled)return;
    const selection=view.state.selection;
    // A fresh CodeMirror state starts at offset 0. If that's a hidden code
    // opener, put its caret in native code text before typing/IME starts.
    // An explicit document end remains the outside insertion position.
    const tr=view.state.update({selection,
      userEvent:selection.main.empty&&selection.main.head===view.state.doc.length?'select.codeBoundary':'select.codeProjection'});
    if(!tr.newSelection.eq(selection))view.dispatch(tr);
  }
  function requireAlive() {
    if (destroyed) throw new Error('Markdown editor has been destroyed');
  }
  // A rendered GFM table is one CodeMirror widget, even when the rows
  // span many viewports. Its row source lines are relative to the widget.
  function tableAtLine(line) {
    if(!liveEnabled)return;
    for(const root of view.contentDOM.querySelectorAll('.cm-live-rich-block[data-kind=table]')){
      const rows=root.querySelector('table')?.rows;
      if(!rows?.length)continue;
      const first=view.state.doc.lineAt(view.posAtDOM(root)).number;
      if(line>=first && line<=first+Number(rows[rows.length-1].dataset.sourceLine)-1)
        return {first,rows};
    }
  }
  function rowAt(rows,value,key){
    let lo=0,hi=rows.length-1;
    while(lo<hi){
      const mid=(lo+hi)>>>1;
      if(key(rows[mid])<value)lo=mid+1;
      else hi=mid;
    }
    return rows[lo];
  }
  const busyComposition = () => composing || view.composing || view.compositionStarted || pendingUserEdit;
  // A save or mode switch can arrive between compositionend and its
  // zero-delay flush. Include the completed word in this same command.
  function finishCompositionForAction() {
    if (composing || view.composing || view.compositionStarted) return false;
    if (pendingUserEdit && compositionTimer !== null) {
      clearTimer();
      flushUserEdit();
    }
    return !pendingUserEdit;
  }
  // Staged cell input is committed at explicit lifecycle boundaries, never
  // silently dropped when a document or its visual mode changes.
  const settleInput = (keepFocus=false) => finishCompositionForAction() && finishTableCell(view,{keepFocus});

  return {
    getText() {
      requireAlive();
      return view.state.doc.toString();
    },
    isInputPending() {
      requireAlive();
      return busyComposition() || tableCellInputPending(view);
    },
    isTableCellEditing() {
      requireAlive();
      return isTableCellEditing(view);
    },
    prepareModeSwitch() {
      requireAlive();
      if(!finishCompositionForAction())return false;
      // Reading hides the editor with its live extensions disabled. Keep
      // the committed cell until the next visible editor consumes it.
      if(liveEnabled)modeCell=null;
      return finishTableCell(view,{remember:cell=>{modeCell=cell;}});
    },
    // Scroll with the visible Markdown, even when the insertion cursor
    // was left at the start of a long document. Never change the selection.
    viewportLine() {
      requireAlive();
      const scroll=view.scrollDOM;
      if(scroll.scrollTop<2)return 1;
      const center=scroll.getBoundingClientRect().top+scroll.clientHeight/2-view.documentTop;
      const block=view.lineBlockAtHeight(Math.max(0,center));
      const line=view.state.doc.lineAt(block.from).number;
      if(block.height>scroll.clientHeight){
        const table=tableAtLine(line);
        if(table){
          const row=rowAt(table.rows,center+view.documentTop,r=>r.getBoundingClientRect().bottom);
          return table.first+Number(row.dataset.sourceLine)-1;
        }
      }
      return line;
    },
    showViewportLine(line) {
      requireAlive();
      cancelSearchScroll();
      cancelAnimationFrame(alignTableFrame);
      const doc=view.state.doc;
      const cell=modeCell?.doc===doc?modeCell:null;
      modeCell=null;
      if(line<=1)view.scrollDOM.scrollTop=0;
      else {
        const pos=doc.line(bound(line,1,doc.lines)).from;
        view.dispatch({effects:EditorView.scrollIntoView(pos,{y:'center'})});
      }
      pendingCellMount=null;
      if(!cell && (!liveEnabled || line<=1))return;
      const selection=view.state.selection;
      const align=()=>{
        if(destroyed||view.state.doc!==doc||!view.scrollDOM.clientHeight)return;
        const table=line>1 && tableAtLine(line);
        if(table && table.rows[0].closest('table').offsetHeight>=view.scrollDOM.clientHeight){
          const row=rowAt(table.rows,line-table.first+1,r=>Number(r.dataset.sourceLine));
          view.scrollDOM.scrollTop+=row.getBoundingClientRect().top-view.scrollDOM.getBoundingClientRect().top-view.scrollDOM.clientHeight/2;
        }
        if(!cell || !view.hasFocus || !view.state.selection.eq(selection))return;
        if(liveEnabled){restoreVisibleTableCell(view,cell);return;}
        const {position,selection:{start,end,direction}}=cell;
        const rect=view.coordsAtPos(position+end),viewport=view.scrollDOM.getBoundingClientRect();
        if(!rect || rect.bottom<=viewport.top || rect.top>=viewport.bottom)return;
        const a=position+start,b=position+end;
        view.dispatch({selection:direction==='backward'?EditorSelection.single(b,a):EditorSelection.single(a,b)});
      };
      // A keystroke can arrive before the next frame. Flush CM's scroll
      // measurement now for an active cell, then restore the exact input
      // as soon as the matching table has been rendered.
      if(!liveEnabled){align();return;}
      if(cell){
        pendingCellMount=from=>{
          if(from!==cell.from)return;
          pendingCellMount=null;
          align();
        };
        view.coordsAtPos(cell.position);
      }
      alignTableFrame=requestAnimationFrame(()=>{pendingCellMount=null;align();});
    },
    getSelection() {
      requireAlive();
      const {from,to,anchor,head} = view.state.selection.main;
      return {from,to,anchor,head};
    },
    // Handles are local to this facade; app owns their lifetime and tab IDs.
    // Keeping the actual EditorState preserves per-tab Undo/Redo, not just text.
    captureState() {
      requireAlive();
      if (!settleInput()) return null;
      const handle = Object.freeze({});
      snapshots.set(handle, { state: view.state, scroll: view.scrollSnapshot(), live: liveEnabled });
      return handle;
    },
    restoreState(handle) {
      requireAlive();
      if (!handle || typeof handle !== 'object') return false;
      const snapshot = snapshots.get(handle);
      if (!snapshot || !settleInput()) return false;
      // View choice is global, whereas selection and history belong to a tab.
      // Compartment reconfiguration changes no source/history.
      const effects=[liveInvalidateAssets.of(null)];
      if(snapshot.live!==liveEnabled)effects.unshift(liveMode.reconfigure(liveEnabled?liveExtensions:[]));
      // Rebuild read-only asset capabilities for the now-active document,
      // even when two tabs contain byte-identical Markdown.
      const state=snapshot.state.update({effects}).state;
      invalidatePending(state.doc.toString());
      view.setState(state);
      if(snapshot.live!==liveEnabled)normalizeProjectedCaret();
      view.dispatch({effects: snapshot.scroll});
      notifySelection(view.state);
      return true;
    },
    moveCursorToPoint(clientX,clientY) {
      requireAlive();
      if (!Number.isFinite(clientX)||!Number.isFinite(clientY)||!settleInput())return false;
      const bounds=view.scrollDOM.getBoundingClientRect();
      if(clientX<bounds.left||clientX>bounds.right||clientY<bounds.top||clientY>bounds.bottom)return false;
      const pos=view.posAtCoords({x:clientX,y:clientY},false);
      if(pos==null)return false;
      view.dispatch({selection:EditorSelection.cursor(pos),scrollIntoView:true});
      return true;
    },
    insertText(markdownText, {selectInserted = false} = {}) {
      requireAlive();
      if (!settleInput()) return false;
      const text = lf(markdownText);
      const {from,to} = view.state.selection.main;
      if (from === to && !text) return false;
      const changed = replaceRange(view, from, to, text, selectInserted ? 0 : text.length, text.length);
      if (changed) view.focus();
      return changed;
    },
    setText(text, { preserveHistory = false } = {}) {
      requireAlive();
      if (!settleInput()) return false;
      const next = lf(text);
      invalidatePending(next);
      if (!preserveHistory) {
        // New file, new history: Ctrl+Z must never restore another file.
        view.setState(createState(next));
        normalizeProjectedCaret();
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
    settleInput(keepFocus=false) {
      requireAlive();
      return settleInput(keepFocus);
    },
    // Extension adapter: the VS Code TextDocument owns history and saved text.
    // A validated authoritative host edit must not be blocked by the local
    // visual fence guards, and must not emit another outgoing edit.
    applyHostPatch(patch, nextText) {
      requireAlive();
      if (!settleInput()) return false;
      if (view.state.doc.toString() === nextText) return true;
      const before = view.state.doc.toString();
      if (!patch || before.slice(0,patch.from)+patch.insert+before.slice(patch.to)!==nextText) return false;
      invalidatePending(nextText);
      view.dispatch({changes:patch, annotations:programmaticLoad.of(true), filter:false});
      normalizeProjectedCaret();
      notifySelection(view.state);
      return view.state.doc.toString()===nextText;
    },
    // Opt-in visual mode, not a document conversion. Reconfiguring does not
    // replace the EditorState or reset history/selection.
    setLiveEdit(enabled) {
      requireAlive();
      const next = !!enabled;
      if (next === liveEnabled) return true;
      if (!settleInput()) return false;
      view.dispatch({ effects: liveMode.reconfigure(next ? liveExtensions : []) });
      liveEnabled = next;
      normalizeProjectedCaret();
      return true;
    },
    isLiveEdit() {
      requireAlive();
      return liveEnabled;
    },
    refreshLiveEdit(resumeCell=false) {
      requireAlive();
      // A resource refresh creates a new asset scope for this same document.
      // Only carry a freshly committed, focused cell across that boundary.
      modeCell=resumeCell && modeCell?.doc===view.state.doc
        ? {...modeCell,scope:typeof assetScope==='function'?assetScope():assetScope} : null;
      pendingCellMount=null;
      cancelAnimationFrame(alignTableFrame);
      if (!liveEnabled) return true;
      if (!settleInput()) return false;
      view.dispatch({effects:liveInvalidateAssets.of(null)});
      return true;
    },
    focus() {
      requireAlive();
      if (!focusActiveTableCell(view)&&!focusVirtualCodeInsertion(view)) view.focus();
    },
    undo() {
      requireAlive();
      if (!settleInput()) return false;
      if (onHostHistory) { onHostHistory("undo"); return true; }
      const changed = undo(view);
      normalizeProjectedCaret();
      view.focus();
      return changed;
    },
    redo() {
      requireAlive();
      if (!settleInput()) return false;
      if (onHostHistory) { onHostHistory("redo"); return true; }
      const changed = redo(view);
      normalizeProjectedCaret();
      view.focus();
      return changed;
    },
    find() {
      requireAlive();
      if (!settleInput()) return false;
      return openSearchPanel(view);
    },
    gotoLine(line) {
      requireAlive();
      if (!settleInput()) return false;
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
      // Cell editing has its own raw Markdown field; do not format the
      // unrelated underlying source caret while that input is active.
      if (focusActiveTableCell(view) || !settleInput()) return false;
      const changed = formatMarkdown(view, kind);
      if (changed) view.focus();
      return changed;
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      modeCell=pendingCellMount=null;
      cancelSearchScroll();
      cancelAnimationFrame(alignTableFrame);
      clearTimer();
      destroyTableCellManager(view);
      view.destroy();
    },
  };
}
