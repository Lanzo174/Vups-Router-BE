/**
 * Deterministic ambiguity gate: when one request can mean materially
 * different work, the run stops and asks instead of guessing. Clear
 * requests (a named verb and target, or a target the recent conversation
 * already established) never reach this. Mirrored in
 * .ref-backend/src/agent/ambiguity.js for the durable worker; keep both
 * copies in step.
 */

const IMAGE_NOUN = /\b(images?|pictures?|photos?|pics?)\b/i;
const GENERATE_VERB = /\b(generate|create|draw|make|design|render|produce)\b/i;
const FIND_VERB = /\b(find|search|look\s+for|fetch|get me|give me|bring me|show me)\b/i;
const SCREENSHOT_VERB = /\b(screenshot|screen\s*shot|capture|grab)\b/i;

const KNOWN_BRANDS = [
  "ChatGPT", "Chrome", "Notepad", "Calculator", "File Explorer", "Explorer",
  "VS Code", "Visual Studio Code", "Edge", "Firefox", "PowerShell", "Terminal"
];

function hasKnownBrand(text) {
  for (const brand of KNOWN_BRANDS) {
    const pattern = new RegExp(`\\b${brand.replace(/\s+/g, "\\s+")}\\b`, "i");
    if (pattern.test(text)) return brand;
  }
  return null;
}

function brandFromImageRequest(text) {
  // Only a named application/product makes the request ambiguous between
  // generating, finding and screenshotting. A capitalized subject
  // ("Dog", "Lamborghini") is just the topic: "give me an image of a dog"
  // is a plain image search and must never stop to ask.
  return hasKnownBrand(text);
}

function historyHasTarget(history = []) {
  const rows = (Array.isArray(history) ? history : []).slice(-6);
  const text = rows.map(row => String(row?.content || "")).join("\n");
  return /[A-Za-z]:[\\/]|[\w-]+\.(?:txt|md|png|jpe?g|pdf|docx?|xlsx?|csv|html?)\b|\b(Chrome|ChatGPT|Notepad|Calculator|VS Code|Visual Studio Code|File Explorer|Explorer|Edge|Firefox)\b/i.test(text);
}

/**
 * @returns {null | {kind: string, question: string, options: string[]}}
 */
export function classifyAmbiguousRequest(rawText, { history = [], hasWorkspace = false } = {}) {
  const text = String(rawText || "").trim();
  if (!text) return null;

  // "I need a ChatGPT image": an image noun tied to a named app/product,
  // with no verb saying generate/find/screenshot. Each reading is different
  // work, so the user picks before anything runs.
  if (IMAGE_NOUN.test(text) && !GENERATE_VERB.test(text) && !FIND_VERB.test(text) && !SCREENSHOT_VERB.test(text)) {
    const brand = brandFromImageRequest(text);
    if (brand) {
      return {
        kind: "image-target",
        question: `What would you like me to do with this ${brand} image request?`,
        options: [
          `Find an existing image in ${brand}`,
          "Generate a new AI image",
          `Screenshot the ${brand} window`
        ]
      };
    }
  }

  // Deictic requests ("open that", "save it") with nothing in the recent
  // conversation for "that" to point at.
  const deictic = /\b(open|save|show|close|delete|move|copy|rename|send|print|attach|take)\s+(that|it|this|them|those)\b/i.exec(text);
  // "Save it" is handled by the destination check below: the missing fact
  // is where, and asking which one would not resolve it.
  if (deictic && deictic[1].toLowerCase() !== "save" && !historyHasTarget(history)) {
    const verb = deictic[1].toLowerCase();
    return {
      kind: "missing-target",
      question: `Which one should I ${verb}? I don't have a clear target from this conversation.`,
      options: []
    };
  }

  // "Save it" with no destination anywhere: no path in the text, no target
  // in history, and no workspace bound to default to.
  if (
    /\bsave\s+(it|this|that|the screenshot|the file|the image)\b/i.test(text) &&
    !/[A-Za-z]:[\\/]/.test(text) &&
    !/\b(?:in|to|at)\s+(?:my\s+|the\s+)?(workspace|folder|desktop|documents?|downloads?)\b/i.test(text) &&
    !hasWorkspace &&
    !historyHasTarget(history)
  ) {
    return {
      kind: "missing-destination",
      question: "Where should I save it?",
      options: []
    };
  }

  return null;
}
