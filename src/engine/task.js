// @ts-check
const { randomUUID } = require('crypto');
const { EventEmitter } = require('events');
const { mkdir, rm, rename, utimes } = require('fs/promises');
const { join, resolve } = require('path');
const { normalizePieceManifest, verifyChecksum, verifyPieceRanges } = require('./checksum');
const { controlFilePath, loadControlFile, removeControlFile, saveControlFile } = require('./control-file');
const { DownloadError, toDownloadError } = require('./errors');
const { SegmentFileWriter } = require('./file-writer');
const { MirrorPool } = require('./mirrors');
const { basicAuthHeader, ensureExtension, filenameFromUrl, probeRemote, sanitizeFilename, splitCredentials } = require('./probe');
const { isSameRegistrableDomain } = require('../url-hygiene');
const { TokenBucket } = require('./rate-limiter');
const { DEFAULT_RETRY_POLICY, backoffDelay } = require('./retry');
const { SegmentManager } = require('./segments');
const { findUnwrittenSegments, demoteSegments } = require('./restore-verify');
const { RampController, dynamicMinSplitBytes } = require('./ramp-controller');
const { SpeedMeter } = require('./speed');
const { DEFAULT_TASK_DEFAULTS } = require('./types');
const { Deferred, clamp, fileExists, fileSize, uniquePath } = require('./utils');
const { runSegmentWorker } = require('./worker');
const { assignInterfaces } = require('../../ui/download-viz.js');

const TICK_MS = 500;
const SAVE_INTERVAL_MS = 2000;
const ADAPT_INTERVAL_MS = 2000;
const SERVER_LIMIT_COOLDOWN_MS = 30000;
const MAX_RESTARTS = 2;
const MAX_PIECE_REPAIRS = 2;
const DEFAULT_USER_AGENT = 'Mozilla/5.0 (compatible; DownloadEngine/1.0)';

/**
 * @param {any} options
 * @param {any} [defaults]
 */
function resolveConfig(options, defaults = {}) {
  const merged = { ...DEFAULT_TASK_DEFAULTS, ...defaults, ...options };
  const { url, auth: urlAuth } = splitCredentials(merged.url);
  const mirrors = [url, ...(merged.mirrors ?? []).map((m) => splitCredentials(m).url)];
  const maxConnections = clamp(Math.floor(merged.maxConnections ?? 8), 1, 64);
  return {
    id: merged.id ?? randomUUID(),
    url,
    directory: resolve(merged.directory),
    filename: merged.filename ? sanitizeFilename(merged.filename) || undefined : undefined,
    mirrors,
    headers: { ...(merged.headers ?? {}) },
    userAgent: merged.userAgent ?? DEFAULT_USER_AGENT,
    referer: merged.referer,
    cookies: merged.cookies,
    auth: merged.auth ?? urlAuth,
    maxConnections,
    maxConnectionsPerServer: clamp(Math.floor(merged.maxConnectionsPerServer ?? 8), 1, 64),
    initialConnections: clamp(Math.floor(merged.initialConnections ?? 4), 1, maxConnections),
    minSplitSize: Math.max(64 * 1024, Math.floor(merged.minSplitSize ?? 1024 * 1024)),
    adaptiveConnections: merged.adaptiveConnections ?? true,
    pieceSelection: merged.pieceSelection ?? 'largest',
    speedLimit: Math.max(0, merged.speedLimit ?? 0),
    lowestSpeedLimit: Math.max(0, merged.lowestSpeedLimit ?? 0),
    connectTimeoutMs: Math.max(1000, merged.connectTimeoutMs ?? 30000),
    readTimeoutMs: Math.max(1000, merged.readTimeoutMs ?? 30000),
    retry: { ...DEFAULT_RETRY_POLICY, ...(merged.retry ?? {}) },
    checksum: merged.checksum,
    pieces: normalizePieceManifest(merged.pieces),
    pieceRepair: merged.pieceRepair !== false,
    resumeOffsets: merged.resumeOffsets || null,
    // Real { start, end, downloaded } segment map persisted by the manager —
    // preferred over resumeOffsets, whose equal-size assumption does not match
    // the adaptive splits the engine actually made.
    resumeSegments: Array.isArray(merged.resumeSegments) && merged.resumeSegments.length ? merged.resumeSegments : null,
    preallocation: merged.preallocation ?? 'sparse',
    // `rename` is the only safe default: `overwrite` lets a re-added or
    // re-run download rm() an already finished file of the same name.
    onConflict: ['rename', 'overwrite', 'fail'].includes(merged.onConflict) ? merged.onConflict : 'rename',
    onResourceChange: merged.onResourceChange ?? 'restart',
    resumeValidation: merged.resumeValidation ?? 'lenient',
    preserveRemoteTime: merged.preserveRemoteTime ?? true,
    // File-hoster links (team B/F) reject Range: one plain connection, no splits.
    singleConnection: merged.singleConnection === true,
    // Single-use-token URLs (Gmail attachment / Drive usercontent): ANY extra
    // request — including this task's own `Range: bytes=0-0` probe — spends the
    // one-shot token, so the real download 400s. When set, prepare() skips the
    // network probe entirely and the task streams ONE plain GET.
    skipProbe: merged.skipProbe === true,
    preProbed: merged.preProbed || null,
    // The file name was authored by the user (a rename in the location
    // dialog) or by an explicit caller choice: the response's
    // Content-Disposition must never retarget the final file. finalize()
    // stands down for such tasks; the 'name' event still fires (the
    // manager's download-name listener already stands down for _userNamed
    // rows, so the row and the file on disk stay consistent).
    nameLocked: merged.nameLocked === true,
    // Both spellings occur in the wild (`resumeable` in older manager rows).
    resumable: merged.resumable !== false && merged.resumeable !== false,
    fetch: merged.fetch ?? globalThis.fetch.bind(globalThis),
    // "Combine networks" (Plexo multi-NIC): the eligible physical interfaces and
    // whether to spread this task's connections across them. Sanitised: only
    // real {address, family} pairs survive, so a bad row can never crash a task.
    netInterfaces: Array.isArray(merged.netInterfaces)
      ? merged.netInterfaces
          .filter((i) => i && typeof i.address === 'string' && i.address.length > 0)
          .map((i) => ({
            id: String(i.id || i.name || i.address),
            name: String(i.name || i.id || i.address),
            address: String(i.address),
            family: Number(i.family) === 6 ? 6 : 4,
          }))
      : [],
    networkSpread: merged.networkSpread === true,
  };
}

