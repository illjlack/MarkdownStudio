'use strict';

const { contextBridge, ipcRenderer } = require('electron');
const channel = (name) => 'markdown-studio:' + name;
const invoke = (name, args) => ipcRenderer.invoke(channel(name), args);
const menuActions = new Set([
  'new', 'open', 'openFolder', 'closeTab', 'save', 'saveAs', 'undo', 'redo', 'find',
  'exportHtml', 'exportPdf', 'editor', 'split', 'reading', 'live', 'recent',
  'showFormat', 'toggleSidebar', 'showFiles', 'showOutline',
  'formatHeading', 'formatBold', 'formatItalic', 'formatList', 'formatQuote',
  'formatLink', 'formatCode', 'formatTable', 'formatMermaid', 'formatMath',
  'insertImage', 'insertVideo', 'insertAttachment'
]);

contextBridge.exposeInMainWorld('markdownNative', Object.freeze({
  openFile: () => invoke('openFile'),
  getViewMode: () => invoke('getViewMode'),
  setViewMode: (mode) => invoke('setViewMode', mode),
  drainExternalOpen: () => invoke('drainExternalOpen'),
  onCloseProbe: (callback) => {
    if (typeof callback !== 'function') return () => {};
    let active = true;
    const listener = (_event, nonce) => {
      if (!active || typeof nonce !== 'string' || !/^[a-f0-9-]{36}$/i.test(nonce)) return;
      Promise.resolve().then(() => callback()).then(
        (snapshot) => { if (active) ipcRenderer.send(channel('closeProbeAck'), { nonce, snapshot: snapshot || null }); },
        () => { if (active) ipcRenderer.send(channel('closeProbeAck'), { nonce, snapshot: null }); }
      );
    };
    ipcRenderer.on(channel('closeProbe'), listener);
    ipcRenderer.send(channel('closeProbeReady'));
    return () => { active = false; ipcRenderer.removeListener(channel('closeProbe'), listener); };
  },
  onCloseDeferred: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, reason) => callback(['cancelled','changed','busy','timeout'].includes(reason) ? reason : 'changed');
    ipcRenderer.on(channel('closeDeferred'), listener);
    return () => ipcRenderer.removeListener(channel('closeDeferred'), listener);
  },
  onExternalOpen: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = () => callback();
    ipcRenderer.on(channel('externalOpen'), listener);
    return () => ipcRenderer.removeListener(channel('externalOpen'), listener);
  },
  openFolder: () => invoke('openFolder'),
  refreshFolder: (rootPath) => invoke('refreshFolder', rootPath),
  openFolderFile: (args) => invoke('openFolderFile', args),
  closeFolder: (rootPath) => invoke('closeFolder', rootPath),
  listRecent: () => invoke('listRecent'),
  openRecent: (path) => invoke('openRecent', path),
  recoverDraft: () => invoke('recoverDraft'),
  recoverDrafts: () => invoke('recoverDrafts'),
  saveDraft: (args) => invoke('saveDraft', args),
  clearDraft: (tabId) => invoke('clearDraft', tabId),
  saveFile: (args) => invoke('saveFile', args),
  saveAs: (args) => invoke('saveAs', args),
  readAsset: (args) => invoke('readAsset', args),
  importAssets: (args) => invoke('importAssets', args),
  importAssetBytes: (args) => invoke('importAssetBytes', args),
  resolveAsset: (args) => invoke('resolveAsset', args),
  readMedia: (args) => invoke('readMedia', args),
  saveAsset: (args) => invoke('saveAsset', args),
  exportHtml: (args) => invoke('exportHtml', args),
  exportPdf: (args) => invoke('exportPdf', args),
  copyPng: (args) => invoke('copyPng', args),
  copyText: (text) => invoke('copyText', text),
  setDocumentState: (args) => { ipcRenderer.send(channel('setDocumentState'), args); },
  setOpenTabs: (args) => { ipcRenderer.send(channel('setOpenTabs'), args); },
  confirmDiscard: (tabId) => invoke('confirmDiscard', tabId),
  onMenuAction: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, action) => { if (menuActions.has(action)) callback(action); };
    ipcRenderer.on(channel('menuAction'), listener);
    // Never expose raw ipcRenderer or IpcRendererEvent to the page.
    return () => ipcRenderer.removeListener(channel('menuAction'), listener);
  }
}));
