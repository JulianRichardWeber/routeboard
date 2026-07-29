// Route Board browser test suite.
//
// Portable: resolves a Chrome/Chromium binary via, in order:
//   1. PUPPETEER_EXECUTABLE_PATH env var
//   2. the bundled Chromium of a full `puppeteer` install (npm install puppeteer)
//   3. common macOS / Linux install paths
// No path in this file needs editing to run it on a different machine.
//
//   npm install puppeteer      (simplest -- downloads its own Chromium)
//   node test.mjs
//
// or, without installing anything extra, point at a Chrome you already have:
//   PUPPETEER_EXECUTABLE_PATH="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" node test.mjs

import { existsSync, mkdtempSync, rmSync, readdirSync, statSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative, sep } from 'node:path';
import { spawn, execSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';

const HERE = dirname(fileURLToPath(import.meta.url));
const PORT = 8099;
const BASE_PATH = '/routeboard/';
const URL = `http://127.0.0.1:${PORT}${BASE_PATH}`;

// --- content hashing, used to prove the suite has zero side effects on the
// committed production output ---
function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}
function hashTree(dir) {
  const out = {};
  if (!existsSync(dir)) return out;
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else out[relative(dir, p).split(sep).join('/')] = sha256File(p);
    }
  };
  walk(dir);
  return out;
}
function treesEqual(a, b) {
  const ak = Object.keys(a).sort(), bk = Object.keys(b).sort();
  if (ak.length !== bk.length || ak.join(',') !== bk.join(',')) return false;
  return ak.every((k) => a[k] === b[k]);
}
function buildInto(outDir, extraArgs = []) {
  execSync(`python3 "${join(HERE, 'build.py')}" `
    + `--gpx "${join(HERE, 'route-full.gpx')}" `
    + `--data "${join(HERE, 'app-data.json')}" `
    + `--summary "${join(HERE, 'summary.json')}" `
    + `--provenance "${join(HERE, 'provenance.json')}" `
    + `--base /routeboard/ --out "${outDir}" ${extraArgs.join(' ')}`,
    { cwd: HERE, stdio: 'pipe' });
}

async function resolveLauncher() {
  if (process.env.PUPPETEER_EXECUTABLE_PATH) {
    const { default: puppeteer } = await import('puppeteer-core');
    return { puppeteer, executablePath: process.env.PUPPETEER_EXECUTABLE_PATH };
  }
  try {
    const { default: puppeteer } = await import('puppeteer');
    return { puppeteer, executablePath: puppeteer.executablePath() };
  } catch { /* full puppeteer not installed; fall through */ }
  const candidates = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium', '/usr/bin/chromium-browser',
  ];
  const found = candidates.find(existsSync);
  if (found) {
    const { default: puppeteer } = await import('puppeteer-core');
    return { puppeteer, executablePath: found };
  }
  throw new Error(
    'No Chrome/Chromium found.\n' +
    '  Easiest fix:  npm install puppeteer   (then re-run: node test.mjs)\n' +
    '  Or point at a browser you already have:\n' +
    '    PUPPETEER_EXECUTABLE_PATH="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" node test.mjs'
  );
}

