import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createState, loadState, saveState } from "../src/core/state.js";
import { tempDir } from "./helpers.js";

test("state survives a save and load, and leaves no temporary file", (t) => {
  const path = join(tempDir(t), "state", "progress.json");
  assert.equal(loadState(path), null);
  const state = createState({ nightId: "2026-12-18", startedAt: "a", deadlineAt: "b" });
  saveState(path, state);
  assert.deepEqual(loadState(path), state);
  assert.equal(existsSync(`${path}.tmp`), false);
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
