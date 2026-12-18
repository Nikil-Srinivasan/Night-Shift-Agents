import { defineStep } from "../core/step.js";

// Placeholders: built in step 4 of docs/PLAN.md.
export const fixerSteps = [
  defineStep({ name: "prepare_branch", description: "Prepare a clean fix branch in the target clone." }),
  defineStep({ name: "run_tirion", description: "Run Tirion headlessly and check its diff." }),
  defineStep({ name: "run_tests", description: "Run the target's tests." }),
  defineStep({ name: "commit_fix", description: "Commit the tested fix." }),
];
