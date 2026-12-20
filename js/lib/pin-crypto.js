/**
 * EDMGLAB — PIN derivation, in one place
 *
 * WHY THIS IS ITS OWN FILE
 * These four functions used to live inside access-gate.js. Four modules now
 * need them — the gate itself, the admin panel, live access management, and
 * the account screens — and the gate imports two of those, so leaving the
 * crypto there would have made an import cycle: gate → account screens → gate.
 * Cycles resolve in ES modules, but they resolve by handing somebody a
 * half-initialised module, and the failure when they do not is silent and
 * unpleasant. A leaf module with no imports of its own cannot be part of one.
 *
 * ── THE PIN NEVER LEAVES THE BROWSER ──
 *
 * Everything above this layer sends { salt, hash, iterations } and never the
 * PIN. The Apps Script endpoint therefore has no PIN to log, no PIN to leak,
 * and no PIN to hand over if it were ever compelled to. That property is the
 * reason derivation happens here rather than on the server, and it must
 * survive any future change to how logging in works.
 *
 * ── AND WHAT IT DOES NOT BUY ──
 *
 * PBKDF2 makes a stolen hash slow to attack. It cannot make a four-digit
 * secret strong: 10,000 possibilities is 10,000 possibilities, and anyone
 * holding the salt and hash will get the PIN eventually. That is why 'accounts'
 * mode keeps the hash on the server and never publishes it, and why the older
 * file-based modes say plainly that they cannot. Choose a PIN you do not use
 * for a phone, a locker or a bank card.
 */

/** PBKDF2 work factor. Higher = slower to brute-force AND slower to log in.
 *  ~150k lands around 150–300 ms on a mid-range phone, which is acceptable
 *  for a once-per-session prompt. */
export const ITERATIONS = 150000;

function b64(bytes) { return btoa(String.fromCharCode(...new Uint8Array(bytes))); }
function unb64(s) { return Uint8Array.from(atob(s), (c) => c.charCodeAt(0)); }

export function randomSalt() {
  return b64(crypto.getRandomValues(new Uint8Array(16)));
}

/** Derive the stored value from a PIN. */
export async function derive(pin, saltB64, iterations = ITERATIONS) {
  if (!crypto?.subtle) throw new Error('Web Crypto unavailable — requires HTTPS or localhost.');
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(String(pin)), 'PBKDF2', false, ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: unb64(saltB64), iterations, hash: 'SHA-256' }, key, 256
  );
  return b64(bits);
}

/** A fresh credential for a new or changed PIN: random salt, derived here. */
export async function credentialFor(pin) {
  if (!/^\d{4}$/.test(String(pin))) throw new Error('A PIN must be exactly four digits.');
  const salt = randomSalt();
  return { salt, hash: await derive(String(pin), salt, ITERATIONS), iterations: ITERATIONS };
}
