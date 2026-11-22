/**
 * A closed socket is not a Stop.
 *
 * The composer's turn is submitted over POST /api/chat. Closing the tab, the
 * desktop app or the network ends that socket, and it used to end the generation
 * with it: the answer was discarded and the turn was stored as interrupted.
 * These tests hold the two apart. Only POST /api/chat/stop — the request the Stop
 * button sends — may end a turn early. Everything else keeps generating and keeps
 * what it produced.
 */
import assert from "node:assert/strict";
import { after, test } from "node:test";

process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "test-jwt-secret-with-at-least-32-characters";
process.env.ENCRYPTION_SECRET = "test-encryption-secret-with-at-least-32-chars";
process.env.RATE_LIMIT_MAX = "10000";
process.env.CHAT_RATE_LIMIT_MAX = "10000";
process.env.SETTINGS_RATE_LIMIT_MAX = "10000";
// One slot per account, so "the disconnected turn still holds its slot" is
// observable as a 429 rather than inferred from a counter.
process.env.AI_MAX_CONCURRENCY = "1";
delete process.env.MONGODB_URI;
delete process.env.OPENROUTER_API_KEY;
delete process.env.OLLAMA_BASE_URL;
delete process.env.VUPS_BASE_URL;
delete process.env.VUPS_API_KEY;
delete process.env.VUPS_UNDERLYING_MODEL;

const { MongoMemoryServer } = await import("mongodb-memory-server");
const mongod = await MongoMemoryServer.create();
process.env.MONGODB_URI = mongod.getUri("vupsrouter_chat_disconnect_test");

const { startFakeProvider, FAKE_API_KEY } = await import("./testUtils/fakeProvider.js");
const fakeProvider = await startFakeProvider();

const { default: app } = await import("./index.js");
const { default: mongoose } = await import("mongoose");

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
function uniqueEmail() {
  counter += 1;
  return `disconnect${Date.now()}-${counter}@example.com`;
}

async function api(path, { method = "GET", body, cookie } = {}) {
  const response = await fetch(`${baseURL}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(cookie ? { Cookie: cookie } : {})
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
  return { status: response.status, body: json, headers: response.headers, text };
}

function sessionCookie(response) {
  return response.headers.getSetCookie().find(value => value.startsWith("vr_session="))?.split(";")[0] ?? null;
}

async function signupUser() {
  const response = await api("/api/auth/signup", {
    method: "POST",
    body: { name: "Disconnect Tester", email: uniqueEmail(), password: "correct-horse-battery", acceptTerms: true }
  });
  assert.equal(response.status, 201);
  return sessionCookie(response);
}

async function configureProvider(cookie) {
  const response = await api("/api/settings/provider", {
    method: "PUT",
    cookie,
    body: {
      provider: "Fake OpenAI-compatible",
      baseUrl: fakeProvider.baseUrl,
      apiKey: FAKE_API_KEY,
      model: "fake-model-mini"
    }
  });
  assert.equal(response.status, 200);
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function conversationOf(cookie, id) {
  const response = await api(`/api/conversations/${id}`, { cookie });
  assert.equal(response.status, 200);
  return response.body.conversation;
}

async function conversationFor(cookie, prompt) {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const list = await api("/api/conversations", { cookie });
    const found = list.body.conversations?.find(item => item.title.includes(prompt));
    if (found) return found.id;
    await sleep(50);
  }
  assert.fail(`the submitted prompt never reached the sidebar: ${prompt}`);
}

// The conversation API omits `status` for a message that completed, so a settled
// answer arrives with no status field at all.
const isCompleted = message => (message.status ?? "completed") === "completed";

// The turn is only observable through what it stored, so every wait here reads
// the persisted conversation rather than the socket that may already be gone.
async function waitForTurn(cookie, id, predicate, label) {
  let last = null;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const conversation = await conversationOf(cookie, id);
    const assistant = conversation.messages.filter(message => message.role === "assistant").at(-1);
    if (assistant) {
      last = { status: assistant.status ?? "completed", chars: assistant.content.length, errorCode: assistant.errorCode ?? null };
    }
    if (assistant && predicate(assistant)) return { assistant, conversation };
    await sleep(50);
  }
  assert.fail(`the turn never reached the expected state: ${label} (last seen: ${JSON.stringify(last)})`);
}

async function waitUntil(predicate, label) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await sleep(25);
  }
  assert.fail(`condition never became true: ${label}`);
}

function chatBody(prompt, extra = {}) {
  return { messages: [{ role: "user", content: prompt }], model: "fake-model-mini", stream: true, ...extra };
}

async function startChatStream(cookie, body, onEvent) {
  const controller = new AbortController();
  const events = [];
  const done = (async () => {
    const response = await fetch(`${baseURL}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify(body),
      signal: controller.signal
    });
    if (!response.ok) return { status: response.status, body: await response.json().catch(() => null) };
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    while (true) {
      const { done: finished, value } = await reader.read();
      if (finished) break;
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
        events.push(parsed);
        onEvent?.(parsed, controller);
      }
    }
    return { status: response.status, events };
  })().catch(error => ({ status: 0, error: error.name, events }));
  return { done, events, controller };
}

