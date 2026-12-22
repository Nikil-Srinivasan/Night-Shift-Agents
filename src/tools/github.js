import { assertFixBranch, assertSafeGithub } from "../core/safety.js";
import { createGit, githubAuth, githubUrl } from "./git.js";
import { requestJson } from "./http.js";

const COMMENT_MARKER = "<!-- tech-debt-night-crew -->";

/**
 * The target repository on GitHub. Git pushes can only reach the crew's own branches; the main branch
 * changes only through `mergePull`. A dry run can only read. `clone` is the local checkout, and `sleep`
 * is replaced in tests.
 */
export function createGithubClient({ token, repo, clone, remoteUrl = githubUrl(repo), dryRun = false }, { sleep } = {}) {
  const git = createGit(clone, { dryRun });
  const env = githubAuth(token);
  const owner = String(repo).split("/")[0];

  const API = "https://api.github.com";
  const REPO = `/repos/${repo}`;

  /**
   * Every request goes through here, so the guard sees the path the crew knows — `/pulls/7/reviews`,
   * `/issues/7/comments` — whether or not it belongs to the target repo.
   */
  async function send(method, url, body) {
    const path = url.startsWith(`${API}${REPO}`) ? url.slice(`${API}${REPO}`.length) : url.slice(API.length);
    assertSafeGithub(method, path, { dryRun });
    return requestJson(url, {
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
  }

  const api = (method, path, body) => send(method, `${API}${REPO}${path}`, body);

  /** The commit a branch points at on GitHub, or null when there is no such branch. */
  async function remoteCommit(branch) {
    const line = await git(["ls-remote", "--", remoteUrl, `refs/heads/${branch}`], { env });
    return line.split("\t")[0] || null;
  }

  return {
    /** Pushes without force. Returns false, and pushes nothing, when the branch holds another commit. */
    async pushBranch(branch, commitSha, { from = null } = {}) {
      assertFixBranch(branch);
      const existing = await remoteCommit(branch);
      // A revision moves the branch forward from the commit the pull request already has; anything else refuses.
      if (existing !== null && existing !== commitSha && existing !== from) return false;
      if (existing !== commitSha) await git(["push", "--quiet", "--", remoteUrl, `${commitSha}:refs/heads/${branch}`], { env });
      return true;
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
      const query = new URLSearchParams({ state: "open", head: `${owner}:${branch}` });
      const pulls = await api("GET", `/pulls?${query}`);
      return pulls[0] ?? null;
    },

    /** Opens a pull request inside the target repo, even when that repo is a fork. */
    async createPull({ branch, title, body }) {
      const { default_branch: base } = await api("GET", "");
      return api("POST", "/pulls", { head: branch, base, title, body });
    },

    /** The repo as GitHub describes it, with what the token's user may do there. */
    getRepo: () => api("GET", ""),

    getPull: (number) => api("GET", `/pulls/${number}`),

    /** The pull requests open on the target, as GitHub lists them. A read, like every GET. */
    listOpenPulls: () => api("GET", "/pulls?state=open&per_page=100"),

    /** The reviews of a pull request, oldest first. */
    listReviews: (number) => api("GET", `/pulls/${number}/reviews?per_page=100`),

    /** Whether a review or a comment on the pull request already carries this marker. */
    hasMarker: async (number, marker) => {
      const [reviews, comments] = await Promise.all([
        api("GET", `/pulls/${number}/reviews?per_page=100`),
        api("GET", `/issues/${number}/comments?per_page=100`),
      ]);
      return [...reviews, ...comments].some(({ body }) => body?.includes(marker));
    },

    /** One review, at the commit it judged: APPROVE, REQUEST_CHANGES or COMMENT. */
    submitReview: ({ number, event, body, commitId }) => api("POST", `/pulls/${number}/reviews`, { event, body, commit_id: commitId }),

    /** Replaces a pull request's description, leaving its title alone. */
    updatePull: ({ number, body }) => api("PATCH", `/pulls/${number}`, { body }),

    /** Who this token belongs to: the preflight check that a second token is really a second account. */
    getAuthenticatedUser: () => send("GET", `${API}/user`),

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
