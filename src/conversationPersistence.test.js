import assert from "node:assert/strict";
import { after, test } from "node:test";

process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "test-jwt-secret-with-at-least-32-characters";
process.env.ENCRYPTION_SECRET = "test-encryption-secret-with-at-least-32-chars";
process.env.RATE_LIMIT_MAX = "10000";
process.env.CHAT_RATE_LIMIT_MAX = "10000";
process.env.SETTINGS_RATE_LIMIT_MAX = "10000";
delete process.env.MONGODB_URI;
delete process.env.OPENROUTER_API_KEY;

const { MongoMemoryServer } = await import("mongodb-memory-server");
const mongod = await MongoMemoryServer.create();
process.env.MONGODB_URI = mongod.getUri("vupsrouter_conversation_persistence_test");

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
  return `persist${Date.now()}-${counter}@example.com`;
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
  return { status: response.status, body: json, headers: response.headers };
}

function sessionCookie(response) {
  const cookies = response.headers.getSetCookie();
  const session = cookies.find(value => value.startsWith("vr_session="));
  return session ? session.split(";")[0] : null;
}

async function signupUser() {
  const email = uniqueEmail();
  const response = await api("/api/auth/signup", {
    method: "POST",
    body: { name: "Persistence Tester", email, password: "correct-horse-battery", acceptTerms: true }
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

async function createAnsweredConversation(cookie) {
  const response = await api("/api/chat", {
    method: "POST",
    cookie,
    body: { messages: [{ role: "user", content: "Give me a short answer." }], stream: false }
  });
  assert.equal(response.status, 200);
  return { conversationId: response.body.conversationId, messageId: response.body.message?.messageId };
}

const PNG_DATA_URL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==";

test("a failed assistant turn persists with status, error code, progress and screenshot images", async () => {
  fakeProvider.state.reset();
  const cookie = await signupUser();
  await configureProvider(cookie);
  const { conversationId } = await createAnsweredConversation(cookie);

  const appended = await api(`/api/conversations/${conversationId}/messages`, {
    method: "POST",
    cookie,
    body: {
      role: "assistant",
      content: "Launching an app — Notepad launched (PID 17148).",
      messageId: "failed-turn-1",
      status: "failed",
      errorCode: "empty_response",
      progress: [
        { seq: 1, at: "2026-12-13T01:00:00.000Z", phase: "tool", status: "completed", message: "Launching an app", tool: "launch_app", callId: "call_1", key: "tool:1" },
        { seq: 2, at: "2026-12-13T01:00:01.000Z", phase: "provider", status: "failed", message: "Asking the model", code: "empty_response", key: "provider:1" }
      ],
      images: [{
        dataUrl: PNG_DATA_URL,
        mimeType: "image/png",
        name: "screenshot.png",
        width: 1,
        height: 1,
        path: "C:\\Users\\test\\AppData\\Roaming\\VupsRouter\\screenshots\\shot-1.png",
        sha256: "a".repeat(64)
      }]
    }
  });
  assert.equal(appended.status, 201, appended.text);

  const fetched = await api(`/api/conversations/${conversationId}`, { cookie });
  assert.equal(fetched.status, 200);
  const failed = fetched.body.conversation.messages.find(message => message.messageId === "failed-turn-1");
  assert.ok(failed, "failed assistant turn is stored");
  assert.equal(failed.status, "failed");
  assert.equal(failed.errorCode, "empty_response");
  assert.equal(failed.progress.length, 2);
  assert.equal(failed.images.length, 1);
  assert.equal(failed.images[0].dataUrl, PNG_DATA_URL);
  assert.equal(failed.images[0].sha256, "a".repeat(64), "integrity hash persists with the image");
  assert.match(failed.images[0].path, /shot-1\.png$/, "storage reference persists with the image");

  // Re-appending the same message id never duplicates the row; a later
  // images payload merges onto the existing message.
  const again = await api(`/api/conversations/${conversationId}/messages`, {
    method: "POST",
    cookie,
    body: {
      role: "assistant",
      content: "Launching an app — Notepad launched (PID 17148).",
      messageId: "failed-turn-1",
      status: "failed",
      errorCode: "empty_response",
      images: [{ dataUrl: PNG_DATA_URL, mimeType: "image/png", name: "screenshot.png", width: 1, height: 1 }]
    }
  });
  assert.equal(again.status, 201, again.text);
  const refetched = await api(`/api/conversations/${conversationId}`, { cookie });
  const rows = refetched.body.conversation.messages.filter(message => message.messageId === "failed-turn-1");
  assert.equal(rows.length, 1, "same message id is stored once");
  assert.equal(rows[0].images.length, 1);
});

test("appended images are validated (data URL, size bound)", async () => {
  fakeProvider.state.reset();
  const cookie = await signupUser();
  await configureProvider(cookie);
  const { conversationId } = await createAnsweredConversation(cookie);

  const bad = await api(`/api/conversations/${conversationId}/messages`, {
    method: "POST",
    cookie,
    body: {
      role: "assistant",
      content: "shot",
      messageId: "bad-image-1",
      images: [{ dataUrl: "https://example.com/x.png", mimeType: "image/png" }]
    }
  });
  assert.equal(bad.status, 400, bad.text);

  const huge = await api(`/api/conversations/${conversationId}/messages`, {
    method: "POST",
    cookie,
    body: {
      role: "assistant",
      content: "shot",
      messageId: "bad-image-2",
      images: [{ dataUrl: `data:image/png;base64,${"A".repeat(1700000)}`, mimeType: "image/png" }]
    }
  });
  assert.equal(huge.status, 400, huge.text);
});
