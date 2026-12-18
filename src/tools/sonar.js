import { setTimeout as delay } from "node:timers/promises";

const BASE_URLS = { eu: "https://sonarcloud.io/api", us: "https://sonarqube.us/api" };

// Everything the crew may call, always with GET. Nothing here can change an issue or a hotspot.
const READ_PATHS = new Set(["issues/search", "components/show"]);

const PAGE_SIZE = 500;
const MAX_RESULTS = 10_000; // SonarQube refuses to return results past this.
const MAX_ATTEMPTS = 5;
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_WAIT_MS = 60_000;

function errorText(body) {
  try {
    return JSON.parse(body).errors.map((error) => error.msg).join("; ");
  } catch {
    return "";
  }
}

/** Returns `{ body }`, or `{ problem, retry, waitMs }` when the request failed. */
async function tryGet(url, token) {
  let response;
  try {
    response = await fetch(url, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (response.ok) return { body: await response.json() };
  } catch (error) {
    return { problem: error.cause?.message || error.message, retry: true };
  }
  const { status } = response;
  const detail = status === 401 ? "check SONAR_TOKEN and SONAR_REGION" : errorText(await response.text().catch(() => ""));
  return {
    problem: `HTTP ${status}${detail ? ` (${detail})` : ""}`,
    retry: status === 429 || status >= 500,
    waitMs: Number(response.headers.get("retry-after")) * 1000,
  };
}

/** A read-only SonarQube Cloud client. `sleep` is replaced in tests. */
export function createSonarClient({ token, org, projectKey, region }, { sleep = delay } = {}) {
  /** Retries network errors, HTTP 429 and HTTP 5xx with a doubling wait; other errors fail at once. */
  async function get(path, params) {
    if (!READ_PATHS.has(path)) throw new Error(`SonarQube ${path} is not an allowed read-only endpoint`);
    const url = `${BASE_URLS[region]}/${path}?${new URLSearchParams(params)}`;
    for (let attempt = 1; ; attempt += 1) {
      const { body, problem, retry, waitMs } = await tryGet(url, token);
      if (!problem) return body;
      if (!retry || attempt === MAX_ATTEMPTS) throw new Error(`SonarQube ${path} failed: ${problem}`);
      await sleep(Math.min(waitMs || 1000 * 2 ** (attempt - 1), MAX_WAIT_MS));
    }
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

  return { get, searchOpenIssues };
}
