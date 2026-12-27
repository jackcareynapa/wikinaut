// ==UserScript==
// @name         Wikinaut
// @namespace    https://github.com/jackcareynapa/wikinaut
// @version      1.3.0
// @description  Chart a course through Wikipedia. Wikinaut finds the shortest link-path to any article and flies you there through hyperspace.
// @author       jackcareynapa
// @match        https://en.wikipedia.org/wiki/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @connect      d1kd44jq43ent8.cloudfront.net
// @connect      en.wikipedia.org
// @connect      localhost
// @run-at       document-start
// ==/UserScript==
//
// GENERATED FILE — do not edit. Built from src/ by scripts/build_userscript.py; edit the
// fragment under src/ and rebuild. `build_userscript.py --check` fails on hand-edits here.

(function wikinautUserscript() {
  'use strict';

  if (window.__wikinautLoaded) return;
  window.__wikinautLoaded = true;

  // Hosts allowed to serve the backend over plain http. Everything else must be https,
  // because a backend URL receives the article titles the player is routing between.
  const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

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

  // ─── CSS ────────────────────────────────────────────────────────────────────
  // No web-font @import here: a CSS @import inside injected styles blocks rendering of the
  // whole page on the font CDN. Typography is the TYPE role system above, built entirely on
  // system faces; if a display font ever becomes part of the design, load it via a
  // non-blocking <link rel="stylesheet"> with font-display: swap — never @import.
  //
  // Color policy: every branded color comes from PALETTE via var(--wn-*) / rgba(var(--wn-*-rgb), α).
  // Deliberately literal: neutral white/black highlights, the launch-flame orange ramp and
  // steel glints (single-use FX shading), and .wikinaut-reveal-pulse (animates article
  // containers outside the var hosts). SVG presentation attributes can't resolve var() —
  // renderSvg and renderRoute interpolate from PALETTE directly instead.
  //
  // The jump veil is its own string because two hosts need it: the departing page (inside CSS)
  // and the arriving page's JumpCover, which is drawn before CSS is injected. It matches the page
  // color of Wikipedia's light and dark themes, so neither end of the jump blinks.
  const JUMP_VEIL_CSS = `
    .wikinaut-jump-veil { position: fixed; inset: 0; pointer-events: none; background: #ffffff; }
    html.skin-theme-clientpref-night .wikinaut-jump-veil { background: #101418; }
    @media (prefers-color-scheme: dark) {
      html.skin-theme-clientpref-os .wikinaut-jump-veil { background: #101418; }
    }`;

  const CSS = `
    ${JUMP_VEIL_CSS}
    /* Departing page: the veil closes over the last 40% of the jump, under the console. */
    #wikinaut-root > .wikinaut-jump-veil {
      z-index: 2147482999;
      opacity: 0;
      animation: wikinaut-veil-in calc(${CONFIG.jumpDurationMs * 0.4}ms * var(--wn-tempo, 1)) ease-in
        calc(${CONFIG.jumpDurationMs * 0.6}ms * var(--wn-tempo, 1)) forwards;
    }
    @keyframes wikinaut-veil-in { to { opacity: 1; } }

    #wikinaut-root,
    #wikinaut-root * {
      box-sizing: border-box;
    }

    /* The ship shell and jump layer are MOVED to document.body while a journey is active
       (JourneyPortal), so they must carry the palette variables themselves — a var() consumed
       there with #wikinaut-root as the only declaration site resolves to nothing, and an
       invalid custom property turns an SVG fill BLACK (this was the "gray flame" bug). */
    #wikinaut-root,
    #wikinaut-ship-shell,
    #wikinaut-jump-layer {
      ${PALETTE_CSS_VARS}
      --wn-ship-color: ${PALETTE.accent};
      /* Beat tempo from the flight-speed setting; Settings.applyToDom republishes it on all
         three hosts (the ship shell and jump layer leave #wikinaut-root during a journey). */
      --wn-tempo: 1;
      color: var(--wn-parchment);
      font-family: ${TYPE.label};
    }

    /* ── Panel — machined instrument fascia ─────────────────────────────────
       A flat indigo-charcoal plate with a machined top highlight, real elevation
       (shadow, not glow), and four countersunk corner screws. Engraved lettering,
       inset wells, instrument keys. The neon-HUD scanlines/brackets are gone. */

    #wikinaut-panel {
      position: fixed;
      left: 50%;
      bottom: 16px;
      transform: translateX(-50%);
      z-index: 2147483000;
      width: min(960px, calc(100vw - 28px));
      display: grid;
      grid-template-columns: 1fr auto auto auto auto;
      align-items: center;
      gap: 10px 12px;
      padding: 13px 18px;
      background: linear-gradient(180deg, #181E31 0%, var(--wn-bg) 55%, #10141F 100%);
      border: 1px solid rgba(0,0,0,0.65);
      border-radius: 6px;
      box-shadow:
        inset 0 1px 0 rgba(255,255,255,0.08),
        inset 0 0 0 1px rgba(var(--wn-parchment-rgb),0.05),
        0 14px 38px rgba(0,0,0,0.5),
        0 3px 10px rgba(0,0,0,0.4);
    }

    #wikinaut-panel::after {
      /* Countersunk corner screws — the fascia is bolted onto the page. */
      content: '';
      position: absolute;
      inset: 7px;
      pointer-events: none;
      background-image:
        radial-gradient(circle 2.5px, rgba(var(--wn-parchment-rgb),0.30) 40%, rgba(0,0,0,0.55) 58%, transparent 70%),
        radial-gradient(circle 2.5px, rgba(var(--wn-parchment-rgb),0.30) 40%, rgba(0,0,0,0.55) 58%, transparent 70%),
        radial-gradient(circle 2.5px, rgba(var(--wn-parchment-rgb),0.30) 40%, rgba(0,0,0,0.55) 58%, transparent 70%),
        radial-gradient(circle 2.5px, rgba(var(--wn-parchment-rgb),0.30) 40%, rgba(0,0,0,0.55) 58%, transparent 70%);
      background-repeat: no-repeat;
      background-size: 6px 6px;
      background-position: left top, right top, left bottom, right bottom;
    }

    #wikinaut-panel > * { position: relative; }

    .wikinaut-field { position: relative; display: flex; flex-direction: column; gap: 4px; }

    .wikinaut-label {
      font-family: ${TYPE.label};
      font-size: 9.5px;
      font-weight: 600;
      letter-spacing: 0.16em;
      text-transform: uppercase;
      color: rgba(var(--wn-parchment-rgb),0.72);
      text-shadow: 0 1px 0 rgba(0,0,0,0.7);
    }

    #wikinaut-target-input {
      width: 100%;
      padding: 9px 12px;
      background: var(--wn-space-ink);
      border: 1px solid rgba(0,0,0,0.7);
      border-radius: 3px;
      color: var(--wn-parchment);
      font-family: ${TYPE.mono};
      font-size: 13.5px;
      letter-spacing: 0.3px;
      outline: none;
      box-shadow: inset 0 2px 5px rgba(0,0,0,0.55), inset 0 0 0 1px rgba(var(--wn-parchment-rgb),0.06);
      transition: box-shadow 120ms;
    }
    #wikinaut-target-input::placeholder { color: rgba(var(--wn-dim-white-rgb),0.55); }
    #wikinaut-target-input:focus {
      box-shadow:
        inset 0 2px 5px rgba(0,0,0,0.55),
        inset 0 0 0 1px rgba(var(--wn-accent-rgb),0.65),
        0 0 0 1px rgba(var(--wn-accent-rgb),0.3);
    }

    .wikinaut-button {
      padding: 9px 16px;
      border: 1px solid rgba(0,0,0,0.7);
      border-radius: 3px;
      background: linear-gradient(180deg, #222A42 0%, #171D2F 100%);
      color: rgba(var(--wn-parchment-rgb),0.88);
      font-family: ${TYPE.label};
      font-size: 10px;
      font-weight: 600;
      letter-spacing: 0.16em;
      text-transform: uppercase;
      cursor: pointer;
      white-space: nowrap;
      box-shadow: inset 0 1px 0 rgba(255,255,255,0.09), 0 2px 4px rgba(0,0,0,0.45);
      transition: box-shadow 120ms, background 120ms, color 120ms, transform 80ms;
    }
    .wikinaut-button:hover:not(:disabled) {
      color: var(--wn-accent-glow);
      box-shadow:
        inset 0 1px 0 rgba(255,255,255,0.09),
        inset 0 0 0 1px rgba(var(--wn-accent-rgb),0.4),
        0 2px 4px rgba(0,0,0,0.45);
    }
    .wikinaut-button:active:not(:disabled) {
      transform: translateY(1px);
      box-shadow: inset 0 2px 5px rgba(0,0,0,0.5);
    }
    .wikinaut-button:disabled { opacity: 0.4; cursor: not-allowed; }
    .wikinaut-button.secondary {
      background: linear-gradient(180deg, #1B2136 0%, #141927 100%);
      color: rgba(var(--wn-dim-white-rgb),0.9);
    }
    .wikinaut-button.icon {
      padding: 8px 10px;
      line-height: 0;
    }
    .wikinaut-button.icon svg { display: block; }
    .wikinaut-button.icon[aria-expanded="true"] {
      color: var(--wn-accent);
      box-shadow: inset 0 2px 5px rgba(0,0,0,0.5), inset 0 0 0 1px rgba(var(--wn-accent-rgb),0.5);
    }

    /* One keyboard focus ring for every console control (the destination input keeps its own
       inset treatment above). Browser defaults varied by control and vanished on the fascia. */
    .wikinaut-button:focus-visible,
    .wikinaut-range:focus-visible,
    .wikinaut-color-input:focus-visible,
    #wikinaut-backend-input:focus-visible {
      outline: 2px solid var(--wn-accent-glow);
      outline-offset: 2px;
    }

    /* In flight the Launch key is the Abort key: the quiet secondary cap with a signal-red
       hairline, since stopping a flight is the one destructive action on the console. */
    #wikinaut-begin-button[data-mode="abort"] {
      color: var(--wn-signal);
      box-shadow:
        inset 0 1px 0 rgba(255,255,255,0.09),
        inset 0 0 0 1px rgba(var(--wn-signal-rgb),0.55),
        0 2px 4px rgba(0,0,0,0.45);
    }
    #wikinaut-begin-button[data-mode="abort"]:hover:not(:disabled) {
      color: var(--wn-signal);
      box-shadow:
        inset 0 1px 0 rgba(255,255,255,0.09),
        inset 0 0 0 1px rgba(var(--wn-signal-rgb),0.9),
        0 2px 4px rgba(0,0,0,0.45);
    }

    /* ── Autocomplete ──────────────────────────────────────────────────── */

    #wikinaut-suggestions {
      position: absolute;
      bottom: calc(100% + 6px);
      left: 0;
      right: 0;
      display: none;
      flex-direction: column;
      background: #0C111E;
      border: 1px solid rgba(0,0,0,0.7);
      border-radius: 4px;
      box-shadow: inset 0 0 0 1px rgba(var(--wn-parchment-rgb),0.07), 0 10px 26px rgba(0,0,0,0.55);
      overflow: hidden;
      z-index: 5;
    }
    #wikinaut-suggestions[data-open="true"] { display: flex; }

    /* Destinations are encyclopedia entries — set them in the atlas serif. */
    .wikinaut-suggestion {
      padding: 8px 12px;
      border: none;
      background: transparent;
      color: rgba(var(--wn-parchment-rgb),0.85);
      font-family: ${TYPE.chart};
      font-size: 13.5px;
      text-align: left;
      cursor: pointer;
      border-bottom: 1px solid rgba(var(--wn-parchment-rgb),0.08);
    }
    .wikinaut-suggestion:last-child { border-bottom: none; }
    .wikinaut-suggestion:hover,
    .wikinaut-suggestion[aria-selected="true"] {
      background: rgba(var(--wn-accent-rgb),0.14);
      color: var(--wn-accent-hot);
      outline: none;
    }

    /* Field hints are sentences, so they are set in the readable telemetry register (like the
       status line and toasts), not in the letter-spaced engraved-label face. */
    .wikinaut-hint {
      min-height: 13px;
      font-family: ${TYPE.mono};
      font-size: 11px;
      line-height: 1.2;
      color: var(--wn-signal);
      opacity: 0;
      transition: opacity 140ms ease;
    }
    .wikinaut-hint[data-state="warn"] { opacity: 0.95; }
    .wikinaut-hint[data-state="info"] { color: rgba(var(--wn-dim-white-rgb),0.95); opacity: 1; }

    /* ── Route card — the atlas plate ────────────────────────────────────
       The signature surface: a celestial-chart plate inset into the fascia. Double
       hairline frame like an engraved atlas border, a static warm star field, gold
       voyage line, serif star names. Paper doesn't drift: the plate is static. */

    #wikinaut-route-card {
      grid-column: 1 / -1;
      position: relative;
      padding: 10px 12px 8px;
      border: 1px solid rgba(0,0,0,0.75);
      border-radius: 4px;
      background:
        radial-gradient(1px 1px at 20% 30%, rgba(255,255,255,0.5), transparent),
        radial-gradient(1px 1px at 70% 60%, rgba(var(--wn-accent-glow-rgb),0.55), transparent),
        radial-gradient(1px 1px at 45% 80%, rgba(var(--wn-blue-glow-rgb),0.45), transparent),
        radial-gradient(1px 1px at 88% 25%, rgba(255,255,255,0.4), transparent),
        var(--wn-space-ink);
      background-size: 200px 100px, 240px 120px, 180px 90px, 220px 110px, 100% 100%;
      box-shadow:
        inset 0 2px 8px rgba(0,0,0,0.6),
        inset 0 0 0 1px rgba(var(--wn-parchment-rgb),0.10),
        inset 0 0 0 4px var(--wn-space-ink),
        inset 0 0 0 5px rgba(var(--wn-parchment-rgb),0.06);
      overflow: hidden;
    }

    /* Telemetry readout: amber phosphor over the plate's top edge. */
    #wikinaut-status {
      font-family: ${TYPE.mono};
      font-size: 11.5px;
      letter-spacing: 0.02em;
      color: var(--wn-accent-glow);
      margin-bottom: 6px;
    }
    /* In flight the readout keeps to one line: a wrapped one made the console taller, which slid the
       live Abort key out from under the pointer. */
    #wikinaut-panel:is([data-phase="countdown"], [data-phase="launching"], [data-phase="flying"]) #wikinaut-status {
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    /* Faults switch the readout to the signal color — nothing else on the console is red. */
    #wikinaut-status[data-error="true"] { color: var(--wn-signal); }
    #wikinaut-status[data-error="true"]::before { content: '⚠ '; }

    /* Arrival recap: the finished chart's title. The status line stays in the page for screen
       readers, which announce it. */
    #wikinaut-recap {
      display: flex;
      flex-wrap: wrap;
      align-items: flex-end;
      gap: 6px 30px;
      padding: 4px 4px 8px;
      animation: wikinaut-plot-on 420ms ease both;
    }
    #wikinaut-recap[hidden], #wikinaut-recap [hidden] { display: none; }
    #wikinaut-recap span { font: 500 13px/1.4 ${TYPE.label}; color: var(--wn-dim-white); }
    #wikinaut-recap strong { display: block; font: 400 25px/1.1 ${TYPE.chart}; color: var(--wn-parchment); }
    #wikinaut-recap-title { flex: 1 1 260px; min-width: 0; }
    #wikinaut-recap-title strong { font-style: italic; font-size: 28px; color: var(--wn-accent-hot); overflow-wrap: anywhere; }
    .wikinaut-recap-figure { white-space: nowrap; }
    #wikinaut-recap-close { align-self: center; margin-left: auto; }
    #wikinaut-panel[data-recap="true"] #wikinaut-status {
      position: absolute;
      width: 1px;
      height: 1px;
      overflow: hidden;
      clip-path: inset(50%);
    }

    /* Coarse phase accents on the panel frame (data-phase is the single source of truth for
       "where are we in the flight loop"; data-launch/data-jumping/data-flying below are the
       finer per-beat FX timing set alongside phase transitions by their owning callers). */
    #wikinaut-panel[data-phase="plotting"] #wikinaut-status {
      animation: wikinaut-plotting-scan 1.1s ease-in-out infinite;
    }
    @keyframes wikinaut-plotting-scan {
      0%,100% { opacity: 1; }
      50%     { opacity: 0.45; }
    }
    #wikinaut-panel[data-phase="stalled"] {
      border-color: rgba(var(--wn-signal-rgb),0.6);
      box-shadow:
        inset 0 1px 0 rgba(255,255,255,0.08),
        inset 0 0 0 1px rgba(var(--wn-signal-rgb),0.35),
        0 14px 38px rgba(0,0,0,0.5),
        0 3px 10px rgba(0,0,0,0.4);
    }

    /* Launch key emphasis: once a course is charted, LAUNCH becomes a solid gold commit
       key — dark engraved text on an ember-gold cap, the one saturated element on the
       fascia — while CHART COURSE drops back to the quiet secondary look. Driven purely
       by the phase machine (data-phase); no class swapping in JS. The static styling keeps
       the emphasis when the pulse is silenced under reduced motion. */
    #wikinaut-panel[data-phase="course-ready"] #wikinaut-begin-button:not(:disabled) {
      background: linear-gradient(180deg, var(--wn-accent-glow) 0%, var(--wn-accent) 60%, var(--wn-accent-deep) 100%);
      color: var(--wn-ink);
      font-weight: 700;
      text-shadow: 0 1px 0 rgba(255,255,255,0.25);
      box-shadow:
        inset 0 1px 0 rgba(255,255,255,0.5),
        0 2px 6px rgba(0,0,0,0.5),
        0 0 14px rgba(var(--wn-accent-rgb),0.35);
      animation: wikinaut-launch-ready 1.8s ease-in-out infinite;
    }
    @keyframes wikinaut-launch-ready {
      0%,100% { box-shadow: inset 0 1px 0 rgba(255,255,255,0.5), 0 2px 6px rgba(0,0,0,0.5), 0 0 10px rgba(var(--wn-accent-rgb),0.25); }
      50%     { box-shadow: inset 0 1px 0 rgba(255,255,255,0.5), 0 2px 6px rgba(0,0,0,0.5), 0 0 22px rgba(var(--wn-accent-rgb),0.55); }
    }
    #wikinaut-panel[data-phase="course-ready"] #wikinaut-chart-button {
      background: linear-gradient(180deg, #1B2136 0%, #141927 100%);
      color: rgba(var(--wn-dim-white-rgb),0.9);
    }

    /* Route pager: floats top-right of the route card whenever several equally-short routes
       were charted — ◀ Route k/N ▶. Only meaningful before launch — CSS gates it to the
       course-ready phase (the JS keeps it hidden entirely when there's just one route). */
    #wikinaut-route-pager {
      position: absolute;
      top: 6px;
      right: 8px;
      display: flex;
      align-items: center;
      gap: 4px;
      z-index: 2;
    }
    #wikinaut-route-pager[hidden] { display: none; }
    #wikinaut-route-prev, #wikinaut-route-next {
      padding: 3px 6px;
      line-height: 0;
    }
    #wikinaut-route-prev svg, #wikinaut-route-next svg { display: block; }
    #wikinaut-route-label {
      font-family: ${TYPE.label};
      font-size: 9.5px;
      font-weight: 600;
      letter-spacing: 0.16em;
      color: rgba(var(--wn-parchment-rgb),0.75);
      text-transform: uppercase;
      white-space: nowrap;
    }
    #wikinaut-panel:not([data-phase="course-ready"]) #wikinaut-route-pager { display: none; }
    /* Keep long status lines clear of the floating pager while it's shown. */
    #wikinaut-panel[data-phase="course-ready"]
      #wikinaut-route-card:has(#wikinaut-route-pager:not([hidden])) #wikinaut-status {
      padding-right: 128px;
    }

    /* Alternate equally-short routes: dim, thin underlay fan beneath the selected path. */
    .wikinaut-route-alt { fill: none; stroke-width: 1; stroke-linecap: round; stroke-dasharray: 3 4; }

    /* Star-chart screen — grows in place when a course is charted (data-expanded). */
    #wikinaut-starmap {
      max-height: 0;
      opacity: 0;
      overflow: hidden;
      transition: max-height 300ms ease, opacity 260ms ease, margin 260ms ease;
    }
    /* Mid-flight the chart was already open on the page the ship just left. Unfolding it again
       slid the live Abort key ~190px, and a press that straddled the slide never became a click. */
    #wikinaut-panel[data-resuming="true"] #wikinaut-starmap { transition: none; }
    #wikinaut-panel[data-expanded="true"] #wikinaut-starmap {
      max-height: 188px;
      opacity: 1;
      margin: 4px 0 2px;
    }
    #wikinaut-starchart { display: block; width: 100%; height: 176px; }

    /* Graticule: hairline chart-blue meridians and parallels, like an atlas plate's grid. */
    .wikinaut-chart-grid path { fill: none; stroke: rgba(var(--wn-blue-rgb),0.2); stroke-width: 0.7; }
    .wikinaut-chart-star { fill: var(--wn-parchment); }

    /* The course: pencilled in dots, dashed while it is being flown, solid ink once flown. */
    .wikinaut-leg, .wikinaut-leg-pencil {
      fill: none;
      stroke: rgba(var(--wn-parchment-rgb),0.5);
      stroke-width: 1.8;
      stroke-linecap: round;
      stroke-dasharray: 0.1 7;
    }
    .wikinaut-leg.flown { stroke: var(--wn-accent); stroke-width: 2.6; stroke-dasharray: none; }
    .wikinaut-leg.held { visibility: hidden; }
    .wikinaut-chart-ship { display: none; fill: var(--wn-accent-hot); }
    #wikinaut-panel:is([data-phase="countdown"], [data-phase="launching"], [data-phase="flying"]) .wikinaut-leg.current {
      stroke: var(--wn-accent-glow);
      stroke-dasharray: 7 6;
    }
    #wikinaut-panel:is([data-phase="countdown"], [data-phase="launching"], [data-phase="flying"]) .wikinaut-chart-ship { display: block; }

    .wikinaut-wp-node { fill: var(--wn-space-ink); stroke: rgba(var(--wn-parchment-rgb),0.65); stroke-width: 1.3; }
    .wikinaut-wp.flown .wikinaut-wp-node { fill: var(--wn-accent); stroke: var(--wn-accent); }
    .wikinaut-wp.current .wikinaut-wp-node { stroke: var(--wn-accent-glow); stroke-width: 2.2; }
    /* A page several routes pass through is ONE star; a brighter rim marks where they converge. */
    .wikinaut-wp.shared:not(.flown) .wikinaut-wp-node { stroke: rgba(var(--wn-parchment-rgb),0.9); }
    /* Waypoints only the OTHER routes visit: quiet unlabelled markers. */
    .wikinaut-wp.off-route .wikinaut-wp-node { stroke: rgba(var(--wn-blue-rgb),0.8); }
    /* The destination is the brightest star on the plate. */
    .wikinaut-wp.dest .wikinaut-wp-node { fill: var(--wn-accent-hot); stroke: none; }
    .wikinaut-wp-leader { stroke: rgba(var(--wn-parchment-rgb),0.35); stroke-width: 0.7; }
    /* Star names in the atlas serif, italicized: the chart's signature lettering. The plate-colored
       outline keeps a name readable where a route line passes behind it. */
    .wikinaut-wp-label {
      fill: rgba(var(--wn-parchment-rgb),0.86);
      stroke: var(--wn-space-ink);
      stroke-width: 5px;
      stroke-linejoin: round;
      paint-order: stroke;
      font-family: ${TYPE.chart};
      font-style: italic;
    }
    .wikinaut-wp:is(.current, .dest) .wikinaut-wp-label { fill: var(--wn-accent-hot); }

    /* A newly charted course is plotted on from left to right; every later redraw is still. */
    #wikinaut-starchart[data-plotting="true"] :is(.wikinaut-leg, .wikinaut-wp, .wikinaut-route-alt) {
      animation: wikinaut-plot-on 260ms ease both;
      animation-delay: var(--d, 0ms);
    }
    @keyframes wikinaut-plot-on { from { opacity: 0; } }

    /* Atlas imprint line — the plate's publication cartouche. */
    #wikinaut-freshness {
      margin-top: 5px;
      min-height: 14px;   /* the date loads late; it must not push the Abort key up */
      line-height: 14px;
      font-family: ${TYPE.label};
      font-size: 9.5px;
      font-weight: 600;
      letter-spacing: 0.16em;
      text-transform: uppercase;
      color: rgba(var(--wn-parchment-rgb),0.62);
    }

    /* ── Launch sequence (spaceport gantry + bay doors + smoke + shake) ── */

    #wikinaut-launchpad {
      position: absolute;
      left: 50%;
      bottom: calc(100% - 8px);
      width: 150px;
      height: 132px;
      transform: translateX(-50%);
      pointer-events: none;
      opacity: 0;
      transition: opacity 220ms ease;
      z-index: 1;
    }
    #wikinaut-panel[data-launch="arming"] #wikinaut-launchpad,
    #wikinaut-panel[data-launch="launch"] #wikinaut-launchpad { opacity: 1; }

    /* Hangar-bay mouth the craft rises out of: a dark recess set into the fascia top,
       revealed when the bay doors part. Masked so it dissolves upward over the article
       instead of ending in a hard edge; a faint accent glow rises from the bay floor. */
    #wikinaut-launchpad::before {
      content: '';
      position: absolute;
      left: 50%;
      bottom: 0;
      width: 96px;
      height: 64px;
      transform: translateX(-50%);
      border-radius: 12px 12px 0 0;
      background:
        radial-gradient(80% 55% at 50% 100%, rgba(var(--wn-accent-rgb),0.20), transparent 72%),
        linear-gradient(180deg, rgba(var(--wn-space-ink-rgb),0.55), rgba(var(--wn-space-ink-rgb),0.96) 70%);
      box-shadow:
        inset 0 0 0 1px rgba(var(--wn-steel-dark-rgb),0.9),
        inset 0 6px 14px rgba(0,0,0,0.7);
      -webkit-mask-image: linear-gradient(180deg, transparent 0%, #000 36%);
      mask-image: linear-gradient(180deg, transparent 0%, #000 36%);
    }

    .wikinaut-gantry-svg { position: absolute; inset: 0; width: 100%; height: 100%; overflow: visible; }
    .wikinaut-gantry {
      transform: scaleY(0);
      transform-origin: 50% 100%;
      transition: transform 460ms cubic-bezier(.2,.8,.2,1);
    }
    /* Steel service tower, not a neon hologram. Each member is drawn twice — a dark
       under-stroke below the lit steel — so the rig reads over the white article page
       as well as against dark imagery (light-only strokes vanished on white). */
    .wikinaut-gantry line {
      stroke: rgba(var(--wn-steel-hi-rgb),0.85);
      stroke-width: 1.8;
      stroke-linecap: round;
      filter: drop-shadow(0 1px 2px rgba(0,0,0,0.6));
    }
    .wikinaut-gantry-back line {
      stroke: rgba(var(--wn-steel-shadow-rgb),0.85);
      stroke-width: 4;
      filter: none;
    }
    #wikinaut-panel[data-launch="arming"] .wikinaut-gantry,
    #wikinaut-panel[data-launch="launch"] .wikinaut-gantry { transform: scaleY(1); }
    /* On ignition the gantry falls away as the ship clears it. */
    #wikinaut-panel[data-launch="launch"] .wikinaut-gantry {
      animation: wikinaut-gantry-drop 700ms 360ms ease-in forwards;
    }
    @keyframes wikinaut-gantry-drop {
      to { transform: scaleY(1) translateY(26px); opacity: 0; }
    }

    /* Two hatch leaves that exactly seal the bay mouth (96px, 18%–82% of the pad) when
       closed, and slide flush to its flanks when parted — doors OF something, not
       free-floating pills. */
    .wikinaut-baydoor {
      position: absolute;
      bottom: 0;
      width: 32%;
      height: 9px;
      background: linear-gradient(180deg, var(--wn-steel), var(--wn-steel-dark));
      border: 1px solid rgba(var(--wn-accent-rgb),0.5);
      border-radius: 2px;
      transition: transform 380ms ease;
    }
    .wikinaut-baydoor.left { left: 18%; }
    .wikinaut-baydoor.right { right: 18%; }
    #wikinaut-panel[data-launch="arming"] .wikinaut-baydoor.left,
    #wikinaut-panel[data-launch="launch"] .wikinaut-baydoor.left { transform: translateX(-100%); }
    #wikinaut-panel[data-launch="arming"] .wikinaut-baydoor.right,
    #wikinaut-panel[data-launch="launch"] .wikinaut-baydoor.right { transform: translateX(100%); }

    /* (The old pad-level exhaust bloom is gone — the ship's own launch torch plus the
       ignition flash below carry the blast; the pad keeps its smoke.) */

    /* Billowing smoke clouds at the pad. */
    .wikinaut-smoke { position: absolute; left: 0; right: 0; bottom: 0; height: 40px; }
    .wikinaut-smoke-puff {
      position: absolute;
      bottom: 0;
      width: 38px;
      height: 38px;
      border-radius: 50%;
      background: radial-gradient(circle, rgba(196,210,230,0.6), rgba(120,135,162,0.28) 58%, transparent 76%);
      opacity: 0;
    }
    #wikinaut-panel[data-launch="launch"] .wikinaut-smoke-puff {
      animation: wikinaut-smoke-billow 1200ms ease-out forwards;
    }
    @keyframes wikinaut-smoke-billow {
      0%   { transform: translate(0, 6px) scale(0.3); opacity: 0; }
      25%  { opacity: 0.85; }
      100% { transform: translate(var(--wn-smoke-dx, 0), -26px) scale(1.7); opacity: 0; }
    }

    #wikinaut-countdown {
      position: absolute;
      inset: 0;
      display: none;
      align-items: center;
      justify-content: center;
      font-family: ${TYPE.mono};
      font-size: 60px;
      font-weight: 700;
      color: var(--wn-accent-hot);
      text-shadow: 0 0 18px rgba(var(--wn-accent-rgb),0.8);
      pointer-events: none;
      z-index: 3;
    }
    #wikinaut-countdown[data-on="true"] { display: flex; }

    /* Sustained, escalating launch shake — amplitude ramps over the burn, then settles. */
    /* Tempo-scaled so it covers the whole climb (beat(170) + beat(1000)) at any speed. */
    #wikinaut-root[data-shake="true"] #wikinaut-panel {
      animation: wikinaut-shake calc(1170ms * var(--wn-tempo, 1)) ease-in-out;
    }
    @keyframes wikinaut-shake {
      0%   { transform: translate(-50%, 0); }
      8%   { transform: translate(calc(-50% - 1px), 0.5px); }
      18%  { transform: translate(calc(-50% + 2px), -1px); }
      30%  { transform: translate(calc(-50% - 3px), 1.5px); }
      42%  { transform: translate(calc(-50% + 4px), -2px); }
      54%  { transform: translate(calc(-50% - 6px), 2.5px); }
      66%  { transform: translate(calc(-50% + 7px), -3px); }
      76%  { transform: translate(calc(-50% - 5px), 2px); }
      86%  { transform: translate(calc(-50% + 3px), -1px); }
      94%  { transform: translate(calc(-50% - 1px), 0.5px); }
      100% { transform: translate(-50%, 0); }
    }

    /* Ignition: a white-hot flash and an expanding shock-ring at the engine bell. */
    .wikinaut-ignition {
      position: fixed;
      width: 96px; height: 96px;
      margin: -48px 0 0 -48px;
      border-radius: 50%;
      background: radial-gradient(circle, rgba(255,255,255,0.96), rgba(255,214,130,0.72) 28%, rgba(255,140,46,0.36) 54%, transparent 72%);
      pointer-events: none;
      z-index: 2147483005;
      animation: wikinaut-ignition 540ms ease-out forwards;
    }
    @keyframes wikinaut-ignition {
      0%   { transform: scale(0.2); opacity: 0; }
      16%  { opacity: 1; }
      100% { transform: scale(1.7); opacity: 0; }
    }
    .wikinaut-shockwave {
      position: fixed;
      width: 176px; height: 176px;
      margin: -88px 0 0 -88px;
      border-radius: 50%;
      border: 2px solid rgba(255,210,140,0.9);
      box-shadow: 0 0 18px rgba(255,170,70,0.7);
      pointer-events: none;
      z-index: 2147483005;
      /* Same expanding-ring curve as a touchdown burst — element size sets the reach. */
      animation: wikinaut-landing-burst 640ms cubic-bezier(.2,.7,.3,1) forwards;
    }

    /* ── Minimized tab ─────────────────────────────────────────────────── */

    #wikinaut-panel[data-minimized="true"] { display: none; }
    /* Lined up with the console's right edge, which also keeps it off Wikipedia's own button in
       the bottom right corner. */
    #wikinaut-tab {
      position: fixed;
      right: max(14px, calc((100% - 960px) / 2));
      bottom: 0;
      z-index: 2147483000;
      display: flex;
      max-width: calc(100vw - 28px);
      overflow: hidden;
      background: linear-gradient(180deg, #181E31 0%, #10141F 100%);
      border: 1px solid rgba(0,0,0,0.65);
      border-bottom: none;
      border-radius: 6px 6px 0 0;
      box-shadow: inset 0 1px 0 rgba(255,255,255,0.08), 0 4px 18px rgba(0,0,0,0.4);
    }
    #wikinaut-tab[hidden], #wikinaut-tab [hidden] { display: none; }
    #wikinaut-tab button {
      display: flex;
      align-items: center;
      gap: 9px;
      height: 40px;
      min-width: 0;
      padding: 0 14px;
      border: none;
      background: transparent;
      color: var(--wn-parchment);
      font: 600 13px ${TYPE.label};
      white-space: nowrap;
      cursor: pointer;
      transition: background 120ms;
    }
    #wikinaut-tab button:hover { background: rgba(var(--wn-accent-rgb),0.12); }
    #wikinaut-tab button:focus-visible { outline: 2px solid var(--wn-accent-glow); outline-offset: -3px; }
    #wikinaut-tab svg { flex: none; fill: var(--wn-accent); }
    #wikinaut-tab-course { overflow: hidden; text-overflow: ellipsis; }
    #wikinaut-tab-course[data-course="true"] { font: italic 15px ${TYPE.chart}; }
    #wikinaut-tab-jumps { flex: none; color: var(--wn-dim-white); font-weight: 500; }
    #wikinaut-tab-jumps:empty { display: none; }
    #wikinaut-tab #wikinaut-tab-launch {
      flex: none;
      background: linear-gradient(180deg, var(--wn-accent-glow) 0%, var(--wn-accent) 60%, var(--wn-accent-deep) 100%);
      color: var(--wn-ink);
    }
    #wikinaut-tab #wikinaut-tab-launch:hover { background: var(--wn-accent-glow); }
    #wikinaut-tab #wikinaut-tab-launch:focus-visible { outline-color: var(--wn-ink); }

    /* ── Settings drawer ───────────────────────────────────────────────── */

    #wikinaut-settings-section {
      grid-column: 1 / -1;
      display: grid;
      grid-template-columns: auto 1fr auto;
      align-items: center;
      gap: 10px 14px;
      padding: 10px 12px;
      border: 1px solid rgba(0,0,0,0.7);
      border-radius: 4px;
      background: var(--wn-space-ink);
      box-shadow: inset 0 2px 6px rgba(0,0,0,0.5), inset 0 0 0 1px rgba(var(--wn-parchment-rgb),0.06);
    }
    #wikinaut-settings-section[hidden] { display: none; }

    .wikinaut-settings-row { display: contents; }
    .wikinaut-settings-label {
      font-family: ${TYPE.label};
      font-size: 9.5px;
      font-weight: 600;
      letter-spacing: 0.16em;
      text-transform: uppercase;
      color: rgba(var(--wn-parchment-rgb),0.72);
    }
    .wikinaut-settings-value { font-family: ${TYPE.mono}; font-size: 11px; color: var(--wn-accent-glow); }
    .wikinaut-range { width: 100%; accent-color: var(--wn-accent); }
    .wikinaut-color-input {
      width: 40px; height: 24px; padding: 0;
      background: transparent; border: 1px solid rgba(var(--wn-parchment-rgb),0.3); border-radius: 3px;
      cursor: pointer;
    }
    #wikinaut-backend-input {
      grid-column: 2 / -1;
      padding: 7px 10px;
      background: rgba(0,0,0,0.4);
      border: 1px solid rgba(var(--wn-parchment-rgb),0.14);
      border-radius: 3px;
      color: var(--wn-parchment);
      font-family: ${TYPE.mono};
      font-size: 12px;
      outline: none;
    }
    #wikinaut-backend-input:focus { border-color: rgba(var(--wn-accent-rgb),0.65); box-shadow: 0 0 0 1px rgba(var(--wn-accent-rgb),0.3); }
    #wikinaut-backend-hint { grid-column: 2 / -1; margin-top: -6px; }
    #wikinaut-backend-hint[data-state="idle"] { display: none; }
    #wikinaut-settings-reset { grid-column: 1 / -1; justify-self: start; }

    /* ── Ship ──────────────────────────────────────────────────────────── */

    #wikinaut-ship-shell {
      position: fixed;
      left: 0;
      top: 0;
      width: ${CONFIG.figureSize}px;
      height: ${CONFIG.figureSize}px;
      z-index: 2147483004;
      pointer-events: none;
      opacity: 0;
      transition: opacity 200ms ease;
      will-change: transform;
    }
    #wikinaut-ship-shell[data-visible="true"] { opacity: 1; }
    /* The hidden ship is opacity:0 (kept in layout for position continuity), so without this
       its pose keyframes (hover, core pulse, flame flicker) run invisibly on every article
       forever. An idle page must schedule zero animation work. */
    #wikinaut-ship-shell[data-visible="false"] * { animation: none !important; }
    /* Soft engine aura so the craft reads against dense article text. */
    #wikinaut-ship-shell::before {
      content: '';
      position: absolute;
      inset: -45%;
      border-radius: 50%;
      background: radial-gradient(circle, rgba(var(--wn-accent-rgb),0.30), rgba(var(--wn-accent-rgb),0.10) 46%, transparent 70%);
      pointer-events: none;
      z-index: -1;
    }
    /* Cyan rim-glow on the whole hull (doesn't fight the animated core/body filters). */
    #wikinaut-ship-shell svg { width: 100%; height: 100%; overflow: visible; filter: drop-shadow(0 0 5px rgba(var(--wn-accent-rgb),0.55)); }

    /* Gunmetal fighter: metallic hull, tinted canopy, glowing blue engine. */
    .wikinaut-ship-hull {
      fill: url(#wikinaut-hull-grad);
      stroke: var(--wn-steel-shadow);
      stroke-width: 1;
      stroke-linejoin: round;
      filter: drop-shadow(0 1px 2px rgba(0,0,0,0.55));
    }
    .wikinaut-ship-wing {
      fill: url(#wikinaut-wing-grad);
      stroke: var(--wn-steel-shadow);
      stroke-width: 0.9;
      stroke-linejoin: round;
    }
    .wikinaut-ship-canopy {
      fill: url(#wikinaut-canopy-grad);
      stroke: rgba(199,210,224,0.5);
      stroke-width: 0.6;
    }
    .wikinaut-ship-line {
      fill: none;
      stroke: var(--wn-steel-shadow);
      stroke-width: 0.7;
      stroke-linecap: round;
      stroke-linejoin: round;
      opacity: 0.5;
    }
    .wikinaut-ship-thruster {
      fill: var(--wn-ship-color, ${PALETTE.blue});
      opacity: 0;
      filter: drop-shadow(0 0 6px var(--wn-ship-color, ${PALETTE.blue}));
    }

    /* Engine flame — anchored at the bell inside the rotated shell, so it always trails
       straight off the ship's tail at any heading (and points down on nose-up launch).
       Blended look: white-hot core → cyan plume in cruise; a longer white+orange torch at
       launch. Outer group scales for length per state; inner group carries the flicker. */
    .wikinaut-ship-flame { opacity: 0; transform-origin: 12px 36px; transition: opacity 160ms ease; }
    .wikinaut-ship-flame-flicker { transform-origin: 12px 36px; }
    .wikinaut-ship-flame-glow  { fill: url(#wikinaut-flame-glow); }
    /* Plume + glow tint follow the Ship color setting (white-hot core and launch-orange
       mid stay fixed); fallbacks guard against the shell ever losing its var host again. */
    .wikinaut-ship-flame-plume {
      fill: var(--wn-ship-color, ${PALETTE.accent});
      filter: drop-shadow(0 0 5px var(--wn-ship-color, ${PALETTE.accent}));
    }
    .wikinaut-flame-glow-tint { stop-color: var(--wn-ship-color, ${PALETTE.accent}); }
    .wikinaut-ship-flame-mid   { fill: #FF9A3C; opacity: 0; }
    .wikinaut-ship-flame-core  { fill: #FFFFFF; }
    /* Cruise thrust: cyan flame, fast flicker (no orange). */
    #wikinaut-ship-shell[data-pose="walking"] .wikinaut-ship-flame,
    #wikinaut-ship-shell[data-pose="victory"] .wikinaut-ship-flame,
    #wikinaut-ship-shell[data-pose="push"] .wikinaut-ship-flame { opacity: 1; }
    #wikinaut-ship-shell[data-pose="walking"] .wikinaut-ship-flame-flicker,
    #wikinaut-ship-shell[data-pose="victory"] .wikinaut-ship-flame-flicker,
    #wikinaut-ship-shell[data-pose="push"] .wikinaut-ship-flame-flicker { animation: wikinaut-flame-flicker2 110ms steps(2) infinite; }
    /* Launch torch: longer, with a white-hot core + orange base (wins over cruise). */
    #wikinaut-ship-shell[data-thrust="launch"] .wikinaut-ship-flame { opacity: 1; transform: scaleX(1.55); }
    #wikinaut-ship-shell[data-thrust="launch"] .wikinaut-ship-flame-flicker { animation: wikinaut-flame-flicker2 80ms steps(2) infinite; }
    #wikinaut-ship-shell[data-thrust="launch"] .wikinaut-ship-flame-mid { opacity: 0.95; }
    /* Boost burn: the long torch in the ship's own color for as long as the burn lasts. */
    #wikinaut-ship-shell[data-pose="boost"] .wikinaut-ship-flame { opacity: 1; transform: scaleX(1.55); }
    #wikinaut-ship-shell[data-pose="boost"] .wikinaut-ship-flame-flicker { animation: wikinaut-flame-flicker2 80ms steps(2) infinite; }
    @keyframes wikinaut-flame-flicker2 {
      0%   { transform: scaleX(0.9) scaleY(1.06); opacity: 0.82; }
      100% { transform: scaleX(1.1) scaleY(0.94); opacity: 1; }
    }

    .wikinaut-ship-body { transform-origin: 50% 50%; }

    /* ── Trail canvas ──────────────────────────────────────────────────── */
    #wikinaut-trail-canvas { position: fixed; inset: 0; pointer-events: none; z-index: 2147483001; }

    /* ── Hyperspace jump layer ─────────────────────────────────────────── */

    #wikinaut-jump-layer {
      position: fixed;
      inset: 0;
      z-index: 2147483003;
      pointer-events: none;
      display: none;
      overflow: hidden;
      isolation: isolate;   /* contain the warp layers' mix-blend-mode to this overlay */
    }
    #wikinaut-jump-layer[data-open="true"] { display: block; }
    #wikinaut-jump-layer[data-journey-portal="true"] { z-index: ${CONFIG.journeyPortalZ}; }

    /* Lightspeed jump: star-streaks stretch radially out of the jump point, a white-out
       core blooms, and the whole field zooms forward. (Reused in reverse for arrival.) */
    .wikinaut-warp {
      position: absolute;
      left: var(--wn-slit-x, 50%);
      top: var(--wn-slit-y, 50%);
    }

    /* 56 of these play at once, so the streak animates a COMPOSITABLE property. Growing 'width'
       (the old keyframe) is a layout property: 56 elements re-laid-out and repainted every
       frame, on the main thread, at exactly the moment the arrival path is also running its
       synchronous full-page link scan. Fixed width + scaleX is the identical picture without
       the layout. The per-streak angle arrives as --wn-streak-angle (set by
       Transition.renderHyperspace) so the keyframe can own the whole composed transform —
       writing 'transform' on the element directly would be clobbered by the animation.
       No will-change on these OR on the warp layers below: promoting them measurably HURT
       (a repeatable ~60ms stall at the jump — 56 new layers, and the tunnel/flash are
       tens-of-vmax mix-blend-mode elements whose textures are expensive to allocate).
       PIXELS are the budget here. Each streak used to carry a box-shadow glow, at 150vmax, inside
       a parent zooming to 1.5x (which rasterizes every streak at 1.5x in both axes): drawing the
       field froze the screen 100-300ms even on an empty page. The glow is now a second gradient
       baked into a 12px-tall box and the parent doesn't scale; frames hold at ~18ms. */
    .wikinaut-warp-streak {
      position: absolute;
      left: 0;
      top: -6px;
      height: 12px;
      width: 90vmax;
      transform-origin: 0 50%;
      transform: rotate(var(--wn-streak-angle, 0deg)) scaleX(0.0002);
      background:
        linear-gradient(90deg, #ffffff, var(--wn-accent-glow) 22%, var(--wn-accent) 44%, var(--wn-streak-a) 72%, transparent) 0 50% / 100% 2px no-repeat,
        linear-gradient(180deg, transparent, rgba(var(--wn-accent-rgb),0.38), transparent);
      animation: wikinaut-streak calc(${CONFIG.jumpDurationMs}ms * var(--wn-tempo, 1)) cubic-bezier(.5,0,.85,.5) forwards;
    }
    .wikinaut-warp[data-mode="arrive"] .wikinaut-warp-streak {
      animation: wikinaut-streak calc(${CONFIG.jumpDurationMs}ms * var(--wn-tempo, 1)) cubic-bezier(.2,.7,.3,1) reverse forwards;
    }
    @keyframes wikinaut-streak {
      0%   { transform: rotate(var(--wn-streak-angle, 0deg)) scaleX(0.0002); opacity: 0; }
      12%  { opacity: 1; }
      100% { transform: rotate(var(--wn-streak-angle, 0deg)) scaleX(1); opacity: 0; }
    }

    .wikinaut-flash {
      position: absolute;
      left: var(--wn-slit-x, 50%);
      top: var(--wn-slit-y, 50%);
      width: 40vmax;
      height: 40vmax;
      transform: translate(-50%, -50%) scale(0);
      border-radius: 50%;
      background: radial-gradient(circle, #ffffff 0%, #ffffff 14%, var(--wn-accent-glow) 34%, rgba(var(--wn-accent-rgb),0.5) 54%, transparent 76%);
      opacity: 0;
      animation: wikinaut-flash calc(${CONFIG.jumpDurationMs}ms * var(--wn-tempo, 1)) ease-in forwards;
    }
    .wikinaut-flash[data-mode="arrive"] { animation: wikinaut-flash calc(${CONFIG.jumpDurationMs}ms * var(--wn-tempo, 1)) ease-out reverse forwards; }
    @keyframes wikinaut-flash {
      0%   { opacity: 0; transform: translate(-50%,-50%) scale(0); }
      70%  { opacity: 0.6; }
      100% { opacity: 1; transform: translate(-50%,-50%) scale(1.1); }
    }
    /* Chromatic aberration: cyan + magenta fringes offset a few px, screened over the flash. */
    .wikinaut-flash::before, .wikinaut-flash::after {
      content: '';
      position: absolute;
      inset: 0;
      border-radius: 50%;
      mix-blend-mode: screen;
      opacity: 0.55;
    }
    .wikinaut-flash::before { background: radial-gradient(circle, rgba(var(--wn-accent-rgb),0.5) 0%, transparent 62%); transform: translate(-7px, -4px); }
    .wikinaut-flash::after  { background: radial-gradient(circle, rgba(var(--wn-streak-a-rgb),0.45) 0%, transparent 62%); transform: translate(7px, 4px); }

    /* Starfield tunnel: concentric cyan/purple rings rushing forward behind the streaks. */
    .wikinaut-warp-tunnel {
      position: absolute;
      left: var(--wn-slit-x, 50%);
      top: var(--wn-slit-y, 50%);
      width: 62vmax;
      height: 62vmax;
      transform: translate(-50%, -50%) scale(0.2);
      border-radius: 50%;
      background: repeating-radial-gradient(circle at 50% 50%,
        rgba(255,255,255,0) 0,
        rgba(var(--wn-accent-rgb),0.18) 5px,
        rgba(var(--wn-purple-rgb),0.16) 11px,
        rgba(255,255,255,0) 20px);
      mix-blend-mode: screen;
      filter: blur(1px);
      opacity: 0;
      animation: wikinaut-warp-tunnel calc(${CONFIG.jumpDurationMs}ms * var(--wn-tempo, 1)) cubic-bezier(.55,0,.85,.5) forwards;
    }
    .wikinaut-warp-tunnel[data-mode="arrive"] { animation: wikinaut-warp-tunnel calc(${CONFIG.jumpDurationMs}ms * var(--wn-tempo, 1)) cubic-bezier(.2,.7,.3,1) reverse forwards; }
    @keyframes wikinaut-warp-tunnel {
      0%   { opacity: 0; transform: translate(-50%,-50%) scale(0.2) rotate(0deg); }
      25%  { opacity: 0.9; }
      100% { opacity: 0; transform: translate(-50%,-50%) scale(2.6) rotate(42deg); }
    }

    /* Expanding motion-blur shock ring from the jump point. */
    .wikinaut-warp-ring {
      position: absolute;
      left: var(--wn-slit-x, 50%);
      top: var(--wn-slit-y, 50%);
      width: 24px;
      height: 24px;
      transform: translate(-50%, -50%) scale(0);
      border-radius: 50%;
      border: 3px solid rgba(var(--wn-accent-glow-rgb),0.9);
      box-shadow: 0 0 26px 6px rgba(var(--wn-accent-rgb),0.6), inset 0 0 18px rgba(255,255,255,0.7);
      filter: blur(1.5px);
      opacity: 0;
      animation: wikinaut-warp-ring calc(${CONFIG.jumpDurationMs}ms * var(--wn-tempo, 1)) cubic-bezier(.3,.7,.3,1) forwards;
    }
    .wikinaut-warp-ring[data-mode="arrive"] { animation-direction: reverse; }
    @keyframes wikinaut-warp-ring {
      0%   { opacity: 0; transform: translate(-50%,-50%) scale(0); }
      12%  { opacity: 1; }
      100% { opacity: 0; transform: translate(-50%,-50%) scale(26); }
    }

    /* White-hot core bloom at the center of the jump. */
    .wikinaut-warp-core {
      position: absolute;
      left: var(--wn-slit-x, 50%);
      top: var(--wn-slit-y, 50%);
      width: 13vmax;
      height: 13vmax;
      transform: translate(-50%, -50%) scale(0);
      border-radius: 50%;
      background: radial-gradient(circle, #ffffff 0%, #ffffff 24%, var(--wn-accent-glow) 46%, rgba(var(--wn-accent-rgb),0) 72%);
      opacity: 0;
      /* Reuses the flash bloom curve — same shape family, no dedicated keyframe. */
      animation: wikinaut-flash calc(${CONFIG.jumpDurationMs}ms * var(--wn-tempo, 1)) ease-in forwards;
    }
    .wikinaut-warp-core[data-mode="arrive"] { animation: wikinaut-flash calc(${CONFIG.jumpDurationMs}ms * var(--wn-tempo, 1)) ease-out reverse forwards; }

    /* Degraded jump: the link couldn't be found on the live page, so the ship blinks out from
       its current position and the flight continues via a direct URL navigation. Reuses the
       flash/ring shapes but amber, with no chromatic split — visually distinct from a real
       jump so the player can tell a degraded hop from a normal one. */
    .wikinaut-flash-emergency {
      background: radial-gradient(circle, #ffffff 0%, #ffffff 10%, var(--wn-signal) 34%, rgba(var(--wn-signal-rgb),0.4) 54%, transparent 76%);
    }
    .wikinaut-flash-emergency::before,
    .wikinaut-flash-emergency::after { display: none; }
    .wikinaut-warp-ring-emergency {
      border-color: rgba(255,209,140,0.9);
      box-shadow: 0 0 22px 5px rgba(var(--wn-signal-rgb),0.55), inset 0 0 14px rgba(255,255,255,0.6);
    }

    /* Ship stretches along its heading then snaps to a point as it jumps to lightspeed;
       dropping out of warp replays the same stretch in reverse. (The old separate camera
       shudder is gone — the flash/streaks/stretch carry the punch-through.) */
    #wikinaut-ship-shell[data-pose="warp"] .wikinaut-ship-body {
      animation: wikinaut-warp-stretch calc(300ms * var(--wn-tempo, 1)) cubic-bezier(.6,0,.9,.4) forwards;
    }
    #wikinaut-ship-shell[data-pose="warp-in"] .wikinaut-ship-body {
      animation: wikinaut-warp-stretch calc(300ms * var(--wn-tempo, 1)) cubic-bezier(.2,.7,.3,1) reverse both;
    }
    @keyframes wikinaut-warp-stretch {
      0%   { transform: scaleX(1) scaleY(1); opacity: 1; }
      55%  { transform: scaleX(2.8) scaleY(0.62); opacity: 1; }
      100% { transform: scaleX(0.04) scaleY(0.32); opacity: 0; }
    }

    /* Boost ignition: the ship stretches along its heading and snaps BACK. It is burning up
       the flight path, not leaving the page, so it must not reuse [data-pose="warp"] — that one
       ends the keyframe at opacity 0 and holds there (animation-fill-mode: forwards),
       which made the ship vanish for the rest of the hop. */
    #wikinaut-ship-shell[data-pose="boost"] .wikinaut-ship-body {
      animation: wikinaut-boost-stretch calc(320ms * var(--wn-tempo, 1)) cubic-bezier(.4,0,.3,1) both;
    }
    @keyframes wikinaut-boost-stretch {
      0%   { transform: scaleX(1) scaleY(1); opacity: 1; }
      45%  { transform: scaleX(2.4) scaleY(0.7); opacity: 0.85; }
      100% { transform: scaleX(1) scaleY(1); opacity: 1; }
    }

    /* The console stays solid in flight: the ship flies above it, and a translucent plate let
       the article's text run through the readout. During a jump the plate itself dissolves and
       goes click-through, but the Abort key stays lit and clickable. The fade is therefore on
       the plate's paint and on each OTHER child, never an opacity on the panel, which would take
       the key with it. */
    #wikinaut-panel > * { transition: opacity 220ms ease; }
    /* That rule outranks .wikinaut-button, so the keys' own easing has to be restated with it. */
    #wikinaut-panel > .wikinaut-button {
      transition: opacity 220ms ease, box-shadow 120ms, background 120ms, color 120ms, transform 80ms;
    }
    #wikinaut-panel[data-jumping="true"] {
      pointer-events: none;
      z-index: 2147483647;   /* over the hyperspace field, so the flash can't bury the key */
      background: transparent;
      border-color: transparent;
      box-shadow: none;
    }
    #wikinaut-panel[data-jumping="true"]::after { opacity: 0; }
    #wikinaut-panel[data-jumping="true"] > :not(#wikinaut-begin-button, #wikinaut-launchpad) { opacity: 0.08; }
    #wikinaut-panel[data-jumping="true"] > #wikinaut-begin-button { pointer-events: auto; }

    /* ── Link-anchored FX (reticle lock + landing burst) ──────────────────
       Spawned at the target link's rect inside the (reparented, above-page)
       jump layer, so the animation reads as originating from the link itself. */
    /* Targeting reticle: snaps in from oversize with a quarter-turn (scan→lock), then
       holds a steady pulse over the link the ship is locked onto. */
    .wikinaut-reticle {
      position: absolute;
      transform: translate(-50%, -50%);
      border: 1.5px solid var(--wn-accent);
      border-radius: 4px;
      box-shadow: 0 0 12px rgba(var(--wn-accent-rgb),0.55), inset 0 0 10px rgba(var(--wn-accent-rgb),0.18);
      pointer-events: none;
      animation: wikinaut-reticle-lock 320ms cubic-bezier(.2,.8,.2,1) both,
                 wikinaut-reticle-pulse 1.1s ease-in-out 320ms infinite;
    }
    /* L-shaped corner brackets, the classic locked-on look. */
    .wikinaut-reticle::before,
    .wikinaut-reticle::after {
      content: '';
      position: absolute;
      left: -3px; right: -3px; top: -3px; bottom: -3px;
      border: 2px solid var(--wn-accent-glow);
      pointer-events: none;
    }
    .wikinaut-reticle::before { border-right: none; border-bottom: none; width: 9px; height: 9px; right: auto; bottom: auto; }
    .wikinaut-reticle::after  { border-left: none; border-top: none; width: 9px; height: 9px; left: auto; top: auto; }
    @keyframes wikinaut-reticle-lock {
      0%   { transform: translate(-50%,-50%) scale(1.9) rotate(-14deg); opacity: 0; }
      60%  { opacity: 1; }
      100% { transform: translate(-50%,-50%) scale(1) rotate(0deg); opacity: 1; }
    }
    @keyframes wikinaut-reticle-pulse {
      0%,100% { box-shadow: 0 0 8px rgba(var(--wn-accent-rgb),0.4), inset 0 0 8px rgba(var(--wn-accent-rgb),0.15); }
      50%     { box-shadow: 0 0 18px rgba(var(--wn-accent-rgb),0.75), inset 0 0 12px rgba(var(--wn-accent-rgb),0.35); }
    }

    .wikinaut-landing-burst {
      position: absolute;
      width: 64px;
      height: 64px;
      margin: -32px 0 0 -32px;
      border-radius: 50%;
      border: 2px solid var(--wn-accent-glow);
      box-shadow: 0 0 18px rgba(var(--wn-accent-rgb),0.7), inset 0 0 12px rgba(var(--wn-accent-rgb),0.4);
      pointer-events: none;
      animation: wikinaut-landing-burst 620ms ease-out forwards;
    }
    /* Trailing second ring for a touchdown shock-wave. */
    .wikinaut-landing-burst.secondary { border-color: var(--wn-accent); animation-delay: 120ms; opacity: 0.75; }
    @keyframes wikinaut-landing-burst {
      0%   { transform: scale(0.12); opacity: 0.95; }
      100% { transform: scale(1);    opacity: 0; }
    }

    /* Brief highlight pulse on a container Links.reveal just expanded, so uncovering a link
       inside a collapsed navbox/details reads as an intentional action, not the page silently
       shifting under the player. */
    .wikinaut-reveal-pulse { animation: wikinaut-reveal-pulse 900ms ease-out; }
    /* LITERAL accent gold on purpose: this class animates ARTICLE containers (navboxes the
       reveal just expanded) — outside all three --wn-* var hosts, where var() would be
       invalid and the pulse would vanish. Keep in sync with PALETTE.accent; it deliberately
       stays stock gold even when the player recolors the console (rare 900ms flash — not
       worth injecting inline vars onto arbitrary article elements). */
    @keyframes wikinaut-reveal-pulse {
      0%   { box-shadow: 0 0 0 0 rgba(243,174,69,0.65); }
      40%  { box-shadow: 0 0 0 6px rgba(243,174,69,0.28); }
      100% { box-shadow: 0 0 0 0 rgba(243,174,69,0); }
    }

    /* ── Toast ─────────────────────────────────────────────────────────── */

    /* showToast sets 'bottom' from the console's live top edge; the right edge lines up with
       the console's (it is min(960px, 100% - 28px) wide and centered). */
    .wikinaut-toast {
      position: fixed;
      right: max(14px, calc((100% - 960px) / 2));
      bottom: 120px;
      z-index: 2147483005;
      max-width: min(380px, calc(100vw - 40px));
      padding: 10px 14px;
      border: 1px solid rgba(var(--wn-signal-rgb),0.7);
      border-radius: 4px;
      background: #0C111E;
      box-shadow: inset 0 1px 0 rgba(255,255,255,0.06), 0 10px 26px rgba(0,0,0,0.55);
      color: var(--wn-signal);
      font-family: ${TYPE.mono};
      font-size: 11.5px;
      line-height: 1.5;
      animation: wikinaut-toast-in 200ms cubic-bezier(.2,.8,.2,1) forwards;
    }
    @keyframes wikinaut-toast-in {
      from { opacity: 0; transform: translateY(8px); }
      to   { opacity: 1; transform: translateY(0); }
    }

    /* ── Responsive ────────────────────────────────────────────────────── */

    @media (max-width: 640px) {
      #wikinaut-panel { grid-template-columns: 1fr auto auto auto; gap: 8px; padding: 10px 12px; }
      .wikinaut-field { grid-column: 1 / -1; }
      .wikinaut-button:not(.icon) { padding-left: 9px; padding-right: 9px; }
      #wikinaut-settings-section { grid-template-columns: auto 1fr; }
    }

    /* ── Reduced motion ────────────────────────────────────────────────────
       The JS flight path already collapses its timings and skips the warp/ignition
       visuals when reduce is set; here we silence every surviving decorative CSS
       keyframe (engine flame flicker, launch gantry/smoke/shake/ignition/
       shockwave, hyperspace zoom/streaks/flash/tunnel/ring/stretch, reticle, bursts,
       plotting blink, launch-ready pulse, toast slide) so nothing
       loops or jitters. */
    @media (prefers-reduced-motion: reduce) {
      #wikinaut-ship-shell .wikinaut-ship-body,
      #wikinaut-ship-shell .wikinaut-ship-flame-flicker,
      #wikinaut-root[data-shake="true"] #wikinaut-panel,
      .wikinaut-gantry, .wikinaut-smoke-puff,
      .wikinaut-warp, .wikinaut-warp-streak, .wikinaut-flash,
      .wikinaut-warp-tunnel, .wikinaut-warp-ring, .wikinaut-warp-core,
      .wikinaut-reticle, .wikinaut-landing-burst,
      .wikinaut-ignition, .wikinaut-shockwave,
      .wikinaut-reveal-pulse,
      .wikinaut-toast, #wikinaut-recap,
      #wikinaut-panel[data-phase="plotting"] #wikinaut-status,
      #wikinaut-panel[data-phase="course-ready"] #wikinaut-begin-button {
        animation: none !important;
      }
      #wikinaut-route-card { background-position: 0 0; }
    }
  `;

  // ─── State ──────────────────────────────────────────────────────────────────

  const dom = {};
  const runtime = {
    phase: 'idle',
    route: null,        // the SELECTED route — every flight consumer reads only this
    routes: null,       // all equally-short routes from the last chart (≤ CONFIG.maxRoutes)
    routeIndex: 0,      // which of `routes` is selected
    routesTotal: 0,     // how many equally short routes exist, charted or not
    // {flownMs, launchedAt} for the recap's flight time (see FlightClock), or null if this course
    // came from a version that didn't keep one.
    flight: null,
    selectedPage: null,
    figureAngle: 0,
    isWalking: false,
    figurePosition: {x: 0, y: 0},
    autocompleteTimer: 0,
    autocompleteAbortId: 0,
    suggestions: [],     // the titles currently listed under the destination input
    suggestionIndex: -1, // keyboard-highlighted suggestion (-1 = none)
    settingsOpen: false,
    // Set by Traversal.abort(); cleared by the next beginWalk. animate() and the flight's
    // checkpoints throw FlightAbandoned while it is set, so every await in the flight loop —
    // including tweens that START after the abort, which a captured generation can't catch —
    // unwinds before it can save, scroll, or navigate.
    abortRequested: false,
    // True from just before the flight navigates (the link click, or the by-URL fallback) until
    // this document goes away. The flight loop has already ended by then, so an abort has to stop
    // the pending navigation and settle the console itself.
    navigating: false,
    // Bumped every time a flight ends (resume()'s finally). Per-frame callbacks capture it and
    // bail when it moves, so a tween that outlives its flight — an error path tore the flight
    // down while a cruise was mid-air — stops scrolling the document and moving the ship.
    flightGeneration: 0,
    // {title, promise} of the first hop's link scan, started by beginWalk during the countdown
    // and consumed (then cleared) by resume(). Null at every other time.
    prescan: null,
  };

  // Thrown by a frame callback whose flight has already been torn down. animate() rejects with
  // it; Traversal.resume swallows it, because it is a clean stop and not a fault to narrate.
  class FlightAbandoned extends Error {
    constructor() {
      super('Flight abandoned.');
      this.code = 'wn/flight-abandoned';
    }
  }

  // ─── Phase machine (drives both nav-computer UI and ship) ─────────────────────
  // Single source of truth for "where are we in the flight loop". `data-phase` on the panel is
  // the coarse truth CSS keys off directly (plotting/stalled accents); the finer per-beat FX
  // (data-launch, data-jumping, data-flying) are set alongside phase transitions by the callers
  // that own them (beginWalk, Traversal) — not by the FX modules themselves.
  const PHASES = {
    IDLE: 'idle',
    DESTINATION_SET: 'destination-set',
    PLOTTING: 'plotting',
    COURSE_READY: 'course-ready',
    COUNTDOWN: 'countdown',
    LAUNCHING: 'launching',
    FLYING: 'flying',
    STALLED: 'stalled',
    ARRIVED: 'arrived',
  };

  const Phase = {
    set(next) {
      const prev = runtime.phase;
      runtime.phase = next;
      if (dom.panel) {
        dom.panel.dataset.phase = next;
        // Single writer for data-flying: derived from phase rather than set/cleared by hand
        // at each call site (that duplicated the phase machine's own signal).
        dom.panel.dataset.flying = next === PHASES.FLYING ? 'true' : 'false';
      }
      syncFlightControls(prev);
      Console.sync();
    },
    is(...names) {
      return names.includes(runtime.phase);
    },
  };

  // Countdown through touchdown: a flight owns the page, so the console's inputs are locked
  // and the Launch key is the Abort key.
  function inFlight() {
    return Phase.is(PHASES.COUNTDOWN, PHASES.LAUNCHING, PHASES.FLYING);
  }

  // ─── Backend URL (default + self-host override via GM storage) ────────────────

  const Backend = {
    // The stored override, trimmed ('' when unset, retired, or storage is unreadable) — the
    // single reader both getters share. An override naming a retired hosted default (see
    // CONFIG.retiredApiBaseUrls) reads as unset, so those players follow the current default.
    _stored() {
      try {
        const value =
          typeof GM_getValue === 'function'
            ? GM_getValue(CONFIG.backendUrlKey, '')
            : localStorage.getItem(CONFIG.backendUrlKey) || '';
        const stored = String(value || '').trim();
        return Backend._isRetired(stored) ? '' : stored;
      } catch {
        return '';
      }
    },

    _isRetired(url) {
      const normalize = (u) => String(u).trim().replace(/\/+$/, '').toLowerCase();
      const value = normalize(url);
      return Boolean(value) && CONFIG.retiredApiBaseUrls.some((u) => normalize(u) === value);
    },

    get url() {
      return Backend._stored().replace(/\/+$/, '') || CONFIG.apiBaseUrl;
    },

    get override() {
      return Backend._stored();
    },

    // Every charted course sends the player's current and destination article titles to this
    // URL, so only http(s) origins are accepted: without a scheme check a typo (or a pasted
    // "javascript:"/"data:" string) would be stored and handed to GM_xmlhttpRequest. Plain
    // http is allowed for local development but not for a remote host, where it would put
    // the titles on the wire in the clear.
    isValidUrl(url) {
      let parsed;
      try {
        parsed = new URL(String(url || '').trim());
      } catch {
        return false;
      }
      if (parsed.protocol === 'https:') return true;
      return parsed.protocol === 'http:' && LOCAL_HOSTS.has(parsed.hostname);
    },

    // Returns true when the value was accepted (an empty value clears the override).
    set(url) {
      const value = String(url || '').trim().replace(/\/+$/, '');
      if (value && !Backend.isValidUrl(value)) return false;
      try {
        if (typeof GM_setValue === 'function') GM_setValue(CONFIG.backendUrlKey, value);
        else if (value) localStorage.setItem(CONFIG.backendUrlKey, value);
        else localStorage.removeItem(CONFIG.backendUrlKey);
      } catch {}
      return true;
    },
  };

  // ─── Settings ─────────────────────────────────────────────────────────────

  const Settings = {
    _cache: null,

    // Settings persist permanently via GM storage (like the Backend URL), so they survive
    // across tabs and browser sessions. sessionStorage is only a fallback for environments
    // without the GM APIs, plus a one-time migration source from the pre-GM era.
    _read() {
      try {
        if (typeof GM_getValue === 'function') {
          const raw = GM_getValue(CONFIG.settingsStorageKey, '');
          if (raw) return JSON.parse(raw);
          const legacy = sessionStorage.getItem(CONFIG.settingsStorageKey);
          if (legacy) {
            GM_setValue(CONFIG.settingsStorageKey, legacy);
            return JSON.parse(legacy);
          }
          return null;
        }
        const raw = sessionStorage.getItem(CONFIG.settingsStorageKey);
        return raw ? JSON.parse(raw) : null;
      } catch {
        return null;
      }
    },

    _persist() {
      try {
        const raw = JSON.stringify(Settings._cache);
        if (typeof GM_setValue === 'function') GM_setValue(CONFIG.settingsStorageKey, raw);
        else sessionStorage.setItem(CONFIG.settingsStorageKey, raw);
      } catch {}
    },

    load() {
      // Filter to known keys so retired settings (e.g. the old trailColor, now derived
      // from travelerColor) fall out of the cache and out of the next persisted blob.
      const stored = Settings._read() || {};
      Settings._cache = Object.fromEntries(
        Object.keys(SETTINGS_DEFAULTS).map((k) => [k, stored[k] ?? SETTINGS_DEFAULTS[k]]));
      return Settings._cache;
    },

    save(patch) {
      Settings._cache = {...(Settings._cache ?? SETTINGS_DEFAULTS), ...patch};
      Settings._persist();
    },

    reset() {
      Settings._cache = {...SETTINGS_DEFAULTS};
      try {
        // No GM_deleteValue in the @grant list — an empty string reads as "unset" in _read.
        if (typeof GM_setValue === 'function') GM_setValue(CONFIG.settingsStorageKey, '');
        sessionStorage.removeItem(CONFIG.settingsStorageKey);
      } catch {}
    },

    get(key) {
      return (Settings._cache ?? SETTINGS_DEFAULTS)[key] ?? SETTINGS_DEFAULTS[key];
    },

    // Beat tempo derived from the flight-speed slider, relative to the default pace: a fast
    // setting shortens every cinematic hold, a slow one stretches it, so the setting governs
    // the whole flight rather than only the cruise. Bounded at both ends so the FX never become
    // unreadably quick or interminable. Consumed by beat() (JS holds) and by --wn-tempo (the
    // warp CSS animations), which is what keeps the two in step.
    tempo() {
      const speed =
        Number(Settings.get('walkingPixelsPerSecond')) || SETTINGS_DEFAULTS.walkingPixelsPerSecond;
      return clamp(SETTINGS_DEFAULTS.walkingPixelsPerSecond / speed, 0.55, 1.8);
    },

    // The derived colorway for the player's color (memoized per raw value). The raw pick
    // stays stored and shown in the color input; only the EMITTED colors are contrast-
    // lifted, so re-opening settings never mutates what the player chose.
    _colorway: null,
    _colorwayFor: '',
    colorway() {
      const raw = Settings.get('travelerColor');
      if (raw !== Settings._colorwayFor || !Settings._colorway) {
        Settings._colorway = deriveColorway(raw);
        Settings._colorwayFor = raw;
      }
      return Settings._colorway;
    },

    applyToDom() {
      if (!dom.root) return;
      const cw = Settings.colorway();
      // The whole accent family follows the player's color — ship, streaks, and every
      // console accent. The -rgb triplets must be overridden in lockstep: dozens of rules
      // read rgba(var(--wn-accent-rgb), α) and would otherwise keep the stock gold.
      // --wn-parchment/--wn-dim-white carry the console's body text, so they are tinted
      // too; without them most of the panel's lettering stays stock ivory/blue-grey no
      // matter what color the player picks.
      // Deliberately NOT overridden: --wn-signal (reserved fault red), --wn-blue/--wn-blue-glow
      // (graticule + next-waypoint distinction), --wn-purple (contrast lane/ring).
      const vars = {
        '--wn-ship-color': cw.base,
        '--wn-accent': cw.base,
        '--wn-accent-hot': cw.hot,
        '--wn-accent-glow': cw.glow,
        '--wn-accent-deep': cw.deep,
        '--wn-streak-a': cw.streakA,
        '--wn-streak-b': cw.streakB,
        '--wn-parchment': cw.parchment,
        '--wn-dim-white': cw.dimWhite,
        '--wn-ink': cw.ink,
      };
      // The ship shell and jump layer leave #wikinaut-root while a journey is active
      // (JourneyPortal mounts them on document.body), so every var must be set on each
      // host directly — a var set only on the root can't reach them there.
      const tempo = Settings.tempo();
      for (const el of [dom.root, dom.figure, dom.ripLayer]) {
        if (!el) continue;
        for (const [name, hex] of Object.entries(vars)) {
          el.style.setProperty(name, hex);
          if (name !== '--wn-ship-color') {
            el.style.setProperty(`${name}-rgb`, paletteChannels(hex));
          }
        }
        // Not a color: the unitless multiplier every warp animation's duration is calc()'d by,
        // so the CSS beats track the speed slider exactly as the JS ones do.
        el.style.setProperty('--wn-tempo', String(tempo));
      }
    },
  };

  // ─── FxLoop (single rAF owner) ────────────────────────────────────────────────
  // One requestAnimationFrame chain drives every per-frame consumer (the Trail canvas and
  // animate()'s tweens) instead of each running its own competing loop. Subscribers are
  // called with the frame timestamp and unsubscribe by returning false; the chain parks
  // itself when the last subscriber leaves, so idle pages schedule zero frames.
  //
  // TWO PHASES, and the split is load-bearing. Subscribers used to share one insertion-ordered
  // Set, which made their relative order depend on the route taken to get there: on a mid-route
  // page the cruise tween was added first and ran first, but on the LAUNCH page Trail._draw was
  // already resident from the liftoff climb, so the trail painted before the cruise had moved
  // the ship or scrolled the page — a plume one frame behind the nozzle, drawn against the
  // pre-scroll offset, shearing away from the ship whenever the camera moved fast. Movers run
  // in 'update', painters in 'draw', and the order stops being an accident of history.
  const FxLoop = {
    _update: new Set(),
    _draw: new Set(),
    _rafId: null,
    _ticking: false,

    add(fn, phase = 'update') {
      (phase === 'draw' ? FxLoop._draw : FxLoop._update).add(fn);
      // No scheduling mid-tick: a subscriber added from inside a frame callback (the cruise
      // feeds Trail.addPoint every frame) is picked up by the end-of-tick reschedule —
      // scheduling here too would stack extra rAF chains, exactly what this loop exists to
      // prevent.
      if (!FxLoop._rafId && !FxLoop._ticking) {
        FxLoop._rafId = requestAnimationFrame(FxLoop._tick);
      }
    },

    remove(fn) {
      FxLoop._update.delete(fn);
      FxLoop._draw.delete(fn);
    },

    _runPhase(subs, now) {
      for (const fn of [...subs]) {
        try {
          if (fn(now) === false) subs.delete(fn);
        } catch (error) {
          // A throwing subscriber is dropped rather than allowed to kill the shared loop.
          subs.delete(fn);
          console.warn('[Wikinaut] wn/fx-frame-failed', error);
        }
      }
    },

    _tick(now) {
      FxLoop._rafId = null;
      FxLoop._ticking = true;
      FxLoop._runPhase(FxLoop._update, now);
      FxLoop._runPhase(FxLoop._draw, now);
      FxLoop._ticking = false;
      if (FxLoop._update.size || FxLoop._draw.size) {
        FxLoop._rafId = requestAnimationFrame(FxLoop._tick);
      }
    },
  };

  // ─── Trail canvas (the ship's wake: one tapering ribbon, plus embers) ─────────

  const Trail = {
    canvas: null,
    ctx: null,
    points: [],
    sparks: [],
    _lastPointTime: 0,
    _dpr: 1,
    // Draw-time caches, rebuilt only when the player's color or the page's theme changes (never
    // per frame): the wake's strokes, the ember color, and the prerendered nozzle-flare sprite.
    _paletteKey: '',
    _dark: false,
    _strokes: null,
    _ember: '',
    _flareSprite: null,

    init() {
      const canvas = document.createElement('canvas');
      canvas.id = 'wikinaut-trail-canvas';
      Trail.canvas = canvas;
      Trail.ctx = canvas.getContext('2d');
      Trail._resize(canvas);
      dom.root.prepend(canvas);
      window.addEventListener('resize', () => Trail._resize(canvas), {passive: true});
    },

    // Back the canvas at device resolution so the plume stays crisp on HiDPI screens,
    // then draw in CSS pixels via a scaled transform.
    _resize(canvas) {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      Trail._dpr = dpr;
      canvas.width = Math.round(window.innerWidth * dpr);
      canvas.height = Math.round(window.innerHeight * dpr);
      canvas.style.width = `${window.innerWidth}px`;
      canvas.style.height = `${window.innerHeight}px`;
      Trail._paletteKey = '';   // the flare sprite bakes in the dpr — rebuild on change
    },

    // Points and sparks live in DOCUMENT coordinates (callers pass viewport positions; scroll
    // is added on write and subtracted at draw time). The wake is part of the article world:
    // when the camera scrolls, it streams past with the page instead of sticking to the glass.
    //
    // `now` is the FRAME TIMESTAMP the caller was handed, never a fresh performance.now():
    // _draw ages points against the rAF clock, and stamping them on the other one made the
    // freshest point's age negative every frame (see animate()). It stays optional only for
    // the handful of callers outside a frame.
    addPoint(x, y, now = performance.now()) {
      Trail.addPointDoc(
        x + CONFIG.figureSize / 2 + window.scrollX,
        y + CONFIG.figureSize / 2 + window.scrollY,
        now);
    },

    // The same, for callers that already hold DOCUMENT coordinates — the cruise plans and flies
    // in document space, so routing it through a viewport position and back cost two extra
    // scroll reads per frame (each one a forced layout, right after the frame's scrollTo).
    addPointDoc(cx, cy, now = performance.now()) {
      // Sample by DISTANCE, not on a 16ms timer. The old time throttle dropped roughly every
      // other point on a 120Hz display and emitted them unevenly under load; spacing the wake
      // in pixels gives the ribbon the same density at any refresh rate or flight speed.
      const last = Trail.points.length ? Trail.points[Trail.points.length - 1] : null;
      if (last) {
        const moved = Math.hypot(cx - last.x, cy - last.y);
        if (moved < 2 && now - Trail._lastPointTime < 32) return;
      }
      Trail._lastPointTime = now;
      Trail.points.push({x: cx, y: cy, t: now});
      // Occasional ember flung off the engine wash, drifting and decaying on its own.
      if (Math.random() < 0.5) {
        Trail.sparks.push({
          x: cx,
          y: cy,
          vx: (Math.random() - 0.5) * 0.9,
          vy: (Math.random() - 0.5) * 0.9,
          t: now,
          life: 360 + Math.random() * 360,
        });
      }
      // Trim from the front by copying the tail once, not with a per-point O(n) shift() at
      // ~60Hz. _draw's own compaction sweep keeps both arrays short in the steady state, so
      // this is a rarely-hit ceiling rather than the normal path.
      if (Trail.points.length > 180) Trail.points = Trail.points.slice(-140);
      if (Trail.sparks.length > 90) Trail.sparks = Trail.sparks.slice(-70);
      FxLoop.add(Trail._draw, 'draw');
    },

    // Radial shower of embers from a point (viewport coords in, doc coords stored) — used for
    // ignition and touchdown.
    burst(x, y, count = 16, now = performance.now()) {
      const docX = x + window.scrollX;
      const docY = y + window.scrollY;
      for (let i = 0; i < count; i += 1) {
        const a = Math.random() * Math.PI * 2;
        const sp = 1.4 + Math.random() * 2.6;
        Trail.sparks.push({
          x: docX, y: docY,
          vx: Math.cos(a) * sp,
          vy: Math.sin(a) * sp * 0.8,
          t: now,
          life: 360 + Math.random() * 460,
        });
      }
      if (Trail.sparks.length > 90) Trail.sparks = Trail.sparks.slice(-90);
      FxLoop.add(Trail._draw, 'draw');
    },

    // The ribbon is LAYERS full-length strokes laid on top of each other, each reaching less far back
    // than the one below and drawn wider, so together they taper, brighten and fade toward the
    // tail. Every stroke is one unbroken path. The wake used to be ~360 separate segments, whose
    // round caps overlapped into beads and which came apart at high speed and low frame rates.
    LAYERS: 18,   // few enough to be cheap, enough that each step in width is under a pixel

    // Works out those strokes, widest-reaching first, and the nozzle-flare sprite. All colors come
    // from the ONE player color via Settings.colorway(). _draw calls this every frame; it does
    // nothing unless the color or the page's theme changed.
    //
    // On a dark page the wake is light: a soft halo and a bright core, blended additively. Light
    // can't show on a white page, so there it is ink: a dark edge under the ship's color.
    _refreshPalette() {
      const cw = Settings.colorway();
      const dark = pageIsDark();
      const key = `${cw.base}${dark}`;
      if (key === Trail._paletteKey && Trail._strokes) return;
      Trail._paletteKey = key;
      Trail._dark = dark;

      const passes = dark
        ? [{tail: cw.trailTail, head: cw.base, alpha: 0.03, width: 18, min: 4},
          {tail: cw.base, head: cw.trailCore, alpha: 0.075, width: 7, min: 1.5}]
        : [{tail: cw.onLight, head: cw.onLight, alpha: 0.17, width: 11, min: 3.5},
          {tail: cw.base, head: cw.base, alpha: 0.13, width: 6, min: 1}];
      Trail._strokes = passes.flatMap(({tail, head, alpha, width, min}) =>
        Array.from({length: Trail.LAYERS}, (_, i) => {
          const near = i / Trail.LAYERS;   // 0: the whole wake … just under 1: only the nozzle end
          return {
            reach: 1 - near,
            style: rgbaFromHex(mixHex(tail, head, near), alpha),
            width: min + width * near,
          };
        }));
      Trail._ember = dark ? cw.trailCore : cw.onLight;
      const core = hexToRgb(cw.trailCore);
      const mid = hexToRgb(cw.base);

      // Nozzle flare, drawn once into an offscreen sprite (36×36 CSS px at device resolution)
      // instead of a createRadialGradient per frame.
      const dpr = Trail._dpr || 1;
      const sprite = document.createElement('canvas');
      sprite.width = sprite.height = Math.round(36 * dpr);
      const sctx = sprite.getContext('2d');
      const r = 18 * dpr;
      const flare = sctx.createRadialGradient(r, r, 0, r, r, r);
      flare.addColorStop(0, 'rgba(255,255,255,0.95)');
      flare.addColorStop(0.35, `rgba(${core.r},${core.g},${core.b},0.7)`);
      flare.addColorStop(1, `rgba(${mid.r},${mid.g},${mid.b},0)`);
      sctx.fillStyle = flare;
      sctx.fillRect(0, 0, sprite.width, sprite.height);
      Trail._flareSprite = sprite;
    },

    // Trace the wake from the ship back to `reach` (a fraction of the fade time) as one smooth path:
    // curves through the midpoints between samples, so a slow frame rate doesn't show as corners.
    // The far end is interpolated to the exact age, or the tail would retreat in visible steps.
    _trace(ctx, pts, now, reach, sx, sy) {
      const oldest = now - CONFIG.trailFadeMs * reach;
      let i = pts.length - 1;
      ctx.beginPath();
      ctx.moveTo(pts[i].x - sx, pts[i].y - sy);
      for (i -= 1; i > 0 && pts[i].t > oldest; i -= 1) {
        ctx.quadraticCurveTo(pts[i].x - sx, pts[i].y - sy,
          (pts[i].x + pts[i - 1].x) / 2 - sx, (pts[i].y + pts[i - 1].y) / 2 - sy);
      }
      const a = pts[i];
      const b = pts[i + 1];
      const t = clamp((oldest - a.t) / ((b.t - a.t) || 1), 0, 1);
      ctx.lineTo(lerp(a.x, b.x, t) - sx, lerp(a.y, b.y, t) - sy);
    },

    // Runs in the shared FxLoop's DRAW phase — after every mover has had its turn, so the
    // wake is painted against the ship position and scroll offset of THIS frame, not the last
    // one. Returns false (unsubscribes) once the last point/spark has faded, after painting
    // one final clear frame.
    _draw(now) {
      const ctx = Trail.ctx;
      if (!ctx) return false;
      const fadeMs = CONFIG.trailFadeMs;

      ctx.setTransform(Trail._dpr, 0, 0, Trail._dpr, 0, 0);
      ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);

      // Expire in place (write-index compaction) — no per-frame array reallocation. Points
      // are append-ordered by time; sparks have per-spark lifetimes, so both get the same
      // in-place sweep.
      const pts = Trail.points;
      let w = 0;
      for (let r = 0; r < pts.length; r += 1) {
        if (now - pts[r].t < fadeMs) pts[w++] = pts[r];
      }
      pts.length = w;
      const sparks = Trail.sparks;
      w = 0;
      for (let r = 0; r < sparks.length; r += 1) {
        if (now - sparks[r].t < sparks[r].life) sparks[w++] = sparks[r];
      }
      sparks.length = w;

      Trail._refreshPalette();

      const hasRibbon = pts.length > 1;
      if (hasRibbon || sparks.length) {
        // Points/sparks are stored in doc coords; render at doc − scroll so the wake stays
        // pinned to the article while the camera moves (the canvas itself stays fixed).
        const sx = window.scrollX;
        const sy = window.scrollY;
        ctx.globalCompositeOperation = Trail._dark ? 'lighter' : 'source-over';
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';

        if (hasRibbon) {
          // 1) The ribbon.
          for (const {reach, style, width} of Trail._strokes) {
            Trail._trace(ctx, pts, now, reach, sx, sy);
            ctx.lineWidth = width;
            ctx.strokeStyle = style;
            ctx.stroke();
          }

          // 2) Bright nozzle flare at the freshest point (prerendered sprite).
          const head = pts[pts.length - 1];
          ctx.drawImage(Trail._flareSprite, head.x - sx - 18, head.y - sy - 18, 36, 36);
        }

        // 3) Embers (independent of the ribbon, so ignition/landing bursts show too).
        ctx.fillStyle = Trail._ember;
        for (const s of sparks) {
          const sAge = (now - s.t) / s.life;
          const e = 1 - sAge;
          if (e * 0.9 < 0.02) continue;
          const px = s.x + s.vx * (now - s.t) * 0.06 - sx;
          const py = s.y + s.vy * (now - s.t) * 0.06 - sy;
          ctx.globalAlpha = e * 0.9;
          ctx.beginPath();
          ctx.arc(px, py, 0.6 + e * 1.4, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.globalAlpha = 1;
        ctx.globalCompositeOperation = 'source-over';
      }

      return pts.length > 0 || sparks.length > 0;
    },

    // Drop the wake ribbon but keep any live embers (used at touchdown so the cruise
    // plume vanishes while the landing sparks still scatter).
    clearRibbon() {
      Trail.points = [];
    },

    clear() {
      Trail.points = [];
      Trail.sparks = [];
      if (Trail.ctx) {
        Trail.ctx.setTransform(Trail._dpr, 0, 0, Trail._dpr, 0, 0);
        Trail.ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
      }
      FxLoop.remove(Trail._draw);
    },
  };

  // ─── DOM setup ──────────────────────────────────────────────────────────────

  function injectStyles() {
    const style = document.createElement('style');
    style.id = 'wikinaut-styles';
    style.textContent = CSS;
    document.head.append(style);
  }

  function createRoot() {
    const root = document.createElement('div');
    root.id = 'wikinaut-root';
    root.innerHTML = `
      <div id="wikinaut-jump-layer" aria-hidden="true"></div>
      <div id="wikinaut-ship-shell" data-visible="false" data-pose="idle" aria-hidden="true">
        ${Figure.renderSvg()}
      </div>
      <section id="wikinaut-panel" aria-label="Wikinaut navigation console">
        <div id="wikinaut-launchpad" aria-hidden="true">
          <svg class="wikinaut-gantry-svg" viewBox="0 0 104 84" aria-hidden="true">
            <g class="wikinaut-gantry">
              <g class="wikinaut-gantry-back">
                <line x1="20" y1="82" x2="20" y2="14" />
                <line x1="84" y1="82" x2="84" y2="14" />
                <line x1="20" y1="14" x2="40" y2="6" />
                <line x1="84" y1="14" x2="64" y2="6" />
                <line x1="20" y1="40" x2="84" y2="40" />
                <line x1="20" y1="62" x2="84" y2="62" />
              </g>
              <line x1="20" y1="82" x2="20" y2="14" />
              <line x1="84" y1="82" x2="84" y2="14" />
              <line x1="20" y1="14" x2="40" y2="6" />
              <line x1="84" y1="14" x2="64" y2="6" />
              <line x1="20" y1="40" x2="84" y2="40" />
              <line x1="20" y1="62" x2="84" y2="62" />
            </g>
          </svg>
          <div class="wikinaut-smoke">
            <span class="wikinaut-smoke-puff" style="left:8%; --wn-smoke-dx:-30px; animation-delay:0ms;"></span>
            <span class="wikinaut-smoke-puff" style="left:26%; --wn-smoke-dx:-14px; animation-delay:80ms;"></span>
            <span class="wikinaut-smoke-puff" style="left:44%; --wn-smoke-dx:4px; animation-delay:40ms;"></span>
            <span class="wikinaut-smoke-puff" style="left:60%; --wn-smoke-dx:18px; animation-delay:120ms;"></span>
            <span class="wikinaut-smoke-puff" style="left:76%; --wn-smoke-dx:32px; animation-delay:60ms;"></span>
          </div>
          <div class="wikinaut-baydoor left"></div>
          <div class="wikinaut-baydoor right"></div>
        </div>
        <div class="wikinaut-field">
          <label class="wikinaut-label" for="wikinaut-target-input">Set coordinates</label>
          <input id="wikinaut-target-input" type="text" autocomplete="off"
            role="combobox" aria-autocomplete="list" aria-expanded="false"
            aria-controls="wikinaut-suggestions" aria-describedby="wikinaut-input-hint"
            placeholder="Destination article — Philosophy, Cat, Moon…" />
          <div id="wikinaut-suggestions" role="listbox" aria-label="Wikipedia article suggestions"></div>
          <div id="wikinaut-input-hint" class="wikinaut-hint" data-state="idle" aria-live="polite"></div>
        </div>
        <button id="wikinaut-chart-button" class="wikinaut-button" type="button" disabled>Chart Course</button>
        <button id="wikinaut-begin-button" class="wikinaut-button secondary" type="button" disabled>Launch</button>
        <button id="wikinaut-settings-button" class="wikinaut-button secondary icon" type="button" title="Console settings"
          aria-label="Console settings" aria-controls="wikinaut-settings-section" aria-expanded="false"><svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><circle cx="8" cy="8" r="2.4"></circle><path d="M8 1.4v2M8 12.6v2M1.4 8h2M12.6 8h2M3.3 3.3l1.5 1.5M11.2 11.2l1.5 1.5M12.7 3.3l-1.5 1.5M4.8 11.2l-1.5 1.5"></path></svg></button>
        <button id="wikinaut-minimize-button" class="wikinaut-button secondary icon" type="button" title="Minimize console"
          aria-label="Minimize console" aria-controls="wikinaut-panel" aria-expanded="true"><svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6l5 5 5-5"></path></svg></button>
        <div id="wikinaut-route-card">
          <div id="wikinaut-recap" role="group" aria-label="Arrival recap" hidden>
            <div id="wikinaut-recap-title"><span>You have arrived at</span><strong id="wikinaut-recap-place"></strong></div>
            <div id="wikinaut-recap-jumps" class="wikinaut-recap-figure"><strong></strong> <span></span></div>
            <div id="wikinaut-recap-time" class="wikinaut-recap-figure"><strong></strong> <span>flight time</span></div>
            <button id="wikinaut-recap-close" class="wikinaut-button secondary" type="button">Close</button>
          </div>
          <div id="wikinaut-status" role="status">${IDLE_STATUS}</div>
          <div id="wikinaut-route-pager" hidden>
            <button id="wikinaut-route-prev" class="wikinaut-button secondary icon" type="button"
              title="Previous route" aria-label="Previous route"><svg width="9" height="9" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6.5 1.5 3 5l3.5 3.5"></path></svg></button>
            <span id="wikinaut-route-label" aria-live="polite"></span>
            <button id="wikinaut-route-next" class="wikinaut-button secondary icon" type="button"
              title="Next route" aria-label="Next route"><svg width="9" height="9" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 1.5 7 5 3.5 8.5"></path></svg></button>
          </div>
          <div id="wikinaut-starmap"></div>
          <div id="wikinaut-freshness"></div>
          <div id="wikinaut-countdown" data-on="false" aria-hidden="true"></div>
        </div>
        <div id="wikinaut-settings-section" hidden role="group" aria-label="Console settings">
          <div class="wikinaut-settings-row">
            <label class="wikinaut-settings-label" for="wikinaut-backend-input">Backend URL</label>
            <input type="text" id="wikinaut-backend-input" autocomplete="off" spellcheck="false"
              aria-describedby="wikinaut-backend-hint" />
            <div id="wikinaut-backend-hint" class="wikinaut-hint" data-state="idle" aria-live="polite"></div>
          </div>
          <div class="wikinaut-settings-row">
            <label class="wikinaut-settings-label" for="wikinaut-speed-slider">Flight speed</label>
            <input type="range" id="wikinaut-speed-slider" class="wikinaut-range" min="100" max="1200" step="50" />
            <span id="wikinaut-speed-value" class="wikinaut-settings-value"></span>
          </div>
          <div class="wikinaut-settings-row">
            <label class="wikinaut-settings-label" for="wikinaut-ship-color">Color</label>
            <input type="color" id="wikinaut-ship-color" class="wikinaut-color-input" />
          </div>
          <button id="wikinaut-settings-reset" class="wikinaut-button secondary" type="button">Reset speed &amp; color</button>
        </div>
      </section>
      <div id="wikinaut-tab" role="group" aria-label="Wikinaut" hidden>
        <button id="wikinaut-tab-open" type="button" aria-controls="wikinaut-panel" aria-expanded="false"
          title="Open the Wikinaut console"><svg width="17" height="17" viewBox="0 0 20 20" aria-hidden="true"><path d="M10 1L17 17L10 13.5L3 17Z"></path></svg><span id="wikinaut-tab-course"></span><span id="wikinaut-tab-jumps"></span></button>
        <button id="wikinaut-tab-launch" type="button" hidden>Launch</button>
      </div>
    `;
    document.documentElement.append(root);

    Object.assign(dom, {
      root,
      panel: root.querySelector('#wikinaut-panel'),
      figure: root.querySelector('#wikinaut-ship-shell'),
      ripLayer: root.querySelector('#wikinaut-jump-layer'),
      input: root.querySelector('#wikinaut-target-input'),
      suggestions: root.querySelector('#wikinaut-suggestions'),
      inputHint: root.querySelector('#wikinaut-input-hint'),
      chartButton: root.querySelector('#wikinaut-chart-button'),
      beginButton: root.querySelector('#wikinaut-begin-button'),
      settingsButton: root.querySelector('#wikinaut-settings-button'),
      minimizeButton: root.querySelector('#wikinaut-minimize-button'),
      tab: root.querySelector('#wikinaut-tab'),
      tabOpen: root.querySelector('#wikinaut-tab-open'),
      tabCourse: root.querySelector('#wikinaut-tab-course'),
      tabJumps: root.querySelector('#wikinaut-tab-jumps'),
      tabLaunch: root.querySelector('#wikinaut-tab-launch'),
      settingsSection: root.querySelector('#wikinaut-settings-section'),
      recap: root.querySelector('#wikinaut-recap'),
      recapPlace: root.querySelector('#wikinaut-recap-place'),
      recapJumps: root.querySelector('#wikinaut-recap-jumps'),
      recapTime: root.querySelector('#wikinaut-recap-time'),
      recapClose: root.querySelector('#wikinaut-recap-close'),
      status: root.querySelector('#wikinaut-status'),
      routePager: root.querySelector('#wikinaut-route-pager'),
      routePrev: root.querySelector('#wikinaut-route-prev'),
      routeNext: root.querySelector('#wikinaut-route-next'),
      routeLabel: root.querySelector('#wikinaut-route-label'),
      routeStrip: root.querySelector('#wikinaut-starmap'),
      freshness: root.querySelector('#wikinaut-freshness'),
      launchpad: root.querySelector('#wikinaut-launchpad'),
      countdown: root.querySelector('#wikinaut-countdown'),
      backendInput: root.querySelector('#wikinaut-backend-input'),
      speedSlider: root.querySelector('#wikinaut-speed-slider'),
      speedValue: root.querySelector('#wikinaut-speed-value'),
      travelerColorInput: root.querySelector('#wikinaut-ship-color'),
      settingsReset: root.querySelector('#wikinaut-settings-reset'),
      backendHint: root.querySelector('#wikinaut-backend-hint'),
    });
  }

  // The console is fixed over the bottom of the article, so without this the last
  // panel-height of every page (the footer, the bottom navboxes) could never be scrolled
  // clear of it. An inert spacer at the end of <body>, tracking the console's height,
  // gives the page that much more scroll room. It sits below all article content, so
  // nothing above it moves.
  function reserveScrollRoom() {
    if (!dom.panel || typeof ResizeObserver !== 'function') return;
    const spacer = document.createElement('div');
    spacer.id = 'wikinaut-spacer';
    spacer.setAttribute('aria-hidden', 'true');
    document.body.append(spacer);
    const bottomGap = 16 + 8;   // the console's bottom offset, plus a little air
    const observer = new ResizeObserver(() => {
      // Whichever of the two is showing; the other measures 0. The tab sits flush to the edge.
      const height = dom.panel.offsetHeight ? dom.panel.offsetHeight + bottomGap : dom.tab.offsetHeight + 8;
      spacer.style.height = `${Math.ceil(height)}px`;
      positionToast();
    });
    observer.observe(dom.panel);
    observer.observe(dom.tab);
  }

  function closeSettings() {
    runtime.settingsOpen = false;
    dom.settingsSection.hidden = true;
    dom.settingsButton.setAttribute('aria-expanded', 'false');
  }

  // Settings feedback lands beside the field it is about, not on the course status line
  // (where it overwrote "Course locked…"). 'warn' is the signal color; 'info' is quiet.
  function setBackendHint(text, state) {
    dom.backendHint.textContent = text;
    dom.backendHint.dataset.state = state;
  }

  function bindEvents() {
    dom.input.addEventListener('input', onDestinationInput);
    // Warm the backend the moment the player shows intent: the TLS handshake to CloudFront (or a
    // self-hosted machine waking from idle) otherwise lands inside the charting wait.
    // Fire-and-forget, once per page.
    dom.input.addEventListener('focus', () => {
      requestText(`${Backend.url}/ok`).catch(() => {});
    }, {once: true});
    dom.input.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        if (suggestionsOpen()) {
          event.preventDefault();
          moveSuggestion(event.key === 'ArrowDown' ? 1 : -1);
        }
        return;
      }
      if (event.key === 'Enter') {
        event.preventDefault();
        if (commitSuggestionFromKeyboard()) return;
        chartCourse();
      }
      if (event.key === 'Escape') closeSuggestions();
    });

    dom.chartButton.addEventListener('click', chartCourse);
    dom.beginButton.addEventListener('click', onBeginButton);
    dom.recapClose.addEventListener('click', Recap.close);
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && !runtime.settingsOpen) Recap.close();
    });
    dom.minimizeButton.addEventListener('click', Console.minimize);
    dom.tabOpen.addEventListener('click', () => {
      Console.open();
      dom.input.focus({preventScroll: true});
    });
    dom.tabLaunch.addEventListener('click', () => {
      Console.open({remember: false});
      dom.beginButton.focus({preventScroll: true});
      beginWalk();
    });
    dom.routePrev.addEventListener('click', () => cycleRoute(-1));
    dom.routeNext.addEventListener('click', () => cycleRoute(1));

    // Escape closes the settings drawer from anywhere in it (or on its button), and hands
    // focus back to the button so a keyboard user isn't dropped at the top of the page.
    dom.panel.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || !runtime.settingsOpen) return;
      const inSettings =
        dom.settingsSection.contains(event.target) || event.target === dom.settingsButton;
      if (!inSettings) return;
      closeSettings();
      dom.settingsButton.focus();
    });

    document.addEventListener('click', (event) => {
      if (!dom.suggestions.contains(event.target) && event.target !== dom.input) {
        closeSuggestions();
      }
      if (
        runtime.settingsOpen &&
        !dom.settingsSection.contains(event.target) &&
        event.target !== dom.settingsButton
      ) {
        closeSettings();
      }
    });

    dom.settingsButton.addEventListener('click', (event) => {
      event.stopPropagation();
      runtime.settingsOpen = !runtime.settingsOpen;
      dom.settingsSection.hidden = !runtime.settingsOpen;
      dom.settingsButton.setAttribute('aria-expanded', String(runtime.settingsOpen));
    });

    dom.backendInput.addEventListener('change', () => {
      if (!Backend.set(dom.backendInput.value)) {
        // Put the still-active backend back in the field so the box never shows a value
        // that isn't in effect.
        dom.backendInput.value = Backend.override;
        setBackendHint('Must be an https:// address (or http:// on localhost).', 'warn');
        return;
      }
      setBackendHint(Backend.override ? `Using ${Backend.url}.` : 'Using the default backend.', 'info');
    });

    dom.speedSlider.addEventListener('input', () => {
      const val = Number(dom.speedSlider.value);
      dom.speedValue.textContent = `${val} px/s`;
      Settings.save({walkingPixelsPerSecond: val});
      // Speed also drives the beat tempo (--wn-tempo), so the warp CSS has to be re-published.
      Settings.applyToDom();
    });

    dom.travelerColorInput.addEventListener('input', () => {
      Settings.save({travelerColor: dom.travelerColorInput.value});
      Settings.applyToDom();
    });

    dom.settingsReset.addEventListener('click', () => {
      Settings.reset();
      Settings.applyToDom();
      syncSettingsUI();
    });

    // Back to a page the flight jumped away from, restored from the back/forward cache exactly as
    // it was left: mid-jump, with the hyperspace field still drawn. Going back is a decision to
    // stop, so end the flight here and hold the course.
    window.addEventListener('pageshow', (event) => {
      if (!event.persisted || !inFlight()) return;
      // This page's own clock has been running since it was left, across pages the player may have
      // sat and read. The saved one is right, or gone if the flight finished: then no time is shown.
      runtime.flight = FlightClock.stopped(Storage.load()?.flight ?? null);
      runtime.navigating = true;
      Traversal.abort();
    });
  }

  function syncSettingsUI() {
    const speed = Settings.get('walkingPixelsPerSecond');
    dom.speedSlider.value = speed;
    dom.speedValue.textContent = `${speed} px/s`;
    dom.travelerColorInput.value = Settings.get('travelerColor');
    dom.backendInput.placeholder = CONFIG.apiBaseUrl;
    dom.backendInput.value = Backend.override;
  }

  // ─── UI helpers ─────────────────────────────────────────────────────────────

  // The status line at rest: first load, and again whenever a charted course is dropped.
  const IDLE_STATUS = 'Set a destination and chart a course through Wikipedia.';

  function setBusy(isBusy, message) {
    dom.input.disabled = isBusy;
    dom.chartButton.disabled = isBusy;
    if (message) setStatus(message);
  }

  function setStatus(message, {isError = false} = {}) {
    dom.status.textContent = message;
    dom.status.dataset.error = isError ? 'true' : 'false';
  }

  function setFreshness(date) {
    if (!dom.freshness) return;
    if (!date) {
      dom.freshness.textContent = '';
      return;
    }
    const days = Math.max(0, Math.floor((Date.now() - date.getTime()) / 86400000));
    const label = date.toLocaleDateString('en-US', {month: 'long', year: 'numeric'});
    dom.freshness.textContent =
      days < 10 ? `Star chart: ${label}` : `Star chart: ${label} (~${Math.ceil(days / 30)}mo old)`;
  }

  // One toast at a time, parked just above the console. It used to sit at a fixed
  // bottom:120px, which is inside the console once a chart is open, so it covered the star
  // chart and the settings drawer, and repeated toasts stacked exactly on top of each other.
  function showToast(message, ms = 4600) {
    dom.root.querySelectorAll('.wikinaut-toast').forEach((el) => el.remove());
    const toast = document.createElement('div');
    toast.className = 'wikinaut-toast';
    toast.setAttribute('role', 'status');
    toast.textContent = message;
    dom.root.append(toast);
    positionToast();
    window.setTimeout(() => toast.remove(), ms);
  }

  // Also re-run whenever the console resizes (reserveScrollRoom's observer), so a live toast
  // rides up with it when the chart or the settings drawer opens beneath it.
  function positionToast() {
    const toast = dom.root?.querySelector('.wikinaut-toast');
    if (!toast) return;
    const host = dom.tab?.hidden === false ? dom.tab : dom.panel;
    const panelTop = host ? host.getBoundingClientRect().top : window.innerHeight - 120;
    toast.style.bottom = `${Math.max(16, Math.round(window.innerHeight - panelTop + 10))}px`;
  }

  // ─── Autocomplete ───────────────────────────────────────────────────────────
  // The destination input is an ARIA combobox: the suggestions are non-focusable options and
  // the keyboard drives them from the input (ArrowUp/Down highlights via
  // aria-activedescendant, Enter picks). They used to be buttons that committed on mousedown
  // only, so a keyboard user who Tabbed to one and pressed Enter fired a click nothing
  // listened for — and since Chart Course is gated on a pick, the game was unplayable
  // without a mouse.

  // Query → suggestion list for this page's lifetime. Retyping/backspacing replays earlier
  // queries constantly; a hit renders instantly and skips both the debounce and the API call.
  const autocompleteCache = new Map();
  const AUTOCOMPLETE_CACHE_MAX = 80;

  function onDestinationInput() {
    if (inFlight()) return;
    // Editing abandons any locked destination and charted course (strict gating).
    runtime.selectedPage = null;
    invalidateCourse();
    updateChartGate();
    clearTimeout(runtime.autocompleteTimer);

    const query = dom.input.value.trim();
    if (query.length < 2) {
      closeSuggestions();
      return;
    }

    const cached = autocompleteCache.get(query);
    if (cached) {
      // Invalidate any in-flight fetch for an older query so its late response can't
      // overwrite these fresher (cached) suggestions.
      runtime.autocompleteAbortId += 1;
      renderSuggestions(cached, query);
      return;
    }

    runtime.autocompleteTimer = window.setTimeout(() => {
      fetchSuggestions(query);
    }, CONFIG.autocompleteDebounceMs);
  }

  // Drop the charted course when the destination changes. The chart, status, and saved state
  // are cleared together: the console used to keep saying "Course locked… Ready to launch"
  // beside a disabled Launch key, and a reload resurrected the abandoned course. A no-op once
  // nothing is charted, so it is cheap on every keystroke.
  function invalidateCourse() {
    const hadCourse =
      Boolean(runtime.route) || Phase.is(PHASES.COURSE_READY, PHASES.STALLED, PHASES.ARRIVED);
    runtime.route = null;
    runtime.routes = null;
    runtime.routeIndex = 0;
    runtime.routesTotal = 0;
    dom.beginButton.disabled = true;
    updateRouteCycle();
    if (!hadCourse) return;
    Recap.hide();
    Storage.clear();
    renderRoute([]);
    setStatus(IDLE_STATUS);
    Phase.set(PHASES.IDLE);
  }

  // Chart Course is enabled only when the destination came from OpenSearch — i.e. the
  // current input text exactly matches a suggestion the user actually picked.
  function chartGateValid() {
    const text = dom.input.value.trim();
    return Boolean(runtime.selectedPage) && text.length > 0 && Titles.same(runtime.selectedPage, text);
  }

  function updateChartGate() {
    const valid = chartGateValid();
    const text = dom.input.value.trim();
    if (dom.chartButton) dom.chartButton.disabled = !valid || inFlight();
    if (valid || !text) setInputHint('', valid ? 'ok' : 'idle');
    else setInputHint('Pick a destination from the suggestions to lock coordinates.', 'warn');
    // Editing away a valid pick drops a pending destination/course back to IDLE;
    // locking a pick from rest advances to DESTINATION_SET. In-flight and
    // already-charted (COURSE_READY) states are left untouched while still valid.
    if (!valid && Phase.is(PHASES.DESTINATION_SET, PHASES.COURSE_READY)) {
      Phase.set(PHASES.IDLE);
    } else if (valid && Phase.is(PHASES.IDLE)) {
      Phase.set(PHASES.DESTINATION_SET);
    }
  }

  // The line under the destination input. 'warn' shows it in the signal color; 'idle'/'ok'
  // hide it.
  function setInputHint(text, state) {
    if (!dom.inputHint) return;
    dom.inputHint.textContent = text;
    dom.inputHint.dataset.state = state;
  }

  async function fetchSuggestions(query) {
    const requestId = ++runtime.autocompleteAbortId;
    try {
      const results = await Routing.autocomplete(query);
      autocompleteCache.set(query, results);
      if (autocompleteCache.size > AUTOCOMPLETE_CACHE_MAX) {
        autocompleteCache.delete(autocompleteCache.keys().next().value);
      }
      if (requestId !== runtime.autocompleteAbortId) return;
      renderSuggestions(results, query);
    } catch (err) {
      if (requestId === runtime.autocompleteAbortId) {
        console.warn('[Wikinaut] autocomplete failed', err);
        closeSuggestions();
        setInputHint("Couldn't load suggestions. Check your connection.", 'warn');
      }
    }
  }

  function renderSuggestions(results, query = '') {
    dom.suggestions.replaceChildren();
    runtime.suggestions = results;
    if (!results.length) {
      closeSuggestions();
      // Otherwise the hint keeps asking for a pick from a list that isn't there.
      setInputHint(`No Wikipedia article matches “${query}”.`, 'warn');
      return;
    }

    results.forEach((title, i) => {
      const option = document.createElement('div');
      option.id = `wikinaut-suggestion-${i}`;
      option.className = 'wikinaut-suggestion';
      option.setAttribute('role', 'option');
      option.setAttribute('aria-selected', 'false');
      option.textContent = title;
      option.addEventListener('mousedown', (event) => {
        event.preventDefault();          // commit before the input blurs; no focus/blur race
        pickSuggestion(title);
      });
      dom.suggestions.append(option);
    });
    runtime.suggestionIndex = -1;
    dom.suggestions.dataset.open = 'true';
    dom.input.setAttribute('aria-expanded', 'true');
    dom.input.removeAttribute('aria-activedescendant');
  }

  // Lock a real OpenSearch title as the destination — this is what unlocks Chart Course.
  function pickSuggestion(title) {
    dom.input.value = title;
    invalidateCourse();                  // a fresh destination invalidates any charted route
    runtime.selectedPage = title;
    closeSuggestions();
    updateChartGate();
    dom.input.focus();
  }

  function suggestionsOpen() {
    return dom.suggestions.dataset.open === 'true';
  }

  // ArrowDown/ArrowUp through the open list, wrapping; the highlight is announced through
  // aria-activedescendant while focus stays in the input.
  function moveSuggestion(delta) {
    const options = [...dom.suggestions.children];
    if (!options.length) return;
    const n = options.length;
    const from = runtime.suggestionIndex;
    runtime.suggestionIndex = from === -1 ? (delta > 0 ? 0 : n - 1) : (from + delta + n) % n;
    options.forEach((el, i) => {
      el.setAttribute('aria-selected', String(i === runtime.suggestionIndex));
    });
    dom.input.setAttribute('aria-activedescendant', options[runtime.suggestionIndex].id);
  }

  // Enter in the input. A highlighted suggestion is picked (and nothing else happens, so the
  // player sees the lock before charting). Typing an exact listed title is as good as picking
  // it. Returns true when the key was consumed by a pick without a chart.
  function commitSuggestionFromKeyboard() {
    if (suggestionsOpen() && runtime.suggestionIndex >= 0) {
      const title = runtime.suggestions[runtime.suggestionIndex];
      if (title) {
        pickSuggestion(title);
        return true;
      }
    }
    if (!chartGateValid()) {
      const text = dom.input.value.trim();
      const exact = runtime.suggestions.find((title) => Titles.same(title, text));
      if (exact) pickSuggestion(exact);
    }
    return false;
  }

  function closeSuggestions() {
    dom.suggestions.dataset.open = 'false';
    runtime.suggestionIndex = -1;
    dom.input.setAttribute('aria-expanded', 'false');
    dom.input.removeAttribute('aria-activedescendant');
  }

  // ─── Core flow ──────────────────────────────────────────────────────────────

  async function chartCourse() {
    if (inFlight()) return;
    const targetTitle = dom.input.value.trim();
    const sourceTitle = Titles.currentPageTitle();

    if (!chartGateValid()) {
      updateChartGate();
      showToast('Pick a destination from the suggestions first.');
      dom.input.focus();
      return;
    }

    if (Titles.same(sourceTitle, targetTitle)) {
      renderRoute([sourceTitle], {currentIndex: 0});
      setStatus('You are already at your destination. Holding orbit.');
      Phase.set(PHASES.ARRIVED);
      dom.beginButton.disabled = true;
      return;
    }

    Recap.hide();
    Phase.set(PHASES.PLOTTING);
    setBusy(true, `Plotting a course: ${sourceTitle} → ${targetTitle}…`);
    closeSuggestions();
    // Collapse the previous chart rather than emptying it in place, which left a blank
    // well open for the whole plotting wait.
    renderRoute([]);
    dom.beginButton.disabled = true;

    try {
      const {routes, total} = await Routing.fetchRoutes(sourceTitle, targetTitle);
      const route = routes[0];
      runtime.routes = routes;
      runtime.routesTotal = total;
      FlightClock.reset();
      runtime.routeIndex = 0;
      runtime.route = route;
      Storage.saveRoute(route, {routes, routeIndex: 0});
      renderRoute(route, {currentIndex: 0, animate: 'course'});
      updateRouteCycle();
      setStatus(courseStatus('Course locked', route, routes, total));
      dom.beginButton.disabled = route.length < 2;
      Phase.set(route.length < 2 ? PHASES.IDLE : PHASES.COURSE_READY);
    } catch (error) {
      runtime.route = null;
      runtime.routes = null;
      runtime.routesTotal = 0;
      runtime.routeIndex = 0;
      Storage.clear();
      dom.beginButton.disabled = true;
      renderRoute([]);
      updateRouteCycle();
      console.error('[Wikinaut]', error.code || 'wn/route-none', error);
      setStatus(error.message || 'No course found. Try a different destination.', {isError: true});
      Phase.set(PHASES.IDLE);
    } finally {
      setBusy(false);
    }
  }

  // "Course locked: 3 jumps. Showing 6 of 214 equally short routes."
  function courseStatus(lead, route, routes, total) {
    const n = routes?.length || 0;
    let note = 'Ready to launch.';
    if (total > n && n > 1) note = `Showing ${n} of ${total.toLocaleString('en-US')} equally short routes.`;
    else if (n > 1) note = `${n} equally short routes.`;
    return `${lead}: ${jumpCount(route)}. ${note}`;
  }

  // "1 jump", "3 jumps"
  function jumpCount(route) {
    const hops = route.length - 1;
    return `${hops} ${hops === 1 ? 'jump' : 'jumps'}`;
  }

  // Phase.set calls this on every transition. In flight the destination input is read-only,
  // Chart is off, and the Launch key is the Abort key; leaving flight restores Launch and
  // DISABLES it by default. Every exit path that should leave it usable (a stall's retry, an
  // abort's resume) re-enables it right after its own Phase.set, so none can inherit a live
  // key by accident.
  function syncFlightControls(prevPhase) {
    if (!dom.beginButton) return;
    const flying = inFlight();
    const wasFlying = [PHASES.COUNTDOWN, PHASES.LAUNCHING, PHASES.FLYING].includes(prevPhase);
    if (flying === wasFlying) return;
    dom.input.readOnly = flying;
    dom.chartButton.disabled = flying || !chartGateValid();
    dom.beginButton.textContent = flying ? 'Abort' : 'Launch';
    dom.beginButton.dataset.mode = flying ? 'abort' : 'launch';
    if (flying) {
      closeSuggestions();
      dom.beginButton.setAttribute('aria-label', 'Abort flight');
    } else {
      dom.beginButton.removeAttribute('aria-label');
    }
    dom.beginButton.disabled = !flying;
  }

  // The Launch key's one handler: it is Abort for as long as a flight owns the page.
  function onBeginButton() {
    if (inFlight()) Traversal.abort();
    else beginWalk();
  }

  // The non-selected routes, each tagged with its STABLE lane (= index in runtime.routes) so
  // the star chart draws every route on the same lane no matter which one is selected.
  function alternateRoutes() {
    if (!runtime.routes || runtime.routes.length < 2) return [];
    return runtime.routes
      .map((route, laneIdx) => ({route, lane: laneIdx}))
      .filter((r) => r.lane !== runtime.routeIndex);
  }

  // Route pager: visible only when the last chart produced several equally-short routes
  // (CSS additionally gates it to the course-ready phase). Label reads "Route k of N".
  function updateRouteCycle() {
    if (!dom.routePager) return;
    const n = runtime.routes?.length || 0;
    // Only from the course's origin page: after a stall or an abort partway along, the
    // console is course-ready again, but the other routes needn't pass through this page.
    const midCourse = Titles.indexInRoute(runtime.route || [], Titles.currentPageTitle()) > 0;
    dom.routePager.hidden = n < 2 || midCourse;
    if (n >= 2) dom.routeLabel.textContent = `Route ${runtime.routeIndex + 1} of ${n}`;
  }

  // Step to the previous/next equally-short route (wraps around): swaps the selection,
  // re-plots the star map, and re-saves the (not yet launched) course. Everything else —
  // status, Launch, destination — is deliberately left untouched.
  function cycleRoute(delta = 1) {
    if (!runtime.routes || runtime.routes.length < 2) return;
    if (!Phase.is(PHASES.COURSE_READY)) return;
    const n = runtime.routes.length;
    runtime.routeIndex = (runtime.routeIndex + delta + n) % n;
    runtime.route = runtime.routes[runtime.routeIndex];
    Storage.saveRoute(runtime.route, {routes: runtime.routes, routeIndex: runtime.routeIndex});
    renderRoute(runtime.route, {currentIndex: 0});
    updateRouteCycle();
  }

  // Draws a route with the charted alternates under it. `animate` is 'course' only when a course
  // has just been charted, 'leg' on the page a jump lands on, and 'none' for every redraw.
  function renderRoute(route, {currentIndex = -1, animate = 'none'} = {}) {
    StarMap.render(route,
      {currentIndex, animate, alternates: alternateRoutes(), lane: runtime.routeIndex});
  }

  // ─── Minimized console ───────────────────────────────────────────────────────
  // The console can be tucked into a small tab at the bottom of the window. The choice is the
  // player's and is remembered across pages, tabs and sessions, separately from Settings (so
  // "Reset speed & color" leaves it alone). A flight needs the console, so it opens for one without
  // touching that choice, and stays open on the page where the flight ended: an abort or a stall
  // leaves a message to read and a Launch key to press.
  const Console = {
    _minimized: false,
    _held: false,      // open for a flight, whatever the player's choice is

    load() {
      try {
        const stored = typeof GM_getValue === 'function'
          ? GM_getValue(CONFIG.minimizedKey, '')
          : localStorage.getItem(CONFIG.minimizedKey);
        Console._minimized = stored === '1';
      } catch {
        Console._minimized = false;
      }
    },

    _remember(minimized) {
      Console._minimized = minimized;
      try {
        if (typeof GM_setValue === 'function') GM_setValue(CONFIG.minimizedKey, minimized ? '1' : '');
        else localStorage.setItem(CONFIG.minimizedKey, minimized ? '1' : '');
      } catch {}
    },

    minimize() {
      if (inFlight()) return;
      Console._held = false;
      Console._remember(true);
      closeSettings();
      closeSuggestions();
      Console.sync();
      dom.tabOpen.focus({preventScroll: true});
    },

    // remember: false opens it for now only, leaving the player's choice as it was.
    open({remember = true} = {}) {
      if (remember) Console._remember(false);
      else Console._held = true;
      Console.sync();
    },

    // The flight is over and its message has been read: back to the player's choice.
    release() {
      Console._held = false;
      Console.sync();
    },

    // Show whichever of the console and the tab should be up. Runs on every phase change, so the
    // tab's course and Launch key follow the phase machine.
    sync() {
      if (!dom.tab) return;
      if (inFlight()) Console._held = true;
      const tucked = Console._minimized && !Console._held;
      dom.panel.dataset.minimized = String(tucked);
      dom.tab.hidden = !tucked;
      dom.minimizeButton.disabled = inFlight();
      positionToast();
      if (!tucked) return;

      const route = runtime.route;
      // A saved course is offered only where it can be flown from. Launching it from an unrelated
      // article would discard it.
      const here = route?.length > 1 ? Titles.indexInRoute(route, Titles.currentPageTitle()) : -1;
      const ready = Phase.is(PHASES.COURSE_READY) && here !== -1 && here < route.length - 1;
      dom.tabLaunch.hidden = !ready;
      dom.tabCourse.textContent = ready ? route[route.length - 1] : 'Wikinaut';
      dom.tabCourse.dataset.course = String(Boolean(ready));
      dom.tabJumps.textContent = '';
      if (ready) {
        dom.tabJumps.textContent =
          here > 0 ? `${jumpCount(route.slice(here))} left` : jumpCount(route);
      }
    },
  };

  // ─── Arrival recap ───────────────────────────────────────────────────────────
  // Shown once, inside the console over the finished chart: where the ship arrived, in how many
  // jumps, and how long it flew. Nothing is stored, so closing it, charting again or leaving the
  // page is the end of it.
  const Recap = {
    // flightMs is null when the time isn't known (a flight begun on a version that didn't keep it).
    show(route, flightMs) {
      const destination = route[route.length - 1];
      const hops = route.length - 1;
      const time = flightMs === null ? '' : formatFlightTime(flightMs);
      dom.recapPlace.textContent = destination;
      dom.recapJumps.querySelector('strong').textContent = String(hops);
      dom.recapJumps.querySelector('span').textContent = hops === 1 ? 'jump' : 'jumps';
      dom.recapTime.querySelector('strong').textContent = time;
      dom.recapTime.hidden = !time;
      // The status line is visually replaced by the recap, but it is still what a screen reader
      // announces, so the news arrives without focus being moved.
      setStatus(`Arrived at ${destination} in ${jumpCount(route)}${time ? `, ${time}` : ''}.`);
      dom.panel.dataset.recap = 'true';
      dom.recap.hidden = false;
    },

    get isOpen() {
      return Boolean(dom.recap) && !dom.recap.hidden;
    },

    // Take it down without touching anything else: a new course is about to use the console.
    hide() {
      if (!Recap.isOpen) return;
      dom.recap.hidden = true;
      delete dom.panel.dataset.recap;
    },

    // The player is done with it: clear the finished course and put the console back as it was.
    close() {
      if (!Recap.isOpen) return;
      const hadFocus = dom.recap.contains(document.activeElement);
      Recap.hide();
      runtime.route = null;
      runtime.routes = null;
      runtime.routeIndex = 0;
      runtime.routesTotal = 0;
      renderRoute([]);
      setStatus(IDLE_STATUS);
      Console.release();
      if (hadFocus) (dom.tab.hidden ? dom.input : dom.tabOpen).focus({preventScroll: true});
    },
  };

  // ─── StarMap — the celestial atlas plate ─────────────────────────────────────
  // Renders the plotted course as an atlas chart across the whole plate. The course is a dotted
  // pencil line; the leg being flown is dashed; each leg is inked solid once it has been flown.
  // The other equally short routes are drawn underneath as dim lines.
  //
  // The layout is keyed on NODE IDENTITY, not on route index: every route that passes through
  // an article meets it at the SAME star, so the paths visibly converge and fan apart — a
  // route DAG.
  //
  // One SVG unit is one CSS pixel: the plate is laid out at its measured width, so type stays the
  // size it is set at, and is redrawn (without animation) when that width changes. The height is
  // fixed, because the console grows upward from the bottom of the window and a chart that
  // changed height between pages would move the live Abort key.
  const StarMap = {
    H: 176,
    PAD_V: 46,            // room for a two-line name above the highest star and below the lowest
    NARROW: 500,          // plate widths below this get tighter margins and smaller type
    CROWDED_STEP: 150,    // stops closer than this alternate their names above and below
    LINE_HEIGHT: 1.16,

    _args: null,
    _drawnWidth: 0,

    // animate: 'course' plots the whole course on; 'leg' holds back the leg just flown until
    // inkLastLeg() draws it; 'none' is a still picture.
    render(route, {currentIndex = -1, alternates = [], lane = 0, animate = 'none'} = {}) {
      const host = dom.routeStrip;
      host.replaceChildren();
      StarMap._args = null;
      if (!route || !route.length) {
        if (dom.panel) dom.panel.dataset.expanded = 'false';
        return;
      }
      if (dom.panel) dom.panel.dataset.expanded = 'true';
      StarMap._args = {route, currentIndex, alternates, lane};

      const W = host.clientWidth;
      StarMap._drawnWidth = W;
      if (!W) return;   // the console is minimized: observe() draws it when it opens

      const {H} = StarMap;
      const routes = StarMap.orderedRoutes(route, alternates, lane);
      const {pos, seed, zigzag} = StarMap.layout(routes, W);
      const usage = StarMap.nodeUsage(routes);
      const n = route.length;
      const pts = route.map((title, i) => pos.get(StarMap.nodeKey(i, title)));
      const held = animate === 'leg' && !prefersReducedMotion() ? currentIndex - 1 : -1;
      const plotting = animate === 'course' && !prefersReducedMotion();
      const delay = (x) => `--d:${Math.round((x / W) * CONFIG.routeSketchMs)}ms`;

      let legs = '';
      for (let i = 0; i < n - 1; i += 1) {
        const d = StarMap.legPath(pts[i], pts[i + 1]);
        const state = i < currentIndex ? 'flown' : i === currentIndex ? 'current' : 'upcoming';
        // Until it is inked, the leg just flown still shows as the pencil line it was.
        if (i === held) legs += `<path class="wikinaut-leg-pencil" d="${d}"></path>`;
        legs += `<path class="wikinaut-leg ${state}${i === held ? ' held' : ''}" ` +
          `style="${delay(pts[i].x)}" d="${d}"></path>`;
      }

      // One <g> per DISTINCT node, never one per route-and-node: a page on three routes is a
      // single star. Only the selected route's stars carry names.
      const names = StarMap.placeNames(route, pts, W, zigzag, [...pos.values()]);
      const onRoute = new Set(route.map((title, i) => StarMap.nodeKey(i, title)));
      let stars = '';
      for (const [key, p] of pos) {
        const at = `cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}"`;
        const title = `<title>${escapeXml(p.title)}</title>`;
        const cls = ['wikinaut-wp'];
        if (usage.get(key) > 1) cls.push('shared');
        if (!onRoute.has(key)) {
          stars += `<g class="${cls.join(' ')} off-route" style="${delay(p.x)}">` +
            `<circle class="wikinaut-wp-node" ${at} r="3"></circle>${title}</g>`;
          continue;
        }
        const dest = p.i === n - 1;
        if (p.i <= currentIndex) cls.push('flown');
        if (p.i === currentIndex && !dest) cls.push('current');
        if (dest) cls.push('dest');
        const star = dest
          ? `<path class="wikinaut-wp-node" d="${StarMap.flarePath(p)}"></path>`
          : `<circle class="wikinaut-wp-node" ${at} r="${p.i === currentIndex ? 5.5 : 4.2}"></circle>`;
        stars += `<g class="${cls.join(' ')}" style="${delay(p.x)}">${star}${names[p.i]}${title}</g>`;
      }

      // The chart is a picture of the route, so its accessible name IS the route.
      const summary = n < 2
        ? `Course: ${route[0]}`
        : `Course, ${n - 1} ${n === 2 ? 'jump' : 'jumps'}: ${route.join(' → ')}`;

      host.innerHTML =
        `<svg id="wikinaut-starchart" viewBox="0 0 ${W} ${H}" role="img" ` +
        `data-plotting="${plotting}" aria-label="${escapeXml(summary)}">` +
        `${StarMap.graticule(W)}${StarMap.stars(seed, W)}${StarMap.alternatesMarkup(alternates, pos)}` +
        `${legs}${StarMap.shipMark(pts, currentIndex)}${stars}</svg>`;
    },

    // Draw the leg the last jump covered. The caller times this for after the ship has arrived, so
    // it never competes with the page load. Harmless when there is nothing held back.
    inkLastLeg() {
      const leg = dom.routeStrip?.querySelector('.wikinaut-leg.held');
      if (!leg) return;
      leg.classList.remove('held');
      if (prefersReducedMotion()) return;
      const length = leg.getTotalLength();
      leg.style.strokeDasharray = String(length);
      leg.animate([{strokeDashoffset: length}, {strokeDashoffset: 0}],
        {duration: beat(CONFIG.legInkMs), easing: 'ease-in-out'});
    },

    // Redraw when the plate's width changes: a window resize, or the console opening.
    observe() {
      if (typeof ResizeObserver !== 'function') return;
      new ResizeObserver(() => {
        if (!StarMap._args || dom.routeStrip.clientWidth === StarMap._drawnWidth) return;
        const {route, ...options} = StarMap._args;
        StarMap.render(route, options);
      }).observe(dom.routeStrip);
    },

    // The full route set in LANE order (each route's index in runtime.routes), so the layout is
    // identical no matter which route is currently selected — paging the ◀/▶ pager re-inks the
    // chart without moving a single star.
    orderedRoutes(route, alternates, lane) {
      const byLane = [];
      byLane[lane] = route;
      for (const alt of alternates) byLane[alt.lane] = alt.route;
      const routes = byLane.filter(Boolean);
      return routes.length ? routes : [route];
    },

    nodeKey(i, title) {
      return `${i}\u0001${title}`;   // titles contain spaces; join on a non-title char
    },

    // How many routes pass through each node, so a shared star can be drawn as one.
    nodeUsage(routes) {
      const usage = new Map();
      for (const route of routes) {
        route.forEach((title, i) => {
          const key = StarMap.nodeKey(i, title);
          usage.set(key, (usage.get(key) || 0) + 1);
        });
      }
      return usage;
    },

    // The chart's geometry, computed for the whole route set and keyed on node identity.
    //
    // All equally-short routes have the same length, so the hop index IS the column. Within a
    // column, collect the DISTINCT titles across every route (in lane order — deterministic and
    // selection-independent) and give each one its own slot around the column's baseline.
    //
    // Offsets are SEEDED off the route set, so two courses don't draw the same machined wave, and
    // paging, advancing a hop or reloading never re-scatters the stars.
    layout(routes, W) {
      const {H, PAD_V} = StarMap;
      const seed = hashString(routes.map((r) => r.join('\u0001')).join('\u0002'));
      const cols = Math.max(...routes.map((r) => r.length));
      const padX = W < StarMap.NARROW ? 22 : 40;
      const step = cols <= 1 ? 0 : (W - padX * 2) / (cols - 1);
      const amp = (H - PAD_V * 2) / 2;
      const phase = seededUnit(seed, 'phase') * Math.PI * 2;
      const freq = 1.2 + seededUnit(seed, 'freq') * 1.2;
      const zigzag = cols > 2 && step < StarMap.CROWDED_STEP;

      const columns = Array.from({length: cols}, () => []);
      for (const route of routes) {
        route.forEach((title, i) => {
          if (!columns[i].includes(title)) columns[i].push(title);
        });
      }

      const pos = new Map();
      columns.forEach((titles, i) => {
        // Source and destination stay pinned to the margins; interior columns breathe a little.
        const endpoint = i === 0 || i === cols - 1;
        const x = cols === 1
          ? W / 2
          : padX + step * i + (endpoint ? 0 : seededSigned(seed, `x${i}`) * step * 0.05);
        const spread = titles.length - 1;
        const spacing = spread ? Math.min(26, (H - PAD_V * 2) / spread) : 0;
        // Crowded single courses alternate high and low, which gives each name the width of two
        // steps. Otherwise the course wanders, less so in busy columns so the fan stays on the plate.
        const lift = zigzag && !spread
          ? (i % 2 ? 1 : -1) * (0.45 + 0.5 * seededUnit(seed, 'lift', i))
          : (1 - spread / 6) * Math.sin(i * freq + phase);
        const top = clamp(
          H / 2 + amp * lift - (spread * spacing) / 2, PAD_V, H - PAD_V - spread * spacing);
        titles.forEach((title, k) => {
          pos.set(StarMap.nodeKey(i, title), {
            i,
            title,
            x: x + (endpoint ? 0 : seededSigned(seed, `n${i}`, title) * 4),
            y: top + k * spacing,
          });
        });
      });
      return {pos, seed, zigzag};
    },

    // The selected route's names as <text> markup, one per stop. A name sits on the side of its star
    // the course line ISN'T. In a column shared with other routes' stars it goes past the nearer
    // end of the column instead, so it never covers one. Crowded courses alternate sides, and with
    // a fan of routes their names go on fixed rails above and below the plate: with stars at any
    // height, that is the only placement that can't collide. A name set apart from its star is tied
    // to it by a hairline.
    placeNames(route, pts, W, zigzag, nodes) {
      const {H, LINE_HEIGHT} = StarMap;
      const n = route.length;
      const fan = nodes.length > n;
      const narrow = W < StarMap.NARROW;
      const step = n > 1 ? (pts[n - 1].x - pts[0].x) / (n - 1) : W;
      return route.map((title, i) => {
        const p = pts[i];
        const first = i === 0;
        const last = i === n - 1 && n > 1;
        const size = narrow ? 12 : last ? 16 : 14.5;
        let width = zigzag ? step * 2 - 16 : step * 0.86 - 10;
        if (first || last) width = zigzag ? step * (n === 3 ? 0.95 : 1.25) : step * (n === 2 ? 0.48 : 0.56);
        else if (zigzag && (i === 2 || i === n - 3)) width = step * 1.2;
        const lines = StarMap.wrapName(title, Math.min(width, 240), size);
        const lineHeight = size * LINE_HEIGHT;
        const block = lines.length * lineHeight;

        const column = nodes.filter((node) => node.i === i).map((node) => node.y);
        const top = Math.min(...column);
        const bottom = Math.max(...column);
        const neighbourY = ((pts[i - 1] || p).y + (pts[i + 1] || p).y) / 2;
        let above;
        if (zigzag) above = i % 2 === 0;
        else if (column.length > 1) above = p.y - top <= bottom - p.y;
        else above = neighbourY >= p.y;
        const rail = zigzag && fan;
        if (!zigzag && column.length === 1) {
          if (above && p.y - 13 - block < 0) above = false;
          else if (!above && p.y + 13 + block > H) above = true;
        }

        let blockTop;
        if (rail) blockTop = above ? 1 : H - 1 - block;
        else blockTop = clamp(above ? top - 13 - block : bottom + 12, 0, H - block);
        // Baseline of the first line.
        const y0 = blockTop + size * 0.86;
        const anchor = n === 1 ? 'middle' : first ? 'start' : last ? 'end' : 'middle';
        const x = anchor === 'start' ? p.x - 8 : anchor === 'end' ? p.x + 8 : p.x;
        const spans = lines.map((line, k) =>
          `<tspan x="${x.toFixed(1)}" y="${(y0 + k * lineHeight).toFixed(1)}">${escapeXml(line)}</tspan>`)
          .join('');
        const from = above ? blockTop + block + 3 : blockTop - 3;
        const leader = Math.abs(from - p.y) > 16
          ? `<line class="wikinaut-wp-leader" x1="${p.x.toFixed(1)}" x2="${p.x.toFixed(1)}" ` +
            `y1="${from.toFixed(1)}" y2="${(p.y + (above ? -8 : 8)).toFixed(1)}"></line>`
          : '';
        return `${leader}<text class="wikinaut-wp-label" font-size="${size}" text-anchor="${anchor}">${spans}</text>`;
      });
    },

    // Break a title over at most two lines of `width` px, ending in an ellipsis if it still
    // doesn't fit. Every star also carries its full title as a tooltip.
    _measure: null,
    wrapName(title, width, size) {
      StarMap._measure ??= document.createElement('canvas').getContext('2d');
      const ctx = StarMap._measure;
      ctx.font = `italic ${size}px ${TYPE.chart}`;
      const fits = (text) => ctx.measureText(text).width <= width;
      const cut = (text) => {
        if (fits(text)) return text;
        const chars = Array.from(text);
        while (chars.length > 1 && !fits(`${chars.join('')}…`)) chars.pop();
        return `${chars.join('').trimEnd()}…`;
      };
      if (fits(title)) return [title];
      const words = title.split(' ');
      let line = '';
      while (words.length && fits(`${line} ${words[0]}`.trim())) line = `${line} ${words.shift()}`.trim();
      return line ? [line, cut(words.join(' '))] : [cut(title)];
    },

    // A leg stops short of the stars at both ends, so the line never runs through one.
    legPath(a, b) {
      const length = Math.hypot(b.x - a.x, b.y - a.y) || 1;
      const ux = (b.x - a.x) / length;
      const uy = (b.y - a.y) / length;
      const gap = Math.min(9, length / 4);
      return `M${(a.x + ux * gap).toFixed(1)} ${(a.y + uy * gap).toFixed(1)}` +
        `L${(b.x - ux * gap).toFixed(1)} ${(b.y - uy * gap).toFixed(1)}`;
    },

    // The destination: a four-pointed star.
    flarePath({x, y}) {
      const at = (dx, dy) => `${(x + dx).toFixed(1)} ${(y + dy).toFixed(1)}`;
      return `M${at(0, -11)}L${at(2.6, -2.6)}L${at(11, 0)}L${at(2.6, 2.6)}` +
        `L${at(0, 11)}L${at(-2.6, 2.6)}L${at(-11, 0)}L${at(-2.6, -2.6)}Z`;
    },

    // A small ship on the leg being flown (CSS shows it only in flight).
    shipMark(pts, currentIndex) {
      const a = pts[currentIndex];
      const b = pts[currentIndex + 1];
      if (!a || !b) return '';
      const angle = (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI;
      return `<path class="wikinaut-chart-ship" d="M9 0L-6 -5.5L-3 0L-6 5.5Z" transform="translate(` +
        `${((a.x + b.x) / 2).toFixed(1)} ${((a.y + b.y) / 2).toFixed(1)}) rotate(${angle.toFixed(1)})"></path>`;
    },

    // Atlas graticule: meridians bowing away from the plate's center, and three parallels.
    graticule(W) {
      const {H} = StarMap;
      let grid = '';
      for (let k = -4; k <= 4; k += 1) {
        const x = W / 2 + (k * W) / 8;
        grid += `<path d="M${x.toFixed(1)} 0Q${(x + k * 9).toFixed(1)} ${H / 2} ${x.toFixed(1)} ${H}"></path>`;
      }
      for (const y of [H / 4, H / 2, (H * 3) / 4]) {
        grid += `<path d="M0 ${y}Q${W / 2} ${(y + (y - H / 2) * 0.3).toFixed(1)} ${W} ${y}"></path>`;
      }
      return `<g class="wikinaut-chart-grid">${grid}</g>`;
    },

    // Scatter of fixed stars — seeded off the chart so two courses don't share a sky, and
    // deterministic so the field never crawls between re-inks.
    stars(seed, W) {
      let stars = '';
      for (let i = 0; i < W / 14; i += 1) {
        const sx = seededUnit(seed, 'sx', i) * W;
        const sy = seededUnit(seed, 'sy', i) * StarMap.H;
        const r = i % 7 === 0 ? 1.3 : 0.7;
        stars += `<circle class="wikinaut-chart-star" cx="${sx.toFixed(1)}" cy="${sy.toFixed(1)}" r="${r}" opacity="${(0.2 + (i % 4) * 0.13).toFixed(2)}"></circle>`;
      }
      return stars;
    },

    // Alternate-route underlay: the other equally-short routes, drawn as dimmer lines through the
    // SAME stars the selected route uses, so all an alternate adds is its line and lane color.
    // Built via paletteRgba (not CSS var()): these land in SVG presentation attributes,
    // which don't resolve custom properties.
    alternatesMarkup(alternates, pos) {
      // The accent lane follows the player's color (rebuilt per render, so live color
      // changes track); the rest stay stock PALETTE — they're the contrast lanes, and
      // streakB here is a lane identity color, not the hyperspace streak.
      const altColors = [paletteRgba('blue', 0.5), paletteRgba('purple', 0.5),
        rgbaFromHex(Settings.colorway().base, 0.35), paletteRgba('blueGlow', 0.45),
        paletteRgba('streakB', 0.4)];
      let markup = '';
      for (const alt of alternates) {
        const pts = alt.route.map((title, i) => pos.get(StarMap.nodeKey(i, title)));
        const d = pts.slice(1).map((p, i) => StarMap.legPath(pts[i], p)).join('');
        markup += `<path class="wikinaut-route-alt" stroke="${altColors[alt.lane % altColors.length]}" d="${d}"></path>`;
      }
      return markup;
    },
  };

  // ─── Launch (engine, not FX) ──────────────────────────────────────────────────
  // Everything below this marker is engine code. It lives here only because launching
  // reads the charted route the atlas above just drew; keep the section header so the
  // FX/engine boundary grep in CLAUDE.md does not mistake it for part of StarMap.

  // Time spent flying: from liftoff to arrival, page loads included, minus any time spent aborted or
  // stalled. Wall-clock times, because every page of the flight is a new document. The record rides
  // along in the saved route.
  const FlightClock = {
    // The time flown so far, or null for a missing or nonsensical record.
    elapsed(flight = runtime.flight) {
      if (!flight || !Number.isFinite(flight.flownMs) || !Number.isFinite(flight.launchedAt)) return null;
      const leg = flight.launchedAt ? Date.now() - flight.launchedAt : 0;
      return flight.flownMs >= 0 && leg >= 0 ? flight.flownMs + leg : null;
    },

    // The same record with the clock stopped.
    stopped(flight = runtime.flight) {
      const flownMs = FlightClock.elapsed(flight);
      return flownMs === null ? null : {flownMs, launchedAt: 0};
    },

    reset() {
      runtime.flight = {flownMs: 0, launchedAt: 0};
    },

    start() {
      if (runtime.flight) runtime.flight = {...FlightClock.stopped(), launchedAt: Date.now()};
    },

    stop() {
      runtime.flight = FlightClock.stopped();
    },
  };

  async function beginWalk() {
    const route = runtime.route || Storage.load()?.route;
    if (!route || route.length < 2) {
      showToast('Chart a course before launching.');
      return;
    }

    const currentTitle = Titles.currentPageTitle();
    const currentIndex = Titles.indexInRoute(route, currentTitle);
    if (currentIndex === -1) {
      showToast("This page isn't on the plotted course. Chart a fresh course from here.");
      Storage.clear();
      return;
    }

    runtime.abortRequested = false;
    runtime.navigating = false;
    if (currentIndex === 0) FlightClock.reset();   // from the top; partway along, the time carries on
    Storage.saveRoute(route, {active: true, currentIndex});
    const keyFocused = document.activeElement === dom.beginButton;
    dom.beginButton.disabled = true;

    // Scan for the first hop's link DURING the countdown (it is ~2.5s of otherwise idle time),
    // so resume() can fly the moment the ship clears the pad. Scanning after liftoff left the
    // ship hanging over the console while the page was searched. resume() picks this up through
    // runtime.prescan; it also warms the alias cache, and the prefetch of the next article
    // starts as soon as the link is known.
    const firstHop = route[currentIndex + 1];
    runtime.prescan = firstHop
      ? {
        title: firstHop,
        promise: Traversal._locateNextLink(firstHop)
          .then((found) => {
            if (found.link) Prefetch.document(found.link.href);
            return found;
          })
          .catch((error) => {
            console.warn('[Wikinaut] wn/scan-failed', error);
            return {link: null, aliases: [], candidateCount: 0};
          }),
      }
      : null;

    // The launch sequence (countdown + gantry + lift-off) plays only here, on the origin
    // page. resume() then continues the flight; the first hop skips the dock-exit because
    // the ship is already airborne off the panel top. LaunchSequence is pure FX — this
    // function (the engine side) owns the phase transitions and status narration.
    // Each step is followed by a checkpoint: Abort is live from the first beat of the
    // countdown, and an aborted launch must not carry on into the next step.
    const reduce = prefersReducedMotion();
    try {
      Phase.set(PHASES.COUNTDOWN);
      // Disabling the key dropped its focus. It is Abort now, so a second Enter must reach it.
      if (keyFocused) dom.beginButton.focus({preventScroll: true});
      await LaunchSequence.arm(reduce);
      Traversal.checkpoint();
      await LaunchSequence.countdown(reduce, (n) => {
        if (runtime.abortRequested) return false;
        setStatus(`Launch in ${n}…`);
        return true;
      });
      Traversal.checkpoint();
      await LaunchSequence.spoolUp(reduce);
      Traversal.checkpoint();
      Phase.set(PHASES.LAUNCHING);
      setStatus('Launch!');
      FlightClock.start();
      Storage.saveRoute(route, {active: true, currentIndex});
      await LaunchSequence.liftoff(reduce);
      Traversal.checkpoint();
    } catch (error) {
      runtime.prescan = null;
      if (error instanceof FlightAbandoned) {
        Traversal.settleAbort();
        return;
      }
      throw error;
    }

    await Traversal.resume();
  }

  // ─── Routing ─────────────────────────────────────────────────────────────────

  const Routing = {
    // The backend returns up to 6 varied equally short paths plus `pathsCount`, how many exist in
    // all. Map each to a title route, de-dupe, and cap at CONFIG.maxRoutes. A backend from before
    // pathsCount returns every path instead, so there the number received IS the total.
    // Resolves to {routes, total}.
    // Successful charts are cached in sessionStorage (short TTL) so re-charting the same
    // pair — retries, backtracking, route-pager exploration across reloads — is instant.
    async fetchRoutes(sourceTitle, targetTitle) {
      const cacheId =
        `${Titles.canonical(sourceTitle)}${Titles.canonical(targetTitle)}`;
      const cached =
        SessionCache.get(CONFIG.routesCacheKey, cacheId, CONFIG.routesCacheTtlMs);
      if (cached) return cached;

      let data;
      try {
        data = await requestJson(`${Backend.url}/paths`, {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({source: sourceTitle, target: targetTitle}),
        });
      } catch (err) {
        throw Routing.wrapBackendError(err);
      }

      if (!data.paths || !data.paths.length) {
        throw Object.assign(
          new Error(
            `No course found between "${sourceTitle}" and "${targetTitle}". ` +
              `One of these articles may not be in the graph yet, ` +
              `or there's simply no Wikipedia link path between them.`),
          {code: 'wn/route-none'});
      }

      const seen = new Set();
      const routes = [];
      for (const path of data.paths) {
        const route = path.map((pageId) => {
          const page = data.pages?.[String(pageId)];
          if (!page?.title) {
            throw Object.assign(
              new Error('The course response was missing a page title. Please try again.'),
              {code: 'wn/backend-bad-response'});
          }
          return page.title;
        });
        if (route.length < 2) continue;
        const key = route.join('\u0001');   // titles contain spaces; join on a non-title char
        if (seen.has(key)) continue;
        seen.add(key);
        routes.push(route);
        if (routes.length >= CONFIG.maxRoutes) break;
      }

      if (!routes.length) {
        throw Object.assign(
          new Error('That course is too short to fly — try a more distant destination.'),
          {code: 'wn/route-none'});
      }

      const total = Number.isInteger(data.pathsCount) && data.pathsCount >= routes.length
        ? data.pathsCount
        : data.paths.length;
      const charted = {routes, total};
      SessionCache.put(CONFIG.routesCacheKey, cacheId, charted, CONFIG.routesCacheMax);
      return charted;
    },

    // Backend-supplied messages (page-not-found, bad-request, MediaWiki-style errors — anything
    // requestJson already tagged with a `code`) are already player-facing; pass them through
    // unchanged. Only the raw transport-layer failures (unreachable/timeout/malformed body) need
    // a friendlier wrapper here.
    wrapBackendError(err) {
      if (err.code && err.code.startsWith('backend/')) return err;

      let code = err.code;
      let friendly;
      if (err.message === 'Request timed out.') {
        code = code || 'wn/backend-timeout';
        friendly =
          'The navigation backend took too long to respond. It may be waking up from idle — try again in a moment.';
      } else if (err.message === 'Network request failed.') {
        code = code || 'wn/backend-unreachable';
        friendly = "Couldn't reach the navigation backend. Check your connection, or set a Backend URL in settings.";
      } else if (code === 'wn/backend-bad-response') {
        friendly = err.message;
      } else {
        code = code || 'wn/backend-unreachable';
        friendly =
          `Couldn't reach the navigation backend (${err.message}). ` +
            `Check your connection, or set a Backend URL in settings.`;
      }
      return Object.assign(new Error(friendly), {code});
    },

    // The date of the Wikipedia dump the backend's graph was built from ("YYYY-MM-DD"), for
    // the star-chart label. Deliberately NOT /ok's `timestamp`: that is the server's clock, and
    // reading it made every graph look brand new. A backend that reports no graph date (an
    // older self-hosted one) gets no label rather than a wrong one.
    async fetchGraphMeta() {
      const data = await requestJson(`${Backend.url}/ok`);
      const value = data?.graph_date;
      if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
      // Noon UTC, so the month can't shift across a timezone boundary when it is formatted.
      const date = new Date(`${value}T12:00:00Z`);
      return isNaN(date.getTime()) ? null : date;
    },

    // Titles that redirect TO `title` — so Links.matchesTitle can also recognize a live page
    // linking via a redirect alias (e.g. route step "New York City" but the on-page anchor is
    // literally "NYC"). Best-effort: any failure just means Links falls back to exact-title
    // matching (and ultimately the URL-jump fallback) — this never blocks the flight.
    // Alias sets are session-cached; only successful lookups are stored, so a transient API
    // failure is retried on the next hop that needs it.
    async fetchRedirectAliases(title) {
      const cacheId = Titles.canonical(title);
      const cached = SessionCache.get(CONFIG.aliasCacheKey, cacheId);
      if (cached !== undefined) return cached;
      try {
        const params = new URLSearchParams({
          action: 'query',
          list: 'backlinks',
          bltitle: title,
          blfilterredir: 'redirects',
          bllimit: 'max',   // popular targets can have hundreds of redirect aliases
          format: 'json',
        });
        const data = await requestJson(`${CONFIG.wikipediaApiUrl}?${params.toString()}`);
        const pages = data?.query?.backlinks;
        const aliases = Array.isArray(pages) ? pages.map((p) => p.title).filter(Boolean) : [];
        SessionCache.put(CONFIG.aliasCacheKey, cacheId, aliases, CONFIG.aliasCacheMax);
        return aliases;
      } catch (err) {
        console.warn('[Wikinaut] wn/redirect-lookup-failed', title, err);
        return [];
      }
    },

    async autocomplete(query) {
      // No `origin` param: the script runs on en.wikipedia.org and reaches the API via
      // GM_xmlhttpRequest (CORS-exempt). Passing origin=* forces an anonymous-CORS request,
      // which MediaWiki rejects when the browser's Wikipedia session cookies ride along —
      // silently breaking autocomplete for logged-in users.
      const params = new URLSearchParams({
        action: 'opensearch',
        search: query,
        limit: String(CONFIG.autocompleteLimit),
        namespace: '0',
        format: 'json',
      });
      const data = await requestJson(`${CONFIG.wikipediaApiUrl}?${params.toString()}`);
      return Array.isArray(data?.[1]) ? data[1] : [];
    },
  };

  // ─── Titles ──────────────────────────────────────────────────────────────────

  const Titles = {
    currentPageTitle() {
      const fromHeading = document.querySelector(SELECTORS.pageTitle)?.textContent?.trim();
      if (fromHeading) return fromHeading;
      const raw = location.pathname.replace(/^\/wiki\//, '');
      return safeDecode(raw).replace(/_/g, ' ');
    },

    // Title → the /wiki/<title> path segment. Percent-encoding is required: real article
    // titles contain '?' and '#' (e.g. "What's the Worst That Could Happen?"), and without
    // encoding everything after those characters is parsed as a query string or fragment,
    // so the direct-navigation fallback lands on the wrong page. ':' and '/' are put back
    // because MediaWiki article paths carry them literally (namespaces and subpages).
    toUrlTitle(title) {
      return encodeURIComponent(String(title ?? '').trim().replace(/\s+/g, '_'))
        .replace(/%3A/gi, ':')
        .replace(/%2F/gi, '/');
    },

    canonical(title) {
      return safeDecode(String(title || ''))
        .normalize('NFC')   // fold composed/decomposed accents so "Café" always equals "Café"
        .replace(/^https?:\/\/en\.wikipedia\.org\/wiki\//i, '')
        .replace(/^\/wiki\//i, '')
        .replace(/_/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .toLocaleLowerCase();
    },

    same(left, right) {
      return Titles.canonical(left) === Titles.canonical(right);
    },

    indexInRoute(route, title) {
      return route.findIndex((routeTitle) => Titles.same(routeTitle, title));
    },

    // Raw (URL-form: underscores, still percent-encoded) article title from an href, or ''
    // when it isn't a same-wiki article link. Resolves EVERY href form the two renderers
    // emit — relative /wiki/Foo (legacy parser), ./Foo (Parsoid DOM), protocol-relative
    // //en.wikipedia.org/wiki/Foo (Parsoid read views), and fully-qualified — and rejects
    // other hosts (Commons/Wiktionary links also contain "/wiki/").
    rawFromHref(href) {
      if (!href) return '';
      let url;
      try {
        url = new URL(href, location.href);
      } catch {
        return '';
      }
      if (url.hostname !== location.hostname) return '';
      if (!url.pathname.startsWith('/wiki/')) return '';
      return url.pathname.slice('/wiki/'.length);
    },

    fromLink(link) {
      const raw = Titles.rawFromHref(link.getAttribute('href') || '');
      return raw ? safeDecode(raw).replace(/_/g, ' ') : '';
    },
  };

  // ─── Storage (route state) ───────────────────────────────────────────────────

  const Storage = {
    load() {
      try {
        const raw = sessionStorage.getItem(CONFIG.routeStorageKey);
        return raw ? JSON.parse(raw) : null;
      } catch (error) {
        console.warn('[Wikinaut] wn/route-state-corrupt', error);
        return null;
      }
    },

    // Never throws: quota-exceeded / private-mode storage denial degrades to "the flight still
    // navigates, it just won't auto-resume across the page reload" rather than surfacing as a
    // generic turbulence error.
    save(state) {
      try {
        sessionStorage.setItem(CONFIG.routeStorageKey, JSON.stringify(state));
        return true;
      } catch (error) {
        console.warn('[Wikinaut] wn/storage-write-failed', error);
        return false;
      }
    },

    // The one serializer for route state: every call site describes only what differs
    // (active/currentIndex/routes/routeIndex/entry) and targetTitle is always derived from
    // the route, so the shape can't drift between writers.
    //
    // The charted alternates ride along by DEFAULT, for the whole journey. The star chart's
    // geometry is computed from the full route set (see StarMap.layout), so a mid-flight write
    // that dropped them would silently re-lay every waypoint the moment the ship launched.
    // Explicit extras still win, so chartCourse/cycleRoute can set them outright.
    saveRoute(route, extras = {}) {
      return Storage.save({
        active: false,
        currentIndex: 0,
        route,
        targetTitle: route[route.length - 1] ?? '',
        routes: runtime.routes ?? undefined,
        routeIndex: runtime.routeIndex ?? 0,
        flight: runtime.flight ?? undefined,
        routesTotal: runtime.routesTotal || undefined,
        ...extras,
      });
    },

    clear() {
      try {
        sessionStorage.removeItem(CONFIG.routeStorageKey);
      } catch (error) {
        console.warn('[Wikinaut] wn/storage-write-failed', error);
      }
    },
  };

  // ─── Session caches (latency only) ─────────────────────────────────────────────
  // Tiny sessionStorage-backed caches with insertion-order eviction, shared by the /paths
  // route cache and the redirect-alias cache. Pure latency optimizations: any storage failure
  // or miss just means a refetch, never an error. Session-scoped on purpose — route answers
  // and alias sets don't need to outlive the tab.
  const SessionCache = {
    _read(key) {
      try {
        const raw = sessionStorage.getItem(key);
        const entries = raw ? JSON.parse(raw) : [];
        return Array.isArray(entries) ? entries : [];
      } catch {
        return [];
      }
    },

    _write(key, entries) {
      try {
        sessionStorage.setItem(key, JSON.stringify(entries));
      } catch {}
    },

    get(key, id, maxAgeMs = 0) {
      const hit = SessionCache._read(key).find((entry) => entry.id === id);
      if (!hit) return undefined;
      if (maxAgeMs && Date.now() - hit.t > maxAgeMs) return undefined;
      return hit.v;
    },

    put(key, id, value, cap) {
      const entries = SessionCache._read(key).filter((entry) => entry.id !== id);
      entries.push({id, t: Date.now(), v: value});
      while (entries.length > cap) entries.shift();
      SessionCache._write(key, entries);
    },
  };

  // ─── Prefetch (next article) ─────────────────────────────────────────────────
  // The jump's navigation used to start its network fetch only at link.click(), so every page
  // change paid a full round trip for the next article's HTML after the hyperspace flash. The
  // link to the next hop is known seconds before the jump (right after the scan), so download
  // the document while the ship is still cruising and let the navigation take it from the
  // prefetch cache.
  //
  // Speculation rules where the browser has them (Chromium): their prefetch is used by the very
  // navigation it names, whatever Wikipedia's `max-age=0` cache headers say, and Wikipedia's
  // CSP allows the inline rules ('unsafe-inline' in script-src). Elsewhere a plain
  // <link rel="prefetch">. Prefetch only, NEVER prerender: a prerendered article would run this
  // userscript in the hidden page and start resuming the flight there.
  const Prefetch = {
    _seen: new Set(),

    document(href) {
      let url;
      try {
        url = new URL(href, location.href);
      } catch {
        return false;
      }
      if (url.origin !== location.origin) return false;
      url.hash = '';   // a section link navigates to the same document
      const key = url.href;
      if (Prefetch._seen.has(key) || key === location.href.split('#')[0]) return false;
      Prefetch._seen.add(key);
      try {
        if (HTMLScriptElement.supports?.('speculationrules')) {
          const rules = document.createElement('script');
          rules.type = 'speculationrules';
          rules.textContent = JSON.stringify({prefetch: [{source: 'list', urls: [key]}]});
          document.head.append(rules);
        } else {
          const link = document.createElement('link');
          link.rel = 'prefetch';
          link.as = 'document';
          link.href = key;
          document.head.append(link);
        }
        return true;
      } catch (error) {
        console.warn('[Wikinaut] wn/prefetch-failed', error);
        return false;
      }
    },
  };

  // ─── Journey portal (ship + jump layer above panel during a launch) ───────────

  const JourneyPortal = {
    active: false,

    activate() {
      if (JourneyPortal.active || !dom.figure || !dom.ripLayer) return;
      document.body.append(dom.ripLayer);
      document.body.append(dom.figure);
      dom.figure.dataset.journeyPortal = 'true';
      dom.ripLayer.dataset.journeyPortal = 'true';
      JourneyPortal.active = true;
      JourneyPortal.ensureAbovePanel();
    },

    deactivate() {
      if (!JourneyPortal.active || !dom.root) return;
      dom.root.insertBefore(dom.ripLayer, dom.root.firstChild);
      dom.root.insertBefore(dom.figure, dom.panel);
      delete dom.figure.dataset.journeyPortal;
      delete dom.ripLayer.dataset.journeyPortal;
      // The inline z-index has to go with them: it used to survive every flight, leaving the
      // (invisible) ship shell pinned above all page chrome for the rest of the page's life.
      dom.figure.style.removeProperty('z-index');
      JourneyPortal.active = false;
    },

    // Set once, on activate. This ran every frame of every cruise, writing an unchanging value
    // and invalidating the ship's style for nothing.
    ensureAbovePanel() {
      if (!JourneyPortal.active) return;
      dom.figure.style.zIndex = String(CONFIG.journeyPortalZ);
    },
  };

  // ─── Jump cover (hides the page change) ──────────────────────────────────────
  // Between the link click and a settled next article the browser is busy laying the page out,
  // and anything the main thread animates freezes with it (100ms+ gaps, right as the ship dropped
  // out of warp). So the wait is dressed as part of the jump: from document-start, a veil in the
  // page's own color with stars drifting out of the jump point. Its motion is transform/opacity
  // keyframes only, which the compositor keeps running while the main thread is blocked.
  //
  // It is drawn long before init(), so it carries its own styles and, until the console exists,
  // its own Abort key. Two star layers, no mix-blend-mode, no will-change: heavier fields measurably
  // stalled the jump (see the warp-streak note in styles.js).
  const JumpCover = {
    _el: null,
    _limit: 0,
    _gone: Promise.resolve(),

    // x/y: the jump point in viewport px. onAbort: the caller's, because this module may not
    // touch route state.
    show({x, y, onAbort}) {
      if (JumpCover._el) return;
      const cover = document.createElement('div');
      cover.id = 'wikinaut-jump-cover';
      cover.style.setProperty('--wn-cover-x', `${Math.round(x)}px`);
      cover.style.setProperty('--wn-cover-y', `${Math.round(y)}px`);
      const style = document.createElement('style');
      // The stars are drawn on the veil, which is white or near black; which one can change as the
      // page's own theme script runs, so CSS picks the color, by the same rule as the veil.
      const ink = (hex) => `--wn-cover-ink: ${hex}; --wn-cover-glow: ${rgbaFromHex(hex, 0.55)};`;
      const {base, onLight} = Settings.colorway();
      style.textContent = `${JUMP_VEIL_CSS}
        #wikinaut-jump-cover { ${ink(onLight)} }
        html.skin-theme-clientpref-night #wikinaut-jump-cover { ${ink(base)} }
        @media (prefers-color-scheme: dark) {
          html.skin-theme-clientpref-os #wikinaut-jump-cover { ${ink(base)} }
        }
        #wikinaut-jump-cover {
          position: fixed; inset: 0; z-index: 2147482999; overflow: hidden;
          pointer-events: none; transition: opacity ${beat(260)}ms ease;
        }
        #wikinaut-jump-cover .wikinaut-cover-bloom {
          position: absolute; left: var(--wn-cover-x); top: var(--wn-cover-y);
          width: 44vmax; height: 44vmax; margin: -22vmax 0 0 -22vmax; border-radius: 50%;
          background: radial-gradient(circle, #ffffff 0%, var(--wn-cover-glow) 34%, transparent 72%);
          animation: wikinaut-cover-bloom ${beat(900)}ms ease-out both;
        }
        #wikinaut-jump-cover .wikinaut-cover-stars {
          position: absolute; inset: 0; opacity: 0;
          transform-origin: var(--wn-cover-x) var(--wn-cover-y);
          animation: wikinaut-cover-drift 1800ms linear infinite;
        }
        #wikinaut-jump-cover svg { position: absolute; left: var(--wn-cover-x); top: var(--wn-cover-y); overflow: visible; stroke: var(--wn-cover-ink); }
        #wikinaut-jump-cover .wikinaut-cover-stars + .wikinaut-cover-stars { animation-delay: -900ms; }
        @keyframes wikinaut-cover-bloom { from { transform: scale(1); opacity: 1; } to { transform: scale(0.5); opacity: 0; } }
        @keyframes wikinaut-cover-drift {
          0% { transform: scale(1); opacity: 0; } 35% { opacity: 1; } 100% { transform: scale(2.4); opacity: 0; }
        }
        #wikinaut-jump-cover button {
          position: absolute; left: 50%; bottom: 28px; transform: translateX(-50%);
          padding: 9px 16px; border: 1px solid ${PALETTE.signal}; border-radius: 3px;
          background: ${PALETTE.bg}; color: ${PALETTE.signal}; cursor: pointer; pointer-events: auto;
          font: 600 10px ${TYPE.label}; letter-spacing: 0.16em; text-transform: uppercase;
        }`;
      const layer = (cls) => {
        const el = document.createElement('div');
        el.className = cls;
        el.setAttribute('aria-hidden', 'true');
        return el;
      };
      const stars = () => {
        const el = layer('wikinaut-cover-stars');
        el.innerHTML = JumpCover._field();
        return el;
      };
      const abort = document.createElement('button');
      abort.type = 'button';
      abort.textContent = 'Abort';
      abort.setAttribute('aria-label', 'Abort flight');
      abort.addEventListener('click', onAbort);
      cover.append(style, layer('wikinaut-jump-veil'), stars(), stars(), layer('wikinaut-cover-bloom'), abort);
      document.documentElement.append(cover);
      JumpCover._el = cover;
      // A page that never finishes loading must still be readable.
      JumpCover._limit = window.setTimeout(JumpCover.hide, CONFIG.coverLimitMs);
    },

    // One layer's stars: short streaks scattered at random and all pointing away from the jump
    // point (the svg's origin), so scaling the layer reads as flying forward. A tiled background
    // was cheaper to write and looked like polka-dot wallpaper.
    _field() {
      let lines = '';
      for (let i = 0; i < 130; i += 1) {
        const a = Math.random() * Math.PI * 2;
        const from = 60 + Math.random() * 900;
        const to = from + 3 + from * 0.045 * Math.random();
        const at = (r) => `${(Math.cos(a) * r).toFixed(1)} ${(Math.sin(a) * r).toFixed(1)}`;
        lines += `<path d="M${at(from)}L${at(to)}" stroke-width="${(0.8 + Math.random() * 1.6).toFixed(1)}" opacity="${(0.35 + Math.random() * 0.65).toFixed(2)}"/>`;
      }
      return `<svg width="1" height="1" fill="none" stroke-linecap="round">${lines}</svg>`;
    },

    // The console is up and carries the real Abort key.
    dropAbort() {
      JumpCover._el?.querySelector('button')?.remove();
    },

    // Resolves once the cover has faded and left the page (at once if there is none).
    hide() {
      const cover = JumpCover._el;
      if (!cover) return JumpCover._gone;
      JumpCover._el = null;
      window.clearTimeout(JumpCover._limit);
      cover.querySelector('button')?.remove();
      cover.style.opacity = '0';
      JumpCover._gone = sleep(beat(260)).then(() => cover.remove());
      return JumpCover._gone;
    },
  };

  // ─── Dock (idle ship home, near the console) ──────────────────────────────────

  function panelChromeTop() {
    if (dom.beginButton) {
      return dom.beginButton.getBoundingClientRect().top;
    }
    if (dom.panel) {
      const rect = dom.panel.getBoundingClientRect();
      return rect.bottom - 72;
    }
    return window.innerHeight - CONFIG.panelReservePx;
  }

  function panelObstacleRect() {
    const top = panelChromeTop();
    const panelBottom = dom.panel?.getBoundingClientRect().bottom ?? window.innerHeight;
    return {top, bottom: panelBottom, height: panelBottom - top};
  }

  // ─── Ship (gunmetal fighter craft; keeps the Figure API the traversal logic expects) ──

  const Figure = {
    renderSvg() {
      // Swept-wing fighter drawn nose-right (heading 0°); the shell is rotated to the
      // craft's travel heading at runtime, and the hull is symmetric across its long
      // axis so every angle reads correctly and the engine plume trails behind. Hull
      // tones come from <defs> gradients; the player's color reaches the craft through
      // the flame plume, the flame-glow stops, and .wikinaut-ship-thruster.
      return `
        <svg viewBox="0 0 72 72" role="img" aria-label="Fighter spacecraft">
          <defs>
            <linearGradient id="wikinaut-hull-grad" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stop-color="${PALETTE.steelHi}"></stop>
              <stop offset="0.5" stop-color="${PALETTE.steel}"></stop>
              <stop offset="1" stop-color="${PALETTE.steelDark}"></stop>
            </linearGradient>
            <linearGradient id="wikinaut-wing-grad" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stop-color="${PALETTE.steelHi}"></stop>
              <stop offset="1" stop-color="${PALETTE.steelDark}"></stop>
            </linearGradient>
            <linearGradient id="wikinaut-canopy-grad" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stop-color="#2a3e58"></stop>
              <stop offset="1" stop-color="#0a1422"></stop>
            </linearGradient>
            <radialGradient id="wikinaut-flame-glow" cx="0.72" cy="0.5" r="0.85">
              <stop offset="0" stop-color="#ffffff" stop-opacity="0.9"></stop>
              <stop class="wikinaut-flame-glow-tint" offset="0.4" stop-color="${PALETTE.accent}" stop-opacity="0.5"></stop>
              <stop class="wikinaut-flame-glow-tint" offset="1" stop-color="${PALETTE.accent}" stop-opacity="0"></stop>
            </radialGradient>
          </defs>
          <g class="wikinaut-ship-body">
            <!-- Engine flame at the bell (tail), drawn behind the hull. Because it lives
                 inside the rotated shell it always trails straight off the ship's tail. -->
            <g class="wikinaut-ship-flame">
              <g class="wikinaut-ship-flame-flicker">
                <ellipse class="wikinaut-ship-flame-glow" cx="-2" cy="36" rx="22" ry="9"></ellipse>
                <path class="wikinaut-ship-flame-plume" d="M12 31 Q -8 33 -26 36 Q -8 39 12 41 Z"></path>
                <path class="wikinaut-ship-flame-mid" d="M12 32.5 Q 0 34.5 -13 36 Q 0 37.5 12 39.5 Z"></path>
                <path class="wikinaut-ship-flame-core" d="M12 33.5 Q 5 35 -4 36 Q 5 37 12 38.5 Z"></path>
              </g>
            </g>
            <polygon class="wikinaut-ship-thruster" points="11,33 11,39 -4,36"></polygon>
            <polygon class="wikinaut-ship-wing" points="48,31 24,31 14,14"></polygon>
            <polygon class="wikinaut-ship-wing" points="48,41 24,41 14,58"></polygon>
            <polygon class="wikinaut-ship-wing" points="20,31 13,22 18,31"></polygon>
            <polygon class="wikinaut-ship-wing" points="20,41 13,50 18,41"></polygon>
            <path class="wikinaut-ship-hull" d="M66 36 L52 32 L38 30 L20 31 L11 33 L11 39 L20 41 L38 42 L52 40 Z"></path>
            <polygon class="wikinaut-ship-canopy" points="56,36 49,32 43,36 49,40"></polygon>
            <path class="wikinaut-ship-line" d="M20 36 H60"></path>
            <path class="wikinaut-ship-line" d="M38 31 V41 M28 31 V41"></path>
          </g>
        </svg>
      `;
    },

    show() {
      dom.figure.dataset.visible = 'true';
    },

    hide() {
      dom.figure.dataset.visible = 'false';
    },

    pose(pose) {
      dom.figure.dataset.pose = pose;
    },

    // The craft now rotates a full 0–360° to its heading (the old scaleX flip is
    // retired). The hull is symmetric across its long axis, so any angle reads right
    // and the engine plume always trails directly behind the direction of travel.
    setAngle(deg) {
      runtime.figureAngle = deg;
      Figure.moveTo(runtime.figurePosition.x, runtime.figurePosition.y);
    },

    headToward(fromX, fromY, toX, toY) {
      const dx = toX - fromX;
      const dy = toY - fromY;
      if (Math.hypot(dx, dy) < 0.5) return;
      Figure.setAngle((Math.atan2(dy, dx) * 180) / Math.PI);
    },

    faceToward(targetX) {
      Figure.headToward(runtime.figurePosition.x, runtime.figurePosition.y, targetX, runtime.figurePosition.y);
    },

    // Snapped to DEVICE pixels, not CSS pixels. Whole-CSS-px rounding quantized slow flight
    // into uneven steps (1.25px/frame at 150 px/s on a 120Hz screen moved 1,1,1,2: about 60%
    // frame-to-frame speed jitter); on a 2x screen device pixels halve that error, and the
    // hull still rasterizes crisply at rest.
    moveTo(x, y) {
      runtime.figurePosition = {x, y};
      const dpr = window.devicePixelRatio || 1;
      const px = (n) => Math.round(n * dpr) / dpr;
      dom.figure.style.transform =
        `translate3d(${px(x)}px, ${px(y)}px, 0) rotate(${runtime.figureAngle.toFixed(1)}deg)`;
    },

    // Heading AND position in one write — for the per-frame callers. setAngle() re-writes the
    // transform on its own, so a loop that called setAngle() and then moveTo() (the cruise did)
    // paid two style writes and two style invalidations per frame for one visible change.
    place(x, y, angle) {
      runtime.figureAngle = angle;
      Figure.moveTo(x, y);
    },

    // Where the ship sets down for a given target rect, and the single point every anchored
    // FX layer (reticle, landing burst, jump slit) must share with it.
    //
    // Takes a RECT, not a link: the engine measures once with anchorRect() and hands the same
    // fragment to every consumer. Measuring here per-consumer produced up to nine independent
    // reads per touchdown, interleaved with layout mutations.
    //
    // slitX/slitY are derived from the CLAMPED ship position, never from the raw rect center.
    // They used to be the unclamped center, so any link within ~64px of a viewport edge parked
    // the ship at the clamp while the reticle, burst and hyperspace opened somewhere else —
    // and the jump then teleported the ship across that gap.
    targetAtRect(rect) {
      // No panel Y-clamp — the ship flies above the console (z-index) and is free to set
      // down anywhere on screen.
      const half = CONFIG.figureSize / 2;
      const x = clamp(rect.left + rect.width / 2 - half, 8, window.innerWidth - CONFIG.figureSize - 8);
      const y = clamp(rect.top + rect.height / 2 - half, 8, window.innerHeight - CONFIG.figureSize - 8);
      return {x, y, slitX: x + half, slitY: y + half};
    },
  };

  // ─── Launch sequence (3-2-1 countdown → gantry → shake → ship off the panel top) ──
  // Plays ONCE, on the origin page inside beginWalk, before the first navigation. The
  // per-hop resume() after each link.click() enters directly at FLYING, so the countdown
  // never replays — only-once falls out of where this lives, not a stored flag.
  //
  // Pure FX layer: no Phase.set/setStatus calls here (those are the caller's job — see
  // beginWalk) so this module stays reusable/testable independent of the phase machine.
  const LaunchSequence = {
    // Render the ship above everything in the panel's launch bay (top-center), nose up, and
    // rise the gantry rails / part the bay doors. The ship is otherwise hidden — it only
    // exists from launch until arrival.
    async arm(reduce) {
      JourneyPortal.activate();
      Trail.clear();

      runtime.figureAngle = -90;          // nose up
      dom.panel.dataset.launch = 'arming';

      if (reduce) {
        const pad = LaunchSequence.padPosition();
        Figure.moveTo(pad.x, pad.y);
        Figure.show();
        Figure.pose('idle');
        return;
      }

      // Let the bay doors part and the hangar mouth appear before the craft rises.
      await sleep(beat(260));
      const from = LaunchSequence.padPosition();
      Figure.moveTo(from.x, from.y + 26);
      Figure.show();
      Figure.pose('idle');
      // Rise out of the bay onto the pad. The pad is re-measured every frame: if the
      // panel is still settling (the route card's expansion can overlap a quick Launch
      // press), the ship tracks the live rect instead of arming against a stale one.
      await animate(beat(430), (p) => {
        const pad = LaunchSequence.padPosition();
        const eased = 1 - easeInCubic(1 - p);
        Figure.moveTo(pad.x, pad.y + 26 * (1 - eased));
      });
      await sleep(beat(140));
    },

    // 3 … 2 … 1 … . Calls onTick(n) before each digit so the caller can narrate it; the
    // countdown is sleep-paced (no tween to reject), so onTick returning false cuts it short.
    async countdown(reduce, onTick) {
      for (const n of [3, 2, 1]) {
        if (onTick && onTick(n) === false) break;
        LaunchSequence.showDigit(String(n), reduce);
        await sleep(reduce ? beat(140) : beat(760));
      }
      LaunchSequence.hideDigit();
    },

    // Spool-up: the drive charges (core pulses) and the craft hunkers against the hold-downs —
    // a short crouch storing energy before the bolts blow.
    async spoolUp(reduce) {
      const pad = LaunchSequence.padPosition();
      Figure.pose('grab');
      if (!reduce) {
        await animate(beat(300), (p) => {
          Figure.moveTo(pad.x, pad.y + Math.sin(p * Math.PI) * 6);
        });
      }
    },

    // Ignition + climb clear of the pad.
    async liftoff(reduce) {
      dom.panel.dataset.launch = 'launch';
      Figure.pose('push');
      dom.figure.dataset.thrust = 'launch';   // full white+orange torch off the pad

      const start = {...runtime.figurePosition};
      // Engine bell sits at the tail; the craft is nose-up, so the bell is below centre.
      LaunchSequence.ignite(start.x + CONFIG.figureSize / 2, start.y + CONFIG.figureSize * 0.9);

      if (!reduce) {
        dom.root.dataset.shake = 'true';
        // Matches the climb it covers — beat(170) + beat(1000) — and the CSS duration is
        // tempo-scaled to the same figure. A fixed 1400ms stopped shaking a third of the way
        // up at the slowest speed setting.
        window.setTimeout(() => {
          if (dom.root) delete dom.root.dataset.shake;
        }, beat(1170));
      }

      // Hold a beat while thrust builds (flame + smoke ignite, embers fly), then climb well
      // clear of the console while the engine trail blooms into a plume behind it. The climb
      // eases IN and OUT, ending in a hover: the cruise then pulls away from rest while it
      // turns the nose toward the link. An ease-in climb ended at ~2x cruise speed, then the
      // ship stopped dead and restarted from zero, and a cruise that kept the momentum would
      // snap whenever the link lies below the pad.
      const riseY = clamp(start.y - 360, 8, start.y);
      if (reduce) {
        Figure.moveTo(start.x, riseY);
      } else {
        await sleep(beat(170));
        await animate(beat(1000), (progress, now) => {
          const eased = easeInOutCubic(progress);
          Figure.moveTo(start.x, lerp(start.y, riseY, eased));
          Trail.addPoint(runtime.figurePosition.x, runtime.figurePosition.y, now);
        });
      }

      // Retract the launch rig; the ship is airborne and the flight loop takes over. Drop the
      // launch torch back to the cyan cruise flame.
      delete dom.panel.dataset.launch;
      delete dom.figure.dataset.thrust;
      Figure.pose('look');
    },

    // Ignition flourish at the engine bell: white-hot flash, a shock-ring, and embers.
    ignite(x, y) {
      Trail.burst(x, y, 22);
      if (!dom.root || prefersReducedMotion()) return;
      for (const cls of ['wikinaut-ignition', 'wikinaut-shockwave']) {
        const el = document.createElement('div');
        el.className = cls;
        el.style.left = `${Math.round(x)}px`;
        el.style.top = `${Math.round(y)}px`;
        dom.root.append(el);
        window.setTimeout(() => el.remove(), 820);
      }
    },

    // Panel top-center, where the ship sits in the launch bay before ignition.
    padPosition() {
      const rect = dom.panel.getBoundingClientRect();
      return {
        x: rect.left + rect.width / 2 - CONFIG.figureSize / 2,
        y: rect.top - CONFIG.figureSize / 2,
      };
    },

    showDigit(text, reduce) {
      if (!dom.countdown) return;
      dom.countdown.dataset.on = 'true';
      dom.countdown.textContent = text;
      if (reduce || typeof dom.countdown.animate !== 'function') return;
      dom.countdown.animate(
        [
          {transform: 'scale(0.6)', opacity: 0},
          {transform: 'scale(1.15)', opacity: 1, offset: 0.4},
          {transform: 'scale(1)', opacity: 1},
        ],
        {duration: beat(560), easing: 'cubic-bezier(.2,.8,.2,1)'},
      );
    },

    hideDigit() {
      if (!dom.countdown) return;
      dom.countdown.dataset.on = 'false';
      dom.countdown.textContent = '';
    },
  };

  // ─── Finale — the ship's last loop ───────────────────────────────────────────
  // At the destination the ship pulls one loop out of the heading it arrived on, then climbs away
  // and out of the window. The wake draws the loop; nothing else is animated, so it costs what a
  // cruise does. Pure FX: the caller decides what arriving means.
  const Finale = {
    LOOP_MS: 1500,
    EXIT_MS: 600,

    // Resolves true once the ship has left, or false on the first frame keepGoing() says to stop
    // (the player has moved on to another course). Either way the ship is hidden by then, and never
    // later: the player may already be launching it again.
    async play(keepGoing) {
      const half = CONFIG.figureSize / 2;
      const start = {x: runtime.figurePosition.x + half, y: runtime.figurePosition.y + half};
      const path = Finale.plan(start, (runtime.figureAngle * Math.PI) / 180);
      const loopMs = beat(Finale.LOOP_MS);
      const exitMs = beat(Finale.EXIT_MS);

      return Finale._while(keepGoing, loopMs + exitMs, (progress, now) => {
        const elapsed = progress * (loopMs + exitMs);
        const {x, y, heading} = path.at(elapsed / loopMs, (elapsed - loopMs) / exitMs, exitMs / loopMs);
        Figure.place(x - half, y - half, (heading * 180) / Math.PI);
        Trail.addPoint(x - half, y - half, now);
      });
    },

    // Reduced motion: the ship just rests where it arrived for a moment. Resolves as play() does.
    rest(keepGoing) {
      return Finale._while(keepGoing, beat(600), () => {});
    },

    // A tween that ends the moment keepGoing() turns false. Throwing is how a frame ends one early.
    async _while(keepGoing, duration, onFrame) {
      const stopped = new Error('finale stopped');
      try {
        await animate(duration, (progress, now) => {
          if (!keepGoing()) throw stopped;
          onFrame(progress, now);
        });
        return true;
      } catch (error) {
        if (error !== stopped) throw error;
        return false;
      } finally {
        Figure.hide();
      }
    },

    // The loop turns toward whichever side has room, as wide as the window allows, and runs on past
    // the full circle until the ship points as far upward as another half turn can bring it.
    plan(start, heading) {
      const margin = CONFIG.figureSize / 2 + 8;
      const W = window.innerWidth;
      const H = window.innerHeight;
      const overflow = (side, radius) => {
        const cx = start.x - side * Math.sin(heading) * radius;
        const cy = start.y + side * Math.cos(heading) * radius;
        return Math.max(0, margin - (cx - radius), cx + radius - (W - margin),
          margin - (cy - radius), cy + radius - (H - margin));
      };
      let radius = Math.min(96, W * 0.2, H * 0.2);
      let side = 1;
      for (; ; radius *= 0.85) {
        side = overflow(1, radius) <= overflow(-1, radius) ? 1 : -1;
        if (radius < 44 || !overflow(side, radius)) break;
      }

      let extra = 0;
      for (let r = 0; r <= Math.PI; r += Math.PI / 12) {
        if (Math.sin(heading + side * r) < Math.sin(heading + side * extra)) extra = r;
      }
      const turn = Math.PI * 2 + extra;
      const cx = start.x - side * Math.sin(heading) * radius;
      const cy = start.y + side * Math.cos(heading) * radius;
      // Arriving in a corner, no loop fits from where the ship is. The circle then drifts into the
      // window over the first half turn, and the clamp holds the ship inside until it has.
      const driftX = clamp(cx, margin + radius, W - margin - radius) - cx;
      const driftY = clamp(cy, margin + radius, H - margin - radius) - cy;
      const onLoop = (angle) => {
        const t = Math.min(1, angle / Math.PI);
        const drift = t * t * (3 - 2 * t);
        return {
          x: clamp(cx + driftX * drift + side * Math.sin(heading + side * angle) * radius, margin, W - margin),
          y: clamp(cy + driftY * drift - side * Math.cos(heading + side * angle) * radius, margin, H - margin),
          heading: heading + side * angle,
        };
      };
      const last = onLoop(turn);
      const arc = turn * radius;
      const away = Math.hypot(W, H);   // from anywhere in the window, this clears its edge

      return {
        // loop: 0 at the start, 1 where the exit begins; exit: 0 to 1 over the climb-out.
        // exitShare: the exit's length as a fraction of the loop's.
        at(loop, exit, exitShare) {
          if (exit <= 0) return onLoop(turn * (loop * loop * (3 - loop)) / 2);
          // The loop pulls away from rest and ends at 1.5x its mean speed; the climb starts at
          // exactly that speed and builds, so there is no kick where they meet.
          const carried = 1.5 * arc * exitShare * exit;
          const gone = carried + Math.max(0, away - 1.5 * arc * exitShare) * exit * exit;
          return {
            x: last.x + Math.cos(last.heading) * gone,
            y: last.y + Math.sin(last.heading) * gone,
            heading: last.heading,
          };
        },
      };
    },
  };

  // ─── Traversal ───────────────────────────────────────────────────────────────

  const Traversal = {
    async resume() {
      if (runtime.isWalking) return;

      const state = Storage.load();
      if (!state) return;         // nothing saved — the common case on a normal page load
      if (!state.active) return;  // a course is saved but not launched yet — also normal
      if (!Array.isArray(state.route)) {
        console.warn('[Wikinaut] wn/route-state-corrupt: active flight with non-array route', state);
        Storage.clear();
        return;
      }

      runtime.isWalking = true;
      Phase.set(PHASES.FLYING);
      JourneyPortal.activate();
      try {
        const currentTitle = Titles.currentPageTitle();
        let currentIndex = Number.isInteger(state.currentIndex) ? state.currentIndex : 0;

        if (!Titles.same(state.route[currentIndex], currentTitle)) {
          const actualIndex = Titles.indexInRoute(state.route, currentTitle);
          if (actualIndex === -1) {
            Traversal.offerRecompute(state, currentTitle);
            return;
          }
          currentIndex = actualIndex;
          Storage.save({...state, currentIndex});
        }

        renderRoute(state.route, {currentIndex, animate: state.entry ? 'leg' : 'none'});

        const isFinal = currentIndex >= state.route.length - 1;
        const nextTitle = isFinal ? null : state.route[currentIndex + 1];

        // The scan starts first, so its synchronous querySelectorAll pass lands under the jump
        // cover, not on top of the ship's arrival. The catch wrapper keeps a scan failure from
        // surfacing as an unhandled rejection if resume() throws before the await.
        if (nextTitle) setStatus(`Scanning for ${nextTitle}…`);
        // On the launch page beginWalk already scanned for this hop during the countdown, so the
        // ship can fly the moment it clears the pad instead of hovering through a scan.
        const prescan = runtime.prescan;
        runtime.prescan = null;
        const scanPromise = nextTitle
          ? (prescan && Titles.same(prescan.title, nextTitle)
            ? prescan.promise
            : Traversal._locateNextLink(nextTitle, {
              onReveal: () => setStatus(`Uncovering the route to ${nextTitle}…`),
            })
          ).then((found) => {
            // The next article's HTML downloads while this hop is flown, so the jump's
            // navigation is served from the prefetch instead of waiting on the network.
            if (found.link) Prefetch.document(found.link.href);
            return found;
          }).catch((error) => {
              console.warn('[Wikinaut] wn/scan-failed', error);
              return {link: null, aliases: [], candidateCount: 0};
            })
          : null;

        // Warm the NEXT page's redirect-alias cache while this hop plays out (fire-and-
        // forget; fetchRedirectAliases writes through the sessionStorage cache, which
        // survives the navigation). It must be +2: the next page scans for the hop AFTER
        // this jump. Fired before the scan resolves so every departure path — cruise+jump
        // AND the URL-jump fallback — leaves with the cache warming; by the next page's
        // scan the aliases are already local instead of costing a network round trip.
        if (nextTitle) {
          const upcoming = state.route[currentIndex + 2];
          if (upcoming) Routing.fetchRedirectAliases(upcoming).catch(() => {});
        }

        // Drop out of warp where the previous jump entered, so the ship/portal reappear in the
        // same screen spot they left from, but only once the page has stopped dropping frames:
        // the browser is still laying the article out here, and a warp-in started now freezes.
        if (state.entry) {
          if (!prefersReducedMotion()) await steadyFrames();
          Traversal.checkpoint();
          // Wait the fade out: the arrival field drawn over a fading cover is two full-screen
          // effects at once, which dropped frames just as the ship appeared.
          await JumpCover.hide();
          Traversal.checkpoint();
          await Transition.arrive(state.entry);
          Traversal.checkpoint();
          StarMap.inkLastLeg();
          // Consume the entry once used.
          Storage.saveRoute(state.route, {active: true, currentIndex});
        }

        if (isFinal) {
          await Traversal.arrive(state.route);
          return;
        }

        const {link, aliases, candidateCount} = await scanPromise;
        Traversal.checkpoint();

        if (!link) {
          // The DOM scan still couldn't surface the link (a redirect alias the title text
          // can't match, or the live page genuinely diverged from the graph). The graph says
          // this jump exists, so don't dead-end — navigate straight to the canonical article
          // and let the next page resume the flight.
          // (CLAUDE.md: always provide a fallback to direct-by-URL navigation.)
          // The warn carries enough context to diagnose a field report: candidateCount 0 means
          // no anchor matched the title at all (a matching gap), >0 means match-but-unusable.
          console.warn('[Wikinaut] wn/link-missing', {
            title: nextTitle,
            candidateCount,
            aliasCount: aliases.length,
            revealTried: true,
          });
          setStatus(
            `Couldn't find the link to "${nextTitle}" on this page — jumping by coordinates…`,
            {isError: true});
          await Traversal.jumpByUrl(nextTitle, currentIndex + 1, state.route);
          return;
        }

        // Belt-and-braces: navboxes are made collapsible (and collapsed) by MediaWiki some
        // seconds AFTER load, so the located link can be re-hidden at any moment. Reopen
        // before planning the flight so the cruise aims at painted content, not a phantom
        // rect; walkToLink repeats the guard at touchdown for collapses mid-cruise.
        Links.ensureVisible(link);

        // Every hop flies straight to the link. On the launch page the ship is already
        // airborne off the pad; on later pages it has just dropped out of warp at the
        // entry position (Transition arrival) — either way, no dock to leave.
        await Traversal.cruiseToLink(link);
        Traversal.checkpoint();
        setStatus(`Target acquired: ${nextTitle}. Charging jump drive.`);
        await Traversal.walkToLink(link);
        Traversal.checkpoint();

        await Traversal._jumpThrough(link, nextTitle, currentIndex, state.route);
      } catch (error) {
        // A superseded or aborted flight is a clean stop, not a fault — don't narrate it at
        // the player. An abort still owes its final sweep, now that the loop has unwound.
        if (error instanceof FlightAbandoned) {
          if (runtime.abortRequested) Traversal.settleAbort();
          return;
        }
        console.error('[Wikinaut]', error.code || 'wn/unknown', error);
        setStatus(error.message || 'The ship hit unexpected turbulence. Try again.', {isError: true});
        showToast('Something went sideways. You can try again or chart a new course.');
        FlightClock.stop();
        Storage.saveRoute(state?.route ?? [], {
          currentIndex: Number.isInteger(state?.currentIndex) ? state.currentIndex : 0,
        });
        Phase.set(PHASES.STALLED);
        dom.beginButton.disabled = false;
        Figure.hide();
      } finally {
        // Retire this flight's generation FIRST: any frame callback still in flight sees the
        // change on its next tick and stops driving the page.
        runtime.flightGeneration += 1;
        runtime.isWalking = false;
        // Past the link click this page is only waiting to be replaced, and its last frame must
        // hold until it is. Tidying up here popped the console back and, by re-parenting the jump
        // layer, restarted the whole hyperspace field from nothing in front of the player. An
        // abort (or a back/forward restore) still sweeps everything through _clearFlightFx.
        if (!runtime.navigating) {
          LinkFx.clearReticle();
          StarMap.inkLastLeg();   // in case the flight ended before the ship arrived
          JumpCover.hide();   // off-course, stalled, or no entry point: never leave a page veiled
          JourneyPortal.deactivate();
          if (dom.panel) delete dom.panel.dataset.jumping;  // un-fade if a jump aborted
        }
      }
    },

    // Find the on-page anchor for the next hop with the network OFF the critical path: most
    // hops match the route title directly, so scan for it first with zero requests. Only on a
    // miss pull the redirect aliases (session-cached — see Routing.fetchRedirectAliases) and
    // rescan, then finally try revealing a collapsed container. Returns the scanned candidate
    // count so the caller's link-missing diagnostics don't pay a second full-page scan.
    // `onReveal` narrates the slow path; the countdown's pre-scan passes none, so it never
    // overwrites the countdown status.
    async _locateNextLink(nextTitle, {onReveal = null} = {}) {
      let aliases = [];
      let candidates = Links.candidates(nextTitle);
      let link = Links.pickFrom(candidates);

      if (!link) {
        // A live page may link via a redirect alias (route step "New York City", on-page
        // anchor literally "NYC"). Best-effort; an empty list just means no extra matches.
        aliases = await Routing.fetchRedirectAliases(nextTitle);
        if (aliases.length) {
          candidates = Links.candidates(nextTitle, aliases);
          link = Links.pickFrom(candidates);
        }
      }

      if (!link) {
        // The link may be tucked inside a collapsed navbox / dropdown / <details>. Open
        // any container hiding it and try again before falling back to a URL jump.
        const revealed = Links.reveal(nextTitle, aliases);
        if (revealed) {
          if (onReveal) onReveal();
          link = Links.locate(nextTitle, aliases) || revealed;
        }
      }

      return {link, aliases, candidateCount: candidates.length};
    },

    // The engine side of a jump: play the hyperspace FX (watchdogged), persist the advanced
    // route + warp-entry point, and click through. tearThrough is pure FX; navigation and
    // persistence live here so a stalled/rejected animation can never block the actual jump —
    // the transition just gets skipped straight to its end state.
    async _jumpThrough(link, nextTitle, currentIndex, route) {
      let anchor;
      try {
        // beat()-scaled, because everything it races is: tearThrough runs
        // beat(220) + beat(140) + beat(jumpDurationMs) = 1060 x tempo, and tempo reaches 1.8
        // at the slowest speed setting. A fixed 1300ms guard lost that race and clicked
        // through while the ship was still mid-warp-stretch — the jump cutting its own
        // animation off. This stays a real watchdog; it just always sits BEYOND the FX, at
        // ~1.9x its cost. The trailing hold in tearThrough is sized off jumpDurationMs too,
        // so the two move together: if that grows, so does this.
        const watchdogMs = beat(CONFIG.jumpDurationMs * 2 + 600);
        anchor = await Promise.race([
          Transition.tearThrough({link, onJumpStart: () => setStatus(`Jumping to ${nextTitle}…`)}),
          sleep(watchdogMs).then(() => null),
        ]);
      } catch (transitionError) {
        console.warn('[Wikinaut] wn/transition-failed, jumping anyway', transitionError);
        anchor = null;
      }
      // The departure FX take ~1s, and the player may abort inside them (tearThrough then
      // rejects into the catch above, which would otherwise jump anyway). Last exit before
      // the advanced route is saved and the link is clicked.
      Traversal.checkpoint();
      if (!anchor) {
        anchor = Transition.anchorFromLink(link);
      }

      Storage.saveRoute(route, {
        active: true,
        currentIndex: currentIndex + 1,
        jumpAt: Date.now(),
        entry: {
          x: anchor.slitX - CONFIG.figureSize / 2,
          y: anchor.slitY - CONFIG.figureSize / 2,
          angle: runtime.figureAngle,
        },
      });
      // Retire the flight generation before navigating: if the watchdog above won the race,
      // tearThrough's own scroll tween may still be live, and it must not keep scrolling the
      // document out from under the navigation.
      runtime.flightGeneration += 1;
      runtime.navigating = true;
      link.click();
    },

    // The live page redirected/diverged off the plotted route (either a genuine drift, or the
    // clicked link resolved through a Wikipedia redirect to a title not on our route). Rather
    // than dead-ending, clear the stale route and set the console up so the player can chart a
    // fresh course from here with one click — the destination is prefilled.
    offerRecompute(state, currentTitle) {
      const destination = state.targetTitle || state.route[state.route.length - 1] || '';
      Storage.clear();
      renderRoute([]);
      console.warn('[Wikinaut] wn/off-course', {expected: state.route, arrived: currentTitle});
      setStatus(
        `The ship drifted off the plotted course (arrived at "${currentTitle}"). ` +
          (destination ? `Chart a fresh course to ${destination}?` : 'Chart a fresh course from here.'),
        {isError: true},
      );
      Phase.set(PHASES.STALLED);
      if (destination) {
        dom.input.value = destination;
        runtime.selectedPage = destination;
        updateChartGate();
      }
    },

    // Document-space flight: the article is the world, the scroll is the camera. One cubic
    // bézier per hop, planned in document coordinates from the ship's current position to the
    // link's ANCHOR FRAGMENT (anchorRect, never the union getBoundingClientRect — see
    // util/geom.js); the ship faces the curve's true tangent every frame while the camera
    // scrolls to keep it riding the comfort line — the page streams underneath the ship.
    async cruiseToLink(link) {
      const speed = Settings.get('walkingPixelsPerSecond');
      Figure.show();
      Figure.pose('walking');

      const half = CONFIG.figureSize / 2;
      // Comfort line: where the ship rides in the viewport — upper-middle (~40% down), kept
      // below the masthead and clear of the console band.
      const restLineY = clamp(window.innerHeight * 0.4, 100, panelObstacleRect().top - 100);
      // Re-read as the flight runs, not captured once: the cruise's own scrolling is precisely
      // what triggers Wikipedia's lazy images and MathML to resolve, so scrollHeight grows
      // DURING the flight and a captured ceiling clamps the camera against a stale bottom.
      //
      // But reading scrollHeight forces a synchronous layout, and doing it inside the frame
      // callback — right after that frame's scrollTo — did it ~60 times a second on a document
      // the size of a long Wikipedia article. Lazy content resolves over hundreds of
      // milliseconds, not between frames, so the loop below refreshes this on a slow cadence
      // and reads the cached value otherwise.
      const maxScrollNow = () =>
        Math.max(0, document.documentElement.scrollHeight - window.innerHeight);

      // The ship's fixed-position transform is viewport-space; the flight is planned and flown
      // in document space and converted per frame (viewport = doc − scroll).
      const shipDoc = () => ({
        x: runtime.figurePosition.x + window.scrollX,
        y: runtime.figurePosition.y + window.scrollY,
      });
      const targetDoc = () => {
        const rect = anchorRect(link);
        return {
          x: rect.left + rect.width / 2 + window.scrollX - half,
          y: rect.top + rect.height / 2 + window.scrollY - half,
        };
      };

      if (prefersReducedMotion()) {
        const end = targetDoc();
        window.scrollTo(window.scrollX, clamp(end.y + half - restLineY, 0, maxScrollNow()));
        const settled = Figure.targetAtRect(anchorRect(link));
        Figure.headToward(runtime.figurePosition.x, runtime.figurePosition.y, settled.x, settled.y);
        Figure.moveTo(settled.x, settled.y);
        Figure.pose('look');
        return;
      }

      const start = shipDoc();
      const planned = targetDoc();
      const {p0, p1, p2, p3} = buildFlightPath(start, planned, runtime.figureAngle);
      const lut = buildArcLengthLut(p0, p1, p2, p3);
      // One continuous velocity profile per hop (planHop): flat at exactly `speed` px/s up to the
      // cruise window, and past it a smooth burn above that speed which hands back to `speed` for
      // the final approach. The ramps are wall-clock and beat()-scaled, so the launch surge tracks
      // the speed setting too.
      const hop = planHop(lut.total, speed, beat(900), beat(700));
      const {duration} = hop;
      if (duration >= CONFIG.maxCruiseDurationMs) {
        console.warn('[Wikinaut] wn/cruise-runaway', {distance: lut.total, speed, duration});
      }
      // The torch lights when the ship actually accelerates past cruise speed, and goes out when it
      // is back down to it: not at hop start, where the ship is still pulling away from rest. A
      // burn barely above cruise speed keeps the cruise flame; the long torch would overstate it.
      let burn = hop.peakSpeed >= speed * CONFIG.burnPoseFactor ? 'pending' : 'none';
      const lockMs = beat(900);
      const startScroll = window.scrollY;
      const startAngle = runtime.figureAngle;
      const v = speed / 1000;
      // Comfort band the camera must keep the ship inside while it eases into lock — the ship
      // may surge ahead of the camera at launch, but never out of frame. The band edges ease
      // in from wherever the ship starts (it can legally sit slightly outside the band on the
      // pad), so the guard never snaps the scroll on the first frame.
      const frameTop = 70;
      const frameBottom = Math.min(window.innerHeight - 90, window.innerHeight * 0.82);
      const startCenterY = start.y + half - startScroll;

      // Endpoint drift correction. Lazy images and MathML resolving mid-cruise move the target
      // in document space, and the old code absorbed the whole error with a hard snap at
      // touchdown. Instead: re-measure periodically, ease the measured delta in, and apply it
      // weighted by curve progress so the TAIL of the path bends onto the new target while the
      // ship's current position never jumps.
      let drift = {x: 0, y: 0};      // eased, what's actually applied
      let measured = {x: 0, y: 0};   // latest raw delta from the planned endpoint
      let frame = 0;
      let lastNow = null;
      let maxScroll = maxScrollNow();
      const generation = runtime.flightGeneration;

      // Camera lock as a DECAYING OFFSET from the follow line, not a lerp toward it. The lerp
      // (lerp(startScroll, follow, lockT) with a linear lockT) moved the page at
      // v + (follow - startScroll) / lockMs: about 2x the ship's speed on a typical hop, then
      // halved in ONE frame when the lock completed, a lurch 0.9s into every hop. Here the offset
      // the ship starts with eases out on a smoothstep: the camera starts from rest, the ship
      // glides to the comfort line at a pace independent of its own speed, and the scroll
      // velocity is continuous throughout.
      //
      // The follow line itself is a SOFT clamp to the document. Under a hard one, a ship starting
      // above the comfort line at the top of an article (every launch) flew down the screen over a
      // still page, then stopped dead as the page jumped to full cruise speed within two frames.
      const followFor = (y) =>
        softClamp(y + half - restLineY, 0, maxScroll, CONFIG.cameraKneePx);
      const offset0 = startScroll - followFor(start.y);
      let prevCamera = startScroll;
      let prevY = start.y;
      let prevOffset = offset0;

      await animate(duration, (progress, now) => {
        // A flight that has already been torn down (an error path ran resume()'s finally while
        // this tween was live) must stop DRIVING THE PAGE. Nothing used to check: the tween
        // kept scrolling the document and moving a hidden ship to completion, long after the
        // console had gone to STALLED.
        if (runtime.flightGeneration !== generation) throw new FlightAbandoned();

        const dt = lastNow === null ? 0 : Math.max(0, now - lastNow);
        lastNow = now;

        frame += 1;
        // The two forced-layout reads of the loop, deliberately on different frames so no
        // single frame pays for both.
        if (frame % 6 === 0) {
          const live = targetDoc();
          measured = {x: live.x - planned.x, y: live.y - planned.y};
        }
        if (frame % 10 === 3) maxScroll = maxScrollNow();
        const ease = Math.min(1, dt / 250);
        drift = {
          x: drift.x + (measured.x - drift.x) * ease,
          y: drift.y + (measured.y - drift.y) * ease,
        };

        // Constant perceived speed: the hop's distance profile → arc-length LUT → t.
        const elapsed = progress * duration;
        if (burn === 'pending' && elapsed >= hop.burnStartMs) {
          burn = 'on';
          Traversal.igniteBoost();
        } else if (burn === 'on' && elapsed >= hop.burnEndMs) {
          burn = 'done';
          Figure.pose('walking');   // burn over: back to the cruise flame for the approach
        }
        const t = lut.tForDistance(hop.distanceAt(elapsed));
        const x = cubicBezier(t, p0.x, p1.x, p2.x, p3.x) + drift.x * t;
        const y = cubicBezier(t, p0.y, p1.y, p2.y, p3.y) + drift.y * t;

        // Face the tangent (including the drift correction's own contribution); ease out any
        // initial mismatch between the parked heading and the curve's first tangent over the
        // accel ramp (or the opening of a burn) so the nose never snaps.
        const dx = cubicBezierDerivative(t, p0.x, p1.x, p2.x, p3.x) + drift.x;
        const dy = cubicBezierDerivative(t, p0.y, p1.y, p2.y, p3.y) + drift.y;
        let angle = runtime.figureAngle;
        if (Math.hypot(dx, dy) > 1e-3) angle = (Math.atan2(dy, dx) * 180) / Math.PI;
        if (elapsed < hop.turnMs) angle = lerpAngle(startAngle, angle, elapsed / hop.turnMs);

        // Camera: scroll so the ship rides the comfort line, with the starting offset easing out
        // over the first ~0.9s of real time (see offset0), then tracking exactly. The frame guard
        // clamps the reel-in so the ship's center can never leave [frameTop, frameBottom]; the
        // document-edge clamp is applied last and wins — near the edges the ship traverses the
        // viewport instead.
        const follow = followFor(y);
        const lockT = Math.min(1, elapsed / lockMs);
        const offset = offset0 * (1 - smoothstep(lockT));
        const guardBottom = lerp(Math.max(startCenterY, frameBottom), frameBottom, lockT);
        const guardTop = lerp(Math.min(startCenterY, frameTop), frameTop, lockT);
        let camera = follow + offset;
        // Catch-up limit. The camera may move as far as the ship and the easing offset moved it
        // this frame, plus half the cruise speed. Otherwise a lazily-grown document (maxScroll
        // jumps while the camera is pinned at the bottom) releases the clamp and the page snaps
        // hundreds of px in one frame. The frame guard below still overrides it.
        const allowed = Math.abs(y - prevY) + Math.abs(offset - prevOffset) + 0.5 * v * dt + 1;
        camera = clamp(camera, prevCamera - allowed, prevCamera + allowed);
        camera = clamp(camera, y + half - guardBottom, y + half - guardTop);
        camera = clamp(camera, 0, maxScroll);
        // Preserve horizontal scroll (scrollTo(0, …) yanked wide tables back to the left every
        // frame), and place the ship from the ACHIEVED scroll, not the requested one: a skin's
        // smooth-scroll, scroll anchoring or rubber-banding makes them differ, and the error
        // then rode along for the rest of the flight.
        window.scrollTo(window.scrollX, camera);

        // ONE scroll read per frame, after the frame's only scroll write, shared by everything
        // downstream. Each of these reads forces a layout flush; the loop used to take three
        // (ship placement, then Trail's own, then Trail._draw's) interleaved with style writes.
        const scrollX = window.scrollX;
        const scrollY = window.scrollY;
        prevCamera = scrollY;
        prevY = y;
        prevOffset = offset;
        // Heading and position in a single transform write (setAngle would have made it two).
        Figure.place(x - scrollX, y - scrollY, angle);
        // Document coords straight through — the cruise already has them.
        Trail.addPointDoc(x + half, y + half, now);
      });

      // Land on the link's live anchor — absorbs whatever the drift correction didn't.
      await Traversal.settleOnLink(link);
      Figure.pose('look');
    },

    // Ignition for a hop long enough to burn (planHop decides; the cruise flies the burn and
    // calls this when the ship starts accelerating past cruise speed). Compressing such hops into
    // a fixed time ceiling was the original behaviour, and it silently overrode the speed
    // setting; skipping the ship up the path was the next one, and it scrolled the page and moved
    // the ship tens of thousands of pixels in ONE frame, which players read as a glitchy
    // teleport. The burn is continuous flight on the same curve.
    //
    // It must not LOOK like the hyperspace jump either: the boost once drew a ring + core into
    // dom.ripLayer with the jump's own elements, so it read as the ship jumping pages seconds
    // after Launch. The burn is the ship's own drive, drawn with the ship's own vocabulary
    // (pose + Trail); the jump layer belongs solely to departures and emergency warps.
    igniteBoost() {
      const half = CONFIG.figureSize / 2;
      Figure.pose('boost');
      Trail.burst(
        runtime.figurePosition.x + half, runtime.figurePosition.y + half, CONFIG.boostBurstCount);
    },

    // Set the ship down exactly on the link. Re-measures the anchor fragment and, if the page
    // moved it out of the safe band (a navbox expanding at touchdown shifts the link and
    // everything below it; a doc-edge-clamped camera can't reach targets at the very top or
    // bottom of an article), eases the page back before landing. Returns the one rect every
    // anchored layer — ship, reticle, burst, jump slit — then shares.
    async settleOnLink(link) {
      await Transition.scrollAnchorIntoBand(link);
      const rect = anchorRect(link);
      const target = Figure.targetAtRect(rect);
      Figure.moveTo(target.x, target.y);
      return {rect, target};
    },

    async walkToLink(link) {
      // The cruise already set the ship down on the link; re-snap (in case the page shifted),
      // settle, and charge the jump drive. The link may have been re-hidden DURING the cruise
      // (MediaWiki collapses navboxes seconds after load) — reopen its container first so the
      // touchdown lands on painted content, never on a phantom rect, and settleOnLink then
      // corrects for the shift that reopening it just caused.
      Links.ensureVisible(link);
      const {rect, target} = await Traversal.settleOnLink(link);
      Trail.clearRibbon();                         // drop the cruise plume, keep embers
      LinkFx.spawnReticle(rect);                   // scan→lock onto the target link
      LinkFx.landingBurst(target.slitX, target.slitY);   // double shock-ring at touchdown
      Trail.burst(target.slitX, target.slitY, 16); // scattering touchdown embers
      await sleep(beat(140));
      Figure.pose('grab');                         // charge the jump drive
      await sleep(beat(220));
    },

    // Fallback when the link can't be found in the live DOM: persist the advanced route
    // (and the ship's current screen position, so the next page can drop it out of warp
    // in the same spot), play a degraded "emergency warp" flourish, and navigate straight
    // to the canonical article.
    async jumpByUrl(nextTitle, nextIndex, route) {
      Storage.saveRoute(route, {
        active: true,
        currentIndex: nextIndex,
        jumpAt: Date.now(),
        entry: Traversal.shipEntry(),
      });

      if (!prefersReducedMotion() && dom.figure?.dataset.visible === 'true') {
        const slitX = runtime.figurePosition.x + CONFIG.figureSize / 2;
        const slitY = runtime.figurePosition.y + CONFIG.figureSize / 2;
        Transition.renderEmergencyWarp({slitX, slitY});
        Figure.pose('warp');
        await sleep(beat(260));
        Figure.hide();
        await sleep(beat(60));
      } else {
        await sleep(prefersReducedMotion() ? 0 : beat(300));
      }

      // An abort during the flourish has already re-saved the route as inactive; don't leave.
      Traversal.checkpoint();
      runtime.navigating = true;
      location.assign(`/wiki/${Titles.toUrlTitle(nextTitle)}`);
    },

    // The ship's current viewport position + heading, for cross-page warp continuity.
    // Null when the ship isn't on screen (so the next page just flies in from the edge).
    shipEntry() {
      if (dom.figure?.dataset.visible !== 'true') return null;
      return {
        x: runtime.figurePosition.x,
        y: runtime.figurePosition.y,
        angle: runtime.figureAngle,
      };
    },

    async arrive(route) {
      const flightMs = FlightClock.elapsed();
      const destination = route[route.length - 1];
      Storage.clear();
      setStatus(`Arrived at ${destination} in ${jumpCount(route)}.`);
      Phase.set(PHASES.ARRIVED);
      dom.beginButton.disabled = true;
      runtime.route = route;

      Figure.show();
      Figure.pose('victory');
      const vx = runtime.figurePosition.x + CONFIG.figureSize / 2;
      const vy = runtime.figurePosition.y + CONFIG.figureSize / 2;
      LinkFx.landingBurst(vx, vy);   // celebratory shock-rings at the destination
      Trail.burst(vx, vy, 26);       // and a shower of sparks
      // The console is usable during the finale. If the player types or charts something new, the
      // ship leaves at once and this flight has nothing more to say. The phase alone can't tell:
      // charting the page they are on sets ARRIVED again.
      const here = () => Phase.is(PHASES.ARRIVED) && runtime.route === route;
      const finished = await (prefersReducedMotion() ? Finale.rest(here) : Finale.play(here));
      if (!finished || !here()) return;

      Phase.set(PHASES.IDLE);
      // The destination is reached: clear it so the console reads as ready for the next
      // voyage rather than offering to chart the course just flown (focus is left alone).
      dom.input.value = '';
      runtime.selectedPage = null;
      updateChartGate();
      Recap.show(route, flightMs);
    },

    // ─── Abort ──────────────────────────────────────────────────────────────────
    // The Launch key becomes Abort for the whole flight (syncFlightControls). Aborting keeps
    // the course: the route is re-saved INACTIVE at the current page, so Launch resumes the
    // voyage from here. The player gets immediate feedback (ship gone, status, phase); the
    // flight loop itself unwinds at its next checkpoint or tween frame and then calls
    // settleAbort for a final sweep of anything it drew on the way out.
    abort() {
      if (!inFlight() || runtime.abortRequested) return;
      const route = runtime.route || Storage.load()?.route;
      const here = Array.isArray(route)
        ? Titles.indexInRoute(route, Titles.currentPageTitle())
        : -1;
      // Already on the destination page: the arrival is playing, let it finish.
      if (Array.isArray(route) && here >= route.length - 1) return;

      runtime.abortRequested = true;
      FlightClock.stop();
      if (here !== -1) Storage.saveRoute(route, {active: false, currentIndex: here});
      else Storage.clear();
      Traversal._clearFlightFx();
      Phase.set(here !== -1 ? PHASES.COURSE_READY : PHASES.IDLE);
      // Held disabled until the flight loop has unwound (settleAbort), so a quick re-Launch
      // can't start a second flight while the first is still between awaits.
      dom.beginButton.disabled = true;
      setStatus(here !== -1
        ? 'Flight aborted. Course held; press Launch to resume from here.'
        : 'Flight aborted.');

      // Past the link click there is no loop left to unwind: cancel the page load ourselves.
      if (runtime.navigating) {
        runtime.navigating = false;
        window.stop();
        Traversal.settleAbort();
      }
    },

    // Throw out of the flight loop once the player has aborted. Placed after every await that
    // is not a tween (tweens reject on their own, in animate) and before every save-and-navigate.
    checkpoint() {
      if (runtime.abortRequested) throw new FlightAbandoned();
    },

    // Called by the flight's owner (beginWalk or resume) once an aborted flight has unwound.
    settleAbort() {
      Traversal._clearFlightFx();
      dom.beginButton.disabled = !Phase.is(PHASES.COURSE_READY);
    },

    // Idempotent: returns every flight layer to its resting state.
    _clearFlightFx() {
      LinkFx.clearReticle();
      LaunchSequence.hideDigit();
      Figure.hide();
      Trail.clear();
      JumpCover.hide();
      Transition.clearVeil();
      if (dom.ripLayer) {
        dom.ripLayer.dataset.open = 'false';
        dom.ripLayer.replaceChildren();
      }
      if (dom.panel) {
        delete dom.panel.dataset.launch;
        delete dom.panel.dataset.jumping;
      }
      if (dom.figure) delete dom.figure.dataset.thrust;
      if (dom.root) delete dom.root.dataset.shake;
      JourneyPortal.deactivate();
    },
  };

  // ─── Links ───────────────────────────────────────────────────────────────────

  const Links = {
    // `aliases` (optional) is a list of titles known to redirect to `title` — see
    // Routing.fetchRedirectAliases — so a live page linking via a redirect alias still matches.
    locate(title, aliases = []) {
      return Links.pickFrom(Links.candidates(title, aliases));
    },

    // Choose the anchor the ship should fly to from an already-scanned candidate list —
    // callers that need the candidate list anyway (for diagnostics) scan once and pick here.
    // Candidates are {link, rect} entries (see candidates()); returns the bare link.
    pickFrom(candidates) {
      if (!candidates.length) return null;

      const best = Links.bestVisible(candidates);
      if (best && Links.visibilityScore(best.rect) > 0.7) return best.link;

      const chosen = Links.nearestBelowViewport(candidates) || Links.nearestToViewport(candidates);
      return chosen.link;
    },

    // Returns [{link, rect}] — each candidate's anchor rect is measured exactly once here and
    // every scorer/sorter reads the cached rect (a per-comparison measurement in the sort
    // paths forced repeated layout reads on link-dense pages).
    candidates(title, aliases = []) {
      const root =
        document.querySelector(SELECTORS.articleBody) ||
        document.querySelector(SELECTORS.contentRoot) ||
        document.body;
      // Cheap string filters first (href parse + title match), then the expensive
      // computed-style/rect visibility check only on the few links that matched — a Parsoid
      // article can carry ~2000 internal links and a per-link getComputedStyle scan is slow.
      const entries = [];
      const targets = Links.targetSet(title, aliases);
      for (const link of root.querySelectorAll(SELECTORS.articleLink)) {
        // Parse the href ONCE and thread it through. This runs on every anchor of the page —
        // ~2000 on a Parsoid article — and it used to parse each one twice (here, then again
        // inside matchesTitle via Titles.fromLink), which is a couple of thousand redundant
        // new URL() constructions on the main thread, landing right on top of the arrival
        // animation the scan is deliberately overlapped with.
        const raw = Links.articleTitleFromHref(link);
        if (!raw) continue;
        if (!Links.matchesTitle(link, title, aliases, raw, targets)) continue;
        // Cheapest-first ordering: the ancestor walk only runs on anchors that already matched
        // the target title, not on every link in the document.
        if (link.closest('.mw-editsection, .reference')) continue;
        // The ANCHOR fragment, not the union rect (see anchorRect): on a wrapped link the
        // union spans both lines and the whole column, which skewed every scorer below.
        const rect = anchorRect(link);
        if (!Links.isRendered(link, {rect})) continue;
        entries.push({link, rect});
      }
      return entries;
    },

    // The graph counts ALL namespace-0 links — including those in infoboxes, sidebars,
    // and bottom navboxes — so match against the href title, the link's `title` attribute
    // (catches odd encodings the href parse would miss), and any known redirect aliases of
    // `title` (catches a live page linking via a redirect the graph already resolved through).
    //
    // `targets` (Links.targetSet of the same title + aliases) is the scan's fast path: the scan
    // calls this for every anchor on the page (~2,800 on a long article), and Titles.same
    // re-canonicalized the TARGET title (and each alias) on every one of those calls.
    matchesTitle(link, title, aliases = [], raw = null, targets = null) {
      const linkTitle = raw === null
        ? Titles.fromLink(link)
        : safeDecode(raw).replace(/_/g, ' ');
      if (targets) {
        if (targets.has(Titles.canonical(linkTitle))) return true;
        const attr = link.getAttribute('title');
        return !!attr && targets.has(Titles.canonical(attr));
      }
      if (Titles.same(linkTitle, title)) return true;
      const titleAttr = link.getAttribute('title');
      if (titleAttr && Titles.same(titleAttr, title)) return true;
      if (aliases.length) {
        if (aliases.some((alias) => Titles.same(linkTitle, alias))) return true;
        if (titleAttr && aliases.some((alias) => Titles.same(titleAttr, alias))) return true;
      }
      return false;
    },

    // Canonical forms of a route title and its redirect aliases, computed once per scan.
    targetSet(title, aliases = []) {
      return new Set([title, ...aliases].map((t) => Titles.canonical(t)));
    },

    // The single rendered-visibility test (used by candidates() in loose form and isOnPage
    // in strict form). Allow off-viewport links; only exclude truly hidden elements —
    // excluding hidden ones makes Links.locate return null, which is what triggers reveal.
    //
    // TWO hidden-by-a-collapsed-ancestor shapes exist and both must be caught:
    // - display:none ancestor → the link keeps display:inline but renders a 0×0 box.
    // - `hidden="until-found"` ancestor (how MediaWiki collapses navbox rows for
    //   find-in-page) → content-visibility:hidden, and the link keeps a NONZERO rect while
    //   being unpainted — a phantom the display/visibility/rect checks all miss. Only
    //   checkVisibility() sees through it; without the fix the ship lands in empty space.
    //
    // `strict` is the landing-time semantic: ANY zero dimension means unpaintable. The loose
    // candidate semantic only rejects a fully-collapsed 0×0 box. `rect` may be passed by a
    // caller that already measured it.
    isRendered(link, {strict = false, rect = null} = {}) {
      const box = rect || link.getBoundingClientRect();
      const flat = strict ? (box.width === 0 || box.height === 0)
        : (box.width === 0 && box.height === 0);
      if (flat) return false;
      if (typeof link.checkVisibility === 'function') {
        return link.checkVisibility(
          {contentVisibilityAuto: true, visibilityProperty: true, opacityProperty: true});
      }
      const style = window.getComputedStyle(link);
      return style.display !== 'none' && style.visibility !== 'hidden';
    },

    // The href/namespace test WITHOUT the visibility check — so Links.reveal can find a
    // target that's currently hidden inside a collapsed container.
    //
    // Namespace filtering must be a PREFIX-LIST test, never a blanket "contains a colon":
    // plenty of namespace-0 articles contain colons ("2001: A Space Odyssey", "Star Trek: The
    // Next Generation") and the graph includes them — a colon test silently rejected every
    // anchor to such a title and the flight degraded to a URL-jump with a misleading "link not
    // visible" report. (Candidates are title-matched against a known ns-0 route title anyway,
    // so this filter is only an early-out; it must never over-reject.)
    isArticleLinkHref(link) {
      if (!Links.articleTitleFromHref(link)) return false;
      // Only skip edit-section links and citation-reference superscripts ([1] → #cite_note).
      // Navboxes, sidebars, infoboxes, AND the references list itself are all counted by the
      // graph, so they must stay searchable.
      return !link.closest('.mw-editsection, .reference');
    },

    // The href half of the test, returning the RAW (url-form) title so the caller can reuse it
    // instead of parsing the same href a second time. '' when this isn't a same-wiki ns-0
    // article link.
    articleTitleFromHref(link) {
      const title = Titles.rawFromHref(link.getAttribute('href') || '');
      return !title || Links.NAMESPACE_PREFIX_RE.test(title) ? '' : title;
    },

    // Known MediaWiki namespaces (href form: underscores, possibly "_talk" variants).
    NAMESPACE_PREFIX_RE: new RegExp(
      '^(?:talk|special|wikipedia|wp|project|file|image|media|mediawiki|template|help|' +
        'category|portal|draft|timedtext|module|user)(?:_talk)?:', 'i'),

    // Some target links live inside collapsed navboxes, collapsed infobox rows, <details>, or
    // nav dropdowns — the graph counts them but they're display:none on load, so Links.locate
    // can't see them. Find such a hidden candidate, expand every collapsed container on its
    // ancestor chain until it's on-page, and return it for the ship to land on. Returns null if
    // nothing matches (the caller then falls back to a direct URL jump). Never throws.
    reveal(title, aliases = []) {
      try {
        const root =
          document.querySelector(SELECTORS.articleBody) ||
          document.querySelector(SELECTORS.contentRoot) ||
          document.body;
        const targets = Links.targetSet(title, aliases);
        const matches = [...root.querySelectorAll(SELECTORS.articleLink)]
          .filter((link) => Links.isArticleLinkHref(link))
          .filter((link) => Links.matchesTitle(link, title, aliases, null, targets));
        for (const link of matches) {
          if (Links.ensureVisible(link)) return link;
        }
      } catch (error) {
        console.warn('[Wikinaut] reveal failed', error);
      }
      return null;
    },

    // Make one hidden link visible, preferring the page's own machinery: on a live MediaWiki
    // collapsible (`.mw-made-collapsible`) click the REAL toggle first — the collapsible code
    // restores the rows' `hidden="until-found"` attributes and aria state natively — and only
    // then fall back to attribute/style surgery on the ancestor chain. Also the landing-time
    // guard: navboxes are made collapsible seconds AFTER load, so a link located while
    // visible can be re-hidden mid-flight. Returns whether the link is now truly on-page.
    ensureVisible(link) {
      if (Links.isOnPage(link)) return true;
      if (link.closest('.mw-made-collapsible')) Links.clickCollapsibleToggle(link);
      if (!Links.isOnPage(link)) Links.expandAncestors(link);
      if (!Links.isOnPage(link)) Links.clickCollapsibleToggle(link);
      if (!Links.isOnPage(link)) return false;
      Links.pulseContainer(link);
      return true;
    },

    // Brief highlight pulse on the container that was just expanded, so the reveal reads as an
    // intentional action rather than the page silently shifting under the player.
    pulseContainer(link) {
      if (prefersReducedMotion()) return;
      const container = link.closest('.mw-collapsible, .NavFrame, details, table') || link;
      container.classList.add('wikinaut-reveal-pulse');
      window.setTimeout(() => container.classList.remove('wikinaut-reveal-pulse'), 900);
    },

    // Walk from the link up to the article root, opening anything that hides it: <details>,
    // MediaWiki collapsibles (which drop `mw-collapsed` and set inline display:none on rows /
    // content wrappers), legacy `.collapsed`, and generic inline-hidden / [hidden] ancestors.
    // Clearing display:none only along the link's own chain reveals exactly that link without
    // disturbing unrelated collapsed content.
    expandAncestors(link) {
      let node = link;
      while (node && node !== document.body && node !== document.documentElement) {
        if (node.tagName === 'DETAILS' && !node.open) node.open = true;
        if (node.classList) {
          node.classList.remove('mw-collapsed');
          node.classList.remove('collapsed');
          if (node.classList.contains('vector-dropdown')) node.classList.add('vector-dropdown--active');
        }
        if (node.style && node.style.display === 'none') node.style.display = '';
        if (node.hasAttribute && node.hasAttribute('hidden')) node.removeAttribute('hidden');
        node = node.parentElement;
      }
    },

    // Fallback for JS-driven collapsibles the style reset alone doesn't open: click the nearest
    // MediaWiki collapsible toggle above the link (lets Wikipedia's own handler expand it).
    clickCollapsibleToggle(link) {
      const container = link.closest('.mw-collapsible, .NavFrame');
      if (!container) return;
      const toggle = container.querySelector(
        '.mw-collapsible-toggle, .mw-collapsible-toggle-expanded, .NavToggle, summary');
      if (toggle && typeof toggle.click === 'function') toggle.click();
    },

    // Landing-time check: is the link truly paintable right now?
    isOnPage(link) {
      return Links.isRendered(link, {strict: true});
    },

    // The scorers below all take {link, rect} candidate entries and read the rect captured
    // at scan time — never re-measure inside a sort comparator.
    bestVisible(entries) {
      let best = null;
      let bestScore = -Infinity;
      for (const entry of entries) {
        const score =
          Links.visibilityScore(entry.rect) * 1000 - Links.distanceFromFigure(entry.rect);
        if (score > bestScore) {
          best = entry;
          bestScore = score;
        }
      }
      return best;
    },

    visibilityScore(rect) {
      return viewportOverlap(rect);
    },

    distanceFromFigure(rect) {
      return Math.hypot(
        rect.left + rect.width / 2 - runtime.figurePosition.x,
        rect.top + rect.height / 2 - runtime.figurePosition.y,
      );
    },

    nearestToViewport(entries) {
      const cy = window.innerHeight / 2;
      let best = null;
      let bestD = Infinity;
      for (const entry of entries) {
        const d = Math.abs(entry.rect.top - cy);
        if (d < bestD) {
          best = entry;
          bestD = d;
        }
      }
      return best;
    },

    nearestBelowViewport(entries) {
      const threshold = panelObstacleRect().top;
      let best = null;
      for (const entry of entries) {
        if (entry.rect.top <= threshold - 40) continue;
        if (!best || entry.rect.top < best.rect.top) best = entry;
      }
      return best;
    },
  };

  // ─── Link-anchored FX ────────────────────────────────────────────────────────
  // Reticle lock + landing burst, spawned at the target link's on-screen rect inside
  // the jump layer (which JourneyPortal has reparented above the live page). The
  // hyperspace jump's replaceChildren() naturally clears any lingering reticle.
  const LinkFx = {
    reticleEl: null,

    spawnReticle(rect) {
      LinkFx.clearReticle();
      if (!dom.ripLayer) return;
      dom.ripLayer.dataset.open = 'true';
      const el = document.createElement('div');
      el.className = 'wikinaut-reticle';
      LinkFx.positionReticle(el, rect);
      dom.ripLayer.append(el);
      LinkFx.reticleEl = el;
    },

    positionReticle(el, rect) {
      el.style.left = `${Math.round(rect.left + rect.width / 2)}px`;
      el.style.top = `${Math.round(rect.top + rect.height / 2)}px`;
      el.style.width = `${Math.round(Math.max(rect.width + 22, 46))}px`;
      el.style.height = `${Math.round(Math.max(rect.height + 16, 28))}px`;
    },

    repositionReticle(rect) {
      if (LinkFx.reticleEl) LinkFx.positionReticle(LinkFx.reticleEl, rect);
    },

    clearReticle() {
      if (LinkFx.reticleEl) {
        LinkFx.reticleEl.remove();
        LinkFx.reticleEl = null;
      }
    },

    landingBurst(centerX, centerY) {
      if (!dom.ripLayer || prefersReducedMotion()) return;
      dom.ripLayer.dataset.open = 'true';
      for (const variant of ['', ' secondary']) {
        const burst = document.createElement('div');
        burst.className = `wikinaut-landing-burst${variant}`;
        burst.style.left = `${Math.round(centerX)}px`;
        burst.style.top = `${Math.round(centerY)}px`;
        dom.ripLayer.append(burst);
        window.setTimeout(() => burst.remove(), 900);
      }
    },
  };

  // ─── Transition (hyperspace jump) ──────────────────────────────────────────────

  const Transition = {
    // Pure FX: plays the pre-jump orientation + hyperspace departure and returns the jump
    // anchor (viewport coords of the slit). Does NOT navigate or persist state — the engine
    // (Traversal.resume) does that once this resolves (or its watchdog times it out), so a
    // stalled/rejected animation can never block the actual jump. onJumpStart fires right as
    // the jump visually begins (streaks/flash), so the caller can narrate it at the right beat.
    async tearThrough({link, onJumpStart}) {
      // Make the link unmistakably visible (scroll it into the clear band + fade the panel
      // so it can never block it), then charge and jump to lightspeed.
      await Transition.ensureInView(link);
      Traversal.checkpoint();   // an aborted jump must not draw its field after the sweep

      const anchor = Transition.anchorFromLink(link);
      Figure.faceToward(anchor.slitX);
      Figure.pose('tug');
      await sleep(prefersReducedMotion() ? 0 : beat(140));
      Traversal.checkpoint();

      Object.assign(anchor, Transition.anchorFromLink(link));
      if (onJumpStart) onJumpStart();
      LinkFx.clearReticle();

      if (!prefersReducedMotion()) {
        // Lightspeed: streaks rip outward from the link, the ship snaps onto the jump
        // point, stretches along its heading and vanishes to a point.
        Transition.renderHyperspace(anchor, 'depart');
        Figure.moveTo(anchor.slitX - CONFIG.figureSize / 2, anchor.slitY - CONFIG.figureSize / 2);
        Figure.pose('warp');
        // Ship stretches to a point; must outlast the CSS warp-stretch, which is scaled by
        // the same --wn-tempo factor beat() applies here.
        await sleep(beat(320));
        Traversal.checkpoint();
        Figure.hide();
        // …then hold for the REST of the field. Every departure keyframe above runs
        // calc(jumpDurationMs * --wn-tempo), and this used to return after beat(320+60) —
        // 54% in. @keyframes wikinaut-flash (which both .wikinaut-flash and
        // .wikinaut-warp-core animate) puts its entire white-out at 100% on an ease-in
        // curve, so the departure flash and core bloom never rendered at all and the jump
        // read as the page simply flipping. Arrivals were given exactly this treatment
        // already (see arrive() below); departures had been left behind.
        // NOTE: Traversal._jumpThrough's watchdog races this total — move both together.
        await sleep(beat(CONFIG.jumpDurationMs - 320));
      }

      return anchor;
    },

    // Fade/disable the console (so it can never block the target) and re-lock the reticle.
    //
    // The cruise normally parks the link at the comfort line, so there is usually no scroll to
    // do — an UNCONDITIONAL adjustment here was the old pre-jump jank. But "usually" isn't
    // "always": expanding a collapsed navbox at touchdown pushes the link (and everything
    // below it) down, and a doc-edge-clamped camera can't reach a target near the very top or
    // bottom. Those cases used to open the slit off-screen. So: scroll only when the anchor has
    // genuinely left the safe band, and then only as far as the band.
    async ensureInView(link) {
      if (dom.panel) dom.panel.dataset.jumping = 'true';
      await Transition.scrollAnchorIntoBand(link);
      LinkFx.repositionReticle(anchorRect(link));
    },

    // The vertical band a jump target must sit in: clear of the masthead, clear of the console.
    // Returns the scroll delta needed to bring `centerY` inside it (0 when it already is).
    bandCorrection(centerY) {
      const top = 80;
      const bottom = Math.min(window.innerHeight - 90, panelObstacleRect().top - 24);
      if (bottom <= top) return 0;
      if (centerY < top) return centerY - top;
      if (centerY > bottom) return centerY - bottom;
      return 0;
    },

    // Ease the page (not the ship) until the link's anchor is back inside the band, keeping the
    // ship glued to the anchor throughout so the correction reads as the camera settling rather
    // than the ship drifting. No-op when the anchor is already in band.
    async scrollAnchorIntoBand(link) {
      const startScroll = window.scrollY;
      const maxScroll = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
      const target = clamp(startScroll + Transition.bandCorrection(anchorCenter(link).y), 0, maxScroll);
      const delta = target - startScroll;
      if (Math.abs(delta) < 2) return;
      if (prefersReducedMotion()) {
        window.scrollTo(window.scrollX, target);
      } else {
        await animate(beat(220), (progress) => {
          const eased = progress < 0.5
            ? 2 * progress * progress
            : 1 - ((1 - progress) * (1 - progress) * 2);
          window.scrollTo(window.scrollX, startScroll + delta * eased);
          // ONE measurement per frame, shared by the ship and the reticle. The reticle used
          // to be repositioned only after the loop, so for the whole correction it hung at a
          // stale viewport spot while the link slid out from under it, then snapped.
          const rect = anchorRect(link);
          const settled = Figure.targetAtRect(rect);
          Figure.moveTo(settled.x, settled.y);
          LinkFx.repositionReticle(rect);
        });
      }
      const rect = anchorRect(link);
      const settled = Figure.targetAtRect(rect);
      Figure.moveTo(settled.x, settled.y);
      LinkFx.repositionReticle(rect);
    },

    // Drop the ship out of warp at the saved entry point on a freshly loaded page, so the
    // jump reads as continuous across the navigation.
    async arrive(entry) {
      JourneyPortal.activate();
      runtime.figureAngle = entry.angle || 0;
      // Clamp into THIS page's viewport: the entry point was recorded on the previous page,
      // which may have been a different window size (or the jump may have happened near the
      // bottom edge). Unclamped, the ship dropped out of warp partly or wholly off-screen.
      const x = clamp(entry.x, 8, Math.max(8, window.innerWidth - CONFIG.figureSize - 8));
      const y = clamp(entry.y, 8, Math.max(8, window.innerHeight - CONFIG.figureSize - 8));
      Figure.moveTo(x, y);
      const anchor = {slitX: x + CONFIG.figureSize / 2, slitY: y + CONFIG.figureSize / 2};

      if (prefersReducedMotion()) {
        Figure.show();
        Figure.pose('look');
        return;
      }
      const token = Transition.renderHyperspace(anchor, 'arrive');
      Figure.show();
      Figure.pose('warp-in');
      // The ship drops out of warp first (its own stretch is calc(300ms * tempo)); once it has,
      // resolve, so the cruise pulls away from rest while the field fades behind it rather than
      // after it. The field must still play its FULL calc(jumpDurationMs * tempo): clearing the
      // layer at 0.7 of that killed every arrival animation 30% in and the whole field popped
      // out. So the layer is cleared on a timer at the full length, and only if no newer field
      // (a departure on a very short hop, an emergency warp) has taken the layer since.
      await sleep(beat(CONFIG.jumpDurationMs * 0.7));
      Figure.pose('look');
      window.setTimeout(() => {
        if (Transition._fieldToken !== token) return;
        dom.ripLayer.dataset.open = 'false';
        dom.ripLayer.replaceChildren();
      }, beat(CONFIG.jumpDurationMs * 0.3));
    },

    // Bumped by every field render: a deferred clear only clears the field it was scheduled for.
    _fieldToken: 0,

    // The jump slit sits exactly where the ship sits — Figure.targetAtRect owns that identity,
    // so a viewport-edge clamp can never split the ship from its own hyperspace.
    anchorFromLink(link) {
      const {slitX, slitY} = Figure.targetAtRect(anchorRect(link));
      return {slitX, slitY};
    },

    // Lightspeed field at the slit. mode 'depart' streaks fly outward; 'arrive' streaks
    // collapse inward. Streaks radiate in every direction from the jump point.
    renderHyperspace(anchor, mode = 'depart') {
      Transition._fieldToken += 1;
      dom.ripLayer.replaceChildren();
      dom.ripLayer.dataset.open = 'true';
      dom.ripLayer.style.setProperty('--wn-slit-x', `${Math.round(anchor.slitX)}px`);
      dom.ripLayer.style.setProperty('--wn-slit-y', `${Math.round(anchor.slitY)}px`);

      // Starfield tunnel rushing forward behind the streaks.
      const tunnel = document.createElement('div');
      tunnel.className = 'wikinaut-warp-tunnel';
      tunnel.dataset.mode = mode;

      // Radial star-streaks. Their white→cyan→magenta gradient gives each one its own
      // chromatic separation; a denser field reads as a faster lightspeed rush.
      const warp = document.createElement('div');
      warp.className = 'wikinaut-warp';
      warp.dataset.mode = mode;
      const streakCount = 56;
      for (let i = 0; i < streakCount; i += 1) {
        const streak = document.createElement('div');
        streak.className = 'wikinaut-warp-streak';
        const angle = (360 / streakCount) * i + (Math.random() * 8 - 4);
        // The angle is a custom property, not a `transform` write: the streak keyframe
        // animates transform (scaleX — see styles.js) and would clobber an inline one.
        streak.style.setProperty('--wn-streak-angle', `${angle.toFixed(2)}deg`);
        streak.style.animationDelay = `${Math.random() * 70}ms`;
        warp.append(streak);
      }

      // Expanding motion-blur shock ring, the big flash (with a cyan/magenta chromatic
      // fringe from its ::before/::after), and a white-hot core bloom on top.
      const ring = document.createElement('div');
      ring.className = 'wikinaut-warp-ring';
      ring.dataset.mode = mode;
      const flash = document.createElement('div');
      flash.className = 'wikinaut-flash';
      flash.dataset.mode = mode;
      const core = document.createElement('div');
      core.className = 'wikinaut-warp-core';
      core.dataset.mode = mode;

      dom.ripLayer.append(tunnel, warp, ring, flash, core);

      // The old page ends on the look the next one opens with (JumpCover).
      if (mode === 'depart') {
        Transition.clearVeil();
        const veil = document.createElement('div');
        veil.className = 'wikinaut-jump-veil';
        veil.setAttribute('aria-hidden', 'true');
        dom.root.append(veil);
      }
      return Transition._fieldToken;
    },

    clearVeil() {
      dom.root?.querySelector(':scope > .wikinaut-jump-veil')?.remove();
    },

    // A shorter, amber-tinted warp for the degraded "couldn't find the link, jumping by
    // coordinates" fallback (Traversal.jumpByUrl) — reuses the hyperspace shapes but visually
    // distinct (amber, no chromatic split) so the player can tell a degraded jump from a
    // normal one. Anchored at the ship's current position since there's no link to anchor to.
    renderEmergencyWarp(anchor) {
      Transition._fieldToken += 1;
      dom.ripLayer.replaceChildren();
      dom.ripLayer.dataset.open = 'true';
      dom.ripLayer.style.setProperty('--wn-slit-x', `${Math.round(anchor.slitX)}px`);
      dom.ripLayer.style.setProperty('--wn-slit-y', `${Math.round(anchor.slitY)}px`);

      const ring = document.createElement('div');
      ring.className = 'wikinaut-warp-ring wikinaut-warp-ring-emergency';
      ring.dataset.mode = 'depart';
      const flash = document.createElement('div');
      flash.className = 'wikinaut-flash wikinaut-flash-emergency';
      flash.dataset.mode = 'depart';
      dom.ripLayer.append(ring, flash);
    },
  };

  // ─── Network helpers ─────────────────────────────────────────────────────────

  // Parses JSON text, returning undefined (never throwing) on malformed input — callers decide
  // how to react to an unparsable body.
  function tryParseJson(text) {
    try {
      return JSON.parse(text);
    } catch {
      return undefined;
    }
  }

  async function requestJson(url, options = {}) {
    let text;
    try {
      text = await requestText(url, options);
    } catch (networkErr) {
      // A non-2xx response may still carry a JSON error body (e.g. our own backend's /paths
      // 400s: {"error": "...", "code": "page-not-found"}) — prefer that player-facing message
      // over the generic "Request failed (NNN)" if one is present.
      if (networkErr.body) {
        const parsed = tryParseJson(networkErr.body);
        if (parsed?.error) {
          const err = new Error(
            typeof parsed.error === 'string' ? parsed.error : JSON.stringify(parsed.error));
          err.code = parsed.code ? `backend/${parsed.code}` : undefined;
          err.status = networkErr.status;
          throw err;
        }
      }
      throw networkErr;
    }

    const data = tryParseJson(text);
    if (data === undefined) {
      const err = new Error(
        'The navigation backend sent back something unreadable. Try again in a moment.');
      err.code = 'wn/backend-bad-response';
      throw err;
    }
    if (data?.error) {
      // MediaWiki errors are objects ({code, info}); surface a readable message.
      const mwErr = data.error;
      const err = new Error(
        mwErr.info || mwErr.code || (typeof mwErr === 'string' ? mwErr : JSON.stringify(mwErr)));
      err.code = data.code ? `backend/${data.code}` : undefined;
      throw err;
    }
    return data;
  }

  function requestText(url, options = {}) {
    if (typeof GM_xmlhttpRequest === 'function') {
      return new Promise((resolve, reject) => {
        GM_xmlhttpRequest({
          method: options.method || 'GET',
          url,
          headers: options.headers || {},
          data: options.body,
          responseType: 'text',
          timeout: 30000,
          onload(response) {
            if (response.status >= 200 && response.status < 300) {
              resolve(response.responseText);
            } else {
              const err = new Error(`Request failed (${response.status})`);
              err.status = response.status;
              err.body = response.responseText;
              reject(err);
            }
          },
          ontimeout() {
            reject(Object.assign(new Error('Request timed out.'), {code: 'wn/backend-timeout'}));
          },
          onerror() {
            reject(Object.assign(new Error('Network request failed.'), {code: 'wn/backend-unreachable'}));
          },
        });
      });
    }

    return fetch(url, options).then(async (response) => {
      const text = await response.text();
      if (!response.ok) {
        const err = new Error(`Request failed (${response.status})`);
        err.status = response.status;
        err.body = text;
        throw err;
      }
      return text;
    });
  }

  // ─── Geometry ────────────────────────────────────────────────────────────────

  // THE rect the ship should aim at — never call getBoundingClientRect() on a link directly.
  //
  // An <a> that wraps across two lines has TWO layout fragments, and getBoundingClientRect()
  // returns their UNION: a box spanning both lines and (because the second fragment starts at
  // the column margin) usually the full column width. Its center sits between the lines, over
  // unrelated text — which is exactly why the ship flew to "a region around the link" and tore
  // the jump slit open in blank space. The bug is deterministic, not a timing race: every
  // wrapped link hits it.
  //
  // getClientRects() exposes the fragments individually. Pick the substantial one — largest
  // area, boosted if it's on screen, tie-broken by proximity to the ship — and fly to that.
  function anchorRect(el) {
    let rects = [];
    try {
      rects = [...el.getClientRects()].filter((r) => r.width > 0 && r.height > 0);
    } catch {
      rects = [];
    }
    // No fragments at all (detached, or display:contents): the union is all there is.
    if (!rects.length) return el.getBoundingClientRect();
    if (rects.length === 1) return rects[0];

    let best = rects[0];
    let bestScore = -Infinity;
    for (const rect of rects) {
      const dist = Math.hypot(
        rect.left + rect.width / 2 - runtime.figurePosition.x,
        rect.top + rect.height / 2 - runtime.figurePosition.y);
      // Area is the primary signal (the bulk of the link text, not a two-character orphan);
      // an on-screen fragment gets up to a 1.5x boost; distance only breaks ties.
      const score =
        rect.width * rect.height * (1 + viewportOverlap(rect) * 0.5) - dist * 0.02;
      if (score > bestScore) {
        best = rect;
        bestScore = score;
      }
    }
    return best;
  }

  // Fraction of `rect` currently inside the viewport: 0 fully off-screen, 1 fully visible.
  function viewportOverlap(rect) {
    const visW = Math.max(0, Math.min(rect.right, window.innerWidth) - Math.max(rect.left, 0));
    const visH = Math.max(0, Math.min(rect.bottom, window.innerHeight) - Math.max(rect.top, 0));
    return (visW * visH) / Math.max(rect.width * rect.height, 1);
  }

  // Viewport-space center of an element's anchor fragment — the one point every layer
  // (ship, reticle, landing burst, jump slit) must agree on.
  function anchorCenter(el) {
    const rect = anchorRect(el);
    return {x: rect.left + rect.width / 2, y: rect.top + rect.height / 2};
  }

  // ─── Animation helpers ───────────────────────────────────────────────────────

  // Tween driver on the shared FxLoop: concurrent animations (a cruise + the trail canvas)
  // ride one rAF chain instead of racing separate ones. Every caller is part of a flight, so
  // the tween rejects with FlightAbandoned once the player aborts. A throwing onFrame REJECTS the
  // promise — if it merely unsubscribed (FxLoop's default for a bad subscriber), the caller's
  // await would strand forever and the engine's error handling (stall + retry) never engage.
  //
  // onFrame receives the FRAME TIMESTAMP as well as the progress, and anything a frame stamps
  // must use it rather than calling performance.now() again. The trail used to stamp its
  // points with a fresh performance.now() inside the callback and then age them against this
  // rAF `now`, which is EARLIER — so the freshest point had a negative age every frame and the
  // head of the plume was over-driven in proportion to how long the frame took to run.
  // `start` is seeded from the first frame, not from call time, so a tween that begins on a
  // busy frame doesn't silently skip its opening.
  function animate(duration, onFrame) {
    return new Promise((resolve, reject) => {
      let start = null;
      FxLoop.add(function tick(now) {
        let progress;
        try {
          // An aborted flight stops driving the page on the very next frame, whichever tween
          // is live — cruise, launch climb, or the pre-jump camera settle.
          if (runtime.abortRequested) throw new FlightAbandoned();
          if (start === null) start = now;
          progress = clamp((now - start) / duration, 0, 1);
          onFrame(progress, now);
        } catch (error) {
          reject(error);
          return false;
        }
        if (progress < 1) return true;
        resolve();
        return false;
      });
    });
  }

  // Wait for the page to stop dropping frames: resolves after `count` consecutive frames under
  // `maxFrameMs`, or at `limitMs` regardless. The limit bounds the machine's work, not a cinematic
  // hold, so it does not go through beat().
  function steadyFrames({count = 5, maxFrameMs = 50, limitMs = 900} = {}) {
    return new Promise((resolve, reject) => {
      let start = null;
      let last = null;
      let run = 0;
      FxLoop.add((now) => {
        if (runtime.abortRequested) {
          reject(new FlightAbandoned());
          return false;
        }
        if (start === null) start = now;
        else run = now - last < maxFrameMs ? run + 1 : 0;
        last = now;
        if (run < count && now - start < limitMs) return true;
        resolve();
        return false;
      });
    });
  }

  // Wall-clock beat, scaled by the flight-speed setting. EVERY fixed cinematic hold in a flight
  // goes through this, so the whole tempo follows the slider and not just the cruise: ~1.5s of
  // fixed holds run per page (warp-in, touchdown, departure), which swamped the cruise on short
  // hops and made the setting read as inert.
  function beat(ms) {
    return Math.round(ms * Settings.tempo());
  }

  function sleep(ms) {
    return new Promise((resolve) => window.setTimeout(resolve, ms));
  }

  function prefersReducedMotion() {
    try {
      return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    } catch {
      return false;
    }
  }

  function lerp(start, end, progress) {
    return start + (end - start) * progress;
  }

  function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
  }

  // clamp() with rounded corners: a quadratic blend over +/- `knee` around each limit, so the
  // output's slope runs 0 -> 1 continuously instead of switching on in one step. It meets the hard
  // clamp exactly outside the knees and never leaves [min, max].
  function softClamp(value, min, max, knee) {
    const k = Math.min(knee, (max - min) / 2);
    if (k <= 0) return clamp(value, min, max);
    const rise = (x) => (x <= -k ? 0 : x >= k ? x : ((x + k) * (x + k)) / (4 * k));
    return value < (min + max) / 2 ? min + rise(value - min) : max - rise(max - value);
  }

  function easeInCubic(value) {
    return value * value * value;
  }

  function easeInOutCubic(value) {
    return value < 0.5 ? 4 * value * value * value : 1 - Math.pow(-2 * value + 2, 3) / 2;
  }

  // Cubic bézier on one axis: p0 → (controls) p1, p2 → p3.
  function cubicBezier(t, p0, p1, p2, p3) {
    const inv = 1 - t;
    return inv * inv * inv * p0 + 3 * inv * inv * t * p1 + 3 * inv * t * t * p2 + t * t * t * p3;
  }

  // First derivative of the cubic — the flight uses it as the true tangent for the ship's
  // heading (no frame-delta approximation).
  function cubicBezierDerivative(t, p0, p1, p2, p3) {
    const inv = 1 - t;
    return 3 * inv * inv * (p1 - p0) + 6 * inv * t * (p2 - p1) + 3 * t * t * (p3 - p2);
  }

  // Shortest-arc interpolation between two headings in degrees (never swings the long way
  // around), for easing the nose onto a new curve without a snap.
  function lerpAngle(fromDeg, toDeg, t) {
    const diff = ((toDeg - fromDeg + 540) % 360) - 180;
    return fromDeg + diff * t;
  }

  // One graceful banking curve from `start` to `end` (document coords), departing along
  // `headingDeg`. Both control points are constrained to a single side of the chord, which
  // for a cubic guarantees the curvature never changes sign — exactly one banking turn,
  // never an S-curve. The bank side falls out of the geometry: whichever side of the chord
  // the ship's current heading already deviates toward.
  function buildFlightPath(start, end, headingDeg) {
    const chordX = end.x - start.x;
    const chordY = end.y - start.y;
    const span = Math.hypot(chordX, chordY);
    if (span < 1) {
      return {p0: {...start}, p1: {...start}, p2: {...end}, p3: {...end}};
    }
    const ux = chordX / span;
    const uy = chordY / span;
    const rad = (headingDeg * Math.PI) / 180;
    const hx = Math.cos(rad);
    const hy = Math.sin(rad);
    const cross = ux * hy - uy * hx;   // signed side of the chord the heading deviates toward
    const dot = ux * hx + uy * hy;
    const handle = Math.min(span * 0.35, 260);

    // Heading nearly parallel to the chord → essentially straight. Heading pointing sharply
    // backwards → honoring it would demand a loop a single bend can't express; fly straight
    // and let the caller's angle ease-in absorb the turn.
    if (Math.abs(Math.atan2(cross, dot)) < Math.PI / 22.5 || dot < -0.2) {
      return {
        p0: {...start},
        p1: {x: start.x + chordX / 3, y: start.y + chordY / 3},
        p2: {x: start.x + (2 * chordX) / 3, y: start.y + (2 * chordY) / 3},
        p3: {...end},
      };
    }

    const side = cross >= 0 ? 1 : -1;
    // Depart along the current heading (P1 lands on the bank side by construction)…
    const p1 = {x: start.x + hx * handle, y: start.y + hy * handle};
    // …and arrive along the chord tilted a few degrees, phased so P2 lands on the SAME side.
    const theta = (-side * 18 * Math.PI) / 180;
    const ax = ux * Math.cos(theta) - uy * Math.sin(theta);
    const ay = ux * Math.sin(theta) + uy * Math.cos(theta);
    const p2 = {x: end.x - ax * handle, y: end.y - ay * handle};

    // Belt-and-braces: if an extreme heading still left the pair straddling the chord,
    // reflect P2 across it (preserves the arrival distance, restores the single-side rule).
    const sideOf = (p) => chordX * (p.y - start.y) - chordY * (p.x - start.x);
    if (sideOf(p1) * sideOf(p2) < 0) {
      const t = ((p2.x - start.x) * chordX + (p2.y - start.y) * chordY) / (span * span);
      const footX = start.x + chordX * t;
      const footY = start.y + chordY * t;
      p2.x = 2 * footX - p2.x;
      p2.y = 2 * footY - p2.y;
    }
    return {p0: {...start}, p1, p2, p3: {...end}};
  }

  // Arc-length lookup for a cubic: maps distance-traveled → curve parameter t, so the ship
  // moves at constant speed no matter how unevenly t maps to distance along the curve.
  function buildArcLengthLut(p0, p1, p2, p3, samples = 96) {
    const ts = [0];
    const ds = [0];
    let total = 0;
    let prevX = p0.x;
    let prevY = p0.y;
    for (let i = 1; i <= samples; i += 1) {
      const t = i / samples;
      const x = cubicBezier(t, p0.x, p1.x, p2.x, p3.x);
      const y = cubicBezier(t, p0.y, p1.y, p2.y, p3.y);
      total += Math.hypot(x - prevX, y - prevY);
      ts.push(t);
      ds.push(total);
      prevX = x;
      prevY = y;
    }
    return {
      total,
      tForDistance(dist) {
        const d = clamp(dist, 0, total);
        let lo = 0;
        let hi = ds.length - 1;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (ds[mid] < d) lo = mid + 1;
          else hi = mid;
        }
        if (lo === 0) return 0;
        const seg = ds[lo] - ds[lo - 1] || 1;
        return ts[lo - 1] + (ts[lo] - ts[lo - 1]) * ((d - ds[lo - 1]) / seg);
      },
    };
  }

  // Smoothstep: 0→1 with zero slope at both ends.
  function smoothstep(value) {
    const x = clamp(value, 0, 1);
    return x * x * (3 - 2 * x);
  }

  // ─── Hop pacing ───────────────────────────────────────────────────────────────
  // Every hop is a chain of SMOOTHSTEP VELOCITY SEGMENTS: over a segment of T ms the speed moves
  // from v0 to v1 as v0 + (v1 - v0) * smoothstep(t / T). Two properties make this the right
  // primitive. Acceleration is continuous (zero at every segment boundary), so there is no kink
  // where a ramp meets the cruise, the kind of seam the eye reads as the ship "changing gear".
  // And the mean speed over a segment is still exactly (v0 + v1) / 2, so planning a hop stays
  // linear arithmetic. Velocities are px per ms throughout.
  function segmentLength(seg) {
    return ((seg.v0 + seg.v1) / 2) * seg.T;
  }

  // Distance covered `ms` into one segment: the integral of the smoothstep velocity.
  function segmentDistanceAt(seg, ms) {
    if (seg.T <= 0) return 0;
    const tau = clamp(ms / seg.T, 0, 1);
    return seg.T * (seg.v0 * tau + (seg.v1 - seg.v0) * (tau * tau * tau - (tau * tau * tau * tau) / 2));
  }

  // Segments → {duration, distanceAt(ms)}. The final distance is pinned to `distance`, so
  // float residue can never leave the ship a hair short of (or past) the link.
  function velocityProfile(segments, distance) {
    const live = segments.filter((seg) => seg.T > 0);
    const starts = [];
    let t = 0;
    let d = 0;
    for (const seg of live) {
      starts.push({t, d});
      t += seg.T;
      d += segmentLength(seg);
    }
    const duration = t;
    return {
      duration,
      distanceAt(ms) {
        if (!live.length || ms >= duration) return distance;
        if (ms <= 0) return 0;
        let i = live.length - 1;
        while (i > 0 && starts[i].t > ms) i -= 1;
        return Math.min(distance, starts[i].d + segmentDistanceAt(live[i], ms - starts[i].t));
      },
    };
  }

  // Plan one hop as a time → distance-along-the-curve mapping. The cruise asks one question per
  // frame: how far along am I at this many ms?
  //
  // ONE continuous rule from the shortest hop to the longest, and duration always grows with
  // distance. The previous planner had a cliff: hops up to a threshold flew flat at the slider
  // speed, and one pixel past it the ship lit a minimum-1.5s burn from rest, surged to 3.5x,
  // crawled 9s at 1x, and finished SOONER than the shorter hop. Long hops peaked at 21x the
  // slider (86x on the slowest setting), which is the "inconsistent speed" players saw, and
  // scrolled the page so fast that raster and lazy images could not keep up.
  //
  // The profile, every leg a smoothstep velocity segment:
  //   ramp-up 0 → v · burn-up v → vb · hold vb · burn-down vb → v · approach at v · ramp-down v → 0
  // - A hop shorter than the two ramps shrinks both by one factor and tops out below v, as before.
  // - Up to the cruise window (v x cruiseWindowMs) the ship flies flat at EXACTLY the slider
  //   speed: no burn, vb = v.
  // - Longer hops burn. vb is chosen so the hop's duration grows only logarithmically past the
  //   window (burnLogFactor), capped at burnMaxSpeedFactor x v (never below burnMinTopSpeed,
  //   so the slowest settings still cross a long article in seconds). Each burn ramp lasts
  //   burnRampMs x sqrt(fraction of the full speed range it swings). A ramp time LINEAR in the
  //   swing (a fixed-thrust drive) squeezed small burns into a few frames: just past the window, a
  //   738 → 550 px/s slow-down took 51ms, a visible lurch. Under the square root even a small burn
  //   eases over a few hundred ms. At vb = v the hold and the approach are both at v and merge into
  //   one flat cruise, so there is no seam at the threshold.
  // - Every burn hands back to the slider speed for a final approach (approachMs), so the player
  //   always watches the touchdown at their chosen pace.
  //
  // `rampUpMs`/`rampDownMs` are the caller's beat()-scaled launch and touchdown ramps.
  function planHop(distance, speed, rampUpMs = 900, rampDownMs = 700) {
    const d = Math.max(distance, 0);
    const v = Math.max(speed, 1) / 1000;
    const rampDist = (v * (rampUpMs + rampDownMs)) / 2;

    if (d <= rampDist) {
      // Too short to reach cruise: shrink both ramps by one factor so the ship accelerates at
      // the standard rate and simply tops out lower (peak = s * v).
      const s = Math.sqrt(d / Math.max(rampDist, 1e-6));
      let up = rampUpMs * s;
      let down = rampDownMs * s;
      let peak = v * s;
      const span = up + down;
      if (span < CONFIG.minCruiseDurationMs) {
        // Degenerate hop (the link is under the ship): stretch to the floor, same distance.
        up = (CONFIG.minCruiseDurationMs * rampUpMs) / (rampUpMs + rampDownMs);
        down = CONFIG.minCruiseDurationMs - up;
        peak = (2 * d) / CONFIG.minCruiseDurationMs;
      }
      const profile = velocityProfile([{T: up, v0: 0, v1: peak}, {T: down, v0: peak, v1: 0}], d);
      return {...profile, turnMs: up, burnStartMs: 0, burnEndMs: 0, peakSpeed: peak * 1000};
    }

    const windowPx = Math.max(v * CONFIG.cruiseWindowMs, CONFIG.minCruiseWindowPx);
    const threshold = rampDist + windowPx;
    if (d <= threshold) {
      const profile = velocityProfile([
        {T: rampUpMs, v0: 0, v1: v},
        {T: (d - rampDist) / v, v0: v, v1: v},
        {T: rampDownMs, v0: v, v1: 0},
      ], d);
      return {...profile, turnMs: rampUpMs, burnStartMs: 0, burnEndMs: 0, peakSpeed: v * 1000};
    }

    // Burn. Everything not spent on the two ramps and the final approach is the burn block.
    const approachPx = Math.min(v * CONFIG.approachMs, windowPx);
    const vmax = Math.max(v * CONFIG.burnMaxSpeedFactor, CONFIG.burnMinTopSpeed / 1000);
    const rampMs = (vb) => CONFIG.burnRampMs * Math.sqrt(Math.max(0, vb - v) / (vmax - v));
    const blockPx = d - rampDist - approachPx;
    const holdPx = (vb) => blockPx - (v + vb) * rampMs(vb);   // both burn ramps' distance
    const durationAt = (vb) =>
      rampUpMs + rampDownMs + approachPx / v + 2 * rampMs(vb) + holdPx(vb) / vb;
    const target = rampUpMs + rampDownMs + windowPx / v +
      CONFIG.cruiseWindowMs * CONFIG.burnLogFactor * Math.log(1 + (d - threshold) / windowPx);

    // The fastest vb whose ramps still fit the block (hold >= 0). The hold shrinks as vb grows,
    // and on [v, that] the duration strictly decreases in vb (d/dvb = -rampMs/(2vb) - hold/vb²),
    // so both bisections are well posed.
    let hi = vmax;
    if (holdPx(hi) < 0) {
      let lo = v;
      for (let i = 0; i < 48; i += 1) {
        const mid = (lo + hi) / 2;
        if (holdPx(mid) < 0) hi = mid;
        else lo = mid;
      }
      hi = lo;
    }
    let vb = hi;
    if (durationAt(hi) < target) {
      let lo = v;
      for (let i = 0; i < 48; i += 1) {
        const mid = (lo + hi) / 2;
        if (durationAt(mid) > target) lo = mid;
        else hi = mid;
      }
      vb = hi;
    }

    const burnMs = rampMs(vb);
    const holdMs = Math.max(0, holdPx(vb)) / vb;
    const profile = velocityProfile([
      {T: rampUpMs, v0: 0, v1: v},
      {T: burnMs, v0: v, v1: vb},
      {T: holdMs, v0: vb, v1: vb},
      {T: burnMs, v0: vb, v1: v},
      {T: approachPx / v, v0: v, v1: v},
      {T: rampDownMs, v0: v, v1: 0},
    ], d);
    return {
      ...profile,
      turnMs: rampUpMs,
      burnStartMs: rampUpMs,
      burnEndMs: rampUpMs + 2 * burnMs + holdMs,
      peakSpeed: vb * 1000,
    };
  }

  function hexToRgb(hex) {
    const clean = String(hex || '').replace('#', '');
    const full = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean;
    return {
      r: parseInt(full.slice(0, 2), 16) || 0,
      g: parseInt(full.slice(2, 4), 16) || 0,
      b: parseInt(full.slice(4, 6), 16) || 0,
    };
  }

  function rgbToHex({r, g, b}) {
    const c = (v) => Math.round(clamp(v, 0, 255)).toString(16).padStart(2, '0');
    return `#${c(r)}${c(g)}${c(b)}`;
  }

  // Per-channel lerp between two hex colors; t=0 → hexA, t=1 → hexB.
  function mixHex(hexA, hexB, t) {
    const a = hexToRgb(hexA);
    const b = hexToRgb(hexB);
    return rgbToHex({
      r: lerp(a.r, b.r, t),
      g: lerp(a.g, b.g, t),
      b: lerp(a.b, b.b, t),
    });
  }

  // WCAG relative luminance (0 = black, 1 = white).
  function relativeLuminance(hex) {
    const lin = (v) => {
      const c = v / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    };
    const {r, g, b} = hexToRgb(hex);
    return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  }

  // Lift a color toward white until it clears a luminance floor, so a near-black pick can
  // never render the console/ship unreadable on the dark fascia. Bounded iterations: even
  // pure black clears 0.15 well within eight 15% white mixes.
  function ensureReadable(hex, minLum = 0.15) {
    let out = hex;
    for (let i = 0; i < 8 && relativeLuminance(out) < minLum; i += 1) {
      out = mixHex(out, '#FFFFFF', 0.15);
    }
    return out;
  }

  // The reverse, for color drawn straight onto a light article: darken toward black until it stands
  // out from white at 3:1.
  function ensureOnLight(hex, maxLum = 0.3) {
    let out = hex;
    for (let i = 0; i < 12 && relativeLuminance(out) > maxLum; i += 1) {
      out = mixHex(out, '#000000', 0.1);
    }
    return out;
  }

  // Whether the article is in Wikipedia's dark theme. Same rule as JUMP_VEIL_CSS: the skin's own
  // class decides, and the system color scheme counts only when the skin says to follow it.
  const systemDark = window.matchMedia('(prefers-color-scheme: dark)');
  function pageIsDark() {
    const skin = document.documentElement.classList;
    return skin.contains('skin-theme-clientpref-night') ||
      (skin.contains('skin-theme-clientpref-os') && systemDark.matches);
  }

  // rgba() string from an arbitrary hex — like paletteRgba, for SVG presentation
  // attributes where var() can't resolve, but fed by the player's color.
  function rgbaFromHex(hex, alpha) {
    return `rgba(${paletteChannels(hex)},${alpha})`;
  }

  // The full derived colorway from the player's ONE color setting: console accent family,
  // hyperspace streaks, and the trail ramp endpoints all come from this single base, so
  // every glow on screen agrees. Plain white/black mixes reproduce the hand-tuned gold
  // family within a few RGB points for the default accent and generalize to any hue.
  function deriveColorway(rawHex) {
    // Round-tripped so a malformed stored value can only ever become a #rrggbb: these colors are
    // interpolated into markup and stylesheets.
    const base = ensureReadable(rgbToHex(hexToRgb(rawHex)), 0.15);
    return {
      base,
      hot: mixHex(base, '#FFFFFF', 0.65),      // white-hot centers (≈ stock accentHot)
      glow: mixHex(base, '#FFFFFF', 0.40),     // phosphor readouts (≈ stock accentGlow)
      deep: mixHex(base, '#000000', 0.20),     // launch-key shadow stop (≈ stock accentDeep)
      streakA: mixHex(base, '#FFFFFF', 0.45),  // hyperspace streaks: pale…
      streakB: mixHex(base, '#000000', 0.25),  // …and deep
      onLight: ensureOnLight(base),            // the same color where it must show on white
      trailCore: mixHex(base, '#FFFFFF', 0.40),
      trailTail: mixHex(mixHex(base, '#808080', 0.30), '#000000', 0.30), // desaturated ember
      // Console body text. These carry most of the panel's lettering, so they are mixed
      // far enough toward white/grey to stay legible on the dark fascia at any hue while
      // still reading as the player's color rather than a fixed ivory/blue-grey.
      parchment: mixHex(base, '#FFFFFF', 0.80),  // engraved labels + atlas chart lettering
      dimWhite: mixHex(mixHex(base, '#FFFFFF', 0.55), '#808080', 0.35),  // secondary text
      // Engraved text ON the accent-filled LAUNCH cap. Dark rather than light because the
      // cap's middle gradient stop (where the lettering sits) is the base color itself.
      // Worst case is a dark saturated pick, which ensureReadable floors at 0.15 luminance
      // and so caps contrast near 4:1 — still clear of WCAG AA for this 700-weight key.
      ink: mixHex(base, '#000000', 0.88),
    };
  }

  function safeDecode(value) {
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }

  // Escape dynamic (backend-supplied) titles before interpolating them into SVG/HTML
  // markup so a page title can never inject elements or break out of a text node.
  function escapeXml(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // "41 s", "1 min 12 s", "2 min"
  function formatFlightTime(ms) {
    const total = Math.max(1, Math.round(ms / 1000));
    const minutes = Math.floor(total / 60);
    const seconds = total % 60;
    if (!minutes) return `${seconds} s`;
    return seconds ? `${minutes} min ${seconds} s` : `${minutes} min`;
  }

  // ─── Deterministic noise ─────────────────────────────────────────────────────
  // Seeds for anything that must LOOK scattered but be byte-identical on every render: the
  // star chart's node placement and its fixed-star field. A chart is re-inked whenever the
  // pager moves, the ship advances a hop, or the page reloads mid-flight — so "scattered"
  // here can never mean Math.random(), or the stars would crawl.

  // FNV-1a, 32-bit.
  function hashString(value) {
    const text = String(value);
    let h = 0x811c9dc5;
    for (let i = 0; i < text.length; i += 1) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return h >>> 0;
  }

  // Deterministic [0,1) from a seed plus any number of salts — a channel name, a column
  // index, a page title. Salting (rather than advancing a stateful PRNG) is what keeps a
  // node's offset a pure function of (chart, column, title): the same page shared by three
  // routes resolves to ONE coordinate regardless of the order the routes are walked in.
  function seededUnit(seed, ...salts) {
    let h = seed >>> 0;
    for (const salt of salts) {
      h = (h ^ hashString(salt)) >>> 0;
      h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d) >>> 0;
      h = Math.imul(h ^ (h >>> 12), 0x297a2d39) >>> 0;
    }
    h = (h ^ (h >>> 16)) >>> 0;
    return h / 4294967296;
  }

  // The same, mapped to [-1,1) — the usual form for an offset.
  function seededSigned(seed, ...salts) {
    return seededUnit(seed, ...salts) * 2 - 1;
  }

  // ─── Init ────────────────────────────────────────────────────────────────────

  function init() {
    Settings.load();
    Console.load();
    injectStyles();
    createRoot();
    JumpCover.dropAbort();
    // A flight resuming here holds the console open from the first paint.
    if (Storage.load()?.active) Console.open({remember: false});
    reserveScrollRoom();
    StarMap.observe();
    Phase.set(PHASES.IDLE);
    bindEvents();
    Trail.init();
    Settings.applyToDom();
    syncSettingsUI();

    // The ship stays hidden until a launch (or a warp-arrival on a resumed page).
    Figure.hide();

    JourneyPortal.deactivate();
    dom.ripLayer.dataset.open = 'false';
    dom.ripLayer.replaceChildren();

    // Fetch graph freshness non-blocking; the backend /ok may not return a build date.
    Routing.fetchGraphMeta().then(setFreshness).catch(() => {});

    const state = Storage.load();
    if (state?.route?.length) {
      runtime.route = state.route;
      runtime.flight = FlightClock.elapsed(state.flight) === null ? null : state.flight;
      // Restore the full route set on EVERY load, mid-flight included: the cycler needs it
      // pre-launch, and the star chart's identity layout needs it throughout the journey (the
      // pager itself stays gated to the course-ready phase, in cycleRoute and in CSS).
      if (Array.isArray(state.routes) && state.routes.length > 1) {
        runtime.routes = state.routes;
        runtime.routeIndex = Number.isInteger(state.routeIndex) ? state.routeIndex : 0;
        runtime.routesTotal = Number.isInteger(state.routesTotal) ? state.routesTotal : 0;
      }
      dom.input.value = state.targetTitle || state.route[state.route.length - 1] || '';
      // A saved course counts as a locked destination so Chart stays usable on reload.
      runtime.selectedPage = dom.input.value || null;
      if (state.active) dom.panel.dataset.resuming = 'true';  // chart opens without its unfold
      renderRoute(state.route, {
        currentIndex: state.currentIndex || 0,
        animate: state.active && state.entry ? 'leg' : 'none',
      });
      updateRouteCycle();
      if (state.active) {
        setStatus('Resuming course — picking up where the ship left off…');
        // Start after the first paint only: two frames, not a fixed 150ms wait on every page of
        // the journey. The navbox-collapse race is handled by the ensureVisible guards at flight
        // start and touchdown, not by a delay here.
        requestAnimationFrame(() => requestAnimationFrame(() => {
          delete dom.panel.dataset.resuming;
          Traversal.resume();
        }));
      } else {
        // The route choice belongs to the course's first page; partway along, say only that
        // the course is held.
        setStatus(state.currentIndex > 0
          ? 'Saved course ready. Press Launch when ready.'
          : courseStatus('Course locked', state.route, runtime.routes, runtime.routesTotal));
        dom.beginButton.disabled = state.route.length < 2;
        if (state.route.length >= 2) Phase.set(PHASES.COURSE_READY);
      }
    }

    // Anything but a flight about to resume leaves the page uncovered.
    if (!state?.active || !state.route?.length) JumpCover.hide();

    updateChartGate();
  }

  // Runs at document-start, long before the DOM is ready: if this page is the far side of a jump
  // made moments ago, cover it until the flight can pick up. Every other page load draws nothing.
  function coverArrival() {
    // Injected late, the article is already on screen: a cover now would blink over it.
    if (document.readyState !== 'loading') return;
    const state = Storage.load();
    const age = Date.now() - state?.jumpAt;
    if (!state?.active || !(age >= 0 && age < CONFIG.coverMaxAgeMs) || prefersReducedMotion()) return;
    Settings.load();
    const half = CONFIG.figureSize / 2;
    JumpCover.show({
      x: state.entry ? state.entry.x + half : window.innerWidth / 2,
      y: state.entry ? state.entry.y + half : window.innerHeight * 0.4,
      onAbort: () => {
        // Hold the course here; init() then offers it like any other saved one.
        Storage.save({
          ...state,
          active: false,
          entry: undefined,
          jumpAt: undefined,
          flight: FlightClock.stopped(state.flight) ?? undefined,
        });
        JumpCover.hide();
      },
    });
  }

  // Some userscript managers inject before <html> exists.
  if (document.documentElement) {
    coverArrival();
  } else {
    new MutationObserver((records, observer) => {
      if (!document.documentElement) return;
      observer.disconnect();
      coverArrival();
    }).observe(document, {childList: true});
  }

  if (document.readyState !== 'loading') init();
  else document.addEventListener('DOMContentLoaded', init, {once: true});
})();
