// Builds the demo video of one night from its real log, supervisor log, morning report and pull requests.
// Every number on a slide and in the narration is computed from those files; none is typed in.
// Each scene is an HTML slide that headless Firefox turns into a PNG, with a macOS `say` voice-over;
// ffmpeg turns each into a clip and joins them.
//
// Run from the repo root:  node docs/demo/video/build.mjs           (NIGHT=2026-12-22 by default)
//                          NIGHT=2026-12-20 node docs/demo/video/build.mjs
// Settings (environment): NIGHT, VOICE (default Samantha), REFRESH=1 to fetch the PRs from GitHub again.
// Optional screen recordings: docs/demo/video/clips/0N-*.mov goes after scene 4, 6, 7 or 9 (N = 1..4).
// Every slide is checked in the browser for text that overflows its box, sits outside its parent or the slide's
// side margins, and for boxes that overlap. Any problem fails the build before anything is encoded.
// The checked slides are copied to out/work-$NIGHT/check/.
/* global document, getComputedStyle, NodeFilter */
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseLine } from "../../../src/core/log.js";

const NIGHT = process.env.NIGHT ?? "2026-12-22";
if (!/^\d{4}-\d{2}-\d{2}$/.test(NIGHT)) throw new Error(`NIGHT must look like 2026-12-22, got ${NIGHT}`);
const VOICE = process.env.VOICE ?? "Samantha";
const REPO = "Nikil-Srinivasan/dayjs";
const PROJECT_URL = "https://github.com/Nikil-Srinivasan/Night-Shift-Agents";
const TEAM = ["Nikil Srinivasan (captain)", "Kapilesh C", "Haripriya P", "Sandhoshsivan M"];
const MAX_SECONDS = 175; // 2 min 55 s
const AUDIO_PAD = 0.7; // Each scene lasts as long as its narration plus this.
const CLIP_MAX = 20;

const ROOT = resolve(import.meta.dirname, "../../..");
const HERE = import.meta.dirname;
const DATA = join(HERE, "data", NIGHT);
const CLIP_DIR = join(HERE, "clips");
const OUT = join(HERE, "out");
const WORK = join(OUT, `work-${NIGHT}`);
const SLIDES = join(WORK, "slides");
const SEGMENTS = join(WORK, "segments");
const AUDIO = join(WORK, "audio");
const CHECK = join(WORK, "check");
const PROFILE = join(OUT, "firefox-profile"); // Outside WORK, which each build clears while Firefox runs.
const SIDE_MARGIN = 80; // No text closer than this to the left or right edge of a slide.
const FIREFOX = "/Applications/Firefox.app/Contents/MacOS/firefox";
const W = 1920;
const H = 1080;
const FPS = 30;

const LOG_REL = `runs/night-shift-${NIGHT}.log`;
const SUPERVISOR_REL = `runs/supervisor-${NIGHT}.txt`;
const REPORT_REL = `reports/morning-${NIGHT}.md`;

const read = (path) => readFileSync(path, "utf8");
const esc = (text) => String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const ist = (iso) => new Date(Date.parse(iso) + 5.5 * 3_600_000).toISOString().slice(11, 16);
const hm = (ms) => `${Math.floor(ms / 3_600_000)}h ${Math.floor((ms % 3_600_000) / 60_000)}m`;
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const sum = (values) => values.reduce((a, b) => a + b, 0);

// ---------- The real material ----------
const logLines = read(join(ROOT, LOG_REL)).trimEnd().split("\n");
/** Every parsed log line, with its 1-based line number in the file. */
const entries = logLines.map((text, i) => ({ ...parseLine(text), lineNo: i + 1, text })).filter((e) => e.time);
const supervisorLines = existsSync(join(ROOT, SUPERVISOR_REL))
  ? read(join(ROOT, SUPERVISOR_REL)).trimEnd().split("\n").map((text, i) => ({ text, lineNo: i + 1 }))
  : [];
const report = read(join(ROOT, REPORT_REL));

/** Where each number came from, for the script. */
const sources = new Map();
function fact(name, value, where) {
  sources.set(name, { value: String(value), where });
  return value;
}
const at = (list) => `${LOG_REL} line${list.length === 1 ? "" : "s"} ${list.map((e) => e.lineNo).join(", ")}`;

const steps = (step) => entries.filter((e) => e.step === step);
const outcomes = steps("record_outcome").filter((e) => e.outcome);
const merged = outcomes.filter((e) => e.outcome === "merged");
const confirms = steps("confirm_on_main");
const fixedOnMain = confirms.filter((e) => e.issue_status === "fixed");
const stillOpen = confirms.filter((e) => e.issue_status === "still open");
const compares = steps("compare");
const testerPassed = compares.filter((e) => e.verdict === "passed");
const resumes = entries.filter((e) => e.event === "resume");
const merges = steps("merge_pr");
const prNumbers = [...new Set(merges.map((e) => Number(e.pr)))].sort((a, b) => a - b);
const missedLine = entries.filter((e) => e.status === "failed" && /missed the flagged line/.test(e.reason ?? ""));
const mainGate = steps("check_main_gate").at(-1);
const plugPulls = supervisorLines.filter((l) => /plug-pull: kill -9 .*during wait_for_gate/.test(l.text));

fact("fixes tried", outcomes.length, at(outcomes));
fact("merged", merged.length, at(merged));
fact("confirmed fixed by SonarQube", fixedOnMain.length, at(fixedOnMain));
fact("still open after merge", stillOpen.length, at(stillOpen));
fact("Tester verdicts passed", `${testerPassed.length} of ${compares.length}`, compares.length ? at(compares) : `${LOG_REL}: no step=compare lines`);
fact("restarts (event=resume)", resumes.length, resumes.length ? at(resumes) : `${LOG_REL}: no event=resume lines`);
fact("merged PR numbers", prNumbers.map((n) => `#${n}`).join(", "), at(merges));
fact("changes rejected for missing the flagged line", missedLine.length, missedLine.length ? at(missedLine) : `${LOG_REL}: none`);
if (mainGate) {
  fact("gate on main", `${mainGate.main_gate}${mainGate.failed_conditions ? ` (${mainGate.failed_conditions})` : ""}`, at([mainGate]));
}

