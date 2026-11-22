import assert from "node:assert/strict";
import http from "node:http";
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
process.env.MONGODB_URI = mongod.getUri("vupsrouter_desktop_cancel_persistence_test");

const { default: app } = await import("./index.js");
const { default: mongoose } = await import("mongoose");
const { default: TaskRun } = await import("./taskRun.js");
const { default: Conversation } = await import("./conversation.js");

const MODEL = "controlled-model";
const CONTROLLED_KEY = "sk-controlled-provider-key-123456";
const WORKSPACE = "C:\\Projects\\cancel-app";
const TARGET = "C:\\work\\cancel\\App.jsx";
const CALL = { id: "call_1", name: "write_file", args: { path: TARGET } };

/**
 * A provider the test answers by hand. A flight stays open until the test says
 * otherwise, so "the model is still generating", "the user stopped" and "the
 * answer came back afterwards" are states the test enters deliberately instead
 * of waiting for a clock.
 */
function controlledProvider() {
  const pending = [];
  const waiters = [];
  const open = new Set();

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname.endsWith("/models")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({
        data: [{
          id: MODEL,
          name: MODEL,
          owned_by: "controlled",
          supported_parameters: ["tools"],
          context_length: 32768,
          architecture: { output_modalities: ["text"], modality: "text->text" },
          pricing: { prompt: "0", completion: "0", request: "0" }
        }]
      }));
    }
    if (url.pathname.endsWith("/key")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ data: { label: "controlled", limit: 5, limit_remaining: 5, usage: 0, is_free_tier: true } }));
    }
    let raw = "";
    req.on("data", chunk => { raw += chunk; });
    req.on("end", () => {
      const flight = { body: JSON.parse(raw || "{}"), res };
      open.add(flight);
      res.once("close", () => open.delete(flight));
      if (waiters.length > 0) waiters.shift()(flight);
      else pending.push(flight);
    });
  });

  return {
    async listen() {
      await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
      this.baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
    },
    nextFlight() {
      if (pending.length > 0) return Promise.resolve(pending.shift());
      return new Promise(resolve => waiters.push(resolve));
    },
    answer(flight, { content = null, toolCalls = null } = {}) {
      if (flight.res.writableEnded || flight.res.destroyed) return false;
      const message = toolCalls
        ? {
          role: "assistant",
          content: null,
          tool_calls: toolCalls.map((call, index) => ({
            id: call.id || `controlled_call_${index}`,
            type: "function",
            function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) }
          }))
        }
        : { role: "assistant", content: content ?? "A controlled answer." };
      flight.res.writeHead(200, { "Content-Type": "application/json" });
      flight.res.end(JSON.stringify({
        id: "chatcmpl-controlled",
        model: MODEL,
        choices: [{ index: 0, message, finish_reason: toolCalls ? "tool_calls" : "stop" }]
      }));
      return true;
    },
    close() {
      for (const flight of open) flight.res.destroy();
      return new Promise((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
    }
  };
}

const provider = controlledProvider();
await provider.listen();

const server = app.listen(0, "127.0.0.1");
await new Promise(resolve => server.once("listening", resolve));
const baseURL = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  await new Promise((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
  await provider.close();
  await mongoose.disconnect();
  await mongod.stop();
});

let counter = 0;
function runId(label) {
  counter += 1;
  return `cancel_${label}_${Date.now()}_${counter}`;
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
      name: "Cancel Persistence Tester",
      email: `cancel-persist-${Date.now()}-${counter}@example.com`,
      password: "correct-horse-battery",
      acceptTerms: true
    }
  });
  assert.equal(signup.status, 201, JSON.stringify(signup.body));
  const cookie = sessionCookie(signup);
  const configured = await api("/api/settings/provider", {
    method: "PUT",
    cookie,
    body: { provider: "Controlled", baseUrl: provider.baseUrl, apiKey: CONTROLLED_KEY, model: MODEL }
  });
  assert.equal(configured.status, 200, JSON.stringify(configured.body));
  return cookie;
}

function replayMessage(step) {
  const messages = [{
    role: "assistant",
    content: null,
    tool_calls: step.calls.map((call, index) => ({
      id: call.id || `controlled_call_${index}`,
      type: "function",
      function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) }
    }))
  }];
  for (const result of step.results ?? []) {
    messages.push({ role: "tool", tool_call_id: result.callId, content: JSON.stringify(result.payload) });
  }
  return messages;
}

function round({ run, cookie, userText, steps = [], signal }) {
  const messages = [{ role: "user", content: userText }];
  for (const step of steps) messages.push(...replayMessage(step));
  return api("/api/chat/desktop-tools", {
    method: "POST",
    cookie,
    ...(signal ? { signal } : {}),
    body: { runId: run, messages, workspacePath: WORKSPACE, model: MODEL }
  });
}

/**
 * The persistence seam. Every write the route makes to a run passes through
 * here, so a test can hold the interrupted-state write open and ask what the
 * lock was doing while it was still in the air. Nothing is timed: the barriers
 * resolve from the write itself.
 */
