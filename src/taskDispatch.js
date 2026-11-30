import { validTaskId } from "./task.js";
import { recordDispatchAttempt } from "./taskStore.js";
import { dispatchConfigured, dispatchTimeoutMs, executorDispatchUrl, serviceRole, serviceToServiceSecret, SERVICE_ROLE_HEADER } from "./serviceRole.js";

const WAKE_PATH = "/api/internal/tasks/wake";
const CANCEL_PATH = "/api/internal/tasks/cancel";
const HEALTH_PATH = "/api/health";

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

export function wakeTimeoutMs(env = process.env) {
  const value = Number(env.AI_WAKE_TIMEOUT_MS);
  return Number.isFinite(value) && value >= 1000 ? Math.floor(value) : 60000;
}

export function readyTtlMs(env = process.env) {
  const value = Number(env.AI_READY_TTL_MS);
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : 30000;
}

const cancelledDispatches = new Set();

export function markDispatchCancelled(taskId) {
  if (typeof taskId === "string" && taskId) cancelledDispatches.add(taskId);
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, Math.max(0, ms)));
}

const wakeState = new Map();

function wakeEntry(base) {
  let entry = wakeState.get(base);
  if (!entry) {
    entry = { readyUntil: 0, promise: null };
    wakeState.set(base, entry);
  }
  return entry;
}

function resetWakeReadiness(base) {
  if (base) { const e = wakeState.get(base); if (e) e.readyUntil = 0; }
  else { for (const e of wakeState.values()) e.readyUntil = 0; }
}

export function resetWakeState() {
  wakeState.clear();
}

