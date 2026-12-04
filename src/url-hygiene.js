// @ts-check
/**
 * URL hygiene for URLs entering AiDM from outside the app.
 *
 * Why this exists: "Download failed: Server responded with HTTP 400" on a
 * Gmail attachment. The link in Gmail's DOM is HTML-escaped, so anything that
 * reads it as markup (copy from a rendered page, `innerHTML`, a `text/html`
 * clipboard flavor, an email or chat forward) yields
 *
 *   https://mail.google.com/mail/u/0/?ui=2&amp;ik=…&amp;attid=0.1&amp;…&zw
 *
 * Google then sees ONE query parameter (`ui`) whose value is
 * `2&amp;ik=…` — no `attid`, no `view`, no `realattid` — and answers a
 * parameter-validation failure with **HTTP 400**. The browser never hits this
 * because `getAttribute('href')` returns the already-decoded value.
 *
 * The video resolvers and the extension already did this
 * (`embed-resolver.js`, `facebook-resolver.js`, `filehost-resolver.js`,
 * `chrome-extension/{background,content}.js`); the plain-file path — a pasted
 * PDF link, the HTTP API, the clipboard monitor, the NL command — never did.
 *
 * Deliberately conservative: only escaped AMPERSANDS are decoded, because
 * those are the entities that corrupt a query string. `&lt;`/`&gt;`/`&quot;`
 * are left alone — a URL may legitimately carry `%3C`-style escapes, and
 * decoding them would change the bytes on the wire.
 */

