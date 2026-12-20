/**
 * EDMGLAB — Data health check (Architecture v0.2 §D.5)
 *
 * Loads every registered data file and validates it in the browser. No build
 * tooling, no CI, no installation — open the page, read the result.
 *
 * This exists because cross-references are hand-maintained strings in JSON and
 * they rot silently: a material gets renamed, and a troubleshooting entry keeps
 * pointing at a formula that no longer exists. Nothing breaks visibly, so
 * nobody notices for months.
 *
 * Several checks here enforce SCIENTIFIC rules rather than technical ones —
 * they are the machine-readable form of the accuracy requirements in the spec:
 *
 *   §40  every numeric value must declare its provenance
 *   §40  literature and datasheet values must cite a source
 *   §40  a formula must state the configuration it is valid for
 *   §11/§33  a troubleshooting entry must offer MULTIPLE possible causes —
 *            one symptom must never be presented as proving one cause
 */

import * as data from '../data.js';
import { esc, pageHead, callout } from '../ui.js';
import { compile, computeFormula, sig, CONSTANTS } from '../lib/expr.js';
import { exampleInputs } from '../lib/formula-view.js';
import { figureProblems } from '../lib/figure.js';
import { status, warm, shouldHoldBack } from '../lib/offline.js';
import { config as feedbackConfig } from '../lib/feedback.js';

const SEV = { error: 'error', warn: 'warning', info: 'info' };

