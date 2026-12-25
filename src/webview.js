import { createEditor } from '../vendor/renderer/editor.js';
import { renderMarkdown, disposeRenderedContent } from '../vendor/renderer/preview.js';
import { installDiagramTools } from '../vendor/renderer/diagram-tools.js';
import { buildExportHtml, suggestedExportName } from '../vendor/renderer/export.js';
import model from './sync-model.cjs';
import './webview.css';

const vscode=acquireVsCodeApi();
const $=id=>document.getElementById(id);
const editorRoot=$('mds-editor'),reading=$('mds-reading'),preview=$('mds-preview'),statusNode=$('mds-status');
const clientId=Array.from(crypto.getRandomValues(new Uint8Array(24)),n=>n.toString(16).padStart(2,'0')).join('');
let epoch=0, ready=false, conflict=false, localText='', baseVersion=0, seq=0, acked=0, dirty=false;
let name='Markdown.md', mode='live', assetEpoch=0, renderEpoch=0, renderStatusEpoch=0, requestId=0;
let renderTask=Promise.resolve(), action=null, disposed=false, busyExport=false;
const rpc=new Map(), queuedActions=[];
function status(text,failed=false){
  statusNode.textContent=text;statusNode.title=text;statusNode.dataset.error=String(failed);return ++renderStatusEpoch;
}
function renderStatus(owner,text,failed=false){if(owner===renderStatusEpoch)status(text,failed);}
function send(type,payload={}){if(!disposed)vscode.postMessage({type,clientId,epoch,...payload});}
function updateMeta(){
  editorRoot.dataset.documentVersion=String(baseVersion);
  editorRoot.dataset.syncState=!ready?'loading':conflict?'conflict':seq!==acked?'pending':'synced';
  editorRoot.dataset.mode=mode;
  editorRoot.dataset.dirty=String(dirty);
  for(const key of ['live','source','reading'])$('mds-mode-'+key).setAttribute('aria-pressed',String(mode===key));
  $('mds-export-html').hidden=mode!=='reading';
  $('mds-save').disabled=!ready||conflict||action==='save';
}
function normalStatus(){
  updateMeta();
  if(!ready)return;
  if(conflict)return status('未同步：已保留本地原文，请处理冲突。',true);
  if(seq!==acked)return status('正在同步到 VS Code…');
  return status(dirty?'已修改，尚未保存':'已同步');
}
function draft(){
  if(conflict&&model.validateText(localText))send('draft',{text:localText,seq});
}
function showConflict(message){
  const first=!conflict; conflict=true; action=null;queuedActions.length=0;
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
  onChange(text){
    if(!ready||disposed)return;
    const before=localText;localText=text;
    if(conflict){draft();updateMeta();return;}
    if(!model.validateText(text)){
      showConflict('内容含无效字符或过大。请修正后再另存本地副本。');return;
    }
    let patch;
    try{patch=model.diff(before,text);}catch{showConflict('本次编辑无法安全同步。');return;}
    if(!patch)return;
    // Every committed edit is posted immediately, not kept behind a typing
    // debounce. VS Code serializes and validates the predecessor sequence.
    seq++;send('edit',{seq,baseVersion,patch});normalStatus();
  },
  onSelectionChange(line,column){$('mds-position').textContent='Ln '+line+', Col '+column;},
});
editorRoot.inert=true;
function finishInput(){
  if(editor.settleInput())return true;
  status('请先确认当前输入（Enter）或结束输入法组合。',true);return false;
}
function hostAction(kind){
  if(!ready||conflict||disposed)return;
  if(action){if(queuedActions.length<16&&(kind!=='save'||!queuedActions.includes('save')))queuedActions.push(kind);return;}
  if(!finishInput())return;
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
function confirmCurrentInputForMode(){return ready&&!conflict&&finishInput();}
function modeTo(next){
  if(mode===next||busyExport||!confirmCurrentInputForMode())return;
  if(mode==='reading'){
    renderEpoch++;disposeRenderedContent(preview);preview.dataset.renderState='idle';
  }
  const isReading=next==='reading';
  // Release mounted live assets while reading, but preserve CM doc and caret.
  if(!editor.setLiveEdit(next==='live')){status('请先完成当前输入。',true);return;}
  mode=next;editorRoot.hidden=isReading;reading.hidden=!isReading;
  updateMeta();
  if(isReading)renderReading();
  else{editor.focus();normalStatus();}
}
function renderReading(){
  if(mode!=='reading'||!ready)return Promise.resolve();
  const token=++renderEpoch,text=localText,owner=status('正在渲染…');
  preview.dataset.renderState='pending';
  renderTask=renderMarkdown(text,preview,{
    isCurrent:()=>!disposed&&mode==='reading'&&token===renderEpoch,
    assetScope:clientId+'|'+epoch+'|'+assetEpoch,
    resolveAsset:p=>resolveAsset(p,'image'),resolveMedia:resolveAsset,saveAttachment,
  }).then(result=>{
    if(disposed||mode!=='reading'||token!==renderEpoch||result.stale)return false;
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
  copyText:text=>request('copySvg',{text}),
  copyPng,savePng:({dataUrl})=>request('savePng',{dataUrl}),
});
async function exportHtml(){
  if(busyExport||mode!=='reading'||!await waitSynchronized())return;
  busyExport=true;$('mds-export-html').disabled=true;
  try{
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
    epoch=msg.epoch;cancelRequests();renderEpoch++;assetEpoch++;
    if(!finishInput()&&ready){showConflict('请先结束当前输入。');return;}
    editor.setText(msg.text);
    localText=msg.text;seq=acked=0;baseVersion=msg.version;dirty=!!msg.dirty;name=String(msg.name||name);
    clearConflict();ready=true;action=null;queuedActions.length=0;editorRoot.inert=false;$('mds-recover').disabled=false;$('mds-copy-draft').disabled=false;
    editor.refreshLiveEdit();send('synced',{version:baseVersion,seq});normalStatus();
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
  if(mode==='reading')renderReading();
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
    if(msg.action===action)action=null;
    if(msg.action==='recover'){editorRoot.inert=false;$('mds-recover').disabled=false;$('mds-copy-draft').disabled=false;}
    if(typeof msg.dirty==='boolean')dirty=msg.dirty;
    updateMeta();
    if(msg.action==='copyDraft')status(msg.ok?'已复制本地原文':'复制失败',!msg.ok);
    else if(!msg.ok)status(msg.message||'操作未完成',true);
    else if(msg.action==='save')status('已保存');
    else normalStatus();
    if(!action&&!conflict&&queuedActions.length)queueMicrotask(()=>hostAction(queuedActions.shift()));
  }
});
$('mds-mode-live').onclick=()=>modeTo('live');$('mds-mode-source').onclick=()=>modeTo('source');$('mds-mode-reading').onclick=()=>modeTo('reading');
$('mds-save').onclick=()=>hostAction('save');
$('mds-recover').onclick=()=>draftAction('recover');$('mds-copy-draft').onclick=()=>draftAction('copyDraft');
$('mds-export-html').onclick=()=>void exportHtml();
$('mds-refresh').onclick=()=>{
  if(!confirmCurrentInputForMode())return;
  assetEpoch++;cancelRequests();editor.refreshLiveEdit();
  if(mode==='reading'){disposeRenderedContent(preview);renderReading();}else status('已请求重新加载本地资源');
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
  disposed=true;cancelRequests();clearDiagramTools();disposeRenderedContent(preview);editor.destroy();
},{once:true});
updateMeta();send('ready');
