/**
 * AiDM Chrome Extension - Background Service Worker v2
 * Intercepts ALL browser downloads and routes them to AiDM
 * Detects video streams with quality/resolution/size metadata
 */

// The MAIN-world interceptor is injected by this worker (not declared in the
// manifest) so each frame can be handed a nonce the page cannot read. Classic
// service worker, so importScripts is available synchronously.
importScripts('interceptor.js');

// The desktop server binds 127.0.0.1:18765 but walks UPWARDS if that port is
// already taken (a second AiDM instance, a leftover socket). A hardcoded
// origin then silently fails every request even while the app is running — so
// the extension probes the small candidate range and remembers the live base.
// AIDM_API_BASE is the single source of truth for every call site.
const AIDM_BASE_PORT = 18765;
const AIDM_PORT_SPAN = 8;
let AIDM_API_BASE = `http://127.0.0.1:${AIDM_BASE_PORT}`;
let aidmProbePromise = null;

// Resolve the real live base by polling each candidate port's /api/status.
// Concurrent callers share one probe. Returns the base URL or null.
function discoverAidmBase() {
  if (aidmProbePromise) return aidmProbePromise;
  const tryOne = async (port) => {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/status`, { signal: AbortSignal.timeout(1200) });
      if (!r.ok) return null;
      const j = await r.json().catch(() => ({}));
      return j && j.status === 'running' ? `http://127.0.0.1:${port}` : null;
    } catch (e) {
      return null;
    }
  };
  aidmProbePromise = (async () => {
    // Current base first (the common single-instance case), then the rest.
    const current = await tryOne(Number(new URL(AIDM_API_BASE).port) || AIDM_BASE_PORT);
    if (current) return current;
    const ports = [];
    for (let p = AIDM_BASE_PORT; p < AIDM_BASE_PORT + AIDM_PORT_SPAN; p++) ports.push(p);
    const found = await Promise.all(ports.map(tryOne));
    const base = found.find(Boolean) || null;
    if (base) AIDM_API_BASE = base;
    return base;
  })().finally(() => { aidmProbePromise = null; });
  return aidmProbePromise;
}

let isConnected = false;
let interceptedCount = 0;
let settings = {
  askLocationEveryTime: false,
  categoryPaths: {},
  browserIntegration: true,
  // Browser-takeover controls (v4.3.0, original AiDM implementation):
  // take every download by default; restrict via the type list / site list.
  // Default type list mirrors DEFAULT_INTERCEPT_TYPES in src/scheduler.js —
  // keep the two in sync. The desktop pushes its own values on connect.
  interceptAll: true,
  interceptFileTypes: ['exe', 'msi', 'msix', 'zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz', 'iso', 'pdf', 'mp3', 'wav', 'flac', 'aac', 'ogg', 'm4a', 'opus', 'wma', 'mp4', 'mkv', 'avi', 'mov', 'wmv', 'webm', 'flv', 'm4v', 'ts', 'jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp'],
  excludedSites: [],
  forceTakeoverKey: 'Shift',
};

// Transient takeover hotkey state, fed by the content script's key tracker.
// Timestamps (epoch ms); entries expire after a few seconds so a stuck key
// can never hijack downloads forever.
let keyPreventAt = 0;
let keyForceAt = 0;
const KEY_STATE_TTL_MS = 4000;

