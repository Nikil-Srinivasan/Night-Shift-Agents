import { defineStep } from "../core/step.js";

// Placeholders: built in step 5 of docs/PLAN.md.
export const gatekeeperSteps = [
  defineStep({ name: "push_branch", description: "Push the fix branch." }),
  defineStep({ name: "open_pr", description: "Open a pull request, or reuse the existing one." }),
  defineStep({ name: "wait_for_gate", description: "Wait for the SonarQube quality gate." }),
  defineStep({ name: "merge_pr", description: "Merge the pull request after the gate passes." }),
  defineStep({ name: "close_pr", description: "Close the pull request and say why." }),
  defineStep({ name: "confirm_on_main", description: "Check whether the issue is fixed on main." }),
  defineStep({ name: "record_outcome", description: "Record how the fix ended." }),
];