// Hours: each run from event=start to its event=finish, without the time down before each restart (as the Reporter counts it).
const runs = [];
for (const start of entries.filter((e) => e.event === "start")) {
  const end = entries.find((e) => e.lineNo > start.lineNo && e.event === "finish") ?? entries.at(-1);
  runs.push({ start, end, ms: Date.parse(end.time) - Date.parse(start.time) });
}
const downs = resumes.map((r) => {
  const before = entries.filter((e) => e.lineNo < r.lineNo).at(-1);
  return { before, resume: r, ms: Date.parse(r.time) - Date.parse(before.time) };
});
const workedMs = sum(runs.map((r) => r.ms)) - sum(downs.map((d) => d.ms));
const hours = fact("hours", hm(workedMs),
  `${at(runs.flatMap((r) => [r.start, r.end]))}, minus the time down before each restart (${at(downs.flatMap((d) => [d.before, d.resume]))})`);

// Nothing done twice: within each fix (from one pick_issue to the next), no step of the issue is logged twice,
// and no pull request is opened twice.
const fixes = [];
for (const e of entries) {
  if (e.step === "pick_issue") fixes.push([]);
  if (fixes.length && e.issue && e.step && e.status !== "none") fixes.at(-1).push(e);
}
const repeated = fixes.flatMap((fix) => {
  const seen = new Set();
  return fix.filter((e) => (seen.has(e.step) ? true : (seen.add(e.step), false)));
});
const opened = steps("open_pr").filter((e) => e.status === "ok");
const prsTwice = opened.length - new Set(opened.map((e) => e.pr)).size;
const nothingTwice = repeated.length === 0 && prsTwice === 0;
fact("steps logged twice within one fix", repeated.length, repeated.length ? at(repeated) : `${LOG_REL}: every step=* line, grouped by fix`);
fact("pull requests opened twice", prsTwice, at(opened));

