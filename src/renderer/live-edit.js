import { StateEffect } from '@codemirror/state';
import { syntaxTree } from '@codemirror/language';
import { Decoration, EditorView, ViewPlugin, WidgetType } from '@codemirror/view';

// Experimental, reversible live editing. The only source of truth is the
// EditorState document. This module neither parses HTML nor rewrites Markdown;
// it gives *inactive* simple syntax nodes a reading-style appearance. All
// syntax in touched blocks stays visible as ordinary editable source.
const refresh = StateEffect.define();
const hide = Decoration.replace({});
const styled = {
  strong: Decoration.mark({ class: 'cm-live-strong' }),
  emphasis: Decoration.mark({ class: 'cm-live-emphasis' }),
  code: Decoration.mark({ class: 'cm-live-inline-code' }),
};
const headings = Array.from({ length: 6 }, (_, i) =>
  Decoration.line({ class: 'cm-live-heading cm-live-h' + (i + 1) }));
const rawLine = Decoration.line({ class: 'cm-live-raw-line' });
const orderedMark = Decoration.mark({ class: 'cm-live-list-mark' });

class Bullet extends WidgetType {
  eq(other) { return other instanceof Bullet; }
  toDOM(view) {
    const span = view.dom.ownerDocument.createElement('span');
    span.className = 'cm-live-bullet';
    span.setAttribute('aria-hidden', 'true');
    span.textContent = '•';
    return span;
  }
  // Let CodeMirror handle clicks and cursor position like other editor text.
  ignoreEvent() { return false; }
}
const bullet = Decoration.replace({ widget: new Bullet() });

function children(node) {
  const result = [];
  for (let child = node.firstChild; child; child = child.nextSibling) result.push(child);
  return result;
}

function touchedLines(state) {
  return state.selection.ranges.map(range => ({
    from: state.doc.lineAt(range.from).from,
    to: state.doc.lineAt(range.to).to,
  }));
}

function intersects(node, ranges) {
  return ranges.some(range => node.from <= range.to && node.to >= range.from);
}

function addHidden(ranges, from, to) {
  if (from < to) ranges.push(hide.range(from, to));
}

function addInline(ranges, node, state, type, markName) {
  const kids = children(node);
  const first = kids[0], last = kids[kids.length - 1];
  // Trust only delimiters recognized by the actual Markdown grammar. Unknown
  // or unfinished syntax is plain source. No heuristic string replacement.
  if (!first || first === last || first.name !== markName || last.name !== markName ||
      first.from !== node.from || last.to !== node.to || first.to >= last.from) return;
  if (type === 'code') {
    const body = state.doc.sliceString(first.to, last.from);
    // CommonMark trims some whitespace in inline code. Don't imply a rendered
    // value for complicated cases (including multiline code spans).
    if (body.includes('\n') || /^\s|\s$/.test(body)) return;
  }
  addHidden(ranges, first.from, first.to);
  ranges.push(styled[type].range(first.to, last.from));
  addHidden(ranges, last.from, last.to);
}

function addHeading(ranges, node, state, level, reveal) {
  if (state.doc.lineAt(node.from).number !== state.doc.lineAt(node.to).number) return;
  const kids = children(node);
  const head = kids[0];
  if (!head || head.name !== 'HeaderMark' || head.from !== node.from) return;
  let contentFrom = head.to;
  while (contentFrom < node.to && /[ \t]/.test(state.doc.sliceString(contentFrom, contentFrom + 1))) {
    contentFrom++;
  }
  // Don't hide an empty heading: it would appear as an inexplicable blank line.
  const tail = kids[kids.length - 1];
  let contentTo = node.to;
  if (tail !== head && tail.name === 'HeaderMark') {
    contentTo = tail.from;
    while (contentTo > contentFrom && /[ \t]/.test(state.doc.sliceString(contentTo - 1, contentTo))) {
      contentTo--;
    }
  }
  if (contentFrom >= contentTo) return;
  ranges.push(headings[level - 1].range(state.doc.lineAt(node.from).from));
  // Keep the heading's line height unchanged as it receives the caret;
  // reveal all raw delimiters, but avoid a vertical reflow on clicking it.
  if (reveal) return;
  addHidden(ranges, head.from, contentFrom);
  if (contentTo < node.to) addHidden(ranges, contentTo, node.to);
}

