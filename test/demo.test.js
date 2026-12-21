import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

test("npm run demo:plug-pull pulls the plug twice and shows that nothing was done twice", (t) => {
  const demo = spawnSync(process.execPath, [join(import.meta.dirname, "..", "scripts", "demo-plug-pull.js")], {
    encoding: "utf8",
    timeout: 60_000,
  });
  const folder = /Working folder: (\S+)/.exec(demo.stdout)?.[1];
  if (folder) t.after(() => rmSync(folder, { recursive: true, force: true }));
  assert.equal(demo.status, 0, demo.stderr);
  const out = demo.stdout;
  assert.match(out, /Plug pulled in the middle of run_tirion/);
  assert.match(out, /Plug pulled right after the pull request was merged/);
  assert.match(out, /\[run 2\] .* fixer +run_tirion +issue=A status=ok/);
  assert.match(out, /event=resume message="resumed at step run_tirion of issue A"/);
  assert.match(out, /event=resume message="resumed at step merge_pr of issue A"/);
  assert.match(out, /^nothing done twice: 2 PRs, 2 merges, 3 Tirion calls$/m);
});
