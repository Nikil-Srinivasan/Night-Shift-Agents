import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/config.js";
import { runNight } from "../src/index.js";
import { CREW_STEPS, STEP_FIELDS, fakeCrew } from "./helpers.js";

const effectsPath = (root) => join(root, "effects.txt");

/** Every step call made so far, in order, across all processes. */
export const readEffects = (root) =>
  existsSync(effectsPath(root)) ? readFileSync(effectsPath(root), "utf8").trim().split("\n") : [];

/**
 * One issue to fix. Each step records its call; `crashAt` then kills this process inside that step, and
 * `stopAt` creates the STOP file. Every stand-in also returns the fields its real step does, so the fix in
 * the state is the one a review is asked about: the Reviewer's request and the finishing phase read them.
 */
export function nightWithOneIssue(root, { gate = "ok", crashAt, stopAt } = {}) {
  const results = {
    pick_issue: () => (readEffects(root).includes("record_outcome") ? { status: "none" } : { status: "ok", issueKey: "KEY-1" }),
    wait_for_gate: () => ({ status: gate }),
    // An approving review of the commit the gate passed, so the fix reaches the merge.
    review_change: () => ({ status: "ok", verdict: "approve" }),
    post_review: () => ({ status: "ok", verdict: "approve" }),
  };
  const crew = fakeCrew(
    Object.fromEntries(
      CREW_STEPS.map((name) => [
        name,
        async () => {
          const result = results[name]?.() ?? { status: "ok" };
          appendFileSync(effectsPath(root), `${name}\n`);
          if (name === stopAt) writeFileSync(join(root, "STOP"), "");
          if (name === crashAt) {
            process.kill(process.pid, "SIGKILL");
            await new Promise((resolve) => setTimeout(resolve, 10_000));
          }
          return { ...(STEP_FIELDS[name] ?? {}), ...result };
        },
      ]),
    ),
  );
  return runNight({ config: loadConfig(join(root, ".env")), dryRun: false, root, crew, print: () => {} });
}

if (process.argv[1] === import.meta.filename) {
  const [root, gate, crashAt] = process.argv.slice(2);
  await nightWithOneIssue(root, { gate, crashAt });
}
