import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";

process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "test-jwt-secret-with-at-least-32-characters";
process.env.ENCRYPTION_SECRET = "test-encryption-secret-with-at-least-32-chars";
process.env.RATE_LIMIT_MAX = "10000";
process.env.CHAT_RATE_LIMIT_MAX = "10000";
process.env.SETTINGS_RATE_LIMIT_MAX = "10000";
process.env.AI_DAILY_QUOTA = "1000";
delete process.env.MONGODB_URI;
delete process.env.OPENROUTER_API_KEY;
delete process.env.OLLAMA_BASE_URL;
delete process.env.VUPS_BASE_URL;
delete process.env.VUPS_API_KEY;
delete process.env.VUPS_UNDERLYING_MODEL;

const { MongoMemoryServer } = await import("mongodb-memory-server");
const mongod = await MongoMemoryServer.create();
// The test runner may execute isolated workers against a shared Mongo
// instance. A fixed database name lets another worker's TTL cleanup or fixture
// writes cross the process boundary even though every run id is unique. Keep
// the database identity unique as well as the document identity.
const testDatabaseName = `vdp_${randomUUID().replaceAll("-", "")}`;
process.env.MONGODB_URI = mongod.getUri(testDatabaseName);

const { startFakeProvider, FAKE_API_KEY } = await import("./testUtils/fakeProvider.js");
const fakeProvider = await startFakeProvider();

const { default: app } = await import("./index.js");
const { default: mongoose } = await import("mongoose");
const { default: TaskRun, MAX_PROGRESS_EVENTS, MAX_PROGRESS_PATH_CHARS } = await import("./taskRun.js");
const {
  answerEvent,
  appendRunEvents,
  approvalEvent,
  APPROVAL_STATES,
  cancelledEvent,
  closeRunningEvents,
  commandResultEvent,
  describeToolCall,
  finalizeProgressLog,
  narrationEvent,
  nextSeq,
  progressText,
  progressTimeline,
  settleToolResults,
  taskStartedEvent,
  testCounts,
  toolCallEvents
} = await import("./taskEvents.js");

const server = app.listen(0, "127.0.0.1");
await new Promise(resolve => server.once("listening", resolve));
const baseURL = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  await new Promise((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
  await fakeProvider.close();
  await mongoose.disconnect();
  await mongod.stop();
});

let counter = 0;
function uniqueEmail() {
  counter += 1;
  return `progress${Date.now()}-${counter}@example.com`;
}

function runId(label) {
  counter += 1;
  // Test files are isolated in separate worker processes, but the isolation
  // strategy can be changed by Node or CI. A timestamp plus a process-local
  // counter is not a database-global identity under that arrangement and can
  // make one worker expire another worker's run. Keep the test's lifecycle
  // assertions intact while making the fixture identity process-independent.
  return `progress_${label}_${randomUUID()}`;
}

