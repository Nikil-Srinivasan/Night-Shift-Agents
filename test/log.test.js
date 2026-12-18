import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createLogger, formatLine, parseLine, repairLog } from "../src/core/log.js";
import { createState, loadState } from "../src/core/state.js";
import { tempDir } from "./helpers.js";

test("values stay on one line and secrets are removed", () => {
  const line = formatLine("T", { a: 1, b: "two words\nand=more", c: "x-hunter2-y", d: undefined, e: null }, ["hunter2"]);
  assert.equal(line, String.raw`T a=1 b="two words\nand=more" c=x-[removed]-y`);
});

test("a written line reads back the same, and anything else is refused", () => {
  const time = "2026-12-18T22:00:00.000Z";
  const fields = { a: "1", b: 'say "hi" \\ two=2\nnext', c: "", url: "https://x.invalid/a?b" };
  assert.deepEqual(parseLine(formatLine(time, fields)), { time, ...fields });
  for (const line of ["", "garbage", time, `${time} a=1 b`, `${time} a="open`, `${time} a="\\x"`, "yesterday a=1"]) {
    assert.equal(parseLine(line), null, line);
  }
});

test("repair restores a missing or half-written last line, once", (t) => {
  const path = join(tempDir(t), "runs", "night.log");
  repairLog(path, { lastLine: "T seq=1" });
  assert.equal(readFileSync(path, "utf8"), "T seq=1\n");
  for (const text of ["é seq=1\n", "é seq=1\nT se", "é seq=1\nT seq=2", "é seq=1\nT seq=2\n"]) {
    writeFileSync(path, text);
    repairLog(path, { lastLine: "T seq=2" });
    assert.equal(readFileSync(path, "utf8"), "é seq=1\nT seq=2\n");
  }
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
