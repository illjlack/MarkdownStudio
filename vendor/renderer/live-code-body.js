import { EditorSelection, EditorState, findClusterBreak, Prec, StateEffect, Transaction } from '@codemirror/state';
import { Decoration, EditorView, keymap, WidgetType } from '@codemirror/view';
import { syntaxTree } from '@codemirror/language';
import { undo, redo } from '@codemirror/commands';
import { finishTableCell } from './table-cell-edit.js';

// A fenced code body is native CodeMirror text in *both* focused and
// unfocused live mode. Delimiters are structural source, not text widgets to
// click through. An explicit header activation alone reveals the actual
// opening fence line, including its original delimiters and info string.
export const editCodeLanguage = StateEffect.define();
const scopeOf = i => typeof i.assetScope === 'function' ? i.assetScope() : i.assetScope;
const hide = Decoration.replace({ inclusive: false });
const headerLine = Decoration.line({ class: 'cm-live-code-header' });
const bodyLine = Decoration.line({ class: 'cm-live-code-body' });
const footerLine = Decoration.line({ class: 'cm-live-code-footer' });
const emptyLine = Decoration.line({ class: 'cm-live-code-empty' });
const afterLine = Decoration.line({ class: 'cm-live-code-footer cm-live-code-after' });

class CodeLanguageHeader extends WidgetType {
  constructor(header, interaction, epoch) {
    super();
    this.header = header;
    this.interaction = interaction;
    this.epoch = epoch;
    this.scope = scopeOf(interaction);
  }
  eq(other) {
    const a = this.header, b = other?.header;
    return other instanceof CodeLanguageHeader && this.epoch === other.epoch &&
      Object.is(this.scope, other.scope) && this.interaction === other.interaction &&
      a.from === b.from && a.to === b.to && a.target === b.target &&
      a.source === b.source && a.label === b.label;
  }
  toDOM(view) {
    const button = view.dom.ownerDocument.createElement('button');
    button.type = 'button';
    button.className = 'cm-live-code-language';
    button.textContent = this.header.label;
    button.title = '编辑代码围栏原文';
    button.setAttribute('aria-label', '编辑代码围栏原文：' + this.header.label);
    button.setAttribute('contenteditable', 'false');
    button.addEventListener('mousedown', event => {
      if (event.button === 0) event.preventDefault();
    });
    button.addEventListener('click', event => {
      event.preventDefault(); event.stopPropagation();
      const { from, to, source, target } = this.header;
      if (view.composing || view.compositionStarted || this.interaction.isComposing?.() ||
          this.interaction.destroyed?.() || !Object.is(this.scope, scopeOf(this.interaction)) ||
          !finishTableCell(view, {focus:false}) || view.state.doc.sliceString(from,to) !== source) return;
      view.dispatch({ effects: editCodeLanguage.of(from),
        selection: EditorSelection.cursor(target, 1), scrollIntoView: true, userEvent:'select.codeLanguage' });
      view.focus();
    });
    return button;
  }
  ignoreEvent() { return true; }
}

