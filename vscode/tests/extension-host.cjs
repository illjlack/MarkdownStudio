'use strict';
// Called by VS Code's actual Extension Host (--extensionTestsPath). No
// production test hooks or private workbench APIs. Only synthetic temp files.
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const vscode=require('vscode');
const id='mds-local.markdown-studio-editor', view='mds.editor';
async function until(fn,name,timeout=10000){const end=Date.now()+timeout;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,25))}throw Error('Timed out: '+name)}
async function run(){
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'mds-real-host-'));
  const file=path.join(dir,'synthetic.md');
  const initial='# MDS host test\r\n\r\nA😀B\r\n\r\n\x60\x60\x60cpp\r\n  int x = 1;\r\n\x60\x60\x60\r\n';
  try{
    await fs.writeFile(file,Buffer.concat([Buffer.from([239,187,191]),Buffer.from(initial)]));
    const ext=vscode.extensions.getExtension(id);assert(ext,'extension installed or development path');
    await ext.activate();
    assert.equal(ext.packageJSON.contributes.customEditors[0].priority,'option');
    const uri=vscode.Uri.file(file),doc=await vscode.workspace.openTextDocument(uri);
    assert.equal(doc.getText(),initial);assert.equal(doc.eol,vscode.EndOfLine.CRLF);assert.equal(doc.isDirty,false);
    await vscode.commands.executeCommand('vscode.openWith',uri,view,vscode.ViewColumn.One);
    await until(()=>vscode.window.tabGroups.activeTabGroup.activeTab?.input?.viewType===view,'real custom editor tab');
    const edit=new vscode.WorkspaceEdit();
    edit.replace(uri,new vscode.Range(2,1,2,3),'😁');
    assert.equal(await vscode.workspace.applyEdit(edit),true);
    const changed=initial.replace('😀','😁');
    assert.equal(doc.getText(),changed);assert.equal(doc.isDirty,true);
    assert.equal(await doc.save(),true);assert.equal(doc.isDirty,false);
    const disk=await fs.readFile(file);
    assert.equal(disk.subarray(0,3).toString('hex'),'efbbbf');assert.equal(disk.subarray(3).toString('utf8'),changed);
    await vscode.commands.executeCommand('undo');
    await until(()=>doc.getText()===initial,'native custom text editor undo');
    await vscode.commands.executeCommand('redo');
    await until(()=>doc.getText()===changed,'native custom text editor redo');
    await doc.save();assert.equal(doc.isDirty,false);
    console.log('REAL HOST PASS: optional custom editor, TextDocument, source edit, BOM/CRLF, Save/Undo/Redo.');
    return 0;
  }finally{
    // Close only the synthetic editor, never real files. This runner uses an
    // independent user-data dir and no pre-existing extensions.
    const tab=vscode.window.tabGroups.all.flatMap(g=>g.tabs).find(t=>t.input?.uri?.fsPath===file);
    if(tab)await vscode.window.tabGroups.close(tab);
    await fs.rm(dir,{recursive:true,force:true});
  }
}
module.exports={run};
