import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { runCommand, runSupervised } from "./command.js";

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
  const text = (result.error ?? stderr).trim().slice(0, 300);
  const detail = text ? `: ${text}` : "";
  return `Tirion failed (exit ${exitCode})${detail}`;
}

/** The ids of the processes running this session. */
async function findProcesses(sessionId) {
  try {
    const { stdout } = await runCommand("pgrep", ["-f", "--", `--session-id ${sessionId}`]);
    return stdout.trim().split("\n").map(Number);
  } catch (error) {
    if (error.code === 1) return []; // No match.
    throw new Error("Cannot check for a leftover Tirion process", { cause: error });
  }
}

/** Kills first the whole process group, then the process. */
function killProcess(pid) {
  for (const target of [-pid, pid]) {
    try {
      process.kill(target, "SIGKILL");
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  }
}

/** The headless Tirion CLI. `command` is replaced in tests. */
export function createTirion({ timeoutSeconds, settingsPath, command = ["tirion"] }) {
  const [program, ...firstArgs] = command;

  /**
   * What a session cost in US dollars, or null when Tirion does not know the full cost. Tirion finds a
   * session only from the folder it ran in.
   */
  async function readCost(sessionId, cwd) {
    try {
      const args = [...firstArgs, "sessions", "show", sessionId, "--json"];
      const { stdout } = await runCommand(program, args, { cwd, timeout: 30_000 });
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
          // It only edits files: a command that needs a permission would end the run and lose a good fix.
          ...["--deny-tool", "shell"],
          ...["--timeout", String(timeoutSeconds)],
          ...["--session-id", sessionId],
          ...["--result-file", resultFile],
          "--no-memory-auto-save",
          "--quiet",
        ],
        cwd,
        env: {
          TIRION_SESSION_COST_CAP_USD: String(budgetUsd),
          ...(settingsPath && { TIRION_SETTINGS_PATH: settingsPath }),
        },
        timeoutMs: (timeoutSeconds + GRACE_SECONDS) * 1000,
      });
      const result = readResult(resultFile);
      const ok = outcome.status === "succeeded" && result.exit_classification === "success";
      // For example no login or no such model: the model never answered, so nothing was spent.
      const neverStarted = result.exit_classification === "failure" && result.model_steps === 0;
      return {
        ok,
        exit: outcome.exitCode,
        classification: result.exit_classification ?? outcome.status,
        reason: ok ? null : failureReason(outcome, result),
        // A local model now and then sends a reply its server cannot read. A new attempt usually works.
        connectionLost: outcome.exitCode === CONNECTION_LOST || (!ok && /provider stream failed/.test(result.error)),
        neverStarted,
        costUsd: neverStarted ? 0 : await readCost(sessionId, cwd),
      };
    },

    /** Kills a Tirion that outlived a crashed night. Its unique session id proves the process is ours. */
    async stopLeftover(sessionId) {
      for (let tries = 0; tries < 50; tries += 1) {
        const pids = await findProcesses(sessionId);
        if (pids.length === 0) return;
        pids.forEach(killProcess);
        await delay(100);
      }
      throw new Error(`A leftover Tirion process did not stop (session ${sessionId})`);
    },
  };
}
