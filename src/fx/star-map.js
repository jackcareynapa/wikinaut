  // ─── StarMap — the celestial atlas plate ─────────────────────────────────────
  // Renders the plotted course as an atlas chart across the whole plate. The course is a dotted
  // pencil line; the leg being flown is dashed; each leg is inked solid once it has been flown.
  // The other equally short routes are drawn underneath as dim lines.
  //
  // The layout is keyed on NODE IDENTITY, not on route index: every route that passes through
  // an article meets it at the SAME star, so the paths visibly converge and fan apart — a
  // route DAG.
  //
  // One SVG unit is one CSS pixel: the plate is laid out at its measured width, so type stays the
  // size it is set at, and is redrawn (without animation) when that width changes. The height is
  // fixed, because the console grows upward from the bottom of the window and a chart that
  // changed height between pages would move the live Abort key.
  const StarMap = {
    H: 176,
    PAD_V: 46,            // room for a two-line name above the highest star and below the lowest
    NARROW: 500,          // plate widths below this get tighter margins and smaller type
    CROWDED_STEP: 150,    // stops closer than this alternate their names above and below
    LINE_HEIGHT: 1.16,

    _args: null,
    _drawnWidth: 0,

    // animate: 'course' plots the whole course on; 'leg' holds back the leg just flown until
    // inkLastLeg() draws it; 'none' is a still picture.
    render(route, {currentIndex = -1, alternates = [], lane = 0, animate = 'none'} = {}) {
      const host = dom.routeStrip;
      host.replaceChildren();
      StarMap._args = null;
      if (!route || !route.length) {
        if (dom.panel) dom.panel.dataset.expanded = 'false';
        return;
      }
      if (dom.panel) dom.panel.dataset.expanded = 'true';
      StarMap._args = {route, currentIndex, alternates, lane};

      const W = host.clientWidth;
      StarMap._drawnWidth = W;
      if (!W) return;   // the console is minimized: observe() draws it when it opens

      const {H} = StarMap;
      const routes = StarMap.orderedRoutes(route, alternates, lane);
      const {pos, seed, zigzag} = StarMap.layout(routes, W);
      const usage = StarMap.nodeUsage(routes);
      const n = route.length;
      const pts = route.map((title, i) => pos.get(StarMap.nodeKey(i, title)));
      const held = animate === 'leg' && !prefersReducedMotion() ? currentIndex - 1 : -1;
      const plotting = animate === 'course' && !prefersReducedMotion();
      const delay = (x) => `--d:${Math.round((x / W) * CONFIG.routeSketchMs)}ms`;

      let legs = '';
      for (let i = 0; i < n - 1; i += 1) {
        const d = StarMap.legPath(pts[i], pts[i + 1]);
        const state = i < currentIndex ? 'flown' : i === currentIndex ? 'current' : 'upcoming';
        // Until it is inked, the leg just flown still shows as the pencil line it was.
        if (i === held) legs += `<path class="wikinaut-leg-pencil" d="${d}"></path>`;
        legs += `<path class="wikinaut-leg ${state}${i === held ? ' held' : ''}" ` +
          `style="${delay(pts[i].x)}" d="${d}"></path>`;
      }

      // One <g> per DISTINCT node, never one per route-and-node: a page on three routes is a
      // single star. Only the selected route's stars carry names.
      const names = StarMap.placeNames(route, pts, W, zigzag, [...pos.values()]);
      const onRoute = new Set(route.map((title, i) => StarMap.nodeKey(i, title)));
      let stars = '';
      for (const [key, p] of pos) {
        const at = `cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}"`;
        const title = `<title>${escapeXml(p.title)}</title>`;
        const cls = ['wikinaut-wp'];
        if (usage.get(key) > 1) cls.push('shared');
        if (!onRoute.has(key)) {
          stars += `<g class="${cls.join(' ')} off-route" style="${delay(p.x)}">` +
            `<circle class="wikinaut-wp-node" ${at} r="3"></circle>${title}</g>`;
          continue;
        }
        const dest = p.i === n - 1;
        if (p.i <= currentIndex) cls.push('flown');
        if (p.i === currentIndex && !dest) cls.push('current');
        if (dest) cls.push('dest');
        const star = dest
          ? `<path class="wikinaut-wp-node" d="${StarMap.flarePath(p)}"></path>`
          : `<circle class="wikinaut-wp-node" ${at} r="${p.i === currentIndex ? 5.5 : 4.2}"></circle>`;
        stars += `<g class="${cls.join(' ')}" style="${delay(p.x)}">${star}${names[p.i]}${title}</g>`;
      }

      // The chart is a picture of the route, so its accessible name IS the route.
      const summary = n < 2
        ? `Course: ${route[0]}`
        : `Course, ${n - 1} ${n === 2 ? 'jump' : 'jumps'}: ${route.join(' → ')}`;

      host.innerHTML =
        `<svg id="wikinaut-starchart" viewBox="0 0 ${W} ${H}" role="img" ` +
        `data-plotting="${plotting}" aria-label="${escapeXml(summary)}">` +
        `${StarMap.graticule(W)}${StarMap.stars(seed, W)}${StarMap.alternatesMarkup(alternates, pos)}` +
        `${legs}${StarMap.shipMark(pts, currentIndex)}${stars}</svg>`;
    },

    // Draw the leg the last jump covered. The caller times this for after the ship has arrived, so
    // it never competes with the page load. Harmless when there is nothing held back.
    inkLastLeg() {
      const leg = dom.routeStrip?.querySelector('.wikinaut-leg.held');
      if (!leg) return;
      leg.classList.remove('held');
      if (prefersReducedMotion()) return;
      const length = leg.getTotalLength();
      leg.style.strokeDasharray = String(length);
      leg.animate([{strokeDashoffset: length}, {strokeDashoffset: 0}],
        {duration: beat(CONFIG.legInkMs), easing: 'ease-in-out'});
    },

    // Redraw when the plate's width changes: a window resize, or the console opening.
    observe() {
      if (typeof ResizeObserver !== 'function') return;
      new ResizeObserver(() => {
        if (!StarMap._args || dom.routeStrip.clientWidth === StarMap._drawnWidth) return;
        const {route, ...options} = StarMap._args;
        StarMap.render(route, options);
      }).observe(dom.routeStrip);
    },

    // The full route set in LANE order (each route's index in runtime.routes), so the layout is
    // identical no matter which route is currently selected — paging the ◀/▶ pager re-inks the
    // chart without moving a single star.
    orderedRoutes(route, alternates, lane) {
      const byLane = [];
      byLane[lane] = route;
      for (const alt of alternates) byLane[alt.lane] = alt.route;
      const routes = byLane.filter(Boolean);
      return routes.length ? routes : [route];
    },

    nodeKey(i, title) {
      return `${i}\u0001${title}`;   // titles contain spaces; join on a non-title char
    },

    // How many routes pass through each node, so a shared star can be drawn as one.
    nodeUsage(routes) {
      const usage = new Map();
      for (const route of routes) {
        route.forEach((title, i) => {
          const key = StarMap.nodeKey(i, title);
          usage.set(key, (usage.get(key) || 0) + 1);
        });
      }
      return usage;
    },

    // The chart's geometry, computed for the whole route set and keyed on node identity.
    //
    // All equally-short routes have the same length, so the hop index IS the column. Within a
    // column, collect the DISTINCT titles across every route (in lane order — deterministic and
    // selection-independent) and give each one its own slot around the column's baseline.
    //
    // Offsets are SEEDED off the route set, so two courses don't draw the same machined wave, and
    // paging, advancing a hop or reloading never re-scatters the stars.
    layout(routes, W) {
      const {H, PAD_V} = StarMap;
      const seed = hashString(routes.map((r) => r.join('\u0001')).join('\u0002'));
      const cols = Math.max(...routes.map((r) => r.length));
      const padX = W < StarMap.NARROW ? 22 : 40;
      const step = cols <= 1 ? 0 : (W - padX * 2) / (cols - 1);
      const amp = (H - PAD_V * 2) / 2;
      const phase = seededUnit(seed, 'phase') * Math.PI * 2;
      const freq = 1.2 + seededUnit(seed, 'freq') * 1.2;
      const zigzag = cols > 2 && step < StarMap.CROWDED_STEP;

      const columns = Array.from({length: cols}, () => []);
      for (const route of routes) {
        route.forEach((title, i) => {
          if (!columns[i].includes(title)) columns[i].push(title);
        });
      }

      const pos = new Map();
      columns.forEach((titles, i) => {
        // Source and destination stay pinned to the margins; interior columns breathe a little.
        const endpoint = i === 0 || i === cols - 1;
        const x = cols === 1
          ? W / 2
          : padX + step * i + (endpoint ? 0 : seededSigned(seed, `x${i}`) * step * 0.05);
        const spread = titles.length - 1;
        const spacing = spread ? Math.min(26, (H - PAD_V * 2) / spread) : 0;
        // Crowded single courses alternate high and low, which gives each name the width of two
        // steps. Otherwise the course wanders, less so in busy columns so the fan stays on the plate.
        const lift = zigzag && !spread
          ? (i % 2 ? 1 : -1) * (0.45 + 0.5 * seededUnit(seed, 'lift', i))
          : (1 - spread / 6) * Math.sin(i * freq + phase);
        const top = clamp(
          H / 2 + amp * lift - (spread * spacing) / 2, PAD_V, H - PAD_V - spread * spacing);
        titles.forEach((title, k) => {
          pos.set(StarMap.nodeKey(i, title), {
            i,
            title,
            x: x + (endpoint ? 0 : seededSigned(seed, `n${i}`, title) * 4),
            y: top + k * spacing,
          });
        });
      });
      return {pos, seed, zigzag};
    },

    // The selected route's names as <text> markup, one per stop. A name sits on the side of its star
    // the course line ISN'T. In a column shared with other routes' stars it goes past the nearer
    // end of the column instead, so it never covers one. Crowded courses alternate sides, and with
    // a fan of routes their names go on fixed rails above and below the plate: with stars at any
    // height, that is the only placement that can't collide. A name set apart from its star is tied
    // to it by a hairline.
    placeNames(route, pts, W, zigzag, nodes) {
      const {H, LINE_HEIGHT} = StarMap;
      const n = route.length;
      const fan = nodes.length > n;
      const narrow = W < StarMap.NARROW;
      const step = n > 1 ? (pts[n - 1].x - pts[0].x) / (n - 1) : W;
      return route.map((title, i) => {
        const p = pts[i];
        const first = i === 0;
        const last = i === n - 1 && n > 1;
        const size = narrow ? 12 : last ? 16 : 14.5;
        let width = zigzag ? step * 2 - 16 : step * 0.86 - 10;
        if (first || last) width = zigzag ? step * (n === 3 ? 0.95 : 1.25) : step * (n === 2 ? 0.48 : 0.56);
        else if (zigzag && (i === 2 || i === n - 3)) width = step * 1.2;
        const lines = StarMap.wrapName(title, Math.min(width, 240), size);
        const lineHeight = size * LINE_HEIGHT;
        const block = lines.length * lineHeight;

        const column = nodes.filter((node) => node.i === i).map((node) => node.y);
        const top = Math.min(...column);
        const bottom = Math.max(...column);
        const neighbourY = ((pts[i - 1] || p).y + (pts[i + 1] || p).y) / 2;
        let above;
        if (zigzag) above = i % 2 === 0;
        else if (column.length > 1) above = p.y - top <= bottom - p.y;
        else above = neighbourY >= p.y;
        const rail = zigzag && fan;
        if (!zigzag && column.length === 1) {
          if (above && p.y - 13 - block < 0) above = false;
          else if (!above && p.y + 13 + block > H) above = true;
        }

        let blockTop;
        if (rail) blockTop = above ? 1 : H - 1 - block;
        else blockTop = clamp(above ? top - 13 - block : bottom + 12, 0, H - block);
        // Baseline of the first line.
        const y0 = blockTop + size * 0.86;
        const anchor = n === 1 ? 'middle' : first ? 'start' : last ? 'end' : 'middle';
        const x = anchor === 'start' ? p.x - 8 : anchor === 'end' ? p.x + 8 : p.x;
        const spans = lines.map((line, k) =>
          `<tspan x="${x.toFixed(1)}" y="${(y0 + k * lineHeight).toFixed(1)}">${escapeXml(line)}</tspan>`)
          .join('');
        const from = above ? blockTop + block + 3 : blockTop - 3;
        const leader = Math.abs(from - p.y) > 16
          ? `<line class="wikinaut-wp-leader" x1="${p.x.toFixed(1)}" x2="${p.x.toFixed(1)}" ` +
            `y1="${from.toFixed(1)}" y2="${(p.y + (above ? -8 : 8)).toFixed(1)}"></line>`
          : '';
        return `${leader}<text class="wikinaut-wp-label" font-size="${size}" text-anchor="${anchor}">${spans}</text>`;
      });
    },

    // Break a title over at most two lines of `width` px, ending in an ellipsis if it still
    // doesn't fit. Every star also carries its full title as a tooltip.
    _measure: null,
    wrapName(title, width, size) {
      StarMap._measure ??= document.createElement('canvas').getContext('2d');
      const ctx = StarMap._measure;
      ctx.font = `italic ${size}px ${TYPE.chart}`;
      const fits = (text) => ctx.measureText(text).width <= width;
      const cut = (text) => {
        if (fits(text)) return text;
        const chars = Array.from(text);
        while (chars.length > 1 && !fits(`${chars.join('')}…`)) chars.pop();
        return `${chars.join('').trimEnd()}…`;
      };
      if (fits(title)) return [title];
      const words = title.split(' ');
      let line = '';
      while (words.length && fits(`${line} ${words[0]}`.trim())) line = `${line} ${words.shift()}`.trim();
      return line ? [line, cut(words.join(' '))] : [cut(title)];
    },

    // A leg stops short of the stars at both ends, so the line never runs through one.
    legPath(a, b) {
      const length = Math.hypot(b.x - a.x, b.y - a.y) || 1;
      const ux = (b.x - a.x) / length;
      const uy = (b.y - a.y) / length;
      const gap = Math.min(9, length / 4);
      return `M${(a.x + ux * gap).toFixed(1)} ${(a.y + uy * gap).toFixed(1)}` +
        `L${(b.x - ux * gap).toFixed(1)} ${(b.y - uy * gap).toFixed(1)}`;
    },

    // The destination: a four-pointed star.
    flarePath({x, y}) {
      const at = (dx, dy) => `${(x + dx).toFixed(1)} ${(y + dy).toFixed(1)}`;
      return `M${at(0, -11)}L${at(2.6, -2.6)}L${at(11, 0)}L${at(2.6, 2.6)}` +
        `L${at(0, 11)}L${at(-2.6, 2.6)}L${at(-11, 0)}L${at(-2.6, -2.6)}Z`;
    },

    // A small ship on the leg being flown (CSS shows it only in flight).
    shipMark(pts, currentIndex) {
      const a = pts[currentIndex];
      const b = pts[currentIndex + 1];
      if (!a || !b) return '';
      const angle = (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI;
      return `<path class="wikinaut-chart-ship" d="M9 0L-6 -5.5L-3 0L-6 5.5Z" transform="translate(` +
        `${((a.x + b.x) / 2).toFixed(1)} ${((a.y + b.y) / 2).toFixed(1)}) rotate(${angle.toFixed(1)})"></path>`;
    },

    // Atlas graticule: meridians bowing away from the plate's center, and three parallels.
    graticule(W) {
      const {H} = StarMap;
      let grid = '';
      for (let k = -4; k <= 4; k += 1) {
        const x = W / 2 + (k * W) / 8;
        grid += `<path d="M${x.toFixed(1)} 0Q${(x + k * 9).toFixed(1)} ${H / 2} ${x.toFixed(1)} ${H}"></path>`;
      }
      for (const y of [H / 4, H / 2, (H * 3) / 4]) {
        grid += `<path d="M0 ${y}Q${W / 2} ${(y + (y - H / 2) * 0.3).toFixed(1)} ${W} ${y}"></path>`;
      }
      return `<g class="wikinaut-chart-grid">${grid}</g>`;
    },

    // Scatter of fixed stars — seeded off the chart so two courses don't share a sky, and
    // deterministic so the field never crawls between re-inks.
    stars(seed, W) {
      let stars = '';
      for (let i = 0; i < W / 14; i += 1) {
        const sx = seededUnit(seed, 'sx', i) * W;
        const sy = seededUnit(seed, 'sy', i) * StarMap.H;
        const r = i % 7 === 0 ? 1.3 : 0.7;
        stars += `<circle class="wikinaut-chart-star" cx="${sx.toFixed(1)}" cy="${sy.toFixed(1)}" r="${r}" opacity="${(0.2 + (i % 4) * 0.13).toFixed(2)}"></circle>`;
      }
      return stars;
    },

    // Alternate-route underlay: the other equally-short routes, drawn as dimmer lines through the
    // SAME stars the selected route uses, so all an alternate adds is its line and lane color.
    // Built via paletteRgba (not CSS var()): these land in SVG presentation attributes,
    // which don't resolve custom properties.
    alternatesMarkup(alternates, pos) {
      // The accent lane follows the player's color (rebuilt per render, so live color
      // changes track); the rest stay stock PALETTE — they're the contrast lanes, and
      // streakB here is a lane identity color, not the hyperspace streak.
      const altColors = [paletteRgba('blue', 0.5), paletteRgba('purple', 0.5),
        rgbaFromHex(Settings.colorway().base, 0.35), paletteRgba('blueGlow', 0.45),
        paletteRgba('streakB', 0.4)];
      let markup = '';
      for (const alt of alternates) {
        const pts = alt.route.map((title, i) => pos.get(StarMap.nodeKey(i, title)));
        const d = pts.slice(1).map((p, i) => StarMap.legPath(pts[i], p)).join('');
        markup += `<path class="wikinaut-route-alt" stroke="${altColors[alt.lane % altColors.length]}" d="${d}"></path>`;
      }
      return markup;
    },
  };
