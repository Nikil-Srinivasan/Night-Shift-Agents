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
  else if (entry.step === "pick_issue" && entry.status === "ok") night.fixes.push({ pick: entry, run: night.runs.at(-1) });
  else if (fix) fix[entry.step] = entry;
}

/** Sorts the log into what the report needs. A fix holds its log entries by step name. */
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
  return night;
}

/** Whether the STOP file interrupted this fix and nothing has ended it since. */
const isPaused = (fix) => Boolean(fix.stopped && !fix.record_outcome && !fix.fault);

const duration = (ms) => {
  const minutes = Math.floor(ms / 60_000);
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
};

/**
 * The time between log lines, without the gaps between a crash and its restart, and how much of it
 * was planned waiting: a wait lasts from its line to the next one.
 */
function timeOf(entries) {
  const sessions = [];
  let waitingMs = 0;
  for (const [index, entry] of entries.entries()) {
    if (sessions.length === 0 || entry.event === "start" || entry.event === "resume") sessions.push({ first: entry });
    sessions.at(-1).last = entry;
    const next = entries[index + 1];
    if (entry.event === "wait" && next) waitingMs += Date.parse(next.time) - Date.parse(entry.time);
  }
  const ms = sessions.reduce((sum, { first, last }) => sum + Date.parse(last.time) - Date.parse(first.time), 0);
  return { ms, waitingMs, restarted: sessions.length > 1, waits: entries.filter(({ event }) => event === "wait") };
}

function hoursWorked(entries) {
  if (entries.length === 0) return MISSING;
  const { ms, waitingMs, restarted, waits } = timeOf(entries);
  const gaps = restarted ? ", without the gaps before restarts" : "";
  const waiting = waits.length > 0 ? `, including ${duration(waitingMs)} of planned waits between fixes` : "";
  const [first, last] = [entries[0], entries.at(-1)];
  return `${duration(ms)}, from ${first.time} to ${last.time}${waiting}${gaps}${refs(first, ...waits, last)}`;
}

/** One line per run, when one log holds several, so a short test run is not counted as part of the night. */
function runLine(run, fixes) {
  const { ms, waitingMs } = timeOf(run.entries);
  const own = fixes.filter((fix) => fix.run === run);
  const merged = own.filter((fix) => fix.record_outcome?.outcome === "merged").length;
  const last = run.entries.at(-1);
  const stopped = run.stop ? `, stopped because ${code(run.stop.reason)}` : "";
  const waiting = waitingMs > 0 ? ` (${duration(waitingMs)} of it planned waits)` : "";
  return `Started ${run.start.time}: ${duration(ms)}${waiting}, ${own.length} ${own.length === 1 ? "fix" : "fixes"} tried, ${merged} merged${stopped}${refs(run.start, run.stop, last)}`;
}

/**
 * Each run counts its own spending, and one log holds every run started on the same date. A Tirion run
 * that reports no cost counts as its full budget, so the total is an upper bound; those runs are named.
 */
function spendTotal(entries) {
  const runs = [];
  for (const entry of entries) {
    if (entry.event === "start") runs.push(null);
    if (entry.spent_usd) runs[Math.max(0, runs.length - 1)] = entry;
  }
  const recorded = runs.filter(Boolean);
  if (recorded.length === 0) return null;
  return { usd: recorded.reduce((sum, entry) => sum + Number(entry.spent_usd), 0), entries: recorded };
}

