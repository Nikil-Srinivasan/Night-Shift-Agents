// Stands in for the Tirion CLI: node fake-tirion.js <scenario> <calls file> <Tirion's arguments>
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { GIT } from "./git-path.js";

const [scenario, callsFile, ...args] = process.argv.slice(2);
const valueOf = (flag) => args[args.indexOf(flag) + 1];
const fixed = "export const total = (items) => items.length;\n";

if (args[0] === "sessions") {
  // Like the real one, it knows a session only in the folder it ran in, here the target's clone.
  if (scenario === "no-cost" || !existsSync("cart.js")) process.exit(3);
  const cost = { estimated_usd_micros: 250_000, pricing_coverage_unknown: scenario === "partial-cost" };
  console.log(JSON.stringify({ data: { metadata: { cost } } }));
  process.exit(0);
}

const firstCall = !existsSync(callsFile);
appendFileSync(callsFile, `${JSON.stringify({ args, cwd: process.cwd(), env: process.env, stdin: readFileSync(0, "utf8") })}\n`);

const prompt = valueOf("--prompt") ?? "";

// Declared, not a const arrow: a review run answers before the scenarios below are built.
function finish(code, classification, error, modelSteps = 3, structured = undefined, text = undefined) {
  const result = {
    exit_code: code,
    exit_classification: classification,
    error,
    model_steps: modelSteps,
    ...(structured !== undefined && { structured_output: structured }),
    // The real CLI always writes the run's last answer; the crew reads it for the pull request's description.
    ...(text !== undefined && { final_text: text }),
  };
  writeFileSync(valueOf("--result-file"), JSON.stringify(result));
  process.exit(code);
}

const scenarios = {
  nothing: () => {},
  // A different change for each issue.
  marks: () => appendFileSync("cart.js", `// ${/Issue key: (\S+)/.exec(valueOf("--prompt"))[1]}\n`),
  // As `marks`, but on line 2, the line the Fixer's test issue flags, so the flagged-line check accepts it.
  "marks-line-2": () => {
    const lines = readFileSync("cart.js", "utf8").split("\n");
    lines[1] = `${lines[1]} // ${/Issue key: (\S+)/.exec(valueOf("--prompt"))[1]}`;
    writeFileSync("cart.js", lines.join("\n"));
  },
  // As `marks-line-2`, and the run ends its answer with what it changed and why, as the fix prompt asks.
  summarises: () => {
    scenarios["marks-line-2"]();
    finish(0, "success", undefined, 3, undefined, "Root cause: the local was never read.\nFix: the unused local is gone.\nArea: cart.js");
  },
  // As `marks`, then still busy for 2 seconds, long enough to pull the plug in the middle of the run.
  "marks-slowly": () => {
    scenarios.marks();
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
  },
  breaks: () => writeFileSync("cart.js", "broken\n"),
  suppresses: () => writeFileSync("cart.js", `${readFileSync("cart.js", "utf8")}// NOSONAR\n`),
  "edits-ci": () => {
    mkdirSync(".github", { recursive: true });
    writeFileSync(".github/ci.yml", "on: push\n");
  },
  "deletes-tests": () => rmSync("test/cart.test.js"),
  "too-long": () => writeFileSync("cart.js", "// line\n".repeat(300)),
  "too-many": () => [1, 2, 3, 4, 5, 6].forEach((n) => writeFileSync(`new${n}.js`, "\n")),
  binary: () => writeFileSync("image.bin", Buffer.from([0, 1, 2, 0])),
  fails: () => {
    writeFileSync("cart.js", fixed);
    finish(1, "failure", "permission denied");
  },
  "no-login": () => finish(1, "failure", "This plan is unavailable", 0),
  crashes: () => process.exit(9),
  "times-out": () => finish(143, "terminated"),
  offline: () => finish(75, "connection_lost"),
  reconnects: () => {
    writeFileSync("cart.js", firstCall ? "half" : fixed);
    if (firstCall) finish(75, "connection_lost");
  },
  garbles: () => {
    writeFileSync("cart.js", firstCall ? "half" : fixed);
    if (firstCall) finish(1, "failure", "provider stream failed: unreadable output (code=500)");
  },
  commits: () => {
    writeFileSync("cart.js", fixed);
    execFileSync(GIT, ["-c", "user.name=x", "-c", "user.email=x@example.invalid", "commit", "-qam", "mine"]);
  },
  // A review run: Tirion answers with the verdict schema the crew asked for, not with prose.
  "review-approve": () =>
    finish(0, "success", undefined, 3, { verdict: "approve", comment: "This fixes js:S1481 and nothing else.", summary: "Correct and small." }),
  "review-ask": () =>
    finish(0, "success", undefined, 3, {
      verdict: "request_changes",
      comment: "Rename the helper, then this is fine.",
      summary: "One point to answer.",
    }),
  // A verdict whose comment is blank: nothing to act on, so it is no verdict at all.
  "review-empty": () => finish(0, "success", undefined, 3, { verdict: "request_changes", comment: "   ", summary: "Nothing." }),
  "review-invalid": () => {
    if (firstCall) finish(1, "structured_output_invalid", "the answer did not fit the schema", 2);
    finish(0, "success", undefined, 3, { verdict: "approve", comment: "Fine now.", summary: "Answered." });
  },
  "review-times-out": () => finish(143, "terminated"),
};

const chosen = scenarios[scenario];
// A review run answers with the verdict schema instead of editing the target. A scenario named
// `review-…` is the verdict itself; any other scenario that gets a review prompt approves, so a night
// or a demo with the Reviewer in it works unchanged. One ending in `-asks` sends the change back once.
const review = prompt.includes("Review one pull request");
if (review && !scenario.startsWith("review-")) {
  const ask = scenario.endsWith("-asks");
  finish(0, "success", undefined, 3, {
    verdict: ask ? "request_changes" : "approve",
    comment: ask ? "Rename the helper, then this is fine." : "This fixes the issue and nothing else.",
    summary: ask ? "One point to answer." : "Correct and small.",
  });
}

(chosen ?? (() => writeFileSync("cart.js", fixed)))();
finish(0, "success");
