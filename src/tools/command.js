import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { CommandSubagentRunner, LocalSandbox, createShellSubagentProfile } from "@future-agi/omega-core";

const execute = promisify(execFile);

/** Runs a short command with its input closed, so it cannot wait for a person to type. */
export function runCommand(command, args, options) {
  const running = execute(command, args, options);
  running.child.stdin?.end();
  return running;
}

/**
 * Runs a program under Omega's subagent runner, as in cookbook recipe 52. It gets its own process
 * group, which is killed whole at the time limit, and only PATH, HOME, the temp directory, the user's
 * name and `env`: never the crew's tokens. Tirion needs the name to find its saved login on a Mac. A failure is a status (`failed`, `timed_out`), not an exception.
 */
export function runSupervised({ name, command, args, cwd, env: extraEnv = {}, timeoutMs }) {
  const { USER, LOGNAME } = process.env;
  const env = { ...(USER && { USER }), ...(LOGNAME && { LOGNAME }), ...extraEnv };
  return new CommandSubagentRunner().run({
    task: name,
    stdin: "", // Nothing may wait for a person to type.
    profile: createShellSubagentProfile({ id: name, name, command, args, env, timeoutMs }),
    sandbox: new LocalSandbox({ mode: "local", root: cwd, inheritEnv: false, tempDirectory: "shared" }),
  });
}
