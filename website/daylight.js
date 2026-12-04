/* Aurora website: remembers the light (Daylight) or dark look on this device. Light is the default. Shared with the reseller panel. */
(function () {
  var h = document.documentElement, t = 'day';
  try { t = localStorage.getItem('aurora.theme') || localStorage.getItem('aurora.resTheme') || 'day'; } catch (e) { /* private window */ }
  // Pages opened from the admin page use the dark look, like the app.
  try { if (/[?&]from=admin/.test(location.search)) sessionStorage.setItem('aurora.fromAdmin', '1'); if (sessionStorage.getItem('aurora.fromAdmin')) t = 'dark'; } catch (e) { /* normal look */ }
  h.setAttribute('data-theme', t === 'dark' ? 'dark' : 'day');
  function meta() { var m = document.querySelector('meta[name="theme-color"]'); if (m) m.setAttribute('content', h.getAttribute('data-theme') === 'dark' ? '#070c1c' : '#f2f6ff'); }
  document.addEventListener('DOMContentLoaded', function () {
    meta();
    var b = document.createElement('button'); b.type = 'button'; b.className = 'daybtn';
    function paint() { b.textContent = h.getAttribute('data-theme') === 'dark' ? 'Light mode' : 'Dark mode'; b.title = 'Switch between the light and dark look'; }
    b.addEventListener('click', function () {
      var dark = h.getAttribute('data-theme') !== 'dark'; h.setAttribute('data-theme', dark ? 'dark' : 'day');
      try { localStorage.setItem('aurora.theme', dark ? 'dark' : 'day'); localStorage.setItem('aurora.resTheme', dark ? 'dark' : 'day'); } catch (e) { /* private window */ }
      paint(); meta();
    });
    paint(); document.body.appendChild(b);
  });
})();
