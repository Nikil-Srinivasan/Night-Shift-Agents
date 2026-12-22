import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { isLocalModel, loadConfig } from "../src/config.js";
import { tempDir } from "./helpers.js";

function load(t, text) {
  const path = join(tempDir(t), ".env");
  writeFileSync(path, text);
  return loadConfig(path);
}

test("without a .env file, limits use the plan's defaults and every setting is missing", (t) => {
  const config = loadConfig(join(tempDir(t), ".env"));
  assert.deepEqual(config.limits, {
    maxFixes: 5,
    minutesBetweenFixes: 0,
    nightBudgetUsd: 10,
    fixBudgetUsd: 2,
    maxNightHours: 8,
    tirionTimeoutSeconds: 900,
    testTimeoutSeconds: 600,
    gateTimeoutSeconds: 900,
    maxChangedFiles: 5,
    maxChangedLines: 200,
    maxReviewRounds: 2,
    maxReviewsPerRun: 5,
    reviewBudgetUsd: 0.5,
    reviewTimeoutSeconds: 300,
  });
  assert.equal(config.missing.length, 7);
  assert.deepEqual(config.secrets, []);
});

test(".env.example holds placeholders only, and they count as not set", () => {
  const config = loadConfig(join(import.meta.dirname, "..", ".env.example"));
  assert.deepEqual(config.missing, [
    "SONAR_TOKEN",
    "SONAR_ORG",
    "SONAR_PROJECT_KEY",
    "GITHUB_TOKEN",
    "TARGET_REPO",
    "TARGET_TEST_COMMAND",
  ]);
});

test("a filled in .env is read without changing process.env", (t) => {
  const config = load(
    t,
    [
      "SONAR_TOKEN=fake-sonar",
      "SONAR_ORG=org",
      "SONAR_PROJECT_KEY=key",
      "SONAR_REGION=us",
      "GITHUB_TOKEN=fake-github",
      "TARGET_REPO=owner/repo",
      "TARGET_TEST_COMMAND='npm test'",
      "NIGHT_BUDGET_USD=2.5",
    ].join("\n"),
  );
  assert.deepEqual(config.missing, []);
  assert.deepEqual(config.sonar, { token: "fake-sonar", org: "org", projectKey: "key", region: "us" });
  assert.equal(config.targetTestCommand, "npm test");
  assert.equal(config.limits.nightBudgetUsd, 2.5);
  assert.deepEqual(config.secrets, ["fake-sonar", "fake-github"]);
  assert.notEqual(process.env.SONAR_TOKEN, "fake-sonar");
});

test("the Discord webhook is optional and kept out of the log", (t) => {
  assert.equal(load(t, "").discordWebhookUrl, undefined);
  const url = "https://discord.com/api/webhooks/1/fake-hook";
  const config = load(t, `DISCORD_WEBHOOK_URL=${url}`);
  assert.equal(config.discordWebhookUrl, url);
  assert.deepEqual(config.secrets, [url]);
});

test("a Tirion settings file is found beside .env, and must exist", (t) => {
  assert.equal(load(t, "").tirionSettings, undefined);
  const root = tempDir(t);
  writeFileSync(join(root, ".env"), "TIRION_SETTINGS=local.toml");
  assert.throws(() => loadConfig(join(root, ".env")), /TIRION_SETTINGS: there is no file .*local\.toml/);
  writeFileSync(join(root, "local.toml"), "");
  assert.equal(loadConfig(join(root, ".env")).tirionSettings, join(root, "local.toml"));
  assert.equal(loadConfig(join(root, ".env")).tirionLocal, false);
  assert.equal(load(t, "").tirionLocal, false);
});

