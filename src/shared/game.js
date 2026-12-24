/*
 * 游戏化：经验/等级/连击/每日任务/成就。纯函数，主进程(require)与渲染层(window.NS.game)共用。
 * 状态由调用方持久化，这里只负责「给定状态 + 动作 → 新状态 + 结算结果」。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else { root.NS = root.NS || {}; root.NS.game = factory(); }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const COMBO_WINDOW = 10 * 60 * 1000; // 10 分钟内连续提交算连击
  const COMBO_MAX_MULT = 2;

  const TITLES = [
    [1, '见习搬运工'], [3, '码流矿工'], [6, '分支领航员'], [10, '版本炼金师'],
    [15, '仓库守门人'], [22, '霓虹舰长'], [30, '时空摆渡人'], [45, 'SVN 传奇'], [70, '版本之神']
  ];

  const DAILY_CAPS = { logView: 15, diffView: 20, blameView: 10, switchProject: 20, cleanTree: 3, ignoreRule: 10, exportPatch: 5 };

  const REWARDS = {
    commit: (p) => 40 + 4 * Math.min(p.files || 0, 25) + Math.min(60, Math.round(((p.added || 0) + (p.removed || 0)) / 12)),
    update: (p) => 12 + Math.min(20, p.changed || 0),
    resolve: (p) => 30 * Math.max(1, p.count || 1),
    cleanup: () => 10,
    add: (p) => Math.min(20, 4 * (p.count || 0)),
    delete: (p) => Math.min(12, 3 * (p.count || 0)),
    revert: () => 0,
    logView: () => 2,
    diffView: () => 3,
    blameView: () => 3,
    switchProject: () => 2,
    ignoreRule: () => 8,
    checkout: () => 80,
    cleanTree: () => 15,
    exportPatch: () => 5
  };

  const COUNTER_OF = {
    commit: 'commits', update: 'updates', resolve: 'resolves', cleanup: 'cleanups', add: 'adds', delete: 'deletes',
    revert: 'reverts', logView: 'logsViewed', diffView: 'diffsViewed', blameView: 'blamesViewed',
    switchProject: 'switches', ignoreRule: 'ignoreRules', checkout: 'checkouts', cleanTree: 'cleanTrees', exportPatch: 'patches'
  };

  const ACHIEVEMENTS = [
    { id: 'first_commit', name: '初次启航', desc: '完成第一次提交', icon: '🚀', test: (s) => s.counters.commits >= 1 },
    { id: 'commit_10', name: '熟手搬运工', desc: '累计提交 10 次', icon: '📦', test: (s) => s.counters.commits >= 10 },
    { id: 'commit_50', name: '仓库常客', desc: '累计提交 50 次', icon: '🏗️', test: (s) => s.counters.commits >= 50 },
    { id: 'commit_100', name: '百炼成钢', desc: '累计提交 100 次', icon: '🏆', test: (s) => s.counters.commits >= 100 },
    { id: 'commit_500', name: '提交机器', desc: '累计提交 500 次', icon: '🤖', test: (s) => s.counters.commits >= 500 },
    { id: 'files_100', name: '满载而归', desc: '累计提交 100 个文件', icon: '🚚', test: (s) => s.counters.filesCommitted >= 100 },
    { id: 'files_1000', name: '千件运输队', desc: '累计提交 1000 个文件', icon: '🚢', test: (s) => s.counters.filesCommitted >= 1000 },
    { id: 'big_commit', name: '大单', desc: '单次提交 ≥ 20 个文件', icon: '💥', test: (s) => s.counters.maxFilesInCommit >= 20 },
    { id: 'big_lines', name: '重磅炸弹', desc: '单次提交改动 ≥ 1000 行', icon: '🧨', test: (s) => s.counters.maxLinesInCommit >= 1000 },
    { id: 'combo_3', name: '三连击', desc: '10 分钟内连续提交 3 次', icon: '🔥', test: (s) => s.counters.maxCombo >= 3 },
    { id: 'combo_5', name: '五连暴走', desc: '10 分钟内连续提交 5 次', icon: '⚡', test: (s) => s.counters.maxCombo >= 5 },
    { id: 'combo_10', name: '停不下来', desc: '10 分钟内连续提交 10 次', icon: '🌪️', test: (s) => s.counters.maxCombo >= 10 },
    { id: 'update_10', name: '保持同步', desc: '累计更新 10 次', icon: '📡', test: (s) => s.counters.updates >= 10 },
    { id: 'update_100', name: '同步大师', desc: '累计更新 100 次', icon: '🛰️', test: (s) => s.counters.updates >= 100 },
    { id: 'resolve_1', name: '冲突调解员', desc: '解决第 1 个冲突', icon: '🛠️', test: (s) => s.counters.resolves >= 1 },
    { id: 'resolve_10', name: '和平缔造者', desc: '解决 10 个冲突', icon: '🕊️', test: (s) => s.counters.resolves >= 10 },
    { id: 'cleanup_1', name: '大扫除', desc: '执行一次清理', icon: '🧹', test: (s) => s.counters.cleanups >= 1 },
    { id: 'log_50', name: '考古学家', desc: '查看历史 50 次', icon: '🏺', test: (s) => s.counters.logsViewed >= 50 },
    { id: 'diff_100', name: '对比大师', desc: '查看对比 100 次', icon: '🔍', test: (s) => s.counters.diffsViewed >= 100 },
    { id: 'blame_10', name: '侦探', desc: '追溯 10 次', icon: '🕵️', test: (s) => s.counters.blamesViewed >= 10 },
    { id: 'projects_5', name: '项目收藏家', desc: '添加 5 个项目', icon: '🗂️', test: (s) => s.counters.projects >= 5 },
    { id: 'projects_10', name: '仓库大亨', desc: '添加 10 个项目', icon: '🏙️', test: (s) => s.counters.projects >= 10 },
    { id: 'switch_50', name: '闪电切换', desc: '切换项目 50 次', icon: '🌀', test: (s) => s.counters.switches >= 50 },
    { id: 'ignore_5', name: '忽略大师', desc: '添加 5 条忽略规则', icon: '🙈', test: (s) => s.counters.ignoreRules >= 5 },
    { id: 'checkout_1', name: '开疆拓土', desc: '检出一个新项目', icon: '🧭', test: (s) => s.counters.checkouts >= 1 },
    { id: 'clean_tree', name: '一尘不染', desc: '工作区没有任何改动', icon: '✨', test: (s) => s.counters.cleanTrees >= 1 },
    { id: 'first_delete', name: '断舍离', desc: '删除一个文件', icon: '🗑️', test: (s) => s.counters.deletes >= 1 },
    { id: 'patch_1', name: '补丁匠', desc: '导出一次补丁', icon: '🩹', test: (s) => s.counters.patches >= 1 },
    { id: 'streak_3', name: '三天打鱼', desc: '连续 3 天使用', icon: '📅', test: (s) => s.streak >= 3 },
    { id: 'streak_7', name: '周周不断', desc: '连续 7 天使用', icon: '🗓️', test: (s) => s.streak >= 7 },
    { id: 'streak_30', name: '月度常驻', desc: '连续 30 天使用', icon: '🌙', test: (s) => s.streak >= 30 },
    { id: 'night_owl', name: '夜猫子', desc: '凌晨 0–5 点提交一次', icon: '🦉', test: (s) => s.counters.nightCommits >= 1 },
    { id: 'early_bird', name: '早鸟', desc: '早上 5–8 点提交一次', icon: '🐦', test: (s) => s.counters.earlyCommits >= 1 },
    { id: 'weekend', name: '周末战士', desc: '周末提交一次', icon: '⚔️', test: (s) => s.counters.weekendCommits >= 1 },
    { id: 'level_5', name: '新星', desc: '达到 5 级', icon: '⭐', test: (s) => levelOf(s.xp) >= 5 },
    { id: 'level_10', name: '老练', desc: '达到 10 级', icon: '🌟', test: (s) => levelOf(s.xp) >= 10 },
    { id: 'level_20', name: '传奇之路', desc: '达到 20 级', icon: '👑', test: (s) => levelOf(s.xp) >= 20 },
    { id: 'quests_all', name: '今日满贯', desc: '一天内完成全部每日任务', icon: '🎁', test: (s) => s.counters.questBonuses >= 1 }
  ];

  const QUEST_POOL = [
    { id: 'q_commit', name: '提交 {n} 次', base: 2, per: 0.35, max: 6, counter: 'commits', reward: 90 },
    { id: 'q_update', name: '更新 {n} 次', base: 2, per: 0.3, max: 6, counter: 'updates', reward: 60 },
    { id: 'q_log', name: '查看历史 {n} 次', base: 3, per: 0.5, max: 12, counter: 'logsViewed', reward: 50 },
    { id: 'q_diff', name: '查看对比 {n} 次', base: 3, per: 0.6, max: 15, counter: 'diffsViewed', reward: 60 },
    { id: 'q_switch', name: '切换项目 {n} 次', base: 5, per: 0.8, max: 20, counter: 'switches', reward: 50 },
    { id: 'q_files', name: '提交 {n} 个文件', base: 6, per: 1.5, max: 40, counter: 'filesCommitted', reward: 80 },
    { id: 'q_resolve', name: '解决 {n} 个冲突', base: 1, per: 0.15, max: 4, counter: 'resolves', reward: 100 },
    { id: 'q_ignore', name: '添加 {n} 条忽略规则', base: 1, per: 0.15, max: 4, counter: 'ignoreRules', reward: 60 },
    { id: 'q_cleanup', name: '清理 {n} 次', base: 1, per: 0.1, max: 3, counter: 'cleanups', reward: 50 },
    { id: 'q_blame', name: '追溯 {n} 次', base: 2, per: 0.3, max: 8, counter: 'blamesViewed', reward: 50 }
  ];

  const BONUS_XP = 200;

  function xpForLevel(lv) {
    let total = 0;
    for (let i = 1; i < lv; i++) total += Math.round(80 + 30 * i + 4 * i * i);
    return total;
  }

  function levelOf(xp) {
    let lv = 1;
    while (xp >= xpForLevel(lv + 1)) lv++;
    return lv;
  }

  function titleOf(level) {
    let t = TITLES[0][1];
    for (const [lv, name] of TITLES) if (level >= lv) t = name;
    return t;
  }

  function levelInfo(xp) {
    const level = levelOf(xp);
    const base = xpForLevel(level);
    const next = xpForLevel(level + 1);
    const cur = xp - base;
    const need = next - base;
    return { level, title: titleOf(level), xp, cur, need, next, progress: need ? cur / need : 1 };
  }

  function dayKey(ts) {
    const d = new Date(ts);
    const p = (n) => (n < 10 ? '0' + n : '' + n);
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  }

  function seedFrom(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }

  function rng(seed) {
    let a = seed || 1;
    return () => {
      a |= 0;
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function createState() {
    return {
      xp: 0,
      counters: {
        commits: 0, filesCommitted: 0, linesAdded: 0, linesRemoved: 0, updates: 0, resolves: 0, cleanups: 0, adds: 0, deletes: 0,
        reverts: 0, logsViewed: 0, diffsViewed: 0, blamesViewed: 0, switches: 0, ignoreRules: 0, checkouts: 0, cleanTrees: 0,
        patches: 0, maxCombo: 0, maxFilesInCommit: 0, maxLinesInCommit: 0, nightCommits: 0, earlyCommits: 0, weekendCommits: 0,
        projects: 0, questBonuses: 0
      },
      unlocked: {},
      lastCommitAt: 0,
      combo: 0,
      streak: 0,
      lastActiveDay: '',
      daily: { day: '', used: {} },
      quests: { day: '', items: [], bonus: false, bonusClaimed: false },
      log: []
    };
  }

  function rollQuests(state, ts) {
    const day = dayKey(ts);
    const level = levelOf(state.xp);
    const r = rng(seedFrom(day + '#' + level));
    const pool = QUEST_POOL.slice();
    const items = [];
    while (items.length < 3 && pool.length) {
      const idx = Math.floor(r() * pool.length);
      const q = pool.splice(idx, 1)[0];
      const target = Math.min(q.max, Math.max(q.base, Math.round(q.base + q.per * level)));
      items.push({
        id: q.id,
        name: q.name.replace('{n}', target),
        target,
        counter: q.counter,
        start: state.counters[q.counter] || 0,
        progress: 0,
        reward: q.reward + Math.min(80, level * 4),
        done: false
      });
    }
    state.quests = { day, items, bonus: false, bonusClaimed: false };
  }

  /** 跨天处理：连胜、每日额度、每日任务。返回 true 表示跨天了。 */
  function touchDay(state, ts) {
    const day = dayKey(ts);
    if (state.lastActiveDay === day) return false;
    if (state.lastActiveDay) {
      const prev = new Date(state.lastActiveDay + 'T00:00:00');
      const cur = new Date(day + 'T00:00:00');
      const diff = Math.round((cur - prev) / 86400000);
      state.streak = diff === 1 ? state.streak + 1 : 1;
    } else {
      state.streak = 1;
    }
    state.lastActiveDay = day;
    state.daily = { day, used: {} };
    rollQuests(state, ts);
    return true;
  }

  function comboInfo(state, ts) {
    const alive = state.combo > 0 && ts - state.lastCommitAt < COMBO_WINDOW;
    return { combo: alive ? state.combo : 0, alive, remain: alive ? COMBO_WINDOW - (ts - state.lastCommitAt) : 0, window: COMBO_WINDOW };
  }

  function checkAchievements(state) {
    const unlocked = [];
    for (const a of ACHIEVEMENTS) {
      if (state.unlocked[a.id]) continue;
      let ok = false;
      try { ok = a.test(state); } catch (e) { ok = false; }
      if (ok) {
        state.unlocked[a.id] = new Date().toISOString();
        unlocked.push({ id: a.id, name: a.name, desc: a.desc, icon: a.icon });
      }
    }
    return unlocked;
  }

  function grant(state, xp, action, note) {
    state.xp += xp;
    if (xp > 0) {
      state.log.unshift({ t: Date.now(), action, xp, note: note || '' });
      if (state.log.length > 40) state.log.length = 40;
    }
  }

  /**
   * 结算一个动作。
   * action: REWARDS 里的键；payload 决定奖励与计数。
   * 返回 { state, result:{ action, xp, base, mult, capped, combo, levelUp, unlocked, questsDone, bonusReady, allQuestsDone } }
   */
  function applyAction(state, action, payload, ts) {
    ts = ts || Date.now();
    const p = payload || {};
    if (!state || !state.counters) state = createState();
    touchDay(state, ts);
    const before = levelInfo(state.xp);
    const result = { action, xp: 0, base: 0, mult: 1, capped: false, combo: comboInfo(state, ts).combo, levelUp: null, unlocked: [], questsDone: [], bonusReady: false, allQuestsDone: false };

    const rewardFn = REWARDS[action];
    let base = 0;
    if (rewardFn) base = Math.max(0, Math.round(rewardFn(p)));
    const cap = DAILY_CAPS[action];
    if (cap != null) {
      const used = state.daily.used[action] || 0;
      if (used >= cap) { base = 0; result.capped = true; }
      state.daily.used[action] = used + 1;
    }

    const counter = COUNTER_OF[action];
    if (counter) state.counters[counter] = (state.counters[counter] || 0) + Math.max(1, p.count || 1);

    let mult = 1;
    if (action === 'commit') {
      const files = p.files || 0;
      const lines = (p.added || 0) + (p.removed || 0);
      state.counters.filesCommitted += files;
      state.counters.linesAdded += p.added || 0;
      state.counters.linesRemoved += p.removed || 0;
      state.counters.maxFilesInCommit = Math.max(state.counters.maxFilesInCommit, files);
      state.counters.maxLinesInCommit = Math.max(state.counters.maxLinesInCommit, lines);
      state.combo = ts - state.lastCommitAt < COMBO_WINDOW ? state.combo + 1 : 1;
      state.lastCommitAt = ts;
      state.counters.maxCombo = Math.max(state.counters.maxCombo, state.combo);
      mult = Math.min(COMBO_MAX_MULT, 1 + 0.1 * (state.combo - 1));
      const h = new Date(ts).getHours();
      const dow = new Date(ts).getDay();
      if (h >= 0 && h < 5) state.counters.nightCommits++;
      if (h >= 5 && h < 8) state.counters.earlyCommits++;
      if (dow === 0 || dow === 6) state.counters.weekendCommits++;
    }
    const xp = Math.round(base * mult);
    result.base = base;
    result.mult = mult;
    result.xp = xp;
    result.combo = comboInfo(state, ts).combo;
    grant(state, xp, action, p.note || '');

    // 每日任务
    for (const q of state.quests.items) {
      q.progress = Math.max(0, (state.counters[q.counter] || 0) - q.start);
      if (!q.done && q.progress >= q.target) {
        q.done = true;
        grant(state, q.reward, 'quest', q.name);
        result.xp += q.reward;
        result.questsDone.push({ id: q.id, name: q.name, reward: q.reward });
      }
    }
    if (state.quests.items.length && state.quests.items.every((q) => q.done)) {
      state.quests.bonus = true;
      result.allQuestsDone = true;
    }

    const after = levelInfo(state.xp);
    if (after.level > before.level) result.levelUp = { from: before.level, to: after.level, title: after.title };
    result.unlocked = checkAchievements(state);
    result.level = after;
    result.bonusReady = state.quests.bonus && !state.quests.bonusClaimed;
    return { state, result };
  }

  /** 领取「每日全部完成」的宝箱。 */
  function claimBonus(state, ts) {
    ts = ts || Date.now();
    touchDay(state, ts);
    if (!state.quests.bonus || state.quests.bonusClaimed) return { state, result: { xp: 0, claimed: false, unlocked: [] } };
    const before = levelInfo(state.xp);
    state.quests.bonusClaimed = true;
    state.counters.questBonuses++;
    grant(state, BONUS_XP, 'bonus', '每日全部完成');
    const after = levelInfo(state.xp);
    const result = { xp: BONUS_XP, claimed: true, unlocked: checkAchievements(state), level: after };
    if (after.level > before.level) result.levelUp = { from: before.level, to: after.level, title: after.title };
    return { state, result };
  }

  /** 外部直接改计数（例如项目数量）后调用，重新判定成就。 */
  function refresh(state) {
    return checkAchievements(state);
  }

  function summary(state, ts) {
    ts = ts || Date.now();
    const info = levelInfo(state.xp);
    const quests = state.quests.items.map((q) => ({ ...q, progress: Math.max(0, Math.min(q.target, (state.counters[q.counter] || 0) - q.start)) }));
    return {
      ...info,
      combo: comboInfo(state, ts),
      streak: state.streak,
      quests,
      bonus: state.quests.bonus,
      bonusClaimed: state.quests.bonusClaimed,
      bonusXp: BONUS_XP,
      achievements: ACHIEVEMENTS.map((a) => ({ id: a.id, name: a.name, desc: a.desc, icon: a.icon, unlocked: !!state.unlocked[a.id], at: state.unlocked[a.id] || null })),
      unlockedCount: Object.keys(state.unlocked).length,
      totalAchievements: ACHIEVEMENTS.length,
      counters: { ...state.counters },
      log: state.log.slice(0, 30),
      titles: TITLES
    };
  }

  return {
    createState, applyAction, claimBonus, touchDay, levelInfo, levelOf, titleOf, xpForLevel, comboInfo, refresh, summary,
    ACHIEVEMENTS, QUEST_POOL, REWARDS, DAILY_CAPS, COMBO_WINDOW, BONUS_XP, TITLES, dayKey
  };
});