// ---------- The merged PRs, from GitHub ----------
function ghJson(file, path) {
  const target = join(DATA, file);
  if (process.env.REFRESH === "1" || !existsSync(target)) {
    const body = execFileSync("gh", ["api", "-H", "Accept: application/vnd.github+json", path], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    mkdirSync(DATA, { recursive: true });
    writeFileSync(target, `${JSON.stringify(JSON.parse(body), null, 2)}\n`);
  }
  return JSON.parse(read(target));
}
const DATA_REL = `docs/demo/video/data/${NIGHT}`;
const prs = new Map(prNumbers.map((n) => {
  const pr = ghJson(`pr${n}.json`, `repos/${REPO}/pulls/${n}`);
  const files = ghJson(`pr${n}-files.json`, `repos/${REPO}/pulls/${n}/files`);
  const checks = ghJson(`pr${n}-checks.json`, `repos/${REPO}/commits/${pr.head.sha}/check-runs`);
  const sonar = checks.check_runs.find((r) => /sonar/i.test(r.name));
  return [n, { pr, files, checks, sonar }];
}));
const sonarPassed = [...prs.values()].filter((p) => p.sonar?.conclusion === "success");
fact("merged PRs whose SonarCloud check passed", `${sonarPassed.length} of ${prs.size}`, `${DATA_REL}/pr*-checks.json (GitHub check runs)`);

// ---------- The fix shown up close: the first merge SonarQube confirmed fixed on main ----------
const ofIssue = (issue, step) => entries.filter((e) => e.issue === issue && e.step === step);
const featuredMerge = merges.find((m) => ofIssue(m.issue, "confirm_on_main").some((c) => c.issue_status === "fixed")) ?? merges[0];
if (!featuredMerge) throw new Error(`${LOG_REL} has no merged fix to show`);
const featured = {
  merge: featuredMerge,
  pick: ofIssue(featuredMerge.issue, "pick_issue").filter((e) => e.lineNo < featuredMerge.lineNo).at(-1),
  compare: ofIssue(featuredMerge.issue, "compare").filter((e) => e.lineNo < featuredMerge.lineNo).at(-1),
  gate: ofIssue(featuredMerge.issue, "wait_for_gate").filter((e) => e.lineNo < featuredMerge.lineNo).at(-1),
  confirm: ofIssue(featuredMerge.issue, "confirm_on_main").find((e) => e.lineNo > featuredMerge.lineNo),
  gh: prs.get(Number(featuredMerge.pr)),
};
// The change itself: the log's change= field, or, for nights logged before it existed, the PR's patch from GitHub.
const changeLines = featured.merge.change
  ? featured.merge.change.split("\n")
  : featured.gh.files.flatMap((f) => (f.patch ?? "").split("\n")).filter((l) => /^[-+]/.test(l));
const changeSource = featured.merge.change ? at([featured.merge]) + " (change=)" : `${DATA_REL}/pr${featured.merge.pr}-files.json (patch)`;
const shownChange = changeLines.slice(0, 8);
fact("featured fix", `PR #${featured.merge.pr}, ${featured.pick.rule} in ${featured.pick.file}`, at([featured.pick, featured.merge]));
fact("flagged line", featured.pick.line, at([featured.pick]));
fact("featured change lines", `${shownChange.length} of ${changeLines.length}`, changeSource);

// The Tester's note: "Checked: … | Passed: …: 34 tests on the base, 35 on the fix, …; all 32 scenarios …"
function testerCounts(compare) {
  if (!compare) return null;
  const note = compare.note ?? "";
  const tests = note.match(/(\d+) tests on the base, (\d+) on the fix/);
  const scenarios = note.match(/(\d+) Day\.js scenarios/);
  const checked = (note.match(/Checked: ([^|]*)/)?.[1] ?? "").trim();
  return { base: tests?.[1], fix: tests?.[2], scenarios: scenarios?.[1], checked, verdict: compare.verdict, testFile: checked.match(/^(\S+\.js), run alone/)?.[1] };
}
const tester = testerCounts(featured.compare);
if (tester) {
  if (tester.base) fact("tests on the base / on the fix", `${tester.base} / ${tester.fix}`, at([featured.compare]));
  if (tester.scenarios) fact("Day.js scenarios compared", tester.scenarios, at([featured.compare]));
}
fact("quality gate on the featured PR", featured.gate?.gate ?? "not logged", featured.gate ? at([featured.gate]) : LOG_REL);
fact("featured issue on main", featured.confirm?.issue_status ?? "not logged", featured.confirm ? at([featured.confirm]) : LOG_REL);
if (featured.gh.sonar) {
  fact("featured PR's SonarCloud check", `${featured.gh.sonar.name}: ${featured.gh.sonar.conclusion}, "${featured.gh.sonar.output?.title}"`, `${DATA_REL}/pr${featured.merge.pr}-checks.json`);
}

// The honest lesson: the first merge that SonarQube still showed open on main.
const lessonConfirm = stillOpen[0];
const lesson = lessonConfirm && {
  confirm: lessonConfirm,
  merge: ofIssue(lessonConfirm.issue, "merge_pr").filter((e) => e.lineNo < lessonConfirm.lineNo).at(-1),
  pick: ofIssue(lessonConfirm.issue, "pick_issue").filter((e) => e.lineNo < lessonConfirm.lineNo).at(-1),
};
if (lesson) fact("lesson fix", `PR #${lesson.merge.pr}, flagged line ${lesson.pick.line}, issue on main "${lesson.confirm.issue_status}"`, at([lesson.pick, lesson.merge, lesson.confirm]));

// The top of the morning report: everything before its first section.
const reportTop = report.split("\n## ")[0].trimEnd();

// ---------- Slides ----------
const CAPTION_H = 190;
const VIEW_TOP = 200;
const CSS = `
* { box-sizing: border-box; }
html, body { margin: 0; background: #000; color: #fff; font-family: -apple-system, "SF Pro Display", Helvetica, sans-serif; }
.frame { width: ${W}px; height: ${H}px; position: relative; overflow: hidden; background: #0a0a0a; }
.top { position: absolute; top: 0; left: 0; right: 0; padding: 40px 90px 0; }
.kicker { color: #ffa040; font-family: Menlo, "SF Mono", monospace; font-size: 28px; letter-spacing: 2px; text-transform: uppercase; }
.title { font-size: 64px; font-weight: 800; margin-top: 10px; line-height: 1.2; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.kicker { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.mid { position: absolute; top: ${VIEW_TOP}px; left: 90px; right: 90px; bottom: ${CAPTION_H + 20}px; }
.caption { position: absolute; left: 0; right: 0; bottom: 0; height: ${CAPTION_H}px; background: #000; border-top: 4px solid #ffa040;
  display: flex; align-items: center; justify-content: center; text-align: center; font-size: 40px; line-height: 1.3; font-weight: 600; padding: 0 110px; color: #fff; }
.mono, code, pre { font-family: Menlo, "SF Mono", monospace; }
.ok { color: #4dff9e; } .bad { color: #ff6b5e; } .warn { color: #ffd04d; } .dim { color: #c4c0b6; } .accent { color: #ffa040; }
.card { background: #1a1a1a; border: 3px solid #3a3a36; border-radius: 18px; padding: 30px 40px; }
.big { font-size: 110px; font-weight: 800; line-height: 1.2; }
.row { display: flex; gap: 32px; align-items: stretch; }
.mono { overflow-wrap: anywhere; }
.flow { --title: 44px; display: flex; align-items: center; justify-content: safe center; gap: 0; }
.node { flex: none; border: 4px solid; border-radius: 16px; padding: 24px 28px; text-align: center; min-width: calc(var(--title) * 4.5); }
.node-title { font-size: var(--title); font-weight: 800; line-height: 1.15; white-space: nowrap; }
.node-sub { font-size: calc(var(--title) * 0.62); margin-top: 6px; white-space: nowrap; }
.arrow { flex: none; font-size: var(--title); line-height: 1.3; margin: 0 12px; color: #fff; }
`;

// A [data-fit] row lowers its --title font size, from data-fit down to data-fit-min px, until it fits its width.
const FIT_SCRIPT = `<script>
for (const row of document.querySelectorAll("[data-fit]")) {
  let size = Number(row.dataset.fit);
  row.style.setProperty("--title", size + "px");
  while (row.scrollWidth > row.clientWidth && size > Number(row.dataset.fitMin)) row.style.setProperty("--title", --size + "px");
}
</script>`;

const page = (body, width = W, height = H) =>
  `<!doctype html><html><head><meta charset="utf-8"><style>${CSS} body{width:${width}px;height:${height}px;overflow:hidden}</style></head><body>${body}${FIT_SCRIPT}</body></html>`;
const frame = ({ kicker, title, mid = "", caption }) =>
  page(`<div class="frame">
    <div class="top"><div class="kicker">${kicker}</div><div class="title">${title}</div></div>
    <div class="mid">${mid}</div>
    <div class="caption">${esc(caption)}</div></div>`);
const centered = ({ inner, caption }) =>
  page(`<div class="frame"><div style="position:absolute;top:0;left:0;right:0;bottom:${CAPTION_H}px;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;padding:0 90px">${inner}</div>
    <div class="caption">${esc(caption)}</div></div>`);

const diffRow = (l) => `<div class="mono ${l.startsWith("+") ? "ok" : "bad"}" style="font-size:30px;line-height:46px;white-space:pre-wrap;word-break:break-all">${esc(l)}</div>`;
const stat = (n, label, cls = "") => `<div style="text-align:center;flex:1"><div class="big ${cls}">${esc(n)}</div><div style="font-size:32px;margin-top:14px" class="dim">${label}</div></div>`;
const box = (label, color, sub = "") => `<div class="node" style="border-color:${color}">
  <div class="node-title" style="color:${color}">${label}</div>${sub ? `<div class="node-sub dim">${sub}</div>` : ""}</div>`;
const arrow = `<div class="arrow">→</div>`;
const logRow = (e, cls = "") => `<div class="mono ${cls}" style="font-size:28px;line-height:44px"><span class="dim">${ist(e.time)} IST</span>&nbsp; ${e.html}</div>`;

/** Just enough Markdown for the top of the morning report; the [line numbers] are dimmed. */
function markdown(text) {
  const inline = (s) => esc(s)
    .replace(/\[([^\]]+)\]\((https?:[^)]+)\)/g, '<span class="accent">$1</span>')
    .replace(/`([^`]+)`/g, '<code style="background:#2a2a26;padding:2px 8px;border-radius:6px;font-size:0.85em">$1</code>')
    .replace(/ \[([\d, ]+)\]$/, ' <span class="dim" style="font-size:0.7em">[$1]</span>');
  return text.split("\n").map((line) => {
    if (line.startsWith("# ")) return `<div style="font-size:46px;font-weight:800;margin:0 0 18px">${inline(line.slice(2))}</div>`;
    if (line.startsWith("- ")) return `<div style="font-size:28px;line-height:40px;margin:10px 0;padding-left:30px;text-indent:-26px;word-break:break-word">• ${inline(line.slice(2))}</div>`;
    return line ? `<div style="font-size:26px;line-height:38px;margin:10px 0" class="dim">${inline(line)}</div>` : "";
  }).join("");
}

const basename = (path) => path.split("/").at(-1);
const gateWords = (g) => (g.main_gate === "OK" ? "passed" : `${g.main_gate}, failing on ${String(g.failed_conditions ?? "").split("=")[0].replace(/_/g, " ")}`);

/**
 * The scenes, in order. Each has a long and a short narration (used if the long one makes the video too long),
 * the numbers it shows (for the script), and optionally the clip that follows it.
 * A scene whose material is not in this night's files returns null and is skipped.
 */
function scenes() {
  const list = [];
  const add = (scene) => scene && list.push(scene);
  const fx = featured;
  const prN = fx.merge.pr;

  add({
    id: "title", name: "Title", facts: [],
    say: { long: "Night Shift Agents: the Tech Debt Night Crew. By team Large Language Squad.", short: "Night Shift Agents: the Tech Debt Night Crew, by Large Language Squad." },
    html: (caption) => centered({ caption, inner: `<div class="kicker">Large Language Squad</div>
      <div style="font-size:110px;font-weight:800;margin:30px 0;line-height:1.2">Night Shift Agents</div>
      <div style="font-size:64px;font-weight:700" class="accent">the Tech Debt Night Crew</div>
      <div style="font-size:40px;margin-top:40px" class="dim">Night of ${esc(NIGHT)}</div>` }),
  });

  add({
    id: "problem", name: "The problem", facts: [],
    say: { long: "Every codebase piles up tech debt. SonarQube finds it, but nobody has time to fix it.", short: "SonarQube finds tech debt, but nobody has time to fix it." },
    html: (caption) => frame({ kicker: "The problem", title: "Tech debt nobody fixes", caption, mid: `<div class="row" style="margin-top:60px">
      <div class="card" style="flex:1"><div style="font-size:56px;font-weight:800" class="warn">SonarQube finds it</div><div style="font-size:36px;margin-top:20px;line-height:1.4">Code smells, bugs and risky patterns, flagged line by line.</div></div>
      <div class="card" style="flex:1"><div style="font-size:56px;font-weight:800" class="bad">Nobody has time</div><div style="font-size:36px;margin-top:20px;line-height:1.4">Features win every sprint, so the list only grows.</div></div></div>` }),
  });

  add({
    id: "crew", name: "The crew", facts: [],
    say: {
      long: "So we built a night crew in one Omega workflow. Scout takes an issue from SonarQube, Tirion writes the fix, the Tester checks it, and SonarQube's gate decides what the Gatekeeper merges.",
      short: "Scout takes a SonarQube issue, Tirion fixes it, the Tester checks it, and SonarQube's gate decides what merges.",
    },
    html: (caption) => frame({ kicker: "The crew · one Omega workflow per fix", title: "Scout → Fixer → Tester → Gatekeeper → Reporter", caption, mid: `
      <div style="height:100%;display:flex;flex-direction:column;justify-content:space-evenly">
      <div class="flow" data-fit="44" data-fit-min="30">
        ${box("SonarQube", "#ffd04d", "open issues")}${arrow}${box("Scout", "#ffa040", "picks one")}${arrow}${box("Fixer", "#ffffff", "Tirion")}${arrow}${box("Tester", "#7ab8ff", "base vs fix")}${arrow}${box("Gatekeeper", "#4dff9e", "PR")}${arrow}${box("SonarQube", "#ffd04d", "quality gate")}${arrow}${box("Reporter", "#ff8ab0", "morning")}
      </div>
      <div style="text-align:center;font-size:34px" class="dim">SonarQube at both ends: it picks the issue, and it gates the pull request.</div>
      </div>` }),
  });

  add({
    id: "fix", name: "Tirion's fix", clip: 1, facts: ["featured fix", "flagged line", "featured change lines"],
    say: {
      long: `This is a real fix, merged as PR ${prN}. SonarQube flagged line ${fx.pick.line} of ${basename(fx.pick.file)}, and Tirion rewrote it like this.`,
      short: `PR ${prN}: Tirion's real change for flagged line ${fx.pick.line}.`,
    },
    html: (caption) => frame({ kicker: `Tirion's fix · PR #${esc(prN)} · ${esc(fx.pick.rule)}`, title: `${esc(fx.pick.file)} <span class="accent">line ${esc(fx.pick.line)}</span>`, caption, mid: `
      <div class="card" style="margin-top:20px"><div class="dim" style="font-size:28px;margin-bottom:16px">Before (red) and after (green)${changeLines.length > shownChange.length ? `, first ${shownChange.length} of ${changeLines.length} changed lines` : ""}</div>${shownChange.map(diffRow).join("")}</div>` }),
  });

  if (tester) {
    const counts = tester.base
      ? `${tester.base} tests on the base, ${tester.fix} on the fix, none newly failing`
      : "no project test file for this change";
    add({
      id: "tester", name: "The Tester", facts: ["tests on the base / on the fix", "Day.js scenarios compared", "Tester verdicts passed"],
      say: {
        long: `The Tester ran ${tester.testFile ? `${basename(tester.testFile)} on its own` : "the checks"}: ${counts}${tester.scenarios ? `, and ${tester.scenarios} Day.js scenarios gave the same output` : ""}. Tonight ${testerPassed.length} of ${compares.length} fixes passed it.`,
        short: `${tester.base ? `${tester.base} tests on the base, ${tester.fix} on the fix. ` : ""}${testerPassed.length} of ${compares.length} fixes passed the Tester.`,
      },
      html: (caption) => frame({ kicker: "The Tester · the same checks on the base and on the fix", title: `Verdict: <span class="${tester.verdict === "passed" ? "ok" : "bad"}">${esc(tester.verdict)}</span>`, caption, mid: `
        <div class="row" style="margin-top:30px">
          ${tester.base ? `<div class="card" style="flex:1">${stat(tester.base, "tests on the base")}</div><div class="card" style="flex:1">${stat(tester.fix, "tests on the fix", "ok")}</div>` : ""}
          ${tester.scenarios ? `<div class="card" style="flex:1">${stat(tester.scenarios, "Day.js scenarios, same output")}</div>` : ""}
          <div class="card" style="flex:1">${stat(`${testerPassed.length}/${compares.length}`, "fixes passed tonight", "ok")}</div></div>
        <div style="font-size:32px;margin-top:40px;line-height:1.4"><span class="accent">Checked:</span> ${esc(tester.checked)}</div>` }),
    });
  }

  const sonar = fx.gh.sonar;
  const confirmed = fx.confirm?.issue_status;
  add({
    id: "gate", name: "The gate", clip: 2, facts: ["featured PR's SonarCloud check", "quality gate on the featured PR", "featured issue on main"],
    say: {
      long: `The Gatekeeper opened PR ${prN}. SonarCloud's check ${sonar?.conclusion === "success" ? "passed" : `ended ${sonar?.conclusion ?? "without a result"}`}, so it merged, and SonarQube then showed the issue ${confirmed ?? "unconfirmed"} on main.`,
      short: `PR ${prN}: the gate ${sonar?.conclusion === "success" ? "passed" : "did not pass"}, it merged, and the issue is ${confirmed ?? "unconfirmed"} on main.`,
    },
    html: (caption) => frame({ kicker: "The gate · SonarQube decides what merges", title: `PR #${esc(prN)}: ${esc(fx.gh.pr.title)}`, caption, mid: `
      <div class="card" style="margin-top:10px;font-size:38px;line-height:76px">
        <div><span class="${sonar?.conclusion === "success" ? "ok" : "bad"}">${sonar?.conclusion === "success" ? "✔" : "✖"}</span> ${esc(sonar?.name ?? "SonarCloud")}: <b>${esc(sonar?.output?.title ?? sonar?.conclusion ?? "no check run")}</b></div>
        <div><span class="ok">✔</span> Gate in the log: <b>${esc(fx.gate?.gate ?? "not logged")}</b></div>
        <div><span class="ok">✔</span> Merged at ${esc(ist(fx.gh.pr.merged_at))} IST as <span class="mono">${esc(fx.merge.sha)}</span></div>
        <div><span class="${confirmed === "fixed" ? "ok" : "bad"}">${confirmed === "fixed" ? "✔" : "✖"}</span> SonarQube on main: issue <b class="${confirmed === "fixed" ? "ok" : "bad"}">${esc(confirmed ?? "not checked")}</b></div>
      </div>` }),
  });

  if (resumes.length || plugPulls.length) {
    const items = [
      ...resumes.map((r) => ({ time: r.time, cls: "warn", html: esc(r.message ?? "resumed") })),
      ...plugPulls.map((l) => ({ time: l.text.split(" ")[0], cls: "bad", html: `supervisor: ${esc(l.text.slice(l.text.indexOf(" ") + 1))}` })),
    ].sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
    const twice = nothingTwice ? "nothing was done twice" : `${plural(repeated.length, "step")} ran twice`;
    add({
      id: "plug", name: "Pull the plug", clip: 3, facts: ["restarts (event=resume)", "steps logged twice within one fix", "pull requests opened twice"],
      say: {
        long: `The crew stopped and resumed ${plural(resumes.length, "time")} tonight${plugPulls.length ? ", once from a kill minus nine while it waited for the gate" : ""}. Each time it went on from its last saved step, and ${twice}.`,
        short: `${plural(resumes.length, "restart")}${plugPulls.length ? ", one a kill minus nine" : ""}, and ${twice}.`,
      },
      html: (caption) => frame({ kicker: "Pull the plug", title: `${plural(resumes.length, "restart")}, <span class="${nothingTwice ? "ok" : "bad"}">${twice}</span>`, caption, mid: `
        <div class="card" style="margin-top:10px">${items.map((i) => logRow(i, i.cls)).join("")}</div>
        <div style="font-size:32px;margin-top:30px" class="dim">Checked in the log: no step of a fix logged twice, ${opened.length} pull requests opened, ${opened.length - prsTwice} different ones.</div>` }),
    });
  }

  if (lesson) {
    const others = stillOpen.length - 1;
    add({
      id: "lesson", name: "Honest lesson", facts: ["lesson fix", "changes rejected for missing the flagged line", "still open after merge"],
      say: {
        long: `PR ${lesson.merge.pr} merged, but SonarQube kept the issue open: the change missed the flagged line. Now the crew rejects any change that does not touch that line: ${plural(missedLine.length, "rejection")} tonight${others ? `, and ${plural(others, "other open issue")} went to a human` : ""}.`,
        short: `PR ${lesson.merge.pr} missed the flagged line, so the issue stayed open. Now such changes are rejected.`,
      },
      html: (caption) => frame({ kicker: "Honest lesson", title: `PR #${esc(lesson.merge.pr)} merged, but the issue stayed open`, caption, mid: `
        <div class="row" style="margin-top:10px">
          <div class="card" style="flex:1"><div class="dim" style="font-size:30px">${esc(lesson.pick.file)}, flagged line ${esc(lesson.pick.line)}</div>
            <div class="mono" style="font-size:34px;margin-top:20px">issue_status=<span class="bad">"${esc(lesson.confirm.issue_status)}"</span></div>
            <div class="mono" style="font-size:34px;margin-top:12px">${fixedOnMain.length ? `others: issue_status=<span class="ok">fixed</span> × ${fixedOnMain.length}` : ""}</div></div>
          <div class="card" style="flex:1"><div style="font-size:36px;font-weight:700" class="accent">Now: a change must touch the flagged line</div>
            <div style="font-size:32px;margin-top:20px;line-height:1.4">Rejected tonight: <b>${missedLine.length}</b>${missedLine.length ? ` <span class="mono dim" style="font-size:26px">(“${esc(missedLine[0].reason)}”)</span>` : ""}</div>
            ${others ? `<div style="font-size:32px;margin-top:16px;line-height:1.4">Still open after merge: <b class="bad">${stillOpen.length}</b> of ${merged.length}, all listed for a human in the morning report.</div>` : ""}</div></div>` }),
    });
  }

  add({
    id: "report", name: "The morning report", clip: 4, facts: [],
    say: { long: "At the end of the night, the Reporter writes the morning report. Every fact in it cites its log lines.", short: "The Reporter writes the morning report, citing the log." },
    html: (caption) => frame({ kicker: REPORT_REL, title: "The morning report", caption, mid: `<div class="card" style="max-height:100%;overflow:hidden">${markdown(reportTop)}</div>` }),
  });

  const gateText = mainGate ? gateWords(mainGate) : "not checked";
  add({
    id: "results", name: "Results and team", facts: ["hours", "fixes tried", "merged", "confirmed fixed by SonarQube", "restarts (event=resume)", "gate on main"],
    say: {
      long: `In ${hours.replace("h", " hours").replace("m", " minutes")}, the crew tried ${outcomes.length} fixes, merged ${merged.length}, SonarQube confirmed ${fixedOnMain.length} fixed, and the gate on main ${mainGate?.main_gate === "OK" ? "passed" : `is ${gateText}`}. Built by Large Language Squad with Tirion, Omega and SonarQube.`,
      short: `${outcomes.length} tried, ${merged.length} merged, ${fixedOnMain.length} confirmed fixed. Gate on main: ${mainGate?.main_gate ?? "not checked"}.`,
    },
    html: (caption) => centered({ caption, inner: `<div class="kicker">Results · night of ${esc(NIGHT)}</div>
      <div style="display:flex;width:100%;margin:36px 0">${stat(hours, "worked")}${stat(outcomes.length, "fixes tried")}${stat(merged.length, "merged", "ok")}${stat(fixedOnMain.length, "confirmed fixed", "ok")}${stat(resumes.length, "restarts survived", "warn")}</div>
      <div style="font-size:38px">SonarQube gate on main: <b class="${mainGate?.main_gate === "OK" ? "ok" : "bad"}">${esc(mainGate?.main_gate ?? "not checked")}</b>${mainGate?.failed_conditions ? ` <span class="dim" style="font-size:30px">(${esc(mainGate.failed_conditions)})</span>` : ""}</div>
      <div style="font-size:36px;margin-top:40px"><b>Large Language Squad:</b> ${TEAM.map(esc).join(" · ")}</div>
      <div style="font-size:32px;margin-top:18px" class="dim">Built with Tirion, Omega and SonarQube</div>
      <div style="font-size:38px;margin-top:22px" class="accent mono">${esc(PROJECT_URL.replace("https://", ""))}</div>` }),
  });

  return list;
}

