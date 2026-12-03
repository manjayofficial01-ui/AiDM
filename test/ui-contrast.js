// A11Y-01 contract: WCAG AA small-text contrast for the shipped theme tokens.
//
// Computes real contrast ratios from ui/styles.css over every surface a row
// can reach (plain, hover, selected, table header), including the translucent
// state-badge tints. No browser or network required.
//
// Run: node test/ui-contrast.js
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const css = fs.readFileSync(path.join(ROOT, 'ui', 'styles.css'), 'utf8');
const AA_SMALL = 4.5;

let pass = 0, fail = 0;
function check(name, fn) {
  try { fn(); pass++; console.log('  OK  ', name); }
  catch (e) { fail++; console.log('  FAIL', name, '—', e.message); }
}

function themeBlock(startMarker, endMarker) {
  const a = css.indexOf(startMarker);
  const b = endMarker ? css.indexOf(endMarker, a) : css.indexOf('\n}', a) + 2;
  assert(a >= 0 && b > a, `theme block not found: ${startMarker}`);
  return css.slice(a, b);
}
const DARK = themeBlock(':root, html[data-theme="dark"]', 'html[data-theme="light"]');
const LIGHT = themeBlock('html[data-theme="light"]', '* { margin: 0');

function rawTokens(block) {
  const map = new Map();
  for (const m of block.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) map.set(m[1], m[2].trim());
  return map;
}

function parseColor(value, raw) {
  let v = String(value || '').trim();
  const varMatch = v.match(/^var\((--[\w-]+)\)$/);
  if (varMatch) {
    assert(raw.has(varMatch[1]), `undefined token ${varMatch[1]}`);
    return parseColor(raw.get(varMatch[1]), raw);
  }
  let m = v.match(/^#([0-9a-f]{6})$/i);
  if (m) {
    const n = parseInt(m[1], 16);
    return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255, a: 1 };
  }
  m = v.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+)\s*)?\)$/i);
  if (m) return { r: +m[1], g: +m[2], b: +m[3], a: m[4] === undefined ? 1 : +m[4] };
  throw new Error(`unsupported color: ${v}`);
}

