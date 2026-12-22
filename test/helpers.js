import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCrew } from "../src/index.js";
import { defineStep } from "../src/core/step.js";
import { GIT } from "./git-path.js";

export const CREW = createCrew({ config: { sonar: {} }, state: { attempted: {} }, root: ".", dryRun: false });

export const CREW_STEPS = Object.values(CREW)
  .flat()
  .map((step) => step.name);

export function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "night-crew-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function gitIn(cwd, ...args) {
  const identity = ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false"];
  return execFileSync(GIT, [...identity, ...args], { cwd, encoding: "utf8" }).trim();
}

/** An issue as api/issues/search returns it, without the fields the crew does not read. */
export const sonarIssue = (key, fields = {}) => ({
  key,
  rule: "javascript:S1481",
  severity: "MAJOR",
  component: "proj:src/a.js",
  project: "proj",
  textRange: { startLine: 3, endLine: 3, startOffset: 0, endOffset: 5 },
  message: "Remove it.",
  effort: "5min",
  impacts: [{ softwareQuality: "MAINTAINABILITY", severity: "MEDIUM" }],
  ...fields,
});

export const issuesPage = (issues, total = issues.length) => Response.json({ paging: { total }, issues });

/** Replaces fetch. `answer(url, call number, request)` returns a Response or throws. Returns the requests made. */
export function mockFetch(t, answer) {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    requests.push({ url: new URL(url), ...options });
    return answer(requests.at(-1).url, requests.length, requests.at(-1));
  });
  return requests;
}

/** What a step really returns besides its status: the handoffs and the Reviewer's request read these. */
export const STEP_FIELDS = {
  prepare_branch: { branch: "nightcrew/KEY", baseSha: "b0b0b0b0b0b0b0b0b0b0", round: 1 },
  commit_fix: { commitSha: "c0ffee12ab34cd56ef78" },
  push_branch: { pushedSha: "c0ffee12ab34cd56ef78", round: 1 },
  open_pr: { prNumber: 7, prUrl: "https://github.com/owner/shop/pull/7", round: 1 },
};

/**
 * The real crew's steps, each answering "ok" unless `results` gives a status or a function. An "ok"
 * pick names issue KEY, as Scout's handoff to the Fixer must name one.
 */
export function fakeCrew(results = {}) {
  return Object.fromEntries(
    Object.entries(CREW).map(([agent, steps]) => [
      agent,
      steps.map(({ name, description }) => {
        const result = results[name] ?? "ok";
        const picked = name === "pick_issue" && result === "ok" ? { issueKey: "KEY" } : {};
        const fields = result === "ok" ? (STEP_FIELDS[name] ?? {}) : {};
        return defineStep({
          name,
          description,
          execute: typeof result === "function" ? result : () => ({ status: result, ...picked, ...fields }),
        });
      }),
    ]),
  );
}
