/**
 * EDMGLAB — live access management
 *
 * Talks to the AccessControl.gs Web App so an admin can add or suspend a
 * person from #/admin without editing a file and pushing a commit. Loaded only
 * when data/access.json names an endpoint, so a group that has not deployed
 * the script never downloads this.
 *
 * ── THE ADMIN KEY IS NOT STORED, ANYWHERE, EVER ──
 *
 * It is read from the input at the moment of the request and passed straight
 * to fetch. It is not written to localStorage, not to sessionStorage, not to
 * a module-level variable that survives the call, and not into any log. A
 * static site cannot keep a secret — anything it stores is readable by anyone
 * with the same browser, and anything in its source is readable by everyone.
 * The key is safe only for as long as it exists nowhere but in the admin's
 * head and in Script Properties on Google's servers.
 *
 * That is why every action asks for it again. The friction is the feature.
 *
 * ── WHY THE PIN NEVER LEAVES THE BROWSER ──
 *
 * PBKDF2 runs here, on the admin's machine, and only { salt, hash, iterations }
 * is sent. The script never sees a PIN, so no PIN appears in a Google Cloud
 * log, in an execution transcript, or in the audit tab. The server could not
 * reveal a PIN if it were compelled to, because it was never told one.
 */

import { ITERATIONS, randomSalt, derive } from './access-gate.js';
import { slugify } from './access.js';
import { callScript, readScript } from './gs-post.js';

/* The request plumbing — the timeout, and the text/plain rule that Apps Script
   forces on every caller — used to live here as a private `post()`. It moved
   to js/lib/gs-post.js when account-api.js needed the identical twenty lines,
   because the copy that gets forgotten is always the one that matters. Read
   that file before changing anything about how these requests are made. */
const post = (endpoint, payload) => callScript(endpoint, payload);

/** Read the live list. No key needed — it holds no secrets. */
export async function fetchConfig(endpoint) {
  const body = await readScript(endpoint);
  return { config: body.config, updated: body.updated || null };
}

/** Derive a PIN into { salt, hash, iterations }. The PIN itself stops here. */
export async function credentialFor(pin) {
  if (!/^\d{4}$/.test(String(pin))) throw new Error('A PIN must be exactly four digits.');
  const salt = randomSalt();
  const hash = await derive(String(pin), salt, ITERATIONS);
  return { salt, hash, iterations: ITERATIONS };
}

export async function addPerson(endpoint, adminKey, { name, pin, role = 'member', by = '' }) {
  const clean = String(name || '').trim();
  if (!clean) throw new Error('Give the person a name.');
  return post(endpoint, {
    action: 'addUser', adminKey, by,
    name: clean, slug: slugify(clean), role,
    credential: await credentialFor(pin)
  });
}

export function removePerson(endpoint, adminKey, slug, by = '') {
  return post(endpoint, { action: 'removeUser', adminKey, slug, by });
}

export function setPersonEnabled(endpoint, adminKey, slug, enabled, by = '') {
  return post(endpoint, { action: 'setUserEnabled', adminKey, slug, enabled, by });
}

export function setGate(endpoint, adminKey, settings, by = '') {
  return post(endpoint, { action: 'setGate', adminKey, by, ...settings });
}

export async function setSharedPin(endpoint, adminKey, pin, by = '') {
  return post(endpoint, { action: 'setSharedPin', adminKey, by, pin: await credentialFor(pin) });
}

/** Push a whole configuration — used to move an existing data/access.json to
 *  the endpoint in one step, and to roll back from the audit tab. */
export function replaceAll(endpoint, adminKey, config, by = '') {
  return post(endpoint, { action: 'replaceAll', adminKey, by, config });
}
