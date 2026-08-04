#!/usr/bin/env python3
"""
build.py — turn route-full.gpx + app-data.json into the Route Board payload,
then assemble dist/ for GitHub Pages and a self-contained fallback.

    python3 build.py --gpx route-full.gpx --data app-data.json \
                     --summary summary.json --provenance provenance.json \
                     --base /routeboard/

Everything is deterministic and offline. Standard library only.
"""

import argparse
import base64
import hashlib
import json
import math
import os
import re
import shutil
import sys
import xml.etree.ElementTree as ET
from collections import Counter, OrderedDict

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(HERE, "src")

# ---------------------------------------------------------------------------
# geometry
# ---------------------------------------------------------------------------

def read_gpx(path):
    root = ET.parse(path).getroot()
    pts, ele = [], []
    for e in root.iter():
        if e.tag.split("}")[-1] != "trkpt":
            continue
        pts.append((float(e.get("lat")), float(e.get("lon"))))
        v = None
        for c in e:
            if c.tag.split("}")[-1] == "ele":
                v = float(c.text)
        ele.append(v if v is not None else (ele[-1] if ele else 0.0))
    return pts, ele


def haversine(a, b):
    R = 6371008.8
    p1, p2 = math.radians(a[0]), math.radians(b[0])
    dp, dl = p2 - p1, math.radians(b[1] - a[1])
    h = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * R * math.asin(math.sqrt(h))


def _enc(v, out):
    v = ~(v << 1) if v < 0 else (v << 1)
    while v >= 0x20:
        out.append(chr((0x20 | (v & 0x1F)) + 63))
        v >>= 5
    out.append(chr(v + 63))


def encode_polyline(seq, precision=5):
    f = 10 ** precision
    out, pl, plo = [], 0, 0
    for la, lo in seq:
        ila, ilo = round(la * f), round(lo * f)
        _enc(ila - pl, out)
        _enc(ilo - plo, out)
        pl, plo = ila, ilo
    return "".join(out)


def encode_ints(vals):
    out, prev = [], 0
    for v in vals:
        iv = int(round(v))
        _enc(iv - prev, out)
        prev = iv
    return "".join(out)


def decode_check(str_):
    f, out, i, lat, lon = 1e5, [], 0, 0, 0
    while i < len(str_):
        for k in range(2):
            shift, result = 0, 0
            while True:
                b = ord(str_[i]) - 63; i += 1
                result |= (b & 0x1F) << shift; shift += 5
                if b < 0x20: break
            d = ~(result >> 1) if result & 1 else (result >> 1)
            if k == 0: lat += d
            else: lon += d
        out.append((lat / f, lon / f))
    return out


def perp(p, a, b):
    """Perpendicular distance in metres, local equirectangular."""
    lat0 = math.radians((a[0] + b[0]) / 2)
    mx, my = 111320.0 * math.cos(lat0), 110540.0
    px, py = p[1] * mx, p[0] * my
    ax, ay = a[1] * mx, a[0] * my
    bx, by = b[1] * mx, b[0] * my
    dx, dy = bx - ax, by - ay
    L2 = dx * dx + dy * dy
    if L2 == 0:
        return math.hypot(px - ax, py - ay)
    t = max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / L2))
    return math.hypot(px - (ax + t * dx), py - (ay + t * dy))


def simplify(pts, tol):
    """Iterative Douglas-Peucker returning KEPT INDICES (never recurses deeply)."""
    keep = [False] * len(pts)
    keep[0] = keep[-1] = True
    stack = [(0, len(pts) - 1)]
    while stack:
        i, j = stack.pop()
        if j <= i + 1:
            continue
        worst, wi = -1.0, -1
        a, b = pts[i], pts[j]
        for k in range(i + 1, j):
            d = perp(pts[k], a, b)
            if d > worst:
                worst, wi = d, k
        if worst > tol:
            keep[wi] = True
            stack.append((i, wi))
            stack.append((wi, j))
    return [i for i, k in enumerate(keep) if k]


