import assert from "node:assert/strict";
import { after, test } from "node:test";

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

const { MongoMemoryServer } = await import("mongodb-memory-server");
const mongod = await MongoMemoryServer.create();
process.env.MONGODB_URI = mongod.getUri("vupsrouter_desktop_concurrency_test");

const { startFakeProvider, FAKE_API_KEY } = await import("./testUtils/fakeProvider.js");
const fakeProvider = await startFakeProvider();

const { default: app } = await import("./index.js");
const { default: mongoose } = await import("mongoose");
const { default: TaskRun } = await import("./taskRun.js");

const server = app.listen(0, "127.0.0.1");
await new Promise(resolve => server.once("listening", resolve));
const baseURL = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  await new Promise((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
  await fakeProvider.close();
  await mongoose.disconnect();
  await mongod.stop();
});

let counter = 0;
function runId(label) {
  counter += 1;
  return `concurrent_${label}_${Date.now()}_${counter}`;
}

async function api(path, { method = "GET", body, cookie, signal } = {}) {
  const response = await fetch(`${baseURL}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(cookie ? { Cookie: cookie } : {})
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    ...(signal ? { signal } : {})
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
  const session = response.headers.getSetCookie().find(value => value.startsWith("vr_session="));
  return session ? session.split(";")[0] : null;
}

async function newUser() {
  counter += 1;
  const signup = await api("/api/auth/signup", {
    method: "POST",
    body: {
      name: "Concurrency Tester",
      email: `concurrent${Date.now()}-${counter}@example.com`,
      password: "correct-horse-battery",
      acceptTerms: true
    }
  });
  assert.equal(signup.status, 201);
  const cookie = sessionCookie(signup);
  const configured = await api("/api/settings/provider", {
    method: "PUT",
    cookie,
    body: {
      provider: "Fake OpenAI-compatible",
      baseUrl: fakeProvider.baseUrl,
      apiKey: FAKE_API_KEY,
      model: SLOW_MODEL
    }
  });
  assert.equal(configured.status, 200);
  fakeProvider.state.reset();
  return cookie;
}

/**
 * A second saved configuration on the same account. Two tasks of one person
 * reach the same fake provider through different model ids, which is what lets
 * a test hold one of them open while the other answers — the isolation being
 * proved is the server's, not the provider's.
 */
const SLOW_MODEL = "fake-model-mini";
const FAST_MODEL = "fake-model-pro";
const SECOND_CONFIG = "second-concurrent-fake";

async function secondConfig(cookie) {
  const saved = await api(`/api/settings/providers/${SECOND_CONFIG}`, {
    method: "PUT",
    cookie,
    body: {
      provider: "Second Fake",
      providerId: SECOND_CONFIG,
      providerType: "openai_compatible",
      baseUrl: fakeProvider.baseUrl,
      apiKey: FAKE_API_KEY,
      model: FAST_MODEL
    }
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
}

const ALPHA = "C:\\Projects\\alpha-app";
const BETA = "C:\\Projects\\beta-app";
const SHARED_TARGET = "C:\\work\\shared\\App.jsx";
const TEXT_A = "Alpha task: build the app file.";
const TEXT_B = "Beta task: build the app file.";

function replayMessage(step) {
  const messages = [
    {
      role: "assistant",
      content: null,
      tool_calls: step.calls.map((call, index) => ({
        id: call.id || `fake_call_${index}`,
        type: "function",
        function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) }
      }))
    }
  ];
  for (const result of step.results ?? []) {
    messages.push({ role: "tool", tool_call_id: result.callId, content: JSON.stringify(result.payload) });
  }
  return messages;
}

/**
 * One round, sent exactly the way the Windows app sends it. `fast` picks the
 * second configuration, so the two rounds of one account can be held open and
 * answered in the order the test needs.
 */
function round({
  run,
  cookie,
  workspacePath,
  userText,
  assistantMessageId,
  conversationId,
  fast = false,
  steps = [],
  calls = null,
  signal,
  ...provider
}) {
  fakeProvider.state.set({ toolCalls: calls, ...provider });
  const messages = [{ role: "user", content: userText }];
  for (const step of steps) messages.push(...replayMessage(step));
  return api("/api/chat/desktop-tools", {
    method: "POST",
    cookie,
    ...(signal ? { signal } : {}),
    body: {
      runId: run,
      messages,
      ...(workspacePath ? { workspacePath } : {}),
      ...(assistantMessageId ? { assistantMessageId } : {}),
      ...(conversationId ? { conversationId } : {}),
      ...(fast ? { model: FAST_MODEL, configId: SECOND_CONFIG } : { model: SLOW_MODEL })
    }
  });
}

function rows(response) {
  return Array.isArray(response?.events) ? response.events : [];
}

/**
 * Everything a log says, as one plain string. Windows paths survive JSON
 * escaping only as doubled separators, so the fields are read directly instead:
 * a folder name that appears here appeared in that run's own lines.
 */
function saidOf(events) {
  return events.map(row => [row.message, row.path, row.tool, row.code, row.key].filter(Boolean).join(" ")).join("\n");
}

function approvalRowsOf(events) {
  return (Array.isArray(events) ? events : []).filter(event => event.phase === "approval");
}

function approve({ cookie, run, requestId, state, tool, path }) {
  return api("/api/chat/desktop-tools/approvals", {
    method: "POST",
    cookie,
    body: {
      runId: run,
      requestId,
      state,
      ...(tool ? { tool } : {}),
      ...(path ? { path } : {})
    }
  });
}

async function storedDoc(run) {
  const doc = await TaskRun.findOne({ runId: run }).lean();
  assert.ok(doc, `the run ${run} must still hold its own state`);
  return doc;
}

// A client abort does not wait for the server's cleanup, and the lock is now
// released only once the interrupted state is durable. Reading straight after
// the abort can therefore still see the run held, which is correct. This waits
// for the release rather than assuming it already landed.
async function releasedDoc(run, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const doc = await TaskRun.findOne({ runId: run }).lean();
    if (doc && doc.busy === false) return doc;
    if (Date.now() > deadline) assert.fail(`the run ${run} never released its lock after the stop`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

async function waitForProviderRequest(count, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (fakeProvider.state.chatRequests.length < count) {
    if (Date.now() >= deadline) assert.fail(`the provider never saw request ${count}`);
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

async function waitForRunEvent(run, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const doc = await TaskRun.findOne({ runId: run }).lean();
    if (doc?.events?.length > 0) return doc;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail(`the run ${run} never recorded its first event`);
}

const CALL = { id: "call_1", name: "write_file", args: { path: SHARED_TARGET } };

test("two tasks in flight at once keep their own lines when the second one answers first", async () => {
  const cookie = await newUser();
  await secondConfig(cookie);
  const slowRun = runId("slow");
  const fastRun = runId("fast");

  fakeProvider.state.set({ modelDelayMs: { [SLOW_MODEL]: 450 } });
  const requestsBefore = fakeProvider.state.chatRequests.length;

  const slow = round({ run: slowRun, cookie, workspacePath: ALPHA, userText: TEXT_A, calls: [CALL] });
  await waitForProviderRequest(requestsBefore + 1);
  const fast = round({ run: fastRun, cookie, workspacePath: BETA, userText: TEXT_B, fast: true, calls: [CALL] });

  const winner = await Promise.race([slow.then(() => "slow"), fast.then(() => "fast")]);
  assert.equal(winner, "fast", "the task started second answered first, so the two really were running together");

  const fastResult = await fast;
  const slowResult = await slow;
  assert.equal(fastResult.status, 200, JSON.stringify(fastResult.body));
  assert.equal(slowResult.status, 200, JSON.stringify(slowResult.body));
  assert.equal(
    fakeProvider.state.chatMaxInFlight,
    2,
    "the provider saw one account with two open model requests, not two tasks taken one after the other"
  );
  assert.equal(fakeProvider.state.chatRequests.length - requestsBefore, 2, "each task asked the model once");

  const fastRows = rows(fastResult.body);
  const slowRows = rows(slowResult.body);
  assert.ok(fastRows.length >= 3 && slowRows.length >= 3, JSON.stringify([fastRows, slowRows]));
  assert.equal(fastRows[0].phase, "task");
  assert.equal(slowRows[0].phase, "task");
  assert.equal(fastRows[0].path, BETA, "the second task's own folder opens its own log");
  assert.equal(slowRows[0].path, ALPHA);
  assert.equal(fastRows[0].seq, 1, "each task numbers its rows from one, whatever the other did");
  assert.equal(slowRows[0].seq, 1);
  assert.ok(!saidOf(fastRows).includes(ALPHA), `the fast log quoted the other task's folder:\n${saidOf(fastRows)}`);
  assert.ok(!saidOf(slowRows).includes(BETA), `the slow log quoted the other task's folder:\n${saidOf(slowRows)}`);

  const [slowDoc, fastDoc] = await Promise.all([storedDoc(slowRun), storedDoc(fastRun)]);
  assert.equal(slowDoc.workspacePath, ALPHA);
  assert.equal(fastDoc.workspacePath, BETA);
  assert.equal(slowDoc.steps, 1, "one round per task, and neither spent the other's budget");
  assert.equal(fastDoc.steps, 1);
  assert.equal(slowDoc.busy, false);
  assert.equal(fastDoc.busy, false);
  assert.equal(saidOf(slowDoc.events).includes(BETA), false);
  assert.equal(saidOf(fastDoc.events).includes(ALPHA), false);
});

