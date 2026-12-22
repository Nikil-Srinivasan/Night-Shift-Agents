import assert from "node:assert/strict";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig } from "../src/config.js";
import { openMemory, rememberedTries } from "../src/core/memory.js";
import { createState, loadState, pendingStep, saveState } from "../src/core/state.js";
import { createCrew, main, runNight } from "../src/index.js";
import { fakeCrew, issuesPage, mockFetch, sonarIssue, tempDir } from "./helpers.js";

const print = () => {};
const night = (root, options) => runNight({ config: loadConfig(join(root, ".env")), dryRun: false, root, print, ...options });

const SONAR_ENV = "SONAR_TOKEN=fake-token\nSONAR_ORG=org\nSONAR_PROJECT_KEY=proj\nSONAR_REGION=eu\n";

function rootWithSonar(t) {
  const root = tempDir(t);
  writeFileSync(join(root, ".env"), SONAR_ENV);
  return root;
}

test("--dry-run lists the next 5 issues, and writes only dry-run files", async (t) => {
  const root = rootWithSonar(t);
  const requests = mockFetch(t, () => issuesPage(["G", "F", "E", "D", "C", "B", "A"].map((key) => sonarIssue(key))));
  const lines = [];
  const errors = [];
  const code = await main(["--dry-run"], { root, print: (line) => lines.push(line), printError: (line) => errors.push(line) });
  assert.equal(code, 0);
  assert.match(errors.join(), /Not set in .env: GITHUB_TOKEN/);
  assert.equal(requests.length, 1);
  const [list] = lines.splice(2, 1);
  assert.match(list, /^Next 5 to pick:\n/);
  assert.deepEqual(list.split("\n").slice(1).map((line) => line.split(" ")[5]), ["A", "B", "C", "D", "E"]);
  assert.deepEqual(readdirSync(root).sort(), [".env", "reports", "runs", "state"]);
  assert.deepEqual(readdirSync(join(root, "reports")).map((name) => name.replace(/\d{4}-\d\d-\d\d/, "DATE")), ["dry-run-DATE.md"]);
  assert.deepEqual(readdirSync(join(root, "state")), ["dry-run-progress.json"]);
  const state = loadState(join(root, "state", "dry-run-progress.json"));
  assert.equal(state.status, "finished");
  assert.equal(state.stopReason, "dry run");
  assert.equal(state.totals.fixesStarted, 0);
  const log = readFileSync(join(root, "runs", `dry-run-${state.nightId}.log`), "utf8");
  assert.equal(log, `${lines.join("\n")}\n`);
  assert.match(log, /seq=2 agent=scout step=pick_issue status=listed candidates=7 skipped=0 ms=/);
});

test("--dry-run skips issues real nights tried or are fixing, and leaves their state alone", async (t) => {
  const root = rootWithSonar(t);
  mockFetch(t, () => issuesPage(["A", "B", "C"].map((key) => sonarIssue(key))));
  const path = join(root, "state", "progress.json");
  const real = createState({ nightId: "2026-12-17", startedAt: "a", deadlineAt: "b", attempted: { A: { outcome: "merged" } } });
  real.current = { issueKey: "B" };
  saveState(path, real);
  const lines = [];
  assert.equal(await main(["--dry-run"], { root, print: (line) => lines.push(line), printError: print }), 0);
  assert.match(lines[2], /^Next 1 to pick:\n1\. .* C "Remove it."$/);
  assert.deepEqual(loadState(path), real);
});

test("--dry-run skips the issue of a paused night", async (t) => {
  const root = rootWithSonar(t);
  mockFetch(t, () => issuesPage(["A", "B"].map((key) => sonarIssue(key))));
  const real = createState({ nightId: "2026-12-17", startedAt: "a", deadlineAt: "b" });
  Object.assign(real, { status: "paused", paused: { current: { issueKey: "A" }, checkpoint: {} } });
  saveState(join(root, "state", "progress.json"), real);
  const lines = [];
  assert.equal(await main(["--dry-run"], { root, print: (line) => lines.push(line), printError: print }), 0);
  assert.match(lines[2], /^Next 1 to pick:\n1\. .* B "Remove it."$/);
});

test("--dry-run fails without SonarQube settings, or when SonarQube refuses the token", async (t) => {
  const requests = mockFetch(t, () => new Response("", { status: 401 }));
  const empty = tempDir(t);
  const errors = [];
  assert.equal(await main(["--dry-run"], { root: empty, print, printError: (line) => errors.push(line) }), 1);
  assert.match(errors.join(), /every SONAR_ setting/);
  assert.deepEqual(readdirSync(empty), []);
  assert.equal(requests.length, 0);

  const lines = [];
  const options = { root: rootWithSonar(t), print: (line) => lines.push(line), printError: print };
  assert.equal(await main(["--dry-run"], options), 1);
  assert.match(lines.join("\n"), /event=fault .*step=pick_issue error=.*HTTP 401/);
});

