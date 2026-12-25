
'use strict';
// These tests exercise the production provider entry point with deterministic
// VS Code-shaped events/WorkspaceEdit races. Real extension-host QA is separate.
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const {normalize,diff} = require('../src/sync-model.cjs');

function signal() {
  const listeners = new Set();
  return {
    event(fn) { listeners.add(fn); return {dispose(){listeners.delete(fn)}}; },
    fire(value) { for(const fn of [...listeners]) fn(value); }
  };
}
function deferred() {
  let resolve;
  const promise = new Promise(r=>resolve=r);
  return {promise,resolve};
}
async function until(predicate,description='expected asynchronous event') {
  const end=Date.now()+3000;
  while(Date.now()<end){
    const value=predicate();
    if(value)return value;
    await new Promise(r=>setTimeout(r,2));
  }
  throw Error('Timed out waiting for '+description);
}
function createHost(initial,{eol=2}={}) {
  const didChange=signal(),didSave=signal(),drafts=[],shown=[],commands=new Map(),clipboard=[];
  let provider,options,applyHook,showHook,applyCalls=0;
  class Uri {
    constructor(scheme,fsPath){this.scheme=scheme;this.fsPath=fsPath;this.path=fsPath;this.authority='';this.query='';this.fragment=''}
    static file(f){return new Uri('file',f)}
    static joinPath(uri,...parts){return this.file(path.join(uri.fsPath,...parts))}
    toString(){return this.scheme+':'+this.fsPath}
  }
  class Range {
    constructor(line,character,endLine,endCharacter){this.start={line,character};this.end={line:endLine,character:endCharacter}}
  }
  class WorkspaceEdit {
    entries=[];
    replace(uri,range,insert){this.entries.push({uri,range,insert})}
  }
  const history=[],redo=[];
  const doc={
    uri:Uri.file(path.resolve('/__mds_provider_synthetic__/test.md')),
    text:initial,version:1,isDirty:false,isClosed:false,eol,languageId:'markdown',saved:initial,
    getText(){return this.text},
    async save(){this.saved=this.text;this.isDirty=false;didSave.fire(this);didChange.fire({document:this,contentChanges:[]});return true;}
  };
  function change(next,{record=true}={}) {
    if(next===doc.text)return;
    if(record){history.push(doc.text);redo.length=0}
    doc.text=next;doc.version++;doc.isDirty=doc.text!==doc.saved;
    didChange.fire({document:doc,contentChanges:[{text:next}]});
  }
  function offset(position) {
    const rows=doc.text.split(eol===2?'\r\n':'\n');
    assert(position.line>=0&&position.line<rows.length, 'valid VS Code line');
    assert(position.character>=0&&position.character<=rows[position.line].length,'valid UTF-16 character offset');
    let amount=position.character;
    for(let i=0;i<position.line;++i)amount+=rows[i].length+(eol===2?2:1);
    return amount;
  }
  const vscode={
    Uri,Range,WorkspaceEdit,EndOfLine:{LF:1,CRLF:2},ViewColumn:{Active:-1,Beside:-2},
    workspace:{
      textDocuments:[doc],
      onDidChangeTextDocument:didChange.event, onDidSaveTextDocument:didSave.event,
      async applyEdit(edit){
        ++applyCalls;
        assert.equal(edit.entries.length,1,'one minimal replacement');
        const entry=edit.entries[0];assert.equal(entry.uri.toString(),doc.uri.toString(),'only opened document');
        const beforeVersion=doc.version,from=offset(entry.range.start),to=offset(entry.range.end);
        const next=doc.text.slice(0,from)+entry.insert+doc.text.slice(to);
        const commit=()=>{
          // Model VS Code's open-document version guard.
          if(doc.isClosed||doc.version!==beforeVersion)return false;
          change(next);return true;
        };
        return applyHook?await applyHook({commit,next,entry,version:beforeVersion}):commit();
      },
      async openTextDocument({content,language}){
        assert.equal(language,'markdown');
        const draft={getText:()=>content,uri:new Uri('untitled','draft'+drafts.length),isDirty:true};
        drafts.push(draft);return draft;
      },
    },
    window:{
      registerCustomEditorProvider(id,p,o){assert.equal(id,'mds.editor');provider=p;options=o;return {dispose(){}}},
      async showTextDocument(draft){if(showHook)await showHook(draft);shown.push(draft);return {document:draft}},
      showInformationMessage(){return Promise.resolve()},
    },
    env:{clipboard:{async writeText(text){clipboard.push(text)}}},
    commands:{
      registerCommand(name,fn){commands.set(name,fn);return {dispose(){}}},
      async executeCommand(name,...args){
        if(name==='undo'&&history.length){redo.push(doc.text);change(history.pop(),{record:false});return}
        if(name==='redo'&&redo.length){history.push(doc.text);change(redo.pop(),{record:false});return}
        if(commands.has(name))return commands.get(name)(...args);
      }
    }
  };
  const entry=require.resolve('../src/extension.cjs');
  delete require.cache[entry];
  const load=Module._load;
  Module._load=function(id,...args){return id==='vscode'?vscode:load.call(this,id,...args)};
  let extension;
  try{extension=require(entry)}finally{Module._load=load}
  extension.activate({extensionUri:Uri.file(path.resolve(__dirname,'..')),subscriptions:[]});
  let seq=0;
  function createPanel(){
    const messages=[],toHost=signal(),closed=signal();
    const p={active:true,webview:{
      cspSource:'vscode-webview://synthetic',asWebviewUri:uri=>uri,
      onDidReceiveMessage:toHost.event,
      async postMessage(msg){messages.push(msg);return true;}
    },onDidDispose:closed.event};
    provider.resolveCustomTextEditor(doc,p);
    const clientId=(++seq).toString(16).padStart(32,'0');
    const send=(payload)=>{
      const latest=messages.findLast(m=>m.type==='snapshot');
      toHost.fire({clientId,epoch:latest?.epoch??0,...payload});
    };
    send({type:'ready'});
    return {p,messages,send,close(){closed.fire()},latest(type){return messages.findLast(m=>m.type===type)}};
  }
  return {doc,commands,options,createPanel,change,drafts,shown,clipboard,
    get applyCalls(){return applyCalls},set applyHook(value){applyHook=value},set showHook(value){showHook=value}};
}
const edit=(panel,seq,baseVersion,before,after)=>panel.send({type:'edit',seq,baseVersion,patch:diff(normalize(before),normalize(after))});
async function ready(h) {
  const p=h.createPanel();
  await until(()=>p.latest('snapshot'),'ready snapshot');
  return p;
}

