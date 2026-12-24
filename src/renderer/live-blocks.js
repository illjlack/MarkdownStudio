import { EditorSelection, Prec, StateEffect, StateField } from '@codemirror/state';
import { syntaxTree } from '@codemirror/language';
import { Decoration, EditorView, keymap, WidgetType } from '@codemirror/view';
import { renderReadonlyBlock, disposeRenderedContent } from './preview.js';
import { installTableCells, detachTableCells, finishTableCell } from './table-cell-edit.js';
import { inlineActivation, sourceTouched } from './live-syntax.js';
import { ActiveDiagramPreview } from './active-diagram-preview.js';

// The editor's Markdown text remains authoritative. Rich inactive blocks are
// disposable decorations, not HTML-backed editable surfaces. A standalone
// block reveals its native source when touched by the caret/selection. The
// active fenced-code presentation hides only untouched fence characters.
export const liveRefresh = StateEffect.define();
export const liveInvalidateAssets = StateEffect.define();
const MAX_BLOCK_CHARS = 128 * 1024;
const widgetDOM = new WeakMap();
const scopeOf=interaction=>typeof interaction.assetScope==='function'?interaction.assetScope():interaction.assetScope;

export function touchedLines(state) {
  return state.selection.ranges.map(range => ({
    from: state.doc.lineAt(range.from).from,
    to: state.doc.lineAt(range.to).to,
  }));
}

export function intersects(node, ranges) {
  return ranges.some(range => node.from <= range.to && node.to >= range.from);
}

function children(node) {
  const out = [];
  for (let child = node.firstChild; child; child = child.nextSibling) out.push(child);
  return out;
}

function urlNode(node) { return children(node).find(child=>child.name==='URL'); }
function explicitDestination(node) {
  return !!urlNode(node) && children(node).at(-1)?.name==='LinkMark';
}
function destination(node,state) {
  const url=urlNode(node);
  return url ? state.doc.sliceString(url.from,url.to).replace(/^<|>$/g,'') : '';
}


function needsDocumentContext(node, state) {
  // A fragment renderer cannot safely resolve reference links, shortcut
  // references or footnotes. Keep such blocks as source instead of silently
  // showing a different meaning from the full document.
  if (/\[\^[^\]\n]+\]/.test(state.doc.sliceString(node.from, node.to))) return true;
  const walk = parent => {
    for (let c = parent.firstChild; c; c = c.nextSibling) {
      if ((c.name === 'Link' || c.name === 'Image') && !explicitDestination(c)) return true;
      if (walk(c)) return true;
    }
    return false;
  };
  return walk(node);
}

function displayMath(source) {
  const t = source.trim();
  if (!t.startsWith('$$') || t.startsWith('$$$') || t.length <= 4 || !t.endsWith('$$') || t.endsWith('$$$')) return false;
  let escape = 0;
  for (let pos = t.length - 3; pos >= 0 && t[pos] === '\\'; pos--) escape++;
  return escape % 2 === 0 && !!t.slice(2, -2).trim();
}

