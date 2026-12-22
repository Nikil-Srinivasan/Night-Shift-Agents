// npm run demo:plug-pull: runs the real crew against local stand-ins for GitHub, SonarQube and Tirion,
// pulls the plug (SIGKILL) in the middle of run_tirion and again right after a pull request is merged,
// restarts it each time, and shows that nothing was done twice. It needs no accounts and no network.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { parseLine } from "../src/core/log.js";
import { startServices } from "../test/fake-services.js";
import { gitIn, sonarIssue } from "../test/helpers.js";

const TEST = join(import.meta.dirname, "..", "test");
const ISSUES = ["A", "B"];
const ENV = [
  "SONAR_TOKEN=fake-sonar",
  "SONAR_ORG=org",
  "SONAR_PROJECT_KEY=proj",
  "SONAR_REGION=eu",
  "GITHUB_TOKEN=fake-github",
  "TARGET_REPO=owner/shop",
  "TARGET_TEST_COMMAND='test -s cart.js'",
].join("\n");

const say = (text) => console.log(text);

/** A target repo with one file, as a bare remote the fake GitHub merges into. */
function makeTarget(root) {
  writeFileSync(join(root, ".env"), ENV);
  const source = join(root, "source");
  const remote = join(root, "remote.git");
  mkdirSync(source);
  gitIn(source, "init", "-q", "-b", "trunk");
  writeFileSync(join(source, "cart.js"), "export const total = 1;\n");
  gitIn(source, "add", ".");
  gitIn(source, "commit", "-qm", "init");
  gitIn(root, "clone", "-q", "--bare", source, remote);
  return remote;
}

/** One log line, shortened for the screen. */
function show(run, line) {
  const entry = parseLine(line);
  if (!entry) return say(`  [run ${run}] ${line}`);
  const { time, seq, agent, step, issue, status, event, from, to, message, reason, pr } = entry;
  const what = step
    ? [agent?.padEnd(10), step.padEnd(16), issue && `issue=${issue}`, status && `status=${status}`, pr && `pr=${pr}`]
    : [`event=${event}`, from && `from=${from} to=${to}`, issue && `issue=${issue}`, message, reason && `reason=${reason}`];
  return say(`  [run ${run}] ${time.slice(11, 19)} #${seq} ${what.filter(Boolean).join(" ")}`);
}

const lineCount = (path) => (existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").length : 0);

const root = realpathSync(mkdtempSync(join(tmpdir(), "night-crew-demo-")));
const remote = makeTarget(root);
const calls = join(root, "tirion-calls.jsonl");
const plugs = ["in the middle of run_tirion", "right after the pull request was merged"];
let child = null;
let pulled = null;
const pull = (when) => {
  if (pulled || !plugs.includes(when) || !child) return false;
  pulled = when;
  plugs.splice(plugs.indexOf(when), 1);
  child.kill("SIGKILL");
  return true;
};

// A merge is made on GitHub, and the night dies before it hears back.
const services = await startServices({
  remote,
  issues: ISSUES.map((key) => sonarIssue(key, { component: "proj:cart.js" })),
  onWrite: (route) => route === "PUT /pulls/N/merge" && pull("right after the pull request was merged"),
});

say("Pull-the-plug demo: the real crew, with GitHub, SonarQube and Tirion played by local stand-ins.");
say(`Target: ${ISSUES.length} SonarQube issues in a throwaway repo. Working folder: ${root}\n`);

const ends = [];
try {
  for (let run = 1; run <= 4; run += 1) {
    say(run === 1 ? "Starting the night." : `Starting it again (run ${run}).`);
    pulled = null;
    const tirion = [process.execPath, join(TEST, "fake-tirion.js"), "marks-slowly", calls];
    child = spawn(process.execPath, [join(TEST, "crew-child.js"), root, services.url, remote, ...tirion], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let errors = "";
    child.stderr.on("data", (text) => {
      errors += text;
    });
    createInterface({ input: child.stdout }).on("line", (line) => show(run, line));
    // Tirion records each call as it starts. The first one is cut off while it is still working.
    const callsBefore = lineCount(calls);
    const watch = setInterval(() => {
      if (lineCount(calls) > callsBefore) pull("in the middle of run_tirion");
    }, 20);
    const [code, signal] = await once(child, "close");
    clearInterval(watch);
    ends.push(signal ?? code);
    if (signal === "SIGKILL") {
      say(`  *** Plug pulled ${pulled}: SIGKILL, no chance to clean up. ***\n`);
      continue;
    }
    if (code !== 0) throw new Error(`The night failed (exit ${code}):\n${errors}`);
    say("  The night finished.\n");
    break;
  }

  const logs = readdirSync(join(root, "runs")).filter((name) => name.startsWith("night-shift-"));
  const log = logs.map((name) => readFileSync(join(root, "runs", name), "utf8")).join("");
  say("Where each restart continued, from the log:");
  for (const line of log.split("\n").filter((text) => text.includes("event=resume"))) say(`  ${line}`);

  const count = (route) => services.writes.filter((write) => write === route).length;
  const prs = count("POST /pulls");
  const merges = count("PUT /pulls/N/merge");
  const tirionCalls = lineCount(calls);
  const onMain = gitIn(remote, "show", "trunk:cart.js");
    // The cut-off Tirion run never finished, so it runs again; everything that finished happens once.
    // Each fix costs one Tirion run, and each reviewed pull request one more.
    const problems = [
      ends.length !== 3 || ends.slice(0, 2).some((end) => end !== "SIGKILL") ? `the runs ended ${ends.join(", ")}` : null,
      prs !== ISSUES.length ? `${prs} pull requests for ${ISSUES.length} issues` : null,
      merges !== ISSUES.length ? `${merges} merges for ${ISSUES.length} issues` : null,
      tirionCalls !== 2 * ISSUES.length + 1 ? `${tirionCalls} Tirion calls, expected ${2 * ISSUES.length + 1}` : null,
      onMain !== "export const total = 1;\n// A\n// B" ? `main holds ${JSON.stringify(onMain)}` : null,
    ].filter(Boolean);
  if (problems.length > 0) throw new Error(`Something was done twice or not at all: ${problems.join("; ")}`);
  say("");
  say(`Morning report: ${join(root, "reports")}`);
  say(`nothing done twice: ${prs} PRs, ${merges} merges, ${tirionCalls} Tirion calls`);
  say(`(${ISSUES.length} issues; the Tirion run the plug cut off never finished, so it ran once more.)`);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  child?.kill("SIGKILL");
  services.close();
}
