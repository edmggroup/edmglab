/**
 * EDMGLAB — the screens for joining, and for a forgotten PIN
 *
 * Loaded ONLY when somebody taps "Create account" or "Forgot PIN" on the
 * sign-in screen. That is the third time this project has had to move code off
 * a path everyone walks: the shell budget is 150 KB, so a module that matters
 * to a person once — on the day they join — must not be downloaded by everyone
 * else on every visit. access-gate.js imports this inside the click handler.
 *
 * ── WHY REGISTERING ASKS FOR AN EMAIL WHEN SIGNING IN DOES NOT ──
 *
 * Signing in is by name; the gate never asks for an address. But an approval
 * has to reach the person, and a forgotten PIN has to be resettable, and there
 * is nothing else to send either to. So the address is collected once, here,
 * and then never asked for again — Forgot PIN takes a name and sends the code
 * to the address on file, reporting it masked so somebody with three inboxes
 * knows which one to open.
 *
 * Each screen takes over the gate card and hands it back unchanged when the
 * person goes back. Nothing here renders its own overlay, and nothing here
 * defines a CSS class: the shared ones are in css/gate.css.
 */

import * as api from './account-api.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* `extra` is a class modifier, not a second class attribute: two class
   attributes on one element is silently legal HTML in which the first wins,
   and the reset-code field lost its monospace that way once already. */
const field = (id, label, attrs, note = '', extra = '') => `
  <div class="gate-field">
    <label class="gate-label" for="${id}">${esc(label)}</label>
    <input class="gate-input${extra ? ' ' + extra : ''}" id="${id}" ${attrs}>
    ${note ? `<p class="gate-note-sm">${note}</p>` : ''}
  </div>`;

const PIN_ATTRS = 'type="password" inputmode="numeric" pattern="[0-9]*" maxlength="4" autocomplete="off"';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/** Two fields side by side. The register and reset screens both have to fit a
 *  320px phone without scrolling, and a PIN and its confirmation are four
 *  characters each — a full-width row for each was half the overflow. */
const pinPair = (a, b, labelA, labelB) => `
  <div class="gate-row">
    ${field(a, labelA, PIN_ATTRS)}
    ${field(b, labelB, PIN_ATTRS)}
  </div>`;

/** Shared button-busy handling, so no screen forgets to re-enable on failure. */
async function withBusy(btn, label, fn) {
  const original = btn.textContent;
  btn.disabled = true;
  btn.innerHTML = `<span class="spinner" style="width:14px;height:14px"></span> ${esc(label)}`;
  try { return await fn(); }
  finally { btn.disabled = false; btn.textContent = original; }
}

/** Keep a PIN field to digits without fighting the browser's autofill. */
function digitsOnly(input) {
  input.addEventListener('input', () => {
    input.value = input.value.replace(/\D/g, '').slice(0, 4);
  });
}

function shake(card, el, msg) {
  el.textContent = msg;
  card.classList.add('shake');
  setTimeout(() => card.classList.remove('shake'), 400);
}

/* ══════════════════════════════════════════════════════════════════
   Create an account
   ══════════════════════════════════════════════════════════════════ */

/**
 * @param {HTMLElement} card   the .gate-card to take over
 * @param {{endpoint:string, name?:string}} opts
 * @returns {Promise<{done:'back'|'signed-in', name?:string, res?:object}>}
 */
export function showRegister(card, { endpoint, name: prefill = '' }) {
  return new Promise((resolve) => {
    card.innerHTML = `
      <h1 class="gate-title">Create your account</h1>
      <p class="gate-sub">You are signed in as soon as it is made.</p>

      ${/* The hint lives in the label rather than a note under the field: this
           screen has to fit a 320×568 phone, and every separate line costs
           the 28px that decides whether it scrolls. */ ''}
      ${field('reg-name', 'Your name — you sign in with it', `type="text" autocomplete="name" maxlength="80" value="${esc(prefill)}"`)}
      ${field('reg-email', 'Email', 'type="email" autocomplete="email" inputmode="email" maxlength="120"',
        'Only for resetting a forgotten PIN.')}
      ${pinPair('reg-pin', 'reg-pin2', 'Choose a PIN', 'Again')}

      <p class="gate-error" id="reg-error" role="alert" aria-live="assertive"></p>
      <button type="button" class="btn btn-primary gate-submit" id="reg-go">Create account</button>
      <p class="gate-note-sm">The admin is emailed when someone joins.</p>
      <div class="gate-links">
        <button type="button" class="gate-link" id="reg-back">Back to sign in</button>
      </div>`;

    const $ = (s) => card.querySelector(s);
    const err = $('#reg-error');
    digitsOnly($('#reg-pin'));
    digitsOnly($('#reg-pin2'));
    $('#reg-back').addEventListener('click', () => resolve({ done: 'back' }));
    $('#reg-name').focus();

    $('#reg-go').addEventListener('click', () => submit());
    card.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });

    async function submit() {
      const name = $('#reg-name').value.trim();
      const email = $('#reg-email').value.trim();
      const pin = $('#reg-pin').value;
      const pin2 = $('#reg-pin2').value;

      err.textContent = '';
      if (name.length < 2) return shake(card, err, 'Give your name as the group would write it.');
      if (!EMAIL_RE.test(email)) return shake(card, err, 'That does not look like an email address.');
      if (!/^\d{4}$/.test(pin)) return shake(card, err, 'The PIN must be exactly four digits.');
      if (pin !== pin2) return shake(card, err, 'The two PINs are not the same.');

      try {
        const res = await withBusy($('#reg-go'), 'Creating…',
          () => api.registerWithPin(endpoint, { name, email, pin }));
        if (res.ok !== true) return shake(card, err, res.error || 'The account could not be created.');
        /* Straight in. There is no "request sent" screen any more because
           there is no request: the endpoint has made an active account and
           handed back a session, and the gate finishes signing them in. Making
           somebody who has just chosen a PIN type it again would be ceremony
           with nothing behind it. */
        resolve({ done: 'signed-in', name: res.name || name, res });
      } catch (e) {
        shake(card, err, e.message);
      }
    }
  });
}

