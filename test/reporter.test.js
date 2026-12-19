import assert from "node:assert/strict";
import { cpSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createReporterSteps, fitDiscord, renderReport } from "../src/agents/reporter.js";
import { formatLine } from "../src/core/log.js";
import { mockFetch, tempDir } from "./helpers.js";

const FIXTURES = join(import.meta.dirname, "fixtures");
const LOG = "night-shift-2026-12-18.log";
const REPORT = "morning-2026-12-18.md";
const WEBHOOK = "https://discord.com/api/webhooks/1/fake-hook";
const expected = readFileSync(join(FIXTURES, REPORT), "utf8");

function setup(t, discordWebhookUrl) {
  const root = tempDir(t);
  mkdirSync(join(root, "runs"));
  cpSync(join(FIXTURES, LOG), join(root, "runs", LOG));
  const state = { nightId: "2026-12-18" };
  const steps = createReporterSteps({ config: { discordWebhookUrl }, state, root, dryRun: false, sleep: async () => {} });
  return { root, state, run: (name) => steps.find((step) => step.name === name).execute({}) };
}

const render = (...entries) =>
  renderReport(entries.map((fields) => `${formatLine("2026-12-18T22:00:00.000Z", fields)}\n`).join(""), { title: "T", logName: "L" });

test("the report matches the sample log, also when it is written twice", async (t) => {
  const { root, state, run } = setup(t);
  for (let times = 0; times < 2; times += 1) {
    assert.deepEqual(await run("write_report"), { status: "ok", log: { path: `reports/${REPORT}` } });
    assert.equal(readFileSync(join(root, "reports", REPORT), "utf8"), expected);
  }
  assert.deepEqual(readdirSync(join(root, "reports")), [REPORT]);
  assert.equal(state.reportDate, "2026-12-18");
});

test("every fact in the report names the log lines it comes from, and its values are in them", () => {
  const log = readFileSync(join(FIXTURES, LOG), "utf8").split("\n");
  const facts = expected.split("\n").filter((line) => line.startsWith("- "));
  assert.equal(facts.length, 15);
  for (const fact of facts) {
    const numbers = / \[([\d, ]+)\]$/.exec(fact)?.[1].split(", ");
    assert.ok(numbers, fact);
    const source = numbers.map((number) => log[number - 1]).join("\n");
    const values = [...fact.matchAll(/`([^`]+)`/g)].map(([, value]) => value.replace(/:\d+$/, ""));
    for (const value of values) assert.ok(source.includes(value), `${value} is not in lines ${numbers}`);
  }
});

test("what the log does not say is reported as not recorded", () => {
  const empty = renderReport("", { title: "T", logName: "L" });
  for (const fact of ["Hours worked", "Stopped because", "Estimated spend", "SonarQube gate on main"]) {
    assert.ok(empty.includes(`- ${fact}: not recorded\n`), fact);
  }
  assert.equal(empty.match(/None in the log\./g).length, 3);

  const report = render(
    { step: "pick_issue", status: "ok", issue: "A" },
    { step: "pick_issue", status: "ok", issue: "B" },
    { step: "record_outcome", issue: "B", outcome: "merged" },
    { step: "check_main_gate", status: "failed", reason: "HTTP 503" },
  );
  assert.match(report, /^- `A` \(not recorded\) in not recorded: no outcome recorded, no PR recorded \[1\]$/m);
  assert.match(report, /^- `B` .*: no PR recorded, issue on main: not recorded \[2, 3\]$/m);
  assert.match(report, /^- SonarQube gate on main: not recorded, `HTTP 503` \[4\]$/m);
});

test("a quiet night with a passing gate needs no human", () => {
  const report = render({ event: "start" }, { event: "stop", reason: "no issues left" }, { step: "check_main_gate", main_gate: "OK", main_sha: "abc" });
  assert.match(report, /## Needs a human\n\nNone in the log\.\n$/);
});

test("an issue fixed after an error needs no decision, but the error is still shown once", () => {
  const pick = { step: "pick_issue", status: "ok", issue: "A" };
  const fault = { event: "fault", step: "open_pr", issue: "A", error: "broken" };
  const report = render(
    ...[pick, fault, pick, fault, pick],
    { step: "confirm_on_main", issue: "A", issue_status: "fixed" },
    { step: "record_outcome", issue: "A", outcome: "merged" },
    { step: "check_main_gate", main_gate: "OK" },
  );
  assert.match(report, /## Fixed and merged \(1\)/);
  assert.match(report, /## Tried and gave up \(2\)/);
  assert.match(report, /## Needs a human\n\n- Look into this error in `open_pr`: `broken` \[2, 4\]\n$/);
});

test("a fix paused by the STOP file is not shown as given up, until it ends", () => {
  const start = [
    { step: "pick_issue", status: "ok", issue: "A" },
    { event: "stop", reason: "STOP file", issue: "A", paused_before: "open_pr" },
    { step: "check_main_gate", main_gate: "OK" },
  ];
  const report = render(...start);
  assert.match(report, /## Tried and gave up \(0\)/);
  assert.match(report, /## Paused \(1\)\n\n- `A` .*: paused before `open_pr`, no PR recorded \[1, 2\]\n/);
  assert.match(report, /## Needs a human\n\n- Delete the STOP file and run again to finish `A` \[2\]\n$/);
  const resumed = render(...start, { event: "resume", message: "m" }, { step: "record_outcome", issue: "A", outcome: "failed", reason: "r" });
  assert.match(resumed, /## Tried and gave up \(1\)/);
  assert.equal(resumed.includes("## Paused"), false);
});

test("a fix merged by a person despite the gate is pointed out", () => {
  const report = render(
    { step: "pick_issue", status: "ok", issue: "A" },
    { step: "open_pr", issue: "A", pr: 7, url: "https://x.invalid/7" },
    { step: "record_outcome", issue: "A", outcome: "merged", reason: "quality gate ERROR" },
  );
  assert.match(report, /^- Review \[PR #7\]\(https:\/\/x\.invalid\/7\): merged, although `quality gate ERROR` \[3\]$/m);
});

test("runs on the same date share one report and their spending is added up", () => {
  const run = (usd) => [{ event: "start" }, { event: "finish", spent_usd: usd }];
  assert.match(render(...run(1.25), ...run(2)), /^- Estimated spend: \$3\.25 \[2, 4\]$/m);
});

test("planned waits are named in the hours worked", () => {
  const report = render({ event: "start" }, { event: "wait", until: "x" }, { event: "finish" });
  assert.match(report, /^- Hours worked: .*, including planned waits between fixes \[1, 2, 3\]$/m);
});

test("text from the log cannot add Markdown, links or lines", () => {
  const report = render(
    { step: "pick_issue", status: "ok", issue: "A", file: "a`b.js" },
    { step: "open_pr", issue: "A", pr: 1, url: "javascript:alert(1)" },
    { step: "record_outcome", issue: "A", outcome: "failed", reason: "x\n## Fake [link](http://evil.invalid)" },
  );
  assert.ok(report.includes("`` a`b.js ``"));
  assert.ok(report.includes("`x ## Fake [link](http://evil.invalid)`, `javascript:alert(1)`"));
  assert.equal(report.includes("\n## Fake"), false);
});

