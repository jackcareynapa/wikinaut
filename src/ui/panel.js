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
      beginWalk();
      dom.beginButton.focus({preventScroll: true});   // it is Abort by now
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
