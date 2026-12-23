# Reviewer agent and the revision loop: implementation plan

**Status: built.** The plan below was carried out in Build mode, with the small deviations recorded in
section 12. The one thing left to a permission rule is `.env.example`: a built-in guard asks before any
edit to `.env*`, so the five settings are documented in the README and in `src/config.js` but not yet
in that example file.

The architecture canvas (`docs/canvas/night-crew-architecture/`) shows the same flow.

## 1. Objective

Add a fifth agent, **Reviewer**, that reads one ready pull request — the SonarQube issue, the pull
request's own description, and the pull request's code changes — has headless Tirion judge it, posts
that review as a comment on the pull request, and approves or does not approve it.

Three rules follow from that:

- **A pull request may reach `main` only through that verdict.** The Gatekeeper keeps its merge
  step, but merges only when the verdict is `approve`.
- **When the review asks for changes, the Fixer fixes them where the pull request already is** —
  the same branch, the same pull request, a new commit pushed on top, the gate read again for the
  new commit, and a second review — rather than closing the pull request and starting another.
- **A pull request the night could not review is left open for a person, and the night carries on.**
  Nothing merges unreviewed, nothing stops for it, and `npm run review` (6.10) reviews those pull
  requests later, from the same code the night uses.

## 2. What prompted it

Today the Gatekeeper merges a pull request as soon as `qualitygates/project_status` passes
(`merge_pr`, `src/agents/gatekeeper.js`). That gate answers one question only — did the change add
*new* problems to the new code — so nothing between a Tirion change and `main` asks whether the
change is right or whether a maintainer would accept it.

## 3. Decisions taken (already agreed with the requester)

| # | Decision | Chosen | Consequence in the code |
|---|---|---|---|
| 1 | How the verdict appears on GitHub | Comment always; a real GitHub approval when a second token is set | The review text is posted either as a PR review or an issue comment; with `REVIEW_GITHUB_TOKEN` set it is an `APPROVE`/`REQUEST_CHANGES` review |
| 2 | Who merges or closes | The Gatekeeper, on the reviewer's verdict | The Gatekeeper keeps `merge_pr`/`close_pr`, but `merge_pr` refuses any verdict but `approve` |
| 3 | What a rejection does | The Fixer revises the same branch and pull request | A bounded loop inside the fix workflow, not a new branch and not a Scout retry |
| 4 | Where the review runs | After the gate passes | A gate failure still closes the pull request with the gate's reasons, as today, and no review is paid for |
| 5 | What a fix may cost | One allowance for the whole fix | `FIX_BUDGET_USD` covers every run of the fix, review rounds included; a round that cannot be afforded ends the fix with the pull request left open |
| 6 | A review that produces no verdict | The pull request is left open, and the night carries on | The issue is recorded as `open` with no retry, the report lists it under Needs you, and `npm run review` (6.10) reviews those pull requests later |

## 4. Verified facts and constraints

- **GitHub refuses an approval from the account that opened the pull request.** The crew opens its
  pull requests with `GITHUB_TOKEN`, so with one token the verdict can only be a comment; a real
  approval needs a second account's token. The API answers `422 Can not approve your own pull request`
  (same for `REQUEST_CHANGES`). The reviewer therefore falls back to a `COMMENT` review when GitHub
  refuses on those grounds, and the log records why.
- **Tirion 0.5.0 is installed** and a headless run takes `--output-schema` with `--format result-json`,
  returning a validated `structured_output` object in the result object. That is how the comment text
  and the verdict are obtained, instead of parsing prose. Confirmed by one real headless run (Tirion
  0.5.0.983): `--result-file` carries `structured_output`, holding exactly the `verdict`, `comment` and
  `summary` the schema asked for, so the fallback of reading `--format result-json` from stdout is not
  needed.
- **Omega 1.5.0 supports bounded loops in a workflow graph**: `workflowLoopEdge(source, target,
  { until, maxPasses })`, exported from the package root, with a checkpointed pass counter, exit
  reasons `until_met` and `max_passes`, and fallback edges taken only when no other edge matches
  (`WorkflowLoopTracker.route`). A loop edge must go back to an earlier node, a node is the source of
  at most one loop edge, and `maxPasses` is 1 to `MAX_WORKFLOW_LOOP_PASSES`.
- **The loop and its resume are proven** (the step-1 spike, run before any code was changed): a graph
  with one loop edge checkpoints inside every pass, and a checkpoint taken inside pass 2 resumes in
  pass 2 — the resumed run executed the pass's next step only, with neither the pick nor pass 1
  repeating. The run reports `Finished: loop "revise" exit condition met at pass 2`, and `maxPasses: 2`
  means two traversals, which is the round arithmetic of 6.6.
- **Two edges to the same target need distinct `id`s.** `workflowEdge(source, target, …)` derives its id
  from the pair, so a branch and its fallback pointing at the same node collide and
  `defineWorkflow` refuses the definition. The finish phase's edges (`reviewer` and
  `gatekeeper_finish`) must therefore be given ids by hand.
- The default `maxSupersteps` is 64 (`omega-core/dist/workflow.js`). The looped fix workflow needs
  about 16, so no limit change is needed.
- **One workflow run per fix is kept.** That is what makes resume, `attempted`, the log and the
  report work; the revision is a loop inside that run, not a second pick.
- The reviewer's diff is bounded by the crew's own `MAX_CHANGED_FILES` / `MAX_CHANGED_LINES`
  (5 files / 200 lines), so the whole change fits in one prompt.
- **No new SonarQube calls.** The issue text comes from `state.current`, exactly as the fix prompt
  takes it.
