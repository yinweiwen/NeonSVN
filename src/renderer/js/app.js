/*
 * 应用内核：状态、IPC、路由（视图/浮层）、HUD、游戏结算动画、全局快捷键。
 * 各功能模块通过 NS.app 协作，通过 NS.app.on(type, cb) 订阅事件。
 */
(function () {
  'use strict';
  const NS = (window.NS = window.NS || {});
  const ui = NS.ui;
  const h = ui.h;
  const $ = (s, r) => (r || document).querySelector(s);
  const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));

  const state = {
    ready: false,
    svnVersion: '',
    appVersion: '',
    home: '',
    projects: [],
    activeId: null,
    prevId: null,
    project: null,
    info: null,
    status: null,
    settings: {},
    game: null,
    messages: [],
    view: 'status',
    busy: null,
    badges: {},
    comboAt: 0
  };

  const listeners = {};
  const overlays = [];
  NS.views = NS.views || {};

  /** 订阅事件，返回取消订阅函数。 */
  function on(type, cb) {
    const list = listeners[type] || (listeners[type] = []);
    list.push(cb);
    return () => {
      const i = list.indexOf(cb);
      if (i >= 0) list.splice(i, 1);
    };
  }

  function emit(type, payload) {
    (listeners[type] || []).forEach((cb) => {
      try { cb(payload); } catch (e) { console.error('listener failed', type, e); }
    });
  }

  async function call(name, payload) {
    const r = await window.ns.call(name, payload || {});
    if (!r || !r.ok) {
      const info = (r && r.error) || {};
      const e = new Error(info.message || '调用失败：' + name);
      e.code = info.code || '';
      e.hint = info.hint || '';
      throw e;
    }
    return r.data;
  }

  /* ------------------------------ 设置 / 音频 / 特效 ------------------------------ */

  function applySettings() {
    const s = state.settings;
    if (NS.audio) {
      NS.audio.setMusicVolume(s.musicVolume);
      NS.audio.setSfxVolume(s.sfxVolume);
      NS.audio.setMusic(!!s.music);
    }
    if (NS.fx) NS.fx.setQuality(s.animations === 'reduced' ? 'reduced' : 'full');
    document.body.classList.toggle('reduced', s.animations === 'reduced');
    const b = $('#btn-music');
    b.classList.toggle('on', !!s.music);
    b.classList.toggle('off', !s.music);
    ui.fill(b, ui.icon(s.music ? 'music' : 'mute'));
  }

  function unlockAudio() {
    if (NS.audio) NS.audio.unlock();
  }
  window.addEventListener('pointerdown', unlockAudio, true);
  window.addEventListener('keydown', unlockAudio, true);

  async function setSetting(key, value) {
    const r = await call('settings:set', { key, value });
    state.settings = r.settings;
    applySettings();
    emit('settings', state.settings);
    if (key === 'showIgnored') {
      refreshStatus().catch(() => {});
      call('projects:badges').catch(() => {});
    }
    return r.settings;
  }

  function visibleStatusSummary(status) {
    if (!status) return null;
    const entries = (status.entries || []).filter((e) => !e.artifactOf);
    if (state.settings.showIgnored) return NS.classify.summarize(entries);
    return NS.classify.summarize(entries.filter((e) => NS.classify.isConflicted(e) || (!e.commitIgnored && NS.classify.groupOf(e) !== 'ignored')));
  }

  function toggleMusic() {
    const v = !state.settings.music;
    setSetting('music', v).then(() => {
      if (NS.audio) NS.audio.sfx('toggle');
      ui.toast(v ? '背景音乐已开启' : '背景音乐已关闭', { kind: 'info', icon: v ? '🎵' : '🔇', ms: 1600 });
    }).catch(ui.showError);
  }

  /* ------------------------------ HUD ------------------------------ */

  const TAB_LABEL = { status: '状态', log: '历史', diff: '对比', ignore: '忽略', terminal: '终端' };
  const TAB_ICON = { status: 'zap', log: 'history', diff: 'diff', ignore: 'ignore', terminal: 'terminal' };

  function initHud() {
    $$('#tabs .tab').forEach((t) => {
      const v = t.dataset.view;
      ui.fill(t, ui.icon(TAB_ICON[v]), h('span', null, TAB_LABEL[v]), v === 'status' ? h('span', { class: 'tab-count' }, '0') : null);
    });
    $('#btn-prev').appendChild(ui.icon('left'));
    $('#btn-prev').addEventListener('click', () => switchToPrev());
    $('#proj-pill').addEventListener('click', () => NS.projects && NS.projects.openMap());
    $('#btn-quests .quest-ico').appendChild(ui.icon('trophy'));
    $('#btn-quests').addEventListener('click', () => NS.quests && NS.quests.open());
    $('#btn-music').addEventListener('click', toggleMusic);
    $('#btn-settings').addEventListener('click', openSettings);
    $$('#tabs .tab').forEach((t) => t.addEventListener('click', () => setView(t.dataset.view)));
  }

  function renderHud() {
    const pill = $('#proj-pill');
    const p = state.project;
    if (p) {
      pill.classList.remove('no-project');
      ui.fill(pill,
        ui.icon('package'),
        h('span', { class: 'pp-name nowrap' }, p.name),
        state.info && state.info.revision != null ? h('span', { class: 'pp-rev' }, 'r' + state.info.revision) : null,
        state.info && state.info.relativeUrl ? h('span', { class: 'pp-branch nowrap' }, state.info.relativeUrl) : null);
    } else {
      pill.classList.add('no-project');
      ui.fill(pill, ui.icon('package'), h('span', null, '选择项目'));
    }
    $$('#tabs .tab').forEach((t) => t.classList.toggle('active', t.dataset.view === state.view));
    const vis = visibleStatusSummary(state.status);
    const changed = vis ? vis.changed : 0;
    const count = $('#tabs .tab[data-view="status"] .tab-count');
    if (count) count.textContent = String(changed);
    const g = state.game;
    if (!g) return;
    $('#xp .xp-lv').textContent = 'Lv.' + g.level;
    $('#xp .xp-bar i').style.width = Math.round(g.progress * 100) + '%';
    $('#xp .xp-title').textContent = g.title;
    $('#xp .xp-num').textContent = g.cur + ' / ' + g.need;
    const left = g.quests.filter((q) => !q.done).length;
    const qc = $('#btn-quests .quest-count');
    qc.textContent = String(left);
    qc.classList.toggle('zero', left === 0);
    renderCombo();
  }

  function renderCombo() {
    const g = state.game;
    const el = $('#combo');
    if (!g || !g.combo || !g.combo.alive) {
      el.hidden = true;
      return;
    }
    const remain = Math.max(0, g.combo.remain - (Date.now() - state.comboAt));
    if (remain <= 0) {
      el.hidden = true;
      call('game:summary').then((r) => {
        state.game = r.summary;
        state.comboAt = Date.now();
        renderHud();
      }).catch(() => {});
      return;
    }
    el.hidden = false;
    el.querySelector('.combo-num').textContent = '×' + g.combo.combo;
    el.querySelector('.combo-bar i').style.transform = 'scaleX(' + (remain / g.combo.window).toFixed(3) + ')';
  }

  setInterval(renderCombo, 1000);

  /* ------------------------------ 状态栏 / 忙碌 ------------------------------ */

  function setStatus(msg, isErr) {
    const el = $('#sb-msg');
    el.textContent = msg || '';
    el.classList.toggle('err', !!isErr);
  }

  function busy(text, opId) {
    state.busy = { text, opId: opId || null };
    ui.fill($('#sb-right'),
      h('span', { class: 'spinner' }),
      h('span', { class: 'nowrap' }, text),
      opId ? h('button', { class: 'btn sm', onclick: () => call('svn:cancel', { opId }).catch(() => {}) }, '取消') : null);
    if (NS.audio) NS.audio.setIntensity(3);
    if (NS.fx) NS.fx.setMood('busy');
  }

  function idle(msg, isErr) {
    state.busy = null;
    $('#sb-right').replaceChildren();
    if (msg) setStatus(msg, isErr);
    if (NS.audio) NS.audio.setIntensity(1);
    if (NS.fx) NS.fx.setMood('idle');
  }

  /* ------------------------------ 游戏结算动画 ------------------------------ */

  function showLevelBanner(lv) {
    const el = h('div', { class: 'lvl-banner' },
      h('div', { class: 'lb-top' }, 'LEVEL UP'),
      h('div', { class: 'lb-lv' }, 'Lv.' + lv.to),
      h('div', { class: 'lb-title' }, lv.title));
    document.body.appendChild(el);
    if (NS.fx) NS.fx.confetti({ count: 120 });
    if (NS.audio) NS.audio.sfx('levelup');
    setTimeout(() => el.remove(), 3400);
  }

  function playReward(reward) {
    if (!reward) return;
    const r = reward.result || reward;
    if (reward.summary) {
      state.game = reward.summary;
      state.comboAt = Date.now();
      renderHud();
    }
    if (r.xp > 0) {
      const xpEl = $('#xp');
      xpEl.classList.remove('bump');
      void xpEl.offsetWidth;
      xpEl.classList.add('bump');
      const c = ui.centerOf(xpEl);
      if (NS.fx) {
        NS.fx.floatText(c.x, c.y + 26, '+' + r.xp + ' XP', { color: '#ffc24b', size: 16, life: 1.2 });
        NS.fx.burst(c.x, c.y + 8, { color: '#ffc24b', count: 12, power: 3 });
      }
      if (NS.audio) NS.audio.sfx('coin');
    }
    (r.unlocked || []).forEach((a, i) => {
      setTimeout(() => {
        ui.toast('成就解锁：' + a.name, { kind: 'ach', icon: a.icon, sub: a.desc, ms: 5200 });
        if (NS.audio) NS.audio.sfx('achievement');
      }, 350 + i * 500);
    });
    (r.questsDone || []).forEach((q, i) => {
      setTimeout(() => {
        ui.toast('任务完成：' + q.name, { kind: 'xp', icon: '🎯', sub: '+' + q.reward + ' XP' });
        if (NS.audio) NS.audio.sfx('quest');
      }, 250 + i * 400);
    });
    if (r.levelUp) setTimeout(() => showLevelBanner(r.levelUp), 300);
    if (r.bonusReady) setTimeout(() => ui.toast('今日任务全部完成！去任务中心（⌘J）开宝箱', { kind: 'ach', icon: '🎁', ms: 6000 }), 900);
    emit('reward', r);
  }

  /* ------------------------------ 浮层 ------------------------------ */

  function openOverlay(opts) {
    if (opts.id && isOverlayOpen(opts.id)) closeOverlay(opts.id);
    const backdrop = h('div', {
      class: 'ov-backdrop',
      onmousedown: (e) => {
        if (e.target === backdrop && opts.closable !== false) closeOverlay(opts.id);
      }
    });
    const panel = h('div', { class: 'ov-panel ' + (opts.cls || '') });
    if (opts.title) {
      panel.appendChild(h('div', { class: 'ov-head' },
        h('div', { class: 'ov-title' }, opts.icon ? ui.icon(opts.icon) : null, opts.title),
        opts.headExtra || null,
        opts.closable === false ? null : h('button', { class: 'icon-btn', title: '关闭（Esc）', onclick: () => closeOverlay(opts.id) }, ui.icon('close'))));
    }
    const body = h('div', { class: 'ov-body' });
    if (opts.body) body.appendChild(opts.body);
    panel.appendChild(body);
    if (opts.foot) panel.appendChild(h('div', { class: 'ov-foot' }, opts.foot));
    backdrop.appendChild(panel);
    $('#overlays').appendChild(backdrop);
    const rec = { id: opts.id, el: backdrop, panel, body, onClose: opts.onClose, closable: opts.closable !== false, onKey: opts.onKey };
    overlays.push(rec);
    if (NS.audio) NS.audio.sfx('open');
    return rec;
  }

  function closeOverlay(id) {
    const i = id ? overlays.findIndex((o) => o.id === id) : overlays.length - 1;
    if (i < 0) return false;
    const rec = overlays.splice(i, 1)[0];
    rec.el.remove();
    if (NS.audio) NS.audio.sfx('close');
    if (rec.onClose) rec.onClose();
    return true;
  }

  function isOverlayOpen(id) { return overlays.some((o) => o.id === id); }
  function topOverlay() { return overlays[overlays.length - 1] || null; }

  function confirmDialog(o) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (v) => {
        if (done) return;
        done = true;
        closeOverlay('confirm');
        resolve(v);
      };
      openOverlay({
        id: 'confirm',
        title: o.title,
        icon: o.icon || 'warn',
        body: h('div', null,
          h('div', null, o.message),
          o.detail ? h('div', { class: 'muted mono', style: { marginTop: '10px', whiteSpace: 'pre-wrap', maxHeight: '180px', overflow: 'auto' } }, o.detail) : null),
        foot: [
          h('span', { class: 'grow' }),
          h('button', { class: 'btn', onclick: () => finish(false) }, o.cancelText || '取消'),
          h('button', { class: 'btn ' + (o.danger ? 'danger' : 'primary'), onclick: () => finish(true) }, o.okText || '确定')
        ],
        onClose: () => { if (!done) { done = true; resolve(false); } }
      });
    });
  }

  function promptDialog(o) {
    return new Promise((resolve) => {
      let done = false;
      const input = h('input', { type: 'text', value: o.value || '', placeholder: o.placeholder || '' });
      const finish = (v) => {
        if (done) return;
        done = true;
        closeOverlay('prompt');
        resolve(v);
      };
      const rec = openOverlay({
        id: 'prompt',
        title: o.title,
        icon: o.icon || 'info',
        body: h('div', null, o.label ? h('div', { class: 'muted', style: { marginBottom: '8px' } }, o.label) : null, h('div', { class: 'field' }, input)),
        foot: [h('span', { class: 'grow' }), h('button', { class: 'btn', onclick: () => finish(null) }, '取消'), h('button', { class: 'btn primary', onclick: () => finish(input.value) }, o.okText || '确定')],
        onKey: (e) => {
          if (e.key === 'Enter') { finish(input.value); return true; }
          return false;
        },
        onClose: () => { if (!done) { done = true; resolve(null); } }
      });
      setTimeout(() => {
        input.focus();
        input.select();
      }, 30);
      return rec;
    });
  }

  /* ------------------------------ 视图路由 ------------------------------ */

  function setView(name, opts) {
    if (!NS.views[name]) name = 'status';
    const prev = state.view;
    if (prev === 'terminal' && name !== 'terminal' && state.project) {
      const id = state.project.id;
      emit('terminal-leave');
      refreshStatus({ quiet: true, noReward: true }).catch(ui.showError);
      call('svn:info', { id }).then((r) => {
        if (!state.project || state.project.id !== id) return;
        state.info = r.info;
        state.project = Object.assign({}, state.project, { info: r.info });
        upsertProject(state.project);
        renderHud();
      }).catch(() => {});
    }
    state.view = name;
    $$('.view').forEach((el) => el.classList.toggle('active', el.id === 'view-' + name));
    renderHud();
    const v = NS.views[name];
    if (v && v.show) v.show(opts || {});
    if (prev !== name && NS.audio) NS.audio.sfx('tab');
    emit('view', name);
  }

  function toggleRail() {
    $('#body').classList.toggle('rail-off');
    if (NS.audio) NS.audio.sfx('toggle');
  }

  /* ------------------------------ 项目 ------------------------------ */

  function projectById(id) { return state.projects.find((p) => p.id === id) || null; }

  function upsertProject(p) {
    const i = state.projects.findIndex((x) => x.id === p.id);
    if (i >= 0) state.projects[i] = p;
    else state.projects.push(p);
    emit('projects', state.projects);
  }

  function removeProjectLocal(id) {
    state.projects = state.projects.filter((p) => p.id !== id);
    if (state.activeId === id) {
      state.activeId = null;
      state.project = null;
      state.info = null;
      state.status = null;
    }
    emit('projects', state.projects);
    emit('project', state.project);
    renderHud();
  }

  let statusSeq = 0;

  async function refreshStatus(opts) {
    opts = opts || {};
    if (!state.project) return null;
    const id = state.project.id;
    const seq = ++statusSeq;
    if (!opts.quiet) busy('读取状态…');
    try {
      const r = await call('svn:status', { id, showIgnored: state.settings.showIgnored, remote: !!opts.remote });
      if (seq !== statusSeq || !state.project || state.project.id !== id) return null;
      const prev = state.status;
      state.status = r.status;
      emit('status', r.status);
      const s = visibleStatusSummary(r.status);
      state.badges[id] = { id, changed: s.changed, conflicts: s.conflicted, ok: true };
      emit('badge', state.badges[id]);
      renderHud();
      const prevVis = visibleStatusSummary(prev);
      if (!opts.noReward && s.changed === 0 && s.unversioned === 0 && (!prevVis || prevVis.changed > 0)) {
        try { playReward(await call('game:action', { action: 'cleanTree', payload: {} })); } catch (e) { /* 奖励失败不影响主流程 */ }
      }
      if (!opts.quiet) {
        idle('状态已刷新：' + s.changed + ' 处改动 · ' + s.unversioned + ' 个未版本化' + (r.status.against ? ' · 仓库 r' + r.status.against : ''));
        if (opts.remote && r.status.against) {
          const behind = r.status.entries.filter((e) => e.remote && (e.remote.item !== 'none' || e.remote.props !== 'none')).length;
          ui.toast(behind ? '远端有 ' + behind + ' 处更新，建议执行「更新」' : '已是最新（仓库 r' + r.status.against + '）', { kind: behind ? 'info' : 'ok', icon: behind ? '☁️' : '✅' });
        }
      }
      return r.status;
    } catch (e) {
      if (opts.quiet) throw e;
      ui.showError(e);
      idle(e.message, true);
      return null;
    } finally {
      if (!opts.quiet && state.busy && state.busy.text === '读取状态…') idle();
    }
  }

  async function switchProject(id, opts) {
    opts = opts || {};
    const p = state.projects.find((x) => x.id === id);
    if (!p) return false;
    if (state.busy) {
      ui.toast('有操作正在进行，请稍候再切换');
      return false;
    }
    const changed = state.activeId !== id;
    if (changed && !opts.silent) {
      if (NS.fx) {
        NS.fx.setMood('warp');
        setTimeout(() => { if (NS.fx && !state.busy) NS.fx.setMood('idle'); }, 800);
      }
      if (NS.audio) NS.audio.sfx('warp');
      const stage = $('#stage');
      if (stage.animate) stage.animate([{ opacity: 1, transform: 'scale(1)' }, { opacity: 0, transform: 'scale(.985) translateX(-18px)' }], { duration: 150, easing: 'ease-out' });
    }
    busy('切换到 ' + p.name + ' …');
    try {
      const r = await call('projects:activate', { id });
      state.activeId = r.activeId;
      state.prevId = r.prevId;
      state.project = r.project;
      state.info = r.info;
      state.status = null;
      upsertProject(r.project);
      window.ns.call('win:title', { title: p.name + ' — NeonSVN' }).catch(() => {});
      emit('project', state.project);
      await refreshStatus({ quiet: true, noReward: opts.silent });
      if (changed && !opts.silent) {
        try { playReward(await call('game:action', { action: 'switchProject', payload: {} })); } catch (e) { /* ignore */ }
      }
      idle(p.path);
      return true;
    } catch (e) {
      ui.showError(e);
      idle(e.message, true);
      return false;
    }
  }

  function switchToPrev() {
    const prev = state.prevId && projectById(state.prevId);
    if (!prev) {
      ui.toast('没有上一个项目');
      return;
    }
    switchProject(prev.id);
  }

  /* ------------------------------ 常用 svn 动作 ------------------------------ */

  async function updateProject(opts) {
    if (!state.project) return null;
    const p = state.project;
    const opId = 'update-' + Date.now();
    busy('更新 ' + p.name + ' …', opId);
    try {
      const r = await call('svn:update', { id: p.id, revision: opts && opts.revision });
      try {
        const info = await call('svn:info', { id: p.id });
        state.info = info.info;
        const proj = projectById(p.id);
        if (proj) proj.info = info.info;
      } catch (e) { /* ignore */ }
      await refreshStatus({ quiet: true, noReward: true });
      playReward(r.reward);
      if (NS.audio) NS.audio.sfx('update');
      if (NS.fx) {
        const c = ui.centerOf($('#proj-pill'));
        NS.fx.burst(c.x, c.y, { color: '#4dffb0', count: 26, power: 4 });
        NS.fx.floatText(c.x, c.y + 24, 'r' + r.revision, { color: '#4dffb0', size: 18 });
      }
      if (r.conflicts.length) {
        ui.toast('更新完成，但有 ' + r.conflicts.length + ' 个冲突待解决', { kind: 'err', sub: r.conflicts.slice(0, 4).join('、') });
      } else {
        ui.toast('已更新到 r' + r.revision, { kind: 'ok', icon: '📡', sub: r.changed.length ? r.changed.length + ' 个文件有变化' : '没有新变化' });
      }
      emit('updated', r);
      idle('更新完成：r' + r.revision);
      return r;
    } catch (e) {
      ui.showError(e);
      idle(e.message, true);
      return null;
    }
  }

  async function cleanupProject(opts) {
    if (!state.project) return null;
    const p = state.project;
    if (opts && (opts.removeUnversioned || opts.removeIgnored)) {
      const ok = await confirmDialog({
        title: '清理并删除文件',
        message: '将永久删除工作副本里的' + (opts.removeUnversioned ? '未版本化文件' : '') + (opts.removeUnversioned && opts.removeIgnored ? '和' : '') + (opts.removeIgnored ? '被忽略的文件' : '') + '，无法恢复。',
        danger: true,
        okText: '删除并清理'
      });
      if (!ok) return null;
    }
    busy('清理工作副本…');
    try {
      const r = await call('svn:cleanup', { id: p.id, removeUnversioned: !!(opts && opts.removeUnversioned), removeIgnored: !!(opts && opts.removeIgnored) });
      await refreshStatus({ quiet: true, noReward: true });
      playReward(r.reward);
      if (NS.audio) NS.audio.sfx('select');
      ui.toast('清理完成', { kind: 'ok', icon: '🧹' });
      idle('清理完成');
      return r;
    } catch (e) {
      ui.showError(e);
      idle(e.message, true);
      return null;
    }
  }

  const ACTS = {
    revert: { label: '还原', confirm: '将撤销所选路径未提交的版本化改动。新增但尚未提交的文件会变回未版本化文件。', danger: true, okText: '还原', call: (id, paths, x) => call('svn:revert', { id, paths, recursive: !!x.recursive }) },
    add: { label: '添加', call: (id, paths) => call('svn:add', { id, paths }) },
    delete: { label: '删除', confirm: '版本化文件会从版本库中删除（提交后生效）；未版本化文件会直接从磁盘删除。', danger: true, okText: '删除', call: (id, paths) => call('svn:delete', { id, paths }) },
    resolve: { label: '解决冲突', call: (id, paths, x) => call('svn:resolve', { id, paths, accept: (x && x.accept) || 'working' }) }
  };

  async function act(kind, paths, extra) {
    if (!state.project || !paths || !paths.length) return null;
    const projectId = state.project.id;
    const def = ACTS[kind];
    extra = extra || {};
    if (def.confirm) {
      const ok = await confirmDialog({
        title: def.label + ' ' + paths.length + ' 项',
        message: kind === 'revert' && extra.recursive ? '将还原所选目录及子目录内的全部版本化本地改动，未提交的修改将丢失。' : def.confirm,
        detail: paths.slice(0, 15).join('\n') + (paths.length > 15 ? '\n… 共 ' + paths.length + ' 项' : ''),
        danger: def.danger,
        okText: def.okText
      });
      if (!ok) return null;
    }
    if (!state.project || state.project.id !== projectId) { ui.toast('项目已切换，请重新选择操作目标'); return null; }
    busy(def.label + '中…');
    try {
      const r = await def.call(projectId, paths, extra);
      await refreshStatus({ quiet: true, noReward: true });
      playReward(r.reward);
      if (NS.audio) NS.audio.sfx('select');
      if (kind === 'resolve' && r.unresolved && r.unresolved.length) {
        const message = '已解决 ' + r.resolved.length + ' 项，仍有 ' + r.unresolved.length + ' 项冲突';
        ui.toast(message, { kind: 'err', sub: r.warning || r.unresolved.join('、') });
        idle(message, true);
      } else {
        const count = kind === 'resolve' && r.resolved ? r.resolved.length : paths.length;
        idle(def.label + '完成：' + count + ' 项');
      }
      emit('svn-action', { kind, projectId, paths });
      return r;
    } catch (e) {
      if (state.project && state.project.id === projectId) {
        await refreshStatus({ quiet: true, noReward: true }).catch(() => {});
        emit('svn-action', { kind, projectId, paths });
      }
      ui.showError(e);
      idle(e.message, true);
      return null;
    }
  }

  /* ------------------------------ 连接诊断 ------------------------------ */

  function netCheckLine(s) {
    return h('div', { class: 'netcheck-line' + (s.ok ? '' : ' bad') },
      h('span', { class: 'netcheck-dot' }, s.ok ? '✓' : '✗'),
      h('div', { class: 'grow' },
        h('div', null, h('b', null, s.name), h('span', { class: 'muted' }, '  ' + (s.detail || ''))),
        s.hint ? h('div', { class: 'netcheck-hint' }, '→ ' + s.hint) : null,
        s.action === 'privacy'
          ? h('div', { class: 'netcheck-actions' },
            h('button', { class: 'btn sm primary', onclick: () => call('shell:privacy', { pane: 'localNetwork' }).catch(ui.showError) }, '打开「本地网络」设置'),
            h('button', { class: 'btn sm', title: '从终端启动可绕过这项限制', onclick: () => call('shell:launchTerminal').catch(ui.showError) }, '用终端启动'))
          : null));
  }

  async function openNetCheck() {
    const p = state.project;
    const body = h('div', null, h('div', { class: 'netcheck-line' }, h('span', { class: 'spinner' }), '正在检测…'));
    openOverlay({
      id: 'netcheck',
      title: '连接诊断',
      icon: 'cloud',
      body,
      foot: [
        h('span', { class: 'grow muted' }, p ? '目标：' + p.name : '先在左侧选一个项目'),
        h('button', { class: 'btn', onclick: () => closeOverlay('netcheck') }, '关闭')
      ]
    });
    if (!p) {
      ui.fill(body, h('div', { class: 'netcheck-line bad' }, h('span', { class: 'netcheck-dot' }, '✗'), h('div', null, '先在左侧选一个项目再检测。')));
      return;
    }
    try {
      const r = await call('svn:netCheck', { id: p.id });
      ui.fill(body,
        r.steps.map(netCheckLine),
        r.url ? h('div', { class: 'netcheck-foot' }, '仓库地址：' + r.url) : null);
    } catch (e) {
      ui.fill(body, h('div', { class: 'netcheck-line bad' }, h('span', { class: 'netcheck-dot' }, '✗'), h('div', null, e.message)));
    }
  }

  /* ------------------------------ 设置面板 ------------------------------ */

  function openSettings() {
    const s = state.settings;
    const row = (label, control) => h('div', { class: 'form-row' }, h('label', null, label), control);
    const toggle = (key) => {
      const b = h('button', { class: 'btn sm ' + (s[key] ? 'primary' : ''), onclick: () => {
        const v = !s[key];
        setSetting(key, v).then(() => {
          b.textContent = v ? '开' : '关';
          b.classList.toggle('primary', v);
        }).catch(ui.showError);
      } }, s[key] ? '开' : '关');
      return b;
    };
    const slider = (key) => {
      const val = h('span', { class: 'mono muted', style: { minWidth: '42px' } }, Math.round(s[key] * 100) + '%');
      const input = h('input', { type: 'range', min: 0, max: 1, step: 0.05, value: s[key], style: { flex: '1' }, oninput: (e) => {
        const v = Number(e.target.value);
        val.textContent = Math.round(v * 100) + '%';
        setSetting(key, v).catch(() => {});
      } });
      return h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px' } }, input, val);
    };
    const seg = (key, options) => {
      const box = h('div', { class: 'seg' });
      options.forEach(([v, label]) => {
        const b = h('button', { class: s[key] === v ? 'on' : '', onclick: () => {
          setSetting(key, v).then(() => {
            Array.from(box.children).forEach((c) => c.classList.toggle('on', c === b));
          }).catch(ui.showError);
        } }, label);
        box.appendChild(b);
      });
      return box;
    };
    const body = h('div', null,
      row('背景音乐', toggle('music')),
      row('音乐音量', slider('musicVolume')),
      row('音效音量', slider('sfxVolume')),
      row('动画效果', seg('animations', [['full', '完整'], ['reduced', '精简']])),
      row('显示被忽略文件', toggle('showIgnored')),
      row('激活窗口时刷新', toggle('refreshOnFocus')),
      row('历史条数', seg('logLimit', [[50, '50'], [80, '80'], [150, '150'], [300, '300']])),
      row('对比布局', seg('diffLayout', [['unified', '统一'], ['split', '并排']])),
      row('上下文行数', seg('diffContext', [[3, '3'], [10, '10'], [20, '20']])),
      row('游戏数据', h('div', { style: { display: 'flex', gap: '10px', alignItems: 'center' } },
        h('span', { class: 'muted' }, '等级、成就与任务进度'),
        h('button', { class: 'btn sm danger', onclick: async () => {
          const ok = await confirmDialog({ title: '重置游戏数据', message: '等级、经验、成就与任务进度都会清零；项目列表和忽略规则不受影响。', danger: true, okText: '重置' });
          if (!ok) return;
          const r = await call('game:reset');
          state.game = r.summary;
          state.comboAt = Date.now();
          renderHud();
          ui.toast('游戏数据已重置');
        } }, '重置'))),
      h('div', { class: 'faint', style: { marginTop: '14px', fontSize: '12px' } },
        '快捷键：⌘1–9 切换项目 · ⌘0 上一个项目 · ⌘O 项目地图 · ⌘K 命令面板 · ⌘J 任务中心 · ⌘⇧1–4 切换视图 · ⌘⇧T 终端 · ⌘↵ 提交 · ⌘U 更新 · ⌘R 刷新 · ⌘B 折叠项目栏 · M 音乐'));
    openOverlay({ id: 'settings', title: '设置', icon: 'settings', body });
  }

  /* ------------------------------ 事件 / 快捷键 ------------------------------ */

  function handleMenu(cmd, arg) {
    switch (cmd) {
      case 'view:status': setView('status'); break;
      case 'view:log': setView('log'); break;
      case 'view:diff': setView('diff'); break;
      case 'view:ignore': setView('ignore'); break;
      case 'view:terminal': setView('terminal'); break;
      case 'open:quests': if (NS.quests) NS.quests.open(); break;
      case 'open:map': if (NS.projects) NS.projects.openMap(); break;
      case 'open:palette': if (NS.projects) NS.projects.openPalette(); break;
      case 'open:settings': openSettings(); break;
      case 'open:netcheck': openNetCheck(); break;
      case 'toggle:rail': toggleRail(); break;
      case 'project:add': if (NS.projects) NS.projects.openAdd(); break;
      case 'project:scan': if (NS.projects) NS.projects.openScan(); break;
      case 'project:checkout': if (NS.projects) NS.projects.openCheckout(); break;
      case 'project:prev': switchToPrev(); break;
      case 'project:index': {
        const list = NS.projects ? NS.projects.sorted() : [];
        const p = list[arg - 1];
        if (p) switchProject(p.id);
        else ui.toast('没有第 ' + arg + ' 个项目');
        break;
      }
      case 'svn:commit': if (NS.commit) NS.commit.open(); break;
      case 'svn:update': updateProject(); break;
      case 'svn:refresh': refreshStatus(); break;
      case 'svn:cleanup': cleanupProject(); break;
      default: break;
    }
  }

  function handleEvent(msg) {
    if (!msg || !msg.type) return;
    if (msg.type === 'progress') {
      if (state.busy && (!state.busy.opId || state.busy.opId === msg.opId)) setStatus(msg.line);
      emit('progress', msg);
      return;
    }
    if (msg.type === 'badge') {
      state.badges[msg.id] = msg;
      emit('badge', msg);
      return;
    }
    if (msg.type === 'menu') {
      handleMenu(msg.cmd, msg.arg);
      return;
    }
    if (msg.type === 'xinliu:focus') {
      handleXinliuFocus(msg);
      return;
    }
    emit(msg.type, msg);
  }

  async function handleXinliuFocus(msg) {
    if (!state.ready) return;
    if (msg.projectId && (!state.project || state.project.id !== msg.projectId) && projectById(msg.projectId)) {
      await switchProject(msg.projectId, { silent: true });
    }
    const targetView = msg.terminalId ? 'terminal' : (msg.view || state.view || 'status');
    setView(targetView, msg.terminalId ? { terminalId: msg.terminalId } : {});
    if (msg.terminalId && NS.views.terminal && NS.views.terminal.focusSession) {
      await NS.views.terminal.focusSession(msg.terminalId);
    }
  }

  function isTyping(el) {
    if (!el || !el.tagName) return false;
    const tag = el.tagName.toLowerCase();
    return tag === 'input' || tag === 'textarea' || tag === 'select' || el.isContentEditable;
  }

  function onKey(e) {
    if (e.key === 'Escape') {
      const top = topOverlay();
      if (top) {
        if (top.closable) closeOverlay(top.id);
        e.preventDefault();
        return;
      }
      ui.closeMenu();
      return;
    }
    const top = topOverlay();
    if (top && top.onKey && top.onKey(e) === true) {
      e.preventDefault();
      return;
    }
    if (top || e.metaKey || e.ctrlKey || e.altKey || isTyping(e.target)) return;
    if (e.key === 'm' || e.key === 'M') {
      toggleMusic();
      return;
    }
    emit('key', e);
  }

  let lastFocusRefresh = 0;

  function onFocus() {
    if (!state.settings.refreshOnFocus || state.busy || !state.project) return;
    const now = Date.now();
    if (now - lastFocusRefresh < 5000) return;
    lastFocusRefresh = now;
    refreshStatus({ quiet: true, noReward: true }).catch(() => {});
  }

  function setupDragDrop() {
    window.addEventListener('dragover', (e) => { e.preventDefault(); });
    window.addEventListener('drop', async (e) => {
      e.preventDefault();
      const files = Array.from((e.dataTransfer && e.dataTransfer.files) || []);
      const paths = files.map((f) => window.ns.pathForFile(f)).filter(Boolean);
      if (!paths.length) return;
      try {
        const r = await call('projects:addMany', { paths });
        r.added.forEach(upsertProject);
        if (r.added.length) {
          ui.toast('已添加 ' + r.added.length + ' 个项目', { kind: 'ok', icon: '📦' });
          if (!state.project) switchProject(r.added[0].id, { silent: true });
        }
        r.failed.forEach((f) => ui.toast(path.basename(f.path) + '：' + f.reason, { kind: 'err' }));
      } catch (err) {
        ui.showError(err);
      }
    });
  }

  /* ------------------------------ 启动 ------------------------------ */

  async function start() {
    if (NS.fx) NS.fx.init($('#bg'), $('#fx'));
    initHud();
    Object.keys(NS.views).forEach((k) => {
      const v = NS.views[k];
      if (v && v.init) v.init($('#view-' + k));
    });
    window.ns.on(handleEvent);
    on('ignore-changed', () => { call('projects:badges').catch(() => {}); });
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('focus', onFocus);
    setupDragDrop();
    try {
      const b = await call('app:bootstrap');
      state.ready = true;
      state.svnVersion = b.svnVersion;
      state.appVersion = b.appVersion;
      state.home = b.home;
      state.projects = b.projects;
      state.activeId = b.activeId;
      state.prevId = b.prevId;
      state.settings = b.settings;
      state.game = b.game;
      state.messages = b.messages;
      state.comboAt = Date.now();
      if (NS.audio) NS.audio.init({ musicOn: b.settings.music, musicVolume: b.settings.musicVolume, sfxVolume: b.settings.sfxVolume });
      applySettings();
      ui.fill($('#sb-left'), ui.icon('info'), h('span', { class: 'mono' }, 'svn ' + b.svnVersion), h('span', { class: 'faint nowrap' }, b.svnBin));
      renderHud();
      emit('projects', state.projects);
      emit('settings', state.settings);
      $('#boot').classList.add('done');
      setView('status');
      if (state.activeId && projectById(state.activeId)) await switchProject(state.activeId, { silent: true });
      else if (NS.projects) NS.projects.showWelcome();
      call('projects:badges').catch(() => {});
    } catch (e) {
      const msg = $('#boot .boot-msg');
      msg.classList.add('err');
      msg.textContent = '启动失败：' + e.message + (e.hint ? '（' + e.hint + '）' : '');
      console.error(e);
    }
  }

  // 所有同步脚本加载完（DOMContentLoaded）后再启动，保证各视图模块都已注册
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();

  NS.app = {
    state, call, on, emit, start, setView, toggleRail,
    switchProject, switchToPrev, refreshStatus, updateProject, cleanupProject, act,
    playReward, busy, idle, setStatus,
    openOverlay, closeOverlay, isOverlayOpen, topOverlay, confirmDialog, promptDialog,
    openSettings, setSetting, toggleMusic, applySettings, renderHud, openNetCheck,
    projectById, upsertProject, removeProjectLocal
  };
})();
