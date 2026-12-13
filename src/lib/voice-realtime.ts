import { TURN_PAUSE_MS } from "./voice.ts";
import type { VoiceMic } from "./voice-mic.ts";
import { startEnergyMonitor } from "./voice-energy.ts";
import type { RealtimeEvents, RealtimePort } from "./voice-session.ts";

type Call = { type: string; name: string; arguments: string; call_id: string };
type Message = {
  type: string;
  response_id?: string;
  item_id?: string;
  transcript?: string;
  delta?: string;
  response?: { id: string; status: string; output?: Call[] };
  error?: { code?: string; event_id?: string };
};
type Wire = {
  send: (data: object) => void;
  flush: () => void;
  play: () => void;
  tool: (name: string, args: unknown, signal: AbortSignal) => Promise<unknown>;
  input: (enabled: boolean) => void;
};

// Model completion and audible completion are separate events on WebRTC.
export function realtimeProtocol(wire: Wire, ev: RealtimeEvents) {
  let quiet: ReturnType<typeof setTimeout> | undefined;
  function cancelWait() {
    clearTimeout(quiet);
    quiet = undefined;
  }
  let response = "";
  let generating = false;
  let playing = false;
  let audioEnded = false;
  let transcript = "";
  let closed = false;
  let hearing = false;
  let turnEnd: number | undefined;
  let firstTranscript = false;
  let firstAudio = false;
  let latestItem: string | undefined;
  function measure(name: string) {
    if (turnEnd === undefined || typeof performance.measure !== "function") return;
    try {
      performance.clearMeasures(name);
      performance.measure(name, { start: turnEnd, end: performance.now() });
    } catch {
      /* older Safari lacks User Timing Level 3 */
    }
  }
  let pending = new AbortController();
  const calls = new Set<string>();
  const cancelled = new Set<string>();
  let sequence = 0;
  const finish = () => {
    response = "";
    playing = false;
    ev.done();
  };
  function interrupt() {
    if (closed) return;
    cancelWait();
    turnEnd = undefined;
    pending.abort();
    pending = new AbortController();
    wire.flush();
    if (response) cancelled.add(response);
    // The server may already have cancelled on speech_started. Ignore only that race.
    wire.send({
      type: "response.cancel",
      event_id: "interrupt-" + ++sequence,
      ...(response ? { response_id: response } : {}),
    });
    wire.send({ type: "output_audio_buffer.clear" });
    wire.input(true);
    generating = playing = false;
    response = "";
  }

  async function runTools(items: Call[], signal: AbortSignal) {
    const outputs = await Promise.all(
      items.map(async (item) => {
        let result: unknown;
        try {
          result = await wire.tool(item.name, JSON.parse(item.arguments), signal);
        } catch {
          result = { error: "Tool unavailable. Do not claim success." };
        }
        return {
          type: "function_call_output",
          call_id: item.call_id,
          output: JSON.stringify(result),
        };
      }),
    );
    if (closed || signal.aborted) return;
    for (const item of outputs) wire.send({ type: "conversation.item.create", item });
    wire.send({ type: "response.create" });
  }

  function receive(msg: Message) {
    if (closed) return;
    const id = msg.response_id ?? msg.response?.id;
    if (id && cancelled.has(id)) return;
    if (id && msg.type !== "response.created" && id !== response) return;
    switch (msg.type) {
      case "input_audio_buffer.speech_started":
        cancelWait();
        latestItem = msg.item_id;
        hearing = true;
        ev.speech();
        break;
      case "input_audio_buffer.speech_stopped":
        hearing = false;
        turnEnd = performance.now();
        firstTranscript = firstAudio = false;
        if (ev.continuous()) {
          // Semantic VAD commits the audio. Never double-commit it or reply mid-pause.
          cancelWait();
          quiet = setTimeout(() => {
            quiet = undefined;
            if (closed || hearing) return;
            ev.thinking();
            wire.send({ type: "response.create" });
          }, TURN_PAUSE_MS);
        } else {
          wire.input(false);
          ev.thinking();
        }
        break;
      case "input_audio_buffer.committed":
        latestItem = msg.item_id;
        break;
      case "conversation.item.input_audio_transcription.completed":
        if (msg.transcript && (!latestItem || latestItem === msg.item_id)) ev.line(msg.transcript);
        break;
      case "response.created":
        cancelWait();
        response = msg.response!.id;
        generating = true;
        transcript = "";
        playing = audioEnded = false;
        if (hearing) {
          interrupt();
          return;
        }
        wire.play();
        ev.thinking();
        break;
      case "response.output_audio_transcript.delta":
        if (!firstTranscript) measure("mindmeld.voice.first-transcript");
        firstTranscript = true;
        transcript += msg.delta ?? "";
        ev.reply(transcript);
        break;
      case "output_audio_buffer.started":
        if (!firstAudio) measure("mindmeld.voice.first-audio");
        firstAudio = true;
        playing = true;
        ev.speaking();
        break;
      case "output_audio_buffer.stopped":
        playing = false;
        audioEnded = true;
        if (!generating) finish();
        break;
      case "response.done": {
        if (!generating || !msg.response) return;
        generating = false;
        if (msg.response.status === "cancelled") {
          ev.speech();
          return;
        }
        if (msg.response.status !== "completed") return ev.fail();
        const output = msg.response.output ?? [];
        const actions = output.filter((i) => {
          if (i.type !== "function_call" || calls.has(i.call_id)) return false;
          calls.add(i.call_id);
          return true;
        });
        if (actions.length) {
          // Completion may precede playback of a short spoken tool preamble.
          response = "";
          ev.thinking();
          void runTools(actions, pending.signal).catch(() => {
            if (!closed) ev.fail();
          });
        } else if (audioEnded || (!playing && !output.some((i) => i.type === "message"))) finish();
        break;
      }
      case "error":
        if (
          msg.error?.event_id?.startsWith("interrupt-") &&
          (msg.error.code === "response_cancel_not_active" ||
            msg.error.code === "response_cancel_not_found")
        )
          return;
        ev.fail();
        break;
    }
  }
  return {
    receive,
    interrupt,
    commit() {
      if (quiet !== undefined) {
        cancelWait();
        ev.thinking();
        wire.send({ type: "response.create" });
        return true;
      }
      if (ev.continuous() && !hearing) return false;
      hearing = false;
      turnEnd = performance.now();
      firstTranscript = firstAudio = false;
      if (!ev.continuous()) wire.input(false);
      wire.send({ type: "input_audio_buffer.commit" });
      wire.send({ type: "response.create" });
      ev.thinking();
      return true;
    },
    close() {
      cancelWait();
      closed = true;
      pending.abort();
    },
  };
}

