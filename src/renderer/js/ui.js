/*
 * 渲染层工具库：DOM 构造、图标、格式化、提示条、右键菜单。
 */
(function () {
  'use strict';
  const NS = (window.NS = window.NS || {});

  function append(el, c) {
    if (c == null || c === false) return;
    if (Array.isArray(c)) {
      c.forEach((x) => append(el, x));
      return;
    }
    el.appendChild(c.nodeType ? c : document.createTextNode(String(c)));
  }

  /** h('div', {class:'x', onclick: fn, dataset:{id:1}}, child, [children]) */
  function h(tag, attrs) {
    const el = document.createElement(tag);
    if (attrs) {
      for (const k of Object.keys(attrs)) {
        const v = attrs[k];
        if (v == null || v === false) continue;
        if (k === 'class') el.className = v;
        else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
        else if (k === 'html') el.innerHTML = v; // 只用于本文件里的静态图标
        else if (k === 'text') el.textContent = v;
        else if (k === 'dataset') Object.assign(el.dataset, v);
        else if (k.startsWith('--')) el.style.setProperty(k, v);
        else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
        else if (k in el && typeof v !== 'string') el[k] = v;
        else el.setAttribute(k, v === true ? '' : v);
      }
    }
    for (let i = 2; i < arguments.length; i++) append(el, arguments[i]);
    return el;
  }

  function clear(el) {
    while (el && el.firstChild) el.removeChild(el.firstChild);
    return el;
  }

  /** 清空并填充；null/false 会被跳过（replaceChildren 会把 null 渲染成 "null" 文字）。 */
  function fill(el) {
    clear(el);
    for (let i = 1; i < arguments.length; i++) append(el, arguments[i]);
    return el;
  }

  // 从相对路径构建目录树；同一路径可以同时有内容差异和属性差异。
  function pathTree(items) {
    const makeNode = (name, path) => ({ name, path, items: [], entries: [], children: new Map() });
    const root = makeNode('', '.');
    for (const item of items) {
      let node = root;
      node.entries.push(item);
      const parts = item.path === '.' ? [] : item.path.split('/').filter(Boolean);
      for (const part of parts) {
        if (!node.children.has(part)) {
          node.children.set(part, makeNode(part, node.path === '.' ? part : node.path + '/' + part));
        }
        node = node.children.get(part);
        node.entries.push(item);
      }
      node.items.push(item);
    }
    function finish(node) {
      node.children = Array.from(node.children.values(), finish);
      node.directory = node.children.length > 0 || node.items.some((item) => item.isDir);
      node.children.sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name));
      return node;
    }
    return finish(root);
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  const P2 = (n) => (n < 10 ? '0' + n : '' + n);

  function fmtDate(input) {
    if (!input) return '';
    const d = new Date(input);
    if (isNaN(d.getTime())) return String(input);
    return d.getFullYear() + '-' + P2(d.getMonth() + 1) + '-' + P2(d.getDate()) + ' ' + P2(d.getHours()) + ':' + P2(d.getMinutes());
  }

  function fmtAgo(input) {
    const t = typeof input === 'number' ? input : new Date(input).getTime();
    if (!t || isNaN(t)) return '';
    const s = Math.max(0, Math.round((Date.now() - t) / 1000));
    if (s < 60) return '刚刚';
    if (s < 3600) return Math.floor(s / 60) + ' 分钟前';
    if (s < 86400) return Math.floor(s / 3600) + ' 小时前';
    if (s < 86400 * 30) return Math.floor(s / 86400) + ' 天前';
    return fmtDate(t);
  }

  function fmtBytes(n) {
    if (n == null || isNaN(n)) return '';
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1024 / 1024).toFixed(1) + ' MB';
  }

  function fmtInt(n) {
    return String(Math.round(n || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }

  const ICONS = {
    refresh: '<path d="M20 12a8 8 0 1 1-2.6-5.9"/><path d="M20 4v5h-5"/>',
    update: '<path d="M12 4v11"/><path d="M7 11l5 5 5-5"/><path d="M5 20h14"/>',
    commit: '<path d="M12 20V9"/><path d="M7 13l5-5 5 5"/><path d="M5 4h14"/>',
    history: '<circle cx="12" cy="12" r="8"/><path d="M12 8v4l3 2"/>',
    diff: '<path d="M6 4v16"/><path d="M18 4v16"/><circle cx="6" cy="8" r="2"/><circle cx="18" cy="16" r="2"/>',
    terminal: '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="m7 9 3 3-3 3M13 15h4"/>',
    ignore: '<path d="M3 12s3.5-6 9-6 9 6 9 6-3.5 6-9 6-9-6-9-6z"/><path d="M4 4l16 16"/>',
    trophy: '<path d="M8 4h8v5a4 4 0 0 1-8 0z"/><path d="M8 6H5v1a3 3 0 0 0 3 3"/><path d="M16 6h3v1a3 3 0 0 1-3 3"/><path d="M12 13v4"/><path d="M8 20h8"/>',
    grid: '<rect x="4" y="4" width="6" height="6" rx="1"/><rect x="14" y="4" width="6" height="6" rx="1"/><rect x="4" y="14" width="6" height="6" rx="1"/><rect x="14" y="14" width="6" height="6" rx="1"/>',
    settings: '<circle cx="12" cy="12" r="3"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M5.6 18.4l2.1-2.1M16.3 7.7l2.1-2.1"/>',
    search: '<circle cx="11" cy="11" r="6"/><path d="M20 20l-4.3-4.3"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    trash: '<path d="M4 7h16"/><path d="M9 7V4h6v3"/><path d="M6 7l1 13h10l1-13"/>',
    check: '<path d="M5 12l5 5 9-10"/>',
    close: '<path d="M6 6l12 12M18 6L6 18"/>',
    folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
    file: '<path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4"/>',
    branch: '<circle cx="6" cy="6" r="2"/><circle cx="6" cy="18" r="2"/><circle cx="18" cy="8" r="2"/><path d="M6 8v8"/><path d="M18 10c0 4-6 3-6 8"/>',
    external: '<path d="M14 4h6v6"/><path d="M20 4l-9 9"/><path d="M18 14v5H5V6h5"/>',
    zap: '<path d="M13 3L5 14h6l-1 7 8-11h-6z"/>',
    music: '<path d="M9 18V6l10-2v12"/><circle cx="7" cy="18" r="2"/><circle cx="17" cy="16" r="2"/>',
    mute: '<path d="M4 9v6h4l5 4V5L8 9z"/><path d="M17 9l4 6M21 9l-4 6"/>',
    star: '<path d="M12 3l2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3 6.4 20.2l1.1-6.2L3 9.6l6.2-.9z"/>',
    undo: '<path d="M9 14L4 9l5-5"/><path d="M4 9h10a6 6 0 0 1 0 12h-3"/>',
    merge: '<circle cx="6" cy="6" r="2"/><circle cx="18" cy="18" r="2"/><circle cx="6" cy="18" r="2"/><path d="M6 8v8"/><path d="M8 6h4a6 6 0 0 1 6 6v4"/>',
    broom: '<path d="M14 4l6 6"/><path d="M17 7l-7 7"/><path d="M6 12l6 6-3 3H4l1-4z"/>',
    copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
    save: '<path d="M5 4h11l3 3v13H5z"/><path d="M8 4v5h7V4"/><path d="M8 20v-6h8v6"/>',
    left: '<path d="M15 6l-6 6 6 6"/>',
    right: '<path d="M9 6l6 6-6 6"/>',
    down: '<path d="M6 9l6 6 6-6"/>',
    lock: '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
    cloud: '<path d="M7 18a4 4 0 0 1 0-8 5 5 0 0 1 9.6-1.3A4.5 4.5 0 0 1 17 18z"/>',
    pin: '<path d="M9 4h6l-1 6 3 3H7l3-3z"/><path d="M12 13v7"/>',
    more: '<circle cx="5" cy="12" r="1.5"/><circle cx="12" cy="12" r="1.5"/><circle cx="19" cy="12" r="1.5"/>',
    info: '<circle cx="12" cy="12" r="8"/><path d="M12 11v5"/><path d="M12 8h.01"/>',
    warn: '<path d="M12 4l9 16H3z"/><path d="M12 10v4"/><path d="M12 17h.01"/>',
    package: '<path d="M4 8l8-4 8 4v8l-8 4-8-4z"/><path d="M4 8l8 4 8-4"/><path d="M12 12v8"/>',
    eye: '<path d="M3 12s3.5-6 9-6 9 6 9 6-3.5 6-9 6-9-6-9-6z"/><circle cx="12" cy="12" r="2.5"/>',
    folderplus: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M12 11v6M9 14h6"/>',
    download: '<path d="M4 16v3h16v-3"/><path d="M12 4v11"/><path d="M7 11l5 5 5-5"/>',
    user: '<circle cx="12" cy="8" r="4"/><path d="M4 20c1-4 5-6 8-6s7 2 8 6"/>',
    send: '<path d="M21 3L10 14"/><path d="M21 3l-7 18-4-7-7-4z"/>'
  };

  function icon(name) {
    const span = document.createElement('span');
    span.className = 'icon';
    span.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' + (ICONS[name] || '') + '</svg>';
    return span;
  }

  /* ------------------------------ 提示条 ------------------------------ */

  const TOAST_ICON = { ok: '✅', err: '⚠️', xp: '✨', ach: '🏆', info: '💡' };

  function toast(msg, opts) {
    opts = opts || {};
    const host = document.getElementById('toasts');
    if (!host) return null;
    const kind = opts.kind || 'info';
    const el = h('div', { class: 'toast ' + kind },
      h('span', { class: 't-ico' }, opts.icon || TOAST_ICON[kind] || '💡'),
      h('div', { class: 't-msg' },
        h('div', null, msg),
        opts.sub ? h('div', { class: 't-sub' }, opts.sub) : null));
    host.appendChild(el);
    while (host.children.length > 5) host.firstChild.remove();
    const ms = opts.ms || 3600;
    setTimeout(() => {
      el.classList.add('out');
      setTimeout(() => el.remove(), 240);
    }, ms);
    return el;
  }

  function showError(e) {
    const msg = e && e.message ? e.message : String(e);
    toast(msg, { kind: 'err', sub: e && e.hint ? e.hint : '', ms: 6500 });
    if (NS.audio) NS.audio.sfx('error');
    if (NS.fx) NS.fx.setMood('error');
    setTimeout(() => { if (NS.fx && !(NS.app && NS.app.state.busy)) NS.fx.setMood('idle'); }, 900);
  }

  /* ------------------------------ 右键菜单 ------------------------------ */

  let menuEl = null;

  function closeMenu() {
    if (menuEl) {
      menuEl.remove();
      menuEl = null;
    }
  }

  document.addEventListener('mousedown', (e) => {
    if (menuEl && !menuEl.contains(e.target)) closeMenu();
  }, true);
  window.addEventListener('blur', closeMenu);
  window.addEventListener('resize', closeMenu);

  function menu(x, y, items) {
    closeMenu();
    menuEl = h('div', { class: 'ctx-menu' });
    for (const it of items) {
      if (!it) continue;
      if (it === '-' || it.sep) {
        menuEl.appendChild(h('div', { class: 'ctx-sep' }));
        continue;
      }
      menuEl.appendChild(h('div', {
        class: 'ctx-item' + (it.danger ? ' danger' : '') + (it.disabled ? ' disabled' : ''),
        onclick: () => {
          closeMenu();
          if (!it.disabled && it.action) it.action();
        }
      }, it.icon ? icon(it.icon) : h('span', { class: 'icon' }), h('span', null, it.label), it.kbd ? h('span', { class: 'kbd' }, it.kbd) : null));
    }
    document.body.appendChild(menuEl);
    const r = menuEl.getBoundingClientRect();
    menuEl.style.left = Math.max(8, Math.min(x, window.innerWidth - r.width - 8)) + 'px';
    menuEl.style.top = Math.max(8, Math.min(y, window.innerHeight - r.height - 8)) + 'px';
    if (NS.audio) NS.audio.sfx('open', { volume: 0.5 });
    return menuEl;
  }

  /** 元素中心点（视口坐标），给特效定位用。 */
  function centerOf(el) {
    if (!el) return { x: window.innerWidth / 2, y: window.innerHeight / 2 };
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }

  /** 简单模糊匹配：子序列命中得分更高；返回 0 表示不匹配。 */
  function fuzzy(needle, hay) {
    const n = String(needle || '').toLowerCase();
    const s = String(hay || '').toLowerCase();
    if (!n) return 1;
    if (s.indexOf(n) >= 0) return 100 - s.indexOf(n);
    let i = 0;
    let score = 0;
    for (let k = 0; k < s.length && i < n.length; k++) {
      if (s[k] === n[i]) {
        score += 2;
        i++;
      }
    }
    return i === n.length ? score : 0;
  }

  NS.ui = { h, append, clear, fill, pathTree, esc, icon, ICONS, toast, showError, menu, closeMenu, centerOf, fuzzy, fmtDate, fmtAgo, fmtBytes, fmtInt };
})();
