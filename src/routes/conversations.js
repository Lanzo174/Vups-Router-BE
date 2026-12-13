import { Router } from "express";
import mongoose from "mongoose";
import connectToDatabase from "../db.js";
import Conversation, { sanitizeMessageImages } from "../conversation.js";
import Artifact from "../artifact.js";
import { requireAuth } from "../middleware.js";
import { conversationTaskState, tasksForConversations } from "../taskStore.js";
import { activeChatTurns, liveChatTurnState } from "../chatTurns.js";

const router = Router();

const MAX_HANDOFF_CHARS = 20000;
const MAX_TITLE_CHARS = 60;
// The same limits the chat route keeps: a stored conversation stays small
// enough to read and to keep.
const MAX_STORED_MESSAGES = 200;
const MAX_MESSAGE_CHARS = 2000000;
const MAX_SEARCH_CHARS = 100;

router.use(requireAuth);

function normalizedTitle(value) {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, MAX_TITLE_CHARS) : "";
}

function escapedRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizedMessageId(value) {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(value.trim()) ? value.trim() : "";
}

function conversationSnippet(conversation, query) {
  const needle = query.toLowerCase();
  const message = conversation.messages?.find(
    item => typeof item.content === "string" && item.content.toLowerCase().includes(needle)
  );
  if (!message) return "";
  const compact = message.content.replace(/\s+/g, " ").trim();
  const index = compact.toLowerCase().indexOf(needle);
  if (index < 0) return compact.slice(0, 160);
  const start = Math.max(0, index - 48);
  const end = Math.min(compact.length, index + needle.length + 96);
  return `${start > 0 ? "..." : ""}${compact.slice(start, end)}${end < compact.length ? "..." : ""}`;
}

function serializeMessage(message) {
  return {
    role: message.role,
    content: message.content,
    ...(message.messageId ? { messageId: message.messageId } : {}),
    ...(message.status && message.status !== "completed" ? { status: message.status } : {}),
    ...(message.status === "failed" && message.errorCode ? { errorCode: message.errorCode } : {}),
    ...(message.feedback ? { feedback: message.feedback } : {}),
    ...(Array.isArray(message.attachments) && message.attachments.length > 0
      ? { attachments: message.attachments.map(attachment => ({ name: attachment.name, mimeType: attachment.mimeType, bytes: attachment.bytes })) }
      : {}),
    ...(Array.isArray(message.images) && message.images.length > 0
      ? {
          images: message.images.map(image => ({
            dataUrl: image.dataUrl,
            mimeType: image.mimeType,
            name: image.name,
            width: image.width,
            height: image.height,
            ...(image.path ? { path: image.path } : {}),
            ...(image.sha256 ? { sha256: image.sha256 } : {}),
            ...(image.imageUrl ? { imageUrl: image.imageUrl } : {}),
            ...(image.pageUrl ? { pageUrl: image.pageUrl } : {}),
            ...(image.provider ? { provider: image.provider } : {})
          }))
        }
      : {}),
    ...(Array.isArray(message.artifacts) && message.artifacts.length > 0
      ? {
          artifacts: message.artifacts.map(artifact => ({
            id: artifact.id,
            title: artifact.title,
            status: artifact.status,
            fileCount: artifact.fileCount,
            bytes: artifact.bytes
          }))
        }
      : {}),
    // The steps a desktop agent turn really ran, projected field by field so a
    // reloaded chat can replay them instead of showing only the conclusion.
    ...(Array.isArray(message.progress) && message.progress.length > 0
      ? {
          progress: message.progress.map(event => ({
            seq: event.seq,
            at: event.at,
            phase: event.phase,
            status: event.status,
            message: event.message,
            ...(event.tool ? { tool: event.tool } : {}),
            ...(event.path ? { path: event.path } : {}),
            ...(event.code ? { code: event.code } : {}),
            ...(event.callId ? { callId: event.callId } : {}),
          ...(event.key ? { key: event.key } : {})
          }))
        }
      : {}),
    createdAt: message.createdAt
  };
}

