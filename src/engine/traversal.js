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