export function richBlockCandidate(node, state) {
  // Whole top-level blocks only. Nested blocks need a wider Markdown context
  // (list indentation, quote prefix, reference definitions, etc.).
  if (node.parent?.name !== 'Document') return null;
  const doc = state.doc;
  const first = doc.lineAt(node.from);
  const last = doc.lineAt(node.to);
  // Replace complete physical lines, not a partial inline range. Keep any
  // surrounding whitespace inside the replacement's canonical source.
  if (first.from < node.from && /[^ \t]/.test(doc.sliceString(first.from, node.from))) return null;
  if (last.to > node.to && /[^ \t]/.test(doc.sliceString(node.to, last.to))) return null;
  const from = first.from, to = last.to;
  if (to <= from || to - from > MAX_BLOCK_CHARS) return null;
  let kind, codeFences;
  if (node.name === 'FencedCode') {
    const kids = children(node);
    const open = kids[0], close = kids.at(-1);
    // A half-typed fence is always literal. Don't collapse the rest of the
    // document into an accidental block before the closing fence is present.
    if (!open || open.name !== 'CodeMark' || !close || close === open || close.name !== 'CodeMark' ||
        doc.lineAt(open.from).number === doc.lineAt(close.from).number) return null;
    const info = kids.find(child => child.name === 'CodeInfo');
    const language = info ? doc.sliceString(info.from, info.to).trim().split(/\s+/)[0] : '';
    kind = language.toLowerCase() === 'mermaid' ? 'mermaid' : 'fenced-code';
    // Only complete, top-level fenced blocks with a physical body line get
    // the quiet active code header. Never hide newlines, inferred delimiters,
    // empty blocks without a body line, or the Mermaid input fence.
    if (kind === 'fenced-code' && last.number > first.number + 1 &&
        doc.lineAt(open.from).number === first.number &&
        doc.lineAt(close.from).number === last.number &&
        (!info || doc.lineAt(info.from).number === first.number) &&
        first.to > first.from && last.to > last.from) {
      const label = language.length > 80 ? language.slice(0, 80) + '…' : language || '代码';
      codeFences = {
        open: { from:first.from, to:first.to, source:doc.sliceString(first.from,first.to),
          target:info?.from ?? open.to, label },
        close: { from:last.from, to:last.to },
      };
    }
  } else if (node.name === 'Table') {
    if (needsDocumentContext(node, state)) return null;
    kind = 'table';
  } else if (/^SetextHeading[12]$/.test(node.name)) {
    if (needsDocumentContext(node, state)) return null;
    kind = 'setext-heading';
  } else if (node.name === 'Paragraph') {
    const kids = children(node);
    if (displayMath(doc.sliceString(from,to))) kind = 'math-block';
    else if(kids.length===1 && kids[0].from===node.from && kids[0].to===node.to &&
      explicitDestination(kids[0]) && !doc.sliceString(from,to).includes('\n')) {
      const child=kids[0], url=destination(child,state);
      if(child.name==='Image')kind=/^video:/i.test(url)?'video-block':'image-block';
      else if(child.name==='Link'&&/^attachment:/i.test(url))kind='attachment-block';
      else return null;
    } else return null;
  } else return null;
  return { from, to, kind, source: doc.sliceString(from,to), lines: last.number-first.number+1, codeFences };
}

const labels = {
  'fenced-code': '代码', mermaid: 'Mermaid 图', table: '表格',
  'math-block':'公式','math-inline':'公式','image-block':'图片','image-inline':'图片',
  'setext-heading':'标题','video-block':'视频','attachment-block':'附件','attachment-inline':'附件',
};

function quickSourcePosition(block) {
  const {from,source,kind}=block;
  if(kind==='mermaid'||kind==='fenced-code'){
    const newline=source.indexOf('\n');
    if(newline>=0)return from+newline+1;
  }
  if(kind==='math-inline')return from+1;
  if(kind==='math-block'){
    const opening=source.indexOf('$$');
    let at=opening+2;
    while(at<source.length-2&&/\s/.test(source[at]))at++;
    return from+at;
  }
  return from;
}

// A small label on the original opening line, not a second editable
// surface. Both physical newlines and every original source byte remain
// in EditorState.doc. Accessing either fence via the source selection
// reveals it; clicking this label enters the actual opening fence.
class CodeLanguageHeader extends WidgetType {
  constructor(header, interaction, epoch) {
    super();
    this.header=header;
    this.interaction=interaction;
    this.epoch=epoch;
    this.scope=scopeOf(interaction);
  }
  eq(other) {
    const a=this.header, b=other?.header;
    return other instanceof CodeLanguageHeader && this.epoch===other.epoch &&
      Object.is(this.scope,other.scope) && this.interaction===other.interaction &&
      a.from===b.from && a.to===b.to && a.target===b.target &&
      a.source===b.source && a.label===b.label;
  }
  toDOM(view) {
    const button=view.dom.ownerDocument.createElement('button');
    button.type='button';
    button.className='cm-live-code-language';
    button.textContent=this.header.label;
    button.title='编辑代码块语言及原始围栏';
    button.setAttribute('aria-label','代码语言：'+this.header.label+'，编辑原始围栏');
    button.setAttribute('contenteditable','false');
    button.addEventListener('mousedown',event=>{
      if(event.button===0)event.preventDefault();
    });
    button.addEventListener('click',event=>{
      event.preventDefault();event.stopPropagation();
      const {from,to,source,target}=this.header;
      if(view.composing||view.compositionStarted||this.interaction.isComposing?.()||
         this.interaction.destroyed?.()||!Object.is(this.scope,scopeOf(this.interaction))||
         !finishTableCell(view,{focus:false})||view.state.doc.sliceString(from,to)!==source)return;
      view.dispatch({selection:EditorSelection.cursor(target,1),scrollIntoView:true,userEvent:'select.pointer'});
      view.focus();
    });
    return button;
  }
  ignoreEvent(){return true;}
}
const hiddenClosingFence=Decoration.replace({inclusive:false});
function renderActiveCodeFences(ranges,block,state,interaction,epoch) {
  if(!block.codeFences)return;
  const {open,close}=block.codeFences;
  if(!sourceTouched(open,state.selection)){
    ranges.push(Decoration.replace({widget:new CodeLanguageHeader(open,interaction,epoch),inclusive:false})
      .range(open.from,open.to));
  }
  if(!sourceTouched(close,state.selection))ranges.push(hiddenClosingFence.range(close.from,close.to));
}

