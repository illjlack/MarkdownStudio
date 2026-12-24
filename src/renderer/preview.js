import MarkdownIt from "markdown-it";
import DOMPurify from "dompurify";
import katex from "katex";
import hljs from "highlight.js/lib/common";
import footnote from "markdown-it-footnote";
import mermaid from "mermaid";
import "katex/dist/katex.min.css";
import "./reading.css";

const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => (
  { "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;" }[c]
));
const MAX_MATH = 10000;
const MAX_DIAGRAM = 60000;
const MAX_SVG = 2_500_000;
const MAX_IMAGE_DATA = 28_000_000;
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
  const headingIdSet = state.env.headingIds;
  for (let i=0; i<state.tokens.length; i++) {
    const t = state.tokens[i];
    if (t.map && t.nesting === 1) t.attrSet("data-source-line",String(t.map[0]+1));
    if (t.type === "heading_open") {
      const label = inlineLabel(state.tokens[i+1]?.children) || "未命名标题";
      const base = slug(label);
      const n = (headings.get(base) || 0)+1;
      headings.set(base,n);
      let id = "md-"+base+(n>1 ? "-"+n : "");
      let k = n;
      while (headingIdSet.has(id)) id = "md-"+base+"-"+(++k);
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
      if (href.startsWith("#")) {
        let target;
        try { target = decodeURIComponent(href.slice(1)); } catch { target = href.slice(1); }
        const candidate = headingIdSet.has(target) ? target : "md-"+slug(target);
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
md.renderer.rules.image = (tokens,i,opts,env) => {
  const t = tokens[i], label = inlineLabel(t.children) || t.content || "";
  const id = env.images.length+1;
  env.images.push({id,src:t.attrGet("src")||"",alt:label,title:t.attrGet("title")||""});
  return '<span class="md-image-placeholder" data-image-index="'+id+'" role="img" aria-label="'+
    escapeHtml(label || "本地图像")+'">'+escapeHtml(label || "本地图像")+'</span>';
};
function renderCode(t,language) {
  let code = escapeHtml(t.content);
  if (language && hljs.getLanguage(language) && t.content.length <= 100000) {
    try { code = hljs.highlight(t.content,{language,ignoreIllegals:true}).value; } catch { /* plain text fallback */ }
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
  return renderCode(t,mode);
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

function safeLocalPath(src) {
  let p;
  try { p=decodeURIComponent(String(src||"")); } catch { return null; }
  if (!p || p.length>4096 || /^[\\/]|^[a-z][a-z0-9+.-]*:/i.test(p) || /[\x00-\x1f\x7f:]/.test(p)) return null;
  const parts = p.split(/[\\/]/);
  if(parts.some(x=>x==="..")) return null;
  return parts.filter(x=>x && x!==".").join("/")||null;
}
function validateImageData(data) {
  if(typeof data!=="string" || data.length>MAX_IMAGE_DATA) throw new Error("图像无效或超出大小限制");
  const m = /^data:image\/(png|jpeg|gif|webp|bmp|avif|svg\+xml);base64,([A-Za-z0-9+/]+={0,2})$/i.exec(data);
  if(!m) throw new Error("不支持的图像类型");
  if(m[1].toLowerCase()!=="svg+xml") return data;
  const decoded=new TextDecoder().decode(Uint8Array.from(atob(m[2]),c=>c.charCodeAt(0)));
  const {xml}=sanitizeSvg(decoded,false);
  const bytes=new TextEncoder().encode(xml);
  let binary="";
  for(let i=0;i<bytes.length;i+=16384) binary+=String.fromCharCode(...bytes.subarray(i,i+16384));
  return "data:image/svg+xml;base64,"+btoa(binary);
}
async function hydrateImage(job, container, current, options, env) {
  const node=container.querySelector('[data-image-index="'+job.id+'"]');
  if(!node || !current())return;
  try {
    const path=safeLocalPath(job.src);
    if(!path) throw new Error("仅加载文档目录内的本地图片");
    const result = await options.resolveAsset?.(path);
    if (!current() || !container.contains(node)) return;
    if (!result) throw new Error("本地图像不可用");
    const img=document.createElement("img");
    img.alt=job.alt;
    if(job.title)img.title=job.title;
    img.className="inline-image";
    img.decoding="async";
    img.src=validateImageData(result);
    node.replaceWith(img);
    try { await img.decode?.(); } catch (err) {
      if(current() && container.contains(img)) {
        diagnostic(env,"image",null,"图片解码失败");
        const fallback=document.createElement("span");
        fallback.className="missing-image";
        fallback.textContent=job.alt || "图像无法解码";
        img.replaceWith(fallback);
      }
    }
  } catch (err) {
    if(!current()||!container.contains(node))return;
    diagnostic(env,"image",null,err?.message || "无法加载图像");
    node.className="missing-image";
    node.removeAttribute("data-image-index");
    node.textContent=(job.alt || "图片") + "（" + String(err?.message || "不可用").slice(0,100) + "）";
  }
}
async function hydrateGraph(job,container,current,env) {
  const figure=container.querySelector('[data-diagram="'+job.index+'"]');
  if(!figure || !current()) return;
  try {
    const record=await getDiagram(job.source,current);
    if(!record||!current()||!container.contains(figure))return;
    const svg=uniqueSvg(record);
    figure.setAttribute("data-natural-width",String(record.width));
    figure.setAttribute("data-natural-height",String(record.height));
    figure.replaceChildren(svg);
  } catch (err) {
    if(!current()||!container.contains(figure))return;
    const message=String(err?.message||"流程图解析失败").slice(0,450);
    diagnostic(env,"mermaid",job.line,message);
    const card=document.createElement("div");
    card.className="diagram-error";
    const title=document.createElement("strong");
    title.textContent="Mermaid 图 "+job.index+" 无法渲染";
    const details=document.createElement("p");
    details.textContent=message;
    const code=document.createElement("pre");
    const content=document.createElement("code");
    content.textContent=job.source;
    code.append(content);card.append(title,details,code);
    figure.replaceChildren(card);
  }
}

// Publish current sanitized text, then progressively hydrate local resources.
// Each asynchronous mutation independently checks document revision.
export async function renderMarkdown(text,container,options={}) {
  if(!(container instanceof Element)) throw new TypeError("Markdown container must be an Element");
  const ticket=++renderSerial;
  latestRender.set(container,ticket);
  const current=()=>latestRender.get(container)===ticket && options.isCurrent?.()!==false;
  const env={outline:[],headingIds:new Set(),errors:[],images:[],diagrams:[]};
  try {
    const tokens=md.parse(String(text??""),env);
    const html=md.renderer.render(tokens,md.options,env);
    const fragment=DOMPurify.sanitize(html,{
      USE_PROFILES:{html:true,svg:true,svgFilters:true,mathMl:true},
      FORBID_TAGS:["script","iframe","object","embed","form","meta","link","style","foreignobject","image"],
      FORBID_ATTR:["target","ping","src","srcset","action","formaction"],
      ALLOW_DATA_ATTR:true,RETURN_DOM_FRAGMENT:true
    });
    if(!current())return {outline:env.outline,errors:env.errors,stale:true};
    container.classList.add("reading-content");
    container.replaceChildren(fragment);
    await Promise.all([
      ...env.images.map(job=>hydrateImage(job,container,current,options,env)),
      ...env.diagrams.map(job=>hydrateGraph(job,container,current,env))
    ]);
    return {outline:env.outline,errors:env.errors,stale:!current()};
  } catch (err) {
    diagnostic(env,"markdown",null,err?.message||"文档渲染失败");
    if(current()){
      const p=document.createElement("p");p.className="markdown-error";p.textContent="文档渲染失败："+env.errors.at(-1).message;
      container.replaceChildren(p);
    }
    return {outline:env.outline,errors:env.errors,stale:!current()};
  }
}
