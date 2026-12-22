import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseEnv } from "node:util";

const REQUIRED = [
  "SONAR_TOKEN",
  "SONAR_ORG",
  "SONAR_PROJECT_KEY",
  "SONAR_REGION",
  "GITHUB_TOKEN",
  "TARGET_REPO",
  "TARGET_TEST_COMMAND",
];

// Setting name: [key in config.limits, default, must be a whole number, and the most it may be]
const LIMITS = {
  MAX_FIXES_PER_NIGHT: ["maxFixes", 5, true],
  MINUTES_BETWEEN_FIXES: ["minutesBetweenFixes", 0, false],
  NIGHT_BUDGET_USD: ["nightBudgetUsd", 10, false],
  FIX_BUDGET_USD: ["fixBudgetUsd", 2, false],
  MAX_NIGHT_HOURS: ["maxNightHours", 8, false],
  TIRION_TIMEOUT_SECONDS: ["tirionTimeoutSeconds", 900, true],
  TEST_TIMEOUT_SECONDS: ["testTimeoutSeconds", 600, true],
  GATE_TIMEOUT_SECONDS: ["gateTimeoutSeconds", 900, true],
  MAX_CHANGED_FILES: ["maxChangedFiles", 5, true],
  MAX_CHANGED_LINES: ["maxChangedLines", 200, true],
  // The review: rounds per fix, and how many pull requests one standalone pass works on.
  MAX_REVIEW_ROUNDS: ["maxReviewRounds", 2, true, 5],
  MAX_REVIEWS_PER_RUN: ["maxReviewsPerRun", 5, true],
  REVIEW_BUDGET_USD: ["reviewBudgetUsd", 0.5, false],
  REVIEW_TIMEOUT_SECONDS: ["reviewTimeoutSeconds", 300, true],
};

function readLimit(values, name) {
  const [, fallback, whole, most] = LIMITS[name];
  const text = values[name]?.trim();
  if (!text) return fallback;
  const value = Number(text);
  const zeroAllowed = fallback === 0; // Where the default is "none", 0 says the same.
  if (!Number.isFinite(value) || value < 0 || (value === 0 && !zeroAllowed) || (whole && !Number.isInteger(value))) {
    throw new Error(`${name} must be ${zeroAllowed ? "0 or " : ""}a positive ${whole ? "whole " : ""}number`);
  }
  if (most && value > most) throw new Error(`${name} must be at most ${most}`);
  return value;
}

/** Whether Tirion settings send the model's requests to this computer, where they have no API cost. */
export function isLocalModel(settings) {
  return (
    /^\s*service\s*=\s*"(?:ollama|llamacpp|lmstudio)"/m.test(settings) ||
    /^\s*base_url\s*=\s*"https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])[:/"]/m.test(settings)
  );
}

const DISCORD_WEBHOOK = /^https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/\d+\/[\w-]+$/;

/**
 * Reads settings from the .env file only. They are not copied into process.env, so programs the
 * crew starts do not inherit the tokens. `missing` lists required settings that are not filled in.
 */
export function loadConfig(envPath = ".env", environment = process.env) {
  const values = existsSync(envPath) ? parseEnv(readFileSync(envPath, "utf8")) : {};
  // The Tirion settings file and the limits hold no secrets, so one run can set them in its environment,
  // for example `MAX_FIXES_PER_NIGHT=6 npm run night`. Tokens are read from .env only.
  for (const name of ["TIRION_SETTINGS", ...Object.keys(LIMITS)]) {
    if (environment[name]?.trim()) values[name] = environment[name];
  }
  const read = (name) => {
    const value = values[name]?.trim();
    return value && !value.startsWith("your-") ? value : undefined;
  };

  const region = read("SONAR_REGION");
  if (region && region !== "us" && region !== "eu") throw new Error("SONAR_REGION must be us or eu");
  const targetRepo = read("TARGET_REPO");
  if (targetRepo && !/^[\w.-]+\/[\w.-]+$/.test(targetRepo)) {
    throw new Error("TARGET_REPO must look like owner/name");
  }
  // Optional. Whoever has this address can post to the channel, so it is a secret.
  const discordWebhookUrl = read("DISCORD_WEBHOOK_URL");
  if (discordWebhookUrl && !DISCORD_WEBHOOK.test(discordWebhookUrl)) {
    throw new Error("DISCORD_WEBHOOK_URL must be a Discord webhook address");
  }

  // Optional: a Tirion settings file used instead of the user's own, for example for a local model.
  const settingsFile = read("TIRION_SETTINGS");
  const tirionSettings = settingsFile && resolve(dirname(envPath), settingsFile);
  if (tirionSettings && !existsSync(tirionSettings)) throw new Error(`TIRION_SETTINGS: there is no file ${tirionSettings}`);

  return {
    tirionSettings,
    tirionLocal: Boolean(tirionSettings && isLocalModel(readFileSync(tirionSettings, "utf8"))),
    sonar: {
      token: read("SONAR_TOKEN"),
      org: read("SONAR_ORG"),
      projectKey: read("SONAR_PROJECT_KEY"),
      region,
    },
    githubToken: read("GITHUB_TOKEN"),
    // Optional: a second account's token, used only to submit the review. Without it the review is a comment.
    reviewGithubToken: read("REVIEW_GITHUB_TOKEN"),
    targetRepo,
    targetTestCommand: read("TARGET_TEST_COMMAND"),
    discordWebhookUrl,
    limits: Object.fromEntries(Object.keys(LIMITS).map((name) => [LIMITS[name][0], readLimit(values, name)])),
    secrets: [read("SONAR_TOKEN"), read("GITHUB_TOKEN"), read("REVIEW_GITHUB_TOKEN"), discordWebhookUrl].filter(Boolean),
    missing: REQUIRED.filter((name) => !read(name)),
  };
}
