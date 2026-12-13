/**
 * Unified public web + image search over several providers behind one
 * interface. Public read-only search needs no per-query approval and no API
 * key for the keyless providers (Wikipedia, DuckDuckGo, Bing, Google
 * Images); Brave is used only when BRAVE_SEARCH_API_KEY is configured.
 * Providers are attempted in order, results are deduplicated, and every
 * failure is reported by code — results are never fabricated when a
 * provider is unreachable, rate-limited or serving a consent/captcha page
 * (those are reported as unavailable, never bypassed).
 */
import { createHash } from "node:crypto";
import { MAX_MESSAGE_IMAGE_CHARS } from "./conversation.js";

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36 VupsRouter/2.1";
const FETCH_TIMEOUT_MS = 12000;
const MAX_HTML_CHARS = 1_500_000;
const MAX_IMAGE_BYTES = 1_200_000;

export class SearchError extends Error {
  constructor(message, code = "search_unavailable", failures = []) {
    super(message);
    this.name = "SearchError";
    this.code = code;
    this.status = code === "search_unavailable" ? 503 : 502;
    this.failures = failures;
  }
}

function providerFailure(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

async function fetchText(url, { headers = {}, userAgent } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      headers: { "User-Agent": userAgent || USER_AGENT, Accept: "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8", ...headers },
      signal: controller.signal,
      redirect: "follow"
    });
    if (response.status === 429) throw providerFailure("rate_limited", "Search provider rate-limited the request.");
    if (response.status >= 500) throw providerFailure("provider_unavailable", `Search provider answered HTTP ${response.status}.`);
    if (response.status >= 400) throw providerFailure("provider_rejected", `Search provider answered HTTP ${response.status}.`);
    const text = await response.text();
    if (text.length > MAX_HTML_CHARS) throw providerFailure("provider_unavailable", "Search provider returned an oversized response.");
    return { text, headers: response.headers, url: response.url };
  } catch (error) {
    if (error?.code) throw error;
    if (error?.name === "AbortError") throw providerFailure("provider_timeout", "Search provider did not answer in time.");
    throw providerFailure("provider_unreachable", "Search provider could not be reached.");
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJson(url, options = {}) {
  const { text } = await fetchText(url, options);
  try {
    return JSON.parse(text);
  } catch {
    throw providerFailure("provider_unavailable", "Search provider returned an unreadable answer.");
  }
}

function decodeEntities(value) {
  return String(value || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)));
}

function stripTags(value) {
  return decodeEntities(String(value || "").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
}

function bounded(value, limit) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  return text.length > limit ? text.slice(0, limit) : text;
}

function dedupeKey(url) {
  try {
    const parsed = new URL(url);
    return `${parsed.hostname.replace(/^www\./, "")}${parsed.pathname.replace(/\/$/, "")}`.toLowerCase();
  } catch {
    return String(url || "").toLowerCase();
  }
}

function sniffImageMime(bytes) {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  return "";
}

async function fetchImageBytes(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      headers: { "User-Agent": USER_AGENT, Accept: "image/avif,image/webp,image/png,image/jpeg,*/*;q=0.8" },
      signal: controller.signal,
      redirect: "follow"
    });
    if (!response.ok) throw providerFailure("fetch_failed", `Image host answered HTTP ${response.status}.`);
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > MAX_IMAGE_BYTES) {
      throw providerFailure("too_large", "Image is too large to display in chat.");
    }
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > MAX_IMAGE_BYTES) throw providerFailure("too_large", "Image is too large to display in chat.");
    return buffer;
  } catch (error) {
    if (error?.code) throw error;
    throw providerFailure("fetch_failed", "Image could not be downloaded.");
  } finally {
    clearTimeout(timer);
  }
}

// ─── Providers ──────────────────────────────────────────────────────────────

const WIKIPEDIA_USER_AGENT = "VupsRouter/2.1.11 (desktop AI assistant; https://opencode.ai/docs)";