// ---------- Rendering ----------
const ffmpeg = (args) => execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], { stdio: "inherit" });
const duration = (file) => Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file], { encoding: "utf8" }).trim());
const VIDEO = ["-r", String(FPS), "-c:v", "libx264", "-preset", "medium", "-crf", "18", "-pix_fmt", "yuv420p", "-profile:v", "high"];
const AUDIO_OUT = ["-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2"];

/**
 * Runs inside a loaded slide and returns its layout problems as text: an element whose content is wider than its
 * box (unless it truncates with an ellipsis on purpose), a box or line of text outside its parent, text in the
 * slide's side margins or off the slide, content cut off by overflow:hidden, and sibling boxes that overlap.
 */
function checkLayout({ margin }) {
  const T = 1;
  const problems = new Set();
  const style = (el) => getComputedStyle(el);
  const words = (s) => s.replace(/\s+/g, " ").trim();
  const short = (s) => (s.length > 70 ? `${s.slice(0, 69)}…` : s);
  const tag = (el) => `<${el.tagName.toLowerCase()}${el.className ? ` class="${el.className}"` : ""}>`;
  const name = (el) => (words(el.textContent ?? "") ? `"${short(words(el.textContent))}"` : tag(el));
  const isBox = (el) => !["inline", "none", "contents"].includes(style(el).display);
  const truncates = (el) => style(el).textOverflow === "ellipsis" && style(el).overflowX !== "visible";
  const truncated = (el) => { for (let e = el; e; e = e.parentElement) if (truncates(e)) return true; return false; };
  const shown = (r) => r.width > T && r.height > T;
  const inside = (r, o, t = T) => r.left >= o.left - t && r.right <= o.right + t && r.top >= o.top - t && r.bottom <= o.bottom + t;
  const W = document.documentElement.clientWidth;
  const H = document.documentElement.clientHeight;

  for (const el of [document.body, ...document.body.querySelectorAll("*")].filter(isBox)) {
    if (el.scrollWidth > el.clientWidth + T && !truncates(el)) problems.add(`${name(el)} is wider than its box: ${el.scrollWidth}px of content in ${el.clientWidth}px`);
    if (style(el).overflowY !== "visible" && el.scrollHeight > el.clientHeight + T) problems.add(`${name(el)} is cut off at the bottom: ${el.scrollHeight}px of content in ${el.clientHeight}px`);
    const rect = el.getBoundingClientRect();
    const parent = el.parentElement;
    if (el !== document.body && parent && shown(rect) && !truncated(parent) && !inside(rect, parent.getBoundingClientRect())) problems.add(`${name(el)} sits outside its parent ${tag(parent)}`);
    const kids = [...el.children].filter((c) => isBox(c) && shown(c.getBoundingClientRect()));
    for (let i = 0; i < kids.length; i++) {
      for (let j = i + 1; j < kids.length; j++) {
        const a = kids[i].getBoundingClientRect();
        const b = kids[j].getBoundingClientRect();
        if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > T && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > T) problems.add(`${name(kids[i])} overlaps ${name(kids[j])}`);
      }
    }
  }

  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!words(node.textContent) || truncated(node.parentElement)) continue;
    let container = node.parentElement;
    while (container && !isBox(container)) container = container.parentElement;
    const outer = container.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(node);
    for (const r of range.getClientRects()) {
      if (!shown(r)) continue;
      if (!inside(r, outer, 2)) { problems.add(`text "${short(words(node.textContent))}" runs outside its box ${tag(container)}`); break; }
      if (r.left < margin - 2 || r.right > W - margin + 2 || r.top < -2 || r.bottom > H + 2) { problems.add(`text "${short(words(node.textContent))}" runs into the ${margin}px side margin or off the slide`); break; }
    }
  }
  return [...problems];
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const freePort = () => new Promise((done, fail) => {
  const server = createServer().on("error", fail);
  server.listen(0, "127.0.0.1", () => { const { port } = server.address(); server.close(() => done(port)); });
});

