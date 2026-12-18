import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createLogger, formatLine } from "../src/core/log.js";
import { createState, loadState } from "../src/core/state.js";
import { tempDir } from "./helpers.js";

test("values stay on one line and secrets are removed", () => {
  const line = formatLine("T", { a: 1, b: "two words\nand=more", c: "x-hunter2-y", d: undefined, e: null }, ["hunter2"]);
  assert.equal(line, String.raw`T a=1 b="two words\nand=more" c=x-[removed]-y`);
});

test("each line is numbered, appended and recorded in state", (t) => {
  const dir = tempDir(t);
  const logPath = join(dir, "runs", "night.log");
  const statePath = join(dir, "state", "progress.json");
  const state = createState({ nightId: "n", startedAt: "a", deadlineAt: "b" });
  const log = createLogger({ logPath, statePath, state, now: () => new Date(0) });
  log({ event: "start" });
  log({ event: "stop" });
  assert.equal(
    readFileSync(logPath, "utf8"),
    "1970-01-01T00:00:00.000Z seq=1 event=start\n1970-01-01T00:00:00.000Z seq=2 event=stop\n",
  );
  assert.deepEqual(loadState(statePath).log, { seq: 2, lastLine: "1970-01-01T00:00:00.000Z seq=2 event=stop" });
});
