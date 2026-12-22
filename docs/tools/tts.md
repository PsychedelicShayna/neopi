# tts

> Generate a speech audio file from text using the speech model role and write it to `output_path`.

## Source

- Entry: `packages/coding-agent/src/tools/tts.ts`
- Model-facing prompt: `packages/coding-agent/src/prompts/tools/tts.md`
- Speech role selection: `packages/coding-agent/src/config/model-resolver.ts`, role default chains in `packages/catalog/src/compat/rules/runtime/behavior.kdl` (`roleDefaultModels()`)
- Cloud transports: `packages/ai/src/speech/`
- Local voice catalog: `packages/coding-agent/src/tts/models.ts`
- Local worker client: `packages/coding-agent/src/tts/tts-client.ts`
- Session injection: `packages/coding-agent/src/sdk.ts` (`speechgen.enabled`)

The SDK registers this write-approved custom tool when `speechgen.enabled=true` (default `false`), unless tool registration is restricted or a same-named tool is already registered. Live setting changes add or remove the SDK-owned entry. The tool has `strict=false`.

## Inputs

| Field         | Type             | Required | Description                                                                                                                                          |
| ------------- | ---------------- | -------: | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `text`        | `string`         |      Yes | Text to synthesize. Must be `1..15000` JavaScript string characters.                                                                                 |
| `voice_id`    | `string`         |       No | Cloud voice id. Defaults: xAI `eve`, AssemblyAI `aai-kyla`, ElevenLabs George (`JBFqnCBsd6RMkjVDRZzb`), Soniox `Adrian`; OpenAI-compatible speech forwards it only when explicitly set. Local synthesis uses `tts.localVoice` instead. |
| `language`    | `string`         |       No | Speech language. When omitted, xAI sends `auto`, AssemblyAI and ElevenLabs send none, and Soniox sends `en` (it requires one). Ignored by local and OpenAI-compatible speech. |
| `output_path` | `string`         |      Yes | Destination resolved relative to session cwd. Case-insensitive `.wav` requests WAV; any other suffix requests MP3.                                   |
| `sample_rate` | `number.integer` |       No | Sample-rate override for every cloud backend except OpenAI-compatible speech; each validates its supported rates. Ignored by local speech.            |
| `bit_rate`    | `number.integer` |       No | MP3 bit-rate override for every cloud backend except OpenAI-compatible speech. Ignored by local speech.                                               |

## Outputs

- Success returns one text block and `details = { bytes, voiceId, codec, backend }`.
   - Cloud: `Saved <bytes> bytes to <path> (model=<provider>/<model>, voice=<voice>, codec=<codec>, cost=$<usd>).`; `cost` appears when the catalog prices the call.
   - Local: names the actual WAV path, `<model>/<voice>`, sample rate, and any container substitution.
   - `backend` is `"local-inference"` or the cloud API: `"xai-tts"`, `"openai-speech"`, `"assemblyai-tts"`, `"elevenlabs-tts"` or `"soniox-tts"`.
- No matching speech model, exhaustion of missing-key/HTTP failures, or a `null` local-worker response returns `isError: true` with one text block and no `details`.
- Other exceptions, caller cancellation, and transport timeouts propagate.

## Flow

1. Resolve cwd, destination, and requested codec.
2. Build the available `tts`-kind model pool and resolve `modelRoles.speech` plus `retry.fallbackChains.speech`. When no explicit configuration is present, the priority list is `local/phonon-31m`, `xai/grok-tts`, `xai-oauth/grok-tts`.
3. For MP3, reorder only non-explicit candidates so cloud models precede local models. Explicit primary/fallback slots retain their positions. WAV preserves the resolved chain order.
4. Try candidates sequentially:
   - `local-inference` splits text with the local boundary ladder, calls the worker for each segment with the selected model id, `tts.localVoice`, and `tts.localSpeed`, joins the PCM in order, and writes PCM16 WAV. File generation has no playback deadline, so it does not insert pacing delays. Per-call voice, language, sample rate, and bit rate are ignored.
   - `xai-tts` calls the selected model's `<baseUrl>/tts` through the model-registry credential resolver. It sends text, voice, and `language` (`auto` when the caller gives none), and an explicit `output_format` only when WAV or non-default sample/MP3 bit rates require it.
   - `openai-speech` calls the selected model's `<baseUrl>/audio/speech` with `{ model, input, response_format, voice? }`; voice is sent only when explicitly supplied. This includes compatible providers such as DeepInfra, not just OpenAI.
   - `assemblyai-tts`, `elevenlabs-tts` and `soniox-tts` call their provider's REST synthesis endpoint. WAV is PCM16 (raw PCM is wrapped), and each reports the billed characters or generated seconds, priced from the catalog.
5. Missing API keys, provider HTTP errors and a transport's validation error (an unsupported codec, sample rate or bit rate) advance to the next candidate. A local `null` response returns its error immediately; other failures do not trigger fallback.

## Modes / Variants

