# Bug-hunt report — AiDM 6.1.0

**Date:** 2026-11-30
**Scope:** the whole `aidm/` project — Electron main process, the local HTTP API,
the next-gen download engine, the Chrome MV3 extension, the renderer UI, the MCP
bridge, the tools and the test suite.
**Method:** deep read of every source file, four parallel focused audits, targeted
proof scripts, and a full test-suite baseline before and after.

---

## 1. Project profile

| | |
|---|---|
| Runtime | Electron 45, Node 25, plain CommonJS, no TypeScript compiler, no linter |
| Entry points | `main.js` (Electron main), `preload.js` / `preload-location.js` (IPC bridges), `ui/index.html` (renderer), `chrome-extension/` (MV3), `tools/aidm-mcp.js`, `tools/aidm-remote.js` |
| Size | 78 files under `src/` (~1.1 MB), 125 test suites under `test/` |
| Local API | `http://127.0.0.1:18765` — extension ↔ app, with a remote device-code mode for headless nodes |
| Risk areas | the local HTTP API's origin/host/token gates, the engine's byte-range and resume logic, the subprocess surface (yt-dlp / gallery-dl / FFmpeg), the renderer's DOM sinks, the file-write paths |

**Baseline before any change:** `122/122` suites passed in 117.2 s — but only with
`openssl` on `PATH` (see finding 1).

---

## 2. Findings

Severity reflects impact on the user's data, the machine, or the app's security
boundary. Confidence is whether the defect was *proven*, not inferred.

**20 findings, all fixed.** They are grouped by severity below, so the numbers
do not run in reading order — this index does:

| № | Severity | Finding |
|---|---|---|
| 1 | High | A paused torrent never resumed |
| 2 | High | Pause did nothing for gallery, course, HLS and DASH rows |
| 3 | Medium | A stale progress tick could strand a queued row |
| 4 | Medium | A weekly schedule could vanish for a week |
| 5 | Medium | Cancelling a torrent orphaned its data |
| 6 | Medium | Revoking remote access could be undone by a stale dialog |
| 7 | Low | The test suite aborted at suite 52 on a stock Windows machine |
| 8 | Low | `open-file` / `open-folder` compared lexical paths |
| 9 | Low | No Content-Security-Policy on the renderer |
| 10 | Low | A stale child process could disable app-aware bandwidth |
| 11 | Low | A multi-file metalink downloaded one file at a time |
| 12 | Low | `open-external` accepted any path starting with the allowed prefix |
| 13 | Info | Unescaped IPC values and a no-op escape fallback |
| 14 | Info | The completion flourish's marker grew without bound |
| 15 | Info | The extension was told the user's local folder paths for nothing |
| 16 | Info | Dead code and a stale comment |
| 17 | Medium (security) | Session cookies crossed to a different host on redirect |
| 18 | Medium (security) | Signed URLs landed in the MCP audit log in cleartext |
| 19 | Medium (engine) | A piece manifest that did not cover the file was reported as "verified" |
| 20 | Medium (engine) | An abandoned response body kept its connection stuck |

Six further defects were found, verified and **deliberately left alone** — they
are listed with the reasoning in section 3.

### High

#### 1. A paused torrent never resumed
* **Where:** `src/torrent-engine.js:165` (`start()` re-attach branch), reached from `src/download-manager.js:2855`
* **Confidence:** Confirmed — proven with a fake WebTorrent client
* **What happens:** Pausing a magnet called `torrent.pause()` and set the row to
  *Paused*. Resuming re-entered `TorrentEngine.start()`, whose "re-attach to the
  live torrent" branch returned **without lifting the pause**. The row flipped to
  *Downloading* at 0 B/s while the swarm never moved again. `TorrentEngine.resume()`
  — the method that would have fixed it — had no call site anywhere in the project.
* **Fix:** re-attaching now calls `existing.torrent.resume()` (idempotent in
  WebTorrent: `paused = false; _drain()`).
* **Regression test:** `test/torrent.js` — verified to fail without the fix.

#### 2. Pause did nothing for gallery, course, HLS and DASH rows
* **Where:** `src/download-manager.js:2833`
* **Confidence:** Confirmed
* **What happens:** `pauseDownload()` flipped a row with no engine state to
  *Paused* only when `dl.provider === 'youtube'`. But `provider` is **only ever**
  set to `'youtube'` — gallery (gallery-dl), course (yt-dlp `--yes-playlist`),
  HLS and DASH rows carry no provider at all. Their abort watchers all key off
  `status === 'paused'`, so the child process kept downloading and the row could
  not be resumed either.
