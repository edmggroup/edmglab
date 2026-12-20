/**
 * EDMGLAB — accounts mode, end to end
 *
 * Sign-up is AUTOMATIC: an account is active the moment it is made, the person
 * is signed straight in, and the group admin is emailed a notice with a
 * Suspend link — told, not asked. Signing in is by name; the email is only for
 * resetting a forgotten PIN.
 *
 * Three parts, all self-contained — no server to start, no rest of the app:
 *
 *   1 · CONTRACT   reads account-api.js and both .gs files and fails if the
 *                  browser can send an action the script does not handle, if
 *                  publicConfig could emit a PIN hash, or if a request body
 *                  carries a raw PIN. The ways this breaks without anyone
 *                  noticing.
 *   2 · SERVER     runs AccessControl.gs + Accounts.gs together in one context,
 *                  the way an Apps Script project shares globals, against
 *                  stand-ins for Sheets, Mail, Properties, Cache and Lock.
 *   3 · BROWSER    builds a scratch page from the repository's REAL gate and
 *                  admin-panel files and drives them in Chromium against a
 *                  stand-in endpoint: create an account, go straight in, come
 *                  back to a PIN-only screen, be refused a duplicate name, be
 *                  suspended from the admin panel and told why.
 *
 * What none of it can check is your actual deployment. accountsSelfTest() in
 * the Apps Script editor is for that.
 *
 * Run:  node tools/accounts-test.mjs        (needs: npm install playwright)
 */

import vm from 'node:vm';
import crypto from 'node:crypto';
import { createServer } from 'node:http';
import { readFileSync, writeFileSync, existsSync, statSync, mkdtempSync, mkdirSync, copyFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, extname, normalize } from 'node:path';
import { tmpdir } from 'node:os';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');

let pass = 0, fail = 0;
const ok = (n, c, d = '') => { c ? pass++ : fail++; console.log(`  ${c ? '✓' : '✗'} ${n}${d ? '  ' + d : ''}`); };
const head = (s) => console.log('\n' + s);

/* ══════════════════════════════════════════════════════════════════
   1 · Contract
   ══════════════════════════════════════════════════════════════════ */

head('1 · The browser and the script agree');
const api = read('js/lib/account-api.js');
const gs = read('docs/apps-script/Accounts.gs');
const ctl = read('docs/apps-script/AccessControl.gs');

const sent = new Set([
  ...[...api.matchAll(/action:\s*'([a-zA-Z]+)'/g)].map((m) => m[1]),
  ...[...api.matchAll(/const allowed = \[([\s\S]*?)\]/g)].flatMap((m) => [...m[1].matchAll(/'([a-zA-Z]+)'/g)].map((x) => x[1]))
]);
const handled = new Set([...gs.matchAll(/case '([a-zA-Z]+)':/g)].map((m) => m[1]));
const unhandled = [...sent].filter((a) => !handled.has(a));
ok(`${sent.size} actions sent, all handled`, unhandled.length === 0, unhandled.join(', '));
const routed = new Set([...gs.matchAll(/action === '([a-zA-Z]+)'/g)].map((m) => m[1]));
const stranded = [...handled].filter((a) => !routed.has(a));
ok('every handled action is routed', stranded.length === 0, stranded.join(', '));

const pubFn = ctl.slice(ctl.indexOf('function publicConfig'), ctl.indexOf('function credential('));
const branch = pubFn.indexOf("cfg.mode === 'accounts'");
ok('publicConfig returns before it could emit a hash in accounts mode', branch > -1 && branch < pubFn.indexOf('hash: u.hash'));
ok('acctList never returns a salt or a hash',
  !/salt:|hash:/.test(gs.slice(gs.indexOf('function acctList'), gs.indexOf('function acctDecide'))));
const pinInPayload = [...api.matchAll(/callScript\([^)]*\{([^}]*)\}/g)].map((m) => m[1]).filter((s) => /\bpin\b\s*[,:}]/.test(s));
ok('no request body carries a raw PIN', pinInPayload.length === 0, pinInPayload.join(' | '));

