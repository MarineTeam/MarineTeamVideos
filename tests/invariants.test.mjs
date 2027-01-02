// Invariant tripwires: the mechanical subset of the grep checks in
// bunny-sharing-change-control §3, run as tests so they execute on every
// `npm test` and in CI instead of only when someone remembers the list.
//
// These read source TEXT. They prove that a load-bearing line is still
// there, not that the behaviour is right, which is what the rest of the
// suite is for. Their job is to make an invariant change loud. If one fails
// because you changed an invariant ON PURPOSE, read change-control §2 first,
// then update the check here in the same diff so the reviewer sees both.
//
// Comments are removed before any check runs (see codeOf). Several of the
// old manual greps matched comments that quote the code they replaced, for
// example "the old fallback `https://${req.headers.host}`" in lib/shares.js.
// A person reading grep output skips those; a test cannot. Only full-line
// comments are removed: stripping trailing `// ...` would also cut string
// literals such as "https://...".
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

function read(rel) {
  return readFileSync(join(ROOT, rel), "utf8");
}

// Drops full-line `//` comments and `/* ... */` blocks that start a line.
function codeOf(src) {
  const out = [];
  let inBlock = false;
  for (const line of src.split("\n")) {
    const t = line.trim();
    if (inBlock) {
      if (t.includes("*/")) inBlock = false;
      continue;
    }
    if (t.startsWith("//")) continue;
    if (t.startsWith("/*")) {
      if (!t.includes("*/")) inBlock = true;
      continue;
    }
    out.push(line);
  }
  return out.join("\n");
}

function code(rel) {
  return codeOf(read(rel));
}

// Every .js file under lib/ and pages/, as repo-relative paths with "/".
function sourceFiles() {
  const files = [];
  const walk = (dir) => {
    for (const name of readdirSync(join(ROOT, dir))) {
      const rel = `${dir}/${name}`;
      if (statSync(join(ROOT, rel)).isDirectory()) walk(rel);
      else if (name.endsWith(".js")) files.push(rel);
    }
  };
  walk("lib");
  walk("pages");
  return files.sort();
}

function filesMatching(pattern, files = sourceFiles()) {
  return files.filter((f) => pattern.test(code(f)));
}

function count(haystack, needle) {
  return haystack.split(needle).length - 1;
}

function why(invariant, section) {
  return (
    `\n  Protects: ${invariant}.` +
    `\n  Read ${section} before changing this check; if the change is deliberate,` +
    `\n  update this test in the same diff.`
  );
}

test("codeOf drops full-line and block comments but keeps code and URLs", () => {
  const src = [
    "// the old `https://${req.headers.host}` fallback",
    "/* block",
    "   u === user */",
    "  /** one-line block */",
    'const url = "https://example.test"; // trailing comments are kept',
  ].join("\n");
  const out = codeOf(src);
  assert.ok(!out.includes("req.headers.host"));
  assert.ok(!out.includes("u === user"));
  assert.ok(!out.includes("one-line block"));
  assert.ok(out.includes('"https://example.test"'));
});

test("the middleware matcher is unchanged (admin/public split)", () => {
  const matches = code("middleware.js").match(/matcher:\s*(\[[^\]]*\])/g) || [];
  assert.equal(matches.length, 1, "expected exactly one matcher in middleware.js");
  assert.equal(
    matches[0].replace(/^matcher:\s*/, ""),
    '["/", "/api/((?!watch/|bundle/).*)"]',
    "middleware matcher changed." +
      why(
        "invariant 7: /api/watch/* and /api/bundle/* stay public, everything else on the admin surface stays behind auth",
        "architecture-contract 2.7 and change-control non-negotiable 7"
      )
  );
});

