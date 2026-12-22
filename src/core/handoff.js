import { routeOf } from "./review.js";
import { defineStep } from "./step.js";

// The typed handoffs between the agents. A sending agent's last step builds one, its workflow returns it,
// and the receiving agent's first step takes it as its input, which Omega checks against these schemas
// before the step runs. A handoff that does not fit fails the run: no agent works from a malformed one.

const text = { type: "string" };
const optional = (type) => ({ type: [type, "null"] });
const exactly = (value) => ({ const: value });
const object = (properties) => ({
  type: "object",
  additionalProperties: false,
  required: Object.keys(properties),
  properties,
});

/** The issue Scout picked, as `pick_issue` described it. */
const ISSUE = object({
  issueKey: text,
  rule: optional("string"),
  message: optional("string"),
  severity: optional("string"),
  effort: optional("string"),
  file: optional("string"),
  startLine: optional("integer"),
  endLine: optional("integer"),
  retry: { type: "boolean" },
});

/** One earlier try of the issue, as the crew's memory holds it. */
const PAST_TRY = object({
  nightId: optional("string"),
  tries: { type: "integer" },
  outcome: text,
  reason: optional("string"),
  lastStep: optional("string"),
});

/** Scout -> Fixer: the issue to fix, and what the earlier tries of it did. */
export const ISSUE_HANDOFF = object({
  from: exactly("scout"),
  to: exactly("fixer"),
  status: exactly("ok"),
  issue: ISSUE,
  pastTries: { type: "array", items: PAST_TRY },
});

/** Scout -> Gatekeeper: nothing to fix, so the Gatekeeper only records that. */
export const NOTHING_HANDOFF = object({
  from: exactly("scout"),
  to: exactly("gatekeeper"),
  status: text,
  issue: { type: "null" },
});

/** Fixer -> Tester: the commit whose tests passed, or why there is none. */
export const FIX_HANDOFF = object({
  from: exactly("fixer"),
  to: exactly("tester"),
  status: { enum: ["ok", "failed"] },
  issueKey: text,
  branch: optional("string"),
  baseSha: optional("string"),
  commitSha: optional("string"),
  files: { type: "array", items: text },
  tests: { enum: ["passed", "failed", "timed out", "not run"] },
  reason: optional("string"),
});

/** Gatekeeper -> Reviewer: the ready pull request, its change, and which review round this is. */
export const REVIEW_REQUEST = object({
  from: exactly("gatekeeper"),
  to: exactly("reviewer"),
  status: exactly("ok"),
  issueKey: text,
  rule: optional("string"),
  message: optional("string"),
  file: optional("string"),
  startLine: optional("integer"),
  files: { type: "array", items: text },
  branch: text,
  baseSha: optional("string"),
  prBaseSha: optional("string"),
  pushedSha: text,
  prNumber: { type: "integer" },
  prUrl: text,
  round: { type: "integer" },
  tests: exactly("passed"),
});

/**
 * Reviewer -> Gatekeeper: the verdict, which decides whether the pull request is merged, revised, or
 * left open for a person. `route` is decided by the verdict alone, so nothing else can send the Fixer
 * round the loop again.
 */
export const REVIEW_HANDOFF = object({
  from: exactly("reviewer"),
  to: exactly("gatekeeper"),
  status: { enum: ["ok", "failed"] },
  route: { enum: ["revise", "done"] },
  verdict: { enum: ["approve", "request_changes", "unavailable"] },
  round: { type: "integer" },
  prNumber: optional("integer"),
  commitSha: optional("string"),
  reason: optional("string"),
  summary: optional("string"),
});

/** Tester -> Gatekeeper: the commit the Tester passed, with its QA note, or why there is none. */
export const TEST_HANDOFF = object({
  from: exactly("tester"),
  to: exactly("gatekeeper"),
  status: { enum: ["ok", "failed"] },
  issueKey: text,
  branch: optional("string"),
  baseSha: optional("string"),
  commitSha: optional("string"),
  files: { type: "array", items: text },
  testing: { enum: ["passed", "rejected", "not run"] },
  qaNote: optional("string"),
  reason: optional("string"),
});

