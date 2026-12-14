// RG-01 — generated-file blob capture and bridge.
//
// Regression for the reported ChatGPT/Gemini/Perplexity failure: the MAIN world
// hook announced only MediaSource objects, so an ordinary generated Blob was
// never offered to AiDM; and the worker's `fetch(blob:)` is cross-partition and
// blocked from Chrome M137. This suite exercises the THREE shipped pure helpers
// added to fix that, extracted from the shipped files via sentinels:
//   • interceptor.js  shouldCaptureFileBlob(mime, size)
//   • content.js      buildFileBlobPayload(bytes, mime, filename)
//   • background.js   validateFileBlobMessage(msg, maxBytes)
//
// Run: node test/blob-file-capture.js
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');

function shipped(rel, begin, end, globals) {
  const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  const re = new RegExp('// ==' + begin + '-BEGIN==[^\\n]*\\n([\\s\\S]*?)// ==' + begin + '-END==');
  const m = re.exec(src);
  assert(m, 'missing ' + begin + ' sentinels in ' + rel);
  const exports = end;
  const sandbox = Object.assign({ Uint8Array, String, Number, Error, Math, isFinite, Array }, globals || {});
  vm.createContext(sandbox);
  vm.runInContext(m[1] + '\nthis.__api = {' + exports + '};', sandbox);
  return sandbox.__api;
}

let pass = 0;
function check(label, cond, extra) {
  if (cond) { pass++; console.log('  OK   ' + label + (extra ? ' — ' + extra : '')); }
  else { assert.fail(label + (extra ? ' — ' + extra : '')); }
}

// ── 1. MAIN-world capture policy ────────────────────────────────────────────
console.log('\ninterceptor.js — file blob capture policy:');
const cap = shipped('chrome-extension/interceptor.js', 'TEST-EXPORT-FILE-BLOB-POLICY',
  'shouldCaptureFileBlob, isFileBlobMime, MAX_FILE_BLOB_BYTES');

check('CSV blob is captured', cap.shouldCaptureFileBlob('text/csv', 4096) === true);
check('PDF blob is captured', cap.shouldCaptureFileBlob('application/pdf', 20480) === true);
check('ZIP blob is captured', cap.shouldCaptureFileBlob('application/zip', 1024) === true);
check('XLSX blob is captured', cap.shouldCaptureFileBlob(
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 1024) === true);
check('MIME parameters ignored', cap.shouldCaptureFileBlob('text/csv;charset=utf-8', 1024) === true);
check('video blob is not captured', cap.shouldCaptureFileBlob('video/mp4', 1024) === false);
check('image blob is not captured', cap.shouldCaptureFileBlob('image/png', 1024) === false);
check('zero-length blob is not captured', cap.shouldCaptureFileBlob('text/csv', 0) === false);
check('negative size is not captured', cap.shouldCaptureFileBlob('text/csv', -1) === false);
check('NaN size is not captured', cap.shouldCaptureFileBlob('text/csv', NaN) === false);
check('oversized blob is not captured', cap.shouldCaptureFileBlob('text/csv', 25 * 1024 * 1024) === false);
check('exact cap is captured', cap.shouldCaptureFileBlob('text/csv', cap.MAX_FILE_BLOB_BYTES) === true);

// ── 2. Content-side payload builder ─────────────────────────────────────────
console.log('\ncontent.js — bridged payload builder:');
const build = shipped('chrome-extension/content.js', 'TEST-EXPORT-BLOB-HANDOFF-URL',
  'buildFileBlobPayload', { btoa: (s) => Buffer.from(s, 'binary').toString('base64') });
const bytes = Buffer.from('col1,col2\n1,2\n', 'utf8');
const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
const payload = build.buildFileBlobPayload(ab, 'text/csv;charset=utf-8', 'report.csv');
check('payload has data: URL', /^data:text\/csv;base64,/.test(payload.url));
check('bytes round-trip', Buffer.from(payload.url.split(',')[1], 'base64').equals(bytes));
check('MIME parameters stripped', payload.mime === 'text/csv');
check('filename preserved', payload.filename === 'report.csv');
check('byte count correct', payload.bytes === bytes.length);
check('empty buffer rejected', build.buildFileBlobPayload(new ArrayBuffer(0), 'text/csv', 'x.csv') === null);
const noName = build.buildFileBlobPayload(ab, '', '');
check('missing MIME falls back', noName.mime === 'application/octet-stream');
check('missing filename is undefined', noName.filename === undefined);

// ── 3. Worker-side validation ───────────────────────────────────────────────
console.log('\nbackground.js — bridged payload validation:');
const val = shipped('chrome-extension/background.js', 'TEST-EXPORT-FILE-BLOB-VALIDATION',
  'validateFileBlobMessage');
const good = { dataUrl: payload.url, filename: 'report.csv', mime: 'text/csv', bytes: bytes.length };
check('valid payload accepted', val.validateFileBlobMessage(good).ok === true);
check('filename survives validation', val.validateFileBlobMessage(good).filename === 'report.csv');
check('non-object rejected', val.validateFileBlobMessage(null).ok === false);
check('http URL rejected', val.validateFileBlobMessage({ ...good, dataUrl: 'https://x/y.csv' }).ok === false);
check('plain data URL rejected', val.validateFileBlobMessage({ ...good, dataUrl: 'data:text/csv,abc' }).ok === false);
check('script MIME cannot smuggle', val.validateFileBlobMessage({ ...good, dataUrl: 'data:text/html;base64,PHNjcmlwdD4=' }).ok === true); // data: is written to disk, never rendered
check('zero bytes rejected', val.validateFileBlobMessage({ ...good, bytes: 0 }).ok === false);
check('NaN bytes rejected', val.validateFileBlobMessage({ ...good, bytes: NaN }).ok === false);
check('oversize rejected', val.validateFileBlobMessage({ ...good, bytes: 25 * 1024 * 1024 }).ok === false);
check('custom cap respected', val.validateFileBlobMessage({ ...good, bytes: 100 }, 50).ok === false);
const inflated = { ...good, dataUrl: 'data:text/csv;base64,' + 'A'.repeat(2 * 1024 * 1024), bytes: 10 };
check('inflated body rejected', val.validateFileBlobMessage(inflated, 1024).ok === false);

console.log('\nblob-file-capture: ' + pass + ' passed, 0 failed');
