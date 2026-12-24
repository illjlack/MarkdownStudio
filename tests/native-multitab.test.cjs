'use strict';
// Exercise the actual main.cjs + sandboxed preload bridge using a deliberately
// small Electron-host test double. This is not a Windows desktop/GUI test.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const Module = require('node:module');
const { pathToFileURL } = require('node:url');
const { SessionState, STATE_NAME } = require('../src/main/session-state.cjs');

const project = path.join(__dirname, '..');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(pred, timeout=1200) {
  const end=Date.now()+timeout;
  while(Date.now()<end){if(await pred())return;await delay(10);}
  throw new Error('Timed out waiting for the mock native host');
}

function launchHost(profile) {
  const handlers = new Map(), ipcMain = new EventEmitter(), ipcRenderer = new EventEmitter();
  const app = Object.assign(new EventEmitter(), {
    isPackaged:false, path:profile, requestSingleInstanceLock:()=>true,
    quit:()=>{}, whenReady:()=>Promise.resolve(), setName(){}, getVersion:()=>require('../package.json').version,
    getPath(){return this.path;}, setPath(_key,p){this.path=p;}
  });
  ipcMain.handle=(name,handler)=>handlers.set(name,handler);
  let mainWindow, bridge, menu, open=[], save=null, response=0, promptHook=null;
  const prompts=[];
  class Contents extends EventEmitter {
    setWindowOpenHandler(){}
    send(name,...args){ipcRenderer.emit(name,{},...args);}
  }
  class BrowserWindow extends EventEmitter {
    constructor(options){super();this.options=options;this.webContents=new Contents();this.destroyed=false;mainWindow=this;}
    setTitle(title){this.title=title;}
    isDestroyed(){return this.destroyed;}
    loadFile(){return Promise.resolve();}
    show(){}
    close(){
      let prevented=false;
      this.emit('close',{preventDefault(){prevented=true;}});
      if(!prevented){this.destroyed=true;this.emit('closed');}
    }
  }
  const fakeSession={webRequest:{onBeforeRequest(){}},setPermissionRequestHandler(){},setPermissionCheckHandler(){},on(){}};
  const event = () => ({sender:mainWindow.webContents,senderFrame:{url:pathToFileURL(path.join(project,'dist','index.html')).href,parent:null}});
  ipcRenderer.invoke=(name,arg)=>Promise.resolve().then(()=>handlers.get(name)(event(),arg));
  ipcRenderer.send=(name,arg)=>ipcMain.emit(name,event(),arg);
  const electron={
    app, BrowserWindow, ipcMain, ipcRenderer,
    contextBridge:{exposeInMainWorld(name,value){assert.equal(name,'markdownNative');bridge=value;}},
    Menu:{buildFromTemplate(t){return t;},setApplicationMenu(t){menu=t;}},
    session:{fromPartition:()=>fakeSession},
    dialog:{
      showOpenDialog: async()=>({canceled:open.length===0,filePaths:[...open]}),
      showSaveDialog: async()=>({canceled:!save,filePath:save}),
      showMessageBox: async(_parent,opts)=>{
        prompts.push(opts);
        const hook=promptHook;promptHook=null;
        if(hook)await hook(opts);
        return {response};
      },
      showErrorBox(){},
    },
    clipboard:{}, nativeImage:{}
  };
  const previous=Module._load;
  const old=process.env.MARKDOWN_STUDIO_USER_DATA;
  process.env.MARKDOWN_STUDIO_USER_DATA=profile;
  try {
    Module._load=function(request,...rest){return request==='electron'?electron:previous.call(this,request,...rest);};
    require('../src/main.cjs');
    require('../src/preload.cjs');
  } finally {
    Module._load=previous;
    if(old===undefined)delete process.env.MARKDOWN_STUDIO_USER_DATA;
    else process.env.MARKDOWN_STUDIO_USER_DATA=old;
  }
  return {
    get native(){return bridge;}, get window(){return mainWindow;}, get menu(){return menu;},
    get prompts(){return prompts;}, setOpen:(...p)=>open=p,setSave:p=>save=p,setResponse:n=>response=n,
    setPromptHook:fn=>promptHook=fn,
    handler:(name)=>handlers.get('markdown-studio:'+name)
  };
}
function payload(info,tabId,text=info.text) {
  return {path:info.path, name:info.name, text, bom:info.bom, eol:info.eol, encoding:info.encoding, mtimeMs:info.mtimeMs, tabId};
}
function saving(info,tabId,text) {
  return {path:info.path, sourcePath:info.path, text, bom:info.bom,eol:info.eol,encoding:info.encoding,mtimeMs:info.mtimeMs,suggestedName:info.name,tabId};
}
function tab(info,id,dirty=true){return {id,path:info.path,name:info.name,dirty};}