test("damaged log lines are pointed out, not guessed at", () => {
  const report = renderReport("2026-12-18T22:00:00.000Z event=start\ngarbage\n", { title: "T", logName: "L" });
  assert.match(report, /^- Look at log lines that could not be read \[2\]$/m);
});

test("the report is posted to Discord without pinging anyone", async (t) => {
  const requests = mockFetch(t, () => Response.json({ id: "1" }));
  const { run } = setup(t, WEBHOOK);
  await run("write_report");
  assert.deepEqual(await run("post_report"), { status: "ok" });
  const [{ url, method, body }] = requests;
  assert.equal(method, "POST");
  assert.equal(url.href, `${WEBHOOK}?wait=true`);
  const { content, allowed_mentions: mentions } = JSON.parse(body);
  assert.ok(content.length <= 2000);
  assert.ok(content.startsWith("# Morning report"));
  assert.deepEqual(mentions, { parse: [] });
});

test("without a webhook nothing is sent, and a failed post is only logged", async (t) => {
  const requests = mockFetch(t, () => Response.json({ message: "Unknown Webhook" }, { status: 404 }));
  assert.deepEqual(await setup(t).run("post_report"), { status: "skipped" });
  assert.equal(requests.length, 0);
  const { root, run } = setup(t, WEBHOOK);
  mkdirSync(join(root, "reports"));
  writeFileSync(join(root, "reports", REPORT), "short\n");
  assert.deepEqual(await run("post_report"), {
    status: "failed",
    log: { reason: "Discord webhook failed: HTTP 404 (Unknown Webhook)" },
  });
});

test("a long report is cut at a line end to fit Discord", () => {
  assert.equal(fitDiscord("short\n", "p"), "short\n");
  const cut = fitDiscord("0123456789\n".repeat(300), "reports/x.md");
  assert.ok(cut.length <= 2000 && cut.length > 1900);
  assert.match(cut, /0123456789\n\(Cut short\. The full report is in reports\/x\.md\)$/);
});