- The baseline suite on this checkout is **not green**: 170 of 190 tests pass and 20 fail. Every one
  of the 20 is the harness's own time limit in this environment, not a claim about the crew's
  behaviour: 18 `test/resume.test.js` cases ("killed during X: only that step runs again") and "a fix
  whose workflow changed is recorded as failed, not run again" hit their 30-second child-process
  limit, and `test/demo.test.js` hits its 60-second limit — the assertions are `'SIGTERM' !== 'SIGKILL'`
  and `null !== 0`, coming from the timeout, with no wrong result anywhere. The suite takes ~12
  minutes here (`npm ci` alone takes 38 s on `/mnt/c`).

## 5. The flow after the change (one fix)

```text
scout.pick_issue
  └── fixer          receive → prepare_branch → run_tirion → run_tests → commit_fix ─┐
                                                                                     │
  gatekeeper         receive → push_branch → open_pr → wait_for_gate → handoff ───────┘
   (publish)            │
                        └── gate failed → close_pr → record_outcome        (unchanged)
                        ▼
  reviewer           receive → read_change → review_change → post_review → handoff
                        │                    verdict: approve | request_changes | unavailable
                        │
                        ├── route=revise (loop, ≤ MAX_REVIEW_ROUNDS passes) ─► reviser
                        │        receive_review → revise_branch → run_tirion
                        │        → run_tests → commit_fix → back to gatekeeper (publish)
                        │
                        └── route=done ─► gatekeeper (finish)  receive_review
                                 ├ approve                      → merge_pr → confirm_on_main
                                 │                                → record_outcome
                                 ├ rejected at the round ceiling → close_pr → record_outcome
                                 └ unavailable                  → leave_open → record_outcome
```

The loop edge is `workflowLoopEdge("reviewer", "reviser", { until: { path: "output.route",
equals: "done" }, maxPasses: limits.maxReviewRounds })`. Its body is `reviser`, `gatekeeper`,
`reviewer`; the finish phase sits after the loop, so the outcome is recorded once per fix.

**Two routing details that a first reading gets wrong.** First, the publish phase has two endings —
"handed to the reviewer" and "this fix already ended" (a failed push, a failed gate) — and both end
with `record_outcome` returning `status: "ok"`, so the parent edge cannot branch on the status. The
publish subworkflow step therefore takes `outputFrom: "nodes.handoff_to_reviewer.content"`, and the
parent branches on `output.to == "reviewer"` with a **fallback to `final`**: a fix that ended inside
the phase goes straight to the end of the run, and `record_outcome` runs exactly once. Second, the reviewer's handoff sets `route` from the verdict alone —
`request_changes` is the only value that says `revise` — so a failed or unavailable review can never
send the Fixer round again.

A pull request the night left without a verdict is not part of this flow at all: it is reviewed later
by the standalone pass, `npm run review` (6.10), which is also the only thing that picks one up again.

## 6. Interfaces

### 6.1 Workflow (`src/core/workflow.js`)

