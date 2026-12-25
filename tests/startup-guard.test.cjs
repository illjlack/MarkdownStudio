'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const Module=require('node:module');
const {EventEmitter}=require('node:events');
const {pathToFileURL}=require('node:url');
const {SessionState,STATE_NAME}=require('../src/main/session-state.cjs');
const {ACK_NAME,createChallenge,sameChallenge}=require('../src/main/launch-ack.cjs');
const VERSION=require('../package.json').version;
const ENTRY=path.resolve(__dirname,'../src/main.cjs');
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(predicate,timeout=4000){
  const deadline=Date.now()+timeout;
  while(Date.now()<deadline){if(await predicate())return;await sleep(15)}
  throw Error('mock Electron host did not reach expected state');
}
async function fixture(t){
  const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'mds-launch-host-')));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const profile=path.join(root,'profile');await fs.mkdir(profile);
  const document=path.join(root,'synthetic.md');const original=Buffer.from('# 未修改原文\n');
  await fs.writeFile(document,original);
  const state=new SessionState(profile);
  await state.saveDraft({path:null,name:'未命名.md',text:'# 单独的未保存草稿\n',bom:false,eol:'LF',encoding:'utf8',mtimeMs:null,tabId:'old-draft'},null);
  const recovery=path.join(profile,STATE_NAME);
  const record=await fs.readFile(recovery);
  return {root,profile,document,recovery,original,record};
}
// Faithfully model Electron's one lock holder, delivery of argv and
// additionalData to its second-instance event, plus native dialog calls.
// No Windows GUI claim. Optional exact 0.4/0.5 main entries are checked out
// from this repository's verified source bundle by the cloud acceptance run.
function startHost(profile,singleton,{entry=ENTRY,version=VERSION,argv=['MarkdownStudio.exe'],legacyStub=false,throwDialog=false}={}){
  const host={profile,version,argv,notices:[],prompts:[],sent:[],handlers:new Map(),windows:[],quitCalls:0,focusCalls:0};
  const app=Object.assign(new EventEmitter(),{
    isPackaged:true,path:profile,setName(){},getVersion:()=>version,getPath(){return this.path},setPath(_kind,p){this.path=p;},
    whenReady:()=>Promise.resolve(),
    requestSingleInstanceLock(additionalData){
      host.request=additionalData;
      if(!singleton.holder){singleton.holder=host;return true}
      const primary=singleton.holder;
      setImmediate(()=>primary.app.emit('second-instance',{},argv,profile,additionalData));
      return false;
    },
    quit(){host.quitCalls++;if(singleton.holder===host)singleton.holder=null;}
  });
  host.app=app;
  if(legacyStub){
    assert.equal(app.requestSingleInstanceLock(),true);
    app.on('second-instance',()=>{host.focusCalls++;});
    return host;
  }
  const ipcMain=new EventEmitter();ipcMain.handle=(name,cb)=>host.handlers.set(name,cb);host.ipcMain=ipcMain;
  class Contents extends EventEmitter{
    setWindowOpenHandler(){}
    send(name,...args){host.sent.push([name,...args]);}
  }
  class BrowserWindow extends EventEmitter{
    constructor(options){super();this.options=options;this.title=options.title;this.webContents=new Contents();this.destroyed=false;host.windows.push(this);}
    setTitle(title){this.title=title;}
    isDestroyed(){return this.destroyed;}
    isMinimized(){return false;}
    focus(){host.focusCalls++;}
    restore(){}
    loadFile(){return Promise.resolve();}
    show(){}
  }
  const fakeSession={webRequest:{onBeforeRequest(){}},setPermissionRequestHandler(){},setPermissionCheckHandler(){},on(){}};
  const electron={
    app,BrowserWindow,ipcMain,
    Menu:{buildFromTemplate:t=>t,setApplicationMenu:t=>{host.menu=t;}},
    session:{fromPartition:()=>fakeSession},
    dialog:{
      showErrorBox(title,message){if(throwDialog)throw Error('synthetic early dialog unavailable');host.notices.push({title,message});},
      showMessageBox:async(...args)=>{host.prompts.push(args.at(-1));return {response:0}}
    },clipboard:{},nativeImage:{}
  };
  const previous=Module._load,old=process.env.MARKDOWN_STUDIO_USER_DATA;
  process.env.MARKDOWN_STUDIO_USER_DATA=profile;
  try{
    Module._load=function(request,parent,...rest){
      if(request==='electron')return electron;
      const value=previous.call(this,request,parent,...rest);
      if(request==='./main/external-open.cjs'&&parent?.filename===entry){
        // Exercise the exact shipped authorization parser on Linux using
        // its documented platform injection; no fake file read/permission.
        return {...value,ExternalOpenQueue:class extends value.ExternalOpenQueue{
          constructor(options){super({...options,platform:'win32'})}
        }};
      }
      return value;
    };
    delete require.cache[entry];require(entry);
  }finally{
    Module._load=previous;
    if(old===undefined)delete process.env.MARKDOWN_STUDIO_USER_DATA;
    else process.env.MARKDOWN_STUDIO_USER_DATA=old;
  }
  host.event=()=>({sender:host.windows[0]?.webContents,
    senderFrame:{url:pathToFileURL(path.resolve(path.dirname(entry),'../dist/index.html')).href,parent:null}});
  return host;
}

