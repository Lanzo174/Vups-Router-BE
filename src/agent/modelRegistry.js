import ProviderConfig from "../providerConfig.js";
import User from "../user.js";
import { decryptSecret } from "../encryption.js";
import { listProviderModels, isOpenRouterBase } from "../providerClient.js";
import {
  ImageGenerationError,
  cloudflareAccountIdFromBaseUrl,
  generateImage,
  generateOpenRouterImage,
  generatePollinationsImage,
  detectImageMime
} from "../imageGeneration.js";
import { UsageError, consumeDailyQuota, dailyQuota } from "../usage.js";

/**
 * The canonical capability registry behind Combo Brain image routing.
 *
 * A model is image-capable only when verified provider metadata says so:
 * Cloudflare's own task classification ("Text-to-Image"), OpenRouter's
 * advertised capabilities, or Pollinations' own image catalog. Model names
 * alone never qualify a model. Discovery runs against the configured
 * providers at request time (short in-memory cache), so routing reflects
 * what each provider actually offers right now — catalog presence is never
 * trusted as proof of health by itself: quota buckets and authentication
 * are checked per candidate before it may execute.
 */

const DISCOVERY_TTL_MS = 5 * 60 * 1000;
const discoveryCache = new Map();

export function quotaBucketForConfig(config) {
  return String(config?.configId || config?.providerId || "account");
}

function adapterKindFor(config) {
  if (config?.providerType === "cloudflare_workers_ai") return "cloudflare";
  if (config?.providerType === "pollinations") return "pollinations";
  if (config?.providerType === "openai_compatible" && isOpenRouterBase(config?.baseUrl || "")) return "openrouter";
  return null;
}

async function discoverConfigModels(config, signal) {
  const cacheKey = `${config.configId}:${new Date(config.updatedAt || 0).getTime()}`;
  const cached = discoveryCache.get(cacheKey);
  if (cached && Date.now() - cached.at < DISCOVERY_TTL_MS) return cached.models;
  let apiKey = "";
  try {
    apiKey = decryptSecret(config.encryptedApiKey);
  } catch {
    apiKey = "";
  }
  if (!apiKey) return [];
  const models = await listProviderModels(
    {
      baseUrl: config.baseUrl,
      apiKey,
      providerType: config.providerType,
      authMode: config.authMode,
      openapiBaseUrl: config.openapiBaseUrl
    },
    signal ? AbortSignal.any([signal, AbortSignal.timeout(12000)]) : AbortSignal.timeout(12000)
  ).catch(() => []);
  const list = Array.isArray(models) ? models : [];
  discoveryCache.set(cacheKey, { at: Date.now(), models: list });
  return list;
}

/**
 * Pure eligibility filter: rank candidates and drop quota-exhausted buckets.
 * Exported for deterministic tests; discovery feeds it real metadata.
 */
export function eligibleImageCandidates(candidates, { buckets = {}, quota = dailyQuota(), day = new Date().toISOString().slice(0, 10) } = {}) {
  const eligible = [];
  const skipped = [];
  for (const candidate of candidates || []) {
    const bucket = buckets?.[candidate.bucketKey];
    const used = bucket?.day === day ? Number(bucket.count || 0) : 0;
    if (used >= quota) {
      skipped.push({ ...candidate, reason: "quota_exhausted" });
    } else {
      eligible.push(candidate);
    }
  }
  return { eligible, skipped };
}

export async function discoverImageCandidates(userId, { signal = null } = {}) {
  const [configs, user] = await Promise.all([
    ProviderConfig.find({ userId }).select("+encryptedApiKey").sort({ active: -1, updatedAt: -1 }).lean(),
    User.findById(userId).select("aiUsage").lean()
  ]);
  const enabled = (configs || []).filter(config => config.enabled !== false);
  const buckets = user?.aiUsage?.buckets || {};
  const all = [];
  for (const config of enabled) {
    const kind = adapterKindFor(config);
    if (!kind) continue;
    const models = await discoverConfigModels(config, signal);
    for (const entry of models) {
      if (entry?.capabilities?.imageGeneration !== true) continue;
      const modelId = String(entry.id || "").trim();
      if (!modelId) continue;
      let apiKey = "";
      try { apiKey = decryptSecret(config.encryptedApiKey); } catch { apiKey = ""; }
      if (!apiKey) continue;
      all.push({
        kind,
        configId: config.configId,
        providerId: config.providerId,
        provider: config.provider,
        providerType: config.providerType,
        modelId,
        bucketKey: quotaBucketForConfig(config),
        baseUrl: config.baseUrl || "",
        apiKey
      });
    }
  }
  const { eligible, skipped } = eligibleImageCandidates(all, { buckets });
  return { eligible, skipped, total: all.length };
}