// There is no native text position at an immediately closed empty fence
// or beyond a last-line closing delimiter. These two virtual positions are
// accessible buttons, not fake contenteditable caret locations. Enter/click
// materializes a real line as an explicit edit; then native IME works normally.
class VirtualCodeInsertion extends WidgetType {
  constructor(block,mode,interaction,epoch){
    super();this.block=block;this.mode=mode;this.interaction=interaction;this.epoch=epoch;this.scope=scopeOf(interaction);
  }
  eq(other){return other instanceof VirtualCodeInsertion&&this.mode===other.mode&&this.block.from===other.block.from&&
    this.block.source===other.block.source&&this.interaction===other.interaction&&this.epoch===other.epoch&&Object.is(this.scope,other.scope);}
  toDOM(view){
    const button=view.dom.ownerDocument.createElement('button');
    const isAfter=this.mode==='after', {from,to,source,codeFences:f}=this.block;
    const position=isAfter?f.close.to:f.bodyFrom;
    button.type='button';button.className='cm-live-code-add-body'+(isAfter?' cm-live-code-continue':'');
    button.textContent=isAfter?'继续正文':'添加代码';
    button.title=isAfter?'按 Enter 在代码块后开始新段落':'按 Enter 创建代码正文行';
    button.setAttribute('aria-label',button.title);
    button.dataset.codeCursor=String(position);
    button.setAttribute('contenteditable','false');
    const current=()=>!view.composing&&!view.compositionStarted&&!this.interaction.isComposing?.()&&
      !this.interaction.destroyed?.()&&Object.is(this.scope,scopeOf(this.interaction))&&
      view.state.doc.sliceString(from,to)===source;
    const activate=(text='')=>{
      if(!current()||!finishTableCell(view,{focus:false})||!current())return false;
      text=String(text).replace(/\r\n?/g,'\n');
      const insert=isAfter?'\n'+text:text+'\n';
      const head=position+(isAfter?1:0)+text.length;
      view.dispatch({changes:{from:position,insert},selection:EditorSelection.cursor(head),
        userEvent:'input.codeBodyCreate',scrollIntoView:true});
      view.focus();return true;
    };
    const move=(head,boundary=false)=>{
      if(!current())return;
      view.dispatch({selection:EditorSelection.cursor(head),scrollIntoView:true,
        userEvent:boundary?'select.codeBoundary':'select.keyboard'});
      view.focus();
    };
    button.addEventListener('mousedown',e=>{if(e.button===0)e.preventDefault()});
    button.addEventListener('focus',()=>clearVirtualDOMSelection(view,button));
    button.addEventListener('click',e=>{e.preventDefault();e.stopPropagation();activate()});
    button.addEventListener('paste',e=>{
      const text=e.clipboardData?.getData('text/plain');
      if(text&&activate(text)){e.preventDefault();e.stopPropagation();}
    });
    button.addEventListener('keydown',e=>{
      if(!current()||e.isComposing)return;
      const mod=e.ctrlKey||e.metaKey,doc=view.state.doc;
      if(mod&&!e.altKey&&!e.shiftKey&&e.key==='Enter'){
        e.preventDefault();e.stopPropagation();continueAfterFence(view,this.block);return;
      }
      if(mod&&!e.altKey&&e.key.toLowerCase()==='a'){
        e.preventDefault();e.stopPropagation();
        view.dispatch({selection:EditorSelection.range(0,doc.length),userEvent:'select.keyboard'});view.focus();return;
      }
      // Native menu shortcuts also work; preserve browser-host history keys
      // while the explicit placeholder button is focused.
      if(mod&&!e.altKey&&['z','y'].includes(e.key.toLowerCase())){
        e.preventDefault();e.stopPropagation();(e.key.toLowerCase()==='y'||e.shiftKey?redo:undo)(view);view.focus();return;
      }
      if(mod&&e.key==='End'){e.preventDefault();e.stopPropagation();move(doc.length,true);return;}
      if(!mod&&!e.altKey&&!e.shiftKey&&['ArrowUp','ArrowDown','ArrowLeft','ArrowRight'].includes(e.key)){
        e.preventDefault();e.stopPropagation();
        const up=e.key==='ArrowUp'||e.key==='ArrowLeft';
        if(isAfter){if(up)move(f.bodyTo);return;}
        const n=up?doc.lineAt(f.open.from).number-1:doc.lineAt(f.close.to).number+1;
        if(n>=1&&n<=doc.lines){const line=doc.line(n);move(up?line.to:line.from);}
        else if(!up&&f.close.to===doc.length)move(doc.length,true);
        return;
      }
      // A printable ordinary key is an explicit input action, just like
      // clicking Add. IME itself requires a real line (Enter/click first).
      if(!mod&&!e.altKey&&e.key.length===1&&e.key!==' '&&activate(e.key)){
        e.preventDefault();e.stopPropagation();
      }
    });
    return button;
  }
  ignoreEvent(){return true;}
}

