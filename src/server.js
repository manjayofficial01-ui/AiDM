const http = require('http');
const path = require('path');
const facebookResolver = require('./facebook-resolver.js');
const resolvers = require('./resolvers.js');
const { sanitizeDownloadPayload: sanitizeApiPayload } = require('./download-privacy');
const { isExtensionOrigin, isPairedExtension, normalizeExtensionOrigin } = require('./extension-pairing');
const { isAllowedSavePath } = require('./save-paths');
const { RemoteAccess } = require('./remote-access');

// Headers the extension is allowed to attach to a download so the desktop
// engine can replay anti-hotlink checks (Referer/Origin/UA). Everything
// else (notably Cookie/Authorization) is stripped for safety.
const HEADER_ALLOWLIST = ['referer', 'origin', 'user-agent', 'accept-language'];
// 128 MB — large enough to carry a base64 data: URL for image bytes
// (e.g. an AI-generated PNG/JPG the extension converted from blob:).
// The server is bound to 127.0.0.1 only, so localhost is the trust boundary.
const MAX_BODY_BYTES = 128 * 1024 * 1024;

/**
 * Simple sliding-window rate limiter for the resolve endpoints. Resolution
 * hits an external metadata source — without a cap, a runaway tab or a
 * malicious local page could hammer it in a loop.
 */
class RateLimiter {
  constructor(max, windowMs) {
    this.max = max;
    this.windowMs = windowMs;
    this.hits = [];
    // Lifetime counters power the Trust pane: an in-window count alone
    // hides a caller that has been hammering an endpoint all session.
    this.allowed = 0;
    this.rejected = 0;
  }
  allow() {
    const now = Date.now();
    this.hits = this.hits.filter(t => now - t < this.windowMs);
    if (this.hits.length >= this.max) { this.rejected++; return false; }
    this.hits.push(now);
    this.allowed++;
    return true;
  }
  reset() {
    this.hits = [];
    this.allowed = 0;
    this.rejected = 0;
  }
}

// 30 resolutions per minute per endpoint is far above interactive use. One
// limiter PER endpoint: a shared one let a runaway tab on /api/resolve
// starve the video endpoints (and vice versa).
const RESOLVE_LIMITERS = {
  '/api/resolve': new RateLimiter(30, 60 * 1000),
  '/api/resolve-twitter': new RateLimiter(30, 60 * 1000),
  '/api/resolve-facebook': new RateLimiter(30, 60 * 1000),
  '/api/resolve-youtube': new RateLimiter(30, 60 * 1000),
  // When /api/download routes a page URL through the resolver, this caps how
  // often a runaway tab can force resolution.
  '/api/download': new RateLimiter(30, 60 * 1000),
  // A batch fans out to the resolver once per line. Without its own cap a
  // single /api/batch call bypassed every resolve limit and could spawn 200
  // concurrent probes from one request.
  '/api/batch': new RateLimiter(10, 60 * 1000),
  // Device-code bootstrap: short codes, explicit human approval. Polling is
  // allowed at a normal interactive rate, code requests are deliberately rare.
  '/api/device-code': new RateLimiter(5, 60 * 1000),
  '/api/device-token': new RateLimiter(60, 60 * 1000),
  '/api/pause': new RateLimiter(60, 60 * 1000),
  '/api/resume': new RateLimiter(60, 60 * 1000),
  // UI-churn endpoints a runaway (or hostile paired) caller could otherwise
  // spam — video-detected pops the modal quality picker each time.
  '/api/video-detected': new RateLimiter(30, 60 * 1000),
  '/api/approve': new RateLimiter(60, 60 * 1000),
  '/api/remove': new RateLimiter(60, 60 * 1000),
  '/api/cancel': new RateLimiter(60, 60 * 1000),
  '/api/reject': new RateLimiter(60, 60 * 1000),
};

/**
 * Endpoints a remote device-code token may reach. Settings, file deletion,
 * video-detected UI churn and all resolvers are deliberately excluded — a
 * headless node manages the QUEUE, nothing else.
 */
const REMOTE_QUEUE_ENDPOINTS = new Set([
  '/api/status', '/api/downloads', '/api/download', '/api/batch',
  '/api/pause', '/api/resume', '/api/cancel',
]);

