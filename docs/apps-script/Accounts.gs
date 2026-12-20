/**
 * EDMGLAB — accounts: automatic sign-up, login by name, PIN reset,
 *           and an email to the admin whenever somebody joins
 * Google Apps Script. Add this as a SECOND FILE in the SAME project as
 * AccessControl.gs — not as a separate deployment.
 *
 * ══════════════════════════════════════════════════════════════════════
 * WHY ONE PROJECT AND NOT TWO
 * ══════════════════════════════════════════════════════════════════════
 * An Apps Script project has exactly one doGet and one doPost, shared by
 * every file in it. AccessControl.gs owns those entry points and hands
 * account actions here. That is deliberate: a second deployment would mean a
 * second copy of "who is in this group", and two lists that can disagree is
 * the single defect this project has hit most often. There is one list, in
 * one Sheet, behind one URL.
 *
 * ══════════════════════════════════════════════════════════════════════
 * WHAT CHANGES, AND WHAT DOES NOT
 * ══════════════════════════════════════════════════════════════════════
 *
 * WHAT CHANGES — the PIN hash stops being public.
 *
 *   In the older modes ('shared' and 'users') the config the browser
 *   downloads contains every salt and hash, because the browser has to do
 *   the checking itself. A four-digit PIN is 10,000 possibilities: given the
 *   salt and hash, a laptop recovers the PIN in well under an hour whatever
 *   the iteration count. AccessControl.gs says so in its own header. That was
 *   an honest trade when nothing but the browser could check anything.
 *
 *   In 'accounts' mode there IS a server in the login path, so:
 *     · the browser is given ONLY the salt for the one account being tried;
 *     · it derives PBKDF2 locally and sends the derivation, so the PIN itself
 *       still never crosses the network and never lands in a Google log;
 *     · the stored value is HMAC-SHA256(derivation, SERVER_PEPPER), and the
 *       pepper lives in Script Properties, never in the Sheet. Someone who
 *       gets a copy of the Sheet cannot work backwards to anyone's PIN.
 *     · failed attempts are counted and locked out SERVER-side, which the
 *       browser-side lockout in access-gate.js could never really do.
 *
 * WHAT DOES NOT CHANGE — this still is not access control over the content.
 *
 *   EDMGLAB is a static site. Anyone with the URL can open data/formulas.json
 *   without ever meeting a login. Approving somebody puts them on the list and
 *   gives them a working PIN; it does not stop anybody else reading a file.
 *   The two-tier rule from the architecture is untouched: everything in the
 *   repository must be safe to be public. Do not let "we have logins now"
 *   become a reason to commit something that isn't.
 *
 * ══════════════════════════════════════════════════════════════════════
 * SCRIPT PROPERTIES THIS FILE NEEDS
 * ══════════════════════════════════════════════════════════════════════
 *   ADMIN_KEY        already required by AccessControl.gs
 *   SERVER_PEPPER    32+ random characters. Run makePepper() to generate one.
 *                    LOSING THIS LOGS EVERYONE OUT — every stored hash becomes
 *                    unverifiable and every account needs a PIN reset. It is
 *                    not recoverable from the Sheet, which is the point.
 *   ADMIN_EMAIL      who is told when somebody joins. Comma-separate for several.
 *   APP_URL          e.g. https://yourname.github.io/EDMGLAB/ — used in emails
 *   ALLOWED_DOMAINS  optional, comma-separated, e.g. "nitt.edu,iitm.ac.in".
 *                    Empty means any address may sign up. Now that sign-up
 *                    needs no approval, this is the ONLY filter on who can
 *                    create an account — set it to your institution's domain.
 *
 * Run accountsSelfTest() from the editor after setting them.
 */

/* ── Storage ─────────────────────────────────────────────── */

var ACCOUNTS_SHEET = 'Accounts';

/** Column order. Index = position in the row array. Changing this order
 *  silently corrupts every existing row, so it is written once, here, and
 *  every access goes through these constants rather than a literal number. */
var A_EMAIL = 0, A_NAME = 1, A_SLUG = 2, A_STATUS = 3, A_ROLE = 4,
    A_SALT = 5, A_HASH = 6, A_ITER = 7, A_REQUESTED = 8, A_DECIDED = 9,
    A_DECIDED_BY = 10, A_LAST_LOGIN = 11, A_FAILS = 12, A_LOCKED_UNTIL = 13,
    A_RESET_HASH = 14, A_RESET_EXPIRES = 15, A_RESET_FAILS = 16,
    A_TOKEN_HASH = 17, A_TOKEN_EXPIRES = 18, A_NOTE = 19;

var ACCOUNT_COLUMNS = [
  'Email', 'Name', 'Slug', 'Status', 'Role',
  'Salt', 'Hash (peppered)', 'Iterations', 'Requested', 'Decided',
  'Decided by', 'Last login', 'Fails', 'Locked until',
  'Reset hash', 'Reset expires', 'Reset fails',
  'Action token', 'Token expires', 'Note'
];

var MAX_ACCOUNTS = 500;

/** Consecutive-failure lockout, in seconds, indexed by failure count.
 *  Unlike the browser-side version in access-gate.js, this one cannot be
 *  bypassed by clearing localStorage, because the count is not in the
 *  browser. */
var LOGIN_LOCK_STEPS = [0, 0, 0, 30, 120, 600, 3600];

var RESET_TTL_MS = 30 * 60 * 1000;        // a reset code is good for 30 minutes
var RESET_MAX_TRIES = 5;                   // then it is dead and must be re-requested
var RESET_COOLDOWN_MS = 2 * 60 * 1000;     // no second code within two minutes
var SESSION_TTL_MS = 14 * 24 * 3600 * 1000;
var APPROVAL_TTL_MS = 14 * 24 * 3600 * 1000;   // how long the admin's Suspend link stays usable
var SIGNUPS_PER_HOUR = 30;

/** Unambiguous alphabet: no 0/O, no 1/I/L. A code read off a phone screen and
 *  typed into a laptop should not fail because of a font. */
var CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';

/* ══════════════════════════════════════════════════════════════════
   Dispatch — called from AccessControl.gs
   ══════════════════════════════════════════════════════════════════ */