function persistenceProbe() {
  const own = Object.prototype.hasOwnProperty.call(TaskRun, "updateOne");
  const realUpdateOne = TaskRun.updateOne;
  const writes = [];
  const landed = [];
  const reached = [];
  const settled = [];
  let hold = null;
  let failuresLeft = 0;

  const notify = (waiters, entry) => {
    for (let index = waiters.length - 1; index >= 0; index -= 1) {
      if (waiters[index].predicate(entry)) waiters.splice(index, 1)[0].resolve(entry);
    }
  };

  TaskRun.updateOne = function (filter, update, options) {
    const set = update?.$set || {};
    const events = Array.isArray(set.events) ? set.events : [];
    const entry = {
      runId: filter?.runId,
      busy: set.busy,
      interrupted: events.some(row => row?.phase === "task" && row?.status === "cancelled")
    };
    writes.push(entry);
    notify(reached, entry);
    const execute = () => realUpdateOne.call(TaskRun, filter, update, options);
    const announce = promise => promise.then(
      result => { landed.push(entry); notify(settled, entry); return result; },
      error => { landed.push(entry); notify(settled, entry); throw error; }
    );
    if (entry.interrupted && failuresLeft > 0) {
      failuresLeft -= 1;
      return announce(Promise.reject(new Error("simulated interrupted-state write failure")));
    }
    if (entry.interrupted && hold) return announce(hold.then(execute));
    return announce(Promise.resolve(execute()));
  };

  const waiter = (waiters, history, predicate) => {
    const seen = history.find(predicate);
    if (seen) return Promise.resolve(seen);
    return new Promise(resolve => waiters.push({ predicate, resolve }));
  };

  return {
    writes,
    holdInterrupted() {
      let open;
      hold = new Promise(resolve => { open = resolve; });
      return open;
    },
    failNextInterrupted() {
      failuresLeft += 1;
    },
    // The write has been reached and is still in the air.
    waitFor(predicate) {
      return waiter(reached, writes, predicate);
    },
    // The write has landed, so the document can be read as it now stands.
    waitForSettled(predicate) {
      return waiter(settled, landed, predicate);
    },
    restore() {
      if (own) TaskRun.updateOne = realUpdateOne;
      else delete TaskRun.updateOne;
    }
  };
}

const claimLock = run => TaskRun.findOneAndUpdate(
  { runId: run, busy: false },
  { $set: { busy: true } },
  { returnDocument: "after" }
).lean();

const stoppedRow = row => row?.phase === "task" && row?.status === "cancelled";

test("Stop keeps the run locked until the interrupted state is persisted", async () => {
  const cookie = await newUser();
  const run = runId("hold");
  const probe = persistenceProbe();
  const open = probe.holdInterrupted();
  const stop = new AbortController();
  try {
    const generation = round({ run, cookie, userText: "Build the app file.", signal: stop.signal }).catch(error => error);
    await provider.nextFlight();
    await probe.waitFor(entry => entry.runId === run && entry.busy === true);

    const during = await round({ run, cookie, userText: "A second ask while it generates." });
    assert.equal(during.status, 409, "a run with a model in flight is locked");
    assert.equal(during.body.code, "run_busy");

    stop.abort();
    assert.equal((await generation).name, "AbortError", "the stopped request ended as a cancellation");

    // The interrupted-state write has been reached and is still in the air.
    await probe.waitFor(entry => entry.runId === run && entry.interrupted);
    const held = await TaskRun.findOne({ runId: run }).lean();
    assert.equal(held.busy, true, "the lock stays held while the interrupted state is still being written");
    assert.equal(await claimLock(run), null, "a subsequent run must not acquire the lock before that write finishes");

    open();
    await probe.waitForSettled(entry => entry.runId === run && entry.busy === false);
    const settled = await TaskRun.findOne({ runId: run }).lean();
    assert.equal(settled.busy, false, "the lock is released once the interrupted state is durable");
    assert.ok(settled.events.some(stoppedRow), "the durable log says the task stopped");

    const next = round({ run, cookie, userText: "Never mind, carry on." });
    provider.answer(await provider.nextFlight(), { toolCalls: [CALL] });
    const result = await next;
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.type, "tool_calls", "the run is usable again after a safe interruption");
  } finally {
    open();
    probe.restore();
  }
});