class RichBlock extends WidgetType {
  constructor(block, interaction, epoch) {
    super();
    this.block = block;
    this.interaction = interaction;
    this.epoch=epoch;
    this.scope=scopeOf(interaction);
  }
  sameContent(other) {
    return other instanceof RichBlock && this.epoch===other.epoch &&
      Object.is(this.scope,other.scope) && this.interaction===other.interaction &&
      this.block.kind === other.block.kind && this.block.source === other.block.source;
  }
  eq(other) {
    return this.sameContent(other) && this.block.from === other.block.from;
  }
  updateDOM(dom, view, previous) {
    // A source edit before this block only moves its range. Reuse the rendered
    // DOM without refetching assets or rebuilding Mermaid.
    if (!this.sameContent(previous)) return false;
    const record = widgetDOM.get(dom);
    if(!record||!record.alive||!Object.is(record.mountedScope,scopeOf(this.interaction)))return false;
    record.block=this.block;
    return true;
  }
  get estimatedHeight() {
    const {kind,lines} = this.block;
    if(this.block.inline)return -1;
    if(kind==='mermaid'||kind==='image-block'||kind==='video-block')return 180;
    if (kind === 'math-block') return 64;
    if (kind === 'setext-heading') return 40;
    return Math.min(1400, 14 + lines * (kind === 'table' ? 30 : 22));
  }
  toDOM(view) {
    const doc = view.dom.ownerDocument;
    const inline=!!this.block.inline;
    const root=doc.createElement(inline?'span':'div');
    root.className=inline?'cm-live-inline-rich':'cm-live-rich-block';
    root.dataset.kind = this.block.kind;
    root.setAttribute('contenteditable', 'false');
    root.setAttribute('role', 'group');
    root.setAttribute('aria-label', (labels[this.block.kind] || '内容') + '预览，点击编辑原文');
    const content=doc.createElement(inline?'span':'div');
    content.className = 'cm-live-rich-content';
    const loading=doc.createElement(inline?'span':'pre');
    loading.className=inline?'cm-live-inline-loading':'cm-live-block-loading';
    // No blank, misleading content on a slow/failed render.
    loading.textContent = this.block.source.slice(0, 320) +
      (this.block.source.length > 320 ? '\n…' : '');
    content.append(loading);
    const edit = doc.createElement('button');
    edit.type = 'button';
    edit.className = 'cm-live-edit-block';
    edit.textContent = this.block.kind==='mermaid'?'编辑流程图':this.block.kind==='math-block'?'编辑公式': '编辑原文';
    edit.setAttribute('aria-label', '编辑' + (labels[this.block.kind] || '内容') + '原文');
    edit.title=this.block.kind==='mermaid'||this.block.kind==='math-block'?'进入公式/图表源码，离开后即时预览':'编辑完整 Markdown 原文';
    root.append(content);
    if(!inline)root.append(edit);
    const scope=()=>scopeOf(this.interaction);
    const mountedScope=scope();
    const record={alive:true,block:this.block,content,mountedScope};
    widgetDOM.set(root,record);
    // Scope and source belong to the mounted widget instance. A tab/path or
    // asset-version change invalidates old asynchronous work even before its
    // DOM is removed. updateDOM only reuses byte-identical Markdown content.
    const current=()=>record.alive&&!this.interaction.destroyed?.()&&
      Object.is(mountedScope,scope())&&record.block.source===this.block.source;
    const interactive = event => !!event.target?.closest?.('video,a.mds-attachment,audio,input,textarea,[data-cell-row][data-cell-column],button:not(.cm-live-edit-block)');
    const reveal = event => {
      if(interactive(event) || (event.button!=null && event.button!==0))return;
      event.preventDefault();
      event.stopPropagation();
      if (!current() || view.composing || view.compositionStarted || this.interaction.isComposing?.() ||
          !finishTableCell(view,{focus:false})) return;
      const {from,to,source} = record.block;
      if (view.state.doc.sliceString(from,to) !== source) return;
      view.dispatch({selection: EditorSelection.cursor(quickSourcePosition(record.block),1), scrollIntoView:true});
      view.focus();
    };
    // Clicking a rich block is an edit action, never HTML navigation.
    root.addEventListener('mousedown',event=>{if(event.button===0&&!interactive(event))event.preventDefault();});
    root.addEventListener('click', reveal);
    const guard = fn => fn && (async (...args) => current() ? fn(...args) : null);
    const renderOptions = {
      kind: this.block.kind, isCurrent: current,
      resolveAsset:guard(this.interaction.resolveAsset),
      resolveMedia:guard(this.interaction.resolveMedia),
      saveAttachment:guard(this.interaction.saveAttachment),
      assetScope:mountedScope,
    };
    Promise.resolve().then(() => {
      if (!current()) return;
      return renderReadonlyBlock(this.block.source, content, renderOptions);
    }).then(result => {
      if (!current()) return;
      if (result?.errors?.length) root.dataset.renderState = 'error';
      else {
        root.dataset.renderState = 'ready';
        if(record.block.kind==='table')installTableCells(root,record,view,this.interaction);
      }
      view.requestMeasure();
    }).catch(() => {
      if (!current()) return;
      root.dataset.renderState = 'error';
      loading.textContent = '无法预览，点击编辑原文\n' + this.block.source.slice(0,320);
      content.replaceChildren(loading);
      view.requestMeasure();
    });
    return root;
  }
  destroy(dom) {
    const record = widgetDOM.get(dom);
    if(record){
      record.alive=false;
      detachTableCells(dom);
      // Pause media and clear data URLs/attachment state on a removed widget,
      // not just when the asynchronous render eventually notices staleness.
      disposeRenderedContent(record.content);
    }
    widgetDOM.delete(dom);
  }
  ignoreEvent() { return true; }
}

