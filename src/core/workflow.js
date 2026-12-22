import {
  AgentWorkflowRunner,
  defineWorkflow,
  inputStep,
  outputStep,
  subworkflowStep,
  toolStep,
  workflowEdge,
} from "@future-agi/omega-core";
import { createOmega } from "@future-agi/omega-sdk";

// Each step, where it goes on status "ok", and where it goes on any other status.
// With one destination, the step always goes there. `receive` and `handoff` are the agent's handoff steps.
const SCOUT_ROUTES = [
  ["pick_issue", "handoff"],
  ["handoff", "final"],
];

const FIXER_ROUTES = [
  ["receive", "prepare_branch"],
  ["prepare_branch", "run_tirion", "handoff"],
  ["run_tirion", "run_tests", "handoff"],
  ["run_tests", "commit_fix", "handoff"],
  ["commit_fix", "handoff"],
  ["handoff", "final"],
];

// The Tester checks only a fix the Fixer committed; either way it hands the Gatekeeper what it found.
const TESTER_ROUTES = [
  ["receive", "plan_checks", "handoff"],
  ["plan_checks", "run_on_base", "handoff"],
  ["run_on_base", "run_on_fix", "handoff"],
  ["run_on_fix", "compare", "handoff"],
  ["compare", "handoff"],
  ["handoff", "final"],
];

// The Gatekeeper gets either a fix to publish or nothing; either way it records how the try ended.
const GATEKEEPER_ROUTES = [
  ["receive", "push_branch", "record_outcome"],
  ["push_branch", "open_pr", "record_outcome"],
  ["open_pr", "wait_for_gate", "record_outcome"],
  ["wait_for_gate", "merge_pr", "close_pr"],
  ["merge_pr", "confirm_on_main", "close_pr"],
  ["close_pr", "record_outcome"],
  ["confirm_on_main", "record_outcome"],
  ["record_outcome", "final"],
];

// A dry run has no steps that clone, call Tirion, push or merge, so it cannot reach them.
const DRY_RUN_GATEKEEPER_ROUTES = [
  ["receive", "record_outcome"],
  ["record_outcome", "final"],
];

const REPORT_ROUTES = [
  ["check_main_gate", "write_report"],
  ["write_report", "post_report"],
  ["post_report", "final"],
];

const DRY_RUN_REPORT_ROUTES = [["write_report", "final"]];

const HANDOFF_NODES = new Set(["receive", "handoff"]);
const NOT_IN_DRY_RUN = new Set(["fixer", "tester"]);
const OK = { path: "output.content.status", equals: "ok" };

/**
 * One workflow from its routes. A crew step is called with no input. A handoff step's input is the output
 * before it: the result of the agent's last step, or the handoff the agent's workflow was started with.
 */
function buildWorkflow(id, name, routes, nodes) {
  const edges = routes.flatMap(([source, next, otherwise]) =>
    otherwise
      ? [workflowEdge(source, next, { kind: "branch", condition: OK }), workflowEdge(source, otherwise, { kind: "fallback" })]
      : [workflowEdge(source, next)],
  );
  const step = (node) => toolStep(node, nodes.get(node), HANDOFF_NODES.has(node) ? {} : { arguments: {} });
  return defineWorkflow({
    id,
    name,
    steps: [inputStep("input"), ...routes.map(([node]) => step(node)), outputStep("final")],
    edges: [workflowEdge("input", routes[0][0]), ...edges],
  }).workflow;
}

const nodesOf = (steps, handoffs = {}) => new Map([...steps.map((step) => [step.name, step]), ...Object.entries(handoffs)]);

const agentRoutes = ({ dryRun }) => ({
  scout: SCOUT_ROUTES,
  fixer: FIXER_ROUTES,
  tester: TESTER_ROUTES,
  gatekeeper: dryRun ? DRY_RUN_GATEKEEPER_ROUTES : GATEKEEPER_ROUTES,
});

/** The crew steps of the fix workflow, as Omega names them inside the agents' workflows, such as `fixer:run_tests`. */
export function crewStepIds({ dryRun = false } = {}) {
  const used = Object.entries(agentRoutes({ dryRun })).filter(([agent]) => !dryRun || !NOT_IN_DRY_RUN.has(agent));
  return used.flatMap(([agent, routes]) => routes.map(([node]) => node).filter((node) => !HANDOFF_NODES.has(node)).map((node) => `${agent}:${node}`));
}

/**
 * Fixes one issue: Scout, Fixer, Tester and Gatekeeper each run as their own workflow, and each hands the
 * next a typed object (see handoff.js). Scout's handoff goes to the Fixer when it picked an issue, else to
 * the Gatekeeper, which then only records that.
 */
export function fixWorkflow(crew, handoffs, { dryRun = false } = {}) {
  const routes = agentRoutes({ dryRun });
  const agent = (name, title) =>
    buildWorkflow(name, title, routes[name], nodesOf(crew[name], { receive: handoffs[name].receive, handoff: handoffs[name].send }));
  const handsOver = { outputFrom: "nodes.handoff.content" };
  const scout = subworkflowStep("scout", agent("scout", "Scout"), handsOver);
  const gatekeeper = subworkflowStep("gatekeeper", agent("gatekeeper", "Gatekeeper"));
  if (dryRun) {
    return defineWorkflow({ id: "fix-one-issue", name: "Fix one issue", steps: [inputStep("input"), scout, gatekeeper, outputStep("final")] })
      .workflow;
  }
  const fixer = subworkflowStep("fixer", agent("fixer", "Fixer"), handsOver);
  const tester = subworkflowStep("tester", agent("tester", "Tester"), handsOver);
  return defineWorkflow({
    id: "fix-one-issue",
    name: "Fix one issue",
    steps: [inputStep("input"), scout, fixer, tester, gatekeeper, outputStep("final")],
    edges: [
      workflowEdge("input", "scout"),
      workflowEdge("scout", "fixer", { kind: "branch", condition: { path: "output.status", equals: "ok" } }),
      workflowEdge("scout", "gatekeeper", { kind: "fallback" }),
      workflowEdge("fixer", "tester"),
      workflowEdge("tester", "gatekeeper"),
      workflowEdge("gatekeeper", "final"),
    ],
  }).workflow;
}

export const reportWorkflow = (steps, { dryRun = false } = {}) =>
  buildWorkflow("morning-report", "Morning report", dryRun ? DRY_RUN_REPORT_ROUTES : REPORT_ROUTES, nodesOf(steps));

/** The handoff steps, which the runner must know besides the crew's own steps. */
export const handoffSteps = (handoffs) => Object.values(handoffs).flatMap((ends) => Object.values(ends));

/**
 * `onEvent` is awaited by Omega, so what it saves is on disk before the next step starts. That includes
 * the steps inside an agent's workflow: after each, Omega emits a checkpoint of the fix workflow that holds
 * the agent's progress, and a resume from it continues inside the agent. `memory` is the crew's store from
 * memory.js. `breakpoints` is read at every checkpoint, so it can pause the run before the next crew step.
 */
export function createRunner(tools, onEvent, { memory, breakpoints } = {}) {
  if (!memory) throw new Error("createRunner needs the crew's memory store");
  const app = createOmega({ tools, memory });
  return new AgentWorkflowRunner({ runtime: app.runtime, onEvent, ...(breakpoints && { breakpoints }) });
}
