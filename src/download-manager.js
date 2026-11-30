const { DownloadEngine } = require('./download-engine');
const { EventEmitter } = require('events');
const { v4: uuidv4 } = require('uuid');
const path = require('path');
const fs = require('fs');
const { sanitizeDownloadPayload } = require('./download-privacy');
const { isGenericFilename, cleanPageTitle, specificUrlBasename } = require('./titles');
const { isInterpreterExe, interpreterRefusalReason } = require('./exec-safety');
const { DEFAULT_INTERCEPT_TYPES } = require('./scheduler');
const { muxAudioVideo, isAvailable: ffmpegAvailable, facebookMediaHeaders } = require('./media-mux');
const ytdlp = require('./yt-dlp');
const youtubeResolver = require('./youtube-resolver');
const { sanitizeEntryUrl, entryUrlWasRepaired, isSingleUseTokenUrl, isGmailAttachmentEntryUrl, isGmailAttachmentCdnUrl, isCourseUrl, isSameRegistrableDomain } = require('./url-hygiene');
const gallerydl = require('./gallery-dl');
const { filenameFromContentDisposition, extFromMime, ensureExtension, hasFilenameExtension } = require('./engine/probe');
const { looksLikeAuthWall, looksLikeHtmlHead, sessionExpiredMessage, extensionOfFilename, BINARY_EXTENSIONS } = require('./auth-wall');
const googleDrive = require('./google-drive-resolver');
const { TorrentEngine, isTorrentUrl, magnetDisplayName } = require('./torrent-engine');
const { listActiveInterfaces, eligibleForCombine } = require('./network-interfaces');
const { BandwidthWatch } = require('./bandwidth-watch');
const { normalizePriority, selectQueued, allocateBandwidth } = require('./engine/bandwidth-scheduler');
const { isMetalinkSource, parseMetalinkDocument, MAX_DOCUMENT_BYTES } = require('./metalink');
const { normalizeFileSelection: normalizeTorrentSelection } = require('./torrent-engine');
const { robustFetch } = require('./download-engine');
// Archive auto-extract. Required defensively for the same reason as media-probe:
// a broken extractor must degrade to "no extraction", never break completion.
let archiveExtract = null;
try { archiveExtract = require('./archive-extract'); } catch (e) { archiveExtract = null; }

// Windows reserved device names — a file named NUL/NUL.ts/CON targets the
// device instead of the disk (silent data loss). The engine's sanitizeFilename
// guards server-side names; the manager applies the same guard to row names.
const RESERVED_WIN_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const PROBE_FRESH_MS = 60 * 1000;

// Statuses a live progress tick may promote to 'downloading'.
//
// 'queued' is deliberately NOT in this set. A queued row has no engine task
// — the start path flips it to 'connecting' synchronously — so a progress
// tick arriving while it is 'queued' is by definition a stale one from the
// previous run. Letting it through stranded the row for good: the phantom
// 'downloading' consumed a concurrency slot, while _fillQueue only ever
// starts rows whose status is exactly 'queued'.
const ACTIVE_OVERRIDABLE = new Set(['connecting', 'downloading', 'pending-approval']);

// Team A's real geometry reader (width/height/duration/audio-track presence
// proven from the container bytes). Required defensively: a missing or broken
// probe must degrade to "no proven dimensions", never crash the main process
// and never block a completed download.
let mediaProbe = null;
try { mediaProbe = require('./media-probe'); } catch (e) { mediaProbe = null; }

const CATEGORIES = {
  video:    { label: 'Videos',    icon: '🎬', extensions: ['mp4','mkv','avi','mov','wmv','webm','flv','m4v','ts','m3u8'] },
  audio:    { label: 'Music',     icon: '🎵', extensions: ['mp3','wav','flac','aac','ogg','wma','m4a','opus'] },
  document: { label: 'Documents', icon: '📄', extensions: ['doc','docx','xls','xlsx','ppt','pptx','txt','csv','rtf','epub'] },
  pdf:      { label: 'PDFs',      icon: '📕', extensions: ['pdf'] },
  archive:  { label: 'Archives',  icon: '📦', extensions: ['zip','rar','7z','tar','gz','bz2','xz','iso','dmg','img'] },
  software: { label: 'Software',  icon: '💿', extensions: ['exe','msi','deb','rpm','apk','appimage','msix'] },
  image:    { label: 'Images',    icon: '🖼️', extensions: ['jpg','jpeg','png','gif','bmp','svg','webp','tiff','psd','ico'] },
  other:    { label: 'Other',     icon: '📁', extensions: [] },
};

// Containers `src/media-probe.js` can actually read. Used to skip rows that
// are not media at all: probing a finished .zip/.exe would spawn the FFmpeg
// fallback for nothing on every single download.
const MEDIA_EXTENSIONS = new Set([
  'mp4', 'm4v', 'mov', 'mkv', 'webm', 'avi', 'flv', '3gp', 'mpg', 'mpeg', 'wmv',
  'ts', 'm4a', 'mp3', 'aac', 'ogg', 'oga', 'opus', 'wav', 'flac', 'mka',
]);

function isMediaFile(filePath, category) {
  if (category === 'video' || category === 'audio') return true;
  const ext = String(filePath || '').split('.').pop().toLowerCase();
  return MEDIA_EXTENSIONS.has(ext);
}

function cleanStringList(value, max = 100) {
  return Array.isArray(value)
    ? value.map((item) => String(item || '').trim()).filter(Boolean).slice(0, max)
    : [];
}

// Archive types the extractor is even asked about. The real format decision is
// made by magic bytes inside src/archive-extract.js — this set only avoids
// touching the disk for rows that could never be archives.
//
// The non-ZIP entries are here on purpose: if the user turned auto-extract on
// and downloads a .7z, silence would read as a bug. The extractor refuses it
// and the row explains why ("7Z extraction is not supported (ZIP only)").
const ARCHIVE_EXTENSIONS = new Set(['zip', '7z', 'rar', 'tar', 'gz', 'bz2', 'xz']);

/**
 * Turn an extractor refusal into one short, honest sentence for the row.
 * Deliberately says what happened rather than "extraction failed" — the user
 * needs to know whether to install 7-Zip, type a password, or re-download.
 * @param {{ reason?: string, format?: string|null, skipped?: { reason: string }[] }} res
 */
function archiveExtractReason(res) {
  const reason = String((res && res.reason) || '');
  if (reason.startsWith('unsupported-format:')) {
    const fmt = (reason.split(':')[1] || '').trim().toUpperCase();
    return `${fmt || 'This format'} extraction is not supported (ZIP only)`;
  }
  if (reason === 'not-an-archive') return 'not a ZIP archive — left as downloaded';
  if (reason === 'empty-archive') return 'archive is empty';
  if (reason === 'no-central-directory' || reason === 'corrupt-central-directory') return 'archive is corrupt';
  if (reason === 'too-many-entries') return 'archive has too many entries';
  if (reason === 'nothing-extracted') {
    const encrypted = (res.skipped || []).some((s) => s.reason === 'encrypted');
    return encrypted ? 'archive is password-protected' : 'nothing could be extracted';
  }
  if (reason.startsWith('io-error')) return 'extraction failed: ' + reason.replace('io-error: ', '');
  return reason ? 'extraction skipped: ' + reason : 'extraction skipped';
}

function detectCategory(filename) {
  const ext = (filename || '').split('.').pop().toLowerCase();
  for (const [cat, info] of Object.entries(CATEGORIES)) {
    if (info.extensions.includes(ext)) return cat;
  }
  return 'other';
}

/**
 * Friendly message for a link the CDN already reports as gone. Sites like
 * mydaddy.cc / KVS put TIME-LIMITED links on the page; by the time the user
 * clicks Download the link has expired. Failing at ADD time with clear
 * guidance beats a 0% "DOWNLOADING" row whose segments each hit the same 404.
 * Extracted as a pure function so test/dead-link-guard.js can assert it.
 */
function deadLinkMessage(status) {
  const code = status === 410 ? '410 (gone)' : '404 (not found)';
  return 'This link has expired on the site\'s CDN (HTTP ' + code + '). ' +
    'These CDN links are short-lived — open the video page again, let AiDM re-detect it, and click Download on the fresh link.';
}

/**
 * Row fields for a YouTube download, taken from the resolver/picker metadata.
 * Returns {} for anything that is not a YouTube choice, so every other
 * download keeps exactly the shape it had before this feature existed.
 *
 * Why the row stores the PAGE url + format ids instead of the stream url:
 * YouTube signs and expires stream URLs (minutes). A row that only held the
 * stream url would be unresolvable after a pause, a restart or a retry.
 */
function youtubeFields(meta) {
  const m = meta || {};
  const isYt = m.provider === 'youtube' || youtubeResolver.isYouTubeUrl(m.ytUrl || '');
  if (!isYt) return {};
  return {
    provider: 'youtube',
    ytUrl: m.ytUrl || null,
    ytFormat: m.ytFormat || null,
  };
}

/**
 * Transport flags a resolver proved about a URL — file hosters (Rapidgator,
 * team B) reject `Range` and corrupt parallel segments, so their rows must run
 * as ONE plain connection and must not claim to be resumable.
 *
 * Read from the resolver metadata itself (`meta`, e.g. the chosen picker
 * video) or from its first `media[]` entry. Returns the safe defaults
 * (`singleConnection: false`, `resumable: true`) for everything else, so an
 * ordinary download keeps exactly the behaviour it had before.
 */
function resolverTransport(meta) {
  const sources = [meta, (meta && Array.isArray(meta.media) ? meta.media[0] : null)];
  let singleConnection = false;
  let resumable = true;
  for (const s of sources) {
    if (!s || typeof s !== 'object') continue;
    if (s.singleConnection === true) singleConnection = true;
    if (s.resumable === false || s.resumeable === false) resumable = false;
  }
  return {
    singleConnection,
    resumable,
    headers: (meta && meta.headers && typeof meta.headers === 'object') ? meta.headers : null,
  };
}

/**
 * Replay headers for a new row. An explicit caller-supplied set wins; when the
 * caller gave none, the resolver's own set (Referer/Cookie/User-Agent — file
 * hosters need all three) is used instead.
 *
 * A `Cookie` header is MOVED into the separate `cookies` field: `_persistDownloads`
 * drops `cookies` but keeps `headers`, so leaving it in `headers` would write a
 * live credential to disk in plaintext.
 */
function replayHeaders(headers, cookies, fallbackHeaders) {
  let out = null;
  if (headers && typeof headers === 'object' && Object.keys(headers).length) out = { ...headers };
  else if (fallbackHeaders && typeof fallbackHeaders === 'object') out = { ...fallbackHeaders };
  let outCookies = cookies || null;
  if (out) {
    const key = Object.keys(out).find(k => String(k).toLowerCase() === 'cookie');
    if (key) {
      const value = String(out[key] || '');
      if (!outCookies && value) outCookies = value;
      delete out[key];
    }
    if (!Object.keys(out).length) out = null;
  }
  return { headers: out, cookies: outCookies };
}

/**
 * Tokenize a command line into argv WITHOUT a shell, honoring double quotes.
 * Used by the post-download action so a server-controlled filename can never
 * inject shell metacharacters (`&`, `|`, backticks, `%…%`). `"C:\Path With
 * Spaces\scan.exe" -File "{file}"` → ['C:\\Path With Spaces\\scan.exe',
 * '-File', '{file}'].
 */
function splitCommandLine(cmd) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  let hasToken = false;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (c === '"') { inQuotes = !inQuotes; hasToken = true; continue; }
    if (!inQuotes && (c === ' ' || c === '\t')) {
      if (hasToken) { out.push(cur); cur = ''; hasToken = false; }
      continue;
    }
    cur += c;
    hasToken = true;
  }
  if (hasToken) out.push(cur);
  return out;
}

// Shells and script interpreters execute their argument by association —
// spawn("cmd.exe", ["…\\evil.bat"]) runs the batch. The post-download hook
// must never hand a server-named file to one of these. The rule itself
// lives in src/exec-safety.js so it can be unit-tested on its own.

/**
 * Pick the file yt-dlp actually produced for `stem` inside `dir`.
 * A merged download leaves `<stem>.yt.mp4`; an interrupted one can leave the
 * raw tracks (`<stem>.yt.f137.mp4`) — the merged file always wins.
 */
function findProducedFile(dir, stem) {
  try {
    const prefix = stem + '.yt';
    // Subtitle sidecars (.srt/.vtt) share the stem — they must never be
    // mistaken for the finished media, so they are excluded up front.
    const names = fs.readdirSync(dir)
      .filter(n => n.startsWith(prefix) && !/\.part$|\.ytdl$/i.test(n))
      .filter(n => !/\.(srt|vtt)$/i.test(n));
    if (!names.length) return null;
    const scored = names.map((n) => {
      let size = 0, mtime = 0;
      try { const st = fs.statSync(path.join(dir, n)); size = st.size; mtime = st.mtimeMs; } catch (e) { /* ignore */ }
      // A raw DASH track is "<stem>.ytf137.mp4" — the template's ".yt" sits
      // BETWEEN the stem and the ".f<id>" marker, so the obvious /\.f\d+\./
      // test against the WHOLE name never matches it and a picture-only track
      // could be ranked as if it were the merged file. Judge the remainder
      // after the template prefix instead.
      const rest = n.slice(prefix.length);
      return {
        n, size, mtime,
        merged: /^f\d+\./i.test(rest) ? 0 : 1,        // merged beats raw track
        mp4: /\.mp4$/i.test(n) ? 1 : 0,               // MP4 beats webm/mkv
      };
    });
    scored.sort((a, b) => (b.merged - a.merged) || (b.mp4 - a.mp4) || (b.size - a.size) || (b.mtime - a.mtime));
    return path.join(dir, scored[0].n);
  } catch (e) {
    return null;
  }
}

/**
 * Where redacted YouTube failure logs live (short retention, per user).
 * Never inside the download folder — a stray .log next to someone's videos is
 * noise, and the save folder may be a synced/shared location.
 */
function youtubeLogDir() {
  const base = process.platform === 'win32'
    ? (process.env.LOCALAPPDATA || path.join(process.env.USERPROFILE || '.', 'AppData', 'Local'))
    : (process.env.XDG_DATA_HOME || path.join(process.env.HOME || '.', '.local', 'share'));
  return path.join(base, process.platform === 'win32' ? 'AiDM' : 'aidm', 'logs');
}

/** Keep the log folder small: newest 20 survive, nothing older than a day. */
function pruneYoutubeLogs(dir, { keep = 20, maxAgeMs = 24 * 3600 * 1000 } = {}) {
  try {
    if (!fs.existsSync(dir)) return;
    const now = Date.now();
    const files = fs.readdirSync(dir)
      .filter(n => /\.log$/i.test(n))
      .map(n => { const p = path.join(dir, n); let t = 0; try { t = fs.statSync(p).mtimeMs; } catch (e) {} return { p, t }; })
      .sort((a, b) => b.t - a.t);
    files.forEach((f, i) => {
      if (i >= keep || (f.t && now - f.t > maxAgeMs)) {
        try { fs.unlinkSync(f.p); } catch (e) { /* ignore */ }
      }
    });
  } catch (e) { /* never let housekeeping break a download */ }
}

/** True when a tiny file's leading bytes look like HTML/JSON text, not media. */
function looksLikeErrorPage(filePath) {
  try {
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(256);
    const n = fs.readSync(fd, buf, 0, 256, 0);
    fs.closeSync(fd);
    const head = buf.slice(0, n).toString('utf8').replace(/^﻿/, '').trimStart().toLowerCase();
    if (!head) return true;
    return head.startsWith('<!doctype') || head.startsWith('<html') ||
      head.startsWith('<?xml') || head.startsWith('{"') || head.startsWith('{"error');
  } catch (e) {
    return true;
  }
}

/**
 * True when leading bytes look like a real media container (ftyp/matroska/
 * ID3/OggS/RIFF/FLAC) so a tiny legitimate clip is not discarded.
 */
function looksLikeMediaContainer(filePath) {
  try {
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(16);
    const n = fs.readSync(fd, buf, 0, 16, 0);
    fs.closeSync(fd);
    if (n < 8) return false;
    // ISO BMFF: ....ftyp
    if (buf.slice(4, 8).toString('ascii') === 'ftyp') return true;
    // Matroska/WebM EBML header 0x1A45DFA3
    if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return true;
    // ID3 / MP3 sync
    if (buf.slice(0, 3).toString('ascii') === 'ID3') return true;
    if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return true;
    // OggS / RIFF / fLaC
    const tag = buf.slice(0, 4).toString('ascii');
    return tag === 'OggS' || tag === 'RIFF' || tag === 'fLaC';
  } catch (e) {
    return false;
  }
}

/** `clip.mp4` → `clip (1).mp4` → `clip (2).mp4` … (never overwrites). */
function uniqueFilePath(filePath) {
  const ext = path.extname(filePath);
  const base = filePath.slice(0, filePath.length - ext.length);
  for (let i = 1; i < 1000; i++) {
    const candidate = base + ' (' + i + ')' + ext;
    if (!fs.existsSync(candidate)) return candidate;
  }
  return base + ' (' + Date.now() + ')' + ext;
}

/**
 * Friendly message for a link the CDN refuses to serve (401/403) even with
 * the page's Referer + session cookies replayed. Unlike 404/410 the file may
 * still exist — the request was blocked (expired token, missing login, or an
 * anti-hotlink rule) — so the guidance differs from the expired-link case.
 * Extracted as a pure function so test/mydaddy-title.js can assert it.
 */
function accessDeniedMessage(status) {
  return 'The server refused this download (HTTP ' + status + '). ' +
    'The link may have expired, need an active login, or block non-browser requests — open the video page again, let AiDM re-detect it, and click Download on the fresh link.';
}

/**
 * Friendly message for HTTP 501: the server rejects the request itself
 * (strict CDNs answer 501 to Range/HEAD probes from non-browser clients).
 * Retrying can never help, so it points at the in-browser fallback instead:
 * Chrome fetching the file itself carries the exact cookies and Fetch
 * metadata the CDN demands. Extracted pure for test/browser-engine.js.
 */
/**
 * Map raw engine HTTP failures to the same friendly guidance the probe path
 * uses. Mid-stream 401/403/501 used to show a bare "Server responded with…".
 */
function friendlyHttpMessage(message) {
  const httpDead = /HTTP (404|410|401|403|400|501)\b/.exec(String(message || ''));
  if (!httpDead) return message;
  const code = parseInt(httpDead[1], 10);
  return (code === 401 || code === 403)
    ? accessDeniedMessage(code)
    : (code === 400 ? badRequestMessage()
      : (code === 501 ? methodBlockedMessage(code) : deadLinkMessage(code)));
}

function methodBlockedMessage(status) {
  return 'The server refused this download request (HTTP ' + status + '). ' +
    'This host rejects download-manager requests but usually serves the same file to the browser — ' +
    'right-click the video (or link) and choose "Download with browser (fallback)" in the AiDM extension menu.';
}

/**
 * True when the up-front probe proves the resource is gone. Deliberately
 * narrow (404/410 only): 403 often means "hotlink-protected but works with
 * cookies", and other statuses are ambiguous.
 */
function isDeadProbeStatus(status) {
  return status === 404 || status === 410;
}

/**
 * Friendly message for HTTP 400: the server rejected the request itself.
 * Usually a malformed/expired signed link, a host that 400s our Range
 * probes (the engine falls back to a plain GET), or a login-gated URL.
 * Extracted pure so test/http400-fallback.js can assert it.
 */
function badRequestMessage() {
  return 'The server rejected this request (HTTP 400). ' +
    'The link may be malformed or expired, or the page requires a login \u2014 re-copy the link from the source page and try again, or download it from your browser.';
}

// Row states a re-sent link can still refer to. Terminal states
// (completed / error / cancelled) are deliberately excluded — a second
// request for a finished download must start a NEW download, not bounce
// off the dead row with "Already in the download list".
const LIVE_STATUSES = new Set([
  'queued', 'queued-paused', 'pending-approval', 'connecting',
  'downloading', 'paused', 'muxing',
]);

// Query params that are per-request signatures/tokens (expiring CDN auth).
// Stripped for duplicate comparison so the same stream requested twice
// (e.g. site download button + extension capsule) matches as one download.
const TOKEN_PARAMS = new Set([
  'token', 'tokens', 'sig', 'signature', 'sign', 'expires', 'expiry', 'exp',
  'e', 'h', 'hdnea', 'hdntl', 'hdnts', 'st', 'key', 'auth', 'authkey',
  'wmsauthsign', 'mst', 'access_token', 'token_expires', 'session', 'sid',
  'policy', 'token_hash', 'verify', 'md5', 't', 'ts', '_',
  // Facebook / Instagram CDN auth (rotates per request — same video, new ?oh=&oe=).
  // `vabr` rotates the same way on hd_src/sd_src URLs.
  'oh', 'oe', 'dl', 'rl', 'vabr', 'efg', 'bytestart', 'byteend',
  '_nc_ht', '_nc_cat', '_nc_ohc', '_nc_rid', '_nc_sid', 'ccb',
  // Twitter / X video CDN (?tag=12/14/16 rotates per poll — same file)
  'tag', 'container', 'containers',
]);

// Facebook edge pools rotate hostnames per request (video-ak-fbcdn-…,
// scontent-…, video-….fbcdn.net). The path alone identifies the object, so
// every fbcdn class collapses to one host — the same file compares equal
// no matter which edge served it.
function fbCanonicalHost(h) {
  try {
    h = String(h || '').toLowerCase().replace(/\.$/, '');
    if (/\.fbcdn\.net$/i.test(h)) return 'fbcdn.net';
    if (/cdninstagram\.com$/i.test(h)) return 'cdninstagram.com';
    return h;
  } catch { return String(h || '').toLowerCase(); }
}

// `efg` is base64url (sometimes raw JSON) carrying {vrt, bhak, itag, …}.
// `bhak` rotates on EVERY request, so keeping the raw blob made one video
// explode into 99+ "links". Keep only the per-rendition fields — must stay
// in sync with fbFileKey in chrome-extension/{content,background,popup}.js.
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

