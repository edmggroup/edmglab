/**
 * EDMGLAB — one way to call an Apps Script Web App
 *
 * WHY THIS FILE EXISTS
 * Two modules talk to Apps Script endpoints: access-live.js (admin changes)
 * and account-api.js (sign up, sign in, reset a PIN). Each had, or was about to have, its own copy of the same twenty
 * lines — and one of those copies would eventually be the one that did not
 * know about the text/plain rule below. Duplicated request plumbing is the
 * second-most common defect in this project after hand-maintained lists.
 *
 * ── `Content-Type: text/plain` IS DELIBERATE. DO NOT "FIX" IT. ──
 *
 * application/json makes the browser send a CORS preflight OPTIONS request
 * first. Apps Script Web Apps do not answer preflight, so the request fails in
 * the browser while the identical one succeeds from curl — which is exactly
 * the kind of bug that gets blamed on the script for an afternoon. text/plain
 * is a "simple request", needs no preflight, and the script parses the body
 * itself. This has cost this project an hour once already.
 */

/** Apps Script is slow to wake from cold — often several seconds on the first
 *  call of the day. Every caller here has a spinner on it, so waiting properly
 *  is better than failing fast and telling somebody the script is broken. */
export const DEFAULT_TIMEOUT_MS = 20000;

/**
 * POST an action and return the parsed body.
 *
 * @param {string} endpoint  the /exec URL
 * @param {object} payload   sent as JSON text
 * @param {object} [opts]
 * @param {number} [opts.timeout]
 * @param {boolean} [opts.raw]  When false (the default) a body with ok:false
 *   throws, which is right for admin actions where a refusal is exceptional.
 *   When true the body is returned as-is, which is right for account actions
 *   where "incorrect PIN" or "not approved yet" is an ordinary answer that
 *   the screen has to show, not an error to be caught and reworded.
 */
export async function callScript(endpoint, payload, { timeout = DEFAULT_TIMEOUT_MS, raw = false } = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeout);
  let res;
  try {
    res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(payload),
      redirect: 'follow',
      signal: ctl.signal
    });
  } catch (e) {
    throw new Error(e.name === 'AbortError'
      ? 'The script did not answer within 20 seconds. Apps Script is slow on its first call after a while — try once more.'
      : 'Could not reach the endpoint: ' + e.message);
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) throw new Error(`The script replied ${res.status}.`);
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    // A 200 carrying HTML is Apps Script's own error page, and it is the
    // symptom of exactly one mistake often enough to name it.
    throw new Error('The script did not return JSON. Check it is deployed with access set to "Anyone".');
  }
  if (!raw && body.ok !== true) throw new Error(body.error || 'The script reported a failure.');
  return body;
}

/** GET the endpoint. Used for the public config, which holds no secrets. */
export async function readScript(endpoint, { timeout = DEFAULT_TIMEOUT_MS } = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeout);
  try {
    const res = await fetch(endpoint, { cache: 'no-store', redirect: 'follow', signal: ctl.signal });
    if (!res.ok) throw new Error(`The script replied ${res.status}.`);
    const body = await res.json();
    if (body.ok !== true) throw new Error(body.error || 'The script reported a failure.');
    return body;
  } catch (e) {
    throw new Error(e.name === 'AbortError' ? 'The endpoint did not answer in time.' : e.message);
  } finally {
    clearTimeout(timer);
  }
}