export async function render(outlet) {
  outlet.innerHTML = `${pageHead('Data health check',
    'Validates every content file against the schema and the scientific-accuracy rules.')}
    <div class="loading-row"><span class="spinner"></span> Loading all data files…</div>`;

  const keys = data.allKeys();
  await Promise.all(keys.map((k) => data.load(k).catch(() => null)));

  const files = data.loadedFiles();
  const missing = data.missingKeys();
  const issues = [];
  const allIds = new Map();     // id -> file key
  let recordCount = 0;

  /* ── PENDING is a hand-maintained list, so something has to check it ──
     data.js keeps a set of keys that are registered but deliberately unwritten;
     the offline warm-up skips them so it does not report a permanent "1 file
     missing". The failure mode is silent and one-directional: somebody writes
     the file, forgets the set, and that file is then never cached offline —
     the app works perfectly on a desk and has a hole in it in the lab.
     Nothing catches that except this. (Same defect class as the shell list
     and the cross-reference field list: a list nothing verifies.) */
  for (const k of data.PENDING) {
    if (!missing.includes(k)) {
      issues.push(mk('error', k, '(registry)',
        'Listed in data.js PENDING but the file loads. Remove it from PENDING — while it is there, ' +
        'this file is excluded from the offline warm-up and will be unavailable without a network.'));
    }
  }

  /* ── Pass 1: per-record structural and scientific checks ── */
  for (const { key, payload } of files) {
    if (payload.schemaVersion === undefined) {
      issues.push(mk('warn', key, '(file)', 'No schemaVersion — future migrations cannot be applied safely.'));
    }

    /* Not every data file is a content collection. A decision tree is a graph
       of nodes, not a list of records, and demanding an `items` array of it
       would be the checker misunderstanding the file rather than the file
       being wrong. Such files declare `_kind` and are structurally exempt. */
    if (payload._kind && payload._kind !== 'content') continue;

    if (!Array.isArray(payload.items)) {
      issues.push(mk('error', key, '(file)', 'Missing an "items" array.'));
      continue;
    }

    for (const rec of payload.items) {
      recordCount++;

      if (!rec.id) {
        issues.push(mk('error', key, '(no id)', 'Record has no id — it cannot be cross-referenced.'));
        continue;
      }
      if (!/^[a-z]+\.[a-z0-9_.]+$/.test(rec.id)) {
        issues.push(mk('warn', key, rec.id,
          'id is not namespaced as "type.name" (e.g. concept.specific_capacitance).'));
      }
      if (allIds.has(rec.id)) {
        issues.push(mk('error', key, rec.id, `Duplicate id — also defined in ${allIds.get(rec.id)}.`));
      } else {
        allIds.set(rec.id, key);
      }

      /* A file may declare a `sources` map and have its records cite into it by
         `sourceId` instead of repeating the citation on every row. That is the
         better arrangement when one source backs many values — sixteen copies
         of a citation are sixteen chances for one of them to drift — but it
         only works if an unresolvable sourceId is an error, so the set of legal
         keys goes down with the check. */
      checkProvenance(rec, key, rec.id, issues, '', 0, new Set(Object.keys(payload.sources || {})));

      // Formulas must state where they are valid (§40, Architecture §D.4).
      if (rec.id.startsWith('formula.')) {
        if (!rec.validContext) {
          issues.push(mk('error', key, rec.id,
            'Formula has no validContext — a formula must state the cell configuration and performance level it applies to.'));
        }
        if (!rec.variables?.length) {
          issues.push(mk('warn', key, rec.id, 'Formula lists no variables.'));
        }
        if (!rec.assumptions?.length) {
          issues.push(mk('warn', key, rec.id, 'Formula states no assumptions.'));
        }
        if (!rec.limitations?.length) {
          issues.push(mk('warn', key, rec.id, 'Formula states no limitations — every equation has conditions it fails under.'));
        }

        /* A formula that offers a CALCULATOR is a stronger claim than one that
           only prints an equation: somebody will act on the number. These
           checks are the machine-readable form of that responsibility. */
        if (rec.expression) {
          let fn = null;
          try {
            fn = compile(rec.expression);
          } catch (e) {
            issues.push(mk('error', key, rec.id,
              `Expression does not parse (${e.message}) — the calculator would be broken.`));
          }
          if (fn) {
            const declared = new Set((rec.variables || []).map((v) => v.symbol));
            for (const s of fn.symbols) {
              if (!declared.has(s)) {
                issues.push(mk('error', key, rec.id,
                  `Expression uses "${s}", which is not declared in variables. The calculator would ask for a value it cannot label, or silently compute with nothing.`));
              }
            }
            for (const v of rec.variables || []) {
              /* A variable named like a constant (R, F, e…) is shadowed by it
                 in the "is anything missing?" check: clear the input and the
                 calculator silently uses the constant — the gas constant as a
                 ring radius. It surfaced as an unused-variable warning once;
                 it is an error now, with its real name. */
              if (v.symbol in CONSTANTS) {
                issues.push(mk('error', key, rec.id,
                  `Variable "${v.symbol}" has the name of a built-in constant. An empty input would silently be replaced by the constant — rename the symbol (and give it a "display" form if the usual letter matters).`));
              } else if (!fn.symbols.includes(v.symbol)) {
                issues.push(mk('warn', key, rec.id,
                  `Variable "${v.symbol}" is declared but never used by the expression.`));
              }
              if (!v.units?.length) {
                issues.push(mk('error', key, rec.id,
                  `Variable "${v.symbol}" declares no units. Every input must state what it converts to SI by — unit errors are the most common way a calculated result is wrong.`));
              }
            }
            if (!rec.result?.units?.length) {
              issues.push(mk('error', key, rec.id,
                'Computable formula has no result units — the answer would be a bare number.'));
            }
            if (rec.example) checkExample(rec, key, issues);
            else issues.push(mk('warn', key, rec.id,
              'Computable formula has no worked example — a student meets the calculator with nothing to check it against.'));
          }
        }
      }

      /* Figures are content too. A plot is an illustrative sketch and must say
         what it is drawn from; a schematic must say what it shows to someone
         who cannot see it. figureProblems is the same check the renderer
         runs, so a figure that passes here cannot render as a broken box. */
      if (rec.figures !== undefined) {
        if (!Array.isArray(rec.figures)) {
          issues.push(mk('error', key, rec.id, '"figures" must be an array.'));
        } else {
          const seen = new Set();
          for (const fig of rec.figures) {
            if (fig?.id && seen.has(fig.id)) issues.push(mk('error', key, rec.id, `Two figures share the id "${fig.id}".`));
            seen.add(fig?.id);
            for (const prob of figureProblems(fig)) {
              issues.push(mk('error', key, rec.id, `Figure "${fig?.id || '?'}": ${prob}.`));
            }
          }
        }
      }

      // Troubleshooting must never present one symptom as proving one cause.
      if (rec.id.startsWith('troubleshooting.') || rec.symptom) {
        const causes = rec.causes || [];
        if (causes.length === 0) {
          issues.push(mk('error', key, rec.id, 'Troubleshooting entry lists no possible causes.'));
        } else if (causes.length === 1) {
          issues.push(mk('error', key, rec.id,
            'Only ONE possible cause. Spec §11/§33: always offer multiple candidate causes — a single symptom must not be presented as proving a single cause.'));
        }
        if (!(rec.diagnostics || []).length) {
          issues.push(mk('warn', key, rec.id, 'No diagnostic checks suggested.'));
        }
      }

      // Method records must state their limitations (§6, §18 field lists).
      if (rec.id.startsWith('method.')) {
        if (!(rec.limitations || []).length) {
          issues.push(mk('warn', key, rec.id, 'Method record states no limitations.'));
        }
        if (!rec.instrument?.controls || !rec.instrument?.measures) {
          issues.push(mk('warn', key, rec.id,
            'Method does not declare what is controlled and what is measured — the §34 distinction.'));
        }
      }

      /* A characterisation technique must state what it CANNOT tell you.
         Nearly every characterisation mistake in this field is a technique
         applied outside the question it can answer — BET area presented as
         electrochemically accessible area, Scherrer size as particle size,
         a bulk claim from a surface technique — and the wrong answer still
         looks like a result. A technique page without that list teaches the
         confidence that causes the mistake. */
      if (rec.id.startsWith('technique.')) {
        const cant = rec.cannotTell || [];
        if (cant.length === 0) {
          issues.push(mk('error', key, rec.id,
            'Technique record does not state what it CANNOT tell you. That field is required — a technique page without its limits teaches over-confidence.'));
        } else if (cant.length < 2) {
          issues.push(mk('warn', key, rec.id,
            'Only one stated limit. Most techniques are blind to several things worth naming.'));
        }
        if (!(rec.answers || []).length) {
          issues.push(mk('warn', key, rec.id, 'Technique states nothing it can answer.'));
        }
        if (!rec.sample) {
          issues.push(mk('warn', key, rec.id,
            'Technique does not describe what the sample has to be, or what preparation does to it.'));
        }
        if (!(rec.reportWith || []).length) {
          issues.push(mk('warn', key, rec.id,
            'Technique does not say what must be reported alongside the result.'));
        }
      }

      /* A storage-mechanism record must say how to tell it from its
         neighbours. Mechanisms sit on a continuum, and every curve shape on
         one of these pages is shared with at least one neighbouring mechanism
         — a near-rectangular voltammogram is double-layer OR broad surface
         redox; a plateau is intercalation OR a side reaction holding a
         voltage. A record that lists a signature without saying what else
         produces it teaches exactly the identification error the page exists
         to prevent. */
      if (rec.id.startsWith('mechanism.')) {
        const d = rec.distinguishFrom || [];
        if (d.length === 0) {
          issues.push(mk('error', key, rec.id,
            'Mechanism record does not say how to distinguish it from its neighbours. Required — no single curve identifies a mechanism, and a page that implies one does teaches the mistake.'));
        } else if (d.length < 2) {
          issues.push(mk('warn', key, rec.id,
            'Only one distinguishing test given. Most mechanisms are confusable with more than one neighbour.'));
        }
        if (!rec.quantityToReport) {
          issues.push(mk('warn', key, rec.id,
            'Mechanism does not state which quantity may be reported for it — the practical consequence of the mechanism.'));
        }
        for (const f of ['inCV', 'inGCD', 'dQdV']) {
          if (!rec[f]) {
            issues.push(mk('warn', key, rec.id, `Mechanism does not describe its "${f}" signature.`));
          }
        }
      }

      /* A concept record exists to be read in two registers. One with neither
         filled in renders as a title and nothing else, which is worse than not
         listing the concept at all. */
      if (rec.id.startsWith('concept.')) {
        const l = rec.learnMode || {}, r = rec.researchMode || {};
        const hasLearn = !!(l.simpleDefinition || l.physicalMeaning || l.example);
        const hasResearch = !!(r.scientificDefinition || r.mathematicalTreatment || r.experimentalInterpretation);
        if (!hasLearn && !hasResearch) {
          issues.push(mk('error', key, rec.id,
            'Concept has neither a Learn nor a Research version — it would render as a heading with nothing under it.'));
        } else if (!hasLearn) {
          issues.push(mk('warn', key, rec.id, 'Concept has no Learn version; it disappears in Learn mode.'));
        } else if (!hasResearch) {
          issues.push(mk('warn', key, rec.id, 'Concept has no Research version; it disappears in Research mode.'));
        }
      }

      /* A quiz question that only explains its correct answer teaches nothing
         about the trap. The wrong options are the trap, so each one has to say
         why it is plausible and why it fails. */
      if (rec.id.startsWith('quiz.')) {
        const opts = rec.options || [];
        const correct = opts.filter((o) => o.correct).length;
        if (opts.length < 2) {
          issues.push(mk('error', key, rec.id, 'Quiz question has fewer than two options.'));
        }
        if (correct !== 1) {
          issues.push(mk('error', key, rec.id,
            `Quiz question has ${correct} correct options — it must have exactly one.`));
        }
        const unexplained = opts.filter((o) => !o.why).length;
        if (unexplained) {
          issues.push(mk('error', key, rec.id,
            `${unexplained} option(s) carry no explanation. Every option must say why it is right or why it is wrong — the wrong ones are where the teaching is.`));
        }
        if (!rec.explanation) {
          issues.push(mk('warn', key, rec.id, 'Quiz question has no overall explanation.'));
        }
      }

      // Anything that plots a model must declare that model.
      if (rec.simulation && !rec.simulationBasis) {
        issues.push(mk('error', key, rec.id,
          'Simulated content without a simulationBasis — the governing model and its assumptions must be stated.'));
      }
    }
  }

  /* ── Pass 2: cross-reference integrity ── */
  /* Every field that holds ids of other records. `teaches` was missing until an
     audit for CONTRIBUTING.md went looking: fifty-odd quiz cross-references
     were never being checked, which is exactly the silent rot this pass
     exists to catch. If you add a field that holds ids, add it here. */
  const REF_FIELDS = ['relatedIds', 'equationIds', 'relatedFormulaIds', 'feedsFormulaIds',
                      'troubleshootingIds', 'relatedTechniqueIds', 'measuredBy', 'teaches'];
  for (const { key, payload } of files) {
    for (const rec of payload.items || []) {
      for (const field of REF_FIELDS) {
        for (const ref of rec[field] || []) {
          if (!allIds.has(ref)) {
            issues.push(mk('error', key, rec.id, `${field} → "${ref}" does not resolve to any record.`));
          }
        }
      }
      if (rec.calculatorId && !allIds.has(rec.calculatorId)) {
        issues.push(mk('error', key, rec.id, `calculatorId → "${rec.calculatorId}" does not resolve.`));
      }
    }
  }

  /* ── Render ── */
  const errors = issues.filter((i) => i.sev === 'error');
  const warns = issues.filter((i) => i.sev === 'warn');
  const authored = files.filter((f) => (f.payload.items || []).length).length;

  outlet.innerHTML = `
    ${pageHead('Data health check',
      'Validates every content file against the schema and the scientific-accuracy rules.')}

    <div class="health-summary">
      <div class="health-stat"><span class="hs-num">${authored}</span><span class="hs-lbl">Files with content</span></div>
      <div class="health-stat"><span class="hs-num">${recordCount}</span><span class="hs-lbl">Records</span></div>
      <div class="health-stat ${errors.length ? 'err' : 'ok'}"><span class="hs-num">${errors.length}</span><span class="hs-lbl">Errors</span></div>
      <div class="health-stat ${warns.length ? 'warn' : 'ok'}"><span class="hs-num">${warns.length}</span><span class="hs-lbl">Warnings</span></div>
    </div>

    ${recordCount === 0
      ? callout(`<strong>No content authored yet.</strong> This is expected in Phase 0 — the data layer,
         schema versioning and every check below are in place and will run against content as it is written.
         Content files that do not exist yet are treated as empty rather than as errors.`, 'info')
      : errors.length === 0
        ? callout('<strong>No errors.</strong> Every cross-reference resolves and every record passes the required checks.', 'ok')
        : callout(`<strong>${errors.length} error${errors.length === 1 ? '' : 's'} found.</strong>
           Fix these before merging content changes — each one means something is broken or scientifically unsafe.`, 'danger')}

    ${issues.length ? `
      <section class="section" style="margin-top:1.5rem">
        <div class="section-head"><h2>Issues</h2>
          <span class="section-note">errors first</span></div>
        <div class="panel">
          ${[...errors, ...warns].map(issueRow).join('')}
        </div>
      </section>` : ''}

    <section class="section">
      <div class="section-head"><h2>Files</h2>
        <span class="section-note">${missing.length} not yet authored</span></div>
      ${missing.length ? `<p class="small muted" style="margin-bottom:.8rem">
        This page deliberately probes every registered data file, so files that have not been written yet
        produce <code>404</code> entries in the browser console. That is expected here and nowhere else —
        ordinary pages only request the files they need.</p>` : ''}
      <div class="table-wrap"><table class="stackable">
        <thead><tr><th>Data key</th><th>Records</th><th>Schema</th><th>Status</th></tr></thead>
        <tbody>
          ${keys.map((k) => {
            const f = files.find((x) => x.key === k);
            const count = f ? (f.payload.items || []).length : 0;
            const isMissing = missing.includes(k);
            /* A file that declares a non-content `_kind` holds a tree, a
               diagram set or a grouped document rather than a record list.
               Reporting it as "empty" would read as missing content when the
               file is in fact full — say what shape it is instead. */
            const kind = f && !isMissing && f.payload._kind && f.payload._kind !== 'content'
              ? f.payload._kind : null;
            return `<tr>
              <td data-label="Data key"><code>${esc(k)}</code></td>
              <td data-label="Records" class="num">${isMissing ? '—' : kind ? 'n/a' : count}</td>
              <td data-label="Schema" class="num">${f && !isMissing ? esc(f.payload.schemaVersion ?? '—') : '—'}</td>
              <td data-label="Status">${isMissing
                ? '<span class="chip">not yet authored</span>'
                : kind ? `<span class="badge badge-literature">loaded</span> <span class="chip">${esc(kind)}</span>`
                : count ? '<span class="badge badge-literature">loaded</span>'
                        : '<span class="chip">empty</span>'}</td>
            </tr>`;
          }).join('')}
        </tbody>
      </table></div>
    </section>

    <section class="section">
      <div class="section-head"><h2>What this checks</h2></div>
      <div class="panel"><div class="panel-body">
        <ul class="small" style="margin:0;padding-left:1.1rem;display:grid;gap:.35rem">
          <li>Every record has a unique, namespaced <code>id</code>.</li>
          <li>Every cross-reference (<code>relatedIds</code>, <code>equationIds</code>, <code>calculatorId</code>…) resolves to a real record.</li>
          <li>Every numeric value declares a <code>provenance</code>; literature and datasheet values cite a <code>source</code>.</li>
          <li>Every formula declares a <code>validContext</code> — the configuration it is valid for.</li>
          <li>Every computable formula's <code>expression</code> parses, uses only declared variables, and gives every input and its result a unit.</li>
          <li>Every worked example is marked illustrative, enters its numbers in declared units, and still computes the value its wording assumes.</li>
          <li>Every figure has a caption and a text alternative; every plot states what it is drawn from and produces only finite points; every label stays inside its drawing.</li>
          <li>Every troubleshooting entry offers <strong>more than one</strong> possible cause.</li>
          <li>Every characterisation technique states what it <strong>cannot</strong> tell you.</li>
          <li>Every storage mechanism states how to <strong>distinguish it from its neighbours</strong>.</li>
          <li>Every concept has both a <strong>Learn</strong> and a <strong>Research</strong> version, so neither mode shows an empty page.</li>
          <li>Every quiz question has exactly <strong>one</strong> correct option, and every option — right or wrong — explains itself.</li>
          <li>Every method record declares what is <em>controlled</em> and what is <em>measured</em>, and states its limitations.</li>
          <li>Any simulated content declares the model it is based on.</li>
        </ul>
      </div></div>
    </section>

    <section class="section" id="corrections-section">
      <div class="section-head"><h2>Corrections</h2>
        <span class="section-note">where a reader's report goes</span></div>
      <div class="panel"><div class="panel-body" id="corrections-body">
        <div class="loading-row"><span class="spinner"></span> Checking…</div>
      </div></div>
    </section>

    <section class="section" id="offline-section">
      <div class="section-head"><h2>Offline readiness</h2>
        <span class="section-note">what is actually in the cache</span></div>
      <div class="panel"><div class="panel-body" id="offline-body">
        <div class="loading-row"><span class="spinner"></span> Asking the service worker…</div>
      </div></div>
    </section>`;

  renderOffline(outlet.querySelector('#offline-body'));
  renderCorrections(outlet.querySelector('#corrections-body'));
  return { destroy() {} };
}