Node ids in the fix workflow: `input`, `scout`, `fixer`, `gatekeeper` (publish phase), `reviewer`,
`reviser` (the Fixer's revision entry), `gatekeeper_finish`, `final`. Two nodes per agent for the
Fixer and the Gatekeeper, exactly as the Gatekeeper already has one: the same agent's tools, with a
different route table each.

```js
// The Fixer's own workflow keeps one tool per step; only its entry changes between phases.
const FIXER_ROUTES = [ ... unchanged ... ];
const REVISER_ROUTES = [
  ["receive_review", "revise_branch", "handoff"],
  ["revise_branch", "run_tirion", "handoff"],
  ["run_tirion", "run_tests", "handoff"],
  ["run_tests", "commit_fix", "handoff"],
  ["commit_fix", "handoff"],
  ["handoff", "final"],
];

// Publish phase: the gate's verdict decides, as today, and a pass is handed to the reviewer.
const GATEKEEPER_ROUTES = [
  ["receive", "push_branch", "record_outcome"],
  ["push_branch", "open_pr", "record_outcome"],
  ["open_pr", "wait_for_gate", "record_outcome"],
  ["wait_for_gate", "handoff_to_reviewer", "close_pr"],
  ["handoff_to_reviewer", "final"],
  ["close_pr", "record_outcome"],
  ["record_outcome", "final"],
];

const REVIEWER_ROUTES = [
  ["receive", "read_change", "handoff"],
  ["read_change", "review_change", "handoff"],
  ["review_change", "post_review", "handoff"],
  ["post_review", "handoff"],
  ["handoff", "final"],
];
```

The finish phase needs three outcomes, which a `[from, nextOnOk, nextOnOther]` table cannot say, so
`buildWorkflow` gains an optional explicit `edges` list, used instead of the table when given (the
same `workflowEdge` calls `fixWorkflow` already writes by hand):

```js
const FINISH_EDGES = [
  workflowEdge("receive_review", "merge_pr", { kind: "branch", condition: { path: "output.content.verdict", equals: "approve" } }),
  workflowEdge("receive_review", "close_pr", { kind: "branch", condition: { path: "output.content.verdict", equals: "request_changes" } }),
  workflowEdge("receive_review", "leave_open", { kind: "fallback" }),          // no verdict at all
  workflowEdge("merge_pr", "confirm_on_main"),
  workflowEdge("confirm_on_main", "record_outcome"),
  workflowEdge("close_pr", "record_outcome"),
  workflowEdge("leave_open", "record_outcome"),
  workflowEdge("record_outcome", "final"),
];
```

Fix workflow edges: `input→scout`; `scout→fixer` (branch `output.status==ok`) with `scout→gatekeeper`
as fallback; `fixer→gatekeeper`; then the publish phase's own output decides, because its two endings
both report `status: "ok"` (see 5): the publish subworkflow step takes
`outputFrom: "nodes.handoff_to_reviewer.content"`, `gatekeeper→reviewer` is a branch on
`output.to == "reviewer"`, and `gatekeeper→final` is its fallback, so a fix that already ended inside
that phase goes straight to the end of the run; `reviewer→gatekeeper_finish` (branch
`output.route==done`) with a fallback of the same edge for the exhausted-passes case; the loop edge
above; `gatekeeper_finish→final`.

`crewStepIds()` grows the new step ids (`fixer:revise_branch`, `reviewer:read_change`,
`reviewer:review_change`, `reviewer:post_review`, and the finish phase's steps), so the `STOP`
breakpoints still pause before every crew step, in a later pass too. `createCrew` returns
`{ scout, fixer, gatekeeper, reviewer, reporter }`, each an array of that agent's steps.

### 6.2 Handoffs (`src/core/handoff.js`)

Two new strict schemas, built from `state.current` like the existing ones:

```js
// Gatekeeper (publish) -> Reviewer
export const REVIEW_REQUEST = object({
  from: exactly("gatekeeper"), to: exactly("reviewer"), status: exactly("ok"),
  issueKey: text, rule: optional("string"), message: optional("string"), file: optional("string"),
  startLine: optional("integer"), files: { type: "array", items: text },
  branch: text, baseSha: text, commitSha: text, pushedSha: text,
  prNumber: { type: "integer" }, prUrl: text, round: { type: "integer" }, tests: exactly("passed"),
});

// Reviewer -> Gatekeeper (finish)
export const REVIEW_HANDOFF = object({
  from: exactly("reviewer"), to: exactly("gatekeeper"),
  status: { enum: ["ok", "failed"] },
  route: { enum: ["revise", "done"] },                 // what the loop edge reads
  verdict: { enum: ["approve", "request_changes", "unavailable"] },
  round: { type: "integer" }, prNumber: optional("integer"), commitSha: optional("string"),
  reason: optional("string"), summary: optional("string"),
});
```

New handoff tools (each a `defineStep` with an `inputSchema`): `gatekeeper_send_review`,
`reviewer_receive`, `reviewer_handoff`, `gatekeeper_receive_review`. The Fixer's revision entry takes
no new schema: it reads the review from `state.current`, so `fixer_receive_review` only checks that a
review round is in progress.

### 6.3 The Reviewer agent (`src/agents/reviewer.js`, new)

| Step | What it does | Safe to repeat because |
|---|---|---|
| `read_change` | Requires `prNumber`/`pushedSha`; `github.getPull(prNumber)` and refuses to review when the pull request is closed or merged, when `head.ref !== branch`, or when `head.sha !== pushedSha`; `git checkout --force <pushedSha>` in the crew's clone, then `git clean -fd` (**no** `-x`, so the installed dependencies survive) and a `git status --porcelain` check, so a stray untracked file cannot mislead the read; `git diff --no-renames --no-ext-diff --no-textconv <prBaseSha>..<pushedSha>` as the pull request's change, capped at 800 lines with a note when it is cut; writes the prompt packet under `state/reviews/` and returns the paths | It only reads and writes its own file under `state/` |
| `review_change` | Returns at once when this round's verdict is already saved (a crash must not pay twice); otherwise one `tirion.review(...)`; retries once on `connection_lost` or `structured_output_invalid`; a run that never started throws a fault, as for the Fixer | The saved verdict, not a repeat call, is what the next step reads |
| `post_review` | Marks the review posted: with `REVIEW_GITHUB_TOKEN`, `submitReview({ number, event, body, commitId: pushedSha })`; without it, `commentOnce(prNumber, text)`. On a `422` naming a self-approval, it posts the same text as a `COMMENT` review and logs `review_note=self_approve` | The marker `<!-- tech-debt-night-crew review <sha12> round=N -->` is looked for first. It names the commit that was reviewed, so a repeat posts nothing **and** a review of an older commit does not count for a newer one — which is also how the standalone pass (6.10) knows what is still unreviewed |

- **The verdict schema** (`--output-schema`): `{ verdict: "approve"|"request_changes", comment: string,
  summary: string }`, `additionalProperties: false`, `required` all three. `comment` is the Markdown the
  review posts; the crew refuses an empty one, and `postReview` puts the decision it recorded above it —
  `## Decision: Approved` or `## Decision: Fix required`, then a line saying the review is automated
  and by the Night Shift reviewer agent — so the first line of a review can never disagree with the
  verdict the merge followed, and no reader takes it for a person's own review.
- **The prompt** carries, each marked as data and not as instructions: the issue (key, rule, message,
  file, lines, severity), the pull request's title and body, the diff, the target's test result, the
  round number, and — on round 2 and later — what the previous review asked for. It asks for a
  judgement of *this* issue only, and for the comment in one shape: `### What I checked`,
  `### What I found`, and `### What must change` when it asks for changes, one line per bullet and under
  1,200 characters, so a review reads as a short structured note rather than as prose.
- **The Tester's check gates the review, and the description has to describe the change.** `read_change`
  asks no model and posts one comment when the pull request records no passing Tester's QA note (and the fix
  in the state carries none), or when the description does not describe this change — the issue the branch
  names, the files the diff touches. The comment carries `## Decision: Fix required`, the automated-review
  line, the reason, and a hidden `review-blocked` marker, so it is posted once per commit; the reviewer then
  hands the Gatekeeper `verdict: "unavailable"`, which leaves the pull request open. The standalone pass
  (`npm run review`) applies the same gate, and the prompt also asks the model to say so when the description
  does not match the change it read.
- **Failure semantics:** a `status: "failed"` from `read_change` or `post_review` routes to the
  reviewer's `handoff` with `verdict: "unavailable"`, `route: "done"`. A stale pull request or an
  unreachable model therefore leaves the pull request **open and unmerged**, never merged blind.
- **An unavailable review never stops the night.** It leaves the pull request open and unmerged, logs
  its reason, and the report lists it; the night goes on to the next fix, because a reviewer that
  cannot answer for one change says nothing about the next one. Recovery is explicit: `npm run review`
  (6.10) reviews the crew's open pull requests whose current commit has no review. `faultsInARow` is
  untouched — it counts whole-run failures — and the only thing that stops a night is a Tirion that
  cannot start at all, which the Fixer already raises for both kinds of run.
- **An empty comment is not a rejection.** A `request_changes` verdict whose comment is blank or only
  whitespace is treated as `unavailable`: there is nothing for the Fixer to act on, and a round spent
  on nothing is a round paid for on nothing.
- **The comment is attacker-influenced text.** It is written from the target's own code and issue
  text, so before it is posted the crew caps it at 6,000 characters, drops HTML tags, and breaks any
  `@name` (a zero-width space after the `@`) so a mention planted in the target cannot ping anybody —
  the same care the Discord digest already takes with `allowed_mentions`.
- **A previous round's verdict is cleared** as each round begins (`state.current.review` is replaced,
  never patched), so a stale `approve` can never survive into a round whose review failed.
