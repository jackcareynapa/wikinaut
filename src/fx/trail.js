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
