import assert from "node:assert/strict";
import net from "node:net";
import { after, test } from "node:test";

process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "test-jwt-secret-with-at-least-32-characters";
process.env.ENCRYPTION_SECRET = "test-encryption-secret-with-at-least-32-chars";
process.env.RATE_LIMIT_MAX = "10000";
process.env.CHAT_RATE_LIMIT_MAX = "10000";
process.env.SETTINGS_RATE_LIMIT_MAX = "10000";
delete process.env.MONGODB_URI;
delete process.env.OPENROUTER_API_KEY;
delete process.env.OLLAMA_BASE_URL;

const { MongoMemoryServer } = await import("mongodb-memory-server");
const mongod = await MongoMemoryServer.create();
process.env.MONGODB_URI = mongod.getUri("vupsrouter_combo_test");

const { default: app } = await import("./index.js");
const { default: mongoose } = await import("mongoose");
const { default: User } = await import("./user.js");
const { consumeDailyQuota } = await import("./usage.js");
const { default: ComboConfig, normalizeComboSettings, normalizeSelectedModels } = await import("./comboConfig.js");
const { runAvailabilityChecks } = await import("./comboAvailability.js");
const { COMBO_EXECUTION, classifyComboRequest, rankComboDescriptors } = await import("./comboOrchestrator.js");
const { startFakeProvider, FAKE_API_KEY, FAKE_MODELS } = await import("./testUtils/fakeProvider.js");

const fake = await startFakeProvider();
const server = app.listen(0, "127.0.0.1");
await new Promise(resolve => server.once("listening", resolve));
const baseURL = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  await new Promise((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
  await fake.close();
  await mongoose.disconnect();
  await mongod.stop();
});

let counter = 0;
function uniqueEmail() {
  counter += 1;
  return `combo${Date.now()}-${counter}@example.com`;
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
  return { status: response.status, body: json, text, headers: response.headers };
}

function sessionCookie(response) {
  const cookies = response.headers.getSetCookie?.() || [];
  const session = cookies.find(value => value.startsWith("vr_session="));
  return session ? session.split(";")[0] : null;
}

async function signupUser() {
  const email = uniqueEmail();
  const response = await api("/api/auth/signup", {
    method: "POST",
    body: { name: "Combo Tester", email, password: "correct-horse-battery", acceptTerms: true }
  });
  assert.equal(response.status, 201);
  return { cookie: sessionCookie(response), email };
}

async function saveProvider(cookie, { id, name, key = FAKE_API_KEY, models = FAKE_MODELS, baseUrl = fake.baseUrl }) {
  const response = await api(`/api/settings/providers/${id}`, {
    method: "PUT",
    cookie,
    body: {
      provider: name,
      providerId: id,
      baseUrl,
      apiKey: key,
      providerType: "openai_compatible",
      model: models[0],
      models,
      defaultModel: models[0]
    }
  });
  assert.equal(response.status, 200, response.text);
  return response.body.config;
}

async function comboState(cookie) {
  const response = await api("/api/combo", { cookie });
  assert.equal(response.status, 200, response.text);
  return response.body;
}

function modelsFor(catalog, configId, models) {
  return models.map(model => {
    const entry = catalog.models.find(row => row.kind === "saved" && row.configId === configId && row.model === model);
    assert.ok(entry, `catalog entry ${configId}/${model}`);
    return entry;
  });
}

async function selectModels(cookie, selected, settings) {
  const response = await api("/api/combo", {
    method: "PUT",
    cookie,
    body: { selected, ...(settings ? { settings } : {}) }
  });
  assert.equal(response.status, 200, response.text);
  return response.body.config;
}

function parseEvents(text) {
  const events = [];
  for (const block of text.split("\n\n")) {
    const data = block
      .split("\n")
      .filter(line => line.startsWith("data:"))
      .map(line => line.slice(5).trim())
      .join("");
    if (!data) continue;
    try {
      events.push(JSON.parse(data));
    } catch {
      /* A heartbeat or non-SSE fragment is not a run event. */
    }
  }
  return events;
}