/** One headless Firefox for the whole build, driven over WebDriver BiDi so each slide can be checked before its screenshot. */
async function launchFirefox() {
  rmSync(PROFILE, { recursive: true, force: true });
  mkdirSync(PROFILE, { recursive: true });
  writeFileSync(join(PROFILE, "user.js"), ["app.update.disabledForTesting", "browser.shell.checkDefaultBrowser", "datareporting.policy.dataSubmissionEnabled"]
    .map((pref, i) => `user_pref("${pref}", ${i === 0});`).join("\n"));
  const port = await freePort();
  const proc = spawn(FIREFOX, ["--headless", "--no-remote", "--profile", PROFILE, `--remote-debugging-port=${port}`, "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  const url = await new Promise((done, fail) => {
    const timer = setTimeout(() => fail(new Error(`Firefox did not start WebDriver BiDi in 60 s:\n${stderr}`)), 60_000);
    proc.stderr.on("data", (chunk) => {
      stderr += chunk;
      const found = stderr.match(/WebDriver BiDi listening on (ws:\/\/\S+)/);
      if (found) { clearTimeout(timer); done(found[1]); }
    });
    proc.on("exit", (code) => { clearTimeout(timer); fail(new Error(`Firefox exited (${code}) before WebDriver BiDi started:\n${stderr}`)); });
  });
  const ws = new WebSocket(`${url}/session`);
  await new Promise((done, fail) => { ws.onopen = done; ws.onerror = () => fail(new Error(`cannot connect to ${url}/session`)); });
  const pending = new Map();
  let nextId = 0;
  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    const call = pending.get(msg.id);
    if (!call) return;
    pending.delete(msg.id);
    if (msg.type === "error") call.fail(new Error(`${call.method}: ${msg.error}: ${msg.message}`));
    else call.done(msg.result);
  };
  const send = (method, params = {}) => new Promise((done, fail) => {
    const id = ++nextId;
    pending.set(id, { method, done, fail });
    ws.send(JSON.stringify({ id, method, params }));
  });
  await send("session.new", { capabilities: {} });
  const { contexts } = await send("browsingContext.getTree", { maxDepth: 0 });
  const context = contexts[0]?.context ?? (await send("browsingContext.create", { type: "tab" })).context;
  return {
    async render(htmlPath, { width, height, margin }) {
      await send("browsingContext.setViewport", { context, viewport: { width, height }, devicePixelRatio: 1 });
      await send("browsingContext.navigate", { context, url: pathToFileURL(htmlPath).href, wait: "complete" });
      const evaluated = await send("script.evaluate", {
        expression: `document.fonts.ready.then(() => JSON.stringify((${checkLayout})(${JSON.stringify({ margin })})))`,
        target: { context }, awaitPromise: true,
      });
      if (evaluated.type !== "success") throw new Error(`layout check crashed on ${htmlPath}: ${evaluated.exceptionDetails?.text}`);
      const { data } = await send("browsingContext.captureScreenshot", { context, origin: "viewport" });
      return { problems: JSON.parse(evaluated.result.value), png: Buffer.from(data, "base64") };
    },
    async close() {
      await Promise.race([send("browser.close").catch(() => {}), sleep(3000)]);
      ws.close();
      proc.kill();
    },
  };
}

