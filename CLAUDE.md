# CLAUDE.md

Guidance for AI assistants (and humans) working in this repository.

## What this project is

**Wikinaut** is a space-themed navigation "game" for Wikipedia. The player opens a
panel on any Wikipedia article, specifies a destination article, and Wikinaut
charts the **shortest link-path** to it. If several equally-short paths exist, the
player chooses one. Then they hit **Launch** and "fly" from page to page, clicking
through the actual links on each live Wikipedia page until they reach the
destination.

## Architecture: this is TWO programs, not one

A browser userscript cannot do the pathfinding itself: the Wikipedia link graph is
several GB and breadth-first search runs over the whole thing. So the project is
split:

1. **Backend (`sdow/`, forked from jwngr/sdow)**: a Python/Flask API server that
   answers shortest-path queries over HTTP. Originally a thin fork, it has since
   diverged: memory-mapped CSR link arrays, SQLite pragmas, an LRU paths cache,
   request-abuse limits, and search-log retention are all Wikinaut's. The search finds
   *all* shortest paths; `route_selection.py` returns up to 6 that differ from each other, plus
   the true total (`pathsCount`). The userscript falls back to counting the paths it received when
   a backend sends no usable total, so older self-hosted backends keep working.
   Deployed to AWS: EC2 behind CloudFront, one CloudFormation stack (see
   `docs/web-server-setup.md`).

2. **Frontend (`src/`, built into `wikinaut.user.js`, the Tampermonkey userscript)**: runs on
   `en.wikipedia.org` article pages. Injects the console panel, takes a
   destination, calls the backend for the path(s), lets the player pick, then drives
   navigation link-by-link. This is the new code unique to this project.

**Request flow:**
panel opens, player types destination, userscript issues
`POST https://<backend>/paths` with JSON body `{"source": <current>, "target": <dest>}`,
backend returns up to 6 varied shortest paths as page-ID sequences, the true total in
`pathsCount`, and a `pages` lookup, panel renders
them as a star map, player picks, Launch, then the ship flies link-by-link, clicking
through the actual on-page links until it reaches the destination.

## Repo layout

```
sdow/             Python package: server.py (Flask app, validation, abuse limits),
                  breadth_first_search.py (the algorithm), database.py,
                  csr_graph.py (memory-mapped link arrays), route_selection.py, helpers.py
scripts/          buildDatabase.sh and friends: download and process Wikipedia dumps into
                  SQLite; build_csr_graph.py (SQLite links to CSR arrays), benchmark_paths.py;
                  build_userscript.py assembles the frontend from src/
src/              Userscript SOURCE, split by layer: ui/ (console, minimized tab, autocomplete,
                  chart flow, arrival recap),
                  engine/ (routing, titles, storage, links, traversal, prefetch), fx/ (ship, trail,
                  star map, hyperspace, finale), util/ (net, geom, anim, color, text), plus config.js,
                  styles.js (the CSS literal), state.js, init.js, and manifest.txt (build order)
sql/              SQLite table schemas
tests/            Backend pytest suite; runs against the mock graph, no network needed
docs/             web-server-setup.md (AWS deploy runbook) and data-source.md (graph build)
infra/aws/        CloudFormation stack (wikinaut.yaml), the API's systemd unit, and the bash the
                  stack's hosts run: build_userdata.sh (graph-build box), host_deploy_app.sh,
                  host_load_graph.sh. Driven by scripts/aws/wikinaut_aws.py
.github/          CONTRIBUTING.md, the Dependabot config, and workflows/ci.yml (userscript
                  build/lint + backend lint/tests on every push and PR)
wikinaut.user.js  GENERATED: the built Tampermonkey userscript. Committed because README
                  and docs link players straight at it for install. Never hand-edit.
Dockerfile        Backend container image (built by `wikinaut_aws.py deploy-app`, pushed to ECR)
requirements.txt  Runtime deps (requirements-dev.txt adds pytest + pycodestyle); setup.cfg is
                  lint config
```

## The build pipeline: the `pagelinks` to `linktarget` schema change

Upstream sdow parsed the Wikipedia `pagelinks` table assuming the **old schema**, where
link target titles lived directly in `pagelinks` (`pl_namespace` / `pl_title`).

