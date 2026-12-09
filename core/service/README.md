# NeoCore daemon service

## Building the experiment

On `experimental/neocore`, run `bun install --frozen-lockfile` and `./build.sh`
at the repository root. The build produces `packages/coding-agent/dist/npic`.
The branch's `./install.sh` defaults to `~/.local/bin/npic` and rejects an
`NPI_DEST` with any other basename. The executable still reports the NeoPi
product version (`npi/<version>`); for test sessions, point
`PI_CODING_AGENT_DIR` at a separate profile.

The Go CLI is a separate build: from `core/`, run `go build ./cmd/neocored`.
`neocored serve` uses a deterministic fake model by default. A live model
port can be injected in Go, but the command does not yet start the service
below or launch the private TypeScript engine host.

## Model service

One Bun process per `neocored`. It owns model access: credentials, the model catalog, provider adapters and their retries. The daemon reaches it over a Unix socket and never holds a credential itself.

| File                                | What it is                                                                                                                               |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `main.ts`                           | The real entry. Reads the profile named by `PI_CODING_AGENT_DIR`; refuses to start without one, and refuses a profile under `~/.omp`.    |
| `serve.ts`                          | The listener: bearer check, then `POST /v1/pi/stream`, `GET /v1/models` and `GET /healthz`. Every other route of the router answers 404. |
| `slim.ts`                           | The slim, pull-based encoder for a streamed reply.                                                                                       |
| `fixture.ts`, `fixture-provider.ts` | The same service with a scripted provider and no profile, for tests.                                                                     |

Run from source: `bun --no-env-file core/service/main.ts --socket <path> --token-file <path>`. The process prints one JSON line when it listens and exits when its standard input closes. `core/internal/modelport` starts it that way (`modelport.Start`) and is the reader of its wire (`modelport.Service`).

## Wire

SSE over HTTP on the socket. A request is the body the pi-native route already accepts: `{ modelId, context, options }`, with `modelId` as `provider/id[@upstream]`. A reply is a sequence of frames, each under 128 KiB:

- `start`; block events `text_start`, `text_delta`, `text_end`, `thinking_*`, `toolcall_*`, `image_end`, each with `contentIndex`. A delta carries only the new text. `toolcall_start` carries `id` and `toolName`.
- `done_chunk { data }` any number of times, then `done { reason }`. The `data` strings, joined, are the JSON text of the whole assistant message, exactly as the provider adapter produced it.
- or `error { reason, class, errorMessage, retryAfterMs?, usage? }`. `class` is one of `retryable`, `usage_limit`, `context_overflow`, `aborted`, `consumer_stalled`, `reply_too_large`, `fatal`.
- `: keepalive` comments while the reader waits, and `data: [DONE]` after the terminal event.

A stream that ends without `done` or `error` is broken, not finished.

## Limits

| Limit                      | Default          | What happens                                                                                                                 |
| -------------------------- | ---------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `stallMs`                  | 60 s             | Bytes are waiting and the reader took none for this long: `consumer_stalled`.                                                |
| `softBytes`, `softStallMs` | 8 MiB, 2 s       | Above `softBytes` waiting, the shorter time applies.                                                                         |
| `hardBytes`                | 64 MiB           | The reader is this far behind, whatever it is still taking: `consumer_stalled`. The final message is not counted against it. |
| `replyChars`               | 32 Mi characters | The reply's text, thinking, arguments and image data exceed this: `reply_too_large`.                                         |

On `consumer_stalled` and `reply_too_large` the provider request is aborted, the backlog is dropped, and the stream ends with that one error. `/healthz` reports `slim.maxQueuedBytes`, the most any one stream ever held; the stalled-reader test asserts on it.

## Not here yet

- The render endpoint (system prompt and tool descriptions from the real builders).
- Generated images still travel inline in the final message. Writing them to the blob store and sending a `blob:sha256:` reference is not built, so there is no `blob_store_failed` class.
- `toolcall_delta` carries raw argument text only. The provider's partial parse is not sent; the parsed arguments arrive in the final message.
- The broker API for other daemons.

## Upstream edits

Both are in `packages/ai`, were approved by Main for exactly these lines, and do nothing unless a host sets the option.

| File and symbol                                                                      | The edit                                                             | Why no existing hook does it                                                                                                                                                                                                                                         | Covered by                                                                                                                                          |
| ------------------------------------------------------------------------------------ | -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/ai/src/auth-gateway/dispatch.ts`, `AuthGatewayRouteOptions.encodePiNative` | One optional field: an encoder for a streamed `/v1/pi/stream` reply. | The route's request handling (model, credential, auth retry, per-session provider state, usage record) lives in `handlePiNative`, which is not exported and calls the verbatim encoder directly. The only other way to change the encoding is to copy that function. | `core/service/slim.test.ts`: "set, the route answers through it and the message survives whole"                                                     |
| `packages/ai/src/auth-gateway/server.ts`, `handlePiNative`                           | One line: `(bootOpts.encodePiNative ?? piNative.encodeStream)(...)`. | Same.                                                                                                                                                                                                                                                                | `core/service/slim.test.ts`: "absent, the route answers in the verbatim encoding"; and `packages/ai/test/auth-gateway-pi-native.test.ts`, unchanged |