ok('sign-up makes an ACTIVE account', /row\[A_STATUS\] = 'active';/.test(gs.slice(gs.indexOf('function acctRegister'), gs.indexOf('function acctLoginStart'))));
ok('and the admin email is a notice with Suspend, not a request', /a=suspend/.test(gs) && !/function mailAdminNewRequest/.test(gs));

/* Two files this test can only check when it is run inside the full app. */
if (existsSync(join(ROOT, 'js/app.js'))) {
  const statics = [...read('js/app.js').matchAll(/^import .*from '([^']+)'/gm)].map((m) => m[1]);
  ok('no account module on the boot path', !statics.some((s) => /account|pin-crypto|gs-post/.test(s)));
}
if (existsSync(join(ROOT, 'service-worker.js'))) {
  const sw = read('service-worker.js');
  for (const f of ['js/lib/account-api.js', 'js/lib/account-forms.js', 'js/lib/pin-crypto.js', 'js/lib/gs-post.js', 'js/views/admin-accounts.js', 'css/gate.css']) {
    ok(`${f.split('/').pop()} is in the service worker SHELL`, sw.includes(`'./${f}'`));
  }
}

/* ══════════════════════════════════════════════════════════════════
   2 · Server
   ══════════════════════════════════════════════════════════════════ */

head('2 · The script, run the way Apps Script runs it');
const props = { ADMIN_KEY: 'admin-key-0123456789abcdef', SERVER_PEPPER: 'pepper-' + 'x'.repeat(40), ADMIN_EMAIL: 'pi@example.edu', APP_URL: 'https://example.github.io/EDMGLAB/' };
const sheets = {}, mail = [], cache = {};
const sheetApi = (name) => {
  const rows = sheets[name] ||= [];
  return {
    appendRow: (r) => rows.push([...r]),
    getDataRange: () => ({ getValues: () => rows.map((r) => [...r]) }),
    getRange: (r, c) => ({ setValue: (v) => { rows[r - 1][c - 1] = v; }, setFontWeight: () => {} }),
    setFrozenRows: () => {}, deleteRow: (r) => rows.splice(r - 1, 1)
  };
};
const toSigned = (b) => [...b].map((x) => (x > 127 ? x - 256 : x));
const toBuf = (x) => Buffer.from(Array.isArray(x) ? x.map((b) => b & 0xff) : String(x));
const gctx = vm.createContext({
  PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => props[k] ?? null, setProperty: (k, v) => { props[k] = v; } }) },
  SpreadsheetApp: { getActiveSpreadsheet: () => ({ getSheetByName: (n) => (sheets[n] ? sheetApi(n) : null), insertSheet: (n) => { sheets[n] = []; return sheetApi(n); } }) },
  LockService: { getScriptLock: () => ({ waitLock: () => {}, releaseLock: () => {} }) },
  CacheService: { getScriptCache: () => ({ get: (k) => cache[k] ?? null, put: (k, v) => { cache[k] = v; } }) },
  MailApp: { sendEmail: (o) => mail.push(o), getRemainingDailyQuota: () => 100 },
  Utilities: {
    sleep: () => {}, getUuid: () => crypto.randomUUID(),
    computeHmacSha256Signature: (v, k) => toSigned(crypto.createHmac('sha256', String(k)).update(String(v)).digest()),
    base64Encode: (x) => toBuf(x).toString('base64'),
    base64EncodeWebSafe: (x) => toBuf(x).toString('base64').replace(/\+/g, '-').replace(/\//g, '_'),
    base64DecodeWebSafe: (s) => toSigned(Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64')),
    newBlob: (b) => ({ getDataAsString: () => toBuf(b).toString('utf8') })
  },
  ScriptApp: { getService: () => ({ getUrl: () => 'https://script.example/exec' }) },
  HtmlService: { createHtmlOutput: (h) => ({ html: h, setTitle() { return this; } }) },
  ContentService: { MimeType: { JSON: 'json' }, createTextOutput: (t) => ({ body: t, setMimeType() { return this; } }) },
  Logger: { log: () => {} }
});
vm.runInContext(ctl, gctx, { filename: 'AccessControl.gs' });
vm.runInContext(gs, gctx, { filename: 'Accounts.gs' });
const post = (b) => JSON.parse(gctx.doPost({ postData: { contents: JSON.stringify(b) } }).body);
const cred = (pin, salt = 'c2FsdHNhbHRzYWx0c2FsdA==') => ({ salt, hash: crypto.createHash('sha256').update(pin + salt).digest('base64'), iterations: 150000 });
const rowOf = (e) => (sheets.Accounts || []).find((r) => r[0] === e);

