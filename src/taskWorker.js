import mongoose from "mongoose";
import connectToDatabase from "./db.js";
import Conversation from "./conversation.js";
import Task from "./task.js";
import { ProviderError, chatCompletion, toolTransportFor, withProviderRetry } from "./providerClient.js";
import { UsageError, consumeDailyQuota, maxConcurrency } from "./usage.js";
import {
  chatSystemPrompt,
  persistConversation,
  persistGeneratedTurn,
  providerFailure,
  resolveChatProvider,
  vupsRetryOptions
} from "./routes/chat.js";
import { COMBO_MODEL_ID, comboConfigForUser } from "./comboConfig.js";
import { ComboError, runComboChat } from "./comboOrchestrator.js";
import { runPluginToolLoop } from "./plugins/toolChat.js";
import { taskImagesFor } from "./taskImage.js";
import { streamTaskAnswer } from "./taskStream.js";
import {
  answerEvent,
  progressText,
  providerAttemptEvent,
  providerBackoffEvent,
  providerFailureEvent,
  taskStartedEvent
} from "./taskEvents.js";
import {
  TaskStoppedError,
  appendTaskEvents,
  cancelRequested,
  claimNextTask,
  heartbeatTask,
  markPlanStep,
  recordModelRequest,
  recordTaskOutput,
  reconcileInterruptedTasks,
  releaseLease,
  saveTask,
  setPlan,
  setStage,
  transition,
  workerInstanceLabel
} from "./taskStore.js";
import { TERMINAL_STATES, isTerminal } from "./taskState.js";
import {
  CLARIFY_INSTRUCTION,
  TASK_CLARIFY_TOOLS,
  parseClarificationCall,
  parkForClarification,
  supportsClarificationTool
} from "./taskClarification.js";

/**
 * The task worker (Phase 1.1).
 *
 * This module is what owns a running task. It claims a durable task record,
 * does the work, and writes the result — and none of that is tied to a request,
 * a socket, a mounted screen or a visible app. A client that submits a task and
 * disconnects has not cancelled anything: it has only stopped watching.
 *
 * The lease is the ownership token. One process holds a task at a time and
 * extends the lease while it is really working, which is how an interrupted task
 * is recognised by the next reconciliation instead of being left "running" in
 * the database with nothing running it.
 */

export const PLAN_STEPS = Object.freeze([
  { id: "prepare", title: "Prepare the conversation and the model selection" },
  { id: "model", title: "Ask the selected model" },
  { id: "save", title: "Save the answer in the conversation" }
]);

export function taskLeaseMs() {
  const value = Number(process.env.TASK_LEASE_MS);
  return Number.isFinite(value) && value >= 1000 ? Math.floor(value) : 30000;
}

export function taskWorkerConcurrency() {
  const value = Number(process.env.TASK_WORKER_CONCURRENCY);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : maxConcurrency();
}

/**
 * How many of one user's tasks may be held at the same time, across every worker
 * process. The pool limit says how much work this machine does; this says how
 * much of it any one account may occupy, so a twenty-task backlog from one chat
 * cannot become everybody else's queue. Two is the default because the pool
 * defaults to three: one account never gets the whole of it.
 */
export function taskUserConcurrency() {
  const value = Number(process.env.TASK_USER_CONCURRENCY);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 2;
}

export function taskTickMs() {
  const value = Number(process.env.TASK_WORKER_TICK_MS);
  return Number.isFinite(value) && value >= 50 ? Math.floor(value) : 1000;
}

// Stopped tasks and recovered tasks both need to be recognised as "not mine any
// more", so the lease is what says so.
const LOST_LEASE_MS = 1000;
const inFlight = new Map();
let timer = null;
let shuttingDown = false;
let reconcilesDue = 0;
let claiming = false;

export function workerId() {
  return workerLabel;
}

const workerLabel = workerInstanceLabel();

function wakeAfterTaskSettles() {
  // A task can finish between scheduler ticks. Removing it from inFlight is
  // the capacity hand-off; waiting for the next interval makes a queued task
  // look stuck and adds avoidable latency. Keep this asynchronous so the
  // promise finalizer never re-enters a claim pass while the current execution
  // is still unwinding.
  if (timer === null || shuttingDown) return;
  setImmediate(() => {
    if (!shuttingDown) tick().catch(() => {});
  });
}

