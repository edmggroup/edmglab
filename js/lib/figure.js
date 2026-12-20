/**
 * EDMGLAB — Declarative figures: schematics and illustrative plots
 *
 * ONE renderer for every explanatory figure on the platform. A record carries
 * a `figures` array; each entry is data — shapes for a schematic, curves for
 * a plot — and this module turns it into SVG. There is no per-figure code, so
 * a figure can be corrected in the content file like any other sentence.
 *
 * ── TWO KINDS, TWO DIFFERENT CLAIMS ──
 *   schematic  a drawing of how something works. It claims nothing about
 *              numbers and is tagged "Schematic".
 *   plot       the SHAPE a result takes. It is drawn from simple stated
 *              models (peaks, expressions, points), so it is tagged with the
 *              same non-negotiable banner as every simulation on the platform
 *              (js/lib/sim-label.js, spec §40): illustrative, NOT data. A plot
 *              must state what it assumes; the health check refuses one that
 *              does not. Intensity axes carry no numbers. Positions that are
 *              textbook constants (graphite at 26.5°, the G band near
 *              1580 cm⁻¹) may be marked; nothing else on an axis is a value
 *              anybody measured.
 *
 * ── WHY SVG, NOT THE CHART LAYER ──
 * These are pictures to read, not data to zoom. Static SVG costs nothing to
 * load (Chart.js is 220 KB, fetched on first use), scales by its viewBox, and
 * so can never spill outside its frame — the standing requirement that every
 * graph stays inside its window holds by construction. Curves are clipped to
 * the plot area as well, for the same reason.
 *
 * ── TYPE SIZE ──
 * Figures are designed in a 360-unit-wide space and shown at about that width
 * in a phone column, so the smallest label (14 units) never renders below the
 * 12 px type floor. They are capped in width on larger screens rather than
 * scaled up without limit.
 *
 * Pure string output: the same functions run in the browser and in
 * tools/figures-test.mjs, which renders every figure in the content.
 */

import { esc } from '../ui.js';
import { compile, CONSTANTS } from './expr.js';

export const KINDS = ['schematic', 'plot'];
export const SHAPES = ['rect', 'circle', 'line', 'path', 'wave', 'text', 'planes', 'dots', 'arc'];
export const MODELS = ['peaks', 'expr', 'param', 'points'];
export const TONES = ['accent', 'muted', 'warn', 'danger', 'ok', 'text', 'alt'];
const SIZE = { s: 14, m: 15, l: 17 };

const n1 = (v) => (Math.round(v * 10) / 10).toString();

/* ════════════════════════════════════════════════════════════
   Series models — each returns [{x, y}]
   ════════════════════════════════════════════════════════════ */

function linspace(a, b, n) {
  const out = [];
  for (let i = 0; i < n; i++) out.push(a + (b - a) * (i / (n - 1)));
  return out;
}

function evalExpr(src, vars, key, value) {
  const fn = compile(src);
  return fn({ ...vars, [key]: value });
}

/* `let` names intermediate quantities, evaluated in order — a voltammogram
   reads as E(t), a sign, then I(E) instead of one unreadable expression. */
function scopeAt(s, key, value) {
  const scope = { ...(s.vars || {}), [key]: value };
  for (const [name, src] of Object.entries(s.let || {})) scope[name] = compile(src)(scope);
  return scope;
}

/* Monotone cubic (Fritsch–Carlson): smooth, but never overshoots a step —
   a TGA plateau drawn with an ordinary spline dips below itself. */
function monotone(pts, per = 14) {
  const n = pts.length;
  if (n < 3) return pts.slice();
  const dx = [], dy = [], m = [];
  for (let i = 0; i < n - 1; i++) { dx.push(pts[i + 1].x - pts[i].x); dy.push((pts[i + 1].y - pts[i].y) / dx[i]); }
  m.push(dy[0]);
  for (let i = 1; i < n - 1; i++) m.push(dy[i - 1] * dy[i] <= 0 ? 0 : (dy[i - 1] + dy[i]) / 2);
  m.push(dy[n - 2]);
  for (let i = 0; i < n - 1; i++) {
    if (dy[i] === 0) { m[i] = 0; m[i + 1] = 0; continue; }
    const a = m[i] / dy[i], b = m[i + 1] / dy[i], s = a * a + b * b;
    if (s > 9) { const t = 3 / Math.sqrt(s); m[i] = t * a * dy[i]; m[i + 1] = t * b * dy[i]; }
  }
  const out = [];
  for (let i = 0; i < n - 1; i++) {
    const h = dx[i];
    for (let k = 0; k < per; k++) {
      const t = k / per, t2 = t * t, t3 = t2 * t;
      out.push({
        x: pts[i].x + t * h,
        y: (2 * t3 - 3 * t2 + 1) * pts[i].y + (t3 - 2 * t2 + t) * h * m[i] +
           (-2 * t3 + 3 * t2) * pts[i + 1].y + (t3 - t2) * h * m[i + 1]
      });
    }
  }
  out.push(pts[n - 1]);
  return out;
}

