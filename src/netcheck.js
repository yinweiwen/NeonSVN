'use strict';
/*
 * 网络诊断：把「连不上 SVN」拆成一步步可读的检查——
 * svn 命令行 → DNS 解析 → TCP 端口 → HTTP 响应 → svn 真正读一次 → 认证状态。
 * 每一步都给出可执行的建议（例如 macOS 的本地网络权限被拒、凭据没缓存）。
 */
const dns = require('dns');
const net = require('net');
const http = require('http');
const https = require('https');
const { URL } = require('url');
const svn = require('./shared/svn.js');

/** 局域网地址：macOS 的「本地网络」权限正是管这一类。 */
function isPrivateHost(host) {
  const h = String(host || '').toLowerCase();
  if (h === 'localhost' || h === '::1') return true;
  if (h.endsWith('.local')) return true;
  if (/^10\./.test(h)) return true;
  if (/^192\.168\./.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
  if (/^169\.254\./.test(h)) return true;
  return false;
}

function parseTarget(target) {
  const raw = String(target || '').trim();
  if (!raw) return null;
  if (/^https?:\/\//i.test(raw)) {
    try { return new URL(raw); } catch (e) { return null; }
  }
  // svn+ssh://host/path
  const m = /^([a-z+]+:\/\/)([^/]+)(\/.*)?$/i.exec(raw);
  if (m) {
    try { return new URL(raw.replace(/^svn\+ssh:\/\//i, 'ssh://')); } catch (e) { /* 落到下面兜底 */ }
    const host = m[2].split('@').pop().split(':')[0];
    return { protocol: raw.split(':')[0] + ':', hostname: host, port: m[2].includes(':') ? Number(m[2].split(':').pop()) : null, pathname: m[3] || '/' };
  }
  return null;
}

function tcpProbe(host, port, timeout = 6000) {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    let done = false;
    const finish = (ok, detail) => { if (done) return; done = true; try { sock.destroy(); } catch (e) { /* ignore */ } resolve({ ok, detail }); };
    sock.setTimeout(timeout);
    sock.once('connect', () => finish(true, 'TCP ' + port + ' 可连接'));
    sock.once('timeout', () => finish(false, 'TCP ' + port + ' 超时'));
    sock.once('error', (e) => finish(false, 'TCP ' + port + ' 失败：' + (e.code || e.message)));
    sock.connect(port, host);
  });
}

function httpProbe(url, timeout = 8000) {
  return new Promise((resolve) => {
    const lib = url.protocol === 'https:' ? https : http;
    let done = false;
    const finish = (ok, detail) => { if (done) return; done = true; resolve({ ok, detail }); };
    const req = lib.request(url, { method: 'HEAD', timeout, rejectUnauthorized: false, headers: { 'User-Agent': 'NeonSVN-netcheck' } }, (res) => {
      res.resume();
      finish(true, '服务器返回 HTTP ' + res.statusCode);
    });
    req.on('timeout', () => { req.destroy(); finish(false, 'HTTP 请求超时'); });
    req.on('error', (e) => finish(false, 'HTTP 请求失败：' + (e.code || e.message)));
    req.end();
  });
}

function dnsProbe(host) {
  return new Promise((resolve) => {
    dns.lookup(host, { all: false }, (err, addr) => {
      if (err) resolve({ ok: false, detail: '解析失败：' + (err.code || err.message) });
      else resolve({ ok: true, detail: '解析到 ' + addr });
    });
  });
}

/**
 * 做一次完整诊断。
 * opts.url   直接诊断某个仓库地址
 * opts.path  诊断某个本地工作副本（会先读出它的 URL）
 */
async function check(opts = {}) {
  const steps = [];
  const add = (name, ok, detail, hint, action) => steps.push({ name, ok: !!ok, detail: detail || '', hint: hint || '', action: action || '' });

  // 1) svn 命令行
  let bin = '';
  let version = '';
  try {
    bin = svn.resolveBin();
    version = await svn.version();
    add('svn 命令行', true, version + '  ' + bin);
  } catch (e) {
    add('svn 命令行', false, e.message, '安装命令行版 svn：brew install subversion');
    return { ok: false, steps, url: '', host: '' };
  }

  // 2) 目标地址
  let url = String(opts.url || '').trim();
  let wcPath = String(opts.path || '').trim();
  if (!url && wcPath) {
    try {
      const info = await svn.info(wcPath, { timeout: 30000 });
      url = info.url || '';
      add('读取工作副本信息', true, 'URL ' + url + '  r' + info.revision);
    } catch (e) {
      add('读取工作副本信息', false, e.message, '确认这个目录是 SVN 工作副本（含 .svn）');
      return { ok: false, steps, url: '', host: '' };
    }
  }
  if (!url) {
    add('目标地址', false, '没有可诊断的仓库地址', '先选一个项目，或直接给出仓库 URL');
    return { ok: false, steps, url: '', host: '' };
  }

  const u = parseTarget(url);
  const host = u ? u.hostname : '';
  const isPrivate = isPrivateHost(host);
  const localNetHint = isPrivate
    ? '如果这是打包版 NeonSVN：macOS 可能拦下了局域网访问，请到「系统设置 → 隐私与安全性 → 本地网络」打开 NeonSVN 的开关，然后重启应用。'
    : '';

  // 3) DNS
  if (host) {
    const d = await dnsProbe(host);
    add('域名解析', d.ok, d.detail, d.ok ? '' : '检查 VPN / DNS /  hosts 是否正确（' + host + '）');
  }

  // 4) TCP
  if (host) {
    const port = u && u.port ? u.port : (u && u.protocol === 'https:' ? 443 : 80);
    const t = await tcpProbe(host, port);
    const noRoute = /EHOSTUNREACH|No route to host/i.test(t.detail);
    add('端口连通', t.ok, t.detail, t.ok ? '' : (localNetHint || '检查防火墙与路由'), noRoute ? 'privacy' : '');
  }

  // 5) HTTP
  if (u && /^https?:$/.test(u.protocol)) {
    const h = await httpProbe(u);
    const noRoute2 = /EHOSTUNREACH|No route to host/i.test(h.detail);
    add('仓库响应', h.ok, h.detail, h.ok ? '' : (localNetHint || '服务器没正常响应'), noRoute2 ? 'privacy' : '');
  }

  // 6) svn 真正读一次
  const target = url;
  try {
    const info = await svn.info(target, { timeout: 30000 });
    add('svn 读取仓库', true, '成功，r' + info.revision + '  ' + info.url);
    // 7) 认证：读一条历史
    try {
      const log = await svn.log(target, { limit: 1, timeout: 60000 });
      add('读取历史（验证凭据）', true, (log.entries || []).length ? '读到 r' + log.entries[0].revision : '仓库里还没有历史');
    } catch (e) {
      add('读取历史（验证凭据）', false, e.message, /E170001|E215004|authorization/i.test(e.message + ' ' + (e.stderr || ''))
        ? '认证失败：凭据没缓存或已过期。先在终端里 svn login 一次，或用 svn auth 保存凭据。'
        : (localNetHint || e.hint || ''));
    }
  } catch (e) {
    const msg = String(e.message || '');
    const auth = /E170001|E215004|authorization|credential/i.test(msg + ' ' + (e.stderr || ''));
    const blocked = /EHOSTUNREACH|No route to host/i.test(msg);
    add('svn 读取仓库', false, msg,
      auth ? '认证失败：凭据没缓存或已过期。先在终端里 svn login 一次，或用 svn auth 保存凭据。'
        : (/E170013|E170004|E670008|Unable to connect|Connection refused|Could not resolve/i.test(msg)
          ? (localNetHint || '连不上仓库：检查网络、URL、VPN。')
          : (e.hint || '')),
      blocked ? 'privacy' : (auth ? 'auth' : ''));
  }

  const ok = steps.every((s) => s.ok);
  return { ok, steps, url, host, privateHost: isPrivate };
}

module.exports = { check, isPrivateHost, parseTarget };
