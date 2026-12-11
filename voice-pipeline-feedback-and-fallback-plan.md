# Implementation Plan (v2): Fallback Model Support & Numbered End-to-End Step Feedback

**Status:** Draft v2 for review — incorporates gap-analysis hardening (no code changes or installations executed).

## Goal Description
Address the two issues observed during the live voice session while hardening state management, latency budgets, cancellation, and log safety:

1. **Fallback Model & Resilient Retries (`gateway/`)**: Prevent transient OpenRouter free-tier errors (`502 retry_aborted_stream`, `429`, upstream resets) from breaking a voice turn by:
   - Classifying upstream errors explicitly (fail-fast vs. primary retry vs. immediate fallback).
   - Allowing `pi-durable` retries only while no text has been streamed (`sentLength === 0`) and no irreversible tool calls have been committed (`toolCallsCommitted === 0`), or resuming safely from persisted tool state.
   - Configuring an optional fallback model (`BRAIN_FALLBACK_MODEL` in `.env`) with strict per-attempt timeouts, client-disconnect cancellation (`AbortController`), and automatic restoration of the primary model after the turn settles.
2. **Numbered End-to-End Step Feedback (On-Screen + Rotating Logger)**: Emit clear, correlated, numbered step-by-step progress (`[Step 1/10]`–`[Step 10/10]`) to **both the terminal screen and rotating structured log files** across `speech-to-speech` and `gateway/`, correlated via `X-Turn-Id`, with milestone-based streaming updates and strict secret/PII redaction.

```mermaid
flowchart TD
    S1["Step 1/10: VAD Speech Start (Silero) — mint turn_id"] --> S2["Step 2/10: Speech End & Smart Turn v3.2"]
    S2 --> S3["Step 3/10: STT Transcription (Parakeet TDT)"]
    S3 --> S4["Step 4/10: POST /v1/chat/completions (X-Turn-Id)"]
    S4 --> S5["Step 5/10: Gateway Auth, Flush SSE Headers & Pi Durable Admission"]
    S5 --> S6["Step 6/10: Primary Model Call (OpenRouter + TTFT Timeout)"]
    S6 -- "502/503/504 (sentLength==0 & toolCallsCommitted==0)" --> S6R["Step 6a: Primary Retry (up to MAX_PRIMARY_RETRIES)"]
    S6 -- "429 / Timeout / Primary Exhausted" --> S6F["Step 6b: Fallback Model (BRAIN_FALLBACK_MODEL)"]
    S6R -- "Retry Exhausted" --> S6F
    S6 --> S7["Step 7/10: You.com MCP Tools (executed or skipped)"]
    S6R --> S7
    S6F --> S7
    S7 --> S8["Step 8/10: First SSE Delta Streamed to speech-to-speech"]
    S8 --> S9["Step 9/10: Kokoro TTS First Audio Chunk"]
    S9 --> S10["Step 10/10: Playback & Turn Settlement (Restore Primary Model)"]
    S6 -. "Barge-in / Client Disconnect" .-> SC["[Cancelled] Abort In-Flight Calls & Close Turn"]
    S6F -. "Barge-in / Client Disconnect" .-> SC
```

---

## Configuration via `.env` (`.env.example`)
Add optional fallback model, latency budget, and step-logging controls to `.env.example` (never hardcoding keys):

```dotenv
# Optional fallback model on OpenRouter if BRAIN_MODEL fails transiently.
# Must support streaming and tool calling (e.g., google/gemini-2.5-flash, openai/gpt-4o-mini).
# Ignored if unset, empty, or identical to BRAIN_MODEL.
BRAIN_FALLBACK_MODEL=google/gemini-2.5-flash

# Resilience & voice latency budgets
BRAIN_PRIMARY_TIMEOUT_MS=8000
MAX_PRIMARY_RETRIES=1

# Step-by-step end-to-end feedback (console + rotating file logger)
ENABLE_STEP_FEEDBACK=true

# Keep user transcripts, prompts, and MCP search queries redacted in logs by default
LOG_TRANSCRIPTS=false
```

---

## Proposed Changes

### 1. Gateway Fallback Model, Error Classification & SSE Lifecycle (`gateway/`)

#### [MODIFY] [gateway/src/config.ts](gateway/src/config.ts)
- Parse optional `BRAIN_FALLBACK_MODEL` (trimmed string; ignore if empty or equal to `BRAIN_MODEL`) into `BrainConfig.fallbackModel`.
- Parse `BRAIN_PRIMARY_TIMEOUT_MS` (default `8000`), `MAX_PRIMARY_RETRIES` (default `1`), `ENABLE_STEP_FEEDBACK` (default `true`), and `LOG_TRANSCRIPTS` (default `false`).
- Redact `BRAIN_API_KEY`, `PROXY_API_KEY`, and `YOU_API_KEY` in `describeConfig`.

