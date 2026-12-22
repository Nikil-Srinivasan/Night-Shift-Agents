import assert from "node:assert/strict";
import { cpSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createReporterSteps, fitDiscord, markdownToHtml, renderDigest, renderHtml, renderReport } from "../src/agents/reporter.js";
import { formatLine } from "../src/core/log.js";
import { mockFetch, tempDir } from "./helpers.js";

const FIXTURES = join(import.meta.dirname, "fixtures");
const LOG = "night-shift-2026-12-18.log";
const REPORT = "morning-2026-12-18.md";
const PAGE = "morning-2026-12-18.html";
const WEBHOOK = "https://discord.com/api/webhooks/1/fake-hook";
const expected = readFileSync(join(FIXTURES, REPORT), "utf8");

function setup(t, discordWebhookUrl, dryRun = false) {
  const root = tempDir(t);
  mkdirSync(join(root, "runs"));
  cpSync(join(FIXTURES, LOG), join(root, "runs", dryRun ? "dry-run-2026-12-18.log" : LOG));
  const state = { nightId: "2026-12-18" };
  const steps = createReporterSteps({ config: { discordWebhookUrl }, state, root, dryRun, sleep: async () => {} });
  return { root, state, run: (name) => steps.find((step) => step.name === name).execute({}) };
}

const logOf = (...entries) => entries.map((fields) => `${formatLine("2026-12-18T22:00:00.000Z", fields)}\n`).join("");
const render = (...entries) => renderReport(logOf(...entries), { title: "T", logName: "L" });
const summaryOf = (report) => report.split("\n").slice(2, 5);
const at = (time, fields) => formatLine(time, fields);
const timed = (...lines) => `${lines.join("\n")}\n`;
/** The lines of one `## title` section, up to the next one. */
const sectionOf = (report, title) => {
  const start = report.indexOf(`\n## ${title}`);
  assert.notEqual(start, -1, title);
  const end = report.indexOf("\n## ", start + 1);
  return report.slice(start + 1, end === -1 ? undefined : end).trim().split("\n").slice(2);
};

test("the report matches the sample log, also when it is written twice", async (t) => {
  const { root, state, run } = setup(t);
  for (let times = 0; times < 2; times += 1) {
    assert.deepEqual(await run("write_report"), { status: "ok", log: { path: `reports/${REPORT}`, html: `reports/${PAGE}` } });
    assert.equal(readFileSync(join(root, "reports", REPORT), "utf8"), expected);
  }
  assert.deepEqual(readdirSync(join(root, "reports")).sort(), [PAGE, REPORT]);
  const page = readFileSync(join(root, "reports", PAGE), "utf8");
  assert.equal(page, renderHtml(readFileSync(join(FIXTURES, LOG), "utf8"), { title: "Morning report: night of 2026-12-18", logName: `runs/${LOG}` }));
  assert.equal(state.reportDate, "2026-12-18");
});

test("every fact in the report names the log lines it comes from, and its values are in them", () => {
  const log = readFileSync(join(FIXTURES, LOG), "utf8").split("\n");
  const facts = expected.split("\n").filter((line) => line.startsWith("- "));
  assert.equal(facts.length, 21);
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
  for (const fact of ["Hours worked", "Stopped because", "Spend", "SonarQube gate on main"]) {
    assert.ok(empty.includes(`- ${fact}: not recorded\n`), fact);
  }
  assert.equal(empty.match(/None in the log\./g).length, 3);
  assert.deepEqual(sectionOf(empty, "Crashes survived (0)"), ["No restarts this run."]);
  assert.deepEqual(sectionOf(empty, "Went wrong (0)"), ["Nothing, as far as the log knows."]);

  const report = render(
    { step: "pick_issue", status: "ok", issue: "A" },
    { step: "pick_issue", status: "ok", issue: "B" },
    { step: "record_outcome", issue: "B", outcome: "merged" },
    { step: "check_main_gate", status: "failed", reason: "HTTP 503" },
  );
  assert.match(report, /^- `A` \(not recorded\) in not recorded: no outcome recorded, no PR recorded \[1\]$/m);
  assert.match(
    report,
    /^- `B` .*: no PR recorded, no SonarQube link \(the log names no project key\), issue on main: not recorded, the change itself is not in this log \[2, 3\]$/m,
  );
  assert.match(report, /^- SonarQube gate on main: not recorded, `HTTP 503` \[4\]$/m);
});

test("the report starts with a three-line summary: merged against tried, the gate on main, and what needs a human", () => {
  assert.deepEqual(summaryOf(expected), [
    "- Merged / tried: 2 / 5. 5 fix attempts on 5 issues (0 were retries with feedback); merged: `AY-1`, `AY-5` [2, 7, 8, 13, 18, 21, 25]",
    "- SonarQube gate on main: `ERROR` at commit `bbbbbbbbbbbb`, failing `new_coverage=71 (fails if < 80)` [27]",
    "- Needs a human (1 of 5, all under Needs a human): check the gate on main: `ERROR` at commit `bbbbbbbbbbbb`, failing `new_coverage=71 (fails if < 80)` [27]",
  ]);
  assert.equal(expected.split("\n")[5], "");
  const titles = expected.split("\n").filter((line) => line.startsWith("## "));
  assert.deepEqual(titles, [
    "## Needs a human",
    "## Went wrong (3)",
    "## Crashes survived (1)",
    "## Fixed and merged (2)",
    "## Rejected by the Tester (0)",
    "## The night",
    "## Tried and gave up (3)",
  ]);
});