export function seriesPoints(s, xr) {
  const n = Math.min(Math.max(s.n || 400, 2), 2000);
  const from = s.from ?? xr[0], to = s.to ?? xr[1];
  switch (s.model) {
    case 'peaks': {
      const ln2x4 = 4 * Math.LN2;
      return linspace(from, to, n).map((x) => {
        let sum = 0;
        for (const [x0, h, w, shape] of s.peaks || []) {
          const u = (x - x0) / w;
          sum += h * (shape === 'l' ? 1 / (1 + 4 * u * u) : Math.exp(-ln2x4 * u * u));
        }
        const base = typeof s.base === 'string' ? evalExpr(s.base, s.vars || {}, 'x', x) : (s.base || 0);
        return { x, y: s.invert ? base - sum : base + sum };
      });
    }
    case 'expr': {
      const fy = compile(s.y);
      return linspace(from, to, n).map((x) => ({ x, y: fy(scopeAt(s, 'x', x)) }));
    }
    case 'param': {
      const [t0, t1] = s.t || [0, 1];
      const fx = compile(s.x), fy = compile(s.y);
      return linspace(t0, t1, n).map((t) => { const sc = scopeAt(s, 't', t); return { x: fx(sc), y: fy(sc) }; });
    }
    case 'points': {
      const pts = (s.points || []).map(([x, y]) => ({ x, y }));
      return s.smooth ? monotone(pts) : pts;
    }
    default: return [];
  }
}

/* ════════════════════════════════════════════════════════════
   Validation — used by the health check and the figures test
   ════════════════════════════════════════════════════════════ */

const PATH_OK = /^[MmLlHhVvCcSsQqTtAaZz0-9.,\s-]+$/;

function exprProblems(src, allowed, where) {
  try {
    const fn = compile(src);
    const extra = fn.symbols.filter((s) => !allowed.includes(s));
    return extra.length ? [`${where}: unknown symbol${extra.length > 1 ? 's' : ''} ${extra.join(', ')}`] : [];
  } catch (e) { return [`${where}: does not parse (${e.message})`]; }
}