test('registered optional custom text provider: rapid queued minimal edits retain CRLF and Unicode, save after chain',async()=>{
  const source='# 标题\r\n\r\nA😀B\r\n\r\n```cpp\r\n  int x = 1;\r\n```\r\n';
  const h=createHost(source);
  assert.equal(h.options.supportsMultipleEditorsPerDocument,false);
  const p=await ready(h);
  assert.equal(p.latest('snapshot').text,normalize(source));
  assert.equal(p.p.webview.options.enableCommandUris,false);
  assert.deepEqual(p.p.webview.options.localResourceRoots.map(u=>path.basename(u.fsPath)),['dist']);
  assert.match(p.p.webview.html,/connect-src &#39;none&#39;/);
  assert.match(p.p.webview.html,/nonce="/);
  const started=deferred(),release=deferred();
  h.applyHook=async op=>{if(h.applyCalls===1){started.resolve(op);await release.promise}return op.commit()};
  const first=source.replace('😀','😁'),second=first.replace('int x = 1','int x = 2');
  edit(p,1,1,source,first);
  edit(p,2,1,first,second);
  p.send({type:'action',action:'save',seq:2});
  const op=await started.promise;
  assert.deepEqual(op.entry.range.start,{line:2,character:1});
  assert.deepEqual(op.entry.range.end,{line:2,character:3});
  assert.equal(h.doc.text,source);
  release.resolve();
  await until(()=>p.latest('actionResult')?.action==='save','save after rapid edit chain');
  assert.equal(p.latest('actionResult').ok,true);
  assert.equal(h.doc.text,second);
  assert.equal(h.doc.saved,second);
  assert.equal(h.doc.version,3);
  assert.equal(h.doc.isDirty,false);
  assert.equal(h.applyCalls,2);
  assert.deepEqual(p.messages.filter(m=>m.type==='ack').map(m=>[m.seq,m.version]),[[1,2],[2,3]]);
  assert.equal(p.latest('conflict'),undefined);
  p.close();
});

test('native undo/redo events synchronize once; subsequent edit accepted at synchronized version',async()=>{
  const h=createHost('Alpha\r\n😀\r\n');
  const p=await ready(h);
  edit(p,1,1,h.doc.text,'Beta\r\n😀\r\n');
  await until(()=>p.latest('ack')?.seq===1);
  p.send({type:'action',action:'undo',seq:1});
  const undoSnap=await until(()=>p.latest('snapshot')?.version===3&&p.latest('snapshot'));
  assert.equal(undoSnap.text,'Alpha\n😀\n');
  p.send({type:'synced',seq:1,version:undoSnap.version});
  p.send({type:'action',action:'redo',seq:1});
  const redoSnap=await until(()=>p.latest('snapshot')?.version===4&&p.latest('snapshot'));
  assert.equal(redoSnap.text,'Beta\n😀\n');
  p.send({type:'synced',seq:1,version:redoSnap.version});
  edit(p,2,redoSnap.version,h.doc.text,'Beta\r\n你好😀\r\n');
  await until(()=>p.latest('ack')?.seq===2);
  assert.equal(h.doc.text,'Beta\r\n你好😀\r\n');
  assert.equal(h.applyCalls,2,'external history is not replayed as a new outgoing edit');
  p.close();
});

test('external change while queued edit applies never overwrites source; exact local chain recovered',async()=>{
  const source='Alpha\r\n😀\r\n';
  const h=createHost(source);
  const p=await ready(h);
  const started=deferred(),release=deferred();
  h.applyHook=async op=>{started.resolve();await release.promise;return op.commit()};
  const first='Alpha LOCAL\r\n😀\r\n',second='Alpha LOCAL\r\n修改😀\r\n';
  edit(p,1,1,source,first);
  edit(p,2,1,first,second);
  await started.promise;
  const external='EXTERNAL\r\n😀\r\n';
  h.change(external);
  release.resolve();
  await until(()=>p.latest('conflict'),'stale first edit conflict');
  p.send({type:'recover',text:normalize(second)});
  await until(()=>p.latest('snapshot')?.force&&p.latest('snapshot')?.epoch===2,'explicit recovery and resync');
  assert.equal(h.doc.text,external);
  assert.equal(h.applyCalls,1);
  assert.equal(h.drafts.length,1);
  assert.equal(h.drafts[0].getText(),normalize(second));
  assert.equal(h.shown.length,1);
  assert.equal(p.latest('snapshot').text,normalize(external));
  assert.equal(p.latest('snapshot').acceptedSeq,0);
  p.close();
});

test('an old snapshot acknowledged after newer external snapshot cannot authorize stale offsets',async()=>{
  const h=createHost('before\r\n');
  const p=await ready(h);
  h.change('external-1\r\n');const one=p.latest('snapshot');
  h.change('external-2\r\n');const two=p.latest('snapshot');
  assert.equal(one.version,2);assert.equal(two.version,3);
  p.send({type:'synced',seq:0,version:one.version});
  edit(p,1,one.version,one.text,'local-on-old\n');
  await until(()=>p.latest('conflict'));
  assert.equal(h.doc.text,'external-2\r\n');
  assert.equal(h.applyCalls,0);
  p.send({type:'copyDraft',text:'local-on-old\n'});
  await until(()=>h.clipboard.length===1);
  assert.equal(h.clipboard[0],'local-on-old\n');
  p.close();
});

test('disposed panel retains already-received work or recovers when TextDocument closed',async()=>{
  const h=createHost('draft\r\n');
  const p=await ready(h);
  const started=deferred(),release=deferred();
  h.applyHook=async op=>{started.resolve();await release.promise;return op.commit()};
  edit(p,1,1,h.doc.text,'draft + final\r\n');
  await started.promise;
  h.doc.isClosed=true;
  p.close();
  release.resolve();
  await until(()=>h.drafts.length===1,'recover after disposed panel');
  assert.equal(h.doc.text,'draft\r\n');
  assert.equal(h.drafts[0].getText(),'draft + final\n');
  assert.equal(h.shown.length,1);
});

test('unexpected duplicate panels still never clobber edits to same TextDocument',async()=>{
  const h=createHost('shared\r\n');
  const a=await ready(h),b=await ready(h); // provider opts out of duplicates; exercise defensive model
  edit(a,1,1,h.doc.text,'first\r\n');
  edit(b,1,1,'shared\r\n','second\r\n');
  await until(()=>a.latest('ack')&&b.latest('conflict'));
  assert.equal(h.doc.text,'first\r\n');
  assert.equal(h.applyCalls,1);
  b.send({type:'recover',text:'second\n'});
  await until(()=>b.latest('snapshot')?.epoch===2);
  assert.equal(h.drafts[0].getText(),'second\n');
  assert.equal(b.latest('snapshot').text,'first\n');
  a.close();b.close();
});

test('malformed surrogate edit rejected; no external write through unbound message identity',async()=>{
  const h=createHost('a😀b\r\n');
  const p=await ready(h);
  p.send({type:'edit',clientId:'f'.repeat(32),baseVersion:1,seq:1,patch:{from:0,to:0,insert:'BAD'}});
  p.send({type:'edit',epoch:999,baseVersion:1,seq:1,patch:{from:0,to:0,insert:'BAD'}});
  p.send({type:'edit',baseVersion:1,seq:1,patch:{from:2,to:2,insert:'INVALID'}});
  await until(()=>p.latest('conflict'));
  assert.equal(h.applyCalls,0);
  assert.equal(h.doc.text,'a😀b\r\n');
  p.close();
});

test('client-originated validation conflict can recover its corrected text even without an external version change',async()=>{
  const h=createHost('authoritative\r\n');
  const p=await ready(h);
  p.send({type:'localConflict',seq:0});
  p.send({type:'draft',text:'corrected local\n',seq:0});
  p.send({type:'copyDraft',text:'corrected local\n',seq:0});
  await until(()=>h.clipboard.length===1,'client-side conflict copy');
  assert.equal(h.clipboard[0],'corrected local\n');
  p.send({type:'recover',text:'corrected local\n',seq:0});
  await until(()=>p.latest('snapshot')?.epoch===2,'client-side conflict recovery');
  assert.equal(h.doc.text,'authoritative\r\n');
  assert.equal(h.drafts[0].getText(),'corrected local\n');
  p.send({type:'draft',epoch:1,text:'stale former recovery'});
  p.send({type:'edit',epoch:1,seq:1,baseVersion:1,patch:{from:0,to:0,insert:'STALE'}});
  edit(p,1,1,h.doc.text,'fresh current\r\n');
  await until(()=>p.latest('ack')?.epoch===2);
  assert.equal(h.doc.text,'fresh current\r\n');
  assert.equal(h.applyCalls,1);
  p.close();
});

test('inactive recovery returns explicit failure so a locked webview can unlock, and retry works',async()=>{
  const h=createHost('host\r\n');
  const p=await ready(h);
  p.send({type:'localConflict',seq:0});
  p.send({type:'draft',text:'local\n',seq:0});
  p.p.active=false;
  p.send({type:'recover',text:'local\n',seq:0});
  const failure=await until(()=>p.latest('actionResult')?.action==='recover'&&p.latest('actionResult'),'inactive recovery failure');
  assert.equal(failure.ok,false);
  assert.equal(h.drafts.length,0);
  assert.equal(h.doc.text,'host\r\n');
  p.p.active=true;
  p.send({type:'recover',text:'local\n',seq:0});
  await until(()=>p.latest('snapshot')?.epoch===2);
  assert.equal(h.drafts[0].getText(),'local\n');
  p.close();
});

test('failed native display of recovery copy does not authorize resynchronization until successful retry',async()=>{
  const h=createHost('host\r\n');
  const p=await ready(h);
  p.send({type:'localConflict',seq:0});
  p.send({type:'draft',text:'local\n',seq:0});
  h.showHook=async()=>{throw new Error('synthetic editor display failure')};
  p.send({type:'recover',text:'local\n',seq:0});
  const failure=await until(()=>p.latest('actionResult')?.action==='recover'&&p.latest('actionResult'),'native display failure');
  assert.equal(failure.ok,false);
  assert.equal(p.latest('snapshot').epoch,1);
  assert.equal(h.shown.length,0);
  h.showHook=null;
  p.send({type:'recover',text:'local\n',seq:0});
  await until(()=>p.latest('snapshot')?.epoch===2);
  assert.equal(h.shown.length,1,'the exact draft must actually be displayed before resetting local editor');
  assert.equal(h.shown[0].getText(),'local\n');
  assert.equal(h.doc.text,'host\r\n');
  p.close();
});
