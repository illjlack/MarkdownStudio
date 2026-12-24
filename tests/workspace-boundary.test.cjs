'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fsp=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const {WorkspaceTree,MAX_DEPTH,MAX_NODES,MAX_SCANNED}=require('../src/main/workspace-tree.cjs');

async function fixture(t){
  const dir=await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(),'mds-tree-qa-')));
  const selected=path.join(dir,'授权 工作区'),outside=path.join(dir,'授权 工作区-外部');
  await fsp.mkdir(selected);await fsp.mkdir(outside);
  // Only this unique synthetic sandbox is removed.
  t.after(()=>fsp.rm(dir,{recursive:true,force:true}));
  const secret=path.join(outside,'不在授权范围.md');
  await fsp.writeFile(secret,'OUTSIDE-SYNTHETIC-SECRET');
  const nested=path.join(selected,'子目录');await fsp.mkdir(nested);
  const a=path.join(selected,'中文 #1.md'), b=path.join(nested,'二.md');
  await fsp.writeFile(a,'# A\n');await fsp.writeFile(b,'# B\n');
  return {selected,outside,secret,nested,a,b};
}
function flatten(children){return children.flatMap(n=>[n,...(Array.isArray(n.children)?flatten(n.children):[])]);}
async function safeDenied(p){
  // Interfaces may either throw a safe error or return null, but never data.
  try {assert.equal(await p,null);}catch(e){if(e.name==='AssertionError')throw e;}
}

test('authorized tree has deterministic Unicode markdown nodes; hidden/system/unsupported not disclosed',async t=>{
  const f=await fixture(t), tree=new WorkspaceTree();
  await fsp.writeFile(path.join(f.selected,'UPPER.MD'),'UPPER');
  await fsp.writeFile(path.join(f.selected,'记录.txt'),'TXT');
  for(const n of ['skip.exe','.secret.md','数据.json','画.png'])await fsp.writeFile(path.join(f.selected,n),'DO-NOT-LIST');
  await fsp.mkdir(path.join(f.selected,'node_modules'));
  await fsp.writeFile(path.join(f.selected,'node_modules','DO-NOT-LIST.md'),'NO');
  const result=await tree.openRoot(f.selected);
  assert.equal(result.rootPath,f.selected);
  assert.equal(result.rootName,path.basename(f.selected));
  assert.equal(result.truncated,false);
  const names=flatten(result.children).map(n=>n.name);
  for(const n of ['子目录','中文 #1.md','二.md','UPPER.MD','记录.txt'])assert.ok(names.includes(n),n);
  for(const n of ['skip.exe','.secret.md','数据.json','画.png','node_modules','DO-NOT-LIST.md'])assert.ok(!names.includes(n),n);
  const firstOpen=await tree.openDocument({rootPath:f.selected,path:f.a});
  assert.equal(firstOpen.text,'# A\n');
  const b=await tree.openDocument({rootPath:f.selected,path:f.b});
  assert.equal(b.text,'# B\n');
  assert.deepEqual((await tree.refresh(f.selected)).children,result.children);
});

test('no unauthorized lexical/prefix paths; new files require refreshed selected root and stale roots revoke',async t=>{
  const f=await fixture(t),tree=new WorkspaceTree();
  assert.equal(await tree.refresh(f.selected),null);
  await safeDenied(tree.openDocument({rootPath:f.selected,path:f.a}));
  await tree.openRoot(f.selected);
  for(const input of [f.secret,path.join(f.selected,'..',path.basename(f.outside),path.basename(f.secret)),f.outside,path.join(f.selected,'%2e%2e','不在授权范围.md')]){
    await safeDenied(tree.openDocument({rootPath:f.selected,path:input}));
  }
  await safeDenied(tree.openDocument({rootPath:f.outside,path:f.secret}));
  assert.equal(await tree.refresh(f.outside),null);
  const newFile=path.join(f.selected,'新增.md');await fsp.writeFile(newFile,'# New\n');
  assert.equal(await tree.openDocument({rootPath:f.selected,path:newFile}),null);
  assert.ok(flatten((await tree.refresh(f.selected)).children).some(x=>x.path===newFile));
  assert.equal((await tree.openDocument({rootPath:f.selected,path:newFile})).text,'# New\n');
  assert.equal(await tree.close(f.outside),false);
  await tree.openRoot(f.outside); // explicit separate selection replaces the previous grant.
  await safeDenied(tree.openDocument({rootPath:f.selected,path:f.a}));
  assert.equal((await tree.openDocument({rootPath:f.outside,path:f.secret})).text,'OUTSIDE-SYNTHETIC-SECRET');
  assert.equal(await tree.close(f.outside),true);
  await safeDenied(tree.openDocument({rootPath:f.outside,path:f.secret}));
});

