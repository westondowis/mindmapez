import assert from "node:assert/strict";
import test from "node:test";
import { VoiceGlow, speechLevel } from "./voice-glow.ts";

test("the envelope ignores noise, compresses speech and respects the playback window", () => {
  const samples = Float32Array.of(0.002, -0.001, 0.04, -0.04, 1);
  assert.equal(speechLevel(samples, 0, 2), 0);
  assert.equal(speechLevel(samples, 5, 5), 0);
  const soft = speechLevel(samples, 2, 4);
  assert.ok(soft > 0.2 && soft < 1);
  assert.equal(speechLevel(samples), 1);
});

test("native speech starts a new wave on a word without cutting the previous wave short", () => {
  const glow = new VoiceGlow();
  glow.sentence("First word.", 0);
  assert.equal(glow.sample(0, false).intensity, 0);
  glow.setPlaying(true);
  glow.word(10);
  assert.equal(glow.sample(10, false).wave, 0);
  const peak = glow.sample(80, false).intensity;
  glow.sample(180, false);
  assert.ok(glow.sample(260, false).intensity < peak);
  glow.word(270);
  const next = glow.sample(270, false);
  assert.equal(next.wave, 0);
  assert.equal(next.prior, 0.65);
  glow.setPlaying(false);
  glow.word(300);
  for (let t = 300; t <= 900; t += 50) glow.sample(t, false);
  assert.equal(glow.frame.intensity, 0);
});

test("engines without boundary events use sentence starts and estimated words", () => {
  const glow = new VoiceGlow();
  glow.setPlaying(true);
  glow.sentence("Hi there", 0);
  assert.equal(glow.sample(0, false).wave, 0);
  assert.ok(glow.sample(210, false).wave > 0);
  assert.equal(glow.sample(250, false).wave, 0);
  glow.sentence("Again.", 700);
  assert.equal(glow.sample(700, false).wave, 0);
  assert.equal(glow.sample(700, true).intensity, glow.sample(900, true).intensity);
  assert.equal(glow.frame.wave, 1);
  glow.setPlaying(false);
  assert.equal(glow.sample(920, true).intensity, 0);
});

test("remote speech is analysed passively only during playback and detached on close", () => {
  const glow = new VoiceGlow();
  const remote = {} as MediaStream;
  let reads = 0,
    disconnects = 0;
  const analyser = {
    getFloatTimeDomainData(data: Float32Array) {
      reads++;
      data.fill(0.16);
    },
    disconnect() {
      disconnects++;
    },
  };
  const stop = glow.followRemote(
    {
      createAnalyser: () => analyser,
      createMediaStreamSource(stream: MediaStream) {
        assert.equal(stream, remote);
        return {
          connect(node: unknown) {
            assert.equal(node, analyser);
          },
          disconnect() {
            disconnects++;
          },
        };
      },
    } as unknown as AudioContext,
    remote,
  );
  assert.equal(glow.sample(0, false).intensity, 0);
  assert.equal(reads, 0);
  glow.setPlaying(true);
  assert.ok(glow.sample(110, false).intensity > 0.5);
  glow.setPlaying(false);
  glow.sample(200, false);
  assert.equal(reads, 1);
  stop();
  assert.equal(disconnects, 2);
  glow.setPlaying(true);
  glow.sample(300, false);
  assert.equal(reads, 1);
});

test("clip pulses follow the element playback position, including pauses", async () => {
  const glow = new VoiceGlow();
  const audio = { paused: false, muted: false, ended: false, currentTime: 0 };
  const stop = glow.followClip(
    audio as HTMLAudioElement,
    "data:audio/mpeg;base64,AA==",
    "Hi there",
  );
  glow.setPlaying(true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(glow.sample(0, false).wave, 0);
  audio.paused = true;
  audio.currentTime = 0.24;
  glow.sample(180, false);
  assert.ok(glow.sample(360, false).wave > 0);
  audio.paused = false;
  assert.equal(glow.sample(380, false).wave, 0);
  stop();
  glow.setPlaying(false);
  assert.equal(glow.sample(400, true).intensity, 0);
});
