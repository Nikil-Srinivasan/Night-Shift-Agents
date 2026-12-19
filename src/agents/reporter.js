import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { logFile, parseLine } from "../core/log.js";
import { defineStep } from "../core/step.js";
import { requestJson } from "../tools/http.js";
import { oneLine } from "./fixer.js";

const DISCORD_LIMIT = 2000;
const MISSING = "not recorded";

/** Log values can contain anything, so they go in a code span, where Markdown has no effect. */
function code(value) {
  const text = oneLine(value ?? "");
  if (!text) return MISSING;
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  const pad = longest ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}

/** The log lines a report line is based on, as line numbers in the log file. */
function refs(...entries) {
  const numbers = [...new Set(entries.filter(Boolean).map(({ at }) => at))].sort((a, b) => a - b);
  return numbers.length > 0 ? ` [${numbers.join(", ")}]` : "";
}

function addEvent(night, entry, fix) {
  if (entry.event === "resume") night.restarts.push(entry);
  if (entry.event === "stop") {
    night.stop = entry;
    if (fix) fix.stopped = entry;
  }
  if (entry.event === "fault") {
    night.faults.push(entry);
    if (fix) fix.fault = entry;
  }
}

function addStep(night, entry, fix) {
  if (entry.step === "check_main_gate") night.main = entry;
  else if (entry.step === "pick_issue" && entry.status === "ok") night.fixes.push({ pick: entry });
  else if (fix) fix[entry.step] = entry;
}

/** Sorts the log into what the report needs. A fix holds its log entries by step name. */
function readNight(text) {
  const night = { entries: [], unreadable: [], fixes: [], restarts: [], faults: [], stop: null, main: null };
  for (const [index, line] of text.split("\n").entries()) {
    if (!line) continue;
    const entry = parseLine(line);
    if (entry) night.entries.push({ ...entry, at: index + 1 });
    else night.unreadable.push({ at: index + 1 });
  }
  const fixOf = (issue) => night.fixes.findLast(({ pick }) => pick.issue === issue);
  for (const entry of night.entries) {
    const fix = entry.issue && fixOf(entry.issue);
    if (entry.event) addEvent(night, entry, fix);
    else if (entry.step) addStep(night, entry, fix);
  }
  return night;
}

/** Whether the STOP file interrupted this fix and nothing has ended it since. */
const isPaused = (fix) => Boolean(fix.stopped && !fix.record_outcome && !fix.fault);

