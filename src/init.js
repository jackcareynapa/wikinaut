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
