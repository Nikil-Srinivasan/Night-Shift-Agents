import assert from "node:assert/strict";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { changeExcerpt, createGatekeeperSteps } from "../src/agents/gatekeeper.js";
import { loadConfig } from "../src/config.js";
import { openMemory, rememberedTries } from "../src/core/memory.js";
import { issueFromPull } from "../src/core/review.js";
import { createState } from "../src/core/state.js";
import { runNight } from "../src/index.js";
import { clonePath } from "../src/tools/git.js";
import { createGithubClient } from "../src/tools/github.js";
import { createSonarClient } from "../src/tools/sonar.js";
import { fakeCrew, gitIn, mockFetch, tempDir } from "./helpers.js";

const BRANCH = "nightcrew/KEY-1";
const PR_URL = "https://github.com/owner/shop/pull/7";
const OK_CONDITION = { status: "OK", metricKey: "new_coverage", comparator: "LT", errorThreshold: "80", actualValue: "91" };
const BAD_CONDITION = { status: "ERROR", metricKey: "new_violations", comparator: "GT", errorThreshold: "0", actualValue: "1" };
const BAD_TEXT = "new_violations=1 (fails if > 0)";
const TO_GATE = ["push_branch", "open_pr", "wait_for_gate"];

const refuse = (status, message) => Response.json({ message }, { status });

/** GitHub and SonarQube in memory. `world` is what they hold, and tests change it. */
function createWorld() {
  const world = {
    pulls: [],
    comments: [],
    gate: "OK",
    conditions: [OK_CONDITION],
    analysedAfter: 2, // How many times SonarQube is asked before the analysis is there.
    issueStatus: "FIXED",
    mainSha: "merge-sha-123456",
    overrides: {}, // "METHOD /path": a function that answers instead.
  };
  const github = {
    "GET ": () => Response.json({ default_branch: "trunk" }),
    "GET /pulls": (url) =>
      Response.json(world.pulls.filter((pull) => pull.state === "open" && url.searchParams.get("head") === `owner:${pull.head.ref}`)),
    "POST /pulls": (url, { head, ...body }) => {
      const sha = world.headSha;
      world.pulls.push({ number: 7, html_url: PR_URL, state: "open", merged_at: null, head: { ref: head, sha }, ...body });
      return Response.json(world.pulls.at(-1), { status: 201 });
    },
    "GET /pulls/7": () => Response.json(world.pulls[0]),
    "PATCH /pulls/7": (url, body) => Response.json(Object.assign(world.pulls[0], body)),
    "PUT /pulls/7/merge": (url, { sha }) => {
      const [pull] = world.pulls;
      if (pull.head.sha !== sha) return refuse(409, "Head branch was modified");
      if (pull.state !== "open") return refuse(405, "Pull Request is not mergeable");
      Object.assign(pull, { state: "closed", merged_at: "now", merge_commit_sha: "merge-sha-123456" });
      return Response.json({ sha: pull.merge_commit_sha, merged: true });
    },
    "GET /issues/7/comments": () => Response.json(world.comments),
    "POST /issues/7/comments": (url, body) => {
      world.comments.push(body);
      return Response.json(body, { status: 201 });
    },
  };
  const sonar = {
    "project_pull_requests/list": () => {
      world.analysedAfter -= 1;
      const sha = world.analysedAfter > 0 ? "older" : (world.analysedSha ?? world.headSha);
      return Response.json({ pullRequests: [{ key: "6" }, { key: "7", commit: { sha } }] });
    },
    "qualitygates/project_status": () => Response.json({ projectStatus: { status: world.gate, conditions: world.conditions } }),
    "project_branches/list": () => Response.json({ branches: [{ isMain: false }, { isMain: true, commit: { sha: world.mainSha } }] }),
    "issues/search": () => Response.json({ issues: world.issueStatus ? [{ issueStatus: world.issueStatus }] : [] }),
  };
  world.answer = (url, call, { method, body }) => {
    const isGithub = url.host === "api.github.com";
    const route = isGithub ? `${method} ${url.pathname.replace("/repos/owner/shop", "")}` : url.pathname.replace("/api/", "");
    const handler = world.overrides[route] ?? (isGithub ? github : sonar)[route];
    assert.ok(handler, `unexpected request ${route}`);
    return handler(url, body && JSON.parse(body));
  };
  return world;
}

