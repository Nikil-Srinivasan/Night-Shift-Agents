# Tirion sessions used to build this project

One file per Tirion session started in this repo, from `tirion sessions list` and `tirion sessions show <id> --json`. Each gives the date, the first prompt, and what changed.

How to read them:

- **The prompt** is the session's first prompt, as Tirion stored it. Later prompts in the same session are not in the JSON. Tokens, keys, emails and private paths have been removed.
- **What changed** comes from git: the commits made while the session was open. Tirion records no commit IDs, so when two sessions were open at once, a commit is listed under both and marked *overlap*. The session's own summary field holds its last message, which is quoted where it says something useful.
- Times are IST (UTC+5:30).

| Date | Session | Task | Status |
|---|---|---|---|
| 18 Dec | [sess_d0572e74c349b419](2026-12-18-sess_d0572e74c349b419.md) | Fix webapp/src bugs | failed (Gemini free-tier quota) |
| 19–20 Dec | [sess_9562bc7de7f0f274](2026-12-19-sess_9562bc7de7f0f274.md) | CI fix: SonarQube Automatic Analysis conflict | completed |
| 20–21 Dec | [sess_810d476684f9e21b](2026-12-20-sess_810d476684f9e21b.md) | Continue the unfinished previous process | still open |
| 21 Dec | [sess_85546193bb98aade](2026-12-21-sess_85546193bb98aade.md) | Explain how Tirion talks to SonarQube and Omega | completed |
| 21–22 Dec | [sess_55fbf64d51db009e](2026-12-21-sess_55fbf64d51db009e.md) | Switch the project to Ollama and verify it | still open |
| 22 Dec | [sess_a8112340a0c49786](2026-12-22-sess_a8112340a0c49786.md) | Improve the morning report's honesty and summary | completed |
| 22–23 Dec | [sess_8ce68b8cfe200849](2026-12-22-sess_8ce68b8cfe200849.md) | Supervisor fix, demo video, README for judging | still open |

Not listed:

- **The crew's own Tirion runs.** Every fix during a night is a separate headless Tirion session in the crew's clone of the target (`Nikil-Srinivasan__dayjs`, branch `nightcrew/<issue>`). Those sessions are the crew at work, not building this repo, and the night logs in `runs/` record them.
- **Two smoke-test sessions** (`ns-tirion-smoke-*`) that only created a `hello.txt`.
- **Commits from 18 Dec 19:25 to 23:11 IST** (`9d68271` to `7c69a03`: resume, Scout, Fixer, Gatekeeper, Reporter, limits, SonarQube CI, README). They fall inside no session recorded on this machine; the team confirms they were made with Tirion.
