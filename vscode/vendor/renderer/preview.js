import MarkdownIt from "markdown-it";
import DOMPurify from "dompurify";
import katex from "katex";
import hljs from "highlight.js/lib/common";
import footnote from "markdown-it-footnote";
import mermaid from "mermaid";
import "katex/dist/katex.min.css";
import "../../../shared/renderer/reading.css";

const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => (
  { "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;" }[c]
));
const MAX_MATH = 10000;
const MAX_DIAGRAM = 60000;
const MAX_SVG = 2_500_000;
const MAX_IMAGE_DATA = 28_000_000;
// 32 MiB decoded hard cap; normal preview resolver may return tooLarge earlier.
const MAX_MEDIA_DATA = 4 * Math.ceil(32 * 1024 * 1024 / 3) + 128;
// Bound total decoded resources retained by one preview, in addition to
// native per-file limits. At most three resolver reads run concurrently.
const MAX_PREVIEW_ASSET_BYTES = 64 * 1024 * 1024;
// The full preview and independently mounted editor blocks share one budget
// and one native hydration semaphore. 96 MiB accommodates a full 64 MiB
// document plus one maximum-sized visible widget resource.
const MAX_GLOBAL_ASSET_BYTES = 96 * 1024 * 1024;
const MAX_GLOBAL_ASSET_JOBS = 3;
let globalAssetBytes = 0, activeAssetJobs = 0;
const assetWaiters = [];
const assetLedgers = new WeakMap();
const assetFinalizer = typeof FinalizationRegistry === "function" ?
  new FinalizationRegistry(ledger=>{
    // Best-effort fallback for detached hosts that forgot explicit disposal.
    // Ledger stores only a byte count, never a container or resource payload.
    if(ledger.active){ledger.active=false;globalAssetBytes-=ledger.bytes;ledger.bytes=0;}
  }):null;

function assetLedger(container){
  let ledger=assetLedgers.get(container);
  if(!ledger){
    ledger={bytes:0,active:true};
    assetLedgers.set(container,ledger);
    assetFinalizer?.register(container,ledger,ledger);
  }
  return ledger;
}
function releaseLedger(container){
  const ledger=assetLedgers.get(container);
  if(!ledger)return;
  if(ledger.active){ledger.active=false;globalAssetBytes-=ledger.bytes;ledger.bytes=0;}
  assetFinalizer?.unregister(ledger);assetLedgers.delete(container);
}
function liveJob(current){try{return current();}catch{return false;}}
function pruneAssetWaiters(){
  for(let i=assetWaiters.length-1;i>=0;i--){
    const waiter=assetWaiters[i];
    if(!liveJob(waiter.current)){assetWaiters.splice(i,1);waiter.resolve(false);}
  }
}
function pumpAssetWaiters(){
  pruneAssetWaiters();
  while(activeAssetJobs<MAX_GLOBAL_ASSET_JOBS&&assetWaiters.length){
    const waiter=assetWaiters.shift();
    if(!liveJob(waiter.current)){waiter.resolve(false);continue;}
    activeAssetJobs++;waiter.resolve(true);
  }
}
async function withSharedAssetSlot(work,current){
  if(!liveJob(current))return;
  const acquired=await new Promise(resolve=>{
    assetWaiters.push({resolve,current});pumpAssetWaiters();
  });
  if(!acquired)return;
  try{if(liveJob(current))await work();}
  finally{activeAssetJobs--;pumpAssetWaiters();}
}
class PreviewBudgetError extends Error{
  constructor(message){super(message);this.name="PreviewBudgetError";}
}
const renderedBlocks = new WeakMap();
const attachmentHandlers = new WeakMap();
const readonlyIds = new WeakMap();
let readonlySerial = 0;
const latestRender = new WeakMap();
let renderSerial = 0;
let diagramSerial = 0;
let renderQueue = Promise.resolve();
let mermaidStarted = false;

// Store neutral sanitized SVG, not live DOM nodes; bounded LRU.
const graphCache = new Map();
let graphCacheBytes = 0;
function cacheGet(key) {
  const v = graphCache.get(key);
  if (v) { graphCache.delete(key); graphCache.set(key, v); }
  return v;
}
function cachePut(key, value) {
  const size = value.xml.length * 2 + key.length * 2;
  if (size > 4_000_000) return;
  if (graphCache.has(key)) graphCacheBytes -= graphCache.get(key).size;
  graphCache.set(key, { ...value, size });
  graphCacheBytes += size;
  while (graphCache.size > 32 || graphCacheBytes > 10_000_000) {
    const k = graphCache.keys().next().value;
    graphCacheBytes -= graphCache.get(k).size;
    graphCache.delete(k);
  }
}

