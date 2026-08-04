# Validation

**Core/UI suite: 698 checks, 0 failures.**
**Isolated service-worker integration suite: 15 checks × 3 consecutive runs, 0 failures.**

Two suites, deliberately. Counts below are stated as *assertions*, not
scenarios: one scenario often carries several assertions, and earlier reports
in this project conflated the two.

Both suites run against private temporary workspaces using headless Chrome via
`puppeteer`. Neither builds into nor touches the committed `docs/` or
`route-board-offline.html`; that is asserted directly, for the whole repository.

**Headless Chrome is not Safari.** Nothing here is evidence of physical iPhone
behaviour. See "Device-dependent" at the end, and use `DEVICE-CHECKLIST.md`
for that.

## Release E / CP7: field readiness

The current 698-assertion core/UI result consists of the verified 648-check
Release D baseline plus 50 Release E assertions. Release E covers:

- Along route / Nearby mode ownership, an honest no-position state, nearest
  practical services ordered by straight-line distance, hidden-layer
  independence and informative popups;
- all 11 shipped-data drinking-water gaps over 25 km, the independently
  measured 76.607 km largest gap, inside-gap distance remaining, corridor-cap
  recalculation and snapshot/not-a-guarantee wording;
- the booked-plan 18 August default, separate official 60-minute check-in and
  90-minute planning targets, deterministic required-pace calculations, an
  editable 16 August scenario, reload persistence, malformed/impossible-date
  fallback and isolated storage failure;
- four sourced coastal/camping options, protected official/Apple Maps links,
  straight-line labelling and Show-on-map behaviour;
- 420×844 DPR3, 912×420 and desktop overflow/touch targets; and
- detached diagnostics, absence of mutation hooks and absence of the private
  booking reference from source and release copy.

Ferry timings are planning aids, not a booking-status or live-availability
feed. Nearby/coastal figures are straight-line, not cycling distances. Water
results inherit the limitations and snapshot date of the shipped OSM data.

## Release D / CP6: dark basemap and ride follow

The current 648-assertion core/UI result consists of the verified 603-check
Release C baseline plus 45 CP6 assertions. CP6 covers:

- real MapLibre GL 5.23.0 / Leaflet-adapter 0.1.3 layer creation and ready state using a deterministic
  cross-origin style response, correct OpenFreeMap/OpenMapTiles/OpenStreetMap
  attribution, local runtime assets and retained vendor licences;
- Auto selection following the resolved appearance, explicit basemap choices
  overriding appearance changes, versioned persistence, malformed-state
  fallback and independent diagnostics;
- isolated dark-provider failure falling back to a genuinely loaded Cycling
  layer without corrupting the rider's Auto preference;
- live GPS camera advancement with stable zoom and route-ahead bias, optional
  heading, reduced motion, real mobile touch-pan pause, first-fix pause while
  acquiring, and ◎ recentre/resume without restarting the watch;
- Stop GPS and manual takeover clearing follow, with stale callbacks unable to
  revive either tracking or the camera; and
- a read-only diagnostic/API surface that distinguishes GPS lifecycle,
  position ownership, basemap preference, resolved layer and camera follow.

The deterministic style and tile responses validate application behavior, not
OpenFreeMap availability. The production map remains a third-party, online
dependency with no application-controlled service guarantee. Runtime
JavaScript/CSS are vendored; styles, fonts and vector/raster tiles are not
cached for offline use. Failure leaves the route, POIs, GPS, profile and Ahead
information available on Cycling or the plain grid.

Headless Chromium proves the state machine and WebGL integration, not the
physical iPhone's graphics driver, touch feel, GPS heading quality or mobile
network behavior. Those checks are listed separately below and in
`DEVICE-CHECKLIST.md`.

## Release C / CP5: night, power and release overview

The 603-assertion Release C result consisted of the verified 426-check
Release B baseline plus 177 CP5 assertions. CP5 covers:

- pre-paint and runtime Light/Dark/System agreement, persistence, malformed
  records, independent storage failures, contrast, reduced motion and profile
  canvas repainting;
- the Screen Wake Lock lifecycle, including pending-request races, stale
  grants/rejections, Stop GPS, manual takeover, visibility, browser release,
  preference changes, unsupported/throwing/rejected APIs and duplicate-request
  prevention;
