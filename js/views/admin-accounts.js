/**
 * EDMGLAB — the people panel, for accounts mode
 *
 * Who has joined, and suspend, reinstate, remove or reset any of them. Sign-up
 * is automatic, so there is no approval queue; anything still pending predates
 * that change and keeps its Approve and Decline. Imported by admin.js
 * only when the group is in accounts mode; a group running a shared PIN never
 * downloads it.
 *
 * ── WHAT THIS PANEL DELIBERATELY CANNOT SHOW YOU ──
 *
 * Anybody's PIN, or anything from which one could be worked out. `listAccounts`
 * returns names, addresses, status and dates; the salt, the peppered hash and
 * any live reset code stay at the endpoint. That is not caution for its own
 * sake — the whole reason accounts mode exists is that a four-digit secret
 * cannot survive being published, and a panel that fetched the hashes "just to
 * display a lock icon" would put them straight back into a browser.
 *
 * If somebody has forgotten their PIN, the honest answer is **Reset**: it wipes
 * the credential and emails them a one-time code. You cannot look it up,
 * because nothing kept it.
 */

import { esc, callout } from '../ui.js';
import * as api from '../lib/account-api.js';

/** Status → how it should read, and which chip. One list, used everywhere. */
const STATUS = {
  pending:   ['waiting (from before sign-up was automatic)', 'chip-warn'],
  active:    ['active', 'chip-ok'],
  suspended: ['suspended', 'chip-warn'],
  denied:    ['declined', '']
};