function sourceLine(token) { return token.map ? token.map[0] + 1 : null; }
function lineAttr(token) {
  const line = sourceLine(token);
  return line == null ? "" : ' data-source-line="' + line + '"';
}
function diagnostic(env, type, line, message) {
  const item = { type, line: line ?? null, message: String(message).slice(0,500) };
  env.errors.push(item);
  return item;
}
function escapedAt(s, pos) {
  let n = 0;
  while (pos > 0 && s[--pos] === "\\") n++;
  return n % 2 === 1;
}
function mathValue(source, display, env, line) {
  try {
    if (!source.trim() || source.length > MAX_MATH) throw new Error("公式为空或过长");
    return katex.renderToString(source, {
      displayMode: display, throwOnError: true, strict: "ignore",
      trust: false, maxExpand: 500, maxSize: 20, macros: {}
    });
  } catch (err) {
    diagnostic(env,"math",line,err?.message || "公式解析失败");
    return '<span class="math-error" title="' + escapeHtml(err?.message || "公式解析失败") + '">' +
      escapeHtml(display ? "$$" + source + "$$" : "$" + source + "$") + '</span>';
  }
}
function mathInline(state, silent) {
  const s = state.src, p = state.pos, end = state.posMax;
  if (s[p] !== "$" || s[p + 1] === "$" || p + 1 >= end || /\s/.test(s[p+1])) return false;
  let q = p + 1;
  while (q < end && q - p <= MAX_MATH) {
    if (s[q] === "\n" || s[q] === "\r") return false;
    if (s[q] === "$" && !escapedAt(s,q)) {
      if (q > p+1 && !/\s/.test(s[q-1]) && s[q+1] !== "$" && !/\d/.test(s[q+1] || "")) {
        if (!silent) {
          const tok = state.push("math_inline","math",0);
          tok.content = s.slice(p+1,q);
        }
        state.pos = q+1; return true;
      }
      return false;
    }
    q++;
  }
  return false;
}
function mathBlock(state,startLine,endLine,silent) {
  if (state.sCount[startLine] - state.blkIndent >= 4) return false;
  const lineText = (n) => state.src.slice(state.bMarks[n]+state.tShift[n],state.eMarks[n]);
  const first = lineText(startLine).trim();
  if (!first.startsWith("$$") || first.startsWith("$$$")) return false;
  let source, stopLine;
  if (first.length > 4 && first.endsWith("$$") && !escapedAt(first, first.length-2)) {
    source = first.slice(2,-2); stopLine = startLine+1;
  } else {
    const lines = [first.slice(2)];
    stopLine = startLine+1;
    let total = lines[0].length;
    let closed = false;
    while (stopLine < endLine && total <= MAX_MATH) {
      const row = lineText(stopLine), t = row.trimEnd();
      if (t.endsWith("$$") && !escapedAt(t,t.length-2)) {
        lines.push(t.slice(0,-2)); stopLine++; closed = true; break;
      }
      lines.push(row); total += row.length+1; stopLine++;
    }
    if (!closed) return false;
    source = lines.join("\n").trim();
  }
  if (silent) return true;
  const tok = state.push("math_block","math",0);
  tok.block = true;
  tok.map = [startLine,stopLine];
  tok.content = source;
  state.line = stopLine;
  return true;
}
function inlineLabel(children) {
  let text = "";
  for (const t of children || []) {
    if (t.type === "text" || t.type === "code_inline" || t.type === "math_inline" || t.type === "image") text += t.content || "";
    else if (t.type === "softbreak" || t.type === "hardbreak") text += " ";
    else if (t.children) text += inlineLabel(t.children);
  }
  return text.trim();
}
function slug(value) {
  return String(value || "").normalize("NFC").toLowerCase()
    .replace(/[^\p{Letter}\p{Number}\p{Mark}_\s-]/gu,"")
    .replace(/\s+/g,"-").replace(/-+/g,"-").replace(/^-|-$/g,"") || "section";
}
function markDocument(state) {
  const headings = new Map(), outline = state.env.outline, listStack = [], itemStack = [];
  const headingIdSet = state.env.headingIds, prefix=state.env.headingPrefix||"md-";
  for (let i=0; i<state.tokens.length; i++) {
    const t = state.tokens[i];
    if (t.map && t.nesting === 1) t.attrSet("data-source-line",String(t.map[0]+1));
    if (t.type === "heading_open") {
      const label = inlineLabel(state.tokens[i+1]?.children) || "未命名标题";
      const base = slug(label);
      const n = (headings.get(base) || 0)+1;
      headings.set(base,n);
      let id = prefix+base+(n>1 ? "-"+n : "");
      let k = n;
      while (headingIdSet.has(id)) id = prefix+base+"-"+(++k);
      headingIdSet.add(id);
      t.attrSet("id",id);
      outline.push({id,text:label,level:Number(t.tag.slice(1)),line:sourceLine(t) || 1});
    }
    if (t.type === "bullet_list_open" || t.type === "ordered_list_open") listStack.push(t);
    if (t.type === "bullet_list_close" || t.type === "ordered_list_close") listStack.pop();
    if (t.type === "list_item_open") itemStack.push({ token:t, consumed:false });
    if (t.type === "list_item_close") itemStack.pop();
    const item = itemStack.at(-1);
    if (item && !item.consumed && t.type === "inline" && t.children?.[0]?.type === "text") {
      item.consumed = true;
      const m = /^\[([ xX])\](?:\s+|$)/.exec(t.children[0].content);
      if (m) {
        const box = new state.Token("task_checkbox","span",0);
        box.meta = { checked: m[1].toLowerCase() === "x" };
        t.children[0].content = t.children[0].content.slice(m[0].length);
        t.children.unshift(box);
        item.token.attrJoin("class","md-task-item");
        listStack.at(-1)?.attrJoin("class","md-task-list");
      }
    }
  }
  // Only local heading fragments navigate; external and relative links remain copyable.
  for (const t of state.tokens) {
    for (const c of t.children || []) {
      if (c.type !== "link_open") continue;
      const href = c.attrGet("href") || "";
      if (/^attachment:/i.test(href)) {
        c.meta = { attachment:href.slice(href.indexOf(":")+1) };
        c.attrs = c.attrs.filter(([name]) => name !== "href");
      } else if (href.startsWith("#")) {
        let target;
        try { target = decodeURIComponent(href.slice(1)); } catch { target = href.slice(1); }
        const candidate = headingIdSet.has(target) ? target : prefix+slug(target);
        if (headingIdSet.has(candidate)) c.attrSet("href","#"+candidate);
        else { c.attrSet("data-link",href); c.attrs = c.attrs.filter(([name]) => name !== "href"); }
      } else {
        c.attrSet("data-link",href);
        c.attrs = c.attrs.filter(([name]) => name !== "href");
        if (!c.attrGet("title")) c.attrSet("title",href);
        c.attrSet("role","link");
        c.attrJoin("class","md-inert-link");
      }
    }
  }
}

const md = new MarkdownIt("commonmark", {
  html:false, linkify:true, typographer:false, breaks:false, xhtmlOut:false
});
md.enable(["table","strikethrough","linkify"]);
md.use(footnote);
md.block.ruler.before("fence","math_block",mathBlock,{alt:["paragraph","reference","blockquote","list"]});
md.inline.ruler.before("escape","math_inline",mathInline);
md.core.ruler.push("mark_document",markDocument);
md.renderer.rules.task_checkbox = (tokens,i) => {
  const checked = tokens[i].meta?.checked === true;
  return '<span class="md-task-box'+(checked ? ' checked' : '')+'" role="checkbox" aria-checked="'+
    String(checked)+'" aria-disabled="true">'+(checked ? "✓" : "")+'</span> ';
};
md.renderer.rules.math_inline = (tokens,i,opts,env) => (
  '<span class="math-inline">'+mathValue(tokens[i].content,false,env,null)+'</span>'
);
md.renderer.rules.math_block = (tokens,i,opts,env) => {
  const t = tokens[i];
  return '<div class="math-display"'+lineAttr(t)+'>'+mathValue(t.content,true,env,sourceLine(t))+'</div>\n';
};
// Explicit local extensions reuse standard Markdown link and image syntax.
// They never interpret arbitrary HTML, remote URLs, or a source MIME as authority.
md.renderer.rules.link_open = (tokens,i,opts,env,self) => {
  const t=tokens[i];
  if (typeof t.meta?.attachment !== "string") return self.renderToken(tokens,i,opts);
  const id=env.media.length+1;
  env.media.push({id,kind:"attachment",src:t.meta.attachment});
  return '<a class="mds-attachment" data-media-index="'+id+'" data-asset-status="pending" aria-disabled="true">';
};
md.renderer.rules.image = (tokens,i,opts,env) => {
  const t = tokens[i], label = inlineLabel(t.children) || t.content || "";
  const src=t.attrGet("src")||"";
  if (/^video:/i.test(src)) {
    const id=env.media.length+1;
    env.media.push({id,kind:"video",src:src.slice(src.indexOf(":")+1),label,title:t.attrGet("title")||""});
    return '<span class="mds-video" data-media-index="'+id+'" data-asset-status="pending">'+
      '<span class="mds-media-status">'+escapeHtml(label||"本地视频")+'（正在加载…）</span></span>';
  }
  const id = env.images.length+1;
  env.images.push({id,src,alt:label,title:t.attrGet("title")||""});
  return '<span class="md-image-placeholder" data-image-index="'+id+'" role="img" aria-label="'+
    escapeHtml(label || "本地图像")+'">'+escapeHtml(label || "本地图像")+'</span>';
};
function renderCode(t,language,cache) {
  let code = escapeHtml(t.content);
  if (language && hljs.getLanguage(language) && t.content.length <= 100000) {
    // Identical examples share highlighting work only during this parse.
    // Every occurrence is still sanitized and gets its own source line.
    const key=cache && t.content.length<=4096 ? language+'\n'+t.content : null;
    if(key && cache.has(key))code=cache.get(key);
    else try {
      code=hljs.highlight(t.content,{language,ignoreIllegals:true}).value;
      if(key && cache.size<96 && code.length<=16384)cache.set(key,code);
    } catch { /* plain text fallback */ }
  }
  return '<pre class="md-code-block"'+lineAttr(t)+'><code class="hljs" data-language="'+
    escapeHtml(language || "text")+'">'+code+'</code></pre>\n';
}
md.renderer.rules.fence = (tokens,i,opts,env) => {
  const t = tokens[i], mode = t.info.trim().split(/\s+/)[0].toLowerCase();
  if (mode === "mermaid") {
    const index = env.diagrams.length+1;
    env.diagrams.push({index,source:t.content,line:sourceLine(t)});
    return '<figure class="diagram" data-diagram="'+index+'"'+lineAttr(t)+'>'+
      '<p class="diagram-placeholder">正在生成流程图…</p></figure>\n';
  }
  return renderCode(t,mode,env.codeCache);
};
md.renderer.rules.code_block = (tokens,i) => renderCode(tokens[i],"");
md.renderer.rules.hr = (tokens,i) => '<hr'+lineAttr(tokens[i])+'>\n';
md.renderer.rules.table_open = (tokens,i,opts,env,self) => (
  '<div class="table-scroll"'+lineAttr(tokens[i])+'>'+self.renderToken(tokens,i,opts)
);
md.renderer.rules.table_close = (tokens,i,opts,env,self) => self.renderToken(tokens,i,opts)+'</div>\n';

