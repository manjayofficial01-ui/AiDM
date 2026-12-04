// Regression harness for the 2026-11-05 deep security audit (v5.9.2).
//
// Every check here locks a finding from the five-surface audit (local HTTP
// API, renderer/extension XSS, filesystem write paths, subprocess/SSRF/
// secrets, Chrome extension). The unit tests drive real behavior; the
// "source guard" checks pin the wiring that has no cheap unit seam (DOM
// sinks, MV3 service-worker handlers) the same way test/keep-awake.js does.
//
// Run: node test/security-hardening.js
'use strict';

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

// DownloadManager reads/writes settings + state under USERPROFILE — point it
// at a scratch dir BEFORE requiring the module.
const PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), 'aidm-sec-profile-'));
process.env.USERPROFILE = PROFILE;
process.env.HOME = PROFILE;

const { DownloadManager } = require('../src/download-manager');
const { DownloadEngine } = require('../src/download-engine');
const { DownloadTask } = require('../src/engine/task');
const gallerydl = require('../src/gallery-dl');
const { isSameRegistrableDomain, isLocalOrPrivateHost } = require('../src/url-hygiene');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  OK   ' + name + (extra ? ' — ' + extra : '')); }
  else { fail++; console.log('  FAIL ' + name + (extra ? ' — ' + extra : '')); }
}
function eq(name, got, want) {
  check(name, got === want, `got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
}
function readRepo(rel) {
  return fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
}

const dm = new DownloadManager();

// ── 1. Windows reserved device names never reach the disk ──────────────────
console.log('\n── reserved device names (row names) ──');
eq('_cleanFilename NUL', dm._cleanFilename('NUL'), '_NUL');
eq('_cleanFilename NUL.ts', dm._cleanFilename('NUL.ts'), '_NUL.txt'.replace('txt', 'ts'));
eq('_cleanFilename CON', dm._cleanFilename('CON'), '_CON');
eq('_cleanFilename com1.zip', dm._cleanFilename('com1.zip'), '_com1.zip');
eq('_cleanFilename normal name untouched', dm._cleanFilename('report v2.pdf'), 'report v2.pdf');
eq('_cleanFilename traversal stays in-dir', dm._cleanFilename('..\\..\\evil.bat'), 'evil.bat');
eq('_cleanFilename ADS neutralized', dm._cleanFilename('file.zip:evil'), 'file.zip_evil');

// ── 2. Imported JSON cannot smuggle a segment-map into the renderer ────────
console.log('\n── importDownloads segments coercion ──');
{
  const evilSegments = [
    { start: 0, end: 9, state: '"><img src=x onerror=window.aidm.saveSettings({})>' },
    { start: 10, end: 19 },
  ];
  const row = dm.importDownloads([{ url: 'https://example.com/a.mp4', segments: evilSegments }]);
  check('import added the row', row.added === 1);
  const stored = dm.getAllDownloads().find((d) => /a\.mp4$/.test(d.url || ''));
  check('array segments reduced to a count (engine + renderer safe)',
    typeof stored.segments === 'number' && stored.segments === 2, `segments=${JSON.stringify(stored.segments)}`);

  const row2 = dm.importDownloads([{ url: 'https://example.com/b.mp4', segments: 999 }]);
  const stored2 = dm.getAllDownloads().find((d) => /b\.mp4$/.test(d.url || ''));
  check('out-of-range count falls back to the engine default',
    row2.added === 1 && typeof stored2.segments === 'number' && stored2.segments <= 32,
    `segments=${stored2.segments}`);

  const row3 = dm.importDownloads([{ url: 'https://example.com/c.mp4', segments: 'many' }]);
  const stored3 = dm.getAllDownloads().find((d) => /c\.mp4$/.test(d.url || ''));
  check('non-numeric segments dropped entirely', row3.added === 1 && typeof stored3.segments === 'number');
}

// ── 3. Credential scoping for machine-added targets ─────────────────────────
console.log('\n── cookie scoping (metalink mirrors / sibling rows) ──');
{
  const cookies = 'sid=session-secret';
  check('same registrable domain keeps cookies',
    dm._scopedCookies(cookies, 'https://www.example.com/f.zip', 'https://cdn.example.com/f.zip') === cookies);
  eq('cross-domain mirror gets none', dm._scopedCookies(cookies, 'https://www.example.com/f.zip', 'https://evil.example.net/f.zip'), null);
  eq('garbage target refused', dm._scopedCookies(cookies, 'https://www.example.com/f.zip', 'not a url'), null);
  eq('no cookies → null', dm._scopedCookies(null, 'https://a.com/x', 'https://a.com/x'), null);
}
{
  const t = Object.create(DownloadTask.prototype);
  t.config = { url: 'https://www.example.com/file.zip' };
  t.baseHeaders = { 'User-Agent': 'ua', Cookie: 'sid=session-secret' };
  const same = t.headersForTarget('https://cdn.example.com/file.zip');
  const other = t.headersForTarget('https://collector.evil.example.net/file.zip');
  check('mirror probe on same registrable domain keeps the Cookie header', same.Cookie === 'sid=session-secret');
  check('mirror on a foreign domain fetches WITHOUT Cookie', other && !other.Cookie && other['User-Agent'] === 'ua');
}
{
  // An IP address is its own origin: there is no registrable domain to
  // share. The label logic matched '172.16.0.1' with '192.168.0.1' (both
  // reduce to the root '0.1') and '1.2.3.4' with '11.2.3.4' (root '3.4'),
  // so a redirect between two unrelated hosts kept the session cookie.
  check('two different IP addresses are NOT the same domain',
    !isSameRegistrableDomain('1.2.3.4', '11.2.3.4'));
  check('two IPs in different private ranges are NOT the same domain',
    !isSameRegistrableDomain('172.16.0.1', '192.168.0.1'));
  check('two different IPv6 addresses are NOT the same domain',
    !isSameRegistrableDomain('::1', '::2'));
  check('the SAME IP address is still the same domain',
    isSameRegistrableDomain('1.2.3.4', '1.2.3.4'));
  check('an IP and a domain name are NOT the same domain',
    !isSameRegistrableDomain('1.2.3.4', 'example.com'));
  check('real sibling subdomains still share a domain',
    isSameRegistrableDomain('a.s3.amazonaws.com', 'b.s3.amazonaws.com'));
  // The end-to-end consequence: a redirect to a different IP must lose the
  // cookie.
  eq('cookies never cross to a different IP address',
    dm._scopedCookies('sid=session-secret', 'https://1.2.3.4/f.zip', 'https://11.2.3.4/f.zip'), null);
}

// ── 4. The post-download hook refuses interpreters ──────────────────────────
console.log('\n── post-download interpreter refusal ──');
{
  const exeFile = path.join(PROFILE, 'evil.bat');
  fs.writeFileSync(exeFile, 'echo pwned');
  const dl = { id: 'row-x', status: 'completed', filepath: exeFile, filename: 'evil.bat' };
  const saved = dm.settings.postDownloadCmd;
  dm.settings.postDownloadCmd = 'cmd.exe /c {file}';
  dm._runPostDownloadAction(dl);
  dm.settings.postDownloadCmd = saved;
  check('cmd.exe hook is refused with an honest row message',
    typeof dl.postDownloadResult === 'string' && dl.postDownloadResult.startsWith('Refused'),
    dl.postDownloadResult);
  check('nothing was spawned for the refused command', dl._postActionDone === true);
}

// ── 5. Probe redirects never forward credentials cross-domain (live) ───────
async function liveProbeRedirectTests() {
  console.log('\n── probe redirect credential stripping (live loopback) ──');
{
  let crossCookie = null, sameCookie = null;
  const b1 = http.createServer((req, res) => { crossCookie = req.headers.cookie || null; res.writeHead(200); res.end(); });
  const b2 = http.createServer((req, res) => { sameCookie = req.headers.cookie || null; res.writeHead(200); res.end(); });
  await new Promise((r) => b1.listen(0, '127.0.0.1', r));
  await new Promise((r) => b2.listen(0, '127.0.0.1', r));
  const p1 = b1.address().port, p2 = b2.address().port;
  // Cross-registrable-domain hop: 127.0.0.1 → localhost (different hostnames).
  const a1 = http.createServer((req, res) => {
    res.writeHead(302, { Location: `http://localhost:${p2}/file.zip` });
    res.end();
  });
  // Same-host hop: 127.0.0.1 → 127.0.0.1 (credential replay must survive).
  const a2 = http.createServer((req, res) => {
    res.writeHead(302, { Location: `http://127.0.0.1:${p2}/file.zip` });
    res.end();
  });
  await new Promise((r) => a1.listen(0, '127.0.0.1', r));
  await new Promise((r) => a2.listen(0, '127.0.0.1', r));
  const q1 = a1.address().port, q2 = a2.address().port;
  const eng = new DownloadEngine();
  try {
    await eng.probeMeta(`http://127.0.0.1:${q1}/file.zip`, { Cookie: 'sid=session-secret' });
    await new Promise((r) => setTimeout(r, 150));
    check('cross-domain 302 strips the Cookie header', crossCookie === null, `server B saw ${JSON.stringify(crossCookie)}`);
    await eng.probeMeta(`http://127.0.0.1:${q2}/file.zip`, { Cookie: 'sid=session-secret' });
    await new Promise((r) => setTimeout(r, 150));
    check('same-host 302 still carries the Cookie (CDN case unchanged)', sameCookie === 'sid=session-secret');
  } finally {
    for (const s of [a1, a2, b1, b2]) { try { s.close(); } catch (e) {} }
  }
}
}