test("fix attempts, issues and retries are counted apart, so the numbers agree with each other", () => {
  const report = render(
    { step: "pick_issue", status: "ok", issue: "A" },
    { step: "record_outcome", issue: "A", outcome: "failed", reason: "tests failed (exit 1)" },
    { step: "pick_issue", status: "ok", issue: "A", retry: "true" },
    { step: "record_outcome", issue: "A", outcome: "merged" },
    { step: "pick_issue", status: "ok", issue: "B" },
    { event: "fault", step: "open_pr", issue: "B", error: "x" },
    { step: "pick_issue", status: "ok", issue: "B" },
    { step: "record_outcome", issue: "B", outcome: "failed", reason: "Tirion changed nothing" },
  );
  assert.equal(
    summaryOf(report)[0],
    "- Merged / tried: 1 / 4. 4 fix attempts on 2 issues (1 was a retry with feedback, 1 was picked again after an error); merged: `A` [1, 3, 4, 5, 7]",
  );
});

test("a quiet night's summary says nothing needs the human, and nothing went wrong", () => {
  const quiet = render(
    { event: "start" },
    { step: "pick_issue", status: "ok", issue: "A" },
    { step: "confirm_on_main", issue: "A", issue_status: "fixed" },
    { step: "record_outcome", issue: "A", outcome: "merged", spent_usd: 0.4 },
    { event: "stop", reason: "no issues left" },
    { step: "check_main_gate", main_gate: "OK" },
  );
  assert.deepEqual(summaryOf(quiet), [
    "- Merged / tried: 1 / 1. 1 fix attempt on 1 issue (0 were retries with feedback); merged: `A` [2, 4]",
    "- SonarQube gate on main: `OK` at commit not recorded [6]",
    "- Needs a human: nothing. Enjoy the coffee while it is hot.",
  ]);
  assert.deepEqual(sectionOf(quiet, "Went wrong (0)"), ["Nothing, as far as the log knows."]);
  const idle = render({ event: "start" }, { event: "stop", reason: "no issues left" });
  assert.equal(summaryOf(idle)[0], "- Merged / tried: 0 / 0. No fix attempts; I stopped because `no issues left` [2]");
  assert.match(summaryOf(idle)[2], /^- Needs a human: check the gate on main: not recorded$/);
});

test("the summary owns up to merging nothing, and Went wrong counts pauses and errors", () => {
  const report = render(
      { step: "pick_issue", status: "ok", issue: "A" },
      { event: "fault", step: "open_pr", issue: "A", error: "broken" },
      { event: "resume", message: "m" },
      { event: "resume", message: "m" },
      { step: "pick_issue", status: "ok", issue: "B" },
      { event: "stop", reason: "STOP file", issue: "B", paused_before: "open_pr" },
      { step: "pick_issue", status: "ok", issue: "A" },
      { step: "record_outcome", issue: "A", outcome: "closed", reason: "quality gate ERROR" },
      { step: "check_main_gate", main_gate: "OK" },
  );
  const [done, , first] = summaryOf(report);
  assert.equal(
    done,
    "- Merged / tried: 0 / 3. 3 fix attempts on 2 issues (0 were retries with feedback, 1 was picked again after an error); nothing merged, so the code is exactly as you left it [1, 5, 7]",
  );
  assert.match(first, /^- Needs a human \(1 of 3, all under Needs a human\): delete the STOP file and run again to finish `B` \[6\]$/);
  assert.deepEqual(sectionOf(report, "Went wrong (3)"), [
    "- 1 × an error in `open_pr` [2]",
    "- 1 × paused by the STOP file [6]",
    "- 1 × SonarQube's quality gate failed on the PR, so it was closed [8]",
  ]);
  assert.equal(sectionOf(report, "Crashes survived (2)").length, 2);
});

