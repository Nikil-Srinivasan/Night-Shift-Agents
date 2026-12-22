// Stands in for Jest in the Tester's tests: node fake-jest.js tests|scenarios
// `tests` runs the file in NIGHTCREW_FILE: each line `test("name"` is one test, which fails if the line
// says FAIL. A file that says SLEEP takes 10 seconds. It writes a report like `jest --json` does.
// `scenarios` answers every scenario in NIGHTCREW_SCENARIOS from behaviour.json in the worktree, or "same".
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const { NIGHTCREW_FILE: file, NIGHTCREW_OUTPUT: output, NIGHTCREW_SCENARIOS: list } = process.env;
const sleep = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10_000);

if (process.argv[2] === "tests") {
  const text = readFileSync(file, "utf8");
  if (text.includes("SLEEP")) sleep();
  const results = [...text.matchAll(/^test\("([^"]+)".*$/gm)].map(([line, name]) => ({
    fullName: name,
    status: line.includes("FAIL") ? "failed" : "passed",
  }));
  const failed = results.filter(({ status }) => status === "failed").length;
  const report = { numTotalTests: results.length, numPassedTests: results.length - failed, numFailedTests: failed, testResults: [{ assertionResults: results }] };
  writeFileSync(output, JSON.stringify(report));
  console.log(`Tests: ${failed} failed, ${results.length} total`);
  process.exit(failed > 0 ? 1 : 0);
}

if (!existsSync(file)) {
  console.error(`no harness at ${file}`);
  process.exit(1);
}
const behaviour = existsSync("behaviour.json") ? JSON.parse(readFileSync("behaviour.json", "utf8")) : {};
if (behaviour.SLEEP) sleep();
if (behaviour.BROKEN) {
  console.error("SyntaxError: Unexpected token");
  process.exit(1);
}
const scenarios = JSON.parse(readFileSync(list, "utf8"));
writeFileSync(output, JSON.stringify(Object.fromEntries(scenarios.map(({ name }) => [name, behaviour[name] ?? '"same"']))));
