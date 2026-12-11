# Local speech-to-speech integration with the Pi Durable proxy

**Revised:** 2026-12-11 · **Status:** reviewed plan; implementation and runtime verification pending.

This revision applies a gap analysis using the brainstorming skill and the checked-out source. It authorizes no installation, model download, service launch, or test execution. Commands and checks below describe future implementation work.

## Intent and scope

Provide hands-free spoken questions and answers on the Apple M2 with 8 GB unified memory. Run speech-to-speech's microphone client and local Realtime server together, use Silero VAD and Smart Turn for turn detection, Parakeet TDT for local transcription, Kokoro for local speech, and the existing Pi Durable text proxy for reasoning and gateway-owned You.com search tools.

The integration delivers ordinary questions, contextual follow-ups within the running voice session, web search, and interruption. The earlier requirement to discuss uploaded files and URLs remains a separate product requirement: this proxy currently accepts text messages and has no document upload, source library, retrieval index, or exact document citation API. Search/extraction tools do not implement that document workflow. Do not claim completion of the earlier document-discussion objective from this integration alone.

Planning defaults selected by this review: English, one pipeline, Kokoro, speaker echo cancellation enabled, streaming Chat Completions, and bounded in-memory voice history. These are engineering proposals, not newly recorded user preferences. Phonon is a separately measured fallback. Real-time interruption replaces the older push-to-talk flow for this integration.

## Evidence and architecture

The review read this plan in full, the root README and gateway source, and the checked-out speech-to-speech configuration loader, CLI, configured runtime, Chat Completions/base handlers, argument classes, package metadata, and echo-cancellation guide. No inference about a currently running gateway, installed environment, available free model, or connected MCP service is treated as verified.

Relevant repository evidence:

| Source | What it establishes |
|---|---|
| `speech-to-speech/src/speech_to_speech/config.py` | Scalar environment references use `{env: NAME}`; `${NAME}` strings are literal. |
| `speech-to-speech/src/speech_to_speech/cli.py` | File mode accepts only `--file` and `--name`; audio flags must go in YAML. |
| `speech-to-speech/src/speech_to_speech/arguments_classes/responses_api_language_model_arguments.py` | Timeout field is `responses_api_request_timeout_s`; it bounds waits for data, not the entire turn. |
| `speech-to-speech/src/speech_to_speech/LLM/chat_completions_language_model.py` | Requests send history and usage-enabled SSE, without a stable proxy conversation header or `user` key. Warmup and compaction also make requests. |
| `speech-to-speech/src/speech_to_speech/LLM/base_openai_compatible_language_model.py` | Requests use interruptible streams, read/connect timeouts, SDK retry policy, and a provider-failure fallback. |
| `speech-to-speech/src/speech_to_speech/configured_runtime.py` | YAML config controls the loopback server, client, selected stages, and Mac presets. |
| `gateway/src/openai-proxy.ts`, root `README.md` | Model IDs must match; client tools/media are rejected; no conversation key means a new durable conversation per request; disconnect/timeout aborts active work. |
| `gateway/src/index.ts`, `gateway/src/mcp-youcom.ts` | Gateway registers MCP tools internally; connection failure can leave text service available without search. |
| `speech-to-speech/pyproject.toml`, `uv.lock` | Python baseline and platform-specific dependencies must be checked against the current checkout and lock. |

```mermaid
flowchart LR
  subgraph Mac[Mac — local services]
    A[Microphone and speakers\nAEC, playback and interruption]
    R[Local Realtime server\n127.0.0.1:8765]
    V[Silero + Smart Turn\nParakeet transcription]
    C[Chat Completions client\nvoice session text history]
    T[Kokoro TTS]
    G[Pi Durable proxy\n127.0.0.1:8310/v1]
    D[(SQLite request conversations)]
    A <-->|Realtime audio and events| R
    R --> V --> C
    C -->|text history, bearer key| G
    G -->|SSE answer text| C
    C --> T --> R
    G <--> D
  end
  G <-->|prompts and tool results| B[Configured reasoning provider]
  G <-->|search queries, selected URLs, results| M[You.com MCP]
```

