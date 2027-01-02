# Design: CI that runs the tests and build on every change

Status: **built 2027-01-02** (`.github/workflows/ci.yml`,
`tests/invariants.test.mjs`). The design was written first and is kept as
written, apart from the differences recorded in section 9. Roadmap item (g),
the "still no CI" half. Change class (a) under bunny-sharing-change-control: nothing the
app does at runtime changes. The invariant tripwires in section 4.3 live
under `tests/`, which is also class (a).

## 1. Problem

The repo has 154 automated tests (`npm test`) and a build that catches
compile errors. Nothing runs either one unless a person remembers to.

- Dependabot PRs get merged (e.g. MarineTeam/marineteamvideos#25) with no
  check on them. A dependency bump is exactly the change a test suite is
  best at catching and a human is worst at reviewing.
- Every skill in `.claude/skills/` warns "there is NO CI", and the
  change-control protocol is a manual checklist because of it.
- Several invariant checks in change-control §3 are plain text greps. A
  machine can run them, but today only a careful person does.

## 2. What was tried before, and why this is different

failure-archaeology Episode 5: on 2026-07-10 two vendor security-scanner
workflows (Black Duck, Checkmarx) were added and deleted within about three
minutes. They were stock templates that needed vendor accounts and secrets
this repo never had.

This design needs **no accounts, no secrets and no third-party services.**
It runs the project's own `npm test` and `npm run build` on a stock GitHub
runner.

## 3. Measured facts (2027-01-02)

Measured in a fresh clone with no env vars set (Node 22.24.0, npm 10.9.9):

| Step | Result | Time |
|---|---|---|
| `npm ci` | clean install from `package-lock.json` | ~7 s |
| `npm test` | 154 / 154 pass; needs no env vars and no network (the harness stubs `fetch` and sets its own env) | ~1 s |
| `npm run build` | succeeds with no env vars; all routes plus `Proxy (Middleware)` listed | ~3 s |

The build prints two warnings that change-control §3 already lists as
expected: React 18 support is deprecated in Next 16, and the `middleware`
file convention is deprecated in favor of `proxy`. CI must not fail on them.

So a whole CI run should take about a minute, mostly runner startup.

## 4. Design

### 4.1 The workflow: `.github/workflows/ci.yml`

This is the workflow as designed. The file that shipped differs in three
small ways, listed in section 9; the file itself is the source of truth.

```yaml
name: CI

on:
  pull_request:
  push:
    branches: [main]
  workflow_dispatch:

# Read-only token. This workflow never writes to the repo, comments, or deploys.
permissions:
  contents: read

concurrency:
  group: ci-${{ github.ref }}
  cancel-in-progress: true

jobs:
  verify:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    env:
      NEXT_TELEMETRY_DISABLED: 1
    steps:
      # Pin both actions to a full commit SHA at build time (comment the tag),
      # never a moving tag.
      - uses: actions/checkout@<full-sha> # vN
        with:
          persist-credentials: false
      - uses: actions/setup-node@<full-sha> # vN
        with:
          node-version: 22        # OPEN QUESTION: match the Vercel project
          cache: npm
      - run: npm ci --no-audit --no-fund
      - run: npm test
      - run: npm run build
```

### 4.2 Decisions

- **Triggers: pull requests, pushes to `main`, and manual runs.** Not every
  branch push. This repo lands work through PRs (the history is PR merges),
  so the PR is the gate. Running on both `push` and `pull_request` for every
  branch would run each commit twice. Claude session branches still follow
  change-control locally before pushing. Dependabot opens PRs, so it is
  covered automatically.
- **No secrets, read-only token, credentials not kept after checkout.** A
  workflow that runs code from PRs should hold nothing worth stealing.
- **Actions pinned to commit SHAs.** A moving tag lets whoever controls the
  action change what runs here. An optional `.github/dependabot.yml` with
  the `github-actions` ecosystem would keep the pins current.
- **One job, three steps, in cost order.** Tests come before the build
  because they fail faster and their messages are clearer.
- **The Node version must match production.** Vercel picks the Node version
  from the project settings (or `engines` in `package.json`, which this repo
  doesn't set). Do **not** add `engines` to make CI and Vercel agree: that
  changes the production runtime, which is a behavior change, not a CI
  change. Set the workflow's version to match Vercel instead.

### 4.3 Invariant tripwires: `tests/invariants.test.mjs`

Change-control §3 step 3 is a list of greps, each with an expected result.
The **mechanical** ones become a test file. That way they run with
`npm test` on a laptop and in CI, with no separate script to forget. Each
failure message names the invariant and the skill section to read before
"fixing" the test.

All checks read code with `//` comment lines removed (see the note after
the table for why).

| Tripwire | Protects |
|---|---|
| `middleware.js` matcher is exactly `["/", "/api/((?!watch/\|bundle/).*)"]` | invariant 7, the admin/public split |
| `lib/shares.js` contains `SITE_URL is not set` and has no `req.headers.host` in code | invariant 3, host-header poisoning |
| No quoted KV key starting `share:` (`"share:`, `'share:`, or a backtick before it) in `lib/` or `pages/` | invariant 1, the `30ecd7f` lesson |
| `kvDel` on a `bunnyshare:` key appears only in `pages/api/cleanup.js` and `pages/api/revoke-permanent.js` (`lib/groups.js` deleting a viewer group is fine: groups aren't shares) | invariant 9, revoke is a flag |
| `kvKeys(` is called only in `pages/api/backfill-index.js` (plus its definition in `lib/kv.js`) | roadmap (a), no KEYS scans on hot paths |
| Each of the three public request endpoints has exactly 1 `const genericOk =` and 6 `return genericOk()` | invariant 4, anti-enumeration |
| `middleware.js` calls `timingSafeEqualStr` twice inside `Promise.all`, and has no `=== user` / `=== pass` in code | invariant 11 |
| `` gate_${token} `` appears only in `lib/watchAccess.js` | one cookie definition (architecture 2.4a) |
| `escapeHtml` and `isValidUrl` are defined in `lib/mailer.js` | invariant 2 |
| `lib/gate.js` throws when `GATE_SECRET` is unset and uses `timingSafeEqual` | invariants 5 and 6 |

Checked against today's tree on 2027-01-02 while writing this. Taken
literally, **three of change-control's manual greps already misfire, all on
comments:**

- Invariant 3's check ("`grep -n req.headers.host lib/shares.js`: expect
  NO match") matches the comment on line 22 that explains the removed
  fallback.
- The "no bare `u === user`" check matches the comment in `middleware.js`
  that quotes the old compare.
- "`grep -rn "share:" lib pages | grep -v bunnyshare:` must print NOTHING"
  prints two comments (`lib/invites.js`, `pages/api/share/allow-views.js`).

Nobody noticed, because a human reads the hit and sees it's a comment. A
test can't, so the tripwires strip comment lines and match the narrower
patterns above. Similarly, the `kvDel` check is only correct because it
scans `pages/api/*.js`: widen it to `lib/` and it catches a legitimate
group delete in `lib/groups.js`, hence the narrower `bunnyshare:` form.
When this lands, change-control §3 should point at the test file for
these checks.

What stays manual: the greps whose "expect" needs judgment, such as "used in
every sender" or "inside the `if (query.grant)` branch only". Those remain
in change-control for a human to read.

These are tripwires, not proofs. A grep passing means the text didn't
move, not that the behavior is right. Their job is to make an invariant
change *loud*: whoever changes one must also edit this test, in the same
diff, where a reviewer can see it. The named-admins design
(`docs/design/admin-accounts.md`) is the first change that will
deliberately touch one of them.

### 4.4 Deliberately not included

- **A linter.** None exists. Adding ESLint (Next 16 removed `next lint`)
  means a new dev dependency, a config, and a first pass of findings. That
  is its own change. Candidate for later.
- **Security scanners.** See Episode 5. GitHub code scanning already runs
  on this repo (CodeQL alert #7 was fixed on 2027-01-01), so nothing needs
  adding.
- **Deploys, live probes, anything using secrets.** Live certification of
  the email gate stays the manual campaign it is.
- **Coverage thresholds.** Nothing to enforce against yet.

## 5. Prediction (roadmap lifecycle rule 3)

Stated before building:

1. A PR opened against `main` shows a `CI / verify` check that passes on
   today's tree in under two minutes.
2. A throwaway commit that edits the middleware matcher turns it red, and
   the failure message names invariant 7.
3. The next Dependabot PR gets the check without anyone doing anything.

## 6. Rollout, including your part

1. Add `ci.yml` and `tests/invariants.test.mjs` in one PR. Check
   prediction 1 on that PR itself.
2. Check prediction 2 with a throwaway commit on a scratch branch, then
   delete the branch.
3. **Your part, in GitHub settings:** make `CI / verify` a required check
   for `main` (Settings → Branches, or Rules). Without that, a red check is
   advice, not a gate.

Known obstacle: pushing anything under `.github/workflows/` needs a token
with workflow permission. If the push from a Claude session is refused, add
the same file through the GitHub web editor.

## 7. Docs to update in the same change

Per change-control §5, a skill that still says "no CI" will mislead the
next session:

- change-control: the header and §3 ("Nothing runs it for you")
- failure-archaeology: Episode 5 status line; Episode 10's "No automated
  tests" row
- validation-and-qa: where it says the suite runs only by hand
- architecture-contract §4: the "No linter, no CI" weak-point row
- roadmap (g): the outcome
- README / FEATURES "Maintenance": one line saying CI runs tests and build
  on every PR

## 8. Risks

- **Flakiness.** The suite is deterministic and in-memory. The one known
  timing-shaped trap (two entries in the same millisecond) is already
  written as a deliberate test, not a race.
- **The build starts needing env vars.** If someone adds a build-time env
  read, CI goes red. That is the point: today that breakage would first
  show up as a failed Vercel deploy.
- **Cost.** About one runner-minute per PR update.

## 9. Outcome (2027-01-02)

Built as designed, with three differences:

1. **Two Node versions, not one.** The Vercel project's Node version is
   still unknown, so the job runs on Node 22 and 24 (`fail-fast: false`).
   Both were verified locally first: a fresh clone with no env vars passed
   166/166 tests and built cleanly on Node 22.24.0 and on Node 24.24.0.
   Once the Vercel version is confirmed, keep only that one. Node 22
   reaches end of life in April 2027.
2. **Actions on major tags (`@v5`), not commit SHAs.** The session that
   built this could not read the `actions/*` repositories to look the
   SHAs up. Pin them when someone can. If `@v5` were wrong, the very first
   run fails at "Set up job" with a clear "unable to resolve action"
   error, not silently.
3. **Cancellation only on PRs.** `cancel-in-progress` is true for pull
   requests only, so every commit on `main` is verified to the end.

Check names for branch protection: `verify (node 22)` and
`verify (node 24)`.

Evidence:

- `actionlint` 1.7.12: no findings.
- **Prediction 2, verified locally by mutation.** In a scratch copy, each
  of these broke exactly the tripwire meant for it, and the failure named
  the invariant:
  - widening the matcher
  - reading `req.headers.host` in code
  - making revoke delete
  - adding a new `res.status(404)` to a public endpoint
  - short-circuiting the admin compare
  - giving `GATE_SECRET` a default
  - a sender with no escaping
  - a sender with no link validation
  - a `share:` key
  - a KEYS scan in `lib/shares.js`
  - a second `gate_${token}`

  Two controls passed, as they should: a comment-only mention of
  `req.headers.host`, and (the known limit) a sender that escapes its
  other values but not one.
- **Node 24 output format:** its test runner prints the "spec" format even
  when not on a terminal, so anything that greps `npm test` output for
  `# pass` breaks on 24. CI relies only on the exit code, so it doesn't
  care.

Not yet observed: predictions 1 and 3. Both need the workflow on GitHub:
a PR for the first, the next Dependabot PR for the third.
