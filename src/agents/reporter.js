import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { logFile, parseLine } from "../core/log.js";
import { defineStep } from "../core/step.js";
import { requestJson } from "../tools/http.js";
import { oneLine } from "./fixer.js";

const DISCORD_LIMIT = 2000;
const MISSING = "not recorded";
const MAX_CHANGE_LINES = 10;
/** Where a person opens an issue, by the SonarQube Cloud region the log names. */
const SONAR_HOSTS = { eu: "https://sonarcloud.io", us: "https://sonarqube.us" };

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

/** The same line numbers without the brackets, for a table cell. */
const lineNumbers = (...entries) => refs(...entries).trim().slice(1, -1);
const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
const sum = (items, value) => items.reduce((total, item) => total + value(item), 0);
const lowerFirst = (text) => `${text[0].toLowerCase()}${text.slice(1)}`;
const isRunStart = (entry) => entry.event === "start" || entry.event === "resume";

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
  else if (entry.step === "pick_issue" && entry.status === "ok") night.fixes.push({ pick: entry, run: night.runs.at(-1), steps: [entry] });
  else if (fix) {
    fix[entry.step] = entry;
    fix.steps.push(entry);
  }
}

/** Sorts the log into what the report needs. A fix holds its log entries by step name, and in `steps`. */
function readNight(text) {
  const night = { entries: [], unreadable: [], fixes: [], runs: [], restarts: [], faults: [], stop: null, main: null };
  for (const [index, line] of text.split("\n").entries()) {
    if (!line) continue;
    const entry = parseLine(line);
    if (entry) night.entries.push({ ...entry, at: index + 1 });
    else night.unreadable.push({ at: index + 1 });
  }
  const fixOf = (issue) => night.fixes.findLast(({ pick }) => pick.issue === issue);
  for (const entry of night.entries) {
    // Every run started on the same date writes to the same log. Each `start` begins a new one.
    if (entry.event === "start" || night.runs.length === 0) night.runs.push({ start: entry, entries: [], stop: null });
    night.runs.at(-1).entries.push(entry);
    if (entry.event === "stop") night.runs.at(-1).stop = entry;
    const fix = entry.issue && fixOf(entry.issue);
    if (entry.event) addEvent(night, entry, fix);
    else if (entry.step) addStep(night, entry, fix);
  }
  const marked = night.entries.find((entry) => isRunStart(entry) && entry.project);
  night.project = marked ? { key: marked.project, host: SONAR_HOSTS[marked.sonar] ?? SONAR_HOSTS.eu, entry: marked } : null;
  return night;
}

/** Whether the STOP file interrupted this fix and nothing has ended it since. */
const isPaused = (fix) => Boolean(fix.stopped && !fix.record_outcome && !fix.fault);
const isMerged = (fix) => fix.record_outcome?.outcome === "merged";

const wholeMinutes = (ms) => Math.floor(ms / 60_000) * 60_000;
const duration = (ms) => {
  const minutes = Math.floor(ms / 60_000);
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
};
const shortDuration = (ms) => (ms < 60_000 ? `${Math.max(0, Math.floor(ms / 1000))}s` : duration(ms));

/**
 * The time between log lines, without the gaps between a crash and its restart, and how much of it
 * was planned waiting: a wait lasts from its line to the next one, unless that line is a restart.
 */
function timeOf(entries) {
  const sessions = [];
  let waitingMs = 0;
  for (const [index, entry] of entries.entries()) {
    if (sessions.length === 0 || isRunStart(entry)) sessions.push({ first: entry });
    sessions.at(-1).last = entry;
    const next = entries[index + 1];
    if (entry.event === "wait" && next && !isRunStart(next)) waitingMs += Date.parse(next.time) - Date.parse(entry.time);
  }
  const ms = sum(sessions, ({ first, last }) => Date.parse(last.time) - Date.parse(first.time));
  return { ms: wholeMinutes(ms), waitingMs: wholeMinutes(waitingMs) };
}

/** Each restart with the last line before it: the process died some time after that line. */
function restartGaps(entries, restarts) {
  return restarts.map((resume) => {
    const before = entries[entries.indexOf(resume) - 1];
    return { resume, before, ms: before ? Date.parse(resume.time) - Date.parse(before.time) : 0 };
  });
}

/** Rounded down to whole minutes run by run, so the sums shown add up. */
const hoursWorked = (runs) => sum(runs, (run) => timeOf(run.entries).ms);

/** Hours worked is the sum of the runs' own durations. Waits, gaps between runs and down time are listed apart. */
function timeFacts({ entries, runs, restarts }) {
  if (entries.length === 0) return [`Hours worked: ${MISSING}`];
  const own = runs.map((run) => timeOf(run.entries));
  const ms = sum(own, (run) => run.ms);
  const waitingMs = sum(own, (run) => run.waitingMs);
  const bounds = runs.flatMap((run) => [run.entries[0], run.entries.at(-1)]);
  const lines = [];
  if (runs.length === 1) {
    const down = restarts.length > 0 ? ", without the time down before restarts" : "";
    lines.push(`Hours worked: ${duration(ms)}, from ${entries[0].time} to ${entries.at(-1).time}${down}${refs(...bounds)}`);
  } else {
    const each = own.map((run) => duration(run.ms)).join(" + ");
    lines.push(`Hours worked: ${duration(ms)}, the sum of the ${runs.length} runs' own durations (${each})${refs(...bounds)}`);
  }
  const waits = entries.filter((entry) => entry.event === "wait");
  if (waits.length > 0) {
    lines.push(`Planned waits between fixes: ${duration(waitingMs)} of those hours, so ${duration(ms - waitingMs)} of work${refs(...waits)}`);
  }
  if (runs.length > 1) {
    const gaps = runs.slice(1).map((run, index) => [runs[index].entries.at(-1), run.entries[0]]);
    const gapMs = sum(gaps, ([last, next]) => Date.parse(next.time) - Date.parse(last.time));
    lines.push(`Between runs, not counted: ${duration(gapMs)}${refs(...gaps.flat())}`);
  }
  const downs = restartGaps(entries, restarts);
  if (downs.length > 0) {
    const downMs = sum(downs, (down) => down.ms);
    lines.push(`Down before restarts, not counted: ${shortDuration(downMs)}${refs(...downs.flatMap(({ before, resume }) => [before, resume]))}`);
  }
  return lines;
}