test('actual current main: same-version stays silent, focuses existing window and forwards a valid Open-with; visible version survives title/state update',async t=>{
  const f=await fixture(t),lock={};
  const primary=startHost(f.profile,lock);await until(()=>primary.windows.length===1&&primary.handlers.size);
  const expectedIcon=path.resolve(__dirname,'../assets',process.platform==='win32'?'app.ico':'app.png');
  assert.equal(primary.windows[0].options.icon,expectedIcon);
  assert.match(primary.windows[0].title,new RegExp(VERSION.replaceAll('.','\\.')));
  let prevented=false;primary.windows[0].emit('page-title-updated',{preventDefault(){prevented=true}});
  assert.equal(prevented,true);
  primary.ipcMain.emit('markdown-studio:setOpenTabs',primary.event(),{
    activeId:'U',tabs:[{id:'U',path:null,name:'合成未保存.md',dirty:true,editVersion:1}]
  });
  assert.match(primary.windows[0].title,/合成未保存\.md/);
  assert.ok(primary.windows[0].title.includes(VERSION));
  const duplicate=startHost(f.profile,lock,{argv:['MarkdownStudio.exe','--allow-file-access-from-files']});
  await until(()=>duplicate.quitCalls===1);
  assert.deepEqual(duplicate.notices,[]);assert.equal(duplicate.windows.length,0);assert.equal(duplicate.handlers.size,0);
  assert.strictEqual(lock.holder,primary);assert.equal(primary.quitCalls,0);assert.equal(primary.focusCalls,1);
  const opened=startHost(f.profile,lock,{argv:['MarkdownStudio.exe','--open-with','--allow-file-access-from-files','C:\\qa\\synthetic.md']});
  await until(()=>opened.quitCalls===1);
  assert.deepEqual(opened.notices,[]);assert.equal(opened.windows.length,0);
  assert.equal(primary.focusCalls,2);assert.ok(primary.sent.some(([name])=>name==='markdown-studio:externalOpen'));
  assert.ok(sameChallenge(JSON.parse(await fs.readFile(path.join(f.profile,ACK_NAME))),opened.request));
  // Eight queued external documents is the existing bound. Saturate the
  // queue without reading any Windows paths from the Linux host.
  for(let i=0;i<7;i++)primary.app.emit('second-instance',{},['old.exe','--open-with','C:\\qa\\'+i+'.md'],f.profile,undefined);
  const before=await fs.readFile(path.join(f.profile,ACK_NAME));
  const overflow=startHost(f.profile,lock,{argv:['MarkdownStudio.exe','--open-with','--allow-file-access-from-files','C:\\qa\\overflow.md']});
  await until(()=>overflow.quitCalls===1);
  assert.equal(overflow.notices.length,1);assert.equal(overflow.windows.length,0);
  assert.deepEqual(await fs.readFile(path.join(f.profile,ACK_NAME)),before);
  assert.deepEqual(await fs.readFile(f.recovery),f.record);assert.deepEqual(await fs.readFile(f.document),f.original);
  const about=primary.menu.find(x=>x.label==='帮助').submenu[0];about.click();
  assert.ok(primary.prompts.at(-1).message.includes(VERSION));
  primary.app.quit();
});

