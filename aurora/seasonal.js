// Seasonal Aurora logo: on a holiday the logo (top bar, sign-in screen and opening screen) wears a small decoration, picked by the date.
// The O becomes an ornament, pumpkin, heart and so on, a hat sits on the first A, and a light animation plays in the top bar.
// Viewers can switch it off in Settings (Seasonal logo); the admin can force one look for everyone, or switch it off for everyone
// (Admin -> Playback). Written in plain older JavaScript on purpose: it also runs on Aurora Lite and old TV boxes.
(function () {
  'use strict';
  var NS = 'http://www.w3.org/2000/svg';
  var NAMES = {
    xmas: 'Christmas', newyear: 'New Year', valentine: 'Valentine’s Day', patrick: 'St. Patrick’s Day', easter: 'Easter',
    july4: '4th of July', halloween: 'Halloween', thanks: 'Thanksgiving'
  };
  var LIST = ['xmas', 'newyear', 'valentine', 'patrick', 'easter', 'july4', 'halloween', 'thanks'];

  // ---------- which holiday is it ----------
  function easter(y) {
    var a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3);
    var h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
    var mo = Math.floor((h + l - 7 * m + 114) / 31), da = ((h + l - 7 * m + 114) % 31) + 1;
    return new Date(y, mo - 1, da);
  }
  function thanksgiving(y) { var d = new Date(y, 10, 1); return new Date(y, 10, 1 + ((4 - d.getDay() + 7) % 7) + 21); }
  function dayNum(d) { return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(); }
  function addDays(d, n) { var x = new Date(d.getTime()); x.setDate(x.getDate() + n); return x; }
  // Returns one of LIST, or '' when it is an ordinary day.
  function holidayFor(d) {
    d = d || new Date();
    var y = d.getFullYear(), t = dayNum(d);
    function within(a, b) { return t >= dayNum(a) && t <= dayNum(b); }
    if (within(new Date(y, 11, 1), new Date(y, 11, 26))) return 'xmas';
    if (within(new Date(y, 11, 27), new Date(y + 1, 0, 3)) || within(new Date(y - 1, 11, 27), new Date(y, 0, 3))) return 'newyear';
    if (within(new Date(y, 1, 7), new Date(y, 1, 14))) return 'valentine';
    if (within(new Date(y, 2, 10), new Date(y, 2, 17))) return 'patrick';
    var e = easter(y);
    if (within(addDays(e, -7), addDays(e, 1))) return 'easter';
    if (within(new Date(y, 5, 28), new Date(y, 6, 5))) return 'july4';
    if (within(new Date(y, 9, 15), new Date(y, 10, 1))) return 'halloween';
    if (within(new Date(y, 10, 2), addDays(thanksgiving(y), 1))) return 'thanks';
    return '';
  }

  // ---------- what the viewer gets ----------
  function read(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function adminChoice() {
    try { var c = JSON.parse(read('ef.playbackCfg') || '{}'); return c && typeof c.seasonal === 'string' ? c.seasonal : ''; } catch (e) { return ''; }
  }
  // '' (no decoration) or the holiday to show. The admin's choice wins: "off" for everyone, or one look for everyone.
  function current() {
    var admin = adminChoice();
    if (admin === 'off') return '';
    if (admin && NAMES[admin]) return admin;
    if (read('ef.pref.seasonalLogo') === 'off') return '';
    return holidayFor(new Date());
  }
  var tv = false;
  try { tv = !!(window.EmbyFlixAndroid && window.EmbyFlixAndroid.isTv && window.EmbyFlixAndroid.isTv()); } catch (e) { /* not the Android app */ }
  var reduced = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  var still = tv || reduced; // a TV box and "reduce motion" get the decoration without the movement

  // ---------- the look: colours of the letters, and ornaments drawn in the logo's own coordinates ----------
  // The O is centred at (454,50), radius about 36 inside the stroke; the first A tops out near (51,15).
  function circle(cx, cy, r) { return 'M' + (cx - r) + ' ' + cy + 'a' + r + ' ' + r + ' 0 1 0 ' + (2 * r) + ' 0a' + r + ' ' + r + ' 0 1 0 ' + (-2 * r) + ' 0Z'; }
  function oval(cx, cy, rx, ry) { return 'M' + (cx - rx) + ' ' + cy + 'a' + rx + ' ' + ry + ' 0 1 0 ' + (2 * rx) + ' 0a' + rx + ' ' + ry + ' 0 1 0 ' + (-2 * rx) + ' 0Z'; }
  function box(x, y, w, h) { return 'M' + x + ' ' + y + 'h' + w + 'v' + h + 'h' + (-w) + 'Z'; }
  // A part is {d, f: fill, s: stroke colour, w: stroke width, a: opacity, r: [degrees, cx, cy]}.
  function P(d, f, o) { var p = { d: d, f: f || '' }; if (o) for (var k in o) p[k] = o[k]; return p; }
  var STAR = 'M454 22l4 24 24 4-24 4-4 24-4-24-24-4 24-4z';
  var LOOK = {
    xmas: { g: ['#ffffff', '#d6f1ff'], orn: { cls: 'pulse', parts: [P(circle(454, 54, 30), '#d9304a'), P(oval(444, 43, 9, 6), '#ffffff', { a: 0.45, r: [-30, 444, 43] }), P(box(446, 14, 16, 9), '#e6c56a'), P('M454 14v-7', '', { s: '#e6c56a', w: 3 })] },
      hat: { t: [51, 12, 14], parts: [P('M-30 8Q-22-32 16-34Q38-35 40-20Q22-18 28 6Z', '#d9304a'), P(box(-36, 2, 72, 13), '#ffffff'), P(circle(41, -20, 8.5), '#ffffff')] },
      lights: ['#ff4d6a', '#3fd070', '#ffe08a', '#4fa8ff', '#ffffff'], fx: null },
    newyear: { g: ['#fff4cf', '#ffe08a'], orn: { cls: 'twinkle', parts: [P(STAR, '#ffe08a'), P(circle(436, 34, 3), '#ffffff'), P(circle(474, 70, 3), '#ffffff'), P(circle(470, 32, 2.5), '#ffd27a')] },
      hat: { t: [51, 12, -8], parts: [P('M-16 8L2-40 20 8z', '#ffe08a'), P('M-9 -8h22M-12 0h28', '', { s: '#d9304a', w: 3 }), P(circle(2, -42, 5), '#ffffff')] },
      lights: ['#ffe08a', '#ffffff', '#ffcf66'], fx: { n: 0, kind: 'fire', cols: ['#ffe08a', '#ffffff', '#ff8ad8', '#7ef0ec'] } },
    valentine: { g: ['#ffe1ec', '#ffb3cc'], orn: { cls: 'pulse', parts: [P('M454 76C428 58 424 40 436 32c9-6 16-1 18 6 2-7 9-12 18-6 12 8 8 26-18 44z', '#ff5a8a')] },
      hat: { t: [51, 8, 0], parts: [P('M0 -4C-14 -14 -16 -26 -9 -30c5-3 8 0 9 3 1-3 5-6 9-3 7 4 5 16-9 26z', '#ff5a8a')] },
      lights: ['#ff5a8a', '#ffb3cc', '#ffffff'], fx: { n: 22, kind: 'heart', cols: ['#ff5a8a', '#ffb3cc', '#ff8aa8'] } },
    patrick: { g: ['#e6ffe9', '#8ff0a8'], orn: { cls: 'sway', parts: [P(circle(446, 40, 11), '#3fd070'), P(circle(462, 40, 11), '#3fd070'), P(circle(446, 56, 11), '#3fd070'), P(circle(462, 56, 11), '#3fd070'), P('M454 56q-2 18-8 24', '', { s: '#2aa850', w: 4 })] },
      hat: { t: [51, 10, 0], parts: [P(box(-20, -8, 40, 9), '#2aa850'), P(box(-13, -34, 26, 28), '#2aa850'), P(box(-13, -14, 26, 6), '#0e3a1a')] },
      lights: null, fx: { n: 26, kind: 'clover', cols: ['#3fd070', '#8ff0a8', '#2aa850'] } },
    easter: { g: ['#ffffff', '#ffe0f2'], orn: { cls: '', parts: [P(oval(454, 52, 26, 33), '#8ad8ff'), P('M430 44q12 -8 24 0t24 0', '', { s: '#ff8ad8', w: 6 }), P('M429 58q12 -8 25 0t25 0', '', { s: '#ffe08a', w: 6 }), P(circle(446, 72, 3.5), '#ffffff'), P(circle(462, 72, 3.5), '#ffffff')] },
      hat: { t: [51, 12, 0], parts: [P(oval(-12, -26, 7, 22), '#ffffff', { r: [-14, -12, -26] }), P(oval(12, -26, 7, 22), '#ffffff', { r: [14, 12, -26] }), P(oval(-12, -26, 3, 15), '#ffb3dc', { r: [-14, -12, -26] }), P(oval(12, -26, 3, 15), '#ffb3dc', { r: [14, 12, -26] })] },
      lights: null, fx: { n: 16, kind: 'egg', cols: ['#8ad8ff', '#ff8ad8', '#ffe08a', '#9affb3'] } },
    july4: { g: ['#ffffff', '#dbe6ff'], orn: { cls: 'pulse', parts: [P(circle(454, 50, 31), '#1d3f8f'), P('M454 24l6.5 18.5H480l-15.5 11.5 6 19-16.5-12-16.5 12 6-19L428 42.5h19.5z', '#ffffff')] },
      hat: null, lights: ['#ff4d6a', '#ffffff', '#4f7bff'], fx: { n: 0, kind: 'fire', cols: ['#ff4d6a', '#ffffff', '#4f7bff'] } },
    halloween: { g: ['#ffe3c2', '#ffb15c'], orn: { cls: 'flick', parts: [P(circle(454, 52, 33), '#ff8a1f'), P('M454 17q6-8 12-4', '', { s: '#3b8a2a', w: 5 }), P('M436 40l9 10h-18zM472 40l9 10h-18z', '#2a1200'), P('M432 62q22 22 44 0l-6 -4 -5 6 -5 -6 -5 6 -5 -6z', '#2a1200')] },
      hat: { t: [51, 10, 0], parts: [P('M-22 4L0-46 22 4z', '#5b2a99'), P(box(-28, 0, 56, 8), '#3a1a66'), P(box(-6, -12, 12, 9), '#ffb15c')] },
      lights: ['#ff8a1f', '#9a5cff', '#ff8a1f', '#3fd070'], fx: { n: 8, kind: 'bat', cols: ['#120820'] } },
    thanks: { g: ['#ffe9c9', '#ffbf6b'], orn: { cls: 'sway', parts: [P('M454 22c20 6 26 24 18 40-4 8-12 12-18 14-6-2-14-6-18-14-8-16-2-34 18-40z', '#e08a1f'), P('M454 76V38M454 62l-10-10M454 54l10-10', '', { s: '#8a3a0a', w: 3 })] },
      hat: null, lights: null, fx: { n: 22, kind: 'leaf', cols: ['#e08a1f', '#c85a14', '#f2b84a', '#8a3a0a'] } }
  };
  function look(h) { return LOOK[h] || null; }

  // The styles live here (not in styles.css) so the website pages can use the same file.
  var CSS = 
    '/* ---------- Seasonal logo (holidays; see seasonal.js) ---------- */\n' +
    '.logo-svg[data-seasonal] { overflow: visible; }\n' +
    '.seasonal-orn, .seasonal-hat { pointer-events: none; }\n' +
    '.seasonal-orn.s-pulse { animation: s-pulse 2.4s ease-in-out infinite; transform-box: fill-box; transform-origin: center; }\n' +
    '.seasonal-orn.s-flick { animation: s-flick 1.6s ease-in-out infinite; transform-box: fill-box; transform-origin: center; }\n' +
    '.seasonal-orn.s-twinkle { animation: s-twinkle 1.8s ease-in-out infinite; transform-box: fill-box; transform-origin: center; }\n' +
    '.seasonal-orn.s-sway { animation: s-sway 3s ease-in-out infinite; transform-box: fill-box; transform-origin: 50% 0; }\n' +
    '@keyframes s-pulse { 0%, 100% { transform: scale(1); } 50% { transform: scale(1.07); } }\n' +
    '@keyframes s-flick { 0%, 100% { opacity: 1; } 45% { opacity: .82; } 55% { opacity: 1; } }\n' +
    '@keyframes s-twinkle { 0%, 100% { opacity: 1; transform: scale(1); } 50% { opacity: .65; transform: scale(.93); } }\n' +
    '@keyframes s-sway { 0%, 100% { transform: rotate(-4deg); } 50% { transform: rotate(4deg); } }\n' +
    '.seasonal-fx { position: absolute; left: 0; top: 0; width: 100%; pointer-events: none; z-index: -1; }\n' +
    '.seasonal-lights { position: absolute; left: 0; right: 0; bottom: -4px; height: 10px; display: flex; justify-content: space-around; pointer-events: none; }\n' +
    '.seasonal-lights i { width: 6px; height: 8px; border-radius: 50% 50% 55% 55%; animation: s-bulb 1.8s ease-in-out infinite; }\n' +
    '.seasonal-lights.still i { animation: none; }\n' +
    '@keyframes s-bulb { 0%, 100% { opacity: 1; } 50% { opacity: .45; } }\n' +
    '@media (prefers-reduced-motion: reduce) {\n' +
    '  .seasonal-orn { animation: none !important; }\n' +
    '  .seasonal-lights i { animation: none; }\n' +
    '}\n' +
    'html.tv .seasonal-orn, .tv .seasonal-orn { animation: none !important; }\n' +
    '\n' +
    'html.tv.menu-side .seasonal-lights { display: none; } /* the left-side menu has no bottom edge to hang them on */\n';
  function addCss() {
    if (document.getElementById('seasonal-css') || !document.head) return;
    var st = document.createElement('style'); st.id = 'seasonal-css'; st.appendChild(document.createTextNode(CSS)); document.head.appendChild(st);
  }

  // ---------- drawing it on the logos (the page) ----------
  function svgEl(name, attrs) {
    var e = document.createElementNS(NS, name);
    for (var k in attrs) e.setAttribute(k, attrs[k]);
    return e;
  }
  function partEl(p) {
    var e = svgEl('path', { d: p.d, fill: p.f || 'none', stroke: p.s || 'none' });
    if (p.s) { e.setAttribute('stroke-width', p.w || 3); e.setAttribute('stroke-linecap', 'round'); }
    if (p.a != null) e.setAttribute('opacity', p.a);
    if (p.r) e.setAttribute('transform', 'rotate(' + p.r[0] + ' ' + p.r[1] + ' ' + p.r[2] + ')');
    return e;
  }
  var gradN = 0;
  function dress(svg, h) {
    var L = look(h);
    clean(svg);
    if (!L || !svg) return;
    svg.setAttribute('data-seasonal', h);
    svg.style.overflow = 'visible';
    var id = 'seasonalg' + (++gradN);
    var defs = svgEl('defs', {});
    var g = svgEl('linearGradient', { id: id, x1: '0', x2: '1', y1: '0', y2: '0' });
    g.appendChild(svgEl('stop', { offset: '0', 'stop-color': L.g[0] }));
    g.appendChild(svgEl('stop', { offset: '1', 'stop-color': L.g[1] }));
    defs.appendChild(g);
    defs.setAttribute('data-seasonal-part', '1');
    svg.insertBefore(defs, svg.firstChild);
    svg.setAttribute('data-seasonal-stroke', svg.getAttribute('stroke') || '');
    svg.setAttribute('stroke', 'url(#' + id + ')');
    var og = svgEl('g', { 'class': 'seasonal-orn' + (L.orn.cls && !still ? ' s-' + L.orn.cls : ''), 'data-seasonal-part': '1', stroke: 'none' });
    L.orn.parts.forEach(function (p) { og.appendChild(partEl(p)); });
    svg.appendChild(og);
    if (L.hat) {
      var hg = svgEl('g', { 'class': 'seasonal-hat', 'data-seasonal-part': '1', stroke: 'none', transform: 'translate(' + L.hat.t[0] + ' ' + L.hat.t[1] + ') rotate(' + L.hat.t[2] + ')' });
      L.hat.parts.forEach(function (p) { hg.appendChild(partEl(p)); });
      svg.appendChild(hg);
    }
  }
  function clean(svg) {
    if (!svg || !svg.getAttribute) return;
    var old = svg.querySelectorAll('[data-seasonal-part]');
    for (var i = 0; i < old.length; i++) old[i].parentNode.removeChild(old[i]);
    if (svg.hasAttribute('data-seasonal-stroke')) { svg.setAttribute('stroke', svg.getAttribute('data-seasonal-stroke')); svg.removeAttribute('data-seasonal-stroke'); }
    svg.removeAttribute('data-seasonal');
    svg.style.overflow = '';
  }

  // ---------- the top bar's light animation: string lights, and falling snow, hearts, leaves and so on ----------
  var fxRaf = 0, fxCanvas = null, fxParts = [], fxBursts = [], fxResize = null;
  function stopFx() {
    if (fxRaf) { (window.cancelAnimationFrame || clearTimeout)(fxRaf); fxRaf = 0; }
    if (fxCanvas && fxCanvas.parentNode) fxCanvas.parentNode.removeChild(fxCanvas);
    fxCanvas = null; fxParts = []; fxBursts = [];
    var l = document.querySelector('.seasonal-lights');
    if (l && l.parentNode) l.parentNode.removeChild(l);
    var ps = document.querySelectorAll('[data-seasonal-pos]');
    for (var i = 0; i < ps.length; i++) { ps[i].style.position = ''; ps[i].style.isolation = ''; ps[i].removeAttribute('data-seasonal-pos'); }
  }
  function spawn(f, w, h, first) {
    var p = { x: Math.random() * w, y: first ? Math.random() * h : -12, r: Math.random() * 3 + 2.5, c: f.cols[Math.floor(Math.random() * f.cols.length)], vy: Math.random() * 0.5 + 0.3, vx: (Math.random() - 0.5) * 0.4, a: Math.random() * 6, va: (Math.random() - 0.5) * 0.05, ph: Math.random() * 6 };
    if (f.kind === 'heart' || f.kind === 'egg') { p.y = first ? Math.random() * h : h + 12; p.vy = -(Math.random() * 0.4 + 0.2); }
    if (f.kind === 'bat') { p.x = first ? Math.random() * w : -30; p.y = Math.random() * h * 0.7 + 6; p.vx = Math.random() * 1 + 0.6; p.vy = 0; p.r = Math.random() * 3 + 6; }
    return p;
  }
  function drawPart(ctx, f, p, t) {
    ctx.save(); ctx.translate(p.x, p.y); ctx.fillStyle = p.c; var s;
    if (f.kind === 'snow') { ctx.globalAlpha = 0.85; ctx.beginPath(); ctx.arc(0, 0, p.r * 0.5, 0, 7); ctx.fill(); }
    else if (f.kind === 'heart') { ctx.rotate(Math.sin(t / 700 + p.ph) * 0.4); s = p.r * 1.4; ctx.globalAlpha = 0.8; ctx.beginPath(); ctx.moveTo(0, s * 0.35); ctx.bezierCurveTo(-s, -s * 0.4, -s * 0.4, -s, 0, -s * 0.35); ctx.bezierCurveTo(s * 0.4, -s, s, -s * 0.4, 0, s * 0.35); ctx.fill(); }
    else if (f.kind === 'clover') { ctx.rotate(p.a); ctx.globalAlpha = 0.8; s = p.r * 0.9; for (var i = 0; i < 4; i++) { ctx.rotate(Math.PI / 2); ctx.beginPath(); ctx.arc(s * 0.55, 0, s * 0.55, 0, 7); ctx.fill(); } }
    else if (f.kind === 'leaf') { ctx.rotate(p.a); ctx.globalAlpha = 0.85; s = p.r * 1.6; ctx.beginPath(); ctx.moveTo(0, -s); ctx.quadraticCurveTo(s * 0.9, -s * 0.2, 0, s); ctx.quadraticCurveTo(-s * 0.9, -s * 0.2, 0, -s); ctx.fill(); }
    else if (f.kind === 'egg') { ctx.rotate(Math.sin(t / 800 + p.ph) * 0.3); ctx.globalAlpha = 0.85; ctx.beginPath(); ctx.ellipse ? ctx.ellipse(0, 0, p.r * 0.8, p.r * 1.1, 0, 0, 7) : ctx.arc(0, 0, p.r, 0, 7); ctx.fill(); ctx.fillStyle = 'rgba(255,255,255,.7)'; ctx.fillRect(-p.r * 0.8, -1, p.r * 1.6, 2); }
    else if (f.kind === 'bat') {
      var fl = Math.sin(t / 90 + p.ph) * 0.6; ctx.globalAlpha = 0.9; ctx.beginPath(); ctx.arc(0, 0, p.r * 0.3, 0, 7); ctx.fill();
      for (var sd = -1; sd <= 1; sd += 2) { ctx.save(); ctx.scale(sd, 1); ctx.rotate(-fl); ctx.beginPath(); ctx.moveTo(0, 0); ctx.quadraticCurveTo(p.r * 0.6, -p.r * 0.7, p.r * 1.3, -p.r * 0.2); ctx.quadraticCurveTo(p.r * 1.0, 0, p.r * 0.8, p.r * 0.2); ctx.quadraticCurveTo(p.r * 0.5, 0, p.r * 0.3, p.r * 0.3); ctx.fill(); ctx.restore(); }
    }
    ctx.restore();
  }
  // The bar the lights hang from: the app's top bar, or on a website page the header that holds the logo (none for a logo inside a card).
  function anchorBar() {
    var n = document.getElementById('nav');
    if (n) return n;
    var lg = document.querySelector('svg[viewBox="0 -6 776 112"]');
    var bar = lg && lg.closest ? lg.closest('header, nav, .top, .bar, .nav-pill') : null;
    return bar && bar.clientWidth >= 300 ? bar : null;
  }
  function startFx(h) {
    stopFx();
    var L = look(h), nav = anchorBar();
    if (!L || !nav) return;
    if (nav.id !== 'nav' && window.getComputedStyle(nav).position === 'static') { nav.style.position = 'relative'; nav.style.isolation = 'isolate'; nav.setAttribute('data-seasonal-pos', '1'); }
    if (L.lights) { // a TV gets the lights too, standing still
      var row = document.createElement('div');
      row.className = 'seasonal-lights' + (reduced ? ' still' : ''); // blinks on a TV too: it is only a cheap fade
      row.setAttribute('aria-hidden', 'true');
      var html = '';
      for (var i = 0; i < 18; i++) { var c = L.lights[i % L.lights.length]; html += '<i style="background:' + c + ';box-shadow:0 0 6px ' + c + ';animation-delay:' + ((i % 5) * 0.3) + 's"></i>'; }
      row.innerHTML = html;
      nav.appendChild(row);
    }
    if (!L.fx || tv || L.fx.kind === 'fire' && still) return; // a TV box gets no moving particles
    var cv = document.createElement('canvas');
    cv.className = 'seasonal-fx'; cv.setAttribute('aria-hidden', 'true');
    nav.appendChild(cv); fxCanvas = cv;
    var ctx = cv.getContext && cv.getContext('2d');
    if (!ctx) { stopFx(); return; }
    var f = L.fx, w = 0, hgt = 0, last = 0, nextB = 0;
    function fit() {
      w = cv.width = nav.clientWidth; hgt = cv.height = Math.min(120, Math.round(nav.clientHeight * 1.6));
      fxParts = []; var n = f.n; for (var k = 0; k < n; k++) fxParts.push(spawn(f, w, hgt, true));
    }
    fit();
    if (still) { ctx.clearRect(0, 0, w, hgt); fxParts.forEach(function (p) { drawPart(ctx, f, p, 0); }); if (!w) window.addEventListener('resize', function () { if (fxCanvas) { fit(); ctx.clearRect(0, 0, w, hgt); fxParts.forEach(function (p) { drawPart(ctx, f, p, 0); }); } }); return; }
    function loop(t) {
      if (!fxCanvas) return;
      fxRaf = (window.requestAnimationFrame || function (fn) { return setTimeout(function () { fn(Date.now()); }, 33); })(loop);
      if (t - last < 40 || document.hidden) return; // about 25 frames a second, and nothing while the tab is hidden
      if (nav.clientWidth !== w) fit(); // the bar is hidden until sign-in, so it is measured again once it shows
      last = t; ctx.clearRect(0, 0, w, hgt);
      for (var i = 0; i < fxParts.length; i++) {
        var p = fxParts[i];
        p.a += p.va; p.x += p.vx + (f.kind === 'snow' || f.kind === 'leaf' ? Math.sin(t / 900 + p.ph) * 0.4 : 0); p.y += p.vy;
        if (f.kind === 'bat') { p.y += Math.sin(t / 400 + p.ph) * 0.8; if (p.x > w + 30) fxParts[i] = spawn(f, w, hgt, false); }
        else if (p.vy > 0 && p.y > hgt + 12) fxParts[i] = spawn(f, w, hgt, false);
        else if (p.vy < 0 && p.y < -12) fxParts[i] = spawn(f, w, hgt, false);
        drawPart(ctx, f, fxParts[i], t);
      }
      if (f.kind === 'fire') {
        if (t > nextB) { nextB = t + 900 + Math.random() * 1000; var bx = w * (0.1 + Math.random() * 0.8), by = hgt * (0.2 + Math.random() * 0.4), bc = f.cols[Math.floor(Math.random() * f.cols.length)], pts = []; for (var q = 0; q < 26; q++) pts.push({ a: q / 26 * 6.283, s: Math.random() * 1.6 + 0.9 }); fxBursts.push({ x: bx, y: by, c: bc, t0: t, pts: pts }); }
        fxBursts = fxBursts.filter(function (b) { return t - b.t0 < 1400; });
        fxBursts.forEach(function (b) { var k = (t - b.t0) / 1400; ctx.globalAlpha = Math.max(0, 1 - k); ctx.fillStyle = b.c; b.pts.forEach(function (pt) { var d = pt.s * 22 * Math.sqrt(k); ctx.beginPath(); ctx.arc(b.x + Math.cos(pt.a) * d, b.y + Math.sin(pt.a) * d + k * k * 12, 1.6, 0, 7); ctx.fill(); }); ctx.globalAlpha = 1; });
      }
    }
    fxRaf = (window.requestAnimationFrame || function (fn) { return setTimeout(function () { fn(Date.now()); }, 33); })(loop);
    if (!fxResize) { fxResize = function () { if (fxCanvas) fit(); }; window.addEventListener('resize', fxResize); }
  }

  // Puts the right look on every logo on the page (or takes it off). Safe to call again at any time.
  function apply() {
    var h = current();
    addCss();
    var logos = document.querySelectorAll('svg.logo-svg, svg[viewBox="0 -6 776 112"]');
    for (var i = 0; i < logos.length; i++) dress(logos[i], h);
    startFx(h);
    document.documentElement.setAttribute('data-seasonal', h || '');
    return h;
  }

  window.AuroraSeasonal = { holidayFor: holidayFor, current: current, look: look, apply: apply, NAMES: NAMES, LIST: LIST, still: still };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', apply); else apply();
})();