const wikipedia = {
  id: "wikipedia",
  label: "Wikipedia",
  async web(query, limit) {
    const payload = await fetchJson(
      `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&srlimit=${limit}&format=json&origin=*`,
      { userAgent: WIKIPEDIA_USER_AGENT }
    );
    return (payload?.query?.search || []).map(item => ({
      title: bounded(item.title, 200),
      url: `https://en.wikipedia.org/?curid=${item.pageid}`,
      snippet: bounded(stripTags(item.snippet), 400),
      provider: "wikipedia",
      providerLabel: "Wikipedia"
    }));
  },
  async images(query, limit) {
    const payload = await fetchJson(
      `https://en.wikipedia.org/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(`filetype:bitmap ${query}`)}&gsrlimit=${limit}&prop=imageinfo&iiprop=url%7Csize&iiurlwidth=400&format=json&origin=*`,
      { userAgent: WIKIPEDIA_USER_AGENT }
    );
    const pages = Object.values(payload?.query?.pages || {});
    const results = [];
    for (const page of pages) {
      const info = page?.imageinfo?.[0];
      if (!info?.url) continue;
      results.push({
        title: bounded(page.title || query, 200),
        imageUrl: info.thumburl || info.url,
        pageUrl: info.descriptionurl || `https://en.wikipedia.org/wiki/${encodeURIComponent(page.title || "")}`,
        provider: "wikipedia",
        providerLabel: "Wikipedia"
      });
    }
    return results;
  }
};

const duckduckgo = {
  id: "duckduckgo",
  label: "DuckDuckGo",
  async web(query, limit) {
    const { text } = await fetchText(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`);
    if (/anomaly|captcha|blocked/i.test(text)) {
      throw providerFailure("provider_blocked", "DuckDuckGo served a bot check instead of results.");
    }
    const results = [];
    const pattern = /<a[^>]+class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?class="result__snippet"[^>]*>([\s\S]*?)<\/a>/gi;
    let match;
    while ((match = pattern.exec(text)) && results.length < limit) {
      const href = decodeEntities(match[1]);
      let url = href;
      try {
        const parsed = new URL(href, "https://html.duckduckgo.com");
        url = parsed.searchParams.get("uddg") || href;
      } catch {}
      if (!/^https?:\/\//i.test(url)) continue;
      results.push({
        title: bounded(stripTags(match[2]), 200),
        url,
        snippet: bounded(stripTags(match[3]), 400),
        provider: "duckduckgo",
        providerLabel: "DuckDuckGo"
      });
    }
    return results;
  },
  async images(query, limit) {
    const fetchToken = async () => {
      const landing = await fetchText(`https://duckduckgo.com/?q=${encodeURIComponent(query)}&iax=images&ia=images`);
      return /vqd=['"]([^'"]+)['"]/.exec(landing.text)?.[1];
    };
    let token = await fetchToken();
    if (!token) throw providerFailure("provider_unavailable", "DuckDuckGo image search did not provide a session token.");
    const fetchResults = activeToken => fetchJson(
      `https://duckduckgo.com/i.js?l=us-en&o=json&q=${encodeURIComponent(query)}&vqd=${encodeURIComponent(activeToken)}&f=&p=1&v7.1`,
      { headers: { Referer: "https://duckduckgo.com/" } }
    );
    let payload;
    try {
      payload = await fetchResults(token);
    } catch (error) {
      // A stale session token is the common transient failure here; one
      // fresh token and one retry, then the failure is reported as-is.
      if (error?.code !== "provider_rejected" && error?.code !== "rate_limited") throw error;
      token = await fetchToken();
      if (!token) throw error;
      payload = await fetchResults(token);
    }
    return (payload?.results || []).slice(0, limit).map(item => ({
      title: bounded(item.title, 200),
      imageUrl: item.image,
      // The thumbnail is what gets fetched for the chat preview: originals
      // are routinely too large for a message attachment.
      previewUrl: item.thumbnail,
      pageUrl: item.url,
      provider: "duckduckgo",
      providerLabel: "DuckDuckGo"
    })).filter(item => item.imageUrl);
  }
};

