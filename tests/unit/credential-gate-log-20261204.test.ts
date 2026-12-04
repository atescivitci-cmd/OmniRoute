import test from "node:test";
import assert from "node:assert/strict";

import {
  getCredentialHealth,
  isCredentialHealthy,
  removeCredentialHealth,
  sanitizeHealthError,
  setCredentialHealth,
} from "../../src/lib/credentialHealth/cache.ts";

// CREDENTIAL_GATE_LOG_V1: one log line per change of (status, error type), never per sweep.

function capture(run: () => void): string[] {
  const lines: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    run();
  } finally {
    console.log = original;
  }
  return lines.filter((l) => l.includes("[CredentialHealth]"));
}

const ID = "e0c798a4-1b33-4582-8a10-c63ffdfc781b";

test("gate ON is logged once with cause, type and source", () => {
  removeCredentialHealth(ID);
  const lines = capture(() => {
    setCredentialHealth(ID, "claude", "error", "Token invalid or revoked", "auth", "upstream");
  });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /gate ON: claude\/e0c798a4 none -> error/);
  assert.match(lines[0], /type=auth source=upstream failures=1/);
  assert.match(lines[0], /Token invalid or revoked/);
  assert.equal(isCredentialHealthy(ID), false, "behaviour of the gate is unchanged");
});

test("the silent terminal_state_retained path is now visible", () => {
  removeCredentialHealth(ID);
  const lines = capture(() => {
    setCredentialHealth(
      ID,
      "claude",
      "error",
      "Automated probe retained credits_exhausted connection state",
      "terminal_state_retained",
      "local"
    );
  });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /type=terminal_state_retained/);
  assert.match(lines[0], /retained credits_exhausted/);
});

test("the same failure repeating on later sweeps is not logged again", () => {
  removeCredentialHealth(ID);
  setCredentialHealth(ID, "claude", "error", "boom", "network", "local");
  const lines = capture(() => {
    setCredentialHealth(ID, "claude", "error", "boom", "network", "local");
    setCredentialHealth(ID, "claude", "error", "boom again", "network", "local");
  });
  assert.equal(lines.length, 0);
  assert.equal(getCredentialHealth(ID)?.consecutiveFailures, 3);
});

test("a changed error type while still bad is logged", () => {
  removeCredentialHealth(ID);
  setCredentialHealth(ID, "claude", "error", "slow", "timeout", "local");
  const lines = capture(() => {
    setCredentialHealth(ID, "claude", "error", "revoked", "auth", "upstream");
  });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /type=auth/);
});

test("gate OFF is logged on recovery, healthy repeats are silent", () => {
  removeCredentialHealth(ID);
  setCredentialHealth(ID, "claude", "error", "boom", "network", "local");
  setCredentialHealth(ID, "claude", "error", "boom", "network", "local");
  const lines = capture(() => {
    setCredentialHealth(ID, "claude", "active");
    setCredentialHealth(ID, "claude", "active");
  });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /gate OFF: claude\/e0c798a4 error -> active after 2 failure\(s\)/);
  assert.equal(isCredentialHealthy(ID), true);
});

test("first healthy result for a new connection is silent", () => {
  removeCredentialHealth(ID);
  const lines = capture(() => setCredentialHealth(ID, "claude", "active"));
  assert.equal(lines.length, 0);
});

test("an error entry that ages out logs that the gate lifted by expiry", () => {
  removeCredentialHealth(ID);
  setCredentialHealth(ID, "claude", "error", "boom", "network", "local");
  const realNow = Date.now;
  Date.now = () => realNow() + 6 * 60 * 1000;
  try {
    const lines = capture(() => {
      assert.equal(getCredentialHealth(ID), undefined);
    });
    assert.equal(lines.length, 1);
    assert.match(lines[0], /gate lifted by expiry: claude\/e0c798a4 was error \(network\)/);
    const again = capture(() => getCredentialHealth(ID));
    assert.equal(again.length, 0, "logged once, entry is gone");
  } finally {
    Date.now = realNow;
  }
});

test("logged error text is shortened and long token-like strings are scrubbed", () => {
  const secretLike = "A".repeat(60);
  const text = sanitizeHealthError(`bad token ${secretLike} and ${"x ".repeat(200)}`);
  assert.ok(text.length <= 160);
  assert.ok(!text.includes(secretLike));
  assert.match(text, /\[redacted\]/);
  assert.equal(sanitizeHealthError(undefined), "");
});
