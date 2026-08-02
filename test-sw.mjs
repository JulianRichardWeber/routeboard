// Isolated service-worker update integration test.
//
// Deliberately NOT part of test.mjs. Its subject is browser-global
// registration state, so it gets its own everything: temp build directory,
// OS-assigned port, verified server identity, fresh browser userDataDir and
// browser process. Nothing here depends on the core/UI suite.
//
//   node test-sw.mjs            (once)
//   node test-sw.mjs --runs 3   (three consecutive clean runs)
//
// Browser resolution matches test.mjs: PUPPETEER_EXECUTABLE_PATH, a full
// puppeteer install, or a common OS path.

import { existsSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';

const HERE = dirname(fileURLToPath(import.meta.url));
const RUNS = (() => {
  const i = process.argv.indexOf('--runs');
  return i > 0 ? Math.max(1, parseInt(process.argv[i + 1], 10) || 1) : 1;
})();

async function resolveLauncher() {
  if (process.env.PUPPETEER_EXECUTABLE_PATH) {
    const { default: puppeteer } = await import('puppeteer-core');
    return { puppeteer, executablePath: process.env.PUPPETEER_EXECUTABLE_PATH };
  }
  try {
    const { default: puppeteer } = await import('puppeteer');
    return { puppeteer, executablePath: puppeteer.executablePath() };
  } catch { /* fall through */ }
  const candidates = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium', '/usr/bin/chromium-browser',
  ];
  const found = candidates.find(existsSync);
  if (found) {
    const { default: puppeteer } = await import('puppeteer-core');
    return { puppeteer, executablePath: found };
  }
  throw new Error('No Chrome/Chromium found. npm install puppeteer, or set '
    + 'PUPPETEER_EXECUTABLE_PATH.');
}

const sha256 = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');
const markerOf = (html) => (html.match(/data-build="([0-9a-f]+)"/) || [])[1] || null;

function buildInto(outDir) {
  execFileSync('python3', [
    join(HERE, 'build.py'),
    '--gpx', join(HERE, 'route-full.gpx'),
    '--data', join(HERE, 'app-data.json'),
    '--summary', join(HERE, 'summary.json'),
    '--provenance', join(HERE, 'provenance.json'),
    '--report', join(outDir, '..', 'build-report.json'),
    '--base', '/routeboard/', '--out', outDir,
  ], { cwd: HERE, stdio: 'pipe' });
}

/* Start the server and prove its identity. Readiness is NOT "something
   answered on a port" -- it is "this exact server, with this run id". */