function stopTurn(cookie, messageId) {
  return api("/api/chat/stop", { method: "POST", cookie, body: { messageId } });
}

// Six chunks of 240 characters, 200 ms apart: long enough that a disconnect or a
// Stop lands mid-generation and the remaining chunks are still owed.
const LONG_ANSWER = Array.from({ length: 6 }, (_, index) => String(index + 1).repeat(240)).join("");
const LAST_CHUNK = "6".repeat(240);

function slowStream() {
  fakeProvider.state.set({ chatResponseText: LONG_ANSWER, streamChunkDelayMs: 200, chatDelayMs: 0 });
}

test("1. disconnecting mid-stream keeps generating and stores the whole answer", async () => {
  const cookie = await signupUser();
  await configureProvider(cookie);
  fakeProvider.state.reset();
  slowStream();

  const prompt = "disconnect-stream-keeps-generating";
  const stream = await startChatStream(cookie, chatBody(prompt, { assistantMessageId: "disc-stream-1" }), event => {
    if (event.type === "delta") stream.controller.abort();
  });
  await stream.done;

  const id = await conversationFor(cookie, prompt);
  const { assistant, conversation } = await waitForTurn(
    cookie,
    id,
    isCompleted,
    "a disconnected turn completes on the server"
  );
  assert.equal(assistant.content, LONG_ANSWER, "the answer the client never saw is still saved in full");
  assert.equal(conversation.messages[0].content, prompt, "the submitted message is untouched");
  fakeProvider.state.reset();
});