let firefox;
/** Writes the slide, loads it, checks its layout, and saves its screenshot. Returns the PNG and any layout problems. */
async function screenshot(name, html, { width = W, height = H, margin = SIDE_MARGIN } = {}) {
  const htmlPath = join(SLIDES, `${name}.html`);
  const pngPath = join(SLIDES, `${name}.png`);
  writeFileSync(htmlPath, html);
  const { png, problems } = await firefox.render(htmlPath, { width, height, margin });
  writeFileSync(pngPath, png);
  return { png: pngPath, problems };
}

class LayoutError extends Error {}
const failOn = (problems) => {
  if (!problems.length) return;
  for (const p of problems) console.error(`layout: ${p}`);
  throw new LayoutError(`layout check failed: ${problems.length} problem${problems.length === 1 ? "" : "s"}`);
};

/** One scene: its narration, and a clip of its checked slide as long as the narration plus AUDIO_PAD. */
function renderScene(scene, index, text, png) {
  const aiff = join(AUDIO, `${scene.id}.aiff`);
  execFileSync("say", ["-v", VOICE, "-o", aiff, text]);
  const seconds = Number((duration(aiff) + AUDIO_PAD).toFixed(2));
  const out = join(SEGMENTS, `${String(index).padStart(2, "0")}-${scene.id}.mp4`);
  ffmpeg(["-loop", "1", "-framerate", String(FPS), "-i", png, "-i", aiff,
    "-filter_complex", `[0:v]scale=${W}:${H},setsar=1,fade=t=in:st=0:d=0.3,fade=t=out:st=${(seconds - 0.3).toFixed(2)}:d=0.3,format=yuv420p[v];[1:a]aresample=48000,apad[a]`,
    "-map", "[v]", "-map", "[a]", "-t", String(seconds), ...VIDEO, ...AUDIO_OUT, out]);
  return { out, seconds, text };
}