// Recovery lives with the store, but a restart is the worker's concern, so the
// boot path reaches it through the module that owns the lifecycle.
export { reconcileInterruptedTasks };

export function runningTaskIds() {
  return [...inFlight.keys()];
}

/**
 * Look for work now rather than on the next tick.
 *
 * This is what a hand-off from the service that accepted a submission is worth: it shortens the wait
 * for the first claim pass to one request. It claims nothing by itself — `tick` answers the same way
 * it always does when a pass is already under way, and when no scheduler is running here it does
 * nothing at all, which is the correct answer on a Main-only process.
 */
export async function kickTaskWorker() {
  if (timer === null || shuttingDown) return false;
  await tick().catch(() => {});
  return true;
}

export function isTaskRunningLocally(taskId) {
  return inFlight.has(taskId);
}

export function startTaskWorker({ tickMs } = {}) {
  if (timer) return { owner: workerLabel, tickMs: taskTickMs() };
  shuttingDown = false;
  // The first thing a booting worker does is look for work a dead process left
  // behind. Without this an interrupted task waits for the periodic pass.
  reconcilesDue = 0;
  const interval = tickMs ?? taskTickMs();
  timer = setInterval(() => {
    tick().catch(() => {});
  }, interval);
  // The worker must never be the reason a process stays alive.
  timer.unref?.();
  tick().catch(() => {});
  return { owner: workerLabel, tickMs: interval };
}

export async function stopTaskWorker() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  shuttingDown = true;
  // A tick may already be inside reconciliation or a claim when shutdown
  // begins.  Let that pass finish before releasing the tasks it started.  If
  // the two operations overlap, shutdown can race a stale-recovery write and
  // leave the caller observing a task that was already moved to `recovering`
  // (or release a claim that the same tick just acquired).
  while (claiming) {
    await new Promise(resolve => setImmediate(resolve));
  }
  const held = [...inFlight.entries()];
  for (const [taskId, entry] of held) {
    // Stopping the process is not cancelling the task: the record stays open
    // with a lapsed lease, which is exactly what reconciliation recovers.
    entry.controller.abort();
    await markTaskInterrupted(entry.task, "worker_stopped").catch(() => {});
  }
  // Aborting the provider is asynchronous. Do not report the worker stopped
  // while executeTask is still unwinding: its catch/finally path can otherwise
  // race the next reconciliation pass and leave the test (or a real restart)
  // observing a half-released lease with no recovery acknowledgement.
  await Promise.allSettled(held.map(([, entry]) => entry.execution).filter(Boolean));
  for (const [taskId] of held) inFlight.delete(taskId);
  shuttingDown = false;
}

/**
 * Drop this process's claim so another boot can pick the task up again.
 *
 * Only the holder may say this, and only while the task is still open: an
 * unconditional write here would clear a lease another process is running under
 * and stamp recovery on a finished task, which is how one task ends up with two
 * workers and a history that says it was interrupted after it completed.
 */
export async function markTaskInterrupted(task, reason) {
  await Task.updateOne(
    { taskId: task.taskId, "lease.owner": workerLabel, state: { $nin: [...TERMINAL_STATES] } },
    {
      $set: {
        "lease.owner": "",
        "lease.expiresAt": new Date(Date.now() - LOST_LEASE_MS),
        "recovery.interruptedAt": new Date(),
        "recovery.reason": progressText(reason, 120),
        "recovery.stateBeforeInterruption": task.state,
        lastActivityAt: Date.now()
      }
    }
  );
}

