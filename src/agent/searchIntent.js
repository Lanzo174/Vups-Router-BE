/**
 * Deterministic image-intent classification for the desktop fast path.
 * Explicit generation and explicit image-search phrasing are acted on
 * directly (the model still writes the final answer from the results);
 * anything else falls through to the model, which has the same tools.
 */

const GENERATE_VERB = /\b(generate|create|draw|make|design|render|produce)\b/i;
const IMAGE_NOUN = /\b(images?|picture|pictures|photo|photos|illustration)\b/i;
const FIND_VERB = /\b(find|search|look\s+for|fetch)\b/i;
// A realism demand names a picture even when the word "image" never appears:
// "Generate a Car Look like a Real one!" must route to generation exactly
// like "Generate a Boy image" does. Without this cue the turn fell through
// to a text-only model, which apologized and substituted ASCII art.
const REALISM_GENERATE =
  /\b(?:generate|create|draw|make|design|render|produce)\b[^.]*\b(?:photorealistic|realistic|lifelike|look(?:s|ing)?\s+like\s+(?:an?\s+)?real|real\s+one|real[- ]life)\b/i;

export function classifyImageRequest(rawText) {
  const text = String(rawText || "").trim();
  if (!text || /\bscreenshot\b/i.test(text)) return null;

  const generateMatch = new RegExp(
    `\\b(?:generate|create|draw|make|design|render|produce)\\b[^.]*\\b(?:images?|picture|pictures|photo|photos|illustration|artwork)\\b`,
    "i"
  ).exec(text);
  // Draw/design/render name a visual act by themselves ("draw a mountain").
  const visualVerbOnly = /^\s*(?:please\s+)?(?:draw|design|render|sketch|paint|illustrate)\b/i.test(text);
  const realismMatch = REALISM_GENERATE.test(text);
  if (generateMatch || visualVerbOnly || realismMatch || /\bAI[- ]generated image\b/i.test(text)) {
    let prompt = text
      .replace(/^(please\s+)?(generate|create|draw|make|design|render|produce)(\s+an?|\s+the)?\s+/i, "")
      .replace(/\b(image|picture|photo|illustration)\b/i, "image")
      .trim();
    if (realismMatch && !/photorealistic/i.test(prompt)) {
      prompt = `${prompt.replace(/!+\s*$/, "").trim()}, photorealistic`;
    }
    return { kind: "generate", prompt: prompt || text };
  }

  const findMatch = /\b(?:find(?:\s+me)?|search(?:\s+for)?|look\s+for|show\s+me|get\s+me|give\s+me|bring\s+me|need|want)\b[^.]*\b(?:images?|pictures?|photos?)\b/i.exec(text);
  if (findMatch && IMAGE_NOUN.test(text) && !GENERATE_VERB.test(text)) {
    const queryMatch = /\b(?:images?|pictures?|photos?)\s+(?:of|about|for)\s+(.+?)(?:\.|$)/i.exec(text);
    const query = (queryMatch?.[1] || text)
      .replace(/^(?:find(?:\s+me)?|search(?:\s+for)?|look\s+for|show\s+me|get\s+me|give\s+me|bring\s+me|need|want)\s+/i, "")
      .replace(/^(?:an?\s+|the\s+)?(?:images?|pictures?|photos?)\s+(?:of|about|for)\s+/i, "")
      .replace(/^(?:a|an|the)\s+/i, "")
      .trim();
    // Quantity is its own fact, never part of the subject: "4 images of X",
    // "4 image of jesko car", spelled-out numbers included.
    const words = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8 };
    const quantityMatch = /\b(\d+|one|two|three|four|five|six|seven|eight)\s+(?:images?|pictures?|photos?)\b/i.exec(text);
    const parsed = quantityMatch
      ? (words[quantityMatch[1].toLowerCase()] ?? Number(quantityMatch[1]))
      : NaN;
    const requestedQuantity = Number.isFinite(parsed) ? Math.max(1, parsed) : null;
    const limit = requestedQuantity != null ? Math.min(20, requestedQuantity) : 4;
    return { kind: "search", query: query || text, limit, requestedQuantity };
  }

  return null;
}
