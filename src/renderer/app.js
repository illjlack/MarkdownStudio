import './app.css';
import {createEditor} from './editor.js';
import {renderMarkdown,disposeRenderedContent,parseMarkdownOutline} from './preview.js';
import {exportDocument} from '../../shared/renderer/export.js';
import {installDiagramTools} from './diagram-tools.js';
import {createRecoveryCoordinator} from './session-recovery.js';
import {installShellControls} from './shell.js';
import {createTab, dirty, documentKey, destinationMatches, isWelcome, nativeTabState, MAX_TABS} from './workspace-state.js';

const native=window.markdownNative;
const $=id=>document.getElementById(id);
const preview=$('preview'), outline=$('outline'), workspace=$('workspace'), previewScroll=$('preview-scroll');
const initialText=`# Markdown Studio

一款离线 Markdown 编辑器，尽量让文档本身成为视觉焦点。

## 编辑与阅读

使用底部的视图菜单切换 **即时编辑、源码、双栏、阅读**。每次保存的都是 Markdown 原文。

| 功能 | 说明 |
| --- | --- |
| 编辑 | Markdown、快捷工具、查找 |
| 渲染 | 表格、代码、公式、Mermaid |
| 导出 | 离线 HTML、PDF、图形复制 |

## 流程图

\`\`\`mermaid
flowchart TD
  A[Markdown 源文档] --> B[共享渲染引擎]
  B --> C[实时预览]
  B --> D[HTML / PDF]
\`\`\`

## 数学与代码

公式：$E=mc^2$

\`\`\`javascript
const title = "Hello Markdown";
console.log(title);
\`\`\`
`;

// Old test/support bridges expose a single draft; keep their original
// behavior rather than allow multiple dirty documents without protection.
const multiTabs=typeof native?.setOpenTabs==='function' && typeof native?.recoverDrafts==='function';
let tabs=[], session=null;
let mode='split', timer=null, revision=0, renderedRevision=-1, renderingRevision=-1, renderPromise=Promise.resolve(), busy=false, exportInProgress=false;
let closeProbeLocked=false, liveExportSuspended=false, viewSelectionEpoch=0;
let nativeState=''; const tabElements=new Map();
let externalReady=false, externalSignal=false, externalWaitingForIME=false, externalRetryCount=0;
const externalQueue=[];
let sidebarMode='outline', folder=null, selectedTreeKey=null; const expandedDirs=new Set();
const mobileViewport=window.matchMedia('(max-width:760px)');