function fbFileKey(u) {
  try {
    const x = new URL(String(u || '').trim());
    x.hash = '';
    x.hostname = fbCanonicalHost(x.hostname);
    let tail = x.pathname || '';
    const efg = x.searchParams.get('efg');
    if (efg) {
      tail += '|efg=' + (fbEfgTag(efg) || efg);
    } else if (/fbcdn\.net$/i.test(x.hostname) || /cdninstagram\.com$/i.test(x.hostname)) {
      const q = x.searchParams.get('vabr') || x.searchParams.get('rl') || '';
      if (q) tail += '|q=' + q;
    }
    return x.protocol + '//' + x.hostname + tail;
  } catch { return null; }
}

// ?bytestart=N / ?byteend=M turn a full progressive MP4 into a byte SLICE.
// Saving the slice as-is writes a file missing its ftyp/moov header —
// "downloaded but won't play". Strip ONLY the range; keep auth (oh/oe/efg…).
function stripFbRange(u) {
  try {
    const s = String(u || '');
    if (!/fbcdn\.net|scontent\.|facebook\.com|fb\.com|instagram\.com|cdninstagram\.com/i.test(s)) return u;
    const x = new URL(s.trim());
    if (!x.searchParams.has('bytestart') && !x.searchParams.has('byteend')) return u;
    x.searchParams.delete('bytestart');
    x.searchParams.delete('byteend');
    return x.toString();
  } catch { return u; }
}

/**
 * Normalize a media URL for duplicate detection: lowercase host, sorted
 * non-token query params. Facebook edge URLs collapse to a file key
 * (canonical host + path + encode tag). Returns null for unparseable URLs.
 */
function normalizeMediaUrl(u) {
  try {
    if (/fbcdn\.net|scontent\.|facebook\.com|fb\.com|instagram\.com|cdninstagram\.com/i.test(String(u || ''))) {
      const fk = fbFileKey(u);
      if (fk) return 'fb:' + fk;
    }
  } catch {}
  try {
    const x = new URL(String(u || '').trim());
    x.hash = '';
    x.hostname = x.hostname.toLowerCase();
    const kept = [];
    // Preserve duplicate keys deterministically
    const params = Array.from(x.searchParams.entries())
      .filter(([k]) => !TOKEN_PARAMS.has(k.toLowerCase()));
    params.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : 1));
    const qs = new URLSearchParams();
    params.forEach(([k, v]) => qs.append(k, v));
    x.search = qs.toString();
    return x.toString();
  } catch {
    return null;
  }
}

