# Tech Debt Night Crew: plan

Overnight, five Omega agents take open SonarQube Cloud issues from a target repo, fix them one at a time with headless Tirion, and merge a fix only when the SonarQube quality gate passes. In the morning there is a report.

All five agents, state, log and resume are built. Facts marked **[checked]** were read on 2026-12-18 in the published packages, the local CLI or the vendor docs (see [Sources](#12-sources)). Facts marked **[to confirm]** must be proven in the build step named beside them.

## 1. Words used here

- **Night**: one run of the crew, identified by its local start date (`nightId`, e.g. `2026-12-18`). It keeps that id after midnight and across restarts.
- **Fix**: one attempt to resolve one SonarQube issue, from picking it to recording its outcome.
- **Step**: one Omega tool step inside a fix. State is saved after each one.
- **Target**: the repo being fixed (`TARGET_REPO`). Our own repo is never modified by the crew.

## 2. How it fits together

```text
src/index.js   lock, load state, preflight, then repeat until a limit is reached:
  Omega workflow "fix-one-issue": one subworkflowStep per agent, each running the agent's own workflow
    Scout       pick_issue > handoff                    --(issue)-->
    Fixer       receive > prepare_branch > run_tirion > run_tests > commit_fix > handoff   --(fix)-->
    Tester      receive > plan_checks > run_on_base > run_on_fix > compare > handoff         --(tested fix)-->
    Gatekeeper  receive > push_branch > open_pr > wait_for_gate > handoff   --(the ready pull request)-->
    Reviewer    receive > read_change > review_change > post_review > handoff   --(a verdict)-->
                  \ (asks for changes) reviser  receive_review > revise_branch > run_tirion > run_tests
                  |    > commit_fix > handoff, back to the Tester and the Gatekeeper for the new commit
                  \ (done) Gatekeeper  receive_review > merge_pr > confirm_on_main
                                     \ close_pr  (the gate failed, or the last round still asked for changes)
                                     \ leave_open  (no verdict was produced)
    (all paths) record_outcome
  Omega workflow "morning-report"
    Gatekeeper  check_main_gate
    Reporter    write_report > post_report
  npm run review: the same Reviewer over the crew's own open pull requests that carry no review (src/review.js)
```

- The outer loop is plain JavaScript, with **one workflow run per fix**. This keeps each checkpoint small and well under Omega's default limit of 64 supersteps per run [checked].
- Each agent file exports its Omega tools. `defineWorkflow` joins each agent's tools into that agent's own workflow with `toolStep` and `workflowEdge`, and `subworkflowStep` joins the agents' workflows into the fix workflow. `AgentWorkflowRunner` runs and resumes the graph. All are exported by `@future-agi/omega-core` [checked].
- **Handoffs** (`src/core/handoff.js`). An agent's `handoff` step builds a typed object, which its workflow returns (`outputFrom: "nodes.handoff.content"`). The next agent's workflow starts with it, and its `receive` step takes it as input. Omega checks it against the step's JSON Schema before the step runs, so a malformed handoff fails the run [checked]. Scout -> Fixer carries the issue and its remembered tries. Fixer -> Tester (`FIX_HANDOFF`) carries the branch, base, commit, files, test result and reason. Tester -> Gatekeeper (`TEST_HANDOFF`) carries the same fix, whether the Tester passed it (`passed`, `rejected` or `not run`), its QA note and the reason. A fix the Fixer did not commit goes straight from the Tester's `receive` to its `handoff`, untested. When nothing was picked, Scout hands the Gatekeeper nothing and it only runs `record_outcome`. Each received handoff is logged as `event=handoff from=scout to=fixer issue=...`.
- **Memory** (`src/core/memory.js`). The runtime's memory is a `FileMemoryStore` in `state/memory/crew-memory.json`. `record_outcome` remembers one record per try: what the try did (last step, branch, commit, files, Tirion attempts, PR, gate) and why it ended (outcome, reason, feedback). A repeated `record_outcome` stores the same text, which `deduplicate` keeps once. `pick_issue` reads the picked issue's tries and hands them on. What may be picked is still decided by `attempted` alone.
- Every step returns `{ status, ... }`. Expected failures, such as failing tests, are statuses that route to `close_pr` or `record_outcome`; they are not exceptions. Only unexpected faults throw.
- The Omega steps are deterministic and make no model calls. The only model work is inside Tirion (see decision 1).

## 3. Each agent's job

| Agent | Does | Never does |
|---|---|---|
| **Scout** | Reads open issues, drops those already tried (except one retry of a fix the tests or the gate rejected, with their feedback) or in files the Fixer may not change (section 8), picks the next one | Writes anything to SonarQube |
| **Fixer** | Prepares a clean branch, calls Tirion, checks the diff, runs the target's tests, commits | Pushes, or commits when tests fail |
| **Tester** | Plans checks from the changed files, the rule and `package.json`; runs them on the base and on the fix in clean worktrees; compares; writes a QA note | Calls a model, takes a check from the issue or from Tirion, or changes the fix |
| **Gatekeeper** | Pushes the fix branch, opens the PR with the Tester's QA note, waits for the gate, then merges on an approving review, closes with a reason, or leaves the PR open for a person | Pushes to `main`, or merges without a passing gate **and** an approving review of that exact commit |
| **Reviewer** | Reads the issue, the PR description and the PR's diff, has Tirion answer with a verdict held to a JSON schema, posts that review on the PR, and approves or asks for changes | Edits a file, runs a command, merges anything, or approves a commit other than the one it read |
| **Reporter** | Writes `reports/morning-<nightId>.md` and `.html` from the night's log, and optionally posts a digest to Discord | Calls a model, looks anything up, or fills in missing facts |

**Scout's order.** Severity first: the highest `impacts` severity (BLOCKER, HIGH, MEDIUM, LOW, INFO), falling back to the older `severity` field. Then smallest change first. SonarQube does not report change size, so we use its remediation effort, then the number of lines the issue spans, then the issue key so the order is stable. An effort of `0min` means SonarQube has no estimate, so it sorts last within its severity. The field names `impacts`, `effort` and `textRange` match a real response [checked].

**Tester's checks.** `plan_checks` chooses, without a model: (a) every changed test file, run alone with Jest when the project uses Jest, and (b) when the project is Day.js, the smoke scenarios of `src/agents/tester-scenarios.js` (parse, format, add/subtract, diff, startOf/endOf, isBefore/isAfter, and the duration, relativeTime, utc and customParseFormat plugins), plus the scenarios of the plugin or core file the fix changed. A scenario is data, `{ name, code }`, a fixed expression over `dayjs` with fixed dates, run with `TZ=UTC` by a fixed Jest file the Tester writes into the worktree. `run_on_base` and `run_on_fix` each make a fresh detached `git worktree` under `workdir/tester/`, install the dependencies (`npm ci`), run the checks through `runSupervised` (Omega's `CommandSubagentRunner` and `LocalSandbox`) with `TEST_TIMEOUT_SECONDS` per command, record per check its status, tests run, test names that passed and failed, scenario outputs and the end of its output, and remove the worktree. `compare` fails the fix if a scenario's output differs from the base, a test that passed on the base fails on the fix, or the changed test file runs fewer tests (for S8784 it must run the same or more). A rejection that says something about the fix (`rejected by the Tester: ...`) is saved as feedback, so Scout gives the issue one more try with it, under the same `MAX_TRIES` as test and gate failures. A timeout, or a base that cannot run, rejects the fix as `the Tester could not finish: ...`, without feedback.

**Reporter's rule.** Every fact comes from the log and ends with its line numbers there, such as `[8, 12]`; state only says which night it is. A missing value prints as `not recorded`. The report starts with a three-line handover (what got done, what went wrong and why, what needs the human first), then gives hours worked (without the gaps before restarts), stop reason, spend, the gate on main, issues merged, issues given up with the reason, restarts, and what needs a human. Runs started on the same date share one log and one report. A real night also gets `reports/morning-<nightId>.html`: one page with no scripts (its Content Security Policy allows only inline styles), a Needs you box, a timeline of work, planned waits, restarts and time between runs, and a card per fix. It names the same log lines. Log values are escaped, and only a plain PR number with an `https` address becomes a link.

**Discord.** If `DISCORD_WEBHOOK_URL` is set in `.env`, `post_report` sends a digest there: headline numbers, the handover, every PR with its outcome, and the gate on main, with link previews switched off. It is cut to Discord's 2,000 characters if needed. A failure is logged and does not fail the night. A crash during this step can post twice.

## 4. The exact steps of one fix

Before every fix, `src/core/safety.js` checks all limits. After every step of a fix, it checks the STOP file.

| # | Step | What it does | Safe to repeat because |
|---|---|---|---|
| 1 | `pick_issue` | Queries SonarQube and picks one issue. Returns `none` when nothing is left | It only reads; the choice is saved before any work starts |
| 2 | `prepare_branch` | Clones the target into `workdir/` if needed, fetches, and creates `nightcrew/<issueKey>` from the target's default branch, with no leftover or ignored files | A branch that already holds the crew's commit for this issue is reused; any other is rebuilt |
| 3 | `run_tirion` | Runs Tirion with a time limit, checks the diff (section 8), saves it as a patch in `state/` | An interrupted attempt is reset to base and started under a new session id |
| 4 | `run_tests` | Runs `TARGET_TEST_COMMAND` with a time limit | It first restores the tree from base plus the saved patch |
| 5 | `commit_fix` | Commits only the files in the patch, with the trailer `Night-Shift-Issue: <issueKey>` | If the branch head already has the trailer, it reuses that commit |
| 5a | `plan_checks` | The Tester chooses its checks (section 3) | It only reads the base's `package.json` |
| 5b | `run_on_base` | Runs the checks on the base commit in a fresh worktree | It removes any worktree a crash left and starts over |
| 5c | `run_on_fix` | The same on the fix commit | As `run_on_base` |
| 5d | `compare` | Passes or rejects the fix and writes the QA note | It only compares results already in state |
| 6 | `push_branch` | Pushes `nightcrew/<issueKey>` by name | If the remote branch is already at our commit, it does nothing. If it holds other commits, the fix fails; nothing is overwritten |
| 7 | `open_pr` | Opens a PR to the default branch with the issue, rule, changed files and test result: a title that starts with `[Automated]`, and a description with sections for the issue, the change (the root cause and the fix the fix run reported, when it did) and verification | It first looks for an open PR with the same head branch and reuses it |
| 8 | `wait_for_gate` | Polls SonarQube until the gate has a result or time runs out | It only reads; the original deadline is saved |
| 9a | `merge_pr` | On `OK` only: squash-merges, passing the analysed commit as `sha`, then deletes the fix branch. A refused merge is tried 3 times, then the PR is closed | It first checks whether the PR is already merged |
| 9b | `close_pr` | Otherwise: comments with the reason, closes the PR, deletes the fix branch | It skips whatever is already done; the comment carries a hidden marker |
| 9c | `read_change` | The Reviewer checks that GitHub's head is still our commit, checks the change out, reads `git diff <prBaseSha>..<pushedSha>` (capped), and writes the prompt under `state/reviews/` | It only reads, and writes its own file under `state/` |
| 9d | `review_change` | One headless, read-only Tirion run with `--output-schema`, retried once if the connection is lost or the answer misses the schema; the verdict is saved before anything is posted | The round's saved verdict is read first, so a crash never pays twice |
| 9e | `post_review` | Posts the review: a real `APPROVE`/`REQUEST_CHANGES` with `REVIEW_GITHUB_TOKEN`, one comment without it; a self-approval `422` falls back to a `COMMENT` review | The marker names the commit and the round, and is looked for first |
| 9f | `revise_branch` | Only after a review asked for changes: requires the remote branch to be at our commit, checks it out as the new base, and the next three steps run the same branch with the review's points in the prompt | It reads the round it is answering, so a repeat changes nothing |
| 12 | `leave_open` | No verdict was produced: the PR and its branch are left alone, and the issue is recorded as `open` without feedback | It writes nothing to GitHub |
| 10 | `confirm_on_main` | After a merge, waits up to 5 minutes for analysis of `main` and records whether the issue is now fixed | It only reads; a timeout is recorded as `not confirmed` |
| 11 | `record_outcome` | Adds the issue to `attempted`, updates totals, clears the current fix | It is keyed by issue, so a repeat overwrites the same entry |

Early exits: a failure in steps 2 to 5d goes to `record_outcome` with no PR. The change and its branch are discarded and the reason is recorded. A push or PR that GitHub refuses for this fix also goes there, after removing any branch it pushed. Other errors, such as a token without permission, are faults: three in a row stop the night.

**The target's test command runs in a clean checkout**, without `node_modules`, so `TARGET_TEST_COMMAND` must also install dependencies, for example `npm ci && npm test`. Once a night, `prepare_branch` first runs it on the unchanged target. If it fails there, every fix would be discarded, so that is a fault: no issue counts as tried and Tirion is not called.

**Why step 10 exists.** The PR gate judges only new code. A passing gate means the fix added no new problems, *not* that the original issue is gone. The report shows the two results separately.

**Merging and "never push to main".** The crew never runs `git push` to `main`. Code reaches it only through GitHub's merge-PR endpoint. Its `sha` parameter makes GitHub refuse the merge if the PR head is not the commit we checked [checked].

## 5. What is saved after each step

`state/progress.json` has one writer, `src/core/state.js`, which writes a temporary file and renames it, so a crash mid-write leaves the previous version intact.

```json
{
  "schemaVersion": 1,
  "nightId": "2026-12-18",
  "status": "running",
  "startedAt": "...", "deadlineAt": "...", "reportDate": null, "stopReason": null, "nextFixAt": null,
  "totals": { "fixesStarted": 0, "merged": 0, "closed": 0, "failed": 0, "spentUsd": 0 },
  "faultsInARow": 0,
  "baselineTested": false,
  "attempted": { "<issueKey>": { "nightId": "...", "outcome": "merged", "reason": null, "prNumber": 12 } },
  "current": { "issueKey": "...", "lastStep": "open_pr" },
  "checkpoint": { "...": "latest Omega checkpoint for the current fix" },
  "paused": null,
  "log": { "seq": 41, "lastLine": "..." }
}
```

| After step | Added to `current` |
|---|---|
| `pick_issue` | issue key, rule, message, severity, effort, file, lines |
| `prepare_branch` | `branch`, `baseSha`, `reused` |
| `run_tirion`, *before launch* | attempt number, Tirion session id; the full budget is added to `totals.spentUsd` |
| `run_tirion`, after | changed files; the patch is in `state/fixes/`, and the budget in `totals.spentUsd` is replaced by the real cost |
| `run_tests` | the reason, if they failed |
| `commit_fix` | `commitSha` |
| `plan_checks` | `testPlan`: test files, scenarios, plugins, notes |
| `run_on_base` / `run_on_fix` | `baseChecks` / `fixChecks`: per check its status, tests run, passed and failed tests, scenario outputs, and the end of its output |
| `compare` | `testerNote`; on a rejection also the reason, and feedback for the retry |
| `push_branch` | `pushedSha` |
| `open_pr` | `prNumber`, `prUrl`, gate deadline |
| `wait_for_gate` | gate status, failed conditions, and the reason if it did not pass |
| `merge_pr` / `close_pr` | outcome; after a merge also the merge commit and the deadline for `confirm_on_main` |
| `confirm_on_main` | `fixed`, `still open` or `not confirmed` |
| `record_outcome` | nothing; the outcome, reason, PR, gate and failed conditions go to `attempted`, and `current` and `checkpoint` are cleared |
| `check_main_gate` | nothing; the result is only logged |
| `write_report` | top level: `reportDate` |
| `post_report` | nothing; then the night ends with `status: "finished"` |

`attempted` survives from night to night, so an issue that failed is not retried until someone removes its entry. Secrets are never put in step outputs, because Omega checkpoints store those as plain text [checked].

## 6. What each step logs

Each finished step appends one line to `runs/night-shift-<nightId>.log`:

```text
2026-12-18T23:04:11.201Z seq=12 agent=fixer step=run_tirion issue=AY1x status=ok attempt=1 exit=0 cost_usd=0.31 files=2 ms=184022
```

| Step | Extra fields |
|---|---|
| `pick_issue` | `rule` `severity` `effort` `file` `line` `candidates` `skipped` |
| `prepare_branch` | `branch` `base` `reused` |
| `run_tirion` | `attempt` `exit` `class` `cost_usd` `files` |
| `run_tests` | `exit` |
| `commit_fix`, `push_branch` | `sha` |
| `plan_checks` | `checks` `test_files` `scenarios` |
| `run_on_base`, `run_on_fix` | `checks` `passed` `failed` `timed_out` `tests` `sha` |
| `compare` | `verdict` `checks` `problems` `note`, and `reason` on a rejection |
| `open_pr` | `pr` `url` `reused` |
| `wait_for_gate` | `pr` `gate` `failed_conditions` `polls` |
| `merge_pr` / `close_pr` | `pr` `sha` / `pr` `outcome` `reason` |
| `confirm_on_main` | `issue_status` `polls` |
| `record_outcome` | `outcome` `reason` `pr` `spent_usd` |
| `check_main_gate` | `main_gate` `main_sha` `failed_conditions`, or `reason` |
| `write_report` | `path` |
| `post_report` | `reason`, if it failed |

The Fixer's lines also carry the handoff, such as `message="Fixer handed js:S1481 in src/cart.js to Tirion -> tests passed -> committed"`. Failures end in `-> tests failed (exit 1) -> discarded`.

Night-level events (`start`, `resume`, `wait`, `stop`, `finish`) use the same format. A restart logs `event=resume message="resumed at step run_tests of issue AY1x"`. Values are escaped onto one line and known secret values are removed.

**No lost or doubled lines.** The line and its `seq` are saved in state first, then appended to the log. On restart, if the log does not contain that `seq`, the line is appended then.

## 7. How a restart resumes

This follows Omega cookbook recipe 39. The runner emits `workflow.checkpointed` after every step and waits for `onEvent`, so our saver finishes writing before the next step starts. That includes the steps inside an agent's workflow: after each, the fix workflow emits a checkpoint that holds the agent's progress (`inFlightChildRuns`). The agent's own checkpoints arrive as `workflow.subgraph.checkpointed` and are not saved. `runner.resume(workflow, { input }, { checkpoint })` then continues from the checkpoint, inside the agent's workflow, without re-running finished steps [checked].

**Preflight.** Before a real night starts or resumes, `src/core/preflight.js` checks by reading only that Tirion is installed, SonarQube has analysed the target, and the GitHub token's user can write to it. If not, nothing starts. `--check` does only this.

On start, `src/index.js`:

1. Takes `state/night.lock`. If another live process holds it, exits. A lock left by a dead process is replaced.
2. Reads `progress.json`. If it is unreadable, exits with an error; it never starts again from empty state.
3. Repairs the last log line if needed, and logs `resume`.
4. If a fix is unfinished, resumes it. If Tirion was running, `run_tirion` first kills the leftover process, found by its unique session id. Otherwise picks the next issue, or goes to the report.

An unfinished night is completed before a new one starts, and keeps its original budget and deadline.

| Crash during | On restart |
|---|---|
| `run_tirion` | The old attempt counts as its full budget, the tree is reset, and a new attempt starts (2 at most) |
| `run_tests` or `commit_fix` | The tree is rebuilt from base plus patch. **Tirion is not called or paid for again** |
| `run_on_base` or `run_on_fix` | The worktree is removed and made again, and the checks run again from the start |
| `push_branch` or `open_pr` | The existing remote branch or PR is found and reused |
| `wait_for_gate` | Polling continues to the original deadline |
| `merge_pr` | If GitHub says merged, that is recorded; otherwise the merge is tried again |
| `write_report` | The same file is rewritten from the same state |

Two Omega details shape this:

- **The step in flight runs again**, because checkpoints are taken between steps [checked]. That is why section 4 has a "safe to repeat" column.
- **No tool journal is configured.** With one, Omega refuses to re-run a started tool that is not marked idempotent [checked]. Without one it prints a single expected warning per process.

Omega also refuses to resume if the workflow's structure has changed since the checkpoint [checked]. If that happens, the fix is recorded as `failed: cannot resume`. Do not deploy a new version mid-night.

## 8. Safety limits

The defaults are proposals and can be changed in `.env`.

| Limit | Setting | Default | When reached |
|---|---|---|---|
| Fixes per night | `MAX_FIXES_PER_NIGHT` | 5 | No new fix starts; the report is written |
| Pace | `MINUTES_BETWEEN_FIXES` | no wait | The next fix waits until this long after the start of the last one. If that is past the night length, the night ends |
| Spend per night | `NIGHT_BUDGET_USD` | 10 | Same |
| Spend per fix | `FIX_BUDGET_USD` | 2 | Tirion stops; the fix fails |
| Night length | `MAX_NIGHT_HOURS` | 8 | No new fix starts; the fix in progress finishes, as each of its steps has its own time limit, then the report is written |
| Tirion time | `TIRION_TIMEOUT_SECONDS` | 900 | Tirion is stopped; the fix fails |
| Test time | `TEST_TIMEOUT_SECONDS` | 600 | Tests are stopped; the fix fails |
| Gate wait | `GATE_TIMEOUT_SECONDS` | 900 | The PR is closed as `gate timeout` |
| Diff size | `MAX_CHANGED_FILES` / `MAX_CHANGED_LINES` | 5 / 200 | The fix is rejected before tests |
| Review rounds | `MAX_REVIEW_ROUNDS` | 2 (1 to 5) | The loop's ceiling: 2 means two reviews of the PR and therefore one revision. The last round asking for changes closes the PR with the review's reasons |
| Reviews per pass | `MAX_REVIEWS_PER_RUN` | 5 | `npm run review` works on no more than this many PRs in one pass |
| Review spend | `REVIEW_BUDGET_USD` | 0.5 | One review run is capped here, and drawn from the fix's own allowance: a fix costs no more in total than `FIX_BUDGET_USD` |
| Review time | `REVIEW_TIMEOUT_SECONDS` | 300 | The review run is stopped; the round has no verdict, and the PR is left open |
| Repeated faults | fixed | 3 in a row | The night stops, as something shared is broken |

**Spending.** Tirion's own cap (`TIRION_SESSION_COST_CAP_USD`) does not count usage covered by a Claude subscription [checked]. So the crew also keeps its own total from each session's `cost.estimated_usd_micros`. If the cost is missing or incomplete, the full per-fix allowance is counted.

**STOP file.** Create `STOP` in the repo root. The current step finishes, which can take as long as that step's time limit, and no further step of the fix starts. This uses the runner's live `breakpoints` [checked]. Once a step of a fix finishes while `STOP` exists, they pause the run before the next crew step, also inside an agent's workflow, where Omega's `drain` signal does not reach. The fix is kept in `paused` in the state with `status: "paused"`, any open PR stays open, and the report is written. Delete the file and run again to continue the same night from the next step. If a crash left a fix unfinished, a restart refuses to resume it while `STOP` exists.

**`--dry-run`.** Reads SonarQube and prints the next 5 issues it would pick, skipping those real nights have tried. It does not clone, call Tirion, push, open PRs or merge: its workflow has no such steps, and the git and GitHub clients also refuse every push and every change. It writes to separate `dry-run` state, log and report files, so no issue is marked as tried.

**No questions to humans.**

- Tirion runs with `fail-on-ask` and no standard input.
- Git runs with `GIT_TERMINAL_PROMPT=0`, closed input, and no editor, credential helper or commit signing.
- Every Omega tool sets `approval: { mode: "never" }`, because Omega otherwise asks for approval of high-risk or destructive tools [checked]. The graph has no approval or wait steps.

**Diff checks.** A fix is rejected if it is empty or too large, touches `.github/`, `sonar-project.properties` or `.env*`, deletes tests, or adds `NOSONAR` or another rule suppression. Those would hide an issue, not fix it.

**Code guards, each with a test.**

- Every git command passes `assertSafeGit`. It refuses any push that does not name a `nightcrew/*` branch in full, every force, `--all` or `--mirror` push, and any git command the crew does not use.
- Every GitHub request passes `assertSafeGithub`. The only changes allowed are opening, closing, commenting on and merging a PR.
- The SonarQube client can only send GET requests, and only to the paths in section 9. It cannot change an issue or hotspot.

**Secrets.** They come only from `.env`. Tirion and the target's tests run without `SONAR_TOKEN` or `GITHUB_TOKEN` in their environment. The GitHub token is never written into a remote URL or into `workdir/.git/config`. Issue text and target code are treated as untrusted input to the prompt.

## 9. How SonarQube connects

Base URL: `https://sonarcloud.io/api` for `SONAR_REGION=eu`, `https://sonarqube.us/api` for `us`. Authentication is `Authorization: Bearer <SONAR_TOKEN>` [checked].

| Purpose | Request |
|---|---|
| List issues | `GET issues/search` with `componentKeys`, `organization`, `issueStatuses=OPEN`, `ps` (500 at most), `p` |
| Tell a clean project from an unknown one, as both give an empty issue list [checked] | `GET components/show?component=…` |
| Re-check one issue | `GET issues/search?issues=<key>` |
| Which commit of a PR was analysed | `GET project_pull_requests/list?project=…` |
| Gate result | `GET qualitygates/project_status?projectKey=…&pullRequest=…`, without `pullRequest` for `main` |
| Which commit of `main` was analysed | `GET project_branches/list?project=…` |

- **Gate rule:** only `OK` passes. `ERROR`, `WARN`, `NONE` and a timeout all close the PR.
- **Right commit:** each fix branch is pushed once, so a PR has one analysis. The gate is read only once SonarQube's own PR list names our commit as the analysed one; that commit equals the PR head on GitHub [checked].
- **Deprecation:** `project_status` is marked deprecated with no v2 replacement, but still works [checked]. If it is removed, every PR closes as `gate timeout`; nothing is merged unchecked. A possible fallback, from a Sonar community post and not built, is `measures/component` with `metricKeys=quality_gate_details`.
- **Retries:** network errors, HTTP 429 and HTTP 5xx are tried 5 times in all, waiting 1, 2, 4 then 8 seconds, or as long as `Retry-After` asks, up to 60 seconds.
- **Large projects:** SonarQube returns at most 10,000 issues per search [checked], so Scout asks for the most severe first.

**Target setup, done by a person once:** import the target into SonarQube Cloud, turn on PR analysis, and assign a quality gate. The free plan analyses only PRs aimed at the main branch [checked], which ours are. If the target is a fork, PRs are opened inside the fork, never against the original repo.

**Our own repo** is analysed by the SonarQube scan in `ci.yml`, which reads `sonar-project.properties` and uploads the coverage that `npm run coverage` writes (CI also requires 80% of lines). Automatic Analysis does not support coverage [checked] and SonarQube refuses the scan while it is on [checked], so it must be off in the project's settings. The scan needs the Actions secret `SONAR_TOKEN`.

## 10. How Tirion connects

`src/tools/tirion.js` starts Tirion inside the clone with an argument list, never through a shell. It uses Omega's `CommandSubagentRunner` and a `LocalSandbox` with `inheritEnv: false`, as in cookbook recipe 52:

```text
TIRION_SESSION_COST_CAP_USD=<smaller of fix budget and night budget left>
tirion --prompt "<fix instructions>"
       --prompt-permission-mode fail-on-ask
       --access workspace
       --deny-tool shell
       --timeout <seconds>
       --session-id night-<nightId>-<issueKey>-a<attempt>-<random>
       --result-file state/fixes/<issueKey>-a<attempt>.json
       --no-memory-auto-save
       --quiet
```

All of these flags exist in the installed version, 0.5.0 [checked].

- **Access:** `fail-on-ask` decides what happens when Tirion would ask; `--access` decides what makes it ask. `workspace` allows edits, builds and tests inside the clone, while destructive commands and most network requests ask, and therefore fail the run [checked].
- **Instructions contain:** the rule, message, file and lines; make the smallest fix; add or update a test when behaviour changes; do not suppress the rule; do not commit, push or touch CI files; only read and edit files.
- **No shell:** Tirion cannot run commands. In rehearsals, an `npm install` and an `rm -f` in its own optional checks each needed a permission and so discarded the fix [checked]. The crew runs the tests itself.
- **Result:** exit 0 with classification `success` continues to the diff check. Exit 75 (connection lost), or a model reply that could not be read, gets one new attempt. Anything else, including a refused permission or exit 143 (timeout), fails the fix, even if files were changed.
- **Cannot start:** a failure before the model's first answer (`model_steps` is 0), such as a missing login, is a fault. It costs nothing and the issue does not count as tried.
- **Environment:** only `PATH`, `HOME`, the temp directory, `USER` and `LOGNAME`. Without `USER`, Tirion cannot find its saved login on a Mac [checked].
- **Another model:** `TIRION_SETTINGS` names a settings file, passed to Tirion as `TIRION_SETTINGS_PATH`. It replaces the user's own settings for the crew's runs only. `local-model.toml` uses a local gpt-oss-20b [checked].
- **Backstop:** the crew kills the process if it outlives its own `--timeout` by 60 seconds.
- **Cost:** read with `tirion sessions show <session-id> --json`, run inside the clone, as Tirion keeps sessions per folder [checked].

## 11. Build order and open decisions

Each step ends with passing tests. Tests use fake HTTP responses and a fake `tirion` program, so CI needs no keys.

1. Project setup, `config`, `state`, `log`, `safety`, CI. Pin Omega 1.5.0 and Node `>=22.18.0`, which Omega requires [checked]; plain "22+" is not enough.
2. `sonar` client and Scout. Check field names against the real project. `--dry-run` works from here.
3. Workflow skeleton with fake steps, plus a test that kills the process during **every** step and proves nothing finished is repeated.
4. `tirion` runner and Fixer.
5. `github` client and Gatekeeper. One supervised fix, end to end.
6. Reporter, then a full unattended night for the demo.
7. Reviewer, the revision loop on the same branch, and the standalone `npm run review` pass — built after the night of 20 December 2026, with its own plan and decisions in [REVIEWER-PLAN.md](REVIEWER-PLAN.md).

| # | Decision | Plan assumes |
|---|---|---|
| 1 | Should any Omega agent use a model itself? | No. Picking, gating and reporting must be exact, and it saves keys and cost. If judges expect model-driven agents, the best place is an Omega agent that writes Fixer's instructions |
| 2 | Which model runs Tirion overnight? On the machine where this was planned, Google is not configured and the Claude plan is | Whatever Tirion is configured to use on the machine that runs the night |
| 3 | What is the target repo and its test command? | Decided: `Nikil-Srinivasan/dayjs`. `TARGET_REPO` and `TARGET_TEST_COMMAND` in `.env` set them; the README has the values |
| 4 | Do we need `omega-sdk` and `omega-memory` directly? | Decided in the skeleton: yes, all three. `omega-sdk` supplies `createOmega` and `tool`, `omega-memory` supplies the runtime's memory store, a `FileMemoryStore` under `state/memory/`, and `omega-core` supplies the workflow APIs |
| 5 | May a pull request merge on the quality gate alone? | No: `merge_pr` also requires a review that approved **that commit**, so `FIX_BUDGET_USD` covers the review too |
| 6 | What does a review that asks for changes do? | The Fixer revises the pull request's own branch — the same PR, no second branch — and the gate is read again on the new commit, up to `MAX_REVIEW_ROUNDS` reviews |
| 7 | How is a verdict posted, and what does it cost? | One review run per reviewed pull request, drawn from the fix's budget; a real `APPROVE`/`REQUEST_CHANGES` when `REVIEW_GITHUB_TOKEN` is set, the same text as one comment without it |

## 12. Sources

- Omega: types in `@future-agi/omega-core` 1.5.0; [recipe 39](https://docs.futureagi.com/docs/omega/cookbook/39-crash-safe-workflow/); [Resume after a crash](https://docs.futureagi.com/docs/omega/how-to/workflows/resume-after-a-crash/)
- Tirion: `tirion --help` and bundled docs, version 0.5.0
- SonarQube Cloud: [issue search](https://api-docs.sonarsource.com/content/cloud/v1/openapi/apiissues/api_issues_search); [gate status](https://api-docs.sonarsource.com/content/cloud/v1/openapi/apiqualitygates/api_qualitygates_project_status); [regions](https://api-docs.sonarsource.com/content/home/getting-started/choose-api); [PR analysis](https://docs.sonarsource.com/sonarqube-cloud/analyzing-source-code/pull-request-analysis); [automatic analysis](https://docs.sonarsource.com/sonarqube-cloud/analyzing-source-code/automatic-analysis); [gate fallback](https://community.sonarsource.com/t/deprecated-qualitygates-project-status-endpoint-has-no-v2-equivalent/181235)
- GitHub: [pull request API](https://docs.github.com/en/rest/pulls/pulls)
