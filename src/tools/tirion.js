import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { runSupervised } from "./command.js";

const run = promisify(execFile);
const CONNECTION_LOST = 75;
const GRACE_SECONDS = 60; // Tirion stops itself at its own time limit; this is the backstop.

function readResult(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return {}; // Tirion was killed before it could write one.
  }
}

function failureReason({ status, exitCode, stderr }, result) {
  if (status === "timed_out" || exitCode === 143) return "Tirion ran out of time";
  if (exitCode === CONNECTION_LOST) return "Tirion lost its connection";
  const detail = (result.error ?? stderr).trim().slice(0, 300);
  return `Tirion failed (exit ${exitCode})${detail ? `: ${detail}` : ""}`;
}

/** The headless Tirion CLI. `command` is replaced in tests. */
export function createTirion({ timeoutSeconds, command = ["tirion"] }) {
  const [program, ...firstArgs] = command;

  /** What a session cost in US dollars, or null when Tirion does not know the full cost. */
  async function readCost(sessionId) {
    try {
      const { stdout } = await run(program, [...firstArgs, "sessions", "show", sessionId, "--json"], { timeout: 30_000 });
      const { estimated_usd_micros: micros, pricing_coverage_unknown: incomplete } = JSON.parse(stdout).data.metadata.cost;
      return Number.isFinite(micros) && !incomplete ? micros / 1_000_000 : null;
    } catch {
      return null;
    }
  }

  return {
    /** Runs one prompt in `cwd`. It can never ask a person: whatever would ask fails the run. */
    async run({ prompt, cwd, sessionId, resultFile, budgetUsd }) {
      mkdirSync(dirname(resultFile), { recursive: true });
      rmSync(resultFile, { force: true });
      const outcome = await runSupervised({
        name: "tirion",
        command: program,
        args: [
          ...firstArgs,
          ...["--prompt", prompt],
          ...["--prompt-permission-mode", "fail-on-ask"],
          ...["--access", "workspace"],
          ...["--timeout", String(timeoutSeconds)],
          ...["--session-id", sessionId],
          ...["--result-file", resultFile],
          "--no-memory-auto-save",
          "--quiet",
        ],
        cwd,
        env: { TIRION_SESSION_COST_CAP_USD: String(budgetUsd) },
        timeoutMs: (timeoutSeconds + GRACE_SECONDS) * 1000,
      });
      const result = readResult(resultFile);
      const ok = outcome.status === "succeeded" && result.exit_classification === "success";
      return {
        ok,
        exit: outcome.exitCode,
        classification: result.exit_classification ?? outcome.status,
        reason: ok ? null : failureReason(outcome, result),
        connectionLost: outcome.exitCode === CONNECTION_LOST,
        costUsd: await readCost(sessionId),
      };
    },

    /** Kills a Tirion that outlived a crashed night. Its unique session id proves the process is ours. */
    async stopLeftover(sessionId) {
      const find = () =>
        run("pgrep", ["-f", "--", `--session-id ${sessionId}`]).then(
          ({ stdout }) => stdout.trim().split("\n").map(Number),
          (error) => {
            if (error.code === 1) return []; // No match.
            throw new Error("Cannot check for a leftover Tirion process", { cause: error });
          },
        );
      for (let tries = 0; tries < 50; tries += 1) {
        const pids = await find();
        if (pids.length === 0) return;
        for (const pid of pids) {
          for (const target of [-pid, pid]) {
            try {
              process.kill(target, "SIGKILL"); // First its whole process group, then the process.
            } catch (error) {
              if (error.code !== "ESRCH") throw error;
            }
          }
        }
        await delay(100);
      }
      throw new Error(`A leftover Tirion process did not stop (session ${sessionId})`);
    },
  };
}