async function api(path, { method = "GET", body, cookie } = {}) {
  const response = await fetch(`${baseURL}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(cookie ? { Cookie: cookie } : {})
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { status: response.status, body: json, headers: response.headers };
}

function sessionCookie(response) {
  const cookies = response.headers.getSetCookie();
  const session = cookies.find(value => value.startsWith("vr_session="));
  return session ? session.split(";")[0] : null;
}

async function newUser() {
  fakeProvider.state.reset();
  const signup = await api("/api/auth/signup", {
    method: "POST",
    body: { name: "Progress Tester", email: uniqueEmail(), password: "correct-horse-battery", acceptTerms: true }
  });
  assert.equal(signup.status, 201);
  const cookie = sessionCookie(signup);
  const configured = await api("/api/settings/provider", {
    method: "PUT",
    cookie,
    body: {
      provider: "Fake OpenAI-compatible",
      baseUrl: fakeProvider.baseUrl,
      apiKey: FAKE_API_KEY,
      model: "fake-model-mini"
    }
  });
  assert.equal(configured.status, 200);
  fakeProvider.state.reset();
  return cookie;
}

const WORKSPACE = "C:\\Projects\\demo-app";
const FILE_BODY = "export default function App(){return <div>SECRETFILEBODY</div>}";

function replayMessage(step) {
  const messages = [
    {
      role: "assistant",
      content: null,
      tool_calls: step.calls.map((call, index) => ({
        id: call.id || `fake_call_${index}`,
        type: "function",
        function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) }
      }))
    }
  ];
  for (const result of step.results ?? []) {
    messages.push({ role: "tool", tool_call_id: result.callId, content: JSON.stringify(result.payload) });
  }
  return messages;
}

/**
 * One round of the desktop tool loop, shaped exactly like the Windows app sends
 * it: the whole history replayed, the calls the model asked for this round, and
 * the folder the app has bound to the turn.
 */
async function toolRound({
  run,
  cookie,
  workspacePath = WORKSPACE,
  userText = "Build the app file.",
  assistantMessageId,
  steps = [],
  calls = null,
  ...provider
}) {
  fakeProvider.state.set({ toolCalls: calls ?? null, ...provider });
  const messages = [{ role: "user", content: userText }];
  for (const step of steps) messages.push(...replayMessage(step));
  return api("/api/chat/desktop-tools", {
    method: "POST",
    cookie,
    body: {
      runId: run,
      messages,
      ...(workspacePath ? { workspacePath } : {}),
      ...(assistantMessageId ? { assistantMessageId } : {})
    }
  });
}

function rows(response) {
  return Array.isArray(response?.events) ? response.events : [];
}

test("a tool round reports the call the model really made, without the file it carried", async () => {
  const cookie = await newUser();
  const response = await toolRound({
    run: runId("callrow"),
    cookie,
    calls: [{ id: "call_1", name: "write_file", args: { path: `${WORKSPACE}\\src\\App.jsx`, content: FILE_BODY } }]
  });

  assert.equal(response.status, 200);
  assert.equal(response.body.type, "tool_calls");
  const events = rows(response.body);
  assert.ok(events.length >= 3, `expected a task, a provider and a tool row, got ${JSON.stringify(events)}`);

  assert.equal(events[0].phase, "task");
  assert.equal(events[0].path, WORKSPACE);
  assert.match(events[0].message, /Working in /);

  const providerRow = events.find(event => event.phase === "provider");
  assert.equal(providerRow.status, "running");
  assert.equal(events[1].seq, 2, "events are numbered from one, in order");

  const toolRow = events.at(-1);
  assert.equal(toolRow.phase, "tool");
  assert.equal(toolRow.tool, "write_file");
  assert.equal(toolRow.callId, "call_1");
  assert.equal(toolRow.status, "running", "a call is only finished when the app reports it");
  assert.equal(toolRow.path, `${WORKSPACE}\\src\\App.jsx`);
  assert.ok(events.every(event => event.at), "every row carries its own timestamp");

  const dump = JSON.stringify(events);
  assert.doesNotMatch(dump, /SECRETFILEBODY/, "file contents never belong in a progress row");
  assert.doesNotMatch(dump, new RegExp(FAKE_API_KEY, "i"));
});

test("the run state is durable in the database, not process memory", async () => {
  const cookie = await newUser();
  const run = runId("durable");
  await toolRound({
    run,
    cookie,
    calls: [{ id: "call_1", name: "list_directory", args: { path: `${WORKSPACE}\\src` } }]
  });

  const stored = await TaskRun.findOne({ runId: run }).lean();
  assert.ok(stored, "the round budget and its log must outlive this request");
  assert.equal(stored.runId, run);
  assert.equal(stored.steps, 1);
  assert.equal(stored.busy, false, "a finished round never leaves the run locked");
  assert.deepEqual(
    stored.pending.map(call => call.id),
    ["call_1"],
    "the calls handed to the app are recorded so their results can be paired"
  );
  assert.equal(stored.events.at(-1).tool, "list_directory");
  assert.equal(stored.workspacePath, WORKSPACE);
  assert.ok(stored.expiresAt instanceof Date);
});

test("a reported result settles its own row and is never recorded twice on replay", async () => {
  const cookie = await newUser();
  const run = runId("pairing");
  const writeCall = { id: "call_1", name: "write_file", args: { path: `${WORKSPACE}\\App.jsx` } };
  const readCall = { id: "call_2", name: "read_file", args: { path: `${WORKSPACE}\\index.html` } };

  const first = await toolRound({ run, cookie, calls: [writeCall] });
  assert.equal(first.body.type, "tool_calls");

  const second = await toolRound({
    run,
    cookie,
    // The client replays the whole history every round, so the first call and
    // its result are still in the messages while the second call is issued.
    steps: [{ calls: [writeCall], results: [{ callId: "call_1", payload: { ok: true, data: { path: `${WORKSPACE}\\App.jsx`, bytes: 12 } } }] }],
    calls: [readCall]
  });
  assert.equal(second.status, 200);
  const settled = rows(second.body).filter(event => event.callId === "call_1");
  assert.equal(settled.length, 1, "one outcome per call, however often the history is replayed");
  assert.equal(settled[0].status, "completed");
  assert.equal(settled[0].tool, "write_file");
  assert.match(settled[0].message, /write_file completed/);

  const third = await toolRound({
    run,
    cookie,
    steps: [
      { calls: [writeCall], results: [{ callId: "call_1", payload: { ok: true, data: { path: `${WORKSPACE}\\App.jsx` } } }] },
      { calls: [readCall], results: [{ callId: "call_2", payload: { ok: true, data: { path: `${WORKSPACE}\\index.html`, content: "<html>" } } }] }
    ],
    chatResponseText: "Both files are in place."
  });
  assert.equal(third.status, 200);
  assert.equal(third.body.type, "final");
  const reported = rows(third.body).filter(event => event.callId);
  assert.deepEqual(
    reported.map(event => `${event.callId}:${event.status}`),
    ["call_2:completed"],
    "the replayed first result is not recorded a second time"
  );
  assert.equal(await TaskRun.findOne({ runId: run }), null, "a completed run is cleaned up once the turn is saved");
});

test("work the app did before the model was asked is still in the log", async () => {
  const cookie = await newUser();
  const run = runId("fastpath");
  const locateCall = { id: "fast_locate", name: "get_windows_known_folder", args: { name: "downloads" } };
  const listCall = { id: "fast_read", name: "list_recent_files", args: { path: "C:\\Users\\Vishnu\\Downloads", limit: 5 } };
  const steps = [
    {
      calls: [locateCall],
      results: [{ callId: "fast_locate", payload: { ok: true, data: { path: "C:\\Users\\Vishnu\\Downloads" } } }]
    },
    {
      calls: [listCall],
      results: [{ callId: "fast_read", payload: { ok: false, error: { code: "access_denied", message: "Windows refused the read." } } }]
    }
  ];

  const first = await toolRound({
    run,
    cookie,
    userText: "What are my five latest downloads?",
    steps,
    calls: [{ id: "call_1", name: "list_directory", args: { path: `${WORKSPACE}\\src` } }]
  });
  assert.equal(first.status, 200);
  const firstRows = first.body.events;
  const locate = firstRows.find(event => event.callId === "fast_locate");
  assert.equal(locate.phase, "tool", "a real operation is a tool row, not a note");
  assert.equal(locate.status, "completed");
  assert.equal(locate.tool, "get_windows_known_folder");
  assert.equal(locate.path, "C:\\Users\\Vishnu\\Downloads");
  const listed = firstRows.find(event => event.callId === "fast_read");
  assert.equal(listed.status, "failed", "the payload decides the outcome, not the run's optimism");
  assert.equal(listed.code, "access_denied");

  const second = await toolRound({
    run,
    cookie,
    userText: "What are my five latest downloads?",
    steps: [...steps, { calls: [{ id: "call_1", name: "list_directory", args: { path: `${WORKSPACE}\\src` } }], results: [{ callId: "call_1", payload: { ok: true, data: { path: `${WORKSPACE}\\src` } } }] }],
    chatResponseText: "Windows refused to list the folder."
  });
  assert.equal(second.body.type, "final");
  assert.deepEqual(
    rows(second.body).filter(event => event.callId).map(event => `${event.callId}:${event.status}`),
    ["call_1:completed"],
    "the fast path rows already in the log are not written again by the next round"
  );

  const stored = await TaskRun.findOne({ runId: run }).lean();
  assert.equal(stored, null, "the run is cleaned up once its turn is saved");
  const loaded = await api(`/api/conversations/${second.body.conversationId}`, { cookie });
  const answer = loaded.body.conversation.messages.find(message => message.role === "assistant");
  const toolRows = answer.progress.filter(event => event.phase === "tool");
  assert.deepEqual(
    toolRows.map(event => `${event.callId}:${event.status}`),
    ["fast_locate:completed", "fast_read:failed", "call_1:completed"],
    "the saved turn keeps one honest line per operation the app really ran"
  );
});

test("a refused operation is reported as a failure with its real code", async () => {
  const cookie = await newUser();
  const run = runId("denied");
  const deleteCall = { id: "call_1", name: "delete_path", args: { path: "C:\\Windows\\System32\\x.dat" } };
  await toolRound({ run, cookie, userText: "Delete this file.", calls: [deleteCall] });

  const second = await toolRound({
    run,
    cookie,
    userText: "Delete this file.",
    steps: [
      {
        calls: [deleteCall],
        results: [{ callId: "call_1", payload: { ok: false, error: { code: "outside_workspace", message: "Outside the workspace." } } }]
      }
    ],
    chatResponseText: "That delete was refused."
  });

  const failed = rows(second.body).find(event => event.callId === "call_1");
  assert.equal(failed.status, "failed");
  assert.equal(failed.code, "outside_workspace");
  assert.match(failed.message, /delete_path failed: outside_workspace/);
  assert.doesNotMatch(JSON.stringify(rows(second.body)), /delete_path completed/);
});

test("the saved answer carries the real step log so a reload can replay it", async () => {
  const cookie = await newUser();
  const run = runId("replay");
  const assistantMessageId = String(new mongoose.Types.ObjectId());
  const userText = "Make a src folder in my project.";
  const createCall = { id: "call_1", name: "create_directory", args: { path: `${WORKSPACE}\\src` } };

  const first = await toolRound({
    run,
    cookie,
    userText,
    assistantMessageId,
    calls: [createCall]
  });
  assert.equal(first.body.type, "tool_calls");

  const second = await toolRound({
    run,
    cookie,
    userText,
    assistantMessageId,
    steps: [
      { calls: [createCall], results: [{ callId: "call_1", payload: { ok: true, data: { path: `${WORKSPACE}\\src`, created: true } } }] }
    ],
    chatResponseText: "Created C:\\Projects\\demo-app\\src."
  });
  assert.equal(second.status, 200);
  assert.equal(second.body.type, "final");
  const conversationId = second.body.conversationId;
  assert.ok(conversationId);

  const loaded = await api(`/api/conversations/${conversationId}`, { cookie });
  assert.equal(loaded.status, 200);
  const assistant = loaded.body.conversation.messages.find(message => message.role === "assistant");
  assert.ok(Array.isArray(assistant.progress), "the reloaded message carries its steps");
  const seqs = assistant.progress.map(event => event.seq);
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), "the log replays in the order it happened");
  assert.deepEqual(
    assistant.progress.map(event => event.phase),
    ["task", "provider", "tool", "provider", "answer"],
    `unexpected log shape: ${JSON.stringify(assistant.progress)}`
  );
  const created = assistant.progress.find(event => event.tool === "create_directory");
  assert.equal(created.status, "completed");
  assert.equal(created.path, `${WORKSPACE}\\src`);
  assert.doesNotMatch(JSON.stringify(assistant.progress), /secret|apiKey/i);
});

test("progress can be polled for a running task and is owner scoped", async () => {
  const owner = await newUser();
  const other = await newUser();
  const run = runId("poll");
  await toolRound({
    run,
    cookie: owner,
    calls: [{ id: "call_1", name: "search_files", args: { directory: WORKSPACE, query: "note" } }]
  });

  const mine = await api(`/api/chat/desktop-tools/events?runId=${run}`, { cookie: owner });
  assert.equal(mine.status, 200);
  assert.equal(mine.body.busy, false);
  assert.equal(mine.body.steps, 1);
  assert.ok(mine.body.events.length >= 3);
  assert.equal(mine.body.events[0].phase, "task");

  const cursor = await api(`/api/chat/desktop-tools/events?runId=${run}&after=1`, { cookie: owner });
  assert.equal(cursor.status, 200);
  assert.equal(cursor.body.events.length, mine.body.events.length - 1, "the cursor returns only newer rows");

  const foreign = await api(`/api/chat/desktop-tools/events?runId=${run}`, { cookie: other });
  assert.equal(foreign.status, 404);
  assert.equal(foreign.body.code, "run_not_found");

  const bad = await api("/api/chat/desktop-tools/events?runId=short", { cookie: owner });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.code, "invalid_run_id");
});

test("a second round cannot spend the same run while the model is still answering", async () => {
  const cookie = await newUser();
  const run = runId("busy");
  const inflight = toolRound({
    run,
    cookie,
    chatDelayMs: 600,
    calls: [{ id: "call_1", name: "list_directory", args: { path: WORKSPACE } }]
  });
  await new Promise(resolve => setTimeout(resolve, 200));

  const concurrent = await toolRound({
    run,
    cookie,
    calls: [{ id: "call_2", name: "list_directory", args: { path: WORKSPACE } }]
  });
  assert.equal(concurrent.status, 409);
  assert.equal(concurrent.body.code, "run_busy");

  const first = await inflight;
  assert.equal(first.status, 200);
  const stored = await TaskRun.findOne({ runId: run }).lean();
  assert.equal(stored.busy, false, "the lock is released whatever the round did");
});

test("an idle-expired run starts a fresh budget instead of inheriting half a task", async () => {
  const cookie = await newUser();
  const run = runId("expired");
  await toolRound({ run, cookie, calls: [{ id: "call_1", name: "list_directory", args: { path: WORKSPACE } }] });
  await TaskRun.updateOne(
    { runId: run },
    { $set: { lastUsedAt: Date.now() - 20 * 60 * 1000, expiresAt: new Date(Date.now() - 60 * 1000) } }
  );

  const gone = await api(`/api/chat/desktop-tools/events?runId=${run}`, { cookie });
  assert.equal(gone.status, 404, "an expired task is not offered as if it were still running");

  const fresh = await toolRound({ run, cookie, calls: [{ id: "call_2", name: "list_directory", args: { path: WORKSPACE } }] });
  assert.equal(fresh.status, 200);
  assert.equal(fresh.body.steps, 1, "a new run of the same id starts from a clean round budget");
  assert.equal(rows(fresh.body)[0].seq, 1, "and its log starts over instead of carrying the old one");
});

test("a provider failure is recorded as a failure and leaves the log readable", async () => {
  const cookie = await newUser();
  const run = runId("providerfail");
  const listCall = { id: "call_1", name: "list_directory", args: { path: WORKSPACE } };
  await toolRound({ run, cookie, calls: [listCall] });

  const failed = await toolRound({
    run,
    cookie,
    chatStatus: 503,
    steps: [{ calls: [listCall], results: [{ callId: "call_1", payload: { ok: true, data: { path: WORKSPACE } } }] }]
  });
  assert.equal(failed.status, 503);
  assert.equal(failed.body.code, "provider_unavailable");

  const stored = await TaskRun.findOne({ runId: run }).lean();
  const last = stored.events.at(-1);
  assert.equal(last.phase, "provider");
  assert.equal(last.status, "failed");
  assert.equal(last.code, "provider_unavailable");
  assert.doesNotMatch(JSON.stringify(stored.events), /Provider failure\./, "raw provider text is not copied into the log");
  const polled = await api(`/api/chat/desktop-tools/events?runId=${run}`, { cookie });
  assert.equal(polled.status, 200);
  assert.equal(polled.body.busy, false, "a failed round does not leave the run locked");
});

test("rows are bounded, numbered, and only ever describe payloads the route already received", async () => {
  const run = { runId: "unit_run", events: [], pending: [] };
  for (let index = 0; index < MAX_PROGRESS_EVENTS + 20; index += 1) {
    appendRunEvents(run, [{ phase: "tool", status: "completed", tool: "read_file", message: `step ${index}` }]);
  }
  assert.equal(run.events.length, MAX_PROGRESS_EVENTS, "the log keeps a bounded window");
  assert.equal(run.events.at(-1).seq, MAX_PROGRESS_EVENTS + 20, "the sequence keeps counting past the window");
  assert.equal(run.events[0].seq, 21, "the oldest rows are the first to be dropped");

  const described = describeToolCall({
    id: "call_9",
    function: { name: "write_file", arguments: JSON.stringify({ path: "C:\\a\\b.txt", content: "x".repeat(5000) }) }
  });
  assert.deepEqual(described, { id: "call_9", tool: "write_file", path: "C:\\a\\b.txt" });

  assert.equal(progressText("a\u0000b\n  c"), "a b c", "control characters and line breaks are flattened");
  assert.equal(progressText("y".repeat(400)).length, 180);
  assert.ok(progressText("z".repeat(400)).endsWith("…"));

  const events = toolCallEvents([
    { id: "call_1", function: { name: "run_command", arguments: JSON.stringify({ command: "npm test" }) } }
  ]);
  assert.equal(events[0].message, "run_command npm test");
  assert.equal(events[0].status, "running");

  const unitRun = {
    runId: "unit_run",
    pending: [{ id: "call_1", tool: "run_command", path: "npm test" }],
    events: [...events]
  };
  const paired = settleToolResults(unitRun, [
    { role: "tool", tool_call_id: "call_1", content: "{ not json" }
  ]);
  assert.equal(paired.events[0].status, "failed");
  assert.equal(paired.events[0].code, "unknown", "an unparseable result is not silently a success");
  assert.equal(unitRun.events.length, 1, "the outcome settles the call's own row instead of adding a second line");
  assert.deepEqual(paired.remaining, [], "the call is settled either way so it cannot be reported twice");
});

test("a skill step is only ever a fact about a payload the app already returned", () => {
  const settle = (payload, tool = "use_skill") => {
    const events = toolCallEvents([{ id: "call_s", function: { name: tool, arguments: '{"id":"qa"}' } }]);
    const run = { runId: "unit_skill", pending: [{ id: "call_s", tool, path: "qa" }], events: [...events] };
    const paired = settleToolResults(run, [{ role: "tool", tool_call_id: "call_s", content: JSON.stringify(payload) }]);
    return { run, paired };
  };
  const skillRows = run => run.events.filter(event => event.phase === "skill");

  const loaded = settle({
    ok: true,
    data: { id: "qa", name: "QA Inspector", version: "1.0.0", bytes: 1420, references: ["checklist.md"], path: "C:\Skills\qa" }
  });
  assert.equal(skillRows(loaded.run).length, 1, "a read instruction file is one recorded step");
  assert.equal(skillRows(loaded.run)[0].status, "completed");
  assert.equal(skillRows(loaded.run)[0].tool, "use_skill");
  assert.equal(
    loaded.run.events.filter(event => event.phase === "tool").length,
    1,
    "the tool outcome and the skill step stay two separate rows"
  );

  for (const code of ["skill_not_installed", "skill_disabled", "skill_invalid_manifest", "approval_denied", "outside_workspace"]) {
    const refused = settle({ ok: false, error: { code, message: "Nothing was read." } });
    assert.equal(skillRows(refused.run).length, 0, `${code} loaded no instructions, so it is not a used skill`);
    assert.equal(refused.run.events[0].status, "failed", `${code} keeps its own failure row`);
    assert.equal(refused.run.events[0].code, code);
  }

  const unnamed = settle({ ok: true, data: {} });
  assert.equal(skillRows(unnamed.run).length, 0, "a payload that names no skill cannot be reported as one");

  const listed = settle({ ok: true, data: { skills: [{ id: "qa" }] } }, "list_skills");
  assert.equal(skillRows(listed.run).length, 0, "listing what is installed is not using a skill");

  const reference = settle(
    { ok: true, data: { id: "qa", name: "QA Inspector", reference: "checklist.md", bytes: 300 } },
    "read_skill_reference"
  );
  assert.equal(skillRows(reference.run).length, 1, "a reference file that was read is a real step");
  assert.match(skillRows(reference.run)[0].message, /checklist\.md/);
});

/**
 * Six runners, six output shapes. Each block is what that runner really prints,
 * decoration and all, because a tally the app cannot read is a result the user
 * never sees, and a tally it reads wrongly is worse than none.
 */
const CARGO_LINE =
  "test result: FAILED. 713 passed; 3 failed; 0 ignored; 0 measured; 4 filtered out; finished in 0.30s";

// The same reporter with nothing failing, so a green run is read as a green run.
const NODE_TAP_PASSING = ["# tests 716", "# suites 25", "# pass 716", "# fail 0", "# skipped 0"].join("\n");

const RUNNER_OUTPUT = {
  vitest: [
    " ❯ src/cart.test.js > adds items",
    "     AssertionError: expected 1 to be 2",
    "       at file:///C:/Projects/demo-app/src/cart.test.js:14:9",
    "",
    " Test Files  1 failed | 40 passed (41)",
    "      Tests  3 failed | 713 passed (716)",
    "   Start at  10:05:19",
    "   Duration  12.3s"
  ].join("\n"),
  // The reporter this repo's own suite uses: label first, one count per line,
  // behind a TAP comment mark or an information glyph.
  nodeTap: [
    "TAP version 13",
    "# Subtest: renders",
    "ok 1 - renders",
    "not ok 2 - adds",
    "1..2",
    "# tests 716",
    "# suites 25",
    "# pass 713",
    "# fail 3",
    "# cancelled 0",
    "# skipped 0",
    "# todo 0",
    "# duration_ms 1234.56"
  ].join("\n"),
  nodeSpec: "ℹ tests 716\nℹ suites 25\nℹ pass 713\nℹ fail 3\nℹ cancelled 0\nℹ skipped 0\n",
  pytest: [
    "=================================== FAILURES ===================================",
    "___________________________________ test_add ___________________________________",
    ">       assert 1 == 2",
    "E       assert 1 == 2",
    "FAILED tests/test_cart.py::test_add - assert 1 == 2",
    "========================= 3 failed, 713 passed, 5 skipped in 22.1s ============="
  ].join("\n"),
  mocha: ["  713 passing (4s)", "  1 pending", "", "  3 failing"].join("\n"),
  cargo: [
    "running 4 tests",
    "test cart::adds ... FAILED",
    "",
    "failures:",
    "",
    "---- cart::adds ----",
    "assertion failed: `(left == right)`",
    "",
    CARGO_LINE
  ].join("\n")
};

test("a test tally is read from the line the runner printed as its own summary", () => {
  for (const name of ["vitest", "nodeTap", "nodeSpec"]) {
    assert.deepEqual(
      testCounts(RUNNER_OUTPUT[name]),
      { passed: 713, failed: 3, total: 716 },
      `${name} prints its per-file counts before its per-test counts, so the newest summary is the tally`
    );
  }
  // pytest counts a skipped test as run, so its own total is the one to show.
  assert.deepEqual(testCounts(RUNNER_OUTPUT.pytest), { passed: 713, failed: 3, skipped: 5, total: 721 });
  assert.deepEqual(testCounts(RUNNER_OUTPUT.cargo), { passed: 713, failed: 3, skipped: 0, total: 716 });
  assert.deepEqual(testCounts(RUNNER_OUTPUT.mocha), { passed: 713, failed: 3, total: 716 });
});

test("a number in a stack trace is never a test result", () => {
  for (const noise of [
    "",
    null,
    "AssertionError: expected 1 to be 2\n  at Object.<anonymous> (C:\\Projects\\demo-app\\src\\cart.test.js:14:9)\n",
    "  at 3 failed requests retried\n",
    "npm notice 1 failed to upload\n",
    "FAILED tests/test_cart.py::test_add - assert 1 == 2\n",
    "Build complete.\n"
  ]) {
    assert.equal(testCounts(noise), null, `${JSON.stringify(noise)} is not a runner's summary`);
  }
  // A runner's own headline is read on its own: mocha prints "3 failing" with no
  // pass line at all when every remaining test was cancelled.
  assert.deepEqual(testCounts("  3 failing\n"), { failed: 3 });
});

