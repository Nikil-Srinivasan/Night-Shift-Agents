import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig } from "../src/config.js";
import { checkSetup } from "../src/core/preflight.js";
import { main } from "../src/index.js";
import { mockFetch, tempDir } from "./helpers.js";

const ENV = [
  "SONAR_TOKEN=fake-sonar",
  "SONAR_ORG=org",
  "SONAR_PROJECT_KEY=proj",
  "SONAR_REGION=eu",
  "GITHUB_TOKEN=fake-github",
  "TARGET_REPO=owner/shop",
  "TARGET_TEST_COMMAND=true",
].join("\n");

function setup(t) {
  const root = tempDir(t);
  writeFileSync(join(root, ".env"), ENV);
  return root;
}

/** Answers as the services do, with `answers` replacing some by path. */
const services = (answers = {}) => (url) => {
  const defaults = {
    "/api/components/show": { component: {} },
    "/api/project_branches/list": { branches: [{ isMain: true, commit: { sha: "abc" } }] },
    "/repos/owner/shop": { archived: false, permissions: { push: true } },
  };
  const answer = { ...defaults, ...answers }[url.pathname];
  return answer instanceof Response ? answer : Response.json(answer);
};

const check = async (root, tirionVersion = async () => {}) => {
  const results = await checkSetup({ config: loadConfig(join(root, ".env")), root, tirionVersion });
  return Object.fromEntries(results.map(({ name, problem }) => [name, problem]));
};

test("a working setup has no problems, and is only read", async (t) => {
  const requests = mockFetch(t, services());
  assert.deepEqual(await check(setup(t)), { Tirion: null, SonarQube: null, GitHub: null });
  assert.ok(requests.every(({ method }) => method === "GET"));
});

test("every problem is named at once", async (t) => {
  mockFetch(
    t,
    services({
      "/api/components/show": Response.json({ errors: [{ msg: "Component key 'proj' not found" }] }, { status: 404 }),
      "/repos/owner/shop": { permissions: { push: false } },
    }),
  );
  const problems = await check(setup(t), async () => {
    throw new Error("spawn tirion ENOENT");
  });
  assert.match(problems.Tirion, /ENOENT/);
  assert.match(problems.SonarQube, /Component key 'proj' not found/);
  assert.equal(problems.GitHub, "GITHUB_TOKEN has no write access to owner/shop");
});

test("a project without an analysis and an archived repo are refused", async (t) => {
  mockFetch(t, services({ "/api/project_branches/list": { branches: [] }, "/repos/owner/shop": { archived: true } }));
  const problems = await check(setup(t));
  assert.match(problems.SonarQube, /not been analysed/);
  assert.match(problems.GitHub, /archived/);
});

test("a second review token is checked only when one is set, and it must be another account", async (t) => {
  const withToken = (t, who, repo = { archived: false, permissions: { push: true } }) => {
    const root = setup(t);
    writeFileSync(join(root, ".env"), `${ENV}\nREVIEW_GITHUB_TOKEN=fake-review\n`);
    // The services answer as they do everywhere else; only the target repo and `/user` differ here.
    const answers = services({ "/repos/owner/shop": repo });
    mockFetch(t, (url, call, request) =>
      url.pathname === "/user" ? Response.json({ login: who[request.headers.Authorization] }) : answers(url, call, request),
    );
    return root;
  };

  // Two accounts: the reviewer can approve a pull request the crew opened.
  const fine = withToken(t, { "Bearer fake-github": "crew", "Bearer fake-review": "reviewer" });
  assert.deepEqual(await check(fine), { Tirion: null, SonarQube: null, GitHub: null, "Review token": null });

  // One account twice: GitHub would refuse every approval.
  const same = withToken(t, { "Bearer fake-github": "crew", "Bearer fake-review": "crew" });
  assert.match((await check(same))["Review token"], /the same account as GITHUB_TOKEN/);

  const weak = withToken(t, { "Bearer fake-github": "crew", "Bearer fake-review": "reviewer" }, { archived: false, permissions: { push: false } });
  assert.match((await check(weak))["Review token"], /no write access/);
});

test("a night does not start with a problem, and --check never starts one", async (t) => {
  const root = setup(t);
  const run = async (args, problem) => {
    const lines = [];
    const print = (line) => lines.push(line);
    const code = await main(args, { root, print, printError: print, preflight: async () => [{ name: "GitHub", problem }] });
    return { code, text: lines.join("\n") };
  };
  const refused = await run([], "no write access");
  assert.equal(refused.code, 1);
  assert.match(refused.text, /GitHub: no write access/);
  assert.equal((await run(["--check"], "no write access")).code, 1);
  const ready = await run(["--check"], null);
  assert.equal(ready.code, 0);
  assert.match(ready.text, /GitHub: ok/);
  for (const folder of ["state", "runs", "reports"]) assert.equal(existsSync(join(root, folder)), false);
});