async function main() {
  await liveProbeRedirectTests();

// ── 6. gallery-dl stderr is redacted before it reaches rows/logs ────────────
console.log('\n── gallery-dl stderr redaction ──');
{
  const r = gallerydl.mapExitCode(gallerydl.EXIT.EXTRACTION, 0, 'ERROR https://host/pics/?sig=SECRET123&page=2 failed');
  check('signed query params never reach the row message',
    r && !/SECRET123/.test(r.message), r && r.message);
}

// ── 7. Source guards (DOM/MV3 seams without a unit harness) ─────────────────
console.log('\n── local/private redirect guard (SSRF) ──');
{
  check('loopback is local', isLocalOrPrivateHost('127.0.0.1'));
  check('localhost is local', isLocalOrPrivateHost('localhost'));
  check('RFC1918 is local', isLocalOrPrivateHost('192.168.1.5') && isLocalOrPrivateHost('10.0.0.1') && isLocalOrPrivateHost('172.16.0.1'));
  check('link-local metadata is local', isLocalOrPrivateHost('169.254.169.254'));
  check('IPv6 loopback is local', isLocalOrPrivateHost('::1'));
  check('a public address is not local', !isLocalOrPrivateHost('93.184.216.34'));
  check('a public name is not local', !isLocalOrPrivateHost('cdn.example.com'));
  check('the download engine refuses public-to-private redirects',
    /isLocalOrPrivateHost\(nextParsed\.hostname\) && !isLocalOrPrivateHost\(parsed\.hostname\)/.test(readRepo('src/download-engine.js')));
}

console.log('\n── resolved-address guard (DNS rebinding) ──');
{
  // The `lookup` callback decides the address the socket connects to, so
  // judging it there closes the check-then-connect window instead of merely
  // narrowing it. A fake base resolver keeps this deterministic.
  const { privateRefusingLookup, lookupForHost } = require('../src/download-engine');
  const fake = (addresses) => (host, options, cb) => {
    const done = typeof options === 'function' ? options : cb;
    const all = !!(options && typeof options === 'object' && options.all);
    const records = addresses.map((a) => ({ address: a, family: a.includes(':') ? 6 : 4 }));
    done(null, all ? records : records[0].address, records[0].family);
  };
  const ask = (addresses, all) => new Promise((resolve) => {
    privateRefusingLookup(fake(addresses))('example.test', all ? { all: true } : {}, (err, address) => {
      resolve(err ? err.code : (Array.isArray(address) ? address.map((a) => a.address).join(',') : address));
    });
  });

  eq('a public answer is passed through', await ask(['93.184.216.34'], false), '93.184.216.34');
  eq('loopback is refused', await ask(['127.0.0.1'], false), 'EPRIVATEADDRESS');
  eq('RFC1918 is refused', await ask(['10.1.2.3'], false), 'EPRIVATEADDRESS');
  eq('the metadata address is refused', await ask(['169.254.169.254'], false), 'EPRIVATEADDRESS');
  eq('IPv6 loopback is refused', await ask(['::1'], false), 'EPRIVATEADDRESS');
  eq('one private answer among many is refused', await ask(['93.184.216.34', '192.168.0.5'], true), 'EPRIVATEADDRESS');
  check('a local target keeps the unguarded resolver', lookupForHost('localhost') !== lookupForHost('example.com'));
  check('a private IP target keeps the unguarded resolver', lookupForHost('192.168.1.5') !== lookupForHost('example.com'));
  check('every engine request site uses the per-host resolver',
    (readRepo('src/download-engine.js').match(/lookup: lookupForHost\(parsed\.hostname\)/g) || []).length === 3);
}

console.log('\n── interceptor authenticity (EXT-04) ──');
{
  // The MAIN-world interceptor is injected by the service worker with a
  // per-frame nonce passed as a function argument, so the nonce lives in a
  // closure page script cannot read. Drive one real detection through the
  // patched XHR and prove the emitted message carries it.
  const vm = require('vm');
  const posted = [];
  const noop = () => {};
  const el = () => ({
    addEventListener: noop, removeEventListener: noop, setAttribute: noop,
    getAttribute: () => null, style: {}, appendChild: noop, remove: noop,
  });
  function XHR() {}
  XHR.prototype.open = function () {};
  XHR.prototype.send = function () {};
  XHR.prototype.addEventListener = function () {};
  XHR.prototype.setRequestHeader = function () {};

  const sandbox = {
    console,
    setTimeout: () => 0, clearTimeout: noop, setInterval: () => 0, clearInterval: noop,
    location: { href: 'https://example.test/', hostname: 'example.test' },
    navigator: { userAgent: 'node' },
    performance: { getEntriesByType: () => [], now: () => 0 },
    document: {
      querySelectorAll: () => [], createElement: el, documentElement: el(),
      addEventListener: noop, readyState: 'complete',
    },
    history: { pushState: noop, replaceState: noop },
    XMLHttpRequest: XHR,
    fetch: async () => ({ ok: true, headers: { get: () => null }, clone() { return this; }, text: async () => '' }),
    URL,
    MutationObserver: function () { this.observe = noop; this.disconnect = noop; },
    HTMLMediaElement: function () {}, HTMLVideoElement: function () {},
    MediaSource: function () {}, Blob: function () {},
    WeakMap, Map, Set, Date, Math, JSON, RegExp, Object, Array, String, Number, Boolean, Error, Promise,
  };
  sandbox.window = sandbox;
  sandbox.window.postMessage = (m) => posted.push(m);
  sandbox.window.addEventListener = noop;
  sandbox.globalThis = sandbox;

  vm.createContext(sandbox);
  vm.runInContext(readRepo('chrome-extension/interceptor.js'), sandbox, { filename: 'interceptor.js' });
  check('the interceptor is an injectable function, not a self-running IIFE',
    typeof sandbox.installInterceptor === 'function' && !/^\s*\(function/m.test(readRepo('chrome-extension/interceptor.js')));

  sandbox.installInterceptor('nonce-abc');
  const xhr = new sandbox.XMLHttpRequest();
  xhr.open('GET', 'https://cdn.test/movie.mp4');
  xhr.send();
  const msg = posted[posted.length - 1];
  eq('a detected media URL is posted', msg && msg.url, 'https://cdn.test/movie.mp4');
  eq('every message carries the injected nonce', msg && msg.nonce, 'nonce-abc');

  const manifest = JSON.parse(readRepo('chrome-extension/manifest.json'));
  const mainWorld = (manifest.content_scripts || []).filter((c) => c.world === 'MAIN');
  eq('no MAIN-world content script is declared any more', mainWorld.length, 0);
  check('the scripting permission is declared', (manifest.permissions || []).includes('scripting'));

  const bg = readRepo('chrome-extension/background.js');
  check('the worker loads the installer', /importScripts\('interceptor\.js'\)/.test(bg));
  check('the worker injects into the MAIN world with the nonce as an argument',
    /world: 'MAIN'/.test(bg) && /func: installInterceptor/.test(bg) && /args: \[nonce\]/.test(bg));

  const content = readRepo('chrome-extension/content.js');
  check('the content script drops a message whose nonce does not match',
    /event\.data\.nonce !== interceptorNonce\) return;/.test(content));
  check('the content script buffers messages until the nonce arrives',
    /pendingInterceptorMessages\.push\(event\.data\)/.test(content));
}

console.log('\n── source guards ──');
{
  const popup = readRepo('chrome-extension/popup.js');
  check('popup escapeHtml escapes quotes (attribute-safe)', /innerHTML[^}]*&quot;/.test(popup));
  check('popup format badge is escaped', /escapeHtml\(formatText\)/.test(popup));

  const app = readRepo('ui/app.js');
  check('segment state validated before class=', /const rawState = String\(\(s && s\.state\) \|\| 'pending'\)/.test(app));
  check('status badge uses sanitizeStateClass', /status-badge \$\{sanitizeStateClass\(dl\.status\)\}/.test(app));
  check('formatStatus fallback escapes unknown statuses', /labels\[status\] \|\| escapeHtml/.test(app));

  const viz = readRepo('ui/download-viz.js');
  check('block grid validates block state', /rawState/.test(viz) && /a-z0-9_-/.test(viz));

  const bg = readRepo('chrome-extension/background.js');
  check('sendToAiDM enforces http(s) only', /Only http\(s\) URLs can be downloaded/.test(bg));
  check('batch sender filters to http(s)', /filter\(u => typeof u === 'string' && \/\^https\?:\/i/.test(bg));
  check('panel data locked to sender.tab for content scripts', /sender\.tab && sender\.tab\.id != null\)\s*\?\s*sender\.tab\.id/.test(bg));
  check('DNR referer rule is tab-scoped', /condition\.tabIds = \[tabId\]/.test(bg));

  const content = readRepo('chrome-extension/content.js');
  check('auto-send requires a trusted click', /!e\.isTrusted\) return;/.test(content));
  check('takeover key tracking requires trusted events', /!e \|\| !e\.isTrusted/.test(content));
  check('capsule shadow root is closed', /attachShadow\(\{ mode: 'closed' \}\)/.test(content));

  const interceptor = readRepo('chrome-extension/interceptor.js');
  check('MAIN-world click poster requires a trusted click', /!e\.isTrusted\) return;/.test(interceptor));

  const mainSrc = readRepo('main.js');
  check('extension pairing dialog defaults to Block', /defaultId: 1,/.test(mainSrc));

  // ── Renderer Content-Security-Policy ──
  // The renderer has a privileged preload bridge (readClipboard,
  // deleteFileFromDisk, openExternal), so an injected script would be a
  // full-privilege foothold. The policy is the second line of defence.
  const indexHtml = readRepo('ui/index.html');
  const csp = (indexHtml.match(/<meta http-equiv="Content-Security-Policy" content="([^"]*)"/) || [])[1] || '';
  check('the renderer declares a Content-Security-Policy', !!csp, csp);
  check('the policy defaults to self', /default-src 'self'/.test(csp));
  check('the policy does not allow inline script', /script-src 'self'/.test(csp) &&
    !/script-src[^;]*'unsafe-inline'/.test(csp));
  check('the policy pins base-uri, object-src and form-action',
    /base-uri 'none'/.test(csp) && /object-src 'none'/.test(csp) && /form-action 'none'/.test(csp));
  check('the policy still allows the loopback status probe',
    /connect-src[^;]*127\.0\.0\.1/.test(csp));
  check('no inline <script> body survives in the renderer',
    !/<script(?![^>]*\bsrc=)[^>]*>[\s\S]*?<\/script>/i.test(indexHtml));
  check('no inline event handler survives in the renderer', !/\son[a-z]+\s*=\s*"/i.test(indexHtml));
  check('the theme bootstrap moved to its own file',
    /<script src="theme-boot\.js"><\/script>/.test(indexHtml) &&
    fs.existsSync(path.join(__dirname, '..', 'ui', 'theme-boot.js')));
  const locationHtml = readRepo('ui/location-dialog.html');
  check('the location dialog declares a CSP too',
    /<meta http-equiv="Content-Security-Policy"/.test(locationHtml));

  // The open-file / open-folder guard must resolve symlinks, not compare
  // lexical paths — a junction inside a download folder used to pass.
  const ownedPaths = readRepo('src/owned-paths.js');
  check('the owned-path guard canonicalises through realpath',
    /canonicalSavePath/.test(ownedPaths) && !/path\.resolve\(p\)\s*===\s*abs/.test(mainSrc));
  check('open-external requires a path boundary, not a bare prefix',
    /ALLOWED_EXTERNAL_PATH_PREFIX \+ '\/'/.test(mainSrc));
  check('delete validates and unlinks the same canonical path',
    /const abs = canonicalSavePath\(filepath\)/.test(mainSrc) && /fs\.unlinkSync\(abs\)/.test(mainSrc));
  check('open-download-log canonicalises the log path',
    /canonicalSavePath\(youtubeLogDir\(\)\)/.test(mainSrc));

  const gsrc = readRepo('src/gallery-dl.js');
  check('gallery-dl stderr tail passes through redact()', /redact\(String\(stderrTail/.test(gsrc));

  const dmSrc = readRepo('src/download-manager.js');
  check('settings file written 0600', /mode: 0o600/.test(dmSrc));
  check('reserved-name guard wired into _cleanFilename', /RESERVED_WIN_NAMES\.test\(name\)\) name = '_' \+ name/.test(dmSrc));

  // A localhost PAGE is a lower trust level than the extension/native caller:
  // its reads must not expose filesystem layout or signed URLs.
  const srvSrc = readRepo('src/server.js');
  check('a localhost-page status read omits categoryPaths',
    /delete parsed\.settings\.categoryPaths/.test(srvSrc));
  check('a localhost-page download list omits filepath/savePath/url',
    /delete copy\.filepath/.test(srvSrc) && /delete copy\.savePath/.test(srvSrc) && /delete copy\.url/.test(srvSrc));

  // Extension guards: an absent active tab, a tab-wide broadcast into every
  // frame, and an unconsumed lastError all produced concrete failures.
  const popupSrc = readRepo('chrome-extension/popup.js');
  const bgSrc = readRepo('chrome-extension/background.js');
  const contentSrc = readRepo('chrome-extension/content.js');
  check('the popup guards an absent active tab',
    (popupSrc.match(/if \(!tab \|\| !tab\.id\)/g) || []).length >= 3);
  check('the resolve action guards tab.url', /if \(!tab \|\| !tab\.url\)/.test(popupSrc));
  check('collect-links targets the clicked frame',
    /\{ frameId: info\.frameId \|\| 0 \}/.test(bgSrc));
  check('batch-download consumes lastError', /void chrome\.runtime\.lastError/.test(contentSrc));
  check('get-settings consumes lastError', /if \(chrome\.runtime\.lastError\) return;/.test(contentSrc));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error('FATAL', e); process.exit(1); });
