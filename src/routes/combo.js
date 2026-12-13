import { Router } from "express";
import mongoose from "mongoose";
import connectToDatabase from "../db.js";
import Conversation from "../conversation.js";
import { chatRateLimiter, modelCheckRateLimiter, requireAuth, settingsRateLimiter } from "../middleware.js";
import { acquireSlot, releaseSlot } from "../usage.js";
import { saveWarningFor, writeSseEvent } from "../chatTerminal.js";
import { parseMessageId, persistConversation } from "./chat.js";
import ComboConfig, {
  comboConfigForUser,
  comboModelKey,
  normalizeComboSettings,
  publicComboConfig,
  sanitizeSelectedModel
} from "../comboConfig.js";
import { comboCatalogForUser, descriptorFromCatalog } from "../comboCatalog.js";
import { ComboCancelledError, runAvailabilityChecks, runModelTest } from "../comboAvailability.js";
import { COMBO_EXECUTION, ComboError, runComboChat } from "../comboOrchestrator.js";
import { isGreetingOnlyRequest } from "../agent/intentGate.js";

const router = Router();

router.use(requireAuth);

// Mongo refuses a document over 16 MB. That is a byte ceiling, not a model
// count, and the user is told it in those terms rather than being given a
// made-up number of models.
function isDocumentTooLarge(error) {
  const code = String(error?.code || "");
  const message = String(error?.message || "");
  return code === "BSONObjectTooLarge" || code === 10334 || /too large|exceeds maximum/i.test(message);
}

const COMBO_SSE_HEARTBEAT_MS = 15000;
const MAX_COMBO_MESSAGES = 40;
const MAX_COMBO_MESSAGE_CHARS = 24000;
const MAX_COMBO_TOTAL_CHARS = 60000;

function sendEvent(res, payload) {
  writeSseEvent(res, payload);
}

// A chat turn receives its conversation id before the run starts, exactly like
// the single-model route: an unknown or foreign conversationId never errors, it
// simply starts a new conversation owned by this user.
async function prospectiveConversationId(userId, value) {
  const conversationId = typeof value === "string" ? value : "";
  if (conversationId && mongoose.isValidObjectId(conversationId)) {
    const existing = await Conversation.findOne({ _id: conversationId, userId }).select("_id");
    if (existing) return String(existing._id);
  }
  return String(new mongoose.Types.ObjectId());
}

function validateMessages(input) {
  if (!Array.isArray(input) || input.length === 0) return "Add a message first.";
  if (input.length > MAX_COMBO_MESSAGES) {
    return `Vups Combo AI accepts at most ${MAX_COMBO_MESSAGES} messages per request. Start a new conversation.`;
  }
  let total = 0;
  const messages = [];
  for (const raw of input) {
    const role = raw?.role;
    if (role !== "user" && role !== "assistant") return "Messages must be from the user or assistant.";
    if (Array.isArray(raw?.images) && raw.images.length > 0) {
      return "Vups Combo AI currently supports text requests only. Remove image attachments to continue.";
    }
    const content = typeof raw?.content === "string" ? raw.content.trim() : "";
    if (!content) return "Each message needs some text.";
    if (content.length > MAX_COMBO_MESSAGE_CHARS) {
      return `A message is too long. Keep each message under ${MAX_COMBO_MESSAGE_CHARS.toLocaleString()} characters.`;
    }
    total += content.length;
    if (total > MAX_COMBO_TOTAL_CHARS) {
      return "This conversation is too long for a Combo run. Start a new conversation or shorten the prompt.";
    }
    messages.push({ role, content });
  }
  if (messages[messages.length - 1].role !== "user") return "The last message must be from you.";
  return messages;
}