test("the outcome of a real command is its own row, decided by what the process did", () => {
  const tally = commandResultEvent({
    tool: "run_command",
    callId: "call_cmd",
    data: { ok: true, status: "exited", exitCode: 1, stdout: RUNNER_OUTPUT.vitest, stderr: "" }
  });
  assert.equal(tally.phase, "command");
  assert.equal(tally.status, "failed", "a suite that reports failures failed, whatever the tool returned");
  assert.equal(tally.code, "exit:1");
  assert.equal(tally.message, "Tests failed: 3 of 716 (713 passed, exit 1).");
  assert.doesNotMatch(
    JSON.stringify(tally),
    /cart\.test\.js|AssertionError|demo-app/,
    "a progress row carries the tally, not the command's output or its paths"
  );

  const green = commandResultEvent({
    tool: "run_command",
    callId: "call_cmd",
    data: { ok: true, exitCode: 0, stdout: NODE_TAP_PASSING, stderr: "" }
  });
  assert.equal(green.status, "completed");
  assert.equal(green.message, "Tests passed: 716 of 716 (exit 0).");

  // A runner that printed failures outranks an exit code of zero, because the
  // printed tally is the more specific evidence of what happened.
  const contradicted = commandResultEvent({
    tool: "run_command",
    callId: "call_cmd",
    data: { ok: true, exitCode: 0, stdout: RUNNER_OUTPUT.vitest, stderr: "" }
  });
  assert.equal(contradicted.status, "failed");
  assert.match(contradicted.message, /Tests failed: 3 of 716/);

  // The payload shapes are the ones the Windows app really returns: it leaves
  // exitCode null once it has killed the process, so the reason is the only fact.
  for (const [data, status, code, message] of [
    [{ exitCode: 2, stdout: "boom" }, "failed", "exit:2", "The command exited with code 2."],
    [{ exitCode: 0, stdout: "nothing to count" }, "completed", "exit:0", "The command finished with exit code 0."],
    [
      { status: "timed_out", exitCode: null, timedOut: true, stdout: "npm test\n" },
      "failed",
      "timed_out",
      "The command timed out before it finished."
    ],
    [
      { status: "cancelled", exitCode: null, cancelled: true, stdout: "npm test\n" },
      "cancelled",
      "cancelled",
      "The command was stopped before it finished."
    ]
  ]) {
    const row = commandResultEvent({ tool: "run_command", callId: "call_cmd", data: { ok: true, ...data } });
    assert.deepEqual([row.status, row.code, row.message], [status, code, message]);
  }
});

