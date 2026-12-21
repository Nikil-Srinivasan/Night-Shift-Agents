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
const handoverOf = (report) => report.split("\n").slice(2, 5);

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
  assert.equal(facts.length, 18);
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

test("the report starts with a three-line handover: done, went wrong and why, and what needs the human first", () => {
  assert.deepEqual(handoverOf(expected), [
    "- Done: I worked on 5 issues and merged 2: `AY-1`, `AY-5`, for about $1.50 [2, 7, 8, 13, 18, 21, 25]",
    "- Went wrong: 3 issues did not make it: `AY-2` (`tests failed (exit 1)`), `AY-3` (`quality gate ERROR: new_violations=1 (fails if > 0)`), `AY-4` (an error in `merge_pr`); I was knocked over once and picked up where I left off [10, 12, 17, 20]",
    "- You first (1 of 5, all under Needs a human): check the gate on main: `ERROR` at commit `bbbbbbbbbbbb`, failing `new_coverage=71 (fails if < 80)` [27]",
  ]);
  assert.equal(expected.split("\n")[5], "");
});

test("a quiet night's handover says nothing went wrong and nothing needs the human", () => {
  const quiet = render(
    { event: "start" },
    { step: "pick_issue", status: "ok", issue: "A" },
    { step: "confirm_on_main", issue: "A", issue_status: "fixed" },
    { step: "record_outcome", issue: "A", outcome: "merged", spent_usd: 0.4 },
    { event: "stop", reason: "no issues left" },
    { step: "check_main_gate", main_gate: "OK" },
  );
  assert.deepEqual(handoverOf(quiet), [
    "- Done: I worked on 1 issue and merged 1: `A`, for about $0.40 [2, 4]",
    "- Went wrong: nothing, as far as the log knows.",
    "- You first: nothing. Enjoy the coffee while it is hot.",
  ]);
  const idle = render({ event: "start" }, { event: "stop", reason: "no issues left" });
  assert.equal(handoverOf(idle)[0], "- Done: no fixes; I stopped because `no issues left` [2]");
  assert.match(handoverOf(idle)[2], /^- You first: check the gate on main: not recorded$/);
});

test("the handover owns up to merging nothing, pauses, errors and restarts", () => {
  const [done, wrong, first] = handoverOf(
    render(
      { step: "pick_issue", status: "ok", issue: "A" },
      { event: "fault", step: "open_pr", issue: "A", error: "broken" },
      { event: "resume", message: "m" },
      { event: "resume", message: "m" },
      { step: "pick_issue", status: "ok", issue: "B" },
      { event: "stop", reason: "STOP file", issue: "B", paused_before: "open_pr" },
      { step: "pick_issue", status: "ok", issue: "A" },
      { step: "record_outcome", issue: "A", outcome: "closed", reason: "quality gate ERROR" },
      { step: "check_main_gate", main_gate: "OK" },
    ),
  );
  assert.equal(done, "- Done: I worked on 2 issues and merged none, so the code is exactly as messy as you left it [1, 5, 7]");
  assert.equal(
    wrong,
    "- Went wrong: 1 issue did not make it: `A` (`quality gate ERROR`); the STOP file paused 1 fix; I hit 1 error along the way; I was knocked over 2 times and picked up where I left off [2, 3, 4, 6, 8]",
  );
  assert.match(first, /^- You first \(1 of 3, all under Needs a human\): delete the STOP file and run again to finish `B` \[6\]$/);
});

