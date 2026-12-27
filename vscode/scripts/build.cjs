'use strict';
const fs=require('node:fs/promises');
const path=require('node:path');
const esbuild=require('esbuild');
const root=path.resolve(__dirname,'..');
// Resolve bare imports from shared sources against the extension lockfile.
// A desktop install alongside vscode/ must not add another copy of DOMPurify.
const sharedDependencies = {
  name:'shared-dependencies',
  setup(build) {
    const shared = path.resolve(root,'../shared/renderer');
    build.onResolve({filter:/^[^./]/}, args => {
      if (args.resolveDir === shared) {
        return build.resolve(args.path,{kind:args.kind,resolveDir:root});
      }
    });
  }
};
async function main(){
  require('../../scripts/patch-codemirror.cjs').applyCodeMirrorPatch(root);
  const dist=path.join(root,'dist');await fs.mkdir(dist,{recursive:true});
  await esbuild.build({entryPoints:[path.join(root,'src','extension.cjs')],bundle:true,platform:'node',target:'node20',format:'cjs',outfile:path.join(dist,'extension.cjs'),external:['vscode'],logLevel:'info',legalComments:'eof'});
  await esbuild.build({entryPoints:[path.join(root,'src','webview.js')],bundle:true,platform:'browser',plugins:[sharedDependencies],target:'chrome130',format:'iife',minify:true,outfile:path.join(dist,'editor.js'),loader:{'.woff2':'dataurl','.woff':'dataurl','.ttf':'dataurl','.png':'dataurl','.svg':'dataurl','.gif':'dataurl','.jpg':'dataurl'},logLevel:'info',legalComments:'eof'});
  const lock=JSON.parse(await fs.readFile(path.join(root,'package-lock.json'),'utf8'));
  const notices=['# Third-party notices — Markdown Studio VS Code extension','Bundled open-source runtime dependencies.'];
  for(const [key,entry] of Object.entries(lock.packages||{})){
    if(!key||entry.dev===true||!key.startsWith('node_modules/'))continue;
    const dir=path.join(root,key);
    try{
      const meta=JSON.parse(await fs.readFile(path.join(dir,'package.json'),'utf8'));
      notices.push('\n=== '+meta.name+' '+meta.version+' ('+String(meta.license||'see package')+') ===');
      for(const file of await fs.readdir(dir)){
        if(!/^(licen[cs]e|copying|notice)([._-].*|$)/i.test(file))continue;
        const st=await fs.lstat(path.join(dir,file));
        if(st.isFile()&&!st.isSymbolicLink()&&st.size<1048576)notices.push(await fs.readFile(path.join(dir,file),'utf8'));
      }
    }catch{}
  }
  notices.push('\n=== Known compatibility patch ===\n'+await fs.readFile(path.join(root,'docs','third-party-patches.md'),'utf8'));
  await fs.writeFile(path.join(root,'THIRD_PARTY_LICENSES.txt'),notices.join('\n').replace(/\r\n/g,'\n'));
  console.log('Markdown Studio extension build complete.');
}
main().catch(err=>{console.error(err);process.exitCode=1});