function canonicalSelection(input, catalog) {
  if (!Array.isArray(input)) return { error: "Selected models must be a list." };
  const byKey = new Map(catalog.models.map(model => [model.key, model]));
  const selected = [];
  const seen = new Set();
  for (const raw of input) {
    const normalized = sanitizeSelectedModel(raw);
    if (!normalized) return { error: "One of the selected models is invalid. Refresh the model list." };
    const canonical = byKey.get(normalized.key) || byKey.get(comboModelKey(normalized));
    // A well-formed descriptor whose model is no longer in the catalogue is
    // stale (its provider was deleted or rebuilt under a new configuration,
    // or the model was retired). Drop it instead of rejecting the whole save:
    // one stale entry must never poison every later selection the user makes.
    // The saved configuration returned to the client omits it, so the drop is
    // visible rather than silent.
    if (!canonical) continue;
    if (seen.has(canonical.key)) continue;
    seen.add(canonical.key);
    const { available, sharedStatus, group, ...descriptor } = canonical;
    // What the model can do with a picture. The catalogue knows it for the
    // models it can vouch for; when it cannot, the account's own knowledge
    // (which came from the provider's own model list) is kept. An unknown
    // model stays unknown, and an unknown model is never asked to read one.
    const vision =
      canonical.vision === true
        ? true
        : canonical.vision === false
          ? false
          : raw.vision === true
            ? true
            : raw.vision === false
              ? false
              : null;
    selected.push({ ...descriptor, vision });
  }
  return { selected };
}

router.get("/", settingsRateLimiter, async (req, res, next) => {
  try {
    await connectToDatabase();
    // A client may ask for one page of a large catalogue. Without these the
    // whole catalogue is sent, exactly as before.
    const offset = Number(req.query?.offset) || 0;
    const limit = Number(req.query?.limit) || 0;
    const query = typeof req.query?.q === "string" ? req.query.q : "";
    const provider = typeof req.query?.provider === "string" ? req.query.provider : "";
    const [config, catalog] = await Promise.all([
      comboConfigForUser(req.userId),
      comboCatalogForUser(req.userId, { offset, limit, query, provider })
    ]);
    return res.json({ config: publicComboConfig(config), catalog });
  } catch (error) {
    return next(error);
  }
});

router.put("/", settingsRateLimiter, async (req, res, next) => {
  try {
    await connectToDatabase();
    const body = req.body || {};
    const catalog = await comboCatalogForUser(req.userId);
    const existing = await ComboConfig.findOne({ userId: req.userId });
    const selection = canonicalSelection(
      body.selected === undefined ? existing?.selected || [] : body.selected,
      catalog
    );
    if (selection.error) return res.status(400).json({ message: selection.error, code: "invalid_selection" });

    const previousAvailability = Array.isArray(existing?.availability) ? existing.availability : [];
    const keepKeys = new Set([
      ...selection.selected.map(model => model.key),
      // A model the user tested but never selected still has a real, current
      // result, so saving the selection must not throw that status away.
      ...catalog.models.map(model => model.key)
    ]);
    const availability = previousAvailability.filter(entry => keepKeys.has(entry.key));
    const update = {
      enabled: typeof body.enabled === "boolean" ? body.enabled : existing?.enabled !== false,
      selected: selection.selected,
      settings: normalizeComboSettings(body.settings ?? existing?.settings),
      availability
    };
    const config = await ComboConfig.findOneAndUpdate(
      { userId: req.userId },
      { $set: update },
      { upsert: true, returnDocument: "after", setDefaultsOnInsert: true }
    );
    return res.json({ config: publicComboConfig(config), catalog });
  } catch (error) {
    // A selection can be as large as the account's whole library. The only
    // ceiling left is the size of the document that holds it, and when that is
    // reached the user is told so plainly instead of losing models quietly.
    if (isDocumentTooLarge(error)) {
      return res.status(413).json({
        message: "This selection is larger than a single saved configuration can hold. Select fewer models, or split them across configurations.",
        code: "selection_too_large"
      });
    }
    return next(error);
  }
});