function collect(state) {
  const blocks=[];
  // Independent inline source units; ordinary caret motion must never
  // collapse unrelated math/media in the same enclosing paragraph.
  function inlineNodes(parent) {
    for(let node=parent.firstChild;node;node=node.nextSibling) {
      if(node.name==='InlineMath'||node.name==='Image'||node.name==='Link'){
        let kind;
        if(node.name==='InlineMath')kind='math-inline';
        else if(explicitDestination(node)){
          const url=destination(node,state);
          if(node.name==='Image'&&!/^video:/i.test(url))kind='image-inline';
          else if(node.name==='Link'&&/^attachment:/i.test(url))kind='attachment-inline';
        }
        const source=state.doc.sliceString(node.from,node.to);
        if(kind&&!source.includes('\n')&&source.length<=MAX_BLOCK_CHARS)blocks.push({
          from:node.from,to:node.to,name:node.name,source,kind,lines:1,inline:true,
        });
        continue; // Never overlap a rich inline widget with its children.
      }
      if(['FencedCode','CodeBlock','InlineCode','Table','LinkReference','HTMLBlock','InlineHTML'].includes(node.name))continue;
      inlineNodes(node);
    }
  }
  for(let node=syntaxTree(state).topNode.firstChild;node;node=node.nextSibling){
    const candidate=richBlockCandidate(node,state);
    if(candidate)blocks.push(candidate);
    else if(['Paragraph','BulletList','OrderedList','Blockquote'].includes(node.name)||/^ATXHeading/.test(node.name)){
      inlineNodes(node);
    }
  }
  return blocks;
}

