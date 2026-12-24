'use strict';

const { app, BrowserWindow, Menu, dialog, ipcMain, session, clipboard, nativeImage } = require('electron');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { fileURLToPath, pathToFileURL } = require('node:url');
const files = require('./main/file-utils.cjs');
const { SessionState } = require('./main/session-state.cjs');

const APP_NAME = 'Markdown Studio';
const DIST = path.join(__dirname, '..', 'dist');
const INDEX = path.join(DIST, 'index.html');
const INDEX_URL = pathToFileURL(INDEX).href;
let writeQueue = Promise.resolve();
const MAX_EXPORT_BYTES = 64 * 1024 * 1024;
const channel = (name) => 'markdown-studio:' + name;
let mainWindow = null;
let documentDirty = false;
let currentDocument = null;
let localState = null;
let dialogBusy = false;
let closeBusy = false;
let allowCloseOnce = false;
const authorized = new Map();

app.setName(APP_NAME);
// Test/support automation may isolate the profile explicitly; no privilege changes.
if (process.env.MARKDOWN_STUDIO_USER_DATA) {
  const userData = files.validatePath(process.env.MARKDOWN_STUDIO_USER_DATA);
  app.setPath('userData', userData);
}
// The application manages one active document and one durable crash draft per
// profile. Do not let parallel processes overwrite each other's recovery data.
const ownsProfile = app.requestSingleInstanceLock();
if (!ownsProfile) app.quit();
else app.on('second-instance', () => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
});