function simpleListMarker(node, state) {
  const kids = children(node);
  const marker = kids[0];
  const paragraph = kids[1];
  // Nested, multiline, task or non-paragraph list items retain their source.
  if (kids.length !== 2 || marker.name !== 'ListMark' || paragraph.name !== 'Paragraph' ||
      state.doc.lineAt(node.from).number !== state.doc.lineAt(node.to).number ||
      /^\[[ xX]\](?:[ \t]|$)/.test(state.doc.sliceString(paragraph.from, paragraph.to))) return null;
  return marker;
}

function addListMarker(ranges, marker, state) {
  const markerText = state.doc.sliceString(marker.from, marker.to);
  ranges.push((/^[-+*]$/.test(markerText) ? bullet : orderedMark).range(marker.from, marker.to));
}

function addRawLines(ranges, seen, node, view, viewport) {
  // Multi-line blocks aren't visually collapsed in this experimental mode.
  // Keep fences, code, and tables literal; make the raw structure easier to read.
  const doc = view.state.doc;
  const start = doc.lineAt(Math.max(node.from, viewport.from)).number;
  const end = doc.lineAt(Math.min(node.to, viewport.to)).number;
  for (let lineNo = start; lineNo <= end; lineNo++) {
    const key = 'raw-line:' + lineNo;
    if (!seen.has(key)) {
      seen.add(key);
      ranges.push(rawLine.range(doc.line(lineNo).from));
    }
  }
}

export function liveEditDecorations(view) {
  const { state } = view;
  const tree = syntaxTree(state);
  const active = touchedLines(state);
  const output = [];
  const seen = new Set();
  // The parser can be partial for very large documents. Unknown/unparsed
  // ranges stay raw. As CodeMirror advances its parse, the plugin refreshes.
  for (const viewport of view.visibleRanges) {
    tree.iterate({
      from: viewport.from, to: viewport.to,
      enter(ref) {
        const node = ref.node;
        const name = node.name;
        const key = name + ':' + node.from + ':' + node.to;
        const once = () => {
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        };
        // Preserve literal source for constructs not safely representable as
        // inline decorations. Also don't decorate their descendants.
        if (name === 'FencedCode' || name === 'CodeBlock' || name === 'Table' ||
            /^SetextHeading/.test(name)) {
          addRawLines(output, seen, node, view, viewport);
          return false;
        }
        if (['Blockquote', 'HTMLBlock', 'CommentBlock', 'ProcessingInstructionBlock',
             'LinkReference', 'Link', 'Image', 'Autolink', 'InlineHTML', 'Entity'].includes(name)) {
          return false;
        }
        // Reveal the entire touched paragraph, heading or list item, not only
        // the selected inline token. A range crossing blocks reveals them all.
        if ((name === 'Paragraph' || name === 'ListItem') && intersects(node, active)) return false;
        const heading = /^ATXHeading([1-6])$/.exec(name);
        if (heading) {
          const reveal = intersects(node, active);
          if (once()) addHeading(output, node, state, Number(heading[1]), reveal);
          if (reveal) return false;
        } else if (name === 'ListItem') {
          // This restriction also keeps nested/complex list subtrees raw.
          const marker = simpleListMarker(node, state);
          if (!marker) return false;
          if (once()) addListMarker(output, marker, state);
        } else if (name === 'StrongEmphasis') {
          if (once()) addInline(output, node, state, 'strong', 'EmphasisMark');
        } else if (name === 'Emphasis') {
          if (once()) addInline(output, node, state, 'emphasis', 'EmphasisMark');
        } else if (name === 'InlineCode') {
          if (once()) addInline(output, node, state, 'code', 'CodeMark');
          return false;
        }
        return true;
      },
    });
  }
  return Decoration.set(output, true);
}

