# Reviewer agent: handover

Where this stands, what has been verified, and what is left. Written for whoever continues in a fresh
session (the work is on the `reviewer-agent` branch).

## What is built

- `src/core/review.js` — the review as plain functions: the verdict schema, the review marker, comment
  hardening, the diff cap, `reviewApproves` / `mergeAllowed`, `postReview`, `issueFromPull`, the prompt.
- `src/agents/reviewer.js` — `read_change`, `review_change`, `post_review`: the night's Reviewer.
- `src/review.js` and `npm run review` — the standalone pass over the crew's own open pull requests that
  carry no review for the commit they are at.
- `src/core/workflow.js` — the `reviewer` and `reviser` nodes, the two Gatekeeper phases, the bounded
  loop edge (`MAX_REVIEW_ROUNDS`), the finishing phase's explicit edges, `crewStepIds`.
- `src/agents/fixer.js` — `revise_branch`, `prBaseSha`, the review block in the prompt, the round-scoped
  `findFix`.
- `src/agents/gatekeeper.js` — the fast-forward revision push, the pull request description refreshed per
  round, `leave_open`, and the merge guard.
- `src/core/handoff.js` — `REVIEW_REQUEST` and `REVIEW_HANDOFF`, with their steps.
- Config, preflight, `.env.example`, the safety allow-list, state, memory, the report, and the docs
  (README, `docs/PLAN.md`, and `docs/REVIEWER-PLAN.md`, whose section 12 lists every deviation from the
  plan that building it forced).

## Verified

- `npx eslint .` clean.
- `node --test test/workflow.test.js` — 16 of 16, including the loop, the round ceiling, and a resume
  taken inside the second round.
- `node --test test/review.test.js` — 13 of 13. `node --test test/reviewer.test.js` — 13 of 13.
- `test/agents|config|preflight|safety|gatekeeper|fixer|index.test.js` pass.

## Not verified, and failing

- `test/crew.test.js` — the five-agent night. It fails at
  `assert.deepEqual(ends, ["SIGKILL", "SIGKILL", "SIGKILL", 0])`: the second run finishes cleanly
  instead of being killed, so the demo's later crash points are never reached.
- `test/demo.test.js` — the same cause.
- What has been fixed so far: the stand-in Tirion ran a *fix* scenario for a review prompt. It now
  answers a review prompt with the verdict schema unless the scenario is named `review-…`, and a
  scenario ending in `-asks` asks for changes once.
- Next diagnostic step: run `npm run demo:plug-pull` and read the log lines it prints — in particular
  the line for `review_change` (a fault line carries no `status=`) and the `event=stop reason=` line —
  to see why the night stops early in the second run.
- `test/resume.test.js` — 17 of its cases fail on `/mnt/c` because `crashDuring` spawns each child with
  a hardcoded 30-second limit; on the WSL filesystem they are expected to pass.

## Next steps

1. `npm ci && npm test` in the WSL copy; expect the resume failures to clear.
2. Debug the two end-to-end tests, from the demo's printed log.
3. Read `docs/REVIEWER-PLAN.md` section 12 before changing any behaviour the plan describes: it records
   the ten places the built code differs from the plan, each with the reason.
