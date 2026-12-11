# Session Handoff — `voice-pi-durable` (`speech-to-speech` + `@earendil-works/pi-durable`)

This document captures the architecture, implemented components, verified test results, live runtime state, configuration schema (redacted), and next steps from the session so another agent or engineer can resume seamlessly.

---

## 1. Objective & Architecture Overview

The goal is a local-first voice agent on Apple Silicon (M2, 8 GB unified memory) where:
1. **`speech-to-speech`** handles local audio I/O, VAD/turn-endpointing, local STT, and local Kokoro MLX TTS.
2. **`gateway/` (`@earendil-works/pi-durable`)** runs as a single-process OpenAI-compatible HTTP proxy (`http://127.0.0.1:8310/v1`) backed by **OpenRouter** (offloading LLM inference off the 8 GB Mac), durable SQLite conversation state, and **You.com keyless MCP** (`https://api.you.com/mcp/free`) for live web search/extraction.

```
[Mic / Speakers]
       │
       ▼
speech-to-speech (local, port 8765, Kokoro MLX TTS + Parakeet STT + Silero VAD / Smart Turn)
       │  OpenAI Chat Completions SSE (X-Turn-Id)
       ▼
gateway (detached daemon, http://127.0.0.1:8310/v1)
       ├── @earendil-works/pi-durable (SQLite: data/harness.sqlite)
       ├── @earendil-works/pi-ai -> OpenRouter (primary + non-sticky fallback model)
       └── @modelcontextprotocol/sdk -> You.com Keyless MCP (you-search, you-extract, you-discover)
```

---

## 2. Workspace Layout & Key Files

Workspace root: `/Users/rajivmehtapy/Documents/Dev/dsh-exp/voice-pi-durable`

| Path | Role |
| :--- | :--- |
| `gateway/` | Fresh single-process OpenAI-compatible proxy wrapping `@earendil-works/pi-durable` `1.8.0`, `@earendil-works/pi-ai` `1.8.0`, `@earendil-works/chord` `1.8.0`, and `@modelcontextprotocol/sdk`. |
| `gateway/src/config.ts` | Loads `.env` and validates runtime config (`PROFILE`, `BRAIN_*`, `PROXY_API_KEY`, `GATEWAY_PORT`, `ENABLE_STEP_FEEDBACK`, `LOG_TRANSCRIPTS`, etc.). |
| `gateway/src/brain.ts` | Configures OpenRouter provider/model + `BRAIN_THINKING_LEVEL` and `pi-durable` conversation runtime. |
| `gateway/src/mcp-youcom.ts` | Connects to You.com keyless Streamable HTTP MCP (`https://api.you.com/mcp/free`; 100 queries/day) and registers `you-search`, `you-extract`, `you-discover`. |
| `gateway/src/openai-proxy.ts` | Exposes `GET /v1/models`, `GET /v1/models/{id}`, `POST /v1/chat/completions` (SSE + non-streaming), retry-before-first-token (`sentLength === 0 && toolCallsCommitted === 0`), and non-sticky fallback to `BRAIN_FALLBACK_MODEL`. |
| `gateway/src/step-logger.ts` | Numbered `[Step 5/10]`–`[Step 8/10]` + `[Cancelled]` console and rotating file logger correlated via `X-Turn-Id`. |
| `gateway/src/index.ts` | Gateway entrypoint starting HTTP server on `127.0.0.1:8310`. |
| `gateway/data/harness.sqlite` | Durable SQLite state for `pi-durable` conversations. |
| `gateway/data/gateway.log` | Detached gateway daemon log file. |
| `speech-to-speech/` | Cloned `https://github.com/huggingface/speech-to-speech`, indexed with `codegraph init -y` (418 files, 11,690 nodes, 39,057 edges). Python `3.11.18` venv synced via `uv sync --locked --python 3.11 --extra kokoro`. |
| `speech-to-speech/configs/pi-durable.yaml` | Pipeline config pointing `speech-to-speech` LLM backend to `http://127.0.0.1:8310/v1` using `{env: ...}` syntax, `responses_api_request_timeout_s: 60`, and `runtime.client` (`echo_cancellation: true`, `tools: []`). |
| `speech-to-speech/src/speech_to_speech/pipeline/step_feedback.py` | Numbered `[Step 1/10]`–`[Step 10/10]` + `[Cancelled]` console & rotating file logger on the Python side, hooked into `VAD/vad_handler.py`, `STT/base_stt_handler.py`, `LLM/base_openai_compatible_language_model.py`, `LLM/chat_completions_language_model.py`, `TTS/kokoro_handler.py`, and `api/openai_realtime/audio_client.py`. |
| `speech-to-speech/src/speech_to_speech/LLM/chat_completions_language_model.py` | Includes G17 SSE truncation repair and `X-Turn-Id` propagation. |
| `Past-Plan/` | Archived original `voice-pi-durable` repo (document-grounded citations + LFM3-Omni sidecar). Kept separate; do not modify. |
| `pi-durable-openai-proxy-plan.md` | v1 OpenAI proxy architecture & implementation plan. |
| `speech-to-speech-integration-plan.md` | v1 `speech-to-speech` integration plan (24 gap fixes `G01–G24`, verification gates, E2E plan). |
| `voice-pipeline-feedback-and-fallback-plan.md` | v2 plan for fallback model, error classification, non-sticky fallback, `X-Turn-Id` correlation, and `[Step 1/10]`–`[Step 10/10]` feedback logging. |

---

## 3. Environment & Hardware Profile

