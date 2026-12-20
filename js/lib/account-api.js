/**
 * EDMGLAB — talking to the accounts endpoint
 *
 * The transport half of accounts mode. Every function here is a thin wrapper
 * over one action in docs/apps-script/Accounts.gs; the screens that call them
 * live in js/lib/account-forms.js and js/lib/access-gate.js.
 *
 * ── WHY `raw: true` ON EVERY CALL ──
 *
 * The admin plumbing in access-live.js treats `ok: false` as an exception,
 * which is right there: an admin action that is refused has gone wrong. Here
 * it is the opposite. "Incorrect PIN", "that name is already taken", "that
 * code has expired" are ordinary answers a person needs to read,
 * and turning each one into a thrown Error would mean catching it two lines
 * later to get the message back out. So these return the body and the caller
 * checks `.ok`. Only a genuine transport failure throws.
 *
 * ── WHAT CROSSES THE NETWORK ──
 *
 * A salt, a PBKDF2 derivation, an email address, and a one-time reset code.
 * Never a PIN. `credentialFor` runs on this machine; see js/lib/pin-crypto.js.
 */

import { callScript } from './gs-post.js';
import { derive, credentialFor } from './pin-crypto.js';

const opts = { raw: true };

/** Create an account. It is ACTIVE at once — there is no approval step — and
 *  the reply carries a session, so the gate signs the person straight in. The
 *  group admin is emailed a notice with a Suspend link, after the fact. */
export function register(endpoint, { name, email, credential }) {
  return callScript(endpoint, { action: 'register', name, email, credential }, opts);
}

/** Ask to join, deriving the credential here. */
export async function registerWithPin(endpoint, { name, email, pin }) {
  return register(endpoint, { name, email, credential: await credentialFor(pin) });
}

/**
 * Sign in. Two round trips, and the split is the whole point:
 *
 *   1. `loginStart` returns the salt for THIS account and nothing else. No
 *      hash, no other account, no list. The old modes had to publish every
 *      salt and hash to every visitor because the browser did the checking;
 *      here it does not.
 *   2. The derivation is computed on this machine and sent. The server
 *      compares it against a peppered copy the browser is never shown, counts
 *      failures, and locks out — server-side, where clearing localStorage
 *      cannot reset the count.
 *
 * ── BY NAME, NOT BY EMAIL ──
 *
 * The gate asks for a name. An email is still collected once, at registration,
 * because it is the only thing a reset code can be delivered
 * to — but nobody should have to type an address into a phone to open a lab
 * tool, and after the first sign-in the name is remembered so it is only ever
 * four digits. The endpoint refuses two accounts whose names match, which is
 * what makes a name a usable identifier at all.
 *
 * The cost, which the sign-in screen states rather than hides: this needs the
 * network. A device that is already remembered stays signed in offline; a
 * first sign-in offline is not possible, and cannot be.
 */
export async function signIn(endpoint, name, pin) {
  const start = await callScript(endpoint, { action: 'loginStart', name }, opts);
  if (start.ok !== true) return start;

  const hash = await derive(String(pin), start.salt, start.iterations || 150000);
  const out = await callScript(endpoint, { action: 'login', name, hash }, opts);
  // Carry back the spelling the endpoint holds, so the remembered name is the
  // one the group uses rather than whatever was typed this time.
  if (out.ok === true && !out.name && start.name) out.name = start.name;
  return out;
}

/** Email a one-time code to the address on file. The reply says which address,
 *  masked — somebody who signed in by name never typed one. */
export function requestReset(endpoint, name) {
  return callScript(endpoint, { action: 'requestReset', name }, opts);
}

/** Redeem the code and set a new PIN. */
export async function completeReset(endpoint, { name, code, pin }) {
  return callScript(endpoint, {
    action: 'completeReset', name, code, credential: await credentialFor(pin)
  }, opts);
}

/** Change a PIN from inside the app. The old PIN is required, so a borrowed
 *  unlocked laptop cannot be used to lock its owner out. */
export async function changePin(endpoint, { name, token, oldPin, newPin, salt, iterations }) {
  const oldHash = await derive(String(oldPin), salt, iterations || 150000);
  return callScript(endpoint, {
    action: 'changePin', name, token, oldHash, credential: await credentialFor(newPin)
  }, opts);
}

/* ── Admin ───────────────────────────────────────────────────
   The key is passed straight through from the input that collected it and is
   never stored — same rule as access-live.js, for the same reason: a static
   site cannot keep a secret, so the key is safe only while it exists nowhere
   but in the admin's head and in Script Properties.                        */

export function listAccounts(endpoint, adminKey) {
  return callScript(endpoint, { action: 'listAccounts', adminKey }, opts);
}

export function decideAccount(endpoint, adminKey, action, email, { by = '', note = '' } = {}) {
  const allowed = ['approveAccount', 'denyAccount', 'suspendAccount', 'reinstateAccount',
                   'removeAccount', 'forceReset'];
  if (!allowed.includes(action)) throw new Error('Unknown admin account action: ' + action);
  return callScript(endpoint, { action, adminKey, email, by, note }, opts);
}

export function setAccountRole(endpoint, adminKey, email, role, by = '') {
  return callScript(endpoint, { action: 'setAccountRole', adminKey, email, role, by }, opts);
}