const defaultAdapters = {
  cloudflare: (candidate, prompt, signal) =>
    generateImage(prompt, signal, {
      accountId: cloudflareAccountIdFromBaseUrl(candidate.baseUrl),
      apiToken: candidate.apiKey,
      model: candidate.modelId
    }),
  pollinations: (candidate, prompt, signal) =>
    generatePollinationsImage(prompt, { apiKey: candidate.apiKey, model: candidate.modelId }, signal),
  openrouter: (candidate, prompt, signal) =>
    generateOpenRouterImage(prompt, { baseUrl: candidate.baseUrl, apiKey: candidate.apiKey, model: candidate.modelId }, signal)
};

/**
 * Sequential fallback chain for one image role: exactly one candidate runs
 * at a time, quota is consumed per attempt against that candidate's
 * provider bucket, and the first validated image wins. Completed attempts
 * are never repeated; an exhausted bucket is recorded and skipped.
 */
export async function runImageFallbackChain(prompt, candidates, { signal = null, adapters = defaultAdapters, consumeQuota = consumeDailyQuota, userId = null } = {}) {
  const attempts = [];
  let lastError = null;
  for (const candidate of candidates || []) {
    if (signal?.aborted) throw new ImageGenerationError("Image generation was cancelled.", 499, "cancelled");
    if (userId) {
      try {
        await consumeQuota(userId, candidate.bucketKey);
      } catch (error) {
        if (error instanceof UsageError) {
          attempts.push({ model: candidate.modelId, provider: candidate.provider, status: "quota_exhausted" });
          lastError = error;
          continue;
        }
        throw error;
      }
    }
    const adapter = adapters[candidate.kind];
    if (!adapter) {
      attempts.push({ model: candidate.modelId, provider: candidate.provider, status: "unsupported_adapter" });
      continue;
    }
    try {
      const result = await adapter(candidate, prompt, signal);
      const image = typeof result?.image === "string" ? result.image : "";
      const mimeType = result?.mimeType || (image.startsWith("data:image/") ? image.slice(5, image.indexOf(";")) : "");
      const bytes = Buffer.from(String(image).split(",")[1] || "", "base64");
      if (!image.startsWith("data:image/") || bytes.length === 0 || !detectImageMime(bytes)) {
        throw new ImageGenerationError("The image provider returned invalid image data.", 502, "image_generation_invalid_response");
      }
      attempts.push({ model: candidate.modelId, provider: candidate.provider, status: "succeeded", mimeType });
      return { ...result, image, mimeType, model: candidate.modelId, providerType: candidate.providerType, provider: candidate.provider, attempts };
    } catch (error) {
      if (signal?.aborted) throw error;
      lastError = error;
      attempts.push({
        model: candidate.modelId,
        provider: candidate.provider,
        status: "failed",
        code: error?.code || "image_generation_failed"
      });
    }
  }
  if (lastError) {
    lastError.attempts = attempts;
    throw lastError;
  }
  throw new ImageGenerationError("No configured image-generation model is available.", 503, "image_generation_not_configured");
}

/**
 * Canonical image entry point: discover genuinely image-capable configured
 * models, skip quota-exhausted buckets, then run the sequential chain.
 * Throws code "image_generation_not_configured" when nothing is configured
 * so callers can fall back to the server-environment Cloudflare setup.
 */
export async function generateImageWithFallback(prompt, { userId, signal = null, adapters } = {}) {
  const { eligible, skipped } = await discoverImageCandidates(userId, { signal });
  if (eligible.length === 0) {
    if (skipped.length > 0) {
      const error = new ImageGenerationError(
        "All configured image providers have exhausted their daily quota. They reset at midnight UTC.",
        429,
        "image_generation_rate_limited"
      );
      error.skipped = skipped;
      throw error;
    }
    const error = new ImageGenerationError(
      "No configured image-generation model is available. Connect an image-capable provider in API Settings (for example Cloudflare Workers AI with a Text-to-Image model).",
      503,
      "image_generation_not_configured"
    );
    error.skipped = skipped;
    throw error;
  }
  return runImageFallbackChain(prompt, eligible, { signal, adapters, userId });
}