// A noneditable control must not retain the old contenteditable DOM range.
// Chromium IME can otherwise reuse that range after a prior composition even
// though the button itself has focus. EditorState is untouched; view.focus()
// reinstates the source selection when the user explicitly creates a line.
function clearVirtualDOMSelection(view,button){
  const root=view.root,selection=root.getSelection?.()||view.dom.ownerDocument.getSelection();
  if(view.dom.ownerDocument.activeElement===button&&selection?.anchorNode&&
    view.contentDOM.contains(selection.anchorNode))selection.removeAllRanges();
}

export function focusVirtualCodeInsertion(view){
  if(view.composing||view.compositionStarted||!view.state.selection.main.empty)return false;
  const h=String(view.state.selection.main.head);
  const button=Array.from(view.contentDOM.querySelectorAll('button[data-code-cursor]'))
    .find(el=>el.dataset.codeCursor===h);
  if(!button||!button.isConnected)return false;
  button.focus({preventScroll:true});clearVirtualDOMSelection(view,button);return true;
}
const queueVirtualFocus=view=>queueMicrotask(()=>{
  if(view.dom.isConnected&&view.hasFocus)focusVirtualCodeInsertion(view);
});
export const codeVirtualFocus=[
  EditorView.domEventHandlers({focus(_event,view){queueVirtualFocus(view);return false;}}),
  EditorView.updateListener.of(u=>{
    if(u.selectionSet||u.docChanged||u.focusChanged||u.viewportChanged)queueVirtualFocus(u.view);
  }),
];

export function renderCodeBody(ranges, block, state, interaction, epoch, languageEdit) {
  const { open, close, bodyFrom, bodyTo, empty } = block.codeFences;
  const after=close.to===state.doc.length&&state.selection.main.empty&&state.selection.main.head===close.to;
  ranges.push(headerLine.range(open.from), (after?afterLine:empty?emptyLine:footerLine).range(close.from));
  // Preserve every physical newline, even for an empty body line. CM itself
  // measures and draws the body/glyphs, wrapping and indentation. No HTML -> 
  // source caret translation, no DOM replacement on body focus.
  // The canonical block already contains every LF. Avoid two document
  // tree lookups per row, including lines in code far outside the viewport.
  for (let pos = bodyFrom; !empty && pos <= bodyTo;) {
    ranges.push(bodyLine.range(pos));
    const end = block.source.indexOf('\n', pos - block.from);
    if (end < 0) break;
    pos = block.from + end + 1;
  }
  addCodeWidgets(ranges, block, interaction, epoch, languageEdit, after);
  if(!empty && !after)ranges.push(hide.range(close.from,close.to));
}

// These widgets store absolute click/keyboard targets. A shifted block can
// map its line decorations, but must replace its controls at the new offsets.
export function addCodeWidgets(ranges, block, interaction, epoch, languageEdit, after=false) {
  const { open, close, empty } = block.codeFences;
  if (languageEdit !== open.from) {
    ranges.push(Decoration.replace({ widget:new CodeLanguageHeader(open,interaction,epoch), inclusive:false })
      .range(open.from,open.to));
  }
  if(empty||after)ranges.push(Decoration.replace({widget:new VirtualCodeInsertion(block,after?'after':'empty',interaction,epoch),inclusive:false}).range(close.from,close.to));
}

// Explicit header editing is a selection-scoped interaction, not another
// source buffer. Keep the session on that physical line even if the user
// temporarily makes its delimiter invalid. If the actual grammar no longer
// recognizes a code block, its normal raw-source fallback applies. Restoring
// a valid delimiter while still on this line must not hide the caret.
export function nextCodeLanguageEdit(previous, tr) {
  let target = previous == null ? null : tr.changes.mapPos(previous,-1);
  let explicit=false;
  for (const eff of tr.effects) if (eff.is(editCodeLanguage)) {target=eff.value;explicit=true;}
  if (target == null || target<0 || target>tr.newDoc.length) return null;
  if(!explicit&&previous!=null&&tr.docChanged){
    const oldLine=tr.startState.doc.lineAt(previous);
    let crossesLine=false;
    tr.changes.iterChanges((from,to,_a,_b,inserted)=>{
      if(from<oldLine.from&&to>=oldLine.from||from<=oldLine.to&&to>oldLine.to||
        from>=oldLine.from&&from<=oldLine.to&&inserted.toString().includes('\n'))crossesLine=true;
    });
    if(crossesLine)return null;
  }
  const line=tr.newDoc.lineAt(target);
  if(line.from!==target)return null;
  return tr.newSelection.ranges.every(sel=>sel.from>=line.from&&sel.to<=line.to)?target:null;
}
const bodyFences = field => state => state.field(field,false)?.blocks
  .filter(b => !!b.codeFences).map(b => b.codeFences) || [];

