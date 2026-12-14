// Exercise the actual voice panel, browser MediaRecorder and Web Audio with
// synthetic audio and stubbed server functions. No microphone or cloud access.
import { build } from "vite";
import { chromium, devices } from "playwright";
import { resolve } from "node:path";
import assert from "node:assert/strict";

const entry = resolve("mobile-test-entry.jsx");
const mock = "\0voice-api";
const bundle = await build({
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
  configFile: false,
  logLevel: "error",
  publicDir: false,
  resolve: { alias: { "@": resolve("src") } },
  build: { write: false, lib: { entry, formats: ["iife"], name: "MobileTest" } },
  plugins: [
    {
      name: "voice-test",
      enforce: "pre",
      resolveId(id) {
        if (id === entry) return entry;
        if (/[/\\]lib[/\\](?:server[/\\]|nether-audio)/.test(id) || id === "@tanstack/react-router")
          return mock;
      },
      load(id) {
        if (id === entry)
          return `
        import React from "react";
        import { createRoot } from "react-dom/client";
        import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
        import { VoiceGlow } from "./src/lib/voice-glow";
        import { VoicePanel } from "./src/components/brain/voice-panel";
        window.glow = new VoiceGlow();
        createRoot(document.body).render(<QueryClientProvider client={new QueryClient()}>
          <VoicePanel glow={window.glow} branch={null} sector={null} onSpeaking={v => window.speaking = v} />
        </QueryClientProvider>);
      `;
        if (id === mock)
          return `
        export function Link() {return null;}
        export const getGraph = async () => ({}), listReviews = async () => [],
          setUiSfxTalking = () => {}, recordVoiceTurn = async () => {},
          setVoiceChoice = async () => ({}), voiceCapabilities = async () => ({recorder: !window.nativeOnly}),
          askAssistant = async ({data}) => { window.prompts.push(data.prompt); return {ok:true, content:"reply"}; },
          transcribeSpeech = async ({data}) => {
            if (data.dataUrl.length < 1000) throw Error("missing audio");
            return {ok:true, text:window.lines.shift()};
          };
        export function unused() { throw Error("Unexpected server request"); }
        export { unused as voiceIngest, unused as queueReview, unused as synthesizeSpeech, unused as runVoiceTool, unused as startRealtime, unused as voicePin };
      `;
      },
    },
  ],
});
const script = (Array.isArray(bundle) ? bundle[0] : bundle).output.find(
  (o) => o.type === "chunk",
).code;
const browser = await chromium.launch({
  channel: process.env.CHROME_CHANNEL || undefined,
  args: ["--mute-audio"],
});
try {
  for (const device of ["iPhone 13", "Pixel 7"]) {
    const page = await browser.newPage(devices[device]);
    page.on("pageerror", (e) => console.error(e));
    await page.route("**/*", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: '<meta name="viewport" content="width=device-width"><body></body>',
      }),
    );
    await page.goto("http://localhost");
    await page.evaluate(() => {
      window.grants = 0;
      window.prompts = [];
      window.lines = ["first part", "second part", "stop now", "once"];
      window.cancels = 0;
      navigator.mediaDevices.getUserMedia = async () => {
        window.grants++;
        const ctx = new AudioContext();
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        const dest = ctx.createMediaStreamDestination();
        osc.connect(gain).connect(dest);
        gain.gain.value = 0;
        osc.start();
        window.track = dest.stream.getAudioTracks()[0];
        window.say = async () => {
          gain.gain.value = 0.25;
          await new Promise((r) => setTimeout(r, 420));
          gain.gain.value = 0;
        };
        return dest.stream;
      };
      Object.defineProperty(window, "speechSynthesis", {
        value: {
          getVoices: () => [{ name: "Samantha", lang: "en-US", voiceURI: "samantha" }],
          cancel: () => {
            if (window.speaking) window.cancels++;
          },
          speak: (u) => {
            if (u.text.trim()) {
              window.utterance = u;
              u.onstart?.();
            }
          },
        },
      });
      window.SpeechSynthesisUtterance = class {
        constructor(text) {
          this.text = text;
        }
      };
    });
    await page.addScriptTag({ content: script });

    page.setDefaultTimeout(7000);
    const button = (name) => page.getByRole("button", { name });
    await button(/^Voice Mode$/).tap();
    assert.equal(await page.evaluate(() => window.grants), 0);
    await button(/^Tap to talk$/).tap();
    await button(/Listening.*stop/).waitFor();
    await page.evaluate(() => {
      window.track.dispatchEvent(new Event("mute"));
      window.track.dispatchEvent(new Event("unmute"));
    });
    await page.evaluate(() => window.say());
    await page.getByText(/You: first part/).waitFor();
    await page.evaluate(() => window.say());
    await page.waitForFunction(() => window.speaking);
    assert.deepEqual(await page.evaluate(() => window.prompts), ["first part second part"]);
    await button(/Speaking.*interrupt/).waitFor();
    assert.ok(
      await page.evaluate(() => {
        window.utterance.onboundary({ name: "word" });
        return window.glow.sample(performance.now(), false).intensity > 0.2;
      }),
    );
    await button(/^Show voice controls$/).tap();
    assert.equal(await page.getByRole("checkbox").isChecked(), true);
    await page.evaluate(() => window.say());
    assert.equal(await page.evaluate(() => window.cancels), 1);
    assert.equal(
      await page.evaluate(() => window.glow.sample(performance.now(), true).intensity),
      0,
    );
    await page.waitForFunction(() => window.prompts.length === 2 && window.speaking);
    await page.evaluate(() => window.utterance.onend());
    await button(/Listening.*stop/).waitFor();
    assert.equal(await page.evaluate(() => window.grants), 1);
    assert.deepEqual(await page.evaluate(() => window.prompts), [
      "first part second part",
      "stop now",
    ]);
    await page.getByRole("checkbox").tap();
    await button(/Hold or tap/).waitFor();
    assert.equal(await page.evaluate(() => window.track.readyState), "ended");
    await button(/Hold or tap/).tap();
    await button(/Listening.*send/).waitFor();
    await page.evaluate(() => window.say());
    await page.waitForFunction(() => window.speaking);
    await page.evaluate(() => window.utterance.onend());
    await button(/Hold or tap/).waitFor();
    assert.equal(await page.evaluate(() => window.track.readyState), "ended");
    await page.getByRole("checkbox").tap();
    await button(/^Tap to talk$/).tap();
    await button(/Listening.*stop/).waitFor();
    await button(/^Close$/).tap();
    assert.equal(await page.evaluate(() => window.track.readyState), "ended");
    // Browser-only recognition sometimes ends immediately after permission. The
    // replacement must become ready and process speech without another tap.
    await page.reload();
    await page.evaluate(() => {
      window.nativeOnly = true;
      window.prompts = [];
      window.starts = 0;
      window.SpeechRecognition = class {
        start() {
          window.starts++;
          window.rec = this;
          this.onstart();
          if (window.starts === 1) this.onend();
        }
        stop() {}
        abort() {}
      };
    });
    await page.addScriptTag({ content: script });
    await button(/^Voice Mode$/).tap();
    await button(/^Tap to talk$/).tap();
    await page.waitForFunction(() => window.starts === 2);
    await button(/Listening.*stop/).waitFor();
    await page.evaluate(() =>
      window.rec.onresult({ results: [{ 0: { transcript: "native words" }, isFinal: true }] }),
    );
    await page.waitForFunction(() => window.prompts.length === 1);
    assert.deepEqual(await page.evaluate(() => window.prompts), ["native words"]);
    await button(/^Close$/).tap();
    console.log(device, "Chromium emulation passed");
    await page.close();
  }
} finally {
  await browser.close();
}
