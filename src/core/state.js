import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export function createState({ nightId, startedAt, deadlineAt, attempted = {} }) {
  return {
    schemaVersion: 1,
    nightId,
    status: "running",
    startedAt,
    deadlineAt,
    reportDate: null,
    stopReason: null,
    totals: { fixesStarted: 0, merged: 0, closed: 0, failed: 0, spentUsd: 0 },
    attempted,
    current: null,
    checkpoint: null,
    log: { seq: 0, lastLine: null },
  };
}

/** Writes a temporary file and renames it, so a crash mid-write leaves the previous version intact. */
export function saveState(path, state) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.tmp`, `${JSON.stringify(state, null, 2)}\n`);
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
  return state;
}
