import { validTaskId } from "./task.js";
import { recordDispatchAttempt } from "./taskStore.js";
import { dispatchConfigured, dispatchTimeoutMs, executorDispatchUrl, serviceRole, serviceToServiceSecret, SERVICE_ROLE_HEADER } from "./serviceRole.js";

/**
 * Main's hand-off to the runner (two-backend split, Phase 3/4).
 *
 * This is a *hint*, not a transfer. The task is already a durable row before anything here runs, so
 * a failed, slow, refused or never-sent notification costs nothing but the delay until the runner's
 * own poll: work is never carried by this request, and no code path may lose a task because a socket
 * did not open. That single property is why the split can be added without making durability worse.
 *
 * What it buys is latency. A Render free instance sleeps, and its queue loop polls once a second when
 * awake, so an unattended submission waits for a cold start nobody triggered. One request to the
 * runner's internal endpoint starts the instance and prompts an immediate claim pass.
 *
 * Nothing user-visible is sent: the body is a task id.
 */

const WAKE_PATH = "/api/internal/tasks/wake";
const CANCEL_PATH = "/api/internal/tasks/cancel";

export function dispatchEnabled(env = process.env) {
  return serviceRole(env.SERVER_ROLE) !== "executor" && dispatchConfigured(env);
}

export function dispatchMaxAttempts(env = process.env) {
  const value = Number(env.AI_DISPATCH_MAX_ATTEMPTS);
  return Number.isFinite(value) && value >= 1 ? Math.min(Math.floor(value), 10) : 3;
}

export function dispatchBackoffBaseMs(env = process.env) {
  const value = Number(env.AI_DISPATCH_BACKOFF_BASE_MS);
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : 250;
}

export function dispatchBackoffCapMs(env = process.env) {
  const value = Number(env.AI_DISPATCH_BACKOFF_CAP_MS);
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : 2000;
}

// Task ids that have been cancelled while a wake retry loop is still in flight.
// The loop checks this set before every attempt so a cancellation aborts the
// hand-off instead of racing it.
const cancelledDispatches = new Set();

export function markDispatchCancelled(taskId) {
  if (typeof taskId === "string" && taskId) cancelledDispatches.add(taskId);
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, Math.max(0, ms)));
}

