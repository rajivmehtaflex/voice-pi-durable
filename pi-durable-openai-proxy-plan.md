# Implementation Plan: Expose `@earendil-works/pi-durable` as an OpenAI-Compatible Endpoint (Single-Process Gateway + OpenRouter)

> [!CAUTION]
> **Starting point (review, 2026-12-10).** This plan modifies the existing `gateway/` package. During the review, `gateway/`, `sidecar/`, `.git/`, `.gitignore`, `.env.example`, `README.md`, `PI-DURABLE-README.md`, `fixtures/` and two other root documents disappeared from the workspace. The reviewer ran read-only commands only and did not remove them; the cause is unknown. The plan is written against the last known content of those files (Appendix C). If `gateway/` is not restored, read every [MODIFY] as [NEW] and start with "0. Starting point".

## Review record (2026-12-10)

Reviewed against the installed `@earendil-works/pi-durable` 1.8.0 type definitions and README, the gateway source, the `speech-to-speech` chat-completions client, and the OpenAI API reference. 35 gaps found; every one is fixed in the sections below and listed with its fix in Appendix A. The review changed no workspace file other than this document.

---

## Goal Description

Expose `@earendil-works/pi-durable` (`Harness` + `@earendil-works/pi-ai` + SQLite storage) natively inside the existing `gateway/` HTTP server (`127.0.0.1:8310`) via standard OpenAI-compatible endpoints (`POST /v1/chat/completions` with SSE streaming, `GET /v1/models`, `GET /v1/models/{id}`), backed by **OpenRouter** with all secrets and settings in `.env`.

Any OpenAI-compatible client, such as the OpenAI SDK, `curl`, or `speech-to-speech --llm_backend chat-completions`, can call `http://127.0.0.1:8310/v1` as if it were a standard text LLM, while Pi Durable handles SQLite persistence, crash recovery, and abort fencing in the same process. Tool and MCP execution is out of scope for this plan (see Scope).

```mermaid
flowchart LR
    Client["OpenAI Client\n(SDK / curl / speech-to-speech)"] -- "POST /v1/chat/completions\n(stream: true / false)" --> Router["gateway/ HTTP Router\n(127.0.0.1:8310, single process)"]
    Router -- "Host + Origin policy, optional bearer key" --> Proxy["OpenAI Proxy Adapter\n(gateway/src/openai-proxy.ts)"]
    Proxy -- "reconcile history, submit(requestId), watch(CTX)" --> Harness["@earendil-works/pi-durable Harness\n(SQLite persistence, recovery, abort fencing)"]
    Harness <--> OpenRouter["OpenRouter API\n(https://openrouter.ai/api/v1 via .env)"]
```

## Scope

**In scope (v1)**

- Text-only `POST /v1/chat/completions` (streaming and non-streaming), `GET /v1/models`, `GET /v1/models/{id}`.
- One served model (`BRAIN_MODEL`), OpenAI error envelope, `usage`, `finish_reason`.
- Conversations keyed by `x-conversation-id` or `user`, stored durably; idempotent retries; restart recovery; disconnect aborts the turn.
- `VOICE_PROVIDER=none`, so `PROFILE=live` boots without the Omni snapshot or the Python sidecar.

**Out of scope (v1)**