- storage durability query/request separation, explicit user activation,
  truthful unsupported/false/rejected states, in-flight deduplication and the
  boot-query-versus-user-request race;
- a generated-build-aware release overview with no private booking details or
  test controls and a detached, read-only diagnostic snapshot;
- all 426 earlier position, category, gesture, offline and field-clarity
  assertions, with the category storage-latch test scoped to its own key and
  gesture tests waiting for rendered transition endpoints rather than assuming
  an unloaded animation clock.

The Wake Lock API is stubbed for deterministic lifecycle testing. That proves
the application state machine, not iOS support or power behaviour on a real
phone. Those checks remain in `DEVICE-CHECKLIST.md`.

At Release C, no dark tile provider was added: the UI and elevation profile were themed, but
the selected third-party basemap keeps its own appearance. This avoids adding
a new provider, attribution terms, network dependency and offline expectation
without a separate product decision.

The sections below are retained as the historical validation record for prior
releases; their smaller counts describe those releases, not the current suite.

## Fourth pass: location camera behaviour + a second artifact leak

**Reported symptom, root cause found.** `setMe()` placed the marker, sized the
accuracy circle and updated every text field but contained **no camera call at
all** — there was no `setView`/`fitBounds` on a fix anywhere in `app.js`. The
map simply stayed on the boot whole-route overview, so the marker appeared
~1,000 km "away" at overview zoom. Also confirmed: `toggleGps()` stopped
tracking when tapped while active, contradicting the requested recentre.

**Second artifact leak, confirmed empirically.** `build.py` wrote
`build-report.json` to its own directory regardless of `--out`, so every
temp-workspace build in the suite rewrote the committed report. Reproduced by
running the exact test scenario: the repo file changed from build
`3c75a6c886ce` to `6679085f1748` and `git status` went dirty. Fixed with a
`--report` flag (default unchanged); the suite now points it at temp.

The narrow "docs/ and fallback" check could not have caught this, so it was
replaced with a **whole-repository byte-identity check**. Proven to work by
negative test: reintroducing the leak makes it fail with
`changed=[build-report.json]`, and removing it makes it pass.

**A bug my own new tests caught.** `startGps()` re-asserted
`setLocState("acquiring")` *after* calling `watchPosition()`. When a fix
arrives synchronously (a cached position, or any implementation that does not
queue the callback) `onFix()` had already advanced to `tracking` and framed the
camera — and the tail overwrote it, leaving the button pulsing "acquiring"
forever while tracking was actually live. Same shape as the synchronous-*error*
race fixed in the second pass. Guarded.

**Adversarial probes**, all passing: a late watch error after a good fix keeps
the last valid km and does not move the camera; triple-tapping while acquiring
starts exactly one watch; recentring with no fix yet moves nothing, invents no
km, and says so; restarting after Stop correctly re-frames as a new first fix.

This is the third correction pass. Each pass is recorded rather than
overwritten, because the defects found and fixed are as much evidence of what
to trust as the passing checks are.

## Fifth pass: field-clarity release

### Check-count reconciliation (assertions, computed not estimated)

| bucket | assertions |
|---|---:|
| marker classification styling | 19 |
| route-start qualifier | 12 |
| toolbar tooltips | 33 |
| Info legend | 7 |
| notification priority | 15 |
| **new this release** | **86** |
| pre-existing baseline | 164 |
| **core/UI total** | **250** |

The baseline suite had 162 assertions. The pre-existing bucket now reads 164
because the service-worker *update handshake* moved out to `test-sw.mjs` while
install and offline coverage stayed, and the remaining install/offline
assertions were restated slightly more explicitly. No pre-existing coverage was
dropped: the SW update assertions are now 15 assertions in the isolated suite,
run three times.

### Test-harness defects found and fixed (not application defects)

1. **A verified orphaned server.** `port=8099 pid=584 python3 .../serve.py`
   survived a crashed run because `server.kill()` sat only on the success path.
   A later server then failed to bind (`OSError: Address already in use`) while
   the orphan kept answering, so pages silently loaded a *stale build*. Only
   that verified process was terminated. Both suites now take an OS-assigned
   port and prove server identity with a UUID served at `/__test-run-id` and as
   `X-RB-Run-Id` before any browser opens; readiness is proven identity, not
   "something answered".