/** Actions anyone may call. These are how a person who is NOT yet in the
 *  group asks to be, and how somebody who has forgotten their PIN gets back
 *  in — so requiring the admin key here would defeat the purpose. Each one
 *  is rate-limited and validated instead. */
function isPublicAccountAction(action) {
  return action === 'register' || action === 'loginStart' || action === 'login' ||
         action === 'requestReset' || action === 'completeReset' || action === 'changePin';
}

/** Actions that decide who is in the group. Admin key required, checked by
 *  AccessControl.gs before this is reached. */
function isAdminAccountAction(action) {
  return action === 'listAccounts' || action === 'approveAccount' ||
         action === 'denyAccount' || action === 'suspendAccount' ||
         action === 'reinstateAccount' || action === 'removeAccount' ||
         action === 'forceReset' || action === 'setAccountRole';
}

function handlePublicAccount(action, body) {
  switch (action) {
    case 'register':      return acctRegister(body);
    case 'loginStart':    return acctLoginStart(body);
    case 'login':         return acctLogin(body);
    case 'requestReset':  return acctRequestReset(body);
    case 'completeReset': return acctCompleteReset(body);
    case 'changePin':     return acctChangePin(body);
  }
  throw new Error('Unknown account action: ' + action);
}

function handleAdminAccount(action, body) {
  switch (action) {
    case 'listAccounts':      return { ok: true, accounts: acctList() };
    case 'approveAccount':    return acctDecide(body.email, 'active',    body.by, body.note);
    case 'denyAccount':       return acctDecide(body.email, 'denied',    body.by, body.note);
    case 'suspendAccount':    return acctDecide(body.email, 'suspended', body.by, body.note);
    case 'reinstateAccount':  return acctDecide(body.email, 'active',    body.by, body.note);
    case 'removeAccount':     return acctRemove(body.email, body.by);
    case 'forceReset':        return acctForceReset(body.email, body.by);
    case 'setAccountRole':    return acctSetRole(body.email, body.role, body.by);
  }
  throw new Error('Unknown account action: ' + action);
}

/* ══════════════════════════════════════════════════════════════════
   Register
   ══════════════════════════════════════════════════════════════════ */

/**
 * Someone asks to join. The PIN never arrives here: the browser has already
 * derived PBKDF2(pin, salt) and sends salt + derivation, exactly as the admin
 * panel has always done for a manually added user.
 *
 * The account is created straight away with status 'pending', so the PIN they
 * chose is the PIN that works the moment you approve them — no invite code, no
 * second visit, nothing for them to lose.
 */
function acctRegister(body) {
  var email = requireEmail(body.email);
  var name  = requireText(body.name, 'name', 80);
  var cred  = requireCredential(body.credential);

  var domains = listProp('ALLOWED_DOMAINS');
  if (domains.length) {
    var dom = email.split('@')[1];
    var okDomain = false;
    for (var i = 0; i < domains.length; i++) {
      if (dom === domains[i].toLowerCase()) okDomain = true;
    }
    if (!okDomain) {
      return { ok: false, error: 'Sign-up is open to ' + domains.join(', ') + ' addresses only. Ask the group admin if yours should be added.' };
    }
  }

  /* A brake on bursts. With approval gone, the only thing between a script
     and a full Sheet — and an exhausted daily email allowance, since every
     sign-up sends two messages — is this. Thirty an hour is far above what a
     research group ever does legitimately and far below what does damage. */
  var cache = CacheService.getScriptCache();
  var recent = Number(cache.get('signups-this-hour') || 0);
  if (recent >= SIGNUPS_PER_HOUR) {
    return { ok: false, error: 'Too many new accounts in the last hour. Try again later, or ask the group admin.' };
  }

  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var sh = accountsSheet();
    var rows = sh.getDataRange().getValues();
    if (rows.length - 1 >= MAX_ACCOUNTS) throw new Error('This group has reached its account limit.');

    var found = findRow(rows, email);
    if (found) {
      var st = String(found.row[A_STATUS] || '');
      if (st === 'pending')   return { ok: false, error: 'That address already has an account waiting from before sign-up became automatic. Ask the group admin.' };
      if (st === 'active')    return { ok: false, error: 'That address already has an account. Use Forgot PIN if you cannot get in.' };
      if (st === 'suspended') return { ok: false, error: 'That account is suspended. Ask the group admin.' };
      if (st === 'denied')    return { ok: false, error: 'That request was declined. Ask the group admin.' };
    }

    /* Two people cannot share a name, because a name is what signs you in.
       This is a rule, not an accident: the moment the gate stopped asking for
       an email, the name became the thing that has to identify exactly one
       person. Refused here rather than allowed and disambiguated later, which
       would mean asking every returning student which Krishna they are. */
    var clash = findByName(rows, name);
    if (clash) {
      return { ok: false, error: 'Somebody in this group is already registered under that name. ' +
        'Add an initial or your surname so the two of you can be told apart.' };
    }

    /* ACTIVE AT ONCE. Sign-up used to create a 'pending' row and wait for an
       admin; at the group's request it no longer does. The admin is TOLD, not
       ASKED — the email carries a one-tap Suspend link instead of Approve and
       Decline, so the decision moves from before somebody gets in to after.
       That costs nothing real: the content is public files either way, and the
       gate exists to keep people's progress apart on shared machines, which a
       pending queue never helped with. */
    var token = randomCode(24);
    var now = new Date().toISOString();
    var slug = uniqueSlug(rows, slugifyServer(name));

    var row = new Array(ACCOUNT_COLUMNS.length).fill('');
    row[A_EMAIL] = email;
    row[A_NAME] = name;
    row[A_SLUG] = slug;
    row[A_STATUS] = 'active';
    row[A_ROLE] = 'member';
    row[A_SALT] = cred.salt;
    row[A_HASH] = pepper(cred.hash);
    row[A_ITER] = cred.iterations;
    row[A_REQUESTED] = now;
    row[A_DECIDED] = now;
    row[A_DECIDED_BY] = 'self sign-up';
    row[A_LAST_LOGIN] = now;
    row[A_FAILS] = 0;
    row[A_TOKEN_HASH] = pepper(token);
    row[A_TOKEN_EXPIRES] = Date.now() + APPROVAL_TTL_MS;
    sh.appendRow(row);
    cache.put('signups-this-hour', String(recent + 1), 3600);

    mailAdminNewMember(name, email, token);
    /* Sent even though the person is looking at the app, for one reason: if
       somebody signs up with YOUR address, this is the only way you find out. */
    mailUser(email, 'EDMGLAB — your account is ready',
      '<p>Hello ' + esc(name) + ',</p>' +
      '<p>Your EDMGLAB account is set up and you are already signed in on the device you used.</p>' +
      '<p>Next time, sign in with <strong>your name</strong> — ' + esc(name) +
      ' — and the four-digit PIN you chose. The sign-in screen never asks for this address; it is only ' +
      'here so a forgotten PIN can be reset.</p>' +
      '<p><strong>If you did not create this account,</strong> somebody used your address. Tell the group ' +
      'admin and they can remove it.</p>' +
      footerNote());

    acctAudit('register', 'OK', email, 'self sign-up', name);
    return {
      ok: true, status: 'active',
      name: name, slug: slug, role: 'member',
      token: makeSessionToken(email),
      message: 'Account created. You are signed in.'
    };
  } finally {
    lock.releaseLock();
  }
}

