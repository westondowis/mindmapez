import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createBrowserRecognizer, type SpeechRecognitionCtor } from "./voice-browser.ts";
import type { RecognizerEvents } from "./voice-session.ts";
import type { VoiceMic } from "./voice-mic.ts";
import { pickRecorderMimeType, prefersMp4, recorderMimeOrder, recorderRecognizer } from "./voice-recorder.ts";
import {
  browserSpeechUnavailable,
  dictationEngine,
  isTeslaBrowser,
  markBrowserSpeechUnavailable,
} from "./voice.ts";

const TESLA_UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) QtCarBrowser Safari/537.36";
const MASKED_TESLA_UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";
const IPHONE_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";
const MAC_SAFARI_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15";

describe("engine choice", () => {
  it("records on the server first on iPhone, Tesla, and after a browser-speech failure", () => {
    assert.equal(dictationEngine({ ios: true, serverRecorder: true }), "recorder");
    assert.equal(dictationEngine({ ios: false, tesla: true, serverRecorder: true }), "recorder");
    assert.equal(dictationEngine({ ios: false, browserSpeechOff: true, serverRecorder: true }), "recorder");
  });

  it("keeps the browser engine on desktop Chrome, and anywhere without a server recorder", () => {
    assert.equal(dictationEngine({ ios: false, serverRecorder: true }), "browser");
    assert.equal(dictationEngine({ ios: true, tesla: true, browserSpeechOff: true, serverRecorder: false }), "browser");
  });

  it("with no speech key, no device routes to the recorder: Tesla, iPhone, or a failed browser speech", () => {
    assert.equal(dictationEngine({ ios: false, tesla: true, serverRecorder: false }), "browser");
    assert.equal(dictationEngine({ ios: true, serverRecorder: false }), "browser");
    assert.equal(dictationEngine({ ios: false, browserSpeechOff: true, serverRecorder: false }), "browser");
  });

  it("detects Tesla's in-car browser by UA, and not the masked desktop UA", () => {
    assert.equal(isTeslaBrowser(TESLA_UA), true);
    assert.equal(isTeslaBrowser("Mozilla/5.0 (Tesla; Model 3) Chromium"), true);
    assert.equal(isTeslaBrowser(MASKED_TESLA_UA), false, "a masked UA is caught by the failover, not by detection");
    assert.equal(isTeslaBrowser(IPHONE_UA), false);
  });
});

describe("sticky browser-speech failover flag", () => {
  function memoryStorage(): Storage {
    const map = new Map<string, string>();
    return {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => void map.set(k, v),
    } as unknown as Storage;
  }

  it("is off until marked, then stays on for later turns", () => {
    const storage = memoryStorage();
    assert.equal(browserSpeechUnavailable(storage), false);
    markBrowserSpeechUnavailable(storage);
    assert.equal(browserSpeechUnavailable(storage), true);
  });

  it("treats refusing storage as off, and never throws", () => {
    const refusing = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
    } as unknown as Storage;
    assert.equal(browserSpeechUnavailable(refusing), false);
    assert.doesNotThrow(() => markBrowserSpeechUnavailable(refusing));
    assert.equal(browserSpeechUnavailable(null), false);
  });
});

describe("MediaRecorder MIME negotiation", () => {
  it("prefers MP4 on WebKit and WebM/Opus on Chromium and Tesla", () => {
    assert.equal(prefersMp4(IPHONE_UA), true);
    assert.equal(prefersMp4(MAC_SAFARI_UA), true);
    assert.equal(prefersMp4(TESLA_UA), false, "Tesla's Safari token must not make it look like WebKit");
    assert.equal(recorderMimeOrder(TESLA_UA)[0], "audio/webm;codecs=opus");
    assert.equal(recorderMimeOrder(IPHONE_UA)[0], "audio/mp4");
  });

  it("picks the first supported type for each platform", () => {
    const webmOnly = (t: string) => t.startsWith("audio/webm");
    assert.equal(pickRecorderMimeType(webmOnly, TESLA_UA), "audio/webm;codecs=opus");
    assert.equal(pickRecorderMimeType((t) => t === "audio/mp4", IPHONE_UA), "audio/mp4");
    assert.equal(pickRecorderMimeType((t) => t === "audio/mp4", TESLA_UA), "audio/mp4");
    assert.equal(pickRecorderMimeType(() => false, TESLA_UA), undefined, "nothing supported: browser default");
  });
});

describe("browser speech adapter", () => {
  class FakeSR {
    lang = "";
    continuous = false;
    interimResults = false;
    onstart: (() => void) | null = null;
    onresult: ((e: unknown) => void) | null = null;
    onerror: ((e?: { error?: string }) => void) | null = null;
    onend: (() => void) | null = null;
    start() {}
    stop() {}
    abort() {}
  }
  const events = {
    onResult() {},
    onEnd() {},
    onError() {},
    continuous: () => true,
  } as unknown as RecognizerEvents;

  it("runs one utterance at a time on iOS, even when the session asks for continuous", () => {
    const made: FakeSR[] = [];
    class Recorded extends FakeSR {
      constructor() {
        super();
        made.push(this);
      }
    }
    const rec = createBrowserRecognizer(Recorded as unknown as SpeechRecognitionCtor, { continuous: true, ios: true }, events);
    assert.equal(made[0]!.continuous, false);
    assert.equal(rec?.engine, "browser");
  });

  it("stays continuous on desktop when the session asks for it", () => {
    const made: FakeSR[] = [];
    class Recorded extends FakeSR {
      constructor() {
        super();
        made.push(this);
      }
    }
    createBrowserRecognizer(Recorded as unknown as SpeechRecognitionCtor, { continuous: true, ios: false }, events);
    assert.equal(made[0]!.continuous, true);
  });
});

