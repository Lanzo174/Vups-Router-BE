import assert from "node:assert/strict";
import { after, test } from "node:test";

process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "test-jwt-secret-with-at-least-32-characters";
process.env.ENCRYPTION_SECRET = "test-encryption-secret-with-at-least-32-chars";
process.env.RATE_LIMIT_MAX = "10000";
process.env.CHAT_RATE_LIMIT_MAX = "10000";
process.env.SETTINGS_RATE_LIMIT_MAX = "10000";
delete process.env.MONGODB_URI;
delete process.env.BREVO_API_KEY;
delete process.env.OPENROUTER_API_KEY;

const { MongoMemoryServer } = await import("mongodb-memory-server");
const mongod = await MongoMemoryServer.create();
process.env.MONGODB_URI = mongod.getUri("vupsrouter_cloudflare_settings_test");

const { default: app } = await import("./index.js");
const { default: mongoose } = await import("mongoose");
const { default: ProviderConfig } = await import("./providerConfig.js");

const server = app.listen(0, "127.0.0.1");
await new Promise(resolve => server.once("listening", resolve));
const baseURL = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  await new Promise((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
  await mongoose.disconnect();
  await mongod.stop();
});

let counter = 0;
function uniqueEmail() {
  counter += 1;
  return `cfsettings${Date.now()}-${counter}@example.com`;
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
  const cookies = response.headers.getSetCookie();
  const session = cookies.find(value => value.startsWith("vr_session="));
  return session ? session.split(";")[0] : null;
}

async function signupUser() {
  const response = await api("/api/auth/signup", {
    method: "POST",
    body: { name: "Cloudflare Settings Tester", email: uniqueEmail(), password: "correct-horse-battery", acceptTerms: true }
  });
  assert.equal(response.status, 201);
  return sessionCookie(response);
}

test("a Cloudflare Workers AI configuration saves the account scope and never returns the token", async () => {
  const cookie = await signupUser();
  const token = "cf-test-token-do-not-leak-123456";
  const save = await api("/api/settings/providers/cloudflare-workers-ai", {
    method: "PUT",
    cookie,
    body: {
      provider: "Cloudflare Workers AI",
      providerId: "cloudflare-workers-ai",
      baseUrl: "https://api.cloudflare.com/client/v4",
      accountId: "0123456789abcdef0123456789abcdef",
      apiKey: token,
      providerType: "cloudflare_workers_ai",
      model: "@cf/meta/llama-3.1-8b-instruct"
    }
  });
  assert.equal(save.status, 200, JSON.stringify(save.body));
  assert.equal(
    save.body.config.baseUrl,
    "https://api.cloudflare.com/client/v4/accounts/0123456789abcdef0123456789abcdef"
  );
  assert.equal(save.body.config.accountId, "0123456789abcdef0123456789abcdef");
  assert.equal(save.body.config.providerType, "cloudflare_workers_ai");
  assert.ok(save.body.config.apiKeyMasked && save.body.config.apiKeyMasked !== token);
  assert.doesNotMatch(JSON.stringify(save.body), /cf-test-token-do-not-leak/);

  const stored = await ProviderConfig.find({}).select("+encryptedApiKey");
  assert.doesNotMatch(JSON.stringify(stored), /cf-test-token-do-not-leak/, "the token is stored encrypted");
});

test("a Cloudflare save without an account ID is refused with the fix named", async () => {
  const cookie = await signupUser();
  const save = await api("/api/settings/providers/cloudflare-workers-ai", {
    method: "PUT",
    cookie,
    body: {
      provider: "Cloudflare Workers AI",
      providerId: "cloudflare-workers-ai",
      baseUrl: "https://api.cloudflare.com/client/v4",
      apiKey: "cf-test-token",
      providerType: "cloudflare_workers_ai",
      model: "@cf/meta/llama-3.1-8b-instruct"
    }
  });
  assert.equal(save.status, 400);
  assert.match(save.body.message, /account ID/i);
});

test("a Pollinations configuration saves and round-trips without leaking the key", async () => {
  const cookie = await signupUser();
  const key = "sk_pollinations-test-secret";
  const save = await api("/api/settings/providers/pollinations", {
    method: "PUT",
    cookie,
    body: {
      provider: "Pollinations.ai",
      providerId: "pollinations",
      baseUrl: "https://gen.pollinations.ai/v1",
      apiKey: key,
      providerType: "pollinations",
      model: "openai/gpt-5.4-nano"
    }
  });
  assert.equal(save.status, 200, JSON.stringify(save.body));
  assert.equal(save.body.config.providerType, "pollinations");
  assert.equal(save.body.config.baseUrl, "https://gen.pollinations.ai/v1");
  assert.doesNotMatch(JSON.stringify(save.body), /sk_pollinations-test-secret/);

  const stored = await ProviderConfig.find({}).select("+encryptedApiKey");
  assert.doesNotMatch(JSON.stringify(stored), /sk_pollinations-test-secret/);
});
