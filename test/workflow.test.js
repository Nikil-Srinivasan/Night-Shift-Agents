import assert from "node:assert/strict";
import { test } from "node:test";
import { createHandoffs } from "../src/core/handoff.js";
import { openMemory } from "../src/core/memory.js";
import { pendingStep } from "../src/core/state.js";
import { createRunner, crewStepIds, fixWorkflow, handoffSteps, reportWorkflow } from "../src/core/workflow.js";
import { CREW_STEPS, fakeCrew, tempDir } from "./helpers.js";

const CREW_NAMES = new Set(CREW_STEPS);

/** The fake crew and its handoffs. `current` stands in for the fix that runNight keeps in its state. */
function setup(t, results, current = { issueKey: "KEY", branch: "night-shift/KEY", files: ["src/a.js"] }) {
  const crew = fakeCrew(results);
  const handoffs = createHandoffs({ current });
  const tools = [...Object.values(crew).flat(), ...handoffSteps(handoffs)];
  const memory = openMemory(tempDir(t));
  return { crew, handoffs, runnerWith: (onEvent) => createRunner(tools, onEvent, { memory }) };
}

/** Collects the crew steps that finished, in order, from inside the agents' workflows too. */
const crewStepsOf = (into) => (event) => {
  if (event.kind === "workflow.step.finished" && CREW_NAMES.has(event.step.nodeId)) into.push(event.step.nodeId);
};

async function stepsRun(t, build, results) {
  const ran = [];
  const { crew, handoffs, runnerWith } = setup(t, results);
  const run = await runnerWith(crewStepsOf(ran)).run(build(crew, handoffs), { input: {} });
  assert.equal(run.status, "succeeded");
  return ran;
}

const fix = (crew, handoffs) => fixWorkflow(crew, handoffs);

const TO_GATE = [
  "pick_issue",
  "prepare_branch",
  "run_tirion",
  "run_tests",
  "commit_fix",
  "plan_checks",
  "run_on_base",
  "run_on_fix",
  "compare",
  "push_branch",
  "open_pr",
  "wait_for_gate",
];

test("a passing gate merges and confirms", async (t) => {
  assert.deepEqual(await stepsRun(t, fix), [...TO_GATE, "merge_pr", "confirm_on_main", "record_outcome"]);
});

test("a failing gate closes the PR and never merges", async (t) => {
  assert.deepEqual(await stepsRun(t, fix, { wait_for_gate: "failed" }), [...TO_GATE, "close_pr", "record_outcome"]);
});

test("a refused merge closes the PR", async (t) => {
  assert.deepEqual(await stepsRun(t, fix, { merge_pr: "failed" }), [...TO_GATE, "merge_pr", "close_pr", "record_outcome"]);
});

test("a failure before the gate goes straight to the record", async (t) => {
  for (const [index, name] of TO_GATE.slice(0, -1).entries()) {
    assert.deepEqual(await stepsRun(t, fix, { [name]: "failed" }), [...TO_GATE.slice(0, index + 1), "record_outcome"]);
  }
});

test("a dry run only picks and records", async (t) => {
  for (const listed of ["listed", "none"]) {
    const ran = await stepsRun(t, (crew, handoffs) => fixWorkflow(crew, handoffs, { dryRun: true }), { pick_issue: listed });
    assert.deepEqual(ran, ["pick_issue", "record_outcome"]);
  }
});