test("2. disconnecting from a non-streaming turn still stores the provider's answer", async () => {
  const cookie = await signupUser();
  await configureProvider(cookie);
  fakeProvider.state.reset();
  fakeProvider.state.set({ chatDelayMs: 400, chatResponseText: "the answer that outlived the socket" });

  const prompt = "disconnect-single-shot-keeps-generating";
  const controller = new AbortController();
  const request = fetch(`${baseURL}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify(chatBody(prompt, { stream: false, assistantMessageId: "disc-single-1" })),
    signal: controller.signal
  }).catch(error => ({ aborted: error.name }));
  await waitUntil(() => fakeProvider.state.chatRequests.length === 1, "the upstream call is in flight");
  controller.abort();
  await request;

  const id = await conversationFor(cookie, prompt);
  const { assistant } = await waitForTurn(
    cookie,
    id,
    isCompleted,
    "a disconnected single-shot turn completes on the server"
  );
  assert.equal(assistant.content, "the answer that outlived the socket");
  fakeProvider.state.reset();
});

test("3. an explicit Stop mid-stream ends the turn and keeps the message", async () => {
  const cookie = await signupUser();
  await configureProvider(cookie);
  fakeProvider.state.reset();
  slowStream();

  const prompt = "explicit-stop-stream";
  const stream = await startChatStream(cookie, chatBody(prompt, { assistantMessageId: "stop-stream-1" }), event => {
    if (event.type === "delta") {
      stopTurn(cookie, "stop-stream-1").catch(() => {});
      stream.controller.abort();
    }
  });
  await stream.done;

  const id = await conversationFor(cookie, prompt);
  const { assistant, conversation } = await waitForTurn(
    cookie,
    id,
    message => message.status === "interrupted",
    "an explicitly stopped turn is recorded as interrupted"
  );
  assert.equal(conversation.messages[0].content, prompt, "Stop does not take the submitted message away");
  assert.ok(!assistant.content.includes(LAST_CHUNK), "the answer that arrived after Stop is discarded");
  await sleep(400);
  const after = await conversationOf(cookie, id);
  assert.ok(
    !JSON.stringify(after.messages).includes(LAST_CHUNK),
    "nothing this turn produced after Stop lands later either"
  );
  fakeProvider.state.reset();
});

test("4. an explicit Stop on a non-streaming turn discards the late answer", async () => {
  const cookie = await signupUser();
  await configureProvider(cookie);
  fakeProvider.state.reset();
  fakeProvider.state.set({ chatDelayMs: 400, chatResponseText: "an answer nobody asked for any more" });

  const prompt = "explicit-stop-single-shot";
  const controller = new AbortController();
  const request = fetch(`${baseURL}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify(chatBody(prompt, { stream: false, assistantMessageId: "stop-single-1" })),
    signal: controller.signal
  }).catch(error => ({ aborted: error.name }));
  await waitUntil(() => fakeProvider.state.chatRequests.length === 1, "the upstream call is in flight");
  const stopped = await stopTurn(cookie, "stop-single-1");
  assert.equal(stopped.status, 200, stopped.text);
  assert.equal(stopped.body.stopped, true, "the Stop reached the turn that was running");
  controller.abort();
  await request;
  await sleep(600);

  const id = await conversationFor(cookie, prompt);
  const conversation = await conversationOf(cookie, id);
  assert.equal(conversation.messages[0].content, prompt);
  const assistant = conversation.messages.at(-1);
  assert.equal(assistant.role, "assistant");
  assert.equal(assistant.status, "interrupted");
  assert.ok(
    !JSON.stringify(conversation.messages).includes("an answer nobody asked for any more"),
    "a late provider answer is never saved after Stop"
  );
  fakeProvider.state.reset();
});

test("5. a Stop that arrives before the turn registers still cancels it", async () => {
  const cookie = await signupUser();
  await configureProvider(cookie);
  fakeProvider.state.reset();
  slowStream();

  // The button can be pressed before the submission has reached the point where
  // it owns a controller. The intent has to survive that gap.
  const early = await stopTurn(cookie, "stop-before-register");
  assert.equal(early.status, 200, early.text);

  const prompt = "stop-before-the-turn-exists";
  const stream = await startChatStream(cookie, chatBody(prompt, { assistantMessageId: "stop-before-register" }));
  await stream.done;

  const id = await conversationFor(cookie, prompt);
  const { assistant, conversation } = await waitForTurn(
    cookie,
    id,
    message => message.status === "interrupted",
    "a turn stopped before it started is still recorded"
  );
  assert.equal(conversation.messages[0].content, prompt);
  assert.ok(!assistant.content.includes(LAST_CHUNK), "the stopped turn generated nothing");
  fakeProvider.state.reset();
});

test("6. a disconnected turn holds its concurrency slot until it really finishes", async () => {
  const cookie = await signupUser();
  await configureProvider(cookie);
  fakeProvider.state.reset();
  slowStream();

  const prompt = "disconnect-holds-the-slot";
  const stream = await startChatStream(cookie, chatBody(prompt, { assistantMessageId: "disc-slot-1" }), event => {
    if (event.type === "delta") stream.controller.abort();
  });
  await stream.done;
  await waitUntil(() => fakeProvider.state.chatInFlight === 1, "the abandoned turn is still generating");

  const blocked = await api("/api/chat", {
    method: "POST",
    cookie,
    body: chatBody("a second turn while the first still runs", { assistantMessageId: "disc-slot-2" })
  });
  assert.equal(blocked.status, 429, "the slot is not handed back while the turn is still working");
  assert.equal(blocked.body.code, "concurrency_limit");

  const id = await conversationFor(cookie, prompt);
  await waitForTurn(cookie, id, isCompleted, "the abandoned turn finishes");
  await waitUntil(() => fakeProvider.state.chatInFlight === 0, "the upstream call ended");

  const allowed = await startChatStream(cookie, chatBody("the slot is free again", { assistantMessageId: "disc-slot-3" }));
  const result = await allowed.done;
  assert.equal(result.status, 200, "the slot is released once the turn settles, not when the socket closes");
  fakeProvider.state.reset();
});