/* ══════════════════════════════════════════════════════════
   Corrections
   ══════════════════════════════════════════════════════════
   The correction form is only useful if what it collects actually reaches
   someone. Which of the three destinations is live depends on the URL the
   site is served from and on data/feedback.json, so it is not something
   anyone can tell by reading the code — hence reporting it here.        */

async function renderCorrections(el) {
  if (!el) return;
  const conf = await feedbackConfig().catch(() => null);
  if (!conf) {
    el.innerHTML = callout('The correction configuration could not be read.', 'warn');
    return;
  }

  const rows = {
    endpoint: ['ok', `<strong>Going to the group's correction sheet.</strong>
      Submitted to the Apps Script endpoint in <code>data/feedback.json</code>. Readers need no
      GitHub account. Check the sheet is still receiving them —
      see <code>docs/apps-script/README.md</code>.`],
    github: ['info', `<strong>Opening pre-filled GitHub issues on <code>${esc(conf.repo)}</code>.</strong>
      ${conf.derivedRepo
        ? 'That repository was derived from the address this site is served from, with no configuration.'
        : 'That repository is set explicitly in <code>data/feedback.json</code>.'}
      Readers need a GitHub account. To accept corrections from people without one, deploy the optional
      Sheet backend in <code>docs/apps-script/</code>.`],
    none: ['warn', `<strong>Nothing is sent anywhere.</strong> This build cannot derive a repository
      from its address — it is being served from a custom domain or a local server — and no endpoint is
      configured. The correction form still works, but it only copies and stores locally, and it says so
      to the reader. Set <code>repo</code> or <code>endpoint</code> in <code>data/feedback.json</code>.`]
  };
  const [kind, text] = rows[conf.mode] || rows.none;
  el.innerHTML = callout(text, kind);
}

