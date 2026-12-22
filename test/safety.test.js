import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createGatekeeperSteps } from "../src/agents/gatekeeper.js";
import { loadConfig } from "../src/config.js";
import { assertSafeGit, assertSafeGithub, stopReason } from "../src/core/safety.js";
import { createHandoffs } from "../src/core/handoff.js";
import { fixWorkflow, reportWorkflow } from "../src/core/workflow.js";
import { runNight } from "../src/index.js";
import { runCommand, runSupervised } from "../src/tools/command.js";
import { createGit } from "../src/tools/git.js";
import { createGithubClient } from "../src/tools/github.js";
import { CREW, fakeCrew, gitIn, mockFetch, tempDir } from "./helpers.js";

const SHA = "a".repeat(40);
const FIX = "refs/heads/nightcrew/KEY-1";

/** Runs a night of fake steps with the given .env limits. `onFix` is called in each fix's Tirion step. */
function nightWith(t, env, onFix = () => {}, options = {}) {
  const root = tempDir(t);
  writeFileSync(join(root, ".env"), env);
  const crew = ({ state }) =>
    fakeCrew({
      run_tirion: () => {
        onFix(state);
        return { status: "ok" };
      },
    });
  return runNight({ config: loadConfig(join(root, ".env")), dryRun: false, root, crew, print: () => {}, ...options });
}

test("each limit stops the night, and nothing else does", (t) => {
  const stopPath = join(tempDir(t), "STOP");
  const check = ({ totals, ...rest } = {}) =>
    stopReason({
      state: { deadlineAt: "2026-12-19T06:00:00Z", totals: { fixesStarted: 4, spentUsd: 9.99, ...totals } },
      limits: { maxFixes: 5, nightBudgetUsd: 10 },
      stopPath,
      faultsInARow: 2,
      now: new Date("2026-12-19T05:59:59Z"),
      ...rest,
    });
  assert.equal(check(), null);
  assert.equal(check({ now: new Date("2026-12-19T06:00:00Z") }), "night length");
  assert.equal(check({ totals: { fixesStarted: 5 } }), "max fixes");
  assert.equal(check({ totals: { spentUsd: 10 } }), "night budget");
  assert.equal(check({ faultsInARow: 3 }), "repeated faults");
  writeFileSync(stopPath, "");
  assert.equal(check(), "STOP file");
});

test("MAX_FIXES_PER_NIGHT ends a night", async (t) => {
  const state = await nightWith(t, "MAX_FIXES_PER_NIGHT=2");
  assert.equal(state.stopReason, "max fixes");
  assert.equal(state.totals.fixesStarted, 2);
  assert.equal(state.status, "finished");
});

test("NIGHT_BUDGET_USD ends a night", async (t) => {
  const state = await nightWith(t, "NIGHT_BUDGET_USD=3", ({ totals }) => {
    totals.spentUsd += 1.5;
  });
  assert.equal(state.stopReason, "night budget");
  assert.equal(state.totals.fixesStarted, 2);
});

test("MAX_NIGHT_HOURS ends a night once the fix in progress is done", async (t) => {
  let time = Date.parse("2026-12-18T22:00:00Z");
  const state = await nightWith(
    t,
    "MAX_NIGHT_HOURS=1",
    () => {
      time += 40 * 60_000;
    },
    { now: () => new Date(time) },
  );
  assert.equal(state.stopReason, "night length");
  assert.equal(state.totals.fixesStarted, 2);
  assert.equal(state.paused, null);
});

test("MINUTES_BETWEEN_FIXES spreads the fixes over the night, up to its limits", async (t) => {
  for (const [env, reason, hours] of [
    ["MAX_FIXES_PER_NIGHT=8\nMAX_NIGHT_HOURS=8", "max fixes", [0, 1, 2, 3, 4, 5, 6, 7]],
    ["MAX_FIXES_PER_NIGHT=8\nMAX_NIGHT_HOURS=2", "night length", [0, 1]],
  ]) {
    const start = Date.parse("2026-12-18T22:00:00Z");
    let time = start;
    const starts = [];
    const onFix = () => {
      starts.push((time - start) / 3_600_000);
      time += 10 * 60_000;
    };
    const sleep = async (ms) => {
      time += ms;
    };
    const state = await nightWith(t, `MINUTES_BETWEEN_FIXES=60\n${env}`, onFix, { now: () => new Date(time), sleep });
    assert.equal(state.stopReason, reason);
    assert.deepEqual(starts, hours);
  }
});

test("a push may only name fix branches, in full", () => {
  assertSafeGit(["push", "--quiet", "--", "url", `${SHA}:${FIX}`]);
  assertSafeGit(["push", "--quiet", `--force-with-lease=${FIX}:${SHA}`, "--", "url", `:${FIX}`]);
  const refused = [
    ["push"],
    ["push", "origin", "main"],
    ["push", "--", "url"],
    ["push", "--", "url", "main"],
    ["push", "--", "url", "HEAD"],
    ["push", "--", "url", `${SHA}:refs/heads/main`],
    ["push", "--", "url", `${SHA}:main`],
    ["push", "--", "url", `+${SHA}:${FIX}`],
    ["push", "--", "url", ":refs/heads/main"],
    ["push", "--", "url", "refs/heads/*:refs/heads/*"],
    ["push", "--", "url", `${SHA}:refs/heads/nightcrew/../main`],
    ["push", "--", "url", `${SHA}:${FIX}`, `${SHA}:refs/heads/main`],
    ["push", `--force-with-lease=refs/heads/main:${SHA}`, "--", "url", `:${FIX}`],
    ["push", "--force", "--", "url", `${SHA}:${FIX}`],
    ["push", "--all", "--", "url", `${SHA}:${FIX}`],
    ["push", "--mirror", "--", "url", `${SHA}:${FIX}`],
    ["send-pack", "url", `${SHA}:refs/heads/main`],
    ["-c", "x=y", "push", "origin", "main"],
  ];
  for (const args of refused) assert.throws(() => assertSafeGit(args), /^Error: Refusing to/, args.join(" "));
});

