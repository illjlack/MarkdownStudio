import mermaid from "mermaid";
import layouts from "@mermaid-js/layout-elk";

export const MAX_DIAGRAM = 60000;

// Reserve space before ELK routes the edges. Resizing the final SVG would
// leave the ports and the edges attached to the old node boundaries.
function sizeNode(group, node) {
  if (!["squareRect", "rect", "roundedRect"].includes(node.shape)) return;
  const rect = group.node().querySelector("rect.basic.label-container");
  if (!rect) return;
  const box = rect.getBBox();
  node.width = box.width + 8;
  node.height = Math.max(60, box.height);
  rect.setAttribute("x", -node.width / 2);
  rect.setAttribute("y", -node.height / 2);
  rect.setAttribute("width", node.width);
  rect.setAttribute("height", node.height);
}

function padLabel(label, edge) {
  if (!edge.label) return;
  const text = label.node?.() ?? label;
  const rect = text.closest?.("g.label")?.querySelector("rect.background");
  if (!rect) return;
  const {x, y, width, height} = rect.getBBox();
  const paddingY = height > 24 ? 2 : 3.5;
  rect.setAttribute("x", x - 10);
  rect.setAttribute("y", y - paddingY);
  rect.setAttribute("width", width + 20);
  rect.setAttribute("height", height + 2 * paddingY);
  edge.width += 20;
  edge.height += 2 * paddingY;
}

// Leave a small gap at the arrow tip without crossing the nearest bend.
function insetTip(tip, next) {
  const dx = next.x - tip.x, dy = next.y - tip.y;
  const length = Math.hypot(dx, dy);
  if (length <= 8) return;
  const ratio = Math.min(8, length / 2 - 4) / length;
  tip.x += ratio * dx;
  tip.y += ratio * dy;
}

function openArrows(svg) {
  for (const marker of svg.querySelectorAll('marker[id$="-pointEnd"], marker[id$="-pointStart"]')) {
    const path = marker.querySelector("path");
    if (!path) continue;
    const sign = marker.id.endsWith("pointEnd") ? 1 : -1;
    const tip = sign * 4, y = 4.5 / Math.SQRT2, x = sign * (4 - y);
    marker.setAttribute("markerUnits", "userSpaceOnUse");
    marker.setAttribute("viewBox", "-5 -5 10 10");
    marker.setAttribute("markerWidth", "10");
    marker.setAttribute("markerHeight", "10");
    marker.setAttribute("refX", "0");
    marker.setAttribute("refY", "0");
    path.setAttribute("d", "M0,0H" + tip + " M" + x + "," + -y + "L" + tip + ",0 " + x + "," + y);
    path.classList.add("mds-open-arrow");
    path.style.cssText = "fill:none;stroke-width:1;stroke-dasharray:none;stroke-linecap:round;stroke-linejoin:round";
  }
}

function withFrameworkSpacing(helpers) {
  return {
    ...helpers,
    async insertNode(parent, node, ...args) {
      const group = await helpers.insertNode(parent, node, ...args);
      sizeNode(group, node);
      return group;
    },
    async insertEdgeLabel(parent, edge, ...args) {
      const label = await helpers.insertEdgeLabel(parent, edge, ...args);
      padLabel(label, edge);
      return label;
    },
    insertEdge(parent, edge, ...args) {
      if (edge.points?.length >= 2) {
        const points = edge.points.map(point => ({...point}));
        if (edge.arrowTypeStart === "arrow_point") insetTip(points[0], points[1]);
        if (edge.arrowTypeEnd === "arrow_point") insetTip(points.at(-1), points.at(-2));
        edge = {...edge, points};
      }
      return helpers.insertEdge(parent, edge, ...args);
    }
  };
}

const elk = layouts.find(layout => layout.name === "elk");
mermaid.registerLayoutLoaders([{
  ...elk,
  async loader() {
    const renderer = await elk.loader();
    return {
      async render(data, svg, helpers, options) {
        await renderer.render(data, svg, withFrameworkSpacing(helpers), options);
        openArrows(svg.node());
      }
    };
  }
}]);

// Mermaid's layout setting is global. Only switch it inside the serialized
// render queue, and keep other diagrams on their original renderer.
let currentLayout;
export function renderDiagram(id, source, host) {
  const grouped = /^(?:\s*%%[^\n]*\n)*\s*(?:flowchart|graph)\b/i.test(source)
    && /(?:^|;)[ \t]*subgraph\s/im.test(source);
  const layout = grouped ? "elk" : "dagre";
  if (layout !== currentLayout) {
    configure(layout);
    currentLayout = layout;
  }
  return mermaid.render(id, source, host);
}

function configure(layout) {
  const grouped = layout === "elk";
  mermaid.initialize({
    startOnLoad:false, securityLevel:"strict", theme:"base", htmlLabels:false,
    suppressErrorRendering:true, layout, maxTextSize:MAX_DIAGRAM, maxEdges:500,
    fontFamily:"Arial, Microsoft YaHei, PingFang SC, sans-serif",
    themeVariables:{
      fontFamily:"Arial, Microsoft YaHei, PingFang SC, sans-serif",fontSize:"14px",
      primaryColor:"#f3f3f3",primaryBorderColor:"#d0d0d0",primaryTextColor:"#414141",
      lineColor:"#777777",clusterBkg:"#fafafa",clusterBorder:"#d0d0d0",
      edgeLabelBackground:"#fcfcfc",tertiaryColor:"#fafafa"
    },
    flowchart:{htmlLabels:false,nodeSpacing:22,rankSpacing:43,curve:"stepBefore",
      padding:16,diagramPadding:grouped ? 8 : 6,wrappingWidth:grouped ? 200 : 190,useMaxWidth:false},
    themeCSS:[
      ".node .basic.label-container {rx:16px;ry:16px;stroke-width:1px}",
      ".node text {font-size:14px;font-weight:600;fill:#414141}",
      '.node tspan[font-weight="normal"] {font-weight:600}',
      ".edgeLabels text {font-size:13px;font-weight:600;fill:#414141}",
      '.edgeLabels tspan[font-weight="normal"] {font-weight:600}',
      ".edgeLabel .label rect.background {opacity:1;rx:13px;ry:13px;fill:#fcfcfc;stroke:#dbdbdb;stroke-width:1px}",
      `.cluster-label text {font-size:14px;fill:${grouped ? "#050505" : "#252525"}}`,
      grouped ? ".edgeLabels text {letter-spacing:-0.08px}" : "",
      ".edgePaths .flowchart-link {stroke-linecap:round;stroke-linejoin:round}",
      ".marker {fill:#777777;stroke:#777777}"
    ].join("\n")
  });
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
  // A straight line needs no rounding. Preserve its full coordinate precision.
  if (route.includes("Q")) path.setAttribute("d",route+"L"+f(pts.at(-1)));
}
