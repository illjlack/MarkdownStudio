'use strict';

// A per-launch challenge, delivered by Electron to the process that actually
// owns the single-instance lock. A stale PID/marker from a previous version
// is never evidence that the currently running instance is the desired build.
// The failed-lock process only reads this one fixed bounded response file;
// it never creates a directory, deletes a marker or changes the active app.
const fs=require('node:fs');
const fsp=require('node:fs/promises');
const path=require('node:path');
const crypto=require('node:crypto');
const files=require('./file-utils.cjs');

const PROTOCOL='markdown-studio-launch-v1';
const ACK_NAME='markdown-studio-launch-ack-v1.json';
const ACK_EXT=new Set(['.json']);
const MAX_ACK_BYTES=256;
const ACK_WAIT_MS=2000;
const ACK_POLL_MS=75;
const MAX_PENDING_ACKS=8;
const KEYS=['protocol','version','nonce'];
const validVersion=value=>typeof value==='string'&&/^\d{1,4}\.\d{1,4}\.\d{1,4}(?:-[0-9A-Za-z.-]{1,30})?$/.test(value);
function validChallenge(value){
  return !!value&&typeof value==='object'&&!Array.isArray(value)&&
    Object.keys(value).length===KEYS.length&&KEYS.every(k=>Object.hasOwn(value,k))&&
    value.protocol===PROTOCOL&&validVersion(value.version)&&
    typeof value.nonce==='string'&&/^[a-f0-9]{32}$/.test(value.nonce);
}
function createChallenge(version){
  return Object.freeze({protocol:PROTOCOL,version,nonce:crypto.randomBytes(16).toString('hex')});
}
function sameChallenge(a,b){
  return validChallenge(a)&&validChallenge(b)&&KEYS.every(k=>a[k]===b[k]);
}

class LaunchAcknowledgement {
  constructor(profile){
    this.profile=files.validatePath(profile);
    this.chain=Promise.resolve();
    this.pending=0;
  }
  async snapshot(){
    // The OS supplies the profile directory. No paths from additionalData or
    // renderer are ever interpreted; an unexpected symlink/non-file fails.
    const canonical=await fsp.realpath(this.profile);
    const dest=await files.destinationInfo(path.join(canonical,ACK_NAME),ACK_EXT);
    if(!dest.stat)return {dest,value:null};
    if(dest.stat.size>MAX_ACK_BYTES || dest.stat.size<2)throw Error('Invalid launch acknowledgement');
    const fd=await fsp.open(dest.path,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW||0)|(fs.constants.O_NONBLOCK||0));
    try{
      const stat=await fd.stat();
      if(!stat.isFile()||['size','ino','dev','mtimeMs','ctimeMs'].some(k=>stat[k]!==dest.stat[k]))
        throw Error('Launch acknowledgement replaced');
      const bytes=Buffer.alloc(stat.size);
      let offset=0;
      while(offset<bytes.length){
        const {bytesRead}=await fd.read(bytes,offset,bytes.length-offset,offset);
        if(!bytesRead)throw Error('Launch acknowledgement replaced');
        offset+=bytesRead;
      }
      if(!await files.destinationUnchanged(dest))throw Error('Launch acknowledgement replaced');
      const value=JSON.parse(bytes.toString('utf8'));
      if(!validChallenge(value))throw Error('Invalid launch acknowledgement');
      return {dest,value};
    }finally{await fd.close()}
  }

  // The caller must be the current lock holder, handling Electron's actual
  // second-instance event. One bounded file and a bounded serial queue;
  // concurrent overwrites can give a safe false-negative only. We never
  // overwrite a malformed/unrelated existing file or follow symlinks.
  acknowledge(request,version){
    if(!validChallenge(request)||request.version!==version||this.pending>=MAX_PENDING_ACKS)
      return Promise.resolve(false);
    const value=Object.fromEntries(KEYS.map(k=>[k,request[k]]));
    const bytes=Buffer.from(JSON.stringify(value),'utf8');
    if(bytes.length>MAX_ACK_BYTES)return Promise.resolve(false);
    this.pending++;
    const job=this.chain.then(async()=>{
      const {dest,value:prior}=await this.snapshot();
      if(sameChallenge(prior,value))return true;
      await files.atomicWrite(dest.path,bytes,{
        beforeCommit:()=>files.destinationUnchanged(dest),exists:!!dest.stat,mode:0o600
      });
      return true;
    }).catch(()=>false).finally(()=>{this.pending--});
    this.chain=job;
    return job;
  }

  // Only the failed-lock launcher calls this. Bound both the polling and the
  // wall-clock wait (an abnormally slow filesystem must not hide the notice).
  // Reading a stale acknowledgement, malformed bytes, or a different request
  // never proves the desired version is running.
  async waitFor(request,{timeoutMs=ACK_WAIT_MS,pollMs=ACK_POLL_MS}={}){
    if(!validChallenge(request))return false;
    timeoutMs=Math.max(0,Math.min(ACK_WAIT_MS,Number.isFinite(timeoutMs)?timeoutMs:ACK_WAIT_MS));
    pollMs=Math.max(10,Math.min(ACK_POLL_MS,Number.isFinite(pollMs)?pollMs:ACK_POLL_MS));
    let done=false,deadlineTimer,pollTimer,wakePoll;
    const deadline=new Promise(resolve=>{
      deadlineTimer=setTimeout(()=>{done=true;resolve(false)},timeoutMs);
    });
    const poll=(async()=>{
      while(!done){
        try{
          const {value}=await this.snapshot();
          if(!done&&sameChallenge(value,request))return true;
        }catch{/* No trustworthy evidence. Retry until the bounded deadline. */}
        if(done)break;
        await new Promise(resolve=>{
          wakePoll=resolve;
          pollTimer=setTimeout(()=>{wakePoll=null;resolve()},pollMs);
        });
      }
      return false;
    })();
    try{return await Promise.race([poll,deadline])}
    finally{done=true;clearTimeout(deadlineTimer);clearTimeout(pollTimer);wakePoll?.();wakePoll=null}
  }
}

function conflictMessage(version){
  return {
    title:'Markdown Studio '+version+' 未启动',
    message:'已有 Markdown Studio 实例正在使用同一应用资料目录，本次未启动 '+version+'。\n\n'+
      '请检查已有窗口标题或“帮助 → 关于”中的版本。如果已经是 '+version+'，可继续使用已有窗口；如果是旧版，先保存文档并正常退出旧版，再重新启动 '+version+'。\n\n'+
      '如果刚才通过文件的打开方式启动，请检查已有窗口是否打开了该文件。'
  };
}

module.exports={PROTOCOL,ACK_NAME,ACK_WAIT_MS,MAX_ACK_BYTES,createChallenge,validChallenge,sameChallenge,LaunchAcknowledgement,conflictMessage};