**Around July 1, 2024, Wikipedia normalized this.** `pl_namespace` and `pl_title` were
dropped; a link's target is now resolved by joining `pagelinks.pl_target_id` against a new
**`linktarget`** table to get the title, then resolving that title to a page ID.

**This repo handles it.** `scripts/buildDatabase.sh` downloads the `linktarget` dump,
trims `pagelinks` (new schema) to `<source id>\t<target id>` and `linktarget` to
`<target id>\t<title>`, then `scripts/replace_link_targets_in_links_file.py` joins them to
recreate the legacy `<source id>\t<title>` links file the rest of the pipeline consumes.
All build scripts are Python 3. If you touch dump processing, preserve this join.

**Dump layout is not stable.** Late 2026 the SQL dumps switched from one-line INSERTs to one row
per line, and the trim stages silently matched nothing. Rows are now extracted by
`scripts/dump_records.sh` (both layouts, tested); fix layout changes there, not inline. The
`page` trim reads the redirect flag by anchoring on the columns AFTER it; positional patterns
broke once already (they read `page_is_new` after `page_restrictions` was dropped, pruning every
new article). `scripts/validate_graph.py` cross-checks redirect flags against the redirects
table; keep that gate.
Full detail lives in `docs/data-source.md`.

## Algorithm notes (don't reinvent these)

- The link graph is **unweighted**, so BFS is asymptotically optimal. Dijkstra adds
  nothing without edge weights, and A* has no usable heuristic here. Do not propose
  either as a speedup.
- The backend uses **bidirectional BFS**. This is correct; keep it.
- The bottleneck is **neighbor-lookup speed**, not language. Per-query CPU is modest
  because most pairs are 3-5 hops apart and both frontiers stay small. Do not propose a
  Rust rewrite as a speedup; backend work stays in Python.
- Two graph representations exist, and **CSR is preferred**:
  - **CSR** (compressed sparse row): flat `uint32` neighbor arrays plus `int64` offset
    arrays, built by `scripts/build_csr_graph.py` and served by `sdow/csr_graph.py` via
    numpy `mmap_mode='r'`. Page-cache-shared across workers, ~1.3 GB on disk for English
    Wikipedia, near-zero RSS. `server.py` wires it in as
    `Database(..., link_source=CSRGraph.load('./csr'))`.
  - **SQLite fallback**: adjacency as pipe-separated ID strings. Used automatically when
    the CSR arrays are absent.
  SQLite still serves pages, redirects, and title resolution either way.
  `scripts/create_mock_databases.py` builds mock CSR arrays, so local dev and tests run the
  production path. Rebuild the arrays whenever the graph is replaced; they are derived data.

## The hard part of the frontend: matching graph path to live DOM

The backend returns a sequence of *articles* (IDs/titles). The walker must find, in
the **rendered DOM of the current live page**, the actual `<a>` element to the next
article. Five things to handle:

- **Redirects.** The graph resolves redirects to canonical titles, but the on-page
  link may use a redirect alias (`/wiki/NYC` vs. `New York City`). Match generously
  on `href`, and account for the redirects table when needed.
- **Link location.** The graph counts ALL namespace-0 links, including those in
  infoboxes, bottom navboxes, and collapsed sections, not just the article body. The
  "next" link may be buried, so scan the whole page, handling URL-encoding and
  underscore/space.
- **Two renderers, two href forms.** Wikipedia serves articles from the legacy parser
  (relative hrefs: `/wiki/Foo`) AND from Parsoid read views (protocol-relative absolute
  hrefs: `//en.wikipedia.org/wiki/Foo`), rolled out per-article. Matching only the legacy
  form finds ZERO links on a Parsoid page. Never prefix-match hrefs directly: normalize
  through `Titles.rawFromHref` (URL parse, same-hostname, and `/wiki/` pathname check,
  which also rejects Commons/Wiktionary links containing "/wiki/") and select with
  `SELECTORS.articleLink`.
- **Never measure a link with `getBoundingClientRect`.** An `<a>` that wraps across two lines
  has two layout fragments, and the bounding rect is their UNION — a box spanning both lines and
  usually the whole column, whose center sits between the lines over unrelated text. The ship
  then lands "near" the link and tears the jump slit open in blank space, deterministically, on
  every wrapped link. Measure with `anchorRect` (`src/util/geom.js`), which picks the real
  fragment out of `getClientRects()`. One measurement per touchdown, passed to every consumer —
  and the ship's landing point and the jump slit must come from the same `Figure.targetAtRect`
  call, or a viewport-edge clamp splits them.
