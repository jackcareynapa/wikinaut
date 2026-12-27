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
