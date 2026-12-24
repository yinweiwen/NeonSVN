/*
 * 任务中心：每日任务 + 宝箱、成就墙、等级与统计。
 */
(function () {
  'use strict';
  const NS = window.NS;
  const app = NS.app;
  const ui = NS.ui;
  const h = ui.h;
  const state = app.state;

  const ACT_LABEL = {
    commit: '提交', update: '更新', resolve: '解决冲突', cleanup: '清理', add: '添加', delete: '删除',
    revert: '还原', logView: '查看历史', diffView: '查看对比', blameView: '追溯', switchProject: '切换项目',
    ignoreRule: '忽略规则', checkout: '检出', cleanTree: '工作区干净', exportPatch: '导出补丁',
    quest: '每日任务', bonus: '每日宝箱'
  };

  const TABS = [['daily', '每日任务'], ['ach', '成就'], ['level', '等级']];

  let rec = null;
  let tab = 'daily';

  async function refresh() {
    try {
      const r = await app.call('game:summary');
      state.game = r.summary;
      app.renderHud();
    } catch (e) { /* 用本地缓存渲染 */ }
    render();
  }

  function render() {
    if (!rec || !rec.body) return;
    const g = state.game;
    const tabs = h('div', { class: 'q-tabs' }, TABS.map(([k, label]) => h('button', {
      class: 'chip' + (tab === k ? ' on' : ''),
      onclick: () => { tab = k; if (NS.audio) NS.audio.sfx('tab'); render(); }
    }, label)));
    if (!g) {
      ui.fill(rec.body, tabs, h('div', { class: 'empty' }, h('span', { class: 'spinner' }), h('div', null, '正在读取进度…')));
      return;
    }
    ui.fill(rec.body, tabs, tab === 'daily' ? dailyView(g) : tab === 'ach' ? achView(g) : levelView(g));
  }

  /* ------------------------------ 每日任务 ------------------------------ */

  async function claim() {
    try {
      const r = await app.call('game:claimBonus');
      if (!r.result || !r.result.claimed) { ui.toast('宝箱还没准备好', { kind: 'info' }); return; }
      if (NS.fx) NS.fx.confetti({ count: 140 });
      if (NS.audio) NS.audio.sfx('levelup');
      app.playReward(r);
      render();
    } catch (e) { ui.showError(e); }
  }

  function dailyView(g) {
    const cards = (g.quests || []).map((q) => {
      const pct = q.target ? Math.min(100, Math.round((q.progress / q.target) * 100)) : 0;
      return h('div', { class: 'q-card' + (q.done ? ' done' : '') },
        h('div', { class: 'q-ico' }, q.done ? '✅' : '🎯'),
        h('div', null,
          h('div', { class: 'q-name' }, q.name),
          h('div', { class: 'q-bar' }, h('i', { style: { width: pct + '%' } })),
          h('div', { class: 'muted', style: { fontSize: '11px', marginTop: '4px' } }, q.progress + ' / ' + q.target)),
        h('div', { class: 'q-reward' }, '+' + q.reward + ' XP'));
    });
    let bonus;
    if (g.bonus && !g.bonusClaimed) {
      bonus = h('div', { class: 'q-bonus ready' },
        h('div', { style: { fontSize: '28px' } }, '🎁'),
        h('div', null, '今日任务全部完成！'),
        h('button', { class: 'btn mag', style: { marginTop: '10px' }, onclick: claim }, '开启宝箱 +' + g.bonusXp + ' XP'));
    } else if (g.bonusClaimed) {
      bonus = h('div', { class: 'q-bonus' }, '🎁 今日宝箱已领取，明天再来');
    } else {
      const left = (g.quests || []).filter((q) => !q.done).length;
      bonus = h('div', { class: 'q-bonus' }, '还差 ' + left + ' 个任务就能开启宝箱（+' + g.bonusXp + ' XP）');
    }
    return h('div', null,
      h('div', { class: 'muted', style: { marginBottom: '10px' } }, '每天按等级抽 3 个任务，完成后自动发经验；全部完成可以开宝箱。'),
      cards.length ? cards : h('div', { class: 'faint' }, '今天的任务还没生成，重启一次应用即可。'),
      bonus,
      h('div', { class: 'ig-help', style: { marginTop: '14px' } },
        '连击：10 分钟内连续提交，经验加成最高 ×2。',
        h('br'),
        '连续使用天数：' + g.streak + ' 天。'));
  }

  /* ------------------------------ 成就 ------------------------------ */

  function achView(g) {
    const list = (g.achievements || []).slice().sort((a, b) => (b.unlocked ? 1 : 0) - (a.unlocked ? 1 : 0));
    return h('div', null,
      h('div', { class: 'muted', style: { marginBottom: '10px' } },
        '已解锁 ', h('b', { class: 'mono', style: { color: 'var(--amber)' } }, g.unlockedCount + ' / ' + g.totalAchievements)),
      h('div', { class: 'ach-grid' }, list.map((a) => h('div', { class: 'ach' + (a.unlocked ? ' unlocked' : ''), title: a.at ? '解锁于 ' + ui.fmtDate(a.at) : '尚未解锁' },
        h('div', { class: 'ach-ico' }, a.icon),
        h('div', null,
          h('div', { class: 'ach-name' }, a.name),
          h('div', { class: 'ach-desc' }, a.desc))))));
  }

  /* ------------------------------ 等级 ------------------------------ */

  function levelView(g) {
    const c = g.counters || {};
    const stat = (label, value, cls) => h('div', { class: 'lv-stat' }, h('b', { class: cls || null }, ui.fmtInt(value)), label);
    const nextTitle = (g.titles || []).find((t) => t[0] > g.level);
    const feed = (g.log || []).map((x) => h('div', null,
      h('b', null, x.xp ? '+' + x.xp : ''),
      h('span', null, (ACT_LABEL[x.action] || x.action) + (x.note ? ' · ' + x.note : '')),
      h('span', { class: 'faint', style: { marginLeft: 'auto' } }, ui.fmtAgo(x.t))));
    return h('div', null,
      h('div', { class: 'lv-hero' },
        h('div', { class: 'lv-num' }, 'Lv.' + g.level),
        h('div', { class: 'grow' },
          h('div', { style: { fontSize: '16px', fontWeight: '700' } }, g.title),
          h('div', { class: 'xp-bar', style: { marginTop: '8px' } }, h('i', { style: { width: Math.round(g.progress * 100) + '%' } })),
          h('div', { class: 'xp-text', style: { marginTop: '6px' } },
            h('span', { class: 'muted' }, g.cur + ' / ' + g.need + ' XP'),
            h('span', { class: 'faint' }, nextTitle ? '下一称号：' + nextTitle[1] + '（Lv.' + nextTitle[0] + '）' : '已是最高称号')))),
      h('div', { class: 'lv-stats' },
        stat('提交次数', c.commits),
        stat('提交文件', c.filesCommitted),
        stat('新增行', c.linesAdded, 'add'),
        stat('删除行', c.linesRemoved, 'del'),
        stat('更新次数', c.updates),
        stat('解决冲突', c.resolves),
        stat('切换项目', c.switches),
        stat('查看历史', c.logsViewed),
        stat('查看对比', c.diffsViewed),
        stat('忽略规则', c.ignoreRules),
        stat('最高连击', c.maxCombo),
        stat('连续天数', g.streak)),
      h('div', { class: 'cm-sec', style: { marginTop: '14px' } }, '最近获得的经验'),
      h('div', { class: 'lv-feed' }, feed.length ? feed : h('div', { class: 'faint' }, '还没有记录，去提交一次吧')));
  }

  /* ------------------------------ 入口 ------------------------------ */

  function open(initialTab) {
    if (initialTab) tab = initialTab;
    rec = app.openOverlay({
      id: 'quests',
      cls: 'wide',
      title: '任务中心',
      icon: 'trophy',
      body: h('div', { class: 'empty' }, h('span', { class: 'spinner' }), h('div', null, '正在读取进度…')),
      foot: [
        h('span', { class: 'grow muted' }, '⌘J 随时打开'),
        h('button', { class: 'btn primary', onclick: () => app.closeOverlay('quests') }, '继续搬砖')
      ],
      onClose: () => { rec = null; }
    });
    render();
    refresh();
  }

  app.on('reward', () => { if (rec) render(); });

  NS.quests = { open, refresh };
})();