function safeName(input, defaultName) {
  if (typeof input !== 'string') return defaultName;
  const leaf = input.replace(/\\/g, '/').split('/').pop().replace(/[<>:"|?*\u0000-\u001f]/g, '_').trim().slice(0, 180);
  return leaf || defaultName;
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
  while (authorized.size > 8) authorized.delete(authorized.keys().next().value);
  return files.toFileInfo(record);
}
async function rememberOpened(record) {
  const info = remember(record);
  // A corrupt or unavailable local recovery profile must not prevent opening
  // or saving a user-selected document.
  try { await localState.rememberRecent(record.path); } catch {}
  return info;
}
async function clearTicket() {
  return localState.captureClear().catch(() => null);
}
async function grantClear(ticket) {
  return localState.grantClear(ticket).catch(() => false);
}
function recordFor(pathFromRenderer) {
  try { return authorized.get(files.fileKey(files.validatePath(pathFromRenderer))) || null; }
  catch { return null; }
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
async function confirmDiscard() {
  const result = await dialog.showMessageBox(mainWindow, {
    type: 'warning',
    title: '未保存的修改',
    message: '当前文档尚未保存。',
    detail: '如果继续，未保存的更改将丢失。选择取消可以返回编辑或先保存。',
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
async function writeDestination(dest, bytes) {
  return files.atomicWrite(dest.path, bytes, {
    beforeCommit: () => files.destinationUnchanged(dest),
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
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'markdown-studio-pdf-'));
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
  ipcCall('openFile', async () => exclusiveDialog(async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: '打开 Markdown',
      properties: ['openFile'],
      filters: [{ name: 'Markdown 和文本', extensions: [...files.DOC_EXTENSIONS].map((ext) => ext.slice(1)) }]
    });
    if (result.canceled || !result.filePaths?.[0]) return null;
    return rememberOpened(await files.readDocument(result.filePaths[0]));
  }));

  ipcCall('listRecent', async () => localState.listRecent().catch(() => []));
  ipcCall('openRecent', async (requested) => {
    // Only a previously authorized canonical document path is eligible.
    try {
      const record = await localState.openRecent(requested);
      return record ? await rememberOpened(record) : null;
    } catch { return null; }
  });
  ipcCall('saveDraft', async (args) => {
    if (closeBusy || !args || typeof args !== 'object') return false;
    try {
      return await localState.saveDraft(args, args.path === null ? null : recordFor(args.path));
    } catch { return false; }
  });
  ipcCall('clearDraft', async () => localState.clearDraft({
    cleanCurrent: documentDirty ? null : currentDocument
  }).catch(() => false));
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
    mainWindow.setTitle('● ' + safeName(result.info.name, '未命名.md') + ' - ' + APP_NAME);
    return result.info;
  });

  ipcCall('saveFile', (args) => queueWrite(async () => {
    if (!args || typeof args !== 'object') throw new Error('无效的保存请求。');
    const record = recordFor(args.path);
    if (!record) throw new Error('目标文件未授权，必须从打开或另存为对话框选择。');
    const bytes = files.saveData(record, args.text);
    const ticket = await clearTicket();
    if (!await files.unchanged(record, args.mtimeMs)) return { conflict: true };
    // No write at all for unchanged documents (preserve bytes and timestamps).
    if (bytes.equals(record.bytes)) {
      await grantClear(ticket);
      return files.toFileInfo(record);
    }
    try {
      await files.atomicWrite(record.path, bytes, {
        beforeCommit: () => files.unchanged(record, args.mtimeMs),
        exists: true,
        mode: record.stat.mode
      });
      const info = await rememberOpened(await files.readDocument(record.path));
      await grantClear(ticket);
      return info;
    } catch (e) {
      if (e instanceof files.ConflictError) return { conflict: true };
      throw e;
    }
  }));
  ipcCall('saveAs', async (args) => {
    if (!args || typeof args !== 'object') throw new Error('无效的另存请求。');
    const text = files.validateText(args.text);
    const dest = await chooseDestination({
      title: '另存 Markdown', suggestedName: args.suggestedName,
      extensions: [...files.DOC_EXTENSIONS], fallback: '未命名.md'
    });
    if (!dest) return null;
    // Encoding is optional in the public contract, for UTF-16 callers.
    const format = { bom: args.bom === true, eol: files.normalizedEol(args.eol), encoding: files.normalizedEncoding(args.encoding) };
    const source = args.sourcePath && recordFor(args.sourcePath);
    const bytes = source && source.text === files.normalize(text) ? source.bytes :
      files.encodeDocument(text, source || format);
    return queueWrite(async () => {
      const ticket = await clearTicket();
      await writeDestination(dest, bytes);
      const info = await rememberOpened(await files.readDocument(dest.path));
      await grantClear(ticket);
      return info;
    });
  });
  ipcCall('readAsset', async (args) => {
    if (!args || typeof args !== 'object') return null;
    return files.readLocalAsset(recordFor(args.docPath), args.relativePath);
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
  ipcCall('confirmDiscard', async () => {
    if (!documentDirty) return true;
    if (dialogBusy || closeBusy) return false;
    const discarded = (await exclusiveDialog(confirmDiscard)) === true;
    if (discarded) await grantClear(await clearTicket());
    return discarded;
  });
  ipcMain.on(channel('setDocumentState'), (event, args) => {
    try {
      authenticated(event);
      if (!args || typeof args !== 'object') return;
      documentDirty = args.dirty === true;
      // Remember the currently displayed document identity for undo-to-base
      // cleanup. An arbitrary renderer-supplied path does not confer access.
      const record = args.path === null ? null : recordFor(args.path);
      currentDocument = typeof args.name === 'string' && args.name.length <= 255 &&
        (args.path === null || record) ? { name: args.name, path: record?.path ?? null } : null;
      const name = safeName(args.name, '未命名.md');
      mainWindow.setTitle((documentDirty ? '● ' : '') + name + ' - ' + APP_NAME);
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
    { label: '视图', submenu: [
      menuItem('源码编辑', 'editor', 'CmdOrCtrl+1'),
      menuItem('双栏预览', 'split', 'CmdOrCtrl+2'),
      menuItem('沉浸阅读', 'reading', 'CmdOrCtrl+3'),
      menuItem('即时编辑（实验）', 'live', 'CmdOrCtrl+4'),
      { type: 'separator' }, { role: 'togglefullscreen', label: '全屏' },
      { role: 'zoomIn', label: '放大' }, { role: 'zoomOut', label: '缩小' }, { role: 'resetZoom', label: '恢复缩放' }
    ] },
    { label: '帮助', submenu: [{ label: '关于 Markdown Studio', click: () => dialog.showMessageBox(mainWindow, {
        type: 'info', title: APP_NAME, message: APP_NAME, detail: '离线 Markdown 编辑、预览和导出工具。\n版本 ' + app.getVersion()
      }) }] }
  ]));
}
function createWindow(ses) {
  documentDirty = false;
  currentDocument = null;
  mainWindow = new BrowserWindow({
    title: APP_NAME,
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
  win.on('close', (event) => {
    if (allowCloseOnce) { allowCloseOnce = false; return; }
    if (!documentDirty) return;
    event.preventDefault();
    if (closeBusy || dialogBusy) return;
    closeBusy = true;
    confirmDiscard().then(async (discard) => {
      if (discard && !win.isDestroyed()) {
        await grantClear(await clearTicket());
        await localState.clearDraft().catch(() => false);
        allowCloseOnce = true;
        win.close();
      }
    }).catch(() => {}).finally(() => { closeBusy = false; });
  });
  win.on('closed', () => { if (mainWindow === win) mainWindow = null; authorized.clear(); });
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
  const ses = session.fromPartition('markdown-studio-app');
  configureRestrictedSession(ses, (url) => fileAllowedByRoot(DIST, url));
  registerIpc();
  buildMenu();
  createWindow(ses);
  app.on('activate', () => { if (!mainWindow) createWindow(ses); });
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