const bing = {
  id: "bing",
  label: "Bing",
  async web(query, limit) {
    const { text } = await fetchText(`https://www.bing.com/search?q=${encodeURIComponent(query)}&format=rss`);
    const results = [];
    const pattern = /<item>([\s\S]*?)<\/item>/gi;
    let match;
    while ((match = pattern.exec(text)) && results.length < limit) {
      const title = /<title>([\s\S]*?)<\/title>/i.exec(match[1])?.[1];
      const link = /<link>([\s\S]*?)<\/link>/i.exec(match[1])?.[1];
      const description = /<description>([\s\S]*?)<\/description>/i.exec(match[1])?.[1];
      const url = decodeEntities(link || "");
      if (!/^https?:\/\//i.test(url)) continue;
      results.push({ title: bounded(stripTags(title), 200), url, snippet: bounded(stripTags(description), 400), provider: "bing", providerLabel: "Bing" });
    }
    return results;
  },
  async images(query, limit) {
    const { text } = await fetchText(`https://www.bing.com/images/search?q=${encodeURIComponent(query)}`);
    // Current Bing markup, verified live: each result is a chunk starting at
    // its img_cont thumbnail. Inside the same chunk sit the detail anchor
    // carrying mediaurl= (the ORIGINAL image), the lnkw anchor (the real
    // source page + domain), and an inflnk anchor whose aria-label is the
    // result's real title. The img alt is the generic "Image result for
    // <query>" for every result and must never be treated as a title.
    // Parsing per chunk keeps each image bound to its own title/source.
    const results = [];
    // The detail anchor opens BEFORE its img_cont div and carries mediaurl;
    // the lnkw source link and the inflnk aria-label title follow the
    // thumbnail inside the same result block. One regex over the whole
    // block keeps every field bound to its own result.
    const blockPattern = /<a[^>]*\bhref="([^"]*mediaurl=[^"]*)"[^>]*>\s*<div class="img_cont[^"]*">\s*(<img[^>]*\b(?:src|data-src)="[^"]+"[^>]*>)([\s\S]*?)(?=<a[^>]*\bhref="[^"]*mediaurl=|<div class="img_cont|$)/gi;
    let match;
    while ((match = blockPattern.exec(text)) && results.length < limit) {
      const tail = match[3] || "";
      let original = "";
      try {
        original = new URL(decodeEntities(match[1]), "https://www.bing.com").searchParams.get("mediaurl") || "";
      } catch {}
      const imgTag = match[2] || "";
      const thumb = decodeEntities(/\b(?:src|data-src)="([^"]+)"/.exec(imgTag)?.[1] || "");
      if (!/^https?:\/\//i.test(thumb) && !/^https?:\/\//i.test(original)) continue;
      const lnkw = /<div class="lnkw"><a[^>]*\bhref="([^"]+)"[^>]*>([^<]*)<\/a>/.exec(tail);
      const pageUrl = lnkw ? decodeEntities(lnkw[1]) : "";
      const domain = lnkw ? stripTags(lnkw[2]) : "";
      const ariaTitle = /class="inflnk" aria-label="([^"]+)"/.exec(tail)?.[1] || "";
      const altTitle = /\balt="([^"]*)"/.exec(imgTag)?.[1] || "";
      const genericAlt = /^image result for\b/i.test(altTitle);
      // Never fall back to the query itself: a title synthesized from the
      // search terms would make every candidate look relevant to the gate.
      const title = bounded(
        (ariaTitle ? decodeEntities(ariaTitle) : "") ||
        (genericAlt ? "" : decodeEntities(altTitle)) ||
        domain ||
        "",
        200
      );
      const previewUrl = /^https?:\/\//i.test(thumb)
        ? thumb.replace(/([?&])w=\d+/, "$1800").replace(/([?&])h=\d+/, "$1600")
        : "";
      results.push({
        title,
        altTitle: decodeEntities(altTitle),
        imageUrl: /^https?:\/\//i.test(original) ? original : previewUrl,
        previewUrl,
        pageUrl: /^https?:\/\//i.test(pageUrl) ? pageUrl : (/^https?:\/\//i.test(original) ? original : previewUrl),
        provider: "bing",
        providerLabel: "Bing"
      });
    }
    return results;
  }
};

