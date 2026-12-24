'use strict';
// Regenerate original multi-resolution icons from the checked-in SVG.
// Uses the project's existing locked Playwright and an installed Chromium.
// No font downloads or network access; packaging uses checked-in ICO/PNG.
const fs = require('node:fs/promises');
const path = require('node:path');
const {chromium}=require('playwright-core');
const assets=path.join(__dirname,'..','assets');
const sizes=[16,20,24,32,40,48,64,128,256];
(async()=>{
  const svg=await fs.readFile(path.join(assets,'app-icon.svg'),'utf8');
  const browser=await chromium.launch({executablePath:process.env.QA_CHROMIUM_EXE||chromium.executablePath(),headless:true});
  try {
    const page=await browser.newPage({viewport:{width:256,height:256},deviceScaleFactor:1,offline:true});
    await page.setContent('<meta charset="utf-8"><style>html,body{margin:0;background:transparent}svg{width:100vw;height:100vh;display:block}</style>'+svg);
    const frames=[];
    const directory=Buffer.alloc(6+16*sizes.length);
    directory.writeUInt16LE(1,2);directory.writeUInt16LE(sizes.length,4);
    let offset=directory.length;
    for(const [i,size] of sizes.entries()){
      await page.setViewportSize({width:size,height:size});
      const png=await page.screenshot({omitBackground:true});
      const row=6+16*i;
      directory[row]=directory[row+1]=(size===256?0:size);
      directory.writeUInt16LE(1,row+4);directory.writeUInt16LE(32,row+6);
      directory.writeUInt32LE(png.length,row+8);directory.writeUInt32LE(offset,row+12);
      frames.push(png);offset+=png.length;
    }
    await fs.writeFile(path.join(assets,'app.ico'),Buffer.concat([directory,...frames]));
    await fs.writeFile(path.join(assets,'app.png'),frames.at(-1));
    console.log('Generated original app.ico at '+sizes.join(', ')+' pixels and app.png.');
  } finally {await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
