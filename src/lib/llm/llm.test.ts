import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveLlmConfig } from "./config.ts";
import { createGeminiProvider, type GenAIClientLike, type GeminiRequest, type GeminiResponse } from "./gemini.ts";
import { createOpenAICompatibleProvider, type FetchLike } from "./openai-compatible.ts";
import { buildRouter, ModelRouter } from "./router.ts";
import { LlmError, type LlmMessage, type LlmToolSpec } from "./types.ts";

type Captured = { url: string; init: RequestInit };

function jsonFetch(status: number, body: unknown, captured: Captured[] = []): FetchLike {
  return async (url, init) => {
    captured.push({ url, init: init ?? {} });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  };
}

function sseFetch(chunks: string[]): FetchLike {
  return async () => {
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    });
    return new Response(body, { status: 200 });
  };
}

const sseLine = (content: string) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;
const user = (content: string): LlmMessage => ({ role: "user", content });

function fakeClient(
  opts: { reply?: GeminiResponse; fail?: string; chunks?: string[] },
  requests: GeminiRequest[],
): GenAIClientLike {
  return {
    models: {
      async generateContent(req) {
        requests.push(req);
        if (opts.fail) throw new Error(opts.fail);
        return opts.reply ?? {};
      },
      async generateContentStream(req) {
        requests.push(req);
        const chunks = opts.chunks ?? [];
        return (async function* () {
          for (const text of chunks) yield { text };
        })();
      },
    },
  };
}

// ---------- config ----------

test("config: no keys means no provider", () => {
  assert.equal(resolveLlmConfig({}), null);
});

test("config: LLM_API_KEY defaults to OpenAI gpt-4o-mini, and LLM_BASE_URL loses trailing slashes", () => {
  assert.deepEqual(resolveLlmConfig({ LLM_API_KEY: " sk-1 " }), {
    provider: "openai_compat",
    apiKey: "sk-1",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4o-mini",
  });
  assert.deepEqual(resolveLlmConfig({ LLM_API_KEY: "k", LLM_BASE_URL: "https://gw.example/v1//", LLM_MODEL: "gpt-4o" }), {
    provider: "openai_compat",
    apiKey: "k",
    baseUrl: "https://gw.example/v1",
    model: "gpt-4o",
  });
});

test("config: XAI_API_KEY keeps the xAI default when there is no LLM_API_KEY", () => {
  assert.deepEqual(resolveLlmConfig({ XAI_API_KEY: "x" }), {
    provider: "openai_compat",
    apiKey: "x",
    baseUrl: "https://api.x.ai/v1",
    model: "grok-4.5",
  });
});

test("config: Gemini is chosen only for a gemini model with a Gemini credential", () => {
  assert.deepEqual(resolveLlmConfig({ GEMINI_API_KEY: "g", LLM_MODEL: "gemini-2.5-flash" }), {
    provider: "google",
    model: "gemini-2.5-flash",
    apiKey: "g",
    vertex: null,
  });
  // GEMINI_API_KEY alone does not change an existing OpenAI setup.
  assert.equal(resolveLlmConfig({ GEMINI_API_KEY: "g", LLM_API_KEY: "sk" })?.provider, "openai_compat");
  // A gemini model without Gemini credentials keeps the old OpenAI-compatible path.
  assert.equal(resolveLlmConfig({ LLM_API_KEY: "sk", LLM_MODEL: "gemini-2.5-pro" })?.provider, "openai_compat");
});

test("config: Vertex AI needs no API key and defaults the location", () => {
  assert.deepEqual(
    resolveLlmConfig({ GEMINI_USE_VERTEX: "true", GOOGLE_CLOUD_PROJECT: "proj", LLM_MODEL: "gemini-2.5-pro" }),
    {
      provider: "google",
      model: "gemini-2.5-pro",
      apiKey: null,
      vertex: { project: "proj", location: "us-central1" },
    },
  );
});

// ---------- OpenAI-compatible adapter ----------