for(const [version,env] of [['0.4.0','MDS_LEGACY_04_MAIN'],['0.5.0','MDS_LEGACY_05_MAIN'],['0.5.1','MDS_LEGACY_051_MAIN'],['0.5.2','MDS_LEGACY_052_MAIN'],['0.5.3','MDS_LEGACY_053_MAIN'],['unknown','']]){
  test('legacy '+version+' or unknown owner: no silent launch, stale marker never hides notice, owner and draft unchanged',async t=>{
    const f=await fixture(t),lock={};
    const stale=JSON.stringify(createChallenge(VERSION));
    await fs.writeFile(path.join(f.profile,ACK_NAME),stale);
    const legacyEntry=env&&process.env[env]?path.resolve(process.env[env]):null;
    const old=startHost(f.profile,lock,legacyEntry?{entry:legacyEntry,version}:{version,legacyStub:true});
    if(legacyEntry)await until(()=>old.windows.length===1&&old.handlers.size);
    const requested=startHost(f.profile,lock);
    await until(()=>requested.quitCalls===1);
    assert.strictEqual(lock.holder,old);assert.equal(old.quitCalls,0);assert.equal(old.focusCalls,1);
    assert.equal(requested.windows.length,0);assert.equal(requested.handlers.size,0);assert.equal(requested.notices.length,1);
    assert.ok(requested.notices[0].title.includes(VERSION));
    assert.match(requested.notices[0].message,/先保存文档并正常退出旧版/);
    assert.equal(await fs.readFile(path.join(f.profile,ACK_NAME),'utf8'),stale);
    assert.deepEqual(await fs.readFile(f.recovery),f.record);assert.deepEqual(await fs.readFile(f.document),f.original);
    // The old process exits normally by user action. Same profile can then
    // launch the requested version, without migrating or resetting drafts.
    old.app.quit();
    const next=startHost(f.profile,lock);
    await until(()=>next.windows.length===1&&next.handlers.size);
    assert.strictEqual(lock.holder,next);assert.ok(next.windows[0].title.includes(VERSION));
    assert.deepEqual(await fs.readFile(f.recovery),f.record);
    next.app.quit();
    if(legacyEntry)t.diagnostic('actual historic main entry (host mock) '+version);
  });
}

test('recognized different new version is never acknowledged or forwarded; dialog fallback still warns',async t=>{
  const f=await fixture(t),lock={};
  const other=startHost(f.profile,lock,{version:'9.9.9'});
  await until(()=>other.windows.length===1);
  const incoming=startHost(f.profile,lock,{argv:['MarkdownStudio.exe','--open-with','C:\\qa\\unintended.md'],throwDialog:true});
  await until(()=>incoming.quitCalls===1);
  assert.equal(incoming.windows.length,0);assert.equal(incoming.prompts.length,1);
  assert.ok(incoming.prompts[0].title.includes(VERSION));
  assert.equal(other.focusCalls,1);assert.ok(!other.sent.some(([name])=>name==='markdown-studio:externalOpen'));
  assert.strictEqual(lock.holder,other);await assert.rejects(fs.access(path.join(f.profile,ACK_NAME)));
  assert.deepEqual(await fs.readFile(f.recovery),f.record);other.app.quit();
});

test('misplaced or duplicated Open-with framework token is denied and never silently acknowledged',async t=>{
  const f=await fixture(t),lock={};
  const primary=startHost(f.profile,lock);
  await until(()=>primary.windows.length===1&&primary.handlers.size);
  const wrong=startHost(f.profile,lock,{argv:['MarkdownStudio.exe','--allow-file-access-from-files','--open-with','C:\\qa\\synthetic.md']});
  await until(()=>wrong.quitCalls===1);
  assert.equal(wrong.notices.length,1);
  const duplicate=startHost(f.profile,lock,{argv:['MarkdownStudio.exe','--open-with','--allow-file-access-from-files','--allow-file-access-from-files','C:\\qa\\synthetic.md']});
  await until(()=>duplicate.quitCalls===1);
  assert.equal(duplicate.notices.length,1);
  assert.ok(!primary.sent.some(([name])=>name==='markdown-studio:externalOpen'));
  await assert.rejects(fs.access(path.join(f.profile,ACK_NAME)));
  assert.strictEqual(lock.holder,primary);
  assert.deepEqual(await fs.readFile(f.recovery),f.record);
  primary.app.quit();
});
