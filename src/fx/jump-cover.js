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