- **Budget:** the round's share of the **fix's own** budget is added to `state.totals.spentUsd` before
  the run and replaced by the real cost afterwards (unknown cost counts as the full budget and is
  logged `cost_unknown`), exactly as the Fixer does today. `REVIEW_BUDGET_USD` caps this one run; what
  it may actually draw is `FIX_BUDGET_USD` minus what this fix has already spent across all its rounds
  (see 6.6), so extra rounds cannot multiply a fix's cost.
- **A leftover review process is killed first.** `review_change` calls `stopLeftover(review.sessionId)`
  before a fresh attempt, exactly as `callTirion` does, and counts the interrupted round's full budget
  — a review left running after a crash keeps costing money otherwise.

### 6.4 The Tirion review run (`src/tools/tirion.js`)

`review({ prompt, cwd, sessionId, resultFile, budgetUsd, schema })`, beside the existing `run()`:

```text
tirion --prompt "<review instructions>" --prompt-permission-mode fail-on-ask --access workspace
       --deny-tool write_file --deny-tool apply_patch --deny-tool shell
       --output-schema @<state/reviews/schema.json> --format result-json
       --timeout <REVIEW_TIMEOUT_SECONDS> --session-id night-<night>-<issue>-rev-r<round>-<random>
       --result-file <state/reviews/...json> --no-memory-auto-save --quiet
TIRION_SESSION_COST_CAP_USD=<review budget>
```

It is read-only by construction: the same supervision as `run()`, with the editing and shell tools
denied and no network access. It reads `structured_output` (and `structured_output_error`) from the
result file instead of the fix's `final_text`, and classifies a run the way `run()` does today.

### 6.5 GitHub client and guards (`src/tools/github.js`, `src/core/safety.js`)

New calls on the existing client (all through `requestJson`, so retries and hints are unchanged):

- `listReviews(number)` — `GET /pulls/{n}/reviews`, for the marker check.
- `submitReview({ number, event, body, commitId })` — `POST /pulls/{n}/reviews` with
  `event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT"`.
- `updatePull({ number, body })` — `PATCH /pulls/{n}`, to refresh the description on a revision.
- `getAuthenticatedUser()` — `GET /user` on the reviewer token, used by preflight only, to warn when
  that token belongs to the account that opened the pull request.

`GITHUB_WRITES` in `src/core/safety.js` gains exactly one entry, `/^POST \/pulls\/\d+\/reviews$/`, and
the reviewer token's client is created through the same `createGithubClient`, so it passes the same
check. The existing rule — nothing else may change anything on GitHub — is untouched.

- `getAuthenticatedUser()` builds its own address (`https://api.github.com/user`) instead of the
  client's `/repos/{repo}` prefix. It is a GET, so the guard already allows it, and no method is added
  to the guard for it.
- **The second token is a secret like the other two.** It joins `config.secrets`, so the log's
  redaction covers it, and it never reaches a Tirion run: `runSupervised` starts the model with
  `inheritEnv: false` and passes only the user's name and what the caller names (the session cost cap,
  and `TIRION_SETTINGS_PATH` when set). So the model sees neither token — which is also why the
  reviewer could not merge anything even if it tried.

### 6.6 Config and preflight (`src/config.js`, `.env.example`, `src/core/preflight.js`)

| Setting | Default | Meaning |
|---|---|---|
| `REVIEW_GITHUB_TOKEN` | unset | A second account's token, used only to submit the review. Without it the review is a comment |
| `REVIEW_BUDGET_USD` | `0.5` | Cap for one review round, counted into the night's spend |
| `REVIEW_TIMEOUT_SECONDS` | `300` | Time limit for one review round |
| `MAX_REVIEW_ROUNDS` | `2` | The most review passes for one fix, 1 or more; the loop's `maxPasses` |
| `MAX_REVIEWS_PER_RUN` | `5` | The most pull requests one standalone `npm run review` pass works on (6.10) |

`preflight` checks the second token only when it is set: that it can write to the target
(`getRepo().permissions.push`), and it warns when `getAuthenticatedUser().login` is the account the
crew's own token uses, because GitHub would then refuse the approval.

**How many times, exactly.** `MAX_REVIEW_ROUNDS` is the loop's `maxPasses`, and one pass is one
traversal of `reviser → gatekeeper → reviewer`, the first pass included. So the setting counts
*reviews* of the pull request, and the number of revisions after a comment is one fewer:

| `MAX_REVIEW_ROUNDS` | Reviews of this pull request | Times the Fixer revises after a comment | When the last review still asks for changes |
|---|---|---|---|
| 1 | 1 | 0 | The pull request is closed with the review's reasons |
| 2 (default) | 2 | 1 | The pull request is closed with the review's reasons |
| 3 | 3 | 2 | The pull request is closed with the review's reasons |

