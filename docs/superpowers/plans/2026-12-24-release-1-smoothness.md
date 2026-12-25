# Release 1: Smoothness Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The ship and page start moving together, page changes no longer visibly freeze, Abort works by mouse throughout a jump, and the console is readable in flight.

**Architecture:** The cruise camera swaps its hard document-edge clamp for a soft one. The script starts at `document-start`, but only to draw a light cover during an active jump; `init()` still waits for the DOM. `resume()` brings the ship in once frames are steady.

**Tech Stack:** Vanilla JS fragments in `src/`, built by `scripts/build_userscript.py`; throwaway Playwright harness.

**Spec:** `docs/superpowers/specs/2026-12-24-smoothness-and-polish-design.md` (Release 1 only; Release 2 gets its own plan)

## Global Constraints

- Edit `src/` only, then rebuild `wikinaut.user.js` and commit both. New fragments go in `src/manifest.txt`; `init.js` stays last.
- Nothing in `src/fx/` calls `Phase.set`, `setStatus`, `Storage.save/clear` or `.click()`.
- `planHop`, exact landing and the frame guard are unchanged. No flight duration cap.
- Every new wait in a flight exits on abort. Holds go through `beat()`; time limits on machine work do not.
- Prefetch, never prerender. One color setting. Reduced motion gets no cover.
- At most two animated cover layers, no `mix-blend-mode` and no `will-change` (measured to stall the jump).
- No deploys. Do not push or open a PR unless asked.

## Review Focus

1. Pressing Back after a jump: the restored page must not be stuck under a jump veil (Task 2).
2. Abort after the link is clicked but before the next page opens: stay on this page (Task 2).
3. A page that stalls while loading: the cover removes itself and the article is readable (Task 3).
4. A jump through a redirect link such as `/wiki/NYC`: the cover still appears (Task 3).
5. An article too short to scroll: takeoff and landing still work (Task 1).

## Harness

`H=/private/tmp/claude-501/s/259156391750/scratchpad/harness` holds `fly.js` and `sync.js`. If it is gone, rebuild it from the `playtest-harness` memory. It is never committed. Timing runs are sequential, on mains power, with Unity batch jobs idle; check `pmset -g batt` and `uptime` first, and ask the user rather than stopping their processes. Tests that don't measure time may run in parallel.

---

### Task 1: Blended takeoff

**Files:**
- Modify: `src/util/anim.js`, `src/config.js`, `src/engine/traversal.js` (`cruiseToLink`)
- Test: `$H/knee.js`, `$H/takeoff.js`

**Interfaces:**
- Produces: `softClamp(value, min, max, knee) -> number`; `CONFIG.cameraKneePx = 180`

- [ ] **Step 1:** Create branch `feat/smooth-flight` and commit the spec and this plan. Save `git show main:wikinaut.user.js` as `$H/before.user.js`. Make `fly.js` read the script path from `SCRIPT`, and add `EARLY=1` to inject through `addInitScript` instead of on `domcontentloaded`.
- [ ] **Step 2: Write `knee.js`,** which extracts `softClamp` from the built file and asserts, for `knee = 180`, range 0 to 5000:
  - `softClamp(-180) === 0`, `softClamp(0) === 45`, `softClamp(180) === 180`, `softClamp(2500) === 2500`, `softClamp(5180) === 5000`
  - in 1px steps from -400 to 5400, the output never decreases, never leaves 0 to 5000, and its slope changes by under 0.01 per step
  - with `max = 0` it always returns 0; with `max = 100` it stays within 0 to 100
- [ ] **Step 3: Write `takeoff.js`.** For the first 1.5s of a cruise it takes the ship's on-screen speed over 50ms chords and fails if two adjacent chords differ by more than `max(0.3 * speed, 60)` px/s.
- [ ] **Step 4:** Run both. Expected: `knee.js` fails (no `softClamp`), and `takeoff.js` fails on `before.user.js` with a change near 480px/s at speed 550.
- [ ] **Step 5: Implement `softClamp`.** The knee is a quadratic blend, so slope runs 0 to 1 continuously and the ship never overshoots its riding line:

```js
const k = Math.min(knee, (max - min) / 2);
if (k <= 0) return clamp(value, min, max);
const rise = (x) => (x <= -k ? 0 : x >= k ? x : ((x + k) * (x + k)) / (4 * k));
return value < (min + max) / 2 ? min + rise(value - min) : max - rise(max - value);
```

- [ ] **Step 6:** In `cruiseToLink`, use `softClamp(…, 0, maxScroll, CONFIG.cameraKneePx)` for both `offset0` and `follow`. Leave the final `clamp(camera, 0, maxScroll)` and the reduced-motion path alone.
- [ ] **Step 7:** Rebuild and rerun. Expected: both pass at speeds 100, 550 and 1200, for a link near the top, one near the bottom, a start below the riding line, and an article shorter than the window. The landed ship center is within 1px of the link center.
- [ ] **Step 8:** Commit `fix: start the page and ship moving together`.

### Task 2: Abort during jumps, readable console

**Files:**
- Modify: `src/styles.js`, `src/state.js`, `src/engine/traversal.js`, `src/fx/transition.js`, `src/ui/panel.js` (`bindEvents`)
- Test: `$H/abort.js`

**Interfaces:**
- Produces: `runtime.navigating: boolean`, true from just before `link.click()` or `location.assign()`

- [ ] **Step 1: Write `abort.js`,** using real `page.mouse.click` at the Abort key's center. In each case the URL stays the same, status reads `Flight aborted. Course held; press Launch to resume from here.`, the jump layer is empty within 100ms, and Launch is enabled within 1.5s:
  - during `data-jumping="true"`, before the hyperspace field and during it
  - after the link click, with the next document's response delayed 2s through `page.route`
  - after an emergency URL jump, delayed the same way
  - Back to a page restored from the back-forward cache mid-flight. Dispatch `new PageTransitionEvent('pageshow', {persisted: true})` if headless Chrome won't cache the page.
- [ ] **Step 2:** Run it. Expected: the jump cases fail because the console ignores the mouse.
- [ ] **Step 3: Styles.** Remove the `data-flying` 0.78 opacity rule. While `data-jumping="true"`: the panel keeps `pointer-events: none` but loses its background, border, shadow and corner screws; children other than `#wikinaut-begin-button` go to opacity 0.08; that button stays fully visible with `pointer-events: auto`.
- [ ] **Step 4: Engine.** Set `runtime.navigating` before both navigations, and reset it in `beginWalk`. In `abort()`, when it is set, call `window.stop()`, reset it, and call `settleAbort()`, because the flight loop has already ended. In `tearThrough`, call `Traversal.checkpoint()` after `ensureInView` and after each sleep, so an abort can't redraw the field.
- [ ] **Step 5: Back button.** On `pageshow` with `event.persisted` while `inFlight()`, set `runtime.navigating = true` and call `Traversal.abort()`.
- [ ] **Step 6:** Rebuild and rerun. Expected: all pass. Take an in-flight screenshot and confirm no article text shows through the console.
- [ ] **Step 7:** Commit `fix: keep Abort clickable through a jump and the console readable in flight`.

### Task 3: Covered page change

**Files:**
- Create: `src/fx/jump-cover.js` (in the manifest after `fx/portal.js`)
- Modify: `src/header.js`, `src/init.js`, `src/config.js`, `src/styles.js`, `src/util/anim.js`, `src/engine/traversal.js`, `src/fx/transition.js`
- Test: `$H/cover.js`

**Interfaces:**
- Consumes: `runtime.navigating` (Task 2)
- Produces:
  - `JumpCover.show({x, y, onAbort}) -> void`, `JumpCover.hide() -> void` (safe to repeat; fades over `beat(260)`, then removes the element)
  - `steadyFrames({count = 5, maxFrameMs = 50, limitMs = 900}) -> Promise<void>`: resolves after `count` consecutive frames under `maxFrameMs`, or at `limitMs`; rejects with `FlightAbandoned` on abort
  - `JUMP_VEIL_CSS`, a string constant above `CSS` in `styles.js`
  - route state field `jumpAt: number` (`Date.now()`); `CONFIG.coverMaxAgeMs = 15000`, `CONFIG.coverLimitMs = 6000`