test("a night saves the picked issue and logs why it was picked", async (t) => {
  const root = rootWithSonar(t);
  mockFetch(t, () => issuesPage([sonarIssue("A")]));
  const lines = [];
  let saved;
  const { scout } = createCrew({ config: loadConfig(join(root, ".env")), state: { attempted: {} }, root, dryRun: false });
  const crew = {
    ...fakeCrew({
      prepare_branch: () => {
        saved ??= loadState(join(root, "state", "progress.json"));
        return { status: "failed" };
      },
    }),
    scout,
  };
  await night(root, { crew, print: (line) => lines.push(line) });
  assert.equal(saved.current.issueKey, "A");
  assert.equal(saved.current.file, "src/a.js");
  assert.match(lines[1], /issue=A status=ok rule=javascript:S1481 severity=MEDIUM effort=5min file=src\/a.js line=3 candidates=1 skipped=0 ms=/);
});

test("a real night is refused until every required setting is filled in", async (t) => {
  const root = rootWithSonar(t);
  const errors = [];
  assert.equal(await main([], { root, print, printError: (line) => errors.push(line) }), 1);
  assert.match(errors.join(), /GITHUB_TOKEN.*A real night needs every one/);
  assert.deepEqual(readdirSync(root), [".env"]);
});

test("a real night ends with a report, here stopped before any fix", async (t) => {
  const root = rootWithSonar(t);
  writeFileSync(join(root, ".env"), `${SONAR_ENV}GITHUB_TOKEN=fake-github\nTARGET_REPO=owner/shop\nTARGET_TEST_COMMAND=true\n`);
  writeFileSync(join(root, "STOP"), "");
  mockFetch(t, (url) =>
    url.pathname.endsWith("/project_branches/list")
      ? Response.json({ branches: [{ isMain: true, commit: { sha: "abc" } }] })
      : Response.json({ projectStatus: { status: "OK" } }),
  );
  assert.equal(await main([], { root, print, printError: print, preflight: async () => [] }), 0);
  const { nightId, reportDate, status } = loadState(join(root, "state", "progress.json"));
  assert.equal(status, "finished");
  assert.equal(reportDate, nightId);
  const report = readFileSync(join(root, "reports", `morning-${nightId}.md`), "utf8");
  assert.match(report, /Stopped because: `STOP file` \[2\]/);
  // The report reads the SonarQube project, for its issue links, from the log alone.
  const [start] = readFileSync(join(root, "runs", `night-shift-${nightId}.log`), "utf8").split("\n");
  assert.match(start, / event=start night=\S+ dry_run=false project=proj sonar=eu$/);
  assert.match(report, /SonarQube gate on main: `OK` at commit `abc` \[3\]/);
});

test("unknown flags and bad settings exit with an error", async (t) => {
  const root = tempDir(t);
  const options = { root, print, printError: print };
  assert.equal(await main(["--dryrun"], options), 1);
  writeFileSync(join(root, ".env"), "MAX_FIXES_PER_NIGHT=none");
  assert.equal(await main(["--dry-run"], options), 1);
});

test("the night stops at the fix limit", async (t) => {
  const state = await night(tempDir(t), { crew: fakeCrew() });
  assert.equal(state.stopReason, "max fixes");
  assert.equal(state.totals.fixesStarted, 5);
});

test("the night stops when no issues are left", async (t) => {
  const state = await night(tempDir(t), { crew: fakeCrew({ pick_issue: "none" }) });
  assert.equal(state.stopReason, "no issues left");
  assert.equal(state.totals.fixesStarted, 0);
});

test("a STOP file prevents any fix, but the report still runs", async (t) => {
  const root = tempDir(t);
  writeFileSync(join(root, "STOP"), "");
  let reports = 0;
  const crew = fakeCrew({
    pick_issue: () => assert.fail("must not run"),
    write_report: () => ({ status: "ok", reports: (reports += 1) }),
  });
  assert.equal((await night(root, { crew })).stopReason, "STOP file");
  assert.equal(reports, 1);
});

test("a night cut off while it waits for the next fix keeps the planned time, and STOP ends the wait", async (t) => {
  const root = tempDir(t);
  writeFileSync(join(root, ".env"), "MINUTES_BETWEEN_FIXES=60");
  let time = Date.parse("2026-12-18T22:00:00Z");
  const starts = [];
  const crew = fakeCrew({
    run_tirion: () => {
      starts.push(new Date(time).toISOString());
      return { status: "ok" };
    },
  });
  const lines = [];
  const options = { crew, now: () => new Date(time), print: (line) => lines.push(line) };
  const cutOff = async () => {
    throw new Error("cut off");
  };
  await assert.rejects(night(root, { ...options, sleep: cutOff }), /cut off/);
  assert.equal(loadState(join(root, "state", "progress.json")).status, "running");

  time += 20 * 60_000;
  const sleep = async (ms) => {
    time += ms;
    if (starts.length === 2) writeFileSync(join(root, "STOP"), "");
  };
  const state = await night(root, { ...options, sleep });
  assert.deepEqual(starts, ["2026-12-18T22:00:00.000Z", "2026-12-18T23:00:00.000Z"]);
  assert.equal(state.stopReason, "STOP file");
  assert.equal(state.status, "finished");
  assert.ok(time < Date.parse("2026-12-18T23:01:00Z"));
  assert.equal(lines.filter((line) => line.includes("event=wait until=2026-12-18T23:00:00.000Z")).length, 2);
});

