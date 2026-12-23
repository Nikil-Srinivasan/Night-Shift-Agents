import { existsSync } from "node:fs";

export const MAX_FAULTS_IN_A_ROW = 3;

/** The crew may only push to its own branches. */
export const BRANCH_PREFIX = "nightcrew/";
const FIX_BRANCH = new RegExp(String.raw`^${BRANCH_PREFIX}\w[\w-]*$`);

// Every git command the crew uses. Others, such as send-pack, could push without passing the check below.
const GIT_COMMANDS = new Set(
  "add apply branch checkout clean clone commit diff fetch log ls-remote merge-base push rev-parse show status worktree".split(" "),
);

// Every GitHub request that changes something. None of them can write to a branch except by merging a pull request.
const GITHUB_WRITES = [
  /^POST \/pulls$/,
  /^PATCH \/pulls\/\d+$/,
  /^PUT \/pulls\/\d+\/merge$/,
  /^POST \/issues\/\d+\/comments$/,
  // The reviewer's verdict, and the only way a pull request can be approved.
  /^POST \/pulls\/\d+\/reviews$/,
];

const PROTECTED_FILE = /^\.github\/|(^|\/)(sonar-project\.properties|\.env[^/]*)$/;

/** Files no fix may touch. Scout skips their issues, and the Fixer rejects a change to one. */
export const isProtectedFile = (file) => PROTECTED_FILE.test(file);

export function assertFixBranch(branch) {
  if (!FIX_BRANCH.test(branch)) throw new Error(`Refusing to push to ${JSON.stringify(branch)}: only ${BRANCH_PREFIX}* is allowed`);
}

/** Throws unless a push names only fix branches, in full. Anything it does not recognise is refused. */
function assertSafePush(args) {
  const split = args.indexOf("--");
  const options = args.slice(0, Math.max(split, 0));
  const [remote, ...refspecs] = args.slice(split + 1);
  const refs = [...refspecs];
  for (const option of options) {
    if (option === "--quiet") continue;
    const lease = /^--force-with-lease=(.+)$/.exec(option)?.[1];
    if (!lease) throw new Error(`Refusing to push with ${JSON.stringify(option)}`);
    refs.push(lease.replace(/^(.*):([0-9a-f]+)$/, "$2:$1"));
  }
  if (split === -1 || !remote || refspecs.length === 0) throw new Error("Refusing to push without naming the remote and branch");
  for (const ref of refs) {
    const branch = /^(?:[0-9a-f]{40,64})?:refs\/heads\/([^:]+)$/.exec(ref)?.[1];
    assertFixBranch(branch ?? ref);
  }
}

/** Checked before every git command: no push to main, and no push at all in a dry run. */
export function assertSafeGit([command, ...args], { dryRun = false } = {}) {
  if (!GIT_COMMANDS.has(command)) throw new Error(`Refusing to run git ${command}`);
  if (command !== "push") return;
  if (dryRun) throw new Error("Refusing to push in a dry run");
  assertSafePush(args);
}

/** Checked before every GitHub request: only known changes, and none at all in a dry run. */
export function assertSafeGithub(method, path, { dryRun = false } = {}) {
  if (method === "GET") return;
  const request = `${method} ${path}`;
  if (dryRun) throw new Error(`Refusing GitHub ${request} in a dry run`);
  if (!GITHUB_WRITES.some((allowed) => allowed.test(request))) throw new Error(`Refusing GitHub ${request}`);
}

/** Whether a person asked the crew to stop by creating the STOP file. */
export const stopRequested = (stopPath) => existsSync(stopPath);

/**
 * Returns why no new fix may start, or null when one may. Only the STOP file also stops a fix that
 * has started: the other limits let it finish, as each of its steps has its own time limit.
 */
export function stopReason({ state, limits, stopPath, faultsInARow = 0, now = new Date() }) {
  if (stopRequested(stopPath)) return "STOP file";
  if (now >= new Date(state.deadlineAt)) return "night length";
  if (state.totals.fixesStarted >= limits.maxFixes) return "max fixes";
  if (state.totals.spentUsd >= limits.nightBudgetUsd) return "night budget";
  if (faultsInARow >= MAX_FAULTS_IN_A_ROW) return "repeated faults";
  return null;
}
