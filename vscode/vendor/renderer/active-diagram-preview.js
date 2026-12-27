import {WidgetType} from '@codemirror/view';
import {renderReadonlyBlock,disposeRenderedContent} from './preview.js';
import {continueAfterFence} from './live-code-body.js';
import './active-diagram-preview.css';

// A zero-length widget placed after a closed Mermaid fence by live-blocks.
// It never owns source text or participates in full-document export.
const DEBOUNCE_MS=160;
// Very wide diagrams must remain legible. Preserve normal width-fit behavior
// down to 80% of the renderer's validated natural size, then scroll only the
// diagram slot instead of scaling text to a few pixels.
const MIN_DIAGRAM_SCALE=0.8;
const records=new WeakMap();
const scopeOf=interaction=>typeof interaction.assetScope==='function'?
  interaction.assetScope():interaction.assetScope;

function sourceIsCurrent(record){
  if(!record.alive||record.interaction.destroyed?.()||
     !Object.is(scopeOf(record.interaction),record.scope))return false;
  const doc=record.view.state.doc,{from,to,source}=record.block;
  return from>=0&&to<=doc.length&&doc.sliceString(from,to)===source;
}
function composing(record){
  return record.composing||record.view.composing||record.view.compositionStarted||
    record.interaction.isComposing?.();
}
function requestMeasure(record){
  if(record.alive&&!record.interaction.destroyed?.())record.view.requestMeasure();
}
function showState(record,state,detail=''){
  const hasGood=record.goodSource!==null;
  const root=record.root;
  root.dataset.renderState=state;
  root.dataset.hasPreview=String(hasGood);
  const stale=hasGood&&state!=='ready';
  root.dataset.stale=String(stale);
  const messages={
    ready:'Mermaid 实时预览',
    pending:hasGood?'正在更新 · 暂示上次成功图':'正在生成 Mermaid 预览…',
    composing:hasGood?'输入中 · 暂示上次成功图':'输入中 · 完成后生成预览',
    error:hasGood?'当前语法有误 · 下方为上次成功图':'当前 Mermaid 无法预览，继续编辑上方源码',
  };
  record.statusBase=messages[state]||messages.pending;
  record.statusDetail=detail?String(detail).slice(0,300):'';
  renderStatus(record);
  root.setAttribute('aria-busy',String(state==='pending'||state==='composing'));
}
function renderStatus(record){
  const message=record.statusBase+(record.horizontalScroll?' · 左右滚动':'');
  if (message!==record.status.textContent) record.status.textContent=message;
  record.status.title=record.statusDetail||record.status.textContent;
}
function updateScrollability(record){
  if(!record.alive)return;
  const scrollable=record.goodSource!==null&&record.graph.clientWidth>0&&
    record.graph.scrollWidth>record.graph.clientWidth+2;
  if(record.horizontalScroll===scrollable)return;
  record.horizontalScroll=scrollable;
  record.root.dataset.horizontalScroll=String(scrollable);
  if(scrollable){
    record.graph.tabIndex=0;
    record.graph.setAttribute('aria-label','较宽流程图，可左右滚动查看');
  }else{
    record.graph.removeAttribute('tabindex');
    record.graph.removeAttribute('aria-label');
  }
  renderStatus(record);
}
export function keepReadable(figure,svg){
  const width=Number(figure.dataset.naturalWidth);
  if(Number.isFinite(width)&&width>0&&width<=100000){
    // CSS min-width overrides max-width only when necessary; the original
    // viewBox and intrinsic aspect ratio are preserved, never exported.
    svg.style.setProperty('--mds-active-min-width',Math.ceil(width*MIN_DIAGRAM_SCALE)+'px');
  }
}
function cancelWork(record){
  record.version++;
  if(record.timer!==null){clearTimeout(record.timer);record.timer=null;}
  if(record.stage){
    disposeRenderedContent(record.stage);
    record.stage=null;
  }
}
function schedule(record,delay){
  cancelWork(record);
  if(!record.alive)return;
  // Undo to the exact last successful source: no need to render again.
  if(sourceIsCurrent(record)&&!composing(record)&&record.goodSource===record.block.source){
    showState(record,'ready');
    requestMeasure(record);
    return;
  }
  showState(record,composing(record)?'composing':'pending');
  const version=record.version;
  record.timer=setTimeout(()=>{
    record.timer=null;
    void renderVersion(record,version);
  },delay);
}
async function renderVersion(record,version,retry=0){
  if(record.version!==version||!sourceIsCurrent(record))return;
  // During native IME, keep the exact previous preview and let the next
  // compositionend/committed CodeMirror transaction request the new graph.
  if(composing(record)){
    showState(record,'composing');
    // compositionend may precede CodeMirror's final DOM-observer commit.
    // A cancelled/no-op composition can leave the same WidgetType (eq=true),
    // so give it a bounded settling retry instead of staying stale forever.
    if(!record.composing&&retry<40){
      record.timer=setTimeout(()=>{
        record.timer=null;
        void renderVersion(record,version,retry+1);
      },50);
    }
    return;
  }
  if(record.goodSource===record.block.source){showState(record,'ready');return;}
  const source=record.block.source;
  const stage=record.root.ownerDocument.createElement('div');
  record.stage=stage;
  const current=()=>record.version===version&&record.stage===stage&&
    sourceIsCurrent(record)&&!composing(record)&&record.block.source===source;
  try{
    // The shared renderer performs preflight, strict Mermaid rendering,
    // sanitization, unique SVG identifiers and bounded cache use. No local
    // asset/media resolvers are passed: an active Mermaid block cannot read
    // any files, even if the source stops being a Mermaid fence.
    const result=await renderReadonlyBlock(source,stage,{
      kind:'mermaid',assetScope:record.scope,isCurrent:current,
    });
    if(!current()||result?.stale)return;
    const graphs=stage.querySelectorAll(':scope > figure.diagram');
    const figure=graphs.length===1?graphs[0]:null;
    const svg=figure?.querySelector(':scope > svg');
    if(result?.errors?.length||!svg){
      showState(record,'error',result?.errors?.[0]?.message||'当前 Mermaid 语法无法解析');
      requestMeasure(record);
      return;
    }
    // Atomic visual swap: pending and malformed revisions never clear a
    // good graph or copy their error/source-card into the live preview.
    keepReadable(figure,svg);
    record.graph.replaceChildren(figure);
    record.goodSource=source;
    showState(record,'ready');
    updateScrollability(record);
    requestMeasure(record);
  }catch(error){
    if(current()){
      showState(record,'error',error?.message||'流程图无法预览');
      requestMeasure(record);
    }
  }finally{
    // Figure may have moved to the display slot; disposing the staging host
    // removes only its renderer state. Mermaid SVG itself has no media URLs.
    disposeRenderedContent(stage);
    if(record.stage===stage)record.stage=null;
  }
}