def max_error(pts, idxs):
    """Largest distance from any original point to the simplified polyline."""
    worst = 0.0
    for n in range(len(idxs) - 1):
        i, j = idxs[n], idxs[n + 1]
        a, b = pts[i], pts[j]
        for k in range(i + 1, j):
            d = perp(pts[k], a, b)
            if d > worst:
                worst = d
    return worst


def smooth(vals, dists, window_m):
    """True route-distance-weighted moving average over +/- window_m.

    The previous implementation averaged the elevation VALUES of every point
    whose cumulative distance fell inside the window -- an average over point
    COUNT, not over distance. Because GPX points are not evenly spaced (dense
    through villages, sparse on open roads), that under-weights exactly the
    stretches where the points are sparse. It was labelled "distance-weighted"
    but was not.

    This instead treats elevation as a piecewise-linear function of distance
    and integrates it exactly: for each point i, e_smooth(i) is the mean value
    of that function over [d_i - window, d_i + window] (clamped to the route),
    computed as integral / interval-length via the trapezoid rule with exact
    partial segments at both ends. Two monotonically-advancing pointers keep
    the whole pass O(n).
    """
    n = len(vals)
    if n < 2 or window_m <= 0:
        return list(vals)
    total = dists[-1]

    # Prefix integral of the piecewise-linear function via the trapezoid rule:
    # I[i] = integral of e(s) ds from 0 to dists[i].
    I = [0.0] * n
    for i in range(1, n):
        I[i] = I[i - 1] + (vals[i - 1] + vals[i]) / 2.0 * (dists[i] - dists[i - 1])

    def value_at(s, seg):
        """Interpolated elevation at distance s, inside segment [seg, seg+1]."""
        d0, d1 = dists[seg], dists[seg + 1]
        if d1 == d0:
            return vals[seg]
        t = (s - d0) / (d1 - d0)
        return vals[seg] + (vals[seg + 1] - vals[seg]) * t

    def integral(a, b, lo_hint, hi_hint):
        """Exact integral of e(s) ds over [a, b], a<=b, using segments
        [lo_hint, hi_hint] as a starting point (both advance monotonically
        across calls in the caller's loop)."""
        lo = lo_hint
        while lo < n - 2 and dists[lo + 1] < a:
            lo += 1
        hi = hi_hint
        while hi < n - 2 and dists[hi + 1] < b:
            hi += 1
        if lo == hi:
            ea, eb = value_at(a, lo), value_at(b, lo)
            return (ea + eb) / 2.0 * (b - a), lo, hi
        ea = value_at(a, lo)
        start_part = (ea + vals[lo + 1]) / 2.0 * (dists[lo + 1] - a)
        middle = I[hi] - I[lo + 1]
        eb = value_at(b, hi)
        end_part = (vals[hi] + eb) / 2.0 * (b - dists[hi])
        return start_part + middle + end_part, lo, hi

    out = [0.0] * n
    lo = hi = 0
    for i in range(n):
        a = max(0.0, dists[i] - window_m)
        b = min(total, dists[i] + window_m)
        if b <= a:
            out[i] = vals[i]
            continue
        area, lo, hi = integral(a, b, lo, hi)
        out[i] = area / (b - a)
    return out


def ascent(vals):
    return sum(max(0.0, vals[i] - vals[i - 1]) for i in range(1, len(vals)))


# ---------------------------------------------------------------------------
# phones — the documented import caveat
# ---------------------------------------------------------------------------

_PAREN = re.compile(r"\([^)]*\)")
PHONE_KEYS = ("phone", "contact:phone", "mobile", "contact:mobile")


def dial_target(raw):
    s = (raw or "").strip()
    if not s:
        return None
    plus = s.startswith("+")
    if plus:
        s = _PAREN.sub(" ", s)          # optional national trunk prefix
    digits = "".join(c for c in s if c.isdigit())
    if len(digits) < 5:
        return None
    return ("+" if plus else "") + digits