async function runCombo(
  cookie,
  messages = [{ role: "user", content: "Explain recursion briefly." }],
  extra = {}
) {
  const response = await fetch(`${baseURL}/api/combo/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({ messages, ...extra })
  });
  const raw = await response.text();
  return { status: response.status, raw, events: parseEvents(raw) };
}

function eventOfType(events, type) {
  return events.filter(event => event.type === type);
}

function doneEvent(events) {
  return eventOfType(events, "done").at(-1) || null;
}

function errorEvent(events) {
  return eventOfType(events, "error").at(-1) || null;
}

function deltaText(events) {
  return eventOfType(events, "delta").map(event => event.content).join("");
}

const EXTRA_MODEL = "fake-model-extra";
const PERSISTED_ANSWER = `ANSWER:${FAKE_MODELS[0]}`;

function answerResponder() {
  return (body, model) => `ANSWER:${model}`;
}

function extraModel() {
  return { id: EXTRA_MODEL, name: EXTRA_MODEL, owned_by: "fake", pricing: { prompt: "0", completion: "0", request: "0" } };
}

// A signed-in account with a saved provider and a Combo selection in the given
// priority order. No availability check is run: a chat turn must work from a cold
// cache without spending probe requests.
async function comboUser({
  id = "combo-a",
  name = "Combo A",
  models = FAKE_MODELS,
  key = FAKE_API_KEY,
  settings,
  extraModels = []
} = {}) {
  fake.state.reset();
  fake.state.set({ chatResponder: answerResponder(), ...(extraModels.length > 0 ? { extraModels } : {}) });
  const { cookie, email } = await signupUser();
  await saveProvider(cookie, { id, name, key, models });
  const { catalog } = await comboState(cookie);
  const selected = modelsFor(catalog, id, models);
  const config = await selectModels(cookie, selected, settings);
  return { cookie, email, selected, config };
}

function requestedModels() {
  return fake.state.chatRequests.map(request => request.body.model);
}

// Called immediately before a run so the request log measures that run only.
function clearRequestLog() {
  assert.equal(fake.state.chatInFlight, 0, "a previous provider request is still open");
  fake.state.chatRequests.length = 0;
  fake.state.chatOverlaps.length = 0;
  fake.state.chatMaxInFlight = 0;
  fake.state.modelsRequests = 0;
}

// The hard invariant: ONE TASK = ONE ACTIVE MODEL REQUEST AT A TIME. The fake
// provider records every pair of requests that were open together, so a fan-out
// regression fails here even when the final answer still looks correct.
function assertOneAtATime() {
  assert.deepEqual(fake.state.chatOverlaps, [], "two model requests for the same task overlapped");
  assert.equal(fake.state.chatMaxInFlight, 1, "more than one model request was in flight for the task");
}

function assertNoProviderLeak(raw) {
  assert.doesNotMatch(
    raw,
    /Invalid API key provided|Simulated provider failure|Insufficient credits\.|Upstream exploded|sk-fake|sk-wrong|The model `[^`]+` does not exist/i
  );
}

function delayEveryModel(ms, models = [...FAKE_MODELS, EXTRA_MODEL]) {
  fake.state.set({ modelDelayMs: Object.fromEntries(models.map(model => [model, ms])) });
}

async function waitFor(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.ok(predicate(), "the expected state never arrived");
}

test("combo settings normalize to safe defaults and clamp input", () => {
  const settings = normalizeComboSettings({
    timeoutMs: 1,
    retries: 99,
    maxConcurrent: 0,
    maxWorkingModels: 2,
    healthTtlMs: 5,
    probeTimeoutMs: 1,
    autoAvailability: false
  });
  assert.equal(settings.timeoutMs, 5000);
  assert.equal(settings.retries, 2);
  assert.equal(settings.maxConcurrent, 1);
  assert.equal(settings.healthTtlMs, 15000);
  assert.equal(settings.probeTimeoutMs, 5000);
  assert.equal(settings.maxWorkingModels, 2);
  assert.equal(settings.autoAvailability, false);

  // Parallel collaboration is gone, so its knobs must not survive as dead
  // settings the interface could still offer.
  const defaults = normalizeComboSettings({});
  for (const removed of ["strategy", "review", "synthesizer", "minWorkingModels", "allowSingleFallback"]) {
    assert.equal(removed in defaults, false, `${removed} is no longer a Combo setting`);
    assert.equal(removed in normalizeComboSettings({ [removed]: "anything" }), false);
  }
  assert.equal(defaults.retries, 0, "a run attempts each model once unless the user asks for retries");
  assert.equal(defaults.maxWorkingModels, 4);

  const selected = normalizeSelectedModels([
    { kind: "saved", configId: "cfg", model: "model-a" },
    { kind: "saved", configId: "cfg", model: "model-a" },
    { kind: "saved", configId: "cfg", model: "" },
    { kind: "shared", model: "vendor/model" }
  ]);
  assert.equal(selected.length, 2);
  assert.equal(selected[0].key, "saved:cfg:model-a");
  assert.equal(selected[1].key, "shared:vendor/model");
});

test("selection is saved in priority order, deduplicated, and restored", async () => {
  fake.state.reset();
  const { cookie } = await signupUser();
  await saveProvider(cookie, { id: "combo-a", name: "Combo A", models: [FAKE_MODELS[0], FAKE_MODELS[1]] });
  const { catalog } = await comboState(cookie);
  const [first, second] = modelsFor(catalog, "combo-a", [FAKE_MODELS[1], FAKE_MODELS[0]]);

  const saved = await selectModels(cookie, [first, second, first], {
    maxWorkingModels: 2,
    timeoutMs: 999999,
    retries: 9
  });
  assert.equal(saved.selected.length, 2);
  assert.equal(saved.selected[0].key, first.key);
  assert.equal(saved.selected[1].key, second.key);
  assert.equal(saved.settings.maxWorkingModels, 2);
  assert.equal(saved.settings.timeoutMs, 300000);
  assert.equal(saved.settings.retries, 2);

  const restored = await comboState(cookie);
  assert.deepEqual(restored.config.selected.map(entry => entry.key), [first.key, second.key]);
  assert.equal(restored.config.settings.maxWorkingModels, 2);
});

test("availability isolates invalid credentials and never exposes provider errors", async () => {
  fake.state.reset();
  const { cookie } = await signupUser();
  await saveProvider(cookie, { id: "combo-a", name: "Combo A", models: [FAKE_MODELS[0], FAKE_MODELS[1]] });
  await saveProvider(cookie, {
    id: "combo-b",
    name: "Combo B",
    key: "sk-wrong-key",
    models: [FAKE_MODELS[2], "fake-model-ghost"]
  });
  const { catalog } = await comboState(cookie);
  const selected = [
    ...modelsFor(catalog, "combo-a", [FAKE_MODELS[0], FAKE_MODELS[1]]),
    ...modelsFor(catalog, "combo-b", [FAKE_MODELS[2], "fake-model-ghost"])
  ];
  await selectModels(cookie, selected);

  const check = await api("/api/combo/availability", { method: "POST", cookie, body: { force: true } });
  assert.equal(check.status, 200, check.text);
  const statuses = Object.fromEntries(check.body.models.map(entry => [entry.key, entry.status]));
  assert.equal(statuses[selected[0].key], "working");
  assert.equal(statuses[selected[1].key], "working");
  assert.equal(statuses[selected[2].key], "not_working");
  assert.equal(statuses[selected[3].key], "not_working");
  for (const entry of check.body.models) {
    assert.deepEqual(Object.keys(entry).sort(), ["checkedAt", "key", "status"]);
  }
  assert.doesNotMatch(check.text, /Invalid API key|\b401\b/i);

  // Fixing the second provider's key must restore the eligible model without
  // the user having to reselect anything.
  await saveProvider(cookie, {
    id: "combo-b",
    name: "Combo B",
    key: FAKE_API_KEY,
    models: [FAKE_MODELS[2], "fake-model-ghost"]
  });
  const recovered = await api("/api/combo/availability", { method: "POST", cookie, body: { force: true } });
  assert.equal(recovered.status, 200, recovered.text);
  const recoveredStatuses = Object.fromEntries(recovered.body.models.map(entry => [entry.key, entry.status]));
  assert.equal(recoveredStatuses[selected[2].key], "working");
  assert.equal(recoveredStatuses[selected[3].key], "not_working");
  assert.equal(recoveredStatuses[selected[0].key], "working");

  const restored = await comboState(cookie);
  assert.equal(restored.config.selected.length, 4);
});

// Proof 1 + 2: a healthy first model is the only model that is ever called.
test("a successful first model ends the run and no other model is requested", async () => {
  const { cookie } = await comboUser();
  delayEveryModel(250);
  clearRequestLog();

  const run = await runCombo(cookie);
  assert.equal(run.status, 200, run.raw);
  assertOneAtATime();
  assert.deepEqual(requestedModels(), [FAKE_MODELS[0]], "the second and third models must not be called at all");

  const done = doneEvent(run.events);
  assert.ok(done, run.raw);
  assert.equal(done.execution, COMBO_EXECUTION);
  assert.equal(done.attemptedCount, 1);
  assert.equal(done.attemptLimit, 3);
  assert.equal(done.selectedCount, 3);
  assert.equal(done.switches.length, 0);
  assert.equal(done.singleModel, true);
  assert.equal(done.finalModel.model, FAKE_MODELS[0]);
  assert.deepEqual(done.attempts.map(entry => [entry.attempt, entry.status]), [[1, "succeeded"]]);
  assert.equal(deltaText(run.events), `ANSWER:${FAKE_MODELS[0]}`);
  assert.equal(errorEvent(run.events), null);
  assertNoProviderLeak(run.raw);
});

// Proof 1, stated as its own regression: this test fails the moment two model
// requests for one task are open at the same time, whether or not the run answers.
test("two model requests for the same task never overlap, even across failovers", async () => {
  const { cookie } = await comboUser();
  delayEveryModel(200);
  fake.state.set({
    modelFailures: {
      [FAKE_MODELS[0]]: { status: 429, message: "Rate limit reached for this model." },
      [FAKE_MODELS[1]]: { status: 503, message: "The service is temporarily overloaded." }
    }
  });
  clearRequestLog();

  const run = await runCombo(cookie);
  assert.equal(run.status, 200, run.raw);
  assert.deepEqual(requestedModels(), FAKE_MODELS, "each candidate is asked once, in the configured order");
  assertOneAtATime();

  // The event stream is the interface's only source of truth, so it must show the
  // same serialization: at most one model open at any point, none left open.
  let open = 0;
  let peak = 0;
  for (const event of run.events) {
    if (event.type !== "model") continue;
    if (event.status === "started") {
      open += 1;
      peak = Math.max(peak, open);
    } else if (event.status === "finished" || event.status === "failed") {
      open -= 1;
    }
    assert.ok(open >= 0, "a model finished before it started");
  }
  assert.equal(peak, 1, "the interface showed two models running at once");
  assert.equal(open, 0, "a model was left running after the run ended");
  assert.ok(doneEvent(run.events), run.raw);
});

// Proof 3: HTTP 429 moves to the next configured model.
test("a rate limit switches to the next model and says why", async () => {
  const { cookie } = await comboUser();
  fake.state.set({
    modelFailures: {
      [FAKE_MODELS[0]]: { status: 429, retryAfter: 30, message: "Rate limit reached for requests." }
    }
  });
  clearRequestLog();

  const run = await runCombo(cookie);
  assertOneAtATime();
  assert.deepEqual(requestedModels(), [FAKE_MODELS[0], FAKE_MODELS[1]]);
  const done = doneEvent(run.events);
  assert.ok(done, run.raw);
  assert.equal(done.attemptedCount, 2);
  assert.equal(done.finalModel.model, FAKE_MODELS[1]);
  assert.equal(done.switches.length, 1);
  assert.equal(done.switches[0].category, "rate_limit_requests");
  assert.equal(done.switches[0].from.model, FAKE_MODELS[0]);
  assert.equal(done.switches[0].to.model, FAKE_MODELS[1]);
  assert.equal(done.switches[0].to.status, "waiting");

  const failed = eventOfType(run.events, "model").find(event => event.status === "failed");
  assert.equal(failed.willSwitch, true);
  assert.equal(failed.category, "rate_limit_requests");
  assert.match(failed.reason, /rate limit/i);
  const switching = eventOfType(run.events, "stage").filter(event => event.phase === "switching");
  assert.equal(switching.length, 1);
  assert.match(switching[0].message, /Switching to/);
  assert.equal(deltaText(run.events), `ANSWER:${FAKE_MODELS[1]}`);
  assertNoProviderLeak(run.raw);
});

// Proof 4: quota and credit exhaustion fail over even though the provider client
// calls them permanent for same-model retry purposes.
test("quota exhaustion and insufficient credits both switch models", async () => {
  const { cookie } = await comboUser();
  fake.state.set({
    modelFailures: {
      [FAKE_MODELS[0]]: { status: 402, message: "Insufficient credits." },
      [FAKE_MODELS[1]]: {
        status: 429,
        payload: { error: { message: "Request denied.", code: "insufficient_quota", type: "insufficient_quota" } }
      }
    }
  });
  clearRequestLog();

  const run = await runCombo(cookie);
  assertOneAtATime();
  assert.deepEqual(requestedModels(), FAKE_MODELS);
  const done = doneEvent(run.events);
  assert.ok(done, run.raw);
  assert.equal(done.attemptedCount, 3);
  assert.deepEqual(done.switches.map(entry => entry.category), ["quota_exhausted", "quota_exhausted"]);
  assert.deepEqual(done.attempts.map(entry => entry.category), ["quota_exhausted", "quota_exhausted", undefined]);
  assert.equal(done.finalModel.model, FAKE_MODELS[2]);
  assert.match(done.switches[0].reason, /quota or credits/i);
  assert.equal(deltaText(run.events), `ANSWER:${FAKE_MODELS[2]}`);
  assertNoProviderLeak(run.raw);
});

// Proof 5: temporary capacity and service-unavailability failures fail over.
test("temporary overload and upstream unavailability switch models", async () => {
  const { cookie } = await comboUser();
  fake.state.set({
    modelFailures: {
      [FAKE_MODELS[0]]: { status: 503, message: "The service is temporarily overloaded." },
      [FAKE_MODELS[1]]: { status: 500, message: "Internal server error." }
    }
  });
  clearRequestLog();

  const run = await runCombo(cookie);
  assertOneAtATime();
  const done = doneEvent(run.events);
  assert.ok(done, run.raw);
  assert.deepEqual(done.switches.map(entry => entry.category), ["overloaded", "upstream_unavailable"]);
  assert.equal(done.finalModel.model, FAKE_MODELS[2]);
  assert.equal(done.attemptedCount, 3);
  assertNoProviderLeak(run.raw);
});

// Proof 6: several consecutive failures still reach a working model.
test("three consecutive failures reach the fourth configured model", async () => {
  const models = [...FAKE_MODELS, EXTRA_MODEL];
  const { cookie } = await comboUser({ models, extraModels: [extraModel()] });
  fake.state.set({
    modelFailures: {
      [FAKE_MODELS[0]]: { status: 429, message: "Rate limit reached for requests." },
      [FAKE_MODELS[1]]: { status: 402, message: "Insufficient credits." },
      [FAKE_MODELS[2]]: { status: 503, message: "Temporarily at capacity." }
    }
  });
  clearRequestLog();

  const run = await runCombo(cookie);
  assertOneAtATime();
  assert.deepEqual(requestedModels(), models);
  const done = doneEvent(run.events);
  assert.ok(done, run.raw);
  assert.equal(done.attemptedCount, 4);
  assert.deepEqual(done.attempts.map(entry => entry.attempt), [1, 2, 3, 4]);
  assert.deepEqual(done.attempts.map(entry => entry.status), ["failed", "failed", "failed", "succeeded"]);
  assert.equal(done.finalModel.model, EXTRA_MODEL);
  assert.equal(done.switches.length, 3);
  assert.equal(deltaText(run.events), `ANSWER:${EXTRA_MODEL}`);
  assert.equal(eventOfType(run.events, "model").filter(entry => entry.status === "finished").length, 1);
});

// Proof 7: every candidate failing produces one clear final error, not an answer.
test("all models failing produces a clear final error and keeps the selection", async () => {
  const { cookie, selected } = await comboUser();
  fake.state.set({
    modelFailures: Object.fromEntries(FAKE_MODELS.map(model => [model, { status: 429, message: "Rate limit reached." }]))
  });
  clearRequestLog();

  const run = await runCombo(cookie);
  assertOneAtATime();
  assert.deepEqual(requestedModels(), FAKE_MODELS);
  const error = errorEvent(run.events);
  assert.ok(error, run.raw);
  assert.equal(error.code, "all_models_failed");
  assert.match(error.message, /None of your 3 tried models/);
  assert.equal(eventOfType(run.events, "error").length, 1);
  assert.equal(eventOfType(run.events, "delta").length, 0);
  assert.equal(doneEvent(run.events), null);
  assert.equal(eventOfType(run.events, "model").filter(entry => entry.status === "finished").length, 0);
  assertNoProviderLeak(run.raw);

  const restored = await comboState(cookie);
  assert.deepEqual(restored.config.selected.map(entry => entry.key), selected.map(entry => entry.key));
});

// Proof 8: an authentication failure is not a reason to burn the other models.
test("an invalid API key stops the run instead of trying every other model", async () => {
  const { cookie } = await comboUser({ key: "sk-wrong-key" });
  clearRequestLog();

  const run = await runCombo(cookie);
  assert.deepEqual(requestedModels(), [FAKE_MODELS[0]], "a rejected key must not be retried on other models");
  assert.equal(fake.state.chatMaxInFlight, 1);
  const error = errorEvent(run.events);
  assert.ok(error, run.raw);
  assert.equal(error.code, "non_retryable_failure");
  assert.match(error.message, /API key/i);
  assert.match(error.message, /stopped instead of trying another model/i);
  assert.equal(doneEvent(run.events), null);
  assert.equal(eventOfType(run.events, "delta").length, 0);
  assert.equal(eventOfType(run.events, "stage").filter(entry => entry.phase === "switching").length, 0);
  const doneAttempts = eventOfType(run.events, "model").filter(entry => entry.status === "failed");
  assert.equal(doneAttempts.length, 1);
  assert.equal(doneAttempts[0].willSwitch, false);
  assert.equal(doneAttempts[0].category, null);
  assertNoProviderLeak(run.raw);
});

test("an auth failure on one provider config falls through to a candidate on another config", async () => {
  fake.state.reset();
  fake.state.set({ chatResponder: answerResponder() });
  const { cookie } = await signupUser();
  const bad = await saveProvider(cookie, { id: "combo-bad", name: "Bad Provider", key: "sk-wrong-key", models: [FAKE_MODELS[0]] });
  const good = await saveProvider(cookie, { id: "combo-good", name: "Good Provider", models: [FAKE_MODELS[1]] });
  const { catalog } = await comboState(cookie);
  const selected = [
    ...modelsFor(catalog, bad.configId, [FAKE_MODELS[0]]),
    ...modelsFor(catalog, good.configId, [FAKE_MODELS[1]])
  ];
  await selectModels(cookie, selected);
  clearRequestLog();

  const run = await runCombo(cookie);
  assert.deepEqual(requestedModels(), [FAKE_MODELS[0], FAKE_MODELS[1]], "the good config is tried after the bad config is rejected");
  assert.match(deltaText(run.events), new RegExp(`ANSWER:${FAKE_MODELS[1]}`));
  assertNoProviderLeak(run.raw);
});

test("when every candidate fails, the error names each model and why", async () => {
  const { cookie } = await comboUser({ models: [FAKE_MODELS[0], FAKE_MODELS[1]] });
  fake.state.set({
    modelFailures: {
      [FAKE_MODELS[0]]: { status: 429, message: "Rate limit reached." },
      [FAKE_MODELS[1]]: { status: 503, message: "Temporarily overloaded." }
    }
  });
  clearRequestLog();

  const run = await runCombo(cookie);
  const error = errorEvent(run.events);
  assert.ok(error, run.raw);
  assert.equal(error.code, "all_models_failed");
  assert.match(error.message, /fake-model-mini/);
  assert.match(error.message, /fake-model-pro/);
  assert.match(error.message, /429/);
  assert.match(error.message, /503/);
  assert.equal(doneEvent(run.events), null);
  assertNoProviderLeak(run.raw);
});

test("HTTP 200 with empty content is an empty_response carrying sanitized shape diagnostics", async () => {
  const { chatCompletion } = await import("./providerClient.js");
  fake.state.reset();
  fake.state.set({ chatResponder: () => ({ content: "" }) });
  await assert.rejects(
    () => chatCompletion({
      baseUrl: fake.baseUrl,
      apiKey: FAKE_API_KEY,
      providerType: "openai_compatible",
      model: FAKE_MODELS[0],
      messages: [{ role: "user", content: "hii" }]
    }),
    error => {
      assert.equal(error.code, "empty_response");
      assert.equal(error.status, 200);
      assert.equal(error.responseShape?.finishReason, "stop");
      assert.equal(error.responseShape?.choiceCount, 1);
      assert.equal(error.responseShape?.toolCallCount, 0);
      return true;
    }
  );
});

test("HTTP 200 with tool_calls only is a valid tool-call response, not empty", async () => {
  const { chatCompletion } = await import("./providerClient.js");
  fake.state.reset();
  fake.state.set({
    chatResponder: () => ({
      toolCalls: [{ id: "call_1", name: "write_file", arguments: '{"path":"a.txt","content":"x"}' }]
    })
  });
  const result = await chatCompletion({
    baseUrl: fake.baseUrl,
    apiKey: FAKE_API_KEY,
    providerType: "openai_compatible",
    model: FAKE_MODELS[0],
    messages: [{ role: "user", content: "Write a.txt" }],
    tools: [{ type: "function", function: { name: "write_file", parameters: { type: "object", properties: {} } } }]
  });
  assert.equal(result.toolCalls.length, 1);
  assert.equal(result.toolCalls[0].function.name, "write_file");
});

test("a provider HTTP 404 for one model falls through to the next candidate", async () => {
  const { cookie } = await comboUser({ models: [FAKE_MODELS[0], FAKE_MODELS[1]] });
  fake.state.set({
    modelFailures: {
      [FAKE_MODELS[0]]: { status: 404, payload: { error: { message: "The model does not exist.", code: "model_not_found" } } }
    }
  });
  clearRequestLog();

  const run = await runCombo(cookie);
  assert.deepEqual(requestedModels(), [FAKE_MODELS[0], FAKE_MODELS[1]]);
  assert.match(deltaText(run.events), new RegExp(`ANSWER:${FAKE_MODELS[1]}`));
  assertNoProviderLeak(run.raw);
});

test("authorization, unknown model and context overflow are terminal, not failover", async () => {
  const cases = [
    { status: 403, message: "Access denied for this key.", reason: /denied access/i, terminal: true },
    {
      status: 400,
      payload: { error: { message: "This model's maximum context length is 8192 tokens.", code: "context_length_exceeded" } },
      reason: /context window/i,
      terminal: true
    }
  ];
  for (const scenario of cases) {
    const { cookie } = await comboUser();
    fake.state.set({ modelFailures: { [FAKE_MODELS[0]]: scenario } });
    clearRequestLog();

    const run = await runCombo(cookie);
    assert.deepEqual(requestedModels(), [FAKE_MODELS[0]], `${scenario.status} must not fan out`);
    const error = errorEvent(run.events);
    assert.ok(error, run.raw);
    assert.equal(error.code, "non_retryable_failure", run.raw);
    assert.match(error.message, scenario.reason);
    assert.equal(doneEvent(run.events), null);
    assert.equal(eventOfType(run.events, "stage").filter(entry => entry.phase === "switching").length, 0);
    assertNoProviderLeak(run.raw);
  }
});

// Proof 9: a malformed request is the caller's problem, not a model's.
test("an invalid request payload stops the run without failover", async () => {
  const { cookie } = await comboUser();
  fake.state.set({
    modelFailures: {
      [FAKE_MODELS[0]]: { status: 400, message: "Invalid value for temperature: expected a number." }
    }
  });
  clearRequestLog();

  const run = await runCombo(cookie);
  assert.deepEqual(requestedModels(), [FAKE_MODELS[0]]);
  const error = errorEvent(run.events);
  assert.ok(error, run.raw);
  assert.equal(error.code, "non_retryable_failure");
  assert.match(error.message, /request payload/i);
  assert.equal(doneEvent(run.events), null);
  assertNoProviderLeak(run.raw);
});

// Proof 10: every attempt receives the identical conversation, so a switch never
// loses the original message, the history or the system context.
test("every attempt sends the identical conversation and the run keeps one id", async () => {
  const { cookie } = await comboUser();
  const history = [
    { role: "user", content: "My project uses a binary tree." },
    { role: "assistant", content: "Understood - a binary tree." },
    { role: "user", content: "Now explain recursion briefly." }
  ];
  fake.state.set({
    modelFailures: {
      [FAKE_MODELS[0]]: { status: 429, message: "Rate limit reached for requests." },
      [FAKE_MODELS[1]]: { status: 503, message: "Temporarily overloaded." }
    }
  });
  clearRequestLog();

  const run = await runCombo(cookie, history);
  assertOneAtATime();
  assert.equal(fake.state.chatRequests.length, 3);
  for (const request of fake.state.chatRequests) {
    assert.deepEqual(request.body.messages, history, "a switched model must receive the same task and history");
    assert.equal(request.body.stream, false);
  }
  const meta = eventOfType(run.events, "meta")[0];
  const done = doneEvent(run.events);
  assert.ok(done, run.raw);
  assert.equal(meta.execution, COMBO_EXECUTION);
  assert.equal(done.conversationId, meta.conversationId);
  assert.equal(done.runId, eventOfType(run.events, "run")[0].runId);
  assert.equal(done.finalModel.model, FAKE_MODELS[2]);
  assert.equal(deltaText(run.events), `ANSWER:${FAKE_MODELS[2]}`);

  const stored = await api(`/api/conversations/${meta.conversationId}`, { cookie });
  assert.equal(stored.status, 200, stored.text);
  assert.deepEqual(
    stored.body.conversation.messages.map(message => [message.role, message.content]),
    [...history.map(message => [message.role, message.content]), ["assistant", `ANSWER:${FAKE_MODELS[2]}`]]
  );
});

// Proof 11: cancellation stops the run before the next candidate is contacted.
test("cancelling a run stops it before the next model is attempted", async () => {
  const { cookie } = await comboUser();
  fake.state.set({
    modelDelayMs: { [FAKE_MODELS[0]]: 1200 },
    modelFailures: { [FAKE_MODELS[0]]: { status: 429, message: "Rate limit reached." } }
  });
  clearRequestLog();

  const controller = new AbortController();
  let seen = "";
  const response = await fetch(`${baseURL}/api/combo/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({ messages: [{ role: "user", content: "Write a long essay." }] }),
    signal: controller.signal
  });
  const reading = (async () => {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      seen += decoder.decode(value, { stream: true });
    }
  })().catch(error => assert.equal(error.name, "AbortError"));

  // Cancel while the first model is genuinely in flight, not before it is asked:
  // the next candidate must never be contacted after the user stops the run.
  await waitFor(() => fake.state.chatInFlight === 1 && seen.includes('"status":"started"'));
  controller.abort();
  await reading;

  assert.equal(seen.includes('"type":"done"'), false, "a cancelled run must not report success");
  assert.ok(seen.includes('"type":"meta"'));

  await new Promise(resolve => setTimeout(resolve, 1500));
  assert.deepEqual(requestedModels(), [FAKE_MODELS[0]], "cancellation must not start the next model");
  assert.equal(fake.state.chatInFlight, 0, "the cancelled provider request was left open");
  assert.deepEqual(fake.state.chatOverlaps, []);

  const list = await api("/api/conversations", { cookie });
  assert.deepEqual(list.body.conversations, [], "a cancelled run stores no answer");

  fake.state.set({ modelDelayMs: {}, modelFailures: {} });
  const afterCancel = await runCombo(cookie);
  assert.ok(doneEvent(afterCancel.events), afterCancel.raw);
  assert.equal(deltaText(afterCancel.events), `ANSWER:${FAKE_MODELS[0]}`);
});

// Proof 12: a turn costs exactly the requests it reports - no probes, no drafts,
// no review, no synthesis, and no second execution of the same task.
test("a successful turn spends exactly one request and no hidden model work", async () => {
  const { cookie } = await comboUser();
  clearRequestLog();

  const run = await runCombo(cookie);
  assert.ok(doneEvent(run.events), run.raw);
  assert.equal(fake.state.chatRequests.length, 1, "one answer must cost one provider request");
  assert.equal(fake.state.modelsRequests, 0, "a chat turn must not discover or probe models");
  for (const request of fake.state.chatRequests) {
    assert.equal(
      request.body.messages.some(message => message.content === "Reply with the single word OK."),
      false,
      "the availability probe must never run inside a chat turn"
    );
  }
  assert.doesNotMatch(run.raw, /"phase":"(checking|drafting|reviewing|synthesizing)"/);
  assert.doesNotMatch(run.raw, /You compare independent answers|synthesis stage of Vups Combo AI/i);
  const done = doneEvent(run.events);
  assert.equal("review" in done, false);
  assert.equal("synthesis" in done, false);
  assert.equal("results" in done, false);
  assert.equal(done.finalChars, deltaText(run.events).length);

  // A failing cycle still asks each configured model exactly once.
  fake.state.set({
    modelFailures: Object.fromEntries(FAKE_MODELS.map(model => [model, { status: 429, message: "Rate limit reached." }]))
  });
  clearRequestLog();
  const failed = await runCombo(cookie);
  assert.equal(errorEvent(failed.events).code, "all_models_failed");
  assert.deepEqual(requestedModels(), FAKE_MODELS);
  assert.equal(fake.state.chatRequests.length, 3);
  assertOneAtATime();
});

// Proof 13: the interface can distinguish waiting, running, switching, success
// and exhaustion, and never claims an answer that was not received.
test("the event stream reports waiting, running, switching and the real winner", async () => {
  const { cookie } = await comboUser();
  fake.state.set({
    modelFailures: { [FAKE_MODELS[0]]: { status: 429, message: "Rate limit reached for requests." } }
  });
  clearRequestLog();

  const run = await runCombo(cookie);
  const pool = eventOfType(run.events, "pool")[0];
  assert.equal(pool.active.length, 3);
  assert.equal(pool.attemptLimit, 3);
  assert.ok(pool.active.every(entry => entry.status === "waiting"), "no model may be shown as drafting before it is asked");
  assert.deepEqual(pool.active.map(entry => entry.model), FAKE_MODELS);
  assert.equal("excluded" in pool, false);

  const started = eventOfType(run.events, "model").filter(entry => entry.status === "started");
  assert.deepEqual(started.map(entry => entry.attempt), [1, 2]);
  assert.deepEqual(started.map(entry => entry.model), [FAKE_MODELS[0], FAKE_MODELS[1]]);
  assert.ok(started.every(entry => entry.total === 3));

  const finished = eventOfType(run.events, "model").filter(entry => entry.status === "finished");
  assert.equal(finished.length, 1, "exactly one model may be reported as answering");
  assert.equal(finished[0].model, FAKE_MODELS[1]);
  assert.equal(finished[0].attempt, 2);
  assert.ok(finished[0].chars > 0);

  const stages = eventOfType(run.events, "stage").map(entry => entry.phase);
  assert.deepEqual(stages, ["starting", "switching", "finalizing"]);
  const done = doneEvent(run.events);
  assert.ok(done, run.raw);
  assert.equal(done.finalModel.model, finished[0].model);
  assert.equal(done.attemptedCount, 2);
  assert.equal(done.singleModel, false);
  assert.equal("strategy" in done, false);
  assert.equal(deltaText(run.events), `ANSWER:${FAKE_MODELS[1]}`);
});

// Proof 14: two independent tasks may run at once, but they never share a request,
// a prompt or a conversation. The deliberate cross-task overlap here is also the
// positive control for the overlap detector used by every sequential assertion.
test("concurrent independent tasks stay isolated from each other", async () => {
  const alpha = await comboUser({ id: "combo-alpha", name: "Combo Alpha" });
  const beta = await comboUser({ id: "combo-beta", name: "Combo Beta", models: [FAKE_MODELS[1], FAKE_MODELS[0]] });
  delayEveryModel(400);
  clearRequestLog();

  const [first, second] = await Promise.all([
    runCombo(alpha.cookie, [{ role: "user", content: "Alpha task question." }]),
    runCombo(beta.cookie, [{ role: "user", content: "Beta task question." }])
  ]);
  assert.ok(doneEvent(first.events), first.raw);
  assert.ok(doneEvent(second.events), second.raw);
  assert.equal(fake.state.chatMaxInFlight, 2, "the detector must see two independent tasks running together");
  assert.equal(fake.state.chatRequests.length, 2, "each task still costs exactly one request");
  assert.deepEqual(
    fake.state.chatRequests.map(request => request.body.messages.at(-1).content).sort(),
    ["Alpha task question.", "Beta task question."]
  );
  assert.deepEqual(requestedModels().sort(), [FAKE_MODELS[0], FAKE_MODELS[1]].sort());

  const firstId = doneEvent(first.events).conversationId;
  const secondId = doneEvent(second.events).conversationId;
  assert.notEqual(firstId, secondId);
  assert.equal(deltaText(first.events), `ANSWER:${FAKE_MODELS[0]}`);
  assert.equal(deltaText(second.events), `ANSWER:${FAKE_MODELS[1]}`);

  const denied = await api(`/api/conversations/${firstId}`, { cookie: beta.cookie });
  assert.equal(denied.status, 404, denied.text);
  const own = await api(`/api/conversations/${firstId}`, { cookie: alpha.cookie });
  assert.deepEqual(own.body.conversation.messages.map(message => message.content), ["Alpha task question.", `ANSWER:${FAKE_MODELS[0]}`]);
});

test("combo brain classifies requests and ranks by verified capability metadata", async () => {
  assert.equal(classifyComboRequest("hii").coding, false);
  assert.equal(classifyComboRequest("Write a Python function and fix this bug:\n```py\nx(\n```").coding, true);
  assert.equal(classifyComboRequest("Explain why the sky is blue, step by step").reasoning, true);
  assert.equal(classifyComboRequest("Generate a photorealistic red sports car").imageGeneration, true);
  assert.equal(classifyComboRequest("Generate a Car Look like a Real one!").imageGeneration, true);
  assert.equal(classifyComboRequest("anything", { hasTools: true }).computerUse, true);
  assert.equal(classifyComboRequest("describe this picture", { hasImages: true }).imageUnderstanding, true);

  const cf = { key: "cf", providerType: "cloudflare_workers_ai", vision: false, kind: "saved" };
  const nativeTools = { key: "native", providerType: "openai_compatible", vision: false, kind: "saved", capabilities: { tools: true } };
  const noTools = { key: "notools", providerType: "openai_compatible", vision: false, kind: "saved", capabilities: { tools: false } };
  const coder = { key: "coder", providerType: "openai_compatible", vision: false, kind: "saved", capabilities: { coding: true, tools: true }, contextLength: 131072 };
  const visionModel = { key: "vision", providerType: "openai_compatible", vision: true, kind: "saved" };
  const dead = { key: "dead", providerType: "openai_compatible", vision: true, kind: "saved", available: false, capabilities: { tools: true, coding: true } };

  const forTools = rankComboDescriptors([cf, noTools, nativeTools], classifyComboRequest("open the app and click it", { hasTools: true }));
  assert.deepEqual(forTools.map(d => d.key), ["native", "cf", "notools"]);

  const forCoding = rankComboDescriptors([cf, nativeTools, coder], classifyComboRequest("debug this python code"));
  assert.equal(forCoding[0].key, "coder");

  const forVision = rankComboDescriptors([nativeTools, visionModel, dead], classifyComboRequest("what is in this image", { hasImages: true }));
  assert.equal(forVision[0].key, "vision");
  assert.equal(forVision.at(-1).key, "dead", "unavailable models rank last regardless of declared capabilities");

  const plain = [{ key: "a" }, { key: "b" }, { key: "c" }];
  assert.deepEqual(rankComboDescriptors(plain, classifyComboRequest("hii")).map(d => d.key), ["a", "b", "c"]);
});

test("every eligible model is in the fallback chain (no artificial working-pool cap)", async () => {
  const { cookie } = await comboUser({ settings: { maxWorkingModels: 2 } });
  clearRequestLog();

  const run = await runCombo(cookie);
  const done = doneEvent(run.events);
  assert.ok(done, run.raw);
  assert.equal(done.attemptLimit, 3, "the attempt list covers every eligible configured model");
  assert.equal(done.selectedCount, 3);
  assert.equal(done.deferredCount, 0);
  assert.equal(done.deferred.length, 0);
  assert.deepEqual(requestedModels(), [FAKE_MODELS[0]], "the first model still answers first and alone");
  assertOneAtATime();
});

test("a chat turn never probes, even with a cold availability cache", async () => {
  const { cookie } = await comboUser();
  clearRequestLog();

  const run = await runCombo(cookie);
  assert.ok(doneEvent(run.events), run.raw);
  assert.equal(fake.state.chatRequests.length, 1);
  assert.equal(fake.state.modelsRequests, 0);
  assert.equal(fake.state.keyRequests, 0);

  // The explicit diagnostic endpoint is still allowed to check several models;
  // it is a user action, not part of a task.
  const check = await api("/api/combo/availability", { method: "POST", cookie, body: { force: true } });
  assert.equal(check.status, 200, check.text);
  assert.equal(check.body.models.length, 3);
  assert.ok(check.body.models.every(entry => entry.status === "working"));
});

test("the existing retry preference stays bounded and never overlaps models", async () => {
  const { cookie } = await comboUser({ settings: { retries: 2 } });
  fake.state.set({
    modelFailures: { [FAKE_MODELS[0]]: { status: 503, remaining: 2, message: "Temporarily overloaded." } }
  });
  clearRequestLog();

  const run = await runCombo(cookie);
  assertOneAtATime();
  assert.deepEqual(requestedModels(), [FAKE_MODELS[0], FAKE_MODELS[0], FAKE_MODELS[0]]);
  const done = doneEvent(run.events);
  assert.ok(done, run.raw);
  assert.equal(done.attemptedCount, 1, "a same-model retry is not a new failover attempt");
  assert.equal(done.switches.length, 0);
  assert.equal(done.finalModel.model, FAKE_MODELS[0]);
});

test("a model that keeps failing is attempted at most once per retry budget, then left", async () => {
  const { cookie } = await comboUser({ settings: { retries: 2 } });
  fake.state.set({
    modelFailures: { [FAKE_MODELS[0]]: { status: 429, message: "Rate limit reached for requests." } }
  });
  clearRequestLog();

  const run = await runCombo(cookie);
  assertOneAtATime();
  assert.deepEqual(requestedModels(), [FAKE_MODELS[0], FAKE_MODELS[0], FAKE_MODELS[0], FAKE_MODELS[1]]);
  const done = doneEvent(run.events);
  assert.ok(done, run.raw);
  assert.equal(done.attemptedCount, 2);
  assert.equal(done.switches.length, 1);
  assert.equal(done.finalModel.model, FAKE_MODELS[1]);
});

test("an empty answer is never reported as a successful model", async () => {
  const { cookie } = await comboUser();
  fake.state.set({ chatResponder: (body, model) => (model === FAKE_MODELS[0] ? "   " : `ANSWER:${model}`) });
  clearRequestLog();

  const run = await runCombo(cookie);
  assertOneAtATime();
  assert.deepEqual(requestedModels(), [FAKE_MODELS[0], FAKE_MODELS[1]]);
  const done = doneEvent(run.events);
  assert.ok(done, run.raw);
  assert.equal(done.attempts[0].status, "failed");
  assert.equal(done.attempts[0].category, "empty_response");
  assert.equal(done.finalModel.model, FAKE_MODELS[1]);
  assert.equal(deltaText(run.events), `ANSWER:${FAKE_MODELS[1]}`);
});

test("a disabled Combo or an empty selection fails before any provider request", async () => {
  const { cookie } = await comboUser();
  const messages = [{ role: "user", content: "Anything." }];
  await api("/api/combo", { method: "PUT", cookie, body: { enabled: false } });
  clearRequestLog();
  const disabled = await api("/api/combo/chat", { method: "POST", cookie, body: { messages } });
  assert.equal(disabled.status, 403, disabled.text);
  assert.equal(disabled.body.code, "combo_disabled");

  await api("/api/combo", { method: "PUT", cookie, body: { enabled: true, selected: [] } });
  const empty = await api("/api/combo/chat", { method: "POST", cookie, body: { messages } });
  assert.equal(empty.status, 400, empty.text);
  assert.equal(empty.body.code, "no_models_selected");
  assert.equal(fake.state.chatRequests.length, 0);
});

test("availability checks can be cancelled without corrupting the saved statuses", async () => {
  const { cookie, email } = await comboUser({ models: FAKE_MODELS.slice(0, 2) });
  fake.state.set({ chatDelayMs: 400 });

  const user = await User.findOne({ email }).lean();
  const config = await ComboConfig.findOne({ userId: user._id });
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 40);
  const result = await runAvailabilityChecks({
    userId: user._id,
    config,
    force: true,
    signal: controller.signal
  });
  assert.equal(result.models.length, 2);
  assert.ok(result.models.every(entry => entry.status === "unknown"));

  fake.state.set({ chatDelayMs: 0 });
  const health = await api("/api/combo", { cookie });
  assert.equal(health.status, 200);
});

test("ten configured models fail over sequentially, max concurrency = 1, first success stops execution", async () => {
  const EXTRA_MODEL_TEMPLATE = "extra-model-";
  const tenModels = Array.from({ length: 9 }, (_, i) => `${EXTRA_MODEL_TEMPLATE}${i + 1}`).concat([FAKE_MODELS[0]]);
  const extraModelEntries = Array.from({ length: 9 }, (_, i) => ({
    id: `${EXTRA_MODEL_TEMPLATE}${i + 1}`,
    name: `${EXTRA_MODEL_TEMPLATE}${i + 1}`,
    owned_by: "fake",
    pricing: { prompt: "0", completion: "0", request: "0" }
  }));

  fake.state.reset();
  fake.state.set({
    extraModels: extraModelEntries,
    chatResponder: (body, model) => `ANSWER:${model}`
  });

  const { cookie } = await signupUser();
  await saveProvider(cookie, { id: "10model-provider", name: "10 Model Provider", key: FAKE_API_KEY, models: tenModels });

  const { catalog } = await comboState(cookie);
  const selected = tenModels.map(model => {
    const entry = catalog.models.find(row => row.kind === "saved" && row.model === model);
    assert.ok(entry, `catalog entry for ${model}`);
    return entry;
  });

  const config = await selectModels(cookie, selected, { maxWorkingModels: 10, timeoutMs: 30000, retries: 0 });
  assert.equal(config.settings.maxWorkingModels, 10, "the ceiling admits a 10-model attempt list");

  // First 9 models fail with rate limits, 10th succeeds
  const failingModels = tenModels.slice(0, 9);
  fake.state.set({
    modelFailures: Object.fromEntries(failingModels.map(model => [
      model,
      { status: 429, message: "Rate limit reached." }
    ]))
  });

  clearRequestLog();

  const run = await runCombo(cookie);
  assert.equal(run.status, 200, run.raw);

  const done = doneEvent(run.events);
  assert.ok(done, "should reach a done event");
  assert.equal(done.attemptedCount, 10, "all 10 models should be attempted");
  assert.equal(done.finalModel.model, FAKE_MODELS[0], "tenth model should answer");
  assert.equal(done.switches.length, 9, "nine switches between models");

  // Verify exact execution order
  const actualModels = requestedModels();
  assert.deepEqual(actualModels, tenModels, "exact sequential order preserved");

  // Verify no overlaps occurred
  assertOneAtATime();

  // Verify event stream shows correct switching phases
  const stagePhases = eventOfType(run.events, "stage").map(e => e.phase);
  assert.ok(stagePhases.includes("starting"), "must have starting phase");
  assert.ok(stagePhases.includes("switching"), "must have switching phases");
  assert.ok(stagePhases.includes("finalizing"), "must have finalizing phase");

  const modelStarted = eventOfType(run.events, "model").filter(e => e.status === "started");
  assert.equal(modelStarted.length, 10, "all 10 models must show started");

  const modelFinished = eventOfType(run.events, "model").filter(e => e.status === "finished");
  assert.equal(modelFinished.length, 1, "only tenth model shows finished");

  const modelFailed = eventOfType(run.events, "model").filter(e => e.status === "failed");
  assert.equal(modelFailed.length, 9, "first nine models show failed");

  // All failures must be rate_limit_requests category
  const failedCategories = modelFailed.map(e => e.category).sort((a, b) => a.localeCompare(b));
  assert.deepEqual(failedCategories, Array(9).fill("rate_limit_requests"));

  // Delta content comes only from the tenth model
  assert.equal(deltaText(run.events), `ANSWER:${FAKE_MODELS[0]}`);
});

// A Combo turn is sent from the chat composer, so it has to land in the same
// reloadable history as a single-model answer. These run against the real route,
// a real database and the fake provider - no mocked persistence layer.
async function workingComboUser() {
  return comboUser({ id: "combo-p", name: "Combo P", models: FAKE_MODELS.slice(0, 2) });
}

test("a Combo answer is written to the conversation the chat reloads", async () => {
  const { cookie } = await workingComboUser();
  const assistantMessageId = String(new mongoose.Types.ObjectId());
  clearRequestLog();

  const run = await runCombo(cookie, [{ role: "user", content: "Explain recursion briefly." }], {
    assistantMessageId
  });
  assert.equal(run.status, 200, run.raw);
  const meta = eventOfType(run.events, "meta")[0];
  assert.ok(meta, run.raw);
  assert.ok(mongoose.isValidObjectId(meta.conversationId), "the chat needs an id before the first delta");
  assert.equal(meta.messageId, assistantMessageId);
  assert.equal(eventOfType(run.events, "delta").length > 0, true);
  assert.equal(eventOfType(run.events, "error").length, 0);
  const done = doneEvent(run.events);
  assert.equal(done.conversationId, meta.conversationId, "one conversation id for the whole turn");
  assert.equal(eventOfType(run.events, "meta").length, 1);
  assert.equal(eventOfType(run.events, "done").length, 1);

  const history = await api(`/api/conversations/${meta.conversationId}`, { cookie });
  assert.equal(history.status, 200, history.text);
  assert.deepEqual(
    history.body.conversation.messages.map(message => [message.role, message.content]),
    [
      ["user", "Explain recursion briefly."],
      ["assistant", PERSISTED_ANSWER]
    ]
  );
  assert.equal(history.body.conversation.messages[1].messageId, assistantMessageId);
  assert.equal(history.body.conversation.title, "Explain recursion briefly.");
});

test("a follow-up Combo turn appends to the same conversation", async () => {
  const { cookie } = await workingComboUser();
  const first = await runCombo(cookie, [{ role: "user", content: "First question." }]);
  const conversationId = eventOfType(first.events, "meta")[0].conversationId;
  assert.ok(doneEvent(first.events), first.raw);
  clearRequestLog();

  const history = [
    { role: "user", content: "First question." },
    { role: "assistant", content: PERSISTED_ANSWER },
    { role: "user", content: "Second question." }
  ];
  const second = await runCombo(cookie, history, { conversationId });
  assert.ok(doneEvent(second.events), second.raw);
  assert.equal(eventOfType(second.events, "meta")[0].conversationId, conversationId, "a known chat keeps its id");
  assert.equal(fake.state.chatRequests.length, 1, "the follow-up is one request, not a replay of the turn");
  assert.deepEqual(fake.state.chatRequests[0].body.messages, history);

  const stored = await api(`/api/conversations/${conversationId}`, { cookie });
  assert.deepEqual(
    stored.body.conversation.messages.map(message => message.role),
    ["user", "assistant", "user", "assistant"]
  );
  assert.equal(stored.body.conversation.messages[0].content, "First question.");
  assert.equal(stored.body.conversation.messages[2].content, "Second question.");

  const list = await api("/api/conversations", { cookie });
  assert.equal(list.body.conversations.length, 1, "the follow-up did not open a second chat");
});

test("another user's conversation id starts a fresh conversation instead of writing into it", async () => {
  const owner = await workingComboUser();
  const ownerRun = await runCombo(owner.cookie, [{ role: "user", content: "Owner question." }]);
  const conversationId = eventOfType(ownerRun.events, "meta")[0].conversationId;
  assert.ok(doneEvent(ownerRun.events), ownerRun.raw);

  const stranger = await workingComboUser();
  const stolen = await runCombo(stranger.cookie, [{ role: "user", content: "Stranger question." }], {
    conversationId
  });
  const strangerMeta = eventOfType(stolen.events, "meta")[0];
  assert.ok(strangerMeta, stolen.raw);
  assert.notEqual(strangerMeta.conversationId, conversationId, "a foreign id cannot select someone else's chat");

  const denied = await api(`/api/conversations/${conversationId}`, { cookie: stranger.cookie });
  assert.equal(denied.status, 404, denied.text);

  const untouched = await api(`/api/conversations/${conversationId}`, { cookie: owner.cookie });
  assert.equal(untouched.status, 200, untouched.text);
  assert.deepEqual(
    untouched.body.conversation.messages.map(message => message.content),
    ["Owner question.", PERSISTED_ANSWER]
  );

  const own = await api(`/api/conversations/${strangerMeta.conversationId}`, { cookie: stranger.cookie });
  assert.equal(own.status, 200, own.text);
  assert.equal(own.body.conversation.messages[0].content, "Stranger question.");
});

test("a run that produced no answer stores no conversation", async () => {
  const { cookie } = await comboUser({ id: "combo-dead", name: "Combo Dead", key: "sk-wrong-key", models: [FAKE_MODELS[0]] });
  const conversationId = String(new mongoose.Types.ObjectId());
  clearRequestLog();

  const run = await runCombo(cookie, [{ role: "user", content: "Anything." }], { conversationId });
  assert.equal(eventOfType(run.events, "error").length, 1, run.raw);
  assert.equal(doneEvent(run.events), null);
  assert.equal(fake.state.chatRequests.length, 1);

  const list = await api("/api/conversations", { cookie });
  assert.equal(list.status, 200, list.text);
  assert.deepEqual(list.body.conversations, [], "a failed run must not leave an empty chat behind");
  const missing = await api(`/api/conversations/${conversationId}`, { cookie });
  assert.equal(missing.status, 404, missing.text);
});

// ─── Phase 5 gaps: the transport failures failover has to survive ────────────
//
// The proofs above move on the provider's own refusal — a 429, a 402, a 500. A
// split deployment adds failures that never arrive as a status line: a model that
// stops answering, a peer whose port is closed, and a retry that must stay inside
// one model instead of reaching two at once. Those are the cases here.

test("a model that stops answering fails over when its attempt deadline expires", async () => {
  const { cookie } = await comboUser({ settings: { timeoutMs: 5000 } });
  // Only the first candidate hangs. The deadline is the orchestrator's own
  // AbortSignal, whose floor is 5s, so this test pays that wait once and proves
  // the expiry is read as a temporary failure rather than as a stalled run.
  fake.state.set({ modelDelayMs: { [FAKE_MODELS[0]]: 8000 } });
  clearRequestLog();

  const run = await runCombo(cookie);
  assert.equal(run.status, 200, run.raw);
  assert.deepEqual(requestedModels(), [FAKE_MODELS[0], FAKE_MODELS[1]]);
  assertOneAtATime();

  const failed = eventOfType(run.events, "model").find(event => event.status === "failed");
  assert.ok(failed, run.raw);
  assert.equal(failed.category, "timeout");
  assert.equal(failed.willSwitch, true);
  assert.match(failed.reason, /timed out/i);
  const done = doneEvent(run.events);
  assert.ok(done, run.raw);
  assert.equal(done.attemptedCount, 2);
  assert.equal(done.finalModel.model, FAKE_MODELS[1]);
  assert.deepEqual(done.switches.map(entry => entry.category), ["timeout"]);
  assert.equal(deltaText(run.events), `ANSWER:${FAKE_MODELS[1]}`);
  assertNoProviderLeak(run.raw);
});

test("a provider whose port is closed fails over to the next model, transport and all", async () => {
  // A listener opened on an ephemeral port and then closed: the address is
  // syntactically perfect and nothing answers it. This is the failure no status
  // code can describe, so the classification has to come from the socket itself.
  const listener = net.createServer();
  await new Promise(resolve => listener.listen(0, "127.0.0.1", resolve));
  const deadPort = listener.address().port;
  await new Promise(resolve => listener.close(resolve));

  fake.state.reset();
  fake.state.set({ chatResponder: answerResponder() });
  const { cookie } = await signupUser();
  await saveProvider(cookie, {
    id: "combo-dead-port",
    name: "Combo Dead Port",
    models: ["ghost-model"],
    baseUrl: `http://127.0.0.1:${deadPort}/v1`
  });
  await saveProvider(cookie, { id: "combo-a", name: "Combo A", models: FAKE_MODELS });
  const { catalog } = await comboState(cookie);
  const dead = modelsFor(catalog, "combo-dead-port", ["ghost-model"]);
  const live = modelsFor(catalog, "combo-a", FAKE_MODELS);
  await selectModels(cookie, [...dead, ...live]);
  clearRequestLog();

  const run = await runCombo(cookie);
  assert.equal(run.status, 200, run.raw);
  // The refused address never reaches the fake provider's log — that is the point of
  // it — so the evidence that the first candidate was really attempted is the event
  // stream below. What the log proves is the other half: one request to the model it
  // moved on to, and no second try at the dead one.
  assert.deepEqual(
    requestedModels(),
    [FAKE_MODELS[0]],
    "an unreachable provider must cost the live model exactly one request"
  );
  assertOneAtATime();

  const failed = eventOfType(run.events, "model").find(event => event.status === "failed");
  assert.ok(failed, run.raw);
  assert.equal(failed.model, "ghost-model", "the dead provider's model was not the first attempt");
  assert.equal(failed.attempt, 1);
  assert.equal(failed.category, "network_error");
  assert.equal(failed.willSwitch, true);
  assert.match(failed.reason, /could not be reached/i);
  const done = doneEvent(run.events);
  assert.ok(done, run.raw);
  assert.equal(done.attemptedCount, 2);
  assert.deepEqual(done.switches.map(entry => entry.category), ["network_error"]);
  assert.equal(done.finalModel.model, FAKE_MODELS[0]);
  assert.equal(deltaText(run.events), `ANSWER:${FAKE_MODELS[0]}`);
  assertNoProviderLeak(run.raw);
});

test("HTTP 422 is the request's own fault, so no other model is asked", async () => {
  const { cookie } = await comboUser();
  fake.state.set({
    modelFailures: {
      [FAKE_MODELS[0]]: { status: 422, message: "Unprocessable Request Entity: bad message schema." }
    }
  });
  clearRequestLog();

  const run = await runCombo(cookie);
  assert.deepEqual(requestedModels(), [FAKE_MODELS[0]], "a malformed request must not fan out to the next model");
  const error = errorEvent(run.events);
  assert.ok(error, run.raw);
  assert.equal(error.code, "non_retryable_failure");
  assert.match(error.message, /request payload/i);
  assert.match(error.message, /stopped instead of trying another model/i);
  assert.equal(doneEvent(run.events), null);
  assert.equal(eventOfType(run.events, "delta").length, 0);
  assert.equal(eventOfType(run.events, "stage").filter(entry => entry.phase === "switching").length, 0);
  const failed = eventOfType(run.events, "model").find(entry => entry.status === "failed");
  assert.equal(failed.category, null);
  assert.equal(failed.willSwitch, false);
  assertNoProviderLeak(run.raw);
});

test("a same-model retry stays inside its model and never opens a second request", async () => {
  const { cookie } = await comboUser({ settings: { retries: 2 } });
  // Two refusals then an answer, all on the first candidate. The retry budget
  // belongs to that model: what must never happen is the next candidate starting
  // while this one is still being retried, or one model being asked twice for a
  // single attempt.
  fake.state.set({
    modelFailures: {
      [FAKE_MODELS[0]]: { status: 429, remaining: 2, message: "Rate limit reached for requests." }
    }
  });
  clearRequestLog();

  const run = await runCombo(cookie);
  assert.equal(run.status, 200, run.raw);
  assert.deepEqual(
    requestedModels(),
    [FAKE_MODELS[0], FAKE_MODELS[0], FAKE_MODELS[0]],
    "the retry budget left its model or one attempt cost two provider calls"
  );
  assertOneAtATime();

  const done = doneEvent(run.events);
  assert.ok(done, run.raw);
  assert.equal(done.attemptedCount, 1, "a retry inside one model is not another model attempted");
  assert.equal(done.switches.length, 0);
  assert.equal(done.finalModel.model, FAKE_MODELS[0]);
  assert.equal(eventOfType(run.events, "model").filter(entry => entry.status === "started").length, 1);
  assert.equal(deltaText(run.events), `ANSWER:${FAKE_MODELS[0]}`);
  assertNoProviderLeak(run.raw);
});

// ─── Production-readiness pass after the main/executor split ─────────────────
//
// The proofs above cover what a provider answers. A split deployment adds failures
// that never come from the model: a credential the runner cannot decrypt, a cancel
// that lands between two attempts, a history read that dies while the answer is
// being handed over, and the question of whether a Combo turn is allowed to create
// task work or tool calls at all. Each test below is one of those cases.

const { activeSlotCount } = await import("./usage.js");
const { default: Task } = await import("./task.js");
const { default: ProviderConfig } = await import("./providerConfig.js");
const { default: Conversation } = await import("./conversation.js");

// The server's own close event lands just after the client sees the end of the
// stream, so a slot assertion that read the counter synchronously would race the
// release. A leaked slot never returns to zero, so this still fails a real leak.
async function slotReleased(userId, label) {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && activeSlotCount(userId) !== 0) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(activeSlotCount(userId), 0, label);
}