async function fetchHealth({ fetchImpl, base, timeoutMs }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const response = await fetchImpl(base + HEALTH_PATH, {
      method: "GET",
      headers: { "Accept": "application/json" },
      signal: controller.signal
    });
    let role = "";
    try {
      const text = await response.text();
      const body = text ? JSON.parse(text) : null;
      role = String(body?.role || "").trim().toLowerCase();
    } catch {
      // Non-JSON answer: treat as not ready.
    }
    if (!response.ok) {
      return { ok: false, status: response.status, code: response.status >= 500 ? "health_unavailable" : "health_rejected", role };
    }
    if (role !== "executor") {
      return { ok: false, status: response.status, code: "wrong_role", role };
    }
    return { ok: true, status: response.status, code: "ready", role };
  } catch (error) {
    return {
      ok: false,
      status: 0,
      code: error?.name === "AbortError" ? "wake_timeout" : "wake_unreachable",
      role: ""
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function wakeExecutor({ fetchImpl = globalThis.fetch } = {}) {
  const base = executorDispatchUrl();
  if (!base) {
    return { ok: false, status: 0, code: "dispatch_not_configured", role: "" };
  }
  const entry = wakeEntry(base);
  if (Date.now() < entry.readyUntil) {
    return { ok: true, status: 200, code: "already_ready", role: "executor" };
  }
  if (entry.promise) return entry.promise;

  const deadline = Date.now() + wakeTimeoutMs();
  const promise = (async () => {
    let last = { ok: false, status: 0, code: "wake_unreachable", role: "" };
    let attempt = 0;
    while (Date.now() < deadline) {
      const remaining = deadline - Date.now();
      const perAttemptTimeout = Math.min(15000, Math.max(1000, remaining));
      const outcome = await fetchHealth({ fetchImpl, base, timeoutMs: perAttemptTimeout });
      last = outcome;
      if (outcome.ok) {
        entry.readyUntil = Date.now() + readyTtlMs();
        return outcome;
      }
      if (outcome.code === "wrong_role") {
        return outcome;
      }
      attempt += 1;
      const backoff = Math.min(5000, 500 * Math.pow(2, Math.max(0, attempt - 1)));
      const jitter = Math.floor(Math.random() * (backoff + 1));
      const wait = Math.min(jitter, deadline - Date.now());
      if (wait <= 0) break;
      await sleep(wait);
    }
    entry.readyUntil = 0;
    return last;
  })();

  entry.promise = promise;
  try {
    return await promise;
  } finally {
    entry.promise = null;
  }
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
    const response = await fetchImpl(base + path, {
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

export function isRetryableDispatchOutcome(outcome) {
  if (!outcome || outcome.ok) return false;
  if (outcome.code === "dispatch_timeout" || outcome.code === "dispatch_unreachable" || outcome.code === "wake_timeout" || outcome.code === "wake_unreachable" || outcome.code === "health_unavailable") return true;
  if (outcome.code === "dispatch_not_configured" || outcome.code === "dispatch_cancelled" || outcome.code === "wrong_role" || outcome.code === "health_rejected") return false;
  const status = Number(outcome.status);
  if (status === 429) return true;
  if (status >= 500 && status <= 599) {
    return status === 502 || status === 503 || status === 504 || status === 507 ||
      (status >= 520 && status <= 524);
  }
  return false;
}

function backoffDelay(attempt) {
  const base = dispatchBackoffBaseMs();
  const cap = dispatchBackoffCapMs();
  const ceiling = Math.min(cap, base * Math.pow(2, Math.max(0, attempt)));
  return Math.floor(Math.random() * (ceiling + 1));
}

export function notifyTaskQueued(taskId, options = {}) {
  return settle("wake", taskId, options);
}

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

  if (!dispatchEnabled()) {
    await recordHalfConfigured("wake", taskId);
    return { ok: false, status: 0, code: "dispatch_not_configured" };
  }

  if (cancelledDispatches.has(taskId)) {
    return { ok: false, status: 0, code: "dispatch_cancelled" };
  }

  const wakeResult = await wakeExecutor({ fetchImpl: options.fetchImpl });
  if (!wakeResult.ok) {
    resetWakeReadiness(executorDispatchUrl());
    await recordDispatchAttempt(taskId, wakeResult).catch(() => {});
    return wakeResult;
  }

  if (cancelledDispatches.has(taskId)) {
    const cancelled = { ok: false, status: 0, code: "dispatch_cancelled" };
    await recordDispatchAttempt(taskId, cancelled).catch(() => {});
    return cancelled;
  }

  const maxAttempts = dispatchMaxAttempts();
  let lastOutcome = wakeResult.ok ? { ok: false, status: 0, code: "dispatch_not_configured" } : wakeResult;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (cancelledDispatches.has(taskId)) {
      lastOutcome = { ok: false, status: 0, code: "dispatch_cancelled" };
      await recordDispatchAttempt(taskId, lastOutcome).catch(() => {});
      break;
    }
    const outcome = await post(WAKE_PATH, { taskId }, { ...options, timeoutMs: dispatchTimeoutMs() });
    lastOutcome = outcome;
    await recordDispatchAttempt(taskId, outcome).catch(() => {});
    if (outcome.ok) {
      const base = executorDispatchUrl();
      const entry = wakeEntry(base);
      entry.readyUntil = Date.now() + readyTtlMs();
      return outcome;
    }
    if (!isRetryableDispatchOutcome(outcome)) break;
    if (outcome.code === "dispatch_unreachable" || outcome.code === "dispatch_timeout") {
      resetWakeReadiness(executorDispatchUrl());
    }
    if (attempt < maxAttempts - 1) {
      await sleep(backoffDelay(attempt));
      const reWake = await wakeExecutor({ fetchImpl: options.fetchImpl });
      if (!reWake.ok && reWake.code === "wrong_role") {
        resetWakeReadiness(executorDispatchUrl());
        lastOutcome = reWake;
        await recordDispatchAttempt(taskId, reWake).catch(() => {});
        break;
      }
      if (reWake.ok) {
        const base = executorDispatchUrl();
        const entry = wakeEntry(base);
        entry.readyUntil = Date.now() + readyTtlMs();
      }
    }
  }
  return lastOutcome;
}

async function recordHalfConfigured(kind, taskId) {
  if (kind !== "wake") return false;
  const hasUrl = Boolean(String(process.env.AI_EXECUTION_URL ?? "").trim());
  if (!hasUrl || serviceToServiceSecret()) return false;
  await recordDispatchAttempt(taskId, { ok: false, status: 0, code: "dispatch_not_configured" }).catch(() => {});
  return true;
}
