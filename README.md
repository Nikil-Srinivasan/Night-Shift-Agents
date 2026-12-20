# Night Shift Agents: the Tech Debt Night Crew

A crew of four Omega agents that fixes SonarQube issues in a real codebase while the team sleeps. Tirion writes each fix, the SonarQube Cloud quality gate decides whether it is merged, and a morning report says what happened.

Built for the WeMakeDevs Nightshift Hackathon (17–23 Dec 2026): https://www.wemakedevs.org/hackathons/nightshift

> **Status:** the code and its automated tests are complete. A full night against a real target repo has not been run yet.

## The chore

Static analysis finds far more small problems than anyone has time to fix: unused variables, risky patterns, functions that are too complex. Each one is quick, but it still needs a branch, a fix, a test run, a pull request and a check, so the list only grows.

The crew does that work overnight, one issue at a time:

| Agent | Job |
|---|---|
| **Scout** | Reads the open SonarQube issues, skips those already tried or in files the crew may not change, and picks the most severe, then the smallest |
| **Fixer** | Makes a clean branch, hands the issue to Tirion, checks the change, runs the target's tests, and commits only if they pass |
| **Gatekeeper** | Pushes the branch, opens a pull request, and waits for the quality gate. It merges on a pass; otherwise it closes the pull request and records why |
| **Reporter** | Writes the morning report from the night's log. Every fact names the log lines it came from |

## Architecture

```mermaid
flowchart LR
  subgraph Omega["Omega workflow, one run per issue"]
    Scout --> Fixer --> Gatekeeper
  end
  Issues[(SonarQube Cloud issues)] --> Scout
  Fixer <-->|"one issue / one change"| Tirion
  Gatekeeper -->|pull request| Gate{SonarQube quality gate}
  Gate -->|passed| Merge[Merge the pull request]
  Gate -->|failed or timed out| Close[Close it and record why]
  Omega --> State[(state/ and runs/)]
  State --> Reporter --> Report[Morning report]
```

- **Omega** runs the steps, saves a checkpoint after each one, and resumes from it after a crash. The agents' steps are plain code and make no model calls, so picking, gating and reporting are predictable.
- **Tirion** is the only part of the crew that uses an AI model. It runs headlessly in a separate clone of the target, with a time limit.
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
| `DISCORD_WEBHOOK_URL` | Optional: also posts the report to Discord |
| `TIRION_SETTINGS` | Optional: a Tirion settings file to use instead of your own, such as `local-model.toml` |

Optional limits, with their defaults:

| Setting | Default |
|---|---|
| `MAX_FIXES_PER_NIGHT` | 5 |
| `MINUTES_BETWEEN_FIXES` | No wait. Time from the start of one fix to the start of the next |
| `NIGHT_BUDGET_USD` / `FIX_BUDGET_USD` | 10 / 2 (based on Tirion's cost estimate) |
| `MAX_NIGHT_HOURS` | 8 (a fix in progress is allowed to finish) |
| `TIRION_TIMEOUT_SECONDS` / `TEST_TIMEOUT_SECONDS` / `GATE_TIMEOUT_SECONDS` | 900 / 600 / 900 |
| `MAX_CHANGED_FILES` / `MAX_CHANGED_LINES` | 5 / 200 |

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

- `reports/morning-YYYY-MM-DD.md`: the report, named after the date the night started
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

## Pull-the-plug test

**Automated, no accounts needed.** This kills a real process with `SIGKILL` inside every step, restarts it, and checks that only the interrupted step runs again:

```bash
node --test test/resume.test.js
```

It uses the real Omega runner with stand-in agents. A second test runs all four real agents against a local stand-in for GitHub, SonarQube and Tirion, kills the night three times just after it changed something on GitHub, and checks that nothing is done or paid for twice:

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
- Code reaches the target's main branch only by merging a pull request whose quality gate passed.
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

- **Pull requests opened by the crew:** **TO FILL IN: link**
- **Planted bugs:** none. The team did not add any bugs on purpose

## Tools used

| Tool | Used for |
|---|---|
| **Tirion** | The main build tool: it wrote this repo's code, tests and docs from the team's prompts. It also writes the fixes during a night |
| **Omega** (Future AGI) | Runs the agents: `@future-agi/omega-core`, `@future-agi/omega-sdk` and `@future-agi/omega-memory` 1.5.0 |
| **SonarQube Cloud** | Source of the issues, the quality gate for every fix, and analysis of this repo |
| **GitHub and GitHub Actions** | Pull requests and CI |
| **Node.js, ESLint** | Runtime, test runner and linting |
| **Other AI tools** | None |

## Development

```bash
npm run lint
npm test
npm run coverage   # writes coverage/lcov.info and requires 80% of lines
```

CI runs lint and tests with coverage on every pull request and on `main`. SonarQube Cloud analyses this repo through its own Automatic Analysis, set up in `.sonarcloud.properties`. The SonarQube scan in `ci.yml` is switched off, because the two cannot run together.

## Results

No real night has been run yet. **TO FILL IN afterwards: hours, issues fixed, pull requests, and the demo video link.**

## Team

| Name | Role |
|---|---|
| Nikil Srinivasan | Captain, quality and SonarQube |
| Sandhoshsivan M | Omega orchestration and reliability |
| Kapilesh C | Tirion and agent lead |
| Hari Priya | Report, demo and docs |

## License

MIT