- Local: Phonon 31M on-device inference (native omp-natives runtime, English only, 24 kHz); always WAV/PCM16. Model weights (~68 MB) may need downloading before local inference can run.
- xAI: Grok Voice cloud synthesis; MP3 or WAV.
- OpenAI-compatible speech: selected cloud model and endpoint; MP3 or WAV.
- AssemblyAI, ElevenLabs and Soniox: MP3 or WAV; per-model text limits are enforced by the provider (AssemblyAI and Soniox 5,000 characters; ElevenLabs 5,000 for v3 up to 100,000 for v4).
- Legacy `providers.tts` values (`local`, `xai`, `deepinfra`) migrate to speech-role selectors on settings load. `providers.tts` and `tts.localModel` are removed; local model selection now comes from the speech role.

## Side Effects

- Filesystem: writes the destination, or a sibling `.wav` when the chain reaches local for a non-WAV destination.
- Network: cloud synthesis calls the selected endpoint; local model loading may download/cache weights.
- Session state: reads cwd, model registry, session id, speech-role settings, `tts.localVoice`, and `tts.localSpeed`.
- Cancellation: cloud requests combine the caller signal with a 60-second timeout; local synthesis receives the caller signal.
- Streaming: single-shot; no `onUpdate` progress.

## Limits & Caps

- Text limit: `1..15_000` JavaScript string characters for every backend.
- xAI defaults: voice `eve`, sample rate `24000`, MP3 bit rate `128000`.
- Built-in xAI voices: `ara`, `eve`, `leo`, `rex`, `sal`; custom voice ids are accepted.
- Default local model: `local/phonon-31m` (`gradium/phonon-31m-en`, pinned revision, q8 GGUF 64.5 MB + 12 voice embeddings).
- Default local voice: `harper`; the settings catalog also includes `hadley`, `delia`, `everly`, `easton`, `preston`, `miles`, `trevor`, `maeve`, `bryony`, `edwin`, and `hugh`. Speaking rate (`tts.localSpeed`) is clamped to `0.8`–`1.3`.

## Errors

- Empty candidate chain: `No available speech model matches the speech role.`
- All retryable candidates failed: `Speech synthesis failed for every candidate: <provider/model>: <error>; ...`.
- Cloud HTTP errors include status and at most the first 300 characters of provider detail.
- A local worker `null` response reports the model id and possible worker/model-download issue.
- Caller cancellation, the cloud timeout, filesystem write errors, unsupported speech APIs, and thrown local-worker failures propagate rather than becoming fallback results.

## Notes

- No local MP3 encoder is bundled. A local request for `speech.mp3` writes `speech.wav` and reports the substitution.
- There is no per-call model selector. Configure the speech role and fallback chain; local voice selection remains a setting.

## Paced local playback

Choose `local/kokoro-paced` for the speech role, or run
`npi say --model kokoro-paced --file notes.md`. The original `local/kokoro`
remains the default and keeps its existing spoken-reply and `say` behavior.
Paced playback measures synthesis time and PCM duration for every segment.
It waits until queued audio has only the predicted synthesis time plus the
safety margin left, then starts the next segment. Estimates learn within the
process across utterances; they are not persisted across restarts.

Settings appear under Providers / Services:

| Setting | Default | Effect |
|---|---|---|
| `tts.pacing` | `true` | Enable idle intervals for the explicitly selected paced engine. |
| `tts.pacingMarginMs` | `350` | Extra time before the next playback deadline. Increase for a busy machine. |
| `tts.pacingThreads` | `0` | ONNX intra-op threads for the paced engine. Zero preserves the runtime default; try two to reduce contention. |
| `tts.segmentMinChars` | `80` | Preferred minimum after the first segment. |
| `tts.segmentMaxChars` | `240` | Later segment target, clamped to 40–280 characters. |
| `tts.segmentFirstChars` | `80` | Short first segment target. |
| `tts.segmentMaxWords` | `40` | Word-count fallback for long clauses. |
| `tts.segmentSentences` | `true` | Prefer full-stop sentence endings first. |
| `tts.segmentCommas` | `true` | Prefer commas after sentence endings. |
| `tts.segmentConjunctions` | `true` | Next prefer a cut before `and`, `or`, or `because`. |
| `tts.segmentPunctuation` | `true` | Next try `: ; ! ?` and closing quotes/parentheses. |
| `tts.segmentEllipsis` | `true` | Treat a run of dots as one sentence ending. |

The last fallback is a word boundary. Closed quoted and parenthesized clauses
stay together, so a long enclosed clause can exceed the length target.
These segmentation settings also apply to the local `tts` tool's WAV output.
The old engine's streaming splitter does not use them.

Thinking speech already has an opt-in setting. `speech.mode=all` speaks text
and thinking blocks; the default `assistant` speaks text only. Speech itself
remains off until `speech.enabled=true`.

Pacing cannot guarantee uninterrupted output when synthesis takes longer than
the available audio, the machine stalls unexpectedly, or the model has not
yet supplied the next text segment. Such delays never reorder or overlap audio.