function findClip(n) {
  if (!existsSync(CLIP_DIR)) return null;
  const name = readdirSync(CLIP_DIR).filter((f) => f.startsWith(`0${n}-`) && f.toLowerCase().endsWith(".mov")).sort()[0];
  return name ? join(CLIP_DIR, name) : null;
}

let labelPng;
/** A real screen recording: scaled and padded to 1920x1080, at most CLIP_MAX seconds, muted, labelled. */
async function renderClip(path, index) {
  if (!labelPng) {
    const label = await screenshot("label", page(`<div style="width:560px;height:84px;background:#000;border:4px solid #ffa040;border-radius:14px;display:flex;align-items:center;justify-content:center;font-size:34px;font-weight:700">● real screen recording</div>`, 560, 84), { width: 560, height: 84, margin: 0 });
    failOn(label.problems.map((p) => `clip label: ${p}`));
    labelPng = label.png;
  }
  const seconds = Number(Math.min(CLIP_MAX, duration(path)).toFixed(2));
  const out = join(SEGMENTS, `${String(index).padStart(2, "0")}-clip.mp4`);
  ffmpeg(["-t", String(seconds), "-i", path, "-loop", "1", "-i", labelPng, "-f", "lavfi", "-t", String(seconds), "-i", "anullsrc=r=48000:cl=stereo",
    "-filter_complex", `[0:v]fps=${FPS},scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1[c];[c][1:v]overlay=40:40,format=yuv420p[v]`,
    "-map", "[v]", "-map", "2:a", "-t", String(seconds), ...VIDEO, ...AUDIO_OUT, out]);
  return { out, seconds };
}

