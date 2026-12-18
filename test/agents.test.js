import assert from "node:assert/strict";
import { test } from "node:test";
import { CREW } from "./helpers.js";

test("each agent owns the steps the plan gives it", () => {
  const names = Object.fromEntries(Object.entries(CREW).map(([agent, steps]) => [agent, steps.map((step) => step.name)]));
  assert.deepEqual(names, {
    scout: ["pick_issue"],
    fixer: ["prepare_branch", "run_tirion", "run_tests", "commit_fix"],
    gatekeeper: ["push_branch", "open_pr", "wait_for_gate", "merge_pr", "close_pr", "confirm_on_main", "record_outcome"],
    reporter: ["write_report"],
  });
});

test("no step ever asks for approval", () => {
  for (const step of Object.values(CREW).flat()) assert.equal(step.annotations.approval.mode, "never", step.name);
});

test("placeholder steps say they are not implemented", async () => {
  for (const step of [...CREW.fixer, ...CREW.gatekeeper, ...CREW.reporter]) {
    assert.deepEqual(await step.execute({}), { status: "not_implemented" }, step.name);
  }
});
