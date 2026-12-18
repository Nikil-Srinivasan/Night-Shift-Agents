import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { stopReason } from "../src/core/safety.js";
import { tempDir } from "./helpers.js";

test("each limit stops the night, and nothing else does", (t) => {
  const stopPath = join(tempDir(t), "STOP");
  const check = ({ totals, ...rest } = {}) =>
    stopReason({
      state: { deadlineAt: "2026-12-19T06:00:00Z", totals: { fixesStarted: 4, spentUsd: 9.99, ...totals } },
      limits: { maxFixes: 5, nightBudgetUsd: 10 },
      stopPath,
      faultsInARow: 2,
      now: new Date("2026-12-19T05:59:59Z"),
      ...rest,
    });
  assert.equal(check(), null);
  assert.equal(check({ now: new Date("2026-12-19T06:00:00Z") }), "night length");
  assert.equal(check({ totals: { fixesStarted: 5 } }), "max fixes");
  assert.equal(check({ totals: { spentUsd: 10 } }), "night budget");
  assert.equal(check({ faultsInARow: 3 }), "repeated faults");
  writeFileSync(stopPath, "");
  assert.equal(check(), "STOP file");
});
