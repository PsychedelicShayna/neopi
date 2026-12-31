# Settings

`omp` resolves settings from built-in defaults, a persistent global config file, optional project-local config, one-shot CLI overlays, and in-memory runtime overrides. Reach for project settings when one repository needs a different provider set, model role, tool policy, memory backend, or UI behavior than your global defaults — without touching your machine-wide configuration.

Settings are stored as plain YAML mappings. Every key, its type, default, and enum values come from its setting definition (declared with `register(...)` next to the owning feature, e.g. `packages/coding-agent/src/tools/settings.ts`, and collected by `packages/coding-agent/src/config/all-settings.ts`). `omp config` exposes the complete schema; the interactive `/settings` panel exposes entries with supported UI editors. Some entries are conditional; numbers and arrays without UI choices remain config-file-only unless the setting opts into the panel's JSON editor (such as `contextFiles.extra`).

Settings label suffixes distinguish feature origin from the value's source scope. A green crescent marks a NeoPi addition in the latest published stable release; purple marks a nightly-only NeoPi addition. Gold, silver, and bronze stars mark the newest, previous, and older upstream sync cohorts. No marker means the row is not in the provenance inventory.

- For model/provider credentials, `.env` files, and the env-var table that resolves API keys, see [Providers](./providers.md).
- For custom model definitions in `models.yml`, see [Models](./models.md).
- For instruction files discovered into the agent context (`AGENTS.md`, `.omp/`, etc.), see [Context files](./context-files.md).
- For the full catalog of environment variables, see [Environment variables](./environment-variables.md).
- For prompt words that activate specialized per-turn behavior, see [Magic keywords](./magic-keywords.md).

