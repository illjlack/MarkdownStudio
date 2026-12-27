import { EditorSelection, Prec, StateEffect, StateField } from '@codemirror/state';
import { syntaxTree, syntaxTreeAvailable } from '@codemirror/language';
import { Decoration, EditorView, keymap, WidgetType } from '@codemirror/view';
import { renderReadonlyBlock, disposeRenderedContent } from './preview.js';
import { installTableCells, detachTableCells, finishTableCell, updateCommittedCell } from './table-cell-edit.js';
import { inlineActivation } from '../../../shared/renderer/live-syntax.js';
import { addCodeWidgets, continueAfterFence, lineCaretAt, renderCodeBody, nextCodeLanguageEdit, mapCodeFences, editCodeLanguage } from './live-code-body.js';
import { ActiveDiagramPreview, keepReadable } from './active-diagram-preview.js';

// The editor's Markdown text remains authoritative. Rich inactive blocks are
// disposable decorations, not HTML-backed editable surfaces. A standalone
// block reveals its native source when touched by the caret/selection. Complete supported fenced code is projected as native body text at all times.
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
    // Complete top-level code sections use the native code body projection;
    // no inferred delimiters, no special treatment of Mermaid input fences.
    if (kind === 'fenced-code' && last.number > first.number &&
        doc.lineAt(open.from).number === first.number &&
        doc.lineAt(close.from).number === last.number &&
        (!info || doc.lineAt(info.from).number === first.number) &&
        first.to > first.from && last.to > last.from) {
      const label = language.length > 80 ? language.slice(0, 80) + '…' : language || '代码';
      codeFences = {
        open: { from:first.from, to:first.to, source:doc.sliceString(first.from,first.to),
          target:info?.from ?? open.to, markEnd:open.to, fenceChar:doc.sliceString(open.from,open.from+1), label },
        close: { from:last.from, to:last.to }, bodyFrom:first.to+1,
        bodyTo:Math.max(first.to+1,last.from-1),empty:last.number===first.number+1,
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
    const record = widgetDOM.get(dom);
    if(!record||!record.alive||!Object.is(record.mountedScope,scopeOf(this.interaction)))return false;
    if (!this.sameContent(previous)) {
      if (this.block.kind!=='table' || previous.block.kind!=='table' ||
          this.epoch!==previous.epoch || this.interaction!==previous.interaction ||
          !Object.is(this.scope,previous.scope) || !updateCommittedCell(dom,view,this.block)) return false;
    }
    record.block=this.block;
    return true;
  }
  get estimatedHeight() {
    const {kind,lines} = this.block;
    if(this.block.inline)return -1;
    if(kind==='mermaid'||kind==='image-block'||kind==='video-block')return 180;
    if (kind === 'math-block') return 64;
    if(kind==='table'){
      const height=this.interaction.tableHeight?.(this.block);
      if(height)return height;
    }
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
    // DOM is removed. A mounted, resource-free table can also receive a
    // validated cell update once its initial rendering has completed.
    const current=()=>record.alive&&!this.interaction.destroyed?.()&&
      Object.is(mountedScope,scope())&&(record.block.source===this.block.source || record.block.kind==='table');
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
        if(record.block.kind==='mermaid'){
          const graph=content.querySelector('figure.diagram');
          const svg=graph?.querySelector(':scope > svg');
          if(svg)keepReadable(graph,svg);
        }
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

function collect(state, cache) {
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
    // Reuse Lezer's unchanged subtrees only for complete physical lines.
    // Whitespace outside a node is also part of our projection. Recompute
    // shifted code fences, which have additional absolute caret positions.
    const whole=node.tree && state.doc.lineAt(node.from).from===node.from &&
      state.doc.lineAt(node.to).to===node.to;
    const cached=whole && cache.get(node.tree);
    if(cached && (cached.from===node.from || !cached.blocks[0]?.codeFences)){
      const offset=node.from-cached.from;
      for(const block of cached.blocks){
        blocks.push(offset ? {...block,from:block.from+offset,to:block.to+offset} : block);
      }
      continue;
    }
    const start=blocks.length;
    const candidate=richBlockCandidate(node,state);
    if(candidate)blocks.push(candidate);
    else if(['Paragraph','BulletList','OrderedList','Blockquote'].includes(node.name)||/^ATXHeading/.test(node.name)){
      inlineNodes(node);
    }
    if(whole)cache.set(node.tree,{from:node.from,blocks:blocks.slice(start)});
  }
  return blocks;
}

// collect emits disjoint blocks in source order. A single caret can only
// change the projection at the block it leaves or enters.
function blockIndexAt(blocks, pos) {
  let lo=0, hi=blocks.length;
  while(lo<hi){
    const mid=(lo+hi)>>>1;
    if(blocks[mid].to<pos)lo=mid+1;
    else hi=mid;
  }
  return blocks[lo]?.from<=pos ? lo : -1;
}

const blockAt=(blocks,pos)=>blocks[blockIndexAt(blocks,pos)] ?? null;

function caretActivation(state, blocks) {
  const {main,ranges}=state.selection;
  // Full selections and inline boundaries need the complete owner rules.
  if(!main.empty || ranges.length!==1)return undefined;
  const block=blockAt(blocks,main.head);
  if(block?.inline)return undefined;
  // Ordinary code keeps the same body, except for "continue after" at EOF.
  if(block?.codeFences && main.head!==state.doc.length)return null;
  return block;
}

export function createRichBlockField(interaction) {
  const cache=new WeakMap();
  function inactiveRange(block, epoch) {
    // Both boundaries stay outside the widget. Inclusive block tiles lose
    // a physical blank line when CM reads a sibling during DOM reconciliation.
    return Decoration.replace({widget:new RichBlock(block,interaction,epoch),
      block:!block.inline,inclusive:false}).range(block.from,block.to);
  }
  function previewRange(block, epoch) {
    return Decoration.widget({widget:new ActiveDiagramPreview(block,interaction,epoch),
      block:true,side:1}).range(block.to);
  }
  function compile(state, blocks, epoch, languageEdit) {
    const active = touchedLines(state);
    const revealInline = inlineActivation(state,syntaxTree(state));
    const ranges = [];
    for (const block of blocks) {
      if(block.codeFences){renderCodeBody(ranges,block,state,interaction,epoch,languageEdit);continue;}
      if(block.inline ? revealInline(block,true) : intersects(block,active)){
        const selected=state.selection.main;
        // While editing one closed Mermaid unit, append a zero-length
        // preview *after* its last source line. This is not a replacement:
        // the complete fence remains native editable Markdown. Selections
        // spanning other blocks keep only source, never many preview panes.
        if(block.kind==='mermaid'&&selected.from>=block.from&&selected.to<=block.to){
          ranges.push(previewRange(block,epoch));
        }
        continue;
      }
      ranges.push(inactiveRange(block,epoch));
    }
    return Decoration.set(ranges,true);
  }
  // A single edit within one body line cannot affect other Markdown blocks
  // if the grammar still sees the exact same opening and closing fences.
  // Partial parses, IME, language edits and structural changes always go
  // through the ordinary collector.
  function updateFence(value,tr,tree) {
    const {startState:before,state,changes}=tr;
    if(value.invalid || value.languageEdit!=null || tr.reconfigured || tr.effects.length ||
       !(tr.isUserEvent('input.type') || tr.isUserEvent('delete')) ||
       before.selection.ranges.length!==1 || !before.selection.main.empty ||
       state.selection.ranges.length!==1 || !state.selection.main.empty ||
       before.doc.lines!==state.doc.lines || value.tree.length!==before.doc.length ||
       tree.length!==state.doc.length || !syntaxTreeAvailable(before) || !syntaxTreeAvailable(state))return null;
    const index=blockIndexAt(value.blocks,before.selection.main.head);
    const old=value.blocks[index];
    if(!old || (!old.codeFences && old.kind!=='mermaid'))return null;
    let from,to,count=0;
    changes.iterChangedRanges((a,b)=>{from=a;to=b;count++;});
    if(count!==1 || before.doc.lineAt(from).to<to)return null;
    const first=before.doc.lineAt(old.from).to, last=before.doc.lineAt(old.to).from;
    const delta=state.doc.length-before.doc.length;
    if(from<=first || to>=last || before.selection.main.head<=first || before.selection.main.head>=last ||
       state.selection.main.head<=first || state.selection.main.head>=last+delta)return null;
    let node=tree.resolve(from,1);
    while(node.parent && node.parent.name!=='Document')node=node.parent;
    const next=node.name==='FencedCode' && richBlockCandidate(node,state);
    if(!next || next.from!==old.from || next.to!==old.to+delta || next.kind!==old.kind ||
       !!next.codeFences!==!!old.codeFences)return null;

    const blocks=value.blocks.slice(), add=[];
    blocks[index]=next;
    const preview=next.kind==='mermaid';
    if(preview)add.push(previewRange(next,value.epoch));
    // Map line decorations and untouched prefix chunks. Only widgets after
    // the edit need new absolute source positions, including header clicks.
    if(delta)for(let i=index+1;i<blocks.length;i++){
      const b=blocks[i], shifted={...b,from:b.from+delta,to:b.to+delta};
      if(b.codeFences){
        shifted.codeFences=mapCodeFences(b.codeFences,changes);
        addCodeWidgets(add,shifted,interaction,value.epoch,null);
      }else add.push(inactiveRange(shifted,value.epoch));
      blocks[i]=shifted;
    }
    let decorations=value.decorations.map(changes);
    if(add.length)decorations=decorations.update({
      filterFrom:preview?next.to:next.to+1,
      filterTo:delta?state.doc.length:next.to,
      filter:(_from,_to,decoration)=>!decoration.spec.widget,
      add,
    });
    return {...value,tree,blocks,decorations};
  }
  return StateField.define({
    create(state) {
      const blocks = collect(state,cache);
      return { tree:syntaxTree(state), blocks, epoch:0, languageEdit:null, decorations:compile(state,blocks,0,null), invalid:false };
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
        // Keep the exact body boundaries current for successive native IME
        // updates, while avoiding any re-render of its composing DOM.
        const blocks=tr.docChanged?value.blocks.map(block=>block.codeFences?{...block,
          from:tr.changes.mapPos(block.from,-1),to:tr.changes.mapPos(block.to,1),
          codeFences:mapCodeFences(block.codeFences,tr.changes,value.languageEdit)}:block):value.blocks;
        return {...value, blocks, epoch, languageEdit:value.languageEdit==null?null:tr.changes.mapPos(value.languageEdit,-1), invalid:true,
          decorations:tr.docChanged ? value.decorations.map(tr.changes) : value.decorations};
      }
      const tree=syntaxTree(state);
      const changed=value.invalid || tr.docChanged || tree!==value.tree;
      if (!changed && !tr.selection && !refreshing && !invalidating && !tr.effects.some(effect=>effect.is(editCodeLanguage))) return value;
      if(tr.docChanged){
        const updated=updateFence(value,tr,tree);
        if(updated)return updated;
      }
      const blocks=changed ? collect(state,cache) : value.blocks;
      let languageEdit=nextCodeLanguageEdit(value.languageEdit,tr);
      // Editing the visible Mermaid opener can turn it into a regular code
      // header on the first keystroke. Keep that same line editable until
      // the user leaves it, including after a deferred composition refresh.
      if(languageEdit==null && (value.invalid || tr.docChanged && (tr.isUserEvent('input') || tr.isUserEvent('delete'))) &&
         tr.startState.selection.ranges.length===1 && state.selection.ranges.length===1){
        const before=tr.startState.selection.main;
        const previous=blockAt(value.blocks,before.from);
        const open=blockAt(blocks,state.selection.main.from)?.codeFences?.open;
        if(previous?.kind==='mermaid' && open?.from===previous.from &&
           before.to<=tr.startState.doc.lineAt(previous.from).to){
          languageEdit=nextCodeLanguageEdit(previous.from,tr);
        }
      }
      if(!changed && !refreshing && !invalidating && languageEdit===value.languageEdit){
        const active=caretActivation(state,blocks);
        if(active!==undefined && active===caretActivation(tr.startState,blocks))return value;
      }
      return {tree,blocks,epoch,languageEdit,decorations:compile(state,blocks,epoch,languageEdit),invalid:false};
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
    const target=line.number+direction;
    if(target<1||target>state.doc.lines)return false;
    const block=blockAt(state.field(field).blocks,direction>0?line.to+1:line.from-1);
    if(!block||block.inline||block.codeFences||intersects(block,touchedLines(state)))return false;
    if(vertical){
      const here=view.coordsAtPos(selection.head);
      const edge=view.coordsAtPos(direction>0?line.to:line.from);
      if(here&&edge&&Math.abs(here.top-edge.top)>3)return false;
    }else if(direction>0?selection.head!==line.to:selection.head!==line.from)return false;
    const next=state.doc.line(target);
    const head=vertical?lineCaretAt(next,next.from+selection.head-line.from):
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
  // Enter remains a native newline inside code. Mod-Enter explicitly
  // moves beyond a complete fence to a safe paragraph or new text line.
  const leaveFence=view=>{
    const {state}=view, caret=state.selection.main;
    if(view.composing||view.compositionStarted||!caret.empty||state.selection.ranges.length!==1)return false;
    const block=blockAt(state.field(field).blocks,caret.head);
    if(!block || (block.kind!=='mermaid' && !block.codeFences))return false;
    continueAfterFence(view,block);
    return true;
  };
  return Prec.high(keymap.of([
    {key:'Mod-Enter',run:leaveFence},
    {key:'Home',run:logicalBoundary(false,false),shift:logicalBoundary(false,true)},
    {key:'End',run:logicalBoundary(true,false),shift:logicalBoundary(true,true)},
    {key:'ArrowDown',run:move(1,true,false),shift:move(1,true,true)},
    {key:'ArrowUp',run:move(-1,true,false),shift:move(-1,true,true)},
    {key:'ArrowRight',run:move(1,false,false),shift:move(1,false,true)},
    {key:'ArrowLeft',run:move(-1,false,false),shift:move(-1,false,true)},
  ]));
}