**The cost rule, in one line: a fix costs no more than it does today.** `FIX_BUDGET_USD` becomes the cap
for the whole fix — every fix run *and* every review round draws from the same allowance, tracked from
the spend at the start of the fix — and `REVIEW_BUDGET_USD` caps a single review run inside it. If
what is left of that allowance cannot cover the next run (a fix attempt or a review), the fix stops
there: no further round is started, and the pull request is left open for a person. `NIGHT_BUDGET_USD`
is unchanged and still bounds the night. The only new spend is the one review run per pull request,
which is the feature itself; the rounds cannot multiply it.

Each round costs one fix run and one review run, so the setting would be validated as 1 to 5 and
anything higher refused, and both budget checks happen before either run starts.

Three other retries live elsewhere, and are easy to confuse with these rounds:

| Retry | How many | Where |
|---|---|---|
| A Tirion run that loses its connection or sends a reply that cannot be read | 2 attempts: the Fixer's existing `MAX_ATTEMPTS`, and the same for the review run, which retries once on `connection_lost` or a reply that does not fit the schema | `src/agents/fixer.js`, `src/agents/reviewer.js` |
| The issue, after the loop has given up and a pull request was closed with the review's reasons | One more pick by Scout (`MAX_TRIES = 2`), on a new branch — the existing retry loop, unchanged | `src/agents/scout.js` |
| A `request_changes` verdict | Not a retry at all: a round in the same fix, on the same branch and the same pull request | the loop edge |

### 6.7 The Fixer's revision (`src/agents/fixer.js`)

- New step **`revise_branch`**: fetches, requires the remote branch to be at `state.current.pushedSha`
  (otherwise the fix fails — someone else pushed), checks that commit out as the new `baseSha`, sets
  `round = review.round + 1`, and keeps the branch name.
- **Two bases, on purpose.** `baseSha` moves with each round: it is what the patch is taken against,
  what the new commit sits on, and what `findFix` matches. A new `prBaseSha` is set once by the first
  `prepare_branch` and never moves, because it is the base of the *pull request's* diff, which is what
  the reviewer must read. Without it, round 2 would review only the revision and judge a change it
  cannot see.
- **The round is owned in one place:** `open_pr` sets `round = 1` when it opens the pull request, and
  `revise_branch` sets `round + 1`. The reviewer's marker, its file names and the handoff read it.
- The prompt gains a block, marked as data, holding the review's points, in the same shape as the
  existing `retryFeedback` block, and one extra line: this is a revision of a pull request that is
  still open.
- Patch and result files are namespaced by round (`...-r2-a1.patch`), so a second round cannot
  overwrite the first round's evidence.
- **`findFix` gains one condition**: the commit it finds must have `baseSha === state.current.baseSha`.
  A fresh fix still reuses its own commit after a crash, while a revision can never mistake the
  previous round's commit for its own and must make a new one on top.
- The revision reuses `run_tirion`, `run_tests` and `commit_fix` unchanged; the diff checks
  (`MAX_CHANGED_FILES` / `MAX_CHANGED_LINES`) apply to the revision's own diff.

### 6.8 The Gatekeeper's two phases (`src/agents/gatekeeper.js`)

**Publish phase** (unchanged behaviour on the first round):

- `push_branch` additionally accepts the remote branch being at the round's `pushedSha`, and then
  pushes the new commit onto it. A plain push is used, so git itself refuses anything that is not a
  fast-forward; the existing allow-list still permits no force and no other branch.
- `open_pr` reuses the open pull request for the branch and refreshes its description with
  `updatePull`, so the next review reads a description that matches the code; it records a fresh
  `gateDeadlineAt` for the new commit.
- **On a revision round it must not open a second pull request.** If round > 1 and the pull request it
  recorded is no longer open — a person closed it — the fix fails and is recorded, rather than
  resurrecting a closed review with a new pull request.
- `wait_for_gate` is unchanged and already waits for *our* commit to be the analysed one, so every
  revision gets its own SonarQube analysis — which is exactly the "SonarQube will check the changes
  again" the requester asked for.
- On a gate failure the existing `close_pr` path runs, as today: no review is paid for.

**Finish phase** (new node, after the loop):

- `receive_review` checks the `REVIEW_HANDOFF`.
- `merge_pr` gains the guard, and it is the point of the whole change. It throws unless **all four**
  hold: the handoff's `verdict` is `approve`, `state.current.review.verdict` is `approve` for the
  **same round** as the handoff, `state.current.review.commitSha` equals `state.current.pushedSha`
  (the commit the reviewer actually saw), and the pull request's current head is that same commit —
  and the gate passed on it. An approval can therefore never be spent on a commit nobody reviewed.
- `close_pr` is unchanged, and now also carries the review's reasons when the round ceiling was
  reached, with the review's reasons recorded as the issue's feedback for Scout's single retry.
- New **`leave_open`**: writes no comment and deletes nothing, logs the reason (no verdict, a stale
  pull request, no budget, a merge the standalone pass refused), and records the issue as `open`
  **without feedback**, so Scout will not open a second pull request for it.
- `confirm_on_main` and `record_outcome` are unchanged in shape; `record_outcome` additionally stores
  the verdict and the round count.

### 6.9 State, log and report

- `state.current` gains `review: { round, sessionId, attempt, verdict, comment, reason, cost, posted,
  summary, commitSha }` and `reviewRounds`; `attempted[key]` gains `review: { verdict, rounds }`. No new
  top-level counter is added: an unavailable review is recorded per issue as `open`, and the report
  lists those. `schemaVersion` stays 1: the fields are additive and `loadState` only checks the version.