2. **A vacuously-passing assertion.** The SW update test polled
   `!banner.hidden`, which the "No background map" notice also satisfies, so it
   matched the wrong banner and never clicked the update control. It had been
   passing without exercising the mechanism.
3. **A duplicated test section.** An insertion had run twice across passes; the
   duplicate loaded the un-instrumented origin and threw.
4. **Tests that threw instead of asserting.** Under mutation, a destroyed
   control produced `TypeError: Cannot set properties of null`, aborting the run
   before any failure was recorded — and a `grep -c "^ FAIL"` then read zero.
   All notification assertions are now null-safe, so a mutation produces named
   failures and a complete summary.
5. **Browser-lifecycle/test-isolation nondeterminism.** The SW update handshake
   failed only after ~25 page create/close cycles in a shared browser. Isolated
   in a clean browser it completes in ~1.5s. Bisection identified accumulated
   page cycles as the trigger; the internal Chromium mechanism was **not**
   established, and is not claimed. The remedy is isolation, not a fix.

### Confirmed UI notification-priority defect (authorised, fixed)

Reproduced against unprotected production code: with the update prompt showing
(`upd:true, connected:true`), the five-second no-map notice overwrote
`#banner.innerHTML`, leaving `upd:false` and `clickStillWorks:false`. Impact: a
rider on weak signal loses the Reload control with no recovery but a manual
reload. **Classified as a UI notification-priority defect, not a service-worker
defect** — `src/sw.js` is byte-identical to the committed version.

Fix: two ranks (`info: 0`, `update: 10`). A lower-ranked notice never overwrites
a live higher-ranked one; it is held in a single slot (most recent wins) and
shown when the higher-ranked notice is dismissed. Not a queue, not a framework.

### Negative tests (mutation applied to a temporary project copy, never `src/`)

| mutation | exit | section reached | exceptions | result |
|---|---|---|---|---|
| marker styling → category-only | 1 | yes | 0 | 12 named failures |
| route-start qualifier suppressed | 1 | yes | 0 | 2 named failures |
| tooltip text hardcoded | 1 | yes | 0 | 1 named failure |
| notification priority guard removed | 1 | yes | 0 | **6 named failures**, 245 checks |
| pending-notice retention removed | 1 | yes | 0 | **3 named failures**, 250 checks |

Each mutation was verified syntactically valid and otherwise unchanged, and the
real repository was confirmed untouched.

### Production API surface

`RB.banner()` was briefly exposed for testing and has been **removed**: a
publicly callable UI-mutation hook has no diagnostic value and would let any
script overwrite a live update prompt. Production exposes read-only
`RB.bannerState()`. Tests drive the genuine `banner()` through an instrumented
temporary build that is never shipped, and separately assert that the
production call sites are tagged `"info"` and `"update"`.

## Third pass: a reproducibility defect in the test suite itself

An independent audit of the second-pass package found that `test.mjs`'s
service-worker update test — which deliberately edits `src/app.css` and
rebuilds, to prove a real update propagates — rebuilt **directly into the
committed `docs/`**, using a rebuild command that **omitted
`--summary summary.json --provenance provenance.json`**. It restored
`src/app.css` afterward but never restored `docs/` or
`route-board-offline.html`. The shipped package's `docs/data.json` carried
build hash `7f19213fbc66` (from that incomplete rebuild) instead of the
correct `3c75a6c886ce` a clean build from the four documented inputs actually
produces — with `summary` fields null, `osm_snapshot` empty, and
`config_fingerprint` missing.

Confirmed by direct inspection before changing anything: extracted the
shipped zip, ran `build.py` with all four inputs into a scratch directory,
and compared hashes and `docs/data.json` field-by-field against what shipped.
Every specific in the report matched.

**Fix.** The suite now:

1. Snapshots the SHA-256 of every file in `docs/` and of
   `route-board-offline.html` before doing anything else.
2. Runs two independent clean builds from the four packaged inputs into
   separate temp directories and asserts they're byte-identical — proving
   the build itself is deterministic, independent of the test suite.
