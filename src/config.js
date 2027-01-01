  /**
   * Tuning:
   * - walkingPixelsPerSecond: default flight pace (overridable via settings drawer). This is a
   *   true px/s cruise velocity — see planHop — and it also sets the beat tempo for every
   *   cinematic hold in a flight via Settings.tempo()/beat().
   * - jumpDurationMs: how long the hyperspace jump plays before navigation. Scaled at runtime
   *   by --wn-tempo on the CSS side and by beat() on the JS side, so the two stay in step.
   * - shipSize: procedural SVG craft scale.
   * - trailFadeMs: how long each trail particle lives before fading.
   *
   * To swap the wireframe craft for a sprite, keep #wikinaut-ship-shell and replace
   * Figure.renderSvg()/pose data-attributes for your asset.
   *
   * The backend defaults to the hosted API on AWS (CONFIG.apiBaseUrl, a CloudFront URL) so the
   * script works with no setup. Players can point it at a self-hosted backend via Settings →
   * Backend URL (persisted with GM storage). See docs/web-server-setup.md. If the hosted URL
   * changes, update the @connect line in src/header.js too, and add the old URL to
   * retiredApiBaseUrls.
   */
  const CONFIG = {
    apiBaseUrl: 'https://d1kd44jq43ent8.cloudfront.net',
    // Former hosted defaults. A player who saved one as their Backend URL override would be
    // stuck on a dead host, so a stored override matching one of these is treated as unset.
    retiredApiBaseUrls: ['https://wikinaut-api.fly.dev'],
    wikipediaApiUrl: 'https://en.wikipedia.org/w/api.php',
    backendUrlKey: 'wikinaut:backendUrl',
    routeStorageKey: 'wikinautState:v1',
    settingsStorageKey: 'wikinautSettings:v1',
    minimizedKey: 'wikinaut:consoleMinimized',
    routesCacheKey: 'wikinaut:routes:v2',
    aliasCacheKey: 'wikinaut:aliases:v1',
    routesCacheTtlMs: 15 * 60 * 1000,  // charted routes go stale gracefully — the graph is a
                                       // monthly dump, but a short TTL keeps re-charts honest
    routesCacheMax: 20,
    aliasCacheMax: 40,
    figureSize: 56,
    minCruiseDurationMs: 180,   // degenerate-hop floor only (target already under the ship)
    // Hop pacing (see planHop). Up to `speed x cruiseWindowMs` the ship cruises at EXACTLY the
    // slider speed. Past that it BURNS: it accelerates smoothly above the slider speed, holds,
    // and slows back to the slider speed for a final approach of approachMs, all on the same
    // curve. The burn's top speed grows continuously with distance (there is no threshold where
    // it switches on all at once), so a hop's duration always grows with its length. The old
    // threshold cliff made a 7,000px hop finish sooner than a 6,900px one.
    cruiseWindowMs: 5000,
    minCruiseWindowPx: 1200,    // …but never burn the ship closer in than this, so even the
                                // slowest setting gets a real approach
    approachMs: 2500,           // the final stretch of a burned hop, flown at the slider speed
    // How fast a burned hop's duration grows with distance: past the window the target duration
    // grows by cruiseWindowMs x this x ln(1 + extra / window). Smaller = shorter long hops at a
    // higher peak speed.
    burnLogFactor: 0.3,
    burnMaxSpeedFactor: 12,     // the burn's top speed: this x the slider speed…
    burnMinTopSpeed: 4000,      // …but never below this many px/s, or the slowest settings
                                // (12 x 150 = 1,800 px/s) took over 30s to cross a long article
    burnRampMs: 1500,           // time to swing from slider speed to the full burn speed; partial
                                // burns take burnRampMs x sqrt(fraction of the swing), so even a
                                // small burn eases over a few hundred ms
    burnPoseFactor: 1.5,        // show the boost torch only for burns at least this x the slider
    boostBurstCount: 14,        // embers thrown off the nozzle at burn ignition
    maxCruiseDurationMs: 60000, // runaway guard ONLY; planHop keeps flights far
                                // below it, so if this ever bites it is a bug (it warns)
    jumpDurationMs: 700,  // every warp CSS animation interpolates this, so all FX rescale together
    autocompleteLimit: 6,
    autocompleteDebounceMs: 180,
    maxRoutes: 6,           // the backend sends at most 6 varied routes, but an older self-hosted
                            // one sends every path, so cap what the star map draws here too
    routeSketchMs: 750,         // plotting a new course onto the star chart, left to right
    legInkMs: 650,              // inking the leg just flown, after the ship arrives
    trailFadeMs: 1100,
    panelReservePx: 120,
    // The cover drawn over a page change (JumpCover). Only a jump this recent may draw one, so a
    // stale active route (a duplicated tab, a restored session) never veils an ordinary page load.
    coverMaxAgeMs: 15000,
    coverLimitMs: 6000,         // it removes itself after this, whatever the page is doing
    cameraKneePx: 180,          // how gradually the cruise camera starts and stops scrolling at
                                // the top and bottom of the document (see softClamp)
    journeyPortalZ: 2147483646,
  };

  // Palette — "celestial atlas in an Apollo fascia". One saturated accent (ember gold, the
  // plotted course and every primary action), parchment for engraved labels and chart
  // lettering, muted chart blues/violets for alternate lanes, and a signal red-orange
  // reserved exclusively for faults. THE single source of truth for every branded color:
  // each entry is emitted as a --wn-<kebab-name> CSS custom property plus a
  // --wn-<kebab-name>-rgb channel triplet (for rgba(var(--wn-x-rgb), α) alpha variants) on
  // all three style hosts — see the CSS var block. Restyle by editing values here, never by
  // scattering literals.
  const PALETTE = {
    bg: '#131828',          // instrument-fascia indigo charcoal
    spaceInk: '#070B15',    // deepest space: the chart plate field and inset wells
    accent: '#F3AE45',      // ember gold — course line, primary action, ship flame default
    accentHot: '#FFE9C2',   // white-hot center of the accent (flare cores, key text)
    accentGlow: '#FFCE87',  // warm phosphor — telemetry readout, focus rings
    accentDeep: '#D9932F',  // shadow stop of the accent (launch-key gradient bottom)
    blue: '#5E86B8',        // muted chart blue — graticule, alternate lane
    blueGlow: '#9FBBD9',
    dimWhite: '#9FA8BC',    // cool secondary text on the fascia
    parchment: '#E7DCC5',   // engraved label ivory + atlas chart lettering
    ink: '#171A26',         // engraved dark text ON an accent-filled cap (the LAUNCH key)
    purple: '#9B8CC9',      // slate violet — alternate lane, warp-tunnel contrast ring
    streakA: '#FFD98A',     // hyperspace streaks: pale gold…
    streakB: '#E07A3F',     // …and deep ember
    signal: '#FF7052',      // faults only: errors, stalled state, warnings
    // Gunmetal hull tones for the fighter craft.
    steelHi: '#C7D2E0',
    steel: '#8A97A8',
    steelDark: '#3A4453',
    steelShadow: '#1B2230',
  };

  // Type roles (system faces only — no webfont request from a userscript):
  // label = engraved instrument lettering; mono = telemetry readouts and coordinate entry;
  // chart = the celestial atlas's serif star names (italicized at the use site).
  const TYPE = {
    label: `'Avenir Next', Futura, 'Century Gothic', 'Trebuchet MS', sans-serif`,
    mono: `ui-monospace, 'SF Mono', Menlo, Consolas, 'Liberation Mono', monospace`,
    chart: `Georgia, 'Iowan Old Style', 'Times New Roman', serif`,
  };

  // '#00F3FF' → '0,243,255' for the --wn-*-rgb channel triplets and paletteRgba below.
  function paletteChannels(hex) {
    const {r, g, b} = hexToRgb(hex);
    return `${r},${g},${b}`;
  }

  // rgba() string from a PALETTE entry — for the few places (SVG presentation attributes)
  // where CSS var() isn't allowed and a literal color string must be built in JS.
  function paletteRgba(name, alpha) {
    return `rgba(${paletteChannels(PALETTE[name])},${alpha})`;
  }

  // Every PALETTE entry as CSS custom-property declarations: --wn-accent-hot / --wn-accent-hot-rgb.
  const PALETTE_CSS_VARS = Object.entries(PALETTE)
    .map(([name, hex]) => {
      const kebab = name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
      return `--wn-${kebab}: ${hex}; --wn-${kebab}-rgb: ${paletteChannels(hex)};`;
    })
    .join('\n      ');

  const SETTINGS_DEFAULTS = {
    walkingPixelsPerSecond: 550,  // must sit on the speed slider's step grid (step=50), or
                                  // the thumb snaps and disagrees with the stored value
    // The ONE player color. Ship, engine flame, trail ramp, hyperspace streaks, and the
    // console accent family are all derived from it (deriveColorway) — never add a second
    // color setting; the whole point is that everything glows in agreement.
    travelerColor: PALETTE.accent,
  };

  const SELECTORS = {
    contentRoot: '#mw-content-text',
    articleBody: '#mw-content-text .mw-parser-output',
    pageTitle: '#firstHeading',
    // Wikipedia serves two article renderers with DIFFERENT internal-link href forms: the
    // legacy parser emits relative hrefs (/wiki/Foo) while Parsoid read views (progressively
    // rolled out across articles) emit protocol-relative absolute ones
    // (//en.wikipedia.org/wiki/Foo). Matching only the legacy form finds ZERO links on a
    // Parsoid page — every hop there would falsely report "link not on page". Select every
    // form here; Titles.rawFromHref then validates host + /wiki/ path properly.
    articleLink:
      'a[href^="/wiki/"], a[href^="./"], a[href^="//en.wikipedia.org/wiki/"], ' +
      'a[href^="https://en.wikipedia.org/wiki/"]',
  };
