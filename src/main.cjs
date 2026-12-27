'use strict';

const { app, BrowserWindow, Menu, dialog, ipcMain, session, clipboard, nativeImage } = require('electron');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { fileURLToPath, pathToFileURL } = require('node:url');
const files = require('./main/file-utils.cjs');
const { SessionState, MAX_DRAFTS, LEGACY_TAB, validateTabId } = require('./main/session-state.cjs');
const { WorkspaceTree } = require('./main/workspace-tree.cjs');
const { ExternalOpenQueue } = require('./main/external-open.cjs');
const { createChallenge,validChallenge,LaunchAcknowledgement,conflictMessage } = require('./main/launch-ack.cjs');
const { ViewSettings } = require('./main/view-settings.cjs');
const assets = require('./main/assets.cjs');

const APP_NAME = 'Markdown Studio';
const APP_VERSION = app.getVersion();
const APP_TITLE = APP_NAME + ' ' + APP_VERSION;
const DIST = path.join(__dirname, '..', 'dist');
const INDEX = path.join(DIST, 'index.html');
const INDEX_URL = pathToFileURL(INDEX).href;
// The packaged primary executable carries the same multi-resolution ICO.
// Use a real resource path outside ASAR for Windows' native small/large window
// icons; the source PNG remains suitable for Linux development.
const ICON_DIR = app.isPackaged && typeof process.resourcesPath === 'string'
  ? process.resourcesPath : path.join(__dirname, '..', 'assets');
const WINDOW_ICON = path.join(ICON_DIR, process.platform === 'win32' ? 'app.ico' : 'app.png');

let writeQueue = Promise.resolve();
const MAX_EXPORT_BYTES = 64 * 1024 * 1024;
const channel = (name) => 'markdown-studio:' + name;
let mainWindow = null;
let documentDirty = false;
let currentDocument = null;
let localState = null;
let viewSettings = null;
const workspace = new WorkspaceTree();
let multiMode = false;
let openTabs = new Map();
let activeTabId = null;
const MAX_AUTHORIZED = MAX_DRAFTS + 8;
let dialogBusy = false;
let closeBusy = false;
let allowCloseOnce = false;
let closeProbeReady = false;
let pendingCloseProbe = null;
const CLOSE_PROBE_TIMEOUT_MS = 6000;
const authorized = new Map();

app.setName(APP_NAME);
// Test/support automation may isolate the profile explicitly; no privilege changes.
if (process.env.MARKDOWN_STUDIO_USER_DATA) {
  const userData = files.validatePath(process.env.MARKDOWN_STUDIO_USER_DATA);
  app.setPath('userData', userData);
}
// Do not let parallel processes with the same profile overwrite each other's
// durable recovery data.
const externalOpen = new ExternalOpenQueue({ packaged: app.isPackaged });
const launchRequest = createChallenge(APP_VERSION);
const launchAck = new LaunchAcknowledgement(app.getPath('userData'));
const ownsProfile = app.requestSingleInstanceLock(launchRequest);
if (!ownsProfile) {
  // Older releases ignore additionalData and do not acknowledge this exact
  // nonce. Never silently leave the user looking at a different version.
  void (async () => {
    try {
      let acknowledged = false;
      try { acknowledged = await launchAck.waitFor(launchRequest); } catch {}
      if (!acknowledged) {
        const info = conflictMessage(APP_VERSION);
        // Electron supports this native Windows dialog even before ready;
        // the rejected instance never creates the main window or binds IPC.
        try { dialog.showErrorBox(info.title, info.message); }
        catch {
          // Do not fall back to the old silent failure if a platform's
          // pre-ready error dialog happens to be unavailable.
          try {
            await app.whenReady();
            await dialog.showMessageBox({type:'warning',title:info.title,message:info.message,buttons:['确定']});
          } catch { console.error(info.title + '\n' + info.message); }
        }
      }
    } finally { app.quit(); }
  })().catch(() => {});
} else {
  externalOpen.enqueue(process.argv);
  app.on('second-instance', (_event, argv, _cwd, request) => {
    const recognized = validChallenge(request);
    const differentVersion = recognized && request.version !== APP_VERSION;
    // Preserve legacy Open-with forwarding. A known request from a different
    // new version is not opened in the wrong version; its launcher will warn.
    const queued = !differentVersion && externalOpen.enqueue(argv, { forwarded: true });
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
      if (queued) mainWindow.webContents.send(channel('externalOpen'));
    }
    // A misplaced or rejected explicit request is not an ordinary duplicate
    // launch. Do not acknowledge it as successfully handed off.
    const fileRequested = Array.isArray(argv) && argv.slice(1).includes('--open-with');
    if (recognized && !differentVersion && (!fileRequested || queued)) {
      void launchAck.acknowledge(request, APP_VERSION);
    }
  });
}