export function mount(host, { endpoint, key, by }) {
  if (!host) return;
  let accounts = null;
  let loaded = false;

  host.innerHTML = `
    <div class="field-label" style="margin-bottom:.4rem">People and requests</div>
    <p class="xsmall muted" style="margin-top:0">
      The list lives at the endpoint, so reading it needs the admin key above.</p>
    <button type="button" class="btn btn-sm" id="ac-load">Load the list</button>
    <div id="ac-body" class="stack-sm" style="margin-top:.7rem"></div>
    <p class="xsmall muted" id="ac-status" role="status" aria-live="polite"></p>`;

  const body = host.querySelector('#ac-body');
  const status = host.querySelector('#ac-status');
  const say = (msg, bad = false) => {
    status.textContent = msg;
    status.style.color = bad ? 'var(--chip-warn-fg)' : '';
  };

  host.querySelector('#ac-load').addEventListener('click', load);

  async function load() {
    if (!key()) { say('Enter the admin key above first.', true); return; }
    say('Reading…');
    body.innerHTML = '<div class="loading-row"><span class="spinner"></span> Reading the account list…</div>';
    try {
      const res = await api.listAccounts(endpoint, key());
      if (res.ok !== true) throw new Error(res.error || 'The endpoint refused.');
      accounts = res.accounts || [];
      loaded = true;
      draw();
      say(`${accounts.length} account${accounts.length === 1 ? '' : 's'}.`);
    } catch (e) {
      body.innerHTML = callout(`<strong>Could not read the list.</strong> ${esc(e.message)}
        <br><br>If this says <em>Not authorised</em>, the admin key does not match — check for a trailing
        space when it was pasted. If it mentions a Sheet, this deployment is not bound to one: accounts are
        stored in a Sheet, so the script has to live in one.`, 'warn');
      say('', false);
    }
  }

  function draw() {
    if (!loaded) return;
    /* Sign-up is automatic, so there is no queue to work through. What an
       admin needs instead is to SEE who has joined lately — the same people
       the notice emails were about — with Suspend one click away. Anything
       still 'pending' predates the change and is shown on its own, with the
       Approve and Decline it was always going to need. */
    const RECENT_MS = 14 * 24 * 3600 * 1000;
    const joinedAt = (a) => Date.parse(a.requested || '') || 0;
    const pending = accounts.filter((a) => a.status === 'pending');
    const recent = accounts.filter((a) => a.status !== 'pending' && Date.now() - joinedAt(a) < RECENT_MS)
      .sort((x, y) => joinedAt(y) - joinedAt(x));
    const rest = accounts.filter((a) => a.status !== 'pending' && !recent.includes(a));

    body.innerHTML = `
      ${recent.length ? `
        <div class="field-label" style="margin-bottom:.3rem">
          Joined in the last two weeks (${recent.length})</div>
        <div class="stack-sm">${recent.map(row).join('')}</div>` : ''}

      ${pending.length ? `
        <div class="field-label" style="margin:.8rem 0 .3rem">
          ${pending.length} waiting from before sign-up became automatic</div>
        <div class="stack-sm">${pending.map(row).join('')}</div>` : ''}

      ${rest.length ? `
        <div class="field-label" style="margin:.8rem 0 .3rem">
          Everyone else (${rest.length})</div>
        <div class="stack-sm">${rest.map(row).join('')}</div>` : ''}

      ${accounts.length ? '' : '<p class="small muted">Nobody has signed up yet.</p>'}

      <p class="xsmall muted" style="border-top:1px solid var(--border);padding-top:.7rem;margin:.8rem 0 0">
        <strong>Reset</strong> wipes that person's PIN and emails them a one-time code to choose a new one.
        Nothing here can show you a PIN — none was ever stored, only a one-way derivation of one, and that
        stays at the endpoint.</p>`;

    body.querySelectorAll('[data-act]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const { act: action, email, label } = btn.dataset;
        // Two clicks for anything destructive, no confirm() — a browser modal
        // blocks the extension and is banned in this codebase.
        if (btn.dataset.arm === 'needed' && btn.dataset.armed !== 'yes') {
          btn.dataset.armed = 'yes';
          const was = btn.textContent;
          btn.textContent = 'Really?';
          setTimeout(() => { if (btn.isConnected) { btn.dataset.armed = ''; btn.textContent = was; } }, 4000);
          return;
        }
        run(action, email, label);
      });
    });
  }

  function row(a) {
    const [word, chip] = STATUS[a.status] || [a.status, ''];
    const when = a.requested && Date.now() - Date.parse(a.requested) < 14 * 24 * 3600 * 1000
      ? a.requested : (a.lastLogin || a.decided || a.requested);
    return `
      <div class="row lv-row" style="justify-content:space-between;align-items:flex-start;gap:.6rem">
        <div style="min-width:0">
          <strong>${esc(a.name || a.email)}</strong>
          <span class="chip ${chip}">${esc(word)}</span>
          ${a.role === 'admin' ? '<span class="chip">admin</span>' : ''}
          ${a.lockedFor > 0 ? `<span class="chip chip-warn">locked ${Math.ceil(a.lockedFor / 60)} min</span>` : ''}
          ${a.hasPin ? '' : '<span class="chip">no PIN set</span>'}
          <div class="xsmall muted" style="overflow-wrap:anywhere">
            ${esc(a.email)}${when ? ` · ${esc(dateOf(when))}` : ''}${
              a.fails ? ` · ${a.fails} failed attempt${a.fails === 1 ? '' : 's'}` : ''}
          </div>
          ${a.note ? `<div class="xsmall muted">Note: ${esc(a.note)}</div>` : ''}
        </div>
        <div class="row" style="gap:.4rem;flex-wrap:wrap;justify-content:flex-end">
          ${actionsFor(a)}
        </div>
      </div>`;
  }

  function actionsFor(a) {
    const b = (action, text, arm = false) =>
      `<button type="button" class="btn btn-sm" data-act="${action}" data-email="${esc(a.email)}"
               data-label="${esc(text)}"${arm ? ' data-arm="needed"' : ''}>${text}</button>`;
    if (a.status === 'pending') return b('approveAccount', 'Approve') + b('denyAccount', 'Decline', true);
    if (a.status === 'active') return b('forceReset', 'Reset PIN', true) + b('suspendAccount', 'Suspend', true);
    if (a.status === 'suspended') return b('reinstateAccount', 'Reinstate') + b('removeAccount', 'Remove', true);
    return b('reinstateAccount', 'Allow after all') + b('removeAccount', 'Remove', true);
  }

  async function run(action, email, label) {
    if (!key()) { say('Enter the admin key above first.', true); return; }
    const buttons = [...body.querySelectorAll('button')];
    buttons.forEach((x) => { x.disabled = true; });
    say(`${label}: ${email}…`);
    try {
      const res = await api.decideAccount(endpoint, key(), action, email, { by: by() });
      if (res.ok !== true) throw new Error(res.error || 'The endpoint refused.');
      if (res.accounts) accounts = res.accounts;
      draw();
      say(done(action, email));
    } catch (e) {
      buttons.forEach((x) => { x.disabled = false; });
      say(e.message, true);
    }
  }

  /** What actually happened, including the email that went out — an admin who
   *  does not know a message was sent will send a second one by hand. */
  function done(action, email) {
    switch (action) {
      case 'approveAccount':   return `Approved. ${email} has been emailed and can sign in now.`;
      case 'denyAccount':      return `Declined. ${email} has been told.`;
      case 'suspendAccount':   return `Suspended. ${email} has been told; their PIN no longer signs them in.`;
      case 'reinstateAccount': return `Active again. ${email} has been emailed; their old PIN still works.`;
      case 'removeAccount':    return `Removed. No email was sent.`;
      case 'forceReset':       return `PIN wiped. ${email} has been emailed a code, good for 30 minutes.`;
      default:                 return 'Done.';
    }
  }
}

function dateOf(iso) {
  try { return new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }); }
  catch { return String(iso); }
}
