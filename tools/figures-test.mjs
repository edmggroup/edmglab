/**
 * EDMGLAB — every figure draws, stays inside its frame, and every page that
 * should have one does
 *
 * Figures are data (js/lib/figure.js renders them), so they can be checked
 * without a browser:
 *
 *   · every characterisation technique has a schematic AND an illustrative
 *     plot; every troubleshooting entry and every method page has at least
 *     one figure
 *   · every figure passes figureProblems — the same check the renderer and the
 *     health check run — so none can render as a broken box
 *   · every plot is labelled as an illustrative sketch and lists what it is
 *     drawn from; every SVG carries a title and a description for screen readers
 *   · every label in the drawn SVG lies inside the drawing, horizontally and
 *     vertically, using the renderer's own width estimate
 *   · every coordinate written into the SVG is a finite number
 *   · the smallest label, drawn at the width of a phone column, is at or above
 *     the 12 px type floor
 *
 * Run:  node tools/figures-test.mjs      (no browser, no server)
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => JSON.parse(readFileSync(join(ROOT, p), 'utf8'));
const { figureHtml, figureProblems, textWidth } = await import(join(ROOT, 'js/lib/figure.js'));

let pass = 0, fail = 0;
const ok = (n, c, d = '') => { c ? pass++ : fail++; console.log(`  ${c ? '✓' : '✗'} ${n}${d ? '  ' + d : ''}`); };

const SIZES = { 'fig-t-s': 14, 'fig-t-m': 15, 'fig-t-l': 17 };
const PHONE_COLUMN = 334;      // 390 px phone: content padding and figure padding removed
const FLOOR = 12;

function svgProblems(html) {
  const p = [];
  const vb = html.match(/viewBox="0 0 ([\d.]+) ([\d.]+)"/);
  if (!vb) return ['no viewBox'];
  const W = +vb[1], H = +vb[2];
  if (/NaN|Infinity/.test(html)) p.push('non-finite number in the SVG');
  if (!/<title id=/.test(html) || !/<desc id=/.test(html)) p.push('SVG lacks title/desc');
  let min = Infinity;
  for (const m of html.matchAll(/<text ([^>]*)>([^<]*)<\/text>/g)) {
    const attrs = m[1], txt = m[2].replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
    const cls = (attrs.match(/class="([^"]*)"/) || [, ''])[1];
    const size = Object.entries(SIZES).find(([k]) => cls.includes(k))?.[1] || 14;
    min = Math.min(min, size);
    if (/transform=/.test(attrs)) continue;              // the rotated y-axis label
    const x = +(attrs.match(/(?:^|\s)x="([-\d.]+)"/) || [, NaN])[1];
    const y = +(attrs.match(/(?:^|\s)y="([-\d.]+)"/) || [, NaN])[1];
    const anchor = (attrs.match(/text-anchor="(\w+)"/) || [, 'start'])[1];
    const w = textWidth(txt, size);
    const left = anchor === 'middle' ? x - w / 2 : anchor === 'end' ? x - w : x;
    if (!Number.isFinite(x) || !Number.isFinite(y)) { p.push(`label "${txt}" has no position`); continue; }
    if (left < -1 || left + w > W + 1) p.push(`label "${txt}" runs off the side (${Math.round(left)}–${Math.round(left + w)} of ${W})`);
    if (y - size * 0.8 < -1 || y + size * 0.25 > H + 1) p.push(`label "${txt}" runs off the top or bottom (y ${y} of ${H})`);
  }
  const rendered = min * PHONE_COLUMN / W;
  if (rendered < FLOOR - 0.05) p.push(`smallest label renders at ${rendered.toFixed(1)} px on a phone`);
  return p;
}

const ch = read('data/characterization.json').items;
const ts = [...read('data/battery-tester/troubleshooting.json').items, ...read('data/echem/troubleshooting.json').items];

console.log(`\nCharacterisation — ${ch.length} techniques`);
for (const t of ch) {
  const figs = t.figures || [];
  const kinds = new Set(figs.map((f) => f.kind));
  const probs = [];
  if (!kinds.has('schematic')) probs.push('no schematic');
  if (!kinds.has('plot')) probs.push('no illustrative plot');
  for (const f of figs) {
    probs.push(...figureProblems(f).map((m) => `${f.id}: ${m}`));
    const html = figureHtml(f, t.id);
    if (html.includes('fig-broken')) probs.push(`${f.id}: renders as a broken box`);
    else {
      probs.push(...svgProblems(html).map((m) => `${f.id}: ${m}`));
      if (f.kind === 'plot' && !/NOT experimental data/.test(html)) probs.push(`${f.id}: plot is not labelled illustrative`);
    }
  }
  ok(`${(t.abbrev || t.id).padEnd(18)} ${figs.map((f) => `${f.kind}:${f.id}`).join(', ')}`, probs.length === 0, probs.join('; '));
}

console.log(`\nTroubleshooting — ${ts.length} entries`);
for (const e of ts) {
  const figs = e.figures || [];
  const probs = [];
  if (!figs.length) probs.push('no figure');
  for (const f of figs) {
    probs.push(...figureProblems(f).map((m) => `${f.id}: ${m}`));
    const html = figureHtml(f, e.id);
    if (html.includes('fig-broken')) probs.push(`${f.id}: renders as a broken box`);
    else probs.push(...svgProblems(html).map((m) => `${f.id}: ${m}`));
  }
  ok(`${e.id.replace('troubleshooting.', '').padEnd(24)} ${figs.map((f) => `${f.kind}:${f.id}`).join(', ')}`, probs.length === 0, probs.join('; '));
}

const methods = [...read('data/echem/methods.json').items, ...read('data/battery-tester/methods.json').items];
console.log(`\nMethods — ${methods.length} method pages`);
for (const m of methods) {
  const figs = m.figures || [];
  const probs = [];
  if (!figs.length) probs.push('no figure');
  for (const f of figs) {
    probs.push(...figureProblems(f).map((x) => `${f.id}: ${x}`));
    const html = figureHtml(f, m.id);
    if (html.includes('fig-broken')) probs.push(`${f.id}: renders as a broken box`);
    else probs.push(...svgProblems(html).map((x) => `${f.id}: ${x}`));
  }
  ok(`${m.id.replace('method.', '').padEnd(24)} ${figs.map((f) => f.id).join(', ')}`, probs.length === 0, probs.join('; '));
}

console.log('\nThe renderer refuses what it should');
const bad = { id: 'x', kind: 'plot', title: 't', caption: 'c', alt: 'a', x: { label: 'x', min: 0, max: 1 }, y: { label: 'y' },
  series: [{ model: 'expr', y: 'q*x' }] };
ok('a plot with no stated assumptions is refused', figureProblems(bad).some((m) => m.includes('assumptions')));
ok('an expression using an undeclared symbol is refused', figureProblems(bad).some((m) => m.includes('unknown symbol')));
ok('a variable named like a constant is refused',
  figureProblems({ ...bad, assumptions: ['a'], series: [{ model: 'expr', y: 'R*x', vars: { R: 1 } }] }).some((m) => m.includes('shadow')));
ok('path data with anything but path commands is refused',
  figureProblems({ id: 's', kind: 'schematic', title: 't', caption: 'c', alt: 'a', shapes: [{ t: 'path', d: 'M0,0 L1,1" onload="x' }] })
    .some((m) => m.includes('path data')));
ok('a broken figure renders as a visible error, not a blank', figureHtml(bad, 'k').includes('fig-broken'));

console.log(`\n${pass} passed, ${fail} failed.`);
process.exit(fail ? 1 : 0);
