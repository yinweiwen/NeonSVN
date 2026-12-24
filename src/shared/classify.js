/*
 * 状态条目分类：主进程(require)与渲染层(window.NS.classify)共用。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else { root.NS = root.NS || {}; root.NS.classify = factory(); }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const GROUPS = [
    { key: 'conflicted', label: '冲突', code: 'C' },
    { key: 'missing', label: '缺失', code: '!' },
    { key: 'modified', label: '已修改', code: 'M' },
    { key: 'added', label: '已添加', code: 'A' },
    { key: 'deleted', label: '已删除', code: 'D' },
    { key: 'props', label: '属性改动', code: 'P' },
    { key: 'unversioned', label: '未版本化', code: '?' },
    { key: 'ignored', label: '被 SVN 忽略', code: 'I' },
    { key: 'external', label: '外部引用', code: 'X' },
    { key: 'other', label: '其他', code: '~' }
  ];

  const ITEM_CODE = {
    modified: 'M', added: 'A', deleted: 'D', replaced: 'R', conflicted: 'C', missing: '!', unversioned: '?',
    ignored: 'I', external: 'X', merged: 'G', obstructed: '~', incomplete: '~', normal: ' ', none: ' '
  };

  const CHANGED = ['conflicted', 'missing', 'modified', 'added', 'deleted', 'props', 'other'];
  const COMMITTABLE = ['modified', 'added', 'deleted', 'props'];

  function groupOf(e) {
    if (e.item === 'conflicted' || e.treeConflicted || e.props === 'conflicted') return 'conflicted';
    if (e.item === 'missing') return 'missing';
    if (e.item === 'added' || e.item === 'replaced') return 'added';
    if (e.item === 'deleted') return 'deleted';
    if (e.item === 'unversioned') return 'unversioned';
    if (e.item === 'ignored') return 'ignored';
    if (e.item === 'external') return 'external';
    if (e.item === 'modified' || e.item === 'merged') return 'modified';
    if (e.props && e.props !== 'none') return 'props';
    return 'other';
  }

  function codeOf(e) {
    const code = isConflicted(e) ? 'C' : ITEM_CODE[e.item] != null ? ITEM_CODE[e.item] : '~';
    const props = !!(e.props && e.props !== 'none');
    return { code, props, text: (code === ' ' ? '' : code) + (props ? 'M' : '') };
  }

  function isChanged(e) { return CHANGED.indexOf(groupOf(e)) >= 0; }
  function canCommit(e) { return !e.commitIgnored && COMMITTABLE.indexOf(groupOf(e)) >= 0; }
  function isConflicted(e) { return !!e && groupOf(e) === 'conflicted'; }
  function canRevert(e) { return !!e && !e.artifactOf && ['conflicted', 'missing', 'modified', 'added', 'deleted', 'props'].includes(groupOf(e)); }

  function summarize(entries) {
    const s = { total: entries.length, changed: 0, committable: 0, ignoredByRules: 0 };
    for (const g of GROUPS) s[g.key] = 0;
    for (const e of entries) {
      const g = groupOf(e);
      s[g] = (s[g] || 0) + 1;
      if (CHANGED.indexOf(g) >= 0) s.changed++;
      if (canCommit(e)) s.committable++;
      if (e.commitIgnored) s.ignoredByRules++;
    }
    return s;
  }

  function splitPath(p) {
    const i = p.lastIndexOf('/');
    return i < 0 ? { dir: '', name: p } : { dir: p.slice(0, i + 1), name: p.slice(i + 1) };
  }

  return { GROUPS, ITEM_CODE, groupOf, codeOf, isChanged, canCommit, isConflicted, canRevert, summarize, splitPath };
});
