import { appendFileSync, existsSync, mkdirSync, readFileSync, truncateSync } from "node:fs";
import { dirname, join } from "node:path";
import { saveState } from "./state.js";

export const logFile = (root, nightId, dryRun) => join(root, "runs", `${dryRun ? "dry-run" : "night-shift"}-${nightId}.log`);

function formatValue(value, secrets) {
  let text = String(value);
  for (const secret of secrets) text = text.replaceAll(secret, "[removed]");
  return /^[^\s"=\\]+$/.test(text) ? text : JSON.stringify(text);
}

/** One line: timestamp, then key=value pairs. Undefined and null fields are left out. */
export function formatLine(timestamp, fields, secrets = []) {
  const pairs = Object.entries(fields)
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([key, value]) => `${key}=${formatValue(value, secrets)}`);
  return [timestamp, ...pairs].join(" ");
}

/** Reads a line back as `{ time, ...fields }`, all strings. Returns null for a line this log did not write. */
export function parseLine(line) {
  const [time] = line.split(" ", 1);
  const rest = line.slice(time.length);
  if (Number.isNaN(Date.parse(time)) || !/^(?: \w+=(?:"(?:[^"\\]|\\.)*"|[^\s"=\\]+))+$/.test(rest)) return null;
  const entry = { time };
  try {
    for (const [, key, value] of rest.matchAll(/ (\w+)=("(?:[^"\\]|\\.)*"|[^\s"=\\]+)/g)) {
      entry[key] = value.startsWith('"') ? JSON.parse(value) : value;
    }
  } catch {
    return null;
  }
  return entry;
}

/**
 * Appends the last line recorded in state if a crash kept it out of the log, replacing a
 * half-written one. Lines are saved in state before they are appended, so only the last can be lost.
 */
export function repairLog(logPath, { lastLine }) {
  const text = existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
  if (!lastLine || text.endsWith(`${lastLine}\n`)) return;
  const complete = text.slice(0, text.lastIndexOf("\n") + 1);
  if (complete !== text) truncateSync(logPath, Buffer.byteLength(complete));
  mkdirSync(dirname(logPath), { recursive: true });
  appendFileSync(logPath, `${lastLine}\n`);
}

/**
 * Saves the line and its number in state first, then appends it, so a restart can repair the log.
 * The save covers the whole state: other changes made just before a line are stored with it.
 */
export function createLogger({ logPath, statePath, state, secrets = [], now = () => new Date() }) {
  mkdirSync(dirname(logPath), { recursive: true });
  return (fields) => {
    const seq = state.log.seq + 1;
    const line = formatLine(now().toISOString(), { seq, ...fields }, secrets);
    state.log = { seq, lastLine: line };
    saveState(statePath, state);
    appendFileSync(logPath, `${line}\n`);
    return line;
  };
}
