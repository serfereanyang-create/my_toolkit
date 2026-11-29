// JavaScript (CommonJS), window-chrome.cjs, Node.js / Electron main process.
'use strict';

const DEFAULT_SIZE = Object.freeze({ width: 1200, height: 800 });
const MINIMUM_SIZE = Object.freeze({ width: 600, height: 400 });

// src/styles.css :root / :root[data-theme='dark']:
// window/page = --bg-app-solid, sidebar = --bg-side-solid, symbolColor = --fg.
const PALETTE = Object.freeze({
  dark: Object.freeze({
    window: '#191a1c',
    page: '#191a1c',
    sidebar: '#131416',
    symbolColor: '#d4d4d4',
  }),
  light: Object.freeze({
    window: '#fcfcfb',
    page: '#fcfcfb',
    sidebar: '#f3f3f1',
    symbolColor: '#262626',
  }),
});

/** Explicit modes win; system follows the supplied OS boolean; otherwise dark. */
function resolveWindowMode(preference, shouldUseDarkColors = true) {
  if (preference === 'light' || preference === 'dark') return preference;
  if (preference === 'system') return shouldUseDarkColors ? 'dark' : 'light';
  return 'dark';
}

/** Returns a fresh palette; omitted or unrecognized modes use dark. */
function windowColors(mode) {
  return { ...PALETTE[resolveWindowMode(mode)] };
}

function pixelSize(value, fallback) {
  return Number.isFinite(value) && value >= 1 && value <= Number.MAX_SAFE_INTEGER
    ? Math.floor(value)
    : fallback;
}

/**
 * Returns { width, height, minWidth, minHeight } in integer logical pixels.
 * Displays accept Electron workArea/workAreaSize or plain { width, height }.
 * Both sizes fit every valid work area; invalid displays are ignored. Missing
 * screens leave the sanitized requested sizes unchanged, with default >= min.
 * Invalid requested dimensions fall back independently to 1200x800 / 600x400.
 */
function fitWindowBounds(displays, defaultSize = DEFAULT_SIZE, minimumSize = MINIMUM_SIZE) {
  let availableWidth = Infinity;
  let availableHeight = Infinity;
  for (const display of Array.isArray(displays) ? displays : []) {
    const area = display?.workArea ?? display?.workAreaSize ?? display;
    const width = pixelSize(area?.width, null);
    const height = pixelSize(area?.height, null);
    if (width === null || height === null) continue;
    availableWidth = Math.min(availableWidth, width);
    availableHeight = Math.min(availableHeight, height);
  }

  const minWidth = Math.min(pixelSize(minimumSize?.width, MINIMUM_SIZE.width), availableWidth);
  const minHeight = Math.min(pixelSize(minimumSize?.height, MINIMUM_SIZE.height), availableHeight);
  const width = Math.min(
    Math.max(pixelSize(defaultSize?.width, DEFAULT_SIZE.width), minWidth),
    availableWidth,
  );
  const height = Math.min(
    Math.max(pixelSize(defaultSize?.height, DEFAULT_SIZE.height), minHeight),
    availableHeight,
  );
  return { width, height, minWidth, minHeight };
}

/**
 * Center clamps to [16, 32] (invalid -> 24); invalid/overflowing zoom -> 1.
 * Both axes use max(0, round((base + 6) * zoom - 6)), with base X = 16.5
 * and base Y = 16.5 + center - 24. No Electron or system state is read.
 */
function trafficLightPosition(center = 24, zoom = 1) {
  const row = Number.isFinite(center) ? Math.min(32, Math.max(16, center)) : 24;
  const scale = Number.isFinite(zoom) && zoom > 0 && Number.isFinite(30.5 * zoom) ? zoom : 1;
  const compensate = value => Math.max(0, Math.round((value + 6) * scale - 6));
  return { x: compensate(16.5), y: compensate(16.5 + row - 24) };
}

module.exports = { resolveWindowMode, windowColors, fitWindowBounds, trafficLightPosition };
