import assert from "node:assert/strict";
import { test } from "node:test";
import { defineStep } from "../src/core/step.js";
import { CREW } from "./helpers.js";

test("each agent owns the steps the plan gives it", () => {
  const names = Object.fromEntries(Object.entries(CREW).map(([agent, steps]) => [agent, steps.map((step) => step.name)]));
  assert.deepEqual(names, {
    scout: ["pick_issue"],
    fixer: ["revise_branch", "prepare_branch", "run_tirion", "run_tests", "commit_fix"],
    tester: ["plan_checks", "run_on_base", "run_on_fix", "compare"],
    gatekeeper: [
      "push_branch",
      "open_pr",
      "wait_for_gate",
      "merge_pr",
      "close_pr",
      "leave_open",
      "confirm_on_main",
      "record_outcome",
      "check_main_gate",
    ],
    reviewer: ["read_change", "review_change", "post_review"],
    reporter: ["write_report", "post_report"],
  });
});

test("no step ever asks for approval", () => {
  for (const step of Object.values(CREW).flat()) assert.equal(step.annotations.approval.mode, "never", step.name);
});

test("a step without code says it is not implemented", async () => {
  assert.deepEqual(await defineStep({ name: "x", description: "x" }).execute({}), { status: "not_implemented" });
});
