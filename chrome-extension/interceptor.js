/**
 * AiDM Interceptor — MAIN world installer
 *
 * WHY THIS IS A FUNCTION AND NOT A MANIFEST CONTENT SCRIPT
 * -------------------------------------------------------
 * The interceptor must run in the page's JS context to patch
 * URL.createObjectURL, the HTMLMediaElement.src setter and XMLHttpRequest/
 * fetch, and it must tell the ISOLATED content script what it found. The only
 * cross-world channel in MV3 is window.postMessage, which lives in the SAME
 * realm as page script — so anything the interceptor puts on that channel, the
 * page can put there too. A page could post a forged media URL and have AiDM
 * offer it as a download.
 *
 * A manifest-declared MAIN-world script cannot hold a secret: any nonce it
 * generates has to cross the realm boundary to reach the content script, and
 * the page observes that crossing. The service worker therefore injects this
 * function with chrome.scripting.executeScript({ world: 'MAIN', args: [nonce] }).
 * The nonce is bound to the function's arguments, so it lives in a closure the
 * page cannot read, and every message carries it. The content script compares
 * it against the nonce the worker issued for the same frame and drops anything
 * that does not match.
 *
 * Trade-off: injection happens at navigation commit rather than at
 * document_start, so a request issued by the very first inline script can be
 * missed. The dedup set and the performance sweeps below re-scan later, and
 * the content script also scans the DOM, so detection is not lost — only
 * slightly later for that first request.
 */
