# Durable OpenAI-Compatible Gateway (`@earendil-works/pi-durable`)

A single-process loopback HTTP gateway (`127.0.0.1:8310`) that exposes `@earendil-works/pi-durable` (`Harness` + `@earendil-works/pi-ai` + SQLite storage) through standard OpenAI-compatible endpoints, backed by OpenRouter (or a scripted fake brain for headless testing).

Any OpenAI-compatible client—including the OpenAI SDK, `curl`, or `speech-to-speech --llm_backend chat-completions`—can call `http://127.0.0.1:8310/v1` while Pi Durable handles SQLite persistence, crash recovery, and disconnect/timeout abort fencing in the same process.

## What leaves this machine

| Data | Where it goes |
|---|---|
| `/v1/chat/completions` request history (system/developer prompts, user/assistant messages) | Sent to the configured brain endpoint (`BRAIN_BASE_URL`, e.g. `https://openrouter.ai/api/v1`) using `BRAIN_API_KEY`. This is a wider disclosure than a bounded single question and retrieved passages. |
| Client `Authorization` header (`PROXY_API_KEY`) | Checked locally via `timingSafeEqual`; never forwarded to `BRAIN_BASE_URL` and never logged. |
| Conversation state, turn records, and `proxy.keys` mappings | Stored locally in SQLite under `STORAGE_PATH` (`data/harness.sqlite`). |
| Gateway request logs | Content-free metadata only (request ID, route, status, timings, token counts); never message content or API keys. |

If all prompt data must remain on-device, point `BRAIN_BASE_URL` at a local OpenAI-compatible server.

## OpenAI Proxy Endpoints

- `GET /v1/models` — Lists the single served model (`BRAIN_MODEL` in `live` profile, or the faux model in `fake` profile) with `created` timestamp.
- `GET /v1/models/{id}` — Returns the served model object, or `404` (`model_not_found`) for any other ID.
- `POST /v1/chat/completions` — Text-only chat completions (`stream: false` JSON or `stream: true` SSE).
  - Conversation continuity is keyed by `x-conversation-id` header, else `user` field (`^[A-Za-z0-9._:-]{1,128}$`). Requests without a key create a fresh conversation per request.
  - Responses include the `x-conversation-id` header.
  - `stream_options.include_usage: true` emits a final `choices: []` chunk with `usage` before `[DONE]`.
  - Disconnecting mid-request or exceeding `PROXY_REQUEST_TIMEOUT_MS` aborts the active turn.

### Ignored and Rejected Parameters

- **Accepted and ignored:** `max_tokens`, `max_completion_tokens`, `temperature`, `top_p`, `seed`, `stop`, `presence_penalty`, `frequency_penalty`, `repetition_penalty`, `reasoning_effort`, `store`, `metadata`, `parallel_tool_calls`.
- **Rejected (`400 unsupported_parameter` / `invalid_request_error`):** `tools`, `functions`, `tool_choice`, `n` other than `1`, `response_format`, `text`, `logprobs`, `top_logprobs`, `logit_bias`, `audio`, `modalities`, `prediction`, `tool` or `function` message roles, `assistant` messages with `tool_calls`, non-text content parts (images, audio, files), and `system`/`developer` messages after the first `user` or `assistant` message.
- **Model matching:** `model` must exactly match the served model ID; otherwise `404 model_not_found`.

## Configuration

Copy `.env.example` to `.env` at the repository root. Shell environment variables override `.env`.

### `VOICE_PROVIDER=none`

Setting `VOICE_PROVIDER=none` is accepted in both `PROFILE=fake` and `PROFILE=live`. It selects `DisabledVoiceProvider` and skips `OMNI_MODEL_PATH` validation and the Python sidecar completely, allowing the gateway to boot as a pure text/OpenAI proxy.

### `PROXY_*` Settings

| Setting | Default | Description |
|---|---|---|
| `PROXY_API_KEY` | unset | Optional bearer token required on `/v1/*` (`Authorization: Bearer <key>`). Unset leaves `/v1/*` open to loopback processes (with a startup warning). Must not equal `BRAIN_API_KEY`. |
| `PROXY_MAX_CONCURRENT_REQUESTS` | `8` | Maximum concurrent in-flight `/v1/chat/completions` requests (`1..256`). Excess requests receive `429` with `Retry-After`. |
| `PROXY_REQUEST_TIMEOUT_MS` | `180000` | Request timeout in milliseconds (`1000..3600000`). Expiry returns `504` (or an in-stream SSE error) and aborts the turn. |

## Setup, Build, and Tests

```sh
npm --prefix gateway install
npm --prefix gateway run build
npm --prefix gateway run test:proxy
```

- `npm --prefix gateway run build` — Compiles `gateway/src/` to `gateway/dist/`.
- `npm --prefix gateway run build:test` — Compiles `gateway/src/` and `gateway/test/` to `gateway/dist-test/`.
- `npm --prefix gateway run test:proxy` — Builds source and tests, then runs `node --test "dist-test/test/openai-proxy.test.js"` using `PROFILE=fake` (no network or credentials required).

## Running the Gateway

```sh
node gateway/dist/index.js
```

The server binds exclusively to `127.0.0.1` on `GATEWAY_PORT` (default `8310`), enforces a loopback `Host` check with the exact bound port, and validates any `Origin` header against allowed local origins.

## Speech-to-Speech Integration (Local Voice Client)

