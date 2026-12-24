/*
 * NeonSVN — audio.js
 * 霓虹电玩风格音频引擎：纯 Web Audio API 合成（无音频文件、无依赖、无网络）。
 * 经典浏览器脚本（非 ES module），挂载到 window.NS.audio。
 * 任何环境下加载都不抛异常；未解锁时所有方法均为安全 no-op。
 */
(function () {
  'use strict';

  var root = null;
  try {
    if (typeof window !== 'undefined' && window) root = window;
    else if (typeof globalThis !== 'undefined' && globalThis) root = globalThis;
  } catch (e0) { root = null; }
  if (!root) return;

  try {
    var NS = root.NS = root.NS || {};
    NS.audio = (function () {
      'use strict';

      /* ================================================================== *
       * 常量与配置
       * ================================================================== */
      var MUSIC_BPM = 120;                     // 116–124 BPM
      var STEPS_PER_BAR = 16;
      var BARS = 4;
      var TOTAL_STEPS = STEPS_PER_BAR * BARS;  // 64 步 = 4 小节 = 8 秒
      var STEP_DUR = 60 / MUSIC_BPM / 4;       // 16 分音符 0.125s
      var LOOKAHEAD_MS = 25;                   // 调度轮询 25ms
      var SCHEDULE_AHEAD = 0.1;                // 提前 100ms 排程
      var FADE_TIME = 0.4;                     // 音乐淡入淡出 0.4s

      // 4 小节循环：Am – F – C – G（A 小调）
      var PROG = [
        { pad: [57, 60, 64, 69], bass: 45, arp: [69, 72, 76, 81] }, // Am
        { pad: [53, 57, 60, 65], bass: 41, arp: [65, 69, 72, 77] }, // F
        { pad: [52, 55, 60, 64], bass: 48, arp: [64, 67, 72, 76] }, // C
        { pad: [55, 59, 62, 67], bass: 43, arp: [67, 71, 74, 79] }  // G
      ];
      // 完整 16 分琶音的音序轮廓（索引 0..3 → chord.arp）
      var ARP_PATTERN = [0, 2, 1, 3, 2, 1, 2, 3, 0, 2, 1, 3, 2, 3, 1, 2];

      // 每个 intensity（0..3）下各分层支路的目标增益
      var LAYER_NAMES = ['pad', 'arp', 'hat', 'openHat', 'kick', 'bass', 'snare', 'riser'];
      var LAYER_GAINS = {
        pad:     [1.00, 0.95, 0.85, 0.78],
        arp:     [0.55, 0.45, 0.90, 1.00],
        hat:     [0.30, 0.42, 0.70, 0.62],
        openHat: [0.00, 0.00, 0.00, 0.65],
        kick:    [0.00, 1.00, 1.00, 1.00],
        bass:    [0.00, 0.85, 0.95, 1.00],
        snare:   [0.00, 0.00, 0.90, 1.00],
        riser:   [0.00, 0.00, 0.00, 1.00]
      };
      // pad/arp 共用的低通滤波截止频率（intensity 0..3，越大越亮）
      var LAYER_CUTOFF = [700, 1100, 2400, 5600];

      /* ================================================================== *
       * 状态
       * ================================================================== */
      var settings = { musicOn: true, musicVolume: 0.5, sfxVolume: 0.7 };
      var intensityTarget = 0;
      var sfxPlayed = 0;

      var ctx = null;
      var graphReady = false;
      var limiter = null;
      var sfxBus = null;
      var musicVol = null;
      var musicFade = null;
      var toneFilter = null;
      var layers = {};
      var noiseBuffer = null;

      var timerId = null;
      var stepIndex = 0;
      var nextStepTime = 0;
      var needResetPhase = true;
      var manualSuspended = false;
      var musicFadeTarget = 0;

      var doc = null;
      try {
        doc = (root && root.document) ? root.document : (typeof document !== 'undefined' ? document : null);
      } catch (e) { doc = null; }

      /* ================================================================== *
       * 小工具
       * ================================================================== */
      function clamp01(x) {
        x = Number(x);
        if (!isFinite(x)) return 0;
        return x < 0 ? 0 : (x > 1 ? 1 : x);
      }

      function normVol(v) {
        if (v === null || typeof v === 'undefined' || v === '') return null;
        var n = Number(v);
        if (!isFinite(n)) return null;
        return n < 0 ? 0 : (n > 1 ? 1 : n);
      }

      function mtof(m) {
        return 440 * Math.pow(2, (m - 69) / 12);
      }

      function getAudioCtor() {
        try {
          if (root && typeof root.AudioContext === 'function') return root.AudioContext;
          if (root && typeof root.webkitAudioContext === 'function') return root.webkitAudioContext;
        } catch (e) {}
        return null;
      }

      function isHidden() {
        try {
          return !!(doc && doc.hidden);
        } catch (e) { return false; }
      }

      function disconnectAll(nodes) {
        if (!nodes) return;
        for (var i = 0; i < nodes.length; i++) {
          try {
            if (nodes[i] && typeof nodes[i].disconnect === 'function') nodes[i].disconnect();
          } catch (e) {}
        }
      }

      // 让最后一个发声节点结束时断开整组节点，避免长时间运行节点泄漏
      function attachCleanup(endNode, nodes) {
        try {
          endNode.onended = function () { disconnectAll(nodes); };
        } catch (e) {}
      }

      function smooth(param, target, now, dur) {
        try {
          param.cancelScheduledValues(now);
          param.setValueAtTime(param.value, now);
          param.linearRampToValueAtTime(target, now + Math.max(0.005, dur));
        } catch (e) {
          try { param.value = target; } catch (e2) {}
        }
      }

      /* ================================================================== *
       * 音频图：各分层支路 → 音乐总线(淡入淡出) → 音乐音量 → 限幅 → 输出
       *         音效 → 音效音量 → 限幅 → 输出
       * ================================================================== */
      function buildGraph() {
        noiseBuffer = ctx.createBuffer(1, Math.floor(ctx.sampleRate * 2), ctx.sampleRate);
        var data = noiseBuffer.getChannelData(0);
        for (var i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;

        limiter = ctx.createDynamicsCompressor();
        limiter.threshold.value = -6;
        limiter.knee.value = 8;
        limiter.ratio.value = 12;
        limiter.attack.value = 0.003;
        limiter.release.value = 0.18;
        limiter.connect(ctx.destination);

        sfxBus = ctx.createGain();
        sfxBus.gain.value = clamp01(settings.sfxVolume);
        sfxBus.connect(limiter);

        musicVol = ctx.createGain();
        musicVol.gain.value = clamp01(settings.musicVolume);
        musicVol.connect(limiter);

        musicFade = ctx.createGain();
        musicFade.gain.value = 0;
        musicFade.connect(musicVol);

        toneFilter = ctx.createBiquadFilter();
        toneFilter.type = 'lowpass';
        toneFilter.Q.value = 0.8;
        toneFilter.frequency.value = LAYER_CUTOFF[intensityTarget];
        toneFilter.connect(musicFade);

        layers = {};
        for (var k = 0; k < LAYER_NAMES.length; k++) {
          var nm = LAYER_NAMES[k];
          var g = ctx.createGain();
          g.gain.value = LAYER_GAINS[nm][intensityTarget];
          if (nm === 'pad' || nm === 'arp') g.connect(toneFilter);
          else g.connect(musicFade);
          layers[nm] = g;
        }
        graphReady = true;
      }

      function applyIntensity(instant) {
        if (!ctx || !graphReady) return;
        var now = ctx.currentTime;
        var dur = instant ? 0.015 : 0.28;
        for (var i = 0; i < LAYER_NAMES.length; i++) {
          var nm = LAYER_NAMES[i];
          smooth(layers[nm].gain, LAYER_GAINS[nm][intensityTarget], now, dur);
        }
        smooth(toneFilter.frequency, LAYER_CUTOFF[intensityTarget], now, instant ? 0.015 : 0.32);
      }

      /* ================================================================== *
       * 调度器（lookahead：setInterval + ctx.currentTime）
       * ================================================================== */
      function canSchedule() {
        return !!(ctx && graphReady && ctx.state === 'running' && settings.musicOn &&
          !manualSuspended && !isHidden());
      }

      function stopScheduler() {
        if (timerId !== null) {
          try { clearInterval(timerId); } catch (e) {}
          timerId = null;
        }
      }

      function startSequence() {
        if (timerId !== null || !canSchedule()) return;
        var now = ctx.currentTime;
        if (needResetPhase) {
          stepIndex = 0;
          needResetPhase = false;
          nextStepTime = now + 0.06;
        } else if (nextStepTime < now + 0.02) {
          // 恢复时保持 stepIndex（循环相位），只重新对齐时钟
          nextStepTime = now + 0.06;
        }
        timerId = setInterval(schedulerTick, LOOKAHEAD_MS);
        schedulerTick();
      }

      function startSequenceIfNeeded() {
        if (canSchedule()) startSequence();
      }

      function schedulerTick() {
        try {
          if (!canSchedule()) return;
          var now = ctx.currentTime;
          if (nextStepTime < now - 0.02) nextStepTime = now + 0.06;
          var horizon = now + SCHEDULE_AHEAD;
          var guard = 0;
          while (nextStepTime < horizon && guard < 8) {
            scheduleStep(stepIndex, nextStepTime);
            stepIndex = (stepIndex + 1) % TOTAL_STEPS;
            nextStepTime += STEP_DUR;
            guard++;
          }
        } catch (e) {
          // 单步异常不应中断定时器
        }
      }

      function scheduleStep(step, time) {
        var bar = Math.floor(step / STEPS_PER_BAR);
        var s = step % STEPS_PER_BAR;
        var chord = PROG[bar];
        var I = intensityTarget;

        // ---- pad：每小节起始铺一层和弦 ----
        if (s === 0) schedulePad(chord.pad, time, STEPS_PER_BAR * STEP_DUR);

        // ---- 琶音：0/1 稀疏；2/3 完整 16 分 ----
        if (I >= 2) {
          var idx = ARP_PATTERN[s];
          var vel = (s % 4 === 0) ? 0.65 : ((s % 4 === 2) ? 0.52 : 0.4);
          scheduleArp(chord.arp[idx], time, vel, 0.17);
        } else if (s === 0 || s === 6 || s === 8 || s === 14) {
          var sidx = (s === 0) ? 0 : ((s === 6) ? 2 : ((s === 8) ? 1 : 3));
          scheduleArp(chord.arp[sidx], time, 0.55, 0.3);
        }

        // ---- hat ----
        if (s % 4 === 2) {
          if (I >= 3) scheduleHat(time, 0.9, true);        // 开镲（layer gain 仅在 3 打开）
          else if (I >= 2) scheduleHat(time, 0.85, false);
          else scheduleHat(time, 0.6, false);              // 很轻的 offbeat 闭镲
        } else if (I >= 2) {
          var hvel = (s % 4 === 0) ? 0.45 : ((s === 7 || s === 15) ? 0.3 : 0.24);
          scheduleHat(time, hvel, false);
        }

        // ---- kick + bass（intensity ≥ 1）----
        if (I >= 1) {
          if (s % 4 === 0) scheduleKick(time, (s === 0 || s === 8) ? 1.0 : 0.9);
          if (s % 2 === 0) {
            var oct = (s === 6 || s === 14) ? 12 : 0;
            var bvel = (s === 0 || s === 8) ? 1.0 : ((s % 4 === 0) ? 0.86 : 0.72);
            scheduleBass(chord.bass + oct, time, bvel, 0.15);
          } else if (s === 7 || s === 15) {
            scheduleBass(chord.bass + 12, time, 0.5, 0.075);
          }
        }

        // ---- 军鼓/拍手（intensity ≥ 2）----
        if (I >= 2 && (s === 4 || s === 12)) scheduleSnare(time, 1.0);

        // ---- riser（intensity 3：从第 3 小节起 4 秒上行到循环末）----
        if (I >= 3 && bar === 2 && s === 0) scheduleRiser(time, STEP_DUR * 32);
      }

      /* ================================================================== *
       * 音乐声部合成
       * ================================================================== */
      function schedulePad(notes, t, dur) {
        for (var i = 0; i < notes.length; i++) {
          var f = mtof(notes[i]);
          var g = ctx.createGain();
          var peak = 0.05;
          g.gain.setValueAtTime(0.0001, t);
          g.gain.linearRampToValueAtTime(peak, t + 0.35);
          g.gain.setValueAtTime(peak, t + dur * 0.72);
          g.gain.linearRampToValueAtTime(0.0001, t + dur + 0.45);
          g.connect(layers.pad);

          var o1 = ctx.createOscillator();
          o1.type = 'sawtooth';
          o1.frequency.value = f;
          o1.detune.value = -8;
          var o2 = ctx.createOscillator();
          o2.type = 'sawtooth';
          o2.frequency.value = f;
          o2.detune.value = 8;
          o1.connect(g);
          o2.connect(g);

          var end = t + dur + 0.48;
          o1.start(t); o1.stop(end);
          o2.start(t); o2.stop(end);
          attachCleanup(o1, [o1, o2, g]);
        }
      }

      function scheduleArp(midi, t, vel, decay) {
        var osc = ctx.createOscillator();
        osc.type = 'square';
        osc.frequency.setValueAtTime(mtof(midi), t);
        var g = ctx.createGain();
        var peak = 0.17 * vel + 0.02;
        g.gain.setValueAtTime(0.0001, t);
        g.gain.linearRampToValueAtTime(peak, t + 0.006);
        g.gain.exponentialRampToValueAtTime(0.0001, t + decay);
        osc.connect(g);
        g.connect(layers.arp);
        osc.start(t);
        osc.stop(t + decay + 0.03);
        attachCleanup(osc, [osc, g]);
      }

      function scheduleHat(t, vel, open) {
        var src = ctx.createBufferSource();
        src.buffer = noiseBuffer;
        var hp = ctx.createBiquadFilter();
        hp.type = 'highpass';
        hp.frequency.value = open ? 6500 : 7500;
        var g = ctx.createGain();
        var decay = open ? 0.18 : 0.035;
        var peak = (open ? 0.2 : 0.15) * vel;
        g.gain.setValueAtTime(0.0001, t);
        g.gain.linearRampToValueAtTime(peak, t + 0.002);
        g.gain.exponentialRampToValueAtTime(0.0001, t + decay);
        src.connect(hp); hp.connect(g);
        g.connect(open ? layers.openHat : layers.hat);
        src.start(t, Math.random() * 0.5);
        src.stop(t + decay + 0.02);
        attachCleanup(src, [src, hp, g]);
      }

      function scheduleKick(t, vel) {
        var osc = ctx.createOscillator();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(165, t);
        osc.frequency.exponentialRampToValueAtTime(46, t + 0.11);
        var g = ctx.createGain();
        g.gain.setValueAtTime(0.0001, t);
        g.gain.linearRampToValueAtTime(0.82 * vel, t + 0.004);
        g.gain.exponentialRampToValueAtTime(0.0001, t + 0.26);
        osc.connect(g);
        g.connect(layers.kick);
        osc.start(t);
        osc.stop(t + 0.29);
        attachCleanup(osc, [osc, g]);
      }

      function scheduleBass(midi, t, vel, dur) {
        var f = mtof(midi);
        var osc = ctx.createOscillator();
        osc.type = 'sawtooth';
        osc.frequency.setValueAtTime(f, t);
        var osc2 = ctx.createOscillator();
        osc2.type = 'square';
        osc2.frequency.setValueAtTime(f, t);
        var lp = ctx.createBiquadFilter();
        lp.type = 'lowpass';
        lp.Q.value = 3.2;
        lp.frequency.setValueAtTime(880, t);
        lp.frequency.exponentialRampToValueAtTime(260, t + Math.min(dur, 0.16));
        var g = ctx.createGain();
        g.gain.setValueAtTime(0.0001, t);
        g.gain.linearRampToValueAtTime(0.27 * vel, t + 0.008);
        g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
        osc.connect(lp);
        osc2.connect(lp);
        lp.connect(g);
        g.connect(layers.bass);
        osc.start(t); osc.stop(t + dur + 0.02);
        osc2.start(t); osc2.stop(t + dur + 0.02);
        attachCleanup(osc, [osc, osc2, lp, g]);
      }

      function scheduleSnare(t, vel) {
        // 噪声主体
        var src = ctx.createBufferSource();
        src.buffer = noiseBuffer;
        var bp = ctx.createBiquadFilter();
        bp.type = 'bandpass';
        bp.frequency.value = 1700;
        bp.Q.value = 0.9;
        var g = ctx.createGain();
        g.gain.setValueAtTime(0.0001, t);
        g.gain.linearRampToValueAtTime(0.4 * vel, t + 0.003);
        g.gain.exponentialRampToValueAtTime(0.0001, t + 0.15);
        src.connect(bp); bp.connect(g);
        g.connect(layers.snare);
        src.start(t, Math.random() * 0.5);
        src.stop(t + 0.18);
        attachCleanup(src, [src, bp, g]);

        // 拍手三连爆发
        var cs = ctx.createBufferSource();
        cs.buffer = noiseBuffer;
        var cf = ctx.createBiquadFilter();
        cf.type = 'bandpass';
        cf.frequency.value = 1250;
        cf.Q.value = 1.2;
        var cg = ctx.createGain();
        cg.gain.setValueAtTime(0.0001, t);
        cg.gain.linearRampToValueAtTime(0.2 * vel, t + 0.003);
        cg.gain.exponentialRampToValueAtTime(0.02, t + 0.012);
        cg.gain.linearRampToValueAtTime(0.19 * vel, t + 0.016);
        cg.gain.exponentialRampToValueAtTime(0.02, t + 0.026);
        cg.gain.linearRampToValueAtTime(0.17 * vel, t + 0.03);
        cg.gain.exponentialRampToValueAtTime(0.0001, t + 0.17);
        cs.connect(cf); cf.connect(cg);
        cg.connect(layers.snare);
        cs.start(t, Math.random() * 0.5);
        cs.stop(t + 0.19);
        attachCleanup(cs, [cs, cf, cg]);

        // 鼓腔
        var osc = ctx.createOscillator();
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(210, t);
        osc.frequency.exponentialRampToValueAtTime(150, t + 0.07);
        var og = ctx.createGain();
        og.gain.setValueAtTime(0.0001, t);
        og.gain.linearRampToValueAtTime(0.22 * vel, t + 0.003);
        og.gain.exponentialRampToValueAtTime(0.0001, t + 0.09);
        osc.connect(og);
        og.connect(layers.snare);
        osc.start(t);
        osc.stop(t + 0.11);
        attachCleanup(osc, [osc, og]);
      }

      function scheduleRiser(t, dur) {
        // 上行滤波噪声
        var src = ctx.createBufferSource();
        src.buffer = noiseBuffer;
        src.loop = true;
        var bp = ctx.createBiquadFilter();
        bp.type = 'bandpass';
        bp.Q.value = 1.4;
        bp.frequency.setValueAtTime(320, t);
        bp.frequency.exponentialRampToValueAtTime(3800, t + dur);
        var g = ctx.createGain();
        g.gain.setValueAtTime(0.0001, t);
        g.gain.exponentialRampToValueAtTime(0.15, t + dur);
        g.gain.linearRampToValueAtTime(0.0001, t + dur + 0.04);
        src.connect(bp); bp.connect(g);
        g.connect(layers.riser);
        src.start(t, Math.random() * 0.5);
        src.stop(t + dur + 0.08);
        attachCleanup(src, [src, bp, g]);

        // 轻微上行正弦
        var osc = ctx.createOscillator();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(180, t);
        osc.frequency.exponentialRampToValueAtTime(720, t + dur);
        var og = ctx.createGain();
        og.gain.setValueAtTime(0.0001, t);
        og.gain.exponentialRampToValueAtTime(0.055, t + dur);
        og.gain.linearRampToValueAtTime(0.0001, t + dur + 0.04);
        osc.connect(og);
        og.connect(layers.riser);
        osc.start(t);
        osc.stop(t + dur + 0.08);
        attachCleanup(osc, [osc, og]);
      }

      /* ================================================================== *
       * 音乐控制
       * ================================================================== */
      function fadeMusic(target, dur) {
        if (!ctx || !musicFade) return;
        smooth(musicFade.gain, target, ctx.currentTime, dur);
      }

      function setMusic(on) {
        try {
          var want = !!on;
          settings.musicOn = want;
          if (!ctx || !graphReady) return;
          if (want) {
            musicFadeTarget = 1;
            fadeMusic(1, FADE_TIME);
            startSequenceIfNeeded();
          } else {
            musicFadeTarget = 0;
            fadeMusic(0, FADE_TIME);
            needResetPhase = true;
            stopScheduler();
          }
        } catch (e) {}
      }

      function onVisibility() {
        try {
          if (isHidden()) {
            stopScheduler();
            if (ctx && graphReady && musicFade && settings.musicOn && ctx.state === 'running' && !manualSuspended) {
              fadeMusic(0, 0.15);
            }
          } else {
            if (ctx && graphReady && musicFade && settings.musicOn) fadeMusic(1, 0.25);
            startSequenceIfNeeded();
          }
        } catch (e) {}
      }

      function suspend() {
        try {
          manualSuspended = true;
          stopScheduler();
          if (ctx && ctx.state === 'running') {
            var p = ctx.suspend();
            if (p && typeof p.catch === 'function') p.catch(function () {});
          }
        } catch (e) {}
      }

      function resume() {
        try {
          manualSuspended = false;
          if (!ctx) return;
          if (graphReady && musicFade && settings.musicOn) fadeMusic(1, 0.25);
          if (ctx.state === 'suspended') {
            var p = ctx.resume();
            if (p && typeof p.then === 'function') p.then(function () { startSequenceIfNeeded(); }, function () {});
            else startSequenceIfNeeded();
          } else {
            startSequenceIfNeeded();
          }
        } catch (e) {}
      }

      /* ================================================================== *
       * 音效合成工具
       * ================================================================== */
      // 振荡器短音：osc → [lowpass] → gain 包络 → dest
      function oscHit(dest, type, f0, f1, glide, t, dur, peak, attack, lp) {
        var osc = ctx.createOscillator();
        osc.type = type;
        osc.frequency.setValueAtTime(Math.max(1, f0), t);
        if (f1 && f1 !== f0) {
          osc.frequency.exponentialRampToValueAtTime(Math.max(1, f1), t + Math.max(0.005, glide || dur));
        }
        var g = ctx.createGain();
        var a = Math.max(0.001, Math.min(attack || 0.005, dur * 0.5));
        g.gain.setValueAtTime(0.0001, t);
        g.gain.linearRampToValueAtTime(Math.max(0.0005, peak), t + a);
        g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
        var nodes = [osc, g];
        if (lp) {
          var f = ctx.createBiquadFilter();
          f.type = 'lowpass';
          f.frequency.value = lp;
          f.Q.value = 0.7;
          osc.connect(f); f.connect(g);
          nodes.push(f);
        } else {
          osc.connect(g);
        }
        g.connect(dest);
        osc.start(t);
        osc.stop(t + dur + 0.03);
        attachCleanup(osc, nodes);
      }

      // 噪声短音：bufferSource → filter → gain 包络 → dest
      function noiseHit(dest, filterType, f0, f1, glide, q, t, dur, peak, attack) {
        var src = ctx.createBufferSource();
        src.buffer = noiseBuffer;
        var flt = ctx.createBiquadFilter();
        flt.type = filterType;
        flt.frequency.setValueAtTime(Math.max(10, f0), t);
        if (f1 && f1 !== f0) {
          flt.frequency.exponentialRampToValueAtTime(Math.max(10, f1), t + Math.max(0.005, glide || dur));
        }
        flt.Q.value = q || 0.8;
        var g = ctx.createGain();
        var a = Math.max(0.001, Math.min(attack || 0.004, dur * 0.5));
        g.gain.setValueAtTime(0.0001, t);
        g.gain.linearRampToValueAtTime(Math.max(0.0005, peak), t + a);
        g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
        src.connect(flt); flt.connect(g);
        g.connect(dest);
        src.start(t, Math.random() * 0.5);
        src.stop(t + dur + 0.02);
        attachCleanup(src, [src, flt, g]);
      }

      // 号角感主音：saw → lowpass → 包络，可选颤音
      function leadHit(t, dur, f, peak, vib) {
        var osc = ctx.createOscillator();
        osc.type = 'sawtooth';
        osc.frequency.setValueAtTime(f, t);
        var lp = ctx.createBiquadFilter();
        lp.type = 'lowpass';
        lp.Q.value = 0.8;
        lp.frequency.setValueAtTime(Math.min(6000, f * 4), t);
        lp.frequency.linearRampToValueAtTime(Math.min(5000, f * 3), t + dur);
        var g = ctx.createGain();
        var att = Math.min(0.02, dur * 0.25);
        g.gain.setValueAtTime(0.0001, t);
        g.gain.linearRampToValueAtTime(peak, t + att);
        g.gain.linearRampToValueAtTime(peak * 0.72, t + att + (dur - att) * 0.45);
        g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
        osc.connect(lp); lp.connect(g);
        g.connect(sfxBus);
        var nodes = [osc, lp, g];
        if (vib) {
          var lfo = ctx.createOscillator();
          lfo.type = 'sine';
          lfo.frequency.value = 6.2;
          var lg = ctx.createGain();
          lg.gain.setValueAtTime(0.0001, t);
          lg.gain.linearRampToValueAtTime(vib, t + 0.18);
          lfo.connect(lg);
          lg.connect(osc.detune);
          lfo.start(t);
          lfo.stop(t + dur + 0.06);
          nodes.push(lfo, lg);
        }
        osc.start(t);
        osc.stop(t + dur + 0.05);
        attachCleanup(osc, nodes);
      }

      /* ================================================================== *
       * 音效表（t: 起始时间, v: 音量系数, p: 音高倍率）
       * ================================================================== */
      var SFX = {
        tick: function (t, v, p) {
          oscHit(sfxBus, 'square', 2100 * p, 1500 * p, 0.012, t, 0.028, 0.1 * v, 0.001, 5200);
          noiseHit(sfxBus, 'highpass', 3000 * p, 0, 0, 0.7, t, 0.02, 0.06 * v, 0.001);
        },
        click: function (t, v, p) {
          oscHit(sfxBus, 'sine', 760 * p, 430 * p, 0.05, t, 0.09, 0.34 * v, 0.002);
          oscHit(sfxBus, 'square', 1500 * p, 900 * p, 0.015, t, 0.03, 0.08 * v, 0.001, 4000);
        },
        select: function (t, v, p) {
          oscHit(sfxBus, 'triangle', 880 * p, 880 * p, 0, t, 0.08, 0.24 * v, 0.004);
          oscHit(sfxBus, 'triangle', 1318.5 * p, 1318.5 * p, 0, t + 0.06, 0.14, 0.26 * v, 0.004);
          oscHit(sfxBus, 'sine', 2637 * p, 2637 * p, 0, t + 0.06, 0.1, 0.07 * v, 0.003);
        },
        tab: function (t, v, p) {
          oscHit(sfxBus, 'triangle', 520 * p, 780 * p, 0.08, t, 0.12, 0.22 * v, 0.004);
          noiseHit(sfxBus, 'bandpass', 900 * p, 2600 * p, 0.09, 1.0, t, 0.11, 0.1 * v, 0.005);
        },
        open: function (t, v, p) {
          oscHit(sfxBus, 'triangle', 420 * p, 900 * p, 0.16, t, 0.2, 0.24 * v, 0.008);
          oscHit(sfxBus, 'sine', 840 * p, 1800 * p, 0.16, t, 0.16, 0.09 * v, 0.01);
        },
        close: function (t, v, p) {
          oscHit(sfxBus, 'triangle', 820 * p, 320 * p, 0.16, t, 0.19, 0.24 * v, 0.005);
          oscHit(sfxBus, 'sine', 1640 * p, 640 * p, 0.14, t, 0.14, 0.07 * v, 0.005);
        },
        warp: function (t, v, p) {
          var dur = 0.7;
          // 穿梭噪声
          var src = ctx.createBufferSource();
          src.buffer = noiseBuffer;
          src.loop = true;
          var bp = ctx.createBiquadFilter();
          bp.type = 'bandpass';
          bp.Q.value = 1.6;
          bp.frequency.setValueAtTime(260 * p, t);
          bp.frequency.exponentialRampToValueAtTime(4200 * p, t + 0.42);
          bp.frequency.exponentialRampToValueAtTime(900 * p, t + dur);
          var ng = ctx.createGain();
          ng.gain.setValueAtTime(0.0001, t);
          ng.gain.linearRampToValueAtTime(0.2 * v, t + 0.14);
          ng.gain.linearRampToValueAtTime(0.16 * v, t + 0.45);
          ng.gain.exponentialRampToValueAtTime(0.0001, t + dur);
          src.connect(bp); bp.connect(ng);
          ng.connect(sfxBus);
          src.start(t, Math.random() * 0.5);
          src.stop(t + dur + 0.03);
          attachCleanup(src, [src, bp, ng]);

          // 上冲再回落的音高
          var osc = ctx.createOscillator();
          osc.type = 'sawtooth';
          osc.frequency.setValueAtTime(130 * p, t);
          osc.frequency.exponentialRampToValueAtTime(980 * p, t + 0.4);
          osc.frequency.exponentialRampToValueAtTime(420 * p, t + dur);
          var lp = ctx.createBiquadFilter();
          lp.type = 'lowpass';
          lp.Q.value = 2.5;
          lp.frequency.setValueAtTime(500 * p, t);
          lp.frequency.exponentialRampToValueAtTime(3600 * p, t + 0.4);
          lp.frequency.exponentialRampToValueAtTime(1100 * p, t + dur);
          var og = ctx.createGain();
          og.gain.setValueAtTime(0.0001, t);
          og.gain.linearRampToValueAtTime(0.15 * v, t + 0.1);
          og.gain.linearRampToValueAtTime(0.12 * v, t + 0.45);
          og.gain.exponentialRampToValueAtTime(0.0001, t + dur);
          osc.connect(lp); lp.connect(og);
          og.connect(sfxBus);
          osc.start(t);
          osc.stop(t + dur + 0.03);
          attachCleanup(osc, [osc, lp, og]);

          // 穿梭中的高处闪音
          oscHit(sfxBus, 'triangle', 1760 * p, 2640 * p, 0.2, t + 0.3, 0.25, 0.08 * v, 0.01);
        },
        crate: function (t, v, p) {
          noiseHit(sfxBus, 'bandpass', 260 * p, 1250 * p, 0.22, 1.1, t, 0.3, 0.24 * v, 0.025);
          oscHit(sfxBus, 'sine', 130 * p, 310 * p, 0.2, t, 0.24, 0.2 * v, 0.02);
          oscHit(sfxBus, 'triangle', 260 * p, 620 * p, 0.2, t, 0.18, 0.07 * v, 0.02);
        },
        arrive: function (t, v, p) {
          oscHit(sfxBus, 'triangle', 1568 * p, 1568 * p, 0, t, 0.14, 0.26 * v, 0.003, 6000);
          oscHit(sfxBus, 'sine', 3136 * p, 3136 * p, 0, t, 0.1, 0.07 * v, 0.002);
          oscHit(sfxBus, 'triangle', 2093 * p, 2093 * p, 0, t + 0.075, 0.22, 0.24 * v, 0.004, 6500);
          oscHit(sfxBus, 'sine', 4186 * p, 4186 * p, 0, t + 0.075, 0.14, 0.05 * v, 0.003);
        },
        coin: function (t, v, p) {
          oscHit(sfxBus, 'square', 987.77 * p, 987.77 * p, 0, t, 0.075, 0.18 * v, 0.002, 6000);
          oscHit(sfxBus, 'square', 1318.5 * p, 1318.5 * p, 0, t + 0.07, 0.28, 0.2 * v, 0.002, 6000);
          oscHit(sfxBus, 'sine', 2637 * p, 2637 * p, 0, t + 0.07, 0.2, 0.06 * v, 0.003);
        },
        commit: function (t, v, p) {
          var seq = [523.25, 659.25, 783.99, 1046.5, 1318.5];
          var at = [0, 0.1, 0.2, 0.32, 0.46];
          for (var i = 0; i < seq.length; i++) {
            var last = i === seq.length - 1;
            var d = last ? 0.62 : 0.34;
            oscHit(sfxBus, 'triangle', seq[i] * p, seq[i] * p, 0, t + at[i], d, 0.24 * v, 0.006, 6000);
            oscHit(sfxBus, 'square', seq[i] * p, seq[i] * p, 0, t + at[i], d * 0.8, 0.055 * v, 0.006, 2800);
            if (last) oscHit(sfxBus, 'sine', seq[i] * 2 * p, seq[i] * 2 * p, 0, t + at[i], 0.5, 0.08 * v, 0.008);
          }
          noiseHit(sfxBus, 'highpass', 6500 * p, 0, 0, 0.7, t + 0.46, 0.34, 0.045 * v, 0.02);
        },
        levelup: function (t, v, p) {
          var seq = [392, 523.25, 659.25, 783.99];
          var at = [0, 0.14, 0.28, 0.44];
          var du = [0.14, 0.14, 0.16, 0.18];
          for (var i = 0; i < seq.length; i++) {
            leadHit(t + at[i], du[i], seq[i] * p, 0.2 * v, 0);
            oscHit(sfxBus, 'triangle', seq[i] * p, seq[i] * p, 0, t + at[i], du[i] + 0.08, 0.12 * v, 0.008);
          }
          // 长音 C6（带颤音）
          leadHit(t + 0.62, 1.16, 1046.5 * p, 0.22 * v, 18);
          oscHit(sfxBus, 'triangle', 1046.5 * p, 1046.5 * p, 0, t + 0.62, 1.15, 0.12 * v, 0.01);
          oscHit(sfxBus, 'sine', 2093 * p, 2093 * p, 0, t + 0.62, 0.9, 0.06 * v, 0.01);
          // 闪亮尾音
          oscHit(sfxBus, 'triangle', 1568 * p, 1568 * p, 0, t + 0.88, 0.35, 0.07 * v, 0.008);
          oscHit(sfxBus, 'triangle', 2093 * p, 2093 * p, 0, t + 1.02, 0.4, 0.07 * v, 0.008);
        },
        achievement: function (t, v, p) {
          var run = [523.25, 659.25, 783.99, 1046.5];
          for (var i = 0; i < run.length; i++) {
            oscHit(sfxBus, 'triangle', run[i] * p, run[i] * p, 0, t + i * 0.075, 0.24, 0.2 * v, 0.004, 6500);
            oscHit(sfxBus, 'sine', run[i] * 2 * p, run[i] * 2 * p, 0, t + i * 0.075, 0.16, 0.06 * v, 0.003);
          }
          oscHit(sfxBus, 'triangle', 1318.5 * p, 1318.5 * p, 0, t + 0.32, 0.6, 0.22 * v, 0.006, 6500);
          oscHit(sfxBus, 'sine', 2093 * p, 2093 * p, 0, t + 0.32, 0.62, 0.11 * v, 0.006);
          oscHit(sfxBus, 'sine', 1046.5 * p, 1046.5 * p, 0, t + 0.32, 0.55, 0.14 * v, 0.006);
          noiseHit(sfxBus, 'highpass', 7000 * p, 0, 0, 0.7, t + 0.3, 0.45, 0.045 * v, 0.03);
        },
        quest: function (t, v, p) {
          var seq = [523.25, 659.25, 783.99];
          var at = [0, 0.09, 0.19];
          for (var i = 0; i < seq.length; i++) {
            var d = (i === 2) ? 0.42 : 0.14;
            oscHit(sfxBus, 'triangle', seq[i] * p, seq[i] * p, 0, t + at[i], d, 0.22 * v, 0.005, 6000);
            oscHit(sfxBus, 'sine', seq[i] * 2 * p, seq[i] * 2 * p, 0, t + at[i], d * 0.7, 0.06 * v, 0.004);
          }
          noiseHit(sfxBus, 'highpass', 6500 * p, 0, 0, 0.7, t + 0.19, 0.25, 0.035 * v, 0.02);
        },
        update: function (t, v, p) {
          oscHit(sfxBus, 'sine', 659.25 * p, 659.25 * p, 0, t, 0.32, 0.26 * v, 0.005);
          oscHit(sfxBus, 'triangle', 1318.5 * p, 1318.5 * p, 0, t, 0.22, 0.08 * v, 0.004, 6000);
          oscHit(sfxBus, 'sine', 987.77 * p, 987.77 * p, 0, t + 0.13, 0.46, 0.26 * v, 0.005);
          oscHit(sfxBus, 'triangle', 1975.5 * p, 1975.5 * p, 0, t + 0.13, 0.34, 0.07 * v, 0.004, 7000);
        },
        error: function (t, v, p) {
          oscHit(sfxBus, 'square', 147 * p, 136 * p, 0.15, t, 0.16, 0.2 * v, 0.006, 620);
          oscHit(sfxBus, 'sawtooth', 73.5 * p, 68 * p, 0.15, t, 0.16, 0.16 * v, 0.006, 360);
          oscHit(sfxBus, 'square', 110 * p, 96 * p, 0.22, t + 0.17, 0.25, 0.2 * v, 0.006, 500);
          oscHit(sfxBus, 'sawtooth', 55 * p, 48 * p, 0.22, t + 0.17, 0.25, 0.16 * v, 0.006, 300);
        },
        toggle: function (t, v, p) {
          oscHit(sfxBus, 'triangle', 1040 * p, 720 * p, 0.02, t, 0.045, 0.2 * v, 0.002);
          oscHit(sfxBus, 'triangle', 720 * p, 1440 * p, 0.03, t + 0.04, 0.07, 0.2 * v, 0.002);
          oscHit(sfxBus, 'sine', 2880 * p, 2880 * p, 0, t + 0.04, 0.05, 0.05 * v, 0.002);
        }
      };

      /* ================================================================== *
       * 公共 API
       * ================================================================== */
      function init(opts) {
        try {
          if (!opts || typeof opts !== 'object') return;
          if (typeof opts.musicOn !== 'undefined') settings.musicOn = !!opts.musicOn;
          var mv = normVol(opts.musicVolume);
          if (mv !== null) settings.musicVolume = mv;
          var sv = normVol(opts.sfxVolume);
          if (sv !== null) settings.sfxVolume = sv;

          // 若已解锁则同步到当前音频图（未解锁时只记录，不创建 ctx、不发声）
          if (ctx && graphReady) {
            var now = ctx.currentTime;
            smooth(musicVol.gain, settings.musicVolume, now, 0.05);
            smooth(sfxBus.gain, settings.sfxVolume, now, 0.05);
            if (settings.musicOn && musicFadeTarget !== 1) setMusic(true);
            else if (!settings.musicOn && musicFadeTarget !== 0) setMusic(false);
          }
        } catch (e) {}
      }

      function unlock() {
        try {
          if (ctx) {
            if (ctx.state === 'suspended' && !manualSuspended) {
              var pr = ctx.resume();
              if (pr && typeof pr.then === 'function') {
                pr.then(function () { startSequenceIfNeeded(); }, function () {});
              } else {
                startSequenceIfNeeded();
              }
            } else {
              startSequenceIfNeeded();
            }
            return;
          }
          var Ctor = getAudioCtor();
          if (!Ctor) return;
          var c = new Ctor();
          ctx = c;
          graphReady = false;
          manualSuspended = false;
          needResetPhase = true;
          stepIndex = 0;
          nextStepTime = 0;
          musicFadeTarget = 0;
          buildGraph();
          applyIntensity(true);
          if (ctx.state === 'suspended') {
            var p = ctx.resume();
            if (p && typeof p.then === 'function') p.then(function () { startSequenceIfNeeded(); }, function () {});
          }
          if (settings.musicOn) {
            setMusic(true);
          } else {
            musicFadeTarget = 0;
            try { musicFade.gain.value = 0; } catch (e1) {}
          }
          startSequenceIfNeeded();
        } catch (e) {
          // 创建/初始化失败：回到安全 no-op 状态，下次 unlock 可重试
          if (!graphReady) {
            try {
              if (ctx && typeof ctx.close === 'function') {
                var cp = ctx.close();
                if (cp && typeof cp.catch === 'function') cp.catch(function () {});
              }
            } catch (e2) {}
            ctx = null;
            graphReady = false;
            stopScheduler();
          }
        }
      }

      function setMusicVolume(v) {
        try {
          var n = normVol(v);
          if (n === null) return;
          settings.musicVolume = n;
          if (ctx && graphReady && musicVol) smooth(musicVol.gain, n, ctx.currentTime, 0.06);
        } catch (e) {}
      }

      function setSfxVolume(v) {
        try {
          var n = normVol(v);
          if (n === null) return;
          settings.sfxVolume = n;
          if (ctx && graphReady && sfxBus) smooth(sfxBus.gain, n, ctx.currentTime, 0.06);
        } catch (e) {}
      }

      function setIntensity(level) {
        try {
          var raw = Number(level);
          if (!isFinite(raw)) return;
          var lv = Math.round(raw);
          if (lv < 0) lv = 0;
          if (lv > 3) lv = 3;
          if (lv === intensityTarget) return;
          intensityTarget = lv;
          if (ctx && graphReady) applyIntensity(false);
        } catch (e) {}
      }

      function sfx(name, opts) {
        try {
          if (typeof name !== 'string') return;
          if (!Object.prototype.hasOwnProperty.call(SFX, name)) return;
          var fn = SFX[name];
          if (typeof fn !== 'function') return;
          if (!ctx || !graphReady || ctx.state !== 'running') return;

          var vol = 1;
          var pitch = 1;
          if (opts && typeof opts === 'object') {
            var vv = normVol(opts.volume);
            if (vv !== null) vol = vv;
            var pp = Number(opts.pitch);
            if (isFinite(pp) && pp > 0) {
              pitch = pp < 0.5 ? 0.5 : (pp > 2 ? 2 : pp);
            }
          }
          var t = ctx.currentTime + 0.006;
          fn(t, vol, pitch);
          sfxPlayed++;
        } catch (e) {}
      }

      // 首次加载时监听页面可见性：隐藏停止调度，恢复继续（保持循环相位）
      try {
        if (doc && typeof doc.addEventListener === 'function') {
          doc.addEventListener('visibilitychange', onVisibility, false);
        }
      } catch (e) {}

      return {
        init: init,
        unlock: unlock,
        setMusic: setMusic,
        setMusicVolume: setMusicVolume,
        setSfxVolume: setSfxVolume,
        setIntensity: setIntensity,
        sfx: sfx,
        suspend: suspend,
        resume: resume,
        get state() {
          return {
            ready: !!(ctx && ctx.state === 'running'),
            musicOn: !!settings.musicOn,
            intensity: intensityTarget,
            bpm: MUSIC_BPM,
            sfxPlayed: sfxPlayed
          };
        }
      };
    })();
  } catch (eTop) {
    // 加载期任何异常都不得外泄
  }
})();
