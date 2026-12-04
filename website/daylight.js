/* Aurora website: remembers the light (Daylight) or dark look on this device. Light is the default. Shared with the reseller panel. */
(function () {
  var h = document.documentElement, t = 'day';
  try { if (/[?&]embed=1/.test(location.search)) h.className += ' embed'; } catch (e) { /* shown normally */ }
  try { t = localStorage.getItem('aurora.theme') || localStorage.getItem('aurora.resTheme') || 'day'; } catch (e) { /* private window */ }
  if (/(?:^|\s)embed(?:\s|$)/.test(h.className)) t = 'dark'; // inside the Admin page the tools look like the app (dark)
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
