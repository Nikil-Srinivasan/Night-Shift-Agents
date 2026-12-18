import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCrew } from "../src/index.js";
import { defineStep } from "../src/core/step.js";

export const CREW = createCrew({ config: { sonar: {} }, state: { attempted: {} }, root: ".", dryRun: false });

export const CREW_STEPS = Object.values(CREW)
  .flat()
  .map((step) => step.name);

export function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "night-crew-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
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

/** Replaces fetch. `answer(url, call number)` returns a Response or throws. Returns the requests made. */
export function mockFetch(t, answer) {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    requests.push({ url: new URL(url), ...options });
    return answer(requests.at(-1).url, requests.length);
  });
  return requests;
}

/** The real crew's steps, each answering "ok" unless `results` gives a status or a function. */
export function fakeCrew(results = {}) {
  return Object.fromEntries(
    Object.entries(CREW).map(([agent, steps]) => [
      agent,
      steps.map(({ name, description }) => {
        const result = results[name] ?? "ok";
        return defineStep({
          name,
          description,
          execute: typeof result === "function" ? result : () => ({ status: result }),
        });
      }),
    ]),
  );
}