function isHlsUrl(u) {
  const s = String(u || '');
  // Plain extension, with query/hash/fragment/path suffix (KVS & Xtream do
  // `…/index.m3u8?token=…`, `…/playlist.m3u8;session=…`, `…/master.m3u8#…`).
  if (/\.m3u8(?:[/?#;]|$)/i.test(s)) return true;
  // The manifest hidden inside a query param (`?file=…/x.m3u8`, `?manifest=…`).
  if (/[?&](?:file|src|manifest|playlist|url)=[^&]*\.m3u8/i.test(s)) return true;
  return false;
}

function isDashUrl(u) {
  const s = String(u || '');
  if (/\.mpd(?:[/?#;]|$)/i.test(s)) return true;
  if (/[?&](?:file|src|manifest|playlist|url)=[^&]*\.mpd/i.test(s)) return true;
  return false;
}

/**
 * Content-Types that mean "this is a stream, not a file". Used to reclassify
 * extension-less URLs (Xtream live `…/live/u/p/id` with no suffix, CDN
 * proxy paths) that a normal HEAD probe would otherwise save as garbage text.
 */
function mediaContentTypeIsStream(ct) {
  if (!ct || typeof ct !== 'string') return false;
  ct = ct.toLowerCase();
  return ct.includes('application/vnd.apple.mpegurl') ||
         ct.includes('application/x-mpegurl') ||
         ct.includes('application/dash+xml') ||
         ct.includes('vnd.apple.mpegurl');
}

const DEFAULT_SETTINGS = {
  maxConcurrentDownloads: 3,
  defaultSegments: 8,
  defaultSavePath: '',
  hlsConcurrency: 6,    // parallel segment fetches for HLS streams
  maxLiveMinutes: 180,   // hard cap when recording a live stream (Xtream/IPTV)
  autoResume: true,
  // Hold a Windows/macOS suspension blocker while a transfer is actually
  // running, so an idle-sleep timer cannot kill a long overnight download.
  // Does NOT keep the display on, and does not wake an already-sleeping PC.
  preventSleep: true,
  speedLimit: 0,
  // List hygiene (FDM parity): remove COMPLETED rows from the list N days
  // after they finished. 0 = never. Only the row leaves the list — the file
  // on disk is never touched.
  autoPurgeDays: 0,
  // App-aware bandwidth (cycle 3): while ON, a polite cap is applied
  // automatically when OTHER applications consume the network, and lifted
  // again when they go idle. Never overrides an explicit speed limit,
  // timetable or schedule — it only acts when the effective limit would be
  // unlimited. Sampling uses Windows typeperf; inert elsewhere.
  adaptiveBandwidth: false,
  queueMaxActive: 3, // historical default kept for settings-file compatibility (unused; concurrency uses maxConcurrentDownloads)
  // yt-dlp media pipeline (used by YouTube and DASH .mpd routing)
  youtubeMaxConcurrent: 2,
  youtubeTimeoutMinutes: 30,
  youtubeSubtitleLangs: '',
  youtubeSubtitleAuto: true,
  youtubeSubtitleEmbed: false,
  clipboardMonitor: true,
  browserIntegration: true,
  // Extension origins the user explicitly allowed to control the local API
  // (AUD-012). Empty = nothing paired yet; the first extension request raises
  // a native Allow/Block prompt and an approval lands here.
  trustedExtensionOrigins: [],
  notifications: true,
  askLocationEveryTime: false,
  // "Combine networks" (Plexo multi-NIC, integrated): when ON and two or more
  // physical networks are up, spread a download's parallel connections across
  // them (each connection's source address bound to one NIC) to beat a single
  // connection's ceiling. Inert on a single-interface host.
  combineNetworks: false,
  // Download scheduler (v4.3.0): one-time/daily/weekly queue runs.
  schedules: [],
  // Timetabled speed limits, one rule per line: "HH:MM-HH:MM=KBPS".
  speedRules: '',
  // Browser takeover: take every download (classic), or only listed types;
  // never take over from excluded sites. Force/prevent keys handled live.
  interceptAll: true,
  interceptFileTypes: [...DEFAULT_INTERCEPT_TYPES],
  excludedSites: [],
  forceTakeoverKey: 'Shift',
  // Installed-app behavior (Windows installer sets these up)
  launchAtStartup: true,   // start AiDM automatically when Windows starts
  minimizeToTray: true,    // closing the window keeps AiDM running in the tray
  // AI (TokenHarbor OpenAI-compatible gateway). API key itself is NOT
  // stored here by default — set TOKENHARBOR_API_KEY env var. If aiApiKey
  // is set, it lives only in the local settings file (~/.aidm_settings.json).
  aiEnabled: true,
  aiBaseURL: 'https://tokenharbor.ai/v1',
  aiApiKey: '',
  aiPrimaryModel: 'mimo-v2.5:free',
  aiFallbackModel: 'deepseek-v4-flash:free',
  // Jev (TypeSafe System One) link-triage assist: when clipboard/extension
  // capture produces a URL the static patterns can't classify, Jev decides
  // whether it is a downloadable file. Needs TYPESAFE_API_KEY in the env.
  jevAssist: true,
  // Per-category save paths — empty string means use defaultSavePath
  categoryPaths: {
    video: '',
    audio: '',
    document: '',
    pdf: '',
    archive: '',
    software: '',
    image: '',
    other: '',
  },
  // File-hoster accounts (v4.5.0). A premium account (or a logged-in session
  // cookie) is what removes Rapidgator's free-user wait. Credentials are used
  // server-side by src/filehost-resolver.js and are never attached to a row —
  // only the resulting direct download URL is stored.
  fileHosts: {
    rapidgator: { user: '', password: '', cookie: '' },
  },
  // yt-dlp runs as a child process and does NOT inherit the browser session,
  // so a logged-in user's private / members-only / age-confirmed video used to
  // fail. Empty = off. Set to a browser name (chrome, edge, firefox, brave…)
  // to let yt-dlp read that browser's own cookie store; it is opt-in and only
  // ever used for the site being downloaded.
  youtubeCookiesFromBrowser: '',
  // A user-exported Netscape cookies.txt for yt-dlp (Settings › YouTube).
  // Chromium browsers now encrypt their cookie stores (app-bound encryption),
  // which defeats --cookies-from-browser on many machines, so an exported
  // file is the reliable way to pass a signed-in YouTube session. Empty =
  // off; the path is verified to exist at use time, so a stale setting can
  // never break every YouTube download.
  youtubeCookiesFile: '',
  // JavaScript runtime for yt-dlp's YouTube extractor. Current yt-dlp builds
  // no longer carry a built-in JS interpreter: they delegate YouTube's stream
  // signature challenge and PO-token ("proof of origin") generation to an
  // external runtime, and warn "YouTube extraction without a JS runtime has
  // been deprecated, and some formats may be missing" when there is none.
  // EMPTY = auto-detect (deno → bun → node → quickjs, verified by running
  // --version). Set to a runtime name ("deno"), "name:path", or a full path to
  // pin one. AiDM always passes what it finds; this only overrides the search.
  youtubeJsRuntime: '',
  // Extra `--extractor-args` for the YouTube extractor, e.g.
  // "player_client=web_safari" or "visitor_data=Cg…". Empty = none. Validated
  // before use (see extractorArgs in src/yt-dlp.js) so a pasted value can
  // never become a second argv entry.
  youtubeExtractorArgs: '',
  // Post-download actions (v4.8.0, IDM/AntDM style): run a command on every
  // finished download. `postDownloadCmd` may contain {file} — replaced with
  // the finished file's path. Typical antivirus usage:
  //   "C:\Program Files\Windows Defender\MpCmdRun.exe" -Scan -ScanType 3 -File "{file}"
  // Empty = disabled. Also: autoDeleteAfterHash optionally removes the row's
  // list entry requirements — kept minimal on purpose.
  postDownloadCmd: '',
  postDownloadCmdTimeoutSec: 120,
  // Archive auto-extract (v5.4.0): when a finished download is a ZIP, unpack it
  // into a sibling folder. OFF by default — writing extra files to disk is a
  // side effect the user must opt into. `autoExtractDelete` removes the source
  // archive afterwards, and only when every entry extracted cleanly (a partial
  // extraction keeps the archive so nothing is lost). See src/archive-extract.js.
  autoExtract: false,
  autoExtractDelete: false,
  // Network tab (v5.0.0): proxy for all engine traffic — http(s) CONNECT or
  // socks5(h), credentials embedded in the URL are used as-is. Empty = direct.
  proxyUrl: '',
  engineMaxConnections: 8,   // hard per-download connection cap (1-32)
  engineMinSplitKB: 1024,    // segments smaller than this are never split
  preallocation: 'sparse',   // 'full' zero-fills the .part up front (aria2-style)
  perHostMaxConnections: 16, // cross-download cap per host (0 = unlimited)
  // Global connection budget (v5.9.0): N downloads × M segments each is not a
  // throughput strategy — one CDN/uplink has one congestion window. 24 keeps
  // the classic 3×8 behavior exactly and only starts sharing when MORE than
  // three downloads run; every download grows back through its own ramp when
  // another finishes. 0 = off (pre-5.9.0 behavior).
  globalConnectionBudget: 24,
  // gallery-dl engine (v5.9.0): image galleries (pixiv, danbooru-family,
  // deviantart, tumblr, kemono, …) run as an external gallery-dl subprocess.
  galleryCookiesFromBrowser: '', // opt-in --cookies-from-browser for gallery rows
  galleryMaxConcurrent: 2,       // simultaneous gallery-dl processes
  // HTTP/2 transport for HTTPS downloads (node:http2, no extra deps). Off by
  // default — HTTP/1.1 multi-connection is still the right choice for most
  // hosts; h2 helps with h2-only/ALPN-picky fronts and per-connection caps.
  engineHttp2: false,
  // Clipboard/AI row summary toggle checked by _aiSummarize; the settings UI
  // writes it, so it must exist in the defaults (was a phantom key in v4).
  aiSummarize: true,
  // AI assistants (MCP): the local bridge an assistant talks to. Off until
  // the user turns it on — an assistant must never be able to drive the app
  // by accident. The access level is the ceiling for every connection: a
  // client may ask for less, never for more.
  mcpEnabled: false,
  mcpAccessLevel: 'standard',
};

class DownloadManager extends EventEmitter {
  constructor() {
    super();
    this.engine = new DownloadEngine();
    this.downloads = new Map();
    this.queue = [];
    this.settings = this._loadSettings();
    this.maxConcurrent = this.settings.maxConcurrentDownloads;
    this.engine.setSpeedLimit(this.settings.speedLimit || 0);
    // Torrent / magnet support: same row lifecycle, WebTorrent underneath.
    // Throttle applies once its lazy client appears.
    this.torrent = new TorrentEngine();
    this.torrent.setSpeedLimit(this.settings.speedLimit || 0);
    this.engine.setHlsConcurrency(this.settings.hlsConcurrency || 6);
    this._applyEngineSettings();
    // yt-dlp child processes can't share the engine's agents — let them read
    // the same proxyUrl live (see src/yt-dlp.js proxyArgs).
    ytdlp.setProxyResolver(() => (this.settings && this.settings.proxyUrl) || '');

    if (!this.settings.defaultSavePath) {
      this.settings.defaultSavePath = path.join(
        process.env.USERPROFILE || process.env.HOME || '',
        'Downloads', 'AiDM'
      );
    }

    // Ensure all category directories exist
    this._ensureDirectories();

    // Forward engine events
    // Progress events are throttled in the engine (5/s); persist the list at
    // most every 5s so a crash or restart resumes from near-current bytes.
    // (Nothing used to persist during download — after a restart the file said
    // downloaded: 0 and "byte-accurate resume" silently restarted from zero.)
    this._lastProgressPersist = 0;
    // Persistence bookkeeping (APP-009): the last successful state write and
    // the current failure streak, so a disk problem is surfaced once instead
    // of being swallowed by the catch that protects the download flow.
    this._lastStateWrite = 0;
    this._stateFlushTimer = null;
    this.lastPersistError = null;
    this.engine.on('download-progress', (data) => {
      const dl = this.downloads.get(data.id);
      this._noteSpeed?.(data.id, data.speed);
      if (dl) {
        dl.downloaded = data.downloaded;
        dl.totalSize = data.totalSize;
        dl.speed = data.speed;
        dl.percent = data.percent;
        // `segments` on the manager's download is always the COUNT. The live
        // per-segment array lives in `segmentDetails` so a progress event
        // never overwrites the count with an array (which broke resume).
        if (Array.isArray(data.segments)) {
          dl.segmentDetails = data.segments;
          dl._segProgress = data.segments.map(s => s.downloaded || 0);
        }
        // Only mark downloading if not already in a paused/stopped state.
        // A progress tick from the old run can fire right after pause() is
        // called (the 500ms ticker doesn't stop instantly), which would
        // overwrite 'paused' back to 'downloading' and confuse resumeDownload.
        if (ACTIVE_OVERRIDABLE.has(dl.status)) {
          dl.status = 'downloading';
        }
        // Persist the HLS write cursor so a restart resumes the stream
        // instead of re-downloading every segment from zero.
        if (data.hlsResumeIndex) dl._hlsResumeIndex = data.hlsResumeIndex;
        if (data.hlsResumeBytes) dl._hlsResumeBytes = data.hlsResumeBytes;
        // ETA in seconds (null when speed or remaining size is unknown)
        const remaining = (data.totalSize || 0) - (data.downloaded || 0);
        dl.eta = (data.speed > 0 && remaining > 0) ? Math.ceil(remaining / data.speed) : null;
      }
      const now = Date.now();
      if (now - this._lastProgressPersist > 5000) {
        this._lastProgressPersist = now;
        // force=false on the progress tick: the 60s .bak throttle only works
        // when the tick doesn't reset it (every forced persist used to run a
        // full copyFileSync — the main-thread stall the throttle was for).
        this._persistDownloads(false);
      }
      this.emit('download-progress', { ...data, eta: dl ? dl.eta : null });
    });

    // The response itself named the file (skipProbe flows: the single plain
    // GET's Content-Disposition is the only naming source). Rename the row and
    // the open location dialog live; the engine has already retargeted the
    // final file, and its completion event will carry the same real path.
    // An explicitly user-chosen name (dialog edit, resolver) is never overridden.
    this.engine.on('download-name', (data) => {
      const dl = this.downloads.get(data.id);
      if (!dl || !data.filename || dl._userNamed) return;
      const clean = this._cleanFilename(data.filename);
      if (!clean || clean === dl.filename) return;
      dl.filename = clean;
      dl.category = detectCategory(clean);
      // The engine's task writes into the directory chosen at start; only the
      // NAME changed, so the row's folder must not move.
      dl.filepath = path.join(dl.savePath, dl.filename);
      this._persistDownloads(true);
      this.emit('download-updated', { ...dl });
    });

    this.engine.on('download-complete', (data) => {
      const dl = this.downloads.get(data.id);
      // Completion-time auth-wall guard (see _guardSavedFile): rows that skip
      // the probe (Gmail/Drive single-use tokens) never got the probe-time
      // check, so a sign-in page saved as the PDF must be caught HERE.
      if (dl && this._guardSavedFile(dl, data.filepath || dl.filepath)) {
        this._processQueue();
        return;
      }
      if (dl) {
        dl.status = 'completed';
        dl.completedAt = Date.now();
        dl.duration = data.duration;
        // Record the real final size (especially important for HLS, whose size
        // was only estimated/known-from-playlist until now).
        if (data.totalSize > 0) {
          dl.totalSize = data.totalSize;
          dl.sizeEstimated = false;
        }
      }
      this._persistDownloads(true);
      this._processQueue();
      this.emit('download-complete', data);
      // Prove the real geometry (and the audio track) from the finished file,
      // then mux in a paired audio track when the row has one. Async, and
      // never allowed to throw into the completion path.
      this._finishRow(dl);
      // List hygiene: a just-completed row can itself cross the purge
      // threshold when the user set a small window (no-op for 0 = never).
      try { this._purgeFinished(); } catch (e) { /* hygiene must never throw */ }
    });

    this.engine.on('download-error', (data) => {
      const dl = this.downloads.get(data.id);
      const friendly = this._friendlyEngineError(data.error);
      if (dl) {
        dl.status = 'error';
        dl.error = friendly;
        this._maybeAiExplainError(dl, friendly);
      }
      this._persistDownloads(true);
      this._processQueue();
      this.emit('download-error', { ...data, error: friendly });
    });

    this.engine.on('download-paused', (data) => {
      const dl = this.downloads.get(data.id);
      if (dl) dl.status = 'paused';
      // Persist now: pause must be the resume point after a restart.
      this._persistDownloads(true);
      this._processQueue();
      this.emit('download-paused', data);
    });

    this.engine.on('download-resumed', (data) => {
      const dl = this.downloads.get(data.id);
      // Same pause/progress race as download-progress: a late resume tick must
      // not overwrite an intentional pause/cancel/error.
      if (dl && (dl.status === 'paused' || dl.status === 'queued-paused' || dl.status === 'queued')) {
        dl.status = 'downloading';
      }
      this.resyncScheduler();
      this.emit('download-resumed', data);
    });

    this.engine.on('download-hash', (data) => {
      const dl = this.downloads.get(data.id);
      if (dl) {
        dl.sha256 = data.sha256;
        this._persistDownloads(true);
      }
      this.emit('download-hash', data);
    });

    this._loadDownloads();
    // List hygiene (autoPurgeDays): sweep stale completed rows at startup and
    // on an hourly timer; completions also sweep inline (see download-complete).
    try { this._purgeFinished(); } catch (e) { /* hygiene must never throw */ }
    this._startAutoPurge();

    // App-aware bandwidth: own transfer speed is tracked from the progress
    // events the manager already receives (HTTP/HLS via the engine, YouTube
    // via its own onProgress, torrent via the torrent engine), so "other
    // apps" traffic = machine total − AiDM's share. The watch emits samples
    // only while enabled; a watch that cannot run (non-Windows, no typeperf)
    // stays silent and the feature reads as not busy.
    this.adaptiveBusy = false;
    this._adaptiveRecent = [];
    this._activeSpeeds = new Map();
    this.bandwidthWatch = new BandwidthWatch();
    this.bandwidthWatch.on('sample', (s) => {
      try { this._onTrafficSample(s); } catch (e) { /* never break on a sample */ }
    });
    if (this.settings.adaptiveBandwidth === true) this.bandwidthWatch.start();

    // Torrent / magnet downloads ride the same row lifecycle as HTTP ones.
    // The engine emits manager-shaped events (progress/complete/error) so the
    // handlers below mirror the HTTP engine's — the UI never knows the
    // difference. See src/torrent-engine.js. (Client itself is created above.)
    if (!this.torrent) this.torrent = new TorrentEngine();
    this.torrent.on('download-progress', (data) => {
      const dl = this.downloads.get(data.id);
      this._noteSpeed?.(data.id, data.speed);
      if (dl) {
        dl.downloaded = data.downloaded;
        dl.totalSize = data.totalSize;
        dl.speed = data.speed;
        dl.percent = data.percent;
        dl.peers = data.peers;
        dl.uploadSpeed = data.uploadSpeed;
        dl.uploaded = data.uploaded || 0;
        dl.ratio = data.ratio || 0;
        if (ACTIVE_OVERRIDABLE.has(dl.status)) dl.status = 'downloading';
        dl.eta = data.eta != null ? data.eta : dl.eta;
      }
      const now = Date.now();
      if (now - this._lastProgressPersist > 5000) {
        this._lastProgressPersist = now;
        this._persistDownloads(false);
      }
      this.emit('download-progress', { ...data, eta: dl ? dl.eta : null });
    });
    this.torrent.on('download-metadata', (data) => {
      const dl = this.downloads.get(data.id);
      if (!dl) return;
      // A real name from the swarm beats the magnet-placeholder one.
      const clean = this._cleanFilename(data.name);
      if (clean) {
        dl.filename = clean;
        dl.category = detectCategory(clean);
        dl.filepath = path.join(dl.savePath, clean);
      }
      dl.totalSize = data.totalSize;
      dl.sizeEstimated = false;
      dl.infoHash = data.infoHash;
      dl.multiFile = !!data.multiFile; // folder torrent — never media-probe it
      if (Array.isArray(data.files)) dl.torrentFiles = data.files;
      if (Array.isArray(data.fileSelection)) dl.fileSelection = data.fileSelection.map((item) => item !== null && item.selected !== false);
      this._persistDownloads(true);
      this.emit('download-updated', { ...dl });
    });
    this.torrent.on('download-complete', (data) => {
      const dl = this.downloads.get(data.id);
      if (dl) {
        dl.status = 'completed';
        dl.completedAt = Date.now();
        dl.duration = data.duration;
        if (data.totalSize > 0) { dl.totalSize = data.totalSize; dl.sizeEstimated = false; }
        dl.uploaded = data.uploaded || 0;
        dl.ratio = data.ratio || 0;
      }
      this._persistDownloads(true);
      this._processQueue();
      this.emit('download-complete', data);
      this._finishRow(dl);
      try { this._purgeFinished(); } catch (e) { /* hygiene must never throw */ }
    });
    this.torrent.on('download-error', (data) => {
      const dl = this.downloads.get(data.id);
      const friendly = this._friendlyEngineError(data.error);
      if (dl) {
        dl.status = 'error';
        dl.error = friendly;
        this._maybeAiExplainError(dl, friendly);
      }
      this._persistDownloads(true);
      this._processQueue();
      this.emit('download-error', { ...data, error: friendly });
    });
  }

  /**
   * Find an existing download for the same media (exact or normalized URL).
   * Used to avoid stacking a duplicate row when the same link is sent twice
   * (e.g. site download button + extension capsule/popup) — LIVE rows only.
   *
   * A finished row (completed / error / cancelled) never matches: asking for
   * the same file again is a fresh request, and bouncing it off a dead row
   * with "Already in the download list" made re-downloads impossible — the
   * engine's onConflict:'rename' already guarantees the new copy lands as
   * "clip (1).mp4" instead of overwriting.
   */
  findDuplicate(url, ytFormat) {
    if (!url) return null;
    const norm = normalizeMediaUrl(url);
    // A YouTube row stores the WATCH url (the stream url expires), so every
    // quality of one video shares the same url. Different chosen quality is a
    // different download — without this, picking 720p after 1080p was reported
    // as a duplicate and silently returned the 1080p row.
    const fmt = (ytFormat && ytFormat.formatId) ? String(ytFormat.formatId) : null;
    const sameQuality = (dl) => !fmt ||
      !(dl && dl.ytFormat && dl.ytFormat.formatId) ||
      String(dl.ytFormat.formatId) === fmt;
    for (const dl of this.downloads.values()) {
      if (!LIVE_STATUSES.has(dl.status)) continue;
      if (dl.url === url) {
        if (sameQuality(dl)) return dl;
        continue;
      }
      if (norm && dl._normUrl && dl._normUrl === norm) {
        if (sameQuality(dl)) return dl;
        continue;
      }
    }
    return null;
  }

  /**
   * "Combine networks" (Plexo multi-NIC): resolve the eligible physical NIC
   * pool this task should spread its connections across. Returns
   * { netInterfaces, networkSpread }; networkSpread is true only when the
   * user enabled it AND two or more distinct interfaces are actually up, so a
   * single-network host silently keeps the ordinary default route. The list is
   * cached briefly: os.networkInterfaces() is cheap, but a burst of simultaneous
   * downloads shouldn't each re-enumerate.
   * @returns {{ netInterfaces: Array<{id:string,name:string,address:string,family:4|6}>, networkSpread: boolean }}
   */
  _networkCombine() {
    const now = Date.now();
    if (this._netIfaceCache && now - this._netIfaceCache.at < 1500) {
      return this._netIfaceCache.value;
    }
    let pool = [];
    if (this.settings.combineNetworks) {
      try { pool = eligibleForCombine(listActiveInterfaces()); } catch (e) { pool = []; }
    }
    const value = pool.length >= 2
      ? { netInterfaces: pool, networkSpread: true }
      : { netInterfaces: [], networkSpread: false };
    this._netIfaceCache = { at: now, value };
    return value;
  }

  /**
   * "Combine networks" info for the Settings UI: the eligible physical NICs and
   * whether the app will actually combine them (two or more up). Read-only.
   * @returns {{ interfaces: Array<{id:string,name:string,address:string,family:4|6,kind:string}>, canCombine: boolean }}
   */
  getNetworkInterfaceInfo() {
    let pool = [];
    try { pool = eligibleForCombine(listActiveInterfaces()); } catch (e) { pool = []; }
    return { interfaces: pool, canCombine: pool.length >= 2 };
  }

  /**
   * Add a download. If askLocationEveryTime is on, the download enters
   * "pending-approval" state and the UI is prompted to pick a folder.
   * The caller receives the download object immediately; the actual
   * network work starts only after approveDownload(id, chosenPath) is called.
   *
   * If the same media is already listed IN PROGRESS (queued / downloading /
   * paused / muxing), the existing entry is returned with `duplicate: true`
   * and no new row/event is created. A link whose earlier row already
   * finished (or failed) is a fresh download — it lands as "name (1).ext".
   */
  addDownload({ url, filename, savePath, segments, quality, meta, headers, cookies, category, mirrors, checksum, audioUrl, priority, speedLimit, pieces, fileSelection, trackerUrls, webSeedUrls, seedPolicy }) {
    // Every entry point (HTTP API, IPC add-download, clipboard, NL command,
    // import) funnels through here, so URL hygiene happens once, at the door.
    //
    // A Gmail attachment link read out of rendered markup carries `&amp;`
    // instead of `&`; Google then sees one parameter (`ui=2&amp;ik=…`) and
    // answers the missing `attid`/`view` with HTTP 400. Browsers never see it
    // because `getAttribute('href')` is already decoded. See src/url-hygiene.js.
    if (typeof url === 'string' && entryUrlWasRepaired(url)) {
      url = sanitizeEntryUrl(url);
    }
    // Facebook: a ?bytestart=N URL is a byte-slice of the file, not the file.
    // Saving it as-is writes a headerless chunk that no player can open — so
    // always download the full-file URL (auth params kept, only range dropped).
    try { url = stripFbRange(url); } catch {}

    // Torrent / magnet: flows through the same row, but start/pause/resume go
    // to the WebTorrent engine instead of the HTTP one.
    const torrent = isTorrentUrl(url);
    // Gallery pages (v5.9.0): pixiv/danbooru/kemono-class pages are API-driven
    // collections no generic engine can guess — gallery-dl owns them. Direct
    // file URLs never route here (isGalleryUrl refuses extension-bearing
    // paths), so ordinary image downloads are untouched.
    const gallery = !torrent && gallerydl.isGalleryUrl(url);
    // Course pages (v5.9.0): a Udemy course URL is a curriculum, not a file —
    // yt-dlp's extractor with playlists allowed handles it.
    const course = !torrent && !gallery && isCourseUrl(url);

    const dup = this.findDuplicate(url, youtubeFields(meta).ytFormat);
    if (dup) {
      // A re-sent row may carry what the first one lacked: attach a missing
      // paired audio track (Facebook split-AV) so the finished file can still
      // be muxed with sound instead of staying silent.
      try {
        const live = (dup && dup.id && this.downloads.get(dup.id)) || dup;
        if (live && !live.audioUrl && typeof audioUrl === 'string' && /^https?:/i.test(audioUrl)) {
          live.audioUrl = audioUrl;
          this._persistDownloads(true);
          if (live.status === 'completed') this._finishRow(live);
          else this.emit('download-updated', { ...live });
        }
      } catch (e) { /* attach is best-effort */ }
      return { ...dup, duplicate: true };
    }

    // File hosters (Rapidgator) reject Range and corrupt parallel segments:
    // one connection, honestly marked non-resumable.
    const transport = resolverTransport(meta);
    const replay = replayHeaders(headers, cookies, transport.headers);
    const id = uuidv4();
    // An explicit name wins — unless it is generic (a bare hostname like
    // "mydaddy.cc [1080p].mp4" from an untitled embed iframe, a rendition-only
    // "1080.mp4", a CDN hash). Generic names identify no video, so fall back
    // to the URL basename or the real page/video title instead.
    let parsedName = this._deriveFilename(url, filename, meta, quality);
    // Was the name an explicit, meaningful choice by the caller (Add-URL
    // dialog, extension takeover, resolver)? The server's own
    // Content-Disposition name may later replace a URL-derived guess —
    // browsers work the same way — but never an explicit choice.
    const providedClean = filename ? this._cleanFilename(filename) : null;
    const userNamed = !!(providedClean && parsedName === providedClean && !isGenericFilename(providedClean, url));
    if (torrent) {
      // A magnet's `dn` param gives a real name before swarm metadata lands.
      // No forced extension — the deliverable is the torrent's own file(s),
      // and the swarm metadata handler renames the row to the real name.
      const dn = magnetDisplayName(url);
      if (dn && (!filename || isGenericFilename(parsedName, url))) parsedName = this._cleanFilename(dn) || parsedName;
    }
    if (isHlsUrl(url) && !/\.ts$/i.test(parsedName)) {
      // HLS streams are assembled into a single .ts container
      parsedName = parsedName.replace(/\.(mp4|mkv|webm|m4v|mov|avi|m3u8|mpd)$/i, '');
      if (!/\.ts$/i.test(parsedName)) parsedName += '.ts';
    }
    // Explicit category from the UI wins over extension-based auto-detect.
    const detectedCategory = detectCategory(parsedName);
    const finalCategory = (category && CATEGORIES[category]) ? category : detectedCategory;
    const categoryPath = this.settings.categoryPaths[finalCategory] || '';
    const defaultPath = categoryPath || this.settings.defaultSavePath;
    const finalSavePath = savePath || defaultPath;
    const finalPath = path.join(finalSavePath, parsedName);
    // A detection pipeline that already knows the byte size (e.g. a direct
    // MP4 from the Twitter resolver) seeds the size immediately.
    const seedSize = (quality && quality.size) ? quality.size : 0;

    const download = {
      id,
      url,
      _normUrl: normalizeMediaUrl(url),
      _userNamed: userNamed,
      filename: parsedName,
      category: finalCategory,
      savePath: finalSavePath,
      filepath: finalPath,
      segments: (isSingleUseTokenUrl(url) || isGmailAttachmentEntryUrl(url)) ? 1 : (transport.singleConnection ? 1 : (segments || this.settings.defaultSegments)),
      singleConnection: (isSingleUseTokenUrl(url) || isGmailAttachmentEntryUrl(url)) ? true : transport.singleConnection,
      resumable: (isSingleUseTokenUrl(url) || isGmailAttachmentEntryUrl(url)) ? false : transport.resumable,
      skipProbe: (isSingleUseTokenUrl(url) || isGmailAttachmentEntryUrl(url)) ? true : false,
      mirrors: Array.isArray(mirrors) ? mirrors : [],
      checksum: checksum || null,
      pieces: pieces || null,
      status: 'queued',
      addedAt: Date.now(),
      priority: normalizePriority(priority),
      speedLimit: Math.max(0, Math.floor(Number(speedLimit) || 0)),
      downloaded: 0,
      totalSize: seedSize,
      sizeEstimated: false,
      speed: 0,
      percent: 0,
      eta: null,                   // seconds remaining, null when unknown
      quality: quality || null,      // e.g. { label: '1080p', resolution: '1920x1080', size: 50000000 }
      meta: meta || null,            // video metadata from detection
      headers: replay.headers,       // allowlisted replay headers (Referer/Origin/UA)
      cookies: replay.cookies,       // session cookies for authenticated downloads (KVS etc.)
      isTorrent: torrent,            // magnet/.torrent → WebTorrent engine (src/torrent-engine.js)
      isGallery: gallery,            // gallery page → gallery-dl engine (src/gallery-dl.js)
      isCourse: course,              // course page → yt-dlp engine, playlists allowed
      protocol: torrent ? 'torrent' : undefined,
      peers: 0,                      // connected swarm peers (torrent rows)
      uploadSpeed: 0,
      uploaded: 0,
      ratio: 0,
      fileSelection: Array.isArray(fileSelection) ? fileSelection : null,
      trackerUrls: cleanStringList(trackerUrls),
      webSeedUrls: cleanStringList(webSeedUrls),
      seedPolicy: ['none','stop','unlimited'].includes(String(seedPolicy || '').trim().toLowerCase())
        ? String(seedPolicy).trim().toLowerCase() : 'unlimited',
      // Persisted (cookies themselves are not in the downloads JSON): a row
      // that needed session cookies can resume after a restart only when the
      // encrypted session vault still holds them.
      needsSession: !!replay.cookies,
      audioUrl: audioUrl || null,    // paired audio-only track to mux in (split-AV)
      isHls: isHlsUrl(url),
      isDash: isDashUrl(url),
      _customPath: !!savePath,       // a folder was chosen — don't auto-move it on refine
      // ── YouTube (yt-dlp engine) ──────────────────────────────────────────
      // A YouTube row carries the canonical WATCH url plus the chosen format
      // ids, not just a signed stream URL: stream URLs expire in minutes, and
      // a row restored after a restart must be re-resolvable.
      ...youtubeFields(meta),
    };

    this.downloads.set(id, download);
    if (replay.cookies && this.sessionVault) {
      try { this.sessionVault.save(id, replay.cookies); } catch (e) {}
    }
    this._persistDownloads(true);
    this.emit('download-added', download);
    this._maybeAiCategorize(download);

    // Ask-every-time: resolve the real file name first, then raise the
    // topmost location dialog pre-filled with it and the default folder.
    if (this.settings.askLocationEveryTime && !savePath) {
      download.status = 'pending-approval';
      this._askLocation(download);
      return download;
    }

    // Normal flow: start or queue
    const activeCount = this._getActiveCount();
    if (activeCount < this.maxConcurrent) {
      this._startDownload(download);
    } else {
      this.queue.push(id);
      download.status = 'queued';
    }

    return download;
  }

  /**
   * Turn a user-typed (or pasted) file name into a safe one.
   * Strips any pasted folder path and characters Windows rejects, and keeps
   * HLS streams in the .ts container they are assembled into.
   * Returns null when nothing usable is left.
   */
  _cleanFilename(rawName) {
    let name = String(rawName == null ? '' : rawName).trim();
    if (!name) return null;

    // A pasted URL — drop the query/fragment and decode %20-style escapes.
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(name) || name.startsWith('//')) {
      name = name.split('#')[0];
      const q = name.indexOf('?');
      if (q >= 0) name = name.slice(0, q);
      try { name = decodeURIComponent(name); } catch (e) { /* keep as typed */ }
    }

    // A pasted full path — keep only the file name part.
    const slash = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'));
    if (slash >= 0) name = name.slice(slash + 1);
    name = name
      .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^[.\s]+/, '')
      .replace(/[.\s]+$/, '');
    if (!name) return null;
    // Windows reserved device names: a file named NUL/NUL.ts/CON targets the
    // device, not the disk (silent data loss). Same guard the engine's
    // sanitizeFilename applies to server-side names.
    if (RESERVED_WIN_NAMES.test(name)) name = '_' + name;
    if (name.length > 180) name = name.slice(0, 180);
    return name;
  }

  /**
   * Called after the user picks a folder in the "ask every time" flow.
   * `chosenName` is the (optional) file name the user typed or pasted.
   */
  /**
   * For the "ask every time" flow: raise the topmost location dialog AT ONCE
   * (IDM-style) with the URL-derived name, then refine the real file name and
   * size in the background. The dialog shows "Fetching file info…" until the
   * probe lands, and live-updates via `download-updated` → location-patch —
   * so a slow or unreachable server never blocks the workflow.
   */
  _askLocation(dl) {
    const payload = () => ({
      id: dl.id,
      filename: dl.filename,
      category: dl.category,
      suggestedPath: dl.savePath,
      defaultPath: this.settings.categoryPaths[dl.category] || this.settings.defaultSavePath,
      // IDM-style file info for the dialog (may refine after the probe).
      url: dl.url,
      totalSize: (typeof dl.totalSize === 'number' && dl.totalSize > 0) ? dl.totalSize : null,
      sizeEstimated: !!dl.sizeEstimated,
      contentType: (dl._probe && dl._probe.contentType) ||
        (dl.meta && dl.meta.contentType) ||
        (dl.quality && dl.quality.contentType) || dl.mimeType || null,
    });
    const emit = () => {
      if (this.downloads.has(dl.id) && dl.status === 'pending-approval') {
        this.emit('download-ask-location', payload());
      }
    };
    // Open immediately; the probe below refines name/size via patch.
    emit();
    // Pass cookies + headers so authenticated CDNs (KVS etc.) don't 403 the probe
    const probeHeaders = { ...(dl.headers || {}) };
    if (!Object.keys(probeHeaders).some(k => k.toLowerCase() === 'referer') &&
        dl.meta && dl.meta.pageUrl) {
      probeHeaders.Referer = dl.meta.pageUrl;
    }
    if (dl.cookies && !probeHeaders.Cookie) probeHeaders.Cookie = dl.cookies;
    // _resolveFilename emits download-updated with the refined name/size,
    // which the main process forwards into the open dialog as a patch.
    this._resolveFilename(dl, probeHeaders).then(() => {}, () => {});
  }

  approveDownload(id, chosenPath, chosenName) {
    const dl = this.downloads.get(id);
    if (!dl) return null;

    dl.savePath = chosenPath;
    dl._customPath = true;

    // Renaming is only possible while nothing has been written yet.
    const cleaned = chosenName ? this._cleanFilename(chosenName) : null;
    if (cleaned && cleaned !== dl.filename) {
      let name = ensureExtension(cleaned, (dl._probe && dl._probe.contentType) || (dl.meta && dl.meta.contentType) || dl.mimeType);
      if (dl.isHls && !/\.ts$/i.test(name)) {
        name = name.replace(/\.(mp4|mkv|webm|m4v|mov|avi|m3u8|mpd)$/i, '');
        if (!/\.ts$/i.test(name)) name += '.ts';
      }
      dl.filename = name;
      dl.category = detectCategory(name);
      // The user authored this name in the dialog — the response's
      // Content-Disposition must not override it (download-name listener).
      dl._userNamed = true;
    }

    dl.filepath = path.join(chosenPath, dl.filename);
    dl.status = 'queued';

    const activeCount = this._getActiveCount();
    if (activeCount < this.maxConcurrent) {
      this._startDownload(dl);
    } else {
      this.queue.push(id);
    }
    // Tell the renderer the row left pending-approval. A progress tick only
    // arrives once bytes actually flow, so without this the row kept its
    // "Pending" look for the whole transfer — the toolbar speed summed to
    // 0 B/s while data was moving, and the row's Pause button never
    // appeared until the first tick landed.
    this.emit('download-updated', { ...dl });
    this._persistDownloads(true);
    return dl;
  }

  /** Cancel a download that's waiting for folder approval */
  rejectDownload(id) {
    const dl = this.downloads.get(id);
    if (dl) dl._cancelRequested = true;
    this.downloads.delete(id);
    this._persistDownloads(true);
    this._processQueue();
    this.emit('download-removed', { id });
  }

  queueDownload(opts) {
    const dup = this.findDuplicate(opts.url, youtubeFields(opts.meta).ytFormat);
    if (dup) {
      // Same split-AV attach as addDownload: a re-queued row may carry the
      // paired audio track the first one lacked.
      try {
        const live = (dup && dup.id && this.downloads.get(dup.id)) || dup;
        if (live && !live.audioUrl && opts && typeof opts.audioUrl === 'string' && /^https?:/i.test(opts.audioUrl)) {
          live.audioUrl = opts.audioUrl;
          this._persistDownloads(true);
          this.emit('download-updated', { ...live });
        }
      } catch (e) { /* attach is best-effort */ }
      return { ...dup, duplicate: true };
    }

    const transport = resolverTransport(opts.meta);
    const replay = replayHeaders(opts.headers, opts.cookies, transport.headers);
    const id = uuidv4();
    let parsedName = this._deriveFilename(opts.url, opts.filename, opts.meta, opts.quality);
    if (isHlsUrl(opts.url) && !/\.ts$/i.test(parsedName)) {
      // HLS streams are assembled into a single .ts container
      parsedName = parsedName.replace(/\.(mp4|mkv|webm|m4v|mov|avi|m3u8|mpd)$/i, '');
      if (!/\.ts$/i.test(parsedName)) parsedName += '.ts';
    }
    const category = detectCategory(parsedName);
    const categoryPath = this.settings.categoryPaths[category] || '';
    const defaultPath = categoryPath || this.settings.defaultSavePath;
    const finalSavePath = opts.savePath || defaultPath;
    const finalPath = path.join(finalSavePath, parsedName);
    const seedSize = (opts.quality && opts.quality.size) ? opts.quality.size : 0;

    const download = {
      id,
      url: opts.url,
      _normUrl: normalizeMediaUrl(opts.url),
      filename: parsedName,
      category,
      savePath: finalSavePath,
      filepath: finalPath,
      segments: transport.singleConnection ? 1 : (opts.segments || this.settings.defaultSegments),
      singleConnection: transport.singleConnection,
      resumable: transport.resumable,
      pieces: opts.pieces || null,
      fileSelection: Array.isArray(opts.fileSelection) ? opts.fileSelection : null,
      trackerUrls: cleanStringList(opts.trackerUrls),
      webSeedUrls: cleanStringList(opts.webSeedUrls),
      seedPolicy: ['none','stop','unlimited'].includes(String(opts.seedPolicy || '').trim().toLowerCase())
        ? String(opts.seedPolicy).trim().toLowerCase() : 'unlimited',
      status: 'queued',
      addedAt: Date.now(),
      priority: normalizePriority(opts && opts.priority),
      speedLimit: Math.max(0, Math.floor(Number(opts && opts.speedLimit) || 0)),
      downloaded: 0,
      totalSize: seedSize,
      sizeEstimated: false,
      speed: 0,
      percent: 0,
      quality: opts.quality || null,
      meta: opts.meta || null,
      headers: replay.headers,
      cookies: replay.cookies,
      audioUrl: (opts && typeof opts.audioUrl === 'string' && /^https?:/i.test(opts.audioUrl)) ? opts.audioUrl : null,
      isHls: isHlsUrl(opts.url),
      isDash: isDashUrl(opts.url),
      _customPath: !!opts.savePath,
      ...youtubeFields(opts.meta),
    };

    this.downloads.set(id, download);
    this.queue.push(id);
    this._persistDownloads(true);
    this.emit('download-added', download);
    this._maybeAiCategorize(download);
    return download;
  }

  /** Injected by main.js — optional AI (TokenHarbor) for smart assist. */
  setAiService(svc) {
    this.aiService = svc || null;
  }

  /**
   * Optional encrypted cookie vault (Electron safeStorage). When present,
   * session cookies for `needsSession` rows are saved encrypted and restored
   * on load so authenticated downloads can auto-resume after a restart.
   */
  setSessionVault(vault) {
    this.sessionVault = vault || null;
    try { if (this.sessionVault && this.sessionVault.prune) this.sessionVault.prune(); } catch (e) {}
  }

  _aiReady() {
    try {
      return !!(this.settings.aiEnabled !== false && this.aiService && this.aiService.isConfigured());
    } catch (e) {
      return false;
    }
  }

  /** Fail-open: auto-tag category when the extension guess was 'other'. */
  _maybeAiCategorize(download) {
    if (!download || !this._aiReady()) return;
    if (download.category && download.category !== 'other') return;
    try {
      this.aiService.categorize(download.url, download.filename).then((cat) => {
        if (!this.downloads.has(download.id)) return;
        if (cat && cat !== download.category && CATEGORIES[cat]) {
          download.category = cat;
          this._persistDownloads(true);
          this.emit('download-updated', download);
        }
      }).catch(() => {});
    } catch (e) { /* fail-open */ }
  }

  /** Fail-open: attach a plain-language fix hint to an errored row. */
  _maybeAiExplainError(download, errorMsg) {
    if (!download || !this._aiReady() || !errorMsg) return;
    try {
      this.aiService.explainError(errorMsg, download.url).then((expl) => {
        if (!expl || !this.downloads.has(download.id)) return;
        download.aiHint = String(expl).slice(0, 500);
        this._persistDownloads(true);
        this.emit('download-updated', download);
      }).catch(() => {});
    } catch (e) { /* fail-open */ }
  }

  /** Export the download list with credentials scrubbed. */
  exportDownloads() {
    return Array.from(this.downloads.values()).map((d) => {
      const { cookies, _probe, _normUrl, _probePromise, _probePromiseUrl, _customPath, _speedSamples, ...rest } = d;
      return sanitizeDownloadPayload({
        ...rest,
        headers: d.headers || null,
        meta: d.meta || null,
      });
    });
  }

  /**
   * Import rows from exportDownloads() / a batch URL list.
   * Accepts either an array of row objects or an array of URL strings.
   * @returns {{ added: number, skipped: number, errors: string[] }}
   */
  importDownloads(items) {
    const out = { added: 0, skipped: 0, errors: [] };
    if (!Array.isArray(items)) return out;
    for (const item of items.slice(0, 500)) {
      try {
        if (typeof item === 'string') {
          const url = item.trim();
          // Magnets are first-class here: addDownload() routes them into the
          // torrent engine via isTorrentUrl(). The old http-only filter made
          // a mixed paste (http + magnet) silently lose every magnet line.
          if (!url || !/^(https?:\/\/|magnet:\?)/i.test(url)) { out.skipped++; continue; }
          const row = this.addDownload({ url });
          if (row && row.duplicate) out.skipped++;
          else if (row) out.added++;
          else out.skipped++;
          continue;
        }
        if (!item || typeof item !== 'object' || !item.url) { out.skipped++; continue; }
        // Import safety: an exported row's `segments` was the engine's live
        // segment map. Importing it verbatim would (a) poison the engine,
        // which expects a connection COUNT here, and (b) hand imported JSON
        // a path into row rendering. Reduce it to a sane count or nothing.
        let importedSegments;
        if (typeof item.segments === 'number') {
          importedSegments = (item.segments >= 1 && item.segments <= 32) ? Math.floor(item.segments) : undefined;
        } else if (Array.isArray(item.segments)) {
          const n = item.segments.length;
          importedSegments = (n >= 1 && n <= 32) ? n : undefined;
        }
        const row = this.addDownload({
          url: item.url,
          filename: item.filename || undefined,
          savePath: item.savePath || undefined,
          segments: importedSegments,
          category: item.category || undefined,
          quality: item.quality || null,
          meta: item.meta || null,
          headers: item.headers || undefined,
          mirrors: item.mirrors || undefined,
          checksum: item.checksum || null,
          audioUrl: item.audioUrl || null,
        });
        if (row && row.duplicate) out.skipped++;
        else if (row) out.added++;
        else out.skipped++;
      } catch (e) {
        out.errors.push(String((e && e.message) || e));
        out.skipped++;
      }
    }
    return out;
  }

  /** Friendly rewrite for mid-stream engine HTTP failures (401/403/501/404). */
  _friendlyEngineError(message) {
    try { return friendlyHttpMessage(message); } catch (e) { return message; }
  }

  /**
   * True when the download was cancelled/removed/paused/errored while we were
   * probing. An errored row must not be started (or left running) either: a
   * late probe can fail a row after its transfer began.
   */
  _startAborted(download) {
    return !this.downloads.has(download.id) || download._cancelRequested ||
      download.status === 'paused' || download.status === 'error' ||
      download.status === 'cancelled';
  }

  /**
   * Read the REAL geometry of a finished file and rewrite the row from it.
   *
   * Why: `quality.resolution` used to be whatever the extension, a URL regex
   * or the playing <video> element guessed — that is why a 360p file showed
   * 2160p and why every row on a page showed the same resolution. A proven
   * geometry always beats a guess; when the probe proves nothing the existing
   * label is kept and `resolution` is left undefined (never fabricated).
   *
   * Also sets `download.audioMissing` (video with no audio track), the signal
   * the UI surfaces for "it only downloaded the video".
   *
   * Never throws, never rejects. Returns the MediaInfo-ish `download.media`
   * object, or null when nothing could be proven.
   */
  async probeMedia(download) {
    try {
      if (!download || !mediaProbe || typeof mediaProbe.probeFile !== 'function') return null;
      if (!this.downloads.has(download.id)) return null;
      // Only a finished file can be trusted: probing a half-written one would
      // publish geometry from an incomplete container.
      if (download.status !== 'completed' && download.status !== 'muxing') return null;
      const filePath = download.filepath;
      if (!filePath || typeof filePath !== 'string') return null;
      // A multi-file torrent's "filepath" is the containing folder — it has no
      // container to probe.
      if (download.multiFile) return null;
      if (!isMediaFile(filePath, download.category)) return null;
      let size = 0;
      try { size = fs.statSync(filePath).size; } catch (e) { return null; }
      if (!size) return null;

      const info = await mediaProbe.probeFile(filePath);
      if (!info) return null;

      download.media = {
        width: info.width || 0,
        height: info.height || 0,
        durationSec: info.durationSec || 0,
        hasVideo: !!info.hasVideo,
        hasAudio: !!info.hasAudio,
        vcodec: info.vcodec || null,
        acodec: info.acodec || null,
        container: info.container || null,
        probedAt: Date.now(),
      };
      download.audioMissing = !!(download.media.hasVideo && !download.media.hasAudio);

      const resolution = mediaProbe.resolutionOf(info);
      const label = mediaProbe.labelForHeight(info.height);
      const cur = (download.quality && typeof download.quality === 'object') ? download.quality : null;
      if (resolution) {
        // Proven geometry wins over any guess — including a stale 2160p label.
        download.quality = { ...(cur || {}), resolution, label: label || (cur && cur.label) || null };
      } else if (cur && cur.resolution !== undefined) {
        // No geometry: keep the guessed label, drop an unproven resolution
        // instead of inventing 16:9 from a height.
        delete cur.resolution;
      }
      this.emit('download-updated', { ...download });
      return download.media;
    } catch (e) {
      return null;
    }
  }

  /**
   * Post-completion row work: prove the geometry, then repair a silent file
   * when a paired audio track is available. Fire-and-forget by design — a
   * probe or a mux can never fail (or delay) a completed download.
   */
  /**
   * Completion-time auth-wall guard. Single-use-token rows (Gmail/Drive
   * attachments) skip the network probe ON PURPOSE - exactly one plain GET
   * may touch the URL - so the probe-time looksLikeAuthWall check never ran
   * for them. When Google cannot authenticate that one GET it 302s to
   * accounts.google.com and serves 200 HTML, which used to be written to
   * disk as "invoice.pdf": a green completed row holding a login page,
   * silently. Sniff the finished file instead: a binary-extension file whose
   * head is an HTML document is deleted and the row failed with the
   * actionable session message. Returns true when the row was failed.
   */
  _guardSavedFile(dl, filepath) {
    try {
      if (!dl || !filepath || !fs.existsSync(filepath)) return false;
      // Only extensions that must never be HTML. A text/csv/svg/xml file can
      // legitimately look like markup - flagging those would delete real data.
      const ext = extensionOfFilename(dl.filename || '') ||
        extensionOfFilename(path.basename(String(filepath)));
      if (!ext || !BINARY_EXTENSIONS.has(ext)) return false;
      const fd = fs.openSync(filepath, 'r');
      let head;
      try {
        const buf = Buffer.alloc(512);
        const read = fs.readSync(fd, buf, 0, 512, 0);
        head = buf.subarray(0, read);
      } finally {
        try { fs.closeSync(fd); } catch (e) { /* already closed */ }
      }
      if (!looksLikeHtmlHead(head)) return false;
      // Confirmed: a sign-in/consent page was saved under the file's name.
      try { fs.rmSync(filepath, { force: true }); } catch (e) { /* leave it */ }
      dl.status = 'error';
      dl.error = sessionExpiredMessage();
      dl.needsSession = true;
      this._persistDownloads(true);
      this.emit('download-error', { id: dl.id, error: dl.error });
      return true;
    } catch (e) { /* the guard must never break the completion path */ return false; }
  }
  _finishRow(dl) {
    try {
      if (!dl || !this.downloads.has(dl.id)) return;
      Promise.resolve()
        .then(() => this.probeMedia(dl))
        .then(() => this._ensureAudio(dl))
        .then(() => this._maybeAiSummarize(dl))
        .catch(() => {})
        // Archive extraction runs BEFORE the user's post-download command: an
        // antivirus hook should see the unpacked payload, not just the wrapper.
        .then(() => this._maybeAutoExtract(dl))
        .catch(() => {})
        .finally(() => this._runPostDownloadAction(dl));
    } catch (e) { /* never throw into the Electron main process */ }
  }

  /**
   * Archive auto-extract (v5.4.0). Unpacks a finished ZIP next to itself.
   *
   * Deliberate design choices:
   *  - OFF by default (`settings.autoExtract`) — silently writing many files is
   *    a side effect the user opts into.
   *  - The archive is only deleted when EVERY entry extracted and the user
   *    asked for deletion; a partial extraction keeps the source so nothing is
   *    lost to a single bad entry.
   *  - Any refusal (7z/rar/encrypted/zip-slip) becomes a short note on the row,
   *    never an error state: the download itself succeeded.
   *  - Fail-open, like every other post-completion step.
   */
  async _maybeAutoExtract(dl) {
    try {
      if (!dl || dl._extractDone) return;
      if (dl.status !== 'completed') return;
      if (!this.settings || !this.settings.autoExtract) return;
      if (!archiveExtract || !dl.filepath || !fs.existsSync(dl.filepath)) return;
      const ext = path.extname(dl.filepath).toLowerCase().replace('.', '');
      if (!ARCHIVE_EXTENSIONS.has(ext)) return;

      dl._extractDone = true;
      const res = await archiveExtract.extractArchive(dl.filepath);
      const live = this.downloads.get(dl.id) || dl;

      if (res.ok) {
        live.extractDir = res.destDir;
        live.extractCount = res.extracted.length;
        live.extractSkipped = res.skipped.length;
        live.extractNote = `${res.extracted.length} file${res.extracted.length === 1 ? '' : 's'} extracted` +
          (res.skipped.length ? `, ${res.skipped.length} skipped` : '');
        if (this.settings.autoExtractDelete && res.skipped.length === 0) {
          try {
            fs.unlinkSync(live.filepath);
            live.extractSourceRemoved = true;
          } catch (e) { /* the folder is the deliverable; keep the archive */ }
        }
      } else {
        live.extractNote = archiveExtractReason(res);
      }
      this._persistDownloads(true);
      this.emit('download-updated', { ...live });
    } catch (e) { /* never throw into the completion path */ }
  }

  /**
   * AI-era: if a subtitle/transcript sidecar sits next to the finished media,
   * summarize it into `<name>.summary.txt` and store `aiSummary` on the row.
   * Fail-open. Skipped when AI is off or `aiSummarize === false`.
   */
  async _maybeAiSummarize(dl) {
    try {
      if (!dl || dl._summaryDone || !this._aiReady()) return;
      if (this.settings.aiSummarize === false) return;
      if (!dl.filepath || !fs.existsSync(dl.filepath)) return;
      dl._summaryDone = true;
      const dir = path.dirname(dl.filepath);
      const stem = path.basename(dl.filepath, path.extname(dl.filepath));
      let text = '';
      for (const ext of ['.srt', '.vtt', '.json3', '.txt']) {
        const p = path.join(dir, stem + ext);
        try {
          if (fs.existsSync(p)) {
            const raw = fs.readFileSync(p, 'utf8');
            text = raw
              .replace(/^WEBVTT.*$/gim, '')
              .replace(/^\d+$/gm, '')
              .replace(/-->/g, ' ')
              .replace(/\s+/g, ' ')
              .trim();
            if (text.length > 40) break;
          }
        } catch (e) {}
      }
      if (text.length < 40) return;
      const summary = await this.aiService.summarize(text, { title: dl.filename });
      if (!summary) return;
      const live = this.downloads.get(dl.id) || dl;
      live.aiSummary = summary;
      const out = path.join(dir, stem + '.summary.txt');
      try { fs.writeFileSync(out, summary + '\n', 'utf8'); live.summaryPath = out; } catch (e) {}
      this._persistDownloads(true);
      this.emit('download-updated', live);
    } catch (e) { /* fail-open */ }
  }

  /**
   * Post-download action (v4.8.0): run a user-configured command on the
   * finished file — the IDM/AntDM antivirus-hook pattern. Typical AV line:
   *   "C:\Program Files\Windows Defender\MpCmdRun.exe" -Scan -ScanType 3 -File "{file}"
   * Runs once per row (after the audio-mux step so the FINAL file is what
   * gets scanned). The command runs detached from the completion path: its
   * result is logged on the row (postDownloadResult), never thrown.
   */
  _runPostDownloadAction(dl) {
    try {
      if (!dl || dl.status !== 'completed' || dl._postActionDone) return;
      const cmd = String(this.settings.postDownloadCmd || '').trim();
      if (!cmd) return;
      if (!dl.filepath || !fs.existsSync(dl.filepath)) return;
      dl._postActionDone = true;
      const { spawn } = require('child_process');
      // Shell-free spawn: the command line is tokenized here and the file
      // path becomes ONE argv entry. The old `{file}` string-substitution
      // into a shell:true command let a server-controlled filename
      // (Content-Disposition "x & calc.exe &.mp4") inject arbitrary commands.
      const argv = splitCommandLine(cmd);
      if (!argv.length) return;
      const exe = argv[0];
      // A completed file can carry ANY name the server chose (Content-
      // Disposition). Handing it to a shell or script interpreter would run
      // attacker-chosen code — spawn("cmd.exe", ["…\\evil.bat"]) executes
      // the batch file. The hook exists for direct tools (an antivirus
      // scanner); interpreters are refused outright.
      if (isInterpreterExe(exe)) {
        dl.postDownloadResult = interpreterRefusalReason(exe);
        this._persistDownloads(true);
        return;
      }
      const args = argv.slice(1).map(a => a.split('{file}').join(dl.filepath));
      if (!cmd.includes('{file}')) args.push(dl.filepath);
      const timeoutSec = Math.max(10, Number(this.settings.postDownloadCmdTimeoutSec) || 120);
      let child;
      try {
        child = spawn(exe, args, { shell: false, windowsHide: true, stdio: 'ignore' });
      } catch (e) {
        dl.postDownloadResult = 'Command failed to start: ' + e.message;
        return;
      }
      const timer = setTimeout(() => {
        try { child.kill(); } catch (e) {}
      }, timeoutSec * 1000);
      child.on('error', (e) => {
        clearTimeout(timer);
        dl.postDownloadResult = 'Command error: ' + e.message;
        this._persistDownloads(true);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        dl.postDownloadResult = code === 0 ? 'ok' : 'exit code ' + code;
        this._persistDownloads(true);
      });
    } catch (e) { /* never throw into the completion path */ }
  }

  /** Manual refresh (row menu / re-check): re-prove geometry and audio. */
  refreshDownload(id) {
    const dl = this.downloads.get(id);
    if (!dl) return null;
    this._finishRow(dl);
    return dl;
  }

  /**
   * A video-only file with a paired audio track (Facebook split-AV) gets the
   * audio muxed in. If no pair is attached but the file is silent on a
   * Facebook/Instagram page, try to recover audioUrl from the page first.
   */
  async _ensureAudio(dl) {
    try {
      if (!dl || dl._muxDone) return false;
      if (!dl.media) {
        try { await this.probeMedia(dl); } catch (e) {}
      }
      if (dl.media && dl.media.hasAudio) {
        dl._muxDone = true;
        return false;
      }
      if (!dl.audioUrl) {
        const recovered = await this._recoverFacebookAudioUrl(dl);
        if (recovered) dl.audioUrl = recovered;
      }
      if (!dl.audioUrl) {
        if (dl.media && dl.media.hasVideo && !dl.media.hasAudio) dl.audioMissing = true;
        return false;
      }
      return await this._muxFacebookAudio(dl);
    } catch (e) {
      return false;
    }
  }

  /**
   * Silent Facebook download with no audioUrl: re-resolve the watch page and
   * pick a paired audio track (yt-dlp documents playable_url/DASH pairing).
   */
  async _recoverFacebookAudioUrl(download) {
    try {
      const pageUrl = (download.meta && (download.meta.pageUrl || download.meta.url)) || '';
      if (!pageUrl || !/facebook\.com|fb\.watch|instagram\.com/i.test(String(pageUrl))) return null;
      if (download._audioRecoverTried) return null;
      download._audioRecoverTried = true;
      let facebookResolver;
      try { facebookResolver = require('./facebook-resolver'); } catch (e) { return null; }
      if (!facebookResolver || typeof facebookResolver.resolveFacebookVideos !== 'function') return null;
      if (!facebookResolver.isFacebookUrl(pageUrl)) return null;
      const r = await facebookResolver.resolveFacebookVideos(pageUrl, {
        cookies: download.cookies || null,
        userAgent: (typeof facebookMediaHeaders === 'function'
          ? facebookMediaHeaders(pageUrl)['User-Agent']
          : null) || 'facebookexternalhit/1.1',
      });
      const videos = (r && r.videos) || [];
      const withAudio = videos.filter(v => v && v.audioUrl && /^https?:/i.test(v.audioUrl));
      if (!withAudio.length) return null;
      if (withAudio.length === 1) return withAudio[0].audioUrl;
      // Several qualities re-resolved: return the audio that belongs to THIS
      // download, not just the first row's. A wrong-video audio track would
      // mux foreign sound (or fail); fail-open keeps first-found only when
      // nothing matches.
      try {
        const targetNorm = normalizeMediaUrl(download.url);
        if (targetNorm) {
          const exact = withAudio.find(v => v.url && normalizeMediaUrl(v.url) === targetNorm);
          if (exact) return exact.audioUrl;
        }
      } catch (e) { /* fall through to family matching */ }
      try {
        const vidOf = (u) => facebookResolver.videoIdFromFbUrl(u);
        const dirOf = (u) => {
          try { return new URL(String(u)).pathname.replace(/\/[^/]+$/, ''); }
          catch (e) { return null; }
        };
        const vid = vidOf(download.url);
        const dir = dirOf(download.url);
        if (vid) {
          const m = withAudio.find(v => vidOf(v.url) === vid || (v.audioUrl && vidOf(v.audioUrl) === vid));
          if (m) return m.audioUrl;
        }
        if (dir) {
          const m = withAudio.find(v => dirOf(v.url) === dir);
          if (m) return m.audioUrl;
        }
      } catch (e) { /* fall through to first-found */ }
      return withAudio[0].audioUrl;
    } catch (e) {
      return null;
    }
  }

  /**
   * Split-AV mux. Facebook CDN MUST be fetched with facebookexternalhit/1.1
   * (yt-dlp: browser UA is rate-limited). Stream-copy first, AAC re-encode
   * fallback for fragmented MP4 pairs.
   */
  async _muxFacebookAudio(download) {
    if (!download || !download.audioUrl) return false;
    if (!ffmpegAvailable()) {
      download.audioMissing = true;
      download.muxNote = 'FFmpeg is unavailable, so the separate audio track could not be merged in. The video-only file was kept exactly as downloaded.';
      download._muxDone = true;
      this.emit('download-updated', { ...download });
      return false;
    }
    const videoPath = download.filepath;
    const audioPath = videoPath + '.audio.part';
    const muxedPath = videoPath + '.muxed.mp4';
    const backupPath = videoPath + '.video.bak';
    let backedUp = false;
    try {
      if (!fs.existsSync(videoPath)) { download._muxDone = true; return false; }
      // Always pin facebookexternalhit on FB CDN — never replay browser UA.
      const reqHeaders = facebookMediaHeaders(download.audioUrl, {
        ...(download.headers || {}),
      });
      if (!Object.keys(reqHeaders).some(k => k.toLowerCase() === 'referer') && download.meta && download.meta.pageUrl) {
        reqHeaders.Referer = download.meta.pageUrl;
      }
      if (download.cookies && !reqHeaders.Cookie) reqHeaders.Cookie = download.cookies;
      // The audio URL is page/extension-supplied: a forged or redirected
      // audioUrl on a different registrable domain must not receive the
      // row's session credentials or the page's Referer.
      try {
        const anchor = new URL((download.meta && download.meta.pageUrl) || download.url || '').hostname;
        const audioHost = new URL(download.audioUrl).hostname;
        if (!isSameRegistrableDomain(anchor, audioHost)) {
          delete reqHeaders.Cookie;
          delete reqHeaders.Referer;
        }
      } catch (e) {
        delete reqHeaders.Cookie;
        delete reqHeaders.Referer;
      }
      const prevStatus = download.status;
      download.status = 'muxing';
      this.emit('download-updated', { ...download });
      const resp = await fetch(download.audioUrl, { headers: reqHeaders });
      if (!resp.ok) throw new Error('audio fetch ' + resp.status);
      const buf = Buffer.from(await resp.arrayBuffer());
      if (!buf.length) throw new Error('empty audio track');
      fs.writeFileSync(audioPath, buf);
      await muxAudioVideo(videoPath, audioPath, muxedPath);
      let muxedSize = 0;
      try { muxedSize = fs.statSync(muxedPath).size; } catch (e) { muxedSize = 0; }
      if (!muxedSize) throw new Error('mux produced an empty file');

      fs.renameSync(videoPath, backupPath);
      backedUp = true;
      try {
        fs.renameSync(muxedPath, videoPath);
      } catch (e) {
        try { if (fs.existsSync(videoPath)) fs.unlinkSync(videoPath); } catch (err) {}
        fs.renameSync(muxedPath, videoPath);
      }
      try { fs.unlinkSync(backupPath); } catch (e) {}
      backedUp = false;
      try { fs.unlinkSync(audioPath); } catch (e) {}
      download.status = prevStatus === 'completed' ? 'completed' : prevStatus;
      download.muxed = true;
      download._muxDone = true;
      delete download.muxNote;
      await this.probeMedia(download);
      if (download.media && download.media.hasVideo && !download.media.hasAudio) {
        download.audioMissing = true;
        download.muxNote = 'Audio merge finished but the file still reports no audio track. Facebook may be serving a protected stream — try the page URL again while logged in.';
      }
      this._persistDownloads(true);
      this.emit('download-updated', { ...download });
      return true;
    } catch (e) {
      try { if (fs.existsSync(muxedPath)) fs.unlinkSync(muxedPath); } catch (err) {}
      try { if (fs.existsSync(audioPath)) fs.unlinkSync(audioPath); } catch (err) {}
      if (backedUp) {
        try {
          if (fs.existsSync(backupPath)) {
            try { fs.renameSync(backupPath, videoPath); }
            catch (err) {
              try { if (fs.existsSync(videoPath)) fs.unlinkSync(videoPath); } catch (err2) {}
              fs.renameSync(backupPath, videoPath);
            }
          }
        } catch (err) {}
      }
      if (download.status === 'muxing') {
        download.status = 'completed';
        download.audioMissing = true;
        download.muxNote = 'The separate audio track could not be merged in, so the video-only file was kept as downloaded.';
      }
      // Allow one later retry (e.g. after audio recovery or re-scan).
      download._muxDone = false;
      this._persistDownloads(true);
      this.emit('download-updated', { ...download });
      return false;
    }
  }

  /**
   * Re-prove rows restored from disk that never got a probe (older saves, or
   * a crash between completion and the probe). Bounded and staggered: a
   * library of 500 completed videos must not turn startup into 500 file reads.
   *
   * Persists ONCE at the end of the pass — never per row.
   */
  _probeRestoredRows(limit = 20) {
    try {
      if (!mediaProbe || typeof mediaProbe.probeFile !== 'function') return;
      const rows = [];
      for (const d of this.downloads.values()) {
        if (d && d.status === 'completed' && d.filepath && !d.media) rows.push(d);
        if (rows.length >= limit) break;
      }
      if (!rows.length) return;
      let left = rows.length;
      rows.forEach((d, i) => {
        setTimeout(() => {
          Promise.resolve(this.probeMedia(d)).catch(() => {}).then(() => {
            left -= 1;
            if (left <= 0) this._persistDownloads(true);
          });
        }, i * 150);
      });
    } catch (e) { /* never let housekeeping break startup */ }
  }

  /**
   * YouTube download through the yt-dlp engine (extract → download → merge).
   *
   * A watch URL is a page; the real media are signed DASH URLs that expire in
   * minutes, and above ~720p picture and sound are SEPARATE tracks — so the
   * native segment engine would either 403 on a stale URL or save a silent
   * file. yt-dlp resolves and merges in one process instead.
   *
   * The one exception is a fresh PROGRESSIVE (single-file) URL: it is a real
   * file URL, so AiDM keeps it — multi-segment, resumable, speed-limited.
   *
   * @returns {Promise<boolean>} true when this method has taken over the row
   *          (the caller must return); false to continue with the normal engine.
   */
  /**
   * Gallery rows (v5.9.0) run entirely in the gallery-dl engine — an external
   * subprocess (GPL-2.0, unmodified; the same legal pattern as yt-dlp) with
   * site-specific extractors for ~250 image/gallery sites. Progress is
   * file-count based (a gallery is N unknown files), pause = tree-kill, and
   * resume = re-run with the same --download-archive so only the missing
   * files are fetched.
   */
  async _startGalleryDownload(download) {
    const fail = (message, code) => {
      download.status = 'error';
      download.error = message;
      download.errorCode = code || 'gallery';
      this._persistDownloads(true);
      this._processQueue();
      this.emit('download-error', { id: download.id, error: message });
    };

    const runner = await gallerydl.detectRunner();
    if (!runner) {
      fail(gallerydl.galleryDlMissingMessage(), 'missing');
      return;
    }

    // Bound how many gallery-dl processes run at once (same shape as the
    // yt-dlp cap): each is a full extraction session against one site.
    const cap = Math.max(1, Number(this.settings.galleryMaxConcurrent) || 2);
    if ((this._galleryActive || 0) >= cap) {
      if (!this.queue.includes(download.id)) this.queue.push(download.id);
      download.status = 'queued';
      this.emit('download-updated', { ...download });
      return; // the queue restarts this row when a slot frees
    }

    const dir = download.savePath || (this.settings && this.settings.defaultSavePath) || process.cwd();
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch (e) { /* the run below fails with the real error */ }

    // One archive per gallery URL: gallery-dl's resume/dedupe record. The
    // SAME file on every run is what makes pause→resume only fetch files
    // that are not already on disk.
    let archive = null;
    try {
      const hash = require('crypto').createHash('sha1').update(String(download.url)).digest('hex').slice(0, 16);
      archive = path.join(dir, '.aidm-gallery-' + hash + '.archive.txt');
    } catch (e) { /* dedupe is best-effort */ }

    // Row cookies (extension capture) ride along as a Netscape file — gallery
    // sites are exactly the ones behind logins. Deleted after the run.
    const cookieFiles = [];
    let tempCookie = null;
    if (download.cookies) {
      tempCookie = ytdlp.writeCookieFile(download.url, download.cookies);
      if (tempCookie) cookieFiles.push(tempCookie);
    }

    download.status = 'downloading';
    download.error = null;
    download.multiFile = true;   // a gallery is a folder of files, never media-probed
    download.protocol = 'gallery';
    this._galleryActive = (this._galleryActive || 0) + 1;
    this.emit('download-updated', { ...download });

    try {
      const res = await gallerydl.runGalleryDl({
        runner,
        url: download.url,
        destDir: dir,
        archivePath: archive,
        cookieFiles,
        cookiesFromBrowser: String(this.settings.galleryCookiesFromBrowser || '').trim() || null,
        proxy: (this.settings.proxyUrl || '').trim() || null,
        timeoutMs: 4 * 60 * 60 * 1000,
        shouldAbort: () => !this.downloads.has(download.id) ||
          download._cancelRequested ||
          download.status === 'paused',
        onProgress: (p) => {
          download.downloaded = p.filesDone;
          download.totalSize = 0;      // N unknown files: indeterminate by design
          download.percent = null;
          download.speed = 0;
          download.eta = null;
          download.lastGalleryFile = p.lastFile || null;
          // Persist on the same 5s cadence as yt-dlp rows so a crash leaves
          // an honest count instead of a misleading 0.
          const now = Date.now();
          if (now - (this._lastGalleryProgressPersist || 0) > 5000) {
            this._lastGalleryProgressPersist = now;
            this._persistDownloads(true);
          }
          this.emit('download-progress', {
            id: download.id, downloaded: p.filesDone, totalSize: 0, speed: 0, percent: null, eta: null,
          });
        },
      });

      download.status = 'completed';
      download.completedAt = Date.now();
      download.duration = null;
      download.downloaded = res.filesDone;
      download.totalFiles = res.filesDone;
      download.totalSize = 0;
      download.percent = 100;
      download.speed = 0;
      download.eta = null;
      if (res.lastFile) {
        download.filepath = res.lastFile;
        download.filename = path.basename(res.lastFile);
      }
      if (res.warning) download.warning = res.warning; // partial: some files failed
      this._persistDownloads(true);
      this._processQueue();
      this.emit('download-complete', { id: download.id, totalSize: 0, duration: null, gallery: true, files: res.filesDone });
      try { this._finishRow(download); } catch (e) { /* never fail the row */ }
      try { this._purgeFinished(); } catch (e) { /* hygiene must never throw */ }
    } catch (e) {
      if ((e && e.code) === 'aborted') {
        // Stopped on purpose (pause/cancel/remove). The row already belongs
        // to that handler; keep the honest file count for the resume view.
        if (this.downloads.has(download.id) && !download._cancelRequested && download.status !== 'paused') {
          download.status = 'paused';
          this._persistDownloads(true);
          this.emit('download-paused', { id: download.id });
        }
        return;
      }
      fail((e && e.message) || 'The gallery download failed.', (e && e.code) || 'gallery');
    } finally {
      if (tempCookie) ytdlp.deleteCookieFile(tempCookie);
      this._galleryActive = Math.max(0, (this._galleryActive || 0) - 1);
      this._processQueue();
    }
  }

  /** Course rows (v5.9.0, Udemy): yt-dlp's extractor with playlists allowed. */
  async _startCourseDownload(download) {
    await this._startYoutubeDownload(download, { force: true, course: true });
  }

  async _startYoutubeDownload(download, { force = false, dashOnly = false, course = false } = {}) {
    if (dashOnly || course) force = true;
    const choice = download.ytFormat || null;
    if (!force && youtubeResolver.isChoiceFresh(choice)) return false;

    // Bound how many yt-dlp processes run at once. Each one is a full
    // extract + download + (FFmpeg) merge — without a cap, a burst of YouTube
    // rows would spawn as many children as the queue allows.
    const cap = Math.max(1, Number(this.settings.youtubeMaxConcurrent) || 2);
    if ((this._ytActive || 0) >= cap) {
      if (!this.queue.includes(download.id)) this.queue.push(download.id);
      download.status = 'queued';
      this.emit('download-updated', { ...download });
      return true; // taken over — the queue restarts it when a slot frees
    }

    const pageUrl = download.ytUrl || (download.meta && download.meta.ytUrl) || download.url;
    const dir = path.dirname(download.filepath);
    const stem = path.basename(download.filepath, path.extname(download.filepath));
    // yt-dlp owns the container extension until the merge is done, so let it
    // write "<stem>.yt%(ext)s" and rename to the real filename afterwards.
    // A COURSE row is multi-lecture: one folder per course, zero-padded index
    // so lecture files sort in curriculum order.
    const template = course
      ? path.join(dir, '%(playlist_title|Course)s', '%(playlist_index|0)03d - %(title)s.%(ext)s')
      : path.join(dir, stem + '.yt%(ext)s');

    const fail = (message, code, logFile) => {
      download.status = 'error';
      download.error = message;
      download.ytErrorCode = code || 'extract';
      // Only set (or clear) the log path for failures that actually produced
      // one, so a row never points at another job's log.
      if (logFile) download.ytLogPath = logFile;
      else delete download.ytLogPath;
      this._persistDownloads(true);
      this._processQueue();
      this.emit('download-error', { id: download.id, error: message });
    };

    if (!fs.existsSync(dir)) {
      try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { /* handled below */ }
    }

    if (!(await ytdlp.detectRunner())) {
      if (dashOnly) throw new Error(ytdlp.ytdlpMissingMessage());
      fail(ytdlp.ytdlpMissingMessage(), 'missing');
      return true;
    }

    // Redacted diagnostic log for this job (opened from the row on failure).
    let logPath = null;
    try {
      const logDir = youtubeLogDir();
      fs.mkdirSync(logDir, { recursive: true });
      pruneYoutubeLogs(logDir);
      logPath = path.join(logDir, download.id + '.log');
    } catch (e) { logPath = null; }

    download.status = 'downloading';
    download.error = null;
    this._ytActive = (this._ytActive || 0) + 1;
    this.emit('download-updated', { ...download });

    // Session material for this job: the row's captured cookies (extension)
    // first, then the Settings fallbacks. Kept as one bundle so the
    // session-suspect retry below can drop ALL of it in a single move.
    const session = {
      cookies: download.cookies || (download.meta && download.meta.cookies) || null,
      cookiesFromBrowser: String(this.settings.youtubeCookiesFromBrowser || '').trim() || null,
      cookieFile: ytdlp.resolveUserCookieFile(this.settings.youtubeCookiesFile),
    };
    const hadSession = !!(session.cookies || session.cookiesFromBrowser || session.cookieFile);

    const runYt = (withSession) => ytdlp.download({
      url: pageUrl,
      formatSpec: (dashOnly || course) ? 'best' : youtubeResolver.buildFormatSpec(choice),
      outputTemplate: template,
      // Course rows download whole curricula: --no-playlist is replaced by
      // --yes-playlist inside yt-dlp.download when this is set.
      allowPlaylist: course,
      // Flags the CHOICE itself needs (an MP3 pick re-encodes) plus the
      // user's subtitle preference. Subtitles are opt-in, so this is
      // normally an empty list and changes nothing about the normal path.
      // A course has no quality choice — the user's subtitle preference
      // still applies to lectures.
      extraArgs: course ? [
        ...ytdlp.buildSubtitleArgs({
          langs: String(this.settings.youtubeSubtitleLangs || '').trim(),
          auto: this.settings.youtubeSubtitleAuto !== false,
          embed: this.settings.youtubeSubtitleEmbed === true,
        }),
      ] : dashOnly ? [] : [
        ...youtubeResolver.buildExtraArgs(choice),
        ...ytdlp.buildSubtitleArgs({
          langs: String(this.settings.youtubeSubtitleLangs || '').trim(),
          auto: this.settings.youtubeSubtitleAuto !== false,
          embed: this.settings.youtubeSubtitleEmbed === true,
        }),
      ],
      limitRate: Number(this.engine && this.engine.globalSpeedLimit) || 0,
      logPath,
      // yt-dlp is a CHILD PROCESS and does not inherit the browser session.
      // Forward the cookies this row already carries (captured by the
      // extension) plus the page URL as Referer, so a logged-in user's own
      // private / members-only / age-confirmed video actually downloads
      // instead of failing with "Sign in to confirm you're not a bot".
      cookies: withSession ? session.cookies : null,
      referer: (download.meta && download.meta.pageUrl) || null,
      cookiesFromBrowser: withSession ? session.cookiesFromBrowser : null,
      // The user's exported cookies.txt (Settings › YouTube) is the fallback
      // when the extension captured no session for this row. Chromium's
      // app-bound encryption defeats --cookies-from-browser on many
      // machines, so this file is the reliable path. Verified to exist at
      // use time — a stale setting must never break every download.
      cookieFile: withSession ? session.cookieFile : null,
      // YouTube's JS challenge / PO-token step needs an external JS runtime;
      // without one yt-dlp silently degrades ("some formats may be missing").
      // Empty setting = auto-detect. Same for the extractor's own knobs.
      jsRuntimePath: String(this.settings.youtubeJsRuntime || '').trim() || null,
      extractorArgs: String(this.settings.youtubeExtractorArgs || '').trim() || null,
      // With video+audio the per-track total is only half the job; the
      // resolver's combined size makes the percentage honest. A course has
      // no honest total until yt-dlp lists the curriculum — stay indeterminate.
      expectedBytes: course ? 0 : ((choice && choice.size) || download.totalSize || 0),
      timeoutMs: Math.max(5, Number(this.settings.youtubeTimeoutMinutes) || 30) * 60 * 1000,
      shouldAbort: () => !this.downloads.has(download.id) ||
        download._cancelRequested ||
        download.status === 'paused',
      onProgress: (p) => {
        download.downloaded = p.downloaded;
        download.totalSize = p.total || download.totalSize;
        download.speed = p.speed;
        download.percent = p.percent;
        download.eta = (p.eta != null ? p.eta : null);
        this._noteSpeed?.(download.id, p.speed);
        // Persist at most every 5s (same cadence as the engine path) so a
        // crash mid-download leaves a row with real bytes written instead of
        // a misleading 0 — yt-dlp's --continue then resumes the .part file.
        const now = Date.now();
        if (now - (this._lastYtProgressPersist || 0) > 5000) {
          this._lastYtProgressPersist = now;
          this._persistDownloads(true);
        }
        this.emit('download-progress', {
          id: download.id,
          downloaded: p.downloaded,
          totalSize: download.totalSize,
          speed: p.speed,
          percent: p.percent,
          eta: download.eta,
        });
      },
    });

    try {
      try {
        await runYt(true);
      } catch (firstError) {
        // A STALE captured session makes YouTube answer with errors that look
        // exactly like a broken engine or an inaccessible video — the same
        // video downloads fine without any session (see SESSION_SUSPECT_CODES
        // in yt-dlp.js). When the first attempt ran WITH session material and
        // failed with one of those codes, retry once with all of it dropped.
        // A genuinely private / age-restricted video fails the retry with the
        // same code, which the outer catch then reports honestly.
        const firstCode = (firstError && firstError.code) || 'extract';
        if (!hadSession || !ytdlp.SESSION_SUSPECT_CODES.has(firstCode)) throw firstError;
        await runYt(false);
      }

      // A course completes as its course FOLDER (one subfolder per course,
      // one file per lecture) — there is no single produced file to find,
      // rename or media-probe. multiFile keeps _finishRow honest.
      if (course) {
        download.multiFile = true;
        download.filepath = dir;
        download.filename = path.basename(download.filepath);
        download.downloaded = 0;   // unknown aggregate bytes; folder is the deliverable
        download.totalSize = 0;
        download.percent = 100;
        download.speed = 0;
        download.eta = null;
        download.sizeEstimated = false;
        download.status = 'completed';
        download.completedAt = Date.now();
        this._persistDownloads(true);
        this._processQueue();
        this.emit('download-complete', { id: download.id, totalSize: 0, duration: null });
        try { this._finishRow(download); } catch (e) { /* never fail the row */ }
        try { this._purgeFinished(); } catch (e) { /* hygiene must never throw */ }
        return true;
      }

      const produced = findProducedFile(dir, stem);
      if (!produced) {
        throw Object.assign(new Error('The download finished but no output file was found.'), { code: 'no-output' });
      }

      // yt-dlp chooses the container (m4a for an audio row; webm/mkv if a
      // merge had to fall back). Keep the chosen NAME but never lie about the
      // container — a .mp4 name on an m4a/mkv file breaks players, thumbnailers
      // and the category the row is filed under.
      // The template is "<stem>.yt%(ext)s", so everything after the ".yt"
      // marker is the container ("mkv", "m4a", or "mp4.mp4" when a merge
      // appended the merged extension — the last component is the real one).
      let finalPath = download.filepath;
      const marker = stem + '.yt';
      const base = path.basename(produced);
      if (base.startsWith(marker)) {
        const rest = base.slice(marker.length).split('.').filter(Boolean).pop();
        if (rest && /^[a-z0-9]{2,5}$/i.test(rest)) {
          const container = '.' + rest.toLowerCase();
          const rowExt = path.extname(finalPath);
          if (rowExt && container !== rowExt.toLowerCase()) {
            finalPath = finalPath.slice(0, finalPath.length - rowExt.length) + container;
          }
        }
      }

      try {
        if (path.resolve(produced) !== path.resolve(finalPath)) {
          if (fs.existsSync(finalPath)) finalPath = uniqueFilePath(finalPath);
          fs.renameSync(produced, finalPath);
        }
      } catch (e) {
        finalPath = produced;   // keep the file rather than losing the download
      }

      let size = 0;
      try { size = fs.statSync(finalPath).size; } catch (e) { /* stay 0 */ }

      // An empty file — or a tiny HTML/JSON/stub saved as media — is never a
      // finished download. Tiny *legitimate* binary media is rare under 512B;
      // anything that small that is not a real container is discarded.
      if (size === 0 || (size < 512 && !looksLikeMediaContainer(finalPath))) {
        try { if (fs.existsSync(finalPath)) fs.unlinkSync(finalPath); } catch (e) { /* best effort */ }
        fail('The download finished but the saved file is empty or incomplete, so it was not kept. Retry, or pick a different quality.', 'no-output', logPath);
        return true;
      }
      // A 400-byte "mp4" that is not a real container is still junk.
      if (size < 1024 && looksLikeErrorPage(finalPath)) {
        try { if (fs.existsSync(finalPath)) fs.unlinkSync(finalPath); } catch (e) { /* best effort */ }
        fail('The download finished but the saved file is empty or incomplete, so it was not kept. Retry, or pick a different quality.', 'no-output', logPath);
        return true;
      }

      download.filepath = finalPath;
      download.filename = path.basename(finalPath);
      download.downloaded = size;
      download.totalSize = size;
      download.percent = 100;
      download.speed = 0;
      download.eta = null;
      download.sizeEstimated = false;
      download.status = 'completed';
      download.completedAt = Date.now();
      this._persistDownloads(true);
      this._processQueue();
      this.emit('download-complete', { id: download.id, totalSize: size, duration: null });
      // Same post-completion truth as the native/HLS path: prove the real
      // geometry from the merged file (yt-dlp's own container, so the row's
      // guessed label is the least reliable of all).
      // Guarded: this method is also driven with a minimal context (tests).
      try { this._finishRow(download); } catch (e) { /* never fail the row */ }
      return true;
    } catch (e) {
      const code = (e && e.code) || 'extract';
      if (code === 'aborted') {
        // Paused or removed mid-flight. yt-dlp leaves a .part file, so a
        // resume continues instead of starting over.
        if (this.downloads.has(download.id) && !download._cancelRequested) {
          download.status = 'paused';
          this._persistDownloads(true);
          this.emit('download-paused', { id: download.id });
        }
        return true;
      }
      fail((e && e.message) || 'YouTube download failed.', code, e && e.logPath);
      return true;
    } finally {
      // Free the slot on every path — success, error, pause and cancel —
      // or a single failure would leak it and stall the queue forever.
      this._ytActive = Math.max(0, (this._ytActive || 0) - 1);
    }
  }

  async _startDownload(download) {
    try {
      download.status = 'connecting';

      // Torrent rows run entirely in the WebTorrent engine: no HTTP probe,
      // no URL hygiene beyond what addDownload already did. Progress/complete
      // arrive through the manager-shaped events wired in the constructor.
      if (download.isTorrent) {
        await this.torrent.start(download);
        return;
      }

      // YouTube rows never go through the generic probe: the URL is a signed
      // stream (or a watch page), so a HEAD/Range probe either proves nothing
      // or 403s from a different connection. yt-dlp re-extracts fresh URLs
      // itself on every start, which also makes a restart-able row possible.
      if (download.provider === 'youtube') {
        const handled = await this._startYoutubeDownload(download);
        if (handled) return;
      }

      // Gallery rows (v5.9.0) are PAGES, not files: a probe would just save
      // the site's HTML viewer. The gallery-dl engine owns them end to end.
      if (download.isGallery) {
        await this._startGalleryDownload(download);
        return;
      }

      // Course rows (v5.9.0) are curricula, not files: yt-dlp's extractor
      // walks every lecture with the user's own session.
      if (download.isCourse) {
        await this._startCourseDownload(download);
        return;
      }

      // Merge session cookies into request headers BEFORE the probe.
      // KVS /get_file/ and other authenticated CDNs return 403 without the
      // session cookie — probing without it produces a useless meta result
      // (size 0, no Range support) that then poisons the real download.
      const reqHeaders = { ...(download.headers || {}) };
      // Anti-hotlink CDNs (bigcdn.cc et al.) accept only the video page as
      // Referer. When the caller gave none (e.g. a hand-typed URL), replay the
      // known page URL instead of letting the engine fall back to the CDN's
      // own origin — a CDN-origin Referer is rejected outright.
      if (!Object.keys(reqHeaders).some(k => k.toLowerCase() === 'referer') &&
          download.meta && download.meta.pageUrl) {
        reqHeaders.Referer = download.meta.pageUrl;
      }
      if (download.cookies && !reqHeaders.Cookie) {
        reqHeaders.Cookie = download.cookies;
      }

      // Google Drive / Gmail-hosted files: the share URL is a viewer page, and
      // Drive's download endpoint moved to drive.usercontent.google.com behind
      // a `confirm=t` / `#download-form` interstitial. Without this the row
      // saved the HTML page as the PDF. Resolved here (not at add time) so
      // every entry point benefits and a restart re-resolves a stale token.
      try {
        // A restored row keeps the ORIGINAL share URL in meta so a restart
        // re-resolves instead of replaying an expired confirm token.
        const driveSource = googleDrive.isGoogleDriveUrl(download.url)
          ? download.url
          : (download.meta && googleDrive.isGoogleDriveUrl(download.meta.driveSourceUrl)
            ? download.meta.driveSourceUrl : null);
        if (driveSource) {
          download.meta = { ...(download.meta || {}), driveSourceUrl: driveSource };
          const resolved = await googleDrive.resolveGoogleDriveUrl(driveSource, {
            cookies: download.cookies || null,
            headers: reqHeaders,
          });
          download.url = resolved.url;
          // Drive's confirm token is issued per-request; a segmented Range
          // burst against it is refused. One connection, not resumable.
          download.singleConnection = true;
          download.resumable = false;
          // Drive's own name only fills a row the user did not personally
          // name: a dialog rename (`_userNamed`) is the final authority, and
          // this resolver runs after approval — an unconditional overwrite
          // here was reverting the typed name on every Drive/Gmail row.
          if (resolved.filename && !download._userNamed) {
            const clean = this._cleanFilename(resolved.filename);
            if (clean) {
              download.filename = clean;
              download.category = detectCategory(clean);
              download.filepath = path.join(download.savePath, clean);
            }
          }
          if (resolved.contentLength) {
            download.totalSize = resolved.contentLength;
            download.sizeEstimated = false;
          }
          download._driveResolved = true;
          this.emit('download-updated', { ...download });
        }
      } catch (e) {
        download.status = 'error';
        download.error = (e && e.message) || 'Could not resolve this Google Drive file.';
        this._persistDownloads(true);
        this.emit('download-error', { id: download.id, error: download.error });
        this._processQueue();
        return;
      }

      // A Metalink container names one or more concrete files and mirrors.
      // Expand it before the generic file probe so the row starts with a real
      // URL, size, checksum, and mirror list instead of saving XML as a file.
      if (!download._metalinkExpanded && isMetalinkSource(download.url, download._probe && download._probe.contentType)) {
        const expanded = await this._expandMetalink(download, reqHeaders);
        if (!expanded.ok) {
          if (expanded.error && !this._startAborted(download)) this._failRow(download, expanded.error);
          return;
        }
      }

      // Resolve the real file name/size from the server before touching disk.
      // Cached on the download so we don't probe twice.
      const meta = await this._resolveFilename(download, reqHeaders);
      // Cookies a redirect hop issued during probing (token/session issuers
      // on /get_file/-style flows): replay them for the real download when
      // the browser supplied nothing better.
      if (!reqHeaders.Cookie && meta && meta.responseCookies) {
        reqHeaders.Cookie = meta.responseCookies;
      }
      // The user may have cancelled/removed/paused the row while the probe was
      // in flight (it can take seconds) — don't start a ghost download.
      if (this._startAborted(download)) return;

      // Dead-link / access-denied / method-blocked guards already ran inside
      // `_resolveFilename` → `_enforceProbeGuards`. If that path failed the row
      // (or a late probe did), stop here instead of double-emitting.
      if (this._startAborted(download)) return;

      download.filepath = path.join(download.savePath, download.filename);

      // Ensure target directory exists
      const dir = path.dirname(download.filepath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

      // HLS streams (m3u8) are assembled segment-by-segment, not ranged.
      if (download.isDash) {
        // Route DASH through yt-dlp (same stack as YouTube): the native engine
        // cannot assemble .mpd adaptation sets. Fail only if yt-dlp is missing.
        try {
          await this._startYoutubeDownload(download, { dashOnly: true });
          return;
        } catch (dashErr) {
          download.status = 'error';
          download.error = dashErr && dashErr.message
            ? `DASH (.mpd) needs yt-dlp: ${dashErr.message}`
            : 'DASH (.mpd) streams require yt-dlp to be installed.';
          this.emit('download-error', { id: download.id, error: download.error });
          return;
        }
      }
      if (download.isHls) {
        // HLS opens its output with 'w' (no .part staging), so a re-download of
        // a finished recording would silently truncate the old file. A FRESH
        // start onto an existing final file retargets to "stream (1).ts" —
        // resumes keep their path (they own that file already).
        if (!(download._hlsResumeIndex > 0) && !(download.downloaded > 0) &&
            fs.existsSync(download.filepath)) {
          const renamed = uniqueFilePath(download.filepath);
          download.filename = path.basename(renamed);
          download.filepath = renamed;
        }
        // Live (no ENDLIST, e.g. Xtream/IPTV channels) records until stopped
        // or the user's cap elapses. VOD has no cap (0).
        download.maxSeconds = download.isLive ? ((this.settings.maxLiveMinutes || 180) * 60) : 0;
        // Persisted resume point for a restart: the engine's in-memory record
        // is gone after a restart, so feed the last flushed HLS state back in
        // from the row's saved progress (segProgress[0] = bytes written).
        // Without this the file was re-opened 'w' and every segment
        // re-downloaded from zero.
        const hlsProgress = Array.isArray(download._segProgress) ? (download._segProgress[0] || 0) : 0;
        await this.engine.startHlsDownload({
          id: download.id,
          url: download.url,
          filepath: download.filepath,
          headers: reqHeaders,
          expectedSize: download.totalSize || 0,
          variantUrl: download.hlsVariantUrl || null,
          maxSeconds: download.maxSeconds || 0,
          resumeIndex: download._hlsResumeIndex || 0,
          resumeBytes: download._hlsResumeBytes || (download.downloaded > 0 ? hlsProgress : 0),
        });
        return;
      }

      // Build per-segment resume offsets from the persisted progress so a
      // restart (or re-queue) continues from the last written byte instead of
      // re-downloading everything.
      // A non-resumable row (file hoster) is excluded on purpose: splicing new
      // bytes onto a stale part file is what produced corrupt downloads.
      const singleConnection = download.singleConnection === true;
      const resumable = download.resumable !== false;
      let resumeOffsets = null;
      let resumeSegments = null;
      // Unknown-size resources are excluded on purpose: the engine's
      // equal-slice offset math degenerates when the total is null, and a
      // non-resumable row (file hoster) must never splice new bytes onto a
      // stale part file — that is what produced corrupt downloads.
      if (resumable && download.downloaded > 0 && download.totalSize > 0) {
        const details = Array.isArray(download.segmentDetails) ? download.segmentDetails : null;
        if (details && details.length &&
            details.every(s => s && Number.isFinite(s.start) && Number.isFinite(s.end) && s.end >= s.start)) {
          // The engine's REAL segment map (adaptive splitting moves the
          // boundaries) — exact resume instead of assuming N equal slices.
          resumeSegments = details.map(s => ({ start: s.start, end: s.end, downloaded: s.downloaded || 0 }));
        } else if (Array.isArray(download._segProgress)) {
          resumeOffsets = {};
          download._segProgress.forEach((bytes, i) => { resumeOffsets[i] = bytes || 0; });
        }
      }

      const engineDl = await this.engine.startDownload({
        id: download.id,
        url: download.url,
        filepath: download.filepath,
        totalSegments: download.segments || this.settings.defaultSegments,
        headers: reqHeaders,
        meta: download._probe || meta,
        resumeOffsets,
        resumeSegments,
        mirrors: download.mirrors || [],
        checksum: download.checksum || null,
        pieces: download.pieces || null,
        // File hosters reject Range and corrupt parallel segments — one plain
        // connection, honestly marked non-resumable (team E's engine honours
        // both and always starts such a row clean).
        singleConnection,
        resumable,
        // Single-use-token rows must make exactly ONE request: skip the
        // engine's own Range probe so only the download's plain GET fires.
        skipProbe: download.skipProbe === true,
        // A name chosen in the location dialog (or by an explicit caller) is
        // final: the task must not retarget the file to the response's
        // Content-Disposition name at finalize time (test/dialog-rename.js).
        nameLocked: download._userNamed === true,
        speedLimit: download.speedLimit || 0,
        // "Combine networks": spread this download's connections across the
        // eligible physical NICs (Plexo). Gated off for one-connection rows
        // (nothing to spread). SpreadAuto=0 keeps the default route.
        ...(singleConnection ? {} : this._networkCombine()),
      });
      // Cancelled while the engine was doing its own probe: tear the engine
      // state (and any partial file) back down instead of leaving it running.
      if (this._startAborted(download)) this.engine.cancelDownload(download.id);
      else this.resyncScheduler();
    } catch (err) {
      download.status = 'error';
      // Map the engine's raw HTTP failures to friendly guidance: a 404/410
      // mid-stream is the same expired-CDN-link situation as a dead probe,
      // 401/403 means the request was blocked (see accessDeniedMessage), and
      // 501 rejects the request itself (see methodBlockedMessage).
      const httpDead = /HTTP (404|410|401|403|400|501)\b/.exec(err && err.message);
      if (httpDead) {
        const code = parseInt(httpDead[1], 10);
        download.error = (code === 401 || code === 403)
          ? accessDeniedMessage(code)
          : (code === 400 ? badRequestMessage()
            : (code === 501 ? methodBlockedMessage(code) : deadLinkMessage(code)));
      } else {
        download.error = err.message;
      }
      this.emit('download-error', { id: download.id, error: download.error });
      this._processQueue();
    }
  }

  pauseDownload(id) {
    const dl = this.downloads.get(id);
    if (dl && dl.isTorrent) {
      // Pausing keeps the swarm pieces on disk; resume reopens the torrent.
      if (this.torrent.pause(id)) {
        dl.status = 'paused';
        this._persistDownloads(true);
        this.emit('download-paused', { id });
      } else {
        // Not attached to the swarm yet (queued/connecting) — just freeze the row.
        this.queue = this.queue.filter(qid => qid !== id);
        dl.status = 'paused';
        this._persistDownloads(true);
        this.emit('download-paused', { id });
      }
      this._processQueue();
      return dl;
    }
    this.engine.pauseDownload(id);
    this.queue = this.queue.filter(qid => qid !== id);
    // The engine only knows downloads it already started. A 'connecting' or
    // 'queued' row has no engine state yet — engine.pauseDownload no-oped, so
    // flip the row here or it would silently start downloading anyway.
    //
    // A row with no engine state also runs OUTSIDE the engine: a yt-dlp child
    // (YouTube, a course, HLS, DASH) or a gallery-dl child. Their abort
    // watchers all key off `status === 'paused'`, so the row MUST flip here or
    // the child keeps downloading and the Pause button does nothing. Checking
    // `provider === 'youtube'` was too narrow — only YouTube rows carry that
    // provider, so gallery, course, HLS and DASH rows were unpausable.
    const noEngineState = !!dl && !this.engine.getDownload(id);
    if (noEngineState && (dl.status === 'connecting' || dl.status === 'queued' ||
        dl.status === 'downloading')) {
      dl.status = 'paused';
      this._persistDownloads(true);
      this.emit('download-paused', { id });
    }
    this._processQueue();
    return dl;
  }

  resumeDownload(id) {
    const dl = this.downloads.get(id);
    if (!dl) return null;

    if (dl.isTorrent) {
      const resumable = ['paused', 'error', 'queued-paused', 'queued'].includes(dl.status);
      if (!resumable) return dl;
      const activeCount = this._getActiveCount();
      if (activeCount < this.maxConcurrent) {
        // WebTorrent keeps the piece store on disk — re-adding the same
        // magnet resumes; client.add() dedupes an already-live torrent.
        dl.status = 'connecting';
        this._startDownload(dl);
      } else {
        this.queue.push(id);
        dl.status = 'queued';
      }
      this._processQueue();
      return dl;
    }

    // Accept 'downloading' status as resumable when the underlying engine task
    // is actually paused. This handles a race where a stale progress tick
    // (fired from the 500ms engine ticker right after pause) re-wrote
    // dl.status back to 'downloading' before the ticker stopped.
    const engineTask = this.engine.activeTasks?.get(id);
    const engineTaskPaused = engineTask && engineTask.state === 'paused';
    const resumable = ['paused', 'error', 'queued-paused'].includes(dl.status) || engineTaskPaused;
    if (!resumable) return dl;

    const activeCount = this._getActiveCount();
    if (activeCount < this.maxConcurrent) {
      if (this.engine.getDownload(id)) {
        this.engine.resumeDownload(id);
        dl.status = 'downloading';
      } else {
        // The engine has no state for this download (it was loaded from disk
        // after a restart, or it never got past probing). engine.resumeDownload
        // would silently no-op while the row claimed "Downloading" forever —
        // start it properly instead; _startDownload continues from the
        // persisted per-segment byte offsets.
        this._startDownload(dl);
      }
    } else {
      this.queue.push(id);
      dl.status = 'queued';
    }
    this._processQueue();
    return dl;
  }

  cancelDownload(id) {
    const dl = this.downloads.get(id);
    // Tell any in-flight _startDownload (probing phase) to stand down.
    if (dl) dl._cancelRequested = true;
    if (dl && dl.isTorrent) {
      // Mirror the HTTP engine's guard (download-engine.js → cancelDownload):
      // a COMPLETED row keeps its files, an in-flight one discards its
      // partial data. Cancel used to keep the swarm's chunk store
      // unconditionally — the bytes stayed on disk while the row vanished,
      // leaving an invisible orphan with nothing in the list to manage it.
      const isCompleted = dl.status === 'completed';
      this.torrent.remove(id, { deleteFiles: !isCompleted });
    }
    this.engine.cancelDownload(id);
    this.queue = this.queue.filter(qid => qid !== id);
    this.downloads.delete(id);
    this._persistDownloads(true);
    this._processQueue();
    this.emit('download-removed', { id });
    return true;
  }

  /**
   * Take a row off the list.
   *
   * `opts.keepFiles` keeps the bytes on disk. The app's own remove button
   * deletes a torrent's payload (that is what the user asked for), but the
   * MCP bridge always passes keepFiles: an assistant may take a row off the
   * list, never delete what it downloaded.
   * @param {string} id
   * @param {{ keepFiles?: boolean }} [opts]
   */
  removeDownload(id, opts = {}) {
    const dl = this.downloads.get(id);
    if (!dl) return false;
    dl._cancelRequested = true;
    if (dl.isTorrent) this.torrent.remove(id, { deleteFiles: opts.keepFiles !== true });
    // Cancel unconditionally (a no-op when the engine isn't running it): a
    // 'connecting' download used to survive removal and start anyway,
    // writing a file for a row that no longer exists.
    this.engine.cancelDownload(id);
    this.queue = this.queue.filter(qid => qid !== id);
    this.downloads.delete(id);
    this._persistDownloads(true);
    this._processQueue();
    this.emit('download-removed', { id });
    return true;
  }

  getAllDownloads() {
    return Array.from(this.downloads.values());
  }

  /**
   * IPC-safe view of a row. Rows carry live scratch fields — `_probePromise`
   * is a real Promise, which structured clone can never serialize, so any
   * IPC payload touching a probed row failed with "An object could not be
   * cloned" (intermittent "Download failed" toasts on add; a permanently
   * broken list refresh after F5/window reload mid-session). Session
   * cookies are scrubbed exactly like the persisted state; the live row
   * itself is never modified.
   */
  rowForIpc(d) {
    if (!d || typeof d !== 'object') return d;
    const { cookies, headers, meta, _probe, _normUrl, _nameResolved, _customPath, _speedSamples, _probePromise, _probePromiseUrl, ...rest } = d;
    return sanitizeDownloadPayload({
      ...rest,
      headers: headers || null,
      meta: meta || null,
    });
  }

  /**
   * Credential scoping for machine-added targets (metalink mirrors, sibling
   * rows). Cookies captured for one host must not ride along to a target on
   * a different registrable domain — those URLs are remote-controlled
   * content, and the credentials belong to the site the user was on.
   */
  _scopedCookies(cookies, originUrl, targetUrl) {
    if (!cookies) return null;
    try {
      const a = new URL(String(originUrl)).hostname;
      const b = new URL(String(targetUrl)).hostname;
      return isSameRegistrableDomain(a, b) ? cookies : null;
    } catch (e) {
      return null;
    }
  }

  getSettings() {
    return { ...this.settings };
  }

  saveSettings(newSettings) {
    if (!newSettings || typeof newSettings !== 'object' || Array.isArray(newSettings)) {
      newSettings = {};
    }
    // Deep-merge the nested maps: a settings dialog that leaves a file-hoster
    // password blank must not wipe the saved one, and a newer hoster added by
    // a later version must survive an older settings payload.
    const merged = { ...this.settings, ...newSettings };
    if (newSettings && typeof newSettings.categoryPaths === 'object' && newSettings.categoryPaths) {
      merged.categoryPaths = { ...(this.settings.categoryPaths || {}), ...newSettings.categoryPaths };
    }
    if (newSettings && typeof newSettings.fileHosts === 'object' && newSettings.fileHosts) {
      const nextHosts = { ...(this.settings.fileHosts || {}), ...newSettings.fileHosts };
      for (const [host, cfg] of Object.entries(nextHosts)) {
        if (cfg && typeof cfg === 'object') {
          nextHosts[host] = { ...((this.settings.fileHosts || {})[host] || {}), ...cfg };
        }
      }
      merged.fileHosts = nextHosts;
    }
    this.settings = merged;
    this.maxConcurrent = this.settings.maxConcurrentDownloads;
    // Propagate speed limit to the engine (bytes/sec; 0 = unlimited)
    this.engine.setSpeedLimit(this.settings.speedLimit || 0);
    // …and to the torrent client. Must NOT re-create the engine here —
    // saveSettings runs mid-session and would orphan every live torrent.
    if (this.torrent) this.torrent.setSpeedLimit(this.settings.speedLimit || 0);
    this.engine.setHlsConcurrency(this.settings.hlsConcurrency || 6);
    this._applyEngineSettings();
    this._ensureDirectories();
    this._saveSettings();
    // A freshly saved autoPurgeDays applies immediately (the hourly sweep
    // would otherwise wait up to an hour to enforce the new window).
    try { this._purgeFinished(); } catch (e) { /* hygiene must never throw */ }
    // App-aware bandwidth follows its toggle live; disabling also drops any
    // stale busy verdict so the next enable starts from a clean slate.
    if (this.settings.adaptiveBandwidth === true) {
      this.bandwidthWatch.start();
    } else {
      this.bandwidthWatch.stop();
      this.adaptiveBusy = false;
      this._adaptiveRecent = [];
    }
    this.resyncScheduler();
    return this.settings;
  }

  /** Push network/engine knobs from settings into the running engine. */
  _applyEngineSettings() {
    const s = this.settings || {};
    this.engine.setProxy(s.proxyUrl || '');
    // yt-dlp is a child process: give it a live getter so subprocess calls
    // see the current proxy without threading it through every call site.
    ytdlp.setProxyResolver(() => (this.settings && this.settings.proxyUrl) || '');
    this.engine.setEngineOptions({
      maxConnections: s.engineMaxConnections,
      minSplitKB: s.engineMinSplitKB,
      preallocation: s.preallocation,
      perHostConnections: s.perHostMaxConnections != null ? s.perHostMaxConnections : 16,
      http2: s.engineHttp2,
      globalConnectionBudget: s.globalConnectionBudget != null ? s.globalConnectionBudget : 24,
    });
  }

  setDownloadPriority(id, priority) {
    const dl = this.downloads.get(id);
    if (!dl) return false;
    const next = normalizePriority(priority);
    if (dl.priority === next) return true;
    dl.priority = next;
    this._persistDownloads(true);
    this.resyncScheduler();
    this.emit('download-updated', { ...dl });
    return true;
  }

  setDownloadSpeedLimit(id, bytesPerSecond) {
    const dl = this.downloads.get(id);
    if (!dl) return false;
    dl.speedLimit = Math.max(0, Math.floor(Number(bytesPerSecond) || 0));
    this._persistDownloads(true);
    this.resyncScheduler();
    this.emit('download-updated', { ...dl });
    return true;
  }

  /** Recompute task shares from the engine's current effective global cap. */
  resyncScheduler() {
    if (!this.downloads || !this.engine) return {};
    const active = [...this.downloads.values()].filter((dl) =>
      dl && (dl.status === 'downloading' || dl.status === 'connecting'));
    const shares = allocateBandwidth(this.engine.globalSpeedLimit || 0, active);
    if (typeof this.engine.setTaskSpeedLimit !== 'function') return shares;
    for (const dl of active) {
      // Only a live HTTP engine task has a bucket to update. Torrent and
      // yt-dlp paths keep their own engine-wide throttle for now.
      if (dl.isTorrent || dl.provider === 'youtube' || dl.isHls || dl.isDash || dl.isGallery || dl.isCourse) continue;
      this.engine.setTaskSpeedLimit(dl.id, shares[dl.id] || 0);
    }
    return shares;
  }

  getTorrentInfo(id) {
    const dl = this.downloads.get(id);
    if (!dl || !dl.isTorrent) return null;
    return this.torrent.getInfo(id) || {
      id,
      infoHash: dl.infoHash || null,
      name: dl.filename,
      files: Array.isArray(dl.torrentFiles) ? dl.torrentFiles : [],
      selection: Array.isArray(dl.fileSelection) ? dl.fileSelection : [],
      downloaded: dl.downloaded || 0,
      totalSize: dl.totalSize || 0,
      uploaded: dl.uploaded || 0,
      ratio: dl.ratio || 0,
      peers: dl.peers || 0,
      downloadSpeed: dl.speed || 0,
      uploadSpeed: dl.uploadSpeed || 0,
      done: dl.status === 'completed',
    };
  }

  setTorrentSelection(id, selection) {
    const dl = this.downloads.get(id);
    if (!dl || !dl.isTorrent) return false;
    const applied = this.torrent.selectFiles(id, selection);
    const count = applied || Array.isArray(dl.torrentFiles) ? dl.torrentFiles.length : (selection || []).length;
    dl.fileSelection = normalizeTorrentSelection(selection, count);
    this._persistDownloads(true);
    this.emit('download-updated', { ...dl });
    return applied;
  }

  setTorrentSeedPolicy(id, policy) {
    const dl = this.downloads.get(id);
    if (!dl || !dl.isTorrent) return false;
    dl.seedPolicy = ['none','stop','unlimited'].includes(String(policy || '').trim().toLowerCase())
      ? String(policy).trim().toLowerCase() : 'unlimited';
    if (this.torrent.jobs.get(id)) this.torrent.jobs.get(id).download = dl;
    this._persistDownloads(true);
    this.emit('download-updated', { ...dl });
    return true;
  }

  startQueue() {
    // Promote queue-paused items back to runnable, then start filling slots.
    this.queue.forEach(id => {
      const dl = this.downloads.get(id);
      if (dl && dl.status === 'queued-paused') {
        dl.status = 'queued';
        this.emit('download-updated', dl);
      }
    });
    this._processQueue();
  }

  pauseQueue() {
    // Without the persist + per-row event the UI kept showing "Queued" and a
    // restart lost the paused state entirely.
    this.queue.forEach(id => {
      const dl = this.downloads.get(id);
      if (dl && dl.status === 'queued') {
        dl.status = 'queued-paused';
        this.emit('download-updated', dl);
      }
    });
    this._persistDownloads(true);
  }

  _fillQueue() {
    const activeCount = this._getActiveCount();
    if (activeCount >= this.maxConcurrent) return;
    const slots = this.maxConcurrent - activeCount;
    const runnable = this.queue
      .map((id) => this.downloads.get(id))
      .filter((dl) => dl && dl.status === 'queued');
    const stale = new Set(this.queue.filter((id) => {
      const dl = this.downloads.get(id);
      return !dl || dl.status === 'paused' || dl.status === 'cancelled' ||
        dl.status === 'completed' || dl.status === 'error';
    }));
    if (stale.size) this.queue = this.queue.filter((id) => !stale.has(id));

    const chosenIds = new Set(selectQueued(runnable, slots, Date.now()));
    let started = 0;
    for (const id of this.queue.slice()) {
      if (!chosenIds.has(id) || started >= slots) continue;
      const dl = this.downloads.get(id);
      const idx = this.queue.indexOf(id);
      if (!dl || idx < 0 || dl.status !== 'queued') continue;
      this.queue.splice(idx, 1);
      this._startDownload(dl);
      started++;
    }
    if (started > 0) this.resyncScheduler();
  }

  _processQueue() {
    this._fillQueue();
    this.resyncScheduler();
  }

  _getActiveCount() {
    let count = 0;
    this.downloads.forEach(dl => {
      if (dl.status === 'downloading' || dl.status === 'connecting') count++;
    });
    return count;
  }

  _extractFilename(url) {
    try {
      const raw = String(url || '');
      // blob: URLs carry the page origin, not a file name — strip the scheme
      // and parse what remains so `blob:https://x.com/uuid` doesn't leak a URL.
      const inner = raw.startsWith('blob:') ? raw.slice(5) : raw;
      // Gmail attachment URLs: the last path segment is a numeric user id
      // ("/attachment/u/7/"), which basename happily reports as a "file
      // name" — and the real name exists only in the one plain GET's
      // Content-Disposition (captured later by the engine). An honest
      // placeholder beats a meaningless "7".
      if (isGmailAttachmentCdnUrl(inner) || isGmailAttachmentEntryUrl(inner)) {
        return 'Gmail attachment';
      }
      const parsed = new URL(inner);
      let name = path.basename(parsed.pathname);
      if (!name || name === '/' || name === parsed.hostname) name = '';
      if (name) {
        name = decodeURIComponent(name).replace(/[<>:"/\\|?*]/g, '_').trim();
        if (RESERVED_WIN_NAMES.test(name)) name = '_' + name;
      }
      // Windows MAX_PATH is 260; keep the name itself well under that so the
      // full path (save dir + name) never exceeds the limit and causes ENOENT.
      if (name && name.length > 150) {
        const ext = path.extname(name).slice(0, 10);
        name = name.slice(0, 150 - ext.length) + ext;
      }
      if (name) return name;
    } catch {
      /* fall through to the fallback below */
    }
    return 'download_' + Date.now();
  }

  /**
   * Pick the initial file name for a new download. An explicit name wins
   * unless it is generic (bare hostname, rendition-only, CDN hash,
   * placeholder — see titles.isGenericFilename); generic names identify no
   * video, so the specific URL basename or the real page/video title is more
   * truthful. Never throws: falls back to _extractFilename.
   */
  _deriveFilename(url, provided, meta, quality) {
    try {
      const cleanProvided = provided ? this._cleanFilename(provided) : null;
      if (cleanProvided && !isGenericFilename(cleanProvided, url)) return cleanProvided;
      // A versioned path (`/firmware/2.24`) is not a file extension. Only use a
      // URL basename that has an alphabetic-looking container; otherwise the
      // detected title plus its server-reported MIME/container wins.
      const urlBase = this._extractFilename(url);
      const plausibleExtension = /\.[A-Za-z0-9]*[A-Za-z][A-Za-z0-9]{0,7}$/i;
      if (urlBase && !isGenericFilename(urlBase, url) && plausibleExtension.test(urlBase)) return urlBase;
      const pageTitle = cleanPageTitle(meta && (meta.pageTitle || meta.title), null);
      if (pageTitle) {
        const q = quality && quality.label && String(quality.label).toLowerCase() !== 'unknown'
          ? ` [${quality.label}]` : '';
        let ext = extFromMime(meta && meta.contentType) || extFromMime(quality && quality.contentType) || 'mp4';
        const qualityExt = String((quality && quality.format) || (meta && meta.format) || '').replace(/^\./, '').toLowerCase();
        if (/^[a-z0-9][a-z0-9]{1,7}$/.test(qualityExt)) ext = qualityExt;
        const specificBase = specificUrlBasename(url);
        const specificExt = /\.([A-Za-z0-9]*[A-Za-z][A-Za-z0-9]{0,7})$/i.exec(specificBase || '');
        if (specificExt) ext = specificExt[1].toLowerCase();
        return this._cleanFilename(`${pageTitle}${q}.${ext}`) || urlBase;
      }
      const knownExt = extFromMime(meta && meta.contentType) || extFromMime(quality && quality.contentType);
      if (urlBase && knownExt && !plausibleExtension.test(urlBase)) {
        return this._cleanFilename(`${urlBase}.${knownExt}`) || urlBase;
      }
      return urlBase;
    } catch {
      return this._extractFilename(url);
    }
  }

  /**
   * Improve a download's file name from the server's own response.
   *
   * Order of authority:
   *   1. a `Content-Disposition` filename (the real name the server gives);
   *   2. a container extension guessed from `Content-Type` when the URL-derived
   *      name has none (fixes `videoplayback`, `blob:` ids, query strings, …).
   *
   * A generic current name (bare hostname like "mydaddy.cc [1080p].mp4",
   * rendition-only "1080.mp4", CDN hash) is replaced by the server's real
   * name whenever one exists — the old code kept any name that already had an
   * extension, so hostname-derived names survived even when Content-Disposition
   * knew better.
   *
   * Returns true when the name (and possibly the category/save path) changed.
   * HLS streams keep the `.ts` container the engine assembles them into.
   */
  _refineFilename(dl, meta) {
    if (!meta) return false;
    const cur = String(dl.filename || '');

    let next = cur;
    const cd = meta.suggestedFilename ? this._cleanFilename(meta.suggestedFilename) : null;
    const cdUsable = cd && !isGenericFilename(cd, dl.url);
    // The server's Content-Disposition name is the EXACT name. It replaces a
    // URL-derived guess (browsers do the same) and any generic name — but
    // never a name the user typed in the location dialog (`_userNamed`), even
    // when that name looks generic ("video.mp4") or has no extension yet: the
    // user's keystrokes outrank the server. This refine runs AFTER approval
    // (the probe lands late), and _startDownload recomputes filepath from the
    // name — letting CD through here is how a typed rename silently reverted.
    if (cdUsable && !dl._userNamed) {
      next = ensureExtension(cd, meta.contentType);
    } else {
      next = ensureExtension(cur, meta.contentType);
    }
    if (!next || next === cur) return false;

    // HLS streams are assembled into a single .ts container.
    if (dl.isHls) {
      next = next.replace(/\.(mp4|mkv|webm|m4v|mov|avi|m3u8|mpd)$/i, '');
      if (!/\.ts$/i.test(next)) next += '.ts';
    }

    dl.filename = next;
    dl.category = detectCategory(next);

    // If the user (or the caller) hasn't pinned a folder, a category change
    // should move the download into that category's default folder.
    if (!dl._customPath) {
      const catPath = this.settings.categoryPaths[dl.category] || '';
      dl.savePath = catPath || this.settings.defaultSavePath;
    }
    return true;
  }

  /**
   * ONE header-only naming fetch for Gmail attachment URLs: a plain GET with
   * `redirect: 'follow'` whose body is cancelled the moment the response
   * headers arrive. The entry URL mints a fresh one-shot redirect target per
   * request (see url-hygiene.js), so this spends nothing for the real
   * download — and the headers carry the ONLY copy of the real file name +
   * size that exists before the transfer starts (the probe is skipped for
   * these URLs, the extension takeover fires before Chrome reads them).
   * Never throws: any failure returns null and the honest placeholder stays.
   * `fetchImpl` is injectable for tests.
   */
  async _probeGmailHeaders(url, headers, fetchImpl) {
    const doFetch = fetchImpl || (typeof fetch === 'function' ? fetch : null);
    if (!doFetch) return null;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 12000);
    try {
      const res = await doFetch(url, {
        method: 'GET',
        redirect: 'follow',
        signal: ac.signal,
        headers: { Accept: '*/*', ...(headers || {}) },
      });
      const status = res.status;
      const cd = res.headers.get('content-disposition') || '';
      const contentType = res.headers.get('content-type') || '';
      const contentLength = parseInt(res.headers.get('content-length'), 10) || 0;
      try { if (res.body) await res.body.cancel(); } catch (e) { /* headers read — body irrelevant */ }
      const suggestedFilename = filenameFromContentDisposition(cd);
      if (status >= 200 && status < 400 && (suggestedFilename || contentLength > 0)) {
        return {
          status,
          supportsRange: false,
          rangesBlocked: true,
          contentLength,
          contentType,
          suggestedFilename,
          headers: {},
        };
      }
      return null;
    } catch (e) {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Ask the server for the real file name/size up front. Never throws: on any
   * failure it returns `null` and the URL-derived name is kept. The result is
   * cached on the download so `_startDownload` can reuse it without a second
   * probe. Emits `download-updated` when the name improves.
   *
   * `extraHeaders` (e.g. session Cookie + Referer) must be passed in for
   * authenticated CDNs — probing without them gets 403 and a useless meta.
   */
  async _resolveFilename(download, extraHeaders = null, fetchImpl = null) {
    const resuming = Number(download.downloaded) > 0 ||
      (Array.isArray(download._segProgress) && download._segProgress.some(bytes => Number(bytes) > 0));
    const probedAt = download._probe && download._probe.probedAt;
    const probeFresh = download.skipProbe ||
      (download._probe && download._probe.probedUrl === download.url &&
       Number.isFinite(probedAt) && Date.now() - probedAt <= PROBE_FRESH_MS);
    if (download._nameResolved && !resuming && probeFresh) return download._probe || null;
    const promiseUrlMismatch = download._probePromise && download._probePromiseUrl !== download.url;
    if (download._nameResolved || promiseUrlMismatch) {
      download._nameResolved = false;
      download._probePromise = null;
      download._probePromiseUrl = null;
      download._probe = null;
    }
    const probeHeaders = extraHeaders || download.headers || {};

    // Gmail attachment URLs (entry + CDN forms): the path carries no file name
    // and a multi-request probe would misbehave — BUT the entry mints a fresh
    // one-shot redirect target on EVERY request, so ONE header-only GET costs
    // the real download nothing and is the only place the real name + size
    // exist before the transfer starts. Abort right after the response
    // headers; the real download re-requests the entry and mints its own
    // target. This is what fills the location dialog before approval.
    if (!download._nameResolved && (isGmailAttachmentCdnUrl(download.url) || isGmailAttachmentEntryUrl(download.url))) {
      download.singleConnection = true;
      download.resumable = false;
      // The real download still streams ONE plain connection (skipProbe) —
      // the naming fetch above is separate and spends nothing.
      download.skipProbe = true;
      const meta = await this._probeGmailHeaders(download.url, probeHeaders, fetchImpl);
      download._nameResolved = true;
      if (meta) {
        // Reuses the standard probe pipeline: name refinement (honours
        // _userNamed), category, size, persist + 'download-updated' → the
        // open location dialog patches itself live.
        this._applyProbeResult(download, { kind: 'file', meta, hlsSize: null });
      } else {
        // Naming fetch failed (offline / sign-in page / timeout): fall back to
        // the exact synthetic shape the pure single-use path returns, so every
        // caller sees the same contract (singleConnection, rangesBlocked…).
        download._probe = {
          status: 200, supportsRange: false, singleConnection: true,
          rangesBlocked: true, contentLength: 0,
          suggestedFilename: null, contentType: '', headers: {},
          probedUrl: download.url,
          probedAt: Date.now(),
        };
        this.emit('download-updated', download);
      }
      return download._probe;
    }

    // Single-use signed attachment URLs (Drive usercontent, one-shot token
    // params): every probe request spends the token, so the HEAD/Range
    // multi-probe 400s while a browser's single GET works. Skip the network
    // probe entirely and let the engine fetch the file in ONE plain
    // connection. The browser (extension intercept) already supplied the real
    // filename; total size is learned live from the response stream.
    if (!download._nameResolved && isSingleUseTokenUrl(download.url)) {
      download.singleConnection = true;
      download.resumable = false;
      // The engine's DownloadTask runs its OWN Range probe in prepare(); that
      // request would spend the one-shot token before the real download. Tell
      // it to skip the probe and stream a single plain GET instead.
      download.skipProbe = true;
      download._nameResolved = true;
      const synthetic = {
        kind: 'file',
        meta: {
          status: 200,
          supportsRange: false,
          singleConnection: true,
          rangesBlocked: true,
          contentLength: 0,
          suggestedFilename: null,
          contentType: '',
          headers: {},
          probedUrl: download.url,
          probedAt: Date.now(),
        },
        hlsSize: null,
      };
      download._probe = synthetic.meta;
      this.emit('download-updated', download);
      return synthetic.meta;
    }

    // Share one probe promise per row. A soft 8s race only delays the UI —
    // a late result still lands (name/size/guards) and must NOT be dropped
    // just because the race timed out first.
    const probeUrl = download.url;
    if (!download._probePromise) {
      download._probePromise = (async () => {
        try {
          if (download.isHls) {
            const hlsSize = await this.engine.probeHlsSize(probeUrl, probeHeaders);
            return { kind: 'hls', hlsSize, meta: null };
          }
          const meta = await this.engine.probeMeta(probeUrl, probeHeaders);
          if (meta && mediaContentTypeIsStream(meta.contentType || '')) {
            if (isDashUrl(probeUrl) || /dash\+xml/.test(meta.contentType || '')) {
              return { kind: 'dash', meta, hlsSize: null };
            }
            const hlsSize = await this.engine.probeHlsSize(probeUrl, probeHeaders);
            return { kind: 'hls', hlsSize, meta };
          }
          return { kind: 'file', meta, hlsSize: null };
        } catch (e) {
          return { kind: 'error', meta: null, hlsSize: null, error: e };
        }
      })();
      download._probePromiseUrl = probeUrl;
    }
    const probePromise = download._probePromise;

    const settled = await Promise.race([
      probePromise,
      new Promise((r) => setTimeout(() => r(null), 8000)),
    ]);
    if (download.url !== probeUrl || download._probePromise !== probePromise) {
      return download._probe || null;
    }

    if (!settled) {
      // Soft timeout: start the transfer with the URL-derived name and let the
      // late probe refine size/name and run the dead-link guard when it lands.
      probePromise.then((late) => {
        if (!this.downloads.has(download.id) || download.url !== probeUrl ||
            download._probePromise !== probePromise) return;
        this._applyProbeResult(download, late);
        this._enforceProbeGuards(download, late && late.meta);
      }).catch(() => {});
      return download._probe || null;
    }
    this._applyProbeResult(download, settled);
    const live = this._enforceProbeGuards(download, settled && settled.meta);
    return live || download._probe || (settled.hlsSize ? settled.hlsSize : settled.meta);
  }

  /** Apply a settled probe result (name/size/live/container) to the row. */
  _applyProbeResult(download, result) {
    if (!result || result.kind === 'error') {
      download._nameResolved = true;
      download._probe = null;
      return;
    }
    const meta = result.meta || null;
    const hlsSize = result.hlsSize || null;
    if (result.kind === 'dash') download.isDash = true;
    if (hlsSize && (hlsSize.totalSize > 0 || hlsSize.size > 0)) {
      download.totalSize = hlsSize.totalSize || hlsSize.size;
      download.sizeEstimated = !!hlsSize.estimated;
    }
    if (hlsSize) {
      download.isLive = !!hlsSize.isLive;
      download._hlsContainer = hlsSize.container || 'ts';
    }
    if (meta && meta.contentLength > 0 && !download.isHls && !download.isDash) {
      download.totalSize = meta.contentLength;
      download.sizeEstimated = false;
    }
    if (result.kind === 'hls') download.isHls = true;
    download._nameResolved = true;
    const probeOk = meta && meta.status >= 200 && meta.status < 400;
    download._probe = probeOk
      ? { ...meta, probedUrl: download.url, probedAt: Date.now() }
      : (hlsSize ? { contentLength: hlsSize.totalSize || hlsSize.size || 0, probedUrl: download.url, probedAt: Date.now() } : null);

    // Pick the real output container for HLS: fMP4 (`#EXT-X-MAP`) playlists
    // assemble into a genuine .mp4; everything else becomes .ts. Extensionless
    // DASH is forced to .mp4 too (so it isn't named after a query string).
    if (download.isHls && !/\.(ts|mp4|mkv|mov|m4v|webm|avi|mp3|m4a)$/i.test(download.filename)) {
      const ext = (download._hlsContainer === 'mp4') ? 'mp4' : 'ts';
      download.filename = download.filename.replace(/\.[^.]+$/i, '') + '.' + ext;
      download.category = detectCategory(download.filename);
    } else if (download.isDash && !/\.(mp4|mkv|webm|mka|ts)$/i.test(download.filename)) {
      download.filename = download.filename.replace(/\.[^.]+$/i, '') + '.mp4';
      download.category = detectCategory(download.filename);
    }

    if (!download.isHls && !download.isDash && this._refineFilename(download, meta)) {
      download.filepath = path.join(download.savePath, download.filename);
    }
    this._persistDownloads(true);
    this.emit('download-updated', download);
  }

  /**
   * Dead-link / access-denied / method-blocked guards that need a real meta.
   * Returns the meta when the row may continue, or null when the guard failed
   * the row (so the caller does not double-start).
   */
  /**
   * Terminal failure for a row: one error emit, no ghost writer.
   *
   * A late probe (the 8s name/size race in _resolveFilename) can fail a row
   * AFTER its transfer has started. Flipping the row to 'error' without
   * tearing the engine down used to leave an active writer behind a dead row —
   * and because _getActiveCount() no longer counted it, the queue could run
   * more transfers than maxConcurrent. Cancelling also deletes the partial
   * file: whatever a dead link or auth wall wrote is junk, not content.
   *
   * Terminal rows (completed/cancelled/error) are never re-failed: a probe
   * that settles after a fast completion must not repaint a proven file.
   */
  _failRow(download, message, { needsSession = false } = {}) {
    if (!download) return false;
    const status = download.status;
    if (status === 'completed' || status === 'cancelled' || status === 'error') return false;
    download.status = 'error';
    download.error = message;
    if (needsSession) download.needsSession = true;
    try {
      if (this.engine?.getDownload?.(download.id)) this.engine.cancelDownload(download.id);
    } catch (e) { /* engine teardown is best-effort — the row state is already terminal */ }
    this._persistDownloads(true);
    this.emit('download-error', { id: download.id, error: message });
    this._processQueue();
    return true;
  }

  async _fetchMetalinkDocument(url, headers = {}, cookies = '') {
    const requestHeaders = { ...headers, Accept: 'application/metalink4+xml,application/metalink+xml,text/metalink,*/*' };
    if (cookies && !Object.keys(requestHeaders).some((k) => k.toLowerCase() === 'cookie')) {
      requestHeaders.Cookie = cookies;
    }
    const res = await robustFetch(url, {
      method: 'GET',
      headers: requestHeaders,
      redirect: 'follow',
      timeoutMs: 15000,
    });
    if (!res.ok) throw new Error(`Metalink request failed (HTTP ${res.status})`);
    const declared = Number(res.headers.get('content-length') || 0);
    if (Number.isFinite(declared) && declared > MAX_DOCUMENT_BYTES) throw new Error('Metalink document is too large');
    const reader = res.body && res.body.getReader();
    if (!reader) throw new Error('Metalink response is empty');
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_DOCUMENT_BYTES) {
        await reader.cancel().catch(() => {});
        throw new Error('Metalink document is too large');
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8');
  }

  async _expandMetalink(download, reqHeaders = {}) {
    try {
      const xml = await this._fetchMetalinkDocument(download.url, reqHeaders, download.cookies || '');
      const parsed = parseMetalinkDocument(xml);
      if (!parsed.files.length) throw new Error('Metalink contained no downloadable file entries');
      if (this._startAborted(download)) return { ok: true };
      const originalUrl = download.url;
      const file = parsed.files[0];
      const cleanName = this._cleanFilename(file.filename);
      if (!cleanName) throw new Error('Metalink contains an invalid file name');

      download._metalinkExpanded = true;
      download._metalinkSourceUrl = originalUrl;
      download.url = file.urls[0];
      download.mirrors = file.urls.slice(1);
      // Cookies were captured for the ORIGINAL host. A metalink is untrusted
      // remote content — a mirror on a different registrable domain must
      // never receive them.
      download.cookies = this._scopedCookies(download.cookies, originalUrl, file.urls[0]) || null;
      download.filename = cleanName;
      download.category = detectCategory(cleanName);
      download.filepath = path.join(download.savePath, cleanName);
      if (file.size > 0) download.totalSize = file.size;
      if (file.checksum) download.checksum = file.checksum;
      if (file.pieces) download.pieces = file.pieces;
      download.isHls = isHlsUrl(download.url);
      download.isDash = isDashUrl(download.url);

      for (const additional of parsed.files.slice(1)) {
        const name = this._cleanFilename(additional.filename);
        if (!name || !additional.urls.length) continue;
        this.queueDownload({
          url: additional.urls[0],
          filename: name,
          savePath: download.savePath,
          mirrors: additional.urls.slice(1),
          checksum: additional.checksum ? { algorithm: additional.checksum.algorithm, value: additional.checksum.value } : null,
          pieces: additional.pieces || null,
          headers: reqHeaders,
          cookies: this._scopedCookies(download.cookies, originalUrl, additional.urls[0]),
          priority: download.priority,
          speedLimit: download.speedLimit || 0,
        });
      }

      this._persistDownloads(true);
      // The siblings are 'queued' rows: runnable, but only _processQueue()
      // starts them. Without this kick they waited for the PARENT to finish,
      // so a multi-file metalink downloaded strictly one file at a time
      // instead of in parallel. (queueDownload() itself must NOT kick the
      // queue — the MCP bridge's "start: false" relies on that.)
      this._processQueue();
      this.emit('download-updated', { ...download });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: (err && err.message) || 'Could not read this Metalink document.' };
    }
  }

  _enforceProbeGuards(download, meta) {
    if (!meta) return null;
    if (download.isHls || download.isDash) return meta;
    // Auth wall: the server answered with a sign-in page, not the file. Google
    // does this by 302-ing to accounts.google.com and serving 200 HTML, which
    // used to be written to disk as "invoice.pdf" — a green row holding a
    // login page. Fail loudly with instructions instead (src/auth-wall.js).
    if (looksLikeAuthWall({
      finalUrl: meta.finalUrl || download.url,
      contentType: meta.contentType,
      filename: download.filename,
      url: download.url,
    })) {
      this._failRow(download, sessionExpiredMessage(), { needsSession: true });
      return null;
    }
    // Fresh starts only — a resume with bytes on disk keeps going.
    if (download.downloaded === 0) {
      if (isDeadProbeStatus(meta.status)) {
        this._failRow(download, deadLinkMessage(meta.status));
        return null;
      }
      if (meta.status === 401 || meta.status === 403) {
        this._failRow(download, accessDeniedMessage(meta.status));
        return null;
      }
      if (meta.status === 501) {
        this._failRow(download, methodBlockedMessage(meta.status));
        return null;
      }
      if (meta.status === 400) {
        this._failRow(download, badRequestMessage());
        return null;
      }
    }
    return meta;
  }

  _ensureDirectories() {
    const base = this.settings.defaultSavePath;
    if (!fs.existsSync(base)) fs.mkdirSync(base, { recursive: true });
    for (const p of Object.values(this.settings.categoryPaths)) {
      if (p && !fs.existsSync(p)) fs.mkdirSync(p, { recursive: true });
    }
  }

  /**
   * State file lives next to the settings file in the user's home dir —
   * NEVER inside the download folder. The old location
   * (<savePath>/.aidm_downloads.json) polluted the user's Desktop/Downloads
   * with a visible dotfile every time a download was added.
   */
  _getStatePath() {
    return path.join(
      process.env.USERPROFILE || process.env.HOME || '',
      '.aidm_downloads.json'
    );
  }

  /** Legacy state locations that must be migrated away + deleted. */
  _getLegacyStatePaths() {
    const out = [];
    try {
      const legacy = path.join(this.settings.defaultSavePath || '', '.aidm_downloads.json');
      if (legacy) out.push(legacy);
    } catch {}
    // Common case from bug reports: save path was Desktop, so the dotfile
    // sat visibly on the Desktop. Clean it even after the user moved folders.
    try {
      const home = process.env.USERPROFILE || process.env.HOME || '';
      if (home) {
        out.push(path.join(home, 'Desktop', '.aidm_downloads.json'));
        out.push(path.join(home, 'Downloads', '.aidm_downloads.json'));
      }
    } catch {}
    return [...new Set(out)];
  }

  /**
   * Persist the download list. Callers in user-action paths (add/pause/
   * resume/cancel/complete) pass force=true so the .bak backup is always
   * refreshed at a meaningful state boundary; the 5s progress tick omits it
   * so the backup only refreshes every 60s (a full copyFileSync on every
   * tick stalled the main thread on large lists).
   *
   * Non-forced writes are additionally coalesced: a tick that lands within
   * 1.5s of a completed write schedules ONE trailing flush instead of a
   * second full serialization. The trailing timer is unref'd so a pending
   * flush never keeps the process alive.
   *
   * Disk failures are no longer silent (APP-009): the error is kept on
   * `lastPersistError` and emitted once per failing streak as
   * 'persist-error'; the first successful write after it emits
   * 'persist-recovered'. Resume semantics are unchanged.
   */
  _persistDownloads(force = false) {
    try {
      const dataPath = this._getStatePath();
      const requestedAt = Date.now();
      if (!force) {
        const sinceWrite = requestedAt - (this._lastStateWrite || 0);
        if (sinceWrite < 1500) {
          if (!this._stateFlushTimer) {
            this._stateFlushTimer = setTimeout(() => {
              this._stateFlushTimer = null;
              this._persistDownloads(false);
            }, 1500 - sinceWrite);
            this._stateFlushTimer.unref?.();
          }
          return true;
        }
      }
      // Keep credentials and internal scratch out of plaintext state, without
      // changing the live row needed for authenticated replay.
      // Keep `_segProgress` so a restart can resume mid-file.
      const data = Array.from(this.downloads.values()).map(d => {
        const { cookies, headers, meta, _probe, _normUrl, _nameResolved, _customPath, _speedSamples, _probePromise, _probePromiseUrl, ...rest } = d;
        if (this.sessionVault) {
          try {
            if (cookies) this.sessionVault.save(d.id, cookies);
            else if (d.status === 'completed' || d.status === 'cancelled') this.sessionVault.forget(d.id);
          } catch (e) {}
        }
        return sanitizeDownloadPayload({
          ...rest,
          headers: headers || null,
          meta: meta || null,
          status: d.status === 'downloading' ? 'paused' : d.status,
        });
      });
      // Atomic write (tmp + rename): a crash or power loss mid-write used to
      // leave a torn JSON file behind, and the next start silently wiped the
      // whole download list. The previous file stays intact until the rename.
      // Compact JSON: this file is machine state, not a document — pretty
      // printing doubled the bytes serialized on the main thread every write.
      // Throttle backup sanitization to avoid blocking every progress tick.
      const tmpPath = dataPath + '.tmp';
      fs.writeFileSync(tmpPath, JSON.stringify(data));
      const now = Date.now();
      if (force) this._lastBakTime = 0;
      if (now - (this._lastBakTime || 0) > 60000) {
        try {
          const previous = sanitizeDownloadPayload(JSON.parse(fs.readFileSync(dataPath, 'utf8')));
          fs.writeFileSync(dataPath + '.bak.tmp', JSON.stringify(previous));
          fs.renameSync(dataPath + '.bak.tmp', dataPath + '.bak');
          this._lastBakTime = now;
        } catch (e) { /* Keep the last valid backup when the previous state is unreadable. */ }
      }
      fs.renameSync(tmpPath, dataPath);
      this._lastStateWrite = Date.now();
      if (this.lastPersistError) {
        this.lastPersistError = null;
        this.emit('persist-recovered', { at: this._lastStateWrite });
      }
      // One-time cleanup: remove dotfiles left in download folders / Desktop
      // by older versions so they never reappear. Only sweep until the first
      // successful pass — an existsSync sweep on every persist is wasted I/O.
      if (!this._legacyStateSwept) {
        try {
          for (const legacy of this._getLegacyStatePaths()) {
            if (legacy && legacy !== dataPath && fs.existsSync(legacy)) {
              try { fs.unlinkSync(legacy); } catch {}
            }
          }
          this._legacyStateSwept = true;
        } catch {}
      }
      return true;
    } catch (e) {
      // A disk problem must not break the download flow, but it must not be
      // invisible either: emit once per failing streak (progress ticks would
      // otherwise spam an event every 5s).
      const detail = e && (e.code ? `${e.code}: ${e.message}` : e.message);
      const message = 'Download state could not be saved: ' + (detail || 'unknown error');
      const firstFailure = !this.lastPersistError;
      this.lastPersistError = { message, at: Date.now() };
      if (firstFailure) {
        try { this.emit('persist-error', { message, path: this._getStatePath?.() }); } catch (err) {}
      }
      return false;
    }
  }

  /**
   * List hygiene (FDM parity, `autoPurgeDays`): drop COMPLETED rows whose
   * completion is older than N days. Only the row leaves the list — the file
   * on disk is never touched. Unknown-age rows (no completedAt/addedAt) are
   * never purged. Returns the purged ids.
   */
  _purgeFinished(now = Date.now()) {
    const days = Number(this.settings && this.settings.autoPurgeDays) || 0;
    if (!(days > 0)) return [];
    const cutoff = now - days * 86400000;
    const purged = [];
    for (const [id, dl] of this.downloads) {
      if (!dl || dl.status !== 'completed') continue;
      const at = Number(dl.completedAt) || Number(dl.addedAt) || 0;
      if (!at || at > cutoff) continue;
      this.downloads.delete(id);
      purged.push(id);
      this.emit('download-removed', { id, purged: true });
    }
    if (purged.length) this._persistDownloads(true);
    return purged;
  }

  _startAutoPurge() {
    if (this._autoPurgeTimer) return;
    this._autoPurgeTimer = setInterval(() => {
      try { this._purgeFinished(); } catch (e) { /* hygiene must never throw */ }
    }, 3600000);
    this._autoPurgeTimer.unref?.();
  }

  // ── App-aware bandwidth (adaptiveBandwidth) ───────────────────────────────
  // "Other apps need the network" = machine NIC total − AiDM's own transfer
  // speed. At or above 1 MB/s for two consecutive samples → busy; below it
  // twice → idle. The state flip emits 'adaptive-changed' and main.js folds
  // it into the effective limit chain (timetable > schedule > user limit >
  // adaptive polite cap — the cap only fills an otherwise-unlimited config).

  _noteSpeed(id, speed) {
    // Minimal contexts (tests drive _startYoutubeDownload with a bare stub
    // `this`) never built the tracker — own-speed tracking is best-effort.
    if (!id || !this._activeSpeeds) return;
    const v = Number(speed);
    if (!Number.isFinite(v) || v < 0) return;
    this._activeSpeeds.set(id, { speed: v, at: Date.now() });
  }

  _aggregateSpeed(now = Date.now()) {
    let sum = 0;
    for (const [id, entry] of this._activeSpeeds) {
      if (now - entry.at > 10000) { this._activeSpeeds.delete(id); continue; }
      sum += entry.speed;
    }
    return sum;
  }

  _onTrafficSample(sample) {
    if (!sample || this.settings.adaptiveBandwidth !== true) return;
    const own = this._aggregateSpeed(sample.at || Date.now());
    const other = Math.max(0, (sample.totalBytesPerSec || 0) - own);
    const busy = other >= 1024 * 1024;
    // Two consecutive verdicts: a single burst or a single quiet moment
    // must not flip the cap.
    this._adaptiveRecent.push(busy);
    if (this._adaptiveRecent.length > 2) this._adaptiveRecent.shift();
    const stable = (this._adaptiveRecent.length === 2 &&
      this._adaptiveRecent[0] === this._adaptiveRecent[1]) ? this._adaptiveRecent[0] : null;
    if (stable === null || stable === this.adaptiveBusy) return;
    this.adaptiveBusy = stable;
    this.emit('adaptive-changed', { busy: stable, otherBytesPerSec: other });
  }

  _loadDownloads() {
    try {
      const dataPath = this._getStatePath();
      // Migrate a legacy state file (old versions kept it in the save folder)
      // to the new home-dir location on first run after upgrade.
      try {
        if (!fs.existsSync(dataPath)) {
          for (const legacy of this._getLegacyStatePaths()) {
            if (legacy && legacy !== dataPath && fs.existsSync(legacy)) {
              try {
                fs.copyFileSync(legacy, dataPath);
                try { fs.unlinkSync(legacy); } catch {}
              } catch {}
              break;
            }
          }
        }
      } catch {}
      if (fs.existsSync(dataPath)) {
        let data = null;
        try {
          data = JSON.parse(fs.readFileSync(dataPath, 'utf-8'));
        } catch (parseErr) {
          // Torn/corrupt main file: fall back to the last good copy instead of
          // silently starting with an empty list (which the next persist would
          // bake in, permanently deleting the user's history).
          try {
            data = JSON.parse(fs.readFileSync(dataPath + '.bak', 'utf-8'));
          } catch (bakErr) {
            data = null;
          }
        }
        if (Array.isArray(data)) data.forEach(d => {
          if (!d._normUrl) d._normUrl = normalizeMediaUrl(d.url); // migrate old saves
          if (typeof d.isHls !== 'boolean') d.isHls = isHlsUrl(d.url);
          // Rows saved before v5.9.0 predate the gallery/course engines:
          // re-classify so a restored pixiv link still lands on gallery-dl.
          if (typeof d.isGallery !== 'boolean') d.isGallery = !d.isTorrent && gallerydl.isGalleryUrl(d.url);
          if (typeof d.isCourse !== 'boolean') d.isCourse = !d.isTorrent && !d.isGallery && isCourseUrl(d.url);
          // Restore session cookies from the encrypted vault (fail-open).
          if (this.sessionVault) {
            try {
              const restored = this.sessionVault.load(d.id);
              if (restored && !d.cookies) {
                d.cookies = restored;
                if (d.headers && typeof d.headers === 'object') d.headers.Cookie = restored;
              }
            } catch (e) { /* leave as-is */ }
          }
          // A restart must not resurrect a failed download as "paused" — the
          // user dismissed that error deliberately. Only genuinely
          // interrupted states become paused (and thus auto-resumable).
          if (d.status !== 'completed' && d.status !== 'cancelled' &&
              d.status !== 'pending-approval' && d.status !== 'error') {
            d.status = 'paused';
            d.speed = 0;
            d.percent = d.totalSize > 0 ? (d.downloaded / d.totalSize * 100).toFixed(1) : 0;
          } else if (d.status === 'error' || d.status === 'completed' || d.status === 'paused') {
            d.speed = 0;
          }
          d.priority = normalizePriority(d.priority);
          d.speedLimit = Math.max(0, Math.floor(Number(d.speedLimit) || 0));
          this.downloads.set(d.id, d);
        });

        // Auto-resume incomplete downloads on startup (if the user left it on).
        // Rows that needed session cookies are excluded (needsSession): the
        // cookies are deliberately not persisted, so resuming them after a
        // restart sends an unauthenticated probe that fails 401/403. They stay
        // paused — the user can re-send them from the browser (fresh cookies).
        if (this.settings.autoResume !== false) {
          // Session rows resume only when cookies were restored from the vault.
          const incomplete = [...this.downloads.values()].filter(
            d => d.status === 'paused' && d.downloaded > 0 &&
                 (!d.needsSession || d.cookies) &&
                 (d.totalSize == null || d.totalSize <= 0 || d.downloaded < d.totalSize)
          );
          const selectedIds = new Set(selectQueued(incomplete, this.maxConcurrent, Date.now()));
          for (const d of incomplete.filter((row) => selectedIds.has(row.id))) {
            this._startDownload(d).catch(() => {});
          }
          this.resyncScheduler();
        }

        // Completed rows restored without a probe (older saves, or a crash
        // right after completion) get their real geometry in the background —
        // bounded, so a big library never stalls startup.
        this._probeRestoredRows();
      }
    } catch (e) {}
  }

  _loadSettings() {
    try {
      const settingsPath = path.join(
        process.env.USERPROFILE || process.env.HOME || '',
        '.aidm_settings.json'
      );
      if (fs.existsSync(settingsPath)) {
        const loaded = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
        // Deep-merge the nested maps so a hoster or category added by a newer
        // version is always present in an older settings file.
        return {
          ...DEFAULT_SETTINGS,
          ...loaded,
          // Numeric guard: a hand-edited or corrupt value must never make the
          // purge sweep see NaN and silently disable (or misbehave).
          autoPurgeDays: Math.max(0, parseInt(loaded.autoPurgeDays, 10) || 0),
          adaptiveBandwidth: loaded.adaptiveBandwidth === true,
          categoryPaths: { ...DEFAULT_SETTINGS.categoryPaths, ...(loaded.categoryPaths || {}) },
          fileHosts: {
            ...DEFAULT_SETTINGS.fileHosts,
            ...(loaded.fileHosts || {}),
            rapidgator: {
              ...(DEFAULT_SETTINGS.fileHosts.rapidgator || {}),
              ...((loaded.fileHosts || {}).rapidgator || {}),
            },
          },
        };
      }
    } catch (e) {}
    return { ...DEFAULT_SETTINGS };
  }

  _saveSettings() {
    try {
      const settingsPath = path.join(
        process.env.USERPROFILE || process.env.HOME || '',
        '.aidm_settings.json'
      );
      // The settings file holds the AI API key and file-host credentials —
      // never world-readable (no-ops where the platform ignores the mode).
      try { fs.chmodSync(settingsPath, 0o600); } catch (e) { /* fresh file */ }
      fs.writeFileSync(settingsPath + '.tmp', JSON.stringify(this.settings, null, 2), { mode: 0o600 });
      fs.renameSync(settingsPath + '.tmp', settingsPath);
    } catch (e) {}
  }
}

module.exports = {
  DownloadManager,
  CATEGORIES,
  detectCategory,
  normalizeMediaUrl,
  stripFbRange,
  isHlsUrl,
  isDashUrl,
  // YouTube engine helpers — exported so the regression suite can assert the
  // row wiring and the output-file picking without running a real download.
  youtubeFields,
  findProducedFile,
  uniqueFilePath,
  youtubeLogDir,
  pruneYoutubeLogs,
};
