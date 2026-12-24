'use strict';
/*
 * NeonSVN 主进程：窗口、菜单、IPC、svn 编排（提交计划/忽略清单）、游戏结算。
 * 所有 svn 调用都落在 ./shared/svn.js；这里不直接拼命令。
 */
const { app, BrowserWindow, Menu, dialog, ipcMain, shell, clipboard } = require('electron');
const crypto = require('crypto');
const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const svn = require('./shared/svn.js');
const ignore = require('./shared/ignore.js');
const game = require('./shared/game.js');
const classify = require('./shared/classify.js');
const netcheck = require('./netcheck.js');
const { Store, DEFAULT_SETTINGS } = require('./store.js');
const { TerminalSessions } = require('./terminal.js');
const { XinliuBridge } = require('./xinliu-bridge.js');

const APP_NAME = 'NeonSVN';
const IS_SMOKE = process.env.NEONSVN_SMOKE === '1';
const SKIP_DIRS = new Set(['node_modules', '.git', '.svn', 'Library', '.Trash', 'dist', 'build', 'target', '.venv', 'venv', '__pycache__']);

if (IS_SMOKE) {
  const tmp = path.join(os.tmpdir(), 'neonsvn-smoke-' + process.pid);
  app.setPath('userData', tmp);
  app.setPath('sessionData', tmp);
}
app.setName(APP_NAME);

let store = null;
let win = null;
const infoCache = new Map(); // id -> { url, relativeUrl, repositoryRoot, revision, lastChangedRev }
let badgeRun = 0;
let svnVersion = '';
const terminals = new TerminalSessions(send);
const xinliuBridge = new XinliuBridge({
  getWindow: () => win,
  getStore: () => store,
  terminals,
  send,
  onFocus: () => {
    if (!win || win.isDestroyed()) {
      createWindow();
    }
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    }
    try { app.focus({ steal: true }); } catch (e) { /* ignore */ }
  }
});

function storeFile() {
  return process.env.NEONSVN_STORE || path.join(app.getPath('userData'), 'store.json');
}

function send(type, payload) {
  if (win && !win.isDestroyed()) win.webContents.send('ns:event', Object.assign({ type }, payload || {}));
}

function fail(message, code, hint) {
  return Object.assign(new Error(message), { code: code || 'EAPP', hint: hint || '' });
}

/* ------------------------------ 项目 ------------------------------ */

function projectId(p) {
  return crypto.createHash('sha1').update(p).digest('hex').slice(0, 12);
}

function canonicalPath(p) {
  try { return fs.realpathSync(p); } catch (e) { return path.resolve(p); }
}

function pickInfo(info) {
  return {
    url: info.url,
    relativeUrl: info.relativeUrl,
    repositoryRoot: info.repositoryRoot,
    wcRoot: info.wcRoot,
    revision: info.revision,
    lastChangedRev: info.lastChangedRev,
    author: info.author,
    date: info.date
  };
}

function publicProject(p) {
  return Object.assign({}, p, { info: infoCache.get(p.id) || null });
}

function getProject(id) {
  const p = store.projects.find((x) => x.id === id);
  if (!p) throw fail('项目不存在：' + id, 'ENOPROJ');
  let ok = false;
  try { ok = fs.statSync(p.path).isDirectory(); } catch (e) { ok = false; }
  if (!ok) throw fail('项目目录不存在：' + p.path, 'ENOWC', '可以在项目地图里把它移除。');
  return p;
}

