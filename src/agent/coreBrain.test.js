/**
 * The Core Brain is one contract shared by every mode in the product.
 *
 * A turn is a loop: one configured model at a time, tools chosen from the
 * registry, executed sequentially through the caller's executor, results fed
 * back truthfully, and the answer written only after the work is verified.
 * These cases pin that loop without a provider, a network or a database.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { CoreBrainError, runCoreBrain } from "./coreBrain.js";

const messages = [{ role: "user", content: "Do the thing." }];

function toolDef(name) {
  return {
    type: "function",
    function: {
      name,
      description: `${name} tool`,
      parameters: { type: "object", properties: {} }
    }
  };
}

const tools = [toolDef("read_file"), toolDef("write_file"), toolDef("list_files")];

function scriptedAsk(turns) {
  const requests = [];
  let index = 0;
  return {
    requests,
    async ask(request) {
      requests.push(structuredClone(request));
      if (index >= turns.length) throw new Error("scripted ask exhausted");
      const turn = turns[index];
      index += 1;
      return { content: "", toolCalls: [], finishReason: "stop", ...turn };
    }
  };
}

function recordingExecutor(results = {}) {
  const calls = [];
  return {
    calls,
    async executeTool({ id, name, arguments: rawArguments }) {
      calls.push({ id, name, arguments: rawArguments });
      const scripted = results[name];
      if (typeof scripted === "function") return scripted({ id, name, arguments: rawArguments });
      return scripted ?? { ok: true };
    }
  };
}

test("executes model tool calls in order and continues with their results", async () => {
  const { ask, requests } = scriptedAsk([
    {
      toolCalls: [
        { id: "call_1", name: "read_file", arguments: '{"path":"a.txt"}' },
        { id: "call_2", name: "read_file", arguments: '{"path":"b.txt"}' }
      ]
    },
    { content: "Both files were read.", finishReason: "stop" }
  ]);
  const { executeTool, calls } = recordingExecutor();

  const result = await runCoreBrain({ messages, tools, ask, executeTool });

  assert.equal(result.content, "Both files were read.");
  assert.equal(result.finishReason, "stop");
  assert.equal(requests.length, 2);
  assert.deepEqual(calls.map(call => call.id), ["call_1", "call_2"]);
  for (const call of calls) assert.equal(typeof call.arguments, "string");

  const continuation = requests[1].messages;
  assert.equal(continuation.length, 4);
  const assistant = continuation[continuation.length - 3];
  assert.equal(assistant.role, "assistant");
  assert.equal(assistant.tool_calls.length, 2);
  const toolMessages = continuation.slice(-2);
  assert.deepEqual(toolMessages.map(message => message.tool_call_id), ["call_1", "call_2"]);
  for (const message of toolMessages) {
    assert.equal(message.role, "tool");
    assert.equal(JSON.parse(message.content).ok, true);
  }
});

test("rejects an unknown tool with a truthful tool result and keeps going", async () => {
  const { ask, requests } = scriptedAsk([
    { toolCalls: [{ id: "call_unknown", name: "delete_everything", arguments: "{}" }] },
    { content: "I could not do that." }
  ]);
  const { executeTool, calls } = recordingExecutor();

  const result = await runCoreBrain({ messages, tools, ask, executeTool });

  assert.equal(result.content, "I could not do that.");
  assert.equal(calls.length, 0);
  const toolMessage = requests[1].messages.at(-1);
  assert.equal(toolMessage.tool_call_id, "call_unknown");
  const payload = JSON.parse(toolMessage.content);
  assert.equal(payload.ok, false);
  assert.equal(payload.code, "tool_not_available");
});

test("invalid and oversized arguments are rejected without executing the tool", async () => {
  const { ask, requests } = scriptedAsk([
    {
      toolCalls: [
        { id: "call_bad", name: "read_file", arguments: "{bad" },
        { id: "call_ok", name: "list_files", arguments: '{"path":"."}' },
        { id: "call_big", name: "write_file", arguments: JSON.stringify({ path: "big.txt", content: "x".repeat(21000) }) }
      ]
    },
    { content: "Done what was valid." }
  ]);
  const { executeTool, calls } = recordingExecutor();

  await runCoreBrain({ messages, tools, ask, executeTool });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].id, "call_ok");
  const payloads = requests[1].messages.slice(-3).map(message => JSON.parse(message.content));
  assert.equal(payloads[0].code, "invalid_arguments");
  assert.equal(payloads[1].ok, true);
  assert.equal(payloads[2].code, "arguments_too_large");
});

test("a failed execution is reported truthfully and the loop continues", async () => {
  const { ask, requests } = scriptedAsk([
    { toolCalls: [{ id: "call_denied", name: "write_file", arguments: '{"path":"x.txt","content":"hi"}' }] },
    { content: "I could not write the file." }
  ]);
  const { executeTool } = recordingExecutor({ write_file: { ok: false, error: "permission_denied" } });

  const result = await runCoreBrain({ messages, tools, ask, executeTool });

  assert.equal(result.content, "I could not write the file.");
  const payload = JSON.parse(requests[1].messages.at(-1).content);
  assert.equal(payload.ok, false);
  assert.equal(payload.error, "permission_denied");
});

test("stops with a budget checkpoint when the step budget is exhausted", async () => {
  const { ask } = scriptedAsk([
    { toolCalls: [{ id: "call_1", name: "list_files", arguments: '{"path":"a"}' }] },
    { toolCalls: [{ id: "call_2", name: "list_files", arguments: '{"path":"b"}' }] }
  ]);
  const { executeTool, calls } = recordingExecutor();

  await assert.rejects(
    () => runCoreBrain({ messages, tools, ask, executeTool, maxSteps: 2 }),
    error => error instanceof CoreBrainError && error.code === "budget_checkpoint"
  );
  assert.equal(calls.length, 2);
});

test("completes a task needing more than twelve model rounds by default", async () => {
  const turns = [];
  for (let index = 1; index <= 15; index += 1) {
    turns.push({
      toolCalls: [{ id: `call_${index}`, name: "read_file", arguments: JSON.stringify({ path: `f${index}.txt` }) }]
    });
  }
  turns.push({ content: "All fifteen files were checked." });
  const { ask, requests } = scriptedAsk(turns);
  const { executeTool, calls } = recordingExecutor();

  const result = await runCoreBrain({ messages, tools, ask, executeTool });

  assert.equal(result.content, "All fifteen files were checked.");
  assert.equal(calls.length, 15);
  assert.equal(requests.length, 16);
});

test("a consecutive identical tool call reuses the verified result instead of executing twice", async () => {
  const { ask, requests } = scriptedAsk([
    {
      toolCalls: [
        { id: "call_1", name: "write_file", arguments: '{"path":"a.txt","content":"hi"}' },
        { id: "call_2", name: "write_file", arguments: '{"path":"a.txt","content":"hi"}' }
      ]
    },
    { content: "Written once." }
  ]);
  const { executeTool, calls } = recordingExecutor();

  const result = await runCoreBrain({ messages, tools, ask, executeTool });

  assert.equal(result.content, "Written once.");
  assert.equal(calls.length, 1);
  const toolMessages = requests[1].messages.filter(message => message.role === "tool");
  assert.equal(toolMessages.length, 2);
  assert.equal(JSON.parse(toolMessages[1].content).deduped, true);
});

test("a non-consecutive repeat of a completed read reuses the recorded result", async () => {
  const { ask } = scriptedAsk([
    { toolCalls: [{ id: "c1", name: "read_file", arguments: '{"path":"a.txt"}' }] },
    { toolCalls: [{ id: "c2", name: "list_files", arguments: "{}" }] },
    { toolCalls: [{ id: "c3", name: "read_file", arguments: '{"path":"a.txt"}' }] },
    { content: "Read once." }
  ]);
  const { executeTool, calls } = recordingExecutor();

  const result = await runCoreBrain({ messages, tools, ask, executeTool });

  assert.equal(result.content, "Read once.");
  assert.equal(calls.filter(call => call.name === "read_file").length, 1, "second read served from the recorded result");
  assert.equal(calls.length, 2);
});

test("launching the same application twice under different name forms executes once", async () => {
  const launchTools = [toolDef("launch_app"), toolDef("list_files")];
  const { ask, requests } = scriptedAsk([
    { toolCalls: [{ id: "c1", name: "launch_app", arguments: '{"name":"Chrome"}' }] },
    { toolCalls: [{ id: "c2", name: "launch_app", arguments: '{"name":"Google Chrome"}' }] },
    { content: "Chrome is open." }
  ]);
  const { executeTool, calls } = recordingExecutor();

  const result = await runCoreBrain({ messages, tools: launchTools, ask, executeTool });

  assert.equal(result.content, "Chrome is open.");
  assert.equal(calls.filter(call => call.name === "launch_app").length, 1, "one launch executed");
  const toolMessages = requests[2].messages.filter(message => message.role === "tool");
  assert.equal(JSON.parse(toolMessages[1].content).deduped, true);
});

test("returns a plain answer without executing any tool", async () => {
  const { ask, requests } = scriptedAsk([{ content: "All done." }]);
  const { executeTool, calls } = recordingExecutor();

  const result = await runCoreBrain({ messages, tools, ask, executeTool });

  assert.equal(result.content, "All done.");
  assert.equal(requests.length, 1);
  assert.equal(calls.length, 0);
});

test("emits real tool lifecycle events", async () => {
  const { ask } = scriptedAsk([
    { toolCalls: [{ id: "call_1", name: "list_files", arguments: "{}" }] },
    { content: "Listed." }
  ]);
  const { executeTool } = recordingExecutor();
  const events = [];

  await runCoreBrain({ messages, tools, ask, executeTool, onEvent: event => events.push(event) });

  const started = events.filter(event => event.type === "tool_started");
  const completed = events.filter(event => event.type === "tool_completed");
  assert.equal(started.length, 1);
  assert.equal(completed.length, 1);
  assert.equal(started[0].tool, "list_files");
  assert.equal(started[0].callId, "call_1");
});

test("bounds an oversized tool result before continuing the model", async () => {
  const { ask, requests } = scriptedAsk([
    { toolCalls: [{ id: "call_1", name: "read_file", arguments: '{"path":"huge.txt"}' }] },
    { content: "The file was too large to include." }
  ]);
  const { executeTool } = recordingExecutor({ read_file: { ok: true, content: "z".repeat(30000) } });

  await runCoreBrain({ messages, tools, ask, executeTool });

  const toolMessage = requests[1].messages.at(-1);
  assert.ok(toolMessage.content.length <= 20000);
  const payload = JSON.parse(toolMessage.content);
  assert.equal(payload.truncated, true);
  assert.equal(payload.ok, true);
});
