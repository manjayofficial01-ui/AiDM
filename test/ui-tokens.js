// Guard the UI scales established by ui-ux-audit-2026-12-14.md.
//
// Fails when a new off-scale font size, weight, radius or duration is
// introduced into ui/styles.css (or the standalone surfaces). This is a
// regression guard, not a style preference: the scales were chosen from the
// dense-desktop regime and every value is tokenised.
//
// Run: node test/ui-tokens.js
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const css = read('ui/styles.css');
const popup = read('chrome-extension/popup.html');
const dialog = read('ui/location-dialog.html');
const all = css + '\n' + popup + '\n' + dialog;

let pass = 0;
function check(label, cond, extra) {
  if (cond) { pass++; console.log('  OK   ' + label + (extra ? ' — ' + extra : '')); }
  else { assert.fail(label + (extra ? ' — ' + extra : '')); }
}

console.log('ui-tokens — scale guards:');

// 1. Font sizes: dense-desktop 8-step palette, no off-scale literals.
const sizes = [...all.matchAll(/font-size:\s*([\d.]+)px/g)].map((m) => Number(m[1]));
const allowedSizes = new Set([0, 10, 11, 12, 13, 14, 16, 24]);
const badSizes = [...new Set(sizes.filter((n) => !allowedSizes.has(n)))];
check('font sizes are on the 8-step palette', badSizes.length === 0, JSON.stringify(badSizes));
check('no more than 8 distinct positive sizes',
  new Set(sizes.filter((n) => n > 0)).size <= 8, JSON.stringify([...new Set(sizes)]));

// 2. Weights: 400 / 500 / 600 / 700 only.
const weights = [...all.matchAll(/font-weight:\s*(\d+)/g)].map((m) => Number(m[1]));
const badWeights = [...new Set(weights.filter((n) => ![400, 500, 600, 700].includes(n)))];
check('weights limited to 400/500/600/700', badWeights.length === 0, JSON.stringify(badWeights));

// 3. Radii: declared scale (+ 50% for circles, 1px hairline tracks).
const radii = [...css.matchAll(/border-radius:\s*([\d.]+)px/g)].map((m) => Number(m[1]));
const badRadii = [...new Set(radii.filter((n) => ![1, 2, 4, 8, 10, 14].includes(n)))];
check('radii are on the declared scale', badRadii.length === 0, JSON.stringify(badRadii));

// 4. Durations: 120 / 200 / 320ms tokens; ambient loops are animation-only.
const transitions = [...css.matchAll(/transition:[^;]*?([\d.]+)s/g)].map((m) => Number(m[1]));
const badTransitions = [...new Set(transitions.filter((n) => ![0.12, 0.15, 0.2, 0.3, 0.35, 0.4].includes(n)
  && !Number.isNaN(n)))];
// After the fix all transition durations should be tokens; any literal is a leak.
const literalTransitions = [...css.matchAll(/transition:[^;]*?\b(0?\.\d+)s\b/g)]
  .filter((m) => !m[0].includes('var('));
check('transitions use duration tokens', literalTransitions.length === 0,
  JSON.stringify(literalTransitions.map((m) => m[0].trim())));

// 5. Required tokens exist.
for (const token of ['--text-body', '--text-meta', '--radius-xs', '--dur-fast',
  '--dur-base', '--dur-slow', '--tracking-caps', '--space-3']) {
  check('token defined: ' + token, css.includes(token + ':'), undefined);
}

// 6. Standalone popup defines its own font stack (it has no stylesheet link).
check('popup is standalone and defines --font', /--font:\s*["']Segoe UI Variable/.test(popup));
check('popup uses var(--font)', /font-family:\s*var\(--font\)/.test(popup));

console.log('\nui-tokens: ' + pass + ' passed, 0 failed');