/** One row per run, when one log holds several, so a short test run is not counted as part of the night. */
function runRow(run, fixes) {
  const { ms, waitingMs } = timeOf(run.entries);
  const own = fixes.filter((fix) => fix.run === run);
  const merged = own.filter(isMerged).length;
  const stopped = run.stop ? code(run.stop.reason) : MISSING;
  const sources = [run.start, run.stop, run.entries.at(-1)];
  const waiting = waitingMs > 0 ? ` (${duration(waitingMs)} of it planned waits)` : "";
  return {
    line: `Started ${run.start.time}: ${duration(ms)}${waiting}, ${plural(own.length, "fix attempt")}, ${merged} merged, stopped because ${stopped}${refs(...sources)}`,
    cells: [run.start.time, duration(ms), duration(waitingMs), String(own.length), String(merged), stopped, lineNumbers(...sources)],
  };
}

/** What one run spent: what Tirion reported, without the budget counted for runs that reported no cost. */
function runSpend(run) {
  const local = run.entries.find((entry) => isRunStart(entry) && entry.model === "local");
  const last = run.entries.findLast((entry) => entry.spent_usd !== undefined);
  const unknown = run.entries.filter((entry) => entry.step === "run_tirion" && entry.cost_unknown === "true");
  const counted = sum(
    unknown.filter((entry) => last && entry.at < last.at),
    (entry) => Number(entry.budget_counted_usd ?? 0),
  );
  return { local, last, unknown, usd: last ? Math.max(0, Number(last.spent_usd) - counted) : 0 };
}

/**
 * Only costs Tirion reported are added up. A run on a local model has no API cost, and a Tirion run that
 * reported no cost is named, not counted: the crew counts its full budget against its limits, but that
 * is a limit, not a cost.
 */
function spend({ runs }) {
  const parts = runs.map(runSpend);
  const local = parts.filter((part) => part.local);
  const markers = local.map((part) => part.local);
  const paid = parts.filter((part) => !part.local && (part.last || part.unknown.length > 0));
  if (paid.length === 0) return local.length > 0 ? `local model, no API cost${refs(...markers)}` : MISSING;
  const unknown = paid.flatMap((part) => part.unknown);
  const notes = [];
  if (unknown.length > 0) {
    const they = unknown.length === 1 ? "it is" : "they are";
    notes.push(`${plural(unknown.length, "Tirion run")} reported no cost, so ${they} not counted and the real total is not known`);
  }
  if (local.length > 0) notes.push(`${plural(local.length, "run")} on a local model, no API cost`);
  const usd = sum(paid, (part) => part.usd);
  const sources = [...paid.map((part) => part.last), ...unknown, ...markers];
  return `$${usd.toFixed(2)} as reported by Tirion${notes.map((note) => `; ${note}`).join("")}${refs(...sources)}`;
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
  // Both come from the log, so a link is made only from a plain number and a plain https address.
  const linkable = /^https:\/\/[^\s()<>]+$/.test(opened.url) && /^\d+$/.test(opened.pr);
  return linkable ? `[PR #${opened.pr}](${opened.url})` : code(opened.url);
}

/** The issue's page on SonarQube, from the project key the log names at the start of a run, or null. */
function sonarUrl({ project }, issue) {
  if (!project || !/^[\w.:-]+$/.test(project.key) || !/^[\w-]+$/.test(issue)) return null;
  return `${project.host}/project/issues?id=${project.key}&open=${issue}`;
}

function sonarIssue(night, issue) {
  const url = sonarUrl(night, issue);
  return url ? `[SonarQube issue](${url})` : "no SonarQube link (the log names no project key)";
}

function describeFix({ pick }) {
  const place = pick.file && pick.line ? `${pick.file}:${pick.line}` : pick.file;
  return `${code(pick.issue)} (${code(pick.rule)}) in ${code(place)}`;
}

/** A merged fix, with the lines it changed as the log line of its merge holds them. */
function mergedItem(fix, night) {
  const { pick, open_pr: opened, merge_pr: merge, confirm_on_main: confirmed, record_outcome: recorded } = fix;
  const retry = pick.retry === "true" ? ", on its second try, with the feedback from the first" : "";
  const rounds = recorded?.rounds && Number(recorded.rounds) > 1 ? `, after ${recorded.rounds} review rounds` : "";
  const note = `${retry}${rounds}${recorded.reason ? `, although ${code(recorded.reason)}` : ""}`;
  const change = merge?.change ? merge.change.split("\n").slice(0, MAX_CHANGE_LINES) : [];
  const total = Number(merge?.change_lines) || change.length;
  let shown = ", the change itself is not in this log";
  if (change.length > 0) shown = total > change.length ? `, the first ${change.length} of its ${total} changed lines below` : ", its change below";
  const onMain = `issue on main: ${code(confirmed?.issue_status)}`;
  const sources = refs(pick, opened, merge, confirmed, recorded, night.project?.entry);
  return { line: `${describeFix(fix)}: ${pullLink(fix)}, ${sonarIssue(night, pick.issue)}, ${onMain}${note}${shown}${sources}`, change };
}

