import { randomUUID } from "node:crypto";
import { chatCompletion, toolTransportFor } from "./providerClient.js";
import {
  ComboCancelledError,
  isTransientAvailabilityError,
  resolveComboProvider
} from "./comboAvailability.js";
import { comboFailoverCategory, comboFailureReason } from "./comboFailover.js";
import { classifyImageRequest } from "./agent/searchIntent.js";
import { consumeDailyQuota } from "./usage.js";

// Daily quota is enforced per provider-config bucket at attempt time: an
// exhausted bucket fails that candidate (quota_exceeded → failover) while
// other configured providers remain eligible for the same request.
function quotaBucketFor(descriptor) {
  if (descriptor?.kind === "shared") return "shared";
  if (descriptor?.kind === "vups") return "vups";
  return String(descriptor?.configId || descriptor?.providerId || descriptor?.kind || "account");
}

export const COMBO_EXECUTION = "sequential-failover";

/**
 * Combo Brain request classification. Deterministic signals only — the
 * router never guesses capabilities a provider did not declare.
 */
export function classifyComboRequest(text, { hasTools = false, hasImages = false } = {}) {
  const value = String(text || "").toLowerCase();
  const image = classifyImageRequest(text);
  const coding = /```|\b(function|class|def |import |debug|refactor|typescript|javascript|python|stack trace|bug\b|fix (the|this))\b/.test(value);
  const reasoning = /\b(explain|why|analy[sz]e|compare|prove|step by step|reasoning|architect|trade-?offs?)\b/.test(value);
  const research = /\b(search|research|look up|latest|current news|find information)\b/.test(value);
  return {
    coding: coding || /\b(code|program|script)\b/.test(value),
    reasoning,
    research,
    computerUse: hasTools === true,
    imageUnderstanding: hasImages === true,
    imageGeneration: image?.kind === "generate",
    imageSearch: image?.kind === "search",
    complexity: coding || reasoning ? 2 : value.length > 400 ? 1 : 0
  };
}

function descriptorCapabilities(descriptor) {
  const caps = descriptor?.capabilities;
  return caps && typeof caps === "object" && !Array.isArray(caps) ? caps : {};
}

/**
 * Score one configured model for a classified request from verified
 * descriptor metadata only (transport, declared capabilities, vision,
 * context window, availability). Unknown metadata scores neutral — the
 * user's configured order remains the tie-breaker everywhere.
 */
export function scoreComboDescriptor(descriptor, needs = {}) {
  const caps = descriptorCapabilities(descriptor);
  let score = 0;
  if (descriptor?.available === false) score -= 100;
  // Pure image-generation models never take a chat/task turn: the image role
  // has its own registry chain. They rank last here rather than vanishing,
  // so a pool of only image models still fails truthfully downstream.
  if (caps.imageGeneration === true && caps.text !== true && caps.chat !== true) score -= 100;
  if (needs.computerUse) {
    // Cloudflare Workers AI rides the text tool protocol; native tool
    // transports execute the turn without protocol translation.
    if (descriptor?.providerType !== "cloudflare_workers_ai") score += 40;
    if (caps.tools === true) score += 20;
    else if (caps.tools === false) score -= 40;
  }
  if (needs.coding) {
    if (caps.coding === true) score += 30;
    if (caps.reasoning === true) score += 10;
  }
  if (needs.reasoning || needs.research) {
    if (caps.reasoning === true) score += 25;
    if (caps.tools === true) score += 10;
  }
  if (needs.imageUnderstanding && descriptor?.vision === true) score += 20;
  const contextLength = Number(descriptor?.contextLength || caps.contextLength || 0);
  if (Number.isFinite(contextLength) && contextLength > 0) {
    score += Math.min(10, Math.log2(contextLength / 1024));
  }
  if (descriptor?.kind === "shared") score += 2;
  return score;
}

/** Stable capability ranking: equal scores keep the user's configured order. */
export function rankComboDescriptors(descriptors, needs = {}) {
  return (Array.isArray(descriptors) ? descriptors : [])
    .map((descriptor, index) => ({ descriptor, index, score: scoreComboDescriptor(descriptor, needs) }))
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map(entry => entry.descriptor);
}

function lastUserTextOf(messages) {
  const list = Array.isArray(messages) ? messages : [];
  for (let index = list.length - 1; index >= 0; index -= 1) {
    if (list[index]?.role === "user") return String(list[index].content || "");
  }
  return "";
}

export class ComboError extends Error {
  constructor(message, status = 400, code = "combo_error") {
    super(message);
    this.name = "ComboError";
    this.status = status;
    this.code = code;
  }
}

function cancelled(signal) {
  return signal?.aborted === true;
}

function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (cancelled(signal)) {
      reject(new ComboCancelledError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new ComboCancelledError());
    };
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

function modelForProvider(descriptor, provider) {
  if (descriptor.kind === "vups") return provider.probeModel || provider.model || descriptor.model;
  return descriptor.model;
}

// One request in flight, always. The bounded same-model retry is the user's
// existing `retries` preference; it never overlaps with another model because the
// caller awaits this before it even looks at the next candidate.
async function callProvider({ descriptor, provider, messages, signal, settings, tools = null, toolChoice = null }) {
  const attempts = 1 + Math.max(0, Math.min(2, Number(settings.retries) || 0));
  let lastError = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (cancelled(signal)) throw new ComboCancelledError();
    const timeout = AbortSignal.timeout(Math.max(5000, Math.min(300000, Number(settings.timeoutMs) || 60000)));
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      return await chatCompletion(
        {
          baseUrl: provider.baseUrl,
          apiKey: provider.apiKey,
          providerType: provider.providerType,
          authMode: provider.authMode,
          openapiBaseUrl: provider.openapiBaseUrl,
          model: modelForProvider(descriptor, provider),
          messages,
          temperature: provider.temperature,
          maxTokens: provider.maxTokens,
          reasoning: provider.reasoning,
          tools,
          toolChoice
        },
        combined
      );
    } catch (error) {
      if (cancelled(signal)) throw new ComboCancelledError();
      lastError = error;
      if (!isTransientAvailabilityError(error) || attempt + 1 >= attempts) throw error;
      await delay(Math.min(3000, 700 * 2 ** attempt), signal);
    }
  }
  throw lastError || new Error("Model request failed.");
}

function publicModel(descriptor, status = "waiting") {
  return {
    key: descriptor.key,
    label: descriptor.label,
    provider: descriptor.provider,
    model: descriptor.model,
    status
  };
}

function logFailure(descriptor, error, category) {
  const code = String(error?.code || error?.name || "unknown").slice(0, 60);
  console.warn(`[combo] ${descriptor.kind} model failed: ${code} (${category || "permanent"})`);
}

function candidateIdentity(descriptor) {
  return `${descriptor?.kind || ""}|${descriptor?.configId || ""}|${descriptor?.providerId || ""}`;
}

function failureStatusCode(failure) {
  const status = Number(failure?.status);
  return Number.isInteger(status) && status >= 100 && status <= 599 ? status : null;
}

function describeCandidateFailure(attempt) {
  const status = attempt?.statusCode ? ` (HTTP ${attempt.statusCode})` : "";
  const finish = attempt?.finishReason ? ` [finish_reason=${attempt.finishReason}]` : "";
  return `${attempt.label} (${attempt.provider || "provider"}): ${attempt.reason}${status}${finish}`;
}

function allModelsFailedError(failedAttempts) {
  const failed = Array.isArray(failedAttempts) ? failedAttempts : [];
  const detail = failed.map(describeCandidateFailure).join(" ");
  const lastStatus = [...failed].reverse().find(attempt => attempt.statusCode)?.statusCode;
  const error = new ComboError(
    `None of your ${failed.length} tried model${failed.length === 1 ? "" : "s"} could answer right now. ${detail} Your selections are saved; try again shortly or reorder them in Combo settings.`,
    lastStatus || 502,
    "all_models_failed"
  );
  error.candidates = failed;
  return error;
}

function nonRetryableError(descriptor, attempt) {
  const status = attempt?.statusCode ? ` (HTTP ${attempt.statusCode})` : "";
  const error = new ComboError(
    `${descriptor.label} (${descriptor.provider || "provider"}) ${attempt?.reason || "could not complete the request"}${status}. Vups Combo AI stopped instead of trying another model, because this failure needs a fix in settings. Update that provider or remove the model from your Combo selection.`,
    attempt?.statusCode || 502,
    "non_retryable_failure"
  );
  error.candidates = attempt ? [attempt] : [];
  return error;
}

/**
 * One task, one active model request at a time.
 *
 * Candidates are the user's selected models in their configured order. Each is
 * asked the identical conversation, and the first validated answer ends the run.
 * A limit, quota or temporary capacity failure moves to the next candidate; a
 * credential, payload, capability or configuration failure ends the run with an
 * honest error instead of hiding behind another model. Nothing is probed,
 * compared or synthesized, so a run never spends requests beyond its attempts.
 */
/**
 * Whether the conversation carries a picture.
 *
 * A model that cannot read one is never asked about one, so the run asks only
 * the models that are known to carry images.
 */
export function messagesCarryImages(messages) {
  if (!Array.isArray(messages)) return false;
  return messages.some(message => {
    const content = message?.content;
    if (Array.isArray(content)) {
      return content.some(
        part =>
          part?.type === "image_url" ||
          part?.type === "image" ||
          typeof part?.image_url === "string" ||
          typeof part?.image === "string"
      );
    }
    if (Array.isArray(message?.images)) return message.images.length > 0;
    return typeof message?.image_url === "string";
  });
}

/**
 * A durable Combo run's model session.
 *
 * Unlike one-shot `runComboChat`, this keeps the working candidate across
 * Core Brain steps. A recoverable failure advances the session exactly once;
 * completed tool results already in the transcript are then shown to the next
 * model, and that model becomes the session's working model for later steps.
 */
export function createComboSession({ userId, config, signal = null, onEvent = null } = {}) {
  const emit = event => {
    try {
      onEvent?.(event);
    } catch {
      /* A failed progress write must not cancel model work. */
    }
  };
  const settings = config?.settings || {};
  const descriptors = Array.isArray(config?.selected) ? config.selected : [];
  const runId = randomUUID();
  const startedAt = Date.now();
  let initialized = false;
  let working = [];
  let deferred = [];
  let currentIndex = 0;
  let finalModel = null;
  const attempts = [];
  const switches = [];

  function initialize(messages) {
    if (initialized) return;
    if (!config?.enabled) {
      throw new ComboError("Vups Combo AI is disabled. Enable it in Combo settings.", 403, "combo_disabled");
    }
    if (descriptors.length === 0) {
      throw new ComboError("Select at least one model for Vups Combo AI.", 400, "no_models_selected");
    }
    // Every eligible configured model is in the sequential fallback chain.
    // There is deliberately no cap on how many may be tried: stopping after
    // the first few failures (the old maxWorkingModels slice) reported total
    // failure while untried configured models could still answer. Exactly
    // one model still runs at a time.
    const withImages = messagesCarryImages(messages);
    const candidates = withImages
      ? descriptors.filter(descriptor => descriptor?.vision === true)
      : descriptors.slice();
    deferred = withImages ? descriptors.filter(descriptor => descriptor?.vision !== true) : [];
    if (withImages && candidates.length === 0) {
      throw new ComboError(
        "None of the models in Vups Combo AI can read images. Choose a model that supports pictures in Combo settings.",
        400,
        "no_vision_models"
      );
    }
    working = candidates.slice();
    initialized = true;
    emit({ type: "run", runId, execution: COMBO_EXECUTION, selectedCount: descriptors.length, attemptLimit: working.length });
    emit({
      type: "pool",
      active: working.map(descriptor => publicModel(descriptor)),
      deferredCount: deferred.length,
      selectedCount: descriptors.length,
      attemptLimit: working.length
    });
    emit({
      type: "stage",
      phase: "starting",
      message: working.length === 1
        ? `Asking ${working[0].label}`
        : `Trying ${working.length} models one at a time, in your order`
    });
  }

  async function ask(request) {
    const messages = Array.isArray(request) ? request : request?.messages || [];
    const tools = Array.isArray(request?.tools) && request.tools.length > 0 ? request.tools : null;
    if (cancelled(signal)) throw new ComboCancelledError();
    initialize(messages);
    // Combo Brain routing: classify the request, then rank the eligible
    // pool by verified capability metadata. The user's configured order is
    // the stable tie-breaker; exactly one model still runs at a time.
    if (currentIndex === 0 && attempts.length === 0) {
      const needs = classifyComboRequest(lastUserTextOf(messages), {
        hasTools: Boolean(tools),
        hasImages: messagesCarryImages(messages)
      });
      working = rankComboDescriptors(working, needs);
    }
    let failuresThisAsk = 0;

    for (let index = currentIndex; index < working.length; index += 1) {
      if (cancelled(signal)) throw new ComboCancelledError();
      const descriptor = working[index];
      const attempt = index + 1;
      const modelStarted = Date.now();
      const identity = {
        key: descriptor.key,
        label: descriptor.label,
        provider: descriptor.provider,
        model: descriptor.model
      };
      emit({ type: "model", ...identity, status: "started", attempt, index, total: working.length });

      let result = null;
      let failure = null;
      let unsupportedTools = false;
      try {
        await consumeDailyQuota(userId, quotaBucketFor(descriptor));
        const provider = await resolveComboProvider(userId, descriptor);
        const model = modelForProvider(descriptor, provider);
        if (tools && toolTransportFor(provider, model) === "text") {
          unsupportedTools = true;
          const error = new Error("This provider transport cannot carry tools.");
          error.code = "tool_transport_unsupported";
          throw error;
        }
        result = await callProvider({
          descriptor,
          provider,
          messages,
          signal,
          settings,
          tools,
          toolChoice: tools ? "auto" : null
        });
        const content = String(result?.content || "").trim();
        const toolCalls = Array.isArray(result?.toolCalls) ? result.toolCalls : [];
        if (!content && toolCalls.length === 0) {
          const empty = new Error("The model returned no answer text.");
          empty.code = "empty_response";
          throw empty;
        }
        result = { ...result, content, toolCalls };
      } catch (error) {
        if (error instanceof ComboCancelledError || cancelled(signal)) throw new ComboCancelledError();
        failure = error;
      }

      const latencyMs = Date.now() - modelStarted;
      if (!failure) {
        attempts.push({ ...publicModel(descriptor), attempt, status: "succeeded", latencyMs, chars: result.content.length });
        emit({
          type: "model",
          ...identity,
          status: "finished",
          attempt,
          index,
          total: working.length,
          latencyMs,
          chars: result.content.length
        });
        currentIndex = index;
        finalModel = identity;
        return {
          content: result.content,
          toolCalls: result.toolCalls,
          finishReason: result.finishReason ?? null,
          toolTransport: result.toolTransport || null
        };
      }

      failuresThisAsk += 1;
      const category = unsupportedTools ? "tool_transport_unsupported" : comboFailoverCategory(failure);
      const reason = unsupportedTools ? "cannot use tools" : comboFailureReason(failure);
      logFailure(descriptor, failure, category);
      const next = working[index + 1] || null;
      // A permanent failure (bad key, billing) on one provider config must not
      // burn candidates on the same config, but a candidate backed by a
      // different config can still answer, so the run continues to it.
      const hasOtherConfigCandidate = working
        .slice(index + 1)
        .some(candidate => candidateIdentity(candidate) !== candidateIdentity(descriptor));
      const canSwitch = Boolean(category) || hasOtherConfigCandidate;
      const failedAttempt = {
        ...publicModel(descriptor),
        attempt,
        status: "failed",
        latencyMs,
        chars: 0,
        category: category || "permanent",
        reason,
        statusCode: failureStatusCode(failure),
        finishReason: failure?.responseShape?.finishReason ?? failure?.diagnostics?.finishReason ?? null,
        responseShape: failure?.responseShape || null,
        code: String(failure?.code || "").slice(0, 60)
      };
      attempts.push(failedAttempt);
      emit({
        type: "model",
        ...identity,
        status: "failed",
        attempt,
        index,
        total: working.length,
        latencyMs,
        category,
        reason,
        willSwitch: Boolean(canSwitch && next)
      });

      if (!category && !canSwitch) {
        throw nonRetryableError(descriptor, failedAttempt);
      }
      if (!next) break;
      currentIndex = index + 1;
      switches.push({ from: identity, to: publicModel(next), attempt, category: category || "permanent_config", reason });
      emit({
        type: "stage",
        phase: "switching",
        message: `Switching to ${next.label} - ${descriptor.label} ${reason}`
      });
    }

    // Report every candidate that failed during this session, not only the
    // final round: a working model kept across rounds can still end empty,
    // and the earlier candidate that failed over to it is part of the truth.
    const sessionFailuresByKey = new Map();
    for (const attempt of attempts) {
      if (attempt.status === "failed") sessionFailuresByKey.set(attempt.key, attempt);
    }
    throw allModelsFailedError([...sessionFailuresByKey.values()]);
  }

  function meta() {
    return {
      runId,
      execution: COMBO_EXECUTION,
      selectedCount: descriptors.length,
      attemptLimit: working.length,
      attemptedCount: attempts.length,
      deferredCount: deferred.length,
      durationMs: Date.now() - startedAt,
      deferred: deferred.map(descriptor => publicModel(descriptor)),
      attempts,
      switches,
      finalModel,
      singleModel: attempts.filter(row => row.status === "succeeded").length === 1,
      finalChars: attempts.filter(row => row.status === "succeeded").at(-1)?.chars || 0
    };
  }

  function finish() {
    if (cancelled(signal)) throw new ComboCancelledError();
    if (finalModel) {
      emit({ type: "stage", phase: "finalizing", message: `${finalModel.label} answered` });
    }
    return meta();
  }

  return { ask, meta, finish };
}

export async function runComboChat({ userId, config, messages, signal = null, onEvent = null }) {
  const emit = event => {
    try {
      onEvent?.(event);
    } catch {
      /* A failed progress write must not cancel model work. */
    }
  };
  const settings = config?.settings || {};
  const descriptors = Array.isArray(config?.selected) ? config.selected : [];
  if (!config?.enabled) {
    throw new ComboError("Vups Combo AI is disabled. Enable it in Combo settings.", 403, "combo_disabled");
  }
  if (descriptors.length === 0) {
    throw new ComboError("Select at least one model for Vups Combo AI.", 400, "no_models_selected");
  }
  if (cancelled(signal)) throw new ComboCancelledError();

  // Same rule as the session path: try every eligible configured model
  // sequentially; never stop after the first few failures.
  // A model that cannot see pictures is never asked about a picture. The
  // user's own order and selection are kept; the run simply asks only the
  // models that can carry the image.
  const withImages = messagesCarryImages(messages);
  const candidates = withImages
    ? descriptors.filter(descriptor => descriptor?.vision === true)
    : descriptors.slice();
  const deferred = withImages ? descriptors.filter(descriptor => descriptor?.vision !== true) : [];
  if (withImages && candidates.length === 0) {
    throw new ComboError(
      "None of the models in Vups Combo AI can read images. Choose a model that supports pictures in Combo settings.",
      400,
      "no_vision_models"
    );
  }
  const working = rankComboDescriptors(
    candidates.slice(),
    classifyComboRequest(lastUserTextOf(messages), { hasImages: withImages })
  );
  const runId = randomUUID();
  const startedAt = Date.now();

  emit({ type: "run", runId, execution: COMBO_EXECUTION, selectedCount: descriptors.length, attemptLimit: working.length });
  emit({
    type: "pool",
    active: working.map(descriptor => publicModel(descriptor)),
    deferredCount: deferred.length,
    selectedCount: descriptors.length,
    attemptLimit: working.length
  });
  emit({
    type: "stage",
    phase: "starting",
    message: working.length === 1
      ? `Asking ${working[0].label}`
      : `Trying ${working.length} models one at a time, in your order`
  });

  const attempts = [];
  const switches = [];
  let finalText = "";
  let finalModel = null;

  for (let index = 0; index < working.length; index += 1) {
    if (cancelled(signal)) throw new ComboCancelledError();
    const descriptor = working[index];
    const attempt = index + 1;
    const modelStarted = Date.now();
    const identity = {
      key: descriptor.key,
      label: descriptor.label,
      provider: descriptor.provider,
      model: descriptor.model
    };
    emit({ type: "model", ...identity, status: "started", attempt, index, total: working.length });

    let content = "";
    let failure = null;
    try {
      await consumeDailyQuota(userId, quotaBucketFor(descriptor));
      const provider = await resolveComboProvider(userId, descriptor);
      const result = await callProvider({ descriptor, provider, messages, signal, settings });
      content = String(result?.content || "").trim();
      if (!content) {
        const empty = new Error("The model returned no answer text.");
        empty.code = "empty_response";
        throw empty;
      }
    } catch (error) {
      if (error instanceof ComboCancelledError || cancelled(signal)) throw new ComboCancelledError();
      failure = error;
    }
    const latencyMs = Date.now() - modelStarted;

    if (!failure) {
      attempts.push({ ...publicModel(descriptor), attempt, status: "succeeded", latencyMs, chars: content.length });
      emit({ type: "model", ...identity, status: "finished", attempt, index, total: working.length, latencyMs, chars: content.length });
      finalText = content;
      finalModel = identity;
      break;
    }

    const category = comboFailoverCategory(failure);
    const reason = comboFailureReason(failure);
    logFailure(descriptor, failure, category);
    const next = working[index + 1] || null;
    const hasOtherConfigCandidate = working
      .slice(index + 1)
      .some(candidate => candidateIdentity(candidate) !== candidateIdentity(descriptor));
    const canSwitch = Boolean(category) || hasOtherConfigCandidate;
    const failedAttempt = {
      ...publicModel(descriptor),
      attempt,
      status: "failed",
      latencyMs,
      chars: 0,
      category: category || "permanent",
      reason,
      statusCode: failureStatusCode(failure),
      finishReason: failure?.responseShape?.finishReason ?? failure?.diagnostics?.finishReason ?? null,
      responseShape: failure?.responseShape || null,
      code: String(failure?.code || "").slice(0, 60)
    };
    attempts.push(failedAttempt);
    emit({
      type: "model",
      ...identity,
      status: "failed",
      attempt,
      index,
      total: working.length,
      latencyMs,
      category,
      reason,
      willSwitch: Boolean(canSwitch && next)
    });

    if (!category && !canSwitch) {
      throw nonRetryableError(descriptor, failedAttempt);
    }
    if (!next) break;

    switches.push({ from: identity, to: publicModel(next), attempt, category: category || "permanent_config", reason });
    emit({
      type: "stage",
      phase: "switching",
      message: `Switching to ${next.label} - ${descriptor.label} ${reason}`
    });
  }

  if (!finalModel) {
    throw allModelsFailedError(attempts.filter(attempt => attempt.status === "failed"));
  }
  if (cancelled(signal)) throw new ComboCancelledError();

  emit({ type: "stage", phase: "finalizing", message: `${finalModel.label} answered` });

  return {
    runId,
    finalText,
    meta: {
      runId,
      execution: COMBO_EXECUTION,
      selectedCount: descriptors.length,
      attemptLimit: working.length,
      attemptedCount: attempts.length,
      deferredCount: deferred.length,
      durationMs: Date.now() - startedAt,
      deferred: deferred.map(descriptor => publicModel(descriptor)),
      attempts,
      switches,
      finalModel,
      singleModel: attempts.length === 1,
      finalChars: finalText.length
    }
  };
}