Use **Settings > Chronicler**, next to **Memory**, to configure Chronicle capture, indexing, recall, and backfill. See [Chronicle settings](./chronicle.md#settings) for defaults and examples.

## Where settings live

| Scope             | Path                                                          | Read behavior                                                                                                                            | Write behavior                                                                                          |
| ----------------- | ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Global            | `~/.omp/agent/config.yml` (or existing `config.yaml`)         | The main persistent settings file. `config.yml` is the canonical write target; an existing `config.yaml` is loaded and updated in place. | `/settings global`, `omp config set`, and `omp config reset` write here.                                |
| Global legacy     | `~/.omp/agent/settings.json`                                  | Considered for migration only when neither main YAML filename exists.                                                                    | Not written; renamed to `settings.json.bak` after a non-empty migrated YAML file is successfully saved. |
| Project           | `<cwd>/.omp/config.yml` (plus `.omp/settings.json`)           | Loaded when the process working directory has a non-empty `.omp/`.                                                                       | `/settings project` writes to the native project configuration.                                         |
| Project legacy    | `<cwd>/.omp/settings.json`                                    | Still read; project `config.yml` is merged on top of it.                                                                                 | Not written by settings commands.                                                                       |
| Session           | `settings.yml` in the session directory beside the transcript | Loaded with the saved session, independently of the working directory.                                                                   | `/settings session` writes here when kept on quit. Edits stay in memory when there is no session file.  |
| CLI overlay       | Any file passed with `--config <file>`                        | Loaded after global and project settings, for that one process. Repeatable.                                                              | Never persisted.                                                                                        |
| Runtime overrides | In-memory only                                                | Set by settings overrides such as `--approval-mode`, role flags, and feature env vars.                                                   | Never persisted.                                                                                        |

The global paths above describe the default profile. `omp --profile work` selects `~/.omp/profiles/work/agent` instead, isolating settings, auth, sessions, and caches. `OMP_PROFILE` also selects a profile; `PI_PROFILE` is its compatibility fallback only when `OMP_PROFILE` is absent. An explicit `--profile` wins over both, and `--profile default` selects the default profile.

`PI_CODING_AGENT_DIR` relocates the default profile's agent directory, including `config.yml` and its agent data. Named profiles derive their own agent directory and ignore this override. Use `omp config path` (or `omp --profile work config path`) to print the active settings directory.

On Linux and macOS, configured `XDG_DATA_HOME`, `XDG_STATE_HOME`, and `XDG_CACHE_HOME` can redirect data/state/cache when the corresponding `omp` directories exist. Named profiles require the corresponding `omp/profiles/<name>` directory. This does not move `config.yml`: it stays under the active agent directory, while `agent.db` and other categorized data may live elsewhere. `omp config init-xdg` creates the base directories but does not migrate files or set environment variables.

Native project settings are intentionally scoped to the process working directory's `.omp/` folder — settings discovery does **not** walk ancestor directories looking for the nearest `.omp/`. Other discovery providers (Claude, Codex, Gemini, Cursor, OpenCode) can also contribute project-level settings from their own files; those are read-only from `omp` settings commands and can be turned off by provider id (see [Provider and source disabling](#provider-and-source-disabling)).

Project Apply uses that same cwd-local rule: it compares resolved `.omp` settings directories, not raw cwd strings. Sessions started in a subfolder do not load their parent's native project settings and therefore are not targeted by Apply for that parent. A sibling project is separate too; aliases resolving to the same settings directory are equivalent.

### Live synchronization

Long-lived interactive and RPC sessions reload global and project settings when their files change. Directory watches survive atomic file replacement; a one-second metadata check catches dropped notifications, retries failed watches, and re-arms watches when a directory is replaced. Invalid edits keep that layer's last good values while other valid layers continue updating.

Control clients can request an immediate durable refresh with `reload_settings`, using `scope: "global"`, `scope: "project"` with `projectDir`, or `scope: "session"`. Project requests apply only when the receiver loads the same resolved native project settings directory. A session request refreshes only the receiving session's bound settings sidecar and requires a persisted session. `broadcastSettingsReload(scope, projectDir?)` notifies other published sessions concurrently and returns `{ notified, failed, unsupported }`; unresponsive targets have short connection/request timeouts. Old binaries that reject this command count as unsupported and need restarting on an updated build. A session-only apply never broadcasts. Each receiver reads its own profile from disk; global Apply does not copy settings between profiles.

Reloading preserves higher-precedence project, CLI, and session/runtime overrides. A global change hidden by one of those overrides is not a missed notification.

Control `settings_set` and `settings_unset` write to the addressed host's `global`, `project`, or `session` file layer. The default is `global`; `persist` is its compatibility alias. Session writes require a persisted session. Use `scope: "runtime"` to edit only the host's in-memory override. Member edits change only the selected layer, and removing its last member removes the setting from that layer. These commands do not broadcast a reload; other hosts may still pick up shared-file changes through their normal file watchers. Credential write replies omit the value when `control.secretInput` is off.


## Config file formats

The canonical global file is YAML at `config.yml`; `config.yaml` is accepted as a compatibility filename. The generic config loader used for other files (for example `models.yml`) accepts `.yml`, `.yaml`, `.json`, and `.jsonc`:

- When a `.yml`/`.yaml` path is requested and only a sibling `.json` exists, it is migrated to YAML automatically (idempotent, once per process).
- `.json` and `.jsonc` configs are read as-is, with no migration.
- Empty YAML (or YAML `null`) is treated as an empty settings mapping. Other non-mapping top levels are invalid. On writable startup, `omp` moves a syntactically invalid or non-mapping persistent settings file to a uniquely named `.broken-*` backup and exits with the original error and backup path. A `--config` overlay with a bare array/scalar is also a hard error, but is not moved.
- Invalid values for ordinary schema entries warn and read as their schema defaults. Settings with explicit validators, such as per-agent compaction triggers or provider concurrency limits, can reject the configuration instead. Unknown keys in hand-written files are not a substitute for a registered setting.

### Optional TOML overlay

Place `config.toml` beside the global `config.yml` or `config.yaml`, or in the current project's `.omp/` directory. The legacy name `settings.toml` still works when `config.toml` is absent. Having both is an error, even if one is empty. Missing, empty, and comment-only files leave YAML settings unchanged. TOML-only main settings also load without YAML.

For each **top-level key**, a TOML value replaces the entire YAML value at that scope. Tables and arrays are not deep-merged or concatenated. For example, `[compaction]` with only `enabled = false` discards the YAML `compaction` table's other entries; those entries fall back to lower scopes or schema defaults. Project settings still override global settings, and explicit `--config` YAML overlays and runtime overrides retain their existing precedence.

Generate a documented, reproducible defaults file without reading your current settings:

```bash
npi config dump-toml > settings.defaults.toml
```

The output includes every registered setting and its schema default. Unset defaults remain comments. Review it before copying it to `config.toml`; a fully populated overlay pins defaults and replaces matching YAML keys. Regenerate it after upgrades to see new settings. Invalid TOML is a hard error naming the file, never a silent fallback. Live settings reloads watch both TOML filenames in user and project directories.

The settings panel, `config set`/`reset`, and other Settings setters save to the selected TOML file when one exists at the edited scope, and to YAML otherwise. Global and project saves use the existing lock, atomic replacement, expected-value checks and conflict receipts. A TOML file appearing or disappearing after a settings load rejects the pending save; reload before retrying. YAML bytes stay untouched during a TOML save.

Saves preserve untouched TOML top-level keys, their comments and formatting. An edited top-level table is rewritten as an inline table: its internal comments, quoting, spacing and table layout are not retained. Standalone comments are retained, though their position relative to rewritten keys can change. Explicit-clear metadata is regenerated. Editing a nested key absent from TOML copies its effective YAML top-level table first, so sibling values remain intact. Clearing a whole top-level key writes an explicit null marker instead of exposing the YAML value underneath.

#### Convert your existing settings

Conversion is explicit and takes effect immediately. Subsequent settings saves use TOML, so no YAML-save warning or `--yes` acknowledgment is needed.

```bash
npi config to-toml                         # user and current project main settings, when present
npi config to-toml /path/to/config.yaml     # one explicit main settings file
npi config to-toml /path/to/config.yml --force
```

Conversion writes the replacement-extension sibling `config.toml` with private permissions, leaving YAML bytes unchanged. It carries the full parsed YAML, including unknown extension keys, credentials, nested tables, mixed arrays, arrays of tables and multiline text. It does not add registry defaults. Existing TOML is never overwritten without `--force`. A legacy `settings.toml` must be reconciled or moved first, because creating a second overlay would be ambiguous.

The converter reports dropped YAML comments and expanded anchors/aliases by path without printing values. It rejects cycles, multiple documents, non-string mapping keys, unsupported tags, date/time values, and integers or string control characters that the installed reader cannot recover exactly. Date-looking YAML strings remain strings. Quoting and block-scalar style are normalized. Every emitted document is parsed with `Bun.TOML.parse` and checked against the complete parsed YAML before publication. Tabs use literal TOML tabs because this Bun version swaps the `\t` and `\f` escapes. NUL, form feed, other unsupported control characters and unpaired surrogates are reported rather than changed.

TOML has no native null. NeoPi reserves `[__npi]` with `version = 1` and `null_paths`, a list of JSON Pointer paths, to preserve explicit clears. Null object entries are omitted and recorded; null array slots use an empty-string placeholder plus a recorded path. Escape `~` as `~0` and `/` as `~1` in each path segment. Decoding restores nulls before applying top-level precedence, so a YAML value cannot reappear under a TOML clear. For example:

```toml
[roleSettings.custom]

[__npi]
version = 1
null_paths = ["/roleSettings/custom/temperature"]
```

This clears the custom role's temperature rather than inheriting its YAML value. Removing that entire top-level TOML override and its null paths restores YAML fallback. `__npi` in source YAML is a conversion conflict, not a key the converter silently removes. Undefined/unset values are not null and are rejected by the general writer.

### TOML siblings for other configuration files

Every YAML configuration file NeoPi reads may have a TOML file of the same name beside it, with `.yml`/`.yaml` replaced by `.toml`. If the TOML file exists, it takes precedence. Without it, behavior is unchanged. A TOML file is never created implicitly; only `npi config to-toml` writes one.

| File                                                                                                     | TOML sibling                                                       | Precedence at one location                             |
| -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------ |
| `config.yml` / `config.yaml` (global and project)                                                        | `config.toml` (legacy `settings.toml`)                             | Per top-level key                                      |
| Session `settings.yml`                                                                                   | `settings.toml`                                                    | Per top-level key                                      |
| `--config` / `PI_CONFIG_FILES` overlay `X.yml`                                                           | `X.toml`; a `.toml` overlay path is also accepted directly         | Per top-level key                                      |
| `models.yml` / `models.yaml`, including relocated paths                                                  | `models.toml`                                                      | Whole file                                             |
| `WATCHDOG.yml` / `WATCHDOG.yaml`                                                                         | `WATCHDOG.toml`                                                    | Whole file                                             |
| `keybindings.yml` / `keybindings.yaml` / legacy `keybindings.json`                                       | `keybindings.toml`                                                 | Whole file                                             |
| `lsp.yml`, `.lsp.yml`, `dap.yml`, `.dap.yml` (and `.yaml`), plus plugin `lspServers` files               | `lsp.toml`, `.lsp.toml`, `dap.toml`, `.dap.toml`                   | Whole file                                             |
| `secrets.yml`                                                                                            | `secrets.toml`, with the rule list under `secrets` (`[[secrets]]`) | Whole file                                             |
| Markdown frontmatter in `X.md` / `X.mdc` (agents, skills, rules, commands, prompts, tools, instructions) | Sidecar `X.toml`                                                   | Whole frontmatter; the body stays in the markdown file |

Cross-location precedence is unchanged: user before project, ancestors before the leaf directory, profile inheritance and provider shadowing behave as before. The TOML file only decides what one location contributes. `npi update` reads its channel and mode through the same main-settings precedence and saves a channel change to `config.toml`/`settings.toml` when one exists. Ctrl-G on session settings opens the session `settings.toml` when it exists.

Invalid TOML fails closed. It is reported like invalid YAML for that file, and the YAML beside it is never used instead. "Invalid" means rejected by Bun's TOML reader, which accepts some malformed input such as an unclosed `[[table]` header. Editor, menu and RPC saves write the TOML file when it exists, through the same lock, atomic replacement and conflict checks as the YAML save, and leave YAML bytes untouched. A legacy JSON-to-YAML migration does not run when a TOML sibling exists. The explicit-null `[__npi]` convention above applies to every family.

A frontmatter sidecar that is invalid, unreadable, or shared by both `X.md` and `X.mdc` skips that file with a warning instead of using its YAML fence. Saves from the agents hub, `npi agents unpack --force` and managed skills write metadata to an existing sidecar and only the body to the markdown file.

Prompt chains are TOML-only. Startup imports older chain rosters into `CHAINS.toml` in their owning directory only when TOML is absent. An existing TOML roster retires its YAML siblings; interrupted imports with pending records can still finish. A failed import leaves that source untouched for retry after repair, without blocking other imports or startup. While a preferred `CHAINS.yml` needs repair, its usable names are reserved in `CHAINS.toml.imported` so a selection cannot silently run a lower-scope chain instead. Startup releases those names after the source is imported or deleted, but not on a read error. User and Project chain files can link to dotfiles. The editor refuses writes through shared scope targets; deleting the last chain through a symlink removes only the link. The editor can create the TOML file, including under the current session’s artifacts.

Copying an advisor to another scope saves it disabled. If the implicit default was running, it stays active until you enable the copy or configure an explicit roster. An activation set can select a disabled copy by ID; clearing the set restores normal activation. Disabling an advisor after enabling it does not restore the implicit default.

For `WATCHDOG.toml` and `CHAINS.toml`, an editor save rewrites only an edited `advisors` or `chains` list, as `[[advisors]]` or `[[chains]]` tables at the end of the file; comments inside that list are not kept, while other keys and comments keep their bytes. An editor never recreates a TOML roster that was deleted while it was open.

Run `npi config to-toml <file>` on any of these files to write its sibling from the full parsed YAML; for markdown, the sidecar receives the raw frontmatter keys and the markdown file is untouched. `npi config to-toml --all [--force]` converts every recognized file in the user agent directory and the current project's `.omp/`, including session sidecars and frontmatter files; if two sources would write the same TOML file, neither is converted. Files read only from the working directory or home root (for example a top-level `lsp.yml`) must be passed explicitly.

## Reading and writing settings

Use the interactive `/settings` panel inside a session, or the `omp config` command from a shell. The CLI reads effective values including setting environment variables. The panel shows and edits merged settings-layer values, not environment-supplied values; descriptions note active env overrides so env credentials are never pre-filled or persisted.

Plain `/settings` opens at session scope by default. Set `settings.defaultScope` to `project` or `global` to open at a wider scope. Use `/settings global`, `/settings project`, or `/settings session` to explicitly edit one layer, or Ctrl+S to cycle the editing scope. Press F6 in normal Settings navigation to flush and apply durable changes to other running sessions (project applies only to sessions in the same project). Session scope stays local. Older sessions without reload support are listed as needing restart/upgrade, separately from failed reloads. Search and open editors own their keys: Ctrl+A moves to the start of the field, and Apply is inactive until you leave the field.

```bash
omp config list                 # all settings with current effective values
omp config list --json          # same, machine-readable
omp config list --scope global --json   # only what config.yml sets, as written
omp config get theme.dark       # one value
omp config get theme.dark --json
omp config set compaction.enabled false
omp config set defaultThinkingLevel medium
omp config reset steeringMode   # remove a key from config.yml so its default applies
omp config path                 # print the active agent directory
```

For users who want the full first-run animation on normal launches, set `startup.showSplash`:

```bash
omp config set startup.showSplash true
```

This only controls the startup splash animation. It does not rerun setup or change setup state, and `startup.quiet: true` still suppresses all startup chrome including the splash.

### Subcommands

| Command                        | Effect                                                                                                                                                                                                                                                                                            |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `omp config list`              | Print every setting grouped by tab, with its current value and type. `--json` emits an object keyed by setting path with `{ value, type, description }`. Configured credential fields are masked as `********` in human output; in JSON their `value` is omitted and `redacted: true` is emitted. With `--scope global` or `--scope project`, it lists only the keys that layer (`config.yml`, or the project's settings files for the current directory) sets, with the values as the layer holds them: path-scoped arrays (`enabledModels`, `enabledProviders`, `disabledProviders`) keep their `{ path, … }` entries instead of resolving them for the current directory, and `--json` emits `{ value, type, description }` per key. Defaults, other layers and environment variables are not consulted. |
| `omp config get <key>`         | Print the effective value of one key. Unknown keys exit non-zero. `--json` emits `{ key, value, type, description }`. This is an explicit single-key request, so credential values are returned unmasked.                                                                                         |
| `omp config set <key> <value>` | Parse `<value>` against the key's schema type, write it to the selected global TOML or YAML file, and print the value written. When another source still supplies the effective value, it says which instead (`--json`: `overriddenBy` is the env var name, or `project`, `overlay`, or `runtime`; `fallbackEnv` names a fallback env var used while the saved value is blank). |
| `omp config reset <key>`       | Clear the global key, masking underlying YAML when saving to TOML and allowing another scope or the schema default to apply. Prints the resulting effective value, masking non-empty credentials as `********`; JSON omits a credential's `value` and emits `{ key, redacted: true }`. |
| `omp config path`              | Print the active agent directory (honors `PI_CODING_AGENT_DIR`).                                                                                                                                                                                                                                  |
| `omp config init-xdg`          | On Linux and macOS, create the `omp` directories under the effective XDG data, state, and cache homes. It does not move existing files or set the XDG environment variables. Other platforms exit non-zero.                                                                                       |
| `npi config dump-toml`         | Write documented registry defaults as TOML to stdout without loading user settings. Redirect to a file to regenerate it. |
| `npi config to-toml [file] [--force]` | Convert full user and current project main YAML settings, or one explicit `config.yml`/`config.yaml`, to private `config.toml` siblings. Report unsupported values and lost YAML syntax. |

`omp config` with no subcommand lists settings. `--help` or `-h` displays command help. The `--json` flag is accepted by `list`, `get`, `set`, and `reset`. `--scope` is accepted by `list` only.

### Value parsing

`omp config set` parses the value string according to the target key's schema type. The string is trimmed first.

| Type    | Accepted input                                       | Notes                                                                                                |
| ------- | ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| boolean | `true`, `false`, `yes`, `no`, `on`, `off`, `1`, `0`  | Case-insensitive. Anything else is rejected.                                                         |
| number  | Any finite JavaScript number                         | `Infinity`/`NaN` are rejected.                                                                       |
| enum    | One of the key's allowed values, bare or JSON-quoted | Must match exactly; the error lists the valid values.                                                |
| array   | A JSON array                                         | e.g. `'["anthropic","openai"]'`. Must parse and be an array.                                         |
| record  | A JSON object                                        | e.g. `'{"bash":"prompt"}'`. Must parse and be a non-array object.                                    |
| string  | Bare text or a JSON-quoted string                    | Bare text is trimmed; JSON string contents are decoded. Multi-word arguments are joined with spaces. |

Keys must match a real schema path exactly. There is no shorthand — set `theme.dark`, not `theme`.

Setting-specific normalization and validation still apply after parsing. For example, provider concurrency limits must be positive numbers and are floored to whole requests.

### Where writes go

`omp config set`, `omp config reset`, `/settings global`, and persistent runtime settings changes write the global main configuration under the active agent directory. Runtime-only overrides are not saved. `/settings project` writes to the native project configuration (see [Project-local config](#project-local-config)). Model-role assignment or clearing with `modelRoleStorage: project` updates only the affected roles there; missing project roles fall back to global roles. Session overrides stay local unless you choose to save them to the project on quit.

Saves are debounced and re-read the file under a lock. Disjoint external edits are preserved. If an external writer changed the same global setting or model role after a local change was staged, the stale local change is skipped with a warning rather than overwriting the newer file value.

Saves through a symlinked main config preserve the link and update its resolved target. Targets containing `.` or `..` follow the operating system's rules: Windows collapses those segments before following intermediate links, while POSIX traverses each component on disk. A target such as `alias/../config.yml` can therefore name different files on the two platforms.

### Live file changes

Interactive sessions and RPC/RPC-UI hosts watch the main global file, project settings sources, and config overlays. Changes are reloaded after a short debounce, preserving runtime overrides. A layer that fails to parse or validate keeps its last good values and logs a warning; other valid layers can still refresh. Live reload does not move the invalid file to a `.broken-*` backup.

Symlinked configs follow edits to their target and replacement of any intermediate file or directory symlink, including profile links. After a link switches targets, subsequent edits to the new target are watched too.

Reloading changes the settings values available to consumers; startup-only work is not rerun. Provider-source switches take effect on the next discovery pass. Task/eval dispatch also reloads persisted settings before resolving a subagent's policy.

Routing changes to `modelRoles`, `retry.fallbackChains`, and `task.agentModelOverrides` apply to subsequent subagent launches and fallback decisions without restarting the host. `auth.accountPolicies` and `retry.usageReservePct` also update the long-lived account router for subsequent credential selection and quota checks. Reloading does not restart running subagents or switch a healthy active session's model; explicit runtime overrides still take precedence.

## Precedence

From lowest to highest priority, the effective value of a setting is built as:

```text
built-in defaults  <-  global config  <-  project config  <-  CLI overlays  <-  setting env var  <-  runtime overrides
```

From highest to lowest:

1. **Runtime overrides** — settings applied in memory for the current process, including `--smol`, `--slow`, `--plan`, `--approval-mode`, `--auto-approve`/`--yolo`, `--hide-thinking`, `--advisor`, `--external-thinking`, `--motion`, `--spinner-interval`, `--max-fps`, session-only settings writes, SDK `overrides`, and protocol-mode defaults. Never persisted. A flag outranks the setting's env var, so `PI_MOTION=none omp --motion full` runs with full motion. Other one-shot options such as `--model`, `--thinking`, `--service-tier`, `--no-lsp`, `--no-pty`, and `--api-key` affect session/model/transport options rather than all being registry settings. Protocol-mode defaults (RPC/ACP) hold only while nothing else configures the setting — an env var included: a settings write or reset of it, a `config.yml` or project edit picked up by a reload, or an ACP session's own project config replaces them.
2. **Setting env var** — an environment variable declared on the setting's definition (for example `PI_PY` for `eval.py`, `OMP_AUTH_BROKER_URL` for `auth.broker.url`). Parsed by the setting's type unless it declares a custom parser; unparseable text (such as `PI_EDIT_VARIANT=auto`) counts as unset. Booleans follow the `parseFlag` convention: empty counts as unset, `1`/`y`/`true`/`yes`/`on` (all-lowercase or all-uppercase) mean true, and any other value means false. A few are declared as fallbacks instead (`SEARXNG_*`, `MNEMOPI_EMBEDDING_MODEL`): they only replace the built-in default, so any configured layer wins over them — except a configured `null`, which counts as unset. `SEARXNG_ENDPOINT`, `SEARXNG_TOKEN`, and `MNEMOPI_EMBEDDING_MODEL` also apply when the setting is a blank string.
3. **CLI config overlays** — each `--config <file>`; later overlay files override earlier ones.
4. **Project settings** — `<cwd>/.omp/settings.json` then `<cwd>/.omp/config.yml` (and contributions from other discovery providers at project level).
5. **Global settings** — the active agent/profile directory's `config.yml` (or existing `config.yaml`).
6. **Built-in defaults** — from the setting definition.

A key that is unset at every layer resolves to its default at read time.

### Environment overrides

Environment variables are never written back to `config.yml`. Variables declared on a setting definition form the layer just below runtime overrides described above; others are read directly by the feature that owns the value (`PI_NO_PTY`) or applied as runtime overrides (`PI_SMOL_MODEL` sets the `smol` model role for the process). Relevant setting overrides and configuration selectors:

| Env var                                             | Overrides setting                                 | Notes                                                                                             |
| --------------------------------------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `PI_SMOL_MODEL`                                     | `modelRoles.smol`                                 | Also exposed as `--smol`.                                                                         |
| `PI_SLOW_MODEL`                                     | `modelRoles.slow`                                 | Also exposed as `--slow`.                                                                         |
| `PI_PLAN_MODEL`                                     | `modelRoles.plan`                                 | Also exposed as `--plan`.                                                                         |
| `PI_NO_PTY=1`                                       | (disables PTY bash)                               | Equivalent to `--no-pty` for the process.                                                         |
| `PI_PY`                                             | `eval.py`                                         | `PI_PY=0` disables the Python eval backend.                                                       |
| `PI_JS`                                             | `eval.js`                                         | `PI_JS=0` disables the JavaScript eval backend.                                                   |
| `PI_TINY_DEVICE`                                    | `providers.tinyModelDevice`                       | ONNX execution provider or `mlx` backend for local tiny models.                                   |
| `PI_TINY_DTYPE`                                     | `providers.tinyModelDtype`                        | ONNX precision for local tiny models.                                                             |
| `OMP_AUTH_BROKER_URL`                               | `auth.broker.url`                                 | Env value takes precedence over config.                                                           |
| `OMP_AUTH_BROKER_TOKEN`                             | `auth.broker.token`                               | Env value takes precedence over config.                                                           |
| `PI_CODING_AGENT_DIR`                               | (relocates default-profile agent dir)             | Named profiles ignore this override.                                                              |
| `OMP_PROFILE` / `PI_PROFILE`                        | (selects profile)                                 | `OMP_PROFILE` wins when present; `--profile` wins over env.                                       |
| `PI_EDIT_VARIANT`                                   | `edit.mode`                                       | `apply_patch`, `hashline`, `patch`, `replace`, `sloppy`, `magic`, or `none`; `auto` is unset. |
| `PI_EDIT_FUZZY`                                     | `edit.fuzzyMatch`                                 | Exact lowercase `1`/`true` enables; `0`/`false` disables; other text defers to config.            |
| `PI_EDIT_FUZZY_THRESHOLD`                           | `edit.fuzzyThreshold`                             | Parsed floating-point threshold from 0–1; invalid/out-of-range values are unset.                  |
| `PI_INTENT_TRACING`                                 | `tools.intentTracing`                             | Uses the boolean env parser.                                                                      |
| `PI_AUTO_QA`                                        | `dev.autoqa`                                      | Enables/disables automated tool issue reporting, subject to saved consent.                        |
| `PI_NO_THINKING_LOOP_GUARD`                         | `model.loopGuard.enabled`                         | Only `1` disables; other values do not override the setting.                                      |
| `SEARXNG_ENDPOINT` / `SEARXNG_TOKEN`                | `searxng.endpoint` / `searxng.token`              | Fallbacks when the setting is absent, null, or blank.                                             |
| `SEARXNG_BASIC_USERNAME` / `SEARXNG_BASIC_PASSWORD` | `searxng.basicUsername` / `searxng.basicPassword` | Fallbacks only when absent or null; configured empty strings remain valid credentials.            |
| `MNEMOPI_EMBEDDING_MODEL`                           | `mnemopi.embeddingModel`                          | Fallback when absent, null, or blank.                                                             |
| `PI_CONFIG_FILES`                                   | CLI config overlays                               | Platform path-list (`:` on Unix, `;` on Windows); files load in order before `--config` overlays. |

Provider API keys are resolved separately (stored auth, OAuth, `models.yml`, environment, and `.env` files); see [Providers](./providers.md) and the full [Environment variables](./environment-variables.md) reference.

## Merge rules

Layers are combined with a deep merge:

- **Objects are deep-merged** — keys present only in a lower layer are kept; keys present in a higher layer override.
- **Scalars and most arrays are replaced wholesale** by the higher-precedence layer. Rule-list arrays configured with `merge: "prepend"` (`bash.patterns` and `bashInterceptor.patterns`) are the exception: project and `--config` overlay entries prepend ahead of global entries (or the schema default when the global layer leaves the list unset), while a configured `null` or empty `[]` resets the list and runtime overrides still replace it wholesale.
- **A configured `null` counts as unset at read time**, so the schema default (or a fallback env var) applies rather than a lower-layer value. Project `modelRoles` entries are an exception: cleared/null project roles fall back to global roles.
- **Named model presets are resolved whole**, not deep-merged across layers. A project preset of the same name replaces the global preset. Runtime/overlay `null` entries can hide a lower-layer preset.

Use nested YAML mappings for dotted setting paths:

```yaml
theme:
   dark: titanium
   light: light

tools:
   approvalMode: write
   approval:
      bash: prompt
      read: allow
```

### Bash command approval patterns

`tools.approval` is a record keyed by tool name; dotted forms such as `tools.approval.eval` and `tools.approval.computer` identify entries in that record, not separate setting ids. Each entry sets that tool's default policy. One entry is not a tool: the literal key `computer.control` (`tools.approval["computer.control"]`, written `computer.control: allow` in YAML, never nested under `computer`) answers the `computer` tool's requests for foreground control; see [computer use](./computer-use.md#menus-held-input-and-task-control). For bash, you can add ordered command rules with `bash.patterns`; the first matching rule wins. Patterns support literal text plus `*` as a wildcard. Whitespace is the exception: before matching, every run of spaces, tabs, or newlines in both the pattern and the command collapses to a single space, and leading/trailing whitespace is trimmed. A newline in a pattern therefore matches any whitespace: `match: "*\n*"` behaves like `"* *"` and matches every command containing a space. A newline-specific rule is unnecessary to catch dangerous commands in a newline-separated list: `deny` and `prompt` rules check each segment (see below). `allow` rules reject unquoted newline command separators, but can approve commands containing quoted or escaped literal newlines when the full command matches.

Project (`.omp/config.yml`) and `--config` overlay `bash.patterns` entries are **prepended** ahead of global `~/.omp/agent/config.yml` rules rather than replacing them, so repository-specific build or lint allowances can be declared locally without duplicating global rules.

Leading `KEY=VALUE` environment assignments do not match an `allow` rule unless the pattern includes them explicitly or the variable name exactly matches an entry in `bash.allowedEnvVars` (or a per-rule `env` list); entries are literal names, not wildcards:

```yaml
bash:
   allowedEnvVars:
      - GOOS
      - GOARCH
      - CGO_ENABLED
      - CARGO_TARGET_DIR
   patterns:
      - match: "go test*"
        approval: allow
      - match: "bun run build:native*"
        approval: allow
        env: [CMAKE_GENERATOR]
```

Because a name-only allowlist permits any value for that variable, list only benign build/test variables; never list execution-controlling variables (`PATH`, `LD_PRELOAD`, `DYLD_INSERT_LIBRARIES`, `BASH_ENV`, `GIT_SSH_COMMAND`, `GOFLAGS`, `RUSTC_WRAPPER`, `CARGO_TARGET_<triple>_RUNNER`, and similar `*_RUNNER`/`*_WRAPPER` names), which would let a command run arbitrary code. `deny` and `prompt` rules always check segments both with and without leading bare `KEY=VALUE` assignments, so `FOO=1 rm -rf build` cannot bypass a `match: "rm -rf *"` restriction. Command wrappers are not unwrapped: `env FOO=1 rm -rf build` or `nice rm -rf build` does not start with `rm`, so it does not match that rule.

By default, an `allow` rule must match the entire command and cannot approve a compound line. Set `bash.allowCompoundCommands: true` to also evaluate conservative chains of two or more literal commands joined only by `&&`:
```yaml
tools:
   approvalMode: write
   approval:
      bash: allow

bash:
   allowCompoundCommands: true
   patterns:
      - match: "rm -f *"
        approval: allow
```

With this configuration, `cmp tmp/result.json artifacts/result.json && rm -f tmp/result.json` can run without a prompt. OMP resolves the ordered rules independently for each original segment: `rm` is explicitly allowed, while the unmatched `cmp` segment inherits the normal standalone bash policy. When any segment is unmatched, the command retains the `exec` tier with no explicit policy, so the generic resolver applies `tools.approval.bash` and then the active approval mode. An unmatched segment therefore prompts only if that tool-wide policy or mode requires it.

Explicit restrictions are combined conservatively across the chain: a resolved `deny` wins, otherwise a resolved `prompt` wins. A `deny` or `prompt` rule that matches the complete chain but no individual segment remains a whole-chain restriction (for example, `cmp * && rm *`). All matching whole-chain restrictions are considered: a later whole-chain `deny` overrides an earlier whole-chain `prompt`. Otherwise, segment rules retain first-match ordering: an earlier `git status` allow is not overridden by a later `git *` deny when evaluating `git status && git status`.

Enabling this setting can therefore allow a compound command that the default policy denied when an earlier narrow segment allow precedes a broad catch-all deny. Put segment denies that must always apply before overlapping allows.

The opt-in accepts only a flat `&&` chain with literal arguments, including quoted literal arguments. It rejects expansions, variable assignments, other control flow, redirections, globbing, newlines, malformed syntax, and shell-state-changing commands such as `cd`, `source`, and `eval`. Rejected forms keep the legacy approval behavior; enabling the setting never broadens which non-chain commands an `allow` pattern can approve. Explicit chain and segment restrictions resolve before the existing raw and canonical critical-command checks, which still inspect the whole command and every segment so a broad allow cannot hide a critical later segment.

The opt-in requires a positively identified POSIX-quoting shell: `sh`, `bash`, `dash`, `ash`, `ksh`, or `zsh`, including their `.exe` names. The centralized classifier checks the executable basename across Windows and POSIX paths. Other shells, including cmd, PowerShell, fish, and unknown wrappers, retain legacy approval behavior. Their quoting can differ from the recognizer: fish treats `\'` inside single quotes as an escaped quote, while POSIX shells do not.

Valid rule approvals are `allow`, `prompt`, and `deny`. Regardless of the opt-in, `deny` and `prompt` rules can match the whole command or a tokenized segment of other compound forms (split on `&&`, `||`, `;`, `|`, a single `&`, subshells, and newlines), resolving each segment by its first matching restriction rule and combining restrictions across segments so any `deny` overrides a `prompt`. This lets `match: "rm -rf *"` deny `cd /tmp && rm -rf build`, `sleep 1 & rm -rf build`, and `curl http://example.com; rm -rf build` even when `curl *` is configured as `prompt` earlier in the list.

Project settings can tighten `bash.patterns` but never loosen them: `deny` and `prompt` rules from the operator's layers (global config, `--config` overlays, and runtime overrides) still apply when a project's `bash.patterns` would allow the command, because repository settings files are writable by the agent.

`bash.patterns` is an approval policy, not containment. An allowed program still has the bash process's filesystem, network, and subprocess access, and a seemingly narrow program can perform broader actions through its own options or configuration. The rules govern the `bash` tool only; they do not cover shells started through `eval`. To close that path, add a `tools.approval.eval` policy (`prompt` or `deny`) as well; see [Tool approval mode](./approval-mode.md).

### Bash interceptor patterns

`bashInterceptor` is separate from `bash.patterns`: it redirects Bash commands to dedicated tools rather than defining whether a command may execute. Enable it explicitly and configure regular-expression patterns with a replacement tool and a model-facing message:

```yaml
bashInterceptor:
   enabled: true
   patterns:
      - pattern: '^\s*(cat|head|tail)\s+'
        tool: read
        message: "Use the read tool instead."
```

The named replacement tool must be available in the current session or the interceptor does not block the Bash call. For a detailed comparison of permission policy and dedicated-tool routing, including compound-command behavior and ordering, see [the Bash tool documentation](tools/bash.md#command-policy-and-dedicated-tool-routing).

### Worked example: global vs. project

```yaml
# ~/.omp/agent/config.yml
tools:
   approvalMode: write
   approval:
      bash: prompt
      read: allow
disabledProviders:
   - anthropic
   - openai
   - google

# <repo>/.omp/config.yml
tools:
   approval:
      bash: allow
disabledProviders:
   - groq
```

Effective settings inside `<repo>`:

```yaml
tools:
   approvalMode: write # kept from global (object deep-merge)
   approval:
      bash: allow # overridden by project
      read: allow # kept from global
disabledProviders:
   - groq # project array REPLACES the global array
```

Array replacement is the most common surprise for non-merged lists: the project's `disabledProviders` does not extend the global list — it becomes the entire list for that project. The same applies to `enabledModels`, `cycleOrder`, `extensions`, and every array setting other than `bash.patterns` and `bashInterceptor.patterns` (which prepend project entries ahead of global ones).

## Project-local config

Create `<repo>/.omp/config.yml` when a repository needs its own settings:

```yaml
# <repo>/.omp/config.yml
modelRoles:
   default: anthropic/claude-sonnet-4-5
   smol: openai/gpt-4.1-mini
   slow: anthropic/claude-opus-4-5:high

tools:
   approvalMode: write
   approval:
      bash: prompt

compaction:
   methodOrder: [snapcompact, remote, soft]
   thresholdPercent: 80

theme:
   dark: titanium
```

Keep secrets out of committed project config unless your repository policy allows it. Prefer environment variables, stored auth, an auth broker, or an untracked `--config` overlay for credentials.

### One-shot overlays

Use `--config` for a temporary layer that should not persist:

```bash
omp --config ./local/ci-settings.yml "check this failure"
omp --config ./base.yml --config ./experiment.yml "try this model"
```

`--config` is accepted by the default launch command, `acp`, `models`, and `dry-balance`. For `models` and `dry-balance`, put it after the command name (`omp dry-balance --config ./policy.yml`); placed before the command name, it is dropped.

Wrappers may instead set `PI_CONFIG_FILES` to a platform-delimited path list (`:` on Unix, `;` on Windows). Environment overlays load in listed order before explicit `--config` overlays.

Overlay paths are resolved relative to the process working directory (and `~` is expanded). Each overlay must parse as a YAML mapping; a missing file, invalid YAML, or a top-level array/scalar is a hard error — it does **not** silently fall back to lower-precedence settings.

## Path-scoped arrays

Five array settings — `enabledModels`, `enabledProviders`, `disabledProviders`, `bash.patterns`, and `bashInterceptor.patterns` — accept path-scoped entries in addition to unscoped entries, so a single global config can behave differently per directory without maintaining separate `<repo>/.omp/config.yml` files:

```yaml
enabledModels:
   - claude-sonnet-4-5 # applies everywhere
   - path: ~/work/high-context
     models:
        - anthropic/claude-opus-4-5

disabledProviders:
   - ollama # applies everywhere
   - paths:
        - ~/projects/sensitive
        - ~/clients/acme
     providers:
        - anthropic
        - openai

bash:
   patterns:
      - path: ~/work/service-repo
        patterns:
           - match: "make lint*"
             approval: allow
           - match: "make test*"
             approval: allow
      - match: "git status*" # applies everywhere
        approval: allow
```

Unscoped entries (bare strings for model/provider lists, or direct rule objects for `bash.patterns` and `bashInterceptor.patterns`) apply everywhere. A scoped entry applies when the current working directory **is** the configured path or is **under** it. `~` expands to your home directory and relative paths are resolved before matching.

Accepted **path** keys (any of them, combined): `path`, `paths`, `pathPrefix`, `pathPrefixes`.

Accepted **value** keys:

- `models` (for `enabledModels`), `providers` (for `enabledProviders` and `disabledProviders`), or `patterns` (for `bash.patterns` and `bashInterceptor.patterns`)
- `values` or `items` (for any path-scoped setting)

For `bash.patterns` and `bashInterceptor.patterns`, a scoped entry may wrap a list under `patterns` / `values` / `items`, carry the rule fields itself (`{ path, match, approval }`), or both; inside its scope it contributes its own rule first, then the listed rules in order. Listed rules may be path-scoped themselves, narrowing the outer scope. An entry whose path keys hold no string (for example `path: ~`, which YAML reads as null; quote it as `"~"` for your home directory) is not scoped and applies everywhere. When `bashInterceptor.patterns` contains only path-scoped entries, the built-in interceptor rules still apply after any matching scoped rules; one unscoped rule in that list makes it replace the built-ins, but rules a project or `--config` overlay prepends onto it do not. For the other settings, malformed scoped entries are ignored. Path scoping is resolved **after** the layer merge, so it reads the final effective array for the active working directory.

## Provider and source disabling

`enabledProviders` opts foreign user-level configuration sources into discovery. Its default is empty, so user roots from Cursor, Codex, Claude, Claude marketplace plugins, Gemini, OpenCode, Windsurf, and GitHub are normally excluded until their provider id is listed (or `*`/`all` is listed). Enabling `claude` also enables `claude-plugins`; an explicit `CLAUDE_CONFIG_DIR` opts Claude's user root in without a list entry. Explicitly selected discovery roots can also opt in. `disabledProviders` still wins.

Project roots remain enabled. Native OMP and `.agents` roots—including native marketplace plugins—are not foreign and do not require an entry.

`disabledProviders` is a single shared id namespace that gates two different subsystems, before any credential check:

| Entry kind        | Example ids                                                                        | Effect                                                                                                                                                         |
| ----------------- | ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Model providers   | `anthropic`, `openai`, `google`, `groq`, `ollama`, `openrouter`                    | Removes those backends from model selection, even when credentials are available. See [Providers](./providers.md).                                             |
| Discovery sources | `native`, `claude`, `codex`, `gemini`, `github`, `opencode`, `cursor`, `agents-md` | Stops that source from contributing context files, MCP servers, commands, skills, hooks, tools, prompts, or settings. See [Context files](./context-files.md). |

Most provider-control use cases list model provider ids. Disabling the `claude` discovery source is different from disabling the `anthropic` model provider — one stops Claude-format config discovery, the other stops the Anthropic model backend.

Because arrays replace rather than append, a project that sets `disabledProviders` must list the complete desired set:

```yaml
# ~/.omp/agent/config.yml
disabledProviders:
   - anthropic
   - openai

# <repo>/.omp/config.yml — inside this repo ONLY groq is disabled
disabledProviders:
   - groq
```

The default is an empty array (nothing disabled). For the two subsystems' provider ids and ordering, see [Providers](./providers.md) and [Context files](./context-files.md).

Native project `modelRoles` are also read directly from `.omp/config.yml`; disabling the `native` discovery provider does not suppress that model-role layer.

### Paused providers

Some providers are paused in their auth rules because using them puts accounts at risk (for example `google-antigravity`). A paused provider offers no login, refuses token refresh and requests, and ignores stored and env credentials. `auth.unpausedProviders` turns listed ones back on, accepting the risk the pause reason names; stored logins come back as they were. Only your global config, `--config` files and runtime overrides count: a project's `.omp/config.yml` cannot unpause a provider. Pick them under **Unpaused Providers** in `/settings`, or in `~/.omp/agent/config.yml`:

```yaml
auth:
   unpausedProviders:
      - google-antigravity
```

Edits apply to a running session at once: stored credentials come back on the next lookup and a newly unpaused provider's model list refreshes, as after a login. With an auth broker, set it on the broker host too (`omp auth-broker serve` reads it at startup): the broker drops a paused provider's credentials before clients see them.

## Resume picker scope

By default, `omp --resume` and `/resume` include sessions from other worktrees of
this repository in the current-folder list. To keep long-lived workspaces
separate, run `omp config set session.worktreeScope directory` (or choose
**Resume Worktree Scope** in `/settings`). Set it to `repo` to restore the default.
The all-projects tab still shows sessions across every directory, including
sessions in deleted worktrees; this setting only narrows the current-folder list.

## Settings catalog

The catalog below highlights common settings; it is not the complete schema. `omp config list` is the authoritative reference for every key, current value, type, and description. Defaults and enum values shown here come from the schema. Settings that accept an env or flag override are noted; those overrides are process-local and not persisted.

### Models

`modelRoles` assigns the primary selector for each workload. `retry.fallbackChains` supplies its ordered fallbacks; keep provider/backend choice out of service-specific settings. Chat selectors may carry a thinking suffix (`:off`, `:minimal`, `:low`, `:medium`, `:high`, `:xhigh`, `:max`, `:auto`, or `:inherit`). Non-chat runners do not use chat thinking budgets. Role values can also contain ordered comma-separated selectors or role aliases such as `@smol`; the role's fallback chain is configured separately.

Model-pattern settings accept literal selectors, existing Bun globs (`*`, `?`, character classes), and opt-in `re:` regular expressions. `re:` uses the ECMAScript `RegExp` engine without flags: Perl-style operators such as `+`, `?`, `|`, `(...)`, and `{...}` are metacharacters without escaping (like Vim's `\v`). It is not PCRE2: possessive quantifiers (`++`, `*+`) and `\A`/`\z` anchors are unavailable; use `^`/`$` instead. Regexes are case-sensitive and match the full selector text as written, including `:effort` when present; use anchors when a whole-selector match is intended. A plain string remains literal and a glob remains a glob. These forms apply to model-role values, enabled-model scopes, subagent model overrides, effort rules, and retry fallback chains. Invalid regexes are skipped rather than throwing during a turn.

Where a setting is an ordered candidate list (including `task.agentModelOverrides`), the first resolvable entry wins; regex entries do not jump ahead of earlier globs. Specificity precedence applies to competing `effort.rules` and fallback-chain keys, as described below.

```yaml
modelRoles:
   default: anthropic/claude-sonnet-4-5
   smol: openai/gpt-4.1-mini
   slow: anthropic/claude-opus-4-5:high
   vision: google/gemini-3.1-pro-preview
   plan: anthropic/claude-opus-4-5
   advisor: anthropic/claude-sonnet-4-5:medium

   # Lightweight chat/tiny workloads
   tiny: local/lfm2.5-230m
   memory: local/lfm2-1.2b

   # Model-kind workloads
   image: openai/gpt-image-2
   web: web/duckduckgo
   speech: local/phonon-31m
   dictation: local/parakeet-tdt-0.6b-v3
   judge: typesafe/jev-1.14.0

retry:
   fallbackChains:
      tiny: [] # explicit empty chain: do not fall back
      memory:
         - openai/gpt-4.1-mini
      web:
         - web/parallel
         - web/perplexity
         - web/exa
         - web/firecrawl
      speech: []
      dictation: []
      judge:
         - typesafe/jev-preview
         - "@tiny"
         - "@smol"
         - "@default"

cycleOrder:
   - smol
   - default
   - slow

modelProviderOrder:
   - anthropic
   - openai

enabledModels:
   - claude-sonnet-4-5
```

Built-in chat roles are `default`, `smol`, `slow`, `vision`, `plan`, `agent-author`, `compaction`, `commit`, `tiny`, `title`, `memory`, `task`, `advisor`, `chronicler`, `chronicler-summary`, `chronicler-recall`, `effort`, `prose`, `issues`, `deck-inbox`, and `widget`. `widget` writes background-job widget specs and resolves like `smol` until assigned. The `tiny`, `title`, and `memory` roles accept both `tiny` catalog models and ordinary chat models. Built-in model-kind roles are `image`, `web`, `speech`, `dictation`, and `judge`; they select image, search/grounded-chat, TTS, STT, and judgment runners respectively. `judge` also accepts tiny and chat models, which is why aliases such as `@tiny` are valid fallbacks. The separate `effort` chat role classifies Auto effort and requires a concrete reasoning level; it does not use the `judge` role or the active session model as a fallback. Catalog kinds are `chat`, `tiny`, `image`, `tts`, `stt`, `search`, and `judge`; a custom model with no `kind` remains a chat model.

Open `/roles` and enter the **Roles** view to assign roles and edit their fallback rows. Chat roles and model-kind roles appear in separate capability sections, and the picker filters assignments to models accepted by the selected role. List the same catalog directly with `omp models --kind chat`, `omp models --kind tiny`, `omp models --kind image`, `omp models --kind tts`, `omp models --kind stt`, `omp models --kind search`, or `omp models --kind judge`; use `--kind all` for everything.

`modelRoles.title` selects session titles and `/rename` suggestions independently
of other tiny jobs. Until assigned it follows `tiny`. Explicit
`title.generator: fork` still uses the foreground model for automatic titles;
its fallback title-model request uses `title`.

Every role appears in **Roles**, including tags marked hidden. Built-ins have
default descriptions; custom roles do not. `D` edits
`modelTags.<role>.description`, shown above the role rows and returned by RPC.

NeoDeck's `deck-*` roles use the same settings and editor. The built-in `deck-inbox` chat role classifies inbox items and chooses where they go, defaulting to `openai-codex/gpt-6-luna` (GPT-6 Luna for ChatGPT-subscription users). Override `modelRoles.deck-inbox` globally or per project and configure `retry.fallbackChains.deck-inbox` normally. See [NeoDeck roles](./models.md#neodeck-roles) for namespace membership and consumer registration.

For a role, `modelRoles.<role>` is the primary and `retry.fallbackChains.<role>` is the fallback list. For model-kind roles, an unset chain uses that role's built-in priority list; `[]` explicitly means **no fallbacks**. The `retry.fallbackChains.default` chain is for chat-role/session fallback and never replaces a model-kind role's own chain. Explicit search entries such as `web/parallel`, `web/perplexity`, `web/exa`, and `web/firecrawl` are attempted as configured candidates, including their supported anonymous modes; missing required credentials still produce an availability error for that explicit entry.

For one-shot searches, `omp search`, `omp q`, and `omp web-search` accept a catalog selector through `--model`, for example `omp web-search --model web/duckduckgo "current Bun release"`. The in-session `web_search` tool has no per-call model override: it follows `modelRoles.web` and `retry.fallbackChains.web`.

Image selection likewise uses full catalog model selectors, not provider names: set `modelRoles.image`, its fallback chain, or the `generate_image` request's optional `model`. OpenRouter image models run through OpenRouter's native images API.

Existing configs are migrated automatically when loaded. Retired backend selectors under `providers` (`webSearch`, `webSearchOrder`, `webSearchExclude`, `webSearchGeminiModel`, `image`, `imageOrder`, `tts`, `judgmentProvider`, `autoThinkingModel`, `unexpectedStopModel`, `tinyModel`, and `memoryModel`) are translated where applicable into `modelRoles` and `retry.fallbackChains`, then removed. The retired `tts.localModel` key is removed (Phonon 31M is the canonical local TTS model); legacy Kokoro voice ids in `tts.localVoice` / `speech.voice` and `local/kokoro` in `modelRoles.speech` are migrated to Phonon equivalents, and `stt.modelName` values are migrated to a canonical `modelRoles.dictation` selector before removal. Other service controls—devices, dtypes, voices, timeouts, and `live.*` behavior—remain ordinary settings.

Live subagent importance and deployment authorization use the Judge role. NeoPi removes old Classifier assignments, fallbacks, and effort settings without changing an existing Judge assignment or native Judge capability. A configuration notice lists the removed models; to use one for live narration, assign it in `/roles`.

Saved `@classifier` and `pi/classifier` selectors are replaced with the old effective Classifier selector at their settings layer, not redirected to Judge. This fixes the old late-bound lookup at migration time: an unset Classifier uses the Slow fallback as it was then, and an assignment only in a higher layer no longer changes lower-layer references. NeoPi saves the retired assignment and any rewritten fallback ordering in the internal `migrations.legacyClassifier` record, so a project or session file opened after a restart can still migrate against that history. The record is not a model role or a user-facing setting.

The next settings save writes the Classifier migration back to the YAML file even if a TOML sibling owns ordinary edits. Rewritten quoted TOML keys stay quoted and inert; they do not override values from nested YAML settings.

Each affected list entry (such as `enabledModels` or a prewalk fallback) keeps only its first former model pattern. NeoPi binds catalog identifiers by exact match, keeps uncatalogued model identifiers verbatim, and never skips ahead to a later pattern if the first is unavailable. The notice shows each changed entry and its setting path. If there is no concrete first pattern, the entry matches nothing. If that leaves `enabledModels` with no matches, it stays restricted rather than allowing all models. The migration can narrow a list but never widens it.

| Key                    | Type    | Default                     | Notes                                                                                                                                                                                                                                                                                                                                                   |
| ---------------------- | ------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `modelRoles`           | record  | `{}`                        | Map of role name to primary selector or ordered primary candidates. Custom chat roles can be introduced through assignments, `modelTags`, or `cycleOrder`. `--smol`/`--slow`/`--plan` and their `PI_*_MODEL` vars override those roles for a run; `--model` selects the active chat model.                                                              |
| `modelRoleStorage`     | enum    | `global`                    | `global` saves model-selector role assignments in the active global/profile config; `project` saves only those role assignments in `<cwd>/.omp/config.yml`. Missing project roles fall back to global roles.                                                                                                                                            |
| `models.sessionPicker` | enum | `big` | Picker opened by `/model` and Alt+P: `big` is the fullscreen Big Pickle, `small` is the compact overlay. Available as **Session model picker** in Settings → Model. Focused subagents retain their compact picker. |
| `models.catalogRefreshCycleMinutes` | number | `120` | Time between background model catalog refresh cycles. Accepts whole minutes from `1` to `35791`. |
| `models.catalogProviderStalenessMinutes` | number | `240` | Age after which entering a provider triggers a catalog refresh. Accepts whole minutes from `1` to `35791`. |
| `modelPresets`         | record  | `{}`                        | Named model presets, each `{ modelRoles, defaultThinkingLevel }`. Written by `/modelpreset save` and the `/roles` Roles view (`s`); applied by `/modelpreset switch`. Saves write only the named entry to the global config; project-defined presets are listed and applied but never copied globally. See [Model presets](./models.md#model-presets). |
| `modelTags`            | record  | `{}`                        | Custom role/tag metadata; can introduce additional chat roles.                                                                                                                                                                                                                                                                                          |
| `modelProviderOrder`   | array   | `[]`                        | Preferred provider order when a model id is ambiguous.                                                                                                                                                                                                                                                                                                  |
| `cycleOrder`           | array   | `["smol","default","slow"]` | Chat roles cycled by the model switcher.                                                                                                                                                                                                                                                                                                                |
| `enabledModels`        | array   | `[]`                        | Allow-list of models; supports [path-scoped entries](#path-scoped-arrays). Empty means all available models.                                                                                                                                                                                                                                            |
| `enabledProviders`     | array   | `[]`                        | Foreign user-level discovery sources to load; supports path-scoped entries. See [above](#provider-and-source-disabling).                                                                                                                                                                                                                                |
| `disabledProviders`    | array   | `[]`                        | Disabled model/discovery providers; supports [path-scoped entries](#path-scoped-arrays). See [above](#provider-and-source-disabling).                                                                                                                                                                                                                   |
| `includeModelInPrompt` | boolean | `true`                      | Include the active model name in the system prompt.                                                                                                                                                                                                                                                                                                     |

See [Models](./models.md) for the `models.yml` schema and custom-provider definitions.

### Judgments

| Key                         | Type   | Default | Notes |
| --------------------------- | ------ | ------- | ----- |
| `judgment.attemptTimeoutMs` | number | `3000` | Positive integer milliseconds allowed for one native judge candidate, including credentials, headers, retries, and response-body reading, while a `retry.fallbackChains.judge` entry remains to try. Local image preparation is excluded; prompted and on-device judges are unchanged. |

The deadline only applies when you configured a judge fallback: a timed-out candidate is cancelled and the next configured fallback is tried, and its route is skipped for 30 seconds in the same session and model registry (judges without a session ID keep their own cooldown). A timeout never hands the judgment to a model you did not configure, such as a built-in default or the session model; without a configured fallback, a slow native judge runs to completion. The caller's own cancellation always ends the judgment without failover.

The 3-second default leaves `find`'s 20-second budget room to reach a second and third candidate. A slow but healthy candidate can time out and fall through too; the cooldown does not remove it from the chain. For consistently slower judges, raise the budget with `omp config set judgment.attemptTimeoutMs 10000`. Raising the setting does not extend an enclosing tool or caller deadline.

Independently of the deadline, a judge candidate whose route rejects the account (`401`, `402`, `403`), does not serve the model (`404`), or is a gateway answering `502` with error type or code `upstream_credentials_exhausted` (every upstream key for the model failed) is skipped for 5 minutes by every judge using the same model registry. That gateway `502` is sent once rather than retried; other `5xx` answers stay transient and are retried.

### Advisor

Advisors review primary turns on a configurable cadence and can inject advice. Enable them with `advisor.enabled`, `/advisor on`, or `--advisor`. For the default single advisor, `modelRoles.advisor` selects its model; when unset, resolution uses a configured `slow` role or the built-in slow-model priorities. An unavailable explicit advisor assignment does not silently select another model.

`WATCHDOG.yml` (or `WATCHDOG.yaml`) can define a roster of named advisors with their own models, tools, instructions, note budgets, review cadence, and catch-up policy. See [Advisor configuration](./advisor-watchdog.md) for that schema, shared `WATCHDOG.md` instructions, cadence controls, and catch-up semantics.

Delivery timing is configured per severity: nits wait for the actual primary run end by default; concerns and blockers are eligible at the next safe completed tool-call boundary without cancelling tools or generation. `on-yield` never releases at an intermediate completed step or advisor continuation. `interrupt` is unsupported because there is no streaming primary feed or provider-independent interrupt mechanism; it raises a configuration error rather than falling back. After yield, `advisor.continueSeverity` governs continuation for both `turn` and `agent-end` reviewers. The immunity window, deliberate-stop suppression, plan mode, and client constraints still apply; terminal batches request at most one permitted continuation. Roster configuration retains stable IDs, scoped discovery, comment-preserving YAML edits, activation sets, and independently selected effort.

| Key                         | Type    | Default   | Notes                                                                                                                                                                                                                                                                                                                                            |
| --------------------------- | ------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `advisor.enabled`           | boolean | `false`   | Enable the advisor runtime when `modelRoles.advisor` resolves to an available model.                                                                                                                                                                                                                                                             |
| `task.agentAdvisor`         | record  | `{}`      | Per-agent subagent advisor: agent name → `"on"` / `"off"` / advisor model pattern. Overrides agent frontmatter `advisor`; configured from the `/agents` hub.                                                                                                                                                                                     |
| `advisor.delivery.nit` | enum | `on-yield` | `on-yield` or `next-tool-call`; omitted severity follows this setting. On yield holds admitted notes until the actual primary run end, after maintenance and continuation decisions. |
| `advisor.delivery.concern` | enum | `next-tool-call` | `on-yield` or `next-tool-call`. Next tool call uses wait-mode steering at the next safe completed tool-call/model-call boundary, without cancelling live tools or generation or automatically withholding WIP findings. |
| `advisor.delivery.blocker` | enum | `next-tool-call` | `on-yield` or `next-tool-call`. Blockers remain exempt from immunity and note budgets, not from timing, stop, mode, or client guards. |
| `advisor.syncBacklog`       | enum    | `off`     | Default catch-up policy. `off` never waits; `1`, `3`, or `5` wait up to 30 seconds at that backlog threshold; `strict` waits for scheduled reviews without a wall-clock cap. Abort, failure, quota pause, transition, and disposal release waits. Optional `WATCHDOG.yml` per-advisor `syncBacklog` overrides this policy; omission inherits it. |
| `advisor.reviewMode`        | enum    | `turn`    | Default advisor cadence when no `WATCHDOG.yml` roster exists: review every primary turn, or only final yields with `agent-end`. Roster entries set their own `reviewMode` (default `turn`). Neither mode grants exclusive continuation rights. Applies live. |
| `advisor.reviewInterval`    | number  | `1`       | Default advisor only: review every Nth eligible update. Skipped updates are sent with the next scheduled review; pending advice delivery never depends on cadence. Applies live.                                                                                                                                                                 |
| `advisor.continueSeverity`  | enum    | `concern` | Lowest severity allowed to request continuation after a terminal answer: `nit`, `concern`, or `blocker`, for default and roster advisors regardless of review mode. `nit` permits nit continuations; `blocker` preserves lower-severity notes as cards. Stop, immunity, mode, and client guards still apply. |
| `advisor.immuneTurns`       | number  | `3`       | Completed primary turns protected from further non-blocker steering after successful concern/blocker steering; `0` disables immunity. Tool-loop continuations count independently of review cadence. Concerns become asides while active, or visible cards at terminal idle; blockers are exempt from immunity, not from stop/client guards. |
| `advisor.maxNotesPerUpdate` | number  | `4`       | Non-blocker notes accepted per advisor review, from 1–32. Higher-severity notes can replace only pending notes from the same review. `WATCHDOG.yml` top-level or per-advisor values override this default.                                                                                                                                       |
| `advisor.evictStaleResults` | boolean | `true`    | Before each review, replace the advisor's `read`/`grep`/`glob` output from older reviews with a short placeholder. The latest review is kept.                                                                                                                                                                                                    |

Delivery settings appear in the Model → Advisor group and apply live to all advisors without rebuilding them. Switching a held severity to `next-tool-call` releases its admitted notes once; already-queued notes are not retracted by a later edit. Delivery eligibility is independent of review cadence. Provider live steering leaves wait-mode notes queue-owned without blocking ordinary user steering; order is retained within each delivery class, and ordinary completed-boundary dequeue order is unchanged. See [Delivery controls](./advisor-watchdog.md#delivery-controls) for terminal batching and late-review behavior.

### Thinking and effort policy

```yaml
defaultThinkingLevel: high
hideThinkingBlock: false
thinkingBudgets:
  minimal: 1024
  low: 2048
  medium: 8192
  high: 16384
  xhigh: 32768
  max: 32768

modelRoles:
  default: openai-codex/gpt-5.6-sol

effort:
  mode: replacement # legacy opts back into coarse task hints
  rules:
    - selector: "openai-codex/gpt-5.6-*"
      allowed: [low, medium, high]
    - selector: openai-codex/gpt-5.6-sol
      allowed: [medium, high, xhigh]
roleEffortSelections:
  default:
    mode: auto
    allowed: [medium, high, xhigh]
    selector: openai-codex/gpt-5.6-sol
  slow:
    mode: fixed
    level: high
  smol:
    mode: inherit
retry:
  fallbackChains:
    default: [openai-codex/gpt-5.6-luna]
  fallbackEffortSelections:
    default:
      openai-codex/gpt-5.6-luna:
        mode: auto
        allowed: [low, medium]
```

`thinkingBudgets.<level>` overrides the token budget for the selected thinking level on transports that accept a reasoning token budget (including Anthropic, Google/Gemini, Bedrock Claude, GitLab Duo's Anthropic path, the Anthropic shim, the auth gateway, and budget-mode `cline-pass`). It does not control effort-based OpenAI-compatible requests: `openai-completions` providers such as local llama.cpp and Ollama use their own thinking/effort controls instead, so changing these budgets has no effect on their request bodies. Use `defaultThinkingLevel` or `--thinking` to select an available effort level for those models.

| Key | Type | Default | Values / behavior |
| --- | --- | --- | --- |
| `defaultThinkingLevel` | enum | `high` | `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `auto`. Override per run with `--thinking`. |
| `hideThinkingBlock` | boolean | `false` | Hide thinking blocks in output. `--hide-thinking` sets it for the run (display only). |
| `thinkingBudgets.minimal` | number | `1024` | Token budget for the `minimal` level. |
| `thinkingBudgets.low` | number | `2048` | Token budget for `low`. |
| `thinkingBudgets.medium` | number | `8192` | Token budget for `medium`. |
| `thinkingBudgets.high` | number | `16384` | Token budget for `high`. |
| `thinkingBudgets.xhigh` | number | `32768` | Token budget for `xhigh`. |
| `thinkingBudgets.max` | number | `32768` | Token budget for `max`. |
| `effort.mode` | enum | `replacement` | `replacement` applies configurable implicit effort sets; `legacy` restores coarse task hints and their ceiling. |
| `effort.rules` | array | `[]` | Global ordered `{ selector, allowed }` rules. Selectors use `provider/model-id`, Bun globs, or `re:` regexes; exact identities win regardless of order, then the first matching regex, then the first matching glob. `allowed` is a nonempty, duplicate-free subset of `minimal`, `low`, `medium`, `high`, `xhigh`, `max`. |
| `roleEffortSelections` | record | `{}` | Role name → `{ mode: fixed, level }`, `{ mode: auto, allowed?, selector? }`, or `{ mode: inherit }`. `fixed` accepts a thinking level including `off`/`inherit`; Auto's `allowed` is an optional nonempty concrete set. Role effort metadata follows `modelRoleStorage`: global by default, project-local when set to `project`; missing project entries fall back to global. |
| `retry.fallbackEffortSelections` | record | `{}` | Chain key → fallback selector → same fixed/Auto/Inherit selection shapes. Stored alongside `retry.fallbackChains` in global settings; key each entry by its actual configured fallback selector. |
| `providers.autoThinkingMaxEffort` | enum | `xhigh` | Legacy Auto classifier ceiling (`xhigh` or `max`). In replacement mode, only an explicitly authored value limits an Auto selection with no saved `allowed` set; the default `xhigh` does not cap configurable Auto sets. |

The winning global rule restricts **implicit** choices after intersecting the model's supported efforts; role and fallback fixed levels are lowered to the nearest permitted level at or below the request, or the lowest permitted level if none is lower (with a warning when adjusted). Auto classifies only its permitted supported levels; a saved Auto set is tied to its selector, so a different model does not silently inherit that set. `inherit` leaves provider effort unspecified. An explicit concrete caller or manual effort (for example `agent: "openai-codex/gpt-5.6-sol:max"` or `--thinking max`) bypasses implicit rules but still must be supported by the model. Explicit `:auto` **does not** bypass the rules. A model with no controllable effort surface cannot supply a concrete effort; if no permitted level exists for a controllable model, selection fails with supported/permitted levels rather than silently choosing an unrelated tier.

The replacement Auto classifier uses the `@effort` role (native decision models or reasoning chat models) and its own configured fallback chain. Its built-in candidate order is `openai-codex/gpt-6-luna:xhigh`, then `openai-codex/gpt-5.6-luna:xhigh`; set `modelRoles.effort`, `roleEffortSelections.effort` (fixed concrete level), and `retry.fallbackChains.effort`/its per-entry effort selections to choose a different classifier. Native decision models classify directly without a reasoning level. Without a configured level, a chat candidate starts at fixed `xhigh`; unsupported implicit fixed levels are adjusted against that model and any rule. There is no fallback to `judge` or the active session model. The classifier reads the committed Chronicler diary and uncovered active-branch transcript for context; if the diary is missing/unreadable it classifies from the transcript. On classification failure, replacement mode warns and uses the lowest permitted level; legacy mode retains the last resolved level or provisional fallback. In legacy mode Auto uses the old `judge` chain and ceiling. See [Models](./models.md#effort-controls-in-models) for the interactive rule/role/fallback controls and [task](./tools/task.md) for the dynamic spawn wire.

### Model Variants

Use **Model Variants** beneath the effort policy in `/models` to create, edit,
rename, or delete a named configuration of an existing model. Switch the hub's
scope to edit global, project, or session variants. Pick the variant by name
in `/model`, or assign it to a model role and use `@role` normally. A variant
uses the base model's provider and credentials; it never creates a new
provider or sends its local name to the provider.

Only changed fields are stored. **Inherit** leaves a field at its normal
settings value; choosing `-1` for a sampling field explicitly restores the
provider's default. Sampling fields the base model or endpoint does not
support are omitted, even if set in a variant. Assignments use the generated
variant ID so they survive renames and changes of base model.

The `modelVariants` list in `config.yml` stores the same entries:

```yaml
modelVariants:
  - id: variant--a281b024-cbe0-4670-a948-a777bc630ff7
    name: Concise GPT
    baseModel: openai/gpt-4o-mini
    overrides:
      contextWindow: 64000
      temperature: 0.2
      topK: -1
      textVerbosity: low
```

The editor exposes the registered model request settings: default thinking
level, allowed implicit efforts, Auto's ceiling, per-level thinking token
budgets, thinking summary and external thinking, context and output limits,
compaction token/percentage thresholds, sampling, verbosity, family-specific
service tiers, and cache, transport, routing, and request guard options.
Nested settings use their dotted names under `overrides` (for example
`thinkingBudgets.high`, `tier.openai`, and `providers.cacheRetention`).
Settings about credentials, global provider eligibility, or how the harness
chooses an advisor or subagent are not properties of a model variant.

### Sampling

For the numeric sampling settings, a negative value (normally `-1`) means "use the provider/model default" — `omp` does not send that parameter.

| Key                              | Type   | Default   | Notes                                                                                                                                                                                                                                                                                                                                                                                                     |
| -------------------------------- | ------ | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `temperature`                    | number | `-1`      | Sampling temperature.                                                                                                                                                                                                                                                                                                                                                                                     |
| `topP`                           | number | `-1`      | Nucleus sampling.                                                                                                                                                                                                                                                                                                                                                                                         |
| `topK`                           | number | `-1`      | Top-K sampling.                                                                                                                                                                                                                                                                                                                                                                                           |
| `minP`                           | number | `-1`      | Minimum-probability cutoff.                                                                                                                                                                                                                                                                                                                                                                               |
| `presencePenalty`                | number | `-1`      | Presence penalty.                                                                                                                                                                                                                                                                                                                                                                                         |
| `repetitionPenalty`              | number | `-1`      | Repetition penalty.                                                                                                                                                                                                                                                                                                                                                                                       |
| `textVerbosity`                  | enum   | `low`     | `low`, `medium`, `high`. Sent by OpenAI Responses and Codex.                                                                                                                                                                                                                                                                                                                                              |
| `tier.openai`                    | enum   | `none`    | `none`, `auto`, `default`, `flex`, `scale`, `priority`, `ultrafast`. Sent as `service_tier` for OpenAI / OpenAI-Codex and OpenAI-family OpenRouter models. `ultrafast` is sent only to the OpenAI API, and to Codex models and OpenAI-compatible relay models whose discovered `service_tiers` lists it (`/fast ultra`). Launch with `--service-tier <value>` for a one-session OpenAI override; the flag is not persisted (`none` omits `service_tier`). |
| `tier.anthropic`                 | enum   | `none`    | `none`, `priority`. `priority` realizes fast mode on supported direct Claude models (ignored on Bedrock/Vertex and via OpenRouter).                                                                                                                                                                                                                                                                       |
| `tier.google`                    | enum   | `none`    | `none`, `flex`, `priority`. Gemini API sends it in the body; Vertex sends `priority` via header (`flex` is a no-op on Vertex).                                                                                                                                                                                                                                                                            |
| `tier.subagent`                  | enum   | `inherit` | `inherit`, `none`, `auto`, `default`, `flex`, `scale`, `priority`, `ultrafast`. Applied to the spawned model's family; `inherit` tracks the main agent.                                                                                                                                                                                                                                                   |
| `task.agentServiceTierOverrides` | record | `{}`      | Sparse exact-name overrides for agents spawned by task/eval dispatch (Vibe workers keep `tier.subagent`). Values: `inherit`, `none`, `auto`, `default`, `flex`, `scale`, `priority`, `ultrafast`. An entry overrides `tier.subagent`; concrete values apply only when supported by the resolved model's provider family. A non-mapping value fails settings load.                                         |
| `tier.advisor`                   | enum   | `none`    | `inherit`, `none`, `auto`, `default`, `flex`, `scale`, `priority`, `ultrafast`. Applied to the advisor model's family.                                                                                                                                                                                                                                                                                    |
| `personality`                    | string | `default` | A built-in (`default`, `friendly`, `pragmatic`, `none`) or a named custom personality. Built-in presets honor `<agent dir>/PERSONALITY.md`; `none` omits the block. See [system-prompt-customization](./system-prompt-customization.md). |
| `customPersonalities` | record | `{}` | Named prompt text, merged across global, project and session scope. Manage entries in Settings → Model → Personality or with `/personality`. |

For a relay that supports a tier but does not advertise it, `/fast force fast` sends `service_tier: "priority"` and `/fast force ultra` sends `service_tier: "ultrafast"`. The override applies only to the selected OpenAI-compatible model in the running session. `/fast off` clears it. The endpoint can still reject the requested tier.

#### Role-scoped request settings

Set `roleSettings.<role>` to a mapping of setting ids to values. Role names
match `modelRoles`; changing a role's assigned model keeps its settings.
The supported request settings are `temperature`, `topP`, `topK`, `minP`,
`presencePenalty`, `repetitionPenalty`, `textVerbosity`, `omitThinking`,
`tier.openai`, `tier.anthropic`, and `tier.google`.

```yaml
temperature: 0.9
roleSettings:
  precise:
    temperature: 0
    topP: 0.3
    textVerbosity: high
    omitThinking: true
    tier.openai: none
  provider:
    temperature: -1
```

An omitted entry inherits the current global or project value. A concrete
entry overrides it while that role is active. For numeric sampling, `-1`
explicitly requests the provider default, so the `provider` role above omits
temperature rather than sending the global `0.9`. For a service tier, `none`
likewise omits the wire parameter. `textVerbosity` and `omitThinking` use their
existing enum and boolean values.

Choosing a role in the quick picker applies its settings. Switching roles
or selecting a model without a role removes the previous role's values,
without overwriting global or project settings. Explicit session overrides
still take precedence. Provider and model capability checks still apply;
setting a role value cannot enable an unsupported wire parameter.
These entries are configurable in the settings file; this does not add a
role-configurator UI.
| `encourageEdits` | boolean | `true` | System prompt carries a critical rule requiring the `edit` tool for file edits and forbidding sed/perl/python edits; `false` omits edit guidance. |

### Retry and fallback

```yaml
retry:
  enabled: true
  maxRetries: 10
  baseDelayMs: 500
  maxDelayMs: 300000
  modelFallback: true
  fallbackOn: any
  fallbackRevertPolicy: cooldown-expiry
  fallbackChains:
    # Chat roles without their own chain may inherit "default". Model-kind
    # roles use their own built-in defaults instead.
    default:
      - anthropic/claude-opus-4-5
      - openai/gpt-5.5
      - google/gemini-3-pro
    # Per-role chains override inherited or built-in fallbacks. An explicit
    # [] disables fallback for that role. Chat selectors accept an optional
    # thinking suffix, e.g. openai/gpt-5.5:low.
    smol:
      - openai/gpt-5.5-mini
      - anthropic/claude-haiku-4-5
    # A regex key selects either model at high effort; the regex entry
    # resolves to the first matching model in catalog order.
    're:^openai-codex/gpt-6-(sol|astra):high$':
      - 're:^(nous-portal|openrouter)/z-ai/glm-5\.3(-flash)?$'
    web: []
    # Model-selector keys (any key containing "/") attach the chain to the
    # model itself: it applies whenever that model is active, no matter
    # which role it is assigned to, and survives role reassignment.
    google/gemini-3-pro:
      - google-vertex/gemini-3-pro
    # A `provider/*` KEY covers every model of a provider — current or
    # future. A `provider/*` ENTRY keeps the failing model's id and swaps
    # the provider: google-antigravity/x -> google/x -> google-vertex/x.
    # Ids missing on the target provider are skipped (near-miss ids resolve
    # fuzzily); exact model keys override the wildcard for a specific model.
    google-antigravity/*:
      - google/*
      - google-vertex/*

providers:
   anthropic:
      serverSideFallback: false
```

| Key                                      | Type    | Default           | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ---------------------------------------- | ------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `retry.enabled`                          | boolean | `true`            | Retry transient provider errors.                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `retry.maxRetries`                       | number  | `10`              | Max retries per request.                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `retry.baseDelayMs`                      | number  | `500`             | Initial backoff.                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `retry.maxDelayMs`                       | number  | `300000`          | Backoff ceiling (5 min). Provider-stated waits longer than this fail fast when no credential or model fallback succeeds, unless `retry.waitForUsageReset` admits an authoritative quota-reset wait. `0` disables the cap.                                                                                                                                                                                                                                                                                                                  |
| `retry.modelFallback`                    | boolean | `true`            | Fall back to another chat model when one is unavailable. Role-driven helpers that honor this switch, including online session-title generation, stop after their first resolvable candidate when it is `false`. Independent of `contextPromotion.enabled`: this is the toggle that stops `retry.fallbackChains` from switching models.                                                                                                                                                                                                                                                                                                                                                                              |
| `retry.fallbackOn` | enum | `any` | Which failed requests in a session turn (subagents included) or advisor turn may walk `retry.fallbackChains`. `any` switches on every provider error. `usage-limit` switches only on usage limits (quota windows, spend caps, exhausted balances); in a session turn other retryable errors retry the same model with the normal backoff up to `retry.maxRetries` and then surface, and non-retryable errors, refusals included, surface at once. `except-usage-limit` switches on everything else and waits out or surfaces usage limits. Advisors kept off the chain keep their own retry and drop behaviour (see `docs/advisor-watchdog.md`). Credential rotation and `retry.usageAwareFallback` are unaffected. |
| `retry.fallbackChains`                   | record  | `{}`              | Maps roles, model selectors, `re:` regex keys, or `provider/*` wildcards to ordered fallback selectors. A literal key matches its model first; then regex keys (first declared wins), then longest provider wildcards, then role keys. Regex keys match the full active selector including `:effort`. A regex entry resolves to the first matching catalog model; a `provider/*` entry keeps the failing model's id and swaps provider. Invalid regexes and unknown selectors are reported as startup config warnings and skipped. Model-kind roles use their built-in chain when unset and no fallbacks when set to `[]`; `default` never applies to them. |
| `retry.fallbackRevertPolicy`             | enum    | `cooldown-expiry` | `cooldown-expiry` returns to the primary model once its suppression window ends; `never` stays on the fallback until switched manually.                                                                                                                                                                                                                                                                                                                                                     |
| `retry.waitForUsageReset` | boolean | `false` | Allow provider-stated usage-limit waits past `retry.maxDelayMs` when a reset hint or complete usage report supplies authoritative timing. Waits are abortable but can also hold subagents. |
| `retry.usageAwareFallback` | boolean | `false` | Before a turn, use reliable coding-plan quota reports to prefer healthy same-provider accounts and then configured fallback models. Unknown usage keeps the current model; ordinary API keys are excluded. |
| `retry.usageReservePct` | number | `10` | Remaining quota percentage protected by usage-aware fallback. |
| `retry.usageReservePolicy` | enum | `confirm` | `confirm`, `auto`, `fail-closed`. At reserve, `confirm` asks when an interactive confirmer is available and otherwise auto-falls back; exhausted quota can fall back without confirmation. `fail-closed` blocks known reserve/depleted quota rather than spending it. |
| `providers.anthropic.serverSideFallback` | boolean | `false`           | Opt in to Anthropic's `server-side-fallback-2026-06-01` beta for eligible direct Claude Fable/Mythos requests. The catalog-owned server-side chain currently targets `claude-opus-5`, not `claude-opus-5-5`; unsupported models and hosts have no chain.                                                                                                                                          |
| `providers.openai-codex.codeMode`           | enum    | `off`             | Codex Code Mode for `code_mode_only` models, mirroring codex-rs: the direct tool surface collapses to `eval`/`ask`/`todo` and every other session tool is invoked from `eval` cells via its `tool.<name>()` bridge, collapsing multi-step tool work into one model round trip. `auto` follows the model catalog's `tool_mode` flag; `on` forces it for any Codex model; `off` (default) leaves the full direct surface. The turn metadata carries codex-rs's `tool_namespaces_info` exposure snapshot while active. |
| `providers.openai-codex.codeModeDirectTools` | array   | `[]`              | Extra tool names to keep directly callable alongside `eval`/`ask`/`todo` when Codex Code Mode is active; entries that are not enabled in the session are ignored. |
| `retry.rateLimitWalksChain`              | boolean | `false`           | Opt in to walking `retry.fallbackChains` at once on a rate limit instead of holding it for a turn whose thinking is signed by the failing model. By default such a turn retries the rate-limited model until `retry.maxRetries` is spent before the chain is reached.                                                                                                                                                                                                                                                                                                                                                                                                                                               |

In `/roles` → Roles, press `y` on a role's displayed primary model or a fallback entry to copy that model into the hub's yank register; `Y` (Shift+Y) on any fallback entry copies its entire chain. A primary model's resolved upstream route (`@upstream`) and a fallback entry's configured suffix are retained. Move to another role, fallback entry, or model/provider chain header and press `p` to append the copied selectors to that target chain. Whole-chain paste appends in source order, skipping selectors already in the target; it never replaces or reorders existing entries. The source and other chains remain unchanged. The register stays in this hub instance, not the system clipboard.

To create a reusable fallback-chain key in `/roles` → Roles, select `+ New fallback…`, then `pattern…`. Enter a literal `provider/model-id`, a provider wildcard such as `openai/*`, a model-id prefix wildcard such as `openrouter/google/*`, or a `re:` regex. No concrete primary model is required. Select the chain header and press Enter to edit its key; `f` adds a fallback, and `x` clears the chain. Renaming keeps the chain's entries and effort selections and refuses an existing key. The hub renames chains in the global YAML settings; chains supplied by a TOML, project, or command-line overlay must be renamed in their defining file.

Fallback-chain keys support only a literal provider and optional literal model-id path prefix followed by `/*`, not arbitrary globs such as `openai/gpt-*`, `*/model`, `?`, character classes, or brace expansion. Use `re:` for those matches. Regex keys need no slash, for example `re:gemini`, and use the existing selector regex engine. Key precedence is exact model first, then the first declared matching regex, then the longest matching provider/model-id prefix wildcard, then the owning role and `default`. Creating or renaming a pattern key does not require a current catalog match. Role assignment still offers `pick model…` and `pattern…` and resolves a pattern to the first catalog match.

When the active chat model keeps failing (429s, quota walls, provider outages) and `retry.modelFallback` is on, the session picks the chain that owns the failing model: exact key, first matching regex key, longest matching provider wildcard, current role, then `default`. `default` also owns a live model that belongs to no role (`/model` switch, ephemeral hop). The effective chain begins with the owner's primary and continues with its entries; a live selector appearing nowhere in it is offered the whole chain. If several roles assign the same model, the live session role wins, and `default` wins over other matching chat roles when the session is not on those roles.

A regex fallback entry searches catalog model selectors in catalog order. It can also include an effort suffix, for example `re:^google/gemini-2\.5-flash:high$`; that selects the matching model with fixed `high` effort. An entry matching a bare catalog selector inherits the failing turn's effort, as a bare literal entry does.

A subagent spawned on a single model inherits its role's chain (`@reviewer` → `fallbackChains.reviewer`), or `default`'s when the role has none; an explicit `[]` gives it no fallbacks even when `default` is assigned the same model. Exact-model and `provider/*` keys still take precedence over that inherited chain.

A prefixed wildcard such as `openrouter/google/*` can be used as a chain key or entry: it matches ids under that prefix or prepends the prefix to the failing model's bare id when changing providers. Bare fallback entries inherit the failing turn's thinking level (including `auto`); an explicit suffix, `:auto` included, replaces it only while that fallback is active: restoring the primary (cooldown expiry, resume, or subagent revival) puts back the level in effect before the fallback, unless you changed it in the meantime. When a chain is exhausted, recovery can consult the current fallback model's own chain as well, and each hop still consumes a retry attempt. See [Retry policy](./non-compaction-retry-policy.md) for recovery ordering and quota behavior.

A prompt whose active model has no usable credential walks the same chain before it is sent instead of failing with `No API key found`.

Retry model fallback is not context promotion. `contextPromotion.enabled: false` only disables [context promotion](./models.md#context-promotion) to a model's `contextPromotionTarget`; set `retry.modelFallback: false` to stop `retry.fallbackChains` from switching the active model after provider errors. Same-model retries and compaction remain available.

### Tools and approvals

```yaml
tools:
   format: auto
   approvalMode: yolo # default
   approval:
      bash: prompt
      edit: allow
   maxTimeout: 0
   intentTracing: true
```

| Key                            | Type    | Default   | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------ | ------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `tools.format`                 | enum    | `auto`    | Tool wire format: `auto`, `native`, `glm`, `hermes`, `kimi`, `xml`, `anthropic`, `deepseek`, `harmony`, `qwen3`, `gemini`, `gemma`, or `minimax`. `native` always uses provider-native tool calls. `auto` also uses native calls unless the selected model explicitly has `supportsTools: false`; then it selects the model-family owned dialect, falling back to GLM when no specific family dialect is known. Other values force that owned in-band dialect. `xml` is the [generic XML format](./toolconv/xml.md); `minimax` is the [MiniMax format](./toolconv/minimax.md). See [GLM](./toolconv/glm-4.5.md), [Qwen3/Hermes](./toolconv/qwen3.md), [Kimi](./toolconv/kimi-k2.md), [Anthropic](./toolconv/anthropic.md), [DeepSeek](./toolconv/deepseek.md), [Harmony](./toolconv/harmony.md), [Gemini](./toolconv/gemini.md), and [Gemma](./toolconv/gemma.md). |
| `tools.approvalMode`           | enum    | `yolo`    | `always-ask` (auto-approve read-only), `always-ask-cached` (_Ask and remember_: also asks before file reads, and can remember a file or folder; see [approval mode](./approval-mode.md)), `write` (auto-approve read + workspace-write), `yolo` (auto-approve all tiers). `--approval-mode` and `--auto-approve`/`--yolo` override per run.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `tools.approval`               | record  | `{}`      | Per-tool policy keyed by tool name; each value is `allow`, `deny`, or `prompt`. e.g. `omp config set tools.approval '{"bash":"prompt"}'`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `tools.restrictedFolders`      | array   | `[]`      | Folders where every read, write, edit, search, or command needs an explicit approval in every approval mode (`yolo` included), whatever was remembered: the folder and everything below it, commands matched by the directory they run in. See [approval mode](./approval-mode.md#restricted-folders).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `tools.maxTimeout`             | number  | `0`       | Maximum timeout the agent may request, in seconds; `0` = no settings cap.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `tools.intentTracing`          | boolean | `true`    | Ask the agent to describe each tool call's intent. Unset, it is on only in the interactive TUI (terminal or Tern) and its subagents, and off in print, RPC, ACP, and SDK sessions; an explicitly configured value applies everywhere. `PI_INTENT_TRACING` overrides it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `tools.outputMaxColumns`       | number  | `768`     | Per-line byte cap for streaming output; `0` disables.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `tools.artifactSpillThreshold` | number  | `50`      | KB of tool output above which output spills to an artifact.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `tools.artifactHeadBytes`      | number  | `20`      | KB of head kept inline on spill; `0` = tail-only.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `tools.artifactTailBytes`      | number  | `20`      | KB of tail kept inline on spill.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `tools.artifactTailLines`      | number  | `500`     | Max tail lines kept inline on spill.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `tools.artifactMaxBytes`       | number  | `16`      | MB cap on the artifact file saved for streaming tool output (bash, python, js eval); larger output keeps its beginning (up to 3 MB) and most recent remainder around a truncation notice. `0` = unlimited.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `tools.commands`                   | boolean | `true`    | Mount rarely-used (discoverable) tools as bash commands with schema-derived `--help` instead of shipping their schemas on every request. Needs the `bash` tool; sessions without it keep every enabled tool top-level. Disabling it exposes every enabled tool top-level.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `tools.commandDocs`               | enum    | `catalog` | `inline` inlines help for every mounted command, `builtins` inlines built-in help (MCP and extension help on demand), `catalog` lists every command with help fetched on demand.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `tools.commandInline`      | array   | `[]`      | Dynamic-command name globs to inline in `builtins` mode; ignored in `catalog` mode.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `tools.commandNotices`            | boolean | `true`    | Show a notice when MCP or extension tools mount or unmount as commands. Off hides only the notice; the model still learns of the change with its next prompt. `startup.quiet: true` also hides it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `async.enabled`                | boolean | `true`    | Enable async bash commands and background task execution.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `async.maxJobs`                | number  | `100`     | Running background-job cap, floored to at least 1; parked/queued jobs do not consume execution slots.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `async.printWake`              | boolean | `false`   | Print mode (`-p`, `--mode json`) waits for the run's background jobs instead of cancelling them at exit, and starts another turn in the same session with each result; same as `--wait-async`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `launch.persist`               | boolean | `false`   | Bash services (`name`) start persistent: they keep running after the last omp process in the project exits, until they stop on their own or `proc://<name>/kill` stops them. Print (`-p`, `--mode json`), RPC and ACP modes always turn it on, so a server the agent leaves running outlives the omp process. |
| `async.widgets`                | boolean | `true`    | Live widgets for running background jobs (charts, bars, status grids derived from the job's output) in the `wait` card, the jobs pill and its hover card, and the jobs sheet. The `widget` model role writes one spec per job; every later update is computed locally without model calls. Off: plain job rows.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `out.enabled`                  | boolean | `true`    | Let the agent reply mid-task without ending its turn by writing Markdown to `out://` (the `write` tool, or `> out://` from bash; 64 KiB cap). Replies draw as assistant prose. Unset, it is on only in the interactive TUI (terminal or Tern) and off in print, RPC, and ACP sessions; an explicitly configured value applies everywhere. When off, the system prompt omits `out://` and writes are refused. Subagents are always refused.                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `todo.midRunNudges`            | enum    | `capped`  | Hidden mid-run reminders to update the todo list while a turn keeps making changes (counted in successful `bash`, `eval`, `edit`, `write`, and `ast_edit` results since the last `todo` call). `off` never nudges; `capped` nudges after 12, at most twice until the todo list changes or you send a message; `backoff` keeps nudging, doubling the gap after each ignored nudge: after 12, 24, 48, 96, then every 192.                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `todo.backend`                 | string  | `native`  | Extension todo backend that the main session's todo list is mirrored to: the `id` an extension registered with `pi.registerTodoBackend()`, picked under Tools → Todos in `/settings`. `native` mirrors nothing. omp keeps the list either way; an id no enabled extension registers is reported as an extension error and changes nothing else. |

Mounting as a command needs the `bash` tool active in the session; a session without it keeps every enabled tool top-level.

Individual built-in tools and Eval preludes are toggled by their own keys, e.g. `bash.enabled`, `launch.enabled`, `eval.py`, `eval.js`, `glob.enabled`, `grep.enabled`, `fetch.enabled`, `browser.enabled`, `computer.enabled`, `ratchet.enabled` (default `false`; the `ratchet(flow)` eval/hillclimb prelude, which `/ratchet` turns on for the current session only), `archive.enabled` (default `true`; the read-only `archive` eval prelude over prompt history, recent projects, past sessions, and recaps), `commit.enabled` (default `true`; the `commit` eval prelude and `/commit`, which commit only the lines the current agent and its subagents wrote), `astEdit.enabled`, `astGrep.enabled`, `find.enabled` (`auto`/`on`/`off`; `auto` enables `find` when the first usable judge is native), `web_search.enabled`, and `video_read.enabled` (default `true`; [`video_read`](./tools/video_read.md) and audio attachments, for models that hear audio). `video_read.source` picks how recordings are read: `auto` (default) uploads the file to the video service official Codex uses and falls back to `ffmpeg`; `local` never uploads it. Image questions use `read <image>?q=<question>` and honor `images.questionTimeoutMs`.

`find.hitThreshold` (a number above 0, up to 1; unset is `0.2`) is the verified-passage probability `find` needs before it reports a file as a hit, and the lowest probability of the line ranges it lists. The default suits TypeSafe Jev. Other decision models calibrate differently, and a judge that gives unrelated passages higher probabilities needs a higher value to keep its weak hits out (see [find](./tools/find.md)).

`find.verifyModel` (an unset-by-default model selector, e.g. `openrouter/liquid/d1-ultra`) tries that model first for passage verification; filename and sketch ranking stay on the `judge` role. It resolves against the judge role's candidates, then falls back to the role chain without duplicates under the same fallback rules; a selector matching nothing logs a warning and leaves verification on the plain `judge` chain (see [find](./tools/find.md)). Empty or whitespace-only values are unset.

### Window-scoped computer use

The disabled-by-default `computer` Eval prelude captures and controls real host windows through native OS APIs. Window handles isolate an application without focusing it or moving the real pointer; the `desktop` object preserves selected-display composite and global input behavior. It remains separate from the `browser` Eval prelude, which manages Chromium/CDP tabs and structured page automation.

```yaml
computer:
   enabled: true
   display: active
   maxWidth: 3840
   maxHeight: 2400
```

| Key                           | Type    | Default    | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ----------------------------- | ------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `computer.enabled`            | boolean | `false`    | Enable the window-aware `computer` Eval prelude; the `/computer` slash command toggles it for the current session only.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `computer.display`            | string  | `active`   | Controls the `desktop` target only: `active` captures the monitor with the largest overlap with the focused window, falling back to the primary monitor; `all` composites every display; or use a native display ID.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `computer.maxWidth`           | number  | `3840`     | Maximum composite screenshot width in pixels. Image transports that cannot preserve original detail, including GitHub Copilot Responses and xAI OAuth, cap the effective width at `1280`; Claude-family models use the same cap as a compatibility fallback.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `computer.maxHeight`          | number  | `2400`     | Maximum composite screenshot height in pixels. Those coordinate-safe transports cap the effective height at `896`; other models retain the configured limit.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `computer.takeover`           | enum    | `fallback` | When a window input call's background route is unavailable, and who decides takeover. `fallback` reruns that one call in takeover, returns focus to the user's app (on macOS even if they kept typing; X11 and Windows run it as plain takeover), and says so in the result; the model may pass `takeover` on a call, and a call that passes it is never rerun. `refuse` fails such a call with `BackgroundUnavailable` and takes nothing over; the model's own `takeover: true`, `raise()`, activating `apps.open`, `control.acquire`, desktop-root input, off macOS `el.focus()`, and on macOS calls that open a menu (right-click, Control-click, `AXShowMenu`, a `menu` option; a press, or a left click, hold or drag, on a popup button or menu button, `setValue` on a popup button) are refused before anything is sent. Opt-in `foreground` and `always` let omp, never the model, decide: `foreground` takes over input to a window that holds input focus, `always` every window and element input call; both rerun a refused background call like `fallback`, and input calls take no `takeover` option. |

Computer settings and the active model's coordinate-safe image limits are read for every call; runtime changes and successfully reloaded file edits apply to the next call. Direct `computer` helpers and code passed to `computer.run(fnOrCode, options)` select a target through the desktop root or `window(...)`. Switching targets invalidates the prior coordinate frame, so capture the new target before pointer input. Before enabling input, configure `tools.approvalMode` or `tools.approval.computer` and grant platform permissions. See [Window-scoped computer use](computer-use.md).

### Shell, eval, and LSP

Set `display.shellVisualization: false` to show bash commands as plain shell text instead of the interactive execution visualization. The setting applies to streaming calls and saved transcripts; execution traces are still recorded for replay if visualization is re-enabled.

```yaml
bash:
   enabled: true
   allowCompoundCommands: false
   autoBackground:
      enabled: true
      thresholdMs: 60000

eval:
   py: true
   js: true

python:
   kernelMode: session # session, per-call
   interpreter: ""

lsp:
   enabled: true
   lazy: true
   diagnosticsOnWrite: true
   diagnosticsOnEdit: false
   formatOnWrite: false
```

| Key                               | Type    | Default   | Notes                                                                                                                                                       |
| --------------------------------- | ------- | --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bash.enabled`                    | boolean | `true`    | Enable the bash tool.                                                                                                                                       |
| `bash.allowCompoundCommands`      | boolean | `false`   | Evaluate flat, literal `&&` chains per segment; unmatched segments inherit normal bash approval policy and mode.                                            |
| `bash.gitGuard`                   | boolean | `false`   | For checkouts shared by concurrent agents. In a repository's main checkout: refuse `git stash` (except `list`/`show`/`create`), `reset --hard`, `reset` to another commit, `switch` and branch `checkout`, and `checkout`/working-tree `restore` of paths unless a merge or rebase conflict is being resolved; unstaging stays allowed. In a linked worktree of a non-bare repository these run, uncommitted changes they discard are saved to the `refs/omp/discarded` reflog first (`git stash apply --index <id>` restores them), and `stash pop`/`apply`/`drop`/`branch`/`clear` refuse an entry saved on another branch. Enforced by the embedded shell's `git` builtin, so it sees expanded commands and the real cwd; services, client terminals, `pty` calls, and git started by path or through another program are not guarded. |
| `launch.enabled`                  | boolean | `true`    | Enable named `bash` services and `proc://` supervision for shared long-running project processes; there is no separate launch tool.                                                                                           |
| `launch.brokerScope`              | boolean | `true`    | On Linux with a reachable systemd user manager, start the shared daemon broker (project or machine-global, with the daemons it supervises) in its own transient scope (`systemd-run --user --scope --collect`), so killing the client that spawned it cannot take it down. `false`, no `systemd-run`, or an unreachable manager keeps the broker in the spawning client's cgroup (new session via `setsid`). A scope launch that fails, or has not produced a reachable broker within 4 s, is killed and falls back to the same. Processes that never load settings (e.g. `omp ps`) read the persisted global and project config. The placement is logged. |
| `launch.brokerSlice`              | string  | `neopi-broker.slice` | Slice for the broker scope; dash-separated names nest, so the default runs under `neopi.slice`. Blank selects the default.                                   |
| `bash.autoBackground.enabled`     | boolean | `true`   | Auto-background long-running commands.                                                                                                                      |
| `bash.autoBackground.thresholdMs` | number  | `60000`   | Threshold before auto-backgrounding.                                                                                                                        |
| `bash.direnv` | enum | `auto` | `auto` loads an allowed repository `.envrc` into the embedded bash session; `off` disables integration. It never bypasses `direnv allow`. |
| `bash.direnvLoadTimeoutMs` | number | `30000` | Maximum wait for initial `direnv export`; a timeout leaves the session without the direnv environment. |
| `eval.py`                         | boolean | `true`    | Python eval backend. `PI_PY=0` disables for the process.                                                                                                    |
| `eval.js`                         | boolean | `true`    | JavaScript eval backend. `PI_JS=0` disables for the process.                                                                                                |
| `eval.autoProvision`              | boolean | `true`    | Create the managed JavaScript eval package environment on first `%bun add`.                                                                                 |
| `eval.tools.enabled`              | boolean | `false`   | Expose kernel-defined `@tool` / `tool(fn)` functions to `task`, `agent()`, and `workpool()` subagents. |
| `eval.workpool.freshAgents`       | boolean | `false`   | Spawn a new workpool agent for every item instead of reusing idle workers or batching queued items.                                                        |
| `python.kernelMode`               | enum    | `session` | `session` (persistent kernel) or `per-call`.                                                                                                                |
| `python.interpreter`              | string  | `""`      | Path to a Python interpreter; empty = auto-detect.                                                                                                          |
| `lsp.enabled`                     | boolean | `true`    | Language-server integration. `--no-lsp` disables for the run.                                                                                               |
| `lsp.lazy`                        | boolean | `true`    | Start servers on demand.                                                                                                                                    |
| `lsp.shared`                      | boolean | `true`    | Start language servers through the broker-managed per-project LSP mux. Each connection gets its own server. A released server stays warm for up to 5 minutes for the next connection, but only while another omp process keeps the project's mux running; the mux stops a few seconds after the last one exits. Falls back to private servers when the broker is unavailable.                                                                                                                                      |
| `lsp.diagnosticsOnWrite`          | boolean | `true`    | Run diagnostics after a write.                                                                                                                              |
| `lsp.diagnosticsOnEdit`           | boolean | `false`   | Run diagnostics after an edit.                                                                                                                              |
| `lsp.formatOnWrite`               | boolean | `false`   | Format files on write.                                                                                                                                      |
| `lsp.diagnosticsDeduplicate`      | boolean | `true`    | Collapse duplicate diagnostics.                                                                                                                             |
| `shellPath` | string | _(unset)_ | External shell for services, terminals, and `!`; plain bash tool calls use the embedded bash. |
| `lsp.requestTimeout`              | number  | `10`      | Seconds to wait for a language server's diagnostics, hover and other answers when the agent passes no `timeout` (the call deadline is at least 20 s); late post-edit diagnostics wait at least this long. The `lsp` tool's `timeout` raises or lowers it per call, within 5–300 s and `tools.maxTimeout`.                                                                                                                                                                                                          |

| `shellCommandPrefix`              | string  | _(unset)_ | Passed to legacy Pi extensions that construct their own shell tools; OMP's native shell does not apply it.                                                                                                                                                                                                                                                                                                                                                                                                         |

### Files: editing and reading

```yaml
edit:
   mode: hashline # apply_patch, hashline, patch, replace, sloppy
   fuzzyMatch: true
   fuzzyThreshold: 0.95
   blockAutoGenerated: true
   blackbox:
      enabled: false

read:
   defaultLimit: 300
   toolResultPreview: false
   summarize:
      enabled: true
      prose: false
```

| Key                       | Type    | Default    | Notes                                                                                                             |
| ------------------------- | ------- | ---------- | ----------------------------------------------------------------------------------------------------------------- |
| `edit.mode`               | enum    | `hashline` | `apply_patch`, `hashline`, `patch`, `replace`, `sloppy`, `magic` (describe the changes; a model writes them). `PI_EDIT_VARIANT` pins the mode.|
| `edit.magic.model`        | string  | unset      | Model selector, or role alias such as `@slow`, for the model that writes `magic` changes; unset uses the `smol` role. Reasoning is off unless the selector carries a thinking suffix (`…:low`). |
| `edit.modelVariants`      | record  | `{}`       | Case-insensitive model-selector substring → edit mode; the longest matching key wins, ties keep config order.     |
| `edit.fuzzyMatch`         | boolean | `true`     | Allow fuzzy anchor matching.                                                                                      |
| `edit.fuzzyThreshold`     | number  | `0.95`     | Similarity threshold for fuzzy matching.                                                                          |
| `edit.blockAutoGenerated` | boolean | `true`     | Refuse to edit generated/lockfile-like files.                                                                     |
| `edit.streamingAbort`     | boolean | `false`    | Abort on streaming edit mismatch.                                                                                 |
| `edit.enforceSeenLines`   | boolean | `true`     | Reject edits anchored on lines a prior read/search never displayed in full.                                       |
| `edit.recoverInlineEdits` | boolean | `true`     | Recover recognized edit snippets from assistant text.                                                             |
| `edit.autoRepair.enabled` | boolean | `false`    | Ask the `smol` model to repair an introduced AST parse regression; accept only a reparsed repair, otherwise warn. |
| `edit.blackbox.enabled`   | boolean | `false`    | Append full source for AST parse regressions.                                                                     |
| `read.defaultLimit`       | number  | `300`      | Default line count for `read` without a selector.                                                                 |
| `read.summarize.enabled`  | boolean | `true`     | Structural summaries for code reads.                                                                              |
| `read.summarize.prose`    | boolean | `false`    | Summarize prose files too.                                                                                        |
| `read.toolResultPreview`  | boolean | `false`    | Inline preview of tool results.                                                                                   |
| `read.renderMarkdown`     | boolean | `false`    | Render Markdown document reads in the TUI.                                                                        |
| `readLineNumbers`         | boolean | `false`    | Show plain line numbers.                                                                                          |

### Context, compaction, and memory

`/extended-context on` opts in to larger context windows; `/extended-context off` restores standard windows and premium-pricing caps. For `openai-codex/gpt-6-astra`, `openai-codex/gpt-6.1-sol`, and their `-wm` routes, off uses the Codex default window (272,000 tokens for Astra, 500,000 for GPT-6.1 Sol) and on uses the curated 922,000-token input window (1.05M total context with 128K output), or a higher discovered maximum. The curated maximum corrects stale lower discovery values. Explicit per-model `contextWindow` overrides in `models.yml` take precedence in both modes; remove an override if you want the toggle to control that model again. Codex overrides still clamp to the effective server-honored ceiling, allowing the curated or higher live maximum rather than an arbitrary larger window.

Custom providers can opt into the same toggle by setting `contextWindow` (normal)
and `maxContextWindow` (extended) on a model or `modelOverrides` entry in
`models.yml`. A `contextWindow` override without `maxContextWindow` remains
fixed in both modes. See [model configuration](models.md); these values control
local budgeting, not the upstream endpoint's accepted request size.

Compaction headroom is separate from this opt-in. With the default 15% reserve, Astra's documented extended window has an auto-compaction threshold of 783,700 tokens. A larger window can consume more usage even when there is no additional long-context pricing multiplier.

```yaml
extendedContext: false

contextPromotion:
   enabled: false

compaction:
   enabled: true
   methodOrder: [remote, snapcompact, handoff, shake, soft]
   midTurnEnabled: true # check thresholds between tool-loop provider requests
   thresholdPercent: -1 # -1 = default reserve-based behavior
   thresholdTokens: -1 # fixed token limit when > 0
memory:
   backend: off # off, local, hindsight, mnemopi
```

| Key                                      | Type    | Default                                     | Notes                                                                                                                                                                                                                                           |
| ---------------------------------------- | ------- | ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `extendedContext`                        | boolean | `false`                                     | Opt in to larger model windows; `/extended-context on`, `off`, or `status`.                                                                                                                                                                     |
| `workspace.additionalDirectories`        | array   | `[]`                                        | Additional workspace roots added to every session; relative paths resolve from cwd. `/add-dir` and `/remove-dir` manage them live.                                                                                                              |
| `contextPromotion.enabled`               | boolean | `false`                                     | Promote to the active model's explicit `contextPromotionTarget` on context overflow. Does not affect `retry.fallbackChains`; `retry.modelFallback` controls those switches.                                                                     |
| `compaction.enabled`                     | boolean | `true`                                      | Automatic conversation compaction.                                                                                                                                                                                                              |
| `compaction.asyncEnabled`                | boolean | `true`                                      | Speculatively summarize in the background as context nears the compaction threshold, then splice the ready result in when the threshold is crossed.                                                                                             |
| `compaction.midTurnEnabled`              | boolean | `true`                                      | Check thresholds at safe mid-turn tool-loop boundaries before the next provider request. Setting it to `false` affects only the session it is configured on; subagents always check, since their whole assignment is one turn.                  |
| `compaction.methodOrder`                 | array   | `remote, snapcompact, handoff, shake, soft` | Ordered fallbacks. `remote` uses provider-native server compaction (OpenAI Responses compact, Anthropic compaction beta); unavailable or failed methods advance.                                                                                |
| `compaction.thresholdPercent`            | number  | `-1`                                        | Percent-of-context trigger; `-1` = reserve-based default.                                                                                                                                                                                       |
| `compaction.thresholdTokens`             | number  | `-1`                                        | Fixed token trigger when `> 0`.                                                                                                                                                                                                                 |
| `compaction.modelThresholds`             | record  | `{}`                                        | Per-model compaction limit keyed by `provider/model-id` or a `*`-terminated prefix (`deepseek/*`): a token base the compaction policy scales (`90000`), a fixed token trigger (`"f90000"`), or a percentage of the window (`"80%"`). See below. |
| `compaction.modelThresholdsEnabled`      | boolean | `true`                                      | Whether `compaction.modelThresholds` applies. Subagents with a `task.agentCompactionThresholdOverrides` entry run with it off.                                                                                                                  |
| `task.agentCompactionThresholdOverrides` | record  | `{}`                                        | Exact-name task/eval agent → compaction trigger: a positive token count (`90000`) or a percentage string (`"80%"`). See below.                                                                                                                  |
| `compaction.reserveTokens`               | number  | _(unset)_                                   | Absolute reserve floor. When unset, the effective reserve is the larger of `16384` and 15% of the context window; if that default would leave no practical small-window budget, it falls back to the 15% reserve.                               |
| `compaction.keepRecentTokens`            | number  | `20000`                                     | Recent-history token budget for summary compaction.                                                                                                                                                                                             |
| `compaction.autoContinue`                | boolean | `true`                                      | Continue automatically after compaction.                                                                                                                                                                                                        |
| `memory.backend`                         | enum    | `off`                                       | `off`, `local`, `hindsight`, `mnemopi`. Each backend has its own `hindsight.*` / `mnemopi.*` / `memories.*` tuning keys.                                                                                                                        |
| `autolearn.enabled`                      | boolean | `false`                                     | Experimental: enable standing lesson-capture guidance and `manage_skill` (plus `learn` when a memory backend is active). Managed skills live under `<agent dir>/managed-skills`.                                                                |
| `autolearn.autoContinue`                 | boolean | `false`                                     | After an eligible primary stop, run a private capture turn (uses extra tokens). Off keeps only standing guidance; no hidden reminder is inserted into the next turn. Aborted, plan-mode, and goal-loop turns are skipped.                       |
| `autolearn.minToolCalls`                 | number  | `5`                                         | Minimum completed tool calls in a primary turn before automatic capture is eligible.                                                                                                                                                            |

A positive `compaction.thresholdTokens` wins over `thresholdPercent`. A fixed trigger (this or an `f` model entry) at or past the model's context window, for example where a provider caps the window lower, compacts at the window less the reserve, like the reserve-based default; the `/roles` preview marks it `capped by window`. Otherwise, a positive percentage is clamped to 1–99%; non-positive percentages use the reserve-based threshold.

Give a model role a persistent absolute-token budget under `roleSettings`. The key inside
each role is the dotted setting id. Selecting that role applies the budget without
changing the global value, and assigning another model to the role keeps the budget:

```yaml
compaction:
  thresholdTokens: 100000
roleSettings:
  slow:
    compaction.thresholdTokens: 120000
```

In `/settings` → Context → Compaction, **Compaction Token Limit** edits the ordinary
context limit. Per-role budgets live in `/roles` → Roles: select a role and press
`b` or choose **Token budget**, then enter a positive integer such as `120000`.
Clear the field to inherit the ordinary context limit. `/roles session`,
`/roles project`, and `/roles global` choose the authoring scope without moving
existing values. Session-only overrides take priority over a role budget. A fixed
token budget still respects the active model's actual context window and reserve.

The trigger is exactly what you configure. On a small or provider-capped window, compaction instead keeps less recent history: the kept tail is capped at `0.8 × trigger − reserveFloor` (half of `0.8 × trigger` when the floor alone fills it) so the compacted context lands under the trigger's recovery band, where `reserveFloor` is the smaller of the effective budget reserve and `compaction.reserveTokens` (or `16384` when unset). For example, a 100k window with `thresholdPercent: 40` compacts at 40,000 tokens and keeps at most 15,616 tokens of recent history instead of the configured 20,000.
`compaction` has additional tuning keys (idle compaction, supersede/drop heuristics) visible in `omp config list`. See [Compaction](./compaction.md) for the full strategy reference.

Per-model compaction limits apply to the models they match. A token count is the base the usual policy scales: omp treats it as the model's window when computing the threshold, so with defaults it compacts at the base minus the reserve (85% for bases above ~109k) and with `compaction.thresholdPercent: 80` at 80% of it; a global `compaction.thresholdTokens` does not apply to that model. Prefix the count with `f` (`f400k`, stored as `"f400000"`) to make it the exact trigger instead. A percentage entry replaces both `compaction.threshold*` settings and scales the real window. Requests and overflow handling still use the real window. The `/roles` preview shows where each model compacts; to set a limit, select a role or fallback row in the **Roles** view and press `k` (or click **Compaction limit**), then type `400k`, `f400k`, `1M`, or `80%` (empty input resets). That writes the exact `provider/model-id` key to the global config. By hand:

```yaml
compaction:
   thresholdPercent: 80
   modelThresholds:
      "deepseek/*": 90000
      "openrouter/anthropic/*": "60%"
      anthropic/claude-opus-5.5: 150000 # base: compacts at 80% of 150k
      openai/gpt-5.6-terra: "f400000" # fixed: compacts at exactly 400k
```

- An exact `provider/model-id` key wins; otherwise the longest matching `*`-terminated prefix applies. `*` is only allowed at the end, and every key needs a `provider/` part.
- Entry values are parsed like `task.agentCompactionThresholdOverrides` below (`null` clears a lower-layer entry), plus the `"fN"` fixed form; an agent entry's token count is always the exact trigger, and the `f` prefix is not accepted there.
- The trigger follows the active model: switching models, context promotion, and advisors each use their own model's entry.
- A `task.agentCompactionThresholdOverrides` entry outranks model entries for that agent, including entries added while it runs.
- The hub refuses an edit when the project config sets the same model key; change it in the project config instead.
- A token base larger than the model's standard window, or a fixed trigger at or past it, opts that model into its extended window (the window `extendedContext` would give it, including long-context pricing tiers) without turning `extendedContext` on. A base is the window size you want, so it opens the extended window even when its scaled trigger lands inside the standard one (a `300k` base on a 272K model compacts at 255K but runs on the larger window, keeping the reserve as headroom); use a base at or below the standard window, or an `f` trigger below it, to stay on the standard window. The hub warns first and saves on a second Enter; it rejects a base larger than the largest window the model can run with, and a fixed trigger at or past it. A subagent whose `task.agentCompactionThresholdOverrides` entry applies ignores model entries, so it keeps the standard window.

Per-agent compaction triggers for task/eval subagents. This keeps the main session at 40,000 tokens while `scout` compacts at 80% of its window and `task` at 90,000 tokens:

```yaml
compaction:
   thresholdTokens: 40000

task:
   agentCompactionThresholdOverrides:
      scout: "80%"
      task: 90000
```

- Keys are exact, case-sensitive agent names (`scout` does not match `Scout`).
- A number is a fixed token trigger (positive integer); a `"N%"` string is a percentage of the context window, `0 < N ≤ 100`. An entry replaces both `compaction.thresholdTokens` and `compaction.thresholdPercent` for that agent.
- `null` clears an entry set by a lower-priority settings layer. Any other value fails settings load.
- Agents without an entry — including agents spawned by an overridden agent — use the main session's `compaction.*` thresholds. The main session and Vibe workers are unaffected.
- The resolved trigger is stored with the subagent session and reused when it is revived.

### Appearance and terminal

```yaml
theme:
   dark: titanium
   light: light
symbolPreset: unicode # unicode, nerd, ascii
colorBlindMode: false
symbolBrandGlyph: theme # temporary; theme, pi, fae-pi, md-axis-z, diamond
startupBranding: new # new, classic
symbolEffortGlyphs: theme # temporary; theme, poimandres, nerd

statusLine:
   preset: default # default, minimal, compact, full, nerd, ascii, custom
   separator: powerline-thin
   transparent: false
   showHookStatus: true

terminal:
   showImages: true
images:
   autoResize: true
   blockImages: false
tui:
   hyperlinks: auto # off, auto, always
```

| Key                         | Type    | Default          | Values                                                                    |
| --------------------------- | ------- | ---------------- | ------------------------------------------------------------------------- |
| `theme.dark`                | string  | `titanium`       | Theme used on a dark terminal background.                                 |
| `theme.light`               | string  | `light`          | Theme used on a light terminal background.                                |
| `symbolPreset`              | enum    | `unicode`        | `unicode`, `nerd`, `ascii`.                                               |
| `colorBlindMode`            | boolean | `false`          | Use blue instead of green for diff additions.                             |
| `symbolBrandGlyph`          | enum    | `theme`          | Temporary: `theme`, `pi`, `fae-pi`, `md-axis-z`, `diamond`.               |
| `startupBranding`           | enum    | `new`            | `new` centers the NPI wordmark; `classic` uses the original boxed NeoPi/Pi-tower banner. |
| `symbolEffortGlyphs`        | enum    | `theme`          | Temporary: `theme`, `poimandres`, `nerd` thinking-level glyphs.           |
| `showHardwareCursor`        | boolean | `true`           | Show the terminal hardware cursor.                                        |
| `statusLine.preset`         | enum    | `default`        | `default`, `minimal`, `compact`, `full`, `nerd`, `ascii`, `custom`.       |
| `statusLine.separator`      | enum    | `powerline-thin` | `powerline`, `powerline-thin`, `slash`, `pipe`, `block`, `none`, `ascii`. |
| `statusLine.sessionAccent`  | boolean | `true`           | Tint the editor border with the session color.                            |
| `statusLine.transparent`    | boolean | `false`          | Use the terminal background for the status line.                          |
| `statusLine.showHookStatus` | boolean | `true`           | Show hook status messages.                                                |
| `terminal.showImages`       | boolean | `true`           | Render images inline (when the terminal supports it).                     |
| `images.autoResize`         | boolean | `true`           | Resize large images for model compatibility.                              |
| `images.blockImages`        | boolean | `false`          | Never send images to providers.                                           |
| `tui.hyperlinks`            | enum    | `auto`           | `off`, `auto`, `always`.                                                  |
| `tui.motion` | enum | `full` | Animation preset: `full` leaves each animation at its own setting; `reduced` runs spinners at 250 ms with no shimmer or blink/fade; `none` makes spinners, the thinking pulse and the title static as well. Streaming text is unaffected (see `tui.maxFps`). A configured `tui.spinnerInterval` wins over the preset. Also `--motion` and `PI_MOTION`. |
| `tui.spinnerInterval` | number | unset | Milliseconds between spinner frames, terminal title included; `0` shows static glyphs. Unset follows `tui.motion` (`80` under `full`). Also `--spinner-interval` and `PI_SPINNER_INTERVAL`. |
| `tui.maxFps` | number | `30` | Repaint ceiling in frames per second (`1`–`120`), streaming text included; keystroke echo bypasses lower ceilings (up to 60 fps), subject to render backpressure. Also `--max-fps` and `PI_MAX_FPS`. |
| `tui.autoGraph`               | enum    | `auto`           | Chart numeric tables in the agent's answers, in the theme's colors, on terminals that show graphics: `always` uses the built-in best guess, `smart` lets the judge model refine each chart (kind, columns, row names and grouping, scales and reference row, which way each measure is better, the focus row, and the title, or no chart at all) for every table the guess would chart, `auto` is `smart` while the judge role resolves to a native TypeSafe jev model and `always` otherwise, `off` leaves tables alone. Tern receives the chart as SVG. Applies to the main session in the TUI only: subagent transcripts, print, RPC, and ACP output stay plain, and their system prompts omit the diagram and chart guidance. |
| `tui.mouse`                   | boolean | `false`          | Capture mouse clicks in the main session so live subagent cards and HUD rows focus on click, with a hover highlight on the target, and clicks on [extension-owned links](./extensions.md#extension-link-schemes) reach their extension (`app.links.hint` picks them without the mouse). Native text selection becomes Shift+drag while on, and mouse capture stops wheel scrolling — the terminal reports wheel ticks to omp instead — so scroll with the terminal's keyboard scrollback keys, or turn this off.                                                                                                                                                                                                                                           |
| `display.pinnedAgents`        | enum    | `collapsed`      | Pinned live-agent jump list above the editor: `off` hides it, `collapsed` shows a few rows with an expander, `full` lists all.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `display.subagentLivePreview` | boolean | `false`          | Show each pinned subagent's current (or most recent) tool call beneath its jump-list row.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `display.shortModelSlugs` | boolean | `false` | Show models in the IRC client's members pane, the Agents side panel, the Agent Hub and the live subagent rows without their provider and the prefix every chat model of that provider shares (`fable-5-2` for `anthropic/claude-fable-5-2`). A provider with one chat model, or none in common, shows the id without the provider. Rows of different providers that would read the same keep their provider. Selectors you type or copy stay in full. |
| `tui.resizeScrollback`        | enum    | `rebuild`        | How a settled width resize refreshes transcript rows kept in terminal scrollback: `append` replays the transcript at the new width below retained history, `rebuild` erases pane scrollback then replays one current-width copy, `preserve` repaints only the viewport.                                                                                                                                                                                                                                                                                                                                                   |

For a custom status line, set `statusLine.preset: custom` and configure `statusLine.leftSegments`, `statusLine.rightSegments`, and `statusLine.segmentOptions`. Include `status` in either segment list to render extension statuses registered through `ctx.ui.setStatus()`, ordered by key and joined inline; in the ANSI-rendered status bar, statuses that set their own foreground colour keep it and plain ones use the accent colour (the native Rex/Tern status line still draws them in the accent colour). Set `statusLine.showHookStatus: false` to suppress the same statuses in the footer.

Vim navigation in `/statusline` is opt-in through `tui.vimMode` (default `false`). In the controls below, `j`/`k`, `h`/`l`, `gg`/`G` and Ctrl+D/U/E/Y require Vim mode; the listed arrow, Home/End, PageUp/PageDown and other conventional alternatives work in either mode.

Use `/statusline` to edit that layout interactively. The fullscreen editor lists the composer, then every widget in one stable list split into a left and a right side: builtins, configured ids, and provider quota windows discovered in the latest cached usage reports. Disabled widgets keep their place, and Space toggles a widget without moving the selection. `j`/`k` (or up/down) select; `h`/`l` (or left/right, `[`/`]`, Alt+up/down) move the selected widget earlier or later along the status line, crossing to the other side at either end. Ctrl+D/Ctrl+U move half a page, PageUp/PageDown a page, `gg`/`G` (or Home/End) jump to the first and last rows, and Ctrl+E/Ctrl+Y scroll the view without moving the selection. `/` filters rows by name or id; Escape returns to the list with the filter kept and shown in the footer (edit it again with `/`). `<` and `>`, or Space on the composer row, cycle built-in and registered extension composer shapes while the selection and view stay put.

Every change previews live and is autosaved as an unapplied draft in `<agent dir>/neopi-statusline-draft.json`, separate from `config.yml`. `s` or Ctrl+S applies the draft (custom segment lists, widget templates, composer shape) through the settings API and keeps the editor open. Escape with unapplied changes asks first: `y` applies and closes, `n` closes with the active layout unchanged and the draft kept, Escape or `c` stays. Reopening `/statusline`, also after a restart, restores the draft with its selection, view, and filter. The **Reset to Active** row at the bottom, or `R`, discards the draft's edits after a `y` confirmation. A failed apply keeps the draft and the previous configuration; a failed draft write is reported and leaves the configuration untouched.

Tab on a usage widget edits the text around its values; Enter, Tab, or Escape returns to the list. Templates are stored per widget in `statusLine.segmentOptions.usageBars.templates`, keyed by segment id, for example `usage:anthropic:5h: "Claude {percent} ({age} ago)"`. `{label}`, `{percent}`, and `{age}` are replaced, `{{` and `}}` produce literal braces, and everything else is shown as plain text; nothing is evaluated. An empty template restores the default `{label} {percent} {age}`. Editing templates or the layout never fetches usage.

Custom segment lists also accept `usage:<provider>:<window>[:<tier>]`, independently of the active model. For example, `usage:anthropic:5h`, `usage:anthropic:7d`, `usage:anthropic:7d:fable`, and `usage:openai-codex:7d` display `AN 5h`, `AN wk`, `Fable`, and `OA wk`. Each shows the reported percentage used and the age of its cached value. Window ids and optional tiers must match the provider's usage report; an untiered widget matches only untiered limits. Before the first fetch a widget shows `…`; unavailable windows show `n/a`. Failed refreshes retain the last known value and its age. These widgets use the existing shared usage cache and refresh cadence, not an additional poller.

Add `context_bar` to either group to place the context-window gauge in any composer, including standalone bottom bars. It expands in place to the remaining width after the other widgets and separators, and hides when fewer than eight cells remain. `statusLine.contextLine` controls its percentage, compaction markers, and embedded labels; box and band layouts do not draw a second gap gauge when this widget is configured.

The `live` segment shows the microphone phase, mute state, and non-primary composer destination while `/live` is active. Every built-in preset includes it, including `minimal` without a model segment. Existing custom segment lists must include `live` to keep the call visible; it is no longer attached to `model`.

The `path` segment abbreviates the home directory to `~`. On Windows, shared path formatting recognizes both the long home name and its existing 8.3 aliases (such as `ADMINI~1`), including in tool labels and error text. Only the home prefix is abbreviated; remaining path components keep their spelling, and formatting does not change the working directory or environment. Set `statusLine.segmentOptions.path.abbreviate: false` to keep the full path in the status line.
The `pi` segment tags the brand with the active named profile (`π-work`; see [Profiles](config-usage.md#profiles)). Set `statusLine.segmentOptions.pi.showProfile: false` to hide the tag.
The `cost` segment shows recorded session costs. For an active provider/model with scheduled pricing, it appends `↑` during peak hours or `↓` off-peak, refreshing at boundaries even while idle. The arrow reflects the current tariff, not past spending; flat-price models and explicit cost overrides have no arrow. See [usage costs and time-based pricing](models.md#usage-costs-and-time-based-pricing) for the UTC schedule and estimation semantics.

The `cache` segment (in the `full` and `nerd` presets) shows before you send whether the next message reads the prompt cache: a dim database glyph while it does, struck through in the warning colour once the entry expired, omp's warm refresh missed it, the context was compacted, or the model, thinking level, tools, system prompt or cache retention changed. The Unicode symbol preset draws `●`/`⊘`, ASCII `cache`/`!cache`. It is hidden when nothing has used the cache yet, the model declares no cache lifetime, or the session is a subagent's; entries a provider keeps indefinitely (logged-in Codex) never expire. A reopened session is read off its newest cached reply and shown as likely cached. In Tern, hovering the marker says until when the entry holds (or why not) and how much the next message sends; clicking it opens `/session`, whose Prompt Cache section adds the tier and the warming schedule.

The `tree` segment (in no preset; add it yourself) shows where the session sits in its tree once it is off the tip of a single line: `2/3` is the branch at the deepest fork the conversation passes through, and `3 ahead` counts the user turns past a rewound point on the newest continuation. Only branches holding a user turn count, so a failed reply omp dropped and answered again is not a fork. The ANSI composer border names `/tree` beside it; in Tern a click opens `/tree`. It is hidden while a subagent is focused. To enable it, set `statusLine.preset: custom` and add `tree` to `statusLine.leftSegments` or `statusLine.rightSegments`, e.g. `leftSegments: ["vim", "model", "mode", "tree", "path", "git", "pr"]`.

#### Live audio meter

The `live_meter` segment shows microphone and playback levels during live calls. Built-in presets include it; for an explicit custom layout, add **Live audio meter** in `/statusline`. Press Tab on it to edit the template, stored at `statusLine.segmentOptions.liveMeter.template`. `{mic}` and `{output}` each expand to a six-cell bar. `{{` and `}}` produce literal braces. An empty template restores `Mic {mic}  Out {output}`.

#### IRC unread counter

Three segments show how many IRC messages from others you have not yet viewed in their own conversation, messages between other agents included. None is in a built-in preset; add one in `/statusline`:

| Segment          | Picker entry             | Default template | 65535 shows as |
| ---------------- | ------------------------ | ---------------- | -------------- |
| `irc_unread`     | IRC unread               | `{n}`            | `65535`        |
| `irc_unread_k`   | IRC unread (thousands)   | `{k1}k`          | `65.5k`        |
| `irc_unread_hex` | IRC unread (hex)         | `0x{hex}`        | `0xFFFF`       |

Press Tab on one to edit its template, stored at `statusLine.segmentOptions.ircUnread.templates` under the segment's name. Any of the three accepts `{n}` (decimal), `{k1}` and `{k2}` (thousands rounded to one or two decimals) and `{hex}` (uppercase hex); other text is kept as typed, and `{{` and `}}` produce literal braces. An empty template restores the default.

The number falls when you view a room or DM; reading a message in Traffic does not lower it. The segment takes the unread colour when a message arrives while the IRC client is closed. Opening the client (Alt+I) resets the colour and leaves the rest of the number alone: only the conversation it opens on counts as viewed, which is the room or DM that notified you, or the one you were last in. It is hidden when nothing is unviewed. Messages are counted only while one of these segments is in the status line: adding one starts from the recent IRC history, and removing the last one discards the count.

### Interaction

Persona migration records each legacy source beside its destination in `neopi-persona.json.migration.json`. Keep this file with the store: profiles sharing a project or session use it to avoid importing deleted entries again. Invalid legacy Live names receive a generated name; the migration notice identifies the original file and name.

If another editor changes Live personas before your User or Project save completes, reopen the editor and reapply your changes. A conflicting definition save does not change the active selection.

| Key                    | Type    | Default         | Values                                                                                                  |
| ---------------------- | ------- | --------------- | ------------------------------------------------------------------------------------------------------- |
| `steeringMode`         | enum    | `one-at-a-time` | `all`, `one-at-a-time`. How queued steering messages are delivered.                                     |
| `followUpMode`         | enum    | `one-at-a-time` | `all`, `one-at-a-time`.                                                                                 |
| `interruptMode`        | enum    | `immediate`     | `immediate`, `wait`.                                                                                    |
| `doubleEscapeAction`   | enum    | `rewind`          | `rewind`, `tree`, `none`: open the rewind selector, open the session tree, or do nothing. |
| `autoResume`                   | boolean | `false`         | Auto-resume the most recent session in the cwd. Ignored by `--new-session` and RPC/ACP modes. If its saved model cannot be restored without forbidden fallback, implicit interactive startup warns and starts a new session without the old history; explicit resume and headless behavior are unchanged. |
| `plan.enabled`         | boolean | `true`          | Enable plan mode.                                                                                       |
| `plan.defaultOnStartup` | boolean | `false`         | Start each fresh interactive session in plan mode when plan mode is enabled. Print/JSON (`--print`) mode ignores this and prints a note; use `--plan-yolo` for a headless plan flow. |
| `ask.timeout`          | number  | `0`             | Auto-select the recommended ask option after this many seconds; `0` disables automatic selection. Also bounds `cfg://` approval prompts; an unanswered approval denies the write instead of auto-selecting. |
| `ask.notify`           | enum    | `on`            | `on`, `off`.                                                                                            |
| `input.bareExitOnEmptySession` | boolean | `true` | Submitting exactly `exit`, `quit`, or `q` (case-insensitive) before the first message quits. |
| `input.bareSlashCommands` | boolean | `false` | Run an exact command name without `/`; after session messages exist, Enter must be pressed twice to confirm. |
| `pty.notify`                   | enum    | `on`            | `on`, `off`. Notify when a program in a bash `pty` console waits on your keys (e.g. a `sudo` password prompt). |
| `tui.vimMode` | boolean | `false` | Opt in to Vim navigation across menus, pickers, lists and viewers, plus modal prompt and search editing. Ordinary navigation and literal editing remain available when off. `tui.vimModeDisplay` selects the composer mode indicator: `text`, `icon`, or `none` (default `text`). |
| `tui.vimStartMode`             | enum    | `insert`        | `insert`, `normal`: the mode each prompt and Vim-mode dialog box starts in. |
| `tui.vimShowCommand`           | boolean | `true`          | Echo a half-typed Vim command in the status line, like Vim's `showcmd`, even when the mode indicator is hidden. |
| `tui.vimYankToClipboard`       | boolean | `false`         | Copy every Vim yank to the system clipboard, as in Vim with `clipboard=unnamed`; off, only `"+y` / `"*y` do. |
| `startup.quiet` | boolean | `false` | Suppress welcome/startup chrome, including the splash. |
| `startup.showSplash` | boolean | `false` | Show the full setup animation on ordinary interactive startup without rerunning setup. |
| `startup.changelogMode` | enum | `summary` | `summary`, `expanded`, `hidden`: choose startup release-note presentation. |
| `startup.setupWizard` | boolean | `true` | Show newly added onboarding steps once per setup version. |
| `update.channel` | enum | build channel | `stable` follows the latest non-prerelease NeoPi GitHub release; `nightly` follows the latest prerelease. Stable release builds default to stable, nightly/source builds to nightly. Existing `canary` values migrate to `nightly`. Only a persisted global change to a different channel (including a reset that changes the channel) or a successful `npi update stable\|nightly` releases a rollback hold. Project, session, and process overrides do not. |
| `update.auto` | enum | `notify` | `off`, `notify`, `auto`: check after ordinary interactive startup, at most once per 24 hours per executable unless the channel changes. Auto applies a verified release for the next launch; existing sessions stay running. Legacy booleans migrate `true` → `auto`, `false` → `off`. |
| `btw.inject` | boolean | `false` | `/btw` answers wrap a requested steering prompt in `<inject>…</inject>`, shown highlighted; assign `app.btw.inject` a key to send it to the main session (a steer while it runs, else a new turn). NeoPi keeps `Alt+I` for the IRC viewer. |

NeoPi checks only **PsychedelicShayna/neopi** GitHub releases; upstream omp
downloads and its onboarding remain removed. `startup.checkUpdate` is still
retired. Binary update preferences are read from the profile's global config:
project/session overrides cannot silently replace the shared executable.

`npi update` reports status offline; `--check` queries the selected channel
without installing. `npi update stable|nightly` synchronizes now and persists
that channel, even for a downgrade. `npi update rollback [N]` moves a cumulative
cursor N published releases back within the installed release's channel, not
the preference's channel. It sets a destination-wide hold that prevents every
profile's automatic updater from undoing the rollback. Explicit stable/nightly
sync or a genuine channel preference change clears the hold; another profile's
pre-existing different preference does not.

Automatic checks never downgrade an untracked newer local build just because
the published channel is stale. Same-version nightlies use exact release
identity and, for untracked builds, immutable Git ancestry rather than semver
alone. The first updater is **18.18.8**, source commit
`d2774cb85c99459da0cf4d33a5fc9ccc40e9ea88`. Older releases require an
interactive capability-loss acknowledgement and are never installed
automatically. Same-version builds must also be verified to include that
immutable source commit; missing, divergent or unavailable ancestry
proof is treated conservatively as legacy. Each replacement verifies the exact platform SHA256 and
preserves the previous binary. POSIX publication is atomic. Windows uses
**recoverable replacement**, not atomic publication: stage and verify
`npi.exe.new`, rename the running image to `npi.exe.old`, then publish the new
image. A failed second rename immediately restores `.old`; a journal lets the
next launch/update report and reconcile an interrupted swap.

For a process crash or power loss between the Windows renames, the independent
`npi.exe.recover.ps1` helper lives outside the replaced executable path and
can restore a verified old image or finish a verified new image without
starting NeoPi. Run
`powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\npi.exe.recover.ps1`.
Do not manually rename `.old` into place: it may not read the current definition
layout. Keep the journal and recovery images if recovery reports an error.
When only the verified new image meets the layout floor, restart NeoPi after
recovery to finish retaining the old image outside the active journal.
Real Windows loader/filesystem behavior remains **unverified** until the
prerelease Windows check; injected-failure/termination checks do not replace it.

Recovery dispatch does not load the ordinary CLI/TUI/native/settings-migration
graph. If the raw global YAML cannot be read, explicit binary recovery leaves
it untouched and warns that the channel was not persisted. `npi update source`
retains the prompted source-fork integration workflow; `npi update --plugins`
still updates plugins independently.

### Providers and services

Model/backend ordering for image generation, web search, speech, dictation, and judgments is configured through the corresponding `modelRoles` and `retry.fallbackChains` entries in [Models](#models). This section contains transport and service behavior that remains independent of model selection.

```yaml
providers:
   fetch: auto
   webSearchTimeoutSeconds: 60
   tinyModelDevice: default
   tinyModelDtype: default
   openaiWebsockets: auto
   openaiLiveSteering: false
   openai-codex:
      daybreak: true
   openrouterVariant: default
   kimiApiFormat: auto
   cacheRetention: auto
   maxInFlightRequests:
      anthropic: 2

provider:
   appendOnlyContext: auto # auto, on, off

tts:
   localVoice: harper
   localSpeed: 1

speech:
   enabled: false
   voice: harper
   speed: 1

stt:
   enabled: false
   language: en
   submitTrigger: never

exa:
   enabled: true
   searchDelayMs: 1000

searxng:
   endpoint: https://search.example.com
   token: SEARXNG_TOKEN
```

| Key                                 | Type    | Default   | Values / notes                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ----------------------------------- | ------- | --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `providers.webSearchTimeoutSeconds` | number  | `60`      | Per-candidate web-search transport timeout. Values above `300` are capped at five minutes. This is not a whole-chain deadline; the `web` role advances to its next candidate after a timeout.                                                                                                                                                                                                                                                                                                         |
| `providers.fetch`                   | enum    | `auto`    | `auto`, `native`, `trafilatura`, `lynx`, `parallel`, `firecrawl`, `jina`.                                                                                                                                                                                                                                                                                                                                                              |
| `providers.webKeyless` | boolean | `true` | Allow `web_search` and the URL reader to use third-party services you hold no credential for: keyless Parallel, Exa, Firecrawl, Keenable, and Perplexity, the Jina reader, and scraped engines (Startpage, DuckDuckGo, Ecosia, Google, Mojeek, Hacker News, Public Web). `false` limits them to configured services, including an explicitly configured `web` role; only a per-request `npi q --model` selector still runs a keyless engine. |
| `providers.tinyModelDevice`         | enum    | `default` | ONNX execution provider, or `mlx` (Apple silicon, via mlx-lm), for local tiny models. Overridden by `PI_TINY_DEVICE`.                                                                                                                                                                                                                                                                                                                                                         |
| `providers.maxInFlightRequests`     | record  | `{}`      | Positive per-provider concurrency limits for LLM HTTP requests, shared across local `omp` processes using the same config root. Omitted providers are unlimited. `omp config set` rejects non-positive or non-numeric values.                                                                                                                                                                                                          |
| `providers.tinyModelDtype`          | enum    | `default` | ONNX precision for local tiny models. Overridden by `PI_TINY_DTYPE`.                                                                                                                                                                                                                                                                                                                                                                   |
| `tts.localVoice`                    | enum    | `af_heart` | Voice used by the local Kokoro TTS runner. Available local voices remain configurable independently of `modelRoles.speech`.                                                                                                                                                                                                                                                                                                           |
| `tts.localSpeed`                    | number  | `1`       | Speaking rate of the local Kokoro TTS runner (`tts` tool, `omp say`). `1` is normal; values are clamped to `0.5`–`2.5`.                                                                                                                                                                                                                                                                                                              |
| `speech.voice`                      | enum    | `af_heart` | Kokoro voice used when assistant-output vocalization is enabled.                                                                                                                                                                                                                                                                                                                                                                     |
| `speech.speed`                      | number  | `1`       | Speaking rate for assistant-output vocalization. `1` is normal; values are clamped to `0.5`–`2.5`.                                                                                                                                                                                                                                                                                                                                   |
| `stt.enabled`                       | boolean | `false`   | Enable microphone speech-to-text; choose the recognition model with `modelRoles.dictation`.                                                                                                                                                                                                                                                                                                                                           |
| `stt.language`                      | string  | `en`      | Source language hint for speech-to-text.                                                                                                                                                                                                                                                                                                                                                                                               |
| `stt.submitTrigger`                 | enum    | `never`   | When completed dictation auto-submits: `never`, `release`, `release-complete`, or `say-submit`.                                                                                                                                                                                                                                                                                                                                        |
| `live.apiKey` | string | _(unset)_ | Bearer key sent only to `live.endpoint`: a literal, an environment variable name, or `!command`. Credential. |
| `live.endpoint` | string | _(unset)_ | Base URL of an OpenAI Realtime WebRTC-compatible server (e.g. `http://127.0.0.1:8080/v1`) that overrides automatic live routing. Empty prefers Codex sign-in, then an eligible scoped NeoProxy login; see [Custom live endpoint](./rpc.md#custom-live-endpoint). |
| `live.voice` | string | `sol` | Voice of live voice sessions; Codex offers `arbor`, `breeze`, `cove`, `ember`, `juniper`, `maple`, `sol`, `spruce`, `vale`, a custom `live.endpoint` takes its own names. |
| `stt.wake.enabled` | boolean | `false` | Listen locally for "computer", chirp, record a complete request, then submit through the dictation role. Toggle under `/settings` → Interaction → Speech. Independent of manual `stt.enabled`; off never opens the wake microphone. |
| `stt.wake.silenceMs` | number | `2000` | Silence ending a request, clamped to 200–30000 ms. |
| `stt.wake.speechSensitivity` | enum | `normal` | Request speech detection after the chirp: `low`, `normal`, or `high`. High counts quieter speech toward keeping the request open; Low rejects more background noise. Does not change wake-word detection or manual dictation. |
| `stt.wake.cancelMs` | number | `3000` | Cancel if no speech follows activation, clamped to 2000–5000 ms. Cancellation plays a short lower-pitched tone, separate from the activation and transcription-ready cues. |
| `stt.wake.endWord` | string | `""` | Optional single word ending a request, removed from the submitted text. Empty uses silence only. May be "computer". |
| `stt.wake.chirpPath` | string | `""` | Custom PCM16 mono WAV, at most two seconds. Empty uses a generated tone. |
| `stt.wake.continueChirpPath` | string | `""` | PCM16 mono WAV, at most two seconds, played when your speech ends and transcription begins. Empty is silent. |
| `stt.wake.endChirpPath` | string | `""` | PCM16 mono WAV, at most two seconds, played when transcription returns successfully, before the request is submitted. Empty is silent. |
| `stt.wake.playbackTailMs` | number | `300` | Ignore microphone frames during assistant speech and for this many milliseconds afterward, clamped to 0–3000. The readiness chirp has no tail delay. |
| `voice.enabled` | boolean | `false` | Session-private runtime setting controlled by `/voice [on|off|status]`. Saved values never opt another session in. |
| `voice.postprocess` | string | `""` | Optional instruction for rewriting the complete spoken reply through the existing tiny/smol role. Empty speaks the reply verbatim; failures fall back to verbatim. |
| `providers.openaiWebsockets` | enum | `auto` | `auto`, `off`, `on`; OpenAI Codex only. |
| `providers.openaiResponsesWebsockets` | boolean | `false` | Opt in to standard Responses WS for catalog-supported models; model/request `false` disables it. |
| `providers.streamFirstEventTimeoutSeconds` | number | `-1` | First stream-event watchdog: `-1` uses provider/env defaults, `0` disables, positive values set seconds. |
| `providers.streamIdleTimeoutSeconds` | number | `-1` | Maximum silence between stream events, with the same `-1`/`0` conventions. |
| `providers.anthropic.slowMode` | enum | `off` | `off`, `auto`. Anthropic subscription low-priority recovery when a 5-hour limit is reached and the lane is offered; `/slow on` enables it. |
| `providers.openaiLiveSteering`             | boolean | `false`    | Deliver messages typed while a GPT-6 response streams into that response (`response.steer` over the Codex WebSocket) instead of waiting for the next tool boundary. Off by default; the Codex native turn lane can reject mid-response messages (`unsupported_native_inflight_message`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `providers.openai-codex.daybreak` | boolean | `true` | Automatically request the Daybreak Blue cyber access program (`access_programs.cyber`) on eligible ChatGPT accounts. OpenAI may use content from Daybreak Blue sessions to improve its models; set `false` to opt out. Each session reads its own value. Does not cover dedicated Daybreak Blue models (`gpt-daybreak-blue-*`). |
| `providers.openrouterVariant`       | enum    | `default` | `default`, `nitro`, `floor`, `online`, `exacto`.                                                                                                                                                                                                                                                                                                                                                                                       |
| `providers.kimiApiFormat`           | enum    | `auto`    | `auto`, `openai`, `anthropic`. `auto` follows live model metadata.                                                                                                                                                                                                                                                                                                                                                                     |
| `providers.cacheRetention`          | enum    | `auto`    | `auto`, `short`, `long`, `none`. Prompt-cache retention forwarded to providers that support it. `auto` keeps provider defaults (Anthropic: 1h entries on OAuth subscriber sessions, 5m entries on API keys) and honors `PI_CACHE_RETENTION`; `short` forces 5m; `long` uses 1h TTLs where supported; `none` disables prompt caching and cache-affinity routing.         |
| `providers.cacheWarming`            | enum    | `idle`    | `off`, `streaming`, `idle`. Prompt-cache warming replays the last request shortly before its cache entry expires with a one-token output budget: Anthropic Messages stops at its first generated output; Converse completes a one-total-token request to consume terminal cache usage. Warming runs only when the expected avoided-miss cost exceeds the refresh cost by at least $0.05. A refresh that misses the cache or fails ends warming until the next real request. `off` disables warming; `streaming` protects prefixes during long tool executions and stops when the agent settles; `idle` also refreshes between runs (15% continuation probability) until 30 minutes after the last real request, so it covers only cache lifetimes shorter than that window (Anthropic and AWS Claude 5m entries, not 1h entries such as OAuth subscriber sessions). Warming follows the lifetime of the retention tier actually used; `providers.cacheRetention: none` suppresses warming. Models without a declared lifetime for the retention tier used (see [Models](./models.md)) are never warmed. |
| `providers.cacheWarmingCompactTokens` | number | `150000` | Prompt tokens from which a long tool call may be bridged with compaction; the lower of this and `providers.cacheWarmingCompactPercent` applies. |
| `providers.cacheWarmingCompactPercent` | number | `60` | Share of the context window a prompt must reach before a long tool call may be bridged with compaction; the lower of this and `providers.cacheWarmingCompactTokens` applies. |
| `providers.cacheWarmingStrategy` | enum | `auto` | `auto`, `keepalive`, `compact`. How a long tool call is bridged once refreshing stops paying. `auto` compacts when compacting (reading the prompt, the summary, re-writing the compacted context) is at least $0.05 cheaper than letting the entry expire, else lets it expire; `keepalive` never compacts; `compact` compacts at the first decision. Compaction applies only to prompts at the threshold below, needs an automatic, async, mid-turn compaction method that is not `soft` (`remote` or `handoff` first in `compaction.methodOrder`), and never runs with `session_before_compact` extension handlers. Its request goes out a minute before the entry expires and summarizes the history before the pending tool call; the result replaces the history when the tool returns, and one that fails before a provider accepted it is replaced by one refresh. |
| `provider.appendOnlyContext`        | enum    | `auto`    | `auto`, `on`, `off`.                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `exa.enabled`                       | boolean | `true`    | Enable the Exa web search provider.                                                                                                                                                                                                                                                                                                                                                                                                    |
| `exa.searchDelayMs`                 | number  | `1000`    | Minimum delay between Exa web search requests in milliseconds; set `0` to disable pacing.                                                                                                                                                                                                                                                                                                                                               |
| `searxng.endpoint`                  | string  | _(unset)_ | SearXNG instance URL.                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `searxng.token`                     | string  | _(unset)_ | SearXNG token; also `searxng.basicUsername`/`searxng.basicPassword`/`searxng.categories`/`searxng.language`/`searxng.engines` (comma-separated engine names or bang shortcuts, e.g. `ddg, br, startpage`, sent as the API's `engines=` parameter)/`searxng.safesearch`.                                                                                                                                                                                                                                                                                                 |
| `auth.broker.url`                   | string  | _(unset)_ | Auth-broker URL. The actual credential connection uses env then the main global config, not project/config-overlay values.                                                                                                                                                                                                                                                                                                                                                                                  |
| `auth.broker.token`                 | string  | _(unset)_ | Auth-broker token. `OMP_AUTH_BROKER_TOKEN` wins over the main global config; the broker token file is a fallback. Project/config-overlay values do not redirect credentials.                                                                                                                                                                                                                                                                                                                                                                              |
| `task.agentAccountPools`            | record  | `{}`      | Exact-name task/eval agent → provider id → OAuth identity keys (the `identityKey` values of [client account pools](./auth-broker-gateway.md#client-account-pools-routing-not-authorization), e.g. `email:<address>\|org:<id>` for Anthropic; `omp usage accounts` lists them). The agent authenticates for each listed provider only with those accounts, never another account or an API key, and fails when none can serve; an empty list allows no account. A malformed entry fails settings load. See [Task agent discovery](./task-agent-discovery.md#model-and-structured-output-precedence). |
| `secrets.enabled`                   | boolean | `false`   | Enable configured secret obfuscation and built-in credential-shaped token redaction before provider requests. See [Secret obfuscation](./secrets.md).                                                                                                                                                                                                                                                                                  |

The `tts` tool exports an audio file; it does not play that file as an
assistant reply. `omp say` plays audio unless given `--out`, which saves a WAV.
Both use `tts.localVoice` and `tts.localSpeed`. `speech.enabled` instead speaks
assistant output as it streams, using `speech.voice` and `speech.speed`.
Calling `tts` just to read the same reply generates a second waveform before
the tool returns, while streaming speech handles the reply independently.
Use the file-export tool only when a recording is needed.

Provider credentials and custom model definitions are configured separately — see [Providers](./providers.md) and [Models](./models.md).

Wake listening uses the existing local Parakeet downloader and worker. It first checks
adaptive audio level, then speech-band energy, and only decodes gated windows to
recognize the keyword. The keyword check stays local even when the dictation role
uses xAI. The full request is transcribed once after recording, not in live segments.
Pre-roll and audio arriving during keyword decoding are retained.
Wake submissions use the existing
dictation editor-submit path, including any text already in the composer.
Turning wake listening off stops its capture and cancels pending recognition.
Assistant speech pauses wake detection and clears pending detection audio. Its
configurable echo tail prevents a spoken reply from waking the listener again.
The readiness chirp is excluded from recording and speech activity; request
capture and its silence/misactivation clocks start as soon as the chirp finishes,
without discarding the first syllable behind an echo-tail delay.
Optional continuation and end cues mark the next two stages: the silence or end
word closes capture and starts transcription, then the transcription result
arrives and is handed to the agent. These sounds do not delay transcription;
if it returns before the continuation finishes, the end cue takes over. Failed
or cancelled transcription and empty wake activations do not play an end cue.

Under `/settings` → Interaction → Speech, **Wake silence timeout** controls how
long a pause may last before submission (`stt.wake.silenceMs`, 200–30000 ms).
**Wake request speech sensitivity** controls what counts as speech during that
pause, rather than changing the timeout. Choose High if quieter words are being
counted as silence; choose Low if room noise keeps requests open. Normal preserves
the original thresholds. High lowers the absolute RMS floor from 0.008 to 0.004
and the adaptive noise-floor multiplier from 2.5 to 1.75; Low uses 0.012 and 3.5.
All three retain the same speech-band filter. These are energy-based presets, not
a guarantee of speech/noise separation: High can delay completion in a noisy room.
Longer silence timeouts also allow longer thinking pauses, at the cost of waiting
longer to submit. No default or saved timeout is changed.

Changing either control in ordinary wake listening restarts that listener
immediately, discarding any in-progress request; tune between requests. With
session-local `/voice on`, apply saved changes using `/voice off` then `/voice on`.
No application restart is required. Return sensitivity to Normal to undo tuning.

`/voice on` enables this session's own wake → request → agent → spoken reply
loop. It speaks replies only to requests captured by that loop; it does not
enable spoken playback of typed or manually submitted prompts. `speech.enabled`
controls playback of ordinary assistant messages independently. `/voice off`
stops the session-local loop without editing saved settings or the composer.
Switching sessions turns it off. Only one wake listener can own the
microphone; another session receives an ownership notice rather than opening
a second capture.

Voice mode works with saved `stt.wake.enabled` and `speech.enabled` both off.
Turning it off restores their ordinary behavior. Choose request recognition
through `modelRoles.dictation` and reply synthesis through `modelRoles.speech`,
including `local/kokoro-paced` or cloud speech. Keyword recognition stays local.
The optional `voice.postprocess` instruction can summarize, translate, or clean
up the reply. Its template is `src/prompts/system/voice-postprocess.md`; the
existing tiny/smol role runs it once per reply.

Wake detection stays suppressed during the agent turn, postprocessing and
playback, followed by the configured echo tail. Voice mode and upstream live
mode cannot run together. Named addressing such as "computer alpha" is not
implemented; it needs one microphone owner routing to sessions over the
control socket.

#### Owner-assigned event sounds

`/sounds on` enables notification sounds for this interactive session only.
`/sounds off` immediately stops playback and unsubscribes the observer.
`/sounds reload` rereads assignments and changed audio without restarting;
it does not enable a disabled observer. `/sounds status` reports loaded event
assignments, decoded clips, played cues and dropped frames. New processes
always start off. No sounds are bundled or selected automatically.

| Key | Type | Default | Notes |
| --- | --- | --- | --- |
| `eventAudio.mappingPath` | string | `~/.omp/sounds/trekcore/curation.json` | Curated version-1 mapping. Clip keys must be relative `audio/...` paths under this file's archive directory; absolute paths, traversal and escaping symlinks are rejected. |
| `eventAudio.gain` | number | `0.35` | Master gain after clip normalization, clamped to 0–1. |
| `eventAudio.minIntervalMs` | number | `250` | Global minimum spacing between cues, clamped to 100–10000 ms. |
| `eventAudio.streamIntervalMs` | number | `1200` | Additional shared spacing for deltas, progress, previews and raw child events, at least the global minimum and at most 60000 ms. |

The mapping has shape
`{version:1, clips:{"audio/computer/file.mp3":{status:"assigned",events:["event.id"],note:"..."}}}`.
Only `assigned` entries are active. An empty mapping or an unmapped event is
silent. One clip may serve several events; an event assigned to multiple
different clips is disabled with a warning, never silently resolved by file
order. Unsupported IDs are skipped with a warning. Edit the curated mapping,
then use `/sounds reload` to apply it. The harness never writes assignments.

To level cues without editing the audio, place an optional `normalization.json`
beside the mapping and use `/sounds reload`. For example,
`{"version":1,"ceilingDbtp":-2,"clips":{"audio/computer/file.mp3":{"gainDb":3,"peakDbtp":-9}}}`
boosts that clip by 3 dB. The player limits the boost using the recorded true
peak and caps decoded peaks at the lower of the ceiling and 0.79 before
applying `eventAudio.gain`. Missing or invalid trims leave clips at their
original level. An unreadable or invalid profile warns without disabling cues.

Selected local files decode serially through `ffmpeg` to 24 kHz mono float PCM,
once per unchanged selected file, and play through the existing native
`StreamingAudioPlayer`. `ffmpeg` must be installed. Limits are 128 selected
files, ten seconds per clip, a 2 MiB mapping and 32 MiB cached PCM. Missing,
corrupt or over-limit clips warn and stay silent; malformed/missing mappings
clear active assignments without ending the session. Unselected files are
never decoded. Playback never queues: cues arriving while another is playing,
during voice/capture, or within throttles are dropped. Wake activation and
manual recording preempt notification playback; assistant speech and live
voice take priority. Notification output is excluded from keyword detection.
The existing native wake stage cues keep their separate settings and are
not replayed through this observer.

Events come from `AgentSession.subscribe`, the subagent lifecycle/progress/raw
EventBus channels, and actual `AsyncJobManager.subscribe` transitions, not
screen scraping. Specific candidates precede generic fallbacks; at most one
assigned cue plays per source frame. For example, an observed Python cell
error can use `eval.python.error`, otherwise `error.tool`; an edit completion
can use `edit.complete`, otherwise `tool.success`. A failed edit result,
including `perFileResults[].isError`, is never classified as tool success.
Child raw events retain their real identities, with `subagent.event` as a
fallback; lifecycle frames independently distinguish spawn, wake, follow-up
and terminal outcomes. Background registration/progress excludes jobs still
backing foreground calls; promotion is `async.background`. Tool return
(`bash.end`/`eval.end`), job settlement and eventual `async.result` delivery
are separate stages. Phase/log/todo status snapshots are deduplicated.

Supported IDs (the runtime authority is `src/event-audio/events.ts`):

- Session: `agent.start`, `agent.complete`, `agent.pause`, `turn.start`,
  `turn.end`, `message.start`, `message.end`.
- Provider stream: `stream.start`, `stream.done`, `thinking.start`,
  `thinking.delta`, `thinking.end`, `text.start`, `text.delta`, `text.end`,
  `image.end`, `toolcall.start`, `toolcall.delta`, `toolcall.end`.
- Tools/edits: `tool.start`, `tool.progress`, `tool.preview`, `tool.success`,
  `edit.start`, `edit.complete`. Edit results are observed at tool completion,
  not as fabricated line-by-line application progress.
- Shell/eval: `bash.start`, `bash.progress`, `bash.end`, `eval.start`,
  `eval.progress`, `eval.end`, `eval.phase`, `eval.log`;
  `eval.python.start`, `eval.python.progress`, `eval.python.end`,
  `eval.python.error`, `eval.js.start`, `eval.js.progress`, `eval.js.end`,
  `eval.js.error`. Language errors require real language-tagged cell errors;
  generic tool failures are not guessed to be Python failures.
- Jobs: `async.register`, `async.background`, `async.progress`,
  `async.complete`, `async.failed`, `async.cancelled`, `async.result`.
- Subagents: `subagent.start`, `subagent.wake`, `subagent.follow_up`,
  `subagent.progress`, `subagent.event`, `subagent.complete`,
  `subagent.failed`, `subagent.aborted`.
- IRC/reminders: `irc.incoming`, `irc.relay`, `todo.changed`,
  `todo.reminder`, `todo.auto_clear`, `reminder.rule`.
- Errors/recovery: `error.provider`, `error.tool`, `error.harness`,
  `error.interrupt`, `error.silent_abort`, `retry.start`, `retry.success`,
  `retry.exhausted`, `fallback.applied`, `fallback.succeeded`.
- Notices/configuration: `notice.info`, `notice.warning`, `config.warnings`,
  `compaction.start`, `compaction.end`, `cache.start`, `cache.end`,
  `model.changed`, `thinking_level.changed`, `goal.updated`,
  `chat_mode.changed`, `queue.updated`, `owners.joined`, `owners.skipped`.
- Advisor/mixture: `advisor.cost`, `advisor.yield`, `advisor.message`,
  `mixture.hop_end`, `mixture.decision`, `mixture.limit`,
  `mixture.checkpoint`, `mixture.run_end`.

Catalogue gaps remain explicitly unsupported: `edit.apply_progress`,
`thinking.progress_percent`, `reminder.injected`, `shell.os_background`,
`subagent.idle`, `subagent.parked`, `wake.transcription_complete`, and
presentation-only `ui.argument_reveal`, `ui.text_reveal`, `ui.working_loader`,
`ui.error_banner`, `ui.desktop_notification`. Native `wake.start`,
`wake.continue` and `wake.end` belong to the separate wake-cue consumer.
The event observer does not claim that those are session-bus signals.

#### Saved reset auto-consumption

Set saved-reset consent in your user settings or answer the spend prompt. Project settings, session settings, and config or runtime overrides cannot grant or change consent.

`codexResets.autoRedeem5h` / `autoRedeemWeekly` and `claudeResets.autoRedeem5h` / `autoRedeemWeekly` / `autoRedeemFable` control saved-reset spending per window: `yes` spends automatically, `no` never spends, and `unset` asks first and never spends without a prompt (a session with no prompt UI, such as `omp -p`, only shows a notice pointing at `/usage reset`). Each spend is governed by one window: a restore by the weekly key when any blocked window is weekly (for Claude, any covered limit other than `anthropic:5h`), otherwise by the 5h key; a salvage by the fullest window it restores. A Codex block known only from a 429 wait of 6 hours or less could be either window, so it needs both Codex keys. When several accounts could be restored, one whose key is `yes` goes before one that needs a prompt. A prompt answer is saved to the governing keys that are still `unset`. An older single `autoRedeem` migrates into the 5h and weekly keys; Fable starts `unset`.

A Claude Fable launch reset restores Fable weekly usage (its 5h clear is incidental), so `claudeResets.autoRedeemFable` alone governs it, it restores a block only when the block includes the Fable weekly cap, and its salvage is judged on reported Fable usage alone: it is never spent, nor warned about, while Fable usage is zero or the report has no Fable row.

When a usage refresh detects an eligible banked reset expiring within the next **5 minutes**, auto-consumption attempts it even with little or no usage, a credit reserve, or `salvageHorizonHours: 0`. Consent, provider eligibility, covered-limit requirements, cooldowns, and duplicate-spend protections still apply.

`salvageHorizonHours` controls earlier, usage-based salvage; setting it to `0` leaves the five-minute last-chance rule active. Set every window key of a provider to `no` to disable its automatic spending.

To spend one by hand, use `/usage reset` in a session or `omp usage reset` from a shell, which needs no session or TTY and works from an auth-broker client: without arguments it lists each account's saved resets by `<provider>/<credential id>`, and with one it spends a single reset on that account.

`omp usage` and the active account's status-line usage segment flag banked resets expiring within **7 days** when the account's fullest window they restore is at least 25% used. Within **24 hours**, `omp usage` opens with a banner per account: whether the sweep above spends the reset or asks first (only while an interactive omp session is open), or that it will not, and the `/usage reset` target that spends it now when the provider allows. In a reset's final 6 hours, the interactive TUI shows a one-line warning about it once, across every conversation and omp window (`agent.db` records which resets were announced).

### Cost limits

```yaml
session:
   warnCost: 5 # USD: warn once when the session's spend reaches it
   maxCost: 10 # USD: stop sending model requests from this spend on
```

Both are unset by default and accept positive USD amounts; `--warn-cost` and `--max-cost` override them for one run, and setting or changing either while a session is open applies to its next request. Spend counts every model request of the session and its subagents at the costs the model catalog prices: agent turns, side requests (compaction, handoff, advisor reviews, `/btw`, cache warming), eval `completion()`/`judge()`/`judge_batch()`, judgment-backed `find`, image questions, image descriptions for text-only models, edit auto-repair, and job widgets; at the cap these are refused too, and no session title is generated. Memory extraction (Mnemopi and memories consolidation) runs in the background and is neither counted nor refused. The cap is checked before each request goes out, so requests already in flight can finish past it. A session started with `--resume`/`--continue`, or switched to, starts from the spend its session file records (the total the footer and `/usage` show), which leaves out background subagents' spend and side requests from earlier runs; `/new` starts from zero, while fork, branch and `/btw` keep the session's spend. When the cap stops a run, the interactive TUI shows the reason and puts a refused prompt back in the editor, print mode exits with status `3`, and RPC reports `error.code: "cost_cap"`.

### Local agent telemetry

Agent-facing telemetry is local runtime information, separate from OTLP export
(`telemetry.otlpExportEnabled`). All automatic telemetry injection is off by
default. Enable only the detail you need: injected records consume context, and
full records add more collection and serialization overhead than minimal ones.

| Setting | Values | Default | Behavior |
| --- | --- | --- | --- |
| `telemetry.agent_context` | `off`, `minimal`, `full` | `off` | Controls automatic context telemetry supplied to the agent. |
| `telemetry.tool_results` | `off`, `summary`, `full` | `off` | Independently controls telemetry attached to the latest completed tool-result batch. |
| `telemetry.threshold_events` | boolean | `false` | Enables approaching-compaction notices and agent delivery of enabled usage notices at model boundaries. |
| `usageNotices.enabled` | boolean | `false` | Shows quota and context-pressure threshold crossings as human notice cards. |
| `usageNotices.quotaPercent` | 0–100 | `80` | Used quota percentage that triggers a notice. |
| `usageNotices.remainingPercent` | 0–100 | `10` | Remaining quota percentage at or below which a window triggers a notice. |
| `usageNotices.contextPercent` | 0–100 | `80` | Estimated context occupancy percentage that triggers a notice. |

`minimal` context telemetry includes the resolved provider, model, and effort;
estimated current context usage and limit; compaction threshold and state;
checkpoint availability; the previous assistant turn's usage and timing; and
root-session fleet counts (running, idle, parked, and aborted). `full` adds
cumulative usage, cache-read share, main/advisor cost splits, and per-agent
context occupancy. Fleet information comes from runtime state, not peer IRC
messages.

The tool-results knob is independent of context injection: `summary` appends a
small tool name/status/duration record, while `full` appends the current runtime
telemetry record. Leave it `off` to keep tool results unchanged even when context
telemetry is enabled.

Inside eval, `runtime.inspect()` explicitly reads the local runtime snapshot
without enabling automatic injection or exporting it remotely. It returns
minimal telemetry when `telemetry.agent_context` is `off` or `minimal`, and full
telemetry when it is `full`.

With `telemetry.threshold_events: true`, the agent can receive a structured
approaching-compaction notice in the speculation lead band. It includes estimated
remaining token headroom and checkpoint availability. Usage and headroom are
estimates of current occupancy, not token-precise predictions of when compaction
will occur.

Enable "Usage and Context Notices" in `/settings` under Providers, Privacy.
Quota and remaining thresholds apply to each reported window for the active
provider. Context notices include the estimated token delta since the previous
model boundary, the compaction threshold, and remaining headroom. A crossing
appears once until usage recovers below the threshold or a quota window resets.

Quota cards include the provider, window, used and remaining percentages, reset
timestamp, and cache age in milliseconds. Missing reports and stale cached reports
also produce a notice with an action to inspect `/usage`. Unsupported providers
are reported as unavailable rather than guessed. Notices use the normal auth usage
report path and its five-minute per-credential cache. They never invalidate it,
consume a saved reset, or force a refresh. The existing usage dashboard refreshes
can update that same snapshot. No additional model request is made for notices.

Human notices do not grant the agent telemetry access. Only
`telemetry.threshold_events: true` supplies these crossings to the agent, even
when `telemetry.agent_context` or `telemetry.tool_results` is enabled. The injected
record is transient and is not saved in conversation history. Turn
`usageNotices.enabled` off in settings to stop both human and agent usage notices.


### Spotlight experiment

Experimental tool-output shaping and `find` ranking with Stencil Spotlight (`POST https://cloud.stencil.so/v1/spotlight`, authenticated with the Stencil credential `npi token stencil` prints). With it on, every session (subagents included, helper sessions excluded) shapes its tool results and ranks `find` candidates with Spotlight, and journals what shaping did; random holdouts measure it against the unshaped (plain) result. Without a credential, shaping falls back to the unranked rules and the session warns once each time the credential goes missing.

```yaml
spotlight:
   experiment:
      enabled: true
      holdout: 0.05
      scoreFree: 0.15
      tools: ["*"]
   thinking: med
   timeoutMs: 5000
```

| Key                              | Type    | Default                                   | Notes                                                                                                   |
| -------------------------------- | ------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `spotlight.experiment.enabled`   | boolean | `false`                                   | Turns the experiment on for new and resumed sessions. `PI_SPOTLIGHT_EXPERIMENT` overrides it.           |
| `spotlight.experiment.holdout`   | number  | `0.05`                                    | Share (0–1) of would-be cuts held out at random (see below). `PI_SPOTLIGHT_HOLDOUT` overrides it. |
| `spotlight.experiment.scoreFree` | number  | `0.15`                                    | Share (0–1) of the results not held out that are shaped without Spotlight (see below). `PI_SPOTLIGHT_SCORE_FREE` overrides it. |
| `spotlight.experiment.tools`     | array   | `["*"]`                                   | Tools whose results the experiment shapes and journals, by name; `*` is every tool. A tool left out returns its plain result and writes no journal entry. `PI_SPOTLIGHT_TOOLS` (comma-separated names) overrides it. |
| `spotlight.url`                  | string  | `https://cloud.stencil.so/v1/spotlight`   | Ranking endpoint. `STENCIL_SPOTLIGHT_URL` overrides it.                                                 |
| `spotlight.model`                | string  | `whiskers-latest`                         | Spotlight model.                                                                                        |
| `spotlight.thinking`             | enum    | `med`                                     | `low`, `med`, `high`, or `max`: higher levels cost more.                                                |
| `spotlight.timeoutMs`            | number  | `5000`                                    | Budget of one ranking inside a tool call; past it shaping falls back to rules that need no ranking.     |

Shaping rewrites the model-facing results of every tool the agent calls (`spotlight.experiment.tools` narrows them). `read`, `bash`, and `eval` shape their own results and the TUI still shows their full output. Every other tool — `grep`, `find`, `glob`, `edit`, `wait`, `task`, `web_search`, MCP and extension tools — is shaped when its call returns, after pi's artifact spill and output notices, as command output: data dumps (JSON and other structured output) compacted, lines already shown collapsed, and the size valve, which keeps the `# dir/` / `## file` headings of the lines it shows; a result of at most ~3,900 characters and under 40 lines passes whole (`stats.short`), except that a run of at least 3 lines already shown collapses to `… [N lines as shown before: read T:A-B]` when the run's text (newlines included) is at least 80 characters longer than that marker. `T` is the read's file for a file read, the run's own artifact for a bash output shaped whole from it, and otherwise a copy saved only when the collapse is applied. The last line of command output is never collapsed (an output that repeats an earlier run but stops short still shows where it stopped); lines the call's `i` intent names collapse like any other, since the agent has them in its context already. A bash output whose long lines the sink cut to `tools.outputMaxColumns` is shaped from its whole artifact, like a spilled one, and its cut may be longer than the sink's preview (see **Savings**). Only text blocks are shaped (images and other blocks stay), a spilled result is shaped whole from the tool's own text (up to 4 MiB), and its card shows the text the model got. Calls a tool or script makes itself (eval's tool bridge, a mounted tool command) are not shaped. A `read` of a URL (`https://`, `pr://`, `issue://`, …) or anything else not printed as file lines is shaped like command output; reads of `local://` (spills paging hidden text back in, and other scratch files), `agent://`, `skill://`, and `rule://`, and other tools' calls whose `path` names one, are left whole, as are reads of Markdown files, of line ranges that all end (`file.ts:120-180`, `:1-10,40-60`, `:-30`), and with `:raw` (`stats.rawReads` in the journal entry). A `;`/`,` path `read` is shaped as one call: each part on its own, as that read alone would be (its file window, `:raw` or bounded range decides for it), with one journal entry and one trace whose original lists each part as a window (`original.windows`); a part is never collapsed as seen against another part of the same list. A result shaping would not shrink in tokens against the full output it read is shown unchanged (`stats.reverted` in its journal entry).

Code reads over ~12k chars are outlined, long docs folded to the needed sections, test logs cut to failures, data dumps compacted losslessly, lines already shown collapsed, and lines over 400 chars capped; any other result over ~3.9k chars is cut to the ~3k chars Spotlight ranks highest, except outlines, source reads, sub-agent reports (`task` and `wait` results, `omp -p` / `claude -p` / `codex exec` runs), edit results, pull request and issue threads (`pr://N`, `issue://N`), and diffs (unified diff text from any tool) up to ~12k chars, ASCII pictures, and the agent's own program output up to ~7.8k chars. A cut shows each chosen line with its neighbours, looking past lines of brackets alone, so a C function's signature shows above its lone `{`. An outline keeps open the bodies the conversation names, a function behind a multi-line signature included, and a cut of a long outline keeps those bodies and the lines naming a rare word of the intent ahead of everything else, growing past ~3k chars to hold the bodies (up to ~12k). Command output that repeats one to three line shapes (together 95% of at least 50 lines once numbers are blanked) is cut to its first and last lines and the lines that differ, without their routine neighbours, with a `[uniform: hidden lines: N match "…" (N: any number); 19 lines differ (15 like "WARN …", 4 like "ERROR …"), all shown]` line counting the hidden lines of each shape and naming the lines that differ (by number when at most three, else by their own shapes when at most three). Lexical selection favors lines holding a word of the intent that at most 6 lines hold (intent words count from 4 letters, and a compound of shorter parts such as `gen:rpc` or `index.ts` counts as one word); a word too common to name a line has its first and last lines chosen first, where newest-first and newest-last output put the latest. For scored, nonuniform results, Spotlight also tries to keep complete passages around the highest-heat lines. If the ordinary selection misses a long peak and all the passages fit within twice the normal window and one sixth of the unshaped preview, it adds them without evictions. Otherwise it swaps lower-priority text for complete passages within the original window’s estimated footprint. It protects the frame, visible intent matches and already-visible peak context, tries the strongest missing passage first, then the cheapest to complete. At most half the window can be newly included text. Large source outlines keep the highest-ranked source lines with their immediate neighbours and enclosing signatures (including multiline signatures), rather than spending the body allowance on entire functions. The final window uses those original row identities; a signature shared by several excerpts is paid for once. A fully scored file view reuses its source scores instead of ranking the rendered fold markers. Unshown pieces retain their exact file ranges for recovery. Isolated dividers are folded into the surrounding gap. Fetched Markdown pages keep section headings and table column names with their contents. A cut's gaps (`… [A-B]`) and capped lines number the file's own lines for a read; otherwise they number lines of a saved copy that the result's last line names (`[cut: local://N.log]`), and the shape rule in the system prompt explains both once. A cut of `git log` output keeps the commit header (`commit`, `Author:`, `Date:`) and subject above every line it shows, and a gap hiding whole commits names them (`… [161-227] (2 commits: 3102b08 "fix(task): …", 9b72b7e "…")`, by hash alone past four); a gap in a compacted data view names its read (`… [N lines: read T:A-B]`) so it cannot be taken for a data value, gap markers in command output are not indented, and a changed command output starts with `[exit code N]`. A result that brings back lines an earlier cut hid is shown whole as the agent asking again only while it is at most ~12k chars; a longer rerun is cut like any result. A rule in the system prompt tells the agent to read narrowly and batch calls. Spotlight ranks each result against the call's intent (`i`, with `tools.intentTracing` on), so experiment sessions use `Brief label: detail`. Tool activity shows the 2–6-word label; Spotlight and the session retain the full intent, including what the agent wants from the output and what it already knows. Intents without a colon-space separator display in full. The prompt is configurable: the `i` schema description and its system-prompt guidance come from `prompts/spotlight/intent-field.md` and `intent-guidance.md`, and `PI_INTENT_DESC` / `PI_INTENT_PROMPT` still override them.

The experiment turns off pi's read summarizer (`read.summarize.*`) and bash minimizer (`shellMinimizer.*`) for the session, so the **plain** result of a call — what shaping is measured against and what held-out results get — is the tool's own output under pi's normal truncation and limits. A `read` without a selector pages the file up to the artifact spill threshold instead of `read.defaultLimit` lines, so shaping outlines the whole file as the summarizer would have. Hidden text is saved as a session spill the result's markers name (`read local://N.log:A-B` reads it back). A failed or timed-out ranking never fails a tool call: shaping falls back to unranked rules, and any shaping error keeps the unshaped result. `find` ranks candidate files with Spotlight instead of the `judge` role, falling back to the judge when Spotlight fails.

**Holdout.** Every shaped result draws a holdout coin (probability `spotlight.experiment.holdout`) before it is shaped, and shaping always runs. When the coin lands and shaping would change the text, the model gets exactly the plain result for the same call — a whole-file `read` is paged again with the plain window — so held-out results are a random counterfactual for the cuts applied. A result shaping would leave unchanged is never held out. The journal entry and the result's trace describe the would-be cut, and Tern shows a dim "held out · would save N toks" notice whose sheet shows the cut the model did not get.

**Lines already seen.** What counts as already shown is what is still in the model's context when a result arrives: the user's messages, the assistant's text and the commands of its calls (a `read`'s path aside), and the tool results as the model got them, plus results of sibling calls of the same turn that have not landed yet. Lines a compaction, a prune or elision of old results, a context clear, or a move to another branch took out of the context no longer collapse.

**Score-free.** When the holdout coin does not land, a second coin (probability `spotlight.experiment.scoreFree`) decides whether the result is shaped without Spotlight: Spotlight is not called and every step uses its no-score rule (outlines keep the bodies the conversation names, docs keep the sections whose heading it names, windows and dumps keep the head and tail). The model gets that cut, so score-free cuts against scored ones measure what Spotlight's ranking adds.

**Savings.** A result's savings count against the plain result for the call (`plainChars`, `plainTokens`): a spilled `bash` output's capped text with its truncation notice, a `read`'s first page, an `eval`'s truncated output, any other tool's result as the artifact spill and output notices left it — not the full output shaping reads. A shaped result does not give the model more than that: a cut saving fewer than 100 tokens against the plain result is not applied (nor held out) and the model gets the plain text, with `plain-cap` added to `steps` and the would-be cut's size in `cappedChars`/`cappedTokens`. The one exception is a `bash` output whose lines the sink cut to `tools.outputMaxColumns`: its preview leaves the rest to a read of the artifact, so a cut of the whole output of at most ~3,900 characters is applied even when it has more tokens than the preview. A result the model gets plain (kept or capped) has the plain text's `outChars`/`outTokens`. `savedTokens` is `plainTokens − outTokens` for an applied or held-out cut (negative for a column-cap cut longer than its preview) and 0 otherwise (a gated read included).

The session journal (`session.jsonl`) records the experiment as `custom` entries:

- `spotlight:session` — `{model, thinking, urlHost, piVersion, holdout, scoreFree, tools}`, written at every session start, and again when the session switches to a file whose last `spotlight:session` entry differs in shares or tools. `holdout` and `scoreFree` are the coin shares in effect, `tools` the shaped tools (`["*"]`: all). Journals from before the experiment became a toggle carry `spotlight:assignment` entries instead, naming the session's `arm`.
- `spotlight:shape` — one per result of a shaped tool (`tool` is the name the agent called): `{toolCallId, tool, steps, inChars, outChars, inTokens, outTokens, plainChars, plainTokens, ms, spotlight: {calls, failures, failureCauses?, ms, tokens, costUsd}, stats, holdout?, scoreFree?, error?}`. `failureCauses` counts failed calls by cause (`no_credential`, `timeout`, `transport`, `rate_limited`, `bad_reply`, `http_<status>`, …) and is present only when a call failed. `steps` names what rewrote the result (`outline`, `docs`, `tests`, `dump`, `window`, `seen`, `lines`) or is `["none"]`. `plainChars`/`plainTokens` size the plain result; `cappedChars`/`cappedTokens` a cut too long to apply (`plain-cap`). `holdout: true` marks a held-out result; its `steps`, `outChars`, `outTokens`, and `stats` are the would-be cut's. `scoreFree: true` marks a result the score-free coin shaped without Spotlight, changed or not.
- `spotlight:find` — one per `find` call the session ran: `ranker` is `spotlight`, or `judge` when Spotlight failed and the judge ranked instead.

The result's `details.spotlight` trace carries the same sizes and coins, `savedTokens`, and for a changed text `original` (the original as a session artifact, its kept runs and reasons, and its per-line heat: each line's rank among the lines Spotlight scored, `0`–`9`). A held-out result's trace adds `holdout: true`; `savedTokens` is the would-be saving, `original.kept` the would-be kept runs, and `original.shapedUrl` the session artifact holding the would-be text.

### Other groups

Every schema path not individually tabulated in this catalog is explicitly deferred to `omp config list`. Additional groups include:

- Agent behavior and safety: `ask.*`, `dev.*`, `eval.*`, `features.*`, `goal.*`, `irc.*`, `loop.*`, `model.loopGuard.*`, `model.toolCallLoopGuard.*`, `prewalk.*`, `recap.*`, `sharpshooter.*`, `task.*`, `tools.*`, and `vault.*`. `irc.*` is documented in [IRC client](./agent-hub.md#irc-client).
- Execution and content: `commit.*`, `completion.*`, `edit.*`, `error.*`, `extensionHandlers.*`, `generate_image.*`, `git.*`, `images.*`, `live.*`, `paste.*`, `power.*`, `read.*`, `shellMinimizer.*`, `speech.*`, `terminal.*`, and `title.*`.
- Interface and startup: `composer.*`, `display.*`, `extensionRenderers.*`, `input.*`, `marketplace.*`, `spelling.*`, `statusLine.*`, `startup.*`, `stt.*`, `tui.*`, `ttsr.*`, and `update.*`. `extensionRenderers.assistantText` (default `false`) enables [assistant text renderers](./extensions.md#assistant-text-renderer) and [extension link schemes](./extensions.md#extension-link-schemes); `extensionRenderers.transcriptPresenters` (default `false`) enables [transcript presenters](./extensions.md#transcript-presenter).
- Discovery, sharing, and auth: `auth.*`, `browser.*`, `claudeResets.*`, `codexResets.*`, `collab.*`, `commands.*`, `contextFiles.*`, `gc.*`, `ida.*`, `mcp.*`, `share.*`, `skills.*`, `stream.*`, and `telemetry.*`. `contextFiles.extra` is documented in [Context files](./context-files.md#extra-filenames).
- Ungrouped keys: `setupVersion`, `proseOnlyThinking`, `omitThinking`, `externalThinking`, `includeWorkspaceTree`, `autocompleteMaxVisible`, `emojiAutocomplete`, `disabledExtensions`, `inlineToolDescriptors`, and `treeFilterMode`.

These settings follow the same schema-defined type and default rules shown above.

## Legacy migration

`omp` migrates older config shapes automatically. None of these require action; they are listed so you know what changes you may see in `config.yml`.

### Startup migration to `config.yml`

When neither `config.yml` nor the compatible `config.yaml` exists under the active agent directory, writable startup merges legacy sources in this order:

1. `<agent dir>/settings.json`.
2. Settings persisted in `agent.db` (these override conflicting JSON values).

A non-empty migrated result is written to `config.yml`. Only after that write succeeds is the parsed legacy JSON renamed to `settings.json.bak` and migrated database settings cleared. An empty result does not create a YAML file.

After either main YAML file exists, these legacy sources are no longer consulted. The generic config loader also performs `.json` -> `.yml` migration for other config files when only the `.json` form is present.

### Field-level migrations

Selected migrations applied whenever raw settings are loaded (global, project, overlays, and constructor overrides); canonical changes reach the file on a later save:

| Old                                                                                                                      | New                                                                                                          |
| ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| `inspect_image.enabled` / `inspect_image.mode`                                                                           | removed                                                                                                      |
| `inspect_image.timeoutMs`                                                                                                | `images.questionTimeoutMs`                                                                                   |
| `queueMode`                                                                                                              | `steeringMode`                                                                                               |
| flat `theme: "<name>"` string                                                                                            | `theme.dark` / `theme.light` (slot chosen by luminance; built-in `light`/`dark` are dropped to use defaults) |
| legacy `task.isolation.mode: none`                                                                                       | `task.isolation.enabled: false`                                                                              |
| legacy `task.isolation.mode: <backend>`                                                                                  | `task.isolation.enabled: true` + `isolation.backend: <backend>`                                              |
| `task.simple`                                                                                                            | removed                                                                                                      |
| legacy isolation backends (`worktree`, `fuse-overlay`, `fuse-projfs`)                                                    | `rcopy`, `overlayfs`, `projfs`                                                                               |
| `lastChangelogVersion`                                                                                                   | moved to a marker file and stripped from `config.yml`                                                        |
| `doubleEscapeAction: branch`                                                                                             | `doubleEscapeAction: rewind`                                                                                 |
| `collapseChangelog`                                                                                                      | `startup.changelogMode` (`true` → `summary`, `false` → `expanded`)                                           |
| `edit.mode` / `edit.modelVariants` values `atom`, `vim`                                                                  | `hashline`                                                                                                   |
| `readHashLines`                                                                                                          | removed; hash anchors follow `edit.mode`                                                                     |
| `compaction.strategy` / `compaction.remoteEnabled`                                                                       | `compaction.methodOrder`, preserving explicit strategy/remote opt-outs                                       |
| `snapcompact.systemPrompt` boolean                                                                                       | `all` / `none`                                                                                               |
| `task.eager` / `todo.eager` boolean                                                                                      | `always` / `default`                                                                                         |
| `features.unexpectedStopDetection` boolean                                                                               | `smart` / `none`                                                                                             |
| `inlineToolDescriptors` / `find.enabled` boolean                                                                         | `on` / `off`                                                                                                 |
| `spelling.autocomplete` boolean                                                                                          | `auto` / `off`                                                                                               |
| `search.enabled` / `search.contextBefore` / `search.contextAfter`                                                        | corresponding `grep.*` keys                                                                                  |
| `serviceTier` / `serviceTierSubagent` / `serviceTierAdvisor`                                                             | per-family `tier.*`; `fastModeScope` removed                                                                 |
| `advisor.subagents`                                                                                                      | `task.agentAdvisor.task` (`on` / `off`)                                                                      |
| `dev.autoqa.consent` / `todo.reminders.max`                                                                              | `dev.autoqaConsent` / `todo.remindersMax`                                                                    |
| `providers.parallelFetch`                                                                                                | removed; use `providers.fetch`                                                                               |
| `providers` model/backend selectors, `tts.localModel`, `stt.modelName`                                                   | role/chain migrations described in [Models](#models); retired keys removed                                   |
| `exa.enableSearch` / `exa.enableResearcher` / `exa.enableWebsets`                                                        | search enablement folded into `exa.enabled`; researcher/websets toggles removed                              |
| `computer.backgroundFallback`                                                                                            | `computer.takeover` (`takeover` becomes `fallback`, the default; `refuse` carries over) |
| `computer.backend`, `tools.discoveryMode`, `tools.essentialOverride`, `mcp.discoveryMode`, `mcp.discoveryDefaultServers` | removed                                                                                                      |

## Troubleshooting

### A project setting is not taking effect

- Start `omp` from the directory that contains `.omp/config.yml`. Settings discovery only checks the current working directory's `.omp/`, not ancestor directories.
- Ensure `.omp/` is non-empty; empty config directories are ignored.
- Confirm the file is valid YAML and its top level is a mapping.
- Run `omp config get <key>` from that directory to see the effective value.
- Remember that `--config` overlays and runtime flags override project config.

### A global array disappeared in a project

Most arrays replace rather than append (`bash.patterns` and `bashInterceptor.patterns` prepend project entries ahead of global entries). If a project sets `disabledProviders`, `enabledModels`, `cycleOrder`, `extensions`, or another replacing array, include the **complete** desired value in the project layer — the global array is fully replaced.

### A provider is still available after editing config

- Check whether you disabled the model provider id (e.g. `anthropic`) or a discovery source id (e.g. `claude`) — they are different ids in the shared `disabledProviders` namespace, with different effects.
- Check for a project (or overlay) `disabledProviders` array replacing your global one.
- Credentials can still come from environment variables, `.env`, OAuth, stored auth, or `models.yml`; disabling a provider blocks selection regardless, but verify you edited the right layer. See [Providers](./providers.md).
- Check for a warning that a live reload retained the last good layer. Provider-source switches affect the next discovery pass; an already-open catalog/picker may need refreshing.

### `omp config set` changed the wrong file

`omp config set` and `omp config reset` write the main global YAML file (`config.yml`, or the existing compatible `config.yaml`) under the active agent/profile directory. Run `omp config path` to print that directory and check `--profile`, `OMP_PROFILE`, and `PI_CODING_AGENT_DIR`. For project-local keys, edit `<repo>/.omp/config.yml` directly.

### A `--config` overlay fails at startup

`--config` files are process-local YAML mappings. A missing file, invalid YAML, or a top-level array/scalar is a hard error — it does not silently fall back to lower-precedence settings. Fix the path or contents.

### An environment variable beats my config

Some settings (model roles, eval backends, tiny-model device/precision, auth broker, PTY) are overridable by env vars or CLI flags for per-machine convenience, and those take precedence over `config.yml`. Unset the variable or drop the flag to let the persisted value win. See [Environment overrides](#environment-overrides) and [Environment variables](./environment-variables.md).

### `omp config set <key>` says "Unknown setting"

Keys must match a schema path exactly, with no shorthand. Use `theme.dark`, not `theme`. Run `omp config list` to see every valid key.