/** Adds up the time between log lines, without the gaps between a crash and its restart. */
function hoursWorked(entries) {
  if (entries.length === 0) return MISSING;
  const sessions = [];
  for (const entry of entries) {
    if (sessions.length === 0 || entry.event === "start" || entry.event === "resume") sessions.push({ first: entry });
    sessions.at(-1).last = entry;
  }
  const ms = sessions.reduce((sum, { first, last }) => sum + Date.parse(last.time) - Date.parse(first.time), 0);
  const minutes = Math.floor(ms / 60_000);
  const gaps = sessions.length > 1 ? ", without the gaps before restarts" : "";
  const waits = entries.filter(({ event }) => event === "wait");
  const waiting = waits.length > 0 ? ", including planned waits between fixes" : "";
  const [first, last] = [entries[0], entries.at(-1)];
  const total = `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  return `${total}, from ${first.time} to ${last.time}${waiting}${gaps}${refs(first, ...waits, last)}`;
}

/** Each run counts its own spending, and one log holds every run started on the same date. */
function spend(entries) {
  const runs = [];
  for (const entry of entries) {
    if (entry.event === "start") runs.push(null);
    if (entry.spent_usd) runs[Math.max(0, runs.length - 1)] = entry;
  }
  const recorded = runs.filter(Boolean);
  if (recorded.length === 0) return MISSING;
  return `$${recorded.reduce((sum, entry) => sum + Number(entry.spent_usd), 0).toFixed(2)}${refs(...recorded)}`;
}

function mainGate(main) {
  if (!main?.main_gate) {
    const reason = main?.reason ? `, ${code(main.reason)}` : "";
    return `${MISSING}${reason}${refs(main)}`;
  }
  const failing = main.failed_conditions ? `, failing ${code(main.failed_conditions)}` : "";
  return `${code(main.main_gate)} at commit ${code(main.main_sha)}${failing}${refs(main)}`;
}

function pullLink({ open_pr: opened }) {
  if (!opened?.url) return "no PR recorded";
  return /^https:\/\/[^\s()<>]+$/.test(opened.url) ? `[PR #${opened.pr}](${opened.url})` : code(opened.url);
}

function describeFix({ pick }) {
  const place = pick.file && pick.line ? `${pick.file}:${pick.line}` : pick.file;
  return `${code(pick.issue)} (${code(pick.rule)}) in ${code(place)}`;
}

function mergedLine(fix) {
  const { pick, open_pr: opened, confirm_on_main: confirmed, record_outcome: recorded } = fix;
  const note = recorded.reason ? `, although ${code(recorded.reason)}` : "";
  const onMain = `issue on main: ${code(confirmed?.issue_status)}`;
  return `${describeFix(fix)}: ${pullLink(fix)}, ${onMain}${note}${refs(pick, opened, confirmed, recorded)}`;
}

function gaveUpReason({ fault, record_outcome: recorded }) {
  if (recorded) return code(recorded.reason);
  return fault ? `error in ${code(fault.step)}: ${code(fault.error)}` : "no outcome recorded";
}

function gaveUpLine(fix) {
  const { pick, open_pr: opened, fault, record_outcome: recorded } = fix;
  return `${describeFix(fix)}: ${gaveUpReason(fix)}, ${pullLink(fix)}${refs(pick, opened, fault, recorded)}`;
}

function pausedLine(fix) {
  const { pick, open_pr: opened, stopped } = fix;
  return `${describeFix(fix)}: paused before ${code(stopped.paused_before)}, ${pullLink(fix)}${refs(pick, opened, stopped)}`;
}

function needsHuman({ fixes, faults, main, unreadable }) {
  const lines = [];
  if (main?.main_gate !== "OK") lines.push(`Check the gate on main: ${mainGate(main)}`);

  // An issue picked again after an error counts by its last try.
  const latest = fixes.filter((fix) => fix === fixes.findLast(({ pick }) => pick.issue === fix.pick.issue));
  const abandoned = [];
  for (const fix of latest) {
    const { pick, open_pr: opened, confirm_on_main: confirmed, record_outcome: recorded } = fix;
    if (isPaused(fix)) {
      lines.push(`Delete the STOP file and run again to finish ${code(pick.issue)}${refs(fix.stopped)}`);
    } else if (recorded?.outcome !== "merged") {
      abandoned.push(fix);
      if (!recorded && opened?.url) lines.push(`Check ${pullLink(fix)}: the log does not show it merged or closed${refs(opened)}`);
    } else if (recorded.reason) {
      lines.push(`Review ${pullLink(fix)}: merged, although ${code(recorded.reason)}${refs(recorded)}`);
    } else if (confirmed?.issue_status !== "fixed") {
      lines.push(`Check issue ${code(pick.issue)}: merged, but on main it is ${code(confirmed?.issue_status)}${refs(recorded, confirmed)}`);
    }
  }
  if (abandoned.length > 0) {
    const keys = abandoned.map(({ pick }) => code(pick.issue)).join(", ");
    lines.push(`Decide what to do with the issues not fixed: ${keys}${refs(...abandoned.map(({ pick }) => pick))}`);
  }

  const errors = Map.groupBy(faults, ({ step, error }) => `error in ${code(step)}: ${code(error)}`);
  for (const [text, entries] of errors) lines.push(`Look into this ${text}${refs(...entries)}`);
  if (unreadable.length > 0) lines.push(`Look at log lines that could not be read${refs(...unreadable)}`);
  return lines;
}

function section(title, lines) {
  return ["", `## ${title}`, "", ...(lines.length > 0 ? lines.map((line) => `- ${line}`) : ["None in the log."])];
}

/** Builds the report from the text of one log. It uses nothing else, so it cannot say more than the log does. */
export function renderReport(text, { title, logName }) {
  const night = readNight(text);
  const merged = night.fixes.filter((fix) => fix.record_outcome?.outcome === "merged");
  const paused = night.fixes.filter(isPaused);
  const gaveUp = night.fixes.filter((fix) => !merged.includes(fix) && !paused.includes(fix));
  return [
    `# ${title}`,
    "",
    `Everything here comes from ${code(logName)}. Numbers in brackets are line numbers in that file.`,
    "",
    `- Hours worked: ${hoursWorked(night.entries)}`,
    `- Stopped because: ${code(night.stop?.reason)}${refs(night.stop)}`,
    `- Estimated spend: ${spend(night.entries)}`,
    `- SonarQube gate on main: ${mainGate(night.main)}`,
    ...section(`Fixed and merged (${merged.length})`, merged.map(mergedLine)),
    ...section(`Tried and gave up (${gaveUp.length})`, gaveUp.map(gaveUpLine)),
    ...(paused.length > 0 ? section(`Paused (${paused.length})`, paused.map(pausedLine)) : []),
    ...section(
      `Restarts (${night.restarts.length})`,
      night.restarts.map((entry) => `${entry.time}: ${code(entry.message)}${refs(entry)}`),
    ),
    ...section("Needs a human", needsHuman(night)),
    "",
  ].join("\n");
}

/** Cuts a report at a line end to fit in one Discord message. */
export function fitDiscord(report, path) {
  if (report.length <= DISCORD_LIMIT) return report;
  const note = `\n(Cut short. The full report is in ${path})`;
  const head = report.slice(0, DISCORD_LIMIT - note.length + 1);
  return head.slice(0, head.lastIndexOf("\n")) + note;
}

/** `sleep` is replaced in tests. */
export function createReporterSteps({ config, state, root, dryRun, sleep }) {
  // Named after the night, like its log, so a restart after midnight rewrites the same file.
  const reportPath = () => `reports/${dryRun ? "dry-run" : "morning"}-${state.nightId}.md`;

  function writeReport() {
    const path = reportPath();
    const source = logFile(root, state.nightId, dryRun);
    const title = `${dryRun ? "Dry run" : "Morning report: night"} of ${state.nightId}`;
    const report = renderReport(readFileSync(source, "utf8"), { title, logName: `runs/${basename(source)}` });
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), report);
    state.reportDate = state.nightId;
    return { status: "ok", log: { path } };
  }

  /** Optional, so a failure is logged and the night still finishes. */
  async function postReport() {
    if (!config.discordWebhookUrl) return { status: "skipped" };
    const path = reportPath();
    const content = fitDiscord(readFileSync(join(root, path), "utf8"), path);
    try {
      // With `wait`, Discord answers only once the message is stored.
      await requestJson(`${config.discordWebhookUrl}?wait=true`, {
        name: "Discord webhook",
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content, allowed_mentions: { parse: [] } }),
        sleep,
      });
      return { status: "ok" };
    } catch (error) {
      return { status: "failed", log: { reason: error.message } };
    }
  }

  return [
    defineStep({ name: "write_report", description: "Write the morning report from the night's log.", execute: writeReport }),
    defineStep({ name: "post_report", description: "Post the report to Discord, if a webhook is set.", execute: postReport }),
  ];
}
