// Focus-preserving, on-demand chrome. Details supplies native keyboard and
// disclosure semantics; the panel remains an ordinary group of buttons.
const VIEW_LABELS = Object.freeze({live:'即时编辑',editor:'源码',split:'双栏',reading:'阅读'});
const validView = value => Object.hasOwn(VIEW_LABELS,value);
const MODE_KEY = 'markdown-studio.view-mode.v1';

export function installShellControls({native, onPreferenceError, preserveEditorFocus}) {
  const menus = [...document.querySelectorAll('details[data-shell-menu]')];
  const recent = document.getElementById('recent-menu');
  const editorPane = document.getElementById('editor-pane');
  const summary = menu => menu?.querySelector(':scope > summary');
  const byName = name => menus.find(menu => menu.dataset.shellMenu===name);
  function close(menu,{restoreFocus=false}={}) {
    if(!menu?.open)return;
    const heldFocus = menu.contains(document.activeElement);
    menu.open = false;
    if(menu===byName('file'))recent.open=false;
    if(restoreFocus && heldFocus) summary(menu)?.focus();
  }
  function closeOthers(owner){menus.forEach(menu=>{if(menu!==owner)close(menu)})}
  function ownerOf(node){return node instanceof Element?node.closest('details[data-shell-menu]'):null}
  // Clicking a disclosure with an active editor (including a staged table
  // cell) is not a blur/commit. The actual command follows its normal guard.
  document.addEventListener('pointerdown',event=>{
    const owner=ownerOf(event.target);
    closeOthers(owner);
    if(event.button===0 && owner && event.target.closest('summary') &&
      editorPane.contains(document.activeElement) && preserveEditorFocus?.()) event.preventDefault();
  },true);
  document.addEventListener('click',event=>{
    const owner=ownerOf(event.target);
    if(!owner)return;
    closeOthers(owner);
    // Clicking a normal command, even a guarded/rejected one, dismisses the
    // disclosure; app.js still handles the exact original event.
    if(event.target.closest('.shell-panel button')?.disabled===false)
      queueMicrotask(()=>close(owner,{restoreFocus:true}));
  },true);
  document.addEventListener('focusin',event=>closeOthers(ownerOf(event.target)));
  document.addEventListener('keydown',event=>{
    if(event.key!=='Escape'||event.isComposing)return;
    const opened=menus.find(menu=>menu.open);
    if(!opened)return;
    event.preventDefault();event.stopPropagation();
    close(opened,{restoreFocus:true});
  },true);
  function open(name,{showRecent=false,focus=true}={}) {
    const menu=byName(name);if(!menu)return;
    closeOthers(menu);menu.open=true;
    if(name==='file')recent.open=showRecent;
    if(focus)summary(showRecent?recent:menu)?.focus();
  }
  function savedViewMode() {
    if(native?.getViewMode)return 'live';
    try {const value=localStorage.getItem(MODE_KEY);return validView(value)?value:'live'}
    catch{return 'live'}
  }
  async function readViewMode(){
    if(!native?.getViewMode)return savedViewMode();
    try {const value=await native.getViewMode();return validView(value)?value:'live'}
    catch{return 'live'}
  }
  function updateViewMode(value,{persist=false}={}) {
    if(!validView(value))return;
    document.getElementById('view-menu-label').textContent=VIEW_LABELS[value];
    if(!persist)return;
    // Native partition is intentionally ephemeral for security; store only
    // this enum separately in userData, not documents or arbitrary paths.
    if(native?.setViewMode){
      Promise.resolve(native.setViewMode(value)).catch(()=>onPreferenceError?.());
    }else{
      try{localStorage.setItem(MODE_KEY,value)}catch{onPreferenceError?.()}
    }
  }
  return Object.freeze({open,savedViewMode,readViewMode,updateViewMode});
}