test("a command that has not reported an outcome reports none, including one that only started", () => {
  // Rust leaves exitCode null while the process is still running; a missing
  // number is not exit code 0, and reading it as one would say a started
  // command finished cleanly.
  for (const data of [
    { status: "running", running: true, exitCode: null, stdout: "" },
    { stdout: "npm test" },
    { exitCode: "not a number", stdout: "" },
    null,
    "exit code 0"
  ]) {
    assert.equal(commandResultEvent({ tool: "start_command", callId: "c", data }), null);
  }
  assert.equal(
    commandResultEvent({ tool: "write_file", callId: "c", data: { exitCode: 1 } }),
    null,
    "only the tools that run a process can have a process outcome"
  );
  assert.equal(commandResultEvent({ tool: "read_file", callId: "c", data: null }), null);
});

test("the model's own sentence is logged as the step it said it was", () => {
  const planned = narrationEvent(
    "The implementation is complete. I am now running the backend regression tests.\n\n```bash\nnpm test -- --grep cart\n```\n",
    { step: 3 }
  );
  assert.equal(planned.phase, "model");
  assert.equal(planned.status, "completed");
  assert.equal(planned.key, "model:3", "one row per round, so a replayed history cannot stack copies");
  assert.equal(planned.message, "The implementation is complete.", "the code block is content, not a step");

  for (const content of ["", "   \n  \n", "```js\nconst a = 1;\n```", "token: abcdefghijklmnop"]) {
    assert.equal(narrationEvent(content, { step: 1 }), null, `${JSON.stringify(content)} says no step`);
  }
  assert.equal(
    narrationEvent("Using key sk-fake-provider-key-123456 to resume.", { step: 1 }).message,
    "Using key [redacted] to resume.",
    "a credential in the model's own sentence never reaches the log"
  );
  assert.equal(narrationEvent("Wait — I need approval first.", { step: 0 }).key, "model:0");
  assert.equal(narrationEvent("x".repeat(400), { step: 2 }).message.length, 180);
});