- Tools and MCP. The registry stays empty (`createRegistry()`), and a request carrying `tools`, `functions`, or `tool_choice` is rejected, so no client waits for tool calls that never run. A follow-up plan must decide between server-executed tools (invisible on the OpenAI wire) and client-side function calling (which pi-durable does not expose natively), and must revisit the README's "what leaves this machine" table.
- Image, audio, and file content parts; `response_format` and JSON mode; `n` greater than 1; logprobs. All rejected.
- Per-request sampling parameters and output caps: ignored and documented.
- Browser CORS, source-grounded answers with citations (the voice path's `TurnStore`), reasoning output (`delta.reasoning_content`), a configurable disconnect policy.

---

## Configuration via `.env`

All secrets and provider settings live in `.env` (never committed or hardcoded). Reference [`.env.example`](.env.example):

```dotenv
PROFILE=live

# OpenRouter via OpenAI-compatible Chat Completions
BRAIN_BASE_URL=https://openrouter.ai/api/v1
BRAIN_API=chat-completions
BRAIN_API_KEY=<OPENROUTER_API_KEY>
BRAIN_MODEL=google/gemini-2.5-flash
BRAIN_THINKING_LEVEL=off

# Boot without the local LFM3-Omni snapshot and Python sidecar
VOICE_PROVIDER=none

# OpenAI-compatible endpoint (/v1)
# PROXY_API_KEY=<optional bearer key for /v1/*>
# PROXY_MAX_CONCURRENT_REQUESTS=8
# PROXY_REQUEST_TIMEOUT_MS=180000

GATEWAY_PORT=8310
STORAGE_PATH=data/harness.sqlite
```

| Setting | Default | Meaning |
|---|---|---|
| `VOICE_PROVIDER` | profile default | `none` is accepted in either profile and skips `OMNI_MODEL_PATH` entirely. It is the interim setting while the planned `realtime` provider is unimplemented; `realtime` stays rejected. |
| `PROXY_API_KEY` | unset | When set, every `/v1/*` request needs `Authorization: Bearer <key>`. Unset means open to loopback, with a startup warning. Never the same value as `BRAIN_API_KEY`. |
| `PROXY_MAX_CONCURRENT_REQUESTS` | `8` | Above this, `/v1/chat/completions` answers 429 with `Retry-After`. |
| `PROXY_REQUEST_TIMEOUT_MS` | `180000` | On expiry: 504 (or an in-stream error) and the turn is aborted. |

Fixed constants, not settings: `MAX_CHAT_BODY_BYTES` 1 MiB, `PROXY_KEY_MAX_LENGTH` 128, `PROXY_MAX_KEYS` 1000, `PROXY_HEARTBEAT_MS` 10 s, `PROXY_SLOW_CLIENT_MS` 30 s.

---

## User Review Required

Each item states the behaviour this plan implements. Say so if you want a different one.

> [!IMPORTANT]
> **1. Single-process integration**: `/v1/*` is mounted in `gateway/src/index.ts` on `GATEWAY_PORT`, sharing the `Harness`, `Brain`, and SQLite storage with the browser session.

> [!IMPORTANT]
> **2. Access policy for `/v1/*`**: unchanged Host check (loopback, exact port) and Origin-when-present check, plus an optional bearer key (`PROXY_API_KEY`). Without the key, any local process or user can spend the OpenRouter credit.

> [!IMPORTANT]
> **3. No tools or MCP in v1**: this narrows the original goal sentence. Requests that depend on tools fail loudly with 400.

> [!IMPORTANT]
> **4. The client's `messages` are authoritative**: the answer is a function of what the client sends. An exact repeat of an answered turn replays the stored answer without a new model call. A request with no `x-conversation-id` and no `user` gets its own conversation.

> [!IMPORTANT]
> **5. A client disconnect aborts the turn**: a client that went away never reads the answer, and a barge-in must stop the model. There is no "continue in the background" mode in v1.

> [!WARNING]
> **6. Model names are strict**: `model` must equal the served ID; anything else is 404 `model_not_found`. Clients must take the name from `GET /v1/models`.

> [!WARNING]
> **7. `VOICE_PROVIDER=none`**: with it the browser page still serves sources, but recording and replay answer `voice_disabled`.

> [!WARNING]
> **8. No browser CORS in v1**: an OpenAI SDK running in a web page on another origin cannot call `/v1`. Server-side SDKs and `curl` can.

---

## Proposed Changes

### 0. Starting point

- **`gateway/` restored** (from a backup or clone): apply the plan as written.
- **`gateway/` rebuilt, proxy-only**: create `package.json` (ESM, `type: "module"`, `engines.node >= 22.19.0`, exact pins `@earendil-works/chord`, `@earendil-works/pi-ai`, `@earendil-works/pi-durable` at `1.8.0`; dev `typescript`, `@types/node`), `tsconfig.json`, `tsconfig.test.json` (both in Appendix C), `src/brain.ts`, `src/config.ts`, `src/session.ts` (`InstanceLock`), and `src/index.ts` (`startGateway`: lock, brain, SQLite storage, `Harness.open`, stop reconciliation, `resume()`, HTTP server with `requestAllowed`, `originRequiredFor`, `routeHttp`). The voice WebSocket, sources, retrieval, and turn store are not needed for the proxy.

### 1. Configuration

#### [MODIFY] [gateway/src/config.ts](gateway/src/config.ts) — fixes G29, G30, G24, G27
- `VoiceProvider` becomes `'fake' | 'local-omni' | 'none'` and `'none'` joins `VOICE_PROVIDERS`.
- `parseVoice`: a requested `none` is accepted in either profile and returns `{ provider: 'none', omniModelPath: undefined }` without reading or validating `OMNI_MODEL_PATH`. Every other path is unchanged, and the "must be one of" message lists all three values. Today the function derives one allowed value from the profile, so `none` would otherwise be rejected as "does not belong to the live profile".
- New `ProxyConfig` on `Config`: `{ apiKey, maxConcurrentRequests, requestTimeoutMs }`, parsed with the existing `parseInteger` (ranges 1 to 256 and 1000 to 3,600,000). `describeConfig` reports the key as `set` or `missing`, never its value.
- Update the `VOICE_PROVIDER` cases in `gateway/test/bootstrap/config.test.ts`: `live` plus `none` loads without `OMNI_MODEL_PATH`; `none` with a bogus `OMNI_MODEL_PATH` still loads; the error message names three options.

### 2. Voice provider

#### [MODIFY] [gateway/src/voice-provider.ts](gateway/src/voice-provider.ts) — fixes G29
- Add `DisabledVoiceProvider`, whose `transcribe` and `speak` reject with the module's provider error and code `voice_disabled`. Add that code to `GatewayErrorCode` in `gateway/src/protocol.ts` if the union is closed (both files are described from their call sites only, see Appendix B).

### 3. OpenAI proxy adapter

#### [NEW] [gateway/src/openai-proxy.ts](gateway/src/openai-proxy.ts) — fixes G3 to G25, G27, G28

One module with exported pure helpers (`normalizeMessages`, `planTurn`, `mapFinishReason`, `toOpenAiUsage`) so the rules below unit-test without a server.

#### 3.1 Access control and request parameters

- When `PROXY_API_KEY` is set, every `/v1/*` request needs `Authorization: Bearer <key>`. The key is compared with `crypto.timingSafeEqual`; a length mismatch is a mismatch. Failures are 401 with `WWW-Authenticate: Bearer`.
- The client's `Authorization` header is never forwarded and never logged. OpenRouter only ever receives `BRAIN_API_KEY` from `.env`.
- The key check runs before the body is read.

| Parameter | Behaviour |
|---|---|
| `model` | Required. Must equal `brain.model.modelId`; otherwise 404 `model_not_found`. Responses report the served ID, never the requested string. |
| `messages` | Required, non-empty array. Rules in 3.2. |
| `stream` | Optional boolean, default `false`. |
| `stream_options.include_usage` | Honoured: adds a final chunk with `usage` and `choices: []` before `[DONE]`. |
| `user` | Optional. Second source of a conversation key, with the same character rules as the header. |
| `max_tokens`, `max_completion_tokens`, `temperature`, `top_p`, `seed`, `stop`, the three penalties, `reasoning_effort`, `store`, `metadata`, `parallel_tool_calls` | Accepted and ignored; listed in the README. |
| `tools`, `functions`, `tool_choice`, `n` other than 1, `response_format`, `text`, `logprobs`, `top_logprobs`, `logit_bias`, `audio`, `modalities`, `prediction` | 400 `unsupported_parameter`, naming the parameter. |

#### 3.2 `messages` rules
- Content is a string, or an array whose parts are all `{ type: "text" }` (joined in order). Any other part type, or `null` content, is 400.
- Roles: `user`, `assistant`, and `system` or `developer`. An `assistant` message with `tool_calls`, or a `tool` or `function` message, is 400 `unsupported_parameter`.
- `system` and `developer` are allowed only before the first `user` or `assistant` message. A later one is 400 with the message `System message must be at the beginning of the conversation`. `speech-to-speech` matches that phrase and retries with the message reframed as a user turn.
- The last message must be a `user` message with non-empty text; otherwise 400.
- Leading system messages are joined with a blank line and become the conversation's `instructions` through `configure({ instructions })` whenever they differ from the current ones.

#### 3.3 Conversation key
- Key = `x-conversation-id` header, else `user`. Must match `^[A-Za-z0-9._:-]{1,128}$`, else 400.
- Keys map to conversations in a session-scoped document, `proxy.keys` (`defineDoc` with `scope: "session"`), written right after the conversation is created. Oldest mappings are evicted past `PROXY_MAX_KEYS`; transcripts stay in storage.
- No key: a new conversation per request, seeded from the request's own history. Anonymous clients never share context.
- Every response carries `x-conversation-id` with the conversation's ID, so a client can adopt one.
- New conversations are created with `{ ownership: { kind: 'ownerless' }, agent: { model: brain.model, thinkingLevel: brain.thinkingLevel } }` and never with `AGENT_INSTRUCTIONS`, which tells the model to answer from retrieved evidence and cite segment IDs. Proxy conversations do no retrieval.

#### 3.4 History reconciliation

Let `C` be the request's `user` and `assistant` messages in order, `q` its last message, and `S` the conversation's `pi.user` and `pi.assistant` entries since its newest reset (compaction never changes raw entries). "Idle" means `LiveDoc.run` is absent.

| `S` compared with `C` | State | Action |
|---|---|---|
| Equals `C`, a run is live | in-flight duplicate | Attach to the live run and stream from the current partial. |
| Equals `C`, idle, no answer committed | unanswered | Submit `{ type: "continue" }`. |
| Equals `C` plus one complete assistant answer, idle or in after-run work | answered | Replay the stored answer; no model call. |
| A prefix of `C` without `q`, idle | extends | Write the missing messages as seed entries, then submit `q`. |
| Anything else | diverged | New conversation, seed `C` without `q`, submit `q`. |

- An assistant entry left by an abort or an error is not "complete", so a turn that ended without an answer falls to the last row on retry.
- Seeding uses write submissions whose entry carries a `model` message (`kind` such as `proxy.seed`, which must not start with `pi.`). On an idle conversation each write lands at once.
- Reconciliation for one key runs on a per-key promise chain, so two requests cannot interleave. Each input and seed submission carries a deterministic `requestId`: `proxy-` plus a digest of the conversation ID and the canonical request. A known `requestId` returns the existing submission silently, even with different content, which is why the digest must cover the whole request. Concurrent identical requests therefore share one submission and one model request.
- A seed or submit that throws `ConversationBusy` re-runs reconciliation once: the turn is now either an in-flight duplicate or diverged. The proxy never queues, because a queued follow-up stays queued until the next input arrives when the run before it fails.
- The proxy returns stored assistant text verbatim. Any rewriting would make the client's echoed history differ from the transcript and force a rebuild on every turn.
- With a key, a very long conversation may be compacted by pi-durable; the client's history is then summarised for the model. Requests without a key always send the full history.

#### 3.5 Streaming
- **Source of partial text.** Entries are immutable and `AssistantEntry` is written only when an attempt completes. The live partial is `docs["pi.live"].generation.message` in each `conversation.watch(CTX)` value, committed at most every 100 ms. The adapter diffs that text.
- **Open the stream at admission**: `text/event-stream; charset=utf-8`, `Cache-Control: no-cache`, `X-Accel-Buffering: no`, then a chunk with `delta: { role: "assistant", content: "" }`. This bounds time to first byte to admission, which matters because the `speech-to-speech` client timeout defaults to 20 s.
- **Deltas.** While `generation.attempt` is unchanged, emit `text.slice(previousLength)` as `delta.content`.
- **Retries.** `generation.attempt`, `generation.retry`, and `generation.deferred` show a failed attempt being retried, and the new attempt restarts from empty. Already-sent text cannot be taken back, so an attempt change ends the stream with an SSE error event. A client retry then attaches to the running attempt or replays the finished answer.
- **Heartbeat.** An SSE comment every `PROXY_HEARTBEAT_MS` while no delta is due (backoff, compaction, a slow model).
- **Settlement.** On `done`, read the committed answer entry and emit any remainder, so the concatenated deltas equal the committed text exactly. Then the finish chunk, the usage chunk when requested, and `data: [DONE]` once.
- **`finish_reason`** comes from the answer's `stopReason`: `stop` to `stop`, `length` to `length`. A `length` answer (cut at the model's output budget, 4096 tokens) must not be reported as `stop`, because `speech-to-speech` treats it as incomplete.
- **`usage`** is the answer entry's usage: `prompt_tokens` = input + cache read + cache write, `completion_tokens` = output, `total_tokens` = their sum, `prompt_tokens_details.cached_tokens` = cache read.
- **Backpressure.** When `res.write` returns false, wait for `drain`; past `PROXY_SLOW_CLIENT_MS` treat the client as disconnected.
- **Stable identity.** `id` derives from the conversation and answer entry IDs, so a replayed response repeats its `id`.
- **`watch.stop()` runs in `finally` for every request**, stream or not.
- Non-streaming requests wait for settlement and return one `chat.completion` object.

