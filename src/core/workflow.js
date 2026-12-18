import { AgentWorkflowRunner, defineWorkflow, inputStep, outputStep, toolStep, workflowEdge } from "@future-agi/omega-core";
import { InMemoryMemoryStore } from "@future-agi/omega-memory";
import { createOmega } from "@future-agi/omega-sdk";

// Each step, where it goes on status "ok", and where it goes on any other status.
// With one destination, the step always goes there.
const FIX_ROUTES = [
  ["pick_issue", "prepare_branch", "record_outcome"],
  ["prepare_branch", "run_tirion", "record_outcome"],
  ["run_tirion", "run_tests", "record_outcome"],
  ["run_tests", "commit_fix", "record_outcome"],
  ["commit_fix", "push_branch", "record_outcome"],
  ["push_branch", "open_pr", "record_outcome"],
  ["open_pr", "wait_for_gate", "record_outcome"],
  ["wait_for_gate", "merge_pr", "close_pr"],
  ["merge_pr", "confirm_on_main", "close_pr"],
  ["close_pr", "record_outcome"],
  ["confirm_on_main", "record_outcome"],
  ["record_outcome", "final"],
];

// A dry run has no steps that clone, call Tirion, push or merge, so it cannot reach them.
const DRY_RUN_ROUTES = [
  ["pick_issue", "record_outcome"],
  ["record_outcome", "final"],
];

const REPORT_ROUTES = [
  ["check_main_gate", "write_report"],
  ["write_report", "post_report"],
  ["post_report", "final"],
];

const DRY_RUN_REPORT_ROUTES = [["write_report", "final"]];

function buildWorkflow(id, name, routes, steps) {
  const byName = new Map(steps.map((step) => [step.name, step]));
  const edges = routes.flatMap(([source, next, otherwise]) =>
    otherwise
      ? [
          workflowEdge(source, next, { kind: "branch", condition: { path: "output.content.status", equals: "ok" } }),
          workflowEdge(source, otherwise, { kind: "fallback" }),
        ]
      : [workflowEdge(source, next)],
  );
  return defineWorkflow({
    id,
    name,
    steps: [
      inputStep("input"),
      ...routes.map(([step]) => toolStep(step, byName.get(step), { arguments: {} })),
      outputStep("final"),
    ],
    edges: [workflowEdge("input", routes[0][0]), ...edges],
  }).workflow;
}

export const fixWorkflow = (steps, { dryRun = false } = {}) =>
  buildWorkflow("fix-one-issue", "Fix one issue", dryRun ? DRY_RUN_ROUTES : FIX_ROUTES, steps);

export const reportWorkflow = (steps, { dryRun = false } = {}) =>
  buildWorkflow("morning-report", "Morning report", dryRun ? DRY_RUN_REPORT_ROUTES : REPORT_ROUTES, steps);

/** `onEvent` is awaited by Omega, so what it saves is on disk before the next step starts. */
export function createRunner(steps, onEvent) {
  const app = createOmega({ tools: steps, memory: new InMemoryMemoryStore() });
  return new AgentWorkflowRunner({ runtime: app.runtime, onEvent });
}
