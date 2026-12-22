import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fixPrompt } from "../src/agents/fixer.js";
import { createGatekeeperSteps } from "../src/agents/gatekeeper.js";
import { createScoutSteps } from "../src/agents/scout.js";
import { GROUPS, groupOf, scenariosFor, SMOKE_GROUPS } from "../src/agents/tester-scenarios.js";
import { createTesterSteps, harness, planChecks } from "../src/agents/tester.js";
import { createState } from "../src/core/state.js";
import { clonePath } from "../src/tools/git.js";
import { gitIn, sonarIssue, tempDir } from "./helpers.js";

const FAKE_JEST = join(import.meta.dirname, "fake-jest.js");
const RUNNER = {
  setup: () => null,
  testFile: `"${process.execPath}" "${FAKE_JEST}" tests`,
  scenarios: `"${process.execPath}" "${FAKE_JEST}" scenarios`,
};
const TEST_FILE = "test/plugin/duration.test.js";
const PACKAGE = JSON.stringify({ name: "dayjs", devDependencies: { jest: "29" } });
const TESTS = ['test("a", () => {});', 'test("b", () => {});', 'test("c", () => {});'];

/** A Day.js-like target whose fix commit holds `fix`: file name -> new contents, or null to delete it. */
function setup(t, { fix = {}, base = {}, limits = {}, pkg = PACKAGE, files = [TEST_FILE] } = {}) {
  const root = realpathSync(tempDir(t));
  const clone = clonePath(root, "owner/shop");
  mkdirSync(clone, { recursive: true });
  gitIn(clone, "init", "-q", "-b", "trunk");
  const write = (changes) => {
    for (const [file, text] of Object.entries(changes)) {
      if (text === null) rmSync(join(clone, file));
      else {
        mkdirSync(dirname(join(clone, file)), { recursive: true });
        writeFileSync(join(clone, file), text);
      }
    }
  };
  write({ "package.json": pkg, [TEST_FILE]: `${TESTS.join("\n")}\n`, ...base });
  gitIn(clone, "add", "-A");
  gitIn(clone, "commit", "-qm", "base");
  const baseSha = gitIn(clone, "rev-parse", "HEAD");
  gitIn(clone, "checkout", "-q", "-b", "nightcrew/KEY-1");
  write({ [TEST_FILE]: `${TESTS.join("\n")}\n// fixed\n`, ...fix });
  gitIn(clone, "add", "-A");
  gitIn(clone, "commit", "-qm", "fix");
  const commitSha = gitIn(clone, "rev-parse", "HEAD");

  const state = createState({ nightId: "2026-12-18", startedAt: "a", deadlineAt: "b" });
  state.current = { issueKey: "KEY-1", rule: "javascript:S8784", file: TEST_FILE, files, branch: "nightcrew/KEY-1", baseSha, commitSha };
  const config = { targetRepo: "owner/shop", limits: { testTimeoutSeconds: 30, ...limits } };
  const steps = createTesterSteps({ config, state, root, runner: RUNNER });
  const run = async (...names) => {
    const results = {};
    for (const name of names) {
      const { status, log, ...result } = await steps.find((step) => step.name === name).execute({});
      Object.assign(state.current, result);
      results[name] = { status, log, ...result };
    }
    return results;
  };
  return { root, clone, state, run, all: () => run("plan_checks", "run_on_base", "run_on_fix", "compare") };
}