export function mapCodeFences(f, change, languageEdit=null) {
  const open={...f.open,from:change.mapPos(f.open.from,languageEdit===f.open.from?-1:1),to:change.mapPos(f.open.to,1),
    target:change.mapPos(f.open.target,1),markEnd:change.mapPos(f.open.markEnd,-1)};
  const close={...f.close,from:change.mapPos(f.close.from,1),to:change.mapPos(f.close.to,-1)};
  // Derive body endpoints from its real structural separators, never from
  // the post-insert caret. The delimiter-adjacent newline isn't body text.
  const bodyFrom=open.to+1,bodyTo=Math.max(bodyFrom,close.from-1);
  return{open,close,bodyFrom,bodyTo,empty:bodyFrom===close.from};
}
// User edits in the native body never remove the structural newlines or
// delimiters. Deliberate complete-block/document selection is still ordinary
// Markdown editing. A partial crossing that would orphan a fence is not a
// legal body edit; Source mode remains available for raw structural changes.
function protectedChange(tr,f,languageEdit) {
  let blocked=false;
  tr.changes.iterChanges((from,to,_a,_b,inserted)=>{
    if(blocked || to < f.open.from || from > f.close.to)return;
    const insert=inserted.toString(), insertion=from===to;
    if (from <= f.open.from && to >= f.close.to && !insertion) return;
    if (languageEdit===f.open.from && from>=f.open.from && to<=f.open.to && !insert.includes('\n')) return;
    if (from >= f.bodyFrom && to <= f.bodyTo) return;
    if (insertion && from===f.open.from && insert.endsWith('\n')) return;
    if (insertion && from===f.close.to && insert.startsWith('\n')) return;
    if (insertion ? from>=f.open.from && from<=f.close.to :
        from<f.bodyFrom && to>f.open.from || from<f.close.to && to>f.bodyTo) blocked=true;
  });
  return blocked;
}
function collapsedInput(tr) {
  const selection=tr.startState.selection.main;
  if (!selection.empty || tr.startState.selection.ranges.length!==1 || !tr.isUserEvent('input')) return null;
  let change=null, count=0;
  tr.changes.iterChanges((from,to,_a,_b,inserted)=>{count++;change={from,to,text:inserted.toString()}});
  return count===1 && change.from===change.to && change.from===selection.head && change.text ? change : null;
}
function normalizeSelection(sel,fences,languageEdit,allowEOF,docLength) {
  let changed=false;
  const snapped=(pos,empty,explicitEnd)=>{
    for(const f of fences){
      if(pos>=f.open.from&&pos<f.bodyFrom){
        if(languageEdit===f.open.from&&pos<=f.open.to)return pos;
        if(!empty&&pos===f.open.from)return pos;
        changed=true;return f.bodyFrom;
      }
      if(pos>f.bodyTo&&pos<=f.close.to){
        if(pos===f.close.to&&(!empty || (explicitEnd&&pos===docLength)))return pos;
        changed=true;return f.bodyTo;
      }
    }
    return pos;
  };
  const ranges=sel.ranges.map(r=>{
    if(r.empty)return EditorSelection.cursor(snapped(r.head,true,allowEOF),r.assoc);
    return EditorSelection.range(snapped(r.anchor,false,false),snapped(r.head,false,false));
  });
  return changed?EditorSelection.create(ranges,sel.mainIndex):null;
}