#### [MODIFY] [gateway/src/brain.ts](gateway/src/brain.ts)
- Guard fallback registration with `if (config.fallbackModel?.trim() && config.fallbackModel !== config.model)`.
- Register `BRAIN_FALLBACK_MODEL` alongside `BRAIN_MODEL` in the `brain` provider's `models` array in `createLiveBrain()` with explicit `pi-ai` capability metadata (streaming + tool calling enabled).

#### [MODIFY] [gateway/src/openai-proxy.ts](gateway/src/openai-proxy.ts)
- **Turn Correlation**: Read incoming `X-Turn-Id` header (falling back to a generated UUID for direct non-pipeline callers) and pass it through all step logs for the request.
- **SSE Lifecycle & Keepalives**:
  - Flush `200 OK` with `Content-Type: text/event-stream` upfront once admission succeeds.
  - Emit periodic SSE keepalive comments (`: keepalive\n\n`) while waiting on primary retries, fallback execution, or slow MCP tool calls so the Python HTTP client never hits a read timeout.
  - If both primary and fallback fail (or an unrecoverable error occurs after `sentLength > 0`), emit a structured SSE error event and terminate the stream cleanly without looping.
- **Error Classification**:
  - `401` / `403` / `400` (auth or malformed request): **Fail fast** — do not retry or fall back.
  - `502` / `503` / `504` / network reset: **Retry primary** up to `MAX_PRIMARY_RETRIES` within `BRAIN_PRIMARY_TIMEOUT_MS`, then fall back.
  - `429` / provider unavailable / primary TTFT timeout: **Fail over immediately** to `BRAIN_FALLBACK_MODEL` (skipping redundant primary retries).
- **Safe Retry & Tool-Call Guard**:
  - Track both `sentLength === 0` and `toolCallsCommitted === 0` in the `conversation.watch(CTX)` stream handler.
  - If `generation.attempt` increments while `sentLength === 0 && toolCallsCommitted === 0`, reset the per-attempt cursor and continue waiting instead of aborting with `retry_aborted_stream`.
  - If an MCP tool call has already committed, do not blindly re-submit the raw user prompt (preventing duplicate external API calls / SQLite corruption); either resume from persisted tool-result state if supported by `pi-durable`, or fail the turn cleanly.
  - If partial text has already been streamed (`sentLength > 0`), abort with an explicit SSE error frame so TTS does not concatenate contradictory responses.
- **Non-Sticky Fallback State**:
  - When falling back to `brain.fallbackModel`, keep the existing `pi-durable` conversation history intact (do not spin up an isolated stateless conversation).
  - Always restore `conversation.configure({ model: primaryModelRef })` inside a `finally` block after the turn settles (or use a per-turn model override if supported) so the next turn starts on `BRAIN_MODEL`.
- **Voice Latency & Barge-In Cancellation**:
  - Wire `req.on('close')` to an `AbortController` shared across the primary attempt, retry timer, fallback attempt, and MCP tool execution.
  - On client disconnect/barge-in, cancel in-flight upstream work immediately and log a `[Cancelled]` terminal step.

---

### 2. Numbered End-to-End Step Feedback, Correlation & Redacted Logging

#### [NEW] [gateway/src/step-logger.ts](gateway/src/step-logger.ts)
- Respect `ENABLE_STEP_FEEDBACK` from `config.ts`.
- Recursively ensure `data/` exists on startup (`fs.mkdirSync(..., { recursive: true })`).
- Write formatted lines to stdout and structured JSON lines to `data/gateway.log` with built-in size-based log rotation (e.g., max 10 MB, keep 5 archives).
- Provide a `step(turnId, stepNum, totalSteps, label, detail)` helper that tracks per-turn elapsed `durationMs`.
- **Central Redaction Sanitizer**: Automatically scrub `BRAIN_API_KEY`, `PROXY_API_KEY`, `YOU_API_KEY`, `Authorization` headers, and (unless `LOG_TRANSCRIPTS=true`) user prompt text and MCP search query payloads before writing to console or file.

#### [MODIFY] [gateway/src/index.ts](gateway/src/index.ts) & [gateway/src/mcp-youcom.ts](gateway/src/mcp-youcom.ts)
- Log startup steps (`[Step 1/3] Lock & SQLite`, `[Step 2/3] You.com MCP`, `[Step 3/3] HTTP Server Ready`).
- Wire `step-logger.ts` into MCP tool execution (`you-search`, `you-extract`, `you-discover`) with `turnId`, start/finish timings, and redacted query arguments.
- In `openai-proxy.ts`, if a turn completes without invoking any MCP tool, emit `[Step 7/10] You.com MCP Tools (skipped)` so step numbering stays contiguous (`6 → 7 → 8`).