/* ══════════════════════════════════════════════════════════════════
   Login
   ══════════════════════════════════════════════════════════════════ */

/**
 * Step 1 of 2: hand back the salt for this account so the browser can derive.
 *
 * A NOTE ON WHAT THIS LEAKS, because it was a deliberate choice.
 * This tells a caller whether an address has an account, and what state it is
 * in. The textbook move is to return an identical decoy for every address so
 * nobody can enumerate members. It is not the right trade here: this is a
 * research group whose membership is on its own website, so the "secret" being
 * protected is not one — and the cost is that a person waiting on approval, or
 * one who has been suspended, is told only "incorrect PIN" and has no idea
 * why. Being useful to the ten people who belong here beats being opaque to
 * a stranger who learns nothing worth having.
 */
function acctLoginStart(body) {
  var rows = accountsSheet().getDataRange().getValues();
  var found = resolveAccount(rows, body);
  if (!found) return { ok: false, error: noSuchAccount(body), code: 'no-account' };

  var st = String(found.row[A_STATUS] || '');
  if (st === 'pending')   return { ok: false, error: 'Your request has not been approved yet.', code: 'pending' };
  if (st === 'denied')    return { ok: false, error: 'That request was declined. Ask the group admin.', code: 'denied' };
  if (st === 'suspended') return { ok: false, error: 'That account is suspended. Ask the group admin.', code: 'suspended' };

  var left = lockRemainingMs(found.row);
  if (left > 0) {
    return { ok: false, code: 'locked', retryAfter: Math.ceil(left / 1000),
      error: 'Too many failed attempts. Try again in ' + describeWait(left) + '.' };
  }
  if (!found.row[A_SALT] || !found.row[A_HASH]) {
    return { ok: false, code: 'no-pin', error: 'This account has no PIN set. Use Forgot PIN to choose one.' };
  }
  /* The name as it is actually spelled, so the gate can show it back and
     remember it — somebody who typed "krishna kumar m" gets their own
     capitalisation on every later visit. */
  return {
    ok: true, name: String(found.row[A_NAME] || ''),
    salt: String(found.row[A_SALT]), iterations: Number(found.row[A_ITER]) || 150000
  };
}

/** Step 2 of 2: check the derivation. */
function acctLogin(body) {
  var supplied = requireText(body.hash, 'hash', 200);

  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var sh = accountsSheet();
    var rows = sh.getDataRange().getValues();
    var found = resolveAccount(rows, body);
    if (!found) { Utilities.sleep(300); return { ok: false, error: noSuchAccount(body) }; }
    var email = String(found.row[A_EMAIL] || '');

    var st = String(found.row[A_STATUS] || '');
    if (st !== 'active') { Utilities.sleep(300); return { ok: false, error: 'That account is not active.', code: st }; }

    var left = lockRemainingMs(found.row);
    if (left > 0) {
      return { ok: false, code: 'locked', retryAfter: Math.ceil(left / 1000),
        error: 'Too many failed attempts. Try again in ' + describeWait(left) + '.' };
    }

    /* A floor on every attempt, right or wrong. Without it, this endpoint is a
       10,000-guess oracle answering as fast as Google can serve it. */
    Utilities.sleep(300);

    if (!constantTimeEquals(pepper(supplied), String(found.row[A_HASH]))) {
      var fails = (Number(found.row[A_FAILS]) || 0) + 1;
      var wait = LOGIN_LOCK_STEPS[Math.min(fails, LOGIN_LOCK_STEPS.length - 1)];
      setCells(sh, found.index, [[A_FAILS, fails], [A_LOCKED_UNTIL, wait ? Date.now() + wait * 1000 : '']]);
      acctAudit('login', 'FAIL', email, '', 'consecutive failures: ' + fails);
      return { ok: false, error: 'Incorrect PIN.',
        retryAfter: wait || 0,
        remaining: Math.max(0, 3 - fails) };
    }

    setCells(sh, found.index, [[A_FAILS, 0], [A_LOCKED_UNTIL, ''], [A_LAST_LOGIN, new Date().toISOString()]]);
    acctAudit('login', 'OK', email, '', '');

    return {
      ok: true,
      name: String(found.row[A_NAME] || ''),
      slug: String(found.row[A_SLUG] || ''),
      role: String(found.row[A_ROLE] || 'member'),
      token: makeSessionToken(email)
    };
  } finally {
    lock.releaseLock();
  }
}

/* ══════════════════════════════════════════════════════════════════
   PIN reset
   ══════════════════════════════════════════════════════════════════ */

/**
 * Email a one-time code.
 *
 * Two limits, for two different reasons. The cooldown stops somebody
 * hammering a colleague's inbox. The quota check stops a burst of resets
 * silently eating the day's mail allowance — Apps Script gives a consumer
 * Gmail account 100 emails a day and simply throws once they are gone, which
 * would look to everyone else like the login had broken.
 */