function spend(entries) {
  const found = spendTotal(entries);
  if (!found) return MISSING;
  const recorded = found.entries;
  const total = `$${found.usd.toFixed(2)}`;
  const unknown = entries.filter((entry) => entry.step === "run_tirion" && entry.cost_unknown === "true");
  if (unknown.length === 0) return `${total}${refs(...recorded)}`;
  const counted = unknown.reduce((sum, entry) => sum + Number(entry.budget_counted_usd ?? 0), 0);
  const note = `, of which $${counted.toFixed(2)} is the full budget of ${unknown.length} Tirion run(s) that reported no cost`;
  return `${total}${note}${refs(...recorded, ...unknown)}`;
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

function describeFix({ pick }) {
  const place = pick.file && pick.line ? `${pick.file}:${pick.line}` : pick.file;
  return `${code(pick.issue)} (${code(pick.rule)}) in ${code(place)}`;
}

function mergedLine(fix) {
  const { pick, open_pr: opened, confirm_on_main: confirmed, record_outcome: recorded } = fix;
  const retry = pick.retry === "true" ? ", on its second try, with the feedback from the first" : "";
  const rounds = recorded?.rounds && Number(recorded.rounds) > 1 ? `, after ${recorded.rounds} review rounds` : "";
  const note = `${retry}${rounds}${recorded.reason ? `, although ${code(recorded.reason)}` : ""}`;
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

function needsHuman({ fixes, faults, main, unreadable }) {
  const lines = [];
  if (main?.main_gate !== "OK") lines.push(`Check the gate on main: ${mainGate(main)}`);

  const abandoned = [];
  for (const fix of latestTries(fixes)) {
    const { pick, open_pr: opened, confirm_on_main: confirmed, record_outcome: recorded } = fix;
    if (isPaused(fix)) {
      lines.push(`Delete the STOP file and run again to finish ${code(pick.issue)}${refs(fix.stopped)}`);
    } else if (recorded?.outcome !== "merged") {
      abandoned.push(fix);
      if (recorded?.outcome === "open") lines.push(`Review ${pullLink(fix)}: the review posted no verdict, so nothing merged${refs(recorded)}`);
      else if (!recorded && opened?.url) lines.push(`Check ${pullLink(fix)}: the log does not show it merged or closed${refs(opened)}`);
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

/** The night from its log, with each fix sorted by how it ended. */
function analyse(text) {
  const night = readNight(text);
  const merged = night.fixes.filter((fix) => fix.record_outcome?.outcome === "merged");
  const paused = night.fixes.filter(isPaused);
  // A try that ended and was followed by a retry of the same issue led to that retry, not to giving up.
  const retriedLater = (fix) =>
    Boolean(fix.record_outcome) &&
    night.fixes.some(({ pick }) => pick.issue === fix.pick.issue && pick.retry === "true" && pick.at > fix.pick.at);
  const retried = night.fixes.filter((fix) => !merged.includes(fix) && retriedLater(fix));
  const gaveUp = night.fixes.filter((fix) => !merged.includes(fix) && !paused.includes(fix) && !retried.includes(fix));
  return { night, merged, paused, retried, gaveUp };
}

const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
const issueKeys = (fixes) => [...new Set(fixes.map(({ pick }) => pick.issue))];

function shortReason({ fault, record_outcome: recorded }) {
  if (recorded) return code(recorded.reason ?? recorded.outcome);
  return fault ? `an error in ${code(fault.step)}` : "no outcome recorded";
}

function doneLine({ night, merged }) {
  const { fixes, stop, entries } = night;
  if (fixes.length === 0) return `Done: no fixes; I stopped because ${code(stop?.reason)}${refs(stop)}`;
  const total = spendTotal(entries);
  const cost = total ? `, for about $${total.usd.toFixed(2)}` : "";
  const sources = [...fixes.map(({ pick }) => pick), ...merged.map((fix) => fix.record_outcome), ...(total?.entries ?? [])];
  const worked = `I worked on ${plural(issueKeys(fixes).length, "issue")}`;
  if (merged.length === 0) return `Done: ${worked} and merged none, so the code is exactly as messy as you left it${cost}${refs(...sources)}`;
  const keys = issueKeys(merged).map(code).join(", ");
  return `Done: ${worked} and merged ${merged.length}: ${keys}${cost}${refs(...sources)}`;
}

function wrongLine({ night, paused }) {
  const { fixes, faults, restarts } = night;
  const notFixed = latestTries(fixes).filter((fix) => fix.record_outcome?.outcome !== "merged" && !isPaused(fix));
  const explained = new Set(notFixed.map(({ fault }) => fault).filter(Boolean));
  const otherFaults = faults.filter((fault) => !explained.has(fault));
  const parts = [];
  if (notFixed.length > 0) {
    const why = notFixed.map((fix) => `${code(fix.pick.issue)} (${shortReason(fix)})`).join(", ");
    parts.push(`${plural(notFixed.length, "issue")} did not make it: ${why}`);
  }
  if (paused.length > 0) parts.push(`the STOP file paused ${plural(paused.length, "fix", "fixes")}`);
  if (otherFaults.length > 0) parts.push(`I hit ${plural(otherFaults.length, "error")} along the way`);
  if (restarts.length > 0) {
    const times = restarts.length === 1 ? "once" : `${restarts.length} times`;
    parts.push(`I was knocked over ${times} and picked up where I left off`);
  }
  if (parts.length === 0) return "Went wrong: nothing, as far as the log knows.";
  const sources = [
    ...notFixed.map((fix) => fix.record_outcome ?? fix.fault ?? fix.pick),
    ...paused.map(({ stopped }) => stopped),
    ...otherFaults,
    ...restarts,
  ];
  return `Went wrong: ${parts.join("; ")}${refs(...sources)}`;
}

function firstLine({ night }) {
  const todo = needsHuman(night);
  if (todo.length === 0) return "You first: nothing. Enjoy the coffee while it is hot.";
  const count = todo.length > 1 ? ` (1 of ${todo.length}, all under Needs a human)` : "";
  return `You first${count}: ${todo[0][0].toLowerCase()}${todo[0].slice(1)}`;
}

/** Three lines for whoever takes over: what got done, what went wrong and why, and what needs them first. */
const handover = (groups) => [doneLine(groups), wrongLine(groups), firstLine(groups)];

/** Builds the report from the text of one log. It uses nothing else, so it cannot say more than the log does. */
export function renderReport(text, { title, logName }) {
  const groups = analyse(text);
  const { night, merged, paused, retried, gaveUp } = groups;
  return [
    `# ${title}`,
    "",
    ...handover(groups).map((line) => `- ${line}`),
    "",
    `Everything here comes from ${code(logName)}. Numbers in brackets are line numbers in that file.`,
    "",
    `- Hours worked: ${hoursWorked(night.entries)}`,
    `- Stopped because: ${code(night.stop?.reason)}${refs(night.stop)}`,
    `- Estimated spend: ${spend(night.entries)}`,
    `- SonarQube gate on main: ${mainGate(night.main)}`,
    ...(night.runs.length > 1 ? section(`Runs in this log (${night.runs.length})`, night.runs.map((run) => runLine(run, night.fixes))) : []),
    ...section(`Fixed and merged (${merged.length})`, merged.map(mergedLine)),
    ...(retried.length > 0 ? section(`Retried with feedback (${retried.length})`, retried.map(retriedLine)) : []),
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

const ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escapeHtml = (value) => String(value).replaceAll(/[&<>"']/g, (char) => ESCAPES[char]);
const PR_LINK = /\[PR #(\d+)\]\((https:\/\/[^\s()<>]+)\)/g;

function linksToHtml(text) {
  let html = "";
  let from = 0;
  for (const match of text.matchAll(PR_LINK)) {
    html += `${escapeHtml(text.slice(from, match.index))}<a href="${escapeHtml(match[2])}">PR #${match[1]}</a>`;
    from = match.index + match[0].length;
  }
  return html + escapeHtml(text.slice(from));
}

/**
 * The report's own Markdown as HTML: the code spans `code` makes and the PR links `pullLink` makes. All
 * else is escaped text, so a log value, which is always inside a code span, can never become markup.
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
  const total = stretches.reduce((sum, { ms }) => sum + ms, 0);
  if (total === 0) return "<p>The log has too few timed lines for a timeline.</p>";
  const bar = stretches.map(({ kind, ms, from, to }) => {
    const label = `${KINDS[kind]}: ${duration(ms)}, log lines ${from.at} to ${to.at}`;
    return `<div class="stretch ${kind}" style="flex-grow:${ms}" title="${escapeHtml(label)}"></div>`;
  });
  const legend = Object.entries(KINDS).flatMap(([kind, name]) => {
    const own = stretches.filter((stretch) => stretch.kind === kind);
    if (own.length === 0) return [];
    const ms = own.reduce((sum, stretch) => sum + stretch.ms, 0);
    const sources = kind === "work" ? [entries[0], entries.at(-1)] : own.map(({ from, to }) => (kind === "wait" ? from : to));
    return [`<li><span class="key ${kind}"></span>${name}: ${duration(ms)}${refs(...sources)}</li>`];
  });
  return `<div class="timeline">${bar.join("")}</div>\n<ul class="legend">${legend.join("")}</ul>`;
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
    ...(why ? [["Why", why]] : []),
  ];
  const [kind, label] = outcomeOf(fix, groups);
  const list = rows.map(([name, value]) => `<dt>${name}</dt><dd>${markdownToHtml(value)}</dd>`).join("");
  const sources = refs(pick, fix.open_pr, tests, gate, confirmed, recorded, fault, fix.stopped).trim();
  return [
    `<article class="card ${kind}">`,
    `<h3>${markdownToHtml(code(pick.issue))} <span class="badge">${label}</span></h3>`,
    `<dl>${list}</dl>`,
    `<p class="refs">Log lines ${sources.slice(1, -1)}</p>`,
    "</article>",
  ].join("\n");
}

const STYLE = `
body{font:15px/1.5 system-ui,sans-serif;max-width:60rem;margin:2rem auto;padding:0 1rem;color:#1d232a;background:#fafafa}
h1{font-size:1.5rem}h2{font-size:1.15rem;margin-top:2rem}code{font:13px ui-monospace,monospace;background:#eef0f3;padding:0 .25em;border-radius:3px}
.needs{border:2px solid #c2410c;background:#fff7ed;border-radius:8px;padding:.5rem 1.25rem}.needs h2{margin-top:.5rem;color:#9a3412}
.handover li,.facts li{margin:.25rem 0}.source,.refs{color:#5b6470;font-size:13px}
.timeline{display:flex;height:28px;border-radius:6px;overflow:hidden;border:1px solid #cfd4da}.stretch{min-width:2px}
.work,.key.work{background:#2563eb}.wait,.key.wait{background:#a3b8d8}.restart,.key.restart{background:#dc2626}.off,.key.off{background:#d1d5db}
.legend{list-style:none;padding:0;display:flex;gap:1.5rem;flex-wrap:wrap}.key{display:inline-block;width:12px;height:12px;border-radius:2px;margin-right:.4rem}
.cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(17rem,1fr));gap:1rem}
.card{background:#fff;border:1px solid #d9dde2;border-left:6px solid #9ca3af;border-radius:8px;padding:.25rem 1rem}
.card.merged{border-left-color:#16a34a}.card.gave-up{border-left-color:#dc2626}.card.retried{border-left-color:#d97706}.card.paused{border-left-color:#6366f1}
.card h3{font-size:1rem}.badge{font-size:12px;font-weight:normal;background:#eef0f3;border-radius:999px;padding:.1rem .5rem}
dl{display:grid;grid-template-columns:auto 1fr;gap:.2rem .75rem;margin:.5rem 0}dt{color:#5b6470}dd{margin:0;overflow-wrap:anywhere}
`;

/**
 * The report as one page with no scripts and nothing loaded from elsewhere, which its Content Security
 * Policy enforces. It is built from the same log as the Markdown report and names the same log lines.
 */
export function renderHtml(text, { title, logName }) {
  const groups = analyse(text);
  const { night } = groups;
  const items = (lines, empty) => (lines.length > 0 ? `<ul>${lines.map((line) => `<li>${markdownToHtml(line)}</li>`).join("")}</ul>` : `<p>${empty}</p>`);
  const facts = [
    `Hours worked: ${hoursWorked(night.entries)}`,
    `Stopped because: ${code(night.stop?.reason)}${refs(night.stop)}`,
    `Estimated spend: ${spend(night.entries)}`,
    `SonarQube gate on main: ${mainGate(night.main)}`,
  ];
  const cards = night.fixes.map((fix) => cardHtml(fix, groups));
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
    `<h1>${escapeHtml(title)}</h1>`,
    `<section class="needs"><h2>Needs you</h2>${items(needsHuman(night), "Nothing. Enjoy the coffee while it is hot.")}</section>`,
    `<section class="handover"><h2>Handover</h2>${items(handover(groups))}</section>`,
    `<p class="source">Everything here comes from ${markdownToHtml(code(logName))}. Numbers in brackets are line numbers in that file.</p>`,
    `<section><h2>The night</h2>${items(facts)}\n${timelineHtml(night.entries)}</section>`,
    `<section><h2>Fixes (${cards.length})</h2>${cards.length > 0 ? `<div class="cards">\n${cards.join("\n")}\n</div>` : "<p>None in the log.</p>"}</section>`,
    "</body>",
    "</html>",
    "",
  ].join("\n");
}

/** A short Discord post: headline numbers, the handover, every PR, and the gate on main. */
export function renderDigest(text, { title, reportPath }) {
  const groups = analyse(text);
  const { night, merged } = groups;
  const notFixed = latestTries(night.fixes).filter((fix) => fix.record_outcome?.outcome !== "merged" && !isPaused(fix));
  const total = spendTotal(night.entries);
  const headline = [
    `${plural(issueKeys(night.fixes).length, "issue")} worked on`,
    `${merged.length} merged`,
    `${notFixed.length} not fixed`,
    `${duration(timeOf(night.entries).ms)} on the clock`,
    total ? `about $${total.usd.toFixed(2)}` : `spend ${MISSING}`,
  ];
  const pulls = night.fixes.filter((fix) => fix.open_pr?.url).map((fix) => {
    const [, label] = outcomeOf(fix, groups);
    return `${pullLink(fix)} ${code(fix.pick.issue)}: ${label}${refs(fix.open_pr, fix.record_outcome)}`;
  });
  return [
    `**${title}**`,
    headline.join(" · "),
    "",
    ...handover(groups).map((line) => `- ${line}`),
    "",
    `PRs: ${pulls.length > 0 ? pulls.join(", ") : "none"}`,
    `Gate on main: ${mainGate(night.main)}`,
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