function serializeConversation(conversation) {
  return {
    id: String(conversation._id),
    title: conversation.title,
    createdAt: conversation.createdAt,
    updatedAt: conversation.updatedAt,
    messages: conversation.messages.map(serializeMessage)
  };
}

// Starts a persisted conversation from a bounded handoff before the user types
// anything, so the first model request in the new chat already carries context.
router.post("/", async (req, res, next) => {
  try {
    const handoff = typeof req.body?.handoff === "string" ? req.body.handoff.trim() : "";
    if (!handoff) {
      return res.status(400).json({ message: "A continuation summary is required." });
    }
    if (handoff.length > MAX_HANDOFF_CHARS) {
      return res.status(413).json({ message: "The continuation summary is too long." });
    }
    const requestedTitle =
      typeof req.body?.title === "string" ? req.body.title.replace(/\s+/g, " ").trim() : "";
    const title = (requestedTitle || "Continued chat").slice(0, MAX_TITLE_CHARS);
    const messageId = normalizedMessageId(req.body?.messageId);
    await connectToDatabase();
    // A creation whose answer was lost is retried with the same message id, so
    // it must name the conversation that already holds it rather than start a
    // second chat for the same send.
    if (messageId) {
      const existing = await Conversation.findOne({ userId: req.userId, "messages.messageId": messageId });
      if (existing) return res.json({ conversation: serializeConversation(existing) });
    }
    const entry = { role: "user", content: handoff };
    if (messageId) entry.messageId = messageId;
    const conversation = await Conversation.create({
      userId: req.userId,
      title,
      messages: [entry]
    });
    return res.status(201).json({ conversation: serializeConversation(conversation) });
  } catch (error) {
    return next(error);
  }
});

router.get("/", async (req, res, next) => {
  try {
    const query = typeof req.query.q === "string" ? req.query.q.replace(/\s+/g, " ").trim() : "";
    if (query.length > MAX_SEARCH_CHARS) {
      return res.status(400).json({ message: `Search terms must be ${MAX_SEARCH_CHARS} characters or fewer.` });
    }
    await connectToDatabase();
    const filter = query
      ? {
          userId: req.userId,
          $or: [
            { title: { $regex: escapedRegex(query), $options: "i" } },
            { "messages.content": { $regex: escapedRegex(query), $options: "i" } }
          ]
        }
      : { userId: req.userId };
    const conversations = await Conversation.find(filter)
      .select("title createdAt updatedAt messages")
      .sort({ updatedAt: -1 })
      .limit(50)
      .lean();
    // The sidebar's thinking indicator reads this, so it is the persisted task
    // state rather than anything a mounted screen remembers.
    const tasks = await tasksForConversations({
      userId: req.userId,
      conversationIds: conversations.map(conversation => String(conversation._id))
    });
    // A chat turn keeps generating after its socket closes and has no task
    // record, so its live state comes from the turn registry instead. Without
    // this a chat whose answer is still being written looks idle.
    const liveTurns = activeChatTurns(req.userId);
    return res.json({
      conversations: conversations.map(conversation => {
        const id = String(conversation._id);
        const live = liveTurns.get(id);
        return {
          id,
          title: conversation.title,
          messageCount: conversation.messages?.length ?? 0,
          createdAt: conversation.createdAt,
          updatedAt: conversation.updatedAt,
          task: conversationTaskState(tasks.get(id)) || liveChatTurnState(live),
          ...(query ? { match: conversationSnippet(conversation, query) } : {})
        };
      })
    });
  } catch (error) {
    return next(error);
  }
});

router.patch("/:id", async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: "Invalid conversation ID." });
    }
    const title = normalizedTitle(req.body?.title);
    if (!title) return res.status(400).json({ message: "Enter a task title." });
    await connectToDatabase();
    const conversation = await Conversation.findOneAndUpdate(
      { _id: req.params.id, userId: req.userId },
      { $set: { title } },
      { returnDocument: "after", projection: "title createdAt updatedAt messages" }
    ).lean();
    if (!conversation) return res.status(404).json({ message: "Conversation not found." });
    return res.json({
      conversation: {
        id: String(conversation._id),
        title: conversation.title,
        messageCount: conversation.messages?.length ?? 0,
        createdAt: conversation.createdAt,
        updatedAt: conversation.updatedAt
      }
    });
  } catch (error) {
    return next(error);
  }
});

