# iPhone Air checklist

Ten minutes. Tap **Info → Copy diagnostic report** at the end and send me the
text.

## In Safari, at the hosted https URL — do this first, it's the primary path

1. Page loads, orange route drawn, bottom bar reads a kilometre figure.
2. Drag the bottom bar up. Tabs respond. Text is readable without pinching.
3. **Tap ◎.** Does iOS ask for permission?
   - asked and allowed → does "km …" appear with a GPS ± figure, **and does
     the map jump to you** at a zoom where you can see the route and nearby
     dots? (This is the new behaviour — report the zoom if it feels wrong.)
   - refused or nothing happened → note the red message text exactly, and
     confirm the map did **not** move anywhere
3a. **Pan away** deliberately while tracking, then wait for a few GPS updates.
    The map must stay where you put it, the location control should say that
    follow is paused, and the km/accuracy should keep updating — report if GPS
    stops or the camera snaps back.
3b. **Tap ◎ again.** It must recentre on you and must **not** stop tracking
    (Stop GPS should still be visible). Then walk or ride far enough for a few
    fixes: the camera should advance with you at the same zoom, biased slightly
    toward the route ahead rather than leaving you at the top edge.
3c. If you can, test somewhere with poor signal (indoors, dense trees). With a
    large ± figure the view should be **wider**, not tighter.
4. Tap **Stop GPS**. Confirm the button changes to a dashed outline, the
   message says the last position is kept, and ahead distances still work.
5. Tap **⊕**. A purple dot should drop at the map centre and the ahead list
   update.
6. Profile tab: drag a finger across the profile. Does the readout track, and
   a dot move on the map? Lift → does the pin stay and **Show on map**
   enable? Now lift your finger off the strip entirely (not just release) —
   does the marker stay put at the pin rather than jumping anywhere?
7. Tap a campsite dot. Tap its phone number — does the dialler open with the
   number intact? Tap **Website**, then **Apple Maps**, then **OsmAnd**
   (this last one is the untested handoff — tell me exactly what happens,
   including if nothing happens at all).
8. Rotate to landscape and back. Anything clipped or overlapping? The board
   should stay in the bottom-sheet layout in landscape too, not switch to a
   sidebar.
9. Scroll the sheet so Safari's toolbar collapses. Does the layout survive?

## Markers, legend and notices

7a. Open **Info → Legend**. Every toolbar icon and every marker style should be
    listed. Compare a few dots on the map against it — a solid green dot is a
    confirmed tent pitch, a hollow one is not usable, a small dotted blue ring
    is a cemetery where a tap is *not* confirmed.
7b. With no position set, open **Ahead**. It must say the distances are from
    route start. Tap ⊕ or ◎ — that note must disappear.
7c. Hover is not available on iPhone; confirm the legend covers everything you
    would otherwise want a tooltip for. If anything is unclear, tell me which.

## Offline

10. Reload once with signal, then enable **Airplane Mode** and reload again.
    Route, points, profile and ahead list should all still be there, with a
    "No background map" notice.

## Release D — dark map, ride follow, night and power

10a. Open **Info → Appearance**. Check System, Light and Dark:
   - the sheet, toolbar, position card, profile and form controls all change;
   - the route/POI classification remains understandable on the basemap;
   - close and reopen the Home Screen app: the chosen setting should remain;
   - choose System, then change the iPhone appearance: the board should follow.
   Now open **Layers** with System/Dark active:
   - Auto should say and show **Dark (OpenFreeMap)**, with readable roads/labels
     and OpenFreeMap/OpenMapTiles/OpenStreetMap attribution;
   - choose Cycling, switch Light/Dark, and confirm the explicit Cycling choice
     is not overridden;
   - choose Auto again and confirm it follows appearance and remains selected
     after reopening the app;
   - with weak/no signal, the board should fall back to Cycling or the plain
     grid without losing the route, markers, GPS or Ahead information.