class DownloadTask extends EventEmitter {
  /**
   * @param {any} options
   * @param {{ globalLimiter?: TokenBucket, hostGate?: import('./host-gate').HostGate, globalBudget?: import('./global-budget').GlobalConnectionBudget, domainConnCaps?: object, serverProfiles?: object }} [deps]
   * @param {any} [defaults]
   */
  constructor(options, deps = {}, defaults = {}) {
    super();
    this.config = resolveConfig(options, defaults);
    this.id = this.config.id;
    const { fetch: _fetch, ...serializable } = options;
    this.originalOptions = { ...serializable, id: this.id };
    this.mirrors = new MirrorPool(this.config.mirrors, this.config.maxConnectionsPerServer, 3, {
      serverProfiles: deps.serverProfiles || null,
    });
    this.taskLimiter = new TokenBucket(this.config.speedLimit);
    this.limiters = deps.globalLimiter ? [deps.globalLimiter, this.taskLimiter] : [this.taskLimiter];
    /** Shared cross-download per-host connection gate (null = ungated). */
    this.hostGate = deps.hostGate || null;
    /** Shared global connection budget (fair-share ceilings + hard gate; null = ungated). */
    this.globalBudget = deps.globalBudget || null;
    /** Shared, persisted per-domain connection-cap store (null = ungated). */
    this.domainConnCaps = deps.domainConnCaps || null;
    /** Hosts this task is currently waiting on (shared-gate waiters). */
    this._gateWaitHosts = new Set();
    /** Adaptive ramp controller (FluxDown port); null when not adaptive. */
    this.ramp = null;
    /** Live minimum split threshold (lowered as throughput drops). */
    this.dynamicMinSplit = this.config.minSplitSize;
    this.baseHeaders = this.buildHeaders();

    /** @type {'queued' | 'probing' | 'downloading' | 'paused' | 'verifying' | 'completed' | 'failed' | 'cancelled'} */
    this.stateValue = 'queued';
    /** @type {any | null} */
    this.info = null;
    /** @type {SegmentManager | null} */
    this.segments = null;
    /** @type {SegmentFileWriter | null} */
    this.writer = null;
    this._writerStats = null;
    this.metrics = {
      connectionLaunches: 0,
      peakConnections: 0,
      retries: 0,
      slowDrops: 0,
      backoffs: 0,
      pieceRepairs: 0,
      badPieceCount: 0,
      rampExpands: 0,
      rampCollapses: 0,
      rampShrinks: 0,
      restarts: 0,
      firstByteAt: null,
      tail5At: null,
      tail1At: null,
      completedAt: null,
      failedAt: null,
    };

    /** @type {string | null} */
    this.filename = null;
    /** @type {string | null} */
    this.finalPath = null;
    /** @type {string | null} */
    this.partPath = null;
    /**
     * The real file name learned from the first response's Content-Disposition
     * (skipProbe flows: the probe itself would spend the one-shot token, so
     * the response IS the only naming source). Applied before the final
     * .part → final rename; emitted as 'name' so the manager can update the
     * row and the location dialog mid-download.
     * @type {string | null}
     */
    this._responseName = null;
    /** @type {DownloadError | null} */
    this.errorValue = null;

    /** @type {AbortController | null} */
    this.runAbort = null;
    /** @type {Deferred<any> | null} */
    this.runFinished = null;
    /** @type {Deferred<void> | null} */
    this.loopDone = null;
    /** @type {'pause' | 'cancel' | null} */
    this.stopping = null;
    /** @type {DownloadError | null} */
    this.fatal = null;
    this.forceSingleConnection = this.config.singleConnection === true;
    /** Set when a worker proves the host ignores Range; drives the collapse. */
    this.rangeUnsupported = false;
    this.restarts = 0;
    /** True once we renamed the .part onto the final path (so cancel only
     *  ever removes files this task actually created). */
    this.finalPathWritten = false;

    /** @type {Map<number, Promise<void>>} */
    this.active = new Map();
    this.targetConnections = 1;
    // "Combine networks": the eligible NIC pool (>=2 to engage) and the
    // round-robin cursor. Null pool => every connection uses the default route.
    /** @type {Array<{id:string,name:string,address:string,family:4|6}>} */
    this._ifacePool = this.config.networkSpread ? this.config.netInterfaces : [];
    this._ifaceTick = 0;
    /** @type {NodeJS.Timeout | null} */
    this.ticker = null;
    /** @type {NodeJS.Timeout | null} */
    this.retryTimer = null;

    this.meter = new SpeedMeter(5000);
    this.sessionStartedAt = 0;
    this.sessionBytes = 0;
    this.elapsedBeforeSession = 0;
    this.createdAt = Date.now();

    this.lastSaveAt = 0;
    this.lastAdaptAt = 0;
    this.lastAdaptSpeed = 0;
    /** @type {'up' | 'down' | 'none'} */
    this.lastAdaptAction = 'none';
    this.cooldownUntil = 0;
  }

  get state() {
    return this.stateValue;
  }

  get error() {
    return this.errorValue;
  }

  // setMaxConnections() was removed 2026-10-01 (no caller, altered the hot
  // fill path without exercising the ramp controller). Re-added 2026-11-04
  // WITH its caller: the engine's global connection budget lowers/raises the
  // ceiling as downloads start and finish. The ramp keeps ownership of actual
  // growth — a raised ceiling grows again through its own 1.05× probing, it
  // never jumps; a lowered one stops growth immediately and clamps `allowed`
  // so fill() stops launching past the share.
  setMaxConnections(n) {
    const v = Math.max(1, Math.min(64, Math.floor(Number(n) || 1)));
    this.config.maxConnections = v;
    if (this.ramp) {
      this.ramp.maxCap = Math.max(1, Math.min(64, v));
      if (this.ramp.allowed > v) this.ramp.allowed = v;
    }
    return v;
  }

  setSpeedLimit(bytesPerSecond) {
    const rate = Math.max(0, Math.floor(Number(bytesPerSecond) || 0));
    this.config.speedLimit = rate;
    this.taskLimiter.setRate(rate);
    return rate;
  }

  get remote() {
    return this.info;
  }

  get outputPath() {
    return this.finalPath;
  }

  get isTerminal() {
    return this.stateValue === 'completed' || this.stateValue === 'cancelled';
  }

  async start() {
    if (this.stateValue !== 'queued' && this.stateValue !== 'paused' && this.stateValue !== 'failed') {
      return this.stateValue;
    }
    if (this.runFinished) return this.runFinished.promise;

    this.runFinished = new Deferred();
    this.runAbort = new AbortController();
    this.stopping = null;
    this.fatal = null;
    this.errorValue = null;
    this.sessionStartedAt = Date.now();
    this.sessionBytes = 0;
    this.meter.reset();
    this.metrics.firstByteAt = null;
    this.metrics.tail5At = null;
    this.metrics.tail1At = null;
    this.metrics.completedAt = null;
    this.metrics.failedAt = null;

    try {
      for (;;) {
        // Every attempt needs a fresh controller: fail() aborts the old one to
        // tear down the remaining connections, so reusing it would kill the
        // restart in its tracks (observed as an instant bogus CANCELLED).
        this.runAbort = new AbortController();
        this.stopping = null;
        this.fatal = null;
        this.errorValue = null;
        this.rangeUnsupported = false;
        try {
          await this.prepare();
          if (this.stopping) break;
          this.setState('downloading');
          this.emitProgress();
          await this.downloadLoop();
          if (this.stopping) break;
          let outcome = await this.finalize();
          while (outcome === 'repaired') {
            this.setState('downloading');
            await this.downloadLoop();
            if (this.stopping) break;
            outcome = await this.finalize();
          }
          if (outcome !== 'finalized') break;
          this.setState('completed');
          this.metrics.completedAt = Date.now();
          this.emit('completed', {
            id: this.id,
            path: this.finalPath ?? '',
            bytes: this.segments?.downloadedBytes ?? 0,
            elapsedMs: this.elapsedMs(),
          });
          break;
        } catch (err) {
          if (this.stopping) break;
          const de = toDownloadError(err);
          if (await this.shouldRestart(de)) continue;
          throw de;
        }
      }
    } catch (err) {
      const de = toDownloadError(err);
      this.errorValue = de;
      this.metrics.failedAt = Date.now();
      this.log('error', de.message);
      this.setState('failed');
      this.emit('failed', de);
    } finally {
      this.stopTicker();
      this.clearRetryTimer();
      // The task is finishing one way or another (completed, paused, failed,
      // cancelled): it must not leave a waiter behind. A stale waiter would
      // eat the next released connection slot and stall a LIVE download.
      this.releaseGateWaiters();
      await this.closeWriter();
      if (this.stateValue === 'paused' || this.stateValue === 'failed') {
        await this.saveControl().catch(() => {});
      }
      if (this.stateValue !== 'downloading' && this.stateValue !== 'probing') {
        this.elapsedBeforeSession += Date.now() - this.sessionStartedAt;
      }
      this.emitProgress();
      const finished = this.runFinished;
      this.runFinished = null;
      this.runAbort = null;
      finished?.resolve(this.stateValue);
    }
    return this.stateValue;
  }

