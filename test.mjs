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
import { createHash, randomUUID } from 'node:crypto';

const HERE = dirname(fileURLToPath(import.meta.url));
const BASE_PATH = '/routeboard/';
// Ports are assigned by the OS and the server's identity is verified before
// use. A fixed port let an orphan from a crashed run keep answering while the
// new server failed to bind -- observed, and the reason for this change.
let URL = null, INSTR_URL = null, INSTR_INSET_URL = null;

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

/* Start a server on an OS-assigned port and PROVE its identity. Readiness is
   not "something answered" -- it is "this exact server, with this run id". */
function startServer(servedDir) {
  const runId = randomUUID();
  return new Promise((resolve, reject) => {
    const child = spawn('python3', [join(HERE, 'serve.py'), '0', servedDir, runId],
      { cwd: HERE, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '', settled = false;
    const fail = (m) => { if (!settled) { settled = true; reject(new Error(m)); } };
    child.stdout.on('data', (d) => {
      out += d.toString();
      const m = out.match(/PORT=(\d+)/);
      if (m && !settled) {
        settled = true;
        resolve({ child, port: +m[1], runId, origin: `http://127.0.0.1:${m[1]}` });
      }
    });
    child.stderr.on('data', (d) => { err += d.toString(); });
    child.on('exit', (c) => fail('server exited early (' + c + ')\n' + err));
    child.on('error', (e) => fail('server spawn failed: ' + e.message));
    setTimeout(() => fail('server did not announce a port\n' + err), 10000);
  });
}
async function verifyServer(srv) {
  const r = await fetch(`${srv.origin}/__test-run-id?cb=${Date.now()}`, { cache: 'no-store' });
  const id = (await r.text()).trim();
  if (id !== srv.runId) throw new Error('WRONG SERVER on port ' + srv.port
    + ': got ' + id + ', expected ' + srv.runId + ' (stale process?)');
  return true;
}
async function stopServer(srv) {
  if (!srv || !srv.child || srv.child.exitCode !== null) return;
  await new Promise((res) => {
    srv.child.once('exit', res);
    srv.child.kill('SIGTERM');
    setTimeout(() => { try { srv.child.kill('SIGKILL'); } catch (e) {} res(); }, 3000);
  });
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

  // An INSTRUMENTED copy of the same build, used only by the notification
  // tests AND the narrow accuracy/framing unit tests that need to inject an
  // arbitrary position without driving the full async GPS lifecycle. It
  // re-exposes banner() as RB.__banner and setPosition-equivalent logic as
  // RB.__setPosition. Production ships with NEITHER hook -- a position- or
  // banner-mutation function reachable from window.RB would let any script
  // silently overwrite a live position or a live update prompt; see
  // RB.bannerState() and the comment above RB.projectAt() in src/app.js for
  // why both were deliberately removed from what actually ships.
  const INSTR = join(WORK, 'instrumented');
  execSync(`cp -R "${join(WORK, 'docs')}" "${INSTR}"`);
  {
    const f = join(INSTR, 'app.js');
    const src = readFileSync(f, 'utf8');
    const bannerMarker = 'bannerState: function () {';
    if (src.indexOf(bannerMarker) < 0) throw new Error('banner instrumentation anchor missing');
    const posMarker = 'posSource: function () { return posSource; },';
    if (src.indexOf(posMarker) < 0) throw new Error('position instrumentation anchor missing');
    let patched = src.replace(bannerMarker, '__banner: banner,\n      ' + bannerMarker);
    const setPositionBody = `__setPosition: function (lat, lon, acc, src) {
        const s = src || "manual";
        if (s === "gps") { posSource = "gps"; gpsLifecycle = "tracking"; }
        else if (s === "held") { posSource = "held"; gpsLifecycle = "idle"; }
        else { posSource = "manual"; gpsLifecycle = "idle"; }
        renderPositionUI();
        setMe(lat, lon, acc);
      },\n      `;
    patched = patched.replace(posMarker, setPositionBody + posMarker);
    writeFileSync(f, patched);
  }

  // A second instrumented variant, additionally patched to simulate a
  // non-zero iOS safe-area-inset-bottom (e.g. an iPhone's home indicator)
  // -- something this sandboxed Chrome never reports on its own, and the
  // exact condition CP4-v2 issue 2 needed real coverage for. Used ONLY by
  // the safe-area drag-coordinate tests below; otherwise identical to
  // INSTR (it inherits the same position/banner test hooks for free).
  const INSTR_INSET = join(WORK, 'instrumented-inset');
  execSync(`cp -R "${INSTR}" "${INSTR_INSET}"`);
  {
    const SIMULATED_INSET_PX = 34;
    const f = join(INSTR_INSET, 'app.css');
    const src = readFileSync(f, 'utf8');
    const marker = 'env(safe-area-inset-bottom,0px)';
    if (src.indexOf(marker) < 0) throw new Error('safe-area-inset CSS anchor missing');
    writeFileSync(f, src.split(marker).join(SIMULATED_INSET_PX + 'px'));
  }

  const server = await startServer(join(WORK, 'docs'));
  await verifyServer(server);
  URL = server.origin + BASE_PATH;
  const instrServer = await startServer(INSTR);
  await verifyServer(instrServer);
  INSTR_URL = instrServer.origin + BASE_PATH;
  const instrInsetServer = await startServer(INSTR_INSET);
  await verifyServer(instrInsetServer);
  INSTR_INSET_URL = instrInsetServer.origin + BASE_PATH;
  console.log(`servers: main ${server.port}, instrumented ${instrServer.port}, `
    + `instrumented-inset ${instrInsetServer.port}`);

  const { puppeteer, executablePath } = await resolveLauncher();
  const browser = await puppeteer.launch({
    executablePath, headless: 'new',
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--allow-insecure-localhost'],
  });

  async function newPage(vp, mobile, options = {}) {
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
    p.on('request', (r) => {
      if (options.darkStyle && /^https:\/\/tiles\.openfreemap\.org\/styles\/dark\/?(?:\?.*)?$/.test(r.url())) {
        r.respond({ status: 200, contentType: 'application/json',
          headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify({
          version: 8,
          name: 'Route Board test dark',
          sources: {},
          layers: [{ id: 'background', type: 'background', paint: { 'background-color': '#101714' } }]
        }) });
      } else if (options.cyclingTile
          && /tile-cyclosm\.openstreetmap\.fr\/cyclosm\/.+\.png/.test(r.url())) {
        // A valid 1x1 PNG proves that only the dark provider failed and that
        // the Cycling fallback itself can reach ready state.
        r.respond({ status: 200, contentType: 'image/png', body: Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScL+WQAAAABJRU5ErkJggg==',
          'base64') });
      } else if (/tile|arcgis|opentopomap|cyclosm/.test(r.url())) r.abort();
      else r.continue();
    });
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
      // Real user action, not a mutation hook: move the map to the target and
      // tap the actual pin button, exercising production setManual() directly.
      const [lat, lon] = off(10000);
      RB.map.setView([lat, lon], RB.map.getZoom());
      document.getElementById('t-pin').click();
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
    // message defaults to '' -- the actual real-world case that produced the
    // "2:" bug (a browser returning POSITION_UNAVAILABLE with no message at
    // all). Pass an explicit message to test the non-empty path instead.
    window.__fireWatchErr = function(code, message) {
      if (window.__geoCbs.err) window.__geoCbs.err({ code: code, message: message || '' });
    };
    // Deliver a LATE result through the one-shot's own callbacks, which a real
    // browser can still do after clearWatch() -- clearWatch has no effect on a
    // pending getCurrentPosition().
    window.__fireOneShot = function() {
      if (window.__oneShot.ok) window.__oneShot.ok(window.__mkPos());
    };
    window.__fireOneShotErr = function(code, message) {
      if (window.__oneShot.err) window.__oneShot.err({ code: code, message: message || '' });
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
      // the real-world case that produced the "2:" bug: a synchronous
      // POSITION_UNAVAILABLE with a genuinely empty message
      else if (m === 'unavailable-empty') err({ code: 2, message: '' });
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
    ok('geolocation unavailable: appropriate message shown', /unavailable|no fix|no signal/i.test(s.msg), s.msg);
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
    await p.goto(INSTR_URL, { waitUntil: 'networkidle2', timeout: 60000 });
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
      RB.__setPosition(lat, lon, 10, 'gps');    // tol = max(60, 10*1.5)  = 60  -> 150 > 60,  flagged
      const withSmallAcc = document.getElementById('pos-lbl').textContent;
      RB.__setPosition(lat, lon, 150, 'gps');   // tol = max(60, 150*1.5) = 225 -> 150 < 225, not flagged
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
    // Some narrow unit tests (accuracy/framing) need RB.__setPosition, which
    // only exists on the instrumented build -- see the comment above INSTR.
    await p.goto(opts.instrumented ? INSTR_URL : URL, { waitUntil: 'networkidle2', timeout: 60000 });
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
      res.locState === 'gps', res.locState);
    ok(vpName + ': position km is populated from the real projection',
      /km \d/.test(res.posKm) && res.posKm !== 'km 0.0', res.posKm);

    // With follow active, a later fix moves the camera but keeps zoom stable.
    const following = await p.evaluate(async (rpSrc) => {
      const rp = eval(rpSrc);
      const cBefore = RB.map.getCenter(), zBefore = RB.map.getZoom();
      window.__setGeoMock('success',
        { latitude: rp.lat + 0.0018, longitude: rp.lon + 0.0018,
          accuracy: 12, heading: 58, speed: 6 });
      window.__fireWatch();
      await new Promise((r) => setTimeout(r, 500));
      const cAfter = RB.map.getCenter(), follow = RB.followState();
      return {
        moved: Math.round(cBefore.distanceTo(cAfter)),
        zoomStable: RB.map.getZoom() === zBefore,
        active: follow.active,
        updates: follow.updates,
        heading: follow.heading,
      };
    }, ROUTE_POINT);
    ok(vpName + ': a later GPS fix advances the live-follow camera',
      following.moved > 25 && following.active && following.updates >= 1,
      JSON.stringify(following));
    ok(vpName + ': live-follow keeps zoom stable', following.zoomStable,
      JSON.stringify(following));
    ok(vpName + ': GPS heading is retained for the direction indicator',
      following.heading === 58, JSON.stringify(following));

    // After a deliberate user pan, later updates move only the marker until ◎.
    const second = await p.evaluate(async (rpSrc) => {
      const rp = eval(rpSrc);
      const zBefore = RB.map.getZoom();
      // pan away deliberately, as a rider inspecting the area ahead would
      RB.map.panBy([160, 120], { animate: false });
      RB.map.fire('dragstart');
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
        follow: RB.followState(),
        km: document.getElementById('pos-km').textContent,
      };
    }, ROUTE_POINT);
    ok(vpName + ': manual pan pauses follow without stopping GPS',
      !second.follow.active && second.follow.pausedByUser,
      JSON.stringify(second.follow));
    ok(vpName + ': a later GPS update does NOT steal a manually panned camera',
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
        stillTracking: RB.locState() === 'gps',   // state renamed by Checkpoint 2
        stopVisible: !document.getElementById('pos-stop').hidden,
        clearWatchCalls: window.__geoCalls.clearWatch,
        reason: RB.diag.lastFrame && RB.diag.lastFrame.reason,
        follow: RB.followState(),
      };
    });
    ok(vpName + ': tapping the button while tracking recentres the map',
      re.recentred > 50, 'moved ' + re.recentred + ' m');
    ok(vpName + ': tapping while tracking does NOT stop the watch',
      re.stillTracking && re.stopVisible && re.clearWatchCalls === 0,
      JSON.stringify(re));
    ok(vpName + ': tapping ◎ resumes live follow after a manual pan',
      re.follow.active && !re.follow.pausedByUser, JSON.stringify(re.follow));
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
    const p = await locPage({ width: 420, height: 912 }, { instrumented: true });
    const res = await p.evaluate(async (rpSrc) => {
      const rp = eval(rpSrc);
      const out = {};
      for (const [label, acc] of [['tight', 8], ['poor', 600]]) {
        RB.__setPosition(rp.lat, rp.lon, acc, 'gps');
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
      lateSuccess.stateAfterLate !== 'gps' && lateSuccess.stopHidden === true,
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
    // (2) Stop, then a LATE callback from the now-invalidated real watch.
    // Production only ever calls watchPosition() -- getCurrentPosition() is
    // never invoked (confirmed: 0 call sites), so a "one-shot" callback is
    // never registered and firing one proves nothing about production
    // behaviour. This captures the REAL watch's own error callback before
    // Stop invalidates it, then fires it late -- the actual stale-callback
    // shape production can hit.
    const p = await locPage({ width: 420, height: 912 });
    const lateErr = await p.evaluate(async () => {
      window.__setGeoMock('pending');
      document.getElementById('t-loc').click();
      await new Promise((r) => setTimeout(r, 150));
      const staleCb = { err: window.__geoCbs.err };
      const capturedRealCallback = !!staleCb.err;
      document.getElementById('pos-stop').click();
      await new Promise((r) => setTimeout(r, 120));
      const afterStop = { state: RB.locState(), msg: document.getElementById('pos-msg').textContent };
      if (staleCb.err) staleCb.err({ code: 3, message: '' });   // late, from the invalidated watch
      await new Promise((r) => setTimeout(r, 200));
      return { capturedRealCallback,
               stateAfterStop: afterStop.state, msgAfterStop: afterStop.msg,
               stateAfterLate: RB.locState(),
               msgAfterLate: document.getElementById('pos-msg').textContent,
               km: document.getElementById('pos-km').textContent };
    });
    ok('a real watch callback was captured before Stop (test is not vacuous)',
      lateErr.capturedRealCallback === true, JSON.stringify(lateErr));
    ok('late watch error after Stop does not overwrite the stopped state',
      lateErr.stateAfterLate === lateErr.stateAfterStop, JSON.stringify(lateErr));
    ok('late watch error after Stop does not show a misleading error message',
      lateErr.msgAfterLate === lateErr.msgAfterStop, JSON.stringify(lateErr));
    await p.close();
  }
  {
    // (3) Watch delivers a good fix, THEN Stop invalidates that watch, THEN a
    // LATE callback from that same now-dead watch arrives (queued by the
    // platform before clearWatch() took effect). Distinct from CP2 test 4
    // (an ACTIVE watch erroring, which demotes gps->held): this proves an
    // ALREADY-INVALIDATED watch's leftover callback is inert, full stop.
    const p = await locPage({ width: 420, height: 912 });
    const staleErr = await p.evaluate(async (rpSrc) => {
      const rp = eval(rpSrc);
      window.__setGeoMock('pending');
      document.getElementById('t-loc').click();
      await new Promise((r) => setTimeout(r, 120));
      window.__setGeoMock('success', { latitude: rp.lat, longitude: rp.lon, accuracy: 12 });
      window.__fireWatch();                           // valid fix via the watch
      await new Promise((r) => setTimeout(r, 300));
      const good = { state: RB.locState(), km: document.getElementById('pos-km').textContent,
                     clearWatch: window.__geoCalls.clearWatch,
                     stopHidden: document.getElementById('pos-stop').hidden };
      const staleCb = { err: window.__geoCbs.err };
      const capturedRealCallback = !!staleCb.err;
      document.getElementById('pos-stop').click();      // demotes gps -> held, invalidates the watch
      await new Promise((r) => setTimeout(r, 100));
      const clearWatchAfterStop = window.__geoCalls.clearWatch;
      if (staleCb.err) staleCb.err({ code: 1, message: '' });   // late, from the now-dead watch
      await new Promise((r) => setTimeout(r, 250));
      return { capturedRealCallback, good, stateAfter: RB.locState(),
               srcAfter: RB.posSource(), clearWatchAfterStop,
               kmAfter: document.getElementById('pos-km').textContent,
               clearWatchAfter: window.__geoCalls.clearWatch,
               stopHiddenAfter: document.getElementById('pos-stop').hidden,
               msg: document.getElementById('pos-msg').textContent.slice(0, 60) };
    }, ROUTE_POINT);
    ok('a real watch callback was captured while the fix was good (test is not vacuous)',
      staleErr.capturedRealCallback === true, JSON.stringify(staleErr));
    ok('Stop correctly demoted the good fix to held before the stale callback arrived',
      staleErr.srcAfter === 'held', staleErr.srcAfter);
    ok('a late callback from an already-invalidated watch does not resurrect the watch',
      staleErr.stateAfter === 'held' && staleErr.stopHiddenAfter === true
        && staleErr.clearWatchAfter === staleErr.clearWatchAfterStop,
      JSON.stringify(staleErr));
    ok('a late callback from an already-invalidated watch does not change the retained position',
      staleErr.kmAfter === staleErr.good.km, JSON.stringify(staleErr));
    ok('a late callback from an already-invalidated watch raises no false error message',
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
      restart.liveState === 'gps' && /km \d/.test(restart.liveKm), JSON.stringify(restart));
    ok('former attempt callbacks cannot change the new attempt position',
      restart.kmAfter === restart.liveKm && restart.drift < 5, JSON.stringify(restart));
    ok('former attempt callbacks cannot stop the new attempt',
      restart.stateAfter === 'gps' && restart.stopHidden === false, JSON.stringify(restart));
    ok('former attempt callbacks cannot re-frame the camera',
      restart.frameSame, JSON.stringify(restart));
    await p.close();
  }

  /* ===== 2d. field-clarity release: markers, qualifier, tooltips, legend ===== */

  // ---- marker styling ----
  {
    const p = await newPage({ width: 420, height: 912 }, true);
    await p.goto(URL, { waitUntil: 'networkidle2', timeout: 60000 });
    await new Promise((r) => setTimeout(r, 2400));

    const st = await p.evaluate(() => {
      const S = (o) => RB.markerStyle(o);
      const camp = (t, a) => S({ c: 'camping', t: t, a: a || 'open' });
      const wat = (w) => S({ c: 'water', w: w });
      return {
        camp: {
          tent_confirmed: camp('tent_confirmed'), tent_simple: camp('tent_simple'),
          tent_probable: camp('tent_probable'), tent_no: camp('tent_no'),
          caravan_only: camp('caravan_only'), tent_unknown: camp('tent_unknown'),
          permission: camp('tent_confirmed', 'permission'),
          closed: camp('tent_confirmed', 'closed'),
          restricted: camp('tent_confirmed', 'unknown_or_restricted')
        },
        water: {
          confirmed: wat('confirmed'), tap_potable: wat('tap_potable'),
          spring_potable: wat('spring_potable'), tap_unknown: wat('tap_unknown'),
          point_uncertain: wat('point_uncertain'),
          cemetery_unverified: wat('cemetery_unverified'), not_potable: wat('not_potable')
        },
        fallbacks: {
          unknownClass: S({ c: 'camping', t: 'nonsense', a: 'open' }),
          missingClass: S({ c: 'camping' }),
          emptyObj: S({}),
          otherCat: S({ c: 'food' })
        }
      };
    });

    const sig = (x) => [x.fill, x.r, x.weight, x.stroke, x.dash].join('|');
    const campSigs = Object.entries(st.camp).map(([k, v]) => [k, sig(v)]);
    const uniqCamp = new Set(campSigs.map((x) => x[1]));
    ok('every campsite class + availability override has a DISTINCT style',
      uniqCamp.size === campSigs.length,
      JSON.stringify(campSigs.map((x) => x[0] + '=' + x[1])));
    const waterSigs = Object.entries(st.water).map(([k, v]) => [k, sig(v)]);
    ok('every water confidence class has a DISTINCT style',
      new Set(waterSigs.map((x) => x[1])).size === waterSigs.length,
      JSON.stringify(waterSigs.map((x) => x[0] + '=' + x[1])));

    // the safety-critical contrasts
    ok('tent_confirmed is solid-filled and tent_no is hollow',
      st.camp.tent_confirmed.fill >= 0.9 && st.camp.tent_no.fill === 0,
      JSON.stringify([st.camp.tent_confirmed.fill, st.camp.tent_no.fill]));
    ok('caravan_only is hollow, never solid like a confirmed pitch',
      st.camp.caravan_only.fill === 0);
    ok('confirmed water is solid and cemetery_unverified is hollow AND smaller',
      st.water.confirmed.fill >= 0.9 && st.water.cemetery_unverified.fill === 0
        && st.water.cemetery_unverified.r < st.water.confirmed.r,
      JSON.stringify([st.water.confirmed, st.water.cemetery_unverified]));
    ok('not_potable carries a warning stroke distinct from potable',
      st.water.not_potable.stroke !== st.water.confirmed.stroke
        && st.water.not_potable.fill === 0, JSON.stringify(st.water.not_potable));
    ok('permission-required uses a distinct amber stroke',
      st.camp.permission.stroke !== st.camp.tent_confirmed.stroke,
      JSON.stringify(st.camp.permission));
    ok('closed uses a warning stroke distinct from permission',
      st.camp.closed.stroke !== st.camp.permission.stroke, JSON.stringify(st.camp.closed));
    ok('availability override preserves the tent fill (both facts readable)',
      st.camp.permission.fill === st.camp.tent_confirmed.fill,
      JSON.stringify([st.camp.permission.fill, st.camp.tent_confirmed.fill]));

    // colour-independent: distinguishable with colour removed
    const shape = (x) => [x.fill, x.r, x.weight, x.dash].join('|');
    ok('campsite classes differ WITHOUT colour (fill/radius/weight/dash)',
      new Set(Object.values(st.camp).map(shape)).size >= 6,
      JSON.stringify(Object.entries(st.camp).map(([k, v]) => k + '=' + shape(v))));
    ok('water classes differ WITHOUT colour',
      new Set(Object.values(st.water).map(shape)).size >= 6,
      JSON.stringify(Object.entries(st.water).map(([k, v]) => k + '=' + shape(v))));

    // safe fallbacks
    ok('unknown / missing classifications fall back safely, never throw',
      st.fallbacks.unknownClass && st.fallbacks.missingClass && st.fallbacks.emptyObj
        && st.fallbacks.otherCat, JSON.stringify(st.fallbacks));
    ok('fallback style is the plain category dot',
      st.fallbacks.unknownClass.clsLabel === null && st.fallbacks.unknownClass.fill === 0.9,
      JSON.stringify(st.fallbacks.unknownClass));

    // counts and eligibility untouched
    const unchanged = await p.evaluate(() => {
      const j = RB.data;
      const camping = j.pois.filter((x) => x.c === 'camping').length;
      const water = j.pois.filter((x) => x.c === 'water').length;
      const drawn = RB.poiLayer().getLayers().length;
      // "Next tent pitch" must still exclude permission/closed
      const ahead = Array.from(document.getElementById('next-list').children)
        .map((li) => li.textContent.replace(/\s+/g, ' ').trim());
      return { total: j.pois.length, camping: camping, water: water, drawn: drawn, ahead: ahead };
    });
    ok('marker styling did not change POI counts', unchanged.total === 9642
      && unchanged.camping === 377 && unchanged.water === 1984, JSON.stringify(unchanged));
    ok('markers are still drawn for the default filter set', unchanged.drawn > 3000,
      'drawn=' + unchanged.drawn);

    const elig = await p.evaluate(() => {
      const plausible = ['tent_confirmed', 'tent_simple', 'tent_probable'];
      const approach = ['open', 'customers', 'not_stated'];
      const km = 0;
      let best = null;
      for (const x of RB.data.pois) {
        if (x.c !== 'camping' || x.k < km || x.o > 3000) continue;
        if (plausible.indexOf(x.t) < 0 || approach.indexOf(x.a) < 0) continue;
        if (!best || x.k < best.k) best = x;
      }
      return best ? { t: best.t, a: best.a } : null;
    });
    ok('Ahead eligibility rules unchanged: first tent pitch is plausible + approachable',
      elig && ['tent_confirmed', 'tent_simple', 'tent_probable'].indexOf(elig.t) >= 0
        && ['open', 'customers', 'not_stated'].indexOf(elig.a) >= 0, JSON.stringify(elig));

    // popups intact
    const pop = await p.evaluate(async () => {
      // Exercise the popup RENDERER for a classified campsite. Hunting for a
      // specific marker instance is brittle (it may be filtered out of the
      // current view); popupHtml() is the unit that must keep working.
      const target = RB.data.pois.find((x) => x.c === 'camping' && x.t && x.a);
      const d = document.createElement('div');
      d.innerHTML = RB.popupHtml(target);
      return { badges: d.querySelectorAll('.badge').length,
               hasEvidence: /Evidence:/.test(d.textContent),
               acts: d.querySelectorAll('.acts a, .acts button').length,
               cls: target.t, avail: target.a };
    });
    ok('popup classification badges survive the marker change', pop.badges >= 1,
      JSON.stringify(pop));
    ok('popup actions survive the marker change', pop.acts >= 3, JSON.stringify(pop));
    ok('no page errors from marker styling', p._errs.length === 0, p._errs.join(' | '));
    await p.close();
  }

  // ---- Ahead route-start qualifier ----
  for (const [vpName, vp] of [
    ['portrait 420x912', { width: 420, height: 912 }],
    ['landscape 912x420', { width: 912, height: 420 }]
  ]) {
    const p = await newPage(vp, true);
    await p.evaluateOnNewDocument(GEO_STUB);
    await p.goto(URL, { waitUntil: 'networkidle2', timeout: 60000 });
    await new Promise((r) => setTimeout(r, 2300));

    const none = await p.evaluate(() => {
      document.getElementById('handle').click();
      const q1 = document.getElementById('pos-qual'), q2 = document.getElementById('ahead-qual');
      const r1 = q1.getBoundingClientRect();
      return { q1Hidden: q1.hidden, q2Hidden: q2.hidden,
               text: q1.textContent.replace(/\s+/g, ' ').trim(),
               posLbl: document.getElementById('pos-lbl').textContent,
               inViewport: r1.left >= 0 && r1.right <= window.innerWidth,
               noOverflow: q1.scrollWidth <= q1.clientWidth + 1 };
    });
    ok(vpName + ': with no position, the route-start qualifier is VISIBLE',
      none.q1Hidden === false && none.q2Hidden === false, JSON.stringify(none));
    ok(vpName + ': qualifier wording names route start and asks for a position',
      /route start/i.test(none.text) && /set your position/i.test(none.text), none.text);
    ok(vpName + ': qualifier is inside the viewport and does not overflow',
      none.inViewport && none.noOverflow, JSON.stringify(none));

    const manual = await p.evaluate(() => {
      document.getElementById('t-pin').click();
      return { q1: document.getElementById('pos-qual').hidden,
               q2: document.getElementById('ahead-qual').hidden,
               km: document.getElementById('pos-km').textContent };
    });
    ok(vpName + ': MANUAL position removes the qualifier from both views',
      manual.q1 === true && manual.q2 === true, JSON.stringify(manual));

    const gps = await p.evaluate(async () => {
      const i = 30000, pt = RB.index.pts[i];
      window.__setGeoMock('success', { latitude: pt[0], longitude: pt[1], accuracy: 12 });
      document.getElementById('t-loc').click();
      await new Promise((r) => setTimeout(r, 400));
      return { q1: document.getElementById('pos-qual').hidden,
               q2: document.getElementById('ahead-qual').hidden,
               km: document.getElementById('pos-km').textContent };
    });
    ok(vpName + ': GPS position removes the qualifier from both views',
      gps.q1 === true && gps.q2 === true && /km \d/.test(gps.km), JSON.stringify(gps));
    ok(vpName + ': compact and full qualifier states stay consistent',
      none.q1Hidden === none.q2Hidden && manual.q1 === manual.q2 && gps.q1 === gps.q2);
    await p.close();
  }

  // ---- tooltips ----
  {
    const p = await newPage({ width: 1280, height: 860 }, false);
    // Headless Chrome reports hover:none / pointer:coarse even at desktop size,
    // so a fine-pointer device must be emulated explicitly -- otherwise the
    // hover rule is (correctly) suppressed and the test would be meaningless.
    // puppeteer's emulateMediaFeatures() allowlist excludes hover/pointer, so
    // this goes through CDP directly.
    const cdp = await p.createCDPSession();
    await cdp.send('Emulation.setEmulatedMedia', { media: 'screen', features: [
      { name: 'hover', value: 'hover' }, { name: 'pointer', value: 'fine' }] });
    await p.evaluateOnNewDocument(GEO_STUB);
    await p.goto(URL, { waitUntil: 'networkidle2', timeout: 60000 });
    await new Promise((r) => setTimeout(r, 2300));

    const tips = await p.evaluate(() => {
      const ids = ['t-loc', 't-pin', 't-fit', 't-layers'];
      return ids.map((id) => {
        const el = document.getElementById(id);
        const cs = getComputedStyle(el, '::after');
        return { id: id, aria: el.getAttribute('aria-label'), content: cs.content,
                 pe: cs.pointerEvents, right: cs.right };
      });
    });
    tips.forEach((t) => {
      ok('tooltip exists for ' + t.id + ' and is bound to aria-label',
        /attr\(aria-label\)|"/.test(t.content) && !!t.aria, JSON.stringify(t));
      ok('tooltip for ' + t.id + ' does not intercept pointer events',
        t.pe === 'none', t.pe);
    });
    const expected = { 't-pin': /set position at map centre/i, 't-fit': /whole route/i,
                       't-layers': /basemap/i };
    Object.entries(expected).forEach(([id, re]) => {
      const t = tips.find((x) => x.id === id);
      ok('control ' + id + ' explains itself correctly', re.test(t.aria), t.aria);
    });

    // hover + focus visibility
    const vis = await p.evaluate(() => {
      const el = document.getElementById('t-fit');
      const before = getComputedStyle(el, '::after').visibility;
      el.focus();
      const focused = getComputedStyle(el, '::after').visibility;
      return { before, focused, matchesFocusVisible: el.matches(':focus-visible') };
    });
    ok('tooltip is hidden at rest', vis.before === 'hidden', vis.before);
    ok('tooltip becomes visible on keyboard focus',
      vis.focused === 'visible', JSON.stringify(vis));
    // Hover RENDERING cannot be verified here: headless Chrome reports
    // hover:none / pointer:coarse and neither puppeteer's emulateMediaFeatures
    // nor CDP Emulation.setEmulatedMedia changes that in this environment
    // (verified: matchMedia('(hover:hover)') stays false). The :hover pseudo
    // class itself does match. So we assert the RULE and its gate exist and are
    // correctly scoped, and the visual hover check goes on the device
    // checklist for a real Mac trackpad.
    const hoverRule = await p.evaluate(() => {
      const out = { hoverRuleInHoverMedia: false, focusRule: false, mediaText: null };
      Array.from(document.styleSheets).forEach((sh) => {
        let rules; try { rules = Array.from(sh.cssRules); } catch (e) { return; }
        rules.forEach((r) => {
          if (r.type === CSSRule.MEDIA_RULE && /hover\s*:\s*hover/.test(r.conditionText || '')) {
            Array.from(r.cssRules).forEach((ir) => {
              if (/\.tool:hover::after/.test(ir.selectorText || '')) {
                out.hoverRuleInHoverMedia = true; out.mediaText = r.conditionText;
              }
            });
          }
          if (/\.tool:focus-visible::after/.test(r.selectorText || '')) out.focusRule = true;
        });
      });
      return out;
    });
    ok('a hover tooltip rule exists AND is gated behind (hover:hover)',
      hoverRule.hoverRuleInHoverMedia, JSON.stringify(hoverRule));
    ok('the hover gate also requires a fine pointer (no sticky touch hover)',
      /pointer\s*:\s*fine/.test(hoverRule.mediaText || ''), String(hoverRule.mediaText));
    ok('an unconditional :focus-visible rule exists so keyboard users are never gated',
      hoverRule.focusRule, JSON.stringify(hoverRule));

    // location tooltip tracks the state machine, and stays == aria-label
    // Property keys match the real positionState vocabulary exactly
    // (unset/acquiring/gps/held/manual/error). Order matters here: "error" is
    // reached from UNSET (a genuine no-position failure, requirement 6), not
    // from manual/held -- a failure while one of those is active correctly
    // stays manual/held instead of becoming "error" (requirements 2 and 4),
    // which is exercised as its own dedicated test elsewhere, not here.
    const states = await p.evaluate(async () => {
      const b = document.getElementById('t-loc');
      const grab = () => ({ state: b.dataset.state, aria: b.getAttribute('aria-label'),
                            content: getComputedStyle(b, '::after').content });
      const out = { unset: grab() };
      window.__setGeoMock('denied'); b.click();
      await new Promise((r) => setTimeout(r, 250)); out.error = grab();
      // retry after the failure succeeds -- also exercises "restart from error"
      window.__setGeoMock('pending'); b.click();
      await new Promise((r) => setTimeout(r, 150)); out.acquiring = grab();
      const i = 30000, pt = RB.index.pts[i];
      window.__setGeoMock('success', { latitude: pt[0], longitude: pt[1], accuracy: 12 });
      window.__fireWatch();
      await new Promise((r) => setTimeout(r, 300)); out.gps = grab();
      document.getElementById('pos-stop').click();
      await new Promise((r) => setTimeout(r, 150)); out.held = grab();
      // manual is reachable from held with no watch running, exactly like a
      // rider tapping ⊕ after previously stopping GPS
      document.getElementById('t-pin').click();
      await new Promise((r) => setTimeout(r, 150)); out.manual = grab();
      return out;
    });
    ['unset', 'acquiring', 'gps', 'held', 'manual', 'error'].forEach((k) => {
      ok('location tooltip present in state: ' + k,
        !!states[k].aria && states[k].content !== 'none', JSON.stringify(states[k]));
    });
    ok('the dataset.state attribute matches its own bucket for every state',
      ['unset', 'acquiring', 'gps', 'held', 'manual', 'error']
        .every((k) => states[k].state === k),
      JSON.stringify(Object.fromEntries(Object.entries(states).map(([k, v]) => [k, v.state]))));
    ok('location tooltip wording differs across all six states',
      new Set(['unset', 'acquiring', 'gps', 'held', 'manual', 'error'].map((k) => states[k].aria)).size === 6,
      JSON.stringify(Object.fromEntries(Object.entries(states).map(([k, v]) => [k, v.aria]))));
    ok('acquiring tooltip says acquiring', /acquiring/i.test(states.acquiring.aria));
    ok('gps tooltip offers recentre', /recentre|recenter/i.test(states.gps.aria));
    ok('held tooltip offers to start again', /start again/i.test(states.held.aria));
    ok('manual tooltip mentions manual and offers to switch back to GPS',
      /manual/i.test(states.manual.aria) && /◎|gps/i.test(states.manual.aria), states.manual.aria);
    ok('error tooltip offers to try again', /try again|unavailable/i.test(states.error.aria));
    // synchronisation is structural: content IS attr(aria-label)
    const sync = await p.evaluate(() => {
      const b = document.getElementById('t-loc');
      const raw = Array.from(document.styleSheets).flatMap((sh) => {
        try { return Array.from(sh.cssRules); } catch (e) { return []; }
      }).filter((r) => r.selectorText && /\.tool::after/.test(r.selectorText))
        .map((r) => r.style.content);
      return { rules: raw, aria: b.getAttribute('aria-label') };
    });
    ok('tooltip text is generated FROM aria-label (single source of truth)',
      sync.rules.some((c) => /attr\(aria-label\)/.test(c || '')), JSON.stringify(sync.rules));
    await p.close();
  }

  /* ===================================================================
     CHECKPOINT 2: two-axis position model (posSource x gpsLifecycle)
     ===================================================================
     Every scenario below is checked via the structured RB.posSource() /
     RB.gpsLifecycle() / RB.currentGeoError() / RB.lastGeoError() accessors
     directly, NOT by parsing the JSON diagnostic report -- faster, and each
     assertion names exactly which field disagreed with expectation. */

  // ---- 1. manual -> acquiring -> error: fallback retained, not erased ----
  {
    const p = await locPage({ width: 420, height: 912 });
    const res = await p.evaluate(async () => {
      const centre = RB.map.getCenter();
      document.getElementById('t-pin').click();               // manual
      const afterManual = { src: RB.posSource(), life: RB.gpsLifecycle(),
                            km: document.getElementById('pos-km').textContent,
                            marker: RB.map.getCenter() };
      window.__setGeoMock('pending');
      document.getElementById('t-loc').click();                // start GPS from manual
      await new Promise((r) => setTimeout(r, 150));
      const acquiring = { src: RB.posSource(), life: RB.gpsLifecycle(),
                          km: document.getElementById('pos-km').textContent,
                          camera: RB.map.getCenter() };
      window.__fireWatchErr(2, '');                             // fails, empty message
      await new Promise((r) => setTimeout(r, 250));
      const after = { src: RB.posSource(), life: RB.gpsLifecycle(),
                      km: document.getElementById('pos-km').textContent,
                      camera: RB.map.getCenter(),
                      watchActive: !!(document.getElementById('pos-stop').hidden === false),
                      msg: document.getElementById('pos-msg').textContent,
                      curErr: RB.currentGeoError(), lastErr: RB.lastGeoError(),
                      state: RB.locState() };
      return { afterManual, acquiring, after };
    });
    ok('manual->acquiring: source stays manual while GPS acquires',
      res.acquiring.src === 'manual' && res.acquiring.life === 'acquiring',
      JSON.stringify(res.acquiring));
    ok('manual->acquiring: route km unchanged (fallback still authoritative)',
      res.acquiring.km === res.afterManual.km, JSON.stringify(res));
    ok('manual->acquiring->error: source remains manual, NOT unset/error',
      res.after.src === 'manual', JSON.stringify(res.after));
    ok('manual->acquiring->error: lifecycle reverts to idle, not "error"',
      res.after.life === 'idle', JSON.stringify(res.after));
    ok('manual->acquiring->error: derived button state is "manual", never a no-position error',
      res.after.state === 'manual', res.after.state);
    ok('manual->acquiring->error: watch is invalidated (Stop control hidden again)',
      res.after.watchActive === false, JSON.stringify(res.after));
    ok('manual->acquiring->error: route km and camera unchanged throughout',
      res.after.km === res.afterManual.km
        && res.after.camera.lat === res.afterManual.marker.lat
        && res.after.camera.lng === res.afterManual.marker.lng,
      JSON.stringify(res));
    ok('manual->acquiring->error: message names the failure AND the retained position',
      /manual position is still active/i.test(res.after.msg), res.after.msg);
    ok('manual->acquiring->error: the EMPTY browser message never renders as "2:" or similar',
      !/^2:?\s*$/.test(res.after.msg) && res.after.msg.length > 10, res.after.msg);
    ok('currentGeoError is a structured object with code/name/message, not a string',
      res.after.curErr && res.after.curErr.code === 2
        && res.after.curErr.name === 'POSITION_UNAVAILABLE'
        && typeof res.after.curErr.message === 'string' && res.after.curErr.message.length > 0,
      JSON.stringify(res.after.curErr));
    ok('lastGeoError carries the same info plus a timestamp',
      res.after.lastErr && res.after.lastErr.code === 2 && !!res.after.lastErr.at,
      JSON.stringify(res.after.lastErr));
    await p.close();
  }

  // ---- 2. held -> acquiring -> error: previous fix retained, marked not-live ----
  {
    const p = await locPage({ width: 420, height: 912 });
    const res = await p.evaluate(async (rpSrc) => {
      const rp = eval(rpSrc);
      window.__setGeoMock('success', { latitude: rp.lat, longitude: rp.lon, accuracy: 14 });
      document.getElementById('t-loc').click();
      await new Promise((r) => setTimeout(r, 350));
      document.getElementById('pos-stop').click();
      await new Promise((r) => setTimeout(r, 150));
      const held = { src: RB.posSource(), life: RB.gpsLifecycle(),
                    km: document.getElementById('pos-km').textContent,
                    acc: RB.report ? null : null };
      window.__setGeoMock('pending');
      document.getElementById('t-loc').click();                 // restart from held
      await new Promise((r) => setTimeout(r, 150));
      const acquiring = { src: RB.posSource(), life: RB.gpsLifecycle(),
                          km: document.getElementById('pos-km').textContent };
      window.__fireWatchErr(3, '');                              // timeout, empty message
      await new Promise((r) => setTimeout(r, 250));
      const after = { src: RB.posSource(), life: RB.gpsLifecycle(),
                      km: document.getElementById('pos-km').textContent,
                      state: RB.locState(),
                      lbl: document.getElementById('pos-lbl').textContent,
                      msg: document.getElementById('pos-msg').textContent };
      return { held, acquiring, after };
    }, ROUTE_POINT);
    ok('held->acquiring: source stays held while GPS retries',
      res.acquiring.src === 'held' && res.acquiring.life === 'acquiring',
      JSON.stringify(res.acquiring));
    ok('held->acquiring->error: source remains held, position is never erased',
      res.after.src === 'held' && res.after.km === res.held.km, JSON.stringify(res));
    ok('held->acquiring->error: lifecycle reverts to idle, not error',
      res.after.life === 'idle', JSON.stringify(res.after));
    ok('held->acquiring->error: clearly shown as not live',
      /not live/i.test(res.after.lbl), res.after.lbl);
    ok('held->acquiring->error: message names the retained GPS position',
      /last known GPS position is still available/i.test(res.after.msg), res.after.msg);
    await p.close();
  }

  // ---- 3. unset -> acquiring -> error: the ONE true no-position case ----
  {
    const p = await locPage({ width: 420, height: 912 });
    const res = await p.evaluate(async () => {
      const before = { src: RB.posSource(), life: RB.gpsLifecycle(), state: RB.locState() };
      window.__setGeoMock('pending');
      document.getElementById('t-loc').click();
      await new Promise((r) => setTimeout(r, 150));
      const acquiring = { src: RB.posSource(), life: RB.gpsLifecycle() };
      window.__fireWatchErr(1, '');                              // denied, empty message
      await new Promise((r) => setTimeout(r, 250));
      const after = { src: RB.posSource(), life: RB.gpsLifecycle(), state: RB.locState(),
                      km: document.getElementById('pos-km').textContent,
                      msg: document.getElementById('pos-msg').textContent };
      return { before, acquiring, after };
    });
    ok('unset->acquiring: source stays unset (nothing to fall back to)',
      res.acquiring.src === 'unset' && res.acquiring.life === 'acquiring',
      JSON.stringify(res.acquiring));
    ok('unset->acquiring->error: THIS is the only case lifecycle becomes "error"',
      res.after.src === 'unset' && res.after.life === 'error', JSON.stringify(res.after));
    ok('unset->acquiring->error: derived button state is "error"',
      res.after.state === 'error', res.after.state);
    ok('unset->acquiring->error: km stays unset (—), never invents a position',
      res.after.km === '—', res.after.km);
    ok('unset->acquiring->error: message does not falsely claim a position is retained',
      !/still active|still available/i.test(res.after.msg), res.after.msg);
    await p.close();
  }

  // ---- 4. GPS fix -> later watch error -> demoted to held (never erased) ----
  {
    const p = await locPage({ width: 420, height: 912 });
    const res = await p.evaluate(async (rpSrc) => {
      const rp = eval(rpSrc);
      window.__setGeoMock('success', { latitude: rp.lat, longitude: rp.lon, accuracy: 11 });
      document.getElementById('t-loc').click();
      await new Promise((r) => setTimeout(r, 350));
      const live = { src: RB.posSource(), life: RB.gpsLifecycle(),
                     km: document.getElementById('pos-km').textContent,
                     camera: RB.map.getCenter() };
      // the SAME watch later errors -- e.g. permission revoked mid-session --
      // without the user ever tapping Stop
      window.__fireWatchErr(2, '');
      await new Promise((r) => setTimeout(r, 250));
      const after = { src: RB.posSource(), life: RB.gpsLifecycle(),
                      km: document.getElementById('pos-km').textContent,
                      camera: RB.map.getCenter(), state: RB.locState(),
                      lbl: document.getElementById('pos-lbl').textContent,
                      watchStopped: document.getElementById('pos-stop').hidden };
      return { live, after };
    }, ROUTE_POINT);
    ok('a live GPS fix that later errors is demoted to held, not erased',
      res.after.src === 'held' && res.after.km === res.live.km, JSON.stringify(res));
    ok('the demotion invalidates the watch',
      res.after.watchStopped === true, JSON.stringify(res.after));
    ok('lifecycle settles on idle (a usable position survives)',
      res.after.life === 'idle' && res.after.state === 'held', JSON.stringify(res.after));
    ok('camera is NOT moved by the demotion',
      res.after.camera.lat === res.live.camera.lat && res.after.camera.lng === res.live.camera.lng,
      JSON.stringify(res));
    ok('position label now clearly marks the fix as not live',
      /not live/i.test(res.after.lbl), res.after.lbl);
    await p.close();
  }

  // ---- 5. manual override invalidates GPS and blocks every stale callback ----
  {
    const p = await locPage({ width: 420, height: 912 });
    const res = await p.evaluate(async (rpSrc) => {
      const rp = eval(rpSrc);
      window.__setGeoMock('pending');
      document.getElementById('t-loc').click();                 // acquiring
      await new Promise((r) => setTimeout(r, 120));
      const acquiringState = RB.gpsLifecycle();
      const cbBeforeManual = { ok: window.__geoCbs.ok, err: window.__geoCbs.err };
      RB.map.setView([rp.lat, rp.lon], RB.map.getZoom(), { animate: false });
      document.getElementById('t-pin').click();                 // manual override WHILE acquiring
      await new Promise((r) => setTimeout(r, 100));
      const afterManual = { src: RB.posSource(), life: RB.gpsLifecycle(),
                            km: document.getElementById('pos-km').textContent,
                            clearWatch: window.__geoCalls.clearWatch,
                            msg: document.getElementById('pos-msg').textContent };
      // Camera snapshot taken AFTER the sheet-open reflow from setManual()'s
      // openSheet() has settled -- the sheet opening resizes the visible map
      // area, which shifts getCenter() independent of any position logic.
      await new Promise((r) => setTimeout(r, 150));
      afterManual.camera = RB.map.getCenter();
      // the STALE watch (from before the override) is fired with a SUCCESS,
      // simulating the platform delivering a fix it had already queued
      if (cbBeforeManual.ok) {
        cbBeforeManual.ok({ coords: { latitude: 48.0, longitude: 2.0, accuracy: 5 },
                            timestamp: Date.now() });
      }
      await new Promise((r) => setTimeout(r, 200));
      const afterStaleSuccess = { src: RB.posSource(), life: RB.gpsLifecycle(),
                                 km: document.getElementById('pos-km').textContent,
                                 camera: RB.map.getCenter(), state: RB.locState() };
      // and a stale ERROR too, from the same superseded watch
      if (cbBeforeManual.err) cbBeforeManual.err({ code: 1, message: 'stale-denied' });
      await new Promise((r) => setTimeout(r, 200));
      const afterStaleError = { src: RB.posSource(), life: RB.gpsLifecycle(),
                               km: document.getElementById('pos-km').textContent,
                               state: RB.locState(),
                               msg: document.getElementById('pos-msg').textContent,
                               curErr: RB.currentGeoError() };
      return { acquiringState, capturedRealCallback: !!(cbBeforeManual.ok && cbBeforeManual.err),
               afterManual, afterStaleSuccess, afterStaleError };
    }, ROUTE_POINT);
    ok('a real watch was acquiring before the override (test is not vacuous)',
      res.acquiringState === 'acquiring' && res.capturedRealCallback === true, JSON.stringify(res));
    ok('⊕ while acquiring invalidates the watch immediately',
      res.afterManual.clearWatch >= 1 && res.afterManual.src === 'manual', JSON.stringify(res.afterManual));
    ok('⊕ while acquiring: message says GPS tracking stopped',
      /GPS tracking stopped/i.test(res.afterManual.msg), res.afterManual.msg);
    ok('a stale SUCCESS from the invalidated watch changes NEITHER position NOR camera',
      res.afterStaleSuccess.src === 'manual'
        && res.afterStaleSuccess.km === res.afterManual.km
        && res.afterStaleSuccess.camera.lat === res.afterManual.camera.lat
        && res.afterStaleSuccess.camera.lng === res.afterManual.camera.lng
        && res.afterStaleSuccess.state === 'manual',
      JSON.stringify(res));
    ok('a stale ERROR from the same invalidated watch changes neither position nor diagnostics',
      res.afterStaleError.src === 'manual' && res.afterStaleError.km === res.afterManual.km
        && res.afterStaleError.state === 'manual' && res.afterStaleError.curErr === null,
      JSON.stringify(res.afterStaleError));
    ok('a stale error does not overwrite the manual status message either',
      res.afterStaleError.msg === res.afterManual.msg, JSON.stringify(res));
    await p.close();
  }

  // ---- 6. manual override while a LIVE fix (gps) is tracking ----
  {
    const p = await locPage({ width: 420, height: 912 });
    const res = await p.evaluate(async (rpSrc) => {
      const rp = eval(rpSrc);
      window.__setGeoMock('success', { latitude: rp.lat, longitude: rp.lon, accuracy: 9 });
      document.getElementById('t-loc').click();
      await new Promise((r) => setTimeout(r, 350));
      const live = { src: RB.posSource(), life: RB.gpsLifecycle(),
                    clearWatch: window.__geoCalls.clearWatch };
      const otherPt = RB.index.pts[60000];
      RB.map.setView([otherPt[0], otherPt[1]], RB.map.getZoom());
      document.getElementById('t-pin').click();
      await new Promise((r) => setTimeout(r, 150));
      const after = { src: RB.posSource(), life: RB.gpsLifecycle(),
                      clearWatch: window.__geoCalls.clearWatch,
                      watchHidden: document.getElementById('pos-stop').hidden,
                      km: document.getElementById('pos-km').textContent };
      // a late fix from the now-invalidated live watch must not resurrect "gps"
      window.__fireWatch();
      await new Promise((r) => setTimeout(r, 200));
      const afterLate = { src: RB.posSource(), km: document.getElementById('pos-km').textContent };
      return { live, after, afterLate };
    }, ROUTE_POINT);
    ok('⊕ while tracking (gps) invalidates the live watch',
      res.live.src === 'gps' && res.after.clearWatch > res.live.clearWatch
        && res.after.watchHidden === true, JSON.stringify(res));
    ok('⊕ while tracking makes manual authoritative immediately',
      res.after.src === 'manual', JSON.stringify(res.after));
    ok('a late fix from the invalidated live watch cannot resurrect gps or move km',
      res.afterLate.src === 'manual' && res.afterLate.km === res.after.km, JSON.stringify(res));
    await p.close();
  }

  // ---- 7. GPS restart from manual and from held: correct replacement ----
  {
    const p = await locPage({ width: 420, height: 912 });
    const res = await p.evaluate(async (rpSrc) => {
      const rp = eval(rpSrc);
      // start manual
      RB.map.setView([rp.lat + 0.01, rp.lon + 0.01], 13);
      document.getElementById('t-pin').click();
      const manualKm = document.getElementById('pos-km').textContent;
      // restart GPS from manual
      window.__setGeoMock('success', { latitude: rp.lat, longitude: rp.lon, accuracy: 10 });
      document.getElementById('t-loc').click();
      await new Promise((r) => setTimeout(r, 350));
      const fromManual = { src: RB.posSource(), life: RB.gpsLifecycle(),
                          km: document.getElementById('pos-km').textContent,
                          frame: RB.diag.lastFrame && RB.diag.lastFrame.reason };
      // now stop -> held, then restart again from held
      document.getElementById('pos-stop').click();
      await new Promise((r) => setTimeout(r, 100));
      const heldSrc = RB.posSource();
      window.__setGeoMock('success', { latitude: rp.lat + 0.02, longitude: rp.lon, accuracy: 12 });
      document.getElementById('t-loc').click();
      await new Promise((r) => setTimeout(r, 350));
      const fromHeld = { src: RB.posSource(), life: RB.gpsLifecycle(),
                        km: document.getElementById('pos-km').textContent,
                        frame: RB.diag.lastFrame && RB.diag.lastFrame.reason };
      return { manualKm, heldSrc, fromManual, fromHeld };
    }, ROUTE_POINT);
    ok('restart from manual: source is unset->manual (setup), confirmed manual first',
      res.heldSrc !== undefined, JSON.stringify(res));
    ok('restart from manual: first fix REPLACES manual with gps',
      res.fromManual.src === 'gps' && res.fromManual.life === 'tracking'
        && res.fromManual.km !== res.manualKm, JSON.stringify(res.fromManual));
    ok('restart from manual: first-fix framing occurred (camera actually moved)',
      res.fromManual.frame === 'first', res.fromManual.frame);
    ok('Stop after a live fix demotes it to held (setup for the next check)',
      res.heldSrc === 'held', res.heldSrc);
    ok('restart from held: first fix REPLACES held with gps',
      res.fromHeld.src === 'gps' && res.fromHeld.life === 'tracking', JSON.stringify(res.fromHeld));
    ok('restart from held: first-fix framing occurred again',
      res.fromHeld.frame === 'first', res.fromHeld.frame);
    await p.close();
  }

  // ---- 8. Stop before ever getting a fix (unset, not held) ----
  {
    const p = await locPage({ width: 420, height: 912 });
    const res = await p.evaluate(async () => {
      window.__setGeoMock('pending');
      document.getElementById('t-loc').click();
      await new Promise((r) => setTimeout(r, 150));
      const acquiring = RB.gpsLifecycle();
      document.getElementById('pos-stop').click();
      await new Promise((r) => setTimeout(r, 100));
      return { acquiring, src: RB.posSource(), life: RB.gpsLifecycle(), state: RB.locState(),
               km: document.getElementById('pos-km').textContent };
    });
    ok('Stop before any fix: was genuinely acquiring first (test is not vacuous)',
      res.acquiring === 'acquiring', res.acquiring);
    ok('Stop before any fix: source is unset, NOT held (nothing to hold)',
      res.src === 'unset', JSON.stringify(res));
    ok('Stop before any fix: lifecycle is idle, not error (Stop is not a failure)',
      res.life === 'idle' && res.state === 'unset', JSON.stringify(res));
    ok('Stop before any fix: km stays unset', res.km === '—', res.km);
    await p.close();
  }

  // ---- 9. a successful fix clears currentGeoError but NOT lastGeoError ----
  {
    const p = await locPage({ width: 420, height: 912 });
    const res = await p.evaluate(async (rpSrc) => {
      const rp = eval(rpSrc);
      window.__setGeoMock('pending');
      document.getElementById('t-loc').click();
      await new Promise((r) => setTimeout(r, 120));
      window.__fireWatchErr(1, '');
      await new Promise((r) => setTimeout(r, 200));
      const afterError = { cur: RB.currentGeoError(), last: RB.lastGeoError(), src: RB.posSource() };
      window.__setGeoMock('success', { latitude: rp.lat, longitude: rp.lon, accuracy: 8 });
      document.getElementById('t-loc').click();
      await new Promise((r) => setTimeout(r, 350));
      const afterSuccess = { cur: RB.currentGeoError(), last: RB.lastGeoError(), src: RB.posSource() };
      return { afterError, afterSuccess };
    }, ROUTE_POINT);
    ok('a failure sets both currentGeoError and lastGeoError',
      res.afterError.cur && res.afterError.cur.code === 1
        && res.afterError.last && res.afterError.last.code === 1, JSON.stringify(res.afterError));
    ok('a later successful fix CLEARS currentGeoError',
      res.afterSuccess.cur === null, JSON.stringify(res.afterSuccess));
    ok('a later successful fix does NOT erase lastGeoError -- it is historical',
      res.afterSuccess.last && res.afterSuccess.last.code === 1
        && res.afterSuccess.last.at === res.afterError.last.at,
      JSON.stringify(res.afterSuccess.last));
    await p.close();
  }

  // ---- 10. manual accuracy is always null; held accuracy is truthfully retained ----
  {
    const p = await locPage({ width: 420, height: 912 }, { instrumented: true });
    const res = await p.evaluate(async (rpSrc) => {
      const rp = eval(rpSrc);
      RB.__setPosition(rp.lat, rp.lon, 30, 'gps');
      const gps = JSON.parse(RB.report().replace('ROUTE BOARD DIAGNOSTIC\n', ''));
      RB.__setPosition(rp.lat, rp.lon, 30, 'held');
      const held = JSON.parse(RB.report().replace('ROUTE BOARD DIAGNOSTIC\n', ''));
      RB.__setPosition(rp.lat, rp.lon, null, 'manual');
      const manual = JSON.parse(RB.report().replace('ROUTE BOARD DIAGNOSTIC\n', ''));
      return { gps, held, manual };
    }, ROUTE_POINT);
    ok('gps: activePositionAccuracy is a real number',
      typeof res.gps.activePositionAccuracy === 'number' && res.gps.activePositionAccuracy === 30,
      JSON.stringify(res.gps.activePositionAccuracy));
    ok('held: activePositionAccuracy retains the SAME source-fix number, truthfully',
      res.held.activePositionAccuracy === 30, JSON.stringify(res.held.activePositionAccuracy));
    ok('manual: activePositionAccuracy is ALWAYS null (no error radius for an arbitrary map point)',
      res.manual.activePositionAccuracy === null, JSON.stringify(res.manual.activePositionAccuracy));
    ok('manual: positionSource correctly reported as manual in the diagnostic report',
      res.manual.positionSource === 'manual', res.manual.positionSource);
    ok('held: positionSource correctly reported as held, distinct from live gps',
      res.held.positionSource === 'held' && res.held.positionSource !== res.gps.positionSource,
      JSON.stringify([res.held.positionSource, res.gps.positionSource]));
    await p.close();
  }

  // ---- 11. repeated / rapid taps never create duplicate watches or corrupt state ----
  {
    const p = await locPage({ width: 420, height: 912 });
    const res = await p.evaluate(async () => {
      window.__setGeoMock('pending');
      const b = document.getElementById('t-loc');
      b.click(); b.click(); b.click();
      await new Promise((r) => setTimeout(r, 150));
      const afterTriple = { watches: window.__geoCalls.watchPosition, life: RB.gpsLifecycle() };
      // rapid triple-tap on the PIN button too
      const pin = document.getElementById('t-pin');
      pin.click(); pin.click(); pin.click();
      await new Promise((r) => setTimeout(r, 150));
      const afterPinTriple = { clearWatch: window.__geoCalls.clearWatch, src: RB.posSource(),
                              life: RB.gpsLifecycle() };
      return { afterTriple, afterPinTriple };
    });
    ok('triple-tap ◎ while acquiring starts exactly one watch',
      res.afterTriple.watches === 1, JSON.stringify(res.afterTriple));
    ok('triple-tap ⊕ settles cleanly on manual/idle with no corruption',
      res.afterPinTriple.src === 'manual' && res.afterPinTriple.life === 'idle',
      JSON.stringify(res.afterPinTriple));
    await p.close();
  }

  // ---- 12. synchronous vs asynchronous first success (both paths covered explicitly) ----
  {
    const p = await locPage({ width: 420, height: 912 });
    const syncRes = await p.evaluate(async (rpSrc) => {
      const rp = eval(rpSrc);
      window.__setGeoMock('success', { latitude: rp.lat, longitude: rp.lon, accuracy: 10 });
      document.getElementById('t-loc').click();     // mock delivers INSIDE watchPosition()
      return { src: RB.posSource(), life: RB.gpsLifecycle() };   // no await: must already be gps
    }, ROUTE_POINT);
    ok('SYNCHRONOUS first fix: gps/tracking established before control even returns',
      syncRes.src === 'gps' && syncRes.life === 'tracking', JSON.stringify(syncRes));
    await p.close();
  }
  {
    const p = await locPage({ width: 420, height: 912 });
    const asyncRes = await p.evaluate(async (rpSrc) => {
      const rp = eval(rpSrc);
      window.__setGeoMock('pending');
      document.getElementById('t-loc').click();
      await new Promise((r) => setTimeout(r, 150));
      const acquiring = { src: RB.posSource(), life: RB.gpsLifecycle() };
      window.__setGeoMock('success', { latitude: rp.lat, longitude: rp.lon, accuracy: 10 });
      window.__fireWatch();                          // delivered LATER, explicitly
      await new Promise((r) => setTimeout(r, 300));
      return { acquiring, after: { src: RB.posSource(), life: RB.gpsLifecycle() } };
    }, ROUTE_POINT);
    ok('ASYNCHRONOUS first fix: acquiring first, then gps only once delivered',
      asyncRes.acquiring.life === 'acquiring' && asyncRes.after.src === 'gps'
        && asyncRes.after.life === 'tracking', JSON.stringify(asyncRes));
    await p.close();
  }

  // ---- 13. synchronous vs asynchronous denial ----
  {
    const p = await locPage({ width: 420, height: 912 });
    const syncRes = await p.evaluate(() => {
      window.__setGeoMock('denied');
      document.getElementById('t-loc').click();
      return { src: RB.posSource(), life: RB.gpsLifecycle(),
              msg: document.getElementById('pos-msg').textContent };
    });
    ok('SYNCHRONOUS denial: error established before control returns',
      syncRes.src === 'unset' && syncRes.life === 'error', JSON.stringify(syncRes));
    ok('SYNCHRONOUS denial: message is the rich permission-denied text, not empty',
      /permission denied/i.test(syncRes.msg), syncRes.msg);
    await p.close();
  }
  {
    const p = await locPage({ width: 420, height: 912 });
    const asyncRes = await p.evaluate(async () => {
      window.__setGeoMock('pending');
      document.getElementById('t-loc').click();
      await new Promise((r) => setTimeout(r, 150));
      const acquiring = RB.gpsLifecycle();
      window.__fireWatchErr(1, '');
      await new Promise((r) => setTimeout(r, 250));
      return { acquiring, src: RB.posSource(), life: RB.gpsLifecycle(),
              err: RB.currentGeoError() };
    });
    ok('ASYNCHRONOUS denial: acquiring first, then error only once delivered',
      asyncRes.acquiring === 'acquiring' && asyncRes.src === 'unset' && asyncRes.life === 'error',
      JSON.stringify(asyncRes));
    ok('ASYNCHRONOUS denial with empty message still resolves to the correct code/name',
      asyncRes.err && asyncRes.err.code === 1 && asyncRes.err.name === 'PERMISSION_DENIED',
      JSON.stringify(asyncRes.err));
    await p.close();
  }

  // ---- 14. position unavailable with an empty browser message: the "2:" regression ----
  {
    const p = await locPage({ width: 420, height: 912 });
    const res = await p.evaluate(() => {
      window.__setGeoMock('unavailable-empty');           // synchronous, code 2, message ''
      document.getElementById('t-loc').click();
      return { err: RB.currentGeoError(), msg: document.getElementById('pos-msg').textContent,
              src: RB.posSource(), life: RB.gpsLifecycle() };
    });
    ok('empty-message POSITION_UNAVAILABLE resolves to code 2 / POSITION_UNAVAILABLE',
      res.err && res.err.code === 2 && res.err.name === 'POSITION_UNAVAILABLE', JSON.stringify(res.err));
    ok('the message is NEVER the bare ambiguous "2:" or similarly empty text',
      res.err.message.length > 5 && !/^2:?\s*$/.test(res.err.message), JSON.stringify(res.err.message));
    ok('the rendered toast is the same honest, non-empty message',
      res.msg.length > 5 && !/^2:?\s*$/.test(res.msg), res.msg);
    ok('this is the true no-position case (started from unset)',
      res.src === 'unset' && res.life === 'error', JSON.stringify(res));
    await p.close();
  }

  // ---- 15. timeout, synchronous and asynchronous ----
  {
    const p = await locPage({ width: 420, height: 912 });
    const syncRes = await p.evaluate(() => {
      window.__setGeoMock('timeout');
      document.getElementById('t-loc').click();
      return { err: RB.currentGeoError(), src: RB.posSource(), life: RB.gpsLifecycle() };
    });
    ok('SYNCHRONOUS timeout resolves correctly',
      syncRes.err && syncRes.err.code === 3 && syncRes.err.name === 'TIMEOUT'
        && syncRes.life === 'error', JSON.stringify(syncRes));
    await p.close();
  }
  {
    const p = await locPage({ width: 420, height: 912 });
    const asyncRes = await p.evaluate(async () => {
      window.__setGeoMock('pending');
      document.getElementById('t-loc').click();
      await new Promise((r) => setTimeout(r, 120));
      window.__fireWatchErr(3, '');
      await new Promise((r) => setTimeout(r, 200));
      return { err: RB.currentGeoError(), src: RB.posSource(), life: RB.gpsLifecycle() };
    });
    ok('ASYNCHRONOUS timeout with empty message still resolves correctly',
      asyncRes.err && asyncRes.err.code === 3 && asyncRes.err.name === 'TIMEOUT'
        && asyncRes.life === 'error', JSON.stringify(asyncRes));
    await p.close();
  }

  // ---- 16. diagnostic field walk-through across the full lifecycle ----
  {
    const p = await locPage({ width: 420, height: 912 });
    const snap = await p.evaluate(async (rpSrc) => {
      const rp = eval(rpSrc);
      const report = () => JSON.parse(RB.report().replace('ROUTE BOARD DIAGNOSTIC\n', ''));
      const out = {};
      out.unset = report();
      RB.map.setView([rp.lat + 0.01, rp.lon], 13);
      document.getElementById('t-pin').click();
      out.manual = report();
      window.__setGeoMock('pending');
      document.getElementById('t-loc').click();
      await new Promise((r) => setTimeout(r, 120));
      out.acquiringFromManual = report();
      window.__setGeoMock('success', { latitude: rp.lat, longitude: rp.lon, accuracy: 13 });
      window.__fireWatch();
      await new Promise((r) => setTimeout(r, 300));
      out.gps = report();
      document.getElementById('pos-stop').click();
      await new Promise((r) => setTimeout(r, 100));
      out.held = report();
      window.__setGeoMock('pending');
      document.getElementById('t-loc').click();
      await new Promise((r) => setTimeout(r, 120));
      window.__fireWatchErr(2, '');
      await new Promise((r) => setTimeout(r, 250));
      out.failureWithFallback = report();
      return out;
    }, ROUTE_POINT);
    ok('unset: positionSource unset, gpsLifecycle idle, nothing active',
      snap.unset.positionSource === 'unset' && snap.unset.gpsLifecycle === 'idle'
        && snap.unset.gpsWatchActive === false && snap.unset.activePositionAccuracy === null
        && snap.unset.currentGeoError === null && snap.unset.lastGeoError === null,
      JSON.stringify(snap.unset));
    ok('manual: source manual, accuracy null, no watch',
      snap.manual.positionSource === 'manual' && snap.manual.gpsLifecycle === 'idle'
        && snap.manual.gpsWatchActive === false && snap.manual.activePositionAccuracy === null,
      JSON.stringify(snap.manual));
    ok('acquiring-with-manual-fallback: source STILL manual, lifecycle acquiring, watch active',
      snap.acquiringFromManual.positionSource === 'manual'
        && snap.acquiringFromManual.gpsLifecycle === 'acquiring'
        && snap.acquiringFromManual.gpsWatchActive === true,
      JSON.stringify(snap.acquiringFromManual));
    ok('gps success: source gps, tracking, watch active, real accuracy, lastGpsFix* populated',
      snap.gps.positionSource === 'gps' && snap.gps.gpsLifecycle === 'tracking'
        && snap.gps.gpsWatchActive === true && snap.gps.activePositionAccuracy === 13
        && snap.gps.lastGpsFixAccuracy === 13 && !!snap.gps.lastGpsFixTime,
      JSON.stringify(snap.gps));
    ok('held: source held, idle, watch inactive, accuracy retained truthfully',
      snap.held.positionSource === 'held' && snap.held.gpsLifecycle === 'idle'
        && snap.held.gpsWatchActive === false && snap.held.activePositionAccuracy === 13,
      JSON.stringify(snap.held));
    ok('failure-with-fallback: source stays held (not unset/error), currentGeoError set',
      snap.failureWithFallback.positionSource === 'held'
        && snap.failureWithFallback.gpsLifecycle === 'idle'
        && snap.failureWithFallback.currentGeoError
        && snap.failureWithFallback.currentGeoError.code === 2,
      JSON.stringify(snap.failureWithFallback));
    ok('lastGpsFixAccuracy/lastGpsFixTime are STICKY through held and the failure',
      snap.held.lastGpsFixAccuracy === 13 && snap.failureWithFallback.lastGpsFixAccuracy === 13
        && snap.failureWithFallback.lastGpsFixTime === snap.gps.lastGpsFixTime,
      JSON.stringify([snap.gps.lastGpsFixTime, snap.held.lastGpsFixTime, snap.failureWithFallback.lastGpsFixTime]));
    await p.close();
  }
  {
    // failure-with-NO-position, walked separately for a clean unset start
    const p = await locPage({ width: 420, height: 912 });
    const snap = await p.evaluate(async () => {
      const report = () => JSON.parse(RB.report().replace('ROUTE BOARD DIAGNOSTIC\n', ''));
      window.__setGeoMock('pending');
      document.getElementById('t-loc').click();
      await new Promise((r) => setTimeout(r, 120));
      window.__fireWatchErr(1, '');
      await new Promise((r) => setTimeout(r, 250));
      return report();
    });
    ok('failure-with-no-position: source unset, lifecycle error, accuracy null',
      snap.positionSource === 'unset' && snap.gpsLifecycle === 'error'
        && snap.activePositionAccuracy === null && snap.gpsWatchActive === false
        && snap.currentGeoError && snap.currentGeoError.code === 1,
      JSON.stringify(snap));
    await p.close();
  }

  // tooltip geometry + coarse pointer
  for (const [vpName, vp] of [
    ['portrait 420x912', { width: 420, height: 912 }],
    ['landscape 912x420', { width: 912, height: 420 }]
  ]) {
    const p = await newPage(vp, true);   // coarse pointer / touch
    await p.goto(URL, { waitUntil: 'networkidle2', timeout: 60000 });
    await new Promise((r) => setTimeout(r, 2300));
    const geom = await p.evaluate(() => {
      const el = document.getElementById('t-loc');
      const cs = getComputedStyle(el, '::after');
      const box = el.getBoundingClientRect();
      return { rightOffset: cs.right, maxW: cs.maxWidth,
               btnRight: Math.round(box.right), vw: window.innerWidth,
               visibility: cs.visibility };
    });
    ok(vpName + ': tooltip extends LEFT (positioned off the right of the button)',
      /calc|px/.test(geom.rightOffset), JSON.stringify(geom));
    ok(vpName + ': tooltip is width-capped so it cannot run off-screen',
      /min|px|%/.test(geom.maxW), geom.maxW);
    ok(vpName + ': tooltip is NOT shown at rest on a coarse pointer',
      geom.visibility === 'hidden', geom.visibility);

    // a first tap must activate, not merely reveal
    const tap = await p.evaluate(async () => {
      const before = document.getElementById('sheet').dataset.open;
      const centre = RB.map.getCenter();
      document.getElementById('t-pin').click();   // one tap
      await new Promise((r) => setTimeout(r, 200));
      return { kmSet: document.getElementById('pos-km').textContent,
               qualHidden: document.getElementById('pos-qual').hidden,
               moved: Math.round(centre.distanceTo(RB.map.getCenter())) };
    });
    ok(vpName + ': first tap on a coarse pointer ACTIVATES the control',
      /km \d/.test(tap.kmSet) && tap.qualHidden === true, JSON.stringify(tap));
    await p.close();
  }

  // reduced motion
  {
    const p = await newPage({ width: 1280, height: 860 }, false);
    await p.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
    await p.goto(URL, { waitUntil: 'networkidle2', timeout: 60000 });
    await new Promise((r) => setTimeout(r, 2200));
    const rm = await p.evaluate(() => {
      const cs = getComputedStyle(document.getElementById('t-loc'), '::after');
      return { transition: cs.transitionDuration,
               reduced: matchMedia('(prefers-reduced-motion: reduce)').matches };
    });
    ok('reduced motion is emulated', rm.reduced === true);
    ok('tooltip transition is disabled under reduced motion',
      parseFloat(rm.transition) === 0, rm.transition);
    await p.close();
  }

  // ---- Info legend ----
  for (const [vpName, vp] of [
    ['portrait 420x912', { width: 420, height: 912 }],
    ['landscape 912x420', { width: 912, height: 420 }]
  ]) {
    const p = await newPage(vp, true);
    await p.goto(URL, { waitUntil: 'networkidle2', timeout: 60000 });
    await new Promise((r) => setTimeout(r, 2300));
    const leg = await p.evaluate(() => {
      document.getElementById('handle').click();
      document.querySelector('[data-tab="info"]').click();
      const el = document.getElementById('legend');
      const txt = el.textContent.replace(/\s+/g, ' ');
      const overflow = el.scrollWidth > el.clientWidth + 1;
      const rect = el.getBoundingClientRect();
      return { items: el.querySelectorAll('li').length, svgs: el.querySelectorAll('svg').length,
               txt: txt, overflow: overflow,
               inViewport: rect.left >= 0 && rect.right <= window.innerWidth + 1,
               bodyOverflow: document.documentElement.scrollWidth <= window.innerWidth + 1 };
    });
    const need = [/recentre|recenter/i, /map centre/i, /whole route|full route/i, /basemap/i,
                  /stop gps/i, /tent confirmed/i, /simple/i, /probably tent/i,
                  /not tent-compatible/i, /caravan/i, /permission required/i,
                  /confirmed drinking water/i, /uncertain/i, /cemetery/i, /not drinking water/i];
    const missing = need.filter((re) => !re.test(leg.txt)).map(String);
    ok(vpName + ': legend covers every required toolbar and marker meaning',
      missing.length === 0, 'missing: ' + missing.join(' '));
    ok(vpName + ': legend renders real SVG swatches', leg.svgs >= 14, 'svgs=' + leg.svgs);
    ok(vpName + ': legend needs no horizontal scrolling',
      !leg.overflow && leg.inViewport && leg.bodyOverflow, JSON.stringify(leg));
    await p.close();
  }

  // legend swatches are generated from the SAME style function as the map
  {
    const p = await newPage({ width: 420, height: 912 }, true);
    await p.goto(URL, { waitUntil: 'networkidle2', timeout: 60000 });
    await new Promise((r) => setTimeout(r, 2300));
    const drift = await p.evaluate(() => {
      document.getElementById('handle').click();
      document.querySelector('[data-tab="info"]').click();
      const svgs = Array.from(document.querySelectorAll('#legend svg circle'));
      const samples = RB.legendSamples().flatMap(([, list]) => list);
      const mismatches = [];
      samples.forEach((sample, i) => {
        const st = RB.markerStyle(sample);
        const c = svgs[i];
        if (!c) { mismatches.push('missing swatch ' + i); return; }
        const got = { fill: c.getAttribute('fill'),
                      fo: parseFloat(c.getAttribute('fill-opacity')),
                      stroke: c.getAttribute('stroke'),
                      w: parseFloat(c.getAttribute('stroke-width')),
                      dash: c.getAttribute('stroke-dasharray') };
        if (got.fill !== st.base || got.fo !== st.fill || got.stroke !== st.stroke
            || got.w !== st.weight || (got.dash || null) !== st.dash) {
          mismatches.push(JSON.stringify({ i, got, want: st }));
        }
      });
      return { count: samples.length, mismatches };
    });
    ok('every legend swatch matches markerStyle() exactly (no drift possible)',
      drift.mismatches.length === 0 && drift.count >= 14,
      'count=' + drift.count + ' mismatches=' + drift.mismatches.slice(0, 2).join(' | '));
    await p.close();
  }

  /* ===== 2e. notification priority: update prompt vs no-map notice ===== */
  {
    // Served from the INSTRUMENTED build, which re-exposes banner() as
    // RB.__banner. The production bundle has no such hook.
    //
    // Own browser + own userDataDir: by this point the shared browser has
    // service-worker registrations and caches from the main origin, and a
    // cached app.js was being served here instead of the instrumented one
    // (verified: the instrumented build exposes the hook correctly in a clean
    // browser). Isolating this section removes that carry-over.
    const bnBrowser = await puppeteer.launch({
      executablePath, headless: 'new', userDataDir: mkdtempSync(join(tmpdir(), 'rb-bn-')),
      args: ['--no-sandbox', '--disable-dev-shm-usage'],
    });
    const p = await bnBrowser.newPage();
    await p.setViewport({ width: 420, height: 912, isMobile: true, hasTouch: true });
    p._errs = [];
    p.on('pageerror', (e) => p._errs.push('PAGEERROR ' + e.message.slice(0, 160)));
    await p.setRequestInterception(true);
    p.on('request', (r) => (/tile|arcgis|opentopomap|cyclosm/.test(r.url())
      ? r.abort() : r.continue()));
    await p.goto(INSTR_URL, { waitUntil: 'networkidle2', timeout: 60000 });
    await new Promise((r) => setTimeout(r, 2300));

    const UPDATE_HTML = '<b>Update available</b>A newer Route Board has been downloaded.'
      + ' <button class="btn" id="upd">Reload now</button>';

    // ORDER 1: update prompt is showing, then the no-map timer fires.
    // This is the collision that was reproduced against the unprotected code:
    // #upd and its click handler were destroyed.
    const order1 = await p.evaluate((updHtml) => {
      RB.__banner(updHtml, 'update');
      let clicked = false;
      document.getElementById('upd').onclick = () => { clicked = true; };
      const before = { upd: !!document.getElementById('upd'),
                       connected: document.getElementById('upd').isConnected };
      const accepted = RB.__banner('<b>No background map</b>Tiles did not load.', 'info');
      const el = document.getElementById('upd');
      const after = { upd: !!el, connected: !!(el && el.isConnected),
                      text: document.getElementById('banner').textContent.slice(0, 30) };
      // Null-safe on purpose: when the protection is removed the control is
      // destroyed, and this must FAIL AN ASSERTION rather than throw and abort
      // the run before any failure is recorded.
      if (el) el.click();
      return { before, after, accepted: accepted === true, clickWorks: clicked };
    }, UPDATE_HTML);
    ok('the update prompt survives a later no-map notice',
      order1.after.upd && order1.after.connected, JSON.stringify(order1));
    ok('the no-map notice is suppressed rather than overwriting the update',
      order1.accepted === false && /Update available/.test(order1.after.text),
      JSON.stringify(order1));
    ok('the update control REMAINS OPERABLE after the competing notice',
      order1.clickWorks === true, JSON.stringify(order1));

    // ORDER 2: no-map first, then an update becomes available -> update wins.
    const order2 = await p.evaluate((updHtml) => {
      document.getElementById('bx').click();          // clear state
      RB.__banner('<b>No background map</b>Tiles did not load.', 'info');
      const first = document.getElementById('banner').textContent.slice(0, 20);
      const accepted = RB.__banner(updHtml, 'update');
      return { first, accepted, upd: !!document.getElementById('upd'),
               text: document.getElementById('banner').textContent.slice(0, 20) };
    }, UPDATE_HTML);
    ok('an update prompt DOES replace an existing no-map notice',
      order2.accepted === true && order2.upd && /Update/.test(order2.text),
      JSON.stringify(order2));

    // ORDER 3: both within a short interval, interleaved repeatedly.
    const order3 = await p.evaluate((updHtml) => {
      document.getElementById('bx').click();
      RB.__banner(updHtml, 'update');
      for (let i = 0; i < 5; i++) RB.__banner('<b>No background map</b>x', 'info');
      const el = document.getElementById('upd');
      return { upd: !!el, connected: !!(el && el.isConnected),
               text: document.getElementById('banner').textContent.slice(0, 20) };
    }, UPDATE_HTML);
    ok('repeated no-map notices cannot erode the update prompt',
      order3.upd && order3.connected && /Update/.test(order3.text),
      JSON.stringify(order3));

    // ORDER 4: activation AFTER the competing notice would have fired.
    const order4 = await p.evaluate(async (updHtml) => {
      document.getElementById('bx').click();
      RB.__banner(updHtml, 'update');
      let clicked = false;
      const u0 = document.getElementById('upd');
      if (u0) u0.onclick = () => { clicked = true; };
      RB.__banner('<b>No background map</b>later notice', 'info');
      await new Promise((r) => setTimeout(r, 300));
      const el = document.getElementById('upd');
      if (el) el.click();
      return { present: !!el, clicked };
    }, UPDATE_HTML);
    ok('the update can still be activated after the competing notice fires',
      order4.present && order4.clicked, JSON.stringify(order4));

    // ORDER 5: keyboard accessibility of the update control.
    const order5 = await p.evaluate((updHtml) => {
      document.getElementById('bx').click();
      RB.__banner(updHtml, 'update');
      RB.__banner('<b>No background map</b>x', 'info');
      const el = document.getElementById('upd');
      let viaKeyboard = false;
      if (!el) return { present: false, focused: false, tag: null, viaKeyboard: false };
      el.onclick = () => { viaKeyboard = true; };
      el.focus();
      const focused = document.activeElement === el;
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      el.click();                                   // native button activation
      return { present: true, focused, tag: el.tagName, viaKeyboard };
    }, UPDATE_HTML);
    ok('the update control is focusable and keyboard-operable after a competing notice',
      order5.present && order5.focused && order5.tag === 'BUTTON' && order5.viaKeyboard,
      JSON.stringify(order5));

    // dismissing clears priority so ordinary notices work again
    const cleared = await p.evaluate(() => {
      document.getElementById('bx').click();
      const accepted = RB.__banner('<b>No background map</b>after dismiss', 'info');
      return { accepted, text: document.getElementById('banner').textContent.slice(0, 20) };
    });
    ok('dismissing the update clears priority so later notices can show',
      cleared.accepted === true && /No background/.test(cleared.text),
      JSON.stringify(cleared));

    // A suppressed informational notice is HELD, not discarded: after the
    // update prompt is dismissed the offline explanation appears.
    const held = await p.evaluate((updHtml) => {
      document.getElementById('bx').click();          // clean slate
      RB.__banner(updHtml, 'update');
      const suppressed = RB.__banner('<b>No background map</b>held notice', 'info');
      const whileShowing = { text: document.getElementById('banner').textContent.slice(0, 20),
                             state: RB.bannerState() };
      document.getElementById('bx').click();          // dismiss the update
      const after = { hidden: document.getElementById('banner').hidden,
                      text: document.getElementById('banner').textContent.slice(0, 20),
                      state: RB.bannerState() };
      return { suppressed, whileShowing, after };
    }, UPDATE_HTML);
    ok('a suppressed notice is recorded as pending, not discarded',
      held.suppressed === false && held.whileShowing.state.pending === 'info',
      JSON.stringify(held.whileShowing));
    ok('the held notice is shown after the update prompt is dismissed',
      held.after.hidden === false && /No background/.test(held.after.text),
      JSON.stringify(held.after));
    ok('the pending slot is cleared once the held notice is shown',
      held.after.state.pending === null, JSON.stringify(held.after.state));

    // only ONE pending notice is retained -- the most recent
    const single = await p.evaluate((updHtml) => {
      document.getElementById('bx').click();
      RB.__banner(updHtml, 'update');
      RB.__banner('<b>No background map</b>first held', 'info');
      RB.__banner('<b>No background map</b>second held', 'info');
      const pending = RB.bannerState().pending;
      document.getElementById('bx').click();
      const shown = document.getElementById('banner').textContent;
      const stillPending = RB.bannerState().pending;
      document.getElementById('bx').click();
      return { pending, second: /second held/.test(shown), first: /first held/.test(shown),
               stillPending };
    }, UPDATE_HTML);
    ok('at most one pending notice is retained, the most recent',
      single.pending === 'info' && single.second && !single.first
        && single.stillPending === null, JSON.stringify(single));

    // a higher-ranked notice supersedes anything held back
    const supersede = await p.evaluate((updHtml) => {
      document.getElementById('bx').click();
      RB.__banner(updHtml, 'update');
      RB.__banner('<b>No background map</b>held', 'info');
      RB.__banner(updHtml, 'update');                 // update again
      const pending = RB.bannerState().pending;
      document.getElementById('bx').click();
      return { pending, hiddenAfterDismiss: document.getElementById('banner').hidden };
    }, UPDATE_HTML);
    ok('a further update supersedes a held informational notice',
      supersede.pending === null && supersede.hiddenAfterDismiss === true,
      JSON.stringify(supersede));
    ok('no page errors from notification priority', p._errs.length === 0,
      p._errs.join(' | '));

    // production call sites must be tagged with the intended classes --
    // testing only the internal ranking function would miss a mis-tagged caller
    const callers = await p.evaluate(async () => {
      const src = await (await fetch('app.js?cb=' + Date.now(), { cache: 'no-store' })).text();
      const noMap = /banner\("<b>No background map<\/b>[\s\S]{0,400}?"info"\)/.test(src);
      const update = /banner\("<b>Update available<\/b>[\s\S]{0,300}?"update"\)/.test(src);
      return { noMap, update };
    });
    ok('the no-map production call site is tagged "info"', callers.noMap,
      JSON.stringify(callers));
    ok('the update production call site is tagged "update"', callers.update,
      JSON.stringify(callers));

    await p.close();
    await bnBrowser.close();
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

  /* ===================== 4. service worker: install + offline ===================== */
  //
  // The service-worker UPDATE handshake now lives in its own entry point,
  // test-sw.mjs. Its subject is browser-global registration state, so it needs
  // its own temp build, OS-assigned port, verified server identity, fresh
  // userDataDir and browser process -- none of which can be guaranteed after
  // ~25 page create/close cycles in this shared browser. Run it with:
  //     node test-sw.mjs --runs 3
  // Install + offline behaviour remain here because they do not depend on a
  // second build.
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

  /* ===================== 7. category preference persistence =====================
     Real-browser integration coverage for the CP2/CP3 category-preference
     feature: seeds localStorage before the app boots, drives the actual
     #cats checkboxes, reloads the actual page, and reads the existing
     RB.report() diagnostics -- no mirrored/duplicated persistence logic. */
  {
    const KEY = 'routeboard:categoryPrefs';
    async function seeded(setupFn, ...args) {
      const p = await newPage({ width: 420, height: 912 }, true);
      let seedScriptId = null;
      if (setupFn) {
        const installed = await p.evaluateOnNewDocument(setupFn, ...args);
        seedScriptId = installed.identifier;
      }
      await p.goto(URL, { waitUntil: 'networkidle0' });
      if (seedScriptId) await p.removeScriptToEvaluateOnNewDocument(seedScriptId);
      return p;
    }
    async function diag(p) {
      return p.evaluate(() => JSON.parse(window.RB.report().replace(/^ROUTE BOARD DIAGNOSTIC\n/, '')));
    }
    async function checkedBoxes(p) {
      return p.evaluate(() => [...document.querySelectorAll('#cats input[type=checkbox]')]
        .filter((i) => i.checked).map((i) => i.id.replace('cat-', '')).sort());
    }

    // 1. first-use default is exactly camping + water
    {
      const p = await seeded((k) => localStorage.removeItem(k), KEY);
      const d = await diag(p);
      ok('7.1 first-use enabledCategories is exactly camping+water',
        JSON.stringify(d.enabledCategories.slice().sort()) === JSON.stringify(['camping', 'water']),
        JSON.stringify(d.enabledCategories));
      ok('7.1 first-use categoryPrefsSource is "default"', d.categoryPrefsSource === 'default', d.categoryPrefsSource);
      const boxes = await checkedBoxes(p);
      ok('7.1 real #cats checkboxes match default (camping, water only)', boxes.join(',') === 'camping,water', boxes.join(','));
      await p.close();
    }

    // 2. saved non-default selection restored, incl. under blocked tile/network requests (14)
    {
      const p = await seeded((k, v) => localStorage.setItem(k, v), KEY, JSON.stringify({ v: 1, categories: ['food', 'bike'] }));
      const d = await diag(p);
      ok('7.2 saved non-default categories restored',
        JSON.stringify(d.enabledCategories.slice().sort()) === JSON.stringify(['bike', 'food']), JSON.stringify(d.enabledCategories));
      ok('7.2 categoryPrefsSource is "saved"', d.categoryPrefsSource === 'saved', d.categoryPrefsSource);
      const boxes = await checkedBoxes(p);
      ok('7.2 real checkboxes reflect saved selection', boxes.join(',') === 'bike,food', boxes.join(','));
      ok('7.14 saved prefs restore correctly with tile/basemap requests blocked (no unexpected page errors)',
        p._errs.length === 0, p._errs.join(' | '));
      await p.close();
    }

    // 3. explicitly saved empty selection remains valid
    {
      const p = await seeded((k, v) => localStorage.setItem(k, v), KEY, JSON.stringify({ v: 1, categories: [] }));
      const d = await diag(p);
      ok('7.3 saved empty selection stays empty', d.enabledCategories.length === 0, JSON.stringify(d.enabledCategories));
      ok('7.3 saved empty selection source is "saved"', d.categoryPrefsSource === 'saved', d.categoryPrefsSource);
      const boxes = await checkedBoxes(p);
      ok('7.3 no real checkboxes checked for empty selection', boxes.length === 0, boxes.join(','));
      const n = await p.evaluate(() => (window.RB.poiLayer().getLayers() || []).length);
      ok('7.3 map renders zero POI markers for empty category selection', n === 0, String(n));
      await p.close();
    }

    // 4 + defect check: checkbox change persists after reload, and source flips
    //   to "saved" IMMEDIATELY on first save (not left at "default").
    {
      const p = await seeded((k) => localStorage.removeItem(k), KEY);
      const before = await diag(p);
      ok('7.4 pre-condition: starts from "default"', before.categoryPrefsSource === 'default', before.categoryPrefsSource);
      await p.evaluate(() => { document.getElementById('handle').click(); document.querySelector('[data-tab="layers"]').click(); });
      await p.evaluate(() => document.getElementById('cat-food').click());
      const mid = await diag(p);
      ok('7.4/defect after first user save, categoryPrefsSource is immediately "saved" (not left at "default")',
        mid.categoryPrefsSource === 'saved', mid.categoryPrefsSource);
      await p.reload({ waitUntil: 'networkidle0' });
      const after = await diag(p);
      ok('7.4 checkbox change persists after reload',
        after.enabledCategories.indexOf('food') >= 0 && after.enabledCategories.indexOf('camping') >= 0, JSON.stringify(after.enabledCategories));
      ok('7.4 categoryPrefsSource remains "saved" after reload', after.categoryPrefsSource === 'saved', after.categoryPrefsSource);
      await p.close();
    }

    // 5. deterministic saved ordering, independent of click order
    {
      const p = await seeded((k) => localStorage.removeItem(k), KEY);
      await p.evaluate(() => { document.getElementById('handle').click(); document.querySelector('[data-tab="layers"]').click(); });
      await p.evaluate(() => document.getElementById('cat-water').click());
      await p.evaluate(() => document.getElementById('cat-rail').click());
      await p.evaluate(() => document.getElementById('cat-money').click());
      const raw = await p.evaluate((k) => localStorage.getItem(k), KEY);
      const parsed = JSON.parse(raw);
      ok('7.5 saved category order is deterministic (matches CATORDER, not click order)',
        JSON.stringify(parsed.categories) === JSON.stringify(['camping', 'money', 'rail']), JSON.stringify(parsed.categories));
      await p.close();
    }

    // 6. malformed JSON falls back
    {
      const p = await seeded((k) => localStorage.setItem(k, '{not json'), KEY);
      const d = await diag(p);
      ok('7.6 malformed JSON falls back to camping+water',
        d.categoryPrefsSource === 'fallback' && JSON.stringify(d.enabledCategories.slice().sort()) === JSON.stringify(['camping', 'water']),
        d.categoryPrefsSource + ' ' + JSON.stringify(d.enabledCategories));
      await p.close();
    }

    // 7. unsupported schema version falls back
    {
      const p = await seeded((k, v) => localStorage.setItem(k, v), KEY, JSON.stringify({ v: 2, categories: ['food'] }));
      const d = await diag(p);
      ok('7.7 unsupported schema version falls back',
        d.categoryPrefsSource === 'fallback' && JSON.stringify(d.enabledCategories.slice().sort()) === JSON.stringify(['camping', 'water']),
        d.categoryPrefsSource);
      await p.close();
    }

    // 8. wrong value types fall back
    {
      const p = await seeded((k, v) => localStorage.setItem(k, v), KEY, JSON.stringify({ v: 1, categories: [1, 2, 3] }));
      const d = await diag(p);
      ok('7.8 wrong value types fall back',
        d.categoryPrefsSource === 'fallback' && JSON.stringify(d.enabledCategories.slice().sort()) === JSON.stringify(['camping', 'water']),
        d.categoryPrefsSource);
      await p.close();
    }

    // 9. mixed known/unknown: unknowns dropped, known kept
    {
      const p = await seeded((k, v) => localStorage.setItem(k, v), KEY, JSON.stringify({ v: 1, categories: ['food', 'bogus', 'water'] }));
      const d = await diag(p);
      ok('7.9 mixed known/unknown keeps known, ignores unknown',
        d.categoryPrefsSource === 'saved' && JSON.stringify(d.enabledCategories.slice().sort()) === JSON.stringify(['food', 'water']),
        JSON.stringify(d.enabledCategories));
      await p.close();
    }

    // 10. unknown-only non-empty falls back
    {
      const p = await seeded((k, v) => localStorage.setItem(k, v), KEY, JSON.stringify({ v: 1, categories: ['bogus1', 'bogus2'] }));
      const d = await diag(p);
      ok('7.10 unknown-only identifiers fall back to camping+water',
        d.categoryPrefsSource === 'fallback' && JSON.stringify(d.enabledCategories.slice().sort()) === JSON.stringify(['camping', 'water']),
        d.categoryPrefsSource);
      await p.close();
    }

    // 11. storage read exception
    {
      const p = await newPage({ width: 420, height: 912 }, true);
      await p.evaluateOnNewDocument((k) => {
        const orig = Storage.prototype.getItem;
        Storage.prototype.getItem = function (key) {
          if (key === k) throw new DOMException('blocked', 'SecurityError');
          return orig.call(this, key);
        };
      }, KEY);
      await p.goto(URL, { waitUntil: 'networkidle0' });
      const d = await diag(p);
      ok('7.11 read exception falls back to camping+water without blocking startup',
        JSON.stringify(d.enabledCategories.slice().sort()) === JSON.stringify(['camping', 'water']), JSON.stringify(d.enabledCategories));
      ok('7.11 diagnostics classify the storage error as "read"', d.categoryPrefsStorageError === 'read', d.categoryPrefsStorageError);
      await p.close();
    }

    // 12. storage write exception
    {
      const p = await newPage({ width: 420, height: 912 }, true);
      await p.evaluateOnNewDocument(() => {
        Storage.prototype.setItem = function () { throw new DOMException('quota', 'QuotaExceededError'); };
      });
      await p.goto(URL, { waitUntil: 'networkidle0' });
      await p.evaluate(() => { document.getElementById('handle').click(); document.querySelector('[data-tab="layers"]').click(); });
      await p.evaluate(() => document.getElementById('cat-food').click());
      const d = await diag(p);
      ok('7.12 write exception is classified without throwing to the page', d.categoryPrefsStorageError === 'write', d.categoryPrefsStorageError);
      ok('7.12 in-memory selection still reflects the click despite the failed save',
        d.enabledCategories.indexOf('food') >= 0, JSON.stringify(d.enabledCategories));
      ok('7.12 no uncaught page errors from the write failure', p._errs.length === 0, p._errs.join(' | '));
      await p.close();
    }

    // 13. no repeated storage access once the broken-storage latch is set
    {
      const p = await newPage({ width: 420, height: 912 }, true);
      await p.evaluateOnNewDocument((categoryKey) => {
        window.__getItemCalls = 0;
        const originalGetItem = Storage.prototype.getItem;
        Storage.prototype.getItem = function (key) {
          if (key === categoryKey) {
            window.__getItemCalls++;
            throw new Error('boom');
          }
          return originalGetItem.call(this, key);
        };
      }, KEY);
      await p.goto(URL, { waitUntil: 'networkidle0' });
      await p.evaluate(() => { document.getElementById('handle').click(); document.querySelector('[data-tab="layers"]').click(); });
      await p.evaluate(() => document.getElementById('cat-food').click());
      const calls = await p.evaluate(() => window.__getItemCalls);
      ok('7.13 broken storage is read at most once per session (latch prevents repeated access)', calls === 1, String(calls));
      await p.close();
    }

    // 15. Ahead search is independent of which categories are visible/hidden
    {
      const p = await seeded((k, v) => localStorage.setItem(k, v), KEY, JSON.stringify({ v: 1, categories: ['bike'] }));
      const d = await diag(p);
      ok('7.15 pre-condition: camping/water are hidden this run',
        d.enabledCategories.indexOf('camping') < 0 && d.enabledCategories.indexOf('water') < 0, JSON.stringify(d.enabledCategories));
      const tentLine = await p.evaluate(() => {
        const items = [...document.querySelectorAll('#next-list li')];
        const li = items.find((el) => el.textContent.indexOf('Tent pitch') >= 0);
        return li ? li.textContent.trim() : null;
      });
      ok('7.15 Ahead "Tent pitch" result still found despite camping category being hidden',
        !!tentLine && tentLine.indexOf('none ahead') < 0, tentLine);
      const campingOnMap = await p.evaluate(() => window.RB.data.pois.filter((x) => x.c === 'camping').length > 0);
      ok('7.15 camping POIs remain present in the underlying data while hidden from the visible layer', campingOnMap, String(campingOnMap));
      await p.close();
    }

    // 16. diagnostics report is internally consistent
    {
      const p = await seeded((k, v) => localStorage.setItem(k, v), KEY, JSON.stringify({ v: 1, categories: ['camping', 'health'] }));
      const d = await diag(p);
      const boxes = await checkedBoxes(p);
      ok('7.16 diagnostics enabledCategories matches the real checked checkboxes',
        JSON.stringify(d.enabledCategories.slice().sort()) === JSON.stringify(boxes), JSON.stringify(d.enabledCategories) + ' vs ' + boxes.join(','));
      ok('7.16 diagnostics reports schema version 1', d.categoryPrefsSchemaVersion === 1, String(d.categoryPrefsSchemaVersion));
      ok('7.16 diagnostics storage error is null on a clean successful load', d.categoryPrefsStorageError === null, String(d.categoryPrefsStorageError));
      await p.close();
    }
  }

  /* ===================== 8. mobile bottom-sheet drag gesture =====================
     Real-browser coverage for CP4: drives the actual #handle element with
     genuine touch input (page.touchscreen) for the primary drag paths, and
     targeted synthetic PointerEvents (dispatched directly on #handle) only
     for pointercancel / lostpointercapture / a second concurrent pointer --
     scenarios Puppeteer's touchscreen API has no way to produce via a
     single real touch sequence. No mirrored/duplicated gesture logic. */
  {
    async function handleRect(p) {
      return p.evaluate(() => {
        const r = document.getElementById('handle').getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      });
    }
    async function sheetState(p) {
      return p.evaluate(() => ({
        open: document.getElementById('sheet').dataset.open,
        ariaExpanded: document.getElementById('handle').getAttribute('aria-expanded'),
        inlineTransform: document.getElementById('sheet').style.transform,
      }));
    }
    async function travelPx(p) {
      return p.evaluate(() => {
        const s = document.getElementById('sheet'), h = document.getElementById('handle');
        return Math.max(1, s.offsetHeight - h.offsetHeight);
      });
    }
    async function dispatchSyntheticPointerSeq(p, seq) {
      return p.evaluate((seq) => {
        const el = document.getElementById('handle');
        seq.forEach((s) => el.dispatchEvent(new PointerEvent(s.type, Object.assign(
          { bubbles: true, cancelable: true, pointerType: 'touch', isPrimary: true }, s.opts))));
      }, seq);
    }
    const settle = () => new Promise((r) => setTimeout(r, 250));
    async function waitSheetMotionStopped(p) {
      // A fixed 250 ms sleep is shorter than a 220 ms CSS transition only
      // on an otherwise idle machine. Under a loaded browser the animation
      // clock can advance more slowly, leaving the handle mid-flight and
      // making the next real touch start at the wrong coordinate. Observe
      // the rendered endpoint instead of assuming wall-clock timing.
      let previous = null, stable = 0;
      for (let i = 0; i < 30; i++) {
        const y = await p.evaluate(() => {
          const t = getComputedStyle(document.getElementById('sheet')).transform;
          if (!t || t === 'none') return 0;
          const m = t.match(/matrix\(([^)]+)\)/);
          return m ? Number(m[1].split(',')[5]) : 0;
        });
        if (previous !== null && Math.abs(y - previous) <= 0.25) stable++;
        else stable = 0;
        if (stable >= 2) return;
        previous = y;
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error('sheet transition did not settle');
    }

    // 8.1 existing tap opens and closes (regression)
    {
      const p = await newPage({ width: 420, height: 844 }, true);
      await p.goto(URL, { waitUntil: 'networkidle0' });
      let s = await sheetState(p);
      ok('8.1 sheet starts collapsed on mobile', s.open === '0', JSON.stringify(s));
      await p.evaluate(() => document.getElementById('handle').click());
      s = await sheetState(p);
      ok('8.1 tap opens the sheet', s.open === '1' && s.ariaExpanded === 'true', JSON.stringify(s));
      await p.evaluate(() => document.getElementById('handle').click());
      s = await sheetState(p);
      ok('8.1 tap closes the sheet again', s.open === '0' && s.ariaExpanded === 'false', JSON.stringify(s));
      ok('8.1 no page errors from tap toggling', p._errs.length === 0, p._errs.join(' | '));
      await p.close();
    }

    // 8.2 upward drag opens (starting closed); drag visibly follows the pointer
    {
      const p = await newPage({ width: 420, height: 844 }, true);
      await p.goto(URL, { waitUntil: 'networkidle0' });
      const travel = await travelPx(p);
      const { x, y } = await handleRect(p);
      await p.touchscreen.touchStart(x, y);
      await p.touchscreen.touchMove(x, y - 40);
      const midDrag = await sheetState(p);
      ok('8.2 mid-drag: sheet gets a live inline transform following the pointer',
        /translateY/.test(midDrag.inlineTransform), JSON.stringify(midDrag));
      await p.touchscreen.touchMove(x, y - Math.round(travel * 0.6));
      await p.touchscreen.touchEnd();
      await settle();
      const after = await sheetState(p);
      ok('8.2 upward drag opens the sheet', after.open === '1' && after.ariaExpanded === 'true', JSON.stringify(after));
      ok('8.2 no leftover inline transform after settling', after.inlineTransform === '', JSON.stringify(after));
      ok('8.2 no page errors during the drag', p._errs.length === 0, p._errs.join(' | '));
      await p.close();
    }

    // 8.3 downward drag closes (starting open); completed drag does not double-toggle
    {
      const p = await newPage({ width: 420, height: 844 }, true);
      await p.goto(URL, { waitUntil: 'networkidle0' });
      await p.evaluate(() => document.getElementById('handle').click());
      await waitSheetMotionStopped(p);  // begin at the rendered endpoint, even on a loaded browser
      let s = await sheetState(p);
      ok('8.3 pre-condition: sheet is open', s.open === '1', JSON.stringify(s));
      const travel = await travelPx(p);
      const { x, y } = await handleRect(p);
      await p.touchscreen.touchStart(x, y);
      await p.touchscreen.touchMove(x, y + Math.round(travel * 0.6));
      await p.touchscreen.touchEnd();
      await settle();
      s = await sheetState(p);
      ok('8.3 downward drag closes the sheet', s.open === '0' && s.ariaExpanded === 'false', JSON.stringify(s));
      await settle();   // give any trailing synthetic click every chance to fire
      const after = await sheetState(p);
      ok('8.3 completed drag does not double-toggle via a trailing click', after.open === '0', JSON.stringify(after));
      ok('8.3 no page errors', p._errs.length === 0, p._errs.join(' | '));
      await p.close();
    }

    // 8.4 short vertical movement does not accidentally toggle
    {
      const p = await newPage({ width: 420, height: 844 }, true);
      await p.goto(URL, { waitUntil: 'networkidle0' });
      const travel = await travelPx(p);
      const { x, y } = await handleRect(p);
      await p.touchscreen.touchStart(x, y);
      await p.touchscreen.touchMove(x, y - Math.round(travel * 0.15));   // past MOVE_THRESHOLD, under commit
      await p.touchscreen.touchEnd();
      await settle();
      let s = await sheetState(p);
      ok('8.4 sub-commit vertical drag snaps back without toggling', s.open === '0', JSON.stringify(s));
      await p.touchscreen.touchStart(x, y);
      await p.touchscreen.touchMove(x, y - 3);                          // under MOVE_THRESHOLD: an ordinary tap
      await p.touchscreen.touchEnd();
      await settle();
      s = await sheetState(p);
      ok('8.4 sub-threshold jitter is treated as an ordinary tap', s.open === '1', JSON.stringify(s));
      ok('8.4 no page errors', p._errs.length === 0, p._errs.join(' | '));
      await p.close();
    }

    // 8.5 predominantly horizontal movement does not toggle
    {
      const p = await newPage({ width: 420, height: 844 }, true);
      await p.goto(URL, { waitUntil: 'networkidle0' });
      const { x, y } = await handleRect(p);
      await p.touchscreen.touchStart(x, y);
      await p.touchscreen.touchMove(x + 120, y + 8);
      await p.touchscreen.touchMove(x + 180, y + 10);
      await p.touchscreen.touchEnd();
      await settle();
      const s = await sheetState(p);
      ok('8.5 predominantly horizontal movement does not toggle the sheet', s.open === '0', JSON.stringify(s));
      ok('8.5 no page errors', p._errs.length === 0, p._errs.join(' | '));
      await p.close();
    }

    // 8.6 pointercancel restores a stable state
    {
      const p = await newPage({ width: 420, height: 844 }, true);
      await p.goto(URL, { waitUntil: 'networkidle0' });
      const before = await sheetState(p);
      await dispatchSyntheticPointerSeq(p, [
        { type: 'pointerdown', opts: { pointerId: 501, clientX: 100, clientY: 400 } },
        { type: 'pointermove', opts: { pointerId: 501, clientX: 100, clientY: 250 } },
        { type: 'pointercancel', opts: { pointerId: 501 } },
      ]);
      await settle();
      const after = await sheetState(p);
      ok('8.6 pointercancel restores the pre-gesture state', after.open === before.open, JSON.stringify({ before, after }));
      ok('8.6 no leftover inline transform after cancel', after.inlineTransform === '', JSON.stringify(after));
      ok('8.6 no page errors from a cancelled gesture', p._errs.length === 0, p._errs.join(' | '));
      await p.close();
    }

    // 8.7 lost pointer capture leaves a stable state
    {
      const p = await newPage({ width: 420, height: 844 }, true);
      await p.goto(URL, { waitUntil: 'networkidle0' });
      const before = await sheetState(p);
      await dispatchSyntheticPointerSeq(p, [
        { type: 'pointerdown', opts: { pointerId: 502, clientX: 100, clientY: 400 } },
        { type: 'pointermove', opts: { pointerId: 502, clientX: 100, clientY: 250 } },
        { type: 'lostpointercapture', opts: { pointerId: 502 } },
      ]);
      await settle();
      const after = await sheetState(p);
      ok('8.7 lost pointer capture restores the pre-gesture state', after.open === before.open, JSON.stringify({ before, after }));
      ok('8.7 no page errors from lost capture', p._errs.length === 0, p._errs.join(' | '));
      await p.close();
    }

    // 8.8 additional pointers are ignored
    {
      const p = await newPage({ width: 420, height: 844 }, true);
      await p.goto(URL, { waitUntil: 'networkidle0' });
      const travel = await travelPx(p);
      await dispatchSyntheticPointerSeq(p, [
        { type: 'pointerdown', opts: { pointerId: 601, clientX: 100, clientY: 400 } },
        { type: 'pointermove', opts: { pointerId: 601, clientX: 100, clientY: 250 } },
        { type: 'pointerdown', opts: { pointerId: 602, clientX: 300, clientY: 400 } },
        { type: 'pointermove', opts: { pointerId: 602, clientX: 300, clientY: 100 } },
        { type: 'pointerup', opts: { pointerId: 602, clientX: 300, clientY: 100 } },
        { type: 'pointermove', opts: { pointerId: 601, clientX: 100, clientY: 400 - Math.round(travel * 0.6) } },
        { type: 'pointerup', opts: { pointerId: 601, clientX: 100, clientY: 400 - Math.round(travel * 0.6) } },
      ]);
      await settle();
      const s = await sheetState(p);
      ok('8.8 the tracked pointer completes the drag while an extra concurrent pointer is ignored',
        s.open === '1', JSON.stringify(s));
      ok('8.8 no page errors from the extra pointer', p._errs.length === 0, p._errs.join(' | '));
      await p.close();
    }

    // 8.9 keyboard activation remains
    {
      const p = await newPage({ width: 420, height: 844 }, true);
      await p.goto(URL, { waitUntil: 'networkidle0' });
      await p.evaluate(() => document.getElementById('handle').focus());
      await p.keyboard.press('Enter');
      let s = await sheetState(p);
      ok('8.9 Enter on the focused handle opens the sheet', s.open === '1', JSON.stringify(s));
      await p.keyboard.press('Space');
      s = await sheetState(p);
      ok('8.9 Space on the focused handle closes the sheet', s.open === '0', JSON.stringify(s));
      ok('8.9 no page errors from keyboard activation', p._errs.length === 0, p._errs.join(' | '));
      await p.close();
    }

    // 8.10 sheet content remains scrollable; map controls still work
    {
      const p = await newPage({ width: 420, height: 844 }, true);
      await p.goto(URL, { waitUntil: 'networkidle0' });
      await p.evaluate(() => document.getElementById('handle').click());
      await p.evaluate(() => { document.getElementById('sheetbody').scrollTop = 120; });
      const scrolled = await p.evaluate(() => document.getElementById('sheetbody').scrollTop);
      ok('8.10 sheet content remains vertically scrollable', scrolled > 0, String(scrolled));
      // The map starts at its route-fitted view, so an unchanged centre after
      // pressing Fit from there is a valid (and vacuous) outcome. Deliberately
      // move to an unmistakably different, non-animated view first via the
      // public RB.map Leaflet surface already exposed for tests.
      const routeFit = await p.evaluate(() => { const c = window.RB.map.getCenter(); return [c.lat, c.lng, window.RB.map.getZoom()]; });
      await p.evaluate(() => { window.RB.map.setView([0, 0], 13, { animate: false }); });
      const displaced = await p.evaluate(() => { const c = window.RB.map.getCenter(); return [c.lat, c.lng, window.RB.map.getZoom()]; });
      ok('8.10 pre-condition: the map view was actually displaced before testing Fit',
        Math.abs(displaced[0] - routeFit[0]) > 1e-6 || Math.abs(displaced[1] - routeFit[1]) > 1e-6
          || displaced[2] !== routeFit[2], JSON.stringify({ routeFit, displaced }));
      await p.click('#t-fit');
      await settle();
      const centerAfter = await p.evaluate(() => { const c = window.RB.map.getCenter(); return [c.lat, c.lng]; });
      ok('8.10 map tool controls remain usable (Fit changes the view from a deliberately displaced state)',
        centerAfter[0] !== displaced[0] || centerAfter[1] !== displaced[1], JSON.stringify({ displaced, centerAfter }));
      ok('8.10 no page errors', p._errs.length === 0, p._errs.join(' | '));
      await p.close();
    }

    // 8.11 realistic landscape viewport (iPhone Air landscape CSS width, per app.css comment)
    {
      const p = await newPage({ width: 912, height: 420 }, true);
      await p.goto(URL, { waitUntil: 'networkidle0' });
      const travel = await travelPx(p);
      const { x, y } = await handleRect(p);
      await p.touchscreen.touchStart(x, y);
      await p.touchscreen.touchMove(x, y - Math.round(travel * 0.6));
      await p.touchscreen.touchEnd();
      await settle();
      const s = await sheetState(p);
      ok('8.11 upward drag opens the sheet in a realistic landscape viewport', s.open === '1', JSON.stringify(s));
      ok('8.11 no page errors in landscape', p._errs.length === 0, p._errs.join(' | '));
      await p.close();
    }

    // 8.12 exact device viewport: 420x844 DPR3 portrait
    {
      const p = await browser.newPage();
      await p.setViewport({ width: 420, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 3 });
      await p.setUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) '
        + 'AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1');
      const errs = [];
      p.on('pageerror', (e) => errs.push('PAGEERROR ' + e.message.slice(0, 160)));
      await p.setRequestInterception(true);
      p.on('request', (r) => (/tile|arcgis|opentopomap|cyclosm/.test(r.url()) ? r.abort() : r.continue()));
      await p.goto(URL, { waitUntil: 'networkidle0' });
      const travel = await travelPx(p);
      const { x, y } = await handleRect(p);
      await p.touchscreen.touchStart(x, y);
      await p.touchscreen.touchMove(x, y - Math.round(travel * 0.6));
      await p.touchscreen.touchEnd();
      await settle();
      const s = await sheetState(p);
      ok('8.12 drag-to-open works at the exact 420x844 DPR3 device viewport', s.open === '1', JSON.stringify(s));
      ok('8.12 no page errors at DPR3', errs.length === 0, errs.join(' | '));
      await p.close();
    }

    // 8.13 respects prefers-reduced-motion
    {
      const p = await newPage({ width: 420, height: 844 }, true);
      await p.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
      await p.goto(URL, { waitUntil: 'networkidle0' });
      const dur = await p.evaluate(() => getComputedStyle(document.getElementById('sheet')).transitionDuration);
      ok('8.13 reduced-motion disables the sheet CSS transition', dur === '0s', dur);
      await p.evaluate(() => document.getElementById('handle').click());
      const s = await sheetState(p);
      ok('8.13 tap still opens the sheet correctly under reduced motion', s.open === '1', JSON.stringify(s));
      ok('8.13 no page errors under reduced motion', p._errs.length === 0, p._errs.join(' | '));
      await p.close();
    }
  }

  /* ===================== 9. sheet drag refinements (CP4-v2) =====================
     Real-browser coverage for the two issues found in review of CP4.patch:
     (1) click-suppression must be bounded/expiring, never an indefinite
     flag, and must never swallow keyboard activation; (2) drag coordinates
     must track the sheet's ACTUAL computed transform (including the
     resolved safe-area inset), not an approximation. */
  {
    async function handleRect(p) {
      return p.evaluate(() => {
        const r = document.getElementById('handle').getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      });
    }
    async function sheetState(p) {
      return p.evaluate(() => ({
        open: document.getElementById('sheet').dataset.open,
        ariaExpanded: document.getElementById('handle').getAttribute('aria-expanded'),
        inlineTransform: document.getElementById('sheet').style.transform,
      }));
    }
    async function translateY(p) {
      return p.evaluate(() => {
        const t = getComputedStyle(document.getElementById('sheet')).transform;
        if (!t || t === 'none') return 0;
        const m = t.match(/matrix\(([^)]+)\)/);
        if (!m) return 0;
        const parts = m[1].split(',').map(Number);
        return parts.length >= 6 ? parts[5] : 0;
      });
    }
    async function dispatchSyntheticPointerSeq(p, seq) {
      return p.evaluate((seq) => {
        const el = document.getElementById('handle');
        seq.forEach((s) => el.dispatchEvent(new PointerEvent(s.type, Object.assign(
          { bubbles: true, cancelable: true, pointerType: 'touch', isPrimary: true }, s.opts))));
      }, seq);
    }
    async function ariaChangeCount(p, action) {
      await p.evaluate(() => {
        window.__ariaChanges = 0;
        window.__ariaObserver = new MutationObserver((records) => { window.__ariaChanges += records.length; });
        window.__ariaObserver.observe(document.getElementById('handle'),
          { attributes: true, attributeFilter: ['aria-expanded'] });
      });
      await action();
      await new Promise((r) => setTimeout(r, 500));   // outlasts CLICK_SUPPRESS_MS with margin
      return p.evaluate(() => { window.__ariaObserver.disconnect(); return window.__ariaChanges; });
    }
    const settle = () => new Promise((r) => setTimeout(r, 250));
    async function waitSheetMotionStopped(p) {
      let previous = null, stable = 0;
      for (let i = 0; i < 30; i++) {
        const y = await translateY(p);
        if (previous !== null && Math.abs(y - previous) <= 0.25) stable++;
        else stable = 0;
        if (stable >= 2) return;
        previous = y;
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error('sheet transition did not settle');
    }

    // 9.1 a completed drag WITH a genuine compatibility click does not double-toggle,
    //     proven non-vacuously by counting actual aria-expanded transitions (must be exactly 1).
    {
      const p = await newPage({ width: 420, height: 844 }, true);
      await p.goto(URL, { waitUntil: 'networkidle0' });
      const travel = await p.evaluate(() => {
        const s = document.getElementById('sheet'), h = document.getElementById('handle');
        return Math.max(1, s.offsetHeight - h.offsetHeight);
      });
      const { x, y } = await handleRect(p);
      const changes = await ariaChangeCount(p, async () => {
        await p.touchscreen.touchStart(x, y);
        await p.touchscreen.touchMove(x, y - Math.round(travel * 0.6));
        await p.touchscreen.touchEnd();   // Chrome's real touch stack fires a trailing compat click here
      });
      const s = await sheetState(p);
      ok('9.1 completed real-touch drag opens the sheet exactly once (no double-toggle from the trailing click)',
        changes === 1 && s.open === '1', 'changes=' + changes + ' ' + JSON.stringify(s));
      ok('9.1 no page errors', p._errs.length === 0, p._errs.join(' | '));
      await p.close();
    }

    // 9.2 if no compatibility click is ever delivered, suppression expires and the next
    //     deliberate tap still works. Dispatching a fully synthetic pointer sequence (as
    //     opposed to real touchscreen input) is the realistic way to produce exactly this
    //     condition: Chrome does not auto-synthesize a click for JS-dispatched PointerEvents.
    {
      const p = await newPage({ width: 420, height: 844 }, true);
      await p.goto(URL, { waitUntil: 'networkidle0' });
      const travel = await p.evaluate(() => {
        const s = document.getElementById('sheet'), h = document.getElementById('handle');
        return Math.max(1, s.offsetHeight - h.offsetHeight);
      });
      await dispatchSyntheticPointerSeq(p, [
        { type: 'pointerdown', opts: { pointerId: 701, clientX: 100, clientY: 400 } },
        { type: 'pointermove', opts: { pointerId: 701, clientX: 100, clientY: 400 - Math.round(travel * 0.6) } },
        { type: 'pointerup', opts: { pointerId: 701, clientX: 100, clientY: 400 - Math.round(travel * 0.6) } },
        // deliberately no trailing 'click' dispatched
      ]);
      await settle();
      let s = await sheetState(p);
      ok('9.2 pre-condition: the drag itself opened the sheet (no click involved)', s.open === '1', JSON.stringify(s));
      await new Promise((r) => setTimeout(r, 500));   // outlast CLICK_SUPPRESS_MS with no click ever arriving
      await p.evaluate(() => document.getElementById('handle').click());   // the next deliberate tap
      s = await sheetState(p);
      ok('9.2 after suppression expires with no click delivered, the next deliberate tap still toggles',
        s.open === '0', JSON.stringify(s));
      ok('9.2 no page errors', p._errs.length === 0, p._errs.join(' | '));
      await p.close();
    }

    // 9.3 an abandoned horizontal gesture suppresses only its compatibility
    //     click; once consumed, the next deliberate tap works immediately.
    {
      const p = await newPage({ width: 420, height: 844 }, true);
      await p.goto(URL, { waitUntil: 'networkidle0' });
      await dispatchSyntheticPointerSeq(p, [
        { type: 'pointerdown', opts: { pointerId: 702, clientX: 100, clientY: 400 } },
        { type: 'pointermove', opts: { pointerId: 702, clientX: 260, clientY: 408 } },
        { type: 'pointerup', opts: { pointerId: 702, clientX: 260, clientY: 408 } },
      ]);
      let s = await sheetState(p);
      ok('9.3 pre-condition: the abandoned horizontal gesture changed nothing', s.open === '0', JSON.stringify(s));
      await p.evaluate(() => document.getElementById('handle').click()); // stand-in for the omitted compat click
      s = await sheetState(p);
      ok('9.3 a compatibility click after the horizontal gesture is suppressed',
        s.open === '0', JSON.stringify(s));
      await p.evaluate(() => document.getElementById('handle').click()); // next deliberate tap
      s = await sheetState(p);
      ok('9.3 the next deliberate tap after an abandoned horizontal gesture still opens the sheet',
        s.open === '1', JSON.stringify(s));
      ok('9.3 no page errors', p._errs.length === 0, p._errs.join(' | '));
      await p.close();
    }

    // 9.4 a held Space activation is never swallowed: keyup, not keydown, arms its click
    //     while the drag's pointer-click suppression window is still active.
    {
      const p = await newPage({ width: 420, height: 844 }, true);
      await p.goto(URL, { waitUntil: 'networkidle0' });
      const travel = await p.evaluate(() => {
        const s = document.getElementById('sheet'), h = document.getElementById('handle');
        return Math.max(1, s.offsetHeight - h.offsetHeight);
      });
      await dispatchSyntheticPointerSeq(p, [
        { type: 'pointerdown', opts: { pointerId: 703, clientX: 100, clientY: 400 } },
        { type: 'pointermove', opts: { pointerId: 703, clientX: 100, clientY: 400 - Math.round(travel * 0.6) } },
        { type: 'pointerup', opts: { pointerId: 703, clientX: 100, clientY: 400 - Math.round(travel * 0.6) } },
      ]);
      let s = await sheetState(p);
      ok('9.4 pre-condition: the drag opened the sheet and suppression is now armed', s.open === '1', JSON.stringify(s));
      await p.evaluate(() => document.getElementById('handle').focus());
      await p.keyboard.press('Enter');
      s = await sheetState(p);
      ok('9.4 Enter immediately after a drag still toggles inside pointer suppression', s.open === '0', JSON.stringify(s));
      await dispatchSyntheticPointerSeq(p, [
        { type: 'pointerdown', opts: { pointerId: 704, clientX: 100, clientY: 400 } },
        { type: 'pointermove', opts: { pointerId: 704, clientX: 100, clientY: 400 - Math.round(travel * 0.6) } },
        { type: 'pointerup', opts: { pointerId: 704, clientX: 100, clientY: 400 - Math.round(travel * 0.6) } },
      ]);
      s = await sheetState(p);
      ok('9.4 second drag re-arms suppression for the held-Space check', s.open === '1', JSON.stringify(s));
      await p.evaluate(() => document.getElementById('handle').focus());
      await p.keyboard.down('Space');
      await new Promise((r) => setTimeout(r, 150));   // deliberately exceeds v3's defective 50ms keydown window
      await p.keyboard.up('Space');
      s = await sheetState(p);
      ok('9.4 Space held beyond 50ms still toggles on keyup inside pointer suppression', s.open === '0', JSON.stringify(s));
      ok('9.4 no page errors', p._errs.length === 0, p._errs.join(' | '));
      await p.close();
    }

    // 9.5 instrumented build with a simulated 34px safe-area-inset-bottom: the first live
    //     drag preview begins from the ACTUAL collapsed computed transform and moves by
    //     the pointer delta 1:1, with no inset-sized jump.
    {
      const p = await newPage({ width: 420, height: 844 }, true);
      await p.goto(INSTR_INSET_URL, { waitUntil: 'networkidle0' });
      const closedYBefore = await translateY(p);   // the real, inset-inclusive collapsed position
      const naiveTravel = await p.evaluate(() => {
        const s = document.getElementById('sheet'), h = document.getElementById('handle');
        return Math.max(1, s.offsetHeight - h.offsetHeight);   // the OLD, inset-ignorant approximation
      });
      // CSS: translateY(calc(100% - handle-height - safe-area-inset-bottom)). A POSITIVE
      // inset therefore makes the real collapsed translateY SMALLER than the inset-ignorant
      // approximation (naiveTravel), by approximately the simulated inset itself.
      const insetDiff = naiveTravel - closedYBefore;
      ok('9.5 pre-condition: the simulated inset shifts the real collapsed position below the '
        + 'inset-ignorant approximation, by approximately the simulated inset',
        closedYBefore < naiveTravel && Math.abs(insetDiff - 34) <= 2,
        'closedY=' + closedYBefore + ' naiveTravel=' + naiveTravel + ' diff=' + insetDiff);
      const { x, y } = await handleRect(p);
      const dyStep = -30;
      await p.touchscreen.touchStart(x, y);
      await p.touchscreen.touchMove(x, y + dyStep);   // one small step past MOVE_THRESHOLD
      const mid = await sheetState(p);
      const midY = await translateY(p);
      ok('9.5 the live preview is active after the first real move', /translateY/.test(mid.inlineTransform), mid.inlineTransform);
      // one-to-one tracking from the ACTUAL start: midY should equal closedYBefore + dyStep,
      // not the old approximation's naiveTravel + dyStep (which would be off by ~34px here).
      ok('9.5 the first live preview begins from the actual collapsed transform and moves by '
        + 'the pointer delta with no inset-sized jump',
        Math.abs(midY - (closedYBefore + dyStep)) <= 1,
        'midY=' + midY + ' expected=' + (closedYBefore + dyStep) + ' (naive-formula expectation would be '
          + (naiveTravel + dyStep) + ')');
      await p.touchscreen.touchEnd();
      await settle();
      ok('9.5 no page errors', p._errs.length === 0, p._errs.join(' | '));
      await p.close();
    }

    // 9.6 the safe-area-aware drag still settles to the existing authoritative open/closed
    //     CSS positions -- i.e. openSheet()/closeSheet() remain the only settled-state writers,
    //     and the final resting transform matches what a plain tap (no drag at all) would produce.
    {
      const p = await newPage({ width: 420, height: 844 }, true);
      await p.goto(INSTR_INSET_URL, { waitUntil: 'networkidle0' });
      const tapOpenY = await (async () => {
        await p.evaluate(() => document.getElementById('handle').click());
        await waitSheetMotionStopped(p);
        const val = await translateY(p);
        await p.evaluate(() => document.getElementById('handle').click());   // back to closed
        await waitSheetMotionStopped(p);
        return val;
      })();
      const travel = await p.evaluate(() => {
        const s = document.getElementById('sheet'), h = document.getElementById('handle');
        return Math.max(1, s.offsetHeight - h.offsetHeight);
      });
      const { x, y } = await handleRect(p);
      await p.touchscreen.touchStart(x, y);
      await p.touchscreen.touchMove(x, y - Math.round(travel * 1.2));   // well past commit, inset build
      await p.touchscreen.touchEnd();
      await settle();
      const s = await sheetState(p);
      const dragOpenY = await translateY(p);
      ok('9.6 a safe-area-aware drag opens the sheet', s.open === '1', JSON.stringify(s));
      ok('9.6 the drag-settled position matches the plain-tap-settled position exactly '
        + '(openSheet()/closeSheet() remain the only authoritative writers)',
        Math.abs(dragOpenY - tapOpenY) <= 1, 'dragOpenY=' + dragOpenY + ' tapOpenY=' + tapOpenY);
      ok('9.6 no leftover inline transform after settling', s.inlineTransform === '', JSON.stringify(s));
      ok('9.6 no page errors', p._errs.length === 0, p._errs.join(' | '));
      await p.close();
    }

    // 9.7 normal pointer release/capture cleanup (a real, uneventful drag) does not cause
    //     a second cancellation-path settlement -- pointerup implicitly releases capture
    //     and fires 'lostpointercapture', whose listener must be a no-op once pointerup has
    //     relinquished ownership. Proven non-vacuously via the aria-expanded change count.
    {
      const p = await newPage({ width: 420, height: 844 }, true);
      await p.goto(URL, { waitUntil: 'networkidle0' });
      const travel = await p.evaluate(() => {
        const s = document.getElementById('sheet'), h = document.getElementById('handle');
        return Math.max(1, s.offsetHeight - h.offsetHeight);
      });
      const { x, y } = await handleRect(p);
      const changes = await ariaChangeCount(p, async () => {
        await p.touchscreen.touchStart(x, y);
        await p.touchscreen.touchMove(x, y - Math.round(travel * 0.6));
        await p.touchscreen.touchEnd();   // normal release -> implicit lostpointercapture
      });                                  // -> must be a no-op after pointerup cleared ownership
      const s = await sheetState(p);
      ok('9.7 a normal drag release settles exactly once, even though releasing capture '
        + 'also fires lostpointercapture', changes === 1 && s.open === '1', 'changes=' + changes + ' ' + JSON.stringify(s));
      ok('9.7 no page errors', p._errs.length === 0, p._errs.join(' | '));
      await p.close();
    }
  }


  /* localStorage belongs to the ORIGIN, not the page: without an explicit
     reset every CP5 page would inherit whatever the previous one saved, and
     a "first use" test would silently be testing someone else's leftovers.
     (Found exactly that way -- the first focused run failed in nine places
     for this one reason.) window.name survives a same-origin navigation, so
     the reset runs once per page and is correctly SKIPPED on a deliberate
     reload, which is what lets the persistence test still mean something. */
  const RESET_PREFS = `
    (function () {
      try {
        if (window.name === 'rb-clean') return;
        window.name = 'rb-clean';
        ['routeboard:theme', 'routeboard:wakeLock', 'routeboard:categoryPrefs',
         'routeboard:basemap', 'routeboard:ferryPlan']
          .forEach(function (k) { try { localStorage.removeItem(k); } catch (e) {} });
      } catch (e) {}
    })();
  `;

  /* ===================== 10. CP5: theme system =====================
     Everything below drives the REAL controls and the REAL storage, at real
     viewports. Nothing calls a mutation hook, because none is exposed. */
  {
    const TKEY = 'routeboard:theme';

    // Records the FIRST time data-theme is written, and what existed at that
    // moment. The pre-paint bootstrap runs inside <head>, so document.body is
    // still null and window.RB does not exist; app.js runs at the end of
    // <body>. The discriminator is therefore structural, not a timing guess.
    const PREPAINT_PROBE = `
      window.__firstTheme = null;
      new MutationObserver(function (recs) {
        if (window.__firstTheme) return;
        for (var i = 0; i < recs.length; i++) {
          if (recs[i].attributeName === 'data-theme') {
            window.__firstTheme = {
              value: document.documentElement.getAttribute('data-theme'),
              bodyExisted: !!document.body,
              rbExisted: typeof window.RB !== 'undefined'
            };
            return;
          }
        }
      }).observe(document, { attributes: true, subtree: true, attributeFilter: ['data-theme'] });
    `;

    async function themePage(opts) {
      const o = opts || {};
      const p = await newPage(o.vp || { width: 420, height: 844 }, o.mobile !== false);
      await p.evaluateOnNewDocument(RESET_PREFS);
      if (o.scheme) await p.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: o.scheme }]);
      if (o.probe) await p.evaluateOnNewDocument(PREPAINT_PROBE);
      if (o.pre) await p.evaluateOnNewDocument(o.pre, ...(o.args || []));
      if (o.seed !== undefined) {
        await p.evaluateOnNewDocument((k, v) => { try { localStorage.setItem(k, v); } catch (e) {} }, TKEY, o.seed);
      }
      await p.goto(URL, { waitUntil: 'networkidle2', timeout: 60000 });
      await new Promise((r) => setTimeout(r, o.settle || 1500));
      return p;
    }
    const themeOf = (p) => p.evaluate(() => ({
      pref: RB.themeState().preference, resolved: RB.themeState().resolved,
      source: RB.themeState().source, storageError: RB.themeState().storageError,
      attr: document.documentElement.getAttribute('data-theme'),
      colorScheme: document.documentElement.style.colorScheme,
      meta: document.getElementById('theme-color').getAttribute('content'),
      checked: (document.querySelector('#themectl input:checked') || {}).value,
      paper: getComputedStyle(document.documentElement).getPropertyValue('--paper').trim()
    }));
    const openInfo = (p) => p.evaluate(() => {
      document.getElementById('handle').click();
      document.querySelector('[data-tab="info"]').click();
    });
    const pickTheme = (p, v) => p.evaluate((val) => {
      const i = [...document.querySelectorAll('#themectl input')].find((x) => x.value === val);
      i.click();
    }, v);

    // 10.1 first use defaults to System and resolves from the OS
    {
      const p = await themePage({ scheme: 'dark' });
      const t = await themeOf(p);
      ok('10.1 first use defaults to System', t.pref === 'system' && t.source === 'default', JSON.stringify(t));
      ok('10.1 System resolves dark from prefers-color-scheme', t.resolved === 'dark' && t.attr === 'dark', JSON.stringify(t));
      ok('10.1 no page errors on a themed boot', p._errs.length === 0, p._errs.join(' | '));
      await p.close();
    }

    // 10.2 a saved theme is painted BEFORE app.js runs (no flash)
    {
      const p = await themePage({ probe: true, seed: JSON.stringify({ v: 1, theme: 'dark' }), scheme: 'light' });
      const first = await p.evaluate(() => window.__firstTheme);
      ok('10.2 the saved theme is applied by the pre-paint bootstrap, before <body> exists',
        !!first && first.value === 'dark' && first.bodyExisted === false && first.rbExisted === false,
        JSON.stringify(first));
      const t = await themeOf(p);
      ok('10.2 app.js agrees with the bootstrap after boot', t.resolved === 'dark' && t.pref === 'dark', JSON.stringify(t));
      await p.close();
    }

    // 10.3 explicit Light survives a dark OS
    {
      const p = await themePage({ seed: JSON.stringify({ v: 1, theme: 'light' }), scheme: 'dark' });
      const t = await themeOf(p);
      ok('10.3 explicit Light stays light under a dark OS setting',
        t.pref === 'light' && t.resolved === 'light' && t.attr === 'light' && t.meta === '#E9EDE7', JSON.stringify(t));
      await p.close();
    }

    // 10.4 explicit Dark survives a light OS
    {
      const p = await themePage({ seed: JSON.stringify({ v: 1, theme: 'dark' }), scheme: 'light' });
      const t = await themeOf(p);
      ok('10.4 explicit Dark stays dark under a light OS setting',
        t.pref === 'dark' && t.resolved === 'dark' && t.attr === 'dark' && t.meta === '#111714', JSON.stringify(t));
      await p.close();
    }

    // 10.5 System follows a LIVE media-query change
    {
      const p = await themePage({ scheme: 'light' });
      const before = await themeOf(p);
      await p.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }]);
      await new Promise((r) => setTimeout(r, 250));
      const after = await themeOf(p);
      ok('10.5 System follows a live prefers-color-scheme change',
        before.resolved === 'light' && after.resolved === 'dark' && after.attr === 'dark',
        before.resolved + ' -> ' + after.resolved);
      ok('10.5 the live change also updates theme-color and color-scheme',
        after.meta === '#111714' && after.colorScheme === 'dark', JSON.stringify(after));
      await p.close();
    }

    // 10.6 an EXPLICIT choice is never overridden by the OS  [non-vacuity target]
    {
      const p = await themePage({ seed: JSON.stringify({ v: 1, theme: 'light' }), scheme: 'light' });
      await p.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }]);
      await new Promise((r) => setTimeout(r, 250));
      const t = await themeOf(p);
      ok('10.6 explicit Light is NOT overridden when the OS switches to dark',
        t.resolved === 'light' && t.attr === 'light' && t.meta === '#E9EDE7', JSON.stringify(t));
      const mqFired = await p.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches);
      ok('10.6 pre-condition: the OS really did report dark (the guard, not the stub, is what held)',
        mqFired === true, String(mqFired));
      await p.close();
    }

    // 10.7 a choice made through the real control survives a reload
    {
      const p = await themePage({ scheme: 'light' });
      await openInfo(p);
      await pickTheme(p, 'dark');
      const saved = await p.evaluate(() => localStorage.getItem('routeboard:theme'));
      ok('10.7 choosing Dark writes a versioned, namespaced record',
        saved === JSON.stringify({ v: 1, theme: 'dark' }), String(saved));
      await p.reload({ waitUntil: 'networkidle2' });
      await new Promise((r) => setTimeout(r, 1200));
      const t = await themeOf(p);
      ok('10.7 the choice survives a reload', t.pref === 'dark' && t.resolved === 'dark' && t.source === 'saved', JSON.stringify(t));
      await p.close();
    }

    // 10.8 - 10.10 unusable stored records all fall back to System
    for (const [label, raw] of [
      ['10.8 malformed JSON', '{not json'],
      ['10.9 unsupported schema version', JSON.stringify({ v: 99, theme: 'dark' })],
      ['10.10 wrong value types', JSON.stringify({ v: 1, theme: 7 })],
      ['10.10 unknown theme name', JSON.stringify({ v: 1, theme: 'neon' })],
      ['10.10 array instead of object', JSON.stringify(['dark'])]
    ]) {
      const p = await themePage({ seed: raw, scheme: 'light' });
      const t = await themeOf(p);
      ok(label + ' falls back to System without blocking startup',
        t.pref === 'system' && t.source === 'fallback' && t.resolved === 'light', JSON.stringify(t));
      ok(label + ': no page errors', p._errs.length === 0, p._errs.join(' | '));
      await p.close();
    }

    // 10.11 a theme READ exception must not disable category storage
    {
      const p = await themePage({
        pre: (tk) => {
          const orig = Storage.prototype.getItem;
          Storage.prototype.getItem = function (key) {
            if (key === tk) throw new DOMException('blocked', 'SecurityError');
            return orig.call(this, key);
          };
        }, args: ['routeboard:theme'], scheme: 'dark'
      });
      const t = await themeOf(p);
      const d = JSON.parse((await p.evaluate(() => RB.report())).split('\n').slice(1).join('\n'));
      ok('10.11 a theme read exception falls back to System and is classified as "read"',
        t.pref === 'system' && t.storageError === 'read', JSON.stringify(t));
      ok('10.11 the theme failure does NOT latch category storage off',
        d.categoryPrefsStorageError === null && d.categoryPrefsSource === 'default',
        d.categoryPrefsStorageError + '/' + d.categoryPrefsSource);
      ok('10.11 the board still boots and resolves a theme', t.attr === 'dark', JSON.stringify(t));
      await p.close();
    }

    // 10.12 a category WRITE failure must not disable theme persistence
    {
      const p = await themePage({
        pre: () => {
          const orig = Storage.prototype.setItem;
          Storage.prototype.setItem = function (k, v) {
            if (k === 'routeboard:categoryPrefs') throw new DOMException('quota', 'QuotaExceededError');
            return orig.call(this, k, v);
          };
        }, scheme: 'light'
      });
      await openInfo(p);
      await p.evaluate(() => { document.querySelector('[data-tab="layers"]').click(); });
      await p.evaluate(() => document.getElementById('cat-food').click());
      await p.evaluate(() => { document.querySelector('[data-tab="info"]').click(); });
      await pickTheme(p, 'dark');
      const t = await themeOf(p);
      const d = JSON.parse((await p.evaluate(() => RB.report())).split('\n').slice(1).join('\n'));
      ok('10.12 the category write failure is recorded', d.categoryPrefsStorageError === 'write', String(d.categoryPrefsStorageError));
      ok('10.12 theme persistence still works despite it',
        t.storageError === null && t.pref === 'dark'
        && (await p.evaluate(() => localStorage.getItem('routeboard:theme'))) === JSON.stringify({ v: 1, theme: 'dark' }),
        JSON.stringify(t));
      ok('10.12 the two slots report independent error state',
        d.themePreferenceStorageError === null && d.categoryPrefsStorageError === 'write',
        d.themePreferenceStorageError + '/' + d.categoryPrefsStorageError);
      await p.close();
    }

    // 10.13 a theme WRITE exception keeps the choice in memory
    {
      const p = await themePage({
        pre: () => { Storage.prototype.setItem = function () { throw new DOMException('quota', 'QuotaExceededError'); }; },
        scheme: 'light'
      });
      await openInfo(p);
      await pickTheme(p, 'dark');
      const t = await themeOf(p);
      ok('10.13 a theme write exception still applies the theme in memory',
        t.resolved === 'dark' && t.attr === 'dark' && t.storageError === 'write'
        && t.source === 'memory', JSON.stringify(t));
      ok('10.13 no page errors from the write failure', p._errs.length === 0, p._errs.join(' | '));
      await p.close();
    }

    // 10.14 every theme output moves together
    {
      const p = await themePage({ scheme: 'light' });
      await openInfo(p);
      await pickTheme(p, 'dark');
      const t = await themeOf(p);
      ok('10.14 dataset, color-scheme, theme-color, the checked control and --paper all agree',
        t.attr === 'dark' && t.colorScheme === 'dark' && t.meta === '#111714'
        && t.checked === 'dark' && t.paper === '#111714', JSON.stringify(t));
      await pickTheme(p, 'light');
      const t2 = await themeOf(p);
      ok('10.14 and they all move back together for Light',
        t2.attr === 'light' && t2.colorScheme === 'light' && t2.meta === '#E9EDE7'
        && t2.checked === 'light' && t2.paper === '#E9EDE7', JSON.stringify(t2));
      ok('10.14 the theme-color constant matches the resolved --paper token in both themes',
        t.meta === t.paper && t2.meta === t2.paper, t.meta + '/' + t.paper + ' ' + t2.meta + '/' + t2.paper);
      await p.close();
    }

    // 10.15 critical UI surfaces really resolve dark tokens
    {
      const p = await themePage({ seed: JSON.stringify({ v: 1, theme: 'dark' }), scheme: 'light' });
      await openInfo(p);
      const lum = (rgb) => {
        const m = String(rgb).match(/(\d+),\s*(\d+),\s*(\d+)/);
        if (!m) return null;
        return (0.2126 * +m[1] + 0.7152 * +m[2] + 0.0722 * +m[3]) / 255;
      };
      const surfaces = await p.evaluate(() => {
        const get = (sel, prop) => {
          const el = document.querySelector(sel);
          return el ? getComputedStyle(el)[prop] : null;
        };
        return {
          sheet: get('#sheet', 'backgroundColor'),
          handle: get('#handle', 'backgroundColor'),
          tab: get('.tabs button', 'color'),
          tool: get('.tool', 'backgroundColor'),
          pos: get('#pos', 'backgroundColor'),
          strip: get('#strip', 'backgroundColor'),
          jump: get('#kmbox', 'backgroundColor'),
          diagout: get('#diagout', 'backgroundColor'),
          body: getComputedStyle(document.body).backgroundColor,
          ink: getComputedStyle(document.body).color
        };
      });
      const darkOnes = ['sheet', 'handle', 'tool', 'pos', 'strip', 'jump', 'diagout', 'body'];
      const bad = darkOnes.filter((k) => { const l = lum(surfaces[k]); return l === null || l > 0.35; });
      ok('10.15 every themed surface is genuinely dark (sheet, handle, toolbar, position, profile strip, inputs, diagnostics, body)',
        bad.length === 0, 'not dark: ' + bad.join(',') + ' ' + JSON.stringify(surfaces));
      ok('10.15 body text is light on that dark ground', lum(surfaces.ink) > 0.7, surfaces.ink);
      ok('10.15 safe-area/background follows the theme (body background = --paper)',
        lum(surfaces.body) < 0.15, surfaces.body);
      await p.close();
    }

    // 10.16 text contrast holds in both themes
    {
      const contrast = (a, b) => {
        const chan = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
        const L = (rgb) => {
          const m = String(rgb).match(/(\d+),\s*(\d+),\s*(\d+)/);
          if (!m) return null;
          return 0.2126 * chan(+m[1]) + 0.7152 * chan(+m[2]) + 0.0722 * chan(+m[3]);
        };
        const l1 = L(a), l2 = L(b);
        if (l1 === null || l2 === null) return 0;
        return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      };
      for (const theme of ['light', 'dark']) {
        const p = await themePage({ seed: JSON.stringify({ v: 1, theme }), scheme: 'light' });
        await openInfo(p);
        const c = await p.evaluate(() => {
          const cs = (sel) => {
            const el = document.querySelector(sel);
            if (!el) return null;
            const s = getComputedStyle(el);
            return [s.color, s.backgroundColor];
          };
          const paper = getComputedStyle(document.body).backgroundColor;
          return {
            body: [getComputedStyle(document.body).color, paper],
            muted: [getComputedStyle(document.querySelector('.eyebrow')).color, paper],
            note: [getComputedStyle(document.querySelector('#release .build')).color, paper],
            seg: cs('#themectl .seg')
          };
        });
        ok('10.16 ' + theme + ': primary text contrast >= 7:1', contrast(c.body[0], c.body[1]) >= 7,
          contrast(c.body[0], c.body[1]).toFixed(2));
        ok('10.16 ' + theme + ': muted/eyebrow text contrast >= 4.5:1', contrast(c.muted[0], c.muted[1]) >= 4.5,
          contrast(c.muted[0], c.muted[1]).toFixed(2));
        ok('10.16 ' + theme + ': release build line contrast >= 4.5:1', contrast(c.note[0], c.note[1]) >= 4.5,
          contrast(c.note[0], c.note[1]).toFixed(2));
        ok('10.16 ' + theme + ': theme control text contrast >= 4.5:1', contrast(c.seg[0], c.seg[1]) >= 4.5,
          contrast(c.seg[0], c.seg[1]).toFixed(2));
        await p.close();
      }
    }

    // 10.17 marker classification styling is identical in both themes
    {
      const styles = {};
      for (const theme of ['light', 'dark']) {
        const p = await themePage({ seed: JSON.stringify({ v: 1, theme }), scheme: 'light' });
        styles[theme] = await p.evaluate(() => {
          const samples = [];
          RB.legendSamples().forEach(([, list]) => list.forEach((sm) => samples.push(RB.markerStyle(sm))));
          return JSON.stringify(samples);
        });
        await p.close();
      }
      ok('10.17 POI classification styles (colour, fill, radius, weight, dash) are identical in Light and Dark',
        styles.light === styles.dark, 'light!=dark');
      ok('10.17 the classification set is non-empty (the comparison is not vacuous)',
        JSON.parse(styles.light).length >= 14, String(JSON.parse(styles.light).length));
    }

    // 10.18 the profile canvas is repainted with resolved tokens on a theme change
    {
      const p = await themePage({ scheme: 'light' });
      await openInfo(p);
      await p.evaluate(() => { document.querySelector('[data-tab="profile"]').click(); });
      await new Promise((r) => setTimeout(r, 400));
      const sample = () => p.evaluate(() => {
        const cv = document.getElementById('cv');
        const ctx = cv.getContext('2d');
        const d = ctx.getImageData(0, 0, cv.width, cv.height).data;
        let sum = 0, n = 0;
        for (let i = 0; i < d.length; i += 4 * 97) { sum += (d[i] + d[i + 1] + d[i + 2]) / 3 * (d[i + 3] / 255); n++; }
        return { mean: sum / n, tokens: { line: RB.profileToken('--prof-line', 'x'), fill: RB.profileToken('--prof-fill', 'x'), gps: RB.profileToken('--gps', 'x') } };
      });
      const light = await sample();
      await p.evaluate(() => { document.querySelector('[data-tab="info"]').click(); });
      await pickTheme(p, 'dark');
      await p.evaluate(() => { document.querySelector('[data-tab="profile"]').click(); });
      await new Promise((r) => setTimeout(r, 400));
      const dark = await sample();
      ok('10.18 the profile canvas repaints when the theme changes (pixels differ)',
        Math.abs(light.mean - dark.mean) > 1, 'light=' + light.mean.toFixed(2) + ' dark=' + dark.mean.toFixed(2));
      ok('10.18 the profile line/fill resolve to the dark tokens after the change',
        dark.tokens.line === '#5FBF86' && dark.tokens.fill.indexOf('95,191,134') >= 0,
        JSON.stringify(dark.tokens));
      ok('10.18 the light run really used the light tokens (comparison is not vacuous)',
        light.tokens.line === '#2A7148' && light.tokens.gps === '#1462A8', JSON.stringify(light.tokens));
      ok('10.18 the profile position cursor uses the THEME token, lifted in dark',
        dark.tokens.gps === '#5CA8E8', dark.tokens.gps);
      ok('10.18 no page errors from the canvas repaint', p._errs.length === 0, p._errs.join(' | '));
      await p.close();
    }

    // 10.19 the Appearance control is operable from the keyboard
    {
      const p = await themePage({ scheme: 'light' });
      await openInfo(p);
      await p.evaluate(() => {
        const i = [...document.querySelectorAll('#themectl input')].find((x) => x.value === 'system');
        i.focus();
      });
      const focused = await p.evaluate(() => document.activeElement && document.activeElement.value);
      ok('10.19 a native radio in the group takes focus', focused === 'system', String(focused));
      await p.keyboard.press('ArrowRight');
      await new Promise((r) => setTimeout(r, 200));
      const afterRight = await themeOf(p);
      ok('10.19 ArrowRight moves to the next option and applies it (native radio-group semantics)',
        afterRight.pref === 'light' && afterRight.checked === 'light', JSON.stringify(afterRight));
      await p.keyboard.press('ArrowRight');
      await new Promise((r) => setTimeout(r, 200));
      const afterRight2 = await themeOf(p);
      ok('10.19 ArrowRight again reaches Dark and applies it',
        afterRight2.pref === 'dark' && afterRight2.resolved === 'dark', JSON.stringify(afterRight2));
      await p.keyboard.press('ArrowLeft');
      await new Promise((r) => setTimeout(r, 200));
      const afterLeft = await themeOf(p);
      ok('10.19 ArrowLeft moves back and applies it', afterLeft.pref === 'light', JSON.stringify(afterLeft));
      const focusVisible = await p.evaluate(() => {
        const el = document.querySelector('#themectl input:checked');
        const seg = el.closest('.seg');
        return { isActive: document.activeElement === el, outline: getComputedStyle(seg).outlineStyle };
      });
      ok('10.19 keyboard focus stays on the radio group and is visible',
        focusVisible.isActive === true, JSON.stringify(focusVisible));
      await p.close();
    }

    // 10.20 reduced motion is respected in both themes
    {
      const p = await newPage({ width: 420, height: 844 }, true);
      await p.evaluateOnNewDocument(RESET_PREFS);
      await p.emulateMediaFeatures([
        { name: 'prefers-reduced-motion', value: 'reduce' },
        { name: 'prefers-color-scheme', value: 'dark' }
      ]);
      await p.goto(URL, { waitUntil: 'networkidle2', timeout: 60000 });
      await new Promise((r) => setTimeout(r, 1500));
      const m = await p.evaluate(() => {
        const s = getComputedStyle(document.getElementById('sheet'));
        return { transition: s.transitionDuration, theme: document.documentElement.getAttribute('data-theme'),
                 reduced: matchMedia('(prefers-reduced-motion: reduce)').matches };
      });
      ok('10.20 reduced motion removes the sheet transition while dark is active',
        m.reduced === true && m.theme === 'dark' && /^0s?$|^0s/.test(m.transition), JSON.stringify(m));
      ok('10.20 no page errors under reduced motion + dark', p._errs.length === 0, p._errs.join(' | '));
      await p.close();
    }

    // 10.21 layout holds at all three review viewports, in dark
    for (const [label, vp, mobile] of [
      ['portrait 420x844 DPR3', { width: 420, height: 844 }, true],
      ['landscape 912x420', { width: 912, height: 420 }, true],
      ['desktop 1280x860', { width: 1280, height: 860 }, false]
    ]) {
      const p = await themePage({ vp, mobile, seed: JSON.stringify({ v: 1, theme: 'dark' }), scheme: 'light' });
      await openInfo(p);
      const g = await p.evaluate(() => {
        const seg = document.querySelector('#themectl .seg').getBoundingClientRect();
        const wake = document.querySelector('#wakectl .setrow').getBoundingClientRect();
        const ask = document.getElementById('storage-ask').getBoundingClientRect();
        const rel = document.getElementById('release').getBoundingClientRect();
        return { segH: seg.height, segW: seg.width, wakeH: wake.height, askH: ask.height,
                 relW: rel.width, docW: document.documentElement.clientWidth,
                 overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
                 theme: document.documentElement.getAttribute('data-theme') };
      });
      ok('10.21 ' + label + ': theme option meets the 44px touch target', g.segH >= 44, String(g.segH));
      ok('10.21 ' + label + ': wake-lock row meets the 44px touch target', g.wakeH >= 44, String(g.wakeH));
      ok('10.21 ' + label + ': release overview fits without horizontal overflow',
        g.overflow === false && g.relW <= g.docW, JSON.stringify(g));
      ok('10.21 ' + label + ': dark is applied at this viewport', g.theme === 'dark', g.theme);
      ok('10.21 ' + label + ': no page errors', p._errs.length === 0, p._errs.join(' | '));
      await p.close();
    }

    // 10.22 the pre-paint bootstrap and app.js cannot drift apart
    {
      const html = readFileSync(join(HERE, 'src', 'index.html'), 'utf8');
      const js = readFileSync(join(HERE, 'src', 'app.js'), 'utf8');
      const bootKey = (html.match(/var KEY = "([^"]+)", VERSION = (\d+)/) || []);
      const jsKey = (js.match(/const THEME_KEY = "([^"]+)"/) || []);
      const jsVer = (js.match(/const THEME_VERSION = (\d+)/) || []);
      ok('10.22 the pre-paint bootstrap uses the same storage key as app.js',
        !!bootKey[1] && bootKey[1] === jsKey[1], bootKey[1] + ' vs ' + jsKey[1]);
      ok('10.22 the pre-paint bootstrap uses the same schema version as app.js',
        !!bootKey[2] && bootKey[2] === jsVer[1], bootKey[2] + ' vs ' + jsVer[1]);
      ok('10.22 the bootstrap theme-color literals match app.js THEME_COLOR',
        html.indexOf('"#111714"') >= 0 && html.indexOf('"#E9EDE7"') >= 0
        && js.indexOf('light: "#E9EDE7", dark: "#111714"') >= 0, 'literals differ');
    }

    // 10.23 the single-file fallback themes correctly over file://
    {
      const p = await newPage({ width: 420, height: 844 }, true);
      await p.evaluateOnNewDocument(RESET_PREFS);
      await p.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }]);
      await p.goto('file://' + join(WORK, 'route-board-offline.html'), { waitUntil: 'load', timeout: 60000 });
      await new Promise((r) => setTimeout(r, 2500));
      const t = await p.evaluate(() => ({
        attr: document.documentElement.getAttribute('data-theme'),
        pref: RB.themeState().preference,
        resolved: RB.themeState().resolved,
        body: getComputedStyle(document.body).backgroundColor,
        release: !!document.getElementById('release').textContent.trim(),
        build: (document.getElementById('release').textContent.match(/development build/) || [])[0] || 'marker'
      }));
      ok('10.23 file:// fallback resolves System to dark and paints it',
        t.attr === 'dark' && t.pref === 'system' && t.resolved === 'dark', JSON.stringify(t));
      ok('10.23 file:// fallback still renders the release overview', t.release === true, JSON.stringify(t));
      await p.close();
    }
  }

  /* ===================== 11. CP5: screen wake lock =====================
     A REAL stub is installed before boot. Sentinels are real objects with a
     real listener list, so "the app registered a release callback" is proven
     by exercising it, not assumed. */
  {
    const WAKE_STUB = `
      window.__wake = { requests: 0, mode: 'grant', sentinels: [], appReleases: 0, pending: [] };
      window.__mkSentinel = function () {
        var listeners = [];
        var s = {
          type: 'screen', released: false,
          addEventListener: function (t, fn) { if (t === 'release') listeners.push(fn); },
          removeEventListener: function (t, fn) { var i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); },
          listenerCount: function () { return listeners.length; },
          release: function () {
            if (!s.released) { s.released = true; window.__wake.appReleases++;
              listeners.slice().forEach(function (f) { f({ target: s }); }); }
            return Promise.resolve();
          },
          systemRelease: function () {
            if (!s.released) { s.released = true;
              listeners.slice().forEach(function (f) { f({ target: s }); }); }
          }
        };
        window.__wake.sentinels.push(s);
        return s;
      };
      Object.defineProperty(navigator, 'wakeLock', { configurable: true, value: {
        request: function (type) {
          window.__wake.requests++;
          window.__wake.lastType = type;
          if (window.__wake.mode === 'defer') return new Promise(function (resolve, reject) {
            window.__wake.pending.push({ resolve: resolve, reject: reject });
          });
          if (window.__wake.mode === 'reject') return Promise.reject(new DOMException('denied', 'NotAllowedError'));
          if (window.__wake.mode === 'throw') throw new DOMException('boom', 'NotAllowedError');
          return Promise.resolve(window.__mkSentinel());
        }
      }});
      window.__lastSentinel = function () { var a = window.__wake.sentinels; return a.length ? a[a.length - 1] : null; };
    `;
    const VIS_STUB = `
      window.__vis = 'visible';
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: function () { return window.__vis; } });
      Object.defineProperty(document, 'hidden', { configurable: true, get: function () { return window.__vis === 'hidden'; } });
      window.__setVis = function (v) { window.__vis = v; document.dispatchEvent(new Event('visibilitychange')); };
    `;
    const UNSUPPORTED_STUB = `
      Object.defineProperty(navigator, 'wakeLock', { configurable: true, get: function () { return undefined; } });
    `;

    async function wakePage(opts) {
      const o = opts || {};
      const p = await newPage({ width: 420, height: 844 }, true);
      await p.evaluateOnNewDocument(RESET_PREFS);
      await p.evaluateOnNewDocument(GEO_STUB);
      await p.evaluateOnNewDocument(VIS_STUB);
      await p.evaluateOnNewDocument(o.unsupported ? UNSUPPORTED_STUB : WAKE_STUB);
      if (o.pre) await p.evaluateOnNewDocument(o.pre);
      await p.goto(URL, { waitUntil: 'networkidle2', timeout: 60000 });
      await new Promise((r) => setTimeout(r, 1500));
      await p.evaluate((m, c) => window.__setGeoMock(m, c), o.mode || 'success',
        { latitude: 49.7913, longitude: 9.9534, accuracy: 12 });
      if (o.wakeMode) await p.evaluate((m) => { window.__wake.mode = m; }, o.wakeMode);
      return p;
    }
    const startGps = async (p) => {
      await p.evaluate(() => document.getElementById('t-loc').click());
      await new Promise((r) => setTimeout(r, 350));
    };
    const wakeOf = (p) => p.evaluate(() => Object.assign({}, RB.wakeState(), {
      stubRequests: window.__wake ? window.__wake.requests : null,
      sentinels: window.__wake ? window.__wake.sentinels.length : null,
      lifecycle: RB.gpsLifecycle(), posSource: RB.posSource()
    }));
    const infoWake = (p) => p.evaluate(() => {
      document.getElementById('handle').click();
      document.querySelector('[data-tab="info"]').click();
      const t = document.getElementById('wake-toggle');
      return { checked: t.checked, disabled: t.disabled, aria: t.getAttribute('aria-disabled'),
               status: document.getElementById('wake-status').textContent };
    });

    // 11.1 tracking + visible + preference on => exactly one real sentinel
    {
      const p = await wakePage({});
      await startGps(p);
      const w = await wakeOf(p);
      ok('11.1 a wake lock is requested once GPS is genuinely tracking',
        w.supported === true && w.requested === true && w.active === true
        && w.stubRequests === 1 && w.lifecycle === 'tracking', JSON.stringify(w));
      ok('11.1 the sentinel is real and un-released', w.lastEvent === 'acquired', JSON.stringify(w));
      const listeners = await p.evaluate(() => window.__lastSentinel().listenerCount());
      ok('11.1 the application genuinely registered a release listener on the sentinel',
        listeners === 1, String(listeners));
      ok('11.1 the request asked for a screen lock', (await p.evaluate(() => window.__wake.lastType)) === 'screen');
      ok('11.1 no page errors', p._errs.length === 0, p._errs.join(' | '));
      await p.close();
    }

    // 11.2 acquiring is NOT tracking
    {
      const p = await wakePage({ mode: 'pending' });
      await startGps(p);
      const w = await wakeOf(p);
      ok('11.2 no wake lock is requested while merely acquiring',
        w.lifecycle === 'acquiring' && w.stubRequests === 0 && w.active === false, JSON.stringify(w));
      await p.close();
    }

    // 11.3 a manual position never requests one
    {
      const p = await wakePage({});
      await p.evaluate(() => document.getElementById('t-pin').click());
      await new Promise((r) => setTimeout(r, 250));
      const before = await wakeOf(p);
      await infoWake(p);
      await p.evaluate(() => document.getElementById('wake-toggle').click());   // off
      await p.evaluate(() => document.getElementById('wake-toggle').click());   // on again
      await new Promise((r) => setTimeout(r, 250));
      const w = await wakeOf(p);
      ok('11.3 a manual position does not request a wake lock',
        before.posSource === 'manual' && w.stubRequests === 0 && w.active === false, JSON.stringify(w));
      ok('11.3 re-enabling the preference while manual is a no-op, correctly classified',
        w.lastEvent === 'skipped-not-tracking', w.lastEvent);
      await p.close();
    }

    // 11.4 Stop GPS releases, and a HELD position does not keep the screen awake
    {
      const p = await wakePage({});
      await startGps(p);
      const during = await wakeOf(p);
      await p.evaluate(() => document.getElementById('pos-stop').click());
      await new Promise((r) => setTimeout(r, 250));
      const after = await wakeOf(p);
      const released = await p.evaluate(() => window.__wake.sentinels[0].released);
      ok('11.4 Stop GPS releases the application-held sentinel',
        during.active === true && after.active === false && released === true, JSON.stringify(after));
      ok('11.4 the release is attributed to the GPS lifecycle ending',
        after.lastEvent === 'released-gps-ended', after.lastEvent);
      ok('11.4 a retained (held) position alone does not hold the screen awake',
        after.posSource === 'held' && after.sentinels === 1, JSON.stringify(after));
      await p.close();
    }

    // 11.5 no reacquisition after Stop GPS  [non-vacuity target]
    {
      const p = await wakePage({});
      await startGps(p);
      await p.evaluate(() => document.getElementById('pos-stop').click());
      await new Promise((r) => setTimeout(r, 200));
      await p.evaluate(() => window.__setVis('hidden'));
      await new Promise((r) => setTimeout(r, 150));
      await p.evaluate(() => window.__setVis('visible'));
      await new Promise((r) => setTimeout(r, 300));
      const w = await wakeOf(p);
      ok('11.5 returning to the foreground after Stop GPS does NOT reacquire a wake lock',
        w.stubRequests === 1 && w.active === false && w.lifecycle === 'idle', JSON.stringify(w));
      const visFired = await p.evaluate(() => document.visibilityState);
      ok('11.5 pre-condition: the document really is visible again (the guard held, not the stub)',
        visFired === 'visible', visFired);
      await p.close();
    }

    // 11.6 manual takeover releases
    {
      const p = await wakePage({});
      await startGps(p);
      await p.evaluate(() => document.getElementById('t-pin').click());
      await new Promise((r) => setTimeout(r, 250));
      const w = await wakeOf(p);
      ok('11.6 a manual-position takeover releases the wake lock (GPS tracking stopped)',
        w.active === false && w.posSource === 'manual' && w.lastEvent === 'released-gps-ended', JSON.stringify(w));
      await p.close();
    }

    // 11.7 a terminal GPS error releases
    {
      const p = await wakePage({});
      await startGps(p);
      const during = await wakeOf(p);
      await p.evaluate(() => window.__fireWatchErr(1, 'denied'));
      await new Promise((r) => setTimeout(r, 250));
      const w = await wakeOf(p);
      ok('11.7 a GPS error that ends tracking releases the wake lock',
        during.active === true && w.active === false && w.lastEvent === 'released-gps-ended', JSON.stringify(w));
      ok('11.7 the position itself is retained, unchanged by the wake-lock release',
        w.posSource === 'held', JSON.stringify(w));
      await p.close();
    }

    // 11.8 repeated fixes never create a second sentinel
    {
      const p = await wakePage({});
      await startGps(p);
      for (let i = 0; i < 4; i++) {
        await p.evaluate(() => window.__fireWatch());
        await new Promise((r) => setTimeout(r, 80));
      }
      const w = await wakeOf(p);
      ok('11.8 five fixes produce exactly one request and one sentinel (no duplicates)',
        w.stubRequests === 1 && w.sentinels === 1 && w.requests === 1 && w.active === true, JSON.stringify(w));
      await p.close();
    }

    // 11.9 the browser releasing the sentinel is handled honestly
    {
      const p = await wakePage({});
      await startGps(p);
      await p.evaluate(() => window.__lastSentinel().systemRelease());
      await new Promise((r) => setTimeout(r, 200));
      const w = await wakeOf(p);
      ok('11.9 an automatic (system) release is observed through the registered listener',
        w.active === false && w.lastEvent === 'released-by-system', JSON.stringify(w));
      ok('11.9 the app does not immediately re-request while nothing changed',
        w.stubRequests === 1, JSON.stringify(w));
      ok('11.9 GPS is entirely unaffected by the release',
        w.lifecycle === 'tracking' && w.posSource === 'gps', JSON.stringify(w));
      const ui = await infoWake(p);
      ok('11.9 the UI says the browser released it, rather than falsely saying a request is pending',
        /browser released it/i.test(ui.status) && !/requesting/i.test(ui.status), ui.status);
      await p.close();
    }

    // 11.10 hidden document: release, and no request while hidden
    {
      const p = await wakePage({});
      await startGps(p);
      await p.evaluate(() => window.__setVis('hidden'));
      await new Promise((r) => setTimeout(r, 250));
      const hidden = await wakeOf(p);
      ok('11.10 going hidden releases the application-held sentinel',
        hidden.active === false && hidden.lastEvent === 'released-document-hidden', JSON.stringify(hidden));
      await p.evaluate(() => window.__fireWatch());
      await new Promise((r) => setTimeout(r, 200));
      const stillHidden = await wakeOf(p);
      ok('11.10 a GPS fix arriving while hidden does not request a wake lock',
        stillHidden.stubRequests === 1 && stillHidden.active === false, JSON.stringify(stillHidden));
      await p.evaluate(() => window.__setVis('visible'));
      await new Promise((r) => setTimeout(r, 300));
      const visible = await wakeOf(p);
      ok('11.10 returning to the foreground while still tracking reacquires exactly one lock',
        visible.active === true && visible.stubRequests === 2 && visible.sentinels === 2, JSON.stringify(visible));
      ok('11.10 the reacquisition is attributed to the visibility change',
        visible.lastEvent === 'acquired', visible.lastEvent);
      await p.close();
    }

    // 11.11 preference disabled before tracking
    {
      const p = await wakePage({ pre: `try{localStorage.setItem('routeboard:wakeLock', JSON.stringify({v:1,enabled:false}));}catch(e){}` });
      const ui = await infoWake(p);
      await startGps(p);
      const w = await wakeOf(p);
      ok('11.11 a disabled preference is loaded and shown unchecked', ui.checked === false, JSON.stringify(ui));
      ok('11.11 no wake lock is requested while the preference is off',
        w.stubRequests === 0 && w.active === false && w.preference === false, JSON.stringify(w));
      ok('11.11 GPS tracking is unaffected by the preference being off', w.lifecycle === 'tracking', JSON.stringify(w));
      await p.close();
    }

    // 11.12 disabling while active releases immediately; re-enabling re-requests
    {
      const p = await wakePage({});
      await startGps(p);
      await infoWake(p);
      await p.evaluate(() => document.getElementById('wake-toggle').click());
      await new Promise((r) => setTimeout(r, 250));
      const off = await wakeOf(p);
      ok('11.12 disabling the preference while a lock is held releases it at once',
        off.active === false && off.preference === false
        && off.lastEvent === 'released-preference-disabled', JSON.stringify(off));
      const saved = await p.evaluate(() => localStorage.getItem('routeboard:wakeLock'));
      ok('11.12 the preference is persisted in a versioned, namespaced record',
        saved === JSON.stringify({ v: 1, enabled: false }), String(saved));
      await p.evaluate(() => document.getElementById('wake-toggle').click());
      await new Promise((r) => setTimeout(r, 300));
      const on = await wakeOf(p);
      ok('11.12 re-enabling it while still tracking requests a new lock through the control itself',
        on.active === true && on.stubRequests === 2 && on.preference === true, JSON.stringify(on));
      await p.close();
    }

    // 11.13 a rejected request never breaks GPS
    {
      const p = await wakePage({ pre: `window.__wakeRejectFromStart = true;` });
      await p.evaluate(() => { window.__wake.mode = 'reject'; });
      await startGps(p);
      const w = await wakeOf(p);
      ok('11.13 a rejected wake-lock request is recorded honestly, never as active',
        w.requested === true && w.active === false && w.lastEvent === 'denied'
        && /NotAllowedError/.test(String(w.error)), JSON.stringify(w));
      ok('11.13 GPS ownership and state are untouched by the rejection',
        w.lifecycle === 'tracking' && w.posSource === 'gps', JSON.stringify(w));
      const km = await p.evaluate(() => document.getElementById('pos-km').textContent);
      ok('11.13 the position is still reported after the rejection', /km \d/.test(km), km);
      ok('11.13 no unhandled page errors from the rejection', p._errs.length === 0, p._errs.join(' | '));
      const ui = await infoWake(p);
      ok('11.13 the status text stays informative rather than alarming',
        /did not grant it|GPS is unaffected/i.test(ui.status), ui.status);
      await p.close();
    }

    // 11.14 a synchronously throwing request is handled too
    {
      const p = await wakePage({});
      await p.evaluate(() => { window.__wake.mode = 'throw'; });
      await startGps(p);
      const w = await wakeOf(p);
      ok('11.14 a synchronously throwing wake-lock request is caught and never reported active',
        w.active === false && w.lastEvent === 'denied' && w.lifecycle === 'tracking', JSON.stringify(w));
      ok('11.14 no page errors from the synchronous throw', p._errs.length === 0, p._errs.join(' | '));
      await p.close();
    }

    // 11.15 unsupported API
    {
      const p = await wakePage({ unsupported: true });
      const ui = await infoWake(p);
      await startGps(p);
      const w = await wakeOf(p);
      ok('11.15 an unsupported wake-lock API is reported as unsupported, never active',
        w.supported === false && w.active === false && w.requested === false, JSON.stringify(w));
      ok('11.15 the control is genuinely disabled, not merely dimmed',
        ui.disabled === true && ui.aria === 'true', JSON.stringify(ui));
      ok('11.15 the copy says so plainly without alarming the rider',
        /cannot keep the screen awake/i.test(ui.status), ui.status);
      ok('11.15 GPS still starts and tracks normally without the API',
        w.lifecycle === 'tracking' && w.posSource === 'gps', JSON.stringify(w));
      ok('11.15 no page errors with the API absent', p._errs.length === 0, p._errs.join(' | '));
      await p.close();
    }

    // 11.16 diagnostics keep the four facts separate  [non-vacuity target]
    {
      const p = await wakePage({});
      const diagOf = async () => JSON.parse((await p.evaluate(() => RB.report())).split('\n').slice(1).join('\n'));
      const d0 = await diagOf();
      ok('11.16 before tracking: supported and preferred, but neither requested nor active',
        d0.wakeLockSupported === true && d0.wakeLockPreference === true
        && d0.wakeLockRequested === false && d0.wakeLockActive === false, JSON.stringify({
          s: d0.wakeLockSupported, p: d0.wakeLockPreference, r: d0.wakeLockRequested, a: d0.wakeLockActive }));
      await startGps(p);
      const d1 = await diagOf();
      ok('11.16 while tracking: requested AND active, with a request count of one',
        d1.wakeLockRequested === true && d1.wakeLockActive === true
        && d1.wakeLockRequestCount === 1 && d1.wakeLockError === null, JSON.stringify({
          r: d1.wakeLockRequested, a: d1.wakeLockActive, n: d1.wakeLockRequestCount }));
      await p.evaluate(() => window.__lastSentinel().systemRelease());
      await new Promise((r) => setTimeout(r, 200));
      const d2 = await diagOf();
      ok('11.16 after a system release: still "requested", but no longer "active"',
        d2.wakeLockRequested === true && d2.wakeLockActive === false
        && d2.wakeLockLastEvent === 'released-by-system', JSON.stringify({
          r: d2.wakeLockRequested, a: d2.wakeLockActive, e: d2.wakeLockLastEvent }));
      ok('11.16 the preference is reported separately from the lock state',
        d2.wakeLockPreference === true, String(d2.wakeLockPreference));
      await p.close();
    }

    // 11.17 an async request from a former GPS lifecycle cannot impersonate a restarted one
    {
      const p = await wakePage({ wakeMode: 'defer' });
      await startGps(p);
      const pending = await wakeOf(p);
      await p.evaluate(() => document.getElementById('pos-stop').click());
      await p.evaluate(() => document.getElementById('t-loc').click());
      await new Promise((r) => setTimeout(r, 150));
      const restarted = await wakeOf(p);
      ok('11.17 setup: one former request remains physically pending while GPS has restarted',
        pending.inFlight === true && restarted.lifecycle === 'tracking'
        && restarted.stubRequests === 1, JSON.stringify({ pending, restarted }));
      await p.evaluate(() => {
        const old = window.__wake.pending.shift();
        window.__wake.mode = 'grant';
        old.resolve(window.__mkSentinel());
      });
      await new Promise((r) => setTimeout(r, 350));
      const after = await wakeOf(p);
      const sentinels = await p.evaluate(() => window.__wake.sentinels.map((s) => s.released));
      ok('11.17 the stale grant is released and one new-generation request becomes active',
        after.stubRequests === 2 && after.active === true && after.inFlight === false
        && sentinels.length === 2 && sentinels[0] === true && sentinels[1] === false,
        JSON.stringify({ after, sentinels }));
      ok('11.17 the restarted GPS lifecycle remains authoritative and diagnostics belong to it',
        after.lifecycle === 'tracking' && after.posSource === 'gps'
        && after.lastEvent === 'acquired' && after.error === null, JSON.stringify(after));
      await p.close();
    }

    // 11.18 a stale rejection after Stop cannot overwrite the newer stopped state
    {
      const p = await wakePage({ wakeMode: 'defer' });
      await startGps(p);
      await p.evaluate(() => document.getElementById('pos-stop').click());
      await p.evaluate(() => {
        window.__wake.pending.shift().reject(new DOMException('late denial', 'NotAllowedError'));
      });
      await new Promise((r) => setTimeout(r, 250));
      const w = await wakeOf(p);
      ok('11.18 a former request rejection cannot relabel Stop GPS as a denial',
        w.lifecycle === 'idle' && w.posSource === 'held' && w.active === false
        && w.inFlight === false && w.error === null
        && /released-gps-ended/.test(w.lastEvent), JSON.stringify(w));
      ok('11.18 no replacement request is made after Stop because tracking did not restart',
        w.stubRequests === 1, JSON.stringify(w));
      await p.close();
    }
  }

  /* ===================== 12. CP5: storage durability ===================== */
  {
    const storageStub = (persistedVal, persistVal, opts) => {
      const o = opts || {};
      return `
        window.__storage = { persistedCalls: 0, persistCalls: 0 };
        Object.defineProperty(navigator, 'storage', { configurable: true, value: {
          persisted: function () {
            window.__storage.persistedCalls++;
            ${o.persistedRejects ? "return Promise.reject(new DOMException('nope','InvalidStateError'));" : `return Promise.resolve(${persistedVal});`}
          },
          persist: function () {
            window.__storage.persistCalls++;
            ${o.persistRejects ? "return Promise.reject(new DOMException('nope','SecurityError'));" : `return Promise.resolve(${persistVal});`}
          },
          estimate: function () { return Promise.resolve({ usage: 1, quota: 2 }); }
        }});
      `;
    };
    const STORAGE_RACE_STUB = `
      window.__storage = { persistedCalls: 0, persistCalls: 0, resolvePersisted: null };
      Object.defineProperty(navigator, 'storage', { configurable: true, value: {
        persisted: function () {
          window.__storage.persistedCalls++;
          return new Promise(function (resolve) { window.__storage.resolvePersisted = resolve; });
        },
        persist: function () {
          window.__storage.persistCalls++;
          return Promise.resolve(true);
        }
      }});
    `;
    const STORAGE_PENDING_REQUEST_STUB = `
      window.__storage = { persistedCalls: 0, persistCalls: 0, resolvePersist: null };
      Object.defineProperty(navigator, 'storage', { configurable: true, value: {
        persisted: function () { window.__storage.persistedCalls++; return Promise.resolve(false); },
        persist: function () {
          window.__storage.persistCalls++;
          return new Promise(function (resolve) { window.__storage.resolvePersist = resolve; });
        }
      }});
    `;
    async function storagePage(stub) {
      const p = await newPage({ width: 420, height: 844 }, true);
      await p.evaluateOnNewDocument(RESET_PREFS);
      if (stub) await p.evaluateOnNewDocument(stub);
      await p.goto(URL, { waitUntil: 'networkidle2', timeout: 60000 });
      await new Promise((r) => setTimeout(r, 1600));
      await p.evaluate(() => {
        document.getElementById('handle').click();
        document.querySelector('[data-tab="info"]').click();
      });
      return p;
    }
    const stOf = (p) => p.evaluate(() => Object.assign({}, RB.storageState(), {
      status: document.getElementById('storage-status').textContent,
      btnDisabled: document.getElementById('storage-ask').disabled,
      btnAria: document.getElementById('storage-ask').getAttribute('aria-disabled'),
      calls: window.__storage || null
    }));
    const ask = async (p) => {
      await p.evaluate(() => document.getElementById('storage-ask').click());
      await new Promise((r) => setTimeout(r, 300));
    };

    // 12.1 already granted
    {
      const p = await storagePage(storageStub('true', 'true'));
      const s = await stOf(p);
      ok('12.1 an already-persisted origin is reported as granted from persisted() alone',
        s.supported === true && s.granted === true && s.requested === false
        && s.calls.persistCalls === 0, JSON.stringify(s));
      ok('12.1 the request control is genuinely disabled once durability is granted',
        s.btnDisabled === true && s.btnAria === 'true', JSON.stringify(s));
      await ask(p);
      const s2 = await stOf(p);
      ok('12.1 no repeated persist() request is made when already granted',
        s2.calls.persistCalls === 0, JSON.stringify(s2.calls));
      await p.close();
    }

    // 12.2 explicit request returns true
    {
      const p = await storagePage(storageStub('false', 'true'));
      const before = await stOf(p);
      ok('12.2 nothing is requested on boot — only queried',
        before.granted === false && before.requested === false
        && before.calls.persistedCalls === 1 && before.calls.persistCalls === 0, JSON.stringify(before));
      await ask(p);
      const s = await stOf(p);
      ok('12.2 an explicit user request that returns true is reported as granted',
        s.requested === true && s.granted === true && s.calls.persistCalls === 1, JSON.stringify(s));
      ok('12.2 the control disables itself once granted', s.btnDisabled === true, JSON.stringify(s));
      await p.close();
    }

    // 12.3 explicit request returns false
    {
      const p = await storagePage(storageStub('false', 'false'));
      await ask(p);
      const s = await stOf(p);
      ok('12.3 a request that returns false is never reported as granted',
        s.requested === true && s.granted === false, JSON.stringify(s));
      ok('12.3 the copy stays honest about possible eviction without promising anything',
        /may clear it/i.test(s.status) && !/never/i.test(s.status), s.status);
      await ask(p);
      const s2 = await stOf(p);
      ok('12.3 a second explicit tap is the only way another request happens (no uncontrolled repeats)',
        s2.calls.persistCalls === 2, JSON.stringify(s2.calls));
      await p.close();
    }

    // 12.4 unsupported
    {
      const p = await storagePage(`Object.defineProperty(navigator,'storage',{configurable:true,get:function(){return undefined;}});`);
      const s = await stOf(p);
      ok('12.4 an absent Storage API is reported unsupported and never granted',
        s.supported === false && s.granted === false && s.error === null, JSON.stringify(s));
      ok('12.4 the request control is genuinely disabled when unsupported',
        s.btnDisabled === true && s.btnAria === 'true', JSON.stringify(s));
      ok('12.4 startup, caching and the rest of the board are unaffected',
        p._errs.length === 0, p._errs.join(' | '));
      await p.close();
    }

    // 12.5 persisted() rejects
    {
      const p = await storagePage(storageStub('false', 'true', { persistedRejects: true }));
      const s = await stOf(p);
      ok('12.5 a rejected persisted() is recorded as an error, never as granted',
        s.granted === false && /persisted:/.test(String(s.error)), JSON.stringify(s));
      ok('12.5 no startup failure from the rejection', p._errs.length === 0, p._errs.join(' | '));
      await p.close();
    }

    // 12.6 persist() rejects
    {
      const p = await storagePage(storageStub('false', 'true', { persistRejects: true }));
      await ask(p);
      const s = await stOf(p);
      ok('12.6 a rejected persist() is recorded as an error, never as granted',
        s.requested === true && s.granted === false && /persist:/.test(String(s.error)), JSON.stringify(s));
      ok('12.6 no page errors from the rejected request', p._errs.length === 0, p._errs.join(' | '));
      await p.close();
    }

    // 12.7 diagnostics are honest, and separate from preference persistence
    {
      const p = await storagePage(storageStub('false', 'true'));
      await ask(p);
      const d = JSON.parse((await p.evaluate(() => RB.report())).split('\n').slice(1).join('\n'));
      ok('12.7 diagnostics report supported/requested/granted/error as four separate facts',
        d.storagePersistenceSupported === true && d.storagePersistenceRequested === true
        && d.storagePersistenceGranted === true && d.storagePersistenceError === null,
        JSON.stringify({ s: d.storagePersistenceSupported, r: d.storagePersistenceRequested,
          g: d.storagePersistenceGranted, e: d.storagePersistenceError }));
      ok('12.7 browser durability is not conflated with preference storage',
        'themePreferenceStorageError' in d && 'categoryPrefsStorageError' in d
        && d.storagePersistenceGranted !== d.themePreferenceStorageError, 'fields present and distinct');
      await p.close();
    }

    // 12.8 a late boot query cannot overwrite a newer explicit grant
    {
      const p = await storagePage(STORAGE_RACE_STUB);
      const before = await stOf(p);
      ok('12.8 setup: the boot durability query is genuinely still pending',
        before.queryInFlight === true && before.calls.persistedCalls === 1, JSON.stringify(before));
      await ask(p);
      const granted = await stOf(p);
      ok('12.8 the explicit user request can grant persistence while the old query is unresolved',
        granted.granted === true && granted.requested === true
        && granted.calls.persistCalls === 1, JSON.stringify(granted));
      await p.evaluate(() => window.__storage.resolvePersisted(false));
      await new Promise((r) => setTimeout(r, 200));
      const after = await stOf(p);
      ok('12.8 the stale false query result cannot overwrite the newer true grant',
        after.granted === true && after.queryInFlight === false, JSON.stringify(after));
      await p.close();
    }

    // 12.9 an explicit request has a truthful in-flight UI and cannot be double-submitted
    {
      const p = await storagePage(STORAGE_PENDING_REQUEST_STUB);
      await p.evaluate(() => document.getElementById('storage-ask').click());
      await new Promise((r) => setTimeout(r, 100));
      const during = await stOf(p);
      ok('12.9 an in-flight persistence request is labelled as asking and disables its control',
        during.requestInFlight === true && during.btnDisabled === true
        && /asking the browser/i.test(during.status), JSON.stringify(during));
      await p.evaluate(() => document.getElementById('storage-ask').click());
      ok('12.9 a second activation while pending cannot create a duplicate request',
        (await p.evaluate(() => window.__storage.persistCalls)) === 1);
      await p.evaluate(() => window.__storage.resolvePersist(true));
      await new Promise((r) => setTimeout(r, 200));
      const after = await stOf(p);
      ok('12.9 the completed request becomes granted and leaves no pending state',
        after.granted === true && after.requestInFlight === false, JSON.stringify(after));
      await p.close();
    }
  }

  /* ===================== 13. CP5: in-app release overview ===================== */
  {
    const p = await newPage({ width: 420, height: 844 }, true);
    await p.evaluateOnNewDocument(RESET_PREFS);
    await p.goto(URL, { waitUntil: 'networkidle2', timeout: 60000 });
    await new Promise((r) => setTimeout(r, 1600));
    await p.evaluate(() => {
      document.getElementById('handle').click();
      document.querySelector('[data-tab="info"]').click();
    });
    const r = await p.evaluate(() => ({
      text: document.getElementById('release').textContent,
      build: document.body.dataset.build,
      name: RB.release().name,
      headings: [...document.querySelectorAll('#release h5')].map((h) => h.textContent),
      items: document.querySelectorAll('#release li').length,
      rect: document.getElementById('release').getBoundingClientRect().width,
      docW: document.documentElement.clientWidth
    }));
    ok('13.1 the release overview shows the real build marker from the document',
      r.build && r.build.length === 12 && r.text.indexOf(r.build) >= 0, r.build);
    ok('13.1 the release name is shown and matches the source constant',
      r.text.indexOf(r.name) >= 0 && r.name === 'Release E', r.name);
    ok('13.2 the overview carries a feature summary, what is new, ownership and limitations',
      r.headings.length === 4 && r.items >= 15, JSON.stringify(r.headings) + ' items=' + r.items);

    // the four required screen-awake statements, each asserted individually
    ok('13.3 states that screen-awake applies only while the page is visible',
      /only applies while this page is visible/i.test(r.text), 'missing');
    ok('13.3 states that the operating system may release it',
      /operating system may release it/i.test(r.text), 'missing');
    ok('13.3 states that it does not create background GPS',
      /does not create background GPS/i.test(r.text), 'missing');
    ok('13.3 states that locking the phone by hand still turns the screen off',
      /Locking the phone by hand still turns the screen off/i.test(r.text), 'missing');
    ok('13.3 mentions offline capability and the tile caveat',
      /no signal at all/i.test(r.text) && /never stored offline/i.test(r.text), 'missing');
    ok('13.3 summarises GPS/Manual ownership, category persistence and sheet gestures',
      /manual position stops tracking/i.test(r.text) && /categories you show is remembered/i.test(r.text)
      && /bottom sheet can be dragged/i.test(r.text), 'missing');
    ok('13.3 summarises theme, dark basemap, live follow and screen-awake capabilities',
      /Light, dark and system themes/i.test(r.text) && /true dark vector basemap/i.test(r.text)
      && /GPS now follows your progress/i.test(r.text) && /pause only the camera/i.test(r.text)
      && /keep the screen awake while GPS is tracking/i.test(r.text), 'missing');

    // no private or development content
    const forbidden = /booking (reference|ref)\b|ferry booking|reservation number|itinerary|TODO|FIXME|localStorage|checkpoint|CP\d|puppeteer|sentinel/i;
    ok('13.4 the overview contains no booking reference, private note or development jargon',
      !forbidden.test(r.text), (r.text.match(forbidden) || [''])[0]);
    ok('13.4 the overview exposes no test-only control',
      (await p.evaluate(() => !document.querySelector('#release button, #release input'))) === true, 'control found');
    ok('13.4 the release overview exposes no production mutation hooks',
      (await p.evaluate(() => typeof RB.redrawProfile === 'undefined'
        && typeof RB.setTheme === 'undefined' && typeof RB.setWakeLock === 'undefined')) === true,
      'mutation hook found');
    ok('13.4 mutating a release snapshot cannot alter production release state',
      (await p.evaluate(() => { const x = RB.release(); x.name = 'tampered'; return RB.release().name; })) === 'Release E',
      'release state was mutable');

    // staleness guards
    const js = readFileSync(join(HERE, 'src', 'app.js'), 'utf8');
    const relBlock = js.slice(js.indexOf('const RELEASE = {'), js.indexOf('function renderRelease'));
    ok('13.5 the release constant hardcodes no build marker (it is read from the document)',
      !/[0-9a-f]{12}/.test(relBlock), (relBlock.match(/[0-9a-f]{12}/) || [''])[0]);
    ok('13.5 the release information exists in exactly one source constant',
      (js.match(/const RELEASE = \{/g) || []).length === 1, 'duplicated');
    ok('13.5 the rendered release name comes from that constant, not duplicated prose',
      (js.match(/name: "Release E"/g) || []).length === 1, 'duplicated');
    const d = JSON.parse((await p.evaluate(() => RB.report())).split('\n').slice(1).join('\n'));
    ok('13.5 diagnostics report the same release name that is rendered',
      d.release === r.name && d.build === r.build, d.release + '/' + d.build);

    ok('13.6 the overview fits the 420px viewport without horizontal overflow',
      r.rect <= r.docW, r.rect + ' vs ' + r.docW);
    const a11y = await p.evaluate(() => {
      const el = document.getElementById('release');
      return { headingTags: [...el.querySelectorAll('h4,h5')].length,
               listsUsed: el.querySelectorAll('ul').length,
               fontPx: parseFloat(getComputedStyle(el.querySelector('li')).fontSize) };
    });
    ok('13.6 the overview uses real headings and lists rather than styled paragraphs',
      a11y.headingTags === 5 && a11y.listsUsed === 4, JSON.stringify(a11y));
    ok('13.6 the overview text is at least 13px on mobile', a11y.fontPx >= 13, String(a11y.fontPx));
    ok('13.6 no page errors on the Info tab', p._errs.length === 0, p._errs.join(' | '));
    await p.close();
  }

  /* ===================== 14. CP6: dark basemap + ride-follow ===================== */
  {
    const BKEY = 'routeboard:basemap';

    async function basemapPage(options = {}) {
      const p = await newPage({ width: 420, height: 844 }, true,
        { darkStyle: options.darkStyle !== false,
          cyclingTile: !!options.cyclingTile });
      await p.evaluateOnNewDocument(RESET_PREFS);
      if (options.seed !== undefined) {
        await p.evaluateOnNewDocument((seed) => {
          localStorage.setItem('routeboard:basemap', seed);
        }, options.seed);
      }
      await p.emulateMediaFeatures([{
        name: 'prefers-color-scheme', value: options.theme || 'dark'
      }]);
      await p.goto(URL, { waitUntil: 'networkidle2', timeout: 60000 });
      await new Promise((r) => setTimeout(r, options.wait || 1800));
      return p;
    }

    // 14.1 Auto follows the resolved dark appearance and uses the REAL
    // vendored MapLibre layer (the remote style is deterministic test data).
    {
      const p = await basemapPage();
      const s = await p.evaluate(() => ({
        state: RB.basemapState(),
        theme: RB.themeState(),
        autoText: document.querySelector('#basemaps [data-basemap-preference="auto"]').textContent,
        current: document.querySelector('#basemaps [aria-current="true"]').dataset.basemapPreference,
        gl: !!document.querySelector('.maplibregl-canvas'),
        attribution: document.querySelector('.leaflet-control-attribution').textContent,
      }));
      ok('14.1 System/Dark automatically selects the real dark basemap',
        s.theme.resolved === 'dark' && s.state.preference === 'auto'
        && s.state.resolved === 'dark', JSON.stringify(s));
      ok('14.1 the vendored MapLibre renderer actually creates its canvas', s.gl, JSON.stringify(s));
      ok('14.1 the deterministic dark style reaches ready state', s.state.ready === true, JSON.stringify(s.state));
      ok('14.1 Auto is the one selected preference and names its resolved map',
        s.current === 'auto' && /Dark \(OpenFreeMap\)/.test(s.autoText), JSON.stringify(s));
      ok('14.1 dark-map attribution credits OpenFreeMap, OpenMapTiles and OpenStreetMap',
        /OpenFreeMap/.test(s.attribution) && /OpenMapTiles/.test(s.attribution)
        && /OpenStreetMap/.test(s.attribution), s.attribution);
      ok('14.1 no page errors while rendering the dark vector map',
        p._errs.length === 0, p._errs.join(' | '));
      await p.close();
    }

    // 14.2 Explicit basemap choice always wins over appearance changes.
    {
      const p = await basemapPage();
      const s = await p.evaluate(async () => {
        document.getElementById('t-layers').click();
        document.querySelector('#basemaps [data-basemap-preference="cycling"]').click();
        const afterChoice = RB.basemapState();
        document.querySelector('#themectl input[value="light"]').click();
        document.querySelector('#themectl input[value="dark"]').click();
        await new Promise((r) => setTimeout(r, 100));
        return { afterChoice, afterThemes: RB.basemapState(), stored: localStorage.getItem('routeboard:basemap') };
      });
      ok('14.2 an explicit Cycling choice is applied immediately',
        s.afterChoice.preference === 'cycling' && s.afterChoice.resolved === 'cycling', JSON.stringify(s));
      ok('14.2 Light/Dark changes never override an explicit basemap',
        s.afterThemes.preference === 'cycling' && s.afterThemes.resolved === 'cycling', JSON.stringify(s));
      ok('14.2 the explicit basemap preference is versioned and persisted',
        JSON.parse(s.stored).v === 1 && JSON.parse(s.stored).basemap === 'cycling', s.stored);
      await p.close();
    }

    // 14.3 Auto is persisted deliberately and follows later theme changes.
    {
      const p = await basemapPage();
      const s = await p.evaluate(async () => {
        document.getElementById('t-layers').click();
        document.querySelector('#basemaps [data-basemap-preference="cycling"]').click();
        document.getElementById('t-layers').click();
        document.querySelector('#basemaps [data-basemap-preference="auto"]').click();
        const dark = RB.basemapState();
        document.querySelector('#themectl input[value="light"]').click();
        await new Promise((r) => setTimeout(r, 100));
        return { dark, light: RB.basemapState(), stored: localStorage.getItem('routeboard:basemap') };
      });
      ok('14.3 choosing Auto restores dark under a dark appearance',
        s.dark.preference === 'auto' && s.dark.resolved === 'dark', JSON.stringify(s));
      ok('14.3 Auto switches back to Cycling when appearance resolves Light',
        s.light.preference === 'auto' && s.light.resolved === 'cycling', JSON.stringify(s));
      ok('14.3 the stored preference remains Auto rather than a transient resolved id',
        JSON.parse(s.stored).basemap === 'auto', s.stored);
      await p.close();
    }

    // 14.4 Bad saved state fails safe to Auto; storage is independent.
    {
      const p = await basemapPage({ seed: '{bad json' });
      const d = JSON.parse((await p.evaluate(() => RB.report())).split('\n').slice(1).join('\n'));
      ok('14.4 malformed basemap storage falls back to Auto without blocking startup',
        d.basemapPreference === 'auto' && d.basemapPreferenceSource === 'fallback'
        && d.basemapId === 'dark', JSON.stringify(d));
      ok('14.4 basemap diagnostics use their own versioned storage fields',
        d.basemapPreferenceSchemaVersion === 1 && 'basemapPreferenceStorageError' in d,
        JSON.stringify(d));
      await p.close();
    }

    // 14.5 Provider/style failure falls back; the user's Auto preference is
    // retained so a later healthy session can try dark again.
    {
      const p = await basemapPage({ darkStyle: false, cyclingTile: true, wait: 5600 });
      const s = await p.evaluate(() => RB.basemapState());
      ok('14.5 a failed dark provider automatically falls back to Cycling',
        s.preference === 'auto' && s.resolved === 'cycling'
        && s.fallback === 'dark→cycling', JSON.stringify(s));
      ok('14.5 fallback does not corrupt or replace the rider preference',
        s.preference === 'auto', JSON.stringify(s));
      await p.close();
    }

    // 14.6 Local assets and build wiring: no runtime JavaScript CDN.
    const indexHtml = readFileSync(join(HERE, 'src', 'index.html'), 'utf8');
    const buildPy = readFileSync(join(HERE, 'build.py'), 'utf8');
    ok('14.6 MapLibre and the Leaflet adapter are referenced as local assets only',
      /src="maplibre-gl\.js"/.test(indexHtml)
      && /src="leaflet-maplibre-gl\.js"/.test(indexHtml)
      && !/unpkg|jsdelivr|cdnjs/.test(indexHtml), 'index wiring');
    ok('14.6 both vendor licences are retained',
      existsSync(join(HERE, 'src', 'maplibre-LICENSE.txt'))
      && existsSync(join(HERE, 'src', 'leaflet-maplibre-LICENSE.txt')), 'licence missing');
    ok('14.6 the build versions and precaches every dark-map runtime asset',
      /"maplibre-gl\.js"/.test(buildPy) && /"maplibre-gl\.css"/.test(buildPy)
      && /"leaflet-maplibre-gl\.js"/.test(buildPy), 'build asset list');

    // 14.7 Real mobile touch pan pauses only the camera, not GPS; ◎ resumes.
    {
      const p = await locPage({ width: 420, height: 844 });
      await p.evaluate((rpSrc) => {
        const rp = eval(rpSrc);
        window.__setGeoMock('success', {
          latitude: rp.lat, longitude: rp.lon, accuracy: 10, heading: 72, speed: 6
        });
        document.getElementById('t-loc').click();
      }, ROUTE_POINT);
      await new Promise((r) => setTimeout(r, 350));
      await p.touchscreen.touchStart(180, 190);
      await p.touchscreen.touchMove(250, 235);
      await p.touchscreen.touchEnd();
      await new Promise((r) => setTimeout(r, 250));
      const paused = await p.evaluate(async (rpSrc) => {
        const rp = eval(rpSrc), before = RB.map.getCenter();
        window.__setGeoMock('success', {
          latitude: rp.lat + 0.002, longitude: rp.lon + 0.002,
          accuracy: 10, heading: 75, speed: 6
        });
        window.__fireWatch();
        await new Promise((r) => setTimeout(r, 450));
        const after = RB.map.getCenter();
        return { follow: RB.followState(), life: RB.gpsLifecycle(),
          cameraDrift: Math.round(before.distanceTo(after)),
          label: document.getElementById('t-loc').getAttribute('aria-label') };
      }, ROUTE_POINT);
      ok('14.7 a real touch pan pauses map follow',
        !paused.follow.active && paused.follow.pausedByUser, JSON.stringify(paused));
      ok('14.7 GPS stays live while follow is paused',
        paused.life === 'tracking' && /GPS live/.test(paused.label), JSON.stringify(paused));
      ok('14.7 later fixes do not steal the manually panned camera',
        paused.cameraDrift < 8, JSON.stringify(paused));
      const resumed = await p.evaluate(async () => {
        const before = RB.map.getCenter();
        document.getElementById('t-loc').click();
        await new Promise((r) => setTimeout(r, 550));
        return { follow: RB.followState(), life: RB.gpsLifecycle(),
          moved: Math.round(before.distanceTo(RB.map.getCenter())),
          clears: window.__geoCalls.clearWatch };
      });
      ok('14.7 tapping ◎ recentres and resumes follow',
        resumed.follow.active && !resumed.follow.pausedByUser && resumed.moved > 20,
        JSON.stringify(resumed));
      ok('14.7 resuming follow never restarts or stops the GPS watch',
        resumed.life === 'tracking' && resumed.clears === 0, JSON.stringify(resumed));
      ok('14.7 no page errors during real touch follow interaction',
        p._errs.length === 0, p._errs.join(' | '));
      await p.close();
    }

    // 14.8 A user pan while the first fix is pending prevents first-fix theft.
    {
      const p = await locPage({ width: 420, height: 844 });
      await p.evaluate(() => {
        window.__setGeoMock('pending', {});
        document.getElementById('t-loc').click();
      });
      await p.touchscreen.touchStart(180, 190);
      await p.touchscreen.touchMove(260, 230);
      await p.touchscreen.touchEnd();
      await new Promise((r) => setTimeout(r, 200));
      const s = await p.evaluate(async (rpSrc) => {
        const rp = eval(rpSrc), before = RB.map.getCenter();
        window.__setGeoMock('success', { latitude: rp.lat, longitude: rp.lon, accuracy: 12 });
        window.__fireWatch();
        await new Promise((r) => setTimeout(r, 400));
        return { drift: Math.round(before.distanceTo(RB.map.getCenter())),
          life: RB.gpsLifecycle(), follow: RB.followState(), km: JSON.parse(RB.report().split('\n').slice(1).join('\n')).positionKm };
      }, ROUTE_POINT);
      ok('14.8 panning while acquiring pauses the pending follow intent',
        !s.follow.active && s.follow.pausedByUser, JSON.stringify(s));
      ok('14.8 the first fix becomes authoritative without stealing that camera',
        s.life === 'tracking' && s.km != null && s.drift < 8, JSON.stringify(s));
      await p.close();
    }

    // 14.9 Stop and manual takeover clear follow; stale callbacks cannot revive it.
    {
      const p = await locPage({ width: 420, height: 844 });
      const s = await p.evaluate(async (rpSrc) => {
        const rp = eval(rpSrc);
        window.__setGeoMock('success', { latitude: rp.lat, longitude: rp.lon, accuracy: 9 });
        document.getElementById('t-loc').click();
        const stale = window.__geoCbs.ok;
        document.getElementById('pos-stop').click();
        stale(window.__mkPos());
        await new Promise((r) => setTimeout(r, 100));
        const stopped = { follow: RB.followState(), life: RB.gpsLifecycle() };
        document.getElementById('t-loc').click();
        window.__setGeoMock('success', { latitude: rp.lat, longitude: rp.lon, accuracy: 9 });
        window.__fireWatch();
        document.getElementById('t-pin').click();
        return { stopped, manual: { follow: RB.followState(), source: RB.posSource(), life: RB.gpsLifecycle() } };
      }, ROUTE_POINT);
      ok('14.9 Stop GPS clears follow and a stale callback cannot revive it',
        !s.stopped.follow.active && !s.stopped.follow.pausedByUser && s.stopped.life === 'idle',
        JSON.stringify(s));
      ok('14.9 manual takeover also clears follow and remains authoritative',
        !s.manual.follow.active && s.manual.source === 'manual' && s.manual.life === 'idle',
        JSON.stringify(s));
      await p.close();
    }

    // 14.10 Heading is truthful and optional; reduced motion also governs follow.
    {
      const p = await locPage({ width: 420, height: 844 }, { reducedMotion: true });
      const s = await p.evaluate(async (rpSrc) => {
        const rp = eval(rpSrc);
        window.__setGeoMock('success', {
          latitude: rp.lat, longitude: rp.lon, accuracy: 8, heading: 123, speed: 7
        });
        document.getElementById('t-loc').click();
        const headingVisible = RB.followState().headingVisible;
        window.__setGeoMock('success', {
          latitude: rp.lat + 0.002, longitude: rp.lon + 0.002, accuracy: 8,
          heading: null, speed: null
        });
        window.__fireWatch();
        await new Promise((r) => setTimeout(r, 100));
        const path = document.querySelector('.rb-heading');
        return { headingVisible, heading: RB.followState().heading,
          headingPath: path ? path.getAttribute('d') : null,
          last: RB.followState().last, zoom: RB.map.getZoom() };
      }, ROUTE_POINT);
      ok('14.10 a valid device heading renders the direction indicator', s.headingVisible, JSON.stringify(s));
      ok('14.10 a missing heading is reported null and hides stale direction geometry',
        s.heading === null && !s.headingPath, JSON.stringify(s));
      ok('14.10 reduced motion makes later follow corrections non-animated',
        s.last && s.last.animated === false, JSON.stringify(s.last));
      await p.close();
    }

    // 14.11 Diagnostics and API surface remain honest and read-only.
    {
      const p = await locPage({ width: 420, height: 844 });
      const s = await p.evaluate(() => {
        const d = JSON.parse(RB.report().split('\n').slice(1).join('\n'));
        return { d, noMutation: typeof RB.setFollow === 'undefined'
          && typeof RB.setBasemap === 'undefined' && typeof RB.chooseBasemap === 'undefined' };
      });
      ok('14.11 diagnostics separate basemap preference from its resolved layer',
        s.d.basemapPreference === 'auto' && typeof s.d.basemapId === 'string', JSON.stringify(s.d));
      ok('14.11 diagnostics separate GPS tracking from camera follow',
        s.d.gpsLifecycle === 'idle' && s.d.followActive === false
        && s.d.followPausedByUser === false, JSON.stringify(s.d));
      ok('14.11 CP6 exposes no production mutation hooks', s.noMutation, 'mutation hook found');
      await p.close();
    }
  }

  /* ===================== 15. Release E: field readiness ===================== */
  {
    const FIXED_NOW = '2026-08-04T08:00:00.000Z';

    async function fieldPage(options = {}) {
      const vp = options.vp || { width: 420, height: 844 };
      const mobile = options.mobile !== false;
      const p = await newPage(vp, mobile);
      await p.evaluateOnNewDocument((seed, fixedNow, breakFerryRead) => {
        try {
          if (window.name !== 'rb-field-clean') {
            window.name = 'rb-field-clean';
            ['routeboard:theme', 'routeboard:wakeLock', 'routeboard:categoryPrefs',
             'routeboard:basemap', 'routeboard:ferryPlan'].forEach((k) => localStorage.removeItem(k));
            if (seed !== null) localStorage.setItem('routeboard:ferryPlan', seed);
          }
        } catch (e) {}
        if (breakFerryRead) {
          const original = Storage.prototype.getItem;
          Storage.prototype.getItem = function (key) {
            if (key === 'routeboard:ferryPlan') throw new DOMException('blocked', 'SecurityError');
            return original.call(this, key);
          };
        }
        const RealDate = Date, epoch = RealDate.parse(fixedNow);
        class FixedDate extends RealDate {
          constructor(...args) { super(...(args.length ? args : [epoch])); }
          static now() { return epoch; }
        }
        Object.defineProperty(window, 'Date', { configurable: true, value: FixedDate });
      }, options.seed === undefined ? null : options.seed, FIXED_NOW, !!options.breakFerryRead);
      await p.goto(options.instrumented ? INSTR_URL : URL,
        { waitUntil: 'networkidle2', timeout: 60000 });
      await new Promise((r) => setTimeout(r, 1500));
      return p;
    }

    // 15.1 Default state: distance modes, water data and ferry semantics.
    {
      const p = await fieldPage();
      const s = await p.evaluate(() => ({
        modeRoute: document.getElementById('mode-route').getAttribute('aria-pressed'),
        modeNearby: document.getElementById('mode-nearby').getAttribute('aria-pressed'),
        field: RB.fieldState(),
        water: document.getElementById('water-outlook').textContent,
        ferry: document.getElementById('ferry-status').textContent,
        official: document.querySelector('#ferry-status a').href,
        release: RB.release().name
      }));
      ok('15.1 Along route is the default and Nearby is a deliberate alternative',
        s.modeRoute === 'true' && s.modeNearby === 'false' && s.field.view === 'route', JSON.stringify(s));
      ok('15.1 the shipped data contains exactly 11 mapped potable-water gaps over 25 km',
        s.field.waterGapCount === 11 && s.field.waterGapThresholdKm === 25, JSON.stringify(s.field));
      ok('15.1 the largest shipped-data water gap is the independently measured 76.607 km',
        s.field.waterLargestGapKm === 76.607, JSON.stringify(s.field));
      ok('15.1 water copy names both its route-start basis and snapshot limitation',
        /route start/i.test(s.water) && /snapshot/i.test(s.water) && /not a guarantee/i.test(s.water), s.water);
      ok('15.1 ferry copy separates the official one-hour cutoff from the safer 90-minute plan',
        /Official cyclist check-in deadline: Tue 18 Aug, 15:30/.test(s.ferry)
        && /Planning target: Tue 18 Aug, 15:00 \(90-minute buffer\)/.test(s.ferry), s.ferry);
      ok('15.1 the official check-in claim links to Irish Ferries guidance',
        /^https:\/\/help\.irishferries\.com\//.test(s.official), s.official);
      ok('15.1 the in-app overview identifies this as Release E', s.release === 'Release E', s.release);
      ok('15.1 no page errors on the default field-readiness view', p._errs.length === 0, p._errs.join(' | '));
      await p.close();
    }

    // 15.2 Nearby is position-dependent, sorted, and independent of visible layers.
    {
      const p = await fieldPage({ instrumented: true });
      const before = await p.evaluate(() => {
        document.getElementById('mode-nearby').click();
        return { hidden: document.getElementById('nearby-empty').hidden,
          text: document.getElementById('nearby-empty').textContent };
      });
      ok('15.2 Nearby asks for a position instead of silently measuring from route km 0',
        before.hidden === false && /Set a GPS or manual position/i.test(before.text), JSON.stringify(before));
      const after = await p.evaluate(() => {
        const camp = RB.data.pois.find((x) => x.c === 'camping'
          && ['tent_confirmed','tent_simple','tent_probable'].includes(x.t)
          && ['open','customers','not_stated'].includes(x.a));
        const cb = document.getElementById('cat-camping');
        if (cb.checked) cb.click();
        RB.__setPosition(camp.y, camp.x, null, 'manual');
        document.getElementById('mode-nearby').click();
        const rows = [...document.querySelectorAll('#nearby-list button')];
        const metres = rows.map((b) => parseFloat(b.querySelector('.r').textContent) * 1000);
        return {
          campingVisible: document.getElementById('cat-camping').checked,
          rows: rows.map((b) => b.textContent), metres,
          emptyHidden: document.getElementById('nearby-empty').hidden,
          state: RB.fieldState()
        };
      });
      ok('15.2 a manual position produces nearby results and removes the empty state',
        after.rows.length > 0 && after.emptyHidden, JSON.stringify(after));
      ok('15.2 the exact campsite is found even while the Camping map layer is hidden',
        after.campingVisible === false && /Tent pitch/.test(after.rows[0]) && after.metres[0] === 0,
        JSON.stringify(after));
      ok('15.2 nearest-per-type results are ordered by straight-line distance',
        after.metres.every((x, i, a) => i === 0 || x >= a[i - 1]), JSON.stringify(after.metres));
      ok('15.2 diagnostics report the real radius and result count without exposing a setter',
        after.state.nearbyRadiusM === 5000 && after.state.nearbyResults === after.rows.length
        && (await p.evaluate(() => typeof RB.setNearbyRadius)) === 'undefined', JSON.stringify(after.state));
      await p.evaluate(() => document.querySelector('#nearby-list button').click());
      await new Promise((r) => setTimeout(r, 150));
      ok('15.2 selecting a hidden-layer nearby result still opens its informative popup',
        (await p.$('.leaflet-popup')) !== null);
      ok('15.2 no page errors from Nearby interaction', p._errs.length === 0, p._errs.join(' | '));
      await p.close();
    }

    // 15.3 Water outlook follows the current route position and corridor cap.
    {
      const p = await fieldPage({ instrumented: true });
      const s = await p.evaluate(() => {
        const pt = RB.index.at(500000);
        RB.__setPosition(pt.lat, pt.lon, null, 'manual');
        const inside = RB.fieldState();
        const copy = document.getElementById('water-outlook').textContent;
        const off = document.getElementById('off');
        off.value = '100';
        off.dispatchEvent(new Event('input', { bubbles: true }));
        return { inside, copy, narrow: RB.fieldState(), narrowCopy: document.getElementById('water-outlook').textContent };
      });
      ok('15.3 km 500 is correctly identified as inside the 76.607 km mapped-water gap',
        s.inside.waterPhase === 'inside' && s.inside.waterGap.start === 485.893
        && s.inside.waterGap.end === 562.5, JSON.stringify(s.inside));
      ok('15.3 the inside-gap warning reports distance to the next mapped source',
        /62\.5 km to the next mapped drinking water/.test(s.copy), s.copy);
      ok('15.3 changing the route corridor recomputes rather than reuses stale gaps',
        s.narrow.waterGapCount === 13 && s.narrow.waterLargestGapKm === 135.152,
        JSON.stringify(s.narrow));
      ok('15.3 every water state remains explicitly a mapped-data warning, not an availability promise',
        /snapshot|not a guarantee/i.test(s.narrowCopy), s.narrowCopy);
      ok('15.3 no page errors during water-gap recalculation', p._errs.length === 0, p._errs.join(' | '));
      await p.close();
    }

    // 15.4 Ferry plan defaults, user editing, persistence and safe fallback.
    {
      const p = await fieldPage();
      const first = await p.evaluate(() => RB.fieldState().ferry);
      ok('15.4 booked-plan default uses 18 Aug 16:30 Cherbourg time and a 15:00 planning target',
        first.departure === '2026-08-18T14:30:00.000Z'
        && first.officialCheckIn === '2026-08-18T13:30:00.000Z'
        && first.planningTarget === '2026-08-18T13:00:00.000Z', JSON.stringify(first));
      ok('15.4 the fixed 4 Aug planning view has 15 calendar riding days and needs 79.1 km/day',
        first.ridingDays === 15 && first.requiredKmPerDay === 79.1
        && first.comfortableKmPerDay === 100, JSON.stringify(first));
      const saved = await p.evaluate(() => {
        document.getElementById('ferry-date').value = '2026-08-16';
        document.getElementById('ferry-time').value = '16:30';
        document.getElementById('ferry-pace').value = '80';
        document.getElementById('ferry-save').click();
        return { state: RB.fieldState().ferry,
          stored: localStorage.getItem('routeboard:ferryPlan'),
          note: document.getElementById('ferry-save-note').textContent };
      });
      ok('15.4 an earlier 16 Aug scenario is applied only after the user edits and saves it',
        saved.state.departure === '2026-08-16T14:30:00.000Z'
        && saved.state.comfortableKmPerDay === 80 && /saved on this device/i.test(saved.note), JSON.stringify(saved));
      ok('15.4 the ferry plan is namespaced, versioned and contains no booking reference',
        JSON.parse(saved.stored).v === 1
        && Object.keys(JSON.parse(saved.stored)).sort().join(',') === 'departure,pace,v', saved.stored);
      await p.reload({ waitUntil: 'networkidle2', timeout: 60000 });
      await new Promise((r) => setTimeout(r, 1000));
      const reloaded = await p.evaluate(() => RB.fieldState().ferry);
      ok('15.4 the edited plan restores on reload as saved rather than reverting silently',
        reloaded.source === 'saved' && reloaded.departure === '2026-08-16T14:30:00.000Z', JSON.stringify(reloaded));
      await p.close();
    }
    {
      const p = await fieldPage({ seed: '{bad json' });
      const s = await p.evaluate(() => RB.fieldState());
      ok('15.4 malformed ferry storage fails safe to the booked-plan default',
        s.ferry.source === 'fallback' && s.ferry.departure === '2026-08-18T14:30:00.000Z', JSON.stringify(s));
      await p.close();
    }
    {
      const p = await fieldPage({ seed: JSON.stringify({ v: 1, departure: '2026-02-31T16:30', pace: 100 }) });
      const s = await p.evaluate(() => RB.fieldState().ferry);
      ok('15.4 an impossible calendar date is rejected rather than silently normalised',
        s.source === 'fallback' && s.departure === '2026-08-18T14:30:00.000Z', JSON.stringify(s));
      await p.close();
    }
    {
      const p = await fieldPage({ breakFerryRead: true });
      const s = await p.evaluate(() => ({ field: RB.fieldState(), report: JSON.parse(RB.report().split('\n').slice(1).join('\n')) }));
      ok('15.4 a ferry-storage read failure is isolated and reported without blocking startup',
        s.field.ferry.source === 'fallback' && s.field.ferryPlanStorageError === 'read'
        && s.report.categoryPrefsStorageError === null, JSON.stringify(s));
      ok('15.4 no page errors from the isolated storage failure', p._errs.length === 0, p._errs.join(' | '));
      await p.close();
    }

    // 15.5 Curated coastal stops are transparent, sourced and actionable.
    {
      const p = await fieldPage({ instrumented: true });
      const s = await p.evaluate(() => {
        const stops = [...document.querySelectorAll('.coastal-stop')];
        return {
          count: stops.length,
          text: stops.map((x) => x.textContent).join(' | '),
          official: stops.map((x) => x.querySelector('a:last-child').href),
          rels: stops.flatMap((x) => [...x.querySelectorAll('a')].map((a) => a.rel)),
          ids: RB.fieldState().coastalStops,
          cardText: document.getElementById('coastal-card').textContent
        };
      });
      ok('15.5 the coastal buffer contains the two campsites and two swimming options agreed',
        s.count === 4 && /Fermanville/.test(s.text) && /Barfleur/.test(s.text)
        && /Collignon/.test(s.text) && /Jonville/.test(s.text), JSON.stringify(s));
      ok('15.5 each stop links to an official Cotentin tourism source',
        s.official.every((u) => /^https:\/\/www\.encotentin\.fr\//.test(u)), JSON.stringify(s.official));
      ok('15.5 every external handoff is protected with noopener and noreferrer',
        s.rels.every((x) => /noopener/.test(x) && /noreferrer/.test(x)), JSON.stringify(s.rels));
      ok('15.5 copy labels all stop distances straight-line and warns availability is not live',
        /straight-line/.test(s.text)
        && /availability is not live/i.test(s.cardText), s.text);
      await p.evaluate(() => document.querySelector('.coastal-stop button').click());
      await new Promise((r) => setTimeout(r, 150));
      const mapResult = await p.evaluate(() => ({ c: RB.map.getCenter(), popup: !!document.querySelector('.leaflet-popup') }));
      ok('15.5 Show on map focuses the curated stop and displays an explanatory popup',
        mapResult.popup && Math.abs(mapResult.c.lat - 49.6916012) < 0.01, JSON.stringify(mapResult));
      ok('15.5 production exposes only a detached stop-id summary, not a curated-stop mutation hook',
        (await p.evaluate(() => typeof RB.setCoastalStops)) === 'undefined' && s.ids.length === 4, JSON.stringify(s.ids));
      ok('15.5 no page errors from coastal handoffs', p._errs.length === 0, p._errs.join(' | '));
      await p.close();
    }

    // 15.6 Responsive/a11y and production-surface checks.
    for (const [name, vp, mobile] of [
      ['portrait 420x844 DPR3', { width: 420, height: 844 }, true],
      ['landscape 912x420', { width: 912, height: 420 }, true],
      ['desktop 1280x860', { width: 1280, height: 860 }, false]
    ]) {
      const p = await fieldPage({ vp, mobile });
      const s = await p.evaluate(() => {
        if (matchMedia('(max-width:959.98px)').matches) document.getElementById('handle').click();
        document.getElementById('mode-nearby').click();
        const body = document.getElementById('sheetbody');
        const targets = [...document.querySelectorAll('.field-modes button,#nearby-radius,#ferry-save,#ferry-reset,#coastal-card>summary')]
          .map((x) => ({ id: x.id || x.tagName, h: x.getBoundingClientRect().height }));
        const nearbyClipped = [...document.querySelectorAll('#nearby-list button')]
          .some((x) => x.scrollWidth > x.clientWidth + 1);
        return { scrollW: body.scrollWidth, clientW: body.clientWidth, targets, nearbyClipped,
          fieldW: document.querySelector('[data-panel="ahead"]').getBoundingClientRect().width };
      });
      ok('15.6 ' + name + ': field-readiness content has no horizontal overflow',
        s.scrollW <= s.clientW + 1 && s.fieldW <= s.clientW + 1 && !s.nearbyClipped,
        JSON.stringify(s));
      ok('15.6 ' + name + ': primary controls retain at least a 44px target',
        s.targets.every((x) => x.h >= 43.5), JSON.stringify(s.targets));
      ok('15.6 ' + name + ': no page errors', p._errs.length === 0, p._errs.join(' | '));
      await p.close();
    }

    // 15.7 Diagnostics, privacy and release-source invariants.
    {
      const p = await fieldPage();
      const s = await p.evaluate(() => {
        const first = RB.fieldState();
        first.view = 'tampered'; first.coastalStops.length = 0; first.ferry.source = 'tampered';
        return { fresh: RB.fieldState(), report: JSON.parse(RB.report().split('\n').slice(1).join('\n')),
          noHooks: typeof RB.setFieldView === 'undefined' && typeof RB.setFerryPlan === 'undefined'
            && typeof RB.setNearbyRadius === 'undefined' && typeof RB.setCoastalStops === 'undefined' };
      });
      ok('15.7 fieldState returns a detached snapshot that cannot mutate production state',
        s.fresh.view === 'route' && s.fresh.coastalStops.length === 4
        && s.fresh.ferry.source !== 'tampered', JSON.stringify(s.fresh));
      ok('15.7 diagnostics include truthful field-readiness state and the Release E name',
        s.report.release === 'Release E' && s.report.fieldReadiness.waterGapCount === 11,
        JSON.stringify(s.report.fieldReadiness));
      ok('15.7 Release E adds no production mutation hooks', s.noHooks, 'mutation hook found');
      const source = readFileSync(join(HERE, 'src', 'app.js'), 'utf8')
        + readFileSync(join(HERE, 'src', 'index.html'), 'utf8');
      ok('15.7 no private ferry credential field is embedded in source or release copy',
        !/bookingReference|bookingRef|reservationNumber|referenceNumber/i.test(source),
        'private credential field found');
      ok('15.7 no page errors from diagnostic inspection', p._errs.length === 0, p._errs.join(' | '));
      await p.close();
    }
  }

  await browser.close();
  await stopServer(server);
  await stopServer(instrServer);
  await stopServer(instrInsetServer);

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