test("each agent runs in its own workflow, inside the fix workflow", (t) => {
  const { crew, handoffs } = setup(t);
  const agents = fixWorkflow(crew, handoffs).nodes.filter(({ kind }) => kind === "workflow");
  assert.deepEqual(
    agents.map(({ id }) => id),
    ["scout", "fixer", "tester", "gatekeeper"],
  );
  const inside = (agent) => agents.find(({ id }) => id === agent).config.workflow.nodes.map(({ id }) => id);
  assert.deepEqual(inside("scout"), ["input", "pick_issue", "handoff", "final"]);
  assert.deepEqual(inside("fixer"), ["input", "receive", "prepare_branch", "run_tirion", "run_tests", "commit_fix", "handoff", "final"]);
  assert.deepEqual(inside("tester"), ["input", "receive", "plan_checks", "run_on_base", "run_on_fix", "compare", "handoff", "final"]);
  assert.equal(inside("gatekeeper")[1], "receive");
  assert.deepEqual(crewStepIds().slice(5, 9), ["tester:plan_checks", "tester:run_on_base", "tester:run_on_fix", "tester:compare"]);
  assert.ok(!crewStepIds({ dryRun: true }).some((id) => id.startsWith("tester:")));
  assert.deepEqual(crewStepIds().slice(0, 3), ["scout:pick_issue", "fixer:prepare_branch", "fixer:run_tirion"]);
  assert.ok(!crewStepIds({ dryRun: true }).some((id) => id.startsWith("fixer:")));
});

/** What each agent's workflow was started with, by agent: the handoff its `receive` step checks. */
async function handoffsOf(t, results, current) {
  const handed = {};
  const { crew, handoffs, runnerWith } = setup(t, results, current);
  const run = await runnerWith((event) => {
    if (event.kind === "workflow.step.finished" && event.step.kind === "input" && event.path?.length === 1) {
      handed[event.path[0]] = event.step.output;
    }
  }).run(fixWorkflow(crew, handoffs), { input: {} });
  return { run, handed };
}

test("Scout hands the Fixer the issue, the Fixer hands the Tester its commit, and the Tester hands it on with its QA note", async (t) => {
  const issue = {
    issueKey: "KEY",
    rule: "javascript:S1481",
    message: "Remove it.",
    severity: "MEDIUM",
    effort: "5min",
    file: "src/a.js",
    startLine: 3,
    endLine: 3,
  };
  const pastTries = [{ nightId: "2026-12-20", tries: 1, outcome: "closed", reason: "quality gate ERROR", lastStep: "close_pr" }];
  const results = {
    pick_issue: () => ({ status: "ok", log: { rule: issue.rule }, ...issue, pastTries }),
    commit_fix: () => ({ status: "ok", commitSha: "c0ffee" }),
  };
  const current = { issueKey: "KEY", branch: "night-shift/KEY", files: ["src/a.js"], commitSha: "c0ffee", testerNote: "Tester's QA note: passed." };
  const { run, handed } = await handoffsOf(t, results, current);
  assert.equal(run.status, "succeeded");
  assert.deepEqual(handed.fixer, { from: "scout", to: "fixer", status: "ok", issue: { ...issue, retry: false }, pastTries });
  assert.deepEqual(handed.gatekeeper, {
    from: "tester",
    to: "gatekeeper",
    status: "ok",
    issueKey: "KEY",
    branch: "night-shift/KEY",
    baseSha: null,
    commitSha: "c0ffee",
    files: ["src/a.js"],
    testing: "passed",
    qaNote: "Tester's QA note: passed.",
    reason: null,
  });
  assert.deepEqual(handed.tester, {
    from: "fixer",
    to: "tester",
    status: "ok",
    issueKey: "KEY",
    branch: "night-shift/KEY",
    baseSha: null,
    commitSha: "c0ffee",
    files: ["src/a.js"],
    tests: "passed",
    reason: null,
  });
});