test("emailed links never take their host from the request", () => {
  const shares = code("lib/shares.js");
  assert.ok(
    shares.includes("SITE_URL is not set"),
    "baseUrl() no longer fails loudly without SITE_URL." +
      why("invariant 3: no Host-header fallback (host header poisoning)", "change-control non-negotiable 3")
  );
  assert.ok(
    !/headers\.host\b/.test(shares),
    "lib/shares.js reads the Host header again." +
      why("invariant 3: no Host-header fallback (host header poisoning)", "change-control non-negotiable 3")
  );
});

test("no KV key uses the retired bare share: prefix", () => {
  const offenders = filesMatching(/["'`]share:/);
  assert.deepEqual(
    offenders,
    [],
    "a quoted key starting with share: (not bunnyshare:) reappeared." +
      why("invariant 1: the 30ecd7f prefix migration must never be repeated", "failure-archaeology Episode 2")
  );
});

test("only cleanup and permanent delete ever delete share or bundle records", () => {
  const pagesDeleting = filesMatching(
    /\bkvDel\(/,
    sourceFiles().filter((f) => f.startsWith("pages/"))
  );
  assert.deepEqual(
    pagesDeleting,
    ["pages/api/cleanup.js", "pages/api/revoke-permanent.js"],
    "a page or route other than cleanup/revoke-permanent calls kvDel." +
      why("invariant 9: Revoke is a flag flip, cleanup is the deleter", "architecture-contract 2.8")
  );
  // lib/ may delete its own records (lib/groups.js deletes viewer groups),
  // but never a share or bundle record.
  const libDeletingShares = filesMatching(
    /\bkvDel\(\s*[`"'](bunnyshare|bunnybundle):/,
    sourceFiles().filter((f) => f.startsWith("lib/"))
  );
  assert.deepEqual(
    libDeletingShares,
    [],
    "a lib/ module deletes a share or bundle record." +
      why("invariant 9: Revoke is a flag flip, cleanup is the deleter", "architecture-contract 2.8")
  );
});

test("Redis KEYS is used only by the one-time backfill", () => {
  assert.deepEqual(
    filesMatching(/\bkvKeys\(/),
    ["lib/kv.js", "pages/api/backfill-index.js"],
    "kvKeys (a full-keyspace KEYS scan) is called from a new place." +
      why("roadmap item (a): no KEYS scans on hot paths", "bunny-sharing-roadmap (a)")
  );
});

test("the public request endpoints answer every outcome identically", () => {
  for (const f of [
    "pages/api/watch/request-link.js",
    "pages/api/bundle/request-link.js",
    "pages/api/watch/request-access.js",
  ]) {
    const src = code(f);
    const msg = (what) =>
      `${f}: ${what}` +
      why(
        "invariant 4: every outcome (including errors and rate limiting) returns the same genericOk() body",
        "architecture-contract section 3 and change-control non-negotiable 4"
      );
    assert.equal(count(src, "const genericOk ="), 1, msg("expected exactly one genericOk definition"));
    assert.equal(count(src, "return genericOk()"), 6, msg("expected exactly 6 `return genericOk()` sites"));
    // The only responses that are not genericOk(): 405 for a wrong method
    // and 400 for a missing body (which reveals nothing), plus the 200
    // inside genericOk itself. A new res.status() is a new, distinguishable
    // outcome.
    assert.equal(
      count(src, "res.status("),
      3,
      msg("expected exactly 3 res.status() calls (405, 400, and genericOk's 200)")
    );
    assert.ok(!/\bres\.(json|send)\(/.test(src), msg("responds without going through res.status()"));
  }
});

test("admin credentials are compared in constant time, both halves always", () => {
  const src = code("middleware.js");
  assert.ok(
    /Promise\.all\(\[\s*timingSafeEqualStr\([^)]*\),\s*timingSafeEqualStr\([^)]*\),?\s*\]\)/.test(src),
    "middleware.js no longer compares user and password with timingSafeEqualStr inside Promise.all." +
      why("invariant 11: constant-time compare, no short-circuit", "architecture-contract 2.7")
  );
  assert.ok(
    !/[=!]==?\s*(user|pass)\b/.test(src),
    "middleware.js compares a credential with == or ===." +
      why("invariant 11: constant-time compare, no short-circuit", "architecture-contract 2.7")
  );
  assert.ok(
    src.includes("if (auth && user && pass)"),
    "middleware.js lost the guard that rejects everyone when ADMIN_USER/ADMIN_PASS are unset." +
      why("invariant 11", "architecture-contract 2.7")
  );
});

test("the per-video gate cookie has exactly one definition", () => {
  assert.deepEqual(
    filesMatching(/gate_\$\{token\}/),
    ["lib/watchAccess.js"],
    "gate_${token} is built somewhere other than lib/watchAccess.js." +
      why(
        "invariant 1 and architecture 2.4a: one cookie definition, so the bundle exchange provably mints the same cookie",
        "architecture-contract 2.4a"
      )
  );
});

// Presence checks only. A sender that escapes SOME values but interpolates
// another one raw is NOT caught here (verified by mutation on 2027-01-02).
// Reading each template line by line stays a manual step in change-control.
test("every email sender escapes, validates links, and goes through deliver()", () => {
  const src = code("lib/mailer.js");
  assert.ok(/\bfunction escapeHtml\(/.test(src), "escapeHtml is no longer defined in lib/mailer.js");
  assert.ok(/\bfunction isValidUrl\(/.test(src), "isValidUrl is no longer defined in lib/mailer.js");

  const senders = src.split(/(?=^export async function send)/m).slice(1);
  assert.ok(senders.length >= 6, `expected at least 6 send* functions, found ${senders.length}`);
  for (const body of senders) {
    const name = body.match(/^export async function (\w+)/)[1];
    const msg = (what) =>
      `${name}: ${what}` +
      why(
        "invariant 2 (escapeHtml/isValidUrl in every sender) and architecture 2.9 (deliver() is the one chokepoint)",
        "change-control non-negotiable 2 and email-delivery-reference"
      );
    assert.ok(body.includes("escapeHtml("), msg("does not call escapeHtml"));
    assert.ok(body.includes("deliver("), msg("does not send through deliver()"));
    const params = body.match(/^export async function \w+\(\{([^}]*)\}/)[1];
    if (/\blink\b/i.test(params)) {
      assert.ok(body.includes("isValidUrl("), msg("takes a link but never calls isValidUrl"));
    }
  }
});

test("the gate secret has no default and grant checks are constant-time", () => {
  const src = code("lib/gate.js");
  const secretFn = src.match(/function secret\(\)\s*\{[\s\S]*?\n\}/);
  assert.ok(secretFn, "lib/gate.js no longer has a secret() function");
  assert.ok(
    secretFn[0].includes("throw new Error("),
    "secret() no longer throws when GATE_SECRET is unset." +
      why("invariant 5: no default secret, fail loud", "change-control non-negotiable 5")
  );
  assert.ok(
    !/GATE_SECRET\s*(\|\||\?\?)/.test(src),
    "GATE_SECRET has a fallback value." +
      why("invariant 5: no default secret, fail loud", "change-control non-negotiable 5")
  );
  assert.ok(
    src.includes("crypto.timingSafeEqual("),
    "verifyGrant no longer uses crypto.timingSafeEqual." +
      why("invariant 6", "change-control non-negotiable 6")
  );
});

// Keep the file list honest: if the walk ever silently finds nothing (a
// moved folder, a broken path), every "no offenders" check above would pass
// vacuously.
test("the source walk actually sees the app", () => {
  const files = sourceFiles();
  assert.ok(files.length > 40, `only ${files.length} source files found`);
  for (const f of ["middleware.js", "lib/shares.js", "pages/api/cleanup.js"]) {
    assert.ok(statSync(join(ROOT, f)).isFile(), `${f} missing`);
  }
});