#### 3.6 Disconnect, timeout, and abort
- Each request keeps a `finished` flag and an `AbortController`. `res.on('close')` and `req.on('aborted')` act only when `finished` is false, because `close` also fires after a normal `res.end()`.
- A disconnect before admission aborts the controller; reconciliation checks it before every submit, so nothing is admitted for a client that left.
- A disconnect after admission aborts the turn with the rule the voice path already uses in `#handleStop`: if the submission ID is in `LiveDoc.run.inputs`, `harness.abortTask(run.taskId, CTX)`; otherwise `harness.abortSubmission(submissionId, CTX, conversation.id)`. `abortSubmission` withdraws a queued input only and answers `already_placed` for a placed one. Then wait for `conversation.waitForIdle(CTX)`, bounded by 10 s.
- `Submission.wait()` cancellation only cancels the wait, never the work, so the request timeout calls the same abort path and then answers 504.
- **Restart.** The proxy keeps no in-memory state besides the per-key chains and the request counter. `startGateway` already calls `harness.resume()` after its stop reconciliation; pi-durable retries a run a crash interrupted, and a client's retry then attaches or replays.

#### 3.7 Errors
Every error is `{ "error": { "message", "type", "param", "code" } }`. The `/v1` router handles its own errors and never falls through to the gateway's `{ code, message }` handler.

