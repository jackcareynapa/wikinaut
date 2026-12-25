# Wikinaut: smoothness first, then look and feel

Status: approved 2026-12-24

## Why

Flights sometimes feel poor: the animation chops between pages, and the ship and the page scroll fall
out of step as the ship starts moving. Fix that first, then make the console and arrival look better.

## What was measured

Throwaway Playwright flights on live Wikipedia, M2 Mac, 550px/s unless noted.

- **Takeoff.** For the first 0.8s the ship accelerates to about 490px/s on screen while the page does
  not scroll. Within 1-2 frames the ship stops on screen and the page jumps to about 530px/s. Same
  result at 1x and 4x CPU throttle. Cause: `cruiseToLink` clamps `follow` hard at 0, so the camera
  waits for the ship to reach the comfort line.
- **Page change.** 8 of 9 arrivals dropped frames as the ship appeared (gaps of 100-700ms; several of
  those runs were on low battery, on a busy machine, or taking screenshots). About 115ms remained in
  the 60fps runs. The ship appeared 1.0s after the click at 1x and 3.0s at 4x throttle.
- **Not a problem.** After takeoff the ship holds its screen position to about 1px. Charting took
  0.09-0.68s over 13 searches.
- **Environment.** The same harness ran at 30fps on low battery and 60fps while charging. Compare
  before and after only on mains power, on a quiet machine.

## Approaches considered

- **A. Two releases, smoothness first (chosen).** Relief soonest, and smoothness can be judged alone.
- **B. One release.** One update, but harder to trace a flight that feels wrong.
- **C. Load articles in place, without navigating.** Could remove the gap, but risks Wikipedia's own
  scripts and Back button, and stops clicking through real pages. Reconsider only if A falls short.

## Release 1: smoothness

1. **Blended takeoff.** Replace the hard clamp with a soft knee, so the page starts scrolling gently
   while the ship is still settling onto the comfort line. Apply the same knee at the bottom of the
   document, where the code has the same clamp. Keep the frame guard, exact landing and `planHop`.
2. **Covered page change.** During a flight, show a light starfield as soon as the next page opens.
   Bring the ship in once the page is loaded and frames have settled, with a short time limit so a busy
   page can't hold it. The link scan runs under the cover.
   - The cover appears only for an active flight, and always removes itself, including on errors.
   - It carries on from the departure flash, with no dark or white blink between them.
   - It needs a small early-start piece. The rest of the script still starts when it does today.
   - Under reduced motion, use a plain still cover or none.
3. **Abort works by mouse throughout a jump.** The rest of the console may fade; Abort stays visible
   and clickable, including over the cover.
4. **Readable console in flight.** Make it effectively opaque, so article text doesn't show through.
   The ship already flies above it.

## Release 2: look and feel

1. **Star chart.** Use the full plate width, with larger and longer names. Show flown, current and
   upcoming legs differently. Draw the course once when charted; on later pages animate only the leg
   just flown.
2. **Minimizable console.** A small docked tab, remembered across pages and sessions. It opens for a
   flight and returns to its previous state afterwards.
3. **Trail.** Hold up on white pages, and stay a continuous ribbon at high speed and low frame rates.
   Check it in Wikipedia's dark mode, which has not been tested yet.
4. **Arrival.** A stronger finale with a recap of route, jumps and flight time. Shown once and
   dismissible; nothing is saved after it closes.
5. **Routes.** Replace the slow duplicate check with a set, leaving the search itself unchanged. The
   server returns up to 6 varied routes plus the true total, and the console shows both numbers.
   Older self-hosted backends without the total must keep working.

## Not included

Flight history, a copy or share button, sound, varied jump styles, and approach C.

## Limits

- One color setting; everything else derives from it.
- No cap on flight duration. Flight speed keeps following the player's setting.
- Bidirectional search, in Python.
- Reduced motion is respected everywhere.
- Nothing in `src/fx/` changes phase, status or storage, or clicks links.
- Prefetch the next article, but never prerender it.
- Any new wait in a flight must be abortable, and any new hold scales with the speed setting.

## How each item is checked

All frontend items are flown on live Wikipedia, before and after, at 1x and 4x throttle, three runs each.

- **Takeoff:** ship and page speeds both change gradually, with no jump from one frame to the next.
  Test starts above and below the comfort line, targets near the top and bottom, and slow and fast
  settings. Landings stay exact.
- **Page change:** no frame over 50ms while the ship is visible during arrival at 1x, and the cover
  appears well before the ship does today. Test a stalled page, an abort under the cover, and an
  ordinary page load, which must never show the cover.
- **Abort:** a real mouse click works at every stage of a jump, and the page does not change.
- **Look and feel:** screenshots in light and dark mode, wide and narrow windows, 2 to 6 stops and
  long titles, plus a keyboard-only and a reduced-motion pass.
- **Backend:** `pytest tests/`, with new tests for duplicates, variety, the cap and the true total.
- **Always:** the userscript build check, `node --check`, `pycodestyle`, and the FX boundary check.

## Rollout

Each release gets its own branch, version bump and `CLAUDE.md` update. Deploying the backend change is a
separate step that needs its own go-ahead.

## My calls, open to change

- Every jump keeps the same look, because smoothness matters more here than variety.
- The console is opaque in flight rather than smaller.
- The console opens itself for a flight even if it was minimized.
- The route limit stays at 6.

## Left to the builder

The knee's shape, the settle test and its time limit, the starfield's exact look, and how varied routes
are picked.