test("git itself refuses to push to main, and the remote does not change", async (t) => {
  const remote = tempDir(t);
  gitIn(remote, "init", "-q", "--bare", "-b", "main");
  const clone = tempDir(t);
  gitIn(clone, "init", "-q", "-b", "main");
  gitIn(clone, "commit", "-q", "--allow-empty", "-m", "x");
  const sha = gitIn(clone, "rev-parse", "HEAD");
  await assert.rejects(createGit(clone)(["push", "--", remote, `${sha}:refs/heads/main`]), /Refusing to push to/);
  await assert.rejects(createGit(clone, { dryRun: true })(["push", "--", remote, `${sha}:${FIX}`]), /in a dry run/);
  assert.equal(gitIn(remote, "for-each-ref"), "");
  await createGit(clone)(["push", "--", remote, `${sha}:${FIX}`]);
  assert.equal(gitIn(remote, "for-each-ref", "--format=%(refname)"), FIX);
});

test("GitHub requests that could write to a branch directly are refused", () => {
  for (const [method, path] of [
    ["POST", "/git/refs"],
    ["PATCH", "/git/refs/heads/main"],
    ["PUT", "/contents/cart.js"],
    ["POST", "/merges"],
    ["DELETE", "/git/refs/heads/main"],
  ]) {
    assert.throws(() => assertSafeGithub(method, path), /^Error: Refusing GitHub/);
  }
  assertSafeGithub("GET", "/git/refs");
  assertSafeGithub("PUT", "/pulls/7/merge");
});

test("a dry run cannot push, open, merge, comment on or close anything, even if asked to", async (t) => {
  const root = tempDir(t);
  const requests = mockFetch(t, () => Response.json([]));
  const clone = join(root, "clone");
  mkdirSync(clone);
  const github = createGithubClient({ token: "x", repo: "owner/shop", clone, remoteUrl: root, dryRun: true });
  for (const attempt of [
    () => github.createPull({ branch: "nightcrew/KEY-1", title: "t", body: "b" }),
    () => github.mergePull(7, SHA),
    () => github.closePull(7),
    () => github.commentOnce(7, "text"),
  ]) {
    await assert.rejects(attempt(), /in a dry run/);
  }
  const state = {
    current: {
      gate: "OK",
      prNumber: 7,
      pushedSha: SHA,
      branch: "nightcrew/KEY-1",
      round: 1,
      review: { round: 1, verdict: "approve", commitSha: SHA },
    },
  };
  const pull = { state: "open", merged_at: null, head: { sha: SHA } };
  t.mock.restoreAll();
  const more = mockFetch(t, () => Response.json(pull));
  const config = { targetRepo: "owner/shop", githubToken: "x", sonar: {} };
  const merge = createGatekeeperSteps({ config, state, root, dryRun: true }).find((step) => step.name === "merge_pr");
  await assert.rejects(merge.execute({}), /in a dry run/);
  assert.ok([...requests, ...more].every(({ method }) => method === "GET"));
});

test("nothing a step starts can wait for a person", async (t) => {
  const cwd = tempDir(t);
  // `cat` ends only if the input is closed, and opening /dev/tty works only with a terminal to ask on.
  const script = "cat; if (: < /dev/tty) 2>/dev/null; then exit 9; fi";
  const supervised = await runSupervised({ name: "ask", command: "sh", args: ["-c", script], cwd, timeoutMs: 5000 });
  assert.equal(supervised.status, "succeeded");
  assert.equal((await runCommand("cat", [], { timeout: 5000 })).stdout, "");
  gitIn(cwd, "init", "-q");
  gitIn(cwd, "config", "commit.gpgSign", "true");
  gitIn(cwd, "config", "gpg.program", "false");
  const identity = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t" };
  await createGit(cwd)(["commit", "--quiet", "--allow-empty", "-m", "x"], { env: identity });
});

test("no workflow has a step that waits for approval or input, and no source file reads the terminal", () => {
  // The agents' own workflows are checked too, wherever they are nested.
  const kindsIn = ({ nodes }) => nodes.flatMap((node) => (node.kind === "workflow" ? kindsIn(node.config.workflow) : [node.kind]));
  const handoffs = createHandoffs({});
  for (const build of [(dryRun) => fixWorkflow(CREW, handoffs, { dryRun }), (dryRun) => reportWorkflow(Object.values(CREW).flat(), { dryRun })]) {
    for (const dryRun of [true, false]) {
      assert.deepEqual([...new Set(kindsIn(build(dryRun)))].sort(), ["input", "output", "tool"]);
    }
  }
  const src = join(import.meta.dirname, "..", "src");
  for (const file of readdirSync(src, { recursive: true }).filter((name) => name.endsWith(".js"))) {
    assert.doesNotMatch(readFileSync(join(src, file), "utf8"), /readline|process\.stdin|\bprompt\(/, file);
  }
});
