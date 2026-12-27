'use strict';
const vscode = require('vscode');
const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs/promises');
const model = require('./sync-model.cjs');
const resources = require('./resource-policy.cjs');
const files = require('../vendor/main/file-utils.cjs');

const VIEW = 'mds.editor';
const DOC_EXT = new Set(['.md','.markdown','.mdown','.mkd','.mkdn']);
const MAX_QUEUE = 512;
const MAX_HTML_BYTES = 64*1024*1024;
const MAX_PNG_URL = 24*1024*1024;
const equal = (a,b) => a===b;
// The workspace extension host owns file URIs on its machine, including
// Remote SSH and WSL. Never interpret a client/virtual URI as a host path.
function isMarkdown(uri) {
  if (!uri || (uri.scheme!=='file'&&uri.scheme!=='untitled')) return false;
  if (uri.scheme==='file') return !uri.authority && DOC_EXT.has(path.extname(uri.fsPath).toLowerCase());
  return true;
}
const escape = value => String(value).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
// VS Code gives every content change, including undo/redo, a new version.
// Reuse one normalized host snapshot across validation, change and ack.
const documentCache = new WeakMap();
function documentText(doc) {
  const version=doc.version;
  const cached=documentCache.get(doc);
  if(cached && cached.version===version)return cached.text;
  const text=model.normalize(doc.getText());
  documentCache.set(doc,{version,text});
  return text;
}
function messageHtml(webview,extensionUri) {
  const nonce=crypto.randomBytes(24).toString('base64');
  const js=webview.asWebviewUri(vscode.Uri.joinPath(extensionUri,'dist','editor.js'));
  const css=webview.asWebviewUri(vscode.Uri.joinPath(extensionUri,'dist','editor.css'));
  const csp=[
    "default-src 'none'",
    "script-src 'nonce-"+nonce+"'",
    "style-src "+webview.cspSource+" 'unsafe-inline'",
    "img-src data:",
    "font-src data:",
    "media-src data:",
    "connect-src 'none'",
    "object-src 'none'",
    "worker-src 'none'",
    "frame-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
  return '<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="'+escape(csp)+'"><title>Markdown Studio</title><link rel="stylesheet" href="'+escape(css.toString())+'"></head><body>'+
   '<div id="mds-conflict" role="alert" hidden><strong>检测到其他编辑位置的修改。</strong> 当前本地内容未覆盖 VS Code 文档。<span id="mds-conflict-detail"></span><div><button id="mds-recover" type="button">保留本地副本并同步</button><button id="mds-copy-draft" type="button">复制本地原文</button></div></div>'+
   '<main id="mds-main"><div id="mds-editor" aria-label="Markdown 即时编辑器"></div><div id="mds-reading" tabindex="-1" aria-label="阅读视图" hidden><article id="mds-preview" class="reading-content" aria-label="阅读预览"></article></div></main>'+
   '<footer id="mds-footer"><div role="group" aria-label="视图"><button id="mds-mode-live" type="button" aria-pressed="true">即时</button><button id="mds-mode-source" type="button" aria-pressed="false">源码</button><button id="mds-mode-reading" type="button" aria-pressed="false">阅读</button></div><span id="mds-status" role="status" aria-live="polite">正在连接 VS Code 文档…</span><span id="mds-position"></span><button id="mds-export-html" type="button" title="在阅读模式导出离线 HTML" hidden>导出 HTML</button><button id="mds-save" type="button" title="保存 Markdown (Ctrl+S)">保存</button><button id="mds-refresh" type="button" title="重新加载当前文档资源">刷新资源</button></footer>'+
   '<script nonce="'+nonce+'" src="'+escape(js.toString())+'"></script></body></html>';
}
function hasOwn(obj,key) {return Object.prototype.hasOwnProperty.call(obj,key);}
function boundedString(value,max) {return typeof value==='string'&&value.length<=max;}
function isSaveUri(uri) {
  return uri?.scheme==='file'&&!uri.authority&&path.isAbsolute(uri.fsPath)&&!/^[/\\]{2}/.test(uri.fsPath);
}
function safeName(s,fallback,ext) {
  if(typeof s!=='string'||s.length>255||/[<>:"/\\|?*\x00-\x1f]/.test(s)||/^[. ]|[. ]$/.test(s)||/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(s))return fallback;
  if(ext&&path.extname(s).toLowerCase()!==ext)return fallback;
  return s;
}
function htmlBytes(html) {
  if(typeof html!=='string'||html.length>MAX_HTML_BYTES||Buffer.byteLength(html,'utf8')>MAX_HTML_BYTES||
    !html.startsWith('<!doctype html>\n<html')||
    !html.slice(0,4096).includes("<head><meta charset=\"UTF-8\"><meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; object-src 'none'; media-src data:; frame-src 'none'; base-uri 'none'; form-action 'none';\">")||
    /<(?:script|iframe|frame|frameset|object|embed|applet|portal|base|form)\b/i.test(html)||html.includes('\0'))throw Error('HTML 超限或未通过离线导出校验。');
  return Buffer.from(html,'utf8');
}
function pngBytes(url) {
  if(!boundedString(url,MAX_PNG_URL)||!/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(url))throw Error('无效的 PNG。');
  const bytes=Buffer.from(url.slice('data:image/png;base64,'.length),'base64');
  if(!files.validImageBytes(bytes,'image/png'))throw Error('无效的 PNG。');
  return bytes;
}
async function saveBytes(document,name,bytes,extensions,guard=()=>true) {
  if(!guard())throw Error('文档已变化，请重新执行。');
  const ext=path.extname(name).toLowerCase();
  if(!extensions.has(ext))throw Error('不能保存该类型。');
  const suggestion=document.uri.scheme==='file'&&!document.uri.authority?
    vscode.Uri.file(path.join(path.dirname(document.uri.fsPath),name)):undefined;
  const selected=await vscode.window.showSaveDialog({
    defaultUri:suggestion, saveLabel:'保存', filters:{'文件':[ext.slice(1)]},
  });
  if(!selected)return false;
  if(!guard())throw Error('文档已变化，请重新执行。');
  if(!isSaveUri(selected)||!extensions.has(path.extname(selected.fsPath).toLowerCase()))throw Error('请选择本机相应类型的文件。');
  // A Markdown attachment must never overwrite any open text document.
  if(vscode.workspace.textDocuments.some(doc=>doc.uri.scheme==='file'&&files.fileKey(doc.uri.fsPath)===files.fileKey(selected.fsPath)))throw Error('目标是已打开的文档，请选择其他文件。');
  const dest=await files.destinationInfo(selected.fsPath,extensions);
  if(dest.stat) {
    const choice=await vscode.window.showWarningMessage('目标文件已存在。覆盖它？',{modal:true},'覆盖');
    if(choice!=='覆盖')return false;
  }
  await files.atomicWrite(dest.path,bytes,{exists:!!dest.stat,mode:dest.stat?.mode,beforeCommit:()=>guard()&&files.destinationUnchanged(dest)});
  return true;
}

class DocumentController {
  constructor(doc, context, onEmpty) {
    this.doc=doc;this.context=context;this.onEmpty=onEmpty;
    this.panels=new Set();this.queue=Promise.resolve();this.queued=0;
    this.applying=null;this.externalEpoch=0;this.assetBusy=0;
    this.referencesVersion=-1;this.allowlist=null;
    this.scope=resources.createResourceScope(doc.uri).catch(()=>null);
  }
  enqueue(work) {
    this.queued++;
    this.queue=this.queue.then(work,work).catch(()=>{}).finally(()=>this.queued--);
    return this.queue;
  }
  send(s,message) {
    if(s.closed||!s.client)return;
    void s.panel.webview.postMessage({...message,epoch:s.epoch,clientId:s.client}).then(()=>{},()=>{});
  }
  snapshot(s,force=false) {
    const text=documentText(this.doc),version=this.doc.version;
    if(!model.validateText(text)){
      this.send(s,{type:'fatal',message:'文档过大或含无效字符。请使用 VS Code 文本编辑器。'});
      s.conflict=true;return;
    }
    s.snapshots.set(version,text);
    while(s.snapshots.size>3)s.snapshots.delete(s.snapshots.keys().next().value);
    if(force){
      s.receivedSeq=0;s.acceptedSeq=0;s.acceptedVersion=version;s.floorVersion=version;
      s.shadowText=text;s.conflict=false;s.recovered=false;s.recoveryDoc=null;
      s.snapshots.clear();s.snapshots.set(version,text);
    }
    this.send(s,{type:'snapshot',force,version,text,acceptedSeq:s.acceptedSeq,dirty:this.doc.isDirty,name:path.basename(this.doc.uri.fsPath||this.doc.uri.path||'Untitled.md')});
  }
  changed(event) {
    if(event.document!==this.doc)return;
    // onDidChange can fire for dirty state alone; do not create an edit epoch.
    if(!event.contentChanges.length){
      for(const s of this.panels)this.send(s,{type:'dirty',dirty:this.doc.isDirty,version:this.doc.version});
      return;
    }
    this.referencesVersion=-1;
    const op=this.applying;
    const own=op&&this.doc.version>op.beforeVersion&&documentText(this.doc)===op.expected;
    if(!own)this.externalEpoch++;
    for(const s of this.panels){
      if(own&&s===op.session)continue;
      s.floorVersion=this.doc.version;
      this.snapshot(s);
    }
  }
  conflict(s,reason) {
    s.conflict=true;
    this.send(s,{type:'conflict',message:reason,version:this.doc.version,acceptedSeq:s.acceptedSeq});
  }
  async recover(s, show) {
    // Keep the user's unsynchronized Markdown in VS Code's own untitled text
    // model. No temporary disk file, no workspace settings, no overwrite.
    if(s.recovered)return true;
    if(!model.validateText(s.shadowText))return false;
    const current=!this.doc.isClosed?documentText(this.doc):null;
    if(s.shadowText!==current){
      const draft=s.recoveryDoc?.text===s.shadowText?s.recoveryDoc.document:await vscode.workspace.openTextDocument({language:'markdown',content:s.shadowText});
      s.recoveryDoc={text:s.shadowText,document:draft};
      if(show)await vscode.window.showTextDocument(draft,{viewColumn:vscode.ViewColumn.Beside,preserveFocus:false,preview:false});
      else await vscode.window.showTextDocument(draft,{viewColumn:vscode.ViewColumn.Active,preserveFocus:false,preview:false});
      s.recovered=true;
    }else{s.recovered=true;}
    return true;
  }
  async edit(s,msg) {
    if(!model.isSafeRevision(msg.seq)||!model.isSafeRevision(msg.baseVersion)||msg.seq!==s.receivedSeq+1){
      this.conflict(s,'编辑序列未对齐。');return;
    }
    const before=s.shadowText;
    let next;
    try{next=model.applyPatch(before,msg.patch);}catch{this.conflict(s,'本次编辑无法验证。');return;}
    s.receivedSeq=msg.seq;s.shadowText=next;s.recovered=false;
    // Continue reconstructing this client's draft after a conflict, but never
    // apply an unacknowledged patch to a different TextDocument version.
    if(s.conflict)return;
    if(this.doc.isClosed||msg.baseVersion<s.floorVersion||msg.baseVersion>s.acceptedVersion||
       s.acceptedVersion!==this.doc.version||s.acceptedSeq!==msg.seq-1||!equal(documentText(this.doc),before)){
      this.conflict(s,'VS Code 文档版本已变化，已保留本地内容。');return;
    }
    if(next===before){
      s.acceptedSeq=msg.seq;this.send(s,{type:'ack',seq:msg.seq,version:this.doc.version,dirty:this.doc.isDirty});return;
    }
    const a=model.positionAtLF(before,msg.patch.from), b=model.positionAtLF(before,msg.patch.to);
    const edit=new vscode.WorkspaceEdit();
    const eol=this.doc.eol===vscode.EndOfLine.CRLF?'\r\n':'\n';
    edit.replace(this.doc.uri,new vscode.Range(a.line,a.character,b.line,b.character),msg.patch.insert.replace(/\n/g,eol));
    const version=this.doc.version,external=this.externalEpoch;
    this.applying={session:s,beforeVersion:version,expected:next};
    let ok=false;
    try{
      // No await between validating live document and invoking WorkspaceEdit.
      // VS Code adds open text-model version to its bulk edit internally.
      ok=await vscode.workspace.applyEdit(edit);
    }catch{}finally{this.applying=null;}
    if(!ok||this.doc.isClosed||documentText(this.doc)!==next||this.doc.version<=version||this.externalEpoch!==external){
      this.conflict(s,'VS Code 未确认此编辑；本地内容已保留。');return;
    }
    s.acceptedSeq=msg.seq;s.acceptedVersion=this.doc.version;
    this.send(s,{type:'ack',seq:msg.seq,version:this.doc.version,dirty:this.doc.isDirty});
  }
  async synchronized(s,msg) {
    if(s.conflict||msg.seq!==s.receivedSeq||s.receivedSeq!==s.acceptedSeq||!s.snapshots.has(msg.version))return;
    const text=s.snapshots.get(msg.version);
    s.shadowText=text;s.acceptedVersion=msg.version;
    // floorVersion remains the latest external change, even if an older
    // snapshot was in flight when another change arrived.
    s.floorVersion=Math.max(s.floorVersion,msg.version);
    for(const v of s.snapshots.keys())if(v<msg.version)s.snapshots.delete(v);
  }
  async action(s,msg) {
    if(s.conflict||!model.isSafeRevision(msg.seq)||msg.seq!==s.acceptedSeq||s.receivedSeq!==s.acceptedSeq||
       this.doc.isClosed||documentText(this.doc)!==s.shadowText||this.doc.version!==s.acceptedVersion){
      this.send(s,{type:'actionResult',action:msg.action,ok:false,message:'尚有未同步编辑，请先处理。'});return;
    }
    let ok=false;
    try{
      if(msg.action==='save')ok=await this.doc.save();
      else if((msg.action==='undo'||msg.action==='redo')&&s.panel.active){
        // Native VS Code history is the only committed history; the active
        // TextDocument-backed custom editor receives the native undo event.
        await vscode.commands.executeCommand(msg.action);ok=true;
      }
    }catch{}
    this.send(s,{type:'actionResult',action:msg.action,ok,dirty:this.doc.isDirty,message:ok?undefined:'操作未完成，请使用 VS Code 原生命令。'});
  }
  async request(s,msg) {
    const epoch=s.epoch,client=s.client;
    const still=()=>!s.closed&&!s.conflict&&s.client===client&&s.epoch===epoch;
    const reply=(ok,value)=>{if(still())this.send(s,{type:'response',id:msg.id,ok,value});};
    if(!model.isSafeRevision(msg.id)||!still()||msg.epoch!==epoch||msg.clientId!==client)return reply(false,null);
    if(msg.version!==this.doc.version||msg.seq!==s.acceptedSeq||s.receivedSeq!==s.acceptedSeq||documentText(this.doc)!==s.shadowText)return reply(false,null);
    const requestedVersion=this.doc.version;
    const guard=()=>still()&&this.doc.version===requestedVersion;
    const method=msg.method;
    if(method==='asset'){
      // Wait only for the preceding text edit chain. Never block typing on
      // a disk read and never obtain a path from a document other than this.
      const version=this.doc.version;
      if(this.assetBusy>=3)return reply(true,null);
      this.assetBusy++;
      try{
        const scope=await this.scope;
        if(!scope||s.closed||version!==this.doc.version)return reply(true,null);
        if(this.referencesVersion!==version){
          this.allowlist=resources.references(documentText(this.doc));this.referencesVersion=version;
        }
        const answer=await resources.readResource(scope,{kind:msg.kind,relativePath:msg.relativePath},this.allowlist);
        return reply(true,!s.closed&&!s.conflict&&version===this.doc.version?answer:null);
      }catch{return reply(true,null);}finally{this.assetBusy--;}
    }
    if(!s.panel.active||s.actionBusy)return reply(false,null);
    s.actionBusy=true;
    try{
      if(method==='copySvg'){
        if(!boundedString(msg.text,2_500_000)||!/^<svg[\s>]/i.test(msg.text.trim()))throw Error('无效图形。');
        await vscode.env.clipboard.writeText(msg.text);return reply(true,true);
      }
      if(method==='savePng')return reply(true,await saveBytes(this.doc,'diagram.png',pngBytes(msg.dataUrl),new Set(['.png']),guard));
      if(method==='exportHtml')return reply(true,await saveBytes(this.doc,safeName(msg.name,'Markdown.html','.html'),htmlBytes(msg.html),new Set(['.html']),guard));
      if(method==='saveAttachment'){
        const version=this.doc.version,scope=await this.scope;
        if(!scope||s.closed||version!==this.doc.version)return reply(false,null);
        const item=await resources.readAttachmentBytes(scope,{kind:'attachment',relativePath:msg.relativePath},resources.references(documentText(this.doc)));
        if(!item||s.closed||s.conflict||version!==this.doc.version)return reply(false,null);
        return reply(true,await saveBytes(this.doc,safeName(item.name,'attachment'+path.extname(item.name)),item.bytes,new Set([path.extname(item.name).toLowerCase()]),guard));
      }
      return reply(false,null);
    }catch(err){reply(false,String(err?.message||'操作失败').slice(0,180));}
    finally{s.actionBusy=false;}
  }
  receive(s,msg) {
    if(s.closed||!msg||typeof msg!=='object'||!boundedString(msg.clientId,64)||!/^[a-f0-9-]{16,64}$/i.test(msg.clientId))return;
    if(msg.type==='ready'){
      this.enqueue(async()=>{
        // A reload is not allowed to silently discard an unsynchronized draft.
        if(s.client&&s.conflict)await this.recover(s,true);
        if(s.closed)return;
        s.client=msg.clientId;s.epoch++;this.snapshot(s,true);
      });return;
    }
    if(msg.clientId!==s.client||msg.epoch!==s.epoch)return;
    if(this.queued>=MAX_QUEUE&&msg.type!=='draft'&&msg.type!=='localConflict'&&msg.type!=='recover'&&msg.type!=='copyDraft'){
      this.conflict(s,'编辑请求过多，已暂停同步以避免丢失文本。');return;
    }
    if(msg.type==='request'){
      if(s.assetDispatch>=6){this.send(s,{type:'response',id:msg.id,ok:true,value:null});return;}
      s.assetDispatch++;
      // Capture the existing queue; this request does not lengthen it.
      void this.queue.then(()=>this.request(s,msg)).catch(()=>{}).finally(()=>s.assetDispatch--);return;
    }
    const epoch=s.epoch;
    this.enqueue(async()=>{
      if(epoch!==s.epoch)return;
      if(msg.type==='edit')await this.edit(s,msg);
      else if(msg.type==='synced')await this.synchronized(s,msg);
      else if(msg.type==='action')await this.action(s,msg);
      else if(msg.type==='localConflict'){s.conflict=true;}
      else if(msg.type==='draft'&&model.validateText(msg.text)){
        // Explicit local validation/IME conflict may precede a host-detected
        // version conflict. Keep a bounded draft, never write it automatically.
        s.conflict=true;s.shadowText=msg.text;s.recovered=false;
      }else if(msg.type==='copyDraft'&&s.conflict&&s.panel.active&&model.validateText(msg.text)){
        s.shadowText=msg.text;await vscode.env.clipboard.writeText(msg.text);this.send(s,{type:'actionResult',action:'copyDraft',ok:true});
      }else if(msg.type==='recover'){
        if(!s.conflict||!s.panel.active||!model.validateText(msg.text)){
          this.send(s,{type:'actionResult',action:'recover',ok:false,message:'请返回当前编辑器并重试。'});return;
        }
        s.shadowText=msg.text;
        try{
          if(await this.recover(s,true)&&!s.closed){s.epoch++;this.snapshot(s,true);}
          else this.send(s,{type:'actionResult',action:'recover',ok:false,message:'本地副本尚未保留，请重试。'});
        }catch{this.send(s,{type:'actionResult',action:'recover',ok:false,message:'本地副本未打开，请重试或复制原文。'});}
      }
    });
  }
  attach(panel) {
    const s={panel,client:null,epoch:0,closed:false,snapshots:new Map(),shadowText:'',receivedSeq:0,acceptedSeq:0,acceptedVersion:0,floorVersion:0,conflict:false,recovered:false,assetDispatch:0,actionBusy:false};
    this.panels.add(s);
    panel.webview.options={enableScripts:true,enableCommandUris:false,localResourceRoots:[vscode.Uri.joinPath(this.context.extensionUri,'dist')]};
    const receiver=panel.webview.onDidReceiveMessage(msg=>this.receive(s,msg));
    panel.onDidDispose(()=>{
      s.closed=true;receiver.dispose();
      // Already received edits must still commit or recover; do not cancel
      // them simply because the WebviewPanel was disposed.
      this.enqueue(async()=>{
        try{if(s.conflict||s.receivedSeq!==s.acceptedSeq)await this.recover(s,false);}
        finally{this.panels.delete(s);if(!this.panels.size)this.onEmpty();}
      });
    });
    panel.webview.html=messageHtml(panel.webview,this.context.extensionUri);
  }
}
function activate(context){
  const controllers=new Map();
  const provider={
    resolveCustomTextEditor(document,panel){
      const key=document.uri.toString();
      if(!isMarkdown(document.uri)){
        panel.webview.html='<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src \'none\'"><p>请打开当前工作区所在系统中的 Markdown 文件。</p>';return;
      }
      let controller=controllers.get(key);
      if(!controller){
        controller=new DocumentController(document,context,()=>{if(controllers.get(key)===controller)controllers.delete(key);});
        controllers.set(key,controller);
      }
      controller.attach(panel);
    },
  };
  context.subscriptions.push(vscode.window.registerCustomEditorProvider(VIEW,provider,{supportsMultipleEditorsPerDocument:false,webviewOptions:{retainContextWhenHidden:true}}));
  context.subscriptions.push(vscode.workspace.onDidChangeTextDocument(e=>controllers.get(e.document.uri.toString())?.changed(e)));
  context.subscriptions.push(vscode.workspace.onDidSaveTextDocument(doc=>{
    const c=controllers.get(doc.uri.toString());if(c)for(const s of c.panels)c.send(s,{type:'dirty',dirty:doc.isDirty,version:doc.version});
  }));
  const open=column=>async uri=>{
    const target=uri instanceof vscode.Uri?uri:vscode.window.activeTextEditor?.document.uri;
    if(!isMarkdown(target)||(target.scheme==='untitled'&&vscode.window.activeTextEditor?.document.languageId!=='markdown')){
      void vscode.window.showInformationMessage('请先打开当前工作区中的 Markdown 文档。');return;
    }
    await vscode.commands.executeCommand('vscode.openWith',target,VIEW,column);
  };
  context.subscriptions.push(vscode.commands.registerCommand('mds.editor.open',open(vscode.ViewColumn.Active)));
  context.subscriptions.push(vscode.commands.registerCommand('mds.editor.openBeside',open(vscode.ViewColumn.Beside)));
}
function deactivate(){}
module.exports={activate,deactivate};
