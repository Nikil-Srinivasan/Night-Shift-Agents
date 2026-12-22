import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { createReviewerSteps, reviewAllowance, reviewProblem } from "../src/agents/reviewer.js";
import { loadConfig } from "../src/config.js";
import { createState } from "../src/core/state.js";
import { clonePath } from "../src/tools/git.js";
import { createGithubClient } from "../src/tools/github.js";
import { createTirion } from "../src/tools/tirion.js";
import { gitIn, mockFetch, tempDir } from "./helpers.js";

const FAKE_TIRION = join(import.meta.dirname, "fake-tirion.js");
const BRANCH = "nightcrew/KEY-1";
const PR_URL = "https://github.com/owner/shop/pull/7";
const BODY = [
  "> **Automated change** by the Tech Debt Night Crew: headless Tirion fixed one SonarQube issue in a clean",
  "> checkout, and the project's own tests passed on it.",
  "",
  "### The issue",
  "- **Rule:** `js:S1481` (severity LOW)",
  "- **Where:** `cart.js:2`",
  "",
  "### The Tester's check",
  "",
  "    Tester's QA note: passed. The same checks ran on the base commit and on the fix, chosen without a model.",
  "",
  "### SonarQube's record",
  "",
  "    Issue:    KEY-1",
  "    Rule:     js:S1481",
  "    Severity: LOW",
  "    Place:    cart.js:2",
  "    Message:  Remove it.",
  "    Changed:  cart.js",
].join("\n");

const LIMITS = {
  tirionTimeoutSeconds: 60,
  reviewTimeoutSeconds: 60,
  testTimeoutSeconds: 60,
  gateTimeoutSeconds: 60,
  maxChangedFiles: 5,
  maxChangedLines: 200,
  maxReviewRounds: 2,
  fixBudgetUsd: 2,
  nightBudgetUsd: 10,
  reviewBudgetUsd: 0.5,
};

const refuse = (status, message) => Response.json({ message }, { status });

/**
 * A clone holding the fix, a pull request pointing at it, and GitHub and Tirion in memory. The routes
 * object is mutable, so a test can make one request answer differently.
 */
