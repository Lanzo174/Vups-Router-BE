/**
 * Whether a durable request may reach a tool at all.
 *
 * Mirrors the frontend gate in src/localai/intentGate.js: the model decides
 * which tool to call; this decides whether any tool may run for this request.
 * A greeting, thanks or knowledge question is answered in chat — tools are
 * not offered, and a tool call the model emits anyway is rejected before it
 * can be recorded or executed. Affirmation follow-ups ("yes, go ahead")
 * inherit the intent of the recent conversation; greetings never do.
 */

export const EXECUTION_TOOLS = Object.freeze([
  "open_terminal",
  "run_command",
  "start_command",
  "stop_command",
  "launch_app",
  "close_app",
  "write_file",
  "append_file",
  "edit_file",
  "delete_path",
  "create_directory",
  "rename_path",
  "move_path",
  "copy_path",
  // Computer use input: acting on the desktop is execution. Observation
  // tools (capture_screen, list_open_windows, inspect_*, get_*_window,
  // get_application_status) stay eligible for inspect intent.
  "mouse_click",
  "mouse_double_click",
  "mouse_move",
  "mouse_drag",
  "mouse_scroll",
  "keyboard_type",
  "keyboard_press",
  "keyboard_hotkey",
  "keyboard_shortcuts",
  "focus_window",
  "minimize_window",
  "maximize_window",
  "restore_window",
  "close_window",
  "launch_application",
  "open_application",
  "switch_application",
  "clipboard_read",
  "clipboard_write",
  "mouse_down",
  "mouse_up",
  "keyboard_down",
  "keyboard_up",
  "ui_automation_invoke",
  "ui_automation_set_text",
  // Generation spends a configured provider and creates an artifact; it is
  // never part of an inspect-only turn. ask_user, web_search and
  // search_images stay observation-eligible (public, read-only).
  "generate_image"
]);

const EXECUTION_TOOL_SET = new Set(EXECUTION_TOOLS);

const SMALL_TALK =
  /^(?:(?:hi+|hey+|helo+|hello+|yo+)(?:\s+(?:there|all|everyone|guys))?|how\s+are\s+(?:you|things|it\s+going)|hola|ola|howdy|sup|good\s+(?:morning|afternoon|evening|night)|gm|gn|thanks?|thank\s+you|thx|ty|ok(?:ay)?|sure|yeah|yep|nope|yes|no|bye+|goodbye|later|test(?:ing)?|ping|who\s+are\s+you|what\s+can\s+you\s+do|help|please|go\s+ahead|appreciate\s+it)\b[\s!.?,]*$/i;

const GREETING_ONLY =
  /^(?:(?:hi+|hey+|helo+|hello+|yo+)(?:\s+(?:there|all|everyone|guys))?|hola|ola|howdy|sup|good\s+(?:morning|afternoon|evening|night)|gm|gn|bye+|goodbye)\b[\s!.?,]*$/i;

const QUESTION_OR_EXPLANATION =
  /^(?:what|why|when|where|which|who|whose|whom|explain|define|describe|compare|contrast|analy[sz]e|discuss|summari[sz]e|calculate|solve|meaning\s+of|difference\s+between|trade[- ]offs?|is\s+it\s+possible|help\s+me\s+(?:understand|explain|figure\s+out|grasp|know)|tell\s+me\s+(?:about|what|how|why|whether|if)|walk\s+me\s+through|show\s+me\s+(?:how|why|what)|how\s+(?:do|does|did|can|should|would|is|are|to)|can\s+you\s+(?:explain|describe|define|tell|walk|show|help|clarify)|could\s+you\s+(?:explain|describe|tell|show))\b/i;

const CODE_GENERATION =
  /^(?:write|create|make|generate|build|add|implement|program|code|draft|compose|design|give\s+me|show\s+me|come\s+up\s+with)\b/i;

const DISK_TARGET =
  /\b(?:files?|folders?|directories|directory|projects?|workspace|repos?|repository|codebase|paths?|drive|disk|documents?|downloads?|desktop)\b/i;

const ABSOLUTE_PATH = /(?:[A-Za-z]:[\\/]|\\\\|\/)/;
const FILE_NAME = /\b[\w][\w.-]*\.[a-z0-9]{1,12}\b/i;

