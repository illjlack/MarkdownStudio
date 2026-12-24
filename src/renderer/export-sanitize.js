// Shared offline export policy. The live preview is separately sanitized.
import DOMPurify from 'dompurify';

const SVG_NS = 'http://www.w3.org/2000/svg';
const MAX_DATA_URL = 32 * 1024 * 1024;
const RASTER_DATA = /^data:image\/(?:png|jpe?g|gif|webp|bmp|avif|x-icon|vnd\.microsoft\.icon);base64,[A-Za-z0-9+/=\s]+$/i;
const FONT_DATA = /^data:(?:font\/(?:woff2?|ttf|otf|collection)|application\/(?:font-woff2?|x-font-(?:woff2?|ttf|otf)|vnd\.ms-fontobject|octet-stream));base64,[A-Za-z0-9+/=\s]+$/i;
const FRAGMENT = /^#[^\s"'()<>\\]+$/;
const DANGEROUS_TAGS = [
  'script','iframe','frame','frameset','object','embed','applet','portal',
  'form','button','select','textarea','video','audio','track','source',
  'link','meta','base','foreignObject','foreignobject','animate','animateMotion','animatemotion','animateTransform','animatetransform','set','discard',
];
const REMOVE_ATTRIBUTES = new Set([
  'srcdoc','srcset','action','formaction','ping','manifest','poster','background',
  'download','autofocus','contenteditable','draggable',
]);

function finiteDimension(value) {
  // Width/height supplied by the renderer should be plain user units or pixels.
  if (typeof value === 'string' && !/^\s*\d+(?:\.\d+)?(?:px)?\s*$/i.test(value)) return null;
  const number = typeof value === 'string' ? Number.parseFloat(value) : value;
  return Number.isFinite(number) && number > 0 && number <= 100000 ? number : null;
}

export function svgNaturalSize(svg, figure = svg?.closest?.('.diagram')) {
  if (!(svg && svg.getAttribute)) throw new TypeError('Invalid diagram');
  let width = finiteDimension(figure?.dataset?.naturalWidth);
  let height = finiteDimension(figure?.dataset?.naturalHeight);
  width ??= finiteDimension(svg.getAttribute('width'));
  height ??= finiteDimension(svg.getAttribute('height'));
  const viewBox = (svg.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number);
  const viewWidth = viewBox.length === 4 ? finiteDimension(viewBox[2]) : null;
  const viewHeight = viewBox.length === 4 ? finiteDimension(viewBox[3]) : null;
  width ??= height && viewWidth && viewHeight ? finiteDimension(height * viewWidth / viewHeight) : viewWidth;
  height ??= width && viewWidth && viewHeight ? finiteDimension(width * viewHeight / viewWidth) : viewHeight;
  if (!width || !height) {
    const rect = svg.getBoundingClientRect?.();
    width ??= finiteDimension(rect?.width);
    height ??= finiteDimension(rect?.height);
  }
  return { width: width || 800, height: height || 450 };
}

function isRaster(value) {
  return typeof value === 'string' && value.length <= MAX_DATA_URL && RASTER_DATA.test(value);
}

function unquote(value) {
  const item = value.trim();
  if ((item[0] === '"' && item.at(-1) === '"') || (item[0] === "'" && item.at(-1) === "'")) {
    return item.slice(1, -1);
  }
  return item;
}

