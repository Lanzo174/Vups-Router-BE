/**
 * Durable tool-operation persistence.
 *
 * A pending desktop tool call has to survive in the task record with the exact
 * arguments the client must execute. Its result is recorded once, bounded, and
 * old results are never replayed as if they were still executable instructions.
 * Summaries expose operation progress without arguments or results; detail
 * exposes arguments only while an operation is still pending.
 */

process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "test-jwt-secret-with-at-least-32-characters";
process.env.ENCRYPTION_SECRET = "test-encryption-secret-with-at-least-32-chars";
delete process.env.MONGODB_URI;

import assert from "node:assert/strict";
import { after, test } from "node:test";

const { MongoMemoryServer } = await import("mongodb-memory-server");
const mongod = await MongoMemoryServer.create();
process.env.MONGODB_URI = mongod.getUri("vupsrouter_task_operation_test");

const { default: mongoose } = await import("mongoose");
const { default: Task } = await import("./task.js");
const {
  createTask,
  recordToolOperation,
  recordToolResult,
  taskDetail,
  taskSummary
} = await import("./taskStore.js");

await mongoose.connect(process.env.MONGODB_URI);

after(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

const USER_A = "64b000000000000000000001";
const USER_B = "64b000000000000000000002";
const USER_C = "64b000000000000000000003";

test("pending arguments persist until a bounded result replaces the pending operation", async () => {
  const created = await createTask({
    userId: USER_A,
    description: "Write a file",
    conversationId: "c_tool_op"
  });
  const stored = await Task.findOne({ taskId: created.taskId }).lean();
  assert.ok(stored, "created task should be readable");

  const pending = await recordToolOperation(stored, {
    operationId: "op_1",
    callId: "call_1",
    tool: "write_file",
    path: "notes.txt",
    status: "pending",
    arguments: '{"path":"notes.txt","content":"hi"}'
  });
  assert.ok(pending);

  const pendingDetail = taskDetail(stored, { events: false });
  assert.equal(pendingDetail.toolOperations.length, 1);
  assert.equal(pendingDetail.toolOperations[0].operationId, "op_1");
  assert.equal(pendingDetail.toolOperations[0].arguments, '{"path":"notes.txt","content":"hi"}');
  assert.equal(pendingDetail.toolOperations[0].result, undefined);

  assert.ok(await recordToolResult(stored, "op_1", { result: "wrote 2 bytes", ok: true }));

  const reloaded = await Task.findOne({ taskId: created.taskId }).lean();
  const operation = reloaded.toolOperations.find(row => row.operationId === "op_1");
  assert.ok(operation);
  assert.equal(operation.status, "completed");
  assert.equal(operation.result, "wrote 2 bytes");
  assert.equal(operation.resultOk, true);
  assert.ok(operation.completedAt);

  const completedDetail = taskDetail(reloaded, { events: false });
  assert.equal(completedDetail.toolOperations[0].arguments, undefined);
  assert.equal(completedDetail.toolOperations[0].result, undefined);
});

test("tool operation arguments and results are bounded to 20000 characters in the schema", async () => {
  const within = new Task({
    taskId: "tsk_aaaaaaaaaaaaaaaaaaaaaaaa",
    userId: USER_B,
    conversationId: "c_schema_bound",
    description: "Schema bound check",
    state: "queued",
    stage: "queued",
    toolOperations: [{
      operationId: "op_bound",
      callId: "call_bound",
      tool: "write_file",
      status: "pending",
      arguments: "x".repeat(20000),
      result: "y".repeat(20000)
    }]
  });
  await within.validate();

  const over = new Task({
    taskId: "tsk_bbbbbbbbbbbbbbbbbbbbbbbb",
    userId: USER_B,
    conversationId: "c_schema_bound",
    description: "Schema bound check",
    state: "queued",
    stage: "queued",
    toolOperations: [{
      operationId: "op_over",
      callId: "call_over",
      tool: "write_file",
      status: "pending",
      arguments: "x".repeat(20001),
      result: "y".repeat(20000)
    }]
  });
  await assert.rejects(() => over.validate(), /arguments/);
});

test("summaries and completed details omit tool arguments and results", () => {
  const plain = {
    taskId: "tsk_cccccccccccccccccccccccc",
    userId: USER_C,
    conversationId: "c_summary",
    description: "Summarize safely",
    state: "running",
    stage: "model_request",
    plan: [],
    events: [],
    request: {},
    toolOperations: [{
      operationId: "op_summary",
      callId: "call_summary",
      tool: "write_file",
      path: "notes.txt",
      status: "completed",
      attempts: 1,
      code: "",
      arguments: '{"path":"notes.txt","content":"secret body"}',
      result: "recorded result",
      resultOk: true,
      startedAt: new Date(),
      completedAt: new Date()
    }]
  };

  const summary = taskSummary(plain);
  assert.equal(summary.taskId, plain.taskId);
  assert.deepEqual(summary.plan, []);
  assert.equal(summary.state, "running");
  assert.equal(summary.toolOperations.length, 1);
  assert.equal(summary.toolOperations[0].operationId, "op_summary");
  assert.equal(summary.toolOperations[0].tool, "write_file");
  assert.equal(summary.toolOperations[0].status, "completed");
  assert.equal(summary.toolOperations[0].arguments, undefined);
  assert.equal(summary.toolOperations[0].result, undefined);

  const detail = taskDetail(plain, { events: false });
  assert.equal(detail.toolOperations[0].arguments, undefined);
  assert.equal(detail.toolOperations[0].result, undefined);
});
