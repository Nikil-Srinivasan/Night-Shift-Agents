import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const EMPTY_TOTALS = { fixesStarted: 0, merged: 0, closed: 0, failed: 0, open: 0, spentUsd: 0 };

export function createState({ nightId, startedAt, deadlineAt, attempted = {} }) {
  return {
    schemaVersion: 1,
    nightId,
    status: "running",
    startedAt,
    deadlineAt,
    reportDate: null,
    stopReason: null,
    nextFixAt: null, // The earliest start of the next fix, when fixes are spread over the night.
    totals: { ...EMPTY_TOTALS },
    faultsInARow: 0,
    baselineTested: false, // Whether the target's tests passed this night without any change.
    attempted,
    current: null,
    checkpoint: null,
    paused: null, // The `current` and `checkpoint` of a fix that the STOP file interrupted.
    log: { seq: 0, lastLine: null },
  };
}

/**
 * Writes a temporary file, flushes it to disk and renames it, so a crash mid-write leaves the
 * previous version intact.
 */
export function saveState(path, state) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.tmp`, `${JSON.stringify(state, null, 2)}\n`, { flush: true });
  renameSync(`${path}.tmp`, path);
}

/** Returns null when there is no state yet. Throws on a damaged file; it never starts over silently. */
export function loadState(path) {
  if (!existsSync(path)) return null;
  let state;
  try {
    state = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`Cannot read ${path}`, { cause: error });
  }
  if (state?.schemaVersion !== 1) throw new Error(`${path} has an unsupported schemaVersion`);
  // A state file written by an earlier build has no counter for an outcome it could not have had.
  state.totals = { ...EMPTY_TOTALS, ...state.totals };
  return state;
}

/**
 * The step a resume from this checkpoint runs first. When that is an agent's workflow that already began,
 * it is the step inside it: Omega keeps the agent's own checkpoint in the fix workflow's checkpoint, under
 * `inFlightChildRuns` while the agent runs, and in its step's `childRuns` once the agent paused.
 */
export function pendingStep(checkpoint) {
  const next = checkpoint.nextNodeIds[0];
  const { inFlightChildRuns, steps = [] } = checkpoint.state ?? {};
  const child =
    inFlightChildRuns?.[next]?.childRuns?.[0]?.checkpoint ?? steps.findLast((step) => step?.nodeId === next)?.childRuns?.[0]?.checkpoint;
  return child ? pendingStep(child) : (next ?? "final");
}

/** Says where an unfinished night continues, for the log. */
export function describeResume({ checkpoint, current, stopReason }) {
  if (!checkpoint) return stopReason ? "resumed at step check_main_gate" : "resumed between fixes";
  const step = pendingStep(checkpoint);
  const issue = current?.issueKey ? ` of issue ${current.issueKey}` : "";
  return `resumed at step ${step}${issue}`;
}

function isRunning(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

/**
 * Stops a second process from resuming a night that is still running. A lock left by a dead process
 * is replaced. Returns a function that releases the lock.
 */
export function takeLock(path) {
  mkdirSync(dirname(path), { recursive: true });
  const write = () => writeFileSync(path, String(process.pid), { flag: "wx" });
  try {
    write();
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const owner = Number(readFileSync(path, "utf8"));
    // Our own id can only come from an earlier process whose id was reused, as in a container.
    if (owner !== process.pid && isRunning(owner)) {
      throw new Error(`Another night is running (process ${owner}, ${path})`, { cause: error });
    }
    rmSync(path, { force: true });
    write();
  }
  return () => rmSync(path, { force: true });
}