// Requirement 3, in the shape the split deployment actually produced: the key is
// unreadable before any HTTP exchange, so no model is asked and no other model is
// allowed to cover for it.
test("a stored key the server cannot decrypt stops the run without failover", async () => {
  const { cookie, email } = await comboUser();
  const user = await User.findOne({ email }).lean();
  await ProviderConfig.updateOne(
    { userId: user._id, configId: "combo-a" },
    { $set: { encryptedApiKey: "v2:000000000000:AAAAAAAAAAAAAAAA:AAAAAAAAAAAAAAAA:AAAAAAAAAAAAAAAA" } }
  );
  clearRequestLog();

  const run = await runCombo(cookie);
  assert.equal(fake.state.chatRequests.length, 0, "an unreadable key must not reach any provider");
  const error = errorEvent(run.events);
  assert.ok(error, run.raw);
  assert.equal(error.code, "non_retryable_failure");
  assert.match(error.message, /could not be read/i);
  assert.equal(doneEvent(run.events), null);
  assert.equal(eventOfType(run.events, "stage").filter(entry => entry.phase === "switching").length, 0);
  const failed = eventOfType(run.events, "model");
  assert.deepEqual(failed.map(entry => entry.status), ["started", "failed"], "the run stops at the first candidate, so no second model is contacted");
  assert.equal(failed[1].willSwitch, false);
  assertNoProviderLeak(run.raw);

  const restored = await comboState(cookie);
  assert.equal(restored.config.selected.length, 3, "a stopped run keeps the selection");
});

