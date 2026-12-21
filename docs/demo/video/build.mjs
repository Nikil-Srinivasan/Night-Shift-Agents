// Builds the demo video from the night's real log, report, pull requests and test output.
// Each scene is an HTML slide that headless Firefox turns into a PNG; ffmpeg animates and joins them.
// Run from the repo root: node docs/demo/video/build.mjs
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseLine } from "../../../src/core/log.js";

const ROOT = resolve(import.meta.dirname, "../../..");
const HERE = import.meta.dirname;
const DATA = join(HERE, "data");
const OUT = join(HERE, "out");
const SLIDES = join(OUT, "slides");
const CLIPS = join(OUT, "clips");
const FIREFOX = "/Applications/Firefox.app/Contents/MacOS/firefox";
const W = 1920;
const H = 1080;
const FPS = 30;
const VIEW_TOP = 170; // Where scrolling content sits inside the frame.
const VIEW_H = 730;

const read = (path) => readFileSync(path, "utf8");
const esc = (text) => String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const ist = (iso) => new Date(Date.parse(iso) + 5.5 * 3_600_000).toISOString().slice(11, 19);

const CSS = `
* { box-sizing: border-box; }
html, body { margin: 0; background: #0b0b0a; color: #f2f0ea; font-family: -apple-system, "SF Pro Display", Helvetica, sans-serif; }
.frame { width: ${W}px; height: ${H}px; position: relative; overflow: hidden; }
.glow { background: radial-gradient(ellipse 70% 55% at 50% 115%, rgba(255,138,31,0.22), rgba(255,138,31,0) 70%), #0b0b0a; }
.top { position: absolute; top: 0; left: 0; right: 0; height: ${VIEW_TOP - 20}px; padding: 34px 80px 0; }
.kicker { color: #ff8a1f; font-family: Menlo, "SF Mono", monospace; font-size: 22px; letter-spacing: 2px; text-transform: uppercase; }
.kicker::before { content: ""; display: block; width: 64px; height: 4px; background: #ff8a1f; margin-bottom: 14px; }
.center .kicker::before { margin: 0 auto 14px; }
.title { font-size: 52px; font-weight: 700; margin-top: 8px; }
.caption { position: absolute; left: 0; right: 0; bottom: 0; height: 150px; background: #161614; border-top: 2px solid #2a2a26; border-left: 6px solid #ff8a1f;
  display: flex; align-items: center; justify-content: center; text-align: center; font-size: 40px; font-weight: 600; padding: 0 80px; }
.mid { position: absolute; top: ${VIEW_TOP}px; left: 80px; right: 80px; height: ${VIEW_H}px; }
.mono, code, pre { font-family: Menlo, "SF Mono", monospace; }
.ok { color: #3ddc97; } .bad { color: #ff5a4e; } .ev { color: #ffc24a; } .dim { color: #8a877f; } .accent { color: #ff8a1f; }
.card { background: #161614; border: 2px solid #2a2a26; border-radius: 16px; padding: 28px 36px; }
.big { font-size: 120px; font-weight: 800; line-height: 1; }
`;

const page = (body, height = H) =>
  `<!doctype html><html><head><meta charset="utf-8"><style>${CSS} body{width:${W}px;height:${height}px;overflow:hidden}</style></head><body>${body}</body></html>`;

/** A full frame: heading at the top, caption at the bottom, anything in the middle. */
const frame = ({ kicker, title, caption, mid = "" }) =>
  page(`<div class="frame">
    <div class="top"><div class="kicker">${kicker}</div><div class="title">${title}</div></div>
    <div class="mid">${mid}</div>
    <div class="caption">${caption}</div></div>`);

function screenshot(name, html, height = H) {
  const htmlPath = join(SLIDES, `${name}.html`);
  const pngPath = join(SLIDES, `${name}.png`);
  writeFileSync(htmlPath, html);
  execFileSync(FIREFOX, ["--headless", "--no-remote", "--profile", join(OUT, "profile"),
    `--window-size=${W},${height}`, "--screenshot", pngPath, `file://${htmlPath}`], { stdio: "ignore" });
  return pngPath;
}

