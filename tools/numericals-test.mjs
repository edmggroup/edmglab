/**
 * EDMGLAB — every formula has a worked example, and every example still adds up
 *
 * A worked example stores only its inputs; the answer is computed live by the
 * same engine as the calculator (js/lib/expr.js). That keeps the number from
 * drifting away from the equation — but the WORDS around it can still drift:
 * an interpretation that says "about 94% of the theoretical capacity" is only
 * true while the inputs give 160 mAh/g. Each example therefore declares
 * `expect`, the range its wording assumes, and this test fails if the live
 * result leaves it.
 *
 * Checked, for every computable formula:
 *   · it has an example, marked provenance "illustrative"
 *   · every variable is given a value, in one of its DECLARED units
 *     (an undeclared unit would make the calculator silently use another)
 *   · the result unit is declared, the computation is finite and inside `expect`
 *   · the interpretation has a {result} slot and the page renders it — no
 *     "cannot be computed" box
 * And for the lists that sit beside the formulas:
 *   · every constant the parser knows has an on-screen label
 *   · every domain and measurement a formula names has a label, and every
 *     domain has a place in the library's ordering — or its formulas vanish
 *   · every technique's equationIds resolve, and each linked formula points
 *     back at that technique; every characterisation formula is reachable
 *     from at least one technique page
 *
 * Run:  node tools/numericals-test.mjs      (no browser, no server)
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => JSON.parse(readFileSync(join(ROOT, p), 'utf8'));
const src = (p) => readFileSync(join(ROOT, p), 'utf8');

const { compile, computeFormula, CONSTANTS, CONSTANT_LABELS } = await import(join(ROOT, 'js/lib/expr.js'));
const { exampleInputs, computeExample, workedExampleHtml, domainLabel, sourceLabel } =
  await import(join(ROOT, 'js/lib/formula-view.js'));

let pass = 0, fail = 0;
const ok = (n, c, d = '') => { c ? pass++ : fail++; console.log(`  ${c ? '✓' : '✗'} ${n}${d ? '  ' + d : ''}`); };

const lib = read('data/formulas.json');
const formulas = lib.items.filter((f) => f.expression);

console.log(`\nWorked examples — ${formulas.length} computable formulas`);
for (const f of formulas) {
  const ex = f.example;
  const tag = f.id.replace('formula.', '').padEnd(36);
  if (!ex) { ok(tag, false, 'NO WORKED EXAMPLE'); continue; }

  const problems = [];
  if (ex.provenance !== 'illustrative') problems.push('provenance is not "illustrative"');
  const fn = compile(f.expression);
  for (const v of f.variables || []) {
    if (v.symbol in CONSTANTS) problems.push(`variable "${v.symbol}" is named like a constant — an empty input would silently use the constant`);
    const spec = ex.inputs?.[v.symbol];
    if (!spec) { if (fn.symbols.includes(v.symbol)) problems.push(`no value for ${v.symbol}`); continue; }
    if (!(v.units || []).some((u) => u.u === spec[1])) problems.push(`${v.symbol} in undeclared unit "${spec[1]}"`);
  }
  for (const s of Object.keys(ex.inputs || {})) {
    if (!(f.variables || []).some((v) => v.symbol === s)) problems.push(`input "${s}" is not a variable`);
  }
  if (!(f.result?.units || []).some((u) => u.u === ex.resultUnit)) problems.push(`result unit "${ex.resultUnit}" not declared`);
  if (!String(ex.interpretation || '').includes('{result}')) problems.push('interpretation has no {result} slot');
  if (!ex.pitfall) problems.push('no pitfall');

  const r = computeFormula(f, exampleInputs(ex));
  let shown = '';
  if (!r.ok) problems.push(r.error || `missing ${r.missing.join(', ')}`);
  else if (!Number.isFinite(r.value)) problems.push('undefined result');
  else {
    shown = computeExample(f).text;
    const [lo, hi] = ex.expect || [];
    if (!(r.value >= lo && r.value <= hi)) problems.push(`gives ${r.value}, outside expect ${lo}–${hi}`);
    const html = workedExampleHtml(f);
    if (html.includes('cannot be computed') || !html.includes(shown)) problems.push('page does not render the result');
  }
  ok(`${tag} = ${shown}`, problems.length === 0, problems.join('; '));
}

console.log('\nThe lists beside the formulas');
const missingLabels = Object.keys(CONSTANTS).filter((k) => !CONSTANT_LABELS[k]);
ok(`every parser constant has an on-screen label (${Object.keys(CONSTANTS).join(', ')})`, missingLabels.length === 0,
  missingLabels.join(', '));

const domains = [...new Set(lib.items.map((f) => f.domain || 'shared'))];
ok(`every domain has a label: ${domains.join(', ')}`, domains.every((d) => domainLabel(d) !== 'Other'));
const order = (src('js/views/formulas.js').match(/DOMAIN_ORDER = \[([^\]]*)\]/) || [, ''])[1];
const unordered = domains.filter((d) => !order.includes(`'${d}'`));
ok('every domain has a place in the library ordering (or its formulas would never be listed)', unordered.length === 0,
  unordered.join(', '));
const sources = [...new Set(lib.items.map((f) => f.derivedFrom).filter(Boolean))];
const unlabelled = sources.filter((s) => sourceLabel(s) === s);
ok(`every measurement a formula is derived from has a label (${sources.length})`, unlabelled.length === 0, unlabelled.join(', '));

console.log('\nTechnique pages ⇄ formulas');
const ch = read('data/characterization.json');
const byId = new Map(lib.items.map((f) => [f.id, f]));
for (const t of ch.items.filter((x) => x.equationIds?.length)) {
  const bad = t.equationIds.filter((id) => !byId.has(id));
  const noBack = t.equationIds.filter((id) => byId.has(id) && !(byId.get(id).relatedIds || []).includes(t.id));
  ok(`${(t.abbrev || t.id).padEnd(18)} → ${t.equationIds.map((id) => id.replace('formula.', '')).join(', ')}`,
    !bad.length && !noBack.length,
    bad.length ? `unknown: ${bad.join(', ')}` : noBack.length ? `does not point back: ${noBack.join(', ')}` : '');
}
const linked = new Set(ch.items.flatMap((t) => t.equationIds || []));
const orphans = lib.items.filter((f) => f.domain === 'characterisation' && !linked.has(f.id)).map((f) => f.id);
ok('every characterisation formula is linked from a technique page', orphans.length === 0, orphans.join(', '));

console.log(`\n${pass} passed, ${fail} failed.`);
process.exit(fail ? 1 : 0);
