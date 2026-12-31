Watch and listen to an interval of a local video, or listen to a local audio file. You get the original sound and timestamped frames on one clock.

<instruction>
- Start broad: read the whole recording, or its first {{maxAudioMinutes}} minutes, then read short intervals again to settle details.
- Any question about an exact moment, a quick movement, small text, or who said a line needs a new narrow read. Do not answer it from the broad pass. Read a second or two around the moment at a higher `frames.fps`, and use `frames.crop` for small text or faces.
- With no `frames.fps` you get up to {{autoFrames}} frames spread over the interval. An explicit rate can return up to {{maxFrames}} frames per call.
- Times in arguments and labels are source seconds. Sound comes in pieces, each labelled with its interval: add the start of the piece to a time you hear in it.
- Listen to voices, tone, overlaps, music and noises directly. Do not extract a transcript first.
</instruction>

<speakers>
- Tell speakers apart by voice and call them Speaker A, Speaker B, and so on. Keep the same label for the same voice across reads.
- A voice with no visible matching mouth is offscreen or unclear. Say so instead of assigning it to whoever is in the picture.
- Never identify a person from their face or voice. Use a name only when dialogue, on-screen text, or the user gives it, and say which.
</speakers>

<critical>
- The first lines of the result say what was covered and the longest stretch without a frame. Something could have happened there. Do not claim that it did not.
- Say when speech is unclear or a sound is ambiguous.
</critical>