test("a failing suite is its own row in the log the round returns, and is recorded once", async () => {
  const cookie = await newUser();
  const run = runId("commandresult");
  const commandCall = { id: "call_cmd", name: "run_command", args: { command: "npm test" } };
  const readCall = { id: "call_read", name: "read_file", args: { path: `${WORKSPACE}\\src\\cart.test.js` } };

  const first = await toolRound({ run, cookie, calls: [commandCall] });
  assert.equal(first.body.type, "tool_calls");
  assert.equal(
    rows(first.body).filter(event => event.phase === "command").length,
    0,
    "the call has only just been handed to the app, so no outcome exists yet"
  );

  const commandStep = {
    calls: [commandCall],
    results: [
      {
        callId: "call_cmd",
        payload: { ok: true, data: { status: "exited", exitCode: 1, stdout: RUNNER_OUTPUT.vitest, stderr: "" } }
      }
    ]
  };
  const second = await toolRound({ run, cookie, steps: [commandStep], calls: [readCall] });
  assert.equal(second.status, 200);
  const commandRows = rows(second.body).filter(event => event.phase === "command");
  assert.equal(commandRows.length, 1, JSON.stringify(rows(second.body)));
  assert.equal(commandRows[0].status, "failed");
  assert.equal(commandRows[0].message, "Tests failed: 3 of 716 (713 passed, exit 1).");
  const toolRow = rows(second.body).find(event => event.callId === "call_cmd" && event.phase === "tool");
  assert.equal(toolRow.status, "completed", "the tool did return; it is the suite that failed");

  const polled = await api(`/api/chat/desktop-tools/events?runId=${run}`, { cookie });
  assert.equal(polled.status, 200);
  assert.equal(
    polled.body.events.filter(event => event.phase === "command").length,
    1,
    "the durable log holds the process outcome once, after the row that says the call came back"
  );

  const third = await toolRound({
    run,
    cookie,
    steps: [
      commandStep,
      {
        calls: [readCall],
        results: [{ callId: "call_read", payload: { ok: true, data: { path: `${WORKSPACE}\\src\\cart.test.js` } } }]
      }
    ],
    chatResponseText: "The regression suite reported three failures."
  });
  assert.equal(third.body.type, "final");
  assert.equal(
    rows(third.body).filter(event => event.phase === "command").length,
    0,
    "the same replayed result is not recorded as a second failure"
  );
});

test("the model's sentence is logged before the calls it announced", () => {
  const source = readFileSync(new URL("./routes/chat.js", import.meta.url), "utf8");
  const narration = source.indexOf("narrationEvent(result.content, { step: run.steps })");
  const calls = source.indexOf("...toolCallEvents(toolCalls)");
  assert.notEqual(narration, -1, "the round logs what the model said next to its calls");
  assert.notEqual(calls, -1);
  assert.ok(narration < calls, "the step the model named comes before the work it asked for");
});

/**
 * The permission lifecycle the Windows app reports for one of its own cards.
 * The ids below are the shape the native layer actually issues: a uuid v4, so
 * every one fits inside a row key without being cut short.
 */
const REQUEST_WAIT = "9b1de4a2-4f77-4a1e-9d2b-0c5e6f7a8b91";
const REQUEST_RACE = "4c7a0f13-8d55-4b2a-8f3c-1e6d7a8b9c02";

/** One transition, posted the way the app posts it. */
function approve({ cookie, run, requestId, state, tool, path, conversationId, extra } = {}) {
  return api("/api/chat/desktop-tools/approvals", {
    method: "POST",
    ...(cookie ? { cookie } : {}),
    body: {
      runId: run,
      requestId,
      state,
      ...(tool ? { tool } : {}),
      ...(path ? { path } : {}),
      ...(conversationId ? { conversationId } : {}),
      ...(extra || {})
    }
  });
}

function approvalRowsOf(events) {
  return (Array.isArray(events) ? events : []).filter(event => event.phase === "approval");
}

test("every permission transition the app can report has one sentence the server owns", () => {
  const byState = {};
  for (const state of APPROVAL_STATES) {
    const row = approvalEvent({
      requestId: REQUEST_WAIT,
      state,
      tool: "read_file",
      path: `${WORKSPACE}\\App.jsx`
    });
    assert.ok(row, `${state} is a transition the app reports`);
    assert.equal(row.phase, "approval");
    assert.equal(row.code, `approval:${state}`);
    assert.ok(row.message.length > 0, `${state} has to say something`);
    byState[state] = row;
  }
  assert.equal(byState.waiting.status, "running");
  assert.equal(byState.granted.status, "completed");
  assert.equal(byState.denied.status, "cancelled", "a denial stopped the operation, it did not fail it");
  assert.equal(byState.resumed.status, "completed");
  assert.equal(byState.stopped.status, "cancelled");

  // The wait and the vote are one line the reader watched move. What became of
  // the paused operation is a second fact, and needs a line of its own or the
  // grant would be repainted out of the log by the sentence after it.
  for (const state of ["requested", "waiting", "granted", "denied", "expired", "cancelled"]) {
    assert.equal(byState[state].key, `approval:${REQUEST_WAIT}`);
  }
  for (const state of ["resumed", "stopped"]) {
    assert.equal(byState[state].key, `approvalex:${REQUEST_WAIT}`);
  }

  // A row stored once and shown on every device cannot carry text a caller typed.
  const injected = approvalEvent({
    requestId: REQUEST_WAIT,
    state: "granted",
    message: "SECRET-WORD ran it",
    status: "running",
    key: "hijacked",
    phase: "tool"
  });
  assert.equal(injected.message, "Approval granted.");
  assert.equal(injected.status, "completed");
  assert.equal(injected.key, `approval:${REQUEST_WAIT}`);
  assert.equal(injected.phase, "approval");
  assert.doesNotMatch(JSON.stringify(injected), /SECRET-WORD/);

  assert.equal(approvalEvent({ requestId: `  ${REQUEST_WAIT}  `, state: "granted" }).key, `approval:${REQUEST_WAIT}`);
  assert.equal(
    approvalEvent({ requestId: REQUEST_WAIT, state: "granted", tool: "x".repeat(200), path: "y".repeat(900) }).path.length,
    200,
    "the target is bounded the same way a tool row's is"
  );

  for (const bad of ["", "short", "has spaces", "x".repeat(41), "semi;colon", null, undefined, 42]) {
    assert.equal(approvalEvent({ requestId: bad, state: "granted" }), null, `${JSON.stringify(bad)} is not a native request id`);
  }
  for (const bad of ["", "approved_and_run", "auto_approved", "GRANTED", null]) {
    assert.equal(approvalEvent({ requestId: REQUEST_WAIT, state: bad }), null, `${JSON.stringify(bad)} is not on the list`);
  }
});

test("the two stored windows share one numbering and one chronology", () => {
  assert.equal(nextSeq({ runId: "empty" }), 1, "a fresh run starts its log at one");
  const run = {
    runId: "unit_windows",
    events: [{ seq: 3, at: new Date("2026-01-01T00:00:03Z"), phase: "tool" }],
    approvals: [{ seq: 9, at: new Date("2026-01-01T00:00:09Z"), phase: "approval" }]
  };
  assert.equal(nextSeq(run), 10, "a round numbers from the newest row of either window");
  const [row] = appendRunEvents(run, [{ phase: "tool", status: "completed", tool: "read_file", message: "read_file" }]);
  assert.equal(row.seq, 10);
  assert.equal(run.approvals.length, 1, "a round's rows never touch the permission window");

  // Two writers can read the same state before either saves: a decision the app
  // reports while a round is in flight is given the number that round was also
  // about to use. Each row's own instant is what settles the order, because the
  // number only knows the order one writer saw.
  const collided = {
    events: [{ seq: 4, at: new Date("2026-01-01T00:00:04.100Z"), phase: "provider", message: "The model is answering." }],
    approvals: [{ seq: 4, at: new Date("2026-01-01T00:00:04.050Z"), phase: "approval", message: "Approval granted." }]
  };
  assert.deepEqual(
    progressTimeline(collided).map(event => event.phase),
    ["approval", "provider"],
    "the row that happened first is the row shown first"
  );
});