- **Machine**: Apple M2 (8 CPU cores, 10 GPU cores, Metal 4), 8 GB unified memory, macOS `27.2.1` (`26B131`)
- **Tooling**: `uv 0.13.14`, Python `3.11.18` in `speech-to-speech/.venv` (note: Python `3.12` failed on `pathtools==0.1.2` due to removed `imp` module; keep `3.11`)

### `.env` Configuration (Secrets Redacted)

`BRAIN_API_KEY` and `PROXY_API_KEY` are already configured in `.env` (values intentionally omitted here):

```ini
PROFILE=live
BRAIN_BASE_URL=https://openrouter.ai/api/v1
BRAIN_API=chat-completions
BRAIN_MODEL=meta/muse-ember-1.1:free
BRAIN_FALLBACK_MODEL=qwen/qwen4-35b-a3b
MAX_PRIMARY_RETRIES=3
BRAIN_PRIMARY_TIMEOUT_MS=8000
BRAIN_THINKING_LEVEL=high
VOICE_PROVIDER=none
GATEWAY_PORT=8310
ENABLE_STEP_FEEDBACK=true
LOG_TRANSCRIPTS=false
# BRAIN_API_KEY=<set in .env>
# PROXY_API_KEY=<set in .env>
```

---

## 4. Fallback & Step-Feedback Design (v2)

1. **Retry & Non-Sticky Fallback (`gateway/src/openai-proxy.ts`)**:
   - Retries are permitted only before any output is emitted (`sentLength === 0 && toolCallsCommitted === 0`) to avoid duplicating already-spoken partial audio.
   - On `429`, TTFT timeout (`BRAIN_PRIMARY_TIMEOUT_MS=8000`), or exhausted primary retries (`MAX_PRIMARY_RETRIES=3`), the gateway swaps non-stickily to `BRAIN_FALLBACK_MODEL` (`qwen/qwen4-35b-a3b`) on the same `pi-durable` conversation, and restores `BRAIN_MODEL` in `finally`.
2. **End-to-End Numbered Step Feedback (`[Step 1/10]`–`[Step 10/10]` & `[Cancelled]`)**:
   - Correlated across `speech-to-speech` and `gateway` via the `X-Turn-Id` HTTP header.
   - Emits numbered progress to both console and rotating log files without logging raw transcripts when `LOG_TRANSCRIPTS=false`.

---

## 5. Live Services & Verification Status

### Live Detached Gateway Daemon
- **Process**: `PID 73290` (`PPID 1`), running `node /Users/rajivmehtapy/Documents/Dev/dsh-exp/voice-pi-durable/gateway/dist/index.js`
- **Endpoint**: `http://127.0.0.1:8310` (`/v1/chat/completions`, `/v1/models`, `/v1/models/{id}`)
- **Logs**: `gateway/data/gateway.log`
- **Live Smoke Check**: Verified via `curl` with `X-Turn-Id: turn-live-check` returning `200` SSE `"OK"` and `[Step 5/10]`–`[Step 8/10]` in `data/gateway.log`.
- **Port `8765`**: Free for `speech-to-speech local`.

### Automated Test Suites (Verified After Final Edits)
- **Gateway (`npm --prefix /Users/rajivmehtapy/Documents/Dev/dsh-exp/voice-pi-durable/gateway run test`)**: **18/18 passed** (0 failures; covers `gateway/test/openai-proxy.test.ts` and `gateway/test/step-logger.test.ts`).
- **Speech-to-Speech (`cd /Users/rajivmehtapy/Documents/Dev/dsh-exp/voice-pi-durable/speech-to-speech && PYTHONPATH=src uv run --no-sync pytest tests/test_step_feedback.py tests/test_chat_completions_backend.py tests/openai_realtime/test_cancel_and_retry.py -q`)**: **87/87 passed**.

---

## 6. How to Run / Test

### Check Detached Gateway
```sh
ps -p 73290 -o pid,ppid,command
curl -sS -N http://127.0.0.1:8310/v1/chat/completions \
  -H "Authorization: Bearer <PROXY_API_KEY>" \
  -H "Content-Type: application/json" \
  -H "X-Turn-Id: turn-live-check" \
  -d '{"model":"pi-durable","stream":true,"messages":[{"role":"user","content":"Reply with OK."}]}'
```

### Launch Local Voice Pipeline (`speech-to-speech`)
> [!IMPORTANT]
> Pass only `SPEECH_BRAIN_MODEL` and `PROXY_API_KEY` selectively—do **not** `source .env` into the `speech-to-speech` shell environment.

```sh
cd /Users/rajivmehtapy/Documents/Dev/dsh-exp/voice-pi-durable/speech-to-speech
SPEECH_BRAIN_MODEL="meta/muse-ember-1.1:free" PROXY_API_KEY="<PROXY_API_KEY>" \
  uv run --locked speech-to-speech local -f configs/pi-durable.yaml --name pi-durable
```

---

## 7. Known Caveats & Next Steps

1. **Manual Live Voice Verification Pending**: Automated unit/integration suites (`18/18` gateway, `87/87` `speech-to-speech`) and the `curl` gateway smoke check are passing on the v2 build, but a live spoken mic/speaker session exercising the new `[Step 1/10]`–`[Step 10/10]` console output and `qwen/qwen4-35b-a3b` fallback has not yet been run by the user.
2. **8 GB M2 Memory / Swap Pressure**: Earlier 5-turn WebSocket E2E testing on this 8 GB Mac showed `+2019 MiB` swap growth and `22s–48s` E2E latency under swap pressure (`ParakeetSTT-Progressive` holding the MLX lock). If latency degrades during live runs, consider disabling live progressive STT or switching TTS to `phonon`.
3. **You.com MCP Daily Quota**: Keyless `https://api.you.com/mcp/free` allows 100 queries/day.