/** A target repo with a committed fix in its clone, ready for the Gatekeeper. Time moves only by sleeping. */
function setup(t) {
  const root = realpathSync(tempDir(t));
  const remote = join(root, "remote");
  mkdirSync(remote);
  gitIn(remote, "init", "-q", "-b", "trunk");
  writeFileSync(join(remote, "cart.js"), "old\n");
  gitIn(remote, "add", ".");
  gitIn(remote, "commit", "-qm", "init");
  const clone = clonePath(root, "owner/shop");
  mkdirSync(dirname(clone));
  gitIn(root, "clone", "-q", remote, clone);
  gitIn(clone, "checkout", "-q", "-b", BRANCH);
  writeFileSync(join(clone, "cart.js"), "new\n");
  gitIn(clone, "commit", "-qam", "fix");
  const commitSha = gitIn(clone, "rev-parse", "HEAD");

  const world = createWorld();
  world.headSha = commitSha;
  const requests = mockFetch(t, world.answer);
  const config = loadConfig(join(root, ".env"));
  Object.assign(config, { targetRepo: "owner/shop", githubToken: "fake-github" });
  Object.assign(config.sonar, { token: "fake-sonar", org: "org", projectKey: "proj", region: "eu" });

  let time = Date.parse("2026-12-18T22:00:00Z");
  const sleep = async (ms) => {
    time += ms;
  };
  const github = createGithubClient({ token: "fake-github", repo: "owner/shop", clone, remoteUrl: remote }, { sleep });
  const f = {
    root,
    remote,
    clone,
    world,
    requests,
    config,
    commitSha,
    github,
    state: createState({ nightId: "2026-12-18", startedAt: "a", deadlineAt: "b" }),
    stepsFor: ({ state }) =>
      createGatekeeperSteps({
        config,
        state,
        root,
        github,
        sonar: createSonarClient(config.sonar, { sleep }),
        sleep,
        now: () => new Date(time),
      }),
    async run(...names) {
      let last;
      for (const name of names) {
        const { status, log, ...result } = await f.stepsFor(f).find((step) => step.name === name).execute({});
        Object.assign(f.state.current, result);
        last = { status, log, ...result };
      }
      return last;
    },
    remoteBranches: () => gitIn(remote, "branch", "--format=%(refname:short)").split("\n"),
    sent: (method) => requests.filter((request) => request.method === method).map(({ url }) => url.pathname),
  };
  f.state.current = {
    issueKey: "KEY-1",
    rule: "js:S1481",
    severity: "LOW",
    message: "Remove\n@someone `x`.",
    file: "cart.js",
    startLine: 2,
    files: ["cart.js"],
    branch: BRANCH,
    commitSha,
    // What the Reviewer leaves in the state before the finishing phase runs.
    round: 1,
    review: { round: 1, verdict: "approve", comment: "Looks right.", summary: "Looks right.", commitSha },
  };
  return f;
}

