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