| Situation | Status | `type` | `code` |
|---|---|---|---|
| Malformed JSON, invalid `messages`, bad key, bad parameter | 400 | `invalid_request_error` | the rule that failed, or `unsupported_parameter` |
| Body over `MAX_CHAT_BODY_BYTES` | 413 | `invalid_request_error` | `request_too_large` |
| Wrong method | 405 | `invalid_request_error` | `method_not_allowed` |
| Missing or wrong bearer key | 401 | `invalid_request_error` | `invalid_api_key` |
| Host or Origin not allowed | 403 | `invalid_request_error` | `forbidden` |
| Unknown `model` | 404 | `invalid_request_error` | `model_not_found` |
| Over `PROXY_MAX_CONCURRENT_REQUESTS` | 429 | `rate_limit_error` | `rate_limit_exceeded` |
| `brain.models.checkAuth()` fails before admission | 503 | `server_error` | `model_not_configured` |
| Run failed: `model_error` | 502 | `server_error` | `upstream_error` |
| Run failed: `no_model`, `interrupted`, `restart_limit`, `faulted`, `orphaned`, `turn_limit` | 503 | `server_error` | the reason |
| Request timeout | 504 | `server_error` | `timeout` |
| Harness failed (`SessionFailed`) | 500 | `server_error` | `storage_failed` |

- `checkAuth(brain.model.provider)` runs before admission, as `TurnStore.admitTurn` does. Without it a missing key becomes a failed run after retry backoff instead of an immediate 503.
- After the stream is open, the same failures are `data: {"error": { ... }}` followed by close, with no `[DONE]`.
- Upstream detail text is clipped to 200 characters with the existing `clipDetail`, because `runFailure.detail` carries the raw provider error body.

#### 3.8 Logging
- One line per request when it ends: method, path, status, model, stream flag, a hash of the conversation key, duration, finish reason or failure reason, token usage.
- Never logged: `Authorization`, `PROXY_API_KEY`, message content. This is the gateway's existing rule and `/v1` is where it is easiest to break.
- A startup `warn` when `PROXY_API_KEY` is unset: "`/v1` is open to every local process".