#### [NEW] [speech-to-speech/src/speech_to_speech/pipeline/step_feedback.py](speech-to-speech/src/speech_to_speech/pipeline/step_feedback.py)
- Respect `ENABLE_STEP_FEEDBACK` (env/config) and `log_transcripts` (default `False`).
- Recursively ensure `speech-to-speech/logs/` exists on startup and configure a `RotatingFileHandler` for `speech-to-speech/logs/voice-pipeline.log`.
- **Thread-Safe Terminal Output**: Route console step messages through a single shared, thread-safe Rich `Console` / `logging.Handler` (`RichHandler`) rather than raw `console.print` calls across async VAD/STT/TTS threads to avoid interleaved or corrupted output.
- Mint a unique `turn_id` at Step 1 (VAD Speech Start) and attach it to turn context so all subsequent pipeline stages and the HTTP request to `gateway/` share the exact same ID.
- **Milestone-Based Streaming Steps**:
  - Emit `[Step 8/10] First SSE Delta`, `[Step 9/10] Kokoro TTS First Audio`, and `[Step 10/10] Playback & Turn Settlement` once per turn (rather than per chunk/token) to prevent terminal flooding.
  - Emit an explicit `[Cancelled]` terminal step if a user barge-in aborts the turn mid-stream.

#### [MODIFY] `speech-to-speech` Pipeline Hooks
- Hook `step_feedback.py` into `VADHandler` (mint `turn_id`, Step 1–2), `ParakeetTDTSTTHandler` / `BaseSTTHandler` (Step 3), `ChatCompletionsApiModelHandler` (inject `X-Turn-Id` header, Step 4 & Step 8 first-delta milestone), `KokoroTTSHandler` (Step 9 first-audio milestone), and `RealtimeAudioClient` (Step 10 settlement & barge-in `[Cancelled]` handling).

---

## Verification Plan

### Automated Tests
1. **Gateway (`npm --prefix gateway run test`)**:
   - Expand `gateway/test/openai-proxy.test.ts` to verify:
     - **Retry before output**: Upstream `502` when `sentLength === 0 && toolCallsCommitted === 0` recovers transparently without emitting `retry_aborted_stream`.
     - **Abort after output**: Upstream error after `sentLength > 0` emits a structured SSE error frame and does not retry or concatenate responses.
     - **Error classification**: `401/403` fails fast (no retry/fallback); `429` jumps straight to `BRAIN_FALLBACK_MODEL`.
     - **Non-sticky fallback**: Fallback succeeds with `200 OK` preserving multi-turn history, and the *subsequent* turn reverts to `BRAIN_MODEL`.
     - **Dual failure termination**: Primary + fallback both failing emits an SSE error frame and closes cleanly without infinite retries.
     - **Tool-call safety**: Failure after an MCP tool call commits does not duplicate the external tool call.
     - **Client abort / barge-in**: Closing the client request cancels in-flight primary/fallback execution and logs `[Cancelled]`.
     - **Correlation & keepalives**: Incoming `X-Turn-Id` is logged across Steps 5–8, and `: keepalive` comments are emitted during delayed responses.
     - **Logger hygiene (`step-logger.test.ts`)**: Verifies numbered formatting, log rotation, directory creation, and redaction of `BRAIN_API_KEY`, `PROXY_API_KEY`, `YOU_API_KEY`, `Authorization`, and prompt text when `LOG_TRANSCRIPTS=false`.
2. **Speech-to-Speech (`uv run --locked pytest`)**:
   - Unit test `step_feedback.py` for `turn_id` minting, milestone deduplication (Steps 8–10 logged once per turn), `[Cancelled]` barge-in output, rotating file logging, thread-safe Rich handler output, and transcript redaction.
   - Verify `ChatCompletionsApiModelHandler` sends `X-Turn-Id` header and handles SSE `: keepalive` comments cleanly.
   - Re-run `tests/test_chat_completions_backend.py` and `tests/openai_realtime/` cancellation tests.

### Manual End-to-End Check
1. Configure `BRAIN_FALLBACK_MODEL=google/gemini-2.5-flash`, `BRAIN_PRIMARY_TIMEOUT_MS=8000`, `ENABLE_STEP_FEEDBACK=true`, and `LOG_TRANSCRIPTS=false` in `.env`, then restart `gateway/`.
2. Run `speech-to-speech local -f configs/pi-durable.yaml --name pi-durable`.
3. Execute three scenarios:
   - **Normal + You.com search turn**: Verify contiguous `[Step 1/10]`–`[Step 10/10]` with matching `turn_id` across console, `data/gateway.log`, and `speech-to-speech/logs/voice-pipeline.log` (and verify no API keys or transcripts leak).
   - **Direct non-search turn**: Verify `[Step 7/10] You.com MCP Tools (skipped)` appears cleanly.
   - **Barge-in mid-response**: Interrupt playback while TTS is speaking and verify `[Cancelled]` is logged in both processes and upstream gateway work aborts cleanly.