function safeName(input, defaultName) {
  if (typeof input !== 'string') return defaultName;
  const leaf = input.replace(/\\/g, '/').split('/').pop().replace(/[<>:"|?*\u0000-\u001f]/g, '_').trim().slice(0, 180);
  return leaf || defaultName;
}
function windowTitle(name,dirty=false) {
  return (dirty ? '● ' : '') + safeName(name, '未命名.md') + ' - ' + APP_TITLE;
}
function defaultNameWithExtension(name, extensions, fallback) {
  const safe = safeName(name, fallback);
  return extensions.includes(path.extname(safe).toLowerCase()) ? safe : safe.replace(/\.[^.]+$/, '') + extensions[0];
}
function appendSelectedExtension(filename, ext) {
  return path.extname(filename) ? filename : filename + ext;
}
function remember(record) {
  const key = files.fileKey(record.path);
  authorized.delete(key);
  authorized.set(key, record);
  trimAuthorized();
  return files.toFileInfo(record);
}
function trimAuthorized() {
  const pinned = new Set([...openTabs.values()].flatMap((tab) => tab.path ? [files.fileKey(tab.path)] : []));
  while (authorized.size > MAX_AUTHORIZED) {
    const evict = [...authorized.keys()].find((key) => !pinned.has(key));
    if (!evict) break;
    authorized.delete(evict);
  }
}
async function rememberOpened(record, { refresh = false } = {}) {
  // Reopening an existing tab selects that editor: don't replace its original
  // authorized baseline if another program changed the file in the meantime.
  const pinned = !refresh && activeDocumentPath(record.path) && recordFor(record.path);
  const info = pinned ? files.toFileInfo(pinned) : remember(record);
  // A corrupt or unavailable local recovery profile must not prevent opening
  // or saving a user-selected document.
  try { await localState.rememberRecent(record.path); } catch {}
  return info;
}
async function clearTicket(tabId = LEGACY_TAB) {
  return localState.captureClear(tabId).catch(() => null);
}
async function grantClear(ticket, tabId = LEGACY_TAB) {
  return localState.grantClear(ticket, tabId).catch(() => false);
}
function recordFor(pathFromRenderer) {
  try { return authorized.get(files.fileKey(files.validatePath(pathFromRenderer))) || null; }
  catch { return null; }
}
function tabState(id = LEGACY_TAB) {
  if (multiMode || id !== LEGACY_TAB) return openTabs.get(id) || null;
  return currentDocument ? { id: LEGACY_TAB, ...currentDocument, dirty: documentDirty } :
    { id: LEGACY_TAB, path: null, name: '未命名.md', dirty: documentDirty, editVersion: 0 };
}
function activeDocumentPath(filename) {
  try {
    const p = files.fileKey(files.validatePath(filename));
    return multiMode ? [...openTabs.values()].some((tab) => tab.path && files.fileKey(tab.path) === p) :
      Boolean(currentDocument?.path && files.fileKey(currentDocument.path) === p);
  } catch { return false; }
}
function elsewhereOpen(filename, tabId) {
  if (!multiMode) return false;
  const key = files.fileKey(filename);
  return [...openTabs.values()].some((tab) => tab.id !== tabId && tab.path && files.fileKey(tab.path) === key);
}
function tabRecord(args, tabId, { legacy = false } = {}) {
  const record = recordFor(args.path);
  if (!record) return null;
  if (!legacy && (multiMode || tabId !== LEGACY_TAB)) {
    const tab = tabState(tabId);
    if (!tab?.path || files.fileKey(tab.path) !== files.fileKey(record.path)) return null;
  }
  return record;
}
function assetRecord(filename) {
  const record = recordFor(filename);
  return record && (!multiMode || activeDocumentPath(record.path)) ? record : null;
}
function updateTitle() {
  const tab = activeTabId ? openTabs.get(activeTabId) : currentDocument;
  mainWindow.setTitle(windowTitle(tab?.name, documentDirty));
}
function setTabs(args) {
  if (!args || typeof args !== 'object' || !Array.isArray(args.tabs) || args.tabs.length > MAX_DRAFTS) {
    throw new Error('无效的窗口标签页状态。');
  }
  const next = new Map();
  const paths = new Set();
  for (const tab of args.tabs) {
    if (!tab || typeof tab !== 'object' || !Object.hasOwn(tab, 'id') || typeof tab.name !== 'string' || tab.name.length < 1 ||
        tab.name.length > 255 || typeof tab.dirty !== 'boolean') throw new Error('无效的标签页信息。');
    const id = validateTabId(tab.id);
    const editVersion = tab.editVersion === undefined ? 0 : tab.editVersion;
    if (!Number.isSafeInteger(editVersion) || editVersion < 0) throw new Error('无效的编辑版本。');
    if (next.has(id)) throw new Error('重复的标签页。');
    let p = null;
    if (tab.path !== null) {
      const rec = recordFor(tab.path);
      if (!rec || path.basename(rec.path) !== tab.name || paths.has(files.fileKey(rec.path))) {
        throw new Error('标签页文件未授权或重复打开。');
      }
      p = rec.path;
      paths.add(files.fileKey(p));
    }
    next.set(id, { id, path: p, name: tab.name, dirty: tab.dirty, editVersion });
  }
  if (!Object.hasOwn(args, 'activeId')) throw new Error('活动标签页缺失。');
  const active = next.size === 0 && args.activeId === null ? null : validateTabId(args.activeId);
  if (next.size && !next.has(active)) throw new Error('活动标签页不存在。');
  if (!next.size && active !== null) throw new Error('空窗口不能设置活动标签。');
  multiMode = true;
  openTabs = next;
  activeTabId = active;
  currentDocument = active ? next.get(active) : null;
  documentDirty = [...next.values()].some((tab) => tab.dirty);
  trimAuthorized();
  updateTitle();
  return true;
}
function finishCloseProbe(status) {
  const probe = pendingCloseProbe;
  if (!probe) return;
  pendingCloseProbe = null;
  clearTimeout(probe.timer);
  probe.resolve(status);
}
function requestCloseSnapshot(win) {
  if (!closeProbeReady) return Promise.resolve('legacy');
  if (win.isDestroyed() || pendingCloseProbe) return Promise.resolve('deferred');
  return new Promise((resolve) => {
    const nonce = crypto.randomUUID();
    const timer = setTimeout(() => finishCloseProbe('timeout'), CLOSE_PROBE_TIMEOUT_MS);
    pendingCloseProbe = { nonce, win, resolve, timer };
    try { win.webContents.send(channel('closeProbe'), nonce); }
    catch { finishCloseProbe('timeout'); }
  });
}
async function askForceClose() {
  const answer = await dialog.showMessageBox(mainWindow, {
    type: 'warning', title: '编辑器未响应',
    message: '尚未取得最新编辑状态，不能确认文档已保存。',
    detail: '建议取消并返回编辑器保存。强制退出会保留已写入的草稿，但最新编辑可能尚未得到保护。',
    buttons: ['取消', '强制退出'], defaultId: 0, cancelId: 0, noLink: true
  });
  return answer.response === 1;
}
function tabSnapshot() {
  return (multiMode ? [...openTabs.values()] : [tabState()]).map((tab) => ({
    id: tab.id, path: tab.path, name: tab.name, dirty: tab.dirty, editVersion: tab.editVersion || 0
  }));
}
function windowUnchanged(snapshot) { return JSON.stringify(tabSnapshot()) === JSON.stringify(snapshot); }
function sameTabSnapshot(snapshot, tab) {
  return tab && snapshot.id === tab.id && snapshot.path === tab.path && snapshot.name === tab.name &&
    snapshot.dirty === tab.dirty && (snapshot.editVersion || 0) === (tab.editVersion || 0);
}
function authenticated(event) {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) throw new Error('不允许的操作来源。');
  const frame = event.senderFrame;
  let correctUrl = false;
  try { correctUrl = files.fileKey(fileURLToPath(frame?.url || '')) === files.fileKey(fileURLToPath(INDEX_URL)); } catch {}
  if (!frame || frame.parent || !correctUrl) throw new Error('不允许的子窗口请求。');
}
function queueWrite(handler) {
  // All writes from concurrent save requests run in order; a stale mtime on a
  // queued save is a conflict instead of racing the previously committed save.
  const task = writeQueue.then(handler, handler);
  writeQueue = task.catch(() => {});
  return task;
}
function ipcCall(name, handler) {
  ipcMain.handle(channel(name), async (event, ...args) => {
    authenticated(event);
    return handler(...args);
  });
}

function fileAllowedByRoot(root, url) {
  try {
    const f = fileURLToPath(url);
    // The first lexical check blocks access without probing other paths.
    if (!files.within(root, f)) return false;
    return files.within(fs.realpathSync(root), fs.realpathSync(f));
  } catch { return false; }
}
function configureRestrictedSession(ses, allowFile) {
  ses.webRequest.onBeforeRequest((details, callback) => {
    let ok = false;
    try {
      const url = new URL(details.url);
      if (url.protocol === 'file:') ok = allowFile(details.url);
      else ok = url.protocol === 'data:' || url.protocol === 'blob:' || details.url === 'about:blank';
    } catch {}
    callback({ cancel: !ok });
  });
  ses.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
  ses.setPermissionCheckHandler(() => false);
  ses.on('will-download', (event) => event.preventDefault());
}
function restrictContents(wc) {
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  wc.on('will-navigate', (event) => event.preventDefault());
  wc.on('will-frame-navigate', (event) => event.preventDefault());
  wc.on('will-redirect', (event) => event.preventDefault());
  wc.on('will-attach-webview', (event) => event.preventDefault());
}

async function exclusiveDialog(callback) {
  if (dialogBusy) return null;
  dialogBusy = true;
  try { return await callback(); }
  finally { dialogBusy = false; }
}
async function confirmDiscard(tabs = []) {
  const names = tabs.slice(0, 8).map((tab) => '• ' + safeName(tab.name, '未命名.md'));
  const more = tabs.length > names.length ? '\n… 另有 ' + (tabs.length - names.length) + ' 个标签页' : '';
  const result = await dialog.showMessageBox(mainWindow, {
    type: 'warning',
    title: '未保存的修改',
    message: tabs.length > 1 ? tabs.length + ' 个标签页尚未保存。' : '当前文档尚未保存。',
    detail: (names.length ? names.join('\n') + more + '\n\n' : '') +
      '如果继续，未保存的更改将丢失。选择取消可以返回编辑或先保存。',
    buttons: ['取消', '不保存'],
    defaultId: 0,
    cancelId: 0,
    noLink: true
  });
  return result.response === 1;
}
async function confirmOverwrite(dest) {
  if (!dest.stat) return true;
  const result = await dialog.showMessageBox(mainWindow, {
    type: 'warning',
    title: '覆盖已有文件',
    message: '目标文件已存在，是否覆盖？',
    detail: path.basename(dest.path),
    buttons: ['取消', '覆盖'],
    defaultId: 0,
    cancelId: 0,
    noLink: true
  });
  return result.response === 1;
}
async function chooseDestination({ title, suggestedName, extensions, fallback }) {
  return exclusiveDialog(async () => {
    const filter = extensions.map((x) => x.slice(1));
    const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
      title,
      defaultPath: defaultNameWithExtension(suggestedName, extensions, fallback),
      filters: [{ name: filter.map((x) => x.toUpperCase()).join('/'), extensions: filter }],
      properties: ['showOverwriteConfirmation']
    });
    if (canceled || !filePath) return null;
    const dest = await files.destinationInfo(appendSelectedExtension(filePath, extensions[0]), new Set(extensions));
    if (!await confirmOverwrite(dest)) return null;
    return dest;
  });
}
async function writeDestination(dest, bytes, guard = () => true) {
  return files.atomicWrite(dest.path, bytes, {
    beforeCommit: async () => guard() && await files.destinationUnchanged(dest),
    exists: !!dest.stat,
    mode: dest.stat?.mode
  });
}