3. Builds its OWN copy into a private `os.tmpdir()` workspace (via a single
   `buildInto()` helper that always passes `--gpx`, `--data`, `--summary` and
   `--provenance` — the omission can't recur silently) and serves *that* for
   the entire run.
4. Runs the service-worker update scenario's rebuild into that same temp
   workspace, never `docs/`. `src/app.css` is still edited and restored (it
   has to be — `build.py` reads its templates from the checked-in `src/`),
   but the rebuild target is no longer production output.
5. Re-hashes `docs/` and `route-board-offline.html` at the end and asserts
   they match the snapshot from step 1 — the actual regression check.
6. Deletes its temp workspace on exit.

Verified independently of the suite's own self-report, in both directions:
hashed `docs/` and the fallback before and after a full run using a separate
script outside `test.mjs`, confirmed zero changed or added files and an
identical fallback hash. Then rebuilt `docs/` cleanly from the four inputs —
producing `3c75a6c886ce`, matching the determinism check — and reran the full
suite against that corrected baseline: same result, same independent
before/after confirmation. The `docs/` in this package is that clean build:
9,642 features, 377 campsite candidates, all 48 OSM snapshot dates, complete
provenance.

Also fixed in this pass: five leftover `402×874` viewports (the geolocation
mock scenarios and the service-worker test) that were missed when the iPhone
Air dimensions were corrected in the second pass — now `420×912` throughout,
consistent with the three viewport-labelled tests that were already correct.
And the README/checklist wording that asserted a specific "Open in Safari"
share-sheet path for opening the fallback HTML from Files — reworded to not
claim a specific menu exists, since that hasn't been confirmed on iOS 27 and
Files' options for local HTML vary by iOS version.

---

## What the second review found, and the fix for each

| # | Finding | Verified against source | Fix |
|---|---|---|---|
| 1 | iPhone Air tested at 402×874, not its real 420×912 CSS viewport | `test.mjs` used 402×874 throughout | Corrected everywhere; **caught a real bug** — see below |
| 2 | `manifest.webmanifest` said `minimal-ui` while `index.html` forced legacy full-screen standalone via `apple-mobile-web-app-capable` | Both present in source, contradicting | Removed the legacy meta tags; documented iOS 26+'s user-controlled "Open as Web App" toggle |
| 3 | Elevation "distance-weighted" smoothing actually averaged by point count, not distance | Traced the sliding-window code; point spacing varies 5–150 m across the route | Rebuilt as a true piecewise-linear distance integral; verified to 7 significant figures against numerical integration |
| 4 | Profile/map sync: `mouseleave` didn't distinguish "no pin" from "pin exists" | Read the handler: only touched cursor opacity | Now restores to the pin if one exists, clears the transient marker/readout if not |
| 5 | A 4,000 m cutoff in `project()` silently returned `null`, defaulting "ahead" to km 0 | Confirmed in `RouteIndex.project()` | Cutoff removed; brute-force fallback guarantees a true-nearest result at any distance |
| 6 | `test.mjs` hardcoded `/home/claude` paths | Confirmed at the top of the file | Rewritten to resolve Chrome via env var, a `puppeteer` install, or common OS paths; `package.json` added |
| 7 | "Manual pin button responds" wasn't a geolocation test | Confirmed — no `navigator.geolocation` mocking existed | Added a real `navigator.geolocation` stub covering success, denial, timeout, unavailable, start/stop, accuracy |
| 8 | Insecure-context branch warned but still called geolocation | Confirmed: no `return` before the API calls | Added the `return`; verified the API is never invoked in that branch |
| 9 | SW update posted `SKIP_WAITING` and reloaded immediately, not waiting for the new worker to take control | Confirmed in `registerSW()` | Reload now happens on `controllerchange`; tested with a real second build, not just first install |
| 10 | Test accepted 40px tap targets, not 44 | Confirmed the threshold in the old suite | Raised to 44; category rows rebuilt as full-width labels so the real target is the row, not the 21px checkbox |
| 11 | Map attribution missing the OSM copyright link and OpenTopoMap's full required credit | Confirmed: plain-text `"OpenTopoMap · © OpenStreetMap contributors"` | Rebuilt all four basemaps' attribution with sourced, linked text |
| 12 | GitHub workflow versioned only `dist/`, rollback instructions used hard reset + force push | Confirmed in the prior README | Whole project now version-controlled; publish directory is `docs/`; rollback is `git revert` only |
| 13 | Fallback README implied Files/Quick Look was a reliable way to open the single-file board | Confirmed the wording | Reworded: Quick Look is device-dependent, "Open in Safari" from the share sheet is the reliable path, hosted Safari is primary |
| 14 | No PNG icons, only SVG | Confirmed | Generated with PIL (no SVG rasterizer was available) at 180/192/512/32px, matching the SVG design, deployed and hashed into the build |

### What the corrected tests then caught, on their own

Fixing item 1 to the *real* device width surfaced an actual layout bug: at
912 px landscape width, the CSS breakpoint (899.98 px) flipped the board into
the permanent 360 px desktop sidebar — which would have eaten most of a 420 px
-tall landscape screen. Raised the breakpoint to 960 px so real iPhone
landscape widths stay on the bottom-sheet layout.

Building the real geolocation mocks for item 7 exposed a race: a
permission-denied error firing *synchronously* inside `watchPosition()` — which
real browsers do when a site was already denied — could be silently
overwritten by the `watchId` assignment that runs immediately after, leaving
the UI stuck showing "watching" after an instant failure. Fixed with a
per-attempt token that ignores the assignment when a synchronous error has
already fired.

A first version of the accuracy-aware off-route test used a naive due-north
displacement instead of a true route-perpendicular one, producing an
uncontrolled offset that didn't actually straddle the two tolerance bands
being tested. Rewritten using the same perpendicular-unit-normal method as the
route-geometry tests.

---

## Route geometry

| check | result |
|---|---|
| Declared points | 69,130 |
| Route length | exactly 1,187.147 km |
| Distance source | authoritative array from the raw GPX, not recomputed from rounded coordinates |
| On-route projection offset | < 1.0 m |
| 250 m perpendicular displacement | median 250 m |
| Projection vs brute force over all 69,130 points | max delta **0.000 m** |
| 4.5 km / 10 km / 900 km displaced positions | all project correctly; none return null or default to km 0 |

Display simplification, measured against the full track:

| zoom | points | max error |
|---|---:|---:|
| ≥ 13 | 6,109 | 8.00 m |
| 10–12 | 2,658 | 34.97 m |
| < 10 | 1,007 | 139.96 m |

Simplified geometry is used only for drawing. Projection, kilometre, offset
and elevation always use all 69,130 points.

## Elevation

Ascent by smoothing window, computed with the corrected true-distance-weighted
integral (piecewise-linear elevation, integrated exactly over ±window metres
via the trapezoid rule with exact partial end segments — not a per-point
average):

| window | ascent |
|---:|---:|
| none | 8,238 m |
| ±100 m | 6,879 m |
| ±250 m | 5,458 m |
| ±500 m | 4,392 m |
| **±150 m (used)** | **6,294 m** |

The correction changed these numbers from the first pass (e.g. ±100 m was
6,929 m, now 6,879 m) — the old point-averaged method was biased low in dense
stretches and high in sparse ones relative to the true distance average, by up
to 9 m at a single dense/sparse transition, verified against a synthetic route
with realistic point spacing.

## Mobile layout

Tested at the iPhone Air's real CSS viewport (420×912 portrait, 912×420
landscape) and a smaller fallback (375×667).

