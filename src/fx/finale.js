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
