/* NeonSVN — fx.js
 * Canvas 2D 视觉特效：底层霓虹背景（透视网格地面 + 漂浮光点）+ 上层瞬时特效
 * （粒子爆发 / 卡通无人机搬运 / 传送带 / 传送门 / 飘字 / 彩带 / 震屏）。
 * 经典浏览器脚本（非 ES module），只暴露 NS.fx，不抛异常、不依赖 eval。
 * 坐标一律为视口 CSS 像素；内部按 devicePixelRatio 缩放 canvas。
 */
(function () {
  'use strict';

  var win = (typeof window !== 'undefined') ? window : null;
  var doc = (win && win.document) ? win.document : (typeof document !== 'undefined' ? document : null);
  var root = win || (typeof globalThis !== 'undefined' ? globalThis : (typeof self !== 'undefined' ? self : null));
  if (!root) return;

  var raf = (win && typeof win.requestAnimationFrame === 'function') ? win.requestAnimationFrame.bind(win) : null;
  var caf = (win && typeof win.cancelAnimationFrame === 'function') ? win.cancelAnimationFrame.bind(win) : null;
  var perf = (typeof performance !== 'undefined' && performance && typeof performance.now === 'function') ? performance : null;

  function nowMs() { return perf ? perf.now() : Date.now(); }
  function num(v, d) { return (typeof v === 'number' && isFinite(v)) ? v : d; }
  function clampNum(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }
  function clamp01(v) { return v < 0 ? 0 : (v > 1 ? 1 : v); }
  function mod1(v) { return v - Math.floor(v); }
  function easeInOut(p) { return p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2; }
  function qbez(a, c, b, t) { var it = 1 - t; return it * it * a + 2 * it * t * c + t * t * b; }

  function cssRgb(c) {
    return 'rgb(' + Math.round(c[0]) + ',' + Math.round(c[1]) + ',' + Math.round(c[2]) + ')';
  }
  function rgba(c, a) {
    if (!(a > 0)) a = 0; else if (a > 1) a = 1;
    return 'rgba(' + Math.round(c[0]) + ',' + Math.round(c[1]) + ',' + Math.round(c[2]) + ',' + a.toFixed(3) + ')';
  }
  function mixWhite(c, k) {
    return [c[0] + (255 - c[0]) * k, c[1] + (255 - c[1]) * k, c[2] + (255 - c[2]) * k];
  }

  // ---------- 颜色解析（#rgb / #rrggbb / rgb() / [r,g,b]）----------
  var colorCache = Object.create(null);
  function parseColor(c) {
    if (c && typeof c === 'object' && typeof c.length === 'number' && c.length >= 3) {
      return [clampNum(num(+c[0], 0), 0, 255), clampNum(num(+c[1], 0), 0, 255), clampNum(num(+c[2], 0), 0, 255)];
    }
    if (typeof c !== 'string') return null;
    var k = c.replace(/^\s+|\s+$/g, '');
    if (!k) return null;
    if (colorCache[k] !== undefined) return colorCache[k];
    var out = null, hex;
    if (k.charAt(0) === '#') {
      hex = k.slice(1);
      if (hex.length === 3) {
        out = [parseInt(hex.charAt(0) + hex.charAt(0), 16), parseInt(hex.charAt(1) + hex.charAt(1), 16), parseInt(hex.charAt(2) + hex.charAt(2), 16)];
      } else if (hex.length >= 6) {
        out = [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16)];
      }
    } else {
      var m = k.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i);
      if (m) out = [Math.round(+m[1]), Math.round(+m[2]), Math.round(+m[3])];
    }
    if (!out || isNaN(out[0]) || isNaN(out[1]) || isNaN(out[2])) return null;
    out = [clampNum(out[0], 0, 255), clampNum(out[1], 0, 255), clampNum(out[2], 0, 255)];
    colorCache[k] = out;
    return out;
  }

  // ---------- 调色板 / 质量 / 上限 ----------
  var BASE_BG = '#060913';
  var PALETTE = {
    idle:    { a: [62, 242, 255],  b: [79, 140, 255],  speed: 1.0,  line: 0 }, // 青蓝慢速
    busy:    { a: [255, 194, 75],  b: [255, 140, 80],  speed: 1.55, line: 0 }, // 琥珀中速
    success: { a: [77, 255, 176],  b: [62, 242, 255],  speed: 1.15, line: 0 }, // 翠绿
    error:   { a: [255, 90, 110],  b: [255, 79, 216],  speed: 1.35, line: 0 }, // 绯红
    warp:    { a: [255, 79, 216],  b: [157, 123, 255], speed: 2.9,  line: 1 }  // 品红 + 速度线
  };
  var CAPS_FULL = { dust: 64, part: 400, conf: 136 };   // 64 + 400 + 136 = 600
  var CAPS_REDUCED = { dust: 32, part: 200, conf: 68 }; // 总数减半
  var MAX_PARTICLES = 600;

  var CONFETTI_RGB = [
    [62, 242, 255], [255, 79, 216], [255, 194, 75], [77, 255, 176],
    [255, 90, 110], [157, 123, 255], [235, 245, 255]
  ];
  var DUST_WHITE = [210, 236, 255];
  var CRATE_FONT = '600 12px "SF Mono", Menlo, monospace';

  // 背景速度线用固定随机种子
  var SPEED_LINES = [];
  (function () {
    for (var i = 0; i < 34; i++) {
      SPEED_LINES.push({ a: Math.random() * 6.2832, o: Math.random(), l: 0.06 + Math.random() * 0.16, sp: 0.75 + Math.random() * 0.9 });
    }
  })();

  // ---------- 状态 ----------
  var state = {
    time: 0,
    bgScroll: 0,
    px: 0, py: 0,   // 当前视差
    tx: 0, ty: 0,   // 目标视差
    quality: 'full',
    mood: 'idle',
    fps: 0,
    shake: null,
    shakeTimer: 0,
    conveyor: null,
    portal: null
  };

  var cur = {
    a: PALETTE.idle.a.slice(),
    b: PALETTE.idle.b.slice(),
    speed: PALETTE.idle.speed,
    line: PALETTE.idle.line
  };
  var moodTarget = PALETTE.idle;

  var dust = [];
  var particles = [];
  var confettiList = [];
  var texts = [];
  var carries = [];

  function caps() { return state.quality === 'reduced' ? CAPS_REDUCED : CAPS_FULL; }

  // ---------- 画布层 ----------
  function emptyLayer() { return { el: null, ctx: null, w: 0, h: 0, dpr: 1, vig: null }; }
  var bg = emptyLayer();
  var fx = emptyLayer();
  var inited = false;
  var lastDpr = 1;

  function getDpr() {
    var d = (win && win.devicePixelRatio) || 1;
    if (!(d > 0) || !isFinite(d)) d = 1;
    return Math.min(d, 3);
  }
  function viewW() { return (fx && fx.w) || (bg && bg.w) || (win && win.innerWidth) || 0; }
  function viewH() { return (fx && fx.h) || (bg && bg.h) || (win && win.innerHeight) || 0; }

  function makeLayer(el) {
    var L = emptyLayer();
    if (!el || typeof el.getContext !== 'function') return L;
    var ctx = null;
    try { ctx = el.getContext('2d'); } catch (e) { ctx = null; }
    if (!ctx) return L;
    L.el = el; L.ctx = ctx;
    return L;
  }

  function resizeLayer(L) {
    if (!L || !L.el) return;
    var dpr = getDpr();
    var w = 0, h = 0;
    try { w = L.el.clientWidth || 0; h = L.el.clientHeight || 0; } catch (e) { w = 0; h = 0; }
    if (!w || !h) { w = (win && win.innerWidth) || 0; h = (win && win.innerHeight) || 0; }
    if (w <= 0 || h <= 0) return;
    L.dpr = dpr; L.w = w; L.h = h;
    var pw = Math.round(w * dpr), ph = Math.round(h * dpr);
    try {
      if (L.el.width !== pw) L.el.width = pw;
      if (L.el.height !== ph) L.el.height = ph;
    } catch (e) { /* ignore */ }
    L.vig = null;
  }

  // ---------- 背景漂浮光点 ----------
  function makeDust() {
    var big = Math.random() < 0.16;
    return {
      x: Math.random(), y: Math.random(),
      z: 0.25 + Math.random() * 0.75,
      s: big ? 2.4 + Math.random() * 1.4 : 1 + Math.random() * 1.6,
      ph: Math.random() * 6.2832,
      tw: 0.5 + Math.random() * 1.6,
      sp: (Math.random() * 0.009 + 0.0025) * (Math.random() < 0.5 ? -1 : 1),
      c: (Math.random() * 3) | 0,
      big: big
    };
  }
  function syncDust() {
    var target = caps().dust;
    while (dust.length < target) dust.push(makeDust());
    if (dust.length > target) dust.length = target;
  }

  // ---------- 通用绘制辅助 ----------
  function rrPath(ctx, x, y, w, h, r) {
    r = Math.min(r, w * 0.5, h * 0.5);
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  function ellipsePath(ctx, x, y, rx, ry) {
    if (rx < 0.1) rx = 0.1;
    if (typeof ctx.ellipse === 'function') {
      ctx.beginPath();
      ctx.ellipse(x, y, rx, ry, 0, 0, Math.PI * 2);
      return;
    }
    ctx.save();
    ctx.translate(x, y);
    ctx.scale(1, ry / rx);
    ctx.beginPath();
    ctx.arc(0, 0, rx, 0, Math.PI * 2);
    ctx.restore();
  }

  function setDash(ctx, arr) {
    if (typeof ctx.setLineDash === 'function') ctx.setLineDash(arr);
  }

  // 卡通货箱：圆角箱体 + 粗描边 + 高光 + 两条绑带 + 等宽字体标签（最多 10 字符）
  // 以原点为中心；调用方负责 save/restore 与平移旋转。
  function drawCrate(ctx, w, h, rgb, cssColor, label, glow) {
    var hw = w * 0.5, hh = h * 0.5;
    var r = Math.min(7, h * 0.22);

    // 箱体底色
    var g = ctx.createLinearGradient(0, -hh, 0, hh);
    g.addColorStop(0, '#1a2748');
    g.addColorStop(0.55, '#0c1530');
    g.addColorStop(1, '#070c1c');
    rrPath(ctx, -hw, -hh, w, h, r);
    ctx.fillStyle = g;
    ctx.fill();

    // 绑带 + 顶部高光（裁剪在箱体内）
    ctx.save();
    rrPath(ctx, -hw, -hh, w, h, r);
    ctx.clip();
    var sw = Math.max(3, w * 0.045);
    var so = Math.max(4, w * 0.07);
    ctx.fillStyle = rgba(rgb, 0.34);
    ctx.fillRect(-hw + so, -hh, sw, h);
    ctx.fillRect(hw - so - sw, -hh, sw, h);
    ctx.fillStyle = rgba(rgb, 0.8);
    ctx.fillRect(-hw + so, -hh, 1.3, h);
    ctx.fillRect(hw - so - sw, -hh, 1.3, h);
    var hg = ctx.createLinearGradient(0, -hh, 0, 0);
    hg.addColorStop(0, 'rgba(255,255,255,0.24)');
    hg.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = hg;
    ctx.fillRect(-hw, -hh, w, h * 0.44);
    ctx.restore();

    // 粗描边 + 发光
    rrPath(ctx, -hw, -hh, w, h, r);
    ctx.lineJoin = 'round';
    ctx.shadowColor = cssColor;
    ctx.shadowBlur = num(glow, 9);
    ctx.strokeStyle = cssColor;
    ctx.lineWidth = Math.max(2.2, h * 0.085);
    ctx.stroke();
    ctx.shadowBlur = 0;

    // 左上角高光
    ctx.strokeStyle = 'rgba(255,255,255,0.5)';
    ctx.lineWidth = 1.4;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(-hw + r + 2.5, -hh + 3.4);
    ctx.lineTo(-hw + r + 2.5 + Math.min(13, w * 0.2), -hh + 3.4);
    ctx.stroke();

    // 标签（等宽字体，最多 10 字符）
    ctx.font = CRATE_FONT;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.shadowColor = rgba(rgb, 0.95);
    ctx.shadowBlur = 6;
    ctx.fillStyle = '#eaf4ff';
    ctx.fillText(label, 0, 0.5, Math.max(10, w - 8));
    ctx.shadowBlur = 0;
  }

  function measureCrate(label, minW, maxW) {
    var tw = label.length * 7.4;
    if (fx.ctx && typeof fx.ctx.measureText === 'function') {
      try {
        fx.ctx.save();
        fx.ctx.font = CRATE_FONT;
        var m = fx.ctx.measureText(label);
        if (m && typeof m.width === 'number' && isFinite(m.width)) tw = m.width;
        fx.ctx.restore();
      } catch (e) { /* ignore */ }
    }
    return Math.round(clampNum(tw + 22, minW, maxW));
  }

  // 传送门核心图形（独立 portal 与传送带右端共用）
  function drawPortalCore(ctx, x, y, r, rgbA, rgbB, rot, scale, alpha, boost) {
    boost = boost || 0;
    ctx.save();
    ctx.translate(x, y);
    ctx.scale(scale, scale);
    ctx.globalCompositeOperation = 'lighter';

    // 内部辉光
    var g = ctx.createRadialGradient(0, 0, r * 0.05, 0, 0, r * 1.18);
    g.addColorStop(0, rgba(mixWhite(rgbA, 0.65), 0.85 * alpha));
    g.addColorStop(0.35, rgba(rgbA, (0.5 + 0.2 * boost) * alpha));
    g.addColorStop(0.68, rgba(rgbB, 0.24 * alpha));
    g.addColorStop(1, rgba(rgbB, 0));
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(0, 0, r * 1.18, 0, 6.2832);
    ctx.fill();

    // 旋涡弧线
    ctx.lineCap = 'round';
    for (var i = 0; i < 3; i++) {
      var a0 = rot * (1.3 + i * 0.22) + i * 2.094;
      ctx.strokeStyle = rgba(mixWhite(i % 2 ? rgbB : rgbA, 0.35), 0.5 * alpha);
      ctx.lineWidth = Math.max(1.2, r * 0.07);
      ctx.beginPath();
      ctx.arc(0, 0, r * (0.28 + i * 0.14), a0, a0 + 1.9);
      ctx.stroke();
    }

    // 核心亮点
    var cg = ctx.createRadialGradient(0, 0, 0, 0, 0, r * 0.3);
    cg.addColorStop(0, 'rgba(255,255,255,' + (0.85 * alpha).toFixed(3) + ')');
    cg.addColorStop(0.5, rgba(rgbA, 0.5 * alpha));
    cg.addColorStop(1, rgba(rgbA, 0));
    ctx.fillStyle = cg;
    ctx.beginPath();
    ctx.arc(0, 0, r * 0.3, 0, 6.2832);
    ctx.fill();

    // 外圈旋转虚线环
    var gb = 1 + boost * 0.9;
    ctx.shadowColor = rgba(rgbA, alpha);
    ctx.shadowBlur = Math.max(6, r * 0.38) * gb;
    ctx.strokeStyle = rgba(mixWhite(rgbA, 0.15), 0.95 * alpha);
    ctx.lineWidth = Math.max(2, r * 0.085);
    setDash(ctx, [r * 0.34, r * 0.2]);
    ctx.lineDashOffset = -rot * r * 0.9;
    ctx.beginPath();
    ctx.arc(0, 0, r * 0.88, 0, 6.2832);
    ctx.stroke();

    // 内圈反向虚线环
    ctx.shadowColor = rgba(rgbB, alpha);
    ctx.shadowBlur = Math.max(4, r * 0.2) * gb;
    ctx.strokeStyle = rgba(rgbB, 0.85 * alpha);
    ctx.lineWidth = Math.max(1.4, r * 0.055);
    setDash(ctx, [r * 0.2, r * 0.16]);
    ctx.lineDashOffset = rot * r * 1.4;
    ctx.beginPath();
    ctx.arc(0, 0, r * 0.64, 0, 6.2832);
    ctx.stroke();

    setDash(ctx, []);
    ctx.lineDashOffset = 0;
    ctx.restore();
  }

  // ---------- 背景绘制 ----------
  function drawBg() {
    var L = bg;
    if (!L.ctx || L.w <= 0 || L.h <= 0) return;
    var ctx = L.ctx, w = L.w, h = L.h, t = state.time;
    ctx.setTransform(L.dpr, 0, 0, L.dpr, 0, 0);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    ctx.shadowBlur = 0;
    ctx.shadowColor = 'rgba(0,0,0,0)';
    setDash(ctx, []);
    ctx.lineDashOffset = 0;

    // 底色
    ctx.fillStyle = BASE_BG;
    ctx.fillRect(0, 0, w, h);

    var main = cur.a, sec = cur.b;
    var vpx = w * 0.5 + state.px * 46;
    var horizon = h * 0.34 + state.py * 10;
    var gh = h - horizon;
    var i, a;

    ctx.globalCompositeOperation = 'lighter';

    // 天幕渐变 + 地平线光晕
    var sky = ctx.createLinearGradient(0, 0, 0, horizon);
    sky.addColorStop(0, rgba(sec, 0));
    sky.addColorStop(0.55, rgba(sec, 0.045));
    sky.addColorStop(1, rgba(main, 0.16));
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, w, horizon);

    var halo = ctx.createRadialGradient(vpx, horizon, 0, vpx, horizon, Math.max(w * 0.55, 240));
    halo.addColorStop(0, rgba(main, 0.28));
    halo.addColorStop(0.35, rgba(main, 0.10));
    halo.addColorStop(0.7, rgba(sec, 0.03));
    halo.addColorStop(1, rgba(sec, 0));
    ctx.fillStyle = halo;
    ctx.fillRect(0, 0, w, h);

    // 地面色调
    var gg = ctx.createLinearGradient(0, horizon, 0, h);
    gg.addColorStop(0, rgba(main, 0.20));
    gg.addColorStop(0.25, rgba(sec, 0.07));
    gg.addColorStop(0.7, rgba(sec, 0.015));
    gg.addColorStop(1, rgba(sec, 0));
    ctx.fillStyle = gg;
    ctx.fillRect(0, horizon, w, gh);

    // 天幕稀疏漂浮光点（视差 + 闪烁）
    for (i = 0; i < dust.length; i++) {
      var d = dust[i];
      var dx = mod1(d.x + t * d.sp) * w + state.px * d.z * 26;
      var dy = d.y * horizon * 0.94 + state.py * d.z * 12 + Math.sin(t * d.tw + d.ph) * 3.5;
      if (dy < -4 || dy > horizon - 2) continue;
      var tw = 0.45 + 0.55 * Math.sin(t * d.tw * 1.6 + d.ph);
      if (tw < 0) tw = 0;
      a = (0.18 + 0.62 * tw) * (0.30 + 0.70 * d.z);
      var dc = d.c === 0 ? main : (d.c === 1 ? sec : DUST_WHITE);
      var sz = d.s * (0.55 + d.z * 0.8);
      ctx.fillStyle = rgba(dc, a);
      ctx.fillRect(dx - sz * 0.5, dy - sz * 0.5, sz, sz);
      if (d.big) {
        ctx.fillStyle = rgba(dc, a * 0.22);
        ctx.fillRect(dx - sz * 1.5, dy - sz * 1.5, sz * 3, sz * 3);
      }
    }

    // 透视网格：横向线（由地平线向近处滚动）
    var N = state.quality === 'reduced' ? 9 : 15;
    var fr = mod1(state.bgScroll);
    for (i = 0; i < N; i++) {
      var tt = (i + fr) / N;
      if (tt < 0.004) continue;
      var gy = horizon + gh * Math.pow(tt, 2.35);
      a = 0.05 + 0.46 * Math.pow(tt, 1.15);
      ctx.strokeStyle = rgba(main, a);
      ctx.lineWidth = 0.5 + 1.7 * tt;
      ctx.beginPath();
      ctx.moveTo(0, gy);
      ctx.lineTo(w, gy);
      ctx.stroke();
    }

    // 透视网格：纵向线（汇聚到消失点）
    var M = state.quality === 'reduced' ? 13 : 21;
    var drift = mod1(t * 0.03);
    for (var j = -M - 1; j <= M + 1; j++) {
      var u = ((j - drift) / M) * (w * 0.74);
      var bx = vpx + u;
      if (bx < -w * 0.25 || bx > w * 1.25) continue;
      var edge = Math.min(1, Math.abs(u) / (w * 0.85));
      a = 0.34 * (1 - 0.55 * edge);
      ctx.strokeStyle = rgba(main, a);
      ctx.lineWidth = 1 + 0.5 * edge;
      ctx.beginPath();
      ctx.moveTo(vpx + u * 0.045, horizon + gh * 0.045);
      ctx.lineTo(bx, h);
      ctx.stroke();
    }

    // warp 速度线
    if (cur.line > 0.02) {
      var maxR = Math.sqrt(w * w + h * h) * 0.62;
      var bright = mixWhite(main, 0.45);
      ctx.lineCap = 'round';
      for (i = 0; i < SPEED_LINES.length; i++) {
        var sl = SPEED_LINES[i];
        var pr = mod1(sl.o + t * sl.sp * (0.55 + cur.speed * 0.25));
        var d0 = 0.1 * maxR + pr * maxR;
        var d1 = d0 + sl.l * maxR * (0.35 + pr);
        var ca = Math.cos(sl.a), sa = Math.sin(sl.a);
        a = cur.line * 0.55 * Math.sin(Math.PI * Math.min(1, pr * 1.05));
        ctx.strokeStyle = rgba(bright, a);
        ctx.lineWidth = 0.8 + pr * 1.8;
        ctx.beginPath();
        ctx.moveTo(vpx + ca * d0, horizon + sa * d0);
        ctx.lineTo(vpx + ca * d1, horizon + sa * d1);
        ctx.stroke();
      }
      ctx.lineCap = 'butt';
    }

    // 地平线发光
    ctx.save();
    ctx.shadowColor = rgba(main, 0.95);
    ctx.shadowBlur = 18;
    ctx.strokeStyle = rgba(mixWhite(main, 0.2), 0.9);
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(0, horizon);
    ctx.lineTo(w, horizon);
    ctx.stroke();
    ctx.restore();

    // 暗角
    ctx.globalCompositeOperation = 'source-over';
    if (!L.vig) {
      var vg = ctx.createRadialGradient(w * 0.5, h * 0.46, Math.min(w, h) * 0.22, w * 0.5, h * 0.46, Math.max(w, h) * 0.78);
      vg.addColorStop(0, 'rgba(0,0,0,0)');
      vg.addColorStop(0.62, 'rgba(0,0,0,0.20)');
      vg.addColorStop(1, 'rgba(0,0,0,0.74)');
      L.vig = vg;
    }
    ctx.fillStyle = L.vig;
    ctx.fillRect(0, 0, w, h);
  }

  // ---------- 传送带几何 ----------
  function conveyorGeom(cv) {
    var ix = cv.x + 4;
    var iy = cv.y + cv.h * 0.16;
    var iw = Math.max(40, cv.w - 8);
    var ih = Math.max(20, cv.h * 0.68);
    var rad = Math.min(16, ih * 0.45);
    var pr = Math.max(11, ih * 0.62);
    var pxp = ix + iw - pr * 1.1;
    if (pxp - pr < ix + 4) pxp = ix + iw - pr - 2;
    var pyp = iy + ih * 0.5;
    var sx = ix + rad + 4;
    return { ix: ix, iy: iy, iw: iw, ih: ih, rad: rad, pr: pr, pxp: pxp, pyp: pyp, sx: sx };
  }

  // ---------- 瞬时对象更新 ----------
  function updateParticles(dt) {
    for (var i = particles.length - 1; i >= 0; i--) {
      var p = particles[i];
      p.life -= dt;
      if (p.life <= 0) {
        particles[i] = particles[particles.length - 1];
        particles.pop();
        continue;
      }
      p.vy += p.gravity * dt;
      var dmp = Math.exp(-p.drag * dt);
      p.vx *= dmp;
      p.vy *= dmp;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
    }
  }

  function updateConfetti(dt) {
    var H = fx.h || viewH() || 0;
    for (var i = confettiList.length - 1; i >= 0; i--) {
      var f = confettiList[i];
      f.life -= dt;
      if (f.life <= 0 || f.y > H + 70) {
        confettiList[i] = confettiList[confettiList.length - 1];
        confettiList.pop();
        continue;
      }
      f.vy += (f.origin ? 300 : 160) * dt;
      if (f.vy > 320) f.vy = 320;
      f.vx += Math.sin(state.time * 3.1 + f.phase) * f.sway * dt;
      f.vx *= Math.exp(-1.0 * dt);
      f.x += f.vx * dt;
      f.y += f.vy * dt;
      f.rot += f.vr * dt;
    }
  }

  function updateTexts(dt) {
    for (var i = texts.length - 1; i >= 0; i--) {
      var f = texts[i];
      f.life -= dt;
      if (f.life <= 0) texts.splice(i, 1);
    }
  }

  function updateCarries(now) {
    for (var i = carries.length - 1; i >= 0; i--) {
      var c = carries[i];
      if (now >= c.start + c.delay + c.duration) finishCarry(c);
    }
  }

  function updatePortal(dt) {
    var pt = state.portal;
    if (!pt) return;
    pt.rot += dt * 1.7;
    pt.pulse = Math.max(0, pt.pulse - dt / 0.5);
    var target = pt.visible ? 1 : 0;
    pt.alpha += (target - pt.alpha) * Math.min(1, dt * 10);
    if (!pt.visible && pt.alpha < 0.02) state.portal = null;
  }

  function updateConveyor(dt) {
    var cv = state.conveyor;
    if (!cv) return;
    var geo = conveyorGeom(cv);
    cv.geo = geo;
    cv.rot += dt * 2.4;
    cv.flash = Math.max(0, cv.flash - dt * 3.5);
    cv.age += dt;

    if (cv.running) {
      cv.phase += dt * Math.max(46, geo.ih * 1.55);
      cv.spawnT -= dt;
      if (cv.spawnT <= 0 && cv.boxes.length < 2 && cv.age > 0.12) {
        var label = cv.labels[cv.li % cv.labels.length];
        cv.li++;
        var bw = measureCrate(label, 46, 112);
        var maxBw = Math.max(44, geo.iw * 0.5);
        if (bw > maxBw) bw = Math.round(maxBw);
        var bh = clampNum(geo.ih * 0.92, 22, 32);
        cv.boxes.push({
          label: label, w: bw, h: bh, t: 0, seed: Math.random() * 6.2832,
          x: 0, y: 0, travel: 0, sc: 1, sa: 1, rot: 0
        });
        cv.spawnT = cv.every;
      }
    } else {
      cv.alpha -= dt / 0.3;
      if (cv.alpha <= 0) { state.conveyor = null; return; }
    }

    for (var i = cv.boxes.length - 1; i >= 0; i--) {
      var b = cv.boxes[i];
      b.t += dt;
      b.travel = b.t / cv.trip;
      if (b.travel >= 1) {
        cv.flash = 1;
        if (!(doc && doc.hidden)) {
          burst(geo.pxp, geo.pyp, { color: cv.color || cssRgb(cur.a), count: 10, power: 2.2, life: 0.45 });
        }
        cv.boxes.splice(i, 1);
        continue;
      }
      var sx = geo.sx + b.w * 0.5;
      b.x = sx + (geo.pxp - sx) * b.travel;
      b.y = geo.pyp + Math.sin(b.t * 8.5 + b.seed) * 1.4;
      var k = clamp01((b.travel - 0.86) / 0.14);
      b.sc = 1 - 0.5 * k * k;
      b.sa = 1 - k * 0.7;
      b.rot = -0.04 + Math.sin(b.t * 6.5 + b.seed) * 0.035;
    }
  }

  // ---------- 前景绘制 ----------
  function drawConveyor(ctx) {
    var cv = state.conveyor;
    if (!cv || cv.alpha <= 0.01) return;
    var geo = cv.geo || conveyorGeom(cv);
    var colRgb = cv.color ? (parseColor(cv.color) || cur.a) : cur.a;
    var rgb = [Math.round(colRgb[0]), Math.round(colRgb[1]), Math.round(colRgb[2])];
    var css = cssRgb(rgb);
    var colB = [Math.round(cur.b[0]), Math.round(cur.b[1]), Math.round(cur.b[2])];

    ctx.save();
    ctx.globalAlpha = cv.alpha;

    // 底座
    rrPath(ctx, geo.ix - 3, geo.iy - 3, geo.iw + 6, geo.ih + 6, geo.rad + 3);
    ctx.fillStyle = 'rgba(6,9,19,0.74)';
    ctx.fill();
    rrPath(ctx, geo.ix, geo.iy, geo.iw, geo.ih, geo.rad);
    var bgGrad = ctx.createLinearGradient(0, geo.iy, 0, geo.iy + geo.ih);
    bgGrad.addColorStop(0, '#121c3a');
    bgGrad.addColorStop(1, '#070c1c');
    ctx.fillStyle = bgGrad;
    ctx.fill();

    // 履带条纹（向左滚动）
    ctx.save();
    rrPath(ctx, geo.ix + 3, geo.iy + 3, geo.iw - 6, geo.ih - 6, Math.max(1, geo.rad - 3));
    ctx.clip();
    ctx.globalCompositeOperation = 'lighter';
    var gap = Math.max(18, geo.ih * 0.46);
    var off = cv.phase % gap;
    var slant = geo.ih * 0.42;
    ctx.strokeStyle = rgba(rgb, 0.3);
    ctx.lineWidth = Math.max(2, geo.ih * 0.08);
    ctx.beginPath();
    for (var x = geo.ix - gap - off; x < geo.ix + geo.iw + gap; x += gap) {
      ctx.moveTo(x, geo.iy + geo.ih + 4);
      ctx.lineTo(x + slant, geo.iy - 4);
    }
    ctx.stroke();
    ctx.restore();

    // 左端滚轮
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    var rrad = geo.ih * 0.19;
    var rcx = geo.ix + geo.rad + rrad * 0.5;
    var rcy = geo.iy + geo.ih * 0.5;
    ctx.strokeStyle = rgba(rgb, 0.6);
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    ctx.arc(rcx, rcy, rrad, 0, 6.2832);
    ctx.stroke();
    ctx.beginPath();
    for (var s = 0; s < 3; s++) {
      var sa = cv.phase * 0.09 + s * 2.094;
      ctx.moveTo(rcx + Math.cos(sa) * rrad * 0.3, rcy + Math.sin(sa) * rrad * 0.3);
      ctx.lineTo(rcx + Math.cos(sa) * rrad * 0.84, rcy + Math.sin(sa) * rrad * 0.84);
    }
    ctx.stroke();
    ctx.restore();

    // 两侧栏杆
    rrPath(ctx, geo.ix, geo.iy, geo.iw, geo.ih, geo.rad);
    ctx.shadowColor = css;
    ctx.shadowBlur = 10;
    ctx.strokeStyle = rgba(rgb, 0.85);
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.shadowBlur = 0;

    // 右端传送门
    drawPortalCore(ctx, geo.pxp, geo.pyp, geo.pr, rgb, colB, cv.rot, 1 + cv.flash * 0.22, 1, cv.flash);

    // 货箱
    for (var i = 0; i < cv.boxes.length; i++) {
      var b = cv.boxes[i];
      ctx.save();
      ctx.globalAlpha = cv.alpha * b.sa;
      ctx.translate(b.x, b.y);
      ctx.rotate(b.rot);
      ctx.scale(b.sc, b.sc);
      drawCrate(ctx, b.w, b.h, rgb, css, b.label, 8);
      ctx.restore();
    }

    ctx.restore();
  }

  function drawPortal(ctx) {
    var pt = state.portal;
    if (!pt || pt.alpha <= 0.01) return;
    var p = 1 - clamp01(pt.pulse);
    var boost = pt.pulse > 0 ? Math.sin(Math.PI * p) : 0;
    var sc = 1 + 0.32 * boost;
    var r = pt.r * (1 + 0.035 * Math.sin(state.time * 3));
    drawPortalCore(ctx, pt.x, pt.y, r, cur.a, cur.b, pt.rot, sc, pt.alpha, boost);
  }

  function drawCarry(ctx, c, now) {
    var u = (now - c.start - c.delay) / c.duration;
    if (u < 0) return;
    if (u > 1) u = 1;
    var e = easeInOut(u);
    var px = qbez(c.from.x, c.ctrl.x, c.to.x, e);
    var py = qbez(c.from.y, c.ctrl.y, c.to.y, e);
    var dx = 2 * (1 - e) * (c.ctrl.x - c.from.x) + 2 * e * (c.to.x - c.ctrl.x);
    var dy = 2 * (1 - e) * (c.ctrl.y - c.from.y) + 2 * e * (c.to.y - c.ctrl.y);
    var ang = Math.atan2(dy, dx);
    var tilt = clampNum(ang * 0.42, -0.5, 0.5);
    var alpha = Math.min(1, u / 0.07) * Math.min(1, (1 - u) / 0.05);
    if (alpha <= 0.01) return;
    var t = state.time;
    var rgb = c.rgb;

    // 渐隐拖尾
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    ctx.lineCap = 'round';
    var ppx = px, ppy = py;
    for (var k = 1; k <= 7; k++) {
      var ue = clamp01(u - k * 0.034);
      var ee = easeInOut(ue);
      var tx = qbez(c.from.x, c.ctrl.x, c.to.x, ee);
      var ty = qbez(c.from.y, c.ctrl.y, c.to.y, ee);
      ctx.strokeStyle = rgba(rgb, (1 - k / 8) * 0.42 * alpha);
      ctx.lineWidth = 7.5 - k * 0.85;
      ctx.beginPath();
      ctx.moveTo(ppx, ppy);
      ctx.lineTo(tx, ty);
      ctx.stroke();
      ppx = tx; ppy = ty;
    }
    ctx.restore();

    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.translate(px, py);
    ctx.rotate(tilt);

    // 机臂
    ctx.strokeStyle = rgba(rgb, 0.85);
    ctx.lineWidth = 2;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(-5, -6);
    ctx.lineTo(-13, -10);
    ctx.moveTo(5, -6);
    ctx.lineTo(13, -10);
    ctx.stroke();

    // 两只旋转的旋翼（椭圆宽度随时间变化）
    var rxs = [
      10 * (0.28 + 0.72 * Math.abs(Math.sin(t * 26))),
      10 * (0.28 + 0.72 * Math.abs(Math.sin(t * 26 + 1.7)))
    ];
    var rps = [[-13, -11], [13, -11]];
    for (var ri = 0; ri < 2; ri++) {
      ellipsePath(ctx, rps[ri][0], rps[ri][1], rxs[ri], 2.4);
      ctx.fillStyle = rgba(rgb, 0.26);
      ctx.fill();
      ctx.strokeStyle = rgba(rgb, 0.92);
      ctx.lineWidth = 1.4;
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(rps[ri][0], rps[ri][1], 1.6, 0, 6.2832);
      ctx.fillStyle = 'rgba(255,255,255,0.92)';
      ctx.fill();
    }

    // 机身
    rrPath(ctx, -16, -8, 32, 16, 5.5);
    ctx.fillStyle = '#0b1430';
    ctx.fill();
    ctx.shadowColor = c.color;
    ctx.shadowBlur = 9;
    ctx.strokeStyle = c.color;
    ctx.lineWidth = 2.2;
    ctx.lineJoin = 'round';
    ctx.stroke();
    ctx.shadowBlur = 0;
    ctx.strokeStyle = 'rgba(255,255,255,0.55)';
    ctx.lineWidth = 1.2;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(-10, -4.8);
    ctx.lineTo(3, -4.8);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(9.5, -0.5, 2.1, 0, 6.2832);
    ctx.fillStyle = '#eaf6ff';
    ctx.fill();

    // 吊绳
    ctx.strokeStyle = 'rgba(214,232,255,0.85)';
    ctx.lineWidth = 1.3;
    ctx.beginPath();
    ctx.moveTo(0, 8);
    ctx.lineTo(0, 20);
    ctx.stroke();

    // 货箱（绕吊点轻微摆动）
    ctx.save();
    ctx.translate(0, 20);
    ctx.rotate(Math.sin(t * 2.3 + c.seed) * 0.075);
    ctx.translate(0, c.boxH * 0.5);
    drawCrate(ctx, c.boxW, c.boxH, rgb, c.color, c.label, 10);
    ctx.restore();

    ctx.restore();
  }

  function drawParticles(ctx) {
    if (!particles.length) return;
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    ctx.lineCap = 'round';
    for (var i = 0; i < particles.length; i++) {
      var p = particles[i];
      var lifeK = p.life / p.maxLife;
      if (lifeK <= 0) continue;
      var al = lifeK * lifeK * 0.95;
      ctx.strokeStyle = 'rgba(' + p.r + ',' + p.g + ',' + p.b + ',' + al.toFixed(3) + ')';
      ctx.lineWidth = p.size * (0.35 + 0.65 * lifeK);
      ctx.beginPath();
      ctx.moveTo(p.x - p.vx * 0.03, p.y - p.vy * 0.03);
      ctx.lineTo(p.x, p.y);
      ctx.stroke();
      if (p.core) {
        ctx.fillStyle = 'rgba(255,255,255,' + (al * 0.6).toFixed(3) + ')';
        ctx.fillRect(p.x - 1, p.y - 1, 2, 2);
      }
    }
    ctx.restore();
  }

  function drawConfetti(ctx) {
    if (!confettiList.length) return;
    ctx.save();
    for (var i = 0; i < confettiList.length; i++) {
      var f = confettiList[i];
      var a = Math.min(1, f.life / 0.55);
      if (a <= 0.01) continue;
      var flip = Math.cos(f.phase + state.time * f.flip);
      ctx.save();
      ctx.translate(f.x, f.y);
      ctx.rotate(f.rot);
      ctx.scale(1, flip);
      ctx.fillStyle = rgba(f.c, a);
      ctx.fillRect(-f.w * 0.5, -f.h * 0.5, f.w, f.h);
      ctx.restore();
    }
    ctx.restore();
  }

  function drawTexts(ctx) {
    if (!texts.length) return;
    ctx.save();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (var i = 0; i < texts.length; i++) {
      var f = texts[i];
      var p = clamp01(1 - f.life / f.maxLife);
      var a = Math.min(1, p / 0.12) * Math.min(1, (1 - p) / 0.4);
      if (a <= 0.01) continue;
      var y = f.y - 56 * (1 - Math.pow(1 - p, 2.3));
      var sc = 0.82 + 0.18 * Math.min(1, p / 0.16) + 0.05 * Math.sin(Math.min(1, p / 0.28) * Math.PI);
      ctx.save();
      ctx.translate(f.x, y);
      ctx.scale(sc, sc);
      ctx.font = '700 ' + f.size + 'px "SF Mono", Menlo, monospace';
      ctx.shadowColor = f.css;
      ctx.shadowBlur = 14;
      ctx.fillStyle = rgba(f.rgb, a);
      ctx.fillText(f.text, 0, 0);
      ctx.shadowBlur = 0;
      ctx.fillStyle = 'rgba(255,255,255,' + (a * 0.5).toFixed(3) + ')';
      ctx.fillText(f.text, 0, 0);
      ctx.restore();
    }
    ctx.restore();
  }

  function drawFx(now) {
    var L = fx;
    if (!L.ctx || L.w <= 0 || L.h <= 0) return;
    var ctx = L.ctx, w = L.w, h = L.h;
    ctx.setTransform(L.dpr, 0, 0, L.dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    ctx.shadowBlur = 0;
    ctx.shadowColor = 'rgba(0,0,0,0)';
    setDash(ctx, []);
    ctx.lineDashOffset = 0;

    if (state.conveyor) drawConveyor(ctx);
    if (state.portal) drawPortal(ctx);
    if (carries.length) {
      for (var i = 0; i < carries.length; i++) {
        ctx.save();
        drawCarry(ctx, carries[i], now);
        ctx.restore();
      }
    }
    drawParticles(ctx);
    drawConfetti(ctx);
    drawTexts(ctx);
  }

  // ---------- 震屏 ----------
  function endShake() {
    if (state.shakeTimer) { clearTimeout(state.shakeTimer); state.shakeTimer = 0; }
    if (state.shake && state.shake.el && state.shake.el.style) {
      try { state.shake.el.style.transform = ''; } catch (e) { /* ignore */ }
    }
    state.shake = null;
  }

  function updateShake(now) {
    var s = state.shake;
    if (!s) return;
    if (now >= s.until || !s.el || !s.el.style) { endShake(); return; }
    var k = clamp01((s.until - now) / Math.max(1, s.until - s.start));
    var amp = s.strength * (0.35 + 0.65 * k);
    var dx = (Math.random() * 2 - 1) * amp;
    var dy = (Math.random() * 2 - 1) * amp;
    try {
      s.el.style.transform = 'translate3d(' + dx.toFixed(2) + 'px,' + dy.toFixed(2) + 'px,0)';
    } catch (e) { /* ignore */ }
  }

  function shake(strength, ms) {
    if (state.quality === 'reduced') return;
    if (!doc || typeof doc.getElementById !== 'function') return;
    var el = null;
    try { el = doc.getElementById('app'); } catch (e) { el = null; }
    if (!el || !el.style) return;
    var st = clampNum(num(strength, 8), 0, 48);
    var dur = clampNum(num(ms, 320), 30, 4000);
    if (st <= 0) return;
    var now = nowMs();
    if (state.shake) {
      var prevRem = state.shake.strength * Math.max(0, (state.shake.until - now) / Math.max(1, state.shake.until - state.shake.start));
      if (prevRem > st) st = prevRem;
    }
    state.shake = { el: el, strength: st, start: now, until: now + dur };
    if (state.shakeTimer) clearTimeout(state.shakeTimer);
    state.shakeTimer = setTimeout(endShake, dur + 24);
  }

  // ---------- 主循环 ----------
  var rafId = null;
  var running = false;
  var lastTime = 0;

  function startLoop() {
    if (!raf || running) return;
    if (!(bg.ctx || fx.ctx)) return;
    if (doc && doc.hidden) return;
    running = true;
    lastTime = 0;
    try { rafId = raf(frame); } catch (e) { running = false; rafId = null; }
  }

  function stopLoop() {
    if (rafId != null && caf) {
      try { caf(rafId); } catch (e) { /* ignore */ }
    }
    rafId = null;
    running = false;
    lastTime = 0;
  }

  function frame(ts) {
    rafId = null;
    if (!running) return;
    if (doc && doc.hidden) { running = false; lastTime = 0; return; }
    if (typeof ts !== 'number' || !isFinite(ts)) ts = nowMs();
    var raw = lastTime > 0 ? (ts - lastTime) / 1000 : (1 / 60);
    if (!(raw > 0) || !isFinite(raw)) raw = 1 / 60;
    if (raw > 0.25) raw = 0.25;
    lastTime = ts;
    var inst = 1 / raw;
    state.fps = state.fps ? state.fps + (inst - state.fps) * 0.08 : inst;
    tick(raw > 0.05 ? 0.05 : raw);
    if (running && rafId == null) {
      try { rafId = raf(frame); } catch (e) { running = false; rafId = null; }
    }
  }

  function tick(dt) {
    var now = nowMs();
    var tgt = moodTarget;
    var k = 1 - Math.exp(-dt * 2.4);
    cur.a[0] += (tgt.a[0] - cur.a[0]) * k;
    cur.a[1] += (tgt.a[1] - cur.a[1]) * k;
    cur.a[2] += (tgt.a[2] - cur.a[2]) * k;
    cur.b[0] += (tgt.b[0] - cur.b[0]) * k;
    cur.b[1] += (tgt.b[1] - cur.b[1]) * k;
    cur.b[2] += (tgt.b[2] - cur.b[2]) * k;
    cur.speed += (tgt.speed - cur.speed) * k;
    cur.line += (tgt.line - cur.line) * k;

    state.time += dt;
    var qspeed = state.quality === 'reduced' ? 0.55 : 1;
    state.bgScroll += dt * 0.17 * cur.speed * qspeed;
    state.px += (state.tx - state.px) * Math.min(1, dt * 5);
    state.py += (state.ty - state.py) * Math.min(1, dt * 5);

    var dprNow = getDpr();
    if (dprNow !== lastDpr) {
      lastDpr = dprNow;
      resizeLayer(bg);
      resizeLayer(fx);
    }

    updateShake(now);
    updateParticles(dt);
    updateConfetti(dt);
    updateTexts(dt);
    updateCarries(now);
    updateConveyor(dt);
    updatePortal(dt);

    drawBg();
    drawFx(now);
  }

  // ---------- 事件 ----------
  function onResize() {
    lastDpr = getDpr();
    resizeLayer(bg);
    resizeLayer(fx);
  }
  function onMouseMove(e) {
    var w = viewW(), h = viewH();
    if (w <= 0 || h <= 0 || !e) return;
    var nx = (num(e.clientX, w * 0.5) / w) * 2 - 1;
    var ny = (num(e.clientY, h * 0.5) / h) * 2 - 1;
    state.tx = clampNum(nx, -1, 1);
    state.ty = clampNum(ny, -1, 1);
  }
  function onMouseLeave() {
    state.tx = 0;
    state.ty = 0;
  }
  function onVisibility() {
    if (!doc) return;
    if (doc.hidden) {
      stopLoop();
    } else if (inited) {
      startLoop();
    }
  }

  if (win && typeof win.addEventListener === 'function') {
    try {
      win.addEventListener('resize', onResize, { passive: true });
      win.addEventListener('mousemove', onMouseMove, { passive: true });
      if (doc && typeof doc.addEventListener === 'function') {
        doc.addEventListener('visibilitychange', onVisibility);
      }
      if (typeof win.document !== 'undefined' && win.document && typeof win.document.addEventListener === 'function') {
        win.document.addEventListener('mouseleave', onMouseLeave);
      }
    } catch (e) { /* ignore */ }
  } else if (!win && doc && typeof doc.addEventListener === 'function') {
    try { doc.addEventListener('visibilitychange', onVisibility); } catch (e2) { /* ignore */ }
  }

  // ---------- 公共 API ----------
  function init(bgCanvas, fxCanvas) {
    bg = makeLayer(bgCanvas);
    fx = makeLayer(fxCanvas);
    lastDpr = getDpr();
    resizeLayer(bg);
    resizeLayer(fx);
    syncDust();
    if (bg.ctx || fx.ctx) {
      inited = true;
      startLoop();
    }
  }

  function setQuality(q) {
    state.quality = (q === 'reduced') ? 'reduced' : 'full';
    var cp = caps();
    if (particles.length > cp.part) particles.length = cp.part;
    if (confettiList.length > cp.conf) confettiList.length = cp.conf;
    syncDust();
    if (state.quality === 'reduced') endShake();
  }

  function setMood(mood) {
    if (typeof mood === 'string' && PALETTE[mood]) {
      state.mood = mood;
      moodTarget = PALETTE[mood];
    }
  }

  // 粒子爆发：opts {color, count, power, spread(弧度或 'all'), life}
  // power 为速度系数（实际初速 ≈ 105 * power px/s）；数字 spread 表示以“向上”为轴的扇形张角（弧度）。
  function burst(x, y, opts) {
    if (!fx.ctx) return;
    opts = opts || {};
    var cp = caps();
    var room = Math.min(MAX_PARTICLES - (dust.length + particles.length + confettiList.length), cp.part - particles.length);
    if (room <= 0) return;
    var n = Math.round(num(opts.count, 26));
    if (state.quality === 'reduced') n = Math.ceil(n / 2);
    n = Math.max(0, Math.min(n, room));
    if (n <= 0) return;

    var col = parseColor(opts.color) || [Math.round(cur.a[0]), Math.round(cur.a[1]), Math.round(cur.a[2])];
    var power = clampNum(num(opts.power, 4), 0.2, 14);
    var speed = 105 * power;
    var life = clampNum(num(opts.life, 0.75), 0.08, 4);
    var spread = opts.spread;
    var fan = (typeof spread === 'number' && isFinite(spread));
    var bx = num(x, 0), by = num(y, 0);

    for (var i = 0; i < n; i++) {
      var ang = fan ? (-Math.PI / 2 + (Math.random() - 0.5) * spread) : Math.random() * Math.PI * 2;
      var sp = speed * (0.22 + Math.random() * 0.95);
      var lf = life * (0.65 + Math.random() * 0.5);
      var wk = Math.random() * 0.4;
      particles.push({
        x: bx + (Math.random() - 0.5) * 4,
        y: by + (Math.random() - 0.5) * 4,
        vx: Math.cos(ang) * sp,
        vy: Math.sin(ang) * sp,
        life: lf, maxLife: lf,
        size: 1.3 + Math.random() * 2.2,
        r: Math.round(col[0] + (255 - col[0]) * wk),
        g: Math.round(col[1] + (255 - col[1]) * wk),
        b: Math.round(col[2] + (255 - col[2]) * wk),
        gravity: 420, drag: 1.7,
        core: Math.random() < 0.3
      });
    }
  }

  // 全屏庆祝彩带：opts {count, origin:{x,y}|null}
  function confetti(opts) {
    if (!fx.ctx) return;
    opts = opts || {};
    var cp = caps();
    var room = Math.min(MAX_PARTICLES - (dust.length + particles.length + confettiList.length), cp.conf - confettiList.length);
    if (room <= 0) return;
    var n = Math.round(num(opts.count, 120));
    if (state.quality === 'reduced') n = Math.ceil(n / 2);
    n = Math.max(0, Math.min(n, room));
    if (n <= 0) return;
    var origin = (opts.origin && typeof opts.origin.x === 'number' && typeof opts.origin.y === 'number') ? opts.origin : null;
    var W = fx.w || viewW() || 1200, H = fx.h || viewH() || 800;
    for (var i = 0; i < n; i++) {
      var col = CONFETTI_RGB[(Math.random() * CONFETTI_RGB.length) | 0];
      var x, y, vx, vy, lf, ribbon;
      if (origin) {
        x = origin.x + (Math.random() - 0.5) * 8;
        y = origin.y + (Math.random() - 0.5) * 8;
        var a = -Math.PI / 2 + (Math.random() - 0.5) * Math.PI * 1.45;
        var sp = 240 + Math.random() * 520;
        vx = Math.cos(a) * sp;
        vy = Math.sin(a) * sp;
        lf = 2.3 + Math.random() * 1.6;
      } else {
        x = Math.random() * W;
        y = -24 - Math.random() * H * 0.3;
        vx = (Math.random() - 0.5) * 140;
        vy = 60 + Math.random() * 220;
        lf = 2.9 + Math.random() * 1.7;
      }
      ribbon = Math.random() < 0.35;
      confettiList.push({
        x: x, y: y, vx: vx, vy: vy,
        w: ribbon ? 4 + Math.random() * 3 : 6 + Math.random() * 6,
        h: ribbon ? 14 + Math.random() * 10 : 8 + Math.random() * 8,
        rot: Math.random() * 6.2832,
        vr: (Math.random() - 0.5) * 11,
        phase: Math.random() * 6.2832,
        flip: 5 + Math.random() * 6,
        sway: 30 + Math.random() * 50,
        c: col, life: lf, maxLife: lf, origin: !!origin
      });
    }
  }

  // 卡通搬运：{from, to, label, color, delay, duration, onArrive} -> Promise（到达后 resolve(true)）
  function finishCarry(c) {
    if (c.done) return;
    c.done = true;
    if (c.timer) { clearTimeout(c.timer); c.timer = 0; }
    var idx = carries.indexOf(c);
    if (idx >= 0) carries.splice(idx, 1);
    if (fx.ctx && !(doc && doc.hidden)) {
      burst(c.to.x, c.to.y, { color: c.color, count: 18, power: 3.2, life: 0.65 });
    }
    try {
      if (typeof c.onArrive === 'function') c.onArrive();
    } catch (e) { /* ignore */ }
    if (typeof c.resolve === 'function') c.resolve(true);
  }

  function carry(opts) {
    opts = opts || {};
    var fallbackX = viewW() * 0.5 || 0;
    var fallbackY = viewH() * 0.5 || 0;
    var from = {
      x: num(opts.from && opts.from.x, fallbackX),
      y: num(opts.from && opts.from.y, fallbackY)
    };
    var to = {
      x: num(opts.to && opts.to.x, fallbackX),
      y: num(opts.to && opts.to.y, fallbackY)
    };
    var delay = Math.max(0, num(opts.delay, 0));
    var duration = Math.max(60, num(opts.duration, 700));
    var rgb = parseColor(opts.color) || [Math.round(cur.a[0]), Math.round(cur.a[1]), Math.round(cur.a[2])];
    var css = cssRgb(rgb);
    var label = String(opts.label == null ? '' : opts.label);
    if (label.length > 10) label = label.slice(0, 10);

    var dx = to.x - from.x, dy = to.y - from.y;
    var dist = Math.sqrt(dx * dx + dy * dy);
    var arch = clampNum(dist * 0.32, 70, 240);
    var ctrl = { x: (from.x + to.x) * 0.5, y: Math.min(from.y, to.y) - arch };

    var c = {
      from: from, to: to, ctrl: ctrl,
      delay: delay, duration: duration, start: nowMs(),
      color: css, rgb: rgb, label: label,
      onArrive: (typeof opts.onArrive === 'function') ? opts.onArrive : null,
      done: false, timer: 0, seed: Math.random() * 6.2832,
      boxW: measureCrate(label, 56, 116), boxH: 32,
      resolve: null
    };

    var promise = new Promise(function (resolve) { c.resolve = resolve; });
    // 计时器兜底：即使页面隐藏、rAF 暂停也能按时到达并 resolve
    c.timer = setTimeout(function () { finishCarry(c); }, delay + duration);
    if (fx.ctx) carries.push(c);
    return promise;
  }

  function conveyorStart(opts) {
    if (!fx.ctx) return;
    opts = opts || {};
    var labels = [];
    if (opts.labels && typeof opts.labels.length === 'number') {
      for (var i = 0; i < opts.labels.length; i++) labels.push(String(opts.labels[i]));
    }
    if (!labels.length) labels.push('file');
    var w = Math.max(120, num(opts.w, 360));
    var h = Math.max(30, num(opts.h, 56));
    var trip = clampNum(w / 170, 0.85, 2.6);
    state.conveyor = {
      x: num(opts.x, 0), y: num(opts.y, 0), w: w, h: h,
      labels: labels, color: (typeof opts.color === 'string' && opts.color) ? opts.color : null,
      phase: 0, rot: 0, flash: 0, alpha: 1, running: true, age: 0,
      boxes: [], spawnT: 0.08, li: 0,
      trip: trip, every: Math.max(0.42, trip / 2.15), geo: null
    };
  }

  function conveyorStop() {
    if (state.conveyor) state.conveyor.running = false;
  }

  function portalShow(x, y, r) {
    var px = num(x, viewW() * 0.5 || 0);
    var py = num(y, viewH() * 0.5 || 0);
    var pr = Math.max(8, num(r, 44));
    if (state.portal) {
      state.portal.x = px;
      state.portal.y = py;
      state.portal.r = pr;
      state.portal.visible = true;
    } else {
      state.portal = { x: px, y: py, r: pr, rot: 0, pulse: 0, alpha: 0.01, visible: true };
    }
  }
  function portalPulse() {
    if (state.portal) state.portal.pulse = 1;
  }
  function portalHide() {
    if (state.portal) state.portal.visible = false;
  }

  function floatText(x, y, text, opts) {
    if (!fx.ctx) return;
    opts = opts || {};
    var col = parseColor(opts.color) || [Math.round(cur.a[0]), Math.round(cur.a[1]), Math.round(cur.a[2])];
    var life = clampNum(num(opts.life, 1.1), 0.15, 5);
    texts.push({
      x: num(x, 0), y: num(y, 0),
      text: String(text == null ? '' : text),
      rgb: col, css: cssRgb(col),
      size: clampNum(num(opts.size, 16), 8, 64),
      life: life, maxLife: life
    });
    if (texts.length > 40) texts.splice(0, texts.length - 40);
  }

  // 清除所有瞬时对象（粒子 / 货箱 / 飘字 / 彩带）；不影响背景、传送门与传送带
  function clear() {
    particles.length = 0;
    confettiList.length = 0;
    texts.length = 0;
    for (var i = 0; i < carries.length; i++) {
      var c = carries[i];
      if (c.timer) { clearTimeout(c.timer); c.timer = 0; }
      c.done = true;
      if (typeof c.resolve === 'function') c.resolve(false);
    }
    carries.length = 0;
  }

  syncDust();

  var NS = root.NS = root.NS || {};
  NS.fx = {
    init: init,
    setQuality: setQuality,
    setMood: setMood,
    burst: burst,
    confetti: confetti,
    shake: shake,
    carry: carry,
    conveyor: { start: conveyorStart, stop: conveyorStop },
    portal: { show: portalShow, pulse: portalPulse, hide: portalHide },
    floatText: floatText,
    clear: clear,
    get stats() {
      var boxes = state.conveyor ? state.conveyor.boxes.length : 0;
      return {
        particles: particles.length + dust.length + confettiList.length,
        objects: carries.length + texts.length + boxes,
        fps: Math.round(state.fps * 10) / 10,
        quality: state.quality,
        mood: state.mood
      };
    }
  };
})();