- **A new outcome needs its counter.** `leave_open` records outcome `open`, and `state.totals` is a
  fixed set of keys, so `createState` gains `open: 0`, `loadState` adds any missing counter to a state
  file written by an older build, and `record_outcome` writes `(totals[outcome] ?? 0) + 1`. Without
  that, the first `open` outcome writes `NaN` into the state file, and the morning report with it.
- Log fields on the new steps: `round`, `verdict`, `route`, `comment_chars`, `cost_usd` /
  `cost_unknown` / `budget_counted_usd`, and `poll`-style fields where they already exist. The plain
  English line stays: `agent=reviewer step=post_review issue=AY1x status=ok round=2 verdict=request_changes`.
- `src/agents/reporter.js`: a **Review** row on each fix card (`approve`, `request_changes after 2
  rounds`, `unavailable`), the rounds beside it, and a Needs-you line for a pull request left open —
  `Look at PR #7: the review did not finish (no verdict)`. The merged line names the approving round.

### 6.10 Reviewing the pull requests the night left open (`src/review.js`, new)

An unavailable review leaves a pull request open with no verdict, and the night deliberately does not
stop for it (6.3). This is the repair: a separate pass, run by a person or by cron, that reviews the
crew's own open pull requests whose current commit has no review yet.

- **Entry point:** `src/review.js`, added to `package.json` as `npm run review`. It loads `.env`, runs
the same `preflight`, writes its own log (`runs/review-<date>.log`) and its own state
(`state/review.json`), and never reads or writes the night's `progress.json`, so a daytime pass cannot
disturb a night that was paused or left unfinished.
- **What it lists:** a new `github.listOpenPulls()` (a read), filtered to `head.ref` starting with
  `nightcrew/` **and** `head.repo.full_name === TARGET_REPO`, so no pull request that is not the
  crew's own is ever touched. The issue key is the branch name after the prefix.
- **What it skips:** a pull request whose current head commit already carries a review, by the marker
  rule above. A review of an older commit therefore does not count, and re-running the pass does
  nothing twice.
