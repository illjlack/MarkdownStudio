// Use the browser's own Shift+wheel and trackpad scrolling. Only measure
// the table under the pointer, never every table when a document renders.
export function installTableOverflow(main) {
  main.addEventListener('mouseenter', ({target}) => {
    if (!target.classList.contains('table-scroll')) return;
    // Keep the reading hint outside the content cloned for HTML export.
    const host = target.closest('#mds-reading') || target;
    const resize = new ResizeObserver(() => {
      if (!target.isConnected) return clear();
      if (target.scrollWidth <= target.clientWidth) return host.removeAttribute('title');
      const edit = target.closest('.cm-live-rich-block')?.title;
      host.title = 'Shift + 滚轮可左右查看表格' + (edit ? '\n' + edit : '');
    });
    function clear() {
      resize.disconnect();
      host.removeAttribute('title');
    }
    resize.observe(target);
    target.addEventListener('mouseleave', clear, {once:true});
  }, true);
}
