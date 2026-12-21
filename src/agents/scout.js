import { rememberedTries } from "../core/memory.js";
import { isProtectedFile } from "../core/safety.js";
import { defineStep } from "../core/step.js";

export const DRY_RUN_PICKS = 5;
export const MAX_TRIES = 2;

/**
 * An issue is tried once, and once more only if the tests or the SonarQube gate said why the first
 * fix failed. That feedback goes into Tirion's prompt. Without feedback, the same prompt would fail the same way.
 */
const canTry = (record) => !record || (Boolean(record.feedback) && record.outcome !== "merged" && (record.tries ?? 1) < MAX_TRIES);

const SEVERITIES = ["BLOCKER", "HIGH", "MEDIUM", "LOW", "INFO"];
const OLD_SEVERITIES = { BLOCKER: "BLOCKER", CRITICAL: "HIGH", MAJOR: "MEDIUM", MINOR: "LOW", INFO: "INFO" };
const MINUTES = { d: 8 * 60, h: 60, min: 1 }; // SonarQube counts 8 hours as a day.

function severityOf({ impacts = [], severity }) {
  const found = SEVERITIES.find((level) => impacts.some((impact) => impact.severity === level));
  return found ?? OLD_SEVERITIES[severity] ?? "INFO";
}

/** Minutes in an effort such as "1h30min". SonarQube's "0min" means no estimate, so it counts as unknown. */
function effortMinutes(effort = "") {
  let minutes = 0;
  for (const [, amount, unit] of effort.matchAll(/(\d{1,9})(d|h|min)/g)) minutes += Number(amount) * MINUTES[unit];
  return minutes || Infinity;
}

const lineCount = ({ textRange }) => (textRange ? textRange.endLine - textRange.startLine + 1 : Infinity);

/** Most severe first, then smallest change first; unknown sizes go last. The key keeps the order stable. */
function rankIssues(issues) {
  const ranked = issues.map((issue) => ({
    issue,
    rank: [SEVERITIES.indexOf(severityOf(issue)), effortMinutes(issue.effort), lineCount(issue), issue.key],
  }));
  ranked.sort((a, b) => {
    const at = a.rank.findIndex((value, index) => value !== b.rank[index]);
    if (at === -1) return 0;
    return a.rank[at] < b.rank[at] ? -1 : 1;
  });
  return ranked.map(({ issue }) => issue);
}

const fileOf = (issue) => issue.component.replace(`${issue.project}:`, "");

const describeIssue = (issue) => ({
  issueKey: issue.key,
  rule: issue.rule,
  message: issue.message,
  severity: severityOf(issue),
  effort: issue.effort ?? null,
  file: fileOf(issue),
  startLine: issue.textRange?.startLine ?? null,
  endLine: issue.textRange?.endLine ?? null,
});

/** One line per issue for --dry-run. The message is quoted because it can contain anything. */
export function formatPicks(picks) {
  return picks.map(({ issueKey, rule, message, severity, effort, file, startLine }, index) => {
    const place = startLine ? `${file}:${startLine}` : file;
    return `${index + 1}. ${severity} ${rule} ${place} effort=${effort ?? "unknown"} ${issueKey} ${JSON.stringify(message)}`;
  });
}

/**
 * A dry run lists the next issues and picks none. `state.attempted` is read afresh on every pick and decides
 * what may be picked. `memory` holds what the earlier tries of each issue did; the pick hands that on.
 */
export function createScoutSteps({ sonar, state, dryRun, memory }) {
  return [
    defineStep({
      name: "pick_issue",
      description: "Pick the next open SonarQube issue to fix.",
      execute: async () => {
        const open = await sonar.searchOpenIssues();
        // The Fixer rejects every change to a protected file, so trying one would only waste a fix.
        const fixable = open.filter((issue) => canTry(state.attempted[issue.key]) && !isProtectedFile(fileOf(issue)));
        const ranked = rankIssues(fixable);
        const counts = { candidates: ranked.length, skipped: open.length - ranked.length };
        if (ranked.length === 0) return { status: "none", log: counts };
        if (dryRun) return { status: "listed", log: counts, picks: ranked.slice(0, DRY_RUN_PICKS).map(describeIssue) };
        const issue = describeIssue(ranked[0]);
        const { rule, severity, effort, file, startLine: line } = issue;
        const pastTries = memory ? await rememberedTries(memory, issue.issueKey) : [];
        const remembered = pastTries.length > 0 ? { pastTries } : {};
        const tries = pastTries.length > 0 ? { remembered_tries: pastTries.length } : {};
        const retryFeedback = state.attempted[issue.issueKey]?.feedback;
        if (!retryFeedback) return { status: "ok", log: { rule, severity, effort, file, line, ...counts, ...tries }, ...issue, ...remembered };
        const log = { rule, severity, effort, file, line, ...counts, retry: true, ...tries };
        return { status: "ok", log, ...issue, retryFeedback, ...remembered };
      },
    }),
  ];
}