async function tick() {
  if (shuttingDown || !process.env.MONGODB_URI) return;
  await connectToDatabase();
  // One pass at a time, because this loop waits on the database between claims.
  // A second pass started while the first is mid-claim counts the same held
  // tasks again, so a tick shorter than a claim round trip is enough to take
  // more work than either the pool limit or the per-user cap allows.
  if (claiming) return;
  claiming = true;
  try {
    // A periodic pass as well as a boot pass: a task whose holder died between
    // restarts still has to come back.
    if (reconcilesDue <= 0) {
      reconcilesDue = 30;
      await reconcileInterruptedTasks().catch(() => []);
    } else {
      reconcilesDue -= 1;
    }
    const capacity = taskWorkerConcurrency();
    const perUserLimit = taskUserConcurrency();
    while (!shuttingDown && inFlight.size < capacity) {
      // Tasks this process is already running are not candidates, even if the
      // row says otherwise: re-claiming one would run it twice here.
      const task = await claimNextTask({
        owner: workerLabel,
        leaseMs: taskLeaseMs(),
        perUserLimit,
        excludeTaskIds: [...inFlight.keys()]
      });
      if (!task) break;
      const controller = new AbortController();
      inFlight.set(task.taskId, { task, controller });
      const execution = executeTask(task, controller);
      inFlight.get(task.taskId).execution = execution;
      execution
        .catch(error => {
          // The record says what happened; an unexpected throw must not become an
          // unhandled rejection that takes the process with it.
          if (process.env.NODE_ENV !== "test") {
            console.error(`[task-worker] ${task.taskId}: ${error?.message || error}`);
          }
        })
        .finally(() => {
          inFlight.delete(task.taskId);
          wakeAfterTaskSettles();
        });
    }
  } finally {
    claiming = false;
  }
}

/**
 * Stop the provider call a task is waiting on. This is the only way a task ends
 * besides a real terminal condition, and it follows a recorded user action —
 * never a navigation, a closed socket or a hidden screen.
 */
export function abortTask(taskId) {
  const held = inFlight.get(taskId);
  if (!held) return false;
  held.controller.abort();
  return true;
}

async function safeAppend(task, events) {
  try {
    return await appendTaskEvents(task, events);
  } catch {
    // Progress recording must never change what a task does or reports.
    return [];
  }
}

/**
 * The messages this task runs on, read back from the conversation rather than
 * replayed from a client. The answer this task owns is left out, so a resumed
 * run rewrites its own message instead of appending a second one.
 */
async function buildTurn(task) {
  let history = [];
  if (task.conversationId && mongoose.isValidObjectId(task.conversationId)) {
    const found = await Conversation.findOne({ _id: task.conversationId, userId: task.userId })
      .select("messages")
      .lean();
    history = found?.messages ?? [];
  }
  const prior = storedMessages({ messages: history }, task);
  const userMessageId = task.request?.userMessageId || "";
  const alreadyWritten = Boolean(userMessageId) && prior.some(message => message.messageId === userMessageId);
  const messages = alreadyWritten
    ? prior
    : [...prior, { role: "user", content: task.description, ...(userMessageId ? { messageId: userMessageId } : {}) }];
  return { messages, userMessageWritten: alreadyWritten };
}

/**
 * The messages this task runs on. `clarify` is only true when `ask_user` is
 * actually going out with the request: a model that is not offered the tool must
 * not be told about it, and one that is offered it needs to know that a question
 * is a legitimate answer rather than a failure to reply.
 */
function upstreamFor(task, messages, { clarify = false } = {}) {
  const system = chatSystemPrompt(task.request?.mode, task.request?.vups);
  return [
    { role: "system", content: clarify ? `${system}\n${CLARIFY_INSTRUCTION}` : system },
    ...messages
  ];
}

function storedMessages(conversation, task) {
  const history = conversation.messages || [];
  const end = history.findIndex(message => message.messageId === task.request?.userMessageId);
  const clarificationIds = new Set((task.clarifications || []).flatMap(row => [row.askedMessageId, row.answeredMessageId]).filter(Boolean));
  return history
    .filter((message, index) => end < 0 || index <= end || clarificationIds.has(message.messageId))
    .filter(message => !task.request?.assistantMessageId || message.messageId !== task.request.assistantMessageId)
    .filter(message => (message.role === "user" || message.role === "assistant") && typeof message.content === "string")
    .map(message => ({
      role: message.role,
      content: message.content,
      ...(message.messageId ? { messageId: message.messageId } : {})
    }));
}

/**
 * The pixels ride on the request, never on the transcript. The conversation keeps
 * attachment metadata only, so the copy sent upstream is the single place the
 * decoded image belongs — and a recovered run reads it back from the task's own
 * image rows instead of from a client that may be long gone.
 */
function withAttachedImages(messages, images, userMessageId) {
  if (!Array.isArray(images) || images.length === 0) return messages;
  const byId = userMessageId ? messages.findIndex(message => message.messageId === userMessageId) : -1;
  const target = byId >= 0 ? byId : messages.map(message => message.role).lastIndexOf("user");
  if (target < 0) return messages;
  return messages.map((message, position) => (position === target ? { ...message, images } : message));
}