function relTarget(project, p) {
  const s = String(p == null ? '' : p).replace(/\\/g, '/').replace(/^\.\//, '');
  if (!s || s === '.') return '.';
  const norm = path.posix.normalize(s);
  if (norm.startsWith('..') || path.posix.isAbsolute(norm)) throw fail('非法路径：' + p, 'EARG');
  const abs = path.resolve(project.path, norm);
  const base = path.resolve(project.path);
  if (abs !== base && !abs.startsWith(base + path.sep)) throw fail('路径超出工作副本：' + p, 'EARG');
  return norm;
}

function relTargets(project, paths) {
  const out = [];
  for (const p of paths || []) {
    const r = relTarget(project, p);
    if (out.indexOf(r) < 0) out.push(r);
  }
  return out;
}

function ignorePatterns(project) {
  return [...store.settings.globalIgnore, ...((project && project.ignore) || [])];
}

async function addProject(absPath) {
  if (typeof absPath !== 'string' || !absPath || !isDirAbs(absPath)) throw fail('请选择 SVN 工作副本中的文件夹', 'EARG');
  const projectPath = path.resolve(absPath);
  const info = await svn.info(projectPath);
  if (!info.isWorkingCopy || !info.wcRoot || info.kind !== 'dir') throw fail('该目录不是已版本化的 SVN 目录', 'ENOWC', '请选择 SVN 工作副本中的项目目录。');
  // SVN 的 wcRoot 用于共享元数据，项目范围则始终取用户选中的目录。
  const canonical = canonicalPath(projectPath);
  let p = store.projects.find((x) => canonicalPath(x.path) === canonical);
  const created = !p;
  if (!p) {
    p = { id: projectId(projectPath), path: projectPath, name: path.basename(projectPath), pinned: false, addedAt: Date.now(), lastUsed: 0, ignore: [] };
    store.projects.push(p);
    store.game.counters.projects = store.projects.length;
    game.refresh(store.game);
  }
  infoCache.set(p.id, pickInfo(info));
  store.save();
  return { project: publicProject(p), created };
}

function scanDir(dir, maxDepth) {
  const found = [];
  const seen = new Set();
  const depthLimit = Math.max(0, Math.min(Number(maxDepth) || 4, 8));
  const walk = (d, depth) => {
    if (depth > depthLimit || found.length >= 300) return;
    let ents;
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
    if (ents.some((x) => x.name === '.svn' && x.isDirectory())) {
      let rp = d;
      try { rp = fs.realpathSync(d); } catch (e) { /* keep */ }
      if (!seen.has(rp)) { seen.add(rp); found.push(rp); }
      return;
    }
    for (const x of ents) {
      if (!x.isDirectory() || x.isSymbolicLink() || SKIP_DIRS.has(x.name)) continue;
      walk(path.join(d, x.name), depth + 1);
    }
  };
  walk(dir, 0);
  return found;
}

/* ------------------------------ 状态 ------------------------------ */

async function statusFor(project, opts) {
  opts = opts || {};
  const st = await svn.status(project.path, {
    showIgnored: opts.showIgnored != null ? opts.showIgnored : store.settings.showIgnored,
    remote: !!opts.remote,
    opId: opts.opId,
    timeout: opts.timeout
  });
  const m = ignore.compile(ignorePatterns(project));
  const conflicted = new Set(st.entries.filter(classify.isConflicted).map((e) => e.path));
  for (const e of st.entries) {
    const r = m.match(e.path, e.isDir);
    e.commitIgnored = !!(r && !r.negate);
    e.ignoreRule = r ? r.raw : '';
    e.artifactOf = '';
    if (e.item === 'unversioned') {
      const base = path.basename(e.path) === 'dir_conflicts.prej'
        ? path.posix.dirname(e.path)
        : e.path.replace(/\.(mine|working|theirs|prej)$/, '').replace(/\.r\d+$/, '');
      if (base !== e.path && conflicted.has(base)) e.artifactOf = base;
    }
  }
  return Object.assign({}, st, { summary: classify.summarize(st.entries.filter((e) => !e.artifactOf)) });
}

function isDirAbs(abs) {
  try { return fs.statSync(abs).isDirectory(); } catch (e) { return false; }
}

function existsAbs(abs) {
  try { fs.statSync(abs); return true; } catch (e) { return false; }
}

/** 路径是否受版本控制（SVN 1.7+ 只有工作副本根才有 .svn，不能靠目录里找 .svn 判断）。 */
async function isVersionedPath(abs, rootPath) {
  try {
    const info = await svn.info(abs, { cwd: rootPath, timeout: 30000 });
    return !!info.isWorkingCopy;
  } catch (e) {
    return false;
  }
}

/* ------------------------------ 提交计划 ------------------------------ */

/**
 * 把「用户选中的路径」展开成真正要提交的目标集合：
 *  - 过滤：提交忽略清单、缺失/冲突/外部引用/被 svn 忽略的条目；
 *  - 目录：其下所有改动一并纳入（未版本化目录在执行阶段再展开内容）；
 *  - 祖先：被加入版本控制或本身有改动的父目录必须一起提交，否则 svn 会拒绝。
 */
async function planCommit(project, selectedPaths, directory) {
  const rootPath = project.path;
  const st = await statusFor(project, { showIgnored: true });
  const byPath = new Map(st.entries.map((e) => [e.path, e]));
  const matcher = ignore.compile(ignorePatterns(project));
  const targets = new Set();
  const toAdd = new Set();
  const expandedDirs = [];
  const blocked = [];
  const notes = [];
  const inDirectory = (p) => directory === '.' || p === directory || p.startsWith(directory + '/');

  const isIgnored = (p, isDir) => {
    const r = matcher.match(p, isDir);
    return r && !r.negate ? r.raw : '';
  };
  const block = (p, reason) => {
    if (!blocked.some((b) => b.path === p)) blocked.push({ path: p, reason });
  };

  function ancestorProblem(rel) {
    const parts = rel.split('/');
    for (let i = parts.length - 1; i > 0; i--) {
      const anc = parts.slice(0, i).join('/');
      const rule = isIgnored(anc, true);
      if (rule) return '父目录 ' + anc + ' 被提交忽略清单排除（规则 ' + rule + '）';
      const e = byPath.get(anc);
      if (e && (e.item === 'missing' || e.item === 'ignored' || e.item === 'external')) return '父目录 ' + anc + ' 状态异常（' + e.item + '）';
      if (directory != null && !inDirectory(anc) && e && (e.item === 'deleted' || e.item === 'replaced' || e.copied || e.treeConflicted)) {
        return '父目录 ' + anc + ' 存在结构性改动，请在该目录范围内提交';
      }
    }
    return '';
  }

  /** 自己或祖先里是否有「未版本化」的目录；返回第一个这样的路径。 */
  function unversionedAncestor(rel) {
    const parts = rel.split('/');
    for (let i = 0; i < parts.length; i++) {
      const p = parts.slice(0, i + 1).join('/');
      const e = byPath.get(p);
      if (e && e.item === 'unversioned') return p;
    }
    return '';
  }

  function consider(rel) {
    if (targets.has(rel)) return true;
    const e = byPath.get(rel);
    const abs = path.join(rootPath, rel);
    const exists = existsAbs(abs);
    const isDir = exists && isDirAbs(abs);
    const rule = isIgnored(rel, isDir);
    if (rule) { block(rel, '被提交忽略清单排除（规则 ' + rule + '）'); return false; }
    const ap = ancestorProblem(rel);
    if (ap) { block(rel, ap); return false; }
    if (e) {
      if (e.artifactOf) { block(rel, '冲突残留文件'); return false; }
      if (e.treeConflicted) { block(rel, '存在树冲突'); return false; }
      if (e.props === 'conflicted') { block(rel, '存在属性冲突：请先解决冲突'); return false; }
      switch (e.item) {
        case 'missing': block(rel, '文件缺失：请先还原或标记删除'); return false;
        case 'ignored': block(rel, '被 svn:ignore 忽略'); return false;
        case 'external': block(rel, '外部引用（externals）需在它自己的工作副本里提交'); return false;
        case 'conflicted': block(rel, '存在冲突：请先解决冲突'); return false;
        case 'unversioned':
          toAdd.add(rel);
          if (isDir && expandedDirs.indexOf(rel) < 0) expandedDirs.push(rel);
          break;
        default: break;
      }
    } else {
      // 状态里没有这个路径：要么它已版本化且没有改动，要么它位于某个未版本化目录之内
      // （svn status 不展开未版本化目录，所以只能靠祖先判断）
      if (!exists) { notes.push({ path: rel, reason: '没有改动' }); return false; }
      if (!unversionedAncestor(rel)) { notes.push({ path: rel, reason: '没有改动' }); return false; }
      toAdd.add(rel);
      if (isDir && expandedDirs.indexOf(rel) < 0) expandedDirs.push(rel);
    }
    targets.add(rel);
    return true;
  }

  if (directory != null) {
    selectedPaths = Array.from(byPath.keys()).filter((p) => {
      if (!inDirectory(p)) return false;
      const e = byPath.get(p);
      if (!store.settings.showIgnored && e && !classify.isConflicted(e) && (e.item === 'ignored' || e.commitIgnored)) return false;
      return true;
    });
    // svn status 只列出最外层的未版本化目录。直接提交其内部目录时需单独展开该目录。
    if (!selectedPaths.length && unversionedAncestor(directory) && isDirAbs(path.join(rootPath, directory))) {
      selectedPaths.push(directory);
    }
  }
  for (const p of selectedPaths) consider(relTarget(project, p));

  // 目录目标：把其下所有改动一并纳入
  for (const t of Array.from(targets)) {
    const e = byPath.get(t);
    const dirLike = isDirAbs(path.join(rootPath, t)) || (e && e.item === 'deleted' && t.indexOf('.') < 0);
    if (!dirLike) continue;
    for (const p of byPath.keys()) if (p.startsWith(t + '/') && (directory == null || inDirectory(p))) consider(p);
  }

  // 祖先目录
  for (const t of Array.from(targets)) {
    const parts = t.split('/');
    for (let i = parts.length - 1; i > 0; i--) {
      const anc = parts.slice(0, i).join('/');
      if (targets.has(anc)) continue;
      const e = byPath.get(anc);
      if (!e) {
        // 未版本化目录内部不会出现在状态列表中，但必要的父目录也必须提交。
        if (unversionedAncestor(anc) && isDirAbs(path.join(rootPath, anc))) {
          targets.add(anc);
          toAdd.add(anc);
        }
        continue;
      }
      if (e.item === 'normal' && e.props === 'none') continue;
      if (e.item === 'missing' || e.item === 'ignored' || e.item === 'external') continue;
      if (directory != null && !inDirectory(anc) && e.item !== 'unversioned' && e.item !== 'added') continue;
      targets.add(anc);
      if (e.item === 'unversioned') toAdd.add(anc);
    }
  }

  const targetList = Array.from(targets).sort();
  const fileTargets = targetList.filter((t) => !isDirAbs(path.join(rootPath, t)) && !(byPath.get(t) && byPath.get(t).item === 'deleted' && !existsAbs(path.join(rootPath, t))));
  const stats = await estimateLines(rootPath, fileTargets, Array.from(toAdd));
  return {
    targets: targetList,
    toAdd: Array.from(toAdd).sort(),
    expandedDirs: expandedDirs.slice().sort(),
    blocked,
    notes,
    stats: { files: fileTargets.length, dirs: targetList.length - fileTargets.length, added: stats.added, removed: stats.removed }
  };
}

async function estimateLines(rootPath, versionedFiles, toAdd) {
  let added = 0;
  let removed = 0;
  const versioned = versionedFiles.filter((p) => !toAdd.includes(p));
  if (versioned.length) {
    try {
      const r = await svn.diff(rootPath, { mode: 'working', paths: versioned, timeout: 30000 });
      for (const l of r.text.split('\n')) {
        if (l.startsWith('+++') || l.startsWith('---') || l.startsWith('Index:') || l.startsWith('@@')) continue;
        if (l[0] === '+') added++;
        else if (l[0] === '-') removed++;
      }
    } catch (e) { /* 估算失败不影响提交 */ }
  }
  let budget = 20000;
  for (const p of toAdd) {
    if (budget <= 0) break;
    const abs = path.join(rootPath, p);
    try {
      const st = fs.statSync(abs);
      if (!st.isFile() || st.size > 2 * 1024 * 1024) continue;
      const buf = fs.readFileSync(abs);
      if (buf.indexOf(0) >= 0) continue; // 二进制
      const n = Math.min(budget, buf.toString('utf8').split('\n').length);
      added += n;
      budget -= n;
    } catch (e) { /* ignore */ }
  }
  return { added, removed };
}

/**
 * 未版本化目录：先以空目录加入版本控制（svn 才会展开它），再逐层列出内容，
 * 过滤掉 svn 忽略与提交忽略清单命中的文件，只把剩下的文件加入。
 */
async function expandUnversioned(rootPath, dirs, matcher, excluded) {
  const files = new Set();
  const seenDirs = new Set();
  const queue = dirs.slice();
  let guard = 0;
  while (queue.length && guard++ < 200) {
    const batch = queue.splice(0, queue.length).filter((d) => !seenDirs.has(d));
    if (!batch.length) break;
    for (const d of batch) seenDirs.add(d);
    await svn.add(rootPath, batch, { depth: 'empty' });
    for (const d of batch) {
      const st = await svn.status(rootPath, { target: d, depth: 'infinity', showIgnored: true, timeout: 120000 });
      for (const e of st.entries) {
        if (e.path === d || e.item !== 'unversioned') continue;
        const r = matcher.match(e.path, e.isDir);
        if (r && !r.negate) {
          excluded.push({ path: e.path, rule: r.raw });
          continue;
        }
        if (e.isDir) queue.push(e.path);
        else files.add(e.path);
      }
    }
  }
  return { files: Array.from(files).sort(), dirs: Array.from(seenDirs).sort() };
}

async function executeCommit(project, plan, message, opId) {
  const rootPath = project.path;
  const matcher = ignore.compile(ignorePatterns(project));
  const excluded = [];
  // 仅展开用户选中的未版本化目录；自动加入的祖先目录由 svn add --parents 处理。
  const dirsToExpand = plan.expandedDirs.filter((p) => !plan.expandedDirs.some((other) => p !== other && p.startsWith(other + '/')));
  const filesToAdd = plan.toAdd.filter((p) => !isDirAbs(path.join(rootPath, p)));
  let extraFiles = [];
  let expandedDirs = [];
  if (dirsToExpand.length) {
    const ex = await expandUnversioned(rootPath, dirsToExpand, matcher, excluded);
    extraFiles = ex.files;
    expandedDirs = ex.dirs;
  }
  const allAdd = Array.from(new Set(filesToAdd.concat(extraFiles)));
  if (allAdd.length) await svn.add(rootPath, allAdd, {});

  // 展开后一个可提交文件都没有的目录（里面全是被忽略的文件）：撤销加入、不提交，
  // 否则仓库里会凭空多出空目录
  const keep = new Set();
  for (const f of allAdd) {
    const parts = f.split('/');
    for (let i = 1; i < parts.length; i++) keep.add(parts.slice(0, i).join('/'));
  }
  const addedDirs = Array.from(new Set(expandedDirs.concat(plan.toAdd.filter((p) => isDirAbs(path.join(rootPath, p))))));
  const dropped = addedDirs.filter((d) => !keep.has(d) && allAdd.indexOf(d) < 0);
  if (dropped.length) {
    try { await svn.revert(rootPath, dropped); } catch (e) { /* 撤销失败不影响提交 */ }
  }
  const droppedSet = new Set(dropped);
  const targets = Array.from(new Set(plan.targets.concat(expandedDirs, extraFiles))).filter((t) => !droppedSet.has(t)).sort();
  const r = await svn.commit(rootPath, targets, message, { opId, onLine: (line) => send('progress', { opId, line }) });
  return { revision: r.revision, targets, excluded, dropped, output: r.output };
}

/* ------------------------------ 游戏结算 ------------------------------ */

function rewardAction(action, payload) {
  const r = game.applyAction(store.game, action, payload || {});
  store.save();
  return { result: r.result, summary: game.summary(store.game) };
}

function newOpId(prefix) {
  return prefix + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7);
}

