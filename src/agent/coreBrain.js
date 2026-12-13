/**
 * The shared Core Brain loop.
 *
 * One model is asked at a time. Its tool calls are normalized and validated,
 * executed sequentially through the caller's executor, and their real results
 * are appended to the transcript before the next model call. The loop ends
 * only when the model answers without a tool call. A generous execution
 * budget (rounds and elapsed time) is a safeguard, not a completion boundary:
 * reaching it raises `budget_checkpoint` so the caller can checkpoint the
 * task and resume it later without repeating completed work.
 * Failover between models belongs to the injected `ask`; this module owns the
 * contract that makes a continuation safe after a switch.
 */

export const MAX_TOOL_ARGUMENT_CHARS = 20000;
export const MAX_TOOL_RESULT_CHARS = 20000;
export const MAX_TOOL_CALLS_PER_STEP = 6;
export const DEFAULT_MAX_STEPS = 200;
export const DEFAULT_MAX_ELAPSED_MS = 30 * 60 * 1000;

// Tools whose successful result may be replayed for an identical repeat
// anywhere in the same run — not just consecutively. Launching the same app
// twice, re-listing the same folder, or re-reading the same file inside one
// task is never a new user intent; input/write tools are excluded because
// repeating them later in a task can be legitimate.
const IDEMPOTENT_TOOLS = new Set([
  "get_windows_known_folder",
  "list_directory",
  "list_recent_files",
  "read_file",
  "read_file_metadata",
  "search_files",
  "search_file_contents",
  "list_installed_apps",
  "find_app",
  "launch_app",
  "launch_application",
  "open_application",
  "list_processes",
  "list_skills",
  "get_active_window",
  "list_open_windows",
  "list_windows",
  "inspect_window",
  "inspect_accessibility_tree",
  "get_application_status",
  "list_monitors",
  "get_element_text"
]);

const LAUNCH_TOOLS = new Set(["launch_app", "launch_application", "open_application"]);

function launchTargetKey(serialized) {
  try {
    const args = JSON.parse(serialized || "{}");
    const raw = String(args?.name || args?.path || "").trim().toLowerCase();
    const base = raw.split(/[\\/]/).pop() || raw;
    return base.replace(/^google\s+/, "").replace(/\.exe$/, "").trim();
  } catch {
    return "";
  }
}

function idempotentDedupeKey(call, serialized) {
  if (LAUNCH_TOOLS.has(call.name)) {
    const target = launchTargetKey(serialized);
    return target ? `launch:${target}` : null;
  }
  if (!IDEMPOTENT_TOOLS.has(call.name)) return null;
  return `${call.name}\n${serialized}`;
}

export class CoreBrainError extends Error {
  constructor(message, code = "core_brain_error") {
    super(message);
    this.name = "CoreBrainError";
    this.code = code;
  }
}

function toolName(tool) {
  return String(tool?.function?.name ?? tool?.name ?? "").trim();
}

function normalizeToolCall(call, index) {
  const fallbackId = `call_${index + 1}`;
  return {
    id: String(call?.id ?? call?.tool_call_id ?? fallbackId).slice(0, 120) || fallbackId,
    name: String(call?.function?.name ?? call?.name ?? "").trim(),
    arguments: call?.function?.arguments ?? call?.arguments ?? call?.args ?? {}
  };
}

function collectToolCalls(result) {
  if (Array.isArray(result?.toolCalls)) return result.toolCalls.map(normalizeToolCall);
  if (Array.isArray(result?.assistantMessage?.tool_calls)) {
    return result.assistantMessage.tool_calls.map(normalizeToolCall);
  }
  if (Array.isArray(result?.tool_calls)) return result.tool_calls.map(normalizeToolCall);
  return [];
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function serializeArguments(raw) {
  if (raw === undefined || raw === null || raw === "") return { ok: true, value: "{}" };
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (!isPlainObject(parsed)) return { ok: false, code: "invalid_arguments" };
      return { ok: true, value: raw };
    } catch {
      return { ok: false, code: "invalid_arguments" };
    }
  }
  if (isPlainObject(raw)) {
    try {
      return { ok: true, value: JSON.stringify(raw) };
    } catch {
      return { ok: false, code: "invalid_arguments" };
    }
  }
  return { ok: false, code: "invalid_arguments" };
}

