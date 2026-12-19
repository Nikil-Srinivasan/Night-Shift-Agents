import assert from "node:assert/strict";
import { test } from "node:test";
import { createScoutSteps, formatPicks } from "../src/agents/scout.js";
import { sonarIssue } from "./helpers.js";

function pick(issues, { attempted = {}, dryRun = false } = {}) {
  const [step] = createScoutSteps({ sonar: { searchOpenIssues: async () => issues }, state: { attempted }, dryRun });
  return step.execute({});
}

/** Checks that Scout would pick the issues in the given order, whatever order they arrive in. */
async function assertOrder(issues) {
  for (const input of [issues, issues.toReversed()]) {
    const { picks } = await pick(input, { dryRun: true });
    assert.deepEqual(picks.map((issue) => issue.issueKey), issues.map((issue) => issue.key));
  }
}

const impacts = (...severities) => severities.map((severity) => ({ softwareQuality: "SECURITY", severity }));
const lines = (startLine, endLine) => ({ startLine, endLine });

test("the highest impact decides first, with the old severity as fallback", async () => {
  await assertOrder([
    sonarIssue("E", { impacts: impacts("LOW", "BLOCKER"), effort: "3h" }),
    sonarIssue("D", { impacts: [], severity: "CRITICAL", effort: "2h" }),
    sonarIssue("C", { impacts: impacts("MEDIUM"), severity: "BLOCKER", effort: "1h" }),
    sonarIssue("B", { impacts: undefined, severity: "MINOR" }),
    sonarIssue("A", { impacts: impacts("INFO"), effort: "1min" }),
  ]);
});

test("within a severity, the smallest effort goes first and unknown effort last", async () => {
  await assertOrder([
    sonarIssue("E", { effort: "50min" }),
    sonarIssue("D", { effort: "1h30min" }),
    sonarIssue("C", { effort: "1d" }),
    sonarIssue("A", { effort: "0min" }),
    sonarIssue("B", { effort: undefined }),
  ]);
});

test("with equal effort, fewer lines go first, then the key decides", async () => {
  await assertOrder([
    sonarIssue("C", { textRange: lines(90, 90) }),
    sonarIssue("A", { textRange: lines(1, 4) }),
    sonarIssue("B", { textRange: lines(1, 4) }),
    sonarIssue("0", { textRange: undefined }),
  ]);
});

test("the picked issue carries what the Fixer needs and what the log shows", async () => {
  const issues = [
    sonarIssue("TRIED", { effort: "1min" }),
    sonarIssue("LATER", { effort: "1h" }),
    sonarIssue("NEXT", { textRange: lines(3, 5) }),
  ];
  assert.deepEqual(await pick(issues, { attempted: { TRIED: { outcome: "closed" } } }), {
    status: "ok",
    log: { rule: "javascript:S1481", severity: "MEDIUM", effort: "5min", file: "src/a.js", line: 3, candidates: 2, skipped: 1 },
    issueKey: "NEXT",
    rule: "javascript:S1481",
    message: "Remove it.",
    severity: "MEDIUM",
    effort: "5min",
    file: "src/a.js",
    startLine: 3,
    endLine: 5,
  });
});

test("nothing is picked when every issue was tried", async () => {
  for (const dryRun of [true, false]) {
    assert.deepEqual(await pick([sonarIssue("A")], { attempted: { A: {} }, dryRun }), {
      status: "none",
      log: { candidates: 0, skipped: 1 },
    });
  }
});

test("issues in files the Fixer may not change are skipped", async () => {
  const files = [".github/workflows/ci.yml", "sonar-project.properties", "app/.env.local"];
  const blocked = files.map((file, index) => sonarIssue(`P${index}`, { component: `proj:${file}`, effort: "1min" }));
  const { issueKey, log } = await pick([...blocked, sonarIssue("NEXT", { effort: "1h" })]);
  assert.equal(issueKey, "NEXT");
  assert.deepEqual([log.candidates, log.skipped], [1, 3]);
  assert.deepEqual(await pick(blocked), { status: "none", log: { candidates: 0, skipped: 3 } });
});

test("listed issues take one line each, even with a hostile message", async () => {
  const { picks } = await pick(
    [sonarIssue("A", { message: "one\n\u001b[2Jtwo" }), sonarIssue("B", { textRange: undefined, effort: undefined })],
    { dryRun: true },
  );
  assert.deepEqual(formatPicks(picks), [
    String.raw`1. MEDIUM javascript:S1481 src/a.js:3 effort=5min A "one\n\u001b[2Jtwo"`,
    '2. MEDIUM javascript:S1481 src/a.js effort=unknown B "Remove it."',
  ]);
});