const ffmpeg = (args) => execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], { stdio: "inherit" });
const ENCODE = ["-r", String(FPS), "-c:v", "libx264", "-preset", "medium", "-crf", "18", "-pix_fmt", "yuv420p"];
const fades = (seconds) => `fade=t=in:st=0:d=0.4,fade=t=out:st=${seconds - 0.4}:d=0.4`;

const clips = [];

/** A still scene. */
function still(name, html, seconds) {
  const png = screenshot(name, html);
  const out = join(CLIPS, `${String(clips.length).padStart(2, "0")}-${name}.mp4`);
  ffmpeg(["-loop", "1", "-t", String(seconds), "-i", png, "-vf", `scale=${W}:${H},${fades(seconds)}`, ...ENCODE, out]);
  clips.push(out);
}

/** A scene whose middle scrolls from top to bottom, after a short pause at each end. */
function scrolling(name, { kicker, title, caption, content, contentHeight, seconds }) {
  const background = screenshot(`${name}-frame`, frame({ kicker, title, caption }));
  const tallHeight = Math.max(contentHeight, VIEW_H);
  const tall = screenshot(`${name}-content`, page(`<div style="padding:0 80px">${content}</div>`, tallHeight), tallHeight);
  const travel = tallHeight - VIEW_H;
  const hold = 1.5;
  const speed = travel / Math.max(1, seconds - 2 * hold);
  const y = `min(${travel}\\,max(0\\,(t-${hold})*${speed.toFixed(3)}))`;
  const out = join(CLIPS, `${String(clips.length).padStart(2, "0")}-${name}.mp4`);
  ffmpeg(["-loop", "1", "-t", String(seconds), "-i", background, "-loop", "1", "-t", String(seconds), "-i", tall,
    "-filter_complex", `[1:v]scale=${W}:${tallHeight},crop=${W}:${VIEW_H}:0:'${y}'[c];[0:v]scale=${W}:${H}[b];[b][c]overlay=0:${VIEW_TOP},${fades(seconds)}`,
    ...ENCODE, out]);
  clips.push(out);
}

// ---------- The real material ----------
const logLines = read(join(ROOT, "runs/night-shift-2026-12-20.log")).trimEnd().split("\n");
const nightStart = logLines.findIndex((line) => / seq=1 event=start /.test(line) && line.startsWith("2026-12-20T15"));
const night = logLines.slice(nightStart);
const entries = night.map(parseLine);
const first = entries[0];
const last = entries.at(-1);
const unattendedMin = Math.floor((Date.parse(last.time) - Date.parse(first.time)) / 60_000);
const unattended = `${Math.floor(unattendedMin / 60)}h ${unattendedMin % 60}m`;
const outcomes = entries.filter((e) => e.step === "record_outcome");
const merged = outcomes.filter((e) => e.outcome === "merged");
const gaveUp = outcomes.filter((e) => e.outcome === "failed");
const pulls = JSON.parse(read(join(DATA, "pulls.json"))).filter((p) => p.merged_at).sort((a, b) => a.number - b.number);
const pr2Files = JSON.parse(read(join(DATA, "pr2-files.json")));
const pr2Check = JSON.parse(read(join(DATA, "pr2-checks.json"))).check_runs.find((r) => /SonarCloud/.test(r.name));
const resumeTest = read(join(DATA, "resume-test.txt")).trimEnd().split("\n");
const report = read(join(ROOT, "reports/morning-2026-12-20.md"));
const commits = execFileSync("git", ["log", "--reverse", "--format=%ad|%s", "--date=format:%d %b %H:%M"], { cwd: ROOT, encoding: "utf8" })
  .trimEnd().split("\n");

/** One log line as shown on screen: IST time, then the raw fields without the long message. */
function logRow(line, { highlight = false } = {}) {
  const entry = parseLine(line);
  if (!entry) return "";
  const rest = line.slice(line.indexOf(" ") + 1).replace(/ message="(?:[^"\\]|\\.)*"/, "");
  const cut = rest.length > 150 ? `${rest.slice(0, 149)}…` : rest;
  const cls = entry.event ? "ev" : entry.status === "failed" ? "bad" : entry.status === "ok" ? "" : "dim";
  const colored = esc(cut).replace(/status=ok/, '<span class="ok">status=ok</span>').replace(/status=failed/, '<span class="bad">status=failed</span>')
    .replace(/outcome=merged/, '<span class="ok">outcome=merged</span>').replace(/(pr=\d+)/, '<span class="accent">$1</span>');
  const bg = highlight ? "background:rgba(255,138,31,0.14);box-shadow:inset 4px 0 0 #ff8a1f;margin-left:-16px;padding-left:16px;" : "";
  return `<div class="mono ${cls}" style="font-size:21px;line-height:34px;white-space:pre;${bg}"><span class="dim">${ist(entry.time)} IST  </span>${colored}</div>`;
}