/** The changed lines as a fenced block inside the list item. The fence is longer than any run of backticks in them. */
function changeBlock(change) {
  if (change.length === 0) return [];
  const longest = Math.max(0, ...change.flatMap((line) => line.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return [`${fence}diff`, ...change, fence].map((line) => `  ${line}`);
}

function gaveUpReason({ fault, record_outcome: recorded }) {
  if (recorded) return code(recorded.reason);
  return fault ? `error in ${code(fault.step)}: ${code(fault.error)}` : "no outcome recorded";
}

function gaveUpLine(fix) {
  const { pick, open_pr: opened, fault, record_outcome: recorded } = fix;
  return `${describeFix(fix)}: ${gaveUpReason(fix)}, ${pullLink(fix)}${refs(pick, opened, fault, recorded)}`;
}

function retriedLine(fix) {
  const { pick, open_pr: opened, wait_for_gate: gate, record_outcome: recorded } = fix;
  const found = gate?.new_issues ? `, SonarQube found ${gate.new_issues} new issue(s)` : "";
  const sources = refs(pick, opened, gate?.new_issues ? gate : null, recorded);
  return `${describeFix(fix)}: ${gaveUpReason(fix)}${found}, ${pullLink(fix)}; tried again with this feedback${sources}`;
}

function pausedLine(fix) {
  const { pick, open_pr: opened, stopped } = fix;
  return `${describeFix(fix)}: paused before ${code(stopped.paused_before)}, ${pullLink(fix)}${refs(pick, opened, stopped)}`;
}

/** An issue picked again after an error counts by its last try. */
const latestTries = (fixes) => fixes.filter((fix) => fix === fixes.findLast(({ pick }) => pick.issue === fix.pick.issue));

/** A merged fix whose issue SonarQube does not show as fixed on main, in plain words: `[text, short]`. */
function notGone(fix, night) {
  const { pick, merge_pr: merge, confirm_on_main: confirmed, record_outcome: recorded } = fix;
  const status = confirmed?.issue_status;
  const sources = refs(pick, merge, confirmed, recorded, night.project?.entry);
  const issue = code(pick.issue);
  const at = merge?.sha ? ` at the merge commit ${code(merge.sha)}` : " after the merge";
  const url = sonarUrl(night, pick.issue);
  const page = url ? `the [SonarQube issue](${url})` : `issue ${issue} in SonarQube`;
  if (status === "still open") {
    return [
      `Check ${issue}: its fix was merged (${pullLink(fix)}), but SonarQube analysed main${at} and still shows the issue open. ` +
        `So the change did not remove what rule ${code(pick.rule)} flags there. Open ${page}, see what it still points at, ` +
        `and fix it by hand or accept it in SonarQube${sources}`,
      `Check ${issue}: merged, but SonarQube still shows it open on main${sources}`,
    ];
  }
  if (status === "not confirmed") {
    return [
      `Check ${issue} later: its fix was merged (${pullLink(fix)}), but SonarQube had not analysed main${at} by the time ` +
        `the crew stopped checking, so the log cannot say whether the issue is gone. Open ${page} to see${sources}`,
      `Check ${issue}: merged, but not yet confirmed gone on main${sources}`,
    ];
  }
  const text = `Check issue ${issue}: merged, but on main it is ${code(status)}${sources}`;
  return [text, text];
}

/** What a person should look at. Each item has its full text and a short one for the summary. */
function needsHuman(night) {
  const { fixes, faults, main, unreadable } = night;
  const items = [];
  const add = (text, short = text) => items.push({ text, short });
  if (main?.main_gate !== "OK") add(`Check the gate on main: ${mainGate(main)}`);

  const abandoned = [];
  for (const fix of latestTries(fixes)) {
    const { pick, open_pr: opened, confirm_on_main: confirmed, record_outcome: recorded } = fix;
    if (isPaused(fix)) {
      add(`Delete the STOP file and run again to finish ${code(pick.issue)}${refs(fix.stopped)}`);
    } else if (!isMerged(fix)) {
      abandoned.push(fix);
      if (recorded?.outcome === "open") add(`Review ${pullLink(fix)}: the review posted no verdict, so nothing merged${refs(recorded)}`);
      else if (!recorded && opened?.url) add(`Check ${pullLink(fix)}: the log does not show it merged or closed${refs(opened)}`);
    } else if (recorded.reason) {
      add(`Review ${pullLink(fix)}: merged, although ${code(recorded.reason)}${refs(recorded)}`);
    } else if (confirmed?.issue_status !== "fixed") {
      add(...notGone(fix, night));
    }
  }
  if (abandoned.length > 0) {
    const keys = abandoned.map(({ pick }) => code(pick.issue)).join(", ");
    add(`Decide what to do with the issues not fixed: ${keys}${refs(...abandoned.map(({ pick }) => pick))}`);
  }

  const errors = Map.groupBy(faults, ({ step, error }) => `error in ${code(step)}: ${code(error)}`);
  for (const [text, entries] of errors) add(`Look into this ${text}${refs(...entries)}`);
  if (unreadable.length > 0) add(`Look at log lines that could not be read${refs(...unreadable)}`);
  return items;
}

function section(title, lines, empty = "None in the log.") {
  return ["", `## ${title}`, "", ...(lines.length > 0 ? lines.map((line) => `- ${line}`) : [empty])];
}

/** The night from its log, with each fix sorted by how it ended. */
function analyse(text) {
  const night = readNight(text);
  const merged = night.fixes.filter(isMerged);
  const paused = night.fixes.filter(isPaused);
  // A try that ended and was followed by a retry of the same issue led to that retry, not to giving up.
  const retriedLater = (fix) =>
    Boolean(fix.record_outcome) &&
    night.fixes.some(({ pick }) => pick.issue === fix.pick.issue && pick.retry === "true" && pick.at > fix.pick.at);
  const retried = night.fixes.filter((fix) => !merged.includes(fix) && retriedLater(fix));
  const gaveUp = night.fixes.filter((fix) => !merged.includes(fix) && !paused.includes(fix) && !retried.includes(fix));
  return { night, merged, paused, retried, gaveUp };
}

const issueKeys = (fixes) => [...new Set(fixes.map(({ pick }) => pick.issue))];

function shortReason({ fault, record_outcome: recorded }) {
  if (recorded) return code(recorded.reason ?? recorded.outcome);
  return fault ? `an error in ${code(fault.step)}` : "no outcome recorded";
}

/** Merged against tried: every attempt counts, and the issues and retries among them are named apart. */
function attemptsLine({ night, merged }) {
  const { fixes, stop } = night;
  if (fixes.length === 0) return `Merged / tried: 0 / 0. No fix attempts; I stopped because ${code(stop?.reason)}${refs(stop)}`;
  const picks = fixes.map(({ pick }) => pick);
  const retries = picks.filter((pick) => pick.retry === "true").length;
  const again = picks.filter(
    (pick, index) => pick.retry !== "true" && picks.slice(0, index).some(({ issue }) => issue === pick.issue),
  ).length;
  const retried = retries === 1 ? "1 was a retry with feedback" : `${retries} were retries with feedback`;
  const repeated = again > 0 ? `, ${again} ${again === 1 ? "was" : "were"} picked again after an error` : "";
  const outcome =
    merged.length > 0 ? `merged: ${issueKeys(merged).map(code).join(", ")}` : "nothing merged, so the code is exactly as you left it";
  const attempts = `${plural(fixes.length, "fix attempt")} on ${plural(issueKeys(fixes).length, "issue")}`;
  return `Merged / tried: ${merged.length} / ${fixes.length}. ${attempts} (${retried}${repeated}); ${outcome}${refs(...picks, ...merged.map((fix) => fix.record_outcome))}`;
}

function needsLine(needs) {
  if (needs.length === 0) return "Needs a human: nothing. Enjoy the coffee while it is hot.";
  const count = needs.length > 1 ? ` (1 of ${needs.length}, all under Needs a human)` : "";
  return `Needs a human${count}: ${lowerFirst(needs[0].short)}`;
}

/** Plain words for the reasons a fix attempt ends, so attempts that failed alike are counted together. */
const REASONS = [
  [/^gate timeout\b/, "gate timeout: SonarQube never analysed the PR (no human action on the code needed)"],
  [/^quality gate\b/, "SonarQube's quality gate failed on the PR, so it was closed"],
  [/^tests failed\b/, "the project's tests failed with the change, so it was discarded"],
  [/^tests ran out of time\b/, "the project's tests ran out of time with the change"],
  [/^Tirion changed nothing\b/, "Tirion changed nothing"],
  [/^Tirion ran out of time\b/, "Tirion ran out of time"],
  [/^Tirion failed\b/, "Tirion stopped with an error"],
  [/^change too large\b/, "the change was over the size limit, so it was discarded"],
  [/^rejected by the Tester\b/, "rejected by the Tester: the fix changed what the code does, or ran fewer tests, than the base"],
  [/^the Tester could not finish\b/, "the Tester could not finish its checks (a timeout or a broken base, not the fix)"],
];

function failureKind(fix) {
  const { record_outcome: recorded, fault } = fix;
  if (isPaused(fix)) return "paused by the STOP file";
  if (!recorded) return fault ? `an error in ${code(fault.step)}` : "no outcome recorded";
  const reason = recorded.reason ?? recorded.outcome;
  return REASONS.find(([pattern]) => pattern.test(reason))?.[1] ?? code(reason);
}

/** Every attempt that did not merge, grouped by why, largest group first. */
function wentWrong({ night, merged, retried }) {
  const failed = night.fixes.filter((fix) => !merged.includes(fix));
  const rows = [...Map.groupBy(failed, failureKind)].map(([kind, fixes]) => {
    const again = fixes.filter((fix) => retried.includes(fix)).length;
    const sources = fixes.map((fix) => fix.record_outcome ?? fix.fault ?? fix.stopped ?? fix.pick);
    return { count: fixes.length, reason: again > 0 ? `${kind} (${again} then retried with feedback)` : kind, sources };
  });
  const explained = new Set(failed.map(({ fault }) => fault));
  const loose = night.faults.filter((fault) => !explained.has(fault));
  for (const [kind, faults] of Map.groupBy(loose, ({ step }) => `an error in ${code(step)}, outside a failed attempt`)) {
    rows.push({ count: faults.length, reason: kind, sources: faults });
  }
  rows.sort((a, b) => b.count - a.count);
  return rows.map((row) => ({
    line: `${row.count} × ${row.reason}${refs(...row.sources)}`,
    cells: [String(row.count), row.reason, lineNumbers(...row.sources)],
  }));
}

const RESUMED = /^resumed at step (\S+)(?: of issue (\S+))?$/;

/** Each restart: when the process died, what it was doing, when it came back, and whether a step ran twice. */
function crashLines(night) {
  return restartGaps(night.entries, night.restarts).map(({ resume, before, ms }) => {
    const [, step, issue] = RESUMED.exec(resume.message ?? "") ?? [];
    const run = night.runs.find(({ entries }) => entries.includes(resume));
    const fix = issue && night.fixes.findLast(({ pick }) => pick.issue === issue && pick.at < resume.at);
    const steps = fix ? fix.steps : run.entries.filter((entry) => entry.step && !entry.issue);
    const twice = [...Map.groupBy(steps, ({ step: name }) => name)].filter(([, logged]) => logged.length > 1);
    let where = "between fixes";
    if (step) where = `with step ${code(step)}${issue ? ` of ${code(issue)}` : ""} not yet finished`;
    else if (resume.message !== "resumed between fixes") where = `where the log says ${code(resume.message)}`;
    const checked =
      twice.length === 0
        ? `no step${fix ? ` of ${code(issue)}` : ""} is logged twice`
        : twice.map(([name, logged]) => `${code(name)} is logged ${logged.length} times`).join(", ");
    const died = before ? `Died after ${before.time}, its last line before the restart,` : "Died before its first line,";
    return `${died} ${where}; resumed at ${resume.time}, ${shortDuration(ms)} later, and went on from there; ${checked}${refs(before, resume, ...steps)}`;
  });
}

/** What the Tester found for a fix, from its `compare` line. */
function testedLine(fix) {
  const { compare } = fix;
  if (compare?.verdict === "passed") return `Tested by the Tester: passed; ${code(compare.note)}${refs(compare)}`;
  if (compare) return `Tested by the Tester: rejected, ${code(compare.reason)}${refs(compare)}`;
  // No commit reached the Tester when the fix ended before `commit_fix`.
  const reached = fix.commit_fix || fix.open_pr || fix.merge_pr;
  const ended = fix.record_outcome ?? fix.fault;
  if (!reached && ended) return `Tested by the Tester: not tested, the fix ended before it reached the Tester${refs(ended)}`;
  return `Tested by the Tester: ${MISSING}`;
}

function rejectedLine(fix, retried) {
  const { pick, compare } = fix;
  const again = retried.includes(fix) ? "; tried again with this feedback" : "";
  return `${describeFix(fix)}: ${code(compare.reason)}${again}${refs(pick, compare)}`;
}

const withTested = (line) => (fix) => ({ line: line(fix), tested: testedLine(fix) });

/** Everything both reports show, worked out once from the log, so the Markdown and the page say the same. */
function build(text) {
  const groups = analyse(text);
  const { night, merged, paused, retried, gaveUp } = groups;
  const needs = needsHuman(night);
  return {
    groups,
    needs,
    summary: [attemptsLine(groups), `SonarQube gate on main: ${mainGate(night.main)}`, needsLine(needs)],
    failed: night.fixes.length - merged.length,
    wrong: wentWrong(groups),
    crashes: crashLines(night),
    merged: merged.map((fix) => ({ ...mergedItem(fix, night), tested: testedLine(fix) })),
    rejected: night.fixes.filter((fix) => fix.compare && fix.compare.verdict !== "passed").map((fix) => rejectedLine(fix, retried)),
    facts: [...timeFacts(night), `Stopped because: ${code(night.stop?.reason)}${refs(night.stop)}`, `Spend: ${spend(night)}`],
    runs: night.runs.length > 1 ? night.runs.map((run) => runRow(run, night.fixes)) : [],
    retried: retried.map(withTested(retriedLine)),
    gaveUp: gaveUp.map(withTested(gaveUpLine)),
    paused: paused.map(withTested(pausedLine)),
  };
}

const NOTHING_WRONG = "Nothing, as far as the log knows.";
const NO_RESTARTS = "No restarts this run.";

/** Builds the report from the text of one log. It uses nothing else, so it cannot say more than the log does. */
export function renderReport(text, { title, logName }) {
  const report = build(text);
  const { runs, retried, gaveUp, paused } = report;
  // Each fix gets a line with what the Tester found, under it and before its change.
  const nested = ({ line, tested, change = [] }) => [line, `  - ${tested}`, ...changeBlock(change)].join("\n");
  return [
    `# ${title}`,
    "",
    ...report.summary.map((line) => `- ${line}`),
    "",
    `Everything here comes from ${code(logName)}. Numbers in brackets are line numbers in that file.`,
    ...section("Needs a human", report.needs.map(({ text: line }) => line)),
    ...section(`Went wrong (${report.failed})`, report.wrong.map(({ line }) => line), NOTHING_WRONG),
    ...section(`Crashes survived (${report.crashes.length})`, report.crashes, NO_RESTARTS),
    ...section(`Fixed and merged (${report.merged.length})`, report.merged.map(nested)),
    ...section(`Rejected by the Tester (${report.rejected.length})`, report.rejected),
    ...section("The night", report.facts),
    ...(runs.length > 0 ? section(`Runs in this log (${runs.length})`, runs.map(({ line }) => line)) : []),
    ...(retried.length > 0 ? section(`Retried with feedback (${retried.length})`, retried.map(nested)) : []),
    ...section(`Tried and gave up (${gaveUp.length})`, gaveUp.map(nested)),
    ...(paused.length > 0 ? section(`Paused (${paused.length})`, paused.map(nested)) : []),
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

const ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escapeHtml = (value) => String(value).replaceAll(/[&<>"']/g, (char) => ESCAPES[char]);
/** The only links the report makes: `pullLink` and `sonarIssue`. */
const LINK = /\[(PR #\d+|SonarQube issue)\]\((https:\/\/[^\s()<>]+)\)/g;

function linksToHtml(text) {
  let html = "";
  let from = 0;
  for (const match of text.matchAll(LINK)) {
    html += `${escapeHtml(text.slice(from, match.index))}<a href="${escapeHtml(match[2])}">${escapeHtml(match[1])}</a>`;
    from = match.index + match[0].length;
  }
  return html + escapeHtml(text.slice(from));
}

/**
 * The report's own Markdown as HTML: the code spans `code` makes and the links `pullLink` and `sonarIssue`
 * make. All else is escaped text, so a log value, which is always inside a code span, can never become markup.
 */
export function markdownToHtml(markdown) {
  let html = "";
  let rest = markdown;
  for (;;) {
    const tick = rest.indexOf("`");
    if (tick === -1) return html + linksToHtml(rest);
    const fence = /^`+/.exec(rest.slice(tick))[0];
    const end = rest.indexOf(fence, tick + fence.length);
    if (end === -1) return html + linksToHtml(rest);
    let inside = rest.slice(tick + fence.length, end);
    if (fence.length > 1 && inside.startsWith(" ") && inside.endsWith(" ")) inside = inside.slice(1, -1);
    html += `${linksToHtml(rest.slice(0, tick))}<code>${escapeHtml(inside)}</code>`;
    rest = rest.slice(end + fence.length);
  }
}

const KINDS = { work: "Work", wait: "Planned waits", restart: "Down before a restart", off: "Between runs" };

/** The night cut into stretches of work, planned waits, the down time before each restart and the time between runs. */
function timeline(entries) {
  const stretches = [];
  for (const [index, from] of entries.entries()) {
    const to = entries[index + 1];
    if (!to) break;
    let kind = "work";
    if (to.event === "resume") kind = "restart";
    else if (to.event === "start") kind = "off";
    else if (from.event === "wait") kind = "wait";
    const ms = Math.max(0, Date.parse(to.time) - Date.parse(from.time)) || 0;
    const last = stretches.at(-1);
    if (last?.kind === kind) Object.assign(last, { ms: last.ms + ms, to });
    else stretches.push({ kind, ms, from, to });
  }
  return stretches;
}

function timelineHtml(entries) {
  const stretches = timeline(entries);
  const total = stretches.reduce((all, { ms }) => all + ms, 0);
  if (total === 0) return "<p>The log has too few timed lines for a timeline.</p>";
  const labels = stretches.map(({ kind, ms, from, to }) => `${KINDS[kind]}: ${duration(ms)}, log lines ${from.at} to ${to.at}`);
  const bar = stretches.map(({ kind, ms }, index) => `<div class="stretch ${kind}" style="flex-grow:${ms}" title="${escapeHtml(labels[index])}"></div>`);
  const legend = Object.entries(KINDS).flatMap(([kind, name]) => {
    const own = stretches.filter((stretch) => stretch.kind === kind);
    if (own.length === 0) return [];
    const ms = own.reduce((all, stretch) => all + stretch.ms, 0);
    const sources = kind === "work" ? [entries[0], entries.at(-1)] : own.map(({ from, to }) => (kind === "wait" ? from : to));
    return [`<li><span class="key ${kind}" aria-hidden="true"></span>${name}: ${duration(ms)}${refs(...sources)}</li>`];
  });
  const described = escapeHtml(`Timeline of the log, in order: ${labels.join("; ")}`);
  return `<div class="timeline" role="img" aria-label="${described}">${bar.join("")}</div>\n<ul class="legend">${legend.join("")}</ul>`;
}

function outcomeOf(fix, { merged, paused, retried }) {
  if (merged.includes(fix)) return ["merged", "merged"];
  if (paused.includes(fix)) return ["paused", "paused"];
  if (retried.includes(fix)) return ["retried", "tried again"];
  return ["gave-up", "not fixed"];
}

function cardHtml(fix, groups) {
  const { pick, run_tests: tests, wait_for_gate: gate, confirm_on_main: confirmed, record_outcome: recorded, fault } = fix;
  const place = pick.file && pick.line ? `${pick.file}:${pick.line}` : pick.file;
  let retry = "no";
  if (pick.retry === "true") retry = "second try, with the feedback from the first";
  else if (groups.retried.includes(fix)) retry = "failed, so it was tried again with this feedback";
  let tested = MISSING;
  if (tests) tested = tests.status === "ok" ? "passed" : code(tests.reason ?? tests.status);
  const found = gate?.new_issues ? `, ${gate.new_issues} new issue(s)` : "";
  const why = recorded?.reason || fault ? shortReason(fix) : null;
  // What the reviewer said, and how it was posted: only an approving verdict can have merged anything.
  const posted = fix.post_review ?? fix.review_change;
  const rounds = recorded?.rounds ? `, ${recorded.rounds} round(s)` : "";
  const reviewed = posted ? `${code(recorded?.review ?? posted.verdict ?? posted.status)}${rounds}` : MISSING;
  const rows = [
    ["Rule", code(pick.rule)],
    ["File", code(place)],
    ["PR", pullLink(fix)],
    ["Tests", tested],
    ["Gate", gate ? `${code(gate.gate)}${found}` : MISSING],
    ["Review", reviewed],
    ["Retry", retry],
    ["Fixed on main", confirmed ? code(confirmed.issue_status) : MISSING],
    ["Tested by the Tester", testedLine(fix).replace(/^Tested by the Tester: /, "").replace(/ \[[\d, ]+\]$/, "")],
    ...(why ? [["Why", why]] : []),
  ];
  const [kind, label] = outcomeOf(fix, groups);
  const list = rows.map(([name, value]) => `<dt>${name}</dt><dd>${markdownToHtml(value)}</dd>`).join("");
  const sources = lineNumbers(pick, fix.open_pr, tests, gate, confirmed, recorded, fault, fix.stopped);
  return [
    `<article class="card ${kind}">`,
    `<h3>${markdownToHtml(code(pick.issue))} <span class="badge">${label}</span></h3>`,
    `<dl>${list}</dl>`,
    `<p class="refs">Log lines ${sources}</p>`,
    "</article>",
  ].join("\n");
}

// Text colours are at least 4.5:1 against their backgrounds. No fonts or images are loaded.
const STYLE = `
body{font:15px/1.5 system-ui,sans-serif;max-width:60rem;margin:2rem auto;padding:0 1rem;color:#1d232a;background:#fafafa}
h1{font-size:1.5rem}h2{font-size:1.15rem;margin-top:2rem}code{font:13px ui-monospace,monospace;background:#eef0f3;padding:0 .25em;border-radius:3px}
a{color:#1d4ed8}
.summary{background:#fff;border:1px solid #d9dde2;border-radius:8px;padding:.25rem 1.25rem}.summary li{margin:.35rem 0;font-size:1.05rem}
.needs{border:2px solid #c2410c;background:#fff7ed;border-radius:8px;padding:.5rem 1.25rem}.needs h2{margin-top:.5rem;color:#9a3412}
li{margin:.25rem 0}.source,.refs{color:#4b5563;font-size:13px}
table{border-collapse:collapse;width:100%;margin:.5rem 0;background:#fff}caption{text-align:left;color:#4b5563;font-size:13px;padding:.25rem 0}
th,td{border:1px solid #cfd4da;padding:.3rem .55rem;text-align:left;vertical-align:top}th{background:#eef0f3}td.count{text-align:right;font-variant-numeric:tabular-nums}
pre.diff{background:#fff;border:1px solid #d9dde2;border-radius:6px;padding:.5rem .75rem;overflow-x:auto;margin:.4rem 0 .8rem}
pre.diff code{background:none;padding:0;white-space:pre}.del{color:#9f1239;background:#fff1f2;display:block}.add{color:#14532d;background:#f0fdf4;display:block}
.timeline{display:flex;height:28px;border-radius:6px;overflow:hidden;border:1px solid #cfd4da}.stretch{min-width:2px}
.work,.key.work{background:#2563eb}.wait,.key.wait{background:#a3b8d8}.restart,.key.restart{background:#dc2626}.off,.key.off{background:#d1d5db}
.legend{list-style:none;padding:0;display:flex;gap:1.5rem;flex-wrap:wrap}.key{display:inline-block;width:12px;height:12px;border-radius:2px;margin-right:.4rem}
.cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(17rem,1fr));gap:1rem}
.card{background:#fff;border:1px solid #d9dde2;border-left:6px solid #9ca3af;border-radius:8px;padding:.25rem 1rem}
.card.merged{border-left-color:#16a34a}.card.gave-up{border-left-color:#dc2626}.card.retried{border-left-color:#d97706}.card.paused{border-left-color:#6366f1}
.card h3{font-size:1rem}.badge{font-size:12px;font-weight:normal;background:#eef0f3;border-radius:999px;padding:.1rem .5rem}
dl{display:grid;grid-template-columns:auto 1fr;gap:.2rem .75rem;margin:.5rem 0}dt{color:#4b5563}dd{margin:0;overflow-wrap:anywhere}
@media print{body{background:#fff;max-width:none;margin:0;font-size:11pt}.summary,.needs,.card,table,pre.diff{break-inside:avoid}
a{color:#000}a[href]::after{content:" (" attr(href) ")";font-size:9pt;overflow-wrap:anywhere}
.timeline,.key,.del,.add{-webkit-print-color-adjust:exact;print-color-adjust:exact}.cards{display:block}.card{margin:.5rem 0}}
`;

const items = (lines, empty) =>
  lines.length > 0 ? `<ul>${lines.map((line) => `<li>${markdownToHtml(line)}</li>`).join("")}</ul>` : `<p>${escapeHtml(empty)}</p>`;

/** A real table: a caption, column headers, and one row per item. The last column holds the log lines. */
function tableHtml(caption, head, rows, numeric = []) {
  const header = head.map((name) => `<th scope="col">${escapeHtml(name)}</th>`).join("");
  const body = rows.map(
    (cells) => `<tr>${cells.map((cell, index) => `<td${numeric.includes(index) ? ' class="count"' : ""}>${markdownToHtml(cell)}</td>`).join("")}</tr>`,
  );
  return `<table><caption>${escapeHtml(caption)}</caption><thead><tr>${header}</tr></thead><tbody>${body.join("")}</tbody></table>`;
}

function changeHtml(change) {
  if (change.length === 0) return "";
  const kindOf = (line) => ({ "+": "add", "-": "del" })[line[0]] ?? "";
  const lines = change.map((line) => `<span class="${kindOf(line)}">${escapeHtml(line) || " "}</span>`);
  return `<pre class="diff" aria-label="Lines removed (-) and added (+)"><code>${lines.join("")}</code></pre>`;
}

const sectionHtml = (title, body, className) => `<section${className ? ` class="${className}"` : ""}><h2>${title}</h2>${body}</section>`;

/**
 * The report as one page with no scripts and nothing loaded from elsewhere, which its Content Security
 * Policy enforces. It shows what the Markdown report shows, from the same log, and names the same log lines.
 */
export function renderHtml(text, { title, logName }) {
  const report = build(text);
  const { groups, runs } = report;
  const { night } = groups;
  const merged = report.merged.map(
    ({ line, tested, change }) => `<li>${markdownToHtml(line)}<ul><li>${markdownToHtml(tested)}</li></ul>${changeHtml(change)}</li>`,
  );
  const cards = night.fixes.map((fix) => cardHtml(fix, groups));
  const wrong = report.wrong.length > 0 ? tableHtml("Fix attempts that did not merge, by reason", ["Attempts", "Reason", "Log lines"], report.wrong.map(({ cells }) => cells), [0]) : `<p>${NOTHING_WRONG}</p>`;
  const runHead = ["Started", "Duration", "Planned waits", "Fix attempts", "Merged", "Stopped because", "Log lines"];
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'\">",
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(title)}</title>`,
    `<style>${STYLE}</style>`,
    "</head>",
    "<body>",
    "<main>",
    `<h1>${escapeHtml(title)}</h1>`,
    sectionHtml("Summary", items(report.summary), "summary"),
    `<p class="source">Everything here comes from ${markdownToHtml(code(logName))}. Numbers in brackets are line numbers in that file.</p>`,
    sectionHtml("Needs a human", items(report.needs.map(({ text: line }) => line), "Nothing. Enjoy the coffee while it is hot."), "needs"),
    sectionHtml(`Went wrong (${report.failed})`, wrong),
    sectionHtml(`Crashes survived (${report.crashes.length})`, items(report.crashes, NO_RESTARTS)),
    sectionHtml(`Fixed and merged (${merged.length})`, merged.length > 0 ? `<ul class="merged">${merged.join("")}</ul>` : "<p>None in the log.</p>"),
    sectionHtml(`Rejected by the Tester (${report.rejected.length})`, items(report.rejected, "None in the log.")),
    sectionHtml("The night", `${items(report.facts)}\n${timelineHtml(night.entries)}`),
    ...(runs.length > 0 ? [sectionHtml(`Runs in this log (${runs.length})`, tableHtml("Each run on its own", runHead, runs.map(({ cells }) => cells), [3, 4]))] : []),
    sectionHtml(`Fixes (${cards.length})`, cards.length > 0 ? `<div class="cards">\n${cards.join("\n")}\n</div>` : "<p>None in the log.</p>"),
    "</main>",
    "</body>",
    "</html>",
    "",
  ].join("\n");
}

const withoutRefs = (line) => line.replace(/ \[[\d, ]+\]$/, "");

/** A short Discord post: headline numbers, the summary, what went wrong, and every PR. */
export function renderDigest(text, { title, reportPath }) {
  const report = build(text);
  const { night, merged } = report.groups;
  const headline = [
    `${plural(night.fixes.length, "fix attempt")} on ${plural(issueKeys(night.fixes).length, "issue")}`,
    `${merged.length} merged`,
    `${report.failed} not merged`,
    `${duration(hoursWorked(night.runs))} worked`,
    `spend: ${withoutRefs(spend(night))}`,
  ];
  const pulls = night.fixes.filter((fix) => fix.open_pr?.url).map((fix) => {
    const [, label] = outcomeOf(fix, report.groups);
    return `${pullLink(fix)} ${code(fix.pick.issue)}: ${label}${refs(fix.open_pr, fix.record_outcome)}`;
  });
  return [
    `**${title}**`,
    headline.join(" · "),
    "",
    ...report.summary.map((line) => `- ${line}`),
    "",
    `Went wrong: ${report.wrong.length > 0 ? report.wrong.map(({ line }) => line).join("; ") : "nothing"}`,
    `PRs: ${pulls.length > 0 ? pulls.join(", ") : "none"}`,
    `Full report, with the log lines in brackets: ${reportPath}`,
  ].join("\n");
}

/** `sleep` is replaced in tests. */
export function createReporterSteps({ config, state, root, dryRun, sleep }) {
  // Named after the night, like its log, so a restart after midnight rewrites the same file.
  const reportPath = (extension = "md") => `reports/${dryRun ? "dry-run" : "morning"}-${state.nightId}.${extension}`;
  const source = () => logFile(root, state.nightId, dryRun);
  const title = () => `${dryRun ? "Dry run" : "Morning report: night"} of ${state.nightId}`;

  /** A dry run writes only the Markdown report. */
  function writeReport() {
    const path = reportPath();
    const text = readFileSync(source(), "utf8");
    const options = { title: title(), logName: `runs/${basename(source())}` };
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), renderReport(text, options));
    const html = dryRun ? null : reportPath("html");
    if (html) writeFileSync(join(root, html), renderHtml(text, options));
    state.reportDate = state.nightId;
    return { status: "ok", log: { path, html } };
  }

  /** Optional, so a failure is logged and the night still finishes. */
  async function postReport() {
    if (!config.discordWebhookUrl) return { status: "skipped" };
    const path = reportPath();
    const content = fitDiscord(renderDigest(readFileSync(source(), "utf8"), { title: title(), reportPath: path }), path);
    try {
      // With `wait`, Discord answers only once the message is stored.
      await requestJson(`${config.discordWebhookUrl}?wait=true`, {
        name: "Discord webhook",
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // Flag 4 suppresses link previews, so the PR links do not each unfurl into a card.
        body: JSON.stringify({ content, allowed_mentions: { parse: [] }, flags: 4 }),
        sleep,
      });
      return { status: "ok" };
    } catch (error) {
      return { status: "failed", log: { reason: error.message } };
    }
  }

  return [
    defineStep({ name: "write_report", description: "Write the morning report from the night's log.", execute: writeReport }),
    defineStep({ name: "post_report", description: "Post a digest of the report to Discord, if a webhook is set.", execute: postReport }),
  ];
}