* **Fix:** the condition is now `connecting || queued || downloading` for any row
  without engine state (torrents return earlier in the function).
* **Regression test:** `test/queue-pause.js` (new).

### Medium

#### 3. A stale progress tick could strand a queued row
* **Where:** `src/download-manager.js:781` and `:935`
* **Confidence:** Confirmed
* **What happens:** `ACTIVE_OVERRIDABLE` included `'queued'`, so a tick arriving
  after a row was re-queued promoted it to `'downloading'`. A queued row has no
  engine task — `_startDownload()` sets `'connecting'` synchronously — so such a
  tick is always stale. The phantom status consumed a concurrency slot while
  `_fillQueue()` only ever starts rows whose status is exactly `'queued'`. The row
  sat at 0 % forever and the UI showed a Pause button (Resume only appears for
  *paused*/*error*).
* **Fix:** `'queued'` removed from the set; the set was hoisted to one
  module-level constant so the HTTP and torrent handlers can no longer drift.

#### 4. A weekly schedule could vanish for a week
* **Where:** `src/scheduler.js:85` and `:94` (`computeNextRun`)
* **Confidence:** Confirmed — measured over every hour of 2026 in `America/New_York`
* **What happens:** the next-run calculation advanced by 24 h of **absolute** time.
  Across a DST change that is 23 h or 25 h of wall-clock time:
  * a daily 03:00 schedule reported its next run at 04:00 — **42 mismatching hours a year**;
  * a weekly schedule could report **no upcoming run at all** — the schedule
    disappeared from the Settings › Scheduler list for a week while still armed
    and still firing — **6 null-returning hours a year**, worst delta a full 7 days.
* **Fix:** `addCalendarDays()` advances by calendar fields, so the local wall
  clock is preserved. Measured after the fix: **0 mismatching hours**.
* **Regression test:** `test/scheduler-dst.js` (new, 11 checks).

#### 5. Cancelling a torrent orphaned its data
* **Where:** `src/download-manager.js:2899`
* **Confidence:** Confirmed
* **What happens:** `cancelDownload()` called `torrent.remove(id)` with no
  `deleteFiles`, so `destroyStore: false` — the swarm's chunk store stayed on disk
  while the row was deleted. The user clicked Cancel, the bytes stayed, and
  nothing in the list could manage them. The HTTP engine already had the right
  rule: `task.cancel({ deleteFiles: !isCompleted })`.
* **Fix:** Cancel now follows the same rule — an in-flight download discards its
  partial data, a finished one keeps its files. The MCP `cancel_download`
  response also stopped claiming `filesKept: true` unconditionally.

#### 6. Revoking remote access could be undone by a stale dialog
* **Where:** `src/remote-access.js:109` (`revokeAll`)
* **Confidence:** Confirmed — proven with a script
* **What happens:** "Revoke remote tokens" in Settings › Trust killed every
  issued token but left **pending pairing requests** alive. A client whose
  native approval dialog was still open could be approved afterwards and mint a
  fresh token — so a user who believed they had cut off remote access was still
  granting it by answering the stale dialog.
* **Fix:** revoking now invalidates every outstanding pairing request too.

### Low

#### 7. The test suite aborted at suite 52 on a stock Windows machine
* **Where:** `test/http2-transport.js:23`, `test/transport-tls.js:47`
* **Confidence:** Confirmed — reproduced
* **What happens:** two TLS suites shell out to `openssl` to mint a self-signed
  certificate. With OpenSSL off `PATH` the spawn threw `ENOENT` at module load,
  and because `test/run-all.js` stops at the first failing suite, **the remaining
  70 suites never ran**. A missing dev tool turned the whole suite into a
  green-or-nothing result instead of a real one.
* **Fix:** `test/_openssl.js` resolves OpenSSL from `PATH` **or** the Git for
  Windows install, and skips loudly when it is genuinely absent. The suites now
  run (17 + 8 checks) with no `PATH` change on this machine.

#### 8. `open-file` / `open-folder` compared lexical paths
* **Where:** `main.js:904` (`isAiOwnedPath`)
* **Confidence:** Confirmed — proven with a real Windows junction
* **What happens:** the guard used `path.resolve()`, which is purely lexical and
  never touches the filesystem. A junction planted **inside** a configured
  download folder but pointing somewhere else on the disk passed every
  containment check, and the shell then opened the link's target. The sibling
  `delete-file-from-disk` handler already resolved through `realpath`.
* **Fix:** the guard moved to `src/owned-paths.js` (new, pure and testable) and
  resolves every path through `canonicalSavePath()`.
* **Proof:** before — `lexical check would ACCEPT: true`; after — `false`.
* **Regression test:** `test/owned-paths.js` (new, 16 checks, creates a real junction).

#### 9. No Content-Security-Policy on the renderer
* **Where:** `ui/index.html`
* **Confidence:** Confirmed
* **What happens:** the renderer loads a privileged preload bridge
  (`readClipboard`, `deleteFileFromDisk`, `openExternal`, `addDownload`). Any
  script injected into that document would have full access to it. No injection
  exists today, so this is defence in depth — but there was no second line of
  defence at all.
* **Fix:** a strict CSP (`default-src 'self'; script-src 'self'; …`). This
  required moving the inline theme bootstrap to `ui/theme-boot.js` and replacing
  the inline `onclick` on the pending chip with a listener in `app.js`.
* **Verification:** an Electron harness loaded the real page and reported
  **zero CSP violations**, all three scripts loaded, the theme applied, and the
  relocated chip handler still selects the *pending* category on click.
  (`script-src 'self'` was verified to allow `file://` subresources first.)

#### 10. A stale child process could disable app-aware bandwidth
* **Where:** `src/bandwidth-watch.js:85`
* **Confidence:** Likely
* **What happens:** `stop()` killed the `typeperf` child but left its `exit`
  listener attached. If `start()` ran before that exit event landed, the stale
  exit marked the **new** watch unavailable — killing the feature for the rest
  of the session while its process kept running.
* **Fix:** the handler now compares the exiting child against the current one.

#### 11. A multi-file metalink downloaded one file at a time
* **Where:** `src/download-manager.js:3674` (`_expandMetalink`)
* **Confidence:** Confirmed
* **What happens:** the sibling files were queued but nothing started them until
  the parent finished.
* **Fix:** the queue is kicked after the siblings are queued. `queueDownload()`
  itself deliberately still does **not** kick it — the MCP bridge's
  `start: false` depends on that.

#### 12. `open-external` accepted any path starting with the allowed prefix
* **Where:** `main.js:1158`
* **Confidence:** Confirmed
* **What happens:** `/manjayofficial01-ui/AiDM-evil` passed the prefix check, so
  a repository whose name merely extends the allowed one was openable. The code
  comment claimed the allowlist was checked "by parsed host + path, not by string
  prefix", which did not hold for the path.
* **Fix:** the path must equal the allowed repo or start with it **plus a slash**.

### Medium (security) — found by the cancelled audits' leftover probes

The two audit passes that stalled left probe scripts behind. Running them
surfaced two defects that the reports would otherwise have missed.

#### 17. Session cookies crossed to a different host on redirect
* **Where:** `src/url-hygiene.js:200` (`isSameRegistrableDomain`)
* **Confidence:** Confirmed
* **What happens:** the function decides whether `Cookie` / `Authorization` may
  survive a redirect (RFC 6265 / Fetch §4.4). It reduced both hosts to their
  **last two labels** and compared those — so `172.16.0.1` and `192.168.0.1`
  both became the root `0.1`, and `1.2.3.4` and `11.2.3.4` both became `3.4`.
  Two unrelated hosts were treated as the same domain, and the session cookie
  was **forwarded to them**. The guard is used in five credential-stripping
  sites: the `robustFetch` redirect, the plain-GET probe, the DoH fetch, the
  HTTP/2 fetch, the audio-track merge and the metalink mirror scoping.
* **Fix:** an IP address is its own origin — there is no registrable domain to
  share, so only an exact match counts. The check runs *before* the port is
  stripped, because the strip pattern would turn `::1` and `::2` into the same
  `::`.
* **Regression test:** `test/security-hardening.js` (cookie-scoping section).

#### 18. Signed URLs landed in the MCP audit log in cleartext
* **Where:** `src/mcp/audit.js:36` (`redactUrl`), `src/mcp/bridge-server.js:329`
* **Confidence:** Confirmed
* **What happens:** the bridge audits `err.message` on every failed command.
  `redactUrl` only redacted a string that was *entirely* a URL — so
  `failed https://cdn/x.zip?token=SECRET` kept the token in cleartext in the
  audit log on disk. An **object** detail was never redacted at all: it was
  only length-capped and stripped of control characters.
* **Fix:** every URL embedded in the text is now redacted (the surrounding
  words survive), and object details get the same treatment.
* **Regression test:** `test/mcp-server.js` (audit-log section).

### Medium (engine)

#### 19. A piece manifest that did not cover the file was reported as "verified"
* **Where:** `src/engine/checksum.js:220` (`verifyPieceRanges`), reached from
  `src/engine/task.js:823`
* **Confidence:** Confirmed — proven end to end (the download completed and the
  final file was written)
* **What happens:** the piece manifest is a server-supplied list of hashes
  (metalink `<pieces>` → `src/metalink.js:142` → `src/download-manager.js:3673`).
  `normalizePieceManifest()` rejects a manifest whose hash count disagrees with
  the file size and returns `null` — but `verifyPieceRanges()` read that `null`
  as "there is nothing to check" and returned `{ ok: true, badPieces: [] }`.
  The engine's test was `if (!verification.ok)`, so a manifest that covered
  **none** of the file counted as a successful verification: the row was
  finalized, the file was renamed into place, and the metrics recorded zero bad
  pieces. Not one byte had been hashed.
  The mismatch is easy to hit: the count check compares
  `ceil(size / pieceLengthBytes)` with the number of hashes, so a manifest that
  lists one hash too few — or one too many — turned the whole integrity check
  into a no-op.
* **Fix:** `verifyPieceRanges()` now separates "there is nothing to check"
  (no manifest, or no known size — nothing is claimed) from "the manifest does
  not cover this file" (**not** a pass). The engine reports the latter as a
  failed task with an explicit message: a broken manifest cannot be repaired by
  re-downloading bytes, so it is not repairable.
* **Regression test:** `test/engine-pieces.js` — verified to fail without the
  fix (5 checks).

#### 20. An abandoned response body kept its connection stuck
* **Where:** `src/engine/worker.js:203` (the `finally` of the read loop)
* **Confidence:** Confirmed — proven with a per-connection probe against the
  real download path
* **What happens:** when the ramp controller splits a segment while its
  response is already streaming, `segment.end` shrinks mid-flight and the write
  loop stops at the new end — the code says so itself ("A split may have
  shrunk segment.end mid-flight"). The rest of the response body is never read,
  but the `finally` block cancelled the reader only when the segment had **not**
  finished. The body of a *successful* segment was therefore left undrained.
  An undrained body keeps the socket out of the connection pool and half-open
  until the server times it out: the download completed and the file was
  byte-correct, while the connection stayed stuck and could not be reused — the
  next request had to open another one.
  This needs no misbehaving server. The engine's own split causes it.
* **Fix:** the reader is now cancelled whenever the body was not read in full —
  the bytes actually pulled out of the body are compared with the length the
  server promised (uncapped, unlike the per-segment promise). A body that was
  read in full is left alone, so the connection is still reused on the normal
  path (a 64 KB download still serves its probe and its transfer over one
  socket).
* **Regression test:** `test/worker-drain.js` (new) — verified to fail without
  the fix.

### Info

#### 13. Unescaped IPC values and a no-op escape fallback
* **Where:** `ui/app.js:970` (`connChipHtml`), `ui/download-viz.js:256`, `:270`
* **Fix:** connection counts are coerced to numbers; the viz helpers now use the
  same escaping fallback as `blockGridHtml` instead of `String(s)`.

#### 14. The completion flourish's marker grew without bound
* **Where:** `ui/app.js:873`
* **Fix:** the id is now purged when the row is removed.

#### 15. The extension was told the user's local folder paths for nothing
* **Where:** `chrome-extension/background.js:2337`
* **Fix:** `check-connection` now returns only what the popup reads
  (`connected`, `intercepted`); the `settings` object carried `categoryPaths`
  — the user's local download folders — and was never used.

#### 16. Dead code and a stale comment
* `ui/app.js` — `updateLocalRow` had no call site; removed.
* `ui/styles.css` — `.speed-label` and `.settings-hint.is-error` matched
  nothing; removed.
* `src/js-runtime.js` — `cachedJsRuntime` had no call site; removed.
* `src/metalink.js` — `metalinkRequestOptions` had no call site (the fetch
  builds its own options inline); removed.
* `src/download-manager.js:1361` — a comment claimed `'pending-approval'` was
  *not* in the progress-override set when it was; corrected.

---

## 3. Reported but deliberately not changed

These are real inconsistencies with no safe, net-positive fix. Changing them
would have traded a real risk for a worse one.

| Finding | Why it was left alone |
|---|---|
| **The remote device-code token could escape its endpoint allowlist** — the one thing worth double-checking in the v6.1.0 design. | Checked directly with a probe over 19 route shapes, including `/api/approve/`, `/api/approve?x=1`, `//api/approve`, `/api/approve/../approve` and `/api/%61pprove`: **every** out-of-scope route answered `403 remote-scope-denied` with a valid token, and the allowlisted queue routes answered 200. No bypass. |
| **The MAIN→ISOLATED `postMessage` channel is unauthenticated** (`chrome-extension/interceptor.js:59` → `chrome-extension/content.js:1560`). Any script running in the page's MAIN world can post `{source:'aidm-interceptor', type:'media-url', url:…}` and the content script accepts it as a sniffed media URL; it can likewise trigger the on-demand player-source extraction the extension performs for it. | A shared secret would not fix it: the MAIN world *is* the page's own world, so the page can read any DOM attribute, `window` property or injected script — nothing there is secret from the page. Impact is bounded: an injected URL must still pass `looksLikeMedia()`, and the download manager applies its own URL and path validation on top (no XSS, no traversal). The residual risk is a page feeding the extension attacker-chosen URLs (spoofed "media" rows) or reading the player sources the extension extracts — a nuisance, not a boundary break. |
| **`get-panel-data` returns the global `sent` and `meta` sets** (`chrome-extension/background.js:2380`) while scoping `streams` to the tab — a scope inconsistency against the handler's own comment. | No security impact: the extension's own content script receives it, and the page cannot read the content script's variables. Scoping `sent` to the tab's *sniffed* streams would break the "✓ In AiDM" badge for media the content script detected but the network sniffer never saw — a real regression for a cosmetic gain. |
| **`--elevation-2`, `--focus-ring`, `--radius-sm` are declared but never read** (`ui/styles.css`). | False positive: `test/ui-states.js:53` pins them as a documented token contract (AUD-017), and the token names are mirrored in the extension's popup and capsule. Removing them would break the contract test. |
| **`computeNextRun` can return `null` for a *one-shot* schedule in the past** — already the documented, intended behaviour (`src/scheduler.js:17`). | Not a defect. |
| **The MCP URL guard has a DNS-rebinding window** (`src/mcp/safety.js:332`, `src/mcp/bridge-server.js:396`). `checkUrl()` resolves the host and judges every returned address, but the desktop fetches the URL **later**, with a fresh resolution. A hostile resolver with a short TTL could answer the check with a public address and the download with `127.0.0.1`. | Bounded and not fixable cheaply: pinning the resolved IP into the fetch breaks TLS SNI and certificate validation for every host. The guard still refuses private *literals*, blocked host names and metadata addresses, and the bridge is opt-in, token-protected and rate-limited. Worth knowing, not worth a risky change. |
| **The desktop's URL hygiene does not block private hosts** (`src/url-hygiene.js:59`). Only the MCP bridge runs the private-address guard; a paired extension can ask the desktop to fetch a LAN or loopback URL. | Correct for a download manager: the user's own extension downloading from any host the browser can reach is the product's purpose, and the resulting row is visible in the list. The MCP bridge is the surface that needed the stricter rule, because there the URL comes from a language model. |

---

## 4. Verification

| Check | Result |
|---|---|
| Baseline before changes | `122/122` suites, 117.2 s (with `openssl` on `PATH`) |
| Full suite after changes | **`126/126` suites**, 113.5 s — 4 new suites added, no regressions |
| `npm test` with no `PATH` modification | **passes** (before: aborted at suite 52) |
| Electron renderer harness (real page, real preload) | 0 CSP violations; scripts, theme and chip handler all working |
| `test/security-hardening.js` | 40 → **58** checks, all passing |
| `test/mcp-server.js` | **163** checks, all passing |
| `test/queue-pause.js` (new) | 9 checks |
| `test/scheduler-dst.js` (new) | 11 checks |
| `test/owned-paths.js` (new) | 16 checks, incl. a real Windows junction |
| `test/worker-drain.js` (new) | 5 checks; the new one fails without the fix |
| `test/engine-pieces.js` | 9 → **14** checks; the 5 new ones fail without the fix |
| `test/torrent.js` | 31 → 33 checks; the new one fails without the fix |
| `test/remote-node.js` | 8 → 9 checks; the new one fails without the fix |
| `node --check` on every changed file | clean |

Every fix was applied as a minimal, root-cause change. Where a fix is covered by
a regression test, the test was confirmed to **fail before the fix and pass
after** — torrent resume, remote revoke, queued-row stranding, the piece
manifest and the abandoned-body connection — or was proven with a before/after
script (DST schedule, junction escape).

---

## 5. Change inventory

**Modified (32):** `CHANGELOG.md`, `chrome-extension/background.js`, `main.js`,
`src/bandwidth-watch.js`, `src/download-manager.js`, `src/engine/checksum.js`,
`src/engine/task.js`, `src/engine/worker.js`, `src/js-runtime.js`,
`src/mcp/audit.js`, `src/mcp/bridge-server.js`, `src/metalink.js`,
`src/remote-access.js`, `src/save-paths.js`, `src/scheduler.js`,
`src/torrent-engine.js`, `src/url-hygiene.js`,
`test/engine-pieces.js`, `test/http2-transport.js`, `test/mcp-server.js`,
`test/remote-node.js`, `test/security-hardening.js`,
`test/torrent.js`, `test/transport-tls.js`, `test/trust-hardening.js`,
`test/upgrade-hardening.js`, `test/youtube-resolver.js`,
`ui/app.js`, `ui/download-viz.js`, `ui/index.html`, `ui/location-dialog.html`,
`ui/styles.css`

**Added (8):** `docs/BUG-HUNT-REPORT-2026-11-30.md`, `src/owned-paths.js`,
`ui/theme-boot.js`, `test/_openssl.js`, `test/owned-paths.js`,
`test/queue-pause.js`, `test/scheduler-dst.js`, `test/worker-drain.js`

Three existing tests asserted the *old* source text rather than the behaviour
(`test/youtube-resolver.js` pinned the `provider === 'youtube'` pause check that
**was** the bug; `test/trust-hardening.js` pinned the inline theme script that
the CSP had to move; `test/upgrade-hardening.js` pinned the bare path-prefix
check that finding 12 replaced). All three were updated to assert the
corrected behaviour, and each new behavioural suite covers the same ground for
real.

---

## 6. Not checked / out of scope

* `node_modules/`, `dist*/`, and all electron-builder output.
* Live network behaviour — real CDN downloads, real yt-dlp runs, real WebTorrent
  swarms. Every proof here is local and deterministic.
* The resolvers' own parsing (`facebook-resolver.js`, `filehost-resolver.js`,
  `streamtape-resolver.js`, `google-drive-resolver.js`) beyond their entry points.
* The tarball/zip extraction of the app's own installer.
* Two audit passes — one over the engine core (`src/engine/task.js`, `worker.js`,
  `segments.js`, `file-writer.js`, `control-file.js`, `checksum.js`,
  `restore-verify.js`) and one over the local-API/MCP security surface — were
  still running when this report was written and were stopped without a result.
  **No finding rests on their opinion.** The parts of both areas that carried
  the highest risk were checked directly instead: the engine's byte-range
  convention (`Segment.end` is inclusive; `Range: bytes=from-end`;
  `wanted = end - from + 1`; a 200 answer to a ranged request raises
  `RANGE_UNSUPPORTED` rather than writing a whole body at a segment offset) and
  the local API's gates (host gate, origin gate, per-endpoint rate limiters, the
  remote token's endpoint allowlist and the device-code approval flow).
* The two stalled audits left three probe scripts behind. All of them were run
  and read, and each one earned its place: the route-shape probe found no
  bypass but proved the remote-token scope gate holds (19 route shapes, all
  refused); the pollution/redaction probe found findings 17 and 18; and the
  engine probe found finding 19 and led to finding 20.
* `src/engine/restore-verify.js` and `src/engine/control-file.js` were read but
  not exercised against a corrupted restore.
