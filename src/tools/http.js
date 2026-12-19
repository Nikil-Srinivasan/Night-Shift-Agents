import { setTimeout as delay } from "node:timers/promises";

const MAX_ATTEMPTS = 5;
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_WAIT_MS = 60_000;

/** The messages in a SonarQube or GitHub error body. */
function errorText(text) {
  try {
    const { message, errors = [] } = JSON.parse(text);
    return [message, ...errors.map((error) => error.msg ?? error.message)].filter(Boolean).join("; ");
  } catch {
    return "";
  }
}

/** Returns `{ body }`, or `{ problem, status, retry, waitMs }` when the request failed. */
async function tryRequest(url, { method, headers, body, hint401 }) {
  let response;
  try {
    response = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    if (response.ok) return { body: await response.json() };
  } catch (error) {
    return { problem: error.cause?.message || error.message, retry: true };
  }
  const { status } = response;
  const text = status === 401 ? hint401 : errorText(await response.text().catch(() => ""));
  const detail = text ? ` (${text})` : "";
  const retryAfter = response.headers.get("retry-after");
  return {
    problem: `HTTP ${status}${detail}`,
    status,
    // GitHub also answers 403 with Retry-After when requests come too fast.
    retry: status === 429 || status >= 500 || (status === 403 && retryAfter !== null),
    waitMs: Number(retryAfter) * 1000,
  };
}

/**
 * Sends a request and returns its JSON. Network errors, HTTP 429 and HTTP 5xx are retried with a
 * doubling wait; other errors fail at once. The error thrown carries the HTTP `status`, if any.
 */
export async function requestJson(url, { name, sleep = delay, ...options }) {
  for (let attempt = 1; ; attempt += 1) {
    const { body, problem, status, retry, waitMs } = await tryRequest(url, options);
    if (!problem) return body;
    if (!retry || attempt === MAX_ATTEMPTS) throw Object.assign(new Error(`${name} failed: ${problem}`), { status });
    await sleep(Math.min(waitMs || 1000 * 2 ** (attempt - 1), MAX_WAIT_MS));
  }
}
