# Accounts: people sign up, you are told, PINs reset themselves

The third way EDMGLAB's gate can work, and the only one where a PIN hash is not published.

| Mode | Who adds people | Where the hash lives | Forgotten PIN |
|---|---|---|---|
| `shared` | you, by hand | published to every visitor | you change it for everyone |
| `users` | you, by hand | published to every visitor | you set them a new one |
| **`accounts`** | **they sign up; you are emailed** | **the endpoint, peppered** | **they reset it themselves, by email** |

Signing in is by **name**; only registration ever asks for an email.

Everything below is optional. The gate ships off, and a group happily using one shared PIN should not read further.

---

## What it actually does

1. Somebody opens EDMGLAB, taps **Create account**, gives a name, an email and a four-digit PIN of their choosing.
2. **They are in, at once.** No approval step, no waiting, no second PIN entry.
3. You get an email — *"Priya Sharma has joined"* — with a one-tap **Suspend** link, in case you do not know them. You are told, not asked.
4. From then on that device shows their name back to them and asks for four digits, nothing else. **Not you?** switches person on a shared lab machine.
5. If they forget the PIN: **Forgot PIN** → give the name → a one-time code goes to the address on file → they pick a new one.

You can also suspend, reinstate, remove, or wipe somebody's PIN from **Access Control**.

### Signing in is by name. The email is only for delivery.

Nobody should have to type an address into a phone to open a lab tool, so the sign-in screen never asks for one. The address is collected once, at sign-up, because a reset code has to reach a person and there is nothing else to send them to. **Forgot PIN** takes a name and reports which inbox it used, masked (`k•••@gmail.com`), because somebody with three addresses cannot otherwise tell.

Two consequences, and both are rules rather than accidents:

- **Two people cannot register under the same name.** The endpoint refuses the second and asks them to add an initial. Signing in by name means the name has to identify exactly one person.
- **Names are compared loosely.** Case, spacing and punctuation are thrown away, so `Krishna Kumar M`, `krishna kumar m.` and `KrishnaKumarM` are one person. That is right for something typed into a login box, and it is why the duplicate check above is strict.

The browser stores the name, the role and a session token. **Not the address, and not the PIN or any derivation of one** — a shared lab machine has no business holding either.

---

## Why this mode exists

The other two modes publish every salt and hash, because the browser does the checking and cannot check what it has not been given. **A four-digit PIN is 10,000 possibilities.** Given the salt and the hash, a laptop works backwards to the PIN in well under an hour whatever the iteration count. `AccessControl.gs` has said so in its own header since the day it was written.

That was an honest trade when nothing but the browser could check anything. Once there is a server in the login path there is no reason to keep paying it, so in accounts mode:

- the browser is given **only the salt for the one account being tried**;
- it derives PBKDF2 locally and sends the derivation — **the PIN itself still never crosses the network** and never lands in a Google log;
- the stored value is `HMAC-SHA256(derivation, SERVER_PEPPER)`, and the pepper lives in Script Properties, **not in the Sheet**. A copy of the Sheet is not enough to attack anybody's PIN;
- failed attempts are counted and locked out **at the server**, where clearing browser storage cannot reset the count.

### The cost, stated rather than hidden

**A first sign-in needs a connection.** A device that is already remembered stays signed in offline for its 14 days. A fresh sign-in with no network cannot work, because the only copy of the hash is at the endpoint. That is the trade; the admin page says so too.

### And what none of it does

EDMGLAB is a static site. **Anyone with the URL can open `data/formulas.json` without ever meeting a login.** Approving somebody puts them on the list and makes their PIN work. It does not stop anybody else reading a file, and it never will while the site is served as static files.

The two-tier rule from the architecture is unchanged: **everything in this repository must be safe to be public.** Do not let "we have logins now" become the reason something else gets committed.

---

## Deploying it

Accounts live in a Sheet, so this script has to live in one too.

**1. Make a Google Sheet.** Call it *EDMGLAB access*. Do not reuse the corrections or review sheets.

**2. Extensions → Apps Script.** Put **both** files in this one project:

- `AccessControl.gs` — replace the default `Code.gs` with it
- `Accounts.gs` — File → **+** → Script, name it `Accounts`

> **One project, not two.** An Apps Script project has exactly one `doGet` and one `doPost`, shared by every file in it; `AccessControl.gs` owns them and hands account actions to `Accounts.gs`. A second deployment would mean a second copy of "who is in this group" — two lists that can disagree, which is the defect this project has hit most often.

**3. Run `makePepper()`** from the editor and copy what it logs.

**4. Project Settings → Script Properties:**

| Property | Value |
|---|---|
| `ADMIN_KEY` | 24+ random characters. Yours alone. |
| `SERVER_PEPPER` | what `makePepper()` printed |
| `ADMIN_EMAIL` | who is told when somebody joins. Comma-separate for several people. |
| `APP_URL` | `https://yourname.github.io/EDMGLAB/` |
| `ALLOWED_DOMAINS` | e.g. `nitt.edu`. **Strongly recommended** — with no approval step, it is the only filter on who can create an account. Empty = anyone with the URL. |

> **`SERVER_PEPPER` is not recoverable.** Losing it means every stored hash becomes unverifiable and every single person needs a PIN reset. It is deliberately not in the Sheet — that is what makes a Sheet leak survivable. Keep a copy somewhere you keep other passwords.
>
> **Never set `ADMIN_KEY` and `SERVER_PEPPER` to the same string.** `accountsSelfTest()` warns if you do. Two secrets doing two jobs should not fail together.