function hostOf(baseUrl) {
  try {
    return new URL(String(baseUrl)).host.slice(0, 120);
  } catch {
    return "";
  }
}

// The answer is checkpointed about once a second while it streams. Writing every
// delta would be a database write per token; never writing would lose the text a
// restarted run has already produced.
const OUTPUT_CHECKPOINT_MS = 1000;

/**
 * Combo's live events, as durable progress rows. A failover the user watched in a
 * closed tab has to be readable afterwards, so the switch is written down rather
 * than only streamed.
 */
function comboProgressRow(event) {
  if (event?.type === "stage") {
    return {
      phase: "provider",
      status: "running",
      key: `combo:${progressText(event.phase, 40)}`,
      message: progressText(event.message)
    };
  }
  if (event?.type !== "model") return null;
  const key = `combo:model:${Number.isInteger(event.index) ? event.index : 0}`;
  const label = progressText(event.label, 120) || "The model";
  if (event.status === "failed") {
    return {
      phase: "provider",
      status: "failed",
      key,
      code: progressText(event.category || "provider_error", 60),
      message: progressText(`${label} ${progressText(event.reason, 160)}`)
    };
  }
  return {
    phase: "provider",
    status: event.status === "finished" ? "completed" : "running",
    key,
    message: progressText(event.status === "finished" ? `${label} answered` : `Asking ${label}`)
  };
}

/**
 * Run one task to a terminal state. Every branch ends the record in a state the
 * transition table allows, and no branch may report a completion that did not
 * happen.
 */