  async pause() {
    if (this.stateValue !== 'downloading' && this.stateValue !== 'probing') return;
    this.stopping = 'pause';
    this.setState('paused');
    this.log('info', 'Paused');
    this.runAbort?.abort(new DownloadError('PAUSED', 'Download paused'));
    this._settleIdleLoop();
    await this.runFinished?.promise;
  }

  async resume() {
    if (this.runFinished) {
      await this.runFinished.promise;
    }
    if (this.stateValue !== 'paused' && this.stateValue !== 'failed' && this.stateValue !== 'queued') {
      return this.stateValue;
    }
    return this.start();
  }

  /**
   * @param {{ deleteFiles?: boolean }} [opts]
   */
  async cancel(opts = {}) {
    if (this.isTerminal) return;
    const wasRunning = this.runFinished !== null;
    this.stopping = 'cancel';
    this.setState('cancelled');
    this.log('info', 'Cancelled');
    this.runAbort?.abort(new DownloadError('CANCELLED', 'Download cancelled'));
    this._settleIdleLoop();
    if (wasRunning) await this.runFinished?.promise;
    await this.closeWriter();
    if (opts.deleteFiles ?? true) await this.deleteArtifacts();
  }

  /**
   * Drop any restored segment whose bytes are not actually on disk.
   *
   * The `.part` file is preallocated sparse, so its size always reports the
   * full resource length and cannot tell a written byte from a hole. A
   * bitmap written by an older build — or by a power loss between the data
   * flush and the bitmap flush — can therefore claim a segment it never
   * wrote, and the finished file would carry a zero-filled hole while the
   * app reported success. The bytes are read back here; a segment that reads
   * as a hole is re-downloaded instead.
   *
   * @param {string} partPath
   * @param {any} restored a SegmentManager
   */
  async _verifyRestoredBytes(partPath, restored) {
    if (!restored || !partPath) return;
    const segments = restored.all;
    if (!Array.isArray(segments) || !segments.length) return;
    let unwritten;
    try {
      unwritten = await findUnwrittenSegments(partPath, segments);
    } catch (e) {
      return; // a verification failure must never break the resume
    }
    if (!unwritten.length) return;
    const demoted = demoteSegments(segments, unwritten);
    if (demoted) {
      this.log('warn', `Re-downloading ${demoted} segment(s) whose bytes were missing from the partial file`);
    }
  }

  /**
   * Stopping with zero workers in flight (every segment sitting in retry
   * backoff) leaves nothing that can ever settle loopDone — pause()/cancel()
   * would await forever. Resolve it here and drop the pending retry timer.
   */
  _settleIdleLoop() {
    if (!this.stopping) return;
    this.clearRetryTimer();
    if (this.active.size === 0) this.loopDone?.resolve();
  }

  // setSpeedLimit() and setMaxConnections() were removed 2026-10-01: zero
  // callers (per-task limiting never shipped — DownloadEngine.setSpeedLimit
  // drives the global bucket only), and setMaxConnections() called into
  // fill(), the adaptive connection manager, making it unexercised code in a
  // hot path. Re-add WITH a caller when per-task throttling ships.

  getProgress() {
    const total = this.segments?.totalSize ?? this.info?.size ?? null;
    const downloaded = this.segments?.downloadedBytes ?? 0;
    const speed = this.meter.bytesPerSecond();
    const elapsed = this.elapsedMs();
    const sessionSeconds = Math.max(0.001, (Date.now() - this.sessionStartedAt) / 1000);
    const averageSpeed = this.runFinished ? this.sessionBytes / sessionSeconds : 0;
    return {
      id: this.id,
      state: this.stateValue,
      url: this.config.url,
      filename: this.filename,
      path: this.finalPath,
      totalBytes: total,
      downloadedBytes: downloaded,
      percent: total ? Math.min(100, (downloaded / total) * 100) : total === 0 ? 100 : null,
      speed,
      smoothedSpeed: this.meter.smoothed,
      averageSpeed,
      etaSeconds: total !== null && speed > 0 ? Math.max(0, (total - downloaded) / speed) : null,
      connections: this.active.size,
      targetConnections: this.targetConnections,
      resumable: Boolean(this.info?.acceptRanges) && this.config.resumable && !this.forceSingleConnection,
      segments: this.segments?.snapshot() ?? [],
      mirrors: this.mirrors.snapshot(),
      // "Combine networks": how many physical NICs this task is spreading
      // across (>1 when it actually combines), their names, and the live set of
      // distinct interfaces the current in-flight connections are bound to.
      networkSpread: this._ifacePool.length > 1,
      networkNames: this._ifacePool.length > 1 ? this._ifacePool.map((i) => i.name) : [],
      networkCount: this._ifacePool.length > 1 ? this._ifacePool.length : 0,
      elapsedMs: elapsed,
      error: this.errorValue?.toJSON() ?? null,
    };
  }

  getTelemetry() {
    const m = this.metrics;
    const finishedAt = m.completedAt || m.failedAt || null;
    return {
      state: this.stateValue,
      bytes: this.segments?.downloadedBytes ?? this.sessionBytes,
      totalBytes: this.segments?.totalSize ?? this.info?.size ?? null,
      elapsedMs: this.elapsedMs(),
      timeToFirstByteMs: m.firstByteAt === null ? null : Math.max(0, m.firstByteAt - this.sessionStartedAt),
      tail5Ms: m.tail5At !== null && finishedAt !== null ? Math.max(0, finishedAt - m.tail5At) : null,
      tail1Ms: m.tail1At !== null && finishedAt !== null ? Math.max(0, finishedAt - m.tail1At) : null,
      connectionLaunches: m.connectionLaunches,
      peakConnections: m.peakConnections,
      targetConnections: this.targetConnections,
      retries: m.retries,
      slowDrops: m.slowDrops,
      backoffs: m.backoffs,
      rampExpands: m.rampExpands,
      rampCollapses: m.rampCollapses,
      rampShrinks: m.rampShrinks,
      restarts: m.restarts,
      pieceRepairs: m.pieceRepairs,
      badPieceCount: m.badPieceCount,
      mirrors: this.mirrors.snapshot().map((mirror) => ({
        host: mirror.host,
        active: mirror.active,
        failures: mirror.failures,
        banned: mirror.banned,
        tested: mirror.tested,
        speed: mirror.speed,
      })),
      writer: this.writer ? this.writer.getStats() : (this._writerStats ? { ...this._writerStats } : null),
    };
  }