test("a passing gate merges through the pull request and confirms the issue is fixed", async (t) => {
  const f = setup(t);
  const trunk = gitIn(f.remote, "rev-parse", "trunk");
  assert.equal((await f.run("push_branch")).pushedSha, f.commitSha);
  assert.equal(gitIn(f.remote, "rev-parse", BRANCH), f.commitSha);

  const opened = await f.run("open_pr");
  assert.deepEqual(opened.log, { pr: 7, url: PR_URL, round: 1, reused: false });
  assert.equal(opened.gateDeadlineAt, "2026-12-18T22:15:00.000Z");
  const [pull] = f.world.pulls;
  assert.equal(pull.base, "trunk");
  assert.equal(pull.title, "[Automated] Fix js:S1481 in cart.js");
  // A reader learns what this is, which issue it answers, and how it was verified — and the machine-readable
  // block the standalone pass reads back stays, indented so Markdown cannot touch the issue's own text.
  assert.deepEqual(pull.body.split("\n").slice(0, 7), [
    "> **Automated change** by the Tech Debt Night Crew: headless Tirion fixed one SonarQube issue in a",
    "> clean checkout, and the project's own tests passed on it.",
    "",
    "### The issue",
    "- **Rule:** `js:S1481` (severity LOW)",
    "- **Where:** `cart.js:2`",
    "- **SonarQube issue:** `KEY-1`",
  ]);
  assert.ok(pull.body.includes("- **Files:** `cart.js`"), "the changed files are named");
  assert.ok(!pull.body.includes("- **Area:**"), "a file at the repository root names no wider area");
  assert.match(pull.body, /^ {4}Message: Remove @someone `x`\.$/m);
  assert.deepEqual(issueFromPull(pull), { rule: "js:S1481", message: "Remove @someone `x`.", file: "cart.js", startLine: 2 });

  const gate = await f.run("wait_for_gate");
  assert.deepEqual(gate.log, { pr: 7, gate: "OK", failed_conditions: null, polls: 2 });
  assert.equal((await f.run("merge_pr")).mergeSha, "merge-sha-123456");
  assert.deepEqual(f.remoteBranches(), ["trunk"]);
  assert.equal(gitIn(f.clone, "branch", "--list", BRANCH), "");
  assert.equal((await f.run("confirm_on_main")).issueStatus, "fixed");
  await f.run("record_outcome");
  assert.deepEqual(f.state.attempted["KEY-1"], {
    nightId: "2026-12-18",
    outcome: "merged",
    reason: null,
    prNumber: 7,
    tries: 1,
    feedback: null,
    prUrl: PR_URL,
    gate: "OK",
    failedConditions: [],
    mergeSha: "merge-sha-123456",
    issueStatus: "fixed",
    review: { verdict: "approve", rounds: 1 },
  });
  assert.equal(f.state.totals.merged, 1);
  assert.equal(gitIn(f.remote, "rev-parse", "trunk"), trunk, "git itself never moves the main branch");
  assert.equal(f.requests.find(({ url }) => url.host === "api.github.com").headers.Authorization, "Bearer fake-github");
});

test("the description states what the fix run said about its own change", async (t) => {
  const f = setup(t);
  f.state.current.summary = { rootCause: "the local was never read", fix: "removed the local", area: "cart.js and its tests" };
  await f.run("push_branch");
  await f.run("open_pr");
  const [pull] = f.world.pulls;
  assert.deepEqual(pull.body.split("\n").slice(8, 14), [
    "### The change",
    "- **Root cause:** the local was never read",
    "- **Fix:** removed the local",
    "- **Files:** `cart.js`",
    "- **Area:** cart.js and its tests",
    "",
  ]);
  assert.ok(!pull.body.includes("Review round"), "the first round is not a revision of a review");
});

test("the merge's log line holds the lines the fix changed, for the morning report; without its patch, nothing", async (t) => {
  const patch = ["diff --git a/cart.js b/cart.js", "--- a/cart.js", "+++ b/cart.js", "@@ -1 +1 @@", "-old", "+new", ""].join("\n");
  const f = setup(t);
  mkdirSync(join(f.root, "state", "fixes"), { recursive: true });
  // Round-scoped, as the Fixer writes it: the patch of the round this fix is in.
  writeFileSync(join(f.root, "state", "fixes", "KEY-1-r1.patch"), patch);
  await f.run(...TO_GATE);
  assert.deepEqual((await f.run("merge_pr")).log, { pr: 7, sha: "merge-sha-12", change: "-old\n+new", change_lines: 2 });
  const bare = setup(t);
  await bare.run(...TO_GATE);
  assert.deepEqual((await bare.run("merge_pr")).log, { pr: 7, sha: "merge-sha-12" });
});

test("the change for the log is the first 10 removed and added lines, without headers or context", () => {
  const hunk = Array.from({ length: 12 }, (_, index) => `+line ${index}`);
  const patch = ["diff --git a/a b/a", "--- a/a", "+++ b/a", "@@ -1,2 +1,13 @@", " same", "--- removed comment", ...hunk, "\\ No newline at end of file"];
  const { change, change_lines: total } = changeExcerpt(patch.join("\n"));
  assert.equal(total, 13);
  assert.deepEqual(change.split("\n"), ["--- removed comment", ...hunk.slice(0, 9)]);
  assert.equal(changeExcerpt(`@@ -1 +1 @@\n+${"x".repeat(500)}`).change.length, 161);
  assert.deepEqual(changeExcerpt("diff --git a/b b/b\nGIT binary patch\nliteral 3\n"), {});
});