// Requirement 5 in the window the first cancellation test does not cover: the run
// has already given up on the model and is sitting in the backoff before the retry
// or the next candidate.
test("cancelling during a same-model retry backoff stops every later attempt", async () => {
  const { cookie } = await comboUser({ settings: { retries: 1 } });
  fake.state.set({ modelFailures: { [FAKE_MODELS[0]]: { status: 429, message: "Rate limit reached for requests." } } });
  clearRequestLog();

  const controller = new AbortController();
  let seen = "";
  const response = await fetch(`${baseURL}/api/combo/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({ messages: [{ role: "user", content: "Write a long essay." }] }),
    signal: controller.signal
  });
  const reading = (async () => {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      seen += decoder.decode(value, { stream: true });
    }
  })().catch(error => assert.equal(error.name, "AbortError"));

  await waitFor(() => fake.state.chatRequests.length === 1);
  // The backoff after one retry is 700ms, so this lands inside it with room left.
  await new Promise(resolve => setTimeout(resolve, 150));
  controller.abort();
  await reading;

  await new Promise(resolve => setTimeout(resolve, 1500));
  assert.deepEqual(requestedModels(), [FAKE_MODELS[0]], "the retry or the next model ran after cancellation");
  assert.equal(fake.state.chatMaxInFlight, 1);
  assert.equal(seen.includes('"type":"done"'), false, "a cancelled run must not report success");
  assert.equal(fake.state.chatInFlight, 0, "the cancelled request was left open");

  fake.state.set({ modelFailures: {} });
  const afterCancel = await runCombo(cookie);
  assert.ok(doneEvent(afterCancel.events), afterCancel.raw);
});

// Requirement 7: a Combo turn is an inline request on the API service. It must not
// enqueue durable task work, and it must not hand the model any tools at all —
// which is what makes a duplicate tool call impossible rather than merely unlikely.
test("a Combo run creates no task record and sends no tool contract", async () => {
  const { cookie, email } = await comboUser();
  const user = await User.findOne({ email }).lean();
  fake.state.set({
    modelFailures: { [FAKE_MODELS[0]]: { status: 429, message: "Rate limit reached for requests." } }
  });
  clearRequestLog();

  assert.equal(await Task.countDocuments({ userId: user._id }), 0);
  const history = [
    { role: "user", content: "My project uses a binary tree." },
    { role: "assistant", content: "Understood - a binary tree." },
    { role: "user", content: "Now explain recursion briefly." }
  ];
  const run = await runCombo(cookie, history);
  const done = doneEvent(run.events);
  assert.ok(done, run.raw);
  assert.equal(done.finalModel.model, FAKE_MODELS[1]);
  assert.equal(await Task.countDocuments({ userId: user._id }), 0, "a Combo turn must not start task work");
  assert.equal(await Task.countDocuments(), 0, "a Combo turn must not start task work for anyone");

  for (const request of fake.state.chatRequests) {
    assert.equal("tools" in request.body, false, "Combo requests carry no tool registry");
    assert.equal("tool_choice" in request.body, false);
    assert.equal(request.body.stream, false);
    assert.deepEqual(
      [...new Set(request.body.messages.map(message => message.role))],
      ["user", "assistant"],
      "a Combo model receives the conversation and nothing else - no system tool protocol, no tool results"
    );
  }
});

// Requirement 7's other half: resending the same turn must not double the stored
// answer. The provider request is spent again, and this records that honestly.
test("resubmitting the same turn stores the answer once, not twice", async () => {
  const { cookie } = await workingComboUser();
  const assistantMessageId = String(new mongoose.Types.ObjectId());
  const messages = [{ role: "user", content: "Explain recursion briefly." }];
  const first = await runCombo(cookie, messages, { assistantMessageId });
  const conversationId = eventOfType(first.events, "meta")[0].conversationId;
  assert.ok(doneEvent(first.events), first.raw);
  clearRequestLog();

  const second = await runCombo(cookie, messages, { conversationId, assistantMessageId });
  assert.ok(doneEvent(second.events), second.raw);
  assert.equal(fake.state.chatRequests.length, 1, "a duplicate turn costs one more provider request");

  const stored = await api(`/api/conversations/${conversationId}`, { cookie });
  assert.equal(stored.status, 200, stored.text);
  const roles = stored.body.conversation.messages.map(message => message.role);
  assert.deepEqual(roles, ["user", "assistant"], "a resend must not append the same answer a second time");
  assert.equal(stored.body.conversation.messages.filter(message => message.messageId === assistantMessageId).length, 1);

  const list = await api("/api/conversations", { cookie });
  assert.equal(list.body.conversations.length, 1, "a resend must not open a second chat");
});

// The brief's concurrent-runs case for ONE account: two tabs, two prompts, one
// quota, one availability counter. Each run keeps its own sequence and its own chat.
test("two concurrent runs for one user stay independent and each answers once", async () => {
  const { cookie } = await comboUser();
  fake.state.set({
    modelFailures: { [FAKE_MODELS[0]]: { status: 429, message: "Rate limit reached for requests." } },
    modelDelayMs: { [FAKE_MODELS[1]]: 250 }
  });
  clearRequestLog();

  const [alpha, beta] = await Promise.all([
    runCombo(cookie, [{ role: "user", content: "Alpha question." }]),
    runCombo(cookie, [{ role: "user", content: "Beta question." }])
  ]);
  const alphaDone = doneEvent(alpha.events);
  const betaDone = doneEvent(beta.events);
  assert.ok(alphaDone, alpha.raw);
  assert.ok(betaDone, beta.raw);

  assert.equal(alphaDone.conversationId !== betaDone.conversationId, true, "two runs cannot share one chat");
  assert.equal(alphaDone.attemptedCount, 2);
  assert.equal(betaDone.attemptedCount, 2);
  assert.deepEqual(alphaDone.attempts.map(entry => entry.status), ["failed", "succeeded"]);
  assert.deepEqual(betaDone.attempts.map(entry => entry.status), ["failed", "succeeded"]);
  assert.equal(fake.state.chatRequests.length, 4, "two failover runs cost four requests, no more");
  for (const request of fake.state.chatRequests) {
    assert.equal(
      request.body.messages.at(-1).content === "Alpha question." ||
        request.body.messages.at(-1).content === "Beta question.",
      true,
      "a run sent another run's prompt"
    );
  }
  for (const run of [alpha, beta]) {
    assert.equal(eventOfType(run.events, "model").filter(entry => entry.status === "finished").length, 1);
    assert.equal(run.events.filter(event => event.type === "done").length, 1);
    assert.equal(deltaText(run.events), `ANSWER:${FAKE_MODELS[1]}`);
  }

  const history = await api("/api/conversations", { cookie });
  assert.equal(history.body.conversations.length, 2);
});

// Requirements 2, 3 and 8 share one resource: the account's in-flight slot. Every
// way a run can end has to give it back, or the next request is refused forever.
test("every Combo exit returns the account's in-flight slot", async () => {
  const { cookie, email } = await comboUser();
  const user = await User.findOne({ email }).lean();

  clearRequestLog();
  const success = await runCombo(cookie);
  assert.ok(doneEvent(success.events), success.raw);
  await slotReleased(user._id, "a successful run left its in-flight slot held");

  fake.state.set({ modelFailures: { [FAKE_MODELS[0]]: { status: 403, message: "Access denied for this key." } } });
  clearRequestLog();
  const stopped = await runCombo(cookie);
  assert.equal(errorEvent(stopped.events).code, "non_retryable_failure", stopped.raw);
  await slotReleased(user._id, "a stopped run left its in-flight slot held");

  fake.state.set({
    modelFailures: Object.fromEntries(FAKE_MODELS.map(model => [model, { status: 503, message: "Temporarily overloaded." }]))
  });
  clearRequestLog();
  const exhausted = await runCombo(cookie);
  assert.equal(errorEvent(exhausted.events).code, "all_models_failed", exhausted.raw);
  await slotReleased(user._id, "an exhausted run left its in-flight slot held");

  fake.state.set({ modelFailures: {} });
  clearRequestLog();
  const recovered = await runCombo(cookie);
  assert.ok(doneEvent(recovered.events), recovered.raw);
  await slotReleased(user._id, "the run after exhaustion left its in-flight slot held");
});

// The same invariant on the path no client can see: the history read that runs
// after the SSE headers are already on the wire.
test("a history read that fails mid-handoff releases the slot and answers the client", async () => {
  const { cookie, email } = await comboUser();
  const user = await User.findOne({ email }).lean();
  const conversationId = String(new mongoose.Types.ObjectId());
  const original = Conversation.findOne;
  Conversation.findOne = () => ({ select: () => Promise.reject(new Error("simulated history read failure")) });

  let run;
  try {
    clearRequestLog();
    run = await runCombo(cookie, [{ role: "user", content: "Explain recursion briefly." }], { conversationId });
  } finally {
    Conversation.findOne = original;
  }

  const error = errorEvent(run.events);
  assert.ok(error, run.raw);
  assert.equal(error.code, "combo_failed");
  assert.equal(doneEvent(run.events), null);
  assert.equal(eventOfType(run.events, "delta").length, 0);
  await slotReleased(user._id, "a failed hand-off left the account's in-flight slot held forever");

  clearRequestLog();
  const recovered = await runCombo(cookie, [{ role: "user", content: "Explain recursion briefly." }], { conversationId });
  assert.ok(doneEvent(recovered.events), recovered.raw);
});

// Requirements 4, 6 and 8 together, on the path the chat screen actually uses: the
// answer comes from a later model, and the client must still reload exactly one
// message under the id it already drew.
test("a failover answer is stored under the client's message id and reports one winner", async () => {
  const { cookie } = await comboUser({ id: "combo-f", name: "Combo F", models: FAKE_MODELS });
  const assistantMessageId = String(new mongoose.Types.ObjectId());
  fake.state.set({
    modelFailures: {
      [FAKE_MODELS[0]]: { status: 429, message: "Rate limit reached for requests." },
      [FAKE_MODELS[1]]: { status: 503, message: "The service is temporarily overloaded." }
    }
  });
  clearRequestLog();

  const run = await runCombo(cookie, [{ role: "user", content: "Explain recursion briefly." }], { assistantMessageId });
  const done = doneEvent(run.events);
  assert.ok(done, run.raw);
  assert.equal(done.attemptedCount, 3);
  assert.equal(done.switches.length, 2);
  assert.equal(done.finalModel.model, FAKE_MODELS[2]);
  assert.equal(done.attempts.filter(entry => entry.status === "succeeded").length, 1, "one run answers once");
  assert.equal(done.singleModel, false);

  const stored = await api(`/api/conversations/${done.conversationId}`, { cookie });
  assert.equal(stored.status, 200, stored.text);
  assert.deepEqual(
    stored.body.conversation.messages.map(message => [message.role, message.content]),
    [["user", "Explain recursion briefly."], ["assistant", `ANSWER:${FAKE_MODELS[2]}`]]
  );
  assert.equal(stored.body.conversation.messages[1].messageId, assistantMessageId);
});

// Combo reads the whole answer before it sends any of it, so a client that
// disconnects during delivery is disconnecting from work the account has
// already paid for. These two runs hold the route to that: the answer is in the
// history by the time the first delta leaves the server.
const LONG_COMBO_ANSWER = `ANSWER:${"x".repeat(20000)}`;

function comboStream(cookie, messages) {
  const controller = new AbortController();
  return fetch(`${baseURL}/api/combo/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "text/event-stream", Cookie: cookie },
    body: JSON.stringify({ messages }),
    signal: controller.signal
  }).then(async response => {
    const decoder = new TextDecoder();
    const reader = response.body.getReader();
    return {
      controller,
      reader,
      async until(wanted) {
        let raw = "";
        while (!wanted(raw)) {
          const { value, done } = await reader.read();
          if (done) break;
          raw += decoder.decode(value, { stream: true });
        }
        return raw;
      }
    };
  });
}

