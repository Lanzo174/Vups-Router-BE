import { Router } from "express";
import crypto from "node:crypto";
import mongoose from "mongoose";
import connectToDatabase from "../db.js";
import Conversation from "../conversation.js";
import { chatRateLimiter, requireAuth } from "../middleware.js";
import Task, { MAX_TASK_MESSAGE_CHARS, newTaskId, validClarificationId, validTaskId } from "../task.js";
import { TaskStateError, isTerminal } from "../taskState.js";
import {
  TaskNotFoundError,
  TaskStoppedError,
  cancelTask,
  createTask,
  listTasks,
  recordToolResult,
  requireTask,
  taskDetail,
  taskEventsAfter,
  taskOutput,
  taskSummary,
  transition
} from "../taskStore.js";
import { attachmentMetadata, validateImages } from "../chatImages.js";
import { deleteTaskImages, saveTaskImages } from "../taskImage.js";
import {
  ClarificationError,
  answerClarification,
  pendingClarificationOf,
  pendingClarificationPayload
} from "../taskClarification.js";
import { abortTask, persistCancelledTask } from "../taskWorker.js";
import { notifyTaskCancelled, notifyTaskQueued } from "../taskDispatch.js";
import { progressText } from "../taskEvents.js";
import { COMBO_MODEL_ID } from "../comboConfig.js";
import { isDesktopToolName } from "../desktopTools.js";
import { persistSubmittedMessage, parseMessageId } from "./chat.js";

/**
 * The task API (Phase 1.1/1.2).
 *
 * Submitting returns as soon as the durable record exists. Nothing in this file
 * holds the work: no provider call happens here, no socket owns a task, and no
 * response waits for a run to finish. That is what makes leaving the screen,
 * switching chats or minimising the app a change of attention rather than a
 * cancellation — the client that submitted a task is only ever a viewer of it.
 *
 * Ownership is a query filter on every read, so another account's task is not
 * forbidden but absent: it returns 404, the same as one that never existed.
 */

const router = Router();

const RESUMABLE_STATES = ["paused", "waiting_for_user", "waiting_for_permission"];
const MAX_MESSAGE_ID_CHARS = 80;

router.use(requireAuth);

function newMessageId() {
  return String(new mongoose.Types.ObjectId());
}

function textBody(value, limit = MAX_MESSAGE_ID_CHARS) {
  return typeof value === "string" ? progressText(value, limit) : "";
}

function taskField(task) {
  return { task: withClarification(taskSummary(task), task, { full: false }) };
}

/**
 * Nudge the service that runs tasks. The queue row is the authority and the worker polls it, so this
 * only removes the wait for that poll — never awaited, and never allowed to fail a user's request.
 */
function wakeRunner(taskId) {
  notifyTaskQueued(taskId).catch(() => {});
}

/** The full record, for the screen that shows the question and takes the answer. */
function taskDetailField(task) {
  return { task: withClarification(taskDetail(task), task, { full: true }) };
}

/**
 * The question this task is waiting on, beside the record it belongs to.
 *
 * It travels with the task rather than only with the event log because a
 * question is up to 2,000 characters and a progress row is capped far below
 * that; truncating the model's question into a status line would show the user
 * an instruction they could not actually answer.
 */
function withClarification(record, task, { full }) {
  return { ...record, pendingClarification: pendingClarificationPayload(task, { full }) };
}

/**
 * The one description of what a task asked for. A provider key is never part of
 * it: the worker re-resolves the selection when it runs, so a rotated key is
 * picked up and nothing secret is stored.
 */
function requestFrom(body, userMessageId = newMessageId()) {
  const mode = textBody(body?.mode, 20) || "general";
  const temperature = Number(body?.temperature);
  const model = textBody(body?.model, 120);
  return {
    model,
    configId: textBody(body?.configId, 80),
    providerId: textBody(body?.providerId, 80),
    source: textBody(body?.source, 20),
    mode,
    temperature: Number.isFinite(temperature) ? temperature : null,
    vups: body?.vups === true,
    workspacePath: textBody(body?.workspacePath, 200),
    // A client that predates the combo flag still selects Combo by its reserved
    // model ID. Infer it here so the stored request describes what was chosen.
    combo: body?.combo === true || model === COMBO_MODEL_ID,
    pluginTools: body?.pluginTools === true,
    desktopTools: body?.desktopTools === true,
    userMessageId,
    assistantMessageId: newMessageId(),
    quotaConsumed: false
  };
}