const r1 = post({ action: 'register', name: 'Priya Sharma', email: 'priya@example.edu', credential: cred('1234') });
ok('sign-up succeeds and the account is active at once', r1.ok === true && r1.status === 'active' && rowOf('priya@example.edu')?.[3] === 'active');
ok('the reply carries a session, so the app can sign her straight in', typeof r1.token === 'string' && r1.token.length > 20 && !!r1.slug);
const toAdmin = mail.find((m) => m.to === 'pi@example.edu');
ok('the admin is emailed a notice', /has joined/.test(toAdmin?.subject || ''));
ok('with a Suspend link and no Approve or Decline', /a=suspend/.test(toAdmin?.htmlBody || '') && !/a=approve|a=deny/.test(toAdmin?.htmlBody || ''));
ok('she is emailed too — the only way to learn somebody used your address', /did not create this account/.test(mail.find((m) => m.to === 'priya@example.edu')?.htmlBody || ''));
ok('no email carries the PIN or its hash', !mail.some((m) => m.htmlBody.includes(cred('1234').hash)));
ok('she can sign in by name, loosely spelled', post({ action: 'loginStart', name: 'priya  SHARMA' }).ok === true
  && post({ action: 'login', name: 'Priya Sharma', hash: cred('1234').hash }).ok === true);
ok('a wrong PIN is refused', post({ action: 'login', name: 'Priya Sharma', hash: cred('9999').hash }).ok === false);
ok('a second account under the same name is refused',
  /already registered under that name/.test(post({ action: 'register', name: 'priya sharma.', email: 'x@example.edu', credential: cred('2468') }).error || ''));