// A turn the device produced itself — a model that runs on the user's own
// computer — is stored in the same conversation as any other turn, and only
// once: the message id makes a retry safe.
router.post("/:id/messages", async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: "Invalid conversation ID." });
    }
    const role = req.body?.role === "assistant" ? "assistant" : "user";
    const content = typeof req.body?.content === "string" ? req.body.content : "";
    const messageId = typeof req.body?.messageId === "string" ? req.body.messageId.trim().slice(0, 120) : "";
    // Lifecycle fields a client-side turn carries when it settles locally
    // (a failed desktop turn, an interrupted stream): status, the machine
    // error code, the progress log it really ran, and delivered screenshots.
    const status = ["completed", "interrupted", "failed"].includes(req.body?.status) ? req.body.status : undefined;
    const errorCode = typeof req.body?.errorCode === "string" ? req.body.errorCode.trim().slice(0, 60) : "";
    let progress;
    if (Array.isArray(req.body?.progress)) {
      progress = req.body.progress.slice(0, 200).map(event => ({
        seq: Number.isFinite(event?.seq) ? event.seq : 0,
        at: typeof event?.at === "string" ? event.at.slice(0, 40) : new Date().toISOString(),
        phase: typeof event?.phase === "string" ? event.phase.slice(0, 40) : "",
        status: typeof event?.status === "string" ? event.status.slice(0, 40) : "",
        message: typeof event?.message === "string" ? event.message.slice(0, 500) : "",
        ...(typeof event?.tool === "string" && event.tool ? { tool: event.tool.slice(0, 80) } : {}),
        ...(typeof event?.path === "string" && event.path ? { path: event.path.slice(0, 500) } : {}),
        ...(typeof event?.code === "string" && event.code ? { code: event.code.slice(0, 60) } : {}),
        ...(typeof event?.callId === "string" && event.callId ? { callId: event.callId.slice(0, 120) } : {}),
        ...(typeof event?.key === "string" && event.key ? { key: event.key.slice(0, 120) } : {})
      }));
    }
    const imageCheck = sanitizeMessageImages(req.body?.images);
    if (imageCheck.error) return res.status(400).json({ message: imageCheck.error });
    const images = imageCheck.images;
    if (!content.trim() && !(messageId && images)) {
      return res.status(400).json({ message: "A message needs some text." });
    }
    if (content.length > MAX_MESSAGE_CHARS) {
      return res.status(413).json({ message: `A message must be ${MAX_MESSAGE_CHARS} characters or fewer.` });
    }
    await connectToDatabase();
    const conversation = await Conversation.findOne({ _id: req.params.id, userId: req.userId })
      .select("_id messages.messageId messages.status")
      .lean();
    if (!conversation) return res.status(404).json({ message: "Conversation not found." });
    const entry = { role, content, createdAt: new Date() };
    if (messageId) entry.messageId = messageId;
    if (status) entry.status = status;
    if (errorCode) entry.errorCode = errorCode;
    if (progress?.length) entry.progress = progress;
    if (images?.length) entry.images = images;
    const existingMessage = messageId
      ? conversation.messages?.find(message => message.messageId === messageId)
      : null;
    const existing = Boolean(existingMessage);
    if (existing) {
      // Merge onto the stored row only: lifecycle fields and images update,
      // the original content/position never move and nothing duplicates. A
      // completed row is never downgraded by a late merge.
      const fields = {};
      if (status && existingMessage.status !== "completed") fields["messages.$.status"] = status;
      if (errorCode) fields["messages.$.errorCode"] = errorCode;
      if (progress?.length) fields["messages.$.progress"] = progress;
      if (images?.length) fields["messages.$.images"] = images;
      if (Object.keys(fields).length > 0) {
        await Conversation.updateOne(
          { _id: req.params.id, userId: req.userId, "messages.messageId": messageId },
          { $set: { ...fields, updatedAt: new Date() } }
        );
      }
    } else {
      await Conversation.updateOne(
        { _id: req.params.id, userId: req.userId },
        { $push: { messages: { $each: [entry], $slice: -MAX_STORED_MESSAGES } }, $set: { updatedAt: new Date() } }
      );
    }
    return res.status(201).json({ message: { role, content, messageId } });
  } catch (error) {
    return next(error);
  }
});

