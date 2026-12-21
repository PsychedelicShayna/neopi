# NeoPi

A source-built coding harness for long-running, multi-agent work where the operator keeps control.

[NeoCode](https://github.com/PsychedelicShayna/neocode) is NeoPi's graphical frontend. [NeoDeck](https://github.com/PsychedelicShayna/neodeck) is its orchestration and integration frontend for cards, routines, inbox, and messaging. NeoPi itself is the terminal harness and the engine both use.

## Lineage

NeoPi is a fork of [Oh My Pi](https://github.com/can1357/oh-my-pi) by Can Bölük, itself a fork of [Pi](https://github.com/badlogic/pi-mono) by Mario Zechner. The project is MIT-licensed; see the upstream [README](https://github.com/can1357/oh-my-pi/blob/main/README.md) for the full inherited feature tour.

## Why this fork exists

NeoPi develops around an operator-driven backlog. The links below are plans and open problems, not claims that every item has shipped.

- **Advisor and watchdog crews.** Make independent reviewers configurable, reloadable, and visible without flattening their roles into the main agent ([#3](https://github.com/PsychedelicShayna/neopi/issues/3), [#5](https://github.com/PsychedelicShayna/neopi/issues/5), [#42](https://github.com/PsychedelicShayna/neopi/issues/42), [#59](https://github.com/PsychedelicShayna/neopi/issues/59)).
- **Parallel-agent lifecycle and IRC.** Treat workers, advisors, operator messages, steering, and completion as first-class lifecycle concepts rather than detached jobs ([#1](https://github.com/PsychedelicShayna/neopi/issues/1), [#11](https://github.com/PsychedelicShayna/neopi/issues/11), [#12](https://github.com/PsychedelicShayna/neopi/issues/12), [#13](https://github.com/PsychedelicShayna/neopi/issues/13), [#31](https://github.com/PsychedelicShayna/neopi/issues/31), [#42–#45](https://github.com/PsychedelicShayna/neopi/issues/42)). Use [`irc`](docs/tools/irc.md) for peer DMs and named groups ([#443](https://github.com/PsychedelicShayna/neopi/issues/443)).
- **Live voice.** Keep spoken interaction honest about ownership, delegation, transcript placement, and turn boundaries ([#22](https://github.com/PsychedelicShayna/neopi/issues/22), [#38](https://github.com/PsychedelicShayna/neopi/issues/38), [#39](https://github.com/PsychedelicShayna/neopi/issues/39), [#40](https://github.com/PsychedelicShayna/neopi/issues/40), [#41](https://github.com/PsychedelicShayna/neopi/issues/41)).
- **Model routing, roles, and fallbacks.** Make model behavior, per-role settings, loadouts, and fallback chains explicit and editable ([#8](https://github.com/PsychedelicShayna/neopi/issues/8), [#23](https://github.com/PsychedelicShayna/neopi/issues/23), [#30](https://github.com/PsychedelicShayna/neopi/issues/30), [#52–#58](https://github.com/PsychedelicShayna/neopi/issues/52), [#70](https://github.com/PsychedelicShayna/neopi/issues/70)).
- **Context control plane.** Give the operator inspectable control over assignment boundaries, compaction, telemetry, capabilities, prompts, and work contracts ([#6–#10](https://github.com/PsychedelicShayna/neopi/issues/6), [#14–#21](https://github.com/PsychedelicShayna/neopi/issues/14), [#24–#29](https://github.com/PsychedelicShayna/neopi/issues/24)).
- **Portable flash and RAM operation.** Build a bootable, encrypted harness and make its intended portable workflow run safely from RAM ([#47](https://github.com/PsychedelicShayna/neopi/issues/47), [#49](https://github.com/PsychedelicShayna/neopi/issues/49), [#69](https://github.com/PsychedelicShayna/neopi/issues/69)).
- **Native Chronicler memory.** Capture durable session facts now and grow toward hierarchical temporal recall and named launch context ([#46](https://github.com/PsychedelicShayna/neopi/issues/46), [#65](https://github.com/PsychedelicShayna/neopi/issues/65)).
- **Personas, REPL, loadouts, and chat.** Keep prompt identity, runtime model configuration, evaluation kernels, live personas, and explicit conversational modes available to the operator ([#2](https://github.com/PsychedelicShayna/neopi/issues/2), [#54](https://github.com/PsychedelicShayna/neopi/issues/54), [#68](https://github.com/PsychedelicShayna/neopi/issues/68)).
- **TUI glyphs and navigation.** Restore intentional terminal glyphs, support keyboard-driven lists and external editing, and bound browser screenshot size ([#32](https://github.com/PsychedelicShayna/neopi/issues/32), [#33](https://github.com/PsychedelicShayna/neopi/issues/33), [#34](https://github.com/PsychedelicShayna/neopi/issues/34), [#35](https://github.com/PsychedelicShayna/neopi/issues/35), [#36](https://github.com/PsychedelicShayna/neopi/issues/36), [#37](https://github.com/PsychedelicShayna/neopi/issues/37), [#51](https://github.com/PsychedelicShayna/neopi/issues/51)).
- **NeoPi identity and ecosystem.** Give the fork an independent release path while exploring compatible frontends and neighboring harness projects ([#66](https://github.com/PsychedelicShayna/neopi/issues/66), [#69](https://github.com/PsychedelicShayna/neopi/issues/69)).

## What the fork adds

Everything below is in `nightly` today and absent from upstream Oh My Pi. Upstream's own features are in its [README](https://github.com/can1357/oh-my-pi/blob/main/README.md).

### Agents that talk to each other

- **IRC.** Agents message each other directly, broadcast, and form named groups with the [`irc`](docs/tools/irc.md) tool. You can join in too: **Alt+I** opens the IRC client, **Alt+Shift+I** jumps to the newest traffic, **Alt+R** quick-replies, and `/irc` messages peers or manages groups as you.
- **Agent Hub.** **Alt+A** (or `/hub`) shows every running agent live and opens any agent's transcript. `/monitor` opens a tmux session with one pane per subagent and advisor.
- **Advisors.** Independent reviewer agents ride alongside the main agent, with per-advisor system prompts, severity-aware delivery, and role-based assignment that carries into spawned subagents.
- **Mixture of Agents.** `/moa` configures, selects and inspects mixture models: several models answering together as one.
- **Spawning.** `/spawn` launches an agent from its definition or edits its launch settings.

### Models, roles and prompts

- `/roles` sets which model plays each role. `/loadout` swaps whole bundles of roles, fallback chains and task-agent models at once.
- `/persona` and `/personality` edit and switch system-prompt personas.
- `/chat`, `/raw` and `/erp` switch the system prompt to conversation-first, none, or roleplay.
- `/chain` runs a prompt through ordered model steps before it is sent.
- `/notice` sends an operator-authored system notice into the session. `/defer` submits composer input after a delay.

### Voice

- Live voice mode: **Ctrl+L** or `/live`. Mute with **Alt+Shift+M**; **Ctrl+Alt+L** cycles where Enter sends text (primary agent, voice agent, or both). `/live configure` edits live voice personas.
- **Ctrl+Alt+Space** toggles your configured dictation. `/voice` toggles local voice for the session only. `/sounds` controls event sounds.

### Memory

- **Chronicler** captures durable facts from your sessions as you work. `/chron` pauses, blinds or indexes capture and recalls past sessions; `npi chronicle` does the same from the shell.

### REPL

- `/repl` points the composer at a JavaScript, Python or Bash kernel instead of the agent; **Alt+Shift+R** toggles back. `/kernel` shows, resets or interrupts kernels.

### NeoProxy and auth

- **NeoProxy** is a self-hosted proxy that holds provider accounts and routes inference. `npi login neoproxy --url …` connects with an administrator-assigned key; `/neoproxy` shows or changes the server and keys. See [Connect to NeoProxy](#connect-to-neoproxy).
- **NeoPi proxy** runs the built-in auth gateway with scoped keys, dollar budgets and an owner admin page. Use `npi proxy` or `/proxy`; see [Run the NeoPi proxy](#run-the-neopi-proxy).

### Interface

- **Side panel:** **Alt+T** opens it or moves focus between it and the transcript; **Alt+Shift+↑/↓** scrolls it.
- **Navigation:** **Ctrl+O** goes back to the previous menu; **Escape** leaves the current view; **Ctrl+D** in the main composer opens the agent menu.
- **Transcript copy mode:** **Ctrl+\\** then **Ctrl+N** from the composer's Vim Normal mode.
- **Alt+S** opens Settings without touching your draft; **Alt+X** cancels a pending ask dialog.
- `/statusline` arranges status-line widgets. Use `/language` in English or `/idioma` in Spanish to switch the interface language; either spelling finds the current one in autocomplete.

### Configuration

- Settings accept a **TOML** file beside the YAML: put `config.toml` in `~/.omp/agent/` or a project's `.omp/`, and its keys overlay `config.yml`. Keep only one TOML file per directory (`settings.toml` is the older name). Wider TOML support is in progress.

### Elsewhere in the repository

- **[NeoDeck](deck/README.md)**, the web interface for cards, routines, inbox and messaging, lives in `deck/` with its own workspace. It hasn't been adapted to recent NeoPi changes yet.
- **Portable build:** a bootable, encrypted flash build that runs from RAM.
- **Release channels:** `npi update stable`, `npi update nightly` and `npi update rollback` (see [Updating](#updating)).

For the history of committed fork work and its boundaries, see [docs/neopi-fork.md](docs/neopi-fork.md).

## Using inherited tools

Core tools live in the same namespace as `read` and `bash`. Pin the active set with `--tools read,edit,bash,…`; rarely used discoverable tools mount as bash commands when `tools.commands` is enabled — run `<tool> <args>` with the bash tool, and `<tool> --help` for schema-derived usage instead of schemas shipped on every request.

`ast_edit` returns a _(proposed)_ card with the replacement count. The change is staged. The agent runs `resolve "<reason>"`; the TUI turns it into an **Accept** card and the disk move happens — atomic, all or nothing.

## Install from source

Use a dedicated `npi` path. Never install this fork over another harness binary.

```sh
git clone https://github.com/PsychedelicShayna/neopi.git
cd neopi

# Review the source and bun.lock first. Audit any newly proposed dependency.
bun install --frozen-lockfile
./build.sh     # rebuilds the native addon only when stale, then packages/coding-agent/dist/npi
./install.sh   # atomic install to ~/.local/bin/npi (NPI_DEST overrides), smoke test
```

Linux builds reuse verified native addons across worktrees on the same host.
`NPI_NATIVE_CACHE` selects the shared cache directory, defaulting to
`/mnt/alias/m2/agents/native-cache`. Set `NPI_NATIVE_CACHE=off` to use only the
checkout's addon and the normal rebuild path. `NPI_FORCE_NATIVE=1` bypasses
both local freshness and cache restoration, then stores the new addon.
An unavailable cache falls back to the normal build.

The key hashes native source and build-driver bytes, compiler settings including
`OMP_NATIVE_FEATURES`, and the host/toolchain fingerprint. It includes `RUSTC`,
`RUSTC_WRAPPER`, `RUSTC_WORKSPACE_WRAPPER`, `CARGO_PROFILE_*` and `CARGO_BUILD_*`
overrides. Compiler fingerprinting uses `RUSTC`, then `CARGO_BUILD_RUSTC`, then
`rustc` on PATH. `RUSTDOCFLAGS` is excluded because this build does not run rustdoc.
Cache hits verify SHA-256 and the native release version before writing a
checkout-local stamp.
The cache keeps eight recently stored addons, skipping entries in use.
`ledger.jsonl` records each native build phase as `hit`, `miss`, or `store`,
with its key, duration in seconds, exit code, and whether it published an addon.
Failed native builds are recorded too. A current local addon can seed an empty
cache without compiling Rust.

`build.sh` and `install.sh` support Linux. On macOS, run the same steps by hand:

```sh
CARGO_BUILD_JOBS=6 bun --cwd=packages/natives run build   # first, and after every version bump
OMP_BUILD_BYTECODE=0 bun --cwd=packages/coding-agent run build
mkdir -p ~/.local/bin
cp packages/coding-agent/dist/npi ~/.local/bin/npi        # a dedicated npi path
~/.local/bin/npi --version && ~/.local/bin/npi --smoke-test
```

This repository does not prescribe a remote installer or a global package-manager install. The existing package scope and protocol identifiers remain `@oh-my-pi/*`; configuration remains under `~/.omp` unless `PI_CONFIG_DIR` or the documented profile settings select another location.

## Run the NeoPi proxy

NeoPi's built-in proxy serves inference using the profile's configured
[auth broker](docs/auth-broker-gateway.md#auth-broker). Keep the broker private to the proxy host.
Use different profiles and brokers for personal and shared deployments; each
profile has its own owner token, scoped keys, spend/drain state, and runtime
record. Configure each broker's credentials on its own host. The proxy and
NeoProxy can run side by side. See the [operator cutover guide](docs/auth-broker-gateway.md#operate-two-proxies-and-cut-over)
for separate credential stores, tailnet verification, a live pilot, and rollback.
On a host with any public ingress, run the [listener preflight](docs/auth-broker-gateway.md#live-acceptance-checklist)
before starting either the broker or the gateway.

```sh
npi --profile office proxy start                 # 127.0.0.1:4000 by default
npi --profile office proxy status --json         # profile, listener, broker readiness, catalog size
npi --profile office proxy admin                 # local /admin URL, no secret embedded
npi --profile office proxy key create ci --models='anthropic/*' --cap-usd=10
npi --profile office proxy stop
```

`start` waits for readiness and leaves the service running after the shell or
TUI exits. Output goes to `auth-gateway.log` in the profile root. For a service
supervisor, use `start --foreground`; `SIGINT`, `SIGTERM`, and `proxy stop`
close active streams and flush state. Detached start does not restart on crash
or reboot. `status` exits nonzero if the listener is down or its broker cannot
authenticate. Use `--bind=127.0.0.1:4001` for a different local port. A profile
allows one listener; `npi auth-gateway serve` runs the same service in the
foreground, and its existing token, pairing and offline key commands still
work. If a legacy foreground service cannot publish its runtime record, it
keeps serving but must be stopped through that process, not `npi proxy stop`.
Pair with `npi auth-gateway link --bind=HOST:PORT` in that case. Without
`--bind`, pairing uses the runtime record if readable or probes the default
listener address. Pairing only emits a link if the live gateway's health
response identifies it as a NeoPi gateway accepting an owner bearer token.
Listeners running with `--no-auth`, and older listeners that don't advertise
their identity and auth mode, won't produce a link.
`auth-gateway.runtime.json` is a sensitive, owner-only file: it contains
the local lifecycle credential. Do not share it or make it group-readable.

In the TUI, use `/proxy start`, `/proxy status` (or `/proxy`), `/proxy admin`,
`/proxy key …`, and `/proxy stop` in the active profile. Key actions use the
running proxy's owner API, so changes take effect immediately. A new key has
no model grants unless you give it `--models` or explicitly use `--all-models`.
`key set` with any spend limit replaces the whole cap; specify any other limits
and the period you want to retain. `key revoke` removes the key. Create and
rotate (`key set NAME --rotate`) return the new token once: shell stdout or a
TUI clipboard transfer. Give callers only scoped keys. The owner token file,
`auth-gateway.token` in the profile root, is for the administrator and goes into
the admin page's token field, never the URL.

### Publish to your tailnet only

On an enrolled host, enable MagicDNS and HTTPS for
[Tailscale Serve](https://tailscale.com/docs/reference/tailscale-cli/serve).
In the tailnet's ACLs or grants, allow the intended identities to reach this
host on TCP 443. Keep the proxy bound to `127.0.0.1` and bearer auth enabled.
Publish **only** its inference HTTP port (not the broker, nor the local control
listener):

```sh
tailscale serve --bg http://127.0.0.1:4000
tailscale serve status
```

Recheck both backend ports after publishing: the gateway is reachable only
via your private Serve mapping, and the broker is not mapped at all.

Share the reported `https://…ts.net` origin and the recipient's scoped NeoPi
key separately. Tailscale restricts who can reach the listener; NeoPi's bearer
still controls access to `/v1/*` and `/admin/api/*`. Use **Serve, not Funnel**;
do not bind to `0.0.0.0`, forward the gateway port on your router, or use the
legacy gateway's `--no-auth` when publishing. Before inviting users, check
that an approved tailnet client with a scoped key can GET `/v1/models`, the
same client without a key gets 401, and an unauthorized tailnet or non-tailnet
client cannot connect. To unpublish, run `tailscale serve --https=443 off`.

## Connect to the NeoPi gateway

Use an inference key assigned by your administrator:

```sh
npi login proxy --url https://gateway.example.com
```

The same certificate confirmation and hidden key prompt described below for
NeoProxy apply. The key is bound to the exact origin, including its port.
You can keep both connections in one profile; `proxy` and `neoproxy` store
their endpoints, keys, and trust separately.
There is one active native `proxy` origin per profile. To use both a personal
and an office gateway, log in to each from a different profile.

Select a granted chat model with `/model proxy/<provider>/<model>`, for
example `proxy/anthropic/claude-opus-5-5`. The qualified name disambiguates
models with the same slug on different providers. NeoPi uses the gateway's
reasoning controls, modalities, limits, and price card, and sends requests
over its native protocol without using local upstream credentials. Refresh
the grant list with `npi models refresh proxy`. An explicit CLI selector
`--model proxy/<provider>/<model>` reports a missing grant rather than
falling back to another provider with the same model ID.

For direct gateway API callers, the `id` in `GET /v1/models` is the exact
request selector. Bare model IDs choose the highest-priority eligible
provider; a denied qualified ID never falls back to another provider.
The gateway can accept an unlisted qualified ID when a grant permits it,
but inferred metadata for that ID is not published in the catalog.

## Connect to NeoProxy

NeoProxy keeps provider accounts and routing on the proxy. Connect NeoPi with
the server URL and an existing inference API key assigned by your administrator:

```sh
npi login neoproxy --url https://proxy.example.com
```

On HTTPS connections, NeoPi first inspects the TLS certificate without sending
HTTP requests or credentials. It shows the requested hostname, canonical origin,
server certificate SHA-256 fingerprint, and CA SHA-256 fingerprint. Compare both
fingerprints with your administrator over a trusted channel, then explicitly
confirm trust. Only then does NeoPi ask for the administrator-assigned inference
key in a hidden prompt and validate it with authenticated `GET /v1/models`.
It does not sign in to the dashboard, create keys, or ask you to log in to an
upstream provider plan. Your administrator controls model grants and routing.

The confirmed CA and fingerprint are saved **beside this provider's key in the
normal credential store**, even when the inspection connection was already
trusted through a public, system, or pre-existing extra CA. They never go into
`models.yml`, the process environment, or the system/global certificate store.
Reopening the profile reuses that explicit credential-local pin for discovery
and inference; `NODE_EXTRA_CA_CERTS` is not needed. Trust is bound to the exact
HTTPS origin, including its port. Authenticated requests verify the hostname,
certificate validity, and confirmed CA, and refuse redirects. A changed origin
or CA requires a new explicit connection; a failed pin never falls back to
ambient trust or insecure TLS.

An untrusted private-CA server must serve its **complete certificate chain,
including the private root CA**. A leaf-only or incomplete private chain cannot
supply a CA for confirmation. Public/already-trusted servers need not send a
redundant root when the runtime's verified chain or CA store supplies it.
NeoPi never treats a server leaf as a CA or fetches trust from a speculative
management endpoint.

Only nonsecret endpoint/discovery settings are saved in provider configuration.
An existing `/v1` suffix is normalized; meaningful reverse-proxy prefixes such
as `/team/neo` are preserved. No hand-written `models.yml` or copied upstream
credentials are needed. `/login` → **NeoProxy** (or `/login neoproxy`) uses the
same flow inside a session. Without `--url`, the server URL is requested first.
A graphical/control host must explicitly support both native trust confirmation
and hidden secret input; advertising those capabilities is not user consent.
There is no command-line key flag, so keys do not enter shell history or process
arguments. `http://127.0.0.1:PORT` (also `localhost` and `[::1]`) is supported for
local use only; that cleartext loopback exception has no TLS certificate or
fingerprint confirmation and must not be presented as TLS-verified.

Granted models appear under the NeoProxy provider. For a server model named
`neoproxy/office-cheap`, the complete NeoPi selector is `neoproxy/office-cheap`:
the provider supplies the one `neoproxy/` prefix, and requests still send the
server-issued ID unchanged. Select it with `/model`, or use
`/roles` to assign it to an existing model role. A missing grant is an empty
catalogue, not a fallback to a direct provider account.

Before durable credential persistence begins, refusing trust, cancelling
validation, an invalid key, or an invalid catalogue leaves existing credentials,
trust, and endpoint configuration unchanged. A valid empty catalogue can still
connect; ask your administrator to assign models to the key.

Commit stores the validated, origin-bound credential first, then activates
nonsecret endpoint settings. Once durable persistence starts, activation
finishes even if cancellation arrives. A credential-store failure cannot publish
the new endpoint with an old key. If the later settings write fails or conflicts
with a concurrent edit, login reports that the validated credential was stored
but the settings save did not complete. The new key cannot be sent to a
different previous origin, including for cleartext loopback. Check the endpoint
settings and reconnect after fixing the write conflict or storage problem.

Successful explicit reconnect replaces this profile's active NeoProxy
connection. Prior API-key rows are soft-disabled, not physically deleted;
revalidating the same key reuses its stored row identity. No server-issued key
is revoked.

Use `/logout` → **NeoProxy** to deactivate the locally stored inference key and its private-CA trust. This does
not revoke the key at the server; ask your NeoProxy administrator to revoke or
replace an assigned key when needed.


## GitHub releases

The **CI** workflow publishes a stable release on pushes to `neopi`. Pushes to
`nightly` run checks without publishing. Publishing waits for the binary builds
and their platform smoke checks, not the unrelated CI validation jobs.

To publish manually, open **Actions → CI → Run workflow**. Under **Use workflow
from**, choose `nightly` for a prerelease or `neopi` for a stable release. The
selected branch determines the source commit. For example:

```sh
gh workflow run ci.yml --repo PsychedelicShayna/neopi --ref nightly
```

Tags derive from `packages/coding-agent/package.json`: stable builds use
`v<version>+build.<run-id>.<attempt>` and nightlies use
`v<version>-nightly.<short-sha>.<run-id>.<attempt>`. Repeated builds get new tags;
existing releases and tags are never overwritten or deleted. Release assets
include all platform binaries, the browser relay extension, legal notices and
`SHA256SUMS.txt`. The fork publishes only to GitHub; the inherited npm,
build.stencil.so and upstream Homebrew publishing jobs have been removed.

After promotion to `neopi`, check that its push publishes a stable release marked
**Latest**. A manual run on `nightly` publishes a prerelease without replacing
that stable release. A local `./build.sh` does not publish a release or change
your installed binary automatically.

### CI checks and platform coverage

PRs run Linux checks and reuse cached Linux native addons. Docs-only changes
(`*.md` or `docs/**`) skip NeoPi checks on PRs and `nightly` pushes. Rust
validation, license checks, and the Bazel lockfile check run when Rust, Bazel,
or the CI workflow changes, and always on `neopi` pushes and manual runs.
Deck has a separate Linux workflow for changes under `deck/` or to its
workflow, and can also run manually.

Every release run builds the remaining native targets and cross-compiles eight
release binaries on Linux:
Linux glibc and musl on x64 and ARM64, macOS on Intel and Apple Silicon, and
Windows on x64 and ARM64.

Every release binary then runs `--version` and `--smoke-test` on its target
platform. macOS uses macOS runners and verifies the code signature; Windows
uses Windows runners; musl uses Alpine containers. These are startup and worker
smoke checks, not the full TypeScript test suite on every OS.

The three boxes in `.github/PULL_REQUEST_TEMPLATE.md` are the author's manual
verification notes, not CI jobs or required status checks. Leave an unchecked
box with a reason when that check was not run. Keep useful validation red until
its underlying failure is repaired; an obsolete publisher is different from a
failing regression test.

## Updating

`npi update` shows the installed release, selected channel and any rollback hold.
`npi update --check` checks **PsychedelicShayna/neopi** GitHub releases without
replacing the binary. NeoPi never downloads upstream omp binaries or runs their
installers.

- `npi update stable` / `npi update nightly` synchronizes immediately to the
  latest published release / prerelease, persists that channel and releases a
  rollback hold. An explicit sync may downgrade the installed build.
- `npi update rollback [N]` steps back N releases (default 1) in the installed
  build's channel. The cursor is cumulative: `rollback 2` twice steps back four
  releases. Rollback pauses automatic replacement for this executable across
  all profiles until an explicit sync or channel change.
- Settings → Startup & Updates exposes the existing `update.channel` and
  `update.auto` keys. Automatic updates default to **Notify**; **Auto** installs
  on a later interactive launch, at most once per 24 hours unless the channel changes.
  Running sessions keep their loaded version. Project/session overrides cannot
  silently replace a machine-wide executable.
- Every install selects the exact platform asset, verifies its release's
  `SHA256SUMS.txt`, smoke-checks the staged executable and retains `npi.previous`.
- Before migrating definitions, finish any running updates and run `npi update`
  in each installation with an interrupted update. Keep the recovery files.
  **Do not update from old builds or run old recovery helpers after migration.**
  NeoPi cannot detect every installation or stop an old updater started after
  its [pre-migration check](docs/neopi-fork.md).
- POSIX replacement is atomic. Windows uses **recoverable replacement**:
  checksum-verified `npi.exe.new`, running image renamed to `npi.exe.old`, then
  the new image published, with immediate restoration if publication fails.
  A separate `npi.exe.recover.ps1` reads the journal and can recover even when
  `npi.exe` is missing. Run it with
  `powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\npi.exe.recover.ps1`.
  Never manually rename `npi.exe.old` into place: it may not read the current
  definition layout. Keep the recovery files if the helper refuses the swap.
  Real Windows loader/filesystem verification remains **unverified** pending
  the prerelease Windows check; injected-failure checks are not that proof.
- The recovery updater starts at **18.18.8**, first source commit
  `d2774cb85c99459da0cf4d33a5fc9ccc40e9ea88`. Older releases, and same-version
  builds that cannot be verified to include that commit, require an interactive
  `INSTALL LEGACY` acknowledgement; automatic updates never install them.
  Their recovery commands may be absent. Retain `npi.previous` or reinstall
  manually to recover.
- Recovery commands dispatch before the ordinary CLI, native startup, settings
  migrations, extensions and TUI. If the raw settings YAML is unreadable, binary
  recovery can still proceed without overwriting that file; it reports that
  the channel could not be persisted.

The preserved fork-aware source workflow is now **`npi update source`**.
Maintainers integrating upstream source must use the origin-based topic checkout
and PR procedure in [docs/agents/upstream-sync.md](docs/agents/upstream-sync.md);
the remote default branch is the source of truth. `npi update --plugins`
continues to update plugins independently. Manual platform downloads remain at
[our GitHub releases](https://github.com/PsychedelicShayna/neopi/releases).

## Capture an idea

`npi idea "describe the change"` starts an interactive issue funnel. It reads the tracker conventions, checks for duplicates, asks for missing boundaries and acceptance, and shows the proposed issue for approval before publishing to `PsychedelicShayna/neopi`. To shorten the command in a POSIX shell, optionally add `alias ni='npi idea'` to your shell configuration, then run `ni "describe the change"`.

## Working on NeoPi

The [TUI library](packages/tui) renders one reactive component tree as terminal rows or native TSP elements.

- Read [AGENTS.md](AGENTS.md) before changing code or installing a build.
- Read [docs/neopi-fork.md](docs/neopi-fork.md) before changing fork-specific behavior.
- Track work in [GitHub Issues](https://github.com/PsychedelicShayna/neopi/issues).
- Follow [issue-tracker mechanics](docs/agents/issue-tracker.md) and [label meanings](docs/agents/issue-labels.md) when publishing or triaging issues.

## License

NeoPi is licensed under the [MIT License](LICENSE).

Third-party and vendored code remains under its respective license. Each shipped component carries its own `THIRD-PARTY-NOTICES.txt`: the CLI (`packages/coding-agent`), the native addon (`packages/natives`), and robomp (`python/robomp`). `npi --license` prints the CLI and addon notices.

Copyright notices carried by this repository:

- Copyright © 2025 Mario Zechner
- Copyright © 2025–2026 Can Bölük
- Copyright © 2026 Stencil Labs, Inc.
- Copyright © 2026 PsychedelicShayna
