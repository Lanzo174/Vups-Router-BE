import test from "node:test";
import assert from "node:assert/strict";
import { eligibleImageCandidates, runImageFallbackChain } from "./modelRegistry.js";
import { ImageGenerationError } from "../imageGeneration.js";
import { UsageError } from "../usage.js";

const PNG_DATA_URL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=";

function candidate(modelId, kind = "cloudflare", extra = {}) {
  return {
    kind,
    configId: `cfg-${modelId}`,
    providerId: `prov-${modelId}`,
    provider: "Test Provider",
    providerType: kind === "cloudflare" ? "cloudflare_workers_ai" : kind,
    modelId,
    bucketKey: `cfg-${modelId}`,
    baseUrl: "https://example.invalid",
    apiKey: "test-key",
    ...extra
  };
}

test("quota-exhausted buckets are excluded before any provider call", () => {
  const candidates = [candidate("a"), candidate("b"), candidate("c")];
  const { eligible, skipped } = eligibleImageCandidates(candidates, {
    buckets: { "cfg-a": { day: "2026-12-13", count: 100 } },
    quota: 100,
    day: "2026-12-13"
  });
  assert.deepEqual(eligible.map(c => c.modelId), ["b", "c"]);
  assert.deepEqual(skipped.map(c => c.modelId), ["a"]);
  assert.equal(skipped[0].reason, "quota_exhausted");

  // A bucket from a previous day no longer blocks.
  const reset = eligibleImageCandidates(candidates, {
    buckets: { "cfg-a": { day: "2026-12-12", count: 100 } },
    quota: 100,
    day: "2026-12-13"
  });
  assert.equal(reset.eligible.length, 3);
  assert.equal(reset.skipped.length, 0);
});

test("the fallback chain walks every candidate in order until one validates", async () => {
  const calls = [];
  const adapters = {
    cloudflare: async (cand) => {
      calls.push(cand.modelId);
      if (cand.modelId === "a") throw new ImageGenerationError("quota", 429, "image_generation_rate_limited");
      if (cand.modelId === "b") throw new ImageGenerationError("down", 502, "image_generation_failed");
      return { image: PNG_DATA_URL, mimeType: "image/png", model: cand.modelId };
    }
  };
  const result = await runImageFallbackChain("a red bicycle", [candidate("a"), candidate("b"), candidate("c")], { adapters });
  assert.equal(result.model, "c");
  assert.deepEqual(calls, ["a", "b", "c"]);
  assert.equal(result.attempts.length, 3);
  assert.equal(result.attempts[2].status, "succeeded");
});

test("quota consumption failure skips that candidate without calling its provider", async () => {
  const calls = [];
  const adapters = {
    cloudflare: async (cand) => {
      calls.push(cand.modelId);
      return { image: PNG_DATA_URL, mimeType: "image/png", model: cand.modelId };
    }
  };
  const consumeQuota = async (userId, bucket) => {
    if (bucket === "cfg-a") throw new UsageError("Daily AI request limit reached for this provider (100 per day).", "quota_exceeded");
  };
  const result = await runImageFallbackChain(
    "a red bicycle",
    [candidate("a"), candidate("b")],
    { adapters, consumeQuota, userId: "user-1" }
  );
  assert.equal(result.model, "b");
  assert.deepEqual(calls, ["b"], "the exhausted candidate was never invoked");
  assert.equal(result.attempts[0].status, "quota_exhausted");
});

test("invalid image bytes from a provider are rejected and the chain continues", async () => {
  const adapters = {
    cloudflare: async (cand) => cand.modelId === "a"
      ? { image: "data:image/png;base64,aGVsbG8=", mimeType: "image/png", model: "a" }
      : { image: PNG_DATA_URL, mimeType: "image/png", model: cand.modelId }
  };
  const result = await runImageFallbackChain("a red bicycle", [candidate("a"), candidate("b")], { adapters });
  assert.equal(result.model, "b");
});

test("all candidates failing surfaces the last real provider error", async () => {
  const adapters = {
    cloudflare: async () => { throw new ImageGenerationError("provider unavailable", 502, "image_generation_failed"); }
  };
  await assert.rejects(
    runImageFallbackChain("a red bicycle", [candidate("a"), candidate("b")], { adapters }),
    error => error?.code === "image_generation_failed" && Array.isArray(error.attempts) && error.attempts.length === 2
  );
});

test("no candidates is an explicit not-configured error, never a fake image", async () => {
  await assert.rejects(
    runImageFallbackChain("a red bicycle", [], { adapters: {} }),
    error => error?.code === "image_generation_not_configured"
  );
});