function acctRequestReset(body) {
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var sh = accountsSheet();
    var rows = sh.getDataRange().getValues();
    var found = resolveAccount(rows, body);
    if (!found) return { ok: false, error: noSuchAccount(body) };
    var email = String(found.row[A_EMAIL] || '');

    var st = String(found.row[A_STATUS] || '');
    if (st === 'pending')   return { ok: false, error: 'Your request has not been approved yet, so there is nothing to reset.' };
    if (st === 'denied')    return { ok: false, error: 'That request was declined. Ask the group admin.' };
    if (st === 'suspended') return { ok: false, error: 'That account is suspended. Ask the group admin.' };

    var expires = Number(found.row[A_RESET_EXPIRES]) || 0;
    var issuedAt = expires - RESET_TTL_MS;
    if (expires > Date.now() && Date.now() - issuedAt < RESET_COOLDOWN_MS) {
      return { ok: false, error: 'A code was just sent. Check your inbox, including spam, before asking for another.' };
    }
    if (mailQuota() < 2) {
      return { ok: false, error: "The group's email allowance for today is used up. Ask the admin to reset your PIN directly." };
    }

    var code = formatCode(randomCode(8));
    setCells(sh, found.index, [
      [A_RESET_HASH, pepper(normaliseCode(code))],
      [A_RESET_EXPIRES, Date.now() + RESET_TTL_MS],
      [A_RESET_FAILS, 0]
    ]);

    mailUser(email, 'EDMGLAB — your PIN reset code',
      '<p>Hello ' + esc(String(found.row[A_NAME] || '')) + ',</p>' +
      '<p>Your one-time code is:</p>' +
      '<p style="font:700 26px/1.3 ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.12em;' +
      'padding:14px 18px;background:#f2f5f9;border-radius:10px;display:inline-block">' + esc(code) + '</p>' +
      '<p>It works for 30 minutes and can be used once. Enter it in EDMGLAB under ' +
      '<strong>Forgot PIN</strong>, then choose a new four-digit PIN.</p>' +
      '<p><strong>If you did not ask for this,</strong> you can ignore it — your current PIN still works and ' +
      'nobody can use this code without your inbox. Tell the group admin if it keeps happening.</p>' +
      footerNote());

    acctAudit('requestReset', 'OK', email, '', '');
    /* Which inbox to open. Somebody signing in by name has not typed an
       address and may have three; "we sent it somewhere" is not an answer. */
    return { ok: true, sentTo: maskEmail(email),
      message: 'Code sent to ' + maskEmail(email) + '. It works for 30 minutes.' };
  } finally {
    lock.releaseLock();
  }
}

/** Verify the code and store the new derivation. */
function acctCompleteReset(body) {
  var code  = normaliseCode(requireText(body.code, 'code', 40));
  var cred  = requireCredential(body.credential);

  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var sh = accountsSheet();
    var rows = sh.getDataRange().getValues();
    var found = resolveAccount(rows, body);
    if (!found) return { ok: false, error: noSuchAccount(body) };
    var email = String(found.row[A_EMAIL] || '');

    var expires = Number(found.row[A_RESET_EXPIRES]) || 0;
    if (!found.row[A_RESET_HASH] || expires < Date.now()) {
      return { ok: false, error: 'That code has expired. Ask for a new one.' };
    }
    var tries = Number(found.row[A_RESET_FAILS]) || 0;
    if (tries >= RESET_MAX_TRIES) {
      return { ok: false, error: 'That code has been tried too many times. Ask for a new one.' };
    }

    Utilities.sleep(300);
    if (!constantTimeEquals(pepper(code), String(found.row[A_RESET_HASH]))) {
      setCells(sh, found.index, [[A_RESET_FAILS, tries + 1]]);
      acctAudit('completeReset', 'FAIL', email, '', 'wrong code, attempt ' + (tries + 1));
      return { ok: false, error: 'That code is not right. ' + (RESET_MAX_TRIES - tries - 1) + ' tries left.' };
    }

    setCells(sh, found.index, [
      [A_SALT, cred.salt],
      [A_HASH, pepper(cred.hash)],
      [A_ITER, cred.iterations],
      [A_RESET_HASH, ''], [A_RESET_EXPIRES, ''], [A_RESET_FAILS, 0],
      [A_FAILS, 0], [A_LOCKED_UNTIL, '']
    ]);

    mailUser(email, 'EDMGLAB — your PIN was changed',
      '<p>Your EDMGLAB PIN was changed just now using a code sent to this address.</p>' +
      '<p><strong>If that was not you,</strong> tell the group admin immediately — somebody with access to ' +
      'this inbox can now sign in as you.</p>' +
      footerNote());

    acctAudit('completeReset', 'OK', email, '', '');
    return { ok: true, message: 'PIN changed. Sign in with the new one.' };
  } finally {
    lock.releaseLock();
  }
}

/** Change a PIN while signed in — old PIN required, no email round trip. */
function acctChangePin(body) {
  var oldHash = requireText(body.oldHash, 'current PIN', 200);
  var cred = requireCredential(body.credential);

  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var sh = accountsSheet();
    var rows = sh.getDataRange().getValues();
    var found = resolveAccount(rows, body);
    if (!found) return { ok: false, error: noSuchAccount(body) };
    var email = String(found.row[A_EMAIL] || '');

    /* Checked AFTER the row is resolved, because the token is bound to the
       address and the caller only knows a name. */
    if (!checkSessionToken(body.token, email)) return { ok: false, error: 'Please sign in again.' };

    Utilities.sleep(300);
    if (!constantTimeEquals(pepper(oldHash), String(found.row[A_HASH]))) {
      return { ok: false, error: 'That is not your current PIN.' };
    }
    setCells(sh, found.index, [
      [A_SALT, cred.salt], [A_HASH, pepper(cred.hash)], [A_ITER, cred.iterations],
      [A_FAILS, 0], [A_LOCKED_UNTIL, '']
    ]);
    mailUser(email, 'EDMGLAB — your PIN was changed',
      '<p>Your EDMGLAB PIN was changed just now from inside the app, using your old PIN.</p>' +
      '<p><strong>If that was not you,</strong> tell the group admin.</p>' + footerNote());
    acctAudit('changePin', 'OK', email, '', '');
    return { ok: true, message: 'PIN changed.' };
  } finally {
    lock.releaseLock();
  }
}