export async function executeTask(claimed, controllerOverride) {
  const controller = controllerOverride || new AbortController();
  const task = claimed;
  let turn = null;
  // The lease renewal is the only thing that tells this process it has stopped
  // being the runner: another worker may take a task the moment a lease lapses,
  // and a zombie that keeps working writes — and finishes — a task it no longer
  // owns. Losing the renewal is therefore an execution stop, not a log line.
  let lostLease = false;
  const heartbeat = setInterval(() => {
    heartbeatTask(task, { owner: workerLabel, leaseMs: taskLeaseMs() })
      .then(renewed => {
        if (renewed === false && !lostLease) {
          lostLease = true;
          controller.abort();
        }
      })
      .catch(() => {});
    // The same beat reads the one thing a peer service can only write. A cancellation always
    // reaches the record first — the cancel route owns that transition — and this is what lets a
    // run held here stop because of it even when the process the user talked to is not this one
    // and the interrupt request between them never arrived.
    cancelRequested(task.taskId)
      .then(status => {
        if (status.cancelled) controller.abort();
      })
      .catch(() => {});
  }, Math.max(1000, Math.floor(taskLeaseMs() / 3)));
  const assistantMessageId = task.request?.assistantMessageId || undefined;

  try {
    if (isTerminal(task.state)) return task;

    if (task.state === "queued") {
      await setPlan(task, PLAN_STEPS.map(step => ({ ...step, status: "pending" })));
      await transition(task, "planning", {
        stage: "preparing",
        events: [
          taskStartedEvent(task.request?.workspacePath || ""),
          {
            phase: "task",
            status: "running",
            key: "planning",
            message: progressText("Preparing the conversation and the model selection.")
          }
        ]
      });
    } else {
      // A recovered run comes back through the front door: it re-reads the
      // conversation and re-resolves the model selection, but keeps the plan and
      // the steps it already recorded, so nothing already done is done twice.
      await transition(task, "planning", {
        stage: "preparing",
        events: [{
          phase: "task",
          status: "running",
          key: "resuming",
          message: progressText("Resuming this task after an interruption.")
        }]
      });
    }

    await markPlanStep(task, "prepare", "running");

    // The conversation is read and written before the model selection is
    // resolved, so a run that cannot even find a provider still ends beside the
    // prompt it was asked for rather than leaving an unexplained gap.
    turn = await buildTurn(task);
    // The submission already stored the user's message. Re-reading it rather
    // than saving it again keeps this step off the write path entirely.
    const conversation = turn.userMessageWritten
      ? await Conversation.findOne({ _id: task.conversationId, userId: task.userId }).lean()
      : await persistConversation(task.userId, task.conversationId || null, turn.messages, null);
    if (String(task.conversationId || "") !== String(conversation._id)) {
      task.conversationId = String(conversation._id);
      await saveTask(task);
    }
    turn.messages = storedMessages(conversation, task);
    turn.replyToMessageId = turn.messages.at(-1)?.messageId || task.request?.userMessageId;
    const images = await taskImagesFor(task.taskId);

    // Combo makes its own selection, so there is no single provider to resolve —
    // the same reason the Combo chat endpoint never resolves one. Everything
    // downstream that names a provider or a model has to know that.
    const comboRequested =
      task.request?.combo === true ||
      String(task.request?.model || "").trim() === COMBO_MODEL_ID;
    const combo = comboRequested ? await comboConfigForUser(task.userId) : null;
    let provider = null;
    let model = "";
    if (!combo) {
      try {
        const resolved = await resolveChatProvider(task.userId, task.request || {});
        provider = resolved.provider;
        model = resolved.model;
      } catch (error) {
        await markPlanStep(task, "prepare", "failed", error?.code || "provider_unavailable");
        return await failTask(task, error, { turn });
      }
    }

    // Whether this model can be handed `ask_user` at all is a property of the
    // transport, not of the model's confidence: a provider without native tool
    // calling gets exactly the request it got before this feature existed.
    const askCanClarify = !combo && supportsClarificationTool(toolTransportFor(provider, model));
    turn.upstream = upstreamFor(
      task,
      withAttachedImages(turn.messages, images, task.request?.userMessageId || ""),
      { clarify: askCanClarify }
    );

    if (task.request?.quotaConsumed !== true) {
      try {
        await consumeDailyQuota(task.userId);
        task.request = { ...(task.request || {}), quotaConsumed: true };
        await saveTask(task);
      } catch (error) {
        if (error instanceof UsageError) {
          await markPlanStep(task, "prepare", "failed", error.code);
          return await failTask(task, error, { turn });
        }
        throw error;
      }
    }

    await markPlanStep(task, "prepare", "completed");
    task.steps = (task.steps || 0) + 1;
    await transition(task, "running", {
      stage: "model_request",
      events: [providerAttemptEvent({ attempt: 1, step: task.steps })]
    });
    await setStage(task, "model_request", {
      kind: "provider",
      operationId: `provider:${task.taskId}:${task.steps}`,
      stage: "model_request",
      startedAt: new Date(),
      expiresAt: null
    });

    const policy = vupsRetryOptions();
    const requestId = `task-${task.taskId}`;
    const providerLabel = combo ? "vups_combo" : provider.providerId || provider.providerType || "";
    const host = combo ? "" : hostOf(provider.baseUrl);
    const askedModel = combo ? "combo" : model;
    let attempts = 1;
    // The text so far survives a failed run: an answer the user watched arrive is
    // not undone because the provider dropped the connection at the end of it.
    let partialText = "";
    let lastOutputWriteAt = 0;
    const checkpoint = async text => {
      partialText = text;
      const now = Date.now();
      if (lastOutputWriteAt && now - lastOutputWriteAt < OUTPUT_CHECKPOINT_MS) return;
      lastOutputWriteAt = now;
      await recordTaskOutput(task, { text, owner: workerLabel }).catch(() => {});
    };
    // Combo's events are appended through one chain, so a failover row is on the
    // record before the next attempt starts instead of racing it.
    let progressChain = Promise.resolve();
    const comboProgress = event => {
      const row = comboProgressRow(event);
      if (!row) return;
      progressChain = progressChain.then(() => safeAppend(task, [row])).catch(() => {});
    };
    const askModel = () => withProviderRetry(
      async attempt => {
        attempts = attempt + 1;
        if (attempt > 0) {
          // The wait is over and a real request is about to go out, so the task
          // is running again rather than retrying. The state machine — not a
          // progress string — is what keeps those two apart.
          await transition(task, "running", {
            stage: "model_request",
            events: [providerAttemptEvent({
              attempt: attempts,
              step: task.steps,
              code: task.retry?.lastCode || ""
            })]
          });
        }
        await recordModelRequest(task, {
          requestId,
          attempt: attempts,
          model: askedModel,
          provider: providerLabel,
          host,
          status: "running",
          startedAt: new Date()
        });
        if (combo) {
          const run = await runComboChat({
            userId: task.userId,
            config: combo,
            messages: turn.upstream,
            signal: controller.signal,
            onEvent: comboProgress
          });
          await progressChain;
          // Combo reports no finish reason of its own. Inventing one would put a
          // provider field on the record that no provider ever sent.
          return { content: run.finalText, finishReason: null };
        }
        const request = {
          baseUrl: provider.baseUrl,
          authMode: provider.authMode,
          openapiBaseUrl: provider.openapiBaseUrl,
          apiKey: provider.apiKey,
          providerType: provider.providerType,
          model,
          messages: turn.upstream,
          temperature: task.request?.temperature ?? undefined,
          maxTokens: provider.maxTokens,
          reasoning: provider.reasoning,
          conversationId: task.conversationId || task.taskId,
          requestId,
          attempt: attempts,
          // One tool, and no `tool_choice`: the model keeps the default
          // "auto", so a model that has nothing to ask answers exactly as it
          // did before. `toolChoice: "required"` would be the fake-clarification
          // shortcut, and it is not honest work.
          ...(askCanClarify ? { tools: TASK_CLARIFY_TOOLS } : {})
        };
        if (task.request?.pluginTools === true) {
          const loop = await runPluginToolLoop({
            userId: task.userId,
            provider,
            model,
            messages: turn.upstream,
            temperature: task.request?.temperature ?? undefined,
            maxTokens: provider.maxTokens,
            reasoning: provider.reasoning,
            signal: controller.signal,
            requestId,
            conversationId: task.conversationId || task.taskId
          });
          // Null means this transport cannot carry tools, or the account has
          // none installed: the plain request below is the correct answer then.
          if (loop) return loop;
        }
        if (toolTransportFor(provider, model) === "openai_chat") {
          return streamTaskAnswer(request, { signal: controller.signal, onText: checkpoint });
        }
        return chatCompletion(request, controller.signal);
      },
      {
        ...policy,
        signal: controller.signal,
        // Awaited, and its errors are allowed to escape: the backoff must not
        // start until the record says which attempt failed, why, and for how
        // long the task is waiting. A retry nobody wrote down is a retry that
        // cannot be explained afterwards — and a task that was cancelled while
        // the model was answering must stop here instead of sending another
        // request for a task that no longer exists.
        onRetry: async event => {
          const code = progressText(event.error?.code, 60);
          const category = event.error?.category || "";
          const delayMs = Math.max(0, Math.floor(event.delay || 0));
          const prior = (task.modelRequests || []).find(
            entry => entry.requestId === requestId && entry.attempt === event.attempt
          );
          await recordModelRequest(task, {
            requestId,
            attempt: event.attempt,
            model: askedModel,
            provider: providerLabel,
            host,
            status: "failed",
            code,
            startedAt: prior?.startedAt,
            endedAt: new Date()
          });
          task.retry = {
            attempts: event.attempt,
            maxAttempts: policy.maxRetries + 1,
            nextAttemptAt: new Date(Date.now() + delayMs),
            lastCode: code,
            lastCategory: progressText(category, 40),
            lastMessage: progressText(event.error?.message, 240),
            lastErrorAt: new Date(),
            retryAfterMs: Number.isFinite(event.error?.retryAfter)
              ? Math.floor(event.error.retryAfter * 1000)
              : 0,
            policy: "provider_backoff"
          };
          await transition(task, "retrying", {
            stage: "provider_backoff",
            events: [providerBackoffEvent({
              step: task.steps,
              attempt: event.attempt,
              maxAttempts: policy.maxRetries + 1,
              delayMs,
              category,
              code
            })]
          });
        }
      }
    );

    await markPlanStep(task, "model", "running");
    let result;
    try {
      result = await askModel();
    } catch (error) {
      if (controller.signal.aborted) return await handleAborted(task, turn, { lostLease });
      if (error instanceof TaskStoppedError) throw error;
      await progressChain;
      if (error instanceof ComboError) {
        await recordModelRequest(task, {
          requestId,
          attempt: attempts,
          model: askedModel,
          provider: providerLabel,
          host,
          status: "failed",
          code: error.code,
          startedAt: new Date(),
          endedAt: new Date()
        });
        await markPlanStep(task, "model", "failed", error.code);
        // Combo has already tried every selected model in order. Asking the whole
        // run again here would spend the account's quota twice on one failure.
        return await failTask(task, {
          code: error.code,
          message: error.message,
          status: error.status,
          retryable: false
        }, { turn, output: partialText });
      }
      if (error instanceof ProviderError) {
        const failure = providerFailure(provider, error);
        await recordModelRequest(task, {
          requestId,
          attempt: attempts,
          model: askedModel,
          provider: providerLabel,
          host,
          status: "failed",
          code: failure.code,
          startedAt: new Date(),
          endedAt: new Date()
        });
        await markPlanStep(task, "model", "failed", failure.code);
        return await failTask(task, {
          code: failure.code,
          message: failure.message,
          status: failure.status,
          category: error.category,
          kind: error.category,
          retryable: error.retryable === true
        }, { turn, output: partialText });
      }
      await markPlanStep(task, "model", "failed", error?.code || "internal_error");
      return await failTask(task, {
        code: error?.code || "internal_error",
        message: error?.message,
        status: Number.isFinite(error?.status) ? error.status : null
      }, { turn, output: partialText });
    }

    await recordModelRequest(task, {
      requestId,
      attempt: attempts,
      model: askedModel,
      provider: providerLabel,
      host,
      status: "completed",
      finishReason: result.finishReason,
      startedAt: new Date(),
      endedAt: new Date()
    });
    await markPlanStep(task, "model", "completed");

    // If this worker lost its lease (heartbeat lapsed) or was aborted while the
    // model was answering, it must not persist the answer or mark the task
    // completed — a recovery owner may already be handling it. Writing here
    // would let two workers land the same answer and the same completion.
    if (lostLease || controller.signal.aborted) return await handleAborted(task, turn, { lostLease });

    // The user may have cancelled while the model was answering. An answer that
    // arrives after that must not land in a conversation the user already ended.
    const status = await cancelRequested(task.taskId);
    if (status.cancelled) return await handleCancelled(task);

    if (askCanClarify && result.toolTransport !== "text") {
      // Only a native call counts. A provider that rejected the tool contract
      // falls back to the desktop text protocol, whose markers belong to the
      // chat tool loop and not to this path — parking a task on a line of prose
      // would be exactly the invented state this feature must never create.
      const asked = parseClarificationCall(result, { planStepIds: (task.plan || []).map(step => step.id) });
      if (asked) {
        // The model stopped because it needed a decision, not because it failed.
        // The question and the parked state go in as one transition, and this
        // worker then exits: the lease is released by the block below, so a task
        // waiting on a person is held by no process and consumes no worker.
        await parkForClarification(task, asked);
        return task;
      }
    }

    const content = String(result.content || "").trim();
    if (!content) {
      await markPlanStep(task, "save", "failed", "empty_response");
      return await failTask(task, {
        code: "empty_response",
        message: "The model returned no answer for this task.",
        retryable: false
      }, { turn });
    }

    await transition(task, "verifying", {
      stage: "verifying",
      events: [{
        phase: "task",
        status: "running",
        key: "verifying",
        message: progressText("Checking the answer and saving it to the conversation.")
      }]
    });
    await markPlanStep(task, "save", "running");
    const saved = await persistGeneratedTurn({
      userId: task.userId,
      conversationId: task.conversationId,
      messages: turn.messages,
      fullText: content,
      messageId: assistantMessageId,
      finishReason: result.finishReason,
      failure: null,
      title: null,
      requestId,
      progress: (task.events || []).slice(),
      replyToMessageId: turn.replyToMessageId,
      placeAtTail: task.request?.retry === true
    });
    await markPlanStep(task, "save", "completed");
    task.result = {
      messageId: assistantMessageId ? String(assistantMessageId) : "",
      summary: progressText(saved.summary, 500),
      finishReason: progressText(result.finishReason, 40)
    };
    // The whole answer, on the record, before the state turns terminal: a chat
    // that reopens reads the text from here without a second request, and the
    // writer refuses to touch a finished task.
    await recordTaskOutput(task, {
      text: content,
      finishReason: result.finishReason,
      owner: workerLabel
    }).catch(() => {});
    await transition(task, "completed", {
      stage: "done",
      error: null,
      settle: { task: "completed", provider: "completed", tool: "cancelled", answer: "completed", skill: "completed" },
      events: [answerEvent()]
    });
    return task;
  } catch (error) {
    if (error instanceof TaskStoppedError) {
      // Someone ended this task while it was running. Their state is the truth —
      // but a user cancellation still owes the conversation an answer-shaped row,
      // so a reload shows a cancelled turn instead of a message with no reply.
      if (error.state === "cancelled") return await handleCancelled(task);
      return task;
    }
    // A bug here still has to end the record honestly. Leaving it "running" with
    // nothing running it is the failure mode this whole layer exists to remove.
    return await failTask(task, {
      code: error?.code || "internal_error",
      message: error?.message || "The task stopped unexpectedly.",
      retryable: false
    }, { turn: null });
  } finally {
    clearInterval(heartbeat);
    // Every exit above is awaited, so this runs only once the outcome is on the
    // record. A `return <promise>` would reach here first, and dropping the
    // lease while the row still says "running" is what makes a task that has
    // already finished look abandoned: reconciliation moves it to "recovering",
    // the queue hands it back out, and one task asks the model twice.
    if (!isTerminal(task.state)) {
      await releaseLease(task, { owner: workerLabel }).catch(() => {});
    }
  }
}

