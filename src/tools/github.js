import { BRANCH_PREFIX, createGit, githubAuth, githubUrl } from "./git.js";
import { requestJson } from "./http.js";

const FIX_BRANCH = new RegExp(String.raw`^${BRANCH_PREFIX}\w[\w-]*$`);
const COMMENT_MARKER = "<!-- tech-debt-night-crew -->";

function assertFixBranch(branch) {
  if (!FIX_BRANCH.test(branch)) throw new Error(`Refusing to push to ${JSON.stringify(branch)}: only ${BRANCH_PREFIX}* is allowed`);
}

/**
 * The target repository on GitHub. Git pushes can only reach the crew's own branches; the main branch
 * changes only through `mergePull`. `clone` is the local checkout, and `sleep` is replaced in tests.
 */
export function createGithubClient({ token, repo, clone, remoteUrl = githubUrl(repo) }, { sleep } = {}) {
  const git = createGit(clone);
  const env = githubAuth(token);
  const owner = String(repo).split("/")[0];

  const api = (method, path, body) =>
    requestJson(`https://api.github.com/repos/${repo}${path}`, {
      name: `GitHub ${method} ${path || "/"}`,
      method,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "User-Agent": "tech-debt-night-crew",
        "X-GitHub-Api-Version": "2022-11-28", // Later versions no longer return merge_commit_sha.
      },
      body: body && JSON.stringify(body),
      hint401: "check GITHUB_TOKEN",
      sleep,
    });

  /** The commit a branch points at on GitHub, or null when there is no such branch. */
  async function remoteCommit(branch) {
    const line = await git(["ls-remote", "--", remoteUrl, `refs/heads/${branch}`], { env });
    return line.split("\t")[0] || null;
  }

  return {
    /** Pushes without force. Returns false, and pushes nothing, when the branch holds another commit. */
    async pushBranch(branch, commitSha) {
      assertFixBranch(branch);
      const existing = await remoteCommit(branch);
      if (existing === null) await git(["push", "--quiet", "--", remoteUrl, `${commitSha}:refs/heads/${branch}`], { env });
      return existing === null || existing === commitSha;
    },

    /** Deletes a fix branch here and on GitHub, where it is kept if someone has added to it. */
    async deleteBranch(branch, commitSha) {
      assertFixBranch(branch);
      if ((await remoteCommit(branch)) === commitSha) {
        const lease = `--force-with-lease=refs/heads/${branch}:${commitSha}`;
        await git(["push", "--quiet", lease, "--", remoteUrl, `:refs/heads/${branch}`], { env });
      }
      await git(["checkout", "--quiet", "--force", "--detach"]);
      await git(["branch", "--quiet", "-D", branch]).catch(() => {}); // Already gone if this is repeated.
    },

    /** Returns the open pull request of a fix branch, or null. */
    async findOpenPull(branch) {
      const pulls = await api("GET", `/pulls?${new URLSearchParams({ state: "open", head: `${owner}:${branch}` })}`);
      return pulls[0] ?? null;
    },

    /** Opens a pull request inside the target repo, even when that repo is a fork. */
    async createPull({ branch, title, body }) {
      const { default_branch: base } = await api("GET", "");
      return api("POST", "/pulls", { head: branch, base, title, body });
    },

    getPull: (number) => api("GET", `/pulls/${number}`),

    /** Squash-merges; GitHub refuses if the pull request is no longer at `commitSha`. */
    mergePull: (number, commitSha) => api("PUT", `/pulls/${number}/merge`, { sha: commitSha, merge_method: "squash" }),

    closePull: (number) => api("PATCH", `/pulls/${number}`, { state: "closed" }),

    /** Adds the crew's one comment, unless it is already there. */
    async commentOnce(number, text) {
      const comments = await api("GET", `/issues/${number}/comments?per_page=100`);
      if (comments.some(({ body }) => body?.includes(COMMENT_MARKER))) return;
      await api("POST", `/issues/${number}/comments`, { body: `${text}\n\n${COMMENT_MARKER}` });
    },
  };
}