test("a failing gate closes the pull request and records the failing conditions", async (t) => {
  const f = setup(t);
  Object.assign(f.world, { gate: "ERROR", conditions: [OK_CONDITION, BAD_CONDITION] });
  const gate = await f.run(...TO_GATE);
  assert.equal(gate.status, "failed");
  assert.equal(gate.log.failed_conditions, BAD_TEXT);
  await f.run("close_pr", "record_outcome");
  assert.equal(f.world.pulls[0].state, "closed");
  assert.ok(f.world.comments[0].body.includes(BAD_TEXT));
  assert.deepEqual(f.remoteBranches(), ["trunk"]);
  assert.deepEqual(f.sent("PUT"), []);
  const { outcome, reason, failedConditions } = f.state.attempted["KEY-1"];
  assert.equal(outcome, "closed");
  assert.equal(reason, `quality gate ERROR: ${BAD_TEXT}`);
  assert.deepEqual(failedConditions, [{ metric: "new_violations", actual: "1", fails: "> 0" }]);
  assert.equal(f.state.totals.closed, 1);
  assert.equal(f.state.attempted["KEY-1"].feedback, `SonarQube quality gate ERROR: ${BAD_TEXT}.`);
  assert.equal(f.state.attempted["KEY-1"].tries, 1);
});

test("a failing gate passes SonarQube's new issues back for the next try; a timeout passes nothing", async (t) => {
  const f = setup(t);
  Object.assign(f.world, { gate: "ERROR", conditions: [BAD_CONDITION] });
  const found = { rule: "javascript:S1854", component: "proj:cart.js", textRange: { startLine: 2 }, message: "Remove\nthis." };
  f.world.overrides["issues/search"] = () => Response.json({ issues: [found] });
  const gate = await f.run(...TO_GATE);
  assert.equal(gate.log.new_issues, 1);
  assert.equal(gate.feedback, `SonarQube quality gate ERROR: ${BAD_TEXT}.\nNew issues it found in the change:\n- javascript:S1854 at cart.js:2: Remove this.`);

  const g = setup(t);
  Object.assign(g.world, { analysedAfter: Infinity });
  const timedOut = await g.run(...TO_GATE);
  assert.equal(timedOut.gate, "TIMEOUT");
  assert.equal(timedOut.feedback, null);
});