function setup(t, { scenario = "review-approve", reviewToken = false } = {}) {
  const root = realpathSync(tempDir(t));
  const remote = join(root, "remote");
  mkdirSync(remote);
  gitIn(remote, "init", "-q", "-b", "trunk");
  writeFileSync(join(remote, "cart.js"), "export const total = 1;\n");
  gitIn(remote, "add", ".");
  gitIn(remote, "commit", "-qm", "init");
  const clone = clonePath(root, "owner/shop");
  mkdirSync(dirname(clone));
  gitIn(root, "clone", "-q", remote, clone);
  gitIn(clone, "checkout", "-q", "-b", BRANCH);
  writeFileSync(join(clone, "cart.js"), "export const total = (items) => items.length;\n");
  gitIn(clone, "commit", "-qam", "fix");
  const head = gitIn(clone, "rev-parse", "HEAD");
  const base = gitIn(clone, "rev-parse", "HEAD~1");

  const world = { reviews: [], comments: [], writes: [] };
  const pull = {
    number: 7,
    html_url: PR_URL,
    state: "open",
    merged_at: null,
    title: "Fix js:S1481 in cart.js",
    body: BODY,
    head: { ref: BRANCH, sha: head },
  };
  const routes = {
    "GET /pulls/7": () => Response.json(pull),
    "GET /pulls/7/reviews": () => Response.json(world.reviews),
    "GET /issues/7/comments": () => Response.json(world.comments),
    "POST /pulls/7/reviews": (url, body) => {
      world.writes.push(body);
      world.reviews.push(body);
      return Response.json(body, { status: 200 });
    },
    "POST /issues/7/comments": (url, body) => {
      world.writes.push(body);
      world.comments.push(body);
      return Response.json(body, { status: 201 });
    },
  };
  const requests = mockFetch(t, (url, call, { method, body }) => {
    const route = `${method} ${url.pathname.replace("/repos/owner/shop", "")}`;
    const handler = routes[route];
    assert.ok(handler, `unexpected request ${route}`);
    return handler(url, body && JSON.parse(body));
  });
  const calls = join(root, "tirion-calls.jsonl");
  const config = loadConfig(join(root, ".env"));
  Object.assign(config, {
    targetRepo: "owner/shop",
    githubToken: "fake-github",
    sonar: {},
    limits: { ...LIMITS },
    ...(reviewToken && { reviewGithubToken: "fake-review" }),
  });
  const tirion = createTirion({ timeoutSeconds: 60, reviewTimeoutSeconds: 60, command: [process.execPath, FAKE_TIRION, scenario, calls] });
  const github = createGithubClient({ token: "fake-github", repo: "owner/shop", clone });
  const reviews = reviewToken ? createGithubClient({ token: "fake-review", repo: "owner/shop", clone }) : null;
  const f = {
    root,
    clone,
    head,
    base,
    world,
    routes,
    pull,
    requests,
    config,
    github,
    reviews,
    tirion,
    calls: () => (existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : []),
    state: createState({ nightId: "2026-12-18", startedAt: "a", deadlineAt: "b" }),
  };
  f.state.current = {
    issueKey: "KEY-1",
    rule: "js:S1481",
    message: "Remove it.",
    file: "cart.js",
    startLine: 2,
    branch: BRANCH,
    baseSha: base,
    prBaseSha: base,
    pushedSha: head,
    commitSha: head,
    prNumber: 7,
    prUrl: PR_URL,
    round: 1,
    spentAtStart: 0,
  };
  f.stepsFor = ({ tirion: given = tirion, github: client = github, reviews: reviewer = reviews } = {}) =>
    createReviewerSteps({ config, state: f.state, save: () => {}, root, tirion: given, github: client, reviews: reviewer });
  f.run = async (...names) => {
    let last;
    for (const name of names) {
      const { status, log, ...result } = await f.stepsFor(f).find((step) => step.name === name).execute({});
      Object.assign(f.state.current, result);
      last = { status, log, ...result };
    }
    return last;
  };
  f.posts = () => f.requests.filter(({ method }) => method === "POST").map(({ url }) => url.pathname.replace("/repos/owner/shop", ""));
  return f;
}

