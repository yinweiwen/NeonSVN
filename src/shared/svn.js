'use strict';
/*
 * svn 服务层：全部通过本机 svn 命令行完成（不引入任何绑定库）。
 * - 结构化输出一律用 --xml，再用 ./xml.js 解析；
 * - 统一追加 --non-interactive / --trust-server-cert，避免弹窗卡死；
 * - 固定 LC_ALL=en_US.UTF-8，保证提示信息是英文（便于解析）且中文路径不乱码；
 * - 每个操作都有超时，可按 opId 取消。
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parse: parseXml, child, children, textOf } = require('./xml.js');

const MAX_BUFFER = 64 * 1024 * 1024;
const running = new Map(); // opId -> { child, cancelled }

class SvnError extends Error {
  constructor(message, info = {}) {
    super(message);
    this.name = 'SvnError';
    Object.assign(this, info);
  }
}

const HINTS = [
  [/E170013|E670008|Unable to connect|Connection refused|Could not resolve/i, '连不上仓库：检查网络、URL、VPN。如果连的是局域网地址而你用的是打包版，请到「系统设置 → 隐私与安全性 → 本地网络」允许 NeonSVN。'],
  [/E170001|E215004|Authorization failed|No more credentials/i, '认证失败：账号密码或权限问题（svn 缓存的凭据可能已过期）。可以先在终端里 svn login 一次，或用 svn auth 保存凭据。'],
  [/E155007|is not a working copy/i, '该目录不是 SVN 工作副本。'],
  [/E155036|working copy.*locked|run 'svn cleanup'/i, '工作副本被锁：先执行「清理」。'],
  [/E160028|out of date/i, '本地版本落后：先「更新」再提交。'],
  [/E160024|No such revision/i, '版本号不存在。'],
  [/E200014|E200015|E200016|conflict/i, '存在冲突：先解决冲突再提交。'],
  [/E200009|not under version control/i, '目标不在版本控制下：先「添加」。'],
  [/E155010|is not under version control/i, '目标不在版本控制下：先「添加」。'],
  [/E195012|Unable to find repository location/i, '该版本里没有这个路径（或仓库位置已变更）。'],
  [/E170004|E160013|File already exists/i, '目标已存在。'],
  [/E200030|No match found/i, '没有匹配的内容。'],
  [/E205011|E200033|try again later/i, '仓库正忙或被占用：稍后重试。'],
  [/SSL certificate|Server certificate/i, '服务器证书未受信任。'],
  [/E200007|E200008|is not a directory|is a directory/i, '路径类型不符（目录/文件）。']
];

function cleanMessage(stderr) {
  const lines = String(stderr || '')
    .split(/\r?\n/)
    .map((l) => l.replace(/^svn: (E\d+: )?/, '').replace(/^svn: /, '').trim())
    .filter(Boolean);
  return lines.join('\n') || 'svn 执行失败';
}

function hintFor(text) {
  for (const [re, hint] of HINTS) if (re.test(text)) return hint;
  return '';
}

function run(args, opts = {}) {
  const timeout = opts.timeout || 120000;
  const maxBuffer = opts.maxBuffer || MAX_BUFFER;
  const opId = opts.opId || null;
  return new Promise((resolve, reject) => {
    if (opts.cwd) {
      let ok = false;
      try { ok = fs.statSync(opts.cwd).isDirectory(); } catch (e) { ok = false; }
      if (!ok) {
        reject(new SvnError('目录不存在：' + opts.cwd, { code: 'ENOWC', args }));
        return;
      }
    }
    let proc;
    const bin = resolveBin();
    try {
      proc = spawn(bin, [...args, '--non-interactive', '--trust-server-cert'], {
        cwd: opts.cwd,
        env: spawnEnv(),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true
      });
    } catch (e) {
      reject(new SvnError('无法启动 svn：' + e.message, { code: e.code || 'ENOENT' }));
      return;
    }
    const rec = { child: proc, cancelled: false };
    if (opId) running.set(opId, rec);
    const out = [];
    let outLen = 0;
    const err = [];
    let errLen = 0;
    let timedOut = false;
    let lineBuf = '';
    const timer = setTimeout(() => {
      timedOut = true;
      try { proc.kill('SIGKILL'); } catch (e) { /* ignore */ }
    }, timeout);
    const emit = (line) => {
      if (!opts.onLine) return;
      try { opts.onLine(line); } catch (e) { /* 回调出错不影响主流程 */ }
    };
    proc.stdout.on('data', (d) => {
      outLen += d.length;
      if (outLen <= maxBuffer) out.push(d);
      if (opts.onLine) {
        lineBuf += d.toString('utf8');
        let idx;
        while ((idx = lineBuf.indexOf('\n')) >= 0) {
          const line = lineBuf.slice(0, idx).replace(/\r$/, '');
          lineBuf = lineBuf.slice(idx + 1);
          emit(line);
        }
      }
    });
    proc.stderr.on('data', (d) => {
      errLen += d.length;
      if (errLen <= 1024 * 1024) err.push(d);
    });
    proc.on('error', (e) => {
      clearTimeout(timer);
      if (opId) running.delete(opId);
      reject(new SvnError('无法启动 svn（' + bin + '）：' + e.message, { code: e.code || 'ENOENT', hint: '请确认已安装命令行版 svn（brew install subversion）。' }));
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (opId) running.delete(opId);
      if (lineBuf) emit(lineBuf);
      const stdout = Buffer.concat(out).toString('utf8');
      const stderr = Buffer.concat(err).toString('utf8').trim();
      const base = { stderr, args, exitCode: code };
      if (timedOut) {
        reject(new SvnError('svn ' + args[0] + ' 超时（' + Math.round(timeout / 1000) + 's）', { ...base, code: 'ETIMEDOUT' }));
      } else if (rec.cancelled) {
        reject(new SvnError('操作已取消', { ...base, code: 'ECANCELLED' }));
      } else {
        resolve({ code, stdout, stderr, truncated: outLen > maxBuffer, args });
      }
    });
    if (opts.input) proc.stdin.end(opts.input);
    else proc.stdin.end();
  });
}