/* ══════════════════════════════════════════════════════════════════
   Admin
   ══════════════════════════════════════════════════════════════════ */

/** The list for the admin panel. Salts, hashes and reset codes are NOT in it:
 *  the admin has no use for them and the browser has no business holding them.
 *  This is the whole reason accounts mode exists. */
function acctList() {
  var rows = accountsSheet().getDataRange().getValues();
  var out = [];
  for (var i = 1; i < rows.length; i++) {
    var r = rows[i];
    if (!r[A_EMAIL]) continue;
    out.push({
      email: String(r[A_EMAIL]), name: String(r[A_NAME] || ''), slug: String(r[A_SLUG] || ''),
      status: String(r[A_STATUS] || ''), role: String(r[A_ROLE] || 'member'),
      requested: String(r[A_REQUESTED] || ''), decided: String(r[A_DECIDED] || ''),
      decidedBy: String(r[A_DECIDED_BY] || ''), lastLogin: String(r[A_LAST_LOGIN] || ''),
      fails: Number(r[A_FAILS]) || 0,
      lockedFor: Math.ceil(lockRemainingMs(r) / 1000),
      hasPin: !!(r[A_SALT] && r[A_HASH]),
      note: String(r[A_NOTE] || '')
    });
  }
  return out;
}

function acctDecide(emailRaw, status, by, note) {
  var email = requireEmail(emailRaw);
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var sh = accountsSheet();
    var rows = sh.getDataRange().getValues();
    var found = findRow(rows, email);
    if (!found) return { ok: false, error: 'No account for that address.' };

    var was = String(found.row[A_STATUS] || '');
    var cells = [
      [A_STATUS, status],
      [A_DECIDED, new Date().toISOString()],
      [A_DECIDED_BY, String(by || 'admin').slice(0, 80)]
    ];
    if (note != null) cells.push([A_NOTE, String(note).slice(0, 300)]);
    // Approving clears any lockout and burns the emailed approval link.
    if (status === 'active') cells.push([A_FAILS, 0], [A_LOCKED_UNTIL, ''], [A_TOKEN_HASH, ''], [A_TOKEN_EXPIRES, '']);
    setCells(sh, found.index, cells);

    mailDecision(email, String(found.row[A_NAME] || ''), was, status, note);
    acctAudit(status === 'active' ? 'approve' : status, 'OK', email, by, was + ' → ' + status);
    return { ok: true, status: status, accounts: acctList() };
  } finally {
    lock.releaseLock();
  }
}

function acctRemove(emailRaw, by) {
  var email = requireEmail(emailRaw);
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var sh = accountsSheet();
    var rows = sh.getDataRange().getValues();
    var found = findRow(rows, email);
    if (!found) return { ok: false, error: 'No account for that address.' };
    sh.deleteRow(found.index + 1);
    acctAudit('removeAccount', 'OK', email, by, '');
    return { ok: true, accounts: acctList() };
  } finally {
    lock.releaseLock();
  }
}

/** Wipe the credential and email a fresh code. For "I have left the lab and
 *  my old PIN is still in my phone" and for a PIN somebody has shared. */
function acctForceReset(emailRaw, by) {
  var email = requireEmail(emailRaw);
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var sh = accountsSheet();
    var rows = sh.getDataRange().getValues();
    var found = findRow(rows, email);
    if (!found) return { ok: false, error: 'No account for that address.' };
    if (mailQuota() < 2) return { ok: false, error: "The group's email allowance for today is used up. Try tomorrow." };

    var code = formatCode(randomCode(8));
    setCells(sh, found.index, [
      [A_SALT, ''], [A_HASH, ''],
      [A_RESET_HASH, pepper(normaliseCode(code))],
      [A_RESET_EXPIRES, Date.now() + RESET_TTL_MS],
      [A_RESET_FAILS, 0], [A_FAILS, 0], [A_LOCKED_UNTIL, '']
    ]);
    mailUser(email, 'EDMGLAB — your PIN was reset by the admin',
      '<p>Hello ' + esc(String(found.row[A_NAME] || '')) + ',</p>' +
      '<p>The group admin reset your EDMGLAB PIN. Your old one no longer works. ' +
      'Use this one-time code under <strong>Forgot PIN</strong> to choose a new one:</p>' +
      '<p style="font:700 26px/1.3 ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.12em;' +
      'padding:14px 18px;background:#f2f5f9;border-radius:10px;display:inline-block">' + esc(code) + '</p>' +
      '<p>It works for 30 minutes.</p>' + footerNote());
    acctAudit('forceReset', 'OK', email, by, '');
    return { ok: true, accounts: acctList() };
  } finally {
    lock.releaseLock();
  }
}

function acctSetRole(emailRaw, role, by) {
  var email = requireEmail(emailRaw);
  var r = role === 'admin' ? 'admin' : 'member';
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var sh = accountsSheet();
    var rows = sh.getDataRange().getValues();
    var found = findRow(rows, email);
    if (!found) return { ok: false, error: 'No account for that address.' };
    setCells(sh, found.index, [[A_ROLE, r]]);
    acctAudit('setAccountRole', 'OK', email, by, r);
    return { ok: true, accounts: acctList() };
  } finally {
    lock.releaseLock();
  }
}

/* ══════════════════════════════════════════════════════════════════
   Approve or decline from the email itself
   ══════════════════════════════════════════════════════════════════
   Called from doGet in AccessControl.gs when ?t= is present. A phone is where
   an admin actually reads mail, and asking them to find a laptop, open the
   admin panel and paste a 24-character key is how a request sits unanswered
   for three days. The link carries a random 24-character token, stored only as
   an HMAC, single-use, valid for two weeks.

   It grants exactly one decision on exactly one account, so a forwarded email
   cannot be turned into anything else — and the audit row records that the
   decision came from a link.                                              */

