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
  // --report is mandatory here, not optional: build.py's default writes
  // build-report.json next to build.py, i.e. into the repository. Without this
  // every test build silently rewrote the committed report with a hash for an
  // artifact that was never shipped.
  const reportPath = join(outDir, '..', 'build-report.json');
  execSync(`python3 "${join(HERE, 'build.py')}" `
    + `--gpx "${join(HERE, 'route-full.gpx')}" `
    + `--data "${join(HERE, 'app-data.json')}" `
    + `--summary "${join(HERE, 'summary.json')}" `
    + `--provenance "${join(HERE, 'provenance.json')}" `
    + `--report "${reportPath}" `
    + `--base /routeboard/ --out "${outDir}" ${extraArgs.join(' ')}`,
    { cwd: HERE, stdio: 'pipe' });
}

// Hash every tracked-ish file in the repo, so a leak of ANY build artifact is
// caught, not just the two we happened to think of last time.
const REPO_IGNORE = new Set(['node_modules', '.git', '.DS_Store']);
function hashRepo(root) {
  const out = {};
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      if (REPO_IGNORE.has(name)) continue;
      const p = join(d, name);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else out[relative(root, p).split(sep).join('/')] = sha256File(p);
    }
  };
  walk(root);
  return out;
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
  const repoBefore = hashRepo(HERE);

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
  // 'pending' = the API accepts the request and simply never calls back yet,
  // which is what a real phone does while it warms up the GPS. __fireWatch()
  // then delivers a later update through the SAME watch callback, so we can
  // test that subsequent fixes do not re-frame the camera.
  const GEO_STUB = `
    window.__geoCalls = { getCurrentPosition: 0, watchPosition: 0, clearWatch: 0 };
    // One-shot and watch callbacks are stored SEPARATELY. clearWatch() clears
    // only the watch pair. Without this separation the mock cannot reproduce a
    // stale getCurrentPosition() callback firing after Stop GPS.
    window.__oneShot = { ok: null, err: null };
    window.__geoCbs = { ok: null, err: null };
    window.__setGeoMock = function(mode, coords) { window.__geoMode = mode; window.__geoCoords = coords; };
    window.__mkPos = function() {
      return { coords: Object.assign({ latitude:0, longitude:0, accuracy:15 }, window.__geoCoords),
               timestamp: Date.now() };
    };
    window.__fireWatch = function() {
      if (window.__geoCbs.ok) window.__geoCbs.ok(window.__mkPos());
    };
    window.__fireWatchErr = function(code) {
      if (window.__geoCbs.err) window.__geoCbs.err({ code: code, message: 'watch-err' });
    };
    // Deliver a LATE result through the one-shot's own callbacks, which a real
    // browser can still do after clearWatch() -- clearWatch has no effect on a
    // pending getCurrentPosition().
    window.__fireOneShot = function() {
      if (window.__oneShot.ok) window.__oneShot.ok(window.__mkPos());
    };
    window.__fireOneShotErr = function(code) {
      if (window.__oneShot.err) window.__oneShot.err({ code: code, message: 'oneshot-err' });
    };
    window.__pending = function() {
      return { oneShot: !!window.__oneShot.ok, watch: !!window.__geoCbs.ok };
    };
    window.__deliver = function(ok2, err) {
      const m = window.__geoMode;
      if (m === 'success') ok2(window.__mkPos());
      else if (m === 'denied') err({ code: 1, message: 'denied' });
      else if (m === 'timeout') err({ code: 3, message: 'timeout' });
      else if (m === 'unavailable') err({ code: 2, message: 'unavailable' });
      /* 'pending' -> deliberately silent */
    };
    Object.defineProperty(navigator, 'geolocation', { configurable: true, value: {
      getCurrentPosition: function(ok2, err) {
        window.__geoCalls.getCurrentPosition++;
        window.__oneShot.ok = ok2; window.__oneShot.err = err;
        window.__deliver(ok2, err);
      },
      watchPosition: function(ok2, err) {
        window.__geoCalls.watchPosition++;
        window.__geoCbs.ok = ok2; window.__geoCbs.err = err;
        window.__deliver(ok2, err);
        return 4242;
      },
      // Mirrors the real API: clearWatch cancels the WATCH only. A pending
      // one-shot request is untouched and can still call back.
      clearWatch: function() {
        window.__geoCalls.clearWatch++;
        window.__geoCbs.ok = null; window.__geoCbs.err = null;
      }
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
    // Deliberately ONE request: watchPosition supplies the initial fix too.
    // The extra getCurrentPosition() was removed because two independent
    // callback lifecycles over one piece of state caused stale-callback races.
    ok('geolocation success: exactly one watch request, no redundant one-shot',
      s.calls.watchPosition === 1 && s.calls.getCurrentPosition === 0,
      JSON.stringify(s.calls));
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

  /* ===== 2b. location camera behaviour (the feature added in this pass) ===== */

  // Helper: boot a page with mocked geolocation at a given viewport, optionally
  // emulating prefers-reduced-motion, and return the page ready to drive.
  async function locPage(vp, opts = {}) {
    const p = await newPage(vp, true);
    await p.evaluateOnNewDocument(GEO_STUB);
    if (opts.reducedMotion) {
      await p.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
    }
    await p.goto(URL, { waitUntil: 'networkidle2', timeout: 60000 });
    await new Promise((r) => setTimeout(r, 1900));
    return p;
  }
  // A coordinate we know is exactly on the route, plus its true km.
  const ROUTE_POINT = `(() => {
    const i = 30000, pt = RB.index.pts[i];
    return { lat: pt[0], lon: pt[1], km: RB.index.cum[i] / 1000 };
  })()`;

  for (const [vpName, vp] of [
    ['portrait 420x912', { width: 420, height: 912 }],
    ['landscape 912x420', { width: 912, height: 420 }],
  ]) {
    const p = await locPage(vp);
    const res = await p.evaluate(async (rpSrc) => {
      const rp = eval(rpSrc);
      const zoomBefore = RB.map.getZoom();
      const centreBefore = RB.map.getCenter();
      window.__setGeoMock('success', { latitude: rp.lat, longitude: rp.lon, accuracy: 12 });
      document.getElementById('t-loc').click();
      await new Promise((r) => setTimeout(r, 400));
      const c = RB.map.getCenter();
      const b = RB.map.getBounds();
      // distance from the map centre to the true fix, in metres
      const dLat = (c.lat - rp.lat) * 110540;
      const dLon = (c.lng - rp.lon) * 111320 * Math.cos(rp.lat * Math.PI / 180);
      return {
        zoomBefore, zoomAfter: RB.map.getZoom(),
        movedFrom: Math.round(centreBefore.distanceTo(c)),
        centreOffM: Math.round(Math.hypot(dLat, dLon)),
        containsFix: b.contains([rp.lat, rp.lon]),
        locState: RB.locState(),
        frame: RB.diag.lastFrame,
        posKm: document.getElementById('pos-km').textContent,
      };
    }, ROUTE_POINT);
    ok(vpName + ': first fix moves the camera to the rider',
      res.movedFrom > 1000 && res.centreOffM < 400,
      JSON.stringify({ movedFrom: res.movedFrom, centreOffM: res.centreOffM }));
    ok(vpName + ': the fix is inside the resulting viewport', res.containsFix);
    ok(vpName + ': camera zooms in usefully from the overview',
      res.zoomAfter > res.zoomBefore + 3 && res.zoomAfter <= 17,
      'before=' + res.zoomBefore + ' after=' + res.zoomAfter);
    ok(vpName + ': first framing is a cut, not an animation',
      res.frame && res.frame.reason === 'first' && res.frame.animated === false,
      JSON.stringify(res.frame));
    ok(vpName + ': button reports tracking after the first fix',
      res.locState === 'tracking', res.locState);
    ok(vpName + ': position km is populated from the real projection',
      /km \d/.test(res.posKm) && res.posKm !== 'km 0.0', res.posKm);

    // a SECOND update must move the marker but not steal the camera
    const second = await p.evaluate(async (rpSrc) => {
      const rp = eval(rpSrc);
      const cBefore = RB.map.getCenter(), zBefore = RB.map.getZoom();
      // pan away deliberately, as a rider inspecting the area ahead would
      RB.map.panBy([160, 120], { animate: false });
      const cPanned = RB.map.getCenter();
      const markerBefore = RB.diag.lastFrame;
      // next GPS update, slightly moved
      window.__setGeoMock('success',
        { latitude: rp.lat + 0.0009, longitude: rp.lon + 0.0009, accuracy: 12 });
      window.__fireWatch();
      await new Promise((r) => setTimeout(r, 300));
      const cAfter = RB.map.getCenter();
      return {
        panDrift: Math.round(cPanned.distanceTo(cAfter)),
        zoomStable: RB.map.getZoom() === zBefore,
        frameUnchanged: JSON.stringify(RB.diag.lastFrame) === JSON.stringify(markerBefore),
        km: document.getElementById('pos-km').textContent,
      };
    }, ROUTE_POINT);
    ok(vpName + ': a later GPS update does NOT steal the camera',
      second.panDrift < 5 && second.zoomStable,
      JSON.stringify(second));
    ok(vpName + ': no re-framing occurred on the later update',
      second.frameUnchanged, 'lastFrame changed');

    // tapping the button while tracking = recentre, NOT stop
    const re = await p.evaluate(async () => {
      const wasTracking = RB.diag.locState;
      RB.map.panBy([300, 240], { animate: false });
      const cPanned = RB.map.getCenter();
      document.getElementById('t-loc').click();
      await new Promise((r) => setTimeout(r, 500));
      const cAfter = RB.map.getCenter();
      return {
        wasTracking,
        recentred: Math.round(cPanned.distanceTo(cAfter)),
        stillTracking: RB.locState() === 'tracking',
        stopVisible: !document.getElementById('pos-stop').hidden,
        clearWatchCalls: window.__geoCalls.clearWatch,
        reason: RB.diag.lastFrame && RB.diag.lastFrame.reason,
      };
    });
    ok(vpName + ': tapping the button while tracking recentres the map',
      re.recentred > 50, 'moved ' + re.recentred + ' m');
    ok(vpName + ': tapping while tracking does NOT stop the watch',
      re.stillTracking && re.stopVisible && re.clearWatchCalls === 0,
      JSON.stringify(re));
    ok(vpName + ': recentre is recorded as a recentre, not a first framing',
      re.reason === 'recentre', String(re.reason));

    // the separate Stop control still stops it
    const stopped = await p.evaluate(async () => {
      document.getElementById('pos-stop').click();
      await new Promise((r) => setTimeout(r, 150));
      return { state: RB.locState(), clearWatch: window.__geoCalls.clearWatch,
               stopHidden: document.getElementById('pos-stop').hidden,
               msg: document.getElementById('pos-msg').textContent,
               markerStillThere: !!document.querySelector('.leaflet-overlay-pane') };
    });
    ok(vpName + ': the separate Stop control stops the watch',
      stopped.clearWatch >= 1 && stopped.stopHidden, JSON.stringify(stopped));
    ok(vpName + ': after stopping, state is "held" and the last fix is kept',
      stopped.state === 'held' && /last known/i.test(stopped.msg), JSON.stringify(stopped));
    await p.close();
  }

  // poor accuracy must not over-zoom
  {
    const p = await locPage({ width: 420, height: 912 });
    const res = await p.evaluate(async (rpSrc) => {
      const rp = eval(rpSrc);
      const out = {};
      for (const [label, acc] of [['tight', 8], ['poor', 600]]) {
        RB.setPosition(rp.lat, rp.lon, acc, 'gps');
        RB.frameOnPosition('test');
        out[label] = { zoom: RB.map.getZoom(), radius: RB.diag.lastFrame.radius_m };
      }
      return out;
    }, ROUTE_POINT);
    ok('a tight fix frames a close but not excessive view',
      res.tight.zoom >= 14 && res.tight.zoom <= 17 && res.tight.radius === 250,
      JSON.stringify(res.tight));
    ok('a poor fix (±600 m) zooms OUT relative to a tight one, not in',
      res.poor.zoom < res.tight.zoom && res.poor.radius === 1200,
      JSON.stringify(res));
    ok('poor-accuracy radius is clamped at the documented ceiling',
      res.poor.radius === 1200, String(res.poor.radius));
    await p.close();
  }

  // denial / insecure context must not move the camera at all
  {
    const p = await locPage({ width: 420, height: 912 });
    const res = await p.evaluate(async () => {
      const before = { c: RB.map.getCenter(), z: RB.map.getZoom() };
      window.__setGeoMock('denied');
      document.getElementById('t-loc').click();
      await new Promise((r) => setTimeout(r, 300));
      const afterDenied = { c: RB.map.getCenter(), z: RB.map.getZoom(),
                            state: RB.locState(), km: document.getElementById('pos-km').textContent };
      RB.forceInsecure(true);
      document.getElementById('t-loc').click();
      await new Promise((r) => setTimeout(r, 200));
      const afterInsecure = { c: RB.map.getCenter(), z: RB.map.getZoom(),
                              state: RB.locState(), km: document.getElementById('pos-km').textContent };
      return {
        deniedDrift: Math.round(before.c.distanceTo(afterDenied.c)),
        deniedZoomSame: before.z === afterDenied.z,
        deniedState: afterDenied.state, deniedKm: afterDenied.km,
        insecureDrift: Math.round(before.c.distanceTo(afterInsecure.c)),
        insecureState: afterInsecure.state, insecureKm: afterInsecure.km,
        frame: RB.diag.lastFrame || null,
      };
    });
    ok('permission denial does not move the camera',
      res.deniedDrift < 5 && res.deniedZoomSame, JSON.stringify(res));
    ok('permission denial does not invent a position or km 0',
      res.deniedKm === '—' && res.deniedState === 'error', JSON.stringify(res));
    ok('insecure context does not move the camera or invent a position',
      res.insecureDrift < 5 && res.insecureKm === '—', JSON.stringify(res));
    ok('no framing was ever recorded for a failed request', res.frame === null,
      JSON.stringify(res.frame));
    await p.close();
  }

  // reduced motion: framing must not animate
  {
    const p = await locPage({ width: 420, height: 912 }, { reducedMotion: true });
    const res = await p.evaluate(async (rpSrc) => {
      const rp = eval(rpSrc);
      window.__setGeoMock('success', { latitude: rp.lat, longitude: rp.lon, accuracy: 12 });
      document.getElementById('t-loc').click();
      await new Promise((r) => setTimeout(r, 400));
      const first = RB.diag.lastFrame;
      RB.map.panBy([200, 150], { animate: false });
      document.getElementById('t-loc').click();      // recentre
      await new Promise((r) => setTimeout(r, 400));
      return { first, recentre: RB.diag.lastFrame,
               reduced: matchMedia('(prefers-reduced-motion: reduce)').matches };
    }, ROUTE_POINT);
    ok('reduced-motion media query is actually emulated', res.reduced === true);
    ok('reduced motion: first framing does not animate', res.first.animated === false);
    ok('reduced motion: recentre does not animate either',
      res.recentre.animated === false, JSON.stringify(res.recentre));
    await p.close();
  }

  // the framed view must clear the bottom sheet
  {
    const p = await locPage({ width: 420, height: 912 });
    const res = await p.evaluate(async (rpSrc) => {
      const rp = eval(rpSrc);
      window.__setGeoMock('success', { latitude: rp.lat, longitude: rp.lon, accuracy: 12 });
      document.getElementById('t-loc').click();
      await new Promise((r) => setTimeout(r, 400));
      const pt = RB.map.latLngToContainerPoint([rp.lat, rp.lon]);
      const sheetTop = document.getElementById('sheet').getBoundingClientRect().top;
      const toolsBox = document.getElementById('tools').getBoundingClientRect();
      const pad = RB.framePadding();
      return { markerY: Math.round(pt.y), markerX: Math.round(pt.x), sheetTop: Math.round(sheetTop),
               mapH: RB.map.getSize().y, underTools: pt.x > toolsBox.left && pt.y < toolsBox.bottom,
               padBottom: pad.paddingBottomRight.y };
    }, ROUTE_POINT);
    ok('the rider marker is not hidden behind the bottom sheet',
      res.markerY < res.sheetTop - 8, JSON.stringify(res));
    ok('the rider marker is not behind the tool column', res.underTools === false, JSON.stringify(res));
    ok('sheet-aware padding is applied and bounded',
      res.padBottom > 12 && res.padBottom <= Math.round(res.mapH * 0.45) + 1,
      JSON.stringify(res));
    await p.close();
  }

  // button accessible states across the lifecycle
  {
    const p = await locPage({ width: 420, height: 912 });
    const res = await p.evaluate(async (rpSrc) => {
      const rp = eval(rpSrc);
      const b = document.getElementById('t-loc');
      const snap = () => ({ state: b.dataset.state, pressed: b.getAttribute('aria-pressed'),
                            busy: b.getAttribute('aria-busy'), label: b.getAttribute('aria-label') });
      const idle = snap();
      window.__setGeoMock('pending');
      b.click();
      await new Promise((r) => setTimeout(r, 120));
      const acquiring = snap();
      window.__setGeoMock('success', { latitude: rp.lat, longitude: rp.lon, accuracy: 12 });
      window.__fireWatch();
      await new Promise((r) => setTimeout(r, 250));
      const tracking = snap();
      document.getElementById('pos-stop').click();
      await new Promise((r) => setTimeout(r, 120));
      const held = snap();
      const rect = b.getBoundingClientRect();
      return { idle, acquiring, tracking, held,
               size: [Math.round(rect.width), Math.round(rect.height)] };
    }, ROUTE_POINT);
    ok('idle state: not pressed, "find" wording',
      res.idle.pressed === 'false' && /find my location/i.test(res.idle.label), JSON.stringify(res.idle));
    ok('acquiring state: aria-busy true and distinct wording',
      res.acquiring.busy === 'true' && /acquiring/i.test(res.acquiring.label), JSON.stringify(res.acquiring));
    ok('tracking state: pressed, label offers recentre',
      res.tracking.pressed === 'true' && res.tracking.busy === 'false'
        && /recentre/i.test(res.tracking.label), JSON.stringify(res.tracking));
    ok('stopped-with-fix state is distinct from idle',
      res.held.state === 'held' && /start again/i.test(res.held.label), JSON.stringify(res.held));
    ok('location button meets the 44px target',
      res.size[0] >= 44 && res.size[1] >= 44, JSON.stringify(res.size));
    await p.close();
  }

  /* ===== 2c. geolocation lifecycle races (stale one-shot callbacks) ===== */
  {
    const p = await locPage({ width: 420, height: 912 });

    // (1) Stop while the one-shot is pending, then late one-shot SUCCESS.
    const lateSuccess = await p.evaluate(async (rpSrc) => {
      const rp = eval(rpSrc);
      window.__setGeoMock('pending');                 // neither request answers yet
      document.getElementById('t-loc').click();
      await new Promise((r) => setTimeout(r, 150));
      const pendingBefore = window.__pending();
      document.getElementById('pos-stop').click();    // user stops
      await new Promise((r) => setTimeout(r, 120));
      const afterStop = { state: RB.locState(), km: document.getElementById('pos-km').textContent,
                          centre: RB.map.getCenter(), zoom: RB.map.getZoom(),
                          frame: RB.diag.lastFrame || null };
      // the one-shot finally answers, long after Stop
      window.__setGeoMock('success', { latitude: rp.lat, longitude: rp.lon, accuracy: 12 });
      window.__fireOneShot();
      await new Promise((r) => setTimeout(r, 250));
      return {
        pendingBefore,
        stateAfterStop: afterStop.state,
        stateAfterLate: RB.locState(),
        kmAfterStop: afterStop.km,
        kmAfterLate: document.getElementById('pos-km').textContent,
        drift: Math.round(afterStop.centre.distanceTo(RB.map.getCenter())),
        zoomChanged: RB.map.getZoom() !== afterStop.zoom,
        frameBefore: afterStop.frame,
        frameAfter: RB.diag.lastFrame || null,
        stopHidden: document.getElementById('pos-stop').hidden,
      };
    }, ROUTE_POINT);
    ok('late one-shot success after Stop does not move the camera',
      lateSuccess.drift < 5 && !lateSuccess.zoomChanged, JSON.stringify(lateSuccess));
    ok('late one-shot success after Stop does not resume tracking',
      lateSuccess.stateAfterLate !== 'tracking' && lateSuccess.stopHidden === true,
      JSON.stringify(lateSuccess));
    ok('late one-shot success after Stop does not change the retained position',
      lateSuccess.kmAfterLate === lateSuccess.kmAfterStop, JSON.stringify(lateSuccess));
    ok('no framing was recorded from the stale one-shot',
      JSON.stringify(lateSuccess.frameAfter) === JSON.stringify(lateSuccess.frameBefore),
      JSON.stringify(lateSuccess));
    // The reason the above holds is structural: there is no second lifecycle.
    // Assert it, so this suite fails loudly if a getCurrentPosition() is ever
    // reintroduced rather than passing vacuously.
    ok('no one-shot request is registered at all (single-lifecycle design)',
      lateSuccess.pendingBefore.oneShot === false && lateSuccess.pendingBefore.watch === true,
      JSON.stringify(lateSuccess.pendingBefore));
    await p.close();
  }
  {
    // (2) Stop, then late one-shot ERROR.
    const p = await locPage({ width: 420, height: 912 });
    const lateErr = await p.evaluate(async () => {
      window.__setGeoMock('pending');
      document.getElementById('t-loc').click();
      await new Promise((r) => setTimeout(r, 150));
      document.getElementById('pos-stop').click();
      await new Promise((r) => setTimeout(r, 120));
      const afterStop = { state: RB.locState(), msg: document.getElementById('pos-msg').textContent };
      window.__fireOneShotErr(3);                     // stale timeout arrives
      await new Promise((r) => setTimeout(r, 200));
      return { stateAfterStop: afterStop.state, msgAfterStop: afterStop.msg,
               stateAfterLate: RB.locState(),
               msgAfterLate: document.getElementById('pos-msg').textContent,
               km: document.getElementById('pos-km').textContent };
    });
    ok('late one-shot error after Stop does not overwrite the stopped state',
      lateErr.stateAfterLate === lateErr.stateAfterStop, JSON.stringify(lateErr));
    ok('late one-shot error after Stop does not show a misleading error message',
      lateErr.msgAfterLate === lateErr.msgAfterStop, JSON.stringify(lateErr));
    await p.close();
  }
  {
    // (3) Watch delivers a good fix, THEN a stale one-shot error arrives.
    const p = await locPage({ width: 420, height: 912 });
    const staleErr = await p.evaluate(async (rpSrc) => {
      const rp = eval(rpSrc);
      // one-shot stays silent; the watch succeeds
      window.__setGeoMock('pending');
      document.getElementById('t-loc').click();
      await new Promise((r) => setTimeout(r, 120));
      window.__setGeoMock('success', { latitude: rp.lat, longitude: rp.lon, accuracy: 12 });
      window.__fireWatch();                           // valid fix via the watch
      await new Promise((r) => setTimeout(r, 300));
      const good = { state: RB.locState(), km: document.getElementById('pos-km').textContent,
                     clearWatch: window.__geoCalls.clearWatch,
                     stopHidden: document.getElementById('pos-stop').hidden };
      window.__fireOneShotErr(1);                     // stale DENIED from the one-shot
      await new Promise((r) => setTimeout(r, 250));
      return { good, stateAfter: RB.locState(),
               kmAfter: document.getElementById('pos-km').textContent,
               clearWatchAfter: window.__geoCalls.clearWatch,
               stopHiddenAfter: document.getElementById('pos-stop').hidden,
               msg: document.getElementById('pos-msg').textContent.slice(0, 60) };
    }, ROUTE_POINT);
    ok('a stale one-shot error does NOT stop a working watch',
      staleErr.stateAfter === 'tracking' && staleErr.stopHiddenAfter === false
        && staleErr.clearWatchAfter === staleErr.good.clearWatch,
      JSON.stringify(staleErr));
    ok('a stale one-shot error does not invalidate the good position',
      staleErr.kmAfter === staleErr.good.km, JSON.stringify(staleErr));
    ok('a stale one-shot error does not raise a false error message',
      !/denied|timed out|unavailable/i.test(staleErr.msg), staleErr.msg);
    await p.close();
  }
  {
    // (3b) Stop with NO restart, then a queued watch callback fires.
    // startGps() bumps gpsToken on restart, so the restart path is covered
    // even without the stopGps increment. This is the case that is NOT:
    // the platform runs an already-queued watch callback after clearWatch()
    // and the user never restarts. Only stopGps()'s own token bump stops it.
    const p = await locPage({ width: 420, height: 912 });
    const afterStopNoRestart = await p.evaluate(async (rpSrc) => {
      const rp = eval(rpSrc);
      window.__setGeoMock('success', { latitude: rp.lat, longitude: rp.lon, accuracy: 12 });
      document.getElementById('t-loc').click();
      await new Promise((r) => setTimeout(r, 350));
      const cbWatch = { ok: window.__geoCbs.ok, err: window.__geoCbs.err };
      const tracking = { km: document.getElementById('pos-km').textContent,
                         centre: RB.map.getCenter(), frame: RB.diag.lastFrame };
      document.getElementById('pos-stop').click();
      await new Promise((r) => setTimeout(r, 150));
      const stopped = { state: RB.locState(), stopHidden: document.getElementById('pos-stop').hidden,
                        msg: document.getElementById('pos-msg').textContent };
      // queued callback from the now-stopped watch, arriving late, far away
      if (cbWatch.ok) cbWatch.ok({ coords: { latitude: 48.0, longitude: 2.0, accuracy: 5 },
                                   timestamp: Date.now() });
      await new Promise((r) => setTimeout(r, 250));
      const after = { state: RB.locState(), km: document.getElementById('pos-km').textContent,
                      stopHidden: document.getElementById('pos-stop').hidden,
                      msg: document.getElementById('pos-msg').textContent };
      return { captured: !!cbWatch.ok, trackingKm: tracking.km, stopped, after,
               drift: Math.round(tracking.centre.distanceTo(RB.map.getCenter())),
               frameSame: JSON.stringify(RB.diag.lastFrame) === JSON.stringify(tracking.frame) };
    }, ROUTE_POINT);
    ok('a real queued watch callback was captured (test is not vacuous)',
      afterStopNoRestart.captured === true, JSON.stringify(afterStopNoRestart));
    ok('queued watch callback after Stop (no restart) does not resume tracking',
      afterStopNoRestart.after.state === afterStopNoRestart.stopped.state
        && afterStopNoRestart.after.stopHidden === true,
      JSON.stringify(afterStopNoRestart));
    ok('queued watch callback after Stop (no restart) does not move the camera',
      afterStopNoRestart.drift < 5 && afterStopNoRestart.frameSame,
      JSON.stringify(afterStopNoRestart));
    ok('queued watch callback after Stop (no restart) does not change the retained position',
      afterStopNoRestart.after.km === afterStopNoRestart.trackingKm,
      JSON.stringify(afterStopNoRestart));
    await p.close();
  }
  {
    // (4) Restart after Stop: callbacks from the FORMER attempt must be inert.
    const p = await locPage({ width: 420, height: 912 });
    const restart = await p.evaluate(async (rpSrc) => {
      const rp = eval(rpSrc);
      window.__setGeoMock('pending');
      document.getElementById('t-loc').click();       // attempt 1
      await new Promise((r) => setTimeout(r, 120));
      // Capture attempt 1's WATCH callbacks. A platform can still run an
      // already-queued watch callback after clearWatch(), so this -- not the
      // removed one-shot -- is the stale vector the gpsToken guard exists for.
      const cb1 = { ok: window.__geoCbs.ok, err: window.__geoCbs.err };
      document.getElementById('pos-stop').click();
      await new Promise((r) => setTimeout(r, 100));
      window.__setGeoMock('success', { latitude: rp.lat, longitude: rp.lon, accuracy: 12 });
      document.getElementById('t-loc').click();       // attempt 2, succeeds
      await new Promise((r) => setTimeout(r, 350));
      const live = { state: RB.locState(), km: document.getElementById('pos-km').textContent,
                     centre: RB.map.getCenter(), frame: RB.diag.lastFrame };
      // now fire attempt 1's OLD callbacks with a bogus far-away position
      if (cb1.ok) cb1.ok({ coords: { latitude: 48.0, longitude: 2.0, accuracy: 5 }, timestamp: Date.now() });
      if (cb1.err) cb1.err({ code: 1, message: 'stale denied' });
      await new Promise((r) => setTimeout(r, 250));
      return { capturedCb1: !!cb1.ok && !!cb1.err,
               liveState: live.state, liveKm: live.km,
               stateAfter: RB.locState(), kmAfter: document.getElementById('pos-km').textContent,
               drift: Math.round(live.centre.distanceTo(RB.map.getCenter())),
               stopHidden: document.getElementById('pos-stop').hidden,
               frameSame: JSON.stringify(RB.diag.lastFrame) === JSON.stringify(live.frame) };
    }, ROUTE_POINT);
    ok('the former attempt exposed real callbacks to fire (test is not vacuous)',
      restart.capturedCb1 === true, JSON.stringify(restart));
    ok('restart after Stop produces a live tracking attempt',
      restart.liveState === 'tracking' && /km \d/.test(restart.liveKm), JSON.stringify(restart));
    ok('former attempt callbacks cannot change the new attempt position',
      restart.kmAfter === restart.liveKm && restart.drift < 5, JSON.stringify(restart));
    ok('former attempt callbacks cannot stop the new attempt',
      restart.stateAfter === 'tracking' && restart.stopHidden === false, JSON.stringify(restart));
    ok('former attempt callbacks cannot re-frame the camera',
      restart.frameSame, JSON.stringify(restart));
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

  // Whole-repository check. Catches build-report.json (the leak found in this
  // pass) and any future artifact written outside --out.
  const repoAfter = hashRepo(HERE);
  const changedRepo = Object.keys(repoBefore).filter((k) => repoBefore[k] !== repoAfter[k]);
  const addedRepo = Object.keys(repoAfter).filter((k) => !(k in repoBefore));
  ok('running the full suite leaves EVERY repository file byte-identical',
    changedRepo.length === 0 && addedRepo.length === 0,
    'changed=[' + changedRepo.join(',') + '] added=[' + addedRepo.join(',') + ']');
  ok('build-report.json specifically is untouched by a test run',
    repoBefore['build-report.json'] === repoAfter['build-report.json'],
    'before=' + String(repoBefore['build-report.json']).slice(0, 12)
      + ' after=' + String(repoAfter['build-report.json']).slice(0, 12));

  rmSync(WORK, { recursive: true, force: true });

  const fails = results.filter((r) => !r.pass);
  console.log('\n================ RESULTS ================');
  results.forEach((r) => console.log((r.pass ? ' PASS ' : ' FAIL ') + r.n + (r.extra && !r.pass ? '  << ' + r.extra : '')));
  console.log('-----------------------------------------');
  console.log(results.length + ' checks, ' + fails.length + ' failures');
  process.exit(fails.length ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