/** Just enough Markdown for the morning report. */
function markdown(text) {
  const inline = (s) => esc(s)
    .replace(/\[([^\]]+)\]\((https?:[^)]+)\)/g, '<span class="accent">$1</span>')
    .replace(/`([^`]+)`/g, '<code style="background:#22221f;padding:2px 8px;border-radius:6px;font-size:0.85em">$1</code>');
  return text.split("\n").map((line) => {
    if (line.startsWith("# ")) return `<div style="font-size:46px;font-weight:700;margin:10px 0 18px">${inline(line.slice(2))}</div>`;
    if (line.startsWith("## ")) return `<div style="font-size:36px;font-weight:700;margin:30px 0 10px;border-bottom:2px solid #2a2a26;padding-bottom:8px">${inline(line.slice(3))}</div>`;
    if (line.startsWith("- ")) return `<div style="font-size:25px;line-height:38px;margin:8px 0 8px 30px;text-indent:-24px">• ${inline(line.slice(2))}</div>`;
    return line ? `<div style="font-size:25px;line-height:38px;margin:8px 0" class="dim">${inline(line)}</div>` : "";
  }).join("");
}

// ---------- Build ----------
rmSync(OUT, { recursive: true, force: true });
for (const dir of [SLIDES, CLIPS, join(OUT, "profile")]) mkdirSync(dir, { recursive: true });

// 1. Title
still("title", page(`<div class="frame glow center" style="display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center">
  <div class="kicker">Night Shift hackathon · WeMakeDevs</div>
  <div style="font-size:96px;font-weight:800;margin:24px 0">Tech Debt Night Crew</div>
  <div style="font-size:42px" class="dim">Four Omega agents fix SonarQube issues overnight.<br>Tirion writes every fix. The quality gate decides what merges.</div>
  </div>`), 6);

// 2. The crew
const agent = (name, job, color) => `<div class="card" style="flex:1;border-color:${color}"><div style="font-size:44px;font-weight:700;color:${color}">${name}</div><div style="font-size:28px;line-height:40px;margin-top:14px">${job}</div></div>`;
const node = (label, color) => `<div class="mono" style="border:2px solid ${color};color:${color};border-radius:10px;padding:10px 20px;font-size:24px;white-space:nowrap">${label}</div>`;
const arrow = `<div class="dim" style="font-size:30px;padding:0 12px">→</div>`;
const flow = `<div style="display:flex;align-items:center;justify-content:center;margin-top:56px">
    ${node("SonarQube issues", "#8a877f")}${arrow}${node("Scout", "#ff8a1f")}${arrow}
    <div style="position:relative">${node("Fixer", "#ffc24a")}
      <div style="position:absolute;top:100%;left:50%;transform:translateX(-50%);display:flex;flex-direction:column;align-items:center">
        <div class="dim" style="font-size:26px;line-height:34px">⇅</div>${node("Tirion", "#f2f0ea")}</div></div>
    ${arrow}${node("Gatekeeper", "#3ddc97")}${arrow}
    <div style="display:flex;flex-direction:column;align-items:center;margin:0 14px">
      <div style="width:56px;height:56px;transform:rotate(45deg);border:3px solid #ff8a1f;background:rgba(255,138,31,0.18)"></div>
      <div class="mono accent" style="font-size:20px;margin-top:14px;position:absolute;transform:translateY(52px)">quality gate</div></div>
    ${arrow}${node("merge / close", "#3ddc97")}${arrow}${node("Reporter", "#ff7a8a")}
  </div>`;
still("crew", frame({
  kicker: "How it works", title: "One issue at a time, one Omega workflow per fix",
  caption: "Omega saves a checkpoint after every step, so a crash never repeats finished work",
  mid: `<div style="display:flex;gap:28px;margin-top:40px">
    ${agent("Scout", "Reads open SonarQube Cloud issues and picks the most severe, smallest one", "#ff8a1f")}
    ${agent("Fixer", "Makes a branch, hands the issue to Tirion, runs the tests, commits only if they pass", "#ffc24a")}
    ${agent("Gatekeeper", "Opens a PR, waits for the SonarQube quality gate, merges on a pass, closes otherwise", "#3ddc97")}
    ${agent("Reporter", "Writes the morning report. Every fact cites its log lines", "#ff7a8a")}
  </div>
  ${flow}`,
}), 12);

// 3. Built with Tirion
const tirionCall = read(join(ROOT, "src/tools/tirion.js")).split("\n");
const callStart = tirionCall.findIndex((l) => l.includes("...firstArgs,") && tirionCall[tirionCall.indexOf(l) + 1]?.includes("--prompt"));
const snippet = tirionCall.slice(callStart, callStart + 12).map((l) => esc(l.replace(/^ {8}/, ""))).join("\n");
still("tirion", frame({
  kicker: "Built with Tirion", title: "Tirion wrote this repo, and writes every fix at night",
  caption: `${commits.length} commits, written from the team's prompts in Tirion · src/tools/tirion.js runs it headless`,
  mid: `<div style="display:flex;gap:40px;height:100%">
    <div class="card" style="flex:1.1;overflow:hidden"><div class="dim" style="font-size:24px;margin-bottom:12px">git log, oldest first</div>
      ${commits.map((c) => { const [d, s] = c.split("|"); return `<div class="mono" style="font-size:19px;line-height:29px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis"><span class="dim">${esc(d)}</span>  ${esc(s)}</div>`; }).join("")}</div>
    <div class="card" style="flex:1"><div class="dim" style="font-size:24px;margin-bottom:12px">How the Fixer calls Tirion</div>
      <pre style="font-size:23px;line-height:36px;margin:0"><span class="accent">tirion</span>\n${snippet}</pre>
      <div style="font-size:24px;margin-top:16px" class="dim">It can never stop to ask a person: anything that would ask fails the run.</div></div>
  </div>`,
}), 14);