test("Went wrong groups the attempts by reason, largest first, and says how many were retried", () => {
  const attempt = (issue, reason, retry) => [
    { step: "pick_issue", status: "ok", issue, ...(retry && { retry: "true" }) },
    { step: "record_outcome", issue, outcome: "failed", reason },
  ];
  const report = render(
    ...attempt("A", "gate timeout: SonarQube did not analyse commit aaa"),
    ...attempt("B", "gate timeout: SonarQube did not analyse commit bbb"),
    ...attempt("C", "tests failed (exit 1)"),
    ...attempt("C", "gate timeout: HTTP 503", true),
    ...attempt("D", "Tirion changed nothing"),
    ...attempt("E", "something new"),
    { event: "fault", step: "check_main_gate", error: "down" },
  );
  assert.deepEqual(sectionOf(report, "Went wrong (6)"), [
    "- 3 × gate timeout: SonarQube never analysed the PR (no human action on the code needed) [2, 4, 8]",
    "- 1 × the project's tests failed with the change, so it was discarded (1 then retried with feedback) [6]",
    "- 1 × Tirion changed nothing [10]",
    "- 1 × `something new` [12]",
    "- 1 × an error in `check_main_gate`, outside a failed attempt [13]",
  ]);
  // The full list per issue is further down, not in the summary.
  assert.doesNotMatch(summaryOf(report).join("\n"), /`[A-E]`/);
  // Each fix has its line and, under it, what the Tester found.
  assert.equal(sectionOf(report, "Tried and gave up (5)").length, 10);
});

