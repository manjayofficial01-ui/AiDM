'use strict';

/**
 * "May AiDM open this path?" — the guard behind the open-file / open-folder
 * IPC handlers.
 *
 * A path qualifies when it is one of AiDM's own: a recorded download's file
 * or save folder, a location inside a configured save root, or a file inside
 * AiDM's own yt-dlp log folder. Existence alone must never be enough — the
 * renderer could otherwise ask the shell to open ANY path on the disk.
 *
 * Containment is checked on CANONICAL paths. canonicalSavePath()
 * (src/save-paths.js) resolves symlinks and junctions, so a junction planted
 * inside a download folder that points somewhere else on the disk does NOT
 * pass. A purely lexical check (path.resolve) would have accepted it.
 *
 * Pure module: no Electron, no app state. Unit-tested directly.
 */

const fs = require('fs');
const path = require('path');
const { canonicalSavePath } = require('./save-paths');

/**
 * Windows paths are case-insensitive and realpath returns the true on-disk
 * casing, so compare case-insensitively there.
 */
function samePath(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  return process.platform === 'win32' && a.toLowerCase() === b.toLowerCase();
}

/**
 * Is `candidate` `root` itself, or inside it? Both sides must already be
 * canonical.
 */
function contains(root, candidate) {
  if (!root || !candidate) return false;
  if (samePath(root, candidate)) return true;
  const relative = path.relative(root, candidate);
  if (relative === '' || path.isAbsolute(relative)) return false;
  return relative !== '..' && !relative.startsWith('..' + path.sep);
}

/**
 * @param {string} candidate the path the renderer asked to open
 * @param {{ downloads?: { filepath?: string, savePath?: string }[],
 *           roots?: string[], logDir?: string | null }} [context]
 * @returns {boolean}
 */
function isOwnedPath(candidate, context = {}) {
  if (!candidate || typeof candidate !== 'string' || candidate.includes('\0')) return false;

  let absolute;
  try {
    absolute = canonicalSavePath(path.resolve(candidate));
  } catch {
    return false;
  }
  // canonicalSavePath returns null for a dangling link or an unresolvable
  // path: its eventual target is unknown, so it can never be AiDM's.
  if (!absolute) return false;

  let exists = false;
  try { exists = fs.existsSync(absolute); } catch (e) { exists = false; }
  if (!exists) return false;

  const downloads = Array.isArray(context.downloads) ? context.downloads : [];
  const roots = Array.isArray(context.roots) ? context.roots : [];

  // Exact match on any recorded download's file or save folder (the common case).
  for (const d of downloads) {
    if (!d) continue;
    if (d.filepath && samePath(canonicalSavePath(d.filepath), absolute)) return true;
    if (d.savePath && samePath(canonicalSavePath(d.savePath), absolute)) return true;
  }

  // Or inside a configured save location (default + per-category).
  for (const root of roots) {
    if (!root) continue;
    const canonicalRoot = canonicalSavePath(root);
    if (canonicalRoot && contains(canonicalRoot, absolute)) return true;
  }

  // AiDM's own yt-dlp log folder.
  if (context.logDir) {
    const canonicalLog = canonicalSavePath(context.logDir);
    if (canonicalLog && contains(canonicalLog, absolute)) return true;
  }

  return false;
}

module.exports = { isOwnedPath, samePath, contains };