/**
 * The retry identity of one intent, or "".
 *
 * A digest rather than the key itself, because the client's key is the brief
 * plus the chat it came from and has no useful length bound. Hashing it also
 * gives a stable message id for the same intent, so a submission that saved the
 * message and then lost its response appends nothing on the retry.
 */
function idempotencyKeyFrom(req) {
  const raw = req.get("Idempotency-Key") ?? req.body?.idempotencyKey;
  if (typeof raw !== "string") return "";
  const key = raw.trim();
  if (!key) return "";
  return crypto.createHash("sha256").update(key).digest("hex");
}

router.post("/", chatRateLimiter, async (req, res, next) => {
  try {
    if (req.user?.aiEnabled === false) {
      return res.status(403).json({ message: "AI chat has been disabled for your account by an administrator.", code: "ai_disabled" });
    }
    // Attachments are validated before anything is written, so a rejected image
    // leaves no chat, no message and no task behind.
    const attached = validateImages(req.body?.images);
    if (attached.error) {
      return res.status(400).json({ code: "invalid_images", message: attached.error });
    }
    // Only the outer whitespace goes: what the user typed is the instruction the
    // task runs on, including its line breaks.
    const prompt = typeof req.body?.prompt === "string" ? req.body.prompt.trim() : "";
    if (!prompt && attached.images.length === 0) {
      return res.status(400).json({ code: "invalid_prompt", message: "Say what the task should do." });
    }
    if (prompt.length > MAX_TASK_MESSAGE_CHARS) {
      return res.status(400).json({
        code: "invalid_prompt",
        message: `A message must be ${MAX_TASK_MESSAGE_CHARS} characters or fewer.`
      });
    }
    const conversationId = textBody(req.body?.conversationId, 40);
    if (conversationId && !mongoose.isValidObjectId(conversationId)) {
      return res.status(400).json({ code: "invalid_conversation_id", message: "That conversation does not exist." });
    }
    const idempotencyKey = idempotencyKeyFrom(req);
    await connectToDatabase();

    if (idempotencyKey) {
      const existing = await Task.findOne({ userId: req.userId, idempotencyKey }).lean();
      if (existing) return res.status(202).json(taskField(existing));
    }

    // A retry names the user message it repeats. Reusing that row keeps the
    // prompt in the transcript exactly once and runs the new attempt against the
    // context the original one had. It is adopted only when this chat owns such
    // a user row with this exact text, so an ordinary send — including a
    // deliberately repeated prompt — still appends its own message.
    const retryUserMessageId = parseMessageId(req.body?.retryUserMessageId);
    const retryRow = retryUserMessageId && conversationId
      ? await Conversation.exists({
          _id: conversationId,
          userId: req.userId,
          messages: { $elemMatch: { role: "user", messageId: retryUserMessageId, content: prompt } }
        })
      : null;

    // Save first, execute second. The chat and the user's own message are on
    // disk before a task exists, so the sidebar shows the prompt whether or not
    // a worker ever picks the run up, and a run that cannot start — a removed
    // configuration, a provider that is down — cannot take the prompt with it.
    const request = requestFrom(
      req.body,
      retryRow ? retryUserMessageId : idempotencyKey ? idempotencyKey.slice(0, 24) : newMessageId()
    );
    request.retry = Boolean(retryRow);
    let savedConversationId;
    try {
      savedConversationId = await persistSubmittedMessage({
        userId: req.userId,
        conversationId,
        content: prompt,
        messageId: request.userMessageId,
        attachments: attachmentMetadata(attached.images)
      });
    } catch {
      return res.status(503).json({
        code: "persist_failed",
        message: "VupsRouter could not save your message, so the task was not started. Try again."
      });
    }
    if (!savedConversationId) {
      // Ownership is decided here rather than discovered by the worker: another
      // account's conversation is absent, not writable, and nothing was appended.
      return res.status(404).json({ code: "conversation_not_found", message: "That conversation does not exist." });
    }

    // The record is the whole response. A client that never comes back has lost
    // nothing: the task is already the server's to finish.
    //
    // The pixels are durable before the queue row exists, under the id that row
    // will carry: a worker that claims the task in the same moment must find the
    // images the user attached, not an empty hand.
    const taskId = newTaskId();
    if (attached.images.length > 0) {
      try {
        await saveTaskImages({ taskId, userId: req.userId, images: attached.images });
      } catch {
        return res.status(503).json({
          code: "persist_failed",
          message: "VupsRouter could not save your attachments, so the task was not started. Try again."
        });
      }
    }
    let task;
    try {
      task = await createTask({
        taskId,
        userId: req.userId,
        description: prompt,
        conversationId: savedConversationId,
        idempotencyKey,
        request
      });
    } catch (error) {
      await deleteTaskImages(taskId).catch(() => {});
      throw error;
    }
    // A duplicate intent adopted the record the first submission wrote, so these
    // pixels belong to nobody.
    if (task.taskId !== taskId) await deleteTaskImages(taskId).catch(() => {});
    wakeRunner(task.taskId);
    return res.status(202).json(taskField(task));
  } catch (error) {
    return next(error);
  }
});

