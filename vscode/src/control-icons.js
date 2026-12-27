// Small monochrome controls. Masked paths inherit the active VS Code color
// without adding SVG nodes to the document, diagram snapshots or clipboard.
const paths={
  live:'M10.5 2.5a2.12 2.12 0 0 1 3 3L6 13l-4 1 1-4z M9 4l3 3',
  source:'M5 4 1.5 8 5 12 M11 4l3.5 4-3.5 4 M9.5 2l-3 12',
  reading:'M8 4Q5.5 2 1.5 3v10Q5 12 8 14q3-2 6.5-1V3Q10.5 2 8 4v10',
  disk:'M2 2h9l3 3v9H2z M5 2v4h5V2 M5 14V9h6v5',
  refresh:'M14 2v4h-4 M2 14v-4h4 M14 6a6.2 6.2 0 0 0-11.5-1 M2 10a6.2 6.2 0 0 0 11.5 1',
  save:'M8 1.5v9m-3.5-3.4L8 10.6l3.5-3.5 M2 10.5V14h12v-3.5',
  fit:'M1.5 3v10 M14.5 3v10 M3.5 8h9 M6 5.5 3.5 8 6 10.5 M10 5.5 12.5 8 10 10.5',
  zoom:'M11.5 6.5a5 5 0 1 1-10 0 5 5 0 0 1 10 0z M10 10l4.5 4.5 M4.5 6.5h4 M6.5 4.5v4',
  copy:'M6 5.5h8V14H6z M10 3V1.5H2v9h1.5',
  close:'M3 3l10 10 M13 3 3 13',
};
const masks=new Map();
function decorate(button,key,label){
  const title=button.textContent;
  button.setAttribute('aria-label',title);
  if(!button.title)button.title=title;
  if(label!==undefined)button.textContent=label;
  if(!paths[key])return;
  if(!masks.has(key)){
    const svg='<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path d="'+paths[key]+'" fill="none" stroke="black" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.4"/></svg>';
    masks.set(key,'url("data:image/svg+xml,'+encodeURIComponent(svg)+'")');
  }
  button.style.setProperty('--mds-icon',masks.get(key));
  button.classList.add('mds-icon');
}

export function decorateFooter(footer){
  for(const mode of ['live','source','reading'])decorate(footer.querySelector('#mds-mode-'+mode),mode);
  for(const [id,key] of [['save','disk'],['export-html','save'],['refresh','refresh']]){
    decorate(footer.querySelector('#mds-'+id),key);
  }
}
export function decorateDiagramAction(button,action){
  if(action==='original')decorate(button,null,'1:1');
  else if(action==='svg'||action==='png')decorate(button,'copy',action.toUpperCase());
  else decorate(button,action,'');
}