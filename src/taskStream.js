import { MAX_TASK_OUTPUT_CHARS } from "./task.js";
import {
  ProviderError,
  extractStreamReasoning,
  extractStreamText,
  flattenToolHistory,
  isToolContractRejection,
  parseTextToolCalls,
  startChatCompletionStream,
  withTextToolProtocol
} from "./providerClient.js";
import { streamingProviderFailure } from "./routes/chat.js";

/**
 * One streamed answer for a durable run.
 *
 * A task is watched by a conversation that may be closed, switched away from or
 * reloaded while the model is still writing, so the text is handed back as it
 * arrives and the caller checkpoints it. The result has the same shape
 * `chatCompletion` returns — content, finishReason, toolTransport, toolCalls —
 * because everything downstream of the model call (the question a task parks
 * on, the empty-answer failure, the retry policy) must not fork by transport.
 */

function frameFailure(payload, model) {
  if (payload?.type === "error" && (payload.code || payload.message)) {
    return streamingProviderFailure(payload, typeof payload.message === "string" ? payload.message : "", model);
  }
  if (payload?.error) {
    const detail = typeof payload.error === "string"
      ? payload.error
      : typeof payload.error?.message === "string"
        ? payload.error.message
        : "";
    return streamingProviderFailure(payload, detail, model);
  }
  const choiceError = payload?.choices?.[0]?.error;
  if (choiceError) {
    const detail = typeof choiceError.message === "string" ? choiceError.message : "";
    return streamingProviderFailure({ error: choiceError }, detail, model);
  }
  return null;
}

/**
 * Tool calls arrive in fragments keyed by index: the id and name once, the
 * arguments a piece at a time. They are joined here into the whole calls the
 * non-streaming path reads off a single message.
 */
function collectToolCalls(slots, deltas) {
  if (!Array.isArray(deltas)) return;
  for (const delta of deltas) {
    const index = Number.isInteger(delta?.index) ? delta.index : slots.size;
    const slot = slots.get(index) || { id: "", type: "function", name: "", arguments: "" };
    if (typeof delta.id === "string" && delta.id) slot.id = delta.id;
    if (typeof delta.type === "string" && delta.type) slot.type = delta.type;
    if (typeof delta.function?.name === "string") slot.name += delta.function.name;
    if (typeof delta.function?.arguments === "string" && slot.arguments.length < MAX_TASK_OUTPUT_CHARS) {
      slot.arguments += delta.function.arguments;
    }
    slots.set(index, slot);
  }
}

function wholeToolCalls(slots) {
  return [...slots.entries()]
    .sort(([left], [right]) => left - right)
    .map(([, slot]) => slot)
    .filter(slot => slot.name)
    .map(slot => ({
      id: slot.id,
      type: "function",
      function: { name: slot.name, arguments: slot.arguments || "{}" }
    }));
}

export async function streamTaskAnswer(request, { signal, onText = null } = {}) {
  const tools = Array.isArray(request.tools) && request.tools.length > 0 ? request.tools : null;
  let transport = "openai_chat";
  let response;
  try {
    response = await startChatCompletionStream({ ...request, tools }, signal);
  } catch (error) {
    // The one rejection that earns a second request: the provider refused the
    // tool contract itself. It is re-asked once on the text protocol, exactly as
    // the non-streaming path does, and never for any other 400.
    if (!tools || !isToolContractRejection(error)) throw error;
    transport = "text";
    response = await startChatCompletionStream(
      {
        ...request,
        messages: withTextToolProtocol(flattenToolHistory(request.messages), tools),
        tools: null,
        toolChoice: null
      },
      signal
    );
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const slots = new Map();
  let buffer = "";
  let text = "";
  let reasoningChars = 0;
  let finishReason = null;
  let failure = null;

  try {
    while (!failure) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) continue;
        const raw = trimmed.slice(5).trim();
        if (!raw || raw === "[DONE]") continue;
        let parsed;
        try {
          parsed = JSON.parse(raw);
        } catch {
          continue;
        }
        failure = frameFailure(parsed, request.model);
        if (failure) break;
        const choice = parsed?.choices?.[0];
        if (typeof choice?.finish_reason === "string" && choice.finish_reason) finishReason = choice.finish_reason;
        collectToolCalls(slots, choice?.delta?.tool_calls);
        reasoningChars += extractStreamReasoning(parsed).length;
        const piece = extractStreamText(parsed);
        if (!piece) continue;
        text += piece;
        if (text.length > MAX_TASK_OUTPUT_CHARS) {
          failure = new ProviderError(
            "The provider returned more text than VupsRouter can safely process.",
            null,
            "response_too_large"
          );
          break;
        }
        await onText?.(text);
      }
    }
  } catch (error) {
    if (signal?.aborted) throw new ProviderError("Request cancelled.", null, "cancelled");
    failure = error instanceof ProviderError
      ? error
      : new ProviderError("The provider stream was interrupted.", null, "stream_error");
  } finally {
    try {
      await reader.cancel();
    } catch {
      /* the stream is already closed */
    }
  }

  if (signal?.aborted) throw new ProviderError("Request cancelled.", null, "cancelled");
  if (failure) {
    // Text the reader has already been shown cannot be asked for again: a retry
    // would write a second answer beside the first half of this one.
    if (text.length > 0) failure.retryable = false;
    throw failure;
  }

  let toolCalls = wholeToolCalls(slots);
  if (transport === "text") {
    const parsed = parseTextToolCalls(text, tools);
    text = parsed.content;
    toolCalls = parsed.toolCalls;
  }
  if (!text && toolCalls.length === 0) {
    const emptyError = finishReason === "length"
      ? new ProviderError(
          reasoningChars > 0
            ? "The model spent its whole output budget reasoning before writing an answer. Raise the maximum output tokens, or choose a model that reasons less."
            : "The model reached its output limit before writing an answer. Try a shorter prompt or choose another model.",
          null,
          "output_limit"
        )
      : new ProviderError("The provider returned an empty response. Check the model ID and try again.", null, "empty_response");
    emptyError.responseShape = {
      finishReason: finishReason || null,
      choiceCount: null,
      contentKind: "empty",
      toolCallCount: 0,
      streamed: true
    };
    throw emptyError;
  }

  return {
    content: text,
    toolTransport: transport,
    finishReason,
    ...(toolCalls.length > 0
      ? { toolCalls, assistantMessage: { role: "assistant", content: text || null, tool_calls: toolCalls } }
      : {})
  };
}