router.get("/", async (req, res, next) => {
  try {
    await connectToDatabase();
    const states = textBody(req.query?.state, 200).split(",").filter(Boolean);
    const tasks = await listTasks({ userId: req.userId, states, limit: Number(req.query?.limit) || 50 });
    return res.json({
      tasks: tasks.map(task => withClarification(taskSummary(task), task, { full: false }))
    });
  } catch (error) {
    return next(error);
  }
});

router.get("/:taskId", async (req, res, next) => {
  try {
    if (!validTaskId(req.params.taskId)) {
      return res.status(400).json({ code: "invalid_task_id", message: "That task id is not one this server issued." });
    }
    await connectToDatabase();
    const task = await requireTask({ taskId: req.params.taskId, userId: req.userId });
    return res.json(taskDetailField(task));
  } catch (error) {
    if (error instanceof TaskNotFoundError) {
      return res.status(404).json({ code: "task_not_found", message: error.message });
    }
    return next(error);
  }
});

/**
 * Progress replay for a client that was away. The cursor is the event sequence,
 * so a reconnect asks for what it missed and cannot be shown a row twice.
 */
router.get("/:taskId/events", async (req, res, next) => {
  try {
    if (!validTaskId(req.params.taskId)) {
      return res.status(400).json({ code: "invalid_task_id", message: "That task id is not one this server issued." });
    }
    await connectToDatabase();
    const task = await requireTask({ taskId: req.params.taskId, userId: req.userId });
    const replay = taskEventsAfter(task, req.query?.after);
    return res.json({
      taskId: task.taskId,
      state: task.state,
      stage: task.stage || "",
      conversationId: task.conversationId || null,
      done: isTerminal(task.state),
      lastSeq: replay.lastSeq,
      firstSeq: replay.firstSeq,
      gap: replay.gap,
      // The question itself, not a "the model asked something" row: this is the
      // channel a reopening or sleeping client reads, and it has to be able to
      // show what is being waited for without a second request.
      pendingClarification: pendingClarificationPayload(task, { full: true }),
      // The answer so far. A reopened chat needs the text without a second read,
      // and the row list is capped, so the text cannot ride inside an event.
      output: taskOutput(task),
      events: replay.events
    });
  } catch (error) {
    if (error instanceof TaskNotFoundError) {
      return res.status(404).json({ code: "task_not_found", message: error.message });
    }
    return next(error);
  }
});

