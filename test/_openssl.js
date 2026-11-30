'use strict';

/**
 * OpenSSL resolution for the TLS test suites.
 *
 * Two suites (http2-transport.js, transport-tls.js) need a self-signed
 * certificate, and the only portable way to mint one is the `openssl` binary.
 * They used to call `execFileSync('openssl', ...)` at module load, which
 * threw ENOENT on any machine without OpenSSL on PATH — and because
 * test/run-all.js stops the whole chain at the first failing suite, that
 * aborted `npm test` at suite 52 of 122. The remaining 70 suites (including
 * transport-tls.js itself) never ran, so a missing dev tool silently turned
 * the entire suite green-or-nothing instead of a real result.
 *
 * This helper resolves an OpenSSL binary in three steps:
 *   1. `openssl` on PATH
 *   2. the Git for Windows bundled OpenSSL (Windows)
 *   3. nothing -> the caller SKIPS the suite loudly and exits 0
 *
 * Leading underscore: test/run-all.js skips `_`-prefixed files as suites, so
 * this is a helper, not a suite of its own.
 */

const path = require('path');
const { execFileSync } = require('child_process');

/** Candidate OpenSSL binaries, in preference order. */
function candidates() {
  const out = ['openssl'];
  if (process.platform === 'win32') {
    const roots = [
      process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Git', 'usr', 'bin'),
      process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Git', 'usr', 'bin'),
      process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'Git', 'usr', 'bin'),
      process.env.SystemDrive && path.join(process.env.SystemDrive, 'Program Files', 'Git', 'usr', 'bin'),
    ].filter(Boolean);
    for (const root of roots) out.push(path.join(root, 'openssl.exe'));
  }
  return out;
}

/**
 * The first candidate that actually runs, or null when OpenSSL is absent.
 * @returns {string|null}
 */
function resolveOpenssl() {
  for (const candidate of candidates()) {
    try {
      execFileSync(candidate, ['version'], { stdio: 'ignore', timeout: 10000 });
      return candidate;
    } catch (e) { /* not there, or not usable — try the next one */ }
  }
  return null;
}

/**
 * Mint a self-signed localhost certificate.
 *
 * @param {string} keyPath
 * @param {string} certPath
 * @returns {string|null} the openssl binary used, or null when OpenSSL is absent
 */
function makeSelfSignedCert(keyPath, certPath) {
  const bin = resolveOpenssl();
  if (!bin) return null;
  execFileSync(bin, [
    'req', '-x509', '-newkey', 'rsa:2048', '-keyout', keyPath, '-out', certPath,
    '-days', '1', '-nodes', '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1',
  ], { stdio: 'ignore' });
  return bin;
}

/**
 * Report an environment-caused skip and end the suite successfully, so the
 * rest of test/run-all.js still runs.
 *
 * @param {string} suite
 */
function skipSuite(suite) {
  console.log(`SKIP ${suite} — OpenSSL is not available on this machine.`);
  console.log('     Install OpenSSL (or Git for Windows) to run this suite.');
  process.exit(0);
}

module.exports = { candidates, resolveOpenssl, makeSelfSignedCert, skipSuite };