const EXPORT_CSP = [
  "default-src 'none'", "script-src 'none'", "connect-src 'none'", "object-src 'none'",
  "base-uri 'none'", "frame-src 'none'", "form-action 'none'", "media-src data:",
  "style-src 'unsafe-inline'", "img-src data:", "font-src data:"
].join('; ');
function securedExportHtml(input) {
  files.validateText(input, MAX_EXPORT_BYTES);
  const meta = '<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="' + EXPORT_CSP + '">';
  let html = input.replace(/^\uFEFF/, '');
  if (/<meta\b[^>]*\bhttp-equiv\s*=\s*(?:"\s*refresh\s*"|'\s*refresh\s*'|refresh\b)/i.test(html)) {
    throw new Error('导出内容不能包含自动跳转指令。');
  }
  // Emit the policy ahead of the first potentially executable resource rather
  // than trusting a supplied head or preserving a potentially permissive CSP.
  const head = /^\s*(?:<!doctype\s+html\s*>\s*)?(?:<html(?:\s+[^<>]*)?>\s*)?<head(?:\s+[^<>]*)?>/i.exec(html);
  if (head) return '<!doctype html>\n<html lang="zh-CN"><head>' + meta + html.slice(head[0].length);
  html = html.replace(/^\s*<!doctype\s+html\s*>\s*/i, '');
  return '<!doctype html>\n<html lang="zh-CN"><head>' + meta +
    '<meta charset="utf-8"></head><body>' + html + '</body></html>';
}
async function makePdf(html) {
  // On Windows TEMP can use an 8.3 alias. Print from the same canonical
  // directory used when verifying the isolated renderer's local file.
  const tmpRoot = await fsp.mkdtemp(path.join(await fsp.realpath(os.tmpdir()), 'markdown-studio-pdf-'));
  const tempFile = path.join(tmpRoot, 'export.html');
  let printer = null;
  let ses = null;
  try {
    await fsp.writeFile(tempFile, html, { flag: 'wx', encoding: 'utf8' });
    const partition = 'markdown-studio-pdf-' + crypto.randomUUID();
    ses = session.fromPartition(partition);
    const allowedFile = files.fileKey(await fsp.realpath(tempFile));
    configureRestrictedSession(ses, (url) => {
      try { return files.fileKey(fs.realpathSync(fileURLToPath(url))) === allowedFile; } catch { return false; }
    });
    printer = new BrowserWindow({
      show: false,
      width: 1080,
      height: 1300,
      backgroundColor: '#ffffff',
      webPreferences: {
        partition,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
        javascript: false,
        devTools: false,
        webviewTag: false
      }
    });
    restrictContents(printer.webContents);
    await printer.loadFile(tempFile);
    // printToPDF awaits the print pipeline; the input is offline and contains
    // only inline assets. JS is disabled in this isolated print window.
    return await printer.webContents.printToPDF({
      printBackground: true,
      pageSize: 'A4',
      preferCSSPageSize: true,
      displayHeaderFooter: false
    });
  } finally {
    if (printer && !printer.isDestroyed()) printer.destroy();
    if (ses) {
      // Drop request handler and purge this isolated ephemeral print session.
      ses.webRequest.onBeforeRequest(null);
      await ses.clearStorageData().catch(() => {});
    }
    await fsp.unlink(tempFile).catch(() => {});
    await fsp.rmdir(tmpRoot).catch(() => {});
  }
}
function clipboardPng(dataUrl) {
  if (typeof dataUrl !== 'string' || dataUrl.length > 34 * 1024 * 1024) return false;
  const match = /^data:image\/png;base64,([a-z0-9+/]+={0,2})$/i.exec(dataUrl);
  if (!match || match[1].length % 4 !== 0) return false;
  const data = Buffer.from(match[1], 'base64');
  if (data.length < 33 || data.length > 24 * 1024 * 1024 || !files.validImageBytes(data, 'image/png') ||
      data.toString('ascii', 12, 16) !== 'IHDR' || data.readUInt32BE(8) !== 13) return false;
  const w = data.readUInt32BE(16), h = data.readUInt32BE(20);
  if (w < 1 || h < 1 || w > 16384 || h > 16384 || w * h > 64 * 1024 * 1024) return false;
  try {
    const image = nativeImage.createFromBuffer(data);
    if (image.isEmpty()) return false;
    clipboard.writeImage(image);
    return true;
  } catch { return false; }
}

