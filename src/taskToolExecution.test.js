/**
 * Durable desktop tool execution through task operations.
 *
 * The worker records the model's tool call, waits for the desktop client to
 * execute it, receives the truthful result, and only then asks the model to
 * continue. These cases exercise that protocol over the real routes, worker,
 * provider stand-in and task records.
 */
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "test-jwt-secret-with-at-least-32-characters";
process.env.ENCRYPTION_SECRET = "test-encryption-secret-with-at-least-32-chars";
process.env.RATE_LIMIT_MAX = "10000";
process.env.CHAT_RATE_LIMIT_MAX = "10000";
process.env.SETTINGS_RATE_LIMIT_MAX = "10000";
process.env.AI_DAILY_QUOTA = "1000";
delete process.env.MONGODB_URI;
delete process.env.OPENROUTER_API_KEY;
delete process.env.OLLAMA_BASE_URL;
delete process.env.VUPS_BASE_URL;
delete process.env.VUPS_API_KEY;
delete process.env.VUPS_UNDERLYING_MODEL;
process.env.VUPS_MAX_RETRIES = "0";
process.env.TASK_WORKER_DISABLED = "1";
delete process.env.TASK_USER_CONCURRENCY;
delete process.env.TASK_WORKER_CONCURRENCY;

import assert from "node:assert/strict";
import { after, afterEach, test } from "node:test";

const { MongoMemoryServer } = await import("mongodb-memory-server");
const mongod = await MongoMemoryServer.create();
process.env.MONGODB_URI = mongod.getUri("vupsrouter_task_tool_execution_test");

const { startFakeProvider, FAKE_API_KEY, FAKE_MODELS } = await import("./testUtils/fakeProvider.js");
const fakeProvider = await startFakeProvider();

const { default: app } = await import("./index.js");
const { default: mongoose } = await import("mongoose");
const connectToDatabase = (await import("./db.js")).default;
const { default: Task } = await import("./task.js");
const { default: TaskImage } = await import("./taskImage.js");
const { default: User } = await import("./user.js");
const { default: ProviderConfig } = await import("./providerConfig.js");
const { default: Conversation } = await import("./conversation.js");
const { transition } = await import("./taskStore.js");
const worker = await import("./taskWorker.js");

const server = app.listen(0, "127.0.0.1");
await new Promise(resolve => server.once("listening", resolve));
const baseURL = `http://127.0.0.1:${server.address().port}`;
await connectToDatabase();