const livePlugin = ViewPlugin.fromClass(class {
  constructor(view) {
    this.view = view;
    this.decorations = liveEditDecorations(view);
    this.composing = false;
    this.timer = null;
  }
  update(update) {
    // During native IME composition, keep existing DOM ranges mapped over
    // the source edits. The active block was already raw before composition.
    // Rebuild only after composition ends; never move/recreate the caret.
    if (this.composing || update.view.compositionStarted || update.view.composing) {
      if (update.docChanged) this.decorations = this.decorations.map(update.changes);
      return;
    }
    if (update.docChanged || update.selectionSet || update.viewportChanged ||
        syntaxTree(update.state) !== syntaxTree(update.startState) ||
        update.transactions.some(tr => tr.effects.some(effect => effect.is(refresh)))) {
      this.decorations = liveEditDecorations(update.view);
    }
  }
  compositionStart() {
    this.composing = true;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }
  compositionEnd() {
    this.composing = false;
    if (this.timer !== null) clearTimeout(this.timer);
    let attempts = 0;
    const requestRefresh = () => {
      this.timer = null;
      if (this.composing) return;
      if (this.view.compositionStarted || this.view.composing) {
        // Some browsers release the composition view on a delayed event.
        // Never keep polling forever; the next normal update will refresh.
        if (++attempts <= 8) this.timer = setTimeout(requestRefresh, 32);
        return;
      }
      this.view.dispatch({ effects: refresh.of(null) });
    };
    this.timer = setTimeout(requestRefresh, 0);
  }
  destroy() {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }
}, {
  decorations: plugin => plugin.decorations,
  eventObservers: {
    compositionstart() { this.compositionStart(); },
    compositionend() { this.compositionEnd(); },
  },
});

const liveTheme = EditorView.theme({
  '&': {
    backgroundColor: '#fff',
    color: '#202124',
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif',
    fontSize: '16px',
  },
  '.cm-scroller': {
    fontFamily: 'inherit',
    lineHeight: '1.7',
  },
  '.cm-content': {
    maxWidth: '900px',
    width: '100%',
    boxSizing: 'border-box',
    margin: '0 auto',
    padding: '38px clamp(16px, 4vw, 34px) 88px',
  },
  '.cm-line': { paddingLeft: '2px', paddingRight: '2px' },
  '.cm-gutters': { display: 'none' },
  '.cm-activeLine': { backgroundColor: '#f8f8f8', borderRadius: '4px' },
  '.cm-live-heading': { fontWeight: '700', color: '#212121', lineHeight: '1.35' },
  '.cm-live-heading span': { textDecoration: 'none' },
  '.cm-live-h1': { fontSize: '26px' },
  '.cm-live-h2': { fontSize: '23px' },
  '.cm-live-h3': { fontSize: '19px' },
  '.cm-live-h4': { fontSize: '17px' },
  '.cm-live-h5': { fontSize: '16px' },
  '.cm-live-h6': { fontSize: '15px', color: '#555' },
  '.cm-live-strong': { fontWeight: '650', color: 'inherit' },
  '.cm-live-emphasis': { fontStyle: 'italic', color: 'inherit' },
  '.cm-live-inline-code': {
    backgroundColor: '#f4f4f4',
    borderRadius: '4px',
    padding: '0.06em 0.25em',
    fontSize: '0.9em',
    fontFamily: '"Cascadia Code", Consolas, monospace',
    color: '#353535',
  },
  '.cm-live-bullet': { color: '#626262', paddingRight: '0.15em' },
  '.cm-live-list-mark': { color: '#626262', fontVariantNumeric: 'tabular-nums' },
  '.cm-live-raw-line': { fontFamily: '"Cascadia Code", Consolas, monospace', fontSize: '0.9em' },
});

/** Mount via a Compartment, off by default. Safe to remove without editing. */
export function liveEditExtension() {
  return [liveTheme, livePlugin, EditorView.editorAttributes.of({ class: 'cm-live-edit' })];
}