// Named + numeric entities that mean "&". Case-insensitive; `#038`/`#x026`
// appear in the wild with leading zeros.
const AMP_ENTITY = /&(?:amp|#0*38|#[xX]0*26);/gi;

// Wrapping characters a human or a chat client puts around a pasted link.
const WRAP_CHARS = /^[\s"'`<>«»“”、，。（）()[\]{}]+|[\s"'`<>«»“”、，。（）()[\]{}]+$/g;

// Zero-width / bidi / NBSP characters that survive copy-paste from HTML and
// chat clients. Inside a URL they are invisible corruption.
const INVISIBLE = /[\u0000-\u001f\u007f-\u009f\u00a0\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g;

/** @param {string} s */
function decodeAmpEntities(s) {
  let out = String(s == null ? '' : s);
  // Bounded loop: `&amp;amp;` is rare but real, and an unbounded replace is
  // the kind of thing that turns into a hang on adversarial input.
  for (let i = 0; i < 4; i++) {
    const next = out.replace(AMP_ENTITY, '&');
    if (next === out) break;
    out = next;
  }
  return out;
}

/**
 * Clean one raw URL string. Pure, never throws, never returns empty for a
 * non-empty input, and leaves a well-formed URL byte-identical.
 *
 * @param {unknown} raw
 * @returns {string} the cleaned URL, or '' when the input was not a string
 */
function sanitizeEntryUrl(raw) {
  if (typeof raw !== 'string') return '';
  let s = raw.trim();
  if (!s) return '';

  s = decodeAmpEntities(s);

  // Strip wrapping quotes/punctuation, repeatedly — pastes like
  // `("https://x/y?a=1&amp;b=2")` need more than one pass.
  for (let i = 0; i < 4; i++) {
    const next = s.replace(WRAP_CHARS, '');
    if (next === s) break;
    s = next;
  }

  // Invisible characters and embedded newlines/tabs (a link wrapped across
  // lines by a mail client) — real URLs never contain raw whitespace.
  s = s.replace(INVISIBLE, '').replace(/[\r\n\t\v\f]+/g, '');

  return s;
}

/**
 * True when `raw` was actually changed by `sanitizeEntryUrl` — used to log
 * the repair without spamming on every clean URL.
 * @param {unknown} raw
 */
function entryUrlWasRepaired(raw) {
  return typeof raw === 'string' && sanitizeEntryUrl(raw) !== raw;
}

// ── Single-use / one-shot signed attachment URLs ─────────────────────────────
//
// Why: a Gmail attachment URL (mail-attachment.googleusercontent.com/…?…&
// saddbat=ANGjdJ-…) and the Drive usercontent endpoint carry a TOKEN that is
// spent by the first request that touches it. A browser downloads the file
// with exactly ONE plain GET and succeeds; AiDM's probe issues HEAD → Range →
// Range → plain GET (up to four requests), the token is consumed by the time
// the real download fires, and the server answers **HTTP 400** — the exact
// symptom the user reported ("normal Chrome downloads it, AiDM 400s").
//
// The fix lives in the manager (see _resolveFilename): for these URLs we skip
// the network probe entirely and start a single plain connection, so exactly
// one GET reaches the server — matching what the browser does.

// Hosts whose download URLs always carry a one-shot signed token.
const SINGLE_USE_TOKEN_HOST_RE = [
  /^mail-attachment\.googleusercontent\.com$/i,
  // Gmail's newer attachment host (same one-shot token family).
  /^mail\.googleusercontent\.com$/i,
  /^drive\.usercontent\.googleusercontent\.com$/i,
  /^drive\.usercontent\.google\.com$/i,
];

// Query-param signatures of one-shot signed attachment URLs on any host.
// Mirrored into chrome-extension/background.js (isSingleUseTokenUrl) — keep in
// sync: the extension must skip its liveness probe for the same URLs the
// desktop downloads with a single GET, or the probe spends the token first.
function hasSingleUseTokenParam(url) {
  if (typeof url !== 'string' || !url) return false;
  // Gmail attachment: a batchexecute attachment token, or the attachment-id
  // + view=att pair that appears on the inline "download" link.
  if (/[?&]saddbat=/.test(url)) return true;
  if (/[?&]realattid=/.test(url) && /[?&]view=att\b/.test(url)) return true;
  // Google Drive "download" interstitial that carries a confirm token.
  if (/[?&]export=download\b/.test(url) && /[?&]confirm=/.test(url)) return true;
  return false;
}

/**
 * True for Gmail's pre-redirect attachment endpoint: mail.google.com/mail with
 * attid + view=att. Same token family as the mail-attachment.googleusercontent
 * form, just one hop earlier — and crucially the REUSABLE entry point: every
 * request mints a fresh one-shot redirect target, so the desktop must start
 * here (one plain GET that follows the redirect internally), never re-request
 * an already-spent finalUrl. Narrow on purpose: the bare Gmail UI has no
 * attid, so ordinary mail pages still probe normally.
 * @param {unknown} raw
 */
function isGmailAttachmentEntryUrl(raw) {
  if (typeof raw !== 'string' || !raw) return false;
  let u = null;
  try { u = new URL(raw); } catch (e) { return false; }
  if (!/^https?:$/i.test(u.protocol)) return false;
  if (!/^mail\.google\.[a-z.]+$/i.test(u.hostname)) return false;
  if (!/\/mail\b/i.test(u.pathname)) return false;
  return /[?&]attid=/.test(raw) && /[?&]view=att\b/.test(raw);
}

/**
 * True for the Gmail attachment CDN form (the entry URL's redirect target,
 * also handed over by the extension's early takeover — Chrome is cancelled at
 * downloads.onCreated, BEFORE Content-Disposition ever reaches it, so the
 * real file name exists only in the response of the one plain GET AiDM itself
 * performs). The path's last segment is a numeric user id — `/attachment/u/7/`
 * — which `path.basename` happily reports as a "file name". Callers must never
 * derive a name from such a URL.
 * @param {unknown} raw
 */
function isGmailAttachmentCdnUrl(raw) {
  if (typeof raw !== 'string' || !raw) return false;
  let u = null;
  try { u = new URL(raw); } catch (e) { return false; }
  if (!/^https?:$/i.test(u.protocol)) return false;
  if (!/^mail-attachment\.googleusercontent\.com$/i.test(u.hostname)) return false;
  return /^\/attachment\//i.test(u.pathname);
}

/**
 * True for URLs whose signed token is consumed by every extra request, so the
 * engine must fetch them with a single plain connection (no HEAD/Range probe,
 * no segmented Range burst). Conservative on purpose: only the Google
 * attachment / Drive-usercontent class is matched — ordinary signed CDN links
 * (Azure SAS, AWS S3 presigned) stay multi-connection because their tokens are
 * valid for a window, not a single hit.
 *
 * @param {unknown} raw
 * @returns {boolean}
 */
function isSingleUseTokenUrl(raw) {
  if (typeof raw !== 'string' || !raw) return false;
  let u = null;
  try { u = new URL(raw); } catch (e) { u = null; }
  if (u) {
    if (!/^https?:$/i.test(u.protocol)) return false;
    if (SINGLE_USE_TOKEN_HOST_RE.some((re) => re.test(u.hostname))) return true;
  }
  return hasSingleUseTokenParam(raw);
}

/** An IPv4 literal (four dotted numeric labels). */
const IPV4_LITERAL = /^\d{1,3}(\.\d{1,3}){3}$/;

/**
 * Is this host an IP address (v4 or v6)? Such a host is its own origin and
 * never shares a registrable domain with a different address.
 *
 * A `host:port` pair is not an IP: 'example.com:8080' has one colon and a
 * non-numeric host part, while '::1' has two.
 * @param {string} host
 * @returns {boolean}
 */
function isIpLiteral(host) {
  const h = String(host || '').toLowerCase().trim();
  if (!h) return false;
  if (h.startsWith('[')) {
    const end = h.indexOf(']');
    return end > 0 && h.slice(1, end).includes(':');
  }
  const colons = (h.match(/:/g) || []).length;
  if (colons >= 2) return true;                       // IPv6, with or without a port
  if (colons === 1) return IPV4_LITERAL.test(h.slice(0, h.indexOf(':')));
  return IPV4_LITERAL.test(h);
}

/**
 * True for a host that names this machine or a private network: localhost,
 * loopback, RFC1918, link-local, CGNAT, or an IPv6 unique-local/link-local
 * address. Used to stop a public URL from redirecting a download into the
 * user's LAN (SSRF) while still allowing a download that STARTED local.
 * @param {string} host
 * @returns {boolean}
 */
function isLocalOrPrivateHost(host) {
  const h = String(host || '').toLowerCase().trim().replace(/^\[|\]$/g, '');
  if (!h) return true; // fail closed on an unparseable host
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (IPV4_LITERAL.test(h)) {
    const [a, b] = h.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127);
  }
  if (h.includes(':')) {
    if (h === '::' || h === '::1') return true;
    // fc00::/7 (unique-local), fe80::/10 (link-local), IPv4-mapped loopback.
    if (/^f[cd][0-9a-f]{2}:/.test(h)) return true;
    if (/^fe[89ab][0-9a-f]:/.test(h)) return true;
    if (/^::ffff:127\./.test(h)) return true;
  }
  return false;
}

/**
 * True when hostA and hostB share the same registrable domain (e.g.
 * members.example.com and cdn.example.com share example.com).
 * Used during HTTP redirects to determine whether credentials (Cookie,
 * Authorization) may be forwarded according to RFC 6265 and Fetch spec §4.4.
 * Cross-domain hops (such as mail.google.com -> mail-attachment.googleusercontent.com)
 * return false so foreign or sensitive cookies are never leaked across origins.
 * @param {string} hostA
 * @param {string} hostB
 * @returns {boolean}
 */
function isSameRegistrableDomain(hostA, hostB) {
  if (!hostA || !hostB) return false;
  const rawA = String(hostA).toLowerCase();
  const rawB = String(hostB).toLowerCase();
  if (rawA === rawB) return true;
  // An IP address is its OWN origin — there is no registrable domain to
  // share. The label logic below would have matched '172.16.0.1' with
  // '192.168.0.1' (both reduce to the root '0.1') and '1.2.3.4' with
  // '11.2.3.4' (root '3.4'), forwarding the session cookie to a host that
  // has nothing to do with the one it was captured for. Only an EXACT
  // match counts, and that was already returned above.
  //
  // This runs BEFORE the port is stripped: the strip pattern (:\d+$) would
  // otherwise turn '::1' and '::2' into the same '::'.
  if (isIpLiteral(rawA) || isIpLiteral(rawB)) return false;
  const a = rawA.replace(/:\d+$/, '');
  const b = rawB.replace(/:\d+$/, '');
  if (a === b) return true;
  // googleusercontent.com is an isolated sandbox; never consider it same domain as google.com
  if (/(^|\.)googleusercontent\.com$/i.test(a) !== /(^|\.)googleusercontent\.com$/i.test(b)) {
    return false;
  }
  const partsA = a.split('.');
  const partsB = b.split('.');
  if (partsA.length >= 2 && partsB.length >= 2) {
    const rootA = partsA.slice(-2).join('.');
    const rootB = partsB.slice(-2).join('.');
    if (rootA === rootB) {
      if (/^(co|com|net|org|gov|edu|ac)\.[a-z]{2}$/i.test(rootA)) {
        if (partsA.length < 3 || partsB.length < 3) return false;
        return partsA.slice(-3).join('.') === partsB.slice(-3).join('.');
      }
      return true;
    }
  }
  return false;
}

/**
 * Course-platform course URLs (v5.9.0): a Udemy course page is NOT a file and
 * not a single video — yt-dlp's extractor lists the whole curriculum and
 * downloads every lecture when allowed past `--no-playlist`. Auth rides on
 * the user's browser cookies (`access_token` cookie → Bearer header, the
 * extractor's documented path); DRM'd lectures are refused by yt-dlp itself
 * and surfaced by AiDM's classifier as a hard `drm` error. Enrolled-session
 * downloads only — AiDM never touches Widevine or paywalls.
 */
const COURSE_HOST_RE = /(^|\.)udemy\.com$/i;

function isCourseUrl(raw) {
  if (typeof raw !== 'string' || !/^https?:\/\//i.test(raw)) return false;
  try {
    const u = new URL(raw);
    if (!COURSE_HOST_RE.test(u.hostname)) return false;
    // The landing page, /learn/ player and /course/... all hit the same
    // extractor; /draft/ + /instructor/ are authoring tools, not content.
    return /^\/(?:course|draft|learn)\//.test(u.pathname);
  } catch (e) { return false; }
}

module.exports = {
  sanitizeEntryUrl,
  decodeAmpEntities,
  entryUrlWasRepaired,
  isSingleUseTokenUrl,
  isGmailAttachmentEntryUrl,
  isGmailAttachmentCdnUrl,
  hasSingleUseTokenParam,
  isSameRegistrableDomain,
  isLocalOrPrivateHost,
  isCourseUrl,
};