after(async () => {
  await worker.stopTaskWorker();
  await new Promise((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
  await fakeProvider.close();
  await mongoose.disconnect();
  await mongod.stop();
});

async function withScheduler(run, { tickMs = 40 } = {}) {
  worker.startTaskWorker({ tickMs });
  try {
    return await run();
  } finally {
    await worker.stopTaskWorker();
  }
}

let counter = 0;
function uniqueEmail(prefix) {
  counter += 1;
  return `${prefix}-${Date.now()}-${counter}@example.com`;
}

async function api(path, { method = "GET", body, cookie, headers } = {}) {
  const response = await fetch(`${baseURL}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
      ...(headers || {})
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { status: response.status, body: json, text, headers: response.headers };
}

function sessionCookie(response) {
  const set = response.headers?.getSetCookie?.() || [];
  const session = set.find(value => value.startsWith("vr_session="));
  return session ? session.split(";")[0] : null;
}

async function newUser(prefix = "chat", { models = ["fake-model-mini"] } = {}) {
  fakeProvider.state.reset();
  const signup = await api("/api/auth/signup", {
    method: "POST",
    body: { name: "Chat Tester", email: uniqueEmail(prefix), password: "correct-horse-battery", acceptTerms: true }
  });
  assert.equal(signup.status, 201, JSON.stringify(signup.body));
  const cookie = sessionCookie(signup);
  const configured = await api("/api/settings/provider", {
    method: "PUT",
    cookie,
    body: {
      provider: "Fake OpenAI-compatible",
      baseUrl: fakeProvider.baseUrl,
      apiKey: FAKE_API_KEY,
      model: models[0],
      models
    }
  });
  assert.equal(configured.status, 200, JSON.stringify(configured.body));
  fakeProvider.state.reset();
  return cookie;
}

async function disableAI(cookie) {
  const me = await api("/api/auth/me", { cookie });
  assert.equal(me.status, 200, me.text);
  const changed = await User.updateOne({ _id: me.body.user.id }, { $set: { aiEnabled: false } });
  assert.equal(changed.modifiedCount, 1);
  return me.body.user.id;
}

function assertAiDisabled(response) {
  assert.equal(response.status, 403, response.text);
  assert.deepEqual(response.body, {
    message: "AI chat has been disabled for your account by an administrator.",
    code: "ai_disabled"
  });
}

const submitted = [];
afterEach(async () => {
  const ids = submitted.splice(0, submitted.length);
  for (const taskId of ids) {
    await Task.deleteOne({ taskId });
    await TaskImage.deleteMany({ taskId });
  }
});

async function submit(cookie, prompt, extra = {}) {
  const created = await api("/api/tasks", { method: "POST", cookie, body: { prompt, ...extra } });
  assert.equal(created.status, 202, JSON.stringify(created.body));
  submitted.push(created.body.task.taskId);
  return created.body.task;
}

async function taskOf(cookie, taskId) {
  const found = await api(`/api/tasks/${taskId}`, { cookie });
  assert.equal(found.status, 200, JSON.stringify(found.body));
  return found.body.task;
}

async function waitForState(cookie, taskId, wanted, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  const allowed = Array.isArray(wanted) ? wanted : [wanted];
  let last = null;
  while (Date.now() < deadline) {
    last = await taskOf(cookie, taskId);
    if (allowed.includes(last.state)) return last;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error(`task ${taskId} never reached ${JSON.stringify(allowed)}; last ${last?.state}: ${JSON.stringify(last?.error)}`);
}

const conversationOf = async (cookie, id) => (await api(`/api/conversations/${id}`, { cookie })).body.conversation;
const listOf = async cookie => (await api("/api/conversations", { cookie })).body.conversations || [];
const record = async taskId => {
  const found = await Task.findOne({ taskId }).lean();
  assert.ok(found, `no record for ${taskId}`);
  return found;
};

// A 1x1 PNG: real bytes with a real signature, so the image validator accepts it.
const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function writeNotesResponder(secondContent) {
  return body => {
    if ((body.messages || []).some(message => message.role === "tool")) {
      return { content: secondContent };
    }
    return {
      toolCalls: [{
        id: "call_1",
        name: "write_file",
        arguments: JSON.stringify({ path: "notes.txt", content: "hello" })
      }]
    };
  };
}

async function postToolResult(cookie, taskId, body) {
  return api(`/api/tasks/${taskId}/tool-results`, { method: "POST", cookie, body });
}

async function configureCombo(cookie, models) {
  const provider = await api("/api/settings/providers/tool-combo", {
    method: "PUT",
    cookie,
    body: {
      provider: "Tool Combo Provider",
      providerId: "tool-combo",
      baseUrl: fakeProvider.baseUrl,
      apiKey: FAKE_API_KEY,
      providerType: "openai_compatible",
      model: models[0],
      models,
      defaultModel: models[0]
    }
  });
  assert.equal(provider.status, 200, provider.text);
  const configId = provider.body.config.configId;
  const state = await api("/api/combo", { cookie });
  assert.equal(state.status, 200, state.text);
  const selected = models.map(model => {
    const entry = state.body.catalog.models.find(row => row.kind === "saved" && row.configId === configId && row.model === model);
    assert.ok(entry, `saved combo catalog entry ${configId}/${model}`);
    return entry;
  });
  const saved = await api("/api/combo", {
    method: "PUT",
    cookie,
    body: { selected, settings: { retries: 0, maxWorkingModels: models.length } }
  });
  assert.equal(saved.status, 200, saved.text);
  return saved.body.config;
}

async function waitForPendingOperation(cookie, taskId) {
  const task = await waitForState(cookie, taskId, "executing_tool", 5000);
  const operation = task.toolOperations?.find(row => row.status === "pending");
  assert.ok(operation, `expected a pending tool operation, got ${JSON.stringify(task.toolOperations)}`);
  return { task, operation };
}

test("a recorded desktop tool result continues the same task and model turn", async () => {
  const cookie = await newUser("tool_happy");
  fakeProvider.state.set({ chatResponder: writeNotesResponder("I wrote notes.txt.") });

  await withScheduler(async () => {
    const submittedTask = await submit(cookie, "Write notes.txt", { desktopTools: true });
    const { operation } = await waitForPendingOperation(cookie, submittedTask.taskId);

    assert.equal(operation.tool, "write_file");
    assert.equal(operation.callId, "call_1");
    assert.equal(operation.status, "pending");
    assert.deepEqual(JSON.parse(operation.arguments), { path: "notes.txt", content: "hello" });

    const posted = await postToolResult(cookie, submittedTask.taskId, {
      operationId: operation.operationId,
      result: "wrote 5 bytes",
      ok: true
    });
    assert.equal(posted.status, 200, posted.text);
    assert.notEqual(posted.body.duplicate, true);

    const finished = await waitForState(cookie, submittedTask.taskId, "completed", 20000);
    assert.match(finished.output?.text || "", /wrote notes\.txt/i);

    const stored = await record(submittedTask.taskId);
    const storedOperation = stored.toolOperations.find(row => row.operationId === operation.operationId);
    assert.equal(storedOperation.status, "completed");
    assert.equal(storedOperation.result, "wrote 5 bytes");
    assert.equal(storedOperation.resultOk, true);
    // The activity log must settle the running row: a completed event for the
    // same call id, so the UI stops spinning and ticks the row green.
    const completionEvent = (stored.events || []).find(event =>
      event.phase === "tool" && event.callId === "call_1" && event.status === "completed");
    assert.ok(completionEvent, "expected a completed tool progress event for call_1");

    assert.equal(fakeProvider.state.chatRequests.length, 2);
    const secondMessages = fakeProvider.state.chatRequests[1].body.messages;
    const assistant = secondMessages.find(message =>
      message.role === "assistant" && Array.isArray(message.tool_calls));
    assert.ok(assistant, "second model request should preserve the assistant tool call");
    assert.equal(assistant.tool_calls[0].function.name, "write_file");
    const toolMessage = secondMessages.find(message => message.role === "tool");
    assert.ok(toolMessage, "second model request should preserve the tool result");
    assert.equal(toolMessage.tool_call_id, "call_1");
    assert.match(toolMessage.content, /wrote 5 bytes/);

    const conversation = await conversationOf(cookie, submittedTask.conversationId);
    assert.deepEqual(
      conversation.messages.map(message => [message.role, message.content]),
      [["user", "Write notes.txt"], ["assistant", "I wrote notes.txt."]]
    );
  });
});

test("a duplicate tool result is acknowledged without running the model again", async () => {
  const cookie = await newUser("tool_duplicate");
  fakeProvider.state.set({ chatResponder: writeNotesResponder("I wrote notes.txt.") });

  await withScheduler(async () => {
    const task = await submit(cookie, "Write notes.txt", { desktopTools: true });
    const { operation } = await waitForPendingOperation(cookie, task.taskId);
    const body = { operationId: operation.operationId, result: "wrote 5 bytes", ok: true };

    const first = await postToolResult(cookie, task.taskId, body);
    assert.equal(first.status, 200, first.text);
    assert.notEqual(first.body.duplicate, true);

    const duplicateWhileRunning = await postToolResult(cookie, task.taskId, body);
    assert.equal(duplicateWhileRunning.status, 200, duplicateWhileRunning.text);
    assert.equal(duplicateWhileRunning.body.duplicate, true);

    await waitForState(cookie, task.taskId, "completed", 20000);

    const duplicateAfterCompletion = await postToolResult(cookie, task.taskId, body);
    assert.equal(duplicateAfterCompletion.status, 200, duplicateAfterCompletion.text);
    assert.equal(duplicateAfterCompletion.body.duplicate, true);

    const stored = await record(task.taskId);
    assert.equal(stored.toolOperations.filter(row => row.operationId === operation.operationId).length, 1);
    assert.equal(stored.toolOperations.find(row => row.operationId === operation.operationId).status, "completed");
    assert.equal(fakeProvider.state.chatRequests.length, 2);
  });
});

test("oversized tool arguments are rejected truthfully instead of being executed as empty arguments", async () => {
  const cookie = await newUser("tool_oversized");
  fakeProvider.state.set({
    chatResponder: body => {
      if ((body.messages || []).some(message => message.role === "tool")) {
        return { content: "That write was too large to execute." };
      }
      return {
        toolCalls: [{
          id: "call_big",
          name: "write_file",
          arguments: JSON.stringify({ path: "big.txt", content: "x".repeat(30000) })
        }]
      };
    }
  });

  await withScheduler(async () => {
    const task = await submit(cookie, "Write a huge file", { desktopTools: true });
    const finished = await waitForState(cookie, task.taskId, "completed", 20000);
    assert.match(finished.output?.text || "", /too large/i);

    assert.equal(fakeProvider.state.chatRequests.length, 2);
    const toolMessage = fakeProvider.state.chatRequests[1].body.messages.find(message => message.role === "tool");
    assert.ok(toolMessage);
    assert.equal(toolMessage.tool_call_id, "call_big");
    const payload = JSON.parse(toolMessage.content);
    assert.equal(payload.ok, false);
    assert.equal(payload.code, "arguments_too_large");

    const stored = await record(task.taskId);
    assert.equal(stored.toolOperations.filter(row => row.status === "completed").length, 0);
  });
});

test("a denied desktop permission is fed back to the model as a failed tool result", async () => {
  const cookie = await newUser("tool_denied");
  fakeProvider.state.set({
    chatResponder: body => {
      if ((body.messages || []).some(message => message.role === "tool")) {
        return { content: "I could not write the file because permission was denied." };
      }
      return {
        toolCalls: [{
          id: "call_1",
          name: "write_file",
          arguments: JSON.stringify({ path: "notes.txt", content: "hello" })
        }]
      };
    }
  });

  await withScheduler(async () => {
    const task = await submit(cookie, "Write notes.txt", { desktopTools: true });
    const { operation } = await waitForPendingOperation(cookie, task.taskId);

    const posted = await postToolResult(cookie, task.taskId, {
      operationId: operation.operationId,
      result: "Permission denied by user",
      ok: false,
      code: "permission_denied"
    });
    assert.equal(posted.status, 200, posted.text);

    const finished = await waitForState(cookie, task.taskId, "completed", 20000);
    assert.match(finished.output?.text || "", /permission was denied/i);
    assert.equal(fakeProvider.state.chatRequests.length, 2);

    const toolMessage = fakeProvider.state.chatRequests[1].body.messages.find(message => message.role === "tool");
    assert.ok(toolMessage);
    const payload = JSON.parse(toolMessage.content);
    assert.equal(payload.ok, false);
    assert.equal(payload.code, "permission_denied");

    const stored = await record(task.taskId);
    const storedOperation = stored.toolOperations.find(row => row.operationId === operation.operationId);
    assert.ok(["failed", "denied"].includes(storedOperation.status), storedOperation.status);
    assert.equal(storedOperation.resultOk, false);
  });
});

test("a recovered pending tool operation resumes waiting instead of calling the model again", async () => {
  const cookie = await newUser("tool_recovery");
  fakeProvider.state.set({ chatResponder: writeNotesResponder("I wrote notes.txt.") });

  let taskId;
  let operationId;
  await withScheduler(async () => {
    const task = await submit(cookie, "Write notes.txt", { desktopTools: true });
    taskId = task.taskId;
    const { operation } = await waitForPendingOperation(cookie, task.taskId);
    operationId = operation.operationId;
    assert.equal(fakeProvider.state.chatRequests.length, 1);
  });

  await withScheduler(async () => {
    await new Promise(resolve => setTimeout(resolve, 2000));
    assert.equal(fakeProvider.state.chatRequests.length, 1);
    const resumed = await taskOf(cookie, taskId);
    assert.ok(["executing_tool", "recovering", "running"].includes(resumed.state), resumed.state);
    const operation = resumed.toolOperations.find(row => row.operationId === operationId);
    assert.ok(operation, "recovered task should retain the pending operation");
    assert.equal(operation.status, "pending");

    const posted = await postToolResult(cookie, taskId, {
      operationId,
      result: "wrote 5 bytes",
      ok: true
    });
    assert.equal(posted.status, 200, posted.text);

    await waitForState(cookie, taskId, "completed", 20000);
    assert.equal(fakeProvider.state.chatRequests.length, 2);
    const toolMessage = fakeProvider.state.chatRequests[1].body.messages.find(message => message.role === "tool");
    assert.ok(toolMessage);
    assert.match(toolMessage.content, /wrote 5 bytes/);
  });
});

test("durable Combo preserves a completed tool result when failover moves to the next model", async () => {
  const cookie = await newUser("tool_combo_failover", { models: ["fake-model-mini", "fake-model-pro"] });
  await configureCombo(cookie, ["fake-model-mini", "fake-model-pro"]);
  fakeProvider.state.set({
    chatResponder(body, model) {
      const hasToolResult = (body.messages || []).some(message => message.role === "tool");
      if (model === "fake-model-pro") {
        return { content: hasToolResult ? "Combo continued and wrote notes.txt." : "Combo answered without the tool result." };
      }
      if (hasToolResult) return { content: "" };
      return {
        toolCalls: [{
          id: "call_1",
          name: "write_file",
          arguments: JSON.stringify({ path: "notes.txt", content: "hello" })
        }]
      };
    }
  });

  await withScheduler(async () => {
    const task = await submit(cookie, "Write notes.txt in Combo", { combo: true, desktopTools: true });
    const { operation } = await waitForPendingOperation(cookie, task.taskId);
    const posted = await postToolResult(cookie, task.taskId, {
      operationId: operation.operationId,
      result: "wrote 5 bytes",
      ok: true
    });
    assert.equal(posted.status, 200, posted.text);

    const finished = await waitForState(cookie, task.taskId, "completed", 20000);
    assert.match(finished.output?.text || "", /Combo continued and wrote notes\.txt/i);
    assert.deepEqual(
      fakeProvider.state.chatRequests.map(request => request.body.model),
      ["fake-model-mini", "fake-model-mini", "fake-model-pro"]
    );

    const stored = await record(task.taskId);
    assert.equal(stored.toolOperations.length, 1);
    assert.equal(stored.toolOperations[0].status, "completed");
    assert.equal(stored.toolOperations[0].result, "wrote 5 bytes");

    const lastMessages = fakeProvider.state.chatRequests.at(-1).body.messages;
    const toolMessage = lastMessages.find(message => message.role === "tool");
    assert.ok(toolMessage, "failover model should receive the completed tool result");
    assert.match(toolMessage.content, /wrote 5 bytes/);
  });
});

test("a greeting runs no tools even when desktop tools were requested", async () => {
  const cookie = await newUser("tool_greeting");
  fakeProvider.state.set({
    chatResponder(body) {
      assert.equal((body.tools || []).length, 0, "no tools are offered for a greeting");
      return { content: "Hello! How can I help?" };
    }
  });

  await withScheduler(async () => {
    const task = await submit(cookie, "hii", { desktopTools: true });
    const finished = await waitForState(cookie, task.taskId, "completed", 20000);
    assert.match(finished.output?.text || "", /Hello!/);
    const stored = await record(task.taskId);
    assert.equal(stored.toolOperations.length, 0);
    assert.equal(fakeProvider.state.chatRequests.length, 1);
  });
});

test("an irrelevant tool call for a greeting is rejected before execution", async () => {
  const cookie = await newUser("tool_greeting_rogue");
  fakeProvider.state.set({
    chatResponder(body) {
      const hasToolResult = (body.messages || []).some(message => message.role === "tool");
      if (!hasToolResult) {
        return {
          toolCalls: [{
            id: "call_rogue",
            name: "list_directory",
            arguments: JSON.stringify({ path: "C:\\Users\\Vishnu\\Documents\\VupsRouter\\Files" })
          }]
        };
      }
      return { content: "Hello! I do not need tools for a greeting." };
    }
  });

  await withScheduler(async () => {
    const task = await submit(cookie, "hello", { desktopTools: true });
    const finished = await waitForState(cookie, task.taskId, "completed", 20000);
    assert.match(finished.output?.text || "", /do not need tools/i);
    const stored = await record(task.taskId);
    assert.equal(stored.toolOperations.length, 0, "the irrelevant call never reached execution");
  });
});

test("greeting failover answers with the second model and runs no tools", async () => {
  const cookie = await newUser("tool_greeting_failover", { models: ["fake-model-mini", "fake-model-pro"] });
  await configureCombo(cookie, ["fake-model-mini", "fake-model-pro"]);
  fakeProvider.state.set({
    chatResponder(body, model) {
      if (model === "fake-model-pro") return { content: "Hello! How can I help?" };
      return { content: "" };
    }
  });

  await withScheduler(async () => {
    const task = await submit(cookie, "hii", { combo: true, desktopTools: true });
    const finished = await waitForState(cookie, task.taskId, "completed", 20000);
    assert.match(finished.output?.text || "", /Hello!/);
    assert.deepEqual(
      fakeProvider.state.chatRequests.map(request => request.body.model),
      ["fake-model-mini", "fake-model-pro"]
    );
    for (const request of fakeProvider.state.chatRequests) {
      assert.equal((request.body.tools || []).length, 0, "no tools offered on either candidate");
    }
    const stored = await record(task.taskId);
    assert.equal(stored.toolOperations.length, 0);
  });
});

test("an executor outside_workspace rejection is recorded truthfully without retries", async () => {
  const cookie = await newUser("tool_outside");
  fakeProvider.state.set({ chatResponder: writeNotesResponder("That path is outside the workspace.") });

  await withScheduler(async () => {
    const task = await submit(cookie, "Write notes.txt", { desktopTools: true });
    const { operation } = await waitForPendingOperation(cookie, task.taskId);
    const posted = await postToolResult(cookie, task.taskId, {
      operationId: operation.operationId,
      result: "outside_workspace",
      ok: false,
      code: "outside_workspace"
    });
    assert.equal(posted.status, 200, posted.text);
    await waitForState(cookie, task.taskId, "completed", 20000);
    assert.equal(fakeProvider.state.chatRequests.length, 2, "exactly one continuation call, no retry loop");
    const stored = await record(task.taskId);
    assert.equal(stored.toolOperations.length, 1);
    assert.equal(stored.toolOperations[0].status, "failed");
    assert.equal(stored.toolOperations[0].code, "outside_workspace");
  });
});

test("greeting with both candidates empty fails truthfully with zero tool executions", async () => {
  const cookie = await newUser("tool_greeting_both_empty", { models: ["fake-model-mini", "fake-model-pro"] });
  await configureCombo(cookie, ["fake-model-mini", "fake-model-pro"]);
  fakeProvider.state.set({
    chatResponder: () => ({ content: "" })
  });

  await withScheduler(async () => {
    const task = await submit(cookie, "hii", { combo: true, desktopTools: true });
    const finished = await waitForState(cookie, task.taskId, "failed", 20000);
    assert.equal(finished.error?.code, "all_models_failed");
    assert.match(finished.error?.message || "", /fake-model-mini/);
    assert.match(finished.error?.message || "", /fake-model-pro/);
    assert.match(finished.error?.message || "", /empty_response|no usable answer/);
    assert.deepEqual(
      fakeProvider.state.chatRequests.map(request => request.body.model),
      ["fake-model-mini", "fake-model-pro"]
    );
    for (const request of fakeProvider.state.chatRequests) {
      assert.equal((request.body.tools || []).length, 0, "no tools offered on either candidate");
    }
    const stored = await record(task.taskId);
    assert.equal(stored.toolOperations.length, 0, "empty responses never execute tools");
  });
});

test("a greeting in a conversation with a prior write executes no tools", async () => {
  const cookie = await newUser("tool_greeting_after_write");
  fakeProvider.state.set({ chatResponder: writeNotesResponder("I wrote notes.txt.") });

  await withScheduler(async () => {
    const first = await submit(cookie, "Write notes.txt", { desktopTools: true });
    const { operation } = await waitForPendingOperation(cookie, first.taskId);
    const posted = await postToolResult(cookie, first.taskId, {
      operationId: operation.operationId,
      result: "wrote 5 bytes",
      ok: true
    });
    assert.equal(posted.status, 200, posted.text);
    await waitForState(cookie, first.taskId, "completed", 20000);
    const firstStored = await record(first.taskId);
    assert.equal(firstStored.toolOperations.length, 1);

    fakeProvider.state.set({
      chatResponder(body) {
        assert.equal((body.tools || []).length, 0, "no tools offered for the greeting follow-up");
        return { content: "Hello! How can I help?" };
      }
    });
    const greeting = await submit(cookie, "hii", {
      desktopTools: true,
      conversationId: firstStored.conversationId
    });
    const finished = await waitForState(cookie, greeting.taskId, "completed", 20000);
    assert.match(finished.output?.text || "", /Hello!/);
    const greetingStored = await record(greeting.taskId);
    assert.equal(greetingStored.toolOperations.length, 0, "prior write in history is never replayed for a greeting");
  });
});

test("a successful write stays completed when the next model turn fails", async () => {
  const cookie = await newUser("tool_write_then_fail", { models: ["fake-model-mini", "fake-model-pro"] });
  await configureCombo(cookie, ["fake-model-mini"]);
  fakeProvider.state.set({
    chatResponder(body) {
      const hasToolResult = (body.messages || []).some(message => message.role === "tool");
      if (!hasToolResult) {
        return {
          toolCalls: [{
            id: "call_1",
            name: "write_file",
            arguments: JSON.stringify({ path: "notes.txt", content: "hello" })
          }]
        };
      }
      return { content: "" };
    }
  });

  await withScheduler(async () => {
    const task = await submit(cookie, "Write notes.txt in Combo", { combo: true, desktopTools: true });
    const { operation } = await waitForPendingOperation(cookie, task.taskId);
    const posted = await postToolResult(cookie, task.taskId, {
      operationId: operation.operationId,
      result: "wrote 5 bytes",
      ok: true
    });
    assert.equal(posted.status, 200, posted.text);
    await waitForState(cookie, task.taskId, "failed", 20000);
    const stored = await record(task.taskId);
    assert.equal(stored.toolOperations.length, 1);
    assert.equal(stored.toolOperations[0].status, "completed", "later model failure must not rewrite a verified write");
    assert.equal(stored.toolOperations[0].resultOk, true);
  });
});

test("a repeated diagnosis is re-asked once instead of being delivered as the answer to a follow-up", async () => {
  const cookie = await newUser("tool_repeat_guard");
  const diagnosis = "The local Vups Combo AI setup is broken; no model or model endpoint is usable right now. Please check the model/provider selection in Combo settings.";
  let phase = "diagnose";
  fakeProvider.state.set({
    chatResponder(body) {
      const messages = body.messages || [];
      const corrective = messages.some(message =>
        message.role === "system" && String(message.content || "").includes("repeated an earlier message"));
      if (phase === "diagnose") return { content: diagnosis };
      if (!corrective) return { content: diagnosis };
      return { content: "Sorry — what would you like me to explain?" };
    }
  });

  await withScheduler(async () => {
    const first = await submit(cookie, "heyy", { desktopTools: true });
    await waitForState(cookie, first.taskId, "completed", 20000);
    phase = "followup";
    const before = fakeProvider.state.chatRequests.length;
    const followUp = await submit(cookie, "what?", {
      desktopTools: true,
      conversationId: (await record(first.taskId)).conversationId
    });
    const finished = await waitForState(cookie, followUp.taskId, "completed", 20000);
    assert.match(finished.output?.text || "", /what would you like me to explain\?/i);
    assert.equal(fakeProvider.state.chatRequests.length - before, 2, "one repetition, one corrective re-ask");
    const stored = await record(followUp.taskId);
    assert.equal(stored.toolOperations.length, 0);
  });
});

test("a greeting after a failed task gets a fresh answer, not the failure replayed", async () => {
  const cookie = await newUser("tool_after_failure", { models: ["fake-model-mini", "fake-model-pro"] });
  await configureCombo(cookie, ["fake-model-mini", "fake-model-pro"]);
  fakeProvider.state.set({ chatResponder: () => ({ content: "" }) });

  await withScheduler(async () => {
    const failed = await submit(cookie, "hii", { combo: true, desktopTools: true });
    await waitForState(cookie, failed.taskId, "failed", 20000);
    const failedStored = await record(failed.taskId);

    fakeProvider.state.set({
      chatResponder(body, model) {
        if (model === "fake-model-pro") return { content: "Hello! How can I help you today?" };
        return { content: "" };
      }
    });
    const greeting = await submit(cookie, "hii", {
      combo: true,
      desktopTools: true,
      conversationId: failedStored.conversationId
    });
    const finished = await waitForState(cookie, greeting.taskId, "completed", 20000);
    assert.match(finished.output?.text || "", /Hello!/);
    assert.doesNotMatch(finished.output?.text || "", /all_models_failed|no usable answer/i);
    const stored = await record(greeting.taskId);
    assert.equal(stored.toolOperations.length, 0);
  });
});

test("a later empty round reports every candidate tried across the session, not just this round", async () => {
  const cookie = await newUser("tool_session_empty_rounds", { models: ["fake-model-mini", "fake-model-pro"] });
  await configureCombo(cookie, ["fake-model-mini", "fake-model-pro"]);
  fakeProvider.state.set({
    chatResponder(body, model) {
      const hasToolResult = (body.messages || []).some(message => message.role === "tool");
      if (model === "fake-model-mini") return { content: "" };
      if (!hasToolResult) {
        return {
          toolCalls: [{
            id: "call_1",
            name: "write_file",
            arguments: JSON.stringify({ path: "notes.txt", content: "hello" })
          }]
        };
      }
      return { content: "" };
    }
  });

  await withScheduler(async () => {
    const task = await submit(cookie, "Write notes.txt in Combo", { combo: true, desktopTools: true });
    const { operation } = await waitForPendingOperation(cookie, task.taskId);
    const posted = await postToolResult(cookie, task.taskId, {
      operationId: operation.operationId,
      result: "wrote 5 bytes",
      ok: true
    });
    assert.equal(posted.status, 200, posted.text);
    const finished = await waitForState(cookie, task.taskId, "failed", 20000);
    assert.equal(finished.error?.code, "all_models_failed");
    assert.match(finished.error?.message || "", /2 tried models/);
    assert.match(finished.error?.message || "", /fake-model-mini/);
    assert.match(finished.error?.message || "", /fake-model-pro/);
    assert.match(finished.error?.message || "", /finish_reason=stop/);
    const stored = await record(task.taskId);
    assert.equal(stored.toolOperations[0].status, "completed", "the verified write survives the later empty rounds");
  });
});

test("durable Combo failure reports each candidate model and why", async () => {
  const cookie = await newUser("tool_combo_all_failed", { models: ["fake-model-mini", "fake-model-pro"] });
  await configureCombo(cookie, ["fake-model-mini", "fake-model-pro"]);
  fakeProvider.state.set({
    chatResponder(body) {
      const hasToolResult = (body.messages || []).some(message => message.role === "tool");
      if (!hasToolResult) {
        return {
          toolCalls: [{
            id: "call_1",
            name: "write_file",
            arguments: JSON.stringify({ path: "notes.txt", content: "hello" })
          }]
        };
      }
      return { content: "" };
    }
  });

  await withScheduler(async () => {
    const task = await submit(cookie, "Write notes.txt in Combo", { combo: true, desktopTools: true });
    const { operation } = await waitForPendingOperation(cookie, task.taskId);
    const posted = await postToolResult(cookie, task.taskId, {
      operationId: operation.operationId,
      result: "wrote 5 bytes",
      ok: true
    });
    assert.equal(posted.status, 200, posted.text);

    const finished = await waitForState(cookie, task.taskId, "failed", 20000);
    assert.equal(finished.error?.code, "all_models_failed");
    assert.match(finished.error?.message || "", /fake-model-mini/);
    assert.match(finished.error?.message || "", /fake-model-pro/);

    const stored = await record(task.taskId);
    assert.equal(stored.toolOperations.length, 1);
    assert.equal(stored.toolOperations[0].status, "completed", "the completed write is preserved through the failure");
    assert.deepEqual(
      fakeProvider.state.chatRequests.map(request => request.body.model),
      ["fake-model-mini", "fake-model-mini", "fake-model-pro"]
    );
  });
});

test("cancelling while a tool operation is pending stops the task without another model call", async () => {
  const cookie = await newUser("tool_cancel");
  fakeProvider.state.set({ chatResponder: writeNotesResponder("I wrote notes.txt.") });

  await withScheduler(async () => {
    const task = await submit(cookie, "Write notes.txt", { desktopTools: true });
    await waitForPendingOperation(cookie, task.taskId);
    assert.equal(fakeProvider.state.chatRequests.length, 1);

    const cancelled = await api(`/api/tasks/${task.taskId}/cancel`, { method: "POST", cookie });
    assert.equal(cancelled.status, 200, cancelled.text);
    await waitForState(cookie, task.taskId, "cancelled", 20000);
    assert.equal(fakeProvider.state.chatRequests.length, 1);
  });
});
