import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  clearMemoStore,
  memoLookup,
  memoStore,
  memoStoreStats,
  resolveMemoMaxBytes,
  MEMO_CAP,
} from "../../open-sse/services/compression/resultMemo.ts";

const result = (n: number) =>
  ({ body: { messages: [{ role: "user", content: "x".repeat(n) }] }, compressed: true, stats: {} }) as never;

describe("compression result memo byte cap (COMPRESSION_MEMO_MAX_BYTES)", () => {
  const saved = process.env.COMPRESSION_MEMO_MAX_BYTES;
  beforeEach(() => clearMemoStore());
  afterEach(() => {
    if (saved === undefined) delete process.env.COMPRESSION_MEMO_MAX_BYTES;
    else process.env.COMPRESSION_MEMO_MAX_BYTES = saved;
    clearMemoStore();
  });

  it("unset: unchanged count-only behaviour (large entries all kept)", () => {
    delete process.env.COMPRESSION_MEMO_MAX_BYTES;
    for (let i = 0; i < 10; i++) memoStore(`k${i}`, result(100_000));
    assert.equal(memoStoreStats().entries, 10);
    assert.ok(memoLookup("k0"));
    assert.equal(resolveMemoMaxBytes({}), 0);
  });

  it("set: total stored bytes stay under the cap and the oldest entries go first", () => {
    process.env.COMPRESSION_MEMO_MAX_BYTES = "350000";
    for (let i = 0; i < 10; i++) memoStore(`k${i}`, result(100_000));
    const stats = memoStoreStats();
    assert.ok(stats.bytes <= 350_000, `bytes ${stats.bytes}`);
    assert.equal(stats.entries, 3);
    assert.equal(memoLookup("k0"), null, "oldest evicted");
    assert.ok(memoLookup("k9"), "newest kept");
  });

  it("set: one entry larger than the whole budget is not stored", () => {
    process.env.COMPRESSION_MEMO_MAX_BYTES = "50000";
    memoStore("small", result(1_000));
    memoStore("huge", result(200_000));
    assert.equal(memoLookup("huge"), null);
    assert.ok(memoLookup("small"));
  });

  it("re-storing a key replaces its size instead of double counting", () => {
    process.env.COMPRESSION_MEMO_MAX_BYTES = "1000000";
    memoStore("a", result(100_000));
    const before = memoStoreStats().bytes;
    memoStore("a", result(100_000));
    assert.equal(memoStoreStats().bytes, before);
    assert.equal(memoStoreStats().entries, 1);
  });

  it("entry-count cap still applies and keeps the byte counter consistent", () => {
    delete process.env.COMPRESSION_MEMO_MAX_BYTES;
    for (let i = 0; i < MEMO_CAP + 5; i++) memoStore(`k${i}`, result(10));
    const stats = memoStoreStats();
    assert.equal(stats.entries, MEMO_CAP);
    clearMemoStore();
    assert.deepEqual(memoStoreStats(), { entries: 0, bytes: 0 });
  });

  it("invalid values mean unlimited", () => {
    for (const v of ["", "0", "-1", "abc"]) assert.equal(resolveMemoMaxBytes({ COMPRESSION_MEMO_MAX_BYTES: v }), 0);
  });
});

describe("memo eviction order with the byte cap unset (flag-off identity)", () => {
  beforeEach(() => clearMemoStore());
  afterEach(() => clearMemoStore());

  it("re-storing an existing key keeps its position, so it is still evicted first", () => {
    delete process.env.COMPRESSION_MEMO_MAX_BYTES;
    for (let i = 0; i < MEMO_CAP; i++) memoStore(`k${i}`, result(10));
    memoStore("k0", result(10)); // re-store of the oldest key: Map.set keeps its slot
    memoStore("new", result(10)); // forces one eviction
    assert.equal(memoLookup("k0"), null, "k0 was oldest and must be the one evicted");
    assert.ok(memoLookup("k1"));
    assert.ok(memoLookup("new"));
    assert.equal(memoStoreStats().entries, MEMO_CAP);
  });
});