- sheet starts collapsed, handle opens it, no overlap with the tool column
- map fills the viewport at all three sizes
- smallest interactive target **≥ 44 px**, verified as a hard threshold (not
  40), including `label.row` wrappers
- no page errors at any size

`100dvh` with a `100vh` fallback; safe-area insets on the tool column, sheet
and scroll padding; `touch-action:none` on the profile strip.

## Geolocation (mocked)

All scenarios use a real `navigator.geolocation` stub, not just UI-only
assertions:

- **success** — fix requested through `watchPosition`, which also supplies the initial fix; km, accuracy and "watching" state all reflect it
- **permission denied** — correct message, button and stop-control state reset
  correctly even when the error fires synchronously
- **timeout**, **unavailable** — distinct, correct messages
- **start/stop** — `clearWatch` called, UI resets, explanatory message shown
- **accuracy-aware off-route** — the identical 150 m true offset is flagged
  "OFF ROUTE" at ±10 m GPS accuracy and *not* flagged at ±150 m accuracy
- **insecure context** — warning shown, geolocation APIs never called (0 calls
  verified), button stays unpressed

## Offline and service worker

| check | result |
|---|---|
| SW scope | `/routeboard/` |
| Cache name | `routeboard-<12-hex build hash>`, hash includes `sw.js`'s own source |
| Precached | shell, application/Leaflet/MapLibre runtimes, `data.json`, CSS, licences, manifest, icons |
| Offline reload | route, ahead list and route length all intact, no errors |
| Tiles cached | **no** — provider policy |
| **Real second-build update** | banner appears from an actual rebuild (not simulated); reload happens on `controllerchange`; build hash changes; old cache is gone, exactly one cache remains |