### 4. Gateway router and wiring

#### [MODIFY] [gateway/src/index.ts](gateway/src/index.ts) — fixes G25, G29, G31
- Select the voice provider from configuration: `options.voiceProvider` (tests), else `DisabledVoiceProvider` when `config.voice.provider === 'none'`, else `LocalSidecarVoiceProvider`. Today the sidecar client is built unconditionally, so `none` would still call port 8300.
- In `routeHttp`, after `requestAllowed` and before the static fallback, route `/v1/models`, `/v1/models/{id}`, and `/v1/chat/completions` to the proxy.
- `requestAllowed` and `originRequiredFor` are **not changed**. `originRequiredFor` only requires an Origin on mutating `/api/*` calls, so the original "update" step was a no-op, and the Origin-when-present check is what stops a web page from posting to `/v1` from another site.
- Construct `HuggingFaceEmbedder` only when retrieval is first used. In the live profile it is built at startup today, which may download a model a proxy-only setup never uses.
- The browser WebSocket path returns `voice_disabled` for utterances and replays when voice is `none`.

### 5. Tests

#### [MODIFY] [gateway/package.json](gateway/package.json) — fixes G32
```json
"test": "… && npm run test:recovery --silent && npm run test:proxy --silent",
"test:proxy": "npm run build --silent && npm run build:test --silent && node --test \"dist-test/test/openai-proxy.test.js\""
```
`npm test` currently runs five suites and would never execute the new file.

#### [NEW] [gateway/test/openai-proxy.test.ts](gateway/test/openai-proxy.test.ts) — fixes G33
Fake profile, temporary data directory per test, `startGateway` with an injected fake voice provider, delayed fake brain (`FAKE_BRAIN_DELAY_MS`) where a turn must be interrupted, and model requests counted through the existing `test/helpers/fake-proxy.ts`.

| # | Verifies |
|---|---|
| 1 | `GET /v1/models` shape with `created`; `GET /v1/models/{id}` is 200, an unknown ID is 404 `model_not_found`. |
| 2 | Non-streaming response: object shape, content equals the fake brain's answer, `finish_reason: "stop"`, `usage` present, `model` is the served ID. |
| 3 | Streaming: deltas concatenate to the committed answer, first chunk carries the role, one `finish_reason`, one `[DONE]`, no usage chunk unless `include_usage`, and with it a `choices: []` usage chunk. |
| 4 | Errors carry the OpenAI envelope: malformed JSON, missing `messages`, last message not `user`, `tools`, mid-history `system` (message contains the phrase `speech-to-speech` matches), image part, oversize body, wrong method. |
| 5 | Policy: a non-loopback or wrong-port `Host` is 403; a disallowed `Origin` is 403; no `Origin` with a loopback `Host` is 200. |
| 6 | Auth: with `PROXY_API_KEY`, no header and a wrong key are 401 and the right key is 200; without the setting loopback is open. |
| 7 | Growth under a key: turn 2 stays in the same conversation ID and costs one model request. |
| 8 | Exact repeat replays: same `id`, same content, model request count unchanged. |
| 9 | Edited history, and a new chat under the same key, produce a new conversation ID. |
| 10 | Without a key two requests with the same first message get separate conversations. |
| 11 | A leading `system` message becomes the conversation's instructions. |
| 12 | Above `PROXY_MAX_CONCURRENT_REQUESTS`: 429 with `Retry-After`. |
| 13 | Disconnect mid-stream: the run ends with `runFailure.reason === "aborted"`, the next request succeeds, no further model request. |
| 14 | Disconnect after completion: no abort; the answer still replays. |
| 15 | Request timeout: 504 and the run is aborted. |
| 16 | Kill the gateway mid-run and restart on the same data directory (the `test/recovery.test.ts` pattern): a retried request attaches or replays, with one model request per turn. |
| 17 | A retried attempt ends the stream with an SSE error and no `[DONE]`. Needs the live profile against `test/helpers/fake-proxy.ts` dropping the first attempt, because the scripted fake brain cannot fail mid-stream. |
| 18 | `PROFILE=live` with `VOICE_PROVIDER=none` boots with brain settings only; a WebSocket utterance answers `voice_disabled`. |
| 19 | Request logs contain no message content and no key. |

### 6. Documentation

#### [MODIFY] [README.md](README.md), [.env.example](.env.example) — fixes G35
- "What leaves this machine" gets a row for `/v1/chat/completions`: the full request history, system prompts included, goes to `BRAIN_BASE_URL`. That is a wider disclosure than the voice path's bounded question and passages.
- Document `VOICE_PROVIDER=none`, the three `PROXY_*` settings, the ignored and rejected parameters, and `npm --prefix gateway run test:proxy`.

---

## Execution & Swarm Mode Protocol

When executing this plan (including in **swarm mode**), follow this strict two-stage handoff:

1. **Stage 1 — Full Implementation & Automated Verification (No `.env` or API keys required)**
   - Scaffold `gateway/` (Section 0 / Appendix C), `.env.example`, and all source/test files (`config.ts`, `voice-provider.ts`, `openai-proxy.ts`, `index.ts`, `openai-proxy.test.ts`, `README.md`).
   - Run `npm --prefix gateway run build`, `npm --prefix gateway run test:proxy`, `npm --prefix gateway run test`, and **Manual Verification Phase 1 (`PROFILE=fake`, `VOICE_PROVIDER=none`)**.
   - **Do not** create `.env` with placeholder secrets, and **do not** attempt any live OpenRouter calls.

2. **Mandatory Ping Gate — Halt & Wait for User `.env` Setup**
   - Once Stage 1 passes completely, **halt execution and ping the user** with a summary of the completed build and test results.
   - Instruct the user to copy `.env.example` to `.env` and insert their real OpenRouter `BRAIN_API_KEY` (and confirm `PROFILE=live`, `BRAIN_BASE_URL=https://openrouter.ai/api/v1`, `BRAIN_MODEL`, `VOICE_PROVIDER=none`).
   - **Wait** for the user's explicit go-ahead before running Stage 2.

3. **Stage 2 — Live OpenRouter Verification (After User Confirmation)**
   - Run **Manual Verification Phase 2** against live OpenRouter (`curl`, OpenAI SDK, and `speech-to-speech`).

4. **Stage 3 — Simulated Production Launch & Client Handoff (After All Verification Passes)**
   - Start and keep running the full Pi Durable server in live proxy mode:
     ```sh
     npm --prefix gateway run build && node gateway/dist/index.js
     ```
   - Report the ready-to-use OpenAI-compatible endpoints and auth configuration to the user:
     - **Base URL (OpenAI SDK / `speech-to-speech --responses_api_base_url`)**: `http://127.0.0.1:8310/v1` (or `http://127.0.0.1:<GATEWAY_PORT>/v1`)
     - **Chat Completions URL**: `http://127.0.0.1:8310/v1/chat/completions`
     - **Models URL**: `http://127.0.0.1:8310/v1/models`
     - **API Key (`PROXY_API_KEY`)**:
       - If `PROXY_API_KEY` is set in `.env` (must be distinct from `BRAIN_API_KEY`), clients must send `Authorization: Bearer <PROXY_API_KEY>` (OpenAI SDK `api_key="<PROXY_API_KEY>"` or `speech-to-speech --responses_api_api_key "<PROXY_API_KEY>"`).
       - If `PROXY_API_KEY` is unset, loopback clients can pass any non-empty placeholder string (e.g., `"not-needed"`). Never print or log the actual `PROXY_API_KEY` or `BRAIN_API_KEY` value.
     - **Third-Party OpenAI-Compatible Chat Clients**:
       - Enter **Base URL** `http://127.0.0.1:8310/v1`, **API Key** `<PROXY_API_KEY>` (or any placeholder if unset), and **Model** `<BRAIN_MODEL>` (fetched from `GET /v1/models`).
       - *Note*: Server-side/desktop/CLI chat clients work directly on loopback; browser-based UIs on another origin require CORS (out of scope in v1).

---

## Verification Plan

### Automated tests

Run from the workspace root:

```sh
npm --prefix gateway run test:proxy   # builds dist and dist-test, runs the suite above
npm --prefix gateway run test         # every existing suite plus test:proxy
```

### Manual verification

**Phase 1: fake profile.** No network, no credentials, no gate. `PROFILE=fake` and `VOICE_PROVIDER=none`, then:

```sh
npm --prefix gateway run build && node gateway/dist/index.js
curl -N http://127.0.0.1:8310/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"<id from /v1/models>","messages":[{"role":"user","content":"Hello"}],"stream":true}'
```

Then the same call without `"stream"`, a call with `"stream_options":{"include_usage":true}`, one with `"tools"`, and one with a wrong `model`. Then an OpenAI SDK script with `base_url="http://127.0.0.1:8310/v1"` and any placeholder key. Then `speech-to-speech --llm_backend chat-completions` pointed at the gateway.

**Phase 2: live OpenRouter. Ping-gated.** These calls spend credit on the real endpoint. Do not run them until the user has said go in the conversation (project decision 5). The user confirms the real `BRAIN_*` values are in `.env` themselves; the key never passes through chat.

1. Start the gateway in the live profile.
2. Repeat the `curl` and SDK calls from Phase 1 with `BRAIN_MODEL`.
3. Send the same request twice and confirm one request on the OpenRouter dashboard.
4. Run `speech-to-speech` end to end.

---

## `speech-to-speech` client notes

Read from its source on 2026-12-10 (`LLM/chat_completions_language_model.py`, `LLM/base_openai_compatible_language_model.py`, `LLM/chat.py`, `backend_registry.py`).

- The `chat-completions` backend is configured through `responses_api_base_url` and `responses_api_api_key` (it reuses the `responses_api` prefix). It injects the placeholder key `none` for a loopback URL, so nothing is needed unless `PROXY_API_KEY` is set.
- It sends its whole history on every turn, never sends `user`, and sends `tools` only when tools are configured. With no tools configured it lands on the stateless path.
- Streaming requests always set `stream_options: { include_usage: true }`; absent `usage`, `finish_reason`, and `tool_calls` are tolerated.
- Its warmup is a non-streaming call with `max_completion_tokens=64` (ignored by the proxy) and its request timeout defaults to 20 s.
- A mid-history `system` message is sent as `system`; on a rejection containing the phrase in 3.2 it retries once with the message framed as a user turn.