def merge_phones(feature):
    """Union of feature['phones'] and every phone-ish tag, deduped by dial target.

    The v2.1 bundle only populated phones[] from the first non-empty of
    phone/contact:phone/mobile, which dropped 23 secondary numbers across 21
    features. This re-derives the full set at build time.
    """
    seen, out = set(), []
    for p in feature.get("phones") or []:
        h = (p.get("href") or "").replace("tel:", "")
        if h and h not in seen:
            seen.add(h)
            out.append({"display": p.get("display") or h, "tel": h})
    for k in PHONE_KEYS:
        for part in (feature["tags"].get(k) or "").split(";"):
            disp = part.strip()
            h = dial_target(disp)
            if h and h not in seen:
                seen.add(h)
                out.append({"display": disp, "tel": h})
    return out


# ---------------------------------------------------------------------------
# POI shaping
# ---------------------------------------------------------------------------

MONEY_LABELS = OrderedDict([
    ("atm_confirmed", "ATM"),
    ("bank_atm_confirmed", "Bank with ATM"),
    ("bank_atm_separate", "Bank, ATM nearby"),
    ("bank_possible_cash", "Bank — ATM not stated"),
    ("bank_no_atm", "Bank, no ATM"),
])
CONFIRMED_CASH = ("atm_confirmed", "bank_atm_confirmed")

SUBTYPE_TAG = {
    "food": ("shop", "amenity"),
    "bike": ("shop", "amenity", "service:bicycle:repair"),
    "health": ("amenity",),
    "rail": ("railway",),
    "ferry": ("amenity", "route"),
    "obstacle": ("highway", "barrier", "ford"),
}

KEEP = ("name", "operator", "description", "note", "opening_hours", "fee", "charge",
        "website", "contact:website", "url", "email", "contact:email",
        "capacity", "capacity:tents", "capacity:persons", "capacity:pitches",
        "shower", "toilets", "drinking_water", "power_supply", "internet_access",
        "reservation", "seasonal", "group_only", "wheelchair", "shelter_type",
        "addr:street", "addr:housenumber", "addr:postcode", "addr:city",
        "duration", "ref", "tents", "camp_site", "backcountry", "caravans")

SAFE = ("http://", "https://")


def website_of(tags):
    for k in ("website", "contact:website", "url"):
        v = (tags.get(k) or "").strip()
        if not v:
            continue
        if v.lower().startswith("www."):
            v = "https://" + v
        if v.lower().startswith(SAFE):
            return v
    return None


def subtype(cat, tags):
    for k in SUBTYPE_TAG.get(cat, ()):
        if tags.get(k):
            return "%s=%s" % (k, tags[k])
    return None


def shape(f):
    t = f["tags"]
    o = {
        "i": f["id"],
        "c": f["cat"],
        "y": round(f["lat"], 6),
        "x": round(f["lon"], 6),
        "k": round(f["km"], 3),
        "o": f["off_m"],
    }
    if t.get("name"):
        o["n"] = t["name"]
    for src, dst in (("tent", "t"), ("avail", "a"), ("shelter", "s"),
                     ("water", "w"), ("money", "m")):
        if f.get(src):
            o[dst] = f[src]
    st = subtype(f["cat"], t)
    if st:
        o["st"] = st
    ph = merge_phones(f)
    if ph:
        o["p"] = ph
    ws = website_of(t)
    if ws:
        o["u"] = ws
    if t.get("opening_hours"):
        o["h"] = t["opening_hours"]
    if f.get("evidence"):
        o["e"] = f["evidence"]
    if f.get("age"):
        o["d"] = f["age"]
        o["ds"] = f.get("age_src", "")
    extra = {k: t[k] for k in KEEP
             if k in t and k not in ("name", "opening_hours", "website",
                                     "contact:website", "url")}
    if extra:
        o["g"] = extra
    return o


