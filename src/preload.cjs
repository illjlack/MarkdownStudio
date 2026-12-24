'use strict';

const { contextBridge, ipcRenderer } = require('electron');
const channel = (name) => 'markdown-studio:' + name;
const invoke = (name, args) => ipcRenderer.invoke(channel(name), args);
const menuActions = new Set([
  'new', 'open', 'save', 'saveAs', 'undo', 'redo', 'find',
  'exportHtml', 'exportPdf', 'editor', 'split', 'reading', 'live'
]);

contextBridge.exposeInMainWorld('markdownNative', Object.freeze({
  openFile: () => invoke('openFile'),
  listRecent: () => invoke('listRecent'),
  openRecent: (path) => invoke('openRecent', path),
  recoverDraft: () => invoke('recoverDraft'),
  saveDraft: (args) => invoke('saveDraft', args),
  clearDraft: () => invoke('clearDraft'),
  saveFile: (args) => invoke('saveFile', args),
  saveAs: (args) => invoke('saveAs', args),
  readAsset: (args) => invoke('readAsset', args),
  exportHtml: (args) => invoke('exportHtml', args),
  exportPdf: (args) => invoke('exportPdf', args),
  copyPng: (args) => invoke('copyPng', args),
  copyText: (text) => invoke('copyText', text),
  setDocumentState: (args) => { ipcRenderer.send(channel('setDocumentState'), args); },
  confirmDiscard: () => invoke('confirmDiscard'),
  onMenuAction: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, action) => { if (menuActions.has(action)) callback(action); };
    ipcRenderer.on(channel('menuAction'), listener);
    // Never expose raw ipcRenderer or IpcRendererEvent to the page.
    return () => ipcRenderer.removeListener(channel('menuAction'), listener);
  }
}));
