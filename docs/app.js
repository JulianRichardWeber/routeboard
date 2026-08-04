/* Route Board — Greußenheim → Cherbourg
   Analytical geometry is always the full GPX polyline. Simplified levels are
   used for drawing only, never for projection, km, offset or elevation. */
"use strict";

(function () {
  const $ = (s) => document.querySelector(s);
  const $$ = (s) => Array.prototype.slice.call(document.querySelectorAll(s));
  const body = document.body;
  const BASE = body.dataset.base === "__BASE__" ? "./" : body.dataset.base;
  const STANDALONE_FILE = body.dataset.standalone === "1";
  const COARSE = window.matchMedia("(pointer: coarse)").matches;
  const diag = { started: new Date().toISOString(), errors: [], notes: [] };

  window.addEventListener("error", (e) =>
    diag.errors.push(String(e.message).slice(0, 200)));

  /* ---------------- polyline codec ---------------- */
  function decodePoly(str, precision) {
    const f = Math.pow(10, precision || 5);
    const out = [];
    let i = 0, lat = 0, lon = 0;
    while (i < str.length) {
      let shift = 0, result = 0, b;
      do { b = str.charCodeAt(i++) - 63; result |= (b & 0x1f) << shift; shift += 5; }
      while (b >= 0x20);
      lat += (result & 1) ? ~(result >> 1) : (result >> 1);
      shift = 0; result = 0;
      do { b = str.charCodeAt(i++) - 63; result |= (b & 0x1f) << shift; shift += 5; }
      while (b >= 0x20);
      lon += (result & 1) ? ~(result >> 1) : (result >> 1);
      out.push([lat / f, lon / f]);
    }
    return out;
  }
  function decodeInts(str) {
    const out = []; let i = 0, cur = 0, b, shift, result;
    while (i < str.length) {
      shift = 0; result = 0;
      do { b = str.charCodeAt(i++) - 63; result |= (b & 0x1f) << shift; shift += 5; }
      while (b >= 0x20);
      cur += (result & 1) ? ~(result >> 1) : (result >> 1);
      out.push(cur);
    }
    return out;
  }

  /* ---------------- geodesy ---------------- */
  const R = 6371008.8;
  function hav(a, b) {
    const p1 = a[0] * Math.PI / 180, p2 = b[0] * Math.PI / 180;
    const dp = p2 - p1, dl = (b[1] - a[1]) * Math.PI / 180;
    const h = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  }

  /* Full-resolution route index: perpendicular projection with segment
     interpolation, over every one of the GPX points. */
  function RouteIndex(pts, cumArr) {
    this.pts = pts;
    const n = pts.length;
    let cum;
    if (cumArr && cumArr.length === n) {
      cum = Float64Array.from(cumArr);          // authoritative, from the raw GPX
      this.cumSource = "authoritative";
    } else {
      cum = new Float64Array(n);
      for (let i = 1; i < n; i++) cum[i] = cum[i - 1] + hav(pts[i - 1], pts[i]);
      this.cumSource = "recomputed";
    }
    this.cum = cum;
    this.total = cum[n - 1];
    this.CELL = 0.01;
    const g = new Map();
    for (let i = 0; i < n - 1; i++) {
      const ka = Math.floor(pts[i][0] / this.CELL) + ":" + Math.floor(pts[i][1] / this.CELL);
      const kb = Math.floor(pts[i + 1][0] / this.CELL) + ":" + Math.floor(pts[i + 1][1] / this.CELL);
      if (!g.has(ka)) g.set(ka, []);
      g.get(ka).push(i);
      if (kb !== ka) { if (!g.has(kb)) g.set(kb, []); g.get(kb).push(i); }
    }
    this.grid = g;
  }
  /* Nearest point on the route.
     Where the route doubles back or runs parallel to itself, several segments
     can be almost equally close. Passing hintKm biases the choice toward the
     rider's last known position WITHOUT trapping them: a candidate only wins on
     the hint if it is within `slack` metres of the true nearest. The result
     reports `ambiguous` so the UI can say so rather than pretend. */
  RouteIndex.prototype.project = function (lat, lon, hintKm, slack) {
    const cx = Math.floor(lat / this.CELL), cy = Math.floor(lon / this.CELL);
    const mx = 111320 * Math.cos(lat * Math.PI / 180), my = 110540;
    const px = lon * mx, py = lat * my;
    const cand = [];
    let best = Infinity;
    // Grid search out to r=40 (~44 km radius). Candidates are never filtered by
    // an absolute distance cutoff here -- a fixed cutoff (the previous code
    // used 4000 m) silently returns nothing for a position further away than
    // that, which upstream defaulted "ahead" calculations to km 0. Instead we
    // always keep whatever is nearest within the searched rings.
    for (const r of [1, 2, 4, 8, 16, 40]) {
      for (let dx = -r; dx <= r; dx++) for (let dy = -r; dy <= r; dy++) {
        const arr = this.grid.get((cx + dx) + ":" + (cy + dy));
        if (!arr) continue;
        for (let q = 0; q < arr.length; q++) {
          const i = arr[q], a = this.pts[i], b = this.pts[i + 1];
          const ax = a[1] * mx, ay = a[0] * my, bx = b[1] * mx, by = b[0] * my;
          const ddx = bx - ax, ddy = by - ay, L2 = ddx * ddx + ddy * ddy;
          let t = 0;
          if (L2 > 0) t = Math.max(0, Math.min(1, ((px - ax) * ddx + (py - ay) * ddy) / L2));
          const qx = ax + t * ddx, qy = ay + t * ddy;
          const d = Math.hypot(px - qx, py - qy);
          if (d < best) best = d;
          cand.push([d, i, t]);
        }
      }
      if (cand.length && best < r * this.CELL * 111000 * 0.5) break;
    }
    if (!cand.length) {
      // The point is more than ~44 km from every part of the route in every
      // direction the ring search covered (e.g. a different country). Fall
      // back to one brute-force pass over the whole track -- O(n) on 69,130
      // points is a few milliseconds -- so project() always returns the true
      // nearest point rather than silently failing.
      for (let i = 0; i < this.pts.length - 1; i++) {
        const a = this.pts[i], b = this.pts[i + 1];
        const ax = a[1] * mx, ay = a[0] * my, bx = b[1] * mx, by = b[0] * my;
        const ddx = bx - ax, ddy = by - ay, L2 = ddx * ddx + ddy * ddy;
        let t = 0;
        if (L2 > 0) t = Math.max(0, Math.min(1, ((px - ax) * ddx + (py - ay) * ddy) / L2));
        const qx = ax + t * ddx, qy = ay + t * ddy;
        const d = Math.hypot(px - qx, py - qy);
        cand.push([d, i, t]);
      }
    }
    if (!cand.length) return null;   // only possible if the route has <2 points
    const tol = Math.max(25, slack == null ? 60 : slack);
    const near = cand.filter((c) => c[0] <= best + tol);
    // are the close candidates in genuinely different places along the route?
    let lo = Infinity, hi = -Infinity;
    near.forEach((c) => { const km = this.cum[c[1]] / 1000; if (km < lo) lo = km; if (km > hi) hi = km; });
    const ambiguous = (hi - lo) > 2;
    let pick = cand[0];
    for (let i = 1; i < cand.length; i++) if (cand[i][0] < pick[0]) pick = cand[i];
    if (ambiguous && hintKm != null) {
      let bestScore = Infinity, chosen = pick;
      near.forEach((c) => {
        const km = this.cum[c[1]] / 1000;
        const s = Math.abs(km - hintKm);
        if (s < bestScore) { bestScore = s; chosen = c; }
      });
      if (bestScore < 12) pick = chosen;   // plausible continuation only
    }
    const bi = pick[1], bt = pick[2], off = pick[0];
    const seg = this.cum[bi + 1] - this.cum[bi];
    const m = this.cum[bi] + bt * seg;
    const a = this.pts[bi], b = this.pts[bi + 1];
    return {
      m: m, km: m / 1000, off: off, i: bi, ambiguous: ambiguous,
      alternatives: ambiguous ? near.length : 1,
      lat: a[0] + (b[0] - a[0]) * bt, lon: a[1] + (b[1] - a[1]) * bt
    };
  };
  RouteIndex.prototype.at = function (metres) {
    const c = this.cum, n = c.length;
    let lo = 0, hi = n - 1;
    metres = Math.max(0, Math.min(this.total, metres));
    while (lo < hi - 1) { const mid = (lo + hi) >> 1; if (c[mid] <= metres) lo = mid; else hi = mid; }
    const seg = c[lo + 1] - c[lo], t = seg > 0 ? (metres - c[lo]) / seg : 0;
    const a = this.pts[lo], b = this.pts[lo + 1];
    return { i: lo, lat: a[0] + (b[0] - a[0]) * t, lon: a[1] + (b[1] - a[1]) * t };
  };

  /* ---------------- state ---------------- */
  let D = null, RI = null, ELE = null, ELES = null, SMOOTH_WIN = 150;
  let map, routeLayers = {}, poiLayer, meMarker, meCircle, meHeadingLine,
    pinMarker, profMarker;
  let me = null, meAcc = null, watchId = null;
  let followActive = false, followPausedByUser = false;
  let followCameraChange = false, followUpdates = 0, lastFollow = null;
  let lastGpsHeading = null, lastGpsSpeed = null;
  // Sticky diagnostic history for GPS fix quality. Never cleared by a state
  // transition -- only overwritten by a NEW valid fix -- so it answers "how
  // good was the last real GPS reading we ever got this session", independent
  // of the current position source. currentGeoError/lastGeoError live with
  // the rest of the structured position state, below (posSource block).
  let lastGpsFixAccuracy = null;   // metres, from the most recent valid GPS fix
  let lastGpsFixTime = null;       // ISO string, from the most recent valid GPS fix
  let profPin = null, activeTab = "ahead";
  // Populated in boot(), once D (and therefore valid category ids) exists --
  // see loadCategoryPrefs(). Starts empty so nothing here silently guesses.
  const enabled = new Set();
  let maxOff = 3000;
  let fieldView = "route";
  let nearbyRadius = 5000;

  /* ---------------- category preferences: storage + fallback ----------
     One namespaced, versioned localStorage object holds the user's category
     selection. Every failure mode (missing key, malformed JSON, unsupported
     schema version, wrong value types, unknown-only identifiers, a read or
     write exception) must degrade to a safe default rather than block
     startup -- see loadCategoryPrefs() below, which is the only place this
     logic lives. */
  const CAT_PREFS_KEY = "routeboard:categoryPrefs";
  const CAT_PREFS_VERSION = 1;
  const DEFAULT_CATEGORIES = ["camping", "water"];

  // Diagnostics-only state, never used to drive behaviour.
  let catPrefsSource = "default";       // "default" | "saved" | "fallback"
  let catPrefsStorageError = null;      // null | "unavailable" | "read" | "write"
  // Once a storage access throws we stop touching it for the rest of the
  // session -- a broken localStorage (private mode quota, disabled API) is
  // broken for every subsequent call too, so retrying just repeats the cost
  // and the failure for no benefit.
  let catPrefsStorageBroken = false;

  function safeStorageGet(key) {
    if (catPrefsStorageBroken) return undefined;
    try {
      if (typeof window.localStorage === "undefined" || window.localStorage === null) {
        catPrefsStorageBroken = true;
        catPrefsStorageError = "unavailable";
        return undefined;
      }
      return window.localStorage.getItem(key);
    } catch (e) {
      catPrefsStorageBroken = true;
      catPrefsStorageError = "read";
      return undefined;
    }
  }
  function safeStorageSet(key, value) {
    if (catPrefsStorageBroken) return false;
    try {
      window.localStorage.setItem(key, value);
      return true;
    } catch (e) {
      catPrefsStorageBroken = true;
      catPrefsStorageError = "write";
      return false;
    }
  }
  // Valid category identifiers are derived from the loaded data, never
  // hardcoded, so a data update can never leave a stale id silently valid.
  function validCategoryIds() {
    return Object.keys((D && D.classes && D.classes.category) || {});
  }
  function defaultCategorySet(validIds) {
    return new Set(DEFAULT_CATEGORIES.filter((c) => validIds.indexOf(c) >= 0));
  }
  function loadCategoryPrefs() {
    const validIds = validCategoryIds();
    const raw = safeStorageGet(CAT_PREFS_KEY);
    if (raw === undefined) {
      // Either storage is unavailable/threw (catPrefsStorageError already
      // set), or -- impossible here since safeStorageGet only returns
      // undefined on those paths, not on a normal missing key (that's null).
      catPrefsSource = "fallback";
      return defaultCategorySet(validIds);
    }
    if (raw === null) {
      catPrefsSource = "default";           // genuine first use: nothing saved yet
      return defaultCategorySet(validIds);
    }
    let parsed;
    try { parsed = JSON.parse(raw); }
    catch (e) { catPrefsSource = "fallback"; return defaultCategorySet(validIds); }

    const categoriesOk = parsed && typeof parsed === "object" && !Array.isArray(parsed)
      && parsed.v === CAT_PREFS_VERSION && Array.isArray(parsed.categories)
      && parsed.categories.every((x) => typeof x === "string");
    if (!categoriesOk) { catPrefsSource = "fallback"; return defaultCategorySet(validIds); }

    const known = parsed.categories.filter((c) => validIds.indexOf(c) >= 0);
    if (parsed.categories.length > 0 && known.length === 0) {
      // unknown-only, non-empty: fall back rather than trust nothing we recognise
      catPrefsSource = "fallback";
      return defaultCategorySet(validIds);
    }
    catPrefsSource = "saved";               // includes the intentionally-empty case
    return new Set(known);
  }
  function saveCategoryPrefs(set) {
    const ids = CATORDER.filter((c) => set.has(c));   // deterministic order
    const ok = safeStorageSet(CAT_PREFS_KEY, JSON.stringify({ v: CAT_PREFS_VERSION, categories: ids }));
    if (ok) catPrefsSource = "saved";
  }

  const CATCOLOR = {
    camping: "#2A7148", shelter: "#5C8F72", water: "#1462A8", food: "#B0851A",
    bike: "#6B4396", health: "#0E7C7B", money: "#7A756A", rail: "#4A5A6B",
    ferry: "#B3261E", obstacle: "#B3261E"
  };
  const CATORDER = ["camping", "water", "food", "bike", "health", "money",
    "ferry", "obstacle", "rail", "shelter"];

  /* ------------------------------------------------------------------
     MARKER STYLE -- single source of truth.

     One pure function maps a POI record to a visual style. The map
     renderer and the Info legend both call it, so the legend cannot drift
     from what is actually drawn. Classification logic lives here and
     nowhere else.

     Colour is never the only cue. Every distinction is also carried by at
     least one of: fill (solid / part / hollow), radius, stroke weight or
     dash pattern -- so the ladder survives greyscale and colour-vision
     deficiency.

       fill    1 solid   = trust it
               .35 part  = probable
               0 hollow  = do not rely on it
       dash    solid ring = stated
               dashed     = unsuitable / uncertain
               dotted     = unverified
       stroke  ink    = normal
               amber  = permission required
               red    = explicitly unavailable / unsafe
     ------------------------------------------------------------------ */
  const INK = "#141E1A", AMBER = "#B0851A", WARN = "#B3261E", MUTED = "#7A756A";

  // base = the category identity colour, preserved from the existing design
  const STYLE_RULES = {
    camping: {
      tent_confirmed: { fill: 0.95, r: 1.00, weight: 1.0, stroke: INK, dash: null,
                        label: "Tent confirmed" },
      tent_simple:    { fill: 0.95, r: 1.00, weight: 2.6, stroke: INK, dash: null,
                        label: "Simple / nature pitch" },
      tent_probable:  { fill: 0.35, r: 0.92, weight: 2.0, stroke: INK, dash: null,
                        label: "Probably tent-friendly" },
      tent_unknown:   { fill: 0.20, r: 0.85, weight: 1.6, stroke: MUTED, dash: "4,3",
                        label: "Tent status unknown" },
      tent_no:        { fill: 0.00, r: 0.78, weight: 1.6, stroke: MUTED, dash: "4,3",
                        label: "Not tent-compatible" },
      caravan_only:   { fill: 0.00, r: 0.78, weight: 1.6, stroke: MUTED, dash: "1,3",
                        label: "Caravan / motorhome only" }
    },
    water: {
      confirmed:           { fill: 0.95, r: 1.00, weight: 1.0, stroke: INK, dash: null,
                             label: "Confirmed drinking water" },
      tap_potable:         { fill: 0.95, r: 0.95, weight: 2.6, stroke: INK, dash: null,
                             label: "Tap, stated potable" },
      spring_potable:      { fill: 0.95, r: 0.88, weight: 2.6, stroke: INK, dash: "3,2",
                             label: "Spring, tagged drinking water" },
      tap_unknown:         { fill: 0.18, r: 0.85, weight: 2.0, stroke: MUTED, dash: null,
                             label: "Tap, potability unknown" },
      point_uncertain:     { fill: 0.18, r: 0.85, weight: 2.0, stroke: MUTED, dash: "4,3",
                             label: "Water point, uncertain" },
      cemetery_unverified: { fill: 0.00, r: 0.55, weight: 1.0, stroke: MUTED, dash: "1,3",
                             label: "Cemetery — tap NOT confirmed" },
      not_potable:         { fill: 0.00, r: 0.92, weight: 2.6, stroke: WARN, dash: "4,3",
                             label: "NOT drinking water" }
    }
  };
  // availability overrides the STROKE only, so tent suitability stays readable
  // in the fill at the same time
  const AVAIL_OVERRIDE = {
    permission:            { stroke: AMBER, weight: 2.8, dash: null,
                             label: "Permission required" },
    closed:                { stroke: WARN,  weight: 2.8, dash: "4,3",
                             label: "Closed / access denied" },
    unknown_or_restricted: { stroke: WARN,  weight: 2.4, dash: "1,3",
                             label: "Access unclear — check" }
  };
  const DEFAULT_STYLE = { fill: 0.9, r: 1.0, weight: 1.0, stroke: INK, dash: null,
                          label: null };

  /* Returns a plain style descriptor. Never throws; unknown or missing
     classifications fall back to the plain category dot. */
  function markerStyle(p) {
    const base = (CATCOLOR && CATCOLOR[p && p.c]) || "#666";
    const rules = STYLE_RULES[p && p.c];
    let cls = null;
    if (rules) {
      if (p.c === "camping") cls = p.t;
      else if (p.c === "water") cls = p.w;
    }
    const r0 = (rules && cls && rules[cls]) || DEFAULT_STYLE;
    const st = { fill: r0.fill, r: r0.r, weight: r0.weight, stroke: r0.stroke,
                 dash: r0.dash, base: base, cls: cls || null,
                 clsLabel: r0.label || null, availLabel: null };
    // availability override applies to campsites (and shelters, same field)
    if (p && (p.c === "camping" || p.c === "shelter")) {
      const ov = AVAIL_OVERRIDE[p.a];
      if (ov) {
        st.stroke = ov.stroke;
        st.weight = ov.weight;
        if (ov.dash !== null) st.dash = ov.dash;
        st.availLabel = ov.label;
      }
    }
    return st;
  }

  /* Style -> Leaflet circleMarker options. baseRadius differs by pointer type. */
  function leafletStyle(p, baseRadius) {
    const st = markerStyle(p);
    return {
      radius: Math.max(3, baseRadius * st.r),
      color: st.stroke,
      weight: st.weight,
      opacity: 0.9,
      dashArray: st.dash,
      fillColor: st.base,
      fillOpacity: st.fill
    };
  }

  /* Same style rendered as a standalone SVG swatch, for the Info legend.
     Generated from markerStyle() so the legend cannot drift from the map. */
  function styleSwatch(p, px) {
    const size = px || 26;
    const st = markerStyle(p);
    const R = Math.max(3, (size / 2 - 4) * st.r);
    const c = size / 2;
    return '<svg width="' + size + '" height="' + size + '" viewBox="0 0 ' + size + ' '
      + size + '" aria-hidden="true" focusable="false">'
      + '<circle cx="' + c + '" cy="' + c + '" r="' + R.toFixed(1) + '" '
      + 'fill="' + st.base + '" fill-opacity="' + st.fill + '" '
      + 'stroke="' + st.stroke + '" stroke-width="' + st.weight + '" '
      + (st.dash ? 'stroke-dasharray="' + st.dash + '" ' : '')
      + 'stroke-opacity="0.9" /></svg>';
  }

  const PLAUSIBLE_TENT = ["tent_confirmed", "tent_simple", "tent_probable"];
  const APPROACHABLE = ["open", "customers", "not_stated"];
  const DRINKABLE = ["confirmed", "tap_potable", "spring_potable"];

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }
  function safeUrl(u) {
    const s = String(u || "").trim();
    return /^https?:\/\//i.test(s) ? s : null;
  }

  /* ---------------- boot ---------------- */
  function boot(data) {
    D = data;
    loadCategoryPrefs().forEach((c) => enabled.add(c));
    const pts = decodePoly(D.route.poly, 5);
    ELE = decodeInts(D.route.ele);
    RI = new RouteIndex(pts, D.route.cum ? decodeInts(D.route.cum) : null);
    diag.cumSource = RI.cumSource;
    diag.routePoints = pts.length;
    diag.routeKm = +(RI.total / 1000).toFixed(3);
    ELES = smoothAlong(ELE, RI.cum, SMOOTH_WIN);

    initMap(pts);
    initCats();
    initTabs();
    initFieldReadiness();
    initPosition();
    initProfile();
    initLegend();
    initInfo();
    drawPois();
    renderNext();
    $("#handle-info").textContent = (RI.total / 1000).toFixed(0) + " km";
    syncSheet();
    registerSW();
    // Small, read-mostly handle. Used by the automated tests and useful when
    // diagnosing something in the field from Safari's console.
    window.RB = {
      map: map, index: RI, data: D, diag: diag,
      poiLayer: function () { return poiLayer; },
      popupHtml: popup,
      // setPosition is DELIBERATELY NOT exposed here. It directly overwrites
      // the rider's live position, bypassing every invalidation/staleness
      // guard this checkpoint built -- the same reasoning that already kept
      // banner() out of production (see bannerState() below). It is injected
      // into the throwaway INSTRUMENTED test build only, as RB.__setPosition,
      // by test.mjs -- never into what actually ships.
      projectAt: function (lat, lon, hintKm, slack) { return RI.project(lat, lon, hintKm, slack); },
      forceInsecure: function (v) { FORCE_INSECURE = !!v; },
      locState: function () { return derivedPositionState(); },
      // Read-only. Mirror the diagnostic object's position fields directly,
      // so a test does not need to parse RB.report()'s JSON just to check one
      // value. None of these can mutate state -- see buildDiag() for the
      // single place these are assembled for the human-readable report.
      posSource: function () { return posSource; },
      gpsLifecycle: function () { return gpsLifecycle; },
      currentGeoError: function () { return currentGeoError; },
      lastGeoError: function () { return lastGeoError; },
      // READ-ONLY. banner() itself is deliberately NOT exposed: a publicly
      // callable UI-mutation hook has no diagnostic value and would let any
      // script overwrite a live update prompt. Tests drive notifications
      // through production call paths in an instrumented temporary build.
      bannerState: function () {
        const b = document.getElementById("banner");
        return { kind: bannerKind, visible: !!(b && !b.hidden),
                 hasUpdateControl: !!document.getElementById("upd"),
                 pending: bannerPending ? bannerPending.kind : null,
                 suppressed: diag.bannerSuppressed || 0 };
      },
      // READ-ONLY. No theme/wake-lock mutation hook is exposed: a script
      // able to flip the theme or forge a wake-lock state would defeat the
      // point of reporting it honestly. Tests drive these through the real
      // controls, exactly as a rider would.
      themeState: function () {
        return { preference: themePreference, resolved: resolvedTheme,
                 source: themePreferenceSource, key: THEME_KEY,
                 version: THEME_VERSION, color: THEME_COLOR[resolvedTheme],
                 storageError: themeSlot.error };
      },
      wakeState: function () {
        return { supported: wakeSupported(), preference: wakePreference,
                 preferenceSource: wakePreferenceSource,
                 requested: wakeRequested, active: wakeActive(),
                 inFlight: wakeInFlight, generation: wakeGeneration,
                 requests: wakeRequestCount, lastEvent: wakeLastEvent,
                 error: wakeError, storageError: wakeSlot.error };
      },
      storageState: function () {
        return { supported: storagePersistSupported, requested: storagePersistRequested,
                 granted: storagePersistGranted, queryInFlight: storagePersistQueryInFlight,
                 requestInFlight: storagePersistInFlight, error: storagePersistError };
      },
      basemapState: function () {
        return { preference: basemapPreference, resolved: currentBasemapId,
                 source: basemapPreferenceSource, ready: tileOK,
                 fallback: diag.basemapFallback || null,
                 storageError: basemapSlot.error };
      },
      followState: function () {
        return { active: followActive, pausedByUser: followPausedByUser,
                 updates: followUpdates, last: lastFollow,
                 heading: lastGpsHeading, speed: lastGpsSpeed,
                 headingVisible: !!(meHeadingLine && meHeadingLine.getLatLngs().length) };
      },
      // Release E field-planning state is read-only and detached. It exposes
      // the inputs and derived results needed for field diagnosis, never a
      // setter, storage handle or booking reference.
      fieldState: function () { return fieldStateSnapshot(); },
      // Return a detached snapshot: callers may inspect it, but mutating the
      // returned object can never alter the release copy or diagnostics.
      release: function () { return JSON.parse(JSON.stringify(RELEASE)); },
      profileToken: token,
      markerStyle: markerStyle,
      leafletStyle: leafletStyle,
      styleSwatch: styleSwatch,
      legendSamples: function () { return LEGEND_MARKERS; },
      frameOnPosition: frameOnPosition,
      framePadding: framePadding,
      report: buildDiag
    };
  }

  /* True route-distance-weighted moving average, matching build.py exactly:
     elevation is treated as piecewise-linear in distance and integrated
     exactly over [d_i - win, d_i + win], not averaged by point count. See
     build.py's smooth() docstring for why the point-count version was wrong. */
  function smoothAlong(vals, cum, win) {
    const n = vals.length;
    if (n < 2 || win <= 0) return Float64Array.from(vals);
    const total = cum[n - 1];
    const I = new Float64Array(n);
    for (let i = 1; i < n; i++) {
      I[i] = I[i - 1] + (vals[i - 1] + vals[i]) / 2 * (cum[i] - cum[i - 1]);
    }
    function valueAt(s, seg) {
      const d0 = cum[seg], d1 = cum[seg + 1];
      if (d1 === d0) return vals[seg];
      const t = (s - d0) / (d1 - d0);
      return vals[seg] + (vals[seg + 1] - vals[seg]) * t;
    }
    const out = new Float64Array(n);
    let lo = 0, hi = 0;
    for (let i = 0; i < n; i++) {
      const a = Math.max(0, cum[i] - win), b = Math.min(total, cum[i] + win);
      if (b <= a) { out[i] = vals[i]; continue; }
      while (lo < n - 2 && cum[lo + 1] < a) lo++;
      while (hi < n - 2 && cum[hi + 1] < b) hi++;
      let area;
      if (lo === hi) {
        const ea = valueAt(a, lo), eb = valueAt(b, lo);
        area = (ea + eb) / 2 * (b - a);
      } else {
        const ea = valueAt(a, lo);
        const startPart = (ea + vals[lo + 1]) / 2 * (cum[lo + 1] - a);
        const middle = I[hi] - I[lo + 1];
        const eb = valueAt(b, hi);
        const endPart = (vals[hi] + eb) / 2 * (b - cum[hi]);
        area = startPart + middle + endPart;
      }
      out[i] = area / (b - a);
    }
    return out;
  }
  function ascentOf(v) {
    let a = 0;
    for (let i = 1; i < v.length; i++) if (v[i] > v[i - 1]) a += v[i] - v[i - 1];
    return a;
  }

  /* ---------------- map ---------------- */
  const OSM_ATTR = '<a href="https://www.openstreetmap.org/copyright" '
    + 'target="_blank" rel="noopener noreferrer">© OpenStreetMap contributors</a>';
  const BASEMAPS = [
    // CyclOSM: attribution text as published by the CyclOSM project (the
    // style credit plus the standard OSM data credit, both linked).
    { id: "cycling", name: "Cycling (CyclOSM)", kind: "raster",
      url: "https://{s}.tile-cyclosm.openstreetmap.fr/cyclosm/{z}/{x}/{y}.png",
      opt: { maxZoom: 20, subdomains: "abc",
        attribution: '<a href="https://github.com/cyclosm/cyclosm-cartocss-style/releases" '
          + 'target="_blank" rel="noopener noreferrer" title="CyclOSM - Open Bicycle render">'
          + 'CyclOSM</a> | Map data: ' + OSM_ATTR } },
    // OpenFreeMap's public Dark style: real vector cartography, not a CSS
    // inversion of cycling tiles. MapLibre and its Leaflet adapter are pinned
    // and vendored locally; only the style/tiles/glyphs are remote. Their
    // public instance needs no account, key or cookie, but has no SLA, so this
    // layer always falls back to CyclOSM if WebGL or the provider fails.
    { id: "dark", name: "Dark (OpenFreeMap)", kind: "vector",
      url: "https://tiles.openfreemap.org/styles/dark",
      opt: { maxZoom: 20,
        attribution: '<a href="https://openfreemap.org" target="_blank" '
          + 'rel="noopener noreferrer">OpenFreeMap</a> © '
          + '<a href="https://openmaptiles.org" target="_blank" '
          + 'rel="noopener noreferrer">OpenMapTiles</a> · ' + OSM_ATTR } },
    // OpenTopoMap: their required credit line is "Map data: (OSM+SRTM) | Map
    // style: (OpenTopoMap, CC-BY-SA)" -- reproduced with links, not shortened.
    { id: "terrain", name: "Terrain", kind: "raster",
      url: "https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png",
      opt: { maxZoom: 17, subdomains: "abc",
        attribution: "Map data: " + OSM_ATTR + ", <a href=\"https://www.usgs.gov/centers/eros/science/usgs-eros-archive-digital-elevation-shuttle-radar-topography-mission-srtm\" "
          + 'target="_blank" rel="noopener noreferrer">SRTM</a> | Map style: '
          + '<a href="https://opentopomap.org" target="_blank" rel="noopener noreferrer">© OpenTopoMap</a> '
          + '(<a href="https://creativecommons.org/licenses/by-sa/3.0/" target="_blank" '
          + 'rel="noopener noreferrer">CC-BY-SA</a>)' } },
    { id: "standard", name: "Standard", kind: "raster",
      url: "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
      opt: { maxZoom: 19, attribution: OSM_ATTR } },
    // Esri World Imagery: Esri's terms ask for "Esri" at minimum; full source
    // credit is dynamic per-tile and not fetched here (see README). Their
    // attribution page is linked so anyone checking can find the live list.
    { id: "satellite", name: "Satellite", kind: "raster",
      url: "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
      opt: { maxZoom: 19,
        attribution: '<a href="https://www.esri.com/en-us/legal/terms/data-attributions" '
          + 'target="_blank" rel="noopener noreferrer">Esri, Maxar, Earthstar Geographics, '
          + 'and the GIS community</a>' } },
    { id: "none", name: "None — offline", kind: "none", url: null, opt: {} }
  ];
  const BASEMAP_KEY = "routeboard:basemap";
  const BASEMAP_VERSION = 1;
  const basemapSlot = makeStorageSlot(BASEMAP_KEY, BASEMAP_VERSION);
  const BASEMAP_PREFERENCES = ["auto"].concat(BASEMAPS.map((b) => b.id));
  let basemapPreference = "auto";
  let basemapPreferenceSource = "default";
  let currentBasemapId = null;
  let baseLayer = null, tileOK = false, basemapGeneration = 0;

  function basemapById(id) {
    return BASEMAPS.find((b) => b.id === id) || BASEMAPS[0];
  }
  function loadBasemapPreference() {
    const raw = basemapSlot.read();
    if (raw === undefined) { basemapPreferenceSource = "fallback"; return "auto"; }
    if (raw === null) { basemapPreferenceSource = "default"; return "auto"; }
    let parsed;
    try { parsed = JSON.parse(raw); }
    catch (e) { basemapPreferenceSource = "fallback"; return "auto"; }
    const valid = parsed && typeof parsed === "object" && !Array.isArray(parsed)
      && parsed.v === BASEMAP_VERSION && typeof parsed.basemap === "string"
      && BASEMAP_PREFERENCES.indexOf(parsed.basemap) >= 0;
    if (!valid) { basemapPreferenceSource = "fallback"; return "auto"; }
    basemapPreferenceSource = "saved";
    return parsed.basemap;
  }
  function resolvedBasemapId() {
    if (basemapPreference !== "auto") return basemapPreference;
    return resolvedTheme === "dark" ? "dark" : "cycling";
  }
  function saveBasemapPreference(pref) {
    basemapPreference = pref;
    if (basemapSlot.write({ v: BASEMAP_VERSION, basemap: pref })) {
      basemapPreferenceSource = "saved";
    } else {
      basemapPreferenceSource = "memory";
    }
  }

  function markBasemapReady(token) {
    if (token !== basemapGeneration) return;
    tileOK = true;
    diag.basemapReadyAt = new Date().toISOString();
  }

  function handleBasemapFailure(token) {
    if (token !== basemapGeneration || tileOK || !baseLayer) return;
    const failed = currentBasemapId;
    if (failed === "dark") {
      diag.basemapFallback = "dark→cycling";
      setBase("cycling", { fallback: true });
      banner("<b>Dark map unavailable</b>Using the cycling map instead. The route, "
        + "GPS and points remain available.", "info");
      return;
    }
    diag.basemapFallback = failed + "→none";
    setBase("none", { fallback: true });
    banner("<b>No background map</b>Tiles did not load — you are offline, or the "
      + "network blocked them. The route, all points, your position, the profile "
      + "and everything ahead still work.", "info");
  }

  function initMap(pts) {
    map = L.map("map", { preferCanvas: true, zoomControl: !COARSE, tap: true });
    basemapPreference = loadBasemapPreference();
    const L1 = decodePoly(D.route.levels[0].poly, 5);
    const L2 = decodePoly(D.route.levels[1].poly, 5);
    const L3 = decodePoly(D.route.levels[2].poly, 5);
    routeLayers.halo = L.polyline(L3, { color: "#fff", weight: COARSE ? 8 : 7, opacity: .55 }).addTo(map);
    routeLayers.line = L.polyline(L3, { color: "#D2481B", weight: COARSE ? 4.5 : 3.5, opacity: .95 }).addTo(map);
    routeLayers.sets = [L3, L2, L1];
    map.fitBounds(L.polyline(L1).getBounds(), { padding: [22, 22] });
    // MapLibre needs a real Leaflet center and zoom during onAdd(). Raster
    // layers tolerate being queued before the first view, but the vector
    // adapter cannot construct its internal map until fitBounds has loaded
    // the Leaflet map.
    setBase(resolvedBasemapId());
    map.on("zoomend", pickLevel);
    map.on("dragstart", () => pauseFollow("manual-pan"));
    map.on("zoomstart", () => {
      if (!followCameraChange) pauseFollow("manual-zoom");
    });
    pickLevel();

    // bidirectional sync: tapping the route locates that point in the profile
    routeLayers.line.on("click", (e) => {
      const p = RI.project(e.latlng.lat, e.latlng.lng);
      if (p) { setProfPin(p.m, "map"); showTab("profile"); }
    });
    map.on("contextmenu", (e) => setManual(e.latlng));

    const term = RI.at(RI.total);
    L.circleMarker([RI.pts[0][0], RI.pts[0][1]], mk("#141E1A", "#D2481B"))
      .bindPopup("<div class='pop'><h3>Start · Greußenheim</h3><div class='meta'>km 0</div></div>").addTo(map);
    L.circleMarker([term.lat, term.lon], mk("#141E1A", "#D2481B"))
      .bindPopup("<div class='pop'><h3>Ferry · Cherbourg</h3><div class='meta'>km "
        + (RI.total / 1000).toFixed(1) + "</div></div>").addTo(map);

    poiLayer = L.layerGroup().addTo(map);
    L.control.scale({ imperial: false, position: "bottomleft" }).addTo(map);

  }
  function mk(stroke, fill) {
    return { radius: 7, color: stroke, weight: 2, fillColor: fill, fillOpacity: 1 };
  }
  function setBase(id, options) {
    const opts = options || {};
    const entry = basemapById(id);
    const token = ++basemapGeneration;
    if (baseLayer) { map.removeLayer(baseLayer); baseLayer = null; }
    tileOK = false;
    currentBasemapId = entry.id;
    body.classList.toggle("notiles", entry.kind === "none");
    body.classList.toggle("darkmap", entry.id === "dark");
    if (entry.url) {
      try {
        if (entry.kind === "vector") {
          if (!window.maplibregl || !L.maplibreGL) throw new Error("MapLibre unavailable");
          baseLayer = L.maplibreGL({
            style: entry.url,
            interactive: false,
            attributionControl: { customAttribution: entry.opt.attribution }
          });
          baseLayer.addTo(map);
          const gl = baseLayer.getMaplibreMap();
          gl.on("load", () => markBasemapReady(token));
          // A tiny cached/local style can finish synchronously during
          // addTo(), before this listener is attached. Account for that
          // legitimate fast path as well as the normal asynchronous load.
          if ((gl.loaded && gl.loaded()) || (gl.isStyleLoaded && gl.isStyleLoaded())) {
            markBasemapReady(token);
          }
          gl.on("error", (e) => {
            diag.basemapError = String((e && e.error && e.error.message) || "dark map error").slice(0, 160);
          });
        } else {
          baseLayer = L.tileLayer(entry.url, entry.opt);
          baseLayer.on("tileload", () => markBasemapReady(token));
          baseLayer.addTo(map);
        }
      } catch (e) {
        diag.basemapError = String(e && e.message || e).slice(0, 160);
        if (entry.id === "dark") {
          setBase("cycling", { fallback: true });
          return;
        }
      }
      setTimeout(() => handleBasemapFailure(token), 5000);
    } else {
      tileOK = false;
    }
    diag.basemap = entry.name;
    diag.basemapId = entry.id;
    diag.basemapFallback = opts.fallback ? (diag.basemapFallback || "fallback") : null;
    renderBasemapButtons();
  }

  function chooseBasemap(pref) {
    if (BASEMAP_PREFERENCES.indexOf(pref) < 0) return;
    saveBasemapPreference(pref);
    setBase(resolvedBasemapId());
  }

  function syncBasemapToTheme() {
    if (!map || basemapPreference !== "auto") return;
    const id = resolvedBasemapId();
    if (id !== currentBasemapId) setBase(id);
    else renderBasemapButtons();
  }

  function renderBasemapButtons() {
    $$("#basemaps button").forEach((b) => {
      const pref = b.dataset.basemapPreference;
      b.setAttribute("aria-current", pref === basemapPreference ? "true" : "false");
      if (pref === "auto") {
        b.textContent = "Auto (" + basemapById(resolvedBasemapId()).name + ")";
      }
    });
  }
  function pickLevel() {
    const z = map.getZoom();
    const set = z >= 13 ? routeLayers.sets[2] : z >= 10 ? routeLayers.sets[1] : routeLayers.sets[0];
    if (routeLayers.cur === set) return;
    routeLayers.cur = set;
    routeLayers.line.setLatLngs(set);
    routeLayers.halo.setLatLngs(set);
  }

  /* Notification priority.
     Both the "No background map" notice (5s timer) and the "Update available"
     prompt write to #banner. Reproduced: when the update prompt is showing and
     the no-map timer then fires, innerHTML is overwritten and the #upd control
     -- with its click handler -- is destroyed. The user cannot apply the update
     except by reloading manually.

     Minimal rule: "update" outranks "info". A low-priority notice never
     overwrites an active update prompt; it is held instead, and shown once the
     higher-priority notice is dismissed -- so the offline explanation is not
     lost, merely deferred. At most ONE pending notice is retained (the most
     recent), deliberately: a queue would be a notification framework, and the
     only two producers in this application are these two. */
  const BANNER_RANK = { info: 0, update: 10 };
  let bannerKind = null;
  let bannerPending = null;   // { html, kind } -- at most one, most recent wins

  function renderBanner(html, kind) {
    const b = $("#banner");
    bannerKind = kind;
    b.innerHTML = html + '<button class="btn ghost" id="bx">Dismiss</button>';
    b.hidden = false;
    $("#bx").onclick = () => {
      b.hidden = true;
      bannerKind = null;
      // show a notice that was held back while this one was displayed
      const held = bannerPending;
      bannerPending = null;
      if (held) renderBanner(held.html, held.kind);
    };
  }

  function banner(html, kind) {
    const k = kind || "info";
    const b = $("#banner");
    // never let a lower-ranked notice clobber a live higher-ranked one
    if (bannerKind && !b.hidden
        && (BANNER_RANK[k] || 0) < (BANNER_RANK[bannerKind] || 0)) {
      bannerPending = { html: html, kind: k };
      diag.bannerSuppressed = (diag.bannerSuppressed || 0) + 1;
      return false;
    }
    // a higher-ranked notice supersedes anything held back
    bannerPending = null;
    renderBanner(html, k);
    return true;
  }

  /* ---------------- POIs ---------------- */
  function visiblePois() {
    return D.pois.filter((p) => {
      if (!enabled.has(p.c)) return false;
      if (p.c === "obstacle") return p.o <= 30;
      return p.o <= maxOff;
    });
  }
  function drawPois() {
    poiLayer.clearLayers();
    const rend = L.canvas({ padding: .4 });
    visiblePois().forEach((p) => {
      const m = L.circleMarker([p.y, p.x],
        Object.assign({ renderer: rend }, leafletStyle(p, COARSE ? 8 : 5)));
      m.bindPopup(() => popup(p), { maxWidth: 300, autoPanPadding: [18, 70] });
      m.addTo(poiLayer);
    });
    const n = visiblePois().length;
    $("#cats-count") && ($("#cats-count").textContent = n);
  }

  function tentBadge(p) {
    const lab = (D.classes.tent || {})[p.t];
    if (!lab) return "";
    const good = p.t === "tent_confirmed" || p.t === "tent_simple";
    const bad = p.t === "tent_no" || p.t === "caravan_only";
    return '<span class="badge ' + (good ? "ok" : bad ? "warn" : "") + '">' + esc(lab) + "</span>";
  }
  function availBadge(p) {
    const lab = (D.classes.availability || {})[p.a];
    if (!lab) return "";
    const bad = p.a === "permission" || p.a === "closed" || p.a === "unknown_or_restricted";
    return '<span class="badge ' + (bad ? "warn" : "") + '">' + esc(lab) + "</span>";
  }
  function otherBadge(p) {
    let key = null, lab = null;
    if (p.w) { key = "water"; lab = (D.classes.water || {})[p.w]; }
    else if (p.m) { key = "money"; lab = (D.classes.money || {})[p.m]; }
    else if (p.s) { key = "shelter"; lab = (D.classes.shelter || {})[p.s]; }
    if (!lab) return "";
    const good = (key === "water" && DRINKABLE.indexOf(p.w) >= 0)
      || (key === "money" && D.confirmed_cash.indexOf(p.m) >= 0);
    const bad = (key === "water" && (p.w === "not_potable" || p.w === "cemetery_unverified"))
      || (key === "shelter" && p.s === "shelter_low");
    return '<span class="badge ' + (good ? "ok" : bad ? "warn" : "") + '">' + esc(lab) + "</span>";
  }

  function popup(p) {
    const title = p.n || (D.classes.category || {})[p.c] || p.c;
    let h = '<div class="pop"><h3>' + esc(title) + "</h3>";
    h += '<div class="meta">' + esc((D.classes.category || {})[p.c] || p.c)
      + (p.st ? " · " + esc(p.st) : "")
      + " · km " + p.k.toFixed(1) + " · " + p.o + " m from route (straight line)</div>";
    h += tentBadge(p) + availBadge(p) + otherBadge(p);
    if (p.h) h += '<div class="oh"><b>Hours</b> ' + esc(p.h) + "</div>";
    const g = p.g || {};
    const bits = [];
    if (g.fee) bits.push("fee=" + g.fee);
    if (g["capacity:tents"]) bits.push("tent pitches " + g["capacity:tents"]);
    if (g.shower) bits.push("shower=" + g.shower);
    if (g.toilets) bits.push("toilets=" + g.toilets);
    if (g.drinking_water) bits.push("water=" + g.drinking_water);
    if (g.reservation) bits.push("reservation=" + g.reservation);
    if (g.group_only === "yes") bits.push("group only");
    if (bits.length) h += '<div class="oh">' + esc(bits.join(" · ")) + "</div>";
    if (g.description) h += '<div class="oh">' + esc(g.description) + "</div>";
    if (p.e && p.e.length) h += '<div class="ev">Evidence: ' + esc(p.e.join(" · ")) + "</div>";
    if (p.d) h += '<div class="ev">OSM ' + esc(p.ds === "osm_last_edit" ? "last edited"
      : p.ds) + " " + esc(p.d) + "</div>";

    h += '<div class="acts">';
    (p.p || []).forEach((ph) => {
      h += '<a href="tel:' + esc(ph.tel) + '">' + esc(ph.display) + "</a>";
    });
    const u = safeUrl(p.u);
    if (u) h += '<a href="' + esc(u) + '" target="_blank" rel="noopener noreferrer">Website</a>';
    h += '<a href="https://maps.apple.com/?ll=' + p.y + "," + p.x
      + "&q=" + encodeURIComponent(title) + '" target="_blank" rel="noopener noreferrer">Apple Maps</a>';
    h += '<a href="osmandmaps://?lat=' + p.y + "&lon=" + p.x + '&z=16" rel="noopener">OsmAnd</a>';
    h += '<button type="button" data-copy="' + p.y + ", " + p.x + '">Copy coords</button>';
    h += "</div></div>";
    return h;
  }

  document.addEventListener("click", (e) => {
    const b = e.target.closest("[data-copy]");
    if (!b) return;
    const t = b.getAttribute("data-copy");
    const done = () => { b.textContent = "Copied"; setTimeout(() => (b.textContent = "Copy coords"), 1600); };
    if (navigator.clipboard) navigator.clipboard.writeText(t).then(done, () => fallbackCopy(t, done));
    else fallbackCopy(t, done);
  });
  function fallbackCopy(t, cb) {
    const ta = document.createElement("textarea");
    ta.value = t; ta.style.position = "fixed"; ta.style.opacity = "0";
    document.body.appendChild(ta); ta.select();
    try { document.execCommand("copy"); cb(); } catch (e) { /* ignore */ }
    document.body.removeChild(ta);
  }

  /* ---------------- layers panel ---------------- */
  function initCats() {
    const wrap = $("#cats");
    const counts = {};
    D.pois.forEach((p) => { counts[p.c] = (counts[p.c] || 0) + 1; });
    CATORDER.forEach((c) => {
      if (!counts[c]) return;
      // The whole row is a <label>: a native <label> wrapping a checkbox
      // toggles it on a tap anywhere inside, so the effective target is the
      // full-width 44px row even though the checkbox itself is drawn small.
      const row = document.createElement("label");
      row.className = "row";
      const id = "cat-" + c;
      row.innerHTML = '<input type="checkbox" id="' + id + '"' + (enabled.has(c) ? " checked" : "")
        + '><span class="dot" style="background:' + CATCOLOR[c] + '"></span>'
        + '<span>' + esc((D.classes.category || {})[c] || c) + "</span>"
        + '<span class="c num">' + counts[c] + "</span>";
      row.querySelector("input").addEventListener("change", (e) => {
        if (e.target.checked) enabled.add(c); else enabled.delete(c);
        saveCategoryPrefs(enabled);
        drawPois();
      });
      wrap.appendChild(row);
    });
    const off = $("#off");
    off.addEventListener("input", () => {
      maxOff = +off.value;
      $("#offv").textContent = maxOff + " m";
      drawPois(); renderNext();
    });
    $("#kmgo").addEventListener("click", jumpKm);
    $("#kmbox").addEventListener("keydown", (e) => { if (e.key === "Enter") jumpKm(); });
    $("#t-fit").addEventListener("click", () =>
      map.fitBounds(L.polyline(routeLayers.sets[2]).getBounds(), { padding: [22, 22] }));
    const bm = $("#basemaps");
    const auto = document.createElement("button");
    auto.type = "button";
    auto.dataset.basemapPreference = "auto";
    auto.onclick = () => {
      chooseBasemap("auto");
      bm.hidden = true;
      $("#t-layers").setAttribute("aria-expanded", "false");
    };
    bm.appendChild(auto);
    BASEMAPS.forEach((entry) => {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = entry.name;
      b.dataset.basemapPreference = entry.id;
      b.onclick = () => {
        chooseBasemap(entry.id);
        bm.hidden = true;
        $("#t-layers").setAttribute("aria-expanded", "false");
      };
      bm.appendChild(b);
    });
    renderBasemapButtons();
    $("#t-layers").addEventListener("click", function () {
      const open = bm.hidden;
      bm.hidden = !open;
      this.setAttribute("aria-expanded", String(open));
    });
  }
  function jumpKm() {
    const v = parseFloat($("#kmbox").value);
    if (isNaN(v)) return;
    const p = RI.at(Math.max(0, Math.min(RI.total / 1000, v)) * 1000);
    map.setView([p.lat, p.lon], Math.max(map.getZoom(), 13));
    closeSheet();
  }

  /* ---------------- tabs ---------------- */
  function initTabs() {
    $$(".tabs button").forEach((b) =>
      b.addEventListener("click", () => showTab(b.dataset.tab)));
  }
  function showTab(name) {
    activeTab = name;
    $$(".tabs button").forEach((b) =>
      b.setAttribute("aria-selected", String(b.dataset.tab === name)));
    $$(".panel").forEach((p) => { p.hidden = p.dataset.panel !== name; });
    openSheet();
    if (name === "profile") requestAnimationFrame(drawProfile);
  }

  /* ---------------- position ---------------- */

  const REDUCED_MOTION = window.matchMedia("(prefers-reduced-motion: reduce)");

  /* ---------------- ride-follow camera ----------------
     A live GPS watch and a following camera are deliberately separate facts.
     GPS remains authoritative while the rider pans or zooms to inspect the
     map; that gesture pauses only the camera. Tapping ◎ resumes and recentres.

     Later fixes keep the current zoom exactly stable. The camera target is
     biased a short distance along the planned route so the rider sees what is
     coming, while framePadding() keeps it clear of the sheet/tool column. */
  const FOLLOW_AHEAD_MIN_M = 250;
  const FOLLOW_AHEAD_MAX_M = 600;
  const FOLLOW_MIN_MOVE_PX = 8;

  function setFollow(active, reason, pausedByUser) {
    followActive = !!active;
    followPausedByUser = !!pausedByUser;
    diag.followReason = reason || null;
    if (document.getElementById("t-loc")) renderPositionUI();
  }

  function pauseFollow(reason) {
    if (!followActive || gpsLifecycle === "idle" || gpsLifecycle === "error") return false;
    setFollow(false, reason || "manual-map-action", true);
    posMsg("Map follow paused — GPS is still live. Tap ◎ to resume.", true);
    return true;
  }

  function withFollowCamera(fn) {
    followCameraChange = true;
    try { return fn(); }
    finally { followCameraChange = false; }
  }

  function visibleMapCentreFor(target) {
    const pad = framePadding();
    const size = map.getSize();
    const desired = L.point(
      (pad.paddingTopLeft.x + size.x - pad.paddingBottomRight.x) / 2,
      (pad.paddingTopLeft.y + size.y - pad.paddingBottomRight.y) / 2
    );
    const z = map.getZoom();
    const targetPx = map.project(target, z);
    const centrePx = targetPx.add(size.divideBy(2)).subtract(desired);
    return map.unproject(centrePx, z);
  }

  function followTarget() {
    if (!me) return null;
    const p = me.proj;
    const usableRoute = p && p.off <= Math.max(250, (meAcc || 0) * 2.5);
    if (!usableRoute) return L.latLng(me[0], me[1]);
    const speed = (lastGpsSpeed != null && isFinite(lastGpsSpeed))
      ? Math.max(0, lastGpsSpeed) : 0;
    const aheadM = Math.max(FOLLOW_AHEAD_MIN_M,
      Math.min(FOLLOW_AHEAD_MAX_M, speed * 55));
    const ahead = RI.at(Math.min(RI.total, p.m + aheadM));
    // Bias 42% toward the route-ahead point. The rider stays in the rear half
    // of the usable viewport without being pushed against the sheet edge.
    return L.latLng(
      me[0] + (ahead.lat - me[0]) * 0.42,
      me[1] + (ahead.lon - me[1]) * 0.42
    );
  }

  function followOnPosition(reason) {
    if (!followActive || gpsLifecycle !== "tracking" || !me || !map) return false;
    const target = followTarget();
    if (!target) return false;
    const centre = visibleMapCentreFor(target);
    const currentPx = map.latLngToContainerPoint(map.getCenter());
    const targetPx = map.latLngToContainerPoint(centre);
    const movePx = currentPx.distanceTo(targetPx);
    if (reason === "update" && movePx < FOLLOW_MIN_MOVE_PX) {
      lastFollow = { reason: "dead-zone", movePx: +movePx.toFixed(1),
                     zoom: map.getZoom(), at: new Date().toISOString() };
      return false;
    }
    const animate = !REDUCED_MOTION.matches && reason !== "first";
    withFollowCamera(() => {
      if (typeof map.stop === "function") map.stop();
      map.panTo(centre, { animate: animate, duration: animate ? 0.35 : 0 });
    });
    followUpdates++;
    lastFollow = { reason: reason, movePx: +movePx.toFixed(1),
                   zoom: map.getZoom(), animated: animate,
                   at: new Date().toISOString() };
    return true;
  }

  function resumeFollow(reason) {
    if (watchId == null) return false;
    setFollow(true, reason || "location-button", false);
    if (me && gpsLifecycle === "tracking") {
      frameOnPosition("recentre");
      lastFollow = { reason: "recentre", movePx: null, zoom: map.getZoom(),
                     animated: !REDUCED_MOTION.matches, at: new Date().toISOString() };
    }
    return true;
  }

  function headingEnd(lat, lon, heading, metres) {
    const brng = heading * Math.PI / 180;
    const phi1 = lat * Math.PI / 180, lam1 = lon * Math.PI / 180;
    const d = metres / R;
    const phi2 = Math.asin(Math.sin(phi1) * Math.cos(d)
      + Math.cos(phi1) * Math.sin(d) * Math.cos(brng));
    const lam2 = lam1 + Math.atan2(Math.sin(brng) * Math.sin(d) * Math.cos(phi1),
      Math.cos(d) - Math.sin(phi1) * Math.sin(phi2));
    return [phi2 * 180 / Math.PI, lam2 * 180 / Math.PI];
  }

  function renderHeading() {
    const valid = me && lastGpsHeading != null && isFinite(lastGpsHeading)
      && posSource === "gps";
    if (!valid) {
      if (meHeadingLine) meHeadingLine.setLatLngs([]);
      return;
    }
    const length = Math.max(28, Math.min(75, (lastGpsSpeed || 0) * 8));
    const end = headingEnd(me[0], me[1], lastGpsHeading, length);
    if (!meHeadingLine) {
      meHeadingLine = L.polyline([me, end], { color: "#1462A8", weight: 4,
        opacity: .9, interactive: false, className: "rb-heading" }).addTo(map);
    } else {
      meHeadingLine.setLatLngs([me, end]);
    }
    if (meMarker) meMarker.bringToFront();
  }

  /* Camera framing for a location fix.
     Rather than a fixed zoom, we frame a circle around the rider whose radius
     is driven by the reported GPS accuracy and then clamped:
       radius = clamp(accuracy * 2.5, 250 m, 1200 m)
     - the x2.5 leaves the accuracy circle occupying roughly 40% of the view,
       so the rider sees themselves AND the surrounding streets/POIs
     - the 250 m floor stops a pinpoint fix zooming so far in that nothing
       nearby is on screen (500 m across is ~z16 on a 420px phone: individual
       POI dots and the route are clearly separable)
     - the 1200 m ceiling stops a cell-tower-grade fix (accuracy 500 m+) from
       zooming out to a useless regional view, while still being honest: a
       bigger circle genuinely means less certainty
     Padding keeps the rider clear of the bottom sheet and the tool column,
     both of which float over the map. */
  const FRAME_MIN_R = 250, FRAME_MAX_R = 1200, FRAME_ACC_MULT = 2.5;

  function framePadding() {
    const mapH = map.getSize().y, mapW = map.getSize().x;
    let bottom = 12, right = 12, top = 12;
    const sh = document.getElementById("sheet");
    if (sh && isSheet()) {
      const r = sh.getBoundingClientRect();
      // only the part of the sheet actually overlapping the map matters
      const overlap = Math.max(0, mapH - r.top);
      // never surrender more than 45% of the height to padding, or fitBounds
      // gets a degenerate target box
      bottom = Math.min(overlap + 12, Math.round(mapH * 0.45));
    }
    const tools = document.getElementById("tools");
    if (tools) {
      const tr = tools.getBoundingClientRect();
      if (tr.width && mapW - tr.left < mapW * 0.4) right = Math.round(tr.width) + 16;
      top = Math.round(tr.top + (isSheet() ? 0 : 0)) + 12;
      top = Math.min(top, Math.round(mapH * 0.25));
    }
    return { paddingTopLeft: L.point(12, top), paddingBottomRight: L.point(right, bottom) };
  }

  /* Frame the rider. `reason` only affects how we move, not where to. */
  function frameOnPosition(reason) {
    if (!me) return false;
    const acc = (meAcc == null || !isFinite(meAcc)) ? 0 : meAcc;
    const radius = Math.max(FRAME_MIN_R, Math.min(FRAME_MAX_R, acc * FRAME_ACC_MULT));
    const centre = L.latLng(me[0], me[1]);
    const bounds = centre.toBounds(radius * 2);   // toBounds takes a diameter
    const pad = framePadding();

    // Decide jump vs animate. A first fix typically moves the camera from the
    // whole-route overview -- hundreds of km and ~8 zoom levels away. Animating
    // that is slow, disorienting and burns frames on a phone, so we cut. Small
    // corrections (a recentre tap while already local) animate.
    // getBoundsZoom is public API and returns the zoom fitBounds would pick.
    // (An earlier draft used map._getBoundsCenterZoom -- private, and liable to
    // vanish in a Leaflet upgrade.)
    const padSum = pad.paddingTopLeft.add(pad.paddingBottomRight);
    const targetZoom = map.getBoundsZoom(bounds, false, padSum);
    const far = !map.getBounds().contains(centre)
      || Math.abs(targetZoom - map.getZoom()) > 2;
    const animate = !REDUCED_MOTION.matches && !far && reason !== "first";

    withFollowCamera(() => map.fitBounds(bounds, Object.assign({
      maxZoom: 17,          // never closer than this even on a perfect fix
      animate: animate,
      duration: animate ? 0.5 : 0
    }, pad)));
    diag.lastFrame = { reason: reason, accuracy: Math.round(acc),
                       radius_m: Math.round(radius), zoom: map.getZoom(),
                       animated: animate };
    return true;
  }

  function initPosition() {
    $("#t-loc").addEventListener("click", onLocButton);
    $("#pos-stop").addEventListener("click", stopGps);
    $("#t-pin").addEventListener("click", () => setManual(map.getCenter()));
    posSource = "unset";
    gpsLifecycle = "idle";
    renderPositionUI();
  }

  /* Single source of truth for what the location button says and looks like.
     Keeping this in one function is what stops the four call sites (start,
     first fix, error, stop) from drifting into contradictory labels. */
  // ---- unified position state -------------------------------------------
  // ONE variable drives the button's visuals, the diagnostics object and the
  // internal control flow. Checkpoint 2 found that the previous code kept two
  // separate variables (a UI `locState` and a provenance `meSource`) that
  // could disagree -- e.g. tapping the manual-position button never touched
  // `locState`, so the button could still say "tracking" while the position
  // was actually manual. Collapsing to one variable makes that class of bug
  // structurally impossible rather than something to keep in sync by hand.
  //
  // Canonical values (exactly the six the spec requires):
  //   unset      no usable position, nothing running
  //   acquiring  a GPS watch has started but has not produced a valid fix
  //   gps        actively tracking; the active position IS the live GPS fix
  //   held       GPS stopped; the last valid GPS position is retained
  //   manual     the active position was deliberately set from the map centre
  //   error      acquisition failed and no usable position exists
  //
  // The visible tooltip text IS the button's aria-label (app.css renders it
  // with content: attr(aria-label)), so the label and the accessible name
  // cannot drift apart either.
  const LOC_STATES = {
    unset:     { pressed: "false", busy: "false", label: "Find my location", glyph: "◎" },
    acquiring: { pressed: "true",  busy: "true",  label: "Acquiring location… — tap to use last known position", glyph: "◍" },
    gps:       { pressed: "true",  busy: "false", label: "Recentre on my location", glyph: "◉" },
    held:      { pressed: "false", busy: "false", label: "Tracking stopped — start again", glyph: "◎" },
    manual:    { pressed: "false", busy: "false", label: "Manual position set — tap ◎ to use GPS instead", glyph: "◎" },
    error:     { pressed: "false", busy: "false", label: "Location unavailable — try again", glyph: "◎" }
  };

  // ---- structured position state: the ONLY place position truth lives ----
  //
  // A single scalar cannot represent "a manual/held position is active WHILE
  // GPS is separately acquiring, or just failed" without losing one of those
  // two facts -- confirmed against this exact codebase: onGeoErr() used to
  // set the combined state straight to "error" unconditionally, which would
  // have told the button and the diagnostics "no usable position" even while
  // `me` still held a perfectly good manual or held fix. The two axes below
  // are orthogonal and are updated independently, by construction:
  //
  //   posSource    what the CURRENT authoritative position represents
  //                unset | manual | gps | held
  //   gpsLifecycle what the GPS watch is doing, independent of source
  //                idle | acquiring | tracking | error
  //
  // Reachable combinations only (enforced by the transition functions below,
  // never by post-hoc validation):
  //   unset  + idle | acquiring | error
  //   manual + idle | acquiring
  //   held   + idle | acquiring
  //   gps    + tracking                    (the only lifecycle "gps" can pair with)
  //
  // Note: a GPS failure while manual/held is active does NOT reach "error" --
  // it reverts gpsLifecycle to "idle" (see below) and is instead surfaced via
  // currentGeoError, so manual/held never pairs with "error" here.
  //
  // gpsLifecycle becomes "error" ONLY when posSource is (or becomes) "unset" --
  // a failure while a manual/held position exists reverts lifecycle to "idle"
  // instead, because a usable position still exists, it just isn't live GPS.
  // See failAcquisition() for where this rule is enforced, once, for every
  // failure path (two startGps() preflight checks and onGeoErr() all share it,
  // so there is exactly one place this logic can drift, not three).
  let posSource = "unset";
  let gpsLifecycle = "idle";
  let currentGeoError = null;   // null, or {code,name,message}. Cleared by any
                                 // success or manual override -- "operationally
                                 // relevant right now", not history.
  let lastGeoError = null;      // null, or {code,name,message,at}. STICKY: only
                                 // ever overwritten by a NEW failure. This is
                                 // the historical field; it does not clear when
                                 // currentGeoError does (a successful fix, or
                                 // the user taking explicit manual control).

  // Backward-compatible combined value -- exactly the six-value vocabulary
  // introduced earlier in Checkpoint 2 (unset/acquiring/gps/held/manual/error),
  // which the button visuals, the CSS and the existing test suite all key off.
  // DERIVED fresh every time from the two real fields above; nothing ever
  // assigns it directly, so it cannot drift the way the old single scalar did.
  function derivedPositionState() {
    if (gpsLifecycle === "acquiring") return "acquiring";
    if (gpsLifecycle === "tracking") return "gps";
    if (gpsLifecycle === "error") return "error";
    return posSource;   // idle: "unset" | "manual" | "held"
  }

  // The ONLY function that touches the button's DOM. Always recomputes the
  // derived name from current state rather than being told a name -- so a
  // transition that updates posSource/gpsLifecycle but forgets to call this
  // cannot leave a stale button showing the wrong thing; there is no second,
  // independently-suppliable value that could disagree with reality.
  function renderPositionUI() {
    const name = derivedPositionState();
    const s = LOC_STATES[name] || LOC_STATES.unset;
    const b = $("#t-loc");
    let label = s.label;
    if (name === "gps") {
      label = followActive
        ? "Following live GPS — tap to recentre"
        : "GPS live — map follow paused; tap to resume";
    } else if (name === "acquiring" && followPausedByUser) {
      label = "Acquiring location — map follow paused; tap to resume";
    }
    b.setAttribute("aria-pressed", s.pressed);
    b.setAttribute("aria-busy", s.busy);
    b.setAttribute("aria-label", label);
    b.dataset.state = name;
    b.dataset.follow = followActive ? "active" : followPausedByUser ? "paused" : "off";
    const g = b.querySelector("span");
    if (g) g.textContent = s.glyph;
  }

  // A message suffix that honestly names whatever position survives a
  // failure, directly satisfying "do not enter a no-position error state" at
  // the wording level, not just the state-machine level.
  function retainedPositionSuffix() {
    if (posSource === "manual") return " Your manual position is still active.";
    if (posSource === "held") return " Your last known GPS position is still available.";
    return "";
  }

  // Shared by every "a GPS attempt just failed" path: startGps()'s two
  // preflight checks (no API, insecure context) and onGeoErr() (a real
  // GeolocationPositionError). Implements the required fallback behaviour in
  // exactly one place:
  //   - a LIVE fix (posSource==="gps") is demoted to "held" -- the position
  //     survives, marked not-live, never erased;
  //   - "manual" or "held" is left exactly as it was -- there was nothing to
  //     demote, it was already non-live;
  //   - only when posSource is (or becomes) "unset" does gpsLifecycle become
  //     "error" -- the one true no-usable-position case.
  function failAcquisition(errInfo) {
    invalidateGps();
    currentGeoError = errInfo;
    lastGeoError = Object.assign({}, errInfo, { at: new Date().toISOString() });
    if (posSource === "gps") posSource = "held";
    gpsLifecycle = (posSource === "unset") ? "error" : "idle";
    renderPositionUI();
    // The label's "not live" / "refreshing..." suffix depends on posSource
    // AND gpsLifecycle, both of which just changed here without a new
    // setMe() call -- renderPosition() must be re-run explicitly or the
    // label stays stuck showing whatever it said before the failure.
    if (me) renderPosition();
  }

  function onLocButton() {
    // Tracking already running: this RESUMES FOLLOW + recentres, never a stop.
    // Stopping is
    // the separate "Stop GPS" control, so a one-handed mis-tap while riding
    // cannot silently kill the watch.
    if (watchId != null) {
      if (me) {
        resumeFollow("location-button");
        posMsg(gpsLifecycle === "acquiring"
          ? "Showing last known position while a new fix is acquired. Map follow will resume with it."
          : "Following live GPS.", true);
      } else {
        setFollow(true, "location-button", false);
        posMsg("Still acquiring a first fix — nothing to centre on yet.", true);
      }
      return;
    }
    startGps();
  }
  function posMsg(text, info) {
    const el = $("#pos-msg");
    el.textContent = text || "";
    el.hidden = !text;
    el.classList.toggle("info", !!info);
  }
  // Test hook only: lets the browser suite exercise the insecure-context
  // branch even though the local test server (http://127.0.0.1) is itself a
  // spec-defined secure context and so cannot trigger it naturally.
  let FORCE_INSECURE = false;

  let gpsToken = 0;   // ignore callbacks from a watch that has since been superseded

  // Structured, human-readable error info. Replaces the previous
  // `err.code + ":" + err.message`, which produced the literal string "2:"
  // whenever a browser returned POSITION_UNAVAILABLE with an empty message
  // (a real, observed case, not a hypothetical one). Known GeolocationPosition
  // Error codes (1/2/3) always resolve to a specific, actionable message;
  // codes -1/-2 are this app's own preflight failures (insecure context, no
  // API), included so currentGeoError/lastGeoError are always meaningful
  // whenever a GPS attempt fails -- never just a bare, unexplained code.
  const GEO_ERROR_INFO = {
    "-2": { name: "API_UNAVAILABLE",   message: "This browser exposes no geolocation API." },
    "-1": { name: "INSECURE_CONTEXT",  message: "Location needs a secure context (https)." },
    "1":  { name: "PERMISSION_DENIED", message: "Location permission denied. On iOS: Settings → "
              + "Privacy & Security → Location Services → Safari Websites, and allow it for this "
              + "site. Then tap ◎ again." },
    "2":  { name: "POSITION_UNAVAILABLE", message: "Couldn't get a new GPS fix — no signal yet. "
              + "Try again outdoors." },
    "3":  { name: "TIMEOUT", message: "Timed out waiting for a fix." }
  };
  function describeGeoError(err) {
    const code = (err && typeof err.code === "number") ? err.code : -3;
    const info = GEO_ERROR_INFO[String(code)];
    const rawMsg = (err && err.message) ? String(err.message).trim() : "";
    return {
      code: code,
      name: info ? info.name : "UNKNOWN",
      // Known code -> its rich message. Unknown code -> the browser's own
      // message if it gave one. Neither -> a generic string that still names
      // the code, so nothing ever renders as an empty or ambiguous value.
      message: (info && info.message) || rawMsg || ("Location error (code " + code + ").")
    };
  }

  // Stop and invalidate any GPS attempt in flight. Shared by stopGps() (the
  // explicit Stop control) and setManual() (tapping ⊕ must stop GPS first,
  // per the required behaviour table) so there is exactly one mechanism for
  // "kill whatever GPS is doing right now", not two that could diverge.
  // Bumping gpsToken BEFORE clearWatch matters: it is what makes a callback
  // already queued by the platform -- which clearWatch() cannot recall --
  // into a no-op when it eventually fires. Idempotent: safe to call when no
  // watch is running.
  function invalidateGps() {
    // The single choke point for every path that ends a GPS watch -- Stop
    // GPS, a manual-position takeover and a terminal GPS error all route
    // through here. Releasing the wake lock at this one place is what makes
    // "stopping tracking always releases it" structurally true rather than
    // three call sites that have to be kept in agreement by hand.
    releaseWakeLock("released-gps-ended");
    setFollow(false, "gps-ended", false);
    lastGpsHeading = null;
    lastGpsSpeed = null;
    renderHeading();
    gpsToken++;
    if (watchId != null) navigator.geolocation.clearWatch(watchId);
    watchId = null;
    firstFixDone = false;
    $("#pos-stop").hidden = true;
  }

  function startGps() {
    if (watchId != null) return;
    if (!("geolocation" in navigator)) {
      failAcquisition(describeGeoError({ code: -2 }));
      posMsg("This browser exposes no geolocation API. Use ⊕ to set a position by hand."
        + retainedPositionSuffix());
      return;
    }
    if (!window.isSecureContext || FORCE_INSECURE) {
      failAcquisition(describeGeoError({ code: -1 }));
      posMsg("Location needs a secure context (https). Opening the file directly from "
        + "Files blocks GPS on iOS. Use ⊕ to set your position by hand, or open the "
        + "hosted https version." + retainedPositionSuffix());
      return;   // do not call the geolocation API at all in this branch
    }
    // posSource is DELIBERATELY left untouched here. Starting a GPS attempt
    // from a manual or held position must not lose track of it: the marker,
    // route kilometre and camera all keep showing that position, unchanged,
    // for as long as acquisition takes. Only a VALID fix (onFix) or a FAILURE
    // that started from "unset" (failAcquisition) ever changes posSource.
    gpsLifecycle = "acquiring";
    // Starting GPS expresses an intent to ride-follow. A deliberate map pan
    // or zoom while acquisition is pending can still pause that intent before
    // the first fix arrives.
    setFollow(true, "gps-started", false);
    currentGeoError = null;    // a fresh attempt supersedes any stale "current" failure
    firstFixDone = false;
    renderPositionUI();
    // The label's held-suffix wording ("not live -- refreshing..." vs
    // "GPS stopped") depends on gpsLifecycle, which just changed without a
    // new setMe() call -- must be re-rendered explicitly, same reasoning as
    // failAcquisition()/stopGps().
    if (me) renderPosition();
    posMsg(me ? "Acquiring a fix — the marker still shows your last known position."
              : "Getting a fix…", true);
    diag.geoRequested = new Date().toISOString();

    // A permission-denied error can fire SYNCHRONOUSLY, inside the call to
    // watchPosition() itself, if the browser already knows the answer. That
    // happens before `watchId = navigator.geolocation.watchPosition(...)` has
    // finished assigning -- so onGeoErr()'s own invalidateGps() call would act
    // on a stale watchId and then get silently overwritten by the assignment a
    // moment later, leaving the UI showing "watching" after an immediate
    // failure. `cancelled` and a per-attempt token close that race.
    // ONE request, not two. watchPosition() already delivers an initial
    // position as soon as one is available -- with maximumAge it will hand
    // back a recent cached fix immediately, which is the only thing a second,
    // separate getCurrentPosition() call would buy. Running both would create
    // two independent callback lifecycles over one piece of UI state.
    const myToken = ++gpsToken;
    let cancelled = false;
    const guardedFix = (pos) => { if (myToken === gpsToken) onFix(pos); };
    const guardedErr = (err) => {
      if (myToken !== gpsToken) return;
      cancelled = true;
      onGeoErr(err);
    };
    const wid = navigator.geolocation.watchPosition(guardedFix, guardedErr,
      { enableHighAccuracy: true, timeout: 20000, maximumAge: 10000 });
    if (cancelled) {
      try { navigator.geolocation.clearWatch(wid); } catch (e) { /* already gone */ }
      return;
    }
    watchId = wid;
    // No re-assertion of "acquiring" needed here (unlike the earlier single-
    // scalar version). gpsLifecycle was set to "acquiring" once, above, before
    // calling watchPosition(); a synchronous fix moves it on to "tracking" via
    // onFix() DURING that call, and nothing here touches it afterwards either
    // way -- so whatever the correct value is, it is already in place.
    $("#pos-stop").hidden = false;
  }
  function stopGps() {
    invalidateGps();
    // Stopping demotes a LIVE fix to "held" -- retained, marked not-live.
    // Manual or an already-held position are left exactly as they were: there
    // is nothing to demote, and Stop is not a failure, so gpsLifecycle always
    // settles on "idle", never "error".
    if (posSource === "gps") posSource = "held";
    gpsLifecycle = "idle";
    currentGeoError = null;
    renderPositionUI();
    if (me) renderPosition();   // refresh the "not live" label suffix too
    posMsg(posSource === "manual" ? "GPS stopped. Manual position remains active."
      : posSource === "held" ? "GPS stopped. Last known position kept — ahead distances still use it."
      : "GPS stopped.", true);
  }

  let firstFixDone = false;
  function onFix(pos) {
    const first = !firstFixDone;
    // Sticky history: the most recent real fix, independent of what happens
    // to posSource afterwards (held, manual override, a later error).
    lastGpsFixAccuracy = Math.round(pos.coords.accuracy);
    lastGpsFixTime = new Date().toISOString();
    currentGeoError = null;   // a successful fix clears any current error presentation
    posSource = "gps";
    gpsLifecycle = "tracking";
    renderPositionUI();
    // Requested here, on a real fix, rather than at startGps(): "acquiring"
    // is not tracking, and a watch that never produces a fix must not hold
    // the screen on. requestWakeLock() is idempotent while a lock is held,
    // so the repeated fixes of a live watch do not create a second sentinel.
    requestWakeLock("gps-tracking");
    const heading = (typeof pos.coords.heading === "number" && isFinite(pos.coords.heading))
      ? pos.coords.heading : null;
    const speed = (typeof pos.coords.speed === "number" && isFinite(pos.coords.speed))
      ? Math.max(0, pos.coords.speed) : null;
    lastGpsHeading = heading;
    lastGpsSpeed = speed;
    setMe(pos.coords.latitude, pos.coords.longitude, pos.coords.accuracy, heading, speed);
    if (first) {
      // The first valid fix frames once if follow intent is still active. If
      // the rider panned while acquisition was pending, the fix updates the
      // marker without stealing the camera; ◎ resumes explicitly. This is
      // also what makes "first fix
      // replaces manual/held" work: the very first fix of ANY new watch --
      // whichever source it started from -- always frames and always takes
      // over as "gps".
      firstFixDone = true;
      if (followActive) frameOnPosition("first");
    } else if (followActive) {
      followOnPosition("update");
    }
    posMsg("", true);
  }
  function onGeoErr(err) {
    failAcquisition(describeGeoError(err));
    posMsg(currentGeoError.message + retainedPositionSuffix());
  }
  function setManual(latlng) {
    // Tapping ⊕ while GPS is acquiring or tracking must stop and invalidate it
    // FIRST -- otherwise a fix already in flight can silently overwrite the
    // manual position the moment it arrives. invalidateGps() is idempotent, so
    // this is safe to call unconditionally even when no watch is running.
    const wasActive = watchId != null;
    invalidateGps();
    posSource = "manual";
    gpsLifecycle = "idle";
    currentGeoError = null;   // the user has taken explicit control; any pending failure is moot
    renderPositionUI();
    setMe(latlng.lat, latlng.lng, null, null, null); // manual never carries GPS quality
    // The exact wording from the spec ("GPS tracking stopped") is only true
    // when a watch was actually running; showing it unconditionally would
    // claim something happened that didn't, the first time ⊕ is ever tapped.
    posMsg(wasActive
      ? "Position set manually. GPS tracking stopped. Tap ◎ to resume."
      : "Position set manually. Tap ◎ for live GPS.", true);
    openSheet();
  }
  function setMe(lat, lon, acc, heading, speed) {
    me = [lat, lon]; meAcc = acc;
    if (heading == null) lastGpsHeading = null;
    if (speed == null) lastGpsSpeed = null;
    if (!meMarker) {
      meCircle = L.circle(me, { radius: acc || 0, color: "#1462A8", weight: 1,
        fillColor: "#1462A8", fillOpacity: .1, interactive: false }).addTo(map);
      meMarker = L.circleMarker(me, { radius: 9, color: "#fff", weight: 3,
        fillColor: "#1462A8", fillOpacity: 1 }).addTo(map);
    } else {
      meMarker.setLatLng(me); meCircle.setLatLng(me).setRadius(acc || 0);
    }
    // "held" stays the GPS blue on purpose: it is still fundamentally a real
    // GPS fix, just no longer live. That distinction is carried by the button
    // state and the position label below, not by a third marker colour --
    // three colours for "GPS / stale GPS / manual" would be harder to read at
    // a glance than two colours plus text.
    meMarker.setStyle({ fillColor: posSource === "manual" ? "#7A3FA0" : "#1462A8" });
    meCircle.setStyle({ opacity: acc ? 1 : 0, fillOpacity: acc ? .1 : 0 });
    renderHeading();
    renderPosition();
    renderNext();
    if (activeTab === "profile") drawProfile();
  }
  let lastKm = null;
  function renderPosition() {
    if (!me) return;
    const slack = Math.max(60, (meAcc || 0) * 1.5);
    const p = RI.project(me[0], me[1], lastKm, slack);
    if (!p) return;
    lastKm = p.km;
    me.proj = p;
    $("#pos-km").textContent = "km " + p.km.toFixed(1);
    const acc = meAcc == null ? null : Math.round(meAcc);
    // Accuracy-aware: only call it off-route when the offset exceeds what GPS
    // noise could explain.
    const tolerance = Math.max(60, (acc || 0) * 1.5);
    let lbl;
    if (p.off > tolerance) {
      lbl = "OFF ROUTE — " + Math.round(p.off) + " m from the line (straight line)";
    } else {
      lbl = "On route · " + Math.round(p.off) + " m from the line";
    }
    if (posSource === "manual") lbl += " · position set by hand";
    else if (posSource === "held" && acc != null) {
      lbl += " · GPS ±" + acc + " m (not live"
        + (gpsLifecycle === "acquiring" ? " — refreshing…" : " — GPS stopped") + ")";
    }
    else if (acc != null) lbl += " · GPS ±" + acc + " m";
    if (p.ambiguous) lbl += " · route passes here more than once — check the map";
    $("#pos-lbl").textContent = lbl;
    $("#handle-info").textContent = "km " + p.km.toFixed(0)
      + " · " + (RI.total / 1000 - p.km).toFixed(0) + " to go";
  }

  /* ---------------- next ahead ---------------- */
  const AHEAD = [
    ["Tent pitch", (p) => p.c === "camping" && PLAUSIBLE_TENT.indexOf(p.t) >= 0
      && APPROACHABLE.indexOf(p.a) >= 0],
    ["Drinking water", (p) => p.c === "water" && DRINKABLE.indexOf(p.w) >= 0],
    ["Food", (p) => p.c === "food"],
    ["Bike shop", (p) => p.c === "bike"],
    ["Pharmacy", (p) => p.c === "health" && p.st === "amenity=pharmacy"],
    ["Cash", (p) => p.c === "money" && D.confirmed_cash.indexOf(p.m) >= 0],
    ["Ferry", (p) => p.c === "ferry"],
    ["Obstacle", (p) => p.c === "obstacle" && p.o <= 30],
    ["Rail station", (p) => p.c === "rail"]
  ];
  function nextAhead(km, test, offCap) {
    let best = null;
    for (let i = 0; i < D.pois.length; i++) {
      const p = D.pois[i];
      if (p.k < km) continue;
      if (p.o > (offCap || maxOff)) continue;
      if (!test(p)) continue;
      if (!best || p.k < best.k) best = p;
      if (best && p.k > best.k + 200) break;
    }
    return best;
  }

  /* ---------------- Release E: field readiness ----------------
     Four small tools share the existing position and POI data without
     changing their ownership rules:
       - Along route / Nearby keeps route and straight-line distance distinct.
       - Water outlook finds long gaps between mapped drinkable sources.
       - Ferry readiness turns one local planning target into a required pace.
       - Curated coastal stops are explicit off-route options with official
         source links, not injected OSM features or claims of live availability.
     ------------------------------------------------------------------ */
  const WATER_GAP_KM = 25;
  const FERRY_KEY = "routeboard:ferryPlan";
  const FERRY_VERSION = 1;
  const FERRY_DEFAULT = { v: FERRY_VERSION, departure: "2026-08-18T16:30", pace: 100 };
  const FERRY_OFFICIAL_CHECKIN_MIN = 60;
  const FERRY_PLANNING_BUFFER_MIN = 90;
  const FERRY_CHECKIN_URL = "https://help.irishferries.com/en/support/solutions/articles/80001073041-check-in-times";
  const ferrySlot = makeStorageSlot(FERRY_KEY, FERRY_VERSION);
  let ferryPlan = Object.assign({}, FERRY_DEFAULT);
  let ferryPlanSource = "default"; // default | saved | fallback | memory
  let waterGaps = [];

  const COASTAL_STOPS = [
    {
      id: "fermanville", kind: "Quiet campsite", name: "Camping de la Plage, Fermanville",
      y: 49.6916012, x: -1.4383048,
      note: "A quiet nature campsite about 400 m from the sea; the official listing emphasises no entertainment or bustle.",
      url: "https://www.encotentin.fr/campings/camping-de-la-plage/"
    },
    {
      id: "barfleur", kind: "Seaside campsite", name: "Camping municipal La Blanche Nef, Barfleur",
      y: 49.6759008, x: -1.2669477,
      note: "Direct beach access and Barfleur about 500 m away. The official tourism page asks visitors to contact the site directly.",
      url: "https://www.encotentin.fr/campings/camping-municipal-de-barfleur-la-blanche-nef/"
    },
    {
      id: "collignon", kind: "Final-day swim", name: "Collignon beach",
      y: 49.6566161, x: -1.5699583,
      note: "A swimming stop close to the ferry terminal; supervised during published daytime hours in July and August.",
      url: "https://www.encotentin.fr/loisirs/plage-de-collignon-a-tourlaville/"
    },
    {
      id: "jonville", kind: "Swimming option", name: "Jonville beach",
      y: 49.6102253, x: -1.2425205,
      note: "A broad east-coast beach option if there is enough buffer for a longer detour beyond Cherbourg.",
      url: "https://www.encotentin.fr/loisirs/plage-de-jonville/"
    }
  ];

  function showPoi(p) {
    map.setView([p.y, p.x], Math.max(map.getZoom(), 15));
    L.popup({ maxWidth: 300, autoPanPadding: [18, 70] })
      .setLatLng([p.y, p.x]).setContent(popup(p)).openOn(map);
    closeSheet();
  }

  function nearbyEntries() {
    if (!me) return [];
    return AHEAD.filter((entry) => entry[0] !== "Obstacle").map(([label, test]) => {
      let best = null, dist = Infinity;
      D.pois.forEach((p) => {
        if (!test(p)) return;
        const d = hav(me, [p.y, p.x]);
        if (d <= nearbyRadius && d < dist) { best = p; dist = d; }
      });
      return best ? { label: label, poi: best, metres: dist } : null;
    }).filter(Boolean).sort((a, b) => a.metres - b.metres);
  }

  function renderNearby() {
    const list = document.getElementById("nearby-list");
    const empty = document.getElementById("nearby-empty");
    if (!list || !empty) return;
    list.innerHTML = "";
    if (!me) {
      empty.hidden = false;
      empty.textContent = "Set a GPS or manual position to search nearby.";
      return;
    }
    const rows = nearbyEntries();
    empty.hidden = rows.length > 0;
    if (!rows.length) {
      empty.textContent = "No practical service of these types is mapped within "
        + (nearbyRadius / 1000) + " km. Try a wider radius.";
      return;
    }
    rows.forEach((row) => {
      const p = row.poi;
      const li = document.createElement("li");
      const name = p.n && p.n !== row.label ? " · " + p.n : "";
      li.innerHTML = '<button type="button"><span>' + esc(row.label + name) + "</span>"
        + '<span class="r num">' + (row.metres / 1000).toFixed(1) + " km"
        + '<br><span class="muted">straight line · route km ' + p.k.toFixed(1)
        + "</span></span></button>";
      li.querySelector("button").onclick = () => showPoi(p);
      list.appendChild(li);
    });
  }

  function buildWaterGaps() {
    const src = D.pois.filter((p) => p.c === "water" && DRINKABLE.indexOf(p.w) >= 0
      && p.o <= maxOff).map((p) => p.k).sort((a, b) => a - b);
    // Several OSM features can describe the same physical source. Treat
    // points within 50 m along the route as one source so duplicate tagging
    // cannot hide a real gap.
    const unique = [];
    src.forEach((km) => {
      if (!unique.length || km - unique[unique.length - 1] > 0.05) unique.push(km);
    });
    const gaps = [];
    for (let i = 0; i < unique.length - 1; i++) {
      const length = unique[i + 1] - unique[i];
      if (length > WATER_GAP_KM) gaps.push({ start: unique[i], end: unique[i + 1], length: length });
    }
    return gaps;
  }

  function waterOutlookState() {
    const havePos = !!(me && me.proj);
    const km = havePos ? me.proj.km : 0;
    const inside = waterGaps.find((g) => km > g.start && km < g.end);
    if (inside) return { phase: "inside", km: km, gap: inside,
      remaining: inside.end - km, havePosition: havePos };
    const next = waterGaps.find((g) => g.start >= km);
    if (!next) return { phase: "clear", km: km, gap: null, remaining: 0, havePosition: havePos };
    return { phase: next.start - km <= 25 ? "approach" : "future", km: km, gap: next,
      remaining: next.start - km, havePosition: havePos };
  }

  function renderWaterOutlook() {
    waterGaps = buildWaterGaps();
    const el = document.getElementById("water-outlook");
    if (!el) return;
    const st = waterOutlookState();
    let main, meta, tone;
    if (st.phase === "inside") {
      main = "Water gap: " + st.remaining.toFixed(1) + " km to the next mapped drinking water";
      meta = "This " + st.gap.length.toFixed(1) + " km stretch runs from route km "
        + st.gap.start.toFixed(1) + " to " + st.gap.end.toFixed(1) + ".";
      tone = "urgent";
    } else if (st.phase === "approach") {
      main = "Long water gap starts in " + st.remaining.toFixed(1) + " km";
      meta = "The mapped drinking-water point near km " + st.gap.start.toFixed(1)
        + " is followed by " + st.gap.length.toFixed(1) + " km with no further confirmed source.";
      tone = "caution";
    } else if (st.phase === "future") {
      main = "Next water gap over 25 km starts in " + st.remaining.toFixed(1) + " km";
      meta = "It runs " + st.gap.length.toFixed(1) + " km, from route km "
        + st.gap.start.toFixed(1) + " to " + st.gap.end.toFixed(1) + ".";
      tone = "good";
    } else {
      main = "No mapped drinking-water gap over 25 km remains ahead";
      meta = "This is based on confirmed potable points within " + maxOff
        + " m of the route.";
      tone = "good";
    }
    if (!st.havePosition) meta += " Calculated from the route start until you set a position.";
    meta += " Map data is a snapshot, not a guarantee that a source works or is accessible.";
    el.innerHTML = '<p class="field-status" data-tone="' + tone + '"><strong>'
      + esc(main) + '</strong></p><p class="field-meta">' + esc(meta) + "</p>";
  }

  function validFerryPlan(value) {
    if (!(value && typeof value === "object" && !Array.isArray(value)
      && value.v === FERRY_VERSION
      && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value.departure)
      && Number.isFinite(+value.pace) && +value.pace >= 30 && +value.pace <= 250)) return false;
    const m = value.departure.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/);
    const y = +m[1], month = +m[2], day = +m[3], hour = +m[4], minute = +m[5];
    const calendar = new Date(Date.UTC(y, month - 1, day));
    return month >= 1 && month <= 12 && hour <= 23 && minute <= 59
      && calendar.getUTCFullYear() === y && calendar.getUTCMonth() === month - 1
      && calendar.getUTCDate() === day;
  }

  function loadFerryPlan() {
    const raw = ferrySlot.read();
    if (raw === undefined) { ferryPlanSource = "fallback"; return Object.assign({}, FERRY_DEFAULT); }
    if (raw === null) { ferryPlanSource = "default"; return Object.assign({}, FERRY_DEFAULT); }
    try {
      const parsed = JSON.parse(raw);
      if (validFerryPlan(parsed)) {
        ferryPlanSource = "saved";
        return { v: FERRY_VERSION, departure: parsed.departure, pace: +parsed.pace };
      }
    } catch (e) { /* safe fallback below */ }
    ferryPlanSource = "fallback";
    return Object.assign({}, FERRY_DEFAULT);
  }

  function ferryDeparture(plan) {
    // The trip target is in Normandy during summer time (UTC+02:00). Keeping
    // the offset explicit prevents a rider's device time zone from shifting
    // the target while travelling.
    const d = new Date(plan.departure + ":00+02:00");
    return Number.isFinite(d.getTime()) ? d : null;
  }

  function ferryClock(d) {
    try {
      return new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Paris", weekday: "short",
        day: "numeric", month: "short", hour: "2-digit", minute: "2-digit",
        hourCycle: "h23" }).format(d);
    } catch (e) { return d.toISOString().slice(0, 16).replace("T", " "); }
  }

  function ferryStateSnapshot() {
    const dep = ferryDeparture(ferryPlan);
    const km = me && me.proj ? me.proj.km : 0;
    const remainingKm = Math.max(0, RI.total / 1000 - km);
    if (!dep) return { valid: false, source: ferryPlanSource };
    const planning = new Date(dep.getTime() - FERRY_PLANNING_BUFFER_MIN * 60000);
    const official = new Date(dep.getTime() - FERRY_OFFICIAL_CHECKIN_MIN * 60000);
    const msLeft = planning.getTime() - Date.now();
    const ridingDays = msLeft > 0 ? Math.max(1, Math.ceil(msLeft / 86400000)) : 0;
    const required = ridingDays ? remainingKm / ridingDays : Infinity;
    let tone = "urgent", label = "Planning target has passed";
    if (ridingDays && required <= ferryPlan.pace) { tone = "good"; label = "On schedule at your chosen pace"; }
    else if (ridingDays && required <= ferryPlan.pace * 1.2) { tone = "caution"; label = "Tight against your chosen pace"; }
    else if (ridingDays) { label = "More distance per day is needed"; }
    return {
      valid: true, source: ferryPlanSource, departure: dep.toISOString(),
      planningTarget: planning.toISOString(), officialCheckIn: official.toISOString(),
      remainingKm: +remainingKm.toFixed(1), ridingDays: ridingDays,
      requiredKmPerDay: Number.isFinite(required) ? +required.toFixed(1) : null,
      comfortableKmPerDay: ferryPlan.pace, tone: tone, label: label,
      positionSource: me && me.proj ? "position" : "route-start"
    };
  }

  function renderFerryStatus() {
    const el = document.getElementById("ferry-status");
    if (!el) return;
    const st = ferryStateSnapshot();
    if (!st.valid) { el.textContent = "The saved planning target is invalid."; return; }
    const dep = ferryDeparture(ferryPlan);
    const planning = new Date(dep.getTime() - FERRY_PLANNING_BUFFER_MIN * 60000);
    const official = new Date(dep.getTime() - FERRY_OFFICIAL_CHECKIN_MIN * 60000);
    const required = st.requiredKmPerDay == null ? "—" : st.requiredKmPerDay.toFixed(1);
    let meta = st.remainingKm.toFixed(1) + " km remain";
    if (st.positionSource === "route-start") meta += " from the route start (set a position for a live figure)";
    meta += ". " + st.ridingDays + " calendar riding day" + (st.ridingDays === 1 ? "" : "s")
      + " including today · " + required + " km/day required · "
      + st.comfortableKmPerDay + " km/day chosen.";
    el.innerHTML = '<p class="field-status" data-tone="' + st.tone + '"><strong>'
      + esc(st.label) + "</strong></p>"
      + '<p class="field-meta">Departure ' + esc(ferryClock(dep))
      + " (Cherbourg local). Official cyclist check-in deadline: " + esc(ferryClock(official))
      + ". Planning target: " + esc(ferryClock(planning)) + " (90-minute buffer).</p>"
      + '<p class="field-meta"><a class="field-link" href="' + FERRY_CHECKIN_URL
      + '" target="_blank" rel="noopener noreferrer">Official check-in guidance</a></p>'
      + '<p class="field-meta">' + esc(meta) + "</p>";
  }

  function syncFerryInputs() {
    const parts = ferryPlan.departure.split("T");
    document.getElementById("ferry-date").value = parts[0] || "";
    document.getElementById("ferry-time").value = parts[1] || "";
    document.getElementById("ferry-pace").value = String(ferryPlan.pace);
  }

  function saveFerryInputs(useDefault) {
    const note = document.getElementById("ferry-save-note");
    let candidate;
    if (useDefault) candidate = Object.assign({}, FERRY_DEFAULT);
    else candidate = {
      v: FERRY_VERSION,
      departure: document.getElementById("ferry-date").value + "T"
        + document.getElementById("ferry-time").value,
      pace: +document.getElementById("ferry-pace").value
    };
    if (!validFerryPlan(candidate) || !ferryDeparture(candidate)) {
      note.textContent = "Enter a valid date, time and a daily distance between 30 and 250 km.";
      return;
    }
    ferryPlan = candidate;
    if (ferrySlot.write(candidate)) { ferryPlanSource = "saved"; note.textContent = "Plan saved on this device."; }
    else { ferryPlanSource = "memory"; note.textContent = "Plan applied for this session; the browser could not save it."; }
    syncFerryInputs();
    renderFerryStatus();
  }

  function renderCoastalStops() {
    const el = document.getElementById("coastal-stops");
    if (!el) return;
    el.innerHTML = "";
    COASTAL_STOPS.forEach((stop) => {
      const route = RI.project(stop.y, stop.x, RI.total / 1000, 60);
      const fromMe = me ? hav(me, [stop.y, stop.x]) / 1000 : null;
      const routeOff = route ? route.off / 1000 : null;
      const article = document.createElement("article");
      article.className = "coastal-stop";
      article.innerHTML = "<h4>" + esc(stop.kind + " · " + stop.name) + "</h4>"
        + "<p>" + esc(stop.note) + "</p>"
        + '<p class="field-meta">' + (fromMe == null ? "" : fromMe.toFixed(1) + " km from your position · ")
        + (routeOff == null ? "" : routeOff.toFixed(1) + " km straight-line from the planned route") + "</p>"
        + '<div class="coastal-actions"><button type="button">Show on map</button>'
        + '<a href="https://maps.apple.com/?ll=' + stop.y + "," + stop.x
        + '" target="_blank" rel="noopener noreferrer">Apple Maps</a>'
        + '<a href="' + esc(stop.url) + '" target="_blank" rel="noopener noreferrer">Official info</a></div>';
      article.querySelector("button").onclick = () => {
        map.setView([stop.y, stop.x], 14);
        L.popup({ maxWidth: 300 }).setLatLng([stop.y, stop.x])
          .setContent("<b>" + esc(stop.name) + "</b><br>" + esc(stop.note)).openOn(map);
        closeSheet();
      };
      el.appendChild(article);
    });
  }

  function setFieldView(next) {
    fieldView = next === "nearby" ? "nearby" : "route";
    document.getElementById("route-view").hidden = fieldView !== "route";
    document.getElementById("nearby-view").hidden = fieldView !== "nearby";
    document.getElementById("mode-route").setAttribute("aria-pressed", String(fieldView === "route"));
    document.getElementById("mode-nearby").setAttribute("aria-pressed", String(fieldView === "nearby"));
    renderNearby();
  }

  function fieldStateSnapshot() {
    const water = waterOutlookState();
    return {
      view: fieldView, nearbyRadiusM: nearbyRadius,
      nearbyResults: nearbyEntries().length,
      waterGapThresholdKm: WATER_GAP_KM, waterGapCount: waterGaps.length,
      waterLargestGapKm: waterGaps.length
        ? +Math.max.apply(null, waterGaps.map((g) => g.length)).toFixed(3) : null,
      waterPhase: water.phase,
      waterGap: water.gap ? { start: +water.gap.start.toFixed(3), end: +water.gap.end.toFixed(3),
        length: +water.gap.length.toFixed(3) } : null,
      ferry: ferryStateSnapshot(), ferryPlanSchemaVersion: FERRY_VERSION,
      ferryPlanStorageError: ferrySlot.error,
      coastalStops: COASTAL_STOPS.map((s) => s.id)
    };
  }

  function initFieldReadiness() {
    ferryPlan = loadFerryPlan();
    syncFerryInputs();
    document.getElementById("mode-route").addEventListener("click", () => setFieldView("route"));
    document.getElementById("mode-nearby").addEventListener("click", () => setFieldView("nearby"));
    document.getElementById("nearby-radius").addEventListener("change", (e) => {
      nearbyRadius = +e.target.value;
      renderNearby();
    });
    document.getElementById("ferry-save").addEventListener("click", () => saveFerryInputs(false));
    document.getElementById("ferry-reset").addEventListener("click", () => saveFerryInputs(true));
    waterGaps = buildWaterGaps();
    setFieldView("route");
    renderCoastalStops();
  }

  function renderNext() {
    // Calculations are unchanged: with no position we still measure from km 0.
    // What changes is that we now SAY so. Previously the panel printed
    // "Food 0.1 km" while the position read "Position not set" -- distances
    // from Greussenheim presented as if they were distances from the rider.
    const havePos = !!(me && me.proj);
    const km = havePos ? me.proj.km : 0;
    const q1 = $("#pos-qual"), q2 = $("#ahead-qual");
    if (q1) q1.hidden = havePos;
    if (q2) q2.hidden = havePos;
    const ul = $("#ahead"); ul.innerHTML = "";
    const list = $("#next-list"); list.innerHTML = "";
    AHEAD.forEach(([label, test], idx) => {
      const cap = label === "Obstacle" ? 30 : maxOff;
      const p = nextAhead(km, test, cap);
      const line = document.createElement("li");
      if (p) {
        const d = (p.k - km);
        line.innerHTML = '<button type="button"><span>' + esc(label) + "</span>"
          + '<span class="r num">' + d.toFixed(1) + " km"
          + (p.o > 200 ? ' · <span class="muted">' + p.o + " m off</span>" : "")
          + "</span></button>";
        line.querySelector("button").onclick = () => {
          map.setView([p.y, p.x], 15);
          closeSheet();
        };
      } else {
        line.innerHTML = "<span>" + esc(label) + '</span><span class="r muted">none ahead</span>';
      }
      if (idx < 4) ul.appendChild(line.cloneNode(true));
      list.appendChild(line);
    });
    // rebind cloned nodes in the compact list
    $$("#ahead button").forEach((b, i) => {
      const [label, test] = AHEAD[i];
      const cap = label === "Obstacle" ? 30 : maxOff;
      const p = nextAhead(km, test, cap);
      if (p) b.onclick = () => { map.setView([p.y, p.x], 15); closeSheet(); };
    });
    const rem = document.createElement("li");
    rem.innerHTML = '<span class="muted">To Cherbourg</span><span class="r num">'
      + (RI.total / 1000 - km).toFixed(0) + " km</span>";
    ul.appendChild(rem);
    renderNearby();
    renderWaterOutlook();
    renderFerryStatus();
    renderCoastalStops();
  }

  /* ---------------- elevation profile ---------------- */
  let profCache = null;
  function profileSeries(w) {
    const N = Math.min(1400, Math.max(500, Math.round(w)));
    const step = RI.total / (N - 1);
    const xs = new Float64Array(N), ys = new Float64Array(N);
    let j = 0;
    for (let i = 0; i < N; i++) {
      const m = i * step;
      while (j < RI.cum.length - 1 && RI.cum[j + 1] < m) j++;
      xs[i] = m; ys[i] = ELES[Math.min(j, ELES.length - 1)];
    }
    return { xs, ys, N };
  }
  function initProfile() {
    const strip = $("#strip");
    const at = (clientX) => {
      const r = strip.getBoundingClientRect();
      const f = Math.max(0, Math.min(1, (clientX - r.left) / r.width));
      return f * RI.total;
    };
    const move = (clientX, commit) => {
      const m = at(clientX);
      showProfAt(m);
      const r = strip.getBoundingClientRect();
      $("#cursor").style.left = (clientX - r.left) + "px";
      $("#cursor").style.opacity = "1";
      if (commit) setProfPin(m, "profile");
    };
    strip.addEventListener("mousemove", (e) => move(e.clientX, false));
    strip.addEventListener("mouseleave", restoreProfDisplay);
    strip.addEventListener("click", (e) => move(e.clientX, true));
    strip.addEventListener("touchstart", (e) => move(e.touches[0].clientX, false), { passive: true });
    strip.addEventListener("touchmove", (e) => { e.preventDefault(); move(e.touches[0].clientX, false); },
      { passive: false });
    strip.addEventListener("touchend", (e) => move(e.changedTouches[0].clientX, true));
    strip.tabIndex = 0;
    strip.addEventListener("keydown", (e) => {
      const stepM = e.shiftKey ? 10000 : 1000;
      let m = profPin != null ? profPin : 0;
      if (e.key === "ArrowRight") m += stepM;
      else if (e.key === "ArrowLeft") m -= stepM;
      else return;
      e.preventDefault();
      setProfPin(Math.max(0, Math.min(RI.total, m)), "profile");
    });
    $("#prof-show").addEventListener("click", () => {
      if (profPin == null) return;
      const p = RI.at(profPin);
      map.setView([p.lat, p.lon], Math.max(map.getZoom(), 13));
      closeSheet();
    });
    $("#prof-clear").addEventListener("click", clearProfPin);
    window.addEventListener("resize", () => { drawProfile(); map.invalidateSize(); syncSheet(); });
    const asc = Math.round(ascentOf(ELES));
    $("#prof-note").textContent =
      "Ascent ≈ " + asc.toLocaleString("en") + " m, from all " + RI.pts.length
      + " GPX points. Elevation is treated as piecewise-linear in distance and "
      + "integrated over ±" + SMOOTH_WIN + " m of route (a true distance-weighted "
      + "average, not a per-point average). Unsmoothed the same data totals "
      + Math.round(ascentOf(ELE)).toLocaleString("en")
      + " m; that figure is dominated by GPS-grade noise. Drag to inspect, tap to pin.";
    diag.ascentSmoothed = asc;
    diag.ascentRaw = Math.round(ascentOf(ELE));
  }
  /* Leaving the strip without a pin should not leave a stray marker on the
     map or a stale readout behind; leaving it WITH a pin should snap the
     display back to the pin rather than sticking wherever the pointer last
     was. */
  function restoreProfDisplay() {
    const strip = $("#strip");
    if (profPin != null) {
      showProfAt(profPin);
      const r = strip.getBoundingClientRect();
      $("#cursor").style.left = (profPin / RI.total * r.width) + "px";
      $("#cursor").style.opacity = "1";
    } else {
      if (profMarker) { map.removeLayer(profMarker); profMarker = null; }
      $("#prof-read").textContent = "—";
      $("#cursor").style.opacity = "0";
    }
  }
  function showProfAt(m) {
    const p = RI.at(m);
    const i = p.i;
    $("#prof-read").textContent = "km " + (m / 1000).toFixed(1) + " · "
      + Math.round(ELES[Math.min(i, ELES.length - 1)]) + " m";
    if (!profMarker) {
      profMarker = L.circleMarker([p.lat, p.lon], { radius: 8, color: "#fff", weight: 3,
        fillColor: "#D2481B", fillOpacity: 1, interactive: false }).addTo(map);
    } else profMarker.setLatLng([p.lat, p.lon]);
  }
  function setProfPin(m, src) {
    profPin = m;
    showProfAt(m);
    $("#prof-show").disabled = false;
    $("#prof-clear").disabled = false;
    drawProfile();
    if (src === "map") showTab("profile");
  }
  function clearProfPin() {
    profPin = null;
    if (profMarker) { map.removeLayer(profMarker); profMarker = null; }
    $("#prof-show").disabled = true;
    $("#prof-clear").disabled = true;
    $("#cursor").style.opacity = "0";
    $("#prof-read").textContent = "—";
    drawProfile();
  }
  /* Resolve a CSS custom property for canvas painting. A <canvas> gets no
     cascade, so every colour it draws has to be read out of the stylesheet
     explicitly at paint time -- and re-read on each repaint, which is what
     makes a theme change actually reach the profile. */
  function token(name, fallback) {
    try {
      const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
      return v || fallback;
    } catch (e) { return fallback; }
  }
  function drawProfile() {
    const cv = $("#cv"), w = cv.clientWidth, h = cv.clientHeight;
    if (!w || !h) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    cv.width = w * dpr; cv.height = h * dpr;
    const ctx = cv.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    if (!profCache || profCache.w !== w) profCache = Object.assign(profileSeries(w), { w });
    const { xs, ys, N } = profCache;
    let mn = Infinity, mx = -Infinity;
    for (let i = 0; i < N; i++) { if (ys[i] < mn) mn = ys[i]; if (ys[i] > mx) mx = ys[i]; }
    const top = 14, axis = h - 24;
    const X = (m) => m / RI.total * w;
    const Y = (v) => axis - (v - mn) / ((mx - mn) || 1) * (axis - top);
    ctx.beginPath(); ctx.moveTo(0, axis);
    for (let i = 0; i < N; i++) ctx.lineTo(X(xs[i]), Y(ys[i]));
    ctx.lineTo(w, axis); ctx.closePath();
    ctx.fillStyle = token("--prof-fill", "rgba(42,113,72,.16)"); ctx.fill();
    ctx.beginPath();
    for (let i = 0; i < N; i++) { const x = X(xs[i]), y = Y(ys[i]); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); }
    ctx.strokeStyle = token("--prof-line", "#2A7148"); ctx.lineWidth = 1.3; ctx.stroke();
    ctx.strokeStyle = token("--rule", "#BFC9BC"); ctx.beginPath();
    ctx.moveTo(0, axis + .5); ctx.lineTo(w, axis + .5); ctx.stroke();
    if (me && me.proj) {
      const x = X(me.proj.m);
      // Decision, made explicitly and asserted in the suite: the profile
      // cursors use the THEME tokens, not the map marker's fixed values.
      // The strip is app chrome drawn on a themed field, so at the light
      // values it would sit near-invisibly on the dark ground; the map
      // marker keeps its fixed value because it is drawn over basemap tiles
      // that stay light in both themes. Hue is identical either way, so
      // blue still means GPS and purple still means manual.
      ctx.strokeStyle = posSource === "manual"
        ? token("--pin", "#7A3FA0") : token("--gps", "#1462A8");
      ctx.lineWidth = 2; ctx.beginPath(); ctx.moveTo(x, top - 6); ctx.lineTo(x, axis + 6); ctx.stroke();
    }
    if (profPin != null) {
      const x = X(profPin);
      ctx.strokeStyle = token("--route", "#D2481B"); ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(x, top - 6); ctx.lineTo(x, axis + 6); ctx.stroke();
    }
    ctx.fillStyle = token("--ink60", "#4E5A54"); ctx.font = "10px ui-monospace,Menlo,monospace";
    for (let k = 0; k <= RI.total / 1000; k += 200) {
      const x = X(k * 1000);
      ctx.fillRect(x, axis + 2, 1, 4);
      ctx.fillText(String(k), Math.min(x + 3, w - 26), h - 6);
    }
    ctx.fillText(Math.round(mx) + " m", 4, top + 2);
  }

  /* ---------------- legend ----------------
     iPhone has no hover, so the tooltips above cannot be the only explanation.
     Every swatch here is produced by styleSwatch() -> markerStyle(), the same
     function the map uses, so the legend cannot describe a style that is not
     actually drawn. */
  const LEGEND_TOOLS = [
    ["◎", "Location", "Find, then recentre on your position. Tap again while tracking to recentre — it does not stop tracking."],
    ["⊕", "Set position", "Drop your position at the map centre when GPS is unavailable."],
    ["⤢", "Whole route", "Zoom out to the full Greußenheim → Cherbourg route."],
    ["▤", "Basemap", "Choose the background map, or turn it off when offline."],
    ["■", "Stop GPS", "In the position panel above — the only control that stops tracking. Your last fix is kept."]
  ];
  const LEGEND_MARKERS = [
    ["Campsites", [
      { c: "camping", t: "tent_confirmed", a: "open" },
      { c: "camping", t: "tent_simple",    a: "open" },
      { c: "camping", t: "tent_probable",  a: "not_stated" },
      { c: "camping", t: "tent_no",        a: "open" },
      { c: "camping", t: "caravan_only",   a: "open" },
      { c: "camping", t: "tent_confirmed", a: "permission" },
      { c: "camping", t: "tent_confirmed", a: "closed" }
    ]],
    ["Water", [
      { c: "water", w: "confirmed" },
      { c: "water", w: "tap_potable" },
      { c: "water", w: "spring_potable" },
      { c: "water", w: "tap_unknown" },
      { c: "water", w: "point_uncertain" },
      { c: "water", w: "cemetery_unverified" },
      { c: "water", w: "not_potable" }
    ]]
  ];

  function initLegend() {
    const el = $("#legend");
    if (!el) return;
    let h = "<h4>Toolbar</h4><ul>";
    LEGEND_TOOLS.forEach(([glyph, name, what]) => {
      h += '<li><span class="gl" aria-hidden="true">' + glyph + "</span>"
        + '<span class="tx"><b>' + esc(name) + "</b> <span>" + esc(what) + "</span></span></li>";
    });
    h += "</ul>";
    LEGEND_MARKERS.forEach(([title, samples]) => {
      h += "<h4>" + esc(title) + "</h4><ul>";
      samples.forEach((sample) => {
        const st = markerStyle(sample);
        const label = st.availLabel || st.clsLabel || "Other";
        const sub = st.availLabel && st.clsLabel ? st.clsLabel : "";
        h += '<li><span class="sw">' + styleSwatch(sample, 26) + "</span>"
          + '<span class="tx"><b>' + esc(label) + "</b>"
          + (sub ? ' <span>(' + esc(sub) + ")</span>" : "") + "</span></li>";
      });
      h += "</ul>";
    });
    h += '<p class="note">These marks show what OpenStreetMap <b>records</b>, not what is '
      + "open today. A confirmed pitch can still be full, shut or gone — phone ahead. "
      + "Permission-required sites are drawn but are excluded from “Next tent pitch”.</p>";
    el.innerHTML = h;
  }

  /* ---------------- info + diagnostics ---------------- */
  function initInfo() {
    const p = D.provenance || {};
    const s = D.summary || {};
    const stamps = Object.values(p.osm_snapshot || {}).filter(Boolean).sort();
    const dl = document.createElement("dl");
    const add = (k, v) => {
      const dt = document.createElement("dt"); dt.textContent = k;
      const dd = document.createElement("dd"); dd.innerHTML = v;
      dl.appendChild(dt); dl.appendChild(dd);
    };
    add("OpenStreetMap snapshot", stamps.length
      ? esc(stamps[0].slice(0, 10)) + " to " + esc(stamps[stamps.length - 1].slice(0, 10))
        + " (" + stamps.length + " corridor queries)"
      : "unknown");
    add("Bundle generated", esc((p.data_generated || "").slice(0, 19).replace("T", " ")));
    add("Route", RI.pts.length.toLocaleString("en") + " points, "
      + (RI.total / 1000).toFixed(3) + " km");
    add("Route file SHA-256", '<span class="num">' + esc(String(p.gpx_sha256 || "").slice(0, 24)) + "…</span>");
    add("Route origin", esc(p.gpx_origin || "UNRESOLVED")
      + (p.gpx_origin_note ? '<div class="note">' + esc(p.gpx_origin_note) + "</div>" : ""));
    add("Features", (s.features_kept || D.pois.length).toLocaleString("en"));
    add("Distance from route", esc(D.corridor.off_m_is));
    add("Licence", esc(D.attribution || "© OpenStreetMap contributors, ODbL 1.0"));
    add("Freshness", "OSM data is a snapshot. Opening hours, prices and whether a "
      + "campsite is trading can be wrong. Phone before relying on anything.");
    $("#info").appendChild(dl);
    $("#diag").addEventListener("click", () => {
      const rep = buildDiag();
      const out = $("#diagout");
      out.hidden = false; out.textContent = rep;
      const done = () => { $("#diag").textContent = "Copied to clipboard"; };
      if (navigator.clipboard) navigator.clipboard.writeText(rep).then(done, () => {});
      out.focus();
    });
  }
  function buildDiag() {
    const nav = navigator;
    const o = {
      when: new Date().toISOString(),
      build: body.dataset.build, base: BASE, standaloneFile: STANDALONE_FILE,
      href: location.href.slice(0, 120),
      secureContext: window.isSecureContext,
      displayMode: ["standalone", "minimal-ui", "fullscreen", "browser"]
        .find((m) => matchMedia("(display-mode:" + m + ")").matches) || "unknown",
      standaloneiOS: !!nav.standalone,
      ua: nav.userAgent.slice(0, 150),
      viewport: innerWidth + "x" + innerHeight + " dpr" + (devicePixelRatio || 1),
      orientation: (screen.orientation || {}).type || "n/a",
      online: nav.onLine,
      geolocationAPI: "geolocation" in nav,
      serviceWorkerAPI: "serviceWorker" in nav,
      swController: !!(nav.serviceWorker && nav.serviceWorker.controller),
      caches: typeof caches !== "undefined",
      routePoints: RI.pts.length, routeKm: +(RI.total / 1000).toFixed(3),
      distanceSource: RI.cumSource,
      pois: D.pois.length,
      basemap: diag.basemap, tilesLoaded: tileOK,
      basemapId: currentBasemapId,
      basemapPreference: basemapPreference,
      basemapPreferenceSource: basemapPreferenceSource,
      basemapPreferenceSchemaVersion: BASEMAP_VERSION,
      basemapPreferenceStorageError: basemapSlot.error,
      basemapFallback: diag.basemapFallback || null,
      basemapError: diag.basemapError || null,
      // ---- category preferences ---------------------------------------
      // enabledCategories: the set actually in effect right now. source
      // says how it got there: "default" (nothing saved / first use),
      // "saved" (valid stored selection, possibly empty on purpose), or
      // "fallback" (stored data existed but was unusable -- malformed
      // JSON, wrong schema version, wrong value types, or only unknown
      // identifiers -- so camping+water was substituted). storageError is
      // a non-sensitive classification of the last storage failure, if
      // any; it does not include any stored content.
      enabledCategories: CATORDER.filter((c) => enabled.has(c)),
      categoryPrefsSource: catPrefsSource,
      categoryPrefsSchemaVersion: CAT_PREFS_VERSION,
      categoryPrefsStorageError: catPrefsStorageError,
      ascentSmoothed: diag.ascentSmoothed, ascentRaw: diag.ascentRaw,
      // ---- position diagnostics -------------------------------------
      // positionSource and gpsLifecycle are the two REAL, independent fields
      // -- see the comment above their declaration for why a single combined
      // scalar cannot represent "a manual/held position is active while GPS
      // is separately acquiring or has just failed" without losing one fact
      // or the other. locState is kept as a derived, read-only alias for
      // anything expecting the old combined six-value vocabulary; it can
      // never disagree with the two real fields because nothing assigns it
      // directly -- see derivedPositionState().
      positionSource: posSource, gpsLifecycle: gpsLifecycle,
      locState: derivedPositionState(),
      gpsWatchActive: watchId != null,
      // activePositionAccuracy: the accuracy of the position CURRENTLY on the
      // map -- non-null for "gps" (live) and "held" (retained fix, same
      // number as when it was live), always null for "manual" (an arbitrary
      // map point has no GPS error radius) and for unset (no usable fix yet).
      // lastGpsFixAccuracy is sticky history: the accuracy of the most recent
      // successful fix THIS SESSION, and is never cleared by Stop, a manual
      // override or an error -- only overwritten by the next real fix. In
      // "gps"/"held" the two numbers are equal; they answer different
      // questions ("how good is what's on screen right now" vs. "how good
      // was the last real GPS reading we ever got").
      activePositionAccuracy: (posSource === "gps" || posSource === "held")
        ? (meAcc == null ? null : Math.round(meAcc)) : null,
      lastGpsFixAccuracy: lastGpsFixAccuracy,
      lastGpsFixTime: lastGpsFixTime,
      // currentGeoError: non-null only while a failure is presently relevant
      // -- cleared by any successful fix (onFix) or by the user taking
      // explicit control (setManual). null whenever gpsLifecycle is not
      // "error" AND no manual/held fallback is showing a stale failure.
      currentGeoError: currentGeoError,
      // lastGeoError persists across a successful restart on purpose (it is
      // explicitly namespaced "last", i.e. history) -- only currentGeoError
      // clearing signals that the immediate problem is resolved.
      lastGeoError: lastGeoError,
      // ---- ride-follow camera (CP6) ------------------------------------
      // GPS can remain live while followActive is false: a deliberate map
      // pan/zoom pauses only the camera. ◎ resumes. Later follow updates keep
      // zoom stable and bias the visible centre along the planned route.
      followActive: followActive,
      followPausedByUser: followPausedByUser,
      followUpdates: followUpdates,
      lastFollow: lastFollow,
      gpsHeading: lastGpsHeading,
      gpsSpeed: lastGpsSpeed,
      // ---- field readiness (Release E) -------------------------------
      // A detached summary only. Distances retain their stated semantics:
      // route planning is along-route; nearby/coastal figures are straight
      // line. No booking reference or exact public check-in is stored here.
      fieldReadiness: fieldStateSnapshot(),
      // ---- theme (CP5) -------------------------------------------------
      // themePreference is what the rider chose; resolvedTheme is what is
      // actually painted. They differ whenever the preference is "system".
      themePreference: themePreference,
      resolvedTheme: resolvedTheme,
      themePreferenceSource: themePreferenceSource,
      themePreferenceSchemaVersion: THEME_VERSION,
      themePreferenceStorageError: themeSlot.error,
      systemPrefersDark: darkMq ? !!darkMq.matches : null,
      // ---- screen wake lock (CP5) --------------------------------------
      // Four separate facts, deliberately not collapsed: the API exists;
      // the rider wants it; we asked; a real un-released sentinel exists.
      // wakeLockActive is computed from the sentinel itself, never inferred.
      wakeLockSupported: wakeSupported(),
      wakeLockPreference: wakePreference,
      wakeLockPreferenceSource: wakePreferenceSource,
      wakeLockRequested: wakeRequested,
      wakeLockActive: wakeActive(),
      wakeLockInFlight: wakeInFlight,
      wakeLockRequestCount: wakeRequestCount,
      wakeLockLastEvent: wakeLastEvent,
      wakeLockError: wakeError,
      wakeLockPreferenceStorageError: wakeSlot.error,
      // ---- storage durability (CP5) ------------------------------------
      // Browser eviction policy, NOT whether our preferences saved.
      storagePersistenceSupported: storagePersistSupported,
      storagePersistenceRequested: storagePersistRequested,
      storagePersistenceGranted: storagePersistGranted,
      storagePersistenceQueryInFlight: storagePersistQueryInFlight,
      storagePersistenceRequestInFlight: storagePersistInFlight,
      storagePersistenceError: storagePersistError,
      release: RELEASE.name,
      positionKm: me && me.proj ? +me.proj.km.toFixed(3) : null,
      positionOffM: me && me.proj ? Math.round(me.proj.off) : null,
      errors: diag.errors.slice(0, 8)
    };
    return "ROUTE BOARD DIAGNOSTIC\n" + JSON.stringify(o, null, 1);
  }

  /* ---------------- sheet ---------------- */
  const sheet = $("#sheet"), handle = $("#handle");
  function isSheet() { return matchMedia("(max-width:959.98px)").matches; }  // keep in sync with app.css
  function openSheet() {
    if (!isSheet()) return;
    sheet.dataset.open = "1"; handle.setAttribute("aria-expanded", "true");
    requestAnimationFrame(drawProfile);
  }
  function closeSheet() {
    if (!isSheet()) return;
    sheet.dataset.open = "0"; handle.setAttribute("aria-expanded", "false");
  }
  function syncSheet() {
    if (!isSheet()) { sheet.dataset.open = "1"; handle.setAttribute("aria-expanded", "true"); }
    drawProfile();
  }

  /* ---- handle-only pointer drag ------------------------------------
     Dragging never assigns sheet.dataset.open directly -- openSheet()/
     closeSheet() above remain the ONLY place that happens, so the settled
     state can never drift between the tap path and the drag path. Listeners
     are attached to #handle only, never #sheet or #sheetbody, so map
     interaction and content scrolling are untouched. */
  const SHEET_DRAG = {
    MOVE_THRESHOLD: 10,      // px of movement before a press becomes a drag at all
    TOGGLE_FRACTION: 0.35,   // fraction of the open<->closed travel that commits a flip
    // How long a completed/abandoned gesture suppresses the ONE compatibility
    // click that may follow it. Bounded, not indefinite: a browser is not
    // guaranteed to fire that click at all, so a flag that only clears ON a
    // click can swallow every tap forever if one never arrives. This is a
    // deadline, re-checked (never re-armed) against Date.now() at click time
    // -- once it passes, suppression lapses on its own with no timer needed.
    CLICK_SUPPRESS_MS: 400,
    // Enter activates on keydown, while Space activates on keyup and may be
    // held indefinitely. Arm at the event that immediately precedes each
    // native click, then use a bounded deadline as a stale-state fallback.
    // This never relies on click.detail/sourceCapabilities, and the marker
    // is normally consumed synchronously by the resulting native click.
    // 250ms is measured from Enter-down or Space-up -- never Space-down.
    KEYBOARD_CLICK_MS: 250
  };
  let sheetDrag = null;                // null when idle; see onHandlePointerDown for shape
  let sheetSuppressClickUntil = 0;     // 0 or an expired timestamp = no suppression pending
  let sheetKeyboardClickUntil = 0;     // 0 or an expired timestamp = no keyboard click pending

  // Read the sheet's ACTUAL resolved translateY, in px, straight from the
  // computed style -- this is exactly what app.css's calc() produced
  // (including env(safe-area-inset-bottom)), so the drag code never
  // duplicates that formula and can never drift from it.
  function sheetTranslateY() {
    const t = getComputedStyle(sheet).transform;
    if (!t || t === "none") return 0;
    const m = t.match(/matrix\(([^)]+)\)/);
    if (!m) return 0;
    const parts = m[1].split(",").map(Number);
    return parts.length >= 6 ? parts[5] : 0;
  }
  // Measure BOTH the open and closed resolved positions fresh, every time a
  // gesture starts (never cached across gestures, so an orientation change
  // or safe-area change between drags can never leave a stale endpoint).
  // transition is forced off for the instant of measurement, and the
  // open/closed flip needed to read the *other* state is synchronous and
  // reverted before the next paint, so it produces no visible animation and
  // no visible frame -- the same technique sheetPreview()/sheetSettle()
  // already use to suppress the CSS transition during a live drag.
  function sheetEndpoints() {
    const prevTransition = sheet.style.transition;
    sheet.style.transition = "none";
    const original = sheet.dataset.open;
    sheet.dataset.open = "1"; const openY = sheetTranslateY();
    sheet.dataset.open = "0"; const closedY = sheetTranslateY();
    sheet.dataset.open = original;
    sheet.style.transition = prevTransition;
    return { openY, closedY };
  }
  function sheetPreview(px) {
    sheet.style.transition = "none";
    sheet.style.transform = "translateY(" + px + "px)";
  }
  // Flip the authoritative state, then hand control back to the CSS
  // transition one frame later so it animates from wherever the live
  // preview left off to the exact CSS-computed open/closed position --
  // avoids both a mid-gesture jump and a second, un-transitioned snap.
  function sheetSettle(openNow) {
    (openNow ? openSheet : closeSheet)();
    requestAnimationFrame(() => { sheet.style.transition = ""; sheet.style.transform = ""; });
  }
  function onHandlePointerDown(e) {
    if (!isSheet()) return;                                  // desktop sidebar: no drag
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (sheetDrag) return;                                    // an additional pointer: ignore it
    const { openY, closedY } = sheetEndpoints();
    const startOpen = sheet.dataset.open === "1";
    sheetDrag = {
      id: e.pointerId, startX: e.clientX, startY: e.clientY,
      lastX: e.clientX, lastY: e.clientY,
      startOpen, dragging: false, openY, closedY,
      // The drag follows the pointer one-to-one from wherever the sheet
      // ACTUALLY is right now, not from an assumed "0" -- so a gesture that
      // starts mid-transition or on an unusual layout still tracks exactly.
      startTranslateY: startOpen ? openY : closedY
    };
    // Capture immediately, while pointerdown still owns an active pointer.
    // Waiting until the first move is too late on some touch stacks: by then
    // the finger has left the handle and pointerup may never reach it.
    try { handle.setPointerCapture(e.pointerId); } catch (err) {
      /* Synthetic PointerEvents are not active platform pointers and cannot
         be captured. Their tests dispatch the complete sequence to #handle. */
    }
  }
  function onHandlePointerMove(e) {
    if (!sheetDrag || e.pointerId !== sheetDrag.id || sheetDrag.abandoned) return;
    const dx = e.clientX - sheetDrag.startX, dy = e.clientY - sheetDrag.startY;
    sheetDrag.lastX = e.clientX; sheetDrag.lastY = e.clientY;
    if (!sheetDrag.dragging) {
      if (Math.abs(dx) < SHEET_DRAG.MOVE_THRESHOLD && Math.abs(dy) < SHEET_DRAG.MOVE_THRESHOLD) return;
      if (Math.abs(dx) >= Math.abs(dy)) { sheetDrag.abandoned = true; return; }  // predominantly horizontal: not a sheet swipe
      sheetDrag.dragging = true;
    }
    e.preventDefault();
    const lo = Math.min(sheetDrag.openY, sheetDrag.closedY), hi = Math.max(sheetDrag.openY, sheetDrag.closedY);
    sheetPreview(Math.min(hi, Math.max(lo, sheetDrag.startTranslateY + dy)));
  }
  function onHandlePointerUp(e) {
    if (!sheetDrag || e.pointerId !== sheetDrag.id) return;
    const drag = sheetDrag;
    sheetDrag = null;  // relinquish ownership before implicit lostpointercapture
    const dy = drag.lastY - drag.startY;
    if (drag.dragging) {
      sheetSuppressClickUntil = Date.now() + SHEET_DRAG.CLICK_SUPPRESS_MS;
      const travel = Math.max(1, Math.abs(drag.closedY - drag.openY));
      const committed = Math.abs(dy) >= travel * SHEET_DRAG.TOGGLE_FRACTION;
      const openNow = drag.startOpen ? !(committed && dy > 0) : (committed && dy < 0);
      sheetSettle(openNow);
    } else if (drag.abandoned) {
      sheetSuppressClickUntil = Date.now() + SHEET_DRAG.CLICK_SUPPRESS_MS;  // a deliberate horizontal gesture is not a tap either
    } else if (e.pointerType === "touch" || e.pointerType === "pen") {
      // A small finger/stylus jitter is still a tap. Do not depend on the UA
      // synthesising a click after movement: Chrome's touchscreen path may
      // omit it, and Safari's compatibility-click rules also vary. Settle
      // here, then consume the optional compatibility click if one follows.
      sheetSuppressClickUntil = Date.now() + SHEET_DRAG.CLICK_SUPPRESS_MS;
      sheetSettle(!drag.startOpen);
    }
  }
  function onHandlePointerCancel(e) {
    if (!sheetDrag || e.pointerId !== sheetDrag.id) return;
    const drag = sheetDrag;
    sheetDrag = null;
    if (drag.dragging) sheetSettle(drag.startOpen);   // restore exactly where the gesture began
  }
  handle.addEventListener("pointerdown", onHandlePointerDown);
  handle.addEventListener("pointermove", onHandlePointerMove);
  handle.addEventListener("pointerup", onHandlePointerUp);
  handle.addEventListener("pointercancel", onHandlePointerCancel);
  // Losing capture mid-drag (e.g. an OS gesture stealing the pointer) is
  // handled the same way as an explicit cancel: settle back to start. Normal
  // pointerup clears sheetDrag before the browser implicitly releases capture,
  // so its resulting event is a no-op -- one settlement per gesture.
  handle.addEventListener("lostpointercapture", () => {
    const drag = sheetDrag;
    sheetDrag = null;
    if (drag && drag.dragging) sheetSettle(drag.startOpen);
  });
  function isSheetSpaceKey(e) { return e.key === " " || e.key === "Spacebar" || e.code === "Space"; }
  // Native button semantics differ: Enter clicks from keydown, Space from keyup.
  handle.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      sheetKeyboardClickUntil = Date.now() + SHEET_DRAG.KEYBOARD_CLICK_MS;
    } else if (isSheetSpaceKey(e)) {
      sheetKeyboardClickUntil = -1;   // held Space: wait for its activating keyup, however long that takes
    }
  });
  handle.addEventListener("keyup", (e) => {
    if (isSheetSpaceKey(e) && sheetKeyboardClickUntil === -1) {
      sheetKeyboardClickUntil = Date.now() + SHEET_DRAG.KEYBOARD_CLICK_MS;
    }
  });
  handle.addEventListener("blur", () => { if (sheetKeyboardClickUntil === -1) sheetKeyboardClickUntil = 0; });
  handle.addEventListener("click", () => {
    const isKeyboard = sheetKeyboardClickUntil > 0 && Date.now() < sheetKeyboardClickUntil;
    sheetKeyboardClickUntil = 0;   // consume the one keyboard marker, or clear an expired/stale one
    if (!isKeyboard && Date.now() < sheetSuppressClickUntil) {
      sheetSuppressClickUntil = 0; return;   // one completed gesture, one suppressed compatibility click
    }
    sheet.dataset.open === "1" ? closeSheet() : openSheet();
  });
  window.addEventListener("orientationchange", () =>
    setTimeout(() => { map.invalidateSize(); syncSheet(); }, 350));

  /* ---------------- service worker ---------------- */
  function registerSW() {
    if (STANDALONE_FILE || !("serviceWorker" in navigator)) return;
    if (location.protocol === "file:") return;
    let reloadRequested = false;
    // Registered once, for the lifetime of the page: fires when a worker that
    // called skipWaiting() actually takes control. Reloading here -- rather
    // than immediately after posting SKIP_WAITING -- is what makes the update
    // deterministic: the old code could reload before the new worker had
    // actually started controlling the page, landing back on stale assets.
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (reloadRequested) location.reload();
    });
    navigator.serviceWorker.register(BASE + "sw.js", { scope: BASE })
      .then((reg) => {
        diag.sw = "registered";
        reg.addEventListener("updatefound", () => {
          const w = reg.installing;
          if (!w) return;
          w.addEventListener("statechange", () => {
            if (w.state === "installed" && navigator.serviceWorker.controller) {
              banner("<b>Update available</b>A newer Route Board has been downloaded."
                + ' <button class="btn" id="upd">Reload now</button>', "update");
              const u = document.getElementById("upd");
              if (u) u.onclick = () => {
                reloadRequested = true;
                w.postMessage({ type: "SKIP_WAITING" });
                // controllerchange fires the actual reload; this is a safety
                // net only, in case the browser is slow to fire it.
                setTimeout(() => { if (reloadRequested) location.reload(); }, 4000);
              };
            }
          });
        });
      })
      .catch((e) => { diag.sw = "failed: " + e.message; });
    navigator.serviceWorker.addEventListener("message", (e) => {
      if (e.data && e.data.type === "READY") diag.offlineReady = true;
    });
  }


  /* ==================================================================
     CP5 -- theme, screen wake lock, storage durability, release notes.

     All four are independent of the route payload, so they initialise from
     the DOM directly rather than from boot(). That is deliberate: if
     data.json ever fails to load, the board still themes itself correctly,
     still reports honestly in Info, and still lets the rider change the
     setting -- the failure is confined to the route, not the whole UI.
     ================================================================== */

  /* ---- namespaced, per-slot storage ---------------------------------
     Each preference slot gets its OWN broken-storage latch and its OWN
     error classification. The category-preference code above keeps its own
     latch untouched (CP3), and nothing here can set it. That independence
     is a requirement, not an accident: a quota failure while writing the
     theme must not silently stop category preferences from ever being read
     again, and vice versa. Asserted directly by the suite. */
  function makeStorageSlot(key, version) {
    return {
      key: key, version: version,
      error: null,        // null | "unavailable" | "read" | "write"
      broken: false,      // this slot only -- never shared
      read: function () {
        if (this.broken) return undefined;
        try {
          if (typeof window.localStorage === "undefined" || window.localStorage === null) {
            this.broken = true; this.error = "unavailable"; return undefined;
          }
          return window.localStorage.getItem(this.key);
        } catch (e) { this.broken = true; this.error = "read"; return undefined; }
      },
      write: function (obj) {
        if (this.broken) return false;
        try {
          window.localStorage.setItem(this.key, JSON.stringify(obj));
          return true;
        } catch (e) { this.broken = true; this.error = "write"; return false; }
      }
    };
  }

  /* ---------------- theme ---------------- */
  // Kept in sync with the pre-paint bootstrap in index.html by test, not by
  // hope: the suite asserts the bootstrap literal and this constant match.
  const THEME_KEY = "routeboard:theme";
  const THEME_VERSION = 1;
  const THEME_CHOICES = ["system", "light", "dark"];
  // Must equal the --paper value each theme resolves to; asserted.
  const THEME_COLOR = { light: "#E9EDE7", dark: "#111714" };
  const themeSlot = makeStorageSlot(THEME_KEY, THEME_VERSION);

  let themePreference = "system";
  let themePreferenceSource = "default";   // "default" | "saved" | "fallback"
  let resolvedTheme = "light";
  let darkMq = null;
  try { darkMq = window.matchMedia("(prefers-color-scheme: dark)"); } catch (e) { darkMq = null; }

  function systemTheme() {
    return (darkMq && darkMq.matches) ? "dark" : "light";
  }
  function loadThemePreference() {
    const raw = themeSlot.read();
    if (raw === undefined) { themePreferenceSource = "fallback"; return "system"; }
    if (raw === null) { themePreferenceSource = "default"; return "system"; }
    let parsed;
    try { parsed = JSON.parse(raw); }
    catch (e) { themePreferenceSource = "fallback"; return "system"; }
    const okShape = parsed && typeof parsed === "object" && !Array.isArray(parsed)
      && parsed.v === THEME_VERSION && typeof parsed.theme === "string"
      && THEME_CHOICES.indexOf(parsed.theme) >= 0;
    if (!okShape) { themePreferenceSource = "fallback"; return "system"; }
    themePreferenceSource = "saved";
    return parsed.theme;
  }

  /* The ONE place the resolved theme is published. Every output that has to
     agree -- the document attribute, the UA colour-scheme hint, the PWA/
     browser theme-color, the settings control and the <canvas> profile --
     is written here, so they cannot drift by one of them being forgotten at
     a call site. */
  function applyTheme() {
    resolvedTheme = themePreference === "system" ? systemTheme() : themePreference;
    const el = document.documentElement;
    el.setAttribute("data-theme", resolvedTheme);
    el.style.colorScheme = resolvedTheme;
    const m = document.getElementById("theme-color");
    if (m) m.setAttribute("content", THEME_COLOR[resolvedTheme]);
    renderThemeControls();
    // A canvas holds pixels, not styles: CSS custom properties cannot reach
    // it, so it must be repainted explicitly on every theme change.
    if (typeof RI !== "undefined" && RI) drawProfile();
    // Automatic basemap selection follows the RESOLVED theme. An explicit
    // basemap choice is never overridden by an OS appearance change.
    if (typeof map !== "undefined" && map) syncBasemapToTheme();
  }

  function setThemePreference(pref, persist) {
    if (THEME_CHOICES.indexOf(pref) < 0) return;
    themePreference = pref;
    if (persist !== false) {
      const ok = themeSlot.write({ v: THEME_VERSION, theme: pref });
      if (ok) themePreferenceSource = "saved";
      else themePreferenceSource = "memory";
    }
    applyTheme();
  }

  const THEME_LABEL = { system: "System", light: "Light", dark: "Dark" };
  function renderThemeControls() {
    const wrap = document.getElementById("themectl");
    if (!wrap) return;
    if (!wrap.dataset.built) {
      let h = "";
      THEME_CHOICES.forEach((t) => {
        h += '<label class="seg"><input type="radio" name="rb-theme" value="' + t + '"'
          + (themePreference === t ? " checked" : "") + '><span>' + THEME_LABEL[t] + "</span></label>";
      });
      wrap.innerHTML = h;
      wrap.dataset.built = "1";
      Array.prototype.forEach.call(wrap.querySelectorAll("input"), (inp) => {
        inp.addEventListener("change", () => {
          if (inp.checked) setThemePreference(inp.value, true);
        });
      });
    }
    Array.prototype.forEach.call(wrap.querySelectorAll("input"), (inp) => {
      inp.checked = inp.value === themePreference;
    });
    const note = document.getElementById("theme-note");
    if (note) {
      note.textContent = themePreference === "system"
        ? "Following your device setting — currently " + resolvedTheme + "."
        : "Set to " + THEME_LABEL[themePreference].toLowerCase()
          + ". Your device setting is ignored until you choose System again.";
    }
  }

  function initTheme() {
    themePreference = loadThemePreference();
    applyTheme();
    const onSystemChange = () => {
      // The guard IS the requirement: an explicit Light or Dark choice must
      // survive the operating system changing underneath it.
      if (themePreference === "system") applyTheme();
    };
    if (darkMq) {
      if (typeof darkMq.addEventListener === "function") darkMq.addEventListener("change", onSystemChange);
      else if (typeof darkMq.addListener === "function") darkMq.addListener(onSystemChange);
    }
  }

  /* ---------------- screen wake lock ----------------
     What this can and cannot do, stated once so the UI copy and the code
     agree: it asks the browser to keep the screen on WHILE this page is
     visible and GPS is actively tracking. It is not background execution,
     it does not keep GPS running when the page is hidden, and it cannot
     defeat the rider locking the phone by hand. The operating system may
     take the lock away at any time (low battery is the common case), which
     is a normal event here, not an error. */
  const WAKE_KEY = "routeboard:wakeLock";
  const WAKE_VERSION = 1;
  const WAKE_DEFAULT = true;                 // confirmed product decision
  const wakeSlot = makeStorageSlot(WAKE_KEY, WAKE_VERSION);

  let wakePreference = WAKE_DEFAULT;
  let wakePreferenceSource = "default";
  let wakeSentinel = null;         // the REAL sentinel, or null. Never a proxy.
  let wakeInFlight = false;
  let wakeGeneration = 0;          // invalidates an async request that belongs to an older lifecycle
  let wakeRequested = false;       // an application request has been attempted
  let wakeRequestCount = 0;        // proves no duplicate requests
  let wakeLastEvent = "idle";
  let wakeError = null;

  function wakeSupported() {
    try {
      return !!(navigator.wakeLock && typeof navigator.wakeLock.request === "function");
    } catch (e) { return false; }
  }
  // The only honest definition: a sentinel object exists AND the browser has
  // not released it. Never inferred from "we asked and nothing threw".
  function wakeActive() {
    return !!(wakeSentinel && wakeSentinel.released === false);
  }
  // Tracking means TRACKING -- not "acquiring", not a retained "held" fix,
  // not a manual position. A position on screen is not a reason to burn the
  // battery keeping the screen lit.
  function wakeConditionsMet() {
    return wakePreference === true
      && gpsLifecycle === "tracking"
      && document.visibilityState !== "hidden"
      && wakeSupported();
  }
  function describeWakeError(e) {
    if (!e) return "unknown";
    const name = e.name || "Error";
    const msg = String(e.message || "").slice(0, 100);
    return msg ? name + ": " + msg : name;
  }

  function requestWakeLock(reason) {
    if (!wakeSupported()) { wakeLastEvent = "unsupported"; renderWakeUI(); return; }
    if (!wakePreference) { wakeLastEvent = "skipped-preference-off"; renderWakeUI(); return; }
    if (gpsLifecycle !== "tracking") { wakeLastEvent = "skipped-not-tracking"; renderWakeUI(); return; }
    if (document.visibilityState === "hidden") { wakeLastEvent = "skipped-hidden"; renderWakeUI(); return; }
    if (wakeActive()) { wakeLastEvent = "already-held"; renderWakeUI(); return; }
    if (wakeInFlight) { wakeLastEvent = "already-requesting"; renderWakeUI(); return; }

    wakeInFlight = true;
    const generation = wakeGeneration;
    wakeRequested = true;
    wakeRequestCount++;
    wakeLastEvent = "requested:" + (reason || "unspecified");
    wakeError = null;
    renderWakeUI();

    let pr;
    try { pr = navigator.wakeLock.request("screen"); }
    catch (e) {
      wakeInFlight = false; wakeError = describeWakeError(e);
      wakeLastEvent = "denied"; renderWakeUI(); return;
    }
    Promise.resolve(pr).then((sentinel) => {
      wakeInFlight = false;
      if (!sentinel) {
        if (generation !== wakeGeneration) {
          if (wakeConditionsMet()) requestWakeLock("state-changed");
          return;
        }
        wakeLastEvent = "denied"; wakeError = "no sentinel returned"; renderWakeUI(); return;
      }
      // The request is asynchronous, so the world may have moved on while it
      // was in flight -- Stop GPS, a hidden tab, the preference turned off.
      // Honour the CURRENT state, not the state at request time.
      if (generation !== wakeGeneration || !wakeConditionsMet() || sentinel.released === true) {
        try { Promise.resolve(sentinel.release()).catch(() => {}); } catch (e) {}
        // A former lifecycle must not overwrite the diagnostic state of the
        // current one. If tracking restarted while this request was pending,
        // start one request for the current generation after disposing of it.
        if (generation === wakeGeneration) {
          wakeLastEvent = sentinel.released === true ? "released-before-observed" : "released-stale-grant";
          renderWakeUI();
        }
        if (wakeConditionsMet()) requestWakeLock("state-changed");
        return;
      }
      wakeSentinel = sentinel;
      try {
        sentinel.addEventListener("release", function () { onSentinelReleased(sentinel); });
      } catch (e) { /* a browser without addEventListener on the sentinel */ }
      wakeLastEvent = "acquired";
      renderWakeUI();
    }, (err) => {
      // Rejection is normal (denied, low power, no visible screen). It must
      // never touch GPS state -- nothing in this handler does.
      wakeInFlight = false;
      if (generation !== wakeGeneration) {
        if (wakeConditionsMet()) requestWakeLock("state-changed");
        return;
      }
      wakeError = describeWakeError(err);
      wakeLastEvent = "denied";
      renderWakeUI();
    });
  }

  // Fired when the BROWSER releases the lock. Our own release() nulls the
  // field first, so the sentinel that fires is no longer the current one and
  // this correctly does nothing -- that is how the two paths stay distinct.
  function onSentinelReleased(sentinel) {
    if (sentinel !== wakeSentinel) return;
    wakeSentinel = null;
    wakeLastEvent = "released-by-system";
    renderWakeUI();
  }

  function releaseWakeLock(reason) {
    // A request cannot be cancelled at the browser API, but its result can be
    // made stale. Keep wakeInFlight true until that promise settles so only
    // one physical request exists at a time; its completion will then start a
    // request for the new generation if tracking has since restarted.
    wakeGeneration++;
    const s = wakeSentinel;
    wakeSentinel = null;
    if (!s) {
      if (wakeInFlight) {
        wakeLastEvent = (reason || "released-by-app") + "-pending";
        renderWakeUI();
      }
      return;
    }
    try { Promise.resolve(s.release()).catch(() => {}); } catch (e) {}
    wakeLastEvent = reason || "released-by-app";
    renderWakeUI();
  }

  function loadWakePreference() {
    const raw = wakeSlot.read();
    if (raw === undefined) { wakePreferenceSource = "fallback"; return WAKE_DEFAULT; }
    if (raw === null) { wakePreferenceSource = "default"; return WAKE_DEFAULT; }
    let parsed;
    try { parsed = JSON.parse(raw); }
    catch (e) { wakePreferenceSource = "fallback"; return WAKE_DEFAULT; }
    const okShape = parsed && typeof parsed === "object" && !Array.isArray(parsed)
      && parsed.v === WAKE_VERSION && typeof parsed.enabled === "boolean";
    if (!okShape) { wakePreferenceSource = "fallback"; return WAKE_DEFAULT; }
    wakePreferenceSource = "saved";
    return parsed.enabled;
  }
  function setWakePreference(on) {
    wakePreference = !!on;
    if (wakeSlot.write({ v: WAKE_VERSION, enabled: wakePreference })) wakePreferenceSource = "saved";
    else wakePreferenceSource = "memory";
    if (wakePreference) requestWakeLock("preference-enabled");
    else releaseWakeLock("released-preference-disabled");
    renderWakeUI();
  }

  function wakeStatusText() {
    if (!wakeSupported()) {
      return "This browser cannot keep the screen awake. Everything else works normally.";
    }
    if (!wakePreference) return "Off — the screen dims and locks as usual.";
    if (wakeActive()) return "On and active — the screen stays awake while this page is visible and GPS is tracking.";
    if (gpsLifecycle !== "tracking") return "On — the screen will be kept awake once GPS is tracking.";
    if (wakeInFlight) return "On — requesting permission to keep the screen awake.";
    if (wakeError) return "On, but the browser did not grant it this time. GPS is unaffected.";
    if (wakeLastEvent === "released-by-system" || wakeLastEvent === "released-before-observed") {
      return "On, but the browser released it. GPS is unaffected.";
    }
    return "On — ready to keep the screen awake while tracking.";
  }
  function renderWakeUI() {
    const wrap = document.getElementById("wakectl");
    if (!wrap) return;
    const supported = wakeSupported();
    if (!wrap.dataset.built) {
      wrap.innerHTML = '<label class="setrow"><input type="checkbox" id="wake-toggle">'
        + "<span>Keep screen awake while tracking</span></label>"
        + '<p class="status" id="wake-status"></p>';
      wrap.dataset.built = "1";
      const t = wrap.querySelector("#wake-toggle");
      t.addEventListener("change", () => setWakePreference(t.checked));
    }
    const t = wrap.querySelector("#wake-toggle");
    t.checked = !!wakePreference && supported;
    // Real disabled state, not just a dimmed look: an unavailable control
    // must be unavailable to a keyboard and to assistive technology too.
    t.disabled = !supported;
    t.setAttribute("aria-disabled", String(!supported));
    const st = wrap.querySelector("#wake-status");
    st.textContent = wakeStatusText();
    st.setAttribute("data-tone", wakeActive() ? "on" : "off");
  }

  function initWakeLock() {
    wakePreference = loadWakePreference();
    if (!wakeSupported()) wakeLastEvent = "unsupported";
    renderWakeUI();
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") {
        // The browser releases the lock on hide anyway; releasing it
        // ourselves keeps our own state truthful instead of leaving a
        // sentinel we would then wrongly report as active.
        releaseWakeLock("released-document-hidden");
        return;
      }
      // Reacquire ONLY if every condition still holds. In particular this is
      // what stops a lock reappearing after Stop GPS: gpsLifecycle is no
      // longer "tracking", so wakeConditionsMet() is false.
      if (wakeConditionsMet() && !wakeActive()) requestWakeLock("visible-again");
    });
  }

  /* ---------------- storage durability ----------------
     Distinct from the preference persistence above: this is whether the
     BROWSER promises not to evict the offline cache, not whether we managed
     to save a setting. Never conflated in the UI or the diagnostics. */
  let storagePersistSupported = false;
  let storagePersistRequested = false;
  let storagePersistGranted = false;
  let storagePersistError = null;
  let storagePersistInFlight = false;
  let storagePersistQueryInFlight = false;
  let storagePersistEpoch = 0;     // prevents an older persisted() result overwriting a newer persist()

  function storageApi() {
    try { return navigator.storage || null; } catch (e) { return null; }
  }
  function initStoragePersistence() {
    const st = storageApi();
    storagePersistSupported = !!(st && typeof st.persisted === "function"
      && typeof st.persist === "function");
    renderStorageUI();
    if (!st || typeof st.persisted !== "function") return;
    // Query only. A persist() request on boot would prompt in some browsers,
    // which is not something to spring on someone opening a map.
    let q;
    const epoch = ++storagePersistEpoch;
    storagePersistQueryInFlight = true;
    try { q = st.persisted(); }
    catch (e) {
      storagePersistQueryInFlight = false;
      storagePersistError = "persisted: " + describeWakeError(e);
      renderStorageUI(); return;
    }
    Promise.resolve(q).then((v) => {
      if (epoch !== storagePersistEpoch) return;
      storagePersistQueryInFlight = false;
      storagePersistGranted = v === true;   // never "not false"
      renderStorageUI();
    }, (e) => {
      if (epoch !== storagePersistEpoch) return;
      storagePersistQueryInFlight = false;
      storagePersistError = "persisted: " + describeWakeError(e);
      renderStorageUI();
    });
  }
  function requestStoragePersistence() {
    const st = storageApi();
    if (!st || typeof st.persist !== "function") {
      storagePersistError = "unsupported"; renderStorageUI(); return;
    }
    if (storagePersistGranted) return;      // already durable: never re-ask
    if (storagePersistInFlight) return;     // no parallel duplicates
    // Supersede the boot query. Its promise may still settle, but its epoch
    // can no longer overwrite the explicit user's newer answer.
    storagePersistEpoch++;
    storagePersistQueryInFlight = false;
    storagePersistInFlight = true;
    storagePersistRequested = true;
    storagePersistError = null;
    renderStorageUI();
    let q;
    try { q = st.persist(); }
    catch (e) {
      storagePersistInFlight = false;
      storagePersistError = "persist: " + describeWakeError(e);
      renderStorageUI(); return;
    }
    Promise.resolve(q).then((v) => {
      storagePersistInFlight = false;
      storagePersistGranted = v === true;
      renderStorageUI();
    }, (e) => {
      storagePersistInFlight = false;
      storagePersistError = "persist: " + describeWakeError(e);
      renderStorageUI();
    });
  }
  function storageStatusText() {
    if (!storagePersistSupported) {
      return "This browser does not report storage durability. The offline copy still works; "
        + "the system may clear it if space runs short.";
    }
    if (storagePersistGranted) return "Granted — the browser has marked this board's offline data as persistent.";
    if (storagePersistInFlight) return "Asking the browser to keep the offline data…";
    if (storagePersistQueryInFlight) return "Checking whether the browser already protects the offline data…";
    if (storagePersistError) return "The browser could not answer. The offline copy still works.";
    if (storagePersistRequested) return "Not granted. The offline copy still works, but the system may clear it if space runs short.";
    return "Not marked persistent. The offline copy still works, but the system may clear it if space runs short.";
  }
  function renderStorageUI() {
    const wrap = document.getElementById("storagectl");
    if (!wrap) return;
    if (!wrap.dataset.built) {
      wrap.innerHTML = '<p class="status" id="storage-status"></p>'
        + '<button class="btn ghost" id="storage-ask">Ask the browser to keep offline data</button>';
      wrap.dataset.built = "1";
      wrap.querySelector("#storage-ask").addEventListener("click", requestStoragePersistence);
    }
    wrap.querySelector("#storage-status").textContent = storageStatusText();
    const b = wrap.querySelector("#storage-ask");
    const unavailable = !storagePersistSupported || storagePersistGranted || storagePersistInFlight;
    b.disabled = unavailable;
    b.setAttribute("aria-disabled", String(unavailable));
    b.hidden = false;
  }

  /* ---------------- release overview ----------------
     One structured constant, rendered in one place. The build marker is read
     from the document at render time and never written here, so it cannot go
     stale; the suite asserts that no 12-hex literal appears in this block and
     that what is shown equals the document's real marker. */
  const RELEASE = {
    name: "Release E",
    tagline: "Field decisions for water, nearby services, the ferry and a final coastal buffer.",
    features: [
      "The full 1,187 km route, its elevation profile and every point of interest, all held on the device.",
      "Works with no signal at all after one successful load — the route, the profile, your position and every distance ahead.",
      "Your position from live GPS, or set by hand with ⊕ when GPS is unavailable.",
      "“Ahead” distances measured along the route, not in a straight line.",
      "Marker shape and fill carry meaning as well as colour, so the map still reads in greyscale."
    ],
    whatsNew: [
      "A Nearby view that finds the nearest useful service by straight-line distance, independent of which map layers are visible.",
      "Warnings for mapped drinking-water gaps over 25 km, recalculated for the selected route corridor.",
      "A local ferry-readiness plan showing distance remaining, days available and the daily pace required.",
      "Curated quiet-camping and swimming options near Cherbourg, with official information and clear straight-line distance labels.",
      "A true dark vector basemap that follows the System/Dark appearance setting, with Cycling as its safe fallback.",
      "Live GPS now follows your progress while keeping the current zoom stable and showing more of the route ahead.",
      "Pan or zoom the map to pause only the camera; GPS stays live, and tapping ◎ recentres and resumes follow.",
      "A short heading indicator when the device supplies a trustworthy direction.",
      "Light, dark and system themes, applied across the whole board including the elevation profile.",
      "An option to keep the screen awake while GPS is tracking.",
      "An honest report of whether the browser has marked the offline copy as persistent.",
      "This overview, so the build you are holding says what it is."
    ],
    ownership: [
      "GPS and a manual position never fight: a manual position stops tracking, and the next GPS fix takes over again.",
      "Stopping GPS keeps your last fix, so distances ahead keep working.",
      "Which categories you show is remembered between visits.",
      "The bottom sheet can be dragged as well as tapped."
    ],
    limits: [
      "Keeping the screen awake only applies while this page is visible on screen.",
      "The operating system may release it at any time — low battery is the usual reason.",
      "It does not create background GPS: tracking does not continue when the page is hidden.",
      "Locking the phone by hand still turns the screen off, as it should.",
      "Basemap styles and tiles are never stored offline; without a network the route and points remain on a plain grid.",
      "The dark map is supplied by OpenFreeMap and needs WebGL; if it cannot load, the board tries Cycling automatically.",
      "Point data is an OpenStreetMap snapshot, not a live feed — phone ahead before relying on it."
    ]
  };
  function renderRelease() {
    const el = document.getElementById("release");
    if (!el) return;
    const list = (items, cls) => '<ul' + (cls ? ' class="' + cls + '"' : "") + ">"
      + items.map((t) => "<li>" + esc(t) + "</li>").join("") + "</ul>";
    const build = body.dataset.build && body.dataset.build !== "__BUILD__"
      ? body.dataset.build : "development build";
    el.innerHTML = "<h4>" + esc(RELEASE.name) + "</h4>"
      + '<p class="build">Build <span class="num">' + esc(build) + "</span> · "
      + esc(RELEASE.tagline) + "</p>"
      + "<h5>What's new</h5>" + list(RELEASE.whatsNew)
      + "<h5>What this board does</h5>" + list(RELEASE.features)
      + "<h5>Position and preferences</h5>" + list(RELEASE.ownership)
      + "<h5>Please note</h5>" + list(RELEASE.limits, "limits");
  }

  function initCP5() {
    initTheme();
    initWakeLock();
    initStoragePersistence();
    renderRelease();
  }

  /* ---------------- load ---------------- */
  function fail(msg) {
    document.getElementById("map").innerHTML =
      '<div style="padding:24px;font:16px system-ui">' + esc(msg) + "</div>";
  }
  // Runs BEFORE the route payload is touched, and outside boot(): the theme,
  // the setting and the Info copy must all work even if data.json never
  // arrives. drawProfile() is guarded on RI for exactly that reason.
  initCP5();

  if (window.RB_INLINE_DATA) {
    boot(window.RB_INLINE_DATA);
  } else {
    fetch(BASE + "data.json", { cache: "no-cache" })
      .then((r) => { if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); })
      .then(boot)
      .catch((e) => {
        diag.errors.push("data load: " + e.message);
        fail("Could not load route data (" + e.message + "). If this is the first "
          + "visit you need a connection once; after that it works offline.");
      });
  }
})();