The Realtime protocol is served locally by speech-to-speech. Pi Durable receives text Chat Completions requests; it is not an audio or Realtime endpoint. Audio stays on the local speech path. The gateway forwards submitted text history and tool context to the configured reasoning provider. Search queries and selected URLs reach You.com; setup can download model assets from their hosts. Keyless search still uses an external service. Operational logs omit transcripts by default, but SQLite and an interactive transcript can contain conversational content.

## Approaches and selected integration boundary

| Approach | Trade-off and decision |
|---|---|
| Configuration-led integration — proposed baseline | Existing client owns voice history and sends it on each request. Lowest change cost; no stable cross-request durable voice identity or restart continuation. Selected for this plan's initial integration, with narrowly scoped compatibility repairs if a transport gate fails. |
| Add a stable proxy-session adapter | Add a per-voice-session key to actual turn requests, isolate warmup/compaction, and reconcile interrupted/truncated history. Enables durable mapping but requires handler changes and regression/evaluation work. Follow-on if restart continuity is required. |
| Move speech orchestration into the gateway | Makes gateway own audio/session lifecycle; requires a new audio contract and duplicates existing speech runtime responsibilities. Outside this integration. |

Do not manufacture a constant global conversation key. For the baseline, speech history provides follow-ups only while that voice session is alive. Each unkeyed proxy request creates its own durable conversation; retaining SQLite does not automatically restore the voice client's history. This differs from the archived plan's resume-admitted-turn policy. A dropped HTTP stream aborts its active proxy turn. A gateway restart or process exit is an explicit failure/restart case; no automatic speech replay is promised.

## Gap register and applied fixes

All fixes in this table are applied as plan requirements; product implementation remains pending.

| ID | Priority | Gap or finding | Fix in this revision |
|---|---|---|---|
| G01 | P0 | `${PROXY_API_KEY}` would be sent literally. | Use scalar `{env: PROXY_API_KEY}` and validate missing-variable failure. |
| G02 | P0 | Timeout YAML field does not exist. | Use `responses_api_request_timeout_s: 60`. |
| G03 | P0 | `local -f ... --echo-cancellation` is rejected in file mode. | Put audio settings under `runtime.client`; launch using file/name only. |
| G04 | P0 | Hardcoded model differs from current example configuration. | Resolve `SPEECH_BRAIN_MODEL` from the model actually served; verify authenticated `/v1/models`. |
| G05 | P1 | Plan assumes a running gateway and available search. | Separate process, model, authentication, reasoning, and MCP readiness checks. |
| G06 | P1 | Gateway profile, voice disablement, build, and launch ownership are absent. | Specify live/fake prerequisites, `VOICE_PROVIDER=none`, build gate, two processes and shutdown. |
| G07 | P1 | Python 3.11 and abundant memory are asserted from historical observations. | Treat 3.11 as a proposed baseline; require locked dependency resolution and measured memory. |
| G08 | P1 | Platform-specific Kokoro assets and fallback readiness are missing. | Pin compatible model/voice assets, describe Mac dependencies, and validate Phonon separately. |
| G09 | P1 | Smart Turn/download readiness is implicit. | Explicitly enable it; inventory models and cache paths and define missing-asset behavior. |
| G10 | P1 | A 60-second idle timeout is treated as a total deadline. | Distinguish connect/read waits, SSE heartbeats, retries, and the gateway's total deadline. |
| G11 | P1 | SDK retries can repeat unkeyed requests and search calls. | Document replay risk, bound outage recovery tests, and prohibit claiming exactly-once effects. |
| G12 | P1 | Voice history is mistaken for durable proxy-session continuity. | Define client-owned history and fresh per-request proxy conversations; separate future session adapter. |
| G13 | P1 | Earlier resume-on-disconnect design conflicts with current proxy. | State abort-on-disconnect/timeout and no automatic voice restart recovery. |
| G14 | P1 | Tool ownership could cause rejected requests or duplicate execution. | Leave client tools empty; execute all search tools inside the gateway. |
| G15 | P1 | Speaker AEC lacks audio constraints and device checks. | Match send/receive rates, avoid mic-blocking with AEC, and test speakers/headphones separately. |
| G16 | P1 | Barge-in is checked only for silence at the speaker. | Verify stream closure, proxy abort, stale audio fencing, history truncation, and next-turn recovery. |
| G17 | P1 | SSE errors, usage-only chunks, and partial answers lack a contract; the current parser only warns on missing finish reason. | Add compatibility checks and a conditional parser/consumer repair so truncated output is never committed as a completed answer. |
| G18 | P1 | Whole-root environment export exposes provider credentials to speech runtime. | Export only client credentials/model; gateway loads its own root environment. |
| G19 | P1 | External data flow, transcript exposure, and storage retention are unclear. | Disclose history/search destinations, keep transcript logging off, and document retention/cleanup. |
| G20 | P1 | Timing and memory success criteria are absent. | Define provisional per-stage measurements, a ten-turn run, and explicit acceptance/fallback gates. |
| G21 | P1 | Automatic text service availability could be mistaken for grounded search success. | Require discovered tools and observed invocation; report search failure without fabricated results. |
| G22 | P2 | Speech prompt and sentence batching are left at generic defaults. | Configure useful concise English answers, source attribution, no invented search, and one-sentence batching. |
| G23 | P1 | Manual-only checks do not prove configuration or transport compatibility. | Add offline parser checks and fake HTTP/SSE integration cases before live audio checks. |
| G24 | P1 | The broader file/URL discussion objective could be falsely considered delivered. | Record the missing ingestion/retrieval layer as a separate prerequisite for that product outcome. |