function boundedToolPayload(result, verified) {
  const base = isPlainObject(result) ? { ...result } : { content: result ?? "" };
  const payload = {
    ...base,
    ok: base.ok === true,
    verified: verified === true
  };
  let serialized = JSON.stringify(payload);
  if (serialized.length <= MAX_TOOL_RESULT_CHARS) return payload;

  const skeleton = {
    ok: payload.ok,
    verified: payload.verified,
    truncated: true,
    content: ""
  };
  const overhead = JSON.stringify(skeleton).length;
  const budget = Math.max(0, MAX_TOOL_RESULT_CHARS - overhead);
  const source = typeof base.content === "string" ? base.content : serialized;
  skeleton.content = source.slice(0, budget);
  // Slicing by UTF-16 code units can split a surrogate pair at the very end;
  // trimming one trailing lone high surrogate keeps the JSON string valid.
  const last = skeleton.content.charCodeAt(skeleton.content.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) skeleton.content = skeleton.content.slice(0, -1);
  serialized = JSON.stringify(skeleton);
  if (serialized.length > MAX_TOOL_RESULT_CHARS) {
    return { ok: payload.ok, verified: payload.verified, truncated: true, content: "" };
  }
  return skeleton;
}

function errorMessage(error) {
  return String(error?.message || error?.code || "Tool execution failed.").slice(0, 500);
}

