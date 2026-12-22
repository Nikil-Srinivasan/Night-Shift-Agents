import { existsSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { rememberTry } from "../core/memory.js";
import { reviewApproves } from "../core/review.js";
import { defineStep } from "../core/step.js";
import { clonePath } from "../tools/git.js";
import { createGithubClient } from "../tools/github.js";
import { createSonarClient } from "../tools/sonar.js";
import { fixPatchPath, oneLine } from "./fixer.js";

const POLL_MS = 15_000;
const CHANGE_LINES = 10;
const CHANGE_WIDTH = 160;
const CONFIRM_SECONDS = 300;
const MERGE_ATTEMPTS = 3;
const MERGE_REFUSED = new Set([405, 409, 422]); // Not mergeable, or not at our commit.

const describeConditions = (conditions) =>
  conditions.map(({ metric, actual, fails }) => `${metric}=${actual ?? "unknown"} (fails if ${fails})`).join(", ");

function gateFailure({ gate, failed, problem, pushedSha }) {
  if (gate === "TIMEOUT") {
    const cause = problem ?? `SonarQube did not analyse commit ${pushedSha.slice(0, 12)}`;
    return `gate timeout: ${cause}`;
  }
  const conditions = failed ? `: ${failed}` : "";
  return `quality gate ${gate}${conditions}`;
}

/** Inline code for a name the repository chose: a backtick of its own would end the span early. */
const code = (text) => `\`${oneLine(text).replaceAll("`", "'")}\``;

/**
 * The first removed and added lines of a patch, for the log line of the merge, where the morning report
 * reads them. `change_lines` counts them all, so the report can say how many it does not show.
 */
export function changeExcerpt(patch) {
  const changed = [];
  let inHunk = false;
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) inHunk = false;
    else if (line.startsWith("@@")) inHunk = true;
    else if (inHunk && /^[-+]/.test(line)) changed.push(line.length > CHANGE_WIDTH ? `${line.slice(0, CHANGE_WIDTH)}…` : line);
  }
  return changed.length > 0 ? { change: changed.slice(0, CHANGE_LINES).join("\n"), change_lines: changed.length } : {};
}

/** The issue's text can contain anything, so it goes in an indented block, where Markdown has no effect. */
function pullText({ issueKey, rule, severity, file, startLine, message, files = [], round = 1, summary = null, testerNote = null }) {
  const place = startLine ? `${file}:${startLine}` : file;
  const details = [
    `Issue:    ${issueKey}`,
    `Rule:     ${rule}`,
    `Severity: ${severity}`,
    `Place:    ${place}`,
    `Message:  ${message}`,
    `Changed:  ${files.join(", ")}`,
  ];
  // What the fix run said about its own change: the crew invents none of it. A run that said nothing
  // leaves those lines out, and the directories of the changed files stand in for the area.
  const areas = [...new Set(files.map((one) => dirname(one)))].filter((one) => one && one !== ".");
  const change = [
    ...(summary?.rootCause ? [`- **Root cause:** ${oneLine(summary.rootCause)}`] : []),
    ...(summary?.fix ? [`- **Fix:** ${oneLine(summary.fix)}`] : []),
    `- **Files:** ${files.length > 0 ? files.map(code).join(", ") : "(none recorded)"}`,
    ...(summary?.area ? [`- **Area:** ${oneLine(summary.area)}`] : areas.length > 0 ? [`- **Area:** ${areas.map(code).join(", ")}`] : []),
  ];
  return {
    // The title says who did this: a reader of the pull request list should know at a glance.
    title: `[Automated] Fix ${rule} in ${oneLine(file)}`,
    body: [
      "> **Automated change** by the Tech Debt Night Crew: headless Tirion fixed one SonarQube issue in a",
      "> clean checkout, and the project's own tests passed on it.",
      "",
      "### The issue",
      `- **Rule:** ${code(rule)}${severity ? ` (severity ${oneLine(severity)})` : ""}`,
      `- **Where:** ${code(place)}`,
      `- **SonarQube issue:** ${code(issueKey)}`,
      "",
      "### The change",
      ...change,
      "",
      "### Verification",
      "- **Tests:** the project's own tests passed on this change.",
      // A later round says so: the Reviewer reads this description before the diff.
      ...(round > 1 ? [`- **Review round ${round}:** this revision answers the review on this pull request.`] : []),
      "",
      "### SonarQube's record",
      "",
      ...details.map((line) => `    ${oneLine(line)}`),
      "",
      ...(testerNote
        ? ["### The Tester's check", "", ...testerNote.split("\n").map((line) => `    ${oneLine(line)}`), ""]
        : []),
      "This is merged automatically if the SonarQube quality gate passes and the review approves it, and closed if either does not.",
    ].join("\n"),
  };
}

