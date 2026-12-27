import { createEditor } from '../vendor/renderer/editor.js';
import { readingPosition } from './reading-position.js';
import { decorateFooter, decorateDiagramAction } from './control-icons.js';
import { installTableOverflow } from './table-overflow.js';
import { renderMarkdown, suspendReading, disposeRenderedContent } from '../vendor/renderer/preview.js';
import { installDiagramTools } from '../vendor/renderer/diagram-tools.js';
import { buildExportHtml, suggestedExportName } from '../../shared/renderer/export.js';
import model from './sync-model.cjs';
import './webview.css';

const vscode=acquireVsCodeApi();
const $=id=>document.getElementById(id);
const editorRoot=$('mds-editor'),reading=$('mds-reading'),preview=$('mds-preview'),statusNode=$('mds-status');
decorateFooter($('mds-footer'));
installTableOverflow($('mds-main'));
const clientId=Array.from(crypto.getRandomValues(new Uint8Array(24)),n=>n.toString(16).padStart(2,'0')).join('');
let epoch=0, ready=false, conflict=false, localText='', baseVersion=0, seq=0, acked=0, dirty=false;
let name='Markdown.md', mode='live', assetEpoch=0, renderEpoch=0, renderStatusEpoch=0, requestId=0;
let renderTask=Promise.resolve(), action=null, disposed=false, busyExport=false;
const rpc=new Map(), queuedActions=[], pendingSaves=[];
let cancelledCommands=false;
let syncHint;
let cellDirty=false,cellPosition='',sourcePosition='';
let documentStatus=statusNode.textContent, statusFailed=false;
function paintStatus(){
  // A host acknowledgement covers only committed Markdown. Typing again in
  // the same cell can already have started a new, unsaved draft.
  const staged=cellDirty&&ready&&!conflict&&!statusFailed;
  const unsaved=ready&&!conflict&&(seq!==acked||dirty||cellDirty);
  // Render/export success describes a different operation than saving the .md.
  const text=staged?'单元格未保存':unsaved&&documentStatus==='已渲染'?'已修改，尚未保存':
    unsaved&&documentStatus==='HTML 已保存'?'Markdown 未保存，HTML 已保存':documentStatus;
  const title=staged?'单元格未保存。Enter 确认，Ctrl+S 保存，Esc 取消。':text;
  if(statusNode.textContent!==text)statusNode.textContent=text;
  if(statusNode.title!==title)statusNode.title=title;
  statusNode.dataset.error=String(statusFailed);
  statusNode.dataset.unsaved=String(unsaved);
}
function cellState(row,col,modified=false){
  const label=row?'表格 '+row+' 行 '+col+' 列':'';
  if(cellPosition===label&&cellDirty===modified)return;
  cellPosition=label;cellDirty=modified;
  $('mds-position').textContent=cellPosition||sourcePosition;
  editorRoot.dataset.cellDirty=String(cellDirty);
  paintStatus();
}
function status(text,failed=false){
  clearTimeout(syncHint);syncHint=undefined;
  documentStatus=text;statusFailed=failed;
  paintStatus();
  return ++renderStatusEpoch;
}
function renderStatus(owner,text,failed=false){if(owner===renderStatusEpoch)status(text,failed);}
function send(type,payload={}){if(!disposed)vscode.postMessage({type,clientId,epoch,...payload});}
function updateMeta(){
  editorRoot.dataset.documentVersion=String(baseVersion);
  editorRoot.dataset.syncState=!ready?'loading':conflict?'conflict':seq!==acked?'pending':'synced';
  editorRoot.dataset.dirty=String(dirty);
  if(editorRoot.dataset.mode!==mode){
    editorRoot.dataset.mode=mode;
    for(const key of ['live','source','reading'])$('mds-mode-'+key).setAttribute('aria-pressed',String(mode===key));
    $('mds-export-html').hidden=mode!=='reading';
    $('mds-position').hidden=mode==='reading';
  }
  $('mds-save').disabled=!ready||conflict||action==='save';
}
function normalStatus(){
  updateMeta();
  if(!ready)return;
  if(conflict)return status('未同步：已保留本地原文，请处理冲突。',true);
  // Never delay the edit itself. Avoid flashing two aria-live messages
  // per keystroke for ordinary local acknowledgements.
  if(seq!==acked){
    if(!action&&syncHint===undefined)status('已修改，尚未保存');
    syncHint??=setTimeout(()=>{
      if(!disposed&&ready&&!conflict&&!action&&seq!==acked)status('正在同步到 VS Code…');
    },150);
    return;
  }
  if(cancelledCommands)return status('已保留新输入，先前排队的命令已取消。'+(dirty?'尚未保存。':''),true);
  return status(dirty?'已修改，尚未保存':'已同步');
}
function draft(){
  if(conflict&&model.validateText(localText))send('draft',{text:localText,seq});
}
function showConflict(message){
  const first=!conflict; conflict=true; action=null;queuedActions.length=pendingSaves.length=0;
  if(first)send('localConflict',{seq});$('mds-conflict').hidden=false;$('mds-conflict-detail').textContent=message||'请保留副本后重新同步。';
  updateMeta();status('未同步：当前本地原文不会自动覆盖 VS Code 文档。',true);
  draft();
}
function clearConflict(){conflict=false;$('mds-conflict').hidden=true;$('mds-conflict-detail').textContent='';}
function cancelRequests(){for(const r of rpc.values()){clearTimeout(r.timer);r.resolve(null);}rpc.clear();}
function request(method,payload={}){
  if(!ready||conflict||disposed||rpc.size>=12)return Promise.resolve(null);
  const id=++requestId;
  return new Promise(resolve=>{
    const timer=setTimeout(()=>{rpc.delete(id);resolve(null)},method==='asset'?12000:180000);
    rpc.set(id,{timer,resolve});send('request',{id,method,version:baseVersion,seq,...payload});
  });
}
async function waitSynchronized(timeout=4000) {
  const started=performance.now();
  while(ready&&!conflict&&!disposed&&seq!==acked&&performance.now()-started<timeout)
    await new Promise(resolve=>setTimeout(resolve,25));
  return ready&&!conflict&&!disposed&&seq===acked;
}
async function resolveAsset(relativePath,kind='image'){
  const current=assetEpoch;
  if(!await waitSynchronized()||current!==assetEpoch)return null;
  const answer=await request('asset',{kind,relativePath});
  return current===assetEpoch&&!disposed?answer:null;
}
async function saveAttachment(relativePath){
  if(!await waitSynchronized())throw Error('请先同步当前编辑。');
  const result=await request('saveAttachment',{relativePath});
  if(!result)throw Error('未保存附件。');
  return result;
}
const editor=createEditor(editorRoot,{
  liveEdit:true,onHostHistory:action=>hostAction(action),
  assetScope:()=>clientId+'|'+epoch+'|'+assetEpoch,
  resolveAsset:path=>resolveAsset(path,'image'),resolveMedia:resolveAsset,saveAttachment,
  onChange(text,edit){
    if(!ready||disposed)return;
    const before=localText;localText=text;
    if(conflict){draft();updateMeta();return;}
    if(!model.validateText(text)){
      showConflict('内容含无效字符或过大。请修正后再另存本地副本。');return;
    }
    let patch;
    try{
      patch=model.matchesEdit(before,text,edit) ? edit : model.diff(before,text);
    }catch{showConflict('本次编辑无法安全同步。');return;}
    if(!patch)return;
    // Every committed edit is posted immediately, not kept behind a typing
    // debounce. VS Code serializes and validates the predecessor sequence.
    // A delayed undo must never operate on characters typed after Ctrl+Z.
    // History already sent to the host is protected by snapshot validation.
    if(queuedActions.length){
      cancelledCommands=true;
      queuedActions.length=0;
    }
    seq++;send('edit',{seq,baseVersion,patch});normalStatus();
  },
  onCellState:cellState,
  onSelectionChange(line,column){
    sourcePosition='Ln '+line+', Col '+column;
    if(!cellPosition)$('mds-position').textContent=sourcePosition;
  },
});
editorRoot.addEventListener('mds-table-cell-settled',()=>cellState());
editorRoot.inert=true;
function finishInput(keepFocus=false){
  if(editor.settleInput(keepFocus))return true;
  // Cell validation already explains the rejected input inline. A second
  // global error would outlive the field after a correction or Escape.
  if(!editor.isTableCellEditing())status('请先结束输入法组合。',true);
  return false;
}
function hostAction(kind){
  if(!ready||conflict||disposed)return;
  // The provider serializes edits and saves. Send each new save boundary
  // before further typing can reach it, even while an earlier save awaits
  // disk I/O. History still waits for the previous snapshot round-trip.
  if(action && !(kind==='save'&&action==='save'&&!queuedActions.length)){
    // Store a held key as a run. A save is a boundary: undo, save, undo,
    // save must reach the native document in that exact order.
    const last=queuedActions.at(-1);
    if(last?.kind!==kind)queuedActions.push({kind,count:1});
    else if(kind!=='save')last.count++;
    return;
  }
  if(!finishInput(kind==='save')){queuedActions.length=0;return;}
  if(kind==='save'){
    if(pendingSaves.at(-1)===seq)return;
    pendingSaves.push(seq);
  }
  cancelledCommands=false;
  action=kind;updateMeta();
  status(kind==='save'?'正在保存…':kind==='undo'?'正在撤销…':'正在重做…');
  send('action',{action:kind,seq});
}
function draftAction(kind){
  if(!conflict||!ready||!finishInput())return;
  if(!model.validateText(localText))return status('请先修正无效字符或缩小文档。',true);
  if(action)return;
  if(kind==='recover'){
    action='recover';editorRoot.inert=true;$('mds-recover').disabled=true;$('mds-copy-draft').disabled=true;
    status('正在保留本地副本…');
  }
  send(kind,{text:localText,seq});
}
function prepareViewChange(){
  if(!ready||conflict)return false;
  if(editor.prepareModeSwitch())return true;
  if(!editor.isTableCellEditing())status('请先结束输入法组合。',true);
  return false;
}
const position=readingPosition(reading,preview);
let staticText=null,releaseTimer,readingTimer,readingSince;
// Sync every external edit immediately. Only batch the expensive Markdown
// parse in the reading pane, with a deadline for continuous typing.
function scheduleReading(){
  if(readingTimer===undefined)readingSince=performance.now();
  else clearTimeout(readingTimer);
  renderEpoch++;
  preview.dataset.renderState='pending';
  const delay=Math.max(0,Math.min(70,readingSince+220-performance.now()));
  readingTimer=setTimeout(()=>renderReading(),delay);
}
function stopScheduledReading(){
  clearTimeout(readingTimer);readingTimer=undefined;
}
function clearPreview(){
  stopScheduledReading();
  clearTimeout(releaseTimer);
  staticText=null;position.clear();
  if(mode!=='reading')reading.hidden=true;
  reading.removeAttribute('data-parked');
  disposeRenderedContent(preview);
  preview.dataset.renderState='idle';
}
function parkPreview(){
  renderEpoch++;
  // Keep at most one bounded static view. Pending or large documents
  // release everything. Media is always released when leaving reading.
  if(preview.dataset.renderState!=='ready'||localText.length>1024*1024||
      preview.childElementCount>12000){
    clearPreview();return;
  }
  staticText=suspendReading(preview)?localText:null;
  if(staticText===null)position.clear();
  releaseTimer=setTimeout(clearPreview,60000);
  preview.dataset.renderState='idle';
}
function modeTo(next){
  if(mode===next||busyExport||!prepareViewChange())return;
  const line=mode==='reading'?position.line():editor.viewportLine();
  const isReading=next==='reading';
  if(!editor.setLiveEdit(next==='live')){status('请先完成当前输入。',true);return;}
  if(mode==='reading')parkPreview();
  mode=next;editorRoot.hidden=isReading;
  // Retain geometry for a short return visit. A hidden, inert panel cannot
  // intercept clicks, appear in keyboard traversal or contribute to find.
  const parked=!isReading && staticText!==null;
  reading.toggleAttribute('data-parked',parked);
  reading.inert=!isReading;
  reading.hidden=!isReading&&!parked;
  updateMeta();
  if(isReading){
    renderReading(line);
    reading.focus({preventScroll:true});
  }else{
    editor.focus();
    editor.showViewportLine(line);
    normalStatus();
  }
}
function renderReading(line){
  stopScheduledReading();
  if(mode!=='reading'||!ready)return Promise.resolve();
  clearTimeout(releaseTimer);
  const token=++renderEpoch,text=localText;
  if(staticText===text){
    staticText=null;
    preview.dataset.renderState='ready';
    preview.dataset.mdVersion=String(baseVersion);
    position.show(line??1);
    status('已渲染');
    return renderTask=Promise.resolve(true);
  }
  staticText=null;
  const owner=status('正在渲染…');
  preview.dataset.renderState='pending';
  const task=renderMarkdown(text,preview,{
    isCurrent:()=>!disposed&&mode==='reading'&&token===renderEpoch,
    assetScope:clientId+'|'+epoch+'|'+assetEpoch,
    resolveAsset:p=>resolveAsset(p,'image'),resolveMedia:resolveAsset,saveAttachment,
  });
  // The text is installed synchronously. Images and diagrams may still
  // change its height. Respect user scrolling while they load.
  position.index(text);
  if(line!=null)position.show(line);
  const initialScroll=reading.scrollTop;
  renderTask=task.then(result=>{
    if(disposed||mode!=='reading'||token!==renderEpoch||result.stale)return false;
    if(line!=null && Math.abs(reading.scrollTop-initialScroll)<2)position.show(line);
    preview.dataset.renderState='ready';
    preview.dataset.mdVersion=String(baseVersion);
    const issues=result.errors?.length||0;
    renderStatus(owner,issues?'已渲染（'+issues+' 项内容不可用）':'已渲染',issues>0);
    return true;
  }).catch(()=>{
    if(mode==='reading'&&token===renderEpoch){preview.dataset.renderState='error';renderStatus(owner,'渲染失败；Markdown 原文不受影响。',true);}
    return false;
  });
  return renderTask;
}
async function copyPng({dataUrl}){
  try{
    if(!navigator.clipboard?.write||typeof ClipboardItem!=='function')return false;
    const raw=dataUrl.slice(dataUrl.indexOf(',')+1);
    const bytes=Uint8Array.from(atob(raw),c=>c.charCodeAt(0));
    await navigator.clipboard.write([new ClipboardItem({'image/png':new Blob([bytes],{type:'image/png'})})]);
    return true;
  }catch{return false;}
}
const clearDiagramTools=installDiagramTools(preview,{
  decorateAction:decorateDiagramAction,
  copyText:text=>request('copySvg',{text}),
  copyPng,savePng:({dataUrl})=>request('savePng',{dataUrl}),
});
async function exportHtml(){
  if(!await waitSynchronized()||mode!=='reading'||busyExport)return;
  busyExport=true;$('mds-export-html').disabled=true;
  try{
    if(readingTimer!==undefined)renderReading();
    if(preview.dataset.renderState!=='ready'){
      await renderTask;
      if(preview.dataset.renderState!=='ready')throw Error('请等待预览完成。');
    }
    // The only external stylesheet is the bundled, data-font MDS CSS.
    const sheet=document.querySelector('link[rel=stylesheet]')?.sheet;
    let css;
    try{css=Array.from(sheet?.cssRules||[],rule=>rule.cssText).join('\n');}catch{}
    const html=buildExportHtml({container:preview,title:name,cssText:css});
    const saved=await request('exportHtml',{name:suggestedExportName(name,'html'),html});
    status(saved?'HTML 已保存':'未保存 HTML',!saved);
  }catch(err){status(String(err?.message||'导出失败'),true);}
  finally{busyExport=false;$('mds-export-html').disabled=false;}
}
function handleSnapshot(msg){
  if(!model.validateText(msg.text)||!model.isSafeRevision(msg.version))return showConflict('VS Code 返回的文档内容不可用。');
  if(msg.force){
    // Only a successful explicit recovery or initial ready replaces local state.
    if(ready&&!conflict&&seq!==acked)return showConflict('仍有未确认的本地编辑。');
    epoch=msg.epoch;cancelRequests();renderEpoch++;assetEpoch++;clearPreview();
    if(!finishInput()&&ready){showConflict('请先结束当前输入。');return;}
    editor.setText(msg.text);
    localText=msg.text;seq=acked=0;baseVersion=msg.version;dirty=!!msg.dirty;name=String(msg.name||name);
    clearConflict();ready=true;action=null;queuedActions.length=pendingSaves.length=0;cancelledCommands=false;
    editorRoot.inert=false;$('mds-recover').disabled=false;$('mds-copy-draft').disabled=false;
    send('synced',{version:baseVersion,seq});normalStatus();
    if(mode==='reading')renderReading();else editor.focus();
    return;
  }
  if(!ready||conflict||msg.version<baseVersion)return;
  // Never rebase a local edit or a still-composing/staged table cell over an
  // external/source-editor update. Keep original local text and recovery path.
  if(seq!==acked||editor.isInputPending()){
    showConflict('其他编辑位置更新了文档；未覆盖正在输入的本地内容。');return;
  }
  if(localText!==msg.text){
    const patch=model.diff(localText,msg.text);
    if(!editor.applyHostPatch(patch,msg.text)){showConflict('无法在当前输入状态安全同步。');return;}
    localText=msg.text;
  }
  baseVersion=msg.version;dirty=!!msg.dirty;send('synced',{version:baseVersion,seq});normalStatus();
  if(mode==='reading')scheduleReading();
}
window.addEventListener('message',event=>{
  const msg=event.data;
  if(!msg||typeof msg!=='object'||msg.clientId!==clientId)return;
  if(msg.type==='snapshot'&&msg.force&&Number.isSafeInteger(msg.epoch)&&msg.epoch>epoch){handleSnapshot(msg);return;}
  if(msg.type==='fatal'&&msg.epoch>=epoch){epoch=msg.epoch;ready=false;editorRoot.inert=true;status(String(msg.message||'无法打开 Markdown'),true);return;}
  if(msg.epoch!==epoch)return;
  if(msg.type==='snapshot')handleSnapshot(msg);
  else if(msg.type==='ack'&&model.isSafeRevision(msg.seq)&&model.isSafeRevision(msg.version)&&msg.seq>acked&&msg.seq<=seq){
    acked=msg.seq;baseVersion=msg.version;dirty=!!msg.dirty;if(!action)normalStatus();else updateMeta();
  }else if(msg.type==='conflict')showConflict(msg.message);
  else if(msg.type==='fatal'){
    ready=false;editorRoot.inert=true;status(String(msg.message||'无法打开 Markdown'),true);
  }else if(msg.type==='dirty'){dirty=!!msg.dirty;if(!action)normalStatus();else updateMeta();}
  else if(msg.type==='response'){
    const pending=rpc.get(msg.id);if(!pending)return;
    rpc.delete(msg.id);clearTimeout(pending.timer);pending.resolve(msg.ok?msg.value:null);
  }else if(msg.type==='actionResult'){
    if(msg.action==='save')pendingSaves.shift();
    if(msg.action===action&&!pendingSaves.length)action=null;
    if(msg.action==='recover'){editorRoot.inert=false;$('mds-recover').disabled=false;$('mds-copy-draft').disabled=false;}
    if(typeof msg.dirty==='boolean')dirty=msg.dirty;
    updateMeta();
    if(msg.action==='copyDraft')status(msg.ok?'已复制本地原文':'复制失败',!msg.ok);
    else if(!msg.ok)status(msg.message||'操作未完成',true);
    else if(msg.action==='save'&&pendingSaves.length)status('正在保存…');
    else if(msg.action==='save'&&!dirty&&!cancelledCommands&&seq===acked)status('已保存');
    else normalStatus();
    if(!action&&!conflict&&queuedActions.length){
      if(editor.isInputPending()){
        queuedActions.length=0;
        status('正在输入，先前排队的命令已取消。',true);
        return;
      }
      const next=queuedActions[0];
      if(--next.count===0)queuedActions.shift();
      hostAction(next.kind);
    }
  }
});
// A primary click on the footer must not steal the active typing/scroll
// target before a command runs. Keyboard traversal remains native.
function keepDocumentFocus(event){
  if(event.button===0&&$('mds-main').contains(document.activeElement))event.preventDefault();
}
for(const key of ['live','source','reading']){
  const button=$('mds-mode-'+key);
  button.addEventListener('mousedown',keepDocumentFocus);
  button.onclick=()=>modeTo(key);
}
$('mds-save').addEventListener('mousedown',keepDocumentFocus);
$('mds-refresh').addEventListener('mousedown',keepDocumentFocus);
$('mds-save').onclick=()=>hostAction('save');
$('mds-recover').onclick=()=>draftAction('recover');$('mds-copy-draft').onclick=()=>draftAction('copyDraft');
$('mds-export-html').onclick=()=>void exportHtml();
$('mds-refresh').onclick=()=>{
  const resumeCell=mode==='live'&&editor.isTableCellEditing();
  if(!prepareViewChange())return;
  const line=mode==='reading'?position.line():editor.viewportLine();
  // Keep old requests in the shared three-slot queue until their I/O ends.
  // assetEpoch rejects stale results without cancelling exports or saves.
  assetEpoch++;clearPreview();editor.refreshLiveEdit(resumeCell);
  if(mode==='reading')renderReading(line);
  else{
    if(resumeCell)editor.focus();
    if(mode==='live')editor.showViewportLine(line);
    status('已请求重新加载本地资源');
  }
};
// Route history to VS Code before CodeMirror/virtual code widgets can handle
// Ctrl+Z locally. Staged table fields keep native field undo until committed.
function nativeField(target){return target instanceof Element&&target.matches('input,textarea,select');}
document.addEventListener('keydown',event=>{
  if(!(event.ctrlKey||event.metaKey)||event.altKey||event.isComposing)return;
  const key=event.key.toLowerCase();
  if(key==='s'){
    event.preventDefault();event.stopImmediatePropagation();hostAction('save');return;
  }
  if(nativeField(event.target))return;
  const kind=key==='z'?(event.shiftKey?'redo':'undo'):key==='y'?'redo':null;
  if(kind){
    event.preventDefault();event.stopImmediatePropagation();hostAction(kind);
  }
},true);
document.addEventListener('beforeinput',event=>{
  if(nativeField(event.target)||event.isComposing||!event.cancelable)return;
  const kind=event.inputType==='historyUndo'?'undo':event.inputType==='historyRedo'?'redo':null;
  if(kind){event.preventDefault();event.stopImmediatePropagation();hostAction(kind);}
},true);
window.addEventListener('pagehide',()=>{
  disposed=true;clearTimeout(syncHint);cancelRequests();clearDiagramTools();clearPreview();editor.destroy();
},{once:true});
updateMeta();send('ready');
