import '../../../shared/renderer/export.css';
import { svgNaturalSize, serializeSafeSvg, svgDataUrl } from '../../../shared/renderer/export-sanitize.js';

const DIAGRAM_SELECTOR = '.diagram[data-diagram]';
const ACTIONS_SELECTOR = '.mds-diagram-actions';
const MODE_CLASS = 'mds-diagram--original';
const TOOLS_CLASS = 'mds-diagram--enhanced';
const COPY_MAX_PIXELS = 16000000;
const COPY_MAX_SIDE = 8192;
const COPY_MAX_URL = 24 * 1024 * 1024;
const LABELS = [
  ['fit','适应宽度'],
  ['original','原始尺寸'],
  ['zoom','放大'],
  ['png','复制 PNG'],
  ['svg','复制 SVG'],
];
const ZOOM_LABELS = LABELS.filter(([action]) => action !== 'zoom');

function createActions(doc, labels, className, decorate) {
  const group = doc.createElement('div');
  group.className = className;
  group.dataset.mdsUi = 'true';
  group.setAttribute('role','group');
  group.setAttribute('aria-label','流程图操作');
  for (const [action,label] of labels) {
    const button = doc.createElement('button');
    button.type = 'button';
    button.dataset.mdsAction = action;
    button.textContent = label;
    decorate?.(button,action);
    if (action === 'fit' || action === 'original') button.setAttribute('aria-pressed', String(action === 'fit'));
    group.append(button);
  }
  const status = doc.createElement('span');
  status.className = 'mds-diagram-status';
  status.setAttribute('role','status');
  status.setAttribute('aria-live','polite');
  group.insertBefore(status,group.querySelector('[data-mds-action="png"]'));
  return group;
}

function svgIn(figure) {
  // Only a real diagram SVG, not decorative UI.
  return figure.querySelector(':scope > svg');
}

function updateButtons(group, original) {
  // The initial readable scale may be between the two explicit choices.
  group?.querySelector('[data-mds-action="fit"]')?.setAttribute('aria-pressed',String(original===false));
  group?.querySelector('[data-mds-action="original"]')?.setAttribute('aria-pressed',String(original===true));
}

function toImage(dataUrl, doc) {
  return new Promise((resolve,reject) => {
    const img = doc.createElement('img');
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('无法生成图像，请检查 SVG'));
    img.src = dataUrl;
  });
}

export async function diagramPngDataUrl(snapshot, doc = document) {
  const img = await toImage(svgDataUrl(snapshot.svg),doc);
  const { width,height } = snapshot;
  let scale = Math.min(2,COPY_MAX_SIDE/width,COPY_MAX_SIDE/height,Math.sqrt(COPY_MAX_PIXELS/(width*height)));
  for (let attempt = 0; attempt < 4; attempt++) {
    const canvas = doc.createElement('canvas');
    canvas.width = Math.max(1,Math.round(width*scale));
    canvas.height = Math.max(1,Math.round(height*scale));
    try {
      const context = canvas.getContext('2d');
      if (!context) throw new Error('无法生成 PNG');
      context.fillStyle = '#fff';
      context.fillRect(0,0,canvas.width,canvas.height);
      context.drawImage(img,0,0,canvas.width,canvas.height);
      const result = canvas.toDataURL('image/png');
      if (result.startsWith('data:image/png;base64,') && result.length <= COPY_MAX_URL) return result;
    } finally {
      // Release large image buffers as soon as possible.
      canvas.width = 1;
      canvas.height = 1;
    }
    scale *= 0.6;
  }
  throw new Error('图像过大，建议复制 SVG');
}