// 4. Clock out
still("clockout", page(`<div class="frame glow center" style="display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center">
  <div class="kicker">Clock out</div>
  <div style="font-size:80px;font-weight:800;margin:24px 0">20 Dec · ${ist(first.time).slice(0, 5)} IST</div>
  <div style="font-size:42px" class="dim">The night starts on a free local model (gpt-oss-20b).<br>Up to 8 fixes, one an hour. Then nobody touches it.</div></div>`), 6);

// 5. The whole night's log
scrolling("log", {
  kicker: "runs/night-shift-2026-12-20.log", title: `The real night log: ${ist(first.time).slice(0, 5)} → ${ist(last.time).slice(0, 5)} IST`,
  caption: `${unattended} unattended · ${outcomes.length} issues tried · ${merged.length} merged · ${gaveUp.length} given up (scrolled fast)`,
  content: night.map((line) => logRow(line)).join(""), contentHeight: night.length * 34 + 40, seconds: 30,
});

// 6. One fix up close
const fixLines = night.filter((line) => line.includes("issue=AaKPZmvpd-j9UU8pCF8I"));
const diff = pr2Files[0].patch.split("\n").filter((l) => /^[-+]/.test(l)).map((l) =>
  `<div class="mono ${l.startsWith("+") ? "ok" : "bad"}" style="font-size:24px;line-height:38px;white-space:pre">${esc(l)}</div>`).join("");
still("onefix", frame({
  kicker: "One fix, start to finish", title: "javascript:S7773 in src/plugin/timezone/index.js",
  caption: "Picked → branch → Tirion → tests pass → commit → PR #2 → gate OK → merged → fixed on main: 3 minutes",
  mid: `${fixLines.map((line) => logRow(line, { highlight: /run_tirion|wait_for_gate|merge_pr/.test(line) })).join("")}
    <div class="card" style="margin-top:28px"><div class="dim" style="font-size:24px;margin-bottom:8px">Tirion's change (PR #2, ${esc(pr2Files[0].filename)})</div>${diff}</div>`,
}), 16);

