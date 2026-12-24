/*
 * 历史视图：版本时间线、版本详情、改动路径、区间选择（Shift+点击）对比。
 */
(function () {
  'use strict';
  const NS = window.NS;
  const app = NS.app;
  const ui = NS.ui;
  const h = ui.h;
  const state = app.state;

  const MAX_PATHS = 400;

  let root = null;
  let toolbarEl = null;
  let listEl = null;
  let detailEl = null;

  let entries = [];
  let selRev = null;
  let range = null; // { from, to }
  let pathFilter = '';
  let search = '';
  let offline = false;
  let loading = false;
  let exhausted = false;
  let loadedKey = '';
  let offlineNotified = false;
  let dirty = true;
  let seq = 0;

  /* ------------------------------ 路径映射 ------------------------------ */

  /** 当前项目目录在仓库里的位置，例如 ^/trunk → /trunk。 */
  function repoBase() {
    const info = state.info || (state.project && state.project.info) || {};
    let rel = String(info.relativeUrl || '').replace(/^\^/, '');
    try { rel = decodeURIComponent(rel); } catch (e) { /* 保留原始路径 */ }
    if (rel === '/') rel = '';
    return rel.replace(/\/+$/, '');
  }

  /** 仓库绝对路径 → 项目相对路径；不在项目里返回 ''。 */
  function toRel(p) {
    const base = repoBase();
    const s = String(p || '');
    if (!base) return s.replace(/^\/+/, '') || '.';
    if (s === base) return '.';
    return s.indexOf(base + '/') === 0 ? s.slice(base.length + 1) : '';
  }

  function key() {
    return [state.project ? state.project.id : '', pathFilter, search, state.settings.logLimit].join('|');
  }

  /* ------------------------------ 加载 ------------------------------ */

  async function load(opts) {
    opts = opts || {};
    if (!state.project) { entries = []; render(); return; }
    const id = state.project.id;
    const my = ++seq;
    loading = true;
    if (!opts.append) {
      entries = [];
      selRev = null;
      range = null;
      exhausted = false;
    }
    render();
    try {
      const payload = {
        id,
        limit: state.settings.logLimit,
        path: pathFilter || undefined,
        search: search || undefined,
        reward: opts.reward === false ? false : true
      };
      if (opts.append && entries.length) payload.revTo = entries[entries.length - 1].revision - 1;
      const r = await app.call('svn:log', payload);
      if (my !== seq) return;
      offline = !!r.offline;
      if (offline && !offlineNotified) {
        offlineNotified = true;
        ui.toast('连不上仓库，先显示本地已同步的历史', {
          kind: 'err',
          icon: '🔌',
          sub: '如果是局域网地址：系统设置 → 隐私与安全性 → 本地网络，允许 NeonSVN；也可以点状态栏的云图标做连接诊断',
          ms: 9000
        });
      }
      entries = opts.append ? entries.concat(r.entries) : r.entries;
      if (r.entries.length < state.settings.logLimit) exhausted = true;
      if (selRev == null && entries.length) selRev = entries[0].revision;
      loadedKey = key();
      dirty = false;
      if (r.reward) app.playReward(r.reward);
    } catch (e) {
      if (my !== seq) return;
      ui.showError(e);
      app.setStatus(e.message, true);
    } finally {
      if (my === seq) { loading = false; render(); }
    }
  }

  function showPath(path) {
    pathFilter = path || '';
    dirty = true;
    if (state.view !== 'log') app.setView('log');
    else load({});
  }

  function refresh() {
    dirty = true;
    load({});
  }

  /* ------------------------------ 渲染：工具栏 ------------------------------ */

  function renderToolbar() {
    if (!toolbarEl) return;
    const searchInput = h('input', {
      type: 'text',
      value: search,
      placeholder: '搜索提交说明 / 作者（回车）',
      onkeydown: (e) => {
        if (e.key !== 'Enter') return;
        e.preventDefault();
        search = searchInput.value.trim();
        dirty = true;
        load({});
      }
    });
    ui.fill(toolbarEl,
      h('span', { class: 'view-title' }, 'HISTORY'),
      h('button', { class: 'btn', onclick: refresh }, ui.icon('refresh'), '刷新'),
      pathFilter
        ? h('span', { class: 'chip on', title: '只看这个路径的历史' }, ui.icon('file'), h('span', { class: 'mono' }, pathFilter),
          h('button', { class: 'icon-btn', style: { width: '18px', height: '18px' }, title: '清除路径筛选', onclick: () => { pathFilter = ''; dirty = true; load({}); } }, ui.icon('close')))
        : h('span', { class: 'chip', title: '在状态列表里右键任意文件 →「查看此路径的历史」可以只看单个文件' }, ui.icon('folder'), '整个项目'),
      offline ? h('span', { class: 'chip conf on', title: '连不上仓库，只显示本地已同步的历史。局域网地址请检查 macOS 的「本地网络」权限' }, ui.icon('cloud'), '离线') : null,
      h('span', { class: 'grow' }),
      h('span', { class: 'faint nowrap' }, 'Shift+点击两个版本 = 区间对比'),
      h('div', { class: 'field', style: { width: '240px' } }, ui.icon('search'), searchInput));
  }

  /* ------------------------------ 渲染：列表 ------------------------------ */

  function itemMenu(ev, e) {
    ui.menu(ev.clientX, ev.clientY, [
      { label: '查看此版本的改动', icon: 'diff', action: () => NS.diff && NS.diff.openRev(e.revision) },
      { label: '与工作副本对比', icon: 'zap', action: () => NS.diff && NS.diff.openRevWorking(e.revision) },
      { label: '导出补丁…', icon: 'save', action: () => savePatch(e.revision) },
      '-',
      { label: '复制版本号', icon: 'copy', action: () => app.call('clipboard:write', { text: 'r' + e.revision }).catch(ui.showError) },
      { label: '复制提交说明', icon: 'copy', action: () => app.call('clipboard:write', { text: e.msg || '' }).catch(ui.showError) }
    ]);
  }

  function renderList() {
    if (!listEl) return;
    if (!state.project) {
      ui.fill(listEl, h('div', { class: 'empty' }, h('div', { class: 'empty-ico' }, '🧭'), h('div', null, '还没有选择项目')));
      return;
    }
    const nodes = entries.map((e, i) => {
      const inRange = range && e.revision <= range.from && e.revision >= range.to;
      return h('div', {
        class: 'log-item' + (e.revision === selRev && !range ? ' active' : '') + (inRange ? ' range' : ''),
        style: { animationDelay: Math.min(i, 25) * 10 + 'ms' },
        onclick: (ev) => select(e.revision, ev.shiftKey),
        oncontextmenu: (ev) => { ev.preventDefault(); itemMenu(ev, e); }
      },
        h('div', { class: 'li-head' },
          h('span', { class: 'li-rev' }, 'r' + e.revision),
          h('span', { class: 'li-author' }, e.author || '—'),
          h('span', { class: 'li-date', title: ui.fmtDate(e.date) }, ui.fmtAgo(e.date))),
        h('div', { class: 'li-msg' }, e.msg || '（没有提交说明）'),
        h('div', { class: 'li-count' }, e.paths.length + ' 个路径'));
    });
    ui.fill(listEl,
      nodes,
      loading ? h('div', { class: 'empty', style: { padding: '20px' } }, h('span', { class: 'spinner' }), h('div', null, '正在读取历史…')) : null,
      !loading && !entries.length ? h('div', { class: 'empty' }, h('div', { class: 'empty-ico' }, '🏺'), h('div', { class: 'empty-title' }, '没有历史记录'), search || pathFilter ? h('button', { class: 'btn sm', onclick: () => { search = ''; pathFilter = ''; dirty = true; load({}); } }, '清除筛选') : null) : null,
      !loading && entries.length && !exhausted
        ? h('button', { class: 'btn sm log-more', onclick: () => load({ append: true, reward: false }) }, '加载更早的版本')
        : null);
  }

  /* ------------------------------ 渲染：详情 ------------------------------ */

  async function savePatch(rev) {
    try {
      const r = await app.call('svn:savePatch', { id: state.project.id, mode: 'rev', rev, name: state.project.name + '-r' + rev + '.patch' });
      if (r.saved) {
        ui.toast('补丁已保存', { kind: 'ok', icon: '🩹', sub: r.filePath });
        if (r.reward) app.playReward(r.reward);
      }
    } catch (e) { ui.showError(e); }
  }

  function pathRow(e, p) {
    const rel = toRel(p.path);
    return h('div', {
      class: 'ld-path',
      title: rel ? '点击只看这个路径的历史' : '这个路径不在当前工作副本里',
      onclick: () => {
        if (!rel) { ui.toast('这个路径不在当前工作副本里', { kind: 'info' }); return; }
        showPath(rel);
      }
    },
      h('span', { class: 'act act-' + (p.action || 'M') }, p.action || 'M'),
      ui.icon(p.kind === 'dir' ? 'folder' : 'file'),
      h('span', { class: 'grow nowrap' }, p.path),
      p.from ? h('span', { class: 'from nowrap' }, '← ' + p.from + (p.fromRev ? '@' + p.fromRev : '')) : null,
      rel
        ? h('button', { class: 'icon-btn', style: { width: '24px', height: '24px' }, title: '查看这个文件在此版本的改动', onclick: (ev) => { ev.stopPropagation(); if (NS.diff) NS.diff.openRev(e.revision, rel); } }, ui.icon('diff'))
        : null);
  }

  function renderDetail() {
    if (!detailEl) return;
    if (range) {
      ui.fill(detailEl,
        h('div', { class: 'ld-head' },
          h('span', { class: 'ld-rev' }, 'r' + range.from + ' ↔ r' + range.to),
          h('span', { class: 'ld-meta' }, '区间对比')),
        h('div', { class: 'ld-actions' },
          h('button', { class: 'btn primary', onclick: () => NS.diff && NS.diff.openRange(range.to, range.from) }, ui.icon('diff'), '对比 r' + range.to + ' → r' + range.from),
          h('button', { class: 'btn', onclick: () => { range = null; render(); } }, '取消区间')),
        h('div', { class: 'ld-msg' }, '区间对比会显示 r' + range.to + ' 到 r' + range.from + ' 之间的全部改动。'));
      return;
    }
    const e = entries.find((x) => x.revision === selRev);
    if (!e) {
      ui.fill(detailEl, h('div', { class: 'empty' }, h('div', { class: 'empty-ico' }, '📜'), h('div', null, loading ? '正在读取历史…' : '在左边选一个版本')));
      return;
    }
    const paths = e.paths.slice(0, MAX_PATHS);
    ui.fill(detailEl,
      h('div', { class: 'ld-head' },
        h('span', { class: 'ld-rev' }, 'r' + e.revision),
        h('span', { class: 'ld-meta' }, (e.author || '—') + ' · ' + ui.fmtDate(e.date) + ' · ' + ui.fmtAgo(e.date))),
      h('div', { class: 'ld-actions' },
        h('button', { class: 'btn primary', onclick: () => NS.diff && NS.diff.openRev(e.revision) }, ui.icon('diff'), '此版本改动'),
        h('button', { class: 'btn', onclick: () => NS.diff && NS.diff.openRevWorking(e.revision) }, ui.icon('zap'), '与工作副本对比'),
        h('button', { class: 'btn', onclick: () => savePatch(e.revision) }, ui.icon('save'), '导出补丁'),
        h('button', { class: 'btn', onclick: () => app.call('clipboard:write', { text: 'r' + e.revision }).then(() => ui.toast('已复制 r' + e.revision)).catch(ui.showError) }, ui.icon('copy'), '复制版本号')),
      h('div', { class: 'ld-msg' }, e.msg || '（没有提交说明）'),
      h('div', { class: 'cm-sec' }, '改动路径 · ' + e.paths.length),
      h('div', { class: 'ld-paths' }, paths.map((p) => pathRow(e, p))),
      e.paths.length > MAX_PATHS ? h('div', { class: 'st-foot' }, '路径太多，只显示前 ' + MAX_PATHS + ' 条。') : null);
  }

  function select(rev, shift) {
    if (shift && selRev != null && selRev !== rev) {
      range = { from: Math.max(selRev, rev), to: Math.min(selRev, rev) };
    } else {
      range = null;
      selRev = rev;
    }
    if (NS.audio) NS.audio.sfx('tick');
    render();
  }

  function render() {
    if (!root) return;
    renderToolbar();
    renderList();
    renderDetail();
  }

  /* ------------------------------ 生命周期 ------------------------------ */

  function init(el) {
    root = el;
    toolbarEl = h('div', { class: 'view-toolbar' });
    listEl = h('div', { class: 'log-list' });
    detailEl = h('div', { class: 'log-right' });
    ui.fill(root,
      toolbarEl,
      h('div', { class: 'log-wrap', style: { flex: '1 1 auto', minHeight: '0' } },
        h('div', { class: 'log-left' }, listEl),
        detailEl));
    render();
  }

  function show() {
    if (dirty || key() !== loadedKey) load({});
    else render();
  }

  app.on('project', () => {
    entries = [];
    selRev = null;
    range = null;
    pathFilter = '';
    search = '';
    offline = false;
    exhausted = false;
    loadedKey = '';
    dirty = true;
    render();
    if (state.view === 'log' && state.project) load({ reward: false });
  });
  app.on('terminal-leave', () => { dirty = true; });

  app.on('key', (e) => {
    if (state.view !== 'log' || app.topOverlay() || state.busy || !entries.length) return;
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const idx = entries.findIndex((x) => x.revision === selRev);
    const next = e.key === 'ArrowDown' ? Math.min(entries.length - 1, idx + 1) : Math.max(0, idx <= 0 ? 0 : idx - 1);
    if (next === idx) return;
    range = null;
    selRev = entries[next].revision;
    render();
    const el = listEl.querySelector('.log-item.active');
    if (el && el.scrollIntoView) el.scrollIntoView({ block: 'nearest' });
    e.preventDefault();
  });

  NS.views = NS.views || {};
  NS.views.log = { init, show };
  NS.log = { showPath, load, refresh, toRel };
})();