router.post("/availability", modelCheckRateLimiter, async (req, res, next) => {
  try {
    await connectToDatabase();
    const config = await comboConfigForUser(req.userId);
    const requested = Array.isArray(req.body?.keys) && req.body.keys.length > 0
      ? new Set(req.body.keys.map(key => String(key)).filter(Boolean))
      : null;
    // A key may name a model the user has not selected: the library is the
    // whole catalogue, and Test All checks models that are not selected yet.
    // Without a key list the check stays on the selection, exactly as before.
    const pool = new Map();
    for (const model of Array.isArray(config.selected) ? config.selected : []) pool.set(model.key, model);
    if (requested) {
      const catalog = await comboCatalogForUser(req.userId);
      for (const model of catalog.models) {
        if (pool.has(model.key) || !requested.has(model.key)) continue;
        const canonical = descriptorFromCatalog(catalog, model.key);
        if (!canonical) continue;
        const { available, sharedStatus, vision, group, ...descriptor } = canonical;
        pool.set(descriptor.key, descriptor);
      }
    }
    const descriptors = requested
      ? [...pool.values()].filter(model => requested.has(model.key))
      : [...pool.values()];
    if (!descriptors.length) return res.json({ models: [], checkedAt: null });
    const controller = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) controller.abort();
    });
    const availability = await runAvailabilityChecks({
      userId: req.userId,
      config,
      descriptors,
      force: req.body?.force === true,
      signal: controller.signal,
      concurrency: Math.max(1, Math.min(4, Number(config.settings?.maxConcurrent) || 3))
    });
    if (controller.signal.aborted) return;
    return res.json({
      models: availability.models,
      checkedAt: new Date().toISOString()
    });
  } catch (error) {
    if (error instanceof ComboCancelledError) return;
    return next(error);
  }
});

// One in-flight test per account and model: a double click, or two tabs, must not
// put two live requests on the same provider or race two availability writes.
const modelTests = new Map();

router.post("/test", modelCheckRateLimiter, async (req, res, next) => {
  try {
    await connectToDatabase();
    const key = typeof req.body?.key === "string" ? req.body.key.trim() : "";
    if (!key) return res.status(400).json({ message: "Choose a model to test.", code: "missing_model_key" });

    const [config, catalog] = await Promise.all([
      comboConfigForUser(req.userId),
      comboCatalogForUser(req.userId)
    ]);
    const model = descriptorFromCatalog(catalog, key);
    if (!model) {
      return res.status(404).json({
        message: "That model is no longer in your catalog. Reload the model list, or reconnect the provider in API settings.",
        code: "model_not_found"
      });
    }
    // The descriptor comes out of the server-built catalog, never out of the
    // request body, so a test can only ever reach a model this account already
    // has - with its own stored key and base URL.
    const descriptor = sanitizeSelectedModel(model);
    if (!descriptor) {
      return res.status(400).json({ message: "That catalog entry is incomplete. Reload the model list.", code: "invalid_model_key" });
    }

    const requestId = `${req.userId}|${descriptor.key}`;
    const pending = modelTests.get(requestId);
    if (pending) {
      try {
        return res.json({ model: await pending, reused: true });
      } catch (error) {
        // The tab that started the probe may have closed it. The waiting tab gets
        // an honest answer instead of a response that never arrives.
        if (error instanceof ComboCancelledError) {
          return res.status(499).json({
            message: "That test was stopped by the tab that started it. Run Test again.",
            code: "test_cancelled"
          });
        }
        throw error;
      }
    }

    const controller = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) controller.abort();
    });
    const task = runModelTest({ userId: req.userId, descriptor, config, signal: controller.signal })
      .finally(() => {
        if (modelTests.get(requestId) === task) modelTests.delete(requestId);
      });
    modelTests.set(requestId, task);
    const result = await task;
    if (controller.signal.aborted) return;
    return res.json({ model: result, checkedAt: result.checkedAt });
  } catch (error) {
    if (error instanceof ComboCancelledError) return;
    return next(error);
  }
});