// Remove @import without cutting in the middle of a URL's data MIME or a quoted string.
function stripImports(input) {
  const value = input.replace(/\/\*[\s\S]*?\*\//g, '');
  let result = '';
  let cursor = 0;
  const re = /@import\b/gi;
  let match;
  while ((match = re.exec(value))) {
    result += value.slice(cursor, match.index);
    let i = re.lastIndex;
    let quote = '';
    let depth = 0;
    for (; i < value.length; i++) {
      const char = value[i];
      if (char === '\\') { i++; continue; }
      if (quote) {
        if (char === quote) quote = '';
        continue;
      }
      if (char === '"' || char === "'") { quote = char; continue; }
      if (char === '(') depth++;
      else if (char === ')') depth = Math.max(0, depth - 1);
      else if (char === ';' && depth === 0) { i++; break; }
      else if (char === '{' && depth === 0) break; // malformed import: preserve the next block
    }
    cursor = i;
    re.lastIndex = i;
  }
  return result + value.slice(cursor);
}

export function sanitizeCssText(css) {
  const stripped = stripImports(String(css ?? ''));
  // No fetch is performed: bundle fonts are inlined by the build step. All other
  // url()s fail closed (data:, is an empty local data resource), except internal
  // SVG fragments and known base64 raster/font resources. CSP also protects
  // against obscure CSS escapes and remote resource syntax.
  return stripped.replace(/\burl\(\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^)]*?)\s*\)/gi, (_, token) => {
    const raw = unquote(token);
    if (FRAGMENT.test(raw) || isRaster(raw) ||
        (raw.length <= MAX_DATA_URL && FONT_DATA.test(raw))) {
      return 'url("' + raw + '")';
    }
    return 'url("data:,")';
  }).replace(/<\/style/gi, '\\3c /style');
}

function safeAnchor(value) {
  if (typeof value !== 'string' || /[\u0000-\u0020\u007F]/.test(value)) return false;
  return FRAGMENT.test(value) || /^(?:https?:\/\/|mailto:|tel:)/i.test(value);
}

function sanitizeLocalSvgData(value) {
  if (typeof value !== 'string' || value.length > MAX_DATA_URL) return null;
  const match = value.match(/^data:image\/svg\+xml(?:;charset=utf-?8)?(;base64)?,([\s\S]*)$/i);
  if (!match) return null;
  try {
    let source;
    if (match[1]) {
      const raw = atob(match[2]);
      source = new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(raw, c => c.charCodeAt(0)));
    } else {
      source = decodeURIComponent(match[2]);
    }
    const parsed = new DOMParser().parseFromString(source, 'image/svg+xml');
    if (parsed.querySelector('parsererror') || parsed.documentElement.localName !== 'svg' ||
        parsed.documentElement.namespaceURI !== SVG_NS) return null;
    const { svg: cleaned } = serializeSafeSvg(parsed.documentElement);
    return svgDataUrl(cleaned);
  } catch {
    return null;
  }
}

function safeImageData(value, allowSvgData) {
  if (isRaster(value)) return value;
  return allowSvgData ? sanitizeLocalSvgData(value) : null;
}

function stripInteractive(root) {
  root.querySelectorAll(
    '[data-mds-ui],.mds-diagram-actions,.mds-zoom-dialog,.diagram-controls,.diagram-toolbar,.figure-toolbar,' +
    '.copy-button,.copy-code-button,.code-copy-button'
  ).forEach(node => node.remove());
  root.querySelectorAll('[data-mds-diagram-tools],.mds-diagram--enhanced,.mds-diagram--original').forEach(node => {
    node.classList.remove('mds-diagram--enhanced', 'mds-diagram--original');
    node.removeAttribute('data-mds-diagram-tools');
    node.style?.removeProperty('--mds-natural-width');
    if (node.hasAttribute('style') && !node.getAttribute('style').trim()) node.removeAttribute('style');
  });
}

