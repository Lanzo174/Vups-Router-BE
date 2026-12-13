import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import {
  ProviderError,
  buildChatRequestBody,
  buildProviderFailureDiagnostic,
  buildProviderFailureLog,
  chatCompletion,
  classifyProviderFailure,
  describeProviderError,
  extractResponseText,
  extractStreamReasoning,
  extractStreamText,
  isOpenRouterBase,
  isGoogleGeminiBase,
  isOpenCodeZenBase,
  isOpenCodeZenFreeModel,
  isInternalFailureMarker,
  isQuotaExhaustedError,
  isRetryableProviderError,
  listProviderModels,
  normalizeBaseUrl,
  parseRetryAfter,
  providerErrorFields,
  resolveChatEndpoint,
  retryDelayMs,
  startChatCompletionStream,
  testProviderConnection,
  testProviderModel,
  withProviderRetry
} from "./providerClient.js";

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", chunk => { data += chunk; });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

function listen(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

function close(server) {
  return new Promise(resolve => server.close(resolve));
}

test("normalizes AgentRouter base URLs without duplicating /v1", () => {
  assert.equal(normalizeBaseUrl("https://agentrouter.org"), "https://agentrouter.org/v1");
  assert.equal(normalizeBaseUrl("https://agentrouter.org/"), "https://agentrouter.org/v1");
  assert.equal(normalizeBaseUrl("https://agentrouter.org/v1/"), "https://agentrouter.org/v1");
  assert.equal(normalizeBaseUrl("https://agentrouter.org/v1/chat/completions"), "https://agentrouter.org/v1");
  assert.equal(normalizeBaseUrl("https://agentrouter.org/v1/chat/completions/"), "https://agentrouter.org/v1");
  assert.equal(normalizeBaseUrl("https://agentrouter.org/v1/responses/"), "https://agentrouter.org/v1");
  assert.equal(normalizeBaseUrl("https://agentrouter.org/v1/v1"), "https://agentrouter.org/v1");
});

test("normalizes the documented AgentRouter agent host to /v1", () => {
  assert.equal(normalizeBaseUrl("https://co.agentrouter.org"), "https://co.agentrouter.org/v1");
  assert.equal(normalizeBaseUrl("https://co.agentrouter.org/"), "https://co.agentrouter.org/v1");
  assert.equal(normalizeBaseUrl("https://co.agentrouter.org/v1/"), "https://co.agentrouter.org/v1");
  assert.equal(normalizeBaseUrl("https://co.agentrouter.org/v1/chat/completions"), "https://co.agentrouter.org/v1");
  assert.equal(normalizeBaseUrl("https://co.agentrouter.org/v1/responses/"), "https://co.agentrouter.org/v1");
  assert.equal(normalizeBaseUrl("https://co.agentrouter.org/v1/v1"), "https://co.agentrouter.org/v1");
});

test("keeps other provider base URLs unchanged", () => {
  assert.equal(normalizeBaseUrl("https://api.deepseek.com/"), "https://api.deepseek.com");
  assert.equal(normalizeBaseUrl("https://api.openai.com/v1/chat/completions/"), "https://api.openai.com/v1");
  assert.equal(normalizeBaseUrl("http://localhost:11434/v1/"), "http://localhost:11434/v1");
});

test("Retry-After headers are parsed as bounded integer seconds", () => {
  assert.equal(parseRetryAfter("120"), 120);
  assert.equal(parseRetryAfter("1.9"), null);
  assert.equal(parseRetryAfter("-1"), null);
  assert.equal(parseRetryAfter("999999"), 86400);
  assert.equal(parseRetryAfter("Wed, 21 Oct 2015 07:28:00 GMT", Date.parse("Wed, 21 Oct 2015 07:27:30 GMT")), 30);
  assert.equal(parseRetryAfter("Wed, 21 Oct 2015 07:28:00 GMT", Date.parse("Wed, 21 Oct 2015 07:29:00 GMT")), 0);
  assert.equal(parseRetryAfter("not-a-date"), null);
});

test("a transient OpenRouter upstream 429 stays a rate limit and never claims quota", () => {
  const payload = {
    error: {
      message:
        "recursive/flint-v1.0:free is temporarily rate-limited upstream. Please retry shortly, or add your own key to accumulate your rate limits.",
      code: "429"
    }
  };
  assert.equal(classifyProviderFailure({ status: 429, payload }).category, "rate_limit_requests");
  const described = describeProviderError(429, payload);
  assert.equal(described.code, "rate_limited");
  assert.doesNotMatch(described.message, /quota/i);
  assert.equal(isQuotaExhaustedError(described), false);
});

test("a genuine exhausted daily quota still becomes quota_exhausted", () => {
  const described = describeProviderError(429, {
    error: { message: "Rate limit reached for free-models-per-day. Add credits to continue.", code: 429 }
  });
  assert.equal(described.code, "quota_exhausted");
  assert.match(described.message, /usage limit/i);
});

test("OpenRouter retry hints in error metadata are preserved", () => {
  const payload = {
    error: {
      message: "Provider returned error",
      code: 429,
      metadata: { retry_after_seconds: 12 }
    }
  };
  assert.equal(providerErrorFields(payload).retryAfterSeconds, 12);
  const diagnostic = buildProviderFailureDiagnostic({
    url: "https://openrouter.ai/api/v1/chat/completions",
    status: 429,
    payload
  });
  assert.equal(diagnostic.retryAfter, 12);
});

test("classifies transient limits separately from exhausted free quotas", () => {
  const limited = new ProviderError("Too many requests. Please retry later.", 429, "rate_limited");
  limited.retryAfter = 3;
  const quota = new ProviderError(
    "Rate limit reached for free-models-per-day. Add 10 credits to continue.",
    429,
    "rate_limited"
  );
  const overloaded = new ProviderError("Provider overloaded.", 503, "provider_unavailable");

  assert.equal(isQuotaExhaustedError(limited), false);
  assert.equal(isQuotaExhaustedError(quota), true);
  assert.equal(isRetryableProviderError(limited), true);
  assert.equal(isRetryableProviderError(quota), false);
  assert.equal(isRetryableProviderError(overloaded), true);
  assert.equal(retryDelayMs(limited, 0, { baseDelayMs: 500, maxDelayMs: 8000, random: () => 0 }), 3000);
  assert.equal(
    retryDelayMs(limited, 0, { baseDelayMs: 500, maxDelayMs: 8000, maxRetryAfterMs: 1000, random: () => 0 }),
    null,
    "a Retry-After longer than the configured cap must not be retried"
  );
  assert.equal(
    retryDelayMs(limited, 0, { baseDelayMs: 500, maxDelayMs: 8000, maxRetryAfterMs: 0, random: () => 0 }),
    null,
    "a zero Retry-After cap must reject every positive upstream delay"
  );
});

test("retries transient failures with bounded backoff but never retries quota exhaustion", async () => {
  let calls = 0;
  const delays = [];
  const result = await withProviderRetry(
    async () => {
      calls += 1;
      if (calls < 3) throw new ProviderError("Provider overloaded.", 503, "provider_unavailable");
      return "ok";
    },
    {
      maxRetries: 2,
      baseDelayMs: 1,
      maxDelayMs: 4,
      random: () => 0,
      sleep: async (delay) => { delays.push(delay); }
    }
  );

  assert.equal(result, "ok");
  assert.equal(calls, 3);
  assert.equal(delays.length, 2);
  assert.ok(delays.every(delay => delay >= 1 && delay <= 4));

  let quotaCalls = 0;
  await assert.rejects(
    withProviderRetry(
      async () => {
        quotaCalls += 1;
        throw new ProviderError("free-models-per-day quota exhausted", 429, "rate_limited");
      },
      { maxRetries: 3, sleep: async () => {} }
    ),
    /quota exhausted/
  );
  assert.equal(quotaCalls, 1);
});

test("AgentRouter GPT models resolve to /responses and other models keep /chat/completions", () => {
  assert.equal(resolveChatEndpoint("https://agentrouter.org/v1", "gpt-5.6-sol"), "https://agentrouter.org/v1/responses");
  assert.equal(resolveChatEndpoint("https://agentrouter.org/v1/", "gpt-5.6-sol"), "https://agentrouter.org/v1/responses");
  assert.equal(resolveChatEndpoint("https://agentrouter.org/v1/chat/completions", "gpt-5.6-sol"), "https://agentrouter.org/v1/responses");
  assert.equal(resolveChatEndpoint("https://agentrouter.org/v1/responses", "gpt-5.6-sol"), "https://agentrouter.org/v1/responses");
  assert.equal(resolveChatEndpoint("https://agentrouter.org/v1", "deepseek-v4-flash"), "https://agentrouter.org/v1/chat/completions");
  assert.equal(resolveChatEndpoint("https://api.openai.com/v1", "gpt-5.6-sol"), "https://api.openai.com/v1/chat/completions");
});

test("the documented AgentRouter host follows the selected protocol and never doubles /v1", () => {
  // AgentRouter documents OpenAI-compatible chat completions for this host;
  // Responses stays opt-in per configuration instead of being inferred.
  assert.equal(resolveChatEndpoint("https://co.agentrouter.org", "gpt-5.6-sol"), "https://co.agentrouter.org/v1/chat/completions");
  assert.equal(resolveChatEndpoint("https://co.agentrouter.org/v1", "deepseek-v4-flash"), "https://co.agentrouter.org/v1/chat/completions");
  assert.equal(resolveChatEndpoint("https://co.agentrouter.org/v1/v1", "glm-5.3"), "https://co.agentrouter.org/v1/chat/completions");
  assert.equal(
    resolveChatEndpoint("https://co.agentrouter.org", "gpt-5.6-sol", "openai_responses"),
    "https://co.agentrouter.org/v1/responses"
  );
});

test("builds a Responses payload with the exact model ID and stream flag", () => {
  const body = buildChatRequestBody({
    model: "gpt-5.6-sol",
    messages: [
      { role: "system", content: "System guidance." },
      { role: "user", content: "Hello" }
    ],
    temperature: 0.7,
    maxTokens: 128,
    stream: true,
    responses: true
  });
  assert.equal(body.model, "gpt-5.6-sol");
  assert.equal(body.stream, true);
  assert.equal(body.instructions, "System guidance.");
  assert.deepEqual(body.input, [{ role: "user", content: "Hello" }]);
  assert.equal(body.max_output_tokens, 128);
  assert.equal(body.messages, undefined);
  assert.equal(body.max_tokens, undefined);
  assert.equal(body.temperature, undefined);
});

test("keeps the existing chat-completions payload shape", () => {
  const body = buildChatRequestBody({
    model: "gpt-5.6-sol",
    messages: [{ role: "user", content: "Hello" }],
    temperature: 0.4,
    maxTokens: 128,
    stream: false
  });
  assert.equal(body.model, "gpt-5.6-sol");
  assert.equal(body.stream, false);
  assert.deepEqual(body.messages, [{ role: "user", content: "Hello" }]);
  assert.equal(body.temperature, 0.4);
  assert.equal(body.max_tokens, 128);
  assert.equal(body.input, undefined);
  assert.equal(body.max_output_tokens, undefined);
});

test("forwards an explicit reasoning policy only when one is provided", () => {
  const disabled = buildChatRequestBody({
    model: "reasoning-model",
    messages: [{ role: "user", content: "Hello" }],
    stream: false,
    reasoning: { enabled: false }
  });
  assert.deepEqual(disabled.reasoning, { enabled: false });

  const plain = buildChatRequestBody({
    model: "reasoning-model",
    messages: [{ role: "user", content: "Hello" }],
    stream: false
  });
  assert.equal("reasoning" in plain, false);
});

test("sends POST to /v1/chat/completions for streaming and non-streaming requests", async () => {
  const requests = [];
  const { server, port } = await listen(async (req, res) => {
    const body = JSON.parse((await readBody(req)) || "{}");
    requests.push({ method: req.method, url: req.url, body });
    if (body.stream) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end('data: {"choices":[{"delta":{"content":"streamed"}}]}\n\ndata: [DONE]\n\n');
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { content: "complete" }, finish_reason: "stop" }] }));
  });
  try {
    const baseUrl = `http://127.0.0.1:${port}/v1/`;
    const completion = await chatCompletion({
      baseUrl,
      apiKey: "sk-test-provider-key",
      model: "gpt-5.6-sol",
      messages: [{ role: "user", content: "Hello" }]
    });
    const upstream = await startChatCompletionStream({
      baseUrl,
      apiKey: "sk-test-provider-key",
      model: "gpt-5.6-sol",
      messages: [{ role: "user", content: "Hello" }]
    });
    const streamed = await upstream.text();

    assert.equal(completion.content, "complete");
    assert.match(streamed, /streamed/);
    assert.equal(requests.length, 2);
    assert.equal(requests[0].method, "POST");
    assert.equal(requests[1].method, "POST");
    assert.equal(requests[0].url, "/v1/chat/completions");
    assert.equal(requests[1].url, "/v1/chat/completions");
    assert.equal(requests[0].body.model, "gpt-5.6-sol");
    assert.equal(requests[0].body.stream, false);
    assert.equal(requests[1].body.stream, true);
  } finally {
    await close(server);
  }
});