  toControlFile() {
    if (!this.segments || !this.info || !this.partPath || !this.finalPath || !this.filename) return null;
    return {
      version: 1,
      id: this.id,
      options: this.originalOptions,
      url: this.config.url,
      finalUrl: this.info.finalUrl,
      filename: this.filename,
      partPath: this.partPath,
      finalPath: this.finalPath,
      size: this.segments.totalSize,
      etag: this.info.etag,
      lastModified: this.info.lastModified,
      acceptRanges: this.info.acceptRanges,
      segments: this.segments.snapshot(),
      downloadedBytes: this.segments.downloadedBytes,
      createdAt: this.createdAt,
      updatedAt: Date.now(),
    };
  }

  async prepare() {
    const signal = this.runAbort.signal;
    this.setState('probing');
    await mkdir(this.config.directory, { recursive: true });

    // Single-use-token URLs: skip the network probe entirely. `probeRemote`
    // sends `GET Range: bytes=0-0`, which spends the one-shot token before the
    // real download — the server then answers HTTP 400. Synthesize an
    // unknown-size, range-free descriptor instead: one open-ended segment
    // streams the file over a single plain GET (no Range), learning the size
    // as it arrives. A browser does exactly this (one plain GET) and works.
    let info;
    if (this.config.skipProbe) {
      info = {
        url: this.config.url,
        finalUrl: this.config.url,
        etag: null,
        lastModified: null,
        contentType: null,
        filename: this.config.filename ?? null,
        size: null,
        acceptRanges: false,
        rangesBlocked: true,
        responseCookies: null,
      };
    } else if (this.config.preProbed) {
      const probed = this.config.preProbed;
      const headers = probed.headers || {};
      info = {
        url: this.config.url,
        finalUrl: probed.finalUrl || this.config.url,
        etag: probed.etag || headers.etag || null,
        lastModified: probed.lastModified || headers['last-modified'] || null,
        contentType: probed.contentType || null,
        filename: probed.suggestedFilename || null,
        size: Number.isFinite(probed.contentLength) && probed.contentLength > 0
          ? probed.contentLength : null,
        acceptRanges: probed.supportsRange === true,
        rangesBlocked: probed.rangesBlocked === true,
        responseCookies: probed.responseCookies || null,
      };
    } else {
      info = await this.probeWithMirrors(signal);
    }
    const previous = this.info;
    this.info = info;
    this.mirrors.updateUrl(this.mirrors.primary, info.finalUrl);
    // Cookies a redirect hop minted during probing (token/session issuers on
    // /get_file/-style flows): persist them for the segment requests when the
    // caller supplied nothing better — otherwise the probe succeeds but every
    // segment that skips the minting hop is refused.
    if (info.responseCookies &&
        !Object.keys(this.baseHeaders).some((k) => k.toLowerCase() === 'cookie')) {
      this.baseHeaders.Cookie = info.responseCookies;
    }

    const name = sanitizeFilename(this.config.filename ?? info.filename ?? filenameFromUrl(info.finalUrl) ?? 'download') || 'download';
    let finalPath = join(this.config.directory, name);
    let partPath = `${finalPath}.part`;

    // A non-resumable resource (file hoster) must always start clean: never
    // splice new bytes onto a stale part file, it produces a corrupt output.
    const canResume = info.acceptRanges && !this.forceSingleConnection && this.config.resumable;
    let restored = null;

    if (canResume && this.segments && previous && this.sameEntity(previous, info) && this.filename === name) {
      restored = this.segments;
      if (this.finalPath && this.partPath) {
        finalPath = this.finalPath;
        partPath = this.partPath;
      }
    } else if (canResume) {
      const ctl = await loadControlFile(controlFilePath(partPath));
      if (ctl && (await fileExists(partPath)) && this.controlMatches(ctl, info)) {
        // Never trust the bitmap further than the bytes actually on disk: a
        // crash between "reserved" and "written" would otherwise leave
        // zero-filled holes in a file reported as complete.
        const onDisk = await fileSize(partPath);
        restored = SegmentManager.restore(ctl.segments, info.size, this.segmentOptions(info), onDisk);
        await this._verifyRestoredBytes(partPath, restored);
        this.createdAt = ctl.createdAt;
        this.log('info', `Resuming from control file (${restored.downloadedBytes} bytes done)`);
      }
    }

    // Unknown-size resources cannot use either offset-based resume path: the
    // equal-size split math degenerates (segSize 0 → inverted/open segments).
    const sizeKnown = Number.isFinite(info.size) && info.size > 0;

    if (!restored && canResume && sizeKnown && Array.isArray(this.config.resumeSegments)) {
      const existingPath = (await fileExists(partPath)) ? partPath : ((await fileExists(finalPath)) ? finalPath : null);
      if (existingPath) {
        if (existingPath === finalPath && finalPath !== partPath) {
          await rename(finalPath, partPath).catch(() => {});
        }
        const snapshots = this.config.resumeSegments
          .map((s, i) => ({
            id: i + 1,
            start: Math.floor(Number(s && s.start)),
            end: Math.floor(Number(s && s.end)),
            downloaded: Math.max(0, Math.floor(Number(s && s.downloaded) || 0)),
          }))
          .filter((s) => Number.isFinite(s.start) && Number.isFinite(s.end) && s.start >= 0 && s.end >= s.start);
        if (snapshots.length) {
          const onDisk = await fileSize(partPath);
          restored = SegmentManager.restore(snapshots, info.size, this.segmentOptions(info), onDisk);
          await this._verifyRestoredBytes(partPath, restored);
          this.log('info', `Resuming from persisted segment map (${restored.downloadedBytes} bytes done)`);
        }
      }
    }

    if (!restored && canResume && this.config.resumeOffsets && sizeKnown) {
      const existingPath = (await fileExists(partPath)) ? partPath : ((await fileExists(finalPath)) ? finalPath : null);
      if (existingPath) {
        if (existingPath === finalPath && finalPath !== partPath) {
          await rename(finalPath, partPath).catch(() => {});
        }
        const totalSize = info.size;
        const offsets = Object.values(this.config.resumeOffsets).map(Number);
        const numSegments = Math.max(1, offsets.length);
        const segSize = Math.ceil(totalSize / numSegments);
        const snapshots = [];
        for (let i = 0; i < numSegments; i++) {
          const start = segSize * i;
          const end = Math.min(start + segSize - 1, totalSize - 1);
          const downloaded = Math.min(offsets[i] || 0, Math.max(0, end - start + 1));
          snapshots.push({
            id: i + 1,
            start,
            end,
            downloaded,
            state: downloaded >= (end - start + 1) ? 'done' : 'pending',
          });
        }
        const onDisk = await fileSize(partPath);
        restored = SegmentManager.restore(snapshots, totalSize, this.segmentOptions(info), onDisk);
        await this._verifyRestoredBytes(partPath, restored);
        this.log('info', `Resuming from persisted offsets (${restored.downloadedBytes} bytes done)`);
      }
    }

    if (!restored) {
      if (await fileExists(finalPath)) {
        switch (this.config.onConflict) {
          case 'fail':
            throw new DownloadError('FILE_EXISTS', `${finalPath} already exists`);
          case 'overwrite':
            break;
          case 'rename':
            finalPath = await uniquePath(finalPath, (c) => fileExists(`${c}.part`));
            break;
        }
      }
      partPath = `${finalPath}.part`;
      await rm(partPath, { force: true });
      await removeControlFile(controlFilePath(partPath));
    }

    this.filename = name;
    this.finalPath = finalPath;
    this.partPath = partPath;
    this.segments = restored ?? SegmentManager.fresh(info.size, this.segmentOptions(info));

    this.writer = await SegmentFileWriter.open(partPath, {
      size: info.size,
      preallocation: this.config.preallocation,
      fresh: !restored,
    });
    this._writerStats = this.writer.stats;

    const splitAllowed = info.acceptRanges && info.size !== null && !this.forceSingleConnection;
    this.targetConnections = !splitAllowed
      ? 1
      : this.config.adaptiveConnections
        ? Math.min(this.config.initialConnections, this.config.maxConnections)
        : this.config.maxConnections;

    // Build the FluxDown-style adaptive ramp controller. A positive per-domain
    // hint lets us start at the scale that already proved stable; a negative cap
    // (a past collapse) keeps us below it from the first connection.
    if (this.config.adaptiveConnections && splitAllowed) {
      const host = this.hostFromUrl();
      const hint = this.domainConnCaps ? this.domainConnCaps.getHint(host) : undefined;
      const negative = this.domainConnCaps ? this.domainConnCaps.getNegative(host) : undefined;
      this.ramp = new RampController({
        maxCap: this.config.maxConnections,
        hint,
        negativeCap: negative,
        allowHintUncap: true,
        now: Date.now(),
      });
      this.targetConnections = this.ramp.allowed;
    } else {
      this.ramp = null;
    }

    this.lastAdaptSpeed = 0;
    this.lastAdaptAction = 'none';
    this.cooldownUntil = 0;

    this.log(
      'info',
      `Probed ${info.finalUrl}: size=${info.size ?? 'unknown'} ranges=${info.acceptRanges} etag=${info.etag ?? '-'}`,
    );
  }

