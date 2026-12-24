const {test} = require('node:test');
const assert = require('node:assert/strict');

test('flush writes latest dirty document before save/discard and serializes clear', async () => {
  const {createRecoveryCoordinator} = await import('../src/renderer/session-recovery.js');
  let text = '初始', dirty = true;
  const journal = [];
  const coordinator = createRecoveryCoordinator({
    async saveDraft(doc) { journal.push(['save', doc.text]); return true; },
    async clearDraft() { journal.push(['clear']); return true; }
  }, {getSession:()=>({name:'合成.md',path:null,text,bom:false,eol:'LF',encoding:'utf8'}),isDirty:()=>dirty,setStatus(){},delay:10000});
  coordinator.changed();
  text = '最后一次中文修改';
  coordinator.changed();
  await coordinator.flush();
  dirty = false;
  await coordinator.clear();
  assert.deepEqual(journal,[['save','最后一次中文修改'],['clear']]);
});

test('deferred draft refusal is flagged without modifying source text', async () => {
  const {createRecoveryCoordinator} = await import('../src/renderer/session-recovery.js');
  const session = {name:'合成.md',path:null,text:'新文档内容'};
  const statuses=[];
  const coordinator=createRecoveryCoordinator({
    async saveDraft(){return false}, async clearDraft(){return false}
  },{getSession:()=>session,isDirty:()=>true,setStatus:(...x)=>statuses.push(x),delay:10000});
  coordinator.changed();
  assert.equal(await coordinator.flush(), false);
  assert.equal(await coordinator.clear(), false);
  assert.equal(session.text,'新文档内容');
  assert.deepEqual(statuses.at(-1),['保留以前的草稿',true]);
});
