import { isolateHistory } from '@codemirror/commands';
import { syntaxTree } from '@codemirror/language';
import { Decoration, EditorView, keymap, ViewPlugin, WidgetType } from '@codemirror/view';
import { cancelDetachedTableCell } from './table-cell-edit.js';
import { inlineActivation, sourceTouched } from './live-syntax.js';
import { codeBodyNavigation, codeBodyProtection, codeVirtualFocus, codeHeaderFocus } from './live-code-body.js';
import { createRichBlockField, richBlockNavigation, richBlockCandidate, touchedLines, intersects, liveRefresh, liveInvalidateAssets } from './live-blocks.js';
export { liveInvalidateAssets } from './live-blocks.js';

// Reversible live editing: EditorState.doc is the only source. Decorations
// give inactive syntax a reading appearance; active inline owners reveal
// their own source, and complete complex blocks reveal their native editor.
export const liveMathGrammar = {
  defineNodes:['InlineMath'],
  parseInline:[{
    name:'InlineMath', before:'Emphasis',
    parse(cx,next,pos) {
      if (next!==36 || cx.char(pos+1)===36 || cx.char(pos-1)===36 ||
          pos+1>=cx.end || /\s/.test(cx.slice(pos+1,pos+2))) return -1;
      for (let q=pos+1; q<cx.end && q-pos<=10000; q++) {
        const char=cx.char(q);
        if (char===10 || char===13) return -1;
        if (char!==36) continue;
        let n=0;
        for (let p=q-1;p>=pos && cx.char(p)===92;p--) n++;
        if (n%2) continue;
        if (q<=pos+1 || /\s/.test(cx.slice(q-1,q)) || cx.char(q+1)===36 ||
            /\d/.test(cx.slice(q+1,q+2))) return -1;
        return cx.addElement(cx.elt('InlineMath',pos,q+1));
      }
      return -1;
    },
  }],
};
const hide = Decoration.replace({inclusive:false});
const rawMarker = Decoration.mark({class:'cm-live-source-marker'});
const rawMath = Decoration.mark({class:'cm-live-inline-math-source'});
const styled = {
  strong: Decoration.mark({ class: 'cm-live-strong' }),
  emphasis: Decoration.mark({ class: 'cm-live-emphasis' }),
  code: Decoration.mark({ class: 'cm-live-inline-code' }),
  strike: Decoration.mark({ class: 'cm-live-strike' }),
  link: Decoration.mark({ class: 'cm-live-link' }),
};
const headings = Array.from({ length: 6 }, (_, i) =>
  Decoration.line({ class: 'cm-live-heading cm-live-h' + (i + 1) }));
const rawLine = Decoration.line({ class: 'cm-live-raw-line' });
const orderedMark = Decoration.mark({ class: 'cm-live-list-mark' });
const quoteLine = Decoration.line({class:'cm-live-quote'});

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

function addHidden(ranges, from, to) {
  if (from < to) ranges.push(hide.range(from, to));
}

function addInline(ranges, node, state, type, markName, reveal) {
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
  if (reveal) {
    ranges.push(rawMarker.range(first.from,first.to),rawMarker.range(last.from,last.to));
  } else {
    addHidden(ranges, first.from, first.to);
    addHidden(ranges, last.from, last.to);
  }
  // Preserve semantic appearance and geometry even with the caret inside.
  ranges.push(styled[type].range(first.to, last.from));
}

function addHeading(ranges, node, state, level) {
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
  // Prefix/suffix activate independently; editing a heading's text neither
  // reveals unrelated inline tokens nor changes its heading size.
  const prefix={from:head.from,to:contentFrom};
  const suffix={from:contentTo,to:node.to};
  if(sourceTouched(prefix,state.selection))ranges.push(rawMarker.range(prefix.from,prefix.to));
  else addHidden(ranges,prefix.from,prefix.to);
  if(suffix.from<suffix.to){
    if(sourceTouched(suffix,state.selection))ranges.push(rawMarker.range(suffix.from,suffix.to));
    else addHidden(ranges,suffix.from,suffix.to);
  }
}