  /**
   * @param {AbortSignal} signal
   */
  async probeWithMirrors(signal) {
    let lastError = null;
    for (const mirror of this.mirrors.all) {
      if (mirror.banned) continue;
      try {
        return await probeRemote(mirror.url, {
          headers: this.headersForTarget(mirror.url),
          fetchImpl: this.config.fetch,
          signal,
          timeoutMs: this.config.connectTimeoutMs,
        });
      } catch (err) {
        const de = toDownloadError(err);
        if (de.code === 'CANCELLED' || de.code === 'PAUSED') throw de;
        lastError = de;
        this.mirrors.reportFailure(mirror, de);
        this.log('warn', `Probe failed on ${mirror.host}: ${de.message}`);
      }
    }
    throw lastError ?? new DownloadError('NO_MIRRORS', 'No mirrors available');
  }

  async downloadLoop() {
    this.loopDone = new Deferred();
    this.startTicker();
    this.fill();
    try {
      await this.loopDone.promise;
    } finally {
      this.stopTicker();
      this.clearRetryTimer();
      this.loopDone = null;
    }
  }

  async finalize() {
    const writer = this.writer;
    const partPath = this.partPath;
    if (writer) {
      await writer.sync().catch(() => {});
      await writer.close();
      this.writer = null;
    }

    // Never declare success on a short file. A transport that lost bytes
    // mid-stream (or a segment bitmap that was restored too optimistically)
    // must surface as an error instead of producing an unplayable "finished"
    // file that no checksum will ever catch.
    const expected = this.segments?.totalSize ?? this.info?.size ?? null;
    if (expected !== null && expected > 0) {
      // downloadedBytes is the authoritative count: sparse preallocation makes
      // the .part file report the final size from the very first tick.
      const written = this.segments?.downloadedBytes ?? 0;
      const actual = await fileSize(partPath);
      const short = Math.min(written, actual === null ? written : actual);
      if (written < expected || (actual !== null && actual < expected)) {
        throw new DownloadError(
          'INCOMPLETE',
          `Download is incomplete: ${short} of ${expected} bytes written`,
        );
      }
    }

    if (this.config.pieces && expected > 0) {
      this.setState('verifying');
      const verification = await verifyPieceRanges(partPath, this.config.pieces, expected, this.runAbort?.signal);
      if (!verification.ok && verification.badPieces.some((piece) => piece.reason === 'manifest-mismatch')) {
        // The server's manifest does not cover the file, so not one byte could
        // be hashed. Re-downloading cannot repair a broken manifest — report it
        // instead of finalizing a file whose integrity was never established.
        throw new DownloadError(
          'CHECKSUM_MISMATCH',
          "The server's piece manifest does not cover the whole file — its integrity could not be verified",
        );
      }
      this.metrics.badPieceCount = verification.badPieces.length;
      if (!verification.ok) {
        if (this.config.pieceRepair && this.metrics.pieceRepairs < MAX_PIECE_REPAIRS) {
          const repaired = await this._beginPieceRepair(verification.badPieces, expected);
          if (repaired) return 'repaired';
        }
        throw new DownloadError(
          'CHECKSUM_MISMATCH',
          `${verification.badPieces.length} ${this.config.pieces.algorithm} piece(s) failed verification`,
        );
      }
    }

    if (this.config.checksum) {
      this.setState('verifying');
      this.log('info', `Verifying ${this.config.checksum.algorithm} checksum`);
      await verifyChecksum(partPath, this.config.checksum, this.runAbort?.signal);
    }

    let finalPath = this.finalPath;
    // Apply the server-supplied name (Content-Disposition of the single plain
    // GET — skipProbe flows never had a probe to learn it from). The .part
    // file keeps its provisional name until this final rename, so swapping the
    // target here is safe: no open handle points at `finalPath` yet, and the
    // conflict policy below still guards the NEW name.
    // A name the user chose in the location dialog is NEVER overridden: the
    // row was renamed at approval time (`_userNamed` → `nameLocked`). Without
    // this guard the file on disk silently reverted to the server's name
    // while the row kept the user's choice (user report: "i can't rename the
    // downloading file at downloading dialogue window").
    if (this._responseName && !this.config.nameLocked) {
      const better = sanitizeFilename(ensureExtension(this._responseName, this.info && this.info.contentType));
      if (better && better !== this.filename) {
        this.log('info', `Response names the file ${better} (was ${this.filename})`);
        this.filename = better;
        finalPath = join(this.config.directory, better);
      }
    }

    if (await fileExists(finalPath)) {
      switch (this.config.onConflict) {
        case 'fail':
          throw new DownloadError('FILE_EXISTS', `${finalPath} already exists`);
        case 'overwrite':
          await rm(finalPath, { force: true });
          break;
        case 'rename':
          finalPath = await uniquePath(finalPath, async () => false);
          break;
      }
    }

    await rename(partPath, finalPath);
    this.finalPath = finalPath;
    this.finalPathWritten = true;
    await removeControlFile(controlFilePath(partPath));

    if (this.config.preserveRemoteTime && this.info?.lastModified) {
      const mtime = new Date(this.info.lastModified);
      if (!Number.isNaN(mtime.getTime())) await utimes(finalPath, new Date(), mtime).catch(() => {});
    }
    this.log('info', `Saved to ${finalPath}`);
    return 'finalized';
  }