function handleApprovalLink(params) {
  var token = String(params.t || '');
  var a = String(params.a || '');
  /* 'suspend' is what new-member notices carry. 'approve' and 'deny' remain
     for any row left 'pending' from before sign-up became automatic. */
  var want = a === 'suspend' ? 'suspended' : (a === 'deny' ? 'denied' : 'active');
  if (!token) return approvalPage('Nothing to do', 'That link is incomplete.');

  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var sh = accountsSheet();
    var rows = sh.getDataRange().getValues();
    var hashed = pepper(token);
    for (var i = 1; i < rows.length; i++) {
      if (!rows[i][A_TOKEN_HASH]) continue;
      if (!constantTimeEquals(hashed, String(rows[i][A_TOKEN_HASH]))) continue;

      if ((Number(rows[i][A_TOKEN_EXPIRES]) || 0) < Date.now()) {
        return approvalPage('That link has expired',
          'Approval links last two weeks. Open the admin panel to decide on this request.');
      }
      var email = String(rows[i][A_EMAIL]);
      var name = String(rows[i][A_NAME] || email);
      var was = String(rows[i][A_STATUS] || '');
      var allowed = want === 'suspended' ? (was === 'active') : (was === 'pending');
      if (!allowed) {
        return approvalPage('Already decided',
          esc(name) + ' is already <strong>' + esc(was) + '</strong>. Nothing was changed.');
      }

      setCells(sh, i, [
        [A_STATUS, want],
        [A_DECIDED, new Date().toISOString()],
        [A_DECIDED_BY, 'email link'],
        [A_TOKEN_HASH, ''], [A_TOKEN_EXPIRES, '']
      ]);
      mailDecision(email, name, was, want, '');
      acctAudit(want === 'active' ? 'approve' : (want === 'denied' ? 'deny' : 'suspend'),
        'OK', email, 'email link', 'via emailed link');

      return approvalPage(
        want === 'active' ? 'Approved' : (want === 'denied' ? 'Declined' : 'Suspended'),
        want === 'active'   ? esc(name) + ' can now sign in with the PIN they chose. They have been emailed.'
        : want === 'denied' ? esc(name) + ' has been told the request was declined.'
        : esc(name) + '’s PIN no longer signs them in. They have been told. Reinstate them under ' +
          'Access Control if this was a mistake.');
    }
    return approvalPage('That link is no longer valid',
      'It has already been used, or the request was decided in the admin panel.');
  } finally {
    lock.releaseLock();
  }
}

function approvalPage(title, body) {
  return HtmlService.createHtmlOutput(
    '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<div style="font:16px/1.55 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;' +
    'max-width:34rem;margin:12vh auto;padding:0 1.25rem;color:#1a2230">' +
    '<p style="font:600 13px/1 system-ui;letter-spacing:.14em;color:#5b6b82;margin:0 0 .5rem">EDMGLAB</p>' +
    '<h1 style="font-size:1.6rem;margin:0 0 .75rem">' + title + '</h1>' +
    '<p style="margin:0;color:#3d4a5c">' + body + '</p></div>')
    .setTitle('EDMGLAB');
}

/* ══════════════════════════════════════════════════════════════════
   Email
   ══════════════════════════════════════════════════════════════════
   Every message goes out as the Google account that owns this deployment.
   That account's daily allowance is 100 messages on a consumer address and
   1500 on Workspace; mailQuota() is checked before anything that could be
   triggered repeatedly, so a burst degrades into a clear message rather than
   an exception nobody sees.                                              */

function mailQuota() {
  try { return MailApp.getRemainingDailyQuota(); } catch (e) { return 0; }
}

function mailUser(to, subject, html) {
  try {
    if (mailQuota() < 1) { acctAudit('email', 'SKIPPED', to, '', 'daily quota exhausted'); return; }
    MailApp.sendEmail({ to: to, subject: subject, htmlBody: wrapMail(html), name: 'EDMGLAB' });
  } catch (e) {
    // A message that cannot be sent must never undo a change that was made.
    acctAudit('email', 'ERROR', to, '', String(e && e.message || e));
  }
}

/** The admin is told about every new member — after the fact, with a way to
 *  undo it. A notice, not a request: the person is already in. */
function mailAdminNewMember(name, email, token) {
  var admins = listProp('ADMIN_EMAIL');
  if (!admins.length) { acctAudit('email', 'SKIPPED', email, '', 'ADMIN_EMAIL is not set'); return; }
  var base = ScriptApp.getService().getUrl();
  var suspend = base + '?a=suspend&t=' + encodeURIComponent(token);

  mailUser(admins.join(','), 'EDMGLAB — ' + name + ' has joined',
    '<p><strong>' + esc(name) + '</strong> &lt;' + esc(email) + '&gt; has just created an EDMGLAB account ' +
    'and is signed in.</p>' +
    '<p>Nothing for you to do if you know them. If you do not:</p>' +
    '<p>' + btn(suspend, 'Suspend this account', '#8a2f2f') + '</p>' +
    '<p style="color:#5b6b82;font-size:14px">The link works once and expires in two weeks. You can also ' +
    'suspend or remove people any time under <strong>Access Control</strong> in the app.</p>' +
    '<p style="color:#5b6b82;font-size:14px">Set <code>ALLOWED_DOMAINS</code> in Script Properties to ' +
    'limit sign-up to your institution. It is the only filter on who can create an account.</p>');
}