test("internal failure markers are never accepted as an answer", async () => {
  assert.equal(isInternalFailureMarker("NOTEPAD_TEST_STEP_FAILED code=unknown at tool #1"), true);
  assert.equal(isInternalFailureMarker("COMPUTER_USE_STEP_FAILED code=window_not_found"), true);
  assert.equal(isInternalFailureMarker("Hello! How can I help you today?"), false);
  assert.equal(isInternalFailureMarker("The test failed because the window moved. Here is the fix: ..."), false);
  assert.equal(isInternalFailureMarker(""), false);

  const { server, port } = await listen(async (req, res) => {
    await readBody(req);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      choices: [{ message: { content: "NOTEPAD_TEST_STEP_FAILED code=unknown at tool #1" }, finish_reason: "stop" }]
    }));
  });
  try {
    await assert.rejects(
      chatCompletion({
        baseUrl: `http://127.0.0.1:${port}/v1/`,
        apiKey: "sk-test-provider-key",
        model: "fake-model-mini",
        messages: [{ role: "user", content: "hii" }]
      }),
      error => error instanceof ProviderError && error.code === "empty_response"
    );
  } finally {
    await close(server);
  }
});

test("AgentRouter GPT requests are POSTed to /v1/responses for both modes", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    calls.push({ url: String(url), method: options.method, body });
    if (body.stream) {
      const sse = [
        'data: {"type":"response.output_text.delta","delta":"ok"}',
        'data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":3,"output_tokens":1}}}',
        ""
      ].join("\n\n");
      return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    }
    return new Response(JSON.stringify({
      output: [{ content: [{ type: "output_text", text: "ok" }] }],
      status: "completed"
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  try {
    const completion = await chatCompletion({
      baseUrl: "https://agentrouter.org/v1/",
      apiKey: "sk-test-key-123456",
      model: "gpt-5.6-sol",
      messages: [{ role: "user", content: "Hello" }]
    });
    const upstream = await startChatCompletionStream({
      baseUrl: "https://agentrouter.org/",
      apiKey: "sk-test-key-123456",
      model: "gpt-5.6-sol",
      messages: [{ role: "user", content: "Hello" }]
    });
    const streamed = await upstream.text();

    assert.equal(completion.content, "ok");
    assert.equal(completion.finishReason, "stop");
    assert.match(streamed, /response\.output_text\.delta/);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls.map(call => call.url), [
      "https://agentrouter.org/v1/responses",
      "https://agentrouter.org/v1/responses"
    ]);
    assert.ok(calls.every(call => call.method === "POST"));
    assert.equal(calls[0].body.stream, false);
    assert.equal(calls[1].body.stream, true);
    assert.equal(calls[0].body.model, "gpt-5.6-sol");
    assert.equal(calls[1].body.model, "gpt-5.6-sol");
    assert.equal(calls[0].body.input[0].content, "Hello");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Kilo Gateway composes exactly one /v1/chat/completions path", () => {
  const base = "https://ai-gateway.kilo.ai/api/v1";
  const model = "anthropic/claude-sonnet-4.5";
  assert.equal(normalizeBaseUrl(`${base}/`), base);
  assert.equal(normalizeBaseUrl(`${base}/chat/completions`), base);
  assert.equal(resolveChatEndpoint(base, model), `${base}/chat/completions`);
  assert.equal(resolveChatEndpoint(`${base}/`, model), `${base}/chat/completions`);
  assert.equal(resolveChatEndpoint(`${base}/chat/completions`, model), `${base}/chat/completions`);
});

test("Kilo Gateway sends the documented endpoint, bearer key, model, and stream flag", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    calls.push({ url: String(url), method: options.method, headers: options.headers, body });
    if (body.stream) {
      const sse = [
        'data: {"id":"kilo-1","choices":[{"delta":{"content":"Hi from Kilo"}}]}',
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":4}}',
        "data: [DONE]",
        ""
      ].join("\n\n");
      return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    }
    return new Response(JSON.stringify({
      id: "kilo-1",
      choices: [{ message: { role: "assistant", content: "Hi from Kilo" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 5, completion_tokens: 4 }
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  try {
    const baseUrl = "https://ai-gateway.kilo.ai/api/v1";
    const model = "anthropic/claude-sonnet-4.5";
    const messages = [{ role: "user", content: "Say hi from Kilo Gateway" }];
    const completion = await chatCompletion({
      baseUrl,
      apiKey: "sk-kilo-test-key",
      model,
      messages,
      temperature: 0.2,
      maxTokens: 64
    });
    const upstream = await startChatCompletionStream({
      baseUrl: `${baseUrl}/`,
      apiKey: "sk-kilo-test-key",
      model,
      messages
    });
    const streamed = await upstream.text();

    assert.equal(completion.content, "Hi from Kilo");
    assert.match(streamed, /Hi from Kilo/);
    assert.deepEqual(
      calls.map(call => call.url),
      [
        "https://ai-gateway.kilo.ai/api/v1/chat/completions",
        "https://ai-gateway.kilo.ai/api/v1/chat/completions"
      ],
      "never /v1/v1 or /chat/completions/chat/completions"
    );
    assert.ok(calls.every(call => call.method === "POST"));
    assert.equal(calls[0].headers.Authorization, "Bearer sk-kilo-test-key");
    assert.equal(calls[0].headers["Content-Type"], "application/json");
    assert.equal(calls[0].body.model, model);
    assert.equal(calls[0].body.stream, false);
    assert.equal(calls[0].body.temperature, 0.2);
    assert.equal(calls[0].body.max_tokens, 64);
    assert.equal(calls[1].body.model, model);
    assert.equal(calls[1].body.stream, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Kilo Gateway authentication failures surface and never fall back to another provider", async () => {
  const originalFetch = globalThis.fetch;
  const urls = [];
  globalThis.fetch = async url => {
    urls.push(String(url));
    return new Response(JSON.stringify({ error: { message: "Invalid API key", type: "authentication_error" } }), {
      status: 401,
      headers: { "Content-Type": "application/json" }
    });
  };
  try {
    await assert.rejects(
      () => chatCompletion({
        baseUrl: "https://ai-gateway.kilo.ai/api/v1",
        apiKey: "sk-kilo-invalid",
        model: "anthropic/claude-sonnet-4.5",
        messages: [{ role: "user", content: "Hello" }]
      }),
      error => error instanceof ProviderError && error.status === 401
    );
    assert.deepEqual(
      urls,
      ["https://ai-gateway.kilo.ai/api/v1/chat/completions"],
      "one attempt against Kilo only"
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("OpenCode Zen resolves each documented model family to its endpoint", () => {
  const baseUrl = "https://opencode.ai/inference/openai/v1";
  assert.equal(resolveChatEndpoint(baseUrl, "deepseek-v4.1-flash"), "https://opencode.ai/inference/openai/v1/chat/completions");
  assert.equal(resolveChatEndpoint(baseUrl, "kimi-k3"), "https://opencode.ai/inference/openai/v1/chat/completions");
  assert.equal(resolveChatEndpoint(baseUrl, "qwen3.8-max"), "https://opencode.ai/inference/openai/v1/chat/completions");
  assert.equal(resolveChatEndpoint(baseUrl, "gpt-6-sol"), "https://opencode.ai/inference/openai/v1/responses");
  assert.equal(resolveChatEndpoint(baseUrl, "grok-4.7"), "https://opencode.ai/inference/openai/v1/responses");
  assert.equal(resolveChatEndpoint(baseUrl, "muse-spark-1.3"), "https://opencode.ai/inference/openai/v1/responses");
  assert.equal(resolveChatEndpoint(baseUrl, "claude-sonnet-4-6"), "https://opencode.ai/inference/anthropic/v1/messages");
  assert.equal(resolveChatEndpoint(baseUrl, "qwen3.8-flash"), "https://opencode.ai/inference/anthropic/v1/messages");
  assert.throws(
    () => resolveChatEndpoint(baseUrl, "gemini-3.1-pro"),
    error => error instanceof ProviderError && error.code === "unsupported_protocol"
  );
  assert.equal(isOpenCodeZenBase(baseUrl), true);
  assert.equal(isOpenCodeZenBase("https://opencode.ai/inference/v1"), true);
  assert.equal(isOpenCodeZenBase("https://opencode.ai/inference/custom/conn_123"), false);
});

test("OpenCode Zen discovers models from the Zen catalog with Bearer auth", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), headers: options.headers });
    return new Response(JSON.stringify({
      object: "list",
      data: [{ id: "deepseek-v4.1-flash" }, { id: "deepseek-v4.1-flash-free" }, { id: "claude-sonnet-4-6" }]
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  try {
    const models = await listProviderModels({
      baseUrl: "https://opencode.ai/inference/openai/v1",
      apiKey: "oc_sk_test_123456",
      providerType: "openai_compatible"
    });
    assert.deepEqual(models.map(entry => entry.id), ["deepseek-v4.1-flash", "deepseek-v4.1-flash-free", "claude-sonnet-4-6"]);
    assert.equal(models[0].free, false);
    assert.equal(models[1].free, true);
    assert.equal(models[1].restrictedProvider, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://opencode.ai/zen/v1/models");
    assert.equal(calls[0].headers.Authorization, "Bearer oc_sk_test_123456");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("OpenCode Zen free models are rejected before any upstream request", async () => {
  const originalFetch = globalThis.fetch;
  let called = false;
  globalThis.fetch = async () => {
    called = true;
    return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
  };
  try {
    assert.equal(isOpenCodeZenFreeModel("deepseek-v4.1-flash-free"), true);
    assert.equal(isOpenCodeZenFreeModel("deepseek-v4.1-flash"), false);
    const baseUrl = "https://opencode.ai/inference/openai/v1";
    const apiKey = "oc_sk_test_123456";
    const messages = [{ role: "user", content: "Hello" }];

    for (const action of [
      () => chatCompletion({ baseUrl, apiKey, model: "deepseek-v4.1-flash-free", messages }),
      () => startChatCompletionStream({ baseUrl, apiKey, model: "deepseek-v4.1-flash-free", messages }),
      () => testProviderModel({ baseUrl, apiKey, model: "deepseek-v4.1-flash-free" })
    ]) {
      await assert.rejects(
        action,
        error => error instanceof ProviderError
          && error.code === "free_tier_client_only"
          && error.status === 403
          && /official OpenCode client/.test(error.message)
      );
    }
    assert.equal(called, false, "restricted models must never reach the provider");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("provider error details never echo a raw HTML error page", () => {
  const error = describeProviderError(503, "<!DOCTYPE html><html><body><h1>Bad gateway</h1><script>alert(1)</script></body></html>");
  assert.equal(error.code, "provider_unavailable");
  assert.equal(error.status, 503);
  assert.match(error.message, /HTML error page/);
  assert.doesNotMatch(error.message, /<html|<!DOCTYPE|script/i);
});

test("OpenCode Zen connection checks validate the key without inference", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (_url, options) => {
    calls.push({ method: options.method });
    return new Response(JSON.stringify({ error: { message: "Invalid API key" } }), {
      status: 401,
      headers: { "Content-Type": "application/json" }
    });
  };
  try {
    await assert.rejects(
      () => testProviderConnection({
        baseUrl: "https://opencode.ai/inference/openai/v1",
        apiKey: "oc_sk_bad_key",
        providerType: "openai_compatible"
      }),
      error => error instanceof ProviderError && error.code === "invalid_api_key"
    );
    assert.deepEqual(calls, [{ method: "GET" }]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("OpenCode Zen chat routes OpenAI, Responses, and Anthropic models with Bearer auth", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    calls.push({ url: String(url), headers: options.headers, body });
    if (String(url).endsWith("/messages")) {
      return new Response(JSON.stringify({
        content: [{ type: "text", text: "claude ok" }],
        stop_reason: "end_turn"
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (String(url).endsWith("/responses")) {
      return new Response(JSON.stringify({
        output: [{ content: [{ type: "output_text", text: "gpt ok" }] }],
        status: "completed"
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({
      choices: [{ message: { content: "chat ok" }, finish_reason: "stop" }]
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  try {
    const baseUrl = "https://opencode.ai/inference/openai/v1";
    const apiKey = "oc_sk_test_123456";
    const messages = [{ role: "user", content: "Hello" }];
    const chat = await chatCompletion({ baseUrl, apiKey, model: "deepseek-v4.1-flash", messages });
    const responses = await chatCompletion({ baseUrl, apiKey, model: "gpt-6-sol", messages });
    const anthropic = await chatCompletion({ baseUrl, apiKey, model: "claude-sonnet-4-6", messages });

    assert.equal(chat.content, "chat ok");
    assert.equal(responses.content, "gpt ok");
    assert.equal(anthropic.content, "claude ok");
    assert.deepEqual(calls.map(call => call.url), [
      "https://opencode.ai/inference/openai/v1/chat/completions",
      "https://opencode.ai/inference/openai/v1/responses",
      "https://opencode.ai/inference/anthropic/v1/messages"
    ]);
    assert.ok(calls.every(call => call.headers.Authorization === `Bearer ${apiKey}`));
    assert.equal(calls[2].headers["x-api-key"], undefined);
    assert.deepEqual(calls[1].body.input, [{ role: "user", content: "Hello" }]);
    assert.equal(calls[2].body.max_tokens, 4096);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("OpenCode Zen streams Anthropic models through the Messages endpoint", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), headers: options.headers, body: JSON.parse(options.body) });
    const sse = [
      'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Hello"}}',
      'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}',
      ""
    ].join("\n\n");
    return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
  };
  try {
    const upstream = await startChatCompletionStream({
      baseUrl: "https://opencode.ai/inference/openai/v1",
      apiKey: "oc_sk_test_123456",
      model: "claude-sonnet-4-6",
      messages: [{ role: "user", content: "Hello" }]
    });
    assert.equal(await upstream.text(), 'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Hello"}}\n\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n');
    assert.equal(calls[0].url, "https://opencode.ai/inference/anthropic/v1/messages");
    assert.equal(calls[0].headers.Authorization, "Bearer oc_sk_test_123456");
    assert.equal(calls[0].body.stream, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("OpenCode Zen rejects native-only model families before sending a request", async () => {
  const originalFetch = globalThis.fetch;
  let called = false;
  globalThis.fetch = async () => {
    called = true;
    return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
  };
  try {
    await assert.rejects(
      () => chatCompletion({
        baseUrl: "https://opencode.ai/inference/openai/v1",
        apiKey: "oc_sk_test_123456",
        model: "gemini-3.1-pro",
        messages: [{ role: "user", content: "Hello" }]
      }),
      error => error instanceof ProviderError
        && error.code === "unsupported_protocol"
        && /native API/.test(error.message)
    );
    assert.equal(called, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("classifies provider 429s by structured quota, token, concurrency, and shared-pool signals", () => {
  assert.equal(
    classifyProviderFailure({
      status: 429,
      payload: {
        error: {
          message: "Provider returned error",
          code: 429,
          metadata: {
            provider_name: "Google AI Studio",
            provider_error_code: "429",
            limit_source: "upstream_provider_shared_pool",
            raw: "google/gemma-4-26b-a4b-it:free is temporarily rate-limited upstream. Please retry shortly."
          }
        }
      }
    }).category,
    "rate_limit_requests"
  );
  assert.equal(
    classifyProviderFailure({
      status: 429,
      payload: { error: { message: "Rate limit reached for tokens per minute (TPM)." } }
    }).category,
    "rate_limit_tokens"
  );
  assert.equal(
    classifyProviderFailure({
      status: 429,
      payload: { error: { message: "Too many concurrent requests for this model." } }
    }).category,
    "concurrency_limit"
  );
  assert.equal(
    classifyProviderFailure({
      status: 429,
      payload: { error: { message: "You exceeded your current quota. Check billing." } }
    }).category,
    "quota_exhausted"
  );
});

test("a busy 409 is a wait, and a 409 without a busy signal stays permanent", () => {
  const busy = classifyProviderFailure({
    status: 409,
    payload: {
      error: {
        type: "invalid_request_error",
        message: "Session is currently processing a turn. Cancel the current turn or wait for completion."
      }
    }
  });
  assert.equal(busy.category, "session_busy");
  assert.equal(busy.classification, "transient");
  assert.equal(busy.retryable, true);

  const conflict = classifyProviderFailure({
    status: 409,
    payload: { error: { message: "The session is in a conflicting state." } }
  });
  assert.equal(conflict.classification, "permanent");
  assert.equal(conflict.retryable, false);

  const described = describeProviderError(409, { error: { message: "Session is currently processing a turn." } });
  assert.equal(described.code, "session_busy");
  assert.equal(isRetryableProviderError(described), true);
});

test("HTTP 400 context-window failures are classified as context limits, not credentials", () => {
  const classified = classifyProviderFailure({
    status: 400,
    payload: {
      error: {
        code: "context_length_exceeded",
        message: "This model's maximum context length is 8192 tokens. However, your messages resulted in 12000 tokens."
      }
    }
  });
  assert.equal(classified.category, "context_limit");

  const withoutMessage = describeProviderError(400, { error: { code: "context_length_exceeded" } });
  assert.equal(withoutMessage.code, "context_limit");
  assert.equal(withoutMessage.status, 400);
  assert.doesNotMatch(withoutMessage.message, /api key/i);

  const generic = describeProviderError(400, {});
  assert.equal(generic.code, "bad_request");
  assert.doesNotMatch(generic.message, /api key/i);
  assert.match(generic.message, /Check the model ID and API base URL/);
});

test("context-window evidence wins even when the provider wraps it in 401 or 403", () => {
  const forbidden = {
    error: {
      message:
        "This model's maximum context length is 131072 tokens. However, your messages resulted in 160000 tokens.",
      code: "context_length_exceeded"
    }
  };
  assert.equal(classifyProviderFailure({ status: 403, payload: forbidden }).category, "context_limit");
  const described = describeProviderError(403, forbidden);
  assert.equal(described.code, "context_limit");
  assert.equal(described.status, 403);
  assert.doesNotMatch(described.message, /denied access|api key|permission/i);
  assert.match(described.message, /Continue in a new chat/);

  const nested = {
    error: {
      error: {
        message: "input length exceeds the context length",
        code: "prompt_too_long"
      }
    }
  };
  assert.equal(classifyProviderFailure({ status: 401, payload: nested }).category, "context_limit");
  assert.equal(describeProviderError(401, nested).code, "context_limit");

  const diagnosticOnly = {
    error: {
      message: "The provider rejected the request.",
      metadata: { provider_error_code: "context_length_exceeded" }
    }
  };
  assert.equal(classifyProviderFailure({ status: 403, payload: diagnosticOnly }).category, "context_limit");
});

test("genuine credential and permission failures are never context limits", () => {
  const denied = { error: { message: "Access denied for this model." } };
  assert.equal(classifyProviderFailure({ status: 403, payload: denied }).category, "forbidden");
  const described = describeProviderError(403, denied);
  assert.equal(described.code, "forbidden");
  assert.match(described.message, /denied access/i);

  const invalidKey = { error: { message: "Invalid API key provided." } };
  assert.equal(classifyProviderFailure({ status: 401, payload: invalidKey }).category, "invalid_credentials");
  const keyError = describeProviderError(401, invalidKey);
  assert.equal(keyError.code, "invalid_api_key");
  assert.doesNotMatch(keyError.message, /Continue in a new chat/);
});

test("provider failure diagnostics expose safe classification and upstream metadata", () => {
  const diagnostic = buildProviderFailureDiagnostic({
    url: "https://openrouter.ai/api/v1/chat/completions?key=sk-query-secret",
    status: 429,
    payload: {
      error: {
        message: "Rate limit reached for free-models-per-day.",
        code: 429,
        metadata: {
          provider_name: "Google AI Studio",
          provider_error_code: "429",
          limit_source: "upstream_provider_shared_pool",
          raw: "Rate limited; Authorization Bearer abc.def.secret"
        }
      }
    },
    headers: {
      "cf-ray": "abc123",
      "x-request-id": "upstream-request-9",
      "x-ratelimit-remaining-requests": "0",
      "set-cookie": "session=secret"
    },
    retryAfter: 8,
    retryAfterRaw: "8",
    context: { requestId: "req-test-429", attempt: 2, model: "google/gemma-4-26b-a4b-it:free" }
  });

  assert.equal(diagnostic.event, "provider_upstream_failure");
  assert.equal(diagnostic.requestId, "req-test-429");
  assert.equal(diagnostic.attempt, 2);
  assert.equal(diagnostic.providerHost, "openrouter.ai");
  assert.equal(diagnostic.endpoint, "/api/v1/chat/completions");
  assert.equal(diagnostic.model, "google/gemma-4-26b-a4b-it:free");
  assert.equal(diagnostic.providerName, "Google AI Studio");
  assert.equal(diagnostic.providerErrorCode, "429");
  assert.equal(diagnostic.limitSource, "upstream_provider_shared_pool");
  assert.match(diagnostic.providerDetail, /Rate limited/);
  assert.match(diagnostic.providerDetail, /Bearer \[redacted\]/);
  assert.equal(diagnostic.category, "quota_exhausted");
  assert.equal(diagnostic.classification, "permanent");
  assert.equal(diagnostic.retryable, false);
  assert.equal(diagnostic.retryAfter, 8);
  assert.equal(diagnostic.responseHeaders["x-request-id"], "upstream-request-9");
  assert.equal(diagnostic.responseHeaders["x-ratelimit-remaining-requests"], "0");
  assert.ok(!JSON.stringify(diagnostic).includes("?key="));
  assert.ok(!JSON.stringify(diagnostic).includes("sk-query-secret"));
  assert.ok(!JSON.stringify(diagnostic).includes("abc.def.secret"));
  assert.ok(!JSON.stringify(diagnostic).includes("set-cookie"));
});

test("provider failure diagnostics include only safe request context and a truncated body", () => {
  const payload = `Gateway challenge ${"x".repeat(2200)} sk-live-secret-123456 oc_sk_opencode-secret-123456 Bearer abc.def.secret`;
  const log = buildProviderFailureLog({
    url: "https://agentrouter.org/v1/responses?key=sk-query-secret-123456",
    method: "POST",
    status: 405,
    contentType: "text/html; charset=utf-8",
    payload
  });
  assert.match(log, /^Provider request failed: POST https:\/\/agentrouter\.org\/v1\/responses -> HTTP 405; content-type=text\/html; charset=utf-8; body=/);
  assert.ok(!log.includes("?key="), "query strings must not be logged");
  assert.ok(!log.includes("sk-live-secret-123456"));
  assert.ok(!log.includes("sk-query-secret-123456"));
  assert.ok(!log.includes("oc_sk_opencode-secret-123456"));
  assert.ok(!log.includes("abc.def.secret"));
  const loggedBody = log.slice(log.indexOf("body=") + 5);
  assert.ok(loggedBody.length <= 2000, "upstream bodies must be truncated to 2000 characters");
});

test("provider failure diagnostics serialize JSON and redact credential fields", () => {
  const log = buildProviderFailureLog({
    url: "https://agentrouter.org/v1/chat/completions",
    status: 401,
    contentType: "application/json; charset=utf-8",
    payload: { error: { message: "denied" }, apiKey: "secret-value", token: "another-secret" }
  });
  assert.match(log, /body=\{"error":\{"message":"denied"\},"apiKey":"\[redacted\]","token":"\[redacted\]"\}/);
  assert.ok(!log.includes("secret-value"));
  assert.ok(!log.includes("another-secret"));
});

test("propagates HTTP 405 with safe diagnostics for both request modes", async () => {
  const requests = [];
  const { server, port } = await listen(async (req, res) => {
    requests.push({ method: req.method, url: req.url });
    await readBody(req);
    res.writeHead(405, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      error: {
        message: "GPT models must use /v1/responses. Key sk-test-secret-123456 was rejected. Authorization Bearer abc.def.secret"
      }
    }));
  });
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = message => warnings.push(String(message));
  try {
    const baseUrl = `http://127.0.0.1:${port}/v1`;
    const run = () => chatCompletion({
      baseUrl,
      apiKey: "sk-test-secret-123456",
      model: "gpt-5.6-sol",
      messages: [{ role: "user", content: "Hello" }],
      requestId: "req-test-405",
      attempt: 1
    });
    const runStream = () => startChatCompletionStream({
      baseUrl,
      apiKey: "sk-test-secret-123456",
      model: "gpt-5.6-sol",
      messages: [{ role: "user", content: "Hello" }],
      requestId: "req-test-405",
      attempt: 2
    });

    for (const request of [run, runStream]) {
      await assert.rejects(request, error => {
        assert.ok(error instanceof ProviderError);
        assert.equal(error.status, 405);
        assert.equal(error.code, "method_not_allowed");
        assert.match(error.message, /HTTP 405/);
        assert.match(error.message, /GPT models must use \/v1\/responses/);
        assert.ok(!error.message.includes("sk-test-secret-123456"));
        assert.ok(!error.message.includes("abc.def.secret"));
        return true;
      });
    }
    assert.equal(requests.length, 2);
    assert.ok(requests.every(request => request.method === "POST"));
    assert.equal(warnings.length, 2);
    const diagnostics = warnings.map(warning => JSON.parse(warning));
    for (const [index, diagnostic] of diagnostics.entries()) {
      assert.equal(diagnostic.event, "provider_upstream_failure");
      assert.equal(diagnostic.requestId, "req-test-405");
      assert.equal(diagnostic.attempt, index + 1);
      assert.equal(diagnostic.providerHost, "127.0.0.1");
      assert.equal(diagnostic.endpoint, "/v1/chat/completions");
      assert.equal(diagnostic.model, "gpt-5.6-sol");
      assert.equal(diagnostic.httpStatus, 405);
      assert.equal(diagnostic.category, "unknown");
      assert.equal(diagnostic.classification, "permanent");
      assert.match(diagnostic.providerMessage, /GPT models must use \/v1\/responses/);
      assert.match(diagnostic.providerMessage, /Bearer \[redacted\]/);
      assert.ok(!JSON.stringify(diagnostic).includes("sk-test-secret-123456"));
      assert.ok(!JSON.stringify(diagnostic).includes("abc.def.secret"));
    }
  } finally {
    console.warn = originalWarn;
    await close(server);
  }
});

test("parses streaming deltas from both API shapes", () => {
  assert.equal(extractStreamText({ choices: [{ delta: { content: "chat" } }] }), "chat");
  assert.equal(extractStreamText({ type: "response.output_text.delta", delta: "responses" }), "responses");
  assert.equal(extractStreamText({ type: "response.completed", response: { status: "completed" } }), "");
});

test("extracts non-streaming text from both API shapes", () => {
  assert.equal(extractResponseText({ output_text: "direct" }), "direct");
  assert.equal(extractResponseText({
    output: [{ content: [{ type: "output_text", text: "a" }, { type: "output_text", text: "b" }] }]
  }), "ab");
  assert.equal(extractResponseText({ choices: [{ message: { content: "chat" } }] }), "chat");
});

test("Google Gemini base URLs normalize to the OpenAI-compatible surface", () => {
  assert.equal(isGoogleGeminiBase("https://generativelanguage.googleapis.com/v1beta/openai"), true);
  assert.equal(isGoogleGeminiBase("https://generativelanguage.googleapis.com"), true);
  assert.equal(isGoogleGeminiBase("https://opencode.ai/inference/google/v1beta/models/gemini-3.8-flash"), false);
  assert.equal(
    normalizeBaseUrl("https://generativelanguage.googleapis.com"),
    "https://generativelanguage.googleapis.com/v1beta/openai"
  );
  assert.equal(
    normalizeBaseUrl("https://generativelanguage.googleapis.com/v1beta"),
    "https://generativelanguage.googleapis.com/v1beta/openai"
  );
  assert.equal(
    normalizeBaseUrl("https://generativelanguage.googleapis.com/v1beta/openai/"),
    "https://generativelanguage.googleapis.com/v1beta/openai"
  );
});

test("Google Gemini model discovery uses the native catalogue and x-goog-api-key", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), headers: options.headers });
    return new Response(JSON.stringify({
      models: [
        {
          name: "models/gemini-3.8-flash",
          supportedGenerationMethods: ["generateContent", "streamGenerateContent"],
          inputModalities: ["TEXT", "IMAGE"],
          inputTokenLimit: 1048576,
          outputTokenLimit: 65536
        },
        { name: "models/gemini-3.5-flash-lite", supportedGenerationMethods: ["generateContent"] },
        { name: "models/gemini-embedding-2", supportedGenerationMethods: ["embedContent"] },
        { name: "models/imagen-4", supportedGenerationMethods: ["generateContent"] },
        { name: "models/gemini-3.8-flash-preview-tts", supportedGenerationMethods: ["generateContent"] }
      ]
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  try {
    const models = await listProviderModels({
      baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
      apiKey: "AIza-test-key",
      providerType: "openai_compatible"
    });
    assert.deepEqual(models.map(entry => entry.id), ["gemini-3.8-flash", "gemini-3.5-flash-lite"]);
    assert.equal(models[0].vision, true);
    assert.equal(models[0].capabilities.contextLength, 1048576);
    assert.equal(models[0].capabilities.maxOutputTokens, 65536);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000");
    assert.equal(calls[0].headers["x-goog-api-key"], "AIza-test-key");
    assert.equal(calls[0].headers.Authorization, undefined);
    assert.doesNotMatch(calls[0].url, /key=/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Google Gemini chat posts OpenAI-shaped requests and streams deltas", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), headers: options.headers, body: JSON.parse(options.body) });
    if (calls.length === 1) {
      return new Response(JSON.stringify({
        id: "chatcmpl-1",
        choices: [{ message: { role: "assistant", content: "Hello from Gemini" }, finish_reason: "stop" }]
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response([
      'data: {"choices":[{"delta":{"content":"Hel"}}]}',
      'data: {"choices":[{"delta":{"content":"lo"}}]}',
      'data: [DONE]',
      ""
    ].join("\n\n"), { status: 200, headers: { "Content-Type": "text/event-stream" } });
  };
  try {
    const baseUrl = "https://generativelanguage.googleapis.com/v1beta/openai";
    const messages = [{ role: "user", content: "Hi" }];
    const answer = await chatCompletion({ baseUrl, apiKey: "AIza-test-key", model: "gemini-3.8-flash", messages });
    assert.equal(answer.content, "Hello from Gemini");
    const response = await startChatCompletionStream({ baseUrl, apiKey: "AIza-test-key", model: "gemini-3.8-flash", messages });
    const text = await response.text();
    assert.match(text, /"Hel"/);
    assert.equal(calls[0].url, "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions");
    assert.equal(calls[0].headers.Authorization, "Bearer AIza-test-key");
    assert.equal(calls[0].body.model, "gemini-3.8-flash");
    assert.equal(calls[0].body.stream, false);
    assert.equal(calls[1].body.stream, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Google Gemini invalid keys and free-tier quota errors stay actionable", async () => {
  const originalFetch = globalThis.fetch;
  let status = 400;
  let payload = { error: { status: "INVALID_ARGUMENT", message: "API key not valid. Please pass a valid API key." } };
  globalThis.fetch = async () => new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" }
  });
  try {
    await assert.rejects(
      () => testProviderConnection({
        baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
        apiKey: "AIza-bad-key",
        providerType: "openai_compatible"
      }),
      error => error instanceof ProviderError && error.code === "invalid_api_key" && error.status === 401
    );
    status = 429;
    payload = { error: { status: "RESOURCE_EXHAUSTED", message: "Quota exceeded for quota metric 'Generate requests per day per project per model-free-tier'." } };
    await assert.rejects(
      () => chatCompletion({
        baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
        apiKey: "AIza-test-key",
        model: "gemini-3.8-flash",
        messages: [{ role: "user", content: "Hi" }]
      }),
      error => error instanceof ProviderError
        && error.code === "free_quota_exhausted"
        && error.status === 429
        && /midnight Pacific/.test(error.message)
        && /per Google Cloud project/.test(error.message)
    );
    status = 403;
    payload = { error: { status: "PERMISSION_DENIED", message: "User location is not supported for the API use." } };
    await assert.rejects(
      () => chatCompletion({
        baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
        apiKey: "AIza-test-key",
        model: "gemini-3.8-flash",
        messages: [{ role: "user", content: "Hi" }]
      }),
      error => error instanceof ProviderError
        && error.code === "region_restricted"
        && error.status === 403
        && /EEA, Switzerland, or the UK/.test(error.message)
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("OpenRouter reasoning increments are read once, never twice", () => {
  const bothFields = {
    choices: [{ delta: { content: "", reasoning: "We", reasoning_details: [{ type: "reasoning.text", text: "We", format: "unknown", index: 0 }] } }]
  };
  assert.equal(extractStreamReasoning(bothFields), "We");
  assert.equal(extractStreamText(bothFields), "");
  assert.equal(
    extractStreamReasoning({ choices: [{ delta: { reasoning_details: [
      { type: "reasoning.text", text: "Alpha " },
      { type: "reasoning.text", text: "beta" }
    ] } }] }),
    "Alpha beta"
  );
  assert.equal(extractStreamReasoning({ choices: [{ delta: { reasoning: "only field" } }] }), "only field");
  assert.equal(extractStreamReasoning({ choices: [{ delta: { reasoning: "encrypted", reasoning_details: [{ type: "reasoning.encrypted", data: "blob" }] } }] }), "encrypted");
  assert.equal(extractStreamReasoning({ type: "content_block_delta", delta: { type: "thinking", thinking: "Hmm " } }), "Hmm ");
  assert.equal(extractStreamReasoning({ choices: [{ delta: { content: "answer" } }] }), "");
  assert.equal(extractStreamReasoning({ choices: [] }), "");
});

test("OpenRouter stream requests opt into the final usage chunk", () => {
  const withUsage = buildChatRequestBody({ model: "recursive/flint-v1.0:free", messages: [{ role: "user", content: "Hi" }], stream: true, streamUsage: true });
  assert.deepEqual(withUsage.usage, { include: true });
  const plain = buildChatRequestBody({ model: "m", messages: [{ role: "user", content: "Hi" }], stream: true });
  assert.equal("usage" in plain, false);
  const nonStream = buildChatRequestBody({ model: "m", messages: [{ role: "user", content: "Hi" }], stream: false, streamUsage: true });
  assert.equal("usage" in nonStream, false);
  assert.equal(isOpenRouterBase("https://openrouter.ai/api/v1"), true);
  assert.equal(isOpenRouterBase("https://openrouter.ai"), true);
  assert.equal(isOpenRouterBase("https://api.example.com/v1"), false);
  assert.equal(isOpenRouterBase("not a url"), false);
});

test("the stream request body carries usage for OpenRouter and nothing for other hosts", async () => {
  const originalFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, init) => {
    sent.push({ url: String(url), body: JSON.parse(init.body) });
    return new Response("data: [DONE]\n\n", { status: 200, headers: { "Content-Type": "text/event-stream" } });
  };
  try {
    await startChatCompletionStream({
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey: "sk-or-test",
      model: "recursive/flint-v1.0:free",
      messages: [{ role: "user", content: "Hi" }]
    });
    await startChatCompletionStream({
      baseUrl: "https://api.example.com/v1",
      apiKey: "sk-test",
      model: "some-model",
      messages: [{ role: "user", content: "Hi" }]
    });
    assert.equal(sent.length, 2);
    assert.deepEqual(sent[0].body.usage, { include: true });
    assert.equal("usage" in sent[1].body, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a non-stream answer spent entirely on reasoning reports the output limit", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    choices: [{ index: 0, message: { role: "assistant", content: "", reasoning: "a very long thought", reasoning_details: [] }, finish_reason: "length" }],
    usage: { prompt_tokens: 9, completion_tokens: 64, total_tokens: 73, completion_tokens_details: { reasoning_tokens: 64 } }
  }), { status: 200, headers: { "Content-Type": "application/json" } });
  try {
    await assert.rejects(
      () => chatCompletion({
        baseUrl: "https://openrouter.ai/api/v1",
        apiKey: "sk-or-test",
        model: "recursive/flint-v1.0:free",
        messages: [{ role: "user", content: "Hi" }],
        maxTokens: 64
      }),
      error => error instanceof ProviderError
        && error.code === "output_limit"
        && /output budget on reasoning/.test(error.message)
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("AgentRouter's client gate maps to the documented host, not to the API key", async () => {
  const { server, port } = await listen(async (req, res) => {
    await readBody(req);
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      error: { message: "unauthorized client detected, contact support for assistance" },
      message: "UNAUTHENTICATED",
      success: false,
      type: "unauthorized_client_error"
    }));
  });
  try {
    await assert.rejects(
      () => chatCompletion({
        baseUrl: `http://127.0.0.1:${port}`,
        apiKey: "sk-ar-secret-123456",
        model: "gpt-5.6-sol",
        messages: [{ role: "user", content: "Hello" }]
      }),
      error => {
        assert.equal(error.code, "unauthorized_client");
        assert.match(error.message, /https:\/\/co\.agentrouter\.org\/v1/);
        assert.match(error.message, /coding CLIs/);
        assert.ok(!error.message.includes("sk-ar-secret-123456"), "the key must never be echoed back");
        return true;
      }
    );
  } finally {
    await close(server);
  }
});

test("Responses history types assistant content parts as output_text", () => {
  const body = buildChatRequestBody({
    model: "gpt-5.6-sol",
    responses: true,
    messages: [
      { role: "user", content: "What is in this image?", images: [{ url: "https://example.com/user.png" }] },
      { role: "assistant", content: "A chart.", images: [{ url: "https://example.com/assistant.png" }] }
    ]
  });
  assert.deepEqual(body.input[0].content, [
    { type: "input_text", text: "What is in this image?" },
    { type: "input_image", image_url: "https://example.com/user.png" }
  ]);
  assert.deepEqual(body.input[1].content, [
    { type: "output_text", text: "A chart." },
    { type: "input_image", image_url: "https://example.com/assistant.png" }
  ]);
});

test("a caller stop is reported as cancelled, never as a retryable timeout", async () => {
  const { server, port } = await listen((_req, _res) => {
    /* hold the request open until the caller aborts */
  });
  try {
    const controller = new AbortController();
    const run = chatCompletion(
      {
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: "sk-test",
        model: "test-model",
        messages: [{ role: "user", content: "hello" }]
      },
      controller.signal
    );
    const timer = setTimeout(() => controller.abort(), 25);
    try {
      await assert.rejects(
        run,
        error => error instanceof ProviderError &&
          error.code === "cancelled" &&
          isRetryableProviderError(error) === false
      );
    } finally {
      clearTimeout(timer);
    }
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test("a retry loop stops immediately when the caller aborts", async () => {
  const controller = new AbortController();
  let operationCalls = 0;
  await assert.rejects(
    withProviderRetry(
      async () => {
        operationCalls += 1;
        throw new ProviderError("Provider overloaded.", 503, "provider_unavailable");
      },
      {
        maxRetries: 3,
        baseDelayMs: 1,
        maxDelayMs: 2,
        random: () => 0,
        signal: controller.signal,
        sleep: async (_delay, signal) => {
          controller.abort();
          if (signal?.aborted) throw new ProviderError("Request cancelled.", null, "cancelled");
        }
      }
    ),
    error => error.code === "cancelled"
  );
  assert.equal(operationCalls, 1, "an aborted retry loop must not call the provider again");
});

test("Cloudflare Workers AI runs chat through the account-scoped run endpoint", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), options });
    return new Response(JSON.stringify({ success: true, result: { response: "hello from workers ai" } }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  };
  try {
    const completion = await chatCompletion({
      baseUrl: "https://api.cloudflare.com/client/v4/accounts/acct-12345678",
      apiKey: "cf-token-test",
      providerType: "cloudflare_workers_ai",
      model: "@cf/meta/llama-3.1-8b-instruct",
      messages: [{ role: "system", content: "Be brief." }, { role: "user", content: "Say hello" }]
    });
    assert.equal(completion.content, "hello from workers ai");
    assert.equal(calls.length, 1);
    assert.equal(
      calls[0].url,
      "https://api.cloudflare.com/client/v4/accounts/acct-12345678/ai/run/@cf/meta/llama-3.1-8b-instruct"
    );
    assert.equal(calls[0].options.headers.Authorization, "Bearer cf-token-test");
    const body = JSON.parse(calls[0].options.body);
    assert.deepEqual(body.messages, [{ role: "system", content: "Be brief." }, { role: "user", content: "Say hello" }]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Cloudflare falls back to a flattened prompt when messages are rejected", async () => {
  const originalFetch = globalThis.fetch;
  const bodies = [];
  globalThis.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    bodies.push(body);
    if (body.messages) {
      return new Response(JSON.stringify({ success: false, errors: [{ message: "bad request" }] }), { status: 400, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({ success: true, result: { response: "prompt ok" } }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  try {
    const completion = await chatCompletion({
      baseUrl: "https://api.cloudflare.com/client/v4/accounts/acct-12345678",
      apiKey: "cf-token-test",
      providerType: "cloudflare_workers_ai",
      model: "@cf/meta/llama-3.1-8b-instruct",
      messages: [{ role: "user", content: "Hi" }]
    });
    assert.equal(completion.content, "prompt ok");
    assert.equal(bodies.length, 2);
    assert.match(bodies[1].prompt, /USER: Hi/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Cloudflare model discovery reads the account search endpoint", async () => {
  const originalFetch = globalThis.fetch;
  const urls = [];
  globalThis.fetch = async url => {
    urls.push(String(url));
    return new Response(JSON.stringify({
      success: true,
      result: [
        { name: "@cf/meta/llama-3.1-8b-instruct", task: { name: "Text Generation" } },
        { name: "@cf/black-forest-labs/flux-1-schnell", task: { name: "Text to Image" } },
        { name: "@cf/some/embedding", task: { name: "Text Embedding" } }
      ]
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  try {
    const models = await listProviderModels({
      baseUrl: "https://api.cloudflare.com/client/v4/accounts/acct-12345678",
      apiKey: "cf-token-test",
      providerType: "cloudflare_workers_ai"
    });
    assert.match(urls[0], /\/accounts\/acct-12345678\/ai\/models\/search/);
    // Chat and image models stay listed (generation routing needs the flux
    // model); unrelated tasks such as embeddings are filtered out.
    assert.deepEqual(models.map(model => model.id), ["@cf/meta/llama-3.1-8b-instruct", "@cf/black-forest-labs/flux-1-schnell"]);
    // Capabilities come from the provider's task classification, never the name.
    assert.equal(models[0].capabilities.text, true);
    assert.notEqual(models[0].capabilities.imageGeneration, true);
    assert.equal(models[1].capabilities.imageGeneration, true);
    assert.equal(models[1].task, "Text to Image");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Pollinations discovery merges the OpenAI catalog with image models", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    const href = String(url);
    if (href.includes("/image/models")) {
      return new Response(JSON.stringify([{ name: "black-forest-labs/flux.1-schnell" }, { name: "openai/gpt-5.4-nano" }]), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    }
    return new Response(JSON.stringify({ object: "list", data: [{ id: "openai/gpt-5.4-nano" }, { id: "meta/muse-ember" }] }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  };
  try {
    const models = await listProviderModels({
      baseUrl: "https://gen.pollinations.ai/v1",
      apiKey: "sk-test",
      providerType: "pollinations"
    });
    const ids = models.map(model => model.id);
    assert.ok(ids.includes("openai/gpt-5.4-nano"));
    assert.ok(ids.includes("black-forest-labs/flux.1-schnell"));
    assert.equal(new Set(ids).size, ids.length, "merged catalog has no duplicates");
    // Models that only exist in the provider's image catalog are flagged
    // image-generation; chat-catalog models are not.
    assert.equal(models.find(model => model.id === "black-forest-labs/flux.1-schnell")?.capabilities?.imageGeneration, true);
    assert.notEqual(models.find(model => model.id === "meta/muse-ember")?.capabilities?.imageGeneration, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