function startServer(root, runId) {
  return new Promise((resolve, reject) => {
    const child = spawn('python3', [join(HERE, 'serve.py'), '0', root, runId],
      { cwd: HERE, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '', settled = false;
    const fail = (m) => { if (!settled) { settled = true; reject(new Error(m)); } };
    child.stdout.on('data', (d) => {
      out += d.toString();
      const m = out.match(/PORT=(\d+)/);
      if (m && !settled) {
        settled = true;
        resolve({ child, port: +m[1], stderr: () => err, stdout: () => out });
      }
    });
    child.stderr.on('data', (d) => { err += d.toString(); });
    // premature exit must fail the test immediately, not hang
    child.on('exit', (code) => fail('server exited early, code ' + code + '\n' + err));
    child.on('error', (e) => fail('server failed to spawn: ' + e.message));
    setTimeout(() => fail('server did not announce a port in 10s\n' + err), 10000);
  });
}

async function stopServer(srv) {
  if (!srv || !srv.child || srv.child.exitCode !== null) return;
  await new Promise((res) => {
    srv.child.once('exit', res);
    srv.child.kill('SIGTERM');
    setTimeout(() => { try { srv.child.kill('SIGKILL'); } catch (e) {} res(); }, 3000);
  });
}

async function runOnce(runIndex, puppeteer, executablePath) {
  const results = [];
  const ok = (n, c, extra) => results.push({ n, pass: !!c, extra });
  const T0 = process.hrtime.bigint();
  const t = () => Number(process.hrtime.bigint() - T0) / 1e6;   // ms, monotonic
  const timeline = [];
  const mark = (label, detail) => timeline.push({ ms: +t().toFixed(1), label, detail });

  const runId = randomUUID();
  const WORK = mkdtempSync(join(tmpdir(), 'rb-sw-'));
  const PROFILE = mkdtempSync(join(tmpdir(), 'rb-prof-'));
  const DOCS = join(WORK, 'docs');
  let srv = null, browser = null, page = null;

  try {
    // ---------- build A ----------
    buildInto(DOCS);
    const buildA = markerOf(readFileSync(join(DOCS, 'index.html'), 'utf8'));
    mark('build A on disk', buildA);
    ok('build A produced a marker', !!buildA, String(buildA));

    // ---------- server with verified identity ----------
    srv = await startServer(DOCS, runId);
    const ORIGIN = `http://127.0.0.1:${srv.port}`;
    const URL = `${ORIGIN}/routeboard/`;
    mark('server listening', srv.port);

    const idResp = await fetch(`${ORIGIN}/__test-run-id?cb=${Date.now()}`,
      { cache: 'no-store' });
    const idText = (await idResp.text()).trim();
    ok('server identity matches THIS run (not a stale server)', idText === runId,
      'got ' + idText + ' want ' + runId);
    if (idText !== runId) throw new Error('wrong server on port ' + srv.port);

    const htmlA = await (await fetch(`${URL}?cb=${Date.now()}`, { cache: 'no-store' })).text();
    ok('server serves build A over HTTP before the browser opens',
      markerOf(htmlA) === buildA, markerOf(htmlA) + ' vs ' + buildA);

    // ---------- fresh browser ----------
    browser = await puppeteer.launch({
      executablePath, headless: 'new', userDataDir: PROFILE,
      args: ['--no-sandbox', '--disable-dev-shm-usage'],
    });
    page = await browser.newPage();
    await page.setViewport({ width: 420, height: 912, isMobile: true, hasTouch: true });
    const pageErrs = [];
    page.on('pageerror', (e) => pageErrs.push(e.message.slice(0, 160)));

    // Block tiles so the "No background map" notice cannot make the
    // service-worker assertion ambiguous. Banner competition is tested
    // separately, below.
    await page.setRequestInterception(true);
    page.on('request', (r) => (/tile|arcgis|opentopomap|cyclosm/.test(r.url())
      ? r.abort() : r.continue()));

    // record what the page fetches for index.html
    const indexResponses = [];
    page.on('response', (r) => {
      const u = r.url();
      if (/\/routeboard\/(index\.html)?(\?|$)/.test(u)) {
        indexResponses.push({ ms: +t().toFixed(1), status: r.status(),
                              fromSW: r.fromServiceWorker() });
      }
    });

    await page.goto(URL, { waitUntil: 'networkidle2', timeout: 60000 });
    await page.evaluate(() => navigator.serviceWorker.ready);
    await new Promise((r) => setTimeout(r, 1500));
    mark('page controlled by SW');

    // instrument lifecycle events inside the page, surviving reload
    await page.evaluate(() => {
      window.__sw = [];
      const log = (l, d) => window.__sw.push({ ms: performance.now(), l, d });
      window.__swlog = log;
      navigator.serviceWorker.addEventListener('controllerchange', () =>
        log('controllerchange', navigator.serviceWorker.controller
          && navigator.serviceWorker.controller.scriptURL));
      log('instrumented', document.body.dataset.build);
    });

    const state0 = await page.evaluate(async () => {
      const r = await navigator.serviceWorker.getRegistration();
      return {
        build: document.body.dataset.build,
        installing: r.installing && r.installing.state,
        waiting: r.waiting && r.waiting.state,
        active: r.active && r.active.state,
        controller: navigator.serviceWorker.controller
          && navigator.serviceWorker.controller.scriptURL,
        keys: await caches.keys(),
      };
    });
    mark('initial state', state0);
    ok('page shows build A', state0.build === buildA, state0.build + ' vs ' + buildA);
    ok('exactly one cache exists for build A',
      state0.keys.length === 1 && state0.keys[0] === 'routeboard-' + buildA,
      state0.keys.join(','));

    // ---------- build B ----------
    const cssPath = join(HERE, 'src', 'app.css');
    const orig = readFileSync(cssPath, 'utf8');
    writeFileSync(cssPath, orig + '\n/* sw-integration-marker */\n');
    try { buildInto(DOCS); } finally { writeFileSync(cssPath, orig); }

    const diskHtmlB = readFileSync(join(DOCS, 'index.html'), 'utf8');
    const buildB = markerOf(diskHtmlB);
    const diskIndexSha = sha256(join(DOCS, 'index.html'));
    const diskSwSha = sha256(join(DOCS, 'sw.js'));
    mark('build B on disk', { buildB, diskIndexSha: diskIndexSha.slice(0, 12),
                              diskSwSha: diskSwSha.slice(0, 12) });
    ok('build B differs from build A on disk', buildB && buildB !== buildA,
      buildA + ' -> ' + buildB);

    // three-way verification: disk vs direct HTTP (bypassing the browser SW)
    const httpB = await (await fetch(`${URL}?cb=${Date.now()}`, { cache: 'no-store' })).text();
    const httpSwB = await (await fetch(`${ORIGIN}/routeboard/sw.js?cb=${Date.now()}`,
      { cache: 'no-store' })).text();
    const httpSwSha = createHash('sha256').update(httpSwB).digest('hex');
    mark('direct HTTP probe', { marker: markerOf(httpB),
                                swSha: httpSwSha.slice(0, 12) });
    ok('HTTP serves build B index.html (server IS serving this workspace)',
      markerOf(httpB) === buildB, markerOf(httpB) + ' vs ' + buildB);
    ok('HTTP sw.js byte-matches the sw.js on disk', httpSwSha === diskSwSha,
      httpSwSha.slice(0, 12) + ' vs ' + diskSwSha.slice(0, 12));

    // ---------- trigger the update ----------
    const upd = await page.evaluate(async () => {
      const r = await navigator.serviceWorker.getRegistration();
      window.__swlog('update() called');
      await r.update();
      window.__swlog('update() resolved');
      return true;
    });
    mark('registration.update() resolved', upd);

    let sawUpd = false, lifecycle = null;
    for (let i = 0; i < 60 && !sawUpd; i++) {
      await new Promise((r) => setTimeout(r, 500));
      lifecycle = await page.evaluate(async () => {
        const r = await navigator.serviceWorker.getRegistration();
        const el = document.getElementById('upd');
        return {
          installing: r.installing && r.installing.state,
          waiting: r.waiting && r.waiting.state,
          active: r.active && r.active.state,
          updPresent: !!el, updConnected: !!(el && el.isConnected),
          bannerHidden: document.getElementById('banner').hidden,
          bannerHtml: (document.getElementById('banner').innerHTML || '').slice(0, 60),
        };
      });
      sawUpd = lifecycle.updPresent;
    }
    mark('update prompt state', lifecycle);
    ok('a waiting worker appeared', !!(lifecycle && lifecycle.waiting),
      JSON.stringify(lifecycle));
    ok('the Update available prompt was rendered', sawUpd, JSON.stringify(lifecycle));

    if (sawUpd) {
      // confirm #upd is still connected immediately before clicking
      const preClick = await page.evaluate(() => {
        const el = document.getElementById('upd');
        return { connected: !!(el && el.isConnected),
                 banner: (document.getElementById('banner').innerHTML || '').slice(0, 60) };
      });
      ok('#upd is still connected immediately before the click', preClick.connected,
        JSON.stringify(preClick));
      mark('pre-click', preClick);

      await page.evaluate(() => {
        window.__swlog('click dispatched');
        document.getElementById('upd').click();
      });
      mark('clicked #upd');

      // Poll ROBUSTLY across execution-context destruction for the EXPECTED
      // build-B marker -- not merely "different from A".
      let observed = null, ctxErrors = 0;
      const deadline = Date.now() + 25000;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 500));
        try {
          observed = await page.evaluate(async () => ({
            build: document.body.dataset.build,
            keys: await caches.keys(),
            controller: navigator.serviceWorker.controller
              && navigator.serviceWorker.controller.scriptURL,
          }));
        } catch (e) { ctxErrors++; continue; }   // expected during navigation
        if (observed && observed.build === buildB) break;
      }
      mark('post-click observation', { observed, ctxErrors });
      ok('the page ends up on the EXPECTED build B marker',
        observed && observed.build === buildB,
        'want ' + buildB + ' got ' + (observed && observed.build)
          + ' ctxErrors=' + ctxErrors);
      ok('exactly one cache remains, named for build B',
        observed && observed.keys.length === 1
          && observed.keys[0] === 'routeboard-' + buildB,
        observed && observed.keys.join(','));
      // The reload is same-URL, so a URL-filtered response listener does not
      // reliably fire a second time. The meaningful evidence that the page was
      // re-served is already asserted above: the DOM marker changed to build B
      // and exactly one cache named for build B remains. What is checked here
      // is that the navigation genuinely tore down the execution context,
      // which is what a real reload does.
      ok('the update caused a real page navigation (context was destroyed)',
        ctxErrors >= 1, 'ctxErrors=' + ctxErrors
          + ' responses=' + JSON.stringify(indexResponses.slice(-3)));
    }
    ok('no page errors during the update flow', pageErrs.length === 0,
      pageErrs.join(' | '));

    return { results, timeline, buildA, buildB, runId, port: srv.port };
  } finally {
    // guaranteed cleanup, in order, regardless of outcome
    try { if (page && !page.isClosed()) await page.close(); } catch (e) {}
    try { if (browser) await browser.close(); } catch (e) {}
    await stopServer(srv);
    try { rmSync(WORK, { recursive: true, force: true }); } catch (e) {}
    try { rmSync(PROFILE, { recursive: true, force: true }); } catch (e) {}
  }
}