- [ ] **Step 1: Write `cover.js`,** run with `EARLY=1`, asserting:
  - a two-hop flight shows `#wikinaut-jump-cover` before `DOMContentLoaded` on each new page, and it is gone once the ship is cruising or has arrived
  - a redirect-link hop also shows it
  - no cover on an ordinary page load, with an inactive saved course, with `jumpAt` older than 15s, or under reduced motion
  - with the page's HTML stalled partway, the cover is gone 6s after it appeared
  - a mouse click on Abort works both before and after the console exists, leaving the course ready to resume and the article uncovered
  - an off-course landing and a thrown scan error both remove the cover
- [ ] **Step 2:** Run it. Expected: fails, no cover element.
- [ ] **Step 3: Early start.** Set `@run-at document-start`. End `init.js` with a cover check, then `init()` right away if `document.readyState !== 'loading'`, else on `DOMContentLoaded`. The check loads settings and shows the cover only when the saved route is active, `jumpAt` is under `coverMaxAgeMs` old, and motion is allowed. If `document.documentElement` is still null, wait for it with a `MutationObserver` on `document`.
- [ ] **Step 4: Save `jumpAt`** in both `saveRoute` calls that precede a navigation. Later saves drop it.
- [ ] **Step 5: `JumpCover`.** It is appended to `document.documentElement` with its own `<style>` holding `JUMP_VEIL_CSS`, since the main styles don't exist yet. `pointer-events: none`, z-index 2147482999, just under the console.
  - Look: an opaque veil in Wikipedia's page color (`#ffffff`; `#101418` under `html.skin-theme-clientpref-night`, or `-os` with a dark system), a fading bloom at the entry point, and two star layers drifting outward in the player's color. Animate only `transform` and `opacity`, so it keeps moving while the page is busy.
  - It has its own Abort button at bottom center until the console exists. `onAbort`, supplied by `init.js`, saves the route as inactive and hides the cover; `init()` then offers it as a saved course.
  - It removes itself after `coverLimitMs`.
- [ ] **Step 6: Departure match.** In `renderHyperspace('depart')`, fade the same veil in over the last 40% of the jump, so the old page ends on the look the new one opens with. Arrivals don't get one.
- [ ] **Step 7: Arrival order.** In `resume()`, start the link scan, then `await steadyFrames()` and `checkpoint()` when there is an `entry`, then call `Transition.arrive` and `JumpCover.hide()` together. Also hide it in `resume()`'s `finally`, and in `init()` when no active flight will resume.
- [ ] **Step 8:** Rebuild and rerun `cover.js`, `abort.js` and `takeoff.js`. Expected: all pass. Review screenshots across the page change in light and dark mode for any blink.
- [ ] **Step 9:** Commit `feat: cover the page change until the next article settles`.

### Task 4: Acceptance and release notes

**Files:**
- Modify: `src/header.js` (`@version 1.2.0`), `CLAUDE.md`, `wikinaut.user.js`

- [ ] **Step 1: Before and after.** Fly Cat → Aristotle → Philosophy with both builds, three runs each at 1x and 4x throttle. Required at 1x: no frame over 50ms while the ship is visible during arrival, and the cover appears well before the ship did in the old build. Report 4x results as measured. If the 1x target is missed, stop and show the numbers rather than loosening it.
- [ ] **Step 2: Full journeys.** One long article, one emergency URL jump, one collapsed-navbox link, and one reduced-motion flight all arrive with no console errors.
- [ ] **Step 3: Update `CLAUDE.md`:** the soft camera edge, early start versus `init()`, the cover's rules and limits, `runtime.navigating`, and Abort staying clickable during jumps.
- [ ] **Step 4: Run the checks.** Each must pass, and the grep must print nothing:

```bash
python scripts/build_userscript.py && python scripts/build_userscript.py --check && node --check wikinaut.user.js
grep -rn 'Phase\.set\|setStatus\|Storage\.\(save\|clear\)\|\.click()' src/fx/ | grep -v ':\s*//'
```

- [ ] **Step 5:** Commit `docs: release 1.2.0 smoothness notes` and show the user the before and after numbers.