test("a wait that never heard its own end is stored as unfinished, not as success", () => {
  const at = index => new Date(Date.UTC(2026, 0, 1, 0, 0, index));
  const wait = key => ({
    seq: 2,
    at: at(2),
    phase: "approval",
    status: "running",
    key: `approval:${key}`,
    code: "approval:waiting",
    message: "Waiting for approval."
  });

  const unanswered = finalizeProgressLog({
    runId: "unit_finalize",
    events: [{ seq: 1, at: at(1), phase: "tool", status: "completed", message: "read_file completed" }, wait(REQUEST_WAIT)],
    approvals: [
      {
        seq: 3,
        at: at(3),
        phase: "approval",
        status: "completed",
        key: `approvalex:${REQUEST_WAIT}`,
        code: "approval:resumed",
        message: "Execution resumed after approval."
      }
    ]
  });
  assert.deepEqual(
    unanswered.map(event => event.status),
    ["completed", "cancelled", "completed"]
  );
  assert.equal(unanswered[1].code, "approval:unreported");
  assert.equal(unanswered[1].message, "The approval wait ended without a reported decision");
  assert.equal(unanswered[1].key, `approval:${REQUEST_WAIT}`, "the line keeps its identity, so a replay cannot duplicate it");
  assert.equal(unanswered[0].message, "read_file completed", "a row about other work is none of this rule's business");
  assert.equal(unanswered[2].message, "Execution resumed after approval.", "a reported outcome is never rewritten");

  // The app reports the vote against the wait's own key, so the wait is over and
  // only its status needs closing: a finished turn must not keep a spinner on
  // screen, and its wording stays what was true while it ran.
  const answered = finalizeProgressLog({
    runId: "unit_finalize_answered",
    events: [wait(REQUEST_WAIT)],
    approvals: [
      {
        seq: 3,
        at: at(3),
        phase: "approval",
        status: "completed",
        key: `approval:${REQUEST_WAIT}`,
        code: "approval:granted",
        message: "Approval granted."
      }
    ]
  });
  assert.deepEqual(
    answered.map(event => [event.code, event.status, event.message]),
    [
      ["approval:waiting", "completed", "Waiting for approval."],
      ["approval:granted", "completed", "Approval granted."]
    ]
  );
});

test("a permission wait and the decision that followed it are stored with the run and replayed", async () => {
  const cookie = await newUser();
  const run = runId("approvals");
  const readCall = { id: "call_1", name: "read_file", args: { path: `${WORKSPACE}\\App.jsx` } };
  const first = await toolRound({ run, cookie, calls: [readCall] });
  assert.equal(first.body.type, "tool_calls");

  const wait = await approve({
    cookie,
    run,
    requestId: REQUEST_WAIT,
    state: "waiting",
    tool: "read_file",
    path: `${WORKSPACE}\\App.jsx`
  });
  assert.equal(wait.status, 200);
  assert.equal(wait.body.events[0].phase, "approval");
  assert.equal(wait.body.events[0].status, "running");
  assert.equal(wait.body.events[0].message, "Waiting for approval.");
  assert.equal(wait.body.events[0].tool, "read_file");
  assert.ok(
    wait.body.events[0].seq > first.body.events.at(-1).seq,
    "the wait is numbered after the round that handed the call to the app"
  );

  const granted = await approve({ cookie, run, requestId: REQUEST_WAIT, state: "granted", tool: "read_file" });
  const resumed = await approve({ cookie, run, requestId: REQUEST_WAIT, state: "resumed", tool: "read_file" });
  assert.equal(granted.body.events[0].key, wait.body.events[0].key, "the vote settles the wait's own line");
  assert.notEqual(resumed.body.events[0].key, wait.body.events[0].key, "what became of the operation is its own line");

  const polled = await api(`/api/chat/desktop-tools/events?runId=${run}`, { cookie });
  assert.equal(polled.status, 200);
  assert.deepEqual(
    approvalRowsOf(polled.body.events).map(event => event.code),
    ["approval:waiting", "approval:granted", "approval:resumed"],
    "the running log carries the whole cycle in the order it was reported"
  );

  const final = await toolRound({
    run,
    cookie,
    steps: [{ calls: [readCall], results: [{ callId: "call_1", payload: { ok: true, data: { path: `${WORKSPACE}\\App.jsx` } } }] }],
    chatResponseText: "The file is read."
  });
  assert.equal(final.body.type, "final");
  assert.equal(await TaskRun.findOne({ runId: run }), null, "a finished turn drops its run like every other");

  const loaded = await api(`/api/conversations/${final.body.conversationId}`, { cookie });
  const assistant = loaded.body.conversation.messages.find(message => message.role === "assistant");
  const saved = approvalRowsOf(assistant.progress);
  assert.deepEqual(
    saved.map(event => [event.code, event.status, event.message]),
    [
      ["approval:waiting", "completed", "Waiting for approval."],
      ["approval:granted", "completed", "Approval granted."],
      ["approval:resumed", "completed", "Execution resumed after approval."]
    ],
    `the reloaded turn has to replay the cycle as it was lived: ${JSON.stringify(saved)}`
  );
  const phases = assistant.progress.map(event => event.phase);
  assert.ok(
    phases.indexOf("tool") < phases.indexOf("approval") && phases.lastIndexOf("approval") < phases.indexOf("answer"),
    `the permission lines sit between the call they paused and the answer: ${JSON.stringify(phases)}`
  );
  const seqs = assistant.progress.map(event => event.seq);
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), "and the replay never runs backwards");
  assert.doesNotMatch(JSON.stringify(assistant.progress), new RegExp(FAKE_API_KEY, "i"));
});

test("the same transition reported twice is stored once, and a replay cannot duplicate it", async () => {
  const cookie = await newUser();
  const run = runId("approvaldedupe");
  const listCall = { id: "call_1", name: "list_directory", args: { path: WORKSPACE } };
  await toolRound({ run, cookie, calls: [listCall] });

  const posted = await approve({ cookie, run, requestId: REQUEST_WAIT, state: "waiting", tool: "list_directory" });
  assert.equal(posted.status, 200);
  const retry = await approve({ cookie, run, requestId: REQUEST_WAIT, state: "waiting", tool: "list_directory" });
  assert.equal(retry.status, 200);
  assert.equal(retry.body.deduped, true);
  assert.deepEqual(retry.body.events, [], "a repeated report answers with nothing, because nothing new happened");

  const decision = await approve({ cookie, run, requestId: REQUEST_WAIT, state: "denied", tool: "list_directory" });
  assert.equal(decision.body.events[0].status, "cancelled");
  const stopped = await approve({ cookie, run, requestId: REQUEST_WAIT, state: "stopped", tool: "list_directory" });
  assert.equal(stopped.body.events[0].key, `approvalex:${REQUEST_WAIT}`);

  const stored = await TaskRun.findOne({ runId: run }).lean();
  assert.equal(stored.approvals.length, 3, "waiting, denied and stopped - the retried wait added no row");

  const second = await approve({ cookie, run, requestId: REQUEST_WAIT, state: "denied", tool: "list_directory" });
  assert.equal(second.body.deduped, true, "a settled decision replayed on reconnect adds no second vote");

  const final = await toolRound({
    run,
    cookie,
    steps: [
      {
        calls: [listCall],
        results: [{ callId: "call_1", payload: { ok: false, error: { code: "approval_denied", message: "Denied." } } }]
      }
    ],
    chatResponseText: "Nothing was read."
  });
  assert.equal(final.body.type, "final");
  const loaded = await api(`/api/conversations/${final.body.conversationId}`, { cookie });
  const assistant = loaded.body.conversation.messages.find(message => message.role === "assistant");
  for (const code of ["approval:waiting", "approval:denied", "approval:stopped"]) {
    assert.equal(
      assistant.progress.filter(event => event.code === code).length,
      1,
      `${code} appears once in the saved log`
    );
  }
  assert.equal(
    assistant.progress.filter(event => event.key === `approval:${REQUEST_WAIT}`).length,
    2,
    "the wait and the vote share a line identity and stay two rows in storage"
  );
});

