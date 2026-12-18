import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { fixerSteps } from "./agents/fixer.js";
import { gatekeeperSteps } from "./agents/gatekeeper.js";
import { reporterSteps } from "./agents/reporter.js";
import { scoutSteps } from "./agents/scout.js";
import { loadConfig } from "./config.js";
import { createLogger } from "./core/log.js";
import { stopReason } from "./core/safety.js";
import { createState, loadState, saveState } from "./core/state.js";
import { createRunner, fixWorkflow, reportWorkflow } from "./core/workflow.js";

export const CREW = { scout: scoutSteps, fixer: fixerSteps, gatekeeper: gatekeeperSteps, reporter: reporterSteps };

const pad = (number) => String(number).padStart(2, "0");
const localDate = (date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;

function openState({ statePath, dryRun, limits, startedAt }) {
  const previous = dryRun ? null : loadState(statePath);
  if (previous?.status === "running") {
    throw new Error("The last night did not finish, and resuming is not built yet (docs/PLAN.md, step 3)");
  }
  return createState({
    nightId: localDate(startedAt),
    startedAt: startedAt.toISOString(),
    deadlineAt: new Date(startedAt.getTime() + limits.maxNightHours * 3_600_000).toISOString(),
    attempted: previous?.attempted,
  });
}

/** Runs one night: one workflow run per fix until a limit is reached, then the report. */
export async function runNight({ config, dryRun, root = process.cwd(), crew = CREW, print = console.log, now = () => new Date() }) {
  const statePath = join(root, "state", dryRun ? "dry-run-progress.json" : "progress.json");
  const stopPath = join(root, "STOP");
  const state = openState({ statePath, dryRun, limits: config.limits, startedAt: now() });
  const logPath = join(root, "runs", `${dryRun ? "dry-run" : "night-shift"}-${state.nightId}.log`);
  const writeLine = createLogger({ logPath, statePath, state, secrets: config.secrets, now });
  const log = (fields) => print(writeLine(fields));

  const steps = Object.values(crew).flat();
  const agentOf = new Map(Object.entries(crew).flatMap(([agent, owned]) => owned.map((step) => [step.name, agent])));

  const runner = createRunner(steps, (event) => {
    if (event.kind === "workflow.step.finished" && event.step.kind === "tool") {
      const { nodeId, output, startedAt, endedAt } = event.step;
      state.current = { ...state.current, lastStep: nodeId };
      log({
        agent: agentOf.get(nodeId),
        step: nodeId,
        status: output.content.status,
        ms: Date.parse(endedAt) - Date.parse(startedAt),
      });
    } else if (event.kind === "workflow.checkpointed") {
      state.checkpoint = event.checkpoint;
      saveState(statePath, state);
    }
  });

  const runWorkflow = async (workflow) => {
    const run = await runner.run(workflow, { input: { nightId: state.nightId } });
    if (run.status !== "succeeded") {
      const failed = run.steps.find((step) => step.status === "failed");
      log({ event: "fault", workflow: workflow.id, step: failed?.nodeId, error: failed?.error ?? run.status });
    }
    state.current = null;
    state.checkpoint = null;
    return run;
  };

  log({ event: "start", night: state.nightId, dry_run: dryRun });
  const workflow = fixWorkflow(steps, { dryRun });
  let faultsInARow = 0;
  let reason;
  while (!(reason = stopReason({ state, limits: config.limits, stopPath, faultsInARow, now: now() }))) {
    const run = await runWorkflow(workflow);
    const picked = run.steps.find((step) => step.nodeId === "pick_issue")?.output?.content?.status;
    if (picked === "ok") state.totals.fixesStarted += 1;
    faultsInARow = run.status === "succeeded" ? 0 : faultsInARow + 1;
    if (run.status === "succeeded" && picked !== "ok") {
      reason = picked === "none" ? "no issues left" : `pick_issue ${picked}`;
      break;
    }
  }
  state.stopReason = reason;
  log({ event: "stop", reason });

  const report = await runWorkflow(reportWorkflow(steps));
  state.status = report.status === "succeeded" ? "finished" : "failed";
  log({ event: "finish", status: state.status, fixes: state.totals.fixesStarted, spent_usd: state.totals.spentUsd });
  return state;
}

/** Returns the process exit code. */
export async function main(args, { root = process.cwd(), print = console.log, printError = console.error } = {}) {
  try {
    const { values } = parseArgs({ args, options: { "dry-run": { type: "boolean", default: false } } });
    const config = loadConfig(join(root, ".env"));
    if (!values["dry-run"]) {
      printError("Only --dry-run works so far: the agents are placeholders (docs/PLAN.md, section 11).");
      return 1;
    }
    if (config.missing.length > 0) printError(`Not set in .env: ${config.missing.join(", ")}`);
    const state = await runNight({ config, dryRun: true, root, print });
    return state.status === "finished" ? 0 : 1;
  } catch (error) {
    printError(error.message);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