class TaskBox extends WidgetType {
  constructor(from,source) {super();this.from=from;this.source=source;}
  eq(other) {return other instanceof TaskBox && this.from===other.from && this.source===other.source;}
  toDOM(view) {
    const button=view.dom.ownerDocument.createElement('button');
    const checked=/[xX]/.test(this.source);
    button.className='cm-live-task-box'+(checked?' is-checked':'');
    button.type='button';
    button.textContent=checked?'✓':'';
    button.setAttribute('aria-label', checked?'取消完成':'标记完成');
    button.setAttribute('role','checkbox');
    button.setAttribute('aria-checked',String(checked));
    button.setAttribute('contenteditable','false');
    button.addEventListener('mousedown',event=>event.preventDefault());
    button.addEventListener('click',event=>{
      event.preventDefault();event.stopPropagation();
      if(view.composing||view.compositionStarted||view.state.doc.sliceString(this.from,this.from+3)!==this.source)return;
      view.dispatch({
        changes:{from:this.from+1,to:this.from+2,insert:checked?' ':'x'},
        annotations:isolateHistory.of('full'),userEvent:'input.task',
      });
      view.focus();
    });
    return button;
  }
  ignoreEvent() {return true;}
}

function addListMarker(ranges,node,state) {
  const kids=children(node), marker=kids[0];
  if(!marker||marker.name!=='ListMark')return false;
  const markerText=state.doc.sliceString(marker.from,marker.to);
  const isBullet=/^[-+*]$/.test(markerText);
  const task=kids[1]?.name==='Task'?kids[1].firstChild:null;
  const checkedTask=task?.name==='TaskMarker' && /^\[[ xX]\]$/.test(state.doc.sliceString(task.from,task.to));
  // Hang soft wraps under the text. Use font-relative widths, not a DOM
  // measurement on every keystroke. Keep quoted and tabbed prefixes literal.
  const line=state.doc.lineAt(marker.from),depth=marker.from-line.from;
  const end=checkedTask?task.to:marker.to;
  if(depth<=24 && /^ *$/.test(line.text.slice(0,depth)) && end<line.to){
    const gap=/^ +/.exec(line.text.slice(end-line.from,end-line.from+4))?.[0].length;
    if(gap){
      const digits=isBullet?0:markerText.length-1;
      const mark=isBullet?(checkedTask?0:.55):.24;
      const width=mark+(checkedTask?1.035:0)+(depth+gap+(checkedTask&&!isBullet?1:0))*.27;
      ranges.push(Decoration.line({class:'cm-live-list-row',attributes:{
        style:'--mds-list-indent:calc('+digits+'ch + '+width.toFixed(3)+'em)',
      }}).range(line.from));
    }
  }
  if(checkedTask) {
    if(sourceTouched({from:marker.from,to:task.to},state.selection))return true;
    if(isBullet)addHidden(ranges,marker.from,task.from);
    else ranges.push(orderedMark.range(marker.from,marker.to));
    ranges.push(Decoration.replace({widget:new TaskBox(task.from,state.doc.sliceString(task.from,task.to))}).range(task.from,task.to));
  } else if(!sourceTouched(marker,state.selection))ranges.push((isBullet?bullet:orderedMark).range(marker.from,marker.to));
  return true;
}

function addQuoteLines(ranges,seen,node,view,viewport) {
  const doc=view.state.doc;
  const from=doc.lineAt(Math.max(node.from,viewport.from)).number;
  const to=doc.lineAt(Math.min(node.to,viewport.to)).number;
  for(let n=from;n<=to;n++){
    const key='quote-line:'+n;
    if(!seen.has(key)){seen.add(key);ranges.push(quoteLine.range(doc.line(n).from));}
  }
}

function addQuoteMark(ranges,node,state) {
  let to=node.to;
  const next=state.doc.sliceString(to,Math.min(to+1,state.doc.length));
  if(/[ \t]/.test(next))to++;
  if(sourceTouched({from:node.from,to},state.selection))ranges.push(rawMarker.range(node.from,to));
  else addHidden(ranges,node.from,to);
}

function addLink(ranges,node,state,reveal) {
  const kids=children(node), marks=kids.filter(c=>c.name==='LinkMark');
  const first=marks[0], close=marks[1], last=marks.at(-1);
  const url=kids.find(c=>c.name==='URL');
  if(url&&/^<?attachment:/i.test(state.doc.sliceString(url.from,url.to)))return false;
  if(!first||!close||!last||!url||
     state.doc.sliceString(first.from,first.to)!=='['||
     state.doc.sliceString(close.from,close.to)!==']'||
     state.doc.sliceString(last.from,last.to)!==')'||
     first.from!==node.from||last.to!==node.to||first.to>=close.from)return false;
  if(reveal)ranges.push(rawMarker.range(first.from,first.to),rawMarker.range(close.from,node.to));
  else {addHidden(ranges,first.from,first.to);addHidden(ranges,close.from,node.to);}
  ranges.push(styled.link.range(first.to,close.from));
  return true;
}

