# MindMeld voice · v6.5.1

## Running voice mode

Use the authenticated full-stack app on HTTPS or localhost. The static GitHub Pages client has no server functions. Apply `migrations/0022_voice_access.sql` with the normal migrator. On this branch, `npm run build` runs the migrator when `DATABASE_URL` is set. Back up a live database before deployment.

| Server setting | Purpose |
| --- | --- |
| `OPENAI_REALTIME_API_KEY` | Enables direct WebRTC voice for signed-in users. Use a server-only project key with Realtime access. The shared dev identity cannot initiate paid sessions. |
| `OPENAI_REALTIME_MODEL` | Optional. Defaults to `gpt-realtime`. Use a model supporting speech output, semantic VAD and tools. |
| `LLM_API_KEY`, `LLM_BASE_URL`, `LLM_MODEL` | Existing fallback chat and compatible audio endpoints. The default endpoint is OpenAI. |
| `LLM_STT_MODEL`, `LLM_TTS_MODEL` | Optional compatible fallback transcription and speech models. Defaults are `whisper-1` and `tts-1`. |
| `XAI_API_KEY` | Existing alternate chat and transcription fallback. Native browser speech is used for output in this configuration. |

Keep keys out of client variables. Set project usage limits before enabling Realtime. The authenticated signaling function posts the offer and configuration to the [unified WebRTC endpoint](https://developers.openai.com/api/docs/guides/realtime-webrtc/). It returns only the SDP answer. Microphone audio goes directly to OpenAI. The server sends allowed context at connection time. Without a configured provider, browser recognition and speech availability vary. An unsupported browser displays an error. A provider failure can require repeating the current utterance. Audio is never replayed to another service automatically.

On a phone, open **Voice**, choose **Continuous conversation**, and press **Tap to talk**. Opening the panel alone does not request the microphone. Wait for **Listening** before speaking. On desktop, Voice or Alt+V can start a session immediately. Tap **Listening** to stop. Unchecking continuous mode, closing the panel, or backgrounding the app releases capture.

Realtime uses [semantic turn detection](https://developers.openai.com/api/docs/guides/realtime-vad/). In continuous mode, a new phrase during the two-second pause cancels the pending reply. The provider can wait longer when the speaker sounds unfinished. Speak over the answer or tap to interrupt. Alt+C changes modes. In single-turn mode, hold the button until after speaking or tap to start and tap again to send. A very short press switches to tap operation. Changing mode or voice ends the current session. Choose Marin or Cedar before the next turn. The two existing saved voice slots map to those presets in Realtime and to Nova or Onyx on compatible fallback TTS. The device voice depends on installed voices.

## Audit and changes

| Area | Finding and resolution |
| --- | --- |
| Voice panel and graph | The panel existed only inside the brain overview. Entering a sector destroyed the session. The graph canvas now owns the panel and passes the current sector and branch. Navigation checks the server result against the live graph. |
| Session and gating | Recognition, AI calls, and full MP3 downloads used to run serially for every turn. WebRTC streams both directions with one setup exchange. The same controller handles setup, listening, thinking, speaking, interruption, fallback and teardown. Generation and recognizer identity checks reject stale callbacks. |
| Hold and iOS continuous | A fixed 3.5 s timer added dead air. Recorder transcription also blocked the next recording. Standard mode varies the pause for unfinished clauses and interim results, rotates recorders immediately and orders transcripts. Explicit Realtime turns disable automatic VAD. |
| Audio and interruption | A second energy stream could outlive the panel. A late grant could revive a closed capture. A gesture primes Web Audio and a reusable inline player. One echo-cancelled stream feeds the peer and local detector. Background, muted or ended tracks and phone interruptions stop capture. Tap to reconnect. The browser and OS select the physical speaker, headphones or Bluetooth route. |
| Output | Previously a reply could outlive the recognition turn. Local speech onset or provider speech events detach and reset playback, cancel the response and clear the provider buffer. Late events are ignored. Model completion alone does not mean playout has finished. In continuous mode the recorder keeps buffering while the app processes and speaks, so new speech can interrupt either phase. Browser-only mode interrupts on the first new non-echo transcript. |
| Audio APIs | The legacy transcription path ignored the alternate provider and failed silently. Standard mode checks provider availability and reports failed transcription. Audio overviews, dictation and note recording yield to conversation mode. |
| Data | The previous schema had no voice access flags. Context, assistant voice retrieval, routing, audio overviews, pinning and tools use the same owner-scoped policy. Previous chat and learned style are excluded from fallback voice prompts because they can contain revoked text. |

## Mobile troubleshooting

- **Connecting** means the app is still waiting for the browser or the audio service. **Listening** appears after the recorder starts, the browser recognizer signals readiness, or the Realtime channel opens.
- The header shows **Realtime**, **Recorder**, or **Browser** during capture. With a compatible transcription provider, iOS and Android prefer the recorder over native browser dictation when Realtime is unavailable. Browser-only dictation depends on the OS speech service. Granting microphone permission alone does not guarantee that service is available.
- In a foreground continuous session, silent recorder windows rotate without releasing the original stream. Short track mutes and audio context interruptions get a three-second recovery window. Persistent interruptions require another tap. Browser dictation timeouts restart with backoff. Repeated immediate failures show an error instead of silently switching off.
- The browser or installed app controls [site permission persistence](https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/getUserMedia). The app does not store permission in a cookie or keep a background recording alive. Check the microphone permission for the exact HTTPS site and the OS app if prompts recur.

## Data boundaries

Only the authenticated owner's rows with `access_policy = 'allow'` on `concepts` and `memories` qualify. The migration defaults existing and new rows to allow. Set a row to `deny` in the database to exclude it. Any other value also fails closed. A denied ancestor excludes its descendants. A memory linked to even one inaccessible branch is excluded. These fields cover voice retrieval and overviews. They do not change ordinary graph editing or text chat. End any open session after changing a policy because already transmitted context cannot be recalled.

Pin a branch from the panel while viewing it. The next session receives the active sector and allowed branch, up to 12 pins, eight nearby branches and four recent excerpts. Stored text is treated as untrusted. Every tool request is validated and rechecks the authenticated user. `search_brain` returns bounded excerpts. `navigate_branch` resolves an exact accessible name or ID. `ingest_thought` only inserts a pending review. It cannot select or overwrite a graph node. Interrupted requests may already have queued a note, so check Review before repeating a save.

## Verification

Run `npm run typecheck`, `npm run lint`, `npm test` and `npm run build` with a disposable database or no database URL. Tests exercise the real migrations in memory. Run `node scripts/voice-loopback.mjs` with Playwright Chromium installed or set `CHROME_CHANNEL=chrome` to use locally installed Chrome. This uses a local peer and fake microphone, with no provider or audio recording. Run `node scripts/voice-mobile.mjs` to exercise the actual panel using Chromium mobile profiles, synthetic microphone input, real MediaRecorder and mocked provider responses. This also simulates native recognition ending immediately after startup.

For release validation, test iPhone Safari, an installed iOS PWA, Android Chrome and an installed desktop PWA on actual devices. Check permission denial, closing during a prompt, lock and unlock, incoming calls, wired and Bluetooth routes, a slow sentence, rapid interruptions, branch navigation, a denied memory, a queued note and provider failure. Confirm the OS microphone indicator turns off after close. Check for clipped initial syllables and audible overlap.

The browser Performance timeline measures `mindmeld.voice.first-transcript` and `mindmeld.voice.first-audio` from the provider speech-stopped event or manual commit to the first transcript delta and output buffer start. These exclude endpoint detection and physical speaker delay. For continuous mode, these measurements include the intentional two-second continuation window. Subtract that window when comparing model and transport latency. Measure acoustic end-to-end latency separately. Neither local loopback nor a simulated mobile viewport establishes live latency or hardware routing.