test("a result reported to one task settles only that task's copy of the same call id", async () => {
  // Both tasks were handed a call with the id "call_1" for the same path, the
  // way two rounds of the same conversation can be. Pairing an outcome to a call
  // is run-scoped work: matching by id alone would answer a task that never ran
  // anything and leave the one that did running forever.
  const cookie = await newUser();
  await secondConfig(cookie);
  const aRun = runId("pair-a");
  const bRun = runId("pair-b");
  const NEXT = { id: "call_2", name: "read_file", args: { path: "C:\\work\\shared\\index.html" } };

  await round({ run: aRun, cookie, workspacePath: ALPHA, userText: TEXT_A, calls: [CALL] });
  await round({ run: bRun, cookie, workspacePath: BETA, userText: TEXT_B, fast: true, calls: [CALL] });

  const bNext = await round({
    run: bRun,
    cookie,
    workspacePath: BETA,
    userText: TEXT_B,
    fast: true,
    steps: [{ calls: [CALL], results: [{ callId: "call_1", payload: { ok: true, data: { path: SHARED_TARGET, bytes: 12 } } }] }],
    calls: [NEXT]
  });
  assert.equal(bNext.status, 200, JSON.stringify(bNext.body));
  const settledInB = rows(bNext.body).filter(row => row.callId === "call_1");
  assert.equal(settledInB.length, 1);
  assert.equal(settledInB[0].status, "completed");

  const aPoll = await api(`/api/chat/desktop-tools/events?runId=${aRun}`, { cookie });
  assert.equal(aPoll.status, 200);
  const aCallRows = aPoll.body.events.filter(row => row.callId === "call_1");
  assert.equal(aCallRows.length, 1, "task A still holds exactly its own open call");
  assert.equal(aCallRows[0].status, "running", "B finishing the same call id did not finish A's");

  // A's own report is a denial for the same id — the only thing that can close
  // A's row, and the one fact that must not reach B's.
  const aNext = await round({
    run: aRun,
    cookie,
    workspacePath: ALPHA,
    userText: TEXT_A,
    steps: [{ calls: [CALL], results: [{ callId: "call_1", payload: { ok: false, error: { code: "denied_by_user", message: "declined" } } }] }],
    calls: [NEXT]
  });
  assert.equal(aNext.status, 200, JSON.stringify(aNext.body));
  const settledInA = rows(aNext.body).filter(row => row.callId === "call_1");
  assert.equal(settledInA.length, 1);
  assert.equal(settledInA[0].status, "failed", "A's own report is what closed A's row");

  const bPoll = await api(`/api/chat/desktop-tools/events?runId=${bRun}`, { cookie });
  assert.equal(bPoll.status, 200, "A's later round did not end B's task");
  const bStill = bPoll.body.events.filter(row => row.callId === "call_1");
  assert.equal(bStill.length, 1, "and it did not reopen or duplicate B's line");
  assert.equal(bStill[0].status, "completed");
  assert.equal(saidOf(bPoll.body.events).includes("denied_by_user"), false, "A's denial is not in B's log");
  const aDoc = await api(`/api/chat/desktop-tools/events?runId=${aRun}`, { cookie });
  assert.equal(saidOf(aDoc.body.events).includes(BETA), false);
});