async function longAnswerRun(cookie, messages) {
  const stream = await comboStream(cookie, messages);
  const raw = await stream.until(text => text.includes('"type":"delta"'));
  const meta = parseEvents(raw).find(event => event.type === "meta");
  assert.ok(meta, `the run must announce itself before it delivers: ${raw.slice(0, 200)}`);
  return { stream, meta };
}

test("a completed answer is in the history before its first delta reaches the client", async () => {
  const { cookie, email } = await comboUser();
  const user = await User.findOne({ email }).lean();
  fake.state.set({ chatResponder: () => LONG_COMBO_ANSWER });
  clearRequestLog();

  const { stream, meta } = await longAnswerRun(cookie, [{ role: "user", content: "Write at length." }]);
  const stored = await api(`/api/conversations/${meta.conversationId}`, { cookie });
  assert.equal(stored.status, 200, "delivery started before the answer was durable");
  const assistants = stored.body.conversation.messages.filter(message => message.role === "assistant");
  assert.equal(assistants.length, 1);
  assert.equal(assistants[0].content, LONG_COMBO_ANSWER);

  stream.controller.abort();
  await stream.reader.cancel().catch(() => {});
  await slotReleased(user._id, "an abandoned delivery left its in-flight slot held");
});

test("a client that stops mid-delivery keeps the whole answer it already paid for", async () => {
  const { cookie, email } = await comboUser();
  const user = await User.findOne({ email }).lean();
  fake.state.set({ chatResponder: () => LONG_COMBO_ANSWER });
  clearRequestLog();

  const { stream, meta } = await longAnswerRun(cookie, [{ role: "user", content: "Write at length." }]);
  stream.controller.abort();
  await slotReleased(user._id, "a stopped delivery left its in-flight slot held");

  const stored = await api(`/api/conversations/${meta.conversationId}`, { cookie });
  assert.equal(stored.status, 200, "stopping delivery discarded the finished answer");
  assert.deepEqual(
    stored.body.conversation.messages.map(message => message.role),
    ["user", "assistant"]
  );
  assert.equal(
    stored.body.conversation.messages.find(message => message.role === "assistant").content,
    LONG_COMBO_ANSWER
  );
  await stream.reader.cancel().catch(() => {});
});
// --- The selection limit is 1000, and the run depth is still 32 ------------