---

## Appendix A: gap analysis (2026-12-10)

Severity: **H** breaks the feature or wastes money, **M** wrong or unsafe in a realistic case, **L** polish.

| ID | Sev | Gap | Evidence | Fix |
|---|---|---|---|---|
| G1 | H | Goal promises tool/MCP execution; no change wires any tool. | `Harness.open(storage, { models, registry: createRegistry() })` (index.ts:947); brain.ts: "Neither profile registers tools". | Out of scope in v1; `tools` requests rejected; follow-up questions listed. |
| G2 | H | Plan assumes `gateway/` exists; it vanished during review. | Direct reads on 2026-12-10. | Starting point section; Appendix C contracts. |
| G3 | H | Plan streams "partial `AssistantEntry` updates"; entries are immutable. | `entries.d.ts`; `live.d.ts:148-160`. | Diff `docs["pi.live"].generation.message`. |
| G4 | H | A retried attempt restarts the text; a growing diff cannot unsend. | `generation.attempt`, `.retry`, `.deferred` (`live.d.ts`). | Baseline per attempt; attempt change ends the stream with an error. |
| G5 | H | Abort targeting unspecified; `abortSubmission` does not stop a placed input. | `harness/types.d.ts:946,951`; `submissions.d.ts:27-28`. | Reuse the `#handleStop` rule on `LiveDoc.run.inputs`. |
| G6 | M | `res.on('close')` also fires after a normal end; disconnect can precede admission. | Node `ServerResponse` semantics. | `finished` flag and `AbortController` fence. |
| G7 | M | A watch is attached per request and never stopped. | Plan text. | `watch.stop()` in `finally`. |
| G8 | M | Cancelling `wait()` never cancels work; no request timeout. | README Quick Start; `harness/types.d.ts:90`. | `PROXY_REQUEST_TIMEOUT_MS` plus explicit abort. |
| G9 | H | Follow-ups queue, and after a failed run stay queued until the next input: HTTP hang. | README "Busy Conversations", "Queued inputs after a failed run"; `inbox.d.ts`. | Never queue; continue only when idle; duplicates attach. |
| G10 | H | "History deduplication" has no idempotency; a known `requestId` is reused silently with other content. | README "Persist and Resume". | Digest-based `requestId` and the reconciliation table. |
| G11 | H | One shared default session key for all anonymous clients. | Plan text. | No key means one conversation per request. |
| G12 | H | A client history that differs from the transcript is silently ignored. | Plan text. | Client history authoritative; seed or rebuild. |
| G13 | H | Proxy conversations' prompt undefined; voice sessions use grounded prompts with citations. | index.ts:69, 629, 998; turn-store.ts. | No `AGENT_INSTRUCTIONS`, no retrieval; system message becomes `instructions`. |
| G14 | M | No durable key map, key validation, or key echo. | Plan text. | Session-scoped `proxy.keys` document (`documents.d.ts:9-11`); charset and count caps; response header. |
| G15 | M | Restart recovery promised, not specified or tested; startup reconciliation walks only session conversations. | index.ts:966-987. | Rely on `harness.resume()`; stateless adapter; restart test 16. |
| G16 | M | No credential preflight; a missing key fails after retry backoff. | turn-store.ts:271-274; an earlier executed check in this project. | `checkAuth` before admission, 503. |
| G17 | H | Only `model`, `messages`, `stream`, `user` parsed. | `chat_completions_language_model.py:215-216, 398`. | Parameter table. |
| G18 | M | `messages` validation and normalisation undefined. | Plan text; `chat.py:1421-1505`. | Rules in 3.2, including the phrase `speech-to-speech` matches. |
| G19 | H | Errors use the gateway's `{ code, message }` envelope; no mapping for upstream or in-stream failures. | index.ts:1160-1170. | OpenAI envelope and status table; SSE error event. |
| G20 | M | `finish_reason` is always `"stop"`. | Plan text; OpenAI reference. | Map from `stopReason`. |
| G21 | M | No `usage` in either mode. | `chat_completions_language_model.py:306-310, 345-347`. | Usage mapping; `choices: []` chunk when requested. |
| G22 | M | No role chunk, headers, heartbeat, or backpressure; `model` echoes the request; `/v1/models` lacks `created` and retrieve. | Plan text. | Streaming rules in 3.5; served model ID; model endpoints. |
| G23 | L | Reasoning never surfaced. | `chat_completions_language_model.py:47-54`. | Documented out of scope. |
| G24 | H | `/v1/*` unauthenticated; any local process can spend the credit. | Plan text. | Optional `PROXY_API_KEY`, constant-time compare, never logged. |
| G25 | M | Origin step is a no-op, and its wording invites dropping the Origin check that blocks cross-site posts. | index.ts:1047-1052. | No policy change; regression test 5. |
| G26 | L | No CORS, yet "OpenAI SDK" is claimed for any client. | Plan text. | Documented out of scope. |
| G27 | M | No body, concurrency, or key limits; the gateway caps every other input. | index.ts:64-67, 904-926. | Body cap, request cap, key caps. |
| G28 | M | No logging rule for `/v1`; raw upstream error text can escape. | index.ts:12-13; turn-store.ts:111-114. | Log line spec; `clipDetail`. |
| G29 | H | `VOICE_PROVIDER=none` as a config-only change has no runtime effect. | index.ts:948 builds the sidecar client unconditionally. | `DisabledVoiceProvider`. |
| G30 | M | Config change under-specified; the profile rule and two hardcoded value lists reject `none`. | config.ts:27, 308-318. | Exact rule, message, tests, docs. |
| G31 | L | Live profile builds the embedder at boot regardless of voice. | index.ts:938 (load timing not verified). | Construct on first retrieval. |
| G32 | M | New test file is not part of `npm test`. | package.json:15. | `test:proxy` script. |
| G33 | M | Five tests do not cover the contract. | Plan text. | Test matrix, 19 cases. |
| G34 | H | Manual verification calls the paid API without the project's live-verification gate, and has no fake-profile pass. | README "ping-gated live step"; project decision 5. | Two-phase verification. |
| G35 | L | README disclosure table and `.env.example` not updated. | README "What leaves this machine". | Documentation section. |

