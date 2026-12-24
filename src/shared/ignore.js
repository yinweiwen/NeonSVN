/*
 * 「提交忽略清单」匹配器（gitignore 风格，作用于工作副本内的相对路径）。
 * 规则：
 *   - 空行与 # 开头的行忽略；
 *   - 末尾 / 表示只匹配目录（目录下的所有内容都被忽略）；
 *   - 以 / 开头或中间含 / 表示相对工作副本根锚定；
 *   - 不含 / 表示在任意层级匹配（任意一级目录或文件名命中即忽略）；
 *   - ** 跨目录，* 与 ? 不跨 /；
 *   - ! 开头表示反选（后面的规则覆盖前面的规则）。
 * 同时支持主进程(require)与渲染层(window.NS.ignore)。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else { root.NS = root.NS || {}; root.NS.ignore = factory(); }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function globToRegExpSource(glob) {
    let re = '';
    for (let i = 0; i < glob.length; i++) {
      const c = glob[i];
      if (c === '*' && glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') { i++; re += '(?:.*/)?'; }
        else re += '.*';
      } else if (c === '*') re += '[^/]*';
      else if (c === '?') re += '[^/]';
      else re += c.replace(/[.+^$${}()|[\]\\]/g, '\\$&');
    }
    return re;
  }

  function normalizePath(p) {
    return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  }

  function parseRule(raw) {
    let line = String(raw || '').trim();
    if (!line || line.startsWith('#')) return null;
    let negate = false;
    if (line.startsWith('!')) { negate = true; line = line.slice(1).trim(); }
    if (!line) return null;
    let dirOnly = false;
    if (line.endsWith('/')) { dirOnly = true; line = line.replace(/\/+$/, ''); }
    let anchored = false;
    if (line.startsWith('/')) { anchored = true; line = line.replace(/^\/+/, ''); }
    if (line.startsWith('**/')) { anchored = false; line = line.slice(3); }
    else if (line.indexOf('/') >= 0) anchored = true;
    if (!line) return null;
    const src = globToRegExpSource(line);
    return { raw: (negate ? '!' : '') + line + (dirOnly ? '/' : ''), negate, dirOnly, anchored, line, re: new RegExp('^' + src + '$') };
  }

  function compile(patterns) {
    const rules = [];
    for (const p of patterns || []) {
      const r = parseRule(p);
      if (r) rules.push(r);
    }
    function match(relPath, isDir) {
      const p = normalizePath(relPath);
      if (!p) return null;
      const segs = p.split('/');
      let hit = null;
      for (const r of rules) {
        if (r.anchored) {
          const m = r.re.exec(p);
          if (m) {
            if (!r.dirOnly || isDir || p.length > m[0].length) hit = r;
          } else {
            // 目录路径规则：只要路径位于该目录之下也算命中
            const idx = p.indexOf('/');
            if (idx > 0) {
              let acc = '';
              for (let k = 0; k < segs.length - 1; k++) {
                acc = acc ? acc + '/' + segs[k] : segs[k];
                if (r.re.test(acc)) { hit = r; break; }
              }
            }
          }
        } else {
          for (let k = 0; k < segs.length; k++) {
            if (!r.re.test(segs[k])) continue;
            const isLast = k === segs.length - 1;
            if (!r.dirOnly || !isLast || isDir) { hit = r; break; }
          }
        }
      }
      return hit;
    }
    function test(relPath, isDir) {
      const r = match(relPath, isDir);
      return !!r && !r.negate;
    }
    return { rules, match, test };
  }

  /** 给状态条目打上 commitIgnored / ignoreRule 标记；返回被忽略的路径集合。 */
  function applyToEntries(entries, patterns) {
    const m = compile(patterns);
    const ignored = new Set();
    for (const e of entries) {
      const r = m.match(e.path, e.isDir);
      if (r && !r.negate) {
        e.commitIgnored = true;
        e.ignoreRule = r.raw;
        ignored.add(e.path);
      } else {
        e.commitIgnored = false;
        e.ignoreRule = '';
      }
    }
    return ignored;
  }

  const HELP = [
    ['*.log', '任意层级下的 .log 文件'],
    ['build/', '任意层级名为 build 的目录及其内容'],
    ['/config/local.yml', '仅根目录下的这个文件'],
    ['docs/**/draft.md', 'docs 下任意深度的 draft.md'],
    ['!important.log', '把前面规则忽略的 important.log 重新放行']
  ];

  return { compile, parseRule, applyToEntries, normalizePath, HELP };
});
