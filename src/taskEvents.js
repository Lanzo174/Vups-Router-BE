import TaskRun, {
  MAX_PROGRESS_EVENTS,
  MAX_PROGRESS_MESSAGE_CHARS,
  MAX_PROGRESS_PATH_CHARS
} from "./taskRun.js";

/**
 * Progress events describe work that actually happened: a call the model issued,
 * a result the app reported, a provider attempt, the final answer. Every field is
 * derived from payloads this route already receives and validates, so the log
 * cannot claim a step the run never took, and nothing here runs on a timer.
 */

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;

// Which argument names the thing the user would recognise. "content" is
// deliberately absent: a write_file call carries the whole file and a read_file
// result carries its text, and neither belongs in a progress line that is stored
// and echoed back to the client.
const CALL_PATH_KEYS = Object.freeze(["path", "source", "directory", "query", "command", "url"]);
const RESULT_PATH_KEYS = Object.freeze(["path", "source", "directory", "destination"]);
// The two calls that put a skill package's own text in front of the model.
// list_skills only names what is installed, so it is deliberately absent.
const SKILL_TOOLS = Object.freeze(["use_skill", "read_skill_reference"]);

export function progressText(value, limit = MAX_PROGRESS_MESSAGE_CHARS) {
  const text = String(value ?? "").replace(CONTROL_CHARS, " ").replace(/\s+/g, " ").trim();
  if (text.length <= limit) return text;
  return `${text.slice(0, limit - 1)}…`;
}

export function progressPath(value) {
  return progressText(value, MAX_PROGRESS_PATH_CHARS);
}

function parseJson(value) {
  try {
    return JSON.parse(String(value ?? ""));
  } catch (error) {
    return null;
  }
}

function firstStringKey(source, keys) {
  if (!source || typeof source !== "object") return "";
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

/** The tool and the target of one model-issued call, with no file contents. */
export function describeToolCall(call) {
  const tool = String(call?.function?.name ?? "").trim().slice(0, 60);
  const args = parseJson(call?.function?.arguments);
  return { tool, path: progressPath(firstStringKey(args, CALL_PATH_KEYS)), id: String(call?.id ?? "") };
}

function eventFields(event) {
  return {
    phase: String(event.phase ?? "tool").slice(0, 20),
    status: event.status === undefined ? "completed" : event.status,
    message: progressText(event.message),
    tool: String(event.tool ?? "").slice(0, 60),
    path: progressPath(event.path),
    code: String(event.code ?? "").slice(0, 60),
    callId: String(event.callId ?? "").slice(0, 120),
    key: String(event.key ?? "").slice(0, 64),
    clarificationId: String(event.clarificationId ?? "").slice(0, 80),
    at: event.at instanceof Date ? event.at : new Date()
  };
}

/**
 * The next number in the one sequence both stored windows share.
 *
 * Reading only the last row of `events` was enough while that was the whole log.
 * Permission rows now arrive between two rounds and land in their own window, so
 * a round that numbered from its own copy would hand its first new row the same
 * number as an approval that was stored while the model was still answering —
 * and the timeline is ordered by that number.
 */
export function nextSeq(run) {
  let last = 0;
  for (const row of [...(run?.events || []), ...(run?.approvals || [])]) {
    if (Number.isFinite(row?.seq) && row.seq > last) last = row.seq;
  }
  return last + 1;
}

/**
 * Number and attach new events to the run, keeping only the most recent window.
 * Returns exactly the events that were added, so the same objects the client is
 * shown are the ones in the stored log.
 */
export function appendRunEvents(run, events = []) {
  const added = [];
  let seq = nextSeq(run);
  for (const event of events) {
    if (!event) continue;
    added.push({ ...eventFields(event), seq: seq++ });
  }
  if (added.length === 0) return added;
  run.events = [...(run.events || []), ...added].slice(-MAX_PROGRESS_EVENTS);
  return added;
}

/** One row per call the model asked for, marked as running until the app reports. */
export function toolCallEvents(toolCalls = []) {
  return toolCalls.map(call => {
    const { tool, path, id } = describeToolCall(call);
    return {
      phase: "tool",
      status: "running",
      tool,
      path,
      callId: id,
      message: path ? `${tool} ${path}` : tool
    };
  });
}

/**
 * The messages this turn added: everything after the last user message. The
 * desktop client resends the whole conversation every round, so a rule that
 * looks at older history would re-report work from a previous turn.
 */
function turnMessages(messages = []) {
  let start = 0;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === "user") {
      start = index + 1;
      break;
    }
  }
  return messages.slice(start);
}

