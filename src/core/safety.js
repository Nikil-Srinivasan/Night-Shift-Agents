import { existsSync } from "node:fs";

export const MAX_FAULTS_IN_A_ROW = 3;

/** Returns why no new fix may start, or null when one may. */
export function stopReason({ state, limits, stopPath, faultsInARow = 0, now = new Date() }) {
  if (existsSync(stopPath)) return "STOP file";
  if (now >= new Date(state.deadlineAt)) return "night length";
  if (state.totals.fixesStarted >= limits.maxFixes) return "max fixes";
  if (state.totals.spentUsd >= limits.nightBudgetUsd) return "night budget";
  if (faultsInARow >= MAX_FAULTS_IN_A_ROW) return "repeated faults";
  return null;
}