async function runOk(args, opts) {
  const r = await run(args, opts);
  if (r.code !== 0) {
    const raw = r.stderr || r.stdout;
    throw new SvnError(cleanMessage(raw), { code: 'ESVN', stderr: r.stderr, args, exitCode: r.code, hint: hintFor(raw) });
  }
  return r;
}

function cancel(opId) {
  const rec = running.get(opId);
  if (!rec) return false;
  rec.cancelled = true;
  try { rec.child.kill('SIGTERM'); } catch (e) { /* ignore */ }
  return true;
}

function cancelAll() {
  for (const [id, rec] of running) {
    rec.cancelled = true;
    try { rec.child.kill('SIGTERM'); } catch (e) { /* ignore */ }
    running.delete(id);
  }
}

/* ------------------------------ svn 可执行文件 ------------------------------ */

let BIN = process.env.NEONSVN_SVN || null;

/**
 * 从 Finder 启动的 .app 里 PATH 很短（往往没有 /opt/homebrew/bin），所以先按绝对路径找。
 */
function resolveBin() {
  if (BIN) return BIN;
  const candidates = ['/opt/homebrew/bin/svn', '/usr/local/bin/svn', '/usr/bin/svn', '/opt/local/bin/svn'];
  for (const c of candidates) {
    try {
      fs.accessSync(c, fs.constants.X_OK);
      BIN = c;
      return BIN;
    } catch (e) { /* 试下一个 */ }
  }
  BIN = 'svn';
  return BIN;
}

function spawnEnv() {
  const extra = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'];
  const cur = process.env.PATH || '';
  return { ...process.env, LC_ALL: 'en_US.UTF-8', LANG: 'en_US.UTF-8', PATH: cur ? cur + ':' + extra.join(':') : extra.join(':') };
}

/* ------------------------------ 目标列表 ------------------------------ */

