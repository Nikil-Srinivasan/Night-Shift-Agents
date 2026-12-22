import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadState } from "../src/core/state.js";
import { startServices } from "./fake-services.js";
import { gitIn, sonarIssue, tempDir } from "./helpers.js";

const CHILD = join(import.meta.dirname, "crew-child.js");
const FAKE_TIRION = join(import.meta.dirname, "fake-tirion.js");
const ENV = [
  "SONAR_TOKEN=fake-sonar",
  "SONAR_ORG=org",
  "SONAR_PROJECT_KEY=proj",
  "SONAR_REGION=eu",
  "GITHUB_TOKEN=fake-github",
  "TARGET_REPO=owner/shop",
  "TARGET_TEST_COMMAND='test -s cart.js'",
].join("\n");

test("the whole crew finishes a night in which it is killed three times, and does nothing twice", async (t) => {
  const root = realpathSync(tempDir(t));
  writeFileSync(join(root, ".env"), ENV);
  const source = join(root, "source");
  const remote = join(root, "remote.git");
  mkdirSync(source);
  gitIn(source, "init", "-q", "-b", "trunk");
  writeFileSync(join(source, "cart.js"), "export const total = 1;\n");
  gitIn(source, "add", ".");
  gitIn(source, "commit", "-qm", "init");
  gitIn(root, "clone", "-q", "--bare", source, remote);

  // Each of these changes is made on GitHub, but the night dies before it learns that.
  const crashAfter = new Set(["POST /pulls", "PUT /pulls/N/merge", "POST /issues/N/comments"]);
  let child;
  const services = await startServices({
    remote,
    issues: ["A", "B", "C"].map((key) => sonarIssue(key, { component: "proj:cart.js" })),
    gateOf: (key) => (key === "B" ? "ERROR" : "OK"),
    onWrite: (route) => crashAfter.delete(route) && child.kill("SIGKILL"),
  });
  t.after(services.close);

  const calls = join(root, "calls.jsonl");
  const ends = [];
  do {
    const tirion = [process.execPath, FAKE_TIRION, "marks", calls];
    child = spawn(process.execPath, [CHILD, root, services.url, remote, ...tirion], { stdio: ["ignore", "ignore", "pipe"] });
    let errors = "";
    child.stderr.on("data", (text) => {
      errors += text;
    });
    const [code, signal] = await once(child, "close");
    ends.push(signal ?? code);
    assert.ok(signal === "SIGKILL" || code === 0, errors);
  } while (ends.at(-1) === "SIGKILL" && ends.length < 5);
  assert.deepEqual(ends, ["SIGKILL", "SIGKILL", "SIGKILL", 0]);

  const state = loadState(join(root, "state", "progress.json"));
  assert.equal(state.status, "finished");
  assert.equal(state.stopReason, "no issues left");
  const outcomes = Object.entries(state.attempted).map(([key, { outcome, issueStatus }]) => [key, outcome, issueStatus]);
  assert.deepEqual(outcomes, [["A", "merged", "fixed"], ["B", "closed", null], ["C", "merged", "fixed"]]);
  // B's gate failed, so it got exactly one more try, with SonarQube's verdict in Tirion's prompt.
  assert.equal(state.attempted.B.tries, 2);
  assert.equal(state.totals.spentUsd, 1.5);

  const tirionCalls = readFileSync(calls, "utf8").trim().split("\n").map(JSON.parse);
  // One run per try, and one more for every fix that reached the gate: the Reviewer's own run.
  assert.equal(tirionCalls.length, 6, "Tirion is paid once per try, and once per review");
  const prompts = tirionCalls.map(({ args }) => args[args.indexOf("--prompt") + 1]);
  const retries = prompts.filter((prompt) => prompt.includes("An earlier fix of this issue was rejected"));
  assert.equal(retries.length, 1);
  assert.match(retries[0], /SonarQube quality gate ERROR/);
  assert.match(retries[0], /javascript:S1854 at cart\.js:2: Remove this useless assignment\./);
  const count = (route) => services.writes.filter((write) => write === route).length;
  assert.equal(count("POST /pulls"), 4);
  assert.equal(count("PUT /pulls/N/merge"), 2);
  // Two closes for B, and one review comment each for A and C, which the Reviewer approved.
  assert.equal(count("POST /issues/N/comments"), 4);
  const reviewed = services.comments.filter(({ body }) => body.includes("tech-debt-night-crew review"));
  assert.equal(reviewed.length, 2, "each pull request whose gate passed was reviewed once");
  assert.ok(reviewed.every(({ body }) => body.includes("This fixes the issue and nothing else.")), "and every review approved");
  assert.equal(gitIn(remote, "show", "trunk:cart.js"), "export const total = 1;\n// A\n// C");
  assert.equal(gitIn(remote, "rev-list", "--count", "trunk"), "3");
  assert.equal(gitIn(remote, "branch", "--format=%(refname:short)"), "trunk");

  // The new order: Scout -> Fixer -> Tester -> Gatekeeper, and every pull request carries the Tester's QA note.
  const log = readFileSync(join(root, "runs", readdirSync(join(root, "runs"))[0]), "utf8");
  const order = [...log.matchAll(/ agent=(\w+) step=(\w+) issue=A /g)].map(([, agent, step]) => `${agent}:${step}`);
  assert.deepEqual(order.slice(0, 9), [
    "scout:pick_issue",
    "fixer:prepare_branch",
    "fixer:run_tirion",
    "fixer:run_tests",
    "fixer:commit_fix",
    "tester:plan_checks",
    "tester:run_on_base",
    "tester:run_on_fix",
    "tester:compare",
  ]);
  assert.equal(order[9], "gatekeeper:push_branch");
  assert.match(log, /event=handoff from=fixer to=tester issue=A\n.*event=handoff from=tester to=gatekeeper issue=A/s);
  for (const pull of services.pulls) assert.match(pull.body, /### The Tester's check\n\n {4}Tester's QA note: passed\./);

  const name = readdirSync(join(root, "reports")).find((file) => file.endsWith(".md"));
  const report = readFileSync(join(root, "reports", name), "utf8");
  assert.match(report, /## Fixed and merged \(2\)/);
  assert.match(report, /## Tried and gave up \(1\)/);
  assert.match(report, /## Retried with feedback \(1\)/);
  assert.match(report, /## Crashes survived \(3\)/);
  assert.doesNotMatch(report, /is logged \d+ times/);
  assert.equal(report.match(/; no step (of `\w+` )?is logged twice \[/g).length, 3);
  assert.match(report, /its change below \[[\d, ]+\]\n {2}- Tested by the Tester: passed; `[^`]+` \[\d+\]\n {2}```diff\n {2}[-+]/);
  assert.match(report, /## Rejected by the Tester \(0\)/);
});