test("two conversations each replay their own task and share nothing", async () => {
  const cookie = await newUser();
  await secondConfig(cookie);
  const aRun = runId("conv-a");
  const bRun = runId("conv-b");
  const aMessage = String(new mongoose.Types.ObjectId());
  const bMessage = String(new mongoose.Types.ObjectId());

  const [aOpen, bOpen] = await Promise.all([
    round({ run: aRun, cookie, workspacePath: ALPHA, userText: TEXT_A, assistantMessageId: aMessage, calls: [CALL] }),
    round({
      run: bRun,
      cookie,
      workspacePath: BETA,
      userText: TEXT_B,
      assistantMessageId: bMessage,
      fast: true,
      modelDelayMs: { [FAST_MODEL]: 0 },
      calls: [CALL]
    })
  ]);
  assert.equal(aOpen.status, 200, JSON.stringify(aOpen.body));
  assert.equal(bOpen.status, 200, JSON.stringify(bOpen.body));

  const [aDone, bDone] = await Promise.all([
    round({
      run: aRun,
      cookie,
      workspacePath: ALPHA,
      userText: TEXT_A,
      assistantMessageId: aMessage,
      steps: [{ calls: [CALL], results: [{ callId: "call_1", payload: { ok: true, data: { path: SHARED_TARGET } } }] }],
      calls: null,
      modelDelayMs: { [SLOW_MODEL]: 300 }
    }),
    round({
      run: bRun,
      cookie,
      workspacePath: BETA,
      userText: TEXT_B,
      assistantMessageId: bMessage,
      fast: true,
      steps: [{ calls: [CALL], results: [{ callId: "call_1", payload: { ok: true, data: { path: SHARED_TARGET } } }] }],
      calls: null,
      modelDelayMs: { [SLOW_MODEL]: 300 }
    })
  ]);
  assert.equal(aDone.body.type, "final", JSON.stringify(aDone.body));
  assert.equal(bDone.body.type, "final", JSON.stringify(bDone.body));
  const conversationA = aDone.body.conversationId;
  const conversationB = bDone.body.conversationId;
  assert.ok(conversationA && conversationB);
  assert.notEqual(conversationA, conversationB, "two tasks in flight became two conversations, not one merged one");

  const [loadedA, loadedB] = await Promise.all([
    api(`/api/conversations/${conversationA}`, { cookie }),
    api(`/api/conversations/${conversationB}`, { cookie })
  ]);
  const progressOf = loaded =>
    loaded.body.conversation.messages.filter(message => message.role === "assistant").at(-1).progress;
  const progressA = progressOf(loadedA);
  const progressB = progressOf(loadedB);

  assert.deepEqual(
    progressA.map(row => row.phase),
    ["task", "provider", "tool", "provider", "answer"],
    `unexpected replay for A: ${JSON.stringify(progressA)}`
  );
  assert.deepEqual(progressB.map(row => row.phase), progressA.map(row => row.phase), "the same shape, from its own work");
  assert.equal(progressA[0].path, ALPHA);
  assert.equal(progressB[0].path, BETA);
  assert.equal(saidOf(progressA).includes(BETA), false, "A's replayed log holds nothing from B's task");
  assert.equal(saidOf(progressB).includes(ALPHA), false, "B's replayed log holds nothing from A's task");
  for (const [name, progress] of [["A", progressA], ["B", progressB]]) {
    const seqs = progress.map(row => row.seq);
    assert.equal(seqs[0], 1, `${name} replays from its own first row`);
    assert.deepEqual(seqs, [...seqs].sort((x, y) => x - y), `${name}'s replay is in the order it happened`);
    assert.equal(new Set(seqs).size, seqs.length, `${name} has no two rows sharing a number`);
    const callRows = progress.filter(row => row.callId === "call_1");
    assert.equal(callRows.length, 1, `${name} settled its shared call id once`);
    assert.equal(callRows[0].status, "completed");
  }

  const userTextsA = loadedA.body.conversation.messages.filter(m => m.role === "user").map(m => m.content);
  const userTextsB = loadedB.body.conversation.messages.filter(m => m.role === "user").map(m => m.content);
  assert.deepEqual(userTextsA, [TEXT_A], "A's conversation holds A's request and no other");
  assert.deepEqual(userTextsB, [TEXT_B]);

  assert.equal(await TaskRun.findOne({ runId: aRun }), null, "a finished task releases its own run, not the other's");
  assert.equal(await TaskRun.findOne({ runId: bRun }), null);
});