test("a thousand models can be selected and saved", async () => {
  fake.state.reset();
  const { cookie } = await signupUser();
  // A provider holds at most 500 model ids of its own, so the library is built
  // from four of them. That limit is the provider setting's, not the Combo
  // selection's, and it is left exactly as it is.
  const providers = Array.from({ length: 4 }, (_, index) => ({
    id: `bulk-${index}`,
    name: `Bulk ${index}`,
    models: Array.from({ length: 250 }, (_, position) => `bulk-model-${index}-${position}`)
  }));
  for (const provider of providers) await saveProvider(cookie, provider);

  const { catalog } = await comboState(cookie);
  const selected = providers.flatMap(provider => modelsFor(catalog, provider.id, provider.models));
  assert.equal(selected.length, 1000, "the catalogue really holds a thousand models");

  const saved = await api("/api/combo", { method: "PUT", cookie, body: { selected } });
  assert.equal(saved.status, 200, saved.text);
  assert.equal(saved.body.config.selected.length, 1000, "every model was saved");
  assert.equal(saved.body.message, undefined, "the save was not refused with a limit message");

  // The selection survives a reload: it lives on the server, not in the page.
  const restored = await comboState(cookie);
  assert.equal(restored.config.selected.length, 1000);

  // A model that is not in the catalogue is dropped on save rather than
  // poisoning the whole selection: stale references (for example to a
  // deleted provider configuration) must never block later saves.
  const unknown = await api("/api/combo", {
    method: "PUT",
    cookie,
    body: { selected: [...selected, { ...selected[0], model: "not-in-the-catalogue" }] }
  });
  assert.equal(unknown.status, 200, unknown.text);
  assert.equal(unknown.body.config.selected.length, 1000, "the stale entry was dropped and every valid model kept");
});

