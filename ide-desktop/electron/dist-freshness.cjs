'use strict';
/**
 * Staleness check for the packaged renderer.
 *
 * The smoke scripts (`test:app-ui` and its ~20 variants) do not build: they
 * launch the real app, which loads `dist/index.html`. A `dist/` left over from
 * an earlier session therefore makes every one of those checks pass against
 * code that is no longer in `src/` — a green run that says nothing about the
 * working tree. That is worse than a red one, so the app refuses to start
 * against a stale bundle unless it was asked to explicitly.
 *
 * Why mtimes and not a hash: the build has no content manifest we could read
 * cheaply, and re-hashing a 4 MB bundle on every launch costs more than the
 * risk it removes. mtime is what `vite build` leaves behind and is monotonic
 * with the source edits that produced it.
 *
 * Escape hatch: `YOYCODE_ALLOW_STALE_DIST=1`, for smoke runs that are
 * deliberately exercising a pinned build.
 */

const fs = require('node:fs');
const path = require('node:path');

const SOURCE_DIRS = ['src'];
const SOURCE_FILES = ['index.html', 'vite.config.ts', 'package.json'];
/** Directories under the repo root whose changes do not affect the bundle. */
const IGNORED_SEGMENTS = new Set(['node_modules', 'dist', 'out', '.git', 'coverage']);

/** Newest mtime among the sources that feed `vite build`, or null if none found. */
function newestSourceMtime(root) {
  let newest = null;
  const visitFile = (file) => {
    try {
      const stat = fs.statSync(file);
      if (newest === null || stat.mtimeMs > newest) newest = stat.mtimeMs;
    } catch {
      // A file that vanished between readdir and stat is not a source of truth.
    }
  };

  for (const name of SOURCE_FILES) visitFile(path.join(root, name));

  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (IGNORED_SEGMENTS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(?:tsx?|jsx?|css|html|json)$/.test(entry.name)) visitFile(full);
    }
  };
  for (const dir of SOURCE_DIRS) walk(path.join(root, dir));
  return newest;
}

/**
 * @returns {{ stale: boolean, reason: string }} `stale` is false when there is
 *   no packaged build to compare against (a dev run), so callers can call this
 *   unconditionally.
 */
function checkDistFreshness(root) {
  const distHtml = path.join(root, 'dist', 'index.html');
  let built;
  try {
    built = fs.statSync(distHtml).mtimeMs;
  } catch {
    return { stale: false, reason: 'no packaged build' };
  }
  const newest = newestSourceMtime(root);
  if (newest === null) return { stale: false, reason: 'no source files found' };
  if (newest <= built) return { stale: false, reason: 'dist is current' };

  const ageMinutes = Math.round((newest - built) / 60000);
  return {
    stale: true,
    reason: `dist/index.html is older than src/ by ${ageMinutes} min; ` +
      'run `npm run build` (or set YOYCODE_ALLOW_STALE_DIST=1 to test this bundle on purpose)',
  };
}

module.exports = { checkDistFreshness, newestSourceMtime };
