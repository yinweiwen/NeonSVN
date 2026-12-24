/*
 * 对比视图：工作副本 / 版本 / 区间 / 版本↔本地 四种 diff，加追溯（blame）。
 * 解析用 shared/diffparse.js；支持统一与并排两种布局、行内差异高亮。
 */
(function () {
  'use strict';
  const NS = window.NS;
  const app = NS.app;
  const ui = NS.ui;
  const h = ui.h;
  const DP = NS.diffparse;
  const state = app.state;

  const MAX_ROWS = 8000;
  const MODES = [
    ['working', '工作副本'],
    ['rev', '版本'],
    ['range', '区间'],
    ['rev-working', '版本↔本地'],
    ['blame', '追溯']
  ];

  let root = null;
  let toolbarEl = null;
  let filesEl = null;
  let mainEl = null;

  const q = { mode: 'working', path: '', rev: '', rev2: '', force: false };
  let parsed = null;
  let blame = null;
  let blameAuthor = '';
  let truncated = false;
  let loading = false;
  let errorMsg = '';
  let loadedKey = '';
  let dirty = true;
  let seq = 0;
  let blocks = [];
  let statusByPath = new Map();
  const collapsed = new Set();
  const treeCollapsed = new Set();
  let activeIndex = -1;

  function key() {
    return [state.project ? state.project.id : '', q.mode, q.path, q.rev, q.rev2, q.force, state.settings.diffContext].join('|');
  }

  function layout() { return state.settings.diffLayout === 'split' ? 'split' : 'unified'; }
  function workingMode() { return q.mode === 'working' || q.mode === 'rev-working'; }
  function workingEntries() { return workingMode() && state.status ? state.status.entries : []; }
  function workingEntry(path) { return statusByPath.get(path); }
  function isIgnoredDiffFile(f) {
    if (!workingMode() || state.settings.showIgnored) return false;
    if (q.path && q.path === f.path) return false;
    const entry = workingEntry(f.path);
    return !!(entry && !NS.classify.isConflicted(entry) && (entry.commitIgnored || NS.classify.groupOf(entry) === 'ignored'));
  }
  function visibleFiles() {
    if (!parsed) return [];
    return parsed.files.filter((f) => !isIgnoredDiffFile(f));
  }
  function scopedEntries(dir) { return workingEntries().filter((e) => !dir || dir === '.' || e.path === dir || e.path.startsWith(dir + '/')); }

  /* ------------------------------ 加载 ------------------------------ */

  function renderLoading() {
    if (!mainEl) return;
    ui.fill(mainEl, h('div', { class: 'empty' }, h('span', { class: 'spinner' }), h('div', null, q.mode === 'blame' ? '正在追溯…' : '正在对比…')));
  }

  async function load(opts) {
    opts = opts || {};
    if (!root) return;
    if (!state.project) { parsed = null; blame = null; render(); return; }
    const id = state.project.id;
    if (q.mode === 'blame' && !q.path) { blame = null; errorMsg = ''; render(); return; }
    if (q.mode !== 'working' && q.mode !== 'blame' && !/^\d+$/.test(String(q.rev))) { errorMsg = '请填写版本号'; render(); return; }
    if (q.mode === 'range' && !/^\d+$/.test(String(q.rev2))) { errorMsg = '请填写两个版本号'; render(); return; }
    errorMsg = '';
    const my = ++seq;
    loading = true;
    renderLoading();
    try {
      if (q.mode === 'blame') {
        const r = await app.call('svn:blame', { id, path: q.path, rev: /\d+/.test(String(q.rev)) ? Number(q.rev) : undefined, reward: opts.reward === false ? false : true });
        if (my !== seq) return;
        blame = r;
        parsed = null;
        blameAuthor = '';
        if (r.reward) app.playReward(r.reward);
      } else {
        const payload = {
          id,
          mode: q.mode,
          force: q.force,
          context: state.settings.diffContext,
          reward: opts.reward === false ? false : true
        };
        if (q.path) payload.path = q.path;
        if (q.mode === 'rev' || q.mode === 'rev-working') payload.rev = Number(q.rev);
        if (q.mode === 'range') { payload.rev = Number(q.rev); payload.rev2 = Number(q.rev2); }
        const r = await app.call('svn:diff', payload);
        if (my !== seq) return;
        parsed = DP.parse(r.text);
        truncated = !!r.truncated;
        blame = null;
        collapsed.clear();
        activeIndex = -1;
        if (r.reward) app.playReward(r.reward);
      }
      loadedKey = key();
      dirty = false;
    } catch (e) {
      if (my !== seq) return;
      errorMsg = e.message + (e.hint ? '（' + e.hint + '）' : '');
      parsed = null;
      blame = null;
      ui.showError(e);
    } finally {
      if (my === seq) { loading = false; render(); }
    }
  }

  function reload() {
    dirty = true;
    load({});
  }

  /* ------------------------------ 入口（供其它模块调用） ------------------------------ */

  function go() {
    dirty = true;
    if (state.view !== 'diff') app.setView('diff');
    else load({});
  }

  function openWorking(path) { q.mode = 'working'; q.path = path || ''; q.rev = ''; q.rev2 = ''; go(); }
  function openRev(rev, path) { q.mode = 'rev'; q.rev = String(rev || ''); q.path = path || ''; go(); }
  function openRange(from, to, path) { q.mode = 'range'; q.rev = String(from || ''); q.rev2 = String(to || ''); q.path = path || ''; go(); }
  function openRevWorking(rev, path) { q.mode = 'rev-working'; q.rev = String(rev || ''); q.path = path || ''; go(); }
  function openBlame(path) { q.mode = 'blame'; q.path = path || ''; q.rev = ''; go(); }

  function setMode(mode) {
    q.mode = mode;
    const head = state.info && state.info.revision ? String(state.info.revision) : '';
    if ((mode === 'rev' || mode === 'rev-working') && !q.rev) q.rev = head;
    if (mode === 'range') {
      if (!q.rev2) q.rev2 = head;
      if (!q.rev) q.rev = String(Math.max(1, (Number(q.rev2) || 1) - 1));
    }
    if (NS.audio) NS.audio.sfx('tab');
    reload();
  }

  /* ------------------------------ 渲染：工具栏 ------------------------------ */

  function renderToolbar() {
    if (!toolbarEl) return;
    const conflicts = scopedEntries(q.path).filter(NS.classify.isConflicted).map((e) => e.path);
    const modeSeg = h('div', { class: 'seg' }, MODES.map(([k, label]) => h('button', {
      class: q.mode === k ? 'on' : '',
      onclick: () => { if (q.mode !== k) setMode(k); }
    }, label)));
    const numInput = (key2, placeholder) => {
      const input = h('input', {
        type: 'number',
        min: '1',
        value: q[key2],
        placeholder,
        style: { width: '86px' },
        onchange: () => { q[key2] = input.value.trim(); reload(); },
        onkeydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); q[key2] = input.value.trim(); reload(); } }
      });
      return h('div', { class: 'field' }, h('span', { class: 'faint' }, 'r'), input);
    };
    const pathInput = h('input', {
      type: 'text',
      value: q.path,
      placeholder: q.mode === 'working' ? '留空 = 全部改动' : '路径（可留空）',
      onchange: () => { q.path = pathInput.value.trim().replace(/^\.\//, ''); reload(); },
      onkeydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); q.path = pathInput.value.trim().replace(/^\.\//, ''); reload(); } }
    });
    const ctxSeg = h('div', { class: 'seg', title: '上下文行数' }, [3, 10, 20].map((n) => h('button', {
      class: state.settings.diffContext === n ? 'on' : '',
      onclick: () => app.setSetting('diffContext', n).then(reload).catch(ui.showError)
    }, String(n))));
    const layoutSeg = h('div', { class: 'seg', title: '对比布局' }, [['unified', '统一'], ['split', '并排']].map(([k, label]) => h('button', {
      class: layout() === k ? 'on' : '',
      onclick: () => app.setSetting('diffLayout', k).then(render).catch(ui.showError)
    }, label)));
    ui.fill(toolbarEl,
      h('span', { class: 'view-title' }, 'DIFF'),
      modeSeg,
      q.mode === 'rev' || q.mode === 'rev-working' ? numInput('rev', '版本') : null,
      q.mode === 'range' ? numInput('rev', '旧') : null,
      q.mode === 'range' ? numInput('rev2', '新') : null,
      q.mode === 'range' ? h('span', { class: 'faint' }, '→') : null,
      h('div', { class: 'field', style: { flex: '1 1 150px', minWidth: '130px', maxWidth: '240px' } }, ui.icon('file'), pathInput,
        q.path ? h('button', { class: 'icon-btn', style: { width: '20px', height: '20px' }, title: '清除路径', onclick: () => { q.path = ''; reload(); } }, ui.icon('close')) : null),
      q.mode === 'blame' ? null : h('button', { class: 'chip' + (q.force ? ' on' : ''), title: '把二进制文件也按文本显示', onclick: () => { q.force = !q.force; reload(); } }, '强制文本'),
      q.mode === 'blame' ? null : ctxSeg,
      q.mode === 'blame' ? null : layoutSeg,
      h('span', { class: 'grow' }),
      conflicts.length ? h('button', { class: 'btn sm danger', title: '处理对比范围内的冲突', onclick: () => NS.conflicts.open(conflicts) }, ui.icon('merge'), '解决冲突 ' + conflicts.length) : null,
      q.mode === 'blame' ? null : h('button', { class: 'btn sm', onclick: exportPatch }, ui.icon('save'), '导出补丁'),
      h('button', { class: 'btn sm', onclick: reload }, ui.icon('refresh'), '刷新'));
  }

  async function exportPatch() {
    if (!state.project) return;
    try {
      const payload = { id: state.project.id, mode: q.mode, path: q.path || undefined, force: q.force, context: state.settings.diffContext };
      if (q.mode === 'rev' || q.mode === 'rev-working') payload.rev = Number(q.rev);
      if (q.mode === 'range') { payload.rev = Number(q.rev); payload.rev2 = Number(q.rev2); }
      const r = await app.call('svn:savePatch', payload);
      if (r.saved) {
        ui.toast('补丁已保存', { kind: 'ok', icon: '🩹', sub: r.filePath });
        if (r.reward) app.playReward(r.reward);
      }
    } catch (e) { ui.showError(e); }
  }

  /* ------------------------------ 渲染：diff ------------------------------ */

  function hunkLabel(hunk) {
    const a = '-' + hunk.oldStart + (hunk.oldCount === 1 ? '' : ',' + hunk.oldCount);
    const b = '+' + hunk.newStart + (hunk.newCount === 1 ? '' : ',' + hunk.newCount);
    return '@@ ' + a + ' ' + b + ' @@' + (hunk.heading ? ' ' + hunk.heading : '');
  }

  function segs(list) {
    return list.map((s) => (s.changed ? h('span', { class: 'seg-changed' }, s.text) : s.text));
  }

  function unifiedTable(f) {
    const rows = [];
    let count = 0;
    let cut = false;
    for (const hunk of f.hunks) {
      rows.push(h('tr', { class: 'r-hunk' }, h('td', { colspan: 4 }, hunkLabel(hunk))));
      for (const ln of hunk.lines) {
        if (count++ >= MAX_ROWS) { cut = true; break; }
        if (ln.type === 'meta') {
          rows.push(h('tr', { class: 'r-meta' }, h('td', { class: 'ln' }), h('td', { class: 'ln' }), h('td', { class: 'sign' }), h('td', { class: 'code' }, '\\ ' + ln.text)));
          continue;
        }
        const cls = ln.type === 'add' ? 'r-add' : ln.type === 'del' ? 'r-del' : 'r-ctx';
        rows.push(h('tr', { class: cls },
          h('td', { class: 'ln' }, ln.oldNo == null ? '' : String(ln.oldNo)),
          h('td', { class: 'ln' }, ln.newNo == null ? '' : String(ln.newNo)),
          h('td', { class: 'sign' }, ln.type === 'add' ? '+' : ln.type === 'del' ? '-' : ' '),
          h('td', { class: 'code' }, ln.text)));
      }
      if (cut) break;
    }
    if (cut) rows.push(h('tr', { class: 'r-meta' }, h('td', { colspan: 4 }, '差异太大，只显示前 ' + MAX_ROWS + ' 行；可用「导出补丁」查看完整内容。')));
    return h('table', { class: 'diff' }, h('tbody', null, rows));
  }

  function splitTable(f) {
    const rows = [];
    let count = 0;
    let cut = false;
    for (const hunk of f.hunks) {
      rows.push(h('tr', { class: 'r-hunk' }, h('td', { colspan: 4 }, hunkLabel(hunk))));
      for (const r of DP.toSideBySide(hunk)) {
        if (count++ >= MAX_ROWS) { cut = true; break; }
        if (r.meta) {
          rows.push(h('tr', { class: 'r-meta' }, h('td', { class: 'ln' }), h('td', { class: 'code l' }, '\\ ' + r.meta), h('td', { class: 'ln' }), h('td', { class: 'code' })));
          continue;
        }
        const L = r.left;
        const R = r.right;
        let leftCode = L ? L.text : null;
        let rightCode = R ? R.text : null;
        if (L && R && L.type === 'del' && R.type === 'add') {
          const d = DP.inlineDiff(L.text, R.text);
          leftCode = segs(d.left);
          rightCode = segs(d.right);
        }
        const cls = L && L.type === 'del' ? 'r-del' : R && R.type === 'add' ? 'r-add' : 'r-ctx';
        rows.push(h('tr', { class: cls },
          h('td', { class: 'ln' }, L && L.oldNo != null ? String(L.oldNo) : ''),
          h('td', { class: 'code l' + (L ? '' : ' nil') }, L ? leftCode : ''),
          h('td', { class: 'ln' }, R && R.newNo != null ? String(R.newNo) : ''),
          h('td', { class: 'code' + (R ? '' : ' nil') }, R ? rightCode : '')));
      }
      if (cut) break;
    }
    if (cut) rows.push(h('tr', { class: 'r-meta' }, h('td', { colspan: 4 }, '差异太大，只显示前 ' + MAX_ROWS + ' 行；可用「导出补丁」查看完整内容。')));
    return h('table', { class: 'diff split' }, h('tbody', null, rows));
  }

  function fileBlock(f, idx) {
    const id = f.path + '#' + idx;
    const entry = workingEntry(f.path);
    const isCollapsed = collapsed.has(id);
    const body = h('div', { class: 'df-body' });
    if (f.binary) body.appendChild(h('div', { class: 'diff-note' }, f.binaryNote || '二进制文件，无法显示差异'));
    else if (!f.hunks.length) body.appendChild(h('div', { class: 'diff-note' }, f.propOnly ? '只有属性改动，没有内容差异' : '没有内容差异'));
    else body.appendChild(layout() === 'split' ? splitTable(f) : unifiedTable(f));
    if (f.propChanges && f.propChanges.length) {
      body.appendChild(h('div', { class: 'diff-prop' }, f.propChanges.map((p) => p.kind + ': ' + p.name).join('   ·   ')));
    }
    return h('div', { class: 'diff-file' + (isCollapsed ? ' collapsed' : '') },
      h('div', {
        class: 'df-head',
        onclick: () => {
          if (collapsed.has(id)) collapsed.delete(id); else collapsed.add(id);
          render();
        }
      },
        ui.icon(isCollapsed ? 'right' : 'down'),
        ui.icon('file'),
        h('span', { class: 'df-path', title: f.path }, f.path),
        f.renamed ? h('span', { class: 'tag remote' }, '重命名') : null,
        f.propOnly ? h('span', { class: 'tag dir' }, '属性') : null,
        NS.classify.isConflicted(entry) ? h('button', { class: 'btn sm danger', title: '解决冲突', onclick: (ev) => { ev.stopPropagation(); NS.conflicts.open([f.path]); } }, ui.icon('merge'), '解决冲突') : null,
        NS.classify.canRevert(entry) ? h('button', { class: 'btn sm', title: '还原本地改动', onclick: (ev) => { ev.stopPropagation(); app.act('revert', [f.path]); } }, ui.icon('undo'), '还原') : null,
        h('span', { class: 'df-stat' }, h('span', { class: 'add' }, '+' + f.add), ' ', h('span', { class: 'del' }, '-' + f.del))),
      body);
  }

  function fileItem(f, i, depth, name) {
    const entry = workingEntry(f.path);
    return h('div', {
      class: 'diff-fileitem diff-tree-file' + (activeIndex === i ? ' active' : ''),
      title: f.path,
      dataset: { index: String(i), path: f.path },
      style: { paddingLeft: (Math.min(depth, 6) * 12 + 22) + 'px' },
      oncontextmenu: (ev) => {
        if (!NS.classify.canRevert(entry) && !NS.classify.isConflicted(entry)) return;
        ev.preventDefault();
        ui.menu(ev.clientX, ev.clientY, [
          NS.classify.isConflicted(entry) ? { label: '解决冲突…', icon: 'merge', action: () => NS.conflicts.open([f.path]) } : null,
          NS.classify.canRevert(entry) ? { label: '还原本地改动', icon: 'undo', danger: true, action: () => app.act('revert', [f.path]) } : null,
          { label: '复制路径', icon: 'copy', action: () => app.call('clipboard:write', { text: f.path }).catch(ui.showError) }
        ]);
      },
      onclick: () => {
        activeIndex = i;
        Array.from(filesEl.querySelectorAll('.diff-tree-file')).forEach((c) => c.classList.toggle('active', Number(c.dataset.index) === i));
        const el = blocks[i];
        if (el && el.scrollIntoView) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    },
      ui.icon('file'),
      h('span', { class: 'dfi-path nowrap grow' }, h('bdi', { dir: 'ltr' }, name)),
      NS.classify.isConflicted(entry) ? h('span', { class: 'tag tree' }, '冲突') : null,
      h('span', { class: 'dfi-stat' }, h('span', { class: 'add' }, '+' + f.add), ' ', h('span', { class: 'del' }, '-' + f.del)));
  }

  function compareDirectory(path) {
    q.path = path === '.' ? '' : path;
    treeCollapsed.clear();
    reload();
  }

  function renderFiles(files) {
    if (!parsed) return;
    const list = files || visibleFiles();
    const tree = ui.pathTree(list);
    const indices = new Map(list.map((file, i) => [file, i]));
    const items = [];
    function visit(node, depth) {
      if (node.path !== '.' && node.directory) {
        const closed = treeCollapsed.has(node.path);
        const toggle = () => {
          if (closed) treeCollapsed.delete(node.path); else treeCollapsed.add(node.path);
          renderFiles(list);
        };
        const menu = (ev) => {
          const scope = scopedEntries(node.path);
          const conflicts = scope.filter(NS.classify.isConflicted).map((e) => e.path);
          ui.menu(ev.clientX, ev.clientY, [
            { label: '仅对比此目录', icon: 'diff', action: () => compareDirectory(node.path) },
            q.mode === 'working' ? { label: '提交此目录…', icon: 'commit', action: () => NS.commit.open({ directory: node.path }) } : null,
            scope.some(NS.classify.canRevert) ? { label: '还原此目录全部改动', icon: 'undo', danger: true, action: () => app.act('revert', [node.path], { recursive: true }) } : null,
            conflicts.length ? { label: '解决此目录冲突…', icon: 'merge', action: () => NS.conflicts.open(conflicts) } : null,
            { label: '复制目录路径', icon: 'copy', action: () => app.call('clipboard:write', { text: node.path }).catch(ui.showError) }
          ]);
        };
        items.push(h('div', {
          class: 'diff-fileitem diff-tree-dir', title: node.path,
          dataset: { path: node.path },
          style: { paddingLeft: (Math.min(depth, 6) * 12 + 4) + 'px' },
          onclick: toggle,
          oncontextmenu: (ev) => { ev.preventDefault(); menu(ev); }
        },
          h('button', { class: 'dfi-toggle', title: closed ? '展开目录' : '折叠目录', 'aria-expanded': String(!closed), onclick: (ev) => { ev.stopPropagation(); toggle(); } }, ui.icon(closed ? 'right' : 'down')),
          ui.icon('folder'),
          h('span', { class: 'dfi-path nowrap grow' }, h('bdi', { dir: 'ltr' }, node.name)),
          h('span', { class: 'dfi-stat' }, String(node.entries.length)),
          h('button', { class: 'dfi-more', title: '目录提交和对比', onclick: (ev) => { ev.stopPropagation(); menu(ev); } }, ui.icon('more'))));
        if (closed) return;
        depth++;
      }
      node.items.forEach((f) => items.push(fileItem(f, indices.get(f), depth, node.name || f.path)));
      node.children.forEach((child) => visit(child, depth));
    }
    visit(tree, 0);
    const total = list.length;
    const totalAdd = list.reduce((sum, f) => sum + (f.add || 0), 0);
    const totalDel = list.reduce((sum, f) => sum + (f.del || 0), 0);
    ui.fill(filesEl,
      total ? h('div', { class: 'diff-fileitem diff-tree-head', style: { cursor: 'default' } },
        h('span', { class: 'grow' }, total + ' 个文件'),
        h('span', { class: 'dfi-stat' }, h('span', { class: 'add' }, '+' + totalAdd), ' ', h('span', { class: 'del' }, '-' + totalDel)),
        h('button', { class: 'dfi-more', title: '展开或折叠全部目录', onclick: () => {
          if (treeCollapsed.size) treeCollapsed.clear();
          else {
            const fold = (node) => { if (node.path !== '.' && node.directory) treeCollapsed.add(node.path); node.children.forEach(fold); };
            fold(tree);
          }
          renderFiles(list);
        } }, ui.icon(treeCollapsed.size ? 'right' : 'down'))) : null,
      items);
  }

  function renderDiff() {
    if (!parsed) {
      ui.fill(filesEl, h('div', { class: 'rail-empty' }, '—'));
      if (errorMsg) ui.fill(mainEl, h('div', { class: 'empty' }, h('div', { class: 'empty-ico' }, '⚠️'), h('div', null, errorMsg)));
      else if (!loading) ui.fill(mainEl, h('div', { class: 'empty' }, h('div', { class: 'empty-ico' }, '🔍'), h('div', null, '选一个模式开始对比')));
      return;
    }
    const files = visibleFiles();
    blocks = [];
    const nodes = files.map((f, i) => {
      const el = fileBlock(f, i);
      blocks.push(el);
      return el;
    });
    renderFiles(files);
    const hiddenOnly = !files.length && parsed.files.length > 0;
    ui.fill(mainEl,
      nodes,
      !files.length
        ? h('div', { class: 'empty' }, h('div', { class: 'empty-ico' }, '✨'), h('div', { class: 'empty-title' }, '没有差异'), h('div', null, hiddenOnly ? '被忽略的文件已隐藏，没有其他差异' : (q.mode === 'working' ? '工作副本相对 BASE 没有改动' : '所选范围没有改动')))
        : null,
      truncated ? h('div', { class: 'st-foot' }, '差异内容过长，已截断；可用「导出补丁」保存完整内容。') : null);
  }

  /* ------------------------------ 渲染：追溯 ------------------------------ */

  function hueOf(n) {
    return 'hsl(' + ((Number(n) || 0) * 47) % 360 + ', 85%, 68%)';
  }

  function renderBlame() {
    if (!blame) {
      ui.fill(filesEl, h('div', { class: 'rail-empty' }, '—'));
      if (errorMsg) ui.fill(mainEl, h('div', { class: 'empty' }, h('div', { class: 'empty-ico' }, '⚠️'), h('div', null, errorMsg)));
      else if (!loading) ui.fill(mainEl, h('div', { class: 'empty' }, h('div', { class: 'empty-ico' }, '🕵️'), h('div', { class: 'empty-title' }, '追溯需要指定文件'), h('div', null, '在状态列表里右键一个文件 →「追溯」，或在上方填路径')));
      return;
    }
    const authors = {};
    blame.lines.forEach((l) => { const a = l.author || '—'; authors[a] = (authors[a] || 0) + 1; });
    const names = Object.keys(authors).sort((a, b) => authors[b] - authors[a]);
    ui.fill(filesEl,
      h('div', { class: 'diff-fileitem', style: { cursor: 'default' } }, h('span', { class: 'grow' }, '作者'), h('span', { class: 'dfi-stat' }, '行数')),
      names.map((a) => h('div', {
        class: 'diff-fileitem' + (blameAuthor === a ? ' active' : ''),
        onclick: () => { blameAuthor = blameAuthor === a ? '' : a; render(); }
      }, h('span', { class: 'nowrap grow' }, a), h('span', { class: 'dfi-stat' }, String(authors[a])))));
    const rows = blame.lines
      .filter((l) => !blameAuthor || (l.author || '—') === blameAuthor)
      .slice(0, MAX_ROWS)
      .map((l) => h('tr', null,
        h('td', {
          class: 'b-rev',
          style: { color: hueOf(l.revision) },
          title: '查看 r' + l.revision + ' 的改动',
          onclick: () => openRev(l.revision, blame.path)
        }, l.revision == null ? '' : 'r' + l.revision),
        h('td', { class: 'b-author', title: l.author }, l.author || '—'),
        h('td', { class: 'b-ln' }, String(l.no)),
        h('td', { class: 'b-code' }, l.text)));
    ui.fill(mainEl,
      h('div', { class: 'diff-file' },
        h('div', { class: 'df-head', style: { cursor: 'default' } },
          ui.icon('user'),
          h('span', { class: 'df-path' }, blame.path),
          blameAuthor ? h('span', { class: 'tag remote' }, '只看 ' + blameAuthor) : null,
          h('span', { class: 'df-stat' }, blame.lines.length + ' 行')),
        h('div', { class: 'df-body' }, h('table', { class: 'blame-table' }, h('tbody', null, rows)))),
      h('div', { class: 'st-foot' }, '点击版本号可以查看那一次提交的改动；点左侧作者可以只看他的行。'));
  }

  function render() {
    if (!root) return;
    statusByPath = new Map(workingEntries().map((entry) => [entry.path, entry]));
    renderToolbar();
    if (!state.project) {
      ui.fill(filesEl, h('div', { class: 'rail-empty' }, '—'));
      ui.fill(mainEl, h('div', { class: 'empty' }, h('div', { class: 'empty-ico' }, '🧭'), h('div', null, '还没有选择项目')));
      return;
    }
    if (q.mode === 'blame') renderBlame();
    else renderDiff();
  }

  /* ------------------------------ 生命周期 ------------------------------ */

  function init(el) {
    root = el;
    toolbarEl = h('div', { class: 'view-toolbar' });
    filesEl = h('div', { class: 'diff-files' });
    mainEl = h('div', { class: 'diff-main' });
    ui.fill(root,
      toolbarEl,
      h('div', { class: 'diff-wrap', style: { flex: '1 1 auto', minHeight: '0' } }, filesEl, mainEl));
    render();
  }

  function show() {
    if (dirty || key() !== loadedKey) load({});
    else render();
  }

  app.on('project', () => {
    q.path = '';
    q.rev = '';
    q.rev2 = '';
    parsed = null;
    blame = null;
    collapsed.clear();
    treeCollapsed.clear();
    activeIndex = -1;
    loadedKey = '';
    dirty = true;
    errorMsg = '';
    render();
    if (state.view === 'diff' && state.project) load({ reward: false });
  });

  app.on('committed', () => {
    if (q.mode !== 'working' && q.mode !== 'rev-working') return;
    dirty = true;
    if (state.view === 'diff') load({ reward: false });
  });
  app.on('terminal-leave', () => { if (q.mode === 'working' || q.mode === 'rev-working' || q.mode === 'blame') dirty = true; });
  app.on('svn-action', (event) => {
    if (!state.project || event.projectId !== state.project.id || (!workingMode() && q.mode !== 'blame')) return;
    dirty = true;
    if (state.view === 'diff') load({ reward: false });
  });
  app.on('status', () => { if (state.view === 'diff' && !loading && workingMode()) render(); });
  app.on('settings', () => { if (state.view === 'diff' && !loading && workingMode()) render(); });

  NS.views = NS.views || {};
  NS.views.diff = { init, show };
  NS.diff = { openWorking, openRev, openRange, openRevWorking, openBlame, reload };
})();