/** Every problem with one figure, as sentences. An empty list means valid. */
export function figureProblems(fig) {
  const p = [];
  if (!fig || typeof fig !== 'object') return ['not an object'];
  if (!fig.id) p.push('no id');
  if (!KINDS.includes(fig.kind)) p.push(`unknown kind "${fig.kind}"`);
  if (!fig.title) p.push('no title');
  if (!fig.caption) p.push('no caption — a figure must say what to look at');
  if (!fig.alt) p.push('no alt text — a screen-reader user gets nothing');
  const [W, H] = fig.view || (fig.kind === 'plot' ? [360, 220] : [360, 200]);

  if (fig.kind === 'schematic') {
    if (!Array.isArray(fig.shapes) || !fig.shapes.length) p.push('schematic has no shapes');
    for (const [i, s] of (fig.shapes || []).entries()) {
      const at = `shape ${i + 1} (${s.t})`;
      if (!SHAPES.includes(s.t)) { p.push(`${at}: unknown shape`); continue; }
      if (s.tone && !TONES.includes(s.tone)) p.push(`${at}: unknown tone "${s.tone}"`);
      if (s.t === 'path' && !PATH_OK.test(s.d || '')) p.push(`${at}: path data may contain only path commands and numbers`);
      const xs = [s.x, s.x1, s.x2, s.cx].filter((v) => v !== undefined);
      const ys = [s.y, s.y1, s.y2, s.cy].filter((v) => v !== undefined);
      if ([...xs, ...ys].some((v) => !Number.isFinite(v))) p.push(`${at}: a coordinate is not a number`);
      if (xs.some((v) => v < 0 || v > W) || ys.some((v) => v < 0 || v > H)) p.push(`${at}: outside the ${W}×${H} drawing`);
      if (s.t === 'text' && !s.text) p.push(`${at}: empty text`);
      if (s.t === 'text' && s.text) {
        const size = SIZE[s.size || 's'] || 14;
        const w = textWidth(s.text, size);
        const a = s.anchor || 'start';
        const left = a === 'middle' ? s.x - w / 2 : a === 'end' ? s.x - w : s.x;
        if (left < -1 || left + w > W + 1) p.push(`${at}: "${s.text}" runs off the drawing`);
      }
    }
  }

  if (fig.kind === 'plot') {
    if (!fig.assumptions?.length) p.push('plot states no assumptions — an illustrative curve must say what it is drawn from');
    const x = fig.x || {};
    if (!x.label) p.push('x axis has no label');
    if (!(Number.isFinite(x.min) && Number.isFinite(x.max) && x.max > x.min)) p.push('x axis needs min < max');
    if (!fig.y?.label) p.push('y axis has no label');
    /* Axis titles are drawn along the frame; one longer than the frame runs
       off the drawing. The width estimate is generous, hence the allowance. */
    const ph = H - 56, pw = W - 66;
    const yl = `${fig.y?.label || ''}${fig.y?.unit ? ` (${fig.y.unit})` : ''}`;
    const xl = `${x.label || ''}${x.unit ? ` (${x.unit})` : ''}`;
    if (textWidth(yl, 14) > ph + 30) p.push(`y-axis title "${yl}" is longer than the plot is tall`);
    if (textWidth(xl, 14) > pw + 40) p.push(`x-axis title "${xl}" is longer than the plot is wide`);
    if (!Array.isArray(fig.series) || !fig.series.length) p.push('plot has no series');
    for (const [i, s] of (fig.series || []).entries()) {
      const at = `series ${i + 1}${s.label ? ` "${s.label}"` : ''}`;
      if (!MODELS.includes(s.model)) { p.push(`${at}: unknown model "${s.model}"`); continue; }
      if (s.tone && !TONES.includes(s.tone)) p.push(`${at}: unknown tone "${s.tone}"`);
      const vars = Object.keys(s.vars || {});
      const key = s.model === 'param' ? 't' : 'x';
      const lets = [];
      const shadow = [...vars, ...Object.keys(s.let || {})].filter((v) => v in CONSTANTS || v === key);
      if (shadow.length) p.push(`${at}: ${shadow.join(', ')} would shadow a constant or the ${key} axis — rename`);
      for (const [name, src] of Object.entries(s.let || {})) {
        p.push(...exprProblems(src, [...vars, key, ...lets], `${at} let ${name}`));
        lets.push(name);
      }
      if (s.model === 'expr') p.push(...exprProblems(s.y || '', [...vars, 'x', ...lets], at));
      if (s.model === 'param') {
        p.push(...exprProblems(s.x || '', [...vars, 't', ...lets], `${at} x(t)`));
        p.push(...exprProblems(s.y || '', [...vars, 't', ...lets], `${at} y(t)`));
      }
      if (s.model === 'peaks' && typeof s.base === 'string') p.push(...exprProblems(s.base, [...vars, 'x'], `${at} base`));
      if (s.model === 'peaks' && !(s.peaks || []).every((k) => Array.isArray(k) && k.slice(0, 3).every(Number.isFinite) && k[2] > 0)) {
        p.push(`${at}: each peak is [position, height, width>0, optional "l"]`);
      }
      if (s.model === 'points' && !((s.points || []).length >= 2 && s.points.every((q) => q.every?.(Number.isFinite)))) {
        p.push(`${at}: needs at least two [x, y] points`);
      }
      if (!p.some((m) => m.startsWith(at))) {
        let pts = [];
        try { pts = seriesPoints(s, [x.min, x.max]); } catch (e) { p.push(`${at}: ${e.message}`); }
        if (pts.length < 2 || pts.some((q) => !Number.isFinite(q.x) || !Number.isFinite(q.y))) p.push(`${at}: produces non-finite points`);
      }
    }
  }
  return p;
}

/* ════════════════════════════════════════════════════════════
   Rendering
   ════════════════════════════════════════════════════════════ */

/** Rough rendered width of a label — enough to keep text inside the frame. */
export function textWidth(s, size) { return [...String(s)].length * size * 0.56; }

const ARROW = (id, tone) => `<marker id="${id}" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7"
  orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" class="fig-fill-${tone}"/></marker>`;

function wavePath(x1, y1, x2, y2, amp, cycles) {
  const L = Math.hypot(x2 - x1, y2 - y1) || 1;
  const ux = (x2 - x1) / L, uy = (y2 - y1) / L, nx = -uy, ny = ux;
  const N = Math.max(24, Math.round(cycles * 16));
  let d = '';
  for (let i = 0; i <= N; i++) {
    const s = i / N, along = s * L;
    // taper the last 12% so an arrowhead sits on a straight run
    const a = amp * Math.sin(2 * Math.PI * cycles * s) * (s > 0.88 ? (1 - s) / 0.12 : 1);
    d += `${i ? 'L' : 'M'}${n1(x1 + ux * along + nx * a)},${n1(y1 + uy * along + ny * a)}`;
  }
  return d;
}