function installInterceptor(nonce) {
  'use strict';

  // ── Dedup & rate-limit ────────────────────────────────────────────────────
  const sentUrls = new Set();
  const MAX_SENT = 2000;
  // SPA navigation resets the dedup set — otherwise re-fetched identical
  // URLs on the NEW page are swallowed while the content script and
  // background already dropped their copies (rows go missing until a
  // token-rotated URL happens to appear).
  let interceptorPageUrl = location.href;
  function onSpaNavigation() {
    try {
      if (location.href === interceptorPageUrl) return;
      interceptorPageUrl = location.href;
      sentUrls.clear();
      // Tell the ISOLATED content script: its own history patch runs in a
      // different realm and can miss page-context navigations, so its
      // per-page caches (detectedVideos, blob maps, …) are cleared on this
      // signal ('spa-nav' branch in content.js's window message handler).
      postToContentScript('spa-nav', {});
      // A new page loads new media — restart the idle-stopped perf sweeps.
      startPerfSweeps();
    } catch (e) { /* ignore */ }
  }
  try {
    const _iPush = history.pushState;
    if (typeof _iPush === 'function') {
      history.pushState = function () {
        const r = _iPush.apply(this, arguments);
        onSpaNavigation();
        return r;
      };
    }
    const _iReplace = history.replaceState;
    if (typeof _iReplace === 'function') {
      history.replaceState = function () {
        const r = _iReplace.apply(this, arguments);
        onSpaNavigation();
        return r;
      };
    }
    window.addEventListener('popstate', onSpaNavigation);
  } catch (e) { /* frozen history — page-lifetime dedup still applies */ }

  function postToContentScript(type, payload) {
    try {
      // `nonce` is the caller's argument, captured by this closure. The
      // content script refuses any message that does not carry the nonce the
      // service worker issued for this frame, so page script cannot forge one.
      window.postMessage({ source: 'aidm-interceptor', nonce, type, ...payload }, '*');
    } catch (e) { /* swallow */ }
  }

  function notifyUrl(url, extra) {
    if (!url || typeof url !== 'string') return;
    if (!/^https?:/i.test(url)) return;
    try { if (typeof isSegmentUrl === 'function' && isSegmentUrl(url)) return; } catch (e) {}
    try { if (typeof isTwitterPlaylistUrl === 'function' && isTwitterPlaylistUrl(url)) return; } catch (e) {}
    // Twitter/X MP4s carry a rotating ?tag=… — strip the query so the same
    // variant is not notified (and offered) once per poll.
    try {
      if (/video\.twimg\.com/i.test(url) && /\/vid\/|ext_tw_video|amplify_video/i.test(url)) {
        url = url.split('#')[0].split('?')[0];
        if (extra && extra.url) delete extra.url;
      }
    } catch (e) {}
    if (sentUrls.has(url)) return;
    sentUrls.add(url);
    if (sentUrls.size > MAX_SENT) {
      const first = sentUrls.values().next().value;
      sentUrls.delete(first);
    }
    postToContentScript('media-url', { url, ...extra });
  }

  // ── Media-URL heuristics ──────────────────────────────────────────────────
  const VIDEO_RE = /\.(mp4|webm|mkv|avi|mov|flv|m4v|ts|m4s)(\?|#|$)/i;
  const STREAM_RE = /\.(m3u8|mpd)(\?|#|$)/i;
  const AUDIO_RE = /\.(mp3|wav|flac|aac|ogg|wma|m4a|opus)(\?|#|$)/i;
  const CDN_RE = /googlevideo\.com|cdn.*video|video.*cdn|\.cdn\.|akamaihd\.net|cloudfront\.net|fastly|fbcdn\.net|scontent\.|cdninstagram\.com/i;
  const XTREAM_RE = /\/(live|movie|series)\/[^/?#]+\/[^/?#]+\/\d+(?:\.(m3u8|ts|mp4|mkv|avi))?(?:$|[/?#])/i;
  const PATH_RE = /videoplayback|\/get_file\/|\/get_video\?|\/hls\/|\/dash\/|\/mp4\/|\/videos?\/|video\.php|watchparty|\/reel/i;
  const IMAGE_RE = /\.(jpe?g|png|gif|webp|avif|bmp|svg|tiff?|ico|heic|heif)(\?|#|$)/i;
  // Facebook video hosts — extensionless …/v/t… URLs carry no .mp4 suffix.
  const FB_HOST_RE = /fbcdn\.net|scontent\.|facebook\.com|fb\.com|instagram\.com|cdninstagram\.com/i;
  const FB_VIDEO_PATH_RE = /\/v\/t|video\.php|playable|bytestart|\/dash\/|\/hls\//i;
  // Raw DASH/HLS segments are never playable downloads — one video would
  // otherwise surface as dozens of seg-3.m4s / chunk rows.
  // init[-_]*.mp4: mindgeek init segments (init-v1-a1.mp4) — keep in sync
  // with SEGMENT_RE in content.js / SEGMENT_URL_RE in background.js.
  const SEGMENT_RE = /\.m4s($|\?|#|;)|init\.mp4($|\?|#)|init[-_][^/?#]*\.mp4($|\?|#)|seg-?\d+|chunklist|fragment|frag-?\d+|\/range\//i;

  function isSegmentUrl(url) {
    if (!url || typeof url !== 'string') return false;
    if (/\.m4s($|\?|#|;)/i.test(url)) return true;
    // Facebook ?bytestart=N range-slices are partial chunks of the progressive
    // MP4, not standalone files — but unlike .m4s they ARE recoverable: the
    // caller rewrites them to the full-file URL via stripFbRange() BEFORE
    // dedup/download. So they must NOT be dropped outright here.
    if (/bytestart=\d+/i.test(url) && /fbcdn\.net|scontent\.|facebook\.com|cdninstagram\.com/i.test(url)) return false;
    // Twitter/X HLS chunks are plain .ts with no seg/chunk keywords — there is
    // no progressive .ts on twimg, so treat them all as segments.
    if (/\.ts($|\?|#|;)/i.test(url) && /twimg\.com/i.test(url)) return true;
    if (/\.ts($|\?|#|;)/i.test(url) && /seg|chunk|frag|part|range|hls|dash|playlist|media|sq_|index|seq/i.test(url)) return true;
    return SEGMENT_RE.test(url);
  }

  function looksLikeMedia(url) {
    if (!url || typeof url !== 'string') return false;
    if (isSegmentUrl(url)) return false;
    if (isTwitterPlaylistUrl(url)) return false;
    // Images are NEVER downloadable video — reject before any broad CDN/path
    // heuristic can match. Facebook alone loads dozens of scontent images.
    if (IMAGE_RE.test(url)) return false;
    if (VIDEO_RE.test(url) || STREAM_RE.test(url) || AUDIO_RE.test(url)) return true;
    // Facebook / Instagram video: require a video-specific host AND path.
    // A bare fbcdn.net + /v/ match is too broad — images also use /v/t1/.
    if (FB_HOST_RE.test(url) && FB_VIDEO_PATH_RE.test(url)) return true;
    if (FB_HOST_RE.test(url) && /\/v\/t4[0-9]\//i.test(url)) return true; // FB video quality buckets t40-t49
    if (XTREAM_RE.test(url)) return true;
    // Generic CDN / path heuristics — but only when NOT on an image CDN path
    if (CDN_RE.test(url) && !/fbcdn|scontent|cdninstagram/i.test(url)) return true;
    if (PATH_RE.test(url) && !IMAGE_RE.test(url)) return true;
    return false;
  }

  function looksLikeMediaContentType(ct) {
    if (!ct || typeof ct !== 'string') return false;
    ct = ct.toLowerCase();
    // image/* is NOT downloadable video — Facebook serves hundreds of images
    return ct.startsWith('video/') || ct.startsWith('audio/') ||
           ct === 'application/vnd.apple.mpegurl' ||
           ct === 'application/x-mpegurl' ||
           ct === 'application/dash+xml' ||
           ct === 'application/octet-stream'; // many CDNs use this for video
  }

  // ── Twitter / X video support ───────────────────────────────────────────────
  // Twitter's web player streams AES-128-encrypted HLS (.m3u8) during playback,
  // which the AiDM download engine deliberately refuses. But the same GraphQL
  // media JSON that the player fetches also lists the direct, UNENCRYPTED MP4
  // variants at video.twimg.com/ext_tw_video/.../pu/vid/<W>x<H>/<id>.mp4 (and
  // older amplify_video/.../vid.mp4). This is what IDM grabs. So we parse that
  // JSON and surface the MP4 variant URLs as normal media — they route through
  // the plain HTTP downloader, not the HLS engine.
  //
  // The player also polls …/pu/pl/…m3u8?tag=… continuously while playing. Those
  // playlist URLs are encrypted and must never be offered — one playing video
  // would otherwise surface as 100+ identical capsule rows.

  function isTwitterPlaylistUrl(url) {
    if (!url || typeof url !== 'string') return false;
    if (!/video\.twimg\.com|pbs\.twimg\.com|t\.twimg\.com/i.test(url)) return false;
    return /\/pl\//i.test(url) || /\.(m3u8|mpd)(\?|#|$|;)/i.test(url);
  }

  function isTwitterApiUrl(url) {
    if (!url || typeof url !== 'string') return false;
    try {
      const u = new URL(url, location.href);
      const h = u.hostname.toLowerCase();
      if (!(h.endsWith('twitter.com') || h.endsWith('x.com'))) return false;
      // The video metadata lives under the GraphQL API (and legacy 1.1/i endpoints).
      return /\/graphql(\/|$)/i.test(u.pathname) ||
             /\/(?:1\.1|i)\//i.test(u.pathname) ||
             /\bvideo\b/i.test(u.pathname + u.search);
    } catch (e) {
      return false;
    }
  }

  // Cheap guard before we pay to materialize a response body.
  function maybeTwitterVideoJson(text) {
    if (!text || text.length < 64) return false;
    return /ext_tw_video|amplify_video|video_info|video\.twimg\.com|t\.twimg\.com/i.test(text);
  }

  function decodeJsonUrl(s) {
    // Twitter sometimes HTML-escapes JSON embedded in pages, and GraphQL over
    // the wire may contain \u0026 for &. Normalize the common escapes.
    return String(s)
      .replace(/\\u0026/g, '&')
      .replace(/\\u003c/g, '<')
      .replace(/\\u003e/g, '>')
      .replace(/\\\//g, '/')
      .replace(/\\"/g, '"');
  }

  /**
   * Extract direct Twitter MP4 variant URLs from a GraphQL/timeline JSON body.
   * Returns an array of https URLs (highest-bitrate variant preferred, but all
   * distinct resolutions are returned so the capsule can offer quality choices).
   */
  function extractTwitterMp4s(text) {
    if (!maybeTwitterVideoJson(text)) return [];
    const out = new Set();

    // 1) Raw MP4 URLs with the known Twitter CDN path patterns.
    const mp4Re = /https?:\/\/[^\s"'\\<>]*?(?:ext_tw_video|amplify_video|t\.twimg\.com|video\.twimg\.com)[^\s"'\\<>]*?\.mp4[^\s"'\\<>]*/gi;
    let m;
    while ((m = mp4Re.exec(text)) !== null) out.add(decodeJsonUrl(m[0]));

    // 2) JSON-aware: video/mp4 variants carry { url, bitrate }. Order-independent.
    try {
      const variantRe = /"content_type"\s*:\s*"video\/mp4"[^}]*?"url"\s*:\s*"([^"]+)"/gi;
      while ((m = variantRe.exec(text)) !== null) out.add(decodeJsonUrl(m[1]));
    } catch (e) { /* swallow */ }
    try {
      const variantRe2 = /"url"\s*:\s*"([^"]+)"[^}]*?"content_type"\s*:\s*"video\/mp4"/gi;
      while ((m = variantRe2.exec(text)) !== null) out.add(decodeJsonUrl(m[1]));
    } catch (e) { /* swallow */ }

    // 3) Fallback: any video/mp4 URL field anywhere in the body.
    try {
      const anyRe = /"url"\s*:\s*"(https?:\/\/[^"]*?\.mp4[^"]*)"/gi;
      while ((m = anyRe.exec(text)) !== null) {
        const u = decodeJsonUrl(m[1]);
        if (/twimg\.com|twitter|ext_tw_video|amplify_video/i.test(u)) out.add(u);
      }
    } catch (e) { /* swallow */ }

    // Twitter's public MP4 on twimg needs no query/fragment — strip it so the
    // same variant isn't offered twice (once with ?tag=…, once without) and to
    // produce the most robust, hotlink-proof URL.
    const cleaned = Array.from(out).map(u => {
      try {
        const noFrag = u.split('#')[0];
        const cut = Math.min(
          noFrag.indexOf('?') >= 0 ? noFrag.indexOf('?') : Infinity,
          noFrag.indexOf('&') >= 0 ? noFrag.indexOf('&') : Infinity
        );
        return cut === Infinity ? noFrag : noFrag.slice(0, cut);
      } catch (e) { return u; }
    });
    return Array.from(new Set(cleaned)).filter(u => /^https?:/i.test(u));
  }

  function notifyTwitterMp4s(text, via) {
    try {
      // Attributed first: walk the parsed JSON so each variant set stays glued
      // to its own tweet id. The capsule uses that to show THIS video's rows
      // instead of the whole timeline's (the 131-identical-rows bug).
      let attributed = 0;
      try {
        const groups = extractTwitterVariantsByTweet(text);
        for (const g of groups) {
          if (!g || !g.tweetId || !g.urls || !g.urls.length) continue;
          attributed += g.urls.length;
          postToContentScript('twitter-variants', { tweetId: String(g.tweetId), urls: g.urls, via });
          g.urls.forEach(u => notifyUrl(u, { via, contentType: 'video/mp4' }));
        }
      } catch (e) { /* fall through to unattributed */ }
      if (!attributed) {
        const urls = extractTwitterMp4s(text);
        urls.forEach(u => notifyUrl(u, { via, contentType: 'video/mp4' }));
      }
    } catch (e) { /* swallow */ }
  }

  // ── Generic manifest-in-body scan ───────────────────────────────────────────
  // SPA data APIs (mindgeek /v2/releases, CMS "player config" endpoints, …)
  // return JSON bodies that embed the real master.m3u8 / .mpd URLs — often
  // the ONLY place the master appears before the player fetches anything, and
  // independent of the player entirely (a page whose hls.js fetch rides a
  // worker, or whose prototypes are frozen against patching, still hands the
  // master over here). Bounded: cheap text gate, 3 MB cap, max 6 URLs,
  // dedupe via notifyUrl's sentUrls.
  function notifyManifestsInBody(text, via) {
    if (!text || typeof text !== 'string' || text.length < 16 || text.length > 3000000) return;
    if (!/\.m3u8|\.mpd/i.test(text)) return;
    let norm;
    try {
      // JSON-escaped forms: "https:\/\/cdn…m3u8?…\u0026hash=…"
      norm = text.replace(/\\u002[fF]/g, '/').replace(/\\\//g, '/').replace(/\\u0026/g, '&');
    } catch (e) { return; }
    const re = /https?:\/\/[^\s"'`<>\\]{1,400}\.(?:m3u8|mpd)(?:\?[^\s"'`<>\\]{0,400})?/gi;
    let m;
    let count = 0;
    while ((m = re.exec(norm)) !== null && count < 6) {
      notifyUrl(m[0], { via });
      count++;
    }
  }

  /**
   * Parse a GraphQL/timeline JSON body into per-tweet variant groups:
   *   [{ tweetId, urls: [mp4…] }]
   * A Tweet node carries its id in `rest_id` (or legacy.id_str) with the
   * media's video_info.variants nested somewhere underneath, so a recursive
   * walk that inherits the nearest tweet id attributes every variant
   * correctly — even for timelines that batch dozens of tweets per response.
   * Returns [] when the body is not JSON or holds no attributable variants.
   */
  function extractTwitterVariantsByTweet(text) {
    if (!maybeTwitterVideoJson(text)) return [];
    let root = null;
    try { root = JSON.parse(text); }
    catch (e) { return []; }
    const groups = new Map(); // tweetId -> Set(url)
    const isTweetId = (s) => typeof s === 'string' && /^\d{5,25}$/.test(s);
    const cleanMp4 = (u) => {
      if (!u || typeof u !== 'string' || !/^https?:/i.test(u)) return null;
      if (!/\.mp4(\?|#|$)/i.test(u)) return null;
      if (!/twimg\.com|ext_tw_video|amplify_video/i.test(u)) return null;
      try {
        const noFrag = decodeJsonUrl(u).split('#')[0];
        const cut = Math.min(
          noFrag.indexOf('?') >= 0 ? noFrag.indexOf('?') : Infinity,
          noFrag.indexOf('&') >= 0 ? noFrag.indexOf('&') : Infinity
        );
        return cut === Infinity ? noFrag : noFrag.slice(0, cut);
      } catch (e) { return u; }
    };
    const variantsOf = (node) => {
      const out = [];
      try {
        const vi = node && node.video_info && node.video_info.variants;
        if (Array.isArray(vi)) {
          for (const v of vi) {
            const u = cleanMp4(v && v.url);
            if (u && !isSegmentUrl(u)) out.push(u);
          }
        }
      } catch (e) {}
      return out;
    };
    const walk = (node, tweetId, depth) => {
      if (!node || depth > 60) return;
      if (Array.isArray(node)) {
        for (const el of node) walk(el, tweetId, depth + 1);
        return;
      }
      if (typeof node !== 'object') return;
      let cur = tweetId;
      try {
        // A result node with its own rest_id starts a new tweet scope —
        // but media objects also carry id_str (media id), which must NOT
        // override the enclosing tweet scope. rest_id is tweet-scoped.
        if (isTweetId(node.rest_id)) cur = node.rest_id;
        else if (node.legacy && isTweetId(node.legacy.id_str) && node.legacy.full_text !== undefined) cur = node.legacy.id_str;
      } catch (e) {}
      try {
        const urls = variantsOf(node);
        if (urls.length && cur) {
          let set = groups.get(cur);
          if (!set) { set = new Set(); groups.set(cur, set); }
          urls.forEach(u => set.add(u));
        }
      } catch (e) {}
      for (const k in node) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
        try { walk(node[k], cur, depth + 1); } catch (e) {}
      }
    };
    try { walk(root, null, 0); } catch (e) { return []; }
    const out = [];
    groups.forEach((set, tweetId) => {
      if (set.size) out.push({ tweetId: String(tweetId), urls: Array.from(set) });
    });
    return out;
  }

  // NOTE ON TWITTER MP4s — do NOT try to derive them from the HLS playlist.
  // A widely repeated trick says you can swap `/pl/` for `/vid/` and `.m3u8`
  // for `.mp4`. That is false: verified against a real tweet, the playlist and
  // the MP4 use DIFFERENT hashes -
  //   /pu/pl/480x360/FIEgxZpmsPAhzqP9.m3u8
  //   /pu/vid/480x360/Du6ODfDSnDJ3rQqd.mp4
  // so any derived URL 404s. The only reliable source for the direct MP4s is
  // the tweet's media metadata, which the AiDM app fetches server-side via the
  // public syndication endpoint (see src/twitter-resolver.js). The extension
  // just tells the app which tweet it is looking at; background.js does that.

  // Periodic sweep of everything the page has already loaded. Catches media
  // that started before our hooks were installed, or that the page fetched in
  // a way we don't patch.
  function scanPerformanceResources() {
    try {
      const entries = performance.getEntriesByType('resource');
      for (const e of entries) {
        const n = e.name;
        if (!n || !/^https?:/i.test(n)) continue;
        if (looksLikeMedia(n)) notifyUrl(n, { via: 'perf' });
      }
    } catch (e) { /* swallow */ }
  }

  // ── 1. Intercept URL.createObjectURL ──────────────────────────────────────
  // ==TEST-EXPORT-FILE-BLOB-POLICY-BEGIN== (test/blob-file-capture.js)
  // A generated CSV/PDF/ZIP/HTML is an ordinary Blob, not a MediaSource. The
  // old hook only announced MediaSource objects, so the file never reached
  // AiDM. Announce bounded metadata here; the bytes are read in the PAGE
  // context by content.js — an MV3 worker cannot fetch a page's blob URL
  // after Chromium's blob-URL partitioning (M137+, all users in M142).
  const FILE_BLOB_MIME = [
    'text/csv', 'text/plain', 'text/html', 'text/markdown', 'application/json',
    'application/pdf', 'application/zip', 'application/x-zip-compressed',
    'application/gzip', 'application/xml', 'text/xml',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  ];
  const MAX_FILE_BLOB_BYTES = 24 * 1024 * 1024; // base64 + JSON stays under the 128 MB server cap

  function isFileBlobMime(mime) {
    const key = String(mime || '').split(';')[0].trim().toLowerCase();
    return FILE_BLOB_MIME.indexOf(key) !== -1;
  }

  function shouldCaptureFileBlob(mime, size) {
    if (!isFileBlobMime(mime)) return false;
    if (typeof size !== 'number' || !isFinite(size) || size <= 0) return false;
    return size <= MAX_FILE_BLOB_BYTES;
  }
  // ==TEST-EXPORT-FILE-BLOB-POLICY-END==

  const fileBlobUrls = new Set();
  const FILE_BLOB_URL_MAX = 64;

  const origCreateObjectURL = URL.createObjectURL;

  URL.createObjectURL = function (obj) {
    const blobUrl = origCreateObjectURL.apply(this, arguments);
    try {
      if (obj instanceof MediaSource) {
        postToContentScript('mse-blob', { blobUrl });
      } else if (obj instanceof Blob) {
        // Only generated-file types. The site's filename travels with the
        // anchor's download attribute at click time, not here.
        if (shouldCaptureFileBlob(obj.type, obj.size) && !fileBlobUrls.has(blobUrl)) {
          fileBlobUrls.add(blobUrl);
          if (fileBlobUrls.size > FILE_BLOB_URL_MAX) {
            fileBlobUrls.delete(fileBlobUrls.values().next().value);
          }
          postToContentScript('file-blob', { blobUrl, mime: obj.type, size: obj.size });
        }
      }
    } catch (e) { /* swallow */ }
    return blobUrl;
  };

  // ── 2. Intercept HTMLMediaElement.src setter ──────────────────────────────
  try {
    const srcDesc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'src');
    if (srcDesc && srcDesc.set) {
      const origSet = srcDesc.set;
      Object.defineProperty(HTMLMediaElement.prototype, 'src', {
        ...srcDesc,
        set(value) {
          try {
            if (value && typeof value === 'string' && /^https?:/i.test(value)) {
              notifyUrl(value, { via: 'src-setter', tag: this.tagName });
            }
          } catch (e) { /* swallow */ }
          return origSet.call(this, value);
        },
      });
    }
  } catch (e) { /* property not writable on this browser — skip */ }

  // ── 3. Intercept XMLHttpRequest ───────────────────────────────────────────
  const origXhrOpen = XMLHttpRequest.prototype.open;
  const xhrUrls = new WeakMap();

  XMLHttpRequest.prototype.open = function (method, url) {
    try {
      if (url && typeof url === 'string') {
        const resolved = new URL(url, location.href).href;
        xhrUrls.set(this, resolved);
      }
    } catch (e) { /* swallow */ }
    return origXhrOpen.apply(this, arguments);
  };

  const origXhrSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function () {
    try {
      const url = xhrUrls.get(this);
      if (url && looksLikeMedia(url)) {
        notifyUrl(url, { via: 'xhr' });
      }
      // Also check Content-Type on response
      this.addEventListener('load', function onLoad() {
        try {
          const ct = this.getResponseHeader('Content-Type');
          const url2 = xhrUrls.get(this) || this.responseURL;
          if (url2 && looksLikeMediaContentType(ct)) {
            notifyUrl(url2, { via: 'xhr-ct', contentType: ct });
          }
          // Twitter: the media JSON is in the response body, not a media request.
          if (url2 && isTwitterApiUrl(url2)) {
            const rt = this.responseType;
            let body = null;
            if (rt === '' || rt === 'text') {
              body = this.responseText || '';
            } else if (rt === 'json' && this.response) {
              // responseType 'json' gives a parsed object — re-serialize it.
              try { body = JSON.stringify(this.response); } catch (e) { body = null; }
            }
            if (body) notifyTwitterMp4s(body, 'twitter-xhr');
          }
          // SPA data APIs embed the real master playlist URLs in JSON bodies
          // (mindgeek releases, CMS player configs) — often BEFORE the
          // player's own manifest XHR, and independent of it entirely.
          if (url2 && !isSegmentUrl(url2)) {
            try {
              const rt = this.responseType;
              if (rt === '' || rt === 'text') {
                const ct2 = String(ct || '');
                if (!ct2 || /json|javascript|text\/plain|xml/i.test(ct2)) {
                  notifyManifestsInBody(this.responseText, 'xhr-json');
                }
              }
            } catch (e) { /* responseText unavailable — skip */ }
          }
        } catch (e) { /* swallow */ }
      }, { once: true });
    } catch (e) { /* swallow */ }
    return origXhrSend.apply(this, arguments);
  };

  // ── 4. Intercept fetch ────────────────────────────────────────────────────
  const origFetch = window.fetch;

  window.fetch = function (input, init) {
    let url = null;
    try {
      if (typeof input === 'string') {
        url = new URL(input, location.href).href;
      } else if (input && input.url) {
        url = new URL(input.url, location.href).href;
      }
    } catch (e) { /* swallow */ }

    if (url && looksLikeMedia(url)) {
      notifyUrl(url, { via: 'fetch' });
    }

    const result = origFetch.apply(this, arguments);

    // Check response Content-Type for media
    if (url) {
      result.then(resp => {
        try {
          const ct = resp.headers.get('Content-Type');
          const finalUrl = resp.url || url;
          if (looksLikeMediaContentType(ct)) {
            notifyUrl(finalUrl, { via: 'fetch-ct', contentType: ct });
          }
          // Twitter: the media JSON is in the GraphQL response body. Clone so we
          // don't consume the stream the page's player is still reading. Only
          // bother for JSON responses (cheap gate — Twitter GraphQL is JSON).
          if ((isTwitterApiUrl(finalUrl) || isTwitterApiUrl(url)) && ct && /json/i.test(ct)) {
            try {
              const cloned = resp.clone();
              cloned.text()
                .then(body => notifyTwitterMp4s(body, 'twitter-graphql'))
                .catch(() => { /* swallow */ });
            } catch (e) { /* swallow */ }
          }
          // Generic manifest-in-JSON scan (see notifyManifestsInBody) — the
          // same clone trick, bounded by its own gates. Text-typed responses
          // only; media/segment downloads skip on both the URL and CT gate.
          if (!isSegmentUrl(finalUrl) && (!ct || /json|javascript|text\/plain|xml/i.test(ct))) {
            try {
              const cloned2 = resp.clone();
              cloned2.text()
                .then(body => notifyManifestsInBody(body, 'fetch-json'))
                .catch(() => { /* swallow */ });
            } catch (e) { /* swallow */ }
          }
        } catch (e) { /* swallow */ }
      }).catch(() => { /* swallow */ });
    }

    return result;
  };

  // ── 5. Intercept <source> element src setting ─────────────────────────────
  try {
    const sourceSrcDesc = Object.getOwnPropertyDescriptor(HTMLSourceElement.prototype, 'src');
    if (sourceSrcDesc && sourceSrcDesc.set) {
      const origSourceSet = sourceSrcDesc.set;
      Object.defineProperty(HTMLSourceElement.prototype, 'src', {
        ...sourceSrcDesc,
        set(value) {
          try {
            if (value && typeof value === 'string' && /^https?:/i.test(value)) {
              notifyUrl(value, { via: 'source-src' });
            }
          } catch (e) { /* swallow */ }
          return origSourceSet.call(this, value);
        },
      });
    }
  } catch (e) { /* swallow */ }

  // ── 6. Expose known-player extraction helpers ─────────────────────────────
  // These run in the MAIN world where page JS objects are accessible.
  // Called on-demand by the content script via postMessage.

  function extractPlayerSources() {
    const sources = [];

    // JW Player
    try {
      if (typeof jwplayer === 'function') {
        const inst = jwplayer();
        if (inst && typeof inst.getPlaylistItem === 'function') {
          const item = inst.getPlaylistItem();
          if (item) {
            (item.sources || [item]).forEach(s => {
              if (s.file) sources.push({ url: s.file, via: 'jwplayer', label: s.label || '' });
            });
            if (item.file) sources.push({ url: item.file, via: 'jwplayer' });
          }
        }
      }
    } catch (e) { /* swallow */ }

    // Video.js
    try {
      if (typeof videojs === 'function') {
        const players = videojs.getAllPlayers ? videojs.getAllPlayers() : [];
        players.forEach(p => {
          try {
            const srcs = p.currentSources ? p.currentSources() : (p.currentSource ? [p.currentSource()] : []);
            srcs.forEach(s => {
              if (s.src) sources.push({ url: s.src, via: 'videojs', type: s.type || '' });
            });
          } catch (e) { /* swallow */ }
        });
      }
    } catch (e) { /* swallow */ }

    // Plyr
    try {
      if (typeof Plyr !== 'undefined') {
        document.querySelectorAll('.plyr').forEach(el => {
          const p = el.__plyr || el.plyr;
          if (p && p.source && p.source.sources) {
            p.source.sources.forEach(s => {
              if (s.src) sources.push({ url: s.src, via: 'plyr' });
            });
          }
        });
      }
    } catch (e) { /* swallow */ }

    // Flowplayer
    try {
      if (typeof flowplayer === 'function') {
        const fp = flowplayer();
        if (fp && fp.video && fp.video.src) {
          sources.push({ url: fp.video.src, via: 'flowplayer' });
        }
      }
    } catch (e) { /* swallow */ }

    // Clappr
    try {
      if (typeof Clappr !== 'undefined') {
        document.querySelectorAll('[data-clappr]').forEach(el => {
          const p = el.__clappr;
          if (p && p.options && p.options.source) {
            sources.push({ url: p.options.source, via: 'clappr' });
          }
        });
      }
    } catch (e) { /* swallow */ }

    // Generic: scan window for known player config patterns
    try {
      // Many sites expose a global config object
      const configKeys = ['playerConfig', 'videoConfig', 'embedConfig', 'mediaConfig'];
      configKeys.forEach(key => {
        const cfg = window[key];
        if (cfg && typeof cfg === 'object') {
          const candidates = [cfg.url, cfg.src, cfg.source, cfg.file, cfg.stream,
                              cfg.videoUrl, cfg.video_url, cfg.streamUrl, cfg.stream_url,
                              cfg.mp4, cfg.hls, cfg.dash, cfg.m3u8];
          candidates.forEach(c => {
            if (c && typeof c === 'string' && /^https?:/i.test(c)) {
              sources.push({ url: c, via: 'globalConfig:' + key });
            }
          });
        }
      });
    } catch (e) { /* swallow */ }

    return sources;
  }

  // Listen for extraction requests from the content script
  window.addEventListener('message', (e) => {
    if (e.data && e.data.source === 'aidm-content' && e.data.type === 'extract-players') {
      const sources = extractPlayerSources();
      postToContentScript('player-sources', { sources });
    }
  });

  // ── 7. Native download clicks (<a download>, KVS "Download" buttons) ─────
  // The browser's own download path never passes through our fetch/XHR hooks,
  // so capture the click here, in the MAIN world's capture phase — before the
  // page's handlers can preventDefault()/stopImmediatePropagation() it. This
  // catches members-area file URLs that carry no .mp4 extension (KVS
  // /get_file/<hash>, /dwnl/) plus the intended filename from `download=`.
  const DL_LINK_RE = /\/get_file\/|\/dwnl\/|\.(mp4|m4v|webm|mkv|mov|zip|rar|7z|ts|m3u8)(\?|#|$)/i;
  document.addEventListener('click', (e) => {
    try {
      // A synthetic click is the page forging a "user grabbed this file" —
      // only real user gestures may enqueue download links.
      if (!e.isTrusted) return;
      const t = e.target;
      const a = t && t.closest ? t.closest('a[href], area[href]') : null;
      if (!a || !a.href) return;
      const isDownloadAttr = a.hasAttribute('download');
      // Generated-file blobs (ChatGPT/Gemini/Perplexity) have no HTTP URL.
      // Accept them ONLY when the anchor explicitly carries `download` AND
      // we announced that blob at creation time — never a random page blob.
      const isFileBlob = /^blob:/i.test(a.href) && isDownloadAttr && fileBlobUrls.has(a.href);
      if (!isFileBlob && !/^https?:/i.test(a.href)) return;
      if (!isDownloadAttr && !DL_LINK_RE.test(a.href)) return;
      postToContentScript('download-link', {
        url: a.href,
        filename: (a.getAttribute('download') || '').trim() || undefined,
        fileBlob: isFileBlob || undefined,
      });
    } catch (err) { /* swallow */ }
  }, true);

  // ── 8. Auto-scan on media events ──────────────────────────────────────────
  // When any video starts playing, try to extract player sources
  document.addEventListener('playing', () => {
    try {
      // Media activity again — resume the idle-stopped periodic sweeps.
      startPerfSweeps();
      const sources = extractPlayerSources();
      sources.forEach(s => notifyUrl(s.url, { via: s.via }));
    } catch (e) { /* swallow */ }
  }, true);

  // Sweep periodically so media that loaded before our hooks were installed,
  // or via a path we don't patch, still gets picked up. On idle pages the
  // 3s sweep used to poll the performance timeline forever; stop it after
  // ~10 consecutive passes with nothing new and resume on any media event
  // ('playing' above) or SPA navigation (onSpaNavigation).
  let perfSweepTimer = null;
  let perfSweepIdlePasses = 0;
  const PERF_SWEEP_IDLE_MAX = 10;
  function startPerfSweeps() {
    perfSweepIdlePasses = 0;
    if (perfSweepTimer != null) return;
    try {
      perfSweepTimer = setInterval(() => {
        const before = sentUrls.size;
        scanPerformanceResources();
        if (sentUrls.size > before) {
          perfSweepIdlePasses = 0;
        } else if (++perfSweepIdlePasses >= PERF_SWEEP_IDLE_MAX) {
          clearInterval(perfSweepTimer);
          perfSweepTimer = null;
        }
      }, 3000);
    } catch (e) { perfSweepTimer = null; }
  }
  try {
    startPerfSweeps();
    setTimeout(scanPerformanceResources, 1500);
  } catch (e) { /* swallow */ }
}
