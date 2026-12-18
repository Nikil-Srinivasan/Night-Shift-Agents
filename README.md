# Night Shift Agents

An overnight crew of AI agents that burns down SonarQube issues in a real codebase while the team sleeps. Omega orchestrates the run, Tirion writes the fixes, SonarQube Cloud checks them, and the team wakes up to a morning report and reviewed pull requests.

Built for the WeMakeDevs Nightshift Hackathon (17–23 Dec 2026): https://www.wemakedevs.org/hackathons/nightshift

## How it works

1. **Pick:** Omega pulls open issues from SonarQube Cloud for the target repo and queues them by severity.
2. **Fix:** For each issue, Omega starts Tirion in headless mode on a fresh branch to write the fix and its tests.
3. **Verify:** SonarQube Cloud analyses the branch. Only fixes that pass the quality gate move on.
4. **Ship:** The agent opens a pull request with the issue, the fix and the Sonar result.
5. **Report:** At the end of the run, the crew writes a morning report of what was fixed, skipped or failed.

The run is resumable. If the machine stops mid-run, Omega picks up from the last finished step.

## Target codebase

The agents work on FinTech, a separate repo: FORK_LINK
Pull requests opened by the agents: PR_LINK

## Tech stack

- **Omega** (Future AGI): orchestration, state and resume
- **Tirion** (Sonar): coding agent
- **SonarQube Cloud**: issue source and quality gate
- **Gemini**: model behind Tirion and Omega

## Getting started

```bash
git clone https://github.com/Nikil-Srinivasan/Night-Shift-Agents.git
cd Night-Shift-Agents
cp .env.example .env   # add your own keys, never commit them
# INSTALL_AND_RUN_COMMANDS
```

## Results

- Unattended run: HOURS hours, log in the runs/ folder
- Issues fixed: N · PRs opened: N
- Demo video: VIDEO_LINK

## Team

| Name | Role |
|---|---|
| Nikil Srinivasan | Captain, quality and SonarQube |
| Sandhoshsivan M | Omega orchestration and reliability |
| Kapilesh C | Tirion and agent lead |
| Hari Priya | Report, demo and docs |

## License

MIT
