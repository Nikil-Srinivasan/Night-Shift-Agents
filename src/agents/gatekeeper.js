import { defineStep } from "../core/step.js";

/** Records a fix that failed before its pull request, so Scout does not pick the issue again. */
function recordOutcome(state) {
  const { issueKey, reason } = state.current ?? {};
  if (!issueKey || !reason) return { status: "not_implemented" };
  state.attempted[issueKey] = { nightId: state.nightId, outcome: "failed", reason, prNumber: null };
  state.totals.failed += 1;
  return { status: "ok", log: { outcome: "failed", reason, spent_usd: state.totals.spentUsd } };
}

// Steps without `execute`, and the other outcomes, are placeholders: built in step 5 of docs/PLAN.md.
export const createGatekeeperSteps = ({ state }) => [
  defineStep({ name: "push_branch", description: "Push the fix branch." }),
  defineStep({ name: "open_pr", description: "Open a pull request, or reuse the existing one." }),
  defineStep({ name: "wait_for_gate", description: "Wait for the SonarQube quality gate." }),
  defineStep({ name: "merge_pr", description: "Merge the pull request after the gate passes." }),
  defineStep({ name: "close_pr", description: "Close the pull request and say why." }),
  defineStep({ name: "confirm_on_main", description: "Check whether the issue is fixed on main." }),
  defineStep({ name: "record_outcome", description: "Record how the fix ended.", execute: () => recordOutcome(state) }),
];
