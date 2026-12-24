'use strict';
// Non-sensitive, bounded preference independent of the recovery database.
// A profile with no valid stored choice starts in live mode; do not modify an
// unrecognized or replaced settings file on read.
const fs=require('node:fs');
const fsp=require('node:fs/promises');
const path=require('node:path');
const files=require('./file-utils.cjs');
const VIEW_FILE='markdown-studio-view-v1.json';
const EXT=new Set(['.json']);
const VIEWS=new Set(['live','editor','split','reading']);
const MAX_BYTES=64;

class ViewSettings {
  constructor(profile) {
    this.profile=files.validatePath(profile);
    this.chain=Promise.resolve();
  }
  queue(work){
    const next=this.chain.then(work);
    this.chain=next.catch(()=>{});
    return next;
  }
  async snapshot(){
    await fsp.mkdir(this.profile,{recursive:true,mode:0o700});
    const filename=path.join(await fsp.realpath(this.profile),VIEW_FILE);
    const dest=await files.destinationInfo(filename,EXT);
    if(!dest.stat)return {dest,value:null};
    if(dest.stat.size>MAX_BYTES)throw new Error('视图偏好文件无效。');
    const fd=await fsp.open(dest.path,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW||0)|(fs.constants.O_NONBLOCK||0));
    try{
      const stat=await fd.stat();
      if(!stat.isFile() || ['size','ino','dev','mtimeMs','ctimeMs'].some(k=>stat[k]!==dest.stat[k]))
        throw new Error('视图偏好文件已变化。');
      const bytes=Buffer.alloc(stat.size);
      let offset=0;
      while(offset<bytes.length){
        const {bytesRead}=await fd.read(bytes,offset,bytes.length-offset,offset);
        if(!bytesRead)throw new Error('视图偏好文件已变化。');
        offset+=bytesRead;
      }
      if(!await files.destinationUnchanged(dest))throw new Error('视图偏好文件已变化。');
      const value=JSON.parse(bytes.toString('utf8'));
      if(!VIEWS.has(value))throw new Error('视图偏好文件无效。');
      return {dest,value};
    }finally{await fd.close();}
  }
  get(){return this.queue(async()=>(await this.snapshot()).value).catch(()=>null);}
  set(value){
    if(!VIEWS.has(value))return Promise.reject(new Error('无效的工作区视图。'));
    return this.queue(async()=>{
      const {dest,value:previous}=await this.snapshot();
      if(value!==previous)await files.atomicWrite(dest.path,Buffer.from(JSON.stringify(value),'utf8'),{
        beforeCommit:()=>files.destinationUnchanged(dest),exists:!!dest.stat,mode:0o600
      });
      return true;
    });
  }
}
module.exports={ViewSettings,VIEW_FILE};
