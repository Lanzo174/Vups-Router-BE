const CLOUDFLARE_AI_BASE_URL = "https://api.cloudflare.com/client/v4";
const DEFAULT_TIMEOUT_MS = 45000;
const MAX_PROMPT_LENGTH = 2048;
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_RESPONSE_CHARS = 16 * 1024 * 1024;

export const IMAGE_GENERATION_MODEL = "@cf/black-forest-labs/flux-1-schnell";

export class ImageGenerationError extends Error {
  constructor(message, status = 502, code = "image_generation_failed") {
    super(message);
    this.name = "ImageGenerationError";
    this.status = status;
    this.code = code;
  }
}

function envText(name) {
  return typeof process.env[name] === "string" ? process.env[name].trim() : "";
}

function timeoutMs() {
  const value = Number(process.env.IMAGE_GENERATION_TIMEOUT_MS);
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_TIMEOUT_MS;
  return Math.min(120000, Math.max(5000, Math.floor(value)));
}

function dataUrl(base64, mimeType) {
  return `data:${mimeType};base64,${base64}`;
}

export function detectImageMime(bytes) {
  if (bytes.length >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (bytes.length >= 6) {
    const header = bytes.subarray(0, 6).toString("ascii");
    if (header === "GIF87a" || header === "GIF89a") return "image/gif";
  }
  if (bytes.length >= 12 &&
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WEBP") {
    return "image/webp";
  }
  return "";
}

function cleanBase64(value) {
  return String(value || "")
    .replace(/^data:image\/[a-z0-9.+-]+(?:;charset=[^;,]+)?;base64,/i, "")
    .replace(/\s+/g, "");
}

function decodeImage(base64) {
  const cleaned = cleanBase64(base64).replace(/-/g, "+").replace(/_/g, "/");
  if (cleaned.length === 0 || cleaned.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
    throw new ImageGenerationError("Cloudflare returned an invalid image payload.", 502, "image_generation_invalid_response");
  }
  const padded = cleaned.padEnd(cleaned.length + ((4 - (cleaned.length % 4)) % 4), "=");
  const bytes = Buffer.from(padded, "base64");
  if (bytes.length === 0) {
    throw new ImageGenerationError("Cloudflare returned an empty image.", 502, "image_generation_empty");
  }
  if (bytes.length > MAX_IMAGE_BYTES) {
    throw new ImageGenerationError("The generated image is too large to return safely.", 502, "image_generation_too_large");
  }
  const detectedMime = detectImageMime(bytes);
  if (!detectedMime) {
    throw new ImageGenerationError("Cloudflare returned data that is not a supported image.", 502, "image_generation_invalid_response");
  }
  return {
    image: dataUrl(bytes.toString("base64"), detectedMime),
    mimeType: detectedMime,
    bytes: bytes.length
  };
}

export function validateImagePrompt(value) {
  if (typeof value !== "string") return { error: "Enter an image prompt." };
  const prompt = value.trim();
  if (prompt.length === 0) return { error: "Enter an image prompt." };
  if (prompt.length > MAX_PROMPT_LENGTH) {
    return { error: `Image prompts must be ${MAX_PROMPT_LENGTH} characters or fewer.` };
  }
  return { prompt };
}

function providerError(status) {
  if (status === 401 || status === 403) {
    return new ImageGenerationError(
      "Cloudflare rejected the server's Workers AI credentials. Ask the administrator to verify CLOUDFLARE_API_TOKEN.",
      503,
      "image_generation_auth_failed"
    );
  }
  if (status === 429) {
    return new ImageGenerationError(
      "Cloudflare Workers AI is rate-limiting image generation right now. Try again later.",
      429,
      "image_generation_rate_limited"
    );
  }
  if (status === 400 || status === 422) {
    return new ImageGenerationError(
      "Cloudflare rejected that image prompt. Try a clearer or shorter prompt.",
      400,
      "image_generation_rejected"
    );
  }
  if (status === 404) {
    return new ImageGenerationError(
      "The configured Cloudflare image model is unavailable. Ask the administrator to verify the Workers AI model.",
      502,
      "image_generation_model_unavailable"
    );
  }
  return new ImageGenerationError(
    "Cloudflare Workers AI could not generate that image. Try again later.",
    502,
    "image_generation_failed"
  );
}

async function readJsonResponse(response) {
  const text = await response.text();
  if (text.length > MAX_RESPONSE_CHARS) {
    throw new ImageGenerationError("Cloudflare returned an oversized response.", 502, "image_generation_too_large");
  }
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function readBinaryResponse(response) {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_IMAGE_BYTES) {
    throw new ImageGenerationError("The generated image is too large to return safely.", 502, "image_generation_too_large");
  }
  if (!response.body) return Buffer.from(await response.arrayBuffer());

  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_IMAGE_BYTES) {
        await reader.cancel().catch(() => {});
        throw new ImageGenerationError("The generated image is too large to return safely.", 502, "image_generation_too_large");
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

async function parseSuccessfulResponse(response, model = IMAGE_GENERATION_MODEL) {
  const contentType = (response.headers.get("content-type") || "").toLowerCase();
  if (contentType.startsWith("image/")) {
    const buffer = await readBinaryResponse(response);
    if (buffer.length === 0) {
      throw new ImageGenerationError("Cloudflare returned an empty image.", 502, "image_generation_empty");
    }
    const mimeType = detectImageMime(buffer);
    if (!mimeType) {
      throw new ImageGenerationError("Cloudflare returned data that is not a supported image.", 502, "image_generation_invalid_response");
    }
    return {
      image: dataUrl(buffer.toString("base64"), mimeType),
      mimeType,
      model
    };
  }

  const payload = await readJsonResponse(response);
  if (!payload || payload.success === false) {
    throw new ImageGenerationError("Cloudflare returned an invalid response.", 502, "image_generation_invalid_response");
  }
  const rawImage = payload?.result?.image ?? payload?.image;
  if (typeof rawImage !== "string") {
    throw new ImageGenerationError("Cloudflare returned no image data.", 502, "image_generation_empty");
  }
  const decoded = decodeImage(rawImage);
  return {
    image: decoded.image,
    mimeType: decoded.mimeType,
    model
  };
}

export function assertImageGenerationConfigured() {
  if (!envText("CLOUDFLARE_ACCOUNT_ID") || !envText("CLOUDFLARE_API_TOKEN")) {
    throw new ImageGenerationError(
      "Image generation is not configured on this server. Ask the administrator to set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN.",
      503,
      "image_generation_not_configured"
    );
  }
}

export async function generateImage(prompt, signal = null, credentials = null) {
  const accountId = credentials?.accountId || envText("CLOUDFLARE_ACCOUNT_ID");
  const apiToken = credentials?.apiToken || envText("CLOUDFLARE_API_TOKEN");
  const model = credentials?.model || IMAGE_GENERATION_MODEL;
  if (!accountId || !apiToken) assertImageGenerationConfigured();
  const baseUrl = (envText("CLOUDFLARE_AI_BASE_URL") || CLOUDFLARE_AI_BASE_URL).replace(/\/+$/, "");
  let url;
  try {
    url = `${new URL(baseUrl).toString().replace(/\/+$/, "")}/accounts/${encodeURIComponent(accountId)}/ai/run/${model}`;
  } catch {
    throw new ImageGenerationError(
      "The server's Cloudflare Workers AI endpoint is invalid. Ask the administrator to verify CLOUDFLARE_AI_BASE_URL.",
      503,
      "image_generation_not_configured"
    );
  }

  const cancelled = () => new ImageGenerationError(
    "Image generation was cancelled.",
    499,
    "cancelled"
  );
  if (signal?.aborted) throw cancelled();
  const timeout = AbortSignal.timeout(timeoutMs());
  const requestSignal = signal ? AbortSignal.any([timeout, signal]) : timeout;

  let response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiToken}`,
        "Content-Type": "application/json",
        Accept: "application/json, image/*"
      },
      body: JSON.stringify({ prompt }),
      signal: requestSignal
    });
  } catch (error) {
    if (signal?.aborted) throw cancelled();
    if (error?.name === "TimeoutError" || error?.name === "AbortError") {
      throw new ImageGenerationError("Image generation timed out. Try again.", 504, "image_generation_timeout");
    }
    throw new ImageGenerationError(
      "The VupsRouter server could not reach Cloudflare Workers AI. Try again later.",
      502,
      "image_generation_unreachable"
    );
  }

  if (!response.ok) {
    await readJsonResponse(response).catch(() => null);
    console.error("Cloudflare image generation rejected request:", response.status);
    throw providerError(response.status);
  }

  try {
    return await parseSuccessfulResponse(response, model);
  } catch (error) {
    if (error instanceof ImageGenerationError) throw error;
    if (signal?.aborted) throw cancelled();
    if (error?.name === "TimeoutError" || error?.name === "AbortError") {
      throw new ImageGenerationError("Image generation timed out. Try again.", 504, "image_generation_timeout");
    }
    throw new ImageGenerationError(
      "The connection to Cloudflare Workers AI was interrupted. Try again later.",
      502,
      "image_generation_unreachable"
    );
  }
}

export const POLLINATIONS_DEFAULT_IMAGE_MODEL = "black-forest-labs/flux.1-schnell";

export function cloudflareAccountIdFromBaseUrl(baseUrl) {
  const match = /\/accounts\/([^/]+)\/?$/.exec(String(baseUrl || ""));
  return match?.[1] || "";
}

function configuredImageModel(configured) {
  return configured && /flux|stable-diffusion|sd-|image/i.test(configured.model || "")
    ? configured.model
    : undefined;
}

/**
 * Generate with an account's saved Cloudflare/Pollinations provider when one
 * is configured (the normal chat path), falling back to the server
 * environment Cloudflare setup only when the account has neither. Shared by
 * the HTTP image route and the chat worker so both paths behave identically.
 */
const CLOUDFLARE_FALLBACK_IMAGE_MODEL = "@cf/black-forest-labs/flux-2-klein-9b";

function isRetryableImageFailure(error) {
  const status = Number(error?.status);
  return status === 429 || status === 502 || status === 503 || status === 504;
}

export async function generateConfiguredImage(prompt, signal = null, configured = null) {
  const imageModel = configuredImageModel(configured);
  if (configured?.type === "pollinations") {
    return generatePollinationsImage(prompt, { apiKey: configured.apiKey, model: imageModel }, signal);
  }
  if (configured) {
    const credentials = {
      accountId: cloudflareAccountIdFromBaseUrl(configured.baseUrl),
      apiToken: configured.apiKey,
      model: imageModel
    };
    try {
      return await generateImage(prompt, signal, credentials);
    } catch (error) {
      // Sequential fallback: one image model being rate-limited or down must
      // not fail the turn when another configured image model can answer.
      const attempted = imageModel || IMAGE_GENERATION_MODEL;
      if (!isRetryableImageFailure(error) || attempted === CLOUDFLARE_FALLBACK_IMAGE_MODEL || signal?.aborted) {
        throw error;
      }
      return generateImage(prompt, signal, { ...credentials, model: CLOUDFLARE_FALLBACK_IMAGE_MODEL });
    }
  }
  return generateImage(prompt, signal);
}

/**
 * Pollinations image generation through the documented media endpoint:
 * GET https://gen.pollinations.ai/image/{prompt}?model=... with the secret
 * key in the Authorization header only (never in the URL). Returns the
 * actual bytes as a data URL through the same shape as generateImage.
 */
export async function generatePollinationsImage(prompt, { apiKey = "", model = "" } = {}, signal = null) {
  const key = String(apiKey || "").trim();
  if (key.startsWith("pk_")) {
    throw new ImageGenerationError(
      "Pollinations app keys (pk_) cannot authenticate generation. Use a secret key (sk_) from enter.pollinations.ai/keys.",
      401,
      "image_generation_auth_failed"
    );
  }
  const chosenModel = String(model || "").trim() || POLLINATIONS_DEFAULT_IMAGE_MODEL;
  const url = `https://gen.pollinations.ai/image/${encodeURIComponent(prompt)}?model=${encodeURIComponent(chosenModel)}`;
  const cancelled = () => new ImageGenerationError("Image generation was cancelled.", 499, "cancelled");
  if (signal?.aborted) throw cancelled();
  const timeout = AbortSignal.timeout(timeoutMs());
  const requestSignal = signal ? AbortSignal.any([timeout, signal]) : timeout;
  let response;
  try {
    response = await fetch(url, {
      method: "GET",
      headers: {
        Accept: "image/*",
        ...(key ? { Authorization: `Bearer ${key}` } : {})
      },
      signal: requestSignal
    });
  } catch (error) {
    if (signal?.aborted) throw cancelled();
    if (error?.name === "TimeoutError" || error?.name === "AbortError") {
      throw new ImageGenerationError("Image generation timed out. Try again.", 504, "image_generation_timeout");
    }
    throw new ImageGenerationError("The server could not reach Pollinations. Try again later.", 502, "image_generation_unreachable");
  }
  if (!response.ok) {
    await response.text().catch(() => "");
    if (response.status === 401 || response.status === 403) {
      throw new ImageGenerationError(
        "Pollinations rejected the API key. Use a secret key (sk_) with generation permission for this model.",
        response.status,
        "image_generation_auth_failed"
      );
    }
    if (response.status === 402) {
      throw new ImageGenerationError(
        "Pollinations reported insufficient balance for this generation. Add balance or choose another model.",
        402,
        "image_generation_balance"
      );
    }
    if (response.status === 429) {
      throw new ImageGenerationError("Pollinations is rate-limiting image generation right now. Try again later.", 429, "image_generation_rate_limited");
    }
    throw new ImageGenerationError("Pollinations could not generate that image. Try again later.", 502, "image_generation_failed");
  }
  const buffer = await readBinaryResponse(response);
  if (buffer.length === 0) {
    throw new ImageGenerationError("Pollinations returned an empty image.", 502, "image_generation_empty");
  }
  const mimeType = detectImageMime(buffer);
  if (!mimeType) {
    throw new ImageGenerationError("Pollinations returned data that is not a supported image.", 502, "image_generation_invalid_response");
  }
  return { image: dataUrl(buffer.toString("base64"), mimeType), mimeType, model: chosenModel };
}

/**
 * OpenRouter image generation (POST /images/generations) for models the
 * provider itself advertises with imageGeneration capability. Accepts the
 * documented response shapes (b64_json or a hosted URL) and validates the
 * resulting bytes exactly like the other adapters.
 */
export async function generateOpenRouterImage(prompt, { baseUrl = "", apiKey = "", model = "" } = {}, signal = null) {
  const chosenModel = String(model || "").trim();
  if (!chosenModel) {
    throw new ImageGenerationError("No OpenRouter image model was selected.", 400, "image_generation_rejected");
  }
  const base = String(baseUrl || "https://openrouter.ai/api/v1").replace(/\/+$/, "");
  const url = `${base}/images/generations`;
  const cancelled = () => new ImageGenerationError("Image generation was cancelled.", 499, "cancelled");
  if (signal?.aborted) throw cancelled();
  const timeout = AbortSignal.timeout(timeoutMs());
  const requestSignal = signal ? AbortSignal.any([timeout, signal]) : timeout;
  let response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        Accept: "application/json"
      },
      body: JSON.stringify({ model: chosenModel, prompt }),
      signal: requestSignal
    });
  } catch (error) {
    if (signal?.aborted) throw cancelled();
    if (error?.name === "TimeoutError" || error?.name === "AbortError") {
      throw new ImageGenerationError("Image generation timed out. Try again.", 504, "image_generation_timeout");
    }
    throw new ImageGenerationError("The server could not reach OpenRouter image generation. Try again later.", 502, "image_generation_unreachable");
  }
  if (!response.ok) {
    await readJsonResponse(response).catch(() => null);
    if (response.status === 401 || response.status === 403) {
      throw new ImageGenerationError("OpenRouter rejected the API key for image generation.", response.status, "image_generation_auth_failed");
    }
    if (response.status === 402) {
      throw new ImageGenerationError("OpenRouter reported insufficient balance for this image model.", 402, "image_generation_balance");
    }
    if (response.status === 429) {
      throw new ImageGenerationError("OpenRouter is rate-limiting image generation right now. Try again later.", 429, "image_generation_rate_limited");
    }
    if (response.status === 400 || response.status === 422) {
      throw new ImageGenerationError("OpenRouter rejected that image prompt or model.", response.status, "image_generation_rejected");
    }
    throw new ImageGenerationError("OpenRouter could not generate that image. Try again later.", 502, "image_generation_failed");
  }
  const payload = await readJsonResponse(response).catch(() => null);
  const first = Array.isArray(payload?.data) ? payload.data[0] : (Array.isArray(payload?.images) ? payload.images[0] : null);
  const b64 = first?.b64_json || first?.b64 || payload?.result?.image;
  if (typeof b64 === "string" && b64) {
    const decoded = decodeImage(b64);
    return { image: decoded.image, mimeType: decoded.mimeType, model: chosenModel, bytes: decoded.bytes };
  }
  const hostedUrl = first?.url || first?.image_url?.url || first?.image_url;
  if (typeof hostedUrl === "string" && hostedUrl) {
    let imageResponse;
    try {
      imageResponse = await fetch(hostedUrl, { signal: requestSignal });
    } catch (error) {
      if (signal?.aborted) throw cancelled();
      throw new ImageGenerationError("The generated image could not be retrieved. Try again later.", 502, "image_generation_unreachable");
    }
    if (!imageResponse.ok) {
      throw new ImageGenerationError("The generated image could not be retrieved. Try again later.", 502, "image_generation_failed");
    }
    const buffer = await readBinaryResponse(imageResponse);
    if (buffer.length === 0) {
      throw new ImageGenerationError("OpenRouter returned an empty image.", 502, "image_generation_empty");
    }
    const mimeType = detectImageMime(buffer);
    if (!mimeType) {
      throw new ImageGenerationError("OpenRouter returned data that is not a supported image.", 502, "image_generation_invalid_response");
    }
    return { image: dataUrl(buffer.toString("base64"), mimeType), mimeType, model: chosenModel, bytes: buffer.length };
  }
  throw new ImageGenerationError("OpenRouter returned no image data.", 502, "image_generation_empty");
}