/* ══════════════════════════════════════════════════════════
   Offline readiness
   ══════════════════════════════════════════════════════════
   "It works offline" is a claim nobody can check by looking at the code: the
   SHELL list in the service worker is an INTENTION, and what a phone in a
   basement actually has is whatever ended up in its cache. So this asks the
   worker what it really holds, and gives whoever is about to tell a student
   "just use it offline" a way to be sure before they say it.               */

async function renderOffline(el) {
  if (!el) return;

  if (!('serviceWorker' in navigator)) {
    el.innerHTML = callout(`<strong>No service worker support in this browser.</strong>
      EDMGLAB still works, but only while online.`, 'warn');
    return;
  }
  if (!navigator.serviceWorker.controller) {
    el.innerHTML = callout(`<strong>No service worker is controlling this page yet.</strong>
      That is normal on the very first visit — reload once and it will take over. It also happens
      when the site is opened over plain <code>http://</code> from another machine, or straight from
      disk: service workers require <code>https://</code> or <code>localhost</code>.`, 'info');
    return;
  }

  let s;
  try {
    s = await status();
  } catch (e) {
    el.innerHTML = callout(`<strong>The service worker did not answer.</strong> ${esc(e.message)}.
      This usually means an old worker from a previous build is still in control — reload the page.`, 'warn');
    return;
  }

  const rows = [
    ['App shell', s.shell, 'The interface itself. Precached on install — without this nothing opens offline.'],
    ['Content', s.content, 'Every registered data file. Without these the app opens to empty pages.'],
    ['Plot libraries', s.vendor, 'Chart.js and its zoom plugin. Without these every graph view is blank.']
  ];
  const complete = rows.every(([, g]) => g.have === g.total);

  el.innerHTML = `
    ${complete
      ? callout(`<strong>Fully available offline.</strong> Every file this platform needs is in the cache
         on this device. Cache version <code>${esc(s.version)}</code>.`, 'ok')
      : callout(`<strong>Not yet fully cached.</strong> The app will still open offline, but the parts listed
         below would be missing. They are normally fetched a few seconds after a first visit; on a metered
         or data-saver connection that is skipped deliberately.`, 'warn')}

    <div class="table-wrap"><table class="stackable">
      <thead><tr><th>Group</th><th>Cached</th><th>What it is</th></tr></thead>
      <tbody>
        ${rows.map(([name, g, why]) => `<tr>
          <td data-label="Group"><strong>${esc(name)}</strong></td>
          <td data-label="Cached" class="num">${g.have} / ${g.total}
            ${g.have === g.total ? '<span class="badge badge-literature">complete</span>'
                                 : '<span class="badge badge-measured">partial</span>'}</td>
          <td data-label="What it is" class="small muted">${why}</td>
        </tr>`).join('')}
      </tbody>
    </table></div>

    ${rows.some(([, g]) => g.missing.length) ? `
      <details style="margin-top:.8rem">
        <summary class="small">Show the ${rows.reduce((n, [, g]) => n + g.missing.length, 0)} file(s) not cached</summary>
        <ul class="small muted" style="margin:.5rem 0 0;padding-left:1.1rem">
          ${rows.flatMap(([, g]) => g.missing).map((m) => `<li><code>${esc(m)}</code></li>`).join('')}
        </ul>
      </details>` : ''}

    <div style="margin-top:1rem;display:flex;gap:.6rem;flex-wrap:wrap;align-items:center">
      <button type="button" class="btn" id="warm-now">Cache everything now</button>
      <span class="small muted" id="warm-msg">${shouldHoldBack()
        ? 'This browser reports a metered or slow connection, so the automatic warm-up was skipped.'
        : 'Downloads roughly 0.8&nbsp;MB. Safe to run repeatedly — it only fetches what is missing.'}</span>
    </div>`;

  el.querySelector('#warm-now').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const msg = el.querySelector('#warm-msg');
    btn.disabled = true;
    msg.textContent = 'Fetching…';
    try {
      const r = await warm();
      msg.textContent = r.failed.length
        ? `${r.fetched} fetched, ${r.cached} already held, ${r.failed.length} failed: ${r.failed.join('; ')}`
        : `Done — ${r.fetched} fetched, ${r.cached} already held.`;
      setTimeout(() => renderOffline(el), 1200);
    } catch (err) {
      msg.textContent = `Failed: ${err.message}`;
      btn.disabled = false;
    }
  });
}

