// Apply the saved theme before first paint.
//
// This lives in its OWN file (not inline in index.html) so the renderer can
// carry a strict Content-Security-Policy without 'unsafe-inline'. The
// <script src> tag in <head> is parser-blocking, so it still runs before the
// body is painted and a light/auto user never sees a dark flash.
(function () {
  try {
    var saved = localStorage.getItem('aidm-theme');
    if (saved !== 'light' && saved !== 'dark' && saved !== 'auto') return;
    var resolved = saved === 'auto'
      ? (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
      : saved;
    document.documentElement.setAttribute('data-theme', resolved);
  } catch (e) { /* storage may be unavailable; the default theme stays */ }
})();