test('real native handlers through preload: tree, multi-tab conflicts, asset Save As, deferred recovery and close', async t=>{
  const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'mds-native-integration-')));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const profile=path.join(root,'profile'), docs=path.join(root,'docs'), copies=path.join(root,'copies');
  await fs.mkdir(docs);await fs.mkdir(copies);await fs.mkdir(path.join(docs,'assets'));
  const fixturePng=path.join(project,'fixtures','assets','测试图.png');
  const sourcePng=path.join(docs,'assets','safe.png');
  await fs.copyFile(fixturePng,sourcePng);
  const image=await fs.readFile(sourcePng);
  const a=path.join(docs,'a.md'), b=path.join(docs,'b.md'), outside=path.join(root,'outside.md');
  const baseA='# A\n\n![图片](assets/safe.png)\n', baseB='# B\n';
  await fs.writeFile(a,baseA);await fs.writeFile(b,baseB);await fs.writeFile(outside,'outside');
  const pending=new SessionState(profile);
  const blank=(id,text)=>({path:null,name:'未命名.md',text,bom:false,eol:'LF',encoding:'utf8',mtimeMs:null,tabId:id});
  await pending.saveDraft(blank('deferred','上次草稿'),null);
  const stateFile=path.join(profile,STATE_NAME);
  const disk=async()=>JSON.parse(await fs.readFile(stateFile,'utf8'));
  const host=launchHost(profile);
  await until(()=>host.window&&host.handler('openFile'));
  const n=host.native;
  assert.equal(Object.isFrozen(n),true);
  // The persistent preference is an enum in the isolated profile and not a
  // general path-writing API. Unauthorized IPC remains rejected.
  assert.equal(await n.getViewMode(),null);
  await assert.rejects(n.setViewMode({path:a,view:'reading'}),/无效/);
  assert.equal(await n.setViewMode('reading'),true);
  assert.equal(await n.getViewMode(),'reading');
  await assert.rejects(host.handler('setViewMode')({sender:{},senderFrame:{url:'evil'}},'live'),/不允许/);
  await assert.rejects(host.handler('openFolder')({sender:{},senderFrame:{url:'evil'}}),/不允许/);
  assert.deepEqual(await n.drainExternalOpen(),[], 'development startup cannot authorize command-line files');
  host.setResponse(2);
  assert.deepEqual(await n.recoverDrafts(),[]);
  assert.equal(host.prompts.at(-1).buttons[2],'下次启动再恢复');
  // Deferred recovery is preserved while independent tabs remain usable.
  host.setOpen(docs);
  const tree=await n.openFolder();
  assert.ok(tree.children.some(x=>x.path===a));
  assert.equal(await n.openFolderFile({rootPath:docs,path:outside}),null);
  const ai=await n.openFolderFile({rootPath:docs,path:a}), bi=await n.openFolderFile({rootPath:docs,path:b});
  assert.equal(ai.text,baseA);assert.equal(bi.text,baseB);
  n.setOpenTabs({activeId:'A',tabs:[tab(ai,'A'),tab(bi,'B')]});
  assert.equal(await n.saveDraft(payload(ai,'A',baseA+'edited A')),true);
  assert.equal(await n.saveDraft(payload(bi,'B',baseB+'edited B')),true);
  assert.equal(await n.saveDraft(payload(ai,'B','wrong document/tab')),false);
  assert.equal(await n.saveDraft(blank('deferred','unrelated')),false);
  // Opening the same document again must not replace a dirty tab's baseline.
  await fs.writeFile(a,'external replacement');
  const again=await n.openFolderFile({rootPath:docs,path:a});
  assert.equal(again.text,baseA);
  assert.equal(again.mtimeMs,ai.mtimeMs);
  await assert.rejects(n.saveFile(saving(bi,'B','bad\0text')),/NUL/);
  assert.equal(await fs.readFile(b,'utf8'),baseB);
  const failed=await n.saveFile(saving(ai,'A','do not overwrite'));
  assert.equal(failed.conflict,true);
  assert.equal(await fs.readFile(a,'utf8'),'external replacement');
  // Save As cannot collide with another active tab.
  host.setSave(b);host.setResponse(1);
  const blocked=await n.saveAs(saving(ai,'A',baseA+'draft'));
  assert.deepEqual(blocked,{conflict:true,openInAnotherTab:true});
  assert.equal(await fs.readFile(b,'utf8'),baseB);
  // Save As migrates a referenced image before publishing text, not the
  // externally modified source document and never another tab.
  const target=path.join(copies,'a-copy.md');
  host.setSave(target);
  const edited=baseA+'draft';
  const copy=await n.saveAs(saving(ai,'A',edited));
  assert.equal(copy.path,target);
  assert.equal(await fs.readFile(target,'utf8'),edited);
  assert.deepEqual(await fs.readFile(path.join(copies,'assets','safe.png')),image);
  assert.equal(await fs.readFile(a,'utf8'),'external replacement');
  n.setOpenTabs({activeId:'A',tabs:[tab(copy,'A',false),tab(bi,'B')]});
  assert.equal(await n.clearDraft('A'),true);
  assert.deepEqual((await disk()).drafts.map(x=>x.tabId).sort(),['B','deferred']);
  assert.equal(await n.saveDraft(payload(ai,'A','old stale source')),false);
  assert.match(await n.readAsset({docPath:target,relativePath:'assets/safe.png'}),/^data:image\/png;base64,/);
  assert.equal(await n.readAsset({docPath:outside,relativePath:'assets/safe.png'}),null);
  // Copying a Markdown document into a folder with a conflicting asset is
  // blocked; neither the existing asset nor an unrelated document is changed.
  const conflictDir=path.join(root,'collision');await fs.mkdir(conflictDir);await fs.mkdir(path.join(conflictDir,'assets'));
  const collisionAsset=path.join(conflictDir,'assets','safe.png');
  await fs.writeFile(collisionAsset,'not the image');
  const collisionDoc=path.join(conflictDir,'a-copy.md');
  host.setSave(collisionDoc);
  await assert.rejects(n.saveAs(saving(copy,'A',edited)));
  assert.equal(await fs.readFile(collisionAsset,'utf8'),'not the image');
  await assert.rejects(fs.access(collisionDoc));
  // A malicious concurrent parent replacement after the destination dialog
  // selected an existing file must not migrate sidecars or replace its bytes.
  const approved=path.join(root,'approved'),moved=approved+'-moved',other=path.join(root,'other');
  await fs.mkdir(approved);await fs.mkdir(other);
  await fs.writeFile(path.join(approved,'target.md'),'old approved');
  await fs.writeFile(path.join(other,'target.md'),'unselected');
  host.setSave(path.join(approved,'target.md'));
  host.setPromptHook(async()=>{
    await fs.rename(approved,moved);
    try{await fs.symlink(other,approved,process.platform==='win32'?'junction':'dir');}
    catch{await fs.mkdir(approved);await fs.writeFile(path.join(approved,'target.md'),'unselected');}
  });
  await assert.rejects(n.saveAs(saving(copy,'A',edited)));
  assert.equal(await fs.readFile(path.join(moved,'target.md'),'utf8'),'old approved');
  assert.equal(await fs.readFile(path.join(approved,'target.md'),'utf8'),'unselected');
  assert.equal(await fs.readFile(path.join(other,'target.md'),'utf8'),'unselected');
  await assert.rejects(fs.access(path.join(approved,'assets')));
  const invalidTarget=path.join(root,'nul-target.md');
  host.setSave(invalidTarget);
  await assert.rejects(n.saveAs(saving(copy,'A','bad\0text')),/NUL/);
  await assert.rejects(fs.access(invalidTarget));
  // Import supports individually reported failures; path comes from native
  // picker, not a renderer arbitrary source path.
  const unsupported=path.join(root,'unsupported.exe');await fs.writeFile(unsupported,'synthetic invalid');
  host.setOpen(sourcePng,unsupported);
  const imported=await n.importAssets({documentPath:target,kind:'image'});
  assert.equal(imported.length,2);
  assert.ok(imported[0].path&&imported[0].mime==='image/png');
  assert.ok(imported[1].error&&!imported[1].path);
  const data=await n.resolveAsset({documentPath:target,assetPath:imported[0].path,kind:'image'});
  assert.ok(data.dataUrl.startsWith('data:image/png;base64,'));
  const downloaded=path.join(root,'download.png');host.setSave(downloaded);
  assert.equal(await n.saveAsset({documentPath:target,assetPath:imported[0].path,kind:'image'}),downloaded);
  assert.deepEqual(await fs.readFile(downloaded),image);
  // Existing 0.2 native API still accepts a document selected through its
  // original dialog even when the newer UI has initialized multi-tab mode.
  host.setOpen(outside);
  const legacy=await n.openFile();
  assert.equal((await n.saveFile({path:legacy.path,text:legacy.text,bom:legacy.bom,eol:legacy.eol,mtimeMs:legacy.mtimeMs})).path,outside);
  // If an external program deletes an unsaved source, canceling Save As
  // does not mutate anything and a later explicit new path rescues its text.
  const lost=path.join(docs,'lost.md');await fs.writeFile(lost,'# old');
  host.setOpen(lost);const lostInfo=await n.openFile();
  n.setOpenTabs({activeId:'L',tabs:[tab(copy,'A',false),tab(bi,'B'),tab(lostInfo,'L')]});
  await n.saveDraft(payload(lostInfo,'L','user rescue'));
  await fs.unlink(lost);
  assert.equal((await n.saveFile(saving(lostInfo,'L','user rescue'))).conflict,true);
  host.setSave(null);
  assert.equal(await n.saveAs(saving(lostInfo,'L','user rescue')),null);
  await assert.rejects(fs.access(lost));
  const rescue=path.join(copies,'rescued.md');host.setSave(rescue);
  const rescued=await n.saveAs(saving(lostInfo,'L','user rescue'));
  assert.equal(rescued.path,rescue);
  assert.equal(await fs.readFile(rescue,'utf8'),'user rescue');
  await assert.rejects(fs.access(lost));
  n.setOpenTabs({activeId:'L',tabs:[tab(copy,'A',false),tab(bi,'B'),tab(rescued,'L',false)]});
  assert.equal(await n.clearDraft('L'),true);
  n.setOpenTabs({activeId:'A',tabs:[tab(copy,'A',false),tab(bi,'B')]});
  // Native menu sends only the action name.
  let action; const unlisten=n.onMenuAction(x=>{action=x;});
  host.menu[0].submenu.find(item=>item.label==='关闭标签页').click();
  assert.equal(action,'closeTab');
  for(const [group,label,expected] of [
    ['文件','最近文件…','recent'],['格式','粗体','formatBold'],
    ['格式','插入图片…','insertImage'],['视图','文件','showFiles'],
    ['视图','即时编辑','live']
  ]){
    host.menu.find(item=>item.label===group).submenu.find(item=>item.label===label).click();
    assert.equal(action,expected);
  }
  unlisten();
  // Current dirty tabs are all confirmed on close; unrelated deferred draft
  // is never erased by the aggregate user's cancellation/discard.
  const c=blank('C','未保存 C');
  // Main has only a stale clean snapshot, as if the final renderer IPC was
  // still in flight. The close probe supplies the actual two dirty tabs.
  n.setOpenTabs({activeId:'C',tabs:[tab(copy,'A',false),tab(bi,'B',false),tab(c,'C',false)]});
  assert.equal(await n.saveDraft(c),true);
  let probeStatus='ready', probeCalls=0;
  let latest={activeId:'C',tabs:[tab(copy,'A',false),{...tab(bi,'B'),editVersion:1},{...tab(c,'C'),editVersion:1}]};
  const reasons=[];const unreason=n.onCloseDeferred(reason=>reasons.push(reason));
  const unprobe=n.onCloseProbe(()=>{
    probeCalls++;
    return probeStatus==='silent'?new Promise(()=>{}):latest;
  });
  host.setResponse(0);
  host.window.close();
  await until(()=>host.prompts.at(-1)?.message?.includes('2 个标签页'));
  await delay(30);
  assert.equal(host.window.isDestroyed(),false);
  assert.equal(reasons.at(-1),'cancelled');
  assert.match(host.prompts.at(-1).message,/2 个标签页/);
  assert.deepEqual((await disk()).drafts.map(x=>x.tabId).sort(),['B','C','deferred']);
  // A real edit arriving while confirmation awaits must cancel close and not
  // erase the newer draft. The native bridge notifies the UI to flush again.
  let deferred=0;const cleanup=n.onCloseDeferred(()=>{deferred++;});
  // Lack of a renderer acknowledgment must show a new, default-cancel force
  // close decision without erasing any draft. No UI test hooks shorten time.
  probeStatus='silent';host.setResponse(0);
  host.window.close();
  await until(()=>host.prompts.at(-1)?.title==='编辑器未响应',8000);
  await until(()=>deferred===1);
  assert.equal(host.window.isDestroyed(),false);
  assert.equal(reasons.at(-1),'timeout');
  assert.deepEqual((await disk()).drafts.map(x=>x.tabId).sort(),['B','C','deferred']);
  probeStatus='ready';host.setResponse(1);
  host.setPromptHook(async()=>{
    latest={activeId:'C',tabs:[tab(copy,'A',false),{...tab(bi,'B'),editVersion:1},{...tab(c,'C'),editVersion:2}]};
    n.setOpenTabs(latest);
    assert.equal(await n.saveDraft({...c,text:'关闭期间的新编辑'}),true);
  });
  host.window.close();
  await until(()=>deferred===2);
  assert.equal(host.window.isDestroyed(),false);
  assert.equal(reasons.at(-1),'changed');
  assert.equal((await disk()).drafts.find(x=>x.tabId==='C').text,'关闭期间的新编辑');
  cleanup();
  await delay(10);
  host.setResponse(1);
  host.window.close();
  await until(()=>host.window.isDestroyed());
  assert.ok(probeCalls>=5,'initial, timeout, edit-race, final initial and final recheck probes');
  unprobe();unreason();
  assert.deepEqual((await disk()).drafts.map(x=>x.tabId),['deferred']);
});
