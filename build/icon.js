'use strict';
/*
 * 生成应用图标：在隐藏窗口里用 canvas 画一张 1024×1024 的霓虹「分支」标志，
 * 再用 sips + iconutil 打成 build/icon.icns。
 */
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const OUT = path.join(__dirname, 'icon.icns');
const PNG = path.join(os.tmpdir(), 'neonsvn-icon-1024.png');

const HTML = [
  '<!doctype html><meta charset="utf-8">',
  '<canvas id="c" width="1024" height="1024"></canvas>',
  '<script>',
  'const c = document.getElementById("c"); const g = c.getContext("2d");',
  'function rr(x, y, w, h, r) { g.beginPath(); g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r); g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath(); }',
  // 底板
  'const bg = g.createLinearGradient(0, 0, 1024, 1024); bg.addColorStop(0, "#0d1530"); bg.addColorStop(1, "#05070f");',
  'g.fillStyle = bg; rr(0, 0, 1024, 1024, 232); g.fill();',
  // 两团辉光
  'g.save(); rr(0, 0, 1024, 1024, 232); g.clip();',
  'let glow = g.createRadialGradient(250, 220, 0, 250, 220, 620); glow.addColorStop(0, "rgba(62,242,255,.38)"); glow.addColorStop(1, "rgba(62,242,255,0)"); g.fillStyle = glow; g.fillRect(0, 0, 1024, 1024);',
  'glow = g.createRadialGradient(800, 820, 0, 800, 820, 620); glow.addColorStop(0, "rgba(255,79,216,.36)"); glow.addColorStop(1, "rgba(255,79,216,0)"); g.fillStyle = glow; g.fillRect(0, 0, 1024, 1024);',
  'g.restore();',
  // 霓虹描边
  'g.lineWidth = 10; g.strokeStyle = "rgba(120,160,255,.35)"; rr(12, 12, 1000, 1000, 222); g.stroke();',
  // 分支图形
  'const grad = g.createLinearGradient(260, 200, 780, 820); grad.addColorStop(0, "#3ef2ff"); grad.addColorStop(1, "#ff4fd8");',
  'g.lineCap = "round"; g.lineJoin = "round"; g.lineWidth = 58; g.strokeStyle = grad; g.shadowColor = "rgba(62,242,255,.75)"; g.shadowBlur = 60;',
  'g.beginPath(); g.moveTo(356, 264); g.lineTo(356, 760); g.stroke();',
  'g.beginPath(); g.moveTo(356, 430); g.bezierCurveTo(356, 590, 520, 560, 668, 596); g.stroke();',
  // 节点
  'function node(x, y, col) { g.shadowColor = col; g.shadowBlur = 70; g.fillStyle = "#060913"; g.beginPath(); g.arc(x, y, 74, 0, Math.PI * 2); g.fill(); g.lineWidth = 30; g.strokeStyle = col; g.stroke(); g.shadowBlur = 0; g.fillStyle = "#ffffff"; g.beginPath(); g.arc(x, y, 22, 0, Math.PI * 2); g.fill(); }',
  'node(356, 264, "#3ef2ff"); node(356, 760, "#9d7bff"); node(668, 596, "#ff4fd8");',
  'document.title = "done";',
  '</script>'
].join('\n');

async function run() {
  const win = new BrowserWindow({ width: 1024, height: 1024, show: false, webPreferences: { offscreen: true } });
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(HTML));
  const dataUrl = await win.webContents.executeJavaScript('document.getElementById("c").toDataURL("image/png")', true);
  const buf = Buffer.from(dataUrl.split(',')[1], 'base64');
  fs.writeFileSync(PNG, buf);
  fs.writeFileSync(path.join(__dirname, 'icon.png'), buf); // 留一张预览，方便查看

  const dir = path.join(os.tmpdir(), 'neonsvn-icon.iconset');
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const sizes = [[16, 'icon_16x16.png'], [32, 'icon_16x16@2x.png'], [32, 'icon_32x32.png'], [64, 'icon_32x32@2x.png'], [128, 'icon_128x128.png'], [256, 'icon_128x128@2x.png'], [256, 'icon_256x256.png'], [512, 'icon_256x256@2x.png'], [512, 'icon_512x512.png'], [1024, 'icon_512x512@2x.png']];
  for (const [size, name] of sizes) {
    execFileSync('sips', ['-z', String(size), String(size), PNG, '--out', path.join(dir, name)], { stdio: 'ignore' });
  }
  execFileSync('iconutil', ['-c', 'icns', dir, '-o', OUT]);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(PNG, { force: true });
  console.log('ICON ' + OUT + ' ' + fs.statSync(OUT).size + ' bytes');
  app.exit(0);
}

app.whenReady().then(run).catch((e) => { console.error(e); app.exit(1); });
