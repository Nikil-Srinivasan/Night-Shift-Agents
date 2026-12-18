import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CREW } from "../src/index.js";
import { defineStep } from "../src/core/step.js";

export const CREW_STEPS = Object.values(CREW)
  .flat()
  .map((step) => step.name);

export function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "night-crew-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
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
