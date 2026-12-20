import { test } from "node:test";
import assert from "node:assert/strict";
import { buildListModelsRequest, parseModelIds, pickChatModel } from "./models.ts";

test("list request uses bearer auth for OpenAI-compatible keys, such as xAI", () => {
  const req = buildListModelsRequest({ provider: "openai_compat", baseUrl: "https://api.x.ai/v1", apiKey: "xai-test-key-123" });
  assert.equal(req?.url, "https://api.x.ai/v1/models");
  assert.equal(req?.headers.authorization, "Bearer xai-test-key-123");
});

test("list request refuses http and missing keys", () => {
  assert.equal(buildListModelsRequest({ provider: "openai_compat", baseUrl: "http://api.example.com/v1", apiKey: "k" }), null);
  assert.equal(buildListModelsRequest({ provider: "openai", apiKey: "" }), null);
});

test("parses OpenAI-style and Google-style model lists", () => {
  assert.deepEqual(parseModelIds("openai", { data: [{ id: "grok-4" }, { id: "" }, {}] }), ["grok-4"]);
  assert.deepEqual(
    parseModelIds("google", {
      models: [
        { name: "models/gemini-2.0-flash", supportedGenerationMethods: ["generateContent"] },
        { name: "models/text-embedding-004", supportedGenerationMethods: ["embedContent"] },
      ],
    }),
    ["gemini-2.0-flash"],
  );
  assert.deepEqual(parseModelIds("openai", null), []);
});

test("picks the first chat-capable model and skips image, audio and embedding models", () => {
  assert.equal(pickChatModel(["text-embedding-3", "grok-2-image", "grok-4", "grok-3"]), "grok-4");
  assert.equal(pickChatModel(["whisper-1", "tts-1"]), null);
  assert.equal(pickChatModel([]), null);
});