const tok = decodeURIComponent(((toAdmin?.htmlBody || '').match(/a=suspend&t=([^"&]+)/) || [])[1] || '');
ok('the Suspend link suspends her', /Suspended/.test(gctx.doGet({ parameter: { a: 'suspend', t: tok } }).html) && rowOf('priya@example.edu')?.[3] === 'suspended');
ok('after which her PIN is refused, saying why', /suspended/.test(post({ action: 'loginStart', name: 'Priya Sharma' }).error || ''));
ok('and the link works only once', !/>Suspended</.test(gctx.doGet({ parameter: { a: 'suspend', t: tok } }).html));
for (let i = 0; i < 40; i++) post({ action: 'register', name: 'Bot ' + i, email: `bot${i}@example.edu`, credential: cred('1111') });
const bots = (sheets.Accounts || []).filter((r) => /^bot\d+@/.test(r[0])).length;
ok('sign-up stops at 30 an hour', bots <= 29, `${bots} of 40 attempts got through`);
ok('admin actions still need the key', post({ action: 'listAccounts', adminKey: 'nope' }).ok === false);

/* ══════════════════════════════════════════════════════════════════
   3 · Browser
   ══════════════════════════════════════════════════════════════════ */

head('3 · The real gate and admin panel, in Chromium');
let chromium;
try { ({ chromium } = await import('playwright')); }
catch { console.log('  · skipped — playwright is not installed (npm install playwright)'); finish(); }

/* A scratch page built from the repository's own files. Only two stand-ins:
   storage.js (the gate calls setUser and nothing else) and ui.js (the panel
   uses esc and callout). Everything being tested is the real thing. */
const H = mkdtempSync(join(tmpdir(), 'edmglab-accounts-'));
for (const d of ['js/lib', 'js/views', 'css']) mkdirSync(join(H, d), { recursive: true });
for (const f of ['access.js', 'access-gate.js', 'access-remote.js', 'account-api.js', 'account-forms.js', 'gs-post.js', 'pin-crypto.js'])
  copyFileSync(join(ROOT, 'js/lib', f), join(H, 'js/lib', f));
copyFileSync(join(ROOT, 'js/views/admin-accounts.js'), join(H, 'js/views/admin-accounts.js'));
copyFileSync(join(ROOT, 'css/gate.css'), join(H, 'css/gate.css'));
for (const f of ['tokens.css', 'style.css']) if (existsSync(join(ROOT, 'css', f))) copyFileSync(join(ROOT, 'css', f), join(H, 'css', f));
writeFileSync(join(H, 'js/lib/storage.js'), 'export function setUser(u) { window.__activeUser = u; }\n');
writeFileSync(join(H, 'js/ui.js'), `export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const callout = (html, kind = 'info') => '<div class="callout ' + kind + '">' + html + '</div>';\n`);
const css = ['tokens.css', 'style.css'].filter((f) => existsSync(join(H, 'css', f))).map((f) => `<link rel="stylesheet" href="css/${f}">`).join('');
writeFileSync(join(H, 'index.html'), `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${css}
<main id="app">booting</main><script type="module">
import { requireAccess } from './js/lib/access.js';
const r = await requireAccess();
document.getElementById('app').textContent = 'APP LOADED · ' + (r.label || r.user || '');
</script>`);
writeFileSync(join(H, 'admin.html'), `<!doctype html><meta charset="utf-8">${css}<input id="key"><div id="host"></div>
<script type="module">
import { mount } from './js/views/admin-accounts.js';
mount(document.getElementById('host'), { endpoint: new URLSearchParams(location.search).get('ep'),
  key: () => document.getElementById('key').value, by: () => 'test' });
</script>`);

const KEY = 'admin-key-test';
const DB = new Map(); const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const byName = (n) => [...DB.values()].find((v) => norm(v.name) === norm(n));
const listOf = () => [...DB.values()].map((v) => ({ email: v.email, name: v.name, slug: v.slug, status: v.status, role: 'member',
  requested: v.requested, decided: v.requested, decidedBy: 'self sign-up', lastLogin: '', fails: 0, lockedFor: 0, hasPin: true, note: '' }));
const apiSrv = createServer((req, res) => {
  const send = (o) => { res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }); res.end(JSON.stringify(o)); };
  if (req.method === 'GET') return send({ ok: true, config: { enabled: true, mode: 'accounts', accounts: true, selfRegister: true, message: '', hint: '', rememberDays: 14, pin: null, users: [] } });
  let raw = ''; req.on('data', (c) => raw += c); req.on('end', () => {
    const b = JSON.parse(raw || '{}'); const a = b.name ? byName(b.name) : DB.get(b.email);
    switch (b.action) {
      case 'register': {
        if (DB.get(b.email)) return send({ ok: false, error: 'That address already has an account.' });
        if (byName(b.name)) return send({ ok: false, error: 'Somebody in this group is already registered under that name.' });
        const slug = b.name.toLowerCase().replace(/\W+/g, '_');
        DB.set(b.email, { ...b.credential, email: b.email, name: b.name, slug, status: 'active', requested: new Date().toISOString() });
        return send({ ok: true, status: 'active', name: b.name, slug, role: 'member', token: 'session-token-xyz' });
      }
      case 'loginStart':
        if (!a) return send({ ok: false, error: 'No account in that name.' });
        if (a.status === 'suspended') return send({ ok: false, error: 'That account is suspended. Ask the group admin.' });
        return send({ ok: true, name: a.name, salt: a.salt, iterations: a.iterations });
      case 'login':
        return a && a.status === 'active' && a.hash === b.hash ? send({ ok: true, name: a.name, slug: a.slug, role: 'member', token: 't' }) : send({ ok: false, error: 'Incorrect PIN.' });
      case 'listAccounts': case 'suspendAccount': case 'reinstateAccount': case 'removeAccount': case 'forceReset':
        if (b.adminKey !== KEY) return send({ ok: false, error: 'Not authorised.' });
        if (b.action === 'suspendAccount' && DB.get(b.email)) DB.get(b.email).status = 'suspended';
        if (b.action === 'reinstateAccount' && DB.get(b.email)) DB.get(b.email).status = 'active';
        return send({ ok: true, accounts: listOf() });
      default: return send({ ok: false, error: 'Unknown account action: ' + b.action });
    }
  });
});
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
const site = createServer((req, res) => {
  const p = decodeURIComponent(req.url.split('?')[0]);
  if (p === '/data/access.json') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ enabled: true, mode: 'accounts', endpoint: `http://localhost:${apiSrv.address().port}/exec` })); }
  const f = join(H, normalize(p === '/' ? '/index.html' : p));
  if (!f.startsWith(H) || !existsSync(f) || statSync(f).isDirectory()) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'Content-Type': MIME[extname(f)] || 'text/plain' }); res.end(readFileSync(f));
});
await new Promise((r) => apiSrv.listen(0, r)); await new Promise((r) => site.listen(0, r));
const BASE = `http://localhost:${site.address().port}/`;
const EP = `http://localhost:${apiSrv.address().port}/exec`;