10b. In Dark mode, scrub and pin on the elevation profile. Its line, fill and
    cursor must remain clear, and no text or control should disappear.
10c. With live GPS following, check portrait and landscape, then pan and zoom.
    Camera movement must pause while GPS stays live; ◎ must resume it. If iOS
    supplies a heading, a short blue direction line should appear; no line is
    expected when heading is unavailable. Stop GPS and then choose ⊕ in a
    separate run: neither may allow a late fix to move the camera.
10d. Open **Info → Screen**. With **Keep screen awake while tracking** on:
   - before GPS starts, the text should say it is ready, not active;
   - after a valid GPS fix, it should say active where iOS supports Wake Lock;
   - leave the phone untouched for longer than the normal Auto-Lock interval;
   - tap **Stop GPS**: the active claim must disappear immediately;
   - start GPS again, then choose ⊕: manual takeover must release it too;
   - lock the phone manually: it must still lock (expected and required).
10e. If iOS says the API is unsupported or releases the lock, confirm GPS and
    ahead distances continue normally. Copy the diagnostic report and include
    `wakeLockSupported`, `wakeLockActive`, `wakeLockLastEvent` and any error.
10f. Open **Info → Offline storage**. Note the initial status. Press **Ask the
    browser to keep offline data** once; report whether it becomes Granted,
    Not granted or Unsupported. No result is a promise that iOS will never
    evict data, so the Airplane Mode reload remains the decisive field check.
10g. At the top of Info, confirm **Release E** shows the same 12-character
    build marker as **Copy diagnostic report** and contains no personal ferry
    booking reference.

## Release E — field readiness

10h. With no position, open **Ahead → Nearby**. It must ask for a GPS or manual
     position rather than silently measuring from the route start. Set a
     position, hide Camping in Layers, then return to Nearby: a nearby tent
     pitch should still be searchable because visible layers are independent
     from service search. Every Nearby result must say **straight line**.
10i. Read **Drinking-water outlook**. It should say whether the next mapped gap
     over 25 km is ahead or already under way, and must call the data a
     snapshot rather than promise that water works. Change Layers → Maximum
     distance from route and confirm the outlook recalculates.
10j. In **Ferry readiness**, confirm the default is Tue 18 Aug 2026 at 16:30,
     the official cyclist cutoff is 15:30 and the safer planning target is
     15:00. The remaining distance should change after setting your position.
     Open Adjust planning target, temporarily choose 16 Aug if useful, then
     press **Use booked 18 Aug plan** to restore the real booking.
10k. Open **Coastal and camping buffer near Cherbourg**. Check Fermanville,
     Barfleur, Collignon and Jonville; try Show on map, Apple Maps and one
     Official info link. Treat every displayed distance as straight-line and
     verify the site/road distance separately before relying on it.

## Optional — "Open as Web App"

iOS 26 added a per-site toggle in the Add to Home Screen sheet, on by
default, that opens the site full-screen with no Safari address bar. It's
separate from the older meta-tag mechanism (which this board no longer uses).

11. Share → Add to Home Screen. Note whether an **"Open as Web App"** toggle
    appears, and leave it on. Open the icon from the Home Screen.
    **Then test ◎ again from there.**
    If GPS works in Safari but not from the Home Screen icon, that matches a
    known iOS 26+ issue — tell me and we'll keep Safari as the way you use it
    day to day.

## Emergency fallback — experimental, skip if you're short on time

12. In Files, tap `route-board-offline.html`. It'll open some way — probably
    a Quick Look preview first. Look for a way to open it as a full page (a
    share icon, "Open in...", or similar); whatever your Files app actually
    offers, since this isn't confirmed for iOS 27. Try that route if one
    exists. Expect the route to work regardless, and GPS to be refused
    (expected on a local file — that's not a bug to report). Confirm ⊕ still
    works as the position fallback.

    This file is a last resort for when hosting itself is unreachable, not an
    equivalent alternative to reach for normally — **the hosted version above
    is the one to actually rely on.**