test("one task's provider failure changes nothing about the other task", async () => {
  const cookie = await newUser();
  await secondConfig(cookie);
  const failingRun = runId("fail-a");
  const healthyRun = runId("healthy-b");

  // A permanent provider rejection aimed at one model id, so exactly one of the
  // two rounds of this account can be hit by it while the other stays in flight.
  fakeProvider.state.set({
    toolCalls: [CALL],
    modelFailures: { [SLOW_MODEL]: { status: 400, payload: { error: { message: "Invalid model: not a valid model ID." } } } },
    modelDelayMs: { [FAST_MODEL]: 300 }
  });
  const requestsBefore = fakeProvider.state.chatRequests.length;

  const failing = round({ run: failingRun, cookie, workspacePath: ALPHA, userText: TEXT_A, calls: [CALL] });
  const healthy = round({ run: healthyRun, cookie, workspacePath: BETA, userText: TEXT_B, fast: true, calls: [CALL] });

  const failedResult = await failing;
  const healthyResult = await healthy;

  assert.equal(failedResult.status, 400, JSON.stringify(failedResult.body));
  assert.equal(failedResult.body.code, "invalid_model");
  assert.equal(healthyResult.status, 200, JSON.stringify(healthyResult.body));
  assert.equal(healthyResult.body.type, "tool_calls", "the other task kept working through its round");
  assert.equal(
    fakeProvider.state.chatRequests.length - requestsBefore,
    2,
    "the failing task was not retried and the healthy task was not called twice for it"
  );

  const failedDoc = await storedDoc(failingRun);
  const failedRow = failedDoc.events.at(-1);
  assert.equal(failedRow.phase, "provider");
  assert.equal(failedRow.status, "failed");
  assert.equal(failedDoc.busy, false, "a failed task does not leave its own run locked");

  const healthyDoc = await storedDoc(healthyRun);
  assert.equal(healthyDoc.steps, 1, "the healthy task's round budget is its own");
  assert.equal(healthyDoc.busy, false);
  assert.equal(healthyDoc.events.filter(row => row.status === "failed").length, 0, "no failure row crossed into it");
  assert.equal(healthyDoc.events.filter(row => row.status === "cancelled").length, 0);
  assert.equal(saidOf(healthyDoc.events).includes("invalid_model"), false);
  assert.equal(saidOf(healthyDoc.events).includes(ALPHA), false);

  // And the healthy task carries on to a real answer while the failed one stays
  // a failed record.
  const continued = await round({
    run: healthyRun,
    cookie,
    workspacePath: BETA,
    userText: TEXT_B,
    fast: true,
    steps: [{ calls: [CALL], results: [{ callId: "call_1", payload: { ok: true, data: { path: SHARED_TARGET } } }] }],
    calls: null
  });
  assert.equal(continued.status, 200, JSON.stringify(continued.body));
  assert.equal(continued.body.type, "final");
  assert.equal(saidOf(rows(continued.body)).includes(ALPHA), false);
  const stillFailed = await storedDoc(failingRun);
  assert.equal(stillFailed.events.at(-1).status, "failed", "the other task's success did not rewrite this failure");
});

