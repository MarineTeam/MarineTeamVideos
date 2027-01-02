# Design: named admin accounts, with a record of who did what

Status: **proposed 2027-01-02, not built.** This is the design pass that
roadmap item (d) asked for before its second half ("named users remain a
scope change needing its own design pass; do not bolt them onto
middleware.js") gets built.

Change class under bunny-sharing-change-control: **(b) + (d).** It touches
`middleware.js`, adds public endpoints, new signing code and a new email.
It is **not (c)**: nothing a recipient holds (links, cookies, grants,
`GATE_SECRET`) changes. Section 7 lists exactly what is untouched.

## 1. The problem today (from the code)

- **One shared login.** `ADMIN_USER` / `ADMIN_PASS` (`middleware.js`) is
  the same for everyone. You can't remove one person without changing the
  password for all of them.
- **No limit on guesses.** The compare has been constant-time since
  2026-09-13, but nothing slows down someone trying passwords.
- **No attribution.** No share record, log or response says which admin
  created, revoked, extended or deleted anything. The grant-exchange log
  (`lib/gateLog.js`) covers recipients signing in, not admins acting.
- **A possible cross-site request gap (not tested in a browser).** The
  admin API trusts whatever credentials the browser sends. Browsers
  generally attach cached Basic Auth credentials to cross-site form
  submissions, and nothing checks where a request came from. Some admin
  routes need no unguessable input at all: a plain form POST to
  `/api/cleanup`, or to `/api/settings` with toggle values, would be
  accepted. Next parses form-encoded bodies by default. Treat this as
  likely rather than proven. Phase 2 below closes it either way.

## 2. Goals and non-goals

Goals:

1. Each admin signs in as themselves.
2. Removing one admin means editing one env var.
3. Every admin change records who made it.
4. Password guessing is limited.
5. A deployment that sets none of the new env vars behaves **byte-for-byte
   as today**.
6. No recipient-facing behavior changes.

Non-goals:

- **Roles or permissions.** Every admin can do everything, as today.
- **Managing admins from the admin page.** The list deliberately lives
  outside the app (decision D2).
- **A third-party identity provider.** Auth0 and Clerk were rejected for
  recipients (failure-archaeology Episode 7). The same reasoning (a vendor,
  a tenant and an SDK for a handful of people) applies to admins. Revisit
  only if your organization needs central SSO or enforced MFA.
- **Passkeys.** A possible later step. Not needed to get named accounts.

## 3. Decisions

Each decision comes with its reason, so nobody undoes it by accident.

**D1. Admins sign in with a one-time emailed link.** It works like the
recipient gate: an HMAC-signed, 15-minute, single-use link, with the same
response whether or not the address is an admin. *Why:* no passwords to
store, reset or leak. Proof of identity is control of the inbox. The
pattern is already built and tested here.

**D2. The admin list is an env var, `ADMIN_EMAILS`, never a KV or Settings
field.** *Why, two reasons:*

- A lockout is always fixable from the hosting dashboard, the same
  reasoning as `ADMIN_GEO_WHITELIST`.
- Privilege separation. Today the KV token can read and write every share,
  but it cannot make anyone an admin. Keeping the list out of KV preserves
  that.

*Cost:* adding or removing an admin needs a redeploy.

**D3. A separate secret, `ADMIN_SESSION_SECRET`, not `GATE_SECRET`.**
*Why:*

- If the recipient secret leaks, that must not become an admin takeover.
- Signing all admins out must not break every recipient link: rotating
  `GATE_SECRET` is all-or-nothing (architecture-contract §4).

**D4. The session is a signed cookie, not a server-side session store.** It
lasts 12 hours from sign-in and does not renew itself. On every request the
email inside it is checked against `ADMIN_EMAILS` again. *Why:* no session
storage to run or clean up, and removing someone from `ADMIN_EMAILS` locks
them out on the next request after the redeploy, not 12 hours later.

**D5. Signing uses WebCrypto only** (`crypto.subtle` HMAC sign/verify), in a
new `lib/adminSession.js`. *Why:* `middleware.js` runs on the Edge runtime,
where `node:crypto` doesn't exist. That is the same constraint that shaped
`lib/safeCompare.js`. WebCrypto works in both Edge and Node, so middleware
and API routes share one implementation. `subtle.verify` compares in
constant time.

**D6. Password login stays, as a backup way in.** It is turned off by
unsetting `ADMIN_PASS`, not by a new setting. *Why:*

- Email sign-in is only as available as email delivery, and live delivery
  has never been certified (the email-gate campaign).
- Once email sign-in is proven, unsetting `ADMIN_PASS` removes the shared
  credential completely.

**D7. The emailed link opens a page with a "Continue" button. The link is
spent when the button is pressed (a POST), not when the page loads.** *Why:*
mail security scanners (Outlook Safe Links and similar) open links before
the person does, and spending on load would burn a single-use link.

- The recipient gate spends on load and accepted that risk to save
  recipients a click (architecture 2.3).
- For admins, one extra click is cheap.

**D8. The two public endpoints are named exactly; the middleware matcher
is unchanged.** `/api/admin-auth/request-link` and
`/api/admin-auth/exchange` are listed by exact path in the access-decision
code. *Why:* carving out a prefix in the matcher (`admin-auth/`) would make
every future file in that folder public by default. That is the exact trap
invariant 7 warns about for `/api/watch/`. With an exact list, a new admin
route is protected unless someone deliberately names it, and a test
asserts that.

Related: the sign-in page lives at `/sign-in`, **not** under `/admin/`.
Pages outside the matcher are public, and an `/admin/` folder would invite
someone to put a protected page there later that isn't protected.

**D9. The access decision moves into `lib/adminAuth.js` as a pure function,
and middleware just applies the result.** "Pure" means it does no I/O: KV
lookups are passed in. This is the same pattern as `decideWatchAccess`
(architecture 2.4a). *Why:* the admin auth boundary currently has no
automated tests at all, because `middleware.js` imports `next/server`. As a
pure function it can be tested case by case.

API routes learn who is calling through the same `authenticateAdmin()`.
They do **not** trust a header set by middleware, so there is nothing for a
client to forge.

**D10. The activity log stores pointers, not personal data.** Each entry
holds the actor (the admin's email, in clear: naming the admin is the whole
point), the action, share tokens and video ids, and counts. It never holds
recipient email addresses: the share records already have those. This is
the same "the log holds less than the records" rule as the gate log
(architecture 2.4b).

- Entries expire after 365 days. The gate log uses 90, but "who deleted
  this?" tends to get asked later.
- Writing never throws, as in the gate log.

**D11. Password lockout is per IP and applies only to password login.** 10
failures within 15 minutes gets that IP a 429 for the rest of the window.
The lockout is checked *before* the password compare, so a correct guess
during a lockout also fails. Otherwise the lockout wouldn't stop guessing.

- *Cost:* one KV read per password-authenticated request. That is cheap
  because password logins become rare once email sign-in exists. Requests
  authenticated by session cookie never touch it.
- *If KV is down, the lockout lets requests through.* The backup way in
  must work when things are broken.
- Email sign-in needs no lockout, because there is no password to guess.
  It gets the same per-IP rate limit as the recipient endpoints, plus a
  per-address throttle.

**D12. Cross-site check on every state-changing admin request.** Any admin
request other than GET or HEAD is refused with 403 when `Origin` names
another site (or `Sec-Fetch-Site` is `cross-site`). *Why:* this closes the
gap in section 1 for password login, and the session cookie is also
`SameSite=Lax`. The comparison is against the request's own host, not
`SITE_URL`, so Vercel preview URLs still work. A request with no `Origin`
header (curl) is allowed: browsers always send `Origin` on cross-site
POSTs.

## 4. Flows

### 4.1 Signing in

1. An admin opens `/`. Middleware finds no session and no password header.
   With email sign-in turned on, it redirects to `/sign-in`.
2. They type their email. The page POSTs to `/api/admin-auth/request-link`.
3. That endpoint:
   1. Applies the per-IP limit (`allowRequestFromIp`, existing helper).
   2. If the address is in `ADMIN_EMAILS` and not throttled, signs a
      15-minute link grant and emails `<SITE_URL>/sign-in?grant=...` via
      `deliver()`.
   3. Returns the **same** `{ok: true}` in every case (invariant 4's rule,
      applied to a fourth endpoint), so the page can't be used to find out
      who is an admin.
4. The admin clicks the link. `/sign-in?grant=...` shows "Continue as
   alice@…" and a button. Nothing is spent yet (D7).
5. The button POSTs the grant to `/api/admin-auth/exchange`, which checks,
   in order:
   1. The signature is valid, it is a link grant, and it hasn't expired.
   2. The address is still in `ADMIN_EMAILS`.
   3. The grant hasn't been used. This check **refuses if KV is down**
      (section 5.3 explains why).

   Then it marks the grant used, sets the session cookie, writes an
   `admin.sign-in` log entry, and redirects (303) to `/`.

### 4.2 Each admin request (middleware, via `decideAdminAccess`)

1. **Cross-site state-changing request** → 403 (D12).
2. **One of the two public auth endpoints** → allowed through; they do
   their own checks (D8).
3. **Valid session cookie**, and its email is still in `ADMIN_EMAILS` →
   allowed; the actor is that email.
4. **Valid password header**, and the IP is not locked out → allowed; the
   actor is `password:<ADMIN_USER>`.
5. **Otherwise:**
   - Email sign-in off → today's exact 401 with the `WWW-Authenticate`
     challenge.
   - Email sign-in on, page request → redirect to `/sign-in`.
   - Email sign-in on, API request → 401 JSON **without** the challenge,
     so an expired session doesn't pop a browser password box.
6. **Admin geo check** (existing) for any allowed actor. The bypass list
   (`ADMIN_GEO_BYPASS_EMAILS`) matches either the session email or the
   password username, as today.

### 4.3 The backup way in

`/sign-in` has a small "Use the admin password instead" link to
`/?password=1`. For that one request, middleware sends the classic
challenge instead of redirecting. The browser prompts, then keeps sending
the password on every request under `/`.

### 4.4 Signing out, removing an admin, signing everyone out

| You want to… | Do this | Takes effect |
|---|---|---|
| Sign yourself out | "Sign out" in the admin header → `POST /api/admin-auth/sign-out` clears the cookie | immediately (for that browser) |
| Remove one admin | delete them from `ADMIN_EMAILS`, redeploy | their next request |
| Sign every admin out (e.g. a stolen laptop) | change `ADMIN_SESSION_SECRET`, redeploy | everyone's next request; recipients unaffected (D3) |

Known limit: without a redeploy, a stolen session cookie works until it
expires (at most 12 hours). See section 10.

## 5. New formats

Once shipped, these become part of the compatibility contract. Add them to
architecture-contract §5 in the same change.

### 5.1 Signed values (`lib/adminSession.js`)

Format: `b64url(JSON payload) + "." + b64url(HMAC-SHA256(ADMIN_SESSION_SECRET, body))`.

| Kind | Payload | Lifetime | Where it lives |
|---|---|---|---|
| Link grant | `{k: "link", e: <email>, x: <expiry ms>, n: <random nonce>}` | 15 minutes | `?grant=` on `/sign-in` |
| Session | `{k: "session", e: <email>, iat: <ms>, x: <expiry ms>}` | 12 hours | `admin_session` cookie |

Verification checks the signature, the expiry **and the kind**, so a link
grant can never be used as a session cookie or the other way round.

### 5.2 Cookie

```
admin_session=<value>; HttpOnly; Path=/; SameSite=Lax; Max-Age=43200[; Secure]
```

`Secure` uses the same rule as the gate cookies. `Path=/` is needed so the
cookie reaches both `/` and `/api/*`. That also means the browser sends it
to `/watch` pages, which never read it.

### 5.3 KV keys

| Key | Value / TTL | Notes |
|---|---|---|
| `adminused:<sha256(grant)>` | `1`, TTL = the grant's remaining life | Like `gateused:`, with one deliberate difference: it **refuses when KV is down**. For recipients, refusing would break a live link, so theirs lets the request through. An admin has the password as a backup, so replay protection wins here. |
| `adminthrottle:<sha256(email)>` | `1`, 60 s | One sign-in email per address per minute. Keyed by hash, so KV holds no admin list. |
| `adminfail:<ip>` | failure count, 900 s | Password lockout (D11). |
| `adminlog:<padded-ms>-<rand>` + `adminlog-index` | entry, 365 days | Activity log (D10). Same key shape as `gatelog:`; `cleanup.js` sweeps orphaned index members the same way. |

### 5.4 Env vars

| `ADMIN_USER`/`ADMIN_PASS` | `ADMIN_EMAILS` + `ADMIN_SESSION_SECRET` | Result |
|---|---|---|
| set | unset | **Today's behavior, byte-for-byte** |
| set | set | Email sign-in first; password as the backup |
| unset | set | Email sign-in only |
| unset | unset | Nobody gets in (also today's behavior) |

If `ADMIN_EMAILS` is set without `ADMIN_SESSION_SECRET`, email sign-in
stays off and the server logs an error. It doesn't throw: a missing
optional setting must not take the admin page down.

### 5.5 Routes and page

| Route | Access | Purpose |
|---|---|---|
| `/sign-in` (page) | public (outside the matcher) | email form; "Continue" button when `?grant=` is present |
| `POST /api/admin-auth/request-link` | public (exact path, D8) | sends the link; uniform response |
| `POST /api/admin-auth/exchange` | public (exact path, D8) | spends the grant, sets the cookie |
| `POST /api/admin-auth/sign-out` | admin | clears the cookie |
| `GET /api/admin-auth/me` | admin | `{actor, method: "email" \| "password"}` for the header |
| `GET /api/admin-log` | admin | activity log, newest first |

### 5.6 Email

A new `sendAdminSignInEmail({to, link})` in `lib/mailer.js`:

- goes through `deliver()`;
- link checked with `isValidUrl`, text escaped with `escapeHtml`
  (invariant 2);
- link built from `SITE_URL` (invariant 3).

## 6. Recording who did what

- **A wrapper for mutating routes.** `withAdminAudit(action, summarize)`
  wraps each state-changing admin route, the same way `withApiMonitor`
  does. After a 2xx response it writes one entry:
  `{at, actor, action, ip, targets, detail}`. For bulk routes, `summarize`
  takes only the tokens that succeeded, from the response body.
- **About 20 routes get wrapped:** share, share-bulk, revoke(-bulk),
  unrevoke, revoke-permanent, extend(-bulk), allow-views(-bulk),
  resend(-bulk), settings (POST), video-watermark, groups (create / update
  / delete), video-invite (add / remove), cleanup, backfill-index. Also
  sign-in and sign-out.
- **Optional: a `createdBy` field on new share records.** It would let the
  shares table show "shared by" permanently, beyond the log's 365 days.
  That is an additive optional field, which change-control allows. Older
  records simply lack it. Your call (section 10).

## 7. What does not change

- `lib/gate.js` and `GATE_SECRET`
- `/watch/*`, `/bundle/*`, `/api/watch/*` and `/api/bundle/*`
- the `gate_<token>` and `gate_bundle_<id>` cookies
- the share and bundle record formats (unless you opt into `createdBy`)
- the middleware **matcher string**

Invariant 1 holds because nothing a recipient holds is touched.
`tests/watchAccess.test.mjs` and `tests/bundleAccess.test.mjs` must pass
unmodified.

What *does* change in the contract: invariant 7 gains one sentence (the
exact-path public list) and a test; invariant 4 covers a fourth endpoint;
§5's key table gains the rows above; §4's "single shared admin credential"
weak point is closed.

## 8. Admin page changes (`pages/index.js`)

- **Header:** "Signed in as alice@… · Sign out", or "Signed in with the
  admin password".
- **401 handling:** the page makes 27 direct `fetch` calls. They go through
  one small helper that sends you to `/sign-in` on a 401, instead of
  showing a row of errors when a session expires. The calls need no
  credential changes: same-origin `fetch` already sends cookies.
- **Optional "Activity" panel,** loaded only when opened, so the page costs
  nothing extra on load. The gate log deliberately has no panel. This log
  answers a more everyday question, but that's your call (section 10).

## 9. Phases

Each phase is its own commit (change-control: one decision per commit).
Each needs the full §3 protocol.

1. **Move the middleware decision into `lib/adminAuth.js`, with tests.**
   A pure refactor, like roadmap item (r). *Prediction:* every current
   response is reproduced, and tests pin today's 401 body and
   `WWW-Authenticate` header byte-for-byte, plus the geo 403 and the
   bypass.
2. **The cross-site check (D12).** Small and standalone. It helps today's
   password-only setup immediately.
3. **Email sign-in:** sessions, `/sign-in`, the auth routes, the admin
   header and 401 handling. Off until the env vars are set.
4. **Activity log and actor on every mutating route** (plus `createdBy`
   and the panel, if you want them).
5. **Password lockout (D11).**
6. **Operational, your part:** try it on a preview deployment. Once email
   sign-in is proven, decide whether to unset `ADMIN_PASS`.

## 10. Done when (predictions)

Automated (unit + route harness, no network):

- [ ] With no new env vars set, every middleware response is identical to
      today's.
- [ ] A listed address gets an email; an unlisted one gets a
      byte-identical response and no email.
- [ ] A link works once; the second use fails.
- [ ] A link grant is rejected as a cookie, and a session is rejected as a
      link.
- [ ] A session for an address removed from `ADMIN_EMAILS` is rejected.
- [ ] An expired session redirects `/` to `/sign-in` and gives API calls a
      401 with no challenge.
- [ ] Any `/api/admin-auth/*` path other than the two named ones requires
      auth.
- [ ] A cross-site POST gets 403; a same-site POST and a curl POST (no
      `Origin`) don't.
- [ ] Each mutating route writes exactly one log entry naming the actor,
      and no recipient address appears anywhere in the log.
- [ ] The 11th failed password from one IP gets 429, even with the right
      password.
- [ ] Every recipient-side test passes unmodified.

Manual, on a preview deployment:

- [ ] The sign-in email arrives for real.
- [ ] Sign-in, sign-out and session expiry behave as described.
- [ ] The backup password prompt appears from `/?password=1`.
- [ ] The admin geo check still applies to both sign-in methods.

## 11. Risks and open questions

Risks:

- **An admin's inbox becomes their key.** Whoever controls an admin's
  mailbox controls the admin page. That is the same trust model recipients
  already have. The mitigation is MFA on admin mailboxes, outside this
  app.
- **Email delivery has never been proven live.** Hence keeping the
  password as the backup until it has (D6), and why certifying the
  recipient gate first would also de-risk this.
- **Sessions can't be revoked one at a time without a redeploy.** The
  option is a KV "signed out at" timestamp per admin, checked in
  middleware: one more KV read per admin request. Not in v1.
- **Renaming `middleware.js` to `proxy`** is not part of this. Don't
  bundle it in.

Questions for you:

1. **Session length:** 12 hours, or something else (e.g. 7 days)?
2. **Keep password login as the backup** for now? (Recommended.)
3. **Activity log:** an admin-page panel, or the API only?
4. **`createdBy` on share records:** show "shared by" in the table?
5. **Node version for CI:** which one does the Vercel project use? (See
   `docs/design/ci.md`.)