The local voice pipeline runs `speech-to-speech` (Silero VAD + Smart Turn v3.2 -> Parakeet TDT -> `chat-completions` -> Kokoro TTS) in a separate process that talks to this gateway over `http://127.0.0.1:8310/v1`. Audio stays on the local speech path; only transcribed text history is sent to the gateway.

### 1. Separate Setup and Working Directories

Keep the gateway and speech-to-speech environments separate:

- **Gateway** (from repository root):
  ```sh
  npm --prefix gateway install
  npm --prefix gateway run build
  ```
- **Speech-to-Speech** (from `speech-to-speech/`):
  ```sh
  cd speech-to-speech
  uv sync --locked --python 3.11 --extra kokoro
  ```
  First-run model downloads/cache preparation cover Silero VAD, Smart Turn v3.2, Parakeet TDT, and Kokoro (`mps`, voice `bm_fable`, `kokoro_lang_code: b`). Do not silently upgrade `uv.lock`; if a lock resolution fails, inspect the dependency error before changing interpreters or extras.

### 2. Selective Environment Injection (Never `source .env`)

The root `.env` contains `BRAIN_API_KEY` (and treats the file as shell code if sourced). **Never** `source .env` or export the whole root `.env` into the `speech-to-speech` process.

Instead:
1. Run the gateway from the repository root (`node gateway/dist/index.js`) with `VOICE_PROVIDER=none`, `PROFILE=live`, and a nonempty `PROXY_API_KEY`. The gateway loads `.env` directly.
2. Confirm the served model ID via an authenticated `GET http://127.0.0.1:8310/v1/models` request.
3. Supply **only** `PROXY_API_KEY` and `SPEECH_BRAIN_MODEL` (matching the served model ID) to the `speech-to-speech` shell/session via a private environment loader or prompt—without echoing them to stdout or saving secrets in shell history.

`speech-to-speech/configs/pi-durable.yaml` references `{env: SPEECH_BRAIN_MODEL}` and `{env: PROXY_API_KEY}`. Any missing `{env: ...}` reference is a configuration error and fails fast without printing secret values.

### 3. Offline Config Validation & Secure Launch

Run from `speech-to-speech/`:

- **Offline config check** (validates YAML schema, `{env: ...}` resolution, and client settings without starting audio/models):
  ```sh
  uv run --locked python -c "from speech_to_speech.config import load_config, resolve_config; doc = load_config('configs/pi-durable.yaml'); cfg = resolve_config(doc, names=['pi-durable'], include_client=True); print(list(cfg.pipelines), cfg.client['tools'])"
  ```
- **Launch local mic & speaker client**:
  ```sh
  uv run --locked speech-to-speech local -f configs/pi-durable.yaml --name pi-durable
  ```
  File mode accepts only `-f`/`--file` and `--name`; no runtime flags (such as `--echo-cancellation`) may follow file selection. To use headphones without AEC, edit `runtime.client.echo_cancellation: false` in a separate YAML profile. With speakers, keep `send_rate: 16000`, `recv_rate: 16000`, and `block_mic_during_playback: false`.

**Expected readiness:**
- Gateway logs startup on `http://127.0.0.1:8310` with `VOICE_PROVIDER=none` and any connected MCP tools (e.g. `you-search`, `you-extract`, `you-discover`). MCP connection warnings mean text service is up without web search.
- Speech-to-speech binds its local Realtime server on `127.0.0.1:8765`, loads Silero/Smart Turn, Parakeet TDT, and Kokoro, and prints readiness without transcript logging (`log_transcripts: false`).

### 4. Deadlines, Retries, and Failure Behavior

- **Client read-idle budget:** `60s` (`responses_api_request_timeout_s: 60`) with a `10s` connect cap.
- **Gateway total request deadline:** `180s` (`PROXY_REQUEST_TIMEOUT_MS=180000`).
- **SSE heartbeats:** The gateway emits SSE comment heartbeats roughly every `10s` while a stream is open. Heartbeats keep the client read-idle timer alive while waiting on reasoning or search tools, but they are not answer tokens and do **not** extend the `180s` gateway deadline.
- **Retries:** The OpenAI SDK retry policy can retry failed/timed-out requests (up to ~3 attempts = `~540s` plus backoff, provisional `600s` ceiling) and creates a new unkeyed durable conversation per attempt. Do not assume exactly-once search or provider side effects.
- **Interruption & failures:** Barge-in stops local playback, closes the upstream SSE stream, and causes the gateway to abort the active turn (already-dispatched external searches may still complete). On timeout or provider error, the client ends the turn and remains ready for the next question.

### 5. Shutdown and SQLite Retention

- **Shutdown order:** Press `Ctrl+C` in the `speech-to-speech` terminal first so audio streams are released, pending requests are canceled, and the local Realtime server (`127.0.0.1:8765`) closes cleanly. Then stop `node gateway/dist/index.js` in its owning terminal. Restarting requires a new voice session (voice history is in-memory only and is not restored from SQLite).
- **SQLite retention & cleanup:** Each unkeyed proxy request creates a durable conversation record under `STORAGE_PATH` (default `data/harness.sqlite`). Because SQLite stores submitted text history, inspect and clean up test records deliberately—never delete shared production history as routine test cleanup:
  - Back up/archive before pruning: `cp data/harness.sqlite data/harness.sqlite.bak.$(date +%Y%m%d-%H%M%S)`
  - Inspect or delete test databases created in temporary directories rather than shared state, or remove `data/harness.sqlite` (and `-wal`/`-shm` sidecars) only when the gateway is stopped and the history is confirmed disposable.