function sanitizeHeaders(input) {
  const out = {};
  if (!input || typeof input !== 'object') return out;
  for (const [k, v] of Object.entries(input)) {
    if (HEADER_ALLOWLIST.includes(String(k).toLowerCase()) && typeof v === 'string' && v.length < 2048) {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Origin gate. The 127.0.0.1 bind alone is NOT a security boundary: any web
 * page the user visits can fetch() the local port, and reflected CORS made
 * every response (settings incl. credentials, download history) readable
 * cross-origin. Trusted callers are:
 *   - no Origin header at all (curl, Node harnesses, native code)
 *   - localhost pages (the AiDM UI itself, dev tools)
 *   - browser extensions the user explicitly PAIRED (AUD-012)
 * Another installed extension can reach 127.0.0.1 with its own
 * chrome-extension:// origin, so an extension prefix is not proof of
 * identity — only an exact, user-approved origin passes. Untrusted origins
 * are refused BEFORE routing (a CORS header alone would still let
 * fire-and-forget form POSTs execute side effects), and only trusted origins
 * get an Access-Control-Allow-Origin reflection.
 */
function isTrustedOrigin(origin, pairedExtensions = []) {
  if (!origin) return true;
  if (isExtensionOrigin(origin)) return isPairedExtension(pairedExtensions, origin);
  try {
    const u = new URL(origin);
    if ((u.protocol === 'http:' || u.protocol === 'https:') &&
        (u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]')) {
      return true;
    }
  } catch (e) { /* malformed origin → untrusted */ }
  return false;
}

/**
 * Host gate against DNS rebinding. The 127.0.0.1 bind alone is not enough:
 * an attacker page can resolve its own domain to 127.0.0.1, and the request
 * then arrives with the ATTACKER's Host header - while isTrustedOrigin()
 * deliberately allows requests with no Origin header (curl, harnesses,
 * native callers), which a rebinding browser request also lacks. Checking
 * the Host header closes that hole: a real browser always sends the host it
 * actually dialed, so a rebound request carries a non-local Host and is
 * refused before routing.
 */
function isLocalHost(host) {
  if (!host || typeof host !== 'string') return false;
  try {
    const u = new URL('http://' + host);
    return u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]';
  } catch (e) {
    return false; // malformed Host  untrusted
  }
}

/**
 * A local web page: http(s) on localhost / 127.0.0.1 / [::1], any port.
 *
 * Any other app on this machine (a dev server, a dashboard, a random
 * localhost site the user visits) serves pages from such an origin and can
 * therefore REACH this API. Reads are harmless; a state-changing call from
 * such a page is a cross-site request the browser sends with the user's
 * session, which is exactly what the origin gate exists to prevent.
 */
function isLocalHttpOrigin(origin) {
  try {
    const u = new URL(String(origin || ''));
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    return u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]';
  } catch (e) {
    return false;
  }
}

// ── YouTube CDN guard ───────────────────────────────────────────────────────
// YouTube serves picture and sound as SEPARATE signed DASH tracks from
// googlevideo.com/videoplayback. They expire in minutes and need the player's
// own context (Range + the right Referer + a live signature), so replaying one
// through the native multi-segment engine yields ~30 bytes that the engine
// honestly reports as "100% complete" — the "downloaded a video that is 31
// bytes" bug.
//
// A googlevideo URL must therefore NEVER become a plain row. It is either
// rerouted to /api/resolve-youtube (which uses yt-dlp on the WATCH PAGE and
// offers real merged qualities), or refused outright.

/** True for YouTube's own media CDN (never a page URL).
 *
 *  Anything served from googlevideo.com is a player-side streaming endpoint
 *  — /videoplayback (the actual DASH tracks), /generate_204 (the player's
 *  connectivity probe that returns 204 0 bytes when fetched naively),
 *  /initplayback, /anything. They are NEVER files. Saving one to disk was
 *  the original "31-byte completed" bug for /videoplayback and the
 *  "HTTP 204 failed" bug for /generate_204. The host alone is the
 *  meaningful criterion; the path never was.
 */
function isYouTubeMediaUrl(url) {
  try {
    const u = new URL(String(url));
    return /(^|\.)googlevideo\.com$/i.test(String(u.hostname || ''));
  } catch (e) {
    return false; // not a URL at all → not a YouTube CDN url
  }
}

/**
 * The WATCH PAGE a YouTube CDN url belongs to, if the caller told us.
 *
 * The extension normally forwards it (`pageUrl`, `meta.pageUrl`, or the
 * Referer it captured). A bare CDN origin ("https://www.youtube.com/") is not
 * enough to resolve anything, so it is rejected.
 */
function youtubePageUrlFor(body, headers) {
  const b = body || {};
  const m = (b.meta && typeof b.meta === 'object') ? b.meta : {};
  const candidates = [
    b.pageUrl, b.url, m.pageUrl, m.ytUrl, b.referrer, b.referer,
    headers && (headers.Referer || headers.referer),
  ];
  for (const c of candidates) {
    if (!c || typeof c !== 'string') continue;
    try {
      if (resolvers.youtubeResolver.isYouTubeUrl(c)) return c;
    } catch (e) { /* not a YouTube page */ }
  }
  return null;
}

/**
 * IPC Server - Local HTTP server for Chrome Extension communication
 * Runs on localhost to receive download requests from the browser extension
 * Supports video detection with quality/resolution/size metadata
 */
class IPCServer {
  /**
   * @param {object} downloadManager
   * @param {{ pairedOrigins?: () => string[],
   *           onUnpairedExtension?: (origin: string) => boolean|Promise<boolean>,
   *           onDeviceCode?: (code: string) => void }} [options]
   *   `pairedOrigins` reads the persisted allowlist (settings) at call time;
   *   `onUnpairedExtension` asks the user (native prompt) and persists an
   *   approval. Missing handlers mean "deny" — never an implicit allow.
   */
  constructor(downloadManager, options = {}) {
    this.dm = downloadManager;
    this.server = null;
    this.port = 18765;
    this.onUnpairedExtension = typeof options.onUnpairedExtension === 'function'
      ? options.onUnpairedExtension
      : null;
    this._pairedOrigins = typeof options.pairedOrigins === 'function'
      ? options.pairedOrigins
      : () => {
        try { return (this.dm && this.dm.getSettings && this.dm.getSettings().trustedExtensionOrigins) || []; }
        catch (e) { return []; }
      };
    // One in-flight decision per origin; denied origins are blocked for this
    // session so a retry loop cannot re-prompt on every request.
    this._pairingPrompts = new Map();
    this._blockedOrigins = new Set();
    this.remote = new RemoteAccess();
    this._onDeviceCode = typeof options.onDeviceCode === 'function' ? options.onDeviceCode : null;
    // Read-only telemetry for the Trust pane. No request bodies, URLs or
    // credentials are retained — only counts of gate decisions.
    this._activity = { requests: 0, rejectedHost: 0, rejectedOrigin: 0, rejectedExtension: 0 };
  }

  /** Snapshot for the Settings › Trust pane. Never throws. */
  getStats() {
    const limiters = Object.entries(RESOLVE_LIMITERS).map(([endpoint, limiter]) => ({
      endpoint,
      inWindow: limiter.hits.length,
      max: limiter.max,
      windowMs: limiter.windowMs,
      allowed: limiter.allowed,
      rejected: limiter.rejected,
    }));
    return {
      running: !!this.server,
      port: this.port,
      activity: { ...this._activity },
      limiters,
      pairedOrigins: (() => { try { return (this._pairedOrigins() || []).slice(); } catch (e) { return []; } })(),
      blockedOrigins: [...this._blockedOrigins],
      pendingPairings: [...this._pairingPrompts.keys()],
    };
  }

  /** Remote-node snapshot for Settings › Trust. */
  getRemoteStatus() {
    return { enabled: true, ...this.remote.status() };
  }

  /** Revoke every issued remote token. Pairings/extensions are untouched. */
  revokeRemoteTokens() {
    return this.remote.revokeAll();
  }

  /** Reset counters only — pairing and access decisions are untouched. */
  resetStats() {
    this._activity = { requests: 0, rejectedHost: 0, rejectedOrigin: 0, rejectedExtension: 0 };
    for (const limiter of Object.values(RESOLVE_LIMITERS)) limiter.reset();
  }

  /**
   * Resolve an extension origin: paired → true; otherwise ask once (concurrent
   * requests share the same decision promise) and remember a denial.
   */
  async _approveExtension(origin) {
    // A malformed extension id can never be paired — do not prompt for it.
    const canon = normalizeExtensionOrigin(origin);
    if (!canon) return false;
    if (isPairedExtension(this._pairedOrigins(), canon)) return true;
    if (this._blockedOrigins.has(canon)) return false;
    if (!this.onUnpairedExtension) return false;
    if (!this._pairingPrompts.has(canon)) {
      let decision;
      try { decision = Promise.resolve(this.onUnpairedExtension(canon)); }
      catch (e) { decision = Promise.resolve(false); }
      decision = decision.catch(() => false);
      this._pairingPrompts.set(canon, decision);
      decision.then((allowed) => {
        this._pairingPrompts.delete(canon);
        if (!allowed) this._blockedOrigins.add(canon);
      });
    }
    // A held request must not hang forever if the prompt is never answered
    // (user away, dialog behind other windows). A timeout is NOT a denial:
    // the origin is not blocked, so the next request asks again.
    const timedOut = new Promise((resolve) => {
      const t = setTimeout(() => resolve('timeout'), 60000);
      if (t.unref) t.unref();
    });
    const allowed = await Promise.race([this._pairingPrompts.get(canon), timedOut]);
    if (allowed === 'timeout') return false;
    if (!allowed) return false;
    // Trust the PERSISTED allowlist, not the handler's boolean: an approval
    // that failed to save a valid origin must not open the gate.
    return isPairedExtension(this._pairedOrigins(), canon);
  }

  /**
   * Opt-in: the browser whose own cookie store yt-dlp may read (empty = off).
   * Read from settings at call time so changing it in Settings takes effect
   * without restarting the app.
   */
  _youtubeCookiesFromBrowser() {
    try {
      const v = String((this.dm && this.dm.getSettings().youtubeCookiesFromBrowser) || '').trim();
      return v || null;
    } catch (e) { return null; }
  }

  /**
   * Opt-in user-exported cookies.txt (Settings › YouTube). Verified to exist
   * — a stale path must never break the extension's resolve endpoints.
   */
  _youtubeCookieFile() {
    try {
      const p = String((this.dm && this.dm.getSettings().youtubeCookiesFile) || '').trim();
      if (!p) return null;
      const fs = require('fs');
      return fs.existsSync(p) ? p : null;
    } catch (e) { return null; }
  }

  /**
   * JavaScript runtime override for yt-dlp (Settings › YouTube). Empty means
   * auto-detect — src/js-runtime.js searches deno/bun/node/quickjs and verifies
   * the one it picks, so the default needs no configuration.
   */
  _youtubeJsRuntime() {
    try {
      return String((this.dm && this.dm.getSettings().youtubeJsRuntime) || '').trim() || null;
    } catch (e) { return null; }
  }

  /** Extra `--extractor-args` for the YouTube extractor (validated downstream). */
  _youtubeExtractorArgs() {
    try {
      return String((this.dm && this.dm.getSettings().youtubeExtractorArgs) || '').trim() || null;
    } catch (e) { return null; }
  }

  _readBody(req, maxBytes = MAX_BODY_BYTES) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > maxBytes) {
          reject(new Error('Request body too large'));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      // Buffer.concat + one decode: `body += chunk` on raw Buffers both
      // mangles multi-byte UTF-8 split across TCP chunks and is O(n²).
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      req.on('error', reject);
    });
  }

  /**
   * savePath confinement: HTTP callers may only choose save locations inside
   * AiDM's own configured roots (default save path + category paths) — the
   * same guard delete-file-from-disk applies in main.js. Without it a page
   * talking to the local API could write an .exe into the Startup folder.
   */
  /**
   * 429 answer for the rate-limited endpoints (resolver + UI-churn guards).
   * Scope-safe: usable from any handler's body callback.
   */
  _rejectLimited(res, message) {
    try {
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: message }));
    } catch (e) { /* socket gone */ }
    return;
  }

  _isAllowedSavePath(p) {
    if (!p || typeof p !== 'string' || p.includes('\0')) return false;
    // Realpath-canonicalising containment (src/save-paths.js): a symlink
    // inside a download folder must not become a door to an arbitrary path.
    try {
      return isAllowedSavePath(this.dm.getSettings(), p, []);
    } catch (e) {
      return false; // settings unavailable → deny
    }
  }

  start() {
    this._statusCache = { at: 0, body: null };

    // Trusted routing. Extracted from the server callback so the extension
    // pairing gate can await a user decision before ANY side effect runs.
    const serve = (req, res, origin) => {
      // A page served by ANY other app on localhost is allowed to READ this
      // API. That is a lower trust level than the extension/native caller, so
      // its responses must not carry local filesystem layout or signed URLs.
      const localPage = !!origin && isLocalHttpOrigin(origin);
      if (origin) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
      }
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-AiDM-Token');

      if (req.method === 'OPTIONS') {
        res.writeHead(200);
        res.end();
        return;
      }

      // Remote device tokens are additive: without the header every existing
      // caller behaves exactly as before. With it, only the queue allowlist
      // is reachable — even a valid token cannot touch settings or files.
      const remoteHeader = req.headers['x-aidm-token'];
      if (remoteHeader) {
        const grant = this.remote.verify(String(remoteHeader));
        if (!grant) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'remote-token-invalid' }));
          return;
        }
        const route = String(req.url || '').split('?')[0];
        if (!REMOTE_QUEUE_ENDPOINTS.has(route) || !['GET', 'POST'].includes(req.method)) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'remote-scope-denied', scope: grant.scope }));
          return;
        }
        req._remoteScope = grant.scope;
      }

      // POST /api/device-code — bootstrap for a headless client. The code
      // alone grants nothing: the main process must show a native dialog and
      // the user must approve before /api/device-token will issue a token.
      if (req.method === 'POST' && req.url === '/api/device-code') {
        if (!RESOLVE_LIMITERS['/api/device-code'].allow()) {
          return this._rejectLimited(res, 'Too many pairing requests — try again in a minute');
        }
        const issued = this.remote.requestCode();
        if (!issued) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'pairing-unavailable' }));
          return;
        }
        try {
          if (this._onDeviceCode) Promise.resolve(this._onDeviceCode(issued.code)).catch(() => {
            try { this.remote.setDecision(issued.code, false); } catch (e) { /* deny on error */ }
          });
          else this.remote.setDecision(issued.code, false);
        } catch (e) { this.remote.setDecision(issued.code, false); }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, code: issued.code, scope: this.remote.scope, expiresAt: issued.expiresAt }));
        return;
      }

      // POST /api/device-token — poll with the code after approving in the app.
      if (req.method === 'POST' && req.url === '/api/device-token') {
        if (!RESOLVE_LIMITERS['/api/device-token'].allow()) {
          return this._rejectLimited(res, 'Too many pairing polls — slow down');
        }
        this._readBody(req, 8 * 1024).then((body) => {
          let code = '';
          try { code = String((JSON.parse(body || '{}')).code || ''); } catch (e) { /* malformed */ }
          const result = this.remote.exchange(code);
          if (result.error) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: result.error }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(result));
        }).catch((err) => {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        });
        return;
      }

      // GET /api/status — health check. The extension polls this every 30 s
      // from every service-worker wake; cache the payload briefly so the poll
      // never turns into a full download-list serialization.
      if (req.method === 'GET' && req.url === '/api/status') {
        const now = Date.now();
        if (!this._statusCache.body || now - this._statusCache.at > 2000) {
          const all = this.dm.getAllDownloads();
          this._statusCache = { at: now, body: JSON.stringify({
            status: 'running',
            version: require('../package.json').version,
            name: 'AiDM',
            downloads: all.length,
            active: all.filter(d => d.status === 'downloading').length,
            settings: {
              askLocationEveryTime: this.dm.settings.askLocationEveryTime,
              categoryPaths: this.dm.settings.categoryPaths,
              browserIntegration: this.dm.settings.browserIntegration !== false,
              notifications: this.dm.settings.notifications !== false,
              // Browser-takeover controls (v4.3.0) so the extension can enforce
              // them without an extra round-trip.
              interceptAll: this.dm.settings.interceptAll !== false,
              interceptFileTypes: this.dm.settings.interceptFileTypes || [],
              excludedSites: this.dm.settings.excludedSites || [],
              forceTakeoverKey: this.dm.settings.forceTakeoverKey || 'Shift',
            },
          }) };
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (localPage) {
          try {
            const parsed = JSON.parse(this._statusCache.body);
            if (parsed && parsed.settings) delete parsed.settings.categoryPaths;
            res.end(JSON.stringify(parsed));
          } catch (e) {
            res.end(this._statusCache.body);
          }
          return;
        }
        res.end(this._statusCache.body);
        return;
      }

      // GET /api/downloads — list all downloads
      if (req.method === 'GET' && req.url === '/api/downloads') {
        let rows = this.dm.getAllDownloads();
        if (localPage) {
          rows = rows.map((row) => {
            const copy = { ...row };
            delete copy.filepath;
            delete copy.savePath;
            delete copy.ytLogPath;
            delete copy.url;
            return copy;
          });
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(sanitizeApiPayload(rows)));
        return;
      }

      // NOTE: GET /api/settings was removed in v5.0.0 — it serialized the
      // full settings object (file-host passwords, AI API key) to anything
      // that could reach the local port. Nothing in the extension ever read
      // it; the extension-facing subset lives in /api/status.

      // POST /api/download — submit a single download
      // Body: { url, filename?, savePath?, segments?, quality?, meta?, headers? }
      if (req.method === 'POST' && req.url === '/api/download') {
        this._readBody(req).then(async (body) => {
          try {
            const data = JSON.parse(body);
            const r = await this._routeDownload(data);
            res.writeHead(r.statusCode, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(sanitizeApiPayload(r.body)));
          } catch (err) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
          }
        }).catch((err) => {
          res.writeHead(413, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        });
        return;
      }

      // POST /api/video-detected — video with quality variants detected
      // Body: { pageTitle, pageUrl, videos: [{ url, quality, resolution, size, format, codec }] }
      if (req.method === 'POST' && req.url === '/api/video-detected') {
        if (!RESOLVE_LIMITERS['/api/video-detected']?.allow()) {
          return this._rejectLimited(res, 'Too many video-detection requests — try again in a minute');
        }
        // Variant lists are tiny JSON; a small cap keeps a runaway body from
        // becoming a memory-amplification vector (same reasoning as /api/batch).
        this._readBody(req, 2 * 1024 * 1024).then((body) => {
          try {
            const data = JSON.parse(body);
            // The extension's variant list can still carry the player's own
            // googlevideo URLs (its filter only ever covered /videoplayback,
            // and only for the capsule list). Showing one in the picker is a
            // dead click: the row it creates is refused or produces the
            // 31-byte / HTTP 204 failure. Drop them here too — same rule as
            // the /api/download guard.
            const videos = Array.isArray(data.videos)
              ? data.videos.filter(v => !v || !isYouTubeMediaUrl(v.url))
              : [];
            if (!videos.length) {
              // Nothing playable left — don't open an empty picker.
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ success: true, count: 0, filtered: (data.videos || []).length }));
              return;
            }
            // Forward to UI so it can show a quality picker
            this.dm.emit('video-detected', { ...data, videos });
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, count: videos.length }));
          } catch (err) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
          }
        }).catch((err) => {
          res.writeHead(413, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        });
        return;
      }

      // POST /api/resolve — provider-neutral media resolver (v3.5.0).
      // Body: { url } — e.g. a tweet URL, later: any registered provider.
      // Returns the normalised shape used by every resolver:
      //   { provider, id, title, thumbnail, duration, media: [...] }
      // The media list is best-progressive-MP4-first (`preferred: true` marks
      // the winner). Resolution is rate-limited and only ever passes the
      // post identifier — never an arbitrary URL — to the metadata source.
      if (req.method === 'POST' && req.url === '/api/resolve') {
        this._readBody(req, 1024 * 1024).then(async (body) => {
          const respond = (code, obj) => {
            res.writeHead(code, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(obj));
          };
          try {
            if (!RESOLVE_LIMITERS[req.url]?.allow()) {
              return respond(429, { success: false, error: 'Too many resolve requests — try again in a minute' });
            }
            const { url, credentials, cookies, referer } = JSON.parse(body || '{}');
            if (!url || typeof url !== 'string') throw new Error('Missing url');
            // File hosters (Rapidgator …) need the account the user saved in
            // Settings › File hosts. The extension may forward it; when it
            // does not, fall back to the desktop's own saved settings so
            // pasting a hoster link in the browser works like pasting it in
            // the app.
            // yt-dlp additionally gets the session the caller captured plus the
            // opt-in browser cookie store, so a signed-in user's own video can
            // be listed at all (see src/yt-dlp.js cookie block).
            const resolved = await this._resolveMedia(url, {
              credentials: credentials || ((this.dm.getSettings().fileHosts || {}).rapidgator || {}),
              cookies: cookies || null,
              referer: referer || null,
              cookiesFromBrowser: this._youtubeCookiesFromBrowser(),
              cookieFile: this._youtubeCookieFile(),
              jsRuntimePath: this._youtubeJsRuntime(),
              extractorArgsRaw: this._youtubeExtractorArgs(),
            });
            respond(200, { success: true, ...resolved });
          } catch (err) {
            respond(err.message === 'No resolver supports this URL' ? 422 : 400, { success: false, error: err.message });
          }
        }).catch((err) => {
          res.writeHead(413, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        });
        return;
      }

      // POST /api/resolve-twitter — resolve a tweet URL to direct MP4 variants
      // Body: { url: "https://x.com/<user>/status/<id>" }
      //
      // X hides the direct MP4s inside its GraphQL/syndication metadata rather
      // than exposing them to the page, and the syndication endpoint is NOT
      // reachable from page JS (CORS is limited to platform.twitter.com). So
      // the extension hands us the tweet URL and we resolve it here in Node,
      // then emit `video-detected` so the UI shows the normal quality picker.
      if (req.method === 'POST' && req.url === '/api/resolve-twitter') {
        this._readBody(req, 1024 * 1024).then(async (body) => {
          try {
            if (!RESOLVE_LIMITERS[req.url]?.allow()) {
              res.writeHead(429, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ success: false, error: 'Too many resolve requests — try again in a minute' }));
              return;
            }
            const { url, pageTitle } = JSON.parse(body || '{}');
            // Route through the resolver registry (strict parseTwitterUrl) —
            // calling twitterResolver directly used to accept the loose
            // "any 15-25 digit run" fallback, so a media CDN URL containing a
            // 19-digit id could be mistaken for a tweet id. The registry's
            // twitter adapter only accepts real status permalinks.
            const r = await this._resolveMedia(url);
            const payload = {
              url,
              pageUrl: r.canonicalUrl || url,
              pageTitle: pageTitle || r.title || `Tweet ${r.id}`,
              thumbnail: r.thumbnail,
              duration: r.duration,
              videos: r.pickerVideos || [],
            };
            this.dm.emit('video-detected', payload);

            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, tweetId: r.id, videos: payload.videos }));
          } catch (err) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: false, error: err.message }));
          }
        }).catch((err) => {
          res.writeHead(413, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        });
        return;
      }

      // POST /api/resolve-facebook — resolve a Facebook/Instagram video page
      // to fresh progressive MP4 variants.
      // Body: { url, cookies?, pageTitle? } — cookies replay the browser
      // session for login-walled videos (supplied by the extension).
      // Pasted page URLs used to fall through to a direct download of the
      // page HTML itself; like /api/resolve-twitter this emits
      // `video-detected` so the UI shows the normal quality picker instead.
      if (req.method === 'POST' && req.url === '/api/resolve-facebook') {
        this._readBody(req, 1024 * 1024).then(async (body) => {
          try {
            if (!RESOLVE_LIMITERS[req.url]?.allow()) {
              res.writeHead(429, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ success: false, error: 'Too many resolve requests — try again in a minute' }));
              return;
            }
            const { url, cookies, pageTitle } = JSON.parse(body || '{}');
            const r = await facebookResolver.resolveFacebookVideos(url, { cookies: cookies || null });

            const payload = {
              url,
              pageUrl: r.canonicalUrl || url,
              pageTitle: pageTitle || r.title || 'Facebook video',
              provider: r.provider,
              thumbnail: r.thumbnail || undefined,
              duration: r.duration || undefined,
              cookies: (typeof cookies === 'string' && cookies) ? cookies : undefined,
              videos: facebookResolver.toPickerVideos(r.videos),
            };
            this.dm.emit('video-detected', payload);

            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, provider: r.provider, id: r.id, videos: payload.videos }));
          } catch (err) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: false, error: err.message }));
          }
        }).catch((err) => {
          res.writeHead(413, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        });
        return;
      }

      // POST /api/resolve-youtube — resolve a YouTube page into real, merged
      // qualities (see src/youtube-resolver.js).
      //
      // The extension sends the WATCH PAGE, never a sniffed stream URL:
      // YouTube serves picture and sound as two separate signed DASH urls that
      // expire in minutes, so a sniffed link would save a silent (or dead)
      // file. yt-dlp resolves it into real qualities and merges them, and the
      // normal quality picker is shown with sizes taken from the probe.
      if (req.method === 'POST' && req.url === '/api/resolve-youtube') {
        this._readBody(req, 1024 * 1024).then(async (body) => {
          try {
            if (!RESOLVE_LIMITERS[req.url]?.allow()) {
              res.writeHead(429, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ success: false, error: 'Too many resolve requests — try again in a minute' }));
              return;
            }
            const { url, pageTitle, cookies, referer } = JSON.parse(body || '{}');
            // The extension may forward its YouTube-only session to this local
            // resolver. Bound it before both yt-dlp and the renderer handoff;
            // the HTTP response below deliberately never contains it.
            const sessionCookies = typeof cookies === 'string' && cookies.length <= 262144
              ? cookies : null;
            // Without a session, a private / members-only video may be reported
            // as unavailable to a signed-in browser user (see bot-check errors).
            const r = await this._resolveMedia(url, {
              cookies: sessionCookies,
              referer: referer || null,
              cookiesFromBrowser: this._youtubeCookiesFromBrowser(),
              cookieFile: this._youtubeCookieFile(),
              jsRuntimePath: this._youtubeJsRuntime(),
              extractorArgsRaw: this._youtubeExtractorArgs(),
            });

            const payload = {
              url: r.canonicalUrl || url,
              pageUrl: r.canonicalUrl || url,
              pageTitle: pageTitle || r.title || 'YouTube video',
              provider: 'youtube',
              thumbnail: r.thumbnail || undefined,
              duration: r.duration || undefined,
              // Transient only: the renderer needs this to start the selected
              // format with the same session. Never put it in the HTTP response.
              cookies: sessionCookies || undefined,
              // Set when the metadata probe was blocked (bot check / rate limit)
              // and the single "Best" row is a retryable fallback rather than a
              // real quality list. Without this the picker silently shows one
              // row and the user cannot tell why.
              probeError: r.probeError || undefined,
              videos: r.pickerVideos || [],
            };
            this.dm.emit('video-detected', payload);

            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, provider: 'youtube', id: r.id, videos: payload.videos }));
          } catch (err) {
            // Unresolvable (bot check, private, live, no yt-dlp…) — the
            // extension is told so it can retry on the next navigation.
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: false, error: err.message }));
          }
        }).catch((err) => {
          res.writeHead(413, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        });
        return;
      }

      // POST /api/approve — approve a pending download with chosen path
      // Body: { id, savePath }
      if (req.method === 'POST' && req.url === '/api/approve') {
        if (!RESOLVE_LIMITERS['/api/approve']?.allow()) {
          return this._rejectLimited(res, 'Too many requests — try again in a minute');
        }
        this._readBody(req, 64 * 1024).then((body) => {
          try {
            const { id, savePath } = JSON.parse(body);
            if (savePath != null && !this._isAllowedSavePath(savePath)) {
              throw new Error('savePath is outside the configured AiDM save folders');
            }
            const dl = this.dm.approveDownload(id, savePath);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, download: sanitizeApiPayload(dl) }));
          } catch (err) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
          }
        }).catch((err) => {
          res.writeHead(413, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        });
        return;
      }

      // POST /api/remove — drop a row by id. Symmetric with the IPC
      // remove-download handler. Without this, an extension or automated
      // harness cannot clean up rows it created — leaving stale rows that
      // the user has no way to dismiss from outside the renderer.
      if (req.method === 'POST' && req.url === '/api/remove') {
        if (!RESOLVE_LIMITERS['/api/remove']?.allow()) {
          return this._rejectLimited(res, 'Too many requests — try again in a minute');
        }
        this._readBody(req, 64 * 1024).then((body) => {
          try {
            const { id } = JSON.parse(body);
            if (!id || typeof id !== 'string') throw new Error('Missing id');
            this.dm.removeDownload(id);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true }));
          } catch (err) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
          }
        }).catch((err) => {
          res.writeHead(413, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        });
        return;
      }

      // POST /api/cancel — cancel an in-flight row by id. cancelDownload
      // removes the row (partial file becomes .part), so `download` is the
      // removed row's last state, or true when it was already gone.
      if (req.method === 'POST' && req.url === '/api/cancel') {
        if (!RESOLVE_LIMITERS['/api/cancel']?.allow()) {
          return this._rejectLimited(res, 'Too many requests — try again in a minute');
        }
        this._readBody(req, 64 * 1024).then((body) => {
          try {
            const { id } = JSON.parse(body);
            if (!id || typeof id !== 'string') throw new Error('Missing id');
            const dl = this.dm.cancelDownload(id);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, download: sanitizeApiPayload(dl) }));
          } catch (err) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
          }
        }).catch((err) => {
          res.writeHead(413, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        });
        return;
      }

      // POST /api/pause and /api/resume — the two queue operations a remote
      // node needs beyond add/cancel. Same body shape as /api/cancel.
      for (const action of ['pause', 'resume']) {
        if (req.method === 'POST' && req.url === `/api/${action}`) {
          if (!RESOLVE_LIMITERS[`/api/${action}`].allow()) {
            return this._rejectLimited(res, 'Too many requests — try again in a minute');
          }
          this._readBody(req, 64 * 1024).then((body) => {
            try {
              const { id } = JSON.parse(body);
              if (!id || typeof id !== 'string') throw new Error('Missing id');
              const dl = action === 'pause' ? this.dm.pauseDownload(id) : this.dm.resumeDownload(id);
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ success: true, action, result: dl === undefined ? null : !!dl }));
            } catch (err) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: err.message }));
            }
          }).catch((err) => {
            res.writeHead(413, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
          });
          return;
        }
      }

      // POST /api/reject — reject a pending download (drops the row).
      // Symmetric with IPC reject-download.
      if (req.method === 'POST' && req.url === '/api/reject') {
        if (!RESOLVE_LIMITERS['/api/reject']?.allow()) {
          return this._rejectLimited(res, 'Too many requests — try again in a minute');
        }
        this._readBody(req, 64 * 1024).then((body) => {
          try {
            const { id } = JSON.parse(body);
            if (!id || typeof id !== 'string') throw new Error('Missing id');
            this.dm.rejectDownload(id);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true }));
          } catch (err) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
          }
        }).catch((err) => {
          res.writeHead(413, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        });
        return;
      }

      // POST /api/batch — submit multiple URLs. URL lists are tiny; cap the
      // body far below the data:-URL endpoint's 128 MB so a 200-URL batch
      // can't be used as a memory-amplification vector.
      if (req.method === 'POST' && req.url === '/api/batch') {
        if (!RESOLVE_LIMITERS['/api/batch'].allow()) {
          res.writeHead(429, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Too many batch requests — try again in a minute' }));
          return;
        }
        this._readBody(req, 32 * 1024 * 1024).then(async (body) => {
          try {
            const parsed = JSON.parse(body);
            const { urls } = parsed;
            if (!Array.isArray(urls) || urls.length === 0 || urls.length > 200) {
              throw new Error('urls must be a non-empty array (max 200)');
            }
            const batchHeaders = sanitizeHeaders(parsed.headers);
            // Same routing as /api/download per URL — otherwise a batch
            // could turn a googlevideo URL or a YouTube page URL into a
            // plain row, exactly the bug class the single endpoint already
            // guards against.
            // Bounded fan-out: 200 URLs used to open 200 simultaneous
            // resolver/network chains, starving the engine and the proxy.
            // A small worker pool keeps the queue moving without the burst.
            const concurrency = Math.min(8, urls.length);
            const results = new Array(urls.length);
            let cursor = 0;
            const worker = async () => {
              while (cursor < urls.length) {
                const i = cursor++;
                const url = urls[i];
                try {
                  // Cookies travel in their own field, NOT through
                  // sanitizeHeaders (which allowlists only Referer/Origin/UA/
                  // Accept-Language). Batch used to forward no cookies at all,
                  // so a pasted list of Gmail/Drive links came back 400 or,
                  // worse, silently saved the Google sign-in page as the file.
                  const r = await this._routeDownload({ url, headers: batchHeaders, cookies: parsed.cookies });
                  // Surface the URL alongside every result so the caller can
                  // tell which entry succeeded or failed.
                  results[i] = { url, ...sanitizeApiPayload(r.body || {}) };
                } catch (err) {
                  results[i] = { url, error: (err && err.message) || String(err) };
                }
              }
            };
            await Promise.all(Array.from({ length: concurrency }, worker));
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, downloads: results }));
          } catch (err) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
          }
        }).catch((err) => {
          res.writeHead(413, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        });
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
    };

    this.server = http.createServer((req, res) => {
      this._activity.requests++;
      // Host gate (DNS rebinding) - runs before routing; see isLocalHost().
      if (!isLocalHost(req.headers.host)) {
        this._activity.rejectedHost++;
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Host not allowed' }));
        return;
      }
      const origin = req.headers.origin;
      if (isExtensionOrigin(origin)) {
        // A CORS preflight carries no action; answering it lets the real
        // request (which IS gated) reach the pairing decision.
        if (req.method === 'OPTIONS') {
          res.setHeader('Access-Control-Allow-Origin', origin);
          res.setHeader('Vary', 'Origin');
          res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
          res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
          res.writeHead(200);
          res.end();
          return;
        }
        // Extension trust is per exact origin and requires an explicit,
        // user-approved pairing (AUD-012). A pending decision holds the
        // request briefly so "Allow" makes the action succeed in one try.
        const paired = isPairedExtension(this._pairedOrigins(), origin);
        if (!paired) {
          this._approveExtension(origin).then((allowed) => {
            if (!allowed) {
              this._activity.rejectedExtension++;
              // No CORS reflection: an unpaired caller gets neither data nor
              // a readable error.
              res.writeHead(403, { 'Content-Type': 'application/json', 'Vary': 'Origin' });
              res.end(JSON.stringify({ error: 'extension-not-paired', origin }));
              return;
            }
            serve(req, res, origin);
          }).catch(() => {
            res.writeHead(500, { 'Content-Type': 'application/json', 'Vary': 'Origin' });
            res.end(JSON.stringify({ error: 'pairing-failed' }));
          });
          return;
        }
        serve(req, res, origin);
        return;
      }
      // Non-extension origins: no Origin (native), localhost pages. Anything
      // else — including web pages on localhost-resolving domains — is
      // refused before routing.
      if (!isTrustedOrigin(origin, this._pairedOrigins())) {
        this._activity.rejectedOrigin++;
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Origin not allowed' }));
        return;
      }
      // A local web page is trusted for READS only. A POST from such a page
      // is a cross-site request the browser sends with the user's session —
      // refuse it before routing so the side effect never happens.
      if (origin && isLocalHttpOrigin(origin) && req.method !== 'GET' && req.method !== 'HEAD') {
        this._activity.rejectedOrigin++;
        res.writeHead(403, { 'Content-Type': 'application/json', 'Vary': 'Origin' });
        res.end(JSON.stringify({ error: 'Origin not allowed for state changes' }));
        return;
      }
      serve(req, res, origin);
    });

    this.server.listen(this.port, '127.0.0.1', () => {
      console.log(`AiDM IPC Server running on http://127.0.0.1:${this.port}`);
    });
    // Never let the listening socket alone keep the Node event loop alive
    // (clean test teardown and shutdown).
    try { this.server.unref(); } catch (e) {}

    this.server.on('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        console.log(`Port ${this.port} in use, trying ${this.port + 1}`);
        this.port++;
        this.server.listen(this.port, '127.0.0.1');
      }
    });
  }

  stop() {
    if (this.server) {
      this.server.close();
      this.server = null;
    }
  }

  /**
   * Public in-process entry point for URL intake that does not come over HTTP —
   * the CLI (`AiDM.exe <url>`), second-instance forwarding, and file
   * associations. Delegates to `_routeDownload` so a URL typed on the command
   * line gets EXACTLY the same treatment as one from the browser extension:
   * YouTube CDN refusal, page-URL resolution into the quality picker, and the
   * single `DownloadManager.addDownload()` door. Duplicating that routing in
   * main.js is how the CLI would drift out of sync with the extension.
   *
   * @param {string} url
   * @param {{ cookies?: string, headers?: Record<string,string>, meta?: object }} [opts]
   * @returns {Promise<{ statusCode: number, body: any }>}
   */
  async addUrl(url, opts = {}) {
    if (!url || typeof url !== 'string') {
      return { statusCode: 400, body: { error: 'Missing url' } };
    }
    return this._routeDownload({ ...(opts || {}), url });
  }

  /**
   * Route ONE download request through the same guards /api/download uses.
   *
   * Returns `{ statusCode, body }`. HTTP callers (single + batch) write the
   * body and the status; the routing logic lives here so both endpoints
   * share it. Branches, in order:
   *
   *   1. googlevideo URL → refuse (no page URL) or reroute to picker (with
   *      page URL). Never creates a plain row.
   *   2. Page URL the resolver registry recognises → resolve and emit
   *      video-detected. Exception: caller already picked a quality
   *      (meta.ytFormat set) → fall through to addDownload.
   *   3. Anything else → addDownload (a real file URL, a hoster reply, …).
   *
   * Errors thrown by the underlying machinery (resolver, addDownload)
   * bubble; the caller decides how to render them.
   */
  /**
   * resolveMedia with a diagnostic trail. A failed resolve used to leave
   * NOTHING on disk — only the download stage logged — so "Failed" or an
   * empty picker was undebuggable afterwards. Every failure now lands in the
   * redacted log folder next to the download logs; the error still bubbles
   * to the caller unchanged.
   */
  async _resolveMedia(url, opts) {
    try {
      return await resolvers.resolveMedia(url, opts);
    } catch (e) {
      try { require('./yt-dlp').logResolveFailure(e, url); } catch (e2) { /* never mask the original */ }
      throw e;
    }
  }

  async _routeDownload(data) {
    if (!data || !data.url || typeof data.url !== 'string') {
      return { statusCode: 400, body: { error: 'Missing url' } };
    }
    const headers = sanitizeHeaders(data.headers);

    // ── googlevideo host: any path. Player-side endpoint, never a file. ──
    if (isYouTubeMediaUrl(data.url)) {
      const pageUrl = youtubePageUrlFor(data, headers);
      const refuse = (msg) => ({ statusCode: 200, body: { success: false, youtubeCdn: true, error: msg } });
      if (!pageUrl) {
        return refuse('This is a YouTube media stream, not a downloadable ' +
          'file — AiDM will not save it as a 31-byte video. Open the ' +
          "video's page and download it from there (the page URL is " +
          'what AiDM needs to build real qualities).');
      }
      if (!RESOLVE_LIMITERS['/api/resolve-youtube']?.allow()) {
        return { statusCode: 429, body: { success: false, youtubeCdn: true, error: 'Too many resolve requests — try again in a minute' } };
      }
      const r = await this._resolveMedia(pageUrl, {
        cookies: typeof data.cookies === 'string' ? data.cookies : null,
        referer: pageUrl,
        cookiesFromBrowser: this._youtubeCookiesFromBrowser(),
        cookieFile: this._youtubeCookieFile(),
        jsRuntimePath: this._youtubeJsRuntime(),
        extractorArgsRaw: this._youtubeExtractorArgs(),
      });
      const payload = {
        url: r.canonicalUrl || pageUrl,
        pageUrl: r.canonicalUrl || pageUrl,
        pageTitle: (data.meta && data.meta.pageTitle) || r.title || 'YouTube video',
        provider: 'youtube',
        thumbnail: r.thumbnail || undefined,
        duration: r.duration || undefined,
        // See the /api/resolve-youtube note: a blocked probe yields one
        // retryable row, and the reason has to travel with it.
        probeError: r.probeError || undefined,
        videos: r.pickerVideos || [],
      };
      this.dm.emit('video-detected', payload);
      return { statusCode: 200, body: { success: true, rerouted: 'youtube', provider: 'youtube', id: r.id, videos: payload.videos } };
    }

    // ── Page URL routing (YouTube / Twitter / Facebook). ──
    if (resolvers.hasResolverFor(data.url)) {
      const ytFormat = (data.meta && data.meta.ytFormat && typeof data.meta.ytFormat === 'object')
        ? data.meta.ytFormat : null;
      if (!ytFormat) {
        if (!RESOLVE_LIMITERS['/api/download']?.allow()) {
          return { statusCode: 429, body: { success: false, resolveFailed: true, error: 'Too many resolve requests — try again in a minute' } };
        }
        try {
          const resolved = await this._resolveMedia(data.url, {
            cookies: typeof data.cookies === 'string' ? data.cookies : null,
            referer: (data.meta && data.meta.pageUrl) || data.url,
            cookiesFromBrowser: this._youtubeCookiesFromBrowser(),
            cookieFile: this._youtubeCookieFile(),
            jsRuntimePath: this._youtubeJsRuntime(),
            extractorArgsRaw: this._youtubeExtractorArgs(),
          });
          if (!resolved.pickerVideos || !resolved.pickerVideos.length) {
            return { statusCode: 200, body: {
              success: false, resolveFailed: true,
              provider: resolved.provider,
              waitSeconds: resolved.waitSeconds || 0,
              requiresCredentials: !!resolved.requiresCredentials,
              error: resolved.hint || resolved.error ||
                `No downloadable file was found on this ${resolved.provider || 'page'}.`,
            } };
          }
          const pageUrl = resolved.canonicalUrl || data.url;
          this.dm.emit('video-detected', {
            url: pageUrl,
            pageUrl,
            pageTitle: (data.meta && data.meta.pageTitle) || resolved.title || `${resolved.provider} video`,
            provider: resolved.provider,
            thumbnail: resolved.thumbnail || undefined,
            duration: resolved.duration || undefined,
            videos: resolved.pickerVideos,
          });
          return { statusCode: 200, body: { success: true, resolved: true, provider: resolved.provider, id: resolved.id, videos: resolved.pickerVideos } };
        } catch (e) {
          return { statusCode: 200, body: { success: false, resolveFailed: true, error: (e && e.message) || 'Could not resolve this page URL' } };
        }
      }
      // ytFormat present → caller picked; fall through to addDownload.
    }

    // A caller-supplied savePath must live inside AiDM's configured save
    // roots — same confinement as /api/approve (arbitrary-path write guard).
    const savePath = data.savePath != null && this._isAllowedSavePath(data.savePath)
      ? data.savePath : undefined;

    const requestMeta = Object.assign({}, data.meta || {},
      typeof data.mime === 'string' && data.mime ? { contentType: data.mime } : {});
    const download = this.dm.addDownload({
      url: data.url,
      filename: data.filename,
      savePath,
      segments: data.segments,
      quality: data.quality,
      meta: requestMeta,
      headers,
      // A Google account jar is easily >32 KB. The old 32 KB cap silently
      // dropped it, turning an authenticated Gmail/Drive download into an
      // unauthenticated one (302 → sign-in page → saved as "invoice.pdf").
      // Cap stays as a sanity bound, but far above any real jar.
      cookies: typeof data.cookies === 'string' && data.cookies.length <= 262144 ? data.cookies : null,
      audioUrl: typeof data.audioUrl === 'string' && data.audioUrl.length < 4096 ? data.audioUrl : null,
    });
    return { statusCode: 200, body: { success: true, duplicate: !!download.duplicate, download } };
  }
}

module.exports = {
  IPCServer,
  // Pure helpers — exported so the YouTube CDN guard and the origin gate are
  // regression-tested without booting the HTTP server.
  isYouTubeMediaUrl,
  youtubePageUrlFor,
  sanitizeHeaders,
  isTrustedOrigin,
  sanitizeApiPayload,
};
