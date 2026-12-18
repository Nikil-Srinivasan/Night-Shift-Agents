import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { saveState } from "./state.js";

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

/** Saves the line and its number in state first, then appends it, so a restart can repair the log. */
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
