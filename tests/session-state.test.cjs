'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const files = require('../src/main/file-utils.cjs');
const { SessionState, STATE_NAME, MAX_STATE_BYTES, MAX_RECENT } = require('../src/main/session-state.cjs');

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'markdown-session-state-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  const dir = path.join(root, 'docs');
  await fs.mkdir(dir);
  const file = path.join(dir, '测试.md');
  const bytes = files.encodeDocument('原文\n第二行', { eol: '\r\n', encoding: 'utf16be', bom: true });
  await fs.writeFile(file, bytes);
  const record = await files.readDocument(file);
  // Resolve tmpdir symlinks on macOS/Linux.
  const state = new SessionState(profile);
  return { state, profile, dir, file: record.path, bytes, record, stateFile: path.join(profile, STATE_NAME) };
}
function draftOf(record, text = '恢复内容\n另一个段落') {
  const { path, name, bom, eol, encoding, mtimeMs } = files.toFileInfo(record);
  return { path, name, text, bom, eol, encoding, mtimeMs };
}
function untitled(text = '草稿') {
  return { path: null, name: '未命名.md', text, bom: false, eol: 'LF', encoding: 'utf8', mtimeMs: null };
}

test('saved draft survives restart, restores only after consent, preserves source bytes and encoding', async (t) => {
  const f = await fixture(t);
  assert.equal(await f.state.saveDraft(draftOf(f.record), f.record), true);
  assert.deepEqual(await fs.readFile(f.file), f.bytes);
  const next = new SessionState(f.profile);
  let calls = 0;
  const out = await next.recoverDraft(async (meta) => {
    calls++;
    assert.deepEqual(Object.keys(meta).sort(), ['name', 'updatedAt']);
    assert.equal(meta.name, path.basename(f.file));
    return 'restore';
  });
  assert.equal(calls, 1);
  assert.equal(out.info.path, f.file);
  assert.equal(out.info.text, draftOf(f.record).text);
  assert.equal(out.info.bom, true);
  assert.equal(out.info.eol, '\r\n');
  assert.equal(out.info.encoding, 'utf16be');
  assert.equal(out.info.mtimeMs, f.record.stat.mtimeMs);
  assert.equal(out.info.recovered, true);
  assert.equal(out.info.conflict, false);
  assert.equal(out.record.sha256, f.record.sha256);
  assert.deepEqual(await fs.readFile(f.file), f.bytes);
  assert.equal(await next.recoverDraft(() => { throw new Error('already resolved'); }), null);
  assert.equal(await next.clearDraft(), false, 'restoring alone must not clear durable draft');
});
test('untitled draft restores detached; explicit discard removes it', async (t) => {
  const f = await fixture(t);
  await f.state.saveDraft(untitled('独立内容'), null);
  const next = new SessionState(f.profile);
  const restored = await next.recoverDraft(() => 'restore');
  assert.equal(restored.info.path, null);
  assert.equal(restored.info.originalPath, null);
  assert.equal(restored.info.mtimeMs, null);
  assert.equal(restored.info.text, '独立内容');
  assert.equal(restored.info.conflict, false);
  assert.equal(restored.record, null);
  const third = new SessionState(f.profile);
  assert.equal(await third.recoverDraft(() => 'discard'), null);
  assert.equal(await new SessionState(f.profile).recoverDraft(() => { throw new Error('draft cleared'); }), null);
});
test('later defers without allowing unrelated save, clear or overwrite, and recent remains usable', async (t) => {
  const f = await fixture(t);
  await f.state.saveDraft(untitled('上一会话未保存'), null);
  const next = new SessionState(f.profile);
  assert.equal(await next.recoverDraft(() => 'later'), null);
  assert.equal(await next.clearDraft({ cleanCurrent: {path:null,name:'未命名.md'} }), false);
  assert.equal(await next.captureClear(), null);
  assert.equal(await next.grantClear(0), false);
  assert.equal(await next.saveDraft(untitled('其他文件内容'), null), false);
  await next.rememberRecent(f.file);
  assert.equal((await next.listRecent())[0].path, f.file);
  assert.equal((await next.recoverDraft(() => 'restore')).info.text, '上一会话未保存');
});
test('external alteration, deletion and replacement cause detached recovery, never authorize overwrite', async (t) => {
  const f = await fixture(t);
  await f.state.saveDraft(draftOf(f.record), f.record);
  await fs.writeFile(f.file, 'changed by another program');
  // Even if the external program restores the mtime, content+identity differ.
  await fs.utimes(f.file, new Date(), new Date(f.record.stat.mtimeMs));
  const verify = async () => {
    const restored = await new SessionState(f.profile).recoverDraft(() => 'restore');
    assert.equal(restored.info.path, null);
    assert.equal(restored.info.mtimeMs, null);
    assert.equal(restored.info.originalPath, f.file);
    assert.equal(restored.info.conflict, true);
    assert.equal(restored.record, null);
    assert.equal(restored.info.text, draftOf(f.record).text);
  };
  await verify();
  assert.equal(await fs.readFile(f.file, 'utf8'), 'changed by another program');
  await fs.unlink(f.file);
  await verify();
  await fs.writeFile(f.file, f.bytes); // identical bytes, but new inode or ctime
  await verify();
  assert.deepEqual(await fs.readFile(f.file), f.bytes);
});
test('draft input validates exact shape, type, size, path, authorized version, encoding', async (t) => {
  const f = await fixture(t);
  const valid = draftOf(f.record);
  for (const bad of [
    { ...valid, extra: true }, { ...valid, text: 42 }, { ...valid, text: '\0' },
    { ...valid, text: 'a'.repeat(files.MAX_DOCUMENT_BYTES + 1) },
    { ...valid, path: '../else.md' }, { ...valid, name: 'other.md' },
    { ...valid, mtimeMs: Number.NaN }, { ...valid, mtimeMs: valid.mtimeMs + 1 },
    { ...valid, encoding: 'gbk' }, { ...valid, bom: false }, { ...valid, eol: 'bad' },
    { ...untitled(), name: '../evil.md' }, { ...untitled(), mtimeMs: 0 }
  ]) await assert.rejects(async () => f.state.saveDraft(bad, f.record));
  await assert.rejects(async () => f.state.saveDraft(valid, null), /未授权/);
  const evil = path.join(f.dir, 'unselected.md');
  await fs.writeFile(evil, 'sensitive synthetic data');
  assert.equal(await f.state.openRecent(evil), null);
  await assert.rejects(async () => f.state.saveDraft({ ...valid,path:evil,name:path.basename(evil) }, f.record), /未授权/);
  assert.equal(await f.state.saveDraft(valid, f.record), true);
  assert.deepEqual(await fs.readFile(f.file), f.bytes);
});
test('clear requires verified save/discard ticket and refuses newer drafts and other clean documents', async (t) => {
  const f = await fixture(t);
  await f.state.saveDraft(draftOf(f.record, 'one'), f.record);
  const oldTicket = await f.state.captureClear();
  await f.state.saveDraft(draftOf(f.record, 'two'), f.record);
  assert.equal(await f.state.grantClear(oldTicket), false);
  assert.equal(await f.state.clearDraft(), false);
  assert.equal(await f.state.clearDraft({cleanCurrent:{path:null,name:'未命名.md'}}), false);
  assert.equal(await f.state.clearDraft({cleanCurrent:{path:f.file,name:'other.md'}}), false);
  const current = await f.state.captureClear();
  assert.equal(await f.state.grantClear(current), true);
  assert.equal(await f.state.clearDraft(), true);
  await f.state.saveDraft(draftOf(f.record, 'undo me'), f.record);
  assert.equal(await f.state.clearDraft({cleanCurrent:{path:f.file,name:path.basename(f.file)}}), true);
  assert.equal(await new SessionState(f.profile).recoverDraft(() => { throw new Error('cleared'); }), null);
});
test('serialized concurrent draft writes preserve latest content and bounded recent MRU', async (t) => {
  const f = await fixture(t);
  await Promise.all([f.state.saveDraft(untitled('first'), null), f.state.saveDraft(untitled('last'), null)]);
  for (let i = 0; i < MAX_RECENT + 2; i++) {
    const p = path.join(f.dir, 'recent-' + i + '.md');
    await fs.writeFile(p, String(i));
    await f.state.rememberRecent((await files.readDocument(p)).path);
  }
  const list = await f.state.listRecent();
  assert.equal(list.length, MAX_RECENT);
  assert.equal(list[0].name, 'recent-13.md');
  assert.equal(list.at(-1).name, 'recent-2.md');
  await f.state.rememberRecent(list[3].path);
  const next = new SessionState(f.profile);
  assert.equal((await next.listRecent())[0].path, list[3].path);
  assert.equal((await next.openRecent(list[3].path)).text, '10');
  assert.equal((await next.recoverDraft(()=>'restore')).info.text, 'last');
  assert.deepEqual((await fs.readdir(f.profile)).filter((n)=>n.endsWith('.tmp')), []);
  if (process.platform !== 'win32') assert.equal((await fs.stat(f.stateFile)).mode & 0o777, 0o600);
});
test('recent path redirected to symlink is rejected without returning replacement content', async (t) => {
  const f = await fixture(t);
  await f.state.rememberRecent(f.file);
  await f.state.saveDraft(draftOf(f.record), f.record);
  const other = path.join(f.dir, 'unselected.md');
  await fs.writeFile(other, 'do not expose me');
  await fs.unlink(f.file);
  try { await fs.symlink(other, f.file, 'file'); }
  catch (e) { t.skip('cannot create synthetic symlink: ' + e.code); return; }
  const next = new SessionState(f.profile);
  await assert.rejects(next.openRecent(f.file), {name:'ConflictError'});
  assert.equal(await next.openRecent(other), null);
  const restored = await next.recoverDraft(() => 'restore');
  assert.equal(restored.info.path, null);
  assert.equal(restored.info.conflict, true);
});
test('corrupt, oversized or externally replaced state files are never overwritten', async (t) => {
  const f = await fixture(t);
  await fs.mkdir(f.profile);
  const bad = Buffer.from('{ malformed old data');
  await fs.writeFile(f.stateFile, bad);
  await assert.rejects(f.state.listRecent());
  await assert.rejects(f.state.saveDraft(untitled(), null));
  assert.deepEqual(await fs.readFile(f.stateFile), bad);
  const fd = await fs.open(f.stateFile, 'r+');
  await fd.truncate(MAX_STATE_BYTES + 1); await fd.close();
  await assert.rejects(new SessionState(f.profile).listRecent());
  assert.equal((await fs.stat(f.stateFile)).size, MAX_STATE_BYTES + 1);
  await fs.unlink(f.stateFile);
  const state = new SessionState(f.profile);
  await state.saveDraft(untitled('v1'), null);
  const replacement = Buffer.from('external replacement');
  await fs.writeFile(f.stateFile, replacement);
  await assert.rejects(state.saveDraft(untitled('v2'), null), {name:'ConflictError'});
  assert.deepEqual(await fs.readFile(f.stateFile), replacement);
});