function schematicSvg(fig, uid) {
  const [W, H] = fig.view || [360, 200];
  const tones = new Set();
  const body = (fig.shapes || []).map((s) => {
    const tone = TONES.includes(s.tone) ? s.tone : 'text';
    const dash = s.dash ? ' stroke-dasharray="5 4"' : '';
    const mk = s.arrow ? (tones.add(tone), {
      end: ` marker-end="url(#${uid}-a-${tone})"`,
      start: ` marker-start="url(#${uid}-a-${tone})"`,
      both: ` marker-start="url(#${uid}-a-${tone})" marker-end="url(#${uid}-a-${tone})"`
    }[s.arrow] || '') : '';
    const sw = s.w ? ` stroke-width="${s.w}"` : '';
    switch (s.t) {
      case 'rect': {
        const r = `<rect x="${s.x}" y="${s.y}" width="${s.w}" height="${s.h}" rx="${s.r ?? 6}"
          class="fig-stroke-${tone} ${s.fill ? `fig-wash-${tone}` : 'fig-nofill'}"${dash}/>`;
        const lab = s.label ? `<text x="${n1(s.x + s.w / 2)}" y="${n1(s.y + s.h / 2 + 5)}" text-anchor="middle"
          class="fig-t fig-t-s">${esc(s.label)}</text>` : '';
        return r + lab;
      }
      case 'circle':
        return `<circle cx="${s.cx}" cy="${s.cy}" r="${s.r}" class="fig-stroke-${tone} ${s.fill ? `fig-fill-${tone}` : 'fig-nofill'}"${dash}${sw}/>`;
      case 'line':
        return `<line x1="${s.x1}" y1="${s.y1}" x2="${s.x2}" y2="${s.y2}" class="fig-stroke-${tone}"${dash}${sw}${mk}/>`;
      case 'path':
        return `<path d="${esc(s.d)}" class="fig-stroke-${tone} ${s.fill ? `fig-wash-${tone}` : 'fig-nofill'}"${dash}${sw}${mk}/>`;
      case 'wave':
        return `<path d="${wavePath(s.x1, s.y1, s.x2, s.y2, s.amp ?? 5, s.cycles ?? 5)}" class="fig-stroke-${tone} fig-nofill"${sw}${mk}/>`;
      case 'text':
        return `<text x="${s.x}" y="${s.y}" text-anchor="${s.anchor || 'start'}"
          class="fig-t fig-t-${s.size || 's'} fig-tt-${tone}${s.weight === 'bold' ? ' fig-bold' : ''}">${esc(s.text)}</text>`;
      case 'planes': {
        let out = '';
        for (let i = 0; i < (s.n || 4); i++) {
          const y = s.y + i * (s.gap || 14);
          out += `<line x1="${s.x}" y1="${y}" x2="${s.x + s.w}" y2="${y}" class="fig-stroke-${tone}"${dash}/>`;
          if (s.dots) for (let k = 0; k <= s.dots; k++) out += `<circle cx="${n1(s.x + (s.w * k) / s.dots)}" cy="${y}" r="3.2" class="fig-fill-${tone}"/>`;
        }
        return out;
      }
      case 'dots':
        return (s.points || []).map(([x, y]) => `<circle cx="${x}" cy="${y}" r="${s.r ?? 3.5}" class="fig-fill-${tone}"/>`).join('');
      case 'arc': {
        const a1 = (s.a1 * Math.PI) / 180, a2 = (s.a2 * Math.PI) / 180;
        const p1 = [s.cx + s.r * Math.cos(a1), s.cy - s.r * Math.sin(a1)];
        const p2 = [s.cx + s.r * Math.cos(a2), s.cy - s.r * Math.sin(a2)];
        const large = Math.abs(s.a2 - s.a1) > 180 ? 1 : 0, sweep = s.a2 > s.a1 ? 0 : 1;
        return `<path d="M${n1(p1[0])},${n1(p1[1])} A${s.r},${s.r} 0 ${large} ${sweep} ${n1(p2[0])},${n1(p2[1])}"
          class="fig-stroke-${tone} fig-nofill"${mk}/>`;
      }
      default: return '';
    }
  }).join('\n');
  const defs = [...tones].map((t) => ARROW(`${uid}-a-${t}`, t)).join('');
  return { W, H, inner: `${defs ? `<defs>${defs}</defs>` : ''}${body}` };
}

function niceTicks(a, b, count = 5) {
  const span = b - a;
  const step0 = span / count, mag = Math.pow(10, Math.floor(Math.log10(step0)));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => span / s <= count) || mag * 10;
  const out = [];
  for (let v = Math.ceil(a / step) * step; v <= b + step * 1e-9; v += step) out.push(+v.toPrecision(10));
  return out;
}