router.get("/:id/artifacts", async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: "Invalid conversation ID." });
    }
    await connectToDatabase();
    const conversation = await Conversation.findOne({ _id: req.params.id, userId: req.userId }).select("_id").lean();
    if (!conversation) return res.status(404).json({ message: "Conversation not found." });
    const artifacts = await Artifact.find({ userId: req.userId, conversationId: req.params.id })
      .sort({ createdAt: 1 })
      .lean();
    return res.json({
      artifacts: artifacts.map(artifact => ({
        id: String(artifact._id),
        messageId: artifact.messageId,
        title: artifact.title,
        status: artifact.status,
        finishReason: artifact.finishReason,
        files: artifact.files.map(file => ({
          path: file.path,
          language: file.language,
          content: file.content,
          bytes: file.bytes,
          complete: file.complete !== false
        })),
        createdAt: artifact.createdAt,
        updatedAt: artifact.updatedAt
      }))
    });
  } catch (error) {
    return next(error);
  }
});

const FEEDBACK_VALUES = new Set(["like", "dislike"]);

// A reaction lives on the assistant message itself, so repeated clicks update
// the same record and can never create duplicates for one response.
router.put("/:id/messages/:messageId/feedback", async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(404).json({ message: "Conversation not found." });
    }
    const messageId = typeof req.params.messageId === "string" ? req.params.messageId.trim() : "";
    if (!messageId || messageId.length > 80) {
      return res.status(400).json({ message: "Invalid message ID." });
    }
    const value = req.body?.value ?? null;
    if (value !== null && !FEEDBACK_VALUES.has(value)) {
      return res.status(400).json({ message: "Feedback must be like, dislike, or null." });
    }
    await connectToDatabase();
    const conversation = await Conversation.findOne({
      _id: req.params.id,
      userId: req.userId
    }).select("messages");
    if (!conversation) return res.status(404).json({ message: "Conversation not found." });
    const message = conversation.messages.find(
      item => item.messageId === messageId && item.role === "assistant"
    );
    if (!message) return res.status(404).json({ message: "Message not found." });
    message.feedback = value === null ? undefined : value;
    await conversation.save();
    return res.json({ feedback: message.feedback ?? null });
  } catch (error) {
    return next(error);
  }
});

router.get("/:id", async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: "Invalid conversation ID." });
    }
    await connectToDatabase();
    const conversation = await Conversation.findOne({ _id: req.params.id, userId: req.userId }).lean();
    if (!conversation) return res.status(404).json({ message: "Conversation not found." });
    // A chat reopened on any device restores the task it owns from here, so the
    // screen shows the run that is really happening rather than a fresh one.
    const tasks = await tasksForConversations({ userId: req.userId, conversationIds: [req.params.id] });
    const id = String(conversation._id);
    return res.json({
      conversation: {
        ...serializeConversation(conversation),
        task: conversationTaskState(tasks.get(id)) || liveChatTurnState(activeChatTurns(req.userId).get(id))
      }
    });
  } catch (error) {
    return next(error);
  }
});

router.delete("/:id", async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: "Invalid conversation ID." });
    }
    await connectToDatabase();
    const result = await Conversation.deleteOne({ _id: req.params.id, userId: req.userId });
    if (result.deletedCount === 0) return res.status(404).json({ message: "Conversation not found." });
    await Artifact.deleteMany({ userId: req.userId, conversationId: req.params.id });
    return res.json({ message: "Conversation deleted." });
  } catch (error) {
    return next(error);
  }
});

export default router;