function registerIpc() {
  ipcCall('getViewMode', () => viewSettings.get());
  ipcCall('setViewMode', (value) => viewSettings.set(value));
  ipcCall('openFile', async () => exclusiveDialog(async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: '打开 Markdown',
      properties: ['openFile'],
      filters: [{ name: 'Markdown 和文本', extensions: [...files.DOC_EXTENSIONS].map((ext) => ext.slice(1)) }]
    });
    if (result.canceled || !result.filePaths?.[0]) return null;
    return rememberOpened(await files.readDocument(result.filePaths[0]));
  }));

  ipcCall('drainExternalOpen', async () => {
    const result = [];
    for (const filename of externalOpen.drain()) {
      try {
        const record = await files.readDocument(filename, { canonicalOnly: true });
        result.push(await rememberOpened(record));
      } catch {
        // The file was explicitly chosen through the OS, but was missing,
        // redirected or unsupported by the time it was opened.
        dialog.showErrorBox(APP_NAME, '无法打开：' + safeName(path.basename(filename), 'Markdown 文档'));
      }
    }
    return result;
  });
  ipcCall('openFolder', () => exclusiveDialog(async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: '打开 Markdown 文件夹', properties: ['openDirectory']
    });
    if (result.canceled || !result.filePaths?.[0]) return null;
    return workspace.openRoot(result.filePaths[0]);
  }));
  ipcCall('refreshFolder', (rootPath) => workspace.refresh(rootPath));
  ipcCall('openFolderFile', async (args) => {
    try {
      const record = await workspace.openDocument(args);
      return record ? await rememberOpened(record) : null;
    } catch { return null; }
  });
  ipcCall('closeFolder', (rootPath) => workspace.close(rootPath));

  ipcCall('listRecent', async () => localState.listRecent().catch(() => []));
  ipcCall('openRecent', async (requested) => {
    // Only a previously authorized canonical document path is eligible.
    try {
      const record = await localState.openRecent(requested);
      return record ? await rememberOpened(record) : null;
    } catch { return null; }
  });
  ipcCall('saveDraft', async (args) => {
    if (!args || typeof args !== 'object') return false;
    try {
      const tabId = validateTabId(args.tabId);
      if (multiMode || tabId !== LEGACY_TAB) {
        const tab = tabState(tabId);
        if (!tab || tab.name !== args.name || (tab.path === null ? args.path !== null :
            typeof args.path !== 'string' || files.fileKey(tab.path) !== files.fileKey(args.path))) return false;
      }
      return await localState.saveDraft(args, args.path === null ? null : tabRecord(args, tabId));
    } catch { return false; }
  });
  ipcCall('clearDraft', async (requestedId) => {
    try {
      const tabId = validateTabId(requestedId);
      const tab = tabState(tabId);
      return await localState.clearDraft({ tabId, cleanCurrent: tab && !tab.dirty ? tab : null });
    } catch { return false; }
  });
  ipcCall('recoverDrafts', async () => {
    if (closeBusy || documentDirty) return [];
    const results = await exclusiveDialog(() => localState.recoverDrafts(async (pending) => {
      const sample = pending.slice(0, 8).map((item) => '• ' + safeName(item.name, '未命名.md'));
      if (pending.length > sample.length) sample.push('… 另有 ' + (pending.length - sample.length) + ' 个草稿');
      const answer = await dialog.showMessageBox(mainWindow, {
        type: 'question', title: '恢复未保存的草稿',
        message: '发现上次未保存的 ' + pending.length + ' 个草稿。',
        detail: sample.join('\n') + '\n\n只恢复编辑器内容，不会修改原文件。若原文件已改变，恢复内容须另存。',
        buttons: ['恢复全部草稿', '放弃全部草稿', '下次启动再恢复'],
        defaultId: 0, cancelId: 2, noLink: true
      });
      return answer.response === 0 ? 'restore' : answer.response === 1 ? 'discard' : 'later';
    }));
    if (!results?.length) return [];
    const tabs = [];
    for (const result of results) {
      if (result.record) remember(result.record);
      tabs.push({ id: result.info.tabId, path: result.info.path, name: result.info.name, dirty: true });
    }
    setTabs({ activeId: tabs[0].id, tabs });
    return results.map((result) => result.info);
  });
  ipcCall('recoverDraft', async () => {
    if (closeBusy || documentDirty) return null;
    const result = await exclusiveDialog(() => localState.recoverDraft(async ({ name, updatedAt }) => {
      const answer = await dialog.showMessageBox(mainWindow, {
        type: 'question', title: '恢复未保存的草稿',
        message: '发现上次未保存的编辑内容：' + safeName(name, '未命名.md'),
        detail: '草稿时间：' + new Date(updatedAt).toLocaleString('zh-CN') +
          '\n只恢复编辑器内容，不会修改原文件。若原文件已改变，恢复内容须另存。',
        buttons: ['恢复草稿', '放弃草稿', '下次启动再恢复'],
        defaultId: 0, cancelId: 2, noLink: true
      });
      return answer.response === 0 ? 'restore' : answer.response === 1 ? 'discard' : 'later';
    }));
    if (!result) return null;
    if (result.record) remember(result.record);
    documentDirty = true;
    currentDocument = { path: result.info.path, name: result.info.name };
    mainWindow.setTitle(windowTitle(result.info.name, true));
    return result.info;
  });

  ipcCall('saveFile', (args) => queueWrite(async () => {
    if (!args || typeof args !== 'object') throw new Error('无效的保存请求。');
    const tabId = validateTabId(args.tabId);
    const record = tabRecord(args, tabId, { legacy: args.tabId === undefined });
    if (!record) throw new Error('目标文件未授权，必须从打开或另存为对话框选择。');
    const bytes = files.saveData(record, args.text);
    const ticket = await clearTicket(tabId);
    if (!await files.unchanged(record, args.mtimeMs)) return { conflict: true };
    // No write at all for unchanged documents (preserve bytes and timestamps).
    if (bytes.equals(record.bytes)) {
      await grantClear(ticket, tabId);
      return files.toFileInfo(record);
    }
    try {
      await files.atomicWrite(record.path, bytes, {
        beforeCommit: () => files.unchanged(record, args.mtimeMs),
        exists: true,
        mode: record.stat.mode
      });
      const info = await rememberOpened(await files.readDocument(record.path), { refresh: true });
      await grantClear(ticket, tabId);
      return info;
    } catch (e) {
      if (e instanceof files.ConflictError) return { conflict: true };
      throw e;
    }
  }));
  ipcCall('saveAs', async (args) => {
    if (!args || typeof args !== 'object') throw new Error('无效的另存请求。');
    const tabId = validateTabId(args.tabId);
    const tab = tabState(tabId);
    if (args.tabId !== undefined && !tab) throw new Error('标签页已关闭。');
    const text = files.validateText(args.text);
    const dest = await chooseDestination({
      title: '另存 Markdown', suggestedName: args.suggestedName,
      extensions: [...files.DOC_EXTENSIONS], fallback: '未命名.md'
    });
    if (!dest) return null;
    if (elsewhereOpen(dest.path, tabId)) return { conflict: true, openInAnotherTab: true };
    // Encoding is optional in the public contract, for UTF-16 callers.
    const format = { bom: args.bom === true, eol: files.normalizedEol(args.eol), encoding: files.normalizedEncoding(args.encoding) };
    const suppliedSource = args.sourcePath || (multiMode ? tab?.path : null);
    const source = suppliedSource ? tabRecord({ path: suppliedSource }, tabId, { legacy: args.tabId === undefined }) : null;
    if (suppliedSource && !source) throw new Error('原文档未授权或标签页已改变。');
    const bytes = source && source.text === files.normalize(text) ? source.bytes :
      files.encodeDocument(text, source || format);
    return queueWrite(async () => {
      if (elsewhereOpen(dest.path, tabId)) return { conflict: true, openInAnotherTab: true };
      const ticket = await clearTicket(tabId);
      const txn = source ? await assets.migrateReferencedAssets(source, dest.path, text, {
        destinationParentIdentity: dest.parentIdentity
      }) : null;
      try { await writeDestination(dest, bytes, () => !elsewhereOpen(dest.path, tabId)); }
      catch (error) {
        await txn?.rollback().catch(() => {});
        if (error instanceof files.ConflictError) return { conflict: true, ...(elsewhereOpen(dest.path, tabId) ? { openInAnotherTab: true } : {}) };
        throw error;
      }
      const info = await rememberOpened(await files.readDocument(dest.path), { refresh: true });
      await grantClear(ticket, tabId);
      return info;
    });
  });
  ipcCall('readAsset', async (args) => {
    if (!args || typeof args !== 'object') return null;
    return files.readLocalAsset(assetRecord(args.docPath), args.relativePath);
  });
  ipcCall('importAssets', async (args) => {
    const rec = assetRecord(args?.documentPath);
    const kind = args?.kind;
    if (!rec || !['image', 'video', 'attachment'].includes(kind)) throw new Error('请先保存并打开目标 Markdown。');
    const filters = [{
      name: kind === 'image' ? '图片' : kind === 'video' ? '视频' : '附件',
      extensions: assets.EXTENSIONS[kind].map((ext) => ext.slice(1))
    }];
    return exclusiveDialog(async () => {
      const selected = await dialog.showOpenDialog(mainWindow, {
        title: '选择要导入的' + (kind === 'image' ? '图片' : kind === 'video' ? '视频' : '附件'),
        properties: ['openFile', 'multiSelections'], filters
      });
      if (selected.canceled || !selected.filePaths?.length) return [];
      if (selected.filePaths.length > 16) throw new Error('一次最多导入 16 个文件。');
      const results = [];
      for (const filename of selected.filePaths) {
        try { results.push(await assets.importAsset(rec, filename, kind)); }
        catch (error) { results.push({ name: safeName(path.basename(filename), '附件'), error: String(error?.message || '无法导入文件。').slice(0, 300) }); }
      }
      return results;
    });
  });
  ipcCall('importAssetBytes', async (args) => {
    const rec = assetRecord(args?.documentPath);
    const kind = args?.kind;
    const data = args?.bytes;
    if (!rec || !['image', 'video', 'attachment'].includes(kind) ||
        typeof args?.name !== 'string' || args.name.length > 255 ||
        !(data instanceof Uint8Array) || data.byteLength < 1 || data.byteLength > 20 * 1024 * 1024) {
      throw new Error('无效的资产或文件过大。');
    }
    return assets.importAssetBytes(rec, Buffer.from(data), args.name, kind);
  });
  ipcCall('resolveAsset', async (args) => {
    const rec = assetRecord(args?.documentPath);
    if (!rec || !['image', 'video', 'attachment'].includes(args?.kind)) return null;
    return assets.resolveAsset(rec, args.assetPath, args.kind);
  });
  ipcCall('readMedia', async (args) => {
    const rec = assetRecord(args?.docPath);
    if (!rec || !['video', 'attachment'].includes(args?.kind)) return null;
    const resolved = await assets.resolveAsset(rec, args.relativePath, args.kind);
    return resolved?.dataUrl || null;
  });
  ipcCall('saveAsset', async (args) => {
    const rec = assetRecord(args?.documentPath);
    if (!rec || !['image', 'video', 'attachment'].includes(args?.kind)) return null;
    const item = await assets.readAssetForDownload(rec, args.assetPath, args.kind);
    if (!item) return null;
    const ext = path.extname(item.name).toLowerCase() || '.bin';
    const dest = await chooseDestination({
      title: '保存附件', suggestedName: item.name, extensions: [ext], fallback: '附件' + ext
    });
    if (!dest) return null;
    if (activeDocumentPath(dest.path)) throw new Error('不能将附件覆盖到当前打开的 Markdown 文件。');
    await queueWrite(() => writeDestination(dest, item.bytes, () => !activeDocumentPath(dest.path)));
    return dest.path;
  });
  ipcCall('exportHtml', async (args) => {
    if (!args || typeof args !== 'object') throw new Error('无效的导出请求。');
    const html = securedExportHtml(args.html);
    const dest = await chooseDestination({ title: '导出 HTML', suggestedName: args.suggestedName, extensions: ['.html', '.htm'], fallback: '未命名.html' });
    if (!dest) return null;
    await queueWrite(() => writeDestination(dest, Buffer.from(html, 'utf8')));
    return dest.path;
  });
  ipcCall('exportPdf', async (args) => {
    if (!args || typeof args !== 'object') throw new Error('无效的导出请求。');
    const html = securedExportHtml(args.html);
    const dest = await chooseDestination({ title: '导出 PDF', suggestedName: args.suggestedName, extensions: ['.pdf'], fallback: '未命名.pdf' });
    if (!dest) return null;
    const pdf = await makePdf(html);
    if (!pdf || pdf.length < 5 || pdf.subarray(0, 5).toString('ascii') !== '%PDF-') throw new Error('PDF 生成失败。');
    await queueWrite(() => writeDestination(dest, pdf));
    return dest.path;
  });
  ipcCall('copyPng', async (args) => clipboardPng(args?.dataUrl));
  ipcCall('copyText', async (text) => {
    if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > 32 * 1024 * 1024) return false;
    clipboard.writeText(text);
    return true;
  });
  ipcCall('confirmDiscard', async (requestedId) => {
    let tabId;
    try { tabId = validateTabId(requestedId); } catch { return false; }
    const tab = tabState(tabId);
    if (!tab) return false;
    if (!tab.dirty) return true;
    if (dialogBusy || closeBusy) return false;
    const discarded = (await exclusiveDialog(() => confirmDiscard([tab]))) === true;
    if (!discarded || !sameTabSnapshot(tab, tabState(tabId))) return false;
    const ticket = await clearTicket(tabId);
    if (!sameTabSnapshot(tab, tabState(tabId))) return false;
    await grantClear(ticket, tabId);
    return sameTabSnapshot(tab, tabState(tabId));
  });
  ipcMain.on(channel('setOpenTabs'), (event, args) => {
    try { authenticated(event); setTabs(args); } catch {}
  });
  ipcMain.on(channel('closeProbeReady'), (event) => {
    try { authenticated(event); closeProbeReady = true; } catch {}
  });
  ipcMain.on(channel('closeProbeAck'), (event, args) => {
    try {
      authenticated(event);
      if (!pendingCloseProbe || pendingCloseProbe.win !== mainWindow || args?.nonce !== pendingCloseProbe.nonce) return;
      if (!args.snapshot) return finishCloseProbe('deferred');
      try { setTabs(args.snapshot); finishCloseProbe('ready'); }
      catch { finishCloseProbe('deferred'); }
    } catch {}
  });
  ipcMain.on(channel('setDocumentState'), (event, args) => {
    try {
      authenticated(event);
      if (!args || typeof args !== 'object' || multiMode) return;
      documentDirty = args.dirty === true;
      // Remember the currently displayed document identity for undo-to-base
      // cleanup. An arbitrary renderer-supplied path does not confer access.
      const record = args.path === null ? null : recordFor(args.path);
      currentDocument = typeof args.name === 'string' && args.name.length <= 255 &&
        (args.path === null || record) ? { name: args.name, path: record?.path ?? null,
          editVersion: Number.isSafeInteger(args.editVersion) && args.editVersion >= 0 ? args.editVersion : 0
        } : null;
      const name = safeName(args.name, '未命名.md');
      mainWindow.setTitle(windowTitle(name, documentDirty));
    } catch {}
  });
}

