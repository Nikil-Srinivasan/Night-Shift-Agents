import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { defineStep } from "../core/step.js";
import { runSupervised } from "../tools/command.js";
import { clonePath, createGit } from "../tools/git.js";
import { isTest, oneLine } from "./fixer.js";
import { scenariosFor } from "./tester-scenarios.js";

const OUTPUT_CHARS = 1500;
const LISTED = 5; // How many changed scenarios or failing tests a note names; the rest are counted.
const VALUE_CHARS = 120;
const HARNESS = "test/__nightcrew_tester__.test.js";
const SCRIPT_FILE = /\.[cm]?[jt]sx?$/;

/**
 * How the Tester runs Jest in a worktree. `setup` installs the dependencies, as the target's own test
 * command does in its clean checkout. The commands take their paths from the environment, so no file
 * name is ever put into a shell command.
 */
export const JEST = {
  setup: (dir) => {
    if (existsSync(join(dir, "package-lock.json"))) return "npm ci --no-audit --no-fund";
    return existsSync(join(dir, "package.json")) ? "npm install --no-audit --no-fund" : null;
  },
  testFile: 'npx --no-install jest --ci --coverage=false --json --outputFile="$NIGHTCREW_OUTPUT" --runTestsByPath "$NIGHTCREW_FILE"',
  scenarios: 'npx --no-install jest --ci --coverage=false --runTestsByPath "$NIGHTCREW_FILE"',
};

/**
 * The Jest file that runs the scenarios inside the target, where Day.js and its plugins are built from
 * source. It is fixed text: the plugin names come from tester-scenarios.js, and the scenarios are read
 * from a file the Tester wrote.
 */
export function harness(plugins) {
  const extend = plugins.filter((name) => /^\w+$/.test(name)).map((name) => `dayjs.extend(load("../src/plugin/${name}"));`);
  return [
    "// Written by the Night Crew's Tester, in a throwaway worktree. It is never committed.",
    'const fs = require("fs");',
    "const load = (path) => { const found = require(path); return found.default || found; };",
    'const dayjs = load("../src/index");',
    ...extend,
    "const value = (code) => { try { return JSON.stringify(new Function(\"dayjs\", `return (${code});`)(dayjs)); } catch (error) { return `throws ${error.name}: ${error.message}`; } };",
    'test("night crew tester scenarios", () => {',
    '  const scenarios = JSON.parse(fs.readFileSync(process.env.NIGHTCREW_SCENARIOS, "utf8"));',
    "  const outputs = Object.fromEntries(scenarios.map(({ name, code }) => [name, String(value(code))]));",
    "  fs.writeFileSync(process.env.NIGHTCREW_OUTPUT, JSON.stringify(outputs));",
    "});",
    "",
  ].join("\n");
}

function readJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Uses Jest when the project does; runs scenarios when the project is Day.js. */
function projectOf(packageText) {
  const pkg = readJson(packageText ?? "");
  const jest = Boolean(pkg?.devDependencies?.jest || pkg?.dependencies?.jest || /\bjest\b/.test(pkg?.scripts?.test ?? ""));
  return { jest, dayjs: pkg?.name === "dayjs" };
}

/**
 * The checks a manual tester would make for this change, worked out from the changed files, the rule and
 * the project alone. No model is asked.
 */
export function planChecks({ files, rule, packageText }) {
  const { jest, dayjs } = projectOf(packageText);
  const tests = files.filter((file) => isTest(file) && SCRIPT_FILE.test(file));
  const testFiles = jest ? tests : [];
  const { scenarios, plugins, matched } = dayjs ? scenariosFor(files) : { scenarios: [], plugins: [], matched: [] };
  const notes = [];
  for (const file of testFiles) {
    notes.push(`${file} changed for ${rule ?? "the rule"}, so it is run alone on the base and on the fix: it must run the same number of tests or more, and every test that passed must still pass`);
  }
  if (tests.length > 0 && !jest) notes.push("the project does not use Jest, so no test file is run alone");
  if (dayjs) {
    const extra = matched.length > 0 ? `, with more for ${matched.join(", ")}, which the fix changed` : "";
    notes.push(`${scenarios.length} Day.js scenarios${extra} must give the same output on the base and on the fix`);
  } else {
    notes.push("the project is not Day.js, so no scenarios are run");
  }
  return { testFiles, scenarios, plugins, notes };
}