---

## Appendix B: what this plan relies on

**Read and confirmed on 2026-12-10**

- pi-durable 1.8.0 `dist/harness/live.d.ts` (`generation`, `LiveRun`, `RunFailureReason`), `harness/types.d.ts` and `harness/submissions.d.ts` (abort signatures), `documents.d.ts` (session scope), `entries.d.ts` (entry kinds), and `PI-DURABLE-README.md` (`requestId` reuse, busy conversations, failed-run queueing, watches).
- Gateway `config.ts`, `index.ts`, `brain.ts`, `session.ts`, `turn-store.ts`, `package.json`, both tsconfig files.
- `speech-to-speech` files cited under "Client notes".
- OpenAI API reference: `stream_options.include_usage` chunk and `finish_reason` values.

**Confirm at implementation start.** `gateway/node_modules` disappeared during the review, so these could not be re-read:

- A write entry's `model` accepts several model messages, and `requestId` is accepted on `write` drafts (seeding).
- Read and write calls for a session-scoped document.
- pi-ai `AssistantMessage.stopReason` values and `Usage` field names.
- `protocol.ts`, `voice-provider.ts`, `smoke.ts`, and `test/**` were never read; the `voice_disabled` code, the provider error class, and the test helpers are described from their call sites.
- When `HuggingFaceEmbedder` loads its model.
- That OpenRouter accepts the request shape pi-ai's generic `openai-completions` API produces (Phase 2).

---

## Appendix C: last-known contracts of the files this plan modifies

- **`gateway/package.json`**: `voice-agent-gateway`, `"type": "module"`, `engines.node >= 22.19.0`. Scripts `build` (`tsc -p tsconfig.json`), `build:test` (`tsc -p tsconfig.test.json`), `smoke`, `smoke:proxy`, `test` (`test:bootstrap`, `test:sources`, `test:text`, `test:browser`, `test:recovery`). Dependencies pinned exactly: `@earendil-works/chord`, `pi-ai`, `pi-durable` at `1.8.0`, plus the source stack (`busboy`, `ws`, and others a proxy-only rebuild can drop).
- **`tsconfig.json`**: `target` and `lib` ES2023, `module` and `moduleResolution` NodeNext, `outDir ./dist`, `rootDir ./src`, `declaration`, `sourceMap`, `strict`, `noUncheckedIndexedAccess`, `verbatimModuleSyntax`, `skipLibCheck`, `types: ["node"]`. `tsconfig.test.json` extends it with `rootDir .`, `outDir ./dist-test`, `noEmitOnError`, `allowJs`, and includes `src`, `test`, and `web`. The packages are ESM-only, so relative imports end in `.js`.
- **`config.ts`**: `loadConfig(env, { rootDir })` collects every issue and throws `ConfigError`; `parseVoice(env, issues, profile, rootDir)`; `VoiceProvider`; `describeConfig` never prints the API key.
- **`brain.ts`**: `createBrain(config)` returns `{ models, model, thinkingLevel }`; the live model is registered with `input: ['text']`, a 128k context window, and a 4096-token output budget; `createFakeBrain(script, { delayMs })`.
- **`session.ts`**: `InstanceLock` guards the data directory, because the harness SQLite file has no cross-process lock.
- **`index.ts`**: `startGateway(config, options)` takes the lock, builds brain, sources, `SessionStore`, SQLite storage, and the `Harness`, reconciles stop intents, calls `harness.resume()`, then serves. `requestAllowed(req, requireOrigin)` checks a loopback `Host` with the exact port and an `Origin` in `allowedOrigins` when one is sent. `originRequiredFor(req, path)` requires an Origin only for `POST`, `PUT`, `PATCH`, and `DELETE` under `/api/`. `#handleStop` holds the abort-targeting rule. The generic error handler writes `{ code, message }`.
- A stray duplicate, `gateway/src/voice-provider 2.ts`, sat in `src/` and was compiled with it. Its content was not read; delete it if `gateway/` is restored from a copy that still has it.
