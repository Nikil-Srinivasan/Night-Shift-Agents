import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { fixerSteps } from "./agents/fixer.js";
import { gatekeeperSteps } from "./agents/gatekeeper.js";
import { reporterSteps } from "./agents/reporter.js";
import { scoutSteps } from "./agents/scout.js";
import { loadConfig } from "./config.js";
import { createLogger, repairLog } from "./core/log.js";
import { stopReason } from "./core/safety.js";
import { createState, describeResume, loadState, saveState, takeLock } from "./core/state.js";
import { createRunner, fixWorkflow, reportWorkflow } from "./core/workflow.js";

export const CREW = { scout: scoutSteps, fixer: fixerSteps, gatekeeper: gatekeeperSteps, reporter: reporterSteps };

const pad = (number) => String(number).padStart(2, "0");
const localDate = (date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;

/** Returns the unfinished night if there is one, else a new night. A dry run always starts fresh. */
function openState({ statePath, stopPath, logPathOf, dryRun, limits, startedAt }) {
  const previous = dryRun ? null : loadState(statePath);
  const unfinished = previous?.status === "running";
  if (unfinished && previous.checkpoint && !previous.stopReason && existsSync(stopPath)) {
    throw new Error("A fix is unfinished and the STOP file is present. Delete STOP to resume it");
  }
  if (previous) repairLog(logPathOf(previous.nightId), previous.log);
  if (unfinished) return previous;
  return createState({
    nightId: localDate(startedAt),
    startedAt: startedAt.toISOString(),
    deadlineAt: new Date(startedAt.getTime() + limits.maxNightHours * 3_600_000).toISOString(),
    attempted: previous?.attempted,
  });
}

/**
 * Runs one night: one workflow run per fix until a limit is reached, then the report. If the last
 * night was cut off, continues it from its last saved step instead.
 */
export async function runNight({ root = process.cwd(), ...options }) {
  const release = options.dryRun ? () => {} : takeLock(join(root, "state", "night.lock"));
  try {
    return await runLockedNight({ root, ...options });
  } finally {
    release();
  }
}

async function runLockedNight({ config, dryRun, root, crew = CREW, print = console.log, now = () => new Date() }) {
  const statePath = join(root, "state", dryRun ? "dry-run-progress.json" : "progress.json");
  const stopPath = join(root, "STOP");
  const logPathOf = (nightId) => join(root, "runs", `${dryRun ? "dry-run" : "night-shift"}-${nightId}.log`);
  const state = openState({ statePath, stopPath, logPathOf, dryRun, limits: config.limits, startedAt: now() });
  const logPath = logPathOf(state.nightId);
  const writeLine = createLogger({ logPath, statePath, state, secrets: config.secrets, now });
  const log = (fields) => print(writeLine(fields));

  const steps = Object.values(crew).flat();
  const agentOf = new Map(Object.entries(crew).flatMap(([agent, owned]) => owned.map((step) => [step.name, agent])));

  // A step's result, its checkpoint and its log line are stored in one save. Either the step is
  // finished and logged, or it runs again after a crash.
  let finishedStep = null;
  const runner = createRunner(steps, (event) => {
    if (event.kind === "workflow.step.finished" && event.step.kind === "tool") {
      finishedStep = event.step;
    } else if (event.kind === "workflow.checkpointed" && event.checkpoint.phase !== "failed") {
      // A failed checkpoint is not kept: the one before it already resumes at the step that failed.
      state.checkpoint = event.checkpoint;
      if (!finishedStep) return saveState(statePath, state);
      const { nodeId, output, startedAt, endedAt } = finishedStep;
      const { status, ...result } = output.content;
      finishedStep = null;
      state.current = { ...state.current, ...result, lastStep: nodeId };
      if (nodeId === "pick_issue" && status === "ok") state.totals.fixesStarted += 1;
      log({
        agent: agentOf.get(nodeId),
        step: nodeId,
        issue: state.current.issueKey,
        status,
        ms: Date.parse(endedAt) - Date.parse(startedAt),
      });
    }
  });

  const resumeWorkflow = async (workflow) => {
    const { checkpoint, current } = state;
    try {
      return await runner.resume(workflow, { input: checkpoint.state.input }, { checkpoint });
    } catch (error) {
      // Omega refuses a checkpoint that does not fit the workflow, before any step runs.
      if (current?.issueKey) {
        state.attempted[current.issueKey] = {
          nightId: state.nightId,
          outcome: "failed",
          reason: "cannot resume",
          prNumber: current.prNumber ?? null,
        };
        state.totals.failed += 1;
      }
      return { status: "failed", steps: [], output: { error: `cannot resume: ${error.message}` } };
    }
  };

  // Clears the finished run in memory only: the caller saves that together with what comes next.
  const runWorkflow = async (workflow) => {
    const run = state.checkpoint
      ? await resumeWorkflow(workflow)
      : await runner.run(workflow, { input: { nightId: state.nightId } });
    const issue = state.current?.issueKey;
    finishedStep = null;
    state.current = null;
    state.checkpoint = null;
    state.faultsInARow = run.status === "succeeded" ? 0 : state.faultsInARow + 1;
    if (run.status !== "succeeded") {
      const failed = run.steps.find((step) => step.status === "failed");
      const error = failed?.error ?? run.output?.error ?? run.status;
      log({ event: "fault", workflow: workflow.id, step: failed?.nodeId, issue, error });
    }
    return run;
  };

  if (state.log.seq === 0) log({ event: "start", night: state.nightId, dry_run: dryRun });
  else log({ event: "resume", message: describeResume(state) });

  const workflow = fixWorkflow(steps, { dryRun });
  while (!state.stopReason) {
    // An unfinished fix is completed even if a limit has been reached since.
    let reason = state.checkpoint
      ? null
      : stopReason({ state, limits: config.limits, stopPath, faultsInARow: state.faultsInARow, now: now() });
    if (!reason) {
      const run = await runWorkflow(workflow);
      const picked = run.steps.find((step) => step.nodeId === "pick_issue")?.output?.content?.status;
      if (run.status === "succeeded" && picked !== "ok") {
        reason = picked === "none" ? "no issues left" : `pick_issue ${picked}`;
      }
    }
    if (reason) {
      state.stopReason = reason;
      log({ event: "stop", reason });
    } else {
      saveState(statePath, state);
    }
  }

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