test('unlisted links and listed targets replaced by file/directory symlinks cannot disclose relocated content',async t=>{
  const f=await fixture(t),tree=new WorkspaceTree();
  async function symlink(target,dest,type){
    try{await fsp.symlink(target,dest,type==='dir'&&process.platform==='win32'?'junction':type);}
    catch(e){t.skip('cannot create synthetic links: '+e.code);return false;}
    return true;
  }
  const linkFile=path.join(f.selected,'链接外部.md'), linkDir=path.join(f.selected,'链接外目录'), linkInside=path.join(f.selected,'链接内部.md');
  if(!await symlink(f.secret,linkFile,'file'))return;
  if(!await symlink(f.outside,linkDir,'dir'))return;
  if(!await symlink(f.a,linkInside,'file'))return;
  const listed=flatten((await tree.openRoot(f.selected)).children);
  assert.ok(!listed.some(x=>[linkFile,linkDir,linkInside].includes(x.path)),'all link entries excluded');
  await safeDenied(tree.openDocument({rootPath:f.selected,path:linkFile}));
  await safeDenied(tree.openDocument({rootPath:f.selected,path:path.join(linkDir,path.basename(f.secret))}));
  await safeDenied(tree.openDocument({rootPath:f.selected,path:linkInside}));
  // Attack a path that was in the previously returned tree, not merely an unlisted link.
  await fsp.rename(f.a,path.join(f.selected,'旧原文.md'));
  if(!await symlink(f.secret,f.a,'file'))return;
  await safeDenied(tree.openDocument({rootPath:f.selected,path:f.a}));
  // Replace a formerly legitimate parent directory by one pointing outside.
  await fsp.rename(f.nested,path.join(f.selected,'原子目录'));
  const impersonation=path.join(f.outside,path.basename(f.b));await fsp.writeFile(impersonation,'OUTSIDE-IMPERSONATION');
  if(!await symlink(f.outside,f.nested,'dir'))return;
  await safeDenied(tree.openDocument({rootPath:f.selected,path:f.b}));
  const refreshed=flatten((await tree.refresh(f.selected)).children);
  assert.ok(!refreshed.some(x=>x.path===f.a||x.path===f.nested||x.path===f.b));
});

test('same-spelled directory replacement invalidates grant and cannot silently open a new root',async t=>{
  const f=await fixture(t),tree=new WorkspaceTree();
  await tree.openRoot(f.selected);
  // Replacing regular directory identity, not symlink.
  const prior=f.selected+'-original';
  await fsp.rename(f.selected,prior);await fsp.mkdir(f.selected);
  await fsp.writeFile(f.a,'REPLACEMENT');
  await safeDenied(tree.openDocument({rootPath:f.selected,path:f.a}));
  try{const x=await tree.refresh(f.selected);assert.equal(x,null);}
  catch(e){if(e.name==='AssertionError')throw e;}
  const explicit=await tree.openRoot(f.selected);
  assert.equal(explicit.rootPath,f.selected);
  assert.equal((await tree.openDocument({rootPath:f.selected,path:f.a})).text,'REPLACEMENT');
});

test('deep tree bounded, truncated explicitly, no unlisted descendant access',async t=>{
  const f=await fixture(t),tree=new WorkspaceTree();
  let dir=f.selected;
  for(let i=1;i<=MAX_DEPTH+3;i++){dir=path.join(dir,'级'+i);await fsp.mkdir(dir);await fsp.writeFile(path.join(dir,'第'+i+'.md'),'Depth '+i);}
  const deep=path.join(dir,'第'+(MAX_DEPTH+3)+'.md');
  const result=await tree.openRoot(f.selected);
  assert.equal(result.truncated,true);
  function depth(ns,d=1){return ns.reduce((max,n)=>Math.max(max,n.children?.length?depth(n.children,d+1):d),0)}
  assert.ok(depth(result.children)<=MAX_DEPTH,'maximum visible tree depth');
  assert.ok(!flatten(result.children).some(x=>x.path===deep));
  assert.equal(await tree.openDocument({rootPath:f.selected,path:deep}),null);
});

async function populate(root,count,ext){
  for(let i=0;i<count;i+=150)await Promise.all(Array.from({length:Math.min(150,count-i)},(_,j)=>fsp.writeFile(path.join(root,'file-'+(i+j)+ext),'x')));
}
test('node limit bounds a directory containing more than 2000 documents',async t=>{
  const f=await fixture(t),tree=new WorkspaceTree();
  // A distinct selected directory prevents baseline fixture counts complicating caps.
  const root=path.join(f.selected,'wide');await fsp.mkdir(root);
  await populate(root,MAX_NODES+20,'.md');
  const result=await tree.openRoot(root),nodes=flatten(result.children);
  assert.equal(result.truncated,true);
  assert.ok(nodes.length>0&&nodes.length<=MAX_NODES);
  assert.ok(nodes.every(n=>n.type==='file'));
  const visible=new Set(nodes.map(n=>n.name));
  const missing=(await fsp.readdir(root)).find(n=>!visible.has(n));
  assert.ok(missing);
  assert.equal(await tree.openDocument({rootPath:root,path:path.join(root,missing)}),null);
  assert.equal((await tree.openDocument({rootPath:root,path:nodes[0].path})).text,'x');
});
test('raw scan cap also limits huge unsupported directories',async t=>{
  const f=await fixture(t),tree=new WorkspaceTree();
  const root=path.join(f.selected,'raw');await fsp.mkdir(root);
  await populate(root,MAX_SCANNED+20,'.junk');
  const result=await tree.openRoot(root);
  assert.equal(result.truncated,true);
  assert.deepEqual(result.children,[]);
  // A later explicitly selected ordinary folder is unaffected.
  const normal=await tree.openRoot(f.nested);
  assert.equal(normal.truncated,false);
  assert.equal((await tree.openDocument({rootPath:f.nested,path:f.b})).text,'# B\n');
});