test("cancelling one task leaves the other task's turn, budget and lock alone", async () => {
  const cookie = await newUser();
  await secondConfig(cookie);
  const stoppedRun = runId("cancel-a");
  const otherRun = runId("cancel-b");

  fakeProvider.state.set({ modelDelayMs: { [SLOW_MODEL]: 600 } });
  const controller = new AbortController();
  const stopped = round({
    run: stoppedRun,
    cookie,
    workspacePath: ALPHA,
    userText: TEXT_A,
    calls: [CALL],
    signal: controller.signal
  }).catch(error => error);
  await waitForProviderRequest(fakeProvider.state.chatRequests.length + 1);
  const other = round({ run: otherRun, cookie, workspacePath: BETA, userText: TEXT_B, fast: true, calls: [CALL] });

  await waitForProviderRequest(fakeProvider.state.chatRequests.length + 1);
  controller.abort();
  const outcome = await stopped;
  assert.equal(outcome.name, "AbortError", "the cancelled task's request ended as a cancellation");

  const otherResult = await other;
  assert.equal(otherResult.status, 200, JSON.stringify(otherResult.body));
  assert.equal(otherResult.body.type, "tool_calls", "the independent task finished its round");
  assert.equal(saidOf(rows(otherResult.body)).includes(ALPHA), false);

  const otherDoc = await storedDoc(otherRun);
  assert.equal(otherDoc.steps, 1, "the cancelled task did not spend the other one's round");
  assert.equal(otherDoc.busy, false, "the other task's own lock is the one it set");
  assert.equal(otherDoc.events.filter(row => row.status === "cancelled").length, 0, "a stop is not written into a task that kept running");
  assert.equal(fakeProvider.state.chatMaxInFlight, 2, "the two tasks were open together when one was stopped");

  // The stopped task must not hold its run hostage: it is unlocked and readable.
  const stoppedDoc = await releasedDoc(stoppedRun);
  assert.equal(stoppedDoc.busy, false, "a cancelled task releases its own lock");
  const stoppedPoll = await api(`/api/chat/desktop-tools/events?runId=${stoppedRun}`, { cookie });
  assert.equal(stoppedPoll.status, 200);
  assert.equal(stoppedPoll.body.busy, false);
  assert.ok(
    stoppedPoll.body.events.some(row => row.status === "cancelled"),
    `the stopped task's own log says it stopped: ${saidOf(stoppedPoll.body.events)}`
  );

  const followUp = await round({
    run: stoppedRun,
    cookie,
    workspacePath: ALPHA,
    userText: "Never mind.",
    calls: null
  });
  assert.notEqual(followUp.status, 409, "the next turn in the stopped task's run is not blocked by the abort");
  assert.equal(followUp.status, 200, JSON.stringify(followUp.body));

  const otherStill = await api(`/api/chat/desktop-tools/events?runId=${otherRun}`, { cookie });
  assert.equal(otherStill.status, 200, "the independent task is still its own running task");
  assert.equal(otherStill.body.steps, 1);
  assert.equal(saidOf(otherStill.body.events).includes(ALPHA), false);
});