function fmtTick(v) {
  const a = Math.abs(v);
  if (a !== 0 && (a < 1e-3 || a >= 1e5)) return v.toExponential(0).replace('e', '×10^');
  return String(+v.toPrecision(4)).replace('-', '−');
}

function plotSvg(fig, uid) {
  const [W, H] = fig.view || [360, 220];
  const x = fig.x, y = fig.y || {};
  const xr = [x.min, x.max];
  const data = (fig.series || []).map((s) => seriesPoints(s, xr));

  let ymin = y.min, ymax = y.max;
  if (!Number.isFinite(ymin) || !Number.isFinite(ymax)) {
    const ys = data.flat().map((q) => q.y).filter(Number.isFinite);
    const lo = Math.min(...ys), hi = Math.max(...ys), pad = (hi - lo || 1) * 0.08;
    if (!Number.isFinite(ymin)) ymin = lo - pad;
    if (!Number.isFinite(ymax)) ymax = hi + pad;
  }

  const yTicks = Array.isArray(y.ticks) ? y.ticks : y.ticks === 'auto' ? niceTicks(ymin, ymax, 4) : [];
  const xTicks = Array.isArray(x.ticks) ? x.ticks : x.ticks === 'auto' ? niceTicks(x.min, x.max, 5) : [];
  // R leaves room for half of the last tick label, centred on the frame edge.
  const L = yTicks.length ? 48 : 26, R = 18, T = 10, B = 46;
  const pw = W - L - R, ph = H - T - B;
  const X = (v) => L + (x.reverse ? (x.max - v) : (v - x.min)) / (x.max - x.min) * pw;
  const Y = (v) => T + (1 - (v - ymin) / (ymax - ymin)) * ph;

  const parts = [];
  parts.push(`<defs><clipPath id="${uid}-clip"><rect x="${L}" y="${T}" width="${pw}" height="${ph}"/></clipPath></defs>`);

  for (const b of fig.bands || []) {
    const x1 = X(Math.max(Math.min(b.x1, b.x2), x.min)), x2 = X(Math.min(Math.max(b.x1, b.x2), x.max));
    const tone = TONES.includes(b.tone) ? b.tone : 'muted';
    parts.push(`<rect x="${n1(Math.min(x1, x2))}" y="${T}" width="${n1(Math.abs(x2 - x1))}" height="${ph}" class="fig-band-${tone}"/>`);
    if (b.text) parts.push(`<text x="${n1((x1 + x2) / 2)}" y="${T + 16}" text-anchor="middle" class="fig-t fig-t-s fig-tt-${tone}">${esc(b.text)}</text>`);
  }

  // frame and ticks
  parts.push(`<rect x="${L}" y="${T}" width="${pw}" height="${ph}" class="fig-frame"/>`);
  for (const v of xTicks) {
    const px = X(v);
    const lab = x.tickLabels?.[v] ?? fmtTick(v);
    parts.push(`<line x1="${n1(px)}" y1="${T + ph}" x2="${n1(px)}" y2="${T + ph + 4}" class="fig-axis"/>`);
    parts.push(`<text x="${n1(px)}" y="${T + ph + 18}" text-anchor="middle" class="fig-t fig-t-s fig-tick">${esc(lab)}</text>`);
  }
  for (const v of yTicks) {
    const py = Y(v);
    parts.push(`<line x1="${L - 4}" y1="${n1(py)}" x2="${L}" y2="${n1(py)}" class="fig-axis"/>`);
    parts.push(`<text x="${L - 7}" y="${n1(py + 5)}" text-anchor="end" class="fig-t fig-t-s fig-tick">${esc(fmtTick(v))}</text>`);
  }
  const xl = `${x.label}${x.unit ? ` (${x.unit})` : ''}`;
  const yl = `${y.label}${y.unit ? ` (${y.unit})` : ''}`;
  parts.push(`<text x="${n1(L + pw / 2)}" y="${H - 6}" text-anchor="middle" class="fig-t fig-t-s fig-axlab">${esc(xl)}</text>`);
  parts.push(`<text transform="translate(${L - (yTicks.length ? 36 : 10)},${n1(T + ph / 2)}) rotate(-90)" text-anchor="middle"
    class="fig-t fig-t-s fig-axlab">${esc(yl)}</text>`);

  for (const m of fig.hmarks || []) {
    const py = Y(m.y), tone = TONES.includes(m.tone) ? m.tone : 'muted';
    parts.push(`<line x1="${L}" y1="${n1(py)}" x2="${L + pw}" y2="${n1(py)}" class="fig-stroke-${tone} fig-thin" stroke-dasharray="4 4"/>`);
    // `at` and `below` move the label off whatever curve runs along the line
    const left = m.at === 'left';
    if (m.text) parts.push(`<text x="${left ? L + 4 : L + pw - 4}" y="${n1(m.below ? py + 16 : py - 5)}"
      text-anchor="${left ? 'start' : 'end'}" class="fig-t fig-t-s fig-tt-${tone}">${esc(m.text)}</text>`);
  }
  for (const m of fig.marks || []) {
    const px = X(m.x), tone = TONES.includes(m.tone) ? m.tone : 'muted';
    parts.push(`<line x1="${n1(px)}" y1="${T}" x2="${n1(px)}" y2="${T + ph}" class="fig-stroke-${tone} fig-thin" stroke-dasharray="4 4"/>`);
  }

  // series, clipped to the plot area
  const lines = data.map((pts, i) => {
    const s = fig.series[i];
    const tone = TONES.includes(s.tone) ? s.tone : (i === 0 ? 'accent' : 'warn');
    if (!pts.length) return '';
    if (s.dots) return pts.map((q) => `<circle cx="${n1(X(q.x))}" cy="${n1(Y(q.y))}" r="3.4" class="fig-fill-${tone}"/>`).join('');
    const d = pts.map((q, k) => `${k ? 'L' : 'M'}${n1(X(q.x))},${n1(Y(q.y))}`).join('');
    const fill = s.fill ? `<path d="${d}L${n1(X(pts[pts.length - 1].x))},${T + ph}L${n1(X(pts[0].x))},${T + ph}Z" class="fig-wash-${tone}" stroke="none"/>` : '';
    return `${fill}<path d="${d}" class="fig-series fig-stroke-${tone}"${s.dash ? ' stroke-dasharray="6 4"' : ''}/>`;
  }).join('');
  parts.push(`<g clip-path="url(#${uid}-clip)">${lines}</g>`);

  const toneOf = (s, i) => (TONES.includes(s.tone) ? s.tone : (i === 0 ? 'accent' : 'warn'));

  // annotations: a short leader from the feature to its label
  for (const a of fig.annotations || []) {
    const px = X(a.x), py = Y(a.y), dx = a.dx ?? 0, dy = a.dy ?? -22;
    const tx = px + dx, ty = py + dy;
    const tone = TONES.includes(a.tone) ? a.tone : 'text';
    const anchor = a.anchor || (dx > 6 ? 'start' : dx < -6 ? 'end' : 'middle');
    if (Math.hypot(dx, dy) > 10) {
      const k = (Math.hypot(dx, dy) - 6) / Math.hypot(dx, dy);
      parts.push(`<line x1="${n1(px)}" y1="${n1(py)}" x2="${n1(px + dx * k)}" y2="${n1(py + (dy < 0 ? dy * k + 4 : dy * k - 12))}" class="fig-leader"/>`);
    }
    parts.push(`<circle cx="${n1(px)}" cy="${n1(py)}" r="2.6" class="fig-fill-${tone}"/>`);
    parts.push(`<text x="${n1(tx)}" y="${n1(ty)}" text-anchor="${anchor}" class="fig-t fig-t-s fig-tt-${tone}">${esc(a.text)}</text>`);
  }

  /* The legend is drawn INSIDE the SVG, below the axis title, so the figure is
     one self-contained picture: enlarged, printed or saved, it still says which
     curve is which. Items wrap into centred rows. */
  let extraH = 0;
  const labeled = fig.series.map((s, i) => ({ s, i })).filter(({ s }) => s.label);
  if (labeled.length > 1) {
    const rows = [];
    let row = [], rowW = 0;
    for (const it of labeled) {
      const w = 30 + textWidth(it.s.label, 14) + 14;
      if (row.length && rowW + w > W - 8) { rows.push({ row, rowW }); row = []; rowW = 0; }
      row.push({ ...it, w }); rowW += w;
    }
    if (row.length) rows.push({ row, rowW });
    rows.forEach(({ row: items, rowW: rw }, r) => {
      let lx = Math.max(4, (W - rw + 14) / 2);
      const ly = H + 12 + r * 20;
      for (const it of items) {
        const tone = toneOf(it.s, it.i);
        parts.push(it.s.dots
          ? `<circle cx="${n1(lx + 12)}" cy="${ly - 5}" r="3.4" class="fig-fill-${tone}"/>`
          : `<line x1="${n1(lx)}" y1="${ly - 5}" x2="${n1(lx + 24)}" y2="${ly - 5}" class="fig-series fig-stroke-${tone}"${it.s.dash ? ' stroke-dasharray="6 4"' : ''}/>`);
        parts.push(`<text x="${n1(lx + 30)}" y="${ly}" class="fig-t fig-t-s">${esc(it.s.label)}</text>`);
        lx += it.w;
      }
    });
    extraH = rows.length * 20 + 4;
  }
  return { W, H: H + extraH, inner: parts.join('\n') };
}

