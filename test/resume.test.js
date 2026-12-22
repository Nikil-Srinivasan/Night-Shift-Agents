import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadState, saveState } from "../src/core/state.js";
import { tempDir } from "./helpers.js";
import { nightWithOneIssue, readEffects } from "./night-child.js";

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
// The review of the ready pull request, between the gate and the merge.
const REVIEWED = [...TO_GATE, "read_change", "review_change", "post_review"];
const MERGED = [...REVIEWED, "merge_pr", "confirm_on_main", "record_outcome"];
const CLOSED = [...TO_GATE, "close_pr", "record_outcome"];
// After the only fix, Scout finds nothing and the report is written.
const ENDING = ["pick_issue", "record_outcome", "check_main_gate", "write_report", "post_report"];

const statePath = (root) => join(root, "state", "progress.json");

function crashDuring(root, step, gate = "ok") {
  const child = spawnSync(process.execPath, [join(import.meta.dirname, "night-child.js"), root, gate, step], {
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(child.signal, "SIGKILL", child.stderr);
}

function readLog(root) {
  const files = readdirSync(join(root, "runs"));
  assert.equal(files.length, 1);
  return readFileSync(join(root, "runs", files[0]), "utf8").trimEnd().split("\n");
}

const crashes = [
  ...MERGED.map((step) => [step, "ok", MERGED]),
  ["close_pr", "failed", CLOSED],
  ["check_main_gate", "ok", MERGED],
  ["write_report", "ok", MERGED],
  ["post_report", "ok", MERGED],
];
for (const [step, gate, path] of crashes) {
  test(`killed during ${step}: only that step runs again`, async (t) => {
    const root = tempDir(t);
    crashDuring(root, step, gate);
    const before = loadState(statePath(root));
    assert.equal(before.status, "running");

    const state = await nightWithOneIssue(root, { gate });

    const uninterrupted = [...path, ...ENDING];
    const at = uninterrupted.indexOf(step);
    assert.deepEqual(readEffects(root), [...uninterrupted.slice(0, at + 1), ...uninterrupted.slice(at)]);
    assert.equal(state.status, "finished");
    assert.equal(state.totals.fixesStarted, 1);
    assert.equal(state.deadlineAt, before.deadlineAt);

    const log = readLog(root);
    const picked = step !== "pick_issue" && path.includes(step);
    const message = `resumed at step ${step}${picked ? " of issue KEY-1" : ""}`;
    assert.equal(log.filter((line) => line.includes(`event=resume message="${message}"`)).length, 1);
    log.forEach((line, index) => assert.match(line, new RegExp(`^\\d{4}-\\d\\d-\\d\\dT[\\d:.]+Z seq=${index + 1} `)));
    const logged = log.map((line) => / step=(\w+)/.exec(line)?.[1]).filter(Boolean);
    assert.deepEqual(logged, uninterrupted);
    assert.equal(existsSync(join(root, "state", "night.lock")), false);
  });
}

test("a night can be killed more than once", async (t) => {
  const root = tempDir(t);
  crashDuring(root, "run_tirion");
  crashDuring(root, "run_tirion");
  crashDuring(root, "merge_pr");
  const state = await nightWithOneIssue(root);
  const calls = readEffects(root);
  assert.equal(calls.filter((name) => name === "run_tirion").length, 3);
  assert.equal(calls.filter((name) => name === "merge_pr").length, 2);
  assert.equal(calls.filter((name) => name === "commit_fix").length, 1);
  assert.equal(state.totals.fixesStarted, 1);
  assert.equal(readLog(root).filter((line) => line.includes("event=resume")).length, 3);
});

test("a log line lost in the crash is restored", async (t) => {
  const root = tempDir(t);
  crashDuring(root, "run_tests");
  const { nightId, log } = loadState(statePath(root));
  const path = join(root, "runs", `night-shift-${nightId}.log`);
  const intact = readFileSync(path, "utf8");
  writeFileSync(path, intact.slice(0, -20));
  await nightWithOneIssue(root);
  assert.ok(readFileSync(path, "utf8").startsWith(intact));
  assert.equal(readLog(root).filter((line) => line === log.lastLine).length, 1);
});

test("a STOP file keeps an unfinished fix waiting, untouched", async (t) => {
  const root = tempDir(t);
  crashDuring(root, "push_branch");
  const before = loadState(statePath(root));
  writeFileSync(join(root, "STOP"), "");
  await assert.rejects(nightWithOneIssue(root), /Delete STOP/);
  assert.deepEqual(loadState(statePath(root)), before);
  assert.equal(readEffects(root).filter((name) => name === "push_branch").length, 1);
});

for (const step of MERGED.slice(0, -1)) {
  test(`STOP during ${step}: that step finishes, the report is written, and the next run continues`, async (t) => {
    const root = tempDir(t);
    const done = MERGED.slice(0, MERGED.indexOf(step) + 1);
    const next = MERGED[done.length];
    const report = ENDING.slice(2);
    const paused = await nightWithOneIssue(root, { stopAt: step });
    assert.equal(paused.status, "paused");
    assert.equal(paused.stopReason, "STOP file");
    assert.equal(paused.faultsInARow, 0);
    assert.deepEqual(readEffects(root), [...done, ...report]);
    assert.match(readLog(root).join("\n"), new RegExp(`event=stop reason="STOP file" issue=KEY-1 paused_before=${next}$`, "m"));

    const before = loadState(statePath(root));
    await assert.rejects(nightWithOneIssue(root), /Delete STOP/);
    assert.deepEqual(loadState(statePath(root)), before);

    rmSync(join(root, "STOP"));
    const state = await nightWithOneIssue(root);
    assert.equal(state.status, "finished");
    assert.equal(state.paused, null);
    assert.equal(state.totals.fixesStarted, 1);
    assert.equal(state.deadlineAt, paused.deadlineAt);
    assert.deepEqual(readEffects(root), [...done, ...report, ...MERGED.slice(done.length), ...ENDING]);
    assert.ok(readLog(root).some((line) => line.includes(`resumed at step ${next} of issue KEY-1`)));
  });
}

test("STOP during the last step of a fix leaves nothing paused", async (t) => {
  const root = tempDir(t);
  const state = await nightWithOneIssue(root, { stopAt: "record_outcome" });
  assert.equal(state.status, "finished");
  assert.equal(state.stopReason, "STOP file");
  assert.deepEqual(readEffects(root), [...MERGED, ...ENDING.slice(2)]);
});

test("a fix whose workflow changed is recorded as failed, not run again", async (t) => {
  const root = tempDir(t);
  crashDuring(root, "run_tests");
  const saved = loadState(statePath(root));
  saved.checkpoint.graphFingerprint = "changed";
  saved.checkpoint.state.graphFingerprint = "changed";
  saveState(statePath(root), saved);
  const state = await nightWithOneIssue(root);
  assert.deepEqual(state.attempted["KEY-1"], {
    nightId: saved.nightId,
    outcome: "failed",
    reason: "cannot resume",
    prNumber: null,
  });
  assert.equal(state.totals.failed, 1);
  assert.match(readLog(root).join("\n"), /event=fault .*issue=KEY-1 error="cannot resume: /);
});