  async _beginPieceRepair(badPieces, totalSize) {
    if (!this.partPath || !this.info || !this.config.pieces) return false;
    const pieces = this.config.pieces;
    const bad = new Set(badPieces.map((piece) => piece.index));
    const snapshots = [];
    for (let index = 0; index < pieces.hashes.length; index++) {
      const start = index * pieces.pieceLengthBytes;
      const end = Math.min(totalSize - 1, start + pieces.pieceLengthBytes - 1);
      const length = end - start + 1;
      if (length <= 0) continue;
      snapshots.push({
        id: index + 1,
        start,
        end,
        downloaded: bad.has(index) ? 0 : length,
      });
    }
    this.segments = SegmentManager.restore(
      snapshots,
      totalSize,
      this.segmentOptions(this.info),
      totalSize,
    );
    this.writer = await SegmentFileWriter.open(this.partPath, {
      size: totalSize,
      preallocation: 'sparse',
      fresh: false,
    });
    this._writerStats = this.writer.stats;
    this.metrics.pieceRepairs++;
    this.log('warn', `Re-downloading ${bad.size} failed byte-range(s) from the declared piece hashes`);
    return true;
  }

  /**
   * @param {DownloadError} err
   */
  async shouldRestart(err) {
    const restartable =
      (err.code === 'RESOURCE_CHANGED' && this.config.onResourceChange === 'restart') ||
      err.code === 'RANGE_UNSUPPORTED';
    if (!restartable || this.restarts >= MAX_RESTARTS) return false;
    this.restarts++;
    this.metrics.restarts++;
    if (err.code === 'RANGE_UNSUPPORTED') this.forceSingleConnection = true;
    this.rangeUnsupported = false;
    this.finalPathWritten = false;
    this.log('warn', `${err.message} - restarting from scratch (${this.restarts}/${MAX_RESTARTS})`);
    await this.closeWriter();
    if (this.partPath) {
      await rm(this.partPath, { force: true });
      await removeControlFile(controlFilePath(this.partPath));
    }
    this.segments = null;
    this.info = null;
    return true;
  }

  fill() {
    if (this.stopping || this.fatal || !this.segments || !this.info || !this.writer || !this.loopDone) return;
    const segments = this.segments;

    if (segments.isComplete) {
      if (this.active.size === 0) this.loopDone.resolve();
      return;
    }

    while (this.active.size < this.targetConnections) {
      if (!this.mirrors.hasCapacity()) break;
      const segment = segments.claim();
      if (!segment) break;
      const mirror = this.mirrors.select();
      if (!mirror) {
        segments.release(segment);
        break;
      }
      if (this.hostGate && !this.hostGate.hasCapacity(mirror.host)) {
        // Another download already holds every slot for this host: give the
        // segment back and let the releasing connection wake us (no polling).
        segments.release(segment);
        this._gateWaitHosts.add(mirror.host);
        // `false` tells the gate we are gone so it hands the freed slot to
        // somebody else instead of burning it on this dead waiter.
        this.hostGate.waitForSlot(mirror.host, this.id, () => this._onGateWake());
        break;
      }
      if (this.globalBudget && !this.globalBudget.hasCapacity()) {
        // The GLOBAL connection budget is spent (all of it is busy on the
        // other active downloads): wait the same waiter-free way. This is the
        // hard half of the budget — the fair-share ceiling set at task level
        // is the polite half — so N concurrent downloads can never burst
        // budget+overshoot connections at one CDN.
        segments.release(segment);
        this.globalBudget.waitForSlot(this.id, () => this._onGateWake());
        break;
      }
      this.launch(segment, mirror);
    }

    if (this.active.size === 0) {
      const next = segments.nextRetryAt();
      if (next !== null) {
        this.scheduleRetry(next);
      } else if (!this.mirrors.hasCapacity()) {
        this.fail(
          this.rangeUnsupported
            ? new DownloadError('RANGE_UNSUPPORTED', 'Server ignored the Range header on every mirror')
            : new DownloadError('NO_MIRRORS', this.mirrors.lastError ?? 'All mirrors failed'),
        );
      }
    }
  }

  /**
   * A shared gate freed a slot and woke this task.
   *
   * Returns `false` when the task is no longer interested (paused, cancelled,
   * failed or completed) so the gate keeps looking for a LIVE waiter instead
   * of losing the slot on a dead one.
   *
   * @returns {boolean} whether this task consumed the released slot
   */
  _onGateWake() {
    if (this.stopping || this.fatal || this.isTerminal) return false;
    // fill() is a no-op in these states. Reporting the slot as consumed would
    // burn it while another live waiter on the same host stays asleep.
    if (!this.segments || !this.info || !this.writer || !this.loopDone) return false;
    this.fill();
    return true;
  }

  /**
   * Drop this task's shared-gate waiters.
   *
   * A leftover waiter is worse than a leak: the next released connection
   * wakes the DEAD task, the slot is spent, and a live download sits idle
   * while the gate still reports capacity.
   */
  releaseGateWaiters() {
    if (this.hostGate) {
      for (const host of this._gateWaitHosts) this.hostGate.clearWaiter(host, this.id);
    }
    if (this.globalBudget) this.globalBudget.clearWaiter(this.id);
    this._gateWaitHosts.clear();
  }

  /**
   * @param {import('./segments').Segment} segment
   * @param {import('./mirrors').Mirror} mirror
   */
  launch(segment, mirror) {
    const segments = this.segments;
    this.mirrors.acquire(mirror);
    const gated = !!this.hostGate && this.hostGate.acquire(mirror.host);
    // Budget accounting (best-effort like the host gate above: a race loss
    // runs the connection ungated rather than corrupting the count).
    const budgeted = !!this.globalBudget && this.globalBudget.acquire();
    this.log('debug', `Connection #${segment.id} -> ${mirror.host} [${segment.position}-${segment.end < 0 ? '' : segment.end}]`);

    // "Combine networks": pin this connection to the next physical interface's
    // source address (round-robin). Fewer than two eligible interfaces leaves
    // segment._net null and the connection rides the default route.
    let localAddress;
    let family;
    if (this._ifacePool.length > 1) {
      const iface = assignInterfaces(this._ifacePool, this._ifaceTick++);
      if (iface) {
        localAddress = iface.address;
        family = iface.family;
        segment._net = iface;
      }
    } else {
      segment._net = null;
    }

    const run = runSegmentWorker(segment, mirror, {
      fetchImpl: this.config.fetch,
      headers: this.headersForTarget(mirror && mirror.url),
      info: this.info,
      writer: this.writer,
      limiters: this.limiters,
      signal: this.runAbort.signal,
      useRanges: this.info.acceptRanges && !this.forceSingleConnection,
      connectTimeoutMs: this.config.connectTimeoutMs,
      readTimeoutMs: this.config.readTimeoutMs,
      lowestSpeedLimit: this.config.lowestSpeedLimit,
      canDropSlow: () => this.active.size > 1,
      localAddress,
      family,
      onBytes: (n) => {
        this.meter.add(n);
        this.sessionBytes += n;
        const now = Date.now();
        if (this.metrics.firstByteAt === null) this.metrics.firstByteAt = now;
        const total = this.segments?.totalSize;
        const downloaded = this.segments?.downloadedBytes;
        if (total > 0 && Number.isFinite(downloaded)) {
          if (this.metrics.tail5At === null && downloaded >= total * 0.95) this.metrics.tail5At = now;
          if (this.metrics.tail1At === null && downloaded >= total * 0.99) this.metrics.tail1At = now;
        }
      },
    })
      .then(
        (result) => {
          this.mirrors.reportSuccess(mirror, result.bytes, result.elapsedMs);
          segments.complete(segment);
          this.emit('segment', segment.snapshot());
          // First response with a server-supplied name wins (Gmail/Drive
          // single-GET flows). Sanitize + dedupe here; the manager decides
          // what the row shows.
          if (result.suggestedName && !this._responseName) {
            const clean = sanitizeFilename(ensureExtension(result.suggestedName, this.info && this.info.contentType));
            if (clean) {
              this._responseName = clean;
              this.emit('name', { filename: clean });
            }
          }
        },
        (err) => {
          const de = toDownloadError(err);
          segments.release(segment);
          this.onWorkerError(segment, mirror, de);
        },
      )
      .finally(() => {
        if (gated) this.hostGate.release(mirror.host);
        if (budgeted) this.globalBudget.release();
        this.mirrors.release(mirror);
        this.active.delete(segment.id);
        if (this.stopping) {
          if (this.active.size === 0) this.loopDone?.resolve();
          return;
        }
        if (this.fatal) {
          if (this.active.size === 0) this.loopDone?.reject(this.fatal);
          return;
        }
        this.fill();
      })
      // A throw from any of the callbacks above would otherwise become an
      // unhandled rejection inside the Electron main process.
      .catch((err) => this.log('warn', `Segment #${segment.id} worker crashed: ${String(err)}`));

    this.active.set(segment.id, run);
    this.metrics.connectionLaunches++;
    this.metrics.peakConnections = Math.max(this.metrics.peakConnections, this.active.size);
  }