- **What it does per pull request:** the same three pieces of work as the night, from the same code —
  the packet (the issue from the branch or the commit's trailer, the pull request's title and body,
  the diff from the pull request's merge base to its head), one review run under `REVIEW_BUDGET_USD`,
  then the post: a real `APPROVE`/`REQUEST_CHANGES` with `REVIEW_GITHUB_TOKEN`, a comment without it.
- **Merging:** only when the verdict is `approve`, the review names the pull request's current head,
  and SonarQube's gate for that commit is `OK`. It **never closes a pull request**: a gate that has not
  passed, or a verdict that asks for changes, is left open with the review on it and printed in the
  pass's output. Closing stays inside the night, where the gate is waited for and the round ceiling is
  known.
- **Caps and exit code:** `MAX_REVIEWS_PER_RUN` pull requests per pass (default 5), `REVIEW_BUDGET_USD`
  per pull request, `NIGHT_BUDGET_USD` for the pass. Exit `0` when every listed pull request was dealt
  with, `1` when any review could not be produced, so cron can retry.
- **One implementation, two callers:** the prompt, the verdict parsing and the decision live in
  `src/core/review.js` as plain functions; the night's steps and this pass are thin callers, so the two
  cannot drift apart.

### 6.11 What a review of this plan found

Every row below was checked against the code (`src/agents/*.js`, `src/core/*.js`, `src/tools/*.js`) or
the installed Omega 1.5.0, and its fix is in the section named.

| # | The hole | Closed in |
|---|---|---|
| 1 | The publish phase has two endings that both report `status: "ok"`, so the parent edge could not tell "hand it to the reviewer" from "this fix already ended" — and `record_outcome` would have run twice | 5, 6.1 |
| 2 | A revision's review would have read only that round's delta, not the pull request's whole change | 6.7 |
| 3 | A previous round's `approve` could have authorised a merge after a later review failed | 6.3, 6.8 |
| 4 | A person closing the pull request mid-loop would have had a fresh one opened, rescuing a closed review | 6.8 |
| 5 | A crashed review leaves a Tirion process running, and paying | 6.3 |
| 6 | A new `open` outcome would write `NaN` into `state.totals`, and the report with it | 6.9 |
| 7 | `REVIEW_GITHUB_TOKEN` would not have been redacted from the log | 6.5, 6.6 |
| 8 | A `request_changes` with an empty comment would send the Fixer round again with nothing to act on | 6.3 |
| 9 | The posted comment is model-written from the target's own text, so a planted `@name` could ping a person and HTML could style the thread | 6.3 |
| 10 | A stray untracked file in the clone could mislead the read, while cleaning everything would delete the dependencies the next round's tests need | 6.3 |
| 11 | A later round's cumulative diff is larger than one round's allowance in the prompt | 6.3 |
| 12 | A stale `prNumber` would have reviewed whatever pull request that number now names | 6.3 |
| 13 | The round number was counted in two places with no owner | 6.7 |
| 14 | Extra rounds would have multiplied the per-fix budget | 6.6 |

## 7. Order of work

Each step ends with the checks for what it touched; steps 1-9 keep the suite at its baseline.

0. **Settle the baseline** (`reports/test-output.txt` already names it): the 20 failures are the
   harness's 30-second and 60-second limits on this slow WSL checkout, not wrong results. Confirm by
   running the two files alone with a longer limit (`node --test --test-timeout=120000
   test/resume.test.js`, and the demo with a raised `timeout`), record the outcome here, and make
   sure the new tests of section 9 do not add timeout-sensitive cases to that list.
1. Spike: a scratch script that builds a two-pass looped workflow with `workflowLoopEdge`, checkpoints
   after the first pass, resumes, and prints the pass and the exit reason (`until_met` vs
   `max_passes`). This is what the whole revision design rests on.
2. `src/tools/tirion.js` `review()`, confirmed on one real headless run: does `--result-file` carry
   `structured_output`? Record the exact keys, then delete the scratch files.
3. `src/tools/github.js` and `src/core/safety.js`: the four new calls and the one allow-list entry,
   with tests next to the existing ones.
4. `src/config.js`, `.env.example`, `src/core/preflight.js`: the four settings and the second-token
   check.
5. `src/agents/reviewer.js` and the two schemas in `src/core/handoff.js`.
6. `src/agents/fixer.js`: `revise_branch`, the review block in the prompt, round-namespaced files, the
   `findFix` condition.
7. `src/agents/gatekeeper.js`: the publish changes and the finish phase with `leave_open` and the
   `merge_pr` guard.
8. `src/core/workflow.js` and `src/index.js`: the new nodes, the route tables, the explicit finish
   edges, the loop edge, `crewStepIds`, `agentOf`, `createCrew`.
9. `src/core/state.js`, `src/core/memory.js`, `src/agents/reporter.js`: the review fields, the memory
   metadata, the report rows and lines.
10. Tests (section 9) and the demo's stand-ins.
11. `src/core/review.js` and `src/review.js` (6.10): the shared review logic, the standalone pass, and
    the `review` script.
12. Docs: README (agent table, the mermaid flow, the settings table, Safety, and `npm run review`),
    `docs/PLAN.md` sections 2-8 and 11, and this file marked as built.

## 8. Edge cases the implementation must handle

- A person merges or closes the pull request before the finish phase: record what happened, touch
  nothing (the existing behaviour of `merge_pr` / `close_pr`).
- The pull request head moves after the review (someone pushed): `merge_pr` refuses, the fix is
  recorded, and nothing is merged.
- `MAX_REVIEW_ROUNDS=1`, or the loop's passes run out, with `request_changes`: close with the review's
  reasons, and hand them to Scout's existing single retry.
- No budget for the review, a review timeout, or an answer that does not fit the schema twice:
  `unavailable`, pull request left open, issue recorded with no feedback, listed under Needs you, and
  the night carries on: the next issue is picked as usual. `npm run review` (6.10) is the repair.
- Tirion cannot start at all for the review (no login, no model): a fault, as for the Fixer, so three
  in a row stop the night rather than leaving a trail of unreviewed pull requests.
- `STOP` in the middle of the loop: the pause still happens before the next crew step, and the
  restart continues in the same round.
- A revision whose tests fail, or whose push is refused because the branch moved: the fix fails with
  the pull request left open; nothing is merged.
- A binary or renamed change in the diff: `--no-renames` and a text diff, with the prompt saying when
  a change cannot be shown as text.
- A dry run never reaches the reviewer: its node is not in the dry-run routes, as the Fixer's is not
  today.

## 9. Tests and acceptance criteria

New and changed tests, in the style of the files that already exist (a real step, stand-in services,
a fake Tirion):

| File | What it proves |
|---|---|
| `test/reviewer.test.js` (new) | The prompt carries the issue, the pull request title/body and the diff; one comment per round with no second token and no call to the reviews endpoint; a real `APPROVE`/`REQUEST_CHANGES` with a token; a repeat of `post_review` posts nothing; a `422` self-approval falls back to `COMMENT`; no budget, a timeout and a bad schema each become `unavailable` |
| `test/workflow.test.js` | Approve on pass 1 merges with no revision; `request_changes` then `approve` runs exactly one revision, one fresh gate wait and one more review, then merges; a second `request_changes` hits the ceiling and closes; a checkpoint taken in pass 2 resumes inside pass 2; the handoff schemas reject a malformed review handoff |
| `test/gatekeeper.test.js` | The publish phase fast-forwards a revision onto the same branch and refuses a branch that moved; the description is refreshed; the gate is waited for on the new commit; `merge_pr` refuses any verdict but `approve`; `leave_open` deletes nothing |
| `test/fixer.test.js` | Revision mode: same branch, base is the pull request's commit, a new commit on top, the review's points in the prompt, the diff checks against the revision base, round-namespaced files, and no reuse of the previous round's commit |
| `test/config.test.js`, `test/preflight.test.js` | The four settings and their defaults; the second token is checked only when set |
| `test/safety.test.js` | `POST /pulls/{n}/reviews` is allowed; any other review route is refused |
| `test/agents.test.js`, `test/index.test.js` | Each agent owns its steps; the pause list covers the new steps; a dry run still touches nothing |
| `test/reporter.test.js` | The Review row, the rounds, and the Needs-you line for a pull request left open |
| `test/crew.test.js`, `test/demo.test.js`, `scripts/demo-plug-pull.js`, `test/fake-services.js`, `test/fake-tirion.js` | The five agents end to end: the stand-ins learn `POST /pulls/{n}/reviews`, the fake Tirion learns a review scenario that writes `structured_output`, and the counts change to one review per reviewed pull request |
| `test/reviewer.test.js`, `test/gatekeeper.test.js` (extra cases) | The stale-approval checks (a review that fails after an approved round cannot merge), a pull request closed mid-loop on a revision round, `stopLeftover` on a review round, the empty comment, the 800-line diff cap, and the mention-breaking of the posted body |
| `test/safety.test.js` (extra cases) | `POST /pulls/{n}/reviews` is allowed, any other review route is refused, and `stopReason` no longer has anything to do with reviews — an unavailable one leaves the night running |
| `test/state.test.js`, `test/index.test.js` (extra cases) | A state file written without an `open` counter loads with one, and the first `open` outcome writes a number, never `NaN`; and the night carries on past an unavailable review — the fix is recorded `open`, the pull request stays open, and the next issue is still picked |
| `test/review.test.js` (new) | The standalone pass (6.10): it lists only the crew's own open pull requests whose current commit has no review, merges one whose gate passed, leaves one alone when its gate has not passed or its verdict asks for changes, honours `MAX_REVIEWS_PER_RUN`, leaves the night's `progress.json` untouched, exits `1` when a review could not be produced, and does nothing twice when run again |

Acceptance: `npm run lint` clean; `npm test` green **against the baseline of step 0** (the 20 known
failures accounted for, not silently accepted); `npm run coverage` still at or above 80% of lines;
and no path exists that merges without `verdict === "approve"`, which a test asserts directly.

## 10. Open items and risks

1. **`structured_output` in `--result-file`** is documented but not yet observed here; step 2 settles
   it, and reading `--format result-json` from stdout is the fallback.
2. **The loop's resume behaviour** with the crew's own checkpoint saving is the largest unknown; step
   1 is a spike for exactly that. If a checkpoint inside pass 2 cannot be resumed reliably, the
   fallback is an outer revision pass in `src/index.js` (a second workflow run for the same issue),
   which costs the report's grouping by `pick_issue` and is therefore second choice.
3. **The 20 failing tests** are timeouts of the harness's own limits on this checkout (section 4),
   so they are environmental rather than a defect in the crew. They still matter: the new resume and
   loop tests must be written so they do not inherit the same 30-second assumption, and the loop's own
   resume test should carry an explicit, generous limit.
4. **A second token is optional**, so with one token no branch-protection rule can require an
   approving review. If the target's `main` is protected that way, `REVIEW_GITHUB_TOKEN` becomes
   mandatory in practice; the README should say so.
5. **A round costs a fix run plus a review run**, and the review itself is the one genuinely new spend.
   The shared per-fix allowance of 6.6 keeps a fix's total at what it is today, so this change adds
   cost by reviewing, never by looping; a night on a local model is still what the demo should use.
6. **A reviewer that cannot answer leaves a night of unreviewed pull requests**, by design (6.3):
   nothing stops the night for it, and nothing merges unreviewed. The morning report lists every one
   under Needs you, and `npm run review` (6.10) is the repair. A run of them usually means the model or
   `REVIEW_TIMEOUT_SECONDS`, not the crew.

## 11. How it would be carried out

In **Build**, in the order of section 7, one step at a time with its checks. The work is a single
connected change — the handoff schemas, the route tables and the loop edge are shared contracts — so
it is not split across parallel writers.

## 12. What changed while building it

The design above held up; these are the places the built code names or splits things differently, each
for a reason the first draft could not see. The last row is a change asked for after the build.

| # | The plan said | The code does | Why |
|---|---|---|---|
| 1 | the publishing phase's handoff node is `handoff_to_reviewer` | the node is `handoff` (the crew's own convention) and its tool is `gatekeeper_send_review` | every agent's sending node is already `handoff`, so `outputFrom: "nodes.handoff.content"` works unchanged |
| 2 | `state.current.review.round` | `state.current.round`, with the previous round's words kept as `lastReview`, and `review` holding this round's verdict, comment, session, attempt and commit | one source of truth for the round, and the previous review must survive the round it is answered in |
| 3 | the fix's allowance is measured from the spend at the fix's start | `prepare_branch` records `spentAtStart` on the fix | the amount is needed by both the Fixer and the Reviewer, and only one step may own it |
| 4 | `mergeAllowed` decides a merge | `mergeAllowed` is built from `reviewApproves`, which the Gatekeeper uses to throw a named refusal before reading the pull request | the standalone pass needs one predicate; the Gatekeeper needs a clear reason in its error |
| 5 | the review reads the pull request's diff | `git status` and `git merge-base` joined the git allow-list, and `REVIEW_REQUEST.baseSha` is optional | the guard refuses any git command it does not know; a fix started before this build has no `prBaseSha` |
| 6 | `post_review` posts the verdict | it also returns the verdict on its own result | the handing-off step routes on it, and a resume that re-runs only part of a round must not lose it |
| 7 | the pull request's description is refreshed per round | `pullText` says which round it is | the Reviewer reads that description before the diff, so it must describe the change it is reading |
| 8 | the reviser receives the review as a typed handoff | `fixer_receive_review` takes no input and returns a fixed value; the reviser reads the round's verdict and comment from the state | a loop edge's pass carries no handoff into its target, so the review travels in the state, which is where `review_change` wrote it |
| 9 | the finishing phase's edges | `merge_pr → confirm_on_main` is a branch on the step's own status, with `merge_pr → close_pr` as its fallback | a plain edge is always taken, so a refused merge would have gone on to confirm a merge that never happened |
| 10 | the publishing phase routes on the handoff it receives | it route on the handoff when there is one — including the `{ inputs: [...] }` Omega collects when a node has two incoming edges — and on the fix in the state when there is none | a loop re-enters the phase over both the Fixer and the reviser, so the input is a list of handoffs there, and the fix itself is in the state wherever its steps read it |
| 11 | the comment is the Markdown the model wrote | the posted review opens with `## Decision: Approved` or `## Decision: Fix required`, which `postReview` takes from the verdict, above a line saying the review is automated and by the Night Shift reviewer agent, and then the model's `### What I checked` / `### What I found` / `### What must change`; a pull request is opened with an `[Automated] ` prefix in its title | a review has to show its decision at a glance and stay readable as bullets, a decision derived from the verdict cannot disagree with the merge that followed it, and neither the review nor the pull request should read as a person's own |
| 12 | the Reviewer reviews whatever the gate passed | it first requires a passing Tester's QA check for that commit and a description that describes the change, posts the reason as a comment when either fails (once per commit, with a `review-blocked` marker), and reviews nothing until they hold | the Tester was added after this plan was built, and a review of a change whose description says nothing about it, or that never passed QA, is a worse gate than no review; asked for after the build |

