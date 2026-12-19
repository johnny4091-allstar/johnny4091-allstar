// Aurora's opening screen: a jump through space, a flash and shockwave, then the logo settles in with the line
// "Where streaming is possible". Drawn on a canvas, with a synthesised sound (no audio file).
// app.js keeps the screen up long enough (SPLASH_MIN) and fades it out; this file only draws and plays.
// window.AuroraSplash.sound() starts the sound (app.js calls it unless "Sound when Aurora opens" is Off).
//
// Smoothness: the picture is drawn in a Web Worker on an OffscreenCanvas, so the app starting up behind it (which keeps the
// main thread busy for a few seconds on a TV box) can't make it stutter. Where that isn't available it is drawn on the page
// instead, at a lower resolution and 30 frames a second on a TV.
(function () {
  'use strict';
  var el = document.getElementById('splash');
  var cv = document.getElementById('splash-cv');
  var born = performance.now();
  var tv = false;
  try { tv = !!(window.EmbyFlixAndroid && window.EmbyFlixAndroid.isTv && window.EmbyFlixAndroid.isTv()); } catch (e) { /* not the Android app */ }
  var still = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

  // ---------- the picture: one self-contained function, so it can run in a worker or on the page ----------
  function createRenderer() {
    var MARK = ['M29,40 C40,25 63,22 81,33', 'M38,79 L54,47 L70,79'];
    var WORD = 'M7.0 100 L51.0 15.4 L95.0 100 M155.0 0 V57.0 A36 36 0 0 0 227.0 57.0 V0 M287.0 100 V7.0 H317.0 A24.5 24.5 0 0 1 317.0 56.0 H287.0 M319.0 56.0 L351.0 100 M411.0 50 A43.0 43.0 0 1 0 497.0 50 A43.0 43.0 0 1 0 411.0 50 Z M557.0 100 V7.0 H587.0 A24.5 24.5 0 0 1 587.0 56.0 H557.0 M589.0 56.0 L621.0 100 M681.0 100 L725.0 15.4 L769.0 100';
    var TAG = 'WHERE STREAMING IS POSSIBLE';
    var look = null, hol = '', theme = null;
    var canvas, ctx, W = 0, H = 0, R = 0, L = null, stars = [], glow = null, logo = null, tvMode = false, last = 0, base = 1;
    var ease = function (x) { return 1 - Math.pow(1 - Math.min(1, Math.max(0, x)), 3); };
    var clamp = function (x, a, b) { return Math.min(b, Math.max(a, x)); };
    var rnd = function (a, b) { return a + Math.random() * (b - a); };
    function mk(w, h) {
      if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
      var c = document.createElement('canvas'); c.width = w; c.height = h; return c;
    }
    // The logo, drawn once into its own layer (the glow around it is expensive, so it is not redone every frame).
    function drawLogoLayer() {
      logo = mk(W, H); var c = logo.getContext('2d');
      var pMark = MARK.map(function (d) { return new Path2D(d); }), pWord = new Path2D(WORD);
      c.lineCap = 'round'; c.lineJoin = 'miter'; c.miterLimit = 10;
      if (!tvMode) { c.shadowColor = 'rgba(110,150,255,.9)'; c.shadowBlur = Math.max(8, W * 0.03); }
      c.save(); c.setTransform(L.sm, 0, 0, L.sm, L.cx - 55 * L.sm, L.markY - 20 * L.sm);
      var g = c.createLinearGradient(29, 40, 81, 33); g.addColorStop(0, '#2AD4D0'); g.addColorStop(0.55, '#4F7BFF'); g.addColorStop(1, '#7A5CFF');
      c.strokeStyle = g; c.lineWidth = 3.5; c.stroke(pMark[0]);
      c.strokeStyle = '#fff'; c.lineWidth = 6; c.stroke(pMark[1]);
      c.restore();
      c.save(); c.setTransform(L.sw, 0, 0, L.sw, L.cx - 388 * L.sw, L.wordY + 6 * L.sw);
      c.lineCap = 'butt'; c.strokeStyle = '#fff';
      if (look) { var wg = c.createLinearGradient(0, 0, 776, 0); wg.addColorStop(0, look.g[0]); wg.addColorStop(1, look.g[1]); c.strokeStyle = wg; }
      c.lineWidth = 14; c.stroke(pWord);
      if (look) {
        // The holiday decoration: the O's ornament and the hat, in the same coordinates as the word.
        c.shadowBlur = 0; c.shadowColor = 'transparent';
        var parts = function (list) {
          list.forEach(function (p) {
            c.save(); if (p.r) { c.translate(p.r[1], p.r[2]); c.rotate(p.r[0] * Math.PI / 180); c.translate(-p.r[1], -p.r[2]); }
            c.globalAlpha = p.a == null ? 1 : p.a; var path = new Path2D(p.d);
            if (p.f) { c.fillStyle = p.f; c.fill(path); }
            if (p.s) { c.strokeStyle = p.s; c.lineWidth = p.w || 3; c.lineCap = 'round'; c.stroke(path); }
            c.restore();
          });
        };
        parts(look.orn.parts);
        if (look.hat) { c.save(); c.translate(look.hat.t[0], look.hat.t[1]); c.rotate(look.hat.t[2] * Math.PI / 180); parts(look.hat.parts); c.restore(); }
      }
      c.restore();
    }
    function drawGlowSprite() {
      glow = mk(256, 256); var c = glow.getContext('2d');
      var g = c.createRadialGradient(128, 128, 0, 128, 128, 128); g.addColorStop(0, 'rgba(160,190,255,1)'); g.addColorStop(1, 'rgba(80,120,255,0)');
      c.fillStyle = g; c.fillRect(0, 0, 256, 256);
    }
    function layout() {
      R = Math.hypot(W, H) / 2;
      var wide = W > H, ww = wide ? W * 0.40 : W * 0.70, sw = ww / 776, mw = ww * 0.30, sm = mw / 62;
      var markH = 64 * sm, wordH = 112 * sw, gap1 = ww * 0.07, gap2 = ww * 0.10, tagH = ww * 0.05;
      var y0 = H * 0.47 - (markH + gap1 + wordH + gap2 + tagH) / 2;
      L = { sw: sw, sm: sm, ww: ww, markY: y0, wordY: y0 + markH + gap1, tagY: y0 + markH + gap1 + wordH + gap2, tagSize: ww * 0.043, cx: W / 2 };
    }

    // ---------- holiday effects: what fills the screen instead of the space streaks on a holiday ----------
    // Snow, hearts, clovers, eggs, bats and leaves fall, rise or fly across the screen (faster and thicker through the first two seconds,
    // then settling behind the logo). New Year and the 4th of July launch fireworks faster and faster, with a finale as the logo lands.
    var TH = {
      xmas: { shape: 'flake', mode: 'fall', n: 110, cols: ['#ffffff', '#e6f4ff', '#cfe9ff'] },
      valentine: { shape: 'heart', mode: 'rise', n: 34, cols: ['#ff5a8a', '#ffb3cc', '#ff8aa8'] },
      patrick: { shape: 'clover', mode: 'fall', n: 34, cols: ['#3fd070', '#8ff0a8', '#2aa850'] },
      easter: { shape: 'egg', mode: 'rise', n: 28, cols: ['#8ad8ff', '#ff8ad8', '#ffe08a', '#9affb3'] },
      halloween: { shape: 'bat', mode: 'fly', n: 14, cols: ['#7a4ab0', '#5a3a8a', '#8a5ac0'] },
      thanks: { shape: 'leaf', mode: 'fall', n: 34, cols: ['#e08a1f', '#c85a14', '#f2b84a', '#a8480f'] },
      newyear: { fire: true, cols: ['#ffe08a', '#ffffff', '#ff8ad8', '#7ef0ec'] },
      july4: { fire: true, cols: ['#ff4d6a', '#ffffff', '#4f7bff', '#ffffff'] }
    };
    function drawShape(c, kind, sz, col, rot, t) {
      c.save(); c.fillStyle = col; var j, q;
      if (kind === 'flake') { c.beginPath(); c.arc(0, 0, sz * 0.5, 0, 7); c.fill(); }
      else if (kind === 'heart') { c.rotate(Math.sin(rot) * 0.4); q = sz * 0.9; c.beginPath(); c.moveTo(0, q * 0.35); c.bezierCurveTo(-q, -q * 0.4, -q * 0.4, -q, 0, -q * 0.35); c.bezierCurveTo(q * 0.4, -q, q, -q * 0.4, 0, q * 0.35); c.fill(); }
      else if (kind === 'clover') { c.rotate(rot); q = sz * 0.6; for (j = 0; j < 4; j++) { c.rotate(Math.PI / 2); c.beginPath(); c.arc(q * 0.55, 0, q * 0.55, 0, 7); c.fill(); } }
      else if (kind === 'leaf') { c.rotate(rot); q = sz * 0.9; c.beginPath(); c.moveTo(0, -q); c.quadraticCurveTo(q * 0.9, -q * 0.2, 0, q); c.quadraticCurveTo(-q * 0.9, -q * 0.2, 0, -q); c.fill(); }
      else if (kind === 'egg') { c.rotate(Math.sin(rot) * 0.3); c.beginPath(); c.ellipse(0, 0, sz * 0.45, sz * 0.6, 0, 0, 7); c.fill(); c.fillStyle = 'rgba(255,255,255,.7)'; c.fillRect(-sz * 0.45, -sz * 0.05, sz * 0.9, sz * 0.12); }
      else if (kind === 'bat') {
        var fl = Math.sin(t * 14 + rot) * 0.6; q = sz * 0.7; c.beginPath(); c.arc(0, 0, q * 0.22, 0, 7); c.fill();
        for (j = -1; j <= 1; j += 2) { c.save(); c.scale(j, 1); c.rotate(-fl); c.beginPath(); c.moveTo(0, 0); c.quadraticCurveTo(q * 0.6, -q * 0.7, q * 1.3, -q * 0.2); c.quadraticCurveTo(q * 1.0, 0, q * 0.8, q * 0.2); c.quadraticCurveTo(q * 0.5, 0, q * 0.3, q * 0.3); c.fill(); c.restore(); }
      }
      c.restore();
    }
    function makeTheme(kind) {
      var K = TH[kind]; if (!K) return null;
      var u = Math.min(W, H) / 400, parts = [], rockets = [], sparks = [], nextLaunch = 0.05, nextAmb = 2.3, finale = false, i;
      var pick = function (arr) { return arr[Math.floor(Math.random() * arr.length)]; };
      function spawn(first) {
        var z = rnd(0.4, 1), q = { x: rnd(0, W), y: first ? rnd(0, H) : (K.mode === 'rise' ? H + 20 : -20), z: z, vy: (0.6 + z * 1.1) * (H / 640), vx: rnd(-0.15, 0.15), size: base * (K.shape === 'flake' ? 2 + z * 4.5 : 5 + z * 7), c: pick(K.cols), ph: rnd(0, 6), rot: rnd(0, 6), vr: rnd(-1.5, 1.5) };
        if (K.mode === 'fly') { q.x = first ? rnd(0, W) : -30; q.y = rnd(0.05, 0.85) * H; q.vx = rnd(0.6, 1.4) * (W / 390); q.size = base * rnd(12, 20); }
        return q;
      }
      if (!K.fire) for (i = 0; i < (tvMode ? Math.round(K.n * 0.5) : K.n); i++) parts.push(spawn(true));
      function burst(x, y, col, big) {
        var n = (tvMode ? 0.55 : 1) * (big ? 90 : 56), c2 = pick(K.cols), a, sp;
        for (var k = 0; k < n; k++) { a = (k / n) * 6.283 + Math.random() * 0.2; sp = rnd(0.55, 1) * (big ? 330 : 240) * u; sparks.push({ x: x, y: y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp, life: rnd(1.0, 1.6), age: 0, col: k % 3 === 0 ? c2 : col }); }
      }
      function launch(t, x, y0, ty) { rockets.push({ x: x, y: y0, tx: x + rnd(-30, 30) * u, ty: ty, t0: t, dur: rnd(0.5, 0.75), col: pick(K.cols) }); }
      return {
        frame: function (c, t, dt, speed) {
          var p, a, k, e, x, y;
          c.lineCap = 'round';
          if (K.fire) {
            if (t < 2.0) { while (t >= nextLaunch) { launch(t, rnd(0.15, 0.85) * W, H, rnd(0.18, 0.55) * H); nextLaunch += Math.max(0.1, 0.45 - 0.37 * Math.pow(t / 2, 1.1)); } }
            else if (!finale) { finale = true; burst(W / 2, H * 0.4, '#ffffff', true); for (i = 0; i < 6; i++) burst(rnd(0.1, 0.9) * W, rnd(0.15, 0.6) * H, pick(K.cols), i % 2 === 0); }
            else if (t >= nextAmb) { nextAmb = t + rnd(0.7, 1.3); launch(t, rnd(0.15, 0.85) * W, H, rnd(0.15, 0.5) * H); }
            c.save(); c.globalCompositeOperation = 'lighter';
            for (i = rockets.length - 1; i >= 0; i--) {
              p = rockets[i]; k = Math.min(1, (t - p.t0) / p.dur); e = 1 - Math.pow(1 - k, 2); x = p.x + (p.tx - p.x) * e; y = p.y + (p.ty - p.y) * e;
              c.strokeStyle = p.col; c.globalAlpha = 0.8; c.lineWidth = 2 * base; c.beginPath(); c.moveTo(x - (p.tx - p.x) * 0.03, y + (H - p.ty) * 0.06 * (1 - k)); c.lineTo(x, y); c.stroke();
              if (k >= 1) { burst(x, y, p.col, false); rockets.splice(i, 1); }
            }
            for (i = sparks.length - 1; i >= 0; i--) {
              p = sparks[i]; p.age += dt; if (p.age > p.life) { sparks.splice(i, 1); continue; }
              p.vy += 120 * u * dt; p.vx *= 0.985; p.x += p.vx * dt; p.y += p.vy * dt;
              a = 1 - p.age / p.life; c.globalAlpha = a; c.strokeStyle = p.col; c.lineWidth = (2 + 2.2 * a) * base;
              c.beginPath(); c.moveTo(p.x - p.vx * 0.06, p.y - p.vy * 0.06); c.lineTo(p.x, p.y); c.stroke();
            }
            c.restore(); c.globalAlpha = 1;
            return;
          }
          // it falls (or rises, or flies) faster and thicker as the jump builds, then settles after the flash
          var f = 1 + Math.min(4, speed) * 0.5, g = Math.min(1, t / 0.7);
          for (i = 0; i < parts.length; i++) {
            p = parts[i];
            if (K.mode === 'fall') { p.y += p.vy * dt * 60 * f; p.x += (Math.sin(t * 1.3 + p.ph) * 0.4 + p.vx) * f; if (p.y > H + 20) parts[i] = p = spawn(false); }
            else if (K.mode === 'rise') { p.y -= p.vy * dt * 60 * f; p.x += Math.sin(t * 1.1 + p.ph) * 0.4; if (p.y < -20) parts[i] = p = spawn(false); }
            else { p.x += p.vx * dt * 60 * f; p.y += Math.sin(t * 2 + p.ph) * 0.8; if (p.x > W + 30) parts[i] = p = spawn(false); }
            c.globalAlpha = (K.shape === 'flake' ? 0.45 + 0.45 * p.z : 0.8) * g;
            c.save(); c.translate(p.x, p.y); drawShape(c, K.shape, p.size, p.c, p.rot + t * p.vr * 0.4, t); c.restore();
          }
          c.globalAlpha = 1;
        }
      };
    }
    function size(w, h) {
      W = canvas.width = Math.max(2, w); H = canvas.height = Math.max(2, h);
      base = Math.max(1, W / 390 * 0.5);
      layout(); drawLogoLayer();
      theme = hol ? makeTheme(hol) : null;
    }
    function tag(t, t0) {
      var s = L.tagSize; ctx.save(); ctx.font = '500 ' + s + 'px Inter, system-ui, sans-serif'; ctx.textBaseline = 'top';
      var sp = s * 0.36, ws = [], tot = 0, k;
      for (k = 0; k < TAG.length; k++) { ws.push(ctx.measureText(TAG[k]).width); tot += ws[k]; }
      tot += sp * (TAG.length - 1);
      var x = L.cx - tot / 2;
      ctx.fillStyle = 'rgb(174,185,230)';
      for (k = 0; k < TAG.length; k++) {
        var a = ease((t - t0 - k * 0.045) / 0.6);
        if (a > 0) { ctx.globalAlpha = a; ctx.fillText(TAG[k], x, L.tagY + (1 - a) * s * 0.8); }
        x += ws[k] + sp;
      }
      ctx.restore();
    }
    function bar(t) {
      var w = W * (W > H ? 0.30 : 0.46), h = Math.max(2, W * 0.004), x = L.cx - w / 2, y = H * 0.92, p = Math.min(1, t / 12);
      ctx.save(); ctx.fillStyle = 'rgba(255,255,255,.1)'; ctx.fillRect(x, y, w, h);
      var g = ctx.createLinearGradient(x, 0, x + w, 0); g.addColorStop(0, '#2ad4d0'); g.addColorStop(0.5, '#4f7bff'); g.addColorStop(1, '#9a6bff');
      ctx.fillStyle = g; ctx.fillRect(x, y, w * p, h); ctx.restore();
    }
    return {
      init: function (c, o) {
        canvas = c; tvMode = !!o.tv; look = o.look || null; hol = o.hol || ''; ctx = canvas.getContext('2d');
        if (!ctx) throw new Error('no 2d context');
        drawGlowSprite();
        var n = tvMode ? 150 : 300;
        for (var i = 0; i < n; i++) {
          var h = Math.random() < 0.35 ? 255 : Math.random() < 0.5 ? 185 : 0;
          stars.push({ a: Math.random() * 6.283, r: Math.random(), v: rnd(0.5, 1.4), l: rnd(0.5, 1), style: h ? 'hsl(' + h + ',90%,72%)' : '#fff' });
        }
        size(o.W, o.H);
      },
      resize: function (w, h) { size(w, h); },
      frame: function (t) {
        var dt = clamp(t - last, 0, 0.05); last = t;
        var cy = H * 0.47;
        ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.globalAlpha = 1; ctx.fillStyle = '#02030a'; ctx.fillRect(0, 0, W, H);
        var speed = t < 2 ? 0.15 + 7 * Math.pow(t / 2, 2.4) : 0.35 + Math.max(0, 1.2 - (t - 2) * 1.1);
        if (theme) { theme.frame(ctx, t, dt, speed); } else {
        ctx.save(); ctx.translate(W / 2, cy); ctx.lineCap = 'butt';
        var fade = t < 2 ? 1 : 0.7;
        for (var i = 0; i < stars.length; i++) {
          var s = stars[i];
          s.r += speed * dt * s.v * 0.9 * (0.4 + s.r);
          if (s.r > 1.05) { s.r = Math.random() * 0.08; s.a = Math.random() * 6.283; }
          var len = Math.min(s.r, 0.012 + speed * 0.085 * s.v * (0.3 + s.r)), ca = Math.cos(s.a), sa = Math.sin(s.a);
          ctx.globalAlpha = Math.min(1, clamp(s.r * 2.4, 0, 1) * s.l * 1.25) * fade;
          ctx.strokeStyle = s.style; ctx.lineWidth = (0.8 + s.r * 2.4) * base;
          ctx.beginPath(); ctx.moveTo(ca * (s.r - len) * R, sa * (s.r - len) * R); ctx.lineTo(ca * s.r * R, sa * s.r * R); ctx.stroke();
        }
        ctx.restore(); ctx.globalAlpha = 1;
        }
        var gl = ease(t / 1.9) * (t < 2 ? 1 : Math.max(0, 1 - (t - 2) * 1.4));
        if (gl > 0.01) { var gr = R * 0.55; ctx.globalAlpha = 0.55 * gl; ctx.drawImage(glow, W / 2 - gr, cy - gr, gr * 2, gr * 2); ctx.globalAlpha = 1; }
        if (t > 1.95) {
          var k = t - 1.95, f = Math.max(0, 1 - k * 3.6);
          if (f > 0) { ctx.globalAlpha = f * 0.9; ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, W, H); ctx.globalAlpha = 1; }
          var rr = ease(k / 1.3) * R * 1.1, ra = Math.max(0, 1 - k / 1.3);
          if (ra > 0) {
            ctx.lineWidth = Math.max(1, 6 - 4 * k) * base; ctx.strokeStyle = 'rgba(140,180,255,' + ra * 0.85 + ')'; ctx.beginPath(); ctx.arc(W / 2, cy, rr, 0, 7); ctx.stroke();
            ctx.lineWidth = 2 * base; ctx.strokeStyle = 'rgba(42,212,208,' + ra * 0.6 + ')'; ctx.beginPath(); ctx.arc(W / 2, cy, rr * 0.82, 0, 7); ctx.stroke();
          }
        }
        var lg = ease((t - 2.0) / 0.9);
        if (lg > 0) {
          var sc = 1.16 - 0.16 * lg;
          ctx.save(); ctx.globalAlpha = lg; ctx.translate(W / 2, cy); ctx.scale(sc, sc); ctx.translate(-W / 2, -cy); ctx.drawImage(logo, 0, 0); ctx.restore();
        }
        tag(t, 2.8); bar(t);
      },
    };
  }

  // ---------- running it: worker first, the page as the fallback ----------
  function startOnPage(canvasEl, o) {
    var r = createRenderer(); r.init(canvasEl, o);
    if (still) { r.frame(0.05); r.frame(6); return; } // reduced motion: the finished screen, once, no movement
    var lastDraw = 0;
    function loop(now) {
      if (!el.isConnected) return;
      if (!document.hidden && (!o.tv || now - lastDraw > 30)) { lastDraw = now; r.frame(Math.max(0, (now - born) / 1000)); }
      requestAnimationFrame(loop);
    }
    requestAnimationFrame(loop);
    window.addEventListener('resize', function () { if (el.isConnected) { var d = dims(); r.resize(d.W, d.H); } });
  }
  // Resolution: the picture is stretched to the screen, so a TV box draws fewer pixels than it shows.
  function dims() {
    var dpr = tv ? 1 : Math.min(window.devicePixelRatio || 1, 2), w = el.clientWidth * dpr, h = el.clientHeight * dpr;
    var budget = tv ? 0.95e6 : 2.2e6, k = Math.min(1, Math.sqrt(budget / (w * h)));
    return { W: Math.round(w * k), H: Math.round(h * k) };
  }
  function start() {
    if (!el || !cv || !cv.getContext || typeof Path2D === 'undefined') return;
    var d = dims(), o = { W: d.W, H: d.H, tv: tv };
    // The seasonal look (a holiday decoration on the logo), when there is one today; see seasonal.js.
    try { var S = window.AuroraSeasonal, hol = S && S.current(); if (hol) { o.hol = hol; o.look = S.look(hol); } } catch (e) { /* plain logo */ }
    var canUseWorker = !still && typeof Worker !== 'undefined' && typeof Blob !== 'undefined' && typeof URL !== 'undefined' && cv.transferControlToOffscreen;
    if (canUseWorker) {
      try {
        var src = 'var make=' + createRenderer.toString() + ';var r=make(),t0=0,lastDraw=0,tvm=false;' +
          'function loop(){var now=performance.now();if(!tvm||now-lastDraw>30){lastDraw=now;r.frame(Math.max(0,(now-t0)/1000));}(self.requestAnimationFrame||function(f){return setTimeout(f,16)})(loop);}' +
          'onmessage=function(e){var m=e.data;if(m.canvas){try{r.init(m.canvas,m.o);}catch(x){postMessage({fail:String(x)});return;}tvm=m.o.tv;t0=performance.now()-m.elapsed*1000;postMessage({ok:1});loop();}' +
          'else if(m.resize){r.resize(m.resize.W,m.resize.H);}else if(m.stop){close();}};';
        var url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
        var w = new Worker(url), off = cv.transferControlToOffscreen(), done = false;
        var fallback = function () {
          if (done) return; done = true; try { w.terminate(); } catch (e) { /* ignore */ }
          var fresh = document.createElement('canvas'); fresh.id = 'splash-cv'; cv.replaceWith(fresh); cv = fresh; startOnPage(fresh, o);
        };
        w.onerror = fallback;
        w.onmessage = function (e) { if (e.data && e.data.fail) fallback(); };
        w.postMessage({ canvas: off, o: o, elapsed: (performance.now() - born) / 1000 }, [off]);
        window.addEventListener('resize', function () { if (!done && el.isConnected) { var n = dims(); w.postMessage({ resize: n }); } });
        var iv = setInterval(function () { if (!el.isConnected) { clearInterval(iv); try { w.postMessage({ stop: 1 }); w.terminate(); } catch (e) { /* ignore */ } URL.revokeObjectURL(url); } }, 400);
        return;
      } catch (e) { /* fall through to the page */ }
    }
    startOnPage(cv, o);
  }
  try { start(); } catch (e) { /* the screen stays plain dark; the app still starts */ }

  // ---------- the sound ----------
  // A quickening heartbeat, chord stabs, a rising whoosh, a hit and a wide chord bloom. Built for small TV speakers too: the
  // heartbeat and the hit have mid-range parts (not just deep bass), and everything is lifted and kept in check by a compressor.
  var ac = null, master = null, verb = null, dly = null;
  var mhz = function (m) { return 440 * Math.pow(2, (m - 69) / 12); };
  function setup() {
    var n = Math.floor(ac.sampleRate * 2.6), buf = ac.createBuffer(2, n, ac.sampleRate), c, i;
    for (c = 0; c < 2; c++) { var d = buf.getChannelData(c); for (i = 0; i < n; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / n, 2.4); }
    var comp = ac.createDynamicsCompressor(); comp.threshold.value = -22; comp.knee.value = 16; comp.ratio.value = 5; comp.attack.value = 0.003; comp.release.value = 0.25;
    master = ac.createGain(); master.gain.value = 1.9; master.connect(comp); comp.connect(ac.destination);
    verb = ac.createConvolver(); verb.buffer = buf; var vo = ac.createGain(); vo.gain.value = 0.5; verb.connect(vo); vo.connect(master);
    dly = ac.createGain(); var dl = ac.createDelay(1), dr = ac.createDelay(1), fb = ac.createGain(), mg = ac.createChannelMerger(2), lp = ac.createBiquadFilter();
    dl.delayTime.value = 0.27; dr.delayTime.value = 0.405; fb.gain.value = 0.36; lp.type = 'lowpass'; lp.frequency.value = 4600;
    dly.connect(dl); dl.connect(dr); dr.connect(fb); fb.connect(dl); dl.connect(mg, 0, 0); dr.connect(mg, 0, 1); mg.connect(lp); lp.connect(master);
  }
  function build() {
    var AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return false;
    ac = new AC(); setup(); return true;
  }
  function voice(t, freq, dur, o) {
    o = o || {};
    var gain = o.gain == null ? 0.15 : o.gain, attack = o.attack == null ? 0.01 : o.attack, rel = o.rel == null ? 0.8 : o.rel;
    var osc = ac.createOscillator(), g = ac.createGain(), pn = ac.createStereoPanner ? ac.createStereoPanner() : ac.createGain();
    osc.type = o.type || 'sine'; osc.frequency.setValueAtTime(freq, t); if (o.to) osc.frequency.exponentialRampToValueAtTime(o.to, t + dur); osc.detune.value = o.detune || 0;
    g.gain.setValueAtTime(0.0001, t); g.gain.linearRampToValueAtTime(gain, t + attack); g.gain.setValueAtTime(gain, t + Math.max(attack, dur)); g.gain.exponentialRampToValueAtTime(0.0001, t + dur + rel);
    var node = osc;
    if (o.cut) { var f = ac.createBiquadFilter(); f.type = 'lowpass'; f.frequency.setValueAtTime(o.cut, t); if (o.cut2) f.frequency.exponentialRampToValueAtTime(o.cut2, t + (o.cutT || 1)); f.Q.value = 0.8; osc.connect(f); node = f; }
    if (o.vib) { var lfo = ac.createOscillator(), lg = ac.createGain(); lfo.frequency.value = o.vib[0]; lg.gain.value = o.vib[1]; lfo.connect(lg); lg.connect(osc.detune); lfo.start(t); lfo.stop(t + dur + rel + 0.1); }
    node.connect(g); g.connect(pn); if (pn.pan) pn.pan.value = o.pan || 0; pn.connect(master);
    var wet = o.wet == null ? 0.5 : o.wet;
    if (wet) { var w = ac.createGain(); w.gain.value = wet; pn.connect(w); w.connect(verb); }
    if (o.dl) { var dd = ac.createGain(); dd.gain.value = o.dl; pn.connect(dd); dd.connect(dly); }
    osc.start(t); osc.stop(t + dur + rel + 0.1);
  }
  function noise(t, dur, o) {
    var n = Math.floor(ac.sampleRate * (dur + o.rel + 0.1)), buf = ac.createBuffer(1, n, ac.sampleRate), d = buf.getChannelData(0), i;
    for (i = 0; i < n; i++) d[i] = Math.random() * 2 - 1;
    var src = ac.createBufferSource(); src.buffer = buf;
    var f = ac.createBiquadFilter(); f.type = o.type; f.Q.value = o.q || 1; f.frequency.setValueAtTime(o.f0, t); f.frequency.exponentialRampToValueAtTime(o.f1, t + dur);
    var g = ac.createGain(); g.gain.setValueAtTime(0.0001, t); g.gain.linearRampToValueAtTime(o.gain, t + o.attack); g.gain.setValueAtTime(o.gain, t + dur); g.gain.exponentialRampToValueAtTime(0.0001, t + dur + o.rel);
    var node = f; src.connect(f); f.connect(g);
    var pn = ac.createStereoPanner ? ac.createStereoPanner() : null;
    if (pn) { pn.pan.value = o.pan || 0; g.connect(pn); pn.connect(master); } else g.connect(master);
    if (o.wet) { var w = ac.createGain(); w.gain.value = o.wet; g.connect(w); w.connect(verb); }
    src.start(t); src.stop(t + dur + o.rel + 0.1);
  }
  // a thump you can hear on a small speaker: a falling tone, its octave, and a short click
  function thump(t, gain, low) {
    voice(t, low * 2.4, 0.14, { gain: gain, to: low, attack: 0.003, rel: 0.4, wet: 0.1 });
    voice(t, low * 4.8, 0.09, { type: 'triangle', gain: gain * 0.5, to: low * 2, attack: 0.002, rel: 0.25, wet: 0.1 });
    noise(t, 0.03, { type: 'bandpass', f0: 1800, f1: 900, gain: gain * 0.5, attack: 0.002, rel: 0.12, wet: 0.05, q: 1.2 });
  }
  function wide(t, notes, dur, o) {
    notes.forEach(function (m, i) {
      var pan = (i / (notes.length - 1) * 2 - 1) * 0.8;
      [-13, 0, 13].forEach(function (det) {
        voice(t, mhz(m), dur, { type: 'sawtooth', gain: o.gain / 1.4, attack: o.attack, rel: o.rel, detune: det, pan: pan * (det ? (det > 0 ? 1 : 0.6) : 0.8), wet: o.wet, dl: o.dl, cut: o.cut, cut2: o.cut2, cutT: o.cutT });
      });
    });
  }
  function arp(t, notes, start, gap) {
    notes.forEach(function (m, i) {
      var pan = i % 2 ? 0.55 : -0.55;
      voice(t + start + i * gap, mhz(m), 0.04, { type: 'triangle', gain: 0.16, attack: 0.003, rel: 0.55, pan: pan, wet: 0.45, dl: 0.5, cut: 5200, cut2: 1200, cutT: 0.4 });
      voice(t + start + i * gap, mhz(m + 12), 0.03, { gain: 0.07, attack: 0.002, rel: 0.4, pan: -pan, wet: 0.6, dl: 0.4 });
    });
  }
  function play(t) {
    [0.15, 0.62, 1.02, 1.36, 1.64, 1.86].forEach(function (s, i) { thump(t + s, 0.2 + i * 0.04, 62); });
    [0.4, 0.8, 1.2, 1.6].forEach(function (s, i) { wide(t + s, [64, 71, 75, 78, 83], 0.14, { gain: 0.06 + i * 0.012, cut: 1200 + i * 600, cut2: 900 + i * 500, cutT: 0.2, attack: 0.01, rel: 0.5, wet: 0.45, dl: 0.25 }); });
    noise(t + 0.2, 1.8, { type: 'bandpass', f0: 400, f1: 8000, gain: 0.2, attack: 1.75, rel: 0.05, wet: 0.3, q: 1.3 });
    voice(t, mhz(59), 1.9, { gain: 0.1, attack: 1.8, rel: 0.2, wet: 0.2, to: mhz(71) });
    voice(t, mhz(71), 1.9, { type: 'triangle', gain: 0.07, attack: 1.8, rel: 0.2, wet: 0.3, to: mhz(95) });
    arp(t, [78, 83, 87, 90, 95], 1.3, 0.14);
    thump(t + 2.0, 0.6, 50);
    noise(t + 2.0, 0.1, { type: 'lowpass', f0: 3500, f1: 400, gain: 0.35, attack: 0.004, rel: 0.7, wet: 0.4, q: 0.6 });
    noise(t + 2.0, 0.5, { type: 'bandpass', f0: 5000, f1: 600, gain: 0.22, attack: 0.01, rel: 1.0, wet: 0.5, q: 0.8 });
    wide(t + 2.0, [52, 59, 64, 66, 71, 76], 1.6, { gain: 0.07, cut: 2600, cut2: 6500, cutT: 0.4, attack: 0.1, rel: 2.5, wet: 0.6, dl: 0.12 });
    wide(t + 2.0, [64, 71, 75, 78, 83, 88], 1.5, { gain: 0.06, cut: 3200, cut2: 7000, cutT: 0.4, attack: 0.1, rel: 2.4, wet: 0.6, dl: 0.12 });
    arp(t, [83, 87, 90, 95, 99, 102], 2.3, 0.18);
  }
  // ---------- holiday endings (see seasonal.js for which holiday it is) ----------
  // the part every holiday shares: heartbeat, whoosh and the hit at 2.0 seconds
  function intro(t) {
    [0.15, 0.62, 1.02, 1.36, 1.64, 1.86].forEach(function (s, i) { thump(t + s, 0.2 + i * 0.04, 62); });
    noise(t + 0.2, 1.8, { type: 'bandpass', f0: 400, f1: 8000, gain: 0.2, attack: 1.75, rel: 0.05, wet: 0.3, q: 1.3 });
    voice(t, mhz(59), 1.9, { gain: 0.1, attack: 1.8, rel: 0.2, wet: 0.2, to: mhz(71) });
    voice(t, mhz(71), 1.9, { type: 'triangle', gain: 0.07, attack: 1.8, rel: 0.2, wet: 0.3, to: mhz(95) });
    thump(t + 2.0, 0.6, 50);
    noise(t + 2.0, 0.1, { type: 'lowpass', f0: 3500, f1: 400, gain: 0.35, attack: 0.004, rel: 0.7, wet: 0.4, q: 0.6 });
    noise(t + 2.0, 0.5, { type: 'bandpass', f0: 5000, f1: 600, gain: 0.22, attack: 0.01, rel: 1.0, wet: 0.5, q: 0.8 });
  }
  // instruments
  function bell(t, m, g, pan) { // a struck bell: the note plus two inharmonic partials
    var f = mhz(m);
    voice(t, f, 0.02, { gain: g, attack: 0.002, rel: 1.3, pan: pan || 0, wet: 0.5, dl: 0.2 });
    voice(t, f * 2.76, 0.02, { gain: g * 0.4, attack: 0.002, rel: 0.6, pan: pan || 0, wet: 0.5 });
    voice(t, f * 5.4, 0.02, { gain: g * 0.18, attack: 0.002, rel: 0.25, pan: pan || 0, wet: 0.4 });
  }
  function pluck(t, m, g, pan, rel) {
    var f = mhz(m);
    voice(t, f, 0.01, { type: 'triangle', gain: g, attack: 0.003, rel: rel || 0.9, pan: pan || 0, wet: 0.3, dl: 0.1, cut: 4200, cut2: 900, cutT: 0.35 });
    voice(t, f * 2, 0.01, { gain: g * 0.3, attack: 0.002, rel: 0.4, pan: pan || 0, wet: 0.3 });
  }
  function whistle(t, m, dur, g, pan) {
    voice(t, mhz(m), dur, { gain: g, attack: 0.04, rel: 0.12, pan: pan || 0, wet: 0.35, vib: [5.5, 14] });
    noise(t, dur, { type: 'bandpass', f0: mhz(m) * 2, f1: mhz(m) * 2, gain: g * 0.18, attack: 0.04, rel: 0.1, q: 6, wet: 0.2, pan: pan || 0 });
  }
  function organ(t, m, dur, g, rel) {
    [1, 2, 3, 4, 6].forEach(function (h, i) { voice(t, mhz(m) * h, dur, { gain: g / (1 + i * 0.7), attack: 0.25, rel: rel || 1.8, wet: 0.6, dl: 0.08, vib: [5, 5] }); });
  }
  function pad(t, notes, dur, g) { notes.forEach(function (m, i) { voice(t, mhz(m), dur, { type: 'triangle', gain: g, attack: 0.25, rel: 2.2, pan: (i / Math.max(1, notes.length - 1) * 2 - 1) * 0.6, wet: 0.6, dl: 0.1 }); }); }
  function line(t, seq, fn) { var x = t; seq.forEach(function (s) { if (s[0]) fn(x, s[0], s[1]); x += s[1]; }); return x; }

  // ---------- the endings ----------
  var END = {
    xmas: function (t) {
      // sleigh bells on every beat, then the tune on bells
      for (var i = 0; i < 18; i++) {
        noise(t + 0.05 + i * 0.12, 0.05, { type: 'highpass', f0: 6500, f1: 9000, gain: 0.09 + (i % 2) * 0.04, attack: 0.004, rel: 0.12, q: 1, wet: 0.25, pan: (i % 2 ? 0.5 : -0.5) });
        voice(t + 0.05 + i * 0.12, 4200 + (i % 3) * 380, 0.01, { gain: 0.025, attack: 0.002, rel: 0.1, wet: 0.2, pan: (i % 2 ? -0.4 : 0.4) });
      }
      var E = 64, G = 67, C = 60, D = 62, q = 0.22;
      line(t + 0.1, [[E, q], [E, q], [E, q * 2], [E, q], [E, q], [E, q * 2], [E, q], [G, q], [C, q * 1.4], [D, q * 0.6], [E, q * 3]], function (x, m) { bell(x, m + 12, 0.16, 0.1); bell(x, m, 0.07, -0.1); });
      pad(t + 1.9, [48, 55, 60, 64, 71], 1.3, 0.045);
    },
    newyear: function (t) {
      // fireworks: a rising whistle, a pop, a shimmer
      [0.05, 0.55, 1.15, 1.7].forEach(function (s, i) {
        var pan = (i % 2 ? 0.6 : -0.6);
        voice(t + s, 900 + i * 90, 0.38, { gain: 0.05, to: 3200, attack: 0.02, rel: 0.05, pan: pan, wet: 0.3 });
        noise(t + s + 0.4, 0.04, { type: 'lowpass', f0: 4000, f1: 300, gain: 0.3, attack: 0.002, rel: 0.5, wet: 0.5, pan: pan });
        for (var k = 0; k < 7; k++) voice(t + s + 0.42 + k * 0.04, 2600 + Math.random() * 3000, 0.01, { gain: 0.03, attack: 0.002, rel: 0.3, pan: pan + (Math.random() - 0.5) * 0.6, wet: 0.5 });
      });
      var u = 0.27; // Auld Lang Syne, the opening phrase
      line(t + 0.35, [[67, u], [72, u * 2], [72, u * 0.67], [72, u], [76, u], [74, u * 2], [72, u * 0.67], [74, u], [76, u], [72, u * 2], [72, u * 0.67], [76, u], [79, u], [81, u * 3]], function (x, m) { bell(x, m + 12, 0.15, 0.15); bell(x, m, 0.06, -0.15); });
      pad(t + 2.7, [48, 55, 60, 64, 67], 1.2, 0.045);
    },
    valentine: function (t) {
      var ch = [[48, 64, 67, 72], [45, 60, 64, 69], [41, 57, 60, 65], [43, 59, 62, 67]];
      ch.forEach(function (c, ci) { c.slice(1).concat([c[3] + 4, c[3]]).forEach(function (m, i) { pluck(t + 0.05 + ci * 0.62 + i * 0.11, m + (i > 2 ? 0 : 0), 0.13, (i % 2 ? 0.5 : -0.5), 1.1); }); voice(t + 0.05 + ci * 0.62, mhz(c[0] - 12), 0.4, { gain: 0.08, attack: 0.01, rel: 0.6, wet: 0.2 }); });
      pad(t + 2.4, [48, 55, 59, 64, 67], 1.4, 0.05);
      [0.0, 0.3].forEach(function (s) { thump(t + 2.9 + s, 0.16, 70); }); // a last heartbeat
    },
    patrick: function (t) {
      var e = 0.125, seq = [[81, e], [79, e], [78, e], [79, e], [78, e], [76, e], [74, e], [76, e], [78, e], [79, e], [81, e], [83, e], [81, e], [79, e], [78, e], [76, e], [78, e], [74, e], [76, e], [74, e], [71, e], [74, e * 4]];
      line(t + 0.05, seq, function (x, m, d) { whistle(x, m, d * 0.92, 0.09, 0.1); });
      for (var i = 0; i < 6; i++) thump(t + 0.05 + i * 0.5, 0.13, i % 2 ? 90 : 75); // bodhran
      pad(t + 2.5, [50, 57, 62, 66, 69], 1.0, 0.045);
    },
    easter: function (t) {
      var seq = [79, 83, 86, 91, 86, 83, 79, 83, 86, 91, 95, 98];
      seq.forEach(function (m, i) { bell(t + 0.05 + i * 0.13, m + 12, 0.12, i % 2 ? 0.4 : -0.4); });
      [0.2, 0.85, 1.5, 2.1].forEach(function (s, i) { // birds: quick up-and-down chirps
        var pan = (i % 2 ? 0.7 : -0.7);
        for (var k = 0; k < 3 + (i % 2); k++) { var f = 2800 + i * 300 + k * 160; voice(t + s + k * 0.09, f, 0.05, { gain: 0.04, to: f * 1.35, attack: 0.004, rel: 0.03, pan: pan, wet: 0.25 }); }
      });
      pad(t + 1.9, [55, 62, 67, 71, 74], 1.3, 0.045);
    },
    july4: function (t) {
      for (var i = 0; i < 22; i++) noise(t + i * (0.1 - i * 0.0026), 0.03, { type: 'bandpass', f0: 2800, f1: 2200, gain: 0.1 + i * 0.008, attack: 0.002, rel: 0.05, q: 0.8, wet: 0.15, pan: 0 }); // the roll
      var f = t + 1.4; // brass fanfare
      [[60, 0.14], [60, 0.14], [60, 0.14], [64, 0.3], [67, 0.3], [72, 0.9]].reduce(function (x, n, i) {
        [0, 4, 7, 12].forEach(function (iv, j) { voice(x, mhz(n[0] + iv), n[1], { type: 'sawtooth', gain: 0.045, attack: 0.02, rel: i === 5 ? 1.2 : 0.12, cut: 1500, cut2: 4200, cutT: 0.18, wet: 0.35, dl: 0.08, pan: (j - 1.5) * 0.3 });
        });
        return x + n[1] * 0.95;
      }, f);
      for (var k = 0; k < 4; k++) { var bx = t + 2.55 + k * 0.27; noise(bx, 0.05, { type: 'lowpass', f0: 3000, f1: 200, gain: 0.3, attack: 0.002, rel: 0.5, wet: 0.5, pan: (k % 2 ? 0.6 : -0.6) }); }
      for (var j = 0; j < 40; j++) noise(t + 2.6 + Math.random() * 1.2, 0.01, { type: 'highpass', f0: 4000, f1: 6000, gain: 0.05, attack: 0.001, rel: 0.05, q: 1, wet: 0.3, pan: Math.random() * 1.6 - 0.8 }); // crackle
    },
    halloween: function (t) {
      voice(t + 0.0, 380, 0.9, { type: 'sawtooth', gain: 0.05, to: 110, attack: 0.05, rel: 0.2, cut: 700, wet: 0.3 }); // a creaking door
      noise(t + 0.0, 0.9, { type: 'bandpass', f0: 600, f1: 250, gain: 0.05, attack: 0.1, rel: 0.2, q: 6, wet: 0.2 });
      organ(t + 0.9, 38, 1.6, 0.05); organ(t + 0.9, 45, 1.6, 0.045); organ(t + 0.9, 50, 1.6, 0.04); organ(t + 0.9, 56, 1.6, 0.03); // a dark chord with a tritone
      voice(t + 1.1, mhz(66), 1.5, { gain: 0.07, to: mhz(78), attack: 0.4, rel: 0.5, wet: 0.7, vib: [6, 28], pan: 0.3 }); // ghostly wail
      voice(t + 1.9, mhz(78), 1.2, { gain: 0.06, to: mhz(69), attack: 0.05, rel: 0.5, wet: 0.7, vib: [6, 30], pan: -0.3 });
      for (var b = 0; b < 14; b++) noise(t + 1.4 + b * 0.075, 0.03, { type: 'bandpass', f0: 5200, f1: 7800, gain: 0.05, attack: 0.003, rel: 0.05, q: 4, wet: 0.2, pan: Math.sin(b) * 0.8 }); // bats
      [76, 79, 83, 82, 79, 76, 75].forEach(function (m, i) { bell(t + 2.2 + i * 0.2, m + 12, 0.1, i % 2 ? 0.5 : -0.5); }); // music box
      noise(t + 0.6, 2.8, { type: 'lowpass', f0: 140, f1: 90, gain: 0.12, attack: 1.2, rel: 0.6, q: 0.7, wet: 0.2 }); // distant thunder
    },
    thanks: function (t) {
      var seq = [[62, 0.2], [67, 0.2], [67, 0.2], [69, 0.2], [71, 0.4], [69, 0.2], [67, 0.2], [64, 0.2], [66, 0.2], [67, 0.6], [62, 0.2], [67, 0.2], [71, 0.2], [74, 0.7]];
      line(t + 0.05, seq, function (x, m) { pluck(x, m + 12, 0.14, 0.15, 0.9); pluck(x, m, 0.05, -0.15, 0.6); });
      [43, 50, 55].forEach(function (m, i) { pluck(t + 0.05 + i * 0.07, m, 0.1, -0.3, 1.8); });
      pad(t + 2.1, [43, 50, 55, 59, 62], 1.3, 0.05);
    }
  };

  // Today's holiday ending, or null on an ordinary day (or when the viewer or admin turned the seasonal look off).
  function holidayEnd() { try { var S = window.AuroraSeasonal, h = S && S.current(); return h && END[h] ? END[h] : null; } catch (e) { return null; } }
  function playToday(t) { var e = holidayEnd(); if (e) { intro(t); e(t + 2.0); } else play(t); }
  var played = false;
  window.AuroraSplash = {
    // Plays the opening sound, lined up with the picture (the picture started a moment ago).
    sound: function () {
      if (played) return; played = true;
      try {
        if (!ac && !build()) return;
        var ctx = ac;
        // close() and resume() answer with a promise: a failure there is not caught by try/catch and showed up in the app log as an error.
        var quiet = function (p) { if (p && p.catch) p.catch(function () { /* nothing to do */ }); };
        var shut = function () { try { if (ctx.state !== 'closed') quiet(ctx.close()); } catch (e) { /* ignore */ } };
        if (ctx.state === 'closed') return;
        if (ctx.state === 'suspended') quiet(ctx.resume());
        var lag = Math.min((performance.now() - born) / 1000, 0.6);
        playToday(Math.max(ctx.currentTime + 0.02, ctx.currentTime + 0.05 - lag)); // never a start time in the past (a negative one makes Web Audio throw)
        // A browser that won't start it before the first tap: give up quietly rather than play it late.
        setTimeout(function () { if (ctx.state === 'suspended') shut(); }, 1500);
        document.addEventListener('visibilitychange', function () { if (document.hidden) shut(); }, { once: true });
      } catch (e) { /* no audio support */ }
    },
    // 'running' once the sound really started (a browser may hold it until a tap).
    state: function () { return ac ? ac.state : 'none'; },
    // For tests: the sound rendered offline.
    render: function (hol) {
      ac = new OfflineAudioContext(2, 44100 * 7, 44100); setup(); if (hol && END[hol]) { intro(0.05); END[hol](2.05); } else play(0.05);
      return ac.startRendering().then(function (b) { ac = null; return b; });
    },
  };
})();
