/* Aurora Lite 5: the original Fire TV Stick (Android 5.1). Its browser engine is about Chrome 50, so on top of what Lite fills in (lite.js, added after this file) it needs more. Runs first. */
(function () {
  'use strict';
  window.AURORA_LITE5 = true;
  // If the engine still can't run the app, say so on the screen instead of leaving it black (the reason is shown for support).
  window.addEventListener('error', function (e) {
    if (window.__auroraLite5Shown || document.getElementById('app-ready')) return;
    window.__auroraLite5Shown = true;
    setTimeout(function () {
      if (document.querySelector('[data-booted]') || document.getElementById('nav')) return;
      var d = document.createElement('div');
      d.style.cssText = 'position:fixed;inset:0;z-index:99999;background:#0b0d14;color:#fff;font:20px sans-serif;padding:8%;box-sizing:border-box';
      d.textContent = "Aurora can't start on this device's browser yet. " + (e && e.message ? '(' + e.message + ')' : '');
      document.body.appendChild(d);
    }, 6000);
  });
  var O = Object, S = String.prototype, A = Array.prototype;
  function def(obj, name, fn) { if (!obj[name]) { try { O.defineProperty(obj, name, { value: fn, writable: true, configurable: true }); } catch (e) { obj[name] = fn; } } }
  def(O, 'values', function (o) { return O.keys(o).map(function (k) { return o[k]; }); });
  def(O, 'entries', function (o) { return O.keys(o).map(function (k) { return [k, o[k]]; }); });
  def(O, 'getOwnPropertyDescriptors', function (o) { var r = {}; O.getOwnPropertyNames(o).forEach(function (k) { r[k] = O.getOwnPropertyDescriptor(o, k); }); return r; });
  def(S, 'padStart', function (n, p) { var s = String(this); p = p === undefined ? ' ' : String(p); while (s.length < n && p) s = p.slice(0, n - s.length) + s; return s; });
  def(S, 'padEnd', function (n, p) { var s = String(this); p = p === undefined ? ' ' : String(p); while (s.length < n && p) s = s + p.slice(0, n - s.length); return s; });
  def(A, 'find', function (fn, t) { for (var i = 0; i < this.length; i++) if (fn.call(t, this[i], i, this)) return this[i]; });
  def(A, 'findIndex', function (fn, t) { for (var i = 0; i < this.length; i++) if (fn.call(t, this[i], i, this)) return i; return -1; });
  if (window.Promise && !Promise.prototype.finally) {
    Promise.prototype.finally = function (f) { var P = this.constructor || Promise; return this.then(function (v) { return P.resolve(f()).then(function () { return v; }); }, function (e) { return P.resolve(f()).then(function () { throw e; }); }); };
  }
  // Observers the app asks for: where missing, the pieces that use them simply load straight away.
  if (!window.IntersectionObserver) {
    window.IntersectionObserver = function (cb) { this.observe = function (el) { setTimeout(function () { cb([{ target: el, isIntersecting: true, intersectionRatio: 1 }], this); }.bind(this), 0); }; this.unobserve = this.disconnect = function () {}; };
  }
  if (!window.ResizeObserver) { window.ResizeObserver = function () { this.observe = this.unobserve = this.disconnect = function () {}; }; }
  if (!window.requestIdleCallback) { window.requestIdleCallback = function (fn) { return setTimeout(function () { fn({ didTimeout: false, timeRemaining: function () { return 10; } }); }, 50); }; window.cancelIdleCallback = clearTimeout; }
  if (window.Element && !Element.prototype.matches) Element.prototype.matches = Element.prototype.webkitMatchesSelector || Element.prototype.msMatchesSelector;
  if (!window.CSS) window.CSS = { supports: function () { return false; } };
  // Chrome 50 has no CSS grid (Chrome 57): the stylesheet's own fallbacks apply through this class.
  document.documentElement.className += ' lite5';
})();
