import { Router } from "express";
import { chatRateLimiter, requireAuth } from "../middleware.js";
import { SearchError, searchImages, searchWeb } from "../searchProviders.js";

const router = Router();

/**
 * Public web/image search for the signed-in account. This is the
 * PUBLIC_WEB_SEARCH category: ordinary read-only public queries never ask
 * per query, and the route grants nothing else (no logins, forms, downloads
 * or local-file access from a search result).
 */
router.post("/", requireAuth, chatRateLimiter, async (req, res) => {
  const query = typeof req.body?.query === "string" ? req.body.query.trim() : "";
  const type = req.body?.type === "images" ? "images" : "web";
  if (!query || query.length > 300) {
    return res.status(400).json({ message: "Enter a search query up to 300 characters.", code: "invalid_query" });
  }
  const providers = Array.isArray(req.body?.providers)
    ? req.body.providers.filter(id => typeof id === "string").slice(0, 6)
    : undefined;
  try {
    const outcome = type === "images"
      ? await searchImages(query, { limit: req.body?.limit, providers })
      : await searchWeb(query, { limit: req.body?.limit, providers });
    return res.json({
      query,
      type,
      results: outcome.results,
      failures: outcome.failures,
      ...(outcome.requestedCount != null ? { requestedCount: outcome.requestedCount, limit: outcome.limit } : {}),
      ...(outcome.relevance ? { relevance: outcome.relevance } : {})
    });
  } catch (error) {
    if (error instanceof SearchError) {
      return res.status(error.status).json({ message: error.message, code: error.code, failures: error.failures });
    }
    return res.status(502).json({ message: "Search failed. Try again in a moment.", code: "search_failed" });
  }
});

export default router;