// ── Stream sniffing (webRequest) ─────────────────────────────────────────────
// Catches manifests / media that page-level scans miss: players (Nubiles,
// Xtream, …) load .m3u8/.mp4 over XHR/fetch with no plain <video src>.
const STREAM_REQ_RE = /\.(m3u8|mpd|mp4|m4v|webm|mkv|mov|ts|m4s|key|akamai)($|\?|#)/i;
const STREAM_PATH_RE = /videoplayback|\/live\/|\/movie\/|\/series\/|\/hls\/|\/get_file\/|\/get_video\?|\/mp4\/|\.akamaihd\.net|\/secure\/|\/videos?\//i;
// Facebook / Instagram serve video from fbcdn/scontent, often WITHOUT a file
// extension (…/v/t59.4756-21/…?oh=…&oe=…&bytestart=…). Without these patterns
// the webRequest sniffer never saw Facebook video at all.
const FB_HOST_RE = /fbcdn\.net|scontent\.|facebook\.com|fb\.com|instagram\.com|cdninstagram\.com/i;
const FB_PATH_RE = /\/v\/t|video\.php|watchparty|\/reel|\/watch\/|playable|bytestart|\/dash\/|\/hls\//i;
// DASH/HLS media segments (…seg-3.m4s, …chunklist…, …frag12.ts) are not
// playable files — offering each one as a "download link" is exactly how a
// single playing video used to explode into dozens of duplicate rows.
// NOTE: a SINGLE ?bytestart=N on a Facebook fbcdn URL is NOT a segment — it
// is a byte-slice of the full progressive MP4 and is rewritten to the full
// file via stripFbRange() before dedup/download. Only repeated bytestart
// params (an MSE slice-chain artefact) count as a segment here.
// init[-_]*.mp4: mindgeek init segments (init-v1-a1.mp4) — keep in sync
// with SEGMENT_RE in content.js / interceptor.js.
const SEGMENT_URL_RE = /\.m4s($|\?|#|;)|init\.mp4($|\?|#)|init[-_][^/?#]*\.mp4($|\?|#)|seg-?\d+|chunklist|chunk-?store|fragment|frag-?\d+|\/range\/|bytestart=\d+.*&.*bytestart/i;

function isSegmentUrl(u) {
  if (!u || typeof u !== 'string') return false;
  // .m4s is ALWAYS a DASH segment, never a playable file.
  if (/\.m4s($|\?|#|;)/i.test(u)) return true;
  // Facebook ?bytestart=N range-slices are recoverable (stripFbRange rewrites
  // them to the full progressive MP4 before dedup/download) — never drop a
  // single-slice URL here.
  if (/bytestart=\d+/i.test(u) && /fbcdn\.net|scontent\.|facebook\.com|cdninstagram\.com/i.test(u) && !/bytestart=\d+.*&.*bytestart/i.test(u)) return false;
  // Twitter/X HLS chunks are plain .ts with no seg/chunk keywords — there is
  // no progressive .ts on twimg, so treat them all as segments.
  if (/\.ts($|\?|#|;)/i.test(u) && /twimg\.com/i.test(u)) return true;
  // .ts is a segment when it looks like one (playlist chunks); a bare .ts
  // progressive file is rare but playable, so require a segment keyword.
  if (/\.ts($|\?|#|;)/i.test(u) && /seg|chunk|frag|part|range|hls|dash|playlist|media|sq_|index|seq/i.test(u)) return true;
  if (SEGMENT_URL_RE.test(u)) return true;
  return false;
}

// Twitter / X: the player polls …/pu/pl/…m3u8?tag=… every few seconds while a
// video plays. Each poll looks like a new stream, so one video explodes into
// 100+ capsule rows. Those playlists are AES-128 encrypted (the engine
// refuses them) — the downloadable assets are the …/pu/vid/….mp4 variants
// extracted from GraphQL JSON / resolved via the syndication API instead.
function isTwitterPlaylistUrl(u) {
  if (!u || typeof u !== 'string') return false;
  if (!/video\.twimg\.com|pbs\.twimg\.com|t\.twimg\.com/i.test(u)) return false;
  return /\/pl\//i.test(u) || /\.(m3u8|mpd)(\?|#|$|;)/i.test(u);
}

const tabStreams = new Map(); // tabId -> [{ url, time }]
const tabNavAt = new Map();   // tabId -> epoch ms of the tab's last navigation start
const STREAM_KEEP_MS = 10 * 60 * 1000;
const STREAM_MAX = 80;

function noteTabStream(tabId, url) {
  if (tabId == null || tabId < 0 || !url || !/^https?:/i.test(url)) return;
  if (url.startsWith(AIDM_API_BASE)) return;
  // Never offer raw media segments as downloadable links. Facebook
  // ?bytestart=N slices are rewritten to the full-file URL FIRST so all
  // slices collapse into the one playable progressive MP4.
  try { url = stripFbRange(url); } catch {}
  if (isSegmentUrl(url)) return;
  // Twitter/X HLS playlists are encrypted and re-polled with rotating ?tag= —
  // never offer them; the MP4 variants are resolved separately.
  if (isTwitterPlaylistUrl(url)) return;
  // Twitter/X strict whitelist: only direct …/pu/vid/….mp4 variants are
  // downloadable — chunks, playlists and thumbs must never become rows.
  if (/video\.twimg\.com|pbs\.twimg\.com|t\.twimg\.com/i.test(url) &&
      !(/\.mp4(\?|#|$)/i.test(url) && /\/vid\/|ext_tw_video|amplify_video/i.test(url))) return;
  let list = tabStreams.get(tabId);
  if (!list) { list = []; tabStreams.set(tabId, list); }
  if (list.some(e => e.url === url)) return;
  // Token-normalized dedup: the same Facebook/CDN file with a rotated
  // ?oh=/&oe= signature must not stack as a second row.
  const n = normalizeSentUrl(url);
  if (n && list.some(e => normalizeSentUrl(e.url) === n)) return;
  list.unshift({ url, time: Date.now() });
  if (list.length > STREAM_MAX) list.length = STREAM_MAX;
  schedulePersist();
}

// ── Exact media-request matching + header capture ──────────────────────────
// Pure functions (test/browser-engine.js + test/facebook-junk.js extract the
// SHIPPED definitions).
// `store` is injected so tests run without extension state.

/**
 * True for media resources and streaming paths (incl. extensionless
 * Facebook/video URLs that never match the extension regex).
 */
function isMediaRequestUrl(u, type) {
  u = u || '';
  if (type === 'media') return true;
  if (STREAM_REQ_RE.test(u) || STREAM_PATH_RE.test(u)) return true;
  // Facebook: extensionless fbcdn video URLs (/v/t…, bytestart, dash/hls)
  // never match the extension regex, so match host+path explicitly.
  return FB_HOST_RE.test(u) && (STREAM_REQ_RE.test(u) || FB_PATH_RE.test(u) || /\/v\//i.test(u));
}

const CAPTURE_TTL_MS = 10 * 60 * 1000;
const CAPTURE_MAX = 200;

/** Record the browser's exact request headers for a media URL. */
function noteCapturedRequest(store, details) {
  if (!store || !details || !details.url) return;
  const map = {};
  for (const h of details.requestHeaders || []) {
    if (h && h.name) map[String(h.name).toLowerCase()] = String(h.value == null ? '' : h.value);
  }
  const entry = {
    cookie: map['cookie'] || '',
    referer: map['referer'] || '',
    origin: map['origin'] || '',
    userAgent: map['user-agent'] || '',
    tabId: details.tabId,
    time: Date.now(),
  };
  store.set(details.url, entry);
  // Same URL without fragment resolves to the same entry.
  try {
    const noFrag = details.url.split('#')[0];
    if (noFrag !== details.url) store.set(noFrag, entry);
  } catch (e) {}
  if (store.size > CAPTURE_MAX) {
    store.delete(store.keys().next().value);
  }
}

/**
 * Best captured header set for a download URL: exact match, then
 * fragment-stripped, then same-file (query-agnostic) match for token-rotated
 * URLs. Stale entries (older than CAPTURE_TTL_MS) are skipped.
 */
function getCapturedRequest(store, url) {
  if (!store || !url) return null;
  const fresh = (e) => e && (Date.now() - (e.time || 0) < CAPTURE_TTL_MS);
  const direct = store.get(url);
  if (fresh(direct)) return direct;
  try {
    const noFrag = String(url).split('#')[0];
    const byFrag = store.get(noFrag);
    if (fresh(byFrag)) return byFrag;
    const base = String(url).split('?')[0];
    for (const [k, v] of store) {
      if (fresh(v) && String(k).split('?')[0] === base) return v;
    }
  } catch (e) {}
  return null;
}

// Exact browser header sets keyed by media URL (see noteCapturedRequest).
const capturedReqHeaders = new Map();

/**
 * Register a DERIVED URL under its source's captured browser headers so the
 * desktop replays the real Referer/Origin/UA/Cookie set for it too. Needed
 * for URLs the browser never requested itself: HLS variant playlists parsed
 * out of a master, and reconstructed master URLs (see
 * reconstructMasterCandidates) — without this they fell back to the CDN's
 * own origin as Referer, which strict CDNs reject outright.
 */
function copyCapturedRequest(sourceUrl, urls) {
  if (!sourceUrl || !Array.isArray(urls) || !urls.length) return;
  const entry = getCapturedRequest(capturedReqHeaders, sourceUrl);
  if (!entry) return;
  for (const u of urls) {
    if (u && /^https?:/i.test(u) && !capturedReqHeaders.has(u)) {
      capturedReqHeaders.set(u, { ...entry, time: Date.now() });
    }
  }
  if (capturedReqHeaders.size > CAPTURE_MAX) {
    capturedReqHeaders.delete(capturedReqHeaders.keys().next().value);
  }
}

// Tabs with recent segmented-stream (DASH) traffic: tabId -> epoch ms.
// Lets the capsule show an honest "protected" row instead of junk when a
// blob-playing video has no direct file. Pure helpers below.
const tabDashActive = new Map();
const DASH_ACTIVE_TTL_MS = 5 * 60 * 1000;

/** DASH-only signals: segmented traffic the engine cannot save as a file. */
function isDashSignalUrl(u) {
  if (!u || typeof u !== 'string' || !/^https?:/i.test(u)) return false;
  return /\.m4s($|\?|#|;)|^[^?#]*init\.mp4($|\?|#)|\.mpd(\?|#|$)|\/dash\//i.test(u);
}

/** Record DASH activity for a tab (injected store for tests). */
function noteDashActive(store, tabId) {
  if (!store || tabId == null || tabId < 0) return;
  store.set(tabId, Date.now());
  if (store.size > 500) store.delete(store.keys().next().value);
}

/** Fresh DASH activity for a tab (injected store for tests). */
function isDashActiveTab(store, tabId) {
  if (!store || tabId == null) return false;
  const t = store.get(tabId) || 0;
  return t > 0 && (Date.now() - t < DASH_ACTIVE_TTL_MS);
}

/**
 * Not-a-video verdict (mirrors dropVideoCandidate in content.js — keep the
 * two in sync; test/facebook-junk.js asserts parity). Audio-typed responses
 * complete fine but contain no video track. EXCEPTION: HLS/DASH playlists
 * legitimately ship with the legacy Apple types (audio/x-mpegurl,
 * audio/mpegurl) — a manifest is NOT an audio rendition; classifying it as
 * 'audio' deleted every sniffed master/variant row while the pill badge kept
 * counting them ("badge 6 · 0 downloadable links", members.nubiles-porn.com,
 * 2026-11-23).
 */
function dropVideoCandidate(o) {
  const ct = String((o && o.contentType) || '');
  // Playlists ship with the legacy Apple types (audio/x-mpegurl,
  // audio/mpegurl) on many CDNs — a manifest is NOT an audio rendition.
  // Inline check: the shipped-code tests extract this function alone.
  if (/^audio\//i.test(ct) &&
      !/\.(m3u8|mpd)(\?|#|$)/i.test(String((o && o.url) || ''))) return 'audio';
  if (o && o.probed) {
    if (!o.hasVideo) return 'audio';
    const dur = Number(o.durationSec) || 0;
    const size = Number(o.sizeBytes) || 0;
    if (dur > 0 && dur < 2 && size > 0 && size < 1048576) return 'preview';
  }
  return null;
}

try {
  chrome.webRequest.onBeforeRequest.addListener(
    (details) => {
      if (isMediaRequestUrl(details.url, details.type)) {
        noteTabStream(details.tabId, details.url);
      }
      // DASH beacons: segmented-stream traffic (never directly downloadable)
      // marks the tab, so the capsule can show an honest "protected" state
      // instead of junk rows when no direct file exists.
      try {
        if (details.tabId != null && details.tabId >= 0 && isDashSignalUrl(details.url)) {
          noteDashActive(tabDashActive, details.tabId);
        }
      } catch (e) {}
    },
    { urls: ['<all_urls>'] }
  );

  // Exact request-header capture (v4.3.2, original AiDM implementation).
  // Premium/hotlink CDNs validate the full set the browser used while the
  // video played (Cookie + Referer + Origin + UA together) — guessing those
  // values later is what makes "browser works, downloader gets 403" happen.
  // Captured sets are replayed verbatim on the desktop download.
  chrome.webRequest.onBeforeSendHeaders.addListener(
    (details) => {
      try {
        if (details.tabId == null || details.tabId < 0) return;
        if (!isMediaRequestUrl(details.url, details.type)) return;
        noteCapturedRequest(capturedReqHeaders, details);
        schedulePersist();
      } catch (e) { /* never break page traffic for bookkeeping */ }
    },
    { urls: ['<all_urls>'] },
    ['requestHeaders']
  );

  chrome.webRequest.onHeadersReceived.addListener(
    (details) => {
      const u = details.url || '';
      if (!u || !/^https?:/i.test(u) || u.startsWith(AIDM_API_BASE)) return;
      const hs = details.responseHeaders;
      if (!hs) return;
      let ct = '';
      let cl = null;
      let cd = '';
      for (const h of hs) {
        const n = (h.name || '').toLowerCase();
        if (n === 'content-type') ct = (h.value || '').toLowerCase();
        else if (n === 'content-length') { const v = parseInt(h.value, 10); if (v > 0) cl = v; }
        else if (n === 'content-disposition') cd = h.value || '';
      }
      const isMediaCt = ct.startsWith('video/') || ct.startsWith('audio/') ||
        ct.includes('application/vnd.apple.mpegurl') ||
        ct.includes('application/x-mpegurl') ||
        ct.includes('application/dash+xml');
      const cdName = cd ? parseContentDispositionFilename(cd) : null;
      // Native-style download: the server marks it as an attachment and/or
      // names a media file (KVS members areas answer /get_file/ this way).
      const isAttachment = /attachment/i.test(cd);
      const mediaNamed = !!cdName && /\.(mp4|m4v|webm|mkv|mov|ts|m4s|m3u8|mpd|zip|rar|7z)(\?|#|$)/i.test(cdName);
      if (isMediaCt) noteTabStream(details.tabId, u);
      if (isAttachment && (isMediaCt || mediaNamed || /octet-stream/.test(ct))) {
        noteTabStream(details.tabId, u);
      }
      if (cdName || isMediaCt || isAttachment) {
        noteStreamMeta(u, { filename: cdName, size: cl, contentType: ct });
      }
    },
    { urls: ['<all_urls>'] },
    ['responseHeaders']
  );
} catch (e) { /* webRequest unavailable — page scan still works */ }

try {
  chrome.tabs.onRemoved.addListener((tabId) => {
    tabStreams.delete(tabId);
    tabDashActive.delete(tabId);
    // Per-tab state must go with the tab — these maps were never cleaned
    // and grew for the whole browser session.
    tabNavAt.delete(tabId);
    pruneResolvedCaches();
    forgetInterceptorFrames(tabId);
    schedulePersist();
  });
} catch (e) {}

// A closed window takes its tabs with it; tabs.onRemoved normally fires per
// tab, but prune defensively so no orphan per-tab state survives a window
// close (fix paired with the debounced session persistence below).
try {
  chrome.windows.onRemoved.addListener(() => {
    (async () => {
      try {
        const tabs = await chrome.tabs.query({});
        const alive = new Set((tabs || []).map(t => t.id));
        for (const tabId of [...tabStreams.keys()]) if (!alive.has(tabId)) tabStreams.delete(tabId);
        for (const tabId of [...tabNavAt.keys()]) if (!alive.has(tabId)) tabNavAt.delete(tabId);
        for (const tabId of [...tabDashActive.keys()]) if (!alive.has(tabId)) tabDashActive.delete(tabId);
        schedulePersist();
      } catch (e) { /* tabs API unavailable */ }
    })();
  });
} catch (e) {}

// ── Twitter / X tweet pages ────────────────────────────────────────────────
// X does not expose the direct MP4 URLs to the page (they live in GraphQL /
// syndication metadata), and the syndication endpoint is CORS-restricted to
// platform.twitter.com so page JS can't read it. Instead of sniffing, we hand
// the tweet URL to the AiDM app, which resolves the real MP4 variants
// server-side with no login required. This works even when the timeline JSON
// is server-rendered or compressed — the usual reason detection fails.
const TWEET_URL_RE = /^https?:\/\/(?:www\.|mobile\.)?(?:twitter\.com|x\.com)\/(?:i\/web\/)?(?:[^/]+\/)?status(?:es)?\/(\d{5,25})/i;
const resolvedTweets = new Map(); // tweetId -> last attempt time
const TWEET_RETRY_MS = 60 * 1000;

function maybeResolveTweet(url) {
  try {
    if (!url) return;
    const m = TWEET_URL_RE.exec(url);
    if (!m) return;
    const tweetId = m[1];
    const now = Date.now();
    const last = resolvedTweets.get(tweetId) || 0;
    if (now - last < TWEET_RETRY_MS) return;
    resolvedTweets.set(tweetId, now);

    fetch(`${AIDM_API_BASE}/api/resolve-twitter`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }),
    }).then(
      async (resp) => {
        try {
          const data = await resp.json();
          // Unresolvable right now (rate-limited, login-walled…) — allow a
          // retry instead of suppressing this tweet for a full minute.
          if (!data || data.success === false) resolvedTweets.delete(tweetId);
        } catch (e) { resolvedTweets.delete(tweetId); }
      },
      () => { resolvedTweets.delete(tweetId); } // app not running — retry later
    );
  } catch (e) { /* swallow */ }
}

// ── Facebook / Instagram watch pages ───────────────────────────────────────
// Same handoff as tweets: the desktop resolves the page server-side into
// fresh progressive MP4s (see src/facebook-resolver.js). The extension passes
// the browser's session cookies along so login-walled videos resolve too.
const FB_PAGE_URL_RE = /^https?:\/\/(?:www\.|m\.|web\.)?facebook\.com\/(?:watch|reel|share\/v|video\.php|story\.php|[^/]+\/videos)/i;
const FB_SHORT_URL_RE = /^https?:\/\/fb\.watch\//i;
const IG_PAGE_URL_RE = /^https?:\/\/(?:www\.)?instagram\.com\/(?:reel|p|tv)\//i;
const resolvedFbPages = new Map(); // pageUrl -> last attempt time
const FB_RETRY_MS = 60 * 1000;

function isFacebookPageUrl(url) {
  if (!url || typeof url !== 'string') return false;
  return FB_PAGE_URL_RE.test(url) || FB_SHORT_URL_RE.test(url) || IG_PAGE_URL_RE.test(url);
}

function maybeResolveFacebook(url) {
  try {
    if (!url || !isFacebookPageUrl(url)) return;
    const key = url.split('#')[0];
    const now = Date.now();
    const last = resolvedFbPages.get(key) || 0;
    if (now - last < FB_RETRY_MS) return;
    resolvedFbPages.set(key, now);

    (async () => {
      let cookies = null;
      try {
        const all = await collectCookies(new Set([url]));
        if (all.length) cookies = all.join('; ');
      } catch (e) { /* probe without cookies */ }
      try {
        const resp = await fetch(`${AIDM_API_BASE}/api/resolve-facebook`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url, cookies }),
        });
        const data = await resp.json().catch(() => null);
        if (!data || data.success === false) {
          // App unreachable or page unresolvable — allow a retry later
          // instead of suppressing this page for a full minute.
          resolvedFbPages.delete(key);
        }
      } catch (e) {
        resolvedFbPages.delete(key); // app not running — allow a retry later
      }
    })();
  } catch (e) { /* swallow */ }
}

// ── YouTube watch pages ────────────────────────────────────────────────────
// YouTube is the one site where the SNIFFED urls are useless to a download
// manager: the player fetches picture and sound as two separate signed DASH
// URLs (a saved file would be silent) and those links expire in minutes.
// So the extension hands the WATCH PAGE to the desktop instead, which
// resolves it with yt-dlp into real, merged qualities (with sound).
//
// When the user is signed in, forward only cookies Chrome would send to the
// primary YouTube origin, and only to AiDM's loopback resolver. This lets
// yt-dlp use the same session for bot/login checks; the resolver response does
// not echo cookies and the extension never sends them to a third-party host.
// Any *.youtube.com host — www / m / music / gaming … — plus youtube-nocookie
// embeds and youtu.be short links. The host must be followed by a path that
// pins ONE video: watch?v=…, /shorts/, /embed/, /live/, /v/, /e/, or /clip/
// (clip ids are long, hence their own branch). A lookalike such as
// www.youtube.com.evil.com cannot match: after the optional single label the
// literal "youtube.com" must be followed by "/".
const YT_PAGE_URL_RE = /^https?:\/\/(?:(?:[\w-]+\.)?youtube\.com\/(?:watch\?(?:[^#]*[?&])?v=|shorts\/|embed\/|live\/|v\/|e\/)[A-Za-z0-9_-]{11}|(?:[\w-]+\.)?youtube\.com\/clip\/[A-Za-z0-9_-]{16,}|(?:www\.)?youtube-nocookie\.com\/embed\/[A-Za-z0-9_-]{11}|youtu\.be\/[A-Za-z0-9_-]{11})/i;
const resolvedYtPages = new Map(); // pageUrl -> last attempt time
const YT_RETRY_MS = 60 * 1000;
function pruneResolvedCaches() {
  const cutoff = Date.now() - RESOLVED_TTL_MS;
  const prune = (m) => {
    for (const [k, t] of m) { if (typeof t === 'number' && t < cutoff) m.delete(k); }
  };
  try { prune(resolvedTweets); } catch (e) {}
  try { prune(resolvedFbPages); } catch (e) {}
  try { prune(resolvedYtPages); } catch (e) {}
}

function isYouTubePageUrl(url) {
  if (!url || typeof url !== 'string') return false;
  return YT_PAGE_URL_RE.test(url);
}

function maybeResolveYouTube(url) {
  try {
    if (!isYouTubePageUrl(url)) return;
    const key = url.split('#')[0];
    const now = Date.now();
    if (now - (resolvedYtPages.get(key) || 0) < YT_RETRY_MS) return;
    resolvedYtPages.set(key, now);

    (async () => {
      try {
        // Use the primary YouTube origin even for youtu.be / youtube-nocookie
        // pages: the session cookies belong to .youtube.com, not those hosts.
        // collectCookies uses getAll({url}) for this exact origin, avoiding a
        // broad google.com cookie dump or any unrelated browser credentials.
        let cookies = null;
        try {
          const all = await collectCookies(new Set(['https://www.youtube.com/']));
          if (all.length) {
            const header = all.join('; ');
            // Never truncate a credential header; omit it if unexpectedly huge.
            if (header.length <= 262144) cookies = header;
          }
        } catch (e) { /* resolve without browser session */ }
        const resp = await fetch(`${AIDM_API_BASE}/api/resolve-youtube`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url, cookies }),
        });
        const data = await resp.json().catch(() => null);
        if (!data || data.success === false) {
          // App unreachable or page unresolvable — allow a retry later
          // instead of suppressing this page for a full minute.
          resolvedYtPages.delete(key);
        }
      } catch (e) {
        resolvedYtPages.delete(key); // app not running — allow a retry later
      }
    })();
  } catch (e) { /* swallow */ }
}

try {
  chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    // A real navigation starts a fresh page → drop this tab's sniffed-stream
    // history. tabStreams is keyed by tabId and used to survive 10 minutes,
    // but without this clear the PREVIOUS site's media URLs kept resurfacing
    // in the capsule panel on every OTHER site opened in the same tab — one
    // stale, tokenized link (e.g. a mydaddy.cc video) that looked "hardcoded"
    // and whose download always failed (rotated/expired signature + wrong
    // Referer), making AiDM appear broken on those sites.
    if (changeInfo.status === 'loading') {
      tabStreams.delete(tabId);
      tabNavAt.set(tabId, Date.now());
      schedulePersist();
    }
    if (changeInfo.status === 'complete' && tab && tab.url) {
      maybeResolveTweet(tab.url);
      maybeResolveFacebook(tab.url);
      maybeResolveYouTube(tab.url);
    }
  });
} catch (e) { /* tabs API unavailable */ }

// X, Facebook and Instagram are single-page apps: moving from one tweet /
// video to the next uses history.pushState, which never fires tabs.onUpdated.
// Without this, auto-resolve only worked for full page loads (paste, reload)
// and silently missed every in-app navigation — the classic "AiDM doesn't
// detect Twitter/Facebook videos".
try {
  if (chrome.webNavigation && chrome.webNavigation.onHistoryStateUpdated) {
    chrome.webNavigation.onHistoryStateUpdated.addListener((details) => {
      try {
        if (!details || details.frameId !== 0 || !details.url) return;
        // SPA navigations get no tabs.onUpdated 'loading' either, so the
        // tab's sniffed-stream history must be dropped here too — otherwise
        // the previous page's tokenized links keep resurfacing in the
        // capsule panel on the next video (same mydaddy class of bug as the
        // full-navigation one).
        tabStreams.delete(details.tabId);
        tabNavAt.set(details.tabId, Date.now());
        schedulePersist();
        maybeResolveTweet(details.url);
        maybeResolveFacebook(details.url);
        maybeResolveYouTube(details.url);
      } catch (e) { /* swallow */ }
    });
  }
} catch (e) { /* webNavigation unavailable */ }

// Pure filtering for a tab's sniffed-stream history — extracted so the
// regression test (test/panel-freshness.js) exercises the SHIPPED logic.
// `since` drops anything captured BEFORE the current page load (epoch ms);
// `keepMs` drops anything older than the freshness window.
function filterTabStreams(list, now, since, keepMs) {
  return (list || [])
    .filter(e => !(keepMs > 0 && now - e.time >= keepMs))
    .filter(e => !(since > 0 && e.time < since))
    .map(e => e.url);
}

// Pure: anything served from googlevideo.com is dropped on EVERY page, not
// only on a YouTube tab. These are player-side streaming endpoints —
// /videoplayback (signed DASH tracks), /generate_204 (the connectivity probe
// that returns 204 0 bytes), /initplayback, /anything. The desktop refuses
// the same set unconditionally (guard in src/server.js) because saving one
// produced 31-byte "completed" files for /videoplayback and "HTTP 204 failed"
// rows for /generate_204. Offering one in the capsule can only ever be a
// dead click; on a YouTube page the real, MERGED qualities come from
// maybeResolveYouTube instead.
//
// It has to be unconditional: a YouTube player EMBEDDED in another site leaves
// the tab url pointing at that site, so any per-tab "is this YouTube?" flag is
// false exactly where the dead links are most tempting.
function dropYoutubeCdn(list) {
  if (!Array.isArray(list)) return list;
  return list.filter(v => {
    if (!v || !v.url) return true;
    try {
      return !/(^|\.)googlevideo\.com$/i.test(new URL(v.url).hostname || '');
    } catch (e) { return true; }   // unparseable: keep rather than silently drop
  });
}

function getTabStreams(tabId, since) {
  return dropYoutubeCdn(
    filterTabStreams(tabStreams.get(tabId), Date.now(), since, STREAM_KEEP_MS)
  );
}

// ── Response metadata (native download filename + exact size) ────────────────
// Content-Disposition is the name a native browser download would save the
// file as; Content-Length is its exact size. Captured per URL so the capsule
// panel/popup can show them and the desktop can reuse the same filename.
const streamMeta = new Map(); // url -> { filename, size, contentType, time }
const META_KEEP_MS = 10 * 60 * 1000;
const META_MAX = 300;

function noteStreamMeta(url, meta) {
  if (!url || !meta) return;
  streamMeta.set(url, { ...meta, time: Date.now() });
  if (streamMeta.size > META_MAX) {
    streamMeta.delete(streamMeta.keys().next().value);
  }
}

/** Parse `filename` / `filename*=UTF-8''…` out of a Content-Disposition value. */
function parseContentDispositionFilename(cd) {
  if (!cd || typeof cd !== 'string') return null;
  let name = null;
  const star = /filename\*\s*=\s*([^\s;]+)/i.exec(cd);
  if (star) {
    const raw = star[1].replace(/^UTF-8''/i, '').replace(/^"|"$/g, '');
    try { name = decodeURIComponent(raw); } catch (e) { name = raw; }
  }
  if (!name) {
    const plain = /filename\s*=\s*("[^"]*"|'[^']*'|[^;\s]+)/i.exec(cd);
    if (plain) name = plain[1].replace(/^["']|["']$/g, '').trim();
  }
  if (!name) return null;
  try { name = decodeURIComponent(name); } catch (e) {}
  // Strip any path components a misbehaving server might include.
  return name.split(/[\\/]/).pop() || null;
}

/** Fresh metadata for a URL (exact match; token-insensitive fallback). */
function getStreamMeta(url) {
  if (!url) return null;
  const now = Date.now();
  const m = streamMeta.get(url);
  if (m && now - m.time < META_KEEP_MS) return m;
  const n = normalizeSentUrl(url);
  if (!n) return null;
  for (const [k, v] of streamMeta) {
    if (now - v.time < META_KEEP_MS && normalizeSentUrl(k) === n) return v;
  }
  return null;
}

// ── Already-sent tracking (dedup) ────────────────────────────────────────────
// URLs handed to AiDM (exact + token-normalized) so the capsule/popup stop
// offering them and the manager never stacks a duplicate row.
// CONSERVATIVE set: only signature-class params are stripped on generic sites.
// Ultra-generic keys (t, ts, _, e, h, key, dl, tag…) frequently carry real
// content identity — stripping them everywhere merged distinct videos into
// one. The aggressive per-request CDN churn set is applied ONLY for known
// media CDN hosts, inside normalizeSentUrl below.
const TOKEN_PARAMS = new Set([
  'sig', 'signature', 'token', 'expires', 'hdnts', 'hdntl', 'auth', 'se',
]);

// Facebook edge-pool hosts rotate per request (video-ak-fbcdn-…, scontent-…,
// video-….fbcdn.net). Collapse them to a service class so the same file
// compares equal, while `efg`/`rl` (encode tag / rate level) are KEPT so SD
// and HD variants never merge into one row.
function fbCanonicalHost(h) {
  try {
    h = String(h || '').toLowerCase().replace(/\.$/, '');
    // PATH identifies the object; edge-pool hosts are interchangeable.
    if (/\.fbcdn\.net$/i.test(h)) return 'fbcdn.net';
    if (/cdninstagram\.com$/i.test(h)) return 'cdninstagram.com';
    return h;
  } catch { return String(h || '').toLowerCase(); }
}

// Keep only the PER-RENDITION fields of efg; `bhak` rotates per request and
// keeping the raw blob made one video explode into 99+ rows.
function fbEfgTag(efg) {
  try {
    const s = String(efg);
    let obj = null;
    if (s.charAt(0) === '{') { try { obj = JSON.parse(s); } catch (e) {} }
    if (!obj) {
      let b64 = s.replace(/-/g, '+').replace(/_/g, '/');
      while (b64.length % 4) b64 += '=';
      try { obj = JSON.parse(atob(b64)); } catch (e) { obj = null; }
    }
    if (!obj || typeof obj !== 'object') return null;
    const bits = [];
    if (obj.encode_tag != null) bits.push('tag:' + obj.encode_tag);
    if (obj.itag != null) bits.push('itag:' + obj.itag);
    if (obj.xw != null && obj.yh != null) bits.push('res:' + obj.xw + 'x' + obj.yh);
    return bits.length ? bits.join(',') : null;
  } catch (e) { return null; }
}

function fbEfgObj(efg) {
  try {
    const s = String(efg);
    let obj = null;
    if (s.charAt(0) === '{') { try { obj = JSON.parse(s); } catch (e) {} }
    if (!obj) {
      let b64 = s.replace(/-/g, '+').replace(/_/g, '/');
      while (b64.length % 4) b64 += '=';
      try { obj = JSON.parse(atob(b64)); } catch (e) { obj = null; }
    }
    return (obj && typeof obj === 'object') ? obj : null;
  } catch (e) { return null; }
}

// Facebook serves split DASH renditions as two extensionless .mp4 range URLs
// sharing an efg video_id: a video-only track and an audio-only track
// (encode_tag contains "audio"). Mirrors fbTrackKindOfUrl in content.js.
function fbTrackKindOfUrl(u) {
  try {
    const efg = new URL(String(u || '')).searchParams.get('efg');
    const obj = fbEfgObj(efg);
    if (!obj) return null;
    const tag = String(obj.encode_tag || '') + ' ' + String(obj.vencode_tag || '');
    if (!tag.trim()) return null;
    // Audio renditions are tagged by codec, often without the word "audio"
    // (dash_ln_heaac_vbr3, dash_aac_lc, dash_mp4a.40.2). Mirrors efgIsAudio.
    return /audio|heaac|aac[_-]|mp4a|opus|vorbis/i.test(tag) ? 'audio' : 'video';
  } catch (e) { return null; }
}

function fbVideoIdOfUrl(u) {
  try {
    const efg = new URL(String(u || '')).searchParams.get('efg');
    const obj = fbEfgObj(efg);
    return (obj && obj.video_id != null) ? String(obj.video_id) : null;
  } catch (e) { return null; }
}

function fbFileKey(u) {
  try {
    const x = new URL(String(u || '').trim());
    x.hash = '';
    x.hostname = fbCanonicalHost(x.hostname);
    let tail = x.pathname || '';
    const efg = x.searchParams.get('efg');
    if (efg) {
      const parsedEfg = fbEfgTag(efg);
      if (parsedEfg) tail += '|efg=' + parsedEfg;
    }
    if (/fbcdn\.net$/i.test(x.hostname) || /cdninstagram\.com$/i.test(x.hostname)) {
      const q = x.searchParams.get('vabr') || x.searchParams.get('rl') || '';
      if (q) tail += '|q=' + q;
    }
    return x.protocol + '//' + x.hostname + tail;
  } catch { return null; }
}

// ── Facebook presentation collapse ─────────────────────────────────────────
// The URL-level keys above stay untouched (dedup map, sent tracking, all
// regression tests). The quality-picker payload collapses on top of them:
// same canonical path + rendition tag + quality + resolution + size, so one
// file re-requested with rotated tokens renders as one row. Pure functions —
// test/facebook-panel.js extracts the SHIPPED definitions and asserts parity
// with the content-script and popup copies.

/** Canonical path identity of a Facebook media object (query-immune). */
function fbPathKey(u) {
  try {
    const x = new URL(String(u || ''));
    if (!FB_HOST_RE.test(x.hostname)) return null;
    return 'fbpath:' + fbCanonicalHost(x.hostname) + x.pathname;
  } catch (e) { return null; }
}

/** Stable rendition tag of a Facebook URL ('' when absent/unparseable). */
function fbEfgTagOfUrl(u) {
  try {
    const efg = new URL(String(u || '')).searchParams.get('efg');
    return fbEfgTag(efg) || '';
  } catch (e) { return ''; }
}

/**
 * Presentation collapse key. Non-Facebook URLs keep exact-key semantics so
 * other sites' behavior cannot change.
 */
function collapseRowKey(v) {
  const url = String((v && v.url) || '');
  if (!fbPathKey(url)) return 'u:' + (normalizeSentUrl(url) || url);
  // No `size` in the key: the same file probed at different moments can be
  // known vs unknown, and keying on it split one file into two rows.
  const q = (v && v.quality && v.quality !== 'unknown') ? v.quality : '?';
  const res = (v && v.resolution) || '?';
  return fbPathKey(url) + '|' + fbEfgTagOfUrl(url) + '|' + q + '|' + res;
}

/** Collapse same-file rows, merging known fields into the kept row. */
function collapseVideoRows(list) {
  const out = new Map();
  for (const v of list || []) {
    if (!v) continue;
    const k = collapseRowKey(v);
    const prev = out.get(k);
    if (!prev) { out.set(k, v); continue; }
    try {
      if (v.playing) prev.playing = true;
      if (!prev.filename && v.filename) prev.filename = v.filename;
      if (!prev.size && v.size) prev.size = v.size;
      if ((!prev.quality || prev.quality === 'unknown') && v.quality && v.quality !== 'unknown') {
        prev.quality = v.quality;
        if (v.resolution) prev.resolution = v.resolution;
      }
      if (!prev.resolution && v.resolution) prev.resolution = v.resolution;
    } catch (e) {}
  }
  return [...out.values()];
}

// ── Facebook range-strip ───────────────────────────────────────────────────
// ?bytestart=N / ?byteend=M turn a full progressive MP4 into a SLICE starting
// at byte N. The MSE player fetches the file in such slices; if AiDM saves
// the slice URL as-is, the file on disk is missing its ftyp/moov header and
// no player can open it ("downloaded video is not playing"). Stripping both
// params restores the full-file URL. Every OTHER param is auth (oh/oe/efg…)
// and must be KEPT for the download itself — only the compare key drops them.
function stripFbRange(u) {
  try {
    const s = String(u || '');
    if (!FB_HOST_RE.test(s)) return u;
    const x = new URL(s.trim());
    if (!x.searchParams.has('bytestart') && !x.searchParams.has('byteend')) return u;
    x.searchParams.delete('bytestart');
    x.searchParams.delete('byteend');
    return x.toString();
  } catch { return u; }
}

function normalizeSentUrl(u) {
  try {
    if (FB_HOST_RE.test(String(u || ''))) {
      const fk = fbFileKey(u);
      if (fk) return 'fb:' + fk;
    }
  } catch {}
  try {
    const x = new URL(String(u || '').trim());
    x.hash = '';
    x.hostname = x.hostname.toLowerCase();
    // Known media CDNs rotate an auth/cache-buster param on EVERY request for
    // the SAME file (fbcdn ?oh=&oe=, twimg ?tag=&container=, instagram). Strip
    // the aggressive set there so re-fetches dedup; on any other host keep the
    // conservative TOKEN_PARAMS so real query identity is never erased.
    let strip = TOKEN_PARAMS;
    if (/(?:^|\.)(?:fbcdn\.net|cdninstagram\.com|twimg\.com|instagram\.com)$/.test(x.hostname) || /scontent\./.test(x.hostname)) {
      // Cached on the function itself so this stays self-contained (the test
      // harnesses extract and eval exactly this definition).
      strip = normalizeSentUrl.__aggr || (normalizeSentUrl.__aggr = new Set([
        'token', 'tokens', 'sig', 'signature', 'sign', 'expires', 'expiry', 'exp',
        'e', 'h', 'hdnea', 'hdntl', 'hdnts', 'st', 'key', 'auth', 'authkey',
        'wmsauthsign', 'mst', 'access_token', 'token_expires', 'session', 'sid',
        'policy', 'token_hash', 'verify', 'md5', 't', 'ts', '_',
        'oh', 'oe', 'dl', 'rl', 'vabr', 'efg', 'bytestart', 'byteend',
        '_nc_ht', '_nc_cat', '_nc_ohc', '_nc_rid', '_nc_sid', 'ccb',
        'tag', 'container', 'containers',
      ]));
    }
    const params = Array.from(x.searchParams.entries())
      .filter(([k]) => !strip.has(k.toLowerCase()));
    params.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : 1));
    const qs = new URLSearchParams();
    params.forEach(([k, v]) => qs.append(k, v));
    x.search = qs.toString();
    return x.toString();
  } catch {
    return null;
  }
}

/**
 * Collect every cookie the browser would send for a set of URLs/hosts.
 * KVS members areas (Nubiles et al.) and Xtream/IPTV panels keep the session
 * cookie on the *parent* domain (`.nubiles-porn.com`, `.example.com`) while
 * the video URL is on a subdomain or a sibling CDN. A naive
 * `cookies.getAll({domain: cdnHost})` therefore misses the session cookie and
 * the desktop engine gets 403'd. We match by URL (the way the browser does it)
 * AND walk every parent label down to the registrable domain.
 *
 * For major multi-service platforms (Google, Microsoft, Facebook, etc.),
 * querying `cookies.getAll({domain: 'google.com'})` dumps hundreds of
 * unrelated cookies across all services and profiles (10KB–30KB+), triggering
 * HTTP 400 Bad Request from Google Front End (GFE) due to header size limits
 * and conflicting multi-account (/u/0/ vs /u/1/) session IDs. For these,
 * `cookies.getAll({ url })` matches the exact URL and account context cleanly.
 */
const BROAD_DOMAIN_COOKIE_SKIP_RE = /(^|\.)(google\.[a-z.]+|googleusercontent\.com|googleapis\.com|youtube\.com|facebook\.com|fbcdn\.net|instagram\.com|twitter\.com|x\.com|github\.com|microsoft\.com|live\.com|apple\.com|amazon\.com|cloudflare\.com)$/i;

/**
 * Cookies the browser would send for `hosts`. `topSite` (the page's own
 * origin, when known) additionally opens the PARTITIONED cookie jars: media
 * CDNs are third-party requests, and modern Chrome stores their cookies
 * (Cloudflare's cf_clearance/__cf_bm, KVS sessions) per top-level site
 * (CHIPS). The unpartitioned getAll alone is exactly the "browser plays it,
 * AiDM gets 403" bug.
 */
async function collectCookies(hosts, topSite) {
  const cookieSet = new Set();
  try {
    for (const h of hosts) {
      try {
        const url = h.startsWith('http') ? h : 'https://' + h + '/';
        (await chrome.cookies.getAll({ url })).forEach(c => cookieSet.add(c.name + '=' + c.value));
        if (topSite) {
          try {
            (await chrome.cookies.getAll({ url, partitionKey: { topLevelSite: topSite } }))
              .forEach(c => cookieSet.add(c.name + '=' + c.value));
          } catch (e) { /* older Chrome without the CHIPS API */ }
        }
      } catch (e) { /* CSP / no access */ }
    }
    const domains = new Set();
    for (const h of hosts) {
      try {
        const host = h.startsWith('http') ? new URL(h).hostname : h;
        if (BROAD_DOMAIN_COOKIE_SKIP_RE.test(host)) continue;
        const parts = host.split('.');
        for (let i = 0; i < parts.length - 1; i++) {
          const d = parts.slice(i).join('.');
          if (!BROAD_DOMAIN_COOKIE_SKIP_RE.test(d)) domains.add(d);
        }
      } catch (e) {}
    }
    for (const d of domains) {
      try {
        (await chrome.cookies.getAll({ domain: d })).forEach(c => cookieSet.add(c.name + '=' + c.value));
      } catch (e) {}
    }
  } catch (e) {}
  return [...cookieSet];
}

const sentExact = new Set();
const sentNorm = new Set();
const SENT_MAX = 1000;

function markSent(url) {
  if (!url) return;
  sentExact.add(url);
  const n = normalizeSentUrl(url);
  if (n) sentNorm.add(n);
  if (sentExact.size > SENT_MAX) sentExact.delete(sentExact.values().next().value);
  if (sentNorm.size > SENT_MAX) sentNorm.delete(sentNorm.values().next().value);
  schedulePersist();
}

function isSent(url) {
  if (!url) return false;
  if (sentExact.has(url)) return true;
  const n = normalizeSentUrl(url);
  return !!n && sentNorm.has(n);
}

// ── MV3 suspension persistence ─────────────────────────────────────────────
// Chrome kills this service worker after ~30s of idleness and every global
// above dies with it: the sent-URL dedup sets, the captured request headers,
// the per-tab stream history and the intercept counter all reset mid-session
// (duplicates re-appear in AiDM, header replay loses its Cookie/Referer).
// Persist that state in chrome.storage.session with a debounced (~1s)
// write-through and rehydrate before event handlers act on it.
const SESSION_STATE_KEY = 'aidmSwState';
const SENT_PERSIST_MAX = 2000;      // FIFO cap for the persisted sent sets
const CAPTURE_PERSIST_MAX = 200;    // matches CAPTURE_MAX

function schedulePersist() {
  if (schedulePersist._timer) return;
  try {
    schedulePersist._timer = setTimeout(() => {
      schedulePersist._timer = null;
      persistState();
    }, 1000);
  } catch (e) { /* worker shutting down — best effort */ }
}

function persistState() {
  try {
    const now = Date.now();
    // Drop stream history whose tab navigated more than STREAM_KEEP_MS ago —
    // it is already invisible to getTabStreams and must not bloat storage.
    const streams = {};
    for (const [tabId, list] of tabStreams) {
      const nav = tabNavAt.get(tabId) || 0;
      if (nav && now - nav > STREAM_KEEP_MS) continue;
      streams[tabId] = (list || []).slice(0, STREAM_MAX);
    }
    const navAt = {};
    for (const [tabId, t] of tabNavAt) {
      if (!t || now - t <= STREAM_KEEP_MS) navAt[tabId] = t;
    }
    const dnr = {};
    for (const [id, exp] of aidmDnrExpiry) dnr[id] = exp;
    const state = {
      sentExact: [...sentExact].slice(-SENT_PERSIST_MAX),
      sentNorm: [...sentNorm].slice(-SENT_PERSIST_MAX),
      captured: [...capturedReqHeaders.entries()].slice(-CAPTURE_PERSIST_MAX),
      streams,
      navAt,
      dnr,
      interceptedCount,
    };
    chrome.storage.session.set({ [SESSION_STATE_KEY]: state }).catch(() => {});
  } catch (e) { /* storage unavailable — keep running in-memory */ }
}

// Rehydrate once per worker lifetime; every state-reading event path awaits
// this promise so a cold start never answers from empty maps. Merging is
// live-state-first: events that fire during rehydration win over the snapshot.
const initReady = (async () => {
  try {
    const data = await chrome.storage.session.get(SESSION_STATE_KEY);
    const s = data && data[SESSION_STATE_KEY];
    if (!s) return;
    if (Array.isArray(s.sentExact)) s.sentExact.slice(-SENT_PERSIST_MAX).forEach(u => sentExact.add(u));
    if (Array.isArray(s.sentNorm)) s.sentNorm.slice(-SENT_PERSIST_MAX).forEach(u => sentNorm.add(u));
    if (Array.isArray(s.captured)) {
      for (const [k, v] of s.captured.slice(-CAPTURE_PERSIST_MAX)) {
        if (!capturedReqHeaders.has(k)) capturedReqHeaders.set(k, v);
      }
    }
    if (s.streams) {
      for (const tabId of Object.keys(s.streams)) {
        const id = Number(tabId);
        const restored = (s.streams[tabId] || []).filter(e => e && e.url);
        const live = tabStreams.get(id);
        if (!live) {
          tabStreams.set(id, restored);
        } else {
          // Events that fired during rehydration already added entries —
          // merge instead of overwriting, newest first, capped.
          const have = new Set(live.map(e => e && e.url));
          for (const e of restored) if (!have.has(e.url)) live.push(e);
          live.sort((a, b) => (b.time || 0) - (a.time || 0));
          if (live.length > STREAM_MAX) live.length = STREAM_MAX;
        }
      }
    }
    if (s.navAt) {
      for (const tabId of Object.keys(s.navAt)) {
        const id = Number(tabId);
        if (!tabNavAt.has(id)) tabNavAt.set(id, s.navAt[tabId]);
      }
    }
    if (s.dnr) {
      for (const id of Object.keys(s.dnr)) {
        const rid = Number(id);
        if (!aidmDnrExpiry.has(rid)) aidmDnrExpiry.set(rid, s.dnr[id]);
      }
    }
    if (typeof s.interceptedCount === 'number') {
      interceptedCount = Math.max(interceptedCount, s.interceptedCount);
    }
  } catch (e) { /* storage unavailable — run with fresh state */ }
})();

// ── Single-use signed attachment URLs ──────────────────────────────────────
// Mirrors src/url-hygiene.js isSingleUseTokenUrl/hasSingleUseTokenParam — keep
// in sync. A Gmail attachment (mail-attachment.googleusercontent.com/…?saddbat)
// or Drive usercontent download carries a token the FIRST request spends. The
// capsule liveness probe (probeStreamUrl, below) would otherwise spend it and
// the desktop's real download 400s ("works in Chrome, 400s in AiDM").
const SINGLE_USE_TOKEN_HOST_RE = [
  /^mail-attachment\.googleusercontent\.com$/i,
  /^mail\.googleusercontent\.com$/i,
  /^drive\.usercontent\.googleusercontent\.com$/i,
  /^drive\.usercontent\.google\.com$/i,
];
function hasSingleUseTokenParam(u) {
  if (typeof u !== 'string' || !u) return false;
  if (/[?&]saddbat=/.test(u)) return true;
  if (/[?&]realattid=/.test(u) && /[?&]view=att\b/.test(u)) return true;
  if (/[?&]export=download\b/.test(u) && /[?&]confirm=/.test(u)) return true;
  return false;
}
function isSingleUseTokenUrl(u) {
  if (typeof u !== 'string' || !u) return false;
  try {
    const x = new URL(u);
    if (!/^https?:$/i.test(x.protocol)) return false;
    if (SINGLE_USE_TOKEN_HOST_RE.some((re) => re.test(x.hostname))) return true;
  } catch (e) { /* fall through to param check */ }
  return hasSingleUseTokenParam(u);
}
function isGmailAttachmentEntryUrl(u) {
  if (typeof u !== 'string' || !u) return false;
  let x = null;
  try { x = new URL(u); } catch (e) { return false; }
  if (!/^https?:$/i.test(x.protocol)) return false;
  if (!/^mail\.google\.[a-z.]+$/i.test(x.hostname)) return false;
  if (!/\/mail\b/i.test(x.pathname)) return false;
  return /[?&]attid=/.test(u) && /[?&]view=att\b/.test(u);
}

// ── Capsule link liveness probe ──────────────────────────────────────────────
// Sites like mydaddy.cc / KVS put TIME-LIMITED CDN links on the page. By the
// time the user clicks Download the link is dead (HTTP 404) and the desktop
// shows a 0% row that fails with "Server responded with HTTP 404". The capsule
// therefore asks us to verify every candidate URL BEFORE offering it: one GET
// with `Range: bytes=0-0` (206/200 = alive, 404/410 = dead) with the same
// cookies + Referer the desktop download would send — so anything the probe
// cannot fetch is something the desktop could not download either.
const probeCache = new Map(); // url -> { result, time }
const PROBE_TTL_MS = 60 * 1000;
const PROBE_TIMEOUT_MS = 6000;
const PROBE_MAX_URLS = 16;

async function probeStreamUrl(url, referrer) {
  const cached = probeCache.get(url);
  if (cached && Date.now() - cached.time < PROBE_TTL_MS) return cached.result;
  let result;
  try {
    // Single-use signed attachment URLs (Gmail / Drive usercontent): ANY extra
    // request — including this liveness probe — spends the one-shot token, so
    // the real download that follows 400s. Report UNKNOWN (not dead, no size)
    // and let the desktop's own single-GET path have the one request. Gmail's
    // mail.google.com/mail attachment endpoint joins the same rule: it mints
    // the one-shot target per request, so never probe it either.
    try {
      if (isSingleUseTokenUrl(url) || isGmailAttachmentEntryUrl(url)) {
        result = { status: 0, size: null, alive: null, dead: false };
        probeCache.set(url, { result, time: Date.now() });
        if (probeCache.size > 300) probeCache.delete(probeCache.keys().next().value);
        return result;
      }
    } catch (e) { /* classifier must never break probing */ }
    // NOTE: probes are effectively anonymous. Chrome strips the forbidden
    // request headers (Cookie, User-Agent) from fetch() even in an extension
    // context, so setting them here was a no-op pretense — the browser only
    // attaches its own cookies for hosts covered by our host permissions.
    // Range/Referer/Accept-Language below are the headers actually honored
    // (the Referer itself is best-effort; strict CDNs may still 403 a probe).
    const headers = {
      'Range': 'bytes=0-0',
      'Referer': referrer || new URL(url).origin + '/',
      'Accept-Language': (navigator.language || 'en-US') + ',en;q=0.9',
    };
    try {
      const cookieHosts = new Set([url, new URL(url).hostname]);
      if (referrer) {
        try { cookieHosts.add(referrer); } catch (e) {}
        try { cookieHosts.add(new URL(referrer).hostname); } catch (e) {}
      }
      // Collected for availability only — the Cookie header cannot be set
      // from fetch(); Chrome sends the session itself for permitted hosts.
      await collectCookies(cookieHosts);
    } catch (e) { /* cookies unavailable — probe without them */ }
    const resp = await fetch(url, {
      method: 'GET',
      headers,
      credentials: 'include', // host_permissions cover the CDN — cookies flow
      redirect: 'follow',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    // Exact total size from Content-Range ("bytes 0-0/814923799") or the plain
    // Content-Length fallback. Only the first byte is read either way — the
    // body is cancelled immediately so a Range-ignoring 200 costs nothing.
    let size = null;
    const cr = resp.headers.get('content-range');
    if (cr) {
      const m = /\/(\d+)\s*$/.exec(cr);
      if (m) size = parseInt(m[1], 10);
    }
    if (!size) {
      const cl = parseInt(resp.headers.get('content-length'), 10);
      if (cl > 0) size = cl;
    }
    try { if (resp.body) resp.body.cancel(); } catch (e) {}
    let status = resp.status;
    // Hosts that block Range probes (401/403) yet serve plain browser GETs:
    // retry once without Range so such links are not misreported as dead —
    // the desktop engine does the same before downloading.
    if (status === 401 || status === 403) {
      try {
        const plainHeaders = { ...headers };
        delete plainHeaders.Range;
        delete plainHeaders.range;
        const resp2 = await fetch(url, {
          method: 'GET',
          headers: plainHeaders,
          credentials: 'include',
          redirect: 'follow',
          signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
        });
        let size2 = null;
        const cl2 = parseInt(resp2.headers.get('content-length'), 10);
        if (cl2 > 0) size2 = cl2;
        try { if (resp2.body) resp2.body.cancel(); } catch (e) {}
        if (resp2.status === 200) {
          status = 200;
          if (size2 && !size) size = size2;
        }
      } catch (e) { /* plain GET failed too — keep the probe status */ }
    }
    result = {
      status,
      size,
      alive: status === 200 || status === 206,
      dead: status === 404 || status === 410,
    };
  } catch (e) {
    // Network error / timeout / probe blocked — UNKNOWN, not dead. Keep the
    // row: some servers refuse probe requests but serve the real download.
    result = { status: 0, size: null, alive: null, dead: false };
  }
  probeCache.set(url, { result, time: Date.now() });
  if (probeCache.size > 300) probeCache.delete(probeCache.keys().next().value);
  return result;
}

async function probeStreamUrls(urls, referrer) {
  const list = (Array.isArray(urls) ? urls : [])
    .filter(u => typeof u === 'string' && /^https?:/i.test(u) && !u.startsWith(AIDM_API_BASE))
    .slice(0, PROBE_MAX_URLS);
  const out = {};
  await Promise.all(list.map(async (u) => { out[u] = await probeStreamUrl(u, referrer); }));
  return out;
}


// ── HLS manifest expansion (background, CORS-free) ───────────────────────────
// The content script used to fetch master playlists itself, but a page-side
// fetch is subject to the PAGE's CORS policy — private CDNs (mindgeek /
// project1content stream-private-*, KVS, IPTV) send no CORS headers, so every
// cross-origin expansion failed silently and master playlists surfaced as one
// quality-less "m3u8" row (or not at all). The service worker's fetch is not
// subject to page CORS (host_permissions: <all_urls>), so expansion lives
// here. Cookies for the manifest host are collected for availability (fetch
// cannot set a Cookie header; Chrome attaches its own for permitted hosts).
//
// The same machinery validates RECONSTRUCTED master URLs: when only a child/
// variant playlist was seen (…/video/<hash>.mp4/720p/playlist.m3u8), the
// master is often reachable at a sibling path (…/video/<hash>.mp4/master.m3u8)
// with the SAME token query (validto/ip/hash) — see reconstructMasterCandidates
// in content.js.

const HLS_EXPAND_TTL_MS = 60 * 1000;
const HLS_EXPAND_TIMEOUT_MS = 8000;
const HLS_EXPAND_MAX_BYTES = 2 * 1024 * 1024;
const hlsExpandBgCache = new Map(); // url -> { result, time }

function qualityFromHeightBg(h) {
  if (h >= 2160) return '2160p';
  if (h >= 1440) return '1440p';
  if (h >= 1080) return '1080p';
  if (h >= 720) return '720p';
  if (h >= 480) return '480p';
  if (h >= 360) return '360p';
  return h + 'p';
}

/**
 * Auth-query params that gate a tokened CDN tree (mindgeek validto/ip/hash,
 * KVS md5/expires, Akamai hdnts, …). When a master carries one, its RELATIVE
 * variant URIs must inherit the query — plain resolution drops it and every
 * quality row would 474 on click.
 */
const HLS_AUTH_QUERY_RE_BG = /^(validto|validfrom|expires|expiry|exp|hash|sig|signature|sign|token|md5|wmsauthsign|hdnts|hdnea|hdntl|auth|authkey|policy|secure|sk)$/i;

function hlsAuthQueryBg(parentUrl) {
  try {
    const q = new URL(String(parentUrl || '')).search;
    if (!q || q.length < 3) return null;
    for (const [k] of new URLSearchParams(q)) {
      if (HLS_AUTH_QUERY_RE_BG.test(k)) return q;
    }
    return null;
  } catch (e) {
    return null;
  }
}

/** Parse a master playlist into the same variant shape content.js builds. */
function parseMasterPlaylistBg(text, baseUrl) {
  const authQuery = hlsAuthQueryBg(baseUrl);
  const lines = String(text || '').split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!/^#EXT-X-STREAM-INF/i.test(line)) continue;
    const bw = /BANDWIDTH=(\d+)/i.exec(line);
    const res = /RESOLUTION=(\d+)x(\d+)/i.exec(line);
    let uri = null;
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j].trim();
      if (l && l[0] !== '#') { uri = l; break; }
    }
    if (!uri) continue;
    try {
      const vUrl = new URL(uri, baseUrl);
      if (authQuery && !vUrl.search) vUrl.search = authQuery;
      const height = res ? parseInt(res[2], 10) : 0;
      out.push({
        url: vUrl.href,
        hls: true,
        encrypted: false,
        bandwidth: bw ? parseInt(bw[1], 10) : 0,
        resolution: res ? res[1] + 'x' + res[2] : null,
        quality: height ? qualityFromHeightBg(height) : 'unknown',
        format: 'm3u8',
      });
    } catch (e) { /* relative URI unresolvable — skip variant */ }
  }
  return out;
}

/** Fetch an HLS manifest body from the service worker (page-CORS exempt). */
async function fetchHlsManifest(url, referrer) {
  const headers = {
    'Referer': referrer || new URL(url).origin + '/',
    'Accept': '*/*',
    'Accept-Language': (navigator.language || 'en-US') + ',en;q=0.9',
  };
  try {
    const cookieHosts = new Set([url, new URL(url).hostname]);
    if (referrer) {
      try { cookieHosts.add(referrer); } catch (e) {}
      try { cookieHosts.add(new URL(referrer).hostname); } catch (e) {}
    }
    await collectCookies(cookieHosts);
  } catch (e) { /* cookies unavailable — fetch without them */ }
  const resp = await fetch(url, {
    method: 'GET',
    headers,
    redirect: 'follow',
    credentials: 'include',
    signal: AbortSignal.timeout(HLS_EXPAND_TIMEOUT_MS),
  });
  if (!resp.ok) return null;
  const len = parseInt(resp.headers.get('content-length') || '0', 10);
  if (len > HLS_EXPAND_MAX_BYTES) return null;
  const text = await resp.text();
  if (text.length > HLS_EXPAND_MAX_BYTES) return null;
  return { text, finalUrl: resp.url || url };
}

/**
 * Expand one manifest URL: { ok, isMaster, encrypted, variants[] }.
 * ok=false when unreachable/not a playlist (caller falls back or drops).
 */
async function expandHlsUrl(url, referrer) {
  const cached = hlsExpandBgCache.get(url);
  if (cached && Date.now() - cached.time < HLS_EXPAND_TTL_MS) return cached.result;
  let result = { ok: false, isMaster: false, encrypted: false, variants: [] };
  try {
    const got = await fetchHlsManifest(url, referrer);
    if (got && /#EXTM3U/i.test(got.text)) {
      const variants = parseMasterPlaylistBg(got.text, got.finalUrl);
      result = {
        ok: true,
        isMaster: /#EXT-X-STREAM-INF/i.test(got.text),
        encrypted: /#EXT-X-SESSION-KEY|#EXT-X-KEY/i.test(got.text),
        variants,
      };
      // Variant playlists were never requested by the browser — inherit the
      // manifest's captured header set so the desktop replays the same
      // Referer/Origin/UA/Cookie the player used.
      try { copyCapturedRequest(url, variants.map(v => v.url)); } catch (e) {}
    }
  } catch (e) { /* unreachable — ok:false */ }
  hlsExpandBgCache.set(url, { result, time: Date.now() });
  if (hlsExpandBgCache.size > 200) hlsExpandBgCache.delete(hlsExpandBgCache.keys().next().value);
  return result;
}

/** Batch-validate reconstructed master candidates (one round-trip). */
async function expandHlsUrls(urls, referrer, sources) {
  const list = (Array.isArray(urls) ? urls : [])
    .filter(u => typeof u === 'string' && /^https?:/i.test(u) && !u.startsWith(AIDM_API_BASE))
    .slice(0, 8);
  const out = {};
  await Promise.all(list.map(async (u) => {
    out[u] = await expandHlsUrl(u, referrer);
    // A reconstructed master inherits the headers of the row it was derived
    // from — the browser never requested it, so getCapturedRequest would
    // otherwise find nothing (and the engine would send CDN-origin Referer).
    const src = sources && typeof sources === 'object' ? sources[u] : null;
    if (out[u] && out[u].ok) {
      try { copyCapturedRequest(src, [u]); } catch (e) {}
    }
  }));
  return out;
}


// ── Connection & Settings ─────────────────────────────────────────────────────

async function checkConnection() {
  let data = null;
  try {
    const resp = await fetch(`${AIDM_API_BASE}/api/status`, { signal: AbortSignal.timeout(2000) });
    data = await resp.json();
  } catch {
    // The app may be alive on an incremented port (18765 was busy at its
    // startup): sweep the candidate range once, then re-read the base.
    if (await discoverAidmBase()) {
      try {
        const resp2 = await fetch(`${AIDM_API_BASE}/api/status`, { signal: AbortSignal.timeout(2000) });
        data = await resp2.json();
      } catch {
        data = null;
      }
    }
  }
  isConnected = !!data && data.status === 'running';
  // Merge over defaults so a missing key never disables a control.
  if (data && data.settings) settings = { ...settings, ...data.settings };
  updateBadge();
  return isConnected;
}

function updateBadge() {
  if (isConnected) {
    chrome.action.setBadgeText({ text: '' });
    chrome.action.setBadgeBackgroundColor({ color: '#4ade80' });
  } else {
    chrome.action.setBadgeText({ text: '!' });
    chrome.action.setBadgeBackgroundColor({ color: '#f87171' });
  }
}

// ── Download to AiDM ──────────────────────────────────────────────────────────

// ── Cloudflare-wall pre-flight ────────────────────────────────────────────────
// Hosts behind a Cloudflare challenge refuse ANY non-browser client: the
// signed link can be perfectly fresh and the desktop engine still answers
// 403 — the browser's TLS fingerprint plus its own cookie jar is the only
// key that turns (verified live: mediaboxplayer.com 403s curl + the engine
// while the same URL plays in Chrome). A quick service-worker fetch runs on
// Chrome's own stack with the page's cookies — if even THIS context is
// refused, the engine cannot possibly do better, so the file is handed to
// Chrome natively instead of creating a doomed row.
const WALL_CHECK_TTL_MS = 5 * 60 * 1000;
const wallCheckCache = new Map(); // origin -> { blocked, time }

async function swWallCheck(url, referrer) {
  try {
    // HLS/DASH playlists must never route to the native-download fallback:
    // Chrome's downloader would save the 300-byte manifest TEXT as
    // "video.mp4" — the "HLS link downloaded but the file is empty/broken"
    // report. The desktop engine owns playlist URLs (it expands
    // master → variant → segments with the captured browser headers), so
    // report NO wall here and let sendToAiDM hand the playlist over intact.
    if (/\.(m3u8|mpd)(\?|#|$)/i.test(String(url || ''))) return false;
    const origin = new URL(url).origin;
    const cached = wallCheckCache.get(origin);
    if (cached && Date.now() - cached.time < WALL_CHECK_TTL_MS) return cached.blocked;
    let blocked = false;
    // Single-use-token URLs must not be probed (Gmail/Drive one-shots die on
    // any extra request) — assume no wall, let the engine have the request.
    let singleUse = false;
    try { singleUse = isSingleUseTokenUrl(url) || isGmailAttachmentEntryUrl(url); } catch (e) {}
    if (!singleUse) {
      const headers = {
        'Range': 'bytes=0-0',
        'Referer': referrer || origin + '/',
        'Accept-Language': (navigator.language || 'en-US') + ',en;q=0.9',
      };
      let status = 0;
      try {
        const resp = await fetch(url, {
          method: 'GET', headers, credentials: 'include',
          redirect: 'follow', signal: AbortSignal.timeout(6000),
        });
        try { if (resp.body) resp.body.cancel(); } catch (e) {}
        status = resp.status;
      } catch (e) { /* network error — not a wall */ }
      // Strict CDNs 403 a Range probe but serve plain GETs — mirror the
      // engine's own retry before declaring a wall.
      if (status === 403 || status === 401) {
        try {
          const plain = { ...headers };
          delete plain.Range; delete plain.range;
          const resp2 = await fetch(url, {
            method: 'GET', headers: plain, credentials: 'include',
            redirect: 'follow', signal: AbortSignal.timeout(6000),
          });
          try { if (resp2.body) resp2.body.cancel(); } catch (e) {}
          status = resp2.status;
        } catch (e) { /* keep the first status */ }
      }
      blocked = status === 403 || status === 401 || status === 503;
    }
    wallCheckCache.set(origin, { blocked, time: Date.now() });
    if (wallCheckCache.size > 100) wallCheckCache.delete(wallCheckCache.keys().next().value);
    return blocked;
  } catch (e) {
    return false; // never let the pre-flight break the normal path
  }
}

// `blob:` URLs (AI-generated images on Leonardo, canvas snapshots, in-page
// image previews) are in-memory browser objects the Electron main process
// cannot fetch. Resolve them in the extension (same-origin context can read
// the blob), then hand the raw bytes to the desktop as a `data:` URL — the
// engine writes them directly without an HTTP probe.
// ==TEST-EXPORT-BLOB-NAMING-BEGIN== (consumed by test/blob-handoff-naming.js)
function sanitizeBlobFilename(name, ext) {
  // Replace path characters only; keep interior dot segments. A leading dot
  // run is dropped (no hidden/traversal names) but `report.v2` and
  // `..\..\report` must not lose their meaningful segment. blobHandoffNaming
  // already removed the real extension, so do NOT strip another here.
  const safe = String(name || '')
    .replace(/[\\/:*?"<>|\r\n]+/g, '_')
    .replace(/^\.+/, '')
    .trim();
  return (safe || 'download') + '.' + ext;
}

// Generated files from ChatGPT/Gemini/Perplexity arrive as blobs typed
// text/csv, application/pdf, application/zip, text/html, … — an image-only
// map mis-saved every one of them as `.png`. Keep images, add the document
// and archive types these platforms actually emit, and fall back to `bin`,
// never to an image extension.
const BLOB_MIME_EXT = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif',
  'image/webp': 'webp', 'image/svg+xml': 'svg', 'image/bmp': 'bmp',
  'image/tiff': 'tiff', 'image/x-icon': 'ico', 'image/avif': 'avif',
  'image/heic': 'heic', 'image/heif': 'heif',
  'text/csv': 'csv', 'text/plain': 'txt', 'text/html': 'html',
  'text/markdown': 'md', 'application/json': 'json',
  'application/pdf': 'pdf', 'application/zip': 'zip',
  'application/x-zip-compressed': 'zip', 'application/gzip': 'gz',
  'application/xml': 'xml', 'text/xml': 'xml',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
};

/**
 * Name + MIME for a blob handed off to the desktop. A page-supplied filename
 * with a real extension wins (that is the file the site intended to save);
 * otherwise derive the extension from the blob's MIME, ignoring parameters
 * such as `;charset=utf-8`. Never invent `image/png` for an untyped blob.
 * @returns {{mime: string, ext: string, finalName: string}}
 */
function blobHandoffNaming(blobType, filename) {
  const name = typeof filename === 'string' ? filename.trim() : '';
  const m = /\.([a-z0-9]{2,8})$/i.exec(name);
  const realExt = m ? m[1].toLowerCase() : null;
  const mime = String(blobType || '').split(';')[0].trim().toLowerCase() || 'application/octet-stream';
  const ext = realExt || BLOB_MIME_EXT[mime] || 'bin';
  // sanitizeBlobFilename appends `ext` itself — pass the extension-free stem
  // or a real name would be saved as `report.csv.csv`.
  const stem = realExt ? name.slice(0, -(realExt.length + 1)) : 'download-' + Date.now();
  return { mime, ext, finalName: sanitizeBlobFilename(stem, ext) };
}
// ==TEST-EXPORT-BLOB-NAMING-END==

function arrayBufferToBase64(buf) {
  const bytes = new Uint8Array(buf);
  let bin = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

// ==TEST-EXPORT-FILE-BLOB-VALIDATION-BEGIN== (test/blob-file-capture.js)
/** Validate a bridged generated-file payload before it reaches /api/download. */
function validateFileBlobMessage(msg, maxBytes) {
  if (!msg || typeof msg !== 'object') return { ok: false, reason: 'not an object' };
  const url = String(msg.dataUrl || '');
  if (!/^data:[a-z0-9.+-]+\/[^;,]*;base64,[A-Za-z0-9+/=\r\n]+$/i.test(url)) {
    return { ok: false, reason: 'not a base64 data: URL' };
  }
  const declared = Number(msg.bytes);
  if (!Number.isFinite(declared) || declared <= 0) return { ok: false, reason: 'bad byte count' };
  const cap = Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : 24 * 1024 * 1024;
  if (declared > cap) return { ok: false, reason: 'too large' };
  // Base64 is 4/3 of the raw size; reject an inflated body before it is sent.
  if (url.length > Math.ceil(cap * 4 / 3) + 256) return { ok: false, reason: 'body too large' };
  return { ok: true, url, filename: msg.filename || undefined,
    mime: String(msg.mime || 'application/octet-stream'), bytes: declared };
}
// ==TEST-EXPORT-FILE-BLOB-VALIDATION-END==

/** Post bridged blob bytes straight to the local API (worker never fetches blob:). */
async function sendBridgedFileBlob(msg) {
  const v = validateFileBlobMessage(msg);
  if (!v.ok) return { sent: false, success: false, error: v.reason };
  const body = {
    url: v.url,
    filename: v.filename,
    meta: { contentType: v.mime, sourceType: 'browser-generated-file' },
  };
  try {
    const post = await fetch(`${AIDM_API_BASE}/api/download`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60000),
    });
    const data = await post.json();
    if (data && data.success) {
      if (!data.duplicate) { interceptedCount++; schedulePersist(); }
      return { sent: !data.duplicate, success: true, duplicate: !!data.duplicate };
    }
    return { sent: false, success: false, error: (data && data.error) || 'upload failed' };
  } catch (e) {
    return { sent: false, success: false, error: e.message };
  }
}

async function sendBlobToAiDM(url, filename, opts = {}) {
  try {
    const resp = await fetch(url);
    if (!resp.ok) return { sent: false, success: false, error: 'fetch ' + resp.status };
    const blob = await resp.blob();
    const buf = await blob.arrayBuffer();
    // `extractFilename(blobUrl)` returns 'download'. blobHandoffNaming keeps
    // the site's real extension when it has one, otherwise uses the blob's
    // MIME type (CSV/PDF/ZIP/HTML from AI platforms are no longer `.png`).
    const { mime, finalName } = blobHandoffNaming(blob && blob.type, filename);
    const dataUrl = `data:${mime};base64,${arrayBufferToBase64(buf)}`;
    const body = {
      url: dataUrl,
      filename: finalName,
      meta: Object.assign({}, opts.meta || {}, { contentType: mime, sourceUrl: url }),
    };
    const post = await fetch(`${AIDM_API_BASE}/api/download`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60000),
    });
    const data = await post.json();
    if (data && data.success) {
      if (!data.duplicate) { interceptedCount++; schedulePersist(); }
      return { sent: !data.duplicate, success: true, duplicate: !!data.duplicate };
    }
    return { sent: false, success: false, error: (data && data.error) || 'upload failed' };
  } catch (e) {
    return { sent: false, success: false, error: e.message };
  }
}

async function sendToAiDM(url, filename, opts = {}) {
  if (!url) return { sent: false, success: false };
  // Resolve blob: URLs to data: URLs first (see sendBlobToAiDM).
  if (typeof url === 'string' && url.startsWith('blob:')) {
    return sendBlobToAiDM(url, filename, opts);
  }
  // Only http(s) URLs ever ride the local API. file:/ftp:/data: and garbage
  // must not be handed to the desktop engine, which fetches server-side.
  if (typeof url !== 'string' || !/^https?:/i.test(url)) {
    return { sent: false, success: false, error: 'Only http(s) URLs can be downloaded' };
  }
  // Never dedup against half-loaded state after a worker restart.
  await initReady;
  // Facebook: never download a ?bytestart=N slice — it is a partial chunk of
  // the file (missing the MP4 header) and saves as an unplayable video.
  // Strip the range params so the full progressive file is fetched instead.
  try { url = stripFbRange(url); } catch {}
  // Sent-guard: stop the capsule/popup double-fire from stacking rows. An
  // explicit RE-download (the user re-clicking a "✓ In AiDM" row — e.g. after
  // a failed attempt) must pass: the desktop's LIVE_STATUSES dedupe returns a
  // fresh download for finished/failed rows instead of a dead duplicate.
  if (isSent(url) && !opts.force) return { sent: false, success: true, duplicate: true };
  try {
    const body = { url, filename, ...opts };
    // Exact browser headers win: the webRequest capture holds the Cookie /
    // Referer / Origin / UA the browser itself used while this file played —
    // replaying that set verbatim is what passes multi-layer anti-hotlink
    // checks that guessed values fail ("browser works, AiDM gets 403").
    const captured = getCapturedRequest(capturedReqHeaders, url);
    // Replay headers so anti-hotlink (Referer) checks on the desktop pass.
    // `opts.referrer` is the real referrer from the Chrome downloads API (a
    // native browser save already has it); pages send `pageUrl`. The captured
    // Referer beats all of them; the bare media origin is the last resort —
    // many CDNs reject an off-domain-or-no Referer, which is exactly why
    // "the browser downloads it but AiDM can't".
    const ref = (captured && captured.referer) ||
      opts.pageUrl || opts.referrer ||
      (opts.meta && opts.meta.pageUrl) ||
      (body.headers && (body.headers.Referer || body.headers.referer)) ||
      (new URL(url).origin + '/');
    // Facebook CDN rate-limits browser User-Agents (yt-dlp facebook extractor
    // pins facebookexternalhit/1.1 for the same reason). Captured browser UA
    // is exactly what gets rejected — override on fbcdn/scontent hosts.
    const isFbCdn = /fbcdn\.net|scontent\.|cdninstagram\.com/i.test(String(url));
    body.headers = Object.assign({}, body.headers, {
      Referer: ref,
      'User-Agent': isFbCdn
        ? 'facebookexternalhit/1.1'
        : ((captured && captured.userAgent) || navigator.userAgent || ''),
      'Accept-Language': (navigator.language || 'en-US') + ',en;q=0.9',
    });
    if (captured && captured.origin && !body.headers.Origin && !body.headers.origin) {
      body.headers.Origin = captured.origin;
    }
    // Attach session cookies for authenticated downloads (KVS /get_file/,
    // Xtream IPTV). The captured Cookie is the exact set the browser sent
    // during playback, so it wins; otherwise collect for both the video host
    // and the page/referer host (walk parent domains too — see
    // collectCookies).
    if (!body.cookies && captured && captured.cookie) {
      body.cookies = captured.cookie;
    }
    if (!body.cookies) {
      try {
        const hosts = new Set();
        hosts.add(url);
        try { hosts.add(new URL(url).hostname); } catch (e) {}
        try { hosts.add(ref); } catch (e) {}
        try { if (ref) hosts.add(new URL(ref).hostname); } catch (e) {}
        const gm = /(?:mail-attachment\.googleusercontent\.com|mail\.google\.[a-z.]+)\/attachment\/u\/(\d+)/i.exec(url);
        if (gm) {
          hosts.add(`https://mail.google.com/mail/u/${gm[1]}/`);
        } else if (/mail-attachment\.googleusercontent\.com/i.test(url) || /mail\.google\.[a-z.]+/i.test(url)) {
          hosts.add('https://mail.google.com/mail/u/0/');
        }
        if (/drive\.(?:usercontent\.)?google\.com/i.test(url)) {
          hosts.add('https://drive.google.com/');
        }
        const all = await collectCookies(hosts,
          (opts.meta && opts.meta.pageUrl) || ref || undefined);
        if (all.length) body.cookies = all.join('; ');
      } catch (e) { /* cookies API unavailable or blocked */ }
    }
    // Cloudflare-wall pre-flight (see swWallCheck): a challenge-walled host
    // would only produce a dead 403 row in AiDM. Hand the file to Chrome
    // natively instead — the browser's cookies + TLS pass where the engine
    // cannot, and the user gets the actual file rather than an apology.
    let wallBlocked = false;
    try {
      wallBlocked = await swWallCheck(url, ref);
      if (wallBlocked) {
        const native = await nativeDownloadToBrowser({ url, filename, referrer: ref });
        if (native && native.success) {
          markSent(url);
          return { sent: true, success: true, native: true };
        }
        // Native refused too (rare) — fall through so the app row records
        // the honest 403 instead of nothing happening.
      }
    } catch (e) { /* pre-flight must never block the normal path */ }
    // Resolver-backed page handoffs (YouTube / Twitter / Facebook) run a
    // FULL server-side extraction before answering — 5-20s normally, minutes
    // under a bot-check. The old 5s timeout aborted while the desktop was
    // still probing: the row showed "Failed" while the quality picker opened
    // anyway. A plain file URL (native engine) answers in milliseconds, and
    // an unreachable app refuses the connection instantly — so the long
    // budget never masks either.
    let pageResolve = false;
    try {
      pageResolve = /youtube\.com|youtu\.be|youtube-nocookie\.com|twitter\.com|x\.com|facebook\.com|fb\.watch|instagram\.com|cdninstagram\.com/i.test(String(url));
    } catch (e) {}
    const resp = await fetch(`${AIDM_API_BASE}/api/download`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(pageResolve ? 180000 : 5000),
    });
    const data = await resp.json();
    if (data.success) {
      if (!data.duplicate) interceptedCount++;
      markSent(url);
      return { sent: !data.duplicate, success: true, duplicate: !!data.duplicate };
    }
    return { sent: false, success: false, error: (data && data.error) || undefined };
  } catch {
    // No answer at all (connection refused / abort). The pill and popup turn
    // this into the actionable "AiDM offline" instead of a meaningless
    // "Failed" — the number-one cause is the app simply not running yet.
    return { sent: false, success: false, offline: true };
  }
}

async function sendBatchToAiDM(urls) {
  try {
    // Scheme guard mirrors sendToAiDM — only http(s) reaches the desktop.
    const clean = (Array.isArray(urls) ? urls : [])
      .filter(u => typeof u === 'string' && /^https?:/i.test(u));
    if (!clean.length) return false;
    const resp = await fetch(`${AIDM_API_BASE}/api/batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ urls: clean }),
      signal: AbortSignal.timeout(10000),
    });
    const data = await resp.json();
    (data.downloads || []).forEach(d => { if (d && d.url && !d.error) markSent(d.url); });
    return data.success;
  } catch {
    return false;
  }
}

async function sendVideoDetection(videoData) {
  try {
    // Title helpers (pure logic mirrors aidm/src/titles.js — keep in sync).
    // An untitled embed/alt-player iframe reports an empty pageTitle; the old
    // code then fell back to nothing here but the capsule used the hostname,
    // producing "mydaddy.cc [1080p].mp4" downloads. Hostnames are never titles.
    const looksLikeHostname = (s) => /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(String(s || '').trim());
    const GENERIC_TITLE_RE = /^(video|watch|play|player|home|index|untitled|download|downloads|media|clip|embed|empty|blank|no\s*title)$/i;
    const isRealTitle = (t, hostname) => {
      const s = String(t == null ? '' : t).trim().replace(/\s+/g, ' ');
      if (!s || s.length < 2) return false;
      const host = String(hostname || '').trim().toLowerCase().replace(/\.$/, '');
      if (host && s.toLowerCase() === host) return false;
      if (looksLikeHostname(s)) return false;
      if (GENERIC_TITLE_RE.test(s)) return false;
      // A bare domain with an affix ("mydaddy.cc - Home") is still not a title.
      const core = s
        .replace(/\s*[-|–—:|]\s*[\w.-]+\.(cc|com|net|org|io|tv|xxx|porn|sex|video)\s*$/i, '')
        .replace(/^[\w.-]+\.(cc|com|net|org|io|tv|xxx|porn|sex|video)\s*[-|–—:|]\s*/i, '')
        .trim();
      if (!core || looksLikeHostname(core) || GENERIC_TITLE_RE.test(core)) return false;
      return true;
    };
    const cleanTitle = (raw) => {
      let s = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
      if (!s) return null;
      s = s.replace(/\s*[-|–—:|]\s*(YouTube|Facebook|Vimeo|Dailymotion|Twitch).*/i, '').trim();
      s = s.replace(/\s*[-|–—:|]\s*[\w.-]+\.(cc|com|net|org|io|tv|xxx|porn|sex|video)\s*$/i, '').trim();
      return isRealTitle(s) ? s.slice(0, 100) : null;
    };
    // Attach session cookies for the page host so the desktop quality-picker
    // download path can replay them (KVS /get_file/ requires the site session).
    const payload = { ...videoData };
    // Enrich every variant with the REAL filename + exact size sniffed from
    // response headers (Content-Disposition / Content-Length). Without this
    // the desktop quality picker only knows resolution+size and users pick
    // the wrong video. Segments are dropped so one video never becomes many.
    try {
      const vids = Array.isArray(payload.videos) ? payload.videos : [];
      const seen = new Set();
      const enriched = [];
      const fbAudioByVid = new Map();
      const fbAudioByDir = new Map();
      let fbSoleAudio = null;
      for (const v of vids) {
        if (!v || !v.url || !/^https?:/i.test(v.url)) continue;
        // Facebook range-slices are partial chunks, never playable files:
        // rewrite to the full-file URL BEFORE dedup so all slices collapse
        // into the one downloadable progressive MP4.
        try { v.url = stripFbRange(v.url); } catch {}
        if (isSegmentUrl(v.url)) continue;
        if (isTwitterPlaylistUrl(v.url)) continue;
        // Facebook split-AV: Facebook now serves the picture and the sound as
        // TWO separate DASH renditions sharing an efg video_id. An audio-only
        // track is never a video row — remember it so its video track can be
        // muxed with it on the desktop (see audioUrl below).
        if (fbTrackKindOfUrl(v.url) === 'audio') {
          const vid = fbVideoIdOfUrl(v.url);
          if (vid && !fbAudioByVid.has(vid)) fbAudioByVid.set(vid, v.url);
          try {
            const dir = new URL(v.url).pathname.replace(/\/[^/]+$/, '');
            if (dir && !fbAudioByDir.has(dir)) fbAudioByDir.set(dir, v.url);
          } catch (e) {}
          if (!fbSoleAudio) fbSoleAudio = v.url;
          continue;
        }
        // Not-a-video filter: audio-typed responses (DASH audio slices as
        // .mp4) complete fine but contain no video — never offer them as
        // video rows in the desktop quality picker. Playlists are exempt
        // (dropVideoCandidate sees o.url): mindgeek-class CDNs ship manifests
        // as audio/x-mpegurl and the drop erased the real qualities.
        try {
          const mm = getStreamMeta(v.url);
          if (dropVideoCandidate({ contentType: mm && mm.contentType, url: v.url })) continue;
        } catch (e) {}
        const n = normalizeSentUrl(v.url) || v.url;
        if (seen.has(n)) {
          // Merge missing fields into the surviving row instead of stacking.
          const prev = enriched.find(e => (normalizeSentUrl(e.url) || e.url) === n);
          if (prev) {
            if (!prev.filename) {
              const m0 = getStreamMeta(v.url);
              if (m0 && m0.filename) prev.filename = m0.filename;
              else if (v.filename) prev.filename = v.filename;
            }
            if (!prev.size) {
              const m0 = getStreamMeta(v.url);
              if (m0 && m0.size) prev.size = m0.size;
              else if (v.size) prev.size = v.size;
            }
          }
          continue;
        }
        seen.add(n);
        const meta = getStreamMeta(v.url);
        if (meta) {
          if (!v.filename && meta.filename) v.filename = meta.filename;
          if (!v.size && meta.size) v.size = meta.size;
        }
        // Fall back to a readable name derived from the real video/page title
        // + quality so the picker never shows a bare "videoplayback" hash with
        // no name. Per-video titles (KVS flashvars, JSON-LD) win over the page
        // title, and hostname-like placeholders ("mydaddy.cc") are rejected —
        // an untitled page leaves the filename empty so the desktop derives an
        // honest one from the URL / Content-Disposition instead.
        const srcTitle = (v.title && isRealTitle(v.title) ? String(v.title).trim().replace(/\s+/g, ' ').slice(0, 100) : null)
          || cleanTitle(payload.pageTitle);
        if (!v.filename && srcTitle) {
          const q = (v.quality && v.quality !== 'unknown') ? ` [${v.quality}]` : '';
          const ext = (v.format || (/\.([a-z0-9]{2,4})(\?|#|$)/i.exec(v.url) || [])[1] || 'mp4').toLowerCase();
          v.filename = `${srcTitle.replace(/[<>:\"/\\|?*\u0000-\u001f]/g, '_')}${q}.${ext}`;
        }
        enriched.push(v);
      }
      // Pair each Facebook video-only track with the audio-only track that
      // shares its efg video_id (or path directory / sole audio track). The
      // desktop downloads both and muxes them with FFmpeg — without this the
      // saved file has no sound.
      if (fbAudioByVid.size || fbAudioByDir.size || fbSoleAudio) {
        for (const v of enriched) {
          if (!v || v.audioUrl) continue;
          const vid = fbVideoIdOfUrl(v.url);
          if (vid && fbAudioByVid.has(vid)) {
            v.audioUrl = fbAudioByVid.get(vid);
            continue;
          }
          try {
            const dir = new URL(v.url).pathname.replace(/\/[^/]+$/, '');
            if (dir && fbAudioByDir.has(dir)) {
              v.audioUrl = fbAudioByDir.get(dir);
              continue;
            }
          } catch (e) {}
          // DASH video track + a single audio track on this page → pair them.
          if (fbSoleAudio && fbTrackKindOfUrl(v.url) === 'video') {
            v.audioUrl = fbSoleAudio;
          }
        }
      }
      // Same-file rows (token rotation, player re-fetches) collapse here so
      // the desktop quality picker never shows one video N times.
      payload.videos = collapseVideoRows(enriched);
    } catch (e) { /* enrichment is best-effort */ }
    if (!payload.cookies) {
      try {
        const hosts = new Set();
        if (payload.pageUrl) hosts.add(payload.pageUrl);
        (payload.videos || []).forEach(v => { if (v && v.url) hosts.add(v.url); });
        const all = await collectCookies(hosts);
        if (all.length) payload.cookies = all.join('; ');
      } catch (e) { /* cookies API unavailable */ }
    }
    const resp = await fetch(`${AIDM_API_BASE}/api/video-detected`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(5000),
    });
    return await resp.json();
  } catch {
    return null;
  }
}

// ── Intercept ALL Chrome Downloads ────────────────────────────────────────────
// This is the key change: intercept every download, not just filtered ones.
// AiDM becomes the system's download manager, just like IDM.

/**
 * Take a native download away from Chrome and hand it to AiDM.
 *
 * Contract notes that make this actually reliable:
 *  • The listener must RETURN true and call suggest() exactly once — an async
 *    function returns a Promise, which Chrome does NOT treat as the async
 *    signal for this event; suggest() then fires "after the listener returned"
 *    and Chrome carries on by itself.
 *  • Chrome's download is only PAUSED during the handoff. It is cancelled and
 *    erased AFTER AiDM has accepted it. The old code cancelled first, so a
 *    failed POST silently destroyed the user's download.
 */
// ==TEST-EXPORT-BEGIN== (do not remove — consumed by test/ext-download-guard.js)
/**
 * True when a Chrome download with `id` still exists in Chrome's manager.
 * Wraps chrome.downloads.search and swallows the lastError the API would
 * otherwise log as "unchecked". The callback always runs exactly once.
 * @param {number} id
 * @param {(exists: boolean) => void} cb
 */
function downloadExists(id, cb) {
  try {
    chrome.downloads.search({ id }, (items) => {
      if (chrome.runtime.lastError) { cb(false); return; }
      cb(Array.isArray(items) && items.length > 0);
    });
  } catch (e) {
    cb(false);
  }
}

/**
 * Drop Chrome's own copy of a download we have handed to AiDM. Chrome's
 * downloads API sets chrome.runtime.lastError to "Invalid downloadId" when the
 * id is already gone — e.g. the native download finished or was removed between
 * onDeterminingFilename and this handoff. The old code called
 * chrome.downloads.erase WITHOUT a callback, so that lastError was left
 * UNCHECKED and Chrome logged "Unchecked runtime.lastError: Invalid downloadId".
 *
 * Fix: only act when the id still exists, and consume lastError in every
 * callback so Chrome never logs an unchecked error.
 * @param {number} id
 */
function safeRemoveChromeDownload(id) {
  if (typeof id !== 'number') return;
  downloadExists(id, (exists) => {
    if (!exists) return; // already gone — nothing to do, no error possible
    try {
      chrome.downloads.cancel(id, () => {
        void chrome.runtime.lastError; // consume; we erase regardless below
        try {
          chrome.downloads.erase({ id }, () => {
            void chrome.runtime.lastError; // already gone — ignore
          });
        } catch (e) { /* erase unavailable — leave Chrome's copy */ }
      });
    } catch (e) {
      // cancel unavailable — try erase directly so we still clean up.
      try {
        chrome.downloads.erase({ id }, () => { void chrome.runtime.lastError; });
      } catch (e2) { /* give up silently */ }
    }
  });
}
// ==TEST-EXPORT-END==

function interceptDownload(downloadItem, suggest) {
  const fallBackToChrome = () => {
    // Bare suggest(): downloadItem.filename is still empty at determination
    // time on most downloads — suggesting it back would blank the name.
    try { suggest(); } catch (e) { /* determination already closed */ }
  };

  (async () => {
    await initReady;
    // Never intercept a download AiDM itself started via chrome.downloads
    // (the native browser fallback): re-intercepting it would hand the same
    // file back to sendToAiDM in an endless fallback loop.
    if (isSelfDownload(downloadItem)) return fallBackToChrome();
    // Early takeover already cancelled this download at onCreated and is
    // handing it to AiDM — running a second handoff would POST the same URL
    // twice. Make sure Chrome's copy stays dead and stop determining.
    if (takenOverIds.has(downloadItem.id)) {
      try { chrome.downloads.cancel(downloadItem.id, () => { void chrome.runtime.lastError; }); } catch (e) {}
      safeRemoveChromeDownload(downloadItem.id);
      try { suggest(); } catch (e) { /* download already gone */ }
      return;
    }
    if (!isConnected) await checkConnection();
    if (!isConnected) return fallBackToChrome();

    // Browser-takeover gate (v4.3.0): site exclusions, the Alt-prevent /
    // force-takeover hotkeys, then the file-type list. Explicit user actions
    // (capsule, popup, context menu) bypass this entirely — only automatic
    // interception of native downloads is gated.
    const targetUrl = downloadItem.finalUrl || downloadItem.url;
    // Gmail / Drive attachments: prefer the reusable entry point if available.
    let gmailDriveOverride = null;
    try {
      if (isSingleUseTokenUrl(targetUrl) || isGmailAttachmentEntryUrl(targetUrl)) {
        const originalUrl = downloadItem.url;
        if (isGmailAttachmentEntryUrl(originalUrl)) {
          // Reusable: each request mints a fresh redirect target.
          gmailDriveOverride = originalUrl;
        } else if (/drive\.usercontent\.google\.com|drive\.google\.com/i.test(originalUrl)) {
          // Drive direct endpoint — works with session cookies.
          gmailDriveOverride = originalUrl;
        } else {
          // Both AiDM and browser can download; AiDM handles it with skipProbe + singleConnection.
          gmailDriveOverride = targetUrl;
        }
      }
    } catch (e) { /* classifier must never break interception */ }
    if (!gmailDriveOverride && !shouldTakeOver(targetUrl, {
      browserIntegration: settings.browserIntegration,
      interceptAll: settings.interceptAll,
      interceptFileTypes: settings.interceptFileTypes,
      excludedSites: settings.excludedSites,
      preventAt: keyPreventAt,
      forceAt: keyForceAt,
      nowMs: Date.now(),
    })) return fallBackToChrome();

    const sent = await sendToAiDM(
      gmailDriveOverride || downloadItem.finalUrl || downloadItem.url,
      downloadItem.filename,
      {
        referrer: downloadItem.referrer,
        fileSize: downloadItem.fileSize,
        mime: downloadItem.mime,
      }
    );

    if (sent && (sent.sent || sent.duplicate)) {
      // Handoff complete (or already in AiDM) — drop Chrome's own copy.
      safeRemoveChromeDownload(downloadItem.id);
      try { suggest(); } catch (e) { /* download already gone */ }
      chrome.notifications.create({
        type: 'basic',
        iconUrl: 'icon128.png',
        title: 'AiDM',
        message: (sent.duplicate ? 'Already in AiDM: ' : 'Download started: ') + downloadItem.filename,
      });
      return;
    }

    // AiDM refused or is unreachable — never destroy the user's download.
    fallBackToChrome();
  })();
}

chrome.downloads.onDeterminingFilename.addListener((downloadItem, suggest) => {
  interceptDownload(downloadItem, suggest);
  return true; // suggest() is called asynchronously — required by the API
});

// ── Early takeover (downloads.onCreated) ─────────────────────────────────────
// The determining-time handoff above only runs AFTER Chrome began target
// determination — and with "Ask where to save each file" enabled (or an
// explicit Save-image-as) Chrome raises its own Save As dialog during that
// determination. The desktop accepts the handoff instantly and opens its own
// Choose Download Location dialog, and Chrome's copy is only cancelled after
// that POST lands — so the user faces BOTH dialogs at once.
//
// Fix: decide at downloads.onCreated — the earliest possible signal — and
// cancel Chrome's copy there. A cancelled download aborts target
// determination and Chrome closes (or never opens) its Save As dialog, so
// AiDM's dialog is the only one the user sees. If AiDM then refuses the
// handoff, the download is restored natively (saveAs: true) so nothing is
// ever lost — cancel-first, but covered by an explicit fallback.
//
// blob:/data: URLs stay on the determining-time path: they are resolved by
// fetching the page's blob in this worker and cannot be restored natively if
// the handoff fails.

// Download ids taken over at onCreated, so the determining-time listener
// stands down instead of racing the early handoff with a second POST. NOTE:
// ids are deliberately NOT dropped when the download interrupts — the
// cancelled item's own onDeterminingFilename can still fire afterwards and
// must still see the marker. Bounded FIFO keeps the set tiny.
const takenOverIds = new Set();
const TAKEN_OVER_MAX = 200;

function markTakenOver(id) {
  if (typeof id !== 'number') return;
  takenOverIds.add(id);
  if (takenOverIds.size > TAKEN_OVER_MAX) takenOverIds.delete(takenOverIds.values().next().value);
}

// ==TEST-EXPORT-EARLY-TAKEOVER-BEGIN== (consumed by test/ext-early-takeover.js)
/**
 * Synchronous decision at downloads.onCreated time: should AiDM cancel this
 * brand-new browser download right now and hand it to the desktop itself?
 *
 * Deliberately conservative — every "no" here just falls back to the
 * determining-time handoff, which still works (it merely cannot stop Chrome's
 * Save As dialog):
 *  • app not marked connected (a stale cache must not cancel user downloads;
 *    the determining path re-checks the connection instead),
 *  • self-initiated downloads (the native fallback re-fires onCreated),
 *  • blob:/data: and other non-http(s) URLs,
 *  • anything the takeover gate rejects (site exclusions, hotkeys, type list).
 * @param {object} item chrome.downloads.DownloadItem at creation time
 * @param {{connected: boolean, gate: Object, shouldTakeOver: Function,
 *          isSelfDownload: Function, takenOverIds: Set<number>=}} ctx
 */
function shouldCancelAtCreation(item, ctx) {
  try {
    if (!item || typeof item.id !== 'number') return false;
    if (!ctx || ctx.connected !== true) return false;
    if (ctx.takenOverIds && ctx.takenOverIds.has(item.id)) return false;
    if (typeof ctx.isSelfDownload === 'function' && ctx.isSelfDownload(item)) return false;
    const url = String(item.finalUrl || item.url || '');
    if (!/^https?:/i.test(url)) return false;
    if (typeof ctx.shouldTakeOver === 'function' &&
        !ctx.shouldTakeOver(url, ctx.gate || {})) return false;
    return true;
  } catch (e) { return false; }
}
// ==TEST-EXPORT-EARLY-TAKEOVER-END==

chrome.downloads.onCreated.addListener((downloadItem) => {
  try {
    const take = shouldCancelAtCreation(downloadItem, {
      connected: isConnected,
      gate: {
        browserIntegration: settings.browserIntegration,
        interceptAll: settings.interceptAll,
        interceptFileTypes: settings.interceptFileTypes,
        excludedSites: settings.excludedSites,
        preventAt: keyPreventAt,
        forceAt: keyForceAt,
        nowMs: Date.now(),
      },
      shouldTakeOver,
      isSelfDownload,
      takenOverIds,
    });
    if (!take) return;
    markTakenOver(downloadItem.id);
    // Cancel FIRST — this is the whole point: a cancelled download aborts
    // Chrome's target determination, so the native Save As dialog never
    // opens (or closes if it already did).
    try {
      chrome.downloads.cancel(downloadItem.id, () => { void chrome.runtime.lastError; });
    } catch (e) { /* API unavailable — determining path still runs */ }
    safeRemoveChromeDownload(downloadItem.id); // erase the dead entry from the shelf
    (async () => {
      await initReady;
      if (!isConnected) await checkConnection();
      const url = downloadItem.finalUrl || downloadItem.url;
      const sent = await sendToAiDM(url, downloadItem.filename, {
        referrer: downloadItem.referrer,
        fileSize: downloadItem.fileSize,
        mime: downloadItem.mime,
      });
      if (sent && (sent.sent || sent.duplicate)) {
        try {
          chrome.notifications.create({
            type: 'basic',
            iconUrl: 'icon128.png',
            title: 'AiDM',
            message: (sent.duplicate ? 'Already in AiDM: ' : 'Download started: ') +
              (downloadItem.filename || extractFilename(url)),
          });
        } catch (e) {}
        return;
      }
      // AiDM refused or died between the cancel and the POST — restore the
      // download natively, with Chrome's own Save As prompt, so the user's
      // file is never lost. markSelfDownload() inside keeps this loop-free.
      await nativeDownloadToBrowser({
        url,
        filename: downloadItem.filename || extractFilename(url),
        referrer: downloadItem.referrer || null,
        tabId: typeof downloadItem.tabId === 'number' ? downloadItem.tabId : undefined,
        saveAs: true,
      });
    })();
  } catch (e) { /* never break download creation */ }
});

// ── Context Menus ─────────────────────────────────────────────────────────────

chrome.runtime.onInstalled.addListener(() => {
  // removeAll first: onInstalled also fires on browser/extension update, and
  // re-creating an existing id throws "Cannot create item with duplicate id".
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: 'aidm-download-link',
      title: '⬇️ Download with AiDM',
      contexts: ['link'],
    });

    chrome.contextMenus.create({
      id: 'aidm-download-video',
      title: '🎬 Download video with AiDM',
      contexts: ['video', 'audio'],
    });

    chrome.contextMenus.create({
      id: 'aidm-download-image',
      title: '🖼️ Download image with AiDM',
      contexts: ['image'],
    });

    chrome.contextMenus.create({
      id: 'aidm-download-all',
      title: '📋 Download all links with AiDM',
      contexts: ['page', 'selection'],
    });

    chrome.contextMenus.create({
      id: 'aidm-download-browser',
      title: '🌐 Download with browser (fallback)',
      contexts: ['link', 'video', 'audio', 'image'],
    });
  });
  checkConnection();
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId === 'aidm-download-link') {
    await sendToAiDM(info.linkUrl, extractFilename(info.linkUrl));
  } else if (info.menuItemId === 'aidm-download-video') {
    const url = info.srcUrl || info.linkUrl;
    await sendToAiDM(url, extractFilename(url));
  } else if (info.menuItemId === 'aidm-download-image') {
    await sendToAiDM(info.srcUrl, extractFilename(info.srcUrl));
  } else if (info.menuItemId === 'aidm-download-all') {
    // Target the frame the user clicked. A tab-wide broadcast runs the
    // collector once per frame, so an iframe page sent duplicate batches.
    chrome.tabs.sendMessage(tab.id, { action: 'collect-links' }, { frameId: info.frameId || 0 }, () => {
      // Consume lastError (unhandled it logs "message port closed") and tell
      // the user when no content script can answer (chrome://, web store,
      // PDF viewer, pages loaded before the extension).
      if (chrome.runtime.lastError) {
        try {
          chrome.notifications.create({
            type: 'basic',
            iconUrl: 'icon128.png',
            title: 'AiDM',
            message: 'Cannot collect links on this page: ' + chrome.runtime.lastError.message,
          });
        } catch (e) {}
      }
    });
  } else if (info.menuItemId === 'aidm-download-browser') {
    // Last-resort native download (see nativeDownloadToBrowser): Chrome
    // fetches the file itself when the desktop engine is refused.
    const url = info.linkUrl || info.srcUrl;
    let tabUrl = null;
    try { tabUrl = tab && tab.url; } catch (e) {}
    const r = await nativeDownloadToBrowser({ url, filename: extractFilename(url), referrer: tabUrl, tabId: tab && typeof tab.id === 'number' ? tab.id : undefined });
    if (!r.success) {
      try {
        chrome.notifications.create({
          type: 'basic',
          iconUrl: 'icon128.png',
          title: 'AiDM',
          message: 'Browser download failed: ' + (r.error || 'unknown error'),
        });
      } catch (e) {}
    }
  }
});

// ── MAIN-world interceptor injection ──────────────────────────────────────────
// A manifest-declared MAIN-world script cannot keep a secret: whatever token it
// used to authenticate its window.postMessage would have to cross into the
// page's realm, where page script can read it and forge messages. So the worker
// mints a nonce per frame and injects the interceptor with that nonce as a
// function argument — it then lives in a closure the page cannot reach, and the
// content script only accepts messages carrying the nonce it was issued.

/** tabId:frameId -> nonce issued to that frame's interceptor. */
const interceptorNonces = new Map();

function frameKey(tabId, frameId) {
  return `${tabId}:${frameId}`;
}

function forgetInterceptorFrames(tabId) {
  const prefix = `${tabId}:`;
  for (const key of interceptorNonces.keys()) {
    if (key.startsWith(prefix)) interceptorNonces.delete(key);
  }
}

function newInterceptorNonce() {
  try { return crypto.randomUUID(); } catch (e) {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  }
}

/**
 * Persist the nonce map. The worker is killed aggressively; without this a
 * restart between injection and the content script's request would leave it
 * with no nonce, and it would drop every message the live interceptor sends.
 */
function persistInterceptorNonces() {
  try {
    chrome.storage.session.set({ interceptorNonces: Object.fromEntries(interceptorNonces) });
  } catch (e) { /* session storage unavailable — the in-memory map still works */ }
}

function injectInterceptor(tabId, frameId) {
  if (typeof tabId !== 'number' || tabId < 0) return;
  const fid = typeof frameId === 'number' ? frameId : 0;
  const nonce = newInterceptorNonce();
  interceptorNonces.set(frameKey(tabId, fid), nonce);
  persistInterceptorNonces();
  try {
    chrome.scripting.executeScript({
      target: { tabId, frameIds: [fid] },
      world: 'MAIN',
      func: installInterceptor,
      args: [nonce],
    }).catch(() => { /* chrome:// page, PDF viewer, discarded frame */ });
  } catch (e) { /* scripting unavailable for this URL */ }
}

/**
 * The nonce issued to a frame, or null when none is live. Falls back to
 * session storage because the worker may have restarted since injection.
 * @param {number} tabId
 * @param {number} frameId
 * @returns {Promise<string|null>}
 */
async function interceptorNonceFor(tabId, frameId) {
  if (typeof tabId !== 'number') return null;
  const fid = typeof frameId === 'number' ? frameId : 0;
  const key = frameKey(tabId, fid);
  const live = interceptorNonces.get(key);
  if (live) return live;
  try {
    const stored = await chrome.storage.session.get('interceptorNonces');
    const map = stored && stored.interceptorNonces;
    if (map && map[key]) {
      interceptorNonces.set(key, map[key]);
      return map[key];
    }
  } catch (e) { /* fall through to a fresh injection */ }
  // Nothing on record: the worker restarted before the map was persisted, or
  // this frame was injected by an older build. Inject now and hand back the
  // fresh nonce — the previous instance's messages are simply rejected, and
  // the content script's own dedup absorbs any duplicate detection.
  injectInterceptor(tabId, fid);
  return interceptorNonces.get(key) || null;
}

try {
  chrome.webNavigation.onCommitted.addListener((details) => {
    // A main-frame commit invalidates every subframe nonce from the old page.
    if (details.frameId === 0) forgetInterceptorFrames(details.tabId);
    injectInterceptor(details.tabId, details.frameId);
  });
} catch (e) { /* webNavigation unavailable — the popup still scans the DOM */ }

// ── Message Handling ──────────────────────────────────────────────────────────

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.action === 'get-interceptor-nonce') {
    const tabId = sender && sender.tab ? sender.tab.id : undefined;
    interceptorNonceFor(tabId, sender ? sender.frameId : 0)
      .then((nonce) => sendResponse({ nonce }))
      .catch(() => sendResponse({ nonce: null }));
    return true;
  }

  // Generated-file blob bytes read in the page context by content.js. The
  // service worker cannot fetch a page's blob URL (cross-partition, M137+),
  // so the bytes arrive as a bounded data: URL instead.
  if (msg.action === 'file-blob-download') {
    sendBridgedFileBlob(msg).then(r => sendResponse({
      success: !!(r && r.success),
      duplicate: !!(r && r.duplicate),
      error: (r && r.error) || undefined,
    }));
    return true;
  }

  if (msg.action === 'batch-download') {
    sendBatchToAiDM(msg.urls).then(success => sendResponse({ success }));
    return true;
  }

  if (msg.action === 'single-download') {
    // Fall back to the filename sniffed from the response headers when the
    // caller has none — mirrors the name a native browser download would use.
    const sniff = getStreamMeta(msg.url);
    const filename = msg.filename || (sniff && sniff.filename) || undefined;
    sendToAiDM(msg.url, filename, msg.opts).then(r => sendResponse({
      success: !!(r && r.success),
      duplicate: !!(r && r.duplicate),
      offline: !!(r && r.offline),
      error: (r && r.error) || undefined,
    }));
    return true;
  }

  // Last-resort native download: Chrome fetches the file itself (correct
  // SameSite cookies, Sec-Fetch-*, TLS fingerprint) with the page Referer
  // injected via a short-lived session rule. For strict CDNs that refuse the
  // desktop engine (401/403/501) while the browser plays fine.
  if (msg.action === 'native-download') {
    nativeDownloadToBrowser({
      url: msg.url,
      filename: msg.filename,
      referrer: msg.referrer || msg.pageUrl || (msg.opts && (msg.opts.pageUrl || msg.opts.referrer)) || null,
      tabId: sender && sender.tab && typeof sender.tab.id === 'number' ? sender.tab.id : undefined,
    }).then(
      (r) => sendResponse(r),
      (err) => sendResponse({ success: false, error: String((err && err.message) || err) })
    );
    return true;
  }

  if (msg.action === 'check-connection') {
    initReady.then(() => checkConnection()).then(connected => {
      // Only what the popup actually reads. `settings` carried the user's
      // local download folder paths (categoryPaths) plus the excluded-site
      // list to the extension for no reason.
      sendResponse({ connected, intercepted: interceptedCount });
    });
    return true;
  }

  if (msg.action === 'videos-with-quality') {
    // Content script found videos with quality variants
    sendVideoDetection({
      pageTitle: msg.pageTitle,
      pageUrl: msg.pageUrl,
      videos: msg.videos,
    }).then(result => {
      sendResponse({ ok: true, result });
    });
    return true;
  }

  // One round-trip for the capsule/popup: recent tab streams + sent URLs
  if (msg.action === 'get-panel-data') {
    // Async: the persisted state must be rehydrated first, or a freshly
    // woken worker answers with empty streams/sent sets.
    initReady.then(() => {
      // Content scripts may only read their OWN tab's stream history — a
      // frame must not lift another tab's sniffed media URLs by naming its
      // tabId. Only extension pages (popup, no sender.tab) may name one.
      const tabId = (sender.tab && sender.tab.id != null)
        ? sender.tab.id
        : (msg.tabId != null ? msg.tabId : (sender.tab && sender.tab.id));
      // Page-load floor for stream freshness. Content scripts send their own
      // performance.timeOrigin; the popup has no page clock, so fall back to
      // the tab's last-navigation time recorded by this worker.
      const since = (typeof msg.since === 'number' && msg.since > 0)
        ? msg.since
        : (tabNavAt.get(tabId) || 0);
      // Attach fresh response metadata (native filename + exact size) so the
      // capsule rows mirror what a browser download would have produced.
      const now = Date.now();
      const meta = {};
      for (const [k, v] of streamMeta) {
        if (now - v.time < META_KEEP_MS) {
          meta[k] = { filename: v.filename, size: v.size, contentType: v.contentType };
        }
      }
      sendResponse({ streams: getTabStreams(tabId, since), sent: [...sentExact].slice(-500), meta, dashActive: isDashActiveTab(tabDashActive, tabId) });
    });
    return true;
  }

  // Capsule link liveness check — see probeStreamUrl() above.
  if (msg.action === 'probe-streams') {
    probeStreamUrls(msg.urls, msg.referrer).then(probes => sendResponse({ probes }));
    return true;
  }

  // CORS-free HLS master expansion (see expandHlsUrl above). The content
  // script's own fetch is bound by the page's CORS policy, so private-CDN
  // masters (stream-private-*, KVS …) never expanded there.
  if (msg.action === 'expand-hls') {
    expandHlsUrl(msg.url, msg.referrer).then(r => sendResponse(r));
    return true;
  }

  // Batch master-candidate validation for reconstructed master URLs —
  // used when only a child/variant playlist was sniffed (see
  // reconstructMasterCandidates in content.js). `sources` maps each
  // candidate to the sniffed row it was derived from (header inheritance).
  if (msg.action === 'expand-hls-batch') {
    expandHlsUrls(msg.urls, msg.referrer, msg.sources).then(r => sendResponse({ results: r }));
    return true;
  }

  // Embed resolution via the real browser network stack — fallback for when
  // the desktop's own page fetch is bot-walled (mydaddy.cc serves some
  // clients a stub). If this tab can play the video, this fetch can read the
  // player page (Chrome TLS fingerprint, user cookies, residential IP).
  // Variants are forwarded as video-detected so the normal quality picker
  // opens on the desktop.
  if (msg.action === 'resolve-embed') {
    resolveEmbedViaBrowser(msg.url, msg.referrer).then(
      async (r) => {
        try {
          await fetch(`${AIDM_API_BASE}/api/video-detected`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              pageTitle: r.title,
              pageUrl: r.canonicalUrl,
              thumbnail: r.thumbnail || undefined,
              duration: r.duration || undefined,
              provider: r.provider,
              videos: r.videos,
              cookies: r.cookies || undefined,
            }),
            signal: AbortSignal.timeout(5000),
          });
        } catch (e) { /* desktop unreachable — still report what we found */ }
        sendResponse({ success: true, count: r.videos.length, title: r.title, videos: r.videos });
      },
      (err) => sendResponse({ success: false, error: String((err && err.message) || err) })
    );
    return true;
  }

  // Takeover hotkey state from the content script's key tracker. `false`
  // clears immediately; otherwise entries expire via keyFresh() so a stuck
  // key can never hijack downloads forever.
  if (msg.action === 'key-state') {
    const now = Date.now();
    if (msg.prevent) keyPreventAt = now; else if (msg.prevent === false) keyPreventAt = 0;
    if (msg.force) keyForceAt = now; else if (msg.force === false) keyForceAt = 0;
    sendResponse({ ok: true });
    return false;
  }

  // Content scripts ask for the configured force-takeover key.
  if (msg.action === 'get-settings') {
    sendResponse({ forceTakeoverKey: settings.forceTakeoverKey || 'Shift' });
    return false;
  }
});

