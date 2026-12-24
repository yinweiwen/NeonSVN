'use strict';
/* 极简 XML 解析：只覆盖 svn --xml 的输出（无命名空间、无 DTD、无外部实体）。 */

function decodeEntities(s) {
  if (s.indexOf('&') === -1) return s;
  return s.replace(/&(#x?[0-9a-fA-F]+|amp|lt|gt|quot|apos);/g, (m, e) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[e] || m;
  });
}

const WS = /\s/;
const NAME_END = /[\s/>]/;
const ATTR_END = /[\s=/>]/;

function parse(text) {
  const root = { name: '#root', attrs: {}, children: [], text: '' };
  const stack = [root];
  const n = text.length;
  let i = 0;
  while (i < n) {
    const lt = text.indexOf('<', i);
    if (lt < 0) {
      stack[stack.length - 1].text += decodeEntities(text.slice(i));
      break;
    }
    if (lt > i) stack[stack.length - 1].text += decodeEntities(text.slice(i, lt));
    if (text.startsWith('<!--', lt)) {
      const e = text.indexOf('-->', lt + 4);
      i = e < 0 ? n : e + 3;
      continue;
    }
    if (text.startsWith('<![CDATA[', lt)) {
      const e = text.indexOf(']]>', lt + 9);
      stack[stack.length - 1].text += e < 0 ? text.slice(lt + 9) : text.slice(lt + 9, e);
      i = e < 0 ? n : e + 3;
      continue;
    }
    if (text.startsWith('<?', lt) || text.startsWith('<!', lt)) {
      const e = text.indexOf('>', lt);
      i = e < 0 ? n : e + 1;
      continue;
    }
    if (text.startsWith('</', lt)) {
      const e = text.indexOf('>', lt);
      if (stack.length > 1) stack.pop();
      i = e < 0 ? n : e + 1;
      continue;
    }
    let p = lt + 1;
    while (p < n && !NAME_END.test(text[p])) p++;
    const node = { name: text.slice(lt + 1, p), attrs: {}, children: [], text: '' };
    let selfClose = false;
    while (p < n) {
      while (p < n && WS.test(text[p])) p++;
      if (p >= n) break;
      if (text[p] === '/') { selfClose = true; p++; continue; }
      if (text[p] === '>') { p++; break; }
      const ns = p;
      while (p < n && !ATTR_END.test(text[p])) p++;
      const aname = text.slice(ns, p);
      while (p < n && WS.test(text[p])) p++;
      let aval = '';
      if (text[p] === '=') {
        p++;
        while (p < n && WS.test(text[p])) p++;
        const q = text[p];
        if (q === '"' || q === "'") {
          const e = text.indexOf(q, p + 1);
          aval = e < 0 ? text.slice(p + 1) : text.slice(p + 1, e);
          p = e < 0 ? n : e + 1;
        } else {
          const s2 = p;
          while (p < n && !/[\s>]/.test(text[p])) p++;
          aval = text.slice(s2, p);
        }
      }
      if (aname) node.attrs[aname] = decodeEntities(aval);
    }
    stack[stack.length - 1].children.push(node);
    if (!selfClose) stack.push(node);
    i = p;
  }
  // 返回文档根元素（<status>/<log>/<info>/<blame>/<lists>/<properties>）
  return root.children.length === 1 ? root.children[0] : root;
}

function child(node, name) {
  if (!node) return null;
  for (const c of node.children) if (c.name === name) return c;
  return null;
}

function children(node, name) {
  if (!node) return [];
  return node.children.filter((c) => c.name === name);
}

/** 取直接文本；容器节点里夹在子元素之间的空白会被拼进来，需要时自行 trim。 */
function textOf(node) {
  return node ? node.text : '';
}

module.exports = { parse, child, children, textOf, decodeEntities };
