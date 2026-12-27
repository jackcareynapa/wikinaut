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