const checkCount = (plan) => plan.testFiles.length + (plan.scenarios.length > 0 ? 1 : 0);
const statusOf = ({ status }) => ({ succeeded: "passed", timed_out: "timed out" })[status] ?? "failed";
const outputOf = ({ stdout = "", stderr = "" }) => `${stdout}\n${stderr}`.trim().slice(-OUTPUT_CHARS);

/** What Jest's --json report says about the tests: how many ran, and which passed or failed, by full name. */
function testsIn(report) {
  if (!report || typeof report.numTotalTests !== "number") return { tests: null, passed: [], failed: [] };
  const results = (report.testResults ?? []).flatMap((file) => file.assertionResults ?? []);
  const named = (status) => results.filter((result) => result.status === status).map((result) => result.fullName ?? result.title);
  return { tests: report.numTotalTests, passed: named("passed"), failed: named("failed") };
}

/** Compares the checks on the base with those on the fix. A problem has `retry` when it says something about the fix. */
export function compareChecks(plan, base, fix) {
  const problems = [];
  const find = (side, name) => side.find((check) => check.name === name);
  const add = (text, retry = true) => problems.push({ text, retry });
  const passedLines = [];

  for (const [label, side] of [["base", base], ["fix", fix]]) {
    const setup = find(side, "setup");
    if (setup && setup.status !== "passed") add(`installing the dependencies ${setup.status} on the ${label}`, label === "fix" && setup.status === "failed");
  }
  for (const file of plan.testFiles) {
    const [before, after] = [find(base, file), find(fix, file)];
    if (!before || !after || before.status === "not run" || after.status === "not run") continue;
    if (before.status === "timed out" || after.status === "timed out") {
      add(`${file} ran out of time on the ${before.status === "timed out" ? "base" : "fix"}`, false);
      continue;
    }
    if (after.status === "absent") {
      add(`the fix removes ${file}`);
      continue;
    }
    if (after.tests === null) {
      add(`${file} did not run on the fix: ${oneLine(after.output).slice(-200)}`, before.tests !== null || before.status === "absent");
      continue;
    }
    const was = before.tests ?? 0;
    if (after.tests < was) add(`${file} runs ${plural(after.tests, "test")} on the fix but ${was} on the base: a fix must never remove tests`);
    const broken = before.passed.filter((name) => after.failed.includes(name));
    if (broken.length > 0) {
      const named = broken.slice(0, LISTED).map((name) => JSON.stringify(name)).join(", ");
      const more = broken.length > LISTED ? ` and ${broken.length - LISTED} more` : "";
      add(`${plural(broken.length, "test")} in ${file} passed on the base and fail on the fix: ${named}${more}`);
    }
    if (after.tests >= was && broken.length === 0) passedLines.push(`${file}: ${was} tests on the base, ${after.tests} on the fix, none newly failing`);
  }
  if (plan.scenarios.length > 0) {
    const [before, after] = [find(base, "scenarios"), find(fix, "scenarios")];
    if (before?.status === "timed out" || after?.status === "timed out") {
      add(`the scenarios ran out of time on the ${before?.status === "timed out" ? "base" : "fix"}`, false);
    } else if (before && after && before.status !== "not run" && after.status !== "not run") {
      if (!before.outputs) add(`the scenarios did not run on the base: ${oneLine(before.output).slice(-200)}`, false);
      else if (!after.outputs) add(`the scenarios did not run on the fix: ${oneLine(after.output).slice(-200)}`);
      else {
        const changed = plan.scenarios.filter(({ name }) => before.outputs[name] !== after.outputs[name]);
        const shown = (value) => JSON.stringify(String(value ?? "no output").slice(0, VALUE_CHARS));
        for (const { name } of changed.slice(0, LISTED)) {
          add(`scenario "${name}" gives ${shown(after.outputs[name])} on the fix but ${shown(before.outputs[name])} on the base`);
        }
        if (changed.length > LISTED) add(`${changed.length - LISTED} more scenarios give a different output`);
        if (changed.length === 0) passedLines.push(`all ${plan.scenarios.length} scenarios give the same output as on the base`);
      }
    }
  }
  return { problems, passedLines };
}