/** A sending step gets the result of the step before it, as Omega gives it: `{ name, content, ... }`. */
const RESULT = { type: "object", required: ["content"], properties: { name: text, content: { type: "object" } } };

function issueOf({ issueKey, rule, message, severity, effort, file, startLine, endLine, retryFeedback }) {
  const issue = { issueKey, rule, message, severity, effort, file, startLine, endLine };
  for (const [key, value] of Object.entries(issue)) issue[key] = value ?? null;
  return { ...issue, retry: Boolean(retryFeedback) };
}

function testsOf(step, { status, reason }) {
  if (status === "ok") return "passed";
  if (step !== "run_tests") return "not run";
  return reason?.startsWith("tests ran out of time") ? "timed out" : "failed";
}

/** What a receiving step returns: the routing status, and who handed what to whom, for the log. */
const received = ({ from, to, status, issue, issueKey }) => ({ status, from, to, issue: issueKey ?? issue?.issueKey ?? null });

/**
 * The steps that send and receive the handoffs. They change nothing, so a crash in one only repeats it.
 * `state.current` is the fix in progress: the Fixer's results are spread over several of its steps.
 */
export function createHandoffs(state) {
  return {
    scout: {
      send: defineStep({
        name: "scout_handoff",
        description: "Hand the picked issue to the Fixer, or nothing to the Gatekeeper.",
        inputSchema: RESULT,
        execute: ({ content: pick }) =>
          pick.status === "ok"
            ? { from: "scout", to: "fixer", status: "ok", issue: issueOf(pick), pastTries: pick.pastTries ?? [] }
            : { from: "scout", to: "gatekeeper", status: pick.status, issue: null },
      }),
    },
    fixer: {
      receive: defineStep({
        name: "fixer_receive",
        description: "Take the issue from Scout.",
        inputSchema: ISSUE_HANDOFF,
        execute: received,
      }),
      receiveReview: defineStep({
        name: "fixer_receive_review",
        description: "Take the round that asked for changes, from the review the state holds.",
        // A loop's pass starts with no handoff of its own: the review it answers is in the state, where
        // the round's verdict and comment were written before it was posted.
        execute: () => ({ status: "ok", from: "reviewer", to: "fixer" }),
      }),
      send: defineStep({
        name: "fixer_handoff",
        description: "Hand the commit whose tests passed, or why there is none, to the Tester.",
        inputSchema: RESULT,
        execute: ({ name, content: result }) => {
          const fix = state.current ?? {};
          const ok = result.status === "ok";
          return {
            from: "fixer",
            to: "tester",
            status: ok ? "ok" : "failed",
            issueKey: fix.issueKey,
            branch: fix.branch ?? null,
            baseSha: fix.baseSha ?? null,
            commitSha: (ok && (result.commitSha ?? fix.commitSha)) || null,
            files: fix.files ?? [],
            tests: testsOf(name, result),
            reason: ok ? null : (result.reason ?? null),
          };
        },
      }),
    },
    tester: {
      receive: defineStep({
        name: "tester_receive",
        description: "Take the fix from the Fixer, or the handoffs Omega collects when a revision round enters over both edges.",
        // A revision round re-enters the Tester over the Fixer's edge again, so this can be a list of handoffs.
        inputSchema: {
          anyOf: [FIX_HANDOFF, { type: "object", required: ["inputs"], properties: { inputs: { type: "array" } } }],
        },
        execute: (input = {}) => {
          const handed = Array.isArray(input.inputs) ? (input.inputs.findLast((one) => one?.issueKey) ?? input.inputs.at(-1)) : input;
          return received(handed);
        },
      }),
      send: defineStep({
        name: "tester_handoff",
        description: "Hand the fix the Tester passed, with its QA note, or why there is none, to the Gatekeeper.",
        inputSchema: RESULT,
        execute: ({ content: result }) => {
          const fix = state.current ?? {};
          // Straight from `receive`, the Fixer had nothing to test; else the result is the Tester's verdict.
          let testing = result.status === "ok" ? "passed" : "rejected";
          if (result.from === "fixer") testing = "not run";
          const ok = testing === "passed";
          return {
            from: "tester",
            to: "gatekeeper",
            status: ok ? "ok" : "failed",
            issueKey: fix.issueKey,
            branch: fix.branch ?? null,
            baseSha: fix.baseSha ?? null,
            commitSha: (ok && fix.commitSha) || null,
            files: fix.files ?? [],
            testing,
            qaNote: fix.testerNote ?? null,
            reason: ok ? null : (result.reason ?? fix.reason ?? null),
          };
        },
      }),
    },
    gatekeeper: {
      receive: defineStep({
        name: "gatekeeper_receive",
        description: "Take the fix the Tester passed, or nothing from Scout.",
        // One handoff, or the several Omega collects from this node's incoming edges when a revision
        // round re-enters the phase over both of them.
        inputSchema: { type: "object" },
        execute: (input = {}) => {
          const handed = Array.isArray(input.inputs) ? (input.inputs.findLast((one) => one?.issueKey) ?? input.inputs.at(-1)) : input;
          if (handed && Object.keys(handed).length > 0) {
            // A handoff that is neither of the two this phase knows is a bug, and not something to publish.
            if (!handed.issueKey && handed.issue !== null) throw new Error(`the handoff names no issue: ${JSON.stringify(handed)}`);
            return received(handed);
          }
          // No handoff at all: the fix in progress is in the state, where this phase's steps read it.
          const fix = state.current ?? {};
          if (fix.issueKey) return { status: "ok", from: "fixer", to: "gatekeeper", issue: fix.issueKey };
          return { status: "none", from: "scout", to: "gatekeeper", issue: null };
        },
      }),
      send: defineStep({
        name: "gatekeeper_send_review",
        description: "Hand the ready pull request to the Reviewer.",
        inputSchema: RESULT,
        execute: () => {
          const fix = state.current ?? {};
          return {
            from: "gatekeeper",
            to: "reviewer",
            status: "ok",
            issueKey: fix.issueKey,
            rule: fix.rule ?? null,
            message: fix.message ?? null,
            file: fix.file ?? null,
            startLine: fix.startLine ?? null,
            files: fix.files ?? [],
            branch: fix.branch,
            baseSha: fix.baseSha ?? null,
            prBaseSha: fix.prBaseSha ?? null,
            pushedSha: fix.pushedSha,
            prNumber: fix.prNumber,
            prUrl: fix.prUrl,
            round: fix.round ?? 1,
            tests: "passed",
          };
        },
      }),
      receiveReview: defineStep({
        name: "gatekeeper_receive_review",
        description: "Take the review of the pull request from the Reviewer.",
        inputSchema: REVIEW_HANDOFF,
        // The verdict travels on: the finishing phase routes on it, and a missing one leaves the PR open.
        execute: (handoff) => ({ ...handoff }),
      }),
    },
    reviewer: {
      receive: defineStep({
        name: "reviewer_receive",
        description: "Take the pull request to review from the Gatekeeper.",
        inputSchema: REVIEW_REQUEST,
        execute: received,
      }),
      send: defineStep({
        name: "reviewer_handoff",
        description: "Hand the verdict to the Gatekeeper, which merges, closes or leaves the pull request open.",
        inputSchema: RESULT,
        execute: ({ content: result }) => {
          const fix = state.current ?? {};
          const review = fix.review ?? {};
          const given = result.verdict ?? review.verdict ?? null;
          const verdict = result.status === "ok" && given ? given : "unavailable";
          return {
            from: "reviewer",
            to: "gatekeeper",
            status: verdict === "unavailable" ? "failed" : "ok",
            route: routeOf(verdict),
            verdict,
            round: review.round ?? fix.round ?? 1,
            prNumber: fix.prNumber ?? null,
            commitSha: fix.pushedSha ?? null,
            reason: result.reason ?? review.reason ?? null,
            summary: review.summary ?? null,
          };
        },
      }),
    },
  };
}