**5. Run `accountsSelfTest()`.** Grant permissions. Read the log — it names anything missing.

**6. Deploy → New deployment → Web app**, *Execute as* **Me**, *Who has access* **Anyone**. Copy the `/exec` URL.

> *Anyone* is right and is not a hole. Reads return the gate settings, which hold no secrets. Admin writes need the admin key; a PIN reset needs a one-time code from the person's inbox. Sign-up is open, which is the point — but it is limited to 30 an hour, so a script cannot fill the Sheet or use up your email allowance, and `ALLOWED_DOMAINS` limits it to your institution.

**7. Put the URL in `data/access.json`** and commit:

```json
{
  "endpoint": "https://script.google.com/macros/s/AKfycb.../exec",
  "enabled": false
}
```

**8. Turn it on from the app.** Menu → **Access Control** → type the admin key → set *How people sign in* to **accounts** → **Turn on**.

Switching mode does **not** migrate anybody: the published user list and the Accounts sheet are separate stores, and quietly copying hashes between them would move exactly the problem accounts mode removes. People in `users` mode stay there if you switch back.

---

## Email

Every message is sent by the Google account that owns the deployment.

| Trigger | Goes to | Says |
|---|---|---|
| Sign-up | `ADMIN_EMAIL` | who joined, with a **Suspend** link |
| Sign-up | the person | your account is ready — and *if this was not you, tell the admin*, which is the only way anyone learns their address was used |
| Suspend | the person | suspended, with your reason |
| Reinstate | the person | active again, PIN unchanged |
| Forgot PIN | the person | a one-time code, 30 minutes. The app shows the address masked so they know where to look |
| PIN changed | the person | it changed — and what to do if it was not them |
| Admin reset | the person | your PIN was wiped, here is a code |

**The daily allowance is 100 messages on a personal Gmail address and 1500 on Workspace.** The script checks what is left before anything a person could trigger repeatedly, so running out produces a clear message instead of a silent failure. `accountsSelfTest()` prints the remaining quota.

**The Suspend link** carries a random 24-character token, stored only as an HMAC, single-use, valid for two weeks. It does exactly one thing to exactly one account, so a forwarded email cannot be turned into anything else. Every use is written to the **Account log** tab as *by: email link*. Changed your mind? **Reinstate** under Access Control — their PIN is unchanged.

Accounts left *pending* from before sign-up became automatic still show under Access Control with Approve and Decline, and nothing new ever becomes pending.

---

## What is in the Sheet

Two tabs, both readable by a human, which is the point of using a Sheet.

**`Accounts`** — one row per person: email, name, slug, status, role, salt, peppered hash, iterations, the dates, the failure count and lockout, and any live reset code (hashed). **No PIN, and nothing from which one can be recovered without the pepper.**

**`Account log`** — every sign-in, failure, registration, reset and decision, with a time on it. This is where a guessing campaign becomes visible, and where "who joined, and when" stops being a mystery.

The `Access log` tab from `AccessControl.gs` stays separate: one is *who changed the gate*, the other is *who signed in*. Mixing them makes both harder to read.

---

## Day to day

**Somebody joined and you never saw the email.** Check `ADMIN_EMAIL` is set — `accountsSelfTest()` says so. They are listed anyway: Access Control → **Load the list** → *Joined in the last two weeks*.

**A stranger signed up.** Suspend them from the email or the list, then set `ALLOWED_DOMAINS` so it cannot happen again.

**"Not authorised."** The admin key does not match. Check for a trailing space when it was pasted into Script Properties.

**"The script did not return JSON."** The deployment's access is not *Anyone*.

**"This script must be bound to a Google Sheet."** The project was made standalone rather than from a Sheet. Accounts need a Sheet — make one and move the files.

**Somebody has left the group.** *Suspend* keeps their row and the audit trail; *Remove* deletes it. Suspend unless you have a reason.

**Somebody shared their PIN.** *Reset PIN* wipes the credential and emails them a code. Their old PIN stops working immediately.

**Somebody is locked out from failed attempts.** It clears itself — 30 seconds, then two minutes, then ten, then an hour. Resetting their PIN also clears it.

**You cannot look up a PIN.** Nothing kept one. *Reset PIN* is the only answer, and it is the honest one.

---

## Checking it without deploying

```bash
node tools/accounts-test.mjs
```

Three parts, none of which needs a server or the rest of the app:

- **Contract** — reads `account-api.js` and both `.gs` files and fails if the browser could send an action the script does not handle, if `publicConfig` could emit a PIN hash, or if a request carried a raw PIN.
- **Server** — runs `AccessControl.gs` and `Accounts.gs` together the way Apps Script does, against stand-ins for Sheets, Mail and the rest: sign-up is active at once, you are emailed a working one-shot Suspend link, names cannot repeat, and the hourly brake holds.
- **Browser** — builds a scratch page from the repository's real gate and admin-panel files and drives them in Chromium: create an account and go straight in, come back to a four-digit screen, be refused a duplicate name, get suspended from the panel and be told why.

If Playwright's own browser is not installed, set `EDMGLAB_CHROME` to a Chrome or Chromium executable.

What it cannot check is your deployment. `accountsSelfTest()` is for that.