// A delayed preview must not overwrite a more recent user-operation status.
// Capture ownership when the render is scheduled, not when its timer fires.
let statusEpoch=0;
let operationStatus={text:'就绪',error:false};
function paintStatus(){
  const {text,error}=operationStatus;
  const visible=session?.cellDraft&&!error?'单元格未保存':text;
  $('status').textContent=visible;
  $('status').title=visible;
  $('status').dataset.error=String(error);
}
function status(text,error=false){
  operationStatus={text,error};paintStatus();return ++statusEpoch;
}
function renderStatus(owner,text,error=false){if(owner===statusEpoch)status(text,error)}
const shell=installShellControls({native,onPreferenceError:()=>status('视图偏好未保存；当前编辑不受影响。',true),preserveEditorFocus:()=>editor.isTableCellEditing?.()||editor.isInputPending?.()});
function humanError(error){return String(error?.message||error).replace(/^Error invoking remote method '[^']+': (?:Error: )?/,'')}
function isDirty(tab=session){return dirty(tab)}
function syncInteractionLock(){
  const locked=closeProbeLocked||liveExportSuspended;
  $('editor-pane').inert=locked;$('format-tools').inert=locked;
}
function paintDraft(){
  $('draft-state').textContent=session?.draftStatus||'';$('draft-state').title=session?.draftStatus||'';
  $('draft-state').dataset.error=String(!!session?.draftError);
}
function newTab(info,options={}){
  const tab=createTab(info,options);
  tab.draft=createRecoveryCoordinator(native,{
    getSession:()=>tab, isDirty:()=>isDirty(tab), tabId:multiTabs?tab.id:null,
    setStatus(text,error=false){tab.draftStatus=text;tab.draftError=error;if(session===tab)paintDraft()}
  });
  if(tab.forcedDirty){tab.draftStatus='已恢复草稿；尚未写入源文件';}
  return tab;
}
function syncNative(){
  if(!session)return;
  const state=multiTabs?nativeTabState(tabs,session.id):{path:session.path||null,name:session.name,dirty:isDirty()||session.pendingIME||!!session.cellDraft};
  const serialized=JSON.stringify(state);
  if(serialized===nativeState)return;
  nativeState=serialized;
  try{
    const result=multiTabs?native.setOpenTabs(state):native?.setDocumentState?.(state);
    Promise.resolve(result).catch(()=>{if(nativeState===serialized)nativeState=''});
  }catch{if(nativeState===serialized)nativeState=''}
}
function paintTab(tab){
  const entry=tabElements.get(tab.id);if(!entry)return;
  const active=tab===session, changed=isDirty(tab)||tab.cellDraft;
  const description=tab.path||tab.name;
  const signature=JSON.stringify([active,changed,tab.name,description]);
  if(entry.signature===signature)return;
  entry.signature=signature;
  entry.root.classList.toggle('active',active);
  entry.root.classList.toggle('dirty',changed);
  entry.select.setAttribute('aria-selected',String(active));
  entry.select.tabIndex=active?0:-1;
  entry.select.textContent=tab.name;
  entry.select.title=description+(changed?'（未保存）':'');
  entry.close.setAttribute('aria-label','关闭 '+tab.name+(changed?'（未保存）':''));
  entry.close.title=changed?'关闭（未保存）':'关闭';
  entry.close.textContent=changed?'●':'×';
}
function paintTabs(scroll=false){
  for(const tab of tabs)paintTab(tab);
  if(scroll)tabElements.get(session?.id)?.root.scrollIntoView({block:'nearest',inline:'nearest'});
}
function mountTabs(){
  const strip=$('tab-list');strip.replaceChildren();tabElements.clear();
  for(const tab of tabs){
    const root=document.createElement('div');root.className='document-tab';root.dataset.tabId=tab.id;
    root.setAttribute('role','presentation');
    const select=document.createElement('button');select.type='button';select.className='tab-select';
    select.dataset.testid='document-tab';select.setAttribute('role','tab');select.setAttribute('aria-controls','workspace');
    select.onclick=()=>{if(!busy&&!closeProbeLocked)activate(tab)};
    select.onkeydown=e=>{
      if(!['ArrowLeft','ArrowRight','Home','End'].includes(e.key)||busy||closeProbeLocked)return;
      const at=tabs.indexOf(tab), index=e.key==='Home'?0:e.key==='End'?tabs.length-1:(at+(e.key==='ArrowLeft'?-1:1)+tabs.length)%tabs.length;
      e.preventDefault();if(activate(tabs[index],{focus:false}))tabElements.get(tabs[index].id)?.select.focus();
    };
    const close=document.createElement('button');close.type='button';close.className='tab-close';close.dataset.testid='close-tab';
    close.onclick=()=>void fileTransaction(()=>closeTab(tab));
    root.append(select,close);strip.append(root);tabElements.set(tab.id,{root,select,close});
  }
  paintTabs(true);
}
function updateState({scrollTab=false}={}){
  if(!session)return;
  const changed=isDirty()||session.cellDraft;
  $('file-name').textContent=session.name;
  $('file-name').title=session.path||session.name;
  $('dirty-dot').hidden=!changed;
  $('word-count').textContent=`${session.text.length.toLocaleString()} 字符`;
  const eol=({'\n':'LF','\r\n':'CRLF','\r':'CR'})[session.eol]||session.eol||'LF';
  $('encoding').textContent=`${String(session.encoding||'utf8').toUpperCase().replace('UTF8','UTF-8')}${session.bom?' BOM':''} · ${eol}`;
  document.title=`${session.name}${changed?' *':''} — Markdown Studio`;
  paintTabs(scrollTab);paintDraft();syncNative();paintTreeActive();
}
function makeOutline(items){
  outline.replaceChildren();
  if(!items?.length){let p=document.createElement('div');p.className='outline-empty';p.textContent='暂无标题';outline.append(p);return}
  for(const item of items){
    let b=document.createElement('button');b.type='button';b.className=`outline-item level-${Math.min(6,Math.max(1,item.level))}`;
    b.textContent=item.text;b.title=item.text;
    b.onclick=()=>{
      if(mode!=='editor'&&mode!=='live'){const h=preview.querySelector('#'+CSS.escape(item.id));h?.scrollIntoView({block:'start',behavior:'smooth'})}
      if(mode!=='reading'&&item.line)editor.gotoLine(item.line);
      hideMobileSidebar();
    };outline.append(b);
  }
}
async function liveAsset(relativePath,kind){
  const tab=session, docPath=tab?.path, version=tab?.assetVersion;
  if(!docPath)return null;
  try{
    const value=kind==='image'?await native?.readAsset?.({docPath,relativePath}):
      native?.resolveAsset?await native.resolveAsset({documentPath:docPath,assetPath:relativePath,kind}):
        await native?.readMedia?.({docPath,relativePath,kind});
    return session===tab&&tab.assetVersion===version?value||null:null;
  }catch{return null}
}
async function saveAttachmentFor(tab,relativePath){
  if(!tab?.path||session!==tab||!native?.saveAsset||busy)return null;
  const documentPath=tab.path;
  return fileTransaction(async()=>{
    const saved=await native.saveAsset({documentPath,assetPath:relativePath,kind:'attachment'});
    if(saved)status('附件已保存');return saved;
  });
}
const editor=createEditor($('editor'),{
  assetScope:()=>session?session.id+'|'+(session.path||'unsaved')+'|'+session.assetVersion:'',
  resolveAsset:relativePath=>liveAsset(relativePath,'image'),
  resolveMedia:liveAsset,
  saveAttachment:relativePath=>saveAttachmentFor(session,relativePath),
  onCellDraft(changed){
    if(!session||session.cellDraft===changed)return;
    session.cellDraft=changed;
    paintStatus();
    updateState();
  },
  onChange(text){
    if(!session)return;
    session.text=text;session.editVersion++;
    if(isDirty())session.placeholder=false;
    if(!operationStatus.error&&/^(已保存|已打开|文档尚未修改|就绪|已修改，尚未保存)/.test(operationStatus.text)){
      status(isDirty()?'已修改，尚未保存':'就绪');
    }
    updateState();scheduleRender();session.draft.changed();
  },
  onSelectionChange(line,column){$('position').textContent=`Ln ${line}, Col ${column}`}
});
const previewVisible=()=>mode==='split'||mode==='reading';
function captureActive(keepFocus=false){
  if(!session)return true;
  // New editor contract preserves the actual CM history and selection. Refuse
  // to switch while IME is composing/pending, rather than discard candidates.
  if(editor.captureState){
    const captured=editor.captureState(keepFocus);
    if(!captured){status('请先完成当前输入，再切换文档。',true);return false}
    session.editorSnapshot=captured;
    if(session.pendingIME&&!editor.isInputPending?.()){
      session.pendingIME=false;session.editVersion++;syncNative();
    }
    if(session.needsLiveRefresh)session.needsLiveRefresh=editor.refreshLiveEdit?.()===false;
  }
  if(previewVisible())session.previewScroll=previewScroll.scrollTop;
  return true;
}
function activate(tab,{focus=true,skipCapture=false}={}){
  if(!tab||!tabs.includes(tab))return false;
  if(tab===session){if(focus&&mode!=='reading')editor.focus();return true}
  const previous=session;
  if(!skipCapture&&!captureActive())return false;
  if(previous&&isDirty(previous))void previous.draft.flush();
  // Invalidate old awaits before revealing the new tab. Also do not flash or
  // retain an old document's diagram/heading in the new tab at load time.
  clearTimeout(timer);revision++;renderedRevision=-1;
  session=tab;
  disposeRenderedContent(preview);outline.replaceChildren();
  if(!tab.editorSnapshot||!editor.restoreState?.(tab.editorSnapshot))editor.setText(tab.text);
  previewScroll.scrollTop=0;
  updateState({scrollTab:true});
  if(previewVisible())void runRender(revision,{scroll:tab.previewScroll});
  else runOutline(revision);
  if(focus&&mode!=='reading')editor.focus();
  return true;
}
function initTab(){
  const t=newTab({text:initialText},{placeholder:true});
  tabs=[t];session=t;editor.setText(t.text);mountTabs();updateState();
  const preferred=shell.savedViewMode();
  if(preferred==='split')void runRender(revision,{scroll:0});
  else setMode(preferred,{persist:false});
}
function runOutline(r=revision,{quiet=false,statusOwner=statusEpoch}={}){
  if(r!==revision||!session)return;
  try{
    makeOutline(parseMarkdownOutline(session.text));
    if(!quiet)renderStatus(statusOwner,isDirty()?'已修改，尚未保存':'就绪');
  }catch(error){if(!quiet)renderStatus(statusOwner,'目录解析失败：'+humanError(error),true)}
}
function releaseHiddenPreview(){
  clearTimeout(timer);
  renderedRevision=-1;renderingRevision=-1;
  disposeRenderedContent(preview);
}
function scheduleRender(){
  revision++;clearTimeout(timer);
  const statusOwner=status('正在渲染…'),current=revision;
  timer=setTimeout(()=>{
    if(previewVisible())void runRender(current,{statusOwner});
    else runOutline(current,{statusOwner});
  },180);
}
async function runRender(r=revision,{scroll,statusOwner=statusEpoch}={}){
  clearTimeout(timer);if(r!==revision||!session)return;
  if(renderingRevision===r)return renderPromise;
  renderingRevision=r;
  const tab=session, text=tab.text, docPath=tab.path, scope=tab.id+'|'+(docPath||'unsaved')+'|'+tab.assetVersion;
  const prevTop=scroll??previewScroll.scrollTop;
  const isCurrent=()=>r===revision&&session===tab;
  renderPromise=Promise.resolve(renderMarkdown(text,preview,{
    isCurrent,assetScope:scope,
    resolveAsset:async relativePath=>{
      if(!docPath||!native?.readAsset||!isCurrent())return null;
      try{return await native.readAsset({docPath,relativePath})}catch{return null}
    },
    resolveMedia:async(relativePath,kind)=>{
      if(!docPath||!isCurrent())return null;
      try{
        if(native?.resolveAsset)return await native.resolveAsset({documentPath:docPath,assetPath:relativePath,kind});
        return await native?.readMedia?.({docPath,relativePath,kind})||null;
      }catch{return null}
    },
    saveAttachment:relativePath=>docPath&&isCurrent()?saveAttachmentFor(tab,relativePath):null
  })).then(result=>{
    if(!isCurrent()||result?.stale)return;
    renderedRevision=r;makeOutline(result?.outline||[]);
    previewScroll.scrollTop=prevTop;
    const n=result?.errors?.length||0;
    renderStatus(statusOwner,n?`预览完成 · ${n} 个渲染问题`:isDirty(tab)?'已修改，尚未保存':'就绪',n>0);
  }).catch(e=>{if(isCurrent())renderStatus(statusOwner,'渲染失败：'+String(e?.message||e),true)});
  await renderPromise;
  if(renderingRevision===r)renderingRevision=-1;
}
async function ensureRendered(){
  // A user may continue typing while Mermaid or an image is being prepared.
  // Do not export an earlier revision while claiming to export the latest.
  for(let n=0;n<4;n++){
    const r=revision;
    if(renderedRevision!==r)await runRender(r);else await renderPromise;
    if(renderedRevision===revision&&r===revision)return;
  }
  throw new Error('预览尚未完成，请暂停输入后重试。');
}
async function confirmDiscard(tab){
  if(!isDirty(tab))return true;
  await tab.draft.flush();
  if(!native?.confirmDiscard){status('当前环境无法确认未保存的修改。',true);return false}
  const version=tab.editVersion, originalPath=tab.path;
  const confirmed=await native.confirmDiscard(...(multiTabs?[tab.id]:[]));
  if(!confirmed)return false;
  if(version!==tab.editVersion||originalPath!==tab.path){status('确认期间文档发生修改，请重新操作。',true);return false}
  return true;
}
function acceptedTab(info,{replace=false}={}){
  if(!info)return null;
  const existing=replace?null:destinationMatches(tabs,info.path);
  if(existing){return activate(existing)?existing:null}
  if(tabs.length>=MAX_TABS&&!replace&&!isWelcome(session)){status('已打开 24 个标签，请先关闭一个。',true);return null}
  // Only the initial, unedited welcome document can be silently replaced.
  const replacing=replace||isWelcome(session);
  if(!captureActive())return null;
  const next=newTab(info);
  if(replacing){const old=session;tabs.splice(tabs.indexOf(old),1,next);session=null}
  else tabs.push(next);
  mountTabs();activate(next,{skipCapture:true});
  status(info.recovered?(info.conflict?'已恢复草稿，原文件已变化，请另存为':'已恢复未保存草稿，请检查并保存'):'已打开 '+next.name);
  return next;
}
let legacyPermit=null;
async function prepareLegacyReplace(){
  if(multiTabs)return true;
  if(!captureActive())return false;
  const tab=session;
  if(!await confirmDiscard(tab))return false;
  legacyPermit={tab,version:tab.editVersion};
  return true;
}
async function replaceLegacyIfNeeded(info){
  if(!info)return null;
  if(!multiTabs){
    if(!legacyPermit||legacyPermit.tab!==session||legacyPermit.version!==session.editVersion){
      status('选择期间文档发生修改，请重新操作。',true);return null;
    }
    if(isDirty())await session.draft.clear();
    if(legacyPermit.version!==session.editVersion||!captureActive()){
      session.draft.changed();status('选择期间文档发生修改，请重新操作。',true);return null;
    }
  }
  return acceptedTab(info,{replace:!multiTabs});
}
function untitledName(){
  const used=new Set(tabs.map(t=>t.name));
  if(!used.has('未命名.md')||isWelcome(session))return '未命名.md';
  for(let n=2;n<=MAX_TABS+1;n++)if(!used.has('未命名-'+n+'.md'))return '未命名-'+n+'.md';
  return '未命名-'+Date.now()+'.md';
}
async function newFile(){
  if(tabs.length>=MAX_TABS&&!isWelcome(session)){status('请先关闭一个标签，再新建文档。',true);return}
  if(!await prepareLegacyReplace())return;
  await replaceLegacyIfNeeded({name:untitledName(),text:'',bom:false,eol:'LF'});
  editor.focus();
}
async function openFile(){
  if(!await prepareLegacyReplace())return;
  if(!native?.openFile)return status('当前环境不支持打开文件',true);
  const result=await native.openFile();if(result?.path)await replaceLegacyIfNeeded(result);
}
async function openRecent(path){
  return fileTransaction(async()=>{
    $('recent-menu').open=false;
    const existing=destinationMatches(tabs,path);
    if(existing){activate(existing);return}
    if(!await prepareLegacyReplace())return;
    const result=await native.openRecent(path);
    if(result?.path)await replaceLegacyIfNeeded(result);
    else status('最近文件无法打开，请重新选择文件。',true);
  });
}
async function refreshRecent(){
  const list=$('recent-list');list.replaceChildren();
  let entries=[];
  try{entries=await native?.listRecent?.()||[]}catch{}
  if(!entries.length){const p=document.createElement('div');p.className='recent-empty';p.textContent='暂无最近文件';list.append(p);return}
  for(const item of entries){
    const button=document.createElement('button');button.type='button';button.className='recent-item';
    button.textContent=item.name||item.path;button.title=item.path;button.onclick=()=>void openRecent(item.path);list.append(button);
  }
}
async function saveFile(saveAs=false){
  const keepFocus=!saveAs&&!!session?.path;
  if(!captureActive(keepFocus))return null;
  const tab=session;
  if(!saveAs&&tab.path&&!isDirty(tab)){status('文档尚未修改');return tab.path}
  if(isDirty(tab))await tab.draft.flush();
  // A new IME composition may start while the recovery snapshot is queued.
  if(!captureActive(keepFocus))return null;
  const text=tab.text, previousPath=tab.path;
  const payload={path:tab.path,sourcePath:tab.path,text,bom:tab.bom,eol:tab.eol,encoding:tab.encoding,mtimeMs:tab.mtimeMs,suggestedName:tab.name,...(multiTabs?{tabId:tab.id}:{})};
  const result=(saveAs||!tab.path)?await native.saveAs(payload):await native.saveFile(payload);
  if(result?.conflict){
    status(result.openInAnotherTab?'此目标文件已在另一个标签中打开，请选择其他位置。':'文件已被外部修改，请使用另存为保留当前编辑；未覆盖原文件。',true);
    return null;
  }
  if(!result?.path)return null;
  // Main rejects destinations owned by another tab. Keep a defensive renderer
  // check for older bridges without this guard.
  if(destinationMatches(tabs,result.path,tab.id)){
    status('另一个标签已打开该文件，请关闭重复标签后再保存。',true);return null;
  }
  tab.path=result.path;tab.name=result.name||tab.name;tab.mtimeMs=result.mtimeMs??tab.mtimeMs;
  tab.base=text;tab.forcedDirty=false;tab.placeholder=false;
  tab.bom=result.bom??tab.bom;tab.eol=result.eol||tab.eol;tab.encoding=result.encoding||tab.encoding;
  // A Save As changes the resolution root; never retain old file assets.
  const changedPath=documentKey(previousPath)!==documentKey(tab.path);
  if(changedPath){tab.assetVersion++;tab.needsLiveRefresh=editor.refreshLiveEdit?.()===false;scheduleRender()}
  updateState();
  if(isDirty(tab))tab.draft.changed();else await tab.draft.clear();
  status(isDirty(tab)?'已保存之前版本，仍有未保存修改':'已保存 '+tab.name);
  return tab.path;
}
async function closeTab(tab){
  if(!tabs.includes(tab))return;
  const active=tab===session;
  if(active&&!captureActive())return;
  if(!await confirmDiscard(tab))return;
  const version=tab.editVersion;
  if(isDirty(tab))await tab.draft.clear();
  if(version!==tab.editVersion||(active&&!captureActive())){tab.draft.changed();status('关闭期间文档再次修改，请重新确认。',true);return}
  const at=tabs.indexOf(tab);
  tabs.splice(at,1);
  if(!tabs.length)tabs.push(newTab({name:'未命名.md',text:''}));
  if(active)session=null;
  mountTabs();
  if(active)activate(tabs[Math.min(at,tabs.length-1)],{skipCapture:true});
  else updateState();
}
function paintTreeActive(force=false){
  const key=documentKey(session?.path);
  if(!force&&key===selectedTreeKey)return;
  selectedTreeKey=key;
  for(const row of $('file-tree').querySelectorAll('[data-tree-file]')){
    const current=key!==null&&documentKey(row.dataset.treeFile)===key;
    row.classList.toggle('selected',current);
    if(current)row.setAttribute('aria-current','true');else row.removeAttribute('aria-current');
  }
}
function renderFolder(){
  const list=$('file-tree');list.replaceChildren();
  $('folder-name').textContent=folder?.rootName||'尚未打开文件夹';
  $('folder-name').title=folder?.rootPath||'';
  $('folder-refresh').disabled=!folder;
  $('folder-close').disabled=!folder;
  if(!folder){
    const p=document.createElement('p');p.className='outline-empty';p.textContent='打开文件夹，在此浏览 Markdown 和文本文件。';list.append(p);return;
  }
  const branch=(nodes,parent)=>{
    for(const node of nodes||[]){
      if(node.type==='directory'){
        const details=document.createElement('details');details.className='tree-directory';
        const summary=document.createElement('summary');summary.textContent=node.name;summary.title=node.path;details.append(summary);
        const children=document.createElement('div');children.className='tree-children';
        branch(node.children,children);details.append(children);
        details.open=expandedDirs.has(node.path);
        details.addEventListener('toggle',()=>{if(details.open)expandedDirs.add(node.path);else expandedDirs.delete(node.path)});
        parent.append(details);
      } else if(node.type==='file'){
        const b=document.createElement('button');b.type='button';b.className='tree-file';b.dataset.treeFile=node.path;
        b.textContent=node.name;b.title=node.path;b.onclick=()=>void fileTransaction(async()=>{
          if(!folder)return;
          const existing=destinationMatches(tabs,node.path);
          if(existing){if(activate(existing))hideMobileSidebar();return}
          if(!await prepareLegacyReplace())return;
          const opened=await native.openFolderFile({rootPath:folder.rootPath,path:node.path});
          if(opened){if(await replaceLegacyIfNeeded(opened))hideMobileSidebar()}
          else status('无法打开该文件，请刷新文件列表。',true);
        });
        parent.append(b);
      }
    }
  };
  branch(folder.children,list);
  if(!folder.children?.length||folder.truncated){
    const hint=document.createElement('p');hint.className='outline-empty';
    hint.textContent=folder.truncated?'文件列表达到显示上限；请直接打开子文件夹。':'此文件夹没有可打开的文本文件。';list.append(hint);
  }
  paintTreeActive(true);
}
async function openFolder(){
  if(!native?.openFolder){status('当前桌面环境不支持文件夹浏览。',true);return}
  const next=await native.openFolder();
  if(!next)return;
  if(folder&&documentKey(folder.rootPath)!==documentKey(next.rootPath)){
    await native.closeFolder?.(folder.rootPath);expandedDirs.clear();
  }
  folder=next;renderFolder();setSidebarMode('files');showSidebar();status('已打开文件夹 '+folder.rootName);
}
async function refreshFolder(){
  if(!folder)return;
  const next=await native.refreshFolder(folder.rootPath);
  if(next){folder=next;renderFolder();status('已刷新文件列表')}
  else status('文件夹无法访问，请重新打开。',true);
}
async function closeFolder(){
  if(!folder)return;
  await native.closeFolder?.(folder.rootPath);folder=null;expandedDirs.clear();renderFolder();
}
function setSidebarMode(next){
  if(!['files','outline'].includes(next))return;
  sidebarMode=next;
  $('outline').hidden=next!=='outline';$('folder-browser').hidden=next!=='files';
  document.querySelectorAll('[data-sidebar-mode]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.sidebarMode===next)));
}
function updateSidebarButton(){
  const shown=mobileViewport.matches?workspace.classList.contains('sidebar-mobile-open'):!workspace.classList.contains('outline-hidden');
  $('outline-toggle').setAttribute('aria-expanded',String(shown));
  $('outline-toggle').title=shown?'隐藏侧栏':'显示侧栏';
}
// A successful selection closes the narrow overlay. Failed/canceled switches
// leave it open, and keyboard focus cannot be stranded in a hidden drawer.
function hideMobileSidebar(){
  if(!mobileViewport.matches||!workspace.classList.contains('sidebar-mobile-open'))return;
  const focused=document.activeElement;
  const restore=$('outline-pane').contains(focused)||focused===$('sidebar-shade');
  workspace.classList.remove('sidebar-mobile-open');updateSidebarButton();
  if(restore)$('outline-toggle').focus();
}
function showSidebar(){
  workspace.classList.remove('outline-hidden');
  if(mobileViewport.matches)workspace.classList.add('sidebar-mobile-open');
  updateSidebarButton();
}
function toggleSidebar(){
  if(mobileViewport.matches){workspace.classList.remove('outline-hidden');workspace.classList.toggle('sidebar-mobile-open')}
  else workspace.classList.toggle('outline-hidden');
  updateSidebarButton();
}
function setMode(m,{persist=true}={}){
  if(!['editor','live','split','reading'].includes(m))return;
  if(closeProbeLocked)return;
  if(exportInProgress&&m!==mode){status('正在导出，请稍候。');return}
  const wasVisible=previewVisible();
  if(m!==mode&&editor.setLiveEdit?.(m==='live')===false){status('请先完成当前输入，再切换编辑模式。',true);return}
  if(wasVisible&&m!=='split'&&m!=='reading')session.previewScroll=previewScroll.scrollTop;
  mode=m;workspace.dataset.mode=m;workspace.classList.remove('mode-editor','mode-live','mode-split','mode-reading');workspace.classList.add('mode-'+m);
  document.querySelectorAll('[data-mode]').forEach(el=>{if(el.tagName==='BUTTON')el.setAttribute('aria-pressed',String(el.dataset.mode===m))});
  if(persist)viewSelectionEpoch++;
  shell.updateViewMode(m,{persist});
  const label=$('editor-label');label.replaceChildren(document.createTextNode('源码'),document.createElement('span'));
  if(wasVisible&&!previewVisible()){
    // Avoid an invisible second media tree competing with live widgets for the
    // shared resource budget. The outline is parsed from the same source.
    revision++;releaseHiddenPreview();runOutline(revision);
  }else if(previewVisible()){
    if(!wasVisible){revision++;void runRender(revision,{scroll:session.previewScroll});}
    else if(renderedRevision!==revision)void runRender(revision);
  }else runOutline(revision);
  if(m!=='reading')editor.focus();
  $('format-tools').querySelectorAll('button').forEach(b=>b.disabled=m==='reading'&&b.dataset.action!=='find');
}
function escapeLabel(value){
  return String(value||'资源').replace(/[\r\n]/g,' ').replace(/[\\\[\]]/g,'\\$&');
}
function assetSource(asset){
  // Main returns an encoded relative URL. Defense in depth: disallow schemes,
  // backslash, absolute paths or Markdown control characters.
  const path=asset?.path;
  if(typeof path!=='string'||!path||/^(?:[\/\\]|[A-Za-z][A-Za-z\d+.-]*:)/.test(path)||/[\s\\()<>]/.test(path)||path.split('/').some(p=>p==='..'||p==='.'))throw new Error('无效的资源相对路径');
  const label=escapeLabel(asset.name);
  if(asset.kind==='image')return '!['+label+']('+path+')';
  if(asset.kind==='video')return '!['+label+'](video:'+path+')';
  if(asset.kind==='attachment')return '['+label+'](attachment:'+path+')';
  throw new Error('未知的资源类型');
}
// File bytes only come from an explicit paste/drop. The native layer checks
// extension, content signature, size, target root and copy semantics again.
function fileKind(file){
  const ext=(file.name||'').split('.').at(-1).toLowerCase();
  if(['png','jpg','jpeg','gif','webp','bmp','ico'].includes(ext))return 'image';
  if(['mp4','m4v','webm'].includes(ext))return 'video';
  return 'attachment';
}
function blockTableTool(){
  if(!editor.isTableCellEditing?.())return false;
  status('当前正在编辑单元格，请先按 Enter/Tab 提交或 Esc 退出，再使用格式或资源工具。',true);
  return true;
}
async function insertAssets(kind,localFiles=null,{clipboard=false}={}){
  if(blockTableTool())return;
  if(mode==='reading'){status('请切换到编辑模式后插入资源。',true);return}
  if(!captureActive())return;
  const initialTab=session, initialVersion=session.editVersion, initialSelection=editor.getSelection?.()||null;
  if(!session.path){
    status('请先另存 Markdown 文件，以便建立资源相对路径。');
    if(!await saveFile(true))return;
    if(session!==initialTab||session.editVersion!==initialVersion||
      JSON.stringify(editor.getSelection?.()||null)!==JSON.stringify(initialSelection)){
      status('文档已保存，但编辑位置发生变化，未导入资源。请重新插入。',true);return;
    }
  }
  if(!captureActive())return;
  const tab=session, path=tab.path, version=tab.editVersion, selection=editor.getSelection?.()||null;
  const method=localFiles?'importAssetBytes':'importAssets';
  if(!native?.[method]){status('当前环境不支持导入资源。',true);return}
  let result;
  if(localFiles){
    if(localFiles.length>16)throw new Error('一次最多插入 16 个资源');
    result=[];
    for(const file of localFiles){
      try{
        const type=kind||fileKind(file);
        const max=type==='image'?16:20;
        if(file.size>max*1024*1024)throw new Error('粘贴或拖入文件过大，请通过工具栏选择文件');
        let name=file.name;
        if(clipboard){
          const ext=({'image/png':'png','image/jpeg':'jpg','image/webp':'webp','image/gif':'gif'})[file.type];
          if(!ext)throw new Error('不支持此剪贴板图片格式');
          name='粘贴图片.'+ext;
        }
        const args={documentPath:path,kind:type,bytes:new Uint8Array(await file.arrayBuffer()),name};
        const saved=await native.importAssetBytes(args);
        if(saved)result.push({...saved,kind:saved.kind||type});
      }catch(error){result.push({name:file.name,error:String(error?.message||error)});}
    }
  }else{
    result=await native.importAssets({documentPath:path,kind});
  }
  if(!result)return;
  const all=Array.isArray(result)?result:[result];
  const assets=all.filter(a=>a?.path&&!a.error), failures=all.filter(a=>a?.error);
  if(!assets.length){
    if(failures.length)status('无法导入：'+failures[0].name+'（'+failures[0].error+'）',true);
    return;
  }
  const now=editor.getSelection?.()||null;
  if(session!==tab||path!==tab.path||version!==tab.editVersion||JSON.stringify(now)!==JSON.stringify(selection)){
    status('资源已复制，但确认期间编辑位置发生变化，未自动插入。',true);return;
  }
  let markdown=assets.map(a=>assetSource({...a,kind:a.kind||kind})).join('\n\n');
  // Insert assets as standalone Markdown blocks. This keeps a video out of
  // surrounding prose and lets the visual editor immediately show it once
  // the caret is on the following blank line.
  if(selection){
    const before=tab.text.slice(0,selection.from), after=tab.text.slice(selection.to);
    const leading=!before||before.endsWith('\n\n')?'':before.endsWith('\n')?'\n':'\n\n';
    const trailing=after.startsWith('\n\n')?'':after.startsWith('\n')?'\n':'\n\n';
    markdown=leading+markdown+trailing;
  }
  if(!editor.insertText?.(markdown)){
    status('资源已复制；请先完成当前输入，再插入资源。',true);return;
  }
  editor.focus();
  status(failures.length?'已插入 '+assets.length+' 个资源；'+failures.length+' 个失败：'+failures[0].error:
    assets.length===1?'已插入 '+assets[0].name:'已插入 '+assets.length+' 个资源',failures.length>0);
}

async function exportFile(format){
  if(!captureActive())return;
  exportInProgress=true;
  try{
    if(mode==='live'){
      // Free visible-media budget for a complete export. CM's source, undo
      // history and selection are unchanged by its presentation mode toggle.
      if(editor.setLiveEdit?.(false)===false){status('请先完成当前输入，再导出文档。',true);return;}
      liveExportSuspended=true;syncInteractionLock();
      $('editor-label').querySelector('span').textContent='正在生成完整导出 · Markdown 原文未修改';
      status('正在生成完整导出…');
    }
    // A hidden preview is normally unmounted. Export alone forces complete
    // rendering of the current revision, never serializes editor decorations.
    await ensureRendered();
    if(!captureActive())return;
    if(renderedRevision!==revision)await ensureRendered();
    if(editor.isInputPending?.()){status('请先完成当前输入，再导出文档。',true);return;}
    const path=await exportDocument({container:preview,title:session.name.replace(/\.(md|markdown)$/i,''),
      format,native,cssText:window.__MDS_EXPORT_CSS__||''});
    if(path)status('已导出 '+path);
  }catch(error){
    const message=humanError(error);
    // In a very large live document, visible widgets can legitimately consume
    // part of the bounded shared render budget. Keep them intact and make
    // the complete-export alternative explicit rather than dropping assets.
    if(mode==='live'&&/超过限制|超过.*MiB|超出.*MiB|资源累计/.test(message))throw new Error(message+' 可切换阅读模式后重试。');
    throw error;
  }finally{
    if(!previewVisible()){releaseHiddenPreview();runOutline(revision,{quiet:true});}
    exportInProgress=false;
    if(liveExportSuspended){
      liveExportSuspended=false;
      // The pane and format tools were inert while suspended: no new IME
      // candidate can be started by the user during this short operation.
      const restored=editor.setLiveEdit?.(true)!==false;
      syncInteractionLock();
      if(restored){$('editor-label').querySelector('span').textContent='';editor.focus();}
      else {setMode('editor',{persist:false});status('已保留 Markdown 原文；请结束当前输入后切换即时模式。',true);}
    }
  }
}
const formatKinds=['heading','bold','italic','list','quote','link','code','table','mermaid','math'];
function applyFormat(kind){
  if(!formatKinds.includes(kind)||closeProbeLocked||liveExportSuspended||blockTableTool())return;
  if(mode==='reading'){status('请切换到编辑模式后使用格式工具。',true);return}
  editor.insertMarkdown(kind);editor.focus();
}
const actions={
  recent:()=>shell.open('file',{showRecent:true}),
  showFormat:()=>{if(!blockTableTool())shell.open('format')},
  toggleSidebar,showFiles:()=>{setSidebarMode('files');showSidebar()},showOutline:()=>{setSidebarMode('outline');showSidebar()},
  ...Object.fromEntries(formatKinds.map(kind=>['format'+kind[0].toUpperCase()+kind.slice(1),()=>applyFormat(kind)])),
  new:newFile,open:openFile,save:()=>saveFile(false),saveAs:()=>saveFile(true),
  openFolder,refreshFolder,closeFolder,closeTab:()=>closeTab(session),
  undo:()=>editor.undo(),redo:()=>editor.redo(),find:()=>{if(mode==='reading')setMode('split',{persist:false});editor.find()},
  insertImage:()=>insertAssets('image'),insertVideo:()=>insertAssets('video'),insertAttachment:()=>insertAssets('attachment'),
  exportHtml:()=>exportFile('html'),exportPdf:()=>exportFile('pdf'),
  editor:()=>setMode('editor'),live:()=>setMode('live'),split:()=>setMode('split'),reading:()=>setMode('reading')
};
const fileActions=new Set(['new','open','save','saveAs','openFolder','refreshFolder','closeFolder','closeTab','insertImage','insertVideo','insertAttachment','exportHtml','exportPdf']);
async function fileTransaction(work){
  if(busy||closeProbeLocked)return null;
  busy=true;workspace.dataset.busy='true';
  try{return await work()}catch(e){status(humanError(e),true);return null}
  finally{
    busy=false;delete workspace.dataset.busy;
    if(externalReady&&!externalWaitingForIME&&(externalSignal||externalQueue.length))queueMicrotask(()=>void drainExternalOpen());
  }
}
async function action(name){
  if(!actions[name]||closeProbeLocked)return;
  if(exportInProgress&&['undo','redo','find'].includes(name))return;
  if(fileActions.has(name))return fileTransaction(actions[name]);
  try{return await actions[name]()}catch(e){status(humanError(e),true)}
}
const isCellRestrictedTool=el=>!!el?.dataset.format||['insertImage','insertVideo','insertAttachment'].includes(el?.dataset.action);
// Keep focus on the staged cell when a restricted toolbar tool is clicked.
// Otherwise blur would commit first and the click would run at the unrelated
// underlying CodeMirror caret. Save/export/tab/undo keep their normal paths.
document.addEventListener('pointerdown',e=>{
  if(e.button===0&&isCellRestrictedTool(e.target.closest('button'))&&blockTableTool()){
    e.preventDefault();e.stopPropagation();
  }
},true);
document.addEventListener('click',e=>{
  const el=e.target.closest('button');if(!el)return;
  if(isCellRestrictedTool(el)&&blockTableTool()){e.preventDefault();return;}
  if(el.dataset.action)void action(el.dataset.action);
  if(el.dataset.mode)setMode(el.dataset.mode);
  if(el.dataset.sidebarMode)setSidebarMode(el.dataset.sidebarMode);
  if(el.dataset.format)applyFormat(el.dataset.format)
});
$('outline-toggle').onclick=toggleSidebar;
mobileViewport.addEventListener('change',()=>{workspace.classList.remove('sidebar-mobile-open');updateSidebarButton()});
$('sidebar-shade').onclick=hideMobileSidebar;
$('recent-menu').addEventListener('toggle',()=>{if($('recent-menu').open)void refreshRecent()});
document.addEventListener('click',e=>{if(!$('recent-menu').contains(e.target))$('recent-menu').open=false});
native?.onMenuAction?.(action);
native?.onCloseProbe?.(async()=>{
  if(!session||busy||editor.isInputPending?.()||session.pendingIME)return null;
  // Hold edits/file switches until main accepts or releases the close
  // snapshot. Main probes once more after confirmation.
  closeProbeLocked=true;syncInteractionLock();
  try{
    await Promise.all(tabs.filter(isDirty).map(tab=>tab.draft.flush()));
    if(busy||editor.isInputPending?.()||session.pendingIME)return null;
    return nativeTabState(tabs,session.id);
  }catch{return null}
});
native?.onCloseDeferred?.(reason=>{
  closeProbeLocked=false;syncInteractionLock();
  for(const tab of tabs)if(isDirty(tab))void tab.draft.flush();
  if(reason==='cancelled')status('已取消关闭。');
  else if(reason==='busy')status('文件操作或输入尚未完成，未关闭窗口，请稍后重试。',true);
  else if(reason==='timeout')status('等待文档状态确认超时，未关闭窗口；已有草稿仍保留。',true);
  else status('内容已变化，未关闭窗口，请核对后重试。',true);
  if(externalReady&&!externalWaitingForIME&&(externalSignal||externalQueue.length))queueMicrotask(()=>void drainExternalOpen());
});
native?.onExternalOpen?.(()=>{externalSignal=true;if(externalReady&&!busy)void drainExternalOpen()});
async function drainExternalOpen(){
  if(!externalReady||busy||closeProbeLocked||!multiTabs||!native?.drainExternalOpen)return;
  await fileTransaction(async()=>{
    if(externalSignal){
      externalSignal=false;
      const info=await native.drainExternalOpen();
      if(Array.isArray(info))externalQueue.push(...info.filter(x=>x?.path));
    }
    if(!externalQueue.length)return;
    if(!captureActive()){
      // Resume on completion of native composition rather than resetting the
      // current CM state while a candidate is unfinished.
      externalWaitingForIME=true;
      // compositionend may already have fired, but the DOM observer's final
      // edit is still pending. Retry briefly before waiting for a real event.
      if(externalRetryCount++<2)setTimeout(()=>{
        externalWaitingForIME=false;void drainExternalOpen()
      },150);
      return;
    }
    externalRetryCount=0;externalWaitingForIME=false;
    let refused=0;
    while(externalQueue.length){
      const info=externalQueue.shift();
      if(!acceptedTab(info))refused++;
    }
    if(refused)status('有 '+refused+' 个文件未打开，请关闭部分标签后重试。',true);
  });
}
$('editor').addEventListener('mds-table-cell-settled',()=>{
  if(externalWaitingForIME&&!editor.isInputPending?.()){
    externalRetryCount=0;externalWaitingForIME=false;
    if(externalReady&&!busy)void drainExternalOpen();
  }
});
$('editor').addEventListener('compositionstart',()=>{
  // The source edit is committed by CodeMirror only after composition. Still
  // protect window-close during a not-yet-committed IME candidate.
  if(session){session.pendingIME=true;session.imeEpoch++;session.editVersion++;syncNative();}
},true);
$('editor').addEventListener('compositionend',()=>{
  const tab=session, epoch=tab?.imeEpoch;
  function settle(attempt=0){
    if(!tab||tab.imeEpoch!==epoch)return; // a later composition owns protection
    if(session===tab&&editor.isInputPending?.()){
      // Pending DOM-observer commit or a slow IME. Retain native dirty defense
      // until the real input settles. A new composition invalidates this timer.
      if(attempt<40)setTimeout(()=>settle(attempt+1),50);
      return;
    }
    if(tab.pendingIME){tab.pendingIME=false;tab.editVersion++;syncNative();}
    if(session===tab&&tab.needsLiveRefresh)tab.needsLiveRefresh=editor.refreshLiveEdit?.()===false;
    if(externalWaitingForIME){externalRetryCount=0;externalWaitingForIME=false;void drainExternalOpen()}
  }
  setTimeout(settle,30);
});
$('editor').addEventListener('paste',e=>{
  if(!native?.importAssetBytes||mode==='reading'||busy||closeProbeLocked)return;
  const item=[...(e.clipboardData?.items||[])].find(x=>x.kind==='file'&&/^image\/(?:png|jpeg|webp|gif)$/i.test(x.type));
  const file=item?.getAsFile();
  if(file){
    e.preventDefault();e.stopImmediatePropagation();
    if(!blockTableTool())void fileTransaction(()=>insertAssets('image',[file],{clipboard:true}));
  }
},true);
$('editor').addEventListener('dragover',e=>{
  if(!native?.importAssetBytes||mode==='reading'||!(e.dataTransfer?.types||[]).includes('Files'))return;
  e.preventDefault();e.stopImmediatePropagation();e.dataTransfer.dropEffect=busy||editor.isTableCellEditing?.()?'none':'copy';
},true);
$('editor').addEventListener('drop',e=>{
  const files=Array.from(e.dataTransfer?.files||[]);
  if(!native?.importAssetBytes||mode==='reading'||!files.length)return;
  e.preventDefault();e.stopImmediatePropagation();
  if(busy||closeProbeLocked){status('当前正在处理其他文件，请稍后重试。',true);return}
  if(blockTableTool())return;
  if(editor.moveCursorToPoint?.(e.clientX,e.clientY)===false){
    status('请先完成当前输入，再拖入文件。',true);return;
  }
  void fileTransaction(()=>insertAssets(null,files));
},true);
window.addEventListener('blur',()=>{for(const tab of tabs)if(isDirty(tab))void tab.draft.flush()});
document.addEventListener('keydown',e=>{
  if((e.ctrlKey||e.metaKey)&&e.key==='Tab'&&!e.isComposing&&!busy&&!closeProbeLocked&&tabs.length>1){
    e.preventDefault();
    const index=(tabs.indexOf(session)+(e.shiftKey?-1:1)+tabs.length)%tabs.length;
    activate(tabs[index]);return;
  }
  if(e.key==='Escape'&&workspace.classList.contains('sidebar-mobile-open')){
    hideMobileSidebar();
  }
});
const splitter=$('splitter');let drag=null;
splitter.addEventListener('pointerdown',e=>{drag={x:e.clientX,w:$('editor-pane').getBoundingClientRect().width,total:workspace.getBoundingClientRect().width};splitter.setPointerCapture(e.pointerId)});
splitter.addEventListener('pointermove',e=>{if(!drag)return;const p=Math.max(22,Math.min(65,(drag.w+e.clientX-drag.x)/drag.total*100));workspace.style.setProperty('--split-left',p+'%')});
splitter.addEventListener('pointerup',()=>drag=null);splitter.addEventListener('pointercancel',()=>drag=null);
splitter.addEventListener('keydown',e=>{if(e.key==='ArrowLeft'||e.key==='ArrowRight'){const ratio=$('editor-pane').getBoundingClientRect().width/workspace.getBoundingClientRect().width*100;workspace.style.setProperty('--split-left',Math.max(22,Math.min(65,ratio+(e.key==='ArrowLeft'?-3:3)))+'%');e.preventDefault()}});
installDiagramTools(preview,native);
initTab();renderFolder();setSidebarMode(sidebarMode);updateSidebarButton();
// Recover only after the native confirmation. Each restored document retains
// its own recovery identifier. An unrelated tab never clears pending drafts.
async function initializeRecovery(){
  if(!native?.recoverDrafts&&!native?.recoverDraft)return;
  await fileTransaction(async()=>{
    const recovered=multiTabs?await native.recoverDrafts():[await native.recoverDraft()];
    const restored=Array.isArray(recovered)?recovered.filter(x=>x?.recovered).slice(0,MAX_TABS):[];
    if(!restored.length)return;
    const next=[];
    for(const item of restored){
      if(item.tabId&&next.some(t=>t.id===item.tabId))continue;
      const info=destinationMatches(next,item.path)?{...item,path:null,mtimeMs:null,conflict:true}:item;
      next.push(newTab(info));
    }
    if(!next.length)return;
    // A rare non-modal chooser may allow typing during recovery. Never reset
    // the active EditorState while the user has edited or is still composing.
    if(!isWelcome(session)||!captureActive()){
      if(next.length===MAX_TABS)next.pop();
      tabs=[session,...next];mountTabs();updateState();
      status(`已恢复 ${next.length} 个草稿（其他标签）；请核对后保存`);
      return;
    }
    tabs=next;session=null;mountTabs();activate(next.at(-1),{skipCapture:true,focus:false});
    status(next.length>1?`已恢复 ${next.length} 个草稿；请核对后保存`:session.conflict?'已恢复草稿，原文件已变化，请另存为':'已恢复未保存草稿，请检查并保存');
  });
}
async function initializeView(){
  if(!native?.getViewMode)return;
  const preferred=await shell.readViewMode();
  // A slow settings read must not steal a view the user chose while starting.
  if(viewSelectionEpoch===0&&preferred!==mode&&!editor.isInputPending?.())setMode(preferred,{persist:false});
}
void initializeView().then(initializeRecovery).finally(()=>{
  externalReady=true;
  if(multiTabs&&native?.drainExternalOpen){externalSignal=true;void drainExternalOpen();}
});