// Undo/Redo can restore a previously invalid fence after its explicit edit
// session has ended. That fence did not exist in the *old* tree, so ordinary
// mapped selection protection cannot know it. Collapse a history selection
// wholly inside its newly hidden delimiter to the actual native body. This
// is only a caret correction, never a source/history rewrite.
function restoredFenceCaret(state,field){
  const next=state.field(field,false);
  if(!next)return null;
  let changed=false;
  const ranges=state.selection.ranges.map(r=>{
    for(const b of next.blocks){
      const f=b.codeFences;if(!f)continue;
      if(next.languageEdit!==f.open.from&&r.from>=f.open.from&&r.to<=f.open.to){
        changed=true;return EditorSelection.cursor(f.bodyFrom);
      }
      if(r.from>=f.close.from&&r.to<=f.close.to&&!(r.empty&&r.head===f.close.to&&f.close.to===state.doc.length)){
        changed=true;return EditorSelection.cursor(f.bodyTo);
      }
    }
    return r;
  });
  return changed?EditorSelection.create(ranges,state.selection.mainIndex):null;
}

export function codeBodyProtection(field,interaction) {
  const getFences=bodyFences(field);
  return EditorState.transactionFilter.of(tr=>{
    if(tr.reconfigured)return tr;
    const history=tr.isUserEvent('undo')||tr.isUserEvent('redo');
    const before=tr.startState.field(field,false);
    if(!before)return tr;
    const fences=getFences(tr.startState);
    if(!fences.length)return tr;
    // While composing, body changes use native CM's own mapping. Never
    // reconstruct a composing selection/candidate; protect structure only.
    const composing=interaction.isComposing?.() || tr.isUserEvent('input.type.compose');
    let languageEdit=before.languageEdit;
    for(const effect of tr.effects)if(effect.is(editCodeLanguage))languageEdit=effect.value;
    if(tr.docChanged && tr.annotation(Transaction.userEvent)&&!history){
      // With no selection CM cuts a whole line, including the following
      // newline. At the bottom of a fence that newline belongs to the
      // closer. Remove the preceding body separator instead, keeping a
      // real, editable blank line when this was the only line of code.
      const {selection,doc}=tr.startState;
      if(!composing && tr.isUserEvent('delete.cut') && selection.ranges.length===1 && selection.main.empty){
        const line=doc.lineAt(selection.main.head);
        const fence=fences.find(f=>!f.empty && f.bodyTo===line.to);
        if(fence){
          let count=0,wholeLine=false;
          tr.changes.iterChanges((from,to,_a,_b,inserted)=>{
            count++;
            wholeLine=from===line.from && to===line.to+1 && !inserted.length;
          });
          if(count===1 && wholeLine){
            const from=Math.max(fence.bodyFrom,line.from-1);
            return {changes:{from,to:line.to},selection:EditorSelection.cursor(from),
              userEvent:'delete.cut',scrollIntoView:true};
          }
        }
      }
      const input=collapsedInput(tr);
      if(input&&composing&&fences.some(f=>f.empty&&input.from===f.bodyFrom||input.from===f.close.to&&f.close.to===tr.startState.doc.length))return [];
      if(input&&!composing){
        for(const f of fences){
          // An empty (no physical line) code body becomes a real line on
          // explicit typing. Preserve the separator before the closer.
          if(f.empty&&input.from===f.bodyFrom&&!tr.isUserEvent('input.codeBodyCreate')){
            const text=input.text==='\n'?input.text:input.text+'\n';
            return {changes:{from:input.from,insert:text},selection:EditorSelection.cursor(input.from+input.text.length-(input.text==='\n'?1:0)),
              userEvent:tr.annotation(Transaction.userEvent),scrollIntoView:true};
          }
          // Initial caret on a hidden opener (e.g. opening a document whose
          // first block is code) types into its body, not into the fence.
          if(languageEdit!==f.open.from&&input.from>=f.open.from&&input.from<f.bodyFrom&&
              !(input.from===f.open.from&&input.text.endsWith('\n'))){
            return {changes:{from:f.bodyFrom,insert:f.empty&&!input.text.endsWith('\n')?input.text+'\n':input.text},
              selection:EditorSelection.cursor(f.bodyFrom+input.text.length),
              userEvent:tr.annotation(Transaction.userEvent),scrollIntoView:true};
          }
          // At an explicit global end of a fence-only document, typing
          // starts a new paragraph rather than appending to the delimiter.
          if(input.from===f.close.to&&input.from===tr.startState.doc.length&&!input.text.startsWith('\n')){
            const text='\n'+input.text;
            return {changes:{from:input.from,insert:text},selection:EditorSelection.cursor(input.from+text.length),
              userEvent:tr.annotation(Transaction.userEvent),scrollIntoView:true};
          }
        }
      }
      if(fences.some(f=>protectedChange(tr,f,languageEdit)))return [];
    }
    if(!tr.selection||composing)return tr;
    // Map only selections through accepted local edits. A wholesale
    // programmatic document reset is managed by the editor facade, not here.
    if(tr.docChanged&&!tr.annotation(Transaction.userEvent))return tr;
    const mapped=tr.docChanged ? fences.map(f=>mapCodeFences(f,tr.changes,languageEdit)).filter(f=>f.open.from<f.bodyFrom&&f.bodyFrom<=f.bodyTo&&f.bodyTo<f.close.to) : fences;
    // Find and Replace Next explicitly select source text. A match wholly
    // inside one opener must reveal it before normalization would collapse
    // both ends of that selection onto the first body character.
    const event=tr.annotation(Transaction.userEvent), match=tr.newSelection.main;
    if((event==='select.search'||event==='input.replace') && tr.newSelection.ranges.length===1 && !match.empty){
      const found=mapped.find(f=>match.from>=f.open.from && match.to<=f.open.to);
      if(found)return [tr,{effects:editCodeLanguage.of(found.open.from),sequential:true}];
    }
    const allowEOF=tr.isUserEvent('select.codeBoundary');
    const normalized=normalizeSelection(tr.newSelection,mapped,
      languageEdit==null?null:tr.changes.mapPos(languageEdit,-1),allowEOF,tr.newDoc.length);
    return normalized?[tr,{selection:normalized,sequential:true}]:tr;
  });
}

