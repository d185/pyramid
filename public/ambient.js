/* Музыка без файлов: звук считается прямо на устройстве.

   Главное правило. Звук в любую секунду зависит только от трёх вещей: какое
   звучание выбрано, какое у встречи зерно (seed) и какая это секунда. Ничего
   не копится и не помнится. Поэтому у всех в комнате звучит одно и то же, а тот,
   кто вошёл посреди медитации или вернулся после звонка, сразу попадает в то же
   место: его телефон просто считает звук с этой секунды.

   Никакого конца и никаких стыков: ноты назначаются по номеру, номера не
   кончаются, а выбор высоты идёт от перемешивания номера с зерном, поэтому
   узор не повторяется.

   Файл работает в трёх местах: в фоновом потоке страницы (ambient-worker.js),
   в проверках на Node и на пробной странице. */
(function (root) {
  'use strict';

  var TAU = Math.PI * 2;
  var BLOCK = 64;                 // раз в столько отсчётов обновляются громкости и фильтры
  var PREROLL = 10;               // секунд разгона: за это время наполняется отзвук

  /* ---------- перемешивание: из номеров получается «случайное» число 0…1 ---------- */
  function mix(a, b, c) {
    var h = Math.imul(a | 0, 0x9E3779B1) ^ Math.imul((b | 0) + 0x7F4A7C15, 0x85EBCA6B) ^ Math.imul((c | 0) + 0x165667B1, 0xC2B2AE35);
    h ^= h >>> 15; h = Math.imul(h, 0x2C1B3C6D); h ^= h >>> 12; h = Math.imul(h, 0x297A2D39); h ^= h >>> 15;
    return h >>> 0;
  }
  function rnd(a, b, c) { return mix(a, b, c) / 4294967296; }
  function midi(n) { return 440 * Math.pow(2, (n - 69) / 12); }
  function clamp(x, a, b) { return x < a ? a : x > b ? b : x; }
  function smooth(x) { x = clamp(x, 0, 1); return x * x * (3 - 2 * x); }
  /* медленная волна от 0 до 1; сдвиг берётся из зерна, чтобы у встреч было разное начало */
  function slow(t, period, seed, k) { return 0.5 + 0.5 * Math.sin(TAU * (t / period + rnd(seed, 901, k))); }

  /* плавный случайный рельеф от 0 до 1: точки через равные шаги, между ними гладко */
  function relief(x, seed, k) { var n = Math.floor(x), f = x - n, a = rnd(seed, k, n), b = rnd(seed, k, n + 1); return a + (b - a) * f * f * (3 - 2 * f); }

  /* ---------- формы волны: сумма нескольких обертонов ---------- */
  var SIZE = 2048;
  function table(amps) {
    var w = new Float32Array(SIZE + 1), p = 0, i, h;
    for (h = 0; h < amps.length; h++) for (i = 0; i <= SIZE; i++) w[i] += amps[h] * Math.sin(TAU * (h + 1) * i / SIZE);
    for (h = 0; h < amps.length; h++) p += amps[h] * amps[h];
    p = Math.sqrt(p);
    for (i = 0; i <= SIZE; i++) w[i] /= p;
    return w;
  }
  var SINE = table([1]);
  var DARK = table([1, 0.32, 0.12, 0.05, 0.02]);
  var WARM = table([1, 0.55, 0.36, 0.2, 0.13, 0.08, 0.05, 0.03]);

  /* ---------- набор голосов: каждый прибавляет себя к общим дорожкам ---------- */
  function Mix(sr, n) {
    this.sr = sr; this.n = n;
    this.l = new Float32Array(n); this.r = new Float32Array(n);      // прямой звук
    this.wl = new Float32Array(n); this.wr = new Float32Array(n);    // в отзвук
    this.ops = null;                                                 // список дел, если считаем по частям
  }

  /* Одна нота. env(сек от начала ноты) — громкость; она посчитана формулой,
     поэтому ноту можно начать считать с любой её середины. */
  function tone(m, t0, wave, wave2, freq, at, len, env, o) {
    if (at + len < t0 || at > t0 + m.n / m.sr) return;
    if (m.ops) { m.ops.push(function () { tone(m, t0, wave, wave2, freq, at, len, env, o); }); return; }
    var sr = m.sr, a = Math.max(0, Math.ceil((at - t0) * sr)), b = Math.min(m.n, Math.floor((at + len - t0) * sr));
    if (b <= a) return;
    var pan = o.pan || 0, gl = Math.cos((pan + 1) * Math.PI / 4) * o.gain, gr = Math.sin((pan + 1) * Math.PI / 4) * o.gain;
    var dry = o.dry === undefined ? 1 : o.dry, wet = o.wet === undefined ? 0.5 : o.wet;
    var bright = o.bright || null, vib = o.vib || 0, vr = o.vibRate || 0.13, ph0 = o.phase || 0, ch = o.chirp || 0;
    // фаза считается от начала ноты, включая набежавшую от дрожания высоты
    function phaseAt(x) { return freq * x + (ch ? freq * ch * x * x / 2 : 0) + (vib ? freq * vib / (TAU * vr) * (1 - Math.cos(TAU * vr * x)) : 0) + ph0; }
    var i = a, x = t0 + i / sr - at, e0 = env(x), b0 = bright ? bright(t0 + i / sr) : 0;
    var mask = SIZE - 1;
    while (i < b) {
      var end = Math.min(b, i + BLOCK - (i % BLOCK)), cnt = end - i;
      var x1 = t0 + end / sr - at, e1 = env(x1), b1 = bright ? bright(t0 + end / sr) : 0;
      var p = phaseAt(x); p = (p - Math.floor(p)) * SIZE;
      var inc = (phaseAt(x1) - phaseAt(x)) * SIZE / cnt;
      var de = (e1 - e0) / cnt, db = (b1 - b0) / cnt, e = e0, br = b0, q, f, v;
      if (e0 > 1e-6 || e1 > 1e-6) {
        if (wave2) for (; i < end; i++) {
          q = p | 0; f = p - q; q &= mask;
          v = wave[q] + (wave[q + 1] - wave[q]) * f;
          v += (wave2[q] + (wave2[q + 1] - wave2[q]) * f - v) * br;
          v *= e; p += inc; e += de; br += db;
          m.l[i] += v * gl * dry; m.r[i] += v * gr * dry; m.wl[i] += v * gl * wet; m.wr[i] += v * gr * wet;
        } else for (; i < end; i++) {
          q = p | 0; f = p - q; q &= mask;
          v = (wave[q] + (wave[q + 1] - wave[q]) * f) * e; p += inc; e += de;
          m.l[i] += v * gl * dry; m.r[i] += v * gr * dry; m.wl[i] += v * gl * wet; m.wr[i] += v * gr * wet;
        }
      }
      i = end; x = x1; e0 = e1; b0 = b1;
    }
  }

  /* мягкая нота: долго нарастает, долго тает */
  function swell(att, rel, len) {
    return function (x) {
      if (x <= 0 || x >= len) return 0;
      return smooth(x / att) * smooth((len - x) / rel);
    };
  }
  /* удар: быстро появился и тает сам, в самом конце сходит точно в ноль */
  function strike(att, decay, len) {
    return function (x) {
      if (x <= 0 || x >= len) return 0;
      return smooth(x / att) * Math.pow(10, -3 * x / decay) * smooth((len - x) / (len * 0.2));
    };
  }

  /* ---------- шум: у каждого отсчёта своё число, поэтому и он одинаков всегда ---------- */
  function Noise(sr, first, seed) { this.i = first; this.s = Math.imul(seed | 0, 0x9E3779B1) | 0; }
  Noise.prototype.next = function () {
    var h = (this.i++ | 0) ^ this.s;
    h = Math.imul(h ^ (h >>> 16), 0x45D9F3B); h = Math.imul(h ^ (h >>> 16), 0x45D9F3B); h ^= h >>> 16;
    return h / 2147483648;
  };
  /* полоса шума с плывущей частотой и громкостью */
  function band(m, t0, seed, f, gain, o) {
    if (m.ops) { m.ops.push(function () { band(m, t0, seed, f, gain, o); }); return; }
    var sr = m.sr, n = m.n, first = Math.round(t0 * sr), q = o.q || 0.7, wet = o.wet || 0, dry = o.dry === undefined ? 1 : o.dry;
    for (var ch = 0; ch < 2; ch++) {
      var ns = new Noise(sr, first, seed * 2 + ch), out = ch ? m.r : m.l, w = ch ? m.wr : m.wl;
      var lo = 0, bp = 0, i = 0, g0 = gain(t0, ch), c0 = coef(f(t0, ch));
      while (i < n) {
        var end = Math.min(n, i + BLOCK), t = t0 + end / sr, g1 = gain(t, ch), c1 = coef(f(t, ch));
        var dg = (g1 - g0) / (end - i), dc = (c1 - c0) / (end - i), g = g0, c = c0;
        for (; i < end; i++) {
          // фильтр состояния (Симпера): устойчив при любой частоте
          var x = ns.next(), k = 1 / q, a1 = 1 / (1 + c * (c + k)), v3 = x - lo, v1 = a1 * bp + c * a1 * v3, v2 = lo + c * v1;
          bp = 2 * v1 - bp; lo = 2 * v2 - lo;
          var v = (o.low ? v2 : v1 * k) * g; g += dg; c += dc;
          out[i] += v * dry; if (wet) w[i] += v * wet;
        }
        g0 = g1; c0 = c1;
      }
    }
    function coef(hz) { return Math.tan(Math.PI * Math.min(hz, sr * 0.45) / sr); }
  }

  /* ---------- отзвук большого каменного зала: восемь линий задержки ---------- */
  var LINES = [0.0437, 0.0521, 0.0613, 0.0709, 0.0797, 0.0883, 0.0971, 0.1093];
  var DIFF = [[0.0047, 0.0071, 0.0113, 0.0171], [0.0053, 0.0079, 0.0107, 0.0181]];
  function reverb(m, t0, seconds, damp) {
    if (m.ops) { m.ops.push(function () { reverb(m, t0, seconds, damp); }); return; }
    var sr = m.sr, n = m.n, k, i, ch;
    for (ch = 0; ch < 2; ch++) DIFF[ch].forEach(function (d) {          // размыть удары
      var len = Math.round(d * sr), buf = new Float32Array(len), p = 0, x = ch ? m.wr : m.wl;
      for (var j = 0; j < n; j++) { var o = buf[p], y = o - 0.62 * x[j]; buf[p] = x[j] + 0.62 * y; x[j] = y; if (++p === len) p = 0; }
    });
    var B = [], P = new Int32Array(8), L = new Int32Array(8), G = new Float64Array(8), Z = new Float64Array(8), V = new Float64Array(8);
    for (k = 0; k < 8; k++) {
      L[k] = Math.round((LINES[k] + 0.002) * sr) + 2; B.push(new Float32Array(L[k]));
      G[k] = Math.pow(10, -3 * LINES[k] / seconds);
    }
    var a = 1 - Math.exp(-TAU * damp / sr), base = [];
    for (k = 0; k < 8; k++) base.push(LINES[k] * sr);
    var depth = 0.00035 * sr, hpL = 0, hpR = 0, ha = 1 - Math.exp(-TAU * 90 / sr);
    i = 0;
    var d0 = new Float64Array(8), dd = new Float64Array(8);
    function where(kk, t) { return base[kk] + depth * Math.sin(TAU * (t * (0.07 + 0.013 * kk) + kk * 0.13)); }
    for (k = 0; k < 8; k++) d0[k] = where(k, t0);
    while (i < n) {
      var end = Math.min(n, i + BLOCK), c = end - i;
      for (k = 0; k < 8; k++) dd[k] = (where(k, t0 + end / sr) - d0[k]) / c;    // линии чуть плывут: зал живой, без звона
      for (; i < end; i++) {
        var inL = m.wl[i], inR = m.wr[i], sum = 0;
        // без самого низа: гул в зале съедает динамик телефона
        hpL += ha * (inL - hpL); inL -= hpL; hpR += ha * (inR - hpR); inR -= hpR;
        for (k = 0; k < 8; k++) {
          var pos = P[k] - d0[k]; if (pos < 0) pos += L[k];
          var q = pos | 0, f = pos - q, q1 = q + 1 === L[k] ? 0 : q + 1, b = B[k], v = b[q] + (b[q1] - b[q]) * f;
          Z[k] += a * (v - Z[k]); V[k] = Z[k] * G[k]; sum += V[k]; d0[k] += dd[k];
        }
        sum *= 0.25;
        for (k = 0; k < 8; k++) { B[k][P[k]] = V[k] - sum + ((k & 1) ? inR : inL) * 0.5; if (++P[k] === L[k]) P[k] = 0; }
        m.l[i] += V[0] + V[2] - V[4] + V[6] * 0.8 + V[1] * 0.25;
        m.r[i] += V[1] + V[3] - V[5] + V[7] * 0.8 + V[0] * 0.25;
      }
    }
  }

  /* ---------- общие кирпичи для звучаний ---------- */

  /* Аккорды сменяются медленно. Порядок перемешивается заново на каждом круге,
     поэтому узнать «начало песни» нельзя. */
  function chordAt(t, seed, chords, every) {
    var n = Math.floor(t / every), len = chords.length, round = Math.floor(n / len), i = n - round * len;
    return chords[order(round)[i]];
    function order(r) {
      var a = chords.map(function (_, j) { return j; });
      for (var j = len - 1; j > 0; j--) { var k = mix(seed, r, 700 + j) % (j + 1), x = a[j]; a[j] = a[k]; a[k] = x; }
      if (r > 0 && len > 1) { var last = order0(r - 1); if (a[0] === last) { x = a[0]; a[0] = a[len - 1]; a[len - 1] = x; } }
      return a;
    }
    function order0(r) {                                   // последний аккорд прошлого круга
      var a = chords.map(function (_, j) { return j; });
      for (var j = len - 1; j > 0; j--) { var k = mix(seed, r, 700 + j) % (j + 1), x = a[j]; a[j] = a[k]; a[k] = x; }
      return a[len - 1];
    }
  }
  /* Голоса с несовпадающими кругами, как петли плёнки разной длины у Ино:
     у каждого свой период, вместе они не повторяются годами. */
  function loops(t0, t1, voice, period, len, seed, fn) {
    var shift = rnd(seed, voice, 11) * period;
    var n0 = Math.floor((t0 - len - period * 0.3 + shift) / period), n1 = Math.ceil((t1 + shift) / period);
    for (var n = Math.max(0, n0); n <= n1; n++) {
      var at = n * period - shift + (rnd(seed, voice * 131 + 17, n) - 0.5) * period * 0.3;
      if (at + len > t0 && at < t1) fn(at, n);
    }
  }
  function pads(m, t0, seed, o) {
    var t1 = t0 + m.n / m.sr;
    o.voices.forEach(function (v, i) {
      var len = v.period * (o.over || 1.9), env = swell(len * (o.att || 0.42), len * (o.rel || 0.5), len);
      loops(t0, t1, i + (o.id || 1) * 20, v.period, len, seed, function (at, n) {
        var set = chordAt(Math.max(0, at + len * 0.3), seed, o.chords, o.every).filter(function (x) { return x >= v.lo && x <= v.hi; });
        if (!set.length) return;
        var note = set[mix(seed, i + 40, n) % set.length], f = midi(note);
        var lift = 0.75 + 0.5 * rnd(seed, i + 60, n), g = v.gain * lift, pan = (rnd(seed, i + 80, n) - 0.5) * 1.3;
        var br = function (t) { return clamp((o.bright || 0.3) * (0.35 + 1.3 * slow(t, 71 + i * 13, seed, i)), 0, 1); };
        // три чуть расстроенных голоса дают ширину и живое дыхание
        [[-1, -0.7], [0.12, 0.1], [1, 0.7]].forEach(function (d, j) {
          var cents = d[0] * (v.detune || 4);
          tone(m, t0, DARK, WARM, f * Math.pow(2, cents / 1200), at, len, env, {
            gain: g * 0.55, pan: clamp(pan * 0.5 + d[1], -1, 1), wet: o.wet, dry: o.dry, bright: br,
            vib: 0.0009, vibRate: 0.11 + 0.05 * rnd(seed, i + j, n), phase: rnd(seed, i * 7 + j, n)
          });
        });
      });
    });
  }
  /* поющая чаша: обертоны не кратны основному тону, у каждого пара близких частот — отсюда биение */
  var BOWL = [[1, 1, 30, 0.31], [2.74, 0.62, 19, 0.47], [5.16, 0.26, 10, 0.83], [8.22, 0.08, 5, 1.3]];
  function bowl(m, t0, seed, f, at, gain, pan, soft, n) {
    BOWL.forEach(function (p, i) {
      if (f * p[0] > 4200) return;
      var decay = p[2] * Math.pow(220 / f, 0.35) * 2.1, len = Math.min(34, decay * 0.85), env = strike(0.05 + soft * 0.35 / (1 + i), decay, len);
      var g = gain * p[1] * Math.pow(0.6, soft * i);
      tone(m, t0, SINE, null, f * p[0], at, len, env, { gain: g * 0.62, pan: clamp(pan - 0.35, -1, 1), wet: 0.4, phase: rnd(seed, n, i) });
      tone(m, t0, SINE, null, f * p[0] + p[3] * (0.8 + 0.4 * rnd(seed, 3, Math.round(f))), at, len, env, { gain: g * 0.5, pan: clamp(pan + 0.35, -1, 1), wet: 0.4, phase: rnd(seed, n, i + 9) });
    });
  }

  /* ---------- сами звучания ---------- */
  var SCENES = {
    /* Тёплый свет: длинные мягкие аккорды, ничего не бьёт и не звенит */
    light: function (m, t0, seed) {
      var chords = [
        [38, 45, 50, 57, 62, 66, 69, 74, 78],        // ре
        [43, 50, 55, 59, 62, 69, 71, 74, 78],        // соль
        [35, 42, 47, 54, 59, 62, 66, 69, 74],        // си минор
        [40, 47, 52, 59, 64, 66, 69, 71, 76],        // ми
        [45, 52, 57, 59, 64, 66, 69, 74, 76]         // ля
      ];
      pads(m, t0, seed, {
        id: 1, chords: chords, every: 74, bright: 0.42, wet: 0.55, dry: 0.75,
        voices: [
          { lo: 33, hi: 46, period: 31, gain: 0.30, detune: 2 }, { lo: 47, hi: 58, period: 19.7, gain: 0.26, detune: 3 },
          { lo: 55, hi: 66, period: 23.3, gain: 0.22 }, { lo: 59, hi: 71, period: 17.9, gain: 0.19 },
          { lo: 66, hi: 78, period: 27.1, gain: 0.12, detune: 5 }, { lo: 69, hi: 78, period: 37.7, gain: 0.08, detune: 6 }
        ]
      });
      band(m, t0, seed + 5, function (t, c) { return 520 + 260 * slow(t, 41, seed, 30 + c); }, function (t, c) { return 0.008 + 0.010 * slow(t, 23, seed, 32 + c); }, { q: 0.8, wet: 0.4 });
      reverb(m, t0, 6.5, 3200);
    },

    /* Поющие чаши: редкие удары, между ними тишина и низкий тон */
    bowls: function (m, t0, seed) {
      var t1 = t0 + m.n / m.sr, set = [45, 50, 52, 57, 59, 62, 64];
      loops(t0, t1, 1, 21.5, 36, seed, function (at, n) {
        var k = mix(seed, 5, n) % 3; bowl(m, t0, seed, midi(set[k]) * 1.003, at, 0.30, (rnd(seed, 6, n) - 0.5) * 0.8, 0.5, n);
      });
      loops(t0, t1, 2, 13.7, 36, seed, function (at, n) {
        if (rnd(seed, 7, n) < 0.28) return;
        var k = 3 + mix(seed, 8, n) % 4; bowl(m, t0, seed, midi(set[k]) * 0.998, at, 0.15 + 0.05 * rnd(seed, 9, n), (rnd(seed, 10, n) - 0.5) * 1.5, 0.35 + 0.5 * rnd(seed, 12, n), n + 5000);
      });
      pads(m, t0, seed, {
        id: 2, chords: [[33, 38, 45, 50, 57], [38, 45, 52, 57], [33, 40, 45, 52, 57]], every: 131, bright: 0.18, wet: 0.45, dry: 0.7,
        voices: [{ lo: 33, hi: 40, period: 29, gain: 0.16, detune: 2 }, { lo: 45, hi: 52, period: 37, gain: 0.13, detune: 2 }, { lo: 50, hi: 57, period: 43, gain: 0.08, detune: 3 }]
      });
      reverb(m, t0, 7, 4200);
    },

    /* Ночной океан: волны приходят по одной, под ними едва слышный аккорд */
    ocean: function (m, t0, seed) {
      var PER = 12.6;
      function waves(t, lead, fall) {
        var s = 0, n = Math.floor(t / PER);
        for (var k = n - 2; k <= n + 1; k++) {
          var at = k * PER + (rnd(seed, 20, k) - 0.5) * 5, x = t - at, h = 0.45 + 0.55 * rnd(seed, 21, k);
          if (x > -lead && x < 0) s += h * Math.pow(smooth((x + lead) / lead), 1.6);
          else if (x >= 0) s += h * Math.pow(1 - smooth(x / fall), 1.5);
        }
        return s;
      }
      function side(t, c) { return 0.82 + 0.36 * (c ? 1 - slow(t, 19, seed, 40) : slow(t, 19, seed, 40)); }
      band(m, t0, seed + 1, function (t) { return 150 + 90 * waves(t, 6, 8); }, function (t, c) { return (0.10 + 0.20 * waves(t, 6, 9)) * side(t, c); }, { q: 0.6, low: 1 });
      band(m, t0, seed + 2, function (t) { return 420 + 520 * waves(t, 4.2, 6); }, function (t, c) { return (0.022 + 0.125 * waves(t, 4.2, 7)) * side(t, c); }, { q: 0.55, wet: 0.08 });
      band(m, t0, seed + 3, function (t) { return 2300 + 1500 * waves(t, 2.2, 5); }, function (t, c) { return (0.003 + 0.036 * Math.pow(waves(t, 2.2, 6.5), 1.4)) * side(t, c); }, { q: 0.5 });
      pads(m, t0, seed, {
        id: 3, chords: [[41, 48, 53, 57, 60, 65], [46, 53, 58, 62, 65], [38, 45, 50, 57, 60, 65], [43, 50, 55, 58, 62, 65]], every: 97, bright: 0.2, wet: 0.6, dry: 0.5,
        voices: [{ lo: 38, hi: 48, period: 33, gain: 0.10, detune: 2 }, { lo: 50, hi: 60, period: 26.3, gain: 0.09 }, { lo: 57, hi: 65, period: 39.1, gain: 0.07, detune: 5 }]
      });
      reverb(m, t0, 6, 2600);
    },

    /* Звёздное небо: редкие мягкие клавиши далеко в пространстве */
    stars: function (m, t0, seed) {
      var t1 = t0 + m.n / m.sr;
      var chords = [[33, 45, 52, 57, 61, 64, 68, 71, 76], [38, 45, 54, 57, 61, 64, 69, 73, 76], [42, 49, 54, 57, 61, 64, 69, 73, 76], [40, 47, 52, 56, 59, 64, 68, 71, 76]];
      var PART = [[1, 1, 9], [2.003, 0.34, 6], [3.011, 0.12, 3.8], [4.027, 0.05, 2.4]];
      [[7.3, 57, 69, 0.17], [11.9, 64, 76, 0.13], [17.3, 52, 61, 0.17]].forEach(function (v, i) {
        loops(t0, t1, i + 1, v[0], 11, seed, function (at, n) {
          if (rnd(seed, 50 + i, n) < 0.24 + 0.3 * slow(at, 311, seed, 60 + i)) return;      // то гуще, то совсем редко
          var set = chordAt(Math.max(0, at), seed, chords, 58).filter(function (x) { return x >= v[1] && x <= v[2]; }); if (!set.length) return;
          var f = midi(set[mix(seed, 53 + i, n) % set.length]), g = v[3] * (0.55 + 0.45 * rnd(seed, 56 + i, n)), pan = (rnd(seed, 59 + i, n) - 0.5) * 1.4;
          PART.forEach(function (p, j) {
            tone(m, t0, SINE, null, f * p[0], at, 11, strike(0.022, p[2] * Math.pow(330 / f, 0.3) * 1.3, 11), { gain: g * p[1], pan: pan, dry: 0.45, wet: 0.85, phase: 0 });
          });
        });
      });
      pads(m, t0, seed, {
        id: 4, chords: chords, every: 58, bright: 0.24, wet: 0.7, dry: 0.45,
        voices: [{ lo: 33, hi: 45, period: 27, gain: 0.17, detune: 2 }, { lo: 49, hi: 59, period: 21.1, gain: 0.12 }, { lo: 57, hi: 66, period: 31.3, gain: 0.09, detune: 5 }]
      });
      band(m, t0, seed + 8, function (t, c) { return 900 + 500 * slow(t, 53, seed, 70 + c); }, function (t, c) { return 0.003 + 0.007 * slow(t, 37, seed, 72 + c); }, { q: 1.1, wet: 0.5 });
      reverb(m, t0, 7, 4600);
    },

    /* Голос камня: один низкий тон, в котором по очереди проступают обертоны */
    stone: function (m, t0, seed) {
      var t1 = t0 + m.n / m.sr, f = 73.42, H = 14;
      function part(h, gain, pan, k) {
        // тон длится всегда; режем его на перекрытые отрезки, чтобы фаза считалась точно
        var amp = function (t) { return gain * (0.25 + 0.75 * Math.pow(slow(t, 29 + 7.3 * k, seed, 80 + k), 1.6)); };
        tone(m, t0, SINE, null, f * h, 0, 1e9, function (x) { return amp(x); }, { gain: 1, pan: pan, wet: 0.35, dry: 0.8, phase: rnd(seed, 81, k) });
      }
      for (var h = 1; h <= H; h++) {
        var g = 0.34 / Math.pow(h, 0.95) * (h === 7 || h === 11 || h === 13 ? 0.25 : 1);
        part(h * 1.0004, g * 0.6, -0.5 + 0.07 * h, h); part(h * 0.9996 + (h < 3 ? 0.0007 : 0), g * 0.6, 0.5 - 0.07 * h, h + 20);
      }
      part(1.5, 0.10, 0.2, 41); part(3.003, 0.05, -0.3, 42);
      // обертонное пение: светлая нота медленно поднимается из гула и уходит обратно
      loops(t0, t1, 3, 17.5, 26, seed, function (at, n) {
        var hh = [6, 8, 9, 10, 12, 8, 9, 10][mix(seed, 83, n) % 8];
        tone(m, t0, SINE, null, f * hh, at, 26, swell(11, 13, 26), { gain: 0.05 + 0.02 * rnd(seed, 84, n), pan: (rnd(seed, 85, n) - 0.5), wet: 0.8, dry: 0.4, vib: 0.0018, vibRate: 0.21, phase: rnd(seed, 86, n) });
      });
      band(m, t0, seed + 9, function (t, c) { return 260 + 160 * slow(t, 47, seed, 88 + c); }, function (t, c) { return 0.012 + 0.02 * slow(t, 31, seed, 90 + c); }, { q: 1.3, wet: 0.3 });
      reverb(m, t0, 6.5, 3600);
    },

    /* Тихий дождь: ровный шелест, отдельные капли и тёплый тон */
    rain: function (m, t0, seed) {
      var t1 = t0 + m.n / m.sr;
      function thick(t) { return 0.72 + 0.56 * slow(t, 181, seed, 100) * slow(t, 67, seed, 101); }
      band(m, t0, seed + 1, function (t, c) { return 3100 + 700 * slow(t, 43, seed, 102 + c); }, function (t) { return 0.034 * thick(t); }, { q: 0.42 });
      band(m, t0, seed + 2, function (t, c) { return 900 + 200 * slow(t, 37, seed, 104 + c); }, function (t) { return 0.034 * thick(t); }, { q: 0.45, wet: 0.05 });
      band(m, t0, seed + 3, function () { return 210; }, function (t) { return 0.06 * thick(t); }, { q: 0.6, low: 1 });
      // капли: сетка по 45 мс, в каждой ячейке капля может быть, а может не быть
      var step = 0.045, a = Math.floor((t0 - 0.2) / step), b = Math.ceil(t1 / step);
      for (var n = Math.max(0, a); n <= b; n++) {
        var r = rnd(seed, 110, n); if (r > 0.4) continue;
        var f = 700 * Math.pow(2, 2.1 * rnd(seed, 111, n)), g = 0.004 + 0.030 * Math.pow(rnd(seed, 112, n), 5);
        tone(m, t0, SINE, null, f, (n + rnd(seed, 113, n)) * step, 0.16, strike(0.003, 0.05 + 0.09 * rnd(seed, 114, n), 0.16), { gain: g, pan: (rnd(seed, 115, n) - 0.5) * 1.8, wet: 0.25, phase: 0 });
      }
      pads(m, t0, seed, {
        id: 6, chords: [[40, 47, 52, 59, 64, 67], [36, 43, 52, 55, 59, 64], [45, 52, 57, 60, 64, 69], [43, 50, 55, 59, 62, 67]], every: 83, bright: 0.25, wet: 0.6, dry: 0.6,
        voices: [{ lo: 36, hi: 47, period: 29.9, gain: 0.13, detune: 2 }, { lo: 50, hi: 60, period: 22.7, gain: 0.11 }, { lo: 59, hi: 69, period: 35.3, gain: 0.075, detune: 5 }]
      });
      reverb(m, t0, 5.5, 3400);
    },

    /* Deep Space: огромный низкий тон, медленный «солнечный ветер» и далёкие голоса, которые плывут по высоте */
    space: function (m, t0, seed) {
      var t1 = t0 + m.n / m.sr;
      [[55, 0.10, 53], [82.41, 0.10, 71], [110, 0.15, 61], [164.81, 0.10, 47], [220, 0.05, 83]].forEach(function (d, i) {
        [-1, 1].forEach(function (s) {
          tone(m, t0, SINE, DARK, d[0] * (1 + s * 0.0006 * (i + 1)), 0, 1e9, function (x) { return 0.35 + 0.65 * slow(x, d[2], seed, 120 + i * 2 + (s > 0)); },
            { gain: d[1], pan: s * 0.55, wet: 0.35, dry: 0.8, phase: rnd(seed, 121, i * 2 + (s > 0)), bright: function (t) { return 0.8 * slow(t, 89, seed, 130 + i); } });
        });
      });
      // ветер: узкая полоса шума медленно ходит вверх и вниз, слева и справа по-разному
      band(m, t0, seed + 1, function (t, c) { return 240 * Math.pow(2, 2.3 * slow(t, 47, seed, 132 + c) * (0.5 + 0.5 * slow(t, 113, seed, 134))); }, function (t, c) { return 0.012 + 0.045 * Math.pow(slow(t, 39, seed, 135 + c), 2); }, { q: 5, wet: 0.7, dry: 0.5 });
      band(m, t0, seed + 2, function (t, c) { return 1500 + 1300 * slow(t, 67, seed, 138 + c); }, function (t, c) { return 0.002 + 0.007 * slow(t, 31, seed, 140 + c); }, { q: 1.6, wet: 0.8, dry: 0.3 });
      band(m, t0, seed + 3, function () { return 95; }, function (t) { return 0.03 + 0.05 * slow(t, 59, seed, 142); }, { q: 0.7, low: 1 });
      // далёкие голоса: нота за полминуты всплывает, чуть сползает на тон и уходит
      [[19.3, [64, 69, 71, 76], 0.055], [27.1, [57, 59, 64], 0.07], [41.9, [81, 83, 88], 0.022]].forEach(function (v, i) {
        loops(t0, t1, i + 1, v[0], 34, seed, function (at, n) {
          var f = midi(v[1][mix(seed, 144 + i, n) % v[1].length]), up = rnd(seed, 147 + i, n) < 0.5 ? 1 : -1, pan = (rnd(seed, 150 + i, n) - 0.5) * 1.6;
          [-1, 1].forEach(function (s) {
            tone(m, t0, SINE, WARM, f * (1 + s * 0.0013), at, 34, swell(15, 17, 34), { gain: v[2] * (0.6 + 0.4 * rnd(seed, 153 + i, n)), pan: clamp(pan + s * 0.3, -1, 1), wet: 1, dry: 0.12,
              vib: 0.058 * up, vibRate: 1 / 68, phase: rnd(seed, 156 + i, n * 2 + (s > 0)), bright: function () { return 0.22; } });
          });
        });
      });
      reverb(m, t0, 8, 2900);
    },

    /* Mountain Stream: живой ручей по камням. Вода здесь не накатывает, а журчит: тысячи пузырьков, у каждого свой тон */
    stream: function (m, t0, seed) {
      var t1 = t0 + m.n / m.sr;
      function flow(t, k) { return 0.45 + 0.55 * relief(t * 1.7, seed, 160 + k) * (0.5 + relief(t * 0.31, seed, 163 + k)); }
      band(m, t0, seed + 1, function (t, c) { return 620 + 420 * relief(t * 2.3, seed, 166 + c); }, function (t, c) { return 0.075 * flow(t, c); }, { q: 0.7, wet: 0.05 });
      band(m, t0, seed + 2, function (t, c) { return 2100 + 900 * relief(t * 1.9, seed, 168 + c); }, function (t, c) { return 0.036 * flow(t, c); }, { q: 0.6 });
      band(m, t0, seed + 3, function () { return 260; }, function (t) { return 0.075 * flow(t, 2); }, { q: 0.7, low: 1 });
      /* пузырёк, всплывая, звенит чуть выше: короткий тон с подъёмом. Два ряда: мелкие и крупные */
      [[0.017, 0.62, 480, 1.7, 0.03, 0.055, 0.16], [0.083, 0.75, 210, 1.1, 0.07, 0.10, 0.17]].forEach(function (v, w) {
        var a = Math.floor((t0 - 0.5) / v[0]), b = Math.ceil(t1 / v[0]), q = 170 + w * 10;
        for (var n = Math.max(0, a); n <= b; n++) {
          if (rnd(seed, q, n) > v[1] * flow(n * v[0], 0)) continue;
          var place = mix(seed, q + 1, n) % 5, len = (v[4] + v[5] * rnd(seed, q + 2, n)) * 2.4;      // пять камней, у каждого своё место и своя высота
          var f = v[2] * Math.pow(2, v[3] * (0.55 * rnd(seed, q + 3, place) + 0.45 * rnd(seed, q + 4, n)));
          tone(m, t0, SINE, null, f, (n + rnd(seed, q + 5, n)) * v[0], len, strike(0.005, len * 0.9, len), {
            gain: v[6] * (0.12 + 0.88 * Math.pow(rnd(seed, q + 6, n), 4)), pan: clamp((place - 2) * 0.36 + (rnd(seed, q + 7, n) - 0.5) * 0.3, -1, 1), wet: 0.12, chirp: 1.2 + 3.5 * rnd(seed, q + 8, n), phase: 0
          });
        }
      });
      // редкие деревянные ноты вдалеке
      loops(t0, t1, 1, 8.9, 7, seed, function (at, n) {
        if (rnd(seed, 190, n) < 0.3) return;
        var f = midi([50, 54, 57, 59, 62, 66, 69][mix(seed, 191, n) % 7]), g = 0.045 + 0.03 * rnd(seed, 192, n), pan = (rnd(seed, 193, n) - 0.5) * 1.2;
        [[1, 1, 4.2], [3.93, 0.13, 1.1], [9.2, 0.03, 0.5]].forEach(function (p) { tone(m, t0, SINE, null, f * p[0], at, 7, strike(0.012, p[2], 7), { gain: g * p[1], pan: pan, dry: 0.4, wet: 0.7, phase: 0 }); });
      });
      pads(m, t0, seed, {
        id: 8, chords: [[38, 45, 50, 57, 62, 66], [43, 50, 54, 59, 62, 69], [40, 47, 54, 57, 62, 64], [35, 42, 50, 54, 59, 66]], every: 89, bright: 0.22, wet: 0.55, dry: 0.55,
        voices: [{ lo: 35, hi: 47, period: 31.7, gain: 0.04, detune: 2 }, { lo: 50, hi: 59, period: 24.1, gain: 0.038 }, { lo: 57, hi: 69, period: 36.7, gain: 0.028, detune: 5 }]
      });
      reverb(m, t0, 4.5, 3800);
    },

    /* Calm Breath: звук сам дышит, пять секунд вдох и шесть выдох. Можно дышать вместе с ним, и вся комната дышит в такт */
    breath: function (m, t0, seed) {
      var IN = 5, OUT = 6, PER = IN + OUT, t1 = t0 + m.n / m.sr;
      function at(t) { return t - Math.floor(t / PER) * PER; }
      function lung(t) { var x = at(t); return x < IN ? smooth(x / IN) : 1 - smooth((x - IN) / OUT); }      // сколько воздуха: 0…1
      function air(t) { var x = at(t); return x < IN ? 0.62 * Math.pow(Math.sin(Math.PI * x / IN), 1.4) : Math.pow(Math.sin(Math.PI * Math.pow((x - IN) / OUT, 0.72)), 1.4); }
      function pitch(t) { var x = at(t); return x < IN ? 900 + 900 * smooth(x / IN) : 1300 - 850 * smooth((x - IN) / OUT); }
      band(m, t0, seed + 1, function (t, c) { return pitch(t) * (c ? 1.05 : 0.96); }, function (t) { return 0.085 * air(t); }, { q: 0.9, wet: 0.25 });
      band(m, t0, seed + 2, function (t) { return 0.36 * pitch(t); }, function (t) { return 0.075 * air(t); }, { q: 0.8, wet: 0.2 });
      // тихая опора, чтобы между вдохами не было пустоты
      [[73.42, 0.13], [110, 0.10], [146.83, 0.07]].forEach(function (d, i) {
        [-1, 1].forEach(function (s) { tone(m, t0, SINE, DARK, d[0] * (1 + s * 0.0008), 0, 1e9, function (x) { return 0.55 + 0.45 * lung(x); }, { gain: d[1], pan: s * 0.5, wet: 0.3, phase: rnd(seed, 201, i * 2 + (s > 0)), bright: function (t) { return 0.5 * lung(t); } }); });
      });
      /* на вдохе аккорд раскрывается снизу вверх, на выдохе тает; меняется раз в шесть дыханий */
      var chords = [[50, 57, 62, 66, 69, 74], [47, 54, 59, 62, 69, 74], [43, 50, 59, 62, 66, 71], [45, 52, 57, 62, 64, 71]];
      for (var n = Math.max(0, Math.floor((t0 - 4) / PER)); n * PER < t1; n++) {
        chordAt(n * PER, seed, chords, PER * 6).forEach(function (note, i) {
          var late = i * 0.45, len = PER + 2.5 - late, env = swell(IN - late * 0.6, OUT + 1.2, len);
          [-1, 1].forEach(function (s) {
            tone(m, t0, DARK, WARM, midi(note) * (1 + s * 0.0016), n * PER + late, len, env, { gain: 0.115 * Math.pow(0.8, i), pan: clamp((i % 2 ? 0.3 : -0.3) + s * 0.5, -1, 1), wet: 0.55, dry: 0.65,
              vib: 0.0008, vibRate: 0.17, phase: rnd(seed, 203 + i, n * 2 + (s > 0)), bright: function (t) { return 0.42 * lung(t); } });
          });
        });
      }
      reverb(m, t0, 5, 3300);
    }
  };
  /* громкость выровнена измерением: все звучания одинаковы на слух */
  var LEVEL = { light: 0.46, bowls: 1.02, ocean: 1.63, stars: 1.13, stone: 1, rain: 1.44, space: 0.95, stream: 3.45, breath: 0.88 };

  /* Кусок звука: с секунды from длиной n отсчётов. Два канала Float32Array. */
  function render(id, seed, sr, fromSample, n) {
    var j = job(id, seed, sr, fromSample, n); SCENES[id](j.m, j.t0, seed | 0); return finish(j);
  }
  /* То же самое, но по частям, с передышками: для страницы, где фонового потока нет.
     Между частями страница успевает рисовать и отвечать на нажатия. */
  function renderSliced(id, seed, sr, fromSample, n) {
    var j = job(id, seed, sr, fromSample, n); j.m.ops = []; SCENES[id](j.m, j.t0, seed | 0);
    var ops = j.m.ops, i = 0; j.m.ops = null;
    return new Promise(function (res, rej) {
      (function step() {
        try { for (var t = Date.now(); i < ops.length && Date.now() - t < 14; i++) ops[i](); } catch (e) { return rej(e); }
        if (i < ops.length) setTimeout(step, 0); else res(finish(j));
      })();
    });
  }
  function job(id, seed, sr, fromSample, n) {
    var pre = Math.min(fromSample, Math.round(PREROLL * sr)), first = fromSample - pre;
    pre -= first % BLOCK; first += first % BLOCK ? BLOCK - first % BLOCK : 0; pre = fromSample - first;   // шаг обновлений одинаков для всех
    if (pre < 0) { first = Math.max(0, first - BLOCK); pre = fromSample - first; }
    return { m: new Mix(sr, pre + n), t0: first / sr, id: id, pre: pre, n: n, sr: sr, from: fromSample };
  }
  function finish(q) {
    var m = q.m, pre = q.pre, n = q.n, sr = q.sr, fromSample = q.from;
    var g = LEVEL[q.id], L = new Float32Array(n), R = new Float32Array(n), i, j, l, r;
    var hp = 1 - Math.exp(-TAU * 28 / sr), zl = 0, zr = 0;
    for (i = 0; i < pre + n; i++) {
      l = m.l[i]; r = m.r[i]; zl += hp * (l - zl); zr += hp * (r - zr);
      if (i < pre) continue;
      j = i - pre; l = (l - zl) * g; r = (r - zr) * g;
      L[j] = soft(l); R[j] = soft(r);
    }
    /* Самое начало пьесы — из тишины за шесть секунд. */
    var intro = 6 * sr;
    for (i = 0; i < n && fromSample + i < intro; i++) { var e = smooth((fromSample + i) / intro); L[i] *= e; R[i] *= e; }
    return [L, R];
  }
  function soft(x) { var a = x < 0 ? -x : x; if (a <= 0.6) return x; a = 0.6 + 0.35 * Math.tanh((a - 0.6) / 0.35); return x < 0 ? -a : a; }

  root.Ambient = { ids: Object.keys(SCENES), render: render, renderSliced: renderSliced, level: LEVEL, PREROLL: PREROLL };
  if (typeof module !== 'undefined' && module.exports) module.exports = root.Ambient;
})(typeof self !== 'undefined' ? self : globalThis);
