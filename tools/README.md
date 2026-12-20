# Audit tools

**Nothing here is needed to run, edit or deploy EDMGLAB.** The platform is
still plain HTML, CSS and JavaScript with no build step. These are four
scripts that check things a person cannot reliably check by looking, across
130 routes, two themes and three screen widths.

They exist because every requirement they test had already been agreed and
then quietly broken somewhere: a link colour that was fine on the page and
failed inside a callout, a label at 10px that was legible on the monitor it
was drawn on, an offline mode that only worked for pages you had already
opened.

## Running them

You need Node and one package:

```bash
npm install playwright
python3 -m http.server 8000     # in the repository root, in another terminal
node tools/verify.mjs
```

| Script | What it proves |
|---|---|
| `verify.mjs` | Every route renders, no console errors, every sidebar link reaches a real view, the health check is clean, the sidebar fits at five widths |
| `a11y-audit.mjs` | Accessible names, visible focus, heading order, form labels, WCAG AA contrast **measured on the real rendered background**, 24×24 targets, focus containment in both overlays |
| `standing-audit.mjs` | The three standing requirements: nothing scrolls sideways, the menu needs no scrolling, every chart stays inside its box (including with pinned axes), no text below the type floor. Two fixes worth knowing about: it now measures **`.nav-scroll`** rather than `.app-sidebar` — the sidebar is a flex column whose height always equals its container's, so the menu check could never have failed — and it now includes a **1366×768 laptop**, which is shorter than the 1440×900 it used to stop at. Between them, a sidebar that overflowed the commonest screen there is had been passing for weeks |
| `offline-audit.mjs` | Install, visit **only the home page**, cut the network, then walk all 130 routes — the scenario the platform is actually for |
| `perf-audit.mjs` | Every row of the §I.1 performance budget: throttled first load, offline repeat load, view switches, search, a real 50,000-row CSV import, and the uncompressed shell payload |
| `pwa-audit.mjs` | Chrome's own install criteria, via `Page.getAppManifest` — plus the six things that decide whether Android shows the rich install dialog or the bar people dismiss |
| `analysis-test.mjs` | 41 numerical assertions on the scan-rate engine. Needs no browser and no server: `node tools/analysis-test.mjs` |
| `dashboard-test.mjs` | 13 assertions on the landing page. It spent months announcing a "Phase 0 build" whose content "arrives module by module", under a *Coming next* table listing five modules finished weeks earlier, with fourteen cards reading **Phase undefined** — and every other audit passed the whole time, because a page can be accessible, fast, offline-capable and completely wrong. Checks that the roadmap table and phase chips stay gone, that the remaining-work section is derived from the data files, and that **every built module has a description** — the one list here that cannot be derived. No browser, no server |
| `access-live-test.mjs` | 27 assertions on the live access endpoint. Stands up a mock implementing the same contract as `AccessControl.gs` and drives the real admin page against it: add, suspend, restore, remove, toggle, and every one of those with a wrong key. Two of the assertions exist only to stop a regression that would be invisible otherwise — **no four-digit PIN may appear in any request body**, and **the admin key must not reach browser storage** |
| `accounts-test.mjs` | 65 assertions on accounts mode — people register, an admin approves, PINs reset by emailed code, and **signing in is by name**. Drives a real browser through request → refused before approval → approved → sign in by name → wrong PIN → forgotten PIN → reset → the new PIN works and the old one does not → "Not you?" → a refused duplicate name, and checks that every gate screen fits a 320×568 phone, against a stand-in endpoint speaking the `Accounts.gs` protocol, with real PBKDF2 — then through the admin panel to approve and suspend somebody. It also reads both `.gs` files and fails on the things that could break silently: an action the browser sends that the script does not handle, a `publicConfig` that could emit a **PIN hash** in accounts mode, a request body carrying a raw PIN, an account module reaching `app.js`'s static imports, and a people-panel that renders anything base64-shaped |
| `materials-test.mjs` | 80 assertions on the electrode-materials data: that **no capacity is stored** anywhere in `materials.json`, that every derived capacity matches what the field quotes, that every standard potential resolves to a citation, and that the water window comes out at 1.229 V by three independent routes. Also checks the pathway's inputs: every `mechanismId` resolves, a null mechanism carries its reason, and every material note on a technique or a symptom names a real material **and** has the matching `relatedIds` entry — without which the note renders nowhere and the pathway silently reports a content gap instead of a broken link. It also checks that a row citing a source which names no upstream reference carries a visible caution. No browser, no server |
| `rgms-coverage-test.mjs` | Every technique the group's Research Group Management System lists (copied into `data/shared/rgms-techniques.json`) maps to a page here that exists, and every characterisation record meets the house rule: at least three things it cannot tell you, a declared family, answers, misreadings and a sample section. No browser, no server |
| `figures-test.mjs` | Every characterisation technique has a schematic and an illustrative plot, and every troubleshooting entry and method page a figure. Each figure passes the renderer's own validation, renders without a broken box, carries a title and description for screen readers, keeps every label inside its drawing and every coordinate finite, and its smallest label is at least 12 px on a phone. Plots must be labelled illustrative and list what they are drawn from. Also checks that the renderer refuses an unstated plot, an unknown symbol, a constant-named variable and unsafe path data. No browser, no server |
| `numericals-test.mjs` | Every computable formula has a worked example, and every example still adds up: inputs in declared units, a finite result inside the `expect` range its wording assumes, a `{result}` slot, provenance `illustrative`, and a page that renders it. Also checks the lists beside the formulas — a label for every parser constant, domain and source, a place in the library's ordering for every domain — and that technique pages and characterisation formulas link both ways. No browser, no server |

All of them but `pwa-audit.mjs`, `analysis-test.mjs`, `materials-test.mjs`, `rgms-coverage-test.mjs`, `numericals-test.mjs` and `figures-test.mjs` walk every route the app actually renders, rather than a list somebody maintains by hand.

## The one that will fail first

`perf-audit.mjs`, on the shell-payload row. **It has now fired five times, and every one was the same shape: something that matters occasionally ended up on the path everyone walks.**

1. Endpoint-reading code inside `access.js`, which `app.js` imports statically → split to `access-remote.js`.
2. Finalisation logic inside `router.js` → `js/lib/finalised.js` (since removed with the review system).
3. `offline.js` imported statically → deferred to three seconds after load.
4. Role plumbing → `search.js` moved off the boot path.
5. The account screens and their CSS. The JavaScript was dynamic from the start; **`style.css` was the surprise** — it is the single largest item in the budget and it was carrying the whole PIN gate, which ships OFF. Those rules styled nothing on almost every visit. They now live in `css/gate.css`, loaded by `access-gate.js`, which is itself loaded only when the gate is on. That took the shell from 152.6 KB to 147.7 KB — *below* where it started.

A module imported statically by `app.js` is downloaded on **every** visit, however rarely its function is called. So is every rule in `style.css`. When you add either, run this.

## Three notes on how they measure

**Colour is resolved by painting it.** `color-mix()`, `color(srgb …)` and
translucent washes reach computed style in forms a regular expression gets
wrong, and a wrong background invents failures that send you off adjusting
colours that were fine. The audit fills a 1×1 canvas and reads the pixel
back, then composites stacked translucent layers the way the eye does.

**Text inside a drawn symbol is not body text.** The charge on an ion disc,
the V in a voltmeter, the W on a Warburg element: those are sized by the
symbol that contains them and cannot be enlarged without redrawing it. They
are reported separately rather than counted as failures. Diagram labels on a
phone are reported separately too — the answer there is the Enlarge control,
and the audit checks that every diagram carrying text actually offers one.