/* EDMGLAB_CHROME points at a specific browser if Playwright's own is not
   installed; otherwise Playwright's default is used. */
const EXE = process.env.EDMGLAB_CHROME || '/opt/pw-browsers/chromium-1194/chrome-linux/chrome';
let browser;
try { browser = await chromium.launch(existsSync(EXE) ? { executablePath: EXE } : {}); }
catch (e) {
  console.log('  · skipped — no browser to drive. Run `npx playwright install chromium`, or set EDMGLAB_CHROME.');
  apiSrv.close(); site.close(); rmSync(H, { recursive: true, force: true }); finish();
}
const page = await browser.newPage({ viewport: { width: 360, height: 740 } });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('response', (r) => { if (r.status() >= 400 && !r.url().endsWith('/favicon.ico')) errors.push(r.status() + ' ' + r.url()); });
const app = () => page.textContent('#app');
const typePin = async (d) => { const b = page.locator('.gate-pin input'); for (let i = 0; i < 4; i++) await b.nth(i).fill(d[i]); };

try {
  await page.goto(BASE, { waitUntil: 'networkidle' }); await page.waitForSelector('.gate');
  ok('the gate offers "Create account", with no approval wording', (await page.textContent('#gate-register'))?.trim() === 'Create account'
    && !/request access|approv/i.test(await page.textContent('.gate')));

  await page.click('#gate-register'); await page.waitForSelector('#reg-name');
  ok('the form says the admin is told when someone joins', (await page.textContent('.gate-card')).includes('admin is emailed when someone joins'));
  for (const [w, h] of [[360, 740], [320, 568]]) {
    await page.setViewportSize({ width: w, height: h });
    const m = await page.evaluate(() => ({ h: document.querySelector('.gate-card').getBoundingClientRect().height, vh: innerHeight }));
    if (existsSync(join(H, 'css/tokens.css'))) ok(`and fits a ${w}×${h} phone without scrolling`, m.h <= m.vh - 8, `${Math.round(m.h)}px of ${m.vh}px`);
  }
  await page.setViewportSize({ width: 360, height: 740 });
  await page.fill('#reg-name', 'Priya Sharma'); await page.fill('#reg-email', 'priya@example.edu');
  await page.fill('#reg-pin', '1234'); await page.fill('#reg-pin2', '1234'); await page.click('#reg-go');
  await page.waitForFunction(() => !document.querySelector('.gate'), null, { timeout: 15000 });
  ok('creating the account signs her straight in — no "request sent", no second PIN entry', (await app()).includes('APP LOADED · Priya Sharma'));

  const rec = await page.evaluate(() => localStorage.getItem('edmglab.account') || '');
  ok('the device remembers her name', JSON.parse(rec || '{}').name === 'Priya Sharma');
  ok('and holds no address, no PIN and no derivation of one', !/@|hash|salt|"pin"/.test(rec));

  await page.evaluate(() => { sessionStorage.clear(); localStorage.removeItem('edmglab.access.session'); });
  await page.reload({ waitUntil: 'networkidle' }); await page.waitForSelector('.gate-who-name');
  ok('next time the gate shows her name and asks only for four digits',
    (await page.textContent('.gate-who-name')).trim() === 'Priya Sharma' && await page.locator('#gate-name').count() === 0);
  await typePin('1234'); await page.waitForFunction(() => !document.querySelector('.gate'), null, { timeout: 15000 });
  ok('and the PIN she chose gets her in', (await app()).includes('APP LOADED'));

  await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
  await page.reload({ waitUntil: 'networkidle' }); await page.click('#gate-register'); await page.waitForSelector('#reg-name');
  await page.fill('#reg-name', 'priya sharma.'); await page.fill('#reg-email', 'p2@example.edu');
  await page.fill('#reg-pin', '2468'); await page.fill('#reg-pin2', '2468'); await page.click('#reg-go'); await page.waitForTimeout(800);
  ok('the same name a second time is refused, saying why', (await page.textContent('#reg-error')).includes('already registered under that name'));

  const adm = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  adm.on('pageerror', (e) => errors.push(e.message));
  await adm.goto(`${BASE}admin.html?ep=${encodeURIComponent(EP)}`, { waitUntil: 'networkidle' });
  await adm.click('#ac-load'); await adm.waitForTimeout(300);
  ok('the admin panel will not read the list without the key', (await adm.textContent('#ac-status')).includes('admin key'));
  await adm.fill('#key', KEY); await adm.click('#ac-load');
  await adm.waitForSelector('[data-act="suspendAccount"]', { timeout: 10000 });
  const panel = await adm.textContent('#ac-body');
  ok('it lists her under "Joined in the last two weeks"', /Joined in the last two weeks/.test(panel) && panel.includes('Priya Sharma'));
  ok('with no approval queue', !/waiting for a decision|Approve/.test(panel));
  await adm.click('[data-act="suspendAccount"][data-email="priya@example.edu"]'); await adm.waitForTimeout(300);
  ok('Suspend asks twice rather than opening a dialog', DB.get('priya@example.edu').status === 'active');
  await adm.click('[data-act="suspendAccount"][data-email="priya@example.edu"]'); await adm.waitForTimeout(800);
  ok('and suspends on the second click', DB.get('priya@example.edu').status === 'suspended');

  await page.click('#reg-back'); await page.waitForSelector('#gate-name');
  await page.fill('#gate-name', 'Priya Sharma'); await typePin('1234'); await page.waitForTimeout(1200);
  ok('after which the gate refuses her and says it is a suspension', (await page.textContent('#gate-error')).includes('suspended'));

  ok('no page errors, no failed requests', errors.length === 0, errors.slice(0, 2).join(' | '));
} catch (e) { fail++; console.log('  ✗ the run stopped: ' + e.message); }
finally { await browser.close(); apiSrv.close(); site.close(); rmSync(H, { recursive: true, force: true }); }
finish();

function finish() {
  console.log(`\n${pass} passed, ${fail} failed.`);
  process.exit(fail ? 1 : 0);
}