function initMermaid() {
  if (mermaidStarted) return;
  mermaid.initialize({
    startOnLoad:false, securityLevel:"strict", theme:"base", htmlLabels:false,
    suppressErrorRendering:true, maxTextSize:MAX_DIAGRAM, maxEdges:500,
    fontFamily:"Arial, Microsoft YaHei, PingFang SC, sans-serif",
    themeVariables:{
      fontFamily:"Arial, Microsoft YaHei, PingFang SC, sans-serif",fontSize:"14px",
      primaryColor:"#f3f3f3",primaryBorderColor:"#d0d0d0",primaryTextColor:"#414141",
      lineColor:"#777777",clusterBkg:"#fafafa",clusterBorder:"#d0d0d0",
      edgeLabelBackground:"#fcfcfc",tertiaryColor:"#fafafa"
    },
    flowchart:{htmlLabels:false,nodeSpacing:22,rankSpacing:43,curve:"stepBefore",
      padding:16,diagramPadding:6,wrappingWidth:190,useMaxWidth:false},
    themeCSS:[
      ".node .basic.label-container {rx:16px;ry:16px;stroke-width:1px}",
      ".node text {font-size:14px;font-weight:600;fill:#414141}",
      '.node tspan[font-weight="normal"] {font-weight:600}',
      ".edgeLabels text {font-size:13px;font-weight:600;fill:#414141}",
      '.edgeLabels tspan[font-weight="normal"] {font-weight:600}',
      ".edgeLabel .label rect.background {opacity:1;rx:13px;ry:13px;fill:#fcfcfc;stroke:#dbdbdb;stroke-width:1px}",
      ".cluster-label text {font-size:14px;fill:#252525}",
      ".edgePaths .flowchart-link {stroke-linecap:round;stroke-linejoin:round}",
      ".marker {fill:#777777;stroke:#777777}"
    ].join("\n")
  });
  mermaidStarted = true;
}

