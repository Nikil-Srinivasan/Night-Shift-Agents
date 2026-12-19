import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createState, describeResume, loadState, saveState, takeLock } from "../src/core/state.js";
import { tempDir } from "./helpers.js";

test("state survives a save and load, and leaves no temporary file", (t) => {
  const path = join(tempDir(t), "state", "progress.json");
  assert.equal(loadState(path), null);
  const state = createState({ nightId: "2026-12-18", startedAt: "a", deadlineAt: "b" });
  saveState(path, state);
  assert.deepEqual(loadState(path), state);
  assert.equal(existsSync(`${path}.tmp`), false);
});

test("a crash while writing leaves the previous state readable", (t) => {
  const path = join(tempDir(t), "progress.json");
  const state = createState({ nightId: "2026-12-18", startedAt: "a", deadlineAt: "b" });
  saveState(path, state);
  writeFileSync(`${path}.tmp`, '{"schemaVersion":1,"nigh');
  assert.deepEqual(loadState(path), state);
  saveState(path, { ...state, status: "finished" });
  assert.equal(loadState(path).status, "finished");
});

test("the resume point names the step and issue when they are known", () => {
  const at = (nextNodeIds) => ({ nextNodeIds });
  assert.equal(describeResume({ checkpoint: at(["open_pr"]), current: { issueKey: "K" } }), "resumed at step open_pr of issue K");
  assert.equal(describeResume({ checkpoint: at([]), current: { issueKey: "K" } }), "resumed at step final of issue K");
  assert.equal(describeResume({ checkpoint: at(["pick_issue"]), current: null }), "resumed at step pick_issue");
  assert.equal(describeResume({ checkpoint: null, stopReason: "max fixes" }), "resumed at step check_main_gate");
  assert.equal(describeResume({ checkpoint: null, stopReason: null }), "resumed between fixes");
});

test("a live process keeps the lock; a dead or unreadable one loses it", (t) => {
  const path = join(tempDir(t), "state", "night.lock");
  takeLock(path)();
  assert.equal(existsSync(path), false);
  writeFileSync(path, String(process.ppid));
  assert.throws(() => takeLock(path), /Another night is running/);
  const { pid } = spawnSync(process.execPath, ["--version"]);
  for (const owner of [String(pid), ""]) {
    writeFileSync(path, owner);
    takeLock(path)();
    assert.equal(existsSync(path), false);
  }
});

test("damaged or unknown state is an error, not a fresh start", (t) => {
  const path = join(tempDir(t), "progress.json");
  writeFileSync(path, '{"schemaVersion":');
  assert.throws(() => loadState(path), /Cannot read/);
  for (const text of ["null", '{"schemaVersion":2}']) {
    writeFileSync(path, text);
    assert.throws(() => loadState(path), /unsupported schemaVersion/);
  }
});