test("Tirion settings that send the model's requests to this computer count as a local model, with no API cost", (t) => {
  for (const file of ["ollama-model.toml", "local-model.toml"]) {
    assert.equal(isLocalModel(readFileSync(join(import.meta.dirname, "..", file), "utf8")), true, file);
  }
  assert.equal(isLocalModel('[provider_profiles.p]\nservice = "openai"\nbase_url = "http://localhost:8080/v1"'), true);
  assert.equal(isLocalModel('[provider_profiles.p]\nservice = "anthropic"\nbase_url = "https://api.example.invalid"'), false);
  assert.equal(isLocalModel('# service = "ollama" is not used here\nservice = "openai"'), false);
  const root = tempDir(t);
  writeFileSync(join(root, ".env"), "TIRION_SETTINGS=mine.toml");
  writeFileSync(join(root, "mine.toml"), 'service = "ollama"\n');
  assert.equal(loadConfig(join(root, ".env")).tirionLocal, true);
});

test("the environment can set the Tirion settings file and the limits, but not tokens", (t) => {
  const root = tempDir(t);
  const envPath = join(root, ".env");
  writeFileSync(envPath, "MAX_FIXES_PER_NIGHT=1\nSONAR_TOKEN=from-file");
  writeFileSync(join(root, "ollama.toml"), "");
  const config = loadConfig(envPath, {
    MAX_FIXES_PER_NIGHT: "6",
    MINUTES_BETWEEN_FIXES: "60",
    TIRION_SETTINGS: "ollama.toml",
    SONAR_TOKEN: "from-environment",
    MAX_NIGHT_HOURS: " ",
  });
  assert.equal(config.limits.maxFixes, 6);
  assert.equal(config.limits.minutesBetweenFixes, 60);
  assert.equal(config.limits.maxNightHours, 8);
  assert.equal(config.tirionSettings, join(root, "ollama.toml"));
  assert.equal(config.sonar.token, "from-file");
  assert.throws(() => loadConfig(envPath, { MAX_FIXES_PER_NIGHT: "0" }), /MAX_FIXES_PER_NIGHT must be a positive whole number/);
});

test("invalid settings are refused by name", (t) => {
  for (const value of ["0", "-1", "lots", "1.5", "Infinity"]) {
    assert.throws(() => load(t, `MAX_FIXES_PER_NIGHT=${value}`), /MAX_FIXES_PER_NIGHT must be a positive whole number/);
  }
  assert.equal(load(t, "MINUTES_BETWEEN_FIXES=0").limits.minutesBetweenFixes, 0);
  assert.throws(() => load(t, "MINUTES_BETWEEN_FIXES=-1"), /MINUTES_BETWEEN_FIXES must be 0 or a positive number/);
  assert.throws(() => load(t, "NIGHT_BUDGET_USD=-2"), /NIGHT_BUDGET_USD must be a positive number/);
  assert.throws(() => load(t, "DISCORD_WEBHOOK_URL=https://evil.invalid/api/webhooks/1/x"), /^Error: DISCORD_WEBHOOK_URL must be a Discord webhook address$/);
  assert.throws(() => load(t, "SONAR_REGION=au"), /SONAR_REGION/);
  assert.throws(() => load(t, "TARGET_REPO=https://github.com/owner/repo"), /TARGET_REPO/);
  // The round ceiling is a guard against a mistyped number, not a preference: 1 to 5.
  assert.equal(load(t, "MAX_REVIEW_ROUNDS=5").limits.maxReviewRounds, 5);
  assert.throws(() => load(t, "MAX_REVIEW_ROUNDS=6"), /MAX_REVIEW_ROUNDS must be at most 5/);
  assert.throws(() => load(t, "MAX_REVIEW_ROUNDS=0"), /MAX_REVIEW_ROUNDS must be a positive whole number/);
  assert.throws(() => load(t, "MAX_REVIEWS_PER_RUN=lots"), /MAX_REVIEWS_PER_RUN must be a positive whole number/);
  assert.throws(() => load(t, "REVIEW_TIMEOUT_SECONDS=2.5"), /REVIEW_TIMEOUT_SECONDS must be a positive whole number/);
});