test("a stopped round writes the interrupted state before it releases the lock, exactly once", async () => {
  const cookie = await newUser();
  const run = runId("order");
  const probe = persistenceProbe();
  const stop = new AbortController();
  try {
    const generation = round({ run, cookie, userText: "Build the app file.", signal: stop.signal }).catch(error => error);
    await provider.nextFlight();
    await probe.waitFor(entry => entry.runId === run && entry.busy === true);

    stop.abort();
    stop.abort();
    assert.equal((await generation).name, "AbortError");
    await probe.waitForSettled(entry => entry.runId === run && entry.busy === false);

    const ordered = probe.writes.filter(entry => entry.runId === run);
    const firstInterrupted = ordered.findIndex(entry => entry.interrupted);
    const firstRelease = ordered.findIndex(entry => entry.busy === false);
    assert.ok(firstInterrupted >= 0, "the stopped round records that it stopped");
    assert.ok(
      firstRelease > firstInterrupted,
      `the interrupted state must be written before the lock is released: ${JSON.stringify(ordered)}`
    );
    assert.equal(
      ordered.filter(entry => entry.busy === false).length,
      1,
      `the lock is released exactly once, however many times Stop is pressed: ${JSON.stringify(ordered)}`
    );

    const doc = await TaskRun.findOne({ runId: run }).lean();
    assert.equal(doc.busy, false);
    // The start row keeps its own key, so it is counted apart from the stop line.
    assert.equal(
      doc.events.filter(row => row.phase === "task" && row.status === "cancelled" && row.key === "").length,
      1,
      "one stop is one stop line, not two"
    );
    assert.equal(
      doc.events.some(row => row.phase === "task" && row.status === "running"),
      false,
      "the stopped task is not left reading as still running"
    );
  } finally {
    probe.restore();
  }
});

test("a failed interrupted-state write does not leave the run locked forever", async () => {
  const cookie = await newUser();
  const run = runId("failwrite");
  const probe = persistenceProbe();
  probe.failNextInterrupted();
  const stop = new AbortController();
  try {
    const generation = round({ run, cookie, userText: "Build the app file.", signal: stop.signal }).catch(error => error);
    await provider.nextFlight();
    await probe.waitFor(entry => entry.runId === run && entry.busy === true);

    stop.abort();
    assert.equal((await generation).name, "AbortError");
    await probe.waitForSettled(entry => entry.runId === run && entry.busy === false);

    const doc = await TaskRun.findOne({ runId: run }).lean();
    assert.equal(doc.busy, false, "a log write that failed must not hold the run hostage");

    const next = round({ run, cookie, userText: "Try again." });
    provider.answer(await provider.nextFlight(), { toolCalls: [CALL] });
    const result = await next;
    assert.equal(result.status, 200, JSON.stringify(result.body));
  } finally {
    probe.restore();
  }
});

test("an answer that arrives after Stop never becomes the stopped turn's result", async () => {
  const cookie = await newUser();
  const run = runId("late");
  const probe = persistenceProbe();
  const stop = new AbortController();
  try {
    const generation = round({ run, cookie, userText: "Build the app file.", signal: stop.signal }).catch(error => error);
    const flight = await provider.nextFlight();
    await probe.waitFor(entry => entry.runId === run && entry.busy === true);

    stop.abort();
    assert.equal((await generation).name, "AbortError");
    // The client's abort resolves before the server has finished handling the
    // disconnect. Waiting for the interrupted write is what makes the answer
    // below genuinely late rather than merely concurrent with the stop.
    await probe.waitFor(entry => entry.runId === run && entry.interrupted);
    provider.answer(flight, { content: "A late answer nobody asked for." });
    await probe.waitForSettled(entry => entry.runId === run && entry.busy === false);

    const doc = await TaskRun.findOne({ runId: run }).lean();
    assert.ok(doc, "the stopped run keeps its log instead of being deleted as a finished turn");
    assert.equal(doc.busy, false);
    assert.ok(doc.events.some(stoppedRow), "the durable log still says the task stopped");
    assert.equal(doc.events.some(row => row.phase === "answer"), false, "the late answer never became a step");
    assert.equal(
      await Conversation.countDocuments({ userId: doc.userId, "messages.role": "assistant" }),
      0,
      "a cancelled turn stores no assistant answer"
    );
  } finally {
    probe.restore();
  }
});

test("a round that finishes normally is unchanged by the cancellation ordering", async () => {
  const cookie = await newUser();
  const run = runId("normal");

  const first = round({ run, cookie, userText: "Build the app file." });
  provider.answer(await provider.nextFlight(), { toolCalls: [CALL] });
  const toolRound = await first;
  assert.equal(toolRound.status, 200, JSON.stringify(toolRound.body));
  assert.equal(toolRound.body.type, "tool_calls");

  const mid = await TaskRun.findOne({ runId: run }).lean();
  assert.equal(mid.busy, false, "a round handing calls back to the app is not left locked");
  assert.equal(mid.steps, 1);
  assert.equal(mid.events.some(stoppedRow), false, "a normal round records no cancellation");

  const second = round({
    run,
    cookie,
    userText: "Build the app file.",
    steps: [{ calls: [CALL], results: [{ callId: "call_1", payload: { ok: true, data: { path: TARGET, bytes: 12 } } }] }]
  });
  provider.answer(await provider.nextFlight(), { content: "The file is written." });
  const final = await second;
  assert.equal(final.status, 200, JSON.stringify(final.body));
  assert.equal(final.body.type, "final");
  assert.equal(final.body.content, "The file is written.");
  assert.equal(await TaskRun.findOne({ runId: run }), null, "a finished turn drops its run");
  assert.equal(
    await Conversation.countDocuments({ userId: mid.userId, "messages.role": "assistant" }),
    1,
    "the answer is stored exactly once"
  );
});