test("7. one account's Stop cannot end another account's turn", async () => {
  const owner = await signupUser();
  const intruder = await signupUser();
  await configureProvider(owner);
  fakeProvider.state.reset();
  slowStream();

  const prompt = "a turn belonging to somebody else";
  const stream = await startChatStream(owner, chatBody(prompt, { assistantMessageId: "private-turn-1" }), event => {
    if (event.type === "delta") stream.controller.abort();
  });
  await stream.done;

  const rejected = await stopTurn(intruder, "private-turn-1");
  assert.equal(rejected.status, 200, rejected.text);
  assert.equal(rejected.body.stopped, false, "another account's turn is not this account's to stop");

  const id = await conversationFor(owner, prompt);
  const { assistant } = await waitForTurn(
    owner,
    id,
    isCompleted,
    "the owner's turn survived the foreign Stop"
  );
  assert.equal(assistant.content, LONG_ANSWER);
  const intruderList = await api("/api/conversations", { cookie: intruder });
  assert.deepEqual(intruderList.body.conversations, [], "the intruder sees none of it");
  fakeProvider.state.reset();
});

test("8. a Stop without a usable message id is refused", async () => {
  const cookie = await signupUser();
  const missing = await stopTurn(cookie, "");
  assert.equal(missing.status, 400, missing.text);
  const malformed = await api("/api/chat/stop", { method: "POST", cookie, body: { messageId: "../../etc/passwd" } });
  assert.equal(malformed.status, 400, malformed.text);
  const anonymous = await api("/api/chat/stop", { method: "POST", body: { messageId: "whoever-1" } });
  assert.equal(anonymous.status, 401, anonymous.text);
});

test("9. a turn that outlived its socket is reported as running beside its own chat", async () => {
  const cookie = await signupUser();
  await configureProvider(cookie);
  fakeProvider.state.reset();
  slowStream();

  const prompt = "the-sidebar-can-see-this-turn";
  const stream = await startChatStream(cookie, chatBody(prompt, { assistantMessageId: "badge-stream-1" }), event => {
    if (event.type === "delta") stream.controller.abort();
  });
  await stream.done;

  const id = await conversationFor(cookie, prompt);
  const listed = await api("/api/conversations", { cookie });
  const row = listed.body.conversations.find(item => item.id === id);
  assert.ok(row, "the chat is listed while its answer is still being written");
  assert.equal(row.task?.state, "running", "the sidebar reads a real running turn, not a mounted screen");
  assert.equal(row.task.done, false);

  await waitForTurn(cookie, id, isCompleted, "the abandoned turn finishes");
  const after = await api("/api/conversations", { cookie });
  const settled = after.body.conversations.find(item => item.id === id);
  assert.equal(settled.task, null, "a finished turn leaves no badge behind");
  fakeProvider.state.reset();
});

