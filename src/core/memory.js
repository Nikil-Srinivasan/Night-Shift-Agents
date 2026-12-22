import { join } from "node:path";
import { FileMemoryStore } from "@future-agi/omega-memory";

const TRY = "try";
const issueTag = (issueKey) => `issue:${issueKey}`;

/**
 * The crew's Omega memory, kept in state/memory/. Nothing is written until the first try is remembered,
 * and reads are not logged, so a dry run leaves no file behind.
 */
export const openMemory = (root) => new FileMemoryStore(join(root, "state", "memory", "crew-memory.json"), { readLog: false });

/**
 * Remembers what one try of an issue did and why it ended as it did. The record depends only on the try,
 * so a step that runs again after a crash stores the same text, which `deduplicate` keeps once.
 */
export async function rememberTry(memory, { nightId, issueKey, tries, outcome, reason = null, lastStep = null, fix }) {
  const { rule = null, file = null, branch = null, commitSha = null, files = [], attempt = null, prNumber = null, gate = null } = fix;
  const { verdict: reviewed = null, rounds = null } = fix.review ?? {};
  const why = reason ? ` because ${reason}` : "";
  const pull = prNumber ? `, PR #${prNumber}` : "";
  const review = reviewed ? `, review ${reviewed} in ${rounds ?? 1} round(s)` : "";
  const content = `Try ${tries} of issue ${issueKey} (${rule} in ${file}), night ${nightId}: ${outcome} after ${lastStep}${why}${pull}${review}`;
  const metadata = {
    issueKey,
    nightId,
    tries,
    outcome,
    reason,
    lastStep,
    rule,
    file,
    branch,
    commitSha,
    files,
    tirionAttempts: attempt,
    prNumber,
    gate,
    review: reviewed ? { verdict: reviewed, rounds } : null,
    feedback: fix.feedback ?? null,
  };
  const record = { kind: "episodic", scope: "global", content, tags: [TRY, issueTag(issueKey)], importance: outcome === "merged" ? 0.3 : 0.7, metadata };
  await memory.put(record, { deduplicate: true });
}

/** The remembered tries of one issue, oldest first. */
export async function rememberedTries(memory, issueKey) {
  const records = await memory.list("global");
  return records
    .filter(({ tags, metadata }) => tags.includes(TRY) && metadata?.issueKey === issueKey)
    .map(({ metadata: { nightId = null, tries, outcome, reason = null, lastStep = null } }) => ({ nightId, tries, outcome, reason, lastStep }))
    .sort((a, b) => a.tries - b.tries);
}
