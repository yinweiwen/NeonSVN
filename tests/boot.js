'use strict';
/* 快速启动检查：只验证渲染层能加载、无控制台报错，并截一张图。 */
process.env.NEONSVN_SMOKE = '1';
const { app } = require('electron');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
const fs = require('fs');
const path = require('path');
const main = require('../src/main.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const OUT = process.env.NEONSVN_BOOT_OUT || path.join(require('os').tmpdir(), 'neonsvn-boot.png');

async function run() {
  let win = null;
  for (let i = 0; i < 150 && !win; i++) { win = main.getWindow(); if (!win) await sleep(100); }
  if (!win) { console.error('窗口未创建'); app.exit(2); return; }
  const errors = [];
  win.webContents.on('console-message', (e) => {
    const level = typeof e === 'object' ? e.level : arguments[1];
    const text = typeof e === 'object' ? e.message : arguments[2];
    if (level === 'error' || level === 3) errors.push(text);
  });
  win.webContents.setBackgroundThrottling(false);
  win.show();
  const js = (code) => win.webContents.executeJavaScript(code, true);
  let ready = false;
  for (let i = 0; i < 200 && !ready; i++) {
    try { ready = await js('!!(window.NS && NS.app && NS.app.state.ready)'); } catch (e) { ready = false; }
    if (!ready) await sleep(100);
  }
  await sleep(900);
  const info = await js('(function(){ var q=function(s){var e=document.querySelector(s); if(!e) return null; var r=e.getBoundingClientRect(); var c=getComputedStyle(e); return {x:Math.round(r.left),y:Math.round(r.top),w:Math.round(r.width),h:Math.round(r.height),display:c.display,dir:c.flexDirection,pos:c.position};}; return JSON.stringify({ready: NS.app.state.ready, svn: NS.app.state.svnVersion, view: NS.app.state.view, boot: document.getElementById("boot").className, pill:q("#proj-pill"), pillHtml:document.getElementById("proj-pill").outerHTML.slice(0,300), hud:q("#hud"), left:q(".hud-left"), combo:q("#combo"), tabs:q("#tabs"), audio: NS.audio ? NS.audio.state : null, fx: NS.fx ? NS.fx.stats : null}); })()');
  const img = await win.webContents.capturePage();
  fs.writeFileSync(OUT, img.toPNG());
  console.log('INFO ' + info);
  console.log('ERRORS ' + JSON.stringify(errors));
  console.log('SHOT ' + OUT);
  app.exit(ready && !errors.length ? 0 : 1);
}
run().catch((e) => { console.error(e); app.exit(3); });
