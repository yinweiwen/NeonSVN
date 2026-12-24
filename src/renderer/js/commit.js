/*
 * 提交：提交计划预览（由主进程计算）、忽略清单快捷维护、搬运动画、结算。
 */
(function () {
  'use strict';
  const NS = window.NS;
  const app = NS.app;
  const ui = NS.ui;
  const h = ui.h;
  const C = NS.classify;
  const state = app.state;

  let rec = null;
  let running = false;
  let paths = [];
  let directory = null;
  let planRequest = 0;
  let plan = null;
  let rules = { global: [], project: [], help: [] };
  let filesEl = null;
  let msgEl = null;
  let submitBtn = null;
  let hintEl = null;
  let xpEl = null;
  let statsEl = null;
  let ignoreEl = null;
  let secEl = null;

  function lock(on) {
    if (!rec) return;
    rec.closable = !on;
    rec.el.style.pointerEvents = on ? 'none' : '';
    rec.panel.style.pointerEvents = on ? 'none' : '';
  }

  function projectId() { return state.project ? state.project.id : undefined; }

  /* ------------------------------ 忽略清单 ------------------------------ */

  async function loadRules() {
    try {
      rules = await app.call('ignore:list', { id: projectId() });
    } catch (e) {
      rules = { global: [], project: [], help: [] };
    }
    renderIgnore();
  }

  async function afterRulesChanged() {
    app.emit('ignore-changed');
    await loadRules();
    await loadPlan();
    if (state.project) app.refreshStatus({ quiet: true, noReward: true }).catch(() => {});
  }

  async function addRule(scope, pattern) {
    const raw = String(pattern || '').trim();
    if (!raw) return;
    if (scope === 'project' && !state.project) { ui.toast('先选择一个项目'); return; }
    try {
      const r = await app.call('ignore:add', { scope, id: projectId(), pattern: raw });
      if (r.added === false) { ui.toast('这条规则已经在清单里了', { kind: 'info', icon: '🙈' }); return; }
      if (r.reward) app.playReward(r.reward);
      if (NS.audio) NS.audio.sfx('select');
      ui.toast('已加入' + (scope === 'project' ? '项目' : '全局') + '忽略清单：' + raw, { kind: 'ok', icon: '🙈' });
      await afterRulesChanged();
    } catch (e) { ui.showError(e); }
  }

  async function removeRule(scope, pattern) {
    try {
      await app.call('ignore:remove', { scope, id: projectId(), pattern });
      ui.toast('已移除规则：' + pattern, { kind: 'info', icon: '👁️' });
      await afterRulesChanged();
    } catch (e) { ui.showError(e); }
  }

  function renderIgnore() {
    if (!ignoreEl) return;
    const chip = (scope, p) => h('span', {
      class: 'ig-chip',
      style: scope === 'global' ? { opacity: '.7' } : null,
      title: scope === 'global' ? '全局规则（对所有项目生效）' : '项目规则'
    }, p, h('button', { title: '移除这条规则', onclick: () => removeRule(scope, p) }, ui.icon('close')));
    const input = h('input', {
      type: 'text',
      placeholder: '新增规则：*.log、build/、/config/local.yml',
      onkeydown: (e) => {
        if (e.key !== 'Enter') return;
        e.preventDefault();
        addRule('project', input.value);
        input.value = '';
      }
    });
    ui.fill(ignoreEl,
      h('div', { class: 'ig-chips' },
        rules.project.map((p) => chip('project', p)),
        rules.global.map((p) => chip('global', p)),
        !rules.project.length && !rules.global.length ? h('span', { class: 'faint' }, '清单是空的：命中的文件不会进入提交') : null),
      h('div', { class: 'ig-add' },
        h('div', { class: 'field' }, ui.icon('ignore'), input),
        h('button', { class: 'btn sm', onclick: () => { addRule('project', input.value); input.value = ''; } }, '添加')),
      h('div', { class: 'faint', style: { marginTop: '8px', fontSize: '11px' } },
        '亮色规则属于当前项目，暗色规则是全局清单。改完会立刻重新计算提交计划。'));
  }

  /* ------------------------------ 提交计划 ------------------------------ */

  async function loadPlan() {
    if (!filesEl || !state.project) return;
    const request = ++planRequest;
    plan = null;
    if (submitBtn) submitBtn.classList.add('disabled');
    ui.fill(filesEl, h('div', { class: 'empty' }, h('span', { class: 'spinner' }), h('div', null, '正在计算提交计划…')));
    try {
      const r = await app.call('svn:commitPlan', { id: state.project.id, paths, directory });
      if (request !== planRequest) return;
      plan = r.plan;
      renderPlan();
    } catch (e) {
      if (request !== planRequest) return;
      plan = null;
      ui.showError(e);
      ui.fill(filesEl, h('div', { class: 'empty' }, h('div', { class: 'empty-ico' }, '⚠️'), h('div', null, e.message)));
    }
  }

  function codeFor(p) {
    if (plan.toAdd.indexOf(p) >= 0) return 'A';
    const e = byPath().get(p);
    if (!e) return 'M';
    const c = C.codeOf(e).code.trim();
    return c || 'M';
  }

  let byPathCache = null;
  function byPath() {
    if (!byPathCache) byPathCache = new Map((state.status ? state.status.entries : []).map((e) => [e.path, e]));
    return byPathCache;
  }

  function fileRow(p) {
    const sp = C.splitPath(p);
    const code = codeFor(p);
    const willAdd = plan.toAdd.indexOf(p) >= 0;
    const expand = plan.expandedDirs.indexOf(p) >= 0;
    return h('div', { class: 'cm-file' },
      h('span', { class: 'act act-' + code }, code),
      h('span', { class: 'nowrap' }, h('span', { class: 'faint' }, sp.dir), sp.name),
      h('span', { class: 'st-tags' },
        willAdd ? h('span', { class: 'tag remote' }, '将加入版本控制') : null,
        expand ? h('span', { class: 'tag dir', title: '提交时会自动展开这个目录，并跳过被忽略的文件' }, '自动展开') : null));
  }

  function blockedRow(b) {
    const sp = C.splitPath(b.path);
    return h('div', { class: 'cm-file blocked' },
      h('span', { class: 'act act-R' }, '✕'),
      h('span', { class: 'nowrap' }, h('span', { class: 'faint' }, sp.dir), sp.name),
      h('span', { class: 'cm-note' }, b.reason));
  }

  function renderPlan() {
    if (!plan || !filesEl) return;
    byPathCache = null;
    const rows = plan.targets.map(fileRow);
    const blocked = plan.blocked.map(blockedRow);
    ui.fill(filesEl,
      rows,
      blocked.length ? h('div', { class: 'cm-file blocked', style: { background: 'rgba(255,90,110,.06)' } }, h('span', { class: 'act' }), h('span', { class: 'cm-note' }, '以下 ' + blocked.length + ' 项不会提交')) : null,
      blocked,
      !rows.length && !blocked.length ? h('div', { class: 'empty' }, h('div', { class: 'empty-ico' }, '📭'), h('div', null, '所选内容没有可提交的改动')) : null);
    if (secEl) secEl.textContent = '将提交 ' + plan.targets.length + ' 个目标' + (plan.blocked.length ? ' · 跳过 ' + plan.blocked.length + ' 项' : '');
    renderXp();
    updateHint();
  }

  function renderXp() {
    if (!plan || !xpEl) return;
    const st = plan.stats;
    const base = NS.game && NS.game.REWARDS ? Math.round(NS.game.REWARDS.commit({ files: st.files, added: st.added, removed: st.removed })) : 0;
    const combo = state.game && state.game.combo && state.game.combo.alive ? state.game.combo.combo : 0;
    const mult = combo ? Math.min(2, 1 + 0.1 * combo) : 1;
    const xp = Math.round(base * mult);
    ui.fill(xpEl,
      ui.icon('star'),
      h('b', null, '+' + xp + ' XP'),
      h('span', { class: 'muted' }, mult > 1 ? '连击加成 ×' + mult.toFixed(1) : '提交后到账'));
    const stat = (label, value, cls) => h('div', { class: 'lv-stat' }, h('b', { class: cls || null }, value), label);
    ui.fill(statsEl,
      stat('文件', String(st.files)),
      stat('目录', String(st.dirs)),
      stat('新增行', '+' + st.added, 'add'),
      stat('删除行', '-' + st.removed, 'del'));
    if (submitBtn) submitBtn.classList.toggle('disabled', !plan.targets.length);
  }

  function updateHint() {
    if (!hintEl || !msgEl) return;
    const empty = !msgEl.value.trim();
    hintEl.textContent = empty ? '写一句提交说明再出发' : '⌘↵ 提交 · Esc 取消';
    hintEl.className = empty ? 'grow' : 'grow muted';
  }

  /* ------------------------------ 提交 ------------------------------ */

  async function playCarry() {
    if (!NS.fx || !filesEl || !submitBtn) return;
    const rows = Array.from(filesEl.querySelectorAll('.cm-file')).slice(0, 26);
    const to = ui.centerOf(submitBtn);
    if (NS.fx.portal) NS.fx.portal.show(to.x, to.y, 30);
    if (NS.audio) NS.audio.sfx('crate');
    const jobs = rows.map((row, i) => {
      const c = ui.centerOf(row);
      const code = (row.querySelector('.act') || {}).textContent || '';
      return NS.fx.carry({
        from: c,
        to: to,
        label: code === 'A' ? '＋' : code === 'D' ? '－' : '📦',
        color: i % 2 ? '#3ef2ff' : '#ff4fd8',
        delay: i * 45,
        duration: 520
      });
    });
    await Promise.race([
      Promise.all(jobs),
      new Promise((resolve) => setTimeout(resolve, 1500))
    ]);
    if (NS.fx.portal) NS.fx.portal.hide();
  }

  function rewardChips(r) {
    const chips = [];
    if (r.xp) chips.push(h('span', { class: 'chip on' }, '✨ +' + r.xp + ' XP'));
    if (r.combo > 1) chips.push(h('span', { class: 'chip on' }, '🔥 连击 ×' + r.combo));
    if (r.mult > 1) chips.push(h('span', { class: 'chip on' }, '×' + r.mult.toFixed(1) + ' 加成'));
    (r.questsDone || []).forEach((q) => chips.push(h('span', { class: 'chip on' }, '🎯 ' + q.name + ' +' + q.reward)));
    (r.unlocked || []).forEach((a) => chips.push(h('span', { class: 'chip on' }, a.icon + ' ' + a.name)));
    return chips;
  }

  function showResult(r) {
    if (!rec) return;
    const res = r.reward && r.reward.result ? r.reward.result : {};
    const foot = rec.panel.querySelector('.ov-foot');
    ui.fill(rec.body, h('div', { class: 'cm-result' },
      h('div', { class: 'rev' }, 'r' + r.revision),
      h('div', { class: 'sub' }, '已送达仓库 · ' + r.committed.length + ' 个目标 · ' + r.stats.files + ' 个文件'),
      h('div', { class: 'rewards' }, rewardChips(res)),
      r.excluded && r.excluded.length
        ? h('div', { class: 'cm-excluded' },
          h('div', null, '提交时按忽略清单跳过了 ' + r.excluded.length + ' 个文件：'),
          r.excluded.slice(0, 12).map((x) => h('div', { class: 'mono faint' }, x.path + '  ←  ' + x.rule)),
          r.excluded.length > 12 ? h('div', { class: 'faint' }, '… 共 ' + r.excluded.length + ' 个') : null)
        : null,
      r.dropped && r.dropped.length
        ? h('div', { class: 'cm-excluded' },
          h('div', null, '这些目录里只有被忽略的文件，没有提交：'),
          r.dropped.map((d) => h('div', { class: 'mono faint' }, d)))
        : null,
      h('div', { class: 'map-actions', style: { justifyContent: 'center' } },
        h('button', { class: 'btn', onclick: () => { app.closeOverlay('commit'); app.setView('log'); } }, ui.icon('history'), '查看历史'),
        h('button', { class: 'btn primary', onclick: () => app.closeOverlay('commit') }, ui.icon('check'), '继续搬砖'))));
    if (foot) {
      ui.fill(foot, h('span', { class: 'grow muted' }, '提交完成'));
    }
    lock(false);
  }

  async function submit() {
    if (running || !plan) return;
    const message = msgEl ? msgEl.value.trim() : '';
    if (!message) {
      ui.toast('写一句提交说明吧', { kind: 'info', icon: '✍️' });
      if (msgEl) msgEl.focus();
      return;
    }
    if (!plan.targets.length) {
      ui.toast('没有可提交的内容', { kind: 'info' });
      return;
    }
    running = true;
    lock(true);
    if (NS.fx) NS.fx.setMood('busy');
    try {
      await playCarry();
    } catch (e) { /* 动画失败不影响提交 */ }
    app.busy('提交中…');
    const off = app.on('progress', (m) => { if (m && m.line) app.setStatus(m.line); });
    try {
      const r = await app.call('svn:commit', { id: state.project.id, paths, directory, message });
      off();
      if (NS.audio) NS.audio.sfx('commit');
      if (NS.fx) {
        NS.fx.setMood('success');
        NS.fx.confetti({ count: 100 });
        setTimeout(() => { if (NS.fx && !state.busy) NS.fx.setMood('idle'); }, 1600);
      }
      app.idle('已提交 r' + r.revision);
      showResult(r);
      app.playReward(r.reward);
      app.emit('committed', r);
      await app.refreshStatus({ quiet: true, noReward: true });
    } catch (e) {
      off();
      app.idle(e.message, true);
      ui.showError(e);
      lock(false);
    } finally {
      running = false;
    }
  }

  /* ------------------------------ 入口 ------------------------------ */

  function open(opts) {
    opts = opts || {};
    if (running) return;
    if (!state.project) { ui.toast('先选择一个项目'); return; }
    directory = opts.directory == null ? null : opts.directory;
    const sel = directory != null ? [] : (opts.paths ? opts.paths.slice() : (NS.status ? NS.status.selection() : []));
    if (!sel.length && directory == null) {
      ui.toast('先在状态列表里勾选要提交的文件', { kind: 'info', icon: '☑️' });
      return;
    }
    paths = sel;
    plan = null;
    byPathCache = null;

    filesEl = h('div', { class: 'cm-files' });
    msgEl = h('textarea', { class: 'area cm-msg', placeholder: '这次搬运了什么？', oninput: updateHint });
    secEl = h('span', { class: 'cm-sec' }, '将提交');
    hintEl = h('span', { class: 'grow' }, '');
    xpEl = h('div', { class: 'cm-xp' });
    statsEl = h('div', { class: 'lv-stats' });
    ignoreEl = h('div', { class: 'cm-ignore' });
    submitBtn = h('button', { class: 'btn primary', onclick: submit }, ui.icon('send'), '提交', h('span', { class: 'kbd' }, '⌘↵'));

    const recent = (state.messages || []).slice(0, 8);
    const body = h('div', { class: 'cm-wrap' },
      h('div', { class: 'cm-left' },
        directory != null ? h('div', { class: 'cm-scope nowrap', title: directory }, ui.icon('folder'), '目录范围：' + (directory === '.' ? '整个工作副本' : directory)) : null,
        secEl,
        filesEl,
        h('div', { class: 'cm-sec' }, '提交说明'),
        msgEl,
        recent.length
          ? h('div', { class: 'cm-recent' }, recent.map((m) => h('button', {
            class: 'chip',
            title: m,
            onclick: () => { msgEl.value = m; updateHint(); msgEl.focus(); }
          }, ui.icon('history'), h('span', { class: 'nowrap', style: { maxWidth: '260px' } }, m))))
          : null),
      h('div', { class: 'cm-right' },
        h('div', { class: 'cm-sec' }, '预计奖励'),
        xpEl,
        statsEl,
        h('div', { class: 'cm-sec' }, '提交忽略清单'),
        ignoreEl));

    rec = app.openOverlay({
      id: 'commit',
      cls: 'xwide',
      title: '提交到仓库 · ' + state.project.name,
      icon: 'commit',
      body,
      foot: [
        hintEl,
        h('button', { class: 'btn', onclick: () => { if (!running) app.closeOverlay('commit'); } }, '取消'),
        submitBtn
      ],
      onKey: (e) => {
        if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { submit(); return true; }
        return false;
      },
      onClose: () => {
        planRequest++;
        rec = null;
        running = false;
        if (NS.fx && NS.fx.portal) NS.fx.portal.hide();
      }
    });

    renderIgnore();
    loadRules();
    loadPlan();
    updateHint();
    setTimeout(() => { if (msgEl) msgEl.focus(); }, 60);
  }

  NS.commit = { open, submit };
})();
