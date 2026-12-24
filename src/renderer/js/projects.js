/*
 * 项目：侧栏（⌘1–9）、项目地图（⌘O）、命令面板（⌘K）、添加/扫描/检出、欢迎页。
 */
(function () {
  'use strict';
  const NS = window.NS;
  const app = NS.app;
  const ui = NS.ui;
  const h = ui.h;
  const state = app.state;

  let railEl = null;
  let listEl = null;
  let searchInput = null;
  let titleEl = null;

  /** 稳定排序：置顶在前，其余保持添加顺序（保证 ⌘1–9 的肌肉记忆）。 */
  function sorted() {
    return state.projects.slice().sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0));
  }

  function badgeEl(p) {
    const b = state.badges[p.id];
    if (!b) return null;
    if (!b.ok) return h('span', { class: 'ri-badge err', title: b.error || '读取失败' }, '!');
    if (b.conflicts) return h('span', { class: 'ri-badge conf', title: b.conflicts + ' 个冲突' }, String(b.changed));
    if (b.changed) return h('span', { class: 'ri-badge', title: b.changed + ' 处改动' }, String(b.changed));
    return h('span', { class: 'ri-badge clean', title: '没有改动' }, '✓');
  }

  function renderRail() {
    if (!listEl) return;
    const all = sorted();
    const q = (searchInput.value || '').trim().toLowerCase();
    const list = all.filter((p) => !q || p.name.toLowerCase().includes(q) || p.path.toLowerCase().includes(q));
    titleEl.textContent = '项目 · ' + all.length;
    ui.fill(listEl, list.map((p) => {
      const idx = all.findIndex((x) => x.id === p.id) + 1;
      return h('div', {
        class: 'rail-item' + (p.id === state.activeId ? ' active' : ''),
        title: p.path,
        onclick: () => app.switchProject(p.id),
        oncontextmenu: (e) => { e.preventDefault(); itemMenu(e, p); }
      },
        h('span', { class: 'ri-key kbd' }, String(idx)),
        p.pinned ? h('span', { class: 'ri-pin' }, ui.icon('pin')) : null,
        h('span', { class: 'ri-name' }, p.name),
        badgeEl(p));
    }), list.length ? null : h('div', { class: 'rail-empty' }, q ? '没有匹配的项目' : '还没有项目，点右上角添加'));
  }

  function buildRail() {
    railEl = document.getElementById('rail');
    titleEl = h('span', { class: 'rail-title' }, '项目');
    searchInput = h('input', { type: 'text', placeholder: '筛选项目…', oninput: renderRail });
    listEl = h('div', { class: 'rail-list' });
    ui.fill(railEl,
      h('div', { class: 'rail-head' },
        titleEl,
        h('button', { class: 'icon-btn', title: '添加项目（⌘⇧O）', onclick: openAdd }, ui.icon('folderplus')),
        h('button', { class: 'icon-btn', title: '扫描目录里的 SVN 项目', onclick: openScan }, ui.icon('search')),
        h('button', { class: 'icon-btn', title: '项目地图（⌘O）', onclick: openMap }, ui.icon('grid'))),
      h('div', { class: 'rail-search' }, ui.icon('search'), searchInput),
      listEl,
      h('div', { class: 'rail-foot' }, h('span', null, '⌘O 地图'), h('span', null, '⌘K 面板'), h('span', null, '⌘0 上一个')));
    renderRail();
  }

  function itemMenu(e, p) {
    ui.menu(e.clientX, e.clientY, [
      { label: '切换到此项目', icon: 'zap', action: () => app.switchProject(p.id) },
      { label: p.pinned ? '取消置顶' : '置顶', icon: 'pin', action: () => togglePin(p) },
      { label: '重命名…', icon: 'file', action: () => rename(p) },
      '-',
      { label: '在访达中显示', icon: 'folder', action: () => app.call('shell:reveal', { path: p.path }).catch(ui.showError) },
      { label: '复制路径', icon: 'copy', action: () => app.call('clipboard:write', { text: p.path }).catch(ui.showError) },
      '-',
      { label: '从列表中移除', icon: 'trash', danger: true, action: () => remove(p) }
    ]);
  }

  async function togglePin(p) {
    try {
      const r = await app.call('projects:pin', { id: p.id, pinned: !p.pinned });
      app.upsertProject(r.project);
    } catch (e) { ui.showError(e); }
  }

  async function rename(p) {
    const name = await app.promptDialog({ title: '重命名项目', label: p.path, value: p.name, okText: '保存' });
    if (!name) return;
    try {
      const r = await app.call('projects:rename', { id: p.id, name });
      app.upsertProject(r.project);
      if (state.project && state.project.id === p.id) {
        state.project = r.project;
        app.renderHud();
      }
    } catch (e) { ui.showError(e); }
  }

  async function remove(p) {
    const ok = await app.confirmDialog({ title: '移除项目', message: '只从 NeonSVN 的列表里移除，磁盘上的工作副本不受影响。', detail: p.path, danger: true, okText: '移除' });
    if (!ok) return;
    try {
      await app.call('projects:remove', { id: p.id });
      app.removeProjectLocal(p.id);
      if (!state.projects.length) showWelcome();
    } catch (e) { ui.showError(e); }
  }

  /* ------------------------------ 项目地图 ------------------------------ */

  function hueOf(name) {
    let x = 0;
    for (let i = 0; i < name.length; i++) x = (x * 31 + name.charCodeAt(i)) % 360;
    return 'hsl(' + x + ', 90%, 62%)';
  }

  function openMap() {
    if (!state.projects.length) {
      showWelcome();
      return;
    }
    if (app.isOverlayOpen('map')) return;
    const grid = h('div', { class: 'map-grid' });
    const search = h('input', { class: 'pal-input', type: 'text', placeholder: '输入项目名筛选 · 方向键选择 · 回车进入 · Esc 关闭' });
    let sel = 0;
    let list = [];

    function render() {
      const all = sorted();
      const q = search.value.trim().toLowerCase();
      list = all.filter((p) => !q || p.name.toLowerCase().includes(q) || p.path.toLowerCase().includes(q));
      if (sel >= list.length) sel = Math.max(0, list.length - 1);
      ui.fill(grid, list.map((p, i) => {
        const info = p.info || {};
        return h('div', {
          class: 'map-card' + (p.id === state.activeId ? ' active' : '') + (i === sel ? ' sel' : ''),
          style: { '--hue': hueOf(p.name) },
          onclick: () => pick(p),
          oncontextmenu: (e) => { e.preventDefault(); itemMenu(e, p); },
          onmouseenter: () => {
            if (sel === i) return;
            sel = i;
            Array.from(grid.children).forEach((c, j) => c.classList.toggle('sel', j === i));
          }
        },
          h('div', { class: 'mc-top' },
            h('span', { class: 'kbd' }, String(all.findIndex((x) => x.id === p.id) + 1)),
            h('div', { class: 'mc-name' }, p.name),
            p.pinned ? ui.icon('pin') : null),
          h('div', { class: 'mc-url' }, info.relativeUrl || info.url || '—'),
          h('div', { class: 'mc-path' }, p.path),
          h('div', { class: 'mc-meta' },
            h('span', { class: 'rev' }, info.revision != null ? 'r' + info.revision : '—'),
            info.author ? h('span', null, info.author) : null,
            h('span', { class: 'grow' }),
            badgeEl(p)));
      }), list.length ? null : h('div', { class: 'rail-empty' }, '没有匹配的项目'));
      const cur = grid.children[sel];
      if (cur && cur.scrollIntoView) cur.scrollIntoView({ block: 'nearest' });
    }

    function pick(p) {
      app.closeOverlay('map');
      if (p.id !== state.activeId) app.switchProject(p.id);
    }

    app.openOverlay({
      id: 'map',
      title: '项目地图',
      icon: 'grid',
      cls: 'xwide',
      headExtra: h('span', { class: 'muted' }, '⌘1–9 直接切换 · 右键更多操作'),
      body: h('div', null, search, h('div', { style: { height: '12px' } }), grid,
        h('div', { class: 'map-actions' },
          h('button', { class: 'btn', onclick: () => { app.closeOverlay('map'); openAdd(); } }, ui.icon('folderplus'), '添加项目'),
          h('button', { class: 'btn', onclick: () => { app.closeOverlay('map'); openScan(); } }, ui.icon('search'), '扫描目录'),
          h('button', { class: 'btn', onclick: () => { app.closeOverlay('map'); openCheckout(); } }, ui.icon('download'), '检出仓库'))),
      onKey: (e) => {
        if (e.key === 'ArrowRight' || e.key === 'ArrowDown') { sel = Math.min(list.length - 1, sel + 1); render(); return true; }
        if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') { sel = Math.max(0, sel - 1); render(); return true; }
        if (e.key === 'Enter') { if (list[sel]) pick(list[sel]); return true; }
        return false;
      }
    });
    search.addEventListener('input', () => { sel = 0; render(); });
    render();
    app.call('projects:infos').then((r) => {
      r.infos.forEach((x) => {
        const p = app.projectById(x.id);
        if (p && x.info) p.info = x.info;
      });
      render();
    }).catch(() => {});
    setTimeout(() => search.focus(), 30);
  }

  /* ------------------------------ 命令面板 ------------------------------ */

  function commands() {
    const p = state.project;
    const list = [
      { kind: '项目', label: '项目地图', hint: '⌘O', run: openMap },
      { kind: '项目', label: '上一个项目', hint: '⌘0', run: () => app.switchToPrev() },
      { kind: '项目', label: '添加项目…', run: openAdd },
      { kind: '项目', label: '扫描目录里的 SVN 项目…', run: openScan },
      { kind: '项目', label: '检出仓库…', run: openCheckout }
    ];
    list.push({ kind: '视图', label: '终端', hint: '⌘⇧T', run: () => app.setView('terminal') });
    if (p) {
      list.push({ kind: '操作', label: '提交…', hint: '⌘↵', run: () => NS.commit && NS.commit.open() });
      list.push({ kind: '操作', label: '更新', hint: '⌘U', run: () => app.updateProject() });
      list.push({ kind: '操作', label: '刷新状态', hint: '⌘R', run: () => app.refreshStatus() });
      list.push({ kind: '操作', label: '检查远端更新', run: () => app.refreshStatus({ remote: true }) });
      list.push({ kind: '操作', label: '清理工作副本', run: () => app.cleanupProject() });
      list.push({ kind: '视图', label: '状态', hint: '⌘⇧1', run: () => app.setView('status') });
      list.push({ kind: '视图', label: '历史', hint: '⌘⇧2', run: () => app.setView('log') });
      list.push({ kind: '视图', label: '对比', hint: '⌘⇧3', run: () => app.setView('diff') });
      list.push({ kind: '视图', label: '忽略配置', hint: '⌘⇧4', run: () => app.setView('ignore') });
      list.push({ kind: '视图', label: '任务中心', hint: '⌘J', run: () => NS.quests && NS.quests.open() });
      list.push({ kind: '视图', label: '设置', hint: '⌘,', run: () => app.openSettings() });
    }
    list.push({ kind: '音乐', label: state.settings.music ? '关闭背景音乐' : '开启背景音乐', hint: 'M', run: () => app.toggleMusic() });
    return list;
  }

  function openPalette() {
    if (app.isOverlayOpen('palette')) return;
    const input = h('input', { class: 'pal-input', type: 'text', placeholder: '搜索项目或命令…' });
    const listEl = h('div', { class: 'pal-list' });
    let items = [];
    let sel = 0;

    function render() {
      const q = input.value.trim();
      const projs = sorted().map((p) => ({ kind: '切换', label: p.name, hint: p.info && p.info.revision != null ? 'r' + p.info.revision : '', run: () => app.switchProject(p.id), hay: p.name + ' ' + p.path }));
      const cmds = commands().map((c) => Object.assign({ hay: c.kind + ' ' + c.label }, c));
      items = projs.concat(cmds)
        .map((it) => ({ it, s: ui.fuzzy(q, it.hay) }))
        .filter((x) => x.s > 0)
        .sort((a, b) => b.s - a.s)
        .slice(0, 40)
        .map((x) => x.it);
      if (sel >= items.length) sel = Math.max(0, items.length - 1);
      ui.fill(listEl, items.map((it, i) => h('div', {
        class: 'pal-item' + (i === sel ? ' active' : ''),
        onmouseenter: () => {
          sel = i;
          Array.from(listEl.children).forEach((c, j) => c.classList.toggle('active', j === i));
        },
        onclick: () => { app.closeOverlay('palette'); it.run(); }
      }, h('span', { class: 'pal-kind' }, it.kind), h('span', { class: 'nowrap' }, it.label), it.hint ? h('span', { class: 'hint' }, it.hint) : null)),
      items.length ? null : h('div', { class: 'rail-empty' }, '没有匹配项'));
    }

    app.openOverlay({
      id: 'palette',
      title: '快速切换',
      icon: 'zap',
      body: h('div', null, input, listEl),
      onKey: (e) => {
        if (e.key === 'ArrowDown') { sel = Math.min(items.length - 1, sel + 1); render(); return true; }
        if (e.key === 'ArrowUp') { sel = Math.max(0, sel - 1); render(); return true; }
        if (e.key === 'Enter') {
          const it = items[sel];
          if (it) { app.closeOverlay('palette'); it.run(); }
          return true;
        }
        return false;
      }
    });
    input.addEventListener('input', () => { sel = 0; render(); });
    render();
    setTimeout(() => input.focus(), 30);
  }

  /* ------------------------------ 添加 / 扫描 / 检出 ------------------------------ */

  async function addPaths(paths) {
    if (!paths.length) return null;
    app.busy('添加项目…');
    try {
      const r = await app.call('projects:addMany', { paths });
      r.added.forEach(app.upsertProject);
      renderRail();
      r.failed.forEach((f) => ui.toast(f.reason, { kind: 'err', sub: f.path }));
      if (r.added.length) {
        ui.toast('已添加 ' + r.added.length + ' 个项目', { kind: 'ok', icon: '📦' });
        if (r.added.length === 1 || !state.project) app.switchProject(r.added[0].id, { silent: r.added.length === 1 });
      }
      return r;
    } catch (e) {
      ui.showError(e);
      return null;
    } finally {
      app.idle();
    }
  }

  async function openAdd() {
    try {
      const r = await app.call('projects:pickFolder', {
        title: '选择要管理的 SVN 项目目录（允许工作副本子目录）',
        defaultPath: state.project ? state.project.path : state.home
      });
      if (r.path) await addPaths([r.path]);
    } catch (e) { ui.showError(e); }
  }

  async function openScan() {
    let picked;
    try {
      picked = await app.call('projects:pickFolder', { title: '选择要扫描的目录', defaultPath: state.home + '/code' });
    } catch (e) { ui.showError(e); return; }
    if (!picked.path) return;
    app.busy('扫描 ' + picked.path + ' …');
    let r;
    try {
      r = await app.call('projects:scan', { dir: picked.path, depth: 4 });
    } catch (e) { ui.showError(e); return; } finally { app.idle(); }

    const chosen = new Set();
    const listEl = h('div', { class: 'scan-list' });
    const countEl = h('span', { class: 'muted grow' });
    const addBtn = h('button', { class: 'btn primary', onclick: async () => {
      const paths = Array.from(chosen);
      app.closeOverlay('scan');
      await addPaths(paths);
    } }, ui.icon('plus'), '添加所选');
    const update = () => {
      countEl.textContent = '找到 ' + r.items.length + ' 个项目目录，已选 ' + chosen.size + ' 个';
      addBtn.disabled = !chosen.size;
    };
    r.items.forEach((it) => {
      const cb = h('input', { type: 'checkbox', disabled: it.added });
      const row = h('div', { class: 'scan-item' + (it.added ? ' added' : ''), onclick: () => {
        if (it.added) return;
        if (chosen.has(it.path)) chosen.delete(it.path);
        else chosen.add(it.path);
        cb.checked = chosen.has(it.path);
        update();
      } },
        cb,
        h('div', { style: { minWidth: '0' } }, h('div', { class: 'nowrap' }, it.name), h('div', { class: 'p' }, it.path)),
        it.added ? h('span', { class: 'tag' }, '已添加') : null);
      cb.addEventListener('click', (e) => e.stopPropagation());
      cb.addEventListener('change', () => {
        if (cb.checked) chosen.add(it.path);
        else chosen.delete(it.path);
        update();
      });
      listEl.appendChild(row);
    });
    if (!r.items.length) listEl.appendChild(h('div', { class: 'rail-empty' }, '这个目录（4 层以内）没有找到 SVN 项目目录'));
    update();
    app.openOverlay({
      id: 'scan',
      title: '扫描到的 SVN 项目',
      icon: 'search',
      cls: 'wide',
      body: h('div', null, h('div', { class: 'muted mono nowrap' }, picked.path), listEl),
      foot: [countEl, h('button', { class: 'btn', onclick: () => app.closeOverlay('scan') }, '取消'), addBtn]
    });
  }

  function openCheckout() {
    if (app.isOverlayOpen('checkout')) return;
    const row = (label, input) => h('div', { class: 'form-row' }, h('label', null, label), h('div', { class: 'field' }, input));
    const url = h('input', { type: 'text', placeholder: 'https://svn.example.com/repo/trunk' });
    const parent = h('input', { type: 'text', placeholder: '存放目录', value: state.home + '/code' });
    const name = h('input', { type: 'text', placeholder: '留空则取地址末段' });
    const rev = h('input', { type: 'text', placeholder: '留空取最新' });
    const progText = h('span', { class: 'nowrap' }, '正在检出…');
    const prog = h('div', { class: 'cm-progress', hidden: true }, h('span', { class: 'spinner' }), progText);
    const off = app.on('progress', (m) => { if (!prog.hidden && m.line) progText.textContent = m.line; });
    const submit = h('button', { class: 'btn primary', onclick: async () => {
      if (!url.value.trim()) { ui.toast('请填写仓库地址', { kind: 'err' }); url.focus(); return; }
      if (!parent.value.trim()) { ui.toast('请填写存放目录', { kind: 'err' }); parent.focus(); return; }
      submit.disabled = true;
      prog.hidden = false;
      try {
        const r = await app.call('svn:checkout', {
          url: url.value.trim(),
          parent: parent.value.trim(),
          name: name.value.trim(),
          revision: rev.value.trim() ? Number(rev.value.trim()) : undefined
        });
        app.upsertProject(r.project);
        app.playReward(r.reward);
        app.closeOverlay('checkout');
        ui.toast('检出完成：' + r.project.name + '（r' + r.revision + '）', { kind: 'ok', icon: '🧭' });
        app.switchProject(r.project.id, { silent: true });
      } catch (e) {
        ui.showError(e);
      } finally {
        submit.disabled = false;
        prog.hidden = true;
      }
    } }, ui.icon('download'), '检出');
    app.openOverlay({
      id: 'checkout',
      title: '检出仓库',
      icon: 'download',
      body: h('div', null, row('仓库地址', url), row('存放目录', parent), row('目录名', name), row('版本号', rev), prog),
      foot: [h('span', { class: 'grow' }), h('button', { class: 'btn', onclick: () => app.closeOverlay('checkout') }, '取消'), submit],
      onClose: () => { off(); }
    });
    setTimeout(() => url.focus(), 30);
  }

  function showWelcome() {
    if (app.isOverlayOpen('welcome')) return;
    app.openOverlay({
      id: 'welcome',
      title: '欢迎来到 NeonSVN',
      icon: 'zap',
      body: h('div', { class: 'welcome' },
        h('h2', null, '把 SVN 变成一场游戏'),
        h('p', null, '快速切换项目 · 提交忽略清单 · 历史时间线 · 版本对比 · 经验 / 连击 / 每日任务 / 成就'),
        h('div', { class: 'actions' },
          h('button', { class: 'btn primary', onclick: () => { app.closeOverlay('welcome'); openAdd(); } }, ui.icon('folderplus'), '添加项目'),
          h('button', { class: 'btn', onclick: () => { app.closeOverlay('welcome'); openScan(); } }, ui.icon('search'), '扫描目录'),
          h('button', { class: 'btn', onclick: () => { app.closeOverlay('welcome'); openCheckout(); } }, ui.icon('download'), '检出仓库')),
        h('div', { class: 'faint', style: { marginTop: '18px', fontSize: '12px' } }, '也可以直接把工作副本文件夹拖进窗口'))
    });
  }

  app.on('projects', (list) => {
    renderRail();
    // 已经有项目了（拖拽添加、扫描添加、命令调用等），欢迎浮层就不该继续盖在上面
    if (list && list.length && app.isOverlayOpen('welcome')) app.closeOverlay('welcome');
  });
  app.on('badge', renderRail);
  app.on('project', renderRail);
  buildRail();

  NS.projects = { sorted, renderRail, openMap, openPalette, openAdd, openScan, openCheckout, showWelcome, addPaths };
})();