export function continueAfterFence(view, block) {
  const {state}=view;
  if(view.composing || view.compositionStarted || !finishTableCell(view,{focus:false}) || state!==view.state ||
      state.doc.sliceString(block.from,block.to)!==block.source)return false;
  const target=block.to+1;
  // A caret at the next opening delimiter would be projected into its
  // code body. Create a real text line before any adjacent non-paragraph.
  let insertLine=target>state.doc.length;
  if(!insertLine && state.doc.lineAt(target).length){
    let node=syntaxTree(state).resolve(target,1);
    while(node.parent && node.parent.name!=='Document')node=node.parent;
    insertLine=node.name!=='Paragraph';
  }
  view.dispatch({
    changes:insertLine?{from:block.to,insert:'\n'}:undefined,
    selection:EditorSelection.cursor(target), scrollIntoView:true,
    userEvent:insertLine?'input.leaveFence':'select.keyboard',
  });
  view.focus();
  return true;
}

// A UTF-16 column copied from another line can land inside an emoji or
// combining sequence. Keep exact caret stops and round an interior position
// to the end of its grapheme before Enter/Delete can split the source.
export function lineCaretAt(line, pos) {
  if(pos<=line.from)return line.from;
  if(pos>=line.to)return line.to;
  const start=findClusterBreak(line.text,pos-line.from,false);
  return line.from+findClusterBreak(line.text,start);
}