// bounded cleanup on interrupt
let activeCleanup = [];
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    activeCleanup.forEach((fn) => { try { fn(); } catch (e) {} });
    process.exitCode = 130;
    setTimeout(() => process.exit(130), 2000);
  });
}

const { puppeteer, executablePath } = await resolveLauncher();
let totalFail = 0;
for (let i = 1; i <= RUNS; i++) {
  const r = await runOnce(i, puppeteer, executablePath);
  const fails = r.results.filter((x) => !x.pass);
  totalFail += fails.length;
  console.log(`\n===== SW INTEGRATION RUN ${i}/${RUNS}  (run ${r.runId.slice(0, 8)}, `
    + `port ${r.port}, ${r.buildA} -> ${r.buildB}) =====`);
  r.results.forEach((x) => console.log((x.pass ? ' PASS ' : ' FAIL ') + x.n
    + (x.pass || !x.extra ? '' : '  << ' + x.extra)));
  if (fails.length) {
    console.log('\n--- TIMELINE (ms) ---');
    r.timeline.forEach((e) => console.log('  ' + String(e.ms).padStart(8) + '  ' + e.label
      + '  ' + (typeof e.detail === 'object' ? JSON.stringify(e.detail) : (e.detail || ''))));
  }
  console.log(`  ${r.results.length} checks, ${fails.length} failures`);
}
console.log(`\nTOTAL: ${RUNS} run(s), ${totalFail} failure(s)`);
process.exitCode = totalFail ? 1 : 0;
