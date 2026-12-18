import { dirname, resolve } from "node:path";
import { assertSafeGit } from "../core/safety.js";
import { runCommand } from "./command.js";

const TIMEOUT_MS = 10 * 60_000;

// The target repo and Tirion can write to the clone, so nothing configured there may run a program.
// Signing could ask for a passphrase.
const SAFE_CONFIG = ["core.hooksPath=/dev/null", "core.fsmonitor=false", "credential.helper=", "commit.gpgSign=false"].flatMap(
  (setting) => ["-c", setting],
);

export const githubUrl = (repo) => `https://github.com/${repo}.git`;

/** Where the target repo is cloned. */
export const clonePath = (root, repo) => resolve(root, "workdir", String(repo).replace("/", "__"));

/** Passes the token to git for github.com only, through the environment, so it is never stored or visible in `ps`. */
export function githubAuth(token) {
  if (!token) return {};
  const credentials = Buffer.from(`x-access-token:${token}`).toString("base64");
  return {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${credentials}`,
  };
}

/**
 * Returns `git(args, { env })`, which resolves to trimmed stdout and throws when git fails. It ignores
 * the machine's own git settings, never prompts, and never uses a repository above `cwd`. It refuses
 * every push that could reach anything but a fix branch, and in a dry run every push.
 */
export function createGit(cwd, { dryRun = false } = {}) {
  const { PATH, HOME, TMPDIR } = process.env;
  return async function git(args, { env = {} } = {}) {
    assertSafeGit(args, { dryRun });
    try {
      const { stdout } = await runCommand("git", [...SAFE_CONFIG, ...args], {
        cwd,
        timeout: TIMEOUT_MS,
        maxBuffer: 64 * 1024 * 1024,
        env: {
          PATH,
          HOME,
          ...(TMPDIR && { TMPDIR }),
          GIT_TERMINAL_PROMPT: "0",
          GIT_EDITOR: "true",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CEILING_DIRECTORIES: dirname(cwd),
          ...env,
        },
      });
      return stdout.trim();
    } catch (error) {
      throw new Error(`git ${args[0]} failed: ${error.stderr?.trim() || error.message}`, { cause: error });
    }
  };
}