test("a fix that keeps every test and every scenario passes, with a QA note, and leaves no worktree behind", async (t) => {
  const f = setup(t);
  const { plan_checks: plan, run_on_base: base, run_on_fix: fix, compare } = await f.all();
  assert.deepEqual(plan.log, { checks: 2, test_files: 1, scenarios: f.state.current.testPlan.scenarios.length });
  assert.deepEqual(f.state.current.testPlan.testFiles, [TEST_FILE]);
  assert.ok(f.state.current.testPlan.scenarios.some(({ name }) => name === "duration: duration parts"), "the changed plugin's own scenarios");
  assert.deepEqual(base.log, { checks: 2, passed: 2, failed: 0, timed_out: 0, tests: 3, sha: f.state.current.baseSha.slice(0, 12) });
  assert.equal(fix.log.passed, 2);
  const [file, scenarios] = fix.fixChecks;
  assert.deepEqual([file.name, file.status, file.tests, file.passed], [TEST_FILE, "passed", 3, ["a", "b", "c"]]);
  assert.match(file.output, /Tests: 0 failed, 3 total/);
  assert.equal(Object.keys(scenarios.outputs).length, f.state.current.testPlan.scenarios.length);
  assert.equal(compare.status, "ok");
  assert.equal(compare.reason, null);
  assert.equal(compare.log.verdict, "passed");
  const lines = compare.testerNote.split("\n");
  assert.match(lines[0], /^Tester's QA note: passed\. The same checks ran on the base commit and on the fix, chosen without a model\.$/);
  assert.match(lines[1], /^Checked: test\/plugin\/duration\.test\.js, run alone; \d+ Day\.js scenarios$/);
  assert.match(lines[2], /^Passed: test\/plugin\/duration\.test\.js: 3 tests on the base, 3 on the fix, none newly failing; all \d+ scenarios give the same output as on the base$/);
  assert.equal(lines[3], "Changed: nothing");
  assert.deepEqual(readdirSync(join(dirname(f.clone), "tester")), []);
  assert.equal(gitIn(f.clone, "worktree", "list").split("\n").length, 1);
});

test("a scenario whose output changed fails testing, and its feedback names the scenario", async (t) => {
  const f = setup(t, { fix: { "behaviour.json": JSON.stringify({ "core: diff in days": "59", "duration: duration in words": '"a day"' }) } });
  const { compare } = await f.all();
  assert.equal(compare.status, "failed");
  assert.equal(compare.reason, 'rejected by the Tester: scenario "core: diff in days" gives "59" on the fix but "\\"same\\"" on the base');
  assert.match(compare.feedback, /^The Tester ran the same checks on the base commit and on your fix, and rejected the fix:\n- scenario "core: diff in days" .*\n- scenario "duration: duration in words" gives /);
  assert.match(compare.log.reason, / \(and 1 more\)$/);
  assert.match(compare.testerNote, /^Tester's QA note: rejected\./);
  assert.match(compare.testerNote, /^Passed: test\/plugin\/duration\.test\.js: 3 tests/m);
});

test("a fix that runs fewer tests fails testing: a fix must never silently remove tests", async (t) => {
  const f = setup(t, { fix: { [TEST_FILE]: `${TESTS.slice(0, 2).join("\n")}\n` } });
  const { compare } = await f.all();
  assert.equal(compare.status, "failed");
  assert.equal(compare.reason, `rejected by the Tester: ${TEST_FILE} runs 2 tests on the fix but 3 on the base: a fix must never remove tests`);
  assert.ok(compare.feedback);
  // More tests than before is fine.
  const more = setup(t, { fix: { [TEST_FILE]: `${[...TESTS, 'test("d", () => {});'].join("\n")}\n` } });
  assert.equal((await more.all()).compare.status, "ok");
});

test("a test that passed on the base and fails on the fix fails testing; one that already failed does not", async (t) => {
  const failing = 'test("c", () => {}); // FAIL';
  const f = setup(t, {
    base: { [TEST_FILE]: `${[...TESTS.slice(0, 2), failing].join("\n")}\n` },
    fix: { [TEST_FILE]: `${['test("a", () => {});', 'test("b", () => {}); // FAIL', failing].join("\n")}\n` },
  });
  const { run_on_base: base, compare } = await f.all();
  assert.equal(base.baseChecks[0].status, "failed");
  assert.deepEqual(base.baseChecks[0].failed, ["c"]);
  assert.equal(compare.reason, `rejected by the Tester: 1 test in ${TEST_FILE} passed on the base and fail on the fix: "b"`);
  assert.doesNotMatch(compare.feedback, /"c"/);
});

test("a check that runs out of time fails testing without feedback, since it says nothing about the fix", async (t) => {
  const f = setup(t, { limits: { testTimeoutSeconds: 1 }, fix: { [TEST_FILE]: `${TESTS.join("\n")}\n// SLEEP\n` } });
  const { run_on_fix: fix, compare } = await f.all();
  assert.equal(fix.fixChecks[0].status, "timed out");
  assert.equal(fix.log.timed_out, 1);
  assert.equal(compare.status, "failed");
  assert.equal(compare.reason, `the Tester could not finish: ${TEST_FILE} ran out of time on the fix`);
  assert.equal(compare.feedback, null);
  assert.equal(gitIn(f.clone, "worktree", "list").split("\n").length, 1, "the worktree is removed after a timeout too");
});

test("scenarios that cannot run, or a setup that fails, are told apart by side", async (t) => {
  const broken = setup(t, { fix: { "behaviour.json": JSON.stringify({ BROKEN: true }) } });
  const { compare } = await broken.all();
  assert.match(compare.reason, /^rejected by the Tester: the scenarios did not run on the fix: .*SyntaxError/);
  const baseBroken = setup(t, { base: { "behaviour.json": JSON.stringify({ BROKEN: true }) }, fix: { "behaviour.json": "{}" } });
  assert.match((await baseBroken.all()).compare.reason, /^the Tester could not finish: the scenarios did not run on the base/);

  const f = setup(t);
  const steps = createTesterSteps({
    config: { targetRepo: "owner/shop", limits: { testTimeoutSeconds: 30 } },
    state: f.state,
    root: f.root,
    runner: { ...RUNNER, setup: (dir) => (existsSync(join(dir, "behaviour.json")) ? "exit 3" : "true") },
  });
  writeFileSync(join(f.clone, "behaviour.json"), "{}");
  gitIn(f.clone, "add", "-A");
  gitIn(f.clone, "commit", "-qm", "breaks the install");
  f.state.current.commitSha = gitIn(f.clone, "rev-parse", "HEAD");
  for (const name of ["plan_checks", "run_on_base", "run_on_fix", "compare"]) {
    const { status, log, ...result } = await steps.find((step) => step.name === name).execute({});
    Object.assign(f.state.current, result, { status, log });
  }
  assert.deepEqual(f.state.current.fixChecks.map(({ name, status }) => [name, status]), [["setup", "failed"], [TEST_FILE, "not run"], ["scenarios", "not run"]]);
  assert.equal(f.state.current.reason, "rejected by the Tester: installing the dependencies failed on the fix");
});

test("a project that is neither Jest nor Day.js gets no checks, and passes without a worktree", async (t) => {
  const f = setup(t, { pkg: "{}", files: ["cart.js"] });
  const { run_on_base: base, compare } = await f.all();
  assert.deepEqual(base.log.checks, 0);
  assert.equal(compare.status, "ok");
  assert.match(compare.testerNote, /^Checked: nothing to run \(the project is not Day\.js, so no scenarios are run\)$/m);
  assert.equal(existsSync(join(dirname(f.clone), "tester")), false);
});

test("a rejection reaches the Fixer's next try through the same retry path as the tests and the gate, once", async (t) => {
  const f = setup(t, { fix: { [TEST_FILE]: `${TESTS.slice(0, 1).join("\n")}\n` } });
  await f.all();
  const gatekeeper = createGatekeeperSteps({ config: {}, state: f.state, root: f.root, sonar: {}, github: {} });
  const record = () => gatekeeper.find((step) => step.name === "record_outcome").execute({});
  assert.equal((await record()).log.reason, `rejected by the Tester: ${TEST_FILE} runs 1 test on the fix but 3 on the base: a fix must never remove tests`);
  const scout = createScoutSteps({ sonar: { searchOpenIssues: async () => [sonarIssue("KEY-1")] }, state: f.state, dryRun: false, memory: null });
  const picked = await scout[0].execute({});
  assert.equal(picked.log.retry, true);
  assert.match(picked.retryFeedback, /^The Tester ran the same checks on the base commit and on your fix, and rejected the fix:\n- test\/plugin\/duration\.test\.js runs 1 test on/);
  assert.match(fixPrompt({ ...picked, startLine: 3, endLine: 3 }), /An earlier fix of this issue was rejected[\s\S]*The Tester ran the same checks/);
  // The second rejection ends it: MAX_TRIES, as for the tests and the gate.
  f.state.current = { ...f.state.current, ...picked };
  await f.run("compare");
  await record();
  assert.equal(f.state.attempted["KEY-1"].tries, 2);
  assert.equal((await scout[0].execute({})).status, "none");
});

test("each step can be repeated after a crash: a worktree left behind is replaced", async (t) => {
  const f = setup(t);
  await f.run("plan_checks");
  const left = join(dirname(f.clone), "tester", "KEY-1-base");
  gitIn(f.clone, "worktree", "add", "--detach", left, f.state.current.baseSha);
  writeFileSync(join(left, "leftover"), "x");
  const { run_on_base: base } = await f.run("run_on_base", "run_on_base");
  assert.equal(base.log.passed, 2);
  assert.equal(existsSync(left), false);
});

test("the plan follows the changed files: the changed test file, the smoke set, and the changed plugin's scenarios", () => {
  assert.equal(groupOf("src/plugin/utc/index.js"), "utc");
  assert.equal(groupOf("test/plugin/relativeTime.test.js"), "relativeTime");
  assert.equal(groupOf("src/utils.js"), "core");
  assert.equal(groupOf("src/plugin/unknownPlugin/index.js"), null);
  assert.equal(groupOf("README.md"), null);
  const smoke = scenariosFor([]);
  assert.equal(smoke.scenarios.length, SMOKE_GROUPS.reduce((sum, group) => sum + GROUPS[group].smoke.length, 0));
  assert.deepEqual(smoke.plugins, ["duration", "relativeTime", "utc", "customParseFormat"]);
  const weeks = scenariosFor(["src/plugin/weekOfYear/index.js"]);
  assert.ok(weeks.plugins.includes("weekOfYear"));
  assert.ok(weeks.scenarios.some(({ name }) => name === "weekOfYear: week of the year"));
  for (const { name, code } of Object.values(GROUPS).flatMap(({ smoke: s, more }) => [...s, ...more])) {
    assert.doesNotMatch(code, /dayjs\(\)/, `${name} must not depend on the time it runs`);
  }
  const plan = planChecks({ files: ["src/plugin/utc/index.js", "test/a.test.js", "docs/a.md"], rule: "javascript:S1", packageText: PACKAGE });
  assert.deepEqual(plan.testFiles, ["test/a.test.js"]);
  assert.match(plan.notes[0], /^test\/a\.test\.js changed for javascript:S1, so it is run alone/);
  const noJest = planChecks({ files: ["test/a.test.js"], rule: "r", packageText: JSON.stringify({ name: "x" }) });
  assert.deepEqual(noJest.testFiles, []);
  assert.deepEqual(noJest.notes, ["the project does not use Jest, so no test file is run alone", "the project is not Day.js, so no scenarios are run"]);
  assert.deepEqual(planChecks({ files: [], rule: null, packageText: "not json" }).scenarios, []);
});

test("the scenario harness is fixed text: only plugin names from the scenario file reach it", () => {
  const text = harness(["duration", "../../evil", "utc"]);
  assert.match(text, /dayjs\.extend\(load\("\.\.\/src\/plugin\/duration"\)\);\ndayjs\.extend\(load\("\.\.\/src\/plugin\/utc"\)\);/);
  assert.doesNotMatch(text, /evil/);
  assert.match(text, /process\.env\.NIGHTCREW_SCENARIOS/);
  assert.equal(readFileSync(FAKE_JEST, "utf8").includes("NIGHTCREW_OUTPUT"), true);
});