function sanitizeResources(root, { allowSvgData = true } = {}) {
  for (const node of root.querySelectorAll('*')) {
    const tag = node.localName.toLowerCase();
    const isSvg = node.namespaceURI === SVG_NS;
    if (tag === 'style') {
      if (!isSvg) { node.remove(); continue; }
      node.textContent = sanitizeCssText(node.textContent);
    }
    if (tag === 'input') {
      if (node.getAttribute('type')?.toLowerCase() !== 'checkbox') { node.remove(); continue; }
      node.disabled = true;
      node.removeAttribute('name');
      node.removeAttribute('form');
    }
    for (const attr of Array.from(node.attributes)) {
      const name = attr.name.toLowerCase();
      const value = attr.value;
      if (name.startsWith('on') || REMOVE_ATTRIBUTES.has(name) || name.startsWith('data-mds-')) {
        node.removeAttributeNode(attr);
        continue;
      }
      if (name === 'style') {
        node.setAttribute(name, sanitizeCssText(value));
      } else if (name === 'src') {
        if (tag !== 'img' || isSvg) { node.removeAttributeNode(attr); continue; }
        const dataUrl = safeImageData(value, allowSvgData);
        if (dataUrl) node.setAttribute('src', dataUrl);
        else node.removeAttributeNode(attr);
      } else if (name === 'href' || name === 'xlink:href') {
        if (tag === 'a') {
          if (!safeAnchor(value)) node.removeAttributeNode(attr);
          else if (!FRAGMENT.test(value)) {
            node.setAttribute('rel','noreferrer noopener');
            node.setAttribute('target','_blank');
          } else node.removeAttribute('target');
        } else if (isSvg && tag === 'image') {
          // No nested SVG data images; prohibit data recursion in helpers.
          if (!isRaster(value) && !FRAGMENT.test(value)) node.removeAttributeNode(attr);
        } else if (!isSvg || !FRAGMENT.test(value)) node.removeAttributeNode(attr);
      } else if (isSvg && /\burl\s*\(/i.test(value)) {
        node.setAttribute(attr.name, sanitizeCssText(value));
      }
    }
    if (tag === 'img' && !node.getAttribute('src')) {
      const label = root.ownerDocument.createElement('span');
      label.className = 'mds-export-image-omitted';
      label.textContent = node.getAttribute('alt') || '[未包含图片]';
      node.replaceWith(label);
    }
  }
}

const purify = (value, profiles) => DOMPurify.sanitize(value, {
  USE_PROFILES: profiles,
  FORBID_TAGS: DANGEROUS_TAGS,
  ADD_TAGS: ['style'],
  // Mermaid's markers/clip paths, a11y and math output must remain intact.
  ADD_ATTR: ['xmlns','xmlns:xlink','viewBox','xlink:href','marker-start','marker-end',
    'marker-mid','preserveAspectRatio','aria-label','aria-roledescription'],
  ALLOW_DATA_ATTR: true,
  ALLOW_ARIA_ATTR: true,
  RETURN_DOM_FRAGMENT: true,
});

export function makeSafeDocumentFragment(container) {
  if (!(container && container.cloneNode)) throw new TypeError('Valid rendered content is required');
  const clone = container.cloneNode(true);
  stripInteractive(clone);
  // The preview input is already sanitized. Repeat the security boundary
  // here because an HTML file will be opened in a normal browser.
  const cleaned = purify(clone.innerHTML, { html: true, svg: true, svgFilters: true, mathMl: true });
  const wrapper = container.ownerDocument.createElement('div');
  wrapper.append(cleaned);
  sanitizeResources(wrapper);
  return wrapper;
}

export function serializeSafeSvg(sourceSvg, size = svgNaturalSize(sourceSvg)) {
  if (sourceSvg?.localName !== 'svg') throw new TypeError('Invalid diagram SVG');
  const cloned = sourceSvg.cloneNode(true);
  const cleaned = purify(new XMLSerializer().serializeToString(cloned), { svg: true, svgFilters: true });
  const wrapper = document.createElement('div');
  wrapper.append(cleaned);
  sanitizeResources(wrapper, { allowSvgData: false });
  const svg = wrapper.querySelector('svg');
  if (!svg) throw new Error('无法安全导出此 SVG');
  svg.removeAttribute('tabindex');
  svg.removeAttribute('data-mds-diagram-tools');
  svg.style.removeProperty('width');
  svg.style.removeProperty('height');
  svg.style.removeProperty('max-width');
  svg.style.removeProperty('max-height');
  svg.setAttribute('width',String(size.width));
  svg.setAttribute('height',String(size.height));
  if (!svg.getAttribute('viewBox')) svg.setAttribute('viewBox','0 0 ' + size.width + ' ' + size.height);
  // XMLSerializer writes the namespace from the SVG DOM node.
  const serialized = new XMLSerializer().serializeToString(svg);
  return { svg: serialized, ...size };
}

export function svgDataUrl(value) {
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(value);
}
