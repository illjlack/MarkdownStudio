import { makeSafeDocumentFragment, sanitizeCssText } from './export-sanitize.js';

// The export uses the built, unified reading CSS. These rules remove app shell
// viewport constraints and keep standalone/printed reading content legible.
const exportLayoutCss = [
  'html,body{display:block!important;position:static!important;width:auto!important;height:auto!important;min-height:0!important;max-height:none!important;margin:0!important;padding:0!important;overflow:visible!important;background:#fff!important}',
  'body{color:#242424;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei UI","Microsoft YaHei",sans-serif}',
  'main.mds-export-content{display:block!important;position:static!important;box-sizing:border-box;width:min(100%,900px)!important;max-width:900px!important;min-width:0!important;height:auto!important;max-height:none!important;margin:0 auto!important;padding:38px min(34px,4%) 64px!important;overflow:visible!important;overflow-wrap:anywhere;background:#fff}',
  '.mds-export-content .diagram{width:100%!important;max-width:100%!important;margin-inline:0!important;overflow:visible!important}',
  '.mds-export-content .diagram>svg{display:block!important;width:auto!important;max-width:100%!important;height:auto!important;margin:0 auto!important}',
  '.mds-export-content img{max-width:100%!important;height:auto!important}',
  '.mds-export-content .mds-export-image-omitted,.mds-export-content .mds-export-media-placeholder{color:#666;font-size:.9em}',
  '.mds-export-content .mds-video{display:block;max-width:100%;margin:1em 0}',
  '.mds-export-content .mds-video video{display:block;max-width:100%;width:auto;height:auto;max-height:70vh;margin:0 auto;background:#111;border-radius:4px}',
  '.mds-export-content .mds-media-caption{display:block;text-align:center;color:#666;font-size:.9em;margin:.4em 0}',
  '.mds-export-content .mds-attachment{overflow-wrap:anywhere}',
  '.mds-export-content pre{white-space:pre-wrap;overflow-wrap:anywhere}',
  '.mds-diagram-actions,.mds-zoom-dialog,[data-mds-ui]{display:none!important}',
  '@media print{html,body{width:auto!important;height:auto!important;overflow:visible!important;-webkit-print-color-adjust:exact;print-color-adjust:exact}main.mds-export-content{width:auto!important;max-width:none!important;padding:0!important;margin:0!important}.mds-export-content .diagram,.mds-export-content figure,.mds-export-content pre{break-inside:avoid;page-break-inside:avoid}.mds-export-content .diagram>svg,.mds-export-content figure img{max-width:100%!important;max-height:23cm!important;object-fit:contain}.mds-export-content h1,.mds-export-content h2,.mds-export-content h3,.mds-export-content h4{break-after:avoid}.mds-export-content tr{break-inside:avoid}.mds-export-content pre,.mds-export-content table{white-space:pre-wrap;overflow-wrap:anywhere;overflow:visible!important;max-width:100%!important}.mds-export-content thead{display:table-header-group}}',
  '@page{size:A4;margin:15mm}',
].join('\n');

const EXPORT_CSP = [
  "default-src 'none'",
  "script-src 'none'",
  "style-src 'unsafe-inline'",
  "img-src data:",
  "font-src data:",
  "connect-src 'none'",
  "object-src 'none'",
  "media-src data:",
  "frame-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ') + ';';

export function collectAccessibleCss(doc = document) {
  // file:// fetch() can be denied by Chromium. Same-origin linked stylesheets
  // remain accessible through the CSSOM; cross-origin sheets are never fetched.
  const result = [];
  for (const sheet of doc.styleSheets) {
    try {
      if (sheet.disabled) continue;
      result.push(Array.from(sheet.cssRules, rule => rule.cssText).join('\n'));
    } catch {
      // A sheet not accessible locally is not part of an offline export.
    }
  }
  return result.join('\n');
}

export function suggestedExportName(title, format) {
  let stem = String(title || 'Untitled').replace(/\.(?:md|markdown|txt|html?|pdf)$/i,'')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g,'_').trim().replace(/[. ]+$/g,'').slice(0,100);
  if (!stem || /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(stem)) stem = 'Untitled';
  return stem + '.' + format;
}

export function buildExportHtml({ container, title, cssText, format='html' }) {
  if (!container?.ownerDocument) throw new TypeError('Export requires currently rendered Markdown');
  const style = typeof cssText === 'string' && cssText.trim()
    ? cssText : collectAccessibleCss(container.ownerDocument);
  // Cheap preflight prevents large base64 resources from being duplicated
  // several times in cloned DOM and serialized HTML before the precise check.
  let minimumSize = style.length;
  for (const el of container.querySelectorAll('img[src],.mds-video video[src],.mds-attachment[href]')) {
    if (format==='pdf' && !el.matches('img')) continue;
    const source=el.getAttribute(el.matches('a')?'href':'src') || '';
    if (/^data:/i.test(source)) minimumSize+=source.length;
    if (minimumSize>64 * 1024 * 1024) throw new Error('离线 HTML 超过 64 MiB 限制。请缩小资源或拆分文档后再导出。');
  }
  const safe = makeSafeDocumentFragment(container,{format});
  const doc = container.ownerDocument.implementation.createHTMLDocument('');
  doc.documentElement.lang = container.ownerDocument.documentElement.lang || 'zh-CN';
  doc.title = String(title || 'Markdown');
  const charset = doc.createElement('meta');
  charset.setAttribute('charset','UTF-8');
  doc.head.prepend(charset);
  const csp = doc.createElement('meta');
  csp.setAttribute('http-equiv','Content-Security-Policy');
  csp.setAttribute('content',EXPORT_CSP);
  charset.after(csp);
  const viewport = doc.createElement('meta');
  viewport.name = 'viewport';
  viewport.content = 'width=device-width, initial-scale=1';
  doc.head.append(viewport);
  const css = doc.createElement('style');
  css.textContent = sanitizeCssText(style) + '\n' + exportLayoutCss;
  doc.head.append(css);
  const main = doc.createElement('main');
  main.className = 'reading-content mds-export-content';
  for (const node of Array.from(safe.childNodes)) {
    main.append(doc.importNode(node, true));
  }
  doc.body.append(main);
  const html = '<!doctype html>\n' + doc.documentElement.outerHTML;
  // Count actual UTF-8 bytes including base64, CSS fonts and markup.
  if (new TextEncoder().encode(html).byteLength > 64 * 1024 * 1024) {
    throw new Error('离线 HTML 超过 64 MiB 限制（包含图片、视频、附件及字体）。请缩小资源或拆分文档后再导出。');
  }
  return html;
}

export async function exportDocument({ container, title, format, native, cssText }) {
  const type = String(format).toLowerCase();
  if (type !== 'html' && type !== 'pdf') throw new TypeError('Unsupported export format');
  const method = type === 'html' ? 'exportHtml' : 'exportPdf';
  if (typeof native?.[method] !== 'function') throw new Error('当前桌面环境不支持导出');
  const html = buildExportHtml({container,title,cssText,format:type});
  return await native[method]({ suggestedName: suggestedExportName(title,type), html });
}