test("three faults in a row stop the night and are logged", async (t) => {
  const lines = [];
  const crew = fakeCrew({
    pick_issue: () => {
      throw new Error("broken");
    },
  });
  const state = await night(tempDir(t), { crew, print: (line) => lines.push(line) });
  assert.equal(state.stopReason, "repeated faults");
  assert.equal(lines.filter((line) => line.includes("event=fault")).length, 3);
});

test("a failed report fails the night", async (t) => {
  const crew = fakeCrew({
    pick_issue: "none",
    write_report: () => {
      throw new Error("broken");
    },
  });
  assert.equal((await night(tempDir(t), { crew })).status, "failed");
});

test("finished steps are on disk before the next step starts", async (t) => {
  const root = tempDir(t);
  let saved;
  const crew = fakeCrew({
    pick_issue: () => (saved ? { status: "none" } : { status: "ok", issueKey: "KEY" }),
    prepare_branch: () => {
      saved = loadState(join(root, "state", "progress.json"));
      return { status: "failed" };
    },
  });
  await night(root, { crew });
  assert.equal(saved.current.lastStep, "pick_issue");
  assert.equal(pendingStep(saved.checkpoint), "prepare_branch");
});

test("each handoff between the agents is logged", async (t) => {
  const lines = [];
  let picks = 0;
  const crew = fakeCrew({ pick_issue: () => ((picks += 1) === 1 ? { status: "ok", issueKey: "KEY" } : { status: "none" }) });
  await night(tempDir(t), { crew, print: (line) => lines.push(line) });
  const order = lines.map((line) => / (step=\w+|event=handoff from=\w+ to=\w+(?: issue=\w+)?)/.exec(line)?.[1]).filter(Boolean);
  assert.deepEqual(order.slice(0, 13), [
    "step=pick_issue",
    "event=handoff from=scout to=fixer issue=KEY",
    "step=prepare_branch",
    "step=run_tirion",
    "step=run_tests",
    "step=commit_fix",
    "event=handoff from=fixer to=tester issue=KEY",
    "step=plan_checks",
    "step=run_on_base",
    "step=run_on_fix",
    "step=compare",
    "event=handoff from=tester to=gatekeeper issue=KEY",
    "step=push_branch",
  ]);
  const ending = order.slice(order.lastIndexOf("step=pick_issue"));
  assert.deepEqual(ending.slice(0, 3), ["step=pick_issue", "event=handoff from=scout to=gatekeeper", "step=record_outcome"]);
});

test("what a try did is remembered, and Scout hands it on when it picks the issue again", async (t) => {
  const root = rootWithSonar(t);
  mockFetch(t, () => issuesPage([sonarIssue("A")]));
  const feedback = "The project's tests failed (exit 1). The end of their output:\nboom";
  const handed = [];
  // The real Scout and the real record_outcome, around a Fixer whose tests always fail.
  const crew = (options) => {
    const real = createCrew(options);
    const fake = fakeCrew({
      prepare_branch: () => {
        handed.push(options.state.current.pastTries ?? []);
        return { status: "ok", branch: "nightcrew/A" };
      },
      run_tests: () => ({ status: "failed", reason: "tests failed (exit 1)", feedback }),
    });
    const record = real.gatekeeper.find(({ name }) => name === "record_outcome");
    return { ...fake, scout: real.scout, gatekeeper: fake.gatekeeper.map((step) => (step.name === record.name ? record : step)) };
  };
  const lines = [];
  const state = await night(root, { crew, print: (line) => lines.push(line) });
  assert.equal(state.attempted.A.tries, 2);
  assert.deepEqual(handed, [[], [{ nightId: state.nightId, tries: 1, outcome: "failed", reason: "tests failed (exit 1)", lastStep: "run_tests" }]]);
  assert.match(lines.join("\n"), /step=pick_issue issue=A status=ok .*retry=true remembered_tries=1 /);
  const tries = await rememberedTries(openMemory(root), "A");
  assert.deepEqual(
    tries.map(({ tries: count, outcome }) => [count, outcome]),
    [
      [1, "failed"],
      [2, "failed"],
    ],
  );
});

test("tried issues carry over to the next night", async (t) => {
  const root = tempDir(t);
  const path = join(root, "state", "progress.json");
  const attempted = { KEY: { outcome: "merged" } };
  const previous = createState({ nightId: "2026-12-17", startedAt: "a", deadlineAt: "b", attempted });
  saveState(path, { ...previous, status: "finished" });
  assert.deepEqual((await night(root, { crew: fakeCrew({ pick_issue: "none" }) })).attempted, attempted);
});
