'use strict';
/*
 * 打包成可双击运行的 macOS 应用：dist/NeonSVN-darwin-arm64/NeonSVN.app
 * 优先复用本机 Electron 缓存里的 zip（离线也能打），找不到才让打包器去下载。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { packager } = require('@electron/packager');
const preparePty = require('./prepare-pty');

const ROOT = path.join(__dirname, '..');
const pkg = require(path.join(ROOT, 'package.json'));

function signingOptions() {
  const output = execFileSync('security', ['find-identity', '-v', '-p', 'codesigning'], { encoding: 'utf8' });
  const identities = Array.from(output.matchAll(/\b([0-9A-F]{40}) "([^"]+)"/g), ([, hash, name]) => ({ hash, name }));
  const requested = process.env.NEONSVN_SIGN_IDENTITY;
  const selected = requested
    ? identities.find(({ hash, name }) => requested === hash || requested === name)
    : identities.find(({ name }) => name.startsWith('Developer ID Application:')) ||
      identities.find(({ name }) => name.startsWith('Apple Development:'));
  const identity = selected ? selected.hash : requested || '-';
  if (identity === '-') {
    console.warn('未找到 Apple 签名证书，将使用 ad-hoc 签名；macOS 可能无法稳定识别本地网络授权。');
  } else {
    console.log('应用签名：' + (selected ? selected.name : identity));
  }
  return {
    identity,
    identityValidation: identity !== '-',
    optionsForFile: () => identity === '-' || (selected && selected.name.startsWith('Apple Development:'))
      ? { timestamp: 'none' } : {}
  };
}

function findCachedZip(version, platform, arch) {
  const name = 'electron-v' + version + '-' + platform + '-' + arch + '.zip';
  const roots = [
    path.join(os.homedir(), 'Library', 'Caches', 'electron'),
    path.join(os.homedir(), '.cache', 'electron')
  ];
  for (const dir of roots) {
    let entries = [];
    try { entries = fs.readdirSync(dir); } catch (e) { continue; }
    for (const d of entries) {
      const p = path.join(dir, d, name);
      try { if (fs.statSync(p).isFile()) return p; } catch (e) { /* 继续找 */ }
    }
  }
  return null;
}

async function main() {
  preparePty();
  const version = String((pkg.devDependencies && pkg.devDependencies.electron) || '').replace(/^[\^~]/, '');
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  const zip = findCachedZip(version, 'darwin', arch);
  let zipDir = null;
  if (zip) {
    zipDir = fs.mkdtempSync(path.join(os.tmpdir(), 'neonsvn-zip-'));
    try { fs.symlinkSync(zip, path.join(zipDir, path.basename(zip))); } catch (e) { fs.copyFileSync(zip, path.join(zipDir, path.basename(zip))); }
    console.log('复用本地 Electron 缓存：' + zip);
  } else {
    console.log('本机缓存里没有 electron-v' + version + '-darwin-' + arch + '.zip，尝试联网下载…');
  }

  const opts = {
    dir: ROOT,
    name: 'NeonSVN',
    platform: 'darwin',
    arch,
    out: process.env.NEONSVN_BUILD_OUT ? path.resolve(process.env.NEONSVN_BUILD_OUT) : path.join(ROOT, 'dist'),
    overwrite: true,
    icon: path.join(ROOT, 'build', 'icon.icns'),
    appBundleId: 'com.neonsvn.app',
    appCategoryType: 'public.app-category.developer-tools',
    // 本地网络授权依赖完整且稳定的应用代码签名（Apple TN3179）。
    osxSign: signingOptions(),
    // macOS 15+ 会用这个声明弹「本地网络」授权框；少了它连局域网仓库会被静默拦下
    extendInfo: {
      NSLocalNetworkUsageDescription: 'NeonSVN 需要访问局域网里的 SVN 服务器，才能提交、更新和查看历史。',
      NSBonjourServices: ['_svn._tcp']
    },
    // 保留终端运行时依赖，原生模块及 helper 需要从真实文件系统加载和执行。
    asar: { unpack: '**/{*.node,spawn-helper}' },
    prune: true,
    ignore: [
      /^\/(docs|tests|build|dist|dist-xinliu)(\/|$)/, /^\/\.git(\/|$)/,
      /^\/node_modules\/node-pty\/(deps|src|scripts|third_party|typings)(\/|$)/,
      new RegExp('^/node_modules/node-pty/prebuilds/(?!darwin-' + arch + '(?:/|$))[^/]+(?:/|$)')
    ]
  };
  if (zipDir) opts.electronZipDir = zipDir;

  const paths = await packager(opts);
  if (zipDir) fs.rmSync(zipDir, { recursive: true, force: true });
  for (const p of paths) console.log('已生成 ' + p);
}

main().catch((e) => {
  console.error('打包失败：' + (e && e.message ? e.message : e));
  process.exit(1);
});
