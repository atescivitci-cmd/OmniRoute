/**
 * Re-sign-in (updateProviderConnection) and import (createProviderConnection upsert) replace
 * providerSpecificData whole. The operator-set cashClass used to be lost, so a Claude connection
 * labelled "subscription" fell back to metered and the cash cap held it falsely (12-07/12-08).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "signin-cash-class-"));
process.env.DISABLE_SQLITE_AUTO_BACKUP = "true";
globalThis.fetch = async () => {
  throw new Error("network forbidden in this fixture");
};

const { createProviderConnection, updateProviderConnection, getProviderConnectionById } =
  await import("../../src/lib/db/providers.ts");

async function cashClassOf(id: string) {
  const row = (await getProviderConnectionById(id)) as Record<string, any> | null;
  return row?.providerSpecificData?.cashClass ?? null;
}

test("updateProviderConnection keeps the stored cashClass when sign-in sends new data without it", async () => {
  const conn = (await createProviderConnection({
    provider: "claude",
    authType: "oauth",
    name: "claude-a",
    email: "a@example.test",
    accessToken: "t1",
    refreshToken: "r1",
    providerSpecificData: { cashClass: "subscription", note: "old" },
  })) as Record<string, any>;
  await updateProviderConnection(conn.id, {
    accessToken: "t2",
    providerSpecificData: { note: "fresh sign-in" },
  });
  const row = (await getProviderConnectionById(conn.id)) as Record<string, any>;
  assert.equal(row.providerSpecificData.cashClass, "subscription");
  assert.equal(row.providerSpecificData.note, "fresh sign-in");
});

test("an explicit cashClass in the incoming data still wins, including null to clear", async () => {
  const conn = (await createProviderConnection({
    provider: "claude",
    authType: "oauth",
    name: "claude-b",
    email: "b@example.test",
    accessToken: "t1",
    refreshToken: "r1",
    providerSpecificData: { cashClass: "subscription" },
  })) as Record<string, any>;
  await updateProviderConnection(conn.id, { providerSpecificData: { cashClass: "metered" } });
  assert.equal(await cashClassOf(conn.id), "metered");
  await updateProviderConnection(conn.id, { providerSpecificData: { cashClass: null, x: 1 } });
  assert.notEqual(await cashClassOf(conn.id), "metered");
});

test("an update that sends no providerSpecificData leaves it untouched", async () => {
  const conn = (await createProviderConnection({
    provider: "claude",
    authType: "oauth",
    name: "claude-c",
    email: "c@example.test",
    accessToken: "t1",
    refreshToken: "r1",
    providerSpecificData: { cashClass: "free" },
  })) as Record<string, any>;
  await updateProviderConnection(conn.id, { accessToken: "t9" });
  assert.equal(await cashClassOf(conn.id), "free");
});

test("an invalid stored class is not resurrected and a connection with none stays without one", async () => {
  const conn = (await createProviderConnection({
    provider: "claude",
    authType: "oauth",
    name: "claude-d",
    email: "d@example.test",
    accessToken: "t1",
    refreshToken: "r1",
    providerSpecificData: { note: "none" },
  })) as Record<string, any>;
  await updateProviderConnection(conn.id, { providerSpecificData: { note: "again" } });
  assert.equal(await cashClassOf(conn.id), null);
});

test("import upsert onto an existing connection keeps the stored cashClass", async () => {
  const first = (await createProviderConnection({
    provider: "claude",
    authType: "oauth",
    name: "claude-e",
    email: "e@example.test",
    accessToken: "t1",
    refreshToken: "r1",
    providerSpecificData: { cashClass: "subscription" },
  })) as Record<string, any>;
  const again = (await createProviderConnection({
    provider: "claude",
    authType: "oauth",
    name: "claude-e",
    email: "e@example.test",
    accessToken: "t2",
    refreshToken: "r2",
    providerSpecificData: { note: "re-import" },
  })) as Record<string, any>;
  assert.equal(again.id, first.id);
  assert.equal(await cashClassOf(first.id), "subscription");
});