/** `state.current` is the fix in progress, and `memory` remembers each try. `sleep` and `now` are replaced in tests. */
export function createGatekeeperSteps({
  config,
  state,
  root,
  dryRun = false,
  memory = null,
  sonar = createSonarClient(config.sonar),
  github = createGithubClient({
    token: config.githubToken,
    repo: config.targetRepo,
    clone: clonePath(root, config.targetRepo),
    dryRun,
  }),
  sleep = delay,
  now = () => new Date(),
}) {
  const deadlineIn = (seconds) => new Date(now().getTime() + seconds * 1000).toISOString();

  /**
   * Calls `check` until it returns a result or the deadline passes. The deadline is in the state, so a
   * restart does not extend it. An error only counts if it lasts until the deadline.
   */
  async function poll(deadlineAt, check) {
    for (let polls = 1; ; polls += 1) {
      let problem = null;
      try {
        const result = await check();
        if (result) return { ...result, polls };
      } catch (error) {
        problem = error.message;
      }
      const left = Date.parse(deadlineAt) - now().getTime();
      if (left <= 0) return { timedOut: true, problem, polls };
      await sleep(Math.min(POLL_MS, left));
    }
  }

  async function pushBranch() {
    const { branch, commitSha, pushedSha, round = 1 } = state.current;
    const log = { branch, sha: commitSha.slice(0, 12), round };
    // A revision may move the branch forward from the commit the pull request already has, and no further.
    if (await github.pushBranch(branch, commitSha, { from: pushedSha })) return { status: "ok", pushedSha: commitSha, round, log };
    const reason = "the branch on GitHub holds other commits";
    return { status: "failed", reason, log: { ...log, reason } };
  }

  async function openPull() {
    const { branch, pushedSha, round = 1, prNumber } = state.current;
    const existing = await github.findOpenPull(branch);
    // A later round revises a pull request that is already open: it may never open a second one.
    if (!existing && round > 1) {
      const reason = `pull request #${prNumber} is no longer open`;
      return { status: "failed", reason, log: { pr: prNumber, round, reason } };
    }
    let pull = existing;
    try {
      pull ??= await github.createPull({ branch, ...pullText(state.current) });
    } catch (error) {
      if (error.status !== 422) throw error;
      // Either an earlier try did open it and its answer was lost, or GitHub refuses this one.
      pull = await github.findOpenPull(branch);
      if (!pull) {
        await github.deleteBranch(branch, pushedSha);
        return { status: "failed", reason: error.message, log: { reason: error.message } };
      }
    }
    // The description must describe the change the next review is about, its round included.
    const text = pullText({ ...state.current, round });
    if (existing && pull.body !== text.body) await github.updatePull({ number: pull.number, body: text.body });
    return {
      status: "ok",
      prNumber: pull.number,
      prUrl: pull.html_url,
      round,
      gateDeadlineAt: deadlineIn(config.limits.gateTimeoutSeconds),
      log: { pr: pull.number, url: pull.html_url, round, reused: Boolean(existing) },
    };
  }

  async function waitForGate() {
    const { prNumber, pushedSha, gateDeadlineAt } = state.current;
    const { gate = "TIMEOUT", failedConditions = [], problem, polls } = await poll(gateDeadlineAt, () =>
      sonar.pullRequestGate(prNumber, pushedSha),
    );
    const failed = describeConditions(failedConditions);
    const log = { pr: prNumber, gate, failed_conditions: failed || null, polls };
    if (gate === "OK") return { status: "ok", gate, failedConditions: [], log };
    const reason = gateFailure({ gate, failed, problem, pushedSha });
    // A timeout says nothing about the change, so only a real verdict goes back to Tirion.
    const feedback = gate === "TIMEOUT" ? null : await gateFeedback(prNumber, reason);
    const issues = feedback ? { new_issues: feedback.newIssues } : {};
    return { status: "failed", gate, failedConditions, reason, feedback: feedback?.text ?? null, log: { ...log, ...issues, reason } };
  }

  /** What SonarQube said about the change, for Tirion's next try. Without the issue list, the verdict alone. */
  async function gateFeedback(prNumber, reason) {
    let found = [];
    try {
      found = await sonar.pullRequestIssues(prNumber);
    } catch {
      // The verdict is still worth passing on.
    }
    const lines = found.map(({ rule, message, file, line }) => `- ${rule} at ${file}${line ? `:${line}` : ""}: ${oneLine(message)}`);
    const text = [`SonarQube ${reason}.`, ...(lines.length > 0 ? ["New issues it found in the change:", ...lines] : [])];
    return { text: text.join("\n"), newIssues: found.length };
  }

  /** Returns `{ mergeSha }` once merged, or `{ reason }` when GitHub will not merge it. */
  async function merge({ prNumber, pushedSha }) {
    let refusal;
    for (let attempt = 1; ; attempt += 1) {
      const pull = await github.getPull(prNumber);
      if (pull.merged_at) return { mergeSha: pull.merge_commit_sha };
      if (pull.state !== "open") return { reason: "someone closed the pull request" };
      if (pull.head.sha !== pushedSha) return { reason: "the pull request changed after its analysis" };
      if (attempt > MERGE_ATTEMPTS) return { reason: `merge refused: ${refusal}` };
      try {
        return { mergeSha: (await github.mergePull(prNumber, pushedSha)).sha };
      } catch (error) {
        if (!MERGE_REFUSED.has(error.status)) throw error;
        refusal = error.message; // Can be temporary, while GitHub works out whether it can merge.
      }
      await sleep(POLL_MS);
    }
  }

  async function mergePull() {
    const { gate, prNumber, branch, pushedSha, round, review } = state.current;
    // The verdict is the point of the whole change: no merge without an approving review of this commit.
    if (!reviewApproves({ review, round, commitSha: pushedSha })) {
      throw new Error(`Refusing to merge #${prNumber}: round ${round} of the review says ${review?.verdict ?? "nothing"}`);
    }
    if (gate !== "OK") throw new Error(`Refusing to merge #${prNumber}: its quality gate is ${gate}`);
    const pull = await github.getPull(prNumber);
    if (pull.head?.sha !== pushedSha) {
      const reason = "the pull request changed after its analysis";
      return { status: "failed", reason, log: { pr: prNumber, reason } };
    }
    const { mergeSha, reason } = await merge(state.current);
    if (reason) return { status: "failed", reason, log: { pr: prNumber, reason } };
    await github.deleteBranch(branch, pushedSha);
    // Only the log line gets the change: the report shows what was merged, from the log alone.
    const patch = root ? fixPatchPath(root, state.current.issueKey, state.current.round ?? 1) : null;
    const change = patch && existsSync(patch) ? changeExcerpt(readFileSync(patch, "utf8")) : {};
    return {
      status: "ok",
      outcome: "merged",
      mergeSha,
      confirmDeadlineAt: deadlineIn(CONFIRM_SECONDS),
      log: { pr: prNumber, sha: mergeSha.slice(0, 12), ...change },
    };
  }

  async function closePull() {
    const { prNumber, branch, pushedSha, reason, review } = state.current;
    // A review that asked for changes is why this pull request is closed; otherwise the gate's reason.
    const why = reason ?? review?.reason ?? "the review asked for changes";
    const pull = await github.getPull(prNumber);
    const outcome = pull.merged_at ? "merged" : "closed"; // A person may have merged it meanwhile.
    if (outcome === "closed") {
      await github.commentOnce(prNumber, `Tech Debt Night Crew closed this pull request:\n\n    ${oneLine(why)}`);
      if (pull.state === "open") await github.closePull(prNumber);
    }
    await github.deleteBranch(branch, pushedSha);
    return { status: "ok", outcome, log: { pr: prNumber, outcome, reason: why } };
  }

  /**
   * Nothing merges without a verdict, and a pull request no review could judge is left for a person:
   * open, with its branch, and recorded without feedback so Scout does not pick the issue up again.
   */
  async function leaveOpen() {
    const { prNumber, branch, review, reason } = state.current;
    const why = review?.reason ?? reason ?? "the review gave no verdict";
    return { status: "ok", outcome: "open", reason: why, log: { pr: prNumber, branch, outcome: "open", reason: why } };
  }

  /** The gate judges only new code, so this checks whether the issue itself is gone. It never fails a merge. */
  async function confirmOnMain() {
    const { issueKey, mergeSha, confirmDeadlineAt } = state.current;
    const { issueStatus = "not confirmed", polls } = await poll(confirmDeadlineAt, async () => {
      const analysed = (await sonar.mainCommit()) === mergeSha; // Read first, so the issue's status is at least as new.
      const status = await sonar.issueStatus(issueKey);
      if (status === "FIXED") return { issueStatus: "fixed" };
      return analysed && status ? { issueStatus: "still open" } : null;
    });
    return { status: "ok", issueStatus, log: { issue_status: issueStatus, polls } };
  }

  /** What the try did and why it ended so, for Scout's next pick of the issue. Losing it loses no outcome. */
  async function remember(entry) {
    if (!memory) return {};
    try {
      const { issueKey, lastStep } = state.current;
      await rememberTry(memory, { ...entry, issueKey, lastStep, fix: state.current });
      return {};
    } catch (error) {
      return { memory_error: error.message };
    }
  }

  /** Records how the fix ended, so Scout does not pick the issue again and the Reporter can list it. */
  async function recordOutcome() {
    const { issueKey, outcome = "failed", reason = null, prNumber = null, feedback = null, ...fix } = state.current ?? {};
    if (!issueKey) return { status: "none" };
    // Feedback from the tests or the gate lets Scout give the issue one more try, with that feedback.
    const tries = (state.attempted[issueKey]?.tries ?? 0) + 1;
    const entry = { nightId: state.nightId, outcome, reason, prNumber, tries, feedback: outcome === "merged" ? null : feedback };
    if (prNumber) {
      const { prUrl, gate, failedConditions, mergeSha = null, issueStatus = null } = fix;
      Object.assign(entry, { prUrl, gate, failedConditions, mergeSha, issueStatus });
    }
    // The review belongs to the try: the verdict it ended on, and how many rounds it took.
    if (fix.review?.verdict) entry.review = { verdict: fix.review.verdict, rounds: fix.round ?? null };
    const remembered = await remember(entry);
    state.attempted[issueKey] = entry;
    // A state file written by an earlier build has no counter for an outcome it never had.
    state.totals[outcome] = (state.totals[outcome] ?? 0) + 1;
    return { status: "ok", log: { outcome, reason, pr: prNumber, spent_usd: state.totals.spentUsd, review: entry.review?.verdict ?? null, rounds: entry.review?.rounds ?? null, ...remembered } };
  }

  /** Logs the gate of the main branch for the report. A failure is logged too: the report must still be written. */
  async function checkMainGate() {
    try {
      const { gate, failedConditions, commitSha } = await sonar.mainGate();
      const failed = describeConditions(failedConditions);
      return { status: "ok", log: { main_gate: gate, main_sha: commitSha?.slice(0, 12), failed_conditions: failed || null } };
    } catch (error) {
      return { status: "failed", log: { reason: error.message } };
    }
  }

  return [
    defineStep({ name: "push_branch", description: "Push the fix branch.", execute: pushBranch }),
    defineStep({ name: "open_pr", description: "Open a pull request, or reuse the existing one.", execute: openPull }),
    defineStep({ name: "wait_for_gate", description: "Wait for the SonarQube quality gate.", execute: waitForGate }),
    defineStep({ name: "merge_pr", description: "Merge the pull request after the gate passes.", execute: mergePull }),
    defineStep({ name: "close_pr", description: "Close the pull request and say why.", execute: closePull }),
    defineStep({ name: "leave_open", description: "Leave a pull request no review could judge open for a person.", execute: leaveOpen }),
    defineStep({ name: "confirm_on_main", description: "Check whether the issue is fixed on main.", execute: confirmOnMain }),
    defineStep({ name: "record_outcome", description: "Record how the fix ended.", execute: recordOutcome }),
    defineStep({ name: "check_main_gate", description: "Read the quality gate of main for the report.", execute: checkMainGate }),
  ];
}