type Connection = {
  mic: VoiceMic;
  audio: HTMLAudioElement;
  offer: (sdp: string, signal: AbortSignal) => Promise<string | null>;
  tool: Wire["tool"];
  followRemote?: (ctx: AudioContext, stream: MediaStream) => () => void;
};

export function connectRealtime(opts: Connection, ev: RealtimeEvents): RealtimePort {
  const { audio, mic } = opts;
  const controller = new AbortController();
  const { signal } = controller;
  let pc: RTCPeerConnection | undefined;
  let channel: RTCDataChannel | undefined;
  let remote: MediaStream | undefined;
  let stopMonitor: (() => void) | undefined;
  let stopMeter: (() => void) | undefined;
  let playback = 0;
  const fail = () => {
    if (!signal.aborted) ev.fail();
  };
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let disconnected: ReturnType<typeof setTimeout> | undefined;
  function flush() {
    ++playback;
    audio.muted = true;
    audio.pause();
    audio.srcObject = null;
    audio.removeAttribute("src");
    audio.load();
  }
  function play() {
    if (!remote || signal.aborted || audio.srcObject === remote) return;
    const token = ++playback;
    audio.srcObject = remote;
    audio.muted = false;
    void audio.play().catch(() => {
      if (token === playback) fail();
    });
  }
  const protocol = realtimeProtocol(
    {
      send: (data) => {
        if (signal.aborted) return;
        try {
          if (channel?.readyState !== "open") return fail();
          channel.send(JSON.stringify(data));
        } catch {
          fail();
        }
      },
      flush,
      play,
      tool: opts.tool,
      input: (enabled) => {
        for (const sender of pc?.getSenders() ?? [])
          if (sender.track) sender.track.enabled = enabled;
      },
    },
    ev,
  );

  async function open() {
    const peer = (pc = new RTCPeerConnection());
    const dc = (channel = peer.createDataChannel("oai-events"));
    dc.onopen = () => {
      clearTimeout(timeout);
      if (!signal.aborted) ev.ready();
    };
    dc.onerror = dc.onclose = fail;
    dc.onmessage = (e) => {
      try {
        protocol.receive(JSON.parse(e.data));
      } catch {
        fail();
      }
    };
    peer.onconnectionstatechange = () => {
      clearTimeout(disconnected);
      if (peer.connectionState === "disconnected") disconnected = setTimeout(fail, 4000);
      if (["failed", "closed"].includes(peer.connectionState)) fail();
    };
    const { stream, analyser, ctx } = await mic.open();
    if (signal.aborted) return;
    peer.ontrack = (e) => {
      if (signal.aborted) return;
      remote = e.streams[0] ?? new MediaStream([e.track]);
      stopMeter?.();
      stopMeter = opts.followRemote?.(ctx, remote);
      e.track.onended = fail;
      play();
    };
    timeout = setTimeout(fail, 12000);
    peer.addTrack(stream.getAudioTracks()[0], stream);
    stopMonitor = startEnergyMonitor(analyser, () => ev.continuous() && ev.isSpeaking(), ev.speech);
    const offer = await peer.createOffer();
    if (signal.aborted) return;
    await peer.setLocalDescription(offer);
    if (signal.aborted) return;
    const answer = await opts.offer(offer.sdp!, signal);
    if (signal.aborted) return;
    if (!answer) return fail();
    await peer.setRemoteDescription({ type: "answer", sdp: answer });
  }
  void open().catch((error) => {
    if (!signal.aborted) ev.fail(error?.name === "NotAllowedError");
  });
  return {
    interrupt: protocol.interrupt,
    commit: protocol.commit,
    close() {
      if (signal.aborted) return;
      controller.abort();
      clearTimeout(timeout);
      clearTimeout(disconnected);
      protocol.close();
      stopMonitor?.();
      stopMeter?.();
      flush();
      channel?.close();
      pc?.close();
      remote?.getTracks().forEach((track) => track.stop());
      // Session owns the mic. A recorder downgrade reuses its already granted stream.
    },
  };
}
