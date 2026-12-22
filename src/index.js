import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { createFixerSteps } from "./agents/fixer.js";
import { createGatekeeperSteps } from "./agents/gatekeeper.js";
import { createReporterSteps } from "./agents/reporter.js";
import { createReviewerSteps } from "./agents/reviewer.js";
import { createScoutSteps, formatPicks } from "./agents/scout.js";
import { createTesterSteps } from "./agents/tester.js";
import { loadConfig } from "./config.js";
import { createHandoffs } from "./core/handoff.js";
import { createLogger, logFile, repairLog } from "./core/log.js";
import { openMemory } from "./core/memory.js";
import { checkSetup } from "./core/preflight.js";
import { stopReason, stopRequested } from "./core/safety.js";
import { createState, describeResume, loadState, pendingStep, saveState, takeLock } from "./core/state.js";
import { createRunner, crewStepIds, fixWorkflow, handoffSteps, reportWorkflow } from "./core/workflow.js";
import { createSonarClient } from "./tools/sonar.js";

const WAIT_POLL_MS = 5000; // How soon a wait between fixes notices the STOP file.

export const createCrew = ({ config, state, save, root, dryRun, memory }) => ({
  scout: createScoutSteps({ sonar: createSonarClient(config.sonar), state, dryRun, memory }),
  fixer: createFixerSteps({ config, state, save, root }),
  tester: createTesterSteps({ config, state, root }),
  gatekeeper: createGatekeeperSteps({ config, state, root, dryRun, memory }),
  reviewer: createReviewerSteps({ config, state, save, root, dryRun }),
  reporter: createReporterSteps({ config, state, root, dryRun }),
});

