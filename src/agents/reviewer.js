import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { cappedDiff, checkedVerdict, postReview, postReviewBlocked, reviewBlocked, reviewPrompt, VERDICT_SCHEMA } from "../core/review.js";
import { defineStep } from "../core/step.js";
import { clonePath, createGit } from "../tools/git.js";
import { createGithubClient } from "../tools/github.js";
import { createTirion } from "../tools/tirion.js";
import { oneLine } from "./fixer.js";

const MAX_ATTEMPTS = 2;

/** What one review round may draw: its own cap, the fix's leftover allowance, and the night's, never less than nothing. */
export function reviewAllowance({ limits = {}, spent = 0, spentAtStart = spent }) {
  const fixLeft = (limits.fixBudgetUsd ?? 0) - (spent - spentAtStart);
  return Math.max(0, Math.min(limits.reviewBudgetUsd ?? 0, fixLeft, (limits.nightBudgetUsd ?? 0) - spent));
}

/** Why this pull request may not be reviewed, or null. Each reason would make the verdict about something else. */
export function reviewProblem(pull, fix) {
  if (!pull) return `there is no pull request #${fix.prNumber}`;
  if (pull.state !== "open" || pull.merged_at) return `pull request #${fix.prNumber} is not open`;
  if (pull.head?.ref !== fix.branch) return `pull request #${fix.prNumber} is not our branch`;
  if (pull.head?.sha !== fix.pushedSha) return "the pull request moved after its analysis";
  return null;
}

