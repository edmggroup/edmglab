/**
 * EDMGLAB — every technique the group's management system lists is explained here
 *
 * The Research Group Management System (edmggroup.github.io/edmg) asks people
 * to pick a technique when they log a characterisation run. Its list is
 * copied into data/shared/rgms-techniques.json and mapped to the pages here
 * that explain each one. This checks the mapping is complete and real:
 *
 *   · every technique on the list, except "Other", maps to at least one page
 *   · every id it maps to exists, in characterisation or in a methods file
 *   · every characterisation record leads with what it CANNOT tell you —
 *     the rule the four techniques added for this list had to meet too
 *
 * What it cannot check is the other app itself, which is not fetched: when a
 * technique is added there, add it to the JSON and this test names the page
 * that has to be written.
 *
 * Run:  node tools/rgms-coverage-test.mjs      (no browser, no server)
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => JSON.parse(readFileSync(join(ROOT, p), 'utf8'));

let pass = 0, fail = 0;
const ok = (n, c, d = '') => { c ? pass++ : fail++; console.log(`  ${c ? '✓' : '✗'} ${n}${d ? '  ' + d : ''}`); };

const map = read('data/shared/rgms-techniques.json');
const ch = read('data/characterization.json');
const known = new Map([
  ...ch.items.map((r) => [r.id, r]),
  ...read('data/echem/methods.json').items.map((r) => [r.id, r]),
  ...read('data/battery-tester/methods.json').items.map((r) => [r.id, r])
]);

console.log(`\nThe ${map.techniques.length} techniques in "${map.source.app}" (copied ${map.source.copied})`);
for (const it of map.techniques) {
  if (it.other) { ok(`${it.label.padEnd(38)} — a free-text choice, nothing to map`, it.ids.length === 0); continue; }
  const missing = it.ids.filter((id) => !known.has(id));
  ok(`${it.label.padEnd(38)} → ${it.ids.map((id) => known.get(id)?.abbrev || known.get(id)?.name || id).join(', ')}`,
    it.ids.length > 0 && missing.length === 0,
    !it.ids.length ? 'NO PAGE — write one' : missing.length ? 'unknown id: ' + missing.join(', ') : '');
}

console.log('\nEvery characterisation page meets the house rule');
for (const r of ch.items) {
  const fam = ch.families.some((f) => f.id === r.family);
  ok(`${(r.abbrev || r.id).padEnd(18)} ${r.cannotTell?.length || 0} things it cannot tell you · family "${r.family}"`,
    (r.cannotTell?.length || 0) >= 3 && fam && (r.answers?.length || 0) >= 2 && (r.misread?.length || 0) >= 2 && !!r.sample,
    !fam ? 'family is not declared in families[]' : '');
}

console.log(`\n${pass} passed, ${fail} failed.`);
process.exit(fail ? 1 : 0);
