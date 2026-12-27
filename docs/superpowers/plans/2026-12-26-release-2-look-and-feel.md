# Release 2: Look and Feel Implementation Plan

**Goal:** A readable full-width star chart, a console that tucks away, a trail that shows on white, a real arrival moment, and up to 6 varied routes with the true total.

**Mockups (interactive, private to you):** https://claude.ai/artifact/ST8jRRvgUQMShd6vcGtyGP

**Spec:** `docs/superpowers/specs/2026-12-24-smoothness-and-polish-design.md`, "Release 2"

**Stack:** `src/` fragments built by `scripts/build_userscript.py`; Python/Flask backend; pytest; the Playwright harness.

## Please check these choices

- **Base:** Release 1 is already on `main` and on GitHub, so I'd branch `feat/look-and-feel` from `main`. Version becomes 1.3.0.
- **Chart:** the course is a dotted line, the leg being flown is dashed, and flown legs are solid in your color. Names wrap to two lines, and hovering shows the full title.
- **Minimized tab:** it sits at the console's right edge. With a course saved, it has its own Launch key, which opens the console for that flight only.
- **After an abort or stall** the console stays open on that page, because there's a message to read. The next page goes back to minimized.
- **Arrival:** the ship flies one loop and leaves, then the recap opens inside the console, so it doesn't cover the article. It stays until you close it, chart again or leave the page.
- **Flight time** counts from liftoff to arrival, including page loads. Time spent aborted or stalled doesn't count.
- **How to build it:** I recommend that I do it all in this session, then have one fresh reviewer check the branch. Tasks 2, 3, 4 and 6 share the same console code. The alternative is a new agent and review per task: more thorough, but slower and costlier.

## Global constraints

- Edit `src/` only, then rebuild and commit `wikinaut.user.js` with it. New files go in `src/manifest.txt`.
- Nothing in `src/fx/` calls `Phase.set`, `setStatus`, `Storage.save/clear` or `.click()`.
- At 1x, no frame over 50ms while the ship is visible. Compare against `.superpowers/harness/v120.user.js`, on mains power with load under 12.
- Abort never moves while live: chart height stays 176px on every page, and the recap opens only after the flight.
- One color setting. Holds use `beat()`. Reduced motion gets still versions. BFS stays unchanged except for the duplicate check.
- Local commits only. No push, merge or deploy without your go-ahead.

## Review focus

1. Charting a new course while the arrival loop is playing: the finale must not reset the new course (Task 6).
2. A flight started on 1.2.0 and finished on 1.3.0 has no start time: leave the time out, never show a wrong one (Task 6).
3. A backend that sends no total, or a nonsense one: fall back to the number of paths received (Task 2).
4. Opening a minimized console whose chart was never measured: it must draw at full width (Task 4).
5. Popular pairs with tens of thousands of paths: picking 6 must stay fast (Task 1).

## Task 1: Backend routes

**Files:** create `sdow/route_selection.py`, `tests/test_route_selection.py`; modify `sdow/breadth_first_search.py`, `sdow/server.py`, `tests/test_paths_endpoint.py`

**Produces:** `select_varied_paths(paths, limit=6) -> list`; the `/paths` response gains `pathsCount: int`

- [ ] Write failing tests: 6 or fewer paths come back unchanged; more return exactly 6, starting with the first; routes with no shared middle pages beat near-copies; same input gives same output; 50,000 five-page paths finish in under 1s.
- [ ] Write failing endpoint tests: `pathsCount` is the true total when `paths` is capped, 0 when none exist; `pages` covers only returned paths; the search log still records the true total.
- [ ] Write a BFS test where repeated parent links would create duplicates: each path appears once, in the original order.
- [ ] Replace `current_path not in paths` with a set of tuples. Leave the rest of the search alone.
- [ ] Implement selection: keep path 1, then repeatedly add the path whose middle pages are least used so far, breaking ties by original order. The server applies it after `compute_shortest_paths`, which still returns everything.
- [ ] Run `pytest tests/` and `pycodestyle --config=setup.cfg sdow/ scripts/`. Commit.

## Task 2: Show both numbers

**Files:** `src/engine/routing.js`, `src/engine/storage.js`, `src/state.js`, `src/config.js`, `src/ui/flow.js`, `src/init.js`; harness `routes.js`

**Produces:** `Routing.fetchRoutes() -> {routes, total}`; `runtime.routesTotal`, saved with the route; `courseStatus(route, routes, total) -> string`

- [ ] Write `routes.js` with mocked replies: 6 of 214; 2 with no `pathsCount`; 40 with no `pathsCount` (shows 6 of 40); `pathsCount` of `"x"` or 1 with 6 paths (falls back); a reload keeps the total. Run it and see it fail.
- [ ] Implement. Use `pathsCount` only if it's an integer no smaller than the routes shown, otherwise `data.paths.length`. Rename the route cache key to `wikinaut:routes:v2`, since its contents change.
- [ ] Copy: `Course locked: 3 jumps. Showing 6 of 214 equally short routes.` The pager reads `Route 1 of 6`.
- [ ] Rerun `routes.js`. Commit.

## Task 3: Star chart

**Files:** `src/fx/star-map.js`, `src/ui/flow.js`, `src/styles.js`, `src/init.js`, `src/engine/traversal.js`; harness `chart.js`