test("the page is self-contained, accessible and printable, with the summary and the Needs a human box first", () => {
  const page = renderHtml(readFileSync(join(FIXTURES, LOG), "utf8"), { title: "Morning <night>", logName: `runs/${LOG}` });
  assert.match(page, /^<!doctype html>\n/);
  assert.match(page, /<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">/);
  assert.doesNotMatch(page, /<script|<link|<img|<iframe|\bsrc=|@import|url\(/i);
  assert.ok(page.includes("<title>Morning &lt;night&gt;</title>"));
  const hrefs = [...page.matchAll(/href="([^"]*)"/g)].map(([, href]) => href);
  for (const href of hrefs) assert.match(href, /^https:\/\/(github\.com\/owner\/shop\/pull\/\d+|sonarcloud\.io\/project\/issues\?id=owner_shop&amp;open=AY-\d)$/);
  assert.ok(hrefs.includes("https://sonarcloud.io/project/issues?id=owner_shop&amp;open=AY-1"));
  const body = page.slice(page.indexOf("<body>"));
  const order = ['class="summary"', 'class="needs"', "Went wrong (3)", "Crashes survived (1)", "Fixed and merged (2)", 'class="timeline"', 'class="cards"'];
  for (const [index, mark] of order.slice(1).entries()) assert.ok(body.indexOf(order[index]) < body.indexOf(mark), mark);
  const needs = /<section class="needs">.*?<\/section>/.exec(page)[0];
  assert.equal(needs.match(/<li>/g).length, 5);
  // Headings go down one level at a time, and what is a table is a real table.
  const levels = [...page.matchAll(/<h(\d)>/g)].map(([, level]) => Number(level));
  assert.equal(levels[0], 1);
  for (const [index, level] of levels.slice(1).entries()) assert.ok(level <= levels[index] + 1, `h${levels[index]} then h${level}`);
  assert.match(page, /<table><caption>Fix attempts that did not merge, by reason<\/caption><thead><tr><th scope="col">Attempts<\/th>/);
  assert.match(page, /<td class="count">1<\/td><td>the project&#39;s tests failed with the change, so it was discarded<\/td><td>12<\/td>/);
  assert.match(page, /role="img" aria-label="Timeline of the log, in order: Work: 0h 30m, log lines 1 to 9; Down before a restart/);
  assert.match(page, /@media print\{/);
  assert.match(page, /<pre class="diff"[^>]*><code><span class="del">- {2}const unused = items\.length;<\/span><span class="add">\+ {2}return items;<\/span><\/code><\/pre>/);
  // Every fact in a list names its log lines, as in the Markdown report.
  for (const item of page.replaceAll(/<pre[\s\S]*?<\/pre>/g, "").match(/<li>.*?<\/li>/g)) {
    if (!item.includes('class="key')) assert.match(item, / \[[\d, ]+\]<\/li>$|: not recorded<\/li>$/, item);
  }
});

test("the page says what the Markdown report says, section by section", () => {
  const text = readFileSync(join(FIXTURES, LOG), "utf8");
  const page = renderHtml(text, { title: "T", logName: "L" });
  const plain = (html) =>
    html.replaceAll(/<[^>]+>/g, "").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&amp;", "&");
  const markdown = (line) => line.slice(2).replaceAll(/\[(PR #\d+|SonarQube issue)\]\([^)]+\)/g, "$1").replaceAll("`", "");
  const pageText = plain(page);
  for (const title of ["Needs a human", "Crashes survived (1)", "Fixed and merged (2)", "The night"]) {
    for (const line of sectionOf(expected, title).filter((item) => item.startsWith("- "))) {
      assert.ok(pageText.includes(markdown(line)), line);
    }
  }
  for (const line of summaryOf(expected)) assert.ok(pageText.includes(markdown(line)), line);
});

test("the page shows each fix as a card with its rule, file, PR, tests, gate, retry and status on main", () => {
  const page = renderHtml(
    logOf(
      { step: "pick_issue", status: "ok", issue: "A", rule: "js:S1", file: "src/a.js", line: 3 },
      { step: "run_tests", issue: "A", status: "ok" },
      { step: "open_pr", issue: "A", pr: 7, url: "https://x.invalid/7" },
      { step: "wait_for_gate", issue: "A", status: "failed", gate: "ERROR", new_issues: 2 },
      { step: "record_outcome", issue: "A", outcome: "closed", reason: "quality gate ERROR" },
      { step: "pick_issue", status: "ok", issue: "A", rule: "js:S1", file: "src/a.js", retry: true },
      { step: "run_tests", issue: "A", status: "failed", reason: "tests failed (exit 1)" },
      { step: "record_outcome", issue: "A", outcome: "failed", reason: "tests failed (exit 1)" },
      { step: "pick_issue", status: "ok", issue: "B" },
      { step: "open_pr", issue: "B", pr: 9, url: "https://x.invalid/9" },
      { step: "wait_for_gate", issue: "B", status: "ok", gate: "OK" },
      { step: "confirm_on_main", issue: "B", issue_status: "fixed" },
      { step: "record_outcome", issue: "B", outcome: "merged" },
    ),
    { title: "T", logName: "L" },
  );
  const cards = page.match(/<article class="card [\w-]+">[\s\S]*?<\/article>/g);
  assert.equal(cards.length, 3);
  const field = (card, name) => new RegExp(`<dt>${name}</dt><dd>(.*?)</dd>`).exec(card)?.[1];
  const [first, second, third] = cards;
  assert.match(first, /^<article class="card retried">/);
  assert.equal(field(first, "Rule"), "<code>js:S1</code>");
  assert.equal(field(first, "File"), "<code>src/a.js:3</code>");
  assert.equal(field(first, "PR"), '<a href="https://x.invalid/7">PR #7</a>');
  assert.equal(field(first, "Tests"), "passed");
  assert.equal(field(first, "Gate"), "<code>ERROR</code>, 2 new issue(s)");
  assert.equal(field(first, "Retry"), "failed, so it was tried again with this feedback");
  assert.equal(field(first, "Fixed on main"), "not recorded");
  assert.equal(field(first, "Why"), "<code>quality gate ERROR</code>");
  assert.match(first, /Log lines 1, 2, 3, 4, 5</);
  assert.match(second, /^<article class="card gave-up">/);
  assert.equal(field(second, "Retry"), "second try, with the feedback from the first");
  assert.equal(field(second, "Tests"), "<code>tests failed (exit 1)</code>");
  assert.equal(field(second, "PR"), "no PR recorded");
  assert.match(third, /^<article class="card merged">/);
  assert.equal(field(third, "Gate"), "<code>OK</code>");
  assert.equal(field(third, "Fixed on main"), "<code>fixed</code>");
  assert.equal(field(third, "Why"), undefined);
  assert.match(renderHtml("", { title: "T", logName: "L" }), /<h2>Fixes \(0\)<\/h2><p>None in the log\.<\/p>/);
});

test("the page's timeline tells work from planned waits, restarts and the time between runs", () => {
  const at = (time, fields) => formatLine(time, fields);
  const text = [
    at("2026-12-18T20:00:00.000Z", { event: "start" }),
    at("2026-12-18T20:30:00.000Z", { event: "wait", until: "x" }),
    at("2026-12-18T21:30:00.000Z", { step: "pick_issue", status: "ok", issue: "A" }),
    at("2026-12-18T21:40:00.000Z", { event: "resume", message: "m" }),
    at("2026-12-18T21:50:00.000Z", { event: "stop", reason: "max fixes" }),
    at("2026-12-18T23:50:00.000Z", { event: "start" }),
    at("2026-12-18T23:55:00.000Z", { event: "finish" }),
  ].join("\n");
  const page = renderHtml(`${text}\n`, { title: "T", logName: "L" });
  const stretches = [...page.matchAll(/class="stretch (\w+)" style="flex-grow:(\d+)" title="([^"]+)"/g)].map(([, kind, ms, title]) => [kind, Number(ms) / 60_000, title]);
  assert.deepEqual(stretches, [
    ["work", 30, "Work: 0h 30m, log lines 1 to 2"],
    ["wait", 60, "Planned waits: 1h 0m, log lines 2 to 3"],
    ["restart", 10, "Down before a restart: 0h 10m, log lines 3 to 4"],
    ["work", 10, "Work: 0h 10m, log lines 4 to 5"],
    ["off", 120, "Between runs: 2h 0m, log lines 5 to 6"],
    ["work", 5, "Work: 0h 5m, log lines 6 to 7"],
  ]);
  assert.match(page, /Planned waits: 1h 0m \[2\]<\/li>/);
  assert.match(page, /Down before a restart: 0h 10m \[4\]<\/li>/);
  assert.match(page, /Between runs: 2h 0m \[6\]<\/li>/);
  assert.match(renderHtml("", { title: "T", logName: "L" }), /too few timed lines for a timeline/);
});

test("text from the log cannot add HTML, links or scripts to the page", () => {
  const page = renderHtml(
    logOf(
      { step: "pick_issue", status: "ok", issue: "<script>alert(1)</script>", file: "a`b.js" },
      { step: "open_pr", issue: "<script>alert(1)</script>", pr: "1](https://evil.invalid)", url: "https://ok.invalid/1" },
      { step: "record_outcome", issue: "<script>alert(1)</script>", outcome: "failed", reason: '[PR #2](https://evil.invalid) <img src=x onerror="y">' },
    ),
    { title: "T", logName: "L" },
  );
  assert.doesNotMatch(page, /<script|<img|evil\.invalid"/);
  assert.ok(page.includes("<code>&lt;script&gt;alert(1)&lt;/script&gt;</code>"));
  assert.ok(page.includes("<code>a`b.js</code>"));
  assert.ok(page.includes("<dt>PR</dt><dd><code>https://ok.invalid/1</code></dd>"), "a PR number that is not a number makes no link");
  assert.ok(page.includes("<code>[PR #2](https://evil.invalid) &lt;img src=x onerror=&quot;y&quot;&gt;</code>"));
  assert.equal(markdownToHtml("a `unclosed [PR #3](https://x.invalid/3)"), 'a `unclosed <a href="https://x.invalid/3">PR #3</a>');
  assert.equal(markdownToHtml("``a`b``"), "<code>a`b</code>");
});

test("a dry run writes no page", async (t) => {
  const { root, run } = setup(t, undefined, true);
  assert.deepEqual(await run("write_report"), { status: "ok", log: { path: "reports/dry-run-2026-12-18.md", html: null } });
  assert.deepEqual(readdirSync(join(root, "reports")), ["dry-run-2026-12-18.md"]);
});

test("a quiet night with a passing gate needs no human", () => {
  const report = render({ event: "start" }, { event: "stop", reason: "no issues left" }, { step: "check_main_gate", main_gate: "OK", main_sha: "abc" });
  assert.match(report, /## Needs a human\n\nNone in the log\.\n\n## Went wrong/);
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
  assert.deepEqual(sectionOf(report, "Needs a human"), ["- Look into this error in `open_pr`: `broken` [2, 4]"]);
  assert.deepEqual(sectionOf(report, "Went wrong (2)"), ["- 2 × an error in `open_pr` [2, 4]"]);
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
  assert.deepEqual(sectionOf(report, "Needs a human"), ["- Delete the STOP file and run again to finish `A` [2]"]);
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
  assert.match(render(...run(1.25), ...run(2)), /^- Spend: \$3\.25 as reported by Tirion \[2, 4\]$/m);
});

test("planned waits are listed apart from the hours worked", () => {
  const report = render({ event: "start" }, { event: "wait", until: "x" }, { event: "finish" });
  assert.match(report, /^- Hours worked: 0h 0m, from .* \[1, 3\]$/m);
  assert.match(report, /^- Planned waits between fixes: 0h 0m of those hours, so 0h 0m of work \[2\]$/m);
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

test("a digest of the report is posted to Discord without pinging anyone or unfurling links", async (t) => {
  const requests = mockFetch(t, () => Response.json({ id: "1" }));
  const { run } = setup(t, WEBHOOK);
  await run("write_report");
  assert.deepEqual(await run("post_report"), { status: "ok" });
  const [{ url, method, body }] = requests;
  assert.equal(method, "POST");
  assert.equal(url.href, `${WEBHOOK}?wait=true`);
  const { content, allowed_mentions: mentions, flags } = JSON.parse(body);
  assert.deepEqual(mentions, { parse: [] });
  assert.equal(flags, 4);
  assert.ok(content.length < 1200, "a digest, not the whole report");
  const lines = content.split("\n");
  assert.equal(lines[0], "**Morning report: night of 2026-12-18**");
  assert.equal(lines[1], "5 fix attempts on 5 issues · 2 merged · 3 not merged · 1h 15m worked · spend: $1.50 as reported by Tirion");
  assert.deepEqual(lines.slice(3, 6), summaryOf(expected));
  for (const pr of [7, 8, 9, 10]) assert.ok(content.includes(`[PR #${pr}](https://github.com/owner/shop/pull/${pr})`), `PR #${pr}`);
  assert.match(content, /^PRs: \[PR #7\]\(\S+\) `AY-1`: merged \[3, 7\], \[PR #8\]\(\S+\) `AY-3`: not fixed \[14, 17\],/m);
  assert.match(content, /^Went wrong: 1 × the project's tests failed with the change, so it was discarded \[12\]; 1 × /m);
  assert.match(content, /^Full report, with the log lines in brackets: reports\/morning-2026-12-18\.md$/m);
});

test("the digest of a night without PRs or spending says so", () => {
  const digest = renderDigest(logOf({ event: "start" }, { event: "stop", reason: "no issues left" }), { title: "T", reportPath: "r.md" });
  assert.match(digest, /^0 fix attempts on 0 issues · 0 merged · 0 not merged · 0h 0m worked · spend: not recorded$/m);
  assert.match(digest, /^PRs: none$/m);
  assert.match(digest, /^Went wrong: nothing$/m);
  assert.match(digest, /^- SonarQube gate on main: not recorded$/m);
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

test("the time spent in planned waits is measured, so idle hours are not passed off as work", () => {
  const at = (time, fields) => formatLine(time, fields);
  const text = [
    at("2026-12-18T20:00:00.000Z", { event: "start" }),
    at("2026-12-18T20:05:00.000Z", { event: "wait", until: "x" }),
    at("2026-12-18T21:05:00.000Z", { event: "finish" }),
  ].join("\n");
  const report = renderReport(`${text}\n`, { title: "T", logName: "L" });
  assert.match(report, /^- Hours worked: 1h 5m, from 2026-12-18T20:00:00\.000Z to 2026-12-18T21:05:00\.000Z \[1, 3\]$/m);
  assert.match(report, /^- Planned waits between fixes: 1h 0m of those hours, so 0h 5m of work \[2\]$/m);
});

test("several runs in one log are listed apart, so a test run is not counted as the night", () => {
  const at = (time, fields) => formatLine(time, fields);
  const text = [
    at("2026-12-18T12:00:00.000Z", { event: "start" }),
    at("2026-12-18T12:01:00.000Z", { step: "pick_issue", status: "ok", issue: "A" }),
    at("2026-12-18T12:02:00.000Z", { step: "record_outcome", issue: "A", outcome: "merged" }),
    at("2026-12-18T12:03:00.000Z", { event: "stop", reason: "max fixes" }),
    at("2026-12-18T20:00:00.000Z", { event: "start" }),
    at("2026-12-18T20:01:00.000Z", { step: "pick_issue", status: "ok", issue: "B" }),
    at("2026-12-18T20:02:00.000Z", { step: "record_outcome", issue: "B", outcome: "failed", reason: "r" }),
    at("2026-12-18T20:03:00.000Z", { event: "wait", until: "x" }),
    at("2026-12-18T21:03:00.000Z", { event: "stop", reason: "no issues left" }),
  ].join("\n");
  const report = renderReport(`${text}\n`, { title: "T", logName: "L" });
  assert.match(report, /## Runs in this log \(2\)/);
  assert.match(report, /^- Started 2026-12-18T12:00:00\.000Z: 0h 3m, 1 fix attempt, 1 merged, stopped because `max fixes` \[1, 4\]$/m);
  assert.match(
    report,
    /^- Started 2026-12-18T20:00:00\.000Z: 1h 3m \(1h 0m of it planned waits\), 1 fix attempt, 0 merged, stopped because `no issues left` \[5, 9\]$/m,
  );
  // Hours worked adds up the runs; the 7h 57m between them is listed apart, not counted.
  assert.deepEqual(sectionOf(report, "The night").slice(0, 3), [
    "- Hours worked: 1h 6m, the sum of the 2 runs' own durations (0h 3m + 1h 3m) [1, 4, 5, 9]",
    "- Planned waits between fixes: 1h 0m of those hours, so 0h 6m of work [8]",
    "- Between runs, not counted: 7h 57m [4, 5]",
  ]);
  assert.ok(summaryOf(report)[0].startsWith("- Merged / tried: 1 / 2. 2 fix attempts on 2 issues"));
  assert.doesNotMatch(render({ event: "start" }, { event: "finish" }), /Runs in this log/);
});

test("a Tirion run without a reported cost is named in the spend, and its budget is not passed off as a cost", () => {
  const report = render(
    { event: "start" },
    { step: "run_tirion", issue: "A", cost_unknown: true, budget_counted_usd: 2 },
    { event: "finish", spent_usd: 2.17 },
  );
  assert.match(
    report,
    /^- Spend: \$0\.17 as reported by Tirion; 1 Tirion run reported no cost, so it is not counted and the real total is not known \[2, 3\]$/m,
  );
});

test("a run on a local model has no API cost, and its counted budget is never shown as spend", () => {
  const local = { event: "start", model: "local", project: "p" };
  const unknown = { step: "run_tirion", issue: "A", cost_unknown: true, budget_counted_usd: 2 };
  const report = render(local, unknown, { event: "finish", spent_usd: 2 });
  assert.match(report, /^- Spend: local model, no API cost \[1\]$/m);
  assert.doesNotMatch(report, /\$2/);
  const mixed = render({ event: "start" }, { event: "finish", spent_usd: 0.5 }, local, unknown, { event: "finish", spent_usd: 2 });
  assert.match(mixed, /^- Spend: \$0\.50 as reported by Tirion; 1 run on a local model, no API cost \[2, 3\]$/m);
});

test("a restart is shown as a crash survived: when it died, in which step, when it came back, and no step twice", () => {
  const text = timed(
    at("2026-12-18T20:00:00.000Z", { event: "start" }),
    at("2026-12-18T20:01:00.000Z", { step: "pick_issue", status: "ok", issue: "A" }),
    at("2026-12-18T20:02:00.000Z", { step: "run_tirion", issue: "A", status: "ok" }),
    at("2026-12-18T20:12:30.000Z", { event: "resume", message: "resumed at step run_tests of issue A" }),
    at("2026-12-18T20:13:00.000Z", { step: "run_tests", issue: "A", status: "ok" }),
    at("2026-12-18T20:14:00.000Z", { step: "record_outcome", issue: "A", outcome: "merged" }),
    at("2026-12-18T20:15:00.000Z", { event: "resume", message: "resumed between fixes" }),
    at("2026-12-18T20:15:05.000Z", { event: "resume", message: "resumed at step check_main_gate" }),
    at("2026-12-18T20:16:00.000Z", { step: "write_report", status: "ok" }),
    at("2026-12-18T20:16:01.000Z", { step: "write_report", status: "ok" }),
  );
  const report = renderReport(text, { title: "T", logName: "L" });
  assert.deepEqual(sectionOf(report, "Crashes survived (3)"), [
    "- Died after 2026-12-18T20:02:00.000Z, its last line before the restart, with step `run_tests` of `A` not yet finished; resumed at 2026-12-18T20:12:30.000Z, 10m later, and went on from there; no step of `A` is logged twice [2, 3, 4, 5, 6]".replace(
      "10m",
      "0h 10m",
    ),
    "- Died after 2026-12-18T20:14:00.000Z, its last line before the restart, between fixes; resumed at 2026-12-18T20:15:00.000Z, 0h 1m later, and went on from there; `write_report` is logged 2 times [6, 7, 9, 10]",
    "- Died after 2026-12-18T20:15:00.000Z, its last line before the restart, with step `check_main_gate` not yet finished; resumed at 2026-12-18T20:15:05.000Z, 5s later, and went on from there; `write_report` is logged 2 times [7, 8, 9, 10]",
  ]);
  assert.match(report, /^- Down before restarts, not counted: 0h 11m \[3, 4, 6, 7, 8\]$/m);
  assert.match(report, /^- Hours worked: 0h 4m, from .*, without the time down before restarts \[1, 10\]$/m);
  const page = renderHtml(text, { title: "T", logName: "L" });
  assert.ok(page.includes("<h2>Crashes survived (3)</h2><ul><li>Died after 2026-12-18T20:02:00.000Z"));
  assert.match(renderHtml("", { title: "T", logName: "L" }), /<h2>Crashes survived \(0\)<\/h2><p>No restarts this run\.<\/p>/);
});

test("a merged fix links its PR and its SonarQube issue, and shows the lines it changed", () => {
  const change = ["-  var a = 1;", "+  const a = 1;", "-  x(```)", "+  y()"].join("\n");
  const report = render(
    { event: "start", project: "owner_shop", sonar: "us" },
    { step: "pick_issue", status: "ok", issue: "AY-1", rule: "js:S1", file: "a.js", line: 2 },
    { step: "open_pr", issue: "AY-1", pr: 7, url: "https://x.invalid/7" },
    { step: "merge_pr", issue: "AY-1", pr: 7, sha: "abc", change, change_lines: 14 },
    { step: "confirm_on_main", issue: "AY-1", issue_status: "fixed" },
    { step: "record_outcome", issue: "AY-1", outcome: "merged" },
  );
  assert.deepEqual(sectionOf(report, "Fixed and merged (1)"), [
    "- `AY-1` (`js:S1`) in `a.js:2`: [PR #7](https://x.invalid/7), [SonarQube issue](https://sonarqube.us/project/issues?id=owner_shop&open=AY-1), issue on main: `fixed`, the first 4 of its 14 changed lines below [1, 2, 3, 4, 5, 6]",
    "  - Tested by the Tester: not recorded",
    "  ````diff",
    "  -  var a = 1;",
    "  +  const a = 1;",
    "  -  x(```)",
    "  +  y()",
    "  ````",
  ]);
  const page = renderHtml(logOf({ event: "start", project: "p\"><script>" }, { step: "pick_issue", status: "ok", issue: "A" }, { step: "record_outcome", issue: "A", outcome: "merged" }), { title: "T", logName: "L" });
  assert.doesNotMatch(page, /<script>/);
  assert.ok(page.includes("no SonarQube link (the log names no project key)"), "a project key that is not a plain key makes no link");
});

test("each fix says what the Tester found, and the fixes it rejected have their own section", () => {
  const note = "Checked: a.test.js, run alone | Passed: a.test.js: 3 tests on the base, 3 on the fix, none newly failing | Changed: nothing";
  const rejected = "rejected by the Tester: scenario \"core: diff in days\" gives \"59\" on the fix but \"60\" on the base";
  const report = render(
    { step: "pick_issue", status: "ok", issue: "A" },
    { step: "commit_fix", issue: "A", status: "ok" },
    { step: "compare", issue: "A", status: "failed", verdict: "rejected", reason: rejected },
    { step: "record_outcome", issue: "A", outcome: "failed", reason: rejected },
    { step: "pick_issue", status: "ok", issue: "A", retry: "true" },
    { step: "commit_fix", issue: "A", status: "ok" },
    { step: "compare", issue: "A", status: "ok", verdict: "passed", note },
    { step: "record_outcome", issue: "A", outcome: "merged" },
    { step: "pick_issue", status: "ok", issue: "B" },
    { step: "commit_fix", issue: "B", status: "ok" },
    { step: "compare", issue: "B", status: "failed", verdict: "rejected", reason: "the Tester could not finish: a.test.js ran out of time on the fix" },
    { step: "record_outcome", issue: "B", outcome: "failed", reason: "the Tester could not finish: a.test.js ran out of time on the fix" },
  );
  assert.equal(sectionOf(report, "Fixed and merged (1)")[1], `  - Tested by the Tester: passed; \`${note}\` [7]`);
  assert.deepEqual(sectionOf(report, "Rejected by the Tester (2)"), [
    `- \`A\` (not recorded) in not recorded: \`${rejected}\`; tried again with this feedback [1, 3]`,
    "- `B` (not recorded) in not recorded: `the Tester could not finish: a.test.js ran out of time on the fix` [9, 11]",
  ]);
  assert.equal(sectionOf(report, "Retried with feedback (1)")[1], `  - Tested by the Tester: rejected, \`${rejected}\` [3]`);
  assert.deepEqual(sectionOf(report, "Went wrong (2)"), [
    "- 1 × rejected by the Tester: the fix changed what the code does, or ran fewer tests, than the base (1 then retried with feedback) [4]",
    "- 1 × the Tester could not finish its checks (a timeout or a broken base, not the fix) [12]",
  ]);
  const page = renderHtml(logOf({ step: "pick_issue", status: "ok", issue: "A" }, { step: "compare", issue: "A", status: "ok", verdict: "passed", note }), { title: "T", logName: "L" });
  assert.ok(page.includes(`<dt>Tested by the Tester</dt><dd>passed; <code>${note}</code></dd>`));
  assert.match(page, /<h2>Rejected by the Tester \(0\)<\/h2><p>None in the log\.<\/p>/);
});

test("a merged issue SonarQube still shows open on main is explained and needs a human", () => {
  const fix = (status) =>
    render(
      { event: "start", project: "proj" },
      { step: "pick_issue", status: "ok", issue: "A", rule: "js:S1" },
      { step: "open_pr", issue: "A", pr: 7, url: "https://x.invalid/7" },
      { step: "merge_pr", issue: "A", pr: 7, sha: "abc123" },
      { step: "confirm_on_main", issue: "A", issue_status: status },
      { step: "record_outcome", issue: "A", outcome: "merged" },
      { step: "check_main_gate", main_gate: "OK", main_sha: "abc123" },
    );
  const open = fix("still open");
  assert.deepEqual(sectionOf(open, "Needs a human"), [
    "- Check `A`: its fix was merged ([PR #7](https://x.invalid/7)), but SonarQube analysed main at the merge commit `abc123` and still shows the issue open. So the change did not remove what rule `js:S1` flags there. Open the [SonarQube issue](https://sonarcloud.io/project/issues?id=proj&open=A), see what it still points at, and fix it by hand or accept it in SonarQube [1, 2, 4, 5, 6]",
  ]);
  assert.equal(summaryOf(open)[2], "- Needs a human: check `A`: merged, but SonarQube still shows it open on main [1, 2, 4, 5, 6]");
  assert.match(sectionOf(fix("not confirmed"), "Needs a human")[0], /^- Check `A` later: .* so the log cannot say whether the issue is gone\. Open the \[SonarQube issue\]/);
  assert.deepEqual(sectionOf(fix("fixed"), "Needs a human"), ["None in the log."]);
});

test("a try followed by a retry with feedback is not counted as given up", () => {
  const report = render(
    { step: "pick_issue", status: "ok", issue: "A" },
    { step: "open_pr", issue: "A", pr: 7, url: "https://x.invalid/7" },
    { step: "wait_for_gate", issue: "A", status: "failed", gate: "ERROR", new_issues: 1 },
    { step: "record_outcome", issue: "A", outcome: "closed", reason: "quality gate ERROR" },
    { step: "pick_issue", status: "ok", issue: "A", retry: true },
    { step: "open_pr", issue: "A", pr: 8, url: "https://x.invalid/8" },
    { step: "record_outcome", issue: "A", outcome: "merged" },
  );
  assert.match(report, /## Retried with feedback \(1\)/);
  assert.match(report, /^- `A` .*: `quality gate ERROR`, SonarQube found 1 new issue\(s\), \[PR #7\]\(https:\/\/x\.invalid\/7\); tried again with this feedback \[1, 2, 3, 4\]$/m);
  assert.match(report, /## Fixed and merged \(1\)/);
  assert.match(report, /\[PR #8\]\(https:\/\/x\.invalid\/8\), .*, issue on main: not recorded, on its second try, with the feedback from the first, the change itself is not in this log \[5, 6, 7\]$/m);
  assert.match(summaryOf(report)[0], /^- Merged \/ tried: 1 \/ 2\. 2 fix attempts on 1 issue \(1 was a retry with feedback\)/);
  assert.match(report, /## Tried and gave up \(0\)/);
});
