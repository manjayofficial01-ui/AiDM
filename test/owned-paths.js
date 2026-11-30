// The open-file / open-folder guard (src/owned-paths.js).
//
// AiDM may open a path only when it is AiDM's own: a recorded download's
// file or save folder, a location inside a configured save root, or a file
// inside AiDM's yt-dlp log folder.
//
// The guard used to compare LEXICAL paths (path.resolve), which never
// touches the filesystem. A junction planted INSIDE a download folder that
// points somewhere else on the disk therefore passed every containment
// check — the renderer could ask the shell to open a file outside every
// folder the user configured.
//
// Run: node test/owned-paths.js
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const { isOwnedPath } = require('../src/owned-paths');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  OK  ', name, extra === undefined ? '' : `(${extra})`); }
  else { fail++; console.log('  FAIL', name, extra === undefined ? '' : `(${extra})`); }
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'aidm-owned-'));
const SAVES = path.join(TMP, 'saves');
const OUTSIDE = path.join(TMP, 'outside');
const LOGS = path.join(TMP, 'logs');
fs.mkdirSync(SAVES, { recursive: true });
fs.mkdirSync(OUTSIDE, { recursive: true });
fs.mkdirSync(LOGS, { recursive: true });

fs.writeFileSync(path.join(SAVES, 'legit.bin'), 'x');
fs.writeFileSync(path.join(SAVES, 'recorded.bin'), 'x');
fs.writeFileSync(path.join(OUTSIDE, 'secret.txt'), 'top secret');
fs.writeFileSync(path.join(LOGS, 'yt.log'), 'log line');

const context = {
  downloads: [
    { filepath: path.join(SAVES, 'legit.bin'), savePath: SAVES },
    { filepath: path.join(SAVES, 'recorded.bin'), savePath: SAVES },
  ],
  roots: [SAVES],
  logDir: LOGS,
};

console.log('\n── 1. ordinary paths ──');
check('a file inside the save root is allowed',
  isOwnedPath(path.join(SAVES, 'legit.bin'), context));
check('the save root itself is allowed', isOwnedPath(SAVES, context));
check('a recorded download file is allowed',
  isOwnedPath(path.join(SAVES, 'recorded.bin'), context));
check('a file in the yt-dlp log dir is allowed',
  isOwnedPath(path.join(LOGS, 'yt.log'), context));
check('a file outside every root is refused',
  !isOwnedPath(path.join(OUTSIDE, 'secret.txt'), context));
check('a path that does not exist is refused',
  !isOwnedPath(path.join(SAVES, 'nope.bin'), context));
check('an empty path is refused', !isOwnedPath('', context));
check('a path with a null byte is refused',
  !isOwnedPath(path.join(SAVES, 'legit.bin') + '\0.txt', context));
check('a non-string is refused', !isOwnedPath({ toString: () => SAVES }, context));

console.log('\n── 2. a junction inside the save root must not escape it ──');
{
  const junction = path.join(SAVES, 'escape');
  let created = false;
  try {
    fs.symlinkSync(OUTSIDE, junction, 'junction');
    created = true;
  } catch (e) {
    // A directory symlink is the same test where junctions are unavailable.
    try {
      fs.symlinkSync(OUTSIDE, junction, 'dir');
      created = true;
    } catch (e2) { /* no symlink rights on this machine */ }
  }
  if (!created) {
    console.log('  SKIP junction escape — this machine cannot create symlinks');
  } else {
    const escapePath = path.join(junction, 'secret.txt');
    check('the junction target really is outside the save root',
      fs.existsSync(escapePath));
    check('a file reached THROUGH a junction out of the save root is refused',
      !isOwnedPath(escapePath, context), escapePath);
    check('the junction directory itself is refused',
      !isOwnedPath(junction, context));
    check('a legit file next to the junction is still allowed',
      isOwnedPath(path.join(SAVES, 'legit.bin'), context));
  }
}

console.log('\n── 3. a lexical traversal is still refused ──');
check('a relative traversal out of the save root is refused',
  !isOwnedPath(path.join(SAVES, '..', 'outside', 'secret.txt'), context));
check('a traversal that stays inside the save root is allowed',
  isOwnedPath(path.join(SAVES, 'sub', '..', 'legit.bin'), context));

console.log('\n── 4. an empty context owns nothing ──');
check('with no roots and no downloads, nothing is owned',
  !isOwnedPath(path.join(SAVES, 'legit.bin'), { downloads: [], roots: [], logDir: null }));

try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* temp */ }

console.log(`\nowned-paths: ${pass} passed, ${fail} failed`);
process.exitCode = fail ? 1 : 0;