/** Recursively find numeric value objects and check their provenance. */
function checkProvenance(node, key, id, issues, path = '', depth = 0, sourceIds = EMPTY_SET) {
  if (depth > 6 || node === null || typeof node !== 'object') return;

  if (Array.isArray(node)) {
    node.forEach((v, i) => checkProvenance(v, key, id, issues, `${path}[${i}]`, depth + 1, sourceIds));
    return;
  }

  // A value object is anything with a numeric `value` and a `unit`.
  const looksLikeValue = 'value' in node && typeof node.value === 'number' && 'unit' in node;
  if (looksLikeValue) {
    /* Two ways to cite: `source` written out on the value, or `sourceId`
       naming an entry in the file's `sources` map. A sourceId that names
       nothing is WORSE than no citation, because it looks like one. */
    const named = node.sourceId ? sourceIds.has(node.sourceId) : false;
    const cited = Boolean(node.source) || named;

    if (node.sourceId && !named) {
      issues.push(mk('error', key, id,
        `${path} cites sourceId "${node.sourceId}", which is not in this file's "sources" map.`));
    }
    if (!node.provenance) {
      issues.push(mk('error', key, id,
        `${path || 'value'} has a number and a unit but no provenance — it would render as "Unverified".`));
    } else if ((node.provenance === 'literature' || node.provenance === 'datasheet') && !cited) {
      issues.push(mk('error', key, id,
        `${path} is marked "${node.provenance}" but cites no source. Spec §40 requires a citation.`));
    } else if (node.provenance === 'measured' && !node.date) {
      issues.push(mk('warn', key, id, `${path} is marked "measured" but has no date.`));
    }
    return;
  }

  for (const [k, v] of Object.entries(node)) {
    if (k.startsWith('_')) continue;
    checkProvenance(v, key, id, issues, path ? `${path}.${k}` : k, depth + 1, sourceIds);
  }
}