test("95 selected models survive save and reload, stale entries cannot poison the save, and failover advances past model 10", async () => {
  fake.state.reset();
  const models = Array.from({ length: 95 }, (_, index) => `bulk95-model-${index}`);
  fake.state.set({
    chatResponder: (body, model) => `ANSWER:${model}`,
    extraModels: models.map(id => ({
      id,
      name: id,
      owned_by: "fake",
      pricing: { prompt: "0", completion: "0", request: "0" }
    }))
  });
  const { cookie } = await signupUser();
  await saveProvider(cookie, { id: "bulk95", name: "Bulk95", models });

  const { catalog } = await comboState(cookie);
  const selected = modelsFor(catalog, "bulk95", models);
  assert.equal(selected.length, 95);

  // One stale descriptor (its provider configuration was deleted and replaced)
  // plus a duplicate of a valid entry: neither may poison or corrupt the save.
  const stale = {
    ...selected[0],
    key: "saved:deleted-config:gone-model",
    configId: "deleted-config",
    model: "gone-model",
    label: "gone-model"
  };
  const saved = await api("/api/combo", {
    method: "PUT",
    cookie,
    body: { selected: [stale, ...selected, selected[0]], settings: { maxWorkingModels: 20, retries: 0 } }
  });
  assert.equal(saved.status, 200, saved.text);
  assert.equal(saved.body.config.selected.length, 95, "every valid model was saved");
  assert.deepEqual(saved.body.config.selected.map(entry => entry.key), selected.map(entry => entry.key), "order preserved, stale dropped, duplicate ignored");
  assert.equal(new Set(saved.body.config.selected.map(entry => entry.key)).size, 95);

  const restored = await comboState(cookie);
  assert.equal(restored.config.selected.length, 95, "the selection survives a reload");
  assert.deepEqual(restored.config.selected.map(entry => entry.key), selected.map(entry => entry.key));

  // Failover is sequential and may advance beyond the tenth configured model;
  // the attempt list covers every eligible configured model.
  fake.state.set({
    modelFailures: Object.fromEntries(models.slice(0, 12).map(model => [model, { status: 429, message: "Rate limit reached." }]))
  });
  clearRequestLog();
  const run = await runCombo(cookie);
  assert.equal(run.status, 200, run.raw);
  const done = doneEvent(run.events);
  assert.ok(done, run.raw);
  assert.equal(done.selectedCount, 95);
  assert.equal(done.attemptLimit, 95, "every eligible configured model is in the sequential fallback chain (no artificial working-pool cap)");
  assert.equal(done.attemptedCount, 13, "failover advanced past model 10 to the thirteenth");
  assert.equal(done.finalModel.model, models[12]);
  assert.deepEqual(requestedModels(), models.slice(0, 13), "attempts stayed sequential and in configured order");
  assertOneAtATime();
});