/** The calls named by this turn's assistant messages, by id. */
function callsById(messages = []) {
  const calls = new Map();
  for (const message of messages) {
    if (message?.role !== "assistant" || !Array.isArray(message.tool_calls)) continue;
    for (const call of message.tool_calls) {
      if (call?.id) calls.set(call.id, call);
    }
  }
  return calls;
}

function resultRow(call, payload) {
  const { tool, path: callPath, id } = describeToolCall(call);
  if (!tool) return null;
  const ok = payload?.ok === true;
  const code = ok ? "" : progressText(payload?.error?.code || "unknown", 60);
  const path = progressPath(ok ? firstStringKey(payload?.data, RESULT_PATH_KEYS) || callPath : callPath);
  return {
    phase: "tool",
    status: ok ? "completed" : "failed",
    tool,
    path,
    code,
    callId: id,
    message: ok ? `${tool} completed${path ? ` (${path})` : ""}` : `${tool} failed: ${code || "unknown"}`
  };
}

/**
 * The tools whose result carries a real process outcome. Their payload holds the
 * exit code Windows reported, so the log can say what the command did instead of
 * only that the tool call came back.
 */
const COMMAND_TOOLS = Object.freeze(["run_command", "start_command", "command_output"]);

const COUNT_PAIRS = Object.freeze([
  ["passed", /(\d[\d,]*)\s*(?:passed|passing)/i],
  ["failed", /(\d[\d,]*)\s*(?:failed|failing|failures)/i],
  ["skipped", /(\d[\d,]*)\s*(?:skipped|pending|ignored)/i],
  ["total", /(\d[\d,]*)\s*(?:total|tests? total)/i]
]);

// Some runners print the label first and one count per line — node:test's own
// summary says "# pass 713" and "# fail 3". Anchored at both ends, so a label
// inside a longer line cannot be read as a bare tally.
const LABEL_FIRST = Object.freeze([
  ["total", /^tests?\b[\s:]*(\d[\d,]*)$/i],
  ["passed", /^pass(?:ing|ed)?\b[\s:]*(\d[\d,]*)$/i],
  ["failed", /^fail(?:ed|ure|ures|s)?\b[\s:]*(\d[\d,]*)$/i],
  ["skipped", /^skip(?:ped)?\b[\s:]*(\d[\d,]*)$/i]
]);

// The lines a summary is allowed to come from. Each one is a runner's own
// headline, so a stray "3 failed" inside a stack trace cannot become a tally.
const SUMMARY_LINE = [
  /^#?\s*tests?\b/i,          // vitest "Tests  713 passed", node:test "# tests 713"
  /^#?\s*(?:pass|fail|failures?)\b/i, // node:test "# pass 713" / "# fail 0"
  /^test result:/i,           // cargo "test result: ok. 713 passed; 0 failed"
  /^\d[\d,]*\s+(?:passed|passing|failed|failing)\b/i // pytest / mocha
];