test("10. two chats generating at once each carry their own running state", async () => {
  const cookie = await signupUser();
  await configureProvider(cookie);
  fakeProvider.state.reset();
  slowStream();
  // One slot per account is the default; this scenario is about two turns, so
  // the account is allowed two for its duration.
  const previousCap = process.env.AI_MAX_CONCURRENCY;
  process.env.AI_MAX_CONCURRENCY = "2";
  try {
    const first = await startChatStream(cookie, chatBody("two-chats-first", { assistantMessageId: "badge-two-1" }), event => {
      if (event.type === "delta") first.controller.abort();
    });
    const second = await startChatStream(cookie, chatBody("two-chats-second", { assistantMessageId: "badge-two-2" }), event => {
      if (event.type === "delta") second.controller.abort();
    });
    await Promise.all([first.done, second.done]);

    const firstId = await conversationFor(cookie, "two-chats-first");
    const secondId = await conversationFor(cookie, "two-chats-second");
    const listed = await api("/api/conversations", { cookie });
    const stateOf = id => listed.body.conversations.find(item => item.id === id)?.task?.state;
    assert.equal(stateOf(firstId), "running");
    assert.equal(stateOf(secondId), "running");

    await waitForTurn(cookie, firstId, isCompleted, "the first turn finishes");
    await waitForTurn(cookie, secondId, isCompleted, "the second turn finishes");
    const after = await api("/api/conversations", { cookie });
    for (const id of [firstId, secondId]) {
      assert.equal(after.body.conversations.find(item => item.id === id)?.task, null);
    }
  } finally {
    process.env.AI_MAX_CONCURRENCY = previousCap;
    fakeProvider.state.reset();
  }
});

test("11. a running turn is never listed for another account", async () => {
  const owner = await signupUser();
  const stranger = await signupUser();
  await configureProvider(owner);
  fakeProvider.state.reset();
  slowStream();

  const prompt = "a-private-running-turn";
  const stream = await startChatStream(owner, chatBody(prompt, { assistantMessageId: "badge-private-1" }), event => {
    if (event.type === "delta") stream.controller.abort();
  });
  await stream.done;

  const id = await conversationFor(owner, prompt);
  const ownerList = await api("/api/conversations", { cookie: owner });
  assert.equal(ownerList.body.conversations.find(item => item.id === id)?.task?.state, "running");
  const strangerList = await api("/api/conversations", { cookie: stranger });
  assert.deepEqual(strangerList.body.conversations, [], "another account sees neither the chat nor its state");

  await waitForTurn(owner, id, isCompleted, "the owner's turn finishes");
  fakeProvider.state.reset();
});

test("12. a reopened chat is told which turn is still answering it", async () => {
  const cookie = await signupUser();
  await configureProvider(cookie);
  fakeProvider.state.reset();
  slowStream();

  const prompt = "reopen-while-answering";
  const assistantMessageId = "reopen-live-1";
  const stream = await startChatStream(cookie, chatBody(prompt, { assistantMessageId }), event => {
    if (event.type === "delta") stream.controller.abort();
  });
  await stream.done;

  const id = await conversationFor(cookie, prompt);
  const opened = await conversationOf(cookie, id);
  assert.equal(opened.task?.state, "running", "the reopened chat shows the turn that is really running");
  assert.equal(opened.task.done, false);
  assert.equal(opened.task.messageId, assistantMessageId, "Stop can still name the turn from another screen");
  assert.equal(opened.task.taskId, null, "a chat turn is not a durable task the worker could claim");
  assert.equal(
    opened.messages.filter(message => message.role === "assistant").length,
    0,
    "the answer is not written yet, so the screen must not pretend it is"
  );

  await waitForTurn(cookie, id, isCompleted, "the abandoned turn finishes");
  const settled = await conversationOf(cookie, id);
  assert.equal(settled.task, null, "a settled turn leaves nothing to watch");
  fakeProvider.state.reset();
});

test("13. another account cannot read a chat's live turn", async () => {
  const owner = await signupUser();
  const stranger = await signupUser();
  await configureProvider(owner);
  fakeProvider.state.reset();
  slowStream();

  const prompt = "a-private-reopened-turn";
  const stream = await startChatStream(owner, chatBody(prompt, { assistantMessageId: "reopen-private-1" }), event => {
    if (event.type === "delta") stream.controller.abort();
  });
  await stream.done;

  const id = await conversationFor(owner, prompt);
  const denied = await api(`/api/conversations/${id}`, { cookie: stranger });
  assert.equal(denied.status, 404, "the chat and its running turn stay with their owner");

  await waitForTurn(owner, id, isCompleted, "the owner's turn finishes");
  fakeProvider.state.reset();
});