**Produces:** `renderRoute(route, {currentIndex = -1, animate = 'none' | 'course' | 'leg'})`, which replaces the positional arguments at every call site; `StarMap.inkLastLeg()`

- [ ] Write `chart.js`: the chart fills the plate at 1440, 900 and 360px; no two names overlap for 2 to 7 stops with long titles; leg classes are right at each step; stars don't move when paging or advancing; Abort's position is identical across a jump. Run it and see it fail.
- [ ] Lay out in real pixels at the measured width, redrawing without animation when the width changes. Names are 14.5px (12px when narrow). When stops are under 150px apart, alternate them high and low so names get twice the room.
- [ ] Draw one path per leg, classed `flown`, `current` or `upcoming`. Show `current` only in flight.
- [ ] Animate the whole course only from `chartCourse`. Paging and reloads draw it still. After a jump, `resume()` calls `inkLastLeg()` once the ship has arrived, so it doesn't compete with page load.
- [ ] Rerun, and compare light, dark and narrow screenshots with the mockup. Commit.

## Task 4: Minimizable console and button easing

**Files:** create `src/ui/minimize.js`; modify `src/ui/panel.js`, `src/ui/status.js`, `src/state.js`, `src/init.js`, `src/styles.js`; harness `minimize.js`

**Produces:** `Console.minimize()`, `Console.open({remember = true})`, `Console.sync()`; GM key `wikinaut:consoleMinimized`

- [ ] Write `minimize.js`: state survives a new page and a new tab; no flash of the open console on load; tab Launch opens it, flies, and the next ordinary page is minimized again; the minimize key is disabled in flight; keyboard focus moves to the tab and back; toasts and page scroll room are right while minimized; "Reset speed & color" doesn't change it. Run it and see it fail.
- [ ] Implement as in the mockup. The saved state is separate from Settings and changes only when the player minimizes or opens the console.
- [ ] Fix button easing: `#wikinaut-panel > .wikinaut-button` lists the opacity transition plus the four it lost. Check the computed style.
- [ ] Rerun, plus `abort.js`. Commit.

## Task 5: Trail and pale colors

**Files:** `src/fx/trail.js`, `src/util/color.js`, `src/fx/jump-cover.js`, `src/styles.js`; harness `trail.js`

**Produces:** `deriveColorway().onLight`, the player's color darkened to at least 3:1 contrast on white; `pageIsDark()`, using the same rule as the jump veil

- [ ] Write `trail.js`: sample pixels along the ribbon on white and dark pages, at 550 and 1200px/s plus a burn, at 60 and 20fps. Require no gaps, and visible contrast for gold, white and pale yellow. Run it and see it fail on white.
- [ ] Replace the roughly 360 separate strokes with about 10 nested full-length strokes per pass. On light pages, put an `onLight` edge under the bright core; on dark pages, keep the glow.
- [ ] Use `onLight` for the jump cover's stars and bloom on light pages.
- [ ] Force Wikipedia's own dark mode in the harness and assert that its `html` class is set, because the current `dark` flag changes only the system preference.
- [ ] Rerun, then fly one before/after timing pair now rather than waiting for the end. Commit.

## Task 6: Arrival

**Files:** create `src/ui/recap.js`, `src/fx/finale.js`; modify `src/engine/traversal.js`, `src/engine/launch.js`, `src/engine/storage.js`, `src/state.js`, `src/init.js`, `src/ui/flow.js`, `src/ui/panel.js`, `src/util/text.js`, `src/styles.js`; harness `arrive.js`

**Produces:** `Finale.play() -> Promise`; `Recap.show(route, flightMs | null)`, `Recap.close()`; `runtime.flight = {flownMs, launchedAt}`, saved with the route; `formatFlightTime(ms)` giving `41 s` or `1 min 12 s`

- [ ] Write `arrive.js`: jumps and time are right over two hops; time excludes an abort-and-resume gap, including an abort on the jump cover; Close and Escape work; a reload shows nothing; storage is empty afterwards; a minimized console returns to its tab on close; plus Review focus 1 and 2. Run it and see it fail.
- [ ] Start the clock at liftoff, and bank it on abort, stall and cover abort.
- [ ] Fly the loop with the ship and new trail, about 2.1s through `beat()`, kept inside the window. Then hide the ship and open the recap with a fade only. Reduced motion goes straight to the recap.
- [ ] After the finale, continue only if the phase is still `ARRIVED`. Announce the recap to screen readers without moving focus.
- [ ] Rerun and compare with the mockup. Commit.

## Task 7: Acceptance

- [ ] Run every harness suite, `pytest tests/`, the build `--check`, `node --check`, `pycodestyle` and the FX boundary grep.
- [ ] Run `gate.sh`: three flights each, before and after, at 1x and 4x. If 1x goes over 50ms, stop and show you the numbers.
- [ ] Take screenshots in light and dark, wide and narrow, with 2 to 7 stops and long titles. Do a keyboard-only and a reduced-motion pass.
- [ ] Set the version to 1.3.0 and update `CLAUDE.md`. Save this plan in `docs/superpowers/plans/`. Commit.
- [ ] Get the final branch review, fix what it finds, then hand it to you to play. Pushing, merging and deploying the backend each wait for your go-ahead.
