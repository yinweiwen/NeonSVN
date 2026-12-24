/*
 * 忽略中心：提交忽略清单（全局 / 项目）、规则试算、从状态里快速添加、svn:ignore 属性查看。
 * 「提交忽略清单」影响 NeonSVN 的提交与状态显示，不会改动工作副本里的 svn:ignore。
 */
(function () {
  'use strict';
  const NS = window.NS;
  const app = NS.app;
  const ui = NS.ui;
  const h = ui.h;
  const C = NS.classify;
  const IG = NS.ignore;
  const state = app.state;

  let root = null;
  let toolbarEl = null;
  let wrapEl = null;

  let rules = { global: [], project: [], help: [] };
  let svnIgnores = [];
  let loadingProps = false;
  let testPath = '';
  let loadedFor = '';

  function projectId() { return state.project ? state.project.id : undefined; }

  /* ------------------------------ 数据 ------------------------------ */

  async function load() {
    try {
      rules = await app.call('ignore:list', { id: projectId() });
    } catch (e) {
      rules = { global: [], project: [], help: [] };
      ui.showError(e);
    }
    loadedFor = projectId() || '';
    render();
    loadSvnIgnores();
  }

  async function loadSvnIgnores() {
    if (!state.project) { svnIgnores = []; render(); return; }
    loadingProps = true;
    render();
    try {
      const r = await app.call('svn:proplist', { id: state.project.id, path: '.', recursive: true });
      svnIgnores = (r.targets || [])
        .filter((t) => t.props && t.props['svn:ignore'] != null)
        .map((t) => ({ path: t.path, value: t.props['svn:ignore'] }));
    } catch (e) {
      svnIgnores = [];
    } finally {
      loadingProps = false;
      render();
    }
  }

  async function afterChange() {
    app.emit('ignore-changed');
    try {
      rules = await app.call('ignore:list', { id: projectId() });
    } catch (e) { /* 保留旧值 */ }
    render();
    if (state.project) app.refreshStatus({ quiet: true, noReward: true }).catch(() => {});
  }

  async function add(scope, pattern) {
    const raw = String(pattern || '').trim();
    if (!raw) { ui.toast('先写一条规则', { kind: 'info' }); return; }
    if (scope === 'project' && !state.project) { ui.toast('先选择一个项目', { kind: 'info' }); return; }
    try {
      const r = await app.call('ignore:add', { scope, id: projectId(), pattern: raw });
      if (r.added === false) { ui.toast('这条规则已经在清单里了', { kind: 'info', icon: '🙈' }); return; }
      if (r.reward) app.playReward(r.reward);
      if (NS.audio) NS.audio.sfx('select');
      ui.toast('已加入' + (scope === 'project' ? '项目' : '全局') + '清单：' + raw, { kind: 'ok', icon: '🙈' });
      await afterChange();
    } catch (e) { ui.showError(e); }
  }

  async function remove(scope, pattern) {
    try {
      await app.call('ignore:remove', { scope, id: projectId(), pattern });
      if (NS.audio) NS.audio.sfx('tick');
      ui.toast('已移除规则：' + pattern, { kind: 'info', icon: '👁️' });
      await afterChange();
    } catch (e) { ui.showError(e); }
  }

  async function delSvnIgnore(dir) {
    try {
      await app.call('svn:propdel', { id: state.project.id, path: dir, name: 'svn:ignore' });
      ui.toast('已删除 ' + dir + ' 的 svn:ignore 属性', { kind: 'ok', icon: '🧹', sub: '属性改动需要提交后才会同步到仓库' });
      await app.refreshStatus({ quiet: true, noReward: true });
      await loadSvnIgnores();
    } catch (e) { ui.showError(e); }
  }

  async function syncSvnIgnore(item) {
    const base = item.path === '.' ? '' : item.path + '/';
    const lines = String(item.value || '').split('\n').map((x) => x.trim()).filter(Boolean);
    let n = 0;
    for (const line of lines) {
      const pattern = base + line.replace(/^\/+/, '');
      try {
        const r = await app.call('ignore:add', { scope: 'project', id: projectId(), pattern });
        if (r.added) n++;
      } catch (e) { /* 单条失败不影响其它 */ }
    }
    ui.toast(n ? '已把 ' + n + ' 条 svn:ignore 规则同步进项目清单' : '这些规则都已经在清单里了', { kind: 'ok', icon: '🙈' });
    await afterChange();
  }

  /* ------------------------------ 面板 ------------------------------ */

  function rulePanel(title, scope, hint) {
    const list = scope === 'project' ? rules.project : rules.global;
    const input = h('input', {
      type: 'text',
      placeholder: scope === 'project' ? '例如 *.log、build/、/config/local.yml' : '对所有项目生效，例如 .DS_Store',
      onkeydown: (e) => {
        if (e.key !== 'Enter') return;
        e.preventDefault();
        add(scope, input.value);
        input.value = '';
      }
    });
    return h('div', { class: 'panel' },
      h('div', { class: 'panel-title' }, ui.icon('ignore'), title, h('span', { class: 'grow' }), h('span', { class: 'sg-count' }, String(list.length))),
      h('div', { class: 'panel-body' },
        h('div', { class: 'ig-chips' },
          list.map((p) => h('span', { class: 'ig-chip' }, p, h('button', { title: '移除', onclick: () => remove(scope, p) }, ui.icon('close')))),
          list.length ? null : h('span', { class: 'faint' }, '还没有规则')),
        h('div', { class: 'ig-add' },
          h('div', { class: 'field' }, ui.icon('plus'), input),
          h('button', { class: 'btn sm', onclick: () => { add(scope, input.value); input.value = ''; } }, '添加')),
        h('div', { class: 'ig-help' }, hint)));
  }

  function testPanel() {
    const input = h('input', {
      type: 'text',
      value: testPath,
      placeholder: '输入工作副本里的相对路径试试，例如 logs/app.log',
      oninput: () => { testPath = input.value; renderTestResult(resultEl); }
    });
    const resultEl = h('div', { class: 'ig-help' });
    renderTestResult(resultEl);
    return h('div', { class: 'panel' },
      h('div', { class: 'panel-title' }, ui.icon('search'), '规则试算'),
      h('div', { class: 'panel-body' }, h('div', { class: 'field' }, ui.icon('file'), input), resultEl));
  }

  function renderTestResult(el) {
    const raw = String(testPath || '').trim();
    if (!raw) { ui.fill(el, h('span', { class: 'faint' }, '会显示这条路径被哪条规则命中。')); return; }
    const isDir = raw.endsWith('/');
    const p = raw.replace(/\/+$/, '');
    const all = rules.project.concat(rules.global);
    const hit = IG.compile(all).match(p, isDir);
    if (!hit) ui.fill(el, h('span', { class: 'add' }, '✓ 不会被忽略，可以提交'));
    else if (hit.negate) ui.fill(el, h('span', { class: 'add' }, '✓ 被反选规则 ' + hit.raw + ' 放行'));
    else ui.fill(el, h('span', { class: 'del' }, '✕ 会被忽略（规则 ' + hit.raw + '）'));
  }

  function quickPanel() {
    const entries = state.status
      ? state.status.entries.filter((e) => {
        const g = e.group || C.groupOf(e);
        return !e.artifactOf && (g === 'unversioned' || g === 'ignored' || e.commitIgnored);
      }).slice(0, 60)
      : [];
    const rows = entries.map((e) => {
      const sp = C.splitPath(e.path);
      const dot = sp.name.lastIndexOf('.');
      const ext = dot > 0 ? sp.name.slice(dot) : '';
      const code = C.codeOf(e);
      return h('div', { class: 'st-row' },
        h('span', { class: 'st-code c-' + (code.code.trim() || '~') }, code.text || '?'),
        ui.icon(e.isDir ? 'folder' : 'file'),
        h('div', { class: 'st-path' }, h('span', { class: 'dir' }, sp.dir), h('span', { class: 'name' }, sp.name)),
        h('div', { class: 'st-tags' }, e.commitIgnored ? h('span', { class: 'tag ign', title: '规则 ' + e.ignoreRule }, 'IGN') : null),
        h('div', { class: 'st-actions', style: { opacity: '1' } },
          h('button', { class: 'btn sm', title: '按文件名忽略', onclick: () => add('project', sp.name) }, '文件名'),
          h('button', { class: 'btn sm' + (ext ? '' : ' disabled'), title: '按扩展名忽略', onclick: () => add('project', '*' + ext) }, ext || '无扩展名'),
          e.isDir ? h('button', { class: 'btn sm', title: '忽略整个目录', onclick: () => add('project', e.path + '/') }, '目录') : null));
    });
    return h('div', { class: 'panel' },
      h('div', { class: 'panel-title' }, ui.icon('zap'), '从当前状态快速添加', h('span', { class: 'grow' }), h('span', { class: 'sg-count' }, String(entries.length))),
      h('div', { class: 'panel-body' },
        entries.length
          ? h('div', { class: 'ig-quick' }, rows)
          : h('div', { class: 'faint' }, state.project ? '当前没有被忽略或未版本化的文件' : '先选择一个项目')));
  }

  function svnPanel() {
    const rows = svnIgnores.map((it) => h('div', { class: 'ld-path', style: { height: 'auto', padding: '8px', alignItems: 'flex-start' } },
      ui.icon('folder'),
      h('div', { class: 'grow' },
        h('div', { class: 'mono' }, it.path === '.' ? '（项目根目录）' : it.path),
        h('div', { class: 'mono faint', style: { whiteSpace: 'pre-wrap', marginTop: '4px' } }, String(it.value || '').trim() || '（空）')),
      h('div', { class: 'st-actions', style: { opacity: '1' } },
        h('button', { class: 'btn sm', title: '把这些规则同步进项目提交忽略清单', onclick: () => syncSvnIgnore(it) }, '同步'),
        h('button', { class: 'btn sm danger', title: '删除这个目录的 svn:ignore 属性', onclick: () => delSvnIgnore(it.path) }, '删除'))));
    return h('div', { class: 'panel' },
      h('div', { class: 'panel-title' }, ui.icon('folder'), '工作副本里的 svn:ignore 属性', h('span', { class: 'grow' }), h('span', { class: 'sg-count' }, String(svnIgnores.length))),
      h('div', { class: 'panel-body' },
        loadingProps ? h('div', { class: 'empty', style: { padding: '16px' } }, h('span', { class: 'spinner' }), h('div', null, '正在扫描属性…'))
          : rows.length ? h('div', { class: 'ld-paths' }, rows)
            : h('div', { class: 'faint' }, state.project ? '工作副本里没有任何 svn:ignore 属性' : '先选择一个项目'),
        h('div', { class: 'ig-help' }, 'svn:ignore 只作用于所在目录的直接子项，并且要提交后才对别人生效；「提交忽略清单」用于本工具的提交与状态显示。')));
  }

  function helpPanel() {
    const rows = (rules.help || []).map((row) => h('tr', null, h('td', null, row[0]), h('td', null, row[1])));
    return h('div', { class: 'panel' },
      h('div', { class: 'panel-title' }, ui.icon('info'), '规则语法'),
      h('div', { class: 'panel-body' },
        h('div', { class: 'ig-help' },
          h('div', null, '语法与 .gitignore 类似，路径相对于项目根目录：'),
          h('table', null, h('tbody', null, rows)),
          h('div', { style: { marginTop: '8px' } }, '末尾 / 只匹配目录；以 / 开头或中间含 / 表示从根锚定；不含 / 表示任意层级都能命中；! 开头表示反选（放行）。'))));
  }

  /* ------------------------------ 渲染 ------------------------------ */

  function render() {
    if (!root) return;
    ui.fill(toolbarEl,
      h('span', { class: 'view-title' }, 'IGNORE'),
      h('button', { class: 'btn', onclick: load }, ui.icon('refresh'), '刷新'),
      h('span', { class: 'grow' }),
      h('span', { class: 'faint nowrap' }, '命中的文件不会进入提交，也可以在状态列表里右键快速添加'));
    ui.fill(wrapEl,
      rulePanel('项目清单 · ' + (state.project ? state.project.name : '未选择项目'), 'project', '只对当前项目生效。'),
      rulePanel('全局清单', 'global', '对所有项目生效，新项目默认继承。'),
      testPanel(),
      quickPanel(),
      svnPanel(),
      helpPanel());
  }

  function init(el) {
    root = el;
    toolbarEl = h('div', { class: 'view-toolbar' });
    wrapEl = h('div', { class: 'ig-wrap' });
    ui.fill(root, toolbarEl, h('div', { class: 'view-body' }, wrapEl));
    render();
  }

  function show() {
    if (loadedFor !== (projectId() || '')) load();
    else render();
  }

  app.on('project', () => {
    svnIgnores = [];
    loadedFor = '';
    render();
    if (state.view === 'ignore') load();
  });

  app.on('status', () => { if (state.view === 'ignore') render(); });
  app.on('ignore-changed', () => { if (state.view === 'ignore') load(); });

  NS.views = NS.views || {};
  NS.views.ignore = { init, show };
  NS.ignoreView = { load, add, remove };
})();
