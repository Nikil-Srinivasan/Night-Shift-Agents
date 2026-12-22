// Runs a night with the five real agents: node crew-child.js <root> <services url> <git remote> <Tirion command...>
// Only the addresses are replaced: requests go to fake-services.js, and git uses a local remote.
import { join } from "node:path";
import { createFixerSteps } from "../src/agents/fixer.js";
import { createGatekeeperSteps } from "../src/agents/gatekeeper.js";
import { createReviewerSteps } from "../src/agents/reviewer.js";
import { loadConfig } from "../src/config.js";
import { createCrew, runNight } from "../src/index.js";
import { clonePath } from "../src/tools/git.js";
import { createGithubClient } from "../src/tools/github.js";
import { createTirion } from "../src/tools/tirion.js";

const [root, services, remoteUrl, ...command] = process.argv.slice(2);

const realFetch = globalThis.fetch;
globalThis.fetch = (address, options) => {
  const { host, pathname, search } = new URL(address);
  return realFetch(`${services}/${host}${pathname}${search}`, options);
};

const config = loadConfig(join(root, ".env"));
const tirion = createTirion({ timeoutSeconds: config.limits.tirionTimeoutSeconds, settingsPath: config.tirionSettings, command });
const clone = clonePath(root, config.targetRepo);
const github = createGithubClient({ token: config.githubToken, repo: config.targetRepo, clone, remoteUrl });
const crew = (options) => ({
  ...createCrew(options),
  fixer: createFixerSteps({ ...options, remoteUrl, tirion }),
  gatekeeper: createGatekeeperSteps({ ...options, github }),
  // The Reviewer too: without this it would run the real Tirion, not the stand-in the caller named.
  reviewer: createReviewerSteps({ ...options, github, tirion }),
});
await runNight({ config, dryRun: false, root, crew });
