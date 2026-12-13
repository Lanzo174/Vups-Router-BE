import { Router } from "express";
import { imageGenerationRateLimiter, requireAuth } from "../middleware.js";
import { UsageError, acquireSlot, consumeDailyQuota, releaseSlot } from "../usage.js";
import {
  ImageGenerationError,
  assertImageGenerationConfigured,
  generateConfiguredImage,
  validateImagePrompt
} from "../imageGeneration.js";
import { generateImageWithFallback } from "../agent/modelRegistry.js";

const router = Router();

router.post("/generate", requireAuth, imageGenerationRateLimiter, async (req, res) => {
  if (req.user?.aiEnabled === false) {
    return res.status(403).json({
      message: "AI features have been disabled for your account by an administrator.",
      code: "ai_disabled"
    });
  }

  const promptCheck = validateImagePrompt(req.body?.prompt);
  if (promptCheck.error) {
    return res.status(400).json({ message: promptCheck.error, code: "image_prompt_invalid" });
  }

  // Generation goes through the Combo Core Brain registry: every genuinely
  // image-capable configured model is a candidate, ranked with per-config
  // quota buckets and sequential fallback. The server-environment Cloudflare
  // setup is only the last-resort fallback when nothing is configured.

  if (!acquireSlot(req.userId)) {
    return res.status(429).json({
      message: "Too many AI requests are already in flight for your account. Wait for them to finish and try again.",
      code: "concurrency_limit"
    });
  }
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    releaseSlot(req.userId);
  };
  res.on("close", release);

  const halted = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) halted.abort();
  });

  try {
    let result;
    try {
      result = await generateImageWithFallback(promptCheck.prompt, { userId: req.userId, signal: halted.signal });
    } catch (error) {
      if (error?.code !== "image_generation_not_configured") throw error;
      assertImageGenerationConfigured();
      try {
        await consumeDailyQuota(req.userId);
      } catch (quotaError) {
        if (quotaError instanceof UsageError) {
          release();
          return res.status(429).json({ message: quotaError.message, code: quotaError.code });
        }
        throw quotaError;
      }
      result = await generateConfiguredImage(promptCheck.prompt, halted.signal, null);
    }
    // The caller stopped waiting; a late image must not be written to a closed
    // response, and the turn that asked for it is already cancelled.
    if (halted.signal.aborted) return;
    return res.json({
      success: true,
      image: result.image,
      mimeType: result.mimeType,
      model: result.model
    });
  } catch (error) {
    if (halted.signal.aborted) return;
    const status = Number.isInteger(error?.status) ? error.status : 502;
    const code = typeof error?.code === "string" ? error.code : "image_generation_failed";
    if (status >= 500) console.error("Image generation failed:", code);
    return res.status(status).json({
      message: error instanceof ImageGenerationError ? error.message : "Image generation failed. Try again later.",
      code
    });
  } finally {
    release();
  }
});

export default router;
