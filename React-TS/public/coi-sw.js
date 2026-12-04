/*
 * Cross-origin isolation for hosts that cannot set headers (GitHub Pages).
 *
 * Multi-threaded simulation runs need SharedArrayBuffer, which browsers only
 * allow on a cross-origin-isolated page (COOP: same-origin, COEP: require-corp).
 * This one file is both:
 *   - a page script: if the page is not isolated, register this file as a
 *     service worker and reload once so the page comes back through it;
 *   - the service worker: add the two headers to same-origin responses.
 * If anything fails, the app still works and runs on one thread.
 */
if (typeof window === 'undefined') {
  // ---- service worker ----
  self.addEventListener('install', () => self.skipWaiting());
  self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

  self.addEventListener('fetch', (event) => {
    const req = event.request;
    // Chrome bug: only-if-cached requests outside same-origin mode throw.
    if (req.cache === 'only-if-cached' && req.mode !== 'same-origin') return;
    // Leave cross-origin requests alone (tiles load with CORS themselves).
    if (new URL(req.url).origin !== self.location.origin) return;

    event.respondWith(
      fetch(req).then((res) => {
        if (res.status === 0) return res; // opaque: cannot add headers
        const headers = new Headers(res.headers);
        headers.set('Cross-Origin-Opener-Policy', 'same-origin');
        headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
        headers.set('Cross-Origin-Resource-Policy', 'same-origin');
        return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
      }),
    );
  });
} else {
  // ---- page ----
  (() => {
    if (window.crossOriginIsolated) return;
    if (!window.isSecureContext || !('serviceWorker' in navigator)) return;
    const KEY = 'coi-sw-reloaded';
    const script = document.currentScript && document.currentScript.src;
    if (!script) return;

    navigator.serviceWorker.register(script).then((reg) => {
      const reloadOnce = () => {
        // One reload per tab session, so a browser that still refuses
        // isolation does not loop.
        try {
          if (sessionStorage.getItem(KEY)) return;
          sessionStorage.setItem(KEY, '1');
        } catch {
          return;
        }
        window.location.reload();
      };
      if (navigator.serviceWorker.controller) {
        // Controlled but not isolated: the worker was just updated, or the
        // page loaded before it took over. Reload once through it.
        reloadOnce();
        return;
      }
      navigator.serviceWorker.addEventListener('controllerchange', reloadOnce, { once: true });
    }).catch(() => {
      // No isolation; the app runs single-threaded.
    });
  })();
}