async function build(variant) {
  rmSync(WORK, { recursive: true, force: true });
  for (const dir of [SLIDES, SEGMENTS, AUDIO, CHECK]) mkdirSync(dir, { recursive: true });
  labelPng = null;
  const list = scenes();

  // Every slide first, each checked in the browser, so a layout problem fails the build before any encoding.
  const slides = [];
  const problems = [];
  for (const [i, scene] of list.entries()) {
    const text = scene.say[variant];
    const shot = await screenshot(scene.id, scene.html(text));
    problems.push(...shot.problems.map((p) => `scene ${i + 1} (${scene.name}): ${p}`));
    copyFileSync(shot.png, join(CHECK, `${String(i + 1).padStart(2, "0")}-${scene.id}.png`));
    slides.push({ text, png: shot.png });
  }
  failOn(problems);
  console.log(`layout check passed on all ${list.length} slides (${CHECK})`);

  const parts = [];
  const played = [];
  for (const [i, scene] of list.entries()) {
    const done = renderScene(scene, parts.length, slides[i].text, slides[i].png);
    parts.push(done.out);
    const entry = { n: i + 1, scene, ...done, clip: null };
    const clip = scene.clip && findClip(scene.clip);
    if (clip) {
      const c = await renderClip(clip, parts.length);
      parts.push(c.out);
      entry.clip = { path: clip, seconds: c.seconds };
    }
    played.push(entry);
  }
  const segmentList = join(WORK, "segments.txt");
  writeFileSync(segmentList, parts.map((p) => `file '${p}'`).join("\n"));
  const final = join(OUT, `night-crew-demo-${NIGHT}.mp4`);
  ffmpeg(["-f", "concat", "-safe", "0", "-i", segmentList, "-c", "copy", "-movflags", "+faststart", final]);
  return { final, played, length: duration(final) };
}

const clock = (s) => `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, "0")}`;

function writeScript({ played, length }, variant) {
  const lines = [`# Demo video script: night of ${NIGHT}`, "",
    `- Video: \`docs/demo/video/out/night-crew-demo-${NIGHT}.mp4\`, ${clock(length)} (limit ${clock(MAX_SECONDS)}), ${W}x${H}, ${FPS} fps, H.264 + AAC`,
    `- Voice: macOS \`say -v ${VOICE}\`, normal speed; ${variant} narration. Each scene lasts as long as its narration plus ${AUDIO_PAD} s.`,
    `- Sources: \`${LOG_REL}\`, \`${supervisorLines.length ? SUPERVISOR_REL : `${SUPERVISOR_REL} (missing)`}\`, \`${REPORT_REL}\`, GitHub PRs in \`${DATA_REL}/\``,
    `- Built by \`docs/demo/video/build.mjs\`; nothing on a slide is typed in.`, "", "## Scenes", ""];
  for (const p of played) {
    lines.push(`### ${p.n}. ${p.scene.name} (${p.seconds.toFixed(1)} s)`, "", `> ${p.text}`, "");
    for (const name of p.scene.facts) {
      const f = sources.get(name);
      if (f) lines.push(`- ${name}: **${f.value}**, from ${f.where}`);
    }
    if (p.clip) lines.push(`- Then clip \`${p.clip.path.slice(ROOT.length + 1)}\` (${p.clip.seconds.toFixed(1)} s, muted)`);
    if (p.scene.facts.length || p.clip) lines.push("");
  }
  lines.push("## Every number and where it comes from", "");
  for (const [name, f] of sources) lines.push(`- ${name}: **${f.value}**, from ${f.where}`);
  if (lesson) lines.push(`- The rule that rejects such changes: \`src/agents/fixer.js\` (\`change missed the flagged line\`)`);
  writeFileSync(join(OUT, `script-${NIGHT}.md`), `${lines.join("\n")}\n`);
}

// ---------- Build, and shorten the narration if the video is too long ----------
let variant = "long";
let result;
let layoutFailed = false;
firefox = await launchFirefox();
try {
  result = await build(variant);
  if (result.length > MAX_SECONDS) {
    console.log(`${clock(result.length)} is over ${clock(MAX_SECONDS)}; building again with the short narration`);
    variant = "short";
    result = await build(variant);
  }
} catch (error) {
  if (!(error instanceof LayoutError)) throw error;
  console.error(error.message);
  layoutFailed = true;
} finally {
  await firefox.close();
}
if (layoutFailed) process.exit(1);
writeScript(result, variant);
console.log(`${result.final}\nlength ${clock(result.length)} (${result.length.toFixed(2)} s), voice ${VOICE}, ${variant} narration`);
for (const p of result.played) {
  console.log(`${String(p.n).padStart(2)}. ${p.scene.name.padEnd(20)} ${p.seconds.toFixed(1).padStart(5)} s${p.clip ? `  + clip ${p.clip.path.split("/").at(-1)} ${p.clip.seconds.toFixed(1)} s` : ""}`);
}
console.log(join(OUT, `script-${NIGHT}.md`));
if (result.length > MAX_SECONDS) {
  console.error(`still ${clock(result.length)}, over ${clock(MAX_SECONDS)}`);
  process.exitCode = 1;
}