## Planned changes and order

### 1. Record prerequisites without replacing the existing environment

At implementation time, record the gateway and speech checkout revisions, lockfile versions, macOS/architecture, available disk and memory, audio devices, and chosen assets. Use CPython 3.11 initially because the local README recommends it. The earlier `pathtools`/Python 3.12 failure is historical and must not be represented as a reproduced current failure or a universal requirement. The current package permits newer Python versions, while its Mac Kokoro guide narrows the supported combination.

The checked-out project requires a compatible uv version (currently metadata says at least 0.13.4). Use its lock and isolate its environment. Future setup command, from `speech-to-speech/`:

```sh
uv sync --locked --python 3.11 --extra kokoro
```

If the lock cannot resolve that interpreter/extra, capture the dependency cause before selecting a new interpreter or changing the lock. Record any approved lock change; do not silently upgrade packages. On Darwin the Kokoro extra includes phonemizer/English support packages while MLX audio is in base dependencies; installing the non-Darwin `kokoro` package alone is not the Mac setup recipe. Verify any native audio/phoneme dependency from the checked-out backend instructions before adding system packages.

Inventory Silero, Smart Turn v3.2, the Mac Parakeet checkpoint, Kokoro model and selected voice/phoneme assets. Record exact downloaded revisions/checksums and cache locations after successful provisioning. First-run downloads and compilation are separate from warm timings. Missing Smart Turn must give an actionable failure or an explicitly documented opt-out; it must not silently change turn detection. Phonon requires its own extra, checkpoint, voice, and CPU benchmark before it is an available fallback.

### 2. Prepare the gateway and model contract

Keep the existing text gateway on `127.0.0.1:8310`, with `VOICE_PROVIDER=none` so it does not load the archived Omni sidecar. For real reasoning use `PROFILE=live`, a valid configured provider endpoint and key, and a provider-supported `BRAIN_MODEL`. Do not assume the previously proposed free model exists or is available today. The model advertised by authenticated `GET /v1/models` must exactly match the speech setting.

Use separate credentials: `PROXY_API_KEY` authenticates the speech client locally; `BRAIN_API_KEY` belongs only to the gateway. Require a nonempty local bearer credential for this integration even though the gateway can run without one. Keep both services on loopback. `BRAIN_THINKING_LEVEL` is configured at the gateway and must suit the selected model; client `reasoning_effort` is accepted and ignored by this proxy.

Build the gateway using the locked package workflow before launch; do not assume `gateway/dist` matches source. The future runbook uses repository-root `node gateway/dist/index.js`; the gateway already loads the root `.env`, with shell environment taking precedence. Give one operator ownership of that process and its SQLite writer. Keep the speech Realtime port at 8765, distinct from the proxy port. If either port is busy, identify its owning service before changing anything.

For search, confirm successful MCP discovery and tool names at startup and observe an actual tool invocation in a controlled query. MCP connection warnings are not search readiness. Use the configured endpoint; report unavailable or rate-limited search clearly. Never imply that keyless means offline, unlimited, or guaranteed availability. Keep client `tool_module` absent and `tools: []` because this gateway rejects client tool declarations and tool message roles.