const EMPTY_SET = new Set();

/* A worked example is a claim with numbers in it. Its inputs must be declared
   symbols in declared units, it must say its numbers are illustrative, and
   the value its wording assumes (`expect`) must still be what the equation
   gives — otherwise an edit to the expression or a unit factor would leave a
   paragraph confidently explaining a number the page no longer shows. */
function checkExample(rec, key, issues) {
  const ex = rec.example;
  const vars = new Map((rec.variables || []).map((v) => [v.symbol, v]));
  if (ex.provenance !== 'illustrative') {
    issues.push(mk('error', key, rec.id,
      'Worked example must be marked provenance "illustrative" — its numbers are chosen, not measured.'));
  }
  for (const [sym, spec] of Object.entries(ex.inputs || {})) {
    const v = vars.get(sym);
    if (!v) {
      issues.push(mk('error', key, rec.id, `Worked example gives a value for "${sym}", which is not a variable of this formula.`));
    } else if (!Array.isArray(spec) || typeof spec[0] !== 'number') {
      issues.push(mk('error', key, rec.id, `Worked example input "${sym}" must be [value, unit].`));
    } else if (!(v.units || []).some((u) => u.u === spec[1])) {
      issues.push(mk('error', key, rec.id,
        `Worked example enters "${sym}" in "${spec[1]}", which is not one of its declared units — the calculator would silently use another.`));
    }
  }
  if (ex.resultUnit && !(rec.result?.units || []).some((u) => u.u === ex.resultUnit)) {
    issues.push(mk('error', key, rec.id, `Worked example asks for the result in "${ex.resultUnit}", which the result does not declare.`));
  }
  const r = computeFormula(rec, exampleInputs(ex));
  if (!r.ok) {
    issues.push(mk('error', key, rec.id,
      `Worked example does not compute: ${r.error || `no value for ${(r.missing || []).join(', ')}`}.`));
  } else if (!Number.isFinite(r.value)) {
    issues.push(mk('error', key, rec.id, 'Worked example gives an undefined result.'));
  } else if (!Array.isArray(ex.expect) || ex.expect.length !== 2) {
    issues.push(mk('warn', key, rec.id, 'Worked example states no expect range, so nothing notices if its wording stops matching its number.'));
  } else if (r.value < ex.expect[0] || r.value > ex.expect[1]) {
    issues.push(mk('error', key, rec.id,
      `Worked example now gives ${sig(r.value, 4)} ${r.unit}, outside the ${ex.expect[0]}–${ex.expect[1]} its wording assumes. Re-read the text before widening the range.`));
  }
  if (!ex.interpretation) {
    issues.push(mk('warn', key, rec.id, 'Worked example has no interpretation — a number without a reading teaches arithmetic, not science.'));
  }
}

function mk(sev, file, id, message) { return { sev, file, id, message }; }

function issueRow(i) {
  const badge = i.sev === 'error'
    ? '<span class="badge badge-unverified">Error</span>'
    : '<span class="badge badge-measured">Warning</span>';
  return `<div class="issue">
    <div style="flex:none">${badge}</div>
    <div>
      <div>${esc(i.message)}</div>
      <div class="i-file">${esc(i.file)} · ${esc(i.id)}</div>
    </div>
  </div>`;
}