export function codeBodyNavigation(field) {
  const getFences=bodyFences(field);
  const dispatch=(view,head,extend=false,effects)=> {
    const anchor=extend?view.state.selection.main.anchor:head;
    view.dispatch({selection:EditorSelection.range(anchor,head),effects,scrollIntoView:true,userEvent:'select.keyboard'});
    return true;
  };
  const cursorIn=(view,f,dir,vertical,here)=>{
    const doc=view.state.doc;
    const line=doc.lineAt(dir>0?f.bodyFrom:f.bodyTo);
    if(!vertical)return dir>0?f.bodyFrom:f.bodyTo;
    const q=view.coordsAtPos(dir>0?line.from:line.to);
    const pos=here&&q?view.posAtCoords({x:here.left,y:(q.top+q.bottom)/2},false):null;
    const head=view.state.selection.main.head;
    return lineCaretAt(line,pos ?? (line.from+head-doc.lineAt(head).from));
  };
  const arrow=(dir,vertical,extend)=>view=>{
    if(view.composing||view.compositionStarted)return false;
    const state=view.state, selection=state.selection.main;
    if(!extend&&!selection.empty)return false;
    const fences=getFences(state), head=selection.head, line=state.doc.lineAt(head);
    for(const f of fences){
      if(state.field(field).languageEdit===f.open.from && head>=f.open.from&&head<=f.open.to){
        if(vertical)return dispatch(view,f.bodyFrom,extend,editCodeLanguage.of(null));
        if(dir<0&&head===f.open.from||dir>0&&head===f.open.to)return true;
        return false;
      }
      if (head===f.close.to&&head===state.doc.length && dir<0) return dispatch(view,f.bodyTo,extend);
      // Only the body boundary or a directly adjacent fence can intercept
      // this arrow. Measure wrapped-line geometry only for that one fence.
      const inBody=head>=f.bodyFrom&&head<=f.bodyTo;
      if(inBody ? !f.empty && (dir>0?line.to!==f.bodyTo:line.from!==f.bodyFrom)
                : (dir>0?line.to+1!==f.open.from:line.from-1!==f.close.to))continue;
      const here=vertical?view.coordsAtPos(head):null;
      const rowEdge=vertical?view.coordsAtPos(dir>0?line.to:line.from):null;
      if(vertical ? here&&rowEdge&&Math.abs(here.top-rowEdge.top)>3 : head!==(dir>0?line.to:line.from))return false;
      if(inBody){
        // Selecting from inside code must never copy a hidden delimiter or
        // produce a partial fence selection that cannot be replaced.
        if(extend && selection.anchor>=f.bodyFrom && selection.anchor<=f.bodyTo){
          const edge=dir>0?f.bodyTo:f.bodyFrom;
          return head===edge || dispatch(view,edge,true);
        }
        const n=dir>0?state.doc.lineAt(f.close.to).number+1:state.doc.lineAt(f.open.from).number-1;
        if(n>state.doc.lines&&dir>0&&!extend){
          // At EOF expose a genuine *outside* insertion position. Merely
          // navigating there is not a source edit; typing starts a paragraph.
          view.dispatch({selection:EditorSelection.cursor(f.close.to),scrollIntoView:true,userEvent:'select.codeBoundary'});
          return true;
        }
        if(n<1||n>state.doc.lines)return true; // no hidden-fence caret
        const outside=state.doc.line(n);
        let target=dir>0?outside.from:outside.to;
        if(vertical){
          const edge=view.coordsAtPos(target);
          const pos=here&&edge?view.posAtCoords({x:here.left,y:(edge.top+edge.bottom)/2},false):null;
          if(pos!=null)target=lineCaretAt(outside,pos);
        }
        return dispatch(view,target,extend);
      }
      return dispatch(view,cursorIn(view,f,dir,vertical,here),extend);
    }
    return false;
  };
  const headerDone=(dismissInvalid=false)=>view=>{
    const value=view.state.field(field),f=getFences(view.state).find(x=>x.open.from===value.languageEdit);
    if(value.languageEdit==null||view.composing||view.compositionStarted)return false;
    if(f)return dispatch(view,f.bodyFrom,false,editCodeLanguage.of(null));
    if(!dismissInvalid)return false;
    // Escape ends an invalid raw-header session without inventing or undoing
    // text. Enter in raw fallback remains a normal source edit.
    view.dispatch({effects:editCodeLanguage.of(null),userEvent:'select.codeLanguage'});return true;
  };
  const headerBoundary=(forward,extend)=>view=>{
    const f=getFences(view.state).find(f=>f.open.from===view.state.field(field).languageEdit);
    if(!f||view.composing||view.compositionStarted)return false;
    return dispatch(view,forward?f.open.to:f.open.from,extend);
  };
  const edgeDelete=forward=>view=>{
    if(view.composing||view.compositionStarted||!view.state.selection.main.empty)return false;
    const h=view.state.selection.main.head,value=view.state.field(field);
    return getFences(view.state).some(f=>forward?h===f.bodyTo||value.languageEdit===f.open.from&&h===f.open.to:
      h===f.bodyFrom||h===f.close.to||value.languageEdit===f.open.from&&h===f.open.from);
  };
  const docBoundary=forward=>view=>{
    const state=view.state;
    const f=getFences(state).find(f=>forward?f.close.to===state.doc.length:f.open.from===0);
    if(!f||view.composing||view.compositionStarted)return false;
    view.dispatch({selection:EditorSelection.cursor(forward?state.doc.length:f.bodyFrom),
      effects:editCodeLanguage.of(null),scrollIntoView:true,userEvent:'select.codeBoundary'});
    return true;
  };
  return Prec.highest(keymap.of([
    {key:'ArrowDown',run:arrow(1,true,false),shift:arrow(1,true,true)},
    {key:'ArrowUp',run:arrow(-1,true,false),shift:arrow(-1,true,true)},
    {key:'ArrowRight',run:arrow(1,false,false),shift:arrow(1,false,true)},
    {key:'ArrowLeft',run:arrow(-1,false,false),shift:arrow(-1,false,true)},
    {key:'Backspace',run:edgeDelete(false)}, {key:'Delete',run:edgeDelete(true)},
    {key:'Home',run:headerBoundary(false,false),shift:headerBoundary(false,true)},
    {key:'End',run:headerBoundary(true,false),shift:headerBoundary(true,true)},
    {key:'Enter',run:headerDone()}, {key:'Escape',run:headerDone(true)}, {key:'Tab',run:headerDone(),shift:headerDone()},
    {key:'Mod-End',run:docBoundary(true)}, {key:'Mod-Home',run:docBoundary(false)},
  ]));
}