// updateDOM retains the last-good diagram for edits inside this same source
// unit. A different document/scope, invalidation epoch or unrelated active
// fence creates a fresh widget and cannot inherit another chart's preview.
export class ActiveDiagramPreview extends WidgetType {
  constructor(block,interaction,epoch){
    super();
    this.block=block;
    this.interaction=interaction;
    this.epoch=epoch;
    this.scope=scopeOf(interaction);
  }
  sameScope(other){
    return other instanceof ActiveDiagramPreview&&other.interaction===this.interaction&&
      other.epoch===this.epoch&&Object.is(other.scope,this.scope)&&
      this.block.kind==='mermaid'&&other.block.kind==='mermaid';
  }
  eq(other){
    return this.sameScope(other)&&this.block.from===other.block.from&&
      this.block.to===other.block.to&&this.block.source===other.block.source;
  }
  get estimatedHeight(){return 180;}
  toDOM(view){
    const doc=view.dom.ownerDocument;
    const root=doc.createElement('div');
    root.className='cm-live-active-diagram';
    root.dataset.kind='mermaid';
    root.setAttribute('contenteditable','false');
    root.setAttribute('role','group');
    root.setAttribute('aria-label','Mermaid 实时预览，源码在上方');
    const status=doc.createElement('div');
    status.className='cm-live-active-diagram-status';
    status.setAttribute('role','status');
    status.setAttribute('aria-live','polite');
    const graph=doc.createElement('div');
    graph.className='cm-live-active-diagram-graph reading-content mds-readonly-block';
    const resume=doc.createElement('button');
    resume.type='button';
    resume.className='cm-live-diagram-exit';
    resume.textContent='继续正文';
    resume.title='移到流程图后的正文，必要时新增一行 (Ctrl+Enter)';
    resume.addEventListener('click',()=>{
      if(!sourceIsCurrent(record)||composing(record))return;
      continueAfterFence(view,record.block);
    });
    root.append(resume,status,graph);
    const record={root,status,graph,view,block:this.block,interaction:this.interaction,
      scope:this.scope,epoch:this.epoch,alive:true,composing:false,version:0,
      timer:null,stage:null,goodSource:null,horizontalScroll:false,statusBase:'',statusDetail:''};
    root.dataset.horizontalScroll='false';
    records.set(root,record);
    // Preserve the source caret when the user clicks the preview. It remains
    // scrollable; no synthetic input or editor transaction is ever dispatched.
    root.addEventListener('mousedown',event=>{
      if(event.button===0){
        // Native scrollbar drags target the scrollable slot, not its SVG.
        // Let that default action (and keyboard focus) work; a normal SVG
        // click still must not move the CodeMirror source caret.
        if(!record.horizontalScroll||event.target!==graph)event.preventDefault();
        event.stopPropagation();
      }
    });
    root.addEventListener('click',event=>event.stopPropagation());
    record.startComposition=()=>{
      if(!record.alive)return;
      record.composing=true;
      cancelWork(record);
      showState(record,'composing');
    };
    record.endComposition=()=>{
      if(!record.alive)return;
      record.composing=false;
      schedule(record,DEBOUNCE_MS);
    };
    view.dom.addEventListener('compositionstart',record.startComposition,true);
    view.dom.addEventListener('compositionend',record.endComposition,true);
    if(typeof ResizeObserver==='function'){
      record.resizeObserver=new ResizeObserver(()=>updateScrollability(record));
      record.resizeObserver.observe(graph);
    }
    schedule(record,0);
    return root;
  }
  updateDOM(dom,view,previous){
    if(!this.sameScope(previous))return false;
    const sameUnit=this.block.from===previous.block.from||
      this.block.source===previous.block.source;
    if(!sameUnit)return false;
    const record=records.get(dom);
    if(!record?.alive||record.view!==view||!Object.is(record.scope,scopeOf(this.interaction)))return false;
    const changed=record.block.source!==this.block.source;
    record.block=this.block;
    // A range shift without a source edit must still invalidate pending
    // canonical-slice checks, but ready content can be retained as-is.
    if(changed||record.goodSource!==this.block.source||record.stage){
      schedule(record,changed?DEBOUNCE_MS:0);
    }
    return true;
  }
  destroy(dom){
    const record=records.get(dom);
    if(!record)return;
    record.alive=false;
    cancelWork(record);
    record.resizeObserver?.disconnect();
    record.view.dom.removeEventListener('compositionstart',record.startComposition,true);
    record.view.dom.removeEventListener('compositionend',record.endComposition,true);
    disposeRenderedContent(record.graph);
    records.delete(dom);
  }
  ignoreEvent(){return true;}
}
