#!/usr/bin/env node
/**
 * Sync the vendored `ip` shim into the tree where the lockfile's link expects it.
 *
 * WHY THIS EXISTS
 * ---------------
 * package.json overrides the abandoned `ip` package (GHSA-2p57-rm9w-gvfp has no
 * upstream patch) with the audited shim at tools/shims/node-ip. npm resolves an
 * overrides `file:` specifier relative to the package that declares the
 * dependency — bittorrent-tracker — not relative to the project root, so the
 * lockfile pins `node_modules/ip` as a link to
 * `node_modules/bittorrent-tracker/tools/shims/node-ip`. That target lives
 * inside bittorrent-tracker's published tarball, which does NOT ship its
 * tools/ directory, so a fresh `npm ci` leaves the link dangling and both
 * `test/ip-shim.js` and `electron-builder` fail.
 *
 * This script materializes the target from the repo's own copy. It is wired as
 * a `postinstall` script so plain `npm install` and `npm ci` both repair the
 * tree automatically, and it is idempotent: it copies only when the target is
 * missing or differs from the shim.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'tools', 'shims', 'node-ip');
const DEST = path.join(ROOT, 'node_modules', 'bittorrent-tracker', 'tools', 'shims', 'node-ip');

function same(a, b) {
  const sa = fs.statSync(a);
  const sb = fs.statSync(b);
  if (sa.isDirectory() !== sb.isDirectory()) return false;
  if (!sa.isDirectory()) return sa.size === sb.size && fs.readFileSync(a, 'utf8') === fs.readFileSync(b, 'utf8');
  const names = fs.readdirSync(a).filter((n) => n !== '.DS_Store');
  const other = fs.readdirSync(b);
  if (names.length !== other.length) return false;
  return names.every((n) => other.includes(n) && same(path.join(a, n), path.join(b, n)));
}

function main() {
  if (!fs.existsSync(path.join(SRC, 'index.js'))) {
    console.error('[install-ip-shim] missing shim source:', SRC);
    process.exit(1);
  }
  if (fs.existsSync(DEST) && same(SRC, DEST)) {
    console.log('[install-ip-shim] shim already in place');
    return;
  }
  fs.mkdirSync(path.dirname(DEST), { recursive: true });
  fs.rmSync(DEST, { recursive: true, force: true });
  fs.cpSync(SRC, DEST, { recursive: true });
  console.log('[install-ip-shim] synced tools/shims/node-ip -> node_modules/bittorrent-tracker/tools/shims/node-ip');
}

main();
