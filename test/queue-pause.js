// Queue row lifecycle: pausing rows that run OUTSIDE the engine, and stale
// progress ticks against a queued row.
//
// Two defects are covered here:
//
// 1. pauseDownload() only flipped a no-engine row to 'paused' when
//    `provider === 'youtube'`. Gallery (gallery-dl), course (yt-dlp
//    --yes-playlist), HLS and DASH rows carry NO provider, so their status
//    stayed 'downloading' — their abort watchers all key off
//    `status === 'paused'`, so the child process kept downloading and the
//    Pause button did nothing.
//
// 2. A stale progress tick could promote a 'queued' row to 'downloading'. A
//    queued row has no engine task, so such a tick is always from the
//    previous run. The phantom 'downloading' consumed a concurrency slot
//    while _fillQueue only starts rows whose status is exactly 'queued', so
//    the row was stranded for good.
//
// Run: node test/queue-pause.js
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  OK  ', name, extra === undefined ? '' : `(${extra})`); }
  else { fail++; console.log('  FAIL', name, extra === undefined ? '' : `(${extra})`); }
}

const settingsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aidm-queue-pause-'));
fs.writeFileSync(path.join(settingsDir, '.aidm_settings.json'),
  JSON.stringify({ autoResume: false, defaultSegments: 4, maxConcurrentDownloads: 2 }, null, 2));
const previousHome = process.env.USERPROFILE;
process.env.USERPROFILE = settingsDir;

const { DownloadManager } = require('../src/download-manager');

try {
  const dm = new DownloadManager();

  // A row that runs outside the engine: no engine task, a child process owns
  // it, and its abort watcher watches `status === 'paused'`.
  function makeRow(id, extra) {
    const row = {
      id,
      url: `https://example.test/${id}`,
      filename: `${id}.bin`,
      category: 'document',
      savePath: settingsDir,
      filepath: path.join(settingsDir, `${id}.bin`),
      status: 'downloading',
      addedAt: Date.now(),
      downloaded: 0,
      totalSize: 1000,
      speed: 100,
      percent: 10,
      segments: 4,
      isTorrent: false,
      isGallery: false,
      isCourse: false,
      isHls: false,
      isDash: false,
      ...extra,
    };
    dm.downloads.set(id, row);
    return row;
  }

  console.log('\n── 1. pausing a row that runs outside the engine ──');
  {
    const cases = [
      ['youtube row', { provider: 'youtube' }],
      ['gallery row', { isGallery: true }],
      ['course row', { isCourse: true }],
      ['hls row', { isHls: true }],
      ['dash row', { isDash: true }],
    ];
    for (const [label, extra] of cases) {
      const id = `pause-${label.replace(/\s+/g, '-')}`;
      const row = makeRow(id, extra);
      dm.pauseDownload(id);
      const after = dm.downloads.get(id);
      check(`${label} pauses`, after && after.status === 'paused', after && after.status);
    }
  }

  console.log('\n── 2. a row WITH engine state is untouched by the no-engine branch ──');
  {
    const id = 'engine-backed';
    const row = makeRow(id);
    // Pretend the engine owns this row.
    dm.engine.getDownload = () => ({ id });
    dm.pauseDownload(id);
    const after = dm.downloads.get(id);
    check('engine-backed row keeps its status (engine.pauseDownload owns it)',
      after && after.status === 'downloading', after && after.status);
    dm.engine.getDownload = () => undefined;
  }

  console.log('\n── 3. a stale progress tick must not promote a queued row ──');
  {
    const id = 'stale-tick';
    const row = makeRow(id, { status: 'queued' });
    dm.engine.emit('download-progress', {
      id, downloaded: 500, totalSize: 1000, speed: 200, percent: 50,
    });
    const after = dm.downloads.get(id);
    check('a queued row survives a stale progress tick',
      after && after.status === 'queued', after && after.status);
  }

  console.log('\n── 4. a live row is still promoted to downloading ──');
  {
    const id = 'live-tick';
    makeRow(id, { status: 'connecting' });
    dm.engine.emit('download-progress', {
      id, downloaded: 500, totalSize: 1000, speed: 200, percent: 50,
    });
    const after = dm.downloads.get(id);
    check('a connecting row becomes downloading on a live tick',
      after && after.status === 'downloading', after && after.status);
  }

  console.log('\n── 5. a queued row is still picked up by the queue ──');
  {
    // Clear the rows used above: a row left in 'downloading' occupies a
    // concurrency slot, and with maxConcurrent=2 the queue would not start.
    dm.downloads.clear();
    dm.queue.length = 0;
    const id = 'starts-when-a-slot-frees';
    makeRow(id, { status: 'queued' });
    dm.queue.push(id);
    let started = null;
    dm._startDownload = (dl) => { started = dl; };
    dm._processQueue();
    check('the queued row was started', started && started.id === id,
      started && started.id);
  }
} finally {
  process.env.USERPROFILE = previousHome;
  try { fs.rmSync(settingsDir, { recursive: true, force: true }); } catch (e) { /* temp */ }
}

console.log(`\nqueue-pause: ${pass} passed, ${fail} failed`);
process.exitCode = fail ? 1 : 0;
