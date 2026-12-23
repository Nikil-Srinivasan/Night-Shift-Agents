// `npm run review`: one pass over the crew's own open pull requests whose current commit carries no
// review. Every decision is shared with the night (src/core/review.js), so a pull request reviewed here
// is reviewed exactly as the night would have reviewed it. It never closes one: closing stays inside the
// night, where the gate is waited for and the round ceiling is known.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { loadConfig } from "./config.js";
import { createLogger } from "./core/log.js";
import { checkSetup } from "./core/preflight.js";
import {
  cappedDiff,
  checkedVerdict,
  issueFromPull,
  mergeAllowed,
  postReview,
  postReviewBlocked,
  reviewBlocked,
  reviewMarkerFor,
  reviewPrompt,
  VERDICT_SCHEMA,
} from "./core/review.js";
import { BRANCH_PREFIX } from "./core/safety.js";
import { clonePath, createGit, githubAuth, githubUrl } from "./tools/git.js";
import { createGithubClient } from "./tools/github.js";
import { createSonarClient } from "./tools/sonar.js";
import { createTirion } from "./tools/tirion.js";

const POLL_MS = 15_000;

const pad = (number) => String(number).padStart(2, "0");
const localDate = (date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
const short = (sha) => String(sha ?? "").slice(0, 12);

/** The crew's own open pull requests, as GitHub lists them. Anything else is never touched. */
const crewPulls = (pulls, repo) =>
  pulls.filter((pull) => pull.head?.ref?.startsWith(BRANCH_PREFIX) && pull.head?.repo?.full_name === repo);

/**
 * One pass, over the pull requests GitHub lists, up to `MAX_REVIEWS_PER_RUN`. It writes its own log and
 * its own state file and never reads the night's, so a daytime pass cannot disturb an unfinished night.
 */
export async function reviewOpenPulls({
  config,
  root,
  print = console.log,
  github = createGithubClient({ token: config.githubToken, repo: config.targetRepo, clone: clonePath(root, config.targetRepo) }),
  // Only the second account may submit an APPROVE: the crew's own account opened every pull request.
  reviews = config.reviewGithubToken
    ? createGithubClient({ token: config.reviewGithubToken, repo: config.targetRepo, clone: clonePath(root, config.targetRepo) })
    : null,
  sonar = createSonarClient(config.sonar),
  tirion = createTirion({
    timeoutSeconds: config.limits?.tirionTimeoutSeconds,
    reviewTimeoutSeconds: config.limits?.reviewTimeoutSeconds,
    settingsPath: config.tirionSettings,
  }),
  now = () => new Date(),
  sleep = delay,
}) {
  const { limits } = config;
  const clone = clonePath(root, config.targetRepo);
  const git = createGit(clone);
  const log = createLogger({
    logPath: join(root, "runs", `review-${localDate(now())}.log`),
    statePath: join(root, "state", "review.json"),
    state: { log: { seq: 0, lastLine: null } },
    secrets: config.secrets,
    now,
  });

  let spentUsd = 0;

  /** The target, cloned once into the same `workdir/` clone the crew uses for its fixes. */
  async function cloneTarget() {
    if (existsSync(clone)) return;
    const partial = `${clone}.partial`;
    mkdirSync(dirname(clone), { recursive: true });
    rmSync(partial, { recursive: true, force: true });
    await createGit(dirname(clone))(["clone", "--quiet", "--", githubUrl(config.targetRepo), partial], {
      env: githubAuth(config.githubToken),
    });
    renameSync(partial, clone);
  }

  /** The pull request's whole change, read from the clone. Not `-x`: the installed dependencies stay. */
  async function readChange(head) {
    await git(["fetch", "--quiet", "--prune", "origin"], { env: githubAuth(config.githubToken) });
    await git(["checkout", "--force", "--detach", head]);
    await git(["clean", "-fd"]);
    const base = await git(["merge-base", "origin/HEAD", head]).catch(() => null);
    if (!base) return null;
    const diff = await git(["diff", "--no-renames", "--no-ext-diff", "--no-textconv", `${base}..${head}`]);
    return cappedDiff(diff);
  }

  /** The gate's verdict for this exact commit, waiting up to the gate timeout for the analysis. */
  async function gateOf(prNumber, head) {
    const deadline = now().getTime() + limits.gateTimeoutSeconds * 1000;
    for (;;) {
      const result = await sonar.pullRequestGate(prNumber, head).catch(() => null);
      if (result) return result.gate;
      if (now().getTime() >= deadline) return "TIMEOUT";
      await sleep(POLL_MS);
    }
  }

  /** Reviews one pull request, and merges it only on an approving verdict and a passing gate. */
  async function reviewOne(pull) {
    const number = pull.number;
    const head = pull.head.sha;
    const issueKey = pull.head.ref.slice(BRANCH_PREFIX.length);
    // The first review of this commit: a review of an older commit does not count for a newer one.
    const round = 1;
    const what = { event: "review", pr: number, issue: issueKey, round };
    await cloneTarget();
    const diff = await readChange(head);
    if (diff === null) {
      log({ ...what, status: "left", reason: `cannot read the change at ${short(head)}` });
      return { outcome: "left", reason: "the change could not be read" };
    }
    // The same gate the night's Reviewer applies: the Tester's check, and a description of this change.
    const blocked = reviewBlocked({ pull, diff, issueKey });
    if (blocked) {
      const posted = await postReviewBlocked({ github, prNumber: number, commitSha: head, heading: blocked.heading, lines: blocked.lines });
      log({ ...what, status: "left", reason: blocked.reason, posted });
      return { outcome: "left", reason: blocked.reason };
    }
    const budgetUsd = Math.min(limits.reviewBudgetUsd, limits.nightBudgetUsd - spentUsd);
    if (budgetUsd <= 0) {
      log({ ...what, status: "left", reason: "the night's budget is used up" });
      return { outcome: "left", reason: "budget used up" };
    }
    const resultFile = resolve(root, "state", "reviews", `pull-${number}-r${round}.json`);
    const sessionId = `review-${localDate(now())}-${issueKey}-r${round}-${randomUUID().slice(0, 8)}`;
    spentUsd += budgetUsd;
    const run = await tirion.review({
      prompt: reviewPrompt({ issue: { ...issueFromPull(pull), issueKey }, pull, diff, round }),
      cwd: clone,
      sessionId,
      resultFile,
      budgetUsd,
      schema: VERDICT_SCHEMA,
    });
    spentUsd += (run.costUsd ?? budgetUsd) - budgetUsd;
    const cost = run.costKnown === false ? { cost_usd: null, cost_unknown: true, budget_counted_usd: run.costUsd } : { cost_usd: run.costUsd };
    const checked = run.ok ? checkedVerdict(run.verdict) : null;
    if (!checked) {
      const reason = run.reason ?? "the review gave no verdict";
      log({ ...what, status: "left", reason, ...cost });
      return { outcome: "left", reason };
    }
    const posted = await postReview({ github, reviews, prNumber: number, commitSha: head, round, verdict: checked.verdict, comment: checked.comment });
    log({ ...what, status: "reviewed", verdict: checked.verdict, posted, comment_chars: checked.comment.length, ...cost });
    print(`#${number} ${issueKey}: ${checked.verdict} (${posted}) at ${short(head)}`);
    const gate = await gateOf(number, head);
    const review = { verdict: checked.verdict, round, commitSha: head };
    if (!mergeAllowed({ review, round, pushedSha: head, headSha: head, gate })) {
      const reason = checked.verdict === "approve" ? `the quality gate is ${gate}` : "the review asked for changes";
      log({ ...what, status: "left", gate, reason });
      return { outcome: "left", reason };
    }
    await github.mergePull(number, head);
    await github.deleteBranch(pull.head.ref, head);
    log({ ...what, status: "merged", verdict: checked.verdict, gate, sha: short(head) });
    print(`#${number} ${issueKey}: merged`);
    return { outcome: "merged" };
  }

  const listed = crewPulls(await github.listOpenPulls(), config.targetRepo);
  const chosen = listed.slice(0, limits.maxReviewsPerRun);
  print(`${chosen.length} of ${listed.length} open pull request(s) of the crew to look at.`);
  let left = 0;
  for (const pull of chosen) {
    if (await github.hasMarker(pull.number, reviewMarkerFor(pull.head.sha))) {
      log({ event: "review", pr: pull.number, status: "skipped", reason: "already reviewed at this commit" });
      continue;
    }
    const { outcome, reason } = await reviewOne(pull);
    if (outcome === "left") {
      left += 1;
      print(`#${pull.number}: left open (${reason})`);
    }
  }
  log({ event: "finish", worked: chosen.length, left, spent_usd: spentUsd });
  return { listed: listed.length, worked: chosen.length, left, spentUsd };
}

const FLAGS = { check: { type: "boolean", default: false } };

/** Returns the process exit code: 0 when every pull request it looked at was dealt with, 1 otherwise. */
export async function main(args, { root = process.cwd(), print = console.log, printError = console.error, preflight = checkSetup } = {}) {
  try {
    const { values } = parseArgs({ args, options: FLAGS });
    const config = loadConfig(join(root, ".env"));
    if (config.missing.length > 0) {
      printError(`Not set in .env: ${config.missing.join(", ")}`);
      return 1;
    }
    const results = await preflight({ config, root });
    for (const { name, problem } of results) (problem ? printError : print)(`${name}: ${problem ?? "ok"}`);
    if (values.check) return results.every(({ problem }) => !problem) ? 0 : 1;
    if (results.some(({ problem }) => problem)) {
      printError("Nothing was reviewed: fix the checks above.");
      return 1;
    }
    const { left } = await reviewOpenPulls({ config, root, print });
    return left === 0 ? 0 : 1;
  } catch (error) {
    printError(error.message);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