test("an exhausted provider quota bucket fails over to the next configured provider", async () => {
  const previousQuota = process.env.AI_DAILY_QUOTA;
  process.env.AI_DAILY_QUOTA = "2";
  try {
    fake.state.reset();
    const { cookie, email } = await signupUser();
    const user = await User.findOne({ email }).lean();
    await saveProvider(cookie, { id: "quota-a", name: "Quota A" });
    await saveProvider(cookie, { id: "quota-b", name: "Quota B" });
    const configs = await ProviderConfig.find({ userId: user._id }).lean();
    const cfgA = configs.find(config => config.providerId === "quota-a");
    const cfgB = configs.find(config => config.providerId === "quota-b");
    assert.ok(cfgA && cfgB, "both providers saved");
    await consumeDailyQuota(user._id, cfgA.configId);
    await consumeDailyQuota(user._id, cfgA.configId);
    await assert.rejects(
      consumeDailyQuota(user._id, cfgA.configId),
      error => error?.code === "quota_exceeded",
      "bucket A is exhausted at the daily limit"
    );

    const { catalog } = await comboState(cookie);
    const aEntry = catalog.models.find(model => model.configId === cfgA.configId);
    const bEntry = catalog.models.find(model => model.configId === cfgB.configId);
    assert.ok(aEntry && bEntry, "both providers appear in the combo catalogue");
    const saved = await api("/api/combo", {
      method: "PUT",
      cookie,
      body: { selected: [aEntry, bEntry], settings: { retries: 0 } }
    });
    assert.equal(saved.status, 200, saved.text);

    clearRequestLog();
    const run = await runCombo(cookie);
    assert.equal(run.status, 200, run.raw);
    const done = doneEvent(run.events);
    assert.ok(done, run.raw);
    assert.equal(done.finalModel.model, bEntry.model, "the quota-exhausted provider was skipped for the next eligible model");
    assert.deepEqual(requestedModels(), [bEntry.model], "the exhausted provider was never called");
    assertOneAtATime();
  } finally {
    if (previousQuota === undefined) delete process.env.AI_DAILY_QUOTA;
    else process.env.AI_DAILY_QUOTA = previousQuota;
  }
});

test("the selection has no model count to reach", async () => {
  fake.state.reset();
  const { cookie } = await signupUser();
  const providers = Array.from({ length: 8 }, (_, index) => ({
    id: `big-${index}`,
    name: `Big ${index}`,
    models: Array.from({ length: 500 }, (_, position) => `big-model-${index}-${position}`)
  }));
  for (const provider of providers) await saveProvider(cookie, provider);

  const { catalog } = await comboState(cookie);
  const selected = providers.flatMap(provider => modelsFor(catalog, provider.id, provider.models));
  assert.equal(selected.length, 4000, "the library really holds four thousand models");

  const saved = await api("/api/combo", { method: "PUT", cookie, body: { selected } });
  assert.equal(saved.status, 200, saved.text);
  assert.equal(saved.body.config.selected.length, 4000, "four thousand models were saved whole");

  // And they come back whole after a reload.
  const restored = await comboState(cookie);
  assert.equal(restored.config.selected.length, 4000);
  assert.deepEqual(
    restored.config.selected.map(entry => entry.key),
    selected.map(entry => entry.key),
    "the order and the identity of every model survive"
  );
  assert.ok(
    restored.config.selected.every(entry => entry.configId && entry.providerId && entry.model),
    "no model lost its provider, configuration or model id"
  );
});

test("availability covers every model in the library, not only the first batch", async () => {
  fake.state.reset();
  const { cookie } = await signupUser();
  const models = Array.from({ length: 40 }, (_, index) => `wide-model-${index}`);
  await saveProvider(cookie, { id: "wide", name: "Wide", models });
  const { catalog } = await comboState(cookie);
  const selected = modelsFor(catalog, "wide", models);
  await selectModels(cookie, selected);

  const check = await api("/api/combo/availability", { method: "POST", cookie, body: { force: true } });
  assert.equal(check.status, 200, check.text);
  assert.equal(check.body.models.length, 40, "every selected model was checked");
  for (const entry of check.body.models) {
    assert.notEqual(entry.status, "unknown", "a checked model is never left unchecked");
  }
});

test("availability reuses a fresh cached result instead of asking the provider again", async () => {
  fake.state.reset();
  const { cookie } = await signupUser();
  await saveProvider(cookie, { id: "cache", name: "Cache", models: [FAKE_MODELS[0]] });
  const { catalog } = await comboState(cookie);
  const selected = modelsFor(catalog, "cache", [FAKE_MODELS[0]]);
  await selectModels(cookie, selected);

  const first = await api("/api/combo/availability", { method: "POST", cookie, body: { force: true } });
  assert.equal(first.status, 200, first.text);
  const probesAfterFirst = fake.state.chatRequests.length;
  assert.ok(probesAfterFirst > 0, "the first check really asked the provider");

  const second = await api("/api/combo/availability", { method: "POST", cookie, body: {} });
  assert.equal(second.status, 200, second.text);
  assert.equal(fake.state.chatRequests.length, probesAfterFirst, "a fresh cached result is not probed again");
});

test("availability can check a model the user has not selected", async () => {
  fake.state.reset();
  const { cookie } = await signupUser();
  await saveProvider(cookie, { id: "lib", name: "Lib", models: [FAKE_MODELS[0], FAKE_MODELS[1]] });
  const { catalog } = await comboState(cookie);
  const [first, second] = modelsFor(catalog, "lib", [FAKE_MODELS[0], FAKE_MODELS[1]]);
  await selectModels(cookie, [first]);

  const check = await api("/api/combo/availability", {
    method: "POST",
    cookie,
    body: { force: true, keys: [second.key] }
  });
  assert.equal(check.status, 200, check.text);
  const statuses = Object.fromEntries(check.body.models.map(entry => [entry.key, entry.status]));
  assert.equal(statuses[second.key], "working", "the whole library can be checked, selected or not");

  // Checking a model never changes what is selected.
  const restored = await comboState(cookie);
  assert.equal(restored.config.selected.length, 1);
});