test("the page is self-contained: no scripts, nothing loaded from elsewhere, and the Needs you box first", () => {
  const page = renderHtml(readFileSync(join(FIXTURES, LOG), "utf8"), { title: "Morning <night>", logName: `runs/${LOG}` });
  assert.match(page, /^<!doctype html>\n/);
  assert.match(page, /<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">/);
  assert.doesNotMatch(page, /<script|<link|<img|<iframe|\bsrc=|@import|url\(/i);
  assert.ok(page.includes("<title>Morning &lt;night&gt;</title>"));
  const hrefs = [...page.matchAll(/href="([^"]*)"/g)].map(([, href]) => href);
  // One link per card, and PR #9 again in Needs you.
  assert.deepEqual(hrefs.sort(), [10, 7, 8, 9, 9].map((pr) => `https://github.com/owner/shop/pull/${pr}`));
  const body = page.slice(page.indexOf("<body>"));
  assert.ok(body.indexOf('class="needs"') < body.indexOf("Handover"));
  assert.ok(body.indexOf("Handover") < body.indexOf('class="timeline"'));
  const needs = /<section class="needs">.*?<\/section>/.exec(page)[0];
  assert.equal(needs.match(/<li>/g).length, 5);
  // Every fact in a list names its log lines, as in the Markdown report.
  for (const item of page.match(/<li>.*?<\/li>/g)) {
    if (!item.includes('class="key')) assert.match(item, / \[[\d, ]+\]<\/li>$/, item);
  }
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
  assert.match(report, /^- Hours worked: .*, including 0h 0m of planned waits between fixes \[1, 2, 3\]$/m);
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
  assert.equal(lines[1], "5 issues worked on · 2 merged · 3 not fixed · 1h 15m on the clock · about $1.50");
  assert.deepEqual(lines.slice(3, 6), handoverOf(expected));
  for (const pr of [7, 8, 9, 10]) assert.ok(content.includes(`[PR #${pr}](https://github.com/owner/shop/pull/${pr})`), `PR #${pr}`);
  assert.match(content, /^PRs: \[PR #7\]\(\S+\) `AY-1`: merged \[3, 7\], \[PR #8\]\(\S+\) `AY-3`: not fixed \[14, 17\],/m);
  assert.match(content, /^Gate on main: `ERROR` at commit `bbbbbbbbbbbb`, failing `new_coverage=71 \(fails if < 80\)` \[27\]$/m);
  assert.match(content, /^Full report, with the log lines in brackets: reports\/morning-2026-12-18\.md$/m);
});

test("the digest of a night without PRs or spending says so", () => {
  const digest = renderDigest(logOf({ event: "start" }, { event: "stop", reason: "no issues left" }), { title: "T", reportPath: "r.md" });
  assert.match(digest, /^0 issues worked on · 0 merged · 0 not fixed · 0h 0m on the clock · spend not recorded$/m);
  assert.match(digest, /^PRs: none$/m);
  assert.match(digest, /^Gate on main: not recorded$/m);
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
  assert.match(report, /^- Hours worked: 1h 5m, .*, including 1h 0m of planned waits between fixes \[1, 2, 3\]$/m);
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
  assert.match(report, /^- Started 2026-12-18T12:00:00\.000Z: 0h 3m, 1 fix tried, 1 merged, stopped because `max fixes` \[1, 4\]$/m);
  assert.match(
    report,
    /^- Started 2026-12-18T20:00:00\.000Z: 1h 3m \(1h 0m of it planned waits\), 1 fix tried, 0 merged, stopped because `no issues left` \[5, 9\]$/m,
  );
  assert.doesNotMatch(render({ event: "start" }, { event: "finish" }), /Runs in this log/);
});

test("a Tirion run without a reported cost is named in the spend, not hidden in it", () => {
  const report = render(
    { event: "start" },
    { step: "run_tirion", issue: "A", cost_unknown: true, budget_counted_usd: 2 },
    { event: "finish", spent_usd: 2.17 },
  );
  assert.match(
    report,
    /^- Estimated spend: \$2\.17, of which \$2\.00 is the full budget of 1 Tirion run\(s\) that reported no cost \[2, 3\]$/m,
  );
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
  assert.match(report, /\[PR #8\]\(https:\/\/x\.invalid\/8\), issue on main: not recorded, on its second try, with the feedback from the first \[5, 6, 7\]$/m);
  assert.match(report, /## Tried and gave up \(0\)/);
});