/**
 * A task that ends because the provider could not answer. The record keeps the
 * machine-readable code and an actionable message — never a key or a header —
 * and the conversation keeps a failed turn so a reload shows what really
 * happened instead of a blank gap.
 */
async function failTask(task, error, context = {}) {
  const code = error?.code || "provider_error";
  const message = error?.message || "The model did not answer.";
  await safeAppend(task, [providerFailureEvent(code)]);
  if (context.output) {
    // Half an answer the user watched arrive is still half an answer. The record
    // keeps it so a reopened chat shows what was produced, not a blank failure.
    await recordTaskOutput(task, { text: context.output, owner: workerLabel }).catch(() => {});
  }
  if (context.turn) {
    await persistStoppedTurn(task, context.turn, { code, message });
  }
  await transition(task, "failed", {
    stage: "stopped",
    settle: { task: "failed", provider: "failed", tool: "cancelled", answer: "cancelled", skill: "cancelled" },
    error: {
      code,
      message,
      kind: error?.kind || error?.category || "",
      retryable: error?.retryable === true,
      providerStatus: Number.isFinite(error?.status) ? error.status : null
    }
  });
  return task;
}

async function persistStoppedTurn(task, turn, failure) {
  return persistGeneratedTurn({
    userId: task.userId,
    conversationId: task.conversationId,
    messages: turn.messages,
    fullText: task.output?.text || (failure.code === "client_aborted"
      ? "You stopped this response before it produced any text."
      : failure.message || "The model did not answer."),
    messageId: task.request?.assistantMessageId,
    finishReason: task.output?.finishReason || null,
    failure,
    progress: task.events || [],
    replyToMessageId: turn.replyToMessageId || task.request?.userMessageId,
    placeAtTail: task.request?.retry === true
  });
}

