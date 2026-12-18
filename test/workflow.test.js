import assert from "node:assert/strict";
import { test } from "node:test";
import { createRunner, fixWorkflow, reportWorkflow } from "../src/core/workflow.js";
import { fakeCrew } from "./helpers.js";

async function stepsRun(build, results) {
  const steps = Object.values(fakeCrew(results)).flat();
  const run = await createRunner(steps).run(build(steps), { input: {} });
  assert.equal(run.status, "succeeded");
  return run.steps.filter((step) => step.kind === "tool").map((step) => step.nodeId);
}

const TO_GATE = [
  "pick_issue",
  "prepare_branch",
  "run_tirion",
  "run_tests",
  "commit_fix",
  "push_branch",
  "open_pr",
  "wait_for_gate",
];

test("a passing gate merges and confirms", async () => {
  assert.deepEqual(await stepsRun(fixWorkflow), [...TO_GATE, "merge_pr", "confirm_on_main", "record_outcome"]);
});

test("a failing gate closes the PR and never merges", async () => {
  assert.deepEqual(await stepsRun(fixWorkflow, { wait_for_gate: "failed" }), [...TO_GATE, "close_pr", "record_outcome"]);
});

test("a refused merge closes the PR", async () => {
  assert.deepEqual(await stepsRun(fixWorkflow, { merge_pr: "failed" }), [
    ...TO_GATE,
    "merge_pr",
    "close_pr",
    "record_outcome",
  ]);
});

test("a failure before the gate goes straight to the record", async () => {
  for (const [index, name] of TO_GATE.slice(0, -1).entries()) {
    assert.deepEqual(await stepsRun(fixWorkflow, { [name]: "failed" }), [...TO_GATE.slice(0, index + 1), "record_outcome"]);
  }
});

test("a dry run only picks and records", async () => {
  assert.deepEqual(await stepsRun((steps) => fixWorkflow(steps, { dryRun: true })), ["pick_issue", "record_outcome"]);
});

test("the report workflow writes the report", async () => {
  assert.deepEqual(await stepsRun(reportWorkflow), ["write_report"]);
});
