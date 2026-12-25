import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  chooseUpload,
  containerForMime,
  describeError,
  describeSttFailure,
  estimateBytes,
  hostOf,
  parseDataUrl,
  pickTranscript,
  redactSecrets,
  routeFields,
  runSpeechToText,
  segmentOutcome,
  sniffContainer,
  sttRoute,
  type SttFailure,
} from "./voice-stt.ts";

const ascii = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));

/** The route for an env that has a provider; fails the test if it does not. */
function configured(env: Record<string, string | undefined>) {
  const r = sttRoute(env);
  if (r.provider === "none") throw new Error("expected a configured provider");
  return r;
}

describe("container sniffing (what the bytes really are)", () => {
  it("recognises an iOS MP4/M4A chunk by its ftyp box", () => {
    const bytes = new Uint8Array([0, 0, 0, 0x18, ...ascii("ftypM4A ")]);
    assert.equal(sniffContainer(bytes), "mp4");
  });

  it("recognises WebM by its EBML header, Ogg by OggS, WAV by RIFF/WAVE, MP3 by ID3", () => {
    assert.equal(sniffContainer(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0])), "webm");
    assert.equal(sniffContainer(ascii("OggS\0\0\0\0")), "ogg");
    assert.equal(sniffContainer(ascii("RIFF\0\0\0\0WAVEfmt ")), "wav");
    assert.equal(sniffContainer(ascii("ID3\u0004\0\0\0\0\0\0")), "mpeg");
  });

  it("leaves raw AAC (an MPEG frame sync) and short or empty input unknown", () => {
    assert.equal(sniffContainer(new Uint8Array([0xff, 0xf1, 0x50, 0x80, 0, 0, 0, 0])), "unknown");
    assert.equal(sniffContainer(new Uint8Array([0x1a, 0x45])), "unknown");
    assert.equal(sniffContainer(new Uint8Array()), "unknown");
  });
});

describe("upload choice: the bytes win over the declared MIME", () => {
  it("names the container and file extension from the bytes", () => {
    assert.deepEqual(chooseUpload("audio/mp4", "mp4"), {
      mime: "audio/mp4",
      filename: "speech.mp4",
      container: "mp4",
      mismatch: false,
    });
  });

  it("sends WebM when the bytes are WebM even though the client said audio/mp4", () => {
    const up = chooseUpload("audio/mp4", "webm");
    assert.equal(up?.container, "webm");
    assert.equal(up?.mime, "audio/webm");
    assert.equal(up?.filename, "speech.webm");
    assert.equal(up?.mismatch, true);
  });

  it("falls back to the declared container when the bytes are not recognisable", () => {
    assert.equal(chooseUpload("audio/webm", "unknown")?.container, "webm");
  });

  it("uses an .mp3 name for MPEG and refuses a MIME type the route does not take", () => {
    assert.equal(chooseUpload("audio/mpeg", "unknown")?.filename, "speech.mp3");
    assert.equal(chooseUpload("text/plain", "unknown"), null);
    assert.equal(containerForMime("audio/x-m4a"), "mp4");
  });
});

describe("data URL parsing and sizes", () => {
  it("drops codec parameters and lowercases the MIME type", () => {
    assert.deepEqual(parseDataUrl("data:audio/mp4;codecs=mp4a.40.2;base64,AAAA"), { mime: "audio/mp4", base64: "AAAA" });
    assert.deepEqual(parseDataUrl("data:AUDIO/WEBM;base64,xx"), { mime: "audio/webm", base64: "xx" });
  });

  it("rejects a data URL with no MIME type or no comma", () => {
    assert.equal(parseDataUrl("data:;base64,AAAA"), null);
    assert.equal(parseDataUrl("audio/mp4 base64 without comma"), null);
  });

  it("estimates decoded bytes from base64 length, with or without the data URL prefix", () => {
    assert.equal(estimateBytes("AAAA"), 3);
    assert.equal(estimateBytes("AAA="), 2);
    assert.equal(estimateBytes("data:audio/mp4;base64,AAAA"), 3);
  });
});