/* ══════════════════════════════════════════════════════════════════
   Forgotten PIN
   ══════════════════════════════════════════════════════════════════ */

/**
 * Two steps in one screen, because the person leaves to fetch the code and
 * must come back to something that still makes sense.
 *
 * @returns {Promise<{done:'back'|'reset', name?:string}>}
 */
export function showReset(card, { endpoint, name: prefill = '' }) {
  return new Promise((resolve) => {
    stepOne();

    function stepOne() {
      card.innerHTML = `
        <p class="gate-step">Step 1 of 2</p>
        <h1 class="gate-title">Forgotten PIN</h1>
        <p class="gate-sub">A one-time code goes to the address on your account.</p>

        ${field('rs-name', 'Your name', `type="text" autocomplete="name" maxlength="80" value="${esc(prefill)}"`)}

        <p class="gate-error" id="rs-error" role="alert" aria-live="assertive"></p>
        <button type="button" class="btn btn-primary gate-submit" id="rs-send">Email me a code</button>
        <div class="gate-links">
          <button type="button" class="gate-link" id="rs-have">I have a code</button>
          <button type="button" class="gate-link" id="rs-back">Back to sign in</button>
        </div>`;

      const $ = (s) => card.querySelector(s);
      const err = $('#rs-error');
      $('#rs-back').addEventListener('click', () => resolve({ done: 'back' }));
      $('#rs-have').addEventListener('click', () => stepTwo($('#rs-name').value.trim()));
      $('#rs-name').focus();
      $('#rs-send').addEventListener('click', send);
      card.addEventListener('keydown', (e) => { if (e.key === 'Enter') send(); });

      async function send() {
        const name = $('#rs-name').value.trim();
        err.textContent = '';
        if (name.length < 2) return shake(card, err, 'Enter your name as the group knows you.');
        try {
          const res = await withBusy($('#rs-send'), 'Sending…', () => api.requestReset(endpoint, name));
          if (res.ok !== true) return shake(card, err, res.error || 'The code could not be sent.');
          stepTwo(name, res.sentTo
            ? `Code sent to ${res.sentTo}. It works for 30 minutes — check spam.`
            : 'Code sent. It works for 30 minutes — check spam.');
        } catch (e) {
          shake(card, err, e.message);
        }
      }
    }

    function stepTwo(name, notice = '') {
      card.innerHTML = `
        <p class="gate-step">Step 2 of 2</p>
        <h1 class="gate-title">Choose a new PIN</h1>
        ${notice ? `<p class="gate-ok">${esc(notice)}</p>` : ''}

        ${field('rs2-name', 'Your name', `type="text" autocomplete="name" maxlength="80" value="${esc(name)}"`)}
        ${field('rs2-code', 'Code from the email', 'type="text" autocomplete="one-time-code" maxlength="12" placeholder="ABCD-2345"', '', 'code')}
        ${pinPair('rs2-pin', 'rs2-pin2', 'New PIN', 'Again')}

        <p class="gate-error" id="rs2-error" role="alert" aria-live="assertive"></p>
        <button type="button" class="btn btn-primary gate-submit" id="rs2-go">Set new PIN</button>
        <div class="gate-links">
          <button type="button" class="gate-link" id="rs2-again">Send another</button>
          <button type="button" class="gate-link" id="rs2-back">Back to sign in</button>
        </div>`;

      const $ = (s) => card.querySelector(s);
      const err = $('#rs2-error');
      digitsOnly($('#rs2-pin'));
      digitsOnly($('#rs2-pin2'));
      $('#rs2-back').addEventListener('click', () => resolve({ done: 'back' }));
      $('#rs2-again').addEventListener('click', () => stepOne());
      $('#rs2-code').focus();
      $('#rs2-go').addEventListener('click', submit);
      card.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });

      async function submit() {
        const who = $('#rs2-name').value.trim();
        const code = $('#rs2-code').value.trim();
        const pin = $('#rs2-pin').value;
        const pin2 = $('#rs2-pin2').value;

        err.textContent = '';
        if (who.length < 2) return shake(card, err, 'Enter your name as the group knows you.');
        if (code.replace(/[^A-Za-z0-9]/g, '').length < 6) return shake(card, err, 'Enter the whole code from the email.');
        if (!/^\d{4}$/.test(pin)) return shake(card, err, 'The PIN must be exactly four digits.');
        if (pin !== pin2) return shake(card, err, 'The two PINs are not the same.');

        try {
          const res = await withBusy($('#rs2-go'), 'Saving…',
            () => api.completeReset(endpoint, { name: who, code, pin }));
          if (res.ok !== true) return shake(card, err, res.error || 'The PIN could not be changed.');
          resolve({ done: 'reset', name: who });
        } catch (e) {
          shake(card, err, e.message);
        }
      }
    }
  });
}