function countValue(line, pattern) {
  const match = pattern.exec(line);
  if (!match) return null;
  const value = Number(String(match[1]).replace(/,/g, ""));
  return Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * The counts a test runner really printed, read from the command's own output
 * one line at a time. Only digits are taken: no command text, file path, error
 * message or environment value is ever copied out of the output and into a
 * progress row. A run whose output holds no recognised summary returns null, and
 * the caller then reports the exit code alone — the absence of a tally is shown
 * as an absence, never as a guess.
 */
export function testCounts(output) {
  const text = String(output ?? "");
  if (!text) return null;
  let found = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = normaliseSummaryLine(rawLine);
    if (!line || !SUMMARY_LINE.some(pattern => pattern.test(line))) continue;
    const counts = {};
    for (const [key, pattern] of COUNT_PAIRS) {
      const value = countValue(line, pattern);
      if (value !== null) counts[key] = value;
    }
    for (const [key, pattern] of LABEL_FIRST) {
      if (counts[key] !== undefined) continue;
      const value = countValue(line, pattern);
      if (value !== null) counts[key] = value;
    }
    if (counts.passed === undefined && counts.failed === undefined) continue;
    found = found || {};
    // The newest summary wins: a runner prints its per-file counts before its
    // per-test counts, and the tally of tests is the one the reader is asking about.
    for (const [key, value] of Object.entries(counts)) found[key] = value;
  }
  if (!found) return null;
  if (found.total === undefined && found.passed !== undefined) {
    found.total = found.passed + (found.failed ?? 0) + (found.skipped ?? 0);
  }
  return found.passed === undefined && found.failed === undefined ? null : found;
}

/**
 * A summary line as the patterns expect it: trimmed, with whatever the reporter
 * puts in front of its own label removed. The leading marks are decoration, not
 * content — node:test prints "# pass 713" as a TAP comment and its spec reporter
 * prints the same line behind an information glyph.
 */