/** One figure as an HTML string. `key` makes its SVG ids unique on the page. */
export function figureHtml(fig, key = 'f') {
  const problems = figureProblems(fig);
  if (problems.length) {
    return `<div class="callout callout-danger fig-broken"><strong>Figure "${esc(fig?.title || fig?.id || '?')}" cannot be drawn.</strong>
      ${esc(problems.join('; '))}. Please report it — it is a content error.</div>`;
  }
  const uid = `fig-${String(key).replace(/[^a-z0-9_-]/gi, '')}-${String(fig.id).replace(/[^a-z0-9_-]/gi, '')}`;
  const g = fig.kind === 'plot' ? plotSvg(fig, uid) : schematicSvg(fig, uid);
  const plot = fig.kind === 'plot';
  return `<figure class="fig ${plot ? 'fig-plot sim-wrap' : 'fig-schem'}" id="${uid}">
    <div class="fig-head${plot ? ' sim-banner' : ''}">
      <span class="fig-title">${esc(fig.title)}</span>
      ${plot ? '<span class="sim-text">Illustrative sketch — NOT experimental data</span>'
             : '<span class="fig-tag">Schematic</span>'}
    </div>
    <div class="fig-body"><div class="fig-stage">
      <svg viewBox="0 0 ${g.W} ${g.H}" role="img" aria-labelledby="${uid}-t ${uid}-d" class="fig-svg">
        <title id="${uid}-t">${esc(fig.title)}</title><desc id="${uid}-d">${esc(fig.alt)}</desc>
        ${g.inner}
      </svg>
    </div></div>
    <figcaption class="fig-cap">${esc(fig.caption)}
      ${plot ? `<span class="fig-basis"><strong>Drawn assuming:</strong> ${fig.assumptions.map(esc).join(' · ')}</span>` : ''}
    </figcaption>
  </figure>`;
}

