# Social posts: Night Shift hackathon

Numbers are from the night of 20 Dec 2026 (runs/night-shift-2026-12-20.log, reports/morning-2026-12-20.md). If you do another run before posting, update them.

Both posts must be public before Wed 23 Dec 2026, 11:59 PM IST, and both links go in the project submission.

## X

Attach the video. Put the repo link in the first reply.

```text
I went to sleep. 4 AI agents stayed up fixing our tech debt.

8 issues tried
5 merged
3 given up, with reasons
$0 spent

In another run I killed them mid-job. They resumed at the same step.

Built for the Night Shift hackathon with @SonarSource @FutureAGI_ @WeMakeDevs
```

First reply:

```text
The code, the full night's log and the morning report: https://github.com/Nikil-Srinivasan/Night-Shift-Agents
```

## LinkedIn

Attach the same video. Put the repo link in the first comment. Choose Sonar, Future AGI, WeMakeDevs and the teammates from the @ menu, because typed names are not tags.

```text
Last night I went to bed and left four AI agents working on our code.

By morning they had tried 8 SonarQube issues in a fork of Day.js. 5 were fixed and merged. 3 were not, and the report says why.

Scout picks an issue. Fixer hands it to Tirion, Sonar's coding agent, and runs the tests. Gatekeeper opens a pull request and merges only if the SonarQube quality gate passes. Reporter writes up the night.

My favourite part was pulling the plug. In a separate run I killed the process mid-job and restarted it. Omega, Future AGI's framework, resumed from the last saved step.

What surprised us: the failures were the model, not the gate. It ran all night on a free local model (gpt-oss-20b, $0). Once it sent a reply Tirion couldn't read, once it ran out of time, and once its fix failed the tests. Nothing was pushed for any of them.

Built for the Night Shift hackathon with @Nikil Srinivasan, @Kapilesh C and @Hari Priya.
Thanks to @Sonar, @Future AGI and @WeMakeDevs.

Would you let agents merge to main while you sleep?
```

## Video: about 40 seconds

Use captions, because many people watch without sound. Use only real recordings. Speeding up a clip is fine if the caption says so.

| Time | Picture | Caption |
|---|---|---|
| 0-4 s | Laptop running in a dark room | I went to sleep. My agents didn't. |
| 4-12 s | The night's log, sped up | Four agents fix SonarQube issues, one by one (sped up) |
| 12-18 s | A merged pull request with its green gate | Nothing merges unless the quality gate passes |
| 18-28 s | `kill -9`, then the restart | Then I pulled the plug (separate run) |
| 28-32 s | The `event=resume` log line | It resumed at the step it was on |
| 32-40 s | The morning report, with the failures visible | 5 merged, 3 given up, $0. Built for the Night Shift hackathon |