  /**
   * @param {import('./segments').Segment} segment
   * @param {import('./mirrors').Mirror} mirror
   * @param {DownloadError} err
   */
  onWorkerError(segment, mirror, err) {
    // Cancel/pause already returned above via stopping / CANCELLED / PAUSED.
    if (this.stopping || err.code === 'CANCELLED' || err.code === 'PAUSED') return;

    // A bound interface that cannot carry this connection (cable unplugged,
    // Wi-Fi dropped, no route to that address right now) must never stall the
    // download: drop the binding so the retry rides the default route. Without
    // this, a dead NIC in the round-robin would spin every Nth connection into
    // a connect failure forever.
    if (
      segment._net &&
      (err.code === 'NETWORK' ||
        /unreachable|not available|cannot assign|ENETUNREACH|EADDRNOTAVAIL|EHOSTUNREACH|EADDRINUSE/i.test(String(err.message || err.error || '')))
    ) {
      this.log('debug', `Interface ${segment._net.name} (${segment._net.address}) cannot carry this connection \u2014 falling back to the default route`);
      segment._net = null;
    }

    if (err.code === 'RESOURCE_CHANGED') {
      this.fail(err);
      return;
    }

    // A ranged worker GET that draws HTTP 400 behaves like a host that
    // ignores Range: the probe passed, but the server refuses the ranged
    // request itself (strict WAFs answer 400 instead of stripping ranges).
    // classifyHttpStatus(400) is permanent, so without this the task would
    // die mid-download; re-labeling to RANGE_UNSUPPORTED reuses the proven
    // shouldRestart() collapse to one plain connection (MAX_RESTARTS caps
    // genuinely broken URLs). Only when ranges were actually in play —
    // a plain-connection 400 is a real bad request and must fail honestly.
    if (
      err.status === 400 &&
      this.info &&
      this.info.acceptRanges &&
      !this.forceSingleConnection
    ) {
      err = new DownloadError('RANGE_UNSUPPORTED', err.message, { cause: err, status: 400 });
    }

    if (err.code === 'RANGE_UNSUPPORTED') {
      // The resource itself refuses byte ranges — ban the mirror only when
      // another one can take over, otherwise fail with RANGE_UNSUPPORTED so
      // shouldRestart() collapses the whole task to a single plain connection.
      this.rangeUnsupported = true;
      this.mirrors.reportFailure(mirror, err);
      if (this.mirrors.hasAlternative(mirror)) {
        this.log('warn', `${mirror.host} does not support ranges; banned`);
        return;
      }
      this.fail(err);
      return;
    }

    if (err.code === 'SLOW_CONNECTION') {
      this.metrics.slowDrops++;
      this.log('debug', err.message);
      segment.retryAt = Date.now();
      this.mirrors.reportFailure(mirror, err);
      return;
    }

    this.mirrors.reportFailure(mirror, err);

    if (err.status === 429 || err.status === 503 || (err.code === 'NETWORK' && this.active.size > 1)) {
      this.metrics.backoffs++;
      this.backOffConnections(err);
    }

    if (!err.retryable && !this.mirrors.hasAlternative(mirror)) {
      this.fail(err);
      return;
    }

    segment.attempts++;
    this.metrics.retries++;
    if (segment.attempts >= this.config.retry.maxTries) {
      this.fail(new DownloadError('MAX_TRIES', `Gave up after ${segment.attempts} attempts: ${err.message}`, { cause: err }));
      return;
    }
    const delay = backoffDelay(segment.attempts, this.config.retry, err.retryAfterMs);
    segment.retryAt = Date.now() + delay;
    this.log('warn', `Segment #${segment.id} failed (${err.message}); retry ${segment.attempts}/${this.config.retry.maxTries} in ${delay}ms`);
  }

  /**
   * @param {DownloadError} err
   */
  fail(err) {
    if (this.fatal) return;
    this.fatal = err;
    this.clearRetryTimer();
    if (this.active.size === 0) {
      this.loopDone?.reject(err);
    } else {
      this.runAbort?.abort(new DownloadError('CANCELLED', 'Aborting remaining connections'));
    }
  }