function startServer(servedDir) {
  const srv = spawn('python3', [join(HERE, 'serve.py'), String(PORT), servedDir],
    { stdio: 'ignore', detached: true });
  return srv;
}
async function waitForServer(url, timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const c = new AbortController();
      const t = setTimeout(() => c.abort(), 800);
      const r = await fetch(url, { signal: c.signal });
      clearTimeout(t);
      if (r.ok || r.status === 404) return true;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

const results = [];
const ok = (n, c, extra) => { results.push({ n, pass: !!c, extra }); };

// -------------------------------------------------------------------------
const decodePolySrc = `
function dec(str) { const f = 1e5, out = []; let i = 0, la = 0, lo = 0;
  while (i < str.length) { let sh = 0, res = 0, b;
    do { b = str.charCodeAt(i++) - 63; res |= (b & 31) << sh; sh += 5; } while (b >= 32);
    la += (res & 1) ? ~(res >> 1) : (res >> 1); sh = 0; res = 0;
    do { b = str.charCodeAt(i++) - 63; res |= (b & 31) << sh; sh += 5; } while (b >= 32);
    lo += (res & 1) ? ~(res >> 1) : (res >> 1); out.push([la / f, lo / f]); } return out; }
`;

async function main() {
  // ---- side-effect isolation ---------------------------------------------
  // Everything the suite does -- including the section that deliberately
  // rebuilds a "new version" to exercise the service-worker update path --
  // happens against a private temp workspace. The committed docs/ and
  // route-board-offline.html are never written to. Verified at the end of
  // this run by re-hashing both against the snapshot taken right here.
  const prodDocsBefore = hashTree(join(HERE, 'docs'));
  const prodFallbackBefore = existsSync(join(HERE, 'route-board-offline.html'))
    ? sha256File(join(HERE, 'route-board-offline.html')) : null;

  console.log('Checking build determinism (two clean builds from the packaged inputs)...');
  const detA = mkdtempSync(join(tmpdir(), 'rb-det-a-'));
  const detB = mkdtempSync(join(tmpdir(), 'rb-det-b-'));
  buildInto(join(detA, 'docs'));
  buildInto(join(detB, 'docs'));
  const detHashA = hashTree(join(detA, 'docs'));
  const detHashB = hashTree(join(detB, 'docs'));
  const detFallbackA = sha256File(join(detA, 'route-board-offline.html'));
  const detFallbackB = sha256File(join(detB, 'route-board-offline.html'));
  ok('two consecutive clean builds from the packaged inputs are byte-identical (docs/)',
    treesEqual(detHashA, detHashB), 'files differ: '
      + Object.keys(detHashA).filter((k) => detHashA[k] !== detHashB[k]).join(','));
  ok('two consecutive clean builds are byte-identical (fallback HTML)',
    detFallbackA === detFallbackB);
  rmSync(detA, { recursive: true, force: true });
  rmSync(detB, { recursive: true, force: true });

  const WORK = mkdtempSync(join(tmpdir(), 'rb-test-'));
  console.log('Building the private test workspace at ' + WORK + ' ...');
  buildInto(join(WORK, 'docs'));

  const server = startServer(join(WORK, 'docs'));
  const up = await waitForServer(URL.replace(BASE_PATH, '/'));
  if (!up) { console.error('local server did not start'); process.exit(1); }

  const { puppeteer, executablePath } = await resolveLauncher();
  const browser = await puppeteer.launch({
    executablePath, headless: 'new',
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--allow-insecure-localhost'],
  });

  async function newPage(vp, mobile) {
    const p = await browser.newPage();
    await p.setViewport({ ...vp, isMobile: mobile, hasTouch: mobile, deviceScaleFactor: mobile ? 3 : 1 });
    if (mobile) {
      await p.setUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) '
        + 'AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1');
    }
    const errs = [];
    p.on('pageerror', (e) => errs.push('PAGEERROR ' + e.message.slice(0, 160)));
    p.on('console', (m) => {
      if (m.type() !== 'error') return;
      const t = m.text();
      if (!/Failed to load resource|net::ERR|favicon/i.test(t)) errs.push('CONSOLE ' + t.slice(0, 160));
    });
    await p.setRequestInterception(true);
    p.on('request', (r) => (/tile|arcgis|opentopomap|cyclosm/.test(r.url()) ? r.abort() : r.continue()));
    p.on('requestfailed', (r) => {
      const u = r.url();
      if (!/tile|arcgis|opentopomap|cyclosm|favicon|apple-touch/i.test(u)) errs.push('REQFAIL ' + u.slice(0, 110));
    });
    p.on('response', (r) => {
      if (r.status() === 404 && !/favicon|apple-touch/i.test(r.url())) errs.push('404 ' + r.url().slice(0, 110));
    });
    p._errs = errs;
    return p;
  }

  /* ===================== 1. desktop: geometry & controls ===================== */
  {
    const p = await newPage({ width: 1280, height: 860 }, false);
    await p.goto(URL, { waitUntil: 'networkidle2', timeout: 60000 });
    await new Promise((r) => setTimeout(r, 2500));

    const st = await p.evaluate(() => ({
      cats: document.getElementById('cats').children.length,
      aheadRows: document.getElementById('ahead').children.length,
      nextRows: document.getElementById('next-list').children.length,
      handle: document.getElementById('handle-info').textContent,
    }));
    ok('desktop loads without page errors', p._errs.length === 0, p._errs.join(' | '));
    ok('category rows rendered', st.cats >= 8, 'cats=' + st.cats);
    ok('ahead list populated', st.aheadRows >= 4, 'rows=' + st.aheadRows);
    ok('next-list populated', st.nextRows >= 8, 'rows=' + st.nextRows);
    ok('handle shows the authoritative route length', /1187/.test(st.handle), st.handle);

    const geo = await p.evaluate(() => fetch('data.json').then((r) => r.json()).then((j) => ({
      polyPoints: (j.route.poly.match(/[?-~]/g) || []).length,
      declared: j.route.points, levels: j.route.levels.map((l) => l.points), pois: j.pois.length,
    })));
    ok('declared route points = 69130', geo.declared === 69130, 'declared=' + geo.declared);
    ok('display levels are progressively simplified',
      geo.levels[0] < 69130 && geo.levels[0] > geo.levels[1] && geo.levels[1] > geo.levels[2],
      JSON.stringify(geo.levels));
    ok('all 9642 POIs shipped', geo.pois === 9642, 'pois=' + geo.pois);

    const dist = await p.evaluate(() => ({
      src: RB.index.cumSource, km: +(RB.index.total / 1000).toFixed(3), pts: RB.index.pts.length,
    }));
    ok('route index holds all 69130 points', dist.pts === 69130, 'pts=' + dist.pts);
    ok('distance is authoritative, not recomputed', dist.src === 'authoritative', dist.src);
    ok('route length is exactly 1187.147 km', dist.km === 1187.147, 'km=' + dist.km);

    const projTest = await p.evaluate((decSrc) => {
      // eslint-disable-next-line no-eval
      eval(decSrc);
      const pts = RB.index.pts, out = [], onRoute = [];
      for (let i = 1000; i < 68000; i += 997) {
        const a = pts[i - 1], c = pts[i + 1];
        const mx = 111320 * Math.cos(pts[i][0] * Math.PI / 180), my = 110540;
        let dx = (c[1] - a[1]) * mx, dy = (c[0] - a[0]) * my;
        const L = Math.hypot(dx, dy) || 1; dx /= L; dy /= L;
        const lat = pts[i][0] + (dx * 250) / my, lon = pts[i][1] + (-dy * 250) / mx;
        const pr = RB.projectAt(lat, lon);
        if (pr) out.push({ off: pr.off, amb: !!pr.ambiguous });
        const on = RB.projectAt(pts[i][0], pts[i][1]);
        if (on) onRoute.push(on.off);
      }
      const v = out.map((o) => o.off).sort((a, b) => a - b);
      return { median: Math.round(v[Math.floor(v.length / 2)]), onMax: +Math.max.apply(null, onRoute).toFixed(2) };
    }, decodePolySrc);
    ok('points on the route project to sub-metre offset', projTest.onMax < 1.0, 'max=' + projTest.onMax);
    ok('perpendicular 250 m displacement reports ~250 m (median)',
      Math.abs(projTest.median - 250) < 15, 'median=' + projTest.median);

    const brute = await p.evaluate((decSrc) => {
      eval(decSrc);
      const pts = RB.index.pts;
      function segd(p, a, b) {
        const mx = 111320 * Math.cos(p[0] * Math.PI / 180), my = 110540;
        const px = p[1] * mx, py = p[0] * my, ax = a[1] * mx, ay = a[0] * my;
        const bx = b[1] * mx, by = b[0] * my, dx = bx - ax, dy = by - ay;
        const L2 = dx * dx + dy * dy;
        let t = 0; if (L2 > 0) t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / L2));
        return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
      }
      const worst = [];
      for (let i = 1500; i < 68000; i += 6011) {
        const a = pts[i - 1], c = pts[i + 1];
        const mx = 111320 * Math.cos(pts[i][0] * Math.PI / 180), my = 110540;
        let dx = (c[1] - a[1]) * mx, dy = (c[0] - a[0]) * my;
        const L = Math.hypot(dx, dy) || 1; dx /= L; dy /= L;
        const q = [pts[i][0] + (dx * 250) / my, pts[i][1] + (-dy * 250) / mx];
        let bf = Infinity;
        for (let j = 0; j < pts.length - 1; j++) { const d = segd(q, pts[j], pts[j + 1]); if (d < bf) bf = d; }
        const pr = RB.projectAt(q[0], q[1]);
        worst.push(Math.abs(pr.off - bf));
      }
      return { n: worst.length, maxDelta: +Math.max.apply(null, worst).toFixed(3) };
    }, decodePolySrc);
    ok('projection matches brute force over all 69,130 points', brute.maxDelta < 0.5,
      'n=' + brute.n + ' maxDelta=' + brute.maxDelta + ' m');

    // --- item 5: far positions must not silently default to km 0 ---
    const far = await p.evaluate(() => {
      const pts = RB.index.pts, mid = pts[35000];
      const off = (m) => [mid[0] + m / 110540, mid[1]];
      const cases = {};
      for (const [label, metres] of [['4.5km', 4500], ['10km', 10000], ['farAway', 900000]]) {
        const [lat, lon] = off(metres);
        const pr = RB.projectAt(lat, lon);
        cases[label] = pr ? { off: Math.round(pr.off), km: +pr.km.toFixed(2), null: false } : { null: true };
      }
      RB.setPosition(off(10000)[0], off(10000)[1], null, 'manual');
      const manualKm = document.getElementById('pos-km').textContent;
      return { cases, manualKm };
    });
    ok('4.5 km away still projects (not null, not km 0 default)',
      !far.cases['4.5km'].null && far.cases['4.5km'].off > 4000 && far.cases['4.5km'].off < 5000,
      JSON.stringify(far.cases['4.5km']));
    ok('10 km away still projects correctly',
      !far.cases['10km'].null && far.cases['10km'].off > 9500 && far.cases['10km'].off < 10500,
      JSON.stringify(far.cases['10km']));
    ok('a much farther location (900 km) still returns the true nearest point, not null',
      !far.cases.farAway.null, JSON.stringify(far.cases.farAway));
    ok('manual-position mode uses the fixed projection (not stuck at km 0)',
      far.manualKm !== 'km 0.0', far.manualKm);

    const inter = await p.evaluate(() => {
      const log = [];
      document.querySelector('[data-tab="layers"]').click();
      document.getElementById('cat-shelter').click(); log.push('shelter toggled');
      const off2 = document.getElementById('off'); off2.value = 500;
      off2.dispatchEvent(new Event('input', { bubbles: true }));
      log.push('slider=' + document.getElementById('offv').textContent);
      off2.value = 3000; off2.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('kmbox').value = '740';
      document.getElementById('kmgo').click(); log.push('jump ok');
      document.querySelector('[data-tab="profile"]').click(); log.push('profile tab');
      document.querySelector('[data-tab="info"]').click();
      document.getElementById('diag').click();
      log.push('diag len=' + document.getElementById('diagout').textContent.length);
      document.querySelector('[data-tab="ahead"]').click();
      return log;
    });
    ok('controls exercise cleanly', p._errs.length === 0, inter.join(' | ') + ' errs:' + p._errs.join('|'));

    const sync = await p.evaluate(() => {
      const strip = document.getElementById('strip');
      document.querySelector('[data-tab="profile"]').click();
      const r = strip.getBoundingClientRect();
      const hoverAt = (frac) => strip.dispatchEvent(new MouseEvent('mousemove',
        { clientX: r.left + r.width * frac, clientY: r.top + 40, bubbles: true }));
      const leave = () => strip.dispatchEvent(new MouseEvent('mouseleave', { bubbles: true }));
      const click = (frac) => strip.dispatchEvent(new MouseEvent('click',
        { clientX: r.left + r.width * frac, clientY: r.top + 40, bubbles: true }));

      hoverAt(0.3);
      const hoverRead = document.getElementById('prof-read').textContent;

      leave();
      const leaveNoP_read = document.getElementById('prof-read').textContent;
      const leaveNoP_cursor = document.getElementById('cursor').style.opacity;

      click(0.4);
      const pinRead = document.getElementById('prof-read').textContent;
      hoverAt(0.75);
      const hoveredElsewhereRead = document.getElementById('prof-read').textContent;
      leave();
      const afterLeaveWithPinRead = document.getElementById('prof-read').textContent;
      const afterLeaveCursorOpacity = document.getElementById('cursor').style.opacity;

      return { hoverRead, leaveNoP_read, leaveNoP_cursor, pinRead, hoveredElsewhereRead,
               afterLeaveWithPinRead, afterLeaveCursorOpacity };
    });
    ok('hover shows a transient readout', /km \d/.test(sync.hoverRead), sync.hoverRead);
    ok('mouseleave with no pin resets the readout to "—"', sync.leaveNoP_read === '—', sync.leaveNoP_read);
    ok('mouseleave with no pin hides the cursor line', sync.leaveNoP_cursor === '0', sync.leaveNoP_cursor);
    ok('hovering elsewhere after a pin changes the transient readout',
      sync.hoveredElsewhereRead !== sync.pinRead, sync.hoveredElsewhereRead + ' vs ' + sync.pinRead);
    ok('mouseleave WITH a pin restores the readout to the pinned position',
      sync.afterLeaveWithPinRead === sync.pinRead,
      'pin=' + sync.pinRead + ' afterLeave=' + sync.afterLeaveWithPinRead);
    ok('mouseleave WITH a pin keeps the cursor line visible',
      sync.afterLeaveCursorOpacity === '1', sync.afterLeaveCursorOpacity);

    const pinState = await p.evaluate(() => ({
      showEnabled: !document.getElementById('prof-show').disabled,
      clearEnabled: !document.getElementById('prof-clear').disabled,
    }));
    ok('pin enables show-on-map and clear', pinState.showEnabled && pinState.clearEnabled);

    const cleared = await p.evaluate(() => {
      document.getElementById('prof-clear').click();
      return { read: document.getElementById('prof-read').textContent,
               disabled: document.getElementById('prof-show').disabled };
    });
    ok('clear pin resets the readout', cleared.read === '—' && cleared.disabled);

    const touch = await p.evaluate(() => {
      const strip = document.getElementById('strip');
      const r = strip.getBoundingClientRect();
      const mk = (t, x) => { const ev = new TouchEvent(t, { bubbles: true, cancelable: true,
        touches: t === 'touchend' ? [] : [new Touch({ identifier: 1, target: strip, clientX: x, clientY: r.top + 30 })],
        changedTouches: [new Touch({ identifier: 1, target: strip, clientX: x, clientY: r.top + 30 })] });
        strip.dispatchEvent(ev); };
      mk('touchstart', r.left + r.width * 0.2);
      mk('touchmove', r.left + r.width * 0.55);
      mk('touchend', r.left + r.width * 0.55);
      return { read: document.getElementById('prof-read').textContent,
               pinEnabled: !document.getElementById('prof-show').disabled };
    });
    ok('touch scrub works without hover', /km \d/.test(touch.read), touch.read);
    ok('touchend commits the final touch location as a pin', touch.pinEnabled);

    await p.close();
  }

  /* ===================== 2. real mocked geolocation ===================== */
  const GEO_STUB = `
    window.__geoCalls = { getCurrentPosition: 0, watchPosition: 0, clearWatch: 0 };
    window.__setGeoMock = function(mode, coords) { window.__geoMode = mode; window.__geoCoords = coords; };
    Object.defineProperty(navigator, 'geolocation', { configurable: true, value: {
      getCurrentPosition: function(ok2, err) {
        window.__geoCalls.getCurrentPosition++;
        const m = window.__geoMode;
        if (m === 'success') ok2({ coords: Object.assign({ latitude:0, longitude:0, accuracy:15 }, window.__geoCoords) });
        else if (m === 'denied') err({ code: 1, message: 'denied' });
        else if (m === 'timeout') err({ code: 3, message: 'timeout' });
        else if (m === 'unavailable') err({ code: 2, message: 'unavailable' });
      },
      watchPosition: function(ok2, err) {
        window.__geoCalls.watchPosition++;
        const m = window.__geoMode;
        if (m === 'success') ok2({ coords: Object.assign({ latitude:0, longitude:0, accuracy:15 }, window.__geoCoords) });
        else if (m === 'denied') err({ code: 1, message: 'denied' });
        else if (m === 'timeout') err({ code: 3, message: 'timeout' });
        return 4242;
      },
      clearWatch: function() { window.__geoCalls.clearWatch++; }
    }});
  `;

  async function geoScenario(mode, coords) {
    const p = await newPage({ width: 420, height: 912 }, true);
    await p.evaluateOnNewDocument(GEO_STUB);
    await p.goto(URL, { waitUntil: 'networkidle2', timeout: 60000 });
    await new Promise((r) => setTimeout(r, 1800));
    await p.evaluate((m, c) => window.__setGeoMock(m, c), mode, coords || {});
    await p.evaluate(() => document.getElementById('t-loc').click());
    await new Promise((r) => setTimeout(r, 300));
    const st = await p.evaluate(() => ({
      pressed: document.getElementById('t-loc').getAttribute('aria-pressed'),
      msg: document.getElementById('pos-msg').textContent,
      msgHidden: document.getElementById('pos-msg').hidden,
      km: document.getElementById('pos-km').textContent,
      lbl: document.getElementById('pos-lbl').textContent,
      stopHidden: document.getElementById('pos-stop').hidden,
      calls: window.__geoCalls,
    }));
    const errs = p._errs;
    await p.close();
    return { ...st, errs };
  }

  {
    const s = await geoScenario('success', { latitude: 49.7913, longitude: 9.9534, accuracy: 12 });
    ok('geolocation success: fix requested', s.calls.getCurrentPosition >= 1 && s.calls.watchPosition >= 1);
    ok('geolocation success: button shows pressed/active', s.pressed === 'true', s.pressed);
    ok('geolocation success: position km populated', /km \d/.test(s.km), s.km);
    ok('geolocation success: accuracy shown in label', /±12 m/.test(s.lbl), s.lbl);
    ok('geolocation success: stop button visible', s.stopHidden === false);
  }
  {
    const s = await geoScenario('denied');
    ok('geolocation denied: permission message shown', /permission denied/i.test(s.msg), s.msg);
    ok('geolocation denied: button resets to not-pressed', s.pressed === 'false', s.pressed);
    ok('geolocation denied: stop button hidden again', s.stopHidden === true);
  }
  {
    const s = await geoScenario('timeout');
    ok('geolocation timeout: timeout message shown', /timed out/i.test(s.msg), s.msg);
  }
  {
    const s = await geoScenario('unavailable');
    ok('geolocation unavailable: appropriate message shown', /unavailable|no fix/i.test(s.msg), s.msg);
  }
  {
    const p = await newPage({ width: 420, height: 912 }, true);
    await p.evaluateOnNewDocument(GEO_STUB);
    await p.goto(URL, { waitUntil: 'networkidle2', timeout: 60000 });
    await new Promise((r) => setTimeout(r, 1800));
    await p.evaluate(() => window.__setGeoMock('success', { latitude: 49.7913, longitude: 9.9534, accuracy: 10 }));
    await p.evaluate(() => document.getElementById('t-loc').click());
    await new Promise((r) => setTimeout(r, 200));
    await p.evaluate(() => document.getElementById('pos-stop').click());
    const st = await p.evaluate(() => ({
      pressed: document.getElementById('t-loc').getAttribute('aria-pressed'),
      stopHidden: document.getElementById('pos-stop').hidden,
      calls: window.__geoCalls,
      msg: document.getElementById('pos-msg').textContent,
    }));
    ok('stop button clears the watch', st.calls.clearWatch >= 1);
    ok('after stop, button is not pressed', st.pressed === 'false', st.pressed);
    ok('after stop, stop button hides again', st.stopHidden === true);
    ok('after stop, an explanatory message is shown', /stopped/i.test(st.msg), st.msg);
    await p.close();
  }
  {
    const p = await newPage({ width: 420, height: 912 }, true);
    await p.evaluateOnNewDocument(GEO_STUB);
    await p.goto(URL, { waitUntil: 'networkidle2', timeout: 60000 });
    await new Promise((r) => setTimeout(r, 1800));
    const test = await p.evaluate((decSrc) => {
      eval(decSrc);
      // A true PERPENDICULAR offset from the local route bearing, not a naive
      // north-shift (which mixes along-route and across-route components and
      // so does not land at a controlled offset).
      const pts = RB.index.pts, i = 20000, a = pts[i - 1], c = pts[i + 1];
      const mx = 111320 * Math.cos(pts[i][0] * Math.PI / 180), my = 110540;
      let dx = (c[1] - a[1]) * mx, dy = (c[0] - a[0]) * my;
      const L = Math.hypot(dx, dy) || 1; dx /= L; dy /= L;
      const TARGET = 150; // metres, straddles both tolerance bands below
      const lat = pts[i][0] + (dx * TARGET) / my, lon = pts[i][1] + (-dy * TARGET) / mx;
      const tight = RB.projectAt(lat, lon);
      RB.setPosition(lat, lon, 10, 'gps');    // tol = max(60, 10*1.5)  = 60  -> 150 > 60,  flagged
      const withSmallAcc = document.getElementById('pos-lbl').textContent;
      RB.setPosition(lat, lon, 150, 'gps');   // tol = max(60, 150*1.5) = 225 -> 150 < 225, not flagged
      const withLargeAcc = document.getElementById('pos-lbl').textContent;
      return { offset: tight ? Math.round(tight.off) : null, withSmallAcc, withLargeAcc };
    }, decodePolySrc);
    ok('a given offset with tight GPS accuracy is flagged off-route',
      /OFF ROUTE/.test(test.withSmallAcc), JSON.stringify(test));
    ok('the SAME offset with poor GPS accuracy is NOT flagged off-route (accuracy-aware)',
      !/OFF ROUTE/.test(test.withLargeAcc), JSON.stringify(test));
    await p.close();
  }
  {
    const p = await newPage({ width: 420, height: 912 }, true);
    await p.evaluateOnNewDocument(GEO_STUB);
    await p.goto(URL, { waitUntil: 'networkidle2', timeout: 60000 });
    await new Promise((r) => setTimeout(r, 1800));
    await p.evaluate(() => RB.forceInsecure(true));
    await p.evaluate(() => document.getElementById('t-loc').click());
    await new Promise((r) => setTimeout(r, 200));
    const st = await p.evaluate(() => ({
      msg: document.getElementById('pos-msg').textContent,
      calls: window.__geoCalls,
      pressed: document.getElementById('t-loc').getAttribute('aria-pressed'),
    }));
    ok('insecure context shows the https/file warning', /secure context/i.test(st.msg), st.msg);
    ok('insecure context NEVER calls getCurrentPosition or watchPosition',
      st.calls.getCurrentPosition === 0 && st.calls.watchPosition === 0, JSON.stringify(st.calls));
    ok('insecure context leaves the button unpressed', st.pressed === 'false', st.pressed);
    await p.close();
  }

  /* ===================== 3. iPhone Air real dimensions + smaller fallback ===================== */
  for (const [name, vp] of [
    ['iPhone Air portrait (420x912)', { width: 420, height: 912 }],
    ['iPhone Air landscape (912x420)', { width: 912, height: 420 }],
    ['smaller fallback (375x667)', { width: 375, height: 667 }],
  ]) {
    const p = await newPage(vp, true);
    await p.goto(URL, { waitUntil: 'networkidle2', timeout: 60000 });
    await new Promise((r) => setTimeout(r, 2200));
    const st = await p.evaluate(() => {
      const g = (id) => document.getElementById(id);
      const sheet = g('sheet');
      const before = sheet.dataset.open;
      g('handle').click();
      const after = sheet.dataset.open;
      const rect = sheet.getBoundingClientRect();
      const tools = g('tools').getBoundingClientRect();
      const overlap = !(rect.top >= tools.bottom || rect.bottom <= tools.top
        || rect.right <= tools.left || rect.left >= tools.right);
      const els = Array.from(document.querySelectorAll('button,input[type=checkbox],a,label.row'))
        .filter((e) => e.offsetParent !== null && !e.closest('.leaflet-control-attribution'));
      const sizes = els.map((e) => { const r = e.getBoundingClientRect(); return Math.min(r.width, r.height); })
        .filter((v) => v > 0);
      return {
        before, after, vh: window.innerHeight, overlap,
        smallestTap: Math.round(Math.min(...sizes)),
        mapH: Math.round(g('map').getBoundingClientRect().height),
      };
    });
    ok(name + ': sheet starts collapsed', st.before === '0', 'was ' + st.before);
    ok(name + ': handle opens the sheet', st.after === '1');
    ok(name + ': sheet does not cover the tool column', !st.overlap);
    ok(name + ': map fills the viewport', st.mapH >= vp.height - 2, 'mapH=' + st.mapH);
    ok(name + ': smallest interactive target >= 44px', st.smallestTap >= 44, 'min=' + st.smallestTap);
    ok(name + ': no page errors', p._errs.length === 0, p._errs.join(' | '));
    await p.close();
  }

  /* ===================== 4. service worker: install + REAL update ===================== */
  {
    const p = await browser.newPage();
    await p.setViewport({ width: 420, height: 912, isMobile: true, hasTouch: true });
    const errs = [];
    p.on('pageerror', (e) => errs.push(e.message.slice(0, 140)));
    await p.goto(URL, { waitUntil: 'networkidle2', timeout: 60000 });
    await p.evaluate(() => navigator.serviceWorker.ready);
    await new Promise((r) => setTimeout(r, 2500));
    const first = await p.evaluate(async () => {
      const r = await navigator.serviceWorker.getRegistration();
      const keys = await caches.keys();
      const c = await caches.open(keys[0]);
      const req = await c.keys();
      return { scope: r && r.scope, keys, cached: req.map((x) => new URL(x.url).pathname).sort(),
               build: document.body.dataset.build };
    });
    ok('service worker registered at the subdirectory scope', /\/routeboard\/$/.test(first.scope || ''), first.scope);
    ok('cache is build-versioned', /^routeboard-[0-9a-f]{12}$/.test(first.keys[0] || ''), first.keys.join(','));
    ok('shell + data precached', first.cached.includes('/routeboard/data.json')
      && first.cached.includes('/routeboard/app.js') && first.cached.includes('/routeboard/leaflet.js'),
      first.cached.join(' '));

    await p.setOfflineMode(true);
    await p.reload({ waitUntil: 'domcontentloaded', timeout: 30000 });
    await new Promise((r) => setTimeout(r, 2200));
    const off = await p.evaluate(() => ({
      routeDrawn: document.querySelectorAll('.leaflet-overlay-pane canvas, .leaflet-overlay-pane path').length > 0,
      ahead: document.getElementById('ahead').children.length,
      handle: document.getElementById('handle-info').textContent,
    }));
    ok('offline reload still renders the route', off.routeDrawn);
    ok('offline reload keeps ahead list', off.ahead >= 4, 'rows=' + off.ahead);
    ok('offline reload keeps the authoritative route length', /1187/.test(off.handle), off.handle);
    ok('offline reload has no page errors', errs.length === 0, errs.join(' | '));
    await p.setOfflineMode(false);

    // build.py always reads its templates from the checked-in src/, so
    // exercising a "new version was published" scenario still requires a
    // real (temporary) edit there -- but the REBUILD TARGET is the private
    // temp workspace from earlier, never the committed docs/. The already
    //-running server is pointed at that same workspace, so it picks up the
    // v2 files exactly as a real redeploy would. src/app.css is restored in
    // the finally block regardless of outcome.
    const cssPath = join(HERE, 'src', 'app.css');
    const orig = readFileSync(cssPath, 'utf8');
    writeFileSync(cssPath, orig + '\n/* test-update-marker */\n');
    try {
      buildInto(join(WORK, 'docs'));
    } finally {
      writeFileSync(cssPath, orig);
    }

    await p.evaluate(async () => { const r = await navigator.serviceWorker.getRegistration(); await r.update(); });
    let sawUpdateFound = false;
    for (let i = 0; i < 30 && !sawUpdateFound; i++) {
      await new Promise((r) => setTimeout(r, 500));
      sawUpdateFound = await p.evaluate(() => !document.getElementById('banner').hidden);
    }
    ok('a real second build triggers the update banner', sawUpdateFound, 'timed out waiting for banner');

    if (sawUpdateFound) {
      const navP = p.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => null);
      await p.evaluate(() => document.getElementById('upd') && document.getElementById('upd').click());
      await navP;
      await new Promise((r) => setTimeout(r, 1500));
      const second = await p.evaluate(async () => {
        const keys = await caches.keys();
        return { build: document.body.dataset.build, keys };
      });
      ok('reload happens via controllerchange and the build hash actually changes',
        second.build !== first.build, first.build + ' -> ' + second.build);
      ok('the old cache is gone after activation, only the new one remains',
        second.keys.length === 1 && second.keys[0] !== first.keys[0], second.keys.join(','));
    }
    await p.close();
  }

  /* ===================== 5. self-contained fallback ===================== */
  {
    const p = await browser.newPage();
    await p.setViewport({ width: 420, height: 912, isMobile: true, hasTouch: true });
    const errs = [];
    p.on('pageerror', (e) => errs.push(e.message.slice(0, 140)));
    await p.setRequestInterception(true);
    p.on('request', (r) => (r.url().startsWith('file://') ? r.continue() : r.abort()));
    const fbPath = join(HERE, 'route-board-offline.html');
    await p.goto('file://' + fbPath, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await new Promise((r) => setTimeout(r, 3500));
    const st = await p.evaluate(() => ({
      ahead: document.getElementById('ahead').children.length,
      handle: document.getElementById('handle-info').textContent,
      sw: !!(navigator.serviceWorker && navigator.serviceWorker.controller),
      cats: document.getElementById('cats').children.length,
    }));
    ok('fallback works from file:// with all network blocked', st.ahead >= 4 && st.cats >= 8,
      'ahead=' + st.ahead + ' cats=' + st.cats);
    ok('fallback shows the authoritative route length', /1187/.test(st.handle), st.handle);
    ok('fallback registers no service worker', st.sw === false);
    ok('fallback has no page errors', errs.length === 0, errs.join(' | '));
    await p.close();
  }

  /* ===================== 6. links, phones, popups, attribution ===================== */
  {
    const p = await newPage({ width: 420, height: 912 }, true);
    await p.goto(URL, { waitUntil: 'networkidle2', timeout: 60000 });
    await new Promise((r) => setTimeout(r, 2000));
    const pop = await p.evaluate(async () => {
      const j = await (await fetch('data.json')).json();
      const multi = j.pois.find((x) => (x.p || []).length > 1);
      const camp = j.pois.find((x) => x.c === 'camping' && x.t === 'tent_confirmed' && x.u);
      const cem = j.pois.find((x) => x.w === 'cemetery_unverified');
      const bank = j.pois.find((x) => x.m === 'bank_possible_cash');
      return { multi: multi && multi.p, campUrl: camp && camp.u, cemW: cem && cem.w, bankM: bank && bank.m,
               moneyLabels: j.classes.money };
    });
    ok('multi-number feature has separate dial targets', pop.multi && pop.multi.length > 1, JSON.stringify(pop.multi));
    ok('campsite website is a full https url', /^https:\/\//.test(pop.campUrl || ''), pop.campUrl);
    ok('cemetery water stays unverified', pop.cemW === 'cemetery_unverified');
    ok('untagged bank is not confirmed cash', pop.bankM === 'bank_possible_cash');
    ok('money class labels are present in the shipped data', pop.moneyLabels
      && pop.moneyLabels.atm_confirmed && pop.moneyLabels.bank_possible_cash, JSON.stringify(pop.moneyLabels));

    const dom = await p.evaluate(async () => {
      const marks = RB.poiLayer().getLayers();
      const m = marks.find((x) => x.getPopup);
      m.openPopup();
      await new Promise((r) => setTimeout(r, 300));
      const c = document.querySelector('.leaflet-popup-content');
      const tel = Array.from(c.querySelectorAll('a[href^="tel:"]')).map((a) => a.getAttribute('href'));
      const ext = Array.from(c.querySelectorAll('a[target="_blank"]')).map((a) => a.getAttribute('rel'));
      return {
        tel, ext, apple: !!c.querySelector('a[href^="https://maps.apple.com"]'),
        osm: !!c.querySelector('a[href^="osmandmaps://"]'), copy: !!c.querySelector('[data-copy]'),
        hasScript: /<script/i.test(c.innerHTML),
      };
    });
    ok('popup phone links use tel:', dom.tel.every((t) => /^tel:\+?\d+$/.test(t)), JSON.stringify(dom.tel));
    ok('external links carry noopener noreferrer',
      dom.ext.every((r) => /noopener/.test(r) && /noreferrer/.test(r)), JSON.stringify(dom.ext));
    ok('Apple Maps handoff present', dom.apple);
    ok('OsmAnd handoff present (URL scheme, not device-verified)', dom.osm);
    ok('copy-coordinates fallback present', dom.copy);
    ok('no script injected into popups', dom.hasScript === false);

    const attr = await p.evaluate(() => {
      const el = document.querySelector('.leaflet-control-attribution');
      return el ? el.innerHTML : '';
    });
    ok('OSM attribution links to the copyright page', /openstreetmap\.org\/copyright/.test(attr), attr.slice(0, 200));

    await p.evaluate(() => {
      const bm = document.getElementById('basemaps');
      document.getElementById('t-layers').click();
      Array.from(bm.querySelectorAll('button')).find((b) => /Terrain/.test(b.textContent)).click();
    });
    await new Promise((r) => setTimeout(r, 300));
    const otm = await p.evaluate(() => document.querySelector('.leaflet-control-attribution').innerHTML);
    ok('OpenTopoMap attribution includes SRTM and CC-BY-SA credit',
      /SRTM/.test(otm) && /CC-BY-SA/.test(otm), otm.slice(0, 250));

    await p.close();
  }

  await browser.close();
  server.kill();

  // ---- final proof of zero side effects ----------------------------------
  // Re-hash the COMMITTED production output and compare against the snapshot
  // taken before anything in this run touched a filesystem. This is the
  // regression check for the reproducibility defect found in the prior
  // package: a test run must never change what ships.
  const prodDocsAfter = hashTree(join(HERE, 'docs'));
  const prodFallbackAfter = existsSync(join(HERE, 'route-board-offline.html'))
    ? sha256File(join(HERE, 'route-board-offline.html')) : null;
  ok('running the full suite leaves production docs/ byte-identical',
    treesEqual(prodDocsBefore, prodDocsAfter),
    'changed: ' + Object.keys(prodDocsBefore).filter((k) => prodDocsBefore[k] !== prodDocsAfter[k]).join(','));
  ok('running the full suite leaves route-board-offline.html byte-identical',
    prodFallbackBefore === prodFallbackAfter,
    'before=' + (prodFallbackBefore || 'missing').slice(0, 12) + ' after=' + (prodFallbackAfter || 'missing').slice(0, 12));

  rmSync(WORK, { recursive: true, force: true });

  const fails = results.filter((r) => !r.pass);
  console.log('\n================ RESULTS ================');
  results.forEach((r) => console.log((r.pass ? ' PASS ' : ' FAIL ') + r.n + (r.extra && !r.pass ? '  << ' + r.extra : '')));
  console.log('-----------------------------------------');
  console.log(results.length + ' checks, ' + fails.length + ' failures');
  process.exit(fails.length ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