function mailDecision(email, name, was, status, note) {
  var url = PropertiesService.getScriptProperties().getProperty('APP_URL') || '';
  if (status === 'active' && was === 'pending') {
    mailUser(email, 'EDMGLAB — you have been approved',
      '<p>Hello ' + esc(name) + ',</p>' +
      '<p>You have been approved. Sign in with <strong>your name</strong> — ' + esc(name) + ' — and the ' +
      'four-digit PIN you chose when you asked. You will not need this email address again; ' +
      'it is only here so we could tell you, and so you can reset the PIN if you forget it.</p>' +
      (url ? '<p>' + btn(url, 'Open EDMGLAB', '#1f7a45') + '</p>' : '') +
      '<p>Forgotten it already? Use <strong>Forgot PIN</strong> on the sign-in screen.</p>' + footerNote());
  } else if (status === 'active') {
    mailUser(email, 'EDMGLAB — your account is active again',
      '<p>Hello ' + esc(name) + ',</p><p>Your EDMGLAB account has been reinstated. Your PIN is unchanged.</p>' +
      (url ? '<p>' + btn(url, 'Open EDMGLAB', '#1f7a45') + '</p>' : '') + footerNote());
  } else if (status === 'denied') {
    mailUser(email, 'EDMGLAB — your access request was declined',
      '<p>Hello ' + esc(name) + ',</p><p>The group admin declined your request to use EDMGLAB.</p>' +
      (note ? '<p>Reason given: ' + esc(note) + '</p>' : '') +
      '<p>If you think that is a mistake, reply to the person who runs the group rather than to this address.</p>' +
      footerNote());
  } else if (status === 'suspended') {
    mailUser(email, 'EDMGLAB — your account has been suspended',
      '<p>Hello ' + esc(name) + ',</p><p>Your EDMGLAB account has been suspended, so your PIN will not sign you in.</p>' +
      (note ? '<p>Reason given: ' + esc(note) + '</p>' : '') + footerNote());
  }
}

function btn(href, label, colour) {
  return '<a href="' + href + '" style="display:inline-block;padding:11px 20px;border-radius:8px;' +
    'background:' + colour + ';color:#fff;text-decoration:none;font-weight:600">' + label + '</a>';
}

function wrapMail(html) {
  return '<div style="font:16px/1.55 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#1a2230;' +
    'max-width:34rem">' +
    '<p style="font:600 12px/1 system-ui;letter-spacing:.14em;color:#5b6b82;margin:0 0 1rem">EDMGLAB</p>' +
    html + '</div>';
}

function footerNote() {
  return '<hr style="border:0;border-top:1px solid #dfe5ec;margin:1.5rem 0">' +
    '<p style="color:#5b6b82;font-size:13px;margin:0">Sent automatically by EDMGLAB. ' +
    'Signing in separates your saved progress from other people on a shared lab machine — ' +
    'it does not make the platform\'s content private, and nothing confidential should be put in it.</p>';
}

/* ══════════════════════════════════════════════════════════════════
   Helpers
   ══════════════════════════════════════════════════════════════════ */

function accountsSheet() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) throw new Error('This script must be bound to a Google Sheet to hold accounts. ' +
    'Open a Sheet, Extensions → Apps Script, and put these files there.');
  var sh = ss.getSheetByName(ACCOUNTS_SHEET);
  if (!sh) {
    sh = ss.insertSheet(ACCOUNTS_SHEET);
    sh.appendRow(ACCOUNT_COLUMNS);
    sh.setFrozenRows(1);
    sh.getRange(1, 1, 1, ACCOUNT_COLUMNS.length).setFontWeight('bold');
  }
  return sh;
}

/** Row lookup by email. Returns {index, row} with index as the 0-based
 *  position in the values array (so the Sheet row is index + 1). */
function findRow(rows, email) {
  for (var i = 1; i < rows.length; i++) {
    if (String(rows[i][A_EMAIL] || '').toLowerCase() === email) return { index: i, row: rows[i] };
  }
  return null;
}

/**
 * How a name is compared. Case, spacing and punctuation are all thrown away,
 * so "Krishna Kumar M", "krishna kumar m." and "KrishnaKumarM" are one person.
 *
 * Forgiving on purpose: this is what somebody types into a login box on a
 * phone, not a database key. The strictness lives in registration instead,
 * which refuses a second account whose name normalises to an existing one.
 */
function normName(s) {
  return String(s == null ? '' : s).toLowerCase().replace(/[^a-z0-9]/g, '');
}

function findByName(rows, name) {
  var want = normName(name);
  if (!want) return null;
  for (var i = 1; i < rows.length; i++) {
    if (normName(rows[i][A_NAME]) === want) return { index: i, row: rows[i] };
  }
  return null;
}

/**
 * Find the account a request is about.
 *
 * SIGNING IN IS BY NAME. The email is still collected at registration, and it
 * is still the only thing a reset code or an approval can be delivered to —
 * but nobody should have to type it to get into a lab tool on a phone. So a
 * name is what the gate asks for, and this is what turns it into a row.
 *
 * An email is still accepted, and must be: the admin panel addresses people
 * that way, and it is the one identifier that cannot collide.
 */
function resolveAccount(rows, body) {
  if (body && body.name) return findByName(rows, body.name);
  if (body && body.email) return findRow(rows, requireEmail(body.email));
  throw new Error('Give a name.');
}

function noSuchAccount(body) {
  return (body && body.name)
    ? 'No account in that name. Check the spelling, or ask for access.'
    : 'No account for that address.';
}

/** Enough of an address to recognise, not enough to be worth harvesting.
 *  Shown after a reset so somebody knows which inbox to open — a person with
 *  three addresses cannot otherwise tell where the code went. */
function maskEmail(addr) {
  var s = String(addr || '');
  var at = s.indexOf('@');
  if (at < 1) return '';
  return s.charAt(0) + '•••' + s.slice(at);
}

/** Write specific columns of one row. Cell-by-cell rather than a whole-row
 *  write, so a field this function does not know about is never blanked. */
function setCells(sh, rowIndex, pairs) {
  for (var i = 0; i < pairs.length; i++) {
    sh.getRange(rowIndex + 1, pairs[i][0] + 1).setValue(pairs[i][1]);
  }
}

function lockRemainingMs(row) {
  var until = Number(row[A_LOCKED_UNTIL]) || 0;
  return Math.max(0, until - Date.now());
}

function describeWait(ms) {
  var s = Math.ceil(ms / 1000);
  if (s < 90) return s + ' seconds';
  var m = Math.ceil(s / 60);
  return m + (m === 1 ? ' minute' : ' minutes');
}

/**
 * HMAC-SHA256 with the server pepper.
 *
 * The Sheet holds pepper(clientHash), never clientHash. The distinction
 * matters: a Sheet is shared, exported, and copied into someone's Drive; the
 * pepper is in Script Properties, which is not. Without it, the stored value
 * cannot be tested against a guessed PIN at all — which is what keeps a
 * four-digit secret meaningful once it is written down anywhere.
 */