Single-file fallback opened from `file://` with every network request
blocked: route, 9,642 points, categories and ahead list all render; no service
worker registers; no page errors.

## Links, phones, attribution

- every phone link matches `tel:+?digits`; 18 features expose more than one
  separately dialable number (the recovered secondary/mobile numbers)
- external links carry `rel="noopener noreferrer"`
- Apple Maps and OsmAnd handoffs present; **OsmAnd URL scheme not
  device-tested**
- copy-coordinates fallback present
- no script content reaches popups
- OSM attribution links to `openstreetmap.org/copyright` on every basemap
- OpenTopoMap attribution includes the full required credit line: map data
  (OSM + SRTM) and map style (OpenTopoMap, CC-BY-SA), each linked
- CyclOSM and Esri attribution updated to their published/standard text —
  Esri's is a static abbreviated credit; see "Known trade-offs"

Money and camping classification, unchanged from the first pass and still
correct: only `atm_confirmed` and `bank_atm_confirmed` count as confirmed cash;
cemetery water stays `cemetery_unverified`; class labels for all five money
states are present in the shipped bundle.

---

## Device-dependent — not tested here

1. **Geolocation on iOS 27 beta**, in Safari and via "Open as Web App".
   Feature-detected throughout, never version-sniffed. There are credible
   developer reports that iOS 26.0.1 broke geolocation for *installed*
   standalone PWAs while Safari itself kept working — that's the concrete
   reason Safari, not installation, is the primary supported path here.
2. **`osmandmaps://` handoff** — not verified on a device.
3. **The "Open as Web App" toggle itself** (iOS 26+, on by default in the Add
   to Home Screen sheet) — its interaction with this specific manifest.
4. **Icon rendering** on the actual Home Screen / app switcher.
5. **Real GPS accuracy and drift**, and the ambiguity hint in the field.
6. **Safari's collapsing/expanding toolbar** against `100dvh` in practice.
7. **VoiceOver.** Roles, labels and focus order are in place, but no
   screen-reader pass was run.
8. **Battery** over a real riding day.
9. **OpenFreeMap dark rendering on iPhone WebGL**, including labels, attribution,
   rotation changes and fallback on a weak mobile connection.
10. **Ride-follow feel with real GPS**: stable zoom, route-ahead framing,
    touch-pan pause, ◎ resume and no camera movement after Stop/manual takeover.
11. **Device heading quality.** The indicator is deliberately absent when iOS
    supplies no heading; its stability while cycling cannot be inferred from a stub.

## Known trade-offs

- `data.json` is 2.9 MB uncompressed, ~570 KB gzipped (GitHub Pages serves it
  compressed). One download, then cached.
- Esri World Imagery attribution is a static, abbreviated credit rather than
  their dynamically-fetched per-tile source list, which would need an extra
  network call per view to retrieve properly; documented rather than
  implemented, since satellite is one of several basemaps and not the default.
- POI tags are trimmed to a useful subset in the shipped bundle; the full OSM
  tag set stays in `app-data.json`.
- No offline basemap. The dark style and all provider tiles remain online-only;
  the cached route, POIs and application fall back to the plain grid. OsmAnd
  already carries an offline map; see the architecture
  decision recorded earlier in this project's history.
- The board draws simplified geometry at low zoom (up to 140 m visual error);
  every number it reports still comes from the full 69,130-point track.
