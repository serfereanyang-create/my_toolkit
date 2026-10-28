'use strict';
/*
 * Refuse to run a smoke script against a packaged renderer older than `src/`.
 *
 * Only the scripts that load `electron/main.cjs` need this: they launch the
 * real app, which loads `dist/index.html`, and none of them build first. A
 * `dist/` left over from an earlier session makes them pass against code that
 * no longer exists — measured on this repo, `dist/` was 99 minutes behind while
 * four fixes sat unbuilt. A green line about the wrong bytes is worse than no
 * line at all.
 *
 * Usage, right after `require('./lib/probe-guard.cjs')`:
 *
 *   require('./lib/require-fresh-dist.cjs');
 *
 * It exits non-zero rather than warning: the PASS/FAIL line is the whole point
 * of these runs, and anything printed above it gets scrolled past. Set
 * `YOYCODE_ALLOW_STALE_DIST=1` when a pinned bundle is deliberately under test.
 */
const path = require('node:path');
const root = path.resolve(__dirname, '..', '..');
const { checkDistFreshness } = require(path.join(root, 'electron', 'dist-freshness.cjs'));

if (!process.env.VITE_DEV_SERVER_URL && process.env.YOYCODE_ALLOW_STALE_DIST !== '1') {
  const { stale, reason } = checkDistFreshness(root);
  if (stale) {
    console.error(`[fresh-dist] refusing to run against a stale build: ${reason}`);
    process.exit(1);
  }
}
