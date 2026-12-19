import { runCommand } from "../tools/command.js";
import { clonePath } from "../tools/git.js";
import { createGithubClient } from "../tools/github.js";
import { createSonarClient } from "../tools/sonar.js";

const findTirion = () => runCommand("tirion", ["--version"], { timeout: 30_000 });

/**
 * Checks, by reading only, that the services a night needs can be used, so a wrong setting is found
 * before Tirion is paid for. Returns `{ name, problem }` for each; `problem` is null when it is fine.
 */
export async function checkSetup({
  config,
  root,
  tirionVersion = findTirion,
  sonar = createSonarClient(config.sonar),
  github = createGithubClient({
    token: config.githubToken,
    repo: config.targetRepo,
    clone: clonePath(root, config.targetRepo),
    dryRun: true,
  }),
}) {
  const checks = {
    Tirion: async () => {
      await tirionVersion();
      return null;
    },
    SonarQube: async () => {
      await sonar.get("components/show", { component: config.sonar.projectKey });
      return (await sonar.mainCommit()) ? null : "the main branch has not been analysed yet";
    },
    GitHub: async () => {
      const { archived, permissions } = await github.getRepo();
      if (archived) return `${config.targetRepo} is archived`;
      return permissions?.push ? null : `GITHUB_TOKEN has no write access to ${config.targetRepo}`;
    },
  };
  return Promise.all(
    Object.entries(checks).map(async ([name, check]) => ({
      name,
      problem: await check().catch((error) => error.message),
    })),
  );
}
