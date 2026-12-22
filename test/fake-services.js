import { once } from "node:events";
import { createServer } from "node:http";
import { gitIn } from "./helpers.js";

/**
 * GitHub and SonarQube for one target repo, as a local web server, so they outlive a killed night.
 * Merging really moves the main branch of `remote`, a bare git repo. `gateOf(issue key)` gives the gate
 * of a pull request. `onWrite(route)` runs once a change is made; when it returns true, the answer is
 * never sent, as when the night is killed at that moment.
 */
export async function startServices({ remote, issues, gateOf = () => "OK", onWrite = () => false }) {
  const pulls = [];
  const reviews = [];
  const comments = [];
  const writes = [];
  const fixed = new Set();
  const base = gitIn(remote, "symbolic-ref", "--short", "HEAD");
  const head = (branch) => gitIn(remote, "rev-parse", `refs/heads/${branch}`);
  const keyOf = (pull) => pull.head.ref.replace("nightcrew/", "");
  const pullAt = (path) => pulls[Number(/^\/(?:pulls|issues)\/(\d+)/.exec(path)[1]) - 1];

  function merge(pull) {
    const sha = gitIn(remote, "commit-tree", `${pull.head.sha}^{tree}`, "-p", base, "-m", pull.title);
    gitIn(remote, "update-ref", `refs/heads/${base}`, sha);
    fixed.add(keyOf(pull));
    Object.assign(pull, { state: "closed", merged_at: "now", merge_commit_sha: sha });
    return { sha, merged: true };
  }

  function github(method, path, query, body) {
    if (path === "") return { default_branch: base, archived: false, permissions: { push: true } };
    if (method === "GET" && path === "/pulls") {
      const head = query.get("head");
      return pulls.filter((pull) => pull.state === "open" && (!head || head.endsWith(`:${pull.head.ref}`)));
    }
    if (method === "POST" && path === "/pulls") {
      const number = pulls.length + 1;
      const pull = { number, html_url: `https://github.com/owner/shop/pull/${number}`, state: "open", merged_at: null };
      pulls.push({ ...pull, title: body.title, body: body.body, head: { ref: body.head, sha: head(body.head), repo: { full_name: "owner/shop" } } });
      return pulls.at(-1);
    }
    const pull = pullAt(path);
    if (path.endsWith("/merge")) return merge(pull);
    if (path.endsWith("/reviews")) {
      // The Reviewer's verdict, as GitHub takes it: recorded, and answered with the review it created.
      if (method === "POST") reviews.push({ number: pull.number, ...body });
      return reviews.filter(({ number }) => number === pull.number);
    }
    if (path.endsWith("/comments")) {
      if (method === "POST") comments.push({ number: pull.number, ...body });
      return comments.filter(({ number }) => number === pull.number);
    }
    return Object.assign(pull, body);
  }

  function sonar(path, query) {
    const answers = {
      "issues/search": () => {
        const key = query.get("issues");
        if (key) return { issues: [{ key, issueStatus: fixed.has(key) ? "FIXED" : "OPEN" }] };
        const number = query.get("pullRequest");
        if (number) {
          const failing = gateOf(keyOf(pulls[number - 1])) !== "OK";
          const found = { rule: "javascript:S1854", component: "proj:cart.js", textRange: { startLine: 2 }, message: "Remove this useless assignment." };
          return { issues: failing ? [found] : [] };
        }
        const open = issues.filter((issue) => !fixed.has(issue.key));
        return { paging: { total: open.length }, issues: open };
      },
      "components/show": () => ({ component: {} }),
      "project_pull_requests/list": () => ({
        pullRequests: pulls.map((pull) => ({ key: String(pull.number), commit: { sha: pull.head.sha } })),
      }),
      "project_branches/list": () => ({ branches: [{ isMain: true, commit: { sha: head(base) } }] }),
      "qualitygates/project_status": () => {
        const number = query.get("pullRequest");
        return { projectStatus: { status: number ? gateOf(keyOf(pulls[number - 1])) : "OK", conditions: [] } };
      },
    };
    return answers[path]();
  }

  const server = createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    const { method } = request;
    const url = new URL(request.url, "http://localhost");
    // "/<host><rest>": the host is everything up to the second slash.
    const slash = url.pathname.indexOf("/", 1);
    const host = url.pathname.slice(1, slash === -1 ? undefined : slash);
    const rest = slash === -1 ? "" : url.pathname.slice(slash);
    const isGithub = host === "api.github.com";
    const path = isGithub ? rest.replace(/^\/repos\/[^/]+\/[^/]+/, "") : rest.replace("/api/", "");
    const answer = isGithub ? github(method, path, url.searchParams, text && JSON.parse(text)) : sonar(path, url.searchParams);
    if (method !== "GET") {
      const route = `${method} ${path.replace(/\d+/, "N")}`;
      writes.push(route);
      if (onWrite(route)) return request.socket.destroy();
    }
    response.setHeader("Content-Type", "application/json");
    return response.end(JSON.stringify(answer));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { url: `http://127.0.0.1:${server.address().port}`, pulls, reviews, comments, writes, close: () => server.close() };
}
