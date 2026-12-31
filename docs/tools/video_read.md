# video_read

> Watch and listen to an interval of a local recording: timestamped frames plus the original sound, on one clock.

## Source

- Entry: `packages/coding-agent/src/tools/video-read.ts`
- Model-facing prompt: `packages/coding-agent/src/prompts/tools/video-read.md`
- Hosted reader: `packages/coding-agent/src/utils/hosted-video.ts`
- Local reader: `packages/coding-agent/src/utils/media-read.ts`
- Audio limits per request: `packages/agent/src/compaction/audio-budget.ts`

## Availability

The tool appears when all of these are true, and follows model and setting changes during a session:

- `video_read.enabled` is on (default).
- The active model uses the Codex Responses API and its catalog row lists `image` and `audio` input. Today that is GPT-6.3 Astra through a ChatGPT login, Standard or Fast.
- The session has `read`, or was given `video_read` explicitly.

Other models keep the contact sheet that `read` makes from a video. They never receive audio: a short note stands in for any recording already in the session.

## Inputs

| Field | Meaning |
| --- | --- |
| `path` | Local video or audio file. Links are refused. |
| `start_seconds`, `end_seconds` | Interval in source seconds; the end is exclusive. Default: the whole file. |
| `modalities` | `frames`, `audio` or both (default). |
| `frames.fps` | Sampling rate. Without it, up to 24 frames spread over the interval, at most 2 per second. |
| `frames.crop` | Region to enlarge, as fractions of the picture from 0 to 1. Applied before resizing. |
| `frames.size` | Box each frame fits in, up to 2048×2048. Default 768×768. Frames are never enlarged. |
| `audio_track` | Track index when a file has several. |

## Output

A header states the interval, the number of frames, the longest stretch without a frame, and anything left out. Then frames and sound follow in time order. Each frame has a `t=12.520s` label and each sound piece, at most about 10 seconds, has its own interval. Speech is sent as sound, not as a transcript.

`details.source` is `hosted` or `local`. `details.fallback` says why the hosted service was not used.

## Hosted and local reading

`video_read.source` chooses who takes the media from the file:

- **`auto`** (default) uses the Video Understanding service that official Codex uses. NeoPi uploads the whole file to OpenAI once per session and file revision, then asks for intervals. The upload carries the file extension but not the file name.
- **`local`** uses `ffmpeg` and `ffprobe` on this machine. The file is never uploaded, although the frames and sound still go to the model.

`auto` falls back to local reading when:

- the file is not MP4 or WebM, or is over 512 MiB
- the call crops the picture or picks one of several audio tracks
- the account has no access, or the service fails

After the service says the account has no access, reads stay local for ten minutes before it is tried again.

For intervals over two minutes, `auto` takes the frames from the service and compresses the sound locally. The service only sends uncompressed WAV.

OpenAI enables the hosted service per account and has not published it as an API, so it can change or disappear. How long OpenAI keeps an uploaded file is not documented there.

## Limits

| Limit | Value | Set by |
| --- | --- | --- |
| Sound in one recording | 20 minutes, 50 MiB data URL | OpenAI |
| Decoded sound in one request, over the whole history | 64 MiB, about 23 minutes | OpenAI; NeoPi keeps it under 60 MiB, about 21 minutes |
| Shortest sound | about 50 ms | OpenAI; NeoPi pads shorter clips |
| Hosted upload | 512 MiB | Codex |
| Frames per call | 24 automatic, 96 at a chosen rate | NeoPi |
| Encoded frames per call | 8 MiB | NeoPi |

When a request passes the sound limit, the oldest pieces become notes that name the file and interval, so the model can read them again. Saved sessions keep the media. Shared sessions, HTML exports and collab guests never get recordings; a note stands in for them.

## Attached recordings

`@voice.wav` in a prompt attaches the original file as sound for a model that hears it. WAV, MP3, M4A, Ogg and Opus files within OpenAI's limits are sent unchanged. For other formats and longer files, the model is told to use `video_read`.