- **Phantom rects in collapsed navboxes.** MediaWiki collapses navbox rows with
  `hidden="until-found"` (`content-visibility: hidden`). Links inside keep a NONZERO
  bounding rect while unpainted, so display/visibility/zero-rect checks all pass and the
  ship lands in empty space. Only `element.checkVisibility({contentVisibilityAuto: true, …})`
  sees through it, so visibility tests must go through `Links.isRendered`/`isOnPage`.
  Navboxes are also made collapsible seconds AFTER page load, so a link located while
  visible can be re-hidden mid-flight; guard at flight start and touchdown
  (`Links.ensureVisible`).
- **Snapshot vs. live staleness.** The graph is a dump from a fixed date; the player
  walks *current* Wikipedia, so a link present in the dump may be gone from the live page.
  Always provide a fallback: if the expected link isn't in the DOM, navigate directly by
  URL. `Titles.toUrlTitle` percent-encodes for this path, which matters because real titles
  contain `?` and `#`.

## The frontend build: `src/` fragments, not ES modules

`wikinaut.user.js` is **generated**. Edit `src/`, then run `python scripts/build_userscript.py`.
`--check` re-runs the build in memory and exits 1 with a diff if the committed file has drifted,
so hand-edits to the built file are caught rather than silently overwritten.

The fragments are **not ES modules**: no `import`, no `export`, no bundler. The whole userscript
is one IIFE sharing one lexical scope, and the build is plain text concatenation in the order
`src/manifest.txt` gives. Every fragment can therefore see every other fragment's top-level
names, exactly as when it was one file. Consequences worth knowing:

- **Fragments keep their two-space indentation.** They are IIFE-body text. Don't dedent them.
- **Manifest order is load-bearing, not stylistic.** Function declarations hoist, but several
  top-level `const` initializers run at load: `SETTINGS_DEFAULTS` reads `PALETTE.accent`, and the
  `CSS` literal interpolates `PALETTE_CSS_VARS`/`TYPE`/`CONFIG`. Moving `config.js` or
  `styles.js` past a dependent throws a TDZ `ReferenceError`. `init.js` stays last; it ends with
  the `init()` call.
- **A new fragment must be added to `manifest.txt`** or it is silently absent from the build. A
  manifest entry with no file is a hard error.
- `src/header.js` is the `==UserScript==` metadata block and is emitted *outside* the IIFE.

## Userscript conventions

- Call the backend with **`GM_xmlhttpRequest`**, not `fetch`. A plain `fetch` from a
  `wikipedia.org` page to your backend hits the CORS wall. `GM_xmlhttpRequest` plus the
  `// @connect` directives in the userscript header avoids it. The script defaults to the
  hosted AWS backend (`CONFIG.apiBaseUrl`, a CloudFront URL, plus its `@connect` host) with a
  self-host override in Settings, Backend URL. Retired hosted URLs go in
  `CONFIG.retiredApiBaseUrls`, so a saved override naming one reads as unset.
- **All player settings persist via GM storage** (`GM_getValue`/`GM_setValue`): the Backend
  URL override, plus flight speed and the single ship/console color (`wikinautSettings:v1`
  JSON blob). That one color drives everything via `deriveColorway`/`Settings.colorway()`:
  ship, flame, trail ramp, hyperspace streaks, the console accent family, and the console's
  body text. Don't add a second color setting.
  `sessionStorage` is only the no-GM fallback and a one-time migration source; don't move
  settings back there. In-flight route state (`wikinautState:v1`) intentionally stays in
  `sessionStorage`: it must survive same-tab navigation but not outlive the tab.
- **One color, many derived tokens.** `deriveColorway` emits the accent family (`base`,
  `hot`, `glow`, `deep`), the streak pair, the trail ramp ends, and the text tokens
  (`parchment`, `dimWhite`, `ink`). `Settings.applyToDom` must set each as a `--wn-*` custom
  property AND its `-rgb` triplet, because many rules read `rgba(var(--wn-x-rgb), α)`.
  Deliberately NOT derived: `--wn-signal` (reserved fault red), `--wn-blue`/`--wn-blue-glow`
  (graticule and next-waypoint distinction), `--wn-purple` (contrast lane).
