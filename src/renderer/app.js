import './app.css';
import {createEditor} from './editor.js';
import {renderMarkdown} from './preview.js';
import {exportDocument} from './export.js';
import {installDiagramTools} from './diagram-tools.js';

const native=window.markdownNative;
const $=id=>document.getElementById(id);
const preview=$('preview'), outline=$('outline'), workspace=$('workspace');
const initialText=`# Markdown Studio

一款离线 Markdown 编辑器，尽量让文档本身成为视觉焦点。

## 编辑与阅读

使用上方的 **源码、双栏、阅读** 切换工作区。每次保存的都是 Markdown 原文。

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
let session={path:null,name:'未命名.md',text:initialText,base:initialText,bom:false,eol:'LF',encoding:'utf8',mtimeMs:null};
let mode='split', timer=null, revision=0, renderedRevision=-1, renderPromise=Promise.resolve(), busy=false;
const normalize=s=>String(s??'').replace(/\r\n?/g,'\n');
const isDirty=()=>session.text!==session.base;
function status(text,error=false){$('status').textContent=text;$('status').dataset.error=String(error)}
function updateState(){const dirty=isDirty();$('file-name').textContent=session.name;$('dirty-dot').hidden=!dirty;$('word-count').textContent=`${session.text.length.toLocaleString()} 字符`;$('encoding').textContent=`${String(session.encoding||'utf8').toUpperCase().replace('UTF8','UTF-8')}${session.bom?' BOM':''} · ${session.eol||'LF'}`;document.title=`${session.name}${dirty?' *':''} — Markdown Studio`;Promise.resolve(native?.setDocumentState?.({name:session.name,dirty})).catch(()=>{});}
function makeOutline(items){outline.replaceChildren();if(!items?.length){let p=document.createElement('div');p.className='outline-empty';p.textContent='暂无标题';outline.append(p);return}for(const item of items){let b=document.createElement('button');b.type='button';b.className=`outline-item level-${Math.min(6,Math.max(1,item.level))}`;b.textContent=item.text;b.title=item.text;b.onclick=()=>{if(mode!=='editor'){const h=preview.querySelector('#'+CSS.escape(item.id));h?.scrollIntoView({block:'start',behavior:'smooth'})}if(mode!=='reading'&&item.line)editor.gotoLine(item.line)};outline.append(b)}}
const editor=createEditor($('editor'),{onChange(text){session.text=text;updateState();scheduleRender()},onSelectionChange(line,column){$('position').textContent=`Ln ${line}, Col ${column}`}});
function scheduleRender(){revision++; clearTimeout(timer); status('正在渲染…');const current=revision;timer=setTimeout(()=>runRender(current),180)}
async function runRender(r=revision){clearTimeout(timer);if(r!==revision)return;const text=session.text;const prevTop=$('preview-scroll').scrollTop;renderPromise=Promise.resolve(renderMarkdown(text,preview,{isCurrent:()=>r===revision,resolveAsset:async relativePath=>{if(!session.path||!native?.readAsset)return null;try{return await native.readAsset({docPath:session.path,relativePath})}catch{return null}}})).then(result=>{if(r!==revision)return;renderedRevision=r;makeOutline(result?.outline||[]);$('preview-scroll').scrollTop=prevTop;const n=result?.errors?.length||0;status(n?`预览完成 · ${n} 个渲染问题`:isDirty()?'已修改，尚未保存':'就绪',n>0)}).catch(e=>{if(r===revision)status('渲染失败：'+String(e?.message||e),true)});await renderPromise}
async function ensureRendered(){if(renderedRevision!==revision)await runRender(revision);else await renderPromise;if(renderedRevision!==revision)throw new Error('预览尚未完成')}
async function discardOkay(){return !isDirty() || await native.confirmDiscard()}
function loadSession(info){session={path:info.path||null,name:info.name||'未命名.md',text:normalize(info.text),base:normalize(info.text),bom:!!info.bom,eol:info.eol||'LF',encoding:info.encoding||'utf8',mtimeMs:info.mtimeMs??null};editor.setText(session.text);updateState();revision++;runRender(revision);status('已打开 '+session.name)}
async function newFile(){if(!await discardOkay())return;loadSession({name:'未命名.md',text:'',bom:false,eol:'LF'});editor.focus()}
async function openFile(){if(!await discardOkay())return;const result=await native.openFile();if(result?.path){loadSession(result);status('已打开 '+session.name)}}
async function saveFile(saveAs=false){if(!saveAs&&session.path&&!isDirty()){status('文档尚未修改');return;}const text=session.text;const payload={path:session.path,sourcePath:session.path,text,bom:session.bom,eol:session.eol,encoding:session.encoding,mtimeMs:session.mtimeMs,suggestedName:session.name};const result=(saveAs||!session.path)?await native.saveAs(payload):await native.saveFile(payload);if(result?.conflict){status('文件已被外部修改，请使用另存为保留当前编辑；未覆盖原文件。',true);return}if(result?.path){session.path=result.path;session.name=result.name||session.name;session.mtimeMs=result.mtimeMs??session.mtimeMs;session.base=text;session.bom=result.bom??session.bom;session.eol=result.eol||session.eol;session.encoding=result.encoding||session.encoding;updateState();status('已保存 '+session.name)}}
function setMode(m){if(!['editor','split','reading'].includes(m))return;mode=m;workspace.dataset.mode=m;workspace.classList.remove('mode-editor','mode-split','mode-reading');workspace.classList.add('mode-'+m);document.querySelectorAll('[data-mode]').forEach(el=>{if(el.tagName==='BUTTON')el.setAttribute('aria-pressed',String(el.dataset.mode===m))});if(m!=='editor'&&renderedRevision!==revision)runRender(revision);if(m!=='reading')editor.focus();$('format-tools').style.opacity=m==='reading'?'.45':'1';$('format-tools').querySelectorAll('button').forEach(b=>b.disabled=m==='reading')}
let cleanupDiagram=installDiagramTools(preview,native);
async function exportFile(format){await ensureRendered();const path=await exportDocument({container:preview,title:session.name.replace(/\.(md|markdown)$/i,''),format,native,cssText:window.__MDS_EXPORT_CSS__||''});if(path)status('已导出 '+path)}
const actions={new:newFile,open:openFile,save:()=>saveFile(false),saveAs:()=>saveFile(true),undo:()=>editor.undo(),redo:()=>editor.redo(),find:()=>{if(mode==='reading')setMode('split');editor.find()},exportHtml:()=>exportFile('html'),exportPdf:()=>exportFile('pdf'),editor:()=>setMode('editor'),split:()=>setMode('split'),reading:()=>setMode('reading')};
async function action(name){if(!actions[name])return;if(busy&&['open','new','save','saveAs','exportHtml','exportPdf'].includes(name))return;const fileAction=['open','new','save','saveAs','exportHtml','exportPdf'].includes(name);try{if(fileAction)busy=true;await actions[name]()}catch(e){status(String(e?.message||e),true)}finally{if(fileAction)busy=false}}
document.addEventListener('click',e=>{const el=e.target.closest('button');if(!el)return;if(el.dataset.action)action(el.dataset.action);if(el.dataset.mode)setMode(el.dataset.mode);if(el.dataset.format){editor.insertMarkdown(el.dataset.format);editor.focus()}});
$('outline-toggle').onclick=()=>workspace.classList.toggle('outline-hidden');
native?.onMenuAction?.(action);
const splitter=$('splitter');let drag=null;
splitter.addEventListener('pointerdown',e=>{drag={x:e.clientX,w:$('editor-pane').getBoundingClientRect().width,total:workspace.getBoundingClientRect().width};splitter.setPointerCapture(e.pointerId)});
splitter.addEventListener('pointermove',e=>{if(!drag)return;const p=Math.max(22,Math.min(65,(drag.w+e.clientX-drag.x)/drag.total*100));workspace.style.setProperty('--split-left',p+'%')});splitter.addEventListener('pointerup',()=>drag=null);splitter.addEventListener('pointercancel',()=>drag=null);
splitter.addEventListener('keydown',e=>{if(e.key==='ArrowLeft'||e.key==='ArrowRight'){const ratio=$('editor-pane').getBoundingClientRect().width/workspace.getBoundingClientRect().width*100;workspace.style.setProperty('--split-left',Math.max(22,Math.min(65,ratio+(e.key==='ArrowLeft'?-3:3)))+'%');e.preventDefault()}});
editor.setText(initialText);updateState();runRender(0);