async function post(path, payload, { fetchImpl = globalThis.fetch, secret = serviceToServiceSecret(), timeoutMs } = {}) {
  const base = executorDispatchUrl();
  if (!base || !secret || !validTaskId(payload?.taskId)) {
    return { ok: false, status: 0, code: "dispatch_not_configured" };
  }
  const effectiveTimeout = Number.isFinite(timeoutMs) && timeoutMs >= 250 ? Math.floor(timeoutMs) : dispatchTimeoutMs();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), effectiveTimeout);
  timer.unref?.();
  try {
    const response = await fetchImpl(`${base}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        [SERVICE_ROLE_HEADER]: secret
      },
      body: JSON.stringify(payload),
      signal: controller.signal
    });
    let code = response.ok ? "accepted" : "rejected";
    try {
      const text = await response.text();
      const parsed = text ? JSON.parse(text) : null;
      if (parsed?.code) code = String(parsed.code).slice(0, 60);
    } catch {
      // A non-JSON answer from something in front of the runner still has a status worth keeping.
      // An empty body keeps the status-derived code above.
    }
    return { ok: response.ok, status: response.status, code };
  } catch (error) {
    return {
      ok: false,
      status: 0,
      code: error?.name === "AbortError" ? "dispatch_timeout" : "dispatch_unreachable"
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Decide whether a failed hand-off is worth retrying. Transient connection
 * problems, timeouts, rate limiting and eligible server errors are retried;
 * authentication, configuration and other client errors are not, because
 * repeating them cannot change the answer.
 */
export function isRetryableDispatchOutcome(outcome) {
  if (!outcome || outcome.ok) return false;
  if (outcome.code === "dispatch_timeout" || outcome.code === "dispatch_unreachable") return true;
  if (outcome.code === "dispatch_not_configured" || outcome.code === "dispatch_cancelled") return false;
  const status = Number(outcome.status);
  if (status === 429) return true;
  if (status >= 500 && status <= 599) {
    // Only gateway/availability failures are worth retrying; a 500 from the
    // peer is treated as a real refusal so a broken handler is not hammered.
    // 502/503/504/507 and Cloudflare-style 520-524 are retried.
    return status === 502 || status === 503 || status === 504 || status === 507 ||
      (status >= 520 && status <= 524);
  }
  return false;
}

function backoffDelay(attempt) {
  const base = dispatchBackoffBaseMs();
  const cap = dispatchBackoffCapMs();
  const ceiling = Math.min(cap, base * Math.pow(2, Math.max(0, attempt)));
  // Full jitter: a random value in [0, ceiling].
  return Math.floor(Math.random() * (ceiling + 1));
}

/**
 * Tell the runner that `taskId` is claimable. Deliberately not awaited by its callers: a submission
 * must not spend the user's request waiting on a second service. The outcome is written to the task
 * so a report can say whether the hand-off was delivered, refused or never sent.
 *
 * A bounded retry loop with exponential backoff handles transient failures (connection refused,
 * timeouts, 429, eligible 5xx) so a sleeping executor is woken once it becomes reachable. Permanent
 * authentication and configuration errors stop immediately. Cancellation aborts the loop.
 */
export function notifyTaskQueued(taskId, options = {}) {
  return settle("wake", taskId, options);
}

/**
 * Interrupt a run this process is not holding. The record is already cancelled by the time this
 * happens, so this only shortens the wait - the runner's lease heartbeat reads the same record and
 * stops regardless of whether this call lands.
 */
export function notifyTaskCancelled(taskId, options = {}) {
  markDispatchCancelled(taskId);
  return settle("cancel", taskId, options);
}

async function settle(kind, taskId, options = {}) {
  if (kind === "cancel") {
    if (!dispatchEnabled()) {
      return { ok: false, status: 0, code: "dispatch_not_configured" };
    }
    const outcome = await post(CANCEL_PATH, { taskId }, { ...options, timeoutMs: dispatchTimeoutMs() });
    return outcome;
  }

  // wake
  if (!dispatchEnabled()) {
    await recordHalfConfigured("wake", taskId);
    return { ok: false, status: 0, code: "dispatch_not_configured" };
  }

  if (cancelledDispatches.has(taskId)) {
    return { ok: false, status: 0, code: "dispatch_cancelled" };
  }

  const maxAttempts = dispatchMaxAttempts();
  let lastOutcome = { ok: false, status: 0, code: "dispatch_not_configured" };
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (cancelledDispatches.has(taskId)) {
      lastOutcome = { ok: false, status: 0, code: "dispatch_cancelled" };
      await recordDispatchAttempt(taskId, lastOutcome).catch(() => {});
      break;
    }
    const outcome = await post(WAKE_PATH, { taskId }, { ...options, timeoutMs: dispatchTimeoutMs() });
    lastOutcome = outcome;
    await recordDispatchAttempt(taskId, outcome).catch(() => {});
    if (outcome.ok) return outcome;
    if (!isRetryableDispatchOutcome(outcome)) break;
    if (attempt < maxAttempts - 1) {
      await sleep(backoffDelay(attempt));
    }
  }
  return lastOutcome;
}

/**
 * Name the one misconfiguration that is otherwise invisible: an address was given, so somebody meant
 * to split the deployment, but the key is missing or too weak and nothing will ever be sent.
 *
 * A deployment with neither is the ordinary single-service case and must not pay a database write
 * per task for the privilege of recording that nothing happened.
 */
async function recordHalfConfigured(kind, taskId) {
  if (kind !== "wake") return false;
  const hasUrl = Boolean(String(process.env.AI_EXECUTION_URL ?? "").trim());
  if (!hasUrl || serviceToServiceSecret()) return false;
  await recordDispatchAttempt(taskId, { ok: false, status: 0, code: "dispatch_not_configured" }).catch(() => {});
  return true;
}