- The "flying through space" animation is pure cosmetics (the `Figure`/ship, `Trail` canvas,
  `Transition` hyperspace overlay, CSS). It carries none of the hard logic, so keep that
  layer separate from the engine (`Routing`, `Titles`, `Storage`, `Links`, `Traversal`).
  Some internal identifiers keep pre-theme names (e.g. `Figure`, `walkTo`); they're
  invisible to the player.
- **The cruise is document-space.** `Traversal.cruiseToLink` plans one cubic Bézier per hop in
  document coordinates; the page scroll is the camera (a smoothstep-decaying offset from the
  comfort line, a per-frame catch-up limit, and a hard frame guard so the ship can never leave
  the viewport). The page scroll is what players read as the ship's speed, so keep the camera's
  VELOCITY continuous too: the old `lerp(startScroll, follow, lockT)` lock scrolled at ~2x the
  ship and halved in one frame 0.9s into every hop. Re-measure the target and the scroll ceiling
  as the flight runs: lazy images resolve *because* the cruise scrolls, so both drift.
- **Pacing: one continuous velocity profile per hop, never a duration cap.** `planHop`
  (`util/anim.js`) chains smoothstep velocity segments (acceleration continuous, mean speed
  `(v0+v1)/2`): ramp-up, burn-up, hold, burn-down, approach, ramp-down. Up to
  `CONFIG.cruiseWindowMs` the hop flies flat at EXACTLY the slider speed. Past it the ship BURNS
  above the slider speed, chosen so duration grows logarithmically with distance
  (`burnLogFactor`, capped at `burnMaxSpeedFactor` x but never below `burnMinTopSpeed`) and hands back to the slider speed for the
  final `approachMs`. The burn's top speed starts at the slider speed at the threshold, so there
  is no cliff. The previous planner had one: a 7,000px hop finished sooner than a 6,900px one,
  and long hops peaked at 21x (86x on the slowest setting). Burn ramps last
  `burnRampMs x sqrt(swing fraction)`; a ramp linear in the swing crushed small burns into a
  few frames. `CONFIG.maxCruiseDurationMs` is only a runaway guard that warns; do not
  reintroduce a duration cap as a pacing knob. It silently overrides the player's slider.
  Check any pacing change for monotonic duration, exact endpoint, and per-frame velocity
  continuity across 50 to 120k px at several speeds before flying it.
- **The burn must never skip.** The original boost scrolled the page and moved the ship to the
  window's start in ONE frame (35,000-43,000px on a tall article), which players reported as
  the ship glitching and teleporting. Any pacing change must keep the ship's document position
  AND velocity continuous frame to frame.
- **The burn is the ship's drive, not a jump — keep it off the jump layer.** The boost
  originally drew a ring + core into `dom.ripLayer` using the hyperspace jump's own elements, so
  players read a mid-flight burn as the ship jumping pages seconds after Launch. It is drawn
  with the ship's own vocabulary only (`data-pose="boost"`, its long torch, `Trail.burst` at
  ignition), lit at `hop.burnStartMs` and only for burns of at least `burnPoseFactor` x the
  slider speed; `dom.ripLayer` belongs solely to `tearThrough`, `arrive` and
  `renderEmergencyWarp`.
- **The launch hands off at rest, with the scan already done.** `beginWalk` scans for the first
  hop during the countdown (`runtime.prescan`, consumed by `resume()`), and the liftoff climb
  eases in and out to a hover. The cruise then pulls away from rest and its `turnMs` heading ease
  pivots the nose. An ease-in climb ended at ~2x cruise speed, stopped dead over a scan, and
  restarted from zero.
- **A jump's JS holds must outlast its CSS.** Every warp keyframe runs
  `calc(CONFIG.jumpDurationMs * var(--wn-tempo))`, and `@keyframes wikinaut-flash` (both
  `.wikinaut-flash` and `.wikinaut-warp-core`) puts its whole white-out at `100%` on an `ease-in`
  curve — so CLEARING the layer early doesn't shorten the effect, it deletes it. `tearThrough`
  holds the full `beat(CONFIG.jumpDurationMs)` before navigating. `arrive` resolves at 0.7 of it
  (once the ship is out of warp, so the cruise can pull away while the field fades) but clears
  the layer only at the full length, on a timer guarded by `Transition._fieldToken`.
  `Traversal._jumpThrough`'s watchdog races `tearThrough` and is sized off the same constant:
  change one, change both.