/**
 * The only user-facing way to stop a task. It is a recorded action, and the
 * in-flight model call is dropped because the user asked — not because a socket
 * closed. A task this process is not holding is still cancelled: the record is
 * the authority, and the holder finds it out at its next write.
 */
router.post("/:taskId/cancel", chatRateLimiter, async (req, res, next) => {
  try {
    if (!validTaskId(req.params.taskId)) {
      return res.status(400).json({ code: "invalid_task_id", message: "That task id is not one this server issued." });
    }
    await connectToDatabase();
    const { task } = await cancelTask({ taskId: req.params.taskId, userId: req.userId });
    abortTask(task.taskId);
    notifyTaskCancelled(task.taskId).catch(() => {});
    await persistCancelledTask(task.taskId);
    return res.json(taskDetailField(task));
  } catch (error) {
    if (error instanceof TaskNotFoundError) {
      return res.status(404).json({ code: "task_not_found", message: error.message });
    }
    return next(error);
  }
});

/**
 * Putting a waiting task back in the queue. A finished task refuses: restarting
 * history would run work the user already saw end, so that needs a new task.
 *
 * A task parked on a question does not resume here. It has one way out — the
 * answer route below — because queueing it without an answer would have the
 * model guess at the very thing it stopped to ask about.
 */
router.post("/:taskId/resume", chatRateLimiter, async (req, res, next) => {
  try {
    if (!validTaskId(req.params.taskId)) {
      return res.status(400).json({ code: "invalid_task_id", message: "That task id is not one this server issued." });
    }
    await connectToDatabase();
    const task = await requireTask({ taskId: req.params.taskId, userId: req.userId });
    if (!RESUMABLE_STATES.includes(task.state)) {
      // The state machine still decides; this only names what resume means here.
      if (isTerminal(task.state)) {
        return res.status(409).json({
          code: "task_terminal",
          message: `This task is ${task.state}. Start a new task to do it again.`
        });
      }
      return res.status(409).json({
        code: "state_conflict",
        message: `This task is ${task.state}; only a paused or waiting task can be resumed.`
      });
    }
    const asked = pendingClarificationOf(task);
    if (asked) {
      return res.status(409).json({
        code: "clarification_required",
        message: "This task is waiting for an answer, not a nudge. Reply to the question to carry on.",
        clarificationId: asked.clarificationId
      });
    }
    if (req.user?.aiEnabled === false) {
      return res.status(403).json({ message: "AI chat has been disabled for your account by an administrator.", code: "ai_disabled" });
    }
    await transition(task, "queued", {
      stage: "queued",
      event: { phase: "task", status: "running", key: "queued", message: progressText("Queued again to carry on.") }
    });
    wakeRunner(task.taskId);
    return res.json(taskDetailField(task));
  } catch (error) {
    if (error instanceof TaskNotFoundError) {
      return res.status(404).json({ code: "task_not_found", message: error.message });
    }
    if (error instanceof TaskStateError) {
      return res.status(409).json({ code: error.code, message: error.message });
    }
    return next(error);
  }
});

/**
 * Answering one question of one task (Phase 4).
 *
 * Ownership is the same filter as every other read: another account's task or
 * another account's question is not forbidden but absent. The answer, the
 * conversation rows and the queueing are decided together in answerClarification,
 * so a double click cannot put the same task in the queue twice.
 */