export async function persistCancelledTask(taskId) {
  const task = await Task.findOne({ taskId, state: "cancelled" }).lean();
  if (!task?.conversationId || !task.request?.assistantMessageId) return;
  const conversation = await Conversation.findOne({ _id: task.conversationId, userId: task.userId }).lean();
  if (!conversation) return;
  const messages = storedMessages(conversation, task);
  await persistStoppedTurn(task, {
    messages,
    replyToMessageId: messages.findLast(message => message.role === "user")?.messageId || task.request?.userMessageId
  }, { code: "client_aborted" });
}

async function handleCancelled(task) {
  // The terminal snapshot, not a worker's stale copy, owns the last accepted checkpoint.
  await persistCancelledTask(task.taskId);
  task.state = "cancelled";
  return task;
}

/**
 * An abort that was not a user cancellation: either the cancellation landed a
 * moment before this read, or this process is shutting down. The second case
 * must not be written as a completion or a failure — it is an interruption, and
 * the task stays open for recovery.
 *
 * Losing the lease is a third case and the opposite one: the task is open and
 * somebody else owns it now, so this process has no right to say anything about
 * it at all. Writing an interruption here would clear the new holder's lease and
 * invite a third worker onto the same task.
 */
async function handleAborted(task, turn, { lostLease = false } = {}) {
  if (lostLease) return task;
  const status = await cancelRequested(task.taskId);
  if (status.state === null) {
    // The record is gone (deleted by a retention pass or by hand). Nothing to run.
    return task;
  }
  if (status.cancelled) return handleCancelled(task);
  await markTaskInterrupted(task, "worker_aborted");
  return task;
}