describe("provider routing", () => {
  it("no key at all routes nowhere", () => {
    assert.deepEqual(sttRoute({}), { provider: "none" });
  });

  it("LLM_API_KEY alone uses OpenAI's transcriptions endpoint with whisper-1 by default", () => {
    assert.deepEqual(sttRoute({ LLM_API_KEY: "k" }), {
      provider: "openai_compat",
      endpoint: "https://api.openai.com/v1/audio/transcriptions",
      host: "api.openai.com",
      model: "whisper-1",
      keySource: "LLM_API_KEY",
    });
  });

  it("LLM_BASE_URL and LLM_STT_MODEL override the endpoint and model, and trailing slashes are dropped", () => {
    const r = configured({ LLM_API_KEY: "k", LLM_BASE_URL: "https://gw.example/v1//", LLM_STT_MODEL: "gpt-4o-transcribe" });
    assert.equal(r.provider, "openai_compat");
    assert.equal(r.endpoint, "https://gw.example/v1/audio/transcriptions");
    assert.equal(r.model, "gpt-4o-transcribe");
  });

  it("XAI_API_KEY alone uses xAI's /stt endpoint with grok-voice-transcribe-2.0", () => {
    assert.deepEqual(sttRoute({ XAI_API_KEY: "x" }), {
      provider: "xai",
      endpoint: "https://api.x.ai/v1/stt",
      host: "api.x.ai",
      model: "grok-voice-transcribe-2.0",
      keySource: "XAI_API_KEY",
    });
  });

  it("a stray whisper-1 cannot reach xAI: the xAI model is fixed, whatever XAI_STT_MODEL says", () => {
    assert.equal(configured({ XAI_API_KEY: "x", XAI_STT_MODEL: "whisper-1" }).model, "grok-voice-transcribe-2.0");
  });

  it("LLM_API_KEY wins over XAI_API_KEY, and a blank LLM_API_KEY is ignored", () => {
    assert.equal(sttRoute({ LLM_API_KEY: "k", XAI_API_KEY: "x" }).provider, "openai_compat");
    assert.equal(sttRoute({ LLM_API_KEY: "   ", XAI_API_KEY: "x" }).provider, "xai");
  });

  it("an LLM_BASE_URL pointing at xAI is still reported as its host, so a model mismatch is visible", () => {
    const r = configured({ LLM_API_KEY: "k", LLM_BASE_URL: "https://api.x.ai/v1" });
    assert.equal(r.host, "api.x.ai");
    assert.equal(r.model, "whisper-1");
  });

  it("hostOf keeps only the host and tolerates a bad URL", () => {
    assert.equal(hostOf("https://user:pw@gw.example:8443/v1"), "gw.example:8443");
    assert.equal(hostOf("not a url"), "invalid-url");
  });
});

describe("transcript and segment outcome", () => {
  it("reads either an OpenAI-style or an xAI-style transcript, and nothing else", () => {
    assert.equal(pickTranscript({ text: " hi " }), "hi");
    assert.equal(pickTranscript({ result: { text: "yo" } }), "yo");
    assert.equal(pickTranscript({ text: "" }), "");
    assert.equal(pickTranscript({}), null);
    assert.equal(pickTranscript({ text: 5 }), null);
    assert.equal(pickTranscript(null), null);
  });

  it("a failed request is an error, but a successful empty transcript is silence, not an error", () => {
    assert.deepEqual(segmentOutcome(null), { kind: "failed" });
    assert.deepEqual(segmentOutcome(undefined), { kind: "failed" });
    assert.deepEqual(segmentOutcome("   "), { kind: "silent" });
    assert.deepEqual(segmentOutcome(" ok "), { kind: "text", text: "ok" });
  });
});

describe("redaction (diagnostics never carry a secret)", () => {
  it("removes bearer tokens and key-shaped strings", () => {
    assert.equal(redactSecrets("Authorization: Bearer abc123xyz"), "Authorization: Bearer [redacted]");
    assert.ok(!redactSecrets("bad key sk-proj-ABCDEFGH12345678").includes("ABCDEFGH"));
    assert.ok(!redactSecrets("key xai-AbCdEf123456789").includes("AbCdEf"));
  });

  it("removes any known secret passed in, but not short values that would over-redact", () => {
    assert.equal(redactSecrets("token ZZsecretKEY1 failed", ["ZZsecretKEY1"]), "token [redacted] failed");
    assert.equal(redactSecrets("error 401 here", ["401"]), "error 401 here");
  });

  it("collapses whitespace and caps the length", () => {
    assert.equal(redactSecrets("a\n\n  b"), "a b");
    assert.ok(redactSecrets("x".repeat(400)).length <= 160);
  });

  it("describes a thrown error as one redacted line", () => {
    assert.equal(describeError(new TypeError("boom Bearer tok123456")), "TypeError: boom Bearer [redacted]");
    assert.equal(describeError("plain"), "plain");
  });
});

