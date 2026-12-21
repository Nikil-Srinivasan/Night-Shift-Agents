import { requestJson } from "./http.js";

const BASE_URLS = { eu: "https://sonarcloud.io/api", us: "https://sonarqube.us/api" };

// Everything the crew may call, always with GET. Nothing here can change an issue or a hotspot.
const READ_PATHS = new Set([
  "issues/search",
  "components/show",
  "project_pull_requests/list",
  "project_branches/list",
  "qualitygates/project_status",
]);

const PAGE_SIZE = 500;
const MAX_RESULTS = 10_000; // SonarQube refuses to return results past this.

/** A read-only SonarQube Cloud client. `sleep` is replaced in tests. */
export function createSonarClient({ token, org, projectKey, region }, { sleep } = {}) {
  async function get(path, params) {
    if (!READ_PATHS.has(path)) throw new Error(`SonarQube ${path} is not an allowed read-only endpoint`);
    return requestJson(`${BASE_URLS[region]}/${path}?${new URLSearchParams(params)}`, {
      name: `SonarQube ${path}`,
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
      hint401: "check SONAR_TOKEN and SONAR_REGION",
      sleep,
    });
  }

  /** All open issues on the main branch; past 10,000, only the most severe ones. */
  async function searchOpenIssues() {
    const issues = new Map(); // By key: an issue can appear twice if the project changes between pages.
    let total;
    let page = 0;
    do {
      page += 1;
      const body = await get("issues/search", {
        componentKeys: projectKey,
        organization: org,
        issueStatuses: "OPEN",
        s: "SEVERITY",
        asc: "false",
        ps: PAGE_SIZE,
        p: page,
      });
      total = body.paging.total;
      for (const issue of body.issues) issues.set(issue.key, issue);
    } while (page * PAGE_SIZE < Math.min(total, MAX_RESULTS));
    // An unknown project also gives an empty list. This call fails for one, so it is not taken for a clean project.
    if (total === 0) await get("components/show", { component: projectKey });
    return [...issues.values()];
  }

  async function gateResult(params) {
    const { projectStatus } = await get("qualitygates/project_status", { projectKey, ...params });
    const failedConditions = (projectStatus.conditions ?? [])
      .filter(({ status }) => status !== "OK")
      .map(({ metricKey, actualValue, comparator, errorThreshold }) => ({
        metric: metricKey,
        actual: actualValue ?? null,
        fails: `${comparator === "LT" ? "<" : ">"} ${errorThreshold}`,
      }));
    return { gate: projectStatus.status, failedConditions };
  }

  /** The gate result of a pull request, or null until SonarQube has analysed exactly this commit. */
  async function pullRequestGate(prNumber, commitSha) {
    const { pullRequests } = await get("project_pull_requests/list", { project: projectKey });
    const analysed = pullRequests.find(({ key }) => key === String(prNumber));
    if (analysed?.commit?.sha !== commitSha) return null;
    return gateResult({ pullRequest: prNumber });
  }

  /** The commit of the latest analysis of the main branch. */
  async function mainCommit() {
    const { branches } = await get("project_branches/list", { project: projectKey });
    return branches.find(({ isMain }) => isMain)?.commit?.sha ?? null;
  }

  /** The gate result of the main branch, and the commit it belongs to. */
  async function mainGate() {
    const commitSha = await mainCommit();
    return { ...(await gateResult({})), commitSha };
  }

  /** For example OPEN or FIXED; null when SonarQube no longer knows the issue. */
  async function issueStatus(issueKey) {
    const { issues } = await get("issues/search", { issues: issueKey });
    return issues[0]?.issueStatus ?? null;
  }

  /** The open issues SonarQube found in a pull request's new code: what made its gate fail, for the next try. */
  async function pullRequestIssues(prNumber, limit = 10) {
    const { issues } = await get("issues/search", {
      componentKeys: projectKey,
      organization: org,
      pullRequest: prNumber,
      issueStatuses: "OPEN",
      ps: limit,
    });
    return issues.map((issue) => ({
      rule: issue.rule,
      message: issue.message,
      file: issue.component.replace(`${projectKey}:`, ""),
      line: issue.textRange?.startLine ?? null,
    }));
  }

  return { get, searchOpenIssues, pullRequestGate, pullRequestIssues, mainCommit, mainGate, issueStatus };
}