function normaliseSummaryLine(rawLine) {
  return String(rawLine ?? "")
    .trim()
    .replace(/^[^\w#]+/, "")
    .replace(/^#\s*/, "")
    .trim();
}

/**
 * The outcome of one real command, as its own progress row. The tool row above
 * it already says the call came back; this says what the process did, because a
 * test suite that exits 1 is a failure even when the tool that ran it succeeded.
 * The exit code decides, and a runner that printed failures decides against an
 * exit code of zero — the printed tally is the more specific evidence.
 */
export function commandResultEvent({ tool = "", callId = "", data = null } = {}) {
  if (!COMMAND_TOOLS.includes(String(tool).trim())) return null;
  if (!data || typeof data !== "object") return null;
  // A process that is still running reports no exit code, and a missing number
  // is not zero: read as one it would turn "started" into "finished cleanly".
  const reported = data.exitCode;
  const exit =
    reported === null || reported === undefined || reported === "" ? NaN : Number(reported);
  const timedOut = data.timedOut === true || data.timed_out === true;
  const cancelled = data.cancelled === true;
  if (!Number.isFinite(exit) && !timedOut && !cancelled) return null;

  const counts = testCounts(`${data.stdout ?? ""}\n${data.stderr ?? ""}`);
  const failed = Number(counts?.failed ?? 0);
  let status = "completed";
  if (cancelled) status = "cancelled";
  else if (timedOut || failed > 0 || (Number.isFinite(exit) && exit !== 0)) status = "failed";

  let message;
  if (cancelled) message = "The command was stopped before it finished.";
  else if (timedOut) message = "The command timed out before it finished.";
  else if (counts) {
    const passed = Number(counts.passed ?? 0);
    const total = Number(counts.total ?? passed + failed);
    message = failed > 0
      ? `Tests failed: ${failed} of ${total} (${passed} passed, exit ${exit}).`
      : `Tests passed: ${passed} of ${total} (exit ${exit}).`;
  } else if (exit === 0) message = "The command finished with exit code 0.";
  else message = `The command exited with code ${exit}.`;

  return {
    phase: "command",
    status,
    tool: String(tool).slice(0, 60),
    callId: String(callId ?? "").slice(0, 120),
    code: Number.isFinite(exit) ? `exit:${exit}` : timedOut ? "timed_out" : "cancelled",
    message: progressText(message)
  };
}

// Anything that looks like a credential never leaves the run as a progress line,
// even when the model itself wrote it into its own commentary.
const SECRET_LIKE = [
  /sk-[A-Za-z0-9_-]{8,}/g,
  /gh[pousr]_[A-Za-z0-9]{8,}/g,
  /xox[baprs]-[A-Za-z0-9]{8,}/g,
  /AKIA[0-9A-Z]{12,}/g,
  /Bearer\s+[A-Za-z0-9._~+\/-]{8,}/gi,
  /((?:api[_-]?key|token|secret|password|passwd|credential)s?)\s*[:=]\s*\S{4,}/gi
];

/**
 * The model's own words about the step it just took. A row exists only because
 * the model's message carried text next to its tool calls, so the narration is
 * what the model said, in its own sentence — not a line this app authored about
 * work it cannot observe. Code blocks are dropped: they are content, not a
 * progress note, and one line of narration is what the timeline is for.
 */
export function narrationEvent(content, { step = 0 } = {}) {
  const raw = String(content ?? "").replace(/```[\s\S]*?```/g, " ");
  const firstLine = raw.split(/\r?\n/).map(line => line.trim()).find(Boolean);
  if (!firstLine) return null;
  const sentence = firstLine.split(/(?<=[.!?])\s+/)[0] ?? firstLine;
  const text = progressText(
    SECRET_LIKE.reduce(
      (value, pattern) => value.replace(pattern, "[redacted]"),
      sentence.replace(CONTROL_CHARS, " ").replace(/\s+/g, " ")
    )
  );
  if (!text || text === "[redacted]") return null;
  return {
    phase: "model",
    status: "completed",
    key: `model:${Number(step) || 0}`.slice(0, 40),
    message: text
  };
}

/**
 * The only row that may say a skill was used. It is built from the payload the
 * app returned for that call, so an instruction file that never arrived cannot
 * be reported as read: a failed call, a plain listing, and a payload that names
 * no package all produce nothing here.
 */
function skillEvent(tool, payload, callId = "") {
  if (!SKILL_TOOLS.includes(tool) || payload?.ok !== true) return null;
  const data = payload.data || {};
  const name = firstStringKey(data, ["name", "id"]);
  if (!name) return null;
  const bytes = Number.isFinite(Number(data.bytes)) ? Number(data.bytes) : 0;
  if (tool === "read_skill_reference") {
    const reference = firstStringKey(data, ["reference"]);
    if (!reference) return null;
    return {
      phase: "skill",
      status: "completed",
      tool,
      callId,
      message: progressText(`Read the ${name} reference ${reference} (${bytes} bytes)`)
    };
  }
  const version = firstStringKey(data, ["version"]);
  const references = Array.isArray(data.references) ? data.references.length : 0;
  return {
    phase: "skill",
    status: "completed",
    tool,
    callId,
    message: progressText(
      `Loaded the ${name}${version ? ` ${version}` : ""} instruction file ` +
        `(${bytes} bytes, ${references} reference file${references === 1 ? "" : "s"})`
    )
  };
}

/**
 * Pair the calls this run handed out with the results the app sent back and
 * settle the row the call already owns, so one operation is one line that moves
 * from running to completed or failed. The payload decides the outcome: a call
 * the app refused is recorded with its real code and never as a success.
 *
 * Calls that ran before the model was ever asked — the deterministic local fast
 * path — were never handed out by this run, so they own no row yet. They are
 * real Windows operations and get their own line from the result payload.
 */
export function settleToolResults(run, messages = []) {
  const pending = Array.isArray(run.pending) ? run.pending : [];
  const thisTurn = turnMessages(Array.isArray(messages) ? messages : []);
  const results = new Map();
  for (const message of thisTurn) {
    if (message?.role !== "tool" || !message.tool_call_id) continue;
    results.set(message.tool_call_id, message.content);
  }
  const added = [];
  const settled = new Set();
  for (const call of pending) {
    if (!results.has(call.id)) continue;
    settled.add(call.id);
    const payload = parseJson(results.get(call.id));
    const ok = payload?.ok === true;
    const code = ok ? "" : progressText(payload?.error?.code || "unknown", 60);
    const path = progressPath(
      ok ? firstStringKey(payload?.data, RESULT_PATH_KEYS) || call.path : call.path
    );
    const fields = {
      status: ok ? "completed" : "failed",
      code,
      path,
      message: ok
        ? `${call.tool} completed${path ? ` (${path})` : ""}`
        : `${call.tool} failed: ${code || "unknown"}`
    };
    const index = (run.events || []).findIndex(
      event => event.callId === call.id && event.status === "running"
    );
    if (index >= 0) {
      const row = { ...run.events[index], ...fields };
      run.events = run.events.map((event, position) => (position === index ? row : event));
      added.push(row);
    } else {
      // A round replayed against a run that lost its open rows still has to
      // record what the app reported, rather than dropping the only evidence.
      added.push(
        ...appendRunEvents(run, [
          { phase: "tool", tool: call.tool, path, callId: call.id, status: fields.status, code, message: fields.message }
        ])
      );
    }
    const skill = skillEvent(call.tool, payload, call.id);
    if (skill) added.push(...appendRunEvents(run, [skill]));
    // The process outcome is its own row, after the row that says the call came
    // back: a test suite that exits 1 is a failure even though the tool that ran
    // it reported success, and collapsing both into one line would hide that.
    const command = commandResultEvent({ tool: call.tool, callId: call.id, data: payload?.data });
    if (command) added.push(...appendRunEvents(run, [command]));
  }
  const known = new Set(
    [...(run.events || []).map(event => event.callId).filter(Boolean), ...settled]
  );
  const calls = callsById(thisTurn);
  const unowned = [...results.keys()].filter(id => !known.has(id));
  added.push(
    ...appendRunEvents(
      run,
      unowned.flatMap(id => {
        const payload = parseJson(results.get(id));
        const row = resultRow(calls.get(id), payload);
        if (!row) return [];
        const skill = skillEvent(row.tool, payload, id);
        const command = commandResultEvent({ tool: row.tool, callId: id, data: payload?.data });
        return [row, command, skill].filter(Boolean);
      })
    )
  );
  return { events: added, remaining: pending.filter(call => !settled.has(call.id)) };
}

export function providerAttemptEvent({ attempt = 1, step = 0, code = "" } = {}) {
  const retried = attempt > 1;
  return {
    phase: "provider",
    status: "running",
    key: retried ? `provider:${step}:${attempt}` : `provider:${step}`,
    message: progressText(
      retried
        ? `The model call was busy; retrying it (attempt ${attempt})`
        : "Asking the model what to do next"
    ),
    // The machine-readable reason stays on the event. Raw provider text is not
    // copied here: it can carry request bodies, and the turn's own error path
    // already shows the user an actionable message.
    code: progressText(code, 60)
  };
}

/** How long a real wait is, in words a progress line can show. */
function waitText(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return "a moment";
  if (ms < 1000) return `${Math.round(ms / 100) * 100}ms`;
  return `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)}s`;
}

// What each class of provider failure means to the person watching. The lines
// describe the cause the classifier proved; none of them promise an outcome.
const RETRY_CAUSES = Object.freeze({
  rate_limit_requests: "The model service has too many requests right now",
  rate_limit_tokens: "The model service has run out of tokens for this minute",
  concurrency_limit: "The model service is at its concurrent-task limit",
  session_busy: "The model is still finishing its previous reply",
  ambiguous_rate_limit: "The model service is throttling requests",
  overloaded: "The model is busy with other work",
  upstream_unavailable: "The model service is temporarily unavailable",
  provider_unavailable: "The model service could not be reached",
  connection_refused: "The model service did not accept the connection",
  network_error: "The connection to the model dropped",
  timeout: "The model took too long to answer",
  invalid_response: "The model answered in a way that could not be read",
  empty_response: "The model answered with nothing",
  empty_stream: "The model's answer stopped before it finished"
});

/**
 * The wait between two provider attempts. This row is only emitted by the retry
 * loop itself, with the delay it actually decided to sleep and the classification
 * it actually got, so a task that is not waiting never shows a waiting line.
 */
export function providerBackoffEvent({
  step = 0,
  attempt = 1,
  maxAttempts = 0,
  delayMs = 0,
  category = "",
  code = ""
} = {}) {
  const cause = RETRY_CAUSES[category] || "The model call failed";
  const next = Number.isFinite(maxAttempts) && maxAttempts > attempt
    ? `before attempt ${attempt + 1} of ${maxAttempts}`
    : "before the next attempt";
  return {
    phase: "provider",
    status: "running",
    key: `backoff:${step}:${attempt}`.slice(0, 40),
    code: progressText(code, 60),
    message: progressText(`${cause}. Waiting ${waitText(delayMs)} ${next}.`)
  };
}

export function providerFailureEvent(code) {
  return {
    phase: "provider",
    status: "failed",
    code: progressText(code || "provider_error", 60),
    message: progressText(`The model call failed: ${code || "provider_error"}`)
  };
}

export function taskStartedEvent(path = "") {
  return {
    phase: "task",
    status: "running",
    key: "task",
    path: progressPath(path),
    message: progressText(path ? `Working in ${path}` : "Starting the task")
  };
}

export function answerEvent() {
  return {
    phase: "answer",
    status: "completed",
    key: "answer",
    message: "Writing up what actually happened"
  };
}

export function cancelledEvent(message = "The task was stopped") {
  return { phase: "task", status: "cancelled", message: progressText(message) };
}

/**
 * Rows still marked running when a turn ends are settled per phase, so a
 * replayed log never shows work that is not happening. A tool the app never
 * reported is closed as cancelled, not completed — that is what really happened.
 */
export function closeRunningEvents(run, statuses = {}) {
  const changed = [];
  run.events = (run.events || []).map(event => {
    if (event.status !== "running") return event;
    const status = statuses[event.phase];
    if (!status) return event;
    const settled = { ...event, status };
    changed.push(settled);
    return settled;
  });
  return changed;
}

/**
 * The permission lifecycle the Windows app can honestly report: the native layer
 * raised a request, a person answered it (or did not), and the app saw what
 * happened next. Only the app is on the machine that decides, so the server
 * records these rows and never runs, grants or refuses anything because of one.
 */
export const APPROVAL_STATES = Object.freeze([
  "requested",
  "waiting",
  "granted",
  "denied",
  "expired",
  "cancelled",
  "resumed",
  "stopped"
]);

// The sentences live here and nowhere else. A row that is stored and then shown
// to every device a user signs in from cannot carry text a caller typed: that is
// how a command line, a file path or a secret ends up in a shared log. The card
// keeps the rich summary; the durable line stays short and fixed.
const APPROVAL_ROWS = Object.freeze({
  requested: { status: "running", message: "The app asked permission for a local operation." },
  waiting: { status: "running", message: "Waiting for approval." },
  granted: { status: "completed", message: "Approval granted." },
  denied: { status: "cancelled", message: "Approval declined - nothing was run." },
  expired: { status: "cancelled", message: "The approval request expired unanswered." },
  cancelled: { status: "cancelled", message: "The approval request was withdrawn." },
  resumed: { status: "completed", message: "Execution resumed after approval." },
  stopped: { status: "cancelled", message: "Execution stopped after the denial." }
});

// The native layer's request id is a UUID (36 characters), so an id this list
// accepts is always short enough to sit inside a row key whole. A longer id is
// refused rather than truncated: two different cards whose ids share a front
// would then settle onto one line, and a line that mixes two decisions is worse
// than no line.
const APPROVAL_REQUEST_ID = /^[A-Za-z0-9_-]{8,40}$/;

// The three states that say what became of the paused operation rather than how
// the user voted. They get a key of their own so "Approval granted." is not
// repainted out of the log by the line that follows it.
const APPROVAL_OUTCOME_STATES = new Set(["resumed", "stopped"]);

/**
 * One permission transition. A request id that is not the native layer's own, or
 * a state this list does not know, produces no row at all: an approval line has
 * to be traceable to a real request, and guessing is not recording.
 */
export function approvalEvent({ requestId = "", state = "", tool = "", path = "" } = {}) {
  const row = APPROVAL_ROWS[String(state ?? "")];
  const id = String(requestId ?? "").trim();
  if (!row || !APPROVAL_REQUEST_ID.test(id)) return null;
  return {
    phase: "approval",
    status: row.status,
    key: APPROVAL_OUTCOME_STATES.has(String(state)) ? `approvalex:${id}` : `approval:${id}`,
    code: `approval:${state}`.slice(0, 60),
    tool: String(tool ?? "").trim().slice(0, 60),
    // The operation's own target, the same bounded field a tool row carries.
    path: progressPath(path),
    message: row.message
  };
}

/**
 * The whole timeline: the rows the model rounds wrote plus the permission rows
 * the app reported between them. They are stored in two windows because a round
 * rewrites its own copy of the first, and every row carries the instant it was
 * made on this server's clock — which is what orders them back into the order
 * things really happened.
 *
 * The sequence number is the tie-break, not the primary key. A round reads the
 * run, and a permission decision the app reports a moment later reads the same
 * run before the round has saved, so the two writers can hand their rows the
 * same number. Sorting on the stamp keeps both rows in place at the moment each
 * occurred; sorting on the number would let one writer's read order decide.
 */
export function progressTimeline(run) {
  return [...(run?.events || []), ...(run?.approvals || [])]
    .sort(
      (a, b) =>
        new Date(a?.at || 0).getTime() - new Date(b?.at || 0).getTime() ||
        (Number(a?.seq) || 0) - (Number(b?.seq) || 0)
    )
    .slice(-MAX_PROGRESS_EVENTS);
}

/**
 * The stored log for a turn that has finished. A turn that is over cannot still
 * be waiting, so every permission row left open is closed here, and no row is
 * deleted: the log keeps saying what the app reported, in the order it happened.
 *
 * A wait whose decision was reported on the same line only needs its status
 * closed — somebody answered it, and the row naming that answer is stored beside
 * it. A wait nobody ever reported an answer for says so itself, because guessing
 * which way the user voted would be worse than admitting the app never saw one.
 */
export function finalizeProgressLog(run) {
  const rows = progressTimeline(run);
  const decided = new Set(
    rows.filter(event => event?.phase === "approval" && event?.status !== "running").map(event => event?.key)
  );
  return rows.map(event => {
    if (event?.phase !== "approval" || event?.status !== "running") return event;
    if (event?.key && decided.has(event.key)) {
      return { ...event, status: "completed" };
    }
    return {
      ...event,
      status: "cancelled",
      code: "approval:unreported",
      message: "The approval wait ended without a reported decision"
    };
  });
}

/**
 * The stored log for one owner's run, oldest first, after a sequence cursor.
 * Returns null when the run is gone or idle-past its TTL, so a caller reports
 * "no longer running" rather than an empty list that looks like no progress.
 */
export async function loadRunEvents({ runId, userId, after = 0 } = {}) {
  // Fence expiry with the same Mongo operation that removes the stale row.
  // A read followed by a client-side date check can race a writer refreshing
  // the run and expose a row that was already past its server-side window.
  const expired = await TaskRun.findOneAndDelete({
    runId,
    userId,
    expiresAt: { $lte: new Date() }
  }).select("_id").lean();
  if (expired) return null;
  const run = await TaskRun.findOne({ runId, userId })
    .select("events approvals expiresAt conversationId steps busy")
    .lean();
  if (!run) return null;
  // `lean()` normally returns a native Date, but a BSON/deserialized value can
  // arrive as another date-like object. Compare the persisted expiry by its
  // timestamp so an expired run is never exposed as still active.
  const expiresAt = run.expiresAt ? new Date(run.expiresAt).getTime() : NaN;
  if (Number.isFinite(expiresAt) && expiresAt <= Date.now()) return null;
  const since = Number.isFinite(Number(after)) ? Number(after) : 0;
  return {
    conversationId: run.conversationId || null,
    steps: run.steps,
    busy: run.busy === true,
    events: progressTimeline(run).filter(event => Number(event.seq) > since)
  };
}

export default TaskRun;