test("openai-compatible: generateText sends the request shape llmChat always sent", async () => {
  const calls: Captured[] = [];
  const provider = createOpenAICompatibleProvider(
    { apiKey: "sk-secret", baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini" },
    jsonFetch(200, { choices: [{ message: { content: "hi" } }] }, calls),
  );
  const result = await provider.generateText([user("yo")]);
  assert.deepEqual(result, { ok: true, text: "hi" });
  assert.equal(calls[0]!.url, "https://api.openai.com/v1/chat/completions");
  assert.equal((calls[0]!.init.headers as Record<string, string>).Authorization, "Bearer sk-secret");
  const body = JSON.parse(calls[0]!.init.body as string) as Record<string, unknown>;
  assert.deepEqual(Object.keys(body), ["model", "messages", "max_tokens", "temperature"]);
  assert.equal(body.max_tokens, 700);
  assert.equal(body.temperature, 0.4);
});

test("openai-compatible: HTTP and thrown errors come back as ok:false, never with the key", async () => {
  const bad = createOpenAICompatibleProvider(
    { apiKey: "sk-secret-123", baseUrl: "https://x/v1", model: "m" },
    jsonFetch(503, {}),
  );
  assert.deepEqual(await bad.generateText([user("a")]), { ok: false, error: "LLM API error 503" });

  const boom = createOpenAICompatibleProvider({ apiKey: "sk-secret-123", baseUrl: "https://x/v1", model: "m" }, async () => {
    throw new Error("connect failed sk-secret-123");
  });
  const result = await boom.generateText([user("a")]);
  assert.equal(result.ok, false);
  assert.ok(!JSON.stringify(result).includes("sk-secret-123"));
});

test("openai-compatible: callWithTools sends function tools and parses tool calls", async () => {
  const calls: Captured[] = [];
  const reply = {
    choices: [
      {
        message: {
          content: null,
          tool_calls: [
            { id: "c1", function: { name: "search", arguments: '{"q":"golf"}' } },
            { id: "c2", function: { name: "bad", arguments: "not json" } },
          ],
        },
      },
    ],
  };
  const provider = createOpenAICompatibleProvider({ apiKey: "k", baseUrl: "https://x/v1", model: "m" }, jsonFetch(200, reply, calls));
  const tools: LlmToolSpec[] = [
    { name: "search", description: "Find memories", parameters: { type: "object", properties: { q: { type: "string" } } } },
  ];
  const result = await provider.callWithTools([user("find golf")], tools);
  assert.deepEqual(result, {
    ok: true,
    text: "",
    toolCalls: [
      { id: "c1", name: "search", args: { q: "golf" } },
      { id: "c2", name: "bad", args: {} },
    ],
  });
  const sent = JSON.parse(calls[0]!.init.body as string) as { tools: { type: string; function: { name: string } }[] };
  assert.equal(sent.tools[0]!.type, "function");
  assert.equal(sent.tools[0]!.function.name, "search");
});

test("openai-compatible: streamText yields deltas, copes with split lines, and stops at [DONE]", async () => {
  const provider = createOpenAICompatibleProvider(
    { apiKey: "k", baseUrl: "https://x/v1", model: "m" },
    sseFetch([
      sseLine("Hel"),
      'data: {"choices":[{"delta":{"con',
      'tent":"lo"}}]}\n\n',
      "data: [DONE]\n\n",
      sseLine("ignored"),
    ]),
  );
  const out: string[] = [];
  for await (const piece of provider.streamText([user("x")])) out.push(piece);
  assert.equal(out.join(""), "Hello");
});

test("openai-compatible: streamText throws LlmError on HTTP failure", async () => {
  const provider = createOpenAICompatibleProvider({ apiKey: "k", baseUrl: "https://x/v1", model: "m" }, jsonFetch(429, {}));
  await assert.rejects(async () => {
    const chunks: string[] = [];
    for await (const piece of provider.streamText([user("x")])) chunks.push(piece);
  }, LlmError);
});

// ---------- Gemini adapter (official SDK, injected client) ----------

test("gemini: generateText maps system to systemInstruction, assistant to model, images to inlineData", async () => {
  const requests: GeminiRequest[] = [];
  const provider = createGeminiProvider(
    { model: "gemini-2.5-flash", apiKey: "g-secret", vertex: null },
    { createClient: async () => fakeClient({ reply: { text: "ok" } }, requests) },
  );
  const result = await provider.generateText(
    [
      { role: "system", content: "be brief" },
      {
        role: "user",
        content: [
          { type: "text", text: "what is this?" },
          { type: "image_url", image_url: { url: "data:image/png;base64,QUJD" } },
        ],
      },
      { role: "assistant", content: "earlier" },
      user("again"),
    ],
    { maxTokens: 100, temperature: 0.2 },
  );
  assert.deepEqual(result, { ok: true, text: "ok" });
  const req = requests[0]!;
  assert.equal(req.model, "gemini-2.5-flash");
  assert.equal(req.config.systemInstruction, "be brief");
  assert.equal(req.config.maxOutputTokens, 100);
  assert.equal(req.config.temperature, 0.2);
  assert.deepEqual(
    req.contents.map((c) => c.role),
    ["user", "model", "user"],
  );
  assert.deepEqual(req.contents[0]!.parts[1], { inlineData: { mimeType: "image/png", data: "QUJD" } });
});

test("gemini: SDK failures come back as ok:false with the key redacted", async () => {
  const provider = createGeminiProvider(
    { model: "m", apiKey: "AIza-secret-key", vertex: null },
    { createClient: async () => fakeClient({ fail: "quota exceeded for AIza-secret-key" }, []) },
  );
  assert.deepEqual(await provider.generateText([user("a")]), { ok: false, error: "quota exceeded for [redacted]" });
});

test("gemini: missing credentials fail cleanly before the SDK is loaded", async () => {
  const noKey = createGeminiProvider({ model: "m", apiKey: null, vertex: null });
  assert.deepEqual(await noKey.generateText([user("a")]), { ok: false, error: "GEMINI_API_KEY is not set" });
  const noProject = createGeminiProvider({ model: "m", apiKey: null, vertex: { project: "", location: "us-central1" } });
  assert.deepEqual(await noProject.generateText([user("a")]), {
    ok: false,
    error: "GOOGLE_CLOUD_PROJECT is required for Vertex AI",
  });
});

test("gemini: remote image URLs are refused rather than fetched", async () => {
  const provider = createGeminiProvider(
    { model: "m", apiKey: "k", vertex: null },
    { createClient: async () => fakeClient({}, []) },
  );
  const result = await provider.generateText([
    { role: "user", content: [{ type: "image_url", image_url: { url: "https://example.com/a.png" } }] },
  ]);
  assert.deepEqual(result, { ok: false, error: "Gemini needs images as base64 data URLs" });
});

test("gemini: callWithTools sends functionDeclarations and maps function calls", async () => {
  const requests: GeminiRequest[] = [];
  const provider = createGeminiProvider(
    { model: "m", apiKey: "k", vertex: null },
    {
      createClient: async () =>
        fakeClient({ reply: { functionCalls: [{ id: "f1", name: "search", args: { q: "golf" } }] } }, requests),
    },
  );
  const tools: LlmToolSpec[] = [{ name: "search", description: "Find", parameters: { type: "object" } }];
  const result = await provider.callWithTools([user("x")], tools);
  assert.deepEqual(result, { ok: true, text: "", toolCalls: [{ id: "f1", name: "search", args: { q: "golf" } }] });
  const declarations = (requests[0]!.config.tools as { functionDeclarations: { name: string }[] }[])[0]!.functionDeclarations;
  assert.equal(declarations[0]!.name, "search");
});

test("gemini: streamText yields non-empty chunks", async () => {
  const provider = createGeminiProvider(
    { model: "m", apiKey: "k", vertex: null },
    { createClient: async () => fakeClient({ chunks: ["a", "", "b"] }, []) },
  );
  const out: string[] = [];
  for await (const text of provider.streamText([user("x")])) out.push(text);
  assert.deepEqual(out, ["a", "b"]);
});

// ---------- router ----------

test("router: picks the vendor from the model name, and unknown names fall back to OpenAI-compatible", () => {
  const router = new ModelRouter({});
  assert.equal(router.providerIdFor("gemini-2.5-pro"), "google");
  assert.equal(router.providerIdFor("gpt-4o"), "openai_compat");
  assert.equal(router.providerIdFor("o3-mini"), "openai_compat");
  assert.equal(router.providerIdFor("grok-4.5"), "openai_compat");
  assert.equal(router.providerIdFor("some-gateway-model"), "openai_compat");
});

test("router: a model whose vendor is not configured fails with a clear error", () => {
  const openaiOnly = buildRouter({ provider: "openai_compat", apiKey: "k", baseUrl: "https://x/v1", model: "gpt-4o" });
  assert.throws(() => openaiOnly.route("gemini-2.5-flash"), LlmError);
  assert.equal(openaiOnly.route("gpt-4o").id, "openai_compat");

  const googleOnly = buildRouter({ provider: "google", model: "gemini-2.5-flash", apiKey: "g", vertex: null });
  assert.throws(() => googleOnly.route("gpt-4o"), /not configured/);
  assert.equal(googleOnly.route("gemini-2.5-pro").id, "google");
});