// 7. The gate
still("gate", frame({
  kicker: "Nothing merges unless SonarQube passes it", title: "6 pull requests, all merged with a passing quality gate",
  caption: `On PR #2: “${esc(pr2Check.name)}: ${esc(pr2Check.output.title)}” (from the GitHub API)`,
  mid: `<div class="card">${pulls.map((p) => `<div style="display:flex;align-items:center;gap:24px;font-size:28px;line-height:62px;border-bottom:1px solid #2a2a26">
      <span style="background:#ff8a1f;color:#0b0b0a;font-weight:700;border-radius:30px;padding:2px 22px;font-size:24px;line-height:44px">Merged</span>
      <span class="accent" style="width:80px">#${p.number}</span><span style="flex:1">${esc(p.title)}</span>
      <span class="ok">✔ Quality Gate passed</span><span class="dim mono" style="font-size:22px">${ist(p.merged_at).slice(0, 5)} IST</span></div>`).join("")}</div>
    <div class="dim" style="font-size:26px;margin-top:22px">PR #1 is from the supervised run that afternoon. The 3 fixes that failed never left the laptop: nothing was pushed.</div>`,
}), 14);

// 8. A real restart
const afternoon = logLines.slice(0, nightStart);
const resumeAt = afternoon.findIndex((line) => line.includes("event=resume"));
still("restart", frame({
  kicker: "Pull the plug", title: "A real restart, in the afternoon's supervised run",
  caption: "The process stopped right after opening PR #1. On restart it carried on at wait_for_gate: no second branch, no second PR",
  mid: `<div style="margin-top:40px">${afternoon.slice(resumeAt - 3, resumeAt + 4).map((line) => logRow(line, { highlight: line.includes("event=resume") })).join("")}</div>`,
}), 12);

// 9. The kill -9 test
scrolling("killtest", {
  kicker: "node --test test/resume.test.js", title: "SIGKILL inside every step, then start again",
  caption: "A real process is killed mid-step and restarted: only the interrupted step runs again · 30 of 30 pass",
  content: resumeTest.map((line) => `<div class="mono ${line.startsWith("✔") ? "ok" : "dim"}" style="font-size:24px;line-height:38px;white-space:pre">${esc(line)}</div>`).join(""),
  contentHeight: resumeTest.length * 38 + 40, seconds: 14,
});

// 10. Morning report
const reportHtml = markdown(report);
scrolling("report", {
  kicker: "reports/morning-2026-12-20.md", title: "The morning report, written by the Reporter agent",
  caption: "Every line cites the log lines it came from, and it lists what went wrong",
  content: `<div class="card">${reportHtml}</div>`, contentHeight: 1700, seconds: 18,
});

// 11. Results
const stat = (n, label, cls = "") => `<div style="text-align:center;flex:1"><div class="big ${cls}">${n}</div><div style="font-size:32px;margin-top:12px" class="dim">${label}</div></div>`;
still("results", page(`<div class="frame glow center" style="display:flex;flex-direction:column;justify-content:center;padding:0 100px">
  <div class="kicker" style="text-align:center">Good morning</div>
  <div style="display:flex;margin:50px 0">${stat(unattended, "unattended")}${stat(outcomes.length, "issues tried")}${stat(merged.length, "merged", "ok")}${stat(gaveUp.length, "given up, with reasons", "bad")}</div>
  <div style="text-align:center;font-size:36px">SonarQube quality gate on main: <span class="ok">passed</span> · local model: $0</div>
  <div style="text-align:center;font-size:34px;margin-top:50px" class="accent">github.com/Nikil-Srinivasan/Night-Shift-Agents</div>
  <div style="text-align:center;font-size:28px;margin-top:16px" class="dim">Built with Tirion · runs on Omega · checked by SonarQube</div></div>`), 10);

const list = join(OUT, "clips.txt");
writeFileSync(list, clips.map((c) => `file '${c}'`).join("\n"));
const final = join(OUT, "night-shift-demo.mp4");
ffmpeg(["-f", "concat", "-safe", "0", "-i", list, "-c", "copy", "-movflags", "+faststart", final]);
console.log(final);