test("two tasks asked about the same permission request id keep their own permission lines", async () => {
  // The id is a uuid the native layer issues per card, so one id cannot really
  // be in two runs at once — but a row key is only an id, and the storage that
  // answers "already logged?" must be per run. Otherwise a grant recorded for
  // one task would silence, or worse settle, another task's wait.
  const cookie = await newUser();
  await secondConfig(cookie);
  const grantedRun = runId("approve-a");
  const deniedRun = runId("approve-b");
  const requestId = "6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f";

  await round({ run: grantedRun, cookie, workspacePath: ALPHA, userText: TEXT_A, calls: [CALL] });
  await round({ run: deniedRun, cookie, workspacePath: BETA, userText: TEXT_B, fast: true, calls: [CALL] });

  const waits = await Promise.all([
    approve({ cookie, run: grantedRun, requestId, state: "waiting", tool: "write_file", path: SHARED_TARGET }),
    approve({ cookie, run: deniedRun, requestId, state: "waiting", tool: "write_file", path: SHARED_TARGET })
  ]);
  for (const wait of waits) {
    assert.equal(wait.status, 200, JSON.stringify(wait.body));
    assert.equal(wait.body.events.length, 1);
  }

  const decisions = await Promise.all([
    approve({ cookie, run: grantedRun, requestId, state: "granted" }),
    approve({ cookie, run: deniedRun, requestId, state: "denied" })
  ]);
  await Promise.all([
    approve({ cookie, run: grantedRun, requestId, state: "resumed" }),
    approve({ cookie, run: deniedRun, requestId, state: "stopped" })
  ]);

  const [grantedDoc, deniedDoc] = await Promise.all([storedDoc(grantedRun), storedDoc(deniedRun)]);
  assert.deepEqual(
    grantedDoc.approvals.map(row => row.code),
    ["approval:waiting", "approval:granted", "approval:resumed"],
    `the granted task's own lines: ${JSON.stringify(grantedDoc.approvals)}`
  );
  assert.deepEqual(deniedDoc.approvals.map(row => row.code), ["approval:waiting", "approval:denied", "approval:stopped"]);
  for (const row of grantedDoc.approvals) assert.ok(row.key.endsWith(requestId), `row ${row.code} lost its request id`);
  assert.equal(grantedDoc.approvals.some(row => row.code === "approval:denied"), false, "B's denial is not in A's log");
  assert.equal(deniedDoc.approvals.some(row => row.code === "approval:granted"), false, "A's grant is not in B's log");
  assert.equal(grantedDoc.approvals.filter(row => row.code === "approval:waiting").length, 1);
  assert.equal(decisions[0].body.events.length, 1);

  // The wait and its decision stay two rows on one line, and the outcome of the
  // paused call stays on its own.
  assert.equal(new Set(grantedDoc.approvals.filter(r => r.code !== "approval:resumed").map(r => r.key)).size, 1);
  assert.equal(grantedDoc.approvals.find(r => r.code === "approval:resumed").key, `approvalex:${requestId}`);

  const [polledA, polledB] = await Promise.all([
    api(`/api/chat/desktop-tools/events?runId=${grantedRun}`, { cookie }),
    api(`/api/chat/desktop-tools/events?runId=${deniedRun}`, { cookie })
  ]);
  assert.deepEqual(approvalRowsOf(polledA.body.events).map(row => row.code), grantedDoc.approvals.map(row => row.code));
  assert.deepEqual(approvalRowsOf(polledB.body.events).map(row => row.code), deniedDoc.approvals.map(row => row.code));
  assert.equal(saidOf(approvalRowsOf(polledB.body.events)).includes("granted"), false);
});