// Reject untrusted config and resource directives before Mermaid creates active DOM.
function cssDecoded(value) {
  return value.replace(/\/\*[\s\S]*?\*\//g,"")
    .replace(/\\([a-fA-F0-9]{1,6})[\t\n\r\f ]?|\\([\s\S])/g,(_,hex,char) => {
      const n = hex ? parseInt(hex,16) : 0;
      return hex ? ((n>0 && n<=0x10ffff) ? String.fromCodePoint(n) : "\ufffd") : (char || "");
    });
}
function safeCss(raw) {
  const value = cssDecoded(String(raw || ""));
  if (/@import\b|@font-face\b|(?:https?|ftp|file|javascript|vbscript|data|blob)\s*:|expression\s*\(|image-set\s*\(|-moz-binding|behavior\s*:|(?:^|[("' \t])\/\/[^/ ]/i.test(value)) return false;
  for (const m of value.matchAll(/url\s*\(\s*([^)]*)\)/gi)) {
    if (!/^['"]?#[a-z0-9_:.@%+-]+['"]?$/i.test(m[1].trim())) return false;
  }
  if (/url\s*\(/i.test(value.replace(/url\s*\(\s*([^)]*)\)/gi,""))) return false;
  return true;
}
function preflightGraph(source) {
  const text = source.trim();
  if (!text || text.length > MAX_DIAGRAM) throw new Error("流程图为空或超出 60,000 字符限制");
  if (/^---(?:\r?\n|$)/.test(text) || /%%\s*\{/.test(text)) {
    throw new Error("暂不允许 Mermaid 配置指令或 YAML 配置头（离线安全模式）");
  }
  const decoded = cssDecoded(text);
  if (/<\s*\/?\s*(?:script|style|image|img|foreignobject|iframe|object|embed|link|video|audio)\b/i.test(decoded) ||
      /(?:https?|ftp|file)\s*:\/\/|(?:javascript|vbscript|blob)\s*:|data\s*:[^\s,;]*[,;]|url\s*\(|@import\b|@font-face\b|@\{[^}]*\b(?:img|image|icon)\s*:/i.test(decoded) ||
      /^\s*(?:click|link)\s+/mi.test(decoded) || /(?:\bhref\s*=|\bsrc\s*=)/i.test(decoded)) {
    throw new Error("流程图包含外部资源或交互链接，离线预览不予加载");
  }
  return text;
}
// Adapted from the independently implemented prior offline renderer.
// Preserve endpoints, line styles, labels, topology; round only orthogonal elbows.
export function roundOrthogonalPath(path) {
  const d = path.getAttribute("d") || "";
  if (!d.startsWith("M") || !/^[ML0-9eE+., -]+$/.test(d)) return;
  const n = (d.match(/[+-]?(?:[0-9]*[.])?[0-9]+(?:[eE][+-]?[0-9]+)?/g)||[]).map(Number);
  if (n.length<6 || n.length%2 || !n.every(Number.isFinite)) return;
  const pts = [];
  for (let i=0;i<n.length;i+=2) {
    const p=[n[i],n[i+1]], k=pts.at(-1);
    if(!k || p[0]!==k[0] || p[1]!==k[1]) pts.push(p);
  }
  if (pts.length<3 || pts.some((p,i)=>i>0 && p[0]!==pts[i-1][0] && p[1]!==pts[i-1][1])) return;
  const f=p=>p.map(v=>Math.round(v*1000)/1000).join(",");
  let route="M"+f(pts[0]);
  for(let i=1;i<pts.length-1;i++) {
    const [a,b,c]=[pts[i-1],pts[i],pts[i+1]];
    if((a[0]===b[0]&&b[0]===c[0])||(a[1]===b[1]&&b[1]===c[1])) {route+="L"+f(b);continue;}
    const l1=Math.hypot(a[0]-b[0],a[1]-b[1]),l2=Math.hypot(c[0]-b[0],c[1]-b[1]);
    const r=Math.min(6,l1/2,l2/2);
    const before=[b[0]+(a[0]-b[0])*r/l1,b[1]+(a[1]-b[1])*r/l1];
    const after=[b[0]+(c[0]-b[0])*r/l2,b[1]+(c[1]-b[1])*r/l2];
    route+="L"+f(before)+"Q"+f(b)+" "+f(after);
  }
  path.setAttribute("d",route+"L"+f(pts.at(-1)));
}
function parseSvg(text) {
  if (typeof text !== "string" || text.length > MAX_SVG) throw new Error("SVG 超出大小限制");
  if (/<!DOCTYPE|<!ENTITY/i.test(text)) throw new Error("SVG 不允许实体或 DTD");
  const parsed = new DOMParser().parseFromString(text,"image/svg+xml");
  const svg = parsed.documentElement;
  if (!svg || svg.localName !== "svg" || svg.namespaceURI !== "http://www.w3.org/2000/svg" ||
      parsed.querySelector("parsererror")) throw new Error("无效 SVG");
  return svg;
}
function inspectSvg(svg) {
  const prohibited = new Set(["script","foreignobject","image","a","animate","animatetransform","animatemotion",
    "set","discard","iframe","object","embed","audio","video","link","meta"]);
  for (const el of [svg,...svg.querySelectorAll("*")]) {
    if (prohibited.has(el.localName.toLowerCase())) throw new Error("SVG 包含不允许的元素："+el.localName);
    for (const at of [...el.attributes]) {
      const name = at.name.toLowerCase(), value = at.value;
      if (name.startsWith("on") || name === "src" || name === "srcset" || name === "xml:base") {
        throw new Error("SVG 包含不允许的属性");
      }
      if ((name === "href" || name.endsWith(":href")) && !/^#[a-z0-9_:.@%+-]+$/i.test(value)) {
        throw new Error("SVG 包含外部引用");
      }
      if (name === "style" || /url\s*\(/i.test(cssDecoded(value))) {
        if (!safeCss(value)) throw new Error("SVG 包含外部样式引用");
      }
    }
    if (el.localName.toLowerCase() === "style" && !safeCss(el.textContent)) {
      throw new Error("SVG 包含外部样式定义");
    }
  }
}
// Styles in an inline SVG are not automatically confined to the SVG tree.
 // Scope every normal generated selector to that graph (including @media rules).
function confineSvgStyles(svg) {
  const rootId=svg.getAttribute("id");
  if(!rootId || !/^[A-Za-z_][\w-]*$/.test(rootId)) throw new Error("SVG 根标识无效");
  const boundary=":is(#"+rootId+", #"+rootId+" *)";
  function rewrite(rules) {
    for(const rule of rules) {
      if(rule.type===CSSRule.STYLE_RULE) rule.selectorText=boundary+":is("+rule.selectorText+")";
      else if(rule.cssRules && rule.type!==CSSRule.KEYFRAMES_RULE) rewrite(rule.cssRules);
    }
  }
  for(const node of svg.querySelectorAll("style")) {
    if(!safeCss(node.textContent)) throw new Error("SVG 样式不安全");
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(node.textContent || "");
    rewrite(sheet.cssRules);
    node.textContent=Array.from(sheet.cssRules,r=>r.cssText).join("\n");
  }
}

function sanitizeSvg(text, requireSize=true) {
  const orig = parseSvg(text);
  inspectSvg(orig);
  const clean = DOMPurify.sanitize(new XMLSerializer().serializeToString(orig),{
    USE_PROFILES:{svg:true,svgFilters:true},
    ADD_TAGS:["style","use"],
    FORBID_TAGS:["foreignobject","script","image","a","animate","animatetransform","animatemotion",
      "set","discard","iframe","object","embed"],
    FORBID_ATTR:["target","ping","src","srcset","xml:base"],
    ALLOW_DATA_ATTR:true
  });
  const svg = parseSvg(clean);
  inspectSvg(svg);
  if (requireSize) confineSvgStyles(svg);
  svg.querySelectorAll(".node rect.basic.label-container").forEach(x=>{x.setAttribute("rx","16");x.setAttribute("ry","16");});
  svg.querySelectorAll(".edgeLabel rect.background").forEach(x=>{x.setAttribute("rx","13");x.setAttribute("ry","13");});
  if (svg.classList.contains("flowchart")) svg.querySelectorAll("path.flowchart-link").forEach(roundOrthogonalPath);
  let vb = (svg.getAttribute("viewBox")||"").trim().split(/[ ,]+/).map(Number);
  let width, height;
  if(vb.length===4 && vb.every(Number.isFinite) && vb[2]>0 && vb[3]>0) {
    width=vb[2];height=vb[3];
  } else {
    const readPixels = (v) => /^\s*(?:\d+(?:\.\d+)?)\s*(?:px)?\s*$/.test(v||"") ? parseFloat(v) : NaN;
    width = readPixels(svg.getAttribute("width")); height = readPixels(svg.getAttribute("height"));
    if (width>0 && height>0) svg.setAttribute("viewBox","0 0 "+width+" "+height);
  }
  if (requireSize && (!(width>0 && height>0) || width>100000 || height>100000)) throw new Error("SVG 尺寸无效");
  if (width>0 && height>0) { svg.setAttribute("width",String(width));svg.setAttribute("height",String(height)); }
  svg.style.removeProperty("max-width");
  return {xml:new XMLSerializer().serializeToString(svg), width, height};
}
function uniqueSvg(record) {
  const svg = parseSvg(record.xml);
  const prefix = "mdg-instance-"+(++diagramSerial)+"-";
  const refs = new Map();
  let i=0;
  for (const el of [svg,...svg.querySelectorAll("[id]")]) {
    const old = el.getAttribute("id");
    if (!old || refs.has(old)) { if (old) el.removeAttribute("id"); continue; }
    const id = prefix+(++i);
    refs.set(old,id); el.setAttribute("id",id);
  }
  const replaceUrls = (v) => v.replace(/url\s*\(\s*(['"]?)#([^)'"]+)\1\s*\)/gi,(match,q,id) => (
    refs.has(id.trim()) ? "url(#"+refs.get(id.trim())+")" : match
  ));
  const replaceSelectors = (v) => {
    let out = replaceUrls(v);
    // Mermaid styles are explicitly scoped to root or internal IDs.
    out = out.replace(/#([A-Za-z_][\w:.@%+-]*)/g,(m,id) => refs.has(id) ? "#"+refs.get(id) : m);
    return out;
  };
  for (const el of [svg,...svg.querySelectorAll("*")]) {
    for (const attr of [...el.attributes]) {
      const n=attr.name, val=attr.value;
      let updated=replaceUrls(val);
      if ((n==="href"||n.endsWith(":href"))&&val.startsWith("#")&&refs.has(val.slice(1))) updated="#"+refs.get(val.slice(1));
      if (n==="aria-labelledby"||n==="aria-describedby") updated=val.split(/\s+/).map(v=>refs.get(v)||v).join(" ");
      if(updated!==val) {
        if(attr.namespaceURI) el.setAttributeNS(attr.namespaceURI,n,updated);else el.setAttribute(n,updated);
      }
    }
    if(el.localName==="style") el.textContent=replaceSelectors(el.textContent||"");
  }
  return document.importNode(svg,true);
}
function getDiagram(source, current) {
  const validated = preflightGraph(source); const key = "mermaid-11.17.2:reading-v1:"+validated;
  const cached = cacheGet(key);
  if(cached) return Promise.resolve(cached);
  const task = renderQueue.then(async () => {
    if(!current()) return null;
    const again=cacheGet(key);if(again)return again;
    initMermaid();
    const id="mdg-render-"+(++diagramSerial);
    const host=document.createElement("div");
    host.style.cssText="position:fixed;left:-100000px;top:0;width:1200px;visibility:hidden;pointer-events:none";
    host.setAttribute("aria-hidden","true");
    document.body.appendChild(host);
    try {
      const r = await mermaid.render(id,validated,host);
      const record=sanitizeSvg(r.svg);
      cachePut(key,record);
      return record;
    } finally { host.remove(); }
  });
  renderQueue = task.catch(()=>undefined);
  return task;
}

function safeLocalPath(src,ordinaryImage=false) {
  let p;
  const raw=String(src||"");
  // Standard Markdown images may include a URL query/fragment. Split only
  // unencoded delimiters; encoded #/%/space are genuine filename characters.
  const relative=ordinaryImage?raw.split(/[?#]/,1)[0]:raw;
  if(!ordinaryImage&&/[?#]/.test(relative))return null;
  try { p=decodeURIComponent(relative); } catch { return null; }
  if (!p || p.length>4096 || /^[\\/]|^[a-z][a-z0-9+.-]*:/i.test(p) ||
      /[\x00-\x1f\x7f:?*"<>|]/.test(p) || /%[a-f0-9]{2}/i.test(p)) return null;
  const parts = p.split(/[\\/]/).filter(x=>x && x!==".");
  // Windows path canonicalization must not turn a ".. " or ".. ." segment
  // into a parent directory. Reject residual encoded escape chains as well.
  if(!parts.length||parts.some(x=>x===".." || /[ .]$/.test(x))) return null;
  // Validate decoded characters here, but pass a canonical *encoded* relative
  // URL to the native resolver. Native decodes exactly once after splitting
  // raw URL delimiters, so a real "图#一.png" is never truncated to "图".
  const encoded=parts.map(encodeURIComponent).join("/");
  if(encoded.length>4096)return null;
  return {encoded,decoded:parts.join("/"),basename:parts.at(-1)};
}
function validateImageData(data) {
  if(typeof data!=="string" || data.length>MAX_IMAGE_DATA) throw new Error("图像无效或超出大小限制");
  const m = /^data:image\/(png|jpe?g|gif|webp|bmp|avif|x-icon|vnd\.microsoft\.icon|svg\+xml);base64,([A-Za-z0-9+/]+={0,2})$/i.exec(data);
  if(!m) throw new Error("不支持的图像类型");
  if(m[1].toLowerCase()!=="svg+xml") return data;
  const decoded=new TextDecoder().decode(Uint8Array.from(atob(m[2]),c=>c.charCodeAt(0)));
  const {xml}=sanitizeSvg(decoded,false);
  const bytes=new TextEncoder().encode(xml);
  let binary="";
  for(let i=0;i<bytes.length;i+=16384) binary+=String.fromCharCode(...bytes.subarray(i,i+16384));
  return "data:image/svg+xml;base64,"+btoa(binary);
}
// The media resolver is a capability supplied by the active document session.
// A MIME extension alone is insufficient: we validate the returned URI again.
function validMediaData(data,kind,path) {
  if (typeof data!=="string" || data.length>MAX_MEDIA_DATA) throw new Error("附件或视频无效或过大");
  const sep=data.indexOf(",");
  const mime=data.slice(0,sep).toLowerCase(), body=data.slice(sep+1);
  if (sep<=0 || !body || body.length%4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(body)) throw new Error("附件编码不合法");
  if (kind==="attachment") {
    if(mime!=="data:application/octet-stream;base64") throw new Error("附件类型不安全");
  } else {
    const extension=path.split(".").at(-1)?.toLowerCase();
    const byExtension={mp4:"mp4",m4v:"mp4",webm:"webm",ogg:"ogg",ogv:"ogg"};
    if (!byExtension[extension] || mime!=="data:video/"+byExtension[extension]+";base64") throw new Error("不支持的视频类型");
  }
  return data;
}

function queryNodes(nodes,selector) {
  for (const n of nodes) {
    if (n.nodeType!==1) continue;
    if(n.matches(selector)) return n;
    const inner=n.querySelector(selector);
    if(inner) return inner;
  }
  return null;
}

function owned(container,node,current) {return current()&&container.contains(node);}
function mediaNote(node,message) {
  let status=node.querySelector(":scope > .mds-media-status");
  if(!status){
    status=document.createElement("span");
    status.className="mds-media-status";
    node.append(status);
  }
  status.textContent=String(message).slice(0,150);
}
function installAttachmentHandler(container,current,options) {
  let handler=attachmentHandlers.get(container);
  if (!handler) {
    handler={current:null,save:null};
    container.addEventListener("click",async event=>{
      const node=event.target instanceof Element && event.target.closest("a.mds-attachment");
      if (!node || !container.contains(node)) return;
      const {current,save}=handler;
      const path=node.dataset.assetPath;
      // Always suppress stale/invalid media and synthetic (non-user) clicks.
      if (!event.isTrusted || !current?.() || !path || node.getAttribute("aria-disabled")==="true") {
        event.preventDefault();return;
      }
      if(!save) return; // HTML/browser download is only a trusted user gesture.
      event.preventDefault();
      if(node.dataset.saving==="true")return;
      node.dataset.saving="true";
      try { await save(path); }
      catch {
        if(owned(container,node,current)) mediaNote(node,"（保存附件失败，请重试）");
      } finally {
        if(container.contains(node))delete node.dataset.saving;
      }
    });
    attachmentHandlers.set(container,handler);
  }
  handler.current=current;
  handler.save=options.saveAttachment;
}

async function hydrateImage(job,node,container,current,resolve,reserve,env) {
  if(!node||!owned(container,node,current))return;
  try {
    const info=safeLocalPath(job.src,true);
    if(!info){
      node.dataset.assetStatus="blocked";node.dataset.imageStatus="blocked";
      if(/^https?:/i.test(job.src))throw new Error("未加载网络图片");
      if(/^(?:[a-z]:|[\\/])/i.test(job.src))throw new Error("请使用文档目录内的相对路径");
      if(/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(job.src))throw new Error("图片位于文档目录之外");
      throw new Error("仅加载文档目录内的本地图片");
    }
    if(/\.svg$/i.test(info.basename)){
      node.dataset.assetStatus="blocked";node.dataset.imageStatus="blocked";
      throw new Error("本地 SVG 暂不预览，可使用 PNG");
    }
    const path=info.encoded;
    node.dataset.assetPath=path;node.dataset.assetKind="image";
    node.dataset.assetStatus="pending";node.dataset.imageStatus="pending";
    const result = await resolve(path,"image");
    if (!owned(container,node,current)) return;
    if (!result) throw new Error("本地图像不可用");
    const img=document.createElement("img");
    img.alt=job.alt;
    if(job.title)img.title=job.title;
    img.className="inline-image";
    img.dataset.assetPath=path;img.dataset.assetKind="image";
    img.dataset.assetStatus="ready";img.dataset.imageStatus="ready";
    img.decoding="async";
    const accepted=validateImageData(result);
    const release=reserve(accepted);
    img.src=accepted;
    node.replaceWith(img);
    try { await img.decode?.(); } catch (err) {
      if(owned(container,img,current)) {
        release();
        diagnostic(env,"image",null,"图片解码失败");
        const fallback=document.createElement("span");
        fallback.className="missing-image";
        fallback.dataset.assetPath=path;fallback.dataset.assetKind="image";
        fallback.dataset.assetStatus="unavailable";fallback.dataset.imageStatus="unavailable";
        fallback.textContent=job.alt || "图像无法解码";
        img.replaceWith(fallback);
      }
    }
  } catch (err) {
    if(!owned(container,node,current))return;
    diagnostic(env,"image",null,err?.message || "无法加载图像");
    node.className="missing-image";
    if(node.dataset.assetPath){
      node.dataset.assetStatus="unavailable";node.dataset.imageStatus="unavailable";
    }
    node.removeAttribute("data-image-index");
    node.textContent=(job.alt || "图片") + "（" + String(err?.message || "不可用").slice(0,100) + "）";
    node.setAttribute("aria-label",node.textContent);
  }
}
async function hydrateMedia(job,node,container,current,resolve,reserve,options,env) {
  if(!node||!owned(container,node,current))return;
  try {
    const info=safeLocalPath(job.src);
    if(!info) throw new Error("仅支持已授权文档目录内的本地附件");
    const path=info.encoded;
    node.dataset.assetPath=path;
    node.dataset.assetKind=job.kind;
    const answer=await resolve(path,job.kind);
    if(!owned(container,node,current))return;
    const data=typeof answer==="string"?answer:answer?.dataUrl;
    if(answer?.tooLarge && !data){
      node.dataset.assetStatus="too-large";
      if(job.kind==="attachment"&&options.saveAttachment){
        node.href="#";node.removeAttribute("aria-disabled");node.tabIndex=0;
      }
      mediaNote(node,"（文件过大，未加载预览）");
      diagnostic(env,job.kind,null,"文件超出预览大小限制");
      return;
    }
    if(!data) throw new Error("文件未授权或不可用");
    const accepted=validMediaData(data,job.kind,info.decoded);
    const release=reserve(accepted);
    node.dataset.assetStatus="ready";
    if(job.kind==="attachment"){
      // Only the opaque type and a path-derived basename are exposed.
      node.href=accepted;
      node.download=info.basename;
      node.title="保存附件："+node.download;
      node.removeAttribute("aria-disabled");
    }else{
      const video=document.createElement("video");
      video.controls=true;video.preload="metadata";video.playsInline=true;
      video.autoplay=false;video.disableRemotePlayback=true;
      video.setAttribute("controlslist","nodownload noremoteplayback");
      video.setAttribute("aria-label",job.label||"本地视频");
      if(job.title)video.title=job.title;
      const caption=document.createElement("span");
      caption.className="mds-video-caption";
      caption.textContent=job.label||info.basename;
      // Bound metadata wait: unsupported/corrupt data has a clear fallback;
      // no autoplay or source network fetch. Export need not wait for playback.
      const metadata=new Promise(resolve=>{
        let timer;
        const cleanup=()=>{
          clearTimeout(timer);
          video.removeEventListener("loadedmetadata",onLoaded);
          video.removeEventListener("error",onError);
          video.removeEventListener("mds-media-dispose",onDisposed);
        };
        const onLoaded=()=>{cleanup();resolve("ready");};
        const onError=()=>{cleanup();resolve("error");};
        const onDisposed=()=>{cleanup();resolve("disposed");};
        video.addEventListener("loadedmetadata",onLoaded);
        video.addEventListener("error",onError);
        video.addEventListener("mds-media-dispose",onDisposed);
        timer=setTimeout(()=>{cleanup();resolve("timeout");},3000);
      });
      node.replaceChildren(video,caption);
      video.src=accepted;
      if(await metadata==="error"&&owned(container,node,current)){
        release();
        node.dataset.assetStatus="unavailable";
        video.removeAttribute("src");video.remove();
        mediaNote(node,"（视频格式无法解码）");
        diagnostic(env,"video",null,"视频格式无法解码");
      }
    }
  } catch(err) {
    if(!owned(container,node,current))return;
    const budget=err?.name==="PreviewBudgetError";
    node.dataset.assetStatus=budget?"too-large":"unavailable";
    node.setAttribute("aria-disabled","true");
    node.removeAttribute("href");node.removeAttribute("download");
    if(budget&&job.kind==="attachment"&&options.saveAttachment&&node.dataset.assetPath){
      node.href="#";node.removeAttribute("aria-disabled");node.tabIndex=0;
    }
    if(job.kind==="video") node.replaceChildren(document.createTextNode(job.label||"视频"));
    mediaNote(node,"（"+String(err?.message||"文件不可用").slice(0,100)+"）");
    diagnostic(env,job.kind,null,err?.message||"文件不可用");
  } finally {
    if(owned(container,node,current))node.removeAttribute("data-media-index");
  }
}
async function hydrateGraph(job,figure,container,current,env) {
  if(!figure || !owned(container,figure,current)) return;
  try {
    const record=await getDiagram(job.source,current);
    if(!record||!owned(container,figure,current))return;
    const svg=uniqueSvg(record);
    figure.setAttribute("data-natural-width",String(record.width));
    figure.setAttribute("data-natural-height",String(record.height));
    figure.replaceChildren(svg);
  } catch (err) {
    if(!owned(container,figure,current))return;
    const message=String(err?.message||"流程图解析失败").slice(0,450);
    diagnostic(env,"mermaid",job.line,message);
    const card=document.createElement("div");
    card.className="diagram-error";
    const title=document.createElement("strong");
    title.textContent="Mermaid 图 "+figure.dataset.diagram+" 无法渲染";
    const details=document.createElement("p");
    details.textContent=message;
    const code=document.createElement("pre");
    const content=document.createElement("code");
    content.textContent=job.source;
    code.append(content);card.append(title,details,code);
    figure.replaceChildren(card);
  }
}

function environment(){return {outline:[],headingIds:new Set(),errors:[],images:[],diagrams:[],media:[]};}
function groupTokens(tokens) {
  const groups=[];let start=0,depth=0;
  for(let i=0;i<tokens.length;i++){
    depth+=tokens[i].nesting;
    if(depth===0){groups.push(tokens.slice(start,i+1));start=i+1;}
  }
  if(start<tokens.length)groups.push(tokens.slice(start));
  return groups;
}
function blockDescription(tokens) {
  const base=(tokens.find(t=>t.map)?.map?.[0]??0)+1;
  // Full parsed token identity, not a collision-prone hash. Includes resolved
  // links, heading IDs, footnote indexes, nesting and relative line mappings.
  // A reference-definition change therefore invalidates dependent blocks.
  const sig=t=>[
    t.type,t.tag,t.nesting,t.level,t.block,t.hidden,t.content,t.markup,t.info,
    t.attrs?.filter(a=>a[0]!=="data-source-line")||null,
    t.map?.map(n=>n+1-base)||null,t.meta,t.children?.map(sig)||null
  ];
  return {base,key:JSON.stringify(tokens.map(sig))};
}
function moveSourceLines(record,base) {
  const delta=base-record.base;
  if(!delta)return;
  for(const n of record.nodes){
    if(n.nodeType!==1)continue;
    const update=el=>{
      const line=Number(el.dataset.sourceLine);
      if(Number.isSafeInteger(line)&&line>0)el.dataset.sourceLine=String(line+delta);
    };
    if(n.hasAttribute("data-source-line"))update(n);
    n.querySelectorAll("[data-source-line]").forEach(update);
  }
  for(const item of record.env.errors)if(item.line!==null)item.line+=delta;
  for(const job of record.env.diagrams)if(job.line!==null)job.line+=delta;
  record.base=base;
}
function sanitizeDocument(html) {
  return DOMPurify.sanitize(html,{
    USE_PROFILES:{html:true,svg:true,svgFilters:true,mathMl:true},
    FORBID_TAGS:["script","iframe","object","embed","form","meta","link","style","foreignobject","image","video","audio","source","track"],
    FORBID_ATTR:["target","ping","src","srcset","action","formaction"],
    ALLOW_DATA_ATTR:true,RETURN_DOM_FRAGMENT:true
  });
}
// Use the same GFM tokenizer, inline rules and sanitizer as the full table,
// including the Markdown escape rules for pipes. A cell is never HTML input.
export function renderTableCell(value) {
  const env=environment();
  const html=md.render('| x |\n| --- |\n| '+value+' |\n',env);
  if(env.errors.length || env.images.length || env.media.length || env.diagrams.length)return null;
  const fragment=sanitizeDocument(html);
  const cells=fragment.querySelectorAll('tbody td');
  if(cells.length!==1)return null;
  return Array.from(cells[0].childNodes);
}

function stageBlocks(fresh) {
  if(!fresh.length)return;
  // Sanitize new blocks together in one inert fragment. Internal sentinels
  // come only from this function (raw Markdown HTML is escaped). No wrapper
  // elements survive into reading mode, preserving the previous layout.
  const html=fresh.map((r,i)=>'<span data-mds-block-sentinel="'+i+'"></span>'+r.html).join("");
  const fragment=sanitizeDocument(html);
  let active=-1;
  for(const node of [...fragment.childNodes]){
    if(node.nodeType===1&&node.hasAttribute("data-mds-block-sentinel")){
      active=Number(node.dataset.mdsBlockSentinel);
      node.remove();
    }else if(fresh[active])fresh[active].nodes.push(node);
  }
  // Defensive fallback if parser/sanitizer changed the marker structure.
  if(fresh.some(r=>!r.nodes.length&&r.html.trim())){
    for(const r of fresh)r.nodes=[...sanitizeDocument(r.html).childNodes];
  }
  for(const r of fresh){
    delete r.html;
    for(const j of r.env.images)j.node=queryNodes(r.nodes,'[data-image-index="'+j.id+'"]');
    for(const j of r.env.media)j.node=queryNodes(r.nodes,'[data-media-index="'+j.id+'"]');
    for(const j of r.env.diagrams)j.node=queryNodes(r.nodes,'[data-diagram="'+j.index+'"]');
    r.hasAssets=r.env.images.length>0||r.env.media.length>0;
  }
}
function releaseNodeResources(node){
  if(node.nodeType!==1)return;
  const selector="video, img.inline-image, a.mds-attachment";
  const items=[...(node.matches(selector)?[node]:[]),...node.querySelectorAll(selector)];
  for(const item of items){
    if(item.localName==="video"){
      try{item.dispatchEvent(new Event("mds-media-dispose"));item.pause();item.removeAttribute("src");item.load();}catch{/* detached resource */}
    }else if(item.localName==="img")item.removeAttribute("src");
    else item.removeAttribute("href");
  }
}
function releaseRecords(records,retain=new Set()){
  for(const r of records||[])if(!retain.has(r)&&!r.released){
    r.released=true;
    for(const n of r.nodes)releaseNodeResources(n);
    // All resource leases on this discarded block are now released, even
    // if an earlier async decode completes after the scope switched.
    const bytes=r.assetBytes||0;
    if(bytes&&r.ledger?.active){
      r.ledger.bytes-=bytes;globalAssetBytes-=bytes;
    }
    r.assetBytes=0;
  }
}

// Retain only completed static blocks between quick mode switches.
// Image data, videos and attachment permissions must not outlive the view.
export function suspendReading(container) {
  const state=renderedBlocks.get(container);
  if(!state)return false;
  const keep=new Set(state.records.filter(r=>r.ready&&!r.hasAssets&&!r.env.errors.length));
  latestRender.set(container,++renderSerial);
  releaseRecords(state.records,keep);
  const complete=keep.size===state.records.length;
  state.records=[...keep];
  const handler=attachmentHandlers.get(container);
  if(handler){handler.current=null;handler.save=null;}
  return complete;
}

// A caller can explicitly unmount a preview or read-only editor widget before
// switching tabs or removing decorations. No outstanding work can subsequently
// hydrate it, and large decoded media URLs do not remain on detached DOM.
export function disposeRenderedContent(container){
  if(!(container instanceof Element))return;
  latestRender.set(container,++renderSerial);
  pruneAssetWaiters();
  const state=renderedBlocks.get(container);
  releaseRecords(state?.records);
  if(!state)for(const n of container.childNodes)releaseNodeResources(n);
  renderedBlocks.delete(container);readonlyIds.delete(container);
  releaseLedger(container);
  const handler=attachmentHandlers.get(container);
  if(handler){handler.current=null;handler.save=null;}
  container.replaceChildren();
}

// Read-only aggregate diagnostics for deterministic QA, without retaining
// or exposing document text, paths, raw media or SVG.
export function rendererMetrics(container){
  const records=renderedBlocks.get(container)?.records||[];
  return {blocks:records.length,assetBytes:records.reduce((sum,r)=>sum+(r.assetBytes||0),0),
    graphEntries:graphCache.size,graphBytes:graphCacheBytes,
    globalAssetBytes,activeAssetJobs,waitingAssetJobs:assetWaiters.length};
}
function reconcileNodes(container,records) {
  const wanted=records.flatMap(r=>r.nodes),keep=new Set(wanted);
  for(const n of [...container.childNodes])if(!keep.has(n))n.remove();
  let cursor=container.firstChild;
  // Small edits leave prefix/suffix DOM untouched (selection, video playback,
  // image decoding, and graph toolbar state survive). Batch contiguous insertions.
  for(let i=0;i<wanted.length;){
    if(cursor===wanted[i]){cursor=cursor.nextSibling;i++;continue;}
    const fragment=document.createDocumentFragment();
    do{fragment.append(wanted[i++]);}while(i<wanted.length&&wanted[i]!==cursor);
    container.insertBefore(fragment,cursor);
  }
}
async function withConcurrency(jobs,limit,current){
  let i=0;
  const worker=async()=>{while(i<jobs.length&&current()){const job=jobs[i++];await job();}};
  await Promise.all(Array.from({length:Math.min(limit,jobs.length)},worker));
}

// Mermaid promises can settle in consecutive microtasks, starving paint
// and input. Yield before a batch, then between diagrams once the time
// budget is spent. Keep document order and let export await the full batch.
async function renderGraphs(jobs,current){
  let deadline=0;
  for(const job of jobs){
    if(!current())return;
    if(jobs.length>1 && performance.now()>=deadline){
      await new Promise(resolve=>setTimeout(resolve,0));
      if(!current())return;
      deadline=performance.now()+12;
    }
    await job();
  }
}

// Hidden source/live modes need the real document outline, not an invisible
// second resource tree. Pure parse-only analysis shares the exact heading
// and reference rules with full preview; no DOM, assets or Mermaid work.
export function parseMarkdownOutline(text){
  const env=environment();
  md.parse(String(text??""),env);
  return env.outline;
}

// Full Markdown parsing preserves document-wide references; token-identical
// top-level blocks retain their sanitized DOM. Only changed blocks render and
// sanitize, and only changed resource blocks decode/resolve.
export async function renderMarkdown(text,container,options={}) {
  if(!(container instanceof Element)) throw new TypeError("Markdown container must be an Element");
  const ticket=++renderSerial;
  latestRender.set(container,ticket);
  pruneAssetWaiters();
  const current=()=>latestRender.get(container)===ticket && options.isCurrent?.()!==false;
  const env=environment();
  if(options.readonlyId){env.headingPrefix=options.readonlyId+"-";env.docId=options.readonlyId;}
  const stats={parsedBlocks:0,reusedBlocks:0,renderedBlocks:0,assetsRequested:0,diagramsHydrated:0};
  try {
    const tokens=md.parse(String(text??""),env);
    const groups=groupTokens(tokens);
    stats.parsedBlocks=groups.length;
    const previous=renderedBlocks.get(container);
    // An explicit scope (document/session + base path) must match for every
    // reused asset block. Without it, only resource-independent blocks reuse.
    const scoped=previous&&Object.is(previous.scope,options.assetScope);
    const pool=new Map();
    if(scoped) for(const r of previous.records) {
      if(!r.ready || (r.hasAssets&&options.assetScope==null) || !r.nodes.every(n=>n.parentNode===container))continue;
      if(!pool.has(r.key))pool.set(r.key,{list:[],next:0});
      pool.get(r.key).list.push(r);
    }
    const records=[],fresh=[];
    const codeCache=groups.length>1?new Map():null;
    const ledger=assetLedger(container);
    for(const group of groups){
      const {key,base}=blockDescription(group);
      const candidates=pool.get(key),old=candidates?.list[candidates.next++];
      if(old){
        records.push({record:old,base});
        stats.reusedBlocks++;
      } else {
        const blockEnv=environment();
        if(env.docId)blockEnv.docId=env.docId;
        const r={key,base,env:blockEnv,nodes:[],ready:false,hasAssets:false,assetBytes:0,ledger,released:false};
        blockEnv.codeCache=codeCache;
        r.html=md.renderer.render(group,md.options,blockEnv);
        blockEnv.codeCache=null;
        records.push({record:r,base});fresh.push(r);stats.renderedBlocks++;
      }
    }
    stageBlocks(fresh);
    if(!current())return {outline:env.outline,errors:env.errors,stale:true,stats};
    // Only a current revision can change source-line attributes, graph
    // numbering, or the visible DOM.
    let diagramNumber=0;
    for(const {record:r,base} of records){
      moveSourceLines(r,base);
      for(const j of r.env.diagrams){
        if(!j.node)continue;
        j.node.dataset.diagram=String(++diagramNumber);
        const title=j.node.querySelector(".diagram-error > strong");
        if(title)title.textContent="Mermaid 图 "+diagramNumber+" 无法渲染";
      }
    }
    const blocks=records.map(x=>x.record);
    // Release dropped records even if a tab switch already detached their
    // DOM before calling us; don't disturb any retained media or graph.
    releaseRecords(previous?.records,new Set(blocks));
    renderedBlocks.set(container,{scope:options.assetScope,records:blocks});
    container.classList.add("reading-content");
    reconcileNodes(container,blocks);
    installAttachmentHandler(container,current,options);
    let usedAssetBytes=blocks.reduce((sum,r)=>sum+(r.assetBytes||0),0);
    const reserve=(r,data)=>{
      if(!current()||r.released||!r.ledger.active)throw new PreviewBudgetError("预览已切换");
      const sep=data.indexOf(",");
      const bytes=Math.max(0,Math.floor((data.length-sep-1)*3/4)-(data.endsWith("==")?2:data.endsWith("=")?1:0));
      if(usedAssetBytes+bytes>MAX_PREVIEW_ASSET_BYTES)throw new PreviewBudgetError("文档预览资源累计超出 64 MiB");
      if(globalAssetBytes+bytes>MAX_GLOBAL_ASSET_BYTES)throw new PreviewBudgetError("阅读与即时编辑资源累计超出 96 MiB");
      usedAssetBytes+=bytes;r.assetBytes=(r.assetBytes||0)+bytes;
      r.ledger.bytes+=bytes;globalAssetBytes+=bytes;
      let reserved=true;
      return ()=>{
        if(reserved&&!r.released&&r.ledger.active){
          reserved=false;usedAssetBytes-=bytes;r.assetBytes-=bytes;
          r.ledger.bytes-=bytes;globalAssetBytes-=bytes;
        }
      };
    };
    // Share only in-flight duplicate requests; large resolved payloads are
    // not retained in a second cache alongside the live DOM.
    const requestCache=new Map();
    const resolve=async(path,kind)=>{
      if(!current())return null;
      if(usedAssetBytes>=MAX_PREVIEW_ASSET_BYTES)throw new PreviewBudgetError("文档预览资源累计超出 64 MiB");
      if(globalAssetBytes>=MAX_GLOBAL_ASSET_BYTES)throw new PreviewBudgetError("阅读与即时编辑资源累计超出 96 MiB");
      const key=kind+"\n"+path;
      if(!requestCache.has(key)){
        stats.assetsRequested++;
        const request=Promise.resolve().then(()=>current()?
          (kind==="image"?options.resolveAsset?.(path):options.resolveMedia?.(path,kind)):null);
        requestCache.set(key,request);
        const clear=()=>{if(requestCache.get(key)===request)requestCache.delete(key);};
        request.then(clear,clear);
      }
      return requestCache.get(key);
    };
    const assetJobs=[],graphJobs=[];
    for(const r of fresh){
      // A graph-only or text-only record is immediately reusable once its
      // jobs complete; no stale callback can mutate a subsequent revision.
      const promises=[];
      for(const j of r.env.images)promises.push({type:"asset",run:()=>hydrateImage(j,j.node,container,current,resolve,data=>reserve(r,data),r.env)});
      for(const j of r.env.media)promises.push({type:"asset",run:()=>hydrateMedia(j,j.node,container,current,resolve,data=>reserve(r,data),options,r.env)});
      for(const j of r.env.diagrams)promises.push({type:"graph",run:()=>hydrateGraph(j,j.node,container,current,r.env)});
      let remaining=promises.length;r.ready=remaining===0;
      for(const job of promises){
        const run=async()=>{
          try{await job.run();}
          finally{if(--remaining===0&&current())r.ready=true;}
        };
        if(job.type==="asset")assetJobs.push(()=>withSharedAssetSlot(run,current));
        else {graphJobs.push(run);stats.diagramsHydrated++;}
      }
    }
    await Promise.all([
      withConcurrency(assetJobs,3,current),
      renderGraphs(graphJobs,current)
    ]);
    return {outline:env.outline,errors:[...env.errors,...blocks.flatMap(r=>r.env.errors)],stale:!current(),stats};
  } catch (err) {
    diagnostic(env,"markdown",null,err?.message||"文档渲染失败");
    if(current()){
      releaseRecords(renderedBlocks.get(container)?.records);
      renderedBlocks.delete(container);
      releaseLedger(container);
      const p=document.createElement("p");p.className="markdown-error";p.textContent="文档渲染失败："+env.errors.at(-1).message;
      container.replaceChildren(p);
    }
    return {outline:env.outline,errors:env.errors,stale:!current(),stats};
  }
}

// CodeMirror inactive isolated blocks can mount the same read-only renderer
// lazily. No mutation of editor state and no document-global parsing context;
// reference-dependent/ambiguous blocks should stay literal in the editor.
export function renderReadonlyBlock(text,container,options={}){
  container.classList.add("mds-readonly-block");
  if(typeof options.kind==="string")container.dataset.readonlyKind=options.kind;
  // Fragment heading/footnote IDs cannot collide with full-preview IDs or
  // two widgets for repeated identical headings.
  if(!readonlyIds.has(container))readonlyIds.set(container,"mdr-"+(++readonlySerial));
  return renderMarkdown(text,container,{...options,readonlyId:readonlyIds.get(container)});
}