export async function runCoreBrain({
  messages = [],
  tools = [],
  ask,
  executeTool,
  verifyToolResult = result => result?.ok === true,
  maxSteps = DEFAULT_MAX_STEPS,
  maxElapsedMs = DEFAULT_MAX_ELAPSED_MS,
  onEvent = null
} = {}) {
  if (typeof ask !== "function") throw new CoreBrainError("Core Brain requires an ask function.", "invalid_core_brain");
  if (typeof executeTool !== "function") {
    throw new CoreBrainError("Core Brain requires an executeTool function.", "invalid_core_brain");
  }

  const registry = new Map();
  for (const tool of Array.isArray(tools) ? tools : []) {
    const name = toolName(tool);
    if (name) registry.set(name, tool);
  }

  const transcript = [...messages];
  const emit = event => {
    try {
      onEvent?.(event);
    } catch {
      // Progress reporting must never change tool execution.
    }
  };

  const stepLimit = Number.isFinite(maxSteps) && maxSteps > 0 ? Math.floor(maxSteps) : DEFAULT_MAX_STEPS;
  const elapsedLimit =
    Number.isFinite(maxElapsedMs) && maxElapsedMs > 0 ? Math.floor(maxElapsedMs) : DEFAULT_MAX_ELAPSED_MS;
  const startedAt = Date.now();
  let lastFinishReason = null;
  let lastContent = "";
  // The immediately previous executed call, by name + serialized arguments.
  // Repeating it verbatim back-to-back is a loop, not new work: the recorded
  // result is replayed to the model without touching the executor again.
  let lastExecuted = null;
  let registryEmptyDenialSent = false;
  // Whole-run replay for idempotent operations: a launch/read/list that
  // already succeeded in this run returns its recorded result instead of
  // executing again, even when other calls intervened or the model rephrased
  // the launch target ("Chrome" after "Google Chrome").
  const completedByKey = new Map();

  const checkpointError = step => {
    const error = new CoreBrainError(
      "The execution budget was reached at a safe checkpoint. Resume the task to continue from the last verified state.",
      "budget_checkpoint"
    );
    error.steps = step;
    error.elapsedMs = Date.now() - startedAt;
    return error;
  };

  for (let step = 1; step <= stepLimit; step += 1) {
    if (Date.now() - startedAt > elapsedLimit) {
      emit({ type: "budget_checkpoint", step, elapsedMs: Date.now() - startedAt });
      throw checkpointError(step - 1);
    }
    const answer = await ask({ messages: transcript, tools: Array.isArray(tools) ? tools : [], step });
    const calls = collectToolCalls(answer);
    lastContent = typeof answer?.content === "string" ? answer.content : String(answer?.content ?? "");
    lastFinishReason = answer?.finishReason ?? null;

    if (calls.length > 0 && registry.size === 0) {
      // No tools are offered this turn (a greeting or ordinary question), so
      // a tool call can only be a hallucination or a provider stuck in a test
      // script. Never execute it. Feed the refusal back exactly once so a
      // well-meaning model can recover with a text answer; a provider that
      // insists on calling tools anyway fails the turn instead of looping
      // its stale test state into the final answer.
      if (lastContent.trim()) {
        return {
          content: lastContent,
          finishReason: lastFinishReason,
          steps: step,
          messages: transcript,
          toolTransport: answer?.toolTransport || null
        };
      }
      if (registryEmptyDenialSent) {
        throw new CoreBrainError(
          "The model tried to use a tool, but no tools are available for this turn.",
          "tool_not_available"
        );
      }
      registryEmptyDenialSent = true;
      transcript.push({
        role: "assistant",
        content: lastContent || "",
        tool_calls: calls.map(call => ({
          id: call.id,
          type: "function",
          function: {
            name: call.name,
            arguments: typeof call.arguments === "string" ? call.arguments : JSON.stringify(call.arguments ?? {})
          }
        }))
      });
      for (const call of calls) {
        transcript.push({
          role: "tool",
          tool_call_id: call.id,
          content: JSON.stringify({ ok: false, verified: false, code: "tool_not_available" })
        });
      }
      continue;
    }

    if (calls.length === 0) {
      return {
        content: lastContent,
        finishReason: lastFinishReason,
        steps: step,
        messages: transcript,
        toolTransport: answer?.toolTransport || null
      };
    }

    const accepted = calls.slice(0, MAX_TOOL_CALLS_PER_STEP);
    const rejectedOverLimit = calls.slice(MAX_TOOL_CALLS_PER_STEP);
    transcript.push({
      role: "assistant",
      content: lastContent || "",
      tool_calls: calls.map(call => ({
        id: call.id,
        type: "function",
        function: {
          name: call.name,
          arguments: typeof call.arguments === "string" ? call.arguments : JSON.stringify(call.arguments ?? {})
        }
      }))
    });

    for (const call of accepted) {
      let payload;
      const serialized = serializeArguments(call.arguments);
      const dedupeKey = serialized.ok ? idempotentDedupeKey(call, serialized.value) : null;
      if (!registry.has(call.name)) {
        payload = { ok: false, verified: false, code: "tool_not_available" };
      } else if (!serialized.ok) {
        payload = { ok: false, verified: false, code: serialized.code };
      } else if (serialized.value.length > MAX_TOOL_ARGUMENT_CHARS) {
        payload = { ok: false, verified: false, code: "arguments_too_large" };
      } else if (lastExecuted && lastExecuted.signature === `${call.name}\n${serialized.value}`) {
        payload = { ...lastExecuted.payload, deduped: true };
        emit({ type: "tool_completed", step, tool: call.name, callId: call.id, ok: payload.ok === true, code: payload.code || "", deduped: true });
      } else if (dedupeKey && completedByKey.has(dedupeKey)) {
        payload = { ...completedByKey.get(dedupeKey), deduped: true };
        emit({ type: "tool_completed", step, tool: call.name, callId: call.id, ok: payload.ok === true, code: payload.code || "", deduped: true });
      } else {
        emit({ type: "tool_started", step, tool: call.name, callId: call.id, arguments: serialized.value });
        try {
          const result = await executeTool({ id: call.id, name: call.name, arguments: serialized.value });
          let verified = false;
          try {
            verified = verifyToolResult(result) === true;
          } catch {
            verified = false;
          }
          payload = boundedToolPayload(result, verified);
          if (payload.ok && !verified) payload.ok = false;
        } catch (error) {
          if (error?.name === "AbortError" || error?.code === "cancelled" || error?.code === "client_aborted" || error?.code === "clarification_parked") {
            throw error;
          }
          payload = {
            ok: false,
            verified: false,
            code: typeof error?.code === "string" && error.code ? error.code.slice(0, 60) : "tool_execution_failed",
            error: errorMessage(error)
          };
        }
        emit({ type: "tool_completed", step, tool: call.name, callId: call.id, ok: payload.ok === true, code: payload.code || "" });
        // Only a verified success is replayable: a failed call may be retried
        // by the caller's own repeat guard, which records that attempt.
        if (payload.ok === true) {
          lastExecuted = { signature: `${call.name}\n${serialized.value}`, payload };
          if (dedupeKey) completedByKey.set(dedupeKey, payload);
        } else {
          lastExecuted = null;
        }
      }

      transcript.push({
        role: "tool",
        tool_call_id: call.id,
        content: JSON.stringify(payload)
      });
    }

    for (const call of rejectedOverLimit) {
      transcript.push({
        role: "tool",
        tool_call_id: call.id,
        content: JSON.stringify({ ok: false, verified: false, code: "too_many_tool_calls" })
      });
    }
  }

  emit({ type: "budget_checkpoint", step: stepLimit, elapsedMs: Date.now() - startedAt });
  throw checkpointError(stepLimit);
}