const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

/** The Tester's note, as a QA tester would write it: what was checked, what passed, and what changed. */
function qaNote(plan, { problems, passedLines }) {
  const checked = [
    ...plan.testFiles.map((file) => `${file}, run alone`),
    ...(plan.scenarios.length > 0 ? [`${plan.scenarios.length} Day.js scenarios`] : []),
  ];
  const verdict = problems.length === 0 ? "passed" : "rejected";
  return [
    `Tester's QA note: ${verdict}. The same checks ran on the base commit and on the fix, chosen without a model.`,
    `Checked: ${checked.length > 0 ? checked.join("; ") : `nothing to run (${plan.notes.join("; ")})`}`,
    `Passed: ${passedLines.length > 0 ? passedLines.join("; ") : "nothing"}`,
    `Changed: ${problems.length > 0 ? problems.map(({ text }) => text).join("; ") : "nothing"}`,
  ].join("\n");
}

/** `state.current` is the fix in progress. `runner` is replaced in tests. */
export function createTesterSteps({ config, state, root, runner = JEST }) {
  const clone = clonePath(root, config.targetRepo);
  const git = createGit(clone);
  const timeoutMs = (config.limits?.testTimeoutSeconds ?? 600) * 1000;
  const worktree = (side) => join(dirname(clone), "tester", `${state.current.issueKey}-${side}`);

  /** Removes the worktree and git's record of it. Repeating it, or a worktree a crash left half made, is fine. */
  async function closeWorktree(dir) {
    rmSync(dir, { recursive: true, force: true });
    await git(["worktree", "prune"]);
  }

  async function openWorktree(dir, sha) {
    await closeWorktree(dir);
    mkdirSync(dirname(dir), { recursive: true });
    await git(["worktree", "add", "--force", "--detach", dir, sha]);
    mkdirSync(join(dir, ".nightcrew"), { recursive: true });
  }

  const run = (dir, name, command, env = {}) =>
    runSupervised({ name: `tester-${name}`, command: "sh", args: ["-c", command], cwd: dir, env: { CI: "true", TZ: "UTC", ...env }, timeoutMs });

  async function runTestFile(dir, file, index) {
    if (!existsSync(join(dir, file))) return { name: file, kind: "test file", status: "absent", tests: 0, passed: [], failed: [], output: "" };
    const out = join(dir, ".nightcrew", `tests-${index}.json`);
    const result = await run(dir, "test-file", runner.testFile, { NIGHTCREW_FILE: file, NIGHTCREW_OUTPUT: out });
    const report = existsSync(out) ? readJson(readFileSync(out, "utf8")) : null;
    return { name: file, kind: "test file", status: statusOf(result), ...testsIn(report), output: outputOf(result) };
  }

  async function runScenarios(dir, plan) {
    const list = join(dir, ".nightcrew", "scenarios.json");
    const out = join(dir, ".nightcrew", "scenarios-output.json");
    writeFileSync(list, JSON.stringify(plan.scenarios));
    mkdirSync(dirname(join(dir, HARNESS)), { recursive: true });
    writeFileSync(join(dir, HARNESS), harness(plan.plugins));
    const result = await run(dir, "scenarios", runner.scenarios, { NIGHTCREW_FILE: HARNESS, NIGHTCREW_SCENARIOS: list, NIGHTCREW_OUTPUT: out });
    const outputs = existsSync(out) ? readJson(readFileSync(out, "utf8")) : null;
    return { name: "scenarios", kind: "scenarios", status: statusOf(result), outputs, output: outputOf(result) };
  }

  /** Runs the plan in a fresh worktree at `sha`, which is removed afterwards. A repeat after a crash starts over. */
  async function runChecks(side, sha) {
    const { testPlan: plan } = state.current;
    const checks = [];
    if (checkCount(plan) > 0) {
      const dir = worktree(side);
      await openWorktree(dir, sha);
      try {
        const setup = runner.setup(dir);
        const installed = setup ? await run(dir, "setup", setup) : null;
        if (installed && installed.exitCode !== 0) checks.push({ name: "setup", kind: "setup", status: statusOf(installed), output: outputOf(installed) });
        const ready = checks.length === 0;
        for (const [index, file] of plan.testFiles.entries()) {
          checks.push(ready ? await runTestFile(dir, file, index) : { name: file, kind: "test file", status: "not run" });
        }
        if (plan.scenarios.length > 0) checks.push(ready ? await runScenarios(dir, plan) : { name: "scenarios", kind: "scenarios", status: "not run" });
      } finally {
        await closeWorktree(dir);
      }
    }
    const count = (status) => checks.filter((check) => check.status === status).length;
    const tests = checks.reduce((sum, check) => sum + (check.tests ?? 0), 0);
    const log = { checks: checks.length, passed: count("passed"), failed: count("failed"), timed_out: count("timed out"), tests, sha: sha?.slice(0, 12) };
    return { status: "ok", checks, log };
  }

  return [
    defineStep({
      name: "plan_checks",
      description: "Choose the checks a manual tester would make for this change.",
      execute: async () => {
        const { files = [], rule, baseSha } = state.current;
        const packageText = baseSha ? await git(["show", `${baseSha}:package.json`]).catch(() => null) : null;
        const testPlan = planChecks({ files, rule, packageText });
        const log = { checks: checkCount(testPlan), test_files: testPlan.testFiles.length, scenarios: testPlan.scenarios.length };
        return { status: "ok", testPlan, log };
      },
    }),
    defineStep({
      name: "run_on_base",
      description: "Run the checks on the base commit, in a clean worktree.",
      execute: async () => {
        const { checks, ...result } = await runChecks("base", state.current.baseSha);
        return { ...result, baseChecks: checks };
      },
    }),
    defineStep({
      name: "run_on_fix",
      description: "Run the same checks on the fix, in a clean worktree.",
      execute: async () => {
        const { checks, ...result } = await runChecks("fix", state.current.commitSha);
        return { ...result, fixChecks: checks };
      },
    }),
    defineStep({
      name: "compare",
      description: "Pass the fix only if it changed nothing the checks can see, and write the QA note.",
      execute: () => {
        const { testPlan: plan, baseChecks = [], fixChecks = [] } = state.current;
        const found = compareChecks(plan, baseChecks, fixChecks);
        const testerNote = qaNote(plan, found);
        const log = { checks: checkCount(plan), problems: found.problems.length, note: testerNote.split("\n").slice(1).join(" | ") };
        if (found.problems.length === 0) return { status: "ok", testerNote, reason: null, log: { verdict: "passed", ...log } };
        const [first] = found.problems;
        // Only what says something about the fix goes back to Tirion: a timeout or a broken base says nothing.
        const aboutTheFix = found.problems.every(({ retry }) => retry);
        const reason = aboutTheFix ? `rejected by the Tester: ${first.text}` : `the Tester could not finish: ${first.text}`;
        const more = found.problems.length > 1 ? ` (and ${found.problems.length - 1} more)` : "";
        const feedback = aboutTheFix
          ? ["The Tester ran the same checks on the base commit and on your fix, and rejected the fix:", ...found.problems.map(({ text }) => `- ${text}`)].join("\n")
          : null;
        return { status: "failed", testerNote, reason, feedback, log: { verdict: "rejected", ...log, reason: `${reason}${more}` } };
      },
    }),
  ];
}