test("a decision reported while the model is still answering survives that round's save", async () => {
  const cookie = await newUser();
  const run = runId("approvalrace");
  const readCall = { id: "call_1", name: "read_file", args: { path: `${WORKSPACE}\\App.jsx` } };
  await toolRound({ run, cookie, calls: [readCall] });

  // A round holds the log copy it read when it started and writes that whole
  // array back when the model answers. A permission row stored during that
  // window only survives because it lives in a window the round never writes.
  const inflight = toolRound({
    run,
    cookie,
    chatDelayMs: 700,
    steps: [{ calls: [readCall], results: [{ callId: "call_1", payload: { ok: true, data: { path: `${WORKSPACE}\\App.jsx` } } }] }],
    chatResponseText: "The file is read."
  });
  await new Promise(resolve => setTimeout(resolve, 250));
  const wait = await approve({ cookie, run, requestId: REQUEST_RACE, state: "waiting", tool: "read_file" });
  assert.equal(wait.status, 200);

  const answer = await inflight;
  assert.equal(answer.body.type, "final");
  const loaded = await api(`/api/conversations/${answer.body.conversationId}`, { cookie });
  const assistant = loaded.body.conversation.messages.find(message => message.role === "assistant");
  const saved = approvalRowsOf(assistant.progress);
  assert.equal(saved.length, 1, `the wait the user was shown has to outlive the round that was in flight: ${JSON.stringify(assistant.progress)}`);
  assert.equal(saved[0].key, `approval:${REQUEST_RACE}`);
  assert.equal(saved[0].code, "approval:unreported", "nobody reported how it ended");
  assert.equal(saved[0].status, "cancelled", "and an unanswered wait is not a completed step");
});

test("recording a permission decision grants nothing, runs nothing, and stores no caller text", async () => {
  const owner = await newUser();
  const other = await newUser();
  const run = runId("approvalauth");
  const writeCall = { id: "call_1", name: "write_file", args: { path: `${WORKSPACE}\\App.jsx` } };
  await toolRound({ run, cookie: owner, calls: [writeCall] });
  const before = await TaskRun.findOne({ runId: run }).lean();
  assert.equal(before.pending.length, 1);

  const anonymous = await approve({ run, requestId: REQUEST_WAIT, state: "granted" });
  assert.equal(anonymous.status, 401);

  const foreign = await approve({ cookie: other, run, requestId: REQUEST_WAIT, state: "granted" });
  assert.equal(foreign.status, 403);
  assert.equal(foreign.body.code, "run_forbidden");

  const gone = await approve({ cookie: owner, run: runId("neverran"), requestId: REQUEST_WAIT, state: "granted" });
  assert.equal(gone.status, 404);
  assert.equal(gone.body.code, "run_not_found");

  const expiredRun = runId("approvalexpired");
  await toolRound({ run: expiredRun, cookie: owner, calls: [writeCall] });
  await TaskRun.updateOne(
    { runId: expiredRun },
    { $set: { lastUsedAt: Date.now() - 20 * 60 * 1000, expiresAt: new Date(Date.now() - 60 * 1000) } }
  );
  const stale = await approve({ cookie: owner, run: expiredRun, requestId: REQUEST_WAIT, state: "granted" });
  assert.equal(stale.status, 404, "a task that is gone is not offered a row");

  const badState = await approve({ cookie: owner, run, requestId: REQUEST_WAIT, state: "approved_and_run" });
  assert.equal(badState.status, 400);
  assert.equal(badState.body.code, "invalid_approval_state");

  const badId = await approve({ cookie: owner, run, requestId: "1", state: "granted" });
  assert.equal(badId.status, 400);
  assert.equal(badId.body.code, "invalid_approval_request");

  const badRun = await approve({ cookie: owner, run: "short", requestId: REQUEST_WAIT, state: "granted" });
  assert.equal(badRun.status, 400);
  assert.equal(badRun.body.code, "invalid_run_id");

  const runConversation = String(new mongoose.Types.ObjectId());
  await TaskRun.updateOne({ runId: run }, { $set: { conversationId: runConversation } });
  const wrongConversation = await approve({
    cookie: owner,
    run,
    requestId: REQUEST_WAIT,
    state: "granted",
    conversationId: String(new mongoose.Types.ObjectId())
  });
  assert.equal(wrongConversation.status, 400);
  assert.equal(wrongConversation.body.code, "run_conversation_mismatch");

  const rejected = await TaskRun.findOne({ runId: run }).lean();
  assert.equal(rejected.approvals.length, 0, "none of those requests stored a line");
  assert.deepEqual(rejected.pending.map(call => call.id), before.pending.map(call => call.id));

  const ok = await approve({
    cookie: owner,
    run,
    requestId: REQUEST_WAIT,
    state: "granted",
    tool: "write_file",
    path: `${WORKSPACE}\\App.jsx`,
    extra: { message: "SECRET-WORD-ALLOW-EVERYTHING", status: "completed", pending: [] }
  });
  assert.equal(ok.status, 200);
  const after = await TaskRun.findOne({ runId: run }).lean();
  assert.equal(after.approvals.length, 1);
  assert.equal(after.approvals[0].message, "Approval granted.");
  assert.deepEqual(after.pending.map(call => call.id), before.pending.map(call => call.id), "the call still waits for the app's real answer");
  assert.equal(after.events.length, before.events.length, "the report ran no round and added no row to the round's own window");
  assert.doesNotMatch(JSON.stringify(after), /SECRET-WORD/, "a field the route does not read cannot reach the document");
});

test("the log opens with the task itself and closes with what became of it", () => {
  // "Task started", "Task completed" and "Cancellation" are rows, not moods: each
  // one exists because a call site writes it, and each says only what it knows.
  const started = taskStartedEvent("C:\\work\\landing-page");
  assert.deepEqual(
    { phase: started.phase, status: started.status, key: started.key, path: started.path, message: started.message },
    {
      phase: "task",
      status: "running",
      key: "task",
      path: "C:\\work\\landing-page",
      message: "Working in C:\\work\\landing-page"
    }
  );
  // A chat with no folder attached is not a chat working somewhere.
  assert.equal(taskStartedEvent("").message, "Starting the task");
  assert.equal(taskStartedEvent("").path, "");
  assert.equal(
    taskStartedEvent(`${"x".repeat(900)}\\`).path.length,
    MAX_PROGRESS_PATH_CHARS,
    "an over-long folder name is bounded instead of stored whole"
  );

  assert.deepEqual(answerEvent(), {
    phase: "answer",
    status: "completed",
    key: "answer",
    message: "Writing up what actually happened"
  });

  const stopped = cancelledEvent();
  assert.equal(stopped.phase, "task");
  assert.equal(stopped.status, "cancelled");
  assert.equal(stopped.message, "The task was stopped");
  // The store's own sentence survives, and a stop is never redrawn as a finish.
  assert.equal(cancelledEvent("You cancelled this task.").message, "You cancelled this task.");
});

test("a turn that has ended leaves no row that still claims to be running", () => {
  const run = {
    runId: "unit_close_running",
    events: [
      { seq: 1, phase: "task", status: "running", key: "task", message: "Working in C:\\work" },
      { seq: 2, phase: "provider", status: "running", key: "provider:1", message: "Asking the model what to do next" },
      { seq: 3, phase: "tool", status: "running", callId: "call_9", message: "write_file C:\\work\\App.jsx" },
      { seq: 4, phase: "approval", status: "running", key: `approval:${REQUEST_WAIT}`, message: "Waiting for approval." },
      { seq: 5, phase: "tool", status: "completed", callId: "call_1", message: "read_file completed (C:\\work\\a.txt)" }
    ]
  };
  // Exactly the map the route passes when a round is abandoned mid-flight.
  const changed = closeRunningEvents(run, { tool: "cancelled", provider: "failed", task: "cancelled" });
  assert.deepEqual(
    changed.map(row => `${row.phase}:${row.status}`),
    ["task:cancelled", "provider:failed", "tool:cancelled"],
    "an unreported tool is closed as cancelled, never as completed"
  );
  const bySeq = new Map(run.events.map(row => [row.seq, row]));
  assert.equal(bySeq.get(5).status, "completed", "a row that reported its own outcome is not rewritten");
  assert.equal(bySeq.get(4).status, "running", "the permission window is settled by its own function, not this map");
  assert.equal(run.events.length, 5, "closing a row never adds one");

  // The same call with the map a finished round uses leaves the task completed.
  const finished = { events: [{ seq: 1, phase: "task", status: "running", key: "task", message: "Working in C:\\work" }] };
  assert.deepEqual(
    closeRunningEvents(finished, { task: "completed", provider: "completed", tool: "cancelled" }).map(row => row.status),
    ["completed"]
  );
});

