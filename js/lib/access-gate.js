/**
 * EDMGLAB — PIN gate: crypto, lockout, session and the gate screen
 *
 * The other half of js/lib/access.js. Read that file's header first: it
 * explains at length why this is a soft gate and not security, and nothing
 * here changes that.
 *
 * This half is separate for one reason. It is about twelve kilobytes of
 * PBKDF2, lockout arithmetic and gate markup that matters only when the gate
 * is switched ON — and it ships off by default, so for almost every visit it
 * was twelve kilobytes on the critical path buying nothing. access.js now
 * imports it dynamically, only after the config says the gate is on.
 *
 * The admin panel imports it directly: generating a configuration needs the
 * same derivation the gate uses, and it must be the SAME code, or a PIN that
 * was generated would not verify.
 */

import { CONFIG_KEYS, slugify } from './access.js';
import { ITERATIONS, derive } from './pin-crypto.js';

const { SESSION_KEY, ACTIVE_USER_KEY } = CONFIG_KEYS;
const LOCK_KEY = 'edmglab.access.lock';

/* ── Crypto ──────────────────────────────────────────────────
   Moved to js/lib/pin-crypto.js when the account screens needed the same
   derivation: this file imports them, so keeping the crypto here would have
   made an import cycle. Re-exported so admin.js and access-live.js, which
   have always imported them from here, keep working untouched. New code
   should import from pin-crypto.js directly. */
export { ITERATIONS, randomSalt, derive, credentialFor } from './pin-crypto.js';

/* ── Lockout ─────────────────────────────────────────────────
   Slows a person typing guesses. It does NOT slow a script, which would
   read the config file and test all 10,000 PINs offline without ever
   touching this code. Presented as a speed bump, never as protection.  */

const LOCK_STEPS = [0, 0, 0, 5, 15, 60, 300];   // seconds, by failure count

function getLock() {
  try { return JSON.parse(localStorage.getItem(LOCK_KEY) || '{"fails":0,"until":0}'); }
  catch { return { fails: 0, until: 0 }; }
}
function setLock(v) {
  try { localStorage.setItem(LOCK_KEY, JSON.stringify(v)); } catch { /* ignore */ }
}
function clearLock() {
  try { localStorage.removeItem(LOCK_KEY); } catch { /* ignore */ }
}
function lockRemaining() {
  const l = getLock();
  return Math.max(0, Math.ceil((l.until - Date.now()) / 1000));
}

/* ── Session ─────────────────────────────────────────────── */

function rememberSession(userSlug, persist) {
  const payload = JSON.stringify({ user: userSlug, at: Date.now() });
  try {
    sessionStorage.setItem(SESSION_KEY, payload);
    if (persist) localStorage.setItem(SESSION_KEY, payload);
    if (userSlug) localStorage.setItem(ACTIVE_USER_KEY, userSlug);
  } catch { /* storage blocked — the gate simply reappears next time */ }
}

/* ── Accounts mode: what this browser remembers about the person ──
   The NAME, so a returning student types four digits and nothing else; the
   slug and role, so the app can keep their progress separate and greet them;
   and the session token from the endpoint, which is what lets a later request
   such as changePin prove it came from a sign-in.

   NOT the email address — the gate never asks for one and has no use for one,
   so there is no reason for a shared lab machine to hold everybody's. NOT the
   PIN, and not the derivation of it. Nothing here would let anyone sign in as
   this person elsewhere, which is the test any of it has to pass before being
   written to a shared machine's localStorage. */
const { ACCOUNT_KEY } = CONFIG_KEYS;

export function readAccount() {
  try { return JSON.parse(localStorage.getItem(ACCOUNT_KEY) || 'null'); }
  catch { return null; }
}

function rememberAccount(name, res) {
  try {
    localStorage.setItem(ACCOUNT_KEY, JSON.stringify({
      name: res.label || name, slug: res.user || '',
      role: res.role || 'member', token: res.token || '', at: Date.now()
    }));
  } catch { /* storage blocked — everything still works, they just retype it */ }
}

/** Remember the name alone, before a sign-in — so somebody who has just
 *  registered or reset a PIN comes back to a screen that already knows them. */
function rememberName(name) {
  const a = readAccount() || {};
  try { localStorage.setItem(ACCOUNT_KEY, JSON.stringify({ ...a, name })); }
  catch { /* ignore */ }
}