router.post("/chat", chatRateLimiter, async (req, res, next) => {
  let heartbeatTimer = null;
  try {
    await connectToDatabase();
    if (req.user?.aiEnabled === false) {
      return res.status(403).json({ message: "AI chat has been disabled for your account by an administrator.", code: "ai_disabled" });
    }
    const messages = validateMessages(req.body?.messages);
    if (typeof messages === "string") return res.status(400).json({ message: messages, code: "invalid_messages" });

    const config = await comboConfigForUser(req.userId);
    if (!config.enabled) {
      return res.status(403).json({ message: "Vups Combo AI is disabled. Enable it in Combo settings.", code: "combo_disabled" });
    }
    if (!config.selected || config.selected.length === 0) {
      return res.status(400).json({ message: "Select at least one model for Vups Combo AI.", code: "no_models_selected" });
    }

    if (!acquireSlot(req.userId)) {
      return res.status(429).json({
        message: "Too many AI requests are already in flight for your account. Wait for them to finish and try again.",
        code: "concurrency_limit"
      });
    }
    // No upfront account quota here: the orchestrator consumes per
    // provider-config bucket per attempt, so one exhausted provider bucket
    // fails over to the next eligible model instead of blocking the request.

    const controller = new AbortController();
    let clientAborted = false;
    res.on("close", () => {
      if (!res.writableEnded) {
        clientAborted = true;
        controller.abort();
      }
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      releaseSlot(req.userId);
    });

    res.status(200);
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    if (typeof res.flushHeaders === "function") res.flushHeaders();
    heartbeatTimer = setInterval(() => {
      if (!res.writableEnded) res.write(": keepalive\n\n");
    }, COMBO_SSE_HEARTBEAT_MS);
    heartbeatTimer.unref?.();

    const assistantMessageId = parseMessageId(req.body?.assistantMessageId) || String(new mongoose.Types.ObjectId());
    const prospectiveId = await prospectiveConversationId(req.userId, req.body?.conversationId);

    sendEvent(res, {
      type: "meta",
      conversationId: prospectiveId,
      messageId: assistantMessageId,
      selectedCount: config.selected.length,
      execution: COMBO_EXECUTION
    });
    // A greeting-only turn is answered as only a greeting: the payload is
    // the current user message alone, never the prior conversation. The
    // stored transcript (persistConversation below) keeps the full history.
    const runMessages = isGreetingOnlyRequest(messages.at(-1)?.content)
      ? [messages.at(-1)]
      : messages;
    const result = await runComboChat({
      userId: req.userId,
      config,
      messages: runMessages,
      signal: controller.signal,
      onEvent: event => sendEvent(res, event)
    });
    const text = result.finalText;

    // A turn the user cannot reload is a turn that never happened, so the run is
    // written to the same conversation history as a single-model answer — and it
    // is written before any of it reaches the browser, because a client that
    // disconnects mid-delivery has still spent the account's quota on a complete
    // answer. A failed write warns on a completed turn; it never pretends
    // generation failed.
    let saveWarning = null;
    if (text.trim().length > 0) {
      try {
        await persistConversation(req.userId, prospectiveId, messages, text, {
          messageId: assistantMessageId
        });
      } catch (error) {
        saveWarning = saveWarningFor(error);
      }
    }

    if (controller.signal.aborted || clientAborted) return;
    for (let index = 0; index < text.length; index += 160) {
      if (controller.signal.aborted) return;
      sendEvent(res, { type: "delta", content: text.slice(index, index + 160) });
      await new Promise(resolve => setImmediate(resolve));
    }
    if (controller.signal.aborted) return;

    sendEvent(res, {
      type: "done",
      ...result.meta,
      conversationId: prospectiveId,
      messageId: assistantMessageId,
      ...(saveWarning ? { saveWarning } : {})
    });
    res.end();
  } catch (error) {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    if (error instanceof ComboCancelledError) {
      if (!res.writableEnded) res.end();
      return;
    }
    if (error instanceof ComboError) {
      if (res.headersSent) {
        sendEvent(res, { type: "error", code: error.code, message: error.message });
        res.end();
        return;
      }
      return res.status(error.status).json({ message: error.message, code: error.code });
    }
    if (res.headersSent) {
      console.error("[combo] run failed:", error?.name || "UnknownError", error?.code || "");
      sendEvent(res, {
        type: "error",
        code: "combo_failed",
        message: "Vups Combo AI could not complete this run. Your selections are saved; try again."
      });
      if (!res.writableEnded) res.end();
      return;
    }
    return next(error);
  } finally {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
  }
});

export default router;
