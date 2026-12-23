# Night Shift Agents: the Tech Debt Night Crew

[![Quality gate](https://sonarcloud.io/api/project_badges/measure?project=Nikil-Srinivasan_Night-Shift-Agents&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=Nikil-Srinivasan_Night-Shift-Agents)

A crew of five Omega agents that fixes SonarQube issues in a real codebase while the team sleeps. Tirion writes each fix, the SonarQube Cloud quality gate decides whether it is merged, and a morning report says what happened.

Built for the WeMakeDevs Nightshift Hackathon (17–23 Dec 2026): https://www.wemakedevs.org/hackathons/nightshift

> **Status:** on the night of 22 December 2026 the crew ran unattended for 6h 4m on a local model. It tried 19 fixes and merged 10, but SonarQube still shows 5 of those 10 issues open, and the quality gate on main ended at `ERROR`. See [Results](#results).
>
> **Demo video:** https://youtu.be/IC4f4gsRyqU

## The chore

Static analysis finds far more small problems than anyone has time to fix: unused variables, risky patterns, functions that are too complex. Each one is quick, but it still needs a branch, a fix, a test run, a pull request and a check, so the list only grows.

The crew does that work overnight, one issue at a time:

| Agent | Job |
|---|---|
| **Scout** | Reads the open SonarQube issues, skips those already tried or in files the crew may not change, and picks the most severe, then the smallest. An issue whose fix failed the tests or the quality gate gets one more try, with that feedback |
| **Fixer** | Makes a clean branch, hands the issue to Tirion, checks the change, runs the target's tests, and commits only if they pass. On a retry, Tirion's prompt includes the failing test output or SonarQube's verdict and the new issues it found |
| **Tester** | Checks each committed fix the way a manual QA tester would, before any pull request: it runs the changed test file alone, and a fixed set of Day.js smoke scenarios, on the base commit and on the fix, each in a clean worktree, and compares them. A fix fails if a scenario's output changed, a test that passed now fails, or the changed test file runs fewer tests. It writes a short QA note for the pull request; a rejection goes back to the Fixer as feedback for one more try |
| **Gatekeeper** | Pushes the branch, opens a pull request, and waits for the quality gate. It merges only when the gate passed **and** the review approved that commit; otherwise it closes the pull request with the reason, and reads the new issues SonarQube found in it, for the retry |
| **Reviewer** | Reads the pull request — the issue, its description and its diff — and has Tirion judge it, with the answer held to a JSON schema. It posts that review on the pull request, and approves or asks for changes. When it asks for changes the Fixer revises the same branch, the gate is read again and the review looks once more; when no verdict can be produced the pull request is left open for a person |
| **Reporter** | Writes the morning report from the night's log. Every fact names the log lines it came from |

## Architecture

```mermaid
flowchart LR
  subgraph Omega["Omega workflow, one run per issue"]
    Scout --> Fixer --> Tester --> Gatekeeper --> Reviewer
    Reviewer -->|"asks for changes"| Fixer
  end
  Issues[(SonarQube Cloud issues)] --> Scout
  Fixer <-->|"one issue / one change"| Tirion
  Reviewer <-->|"one pull request / one verdict"| Tirion
  Tester -->|"same checks on base and fix"| Worktrees[(Clean worktrees)]
  Tester -.->|"rejected: feedback for one retry"| Scout
  Gatekeeper -->|pull request| Gate{SonarQube quality gate}
  Gate -->|failed or timed out| Close[Close it and record why]
  Reviewer -->|approved| Merge[Merge the pull request]
  Reviewer -->|no verdict| Open[Leave it open for you]
  Omega --> State[(state/ and runs/)]
  State --> Reporter --> Report[Morning report]
```

- **Omega** runs the steps, saves a checkpoint after each one, and resumes from it after a crash. The agents' steps are plain code and make no model calls. This is on purpose: what to pick, whether to merge and what to report must be predictable and checkable, so the only judgement left to a model is the fix itself, and SonarQube and the tests check that.
- **The feedback loop.** SonarQube and the tests do more than say no. When a fix fails, what they said is saved with the issue. Scout then picks it once more, and Tirion gets that feedback in its prompt: the end of the test output, or the gate's failed conditions with the new issues SonarQube found in the pull request. A second failure ends it. A timeout says nothing about the fix, so it gets no retry.
- **The Tester is deterministic on purpose.** It chooses its checks from the changed files, the SonarQube rule and the project's `package.json`, with no model. Its scenarios are fixed expressions over Day.js with fixed dates, kept as data in `src/agents/tester-scenarios.js`; nothing in them comes from Tirion or from the issue's text, so a fix cannot talk its way past them. It runs everything twice, on the base commit and on the fix, each in a fresh `git worktree` with its dependencies installed, through Omega's `CommandSubagentRunner` and `LocalSandbox` with the test time limit, and then compares the two runs. The same fix gets the same verdict every time. A timeout or a base that cannot run says nothing about the fix, so it rejects the fix without feedback, and the issue gets no retry.
- **The review loop.** A green gate says the change added no *new* problems; it does not say the change is right. So the Reviewer reads the pull request — the issue, its description, its diff — and answers with a verdict and a review to post. An approving verdict lets the Gatekeeper merge; a review that asks for changes sends the Fixer back to the same branch, and the gate and the review are read again, up to `MAX_REVIEW_ROUNDS` passes. After the last pass, a review that still asks for changes closes the pull request with its own reasons, and the issue gets Scout's single retry. A review that never arrives — a timeout, an answer that missed the schema, no budget — leaves the pull request open and unmerged, and `npm run review` can review it later.
- **Tirion** is the only part of the crew that uses an AI model, in exactly two places: writing each fix, and reviewing the pull request it wrote. It runs headlessly in a separate clone of the target, with a time limit; the review run is read-only, with the editing tools and the shell denied.
- **SonarQube Cloud** supplies the issues and has the final say through its quality gate. The crew only reads from it.

The full design is in [docs/PLAN.md](docs/PLAN.md).

## Setup from a fresh clone

You need:

- Node.js 22.18 or later, and git
- macOS or Linux
- [Tirion](https://github.com/tirioncode/tirion), installed and signed in to a model provider
- A target repo on GitHub that SonarQube Cloud already analyses, including its pull requests

```bash
git clone https://github.com/Nikil-Srinivasan/Night-Shift-Agents.git
cd Night-Shift-Agents
npm ci
npm test
cp .env.example .env
```

Then fill in `.env`. Git ignores it; never commit it.

| Setting | Value |
|---|---|
| `SONAR_TOKEN` | A SonarQube Cloud user token |
| `SONAR_ORG`, `SONAR_PROJECT_KEY` | The target's organization and project key |
| `SONAR_REGION` | `eu` or `us` |
| `GITHUB_TOKEN` | A token limited to the target repo, with write access to contents and pull requests |
| `TARGET_REPO` | `owner/name` |
| `TARGET_TEST_COMMAND` | Must also install dependencies, because tests run in a clean checkout. It must pass on the unchanged target; the crew checks that before it calls Tirion. For example `npm ci && npm test` |
| `DISCORD_WEBHOOK_URL` | Optional: also posts a digest of the report to Discord: headline numbers, the handover, every PR and the gate on main |
| `TIRION_SETTINGS` | Optional: a Tirion settings file to use instead of your own, such as `local-model.toml` |

`REVIEW_GITHUB_TOKEN` is optional: a second account's token, used only to submit the review. GitHub refuses an approval from the account that opened the pull request, so without it the review is posted as a comment and the merge is what shows the verdict. With it, every pull request carries a real approve or request-changes review, and the target's branch protection can require it. `npm run night -- --check` warns when the second token belongs to the crew's own account.

Optional limits, with their defaults:

| Setting | Default |
|---|---|
| `MAX_FIXES_PER_NIGHT` | 5 |
| `MINUTES_BETWEEN_FIXES` | No wait. Time from the start of one fix to the start of the next |
| `NIGHT_BUDGET_USD` / `FIX_BUDGET_USD` | 10 / 2 (based on Tirion's cost estimate) |
| `MAX_NIGHT_HOURS` | 8 (a fix in progress is allowed to finish) |
| `TIRION_TIMEOUT_SECONDS` / `TEST_TIMEOUT_SECONDS` / `GATE_TIMEOUT_SECONDS` | 900 / 600 / 900 |
| `MAX_CHANGED_FILES` / `MAX_CHANGED_LINES` | 5 / 200 |
| `MAX_REVIEW_ROUNDS` | 2 (1 to 5). The most review passes for one fix, so 2 means one revision |
| `MAX_REVIEWS_PER_RUN` | 5. The most pull requests one `npm run review` pass works on |
| `REVIEW_BUDGET_USD` / `REVIEW_TIMEOUT_SECONDS` | 0.5 / 300. One review run, drawn from the fix's own `FIX_BUDGET_USD` allowance |

## Run it

### 1. Check the setup, then do a dry run

```bash
npm run night -- --check
```

This checks that Tirion is installed, SonarQube has analysed the target, and the GitHub token can write to it. It changes nothing. A real night makes the same checks first and does not start if one fails.

```bash
npm run night -- --dry-run
```

This lists the next 5 issues the crew would pick. It needs only the `SONAR_` settings. It does not clone, call Tirion, push, or change any pull request.

### 2. One supervised fix

Set `MAX_FIXES_PER_NIGHT=1` in `.env`, run `npm run night`, and watch it. **This is a real run: it pushes a branch and merges the pull request if the gate passes.**

### 3. The night

A fix can take only a few minutes, so without a pause the night can be over in under an hour. To spread the work over about 7 hours, set this in `.env`:

```bash
MAX_FIXES_PER_NIGHT=8
MINUTES_BETWEEN_FIXES=60
MAX_NIGHT_HOURS=8
NIGHT_BUDGET_USD=16
```

The night still ends earlier if no issues are left or after 3 errors in a row. The log has a line for each wait.

**With a free local model.** Tirion can use a model on your own computer instead of a paid one. `local-model.toml` is set up for gpt-oss-20b on llama.cpp, a download of about 12 GB, tried on a Mac with 24 GB of memory. Keep this running in a second terminal for the whole night; it starts the model again if it stops:

```bash
while true; do
  llama-server -hf ggml-org/gpt-oss-20b-GGUF --jinja -c 65536 -np 1 --host 127.0.0.1 --port 9931
  sleep 5
done
```

Then set `TIRION_SETTINGS=local-model.toml` in `.env`.

On a Mac:

```bash
caffeinate -i npm run night
```

`caffeinate -i` stops the Mac from sleeping when idle. Keep it plugged in with the lid open. On Linux, run `npm run night`.

Afterwards, look at:

- `reports/morning-YYYY-MM-DD.md`: the report, named after the date the night started. It opens with a three-line summary: merged against tried, the SonarQube gate on main, and what needs you first. Then come what needs a human, what went wrong grouped by reason, the crashes survived, each merged fix with its PR, its SonarQube issue and the lines it changed, the fixes rejected by the Tester, and the hours worked, waits and spend. Each fix has a "Tested by the Tester" line. Every line names the log lines it comes from
- `reports/morning-YYYY-MM-DD.html`: the same report as one self-contained page that works offline and prints, with tables, a timeline of work, planned waits and restarts, and a card per fix
- `runs/night-shift-YYYY-MM-DD.log`: one timestamped line per finished step
- `state/progress.json`: what a restart continues from (ignored by git)

### Stop it

```bash
touch STOP
```

The current step finishes, which can take 15 minutes or more. The crew then pauses the fix, writes the report and exits. To continue from the next step:

```bash
rm STOP
caffeinate -i npm run night
```

### 4. The morning after

A pull request the night could not review stays open and unmerged. This reviews those, and merges one only when its verdict approves and its gate passed. It never closes a pull request.

```bash
npm run review -- --check   # the same setup checks, changing nothing
npm run review              # reviews up to MAX_REVIEWS_PER_RUN of the crew's open pull requests
```

It writes `runs/review-YYYY-MM-DD.log` and `state/review.json`, never the night's `state/progress.json`, and exits 1 when a review could not be produced, so a cron can retry.

## Pull-the-plug test

**Watch it, no accounts needed.**

```bash
npm run demo:plug-pull
```

This starts the real crew against local stand-ins for GitHub, SonarQube and Tirion (`test/fake-services.js` and `test/fake-tirion.js`) with two issues to fix, and prints each step as it finishes. It kills the crew with `SIGKILL` right after GitHub opened the first pull request, and again right after it merged one, before the crew heard back. It restarts the crew each time. At the end it prints the `event=resume` lines from the log, then `nothing done twice: 2 PRs, 2 merges, 4 Tirion calls` — one Tirion run per fix, and one more per reviewed pull request, none of them paid for twice. It takes about ten seconds on a fast filesystem, and the throwaway repo, log and morning report stay in the folder it names.

**Automated.** This kills a real process with `SIGKILL` inside every step, restarts it, and checks that only the interrupted step runs again:

```bash
node --test test/resume.test.js
```

It uses the real Omega runner with stand-in agents. Its list of steps includes the Tester's `plan_checks`, `run_on_base`, `run_on_fix` and `compare`. A second test runs all five real agents against a local stand-in for GitHub, SonarQube and Tirion, kills the night three times just after it changed something on GitHub, and checks that nothing is done or paid for twice:

```bash
node --test test/crew.test.js
```

**By hand, during a real night.** From a second terminal in this folder:

```bash
kill -9 "$(cat state/night.lock)"     # pull the plug
caffeinate -i npm run night           # start again
grep event=resume runs/night-shift-*.log
```

The log shows where it continued, for example `resumed at step run_tests of issue AY1x`. Finished steps are not repeated. The step that was interrupted runs again, so each step first checks for work it already did, such as an existing branch or pull request.

## Safety

- The crew pushes only to `nightcrew/<issue-key>` branches. Its git wrapper refuses every other push.
- Code reaches the target's main branch only by merging a pull request whose quality gate passed **and** whose review approved that exact commit. `merge_pr` refuses any other merge, and the approval must name the commit the pull request is at.
- A review that cannot be produced — no budget, a timeout, an answer that missed its schema — leaves the pull request open for you rather than merged blind. The night carries on; `npm run review` looks at it later.
- The review run is read-only: Tirion gets no editing tool and no shell, and neither token is ever placed in its environment.
- The SonarQube client can only read. It cannot accept, resolve or reassign an issue.
- Nothing waits for a person. If Tirion would need to ask for permission, that fix fails.
- Changes that are too large, delete tests, suppress a rule, or touch CI or `.env` files are rejected.

**Known limit:** these guards cover the crew's own code. Tirion and the target's tests run as your user, so they could read `.env` or use git logins saved on the machine. Use a target repo you trust, protect its main branch on GitHub, and preferably run the crew under a separate user account with no saved git logins.

## Target repo and planted bugs

- **Target:** [Nikil-Srinivasan/dayjs](https://github.com/Nikil-Srinivasan/dayjs), a fork of the Day.js date library. Its settings in `.env`, where the test command leaves out one test that already fails without any change:

  ```bash
  TARGET_REPO=Nikil-Srinivasan/dayjs
  TARGET_TEST_COMMAND="npm ci && TZ=UTC npx jest --coverage=false -t '^(?!.*parses the fall-back overlap)'"
  ```

- **Pull requests opened by the crew:** [all merged pull requests](https://github.com/Nikil-Srinivasan/dayjs/pulls?q=is%3Apr+is%3Amerged). 22 Dec night: #21 to #39. 20 Dec: [PR #1](https://github.com/Nikil-Srinivasan/dayjs/pull/1) from a supervised run, and #2 to #6 from the night
- **Planted bugs:** none. The team did not add any bugs on purpose

## Tools used

| Tool | Used for |
|---|---|
| **Tirion** | Writes every fix during a night, and built much of this repo from the team's prompts. See [Who built what](#who-built-what) and [docs/tirion-sessions/](docs/tirion-sessions/) |
| **Omega** (Future AGI) | Runs the agents: `@future-agi/omega-core`, `@future-agi/omega-sdk` and `@future-agi/omega-memory` 1.5.0 |
| **SonarQube Cloud** | Source of the issues, the quality gate for every fix, and analysis of this repo |
| **GitHub and GitHub Actions** | Pull requests and CI |
| **Node.js, ESLint** | Runtime, test runner and linting |
| **Claude Code** | Parts of the crew's code (see [Who built what](#who-built-what)), the social media posts, and README edits |

## Development

```bash
npm run lint
npm test
npm run coverage   # writes coverage/lcov.info and requires 80% of lines
```

CI runs lint and tests with coverage on every pull request and on `main`, then the SonarQube Cloud scan, which uploads `coverage/lcov.info` so SonarQube shows coverage. The scan reads `sonar-project.properties`: sources in `src`, tests in `test`. It needs the Actions secret `SONAR_TOKEN`, and Automatic Analysis turned off in the project's SonarQube Cloud settings, because the two cannot run together. The optional Actions variables `SONAR_PROJECT_KEY`, `SONAR_ORG` and `SONAR_REGION` (`us` or `eu`, default `eu`) override the file. Pull requests from forks get no secrets, so they are not analysed.

## Results

**Night of 22 December 2026**, 19:13 to 01:33 IST, on a local Ollama model. All numbers are from the [morning report](reports/morning-2026-12-22.md), which cites the [log](runs/night-shift-2026-12-22.log).

| | |
|---|---|
| Hours worked | **6h 4m**, not counting 15m down before restarts. 4h 53m of that was planned waits between fixes, so 1h 11m was work |
| Fix attempts | **19**, on 15 issues |
| Retries with feedback | **4** (counted in the 19) |
| Merged | **10**: PRs #21–#26, #29, #31, #32, #39 |
| Rejected by the Tester | **0** |
| Restarts survived | **3**. 19:16 IST: a team member ran `kill -9` by hand during `run_tirion` (a plug-pull test). 19:33 IST: a deliberate manual restart, to load the flagged-line check into the running crew. 19:56 IST: the supervisor's own automatic `kill -9` during `wait_for_gate` of PR #23. All three resumed with no step logged twice |
| Gate on main | **`ERROR`** at `3e49293e15fe`: `new_duplicated_lines_density=6.7 (fails if > 3)` |
| After the night | [PR #40](https://github.com/Nikil-Srinivasan/dayjs/pull/40) removed the duplicated test blocks by hand-guided Tirion; the gate on main is now **`OK`** (`new_duplicated_lines_density=0.0`, analysed at merge commit `6dc38b8`) |
| Stopped because | no issues left |
| Cost | local model, no API cost |

**What went badly:**

- **The quality gate on main fails.** The merged changes pushed duplicated lines in new code to 6.7% (the limit is 3%). Each PR passed its own gate, but main as a whole did not. Fixed after the night by hand in [PR #40](https://github.com/Nikil-Srinivasan/dayjs/pull/40) (see the table above).
- **5 of the 10 merges did not remove their issue.** SonarQube still shows the issues of [#21](https://github.com/Nikil-Srinivasan/dayjs/pull/21), [#29](https://github.com/Nikil-Srinivasan/dayjs/pull/29), [#31](https://github.com/Nikil-Srinivasan/dayjs/pull/31), [#32](https://github.com/Nikil-Srinivasan/dayjs/pull/32) and [#39](https://github.com/Nikil-Srinivasan/dayjs/pull/39) open on main (`issue_status="still open"`). The report lists them for a human.
  - After #21 changed the wrong block, the Fixer began rejecting any change that does not touch the flagged line. That rejected 2 attempts. It did not catch #29–#39, which did touch their line but still left the issue open.
  - Why the 4 `javascript:S8786` fixes (#29, #31, #32, #39) stayed open: the rule flags regular expressions with non-linear backtracking, and each fix only rewrote its regex into an equivalent one (`k{1,2}` → `kk?`, `\d*` → `(?:\d+)?`, a capture group dropped, `BBBB|BB` → `B{2,4}`). That left the slow part in place, so SonarCloud still flags the same lines. The likely culprits are `\[[^\]]+]`, which rescans to the end of the input after a `[` with no closing `]`, and the `\d*` in front of the word class. SonarCloud's issues don't say which part of the pattern backtracks.
  - **Manual follow-up after the night, not crew work:** [PR #41](https://github.com/Nikil-Srinivasan/dayjs/pull/41) changed `\[[^\]]+]` to `\[[^[\]]+]` (the form core dayjs uses) and capped `matchWord`'s leading digits at 4. On a 50,000-character input each regex went from about 800 ms to under 2 ms, with a test that fails on the old one. SonarCloud now shows all 4 issues `CLOSED (FIXED)` on main, and the gate is still `OK` at `56d4e1c`.
- **9 attempts failed:** 4 × Tirion changed nothing, 3 × the tests failed, and 2 × the change missed the flagged line. 5 issues were given up.

### Proof of the plug-pull

The `event=resume` lines from [the log](runs/night-shift-2026-12-22.log) (lines 5, 22, 57; the project key is left out):

```
2026-12-22T13:46:44.330Z seq=5 event=resume message="resumed at step run_tirion of issue AaKPZmxSd-j9UU8pCF8r" sonar=eu model=local
2026-12-22T14:03:23.699Z seq=22 event=resume message="resumed between fixes" sonar=eu model=local
2026-12-22T14:26:14.598Z seq=57 event=resume message="resumed at step wait_for_gate of issue AaKPZmxSd-j9UU8pCF8t" sonar=eu model=local
```

The third is the planned plug-pull. [`runs/supervisor-2026-12-22.txt`](runs/supervisor-2026-12-22.txt) logs `14:26:09Z plug-pull: kill -9 pid=46524 during wait_for_gate (pr=23)`, about 5 s after PR #23 was opened. The crew came back about 5 s later, waited for the gate, and merged #23 once. The report finds no step logged twice for any of the 3 restarts, and the night's 10 PRs are 10 different ones.

### Earlier: 20 December 2026

A supervised run on 20 December 2026 fixed one issue in about 3 minutes, at an estimated cost of $0.17: [PR #1](https://github.com/Nikil-Srinivasan/dayjs/pull/1), [report](reports/morning-2026-12-20.md), [log](runs/night-shift-2026-12-20.log).

**The night.** Started at 20:31 IST on 20 December 2026 with a free local model (gpt-oss-20b through `local-model.toml`), up to 8 fixes one hour apart. It ran unattended until 03:36 IST, 7h 5m, and stopped after 8 fixes as planned:

- 8 issues tried, 5 fixed and merged: [PR #2](https://github.com/Nikil-Srinivasan/dayjs/pull/2), [#3](https://github.com/Nikil-Srinivasan/dayjs/pull/3), [#4](https://github.com/Nikil-Srinivasan/dayjs/pull/4), [#5](https://github.com/Nikil-Srinivasan/dayjs/pull/5), [#6](https://github.com/Nikil-Srinivasan/dayjs/pull/6). Each passed the tests and the SonarQube quality gate, and SonarQube shows the issue as fixed on main
- 3 given up, with nothing pushed: the model sent a reply its server could not read, a fix failed the tests, and a fix ran out of time
- The SonarQube quality gate on main still passes
- The model cost $0. The report's $2.17 estimate is the afternoon's $0.17 plus the full $2 budget counted for the fix that timed out, because Tirion could not report its cost. The crew counts an unknown cost as the full budget so a limit can never be passed by accident; since this night, the log marks such a cost as `cost_unknown` and the report names it
- About 53 minutes of the 7h 5m was work. The other 6h 12m was the planned hour between fixes (`MINUTES_BETWEEN_FIXES=60`), which the report now measures
- This night ran before the feedback loop existed, so its 3 failed issues were not retried

The night and the afternoon run share one [log](runs/night-shift-2026-12-20.log) (the night starts at line 19) and one [morning report](reports/morning-2026-12-20.md).

**Demo video:** https://youtu.be/IC4f4gsRyqU. It is built from the 22 Dec log, supervisor log, report and PRs by `node docs/demo/video/build.mjs` (`NIGHT=2026-12-20` rebuilds the older one).

## Who built what

Neither git nor Tirion records which tool wrote each line. This table combines the Tirion session records in [docs/tirion-sessions/](docs/tirion-sessions/), the commit history, and what the team says.

| Who | What |
|---|---|
| **Tirion** | Every fix during a night, in the crew's clone of the target. In this repo, from the sessions recorded: the CI and SonarQube Automatic Analysis fix, running the Fixer against the real Tirion, `MINUTES_BETWEEN_FIXES`, setup checks, local-model and Ollama support, the 20 Dec results and the first demo video, the Tester agent (`src/agents/tester.js`, `tester-scenarios.js`, committed in `f9cefd1`), the supervisor's plug-pull fix, the 22 Dec demo video, and these docs. The first core commits (18 Dec, 19:25–23:11 IST: resume, Scout, Fixer, Gatekeeper, Reporter, limits) were also made with Tirion, in sessions not recorded on this machine. Almost all of this repo was built with Tirion |
| **Claude Code** | A few targeted fixes: the Sonar/test → Tirion feedback loop (`15f6ebd`), the retry logic, and the Reporter's per-run split and planned-wait accounting (`15f6ebd`, `f9cefd1`). Also the flagged-line check (`flaggedCode`/`touchesLines` in `src/agents/fixer.js`) and the first version of `scripts/night-supervisor.sh` (Tirion later fixed its plug-pull pattern) |
| **Nikil Srinivasan** | Captain, SonarQube Cloud setup, submission |
| **Sandhoshsivan M** | Most of the commits. Ran the nights and the supervisor. Omega orchestration and reliability |
| **Kapilesh C** | Tirion and agent lead |
| **Haripriya P** | Report, demo and docs |

## License

MIT