/** The round's verdict as it was saved, or null. It is read before the model is called, so a crash cannot pay twice. */
function readSaved(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

/** `state.current` is the fix in progress: the Reviewer never works on anything else. */
export function createReviewerSteps({
  config,
  state,
  save,
  root,
  dryRun = false,
  github = createGithubClient({ token: config.githubToken, repo: config.targetRepo, clone: clonePath(root, config.targetRepo), dryRun }),
  // Only the second account may submit an APPROVE: the crew's own account opened every pull request.
  reviews = config.reviewGithubToken
    ? createGithubClient({ token: config.reviewGithubToken, repo: config.targetRepo, clone: clonePath(root, config.targetRepo), dryRun })
    : null,
  tirion = createTirion({
    timeoutSeconds: config.limits?.tirionTimeoutSeconds,
    reviewTimeoutSeconds: config.limits?.reviewTimeoutSeconds,
    settingsPath: config.tirionSettings,
  }),
}) {
  const clone = clonePath(root, config.targetRepo);
  const git = createGit(clone, { dryRun });
  const round = () => state.current?.round ?? 1;
  const file = (suffix) => resolve(root, "state", "reviews", `${state.current.issueKey}-r${round()}${suffix}`);

  /** The clone at exactly the commit the pull request is at, with the stray files a crash left behind gone. */
  async function readDiff() {
    await git(["checkout", "--force", "--detach", state.current.pushedSha]);
    // Not `-x`: the installed dependencies stay, so the next round's tests do not pay for them again.
    await git(["clean", "-fd"]);
    if (await git(["status", "--porcelain"])) return null;
    const { baseSha, prBaseSha, pushedSha } = state.current;
    const args = ["--no-renames", "--no-ext-diff", "--no-textconv", `${prBaseSha ?? baseSha}..${pushedSha}`];
    return cappedDiff(await git(["diff", ...args]));
  }

  return [
    defineStep({
      name: "read_change",
      description: "Gather the issue, the pull request and the change for the review.",
      execute: async () => {
        const fix = state.current ?? {};
        const pull = await github.getPull(fix.prNumber).catch(() => null);
        const problem = reviewProblem(pull, fix);
        if (problem) return { status: "failed", reason: problem, log: { round: round(), pr: fix.prNumber, reason: problem } };
        const diff = await readDiff();
        if (diff === null) {
          const reason = "the clone does not match the change";
          return { status: "failed", reason, log: { round: round(), pr: fix.prNumber, reason } };
        }
        // The review waits for the Tester's check, and for a description that describes this change: what it
        // finds is posted as a comment, and nothing merges on it.
        const blocked = reviewBlocked({ pull, diff, fix, issueKey: fix.issueKey });
        if (blocked) {
          const posted = await postReviewBlocked({
            github,
            prNumber: fix.prNumber,
            commitSha: fix.pushedSha,
            heading: blocked.heading,
            lines: blocked.lines,
          });
          return { status: "failed", reason: blocked.reason, log: { round: round(), pr: fix.prNumber, blocked: true, posted } };
        }
        mkdirSync(dirname(file("")), { recursive: true });
        writeFileSync(file(".prompt.txt"), reviewPrompt({ issue: fix, pull, diff, round: round(), previous: fix.lastReview ?? null }));
        // This round's verdict starts empty, so nothing an earlier round said can be read as this one's.
        Object.assign(state.current, { review: { round: round() } });
        save();
        return { status: "ok", log: { round: round(), pr: fix.prNumber, diff_lines: diff.split("\n").length } };
      },
    }),

    defineStep({
      name: "review_change",
      description: "Run one read-only review run and keep its verdict.",
      execute: async () => {
        const fix = state.current;
        const saved = readSaved(file(".verdict.json"));
        if (saved) return { status: saved.ok ? "ok" : "failed", reason: saved.ok ? null : saved.reason, verdict: saved.verdict ?? null, log: { round: round(), verdict: saved.verdict ?? null, saved: true } };
        const path = file(".prompt.txt");
        if (!readSavedText(path)) return { status: "failed", reason: "the review prompt is missing", log: { round: round() } };
        if (fix.review?.sessionId) await tirion.stopLeftover(fix.review.sessionId);
        let result = { ok: false, reason: "the review was interrupted too often" };
        while ((fix.review.attempt ?? 0) < MAX_ATTEMPTS) {
          const budgetUsd = reviewAllowance({ limits: config.limits, spent: state.totals.spentUsd, spentAtStart: fix.spentAtStart ?? state.totals.spentUsd });
          if (budgetUsd <= 0) return { status: "failed", reason: "the fix's budget is used up", log: { round: round() } };
          fix.review.attempt = (fix.review.attempt ?? 0) + 1;
          fix.review.sessionId = `night-${state.nightId}-${fix.issueKey}-rev-r${round()}-a${fix.review.attempt}-${randomUUID().slice(0, 8)}`;
          // The full budget is on disk before Tirion starts, so a crash cannot hide spending.
          state.totals.spentUsd += budgetUsd;
          save();
          result = await tirion.review({
            prompt: readSavedText(path),
            cwd: clone,
            sessionId: fix.review.sessionId,
            resultFile: file("-result.json"),
            budgetUsd,
            schema: VERDICT_SCHEMA,
          });
          result.costKnown = result.costUsd != null;
          result.costUsd ??= budgetUsd;
          state.totals.spentUsd += result.costUsd - budgetUsd;
          // Every other issue would fail the same way, so this is a fault and the issue does not count as tried.
          if (result.neverStarted) throw new Error(`Tirion could not start: ${result.reason}`);
          if (!result.retryable) break;
        }
        const verdict = result.ok ? checkedVerdict(result.verdict) : null;
        const cost = result.costKnown === false ? { cost_usd: null, cost_unknown: true, budget_counted_usd: result.costUsd } : { cost_usd: result.costUsd };
        const log = { round: round(), attempt: fix.review.attempt, exit: result.exit, class: result.classification, ...cost };
        if (!verdict) {
          const reason = result.reason ?? "the review gave no verdict";
          writeFileSync(file(".verdict.json"), JSON.stringify({ ok: false, reason, attempt: fix.review.attempt }));
          return { status: "failed", reason, log: { ...log, reason } };
        }
        Object.assign(fix.review, {
          verdict: verdict.verdict,
          comment: verdict.comment,
          summary: oneLine(verdict.summary),
          reason: oneLine(verdict.summary),
          commitSha: fix.pushedSha,
          costUsd: result.costUsd,
        });
        writeFileSync(file(".verdict.json"), JSON.stringify({ ok: true, ...verdict, attempt: fix.review.attempt, commitSha: fix.pushedSha }));
        save();
        return { status: "ok", verdict: verdict.verdict, log: { ...log, verdict: verdict.verdict, comment_chars: verdict.comment.length } };
      },
    }),

    defineStep({
      name: "post_review",
      description: "Post the review on the pull request, and approve it or ask for changes.",
      execute: async () => {
        const fix = state.current;
        const { verdict, comment } = fix.review ?? {};
        const log = { round: round(), pr: fix.prNumber, verdict: verdict ?? null };
        if (!verdict || !comment) {
          return { status: "failed", reason: "there is no verdict to post", log: { ...log, reason: "there is no verdict to post" } };
        }
        const event = await postReview({
          github,
          reviews,
          prNumber: fix.prNumber,
          commitSha: fix.pushedSha,
          round: round(),
          verdict,
          comment,
        });
        return { status: "ok", log: { ...log, event } };
      },
    }),
  ];
}

/** The prompt as it was written, or null. A big prompt is read here rather than carried in the state. */
function readSavedText(path) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}
