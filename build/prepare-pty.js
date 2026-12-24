'use strict';

const fs = require('fs');
const path = require('path');

// node-pty 的 macOS 预编译 spawn-helper 必须可执行，打包后仍需此权限。
function preparePty() {
  if (process.platform !== 'darwin') return;
  const root = path.dirname(require.resolve('node-pty/package.json'));
  const helpers = [
    path.join(root, 'prebuilds', 'darwin-' + process.arch, 'spawn-helper'),
    path.join(root, 'build', 'Release', 'spawn-helper')
  ].filter((file) => fs.existsSync(file));
  if (!helpers.length) throw new Error('没有找到 node-pty 的 macOS spawn-helper');
  for (const file of helpers) fs.chmodSync(file, fs.statSync(file).mode | 0o111);
}

if (require.main === module) preparePty();
module.exports = preparePty;