describe("server recorder lifecycle across turns", () => {
  const realNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const realRecorder = Object.getOwnPropertyDescriptor(globalThis, "MediaRecorder");
  const realReader = Object.getOwnPropertyDescriptor(globalThis, "FileReader");

  class FakeMediaRecorder {
    static constructed: FakeMediaRecorder[] = [];
    static supported = new Set<string>();
    static isTypeSupported(t: string) {
      return FakeMediaRecorder.supported.has(t);
    }
    state: "inactive" | "recording" = "inactive";
    mimeType: string;
    ondataavailable: ((e: { data: Blob }) => void) | null = null;
    onstop: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(_stream: unknown, opts?: { mimeType?: string }) {
      this.mimeType = opts?.mimeType ?? "";
      FakeMediaRecorder.constructed.push(this);
    }
    start(_timeslice: number) {
      this.state = "recording";
    }
    stop() {
      if (this.state === "inactive") return;
      this.state = "inactive";
      setTimeout(() => {
        this.ondataavailable?.({ data: new Blob(["x".repeat(2000)], { type: this.mimeType || "audio/webm" }) });
        this.onstop?.();
      }, 0);
    }
  }

  class FakeFileReader {
    result: string | null = null;
    error = null;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    readAsDataURL(blob: Blob) {
      void blob.arrayBuffer().then((buf) => {
        this.result = `data:${blob.type};base64,${Buffer.from(buf).toString("base64")}`;
        this.onload?.();
      });
    }
  }

  afterEach(() => {
    if (realNavigator) Object.defineProperty(globalThis, "navigator", realNavigator);
    else delete (globalThis as { navigator?: unknown }).navigator;
    if (realRecorder) Object.defineProperty(globalThis, "MediaRecorder", realRecorder);
    else delete (globalThis as { MediaRecorder?: unknown }).MediaRecorder;
    if (realReader) Object.defineProperty(globalThis, "FileReader", realReader);
    else delete (globalThis as { FileReader?: unknown }).FileReader;
  });

  function sleep(ms: number) {
    return new Promise((r) => setTimeout(r, ms));
  }
  async function until(cond: () => boolean, ms = 4000) {
    const end = Date.now() + ms;
    while (!cond()) {
      if (Date.now() > end) throw new Error("timed out waiting for the recorder");
      await sleep(20);
    }
  }

  /** Speech = a loud level; silence = zero. The recorder ends an utterance after its silence window. */
  async function runTwoTurns(ua: string, supported: string[]) {
    Object.defineProperty(globalThis, "navigator", {
      value: { userAgent: ua, mediaDevices: { getUserMedia: async () => ({}) } },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "MediaRecorder", { value: FakeMediaRecorder, configurable: true, writable: true });
    Object.defineProperty(globalThis, "FileReader", { value: FakeFileReader, configurable: true, writable: true });
    FakeMediaRecorder.constructed = [];
    FakeMediaRecorder.supported = new Set(supported);

    const level = { v: 0 };
    const mic = {
      inUse: false,
      release() {},
      open: async () => ({
        ctx: { state: "running" },
        stream: { getAudioTracks: () => [{ muted: false }] },
        analyser: {
          fftSize: 256,
          getFloatTimeDomainData(buf: Float32Array) {
            for (let i = 0; i < buf.length; i++) buf[i] = i % 2 ? -level.v : level.v;
          },
        },
      }),
    } as unknown as VoiceMic;
    const uploads: string[] = [];
    const ev = {
      onResult() {},
      onEnd() {},
      onError() {},
      onActivity() {},
      onReady() {},
      continuous: () => true,
      isPlaying: () => false,
    } as unknown as RecognizerEvents;
    const rec = recorderRecognizer(mic, ev, async (dataUrl) => {
      uploads.push(dataUrl);
      return "hello there";
    });
    if (!rec) throw new Error("recorder available");
    assert.equal(rec.engine, "recorder");
    rec.start();

    level.v = 0.2;
    await sleep(250);
    level.v = 0;
    await until(() => uploads.length >= 1);
    level.v = 0.2;
    await sleep(250);
    level.v = 0;
    await until(() => uploads.length >= 2);
    rec.abort();
    return { recorders: [...FakeMediaRecorder.constructed], uploads };
  }

  it("uses WebM/Opus on Tesla and a fresh MediaRecorder per utterance", async () => {
    const { recorders, uploads } = await runTwoTurns(TESLA_UA, ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"]);
    assert.ok(recorders.length >= 2, "a new recorder opened for each utterance");
    assert.equal(new Set(recorders).size, recorders.length, "no recorder is reused across turns");
    assert.equal(recorders[0]!.mimeType, "audio/webm;codecs=opus");
    assert.ok(uploads[0]!.startsWith("data:audio/webm;codecs=opus;base64,"), "upload carries the blob's real MIME");
    assert.ok(uploads[1]!.startsWith("data:audio/webm;codecs=opus;base64,"));
  });

  it("uses MP4 on iPhone and a fresh MediaRecorder per utterance", async () => {
    const { recorders, uploads } = await runTwoTurns(IPHONE_UA, ["audio/mp4", "audio/webm;codecs=opus"]);
    assert.ok(recorders.length >= 2);
    assert.equal(new Set(recorders).size, recorders.length);
    assert.equal(recorders[0]!.mimeType, "audio/mp4");
    assert.ok(uploads[0]!.startsWith("data:audio/mp4;base64,"), "upload carries audio/mp4");
  });
});