test("the same transition reported at once is stored once, and a grant is still not permission to run", async () => {
  const cookie = await newUser();
  await secondConfig(cookie);
  const run = runId("duplicate");
  const otherRun = runId("duplicate-other");
  const requestId = "2b3c4d5e-6f70-4182-93a4-b5c6d7e8f901";
  const otherRequestId = "3c4d5e6f-7081-4293-a4b5-c6d7e8f90123";

  await round({ run, cookie, workspacePath: ALPHA, userText: TEXT_A, calls: [CALL] });
  await round({ run: otherRun, cookie, workspacePath: BETA, userText: TEXT_B, fast: true, calls: [CALL] });

  const pendingBefore = (await storedDoc(run)).pending.length;
  const eventsBefore = (await storedDoc(run)).events.length;

  // Six posts for one transition, all in the air together: a retry the app
  // could not see land, a double-click, a card reported by two surfaces.
  const storm = await Promise.all(
    Array.from({ length: 6 }, () => approve({ cookie, run, requestId, state: "granted", tool: "write_file", path: SHARED_TARGET }))
  );
  for (const post of storm) assert.equal(post.status, 200, JSON.stringify(post.body));
  const written = storm.filter(post => post.body.events.length === 1);
  const deduped = storm.filter(post => post.body.deduped === true);
  assert.equal(written.length + deduped.length, 6, "every post got an answer that says what happened");
  assert.equal(written.length, 1, "however many posts arrive together, one transition becomes one stored row");

  const doc = await storedDoc(run);
  assert.equal(doc.approvals.length, 1, JSON.stringify(doc.approvals));
  assert.equal(doc.approvals[0].code, "approval:granted");
  assert.equal(doc.pending.length, pendingBefore, "recording a permission line changes no open work");
  assert.equal(doc.events.length, eventsBefore, "and it adds no step the model asked for");
  assert.equal(doc.busy, false, "the report neither took nor released the run's lock");

  // A second task's identical-looking report lands in its own run.
  const elsewhere = await approve({ cookie, run: otherRun, requestId, state: "granted" });
  assert.equal(elsewhere.status, 200);
  assert.equal(elsewhere.body.events.length, 1, "the first run already holding this id does not silence the second");
  const otherDoc = await storedDoc(otherRun);
  assert.deepEqual(otherDoc.approvals.map(row => row.code), ["approval:granted"]);
  assert.equal((await storedDoc(run)).approvals.length, 1, "and neither report reached into the other run's window");

  // An unknown transition is refused, and a refusal cannot rewrite what the run
  // already holds.
  const badState = await approve({ cookie, run, requestId: otherRequestId, state: "auto_approved" });
  assert.equal(badState.status, 400);
  assert.equal(badState.body.code, "invalid_approval_state");
  assert.equal((await storedDoc(run)).approvals.length, 1, "a refused report left the stored window as it was");
});