- **The camera's document-edge clamp is soft.** Near the top or bottom of an article the camera
  target goes through `softClamp` with a `CONFIG.cameraKneePx` knee. A hard `clamp` held the page
  still and then released it to full cruise speed within a frame or two, which players saw as the
  ship and the scroll falling out of step at takeoff.
- **The script runs at `document-start`, but `init()` still waits for the DOM.** The only thing
  allowed to happen early is `coverArrival()`, which draws `JumpCover` (`fx/jump-cover.js`) over
  the far side of a jump. It draws only for an active route whose `jumpAt` is under
  `coverMaxAgeMs` old, and never under reduced motion; every other page load must draw nothing.
  Any new write that advances the route and navigates has to stamp `jumpAt`.
- **The cover's rules.** The browser drops frames while it lays an article out, so `resume()`
  starts the link scan, waits for `steadyFrames()`, hides the cover, and waits for its fade to
  finish before bringing the ship in: the arrival field over a fading cover is two full-screen
  effects at once, and it dropped frames. The cover exists before `CSS` is injected, so it carries its own styles, and its own
  Abort key until the console is up. It animates only `transform`/`opacity`, in at most two star
  layers, with no `mix-blend-mode` or `will-change`. It removes itself after `coverLimitMs` so a
  stalled page is still readable.
- **Streaks are priced by painted pixels, not by count.** A `box-shadow` glow on 56 streaks inside
  a zooming parent froze the jump 100 to 300ms even on an empty page. Bake glow into the gradient,
  keep each streak small, and animate the streaks rather than their parent.
- **Past the link click, leave the page alone.** `runtime.navigating` is set just before
  `link.click()` / `location.assign`. While it is set, `resume()` skips its cleanup (tidying
  restarted the hyperspace field in front of the player) and `abort()` must cancel the load itself
  with `window.stop()`. A `pageshow` restored from the back/forward cache mid-flight is aborted the
  same way.
- **Abort stays clickable, and still, during a jump.** The panel rises above the hyperspace layer
  and fades everything except the Abort key. Nothing may move that key while it is live: a click
  whose press and release straddle a layout shift is never dispatched. That is why the star chart
  opens without its unfold on a resumed page (`data-resuming`).
- **The next article is prefetched during the hop.** As soon as the scan finds the link,
  `Prefetch.document(link.href)` (`engine/prefetch.js`) adds speculation-rules prefetch (or a
  `<link rel=prefetch>` fallback), so the jump's navigation skips the network. Prefetch only:
  a PRERENDERED article would run this userscript in the hidden page.
- **Every flight is abortable, so every new await in it needs an exit.** In flight
  (`inFlight()`: countdown, launching, flying) the input is read-only, Chart is off, and the
  Launch key is **Abort** (`syncFlightControls`, driven by `Phase.set`). `Traversal.abort()` sets
  `runtime.abortRequested`; `animate()` then rejects every tween with `FlightAbandoned`, and
  `Traversal.checkpoint()` covers the non-tween awaits. Any await you add to `beginWalk` or
  `Traversal.resume` must be followed by a `checkpoint()`, and so must anything that saves an
  advanced route and navigates (`_jumpThrough` before `link.click()`, `jumpByUrl` before
  `location.assign`). Otherwise an abort during that await still jumps pages.
- **The speed setting is the flight's tempo, not just the cruise.** `Settings.tempo()` scales
  every fixed cinematic hold through `beat()` (touchdown, departure, warp-in, launch countdown)
  and the warp CSS through `--wn-tempo`. ~1.5s of fixed holds run per page; unscaled they swamp
  the cruise on short hops and the slider reads as inert. Any new hold goes through `beat()`.
- **The console's height must not change during a flight**, or the live Abort key moves. The chart
  is 176px on every page, the in-flight status is one line, the date line keeps its height, and the
  recap opens only after the flight.