// ── Helpers ───────────────────────────────────────────────────────────────────

// ── Embed parsers (mydaddy.cc / hqporner.com) ───────────────────────────────
// Pure logic mirrors src/embed-resolver.js — keep the two in sync.
// test/embed-resolver.js asserts behavioral parity on shared fixtures, so a
// drift here fails the suite rather than surprising users.
const QUALITY_RESOLUTION = {
  2160: '3840x2160',
  1440: '2560x1440',
  1080: '1920x1080',
  720: '1280x720',
  480: '854x480',
  360: '640x360',
  240: '426x240',
};

function qualityFromLabel(h) {
  const m = /(\d{3,4})\s*p\b/i.exec(String(h || ''));
  if (!m) return null;
  const height = parseInt(m[1], 10);
  return QUALITY_RESOLUTION[height] ? height : null;
}

function textOf(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script\s*>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style\s*>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractEmbedTitle(html, hostname) {
  const isUsable = (t) => {
    const s = String(t || '').replace(/\s+/g, ' ').trim();
    if (s.length < 2) return false;
    if (/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(s)) return false;
    if (/^(video|watch|play|player|home|index|untitled|download|media|clip|embed)$/i.test(s)) return false;
    return true;
  };
  const clean = (t) => {
    let s = String(t || '').replace(/\s+/g, ' ').trim();
    s = s.replace(/\s*[-|–—:|]\s*[\w.-]+\.(cc|com|net|org|io|tv|xxx|porn|sex|video)\s*$/i, '').trim();
    return isUsable(s) ? s.slice(0, 100) : null;
  };
  let m = /<meta[^>]+property=["']og:title["'][^>]*content=["']([^"']{2,200})["']/i.exec(html || '');
  if (m && clean(m[1])) return clean(m[1]);
  m = /<title[^>]*>([^<]{2,200})<\/title\s*>/i.exec(html || '');
  if (m) {
    const c = clean(m[1]);
    if (c && !(hostname && c.toLowerCase() === String(hostname).toLowerCase())) return c;
  }
  m = /<h1[^>]*>([\s\S]{2,200}?)<\/h1\s*>/i.exec(html || '');
  if (m) {
    const c = clean(textOf(m[1]));
    if (c) return c;
  }
  return null;
}

function extractMydaddyEmbed(html) {
  const src = String(html || '');
  let m = /<iframe[^>]+src=["'](\/\/mydaddy\.cc\/video\/[A-Za-z0-9]+\/?(?:&alt)?)["']/i.exec(src);
  if (m) {
    const base = ('https:' + m[1].replace(/&amp;/g, '&')).split('&alt')[0].replace(/\/+$/, '');
    return base + '/';
  }
  m = /\/(?:blocks\/)?(?:alt|native)player\.php\?i=\/\/mydaddy\.cc\/video\/([A-Za-z0-9]+)\/?/i.exec(src);
  if (m) return 'https://mydaddy.cc/video/' + m[1] + '/';
  m = /mydaddy\.cc\/video\/([A-Za-z0-9]{8,})/i.exec(src);
  if (m) return 'https://mydaddy.cc/video/' + m[1] + '/';
  return null;
}

function extractMydaddyVariants(html, pageUrl) {
  const src = String(html || '');
  const found = new Map();
  const mpdSeen = new Set();
  let mpdCount = 0;
  const take = (raw, labelHint) => {
    if (!raw || typeof raw !== 'string') return;
    let u = raw.trim().replace(/&amp;/g, '&').replace(/["'\),;\\]+$/, '');
    if (!u) return;
    if (u.startsWith('//')) u = 'https:' + u;
    else if (!/^[a-z][a-z0-9+.-]*:/i.test(u)) {
      try { u = new URL(u, pageUrl || undefined).href; } catch (e) { return; }
    }
    if (!/^https?:\/\//i.test(u)) return;
    const isHls = /\.m3u8(\?|#|$)/i.test(u);
    const isMp4 = /\.(mp4|m4v|webm|mkv|mov)(\?|#|$)/i.test(u);
    const isMpd = /\.mpd(\?|#|$)/i.test(u);
    if (isMpd) {
      try {
        const n = new URL(u, pageUrl || undefined).href;
        if (!mpdSeen.has(n)) { mpdSeen.add(n); mpdCount++; }
      } catch (e) { mpdCount++; }
      return;
    }
    if (!isMp4 && !isHls) return;
    if (/\.(jpe?g|png|gif|webp|avif|bmp|svg|ico|css|js|vtt|srt|woff2?)(\?|#|$)/i.test(u)) return;
    try {
      const normalized = new URL(u, pageUrl || undefined).href;
      if (!found.has(normalized)) {
        found.set(normalized, { url: normalized, format: isHls ? 'hls' : 'mp4', labelHint: labelHint || null });
      }
    } catch (e) { /* malformed URL — skip */ }
  };
  const attrRe = /(?:href|src)\s*=\s*["']((?:https?:)?\/\/[^"'<>\s]+\.(?:mp4|m4v|webm|mkv|mov|m3u8|mpd)[^"'<>\s]*|[^"'<>\s]+\.(?:mp4|m4v|webm|mkv|mov|m3u8|mpd)[^"'<>\s]*)["']/gi;
  let m;
  while ((m = attrRe.exec(src)) !== null) take(m[1]);
  const jsRe = /(?:video_(?:url|alt_url\d*)|["']?(?:file|src|url|source)["']?)\s*[:=]\s*["']([^"']+\.(?:mp4|m4v|webm|mkv|mov|m3u8|mpd)[^"']*)["']/gi;
  while ((m = jsRe.exec(src)) !== null) take(m[1]);
  const out = [];
  for (const entry of found.values()) {
    const url = entry.url, format = entry.format, labelHint = entry.labelHint;
    let height = null;
    if (format === 'mp4') {
      const pathQ = /\/(\d{3,4})\.(?:mp4|m4v|mkv|webm|mov)(?:[?#]|$)/i.exec(url);
      if (pathQ && QUALITY_RESOLUTION[parseInt(pathQ[1], 10)]) {
        height = parseInt(pathQ[1], 10);
      } else {
        const anyQ = /(\d{3,4})p/i.exec(url);
        if (anyQ && QUALITY_RESOLUTION[parseInt(anyQ[1], 10)]) height = parseInt(anyQ[1], 10);
      }
    } else {
      const anyQ = /(\d{3,4})p/i.exec(url);
      if (anyQ && QUALITY_RESOLUTION[parseInt(anyQ[1], 10)]) height = parseInt(anyQ[1], 10);
    }
    if (!height && labelHint) {
      const lh = qualityFromLabel(labelHint);
      if (lh) height = lh;
    }
    if (!height) {
      const idx = src.indexOf(url.replace(/^https?:/, ''));
      const window = idx >= 0 ? src.slice(Math.max(0, idx - 160), idx + url.length + 160) : '';
      const wq = /(\d{3,4})\s*p\b/i.exec(window);
      if (wq && QUALITY_RESOLUTION[parseInt(wq[1], 10)]) height = parseInt(wq[1], 10);
    }
    out.push({
      url,
      contentType: format === 'hls' ? 'application/x-mpegURL' : 'video/mp4',
      isMp4: format === 'mp4',
      bitrate: 0,
      width: height && QUALITY_RESOLUTION[height] ? parseInt(QUALITY_RESOLUTION[height].split('x')[0], 10) : 0,
      height: height || 0,
      quality: height ? height + 'p' : 'unknown',
    });
  }
  out.sort((a, b) => (Number(b.isMp4) - Number(a.isMp4)) ||
                     (b.height - a.height) || (b.bitrate - a.bitrate));
  out._mpdCount = mpdCount;
  return out;
}

function extractDurationSeconds(html) {
  const src = String(html || '');
  let m = /(\d+)\s*min\s*(\d+)\s*sec/i.exec(src) || /(\d+)\s*m\s*(\d+)\s*s\b/i.exec(src);
  if (m) return parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
  m = /duration["']?\s*[:=]\s*["']?(\d+)\s*:\s*(\d{1,2})/i.exec(src);
  if (m) return parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
  return null;
}

function extractThumbnail(html, pageUrl) {
  const src = String(html || '');
  let m = /<meta[^>]+property=["']og:image["'][^>]*content=["']([^"']+)["']/i.exec(src);
  const abs = (u) => {
    if (!u) return null;
    try {
      const href = new URL(String(u).replace(/&amp;/g, '&'), pageUrl || undefined).href;
      return /^https?:/i.test(href) ? href : null;
    } catch (e) { return null; }
  };
  if (m) { const t = abs(m[1]); if (t) return t; }
  m = /<video[^>]+poster=["']([^"']+)["']/i.exec(src);
  if (m) { const t = abs(m[1]); if (t) return t; }
  return null;
}

function safeTitle(s, fallback) {
  const cleaned = String(s || 'video')
    .replace(/[<>:\"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  return cleaned || fallback;
}

/** Minimal page-URL shape check (mirrors parseEmbedUrl in src/embed-resolver.js). */
function parseEmbedUrlShape(input) {
  let u;
  try { u = new URL(String(input == null ? '' : input).trim()); }
  catch (e) { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  if (host === 'mydaddy.cc' || host === 'www.mydaddy.cc') {
    const m = /^\/video\/([A-Za-z0-9]+)\/?(?:[?&]alt)?\/?$/i.exec(u.pathname);
    if (!m) return null;
    return { provider: 'mydaddy', id: m[1], pageUrl: 'https://mydaddy.cc/video/' + m[1] + '/' };
  }
  if (host === 'hqporner.com' || host === 'www.hqporner.com' || host === 'm.hqporner.com') {
    const m = /^\/hdporn\/(\d+)-([^/]*)\.html$/i.exec(u.pathname);
    if (!m) return null;
    const slug = /^[A-Za-z0-9_-]{1,120}$/.test(m[2] || '') ? m[2] : 'video';
    return { provider: 'hqporner', id: m[1], pageUrl: 'https://hqporner.com/hdporn/' + m[1] + '-' + slug + '.html' };
  }
  return null;
}

/**
 * Resolve a mydaddy/hqporner page with the browser's own network stack.
 * Same result shape as resolveEmbedVideos in src/embed-resolver.js, plus the
 * session cookies the desktop quality-picker download replays.
 */
async function resolveEmbedViaBrowser(url, referrer) {
  const parsed = parseEmbedUrlShape(url);
  if (!parsed) throw new Error('Not a mydaddy.cc or hqporner.com video URL');

  const fetchHtmlBrowser = async (target, ref) => {
    const headers = {
      'Accept': 'text/html,application/xhtml+xml',
      'Accept-Language': (navigator.language || 'en-US') + ',en;q=0.9',
    };
    if (ref) headers.Referer = ref;
    const resp = await fetch(target, {
      credentials: 'include',
      redirect: 'follow',
      signal: AbortSignal.timeout(20000),
      headers,
    });
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    const text = await resp.text();
    if (text.length > 3 * 1024 * 1024) throw new Error('page too large');
    return { html: text, finalUrl: resp.url || target };
  };

  let mydaddyUrl;
  let title = null, thumbnail = null, duration = null;
  if (parsed.provider === 'hqporner') {
    let hqHtml;
    try {
      hqHtml = (await fetchHtmlBrowser(parsed.pageUrl, referrer)).html;
    } catch (e) {
      throw new Error('Could not load the hqporner page (' + (e.message || e) + ')');
    }
    title = extractEmbedTitle(hqHtml, 'hqporner.com');
    thumbnail = extractThumbnail(hqHtml, parsed.pageUrl);
    duration = extractDurationSeconds(hqHtml);
    const embed = extractMydaddyEmbed(hqHtml);
    if (!embed) throw new Error('No playable video found on this hqporner page (player embed missing)');
    mydaddyUrl = embed;
  } else {
    mydaddyUrl = parsed.pageUrl;
  }

  let mdHtml;
  try {
    mdHtml = (await fetchHtmlBrowser(mydaddyUrl, parsed.provider === 'hqporner' ? parsed.pageUrl : referrer)).html;
  } catch (e) {
    throw new Error('Could not load the mydaddy player page (' + (e.message || e) + ')');
  }
  if (!title) title = extractEmbedTitle(mdHtml, 'mydaddy.cc');
  if (!thumbnail) thumbnail = extractThumbnail(mdHtml, mydaddyUrl);
  const variants = extractMydaddyVariants(mdHtml, mydaddyUrl);
  if (!variants.length) {
    if (variants._mpdCount > 0) {
      throw new Error('This page only offers DASH streams (.mpd), which AiDM cannot download yet');
    }
    throw new Error('No downloadable video found on this page (it may have been removed or require login)');
  }

  const label = safeTitle(title || 'video', 'video');
  const videos = variants.map((v) => {
    const isHls = v.isMp4 === false;
    return {
      url: v.url,
      quality: v.quality || 'unknown',
      resolution: v.width && v.height ? v.width + 'x' + v.height : null,
      format: isHls ? 'hls' : 'mp4',
      size: null,
      filename: label + (v.quality && v.quality !== 'unknown' ? ' [' + v.quality + ']' : '') + '.' + (isHls ? 'm3u8' : 'mp4'),
    };
  });

  // Session cookies for the desktop quality-picker download path.
  let cookies = null;
  try {
    const hosts = new Set([mydaddyUrl, new URL(mydaddyUrl).hostname]);
    if (parsed.provider === 'hqporner') {
      hosts.add(parsed.pageUrl);
      try { hosts.add(new URL(parsed.pageUrl).hostname); } catch (e) {}
    }
    const all = await collectCookies(hosts);
    if (all.length) cookies = all.join('; ');
  } catch (e) { /* cookies API unavailable — proceed without */ }

  return {
    provider: parsed.provider,
    id: parsed.provider === 'hqporner' ? parsed.id : mydaddyIdShape(mydaddyUrl),
    title: label,
    thumbnail,
    duration,
    canonicalUrl: mydaddyUrl,
    videos,
    cookies,
  };
}

function mydaddyIdShape(pageUrl) {
  const m = /\/video\/([A-Za-z0-9]+)/i.exec(String(pageUrl || ''));
  return m ? m[1] : 'video';
}

// Browser-takeover controls (v4.3.0, original AiDM implementation).
// Pure functions — the regression harness (test/interception.js) extracts and
// exercises the SHIPPED definitions below.

/** True when the URL's file extension is on the auto-capture type list. */
function matchesFileType(url, types) {
  try {
    const list = Array.isArray(types) ? types : [];
    if (!list.length) return false;
    const set = new Set(list.map(t => String(t).toLowerCase().replace(/^\.+/, '')));
    const pathname = new URL(String(url)).pathname;
    const parts = pathname.split('/').filter(Boolean);
    const base = parts.length ? decodeURIComponent(parts.pop()) : '';
    const m = /\.([A-Za-z0-9]{1,10})$/.exec(base);
    if (!m) return false;
    return set.has(m[1].toLowerCase());
  } catch (e) { return false; }
}

/** True when the URL belongs to an excluded site (exact or subdomain). */
function isExcludedSite(url, sites) {
  try {
    const host = new URL(String(url)).hostname.toLowerCase().replace(/\.$/, '');
    if (!host) return false;
    for (const s of (sites || [])) {
      const site = String(s).toLowerCase().trim().replace(/\.$/, '');
      if (!site) continue;
      if (host === site || host.endsWith('.' + site)) return true;
    }
    return false;
  } catch (e) { return false; }
}

/** True when a hotkey timestamp is still fresh (not expired). */
function keyFresh(ts, nowMs) {
  const t = Number(ts) || 0;
  const now = Number(nowMs) || Date.now();
  return t > 0 && (now - t) < KEY_STATE_TTL_MS;
}

/**
 * Should AiDM automatically take over this native browser download?
 * Explicit user actions (capsule/popup/menu) never consult this — only the
 * automatic downloads-API interception does.
 */
function shouldTakeOver(url, opts) {
  const o = opts || {};
  if (o.browserIntegration === false) return false;
  if (isExcludedSite(url, o.excludedSites)) return false;
  if (keyFresh(o.preventAt, o.nowMs)) return false;
  if (keyFresh(o.forceAt, o.nowMs)) return true;
  if (o.interceptAll !== false) return true;
  return matchesFileType(url, o.interceptFileTypes);
}

// ── Native browser fallback (v4.3.2, original AiDM implementation) ─────────
// Pure rule builder (test/browser-engine.js extracts the SHIPPED definition).

const AIDM_DNR_RULE_BASE = 7000;
const AIDM_DNR_RULE_TTL_MS = 5 * 60 * 1000;
// ruleId -> expiry (epoch ms). The old in-worker counter reset to 7000 on
// every worker restart and collided with still-live session rules, and the
// 5-minute setTimeout cleanup never fired once Chrome suspended the worker.
// The map is persisted with the session state (persistState) so restarts can
// expire rules properly and always pick max(existing id) + 1.
const aidmDnrExpiry = new Map();

/** Session DNR rule setting the page Referer for one download host.
 * Confined to the requesting tab when one is known — without `tabIds` the
 * rule is browser-global for its 5-minute TTL and would rewrite the Referer
 * of that host in EVERY tab and frame. */
function buildAidmRefererRule(id, domain, referer, tabId) {
  const condition = {
    urlFilter: '||' + domain + '/',
    resourceTypes: ['main_frame', 'sub_frame', 'xmlhttprequest', 'media', 'other'],
  };
  if (typeof tabId === 'number') condition.tabIds = [tabId];
  return {
    id,
    priority: 1,
    action: {
      type: 'modifyHeaders',
      requestHeaders: [{ header: 'Referer', operation: 'set', value: String(referer).slice(0, 512) }],
    },
    condition,
  };
}

/** Ensure a short-lived Referer rule for the download host. Never throws. */
async function ensureAidmRefererRule(url, referer, tabId) {
  if (!chrome.declarativeNetRequest || !url || !referer) return false;
  let domain = '';
  try { domain = new URL(String(url)).hostname; } catch (e) { return false; }
  if (!domain) return false;
  try {
    await initReady;
    const filter = '||' + domain + '/';
    const now = Date.now();
    const rules = await chrome.declarativeNetRequest.getSessionRules();
    const liveIds = new Set((rules || []).map(r => r && r.id).filter(id => typeof id === 'number'));
    // Remove rules whose TTL elapsed (their setTimeout cleaner may have died
    // with a suspended worker); the expiry map is the durable source.
    const expired = [];
    for (const [id, exp] of [...aidmDnrExpiry]) {
      if (exp <= now) {
        aidmDnrExpiry.delete(id);
        if (liveIds.has(id)) { expired.push(id); liveIds.delete(id); }
      }
    }
    if (expired.length) {
      try { await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: expired }); } catch (e) {}
    }
    const sameShape = (r) => {
      const cond = r && r.condition;
      if (!cond || cond.urlFilter !== filter) return false;
      if (!((r.action && r.action.requestHeaders) || []).some(h => String(h.header || '').toLowerCase() === 'referer')) return false;
      const have = Array.isArray(cond.tabIds) ? cond.tabIds : null;
      if (typeof tabId === 'number') return !!have && have.length === 1 && have[0] === tabId;
      return !have; // no tab requested → only an unscoped rule covers it
    };
    const covered = (rules || []).some(r => r && liveIds.has(r.id) && r.id >= AIDM_DNR_RULE_BASE && sameShape(r));
    if (covered) return true;
    // Next id = max(existing session rule id) + 1 — never collides with a
    // rule that outlived the worker's in-memory counter.
    let ruleId = AIDM_DNR_RULE_BASE;
    for (const id of liveIds) if (id >= ruleId) ruleId = id + 1;
    await chrome.declarativeNetRequest.updateSessionRules({
      addRules: [buildAidmRefererRule(ruleId, domain, referer, tabId)],
    });
    aidmDnrExpiry.set(ruleId, now + AIDM_DNR_RULE_TTL_MS);
    schedulePersist();
    // Best-effort in-worker cleanup; if the worker is suspended before it
    // fires, the expiry map above removes the rule on the next call.
    setTimeout(() => {
      try {
        chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ruleId] }).catch(() => {});
        aidmDnrExpiry.delete(ruleId);
      } catch (e) {}
    }, AIDM_DNR_RULE_TTL_MS);
    return true;
  } catch (e) { return false; }
}

/**
 * Download via Chrome itself. SameSite cookies, Sec-Fetch-* and the TLS
 * fingerprint are exactly right because it IS the browser downloading.
 * @returns {Promise<{success: boolean, downloadId?: number, error?: string}>}
 */
// Self-initiated download markers: chrome.downloads.download() re-fires
// onDeterminingFilename, so without them the native fallback loops back into
// interceptDownload → sendToAiDM forever. The id is only known AFTER
// download() resolves but onDeterminingFilename can fire FIRST — hence the
// additional url+time marker set (TTL-bounded).
const selfDownloadIds = new Set();
const selfDownloadUrls = new Map(); // url / normalizeSentUrl(url) -> epoch ms
const SELF_DL_TTL_MS = 2 * 60 * 1000;

function markSelfDownload(url) {
  try {
    const now = Date.now();
    for (const [k, t] of selfDownloadUrls) {
      if (now - t > SELF_DL_TTL_MS) selfDownloadUrls.delete(k);
    }
    selfDownloadUrls.set(String(url), now);
    const n = normalizeSentUrl(url);
    if (n) selfDownloadUrls.set(n, now);
  } catch (e) { /* swallow */ }
}

function isSelfDownload(downloadItem) {
  try {
    if (downloadItem && selfDownloadIds.has(downloadItem.id)) return true;
    const now = Date.now();
    const urls = [downloadItem && downloadItem.finalUrl, downloadItem && downloadItem.url];
    for (const u of urls) {
      if (!u) continue;
      const t = selfDownloadUrls.get(String(u));
      if (t && now - t < SELF_DL_TTL_MS) return true;
      const n = normalizeSentUrl(u);
      if (n) {
        const t2 = selfDownloadUrls.get(n);
        if (t2 && now - t2 < SELF_DL_TTL_MS) return true;
      }
    }
  } catch (e) { /* swallow */ }
  return false;
}

// Drop a finished self-download's id so the marker set never grows.
try {
  chrome.downloads.onChanged.addListener((delta) => {
    try {
      if (delta && delta.state && (delta.state.current === 'complete' || delta.state.current === 'interrupted')) {
        selfDownloadIds.delete(delta.id);
      }
    } catch (e) {}
  });
} catch (e) { /* downloads API unavailable */ }

async function nativeDownloadToBrowser({ url, filename, referrer, saveAs, tabId }) {
  if (!url || !/^https?:/i.test(String(url))) {
    return { success: false, error: 'Missing url' };
  }
  try {
    if (referrer) await ensureAidmRefererRule(url, referrer, tabId);
    const name = (filename && String(filename).trim()) || extractFilename(url);
    // Mark BEFORE download(): onDeterminingFilename can fire before the
    // promise below resolves with the download id.
    markSelfDownload(String(url));
    const downloadId = await chrome.downloads.download({
      url: String(url),
      filename: name,
      // saveAs: true restores the download AiDM cancelled but could not hand
      // off — the user gets Chrome's own Save As dialog back.
      saveAs: saveAs === true,
      conflictAction: 'uniquify',
    });
    if (typeof downloadId === 'number') {
      selfDownloadIds.add(downloadId);
      if (selfDownloadIds.size > 100) selfDownloadIds.delete(selfDownloadIds.values().next().value);
    }
    if (saveAs !== true) {
      // With saveAs the user is already looking at Chrome's own dialog —
      // a notification under it is just noise.
      try {
        chrome.notifications.create({
          type: 'basic',
          iconUrl: 'icon128.png',
          title: 'AiDM',
          message: 'Browser download started: ' + name,
        });
      } catch (e) {}
    }
    return { success: true, downloadId };
  } catch (e) {
    return { success: false, error: (e && e.message) || String(e) };
  }
}

function extractFilename(url) {
  try {
    const pathname = new URL(url).pathname;
    let name = pathname.split('/').pop();
    if (!name || name === '/') name = 'download';
    return decodeURIComponent(name);
  } catch {
    return 'download';
  }
}

// Periodic connection check. MV3: setInterval dies with the suspended worker
// (it only ran while the worker happened to be awake) — chrome.alarms wakes
// the worker on schedule instead.
try {
  chrome.alarms.create('aidm-check-connection', { periodInMinutes: 0.5 });
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm && alarm.name === 'aidm-check-connection') checkConnection();
  });
} catch (e) { /* alarms unavailable */ }
try {
  chrome.runtime.onStartup.addListener(() => { checkConnection(); });
} catch (e) { /* runtime unavailable */ }
checkConnection();
