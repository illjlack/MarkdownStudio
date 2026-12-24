'use strict';
// Use the real disclosure and actual Playwright clicks, never force a hidden
// button or invoke the renderer's private handler. Stable hooks survive chrome
// changes, while tests continue to exercise the visible user entry point.
async function revealControl(page,id,{selector=false}={}){
  const item=selector?page.locator(id):page.getByTestId(id);
  await item.waitFor({state:'attached'});
  if(!await item.isVisible()){
    const menu=await item.evaluate(el=>el.closest('details[data-shell-menu]')?.dataset.shellMenu||null);
    if(menu){
      const disclosure=page.getByTestId(menu+'-menu-toggle');
      if(!await disclosure.evaluate(el=>el.parentElement.open))await disclosure.click();
    }
  }
  await item.waitFor({state:'visible'});
  return item;
}
async function clickControl(page,id,options={}){
  const item=await revealControl(page,id,options);
  if(options.allowDisabled&&!await item.isEnabled())return false;
  await item.click();
  return true;
}
module.exports={revealControl,clickControl};