- **The star chart is drawn in real pixels at its measured width** and redrawn by a ResizeObserver,
  because a minimized console measures 0. `StarMap.render(…, {animate})` animates the whole course
  once when charted (`'course'`), then only the leg just flown (`'leg'`, held until `inkLastLeg()`).
- **Minimizing is the player's choice, kept under its own GM key** (`CONFIG.minimizedKey`), so
  resetting speed and color leaves it alone. A flight opens the console without changing the choice
  and holds it open on the page where the flight stops. `Console.sync()` runs on every phase change.
- **The wake is a stack of full-length strokes, not segments.** Segments beaded at their round caps
  and came apart at high speed and low frame rates. On dark pages it is additive light; light can't
  show on white, so there it is source-over ink with a `colorway().onLight` edge. Anything drawn
  straight onto the article needs `onLight` on a light page. Decide with `pageIsDark()`: Wikipedia's
  theme is a class on `<html>`, and the system color scheme counts only when that class says so.
- **The recap is a one-time moment.** Nothing about a finished flight is stored. `FlightClock`
  (`engine/launch.js`) counts from liftoff to arrival, page loads included, and is stopped by an
  abort (the jump cover's included) or a stall. A saved flight with no clock shows no time. The
  console is usable during `Finale.play`, so everything after it runs only if the phase is still
  `ARRIVED`.
- **CSS custom properties don't reach body-mounted layers.** During a journey `JourneyPortal`
  moves `#wikinaut-ship-shell` and `#wikinaut-jump-layer` onto `document.body`, outside
  `#wikinaut-root`. A `var()` consumed there with no declaration on the layer itself is
  invalid at computed-value time, which turns an SVG `fill` **black** and silently activates
  every `var(…, fallback)`. Declare the `--wn-*` palette on all three hosts
  (`#wikinaut-root, #wikinaut-ship-shell, #wikinaut-jump-layer`) and set dynamic values on
  each host too (`Settings.applyToDom` does).
- Userscript runs on `en.wikipedia.org`; keep the `@match` scoped to article pages.

## Working in this repo: guidance for assistants

- **Backend changes** live in `sdow/` (Flask + search) and `scripts/` (graph build).
  Reuse the upstream BFS; don't rewrite it. The Dockerfile launches gunicorn with
  `--chdir /data --pythonpath /app sdow.server:app` so the DB resolves on the host's data
  volume without code edits. Behind CloudFront the rate limiter keys on
  `CloudFront-Viewer-Address` (trusted only alongside the `X-Origin-Verify` origin secret, since
  the security group admits ALL CloudFront distributions), then the LAST `X-Forwarded-For`
  entry; never the first (it is caller-controlled). IPv6 is keyed per /64.
- **A graph knows its dump.** `buildDatabase.sh` writes a `meta` table (`dump_date`,
  `built_at`); `/ok` reports it as `graph_date` (the userscript's star-chart date — never use
  `/ok`'s `timestamp`, that is the server clock). `build_csr_graph.py` stamps
  `csr/csr_meta.json` with the same date, and `CSRGraph.load` refuses arrays from a different
  dump, falling back to SQLite links.
- **The graph build is the risky area.** Any task touching dump processing must preserve
  the `linktarget` join (above) and stay Python 3 compatible.
- **Frontend changes** are made in `src/` and built into `wikinaut.user.js` (never edited
  directly); rebuild and commit both. The high-value, high-difficulty code is the DOM
  link-matching (`src/engine/links.js`) and navigation (`src/engine/traversal.js`,
  `src/fx/transition.js`), not the pathfinding.
- **Verifying backend changes:** run `pytest tests/`. The suite covers shortest-path
  correctness, CSR/SQLite parity, malformed-request handling, the abuse limits, and
  search-log retention, all against the mock graph with no network access.
- **Verifying frontend changes:** there is no checked-in test suite for the userscript, and
  `build_userscript.py --check` plus `node --check` only prove it is in sync and parses.
  Real verification means driving the built script with
  a throwaway Playwright harness against live `en.wikipedia.org`: shim `GM_*` (mock the
  `/paths` backend) via `addInitScript`, inject the script body with `page.evaluate`
  (bypasses Wikipedia's CSP, unlike `addScriptTag`), then assert on real flights: landings,
  statuses, storage, screenshots. Don't sign off frontend work on static reading alone.
- Keep the **FX/engine boundary** mechanically clean: nothing in `src/fx/` may call
  `Phase.set`, `setStatus`, `Storage.save/clear`, or `link.click()`. The layout makes this a
  directory check — run it before finishing any frontend change (the `grep -v` drops the
  comments that mention the rule):

  ```bash
  grep -rn 'Phase\.set\|setStatus\|Storage\.\(save\|clear\)\|\.click()' src/fx/ | grep -v ':\s*//'
  ```
- Stay in **Python** for backend work (project owner's primary language).

## Common commands

```bash
# Frontend: rebuild wikinaut.user.js from src/ (do this after EVERY src/ edit)
python scripts/build_userscript.py

# Verify the committed userscript matches src/ (exits 1 with a diff if it drifted)
python scripts/build_userscript.py --check

# Backend: set up environment (from repo root)
virtualenv env && source env/bin/activate && pip install -r requirements.txt

# Create a small mock graph for local dev (no full dump needed; also builds sdow/csr/ arrays)
python scripts/create_mock_databases.py

# Run the API server locally (from sdow/, which holds the mock sdow.sqlite/searches.sqlite/csr)
cd sdow/ && export FLASK_APP=server.py FLASK_DEBUG=1 && flask run

# Backend test suite (mock graph, no network)
pip install -r requirements-dev.txt && pytest tests/ -v

# Lint the userscript and the Python (node --check runs on the BUILT file)
python scripts/build_userscript.py && node --check wikinaut.user.js
pycodestyle --config=setup.cfg sdow/ scripts/

# Build the full graph from a Wikipedia dump (hours; does the linktarget join)
cd scripts/ && ./buildDatabase.sh <YYYYMMDD>

# Build the CSR link arrays from a built graph (tens of minutes for the full dump)
python scripts/build_csr_graph.py <sdow.sqlite> <out_dir>

# Gate a built graph before publishing it (counts, dump date, a real CSR-backed search)
python scripts/validate_graph.py <wikinaut.sqlite> <csr_dir> --expect-dump-date <YYYYMMDD>

# AWS: build a fresh graph on a self-terminating EC2 box, then swap it onto the API
python scripts/aws/wikinaut_aws.py build-graph --date latest
python scripts/aws/wikinaut_aws.py build-status --date <YYYYMMDD>
python scripts/aws/wikinaut_aws.py load-graph --date <YYYYMMDD>

# AWS: ship backend code (build arm64 image, push to ECR, restart over SSM)
python scripts/aws/wikinaut_aws.py deploy-app

# Benchmark SQLite-vs-CSR search latency on a synthetic graph
python scripts/benchmark_paths.py

# Build + run the backend container locally against the mock DB (+ CSR arrays)
docker build -t wikinaut-api . && \
  mkdir -p /tmp/wn/csr && cp sdow/*.sqlite /tmp/wn/ && cp sdow/csr/*.npy /tmp/wn/csr/ && \
  docker run --rm -p 8085:8080 -v /tmp/wn:/data wikinaut-api   # then curl localhost:8085/ok
```

## Operating the deployed AWS backend

`docs/web-server-setup.md` is the runbook and the single source of truth; every operation is a
`scripts/aws/wikinaut_aws.py` subcommand (no SSH; host access is SSM). What bites:

- `server.py` opens both SQLite files at import and exits without them. The systemd unit has
  `ConditionPathExists=/data/sdow.sqlite`, so a host with no graph simply leaves the API down
  (CloudFront 502/504) until `load-graph`; the host itself stays reachable.
- `load-graph` renames the build's `wikinaut.sqlite` to `sdow.sqlite` (a deliberate split, don't
  unify) and keeps one previous generation in `/data/previous/` for `rollback-graph`.
- `deploy-stack` reuses the stack's current AMI on purpose: a new AMI REPLACES the API instance.
  `/data` is a separate volume and survives, but only pass `--refresh-ami` deliberately.
- `build-graph` archives the current commit and refuses uncommitted build sources without
  `--allow-dirty`; new files must at least be `git add`ed or the box won't get them.

## Upstream reference

- Forked from `jwngr/sdow` (Six Degrees of Wikipedia).
- `hut8/wikiwalk` (Rust) is a useful reference for the `linktarget` join logic.