export function createRichBlockField(interaction) {
  function compile(state, blocks, epoch) {
    const active = touchedLines(state);
    const revealInline = inlineActivation(state,syntaxTree(state));
    const ranges = [];
    for (const block of blocks) {
      if(block.inline ? revealInline(block,true) : intersects(block,active)){
        const selected=state.selection.main;
        if(block.kind==='fenced-code')renderActiveCodeFences(ranges,block,state,interaction,epoch);
        // While editing one closed Mermaid unit, append a zero-length
        // preview *after* its last source line. This is not a replacement:
        // the complete fence remains native editable Markdown. Selections
        // spanning other blocks keep only source, never many preview panes.
        if(block.kind==='mermaid'&&selected.from>=block.from&&selected.to<=block.to){
          ranges.push(Decoration.widget({widget:new ActiveDiagramPreview(block,interaction,epoch),
            block:true,side:1}).range(block.to));
        }
        continue;
      }
      ranges.push(Decoration.replace({
        widget:new RichBlock(block,interaction,epoch),block:!block.inline,
        // Both block boundary positions must stay outside the widget.
        // Inclusive block tiles lose a physical blank line on native DOM
        // reconciliation when the reader traverses a sibling widget.
        inclusive:false,
      }).range(block.from,block.to));
    }
    return Decoration.set(ranges,true);
  }
  return StateField.define({
    create(state) {
      const blocks = collect(state);
      return { tree:syntaxTree(state), blocks, epoch:0, decorations:compile(state,blocks,0), invalid:false };
    },
    update(value,tr) {
      const state=tr.state;
      const refreshing=tr.effects.some(effect=>effect.is(liveRefresh));
      const invalidating=tr.effects.some(effect=>effect.is(liveInvalidateAssets));
      let epoch=value.epoch + (invalidating ? 1 : 0);
      // Composition can temporarily change whether a fence or paragraph
      // parses. Never replace/recreate the active composition DOM in this
      // period. Mapping existing inactive ranges is all that is needed.
      if (interaction.isComposing?.() || tr.isUserEvent('input.type.compose')) {
        return {...value, epoch, invalid:true, decorations:tr.docChanged ? value.decorations.map(tr.changes) : value.decorations};
      }
      const tree=syntaxTree(state);
      const changed=value.invalid || tr.docChanged || tree!==value.tree;
      if (!changed && !tr.selection && !refreshing && !invalidating) return value;
      const blocks=changed ? collect(state) : value.blocks;
      return {tree,blocks,epoch,decorations:compile(state,blocks,epoch),invalid:false};
    },
    provide: field=>EditorView.decorations.from(field, value=>value.decorations),
  });
}

// A block replacement naturally has no internal visual cursor positions.
// Direct adjacent movement enters its source instead of silently jumping
// over it. On wrapped lines let CM6 move within the current visual row first.
export function richBlockNavigation(field) {
  const move=(direction,vertical,extend)=>view=>{
    if(view.composing||view.compositionStarted)return false;
    const {state}=view, selection=state.selection.main;
    if(!extend&&!selection.empty)return false;
    const line=state.doc.lineAt(selection.head);
    if(vertical){
      const here=view.coordsAtPos(selection.head);
      const edge=view.coordsAtPos(direction>0?line.to:line.from);
      if(here&&edge&&Math.abs(here.top-edge.top)>3)return false;
    }else if(direction>0?selection.head!==line.to:selection.head!==line.from)return false;
    const target=line.number+direction;
    if(target<1||target>state.doc.lines)return false;
    const active=touchedLines(state);
    const block=state.field(field).blocks.find(candidate=>!candidate.inline&&
      state.doc.lineAt(direction>0?candidate.from:candidate.to).number===target&&
      !intersects(candidate,active));
    if(!block)return false;
    const next=state.doc.line(target);
    const head=vertical?Math.min(next.to,next.from+selection.head-line.from):
      direction>0?block.from:block.to;
    view.dispatch({
      selection:EditorSelection.range(extend?selection.anchor:head,head),
      scrollIntoView:true,userEvent:'select.keyboard',
    });
    return true;
  };
  const logicalBoundary=(forward,extend)=>view=>{
    if(view.composing||view.compositionStarted)return false;
    const {state}=view, selection=state.selection.main;
    // While a multiline rich block is revealed as source, Home/End must
    // address its physical Markdown line rather than a stale widget/wrap
    // visual boundary. Other paragraphs retain normal CM wrapping behavior.
    if(!state.field(field).blocks.some(b=>!b.inline&&selection.head>=b.from&&selection.head<=b.to))return false;
    const line=state.doc.lineAt(selection.head), head=forward?line.to:line.from;
    view.dispatch({selection:EditorSelection.range(extend?selection.anchor:head,head),
      scrollIntoView:true,userEvent:'select.keyboard'});
    return true;
  };
  return Prec.high(keymap.of([
    {key:'Home',run:logicalBoundary(false,false),shift:logicalBoundary(false,true)},
    {key:'End',run:logicalBoundary(true,false),shift:logicalBoundary(true,true)},
    {key:'ArrowDown',run:move(1,true,false),shift:move(1,true,true)},
    {key:'ArrowUp',run:move(-1,true,false),shift:move(-1,true,true)},
    {key:'ArrowRight',run:move(1,false,false),shift:move(1,false,true)},
    {key:'ArrowLeft',run:move(-1,false,false),shift:move(-1,false,true)},
  ]));
}
