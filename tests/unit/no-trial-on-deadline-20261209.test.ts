/**
 * ROUTING_NO_TRIAL_ON_DEADLINE: a combo that promises an answer inside a deadline (deadline-aware
 * routing with a comboTimeoutMs) takes no trial draws. The combo-level definition is config only,
 * so a request with a client function tool (no classifiable shape) is still bound.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  FLAG_NO_TRIAL_ON_DEADLINE,
  hasComboDeadline,
  noTrialOnDeadlineEnabled,
} from "../../open-sse/services/autoCombo/deadlineAwareRouting.ts";

test("flag is off unless set to a true value", () => {
  assert.equal(FLAG_NO_TRIAL_ON_DEADLINE, "ROUTING_NO_TRIAL_ON_DEADLINE");
  assert.equal(noTrialOnDeadlineEnabled({}), false);
  assert.equal(noTrialOnDeadlineEnabled({ ROUTING_NO_TRIAL_ON_DEADLINE: "0" }), false);
  assert.equal(noTrialOnDeadlineEnabled({ ROUTING_NO_TRIAL_ON_DEADLINE: "junk" }), false);
  for (const v of ["1", "true", "YES", " on "]) {
    assert.equal(noTrialOnDeadlineEnabled({ ROUTING_NO_TRIAL_ON_DEADLINE: v }), true, v);
  }
});

test("a combo is deadline-bound only with deadline-aware routing and a usable comboTimeoutMs", () => {
  assert.equal(hasComboDeadline({ deadlineAwareRouting: true, comboTimeoutMs: 20_000 }), true);
  assert.equal(hasComboDeadline({ deadlineAwareRouting: false, comboTimeoutMs: 20_000 }), false);
  assert.equal(hasComboDeadline({ comboTimeoutMs: 20_000 }), false);
  assert.equal(hasComboDeadline({ deadlineAwareRouting: true }), false);
  assert.equal(hasComboDeadline({ deadlineAwareRouting: true, comboTimeoutMs: 999 }), false);
  assert.equal(hasComboDeadline({ deadlineAwareRouting: true, comboTimeoutMs: 1.5 }), false);
  assert.equal(hasComboDeadline({ deadlineAwareRouting: true, comboTimeoutMs: "20000" }), false);
  assert.equal(hasComboDeadline({ deadlineAwareRouting: true, comboTimeoutMs: 3e9 }), false);
  assert.equal(hasComboDeadline(null), false);
  assert.equal(hasComboDeadline(undefined), false);
  assert.equal(hasComboDeadline([]), false);
});