const pad = (number) => String(number).padStart(2, "0");
const localDate = (date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;

/**
 * Returns the unfinished night if there is one, else a new night. A dry run always starts fresh: it
 * only reads which issues the real nights have tried, or are in the middle of.
 */
function openState({ nightPath, stopPath, logPathOf, dryRun, limits, startedAt }) {
  const previous = loadState(nightPath);
  const paused = previous?.status === "paused";
  const unfinished = paused || previous?.status === "running";
  const attempted = { ...previous?.attempted };
  if (dryRun) {
    const issueKey = unfinished && (previous.paused?.current ?? previous.current)?.issueKey;
    if (issueKey) attempted[issueKey] = { nightId: previous.nightId, outcome: "unfinished" };
  } else {
    const fixWaiting = paused || (unfinished && previous.checkpoint && !previous.stopReason);
    if (fixWaiting && stopRequested(stopPath)) {
      throw new Error("A fix is unfinished and the STOP file is present. Delete STOP to resume it");
    }
    if (previous) repairLog(logPathOf(previous.nightId), previous.log);
    if (paused) Object.assign(previous, previous.paused, { paused: null, status: "running", stopReason: null });
    if (unfinished) return previous;
  }
  return createState({
    nightId: localDate(startedAt),
    startedAt: startedAt.toISOString(),
    deadlineAt: new Date(startedAt.getTime() + limits.maxNightHours * 3_600_000).toISOString(),
    attempted,
  });
}

/** Why the night ends after this run of the fix workflow, or null when it goes on. */
function stopReasonAfter(run, state) {
  if (state.paused) return "STOP file";
  // Scout's workflow returns its handoff, which carries what `pick_issue` found.
  const picked = run.steps.find((step) => step.nodeId === "scout")?.output?.status;
  if (run.status !== "succeeded" || picked === "ok") return null;
  return { none: "no issues left", listed: "dry run" }[picked] ?? `pick_issue ${picked}`;
}

/** A paused fix must be found again by the next run, even if the report failed. */
function finalStatus(report, state) {
  if (state.paused) return "paused";
  return report.status === "succeeded" ? "finished" : "failed";
}

/** The step that failed, looked for inside the agents' workflows too, where the crew's steps run. */
function failedStep(steps = []) {
  const failed = steps.find((step) => step.status === "failed");
  if (!failed?.childRuns) return failed;
  return failedStep(failed.childRuns.flatMap((child) => child.steps ?? [])) ?? failed;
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

/** `now` and `sleep` are replaced in tests. */
async function runLockedNight({
  config,
  dryRun,
  root,
  crew: givenCrew,
  print = console.log,
  now = () => new Date(),
  sleep = delay,
}) {
  const nightPath = join(root, "state", "progress.json");
  const statePath = dryRun ? join(root, "state", "dry-run-progress.json") : nightPath;
  const stopPath = join(root, "STOP");
  const logPathOf = (nightId) => logFile(root, nightId, dryRun);
  const state = openState({ nightPath, stopPath, logPathOf, dryRun, limits: config.limits, startedAt: now() });
  const logPath = logPathOf(state.nightId);
  const writeLine = createLogger({ logPath, statePath, state, secrets: config.secrets, now });
  const log = (fields) => print(writeLine(fields));

  const save = () => saveState(statePath, state);
  const memory = openMemory(root);
  const crewOptions = { config, state, save, root, dryRun, memory };
  const crew = typeof givenCrew === "function" ? givenCrew(crewOptions) : (givenCrew ?? createCrew(crewOptions));
  const steps = Object.values(crew).flat();
  const agentOf = new Map(Object.entries(crew).flatMap(([agent, owned]) => owned.map((step) => [step.name, agent])));
  const handoffs = createHandoffs(state);

  // STOP pauses the fix before its next crew step, wherever that step is: Omega reads the breakpoints at
  // every checkpoint, in the agents' workflows too, and stops there in a state it can resume.
  let pausing = false;
  const pauseBefore = crewStepIds({ dryRun });
  const breakpoints = () => (pausing ? { before: pauseBefore } : {});

  // A step's result, its checkpoint and its log line are stored in one save. Either the step is
  // finished and logged, or it runs again after a crash. The steps inside the agents' workflows are
  // saved by the fix workflow's own checkpoints, which Omega emits after each of them.
  let finishedStep = null;
  const onEvent = (event) => {
    if (event.kind === "workflow.step.finished" && event.step.kind === "tool") {
      finishedStep = event.step;
    } else if (event.kind === "workflow.checkpointed" && event.checkpoint.phase !== "failed") {
      // A failed checkpoint is not kept: the one before it already resumes at the step that failed.
      state.checkpoint = event.checkpoint;
      if (!finishedStep) return saveState(statePath, state);
      const { nodeId, output, startedAt, endedAt } = finishedStep;
      finishedStep = null;
      if (!agentOf.has(nodeId)) {
        // A handoff step. The receiving one says who handed what to whom.
        const { from, to, issue } = output.content;
        if (nodeId === "receive") log({ event: "handoff", from, to, issue });
        else saveState(statePath, state);
        return;
      }
      // `log` holds the step's extra log fields, and `picks` is what a dry run lists.
      const { status, log: details, picks, ...result } = output.content;
      state.current = { ...state.current, ...result, lastStep: nodeId };
      if (nodeId === "pick_issue" && status === "ok") state.totals.fixesStarted += 1;
      log({
        agent: agentOf.get(nodeId),
        step: nodeId,
        issue: state.current.issueKey,
        status,
        ...details,
        ms: Date.parse(endedAt) - Date.parse(startedAt),
      });
      if (picks) print([`Next ${picks.length} to pick:`, ...formatPicks(picks)].join("\n"));
      // After the fix's last step no crew step follows, so the run ends instead of pausing.
      if (state.current.issueKey && stopRequested(stopPath)) pausing = true;
    }
  };
  const runner = createRunner([...steps, ...handoffSteps(handoffs)], onEvent, { memory, breakpoints });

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
    pausing = false;
    const run = state.checkpoint ? await resumeWorkflow(workflow) : await runner.run(workflow, { input: { nightId: state.nightId } });
    const { current, checkpoint } = state;
    const issue = current?.issueKey;
    finishedStep = null;
    state.current = null;
    state.checkpoint = null;
    if (run.status === "waiting" && pausing) {
      state.paused = { current, checkpoint };
      return run;
    }
    state.faultsInARow = run.status === "succeeded" ? 0 : state.faultsInARow + 1;
    if (run.status !== "succeeded") {
      const failed = failedStep(run.steps);
      const error = failed?.error ?? run.output?.error ?? run.status;
      log({ event: "fault", workflow: workflow.id, step: failed?.nodeId, issue, error });
    }
    return run;
  };

  /**
   * Waits until the next fix may start, at a time kept in the state so a restart does not change it.
   * Returns why the night ends instead, or null when a fix may start.
   */
  const waitForNextFix = async () => {
    const intervalMs = config.limits.minutesBetweenFixes * 60_000;
    if (state.nextFixAt) {
      const startAt = Date.parse(state.nextFixAt);
      if (startAt >= Date.parse(state.deadlineAt)) return "night length";
      if (now().getTime() < startAt) log({ event: "wait", until: state.nextFixAt });
      for (let left = startAt - now().getTime(); left > 0; left = startAt - now().getTime()) {
        if (stopRequested(stopPath)) return "STOP file";
        await sleep(Math.min(WAIT_POLL_MS, left));
      }
    }
    state.nextFixAt = intervalMs > 0 ? new Date(now().getTime() + intervalMs).toISOString() : null;
    return null;
  };

  // The report is built from the log alone, so the log names the SonarQube project and a local model.
  const runFields = { project: config.sonar?.projectKey, sonar: config.sonar?.region, model: config.tirionLocal ? "local" : undefined };
  if (state.log.seq === 0) log({ event: "start", night: state.nightId, dry_run: dryRun, ...runFields });
  else log({ event: "resume", message: describeResume(state), ...runFields });

  const workflow = fixWorkflow(crew, handoffs, { dryRun, maxReviewRounds: config.limits.maxReviewRounds });
  while (!state.stopReason) {
    // An unfinished fix is completed even if a limit has been reached since. Only STOP pauses it.
    let reason = null;
    if (!state.checkpoint) {
      reason = stopReason({ state, limits: config.limits, stopPath, faultsInARow: state.faultsInARow, now: now() });
      reason ??= await waitForNextFix();
    }
    reason ??= stopReasonAfter(await runWorkflow(workflow), state);
    if (reason) {
      state.stopReason = reason;
      const { current, checkpoint } = state.paused ?? {};
      log({ event: "stop", reason, issue: current?.issueKey, paused_before: checkpoint && pendingStep(checkpoint) });
    } else {
      saveState(statePath, state);
    }
  }

  const report = await runWorkflow(reportWorkflow(steps, { dryRun }));
  state.status = finalStatus(report, state);
  log({ event: "finish", status: state.status, fixes: state.totals.fixesStarted, spent_usd: state.totals.spentUsd });
  return state;
}

const FLAGS = { "dry-run": { type: "boolean", default: false }, check: { type: "boolean", default: false } };

/** Returns the process exit code. `preflight` is replaced in tests. */
export async function main(
  args,
  { root = process.cwd(), print = console.log, printError = console.error, preflight = checkSetup } = {},
) {
  try {
    const { values } = parseArgs({ args, options: FLAGS });
    const config = loadConfig(join(root, ".env"));
    const dryRun = values["dry-run"] && !values.check;
    if (config.missing.length > 0) printError(`Not set in .env: ${config.missing.join(", ")}`);
    if (config.missing.some((name) => name.startsWith("SONAR_"))) {
      printError("Scout cannot read issues until every SONAR_ setting is filled in.");
      return 1;
    }
    if (!dryRun && config.missing.length > 0) {
      printError("A real night needs every one of these settings. --dry-run needs only the SONAR_ ones.");
      return 1;
    }
    if (!dryRun) {
      const results = await preflight({ config, root });
      for (const { name, problem } of results) (problem ? printError : print)(`${name}: ${problem ?? "ok"}`);
      const ready = results.every(({ problem }) => !problem);
      if (values.check || !ready) return ready ? 0 : 1;
    }
    const state = await runNight({ config, dryRun, root, print });
    // A fault left over here is the report's: writing the report resets the count.
    return state.faultsInARow === 0 && state.stopReason !== "repeated faults" ? 0 : 1;
  } catch (error) {
    printError(error.message);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
