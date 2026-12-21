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

const finish = (code, classification, error, modelSteps = 3) => {
  const result = { exit_code: code, exit_classification: classification, error, model_steps: modelSteps };
  writeFileSync(valueOf("--result-file"), JSON.stringify(result));
  process.exit(code);
};

const scenarios = {
  nothing: () => {},
  // A different change for each issue.
  marks: () => appendFileSync("cart.js", `// ${/Issue key: (\S+)/.exec(valueOf("--prompt"))[1]}\n`),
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
};

(scenarios[scenario] ?? (() => writeFileSync("cart.js", fixed)))();
finish(0, "success");
