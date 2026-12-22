import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { loadConfig } from "../src/config.js";
import {
  cappedDiff,
  checkedVerdict,
  decisionOf,
  issueFromPull,
  MAX_COMMENT_CHARS,
  mergeAllowed,
  reviewApproves,
  routeOf,
  safeComment,
} from "../src/core/review.js";
import { main, reviewOpenPulls } from "../src/review.js";
import { clonePath } from "../src/tools/git.js";
import { gitIn, tempDir } from "./helpers.js";

const BRANCH = "nightcrew/KEY-1";
const PR_URL = "https://github.com/owner/shop/pull/7";
const BODY = ["Tech Debt Night Crew fixed one SonarQube issue with Tirion.", "", "    Issue:    KEY-1", "    Rule:     js:S1481", "    Message:  Remove it.", "    Changed:  cart.js"].join("\n");

const LIMITS = {
  tirionTimeoutSeconds: 60,
  reviewTimeoutSeconds: 60,
  testTimeoutSeconds: 60,
  gateTimeoutSeconds: 60,
  maxChangedFiles: 5,
  maxChangedLines: 200,
  maxReviewRounds: 2,
  maxReviewsPerRun: 5,
  fixBudgetUsd: 2,
  nightBudgetUsd: 10,
  reviewBudgetUsd: 0.5,
};

test("what the crew is willing to post: no HTML, no ping, and not endless", () => {
  assert.equal(safeComment("<b>Bold</b> and @someone `x`"), "Bold and @\u200bsomeone `x`");
  assert.equal(safeComment("   \n  "), "");
  assert.equal(safeComment("x".repeat(MAX_COMMENT_CHARS + 50)).length, MAX_COMMENT_CHARS);
});

test("a diff longer than one prompt is cut, and says so", () => {
  const long = Array.from({ length: 900 }, (_, at) => `+ line ${at}`).join("\n");
  const cut = cappedDiff(long).split("\n");
  assert.equal(cut.length, 801);
  assert.match(cut.at(-1), /the change continues: 100 more lines are not shown/);
  assert.equal(cappedDiff("small\nchange"), "small\nchange");
});

test("a verdict is only taken when there is something to act on", () => {
  assert.equal(checkedVerdict(null), null);
  assert.equal(checkedVerdict({ verdict: "approve" }), null);
  assert.equal(checkedVerdict({ verdict: "request_changes", comment: "  " }), null);
  assert.deepEqual(checkedVerdict({ verdict: "request_changes", comment: " Fix <b>it</b> ", summary: "One point." }), {
    verdict: "request_changes",
    comment: "Fix it",
    summary: "One point.",
  });
  assert.equal(routeOf("request_changes"), "revise");
  assert.equal(routeOf("approve"), "done");
  assert.equal(routeOf("unavailable"), "done");
});

test("the posted review opens with the decision the crew recorded", () => {
  assert.equal(decisionOf("approve"), "Approved");
  assert.equal(decisionOf("request_changes"), "Fix required");
  assert.equal(decisionOf(undefined), "Fix required", "anything but an approval reads as a decision to fix");
});

test("an approval counts only for its own round and commit", () => {
  const review = { verdict: "approve", round: 2, commitSha: "c0ffee" };
  assert.ok(reviewApproves({ review, round: 2, commitSha: "c0ffee" }));
  assert.ok(!reviewApproves({ review, round: 1, commitSha: "c0ffee" }), "an earlier round's approval is not this one's");
  assert.ok(!reviewApproves({ review, round: 2, commitSha: "other" }), "nor is an approval of another commit");
  assert.ok(!reviewApproves({ review: { ...review, verdict: "request_changes" }, round: 2, commitSha: "c0ffee" }));
  assert.ok(mergeAllowed({ review, round: 2, pushedSha: "c0ffee", headSha: "c0ffee", gate: "OK" }));
  assert.ok(!mergeAllowed({ review, round: 2, pushedSha: "c0ffee", headSha: "moved", gate: "OK" }), "the commit must still be there");
  assert.ok(!mergeAllowed({ review, round: 2, pushedSha: "c0ffee", headSha: "c0ffee", gate: "WARN" }), "and the gate must have passed");
});