/* ------------------------------ IPC 处理器 ------------------------------ */

const HANDLERS = {
  'app:bootstrap': async () => {
    game.touchDay(store.game);
    store.save();
    try { svnVersion = await svn.version(); } catch (e) { svnVersion = ''; }
    if (!svnVersion) throw fail('未找到 svn 命令行', 'ENOSVN', '请先安装：brew install subversion');
    return {
      appName: APP_NAME,
      appVersion: app.getVersion(),
      svnVersion,
      svnBin: svn.resolveBin(),
      platform: process.platform,
      home: os.homedir(),
      projects: store.projects.map(publicProject),
      activeId: store.data.activeId,
      prevId: store.data.prevId,
      settings: store.settings,
      messages: store.data.messages,
      game: game.summary(store.game)
    };
  },

  'projects:list': async () => ({ projects: store.projects.map(publicProject) }),

  'projects:add': async ({ path: absPath }) => addProject(absPath),

  'projects:addMany': async ({ paths }) => {
    const added = [];
    const failed = [];
    for (const p of paths || []) {
      try {
        const r = await addProject(p);
        added.push(r.project);
      } catch (e) {
        failed.push({ path: p, reason: e.message });
      }
    }
    return { added, failed };
  },

  'projects:remove': async ({ id }) => {
    const i = store.projects.findIndex((x) => x.id === id);
    if (i < 0) throw fail('项目不存在', 'ENOPROJ');
    const [p] = store.projects.splice(i, 1);
    if (store.data.activeId === id) store.data.activeId = null;
    if (store.data.prevId === id) store.data.prevId = null;
    store.game.counters.projects = store.projects.length;
    infoCache.delete(id);
    store.save();
    return { removed: p, activeId: store.data.activeId };
  },

  'projects:pin': async ({ id, pinned }) => {
    const p = store.projects.find((x) => x.id === id);
    if (!p) throw fail('项目不存在', 'ENOPROJ');
    p.pinned = !!pinned;
    store.save();
    return { project: publicProject(p) };
  },

  'projects:rename': async ({ id, name }) => {
    const p = store.projects.find((x) => x.id === id);
    if (!p) throw fail('项目不存在', 'ENOPROJ');
    const n = String(name || '').trim();
    if (!n) throw fail('名称不能为空', 'EARG');
    p.name = n.slice(0, 60);
    store.save();
    return { project: publicProject(p) };
  },

  'projects:activate': async ({ id }) => {
    const p = getProject(id);
    if (store.data.activeId !== id) {
      store.data.prevId = store.data.activeId;
      store.data.activeId = id;
    }
    p.lastUsed = Date.now();
    store.save();
    const info = await svn.info(p.path);
    infoCache.set(id, pickInfo(info));
    return { project: publicProject(p), info: pickInfo(info), activeId: store.data.activeId, prevId: store.data.prevId };
  },

  'projects:infos': async () => {
    const list = store.projects.slice();
    const out = [];
    let idx = 0;
    const worker = async () => {
      while (idx < list.length) {
        const p = list[idx++];
        try {
          const info = await svn.info(p.path, { timeout: 20000 });
          infoCache.set(p.id, pickInfo(info));
          out.push({ id: p.id, info: pickInfo(info) });
        } catch (e) {
          out.push({ id: p.id, error: e.message });
        }
      }
    };
    await Promise.all([worker(), worker(), worker(), worker(), worker(), worker()]);
    return { infos: out };
  },

  'projects:badges': async () => {
    const run = ++badgeRun;
    const list = store.projects.slice();
    let idx = 0;
    const worker = async () => {
      while (idx < list.length && run === badgeRun) {
        const p = list[idx++];
        try {
          const st = await svn.status(p.path, { quiet: true, timeout: 30000 });
          ignore.applyToEntries(st.entries, ignorePatterns(p));
          const entries = store.settings.showIgnored
            ? st.entries
            : st.entries.filter((e) => classify.isConflicted(e) || (!e.commitIgnored && classify.groupOf(e) !== 'ignored'));
          const s = classify.summarize(entries);
          send('badge', { id: p.id, changed: s.changed, conflicts: s.conflicted, ok: true });
        } catch (e) {
          send('badge', { id: p.id, changed: 0, conflicts: 0, ok: false, error: e.message });
        }
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    return { done: true };
  },

  'projects:scan': async ({ dir, depth }) => {
    const found = scanDir(dir, depth);
    const selected = path.resolve(dir);
    // 直接扫描工作副本内部的目录时也允许把该目录作为独立项目添加。
    if (!found.some((p) => canonicalPath(p) === canonicalPath(selected))) {
      try {
        const info = await svn.info(selected, { timeout: 15000 });
        if (info.isWorkingCopy && info.kind === 'dir') found.unshift(selected);
      } catch (e) { /* 扫描普通父目录时没有 SVN 元数据 */ }
    }
    const registered = new Set(store.projects.map((p) => canonicalPath(p.path)));
    return {
      dir,
      items: found.map((p) => ({ path: p, name: path.basename(p), added: registered.has(canonicalPath(p)) }))
    };
  },

  'projects:pickFolder': async ({ title, defaultPath }) => {
    const r = await dialog.showOpenDialog(win, {
      title: title || '选择文件夹',
      defaultPath: defaultPath || os.homedir(),
      properties: ['openDirectory', 'createDirectory']
    });
    return { path: r.canceled || !r.filePaths.length ? null : r.filePaths[0] };
  },

  'svn:info': async ({ id }) => {
    const p = getProject(id);
    const info = await svn.info(p.path);
    infoCache.set(p.id, pickInfo(info));
    return { info: pickInfo(info), path: p.path, name: p.name };
  },

  'svn:netCheck': async ({ id, url, path: rel }) => {
    let targetUrl = String(url || '').trim();
    let wcPath = String(rel || '').trim();
    if (!targetUrl && !wcPath && id) {
      const p = getProject(id);
      wcPath = p.path;
    }
    const r = await netcheck.check({ url: targetUrl, path: wcPath });
    return r;
  },

  'svn:status': async ({ id, showIgnored, remote }) => {
    const p = getProject(id);
    const st = await statusFor(p, { showIgnored, remote });
    return { status: st };
  },

  'svn:expandDir': async ({ id, path: rel }) => {
    const p = getProject(id);
    const dir = relTarget(p, rel);
    const abs = path.join(p.path, dir);
    if (!isDirAbs(abs)) throw fail('不是目录：' + dir, 'EARG');
    const matcher = ignore.compile(ignorePatterns(p));
    const out = [];
    const walk = (d, depth) => {
      if (depth > 2 || out.length >= 400) return;
      let ents;
      try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
      for (const x of ents) {
        if (x.name === '.svn' || out.length >= 400) continue;
        const rp = path.posix.join(d === abs ? dir : path.relative(p.path, d).split(path.sep).join('/'), x.name);
        const full = path.join(d, x.name);
        const isDir = x.isDirectory();
        const rule = matcher.match(rp, isDir);
        out.push({ path: rp, isDir, commitIgnored: !!(rule && !rule.negate), ignoreRule: rule ? rule.raw : '' });
        if (isDir && !rule) walk(full, depth + 1);
      }
    };
    walk(abs, 0);
    return { dir, entries: out };
  },

  'svn:update': async ({ id, revision }) => {
    const p = getProject(id);
    const opId = newOpId('update');
    const r = await svn.update(p.path, { revision, opId, onLine: (line) => send('progress', { opId, line }) });
    try { infoCache.set(p.id, pickInfo(await svn.info(p.path))); } catch (e) { /* ignore */ }
    const reward = rewardAction('update', { changed: r.changed.length + r.conflicts.length, note: 'r' + r.revision });
    return { revision: r.revision, conflicts: r.conflicts, changed: r.changed, lines: r.lines, reward };
  },

  'svn:commitPlan': async ({ id, paths, directory }) => {
    const p = getProject(id);
    const plan = await planCommit(p, relTargets(p, paths), directory == null ? null : relTarget(p, directory));
    return { plan };
  },

  'svn:commit': async ({ id, paths, directory, message }) => {
    const p = getProject(id);
    const plan = await planCommit(p, relTargets(p, paths), directory == null ? null : relTarget(p, directory));
    if (!plan.targets.length) {
      throw fail(plan.blocked.length ? '所选内容都不能提交：' + plan.blocked[0].reason : '没有可提交的改动', 'EARG');
    }
    const opId = newOpId('commit');
    const ex = await executeCommit(p, plan, message, opId);
    const msg = String(message).trim();
    store.data.messages = [msg].concat(store.data.messages.filter((m) => m !== msg)).slice(0, 20);
    try { infoCache.set(p.id, pickInfo(await svn.info(p.path))); } catch (e) { /* ignore */ }
    const reward = rewardAction('commit', { files: plan.stats.files, added: plan.stats.added, removed: plan.stats.removed, note: 'r' + ex.revision });
    return { revision: ex.revision, committed: ex.targets, skipped: plan.blocked, excluded: ex.excluded, dropped: ex.dropped, stats: plan.stats, reward };
  },

  'svn:revert': async ({ id, paths, recursive }) => {
    const p = getProject(id);
    const targets = relTargets(p, paths);
    if (!targets.length) throw fail('请选择要还原的路径', 'EARG');
    let output = '';
    if (recursive !== false) {
      output = (await svn.revert(p.path, targets)).output;
    } else {
      // 批量还原只处理已选择的路径。新增、删除等结构性目录需要递归还原，
      // 必须先确认其所有版本化改动都在本次选择范围内。
      const st = await statusFor(p, { showIgnored: true });
      const byPath = new Map(st.entries.map((e) => [e.path, e]));
      const selected = new Set(targets);
      const below = (dir, target) => target !== dir && (dir === '.' || target.startsWith(dir + '/'));
      const recursiveDirs = targets.filter((t) => {
        const e = byPath.get(t);
        if (!e || !['added', 'deleted', 'replaced'].includes(e.item)) return false;
        return e.isDir || st.entries.some((child) => below(t, child.path));
      });
      for (const dir of recursiveDirs) {
        const unchecked = st.entries.find((e) => below(dir, e.path) && classify.canRevert(e) && !selected.has(e.path));
        if (unchecked) throw fail('目录 ' + dir + ' 包含未选中的改动：' + unchecked.path + '。请选择完整目录后还原。', 'EARG');
      }
      const roots = recursiveDirs.filter((t) => !recursiveDirs.some((other) => below(other, t)));
      const exact = targets.filter((t) => !roots.some((dir) => t === dir || below(dir, t)));
      if (roots.length) output += (await svn.revert(p.path, roots)).output;
      if (exact.length) output += (await svn.revert(p.path, exact, { recursive: false })).output;
    }
    const reward = rewardAction('revert', { count: targets.length });
    return { output, reward };
  },

  'svn:add': async ({ id, paths, depth }) => {
    const p = getProject(id);
    const targets = relTargets(p, paths);
    const r = await svn.add(p.path, targets, { depth: depth || undefined });
    const reward = rewardAction('add', { count: targets.length });
    return { output: r.output, reward };
  },

  'svn:delete': async ({ id, paths }) => {
    const p = getProject(id);
    const targets = relTargets(p, paths);
    const local = [];
    const versioned = [];
    for (const t of targets) {
      const abs = path.join(p.path, t);
      const versionedHere = await isVersionedPath(abs, p.path);
      if (existsAbs(abs) && !versionedHere) local.push(abs);
      else versioned.push(t);
    }
    for (const abs of local) fs.rmSync(abs, { recursive: true, force: true });
    let output = '';
    if (versioned.length) output = (await svn.del(p.path, versioned)).output;
    const reward = rewardAction('delete', { count: targets.length });
    return { output, removed: targets, reward };
  },

  'svn:resolve': async ({ id, paths, accept }) => {
    const p = getProject(id);
    const targets = relTargets(p, paths);
    const choice = accept || 'working';
    if (!['working', 'mine-full', 'theirs-full', 'base', 'mine-conflict', 'theirs-conflict'].includes(choice)) throw fail('无效的冲突处理方式', 'EARG');
    if (!targets.length) throw fail('请选择需要处理的冲突', 'EARG');
    const before = await statusFor(p, { showIgnored: true });
    const conflicts = new Map(before.entries.filter(classify.isConflicted).map((e) => [e.path, e]));
    for (const t of targets) {
      const e = conflicts.get(t);
      if (!e) throw fail('此路径已无冲突，请刷新状态：' + t, 'EARG');
      if (e.treeConflicted && choice !== 'working') throw fail('树冲突需要先处理文件或目录结构：' + t, 'EARG');
    }
    let output = '';
    let error = null;
    try { output = (await svn.resolve(p.path, targets, choice)).output; }
    catch (e) { error = e; }
    const after = await statusFor(p, { showIgnored: true });
    const remaining = new Set(after.entries.filter(classify.isConflicted).map((e) => e.path));
    const unresolved = targets.filter((t) => remaining.has(t));
    const resolved = targets.filter((t) => !remaining.has(t));
    if (error && !resolved.length) throw error;
    const reward = resolved.length ? rewardAction('resolve', { count: resolved.length }) : null;
    return { output, resolved, unresolved, warning: error ? error.message : '', reward };
  },

  'svn:cleanup': async ({ id, removeUnversioned, removeIgnored }) => {
    const p = getProject(id);
    const r = await svn.cleanup(p.path, { removeUnversioned, removeIgnored });
    const reward = rewardAction('cleanup', {});
    return { output: r.output, reward };
  },

  'svn:log': async ({ id, limit, revFrom, revTo, path: rel, search, reward }) => {
    const p = getProject(id);
    const r = await svn.log(p.path, {
      limit: limit || store.settings.logLimit,
      revFrom,
      revTo,
      search,
      path: rel ? relTarget(p, rel) : undefined
    });
    // svn log -v 会返回整个版本的改动路径，包括同版本提交到其他目录的文件。
    // 子目录项目仅显示其范围内的路径，同时保留 SVN 返回的版本记录。
    const info = infoCache.get(id) || pickInfo(await svn.info(p.path));
    if (info.wcRoot && canonicalPath(info.wcRoot) !== canonicalPath(p.path)) {
      let base = String(info.relativeUrl || '').replace(/^\^/, '').replace(/\/+$/, '');
      try { base = decodeURIComponent(base); } catch (e) { /* 保留原始路径 */ }
      for (const entry of r.entries) entry.paths = entry.paths.filter((item) => !base || item.path === base || item.path.startsWith(base + '/'));
    }
    const rw = reward === false ? null : rewardAction('logView', {});
    return { entries: r.entries, offline: r.offline, reward: rw };
  },

  'svn:diff': async ({ id, mode, path: rel, paths, rev, rev2, context, force, reward }) => {
    const p = getProject(id);
    const rels = paths && paths.length ? relTargets(p, paths) : rel ? [relTarget(p, rel)] : [];
    const m = mode || 'working';
    const peg = m === 'rev' ? rev : m === 'range' ? rev2 : m === 'rev-working' ? rev : null;
    const r = await svn.diff(p.path, {
      mode: m,
      paths: rels,
      rev,
      rev2,
      peg,
      context: context != null ? context : store.settings.diffContext,
      force: !!force
    });
    const rw = reward === false ? null : rewardAction('diffView', {});
    return { text: r.text, truncated: r.truncated, reward: rw };
  },

  'svn:blame': async ({ id, path: rel, rev, reward }) => {
    const p = getProject(id);
    const target = relTarget(p, rel);
    const r = await svn.blame(target, { cwd: p.path, rev });
    const rw = reward === false ? null : rewardAction('blameView', {});
    return { path: target, lines: r.lines, reward: rw };
  },

  'svn:cat': async ({ id, path: rel, rev }) => {
    const p = getProject(id);
    const r = await svn.cat(relTarget(p, rel), { cwd: p.path, rev });
    return { text: r.text, truncated: r.truncated };
  },

  'svn:ls': async ({ id, path: rel, rev }) => {
    const p = getProject(id);
    const target = rel ? relTarget(p, rel) : '.';
    const r = await svn.ls(target, { cwd: p.path, rev });
    return { path: target, entries: r.entries };
  },

  'svn:proplist': async ({ id, path: rel, recursive }) => {
    const p = getProject(id);
    const target = rel ? relTarget(p, rel) : '.';
    const list = await svn.proplist(target, { cwd: p.path, recursive: !!recursive });
    return { path: target, targets: list };
  },

  'svn:propset': async ({ id, path: rel, name, value }) => {
    const p = getProject(id);
    const target = rel ? relTarget(p, rel) : '.';
    await svn.propset(target, name, String(value == null ? '' : value), { cwd: p.path });
    const reward = name === 'svn:ignore' ? rewardAction('ignoreRule', {}) : null;
    return { ok: true, reward };
  },

  'svn:propdel': async ({ id, path: rel, name }) => {
    const p = getProject(id);
    const target = rel ? relTarget(p, rel) : '.';
    await svn.propdel(target, name, { cwd: p.path });
    return { ok: true };
  },

  'svn:checkout': async ({ url, parent, name, revision }) => {
    const u = String(url || '').trim();
    if (!u) throw fail('请填写仓库地址', 'EARG');
    const dirName = String(name || '').trim() || path.basename(u.replace(/\/+$/, '')) || 'checkout';
    if (!/^[\w.\-\u4e00-\u9fa5]+$/.test(dirName)) throw fail('目录名只能包含字母、数字、点、下划线、连字符和中文', 'EARG');
    const dest = path.join(parent, dirName);
    if (existsAbs(dest)) throw fail('目标目录已存在：' + dest, 'EARG');
    const opId = newOpId('checkout');
    const r = await svn.checkout(u, dest, { revision, opId, onLine: (line) => send('progress', { opId, line }) });
    const added = await addProject(dest);
    const reward = rewardAction('checkout', {});
    return { revision: r.revision, project: added.project, reward };
  },

  'svn:switch': async ({ id, url, revision }) => {
    const p = getProject(id);
    const u = String(url || '').trim();
    if (!u) throw fail('请填写要切换到的地址', 'EARG');
    const opId = newOpId('switch');
    const r = await svn.switchTo(p.path, u, { revision, opId, onLine: (line) => send('progress', { opId, line }) });
    try { infoCache.set(p.id, pickInfo(await svn.info(p.path))); } catch (e) { /* ignore */ }
    return { revision: r.revision, output: r.output };
  },

  'svn:relocate': async ({ id, url }) => {
    const p = getProject(id);
    const r = await svn.relocate(p.path, null, String(url || '').trim());
    try { infoCache.set(p.id, pickInfo(await svn.info(p.path))); } catch (e) { /* ignore */ }
    return { output: r.output };
  },

  'svn:cancel': async ({ opId }) => ({ cancelled: svn.cancel(opId) }),

  'svn:savePatch': async ({ id, mode, path: rel, rev, rev2, context, force, name }) => {
    const p = getProject(id);
    const m = mode || 'working';
    const r = await svn.diff(p.path, {
      mode: m,
      paths: rel ? [relTarget(p, rel)] : [],
      rev,
      rev2,
      peg: m === 'rev' ? rev : m === 'range' ? rev2 : null,
      context: context != null ? context : store.settings.diffContext,
      force: !!force
    });
    const dlg = await dialog.showSaveDialog(win, {
      title: '保存补丁',
      defaultPath: path.join(os.homedir(), name || (p.name + (m === 'working' ? '' : '-r' + (m === 'range' ? rev + '-' + rev2 : rev)) + '.patch')),
      filters: [{ name: 'Patch', extensions: ['patch', 'diff', 'txt'] }]
    });
    if (dlg.canceled || !dlg.filePath) return { saved: false };
    fs.writeFileSync(dlg.filePath, r.text, 'utf8');
    const reward = rewardAction('exportPatch', {});
    return { saved: true, filePath: dlg.filePath, reward };
  },

  'game:action': async ({ action, payload }) => rewardAction(action, payload),
  'game:summary': async () => ({ summary: game.summary(store.game) }),
  'game:claimBonus': async () => {
    const r = game.claimBonus(store.game);
    store.save();
    return { result: r.result, summary: game.summary(store.game) };
  },
  'game:reset': async () => {
    store.resetGame();
    return { summary: game.summary(store.game) };
  },

  'settings:set': async ({ key, value }) => {
    if (!Object.prototype.hasOwnProperty.call(DEFAULT_SETTINGS, key)) throw fail('未知设置项：' + key, 'EARG');
    store.settings[key] = value;
    store.save();
    return { settings: store.settings };
  },

  'ignore:list': async ({ id }) => {
    const p = id ? getProject(id) : null;
    return { global: store.settings.globalIgnore, project: p ? p.ignore : [], help: ignore.HELP };
  },

  'ignore:add': async ({ scope, id, pattern }) => {
    const raw = String(pattern || '').trim();
    const rule = ignore.parseRule(raw);
    if (!rule) throw fail('规则无效：' + raw, 'EARG', '示例：*.log、build/、/config/local.yml');
    const list = scope === 'project' ? getProject(id).ignore : store.settings.globalIgnore;
    if (list.includes(raw)) return { list, added: false };
    list.push(raw);
    store.save();
    const reward = rewardAction('ignoreRule', {});
    return { list, added: true, reward };
  },

  'ignore:remove': async ({ scope, id, pattern }) => {
    const list = scope === 'project' ? getProject(id).ignore : store.settings.globalIgnore;
    const i = list.indexOf(pattern);
    if (i >= 0) list.splice(i, 1);
    store.save();
    return { list };
  },

  'shell:privacy': async ({ pane }) => {
    const panes = {
      localNetwork: 'x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork',
      network: 'x-apple.systempreferences:com.apple.preference.network?Privacy_Network'
    };
    const url = panes[pane] || panes.localNetwork;
    await shell.openExternal(url);
    return { ok: true, url };
  },

  'shell:launchTerminal': async () => {
    // 在终端里启动同一个可执行文件：此时连通性归终端负责，不受 macOS「本地网络」权限限制
    const args = ['-a', 'Terminal', process.execPath];
    if (process.defaultApp && process.argv[1]) args.push(process.argv[1]);
    await new Promise((resolve, reject) => {
      execFile('open', args, (err) => {
        if (err) reject(fail('无法打开终端：' + err.message, 'EAPP'));
        else resolve();
      });
    });
    return { ok: true };
  },

  'shell:open': async ({ path: p }) => {
    const r = await shell.openPath(p);
    return { error: r || '' };
  },
  'shell:reveal': async ({ path: p }) => {
    shell.showItemInFolder(p);
    return { ok: true };
  },
  'shell:external': async ({ url }) => {
    if (!/^https?:\/\//i.test(String(url || ''))) throw fail('只允许打开 http/https 链接', 'EARG');
    await shell.openExternal(url);
    return { ok: true };
  },
  'clipboard:write': async ({ text }) => {
    clipboard.writeText(String(text == null ? '' : text));
    return { ok: true };
  },
  'clipboard:read': async () => ({ text: clipboard.readText() }),
  'terminal:start': async ({ id, projectId, projectName, number, cols, rows }) => {
    const project = projectId ? getProject(projectId) : null;
    return terminals.start({
      id,
      projectId,
      projectName: project ? project.name : (projectName || '本机'),
      number,
      cwd: project ? project.path : os.homedir(),
      cols,
      rows
    });
  },
  'xinliu:syncState': async (payload) => {
    xinliuBridge.updateState(payload);
    return { ok: true };
  },
  'xinliu:pin': async (payload) => {
    return xinliuBridge.pinToXinliu(payload);
  },
  'terminal:write': async ({ id, data }) => {
    terminals.write(id, data);
    return { ok: true };
  },
  'terminal:resize': async ({ id, cols, rows }) => {
    terminals.resize(id, cols, rows);
    return { ok: true };
  },
  'terminal:ack': async ({ id, sequence }) => {
    terminals.acknowledge(id, sequence);
    return { ok: true };
  },
  'terminal:close': async ({ id }) => {
    terminals.close(id);
    return { ok: true };
  },
  'win:title': async ({ title }) => {
    if (win && !win.isDestroyed()) win.setTitle(String(title || APP_NAME));
    return { ok: true };
  }
};

ipcMain.handle('ns', async (_event, name, payload) => {
  const fn = HANDLERS[name];
  if (!fn) return { ok: false, error: { message: '未知的调用：' + name, code: 'ENOHANDLER', hint: '' } };
  try {
    return { ok: true, data: await fn(payload || {}) };
  } catch (e) {
    return { ok: false, error: { message: e && e.message ? e.message : String(e), code: (e && e.code) || 'EAPP', hint: (e && e.hint) || '' } };
  }
});

/* ------------------------------ 菜单 ------------------------------ */

function buildMenu() {
  const item = (label, cmd, accelerator, arg) => ({
    label,
    accelerator,
    click: () => send('menu', { cmd, arg })
  });
  const template = [
    {
      label: APP_NAME,
      submenu: [
        { role: 'about', label: '关于 ' + APP_NAME },
        { type: 'separator' },
        item('设置…', 'open:settings', 'Command+,'),
        { type: 'separator' },
        { role: 'hide', label: '隐藏 ' + APP_NAME },
        { role: 'hideOthers', label: '隐藏其他' },
        { role: 'unhide', label: '显示全部' },
        { type: 'separator' },
        { role: 'quit', label: '退出 ' + APP_NAME }
      ]
    },
    {
      label: '文件',
      submenu: [
        item('添加项目…', 'project:add', 'Command+Shift+O'),
        item('扫描目录中的 SVN 项目…', 'project:scan'),
        item('检出仓库…', 'project:checkout'),
        { type: 'separator' },
        item('提交…', 'svn:commit', 'Command+Return'),
        item('更新', 'svn:update', 'Command+U'),
        item('刷新状态', 'svn:refresh', 'Command+R'),
        { type: 'separator' },
        item('清理工作副本', 'svn:cleanup')
      ]
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' }
      ]
    },
    {
      label: '项目',
      submenu: [
        item('项目地图', 'open:map', 'Command+O'),
        item('快速切换（命令面板）', 'open:palette', 'Command+K'),
        item('上一个项目', 'project:prev', 'Command+0'),
        { type: 'separator' },
        ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => item('切换到第 ' + n + ' 个项目', 'project:index', 'Command+' + n, n))
      ]
    },
    {
      label: '视图',
      submenu: [
        item('状态', 'view:status', 'Command+Shift+1'),
        item('历史', 'view:log', 'Command+Shift+2'),
        item('对比', 'view:diff', 'Command+Shift+3'),
        item('忽略配置', 'view:ignore', 'Command+Shift+4'),
        item('终端', 'view:terminal', 'Command+Shift+T'),
        { type: 'separator' },
        item('任务中心', 'open:quests', 'Command+J'),
        item('连接诊断…', 'open:netcheck'),
        item('折叠/展开项目栏', 'toggle:rail', 'Command+B'),
        { type: 'separator' },
        { role: 'resetZoom', label: '实际大小' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '全屏' },
        { role: 'toggleDevTools', label: '开发者工具' }
      ]
    },
    {
      label: '窗口',
      submenu: [
        { role: 'minimize', label: '最小化' },
        { role: 'zoom', label: '缩放' },
        { role: 'close', label: '关闭' }
      ]
    }
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/* ------------------------------ 窗口 ------------------------------ */

function createWindow() {
  win = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 1000,
    minHeight: 640,
    backgroundColor: '#060913',
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 16, y: 20 },
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false
    }
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.once('ready-to-show', () => {
    if (!IS_SMOKE) win.show();
  });
  win.on('closed', () => {
    terminals.closeAll();
    win = null;
  });
  win.webContents.on('render-process-gone', () => terminals.closeAll());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
}

app.whenReady().then(() => {
  store = new Store(storeFile());
  game.touchDay(store.game);

  // 命令行诊断：NeonSVN --net-check [仓库地址|工作副本路径]
  if (process.argv.includes('--net-check')) {
    const i = process.argv.indexOf('--net-check');
    const arg = process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : '';
    const fallback = (store.projects.find((p) => p.id === store.data.activeId) || store.projects[0] || {}).path || '';
    const target = arg || fallback;
    const isUrl = /^https?:\/\//i.test(target);
    const outIdx = process.argv.indexOf('--net-check-out');
    const outFile = outIdx >= 0 && process.argv[outIdx + 1] ? process.argv[outIdx + 1] : '';
    netcheck.check({ url: isUrl ? target : '', path: isUrl ? '' : target })
      .then((r) => {
        const lines = ['目标: ' + (r.url || target || '(没有可诊断的目标)')];
        for (const s of r.steps) {
          lines.push((s.ok ? '  ✓ ' : '  ✗ ') + s.name + ' — ' + s.detail + (s.hint ? '\n      → ' + s.hint : ''));
        }
        lines.push(r.ok ? '结论: 一切正常' : '结论: 上面有失败的步骤，照着建议处理即可');
        const text = lines.join('\n');
        console.log(text);
        if (outFile) {
          try { fs.writeFileSync(outFile, text, 'utf8'); } catch (e) { console.error('写报告失败', e.message); }
        }
        app.exit(r.ok ? 0 : 1);
      })
      .catch((e) => { console.error(e); app.exit(2); });
    return;
  }

  buildMenu();
  createWindow();
  if (!IS_SMOKE) xinliuBridge.start();
  app.on('activate', () => {
    if (!BrowserWindow.getAllWindows().length) createWindow();
  });
});

app.on('window-all-closed', () => {
  xinliuBridge.stop();
  if (store) store.flush();
  svn.cancelAll();
  app.quit();
});

app.on('before-quit', () => {
  xinliuBridge.stop();
  terminals.closeAll();
  if (store) store.flush();
});

module.exports = {
  getWindow: () => win,
  getStore: () => store,
  HANDLERS
};