function lastName() {
  return readAccount()?.name || '';
}

export function forgetAccount() {
  try { localStorage.removeItem(ACCOUNT_KEY); } catch { /* ignore */ }
}

function readSession(cfg) {
  try {
    const raw = sessionStorage.getItem(SESSION_KEY) || localStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const s = JSON.parse(raw);
    const days = Number(cfg.rememberDays ?? 14);
    if (days > 0 && Date.now() - s.at > days * 86400000) return null;
    return s;
  } catch { return null; }
}

/* ── Verification ────────────────────────────────────────── */

/**
 * Test a PIN against the config.
 * @returns {Promise<{ok:boolean, user:?string, label:?string}>}
 */
export async function verify(pin, cfg) {
  // Per-user PINs: whichever entry matches identifies the person.
  if (cfg.mode === 'users' && Array.isArray(cfg.users)) {
    for (const u of cfg.users) {
      if (!u.salt || !u.hash) continue;
      /* A suspended person is skipped rather than filtered out earlier, so the
         derivation still runs for them and a suspended PIN takes exactly as
         long to reject as a wrong one. Filtering the list first would make
         "suspended" measurably faster than "wrong", which tells the person at
         the keyboard that their PIN was right — the one thing suspending them
         was meant to stop. */
      const got = await derive(pin, u.salt, u.iterations || ITERATIONS);
      if (got === u.hash && u.enabled !== false) {
        return {
          ok: true, user: u.slug || slugify(u.name), label: u.name,
          role: u.role === 'admin' ? 'admin' : 'member'
        };
      }
    }
    return { ok: false, user: null, label: null, role: null };
  }

  // Single shared PIN.
  if (cfg.pin?.salt && cfg.pin?.hash) {
    const got = await derive(pin, cfg.pin.salt, cfg.pin.iterations || ITERATIONS);
    if (got === cfg.pin.hash) return { ok: true, user: null, label: null };
  }
  return { ok: false, user: null, label: null };
}

/* ── The gate ────────────────────────────────────────────── */

/**
 * Everything that happens once the gate is known to be ON.
 * Split out of access.js so that the 12 KB of crypto, lockout and gate UI is
 * not on the boot path of every visit to a site whose gate is off by default
 * — which is every visit, unless the group has turned it on.
 *
 * @returns {Promise<{gated:boolean, user:?string, label:?string}>}
 */
export async function runGate(cfg) {
  const existing = readSession(cfg);
  if (existing) return { gated: true, user: existing.user || null, label: null };
  await loadGateStyles();
  const result = await showGate(cfg);
  return { gated: true, ...result };
}

/**
 * The gate's stylesheet, fetched here rather than shipped inside style.css.
 *
 * style.css is downloaded on every visit and is the largest single item in the
 * §I.1 shell budget; the gate ships OFF, so those rules styled nothing at all
 * for almost everybody. Splitting them out is the same move that took this
 * file off the boot path, and the same move that keeps account-forms.js off
 * it. The budget has now broken five times and every one was this shape.
 *
 * Awaited before the card is appended, so nobody sees an unstyled form — but
 * resolved on error and after two seconds regardless, because a gate that
 * never appears because a stylesheet 404'd would be far worse than an ugly one.
 */
function loadGateStyles() {
  const href = new URL('../../css/gate.css', import.meta.url).href;
  if (document.querySelector(`link[data-gate-css]`)) return Promise.resolve();
  return new Promise((resolve) => {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = href;
    link.setAttribute('data-gate-css', '');
    link.addEventListener('load', () => resolve(), { once: true });
    link.addEventListener('error', () => resolve(), { once: true });
    document.head.appendChild(link);
    setTimeout(resolve, 2000);
  });
}

