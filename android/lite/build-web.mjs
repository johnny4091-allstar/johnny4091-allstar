// Builds the web app for Aurora Lite: the same app, rewritten for older Android System WebViews (Chrome 60 and up),
// with a few polyfills, a plainer look and a still opening screen. Run: node build-web.mjs   (needs esbuild: npm install in this folder)
import { build, transform } from 'esbuild';
import postcss from 'postcss';
import { cpSync, rmSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const src = join(here, '..', '..', 'aurora');
// LITE5=1: the build for the original Fire TV Stick (Android 5.1, an engine about Chrome 51), written to web5.
const lite5 = process.env.LITE5 === '1';
const out = join(here, lite5 ? 'web5' : 'web');
const target = lite5 ? 'chrome51' : 'chrome60';

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
cpSync(src, out, { recursive: true, filter: (p) => !/README\.md$/.test(p) });

const must = (cond, what) => { if (!cond) { console.error('Lite build: ' + what); process.exit(1); } };

// Scripts: rewritten for the older engine and made smaller.
for (const f of ['app.js', 'splash.js', 'seasonal.js', 'tour-config.js']) {
  let code = readFileSync(join(src, f), 'utf8');
  if (f === 'splash.js') {
    // The opening screen is drawn still on Lite (it is a heavy animation for an old TV stick).
    const before = code;
    code = code.replace(/var still = !!\(window\.matchMedia[^;]*;/, 'var still = true;');
    must(code !== before, "splash.js no longer has the 'var still' line this build changes");
  }
  const r = await transform(code, { loader: 'js', target, minify: true, legalComments: 'none' });
  writeFileSync(join(out, f), r.code);
}

// Styles: modern shortcuts (like "inset") rewritten, then the Lite look added at the end.
// Old WebViews (before Chrome 84) ignore "gap" on flex rows, so spacing between buttons and chips vanishes. For every rule that is a flex box
// with a gap, add the same spacing as margins, switched on only when lite.js finds the engine can't do it (html.nogap).
function flexGapFallback(source) {
  const root = postcss.parse(source);
  const info = new Map(); // selector -> { flex, col, wrap }
  root.walkRules((rule) => {
    const f = { flex: false, col: false, wrap: false };
    rule.walkDecls((d) => {
      const p = d.prop.toLowerCase(), v = d.value.toLowerCase();
      if (p === 'display' && /^(inline-)?flex\b/.test(v)) f.flex = true;
      if (p === 'flex-direction' && v.startsWith('column')) f.col = true;
      if (p === 'flex-wrap' && v.startsWith('wrap')) f.wrap = true;
      if (p === 'flex-flow') { if (/column/.test(v)) f.col = true; if (/\bwrap\b/.test(v)) f.wrap = true; }
    });
    for (const sel of rule.selectors) {
      const cur = info.get(sel) || { flex: false, col: false, wrap: false };
      info.set(sel, { flex: cur.flex || f.flex, col: cur.col || f.col, wrap: cur.wrap || f.wrap });
    }
  });
  const scope = (sel) => {
    if (sel.includes('::') || /^(\*|body)\b/.test(sel)) return null;
    if (/^html\b/.test(sel)) return sel.replace(/^html/, 'html.nogap');
    if (/^:root\b/.test(sel)) return sel.replace(/^:root/, 'html.nogap');
    return 'html.nogap ' + sel;
  };
  const out = postcss.root();
  const wrapChain = (rule, made) => { // the same @media / @supports around the new rule
    let node = made;
    for (let p = rule.parent; p && p.type === 'atrule'; p = p.parent) node = postcss.atRule({ name: p.name, params: p.params }).append(node);
    out.append(node);
  };
  let count = 0;
  root.walkRules((rule) => {
    let row, col;
    rule.walkDecls((d) => {
      const p = d.prop.toLowerCase(), parts = d.value.trim().split(/\s+(?![^(]*\))/);
      if (p === 'gap' || p === 'grid-gap') { row = parts[0]; col = parts[1] || parts[0]; }
      else if (p === 'row-gap') row = d.value.trim();
      else if (p === 'column-gap') col = d.value.trim();
    });
    if (row === undefined && col === undefined) return;
    const zero = (v) => v === undefined || /^0(px|rem|em)?$/.test(v) || v === 'normal';
    for (const sel of rule.selectors) {
      const f = info.get(sel), target = scope(sel);
      if (!f || !f.flex || !target) continue;
      let made;
      if (f.col) { if (zero(row)) continue; made = postcss.rule({ selector: target + ' > * + *' }).append({ prop: 'margin-top', value: row }); }
      else if (f.wrap) {
        made = postcss.rule({ selector: target + ' > *' });
        if (!zero(col)) made.append({ prop: 'margin-right', value: col });
        if (!zero(row)) made.append({ prop: 'margin-bottom', value: row });
        if (!made.nodes || !made.nodes.length) continue;
      } else { if (zero(col)) continue; made = postcss.rule({ selector: target + ' > * + *' }).append({ prop: 'margin-left', value: col }); }
      wrapChain(rule, made); count++;
    }
  });
  console.log('Lite: ' + count + ' flex gaps get a margin fallback for old WebViews');
  return source + '\n/* flex gap fallback (Chrome before 84) */\n' + out.toString();
}
const css = flexGapFallback(readFileSync(join(src, 'styles.css'), 'utf8')) + '\n' + readFileSync(join(here, 'lite.css'), 'utf8');
writeFileSync(join(out, 'styles.css'), (await transform(css, { loader: 'css', target, minify: true })).code);

// The page: polyfills first, then everything else as before.
copyPolyfill();
function copyPolyfill() { writeFileSync(join(out, 'lite.js'), (lite5 ? readFileSync(join(here, 'lite5.js'), 'utf8') + '\n' : '') + readFileSync(join(here, 'lite.js'), 'utf8')); }
let html = readFileSync(join(src, 'index.html'), 'utf8');
const before = html;
html = html.replace('<script src="splash.js"></script>', '<script src="lite.js"></script>\n  <script src="splash.js"></script>');
must(html !== before, 'index.html no longer loads splash.js the way this build expects');
writeFileSync(join(out, 'index.html'), html);
console.log('Lite web app written to ' + out);
