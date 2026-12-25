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
