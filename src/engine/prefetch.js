  // ─── Prefetch (next article) ─────────────────────────────────────────────────
  // The jump's navigation used to start its network fetch only at link.click(), so every page
  // change paid a full round trip for the next article's HTML after the hyperspace flash. The
  // link to the next hop is known seconds before the jump (right after the scan), so download
  // the document while the ship is still cruising and let the navigation take it from the
  // prefetch cache.
  //
  // Speculation rules where the browser has them (Chromium): their prefetch is used by the very
  // navigation it names, whatever Wikipedia's `max-age=0` cache headers say, and Wikipedia's
  // CSP allows the inline rules ('unsafe-inline' in script-src). Elsewhere a plain
  // <link rel="prefetch">. Prefetch only, NEVER prerender: a prerendered article would run this
  // userscript in the hidden page and start resuming the flight there.
  const Prefetch = {
    _seen: new Set(),

    document(href) {
      let url;
      try {
        url = new URL(href, location.href);
      } catch {
        return false;
      }
      if (url.origin !== location.origin) return false;
      url.hash = '';   // a section link navigates to the same document
      const key = url.href;
      if (Prefetch._seen.has(key) || key === location.href.split('#')[0]) return false;
      Prefetch._seen.add(key);
      try {
        if (HTMLScriptElement.supports?.('speculationrules')) {
          const rules = document.createElement('script');
          rules.type = 'speculationrules';
          rules.textContent = JSON.stringify({prefetch: [{source: 'list', urls: [key]}]});
          document.head.append(rules);
        } else {
          const link = document.createElement('link');
          link.rel = 'prefetch';
          link.as = 'document';
          link.href = key;
          document.head.append(link);
        }
        return true;
      } catch (error) {
        console.warn('[Wikinaut] wn/prefetch-failed', error);
        return false;
      }
    },
  };