function showGate(cfg) {
  return new Promise((resolve) => {
    /* ACCOUNTS MODE — the third way this gate can work, and the only one with
       a server behind it.

         'shared'   one PIN for the group, hash published, checked here.
         'users'    a PIN per person, hashes published, checked here.
         'accounts' a PIN per person, NO hash published, checked at the
                    endpoint. People can ask to join and reset a forgotten PIN
                    themselves; an admin approves.

       The first two are unchanged and must stay that way — a group that is
       happily using a shared PIN should see no difference. */
    const accounts = cfg.mode === 'accounts' && !!cfg._endpoint;

    const root = document.createElement('div');
    root.className = 'gate';
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-modal', 'true');
    root.setAttribute('aria-label', accounts ? 'Sign in to EDMGLAB' : 'Enter access PIN');

    /* ── HOW LITTLE THIS SCREEN ASKS FOR ──

       Signing in is by NAME. An email is collected once, when somebody
       registers, because an approval and a reset code have to be delivered
       somewhere — but typing an address into a phone to open a lab tool is
       friction with nothing behind it, so the gate never asks for one.

       And after the first sign-in on a device it does not ask for the name
       either: the name is shown back as text with a "Not you?" beside it, and
       the only thing left to do is four digits. A returning student sees the
       same screen the old shared-PIN gate showed, which is the simplest this
       can be while still telling two people on one lab machine apart. */
    const knownName = () => (accounts ? lastName() : '');

    const cardInner = () => `
        <div class="gate-mark" aria-hidden="true"></div>
        <h1 class="gate-title">EDMGLAB</h1>
        ${cfg.message ? `<p class="gate-sub">${escape_(cfg.message)}</p>` : ''}

        ${accounts ? (knownName() ? `
        <p class="gate-who">
          <span class="gate-who-name">${escape_(knownName())}</span>
          <button type="button" class="gate-link" id="gate-notyou">Not you?</button>
        </p>` : `
        <div class="gate-field">
          <label class="gate-label" for="gate-name">Your name</label>
          <input class="gate-input" id="gate-name" type="text"
                 autocomplete="name" maxlength="80" placeholder="As the group knows you">
        </div>`) : ''}

        ${accounts ? '<p class="gate-label gate-pin-label" id="gate-pin-label">PIN</p>' : ''}
        <div class="gate-pin" id="gate-pin" role="group"
             ${accounts ? 'aria-labelledby="gate-pin-label"' : 'aria-label="Access PIN"'}>
          ${[0, 1, 2, 3].map((i) => `
            <input type="password" inputmode="numeric" pattern="[0-9]*" maxlength="1"
                   autocomplete="off" aria-label="PIN digit ${i + 1}" data-i="${i}">`).join('')}
        </div>

        <p class="gate-error" id="gate-error" role="alert" aria-live="assertive"></p>

        ${cfg.hint ? `<p class="gate-hint">Hint: ${escape_(cfg.hint)}</p>` : ''}

        <label class="gate-remember">
          <input type="checkbox" id="gate-remember" checked>
          <span>Stay signed in on this device</span>
        </label>

        <button type="button" class="btn btn-primary gate-submit" id="gate-go">${accounts ? 'Sign in' : 'Unlock'}</button>

        ${accounts ? `
        <div class="gate-links">
          ${cfg.selfRegister === false ? '' : '<button type="button" class="gate-link" id="gate-register">Create account</button>'}
          <button type="button" class="gate-link" id="gate-forgot">Forgot PIN</button>
        </div>` : ''}

        <!-- The "soft gate, not security" note used to sit here and was removed
             at the group's request. It was in the wrong place: a student typing
             a PIN cannot act on it, and the person who CAN — whoever decides
             what gets committed — sees it in full on #/admin, where it belongs.
             It is still stated at the top of js/lib/access.js, on the admin
             page, in data/access.json and in the architecture. Do not restore
             it here; do not remove it from those. -->`;

    root.innerHTML = `<div class="gate-card">${cardInner()}</div>`;

    document.body.appendChild(root);
    document.body.classList.add('gate-open');

    /* Re-wire after account-forms.js has handed the card back, so the sign-in
       screen behaves identically the second time somebody sees it. */
    function rebuild() {
      root.querySelector('.gate-card').innerHTML = cardInner();
      wire();
    }

    let inputs, errEl, goBtn, timer = null, busy = false;
    const nameEl = () => root.querySelector('#gate-name');
    /** Who is signing in: what has been typed, or what this device remembers. */
    const whoami = () => (nameEl() ? nameEl().value.trim() : knownName());

    /* Where the cursor goes. On a device that remembers somebody there is no
       name field at all, so it goes straight to the first PIN box. */
    const firstField = () => {
      const el = nameEl();
      return el && !el.value ? el : inputs[0];
    };

    wire();

    function wire() {
    inputs = Array.from(root.querySelectorAll('.gate-pin input'));
    errEl = root.querySelector('#gate-error');
    goBtn = root.querySelector('#gate-go');
    busy = false;

    const value = () => inputs.map((i) => i.value).join('');
    const clear = () => { inputs.forEach((i) => { i.value = ''; }); inputs[0].focus(); };

    inputs.forEach((inp, i) => {
      inp.addEventListener('input', () => {
        inp.value = inp.value.replace(/\D/g, '').slice(0, 1);
        if (inp.value && i < 3) inputs[i + 1].focus();
        if (value().length === 4) attempt();
      });
      inp.addEventListener('keydown', (e) => {
        if (e.key === 'Backspace' && !inp.value && i > 0) { inputs[i - 1].focus(); inputs[i - 1].value = ''; e.preventDefault(); }
        if (e.key === 'ArrowLeft' && i > 0) inputs[i - 1].focus();
        if (e.key === 'ArrowRight' && i < 3) inputs[i + 1].focus();
        if (e.key === 'Enter') attempt();
      });
      // Paste a whole PIN into any box
      inp.addEventListener('paste', (e) => {
        const txt = (e.clipboardData?.getData('text') || '').replace(/\D/g, '').slice(0, 4);
        if (!txt) return;
        e.preventDefault();
        txt.split('').forEach((c, k) => { if (inputs[k]) inputs[k].value = c; });
        inputs[Math.min(txt.length, 3)].focus();
        if (txt.length === 4) attempt();
      });
    });

    goBtn.addEventListener('click', attempt);

    /* ── Request access / Forgot PIN ──
       The screens are ~7 KB and matter to a person once, on the day they join.
       Imported here, inside the handler, so nobody else ever downloads them —
       the same rule that keeps this whole file off the boot path. */
    const openForm = (which) => async () => {
      const card = root.querySelector('.gate-card');
      const saved = card.innerHTML;
      card.innerHTML = '<p class="gate-sub" style="margin:2rem 0">Loading…</p>';
      let forms;
      try {
        forms = await import('./account-forms.js');
      } catch (e) {
        card.innerHTML = saved;
        wire();
        errEl = root.querySelector('#gate-error');
        errEl.textContent = 'Could not load that screen. Check your connection.';
        return;
      }
      /* The name is remembered BEFORE the card is rebuilt, so somebody who has
         just registered or reset a PIN returns to a screen that already knows
         them and only wants four digits. */
      const out = which === 'register'
        ? await forms.showRegister(card, { endpoint: cfg._endpoint, name: nameBeforeSwap })
        : await forms.showReset(card, { endpoint: cfg._endpoint, name: nameBeforeSwap });
      if (out.name) rememberName(out.name);

      /* A new account is signed in on the spot. The endpoint has already made
         it active and returned a session; finishing here is exactly what a
         correct PIN on the sign-in screen does, so the two paths cannot drift.
         "Stay signed in" is honoured as ticked — it is the default, and the
         register screen has no checkbox of its own to have changed it. */
      if (out.done === 'signed-in' && out.res) {
        const res = { ok: true, user: out.res.slug || null, label: out.res.name || out.name,
                      role: out.res.role || 'member', token: out.res.token || '' };
        clearLock();
        rememberSession(res.user, true);
        rememberAccount(out.name, res);
        cleanup();
        resolve({ user: res.user, label: res.label });
        return;
      }

      rebuild();
      if (out.done === 'reset') {
        // A fresh start: the old failure count is meaningless now.
        clearLock();
        errEl = root.querySelector('#gate-error');
        errEl.textContent = '';
        root.querySelector('.gate-card').insertAdjacentHTML('afterbegin',
          '<p class="gate-ok" role="status">PIN changed. Sign in with the new one.</p>');
      }
    };

    let nameBeforeSwap = '';
    const rememberBeforeSwap = () => { nameBeforeSwap = whoami(); };
    root.querySelector('#gate-register')?.addEventListener('click', () => { rememberBeforeSwap(); openForm('register')(); });
    root.querySelector('#gate-forgot')?.addEventListener('click', () => { rememberBeforeSwap(); openForm('forgot')(); });

    /* Somebody else's turn on a shared lab machine. Forgetting the name is the
       whole of it — nothing else about the previous person is held here. */
    root.querySelector('#gate-notyou')?.addEventListener('click', () => {
      forgetAccount();
      rebuild();
      nameEl()?.focus();
    });

    // Lockout countdown, if one is active from a previous burst of attempts.
    function tickLock() {
      const left = lockRemaining();
      if (left > 0) {
        goBtn.disabled = true;
        inputs.forEach((i) => { i.disabled = true; });
        errEl.textContent = `Too many attempts. Try again in ${left}s.`;
        timer = setTimeout(tickLock, 1000);
      } else {
        clearTimeout(timer);
        goBtn.disabled = false;
        inputs.forEach((i) => { i.disabled = false; });
        if (errEl.textContent.startsWith('Too many')) errEl.textContent = '';
        firstField().focus();
      }
    }
    tickLock();

    async function attempt() {
      if (busy || lockRemaining() > 0) return;
      const pin = value();
      const name = accounts ? whoami() : '';

      if (accounts && name.length < 2) {
        errEl.textContent = 'Enter your name as the group knows you.';
        nameEl()?.focus();
        return;
      }
      if (pin.length !== 4) { errEl.textContent = 'Enter all four digits.'; return; }

      busy = true;
      goBtn.disabled = true;
      goBtn.innerHTML = '<span class="spinner" style="width:14px;height:14px"></span> Checking…';
      errEl.textContent = '';

      let res;
      try {
        if (accounts) {
          /* Two round trips to the endpoint: one for this account's salt, one
             to check the derivation. The PIN itself does not travel; see
             js/lib/account-api.js. */
          const { signIn } = await import('./account-api.js');
          const out = await signIn(cfg._endpoint, name, pin);
          res = out.ok === true
            ? { ok: true, user: out.slug || null, label: out.name || null, role: out.role, token: out.token }
            : { ok: false, message: out.error, retryAfter: out.retryAfter || 0 };
        } else {
          res = await verify(pin, cfg);
        }
      } catch (e) {
        /* Two different failures land here and they are NOT the same thing.

           Without accounts: Web Crypto is missing (an insecure origin) and the
           gate cannot check anything. Fail OPEN and say why — locking people
           out of a public site over a broken speed bump is the wrong trade.

           With accounts: the endpoint could not be reached. Failing open there
           would mean an unreachable server silently admits everyone, which is
           worse than useless. Say so and let them try again. */
        busy = false;
        goBtn.disabled = false;
        goBtn.textContent = accounts ? 'Sign in' : 'Unlock';
        if (accounts) {
          errEl.textContent = e.message + ' Signing in for the first time needs a connection.';
          return;
        }
        console.error('[access] verification unavailable', e);
        cleanup();
        resolve({ user: null, label: null, error: e.message });
        return;
      }

      busy = false;
      goBtn.disabled = false;
      goBtn.textContent = accounts ? 'Sign in' : 'Unlock';

      if (res.ok) {
        clearLock();
        rememberSession(res.user, root.querySelector('#gate-remember').checked);
        if (accounts) rememberAccount(name, res);
        cleanup();
        resolve({ user: res.user, label: res.label });
        return;
      }

      /* The local lockout stays even in accounts mode, where the server keeps
         the real count. It is not the protection — clearing localStorage wipes
         it, which is exactly why the server has its own — it is the countdown
         the person can see. When the server states a wait, that one wins. */
      const l = getLock();
      l.fails = (l.fails || 0) + 1;
      const local = LOCK_STEPS[Math.min(l.fails, LOCK_STEPS.length - 1)];
      const wait = Math.max(local, Number(res.retryAfter) || 0);
      l.until = wait ? Date.now() + wait * 1000 : 0;
      setLock(l);

      root.querySelector('.gate-card').classList.add('shake');
      setTimeout(() => root.querySelector('.gate-card')?.classList.remove('shake'), 400);
      errEl.textContent = res.message || 'Incorrect PIN.';
      clear();
      if (wait) tickLock();
    }
    }

    function cleanup() {
      clearTimeout(timer);
      root.remove();
      document.body.classList.remove('gate-open');
    }

    setTimeout(() => firstField().focus(), 50);
  });
}

function escape_(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
