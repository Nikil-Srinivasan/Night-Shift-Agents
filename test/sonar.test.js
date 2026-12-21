import assert from "node:assert/strict";
import { test } from "node:test";
import { createSonarClient } from "../src/tools/sonar.js";
import { issuesPage, mockFetch, sonarIssue } from "./helpers.js";

function client(region = "eu") {
  const waits = [];
  const sonar = createSonarClient(
    { token: "fake-token", org: "org", projectKey: "proj", region },
    { sleep: async (ms) => waits.push(ms) },
  );
  return { sonar, waits };
}

test("open issues are read with GET and the token, from the configured region", async (t) => {
  const requests = mockFetch(t, () => issuesPage([sonarIssue("A")]));
  assert.deepEqual(await client("eu").sonar.searchOpenIssues(), [sonarIssue("A")]);
  await client("us").sonar.searchOpenIssues();
  assert.deepEqual(
    requests.map(({ url }) => url.origin + url.pathname),
    ["https://sonarcloud.io/api/issues/search", "https://sonarqube.us/api/issues/search"],
  );
  const [{ url, method, headers }] = requests;
  assert.equal(method, "GET");
  assert.equal(headers.Authorization, "Bearer fake-token");
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    componentKeys: "proj",
    organization: "org",
    issueStatuses: "OPEN",
    s: "SEVERITY",
    asc: "false",
    ps: "500",
    p: "1",
  });
});

test("every page is read, and a repeated issue is kept once", async (t) => {
  const pages = [[sonarIssue("A"), sonarIssue("B")], [sonarIssue("B"), sonarIssue("C")]];
  const requests = mockFetch(t, (url) => issuesPage(pages[url.searchParams.get("p") - 1], 501));
  const issues = await client().sonar.searchOpenIssues();
  assert.deepEqual(issues.map((issue) => issue.key), ["A", "B", "C"]);
  assert.equal(requests.length, 2);
});

test("reading stops at SonarQube's limit of 10,000 results", async (t) => {
  const requests = mockFetch(t, () => issuesPage([sonarIssue("A")], 25_000));
  await client().sonar.searchOpenIssues();
  assert.equal(requests.length, 20);
});

test("an empty list is accepted only if the project exists", async (t) => {
  let project = Response.json({ component: { key: "proj" } });
  mockFetch(t, (url) => (url.pathname === "/api/components/show" ? project : issuesPage([])));
  assert.deepEqual(await client().sonar.searchOpenIssues(), []);
  project = Response.json({ errors: [{ msg: "Component key 'proj' not found" }] }, { status: 404 });
  await assert.rejects(client().sonar.searchOpenIssues(), /components\/show failed: HTTP 404 \(Component key 'proj' not found\)/);
});

test("network errors, 429 and 5xx are retried with backoff", async (t) => {
  const failures = [
    () => {
      throw new TypeError("fetch failed", { cause: new Error("ECONNRESET") });
    },
    () => new Response("", { status: 503 }),
    () => new Response("", { status: 429, headers: { "retry-after": "7" } }),
    () => new Response("", { status: 429, headers: { "retry-after": "9999" } }),
  ];
  mockFetch(t, (url, call) => failures[call - 1]?.() ?? issuesPage([sonarIssue("A")]));
  const { sonar, waits } = client();
  assert.equal((await sonar.searchOpenIssues()).length, 1);
  assert.deepEqual(waits, [1000, 2000, 7000, 60_000]);
});

test("retrying gives up after five attempts", async (t) => {
  const requests = mockFetch(t, () => {
    throw new TypeError("fetch failed");
  });
  const { sonar, waits } = client();
  await assert.rejects(sonar.searchOpenIssues(), /issues\/search failed: fetch failed/);
  assert.equal(requests.length, 5);
  assert.deepEqual(waits, [1000, 2000, 4000, 8000]);
});

test("other errors are not retried", async (t) => {
  const requests = mockFetch(t, (url, call) => new Response("", { status: call === 1 ? 401 : 403 }));
  await assert.rejects(client().sonar.searchOpenIssues(), /HTTP 401 \(check SONAR_TOKEN and SONAR_REGION\)/);
  await assert.rejects(client().sonar.searchOpenIssues(), /HTTP 403$/);
  assert.equal(requests.length, 2);
});

test("endpoints that change issues or hotspots are refused before any request", async (t) => {
  const requests = mockFetch(t, () => assert.fail("must not be called"));
  for (const path of ["issues/do_transition", "issues/bulk_change", "issues/assign", "hotspots/change_status"]) {
    await assert.rejects(client().sonar.get(path, {}), /not an allowed read-only endpoint/);
  }
  assert.equal(requests.length, 0);
});

test("the new issues in a pull request are read, so a failed gate can say what to fix", async (t) => {
  const found = sonarIssue("N", { component: "proj:src/b.js", rule: "javascript:S1854", message: "Useless." });
  const requests = mockFetch(t, () => Response.json({ issues: [found, sonarIssue("M", { textRange: undefined })] }));
  assert.deepEqual(await client().sonar.pullRequestIssues(7), [
    { rule: "javascript:S1854", message: "Useless.", file: "src/b.js", line: 3 },
    { rule: "javascript:S1481", message: "Remove it.", file: "src/a.js", line: null },
  ]);
  const [{ url, method }] = requests;
  assert.equal(method, "GET");
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    componentKeys: "proj",
    organization: "org",
    pullRequest: "7",
    issueStatuses: "OPEN",
    ps: "10",
  });
});