test("without the Tester's check the Reviewer posts the reason and reviews nothing", async (t) => {
  const f = setup(t);
  f.pull.body = f.pull.body.replace(/ {4}Tester's QA note: passed\..*\n/, "");
  const read = await f.run("read_change");
  assert.equal(read.status, "failed");
  assert.match(read.reason, /QA check/);
  assert.equal(read.log.blocked, true);
  assert.equal(f.calls().length, 0, "no model was asked to review it");
  assert.equal(f.world.writes.length, 1, "one comment, and no review");
  assert.match(f.world.writes[0].body, /^## Decision: Fix required\n\n_Automated review by the Night Shift reviewer agent\._\n\n### The Tester's check has not passed/);
  assert.match(f.world.writes[0].body, /<!-- tech-debt-night-crew review-blocked [0-9a-f]{12} -->/);

  const again = await f.run("read_change");
  assert.equal(again.log.posted, "already posted");
  assert.equal(f.world.writes.length, 1, "the notice is posted once per commit");
});

test("a description that does not describe the change is reported instead of reviewed", async (t) => {
  const f = setup(t);
  f.pull.body = f.pull.body.replace("Changed:  cart.js", "Changed:  something-else.js");
  const read = await f.run("read_change");
  assert.equal(read.status, "failed");
  assert.match(read.reason, /description/);
  assert.equal(f.calls().length, 0, "no model was asked to review it");
  assert.match(f.world.writes[0].body, /### The description does not describe this change/);
  assert.match(f.world.writes[0].body, /the change touches `cart\.js`, which it does not list as changed/);
});

test("the prompt carries the issue, the pull request and the change, and the round starts empty", async (t) => {
  const f = setup(t);
  f.state.current.review = { round: 1, verdict: "approve", comment: "stale" };
  const read = await f.run("read_change");
  assert.equal(read.status, "ok");
  const prompt = readFileSync(join(f.root, "state", "reviews", "KEY-1-r1.prompt.txt"), "utf8");
  assert.match(prompt, /- Rule: js:S1481/);
  assert.match(prompt, /- Message: "Remove it\."/);
  assert.match(prompt, /- Title: "Fix js:S1481 in cart\.js"/);
  assert.match(prompt, /Description: "> \*\*Automated change\*\*/);
  assert.match(prompt, /\+export const total = \(items\) => items\.length;/);
  // The review itself is asked for as a short structured note, not as prose.
  assert.match(prompt, /### What I checked/);
  // An earlier round's approval is cleared here, so nothing stale can authorise a later merge.
  assert.deepEqual(f.state.current.review, { round: 1 });
  assert.equal(f.state.current.review.verdict, undefined);
});

test("without a second account the verdict is one comment, and repeating the step posts nothing", async (t) => {
  const f = setup(t);
  await f.run("read_change", "review_change", "post_review");
  assert.equal(f.world.writes.length, 1);
  assert.match(f.world.writes[0].body, /^## Decision: Approved\n\n_Automated review by the Night Shift reviewer agent\._\n\nThis fixes js:S1481 and nothing else\./);
  assert.match(f.world.writes[0].body, /<!-- tech-debt-night-crew review [0-9a-f]{12} round=1 -->/);
  assert.deepEqual(f.posts(), ["/issues/7/comments"]);

  const again = await f.run("post_review");
  assert.equal(again.log.event, "already posted");
  assert.equal(f.world.writes.length, 1, "a repeat posts nothing");
});

test("with a second account the verdict is a real review, at the commit it judged", async (t) => {
  const f = setup(t, { reviewToken: true, scenario: "review-ask" });
  await f.run("read_change", "review_change", "post_review");
  const [posted] = f.world.writes;
  assert.equal(posted.event, "REQUEST_CHANGES");
  assert.equal(posted.commit_id, f.head);
  assert.match(posted.body, /Rename the helper, then this is fine\./);
  assert.deepEqual(f.world.comments, [], "the review is the comment");
});

test("an approval from the account that opened the pull request falls back to a comment review", async (t) => {
  const f = setup(t, { reviewToken: true });
  const seen = [];
  f.routes["POST /pulls/7/reviews"] = (url, body) => {
    seen.push(body.event);
    if (body.event === "APPROVE") return refuse(422, "Can not approve your own pull request");
    f.world.writes.push(body);
    return Response.json(body, { status: 200 });
  };
  const posted = await f.run("read_change", "review_change", "post_review");
  assert.deepEqual(seen, ["APPROVE", "COMMENT"]);
  assert.equal(posted.log.event, "COMMENT");
});

test("a review that asks for changes carries its own words", async (t) => {
  const f = setup(t, { scenario: "review-ask" });
  const asked = await f.run("read_change", "review_change");
  assert.equal(asked.verdict, "request_changes");
  assert.equal(f.state.current.review.comment, "Rename the helper, then this is fine.");
  assert.equal(f.state.current.review.commitSha, f.head, "the verdict belongs to the commit it read");

  // A verdict whose comment is blank is no verdict at all: there is nothing for the Fixer to act on.
  const empty = setup(t, { scenario: "review-empty" });
  const none = await empty.run("read_change", "review_change");
  assert.equal(none.status, "failed");
  assert.match(none.reason, /the review gave no verdict/);
});

test("a review that does not fit the schema is tried once more, then kept", async (t) => {
  const f = setup(t, { scenario: "review-invalid" });
  const done = await f.run("read_change", "review_change");
  assert.equal(done.status, "ok");
  assert.equal(f.calls().length, 2, "one more attempt after the answer missed the schema");
});

test("a review that times out leaves no verdict, and a repeat pays nothing", async (t) => {
  const f = setup(t, { scenario: "review-times-out" });
  const first = await f.run("read_change", "review_change");
  assert.equal(first.status, "failed");
  assert.equal(f.calls().length, 1, "a timeout is not retried");
  const again = await f.run("review_change");
  assert.equal(again.status, "failed");
  assert.equal(f.calls().length, 1, "the saved failure is reused, not paid for twice");
});

test("a pull request that moved, closed or is not ours is never reviewed", async (t) => {
  const f = setup(t);
  const current = f.state.current;
  assert.match(reviewProblem({ ...f.pull, head: { ref: BRANCH, sha: "newer" } }, current), /moved after its analysis/);
  assert.match(reviewProblem({ ...f.pull, state: "closed" }, current), /is not open/);
  assert.match(reviewProblem({ ...f.pull, head: { ref: "other", sha: f.head } }, current), /is not our branch/);
  assert.equal(reviewProblem(null, current), "there is no pull request #7");

  f.pull.head = { ref: BRANCH, sha: "newer" };
  const moved = await f.run("read_change");
  assert.equal(moved.status, "failed");
  assert.match(moved.reason, /moved after its analysis/);
  assert.deepEqual(f.posts(), [], "nothing is posted for a pull request that moved");
});

test("a clone that does not match the change is refused, and the read leaves no stray files", async (t) => {
  const f = setup(t);
  writeFileSync(join(f.clone, "stray.txt"), "left behind\n");
  const read = await f.run("read_change");
  assert.equal(read.status, "ok", "an untracked file is cleaned, not fatal");
  assert.equal(existsSync(join(f.clone, "stray.txt")), false);
  assert.equal(gitIn(f.clone, "status", "--porcelain"), "");
});

test("the fix's own allowance caps a round, and an exhausted one calls no model", async (t) => {
  const close = (value, expected) => assert.ok(Math.abs(value - expected) < 1e-9, `${value} is about ${expected}`);
  close(reviewAllowance({ limits: LIMITS, spent: 0, spentAtStart: 0 }), 0.5);
  close(reviewAllowance({ limits: LIMITS, spent: 1.8, spentAtStart: 0 }), 0.2); // the fix has 0.2 left of its 2
  close(reviewAllowance({ limits: LIMITS, spent: 2.1, spentAtStart: 0 }), 0); // the fix's allowance is used up
  close(reviewAllowance({ limits: LIMITS, spent: 9.9, spentAtStart: 9.9 }), 0.1); // the night's budget caps it too

  const f = setup(t);
  f.state.totals.spentUsd = 5;
  await f.run("read_change");
  const stopped = await f.run("review_change");
  assert.equal(stopped.status, "failed");
  assert.match(stopped.reason, /budget is used up/);
  assert.equal(f.calls().length, 0, "no model call was made");
});

test("a leftover review run is stopped before the next attempt", async (t) => {
  const f = setup(t);
  const stopped = [];
  await f.run("read_change");
  // A crashed attempt left its session id behind: the next one kills that process before it pays again.
  f.state.current.review.sessionId = "night-2026-12-18-KEY-1-rev-r1-a1-deadbeef";
  const steps = f.stepsFor({
    tirion: {
      stopLeftover: async (id) => stopped.push(id),
      review: async () => ({ ok: false, reason: "interrupted", retryable: false, neverStarted: false, costUsd: null }),
    },
  });
  await steps.find(({ name }) => name === "review_change").execute({});
  assert.deepEqual(stopped, ["night-2026-12-18-KEY-1-rev-r1-a1-deadbeef"]);
});
