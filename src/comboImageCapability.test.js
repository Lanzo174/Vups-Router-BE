import assert from "node:assert/strict";
import test from "node:test";

import { messagesCarryImages, runComboChat } from "./comboOrchestrator.js";
import { sanitizeSelectedModel } from "./comboConfig.js";

function descriptor(overrides = {}) {
  return {
    key: overrides.key || "shared:model",
    kind: "shared",
    configId: "",
    providerId: "",
    provider: "Shared",
    providerType: "openai_compatible",
    model: overrides.model || "model",
    label: overrides.label || overrides.model || "model",
    vision: overrides.vision ?? null
  };
}

const TEXT_MESSAGES = [{ role: "user", content: "Hello" }];
const IMAGE_MESSAGES = [
  { role: "user", content: "What is this?", images: [{ data: "AAAA", mimeType: "image/png" }] }
];

test("a conversation with a picture is recognised", () => {
  assert.equal(messagesCarryImages(IMAGE_MESSAGES), true);
  assert.equal(messagesCarryImages(TEXT_MESSAGES), false);
  assert.equal(messagesCarryImages([{ role: "user", content: [{ type: "image_url", image_url: "x" }] }]), true);
  assert.equal(messagesCarryImages(undefined), false);
});

test("a saved model keeps what it can do with a picture", () => {
  assert.equal(sanitizeSelectedModel({ kind: "shared", model: "m", vision: true }).vision, true);
  assert.equal(sanitizeSelectedModel({ kind: "shared", model: "m", vision: false }).vision, false);
  assert.equal(sanitizeSelectedModel({ kind: "shared", model: "m" }).vision, null);
});

// Case C: no configured model can read a picture.
test("a picture is refused when no configured model can read one", async () => {
  await assert.rejects(
    () =>
      runComboChat({
        userId: "u1",
        config: {
          enabled: true,
          settings: { retries: 0, maxWorkingModels: 4, timeoutMs: 1000 },
          selected: [descriptor({ key: "shared:a", model: "text-only", vision: false })]
        },
        messages: IMAGE_MESSAGES
      }),
    error => {
      assert.equal(error.code, "no_vision_models");
      assert.match(error.message, /can read images/i);
      return true;
    }
  );
});

// Case D: the capability is unknown, so the model is not asked to read one.
test("a picture is refused when the capability of every model is unknown", async () => {
  await assert.rejects(
    () =>
      runComboChat({
        userId: "u1",
        config: {
          enabled: true,
          settings: { retries: 0, maxWorkingModels: 4, timeoutMs: 1000 },
          selected: [descriptor({ key: "shared:a", model: "mystery", vision: null })]
        },
        messages: IMAGE_MESSAGES
      }),
    error => error.code === "no_vision_models"
  );
});

// Case B: only the models that can read the picture are asked.
test("only the models that can read a picture are asked about it", async () => {
  const asked = [];
  await assert.rejects(async () => {
    await runComboChat({
      userId: "u1",
      config: {
        enabled: true,
        settings: { retries: 0, maxWorkingModels: 4, timeoutMs: 1000 },
        selected: [
          descriptor({ key: "shared:text", model: "text-only", vision: false }),
          descriptor({ key: "shared:vision", model: "can-see", vision: true })
        ]
      },
      messages: IMAGE_MESSAGES,
      onEvent: event => {
        if (event.type === "model" && event.status === "started") asked.push(event.label);
      }
    });
  });
  assert.deepEqual(asked, ["can-see"], "only the model that can read the picture is asked");
});

// The run still asks only vision-capable models, and the text-only model is
// never contacted.
test("a text-only model is never contacted for a picture", async () => {
  const started = [];
  await assert.rejects(async () => {
    await runComboChat({
      userId: "u1",
      config: {
        enabled: true,
        settings: { retries: 0, maxWorkingModels: 4, timeoutMs: 1000 },
        selected: [
          descriptor({ key: "shared:text", model: "text-only", vision: false }),
          descriptor({ key: "shared:vision", model: "can-see", vision: true })
        ]
      },
      messages: IMAGE_MESSAGES,
      onEvent: event => {
        if (event.type === "model" && event.status === "started") started.push(event.key);
      }
    });
  });
  assert.deepEqual(started, ["shared:vision"], "only the vision model is asked");
});

// Text-only runs are untouched: every configured model stays eligible.
test("a text-only run still uses the configured models in order", async () => {
  const started = [];
  await assert.rejects(async () => {
    await runComboChat({
      userId: "u1",
      config: {
        enabled: true,
        settings: { retries: 0, maxWorkingModels: 4, timeoutMs: 1000 },
        selected: [
          descriptor({ key: "shared:a", model: "first", vision: false }),
          descriptor({ key: "shared:b", model: "second", vision: null })
        ]
      },
      messages: TEXT_MESSAGES,
      onEvent: event => {
        if (event.type === "model" && event.status === "started") started.push(event.key);
      }
    });
  });
  // The first model fails permanently here — there is no provider behind it —
  // and a permanent failure ends the run instead of moving on.
  assert.deepEqual(started, ["shared:a"], "the order and the models are unchanged");
});