test("the issue is read back from the pull request's own description", () => {
  const described = { body: "    Issue:    KEY-1\n    Rule:     js:S1481\n    Severity: LOW\n    Place:    src/cart.js:12\n    Message:  Remove it.\n    Changed:  src/cart.js" };
  assert.deepEqual(issueFromPull(described), { rule: "js:S1481", message: "Remove it.", file: "src/cart.js", startLine: 12 });
  assert.deepEqual(issueFromPull({ body: "    Rule:     x\n    Place:    src/cart.js" }), { rule: "x", message: null, file: "src/cart.js", startLine: null });
  assert.deepEqual(issueFromPull({}), { rule: null, message: null, file: null, startLine: null });
});

/** A clone holding the change, and GitHub, SonarQube and Tirion standing in for themselves. */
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
  const head = gitIn(clone, "rev-parse", "HEAD");

  const world = { posted: [], merged: [], deleted: [], reviewed: 0 };
  const github = {
    listOpenPulls: async () => [],
    hasMarker: async () => false,
    commentOnce: async (number, body) => world.posted.push({ number, body, via: "comment" }),
    mergePull: async (number, sha) => {
      world.merged.push({ number, sha });
      return { sha };
    },
    deleteBranch: async (branch, sha) => world.deleted.push({ branch, sha }),
  };
  const reviews = {
    submitReview: async ({ number, event, body, commitId }) => world.posted.push({ number, event, body, commitId, via: "review" }),
  };
  const tirion = {
    review: async ({ budgetUsd }) => {
      world.reviewed += 1;
      return {
        ok: true,
        verdict: { verdict: "approve", comment: "This fixes js:S1481 and nothing else.", summary: "Correct and small." },
        reason: null,
        retryable: false,
        neverStarted: false,
        costUsd: budgetUsd,
        costKnown: true,
      };
    },
  };
  const sonar = { pullRequestGate: async () => ({ gate: "OK", failedConditions: [] }) };
  const config = loadConfig(join(root, ".env"));
  Object.assign(config, { targetRepo: "owner/shop", githubToken: "g", reviewGithubToken: null, sonar: {}, secrets: [], limits: { ...LIMITS } });
  const f = { root, clone, head, world, github, reviews, tirion, sonar, config };
  f.pullOf = (extra = {}) => ({
    number: 7,
    html_url: PR_URL,
    state: "open",
    title: "Fix js:S1481 in cart.js",
    body: BODY,
    head: { ref: BRANCH, sha: head, repo: { full_name: "owner/shop" } },
    ...extra,
  });
  f.pass = (pulls, options = {}) => {
    const github = pulls ? { ...f.github, listOpenPulls: async () => pulls } : f.github;
    return reviewOpenPulls({
      config: f.config,
      root: f.root,
      print: () => {},
      reviews: null,
      sonar: f.sonar,
      tirion: f.tirion,
      now: () => new Date("2026-12-18T10:00:00Z"),
      sleep: async () => {},
      github,
      ...options,
    });
  };
  return f;
}

