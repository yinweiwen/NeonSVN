/*
 * 统一 diff 解析（svn diff 的输出）。同时支持主进程(require)与渲染层(window.NS.diffparse)。
 * 支持：Index 文本块、属性块(Property changes on)、二进制提示、\ No newline 标记。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else { root.NS = root.NS || {}; root.NS.diffparse = factory(); }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/;

  function parseLabel(label) {
    const tab = label.indexOf('\t');
    if (tab < 0) return { path: label.trim(), note: '' };
    const note = label.slice(tab + 1).trim().replace(/^\(|\)$/g, '');
    return { path: label.slice(0, tab), note };
  }

  function newFile(p, propOnly) {
    return {
      path: p,
      oldPath: '',
      newPath: '',
      oldLabel: '',
      newLabel: '',
      binary: false,
      binaryNote: '',
      propOnly: !!propOnly,
      propChanges: [],
      hunks: [],
      add: 0,
      del: 0,
      headerDone: false
    };
  }

  function parse(text) {
    const files = [];
    let cur = null;
    let hunk = null;
    let mode = 'text';
    let oldNo = 0;
    let newNo = 0;
    const lines = String(text || '').split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (l.startsWith('Index: ')) {
        cur = newFile(l.slice(7).trim(), false);
        files.push(cur);
        hunk = null;
        mode = 'text';
        continue;
      }
      if (l.startsWith('Property changes on: ')) {
        cur = newFile(l.slice(21).trim(), true);
        files.push(cur);
        hunk = null;
        mode = 'prop';
        continue;
      }
      if (!cur) continue;
      if (/^={10,}$/.test(l)) continue;
      if (l.startsWith('___')) continue;

      if (mode === 'prop') {
        const pm = /^(Added|Deleted|Modified|Name): (.*)$/.exec(l);
        if (pm) {
          cur.propChanges.push({ kind: pm[1], name: pm[2] });
          hunk = null;
          continue;
        }
        if (l.startsWith('## ')) {
          hunk = { oldStart: 0, oldCount: 0, newStart: 0, newCount: 0, heading: l.slice(3), lines: [], prop: true };
          cur.hunks.push(hunk);
          continue;
        }
        if (hunk && (l[0] === '+' || l[0] === '-' || l[0] === ' ')) {
          const type = l[0] === '+' ? 'add' : l[0] === '-' ? 'del' : 'ctx';
          hunk.lines.push({ type, text: l.slice(1), oldNo: null, newNo: null });
          if (type === 'add') cur.add++;
          else if (type === 'del') cur.del++;
        }
        continue;
      }

      if (!cur.headerDone && l.startsWith('--- ')) {
        cur.oldLabel = l.slice(4);
        const o = parseLabel(cur.oldLabel);
        cur.oldPath = o.path;
        continue;
      }
      if (!cur.headerDone && l.startsWith('+++ ')) {
        cur.newLabel = l.slice(4);
        const n = parseLabel(cur.newLabel);
        cur.newPath = n.path;
        continue;
      }
      if (/^Binary files? .* differ/.test(l) || /^Cannot display: file marked as a binary type/.test(l)) {
        cur.binary = true;
        if (l.startsWith('Cannot display')) cur.binaryNote = '文件被标记为二进制类型（可勾选「强制按文本显示」）';
        continue;
      }
      const m = HUNK_RE.exec(l);
      if (m) {
        cur.headerDone = true;
        hunk = {
          oldStart: Number(m[1]),
          oldCount: m[2] == null ? 1 : Number(m[2]),
          newStart: Number(m[3]),
          newCount: m[4] == null ? 1 : Number(m[4]),
          heading: m[5] || '',
          lines: []
        };
        cur.hunks.push(hunk);
        oldNo = hunk.oldStart;
        newNo = hunk.newStart;
        continue;
      }
      if (l.startsWith('\\')) {
        if (hunk && hunk.lines.length) hunk.lines.push({ type: 'meta', text: l.slice(2), oldNo: null, newNo: null });
        continue;
      }
      if (hunk && (l[0] === '+' || l[0] === '-' || l[0] === ' ')) {
        const type = l[0] === '+' ? 'add' : l[0] === '-' ? 'del' : 'ctx';
        const item = { type, text: l.slice(1), oldNo: null, newNo: null };
        if (type !== 'add') item.oldNo = oldNo++;
        if (type !== 'del') item.newNo = newNo++;
        hunk.lines.push(item);
        if (type === 'add') cur.add++;
        else if (type === 'del') cur.del++;
      }
    }
    let totalAdd = 0;
    let totalDel = 0;
    for (const f of files) {
      totalAdd += f.add;
      totalDel += f.del;
      if (f.oldPath && f.newPath && f.oldPath !== f.newPath && f.oldPath !== '/dev/null') f.renamed = true;
      if (!f.propOnly && !f.hunks.length && !f.binary) f.empty = true;
    }
    return { files, totalAdd, totalDel };
  }

  /** 把一个 hunk 变成并排的行：连续的删除/新增按顺序配对。 */
  function toSideBySide(hunk) {
    const rows = [];
    const L = hunk.lines;
    let i = 0;
    while (i < L.length) {
      const ln = L[i];
      if (ln.type === 'ctx' || ln.type === 'meta') {
        rows.push({ left: ln.type === 'ctx' ? ln : null, right: ln.type === 'ctx' ? ln : null, meta: ln.type === 'meta' ? ln.text : '' });
        i++;
        continue;
      }
      const dels = [];
      const adds = [];
      while (i < L.length && L[i].type === 'del') dels.push(L[i++]);
      while (i < L.length && L[i].type === 'add') adds.push(L[i++]);
      const n = Math.max(dels.length, adds.length);
      for (let k = 0; k < n; k++) rows.push({ left: dels[k] || null, right: adds[k] || null, meta: '' });
    }
    return rows;
  }

  /** 行内差异：返回 { left:[{text,changed}], right:[{text,changed}] }，按公共前后缀切分。 */
  function inlineDiff(a, b) {
    a = a == null ? '' : a;
    b = b == null ? '' : b;
    let p = 0;
    const max = Math.min(a.length, b.length);
    while (p < max && a[p] === b[p]) p++;
    let s = 0;
    while (s < max - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
    const seg = (str) => {
      const out = [];
      const head = str.slice(0, p);
      const mid = str.slice(p, str.length - s);
      const tail = s ? str.slice(str.length - s) : '';
      if (head) out.push({ text: head, changed: false });
      if (mid) out.push({ text: mid, changed: true });
      if (tail) out.push({ text: tail, changed: false });
      return out;
    };
    return { left: seg(a), right: seg(b), same: a === b };
  }

  return { parse, toSideBySide, inlineDiff, parseLabel };
});