export function installDiagramTools(container,native) {
  if (!container?.ownerDocument) throw new TypeError('Valid preview container is required');
  const doc = container.ownerDocument;
  const statusTimers = new Map();
  let dialog;
  let zoomActions;
  let zoomBody;
  let zoomImage;
  let zoomSnapshot;
  let zoomFocus;
  let disposed = false;

  function setStatus(group,text,failed=false) {
    if (disposed) return;
    const status = group?.querySelector('.mds-diagram-status');
    if (!status) return;
    if (statusTimers.has(status)) clearTimeout(statusTimers.get(status));
    status.title = text;
    status.textContent = text.replace(/^已复制 .+$/, '已复制').replace(/^已保存 PNG$/, '已保存');
    status.classList.toggle('mds-status-error',failed);
    const timer = setTimeout(() => {
      status.textContent = '';
      status.removeAttribute('title');
      status.classList.remove('mds-status-error');
      statusTimers.delete(status);
    },failed ? 4500 : 2000);
    statusTimers.set(status,timer);
  }

  function clearFigure(figure) {
    figure.querySelector(':scope > ' + ACTIONS_SELECTOR)?.remove();
    figure.classList.remove(TOOLS_CLASS,MODE_CLASS);
    figure.style.removeProperty('--mds-natural-width');
    figure.removeAttribute('data-mds-diagram-tools');
    for (const svg of figure.querySelectorAll('svg[data-mds-focus]')) {
      svg.removeAttribute('data-mds-focus');
      svg.removeAttribute('tabindex');
    }
  }

  function configureFigure(figure) {
    if (!container.contains(figure)) return;
    const svg = svgIn(figure);
    if (!svg) {
      if (figure.classList.contains(TOOLS_CLASS)) clearFigure(figure);
      return;
    }
    const {width} = svgNaturalSize(svg,figure);
    figure.style.setProperty('--mds-natural-width', width + 'px');
    figure.classList.add(TOOLS_CLASS);
    if (!svg.hasAttribute('tabindex')) {
      svg.setAttribute('tabindex','0');
      svg.dataset.mdsFocus = 'true';
    }
    if (!figure.querySelector(':scope > ' + ACTIONS_SELECTOR)) {
      const actions = createActions(doc,native?.savePng?LABELS.concat([['save','保存 PNG']]):LABELS,'mds-diagram-actions',native?.decorateAction);
      figure.dataset.mdsDiagramTools = 'auto';
      figure.prepend(actions);
      updateButtons(actions,null);
    }
  }

  function inspectElement(value) {
    if (value?.nodeType !== 1) return;
    const parent = value.closest(DIAGRAM_SELECTOR);
    if (parent) configureFigure(parent);
    value.querySelectorAll(DIAGRAM_SELECTOR).forEach(configureFigure);
  }

  function setFigureMode(figure,original) {
    figure.dataset.mdsDiagramTools = original ? 'original' : 'fit';
    figure.classList.toggle(MODE_CLASS,original);
    updateButtons(figure.querySelector(':scope > '+ACTIONS_SELECTOR),original);
    figure.scrollLeft = 0;
  }

  function setZoomMode(original) {
    zoomImage.style.removeProperty('min-width');
    zoomBody.classList.toggle('mds-zoom-original',original===true);
    updateButtons(zoomActions,original);
    if (zoomBody) {
      zoomBody.scrollLeft = 0;
      zoomBody.scrollTop = 0;
    }
  }

  function ensureDialog() {
    if (dialog) return;
    dialog = doc.createElement('dialog');
    dialog.className = 'mds-zoom-dialog';
    dialog.dataset.mdsUi = 'true';
    dialog.setAttribute('aria-label','流程图放大预览');
    const actions=native?.savePng?ZOOM_LABELS.concat([['save','保存 PNG']]):ZOOM_LABELS;
    zoomActions = createActions(doc,actions.concat([['close','关闭']]),'mds-zoom-tools',native?.decorateAction);
    zoomBody = doc.createElement('div');
    zoomBody.className = 'mds-zoom-body';
    zoomBody.tabIndex = 0;
    zoomImage = doc.createElement('img');
    zoomImage.alt = '流程图';
    // Data image avoids duplicate SVG id scopes in the preview and dialog.
    zoomBody.append(zoomImage);
    dialog.append(zoomActions,zoomBody);
    doc.body.append(dialog);
    zoomActions.addEventListener('click',onZoomAction);
    dialog.addEventListener('click',onBackdrop);
    dialog.addEventListener('close',onDialogClosed);
  }

  function onBackdrop(event) {
    if (event.target === dialog) closeZoom();
  }

  function onDialogClosed() {
    if (dialog?.open) return;
    zoomImage?.removeAttribute('src');
    zoomSnapshot = null;
    // Do not steal focus if a re-render removed the former element.
    if (zoomFocus?.isConnected && typeof zoomFocus.focus === 'function') zoomFocus.focus();
    zoomFocus = null;
  }

  function closeZoom() {
    if (!dialog?.open) return;
    if (typeof dialog.close === 'function') dialog.close();
    else {
      dialog.removeAttribute('open');
      onDialogClosed();
    }
  }

  function openZoom(figure,origin) {
    const svg = svgIn(figure);
    if (!svg) return;
    try {
      zoomSnapshot = serializeSafeSvg(svg,svgNaturalSize(svg,figure));
      ensureDialog();
      zoomFocus = origin || doc.activeElement;
      zoomImage.src = svgDataUrl(zoomSnapshot.svg);
      zoomImage.alt = svg.getAttribute('aria-label') || '流程图';
      zoomImage.style.setProperty('--mds-zoom-natural-width',zoomSnapshot.width+'px');
      zoomImage.width = Math.round(zoomSnapshot.width);
      zoomImage.height = Math.round(zoomSnapshot.height);
      // Zoom relative to the current view, even if the dialog is no wider
      // than the reading pane. Leave the immutable export snapshot alone.
      const enlarged = Math.ceil(svg.getBoundingClientRect().width * 1.25);
      setZoomMode(enlarged <= zoomSnapshot.width ? true : null);
      if (enlarged > zoomSnapshot.width) zoomImage.style.minWidth = enlarged+'px';
      if (!dialog.open) {
        if (typeof dialog.showModal === 'function') dialog.showModal();
        else dialog.setAttribute('open','');
      }
      zoomBody.focus({preventScroll:true});
    } catch {
      setStatus(figure.querySelector(ACTIONS_SELECTOR),'无法放大该图',true);
    }
  }

  async function copySnapshot(snapshot,action) {
    if(action==='save'){
      const dataUrl=await diagramPngDataUrl(snapshot,doc);
      if(!await native?.savePng?.({dataUrl}))throw new Error('未保存 PNG');
      return '已保存 PNG';
    }
    if (action === 'svg') {
      if (typeof native?.copyText !== 'function') throw new Error('复制不可用');
      if (await native.copyText(snapshot.svg) === false) throw new Error('复制失败');
      return '已复制 SVG 源码';
    }
    if (typeof native?.copyPng !== 'function') throw new Error('复制不可用');
    const dataUrl = await diagramPngDataUrl(snapshot,doc);
    if (await native.copyPng({dataUrl}) === false) throw new Error('复制失败');
    return '已复制 PNG';
  }

  async function performCopy(button,group,snapshot,action) {
    // Native disabled drops keyboard focus. Keep the tab stop while busy.
    if(button.getAttribute('aria-disabled')==='true')return;
    button.setAttribute('aria-disabled','true');
    try {
      setStatus(group,action==='save'?'正在保存…':'正在复制…');
      setStatus(group,await copySnapshot(snapshot,action));
    } catch {
      setStatus(group,native?.savePng?'操作未完成，可尝试复制 SVG 或保存 PNG':'复制失败，可尝试复制 SVG',true);
    } finally {
      button.removeAttribute('aria-disabled');
    }
  }

  function onZoomAction(event) {
    const button = event.target?.closest?.('button[data-mds-action]');
    if (!button || !zoomActions.contains(button)) return;
    const action = button.dataset.mdsAction;
    if (action === 'fit' || action === 'original') setZoomMode(action === 'original');
    else if (action === 'close') closeZoom();
    else if ((action === 'svg' || action === 'png' || action === 'save') && zoomSnapshot) {
      // Snapshot is immutable even if the preview re-renders while dialog open.
      void performCopy(button,zoomActions,{...zoomSnapshot},action);
    }
  }

  function onClick(event) {
    const target = event.target;
    const figure = target?.closest?.(DIAGRAM_SELECTOR);
    if (!figure || !container.contains(figure)) return;
    const svg = svgIn(figure);
    if (!svg) return;
    const button = target.closest?.('button[data-mds-action]');
    const group = figure.querySelector(':scope > '+ACTIONS_SELECTOR);
    if (button && group?.contains(button)) {
      event.preventDefault();
      const action = button.dataset.mdsAction;
      if (action === 'fit' || action === 'original') {
        setFigureMode(figure,action === 'original');
      } else if (action === 'zoom') openZoom(figure,button);
      else if (action === 'png' || action === 'svg' || action === 'save') {
        try {
          const snapshot = serializeSafeSvg(svg,svgNaturalSize(svg,figure));
          void performCopy(button,group,snapshot,action);
        } catch {
          setStatus(group,'无法安全复制此图',true);
        }
      }
    } else if ((target === svg || svg.contains(target)) && !target.closest?.('a')) {
      openZoom(figure,svg);
    }
  }

  function onKeydown(event) {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const target = event.target;
    const figure = target?.closest?.(DIAGRAM_SELECTOR);
    if (figure && container.contains(figure) && target === svgIn(figure)) {
      event.preventDefault();
      openZoom(figure,target);
    }
  }

  container.querySelectorAll(DIAGRAM_SELECTOR).forEach(configureFigure);
  const observer = new MutationObserver(records => {
    if (disposed) return;
    for (const record of records) {
      // Diagrams are hydrated asynchronously; add controls once the SVG arrives.
      if (record.target.nodeType === 1) {
        const figure = record.target.closest(DIAGRAM_SELECTOR);
        if (figure) configureFigure(figure);
      }
      for (const node of record.addedNodes) inspectElement(node);
    }
  });
  observer.observe(container,{childList:true,subtree:true});
  container.addEventListener('click',onClick);
  container.addEventListener('keydown',onKeydown);

  return () => {
    disposed = true;
    observer.disconnect();
    container.removeEventListener('click',onClick);
    container.removeEventListener('keydown',onKeydown);
    for (const timer of statusTimers.values()) clearTimeout(timer);
    statusTimers.clear();
    container.querySelectorAll('.'+TOOLS_CLASS).forEach(clearFigure);
    if (dialog) {
      closeZoom();
      zoomActions.removeEventListener('click',onZoomAction);
      dialog.removeEventListener('click',onBackdrop);
      dialog.removeEventListener('close',onDialogClosed);
      dialog.remove();
      zoomSnapshot = null;
    }
  };
}