test("the pass reviews an unreviewed pull request, then merges it", async (t) => {
  const f = setup(t);
  const result = await f.pass([f.pullOf()]);
  assert.deepEqual({ listed: result.listed, worked: result.worked, left: result.left }, { listed: 1, worked: 1, left: 0 });
  assert.equal(f.world.reviewed, 1);
  assert.equal(f.world.posted.length, 1);
  assert.match(f.world.posted[0].body, /^## Decision: Approved\n\n_Automated review by the Night Shift reviewer agent\._\n\nThis fixes js:S1481 and nothing else\./);
  assert.deepEqual(f.world.merged, [{ number: 7, sha: f.head }]);
  assert.deepEqual(f.world.deleted, [{ branch: BRANCH, sha: f.head }]);
  // Its own log and its own state, never the night's.
  assert.ok(existsSync(join(f.root, "runs", "review-2026-12-18.log")));
  assert.ok(existsSync(join(f.root, "state", "review.json")));
  assert.equal(existsSync(join(f.root, "state", "progress.json")), false);
  assert.match(readFileSync(join(f.root, "runs", "review-2026-12-18.log"), "utf8"), /status=merged/);
});

test("a review that asks for changes is posted and never merged", async (t) => {
  const f = setup(t);
  f.tirion.review = async ({ budgetUsd }) => ({
    ok: true,
    verdict: { verdict: "request_changes", comment: "Rename the helper.", summary: "One point." },
    retryable: false,
    neverStarted: false,
    costUsd: budgetUsd,
    costKnown: true,
  });
  const result = await f.pass([f.pullOf()]);
  assert.equal(result.left, 1);
  assert.match(f.world.posted[0].body, /^## Decision: Fix required\n\n_Automated review by the Night Shift reviewer agent\._\n\nRename the helper\./);
  assert.deepEqual(f.world.merged, []);
  assert.deepEqual(f.world.deleted, []);
});

test("a gate that has not passed leaves the pull request open", async (t) => {
  for (const gate of ["WARN", "ERROR"]) {
    const f = setup(t);
    f.sonar.pullRequestGate = async () => ({ gate, failedConditions: [] });
    const result = await f.pass([f.pullOf()]);
    assert.equal(result.left, 1);
    assert.equal(f.world.posted.length, 1, "the review is still posted");
    assert.deepEqual(f.world.merged, [], `nothing merges on a ${gate} gate`);
  }

  // No analysis at all: it waits, then leaves it open rather than merging blind. The clock must move,
  // or a pass whose gate never arrives would wait for ever.
  const f = setup(t);
  f.sonar.pullRequestGate = async () => null;
  let clock = Date.parse("2026-12-18T10:00:00Z");
  const waited = await f.pass([f.pullOf()], { now: () => new Date((clock += 60_000)) });
  assert.equal(waited.left, 1);
  assert.match(readFileSync(join(f.root, "runs", "review-2026-12-18.log"), "utf8"), /quality gate is TIMEOUT/);
});

test("an unreviewed pull request is skipped when its commit already carries a review", async (t) => {
  const f = setup(t);
  f.github.hasMarker = async () => true;
  const result = await f.pass([f.pullOf()]);
  assert.equal(f.world.reviewed, 0, "no model call for a commit that is already reviewed");
  assert.equal(result.left, 0);
  assert.match(readFileSync(join(f.root, "runs", "review-2026-12-18.log"), "utf8"), /already reviewed at this commit/);
});

test("only the crew's own open branches are ever touched", async (t) => {
  const f = setup(t);
  const other = f.pullOf({ number: 9, head: { ref: "main", sha: f.head, repo: { full_name: "owner/shop" } } });
  const fork = f.pullOf({ number: 10, head: { ref: BRANCH, sha: f.head, repo: { full_name: "someone/shop" } } });
  const result = await f.pass([other, fork]);
  assert.equal(result.listed, 0);
  assert.equal(result.worked, 0);
  assert.equal(f.world.posted.length, 0);
});

test("one pass works on at most MAX_REVIEWS_PER_RUN pull requests", async (t) => {
  const f = setup(t);
  f.config.limits.maxReviewsPerRun = 2;
  const pulls = [1, 2, 3, 4].map((number) => f.pullOf({ number }));
  const result = await f.pass(pulls);
  assert.deepEqual({ listed: result.listed, worked: result.worked }, { listed: 4, worked: 2 });
  assert.equal(f.world.reviewed, 2);
});

test("a review that cannot be produced leaves the pull request open, and is reported", async (t) => {
  const f = setup(t);
  f.tirion.review = async () => ({ ok: false, verdict: null, reason: "Tirion ran out of time", retryable: false, neverStarted: false, costUsd: 0.1, costKnown: true });
  const result = await f.pass([f.pullOf()]);
  assert.equal(result.left, 1);
  assert.deepEqual(f.world.posted, [], "nothing is posted and nothing is merged");
  assert.deepEqual(f.world.merged, []);
  assert.match(readFileSync(join(f.root, "runs", "review-2026-12-18.log"), "utf8"), /reason="Tirion ran out of time"/);
});

test("npm run review exits 1 when it could not do its work, and 0 when the checks pass", async (t) => {
  const root = tempDir(t);
  writeFileSync(join(root, ".env"), "SONAR_TOKEN=t\nSONAR_ORG=o\nSONAR_PROJECT_KEY=p\nSONAR_REGION=eu\nGITHUB_TOKEN=g\nTARGET_REPO=owner/shop\nTARGET_TEST_COMMAND=true\n");
  const errors = [];
  const print = () => {};
  const printError = (line) => errors.push(line);
  assert.equal(await main(["--check"], { root, print, printError, preflight: async () => [{ name: "GitHub", problem: null }] }), 0);
  assert.equal(await main(["--check"], { root, print, printError, preflight: async () => [{ name: "GitHub", problem: "no write access" }] }), 1);
  assert.equal(await main([], { root, print, printError, preflight: async () => [{ name: "GitHub", problem: "no write access" }] }), 1);
  assert.match(errors.join("\n"), /Nothing was reviewed/);
  assert.equal(await main([], { root: tempDir(t), print, printError }), 1);
  assert.match(errors.join("\n"), /Not set in \.env/);
});
