/**
 * Normal chat is a background-capable chat.
 *
 * These cases hold the worker to the promise the composer now makes: an ordinary
 * message becomes a durable record, the answer is written into the very
 * conversation the message was saved in, and the text is readable while it is
 * still being written — so a chat that was closed, switched away from or reloaded
 * comes back to the same turn instead of a blank gap.
 *
 * Same style as the other task suites: a real HTTP server on a loopback port over
 * `mongodb-memory-server`, real sessions, the real routes, the real worker and the
 * deterministic stand-in provider. Nothing here talks to a live provider.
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
process.env.MONGODB_URI = mongod.getUri("vupsrouter_task_chat_test");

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

// ─── 1. an ordinary message runs on the worker and answers in its own chat ────

test("a normal chat message is executed by the worker and answered in the same conversation", async () => {
  const cookie = await newUser("plain");
  fakeProvider.state.set({ chatResponseText: "Here is the answer to your question." });
  const prompt = "What does this function do?";

  const task = await submit(cookie, prompt);
  assert.ok(task.conversationId, "the submission names the conversation it saved");
  assert.equal(task.state, "queued");

  const finished = await withScheduler(() => waitForState(cookie, task.taskId, "completed"));
  assert.equal(String(finished.conversationId), String(task.conversationId), "no second conversation was created");

  const conversation = await conversationOf(cookie, task.conversationId);
  assert.deepEqual(
    conversation.messages.map(message => [message.role, message.content]),
    [["user", prompt], ["assistant", "Here is the answer to your question."]],
    "the answer is a real message in the original chat"
  );
  assert.equal((await listOf(cookie)).length, 1, "one message is one chat");
});

// ─── 2. the answer is readable while it is still being written ───────────────

test("partial output is persisted while the model is still answering, and the whole answer lands in the chat", async () => {
  const cookie = await newUser("partial");
  const answer = Array.from({ length: 40 }, (_, index) => `Sentence ${index} of a long answer.`).join(" ");
  // Hold the provider open long enough for the replay reader to observe the
  // running task and its first durable checkpoint even when the full suite is
  // starting many isolated Mongo workers in parallel.
  fakeProvider.state.set({ chatResponseText: answer, streamInitialDelayMs: 250, streamChunkDelayMs: 25 });

  const task = await submit(cookie, "Write me a long answer.");
  let partial = null;
  await withScheduler(async () => {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const view = await taskOf(cookie, task.taskId);
      if (view.state === "running" && String(view.output?.text || "").length > 0) {
        partial = view;
        break;
      }
      if (["completed", "failed", "cancelled"].includes(view.state)) break;
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    await waitForState(cookie, task.taskId, "completed");
  });

  assert.ok(partial, "a watching chat can read text before the run finished");
  assert.ok(answer.startsWith(partial.output.text), "the partial is a prefix of the real answer, not an invention");
  assert.ok(partial.output.text.length < answer.length, "it really was read mid-answer");
  assert.ok(partial.output.updatedAt, "the partial says when it was written");
  assert.equal(partial.assistantMessageId, (await record(task.taskId)).request.assistantMessageId);

  const conversation = await conversationOf(cookie, task.conversationId);
  const assistant = conversation.messages.find(message => message.role === "assistant");
  assert.equal(assistant.content, answer, "the saved answer is the whole answer");
  assert.equal(assistant.messageId, partial.assistantMessageId, "the turn the chat watched is the turn that was saved");
});

test("the event replay carries the same partial output, so a reconnecting chat does not need a second read", async () => {
  const cookie = await newUser("replay");
  const answer = Array.from({ length: 30 }, (_, index) => `Line ${index}.`).join(" ");
  // Keep this run observable long enough for the replay request to catch the
  // first checkpoint even when the full suite is under load.
  fakeProvider.state.set({ chatResponseText: answer, streamInitialDelayMs: 250, streamChunkDelayMs: 25 });
  const task = await submit(cookie, "Answer at length.");

  let seen = null;
  await withScheduler(async () => {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const page = await api(`/api/tasks/${task.taskId}/events?after=0`, { cookie });
      assert.equal(page.status, 200, page.text);
      if (page.body.state === "running" && String(page.body.output?.text || "").length > 0) {
        seen = page.body;
        break;
      }
      if (page.body.done) break;
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    await waitForState(cookie, task.taskId, "completed");
  });

  assert.ok(seen, "the replay channel reports the partial answer");
  assert.ok(answer.startsWith(seen.output.text));
  assert.equal(seen.conversationId, task.conversationId);
});

// ─── 3. attachments and images survive the hand-off to the worker ────────────

test("an attached image reaches the model from the durable record, and only its metadata is stored in the chat", async () => {
  const cookie = await newUser("image");
  fakeProvider.state.set({ chatResponseText: "I can see the picture." });
  const task = await submit(cookie, "What is in this image?", {
    images: [{ name: "dot.png", mimeType: "image/png", data: PNG_BASE64 }]
  });

  await withScheduler(() => waitForState(cookie, task.taskId, "completed"));

  const sent = fakeProvider.state.chatRequests.map(request => JSON.stringify(request.body)).join("\n");
  assert.ok(sent.includes(PNG_BASE64), "the worker sent the image bytes the user attached");

  const conversation = await conversationOf(cookie, task.conversationId);
  const user = conversation.messages[0];
  assert.deepEqual(user.attachments, [
    { name: "dot.png", mimeType: "image/png", bytes: Buffer.from(PNG_BASE64, "base64").length }
  ]);
  assert.equal(JSON.stringify(conversation).includes(PNG_BASE64), false, "pixels are never written into chat history");
  assert.equal(await TaskImage.countDocuments({ taskId: task.taskId }), 0, "the pixels are dropped once the run is over");
});

test("an image that is not an image is refused before anything is saved", async () => {
  const cookie = await newUser("badimage");
  const refused = await api("/api/tasks", {
    method: "POST",
    cookie,
    body: { prompt: "Look at this.", images: [{ mimeType: "image/png", data: "not-base64-at-all" }] }
  });
  assert.equal(refused.status, 400, JSON.stringify(refused.body));
  assert.equal(await Task.countDocuments({ userId: { $exists: true }, description: "Look at this." }), 0);
});

// ─── 4. Combo runs on the worker, one model at a time ────────────────────────

async function comboCookie(prefix) {
  const models = FAKE_MODELS.slice(0, 2);
  const cookie = await newUser(prefix, { models });
  // The legacy single-provider route keeps one model; a Combo selection is a
  // list, so it is saved through the provider route that stores the list.
  const configured = await api("/api/settings/providers/combo-a", {
    method: "PUT",
    cookie,
    body: {
      provider: "Combo A",
      providerId: "combo-a",
      baseUrl: fakeProvider.baseUrl,
      apiKey: FAKE_API_KEY,
      providerType: "openai_compatible",
      model: models[0],
      models,
      defaultModel: models[0]
    }
  });
  assert.equal(configured.status, 200, configured.text);
  const state = await api("/api/combo", { cookie });
  assert.equal(state.status, 200, state.text);
  const selected = models.map(model => {
    const entry = state.body.catalog.models.find(row => row.kind === "saved" && row.model === model);
    assert.ok(entry, `catalog entry for ${model}: ${JSON.stringify(state.body.catalog.models)}`);
    return entry;
  });
  const saved = await api("/api/combo", { method: "PUT", cookie, body: { enabled: true, selected } });
  assert.equal(saved.status, 200, saved.text);
  return cookie;
}

test("a Combo message fails over on the worker and its answer lands in the original chat", async () => {
  const cookie = await comboCookie("combo");
  // The first selected model is rate limited; the second answers. Sequential
  // failover is the backend's own orchestrator, not a client-side loop.
  fakeProvider.state.set({
    modelFailures: { [FAKE_MODELS[0]]: { remaining: 3, status: 429, message: "rate limited" } },
    chatResponseText: "The second model answered."
  });

  const task = await submit(cookie, "Ask my Combo selection.", { combo: true });
  const finished = await withScheduler(() => waitForState(cookie, task.taskId, "completed"));

  const asked = fakeProvider.state.chatRequests.map(request => request.body.model);
  assert.deepEqual(asked, [FAKE_MODELS[0], FAKE_MODELS[1]], "one request at a time, in the configured order");
  const conversation = await conversationOf(cookie, finished.conversationId);
  assert.equal(conversation.messages.at(-1).content, "The second model answered.");
  const stored = await record(task.taskId);
  assert.ok(
    (stored.events || []).some(event => /switch/i.test(String(event.message || ""))),
    "the switch is a persisted progress row, not a client-side guess"
  );
});

test("a Combo submission without the combo flag is still Combo, not an ambiguous saved model", async () => {
  const cookie = await comboCookie("combo-legacy");
  // Two providers with no saved model list accept any model ID in the generic
  // resolver. A reserved Combo model must never reach that resolver: if it does,
  // both configurations look like candidates and the task fails ambiguous_model.
  let ownerId = null;
  for (const id of ["empty-a", "empty-b"]) {
    const created = await api("/api/settings/providers", {
      method: "POST",
      cookie,
      body: {
        provider: `Empty ${id}`,
        providerId: id,
        baseUrl: fakeProvider.baseUrl,
        apiKey: `sk-${id}-key`,
        model: ""
      }
    });
    assert.equal(created.status, 201, created.text);
    const row = await ProviderConfig.findOne({ configId: created.body.config.configId });
    ownerId = row.userId;
  }
  // No active configuration means both empty-model rows are equal candidates.
  // This is the state the generic resolver cannot distinguish.
  await ProviderConfig.updateMany({ userId: ownerId }, { $set: { active: false } });
  fakeProvider.state.set({ chatResponseText: "Combo answered the legacy payload." });

  const task = await submit(cookie, "Run my Combo selection.", {
    model: "vups-combo-apex",
    combo: false
  });
  const finished = await withScheduler(() => waitForState(cookie, task.taskId, "completed"));
  assert.equal(finished.error?.code || "", "", JSON.stringify(finished.error));

  const stored = await record(task.taskId);
  assert.equal(stored.request.combo, true, "the reserved Combo model is stored as Combo, not a saved model");
  const conversation = await conversationOf(cookie, task.conversationId);
  assert.equal(conversation.messages.at(-1).content, "Combo answered the legacy payload.");
});

test("a persisted Combo task without the flag is recovered as Combo", async () => {
  const cookie = await comboCookie("combo-recovered");
  const task = await submit(cookie, "Recover my Combo run.", {
    model: "vups-combo-apex",
    combo: false
  });
  // Simulate a record written by the older client before this server change.
  await Task.updateOne({ taskId: task.taskId }, { $set: { "request.combo": false } });
  fakeProvider.state.set({ chatResponseText: "Recovered Combo answered." });

  const finished = await withScheduler(() => waitForState(cookie, task.taskId, "completed"));
  assert.equal(finished.error?.code || "", "", JSON.stringify(finished.error));

  const stored = await record(task.taskId);
  assert.equal(stored.request.combo, false, "the legacy record is left as it was written");
  const conversation = await conversationOf(cookie, task.conversationId);
  assert.equal(conversation.messages.at(-1).content, "Recovered Combo answered.");
});

// ─── 5. Stop, independence and recovery still hold for a chat turn ───────────

test("Stop on a running chat turn cancels the record and leaves an interrupted turn in the chat", async () => {
  const cookie = await newUser("stop");
  fakeProvider.state.set({ chatResponseText: "A long answer.", streamChunkDelayMs: 60, streamInitialDelayMs: 300 });
  const task = await submit(cookie, "Start something I will stop.");

  await withScheduler(async () => {
    await waitForState(cookie, task.taskId, ["running", "planning"]);
    const stopped = await api(`/api/tasks/${task.taskId}/cancel`, { method: "POST", cookie });
    assert.equal(stopped.status, 200, stopped.text);
    await waitForState(cookie, task.taskId, "cancelled");
  });

  const conversation = await conversationOf(cookie, task.conversationId);
  assert.equal(conversation.messages[0].content, "Start something I will stop.");
  const assistant = conversation.messages.find(message => message.role === "assistant");
  assert.ok(assistant, "a stopped turn is readable, not a blank gap");
  assert.equal(assistant.status, "interrupted");
});

for (const stopWorkerFirst of [false, true]) {
  test(`Stop retains checkpointed output in the conversation with the worker ${stopWorkerFirst ? "offline" : "running"}`, async () => {
    const cookie = await newUser("stop-partial");
    const answer = "Keep the text that already arrived. ".repeat(150);
    fakeProvider.state.set({ chatResponseText: answer, streamChunkDelayMs: 80 });
    const task = await submit(cookie, "Keep my partial response when I stop.");
    let partial;
    await withScheduler(async () => {
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        const current = await taskOf(cookie, task.taskId);
        if (current.state === "running" && current.output?.text) {
          partial = current.output.text;
          break;
        }
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.ok(partial, "a real output checkpoint exists before Stop");
      if (stopWorkerFirst) await worker.stopTaskWorker();
      const stopped = await api(`/api/tasks/${task.taskId}/cancel`, { method: "POST", cookie });
      assert.equal(stopped.status, 200, stopped.text);
      const conversation = await conversationOf(cookie, task.conversationId);
      const replies = conversation.messages.filter(message => message.role === "assistant");
      assert.equal(replies.length, 1, "the cancel response acknowledges a persisted interrupted turn");
      assert.equal(replies[0].messageId, task.assistantMessageId);
      assert.equal(replies[0].status, "interrupted");
      assert.ok(replies[0].content.startsWith(partial), "the saved turn retains every checkpointed character");
      assert.ok(answer.startsWith(replies[0].content), "the partial is real model output");
      assert.equal(replies[0].content, stopped.body.task.output.text);
    });
    const stopped = await taskOf(cookie, task.taskId);
    const conversation = await conversationOf(cookie, task.conversationId);
    assert.equal(conversation.messages.at(-1).content, stopped.output.text);
    assert.equal(conversation.messages.length, 2);
  });
}

test("Stop before execution persists an interrupted turn without asking a model", async () => {
  const cookie = await newUser("stop-queued");
  const task = await submit(cookie, "Cancel before execution.");
  const stopped = await api(`/api/tasks/${task.taskId}/cancel`, { method: "POST", cookie });
  assert.equal(stopped.status, 200, stopped.text);
  const conversation = await conversationOf(cookie, task.conversationId);
  assert.deepEqual(conversation.messages.map(message => message.messageId), [task.userMessageId, task.assistantMessageId]);
  assert.equal(conversation.messages[1].status, "interrupted");
  assert.equal(fakeProvider.state.chatRequests.length, 0);
});

test("a failed stream keeps its produced text in the saved conversation", async () => {
  const cookie = await newUser("failed-partial");
  const answer = "This text arrived before the provider failed.";
  fakeProvider.state.set({ chatResponseText: answer, failStreamMidway: true, streamWithoutTerminal: true });
  const task = await submit(cookie, "Keep text even if the provider fails.");
  const failed = await withScheduler(() => waitForState(cookie, task.taskId, "failed"));
  assert.equal(failed.output.text, answer);
  const conversation = await conversationOf(cookie, task.conversationId);
  assert.equal(conversation.messages.at(-1).content, answer);
  assert.equal(conversation.messages.at(-1).status, "failed");
  assert.equal(conversation.messages.at(-1).errorCode, failed.error.code);
  assert.equal(fakeProvider.state.chatRequests.length, 1);
});

test("two chats run independently and each answer stays in its own conversation", async () => {
  const cookie = await newUser("two");
  fakeProvider.state.set({ chatDelayMs: 120 });
  const first = await submit(cookie, "First chat question.");
  const second = await submit(cookie, "Second chat question.");
  assert.notEqual(String(first.conversationId), String(second.conversationId));

  await withScheduler(async () => {
    await waitForState(cookie, first.taskId, "completed");
    await waitForState(cookie, second.taskId, "completed");
  });

  const one = await conversationOf(cookie, first.conversationId);
  const two = await conversationOf(cookie, second.conversationId);
  assert.deepEqual(one.messages.map(message => message.role), ["user", "assistant"]);
  assert.deepEqual(two.messages.map(message => message.role), ["user", "assistant"]);
  assert.equal(one.messages[0].content, "First chat question.");
  assert.equal(two.messages[0].content, "Second chat question.");
  assert.equal((await listOf(cookie)).length, 2, "two chats, not one merged transcript");
});

test("a worker restart mid-answer resumes the same chat without duplicating the prompt", async () => {
  const cookie = await newUser("restart");
  const answer = Array.from({ length: 60 }, (_, index) => `Line ${index} of the resumed answer.`).join(" ");
  fakeProvider.state.set({ chatResponseText: answer, streamChunkDelayMs: 40, streamInitialDelayMs: 150 });
  const task = await submit(cookie, "Keep working even if the process restarts.");

  // The holder goes away while the answer is really being written — the case the
  // checkpoint exists for. Stopping it before the first token would test the
  // prepare phase instead, which is a different interruption.
  let midAnswer = null;
  await withScheduler(async () => {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const view = await taskOf(cookie, task.taskId);
      if (view.state === "running" && String(view.output?.text || "").length > 0) {
        midAnswer = view;
        break;
      }
      if (["completed", "failed", "cancelled"].includes(view.state)) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  });
  assert.ok(midAnswer, "the run was interrupted while answering, not before it started");
  const interrupted = await record(task.taskId);
  assert.notEqual(interrupted.state, "completed");
  assert.ok(answer.startsWith(interrupted.output.text), "the text written before the restart is still on the record");

  const recovered = await worker.reconcileInterruptedTasks();
  assert.ok(
    recovered.some(entry => entry.taskId === task.taskId),
    `the lapsed record is recognised as interrupted: ${JSON.stringify(recovered)}`
  );
  const afterReconcile = await record(task.taskId);
  assert.ok(
    afterReconcile.recovery?.restarts >= 1,
    `reconciliation did not count the restart: ${JSON.stringify(afterReconcile.recovery)}`
  );

  fakeProvider.state.set({ streamInitialDelayMs: 0, streamChunkDelayMs: 0 });
  await withScheduler(() => waitForState(cookie, task.taskId, "completed"));

  const conversation = await conversationOf(cookie, task.conversationId);
  assert.deepEqual(
    conversation.messages.filter(message => message.role === "user").map(message => message.content),
    ["Keep working even if the process restarts."],
    "the prompt was saved once and stays saved once"
  );
  assert.equal(
    conversation.messages.filter(message => message.role === "assistant").length,
    1,
    "the recovered run rewrote its own answer instead of appending a second one"
  );
  assert.equal(conversation.messages.at(-1).content, answer, "the resumed run produced the whole answer");
  const finishedRecord = await record(task.taskId);
  assert.ok(
    finishedRecord.recovery?.restarts >= 1,
    `the record says it was recovered: ${JSON.stringify(finishedRecord.recovery)}`
  );
});

// ─── 6. server-side tools are the worker's to run ────────────────────────────

test("a chat that asks for plugin tools still answers when the account has none installed", async () => {
  const cookie = await newUser("notools");
  fakeProvider.state.set({ chatResponseText: "Answered without any plugin." });
  const task = await submit(cookie, "Use your tools if you have them.", { pluginTools: true });
  await withScheduler(() => waitForState(cookie, task.taskId, "completed"));
  const conversation = await conversationOf(cookie, task.conversationId);
  assert.equal(conversation.messages.at(-1).content, "Answered without any plugin.");
});

// ─── 7. disabling AI blocks new work, not access to existing tasks ────────────

test("AI-disabled submissions create no task, conversation, image or provider request", async () => {
  const cookie = await newUser("disabled-submit");
  const userId = await disableAI(cookie);

  await withScheduler(async () => {
    for (const body of [
      { prompt: "This disabled account must not start a chat." },
      { prompt: "", images: [{ name: "dot.png", mimeType: "image/png", data: PNG_BASE64 }] }
    ]) {
      assertAiDisabled(await api("/api/tasks", { method: "POST", cookie, body }));
    }
    await worker.kickTaskWorker();
  });

  assert.equal(await Task.countDocuments({ userId }), 0);
  assert.equal(await Conversation.countDocuments({ userId }), 0);
  assert.equal(await TaskImage.countDocuments({ userId }), 0);
  assert.equal(fakeProvider.state.chatRequests.length, 0);
  assert.equal(fakeProvider.state.modelsRequests, 0);
  assert.equal(fakeProvider.state.keyRequests, 0);
});

test("AI-disabled accounts cannot resume tasks but can read and cancel them", async () => {
  const cookie = await newUser("disabled-resume");
  const task = await submit(cookie, "Pause this task before it calls the model.");
  const stored = await record(task.taskId);
  await transition(stored, "planning");
  await transition(stored, "paused");
  await disableAI(cookie);
  const before = await record(task.taskId);
  const conversationBefore = await conversationOf(cookie, task.conversationId);

  await withScheduler(async () => {
    assertAiDisabled(await api(`/api/tasks/${task.taskId}/resume`, { method: "POST", cookie }));
    await worker.kickTaskWorker();
    assert.deepEqual(await record(task.taskId), before, "a denied resume must not write or requeue the task");
    assert.deepEqual(await conversationOf(cookie, task.conversationId), conversationBefore);

    const listed = await api("/api/tasks", { cookie });
    assert.equal(listed.status, 200, listed.text);
    assert.deepEqual(listed.body.tasks.map(row => row.taskId), [task.taskId]);
    assert.equal((await taskOf(cookie, task.taskId)).state, "paused");
    const replay = await api(`/api/tasks/${task.taskId}/events`, { cookie });
    assert.equal(replay.status, 200, replay.text);
    assert.equal(replay.body.state, "paused");

    const cancelled = await api(`/api/tasks/${task.taskId}/cancel`, { method: "POST", cookie });
    assert.equal(cancelled.status, 200, cancelled.text);
    assert.equal(cancelled.body.task.state, "cancelled");
    assert.equal((await taskOf(cookie, task.taskId)).state, "cancelled");
    await worker.kickTaskWorker();
  });
  assert.equal(fakeProvider.state.chatRequests.length, 0);
});

test("AI-disabled clarification answers preserve ownership and terminal checks", async () => {
  const cookie = await newUser("disabled-answer");
  const otherCookie = await newUser("disabled-other");
  fakeProvider.state.set({ toolCalls: [{ name: "ask_user", args: { question: "Which folder should I use?" } }] });
  const task = await submit(cookie, "Ask me which folder to use before continuing.");
  const parked = await withScheduler(() => waitForState(cookie, task.taskId, "waiting_for_user"));
  assert.ok(parked.pendingClarification, "the model really parked on a question");
  const answerSuffix = `/clarifications/${parked.pendingClarification.clarificationId}/answer`;
  const answerPath = `/api/tasks/${task.taskId}${answerSuffix}`;
  const userId = await disableAI(cookie);
  await disableAI(otherCookie);
  fakeProvider.state.reset();
  const before = await record(task.taskId);
  const conversationBefore = await conversationOf(cookie, task.conversationId);

  await withScheduler(async () => {
    assertAiDisabled(await api(answerPath, { method: "POST", cookie, body: { answer: "Use the project folder." } }));
    for (const [suffix, method] of [
      ["", "GET"], ["/events", "GET"], ["/cancel", "POST"], ["/resume", "POST"], [answerSuffix, "POST"]
    ]) {
      const denied = await api(`/api/tasks/${task.taskId}${suffix}`, {
        method, cookie: otherCookie, body: method === "POST" ? { answer: "Use my folder." } : undefined
      });
      assert.equal(denied.status, 404, denied.text);
      assert.equal(denied.body.code, "task_not_found");
    }
    const resume = await api(`/api/tasks/${task.taskId}/resume`, { method: "POST", cookie });
    assert.equal(resume.status, 409, resume.text);
    assert.equal(resume.body.code, "clarification_required");
    await worker.kickTaskWorker();
    assert.deepEqual(await record(task.taskId), before, "a denied answer must not close the question or requeue the task");
    assert.deepEqual(await conversationOf(cookie, task.conversationId), conversationBefore, "no answer was appended");

    const cancelled = await api(`/api/tasks/${task.taskId}/cancel`, { method: "POST", cookie });
    assert.equal(cancelled.status, 200, cancelled.text);
    assert.equal(cancelled.body.task.state, "cancelled");
    for (const path of [`/api/tasks/${task.taskId}/resume`, answerPath]) {
      const terminal = await api(path, { method: "POST", cookie, body: { answer: "Try again." } });
      assert.equal(terminal.status, 409, terminal.text);
      assert.equal(terminal.body.code, "task_terminal");
    }
    assert.equal((await record(task.taskId)).state, "cancelled");
    await worker.kickTaskWorker();
  });
  assert.equal(await Task.countDocuments({ userId }), 1);
  assert.equal(await Conversation.countDocuments({ userId }), 1);
  assert.equal(fakeProvider.state.chatRequests.length, 0, "denied answers and terminal retries never call the provider");
});

test("durable chat preserves long user content while keeping task descriptions bounded", async () => {
  const cookie = await newUser("long-input");
  const prompt = "Full attached text\n" + "x".repeat(600_000);
  fakeProvider.state.set({ chatResponseText: "Read the entire attachment." });
  const task = await submit(cookie, prompt);
  assert.equal(task.description.length, 20_000);
  assert.equal((await conversationOf(cookie, task.conversationId)).messages[0].content, prompt);
  await withScheduler(() => waitForState(cookie, task.taskId, "completed"));
  assert.equal(fakeProvider.state.chatRequests[0].body.messages.find(message => message.role === "user").content, prompt);
  assert.equal((await conversationOf(cookie, task.conversationId)).messages[0].content, prompt);
});

test("durable image requests use the chat body limit including a trailing slash", async () => {
  const cookie = await newUser("large-image");
  const image = Buffer.concat([Buffer.from(PNG_BASE64, "base64"), Buffer.alloc(600_000)]).toString("base64");
  const created = await api("/api/tasks/", {
    method: "POST", cookie,
    body: { prompt: "Read this image.", images: [{ name: "large.png", mimeType: "image/png", data: image }] }
  });
  assert.equal(created.status, 202, created.text);
  const task = created.body.task;
  submitted.push(task.taskId);
  await withScheduler(() => waitForState(cookie, task.taskId, "completed"));
  const user = fakeProvider.state.chatRequests[0].body.messages.find(message => message.role === "user");
  assert.equal(user.content.find(part => part.type === "image_url").image_url.url, `data:image/png;base64,${image}`);
});

test("stored user content permits two million characters but assistant content remains bounded", () => {
  const doc = role => new Conversation({
    userId: new mongoose.Types.ObjectId(), title: "Validation",
    messages: [{ role, content: "x".repeat(2_000_000) }]
  });
  assert.equal(doc("user").validateSync(), undefined);
  assert.ok(doc("assistant").validateSync());
  const tooLong = doc("user");
  tooLong.messages[0].content += "x";
  assert.ok(tooLong.validateSync());
});

test("overlapping turns keep their own input and cannot overwrite later conversation messages", async () => {
  const cookie = await newUser("overlap");
  fakeProvider.state.set({
    chatDelayMs: 100,
    chatResponder: body => `Answer to ${body.messages.filter(message => message.role === "user").at(-1).content}`
  });
  const first = await submit(cookie, "First independent turn.");
  const second = await submit(cookie, "Second independent turn.", { conversationId: first.conversationId });
  await withScheduler(async () => {
    await waitForState(cookie, first.taskId, "completed");
    await waitForState(cookie, second.taskId, "completed");
  });
  const prompts = fakeProvider.state.chatRequests
    .map(request => request.body.messages.filter(message => message.role === "user").map(message => message.content))
    .sort((a, b) => a.length - b.length);
  assert.deepEqual(prompts, [["First independent turn."], ["First independent turn.", "Second independent turn."]]);
  const saved = await conversationOf(cookie, first.conversationId);
  assert.deepEqual(saved.messages.map(message => message.messageId), [first.userMessageId, first.assistantMessageId, second.userMessageId, second.assistantMessageId]);
  assert.equal(saved.messages[1].content, "Answer to First independent turn.");
  assert.equal(saved.messages[3].content, "Answer to Second independent turn.");
});

test("a later submitted message survives an earlier turn's cancellation", async () => {
  const cookie = await newUser("cancel-overlap");
  fakeProvider.state.set({ chatResponseText: "Still answering.", streamInitialDelayMs: 800 });
  const first = await submit(cookie, "First turn to cancel.");
  let second;
  await withScheduler(async () => {
    await waitForState(cookie, first.taskId, "running");
    second = await submit(cookie, "Keep this later prompt.", { conversationId: first.conversationId });
    const cancelled = await api(`/api/tasks/${first.taskId}/cancel`, { method: "POST", cookie });
    assert.equal(cancelled.status, 200, cancelled.text);
    await waitForState(cookie, second.taskId, "completed");
  });
  const saved = await conversationOf(cookie, first.conversationId);
  assert.deepEqual(saved.messages.map(message => message.messageId), [first.userMessageId, first.assistantMessageId, second.userMessageId, second.assistantMessageId]);
  assert.equal(saved.messages[1].status, "interrupted");
  assert.equal(saved.messages[2].content, "Keep this later prompt.");
});

test("out-of-order completions remain beside their own prompts", async () => {
  const cookie = await newUser("out-of-order", { models: ["fake-model-mini", "fake-model-pro"] });
  fakeProvider.state.set({
    modelDelayMs: { "fake-model-mini": 800 },
    chatResponder: body => `Answer to ${body.messages.filter(message => message.role === "user").at(-1).content}`
  });
  const first = await submit(cookie, "Slow first turn.", { model: "fake-model-mini" });
  const second = await submit(cookie, "Fast second turn.", { conversationId: first.conversationId, model: "fake-model-pro" });
  await withScheduler(async () => {
    await waitForState(cookie, second.taskId, "completed");
    assert.equal((await taskOf(cookie, first.taskId)).state, "running");
    const row = (await listOf(cookie)).find(conversation => conversation.id === first.conversationId);
    assert.equal(row.task.taskId, first.taskId);
    assert.equal(row.task.state, "running");
    await waitForState(cookie, first.taskId, "completed");
  });
  const saved = await conversationOf(cookie, first.conversationId);
  assert.deepEqual(saved.messages.map(message => [message.messageId, message.content]), [
    [first.userMessageId, "Slow first turn."], [first.assistantMessageId, "Answer to Slow first turn."],
    [second.userMessageId, "Fast second turn."], [second.assistantMessageId, "Answer to Fast second turn."]
  ]);
});

test("a resumed clarification includes its own exchange but not a later turn's exchange", async () => {
  const cookie = await newUser("clarify-overlap");
  fakeProvider.state.set({ toolCalls: [{ name: "ask_user", args: { question: "First question?" } }] });
  const first = await submit(cookie, "First prompt.");
  const firstParked = await withScheduler(() => waitForState(cookie, first.taskId, "waiting_for_user"));
  fakeProvider.state.set({ toolCalls: [{ name: "ask_user", args: { question: "Second question?" } }] });
  const second = await submit(cookie, "Second prompt.", { conversationId: first.conversationId });
  const secondParked = await withScheduler(() => waitForState(cookie, second.taskId, "waiting_for_user"));
  fakeProvider.state.set({ toolCalls: null, chatResponseText: "Resolved." });
  for (const [task, answer] of [[secondParked, "Second answer."], [firstParked, "First answer."]]) {
    const response = await api(`/api/tasks/${task.taskId}/clarifications/${task.pendingClarification.clarificationId}/answer`, {
      method: "POST", cookie, body: { answer }
    });
    assert.equal(response.status, 200, response.text);
    await withScheduler(() => waitForState(cookie, task.taskId, "completed"));
  }
  const lastRequest = fakeProvider.state.chatRequests.at(-1).body.messages.filter(message => message.role !== "system");
  assert.deepEqual(lastRequest.map(message => [message.role, message.content]), [
    ["user", "First prompt."], ["assistant", "First question?"], ["user", "First answer."]
  ]);
  const firstRow = (await record(first.taskId)).clarifications[0];
  const secondRow = (await record(second.taskId)).clarifications[0];
  const saved = await conversationOf(cookie, first.conversationId);
  assert.deepEqual(saved.messages.map(message => message.messageId), [
    first.userMessageId, second.userMessageId,
    secondRow.askedMessageId, secondRow.answeredMessageId, second.assistantMessageId,
    firstRow.askedMessageId, firstRow.answeredMessageId, first.assistantMessageId
  ]);
});

test("atomic replies preserve legacy history, concurrent answers, metadata and literal content", async () => {
  const { persistConversation } = await import("./routes/chat.js");
  const userId = new mongoose.Types.ObjectId();
  const legacy = [{ role: "user", content: "Old prompt" }, { role: "assistant", content: "Old reply", feedback: "like" }];
  const prompts = Array.from({ length: 8 }, (_, index) => ({ role: "user", content: `Prompt ${index}`, messageId: `user-${index}` }));
  const conversation = await Conversation.create({ userId, title: "Keep this title", messages: [...legacy, ...prompts] });
  await Promise.all(prompts.map((prompt, index) => persistConversation(userId, String(conversation._id), [], "$literal reply", {
    messageId: `answer-${index}`, replyToMessageId: prompt.messageId, status: "completed"
  })));
  await Conversation.updateOne({ _id: conversation._id, "messages.messageId": "answer-3" }, { $set: { "messages.$.feedback": "dislike" } });
  await persistConversation(userId, String(conversation._id), [], "Replayed reply", {
    messageId: "answer-3", replyToMessageId: "user-3", status: "completed"
  });
  const saved = await Conversation.findById(conversation._id).lean();
  assert.equal(saved.title, "Keep this title");
  assert.equal(saved.messages.length, 18);
  assert.equal(saved.messages[1].feedback, "like");
  assert.deepEqual(saved.messages.slice(2).map(message => message.messageId), prompts.flatMap((prompt, index) => [prompt.messageId, `answer-${index}`]));
  assert.equal(saved.messages[9].content, "Replayed reply");
  assert.equal(saved.messages[9].feedback, "dislike");
  assert.equal(saved.messages[3].content, "$literal reply");
  await assert.rejects(persistConversation(new mongoose.Types.ObjectId(), String(conversation._id), [], "Wrong owner", {
    messageId: "intruder", replyToMessageId: "user-0"
  }), { code: "conversation_not_found" });
  await assert.rejects(persistConversation(userId, String(conversation._id), [], "Missing prompt", {
    messageId: "missing", replyToMessageId: "absent-user"
  }), { code: "conversation_not_found" });
  assert.deepEqual((await Conversation.findById(conversation._id).lean()).messages, saved.messages);
});
