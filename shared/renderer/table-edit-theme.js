// These rules are part of the widget geometry. The hosts supply the palette
// and cell padding, never extra borders inside the active cell.
export const tableEditTheme = {
  '.cm-live-rich-block[data-table-editing=direct] :is(td,th)': {cursor:'text'},
  '.cm-live-rich-block[data-table-editing=direct] :is(td,th):focus': {
    outline:'1px solid var(--mds-focus, #526f8d)',outlineOffset:'-1px',
  },
  '.cm-live-cell-size': {display:'block',minHeight:'1.62em',visibility:'hidden'},
  '.cm-live-cell-active': {
    position:'relative', background:'var(--mds-input, #f6f9fc)',
    outline:'1px solid var(--mds-focus, #526f8d)', outlineOffset:'-1px',
  },
  '.cm-live-cell-input': {
    position:'absolute', boxSizing:'border-box', left:0, top:0, width:'100%', minWidth:0,
    font:'inherit', textAlign:'inherit', color:'var(--mds-input-fg, inherit)',
    padding:'var(--mds-cell-padding, 8px 11px)', border:0, borderRadius:0, background:'transparent', outline:'none',
  },
  'textarea.cm-live-cell-input': {
    fieldSizing:'content', height:'auto', maxHeight:'100%', top:'50%', transform:'translateY(-50%)',
    resize:'none', whiteSpace:'pre-wrap', overflowWrap:'anywhere', scrollbarWidth:'thin',
  },
  '.cm-live-cell-active:has(.cm-live-cell-error:not([hidden])) textarea.cm-live-cell-input': {
    fieldSizing:'fixed', top:0, transform:'none',
  },
  '.cm-live-cell-error': {
    display:'block', paddingTop:'6px', color:'var(--mds-error, #a33d3d)', fontSize:'12px', whiteSpace:'normal',
  },
  '.cm-live-cell-error[hidden]': {display:'none'},
};