test("a failed fix is handed over with its reason, and nothing picked goes straight to the Gatekeeper", async (t) => {
  const reason = "tests failed (exit 1)";
  const failed = await handoffsOf(t, { run_tests: () => ({ status: "failed", reason }) }, { issueKey: "KEY", files: [], reason });
  assert.equal(failed.handed.tester.status, "failed");
  assert.equal(failed.handed.tester.tests, "failed");
  assert.equal(failed.handed.tester.reason, reason);
  assert.equal(failed.handed.tester.commitSha, null);
  // The Tester has nothing to test, so it hands the Fixer's reason on, untested.
  assert.deepEqual(
    [failed.handed.gatekeeper.status, failed.handed.gatekeeper.testing, failed.handed.gatekeeper.reason, failed.handed.gatekeeper.commitSha],
    ["failed", "not run", reason, null],
  );
  const slow = await handoffsOf(t, { run_tests: () => ({ status: "failed", reason: "tests ran out of time" }) });
  assert.equal(slow.handed.tester.tests, "timed out");
  const early = await handoffsOf(t, { run_tirion: () => ({ status: "failed", reason: "Tirion changed nothing" }) });
  assert.equal(early.handed.tester.tests, "not run");

  const rejected = "rejected by the Tester: scenario x changed";
  const tested = await handoffsOf(t, { compare: () => ({ status: "failed", reason: rejected }) }, { issueKey: "KEY", files: [], commitSha: "c0ffee", testerNote: "note" });
  assert.deepEqual(
    [tested.handed.gatekeeper.status, tested.handed.gatekeeper.testing, tested.handed.gatekeeper.reason, tested.handed.gatekeeper.commitSha, tested.handed.gatekeeper.qaNote],
    ["failed", "rejected", rejected, null, "note"],
  );

  const none = await handoffsOf(t, { pick_issue: "none" });
  assert.equal(none.handed.fixer, undefined);
  assert.deepEqual(none.handed.gatekeeper, { from: "scout", to: "gatekeeper", status: "none", issue: null });
});

test("a handoff that does not fit its type fails the run before the next agent starts", async (t) => {
  const ran = [];
  const { crew, handoffs, runnerWith } = setup(t, { pick_issue: () => ({ status: "ok" }) });
  const run = await runnerWith(crewStepsOf(ran)).run(fixWorkflow(crew, handoffs), { input: {} });
  assert.equal(run.status, "failed");
  assert.deepEqual(ran, ["pick_issue"]);

  // The Fixer's handoff names no issue when the fix in progress was lost.
  const lost = await handoffsOf(t, {}, {});
  assert.equal(lost.run.status, "failed");
  assert.equal(lost.handed.tester.issueKey, undefined);
  assert.equal(lost.handed.gatekeeper, undefined);
});

test("a resume from any saved checkpoint runs only the steps after it", async (t) => {
  const { crew, handoffs, runnerWith } = setup(t);
  const workflow = fixWorkflow(crew, handoffs);
  const done = [];
  const checkpoints = [];
  await runnerWith((event) => {
    crewStepsOf(done)(event);
    if (event.kind === "workflow.checkpointed") checkpoints.push({ checkpoint: JSON.parse(JSON.stringify(event.checkpoint)), done: [...done] });
  }).run(workflow, { input: {} });
  assert.equal(checkpoints.at(-1).checkpoint.phase, "finished");
  const path = [...TO_GATE, "merge_pr", "confirm_on_main", "record_outcome"];
  // The fix workflow is checkpointed after every crew step, also those inside the agents' workflows.
  for (const step of path) assert.ok(checkpoints.some(({ done: finished }) => finished.at(-1) === step), step);
  for (const { checkpoint, done: finished } of checkpoints) {
    const ran = [];
    const run = await runnerWith(crewStepsOf(ran)).resume(workflow, { input: {} }, { checkpoint });
    assert.equal(run.status, "succeeded");
    assert.deepEqual(ran, path.slice(finished.length));
    if (CREW_NAMES.has(pendingStep(checkpoint))) assert.equal(pendingStep(checkpoint), ran[0]);
    assert.equal(run.steps.find((step) => step.nodeId === "scout").output.status, "ok");
  }
});

test("the report workflow writes the report", async (t) => {
  const report = (dryRun) => (crew) => reportWorkflow(Object.values(crew).flat(), { dryRun });
  assert.deepEqual(await stepsRun(t, report(false)), ["check_main_gate", "write_report", "post_report"]);
  assert.deepEqual(await stepsRun(t, report(true)), ["write_report"]);
});