/** A section holding a record's figures, or '' when it has none. */
export function figuresSection(figs, { key = 'f', title = 'In pictures', note = '' } = {}) {
  if (!Array.isArray(figs) || !figs.length) return '';
  return `<section class="section fig-section">
    <div class="section-head"><h2>${esc(title)}</h2>${note ? `<span class="section-note">${esc(note)}</span>` : ''}</div>
    <div class="fig-grid">${figs.map((f) => figureHtml(f, key)).join('')}</div>
  </section>`;
}

/**
 * Give every figure in `host` an Enlarge control (js/lib/anim-fullscreen.js):
 * on a phone held upright, the overlay turns a figure onto the long edge of
 * the screen. The control sits in the figure's header, not over the drawing.
 */
export async function wireFigures(host) {
  const figs = host?.querySelectorAll?.('figure.fig') || [];
  if (!figs.length) return;
  const { enlarge } = await import('./anim-fullscreen.js');
  figs.forEach((fig) => {
    const stage = fig.querySelector('.fig-stage');
    const head = fig.querySelector('.fig-head');
    if (!stage || !head || head.querySelector('.fig-enlarge')) return;
    const title = fig.querySelector('.fig-title')?.textContent || 'Figure';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-sm fig-enlarge';
    btn.textContent = 'Enlarge';
    btn.setAttribute('aria-label', `Enlarge the figure: ${title}`);
    btn.addEventListener('click', () => enlarge(stage, title));
    head.appendChild(btn);
    stage.classList.add('has-enlarge');
  });
}

/* Styles live with the renderer and are injected once, on first use, so no
   view can render a figure without them — the "shared class defined inside
   one view" defect this project has met before. */
export function ensureFigureCss(doc = globalThis.document) {
  if (!doc || doc.getElementById('fig-css')) return;
  const st = doc.createElement('style');
  st.id = 'fig-css';
  st.textContent = FIGURE_CSS;
  doc.head.appendChild(st);
}

