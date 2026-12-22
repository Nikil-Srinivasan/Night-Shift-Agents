import {
  AgentWorkflowRunner,
  defineWorkflow,
  inputStep,
  outputStep,
  subworkflowStep,
  toolStep,
  workflowEdge,
  workflowLoopEdge,
} from "@future-agi/omega-core";
import { createOmega } from "@future-agi/omega-sdk";

/** A crew step's own status, as an edge's condition reads it. */
const OK = { path: "output.content.status", equals: "ok" };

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

// A revision round: the same fix, started from the pull request's own commit instead of a new branch.
const REVISER_ROUTES = [
  ["receive_review", "revise_branch", "handoff"],
  ["revise_branch", "run_tirion", "handoff"],
  ["run_tirion", "run_tests", "handoff"],
  ["run_tests", "commit_fix", "handoff"],
  ["commit_fix", "handoff"],
  ["handoff", "final"],
];

// The Reviewer: it reads, judges, posts, and hands the verdict to the Gatekeeper. Nothing else.
const REVIEWER_ROUTES = [
  ["receive", "read_change", "handoff"],
  ["read_change", "review_change", "handoff"],
  ["review_change", "post_review", "handoff"],
  ["post_review", "handoff"],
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

// The Gatekeeper gets either a fix to publish or nothing; a passing gate is handed to the Reviewer, and
// either way it records how the try ended.
const GATEKEEPER_ROUTES = [
  ["receive", "push_branch", "record_outcome"],
  ["push_branch", "open_pr", "record_outcome"],
  ["open_pr", "wait_for_gate", "record_outcome"],
  ["wait_for_gate", "handoff", "close_pr"],
  ["handoff", "final"],
  ["close_pr", "record_outcome"],
  ["record_outcome", "final"],
];

/**
 * The finishing phase, after the review: merge on an approving verdict, close on one that asked for
 * changes when the rounds ran out, and leave the pull request open when there was no verdict at all.
 * Three outcomes need three edges, which a route table cannot say, so they are written out.
 */
const FINISH_NODES = ["receive_review", "merge_pr", "close_pr", "leave_open", "confirm_on_main", "record_outcome"];
const FINISH_EDGES = [
  workflowEdge("receive_review", "merge_pr", {
    kind: "branch",
    condition: { path: "output.content.verdict", equals: "approve" },
    id: "finish-approved",
  }),
  workflowEdge("receive_review", "close_pr", {
    kind: "branch",
    condition: { path: "output.content.verdict", equals: "request_changes" },
    id: "finish-rejected",
  }),
  workflowEdge("receive_review", "leave_open", { kind: "fallback", id: "finish-no-verdict" }),
  // A merge GitHub refuses closes the pull request, exactly as it did before the review existed.
  workflowEdge("merge_pr", "confirm_on_main", { kind: "branch", condition: OK, id: "merge-confirmed" }),
  workflowEdge("merge_pr", "close_pr", { kind: "fallback", id: "merge-refused" }),
  workflowEdge("confirm_on_main", "record_outcome"),
  workflowEdge("close_pr", "record_outcome"),
  workflowEdge("leave_open", "record_outcome"),
  workflowEdge("record_outcome", "final", { kind: "branch", condition: OK, id: "finish-recorded" }),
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

const HANDOFF_NODES = new Set(["receive", "handoff", "receive_review"]);
const NOT_IN_DRY_RUN = new Set(["fixer", "tester"]);

/**
 * One workflow from its routes. A crew step is called with no input. A handoff step's input is the output
 * before it: the result of the agent's last step, or the handoff the agent's workflow was started with.
 */
/**
 * One workflow from its routes, or from an explicit list of edges where a route table cannot say enough.
 * A crew step is called with no input. A handoff step's input is the output before it: the result of the
 * agent's last step, or the handoff the agent's workflow was started with.
 */
function buildWorkflow(id, name, routes, nodes, edges = null) {
  const built =
    edges ??
    routes.flatMap(([source, next, otherwise]) =>
      otherwise
        ? [workflowEdge(source, next, { kind: "branch", condition: OK }), workflowEdge(source, otherwise, { kind: "fallback" })]
        : [workflowEdge(source, next)],
    );
  const step = (node) => toolStep(node, nodes.get(node), HANDOFF_NODES.has(node) ? {} : { arguments: {} });
  // A route table names its own nodes; an edge list does too, less the workflow's own input and output.
  const order = edges
    ? [...new Set(edges.flatMap(({ source }) => source))].filter((id) => id !== "input" && id !== "final")
    : routes.map(([node]) => node);
  return defineWorkflow({
    id,
    name,
    steps: [inputStep("input"), ...order.map(step), outputStep("final")],
    edges: [workflowEdge("input", order[0]), ...built],
  }).workflow;
}

const nodesOf = (steps, handoffs = {}) => new Map([...steps.map((step) => [step.name, step]), ...Object.entries(handoffs)]);

const agentRoutes = ({ dryRun }) => ({
  scout: SCOUT_ROUTES,
  fixer: FIXER_ROUTES,
  tester: TESTER_ROUTES,
  gatekeeper: dryRun ? DRY_RUN_GATEKEEPER_ROUTES : GATEKEEPER_ROUTES,
  // A dry run clones nothing and calls no model, so neither the Reviewer nor a revision round exists in it.
  ...(dryRun ? {} : { reviewer: REVIEWER_ROUTES, reviser: REVISER_ROUTES }),
});

/** The crew steps of the fix workflow, as Omega names them inside the agents' workflows, such as `fixer:run_tests`. */
export function crewStepIds({ dryRun = false } = {}) {
  // A dry run has no fixer and no tester: it clones nothing and calls no model.
  const used = Object.entries(agentRoutes({ dryRun }))
    .filter(([agent, routes]) => routes && (!dryRun || !NOT_IN_DRY_RUN.has(agent)))
    .flatMap(([agent, routes]) =>
      routes.map(([node]) => node).filter((node) => !HANDOFF_NODES.has(node)).map((node) => `${agent}:${node}`),
    );
  // The finishing phase is built from edges, so its steps are named rather than read from a table.
  if (dryRun) return used;
  return [...used, ...FINISH_NODES.filter((node) => !HANDOFF_NODES.has(node)).map((node) => `gatekeeper_finish:${node}`)];
}

/**
 * Fixes one issue: Scout, Fixer, Tester and Gatekeeper each run as their own workflow, and each hands the
 * next a typed object (see handoff.js). Scout's handoff goes to the Fixer when it picked an issue, else to
 * the Gatekeeper, which then only records that.
 */
/**
 * Fixes one issue: Scout, Fixer, Reviewer and Gatekeeper each run as their own workflow, and each hands
 * the next a typed object (see handoff.js). Scout's handoff goes to the Fixer when it picked an issue,
 * else to the Gatekeeper, which then only records that. When the review asks for changes, the Fixer
 * revises the pull request's own branch and the gate and the review are read again, up to the ceiling.
 */
export function fixWorkflow(crew, handoffs, { dryRun = false, maxReviewRounds = 2 } = {}) {
  const routes = agentRoutes({ dryRun });
  const ends = (name) => ({ receive: handoffs[name].receive, handoff: handoffs[name].send });
  const handsOver = { outputFrom: "nodes.handoff.content" };
  /** `id` is the node's name in the fix workflow; `owner` is the agent whose steps run in it. */
  const node = (id, title, owner, own, edges = null, output = handsOver) =>
    subworkflowStep(id, buildWorkflow(id, title, edges ? null : routes[id], nodesOf(crew[owner], own), edges), output);
  const scout = node("scout", "Scout", "scout", ends("scout"));
  // A dry run has no handoff of its own to send, so its Gatekeeper takes no output.
  const gatekeeper = node("gatekeeper", "Gatekeeper", "gatekeeper", ends("gatekeeper"), null, dryRun ? {} : handsOver);
  if (dryRun) {
    return defineWorkflow({ id: "fix-one-issue", name: "Fix one issue", steps: [inputStep("input"), scout, gatekeeper, outputStep("final")] })
      .workflow;
  }
  const fixer = node("fixer", "Fixer", "fixer", ends("fixer"));
  const tester = node("tester", "Tester", "tester", ends("tester"));
  const reviser = node("reviser", "Fixer, revising", "fixer", {
    receive_review: handoffs.fixer.receiveReview,
    handoff: handoffs.fixer.send,
  });
  const reviewer = node("reviewer", "Reviewer", "reviewer", ends("reviewer"));
  const finish = node(
    "gatekeeper_finish",
    "Gatekeeper, finishing",
    "gatekeeper",
    { receive_review: handoffs.gatekeeper.receiveReview },
    FINISH_EDGES,
    {},
  );
  return defineWorkflow({
    id: "fix-one-issue",
    name: "Fix one issue",
    steps: [inputStep("input"), scout, fixer, tester, gatekeeper, reviser, reviewer, finish, outputStep("final")],
    edges: [
      workflowEdge("input", "scout"),
      workflowEdge("scout", "fixer", { kind: "branch", condition: { path: "output.status", equals: "ok" } }),
      workflowEdge("scout", "gatekeeper", { kind: "fallback" }),
      workflowEdge("fixer", "tester"),
      // A revision round is checked the same way, then published again, and the gate read on its new commit.
      workflowEdge("reviser", "tester"),
      workflowEdge("tester", "gatekeeper"),
      // The publishing phase has two endings that both report "ok": its own handoff names the one it took.
      workflowEdge("gatekeeper", "reviewer", { kind: "branch", condition: { path: "output.to", equals: "reviewer" } }),
      workflowEdge("gatekeeper", "final", { kind: "fallback" }),
      workflowLoopEdge("reviewer", "reviser", {
        until: { path: "output.route", equals: "done" },
        maxPasses: maxReviewRounds,
        id: "revise",
      }),
      workflowEdge("reviewer", "gatekeeper_finish", {
        kind: "branch",
        condition: { path: "output.route", equals: "done" },
        id: "review-done",
      }),
      // The loop's passes ran out while it still asked for changes: the finishing phase closes it.
      workflowEdge("reviewer", "gatekeeper_finish", { kind: "fallback", id: "review-out-of-rounds" }),
      workflowEdge("gatekeeper_finish", "final"),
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
