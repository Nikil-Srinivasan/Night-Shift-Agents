import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { openMemory, rememberedTries, rememberTry } from "../src/core/memory.js";
import { tempDir } from "./helpers.js";

const fix = { rule: "js:S1481", file: "cart.js", branch: "nightcrew/K", files: ["cart.js"], attempt: 1, prNumber: 7, gate: "ERROR" };
const aTry = (fields) => ({ nightId: "2026-12-20", issueKey: "K", tries: 1, outcome: "closed", reason: "quality gate ERROR", lastStep: "close_pr", fix, ...fields });

test("the crew's memory is a file under state/memory, written only once a try is remembered", async (t) => {
  const root = tempDir(t);
  const memory = openMemory(root);
  assert.deepEqual(await rememberedTries(memory, "K"), []);
  assert.equal(existsSync(join(root, "state")), false);
  await rememberTry(memory, aTry());
  assert.ok(existsSync(join(root, "state", "memory", "crew-memory.json")));
  const [record] = await openMemory(root).list("global");
  assert.equal(record.content, "Try 1 of issue K (js:S1481 in cart.js), night 2026-12-20: closed after close_pr because quality gate ERROR, PR #7");
  assert.deepEqual(record.tags, ["try", "issue:K"]);
  assert.equal(record.metadata.branch, "nightcrew/K");
  assert.deepEqual(record.metadata.files, ["cart.js"]);
  assert.equal(record.metadata.tirionAttempts, 1);
});

test("a try remembered again after a crash is kept once", async (t) => {
  const memory = openMemory(tempDir(t));
  await rememberTry(memory, aTry());
  await rememberTry(memory, aTry());
  assert.equal((await memory.list("global")).length, 1);
});

test("an issue's tries come back oldest first, without other issues' tries or other records", async (t) => {
  const memory = openMemory(tempDir(t));
  await rememberTry(memory, aTry({ tries: 2, outcome: "failed", reason: null, lastStep: undefined, fix: {} }));
  await rememberTry(memory, aTry());
  await rememberTry(memory, aTry({ issueKey: "OTHER" }));
  await memory.put({ kind: "semantic", scope: "global", content: "issue:K is old", tags: ["issue:K"], importance: 1 });
  assert.deepEqual(await rememberedTries(memory, "K"), [
    { nightId: "2026-12-20", tries: 1, outcome: "closed", reason: "quality gate ERROR", lastStep: "close_pr" },
    { nightId: "2026-12-20", tries: 2, outcome: "failed", reason: null, lastStep: null },
  ]);
});