export const FIGURE_CSS = `
  .fig-grid { display:grid; gap:1rem; grid-template-columns:minmax(0,1fr); align-items:start; }
  @media (min-width:900px){ .fig-grid { grid-template-columns:minmax(0,1fr) minmax(0,1fr); } }
  .fig { margin:0; min-width:0; border:1px solid var(--border); border-radius:var(--r-lg);
    background:var(--surface); overflow:hidden; }
  .fig.sim-wrap { border:1.5px solid color-mix(in srgb, var(--prov-illustrative) 55%, transparent); }
  .fig-head { display:flex; flex-wrap:wrap; align-items:center; gap:.25rem .6rem;
    padding:.55rem .85rem; border-bottom:1px solid var(--border); }
  .fig-title { font-weight:650; font-size:var(--fs-sm); color:var(--text); flex:0 1 auto; min-width:0; }
  /* title, tag and Enlarge on the first line; the illustrative banner gets a
     line of its own, so it reads the same on every figure at every width */
  .fig-head .sim-text { order:3; flex-basis:100%; }
  .fig-tag { font-size:var(--fs-xs); color:var(--text-muted); text-transform:uppercase; letter-spacing:.05em; font-weight:650; }
  .fig-body { padding:.6rem .6rem .2rem; }
  .fig-svg { display:block; width:100%; height:auto; max-width:520px; margin:0 auto; overflow:hidden; }
  .dg-full .fig-svg { max-width:none; }
  .fig-enlarge { margin-left:auto; order:2; }
  .fig-cap { font-size:var(--fs-sm); color:var(--text-2); line-height:1.5; padding:.4rem .85rem .75rem; }
  .fig-basis { display:block; margin-top:.35rem; font-size:var(--fs-xs); color:var(--text-muted); }

  .fig-t { font-family:var(--font-ui); fill:var(--text-2); }
  .fig-t-s { font-size:14px; } .fig-t-m { font-size:15px; } .fig-t-l { font-size:17px; }
  .fig-bold { font-weight:700; }
  .fig-tick { fill:var(--text-muted); }
  .fig-axlab { fill:var(--text-2); font-weight:600; }
  .fig-frame { fill:none; stroke:var(--border-strong); stroke-width:1; }
  .fig-axis { stroke:var(--border-strong); stroke-width:1; }
  .fig-leader { stroke:var(--text-muted); stroke-width:1; }
  .fig-series { fill:none; stroke-width:2.2; stroke-linejoin:round; stroke-linecap:round; }
  .fig-thin { stroke-width:1.2; }
  .fig-nofill { fill:none; }
  [class*="fig-stroke-"] { stroke-width:1.8; }
  .fig-series[class*="fig-stroke-"] { stroke-width:2.2; }

  .fig-stroke-accent { stroke:var(--accent); }   .fig-fill-accent { fill:var(--accent); }
  .fig-stroke-muted  { stroke:var(--text-muted); } .fig-fill-muted { fill:var(--text-muted); }
  .fig-stroke-warn   { stroke:var(--warn); }     .fig-fill-warn { fill:var(--warn); }
  .fig-stroke-danger { stroke:var(--danger); }   .fig-fill-danger { fill:var(--danger); }
  .fig-stroke-ok     { stroke:var(--ok, var(--accent)); } .fig-fill-ok { fill:var(--ok, var(--accent)); }
  .fig-stroke-text   { stroke:var(--text-2); }   .fig-fill-text { fill:var(--text-2); }
  .fig-stroke-alt    { stroke:var(--prov-illustrative); } .fig-fill-alt { fill:var(--prov-illustrative); }
  .fig-wash-accent { fill:color-mix(in srgb, var(--accent) 14%, transparent); }
  .fig-wash-muted  { fill:color-mix(in srgb, var(--text-muted) 12%, transparent); }
  .fig-wash-warn   { fill:color-mix(in srgb, var(--warn) 14%, transparent); }
  .fig-wash-danger { fill:color-mix(in srgb, var(--danger) 14%, transparent); }
  .fig-wash-ok     { fill:color-mix(in srgb, var(--ok, var(--accent)) 14%, transparent); }
  .fig-wash-text   { fill:color-mix(in srgb, var(--text-2) 10%, transparent); }
  .fig-wash-alt    { fill:color-mix(in srgb, var(--prov-illustrative) 14%, transparent); }
  .fig-band-accent { fill:color-mix(in srgb, var(--accent) 9%, transparent); }
  .fig-band-muted  { fill:color-mix(in srgb, var(--text-muted) 9%, transparent); }
  .fig-band-warn   { fill:color-mix(in srgb, var(--warn) 10%, transparent); }
  .fig-band-danger { fill:color-mix(in srgb, var(--danger) 10%, transparent); }
  .fig-band-ok, .fig-band-text, .fig-band-alt { fill:color-mix(in srgb, var(--text-muted) 9%, transparent); }
  .fig-tt-accent { fill:var(--accent-strong); } .fig-tt-muted { fill:var(--text-muted); }
  .fig-tt-warn { fill:var(--warn); } .fig-tt-danger { fill:var(--danger); }
  .fig-tt-ok { fill:var(--ok, var(--accent-strong)); } .fig-tt-text { fill:var(--text-2); }
  .fig-tt-alt { fill:var(--prov-illustrative); }
`;