function pepper(value) {
  var key = PropertiesService.getScriptProperties().getProperty('SERVER_PEPPER');
  if (!key || key.length < 24) {
    throw new Error('SERVER_PEPPER is missing or too short. Run makePepper() and set it in Script Properties.');
  }
  return Utilities.base64Encode(
    Utilities.computeHmacSha256Signature(String(value), key));
}

function constantTimeEquals(a, b) {
  a = String(a); b = String(b);
  var diff = a.length ^ b.length;
  for (var i = 0; i < Math.max(a.length, b.length); i++) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}

/** A signed statement that this address logged in, with an expiry. It is not
 *  a capability: it unlocks nothing on a static site. It exists so a later
 *  request such as changePin can prove it comes from a session rather than
 *  from anyone who knows an email address. */
function makeSessionToken(email) {
  var exp = Date.now() + SESSION_TTL_MS;
  return Utilities.base64EncodeWebSafe(email + '|' + exp + '|' + pepper(email + '|' + exp));
}

function checkSessionToken(token, email) {
  try {
    var parts = Utilities.newBlob(Utilities.base64DecodeWebSafe(String(token || ''))).getDataAsString().split('|');
    if (parts.length !== 3) return false;
    if (parts[0] !== email) return false;
    if (Number(parts[1]) < Date.now()) return false;
    return constantTimeEquals(pepper(parts[0] + '|' + parts[1]), parts[2]);
  } catch (e) { return false; }
}

/**
 * A random code from the unambiguous alphabet.
 *
 * NOT Math.random(). Apps Script's Math.random is not a cryptographic source,
 * and these codes are the one-time secret standing between an inbox and
 * somebody's account. The bytes come from two v4 UUIDs run through HMAC, which
 * is. Eight characters of a 31-symbol alphabet is about 40 bits — far beyond
 * guessing inside a thirty-minute window that allows five tries.
 */
function randomCode(n) {
  var bytes = Utilities.computeHmacSha256Signature(
    Utilities.getUuid() + Utilities.getUuid(), Utilities.getUuid());
  var out = '';
  for (var i = 0; i < n; i++) {
    // Signature bytes are signed (-128..127); & 0xff makes them 0..255.
    out += CODE_ALPHABET.charAt((bytes[i % bytes.length] & 0xff) % CODE_ALPHABET.length);
  }
  return out;
}

function formatCode(s) {
  return s.length > 4 ? s.slice(0, 4) + '-' + s.slice(4) : s;
}

function normaliseCode(s) {
  return String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function requireEmail(v) {
  var s = String(v == null ? '' : v).trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(s) || s.length > 120) throw new Error('That does not look like an email address.');
  return s;
}

function slugifyServer(s) {
  return String(s).toLowerCase().trim().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40) || 'member';
}

function uniqueSlug(rows, base) {
  var taken = {};
  for (var i = 1; i < rows.length; i++) taken[String(rows[i][A_SLUG] || '')] = true;
  if (!taken[base]) return base;
  for (var n = 2; n < 200; n++) { if (!taken[base + '_' + n]) return base + '_' + n; }
  return base + '_' + Date.now();
}

function listProp(name) {
  var raw = PropertiesService.getScriptProperties().getProperty(name) || '';
  return raw.split(',').map(function (s) { return s.trim(); }).filter(function (s) { return !!s; });
}

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}

/** Account events go to their own tab, not the config audit log: one is
 *  "who changed the gate", the other is "who signed in and when", and mixing
 *  them makes both harder to read. */
function acctAudit(action, result, subject, by, detail) {
  try {
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    if (!ss) return;
    var sh = ss.getSheetByName('Account log');
    if (!sh) {
      sh = ss.insertSheet('Account log');
      sh.appendRow(['When', 'Action', 'Result', 'Account', 'By', 'Detail']);
      sh.setFrozenRows(1);
    }
    sh.appendRow([new Date(), action, result, subject || '', by || '', detail || '']);
  } catch (e) { /* logging must never break an operation */ }
}

/* ══════════════════════════════════════════════════════════════════
   Run these from the editor
   ══════════════════════════════════════════════════════════════════ */

/** Generate a pepper. Copy the output into Script Properties as SERVER_PEPPER
 *  BEFORE anyone registers — changing it later invalidates every stored PIN. */
function makePepper() {
  var s = (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, '');
  Logger.log('SERVER_PEPPER = ' + s);
  Logger.log('Paste it into Project Settings → Script Properties. Do not commit it anywhere.');
  return s;
}

function accountsSelfTest() {
  var p = PropertiesService.getScriptProperties();
  var pep = p.getProperty('SERVER_PEPPER');
  Logger.log('SERVER_PEPPER: ' + (pep ? (pep.length >= 24 ? 'set, ' + pep.length + ' chars' : 'TOO SHORT (' + pep.length + ')') : 'NOT SET — run makePepper()'));
  Logger.log('ADMIN_EMAIL:   ' + (listProp('ADMIN_EMAIL').join(', ') || 'NOT SET — nobody will be told about new requests'));
  Logger.log('APP_URL:       ' + (p.getProperty('APP_URL') || 'not set — approval emails will have no link'));
  var dom = listProp('ALLOWED_DOMAINS');
  Logger.log('ALLOWED_DOMAINS: ' + (dom.length ? dom.join(', ')
    : 'NOT SET — anyone with the URL can create an account. Consider setting it to your institution\'s domain.'));
  Logger.log('Deployment URL: ' + (ScriptApp.getService().getUrl() || 'not deployed yet — approval links will not work'));
  Logger.log('Email quota left today: ' + mailQuota());
  try {
    var n = acctList().length;
    Logger.log('Accounts sheet: ready, ' + n + ' account' + (n === 1 ? '' : 's'));
  } catch (e) {
    Logger.log('Accounts sheet: ' + e.message);
  }
  var adminKey = p.getProperty('ADMIN_KEY');
  if (adminKey && pep && adminKey === pep) {
    Logger.log('WARNING: ADMIN_KEY and SERVER_PEPPER are the same string. Use two different secrets.');
  }
}
