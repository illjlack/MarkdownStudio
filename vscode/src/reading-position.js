// Both renderers point to 1-based Markdown source lines. Use the middle
// of the viewport, not the caret, which can be pages away after scrolling.
export function readingPosition(scroller, article) {
  let blocks=[], text, measured;
  function clear() {
    blocks=[];
    text=measured=undefined;
  }
  function index(markdown) {
    // Lists, quotes and tables can fill many screens inside a single root.
    // Footnotes may be moved to the end, out of Markdown source order.
    clear();
    text=markdown;
    let last=0;
    for(const node of article.querySelectorAll('[data-source-line]')){
      const n=source(node);
      if(n>=last && n>0){blocks.push(node);last=n;}
    }
  }
  function nearest(value, key) {
    let left=0, right=blocks.length;
    while(left<right){
      const mid=(left+right)>>>1;
      if(key(blocks[mid])<value)left=mid+1;
      else right=mid;
    }
    if(left===0)return 0;
    if(left===blocks.length || value-key(blocks[left-1])<key(blocks[left])-value)return left-1;
    return left;
  }
  const top=node=>node.getBoundingClientRect().top;
  const source=node=>Number(node.dataset.sourceLine);
  const center=()=>top(scroller)+scroller.clientHeight/2;
  function firstCodeLine(block, line) {
    // Indented code starts on its source line. Fences have one extra
    // opening line, even when no language label is rendered.
    if(text==null || block.firstElementChild?.dataset.language!=='text')return line+1;
    let start=0;
    for(let i=1;i<line;i++){
      start=text.indexOf('\n',start)+1;
      if(!start)return line;
    }
    const end=text.indexOf('\n',start);
    const opener=text.slice(start,end<0?undefined:end);
    return /^[ \t>]*(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)?(?:`{3,}|~{3,})/.test(opener)?line+1:line;
  }
  function linesOf(block) {
    if(!block.matches('p,pre.md-code-block'))return;
    if(measured?.block===block)return measured;
    const code=block.localName==='pre';
    const first=code?firstCodeLine(block,source(block)):source(block);
    // Markdown soft breaks remain LF in the text nodes. Highlighting can
    // split a code line over many spans. Index only the requested block,
    // without inserting markers into the article or exported HTML.
    const starts=[], walker=block.ownerDocument.createTreeWalker(block,NodeFilter.SHOW_TEXT);
    let node, atStart=true;
    while(node=walker.nextNode()){
      const value=node.data;
      for(let offset=0;offset<value.length;){
        if(atStart)starts.push({node,offset});
        const end=value.indexOf('\n',offset);
        atStart=end>=0;
        if(!atStart)break;
        offset=end+1;
      }
    }
    // Cache positions, never pixel coordinates. Re-measure on each switch
    // so wrapping after resizing or a font change is reflected immediately.
    const range=block.ownerDocument.createRange();
    function rowTop(i) {
      const {node,offset}=starts[i];
      if(!block.contains(node)||offset>=node.length)return top(block);
      range.setStart(node,offset);
      range.collapse(true);
      const rect=range.getBoundingClientRect();
      return rect.height?rect.top:top(block);
    }
    return measured={block,first,count:starts.length,rowTop};
  }
  function line() {
    if(!blocks.length||scroller.scrollTop<2)return 1;
    const y=center();
    let i=nearest(y,top);
    if(i && top(blocks[i])>y && blocks[i-1].getBoundingClientRect().bottom>y)i--;
    const block=blocks[i];
    const rows=linesOf(block);
    if(rows?.count){
      // Several short soft-broken lines can share a visual row. Prefer
      // the requested source line while that row is still centered.
      if(rows.target!=null && Math.abs(rows.rowTop(rows.target)-y)<2)return rows.first+rows.target;
      let lo=0, hi=rows.count;
      while(lo+1<hi){
        const mid=(lo+hi)>>>1;
        if(rows.rowTop(mid)<=y)lo=mid;
        else hi=mid;
      }
      return rows.first+lo;
    }
    return source(block);
  }
  function show(n) {
    if(n<=1||!blocks.length){scroller.scrollTop=0;return;}
    let i=nearest(n,source);
    if(i && source(blocks[i])>n){
      const prior=linesOf(blocks[i-1]);
      if(prior && n<prior.first+prior.count)i--;
    }
    const block=blocks[i];
    const rows=linesOf(block);
    // Keep the viewport center just inside the target row. Rounding a
    // fractional scroll position to its upper edge may select the previous
    // line on every return trip.
    let y;
    if(rows?.count && n>=rows.first){
      rows.target=Math.min(n-rows.first,rows.count-1);
      y=rows.rowTop(rows.target)+1;
    }else y=top(block);
    scroller.scrollTop+=y-center();
  }
  return {index,line,show,clear};
}
