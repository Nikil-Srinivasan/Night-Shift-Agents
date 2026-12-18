import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig } from "../src/config.js";
import { createState, loadState, saveState } from "../src/core/state.js";
import { main, runNight } from "../src/index.js";
import { fakeCrew, tempDir } from "./helpers.js";

const print = () => {};
const night = (root, options) => runNight({ config: loadConfig(join(root, ".env")), dryRun: false, root, print, ...options });

test("--dry-run finishes, and writes only dry-run files", async (t) => {
  const root = tempDir(t);
  const lines = [];
  const errors = [];
  const code = await main(["--dry-run"], { root, print: (line) => lines.push(line), printError: (line) => errors.push(line) });
  assert.equal(code, 0);
  assert.match(errors.join(), /Not set in .env: SONAR_TOKEN/);
  assert.deepEqual(readdirSync(root).sort(), ["runs", "state"]);
  assert.deepEqual(readdirSync(join(root, "state")), ["dry-run-progress.json"]);
  const state = loadState(join(root, "state", "dry-run-progress.json"));
  assert.equal(state.status, "finished");
  assert.equal(state.stopReason, "pick_issue not_implemented");
  const log = readFileSync(join(root, "runs", `dry-run-${state.nightId}.log`), "utf8");
  assert.equal(log, `${lines.join("\n")}\n`);
  assert.match(log, /seq=2 agent=scout step=pick_issue status=not_implemented/);
});

test("a real night is refused while the agents are placeholders", async (t) => {
  const root = tempDir(t);
  const errors = [];
  assert.equal(await main([], { root, print, printError: (line) => errors.push(line) }), 1);
  assert.match(errors.join(), /Only --dry-run works/);
  assert.deepEqual(readdirSync(root), []);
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
    pick_issue: () => ({ status: saved ? "none" : "ok" }),
    prepare_branch: () => {
      saved = loadState(join(root, "state", "progress.json"));
      return { status: "failed" };
    },
  });
  await night(root, { crew });
  assert.equal(saved.current.lastStep, "pick_issue");
  assert.deepEqual(saved.checkpoint.nextNodeIds, ["prepare_branch"]);
});

test("tried issues carry over, and an unfinished night is never overwritten", async (t) => {
  const root = tempDir(t);
  const path = join(root, "state", "progress.json");
  const attempted = { KEY: { outcome: "merged" } };
  const previous = createState({ nightId: "2026-12-17", startedAt: "a", deadlineAt: "b", attempted });
  saveState(path, previous);
  await assert.rejects(night(root, { crew: fakeCrew() }), /did not finish/);
  assert.deepEqual(loadState(path), previous);
  assert.equal(existsSync(join(root, "runs")), false);

  saveState(path, { ...previous, status: "finished" });
  assert.deepEqual((await night(root, { crew: fakeCrew({ pick_issue: "none" }) })).attempted, attempted);
});