function menuAction(name) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel('menuAction'), name);
}
function menuItem(label, action, accelerator) {
  return { label, ...(accelerator ? { accelerator } : {}), click: () => menuAction(action) };
}
function buildMenu() {
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: '文件', submenu: [
      menuItem('新建', 'new', 'CmdOrCtrl+N'),
      menuItem('打开…', 'open', 'CmdOrCtrl+O'),
      menuItem('最近文件…', 'recent'),
      menuItem('打开文件夹…', 'openFolder', 'CmdOrCtrl+Shift+O'),
      menuItem('关闭标签页', 'closeTab', 'CmdOrCtrl+W'),
      { type: 'separator' },
      menuItem('保存', 'save', 'CmdOrCtrl+S'),
      menuItem('另存为…', 'saveAs', 'CmdOrCtrl+Shift+S'),
      { type: 'separator' },
      menuItem('导出 HTML…', 'exportHtml'),
      menuItem('导出 PDF…', 'exportPdf', 'CmdOrCtrl+Shift+P'),
      { type: 'separator' }, { label: '退出', role: 'quit' }
    ] },
    { label: '编辑', submenu: [
      menuItem('撤销', 'undo', 'CmdOrCtrl+Z'),
      menuItem('重做', 'redo', 'CmdOrCtrl+Y'),
      { type: 'separator' }, { role: 'cut', label: '剪切' }, { role: 'copy', label: '复制' },
      { role: 'paste', label: '粘贴' }, { role: 'selectAll', label: '全选' },
      { type: 'separator' }, menuItem('查找 / 替换', 'find', 'CmdOrCtrl+F')
    ] },
    { label: '格式', submenu: [
      menuItem('编辑工具…', 'showFormat'),
      { type: 'separator' },
      menuItem('标题', 'formatHeading'),
      menuItem('粗体', 'formatBold'),
      menuItem('斜体', 'formatItalic'),
      menuItem('列表', 'formatList'),
      menuItem('引用', 'formatQuote'),
      menuItem('链接', 'formatLink'),
      menuItem('代码', 'formatCode'),
      menuItem('表格', 'formatTable'),
      menuItem('流程图', 'formatMermaid'),
      menuItem('公式', 'formatMath'),
      { type: 'separator' },
      menuItem('插入图片…', 'insertImage'),
      menuItem('插入视频…', 'insertVideo'),
      menuItem('插入附件…', 'insertAttachment')
    ] },
    { label: '视图', submenu: [
      menuItem('源码编辑', 'editor', 'CmdOrCtrl+1'),
      menuItem('双栏预览', 'split', 'CmdOrCtrl+2'),
      menuItem('沉浸阅读', 'reading', 'CmdOrCtrl+3'),
      menuItem('即时编辑', 'live', 'CmdOrCtrl+4'),
      { type: 'separator' },
      menuItem('显示 / 隐藏侧栏', 'toggleSidebar'),
      menuItem('文件', 'showFiles'), menuItem('目录', 'showOutline'),
      { type: 'separator' }, { role: 'togglefullscreen', label: '全屏' },
      { role: 'zoomIn', label: '放大' }, { role: 'zoomOut', label: '缩小' }, { role: 'resetZoom', label: '恢复缩放' }
    ] },
    { label: '帮助', submenu: [{ label: '关于 Markdown Studio', click: () => dialog.showMessageBox(mainWindow, {
        type: 'info', title: APP_TITLE, message: APP_TITLE, detail: '离线 Markdown 编辑、预览和导出工具。\n版本 ' + APP_VERSION
      }) }] }
  ]));
}
function createWindow(ses) {
  documentDirty = false;
  currentDocument = null;
  multiMode = false;
  openTabs = new Map();
  activeTabId = null;
  closeProbeReady = false;
  finishCloseProbe('deferred');
  mainWindow = new BrowserWindow({
    title: APP_TITLE,
    icon: WINDOW_ICON,
    width: 1280, height: 880, minWidth: 640, minHeight: 480,
    backgroundColor: '#ffffff',
    show: false,
    webPreferences: {
      session: ses,
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      devTools: !app.isPackaged
    }
  });
  restrictContents(mainWindow.webContents);
  const win = mainWindow;
  // The renderer's document title omits the native package version. Keep the
  // real app version visible on every document, including dirty/recovered tabs.
  win.on('page-title-updated', event => event.preventDefault());
  win.on('close', (event) => {
    if (allowCloseOnce) { allowCloseOnce = false; return; }
    // Once the UI registered the probe, never assume a cached clean IPC state:
    // a recent edit (including IME) may still be in transit to the main process.
    if (!closeProbeReady && !documentDirty) return;
    event.preventDefault();
    if (closeBusy || dialogBusy) return;
    closeBusy = true;
    const defer = (reason = 'changed') => {
      const safeReason = ['cancelled','changed','busy','timeout'].includes(reason) ? reason : 'changed';
      if (!win.isDestroyed()) win.webContents.send(channel('closeDeferred'), safeReason);
    };
    const finish = () => {
      if (win.isDestroyed()) return;
      allowCloseOnce = true;
      win.close();
    };
    (async () => {
      const latest = await requestCloseSnapshot(win);
      if (win.isDestroyed()) return;
      if (latest === 'timeout') {
        // No latest snapshot: do not clear any recoverable data. Force quit
        // requires a new explicit user decision and defaults to cancellation.
        if (await askForceClose()) finish();
        else defer('timeout');
        return;
      }
      if (latest === 'deferred') return defer('busy');
      if (!documentDirty) return finish();
      const snapshot = tabSnapshot();
      const dirtyTabs = snapshot.filter((tab) => tab.dirty);
      const unchanged = () => !win.isDestroyed() && windowUnchanged(snapshot);
      const discard = await confirmDiscard(dirtyTabs);
      if (win.isDestroyed()) return;
      if (!discard) return defer('cancelled');
      if (!unchanged()) return defer();
      // Reconfirm the renderer's *latest state*, not user consent, after modal
      // confirmation. No second discard question or stale draft erasure.
      const recheck = await requestCloseSnapshot(win);
      if (!['ready', 'legacy'].includes(recheck)) return defer(recheck === 'timeout' ? 'timeout' : 'busy');
      if (!unchanged()) return defer();
      const tickets = new Map(await Promise.all(dirtyTabs.map(async ({id}) => [id, await clearTicket(id)])));
      if (!unchanged()) return defer();
      const cleared = await localState.clearConfirmedTabs(dirtyTabs.map((tab) => tab.id), {
        tickets, guard: unchanged
      }).catch(() => false);
      if (!cleared || !unchanged()) return defer();
      finish();
    })().catch(defer).finally(() => { closeBusy = false; });
  });
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null;
    closeProbeReady = false;
    finishCloseProbe('deferred');
    authorized.clear();
    openTabs.clear();
    void workspace.revoke();
  });
  win.once('ready-to-show', () => { if (!win.isDestroyed()) win.show(); });
  win.loadFile(INDEX).catch((error) => {
    // Display a useful local build error instead of navigating to a remote page.
    dialog.showErrorBox(APP_NAME, '无法打开本地应用界面：' + error.message);
    if (!win.isDestroyed()) win.show();
  });
}

app.whenReady().then(() => {
  if (!ownsProfile) return;
  localState = new SessionState(app.getPath('userData'));
  viewSettings = new ViewSettings(app.getPath('userData'));
  const ses = session.fromPartition('markdown-studio-app');
  configureRestrictedSession(ses, (url) => fileAllowedByRoot(DIST, url));
  registerIpc();
  buildMenu();
  createWindow(ses);
  app.on('activate', () => { if (!mainWindow) createWindow(ses); });
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