test("a cursor into one task never reads another task's rows", async () => {
  const cookie = await newUser();
  await secondConfig(cookie);
  const slowRun = runId("cursor-slow");
  const fastRun = runId("cursor-fast");

  fakeProvider.state.set({ modelDelayMs: { [SLOW_MODEL]: 500 } });
  const slow = round({ run: slowRun, cookie, workspacePath: ALPHA, userText: TEXT_A, calls: [CALL] });
  await waitForRunEvent(slowRun);

  // The slow task is mid-round: its run is locked and its rows are already
  // stored. Reading the other task with the slow task's cursor must return the
  // other task's own rows, because a cursor is a position in one log.
  const midSlow = await api(`/api/chat/desktop-tools/events?runId=${slowRun}`, { cookie });
  assert.equal(midSlow.status, 200);
  assert.equal(midSlow.body.busy, true, "the task in flight is the one that is locked");

  const fast = await round({ run: fastRun, cookie, workspacePath: BETA, userText: TEXT_B, fast: true, calls: [CALL] });
  assert.equal(fast.status, 200, JSON.stringify(fast.body));
  const lastSlowSeq = midSlow.body.events.at(-1).seq;

  const fastFromSlowCursor = await api(`/api/chat/desktop-tools/events?runId=${fastRun}&after=${lastSlowSeq}`, { cookie });
  assert.equal(fastFromSlowCursor.status, 200);
  assert.equal(saidOf(fastFromSlowCursor.body.events).includes(ALPHA), false, "a cursor is not a window into another task");

  const slowResult = await slow;
  assert.equal(slowResult.status, 200, JSON.stringify(slowResult.body));
  const [slowDoc, fastDoc] = await Promise.all([
    api(`/api/chat/desktop-tools/events?runId=${slowRun}`, { cookie }),
    api(`/api/chat/desktop-tools/events?runId=${fastRun}`, { cookie })
  ]);
  assert.equal(slowDoc.body.busy, false, "each task releases its own lock when its own round ends");
  assert.equal(fastDoc.body.busy, false);
  assert.equal(saidOf(slowDoc.body.events).includes(BETA), false);
  assert.equal(saidOf(fastDoc.body.events).includes(ALPHA), false);
  assert.equal(new Set(slowDoc.body.events.map(row => row.seq)).size, slowDoc.body.events.length);
  assert.equal(new Set(fastDoc.body.events.map(row => row.seq)).size, fastDoc.body.events.length);
});