function withTargets(baseArgs, targets) {
  if (!targets || !targets.length) return { args: baseArgs, cleanup() {} };
  const clean = targets.filter((t) => !/[\r\n]/.test(t));
  if (clean.length === targets.length && targets.length <= 100) {
    return { args: [...baseArgs, ...targets], cleanup() {} };
  }
  const tmp = path.join(os.tmpdir(), 'neonsvn-targets-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2) + '.txt');
  fs.writeFileSync(tmp, clean.join('\n') + '\n', 'utf8');
  return {
    args: [...baseArgs, '--targets', tmp],
    cleanup() { try { fs.unlinkSync(tmp); } catch (e) { /* ignore */ } }
  };
}

function withWorkingTargets(baseArgs, targets) {
  // 明确将状态列表中的文件名当作本地路径，避免被解析为选项或 peg 版本。
  const paths = targets.map((target) => {
    const local = target.startsWith('-') ? './' + target : target;
    return local.includes('@') ? local + '@' : local;
  });
  if (paths.some((target) => /[\r\n]/.test(target))) return { args: baseArgs.concat(paths), cleanup() {} };
  return withTargets(baseArgs, paths);
}

/* ------------------------------ 基础查询 ------------------------------ */

async function version() {
  const r = await run(['--version', '--quiet'], { timeout: 15000 });
  if (r.code !== 0) throw new SvnError('svn 不可用：' + cleanMessage(r.stderr), { code: 'ENOENT' });
  return r.stdout.trim();
}

function parseInfoXml(xml) {
  const doc = parseXml(xml);
  const e = child(doc, 'entry');
  if (!e) return null;
  const commit = child(e, 'commit');
  const repo = child(e, 'repository');
  const wc = child(e, 'wc-info');
  const wcRootNode = wc ? child(wc, 'wcroot-abspath') || child(wc, 'wc-root') : null;
  return {
    path: e.attrs.path || '',
    kind: e.attrs.kind || '',
    url: textOf(child(e, 'url')),
    relativeUrl: textOf(child(e, 'relative-url')),
    repositoryRoot: repo ? textOf(child(repo, 'root')) : '',
    uuid: repo ? textOf(child(repo, 'uuid')) : '',
    // entry@revision 是工作副本的 BASE 版本；commit@revision 是最后改动版本
    revision: e.attrs.revision != null ? Number(e.attrs.revision) : commit ? Number(commit.attrs.revision) : null,
    lastChangedRev: commit ? Number(commit.attrs.revision) : null,
    author: commit ? textOf(child(commit, 'author')) : '',
    date: commit ? textOf(child(commit, 'date')) : '',
    wcRoot: wcRootNode ? textOf(wcRootNode) : '',
    schedule: wc ? textOf(child(wc, 'schedule')) : '',
    depth: wc ? textOf(child(wc, 'depth')) : '',
    isWorkingCopy: !!wc
  };
}

async function info(target, opts = {}) {
  let cwd = opts.cwd;
  if (!cwd && !/^[a-z][a-z0-9+.-]*:\/\//i.test(target)) {
    try { cwd = fs.statSync(target).isDirectory() ? target : path.dirname(target); } catch (e) { cwd = path.dirname(target); }
  }
  const r = await runOk(['info', '--xml', target], { cwd, timeout: opts.timeout || 60000 });
  const res = parseInfoXml(r.stdout);
  if (!res) throw new SvnError('svn info 未返回结果：' + target, { code: 'ESVN' });
  return res;
}

/**
 * 工作副本状态。
 * opts.showIgnored   带上被 svn 忽略的文件（--no-ignore）
 * opts.remote        与仓库对比（-u），entry.remote 给出远端状态
 * opts.quiet         只要版本化改动（-q），用于后台徽标
 */
async function status(wcRoot, opts = {}) {
  const args = ['status', '--xml'];
  if (opts.showIgnored) args.push('--no-ignore');
  if (opts.ignoreExternals) args.push('--ignore-externals');
  if (opts.quiet) args.push('-q');
  if (opts.remote) args.push('-u');
  if (opts.depth) args.push('--depth', opts.depth);
  if (opts.target) args.push(opts.target);
  const r = await runOk(args, { cwd: wcRoot, timeout: opts.timeout || (opts.remote ? 180000 : 120000), opId: opts.opId });
  // svn status 在非工作副本目录里退出码仍是 0，只在 stderr 里给一条 warning
  if (/W155007|is not a working copy/i.test(r.stderr || '')) {
    throw new SvnError('该目录不是 SVN 工作副本：' + (opts.target || wcRoot), { code: 'ENOWC', hint: '请选择 SVN 工作副本中的已版本化目录。' });
  }
  const doc = parseXml(r.stdout);
  const target = child(doc, 'target');
  if (!target) throw new SvnError('svn status 未返回结果', { code: 'ESVN' });
  const against = child(target, 'against');
  const entries = [];
  for (const e of children(target, 'entry')) {
    const p = e.attrs.path || '';
    const wc = child(e, 'wc-status');
    const repos = child(e, 'repos-status');
    const commit = wc ? child(wc, 'commit') : null;
    const tree = wc ? child(wc, 'tree-conflict') : null;
    let isDir = false;
    let exists = false;
    try {
      const st = fs.statSync(path.join(wcRoot, p));
      isDir = st.isDirectory();
      exists = true;
    } catch (err) { /* 已删除/缺失 */ }
    entries.push({
      path: p,
      item: wc ? wc.attrs.item || 'none' : 'none',
      props: wc ? wc.attrs.props || 'none' : 'none',
      revision: wc && wc.attrs.revision != null ? Number(wc.attrs.revision) : null,
      treeConflicted: wc ? wc.attrs['tree-conflicted'] === 'true' : false,
      copied: wc ? wc.attrs.copied === 'true' : false,
      treeConflict: tree ? { ...tree.attrs } : null,
      author: commit ? textOf(child(commit, 'author')) : '',
      date: commit ? textOf(child(commit, 'date')) : '',
      remote: repos ? { item: repos.attrs.item || 'none', props: repos.attrs.props || 'none' } : null,
      isDir,
      exists
    });
  }
  // 注意：--xml 模式下 -q 并不会屏蔽未版本化条目（只有文本模式会），所以这里自己过滤
  const filtered = opts.quiet ? entries.filter((e) => e.item !== 'unversioned' && e.item !== 'ignored' && e.item !== 'external') : entries;
  return {
    revision: target.attrs.revision != null ? Number(target.attrs.revision) : null,
    against: against ? Number(against.attrs.revision || 0) : null,
    entries: filtered
  };
}

const OFFLINE_RE = /E170013|E670008|Unable to connect|Connection refused|Could not resolve|E170001|E215004|Authorization failed|No more credentials/i;

/**
 * 历史。默认从仓库 HEAD 往回取（svn log 对工作副本路径默认只到 BASE，会漏掉别人刚提交的版本）。
 * 连不上仓库时自动退回 BASE:1，并在结果里标记 offline。
 * opts.revFrom（较新，默认 HEAD）/ opts.revTo（较旧，默认 1）/ limit / search / path
 */
async function log(wcRoot, opts = {}) {
  const remote = /^[a-z][a-z0-9+.-]*:\/\//i.test(wcRoot);
  const limit = Math.max(1, Math.min(Number(opts.limit) || 50, 1000));
  const build = (newest) => {
    const a = ['log', '--xml', '-v', '-l', String(limit)];
    const from = opts.revFrom != null ? String(opts.revFrom) : newest;
    const to = opts.revTo != null ? String(opts.revTo) : '1';
    a.push('-r', from + ':' + to);
    if (opts.search) a.push('--search', String(opts.search));
    if (opts.path) a.push(opts.path);
    else if (remote) a.push(wcRoot);
    return a;
  };
  const runOpts = { cwd: remote ? undefined : wcRoot, timeout: opts.timeout || 120000, opId: opts.opId };
  let r;
  let offline = false;
  try {
    r = await runOk(build(opts.head === false ? 'BASE' : 'HEAD'), runOpts);
  } catch (e) {
    if (!remote && opts.head !== false && e.code === 'ESVN' && OFFLINE_RE.test(e.stderr || '')) {
      offline = true;
      r = await runOk(build('BASE'), runOpts);
    } else {
      throw e;
    }
  }
  const doc = parseXml(r.stdout);
  const entries = [];
  for (const le of children(doc, 'logentry')) {
    const pathsNode = child(le, 'paths');
    const paths = [];
    for (const pe of children(pathsNode, 'path')) {
      paths.push({
        path: textOf(pe),
        action: pe.attrs.action || 'M',
        kind: pe.attrs.kind || 'file',
        from: pe.attrs['copyfrom-path'] || '',
        fromRev: pe.attrs['copyfrom-rev'] ? Number(pe.attrs['copyfrom-rev']) : null
      });
    }
    entries.push({
      revision: Number(le.attrs.revision),
      author: textOf(child(le, 'author')),
      date: textOf(child(le, 'date')),
      msg: textOf(child(le, 'msg')),
      paths
    });
  }
  return { entries, offline };
}

/**
 * 差异。opts.mode:
 *   'working'     工作副本 vs BASE            svn diff [path]
 *   'rev'         版本 N vs N-1               svn diff -c N [path]
 *   'range'       版本 A vs 版本 B            svn diff -r A:B [path]
 *   'rev-working' 版本 N vs 工作副本          svn diff -r N [path]
 */
async function diff(wcRoot, opts = {}) {
  const args = ['diff'];
  const mode = opts.mode || 'working';
  if (mode === 'rev') args.push('-c', String(opts.rev));
  else if (mode === 'range') args.push('-r', opts.rev + ':' + opts.rev2);
  else if (mode === 'rev-working') args.push('-r', String(opts.rev));
  if (opts.force) args.push('--force');
  if (opts.context != null) args.push('-x', '-U ' + Math.max(0, Math.min(Number(opts.context) || 3, 200)));
  const paths = Array.isArray(opts.paths) ? opts.paths.slice() : opts.path ? [opts.path] : [];
  // 带上 peg 版本：新的一侧不存在该文件时，svn 会因为追踪不到旧位置而报错
  const list = opts.peg && mode !== 'working' ? paths.map((p) => p + '@' + opts.peg) : paths;
  const { args: full, cleanup } = withTargets(args, list);
  try {
    const r = await runOk(full, { cwd: wcRoot, timeout: opts.timeout || 180000, opId: opts.opId, maxBuffer: 16 * 1024 * 1024 });
    return { text: r.stdout, truncated: r.truncated, args: r.args };
  } finally { cleanup(); }
}

async function blame(target, opts = {}) {
  const args = ['blame', '--xml'];
  if (opts.rev) args.push('-r', String(opts.rev));
  if (opts.startRev && opts.endRev) args.push('-r', opts.startRev + ':' + opts.endRev);
  args.push(target);
  const r = await runOk(args, { cwd: opts.cwd, timeout: opts.timeout || 180000, opId: opts.opId, maxBuffer: 16 * 1024 * 1024 });
  const doc = parseXml(r.stdout);
  const tgt = child(doc, 'target');
  const lines = [];
  for (const e of children(tgt, 'entry')) {
    const c = child(e, 'commit');
    lines.push({
      no: Number(e.attrs['line-number'] || lines.length + 1),
      revision: c ? Number(c.attrs.revision) : null,
      author: c ? textOf(child(c, 'author')) : '',
      date: c ? textOf(child(c, 'date')) : '',
      text: ''
    });
  }
  // svn blame --xml 不带行文本，需要另外取一次文件内容再按行号对齐
  let content = '';
  try {
    if (opts.rev || opts.startRev) {
      content = (await cat(target, { cwd: opts.cwd, rev: opts.rev || opts.endRev })).text;
    } else {
      content = fs.readFileSync(path.isAbsolute(target) ? target : path.join(opts.cwd || '.', target), 'utf8');
    }
  } catch (e) { content = ''; }
  const textLines = content.split(/\r?\n/);
  if (textLines.length && textLines[textLines.length - 1] === '') textLines.pop();
  for (const l of lines) l.text = textLines[l.no - 1] != null ? textLines[l.no - 1] : '';
  return { path: tgt ? tgt.attrs.path || '' : '', lines };
}

async function cat(target, opts = {}) {
  const args = ['cat'];
  if (opts.rev) args.push('-r', String(opts.rev));
  args.push(target);
  const r = await runOk(args, { cwd: opts.cwd, timeout: opts.timeout || 120000, maxBuffer: 4 * 1024 * 1024 });
  return { text: r.stdout, truncated: r.truncated };
}

async function ls(target, opts = {}) {
  const args = ['list', '--xml'];
  if (opts.rev) args.push('-r', String(opts.rev));
  args.push(target);
  const r = await runOk(args, { cwd: opts.cwd, timeout: opts.timeout || 120000 });
  const doc = parseXml(r.stdout);
  const list = child(doc, 'list');
  const entries = [];
  for (const e of children(list, 'entry')) {
    const c = child(e, 'commit');
    entries.push({
      kind: e.attrs.kind || 'file',
      name: textOf(child(e, 'name')),
      size: child(e, 'size') ? Number(textOf(child(e, 'size'))) : null,
      revision: c ? Number(c.attrs.revision) : null,
      author: c ? textOf(child(c, 'author')) : '',
      date: c ? textOf(child(c, 'date')) : ''
    });
  }
  return { path: list ? list.attrs.path || '' : '', entries };
}

/* ------------------------------ 属性 ------------------------------ */

async function proplist(target, opts = {}) {
  const args = ['proplist', '--xml', '-v'];
  if (opts.rev) args.push('-r', String(opts.rev));
  if (opts.recursive) args.push('-R');
  args.push(target);
  const r = await runOk(args, { cwd: opts.cwd, timeout: opts.timeout || 180000, opId: opts.opId });
  const doc = parseXml(r.stdout);
  const out = [];
  for (const t of children(doc, 'target')) {
    const props = {};
    for (const p of children(t, 'property')) props[p.attrs.name] = textOf(p);
    out.push({ path: t.attrs.path || '', props });
  }
  return out;
}

async function propget(target, name, opts = {}) {
  const list = await proplist(target, opts);
  const found = list.find((t) => Object.prototype.hasOwnProperty.call(t.props, name));
  return found ? found.props[name] : null;
}

async function propset(target, name, value, opts = {}) {
  const tmp = path.join(os.tmpdir(), 'neonsvn-prop-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2));
  fs.writeFileSync(tmp, value, 'utf8');
  try {
    const args = ['propset', name, '-F', tmp];
    if (opts.rev) args.push('--revprop', '-r', String(opts.rev));
    args.push(target);
    await runOk(args, { cwd: opts.cwd, timeout: opts.timeout || 120000 });
  } finally {
    try { fs.unlinkSync(tmp); } catch (e) { /* ignore */ }
  }
  return true;
}

async function propdel(target, name, opts = {}) {
  const args = ['propdel', name];
  if (opts.rev) args.push('--revprop', '-r', String(opts.rev));
  args.push(target);
  await runOk(args, { cwd: opts.cwd, timeout: opts.timeout || 120000 });
  return true;
}

/* ------------------------------ 写操作 ------------------------------ */

function parseRevision(text) {
  const m = /revision (\d+)/i.exec(text);
  return m ? Number(m[1]) : null;
}

async function update(wcRoot, opts = {}) {
  const args = ['update', '--accept', 'postpone'];
  if (opts.revision) args.push('-r', String(opts.revision));
  const r = await runOk(args, { cwd: wcRoot, timeout: opts.timeout || 900000, onLine: opts.onLine, opId: opts.opId });
  const lines = r.stdout.split(/\r?\n/).filter(Boolean);
  const conflicts = [];
  const changed = [];
  for (const l of lines) {
    const m = /^\s*([ACDGMRUIB?!~]{1,6})\s+(.+)$/.exec(l);
    if (!m) continue;
    const code = m[1];
    if (code[0] === 'C') conflicts.push(m[2]);
    else if (code[0] !== 'U' && code[0] !== 'D') changed.push({ code, path: m[2] });
  }
  return { revision: parseRevision(r.stdout), lines, conflicts, changed, output: r.stdout };
}

async function add(wcRoot, targets, opts = {}) {
  if (!targets.length) return { output: '' };
  const base = ['add', '--parents'];
  if (opts.depth) base.push('--depth', opts.depth);
  const { args, cleanup } = withTargets(base, targets);
  try {
    const r = await runOk(args, { cwd: wcRoot, timeout: opts.timeout || 300000, opId: opts.opId });
    return { output: r.stdout };
  } finally { cleanup(); }
}

async function del(wcRoot, targets, opts = {}) {
  if (!targets.length) return { output: '' };
  const { args, cleanup } = withTargets(['delete', '--force'], targets);
  try {
    const r = await runOk(args, { cwd: wcRoot, timeout: opts.timeout || 300000, opId: opts.opId });
    return { output: r.stdout };
  } finally { cleanup(); }
}

async function revert(wcRoot, targets, opts = {}) {
  if (!targets.length) return { output: '' };
  const { args, cleanup } = withWorkingTargets(['revert', '--depth', opts.recursive === false ? 'empty' : 'infinity'], targets);
  try {
    const r = await runOk(args, { cwd: wcRoot, timeout: opts.timeout || 300000, opId: opts.opId });
    return { output: r.stdout };
  } finally { cleanup(); }
}

async function resolve(wcRoot, targets, accept, opts = {}) {
  if (!targets.length) return { output: '' };
  const { args, cleanup } = withWorkingTargets(['resolve', '--depth', 'empty', '--accept', accept || 'working'], targets);
  try {
    const r = await runOk(args, { cwd: wcRoot, timeout: opts.timeout || 300000, opId: opts.opId });
    return { output: r.stdout };
  } finally { cleanup(); }
}

async function cleanup(wcRoot, opts = {}) {
  const args = ['cleanup'];
  if (opts.removeUnversioned) args.push('--remove-unversioned');
  if (opts.removeIgnored) args.push('--remove-ignored');
  const r = await runOk(args, { cwd: wcRoot, timeout: opts.timeout || 600000, opId: opts.opId });
  return { output: r.stdout };
}

async function commit(wcRoot, targets, message, opts = {}) {
  const msg = String(message || '').trim();
  if (!msg) throw new SvnError('提交说明不能为空', { code: 'EARG' });
  if (!targets.length) throw new SvnError('没有选择要提交的文件', { code: 'EARG' });
  const { args, cleanup } = withTargets(['commit', '--depth', 'empty', '-m', msg], targets);
  try {
    const r = await runOk(args, { cwd: wcRoot, timeout: opts.timeout || 900000, onLine: opts.onLine, opId: opts.opId });
    return { revision: parseRevision(r.stdout), output: r.stdout };
  } finally { cleanup(); }
}

async function checkout(url, dest, opts = {}) {
  const args = ['checkout'];
  if (opts.revision) args.push('-r', String(opts.revision));
  args.push(url, dest);
  const r = await runOk(args, { cwd: opts.cwd || path.dirname(dest), timeout: opts.timeout || 1800000, onLine: opts.onLine, opId: opts.opId });
  return { revision: parseRevision(r.stdout), output: r.stdout };
}

async function switchTo(target, url, opts = {}) {
  const args = ['switch', '--accept', 'postpone'];
  if (opts.revision) args.push('-r', String(opts.revision));
  args.push(url, target);
  const r = await runOk(args, { cwd: opts.cwd, timeout: opts.timeout || 900000, onLine: opts.onLine, opId: opts.opId });
  return { revision: parseRevision(r.stdout), output: r.stdout };
}

async function relocate(wcRoot, from, to, opts = {}) {
  const args = ['relocate'];
  if (from) args.push(from);
  args.push(to, wcRoot);
  const r = await runOk(args, { cwd: opts.cwd, timeout: opts.timeout || 300000 });
  return { output: r.stdout };
}

module.exports = {
  resolveBin,
  SvnError,
  run,
  runOk,
  cancel,
  cancelAll,
  version,
  info,
  status,
  log,
  diff,
  blame,
  cat,
  ls,
  proplist,
  propget,
  propset,
  propdel,
  update,
  add,
  del,
  revert,
  resolve,
  cleanup,
  commit,
  checkout,
  switchTo,
  relocate,
  parseRevision,
  cleanMessage,
  hintFor
};
