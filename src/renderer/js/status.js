/*
 * 状态视图：工作副本改动目录树（多选 / 筛选 / 右键操作 / 键盘导航）。
 */
(function () {
  'use strict';
  const NS = window.NS;
  const app = NS.app;
  const ui = NS.ui;
  const h = ui.h;
  const C = NS.classify;
  const state = app.state;

  const MAX_ROWS = 3000;
  const SEL_GROUPS = ['modified', 'added', 'deleted', 'props', 'unversioned'];

  let root = null;
  let chipsEl = null;
  let bodyEl = null;
  let searchInput = null;
  let commitCountEl = null;
  let ignoredChip = null;
  let revertBtn = null;
  let resolveBtn = null;

  const sel = new Set();
  const collapsed = new Set();
  const expanded = new Map(); // 展开的未版本化目录子项
  const loadedDirs = new Set();
  let focusPath = null;
  let filter = 'all';
  let query = '';
  let rows = [];
  let filteredRows = [];
  let lastPaths = null;
  let lastCommittable = new Set();
  let lastProjectId = null;

  function groupOf(e) { return e.group || C.groupOf(e); }
  function selectable(e) { return !e.commitIgnored && SEL_GROUPS.indexOf(groupOf(e)) >= 0; }
  function isIgnored(e) { return !C.isConflicted(e) && (e.commitIgnored || groupOf(e) === 'ignored'); }
  function canDiff(e) { return ['modified', 'added', 'deleted', 'props', 'conflicted'].indexOf(groupOf(e)) >= 0 && !e.isDir; }
  function entries() { return state.status ? state.status.entries.filter((e) => !e.artifactOf) : []; }
  function allRows() {
    const current = entries();
    const known = new Set(current.map((e) => e.path));
    return current.concat(Array.from(expanded.values()).filter((e) => !known.has(e.path)));
  }

  function selection() { return Array.from(sel); }
  function selectedRevertPaths() { return entries().filter((e) => sel.has(e.path) && C.canRevert(e)).map((e) => e.path); }
  function directoryEntries(dir) { return entries().filter((e) => dir === '.' || e.path === dir || e.path.startsWith(dir + '/')); }

  function candidates(row) {
    return (row.node ? row.node.entries : [row.entry]).filter(selectable);
  }

  function setSelected(e, on) {
    if (on) sel.add(e.path);
    else {
      sel.delete(e.path);
      // 取消一个子项时同时取消已勾选的祖先目录，防止提交计划重新展开该子项。
      const parts = e.path.split('/');
      for (let i = 1; i < parts.length; i++) sel.delete(parts.slice(0, i).join('/'));
      sel.delete('.');
    }
  }

  function toggle(path, on, shift) {
    const order = rows.map((e) => e.path);
    if (shift && focusPath && order.indexOf(focusPath) >= 0 && order.indexOf(path) >= 0) {
      const a = order.indexOf(focusPath);
      const b = order.indexOf(path);
      for (let i = Math.min(a, b); i <= Math.max(a, b); i++) {
        candidates(rows[i]).forEach((e) => setSelected(e, on));
      }
    } else {
      const row = rows.find((r) => r.path === path);
      if (row) candidates(row).forEach((e) => setSelected(e, on));
    }
    focusPath = path;
    render();
  }

  function selectAll(on) {
    filteredRows.forEach((e) => {
      if (on && selectable(e)) setSelected(e, true);
      if (!on) setSelected(e, false);
    });
    render();
  }

  /* ------------------------------ 忽略规则快捷操作 ------------------------------ */

  async function addIgnore(pattern, scope) {
    try {
      const r = await app.call('ignore:add', { scope: scope || 'project', id: state.project.id, pattern });
      if (r.reward) app.playReward(r.reward);
      ui.toast('已加入提交忽略清单：' + pattern, { kind: 'ok', icon: '🙈' });
      app.emit('ignore-changed');
      await app.refreshStatus({ quiet: true, noReward: true });
    } catch (e) { ui.showError(e); }
  }

  async function removeIgnore(pattern) {
    try {
      await app.call('ignore:remove', { scope: 'project', id: state.project.id, pattern });
      ui.toast('已从清单移除：' + pattern, { kind: 'info', icon: '👁️' });
      app.emit('ignore-changed');
      await app.refreshStatus({ quiet: true, noReward: true });
    } catch (e) { ui.showError(e); }
  }

  async function addSvnIgnore(e) {
    const parts = e.path.split('/');
    const base = parts.pop();
    const dir = parts.length ? parts.join('/') : '.';
    // SVN 匹配的是父目录下的子项名称，目录名也不能带尾部斜杠。
    const pattern = base;
    try {
      const r = await app.call('svn:proplist', { id: state.project.id, path: dir });
      const t = r.targets.find((x) => x.path === dir || x.path === r.path) || r.targets[0];
      const cur = (t && t.props['svn:ignore']) || '';
      const oldLines = cur.split('\n').filter((x) => x.length);
      const lines = oldLines.filter((x) => !e.isDir || x !== base + '/');
      if (lines.includes(pattern) && lines.length === oldLines.length) { ui.toast('svn:ignore 里已经有这条规则', { kind: 'info' }); return; }
      if (!lines.includes(pattern)) lines.push(pattern);
      const w = await app.call('svn:propset', { id: state.project.id, path: dir, name: 'svn:ignore', value: lines.join('\n') + '\n' });
      if (w.reward) app.playReward(w.reward);
      ui.toast('已写入 ' + dir + ' 的 svn:ignore：' + pattern, { kind: 'ok', icon: '🙈', sub: '属性改动需要提交后才会同步到仓库' });
      await app.refreshStatus({ quiet: true, noReward: true });
    } catch (err) { ui.showError(err); }
  }

  /* ------------------------------ 行操作 ------------------------------ */

  function openDiff(e) {
    if (NS.diff) NS.diff.openWorking(e.path);
  }

  function commitDirectory(path) {
    if (NS.commit) NS.commit.open({ directory: path });
  }

  function directoryActions(path, allowDiff = true) {
    const scope = directoryEntries(path);
    const conflicts = scope.filter(C.isConflicted).map((e) => e.path);
    return [
      { label: '提交此目录…', icon: 'commit', action: () => commitDirectory(path) },
      { label: '对比此目录', icon: 'diff', disabled: !allowDiff, action: () => NS.diff.openWorking(path) },
      scope.some(C.canRevert) ? { label: '还原此目录全部改动', icon: 'undo', danger: true, action: () => app.act('revert', [path], { recursive: true }) } : null,
      conflicts.length ? { label: '解决此目录冲突…', icon: 'merge', action: () => NS.conflicts.open(conflicts) } : null
    ];
  }

  function ctxMenu(ev, e) {
    const g = groupOf(e);
    const p = state.project;
    const sp = C.splitPath(e.path);
    const dot = sp.name.lastIndexOf('.');
    const ext = dot > 0 ? sp.name.slice(dot) : '';
    const items = e.isDir ? directoryActions(e.path, g !== 'unversioned' && g !== 'ignored' && g !== 'external') : [];
    if (canDiff(e)) items.push({ label: '对比改动', icon: 'diff', kbd: '↵', action: () => openDiff(e) });
    if (g === 'unversioned') items.push({ label: '添加到版本控制', icon: 'plus', action: () => app.act('add', [e.path]) });
    if (!e.isDir && C.canRevert(e)) items.push({ label: '还原本地改动', icon: 'undo', danger: true, action: () => app.act('revert', [e.path]) });
    if (!e.isDir && C.isConflicted(e)) items.push({ label: '解决冲突…', icon: 'merge', action: () => NS.conflicts.open([e.path]) });
    if (g !== 'ignored' && g !== 'external') items.push({ label: '删除', icon: 'trash', danger: true, action: () => app.act('delete', [e.path]) });
    items.push('-');
    items.push({ label: '查看此路径的历史', icon: 'history', action: () => { if (NS.log) NS.log.showPath(e.path); else app.setView('log'); } });
    if (g !== 'unversioned' && g !== 'ignored' && !e.isDir) items.push({ label: '追溯（blame）', icon: 'user', action: () => { if (NS.diff) NS.diff.openBlame(e.path); } });
    items.push('-');
    if (!e.commitIgnored) {
      if (e.isDir) items.push({ label: '加入提交忽略清单（目录）', icon: 'ignore', action: () => addIgnore(e.path + '/') });
      else {
        items.push({ label: '加入提交忽略清单（文件名）', icon: 'ignore', action: () => addIgnore(sp.name) });
        items.push({ label: '加入提交忽略清单（扩展名 ' + (ext || '无') + '）', icon: 'ignore', disabled: !ext, action: () => addIgnore('*' + ext) });
      }
      if (g === 'unversioned' || g === 'ignored') items.push({ label: '写入父目录的 svn:ignore', icon: 'ignore', action: () => addSvnIgnore(e) });
    } else {
      items.push({ label: '从提交忽略清单移除（' + e.ignoreRule + '）', icon: 'eye', action: () => removeIgnore(e.ignoreRule) });
    }
    items.push('-');
    items.push({ label: '在访达中显示', icon: 'folder', action: () => app.call('shell:reveal', { path: p.path + '/' + e.path }).catch(ui.showError) });
    items.push({ label: '复制路径', icon: 'copy', action: () => app.call('clipboard:write', { text: p.path + '/' + e.path }).catch(ui.showError) });
    ui.menu(ev.clientX, ev.clientY, items);
  }

  async function expandDir(e) {
    try {
      const r = await app.call('svn:expandDir', { id: state.project.id, path: e.path });
      r.entries.forEach((x) => {
        expanded.set(x.path, Object.assign({ item: 'unversioned', props: 'none', group: 'unversioned', revision: null, author: '', date: '', remote: null, artifactOf: '', expandedChild: true, exists: true }, x));
      });
      loadedDirs.add(e.path);
      render();
    } catch (err) { ui.showError(err); }
  }

  function rowEl(e, idx, depth) {
    const code = C.codeOf(e);
    const sp = C.splitPath(e.path);
    const can = selectable(e);
    const cb = h('input', { class: 'st-check', type: 'checkbox', checked: sel.has(e.path), disabled: !can, onclick: (ev) => {
      ev.stopPropagation();
      toggle(e.path, cb.checked, ev.shiftKey);
    } });
    const tags = h('div', { class: 'st-tags' },
      e.commitIgnored ? h('span', { class: 'tag ign', title: '被提交忽略清单排除（规则 ' + e.ignoreRule + '）' }, 'IGN') : null,
      e.treeConflicted ? h('span', { class: 'tag tree' }, '树冲突') : null,
      e.props === 'conflicted' ? h('span', { class: 'tag tree' }, '属性冲突') : null,
      e.remote && (e.remote.item !== 'none' || e.remote.props !== 'none') ? h('span', { class: 'tag remote', title: '仓库里的状态：' + e.remote.item }, '远端 ' + e.remote.item) : null,
      e.isDir ? h('span', { class: 'tag dir' }, '目录') : null);
    const act = h('div', { class: 'st-actions' },
      canDiff(e) ? h('button', { class: 'icon-btn', title: '对比改动', onclick: (ev) => { ev.stopPropagation(); openDiff(e); } }, ui.icon('diff')) : null,
      C.canRevert(e) ? h('button', { class: 'icon-btn', title: '还原本地改动', onclick: (ev) => { ev.stopPropagation(); app.act('revert', [e.path]); } }, ui.icon('undo')) : null,
      C.isConflicted(e) ? h('button', { class: 'btn sm danger', title: '解决冲突', onclick: (ev) => { ev.stopPropagation(); NS.conflicts.open([e.path]); } }, ui.icon('merge'), '解决冲突') : null,
      groupOf(e) === 'unversioned' ? h('button', { class: 'icon-btn', title: '添加到版本控制', onclick: (ev) => { ev.stopPropagation(); app.act('add', [e.path]); } }, ui.icon('plus')) : null,
      h('button', { class: 'icon-btn', title: '更多操作', onclick: (ev) => { ev.stopPropagation(); focusPath = e.path; ctxMenu(ev, e); } }, ui.icon('more')));
    const row = h('div', {
      class: 'st-row' + (sel.has(e.path) ? ' selected' : '') + (e.commitIgnored ? ' ignored' : '') + (e.path === focusPath ? ' focus' : '') + (C.isConflicted(e) ? ' st-conflict' : ''),
      dataset: { path: e.path },
      title: e.path,
      style: { animationDelay: Math.min(idx, 25) * 8 + 'ms' },
      onclick: () => {
        focusPath = e.path;
        Array.from(bodyEl.querySelectorAll('.st-row.focus')).forEach((r) => r.classList.remove('focus'));
        row.classList.add('focus');
      },
      ondblclick: () => {
        if (canDiff(e)) { openDiff(e); return; }
        const r = row.getBoundingClientRect();
        ctxMenu({ clientX: r.left + 220, clientY: r.top + 10 }, e);
      },
      oncontextmenu: (ev) => { ev.preventDefault(); focusPath = e.path; ctxMenu(ev, e); }
    },
      cb,
      h('div', { class: 'st-code c-' + (code.code.trim() || '~'), title: e.item + (code.props ? ' · 属性 ' + e.props : '') }, code.text),
      h('div', { class: 'st-path st-tree-path', style: { paddingLeft: (Math.min(depth, 20) * 16 + 22) + 'px' } }, ui.icon(e.isDir ? 'folder' : 'file'), h('span', { class: 'name nowrap grow' }, h('bdi', { dir: 'ltr' }, e.path === '.' ? (state.project ? state.project.name : '.') : sp.name))),
      tags,
      act);
    return row;
  }

  function dirRow(node, depth) {
    const own = node.items[0];
    const eligible = node.entries.filter(selectable);
    const allOn = eligible.length > 0 && eligible.every((e) => sel.has(e.path));
    const someOn = eligible.some((e) => sel.has(e.path));
    const lazy = own && own.item === 'unversioned' && !loadedDirs.has(node.path);
    const closed = collapsed.has(node.path) || (lazy && !node.children.length);
    const allowDiff = !own || !['unversioned', 'ignored', 'external'].includes(groupOf(own));
    const toggleOpen = () => {
      focusPath = node.path;
      if (closed) {
        collapsed.delete(node.path);
        if (lazy) { expandDir(own); return; }
      } else collapsed.add(node.path);
      render();
    };
    const cb = h('input', {
      class: 'st-check', type: 'checkbox', checked: allOn, disabled: !eligible.length,
      title: '选择此目录中当前筛选的改动',
      onclick: (ev) => { ev.stopPropagation(); toggle(node.path, cb.checked, ev.shiftKey); }
    });
    cb.indeterminate = !allOn && someOn;
    const menu = (ev) => {
      focusPath = node.path;
      if (own) { ctxMenu(ev, Object.assign({}, own, { isDir: true })); return; }
      ui.menu(ev.clientX, ev.clientY, [
        ...directoryActions(node.path),
        { label: '加入提交忽略清单（目录）', icon: 'ignore', action: () => addIgnore(node.path + '/') },
        { label: '查看此目录历史', icon: 'history', action: () => NS.log.showPath(node.path) },
        '-',
        { label: '在访达中显示', icon: 'folder', action: () => app.call('shell:reveal', { path: state.project.path + '/' + node.path }).catch(ui.showError) },
        { label: '复制路径', icon: 'copy', action: () => app.call('clipboard:write', { text: state.project.path + '/' + node.path }).catch(ui.showError) }
      ]);
    };
    const code = own ? C.codeOf(own) : null;
    rows.push({ path: node.path, node, allowDiff });
    const row = h('div', {
      class: 'st-row st-dir-row' + (allOn ? ' selected' : '') + (node.path === focusPath ? ' focus' : ''),
      title: node.path, dataset: { path: node.path },
      onclick: toggleOpen,
      oncontextmenu: (ev) => { ev.preventDefault(); menu(ev); }
    },
      cb,
      code ? h('div', { class: 'st-code c-' + (code.code.trim() || '~'), title: own.item }, code.text) : h('span', null),
      h('div', { class: 'st-path st-tree-path', style: { paddingLeft: Math.min(depth, 20) * 16 + 'px' } },
        h('button', { class: 'st-tree-toggle', title: closed ? '展开目录' : '折叠目录', 'aria-expanded': String(!closed), onclick: (ev) => { ev.stopPropagation(); toggleOpen(); } }, ui.icon(closed ? 'right' : 'down')),
        ui.icon('folder'),
        h('span', { class: 'name nowrap grow' }, h('bdi', { dir: 'ltr' }, node.name))),
      h('div', { class: 'st-tags' },
        own && own.commitIgnored ? h('span', { class: 'tag ign', title: own.ignoreRule }, 'IGN') : null,
        own && own.treeConflicted ? h('span', { class: 'tag tree' }, '树冲突') : null,
        own && own.props === 'conflicted' ? h('span', { class: 'tag tree' }, '属性冲突') : null,
        own && own.remote && (own.remote.item !== 'none' || own.remote.props !== 'none') ? h('span', { class: 'tag remote' }, '远端 ' + own.remote.item) : null,
        h('span', { class: 'tag dir' }, node.entries.length + ' 项')),
      h('div', { class: 'st-actions' },
        h('button', { class: 'icon-btn', title: '提交此目录全部改动', onclick: (ev) => { ev.stopPropagation(); commitDirectory(node.path); } }, ui.icon('commit')),
        h('button', { class: 'icon-btn', title: '对比此目录', disabled: !allowDiff, onclick: (ev) => { ev.stopPropagation(); NS.diff.openWorking(node.path); } }, ui.icon('diff')),
        node.entries.some(C.canRevert) ? h('button', { class: 'icon-btn', title: '还原此目录全部改动', onclick: (ev) => { ev.stopPropagation(); app.act('revert', [node.path], { recursive: true }); } }, ui.icon('undo')) : null,
        node.entries.some(C.isConflicted) ? h('button', { class: 'btn sm danger', title: '解决此目录冲突', onclick: (ev) => { ev.stopPropagation(); NS.conflicts.open(directoryEntries(node.path).filter(C.isConflicted).map((e) => e.path)); } }, ui.icon('merge'), '解决冲突') : null,
        h('button', { class: 'icon-btn', title: '更多操作', onclick: (ev) => { ev.stopPropagation(); menu(ev); } }, ui.icon('more'))));
    return { row, closed };
  }

  /* ------------------------------ 渲染 ------------------------------ */

  function renderChips(visibleEntries, ignoredCount) {
    const s = state.status ? C.summarize(visibleEntries) : null;
    const chips = [h('button', { class: 'chip' + (filter === 'all' ? ' on' : ''), onclick: () => { filter = 'all'; render(); } }, '全部', h('b', null, String(s ? s.total : 0)))];
    if (s) {
      C.GROUPS.forEach((g) => {
        if (!s[g.key]) return;
        chips.push(h('button', { class: 'chip' + (g.key === 'conflicted' ? ' conf' : '') + (filter === g.key ? ' on' : ''), onclick: () => { filter = filter === g.key ? 'all' : g.key; render(); } }, g.label, h('b', null, String(s[g.key]))));
      });
      if (ignoredCount) chips.push(h('span', { class: 'chip', title: '提交忽略清单中的条目数量' }, ui.icon('ignore'), '清单排除', h('b', null, String(ignoredCount))));
    }
    ui.fill(chipsEl, chips);
  }

  function render() {
    if (!root) return;
    const current = allRows();
    const all = state.settings.showIgnored ? current : current.filter((e) => !isIgnored(e));
    if (!state.settings.showIgnored && filter === 'ignored') filter = 'all';
    renderChips(all, current.filter((e) => e.commitIgnored).length);
    const q = query.trim().toLowerCase();
    filteredRows = all.filter((e) => {
      return (filter === 'all' || groupOf(e) === filter) && (!q || e.path.toLowerCase().includes(q));
    });
    rows = [];
    const visible = filteredRows.slice().sort((a, b) => a.path.localeCompare(b.path)).slice(0, MAX_ROWS);
    const tree = ui.pathTree(visible);
    const nodes = [];
    const groupCheckbox = h('input', {
      class: 'sg-check', type: 'checkbox',
      checked: filteredRows.some(selectable) && filteredRows.filter(selectable).every((e) => sel.has(e.path)),
      disabled: !filteredRows.some(selectable),
      onclick: (ev) => selectAll(ev.currentTarget.checked)
    });
    groupCheckbox.indeterminate = !groupCheckbox.checked && filteredRows.some((e) => selectable(e) && sel.has(e.path));
    const children = [];
    function visit(node, depth) {
      if (node.directory && node.path !== '.') {
        const { row, closed } = dirRow(node, depth);
        children.push(row);
        if (!closed) node.children.forEach((child) => visit(child, depth + 1));
        return;
      }
      node.items.forEach((entry) => {
        rows.push({ path: entry.path, entry });
        children.push(rowEl(entry, rows.length, depth));
      });
      node.children.forEach((child) => visit(child, depth));
    }
    visit(tree, 0);
    if (visible.length) nodes.push(h('div', { class: 'st-group st-tree' },
      h('div', { class: 'st-group-head' }, groupCheckbox, ui.icon('folder'),
        h('span', { class: 'grow nowrap' }, state.project ? state.project.name : '工作副本'),
        h('span', { class: 'sg-count' }, String(filteredRows.length)),
        h('button', { class: 'btn sm', title: '展开所有已加载的目录', onclick: () => { collapsed.clear(); render(); } }, '展开全部'),
        h('button', { class: 'btn sm', title: '折叠所有目录', onclick: () => {
          const fold = (node) => { if (node.path !== '.' && node.directory) collapsed.add(node.path); node.children.forEach(fold); };
          fold(tree); render();
        } }, '折叠全部'),
        h('button', { class: 'btn sm', onclick: () => NS.diff.openWorking() }, ui.icon('diff'), '对比全部')),
      h('div', { class: 'st-rows' }, children)));
    if (!state.project) {
      ui.fill(bodyEl, h('div', { class: 'empty' }, h('div', { class: 'empty-ico' }, '🧭'), h('div', { class: 'empty-title' }, '还没有选择项目'), h('div', null, '按 ⌘O 打开项目地图，或用 ⌘⇧O 添加一个工作副本')));
    } else if (!state.status) {
      ui.fill(bodyEl, h('div', { class: 'empty' }, h('span', { class: 'spinner' }), h('div', null, '正在读取状态…')));
    } else if (!all.length) {
      ui.fill(bodyEl, h('div', { class: 'empty' }, h('div', { class: 'empty-ico' }, '✨'), h('div', { class: 'empty-title' }, '工作区一尘不染'), h('div', null, current.length ? '忽略项已隐藏，没有其他改动' : '没有任何改动，也没有未版本化的文件'), h('button', { class: 'btn', onclick: () => app.updateProject() }, ui.icon('update'), '检查更新')));
    } else if (!nodes.length) {
      ui.fill(bodyEl, h('div', { class: 'empty' }, h('div', { class: 'empty-ico' }, '🔍'), h('div', { class: 'empty-title' }, '没有匹配的条目'), h('button', { class: 'btn sm', onclick: () => { filter = 'all'; query = ''; searchInput.value = ''; render(); } }, '清除筛选')));
    } else {
      ui.fill(bodyEl, nodes,
        filteredRows.length > MAX_ROWS ? h('div', { class: 'st-foot' }, '条目太多，只显示前 ' + MAX_ROWS + ' 条；请用上方的路径筛选缩小范围。') : null,
        h('div', { class: 'st-more' }, h('span', null, '↑↓ 移动'), h('span', null, '空格 选择'), h('span', null, 'Shift+点击 连选'), h('span', null, '回车 对比'), h('span', null, '右键 更多操作'), h('span', null, '/ 筛选')));
    }
    commitCountEl.textContent = String(sel.size);
    const revertCount = selectedRevertPaths().length;
    const conflictCount = entries().filter(C.isConflicted).length;
    revertBtn.disabled = !revertCount;
    ui.fill(revertBtn, ui.icon('undo'), '还原选中', revertCount ? ' ' + revertCount : '');
    resolveBtn.disabled = !conflictCount;
    ui.fill(resolveBtn, ui.icon('merge'), '解决冲突', conflictCount ? ' ' + conflictCount : '');
    if (ignoredChip) {
      ignoredChip.classList.toggle('on', !!state.settings.showIgnored);
      ignoredChip.setAttribute('aria-pressed', String(!!state.settings.showIgnored));
    }
  }

  function cleanupMenu(ev) {
    const r = ev.currentTarget.getBoundingClientRect();
    ui.menu(r.left, r.bottom + 4, [
      { label: '清理工作副本（修复锁 / 中断）', icon: 'broom', action: () => app.cleanupProject() },
      '-',
      { label: '清理并删除未版本化文件…', icon: 'trash', danger: true, action: () => app.cleanupProject({ removeUnversioned: true }) },
      { label: '清理并删除被忽略的文件…', icon: 'trash', danger: true, action: () => app.cleanupProject({ removeIgnored: true }) }
    ]);
  }

  function init(el) {
    root = el;
    searchInput = h('input', { type: 'text', placeholder: '筛选路径…（/）', oninput: (e) => { query = e.target.value; if (query) collapsed.clear(); render(); } });
    commitCountEl = h('span', { class: 'st-commit-n' }, '0');
    revertBtn = h('button', { class: 'btn', title: '还原选中的版本化改动', onclick: () => app.act('revert', selectedRevertPaths()) });
    resolveBtn = h('button', { class: 'btn danger', title: '处理当前项目中的冲突', onclick: () => NS.conflicts.open() });
    ignoredChip = h('button', { class: 'chip', title: '显示 SVN 忽略项及提交忽略清单中的文件和目录', onclick: () => app.setSetting('showIgnored', !state.settings.showIgnored) }, ui.icon('eye'), '被忽略文件');
    chipsEl = h('div', { class: 'st-chips' });
    bodyEl = h('div', { class: 'view-body' });
    ui.fill(root,
      h('div', { class: 'view-toolbar' },
        h('span', { class: 'view-title' }, 'WORKING COPY'),
        h('button', { class: 'btn', onclick: () => app.refreshStatus() }, ui.icon('refresh'), '刷新', h('span', { class: 'kbd' }, '⌘R')),
        h('button', { class: 'btn', onclick: () => app.updateProject() }, ui.icon('update'), '更新', h('span', { class: 'kbd' }, '⌘U')),
        h('button', { class: 'btn primary', onclick: () => NS.commit && NS.commit.open() }, ui.icon('commit'), '提交', commitCountEl, h('span', { class: 'kbd' }, '⌘↵')),
        revertBtn,
        resolveBtn,
        h('button', { class: 'btn', onclick: cleanupMenu }, ui.icon('broom'), '清理'),
        h('button', { class: 'icon-btn', title: '连接诊断（排查连不上仓库的问题）', onclick: () => app.openNetCheck() }, ui.icon('cloud')),
        h('span', { class: 'grow' }),
        h('button', { class: 'btn sm', onclick: () => selectAll(true) }, '全选'),
        h('button', { class: 'btn sm', onclick: () => selectAll(false) }, '取消选择'),
        ignoredChip,
        h('button', { class: 'chip', title: '与仓库对比，看看远端有没有新版本', onclick: () => app.refreshStatus({ remote: true }) }, ui.icon('cloud'), '检查远端'),
        h('div', { class: 'field', style: { width: '200px' } }, ui.icon('search'), searchInput)),
      chipsEl,
      bodyEl);
    render();
  }

  function show() {
    render();
    if (searchInput) searchInput.value = query;
  }

  app.on('status', (st) => {
    const now = new Set(st.entries.map((e) => e.path));
    const selectablePaths = new Set(st.entries.filter(selectable).map((e) => e.path));
    for (const p of Array.from(sel)) if (!selectablePaths.has(p)) sel.delete(p);
    const pid = state.project ? state.project.id : null;
    if (lastPaths && lastProjectId === pid) {
      st.entries.forEach((e) => { if ((!lastPaths.has(e.path) || !lastCommittable.has(e.path)) && C.canCommit(e)) sel.add(e.path); });
    } else {
      sel.clear();
      st.entries.forEach((e) => { if (C.canCommit(e)) sel.add(e.path); });
    }
    lastPaths = now;
    lastCommittable = new Set(st.entries.filter(C.canCommit).map((e) => e.path));
    lastProjectId = pid;
    expanded.clear();
    loadedDirs.clear();
    render();
  });

  app.on('project', () => {
    sel.clear();
    expanded.clear();
    loadedDirs.clear();
    collapsed.clear();
    lastPaths = null;
    lastCommittable.clear();
    lastProjectId = null;
    filter = 'all';
    query = '';
    focusPath = null;
    if (searchInput) searchInput.value = '';
    render();
  });

  app.on('key', (e) => {
    if (state.view !== 'status' || app.topOverlay() || app.state.busy) return;
    const idx = rows.findIndex((r) => r.path === focusPath);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (!rows.length) return;
      const next = e.key === 'ArrowDown' ? Math.min(rows.length - 1, idx + 1) : Math.max(0, idx <= 0 ? 0 : idx - 1);
      focusPath = rows[next].path;
      render();
      const el = bodyEl.querySelector('.st-row.focus');
      if (el && el.scrollIntoView) el.scrollIntoView({ block: 'nearest' });
      e.preventDefault();
      return;
    }
    if (e.key === ' ') {
      const row = rows[idx];
      const targets = row ? candidates(row) : [];
      if (targets.length) {
        toggle(row.path, !targets.every((entry) => sel.has(entry.path)), e.shiftKey);
        e.preventDefault();
      }
      return;
    }
    if (e.key === 'Enter') {
      const row = rows[idx];
      if (row && (row.node ? row.allowDiff : canDiff(row.entry))) { NS.diff.openWorking(row.path); e.preventDefault(); }
      return;
    }
    if (e.key === '/') {
      searchInput.focus();
      e.preventDefault();
    }
  });

  NS.views = NS.views || {};
  NS.views.status = { init, show };
  NS.status = { selection, render, selectAll };
})();
