Describe behavior, get implementing files and line ranges. MUST use first for unknown locations when available; {{#if hasGrep}}known strings/regex/symbols → `grep`, {{/if}}names → `glob`.
Timeout or judge unavailable? {{#if hasGrep}}Use `grep` for lexical search. {{else}}Narrow `path` or retry later. {{/if}}Unverified files may still match.
`query`: plain language, not regex; quoted phrases match whole. `grep_keywords`: likely verbatim terms, `[]` if unsure.
`path`: one directory or file, host path or internal URL (omp://, omp://<file>.md, skill://<name>, local://…); omitted = workspace root. Scope known subsystem; batch related questions. Searches live files, no index; no :start-end selector (judges whole files).
Hits strongest first: `path:start-end score snippet` (workspace-relative, or URL under URL scope); read returned ranges. Scores: absolute comparable 0–1 probability; below ~0.4 = weak evidence, so widen query{{#if hasGrep}} or use `grep`{{/if}} before concluding absence.