### 3. Add a validated speech configuration

Future file: `speech-to-speech/configs/pi-durable.yaml`. This plan does not create that runtime file. Resolve it with the checked-out loader before constructing models. The model variable is explicitly supplied from the model observed on the gateway; it is not automatically copied from the root `.env`.

```yaml
schema_version: 1

runtime:
  log_level: info
  log_transcripts: false
  server:
    host: 127.0.0.1
    port: 8765
  client:
    echo_cancellation: true
    send_rate: 16000
    recv_rate: 16000
    block_mic_during_playback: false
    interrupt_response: true
    tools: []
    print_json: false
    verbose: false

blocks:
  vad:
    kind: vad
    backend: silero
    settings:
      smart_turn: true
  stt:
    kind: stt
    backend: parakeet-tdt
  llm:
    kind: llm
    backend: chat-completions
    settings:
      model_name: {env: SPEECH_BRAIN_MODEL}
      responses_api_base_url: http://127.0.0.1:8310/v1
      responses_api_api_key: {env: PROXY_API_KEY}
      responses_api_stream: true
      responses_api_request_timeout_s: 60
      chat_size: 12
      compact_history: false
      stream_batch_sentences: 1
      init_chat_prompt: >-
        Answer in clear, concise English suited to speech. Use a few sentences
        when needed. For current facts, use available gateway search tools and
        attribute the sources. Say when search fails or evidence is missing.
  tts:
    kind: tts
    backend: kokoro
    settings:
      kokoro_device: mps
      kokoro_voice: bm_fable
      kokoro_lang_code: b

pipelines:
  pi-durable:
    num_pipelines: 1
    options:
      mac_optimal_settings: true
    stages:
      vad: vad
      stt: stt
      llm: llm
      tts: tts
```

Explicit stage selections keep the Mac preset from selecting a local LLM or Qwen TTS. Record effective resolved backends before acceptance without dumping secret-bearing settings. History is limited to 12 interactions for the initial integration. Disabling background compaction avoids hidden summarization calls during the baseline; earlier turns can be evicted. A future compaction or durable-session change needs its own history tests.

For headphones change `runtime.client.echo_cancellation` to false in a separate documented profile or edited YAML. File mode does not accept `--echo-cancellation` overrides. With speakers, keep matched 16 kHz input/output and do not enable microphone blocking at the same time. AEC quality depends on devices, volume and room conditions; verify user speech remains detectable while speech playback is active.

### 4. Document secure launch, deadlines, and shutdown

Future root README update: document gateway and speech setup separately, exact working directories, model/cache preparation, selective environment injection, expected readiness output, troubleshooting and shutdown. Do not `source` and export the entire root `.env` into the speech process: it contains the reasoning-provider credential and treats file contents as shell code. Supply only `PROXY_API_KEY` and `SPEECH_BRAIN_MODEL` to speech through a private shell/session or credential loader, without printing them or putting secrets in command history. Explain that a missing environment reference is a configuration error.

Future speech command from `speech-to-speech/`, after selective environment setup:

```sh
uv run --locked speech-to-speech local -f configs/pi-durable.yaml --name pi-durable
```

No runtime flags follow the file selection. A generic `local -h` check alone does not verify file-mode behavior. Use offline config parsing/resolution to check the selected definition, environment references, field names and client settings.

Initial timeout contract: client read-idle budget 60 seconds, client connect cap 10 seconds as implemented in the handler, proxy total request budget 180 seconds (`PROXY_REQUEST_TIMEOUT_MS=180000`). Gateway SSE comment heartbeats are scheduled at about 10 seconds while a stream is open; they can keep read-idle timers alive even when no answer token exists. They are not answer tokens and do not remove the proxy deadline. The selected SDK's retries may multiply waits and create new unkeyed requests; warmup uses a separate retry policy. Measure failure time with a stub and record the actual bound, including retry backoff. Do not claim that a 60-second setting caps the entire turn. If a strict shorter end-to-end deadline or no-retry policy is required, add that explicit client change before acceptance.

For the initial unchanged retry policy, up to three 180-second attempts can consume roughly 540 seconds plus backoff. Use 600 seconds as the provisional failure ceiling to verify with the pinned client; the desired 240-second user-response target requires a separate explicit retry/deadline change if measurements exceed it. Record that limitation in the runbook rather than implying the target follows from the YAML timeout. Any reduced bound must cover retries, not only one gateway request.