test("the stored log of a finished turn is settled, ordered, and holds one line per key", () => {
  const at = index => new Date(Date.UTC(2026, 0, 1, 0, 0, index));
  const run = {
    runId: "unit_final_log",
    events: [
      { ...taskStartedEvent("C:\\work"), seq: 1, at: at(1) },
      { seq: 2, at: at(2), phase: "tool", status: "running", callId: "call_9", message: "run_command npm test" },
      { seq: 3, at: at(3), phase: "command", status: "failed", callId: "call_9", code: "exit:1", message: "Tests failed: 3 of 716 (713 passed, exit 1)." },
      { ...answerEvent(), seq: 4, at: at(4) }
    ],
    approvals: [
      { seq: 5, at: at(5), phase: "approval", status: "running", key: `approval:${REQUEST_WAIT}`, code: "approval:waiting", message: "Waiting for approval." }
    ]
  };
  // The route's own order of closure, then the log a reload reads back.
  closeRunningEvents(run, { task: "completed", provider: "completed", tool: "cancelled" });
  const log = finalizeProgressLog(run);

  assert.ok(log.every(row => row.status !== "running"), "nothing in a finished turn is still happening");
  assert.deepEqual(log.map(row => row.seq), [1, 2, 3, 4, 5], "the log replays in the order it happened");
  // One operation is one line, and a process outcome beside its own call is the
  // second fact of that operation, not a copy of it.
  assert.equal(new Set(log.map(row => row.key || `${row.phase}:${row.callId}`)).size, log.length, "no line is a duplicate");
  assert.equal(log[0].message, "Working in C:\\work", "the task row is the first thing a reload shows");
  assert.equal(log[3].phase, "answer", "and the write-up is the last");

  const wait = log.find(row => row.phase === "approval");
  assert.equal(wait.status, "cancelled");
  assert.equal(wait.code, "approval:unreported");
  assert.equal(wait.message, "The approval wait ended without a reported decision");
});

test("a task started by the worker opens its log with the folder before it claims to be preparing", () => {
  // Planning is a row only the worker can honestly raise: it is the path that
  // re-reads the conversation and re-resolves the model selection before asking
  // anything of a model. The desktop round has no planning step of its own.
  const worker = readFileSync(new URL("./taskWorker.js", import.meta.url), "utf8");
  const start = worker.indexOf('if (task.state === "queued")');
  const opening = worker.slice(start, worker.indexOf("} else {", start));
  assert.match(opening, /taskStartedEvent\(task\.request\?\.workspacePath \|\| ""\)/);
  assert.ok(
    opening.indexOf("taskStartedEvent(") < opening.indexOf('key: "planning"'),
    "the log names the task before it says what it is preparing"
  );
  assert.match(opening, /status: "running"/);
  assert.match(opening, /message: progressText\("Preparing the conversation and the model selection\."\)/);

  // A recovered run keeps the start row it already logged rather than re-announcing.
  const elseAt = worker.indexOf("} else {", start);
  const recovery = worker.slice(elseAt, worker.indexOf("await markPlanStep", elseAt));
  assert.match(recovery, /transition\(task, "planning"/);
  assert.match(recovery, /key: "resuming"/);
  assert.doesNotMatch(recovery, /taskStartedEvent/, "a resumed run does not start twice");
});

test("what an execution path never performs is a documented limit, not an invented row", () => {
  // PHASE 4's closing rule. The durable worker runs on the server and never
  // touches this machine, so it has no tool, command, skill, narration or
  // permission fact to record. Pinning the boundary keeps a future "gap fix"
  // from filling it with a message that describes work no one did.
  const worker = readFileSync(new URL("./taskWorker.js", import.meta.url), "utf8");
  for (const builder of ["toolCallEvents", "commandResultEvent", "narrationEvent", "approvalEvent", "settleToolResults"]) {
    assert.doesNotMatch(worker, new RegExp(`\\b${builder}\\b`), `${builder} describes a local operation the worker never performs`);
  }
  assert.ok(worker.includes("taskStartedEvent"), "the rows the worker does own stay");

  // The desktop round is the opposite path: every local fact it reports arrives
  // from a payload the route already received, through these builders.
  const route = readFileSync(new URL("./routes/chat.js", import.meta.url), "utf8");
  for (const call of [
    "taskStartedEvent(run.workspacePath)",
    "settleToolResults(",
    "narrationEvent(result.content",
    "toolCallEvents(",
    "answerEvent()",
    "providerFailureEvent(",
    "cancelledEvent(",
    "closeRunningEvents("
  ]) {
    assert.ok(route.includes(call), `${call} is a row the desktop round really writes`);
  }

  // And no phase was invented to make the list look complete: a build and a test
  // run are commands, so they are the command row and nothing else.
  const build = commandResultEvent({ tool: "run_command", callId: "call_build", data: { exitCode: 0, stdout: "Build complete.\n" } });
  assert.equal(build.phase, "command", "a build is a command that finished, not a phase nobody observes");
  assert.equal(build.message, "The command finished with exit code 0.");
  assert.equal(commandResultEvent({ tool: "write_file", callId: "call_w", data: { exitCode: 0 } }), null, "a tool with no process has no command row");
});

test("a large command result reaches the log as its outcome, not as its output", async () => {
  const cookie = await newUser();
  const run = runId("nooutput");
  const commandCall = { id: "call_big", name: "run_command", args: { command: "npm test" } };
  const readCall = { id: "call_read", name: "read_file", args: { path: `${WORKSPACE}\\src\\app.js` } };

  await toolRound({ run, cookie, calls: [commandCall] });
  // The app bounds a tool result to 16 000 characters before it sends one, so a
  // payload at that ceiling is the widest result a round can really receive. A
  // suite run prints that much and can print a key while it does; the log keeps
  // the tally, not a copy of everything the process said.
  const data = {
    status: "exited",
    exitCode: 0,
    stdout: `${"x".repeat(15000)}\nℹ tests 716\nℹ pass 716\nℹ fail 0\nAuthorization: Bearer sk-live-secret-token-abcdef\n`,
    stderr: "",
    stdoutTruncated: true
  };
  const round = await toolRound({
    run,
    cookie,
    steps: [{ calls: [commandCall], results: [{ callId: "call_big", payload: { ok: true, data } }] }],
    calls: [readCall]
  });
  assert.equal(round.status, 200);
  const polled = await api(`/api/chat/desktop-tools/events?runId=${run}`, { cookie });
  assert.equal(polled.status, 200);
  const stored = JSON.stringify(polled.body.events);

  assert.ok(!stored.includes("sk-live-secret-token-abcdef"), "a key the process printed is not a progress row");
  assert.ok(!stored.includes("Bearer"), "the log does not quote the command output at all");
  assert.ok(!stored.includes("xxxx"), "no run of raw output was copied into the log");
  assert.equal(
    polled.body.events.every(event => !("stdout" in event) && !("stderr" in event)),
    true,
    "a row carries a sentence about the process, never the process output"
  );
  const command = polled.body.events.find(event => event.phase === "command");
  assert.equal(command.status, "completed");
  assert.equal(command.message, "Tests passed: 716 of 716 (exit 0).");
  assert.equal(
    polled.body.events.every(event => (event.message?.length ?? 0) <= 180),
    true,
    "the stored log stays a bounded window over the turn"
  );

  // The other side of the same boundary: a result larger than the app ever
  // sends is refused before any row is written, rather than half-recorded.
  const oversized = runId("oversized");
  const rejected = await toolRound({
    run: oversized,
    cookie,
    steps: [
      {
        calls: [{ id: "call_huge", name: "read_file", args: { path: `${WORKSPACE}\\src\\big.js` } }],
        results: [
          {
            callId: "call_huge",
            payload: { ok: true, data: { path: `${WORKSPACE}\\src\\big.js`, content: "c".repeat(25000) } }
          }
        ]
      }
    ]
  });
  assert.equal(rejected.status, 400, JSON.stringify(rejected.body));
  assert.match(JSON.stringify(rejected.body), /too large to send back to the model/i);
  const after = await api(`/api/chat/desktop-tools/events?runId=${oversized}`, { cookie });
  assert.equal(
    (after.body?.events ?? []).filter(event => event.phase === "tool").length,
    0,
    "a refused round records nothing"
  );
});