function hasDiskTarget(text) {
  return ABSOLUTE_PATH.test(text) || FILE_NAME.test(text) || DISK_TARGET.test(text);
}

function classifySingle(text) {
  const request = String(text || "").trim();
  if (!request) return "none";
  if (SMALL_TALK.test(request)) return "none";
  const target = hasDiskTarget(request);
  // Questions about the screen/windows/apps are inspection, same as disk
  // questions (mirrors the frontend classifier so both gates agree).
  const screenTarget = /\b(?:screen|windows?|apps?|applications?|installed|running|visible)\b/i.test(request);
  const interrogative =
    QUESTION_OR_EXPLANATION.test(request) ||
    /^(?:is|are|does|do|did)\b/i.test(request);
  if (interrogative) return target || screenTarget ? "inspect" : "none";
  // An imperative screenshot request is desktop work even when it starts with
  // "give me" / "show me", which the code-generation rule would otherwise
  // classify as ordinary chat/code.
  const screenAction =
    /(?:^|[,;]\s*|\bthen\s+|\band\s+|\bplease\s+)(?:give|show|take|capture|grab|get)\s+(?:me\s+)?(?:a\s+|the\s+)?(?:screenshot|screen\s*shot)\b|\b(?:screenshot\s+of|capture\s+(?:the\s+)?(?:screen|window|page)|take\s+(?:a\s+)?picture\s+of\s+(?:the\s+)?(?:screen|window))\b/i.test(request);
  if (screenAction) return "action";
  // Explicit image generation/search is an action request even though it
  // starts with a code-generation verb ("generate…", "show me a picture…").
  const imageAction =
    /\b(?:generate|create|draw|make|design|render|produce)\b[^.]*\b(?:images?|picture|pictures|photo|photos|illustration|artwork)\b/i.test(request) ||
    // A realism demand ("look like a real one", "photorealistic") names a
    // picture without the word "image"; it must keep generate_image eligible
    // instead of classifying as ordinary chat with no tools at all.
    /\b(?:generate|create|draw|make|design|render|produce)\b[^.]*\b(?:photorealistic|realistic|lifelike|look(?:s|ing)?\s+like\s+(?:an?\s+)?real|real\s+one|real[- ]life)\b/i.test(request) ||
    /\b(?:find|search|look\s+for|show\s+me|get\s+me|give\s+me|bring\s+me|need|want)\b[^.]*\b(?:images?|pictures?|photos?)\b/i.test(request);
  if (imageAction) return "action";
  if (CODE_GENERATION.test(request)) return target ? "action" : "none";
  return "action";
}

/**
 * Classify one user turn in context. `history` is the conversation so far
 * (role/content rows); only short affirmations inherit a recent task intent,
 * greetings never do.
 */
export function classifyIntentForTurn(text, history = []) {
  const request = String(text || "").trim();
  if (!request) return "none";
  if (GREETING_ONLY.test(request)) return "none";
  const intent = classifySingle(request);
  if (intent !== "none") return intent;
  const words = request.split(/\s+/).filter(Boolean);
  if (words.length > 8) return intent;
  const recent = (Array.isArray(history) ? [...history].reverse() : [])
    .filter(entry => entry?.role === "user")
    .slice(0, 2);
  for (const entry of recent) {
    const previous = classifySingle(String(entry?.content || ""));
    if (previous !== "none") return previous;
  }
  return intent;
}

/**
 * True only when the whole message is a greeting ("hii", "hello", "good
 * morning"). Such turns answer the greeting itself: prior conversation —
 * however related — is not context for a greeting, and sending it upstream
 * invites the model to continue an old task instead of greeting back.
 */
export function isGreetingOnlyRequest(text) {
  const request = String(text || "").trim();
  return request.length > 0 && GREETING_ONLY.test(request);
}

/** Whether this specific tool may run under the classified intent. */
export function toolsEligibleForIntent(intent, tool) {
  if (intent === "none") return false;
  if (intent === "inspect") return !EXECUTION_TOOL_SET.has(String(tool || ""));
  return true;
}