test("only OK passes: WARN and NONE fail, and nothing merges without a passing gate", async (t) => {
  for (const gate of ["WARN", "NONE"]) {
    const f = setup(t);
    Object.assign(f.world, { gate, conditions: undefined });
    assert.equal((await f.run(...TO_GATE)).reason, `quality gate ${gate}`);
    await assert.rejects(f.run("merge_pr"), /Refusing to merge #7/);
    assert.deepEqual(f.sent("PUT"), []);
    t.mock.restoreAll();
  }
});

test("waiting ends at the saved deadline, also after a restart", async (t) => {
  const f = setup(t);
  f.world.analysedSha = "another commit";
  await f.run("push_branch", "open_pr");
  const gate = await f.run("wait_for_gate");
  assert.equal(gate.gate, "TIMEOUT");
  assert.match(gate.reason, /^gate timeout: SonarQube did not analyse commit \w{12}$/);
  assert.equal(gate.log.polls, 61);
  assert.equal((await f.run("wait_for_gate")).log.polls, 1);
});

test("an outage during the wait is survived, and named if it lasts", async (t) => {
  const f = setup(t);
  const down = () => new Response("", { status: 503 });
  let failures = 7;
  const list = "project_pull_requests/list";
  f.world.analysedAfter = 0;
  f.world.overrides[list] = () => {
    failures -= 1;
    if (failures === 0) delete f.world.overrides[list];
    return down();
  };
  assert.equal((await f.run(...TO_GATE)).status, "ok");
  f.world.overrides[list] = down;
  assert.match((await f.run("wait_for_gate")).reason, /^gate timeout: SonarQube project_pull_requests\/list failed: HTTP 503/);
});

test("every step can be repeated after a crash without doing its work twice", async (t) => {
  for (const [gate, ending] of [
    ["OK", ["merge_pr", "confirm_on_main", "record_outcome"]],
    ["ERROR", ["close_pr", "record_outcome"]],
  ]) {
    const f = setup(t);
    f.world.gate = gate;
    for (const step of [...TO_GATE, ...ending]) {
      // The crash: the step's work is done, but its result was never saved.
      const before = structuredClone(f.state);
      const first = await f.run(step);
      f.state = before;
      const again = await f.run(step);
      assert.equal(again.status, first.status, step);
      assert.equal(again.mergeSha, first.mergeSha, step);
    }
    assert.equal(f.sent("POST").filter((path) => path.endsWith("/pulls")).length, 1);
    assert.equal(f.sent("PUT").length, gate === "OK" ? 1 : 0);
    assert.equal(f.world.comments.length, gate === "OK" ? 0 : 1);
    assert.equal(f.state.totals.merged + f.state.totals.closed, 1);
    t.mock.restoreAll();
  }
});

test("record_outcome remembers what each try did, once even when a crash repeats it", async (t) => {
  const f = setup(t);
  const memory = openMemory(f.root);
  f.stepsFor = ({ state }) => createGatekeeperSteps({ config: f.config, state, root: f.root, github: f.github, memory });
  const closed = { lastStep: "close_pr", outcome: "closed", reason: "quality gate ERROR", prNumber: 7, feedback: "SonarQube quality gate ERROR." };
  Object.assign(f.state.current, closed);
  const before = structuredClone(f.state);
  await f.run("record_outcome");
  f.state = before; // The crash: the try was remembered, but the step's result was never saved.
  assert.equal((await f.run("record_outcome")).log.memory_error, undefined);
  const first = { nightId: "2026-12-18", tries: 1, outcome: "closed", reason: "quality gate ERROR", lastStep: "close_pr" };
  assert.deepEqual(await rememberedTries(memory, "KEY-1"), [first]);
  const [record] = await memory.list("global");
  assert.equal(record.metadata.branch, BRANCH);
  assert.equal(record.metadata.feedback, closed.feedback);

  f.state.current = { ...before.current, lastStep: "confirm_on_main", outcome: "merged", reason: null };
  await f.run("record_outcome");
  const second = { nightId: "2026-12-18", tries: 2, outcome: "merged", reason: null, lastStep: "confirm_on_main" };
  assert.deepEqual(await rememberedTries(memory, "KEY-1"), [first, second]);
});

test("a try that cannot be remembered still has its outcome recorded", async (t) => {
  const f = setup(t);
  const memory = { put: async () => Promise.reject(new Error("disk full")) };
  f.stepsFor = ({ state }) => createGatekeeperSteps({ config: f.config, state, root: f.root, github: f.github, memory });
  f.state.current.outcome = "merged";
  const { status, log } = await f.run("record_outcome");
  assert.equal(status, "ok");
  assert.equal(log.memory_error, "disk full");
  assert.equal(f.state.attempted["KEY-1"].outcome, "merged");
  assert.equal(f.state.totals.merged, 1);
});

test("a branch that holds someone else's commits is neither overwritten nor deleted", async (t) => {
  const f = setup(t);
  gitIn(f.remote, "branch", BRANCH, "trunk");
  const result = await f.run("push_branch");
  assert.equal(result.status, "failed");
  assert.match(result.reason, /other commits/);
  await f.github.deleteBranch(BRANCH, f.commitSha);
  assert.deepEqual(f.remoteBranches(), [BRANCH, "trunk"]);
});

test("pushing to anything but a fix branch is refused", async (t) => {
  const f = setup(t);
  for (const branch of ["trunk", "main", "refs/heads/main", "nightcrew/", "nightcrew/../main", "nightcrew/a:main", "nightcrew/a\nmain"]) {
    await assert.rejects(f.github.pushBranch(branch, f.commitSha), /Refusing to push/);
    await assert.rejects(f.github.deleteBranch(branch, f.commitSha), /Refusing to push/);
  }
  assert.deepEqual(f.remoteBranches(), ["trunk"]);
});

test("a pull request whose creation was lost is found; a refused one cleans up; other errors are faults", async (t) => {
  const f = setup(t);
  await f.run("push_branch");
  const create = "POST /pulls";
  f.world.overrides[create] = () => refuse(403, "Resource not accessible");
  await assert.rejects(f.run("open_pr"), /HTTP 403 \(Resource not accessible\)/);
  f.world.overrides[create] = () => {
    f.world.pulls.push({ number: 7, html_url: PR_URL, state: "open", head: { ref: BRANCH, sha: f.commitSha } });
    return refuse(422, "A pull request already exists");
  };
  assert.equal((await f.run("open_pr")).prNumber, 7);
  f.world.pulls.length = 0;
  f.world.overrides[create] = () => refuse(422, "No commits between");
  const refused = await f.run("open_pr");
  assert.equal(refused.status, "failed");
  assert.match(refused.reason, /No commits between/);
  assert.deepEqual(f.remoteBranches(), ["trunk"]);
});

test("a merge GitHub refuses is retried, then given up", async (t) => {
  const f = setup(t);
  await f.run(...TO_GATE);
  const merge = "PUT /pulls/7/merge";
  f.world.overrides[merge] = () => refuse(405, "Pull Request is not mergeable");
  const refused = await f.run("merge_pr");
  assert.equal(refused.status, "failed");
  assert.match(refused.reason, /^merge refused: .*HTTP 405 \(Pull Request is not mergeable\)/);
  assert.equal(f.sent("PUT").length, 3);

  f.world.overrides[merge] = () => refuse(403, "Forbidden");
  await assert.rejects(f.run("merge_pr"), /HTTP 403/);

  f.world.overrides[merge] = () => {
    delete f.world.overrides[merge];
    return refuse(405, "Base branch was modified");
  };
  assert.equal((await f.run("merge_pr")).status, "ok");
});

test("a pull request that a person closed, changed or merged is respected", async (t) => {
  const f = setup(t);
  await f.run(...TO_GATE);
  const [pull] = f.world.pulls;
  pull.state = "closed";
  assert.match((await f.run("merge_pr")).reason, /someone closed/);
  Object.assign(pull, { state: "open", head: { ref: BRANCH, sha: "newer" } });
  assert.match((await f.run("merge_pr")).reason, /changed after its analysis/);
  assert.deepEqual(f.sent("PUT"), []);
  Object.assign(pull, { state: "closed", merged_at: "now" });
  assert.equal((await f.run("close_pr")).outcome, "merged");
  assert.equal(f.world.comments.length, 0);
});

test("after a merge, an issue can be still open or not confirmed", async (t) => {
  const f = setup(t);
  await f.run(...TO_GATE, "merge_pr");
  f.world.issueStatus = "OPEN";
  assert.equal((await f.run("confirm_on_main")).issueStatus, "still open");
  f.world.mainSha = "older";
  const result = await f.run("confirm_on_main");
  assert.equal(result.status, "ok");
  assert.equal(result.issueStatus, "not confirmed");
});

test("the gate on main is logged for the report, and an outage does not stop the report", async (t) => {
  const f = setup(t);
  Object.assign(f.world, { gate: "ERROR", conditions: [OK_CONDITION, BAD_CONDITION] });
  assert.deepEqual(await f.run("check_main_gate"), {
    status: "ok",
    log: { main_gate: "ERROR", main_sha: "merge-sha-12", failed_conditions: BAD_TEXT },
  });
  assert.equal(f.requests.at(-1).url.searchParams.has("pullRequest"), false);
  f.world.overrides["qualitygates/project_status"] = () => new Response("", { status: 503 });
  const down = await f.run("check_main_gate");
  assert.equal(down.status, "failed");
  assert.match(down.log.reason, /HTTP 503/);
});

test("a review that does not approve this commit refuses the merge", async (t) => {
  const f = setup(t);
  await f.run(...TO_GATE);
  const refuseAssert = async (review, what) => {
    f.state.current.review = review;
    await assert.rejects(f.run("merge_pr"), /Refusing to merge #7/, what);
  };
  await refuseAssert({ round: 1, verdict: "request_changes", reason: "Rename it.", commitSha: f.commitSha }, "a review asked for changes");
  await refuseAssert({ round: 0, verdict: "approve", commitSha: f.commitSha }, "the approval belongs to an earlier round");
  await refuseAssert({ round: 1, verdict: "approve", commitSha: "older" }, "the approval belongs to another commit");
  await refuseAssert(undefined, "there is no verdict at all");
  assert.deepEqual(f.sent("PUT"), [], "nothing was merged");
});

test("a review that gave no verdict leaves the pull request open, and records it", async (t) => {
  const f = setup(t);
  await f.run("push_branch", "open_pr");
  f.state.current.review = { round: 1, reason: "Tirion ran out of time" };
  const left = await f.run("leave_open", "record_outcome");
  const [pull] = f.world.pulls;
  assert.equal(pull.state, "open", "the pull request stays open for a person");
  assert.deepEqual(f.world.comments, [], "nothing is written on it");
  assert.deepEqual(f.sent("PUT"), [], "and nothing is merged");
  assert.deepEqual(f.remoteBranches().sort(), [BRANCH, "trunk"].sort(), "its branch is kept too");
  assert.equal(left.log.outcome, "open");
  assert.equal(f.state.totals.open, 1);
  assert.equal(f.state.attempted["KEY-1"].outcome, "open");
  assert.equal(f.state.attempted["KEY-1"].feedback, null, "so Scout does not open a second pull request for it");
});

test("a revision is pushed forward on the same branch, and the description is refreshed", async (t) => {
  const f = setup(t);
  await f.run("push_branch", "open_pr");
  const [pull] = f.world.pulls;
  // A second round: a new commit on top of the one the pull request already has.
  const next = gitIn(f.clone, "commit-tree", `${f.commitSha}^{tree}`, "-p", f.commitSha, "-m", "revise");
  Object.assign(f.state.current, { commitSha: next, pushedSha: f.commitSha, round: 2, files: ["cart.js"] });
  const pushed = await f.run("push_branch");
  assert.equal(pushed.status, "ok");
  assert.equal(pushed.log.round, 2);
  assert.equal(gitIn(f.remote, "rev-parse", BRANCH), next, "the branch moved forward to the revision");
  const again = await f.run("open_pr");
  assert.equal(again.prNumber, 7, "the same pull request is reused");
  assert.equal(f.world.pulls.length, 1, "no second pull request is opened");
  assert.match(pull.body, /round 2/, "its description is refreshed for the round");
  assert.ok(f.sent("PATCH").some((path) => path.endsWith("/pulls/7")), "and patched, not reopened");

  // A person closing the pull request mid-loop is respected: a revision never reopens one.
  pull.state = "closed";
  const refused = await f.run("open_pr");
  assert.equal(refused.status, "failed");
  assert.match(refused.reason, /no longer open/);
  assert.equal(f.world.pulls.length, 1);
});

test("in a night, each Gatekeeper step is saved and logged", async (t) => {
  const f = setup(t);
  Object.assign(f.world, { gate: "ERROR", conditions: [BAD_CONDITION] });
  const lines = [];
  const { issueKey, rule, file, branch, message } = f.state.current;
  const crew = (options) => ({
    ...fakeCrew({
      pick_issue: () => (options.state.attempted[issueKey] ? { status: "none" } : { status: "ok", issueKey, rule, file, message }),
      prepare_branch: () => ({ status: "ok", branch }),
      commit_fix: () => ({ status: "ok", commitSha: f.commitSha }),
    }),
    gatekeeper: f.stepsFor(options),
  });
  const state = await runNight({ config: f.config, dryRun: false, root: f.root, crew, print: (line) => lines.push(line) });
  assert.equal(state.attempted[issueKey].outcome, "closed");
  assert.equal(state.totals.closed, 1);
  assert.equal(state.stopReason, "no issues left");
  const log = lines.join("\n");
  assert.match(log, /step=push_branch issue=KEY-1 status=ok branch=nightcrew\/KEY-1 sha=\w{12} /);
  assert.match(log, /step=open_pr .*pr=7 url=https:\/\/github.com\/owner\/shop\/pull\/7 round=1 reused=false /);
  assert.match(log, /step=wait_for_gate .*status=failed pr=7 gate=ERROR failed_conditions="new_violations=1 \(fails if > 0\)" polls=2 /);
  assert.match(log, /step=close_pr .*status=ok pr=7 outcome=closed reason="quality gate ERROR/);
  assert.match(log, /step=record_outcome .*outcome=closed /);
  assert.equal(log.includes("step=merge_pr"), false);
  assert.equal(/fake-(github|sonar)/.test(log), false);
});