# ---------------------------------------------------------------------------

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--gpx", required=True)
    ap.add_argument("--data", required=True)
    ap.add_argument("--summary")
    ap.add_argument("--provenance")
    ap.add_argument("--base", default="/", help="GitHub Pages base path, e.g. /routeboard/")
    ap.add_argument("--out", default=os.path.join(HERE, "dist"))
    ap.add_argument("--report", default=None,
                    help="where to write build-report.json (default: alongside "
                         "build.py). Tests point this at a temp path so a test "
                         "run cannot rewrite the committed report.")
    args = ap.parse_args()

    base = args.base if args.base.endswith("/") else args.base + "/"
    report = {"base": base}

    print("reading %s" % args.gpx)
    pts, ele = read_gpx(args.gpx)
    n = len(pts)
    cum = [0.0]
    for i in range(1, n):
        cum.append(cum[-1] + haversine(pts[i - 1], pts[i]))
    total_km = cum[-1] / 1000.0
    print("  %d points, %.3f km" % (n, total_km))

    with open(args.data, encoding="utf-8") as f:
        bundle = json.load(f)
    feats = bundle["features"]
    print("reading %s: %d features" % (args.data, len(feats)))

    # ---- geometry payload -------------------------------------------------
    poly = encode_polyline(pts, 5)
    elev = encode_ints(ele)
    # Authoritative cumulative distance, computed from the UNROUNDED GPX.
    # Recomputing this in the browser from the 1e-5 polyline inflates the total
    # by ~0.4 km, because coordinate rounding adds perpendicular jitter that
    # lengthens every one of the 69,130 segments.
    cumm = encode_ints(cum)
    levels = []
    for tol in (8.0, 35.0, 140.0):
        idxs = simplify(pts, tol)
        err = max_error(pts, idxs)
        levels.append({"tol_m": tol, "points": len(idxs),
                       "max_error_m": round(err, 2),
                       "poly": encode_polyline([pts[i] for i in idxs], 5)})
        print("  simplify tol %5.0f m -> %5d points, measured max error %.2f m"
              % (tol, len(idxs), err))
    report["simplification"] = [{k: v for k, v in L.items() if k != "poly"} for L in levels]
    rp = decode_check(poly)
    naive = sum(haversine(rp[i - 1], rp[i]) for i in range(1, len(rp)))
    report["distance"] = {"authoritative_km": round(total_km, 3),
                          "naive_from_polyline_km": round(naive / 1000, 3),
                          "note": "the app uses the authoritative array, not the naive sum"}
    print("  distance: authoritative %.3f km, naive-from-polyline %.3f km"
          % (total_km, naive / 1000))

    # ---- elevation --------------------------------------------------------
    smoothing = []
    for w in (0, 100, 250, 500):
        v = ele if w == 0 else smooth(ele, cum, w)
        smoothing.append({"window_m": w, "ascent_m": round(ascent(v))})
    print("  ascent by smoothing window: %s"
          % ", ".join("%sm=%dm" % (s["window_m"], s["ascent_m"]) for s in smoothing))
    report["elevation"] = {"method":
                           "true route-distance-weighted moving average: elevation is "
                           "treated as piecewise-linear in cumulative route distance "
                           "and integrated exactly over +/- window metres (trapezoid "
                           "rule with exact partial end segments), not a per-point "
                           "average; ascent is the sum of positive deltas of the "
                           "smoothed series",
                           "chosen_window_m": 150, "variants": smoothing,
                           "raw_min_m": round(min(ele)), "raw_max_m": round(max(ele))}
    chosen = smooth(ele, cum, 150)
    report["elevation"]["chosen_ascent_m"] = round(ascent(chosen))

    # ---- POIs -------------------------------------------------------------
    shaped, phone_added, phone_feats = [], 0, 0
    for f in feats:
        before = len(f.get("phones") or [])
        s = shape(f)
        after = len(s.get("p") or [])
        if after > before:
            phone_feats += 1
            phone_added += after - before
        shaped.append(s)
    shaped.sort(key=lambda r: r["k"])
    print("  phone merge recovered %d numbers across %d features"
          % (phone_added, phone_feats))
    report["phone_merge"] = {"features_corrected": phone_feats,
                             "numbers_recovered": phone_added}

    classes = dict(bundle["classes"])
    classes["money"] = dict(MONEY_LABELS)
    classes["category"] = {
        "camping": "Campsites", "shelter": "Shelters", "water": "Water",
        "food": "Food", "bike": "Bike", "health": "Health", "money": "Cash",
        "rail": "Rail", "ferry": "Ferry", "obstacle": "Obstacles"}

    summary = {}
    if args.summary and os.path.exists(args.summary):
        with open(args.summary, encoding="utf-8") as f:
            summary = json.load(f)
    prov = {}
    if args.provenance and os.path.exists(args.provenance):
        with open(args.provenance, encoding="utf-8") as f:
            prov = json.load(f)

    payload = {
        "v": 1,
        "generated": bundle.get("generated"),
        "route": {"km": round(total_km, 3), "points": n,
                  "poly": poly, "ele": elev, "cum": cumm,
                  "levels": [{"tol_m": L["tol_m"], "points": L["points"],
                              "max_error_m": L["max_error_m"], "poly": L["poly"]}
                             for L in levels],
                  "sha256": bundle["route"].get("gpx_sha256")},
        "classes": classes,
        "confirmed_cash": list(CONFIRMED_CASH),
        "corridor": bundle["corridor"],
        "attribution": bundle.get("attribution"),
        "provenance": {
            "data_generated": bundle.get("generated"),
            "osm_snapshot": (prov.get("raw_timestamps") or {}),
            "gpx_sha256": bundle["route"].get("gpx_sha256"),
            "gpx_origin": (prov.get("gpx") or {}).get("origin", "UNRESOLVED"),
            "gpx_origin_note": (prov.get("gpx") or {}).get("origin_note", ""),
            "config_fingerprint": prov.get("config_fingerprint"),
            "licence": "ODbL 1.0",
        },
        "summary": {k: summary.get(k) for k in
                    ("features_kept", "by_category", "campsites", "money",
                     "shelters", "water", "sleep_gaps_over_30km")},
        "pois": shaped,
    }

    os.makedirs(args.out, exist_ok=True)
    dpath = os.path.join(args.out, "data.json")
    with open(dpath, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, separators=(",", ":"))
    dsize = os.path.getsize(dpath)
    print("  data.json %.0f KB" % (dsize / 1024))
    report["data_json_kb"] = round(dsize / 1024)

    # ---- assemble dist ----------------------------------------------------
    assets = ["index.html", "app.js", "app.css", "leaflet.js", "leaflet.css",
              "maplibre-gl.js", "maplibre-gl.css", "leaflet-maplibre-gl.js",
              "maplibre-LICENSE.txt", "leaflet-maplibre-LICENSE.txt",
              "manifest.webmanifest", "icon.svg",
              "icon-180.png", "icon-192.png", "icon-512.png", "favicon-32.png"]
    for a in assets:
        shutil.copy(os.path.join(SRC, a), os.path.join(args.out, a))

    # Build hash covers every deployed asset, data.json, AND the sw.js source
    # template itself (pre-substitution). Including sw.js matters: a change to
    # the service worker's own logic, with no other asset touched, must still
    # produce a new BUILD/cache name -- otherwise the browser detects the
    # changed sw.js byte-for-byte (that part is automatic) but our install
    # handler would re-populate the SAME cache name rather than starting a
    # clean one.
    sw_src = open(os.path.join(SRC, "sw.js"), "rb").read()
    buildhash = hashlib.sha256(
        b"".join(open(os.path.join(args.out, a), "rb").read() for a in assets)
        + open(dpath, "rb").read() + sw_src).hexdigest()[:12]
    for a in ("index.html", "manifest.webmanifest"):
        p = os.path.join(args.out, a)
        s = open(p, encoding="utf-8").read()
        s = s.replace("__BASE__", base).replace("__BUILD__", buildhash)
        open(p, "w", encoding="utf-8").write(s)

    sw = sw_src.decode("utf-8")
    sw = sw.replace("__BUILD__", buildhash).replace("__BASE__", base)
    sw = sw.replace("__ASSETS__", json.dumps(assets + ["data.json", "./"]))
    open(os.path.join(args.out, "sw.js"), "w", encoding="utf-8").write(sw)

    open(os.path.join(args.out, ".nojekyll"), "w").write("")
    report["build"] = buildhash

    # ---- self-contained fallback -----------------------------------------
    html = open(os.path.join(args.out, "index.html"), encoding="utf-8").read()
    css = open(os.path.join(SRC, "app.css"), encoding="utf-8").read()
    lcss = open(os.path.join(SRC, "leaflet.css"), encoding="utf-8").read()
    mlcss = open(os.path.join(SRC, "maplibre-gl.css"), encoding="utf-8").read()
    ljs = open(os.path.join(SRC, "leaflet.js"), encoding="utf-8").read()
    mljs = open(os.path.join(SRC, "maplibre-gl.js"), encoding="utf-8").read()
    mlleaflet = open(os.path.join(SRC, "leaflet-maplibre-gl.js"), encoding="utf-8").read()
    ajs = open(os.path.join(SRC, "app.js"), encoding="utf-8").read()
    data = open(dpath, encoding="utf-8").read()
    one = html
    one = one.replace('<link rel="stylesheet" href="leaflet.css">',
                      "<style>%s</style>" % lcss)
    one = one.replace('<link rel="stylesheet" href="maplibre-gl.css">',
                      "<style>%s</style>" % mlcss)
    one = one.replace('<link rel="stylesheet" href="app.css">', "<style>%s</style>" % css)
    one = one.replace('<script src="leaflet.js"></script>', "<script>%s</script>" % ljs)
    one = one.replace('<script src="maplibre-gl.js"></script>', "<script>%s</script>" % mljs)
    one = one.replace('<script src="leaflet-maplibre-gl.js"></script>',
                      "<script>%s</script>" % mlleaflet)
    one = one.replace('<script src="app.js"></script>',
                      "<script>window.RB_INLINE_DATA=%s;</script>\n<script>%s</script>"
                      % (data, ajs))
    one = one.replace('<link rel="manifest" href="manifest.webmanifest">', "")
    # icon files do not exist standalone; inline the SVG as a data URI instead
    # of leaving three <link> tags pointing at PNGs the browser cannot fetch
    icon_svg = open(os.path.join(SRC, "icon.svg"), "rb").read()
    icon_data_uri = "data:image/svg+xml;base64," + base64.b64encode(icon_svg).decode()
    one = re.sub(r'<link rel="apple-touch-icon"[^>]*>\n', "", one)
    one = re.sub(r'<link rel="icon" type="image/png"[^>]*>\n', "", one)
    one = one.replace('<link rel="icon" type="image/svg+xml" href="icon.svg">',
                      '<link rel="icon" type="image/svg+xml" href="%s">' % icon_data_uri)
    one = one.replace('data-standalone="0"', 'data-standalone="1"')
    fb = os.path.join(args.out, "..", "route-board-offline.html")
    with open(fb, "w", encoding="utf-8") as f:
        f.write(one)
    print("  fallback %.0f KB" % (os.path.getsize(fb) / 1024))
    report["fallback_kb"] = round(os.path.getsize(fb) / 1024)

    report_path = args.report or os.path.join(HERE, "build-report.json")
    report_dir = os.path.dirname(os.path.abspath(report_path))
    if report_dir:
        os.makedirs(report_dir, exist_ok=True)
    with open(report_path, "w", encoding="utf-8") as f:
        json.dump(report, f, indent=1, ensure_ascii=False)
    print("\nbuild %s -> %s" % (buildhash, args.out))


if __name__ == "__main__":
    main()