const google = {
  id: "google",
  label: "Google Images",
  async images(query, limit) {
    // Official Custom Search API when configured; the scrape below is a
    // best-effort fallback that honestly reports unavailable when Google
    // serves its JS shell or a consent/bot-check page.
    const cseKey = String(process.env.GOOGLE_CSE_API_KEY || "").trim();
    const cseId = String(process.env.GOOGLE_CSE_ID || "").trim();
    if (cseKey && cseId) {
      const payload = await fetchJson(
        `https://www.googleapis.com/customsearch/v1?q=${encodeURIComponent(query)}&cx=${encodeURIComponent(cseId)}&key=${encodeURIComponent(cseKey)}&searchType=image&num=${Math.min(10, limit)}`
      );
      return (payload?.items || []).map(item => ({
        title: bounded(item.title, 200),
        imageUrl: item.link,
        previewUrl: item.image?.thumbnailLink,
        pageUrl: item.image?.contextLink || item.link,
        provider: "google",
        providerLabel: "Google Images"
      })).filter(item => /^https?:\/\//i.test(item.imageUrl || ""));
    }
    const { text } = await fetchText(`https://www.google.com/search?tbm=isch&q=${encodeURIComponent(query)}`);
    if (/consent\.google\.com|unusual traffic|captcha/i.test(text)) {
      throw providerFailure("provider_blocked", "Google served a consent or bot-check page instead of image results.");
    }
    const results = [];
    const pattern = /<a[^>]*href="(\/url\?q=[^"]+)"[^>]*>\s*<img[^>]*src="([^"]+)"[^>]*?(?:alt="([^"]*)")?[^>]*>/gi;
    let match;
    while ((match = pattern.exec(text)) && results.length < limit) {
      let pageUrl = "";
      try {
        pageUrl = new URL(decodeEntities(match[1]), "https://www.google.com").searchParams.get("q") || "";
      } catch {}
      const imageUrl = decodeEntities(match[2]);
      if (!/^https?:\/\//i.test(imageUrl) || !/^https?:\/\//i.test(pageUrl)) continue;
      results.push({
        title: bounded(decodeEntities(match[3] || query), 200),
        imageUrl,
        pageUrl,
        provider: "google",
        providerLabel: "Google Images"
      });
    }
    if (results.length === 0) {
      throw providerFailure("provider_unavailable", "Google Images returned no parseable results.");
    }
    return results;
  }
};

const brave = {
  id: "brave",
  label: "Brave Search",
  requireKey() {
    if (!String(process.env.BRAVE_SEARCH_API_KEY || "").trim()) {
      throw providerFailure("not_configured", "Brave Search needs BRAVE_SEARCH_API_KEY on the server.");
    }
  },
  async web(query, limit) {
    this.requireKey();
    const payload = await fetchJson(
      `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${limit}`,
      { headers: { "X-Subscription-Token": String(process.env.BRAVE_SEARCH_API_KEY || "").trim(), Accept: "application/json" } }
    );
    return (payload?.web?.results || []).map(item => ({
      title: bounded(item.title, 200),
      url: item.url,
      snippet: bounded(stripTags(item.description), 400),
      provider: "brave",
      providerLabel: "Brave Search"
    })).filter(item => /^https?:\/\//i.test(item.url || ""));
  },
  async images(query, limit) {
    this.requireKey();
    const payload = await fetchJson(
      `https://api.search.brave.com/res/v1/images/search?q=${encodeURIComponent(query)}&count=${limit}`,
      { headers: { "X-Subscription-Token": String(process.env.BRAVE_SEARCH_API_KEY || "").trim(), Accept: "application/json" } }
    );
    return (payload?.results || []).map(item => ({
      title: bounded(item.title, 200),
      imageUrl: item.properties?.url || item.thumbnail?.src,
      previewUrl: item.thumbnail?.src,
      pageUrl: item.url,
      provider: "brave",
      providerLabel: "Brave Search"
    })).filter(item => /^https?:\/\//i.test(item.imageUrl || ""));
  }
};

export const SEARCH_PROVIDERS = Object.freeze({ wikipedia, duckduckgo, bing, google, brave });

const DEFAULT_WEB_PROVIDERS = ["duckduckgo", "bing", "wikipedia", "brave"];
const DEFAULT_IMAGE_PROVIDERS = ["google", "bing", "duckduckgo", "wikipedia", "brave"];

function resolveProviders(requested, fallback) {
  const wanted = Array.isArray(requested) && requested.length > 0
    ? requested.map(id => String(id).trim().toLowerCase()).filter(id => SEARCH_PROVIDERS[id])
    : null;
  const envList = String(process.env.SEARCH_PROVIDERS || "")
    .split(",")
    .map(id => id.trim().toLowerCase())
    .filter(id => SEARCH_PROVIDERS[id]);
  const ordered = wanted || (envList.length > 0 ? envList : fallback);
  return ordered
    .map(id => SEARCH_PROVIDERS[id])
    .filter(provider => provider && (typeof provider.available !== "function" || provider.available()));
}

async function collect(providerList, run, limit, accept = () => true) {
  const results = [];
  const seen = new Set();
  const failures = [];
  for (const provider of providerList) {
    if (results.length >= limit) break;
    try {
      const found = await run(provider);
      for (const item of found || []) {
        const key = dedupeKey(item.url || item.imageUrl || "");
        if (!key || seen.has(key)) continue;
        seen.add(key);
        if (!accept(item)) continue;
        results.push(item);
        if (results.length >= limit) break;
      }
    } catch (error) {
      failures.push({ provider: provider.id, code: String(error?.code || "provider_unavailable").slice(0, 60) });
    }
  }
  return { results, failures };
}

export async function searchWeb(query, { limit = 5, providers } = {}) {
  const count = Math.min(10, Math.max(1, Math.floor(Number(limit) || 5)));
  const list = resolveProviders(providers, DEFAULT_WEB_PROVIDERS).filter(p => typeof p.web === "function");
  const { results, failures } = await collect(list, provider => provider.web(query, count), count);
  if (results.length === 0 && failures.length > 0) {
    throw new SearchError("Web search is unavailable right now. No search provider could be reached.", "search_unavailable", failures);
  }
  return { results, failures };
}

export const MAX_IMAGE_RESULTS = 20;

// ─── Relevance gate (metadata) ──────────────────────────────────────────────
// Keyword presence in provider results is not proof an image depicts the
// subject, but it is a real filter: candidates whose title/source metadata
// contains none of the requested subject tokens, or that are obviously not
// photographs (tutorials, drawings, logos), never reach the gallery. This
// is metadata evidence only — no vision inspection is claimed from it.
const GENERIC_QUERY_WORDS = new Set([
  "image", "images", "picture", "pictures", "photo", "photos", "pic", "pics",
  "car", "cars", "vehicle", "vehicles", "show", "find", "search", "look", "get", "give", "bring", "need", "want"
]);
const COLOR_WORDS = new Set([
  "red", "blue", "black", "white", "silver", "grey", "gray", "green",
  "yellow", "orange", "purple", "pink", "brown", "gold", "bronze"
]);
const JUNK_TITLE_PATTERN = /\b(how to draw|drawing|sketch|tutorial|coloring|colouring|cartoon|clipart|logo|icon|poster|meme|wallpaper|advertisement)\b/i;

export function subjectTokens(query) {
  return String(query || "")
    .toLowerCase()
    .match(/[a-z0-9]+/g)?.filter(word => word.length > 2 && !GENERIC_QUERY_WORDS.has(word)) || [];
}

function urlEvidence(url) {
  // Host + path only: a search URL's own query string (?q=Lamborghini…)
  // would make every candidate "relevant" by construction.
  try {
    const parsed = new URL(url);
    let pathname = parsed.pathname;
    try { pathname = decodeURIComponent(pathname); } catch {}
    return `${parsed.hostname} ${pathname}`;
  } catch {
    return String(url || "").split("?")[0];
  }
}

export function candidatePassesRelevance(query, candidate) {
  const rawTitle = String(candidate?.title || "");
  const junkEvidence = `${rawTitle} ${candidate?.altTitle || ""}`;
  if (JUNK_TITLE_PATTERN.test(junkEvidence) && !JUNK_TITLE_PATTERN.test(String(query || ""))) return false;
  const tokens = subjectTokens(query);
  const required = tokens.filter(token => !COLOR_WORDS.has(token));
  if (required.length === 0) return true;
  // A generic "Image result for <query>" title is the search page talking,
  // not evidence about this image, so it contributes nothing.
  const titleEvidence = /^image result for\b/i.test(rawTitle) ? "" : rawTitle;
  const haystack = `${titleEvidence} ${urlEvidence(candidate?.pageUrl)} ${urlEvidence(candidate?.imageUrl)}`.toLowerCase();
  return required.every(token => haystack.includes(token));
}

export async function searchImages(query, { limit = 4, providers } = {}) {
  const requested = Math.floor(Number(limit) || 4);
  const count = Math.min(MAX_IMAGE_RESULTS, Math.max(1, requested));
  const list = resolveProviders(providers, DEFAULT_IMAGE_PROVIDERS).filter(p => typeof p.images === "function");
  // Over-fetch candidates: article pages and dead URLs are rejected by the
  // byte validation below, so the loop keeps going until the requested
  // number of VALID images is attached or candidates run out.
  const candidateLimit = Math.min(60, count * 3);
  // Relevance is applied during collection, not after: a junk-heavy first
  // provider must not starve later providers that return genuine results.
  let relevantSeen = 0;
  let acceptedSeen = 0;
  const collected = await collect(
    list,
    provider => provider.images(query, candidateLimit),
    candidateLimit,
    candidate => {
      relevantSeen += 1;
      const passes = candidatePassesRelevance(query, candidate);
      if (passes) acceptedSeen += 1;
      return passes;
    }
  );
  const failures = collected.failures;
  const candidates = collected.results;
  const relevantRejected = relevantSeen - acceptedSeen;
  const results = [];
  const seenHashes = new Set();
  let attachedCount = 0;
  for (const candidate of candidates) {
    if (attachedCount >= count) break;
    const base = {
      title: candidate.title,
      imageUrl: candidate.imageUrl,
      pageUrl: candidate.pageUrl,
      provider: candidate.provider,
      providerLabel: candidate.providerLabel,
      dataUrl: null,
      mimeType: "",
      retrievalStatus: "fetch_failed"
    };
    try {
      const bytes = await fetchImageBytes(candidate.previewUrl || candidate.imageUrl);
      const mimeType = sniffImageMime(bytes);
      if (!mimeType) {
        results.push({ ...base, retrievalStatus: "unsupported_type" });
        continue;
      }
      const dataUrl = `data:${mimeType};base64,${bytes.toString("base64")}`;
      if (dataUrl.length > MAX_MESSAGE_IMAGE_CHARS) {
        results.push({ ...base, mimeType, retrievalStatus: "too_large" });
        continue;
      }
      const hash = createHash("sha256").update(bytes).digest("hex");
      if (seenHashes.has(hash)) {
        results.push({ ...base, mimeType, retrievalStatus: "duplicate" });
        continue;
      }
      seenHashes.add(hash);
      results.push({ ...base, dataUrl, mimeType, retrievalStatus: "attached", sha256: hash });
      attachedCount += 1;
    } catch (error) {
      results.push({ ...base, retrievalStatus: String(error?.code || "fetch_failed") });
    }
  }
  const attached = results.filter(result => result.retrievalStatus === "attached");
  if (attached.length === 0 && failures.length > 0 && candidates.length === 0) {
    throw new SearchError("Image search is unavailable right now. No image provider could be reached.", "search_unavailable", failures);
  }
  return {
    results,
    failures,
    requestedCount: requested,
    limit: count,
    relevance: {
      mode: "metadata",
      candidates: collected.results.length,
      rejected: relevantRejected,
      visionVerified: false
    }
  };
}