Conditional compatibility repair: `speech-to-speech/src/speech_to_speech/LLM/chat_completions_language_model.py` currently warns on a missing terminal finish reason and can flush partial text; the base consumer can then treat iteration ending as success. If the fake truncated-stream gate confirms this path, the implementation owner must repair terminal-state handling in that parser and, if needed, `base_openai_compatible_language_model.py`. Preserve already heard speech as partial output, prevent a successful history commit for the incomplete answer, emit one failure terminal, and allow a new turn. Add regression coverage in `speech-to-speech/tests/test_chat_completions_backend.py` and the appropriate Realtime cancellation tests, and run the required tool-conversation eval comparison. This bounded compatibility work is part of integration acceptance; it does not authorize executing implementation during this plan review.

On interruption, stop old playback promptly, cancel the corresponding generation, close its upstream stream, and let the proxy abort active work. Discard late audio/text events and preserve only the heard portion in voice history as supported by the client. An external search already dispatched may finish even after local cancellation. Do not promise exactly-once searches or provider work. If history changed due to truncation, an eventual keyed adapter must handle the proxy's history-divergence behavior rather than silently attaching the next question to an old run.

On timeout or provider failure, end the response, emit a short failure indication, and allow the next user turn. Partial speech already heard cannot be undone; it must not be labeled a fully completed answer. Terminal-side transcript/source output is the inspectable record; this integration adds no browser citation viewer. Use Ctrl+C to stop speech first, release audio streams, cancel pending requests and close the local server; stop the gateway through its owning terminal afterward. Restart requires a new voice session. Record how to archive/delete integration-created SQLite records using an agreed retention procedure; do not delete shared production history as test cleanup.

## Future verification and acceptance

These are checks to perform during implementation, not results of this document review. Use synthetic speech/text for fake and provider checks. No setup, CLI, model or test commands were executed for this revision.

| Gate | Required check and acceptance evidence |
|---|---|
| Static configuration | Offline `load_config` then `resolve_config` with synthetic environment values selects one pipeline, correct timeout, matched rates, empty client tools, and explicit backends. Missing key/model references and unknown setting names fail without exposing values. Prove `${...}` is not used. |
| Reproducible setup | Locked Python 3.11/Kokoro sync and gateway locked build succeed on the target Mac; record interpreter, revisions, lockfiles, assets, devices and disk use. No local LLM or archived sidecar is loaded. |
| Local proxy contract | Authenticated model discovery; exact model completion; missing/wrong bearer rejection; wrong-model rejection; invalid media/client-tools rejection; loopback binding. Check existing gateway fake tests before changing code. |
| Fake SSE compatibility | Stub delayed text and keepalive comments, `choices: []` usage chunk, finish reason and `[DONE]`; verify answer text only reaches TTS. Cover HTTP 401/404/429/5xx, malformed/truncated stream, terminal SSE error, idle timeout and total deadline. No failure leaves response state stuck; next turn succeeds. |
| History and retries | Three dependent follow-ups use voice history; warmup and expired/history-evicted context do not contaminate it. Verify fresh proxy conversations without a key, retry count, failure-time bound and restart loss of voice context. If adapter work is added, isolate sessions and warmup/compaction and test history divergence. |
| Microphone and audio | Permission denied, missing/disconnected input/output device and port conflict give actionable errors. Verify expected words on at least five controlled English utterances, proper playback rates and device release after Ctrl+C. |
| Live reasoning | Warmup and ordinary spoken question succeed with the served model. Confirm only transcribed text/history enters the proxy; no audio or media content is forwarded. |
| Live search | Discover tools, ask a dated question, observe gateway-owned search, and inspect source URLs in the text output and understandable spoken attribution. Verify tool outage/rate limit produces an honest failure; availability of text service alone does not pass. |
| Interruption | Test during delayed search, answer streaming, and TTS playback. New speech stops old playback, closes the old stream, causes appropriate abort handling, fences late output and enables the next question. Repeat rapidly and with false barge-in; test headphones and speakers. |
| Resource and latency | Separately record cold download/load and warm turn-end detection, STT, proxy first text, tool work, first TTS audio and playback start. Run ten warm turns including a search and long response. Record combined process memory, system pressure and swap growth. |
| Privacy and cleanup | Logs and config diagnostics contain no keys or transcripts by default. Speech process lacks `BRAIN_API_KEY`; verify loopback listeners, gateway-only search tool ownership and disclosed external requests. Inspect local persisted text and apply the agreed test retention procedure. |
| Conditional source changes | If future implementation changes history, prompts, tool handling or LLM backend code, follow `speech-to-speech/AGENTS.md`: compare tool-use conversation evals against its baseline using `docs/vibe-checks.md`. A plan-only edit does not run those evals. |

