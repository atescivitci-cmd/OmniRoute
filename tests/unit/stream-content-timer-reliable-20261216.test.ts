/**
 * StreamContentTimer.isReliable: whether a "no content" reading can be trusted. ROUTING_STREAM_
 * DISCONNECT_STALL_MARK writes a model-stall row from that negative claim, so a timer that could
 * not read the stream must say "unknown", not "no content".
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createStreamContentTimer } from "../../open-sse/handlers/chatCore/streamContentTiming.ts";

const ROLE_ONLY =
  'data: {"id":"x","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":""}}]}\n\n';

test("an SSE stream read in full with no content is reliable and says no content", () => {
  const timer = createStreamContentTimer(0, () => 5);
  timer.observe(ROLE_ONLY);
  assert.equal(timer.isReliable?.(), true);
  assert.equal(timer.snapshot().sawContent, false);
});

test("nothing observed yet is not reliable", () => {
  const timer = createStreamContentTimer(0, () => 5);
  assert.equal(timer.isReliable?.(), false);
});

test("a stream with no SSE data line (NDJSON, binary) is not reliable", () => {
  const timer = createStreamContentTimer(0, () => 5);
  timer.observe('{"message":{"role":"assistant","content":""},"done":false}\n');
  timer.observe("\u0000\u0001binary-event-stream-frame\n");
  assert.equal(timer.snapshot().sawContent, false);
  assert.equal(timer.isReliable?.(), false);
});

test("a comment-only SSE prelude is not enough, a data line is", () => {
  const timer = createStreamContentTimer(0, () => 5);
  timer.observe(": keep-alive\n\n");
  assert.equal(timer.isReliable?.(), false);
  timer.observe(ROLE_ONLY);
  assert.equal(timer.isReliable?.(), true);
});

test("a failed observer is not reliable", () => {
  const timer = createStreamContentTimer(0, () => 5);
  timer.observe(ROLE_ONLY);
  const poison = {
    toString() {
      throw new Error("observer failure");
    },
  } as unknown as string;
  timer.observe(poison);
  assert.equal(timer.isReliable?.(), false);
});

test("a line over the size limit that was skipped makes the reading unreliable", () => {
  const timer = createStreamContentTimer(0, () => 5);
  timer.observe(ROLE_ONLY);
  timer.observe(`data: {"pad":"${"x".repeat(300 * 1024)}"}\n\n`);
  assert.equal(timer.isReliable?.(), false);
});

test("content seen stays content whatever else happens", () => {
  const timer = createStreamContentTimer(0, () => 5);
  timer.observe(
    'data: {"id":"x","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"hi"}}]}\n\n'
  );
  assert.equal(timer.snapshot().sawContent, true);
  assert.equal(timer.isReliable?.(), true);
});
