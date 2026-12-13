// Real WebRTC, a synthetic microphone and a local peer. No cloud key or real user audio.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { chromium } from "playwright";

const browser = await chromium.launch({
  channel: process.env.CHROME_CHANNEL || undefined,
  args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--mute-audio"],
});
try {
  for (const mobile of [false, true]) {
    const page = await browser.newPage({
      isMobile: mobile,
      viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 800 },
    });
    await page.route("**/*", async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/")
        return route.fulfill({ contentType: "text/html", body: "<button>Start</button>" });
      if (!/^\/voice(-[a-z]+)?\.ts$/.test(path)) return route.abort();
      const text = await readFile(new URL("../src/lib" + path, import.meta.url), "utf8");
      await route.fulfill({ contentType: "text/javascript", body: stripTypeScriptTypes(text) });
    });
    await page.goto("http://localhost/");
    await page.evaluate(async () => {
      const { VoiceMic } = await import("/voice-mic.ts");
      const { VoiceSession } = await import("/voice-session.ts");
      const { connectRealtime } = await import("/voice-realtime.ts");
      const { VoiceGlow } = await import("/voice-glow.ts");
      const glow = new VoiceGlow();
      const peer = new RTCPeerConnection();
      const audio = new Audio();
      const events = [];
      const mic = new VoiceMic(() => session.suspend());
      peer.ondatachannel = ({ channel }) => {
        window.channel = channel;
        channel.onmessage = (e) => events.push(JSON.parse(e.data).type);
      };
      const session = new VoiceSession(
        {
          connect: (ev) =>
            connectRealtime(
              {
                mic,
                audio,
                followRemote: (ctx, stream) => glow.followRemote(ctx, stream),
                tool: async () => ({}),
                offer: async (sdp) => {
                  const { stream } = await mic.open();
                  window.track = stream.getAudioTracks()[0];
                  peer.addTrack(window.track, stream);
                  await peer.setRemoteDescription({ type: "offer", sdp });
                  await peer.setLocalDescription(await peer.createAnswer());
                  if (peer.iceGatheringState !== "complete")
                    await new Promise((resolve) => {
                      peer.onicegatheringstatechange = () => {
                        if (peer.iceGatheringState === "complete") resolve();
                      };
                    });
                  return peer.localDescription.sdp;
                },
              },
              ev,
            ),
          release: () => mic.release(),
          cancelSpeech() {},
          speak() {},
          process: async () => "",
          createRecognizer: () => null,
        },
        {
          silenceMs: 500,
          iosSingle: false,
          isContinuous: () => false,
          onSpeaking: (on) => glow.setPlaying(on),
          onPhase: (p) => events.push(p),
        },
      );
      Object.assign(window, { audio, session, events, peer, glow });
      document.querySelector("button").onclick = () => session.start();
    });
    await page.click("button");
    await page.waitForFunction(
      () =>
        window.channel?.readyState === "open" &&
        window.session.phase === "listening" &&
        !window.audio.paused,
    );
    await page.evaluate(() => {
      for (const data of [
        { type: "response.created", response: { id: "one" } },
        { type: "output_audio_buffer.started", response_id: "one" },
      ])
        window.channel.send(JSON.stringify(data));
    });
    await page.waitForFunction(() => window.session.phase === "speaking");
    // The fake device emits periodic tones. A muted/silent stream stays below this level.
    await page.waitForFunction(() => window.glow.sample(performance.now(), false).intensity > 0.2);
    await page.evaluate(() =>
      window.channel.send(JSON.stringify({ type: "input_audio_buffer.speech_started" })),
    );
    await page.waitForFunction(() => window.events.includes("output_audio_buffer.clear"));
    await page.waitForFunction(() => window.glow.sample(performance.now(), false).intensity === 0);
    const result = await page.evaluate(() => {
      const flushed = window.audio.paused && !window.audio.srcObject && window.audio.muted;
      window.session.suspend();
      window.peer.close();
      return { flushed, events: window.events, track: window.track.readyState };
    });
    assert.ok(result.flushed);
    assert.equal(result.track, "ended");
    assert.deepEqual(result.events.slice(-4), [
      "response.cancel",
      "output_audio_buffer.clear",
      "idle",
      "interrupted",
    ]);
    console.log(mobile ? "Mobile Chrome emulation" : "Desktop Chrome", result);
    await page.close();
  }
} finally {
  await browser.close();
}