Provisional release criteria selected by this review: at least four of five controlled English utterances have the expected meaning, with failures investigated; no stale audio, stuck responses, or crashes across ten warm turns; warm ordinary questions start playback within 5 seconds at p50 and 10 seconds at p95; search turns either answer or report failure within the verified 600-second failure ceiling including retries. The preferred 240-second limit requires an explicit retry/deadline repair if unmet; it is not a claim about the unchanged client. With only ten observations report individual timings and observed percentiles; this is an engineering smoke threshold, not a population guarantee. Require no sustained red memory pressure, no OOM, and less than 512 MiB additional swap growth during the ten-turn run after warmup. These thresholds require target-machine evidence and may be adjusted explicitly with measurements. If they fail, measure reduced concurrency/Smart Turn cost or the separate Phonon fallback before accepting the integration; do not declare 8 GB sufficient from model size alone.

## End-to-End Integration Test Plan (After Verification Gates)

Once all offline, fake-SSE, and unit gates pass, run the real-life end-to-end integration in two steps:

1. **Automated Real-Audio End-to-End Test (against live `gateway/` + `speech-to-speech serve`)**
   - Ensure the Pi Durable gateway is running (`http://127.0.0.1:8310/v1`) with `PROFILE=live`, `VOICE_PROVIDER=none`, OpenRouter, and You.com MCP (`you-search`, `you-extract`, `you-discover`) connected.
   - Start `speech-to-speech serve -f configs/pi-durable.yaml --name pi-durable` (with only `PROXY_API_KEY` and `SPEECH_BRAIN_MODEL` exported) so the exact same Silero VAD → Smart Turn v3.2 → Parakeet TDT → `chat-completions` → Kokoro TTS pipeline listens on `ws://127.0.0.1:8765/v1/realtime`.
   - Drive a Python WebSocket Realtime test client that streams real synthesized 16 kHz PCM speech (via macOS `say` converted to PCM16) over `input_audio_buffer.append` and asserts:
     - **Turn 1 (Ordinary reasoning)**: Transcribed cleanly by Parakeet TDT → answered by OpenRouter via `gateway/` → Kokoro returns playable `response.output_audio.delta` frames.
     - **Turn 2 (Follow-up context)**: References Turn 1 via voice-session history → accurate contextual reply.
     - **Turn 3 (Live You.com MCP search)**: Spoken query (*"Search the web for..."*) → `gateway/` invokes `you-search` → grounded spoken audio response.
     - **Turn 4 (Barge-in interruption)**: Stream a new spoken utterance mid-TTS playback → `response.output_audio.delta` stops, SSE stream closes, `gateway/` aborts the active Pi Durable turn, and Turn 5 succeeds cleanly.
   - Record per-stage latencies (VAD/Smart Turn, STT, first SSE token, tool time, first TTS audio) and Mac memory/swap impact.

2. **Live Mic & Speaker Handoff (`speech-to-speech local`)**
   - Stop the `serve` test process and launch `uv run --locked speech-to-speech local -f configs/pi-durable.yaml --name pi-durable` so you can talk directly through your Mac microphone and speakers (`echo_cancellation: true`).

## Remaining implementation decisions

1. Record the model actually available through the configured gateway and its search/tool capability; the old hardcoded free model is not a release dependency.
2. Pin working STT/TTS/VAD/turn-detection assets and record storage and memory measurements on this Mac.
3. Decide whether the initial session-only voice continuity is sufficient before claiming durable voice recovery. Stable session mapping, process restart history restore, and full document/URL ingestion remain separately scoped work.
4. Establish local text-history retention and agree any threshold changes from measured evidence. Speaker/headphone choice is a run-profile setting, so it does not block this plan revision.