  /**
   * @param {number} at
   */
  scheduleRetry(at) {
    this.clearRetryTimer();
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.fill();
    }, Math.max(0, at - Date.now()));
  }

  clearRetryTimer() {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  /**
   * @param {number} now
   */
  adapt(now) {
    if (!this.config.adaptiveConnections || !this.segments || !this.info?.acceptRanges || this.forceSingleConnection || !this.ramp) return;
    const speed = this.meter.bytesPerSecond();
    if (now < this.cooldownUntil) {
      this.lastAdaptSpeed = speed;
      return;
    }
    const total = this.segments.totalSize ?? this.info.size ?? null;
    const remaining = this.segments.remainingBytes ?? null;
    const r = this.ramp.tick({
      throughputBps: speed,
      alive: this.active.size,
      remaining: remaining == null ? Number.POSITIVE_INFINITY : remaining,
      total: total == null ? Number.POSITIVE_INFINITY : total,
      now,
    });

    if (r.action === 'collapse' && r.collapsedTo != null) {
      this.metrics.rampCollapses++;
      const host = this.hostFromUrl();
      if (this.domainConnCaps) this.domainConnCaps.recordCollapse(host, r.collapsedTo);
      this.cooldownUntil = now + SERVER_LIMIT_COOLDOWN_MS;
      this.log('warn', `Throughput cliff — rolled back to ${r.collapsedTo} connections (cap recorded for ${host})`);
    }

    this.targetConnections = r.target;

    // Record a positive hint as we sustain a higher scale without a collapse,
    // so future tasks on this host start there directly.
    if (r.action === 'expand' && this.domainConnCaps) {
      this.domainConnCaps.recordSuccess(this.hostFromUrl(), this.targetConnections);
    }

    // Lower the min-split threshold as throughput drops so idle workers can join
    // slow segments (dynamic split sizing, FluxDown port).
    this.dynamicMinSplit = dynamicMinSplitBytes(speed);
    if (this.segments) this.segments.opts.dynamicMinSplit = this.dynamicMinSplit;

    if (r.action === 'expand') {
      this.metrics.rampExpands++;
      this.fill();
    } else if (r.action === 'shrink') {
      this.metrics.rampShrinks++;
    }
    this.lastAdaptSpeed = speed;
    this.lastAdaptAction = r.action === 'collapse' ? 'down' : r.action === 'expand' ? 'up' : 'none';
  }

  stepUp() {
    this.targetConnections++;
    this.lastAdaptAction = 'up';
    this.fill();
  }

  /**
   * @param {DownloadError} err
   */
  backOffConnections(err) {
    const next = Math.max(1, Math.min(this.targetConnections, this.active.size) - 1);
    if (next < this.targetConnections) {
      if (this.ramp) this.ramp.markConnSensitive(next);
      const host = this.hostFromUrl();
      if (this.domainConnCaps) this.domainConnCaps.recordCollapse(host, next);
      this.targetConnections = next;
      this.lastAdaptAction = 'down';
      this.cooldownUntil = Date.now() + SERVER_LIMIT_COOLDOWN_MS;
      this.log('warn', `Server pushed back (${err.message}); connections -> ${next} (cap recorded for ${host})`);
    }
  }

  startTicker() {
    this.stopTicker();
    this.lastSaveAt = Date.now();
    this.lastAdaptAt = Date.now();
    this.ticker = setInterval(() => {
      const now = Date.now();
      this.meter.sample();
      this.emitProgress();
      if (now - this.lastSaveAt >= SAVE_INTERVAL_MS) {
        this.lastSaveAt = now;
        const save = () => this.saveControl().catch((err) => this.log('warn', `Control file save failed: ${String(err)}`));
        // saveControl() flushes the data before it writes the bitmap that
        // claims it — with sparse preallocation the .part reports its final
        // size from the very first tick, so the on-disk trim guard cannot see
        // unwritten holes. The write ORDER is the guard.
        save();
      }
      if (now - this.lastAdaptAt >= ADAPT_INTERVAL_MS) {
        this.lastAdaptAt = now;
        this.adapt(now);
      }
    }, TICK_MS);
    this.ticker.unref?.();
  }

  stopTicker() {
    if (this.ticker) {
      clearInterval(this.ticker);
      this.ticker = null;
    }
  }

  async saveControl() {
    const data = this.toControlFile();
    if (!data || !this.partPath || !this.info?.acceptRanges || !this.config.resumable) return;
    // Flush the DATA before the bitmap that claims it. With sparse
    // preallocation the .part reports its final size from the very first
    // tick, so nothing on disk can contradict the bitmap — the ordering is
    // the only thing that keeps the bitmap honest. Every write path goes
    // through here, so no caller can forget it.
    const w = this.writer;
    if (w && !w.closed) {
      try { await w.sync(); } catch (e) { /* sync failed — the bitmap still records what the writer saw */ }
    }
    await saveControlFile(controlFilePath(this.partPath), data);
  }

  async closeWriter() {
    const writer = this.writer;
    this.writer = null;
    if (writer) await writer.close().catch(() => {});
  }

  async deleteArtifacts() {
    if (this.partPath) {
      await rm(this.partPath, { force: true }).catch(() => {});
      await removeControlFile(controlFilePath(this.partPath)).catch(() => {});
    }
    // Only ever delete the final path when this task actually created it:
    // a cancel must not be able to destroy a pre-existing user file that the
    // rename policy deliberately stepped around.
    if (this.finalPath && this.finalPathWritten) {
      await rm(this.finalPath, { force: true }).catch(() => {});
    }
  }

  /**
   * @param {any} ctl
   * @param {any} info
   */
  controlMatches(ctl, info) {
    if (ctl.url !== this.config.url || !ctl.acceptRanges) return false;
    if (ctl.size !== info.size) return false;
    return this.validatorsMatch(ctl.etag, ctl.lastModified, info);
  }

  /**
   * @param {any} previous
   * @param {any} info
   */
  sameEntity(previous, info) {
    if (previous.size !== info.size) return false;
    return this.validatorsMatch(previous.etag, previous.lastModified, info);
  }

  /**
   * @param {string | null} etag
   * @param {string | null} lastModified
   * @param {any} info
   */
  validatorsMatch(etag, lastModified, info) {
    if (etag && info.etag) return etag === info.etag;
    if (lastModified && info.lastModified) return lastModified === info.lastModified;
    return this.config.resumeValidation === 'lenient';
  }

  /**
   * @param {any} info
   */
  segmentOptions(info) {
    return {
      minSplitSize: this.config.minSplitSize,
      pieceSelection: this.config.pieceSelection,
      allowSplit: info.acceptRanges && info.size !== null && !this.forceSingleConnection,
      dynamicMinSplit: this.dynamicMinSplit,
      tailMicroSplit: this.config.adaptiveConnections && !this.forceSingleConnection,
    };
  }

  /** Host (registrable domain) for per-domain conn-cap hints. */
  hostFromUrl() {
    try {
      return new URL(this.config.url).host;
    } catch (_) {
      return String(this.config.url || '').split('/')[0] || 'unknown';
    }
  }

  buildHeaders() {
    const headers = { 'User-Agent': this.config.userAgent, ...this.config.headers };
    if (this.config.referer) headers.Referer = this.config.referer;
    if (this.config.cookies) headers.Cookie = this.config.cookies;
    if (this.config.auth) headers.Authorization = basicAuthHeader(this.config.auth);
    return headers;
  }

  /**
   * Per-target request headers. Mirrors arrive from remote metalink
   * documents or imported lists — machine-added targets that did not earn
   * the row's credentials. Unless a mirror shares the row URL's registrable
   * domain (the normal same-CDN-family case), it is fetched WITHOUT the
   * row's Cookie/Authorization; the primary URL is always fully credited.
   */
  headersForTarget(targetUrl) {
    const hasCreds = this.baseHeaders && (this.baseHeaders.Cookie || this.baseHeaders.Authorization);
    if (!hasCreds) return this.baseHeaders;
    try {
      const rowHost = new URL(this.config.url).hostname;
      const tHost = new URL(String(targetUrl)).hostname;
      if (isSameRegistrableDomain(rowHost, tHost)) return this.baseHeaders;
    } catch (_) {
      return this.baseHeaders;
    }
    const h = { ...this.baseHeaders };
    delete h.Cookie;
    delete h.Authorization;
    return h;
  }

  elapsedMs() {
    const running = this.runFinished !== null ? Date.now() - this.sessionStartedAt : 0;
    return this.elapsedBeforeSession + running;
  }

  /**
   * @param {any} next
   */
  setState(next) {
    const prev = this.stateValue;
    if (prev === next) return;
    this.stateValue = next;
    this.emit('state', next, prev);
  }

  emitProgress() {
    if (this.listenerCount('progress') > 0) this.emit('progress', this.getProgress());
  }

  /**
   * @param {'debug' | 'info' | 'warn' | 'error'} level
   * @param {string} message
   */
  log(level, message) {
    if (this.listenerCount('log') > 0) this.emit('log', { level, message, time: Date.now() });
  }
}

module.exports = {
  DownloadTask,
  resolveConfig,
};