function addRawLines(ranges, seen, node, view, viewport) {
  // Active and unsupported complex blocks retain source and fixed-width
  // styling while their inactive, isolated counterparts use rich widgets.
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
  const revealInline = inlineActivation(state,tree);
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
        if (name==='FencedCode'||name==='CodeBlock'||name==='Table'||/^SetextHeading/.test(name)) {
          const candidate=richBlockCandidate(node,state);
          if(!candidate?.codeFences&&(!candidate||intersects(node,active)))addRawLines(output,seen,node,view,viewport);
          return false;
        }
        if (['HTMLBlock','CommentBlock','ProcessingInstructionBlock',
             'LinkReference','Image','Autolink','InlineHTML','Entity'].includes(name)) return false;
        if(name==='InlineMath'){
          if(revealInline(node)&&once())output.push(rawMath.range(node.from,node.to));
          return false;
        }
        if (name==='Blockquote') {
          // Quotes containing another quote retain literal prefixes; simple
          // quotes can safely conceal each recognized QuoteMark.
          if (children(node).some(child=>child.name==='Blockquote'))return false;
          addQuoteLines(output,seen,node,view,viewport);
        } else if(name==='QuoteMark'){
          if(once())addQuoteMark(output,node,state);
          return false;
        }
        // Standalone rich blocks use the separate whole-block source editor.
        // Ordinary paragraphs, headings and lists always descend into inline
        // syntax; the active caret never exposes an unrelated sibling token.
        if(name==='Paragraph'&&richBlockCandidate(node,state))return false;
        const heading = /^ATXHeading([1-6])$/.exec(name);
        if (heading) {
          if (once()) addHeading(output, node, state, Number(heading[1]));
        } else if (name === 'ListItem') {
          if(once())addListMarker(output,node,state);
        } else if (name === 'StrongEmphasis') {
          if (once()) addInline(output, node, state, 'strong', 'EmphasisMark',revealInline(node));
        } else if (name === 'Emphasis') {
          if (once()) addInline(output, node, state, 'emphasis', 'EmphasisMark',revealInline(node));
        } else if (name==='Strikethrough') {
          if(once())addInline(output,node,state,'strike','StrikethroughMark',revealInline(node));
        } else if (name==='Link') {
          if(once()&&!addLink(output,node,state,revealInline(node)))return false;
        } else if (name === 'InlineCode') {
          if (once()) addInline(output, node, state, 'code', 'CodeMark',revealInline(node));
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
    // the source edits. The active syntax was already raw before composition.
    // Rebuild only after composition ends; never move/recreate the caret.
    if (this.composing || update.view.compositionStarted || update.view.composing) {
      if (update.docChanged) this.decorations = this.decorations.map(update.changes);
      return;
    }
    if (update.docChanged || update.selectionSet || update.viewportChanged ||
        syntaxTree(update.state) !== syntaxTree(update.startState) ||
        update.transactions.some(tr => tr.effects.some(effect => (effect.is(liveRefresh)||effect.is(liveInvalidateAssets))))) {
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
      this.view.dispatch({ effects: liveRefresh.of(null) });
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
    backgroundColor: 'var(--mds-bg)',
    color: 'var(--mds-fg)',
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
  // Live mode has a clean reading canvas, even on the active line. Source
  // mode retains the conventional active-line highlight.
  '.cm-line.cm-activeLine': { backgroundColor: 'transparent' },
  '.cm-live-source-marker': { color: 'var(--mds-muted)', fontWeight: '400', fontStyle:'normal', textDecoration:'none' },
  '.cm-live-inline-math-source': { color:'var(--mds-fg)', fontFamily:'var(--mds-mono)',fontSize:'.95em' },
  '.cm-live-heading': { fontWeight: '700', color: 'var(--mds-fg)', lineHeight: '1.35' },
  '.cm-live-heading span': { textDecoration: 'none' },
  '.cm-live-h1': { fontSize: '26px' },
  '.cm-live-h2': { fontSize: '23px' },
  '.cm-live-h3': { fontSize: '19px' },
  '.cm-live-h4': { fontSize: '17px' },
  '.cm-live-h5': { fontSize: '16px' },
  '.cm-live-h6': { fontSize: '15px', color: 'var(--mds-muted)' },
  '.cm-live-strong': { fontWeight: '650', color: 'inherit' },
  '.cm-live-emphasis': { fontStyle: 'italic', color: 'inherit' },
  '.cm-live-strike': {textDecoration:'line-through'},
  '.cm-live-link': {textDecoration:'underline',textDecorationColor:'var(--mds-border)',textUnderlineOffset:'3px'},
  '.cm-live-quote': {borderLeft:'3px solid var(--mds-border)',paddingLeft:'14px',color:'var(--mds-fg)'},
  '.cm-live-task-box': {display:'inline-flex',alignItems:'center',justifyContent:'center',
    width:'1em',height:'1em',padding:'0',marginRight:'.15em',border:'1px solid var(--mds-border)',borderRadius:'3px',
    fontSize:'.9em',lineHeight:'1',verticalAlign:'-.05em',color:'var(--mds-fg)',background:'var(--mds-bg)',cursor:'pointer'},
  '.cm-live-task-box.is-checked': {background:'var(--mds-subtle)'},
  // CM measures widget border boxes. Vertical margins are missing from its
  // height map and cause clicks below tables/diagrams to hit the wrong row.
  '.cm-live-rich-block': {position:'relative',maxWidth:'100%',minWidth:'0',whiteSpace:'normal',
    cursor:'text',margin:'0',padding:'6px 0'},
  '.cm-live-rich-content': {width:'100%',maxWidth:'none',minWidth:'0',boxSizing:'border-box',
    padding:'0',margin:'0',whiteSpace:'normal',fontFamily:'inherit',background:'transparent'},
  '.cm-live-block-loading': {margin:'0',padding:'8px',border:'1px solid var(--mds-border)',background:'var(--mds-code)',
    borderRadius:'4px',fontSize:'.9em',whiteSpace:'pre-wrap',overflowWrap:'anywhere'},
  '.cm-live-edit-block': {position:'absolute',zIndex:1,top:'0',right:'0',padding:'3px 8px',
    border:'1px solid var(--mds-border)',borderRadius:'4px',fontFamily:'inherit',fontSize:'12px',color:'var(--mds-fg)',
    background:'var(--mds-bg)',opacity:'0',cursor:'pointer'},
  '.cm-live-rich-block:hover .cm-live-edit-block, .cm-live-rich-block:focus-within .cm-live-edit-block': {opacity:'1'},
  '.cm-live-rich-block[data-kind=fenced-code] pre': {maxHeight:'min(65vh, 720px)',overflow:'auto'},
  // The ordinary rich-block source button overlays its preview. A directly
  // editable table needs every cell's pointer target, especially the last
  // column on a narrow screen. Give its source button a separate quiet row.
  '.cm-live-rich-block[data-table-editing=direct] .cm-live-edit-block': {
    position:'static',display:'block',margin:'4px 0 0 auto',padding:'2px 6px',
    opacity:'0.72',fontSize:'11px',background:'transparent',borderColor:'transparent',
  },
  '.cm-live-rich-block[data-table-editing=direct] th, .cm-live-rich-block[data-table-editing=direct] td': {cursor:'text',minWidth:'3.5em'},
  '.cm-live-rich-block[data-table-editing=direct] td:focus, .cm-live-rich-block[data-table-editing=direct] th:focus': {
    outline:'1px solid var(--mds-focus)',outlineOffset:'-1px'},
  '.cm-live-table-exit': {display:'block',margin:'4px auto',font:'inherit',fontSize:'13px',
    background:'var(--mds-subtle)',color:'var(--mds-link)',border:'1px solid var(--mds-border)',
    padding:'2px 12px',cursor:'pointer',borderRadius:'4px'},
  '.cm-live-cell-size': {display:'block',minHeight:'1.62em',visibility:'hidden'},
  '.cm-live-cell-active': {position:'relative',background:'var(--mds-subtle)',outline:'1px solid var(--mds-focus)',outlineOffset:'-1px'},
  '.cm-live-cell-input': {
    position:'absolute',left:'2px',top:'4px',width:'calc(100% - 4px)',minWidth:0,font:'inherit',color:'var(--mds-input-fg)',
    border:'1px solid var(--mds-border)',borderRadius:'3px',padding:'3px 4px',background:'var(--mds-input)',outline:'none',
  },
  '.cm-live-cell-input:focus': {borderColor:'var(--mds-focus)'},
  '.cm-live-cell-error': {display:'block',paddingTop:'6px',color:'var(--mds-error)',fontSize:'12px',whiteSpace:'normal'},
  '.cm-live-cell-error[hidden]': {display:'none'},

  '.cm-live-inline-rich': {display:'inline',whiteSpace:'normal',cursor:'text'},
  '.cm-live-inline-loading': {fontFamily:'monospace',background:'var(--mds-code)',fontSize:'.9em'},
  '.cm-live-inline-rich .cm-live-rich-content, .cm-live-inline-rich .cm-live-rich-content p': {
    display:'inline',width:'auto',padding:'0',margin:'0',containerType:'normal'},
  '.cm-live-inline-rich img': {maxWidth:'min(12em, 100%)',maxHeight:'8em',verticalAlign:'middle'},

  '.cm-live-inline-code': {
    backgroundColor: 'var(--mds-code)',
    borderRadius: '4px',
    padding: '0.06em 0.25em',
    fontSize: '0.9em',
    fontFamily: 'var(--mds-mono)',
    color: 'var(--mds-fg)',
  },
  '.cm-live-bullet': { color: 'var(--mds-muted)', paddingRight: '0.15em' },
  '.cm-live-list-mark': { color: 'var(--mds-muted)', fontVariantNumeric: 'tabular-nums' },
  // All complete top-level code bodies have the same geometry, focused or
  // not. The small header and footer are structural projection only.
  '.cm-line.cm-live-code-header, .cm-line.cm-live-code-header.cm-activeLine': {
    background:'var(--mds-code)', borderRadius:'6px 6px 0 0',padding:'3px 12px 0',
    fontFamily:'system-ui,"Microsoft YaHei UI",sans-serif',fontSize:'12px',lineHeight:'1.8',color:'var(--mds-muted)',
  },
  '.cm-line.cm-live-code-body, .cm-line.cm-live-code-body.cm-activeLine': {
    background:'var(--mds-code)',padding:'0 12px',fontFamily:'var(--mds-mono)',
    fontSize:'0.9em',lineHeight:'1.65',
  },
  '.cm-line.cm-live-code-footer, .cm-line.cm-live-code-footer.cm-activeLine': {
    background:'var(--mds-code)',borderRadius:'0 0 6px 6px',padding:'0 12px',fontSize:'0px',lineHeight:'8px',minHeight:'8px',
  },
  '.cm-line.cm-live-code-footer.cm-live-code-after, .cm-line.cm-live-code-footer.cm-live-code-after.cm-activeLine': {
    background:'linear-gradient(var(--mds-code) 0 8px,var(--mds-bg) 8px)',borderRadius:'0',padding:'8px 2px 0',
    fontSize:'16px',lineHeight:'1.7',
  },
  '.cm-line.cm-live-code-empty, .cm-line.cm-live-code-empty.cm-activeLine': {
    background:'var(--mds-code)',borderRadius:'0 0 6px 6px',padding:'0 12px 8px',
    fontSize:'0.9em',lineHeight:'1.65',
  },
  '.cm-live-code-add-body': {font:'inherit',fontSize:'12px',color:'var(--mds-muted)',background:'transparent',
    border:'0',padding:'0',cursor:'pointer'},
  '.cm-live-code-add-body:hover': {textDecoration:'underline',color:'var(--mds-fg)'},
  '.cm-live-code-continue': {fontSize:'12px',fontFamily:'inherit',opacity:'0.75'},
  '.cm-live-code-language': {
    fontFamily:'system-ui,"Microsoft YaHei UI",sans-serif',fontSize:'12px',fontWeight:'500',
    lineHeight:'inherit',color:'var(--mds-muted)',background:'transparent',border:'0',
    borderRadius:'3px',padding:'0',maxWidth:'100%',textOverflow:'ellipsis',
    overflow:'hidden',whiteSpace:'nowrap',cursor:'pointer',verticalAlign:'baseline',
  },
  '.cm-live-code-language:hover': {background:'transparent',color:'var(--mds-fg)',textDecoration:'underline'},
  '.cm-live-raw-line': { fontFamily: 'var(--mds-mono)', fontSize: '0.9em' },
});

/** Mount via a Compartment. Removing it never alters source or history. */
export function liveEditExtension(interaction={}) {
  const field=createRichBlockField(interaction);
  return [liveTheme,field,codeBodyProtection(field,interaction),codeBodyNavigation(field),codeVirtualFocus,codeHeaderFocus(field,interaction),richBlockNavigation(field),keymap.of([{key:'Escape',run:cancelDetachedTableCell}]),
    livePlugin,EditorView.editorAttributes.of({class:'cm-live-edit'})];
}