describe("failure line for Diagnostics", () => {
  const f: SttFailure = {
    code: "http",
    provider: "openai_compat",
    host: "api.x.ai",
    model: "whisper-1",
    keySource: "LLM_API_KEY",
    status: 400,
    mime: "audio/mp4",
    container: "mp4",
    bytes: 12345,
    detail: "model not found Bearer sk-live-secret123456",
  };

  it("names the code, provider, host, model, key variable, status, MIME, container and size", () => {
    const line = describeSttFailure(f);
    assert.ok(line.includes("code=http"));
    assert.ok(line.includes("provider=openai_compat"));
    assert.ok(line.includes("host=api.x.ai"));
    assert.ok(line.includes("model=whisper-1"));
    assert.ok(line.includes("key=LLM_API_KEY"));
    assert.ok(line.includes("status=400"));
    assert.ok(line.includes("mime=audio/mp4"));
    assert.ok(line.includes("container=mp4"));
    assert.ok(line.includes("bytes=12345"));
    assert.ok(line.includes('detail="model not found Bearer [redacted]"'));
  });

  it("never includes the secret value", () => {
    assert.ok(!describeSttFailure(f).includes("secret123456"));
  });

  it("gives the route fields for a configured provider, and only the provider when none is set", () => {
    assert.deepEqual(routeFields({ provider: "none" }), { provider: "none" });
    assert.deepEqual(routeFields(sttRoute({ XAI_API_KEY: "x" })), {
      provider: "xai",
      host: "api.x.ai",
      model: "grok-voice-transcribe-2.0",
      keySource: "XAI_API_KEY",
    });
  });
});