// Leaving the editor itself also ends a scoped header interaction. Schedule
// after the current focus/selection update, never re-enter IME or steal focus
// from a toolbar/another widget. Body navigation is otherwise unchanged.
export function codeHeaderFocus(field,interaction){
  return EditorView.updateListener.of(update=>{
    const view=update.view,state=update.state,value=state.field(field,false),target=value?.languageEdit;
    // Native CM history explicitly bypasses transaction filters. Examine
    // the committed state, then fix only a wholly hidden history selection.
    if(update.transactions.some(tr=>tr.docChanged&&(tr.isUserEvent('undo')||tr.isUserEvent('redo')))){
      const restored=restoredFenceCaret(state,field);
      if(restored){
        const original=state.selection;
        const mapped=normalizeSelection(original,bodyFences(field)(state),target,false,state.doc.length);
        queueMicrotask(()=>{
          if(!view.dom.isConnected||view.state.doc!==state.doc||!view.state.field(field,false)||
            view.composing||view.compositionStarted||interaction.isComposing?.()||interaction.destroyed?.())return;
          const current=view.state.selection;
          // The facade may already have snapped the same historical range.
          // Never replace a new, independent selection made by the user.
          if(current.eq(restored)||!current.eq(original)&&!(mapped&&current.eq(mapped)))return;
          view.dispatch({selection:restored,userEvent:'select.codeHistory',scrollIntoView:true});
        });
      }
    }
    if(target==null||view.hasFocus||(!update.focusChanged&&!update.docChanged&&!update.selectionSet&&!update.transactions.length))return;
    queueMicrotask(()=>{
      const value=view.state.field(field,false);
      // The search panel retains keyboard focus while stepping through hits.
      if(!view.dom.isConnected||view.hasFocus||view.dom.querySelector('.cm-search :focus')||value?.languageEdit!==target||
        view.composing||view.compositionStarted||interaction.isComposing?.()||interaction.destroyed?.())return;
      const f=bodyFences(field)(view.state).find(fence=>fence.open.from===target);
      view.dispatch({effects:editCodeLanguage.of(null),...(f?{selection:EditorSelection.cursor(f.bodyFrom)}:{}),
        userEvent:'select.codeLanguage'});
    });
  });
}
