/**
 * Save first, execute second (task submission persistence).
 *
 * The task system already owns execution: a durable record, a lease, a worker
 * and recovery. What these tests hold it to is the other half of the promise —
 * that the conversation and the user's own message are on disk by the time the
 * submission is answered, so the chat is in the sidebar before any model runs
 * and survives every way the run can fail to start.
 *
 * The style is the one the other task suites use: a real HTTP server on a
 * loopback port over `mongodb-memory-server`, real sessions, the real routes and
 * the real worker, with the deterministic stand-in provider from
 * `testUtils/fakeProvider.js`. Nothing here talks to a live provider.
 *
 * The worker is disabled for the whole file and started only by the tests that
 * mean to run one. That is the point of most of these cases: a submission has to
 * be durable while nothing is draining the queue at all.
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
process.env.MONGODB_URI = mongod.getUri("vupsrouter_task_submit_persistence_test");

const { startFakeProvider, FAKE_API_KEY } = await import("./testUtils/fakeProvider.js");
const fakeProvider = await startFakeProvider();

const { default: app } = await import("./index.js");
const { default: mongoose } = await import("mongoose");
const connectToDatabase = (await import("./db.js")).default;
const { default: Task } = await import("./task.js");
const { default: Conversation } = await import("./conversation.js");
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
  return { status: response.status, body: json, headers: response.headers };
}

function sessionCookie(response) {
  const set = response.headers?.getSetCookie?.() || [];
  const session = set.find(value => value.startsWith("vr_session="));
  return session ? session.split(";")[0] : null;
}

async function newUser(prefix = "submit") {
  fakeProvider.state.reset();
  const signup = await api("/api/auth/signup", {
    method: "POST",
    body: { name: "Submit Tester", email: uniqueEmail(prefix), password: "correct-horse-battery", acceptTerms: true }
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
      model: "fake-model-mini"
    }
  });
  assert.equal(configured.status, 200, JSON.stringify(configured.body));
  fakeProvider.state.reset();
  return cookie;
}

async function submit(cookie, prompt, extra = {}, options = {}) {
  const created = await api("/api/tasks", {
    method: "POST",
    cookie,
    body: { prompt, ...extra },
    ...(options.headers ? { headers: options.headers } : {})
  });
  assert.equal(created.status, 202, JSON.stringify(created.body));
  submitted.push(created.body.task.taskId);
  return created.body.task;
}

// Most of these cases deliberately leave their task queued: that is the point of
// a save-first test. The queue is shared, so a leftover would be claimed by a
// later case's worker and change what that case is measuring.
const submitted = [];
afterEach(async () => {
  const ids = submitted.splice(0, submitted.length);
  for (const taskId of ids) await Task.deleteOne({ taskId });
});

async function taskOf(cookie, taskId) {
  const found = await api(`/api/tasks/${taskId}`, { cookie });
  assert.equal(found.status, 200, JSON.stringify(found.body));
  return found.body.task;
}

async function waitForState(cookie, taskId, wanted, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  const allowed = Array.isArray(wanted) ? wanted : [wanted];
  let last = null;
  while (Date.now() < deadline) {
    last = await taskOf(cookie, taskId);
    if (allowed.includes(last.state)) return last;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error(`task ${taskId} never reached ${JSON.stringify(allowed)}; last ${last?.state}`);
}

const listOf = async cookie => (await api("/api/conversations", { cookie })).body.conversations || [];
const conversationOf = async (cookie, id) => (await api(`/api/conversations/${id}`, { cookie })).body.conversation;
const record = async taskId => {
  const found = await Task.findOne({ taskId }).lean();
  assert.ok(found, `no record for ${taskId}`);
  return found;
};
const uid = () => String(new mongoose.Types.ObjectId());

// ─── 1. the conversation exists before anything executes ─────────────────────

test("a submitted prompt is a saved conversation while no worker is running at all", async () => {
  const cookie = await newUser("durable");
  const prompt = "Save this before you think about it.";

  const task = await submit(cookie, prompt);

  // Nothing has drained the queue: the record is still queued and no model has
  // been asked. The chat must already be readable.
  const stored = await record(task.taskId);
  assert.equal(stored.state, "queued");
  assert.equal(fakeProvider.state.chatRequests.length, 0, "no model was asked before the message was saved");

  assert.ok(task.conversationId, "the submission answers with the conversation it saved");
  const listed = await listOf(cookie);
  const row = listed.find(item => item.id === String(task.conversationId));
  assert.ok(row, `the new chat is in the sidebar immediately: ${JSON.stringify(listed)}`);
  assert.ok(row.title.includes("Save this before"), "the sidebar row is named after the prompt");

  const conversation = await conversationOf(cookie, task.conversationId);
  assert.deepEqual(
    conversation.messages.map(message => [message.role, message.content]),
    [["user", prompt]],
    "the user's message is stored, and nothing else has been invented"
  );
});

test("a chat created with the prompt as its handoff stores that prompt once", async () => {
  // The send path creates the chat first, naming the prompt as its handoff, and
  // then submits the same prompt as a task. The handoff row already is the
  // user's message: the task must own it, not add a second copy beside it.
  const cookie = await newUser("handoff");
  const prompt = "The composer opened this chat and then sent these very words.";
  const created = await api("/api/conversations", {
    method: "POST",
    cookie,
    body: { handoff: prompt, title: "Same words" }
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const conversationId = created.body.conversation.id;

  const task = await submit(cookie, prompt, { conversationId });
  const stored = await record(task.taskId);
  const conversation = await conversationOf(cookie, conversationId);
  assert.deepEqual(
    conversation.messages.map(message => [message.role, message.content]),
    [["user", prompt]],
    "the handoff row is the submitted message, not a duplicate beside it"
  );
  assert.equal(
    conversation.messages[0].messageId,
    stored.request.userMessageId,
    "the adopted row is the one the task owns, so recovery rewrites it rather than appending"
  );

  // The worker reads the conversation it inherits and must find the prompt
  // already written; a completed run leaves one user row and one answer.
  await withScheduler(() => waitForState(cookie, task.taskId, "completed"));
  const finished = await conversationOf(cookie, conversationId);
  assert.deepEqual(
    finished.messages.map(message => message.role),
    ["user", "assistant"],
    "the run answered the adopted message without writing it a second time"
  );
});

test("the same prompt sent twice in one chat is still two messages", async () => {
  // Adoption only ever claims an unkeyed trailing row. Once the first send owns
  // its row, an identical prompt is a new message rather than a fold of the old.
  const cookie = await newUser("repeat");
  const prompt = "Deliberately repeated words.";
  const first = await submit(cookie, prompt);
  await submit(cookie, prompt, { conversationId: first.conversationId });
  const conversation = await conversationOf(cookie, first.conversationId);
  assert.equal(
    conversation.messages.filter(message => message.role === "user" && message.content === prompt).length,
    2,
    "an intentional repeat is stored twice"
  );
});

test("a retry naming its original user message reuses that row instead of storing the prompt again", async () => {
  const cookie = await newUser("retryrow");
  const prompt = "The turn this retry repeats.";
  const first = await submit(cookie, prompt);
  const original = await record(first.taskId);
  const retry = await submit(cookie, prompt, {
    conversationId: first.conversationId,
    retryUserMessageId: original.request.userMessageId
  });
  const conversation = await conversationOf(cookie, first.conversationId);
  assert.equal(
    conversation.messages.filter(message => message.role === "user" && message.content === prompt).length,
    1,
    "the retry did not store the prompt a second time"
  );
  const retried = await record(retry.taskId);
  assert.equal(
    retried.request.userMessageId,
    original.request.userMessageId,
    "the retried run reads the original prompt row and the context before it"
  );
  assert.notEqual(
    retried.request.assistantMessageId,
    original.request.assistantMessageId,
    "the retried run writes its own answer row"
  );
  assert.equal(String(retry.conversationId), String(first.conversationId), "the retry stays in the chat it repeats");
});

test("a completed retry lands after the failed attempt, so a reload reads prompt, failure, answer", async () => {
  const cookie = await newUser("retryorder");
  const prompt = "This turn fails once, then answers.";
  fakeProvider.state.set({ chatStatus: 400, chatStatusText: "bad request" });
  let failed;
  let retried;
  try {
    const first = await submit(cookie, prompt);
    failed = await withScheduler(() => waitForState(cookie, first.taskId, "failed"));
    const original = await record(failed.taskId);
    fakeProvider.state.reset();
    fakeProvider.state.set({ chatResponseText: "The retried answer." });
    const retry = await submit(cookie, prompt, {
      conversationId: failed.conversationId,
      retryUserMessageId: original.request.userMessageId
    });
    retried = await withScheduler(() => waitForState(cookie, retry.taskId, "completed"));
  } finally {
    fakeProvider.state.reset();
  }
  assert.equal((await record(retried.taskId)).request.retry, true, "the record knows this run repeated a turn");
  assert.equal((await record(failed.taskId)).request.retry, false, "the first attempt is not a retry");
  const conversation = await conversationOf(cookie, failed.conversationId);
  assert.deepEqual(
    conversation.messages.map(message => [message.role, message.status || "ok"]),
    [["user", "ok"], ["assistant", "failed"], ["assistant", "ok"]],
    "the failed attempt stays above the answer that replaced it"
  );
  assert.equal(conversation.messages[0].content, prompt);
  assert.equal(conversation.messages[2].content, "The retried answer.");
});

test("a retry id this chat does not own is ignored, so the prompt is still stored", async () => {
  const cookie = await newUser("retryforeign");
  const first = await submit(cookie, "Some other chat owns this prompt.");
  const prompt = "A fresh prompt in a second chat.";
  const second = await submit(cookie, prompt);
  const foreign = await record(first.taskId);
  const retry = await submit(cookie, prompt, {
    conversationId: second.conversationId,
    retryUserMessageId: foreign.request.userMessageId
  });
  const conversation = await conversationOf(cookie, second.conversationId);
  assert.equal(
    conversation.messages.filter(message => message.role === "user" && message.content === prompt).length,
    2,
    "an unowned id changes nothing: the repeated send is still a new message"
  );
  const retried = await record(retry.taskId);
  assert.notEqual(retried.request.userMessageId, foreign.request.userMessageId, "another chat's row is not adopted");
});

test("a submission into an existing chat appends to that chat instead of starting another", async () => {
  const cookie = await newUser("existing");
  const first = await submit(cookie, "The first thing I asked.");
  const second = await submit(cookie, "The second thing I asked.", { conversationId: first.conversationId });

  assert.equal(String(second.conversationId), String(first.conversationId), "the same chat is reused");
  const conversation = await conversationOf(cookie, first.conversationId);
  assert.deepEqual(
    conversation.messages.map(message => message.content),
    ["The first thing I asked.", "The second thing I asked."],
    "both prompts are in one conversation, in order"
  );
  assert.equal((await listOf(cookie)).length, 1, "a second submission is not a second chat");
});

test("the saved message carries the id the task will write its answer against", async () => {
  const cookie = await newUser("ids");
  const task = await submit(cookie, "Keep my message id stable.");
  const stored = await record(task.taskId);
  const conversation = await conversationOf(cookie, task.conversationId);

  assert.ok(stored.request.userMessageId, "the task owns a user message id");
  assert.ok(stored.request.assistantMessageId, "the task owns an assistant message id");
  assert.equal(
    conversation.messages[0].messageId,
    stored.request.userMessageId,
    "the stored message is the one the task owns, so a recovery rewrites it instead of adding another"
  );
});

// ─── 2. a run that cannot start must not take the prompt with it ─────────────

test("a task whose model selection cannot be resolved still keeps the prompt", async () => {
  const cookie = await newUser("noconfig");
  const prompt = "My configuration was removed before this ran.";

  // A saved configuration that no longer exists: the worker cannot resolve a
  // provider, so the task fails before it ever reaches a model.
  const task = await submit(cookie, prompt, { configId: "cfg_removed_before_the_run" });
  assert.ok(task.conversationId, "the chat was saved even though the run is doomed");

  const failed = await withScheduler(() => waitForState(cookie, task.taskId, "failed"));
  assert.equal(failed.error?.code, "config_not_found", "a removed configuration is a named, recoverable error");

  const conversation = await conversationOf(cookie, task.conversationId);
  assert.equal(conversation.messages[0].role, "user");
  assert.equal(conversation.messages[0].content, prompt, "a failed run never erases what the user asked");
  const listed = await listOf(cookie);
  assert.ok(listed.some(item => item.id === String(task.conversationId)), "the chat is still in the sidebar");
});

test("two chats using the same model keep their exact saved provider configurations", async () => {
  const cookie = await newUser("provider-identity");
  const listed = await api("/api/settings/providers", { cookie });
  assert.equal(listed.status, 200, listed.text);
  const first = listed.body.providers[0];
  assert.ok(first?.configId, "the first saved configuration has a stable configId");

  const created = await api("/api/settings/providers", {
    method: "POST",
    cookie,
    body: {
      provider: "Second provider",
      providerId: "provider-b",
      baseUrl: fakeProvider.baseUrl,
      apiKey: "sk-provider-b-key",
      model: "fake-model-mini",
      models: ["fake-model-mini"],
      defaultModel: "fake-model-mini"
    }
  });
  assert.equal(created.status, 201, created.text);
  const second = created.body.config;
  assert.ok(second?.configId, "the second saved configuration has a stable configId");

  fakeProvider.state.set({
    acceptedKeys: [FAKE_API_KEY, "sk-provider-b-key"],
    chatDelayMs: 150,
    chatResponseText: "The exact saved provider answered."
  });

  const firstTask = await submit(cookie, "First chat keeps its own provider.", {
    model: "fake-model-mini",
    configId: first.configId,
    providerId: first.providerId
  });
  let secondTask = null;

  // Switch chats and submit the second message while the first run is in
  // flight. The first task must keep the configuration it was submitted with.
  const [firstFinished, secondFinished] = await withScheduler(async () => {
    await waitForState(cookie, firstTask.taskId, "running");
    secondTask = await submit(cookie, "Second chat keeps its own provider.", {
      model: "fake-model-mini",
      configId: second.configId,
      providerId: second.providerId
    });
    return Promise.all([
      waitForState(cookie, firstTask.taskId, "completed"),
      waitForState(cookie, secondTask.taskId, "completed")
    ]);
  });
  assert.equal(firstFinished.error?.code || "", "", JSON.stringify(firstFinished.error));
  assert.equal(secondFinished.error?.code || "", "", JSON.stringify(secondFinished.error));

  const firstStored = await record(firstTask.taskId);
  const secondStored = await record(secondTask.taskId);
  assert.equal(firstStored.request.configId, first.configId);
  assert.equal(secondStored.request.configId, second.configId);

  const usedKeys = fakeProvider.state.chatRequests.map(request => request.key).sort();
  assert.deepEqual(usedKeys, [FAKE_API_KEY, "sk-provider-b-key"].sort(), "each task used its own key");
});

test("a task that fails at the provider keeps the prompt and records the failure beside it", async () => {
  const cookie = await newUser("upstream");
  fakeProvider.state.set({ chatStatus: 503, chatStatusText: "upstream unavailable" });
  const prompt = "The upstream was down when this ran.";
  try {
    const task = await submit(cookie, prompt);
    await withScheduler(() => waitForState(cookie, task.taskId, "failed"));
    const conversation = await conversationOf(cookie, task.conversationId);
    assert.equal(conversation.messages[0].content, prompt);
    const assistant = conversation.messages.find(message => message.role === "assistant");
    assert.ok(assistant, "the failed turn is readable rather than a blank gap");
    assert.equal(assistant.status, "failed");
  } finally {
    fakeProvider.state.reset();
  }
});

// ─── 3. ownership is decided at submission, not discovered by the worker ─────

test("a submission naming another account's conversation is refused, not silently re-homed", async () => {
  const owner = await newUser("owner");
  const intruder = await newUser("intruder");
  const owned = await submit(owner, "This chat belongs to its owner.");

  const refused = await api("/api/tasks", {
    method: "POST",
    cookie: intruder,
    body: { prompt: "Let me write into someone else's chat.", conversationId: owned.conversationId }
  });
  assert.equal(refused.status, 404, `another account's chat is absent, not writable: ${JSON.stringify(refused.body)}`);

  assert.equal(
    await Task.countDocuments({ conversationId: String(owned.conversationId) }),
    1,
    "the refused submission created no task against the other account's chat"
  );
  const conversation = await conversationOf(owner, owned.conversationId);
  assert.deepEqual(
    conversation.messages.map(message => message.content),
    ["This chat belongs to its owner."],
    "the owner's chat is untouched"
  );
});

// ─── 4. a retried submission is the same task ────────────────────────────────

test("a retry carrying the same idempotency key is the same task and one stored message", async () => {
  const cookie = await newUser("retry");
  const prompt = "The connection dropped while this was being sent.";
  const key = `submit-${uid()}`;

  const first = await submit(cookie, prompt, {}, { headers: { "Idempotency-Key": key } });
  const second = await submit(cookie, prompt, {}, { headers: { "Idempotency-Key": key } });

  assert.equal(second.taskId, first.taskId, "a keyed retry returns the task the first attempt created");
  assert.equal(String(second.conversationId), String(first.conversationId), "and the same conversation");

  const stored = await record(first.taskId);
  assert.equal(
    await Task.countDocuments({ userId: stored.userId }),
    1,
    "the retry created no second task for this account"
  );
  assert.equal(
    await Conversation.countDocuments({ userId: stored.userId }),
    1,
    "the retry created no second conversation for this account"
  );

  const conversation = await conversationOf(cookie, first.conversationId);
  assert.equal(
    conversation.messages.filter(message => message.content === prompt).length,
    1,
    "the retried submission did not store the prompt twice"
  );
});

test("two submissions without a key are still two tasks", async () => {
  const cookie = await newUser("unkeyed");
  const prompt = "Deliberately asked twice.";
  const first = await submit(cookie, prompt);
  const second = await submit(cookie, prompt);
  assert.notEqual(second.taskId, first.taskId, "dedup is opt-in: an unkeyed submission is a new task");
});

test("a keyed submission runs once and answers once", async () => {
  const cookie = await newUser("keyedrun");
  fakeProvider.state.set({ chatDelayMs: 200, chatResponseText: "Answered exactly once." });
  const prompt = "Run this one time only.";
  const key = `submit-${uid()}`;

  const first = await submit(cookie, prompt, {}, { headers: { "Idempotency-Key": key } });
  await submit(cookie, prompt, {}, { headers: { "Idempotency-Key": key } });

  await withScheduler(() => waitForState(cookie, first.taskId, "completed"));

  const asks = fakeProvider.state.chatRequests.filter(
    entry => JSON.stringify(entry.body?.messages || []).includes(prompt)
  ).length;
  assert.equal(asks, 1, "a keyed retry never asks the model a second time");
  const conversation = await conversationOf(cookie, first.conversationId);
  assert.equal(
    conversation.messages.filter(message => message.role === "assistant").length,
    1,
    "one answer is stored"
  );
});

// ─── 5. the sidebar can read real task status per conversation ───────────────

test("the conversation list carries the live task state of each chat", async () => {
  const cookie = await newUser("sidebar");
  const running = await submit(cookie, "Still thinking about this one.");
  const other = await submit(cookie, "A second chat of mine.");

  const listed = await listOf(cookie);
  const runningRow = listed.find(item => item.id === String(running.conversationId));
  const otherRow = listed.find(item => item.id === String(other.conversationId));
  assert.ok(runningRow && otherRow, "both chats are listed");
  assert.equal(runningRow.task?.taskId, running.taskId, "the row names the task that belongs to it");
  assert.equal(runningRow.task?.state, "queued", "the state is the persisted one, not a guess");
  assert.equal(otherRow.task?.taskId, other.taskId, "each row carries its own task, not a shared one");

  await withScheduler(async () => {
    await waitForState(cookie, running.taskId, "completed");
    await waitForState(cookie, other.taskId, "completed");
  });

  const after = await listOf(cookie);
  const settled = after.find(item => item.id === String(running.conversationId));
  assert.equal(settled.task?.state, "completed", "a finished chat no longer reads as running");
});

test("a chat with no task carries no task state", async () => {
  const cookie = await newUser("plain");
  const created = await api("/api/conversations", {
    method: "POST",
    cookie,
    body: { handoff: "A continued chat with no task behind it.", title: "Continued" }
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const listed = await listOf(cookie);
  const row = listed.find(item => item.id === created.body.conversation.id);
  assert.ok(row, "the plain chat is listed");
  assert.equal(row.task ?? null, null, "nothing is invented for a chat that has no task");
});

test("another account's chat never carries this account's task state", async () => {
  const owner = await newUser("statusowner");
  const other = await newUser("statusother");
  const owned = await submit(owner, "Private work in progress.");
  const listed = await listOf(other);
  assert.equal(listed.length, 0, "the other account sees no chats at all");
  const stolen = await api(`/api/conversations/${owned.conversationId}`, { cookie: other });
  assert.equal(stolen.status, 404);
});

// ─── 6. a recovered run rewrites its own turn ────────────────────────────────

test("a worker restart resumes the saved chat without duplicating the prompt", async () => {
  const cookie = await newUser("recover");
  // Long enough that the provider call is still open when the worker stops.
  // A short delay lets the answer land first, and then the run finishes on its
  // own and there is no interruption to recover from.
  fakeProvider.state.set({ chatDelayMs: 2500, chatResponseText: "Resumed and answered." });
  const prompt = "Survive a restart, please.";
  const task = await submit(cookie, prompt);

  await withScheduler(async () => {
    await waitForState(cookie, task.taskId, ["running", "planning"]);
  });
  // The worker stopped mid-run: the record is open with a lapsed lease.
  const interrupted = await record(task.taskId);
  assert.equal(interrupted.state === "completed", false, "the run really was interrupted");
  assert.equal(interrupted.lease?.owner || "", "", "the stopped worker released its claim");
  assert.ok(
    interrupted.lease?.expiresAt && new Date(interrupted.lease.expiresAt).getTime() < Date.now(),
    "the released lease is lapsed, so reconciliation can see it"
  );

  // Reconciliation is named here rather than left to whichever tick happens to
  // run first: under a loaded machine the claim pass and the recovery pass can
  // interleave with the stopped run's own unwind, and a test that waits for the
  // right tick is measuring the scheduler, not the recovery.
  const recovered = await worker.reconcileInterruptedTasks();
  assert.ok(
    recovered.some(entry => entry.taskId === task.taskId),
    `the lapsed record is recognised as interrupted: ${JSON.stringify(recovered)}`
  );

  await withScheduler(() => waitForState(cookie, task.taskId, "completed"));

  const conversation = await conversationOf(cookie, task.conversationId);
  assert.equal(
    conversation.messages.filter(message => message.role === "user" && message.content === prompt).length,
    1,
    "the prompt is stored once across the interruption"
  );
  assert.equal(
    conversation.messages.filter(message => message.role === "assistant").length,
    1,
    "one answer, written by the run that finished"
  );
  const stored = await record(task.taskId);
  assert.ok((stored.recovery?.restarts || 0) >= 1, "the record says it was recovered");
  assert.equal(
    await Conversation.countDocuments({ userId: stored.userId }),
    1,
    "recovery did not create a second conversation"
  );
});