router.post("/:taskId/clarifications/:clarificationId/answer", chatRateLimiter, async (req, res, next) => {
  try {
    if (!validTaskId(req.params.taskId)) {
      return res.status(400).json({ code: "invalid_task_id", message: "That task id is not one this server issued." });
    }
    if (!validClarificationId(req.params.clarificationId)) {
      return res.status(400).json({
        code: "invalid_clarification_id",
        message: "That question id is not one this server issued."
      });
    }
    await connectToDatabase();
    const task = await requireTask({ taskId: req.params.taskId, userId: req.userId });
    // Terminal tasks still receive answerClarification's existing task_terminal response.
    if (req.user?.aiEnabled === false && !isTerminal(task.state)) {
      return res.status(403).json({ message: "AI chat has been disabled for your account by an administrator.", code: "ai_disabled" });
    }
    const answered = await answerClarification({
      task,
      clarificationId: req.params.clarificationId,
      answer: req.body?.answer
    });
    wakeRunner(answered.taskId);
    return res.json(taskDetailField(answered));
  } catch (error) {
    if (error instanceof TaskNotFoundError) {
      return res.status(404).json({ code: "task_not_found", message: error.message });
    }
    if (error instanceof ClarificationError) {
      return res.status(error.status).json({ code: error.code, message: error.message });
    }
    if (error instanceof TaskStoppedError) {
      // The task left the parked state in the moment between the read and the
      // transition — a cancellation that landed while the answer was being
      // written. Its own code names it, and the answer did not run.
      return res.status(409).json({ code: error.code, message: error.message });
    }
    if (error instanceof TaskStateError) {
      return res.status(409).json({ code: error.code, message: error.message });
    }
    return next(error);
  }
});

/**
 * The desktop client's report for one pending tool operation.
 *
 * This route never executes a tool and never accepts arguments. It records
 * exactly one bounded result for an operation the worker is waiting on;
 * a repeated report is an idempotent duplicate, not a second execution.
 */
router.post("/:taskId/tool-results", chatRateLimiter, async (req, res, next) => {
  try {
    if (!validTaskId(req.params.taskId)) {
      return res.status(400).json({ code: "invalid_task_id", message: "That task id is not one this server issued." });
    }
    const operationId = textBody(req.body?.operationId, 80);
    if (!operationId) {
      return res.status(400).json({ code: "invalid_tool_result", message: "A tool result needs an operation id." });
    }
    if (typeof req.body?.ok !== "boolean") {
      return res.status(400).json({ code: "invalid_tool_result", message: "A tool result needs an ok flag." });
    }
    const rawResult = typeof req.body?.result === "string"
      ? req.body.result
      : req.body?.result === undefined || req.body?.result === null
        ? ""
        : JSON.stringify(req.body.result);
    if (rawResult.length > 20000) {
      return res.status(400).json({
        code: "tool_result_too_large",
        message: "The tool result is larger than VupsRouter can store. Report a bounded summary instead."
      });
    }
    const code = textBody(req.body?.code, 60);

    await connectToDatabase();
    const task = await requireTask({ taskId: req.params.taskId, userId: req.userId });
    const operation = (task.toolOperations || []).find(row => row.operationId === operationId);
    if (!operation) {
      return res.status(404).json({ code: "tool_operation_not_found", message: "That tool operation does not exist on this task." });
    }
    if (!isDesktopToolName(operation.tool)) {
      return res.status(400).json({ code: "tool_not_available", message: "That tool is not available for a desktop result." });
    }
    if (["completed", "failed", "denied", "cancelled", "unknown"].includes(operation.status)) {
      return res.json({ ...taskDetailField(task), duplicate: true });
    }
    if (task.state !== "executing_tool") {
      return res.status(409).json({
        code: "state_conflict",
        message: `This task is ${task.state}; it is not waiting for a tool result.`
      });
    }

    const recorded = await recordToolResult(task, operationId, {
      result: rawResult,
      ok: req.body.ok,
      code
    });
    const current = await requireTask({ taskId: req.params.taskId, userId: req.userId });
    const currentOperation = (current.toolOperations || []).find(row => row.operationId === operationId);
    const duplicate = !recorded && ["completed", "failed", "denied", "cancelled", "unknown"].includes(currentOperation?.status);
    if (!recorded && !duplicate) {
      return res.status(409).json({
        code: "state_conflict",
        message: "This tool operation is no longer waiting for a result."
      });
    }
    return res.json({ ...taskDetailField(current), duplicate });
  } catch (error) {
    if (error instanceof TaskNotFoundError) {
      return res.status(404).json({ code: "task_not_found", message: error.message });
    }
    return next(error);
  }
});

export default router;