describe("runSpeechToText: the request sent and the transcript read, with a fake fetch", () => {
  type Call = { url: string; init: RequestInit };
  const XAI_KEY = "xai-secret-key-123";

  /** A fetch stand-in that records each call and answers with a fresh response from `respond`. */
  function fakeFetch(respond: () => Response) {
    const calls: Call[] = [];
    const fetchImpl = async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return respond();
    };
    return { calls, fetchImpl };
  }

  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  /** A base64 data URL whose bytes are an MP4 (ftyp box at offset 4) of the given size. */
  function mp4DataUrl(size = 1000, mime = "audio/mp4") {
    const bytes = new Uint8Array(size);
    bytes.set(ascii("ftypM4A "), 4);
    return `data:${mime};base64,${btoa(String.fromCharCode(...bytes))}`;
  }

  it("POSTs xAI's /stt with Bearer auth, the grok model, and the audio/mp4 file sent last", async () => {
    const { calls, fetchImpl } = fakeFetch(() => json({ text: "hello there" }));
    const r = await runSpeechToText({ dataUrl: mp4DataUrl(), env: { XAI_API_KEY: XAI_KEY }, fetchImpl });
    assert.deepEqual(r, { ok: true, text: "hello there" });

    assert.equal(calls.length, 1);
    const [call] = calls;
    assert.ok(call);
    assert.equal(call.url, "https://api.x.ai/v1/stt");
    assert.equal(call.init.method, "POST");
    assert.deepEqual(call.init.headers, { Authorization: `Bearer ${XAI_KEY}` });
    assert.ok(call.init.signal, "the request carries a timeout signal");

    const form = call.init.body;
    assert.ok(form instanceof FormData);
    assert.deepEqual([...form.keys()], ["model", "language", "file"]);
    assert.equal(form.get("model"), "grok-voice-transcribe-2.0");
    const file = form.get("file");
    if (!(file instanceof File)) assert.fail("the file field is not a File");
    assert.equal(file.type, "audio/mp4");
    assert.equal(file.name, "speech.mp4");
    assert.equal(file.size, 1000);
  });

  it("reads the transcript from a nested result.text as well as a top-level text", async () => {
    const { fetchImpl } = fakeFetch(() => json({ result: { text: "nested words" } }));
    const r = await runSpeechToText({ dataUrl: mp4DataUrl(), env: { XAI_API_KEY: XAI_KEY }, fetchImpl });
    assert.deepEqual(r, { ok: true, text: "nested words" });
  });

  it("a successful request with no words is an empty transcript, which is silence and not an error", async () => {
    const { fetchImpl } = fakeFetch(() => json({ text: "  " }));
    const r = await runSpeechToText({ dataUrl: mp4DataUrl(), env: { XAI_API_KEY: XAI_KEY }, fetchImpl });
    assert.deepEqual(r, { ok: true, text: "" });
  });

  it("sends the OpenAI-compatible request to LLM_BASE_URL with the LLM key and model", async () => {
    const { calls, fetchImpl } = fakeFetch(() => json({ text: "ok" }));
    await runSpeechToText({
      dataUrl: mp4DataUrl(),
      env: { LLM_API_KEY: "sk-llm-key-value", LLM_BASE_URL: "https://gw.example/v1", LLM_STT_MODEL: "gpt-4o-transcribe" },
      fetchImpl,
    });
    const [call] = calls;
    assert.ok(call);
    assert.equal(call.url, "https://gw.example/v1/audio/transcriptions");
    assert.deepEqual(call.init.headers, { Authorization: "Bearer sk-llm-key-value" });
    const form = call.init.body;
    assert.ok(form instanceof FormData);
    assert.equal(form.get("model"), "gpt-4o-transcribe");
  });

  it("a provider error is an http failure that names the route and status, with the key redacted", async () => {
    const { fetchImpl } = fakeFetch(() => new Response(`not found, key ${XAI_KEY}`, { status: 404 }));
    const r = await runSpeechToText({ dataUrl: mp4DataUrl(), env: { XAI_API_KEY: XAI_KEY }, fetchImpl });
    if (r.ok) assert.fail("expected a failure");
    assert.deepEqual(r.failure, {
      code: "http",
      provider: "xai",
      host: "api.x.ai",
      model: "grok-voice-transcribe-2.0",
      keySource: "XAI_API_KEY",
      status: 404,
      mime: "audio/mp4",
      container: "mp4",
      bytes: 1000,
      detail: "not found, key [redacted]",
    });
    const line = describeSttFailure(r.failure);
    assert.ok(
      line.startsWith("code=http provider=xai host=api.x.ai model=grok-voice-transcribe-2.0 key=XAI_API_KEY status=404"),
      line,
    );
    assert.ok(!line.includes(XAI_KEY));
  });

  it("a transport error is a network failure, with the message redacted", async () => {
    const fetchImpl = async (): Promise<Response> => {
      throw new TypeError(`fetch failed for Bearer ${XAI_KEY}`);
    };
    const r = await runSpeechToText({ dataUrl: mp4DataUrl(), env: { XAI_API_KEY: XAI_KEY }, fetchImpl });
    if (r.ok) assert.fail("expected a failure");
    assert.equal(r.failure.code, "network");
    assert.equal(r.failure.detail, "TypeError: fetch failed for Bearer [redacted]");
  });

  it("a success with no transcript in its body is bad_response, and says what came back", async () => {
    const { fetchImpl } = fakeFetch(() => json({ error: "nope" }));
    const r = await runSpeechToText({ dataUrl: mp4DataUrl(), env: { XAI_API_KEY: XAI_KEY }, fetchImpl });
    if (r.ok) assert.fail("expected a failure");
    assert.equal(r.failure.code, "bad_response");
    assert.equal(r.failure.detail, 'no transcript in {"error":"nope"}');
  });

  it("refuses a clip under the minimum size before any request is made", async () => {
    const { calls, fetchImpl } = fakeFetch(() => json({ text: "never" }));
    const r = await runSpeechToText({ dataUrl: mp4DataUrl(100), env: { XAI_API_KEY: XAI_KEY }, fetchImpl });
    if (r.ok) assert.fail("expected a failure");
    assert.equal(r.failure.code, "too_short");
    assert.equal(calls.length, 0);
  });

  it("refuses a non-audio MIME type, and makes no request at all without a key", async () => {
    const { calls, fetchImpl } = fakeFetch(() => json({ text: "never" }));
    const badMime = await runSpeechToText({ dataUrl: mp4DataUrl(1000, "text/plain"), env: { XAI_API_KEY: XAI_KEY }, fetchImpl });
    if (badMime.ok) assert.fail("expected a failure");
    assert.equal(badMime.failure.code, "bad_mime");

    const noKey = await runSpeechToText({ dataUrl: mp4DataUrl(), env: {}, fetchImpl });
    if (noKey.ok) assert.fail("expected a failure");
    assert.equal(noKey.failure.code, "no_key");
    assert.equal(noKey.failure.provider, "none");
    assert.equal(calls.length, 0);
  });
});