function over(fg, bg, alphaOverride) {
  const a = alphaOverride === undefined ? fg.a : alphaOverride;
  return { r: fg.r * a + bg.r * (1 - a), g: fg.g * a + bg.g * (1 - a), b: fg.b * a + bg.b * (1 - a), a: 1 };
}
function luminance(c) {
  const f = (x) => { x /= 255; return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4); };
  return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
}
function contrast(a, b) {
  const l1 = luminance(a), l2 = luminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function surfacesFor(raw) {
  const color = (name) => parseColor(raw.get(name), raw);
  const base = ['--bg-primary', '--bg-secondary', '--bg-surface', '--bg-elevated'].map((name) => [name, color(name)]);
  const out = [...base];
  for (const [name, bg] of base) {
    out.push([`${name}+row-hover`, over(color('--row-hover'), bg)]);
    out.push([`${name}+row-selected`, over(color('--row-selected'), bg)]);
  }
  // .download-table th uses color-mix(in srgb, bg-secondary 92%, accent 8%).
  out.push(['table-header', over(color('--accent'), color('--bg-secondary'), 0.08)]);
  // body's two radial glows: accent 10% over bg-primary, then success 5%.
  const accentGlow = parseColor(`rgba(${raw.get('--accent-rgb')}, .10)`, raw);
  const successGlow = parseColor(`rgba(${raw.get('--success-rgb')}, .05)`, raw);
  out.push(['body-gradient', over(successGlow, over(accentGlow, color('--bg-primary')))]);
  return out;
}

const TEXT_TOKENS = ['--text-primary', '--text-secondary', '--text-muted', '--accent', '--accent-soft', '--success', '--warning', '--error'];
const BADGE_STATES = ['success', 'warning', 'danger', 'info', 'neutral', 'fresh', 'pending'];

function worstOnSurfaces(ink, backgrounds) {
  let worst = Infinity, where = '';
  for (const [name, bg] of backgrounds) {
    const r = contrast(ink, bg);
    if (r < worst) { worst = r; where = name; }
  }
  return { ratio: worst, where };
}

console.log('\n── A11Y-01a: text tokens clear AA on every reachable surface ──');
for (const [label, block] of [['dark', DARK], ['light', LIGHT]]) {
  const raw = rawTokens(block);
  const surfaces = surfacesFor(raw);
  check(`${label}: small text tokens >= ${AA_SMALL}:1`, () => {
    for (const token of TEXT_TOKENS) {
      const { ratio, where } = worstOnSurfaces(parseColor(raw.get(token), raw), surfaces);
      assert(ratio >= AA_SMALL, `${token} ${ratio.toFixed(2)}:1 on ${where}`);
    }
  });
}

console.log('\n── A11Y-01b: status badge ink clears AA on its own tint ──');
for (const [label, block] of [['dark', DARK], ['light', LIGHT]]) {
  const raw = rawTokens(block);
  const surfaces = surfacesFor(raw);
  check(`${label}: badge ink >= ${AA_SMALL}:1 over tinted rows`, () => {
    for (const state of BADGE_STATES) {
      const ink = parseColor(raw.get(`--state-${state}`), raw);
      const tint = parseColor(raw.get(`--state-${state}-bg`), raw);
      const tinted = surfaces.map(([name, bg]) => [`${name}+${state}-tint`, over(tint, bg)]);
      const { ratio, where } = worstOnSurfaces(ink, tinted);
      assert(ratio >= AA_SMALL, `${state} ${ratio.toFixed(2)}:1 on ${where}`);
    }
  });
}

console.log('\n── A11Y-01c: button ink clears AA on its fill ──');
for (const [label, block] of [['dark', DARK], ['light', LIGHT]]) {
  const raw = rawTokens(block);
  check(`${label}: on-accent / on-danger >= ${AA_SMALL}:1`, () => {
    for (const [inkName, fillName] of [['--on-accent', '--accent'], ['--on-danger', '--error']]) {
      const r = contrast(parseColor(raw.get(inkName), raw), parseColor(raw.get(fillName), raw));
      assert(r >= AA_SMALL, `${inkName} on ${fillName}: ${r.toFixed(2)}:1`);
    }
  });
}

console.log('\n── A11Y-01e: opacity-reduced and de-emphasised text stay legible ──');
for (const [label, block] of [['dark', DARK], ['light', LIGHT]]) {
  check(`${label}: field-hint (text-secondary at .8) clears AA`, () => {
    const raw = rawTokens(block);
    const ink = parseColor(raw.get('--text-secondary'), raw);
    let worst = Infinity, where = '';
    for (const [name, bg] of surfacesFor(raw)) {
      const r = contrast(over(ink, bg, 0.8), bg);
      if (r < worst) { worst = r; where = name; }
    }
    assert(worst >= AA_SMALL, `${worst.toFixed(2)}:1 on ${where}`);
  });
}
check('dim/guessed and quality-res-flag rules no longer dim with opacity', () => {
  for (const selector of ['.dim-readout.guessed', '.quality-res-flag']) {
    const start = css.indexOf(selector);
    assert(start >= 0, `${selector} not found`);
    const rule = css.slice(start, css.indexOf('}', start));
    assert(!/opacity\s*:/.test(rule), `${selector} reintroduced opacity`);
  }
});

console.log('\n── A11Y-01d: brand ramps and the chosen AA values are pinned ──');
check('dark brand hue is preserved; AA-adjusted tokens are exact', () => {
  const raw = rawTokens(DARK);
  const expected = {
    '--accent': '#2ADB5C', '--accent-rgb': '42, 219, 92',
    '--success': '#8CCAA5', '--warning': '#FAAD14',
    '--text-muted': '#9C9C94', '--error': '#FF7F84',
    '--state-fresh': '#C3A0DF', '--state-pending': '#FF9438',
  };
  for (const [name, value] of Object.entries(expected)) {
    assert.equal(raw.get(name), value, `${name} in dark theme`);
  }
});
check('light AA token values are exact', () => {
  const raw = rawTokens(LIGHT);
  const expected = {
    '--accent': '#1E4FD0', '--accent-soft': '#1D4ED8',
    '--success': '#065F46', '--warning': '#92400E', '--error': '#991B1B',
    '--text-muted': '#55637A', '--state-fresh': '#6D28D9', '--state-pending': '#9A3412',
  };
  for (const [name, value] of Object.entries(expected)) {
    assert.equal(raw.get(name), value, `${name} in light theme`);
  }
});

console.log(`\nui-contrast: ${pass} passed, ${fail} failed`);
process.exitCode = fail ? 1 : 0;
