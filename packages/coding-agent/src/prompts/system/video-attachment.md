The user attached a video preview as `[Video #{{index}}]` in their visible message.

Source path: `{{path}}`

{{#if videoRead}}
The attached image is only a thumbnail grid, without sound or exact times. Use `video_read` on this path to watch and listen before you answer about the video.
{{else}}
The attached image is a contact-sheet preview. Read this source path directly for full metadata or a specific frame (for example `{{path}}:412` or `{{path}}:1h5m42s`).
{{/if}}
