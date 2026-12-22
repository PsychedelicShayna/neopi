# Auth Broker and Auth Gateway

The auth broker centralizes credential storage and OAuth refreshes. The auth gateway lets clients make provider requests without receiving provider credentials. Direct broker clients are trusted: snapshots expose OAuth access tokens and stored API keys, but never the real OAuth refresh token.

- **`omp auth-broker serve`** holds the canonical SQLite credential vault, performs OAuth refreshes, and exposes snapshot, credential, block, usage, and health APIs under `/v1`.
- **`omp auth-gateway serve`** is a forward-proxy. It accepts OpenAI Chat Completions, Anthropic Messages, OpenAI Responses, pi-native stream, TypeSafe System One judgment, and OpenAI/OpenRouter-style image, speech, transcription, embedding, rerank, and video requests, plus Stencil Spotlight ranking, resolves the broker-backed credential, and dispatches through `pi-ai` provider logic. Clients (containerised omp, llm-git, the macOS usage widget, …) never see the access token.
- **`omp auth-gateway stdio`** serves the same routes to its parent process as JSON lines on stdin/stdout, on the CLI's own credentials and model roles; see [stdio](#stdio).

Transport security between operator, broker, and gateway is delegated to the operator (Tailscale / Wireguard / reverse proxy + TLS). Every endpoint except `/v1/healthz` (broker) and `/healthz` (gateway) requires a bearer token by default. The gateway also answers CORS `OPTIONS` preflights without authentication; `--no-auth` disables inbound gateway authentication for ordinary routes, but never enables NeoProxy account inventory or credential-pinned inference.

Source: `packages/ai/src/auth-broker/`, `packages/ai/src/auth-gateway/`, `packages/ai/src/auth/`, `packages/coding-agent/src/cli/auth-broker-cli.ts`, `packages/coding-agent/src/cli/auth-gateway-cli.ts`, `packages/coding-agent/src/cli/auth-gateway-stdio.ts`, `packages/coding-agent/src/session/auth-broker-config.ts`.

## Operate two proxies and cut over

### Keep credentials on their own host

| Host | Server profile | Broker | Who uses it |
| --- | --- | --- | --- |
| Home | `home` | Local vault with personal credentials only | Personal tailnet identities |
| Utopia | `office` | A different local vault with company Codex and Claude credentials only | Authorized office identities, including Shayna on her own member key |

On each host, use the same named server profile for `auth-broker login`,
`auth-broker serve`, and `proxy start`. Start from a trusted, non-project
directory. Set the gateway's `OMP_AUTH_BROKER_URL` to that host's loopback broker
and let NeoPi read the profile's `auth-broker.token` file. Connection environment
variables override user configuration: remove a shared `OMP_AUTH_BROKER_TOKEN`
from the service environment and check the profile's `.env` and settings for
overrides. Never point both gateways at a central broker. Sign in on the host
that owns the subscription; don't copy `agent.db`, migrate or sync OAuth rows,
reuse a refresh token held by NeoProxy, or share a token, state directory,
symlink, or network mount between instances.

Record the host, `npi --profile NAME config path`, and the proxy's
`profilePath` from `npi --profile NAME proxy status --json`. The normal broker
database is `agent.db` under the agent directory; an XDG data layout can
relocate it. On Linux, check the broker process's actual `agent.db` file
descriptor as shown below, then compare the two hosts' storage locations
and provisioning records. Each must resolve to its own local vault. The
profile root holds `auth-broker.token`, `auth-gateway.token`, scoped key
configuration, spend, activity, meter state, and the private runtime record.
Compare each gateway's local owner health account rows with the locally
provisioned roster. Matching providers, paths on different hosts, or numeric
credential IDs do not establish that accounts are the same or distinct; verify
which accounts you authenticated at provisioning, not by exporting snapshots.

`proxy status --json` identifies the profile root with `profilePath`, the actual
bind by `listener.hostname` and `listener.port`, and bearer mode by
`listener.auth`. `broker.ready` checks the running gateway's configured broker
with its authenticated snapshot; `credentialCount` counts snapshot rows, not
healthy accounts. `catalogSize` counts the live unscoped catalog, not the
caller's grants; zero means no listed models and `null` means the size is
unavailable (for example, no running listener or an older daemon). `ready` can
be true with an empty catalog. None of these checks runs inference.

### Publish and grant only what the pilot needs

Keep the gateway, broker and private lifecycle listener on loopback. On each
host enable MagicDNS and HTTPS, then use [Tailscale Serve][serve], **not Funnel**.
Allow only the intended tailnet identities to reach the selected HTTPS port in
the tailnet ACLs or grants. These are independent access checks: Serve provides
TLS and tailnet reachability; NeoPi still authenticates inference, catalog and
owner API requests with bearer keys. An unauthenticated `/healthz` on the
tailnet is expected. Serve forwards the gateway port, which also serves
`/admin`; opening that page is not owner access. Keep the broker and private
control port out of Serve. If NeoProxy already occupies the default HTTPS
mapping, choose an unused port (the checklist uses `8443`) rather than replace it.

Keep the owner bearer (`auth-gateway.token`) on the server. It is unscoped and
can manage keys, query account data, and run billable probes. Never hand it or the
broker bearer to an inference user or put either in a URL. Give each member
their own scoped key. `proxy key create NAME` starts with no grants; use exact
`provider/id` grants, add models gradually with `proxy key set NAME --models=…`
(the new list replaces the old one), and set a deliberate dollar cap. A cap
change replaces the whole cap. Share the HTTPS origin and key separately over
trusted channels. `proxy key set NAME --rotate` issues a new bearer once
without resetting the cap, and `proxy key revoke NAME` removes access.

For account pools, [declare comparable capacity classes](#account-selection)
only where the plan sizes are known. Classes affect ordering, not per-person
quota. Leave `auth.proxy.redeemCodexResetCredits` off during the pilot. Only
the operator's user/profile settings can authorize redemption; project
settings, `PI_CONFIG_FILES` and `--config` overlays, and session or runtime
overrides cannot opt in. Meter collection and forecasting do not spend
credits or enforce per-person drain shares. Configured dollar caps are
enforced separately.

### Migrate or roll back one caller at a time

On a workstation, keep one native `proxy` origin per client profile. For
example, use `npi --profile personal login proxy --url "$HOME_ORIGIN"` for
Home and `npi --profile company login proxy --url "$OFFICE_ORIGIN"` for Utopia
with its own member bearer. Use `npi --profile company --model proxy/PROVIDER/ID`
for company work and keep the existing home invocation for personal work.
Confirm the exact TLS origin and certificate details in the login flow before
entering the assigned key at the hidden prompt. Keep each client's local store
separate; no workstation needs a broker connection or company upstream logins.

The `neoproxy` and `proxy` providers can coexist in a profile with independent
endpoints, trust and keys. Save each caller's old invocation, profile, model
or role, and endpoint setting before switching. Ask the pilot to replay a
text turn and a tool turn, check `/v1/me`, and compare the outcomes with owner
activity. Move the next caller only after the current one passes; leave existing
NeoProxy configs, automation and traffic alone until their own turn. Roll back
by selecting the original `neoproxy/...` model or restoring the original
client base URL and assigned key reference. Don't repoint a native `proxy`
connection at NeoProxy or move upstream credentials.

Retire NeoProxy only after every user and unattended client has switched or
explicitly opted out, the protocols and model grants they use have passed
live checks, old traffic has stopped through an agreed observation window,
and rollback has been rehearsed with the owner. Keep old endpoint and key
references recoverable under the usual secret-handling policy until then.
Record provider-specific cache behavior, credit/reset behavior, and any
transport differences as unknown until separately verified. In particular,
HTTP/SSE success does not prove Codex WebSocket support or cache retention on
account switch.

### Read the evidence

| View | What it tells you |
| --- | --- |
| Member `GET /v1/me` | This bearer alone: grants, known spend, caps, and recent outcomes. Estimated API-equivalent cost is not a provider bill. A null estimate or bill means no evidence, not zero. |
| Owner `GET /admin/api/activity?key=NAME` | Recent outcomes and safe reasons, including refusals and stream aborts. Match a member's `requestId` to the owner record; the initial HTTP 200 of a stream is not its terminal outcome. |
| Owner `GET /admin/api/health` and `POST /admin/api/probe` | Health is passive and `unknown` can mean untested. A pinned probe actually sends inference and can consume upstream quota, but does not charge a member key's cap. Read `ok` and `failedStage`, not just the HTTP status. |
| Owner `GET /admin/api/drain` | Observed counter readings come from upstream; any per-model attribution is calibrated from intervals, not per-request provider billing. A forecast predicts the range before the next scheduled reset; stale or insufficient evidence yields `unknown`. Coupled windows overlap and must not be added. This is measurement only, not a user share limit or a routing input. |
| Owner `GET /v1/selection?model=PROVIDER%2FID` or `?requestId=ID` | A preview shows what policy would consider now, without sending inference or redeeming credits. A receipt explains what was actually attempted, including retries when verified. An unconfigured pool uses native policy. Scoped receipts are limited to the member's own request. |

See [member spend and owner activity](#member-spend-and-owner-activity),
[owner diagnostics](#owner-diagnostics), and [account selection](#account-selection)
for the underlying contracts.

### Live acceptance checklist

Run these Bash blocks yourself on the named machines using a build that includes
`npi proxy`. You need `curl`, `jq`, and (on each Linux server) `ss`. Run sections
in order; stop on a failure rather than moving a caller. Turn off shell tracing
before handling keys (`set +x`). Use new pilot names or an unused port if the
examples collide. No command below changes NeoProxy.

**Before cutover, on the workstation:** from the original NeoProxy client's
launch directory and environment, record its effective profile, settings path,
qualified invocation selector, resolved model ID, and nonsecret origin. Use
the model ID NeoPi reports for the NeoProxy model (for example the `model`
field of an assistant `message_end` event from `--mode json`). Record it
separately: `neoproxy/office-cheap:high` is an invocation selector, but the
event reports `office-cheap`. If a wrapper exports profile variables, use its
effective environment for this check. An explicit
`--profile` wins, then `OMP_PROFILE` (including an explicitly empty value),
then `PI_PROFILE`; do not assume that omitting the flag means `default`.

```bash
read -rp 'Original explicit --profile (blank if not supplied): ' LEGACY_EXPLICIT
LEGACY_ARGS=()
[[ -z "$LEGACY_EXPLICIT" ]] || LEGACY_ARGS=(--profile "$LEGACY_EXPLICIT")
LEGACY_PROFILE=${LEGACY_EXPLICIT:-${OMP_PROFILE-${PI_PROFILE-}}}
LEGACY_PROFILE=${LEGACY_PROFILE:-default}
LEGACY_DIR=$(npi "${LEGACY_ARGS[@]}" config path)
printf 'Legacy profile: %s\nLegacy settings directory: %s\n' "$LEGACY_PROFILE" "$LEGACY_DIR"
npi --profile "$LEGACY_PROFILE" config path
read -rp 'Original NeoProxy model selector (neoproxy/…): ' LEGACY_MODEL
read -rp 'Resolved NeoProxy model ID (e.g. office-cheap): ' LEGACY_MODEL_ID
read -rp 'Original NeoProxy origin (URL only, no credentials): ' LEGACY_ORIGIN
```

**Pass:** both paths agree and you recognize the profile, model and origin as
the original connection. Keep these values in the workstation shell for
rollback. **Stop:** unresolved profile, mismatched paths or uncertain origin.

**Before starting either listener, on Utopia and Home:** pick the gateway and
broker ports on that host. Run the preflight and the following server steps in
the same shell. For browser callbacks from the workstation, open that shell
on Utopia with `ssh -t -o ExitOnForwardFailure=yes -L 1455:127.0.0.1:1455 -L 54545:127.0.0.1:54545 USER@UTOPIA`,
substituting your SSH destination. Inspect all public ingress, not just the
proposed Serve listener. On Linux, review existing listeners, Tailscale
mappings and forwarding rules using the commands below. If you use legacy
iptables rather than nftables, inspect `sudo iptables-save` and
`sudo ip6tables-save` instead.
Also inspect the active configuration of any public reverse proxy (including
indirect upstream groups), public tunnels, and router/cloud port forwards or
load balancers. Host socket output cannot rule out those mappings.

```bash
BROKER_PORT=8765
GATEWAY_PORT=4000
SERVE_PORT=8443
inspect_ingress() {
  tailscale funnel status
  tailscale serve status
  ss -ltnp "( sport = :$BROKER_PORT or sport = :$GATEWAY_PORT or sport = :$SERVE_PORT )"
}
inspect_ingress
sudo nft list ruleset
```

**Pass:** the backend ports are unused and no Funnel, public reverse proxy,
tunnel or forwarding rule targets either port, directly or indirectly. The
proposed Serve HTTPS port is also unused. If a mapping exists, choose different
unused backend ports and rerun the checks; do not disturb NeoProxy's mappings.
**Stop:** you cannot inspect a public ingress layer or rule out its route to
either backend. Do not start the listeners until this check passes.

1. **Utopia: start and verify the isolated server.** On a fresh `office` profile,
   run the two sign-ins with the **company** accounts only; skip sign-in for
   already provisioned rows you have verified.

   ```bash
   set +x
   umask 077
   cd "$HOME"
   unset OMP_AUTH_BROKER_TOKEN OMP_AUTH_BROKER_URL
   npi --profile office auth-broker login openai-codex
   npi --profile office auth-broker login anthropic
   npi --profile office auth-broker serve --bind="127.0.0.1:$BROKER_PORT" &
   BROKER_PID=$!
   # Keep this shell open for the pilot. Check readiness before starting the gateway.
   export OMP_AUTH_BROKER_URL="http://127.0.0.1:$BROKER_PORT"
   curl -q --noproxy '*' -fsS --retry 8 --retry-connrefused --retry-delay 1 \
     "$OMP_AUTH_BROKER_URL/v1/healthz" &&
     kill -0 "$BROKER_PID" &&
     npi --profile office proxy start --bind="127.0.0.1:$GATEWAY_PORT"
   STATUS=$(npi --profile office proxy status --json)
   printf '%s\n' "$STATUS" | jq -e --argjson port "$GATEWAY_PORT" '
     .running and .ready and .broker.ready and (.broker.credentialCount >= 2) and
     (.catalogSize > 0) and (.listener.hostname == "127.0.0.1") and
     (.listener.port == $port) and (.listener.auth == "token")'
   ROOT=$(jq -er '.profilePath' <<<"$STATUS")
   LOCAL=$(jq -er '.listener.url' <<<"$STATUS")
   GATEWAY_PID=$(jq -er '.listener.pid' <<<"$STATUS")
   npi --profile office config path
   readlink /proc/"$BROKER_PID"/fd/* | grep '/agent\.db$'
   ss -ltnp | grep -E "pid=($BROKER_PID|$GATEWAY_PID),"
   owner_api() {
     printf 'Authorization: Bearer %s\n' "$(<"$ROOT/auth-gateway.token")" |
       curl -q --noproxy '*' --fail-with-body -sS -H @- "$@"
   }
   owner_api "$LOCAL/admin/api/health" | jq '.accounts'
   owner_api "$LOCAL/v1/models" |
     jq -r '.data[].id | select(startswith("openai-codex/") or startswith("anthropic/"))'
   ```

   **Pass:** status predicate is true, the actual DB and profile root are local,
   the broker and all gateway sockets are loopback (including its extra control
   port), and the account roster matches the company sign-ins. On Home verify the
   same checks using `home` and the Home host's broker PID, profile and personal
   roster in place of the office values. Adjust the expected credential count
   and provider selectors to match the Home roster.
   **Stop:** any wildcard, LAN or tailnet bind on those processes, foreign
   account, shared store, missing expected provider/model, or readiness failure.
   If a login or required provider is
   paused or blocked, resolve that policy before the pilot; do not copy a token.

2. **Utopia: publish privately without replacing NeoProxy.** Authorize the pilot
   identity to reach this host on `$SERVE_PORT` in the tailnet policy.

   ```bash
   tailscale serve --bg --https="$SERVE_PORT" "http://127.0.0.1:$GATEWAY_PORT"
   inspect_ingress
   ss -ltnp | grep -E "pid=($BROKER_PID|$GATEWAY_PID),"
   sudo nft list ruleset
   ```

   **Pass:** Serve reports a tailnet-only `https://…ts.net` origin on
   `$SERVE_PORT` forwarding only to `127.0.0.1:$GATEWAY_PORT`. Repeat the
   external proxy, tunnel, firewall and forwarding review for **both** backend
   ports: no public mapping, and no mapping at all to the broker. Recheck that
   both processes' sockets are on loopback. On the approved workstation, the
   following prints `401` with normal TLS verification. Repeat the curl from a
   disallowed tailnet client and an off-tailnet client: both must fail to connect
   (`000` or a curl error, not an HTTP reply). Apply the same reachability checks
   to Home with its approved personal identity. **Stop:** a public mapping,
   wrong backend, certificate error on the approved client, unauthenticated
   200, or any HTTP reply from a disallowed client. Withdraw the pilot mapping;
   if a public route reached either backend, stop that listener until the route
   is gone. Never use `-k` to make this check pass.

   ```bash
   read -rp 'Utopia HTTPS origin from Serve, including its port: ' OFFICE_ORIGIN
   curl -q --noproxy '*' --max-time 8 -sS -o /dev/null -w '%{http_code}\n' "$OFFICE_ORIGIN/v1/models"
   ```

3. **Utopia: mint Shayna's pilot key.** Use the exact Claude and Codex IDs
   verified in step 1. Redirect the bearer to an owner-only temporary file.
   Never display the file in the terminal. Import it through the approved secret
   handoff, confirm receipt, then delete it with `rm -f -- "$KEY_FILE"` before
   proceeding. Delete the file even if the handoff is cancelled.

   ```bash
   CLAUDE_ID=anthropic/claude-opus-5-5
   CODEX_ID=openai-codex/gpt-6.1-sol
   set +x
   umask 077
   if KEY_FILE=$(mktemp) &&
       npi --profile office proxy key create shayna-company \
         --models="$CLAUDE_ID,$CODEX_ID" --cap-usd=10 >"$KEY_FILE" &&
       test -s "$KEY_FILE"; then
     printf 'Private transfer file: %s\n' "$KEY_FILE"
   else
     [[ -z "${KEY_FILE:-}" ]] || rm -f -- "$KEY_FILE"
     printf 'Key mint failed; stop and check the pilot key roster.\n' >&2
   fi
   npi --profile office proxy key list
   ```

   **Pass:** one `shayna-company` bearer with just the two intended grants.
   **Stop:** duplicate name, missing model on the owner catalog, extra grant,
   or missing key file. Don't hand over the broker or owner bearer instead.

4. **Workstation: log in and prove both turns.** Use the `OFFICE_ORIGIN` set
   in step 2. If you selected different IDs, set the same values below.
   Use a separate local `company` profile with no broker settings or broker
   overrides in its `.env`. Don't reuse the Home or legacy profile.

   ```bash
   CLAUDE_ID=anthropic/claude-opus-5-5
   CODEX_ID=openai-codex/gpt-6.1-sol
   PILOT_DIR=$(mktemp -d)
   (
     set -e
     unset OMP_AUTH_BROKER_TOKEN OMP_AUTH_BROKER_URL
     cd "$PILOT_DIR"
     npi --profile company login proxy --url "$OFFICE_ORIGIN"
     npi --profile company models refresh proxy
     npi --profile company -p --no-session --no-extensions --no-tools \
       --model "proxy/$CLAUDE_ID" 'Reply exactly: OFFICE_TEXT_OK'
     printf 'OFFICE_TOOL_%s\n' "$(date +%s)" > acceptance.txt
     npi --profile company -p --mode json --no-session --no-extensions --tools read \
       --model "proxy/$CODEX_ID" \
       'Use the read tool to open acceptance.txt. Reply with the exact line you read.' > tool.jsonl
     jq -c 'select(.type == "tool_execution_end" or
       (.type == "message_end" and .message.role == "assistant"))' tool.jsonl
     cat acceptance.txt
   )
   ```

   **Pass:** the HTTPS trust prompt names the right origin, the scoped key
   validates, the text turn says `OFFICE_TEXT_OK`, and the JSON shows a
   successful `read` followed by an assistant reply containing the generated
   line. **Stop:** wrong origin, unexpected grant, missing tool execution, or
   failed turn. A plausible reply without a tool execution is not a pass.

5. **Workstation: verify member visibility.** Enter the same key at a hidden
   prompt. The header is passed to curl on stdin, not as a process argument.

   ```bash
   set +x
   read -rsp 'Office member key: ' MEMBER_KEY; printf '\n'
   member_api() {
     printf 'Authorization: Bearer %s\n' "$MEMBER_KEY" |
       curl -q --noproxy '*' --max-time 15 -sS -H @- "$@"
   }
   member_api --fail-with-body "$OFFICE_ORIGIN/v1/models" | jq -r '.data[].id'
   member_api --fail-with-body "$OFFICE_ORIGIN/v1/me" |
     jq '{modelGrants, spend, activity: [.activity[] | {requestId, model, status}]}'
   member_api -o /dev/null -w '%{http_code}\n' "$OFFICE_ORIGIN/admin/api/health"
   unset MEMBER_KEY
   ```

   **Pass:** the two grants, the correct cap, succeeded activity on the selected
   models, and `403` on owner health. **Stop:** other keys' data, an unexpected
   model, no activity after completed turns, or any owner access with the member
   bearer.

6. **Utopia: run one pinned owner probe.** From the office server shell, use the
   verified Claude credential row from step 1, not an account from Home. This
   sends a real request.

   ```bash
   owner_api "$LOCAL/admin/api/activity?key=shayna-company" | jq '.activity'
   owner_api "$LOCAL/admin/api/health" | jq '.accounts[] | select(.provider == "anthropic")'
   read -rp 'Office Claude credential row ID: ' CREDENTIAL_ID
   PROBE=$(jq -n --argjson row "$CREDENTIAL_ID" --arg model "$CLAUDE_ID" '{
     endpoint: "/v1/messages", credentialId: $row, model: $model,
     payload: {max_tokens: 32, messages: [{role: "user", content: "Reply OK."}]}}')
   owner_api "$LOCAL/admin/api/probe" \
     -H 'Content-Type: application/json' --data-binary "$PROBE" |
     jq -e 'if .ok and (.upstreamStatus >= 200 and .upstreamStatus < 300)
       then . else halt_error(1) end'
   owner_api "$LOCAL/admin/api/drain" | jq .
   owner_api --get --data-urlencode "model=$CLAUDE_ID" "$LOCAL/v1/selection" | jq .
   ```

   **Pass:** owner activity matches the member request IDs, the probe reports
   `ok: true`, the expected row and a 2xx upstream status. Unknown forecasts
   or native account policy are valid observations. **Stop:** wrong account,
   unexpected attempt or missing diagnosis. Inspect `failedStage` and
   `stages` on failure even if the HTTP envelope is 200.

7. **Workstation: roll back to the untouched NeoProxy connection.** From the
   original launch directory and environment, use the exact profile and model
   recorded before cutover. If a project role or external client was changed,
   restore its recorded endpoint/model and key reference too. The rehearsal's
   temporary overlay disables retry model fallback without modifying the profile.

   ```bash
   (
     set -e
     test "$(npi --profile "$LEGACY_PROFILE" config path)" = "$LEGACY_DIR"
     ROLLBACK_DIR=$(mktemp -d)
     trap 'rm -f -- "$ROLLBACK_DIR/no-fallback.yml" "$ROLLBACK_DIR/turn.jsonl"; rmdir -- "$ROLLBACK_DIR"' EXIT
     printf 'retry:\n  modelFallback: false\n' > "$ROLLBACK_DIR/no-fallback.yml"
     npi --profile "$LEGACY_PROFILE" --config "$ROLLBACK_DIR/no-fallback.yml" \
       -p --mode json --no-session --no-extensions --no-tools --model "$LEGACY_MODEL" \
       'Reply exactly: LEGACY_ROLLBACK_OK' > "$ROLLBACK_DIR/turn.jsonl"
     jq -es --arg model "$LEGACY_MODEL_ID" '
       map(select(.type == "message_end" and .message.role == "assistant"))
       | last | .message
       | select(.provider == "neoproxy" and .model == $model and .stopReason == "stop")
       | select([.content[] | select(.type == "text") | .text] | join("") | test("^\\s*LEGACY_ROLLBACK_OK\\s*$"))
       | {provider, model, stopReason}' "$ROLLBACK_DIR/turn.jsonl"
   )
   ```

   **Pass:** the command confirms a successful terminal turn on the recorded
   NeoProxy model. Where available, corroborate it in NeoProxy activity at
   `$LEGACY_ORIGIN` using the original key's identity, model and timestamp. The
   office proxy's member activity must not gain a receipt for that legacy request.
   **Stop:** the old provider is unavailable, the app still uses the native
   origin, or rollback requires copying credentials. Don't retire NeoProxy
   until rollback works. To end a failed or completed pilot, optionally run
   `npi --profile office proxy key revoke shayna-company`. To withdraw the
   whole dedicated pilot endpoint, use `tailscale serve --https="$SERVE_PORT" off`
   followed by `npi --profile office proxy stop` only if nobody else depends on it.
   Leave all NeoProxy and other Serve mappings untouched.

[serve]: https://tailscale.com/docs/reference/tailscale-cli/serve

## Data flow

```
                ┌────────────────────────────────────────────────────────────┐
                │ broker host                                                │
                │                                                            │
  developer ──▶ │  ┌──────────────────────────┐    ┌────────────────────┐    │
  laptop /      │  │  omp auth-broker serve   │◀──▶│  SQLite agent.db    │    │
  CI / robomp   │  │  - holds refresh tokens  │    │  (canonical writer)│    │
                │  │  - background refresher  │    └────────────────────┘    │
                │  │  /v1/{snapshot,refresh,…}│                              │
                │  └─────────┬────────────────┘                              │
                │            │  bearer ($CONFIG_DIR/auth-broker.token)       │
                │            ▼                                               │
                │  ┌──────────────────────────┐                              │
                │  │  omp auth-gateway serve  │  RemoteAuthCredentialStore   │
                │  │  /v1/{chat,messages,…}   │  receives snapshot stream,   │
                │  │  /v1/usage,/v1/models    │  refreshes credentials by id │
                │  │  /v1/credentials/check   │  via the broker on expiry    │
                │  └─────────┬────────────────┘                              │
                └────────────┼───────────────────────────────────────────────┘
                             │  bearer ($CONFIG_DIR/auth-gateway.token)
                             ▼
                  gateway clients
                  (llm-git, macOS widget, robomp containers, IDE plugins, …)
                                │
                                ▼ provider request with broker-resolved credential
                  api.anthropic.com / api.openai.com / …
```

The broker is the only writer of OAuth refresh tokens. Clients (including the gateway itself) load a redacted snapshot in which every `refresh` field has been replaced with `REMOTE_REFRESH_SENTINEL`; when an access token expires the client calls `POST /v1/credential/:id/refresh` and the broker performs the refresh server-side. Credential writes through `RemoteAuthCredentialStore` await broker persistence and update its local snapshot before returning; the broker remains the authoritative writer.

## auth-broker

### CLI

```
omp auth-broker serve     [--bind=host:port] [--trust-proxy-headers]  # boot the broker
omp auth-broker token     [--regenerate] [--json]               # print or rotate the bearer token
omp auth-broker login     [<provider>] [--via=user@host] [--dry-run]
omp auth-broker logout    [<provider>]
omp auth-broker list      [--json]
omp auth-broker import    <file|dir> [--provider=<id>] [--include-disabled] [--dry-run] [--json]
omp auth-broker migrate   --from-local [--include-oauth] [--include-env] [--dry-run] [--json]
omp auth-broker status    [--json]
```

- `serve` opens the local SQLite store at `getAgentDbPath()` and binds an HTTP listener (default `127.0.0.1:8765`). On startup a token is ensured at `<config-dir>/auth-broker.token` (mode `0600`, newly created parent directory `0700`). The background refresher runs immediately and then every `refreshIntervalMs` (default 60 s), targeting OAuth credentials whose expiry is within `refreshSkewMs` (default 5 min).
- On SIGTERM or SIGINT `serve` stops listening, then exits 0 once a refresh still in flight has saved its rotated token, waiting up to 125 s. Give a process supervisor a stop timeout above that wait (systemd `TimeoutStopSec=130` or more); a kill during the wait leaves the store with a spent refresh token.
- Logs attribute requests to the socket peer address. Behind a trusted reverse proxy, pass `--trust-proxy-headers` to use `X-Forwarded-For` / `X-Real-IP` for authenticated requests; unauthorized requests are always logged with the socket peer, and paths outside the broker's routes are logged as `<unrouted>`.
- `token` prints the stored bearer or generates a new one. `--regenerate` replaces the token file; restart a running broker to load the replacement into its in-memory allow-list.
- `login [<provider>]` runs the registered sign-in flow locally (OAuth or a provider's API-key login). With no provider it shows an interactive numbered picker. `--via=user@host` runs login on the remote host and forwards the callback port over SSH; the credential stays on the remote host. `--via` requires a provider, and `--dry-run` prints the remote command. Default ports: `anthropic:54545`, `openai-codex:1455`, `gitlab-duo:8080`, `devin:59653`, `openrouter:54549`, `stencil:54547`. For Anthropic, set `PI_ANTHROPIC_OAUTH_CALLBACK_PORT` on the machine starting SSH to use a different fixed port; the remote listener uses the forwarded port. `gitlab-duo-agent` and `zai-coding-plan` use non-loopback/manual callbacks; run those flows on the host directly.
- `logout [<provider>]` disables the provider's active rows with cause `logged out by user`; disabled tombstones remain available through the broker API. With no argument it shows an interactive numbered picker of stored providers.
- `list` enumerates the sign-in providers returned by `getOAuthProviders()` (visible built-ins plus `registerOAuthProvider` custom providers), not the stored accounts. `--json` emits an array of `{ id, name }`.
- `import <file|dir>` imports CLIProxyAPI-style JSON credentials into the local SQLite store. Maps `type` field → omp provider (`claude → anthropic`, `codex → openai-codex`).
- `migrate --from-local` uploads local SQLite credentials to the configured broker (`POST /v1/credential`). Local API keys are included by default; local OAuth rows are skipped unless `--include-oauth` is set; environment-derived API keys are skipped unless `--include-env` is set. Re-runs are idempotent against the broker snapshot.
- `status` health-pings the configured remote broker and flags a broker version that differs from the local omp; `--json` adds `clientVersion`.

### Endpoints

| Method   | Path                         | Auth   | Purpose                                                            |
| -------- | ---------------------------- | ------ | ------------------------------------------------------------------ |
| `GET`    | `/v1/healthz`                | none   | Liveness + version                                                 |
| `GET`    | `/v1/snapshot`               | bearer | Redacted snapshot (refresh tokens replaced by sentinel)            |
| `GET`    | `/v1/snapshot/stream`        | bearer | SSE snapshot stream with delta events and keepalives               |
| `POST`   | `/v1/credential`             | bearer | Upsert one OAuth or API-key credential                             |
| `POST`   | `/v1/credential/:id/refresh` | bearer | Force-refresh one OAuth credential                                 |
| `POST`   | `/v1/credential/:id/disable` | bearer | Disable one credential with a recorded cause                       |
| `GET`    | `/v1/credentials/disabled`   | bearer | List disabled credentials; optional `provider` query filter        |
| `POST`   | `/v1/credential/:id/block`   | bearer | Upsert a provider/scope rate-limit block                           |
| `DELETE` | `/v1/credential/:id/block`   | bearer | Delete one block named by body `providerKey` and `blockScope`      |
| `DELETE` | `/v1/credential/:id/blocks`  | bearer | Delete all rate-limit blocks for a credential                      |
| `GET`    | `/v1/usage`                  | bearer | Current reports; `provider` filters, `meter=1` adds a sanitized credential-bound projection from the same read |
| `POST`   | `/v1/usage/meter-headers`    | bearer | Validate an attempt's binding and normalize its rate-limit values |
| `GET`    | `/v1/usage/history`          | bearer | Persisted usage history; optional `sinceMs` and `provider` filters |
| `POST`   | `/v1/usage/observed`         | bearer | Record usage observed by a broker client                           |
| `GET`    | `/v1/usage/clients`          | bearer | Summarize client-observed usage since optional `sinceMs`           |
| `POST`   | `/v1/usage/stale`            | bearer | Invalidate the broker's usage cache; optional `provider` scope     |

Requests use `Authorization: Bearer <token>`. The server compares against an in-memory token allow-list; the gateway’s implementation uses a timing-safe comparison.

An API-key credential may carry credential-local `tlsTrust`:
`{ origin, caPem, caFingerprint256 }`. Human-confirmed CA material is retained
even when the inspection socket already trusted it through ambient roots.
It travels with that credential in uploads and snapshots, never changing
process-wide or system certificate trust. Optional `requestOrigin` binds the
key to an exact origin independently of TLS (also protecting cleartext loopback).
Authenticated discovery and inference verify the pinned TLS CA where present,
enforce origin binding, and refuse redirects.

Custom API-key login results may contain an ephemeral `onPersisted()` hook.
AuthStorage invokes it only after the credential is durably stored, so endpoint
configuration cannot be activated with a preceding unscoped key. The hook is
never part of the credential or broker payload. Once persistence begins the
commit phase finishes activation rather than responding to a late cancellation.
If configuration activation fails, the committed key stays origin-bound and
the surfaced error explains the partial commit; prior key rows remain recoverable.

`POST /v1/credential` accepts optional `replaceApiKeys: true` only with an
API-key credential. Explicit, successfully validated single-endpoint logins
use it to atomically activate the submitted key and soft-disable prior
API-key rows for that provider. OAuth rows and other providers are untouched.
Previous key bytes and row IDs remain recoverable tombstones; the same key
keeps its active row ID or reactivates its existing disabled row. No server
key is revoked. Ordinary uploads omit the flag and keep their usual upsert
semantics; clients must not emulate this operation through separate
disable/upload calls against an older broker.

A snapshot contains `generation`, `generatedAt`, `serverNowMs`, `refresher`
(`enabled`, `intervalMs`, `skewMs`, `nextSweepInMs`), and `credentials`.
Each credential carries its id/provider/redacted credential/`identityKey`,
`rotatesInMs`, and optional rate-limit `blocks`.

The SSE stream starts with a full `snapshot` event, followed by changed `entry`
and deleted/disabled `removed` events. The SSE event name also appears as JSON
`kind`; deltas carry `generation`, `serverNowMs`, and `refresher`, plus `entry`
or the removed `id`. Keepalives are SSE comments, not JSON events.

Direct `POST /v1/credential/:id/refresh` forces a refresh. The
`?reason=auth-recovery` form may reuse a still-usable token that the broker
minted within the preceding five minutes, preventing repeated remints during
an upstream outage.

#### Conditional snapshot long polling

`GET /v1/snapshot?wait=<ms>` supports generation-based conditional polling.
Send the generation from a previous response in `If-None-Match`. The broker
accepts a non-negative integer generation as a bare tag, a quoted tag such as
`"42"`, or a weak quoted tag such as `W/"42"`.

`wait` is parsed as a number, truncated to whole milliseconds, and clamped to
the range 0–30,000 ms; an absent or non-numeric value behaves as `0`. The
response state machine is:

- If the tag is absent/invalid, differs from the current generation, or
  `wait <= 0`, return the current redacted snapshot immediately with `200`.
- If the tag matches and `wait > 0`, wait for the generation to change. Return
  the new snapshot with `200` when it changes, an empty `304` when the wait
  expires unchanged, or an empty `499` when the caller disconnects.

Every `200`, `304`, and `499` snapshot response carries a quoted generation
`ETag`, plus `Cache-Control: no-store` and
`Vary: OMP-Auth-Broker-Capabilities`. A disconnect response uses the generation
captured before waiting.

### Version skew

Every client request carries `x-omp-version`, and every broker response carries `OMP-Auth-Broker-Version`. A client logs one warning each time the broker version it sees changes to one unlike its own; nothing is refused. The broker logs the client version on `snapshot served` and `stream opened`, and stores it on the install's `clients` row when a client posts its own `/v1/usage/observed` report. An auth-gateway relays its callers' reports without the header, so they leave the row's version untouched. The row is per install, which every app sharing a config root shares (`omp`, `robomp`), so its version is the last one any of them reported.

### Codex block-scope compatibility

Clients that understand per-meter Codex blocks send `OMP-Auth-Broker-Capabilities: codex-meter-block-scopes`. Snapshot responses then carry the canonical `chat` and `spark` scopes. Without that capability, the broker projects those rows to the legacy `shared` scope on the wire.

Local SQLite schema 8 keeps `chat` and `spark` as the canonical scopes exposed by current store APIs. It also maintains a physical `shared` compatibility mirror for pre-meter binaries that read `agent.db` directly. SQLite triggers derive that mirror's deadline and update time independently from the meter rows, and copy a legacy process's `shared` writes back to both meters. Current store APIs omit the physical mirror, so broker snapshots and model selection do not double-count it.

Clients released before this capability, including 17.1.4, receive the conservative `shared` projection until they are upgraded. Those clients are indistinguishable on the existing wire, so mixed-version deployments favor keeping a rate-limited credential blocked over allowing repeated provider requests and 429 responses.

Capability-dependent responses include `Vary: OMP-Auth-Broker-Capabilities` so intermediaries do not reuse one representation for another client. The encrypted client snapshot cache also uses a new format version: older cache files are ignored and fetched again, preventing legacy and meter-scoped representations from being mixed across client versions.

### Background refresher

`AuthBrokerRefresher` reloads active credentials before each sweep and does not overlap sweeps. Manual and background refreshes share the per-credential single-flight in `OAuthRefresher`; SQLite refresh leases also coordinate writers across processes.

- **Definitive failures**, as classified by `isDefinitiveOAuthFailure()`, disable only the credential version that failed. Compare-and-set persistence protects a credential rotated by a concurrent login/refresh; the refresher logs the result rather than disabling the row again.
- **Transient failures** (for example network timeouts) leave the credential in place for the next sweep. They log at `debug` while the access token outlives the next sweep, and at `warn` once it expires before the next retry, so a login that keeps failing to refresh shows up before and after it lapses.

The CLI broker refresh hook also handles managed `mcp_oauth:*` credentials using their stored MCP token endpoint/client metadata; it does not need to load the MCP manager.

## auth-gateway

### CLI

```
omp auth-gateway serve   [--bind=host:port] [--no-auth] [--trust-proxy-headers] [--clients=<file>]
omp auth-gateway stdio
omp auth-gateway token   [--regenerate] [--json]
omp auth-gateway status  [--json]
omp auth-gateway check   [--strict] [--json]
omp auth-gateway link    [--host=<address>] [--name=<label>] [--bind=host:port] [--json]
```

- `serve` requires `OMP_AUTH_BROKER_URL` (or `auth.broker.url` in `config.yml`) — the gateway is itself a broker client. It fetches a live snapshot, wraps it in `RemoteAuthCredentialStore`, and constructs `AuthStorage` with the configured account pool and account policies. Unlike normal client discovery, gateway startup does not use the encrypted snapshot cache. Default bind is `127.0.0.1:4000`. The gateway token is stored at `<config-dir>/auth-gateway.token` (`0600`); `--no-auth` disables the bearer check for ordinary routes. Use that flag only on trusted loopback listeners; it does not enforce a loopback bind. NeoProxy account inventory and credential selection still require the gateway bearer, not a scoped client token.
- Logs attribute requests to the socket peer address. Behind a trusted reverse proxy, pass `--trust-proxy-headers` to use `X-Forwarded-For` / `X-Real-IP` for authenticated requests; unauthorized requests are always logged with the socket peer. An authenticated request that also carries the gateway token, or its own client token, in its URL or in a forwarded, logged, or identity header is rejected with `400` before any credential lookup. Each `auth-gateway request` log line carries the broker `credentialId` the request started on, and `client` for a [client token](#client-tokens).
- `token` manages the token file; `--regenerate` requires a running gateway to restart before accepting the replacement. `status` checks the local token file and an authenticated broker snapshot; it does not probe the gateway listener.
- `check` constructs its own broker-backed store and probes the credentials the gateway would use, without calling a running gateway. Without `--strict` it uses provider usage probes. `--strict` additionally tries suitable bundled chat models and can consume quota; providers with no suitable candidate (including pi-native forwarding, Bedrock, Vertex, and Cursor transports) cannot be completion-probed.
- `link` prints one connection link for the running gateway, so a client such as NeoProxy pairs from a single paste (see [Connection links](#connection-links)).

### Connection links

```
neopi-gateway://<host>:<port>[/<base-path>]?token=<bearer>&name=<label>[&tls=1]
```

- `host`, `port`: where the client reaches the gateway; IPv6 hosts are bracketed. The port is always written; parsers default a missing one to `4000`.
- `/<base-path>`: optional prefix for a gateway behind a reverse proxy.
- `token`: the gateway bearer, URL-encoded. The link is a secret: anyone holding it can use the gateway.
- `name`: label for the gateway; `link` writes this machine's hostname unless `--name` is given.
- `tls=1`: call the gateway over HTTPS (a TLS-terminating reverse proxy). Without it the base URL is `http://<host>:<port>`.
- Clients ignore unknown query parameters. `parseAuthGatewayLink` / `formatAuthGatewayLink` in `packages/ai/src/auth-gateway/link.ts` are the reference implementation.

`link` finds the gateway through `<config-dir>/auth-gateway.runtime.json`, which `serve` writes after it starts listening (`pid`, bound `hostname` and `port`, `auth` `token` or `none`, `startedAt`, `version`; `0600`) and removes on a clean shutdown. `--bind` describes another listener instead; with neither, `link` looks at the default `127.0.0.1:4000`. It confirms the listener through `GET /healthz` before printing anything:

- Running: prints the link on stdout. The host is `--host`, else the bind host, else for a gateway bound to `0.0.0.0`/`::` the machine's private LAN IPv4 address (container, hypervisor and VPN interfaces are passed over), else the hostname. A loopback-bound gateway still gets a link, with a note that only programs on the same machine can use it and the `serve --bind=0.0.0.0:<port>` command that opens it to the LAN.
- Not running: exits `1` without a link and prints the `serve` command that starts it (plus the all-interfaces variant, and a reminder when no broker is configured).
- `--no-auth` gateway or missing token file: exits `1`; clients pair with the bearer, so restart `serve` with a token.

`--json` prints `{running, link, url, host, port, name, warning?}`, or `{running: false, url, serveCommand, sharedServeCommand?, brokerConfigured}`, or `{running: true, url, error}`.

Example (token shortened):

```
$ npi auth-gateway link
neopi-gateway://192.168.1.31:4000?token=Zq3…x8&name=blackswan
```

### Client tokens

`serve --clients=<file>` admits bearers besides the gateway token, each limited by the gateway itself. The file maps each client name to its token digest and limits:

```json
{
	"ci": {
		"tokenSha256": "<hex SHA-256 of the client's token>",
		"models": ["anthropic/claude-sonnet-4-5", "openai-codex/*"],
		"accounts": {
			"anthropic": ["email:ci@example.com|org:org-team"],
			"openai-codex": ["email:ci@example.com|org:ws-team"]
		}
	}
}
```

- `tokenSha256` is the hex SHA-256 of the token the client sends as `Authorization: Bearer <token>` (`printf %s "$TOKEN" | shasum -a 256`); the file never holds a raw token. A digest shared by two clients, or equal to the gateway token's, is rejected.
- `models` lists exact `provider/id` grants or `provider/*`. Absent allows every served model; `[]` allows none. A model outside the list answers `404 Unknown model` before any credential lookup, and `GET /v1/models` lists only granted models. A bare id resolves to the best-ranked served model of that id the client may call; a provider-qualified id is never reread as another provider's bare id. `POST /v1/spotlight` names no model, so it needs the whole `stencil` provider: `models` absent or granting `stencil/*`, and `stencil` among `accounts` when that is set; any other client answers `403 forbidden`.
- `accounts` maps a provider to the OAuth identity keys (the `identityKey` values of [account pools](#client-account-pools-routing-not-authorization), which `omp usage accounts` lists) its requests to that provider may use. Selection, refresh, usage-limit blocking and auth-recovery rotation stay inside the list, stored, runtime and environment API keys are never used, and a request fails rather than borrow another account. An empty list allows no account. When `accounts` is present it is also a provider allow-list: a provider it omits is refused like a model outside `models`, so a binding cannot be sidestepped through another provider. A `models` grant for a provider `accounts` omits rejects the file, as does a provider id with surrounding whitespace. Without `accounts`, every provider resolves credentials as for the gateway token.
- A client's conversations share one account pin per listed provider: with several accounts listed, the client's traffic stays on one of them until usage-limit blocking or auth recovery moves it, rather than spreading conversations across them. They never share retained provider state (learned fallbacks, Codex transport sessions) with another client's or with gateway-token traffic.
- `/v1/usage` and `/v1/credentials/check` cover every account the gateway holds, so client tokens get `403` there.
- Chat routes keep what a client token asks of the model (sampling, output limits, reasoning, tool choice, prompt-cache identity) and drop what says who the request is from, who pays, or how the gateway reaches the provider: request headers, both pi-native `options.headers` and the headers the gateway token passes through (`anthropic-beta`, `anthropic-user-profile-id`, OpenAI organization and project, `chatgpt-account-id`, `x-stainless-*`, …), plus `userProfileId`, `initiatorOverride`, `metadata`, `requestMetadata`, `serviceTier`, `cacheRetention`, retry and stream timeouts, and the rest of the `gateway` tier in `packages/ai/src/auth-gateway/caller-options.ts`. A provider request carries only the headers its provider client sets for the bound account. Responses still follow the client's request: its `anthropic-beta` still selects the `/v1/messages` stream fields it asked for.
- The gateway token stays valid and unscoped. `--clients` cannot be combined with `--no-auth`.
- An unknown field or malformed entry rejects the whole file; `serve` fails to start on it. While serving, the file is re-read every 10 s: a removed or changed token is refused from its next request, while a request already in flight finishes, retries included, on the model and accounts it was admitted with. A changed entry starts a new account pin. A file that cannot be read or parsed refuses every client token until it is fixed, and every client starts a new account pin once it is; replace the file atomically (write a temporary file, then rename it over the original) so a reload never reads it half-written.

### stdio

`omp auth-gateway stdio` is the gateway for one trusted parent process (an editor, a terminal's git UI, a script): no listener, no token, no broker requirement. It uses the credentials, models (`models.yml` and extension providers included) and settings any other `omp` command would: the broker when one is configured, else the local store. Requests and responses are JSON lines:

```
→ {"id": 1, "path": "/v1/chat/completions", "body": {"model": "@commit,@smol", "messages": [...]}}
← {"ready": true, "version": "18.4.11"}
← {"id": 1, "status": 200, "body": {"object": "chat.completion", "choices": [...]}}
```

- The first output line is `{"ready": true, "version": …}`. `method` defaults to `POST` when the request has a `body`, else `GET`; every route in [Endpoints](#endpoints-1) except `/healthz` is served.
- Requests run concurrently and answer in completion order; `id` (string or number) matches them up. A line that is not a request answers `400` with its `id` when it had one.
- For `/v1/spotlight`, either send the usual JSON object in `body`, or send `{"id":1,"path":"/v1/spotlight","encoding":"zstd+base64","body":"…"}` with the compressed bytes as one standard, padded base64 string. Use `"gzip+base64"` for gzip instead. The 32 MiB wire limit applies to the compressed bytes, not their base64 representation.
- A JSON response body is embedded as JSON; a text body (the SSE of a `stream: true` request) as one string once the stream ends; anything else (audio, video) as base64 with `"encoding": "base64"`.
- `model` accepts the same selectors as `--model`: exact `provider/id`, fuzzy names, roles (`@smol`), and comma lists. The first comma entry that resolves wins; a role `modelRoles` does not set resolves to its built-in default, as `--model` does. An attempt with a status above `400`, except `499`, moves to the next fallback, and fallbacks come only from configured `retry.fallbackChains`: a role uses its own entry (even when `modelRoles` does not set the role), else a chat role inherits the `default` chain; a role's built-in priority list never adds fallbacks, so a retry cannot move to a model you did not select. An empty role chain (`[]`) disables those fallbacks. More specific model-keyed and wildcard chains keep their precedence, and fallback models can have their own chains. The response's `model` names the model that answered.
- The process serves until stdin ends, answers what is in flight, and exits.

### Endpoints

| Method | Path                       | Auth   | Purpose                                                                                                                                          |
| ------ | -------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET`  | `/healthz`                 | none   | Liveness + version                                                                                                                               |
| `GET`  | `/v1/usage`                | bearer | Aggregate `UsageReport[]` (proxied through `AuthStorage`)                                                                                        |
| `GET`  | `/v1/me`                   | scoped bearer | This key's granted models, cap and spend details, and recent outcomes                                                                       |
| `GET`  | `/admin/api/activity`      | gateway bearer | Recent sanitized outcomes, optionally filtered by `requestId`, `model` or `key`                                                             |
| `GET`  | `/admin/api/drain`         | gateway bearer | Account meter observations, per-model drain and pre-reset forecasts (measurement only) |
| `GET`  | `/v1/models`               | bearer | Registry catalog filtered to providers with credentials                                                                                          |
| `GET`  | `/v1/pi/models`            | bearer | The `/v1/models` catalog as omp model specs (limits, thinking ladder, pricing); pi-native clients load their provider rosters from it            |
| `GET`  | `/v1/credentials/check`    | bearer | Per-credential auth health probe                                                                                                                 |
| `GET`  | `/v1/neoproxy/accounts`    | gateway bearer | Secret-free per-credential NeoProxy account catalogue and native usage windows |
| `POST` | `/v1/chat/completions`     | bearer | OpenAI Chat Completions wire format                                                                                                              |
| `POST` | `/v1/messages`             | bearer | Anthropic Messages wire format                                                                                                                   |
| `POST` | `/v1/responses`            | bearer | OpenAI Responses wire format                                                                                                                     |
| `POST` | `/v1/pi/stream`            | bearer | Native `pi-ai` stream wire format                                                                                                                |
| `GET`  | `/v1/tunnel`               | bearer | Delta tunnel (WebSocket, `omp-tunnel.v1`): carries POSTs to the inference routes above, each uploading only what changed since the session's previous request |
| `POST` | `/v1/systemone`            | bearer | TypeSafe System One judgments (`judge` models, e.g. `typesafe/jev-latest`); `/alpha/decisions` is the OpenRouter Decisions alias                 |
| `POST` | `/v1/images/generations`   | bearer | Image generation, OpenAI Images JSON wire; `/v1/images` is the OpenRouter alias (`image` models)                                                 |
| `POST` | `/v1/images/edits`         | bearer | Image edits: OpenAI multipart or OpenRouter JSON input images                                                                                    |
| `POST` | `/v1/audio/speech`         | bearer | Text-to-speech, OpenAI/OpenRouter JSON wire; answers raw audio bytes (`tts` models: `xai-tts`, `openai-speech`, `xiaomi-tts`)                                  |
| `POST` | `/v1/audio/transcriptions` | bearer | Speech-to-text, OpenAI multipart `file` or OpenRouter JSON `input_audio` base64 (`stt` models on `openai-transcriptions`/`xai-stt`; 25 MiB cap). `xai-stt` models reject `prompt` and `temperature` with a 400 |
| `POST` | `/v1/embeddings`           | bearer | Embeddings, OpenAI wire (`embedding` models on `openai-embeddings`; OpenAI + OpenRouter; 8 MiB cap)                                              |
| `POST` | `/v1/rerank`               | bearer | Rerank, OpenRouter wire (`rerank` models on `openrouter-rerank`)                                                                                 |
| `POST` | `/v1/spotlight`            | bearer | Stencil Spotlight ranking, forwarded to Stencil Cloud's `/v1/spotlight` (under the gateway host's `STENCIL_CLOUD_URL`, default `https://cloud.stencil.so`) under the gateway's `stencil` credential; Cloud's status, error code, `Retry-After` and `stencil-cost-usd` come back unchanged |
| `POST` | `/v1/videos`               | bearer | Submit a video generation job, OpenRouter wire (`video` models on `openrouter-video`); answers `202` with gateway-rewritten polling/content URLs |
| `GET`  | `/v1/videos/:id`           | issuing bearer | Poll a video job using its opaque gateway reference, valid for 24 hours                                                                  |
| `GET`  | `/v1/videos/:id/content`   | bearer | Stream the finished video bytes with the upstream content type                                                                                   |

`/admin/api/drain` extends the existing owner report without changing the admin
page. Each window distinguishes fresh observations, stale observations,
calibration intervals, and inferred outside usage. It labels scheduled resets
separately from early partial resets and coupled model-family resets. Ambiguous
drops are not treated as a new quota cycle. `forecast` gives a range for usage
immediately before the scheduled reset, or `unknown` when evidence is stale
or insufficient. Coupled windows overlap; do not add their drain percentages.

Chat usage is correlated on the exact credential generation across all four
ingress codecs. Claude and Codex HTTP rate-limit headers are captured from the
actual upstream exchange without replacing its transport. The broker validates
the binding; the gateway orders header readings by when it received them and
uses a clock uncertainty bound for broker reports. Uncertain timing, unsettled
work, or a sent attempt that ends before reporting usage leaves the interval
incomplete. A missing usage report does not create a charge.
Quota values carried forward or inferred by an adapter for routing and display
are not meter observations; for example, Muse Code's idle response preserves the
last reported weekly counter in ordinary usage without recording a new reading.

The current view uses the gateway's visible credential snapshot. Replaced or
removed credentials appear only in history without a current forecast, and no
credential material or binding fingerprint is returned. Media stays unbound
from dispatch through completion, or through settlement for asynchronous video
jobs, including those that end without a bill. A recovered job's coverage begins
at its persisted submission time, so a cached reading from before restart does
not misclassify that work as external.

The normal periodic quota refresh warms routing data and reconciles credential
blocks. It also supplies generation-bound meter observations from the same
upstream reads; there is no second meter probe. Scoped keys receive no account
meter data through `/v1/me`. Measurement never changes routing or enforces a quota.

For `POST /v1/systemone`, TypeSafe models accept TypeSafe's inline `assets` form (`data_base64` only; multipart `part` assets are rejected), and every asset must be referenced in `state`, `instructions`, or `criteria`; other native APIs reject that form with `422`. The existing `images` field remains available for compatible backends and accepts inline data only, for example `images: [{type:'image',data:'<base64>',mimeType:'image/png',detail:'high'}]`; file paths are not supported. Image data must be non-empty standard base64 with valid padding and canonical trailing bits; padding may be omitted. Optional `detail` must be `auto`, `low`, `high`, or `original`. Invalid image fields, or images sent to a judge model without image input, return `422` before provider credential lookup or any upstream request; images are never silently dropped.

Image inputs to `POST /v1/images/generations` (and its `/v1/images` alias) and `POST /v1/images/edits` must contain non-empty canonical base64 data (padding may be omitted) and a syntactically valid image MIME type. Data-URL inputs reject MIME types containing `#`, which data URLs cannot carry; multipart file types may contain it, but providers that receive images as data URLs reject such inputs. After gateway bearer authentication, malformed input returns `400 invalid_request_error` before provider credential lookup or refresh. Supported image formats remain provider-specific.

The model id is read from the top-level `model` field for foreign wire formats and from the pi-native request body for `/v1/pi/stream`. It may be provider-qualified (`typesafe/jev-latest`), bare (`jev-latest`), or a role selector as `--model` accepts (`@smol`). A role selector resolves to the first served model of the role's chain that the route admits, in this order: the `modelRoles` value, then `retry.fallbackChains.<role>`, else the role's built-in priority list. A provider-qualified entry matches only that provider's served model, so an entry naming a `models.yml` provider (which `serve` never routes) is skipped; give such a role a fallback chain that names a served route. Thinking suffixes (`:low`) are ignored; the client sends its own reasoning effort. Roles are read per request, and `GET /v1/models` lists no role entries. The gateway resolves the id against the served catalog — every registry model of a kind the gateway has a route for (`chat`, `judge`, `image`, `tts`, `stt`, `embedding`, `rerank`, `video`), scoped to providers the broker holds credentials for — parses the inbound wire format, resolves the provider credential from broker-backed `AuthStorage`, dispatches through the matching `pi-ai` client (`streamSimple()` for chat, `NativeJudge` for judgments (translated to the resolved model's own judgment API, e.g. OpenAI Decisions), `generateImage` / `synthesizeSpeech` / `transcribeAudio` / `embed` / `rerank` / `submitVideo` for the modality routes), and re-encodes the result to the inbound format (SSE for streamed chat responses).

Chat routes reject non-chat models with a `400` that names the route to use instead (`Model typesafe/jev-latest is a judge model; use POST /v1/systemone`). `GET /v1/models` marks such rows with `kind` (`judge` | `image` | `tts` | `stt` | `embedding` | `rerank` | `video`); absent means chat.

The served catalog includes bundled, cached, and broker-discovered models. The gateway ignores the host's `models.yml` overrides/custom models so local base URLs, headers, and keys cannot redirect broker-backed traffic. Providers listed in `disabledProviders` of the gateway's effective settings (the same `config.yml` that supplies `auth.accountPolicies`) are neither discovered, advertised, nor routable; `serve` leaves their accounts out of `/v1/usage` and `/v1/credentials/check`, and `check` skips their credentials. The gateway rebuilds the catalog every 15 minutes and checks credential changes every 10 seconds; credential changes force online discovery. Provider-qualified IDs are unambiguous. A bare ID served by several credentialed providers goes to the highest-priority one: `modelProviderOrder` first, then the built-in order that puts native accounts (`openai-codex`, `anthropic`, `openai`, …) ahead of aggregators and editor/proxy providers. Among equally ranked providers it prefers a model on the route's own wire (`anthropic-messages` for `/v1/messages`, `openai-completions` for `/v1/chat/completions`, `openai-responses` for `/v1/responses`), then provider ID. Catalog refreshes never change the pick. Model-list rows also include `api`, `display_name`, `input_modalities`, available `context_length`/`max_output_tokens`, and `supports_tools: false` only when the catalog explicitly says tools are unsupported.

Live OpenRouter discovery covers image and Decisions rosters, `/embeddings/models`, `/videos/models`, and rerank-flagged `/models` rows. Speech/transcription models use catalog kinds and seeds. Bundled fallbacks and `kind-apis` runner mappings are authored in `packages/catalog/src/compat/rules/providers/openrouter.kdl`. Per-search, per-second, and per-character billing have no catalog cost axis, so those rows carry zero token cost and the provider-reported `cost` in the response is authoritative.

Inference routes record observed usage against `x-omp-install-id`, `x-omp-hostname`, and `x-omp-app`; unlabeled requests fall back to the gateway host's identity. These attribution headers are not forwarded upstream. Completed non-streaming responses carry computed cost in `x-litellm-response-cost` when known; streaming chat responses send headers before usage arrives and do not include that cost header. Video cost may become available only while polling. Upstreams that report tokens only (TypeSafe) are priced from the catalog model; the response body's own `cost` field (OpenRouter shape) is only present when the upstream billed one.

TypeSafe clients using the default base-URL resolver can set `TYPESAFE_BASE_URL=http://gateway:4000` with `TYPESAFE_API_KEY=<gateway token>`. omp's catalog-backed `judge` role passes the model's explicit `baseUrl`, which takes precedence over that environment fallback; configure the TypeSafe provider's `baseUrl` and `apiKey` in `models.yml` to use the gateway. OpenAI-SDK-style clients use `http://gateway:4000/v1`.

A credential-free omp ranks with Spotlight through the gateway by setting `spotlight.url` (`STENCIL_SPOTLIGHT_URL`) to `http://gateway:4000/v1/spotlight` and `STENCIL_API_KEY` to the gateway token. `POST /v1/spotlight` sends the body to Stencil Cloud as it is, so the request's `model` names a Spotlight model rather than a catalog model, and `GET /v1/models` does not list it. Without a `stencil` credential on the gateway (`omp auth-broker login stencil`, or `STENCIL_API_KEY` in the gateway's environment) it answers `401`, and omp falls back to its unranked shaping rules.

omp checks Spotlight access with `GET` on the same URL. The gateway applies the same client scope and forwards the check to Cloud. A `204 No Content` confirms access without running a ranking or recording inference usage. A custom ranking server can implement the same check; omp does not send dummy rankings if `GET` is unsupported.

Spotlight accepts JSON with no `Content-Encoding`, `identity`, or a single `zstd` or `gzip` coding. omp keeps small requests plain and sends larger requests with zstd when that reduces their size. Both the HTTP body and the decoded JSON may be at most 32 MiB each (`413` otherwise). The gateway checks the wire size and forwards the bytes and their encoding unchanged; Cloud checks the decoded size. Unsupported or stacked content codings return `415`; malformed compressed data or JSON returns `400`.

There is no raw provider passthrough path. All supported model routes go through `pi-ai` provider logic so credential-specific request shaping, OAuth refresh-on-auth-error, and provider quirks stay centralized.

#### Member spend and owner activity

Send a scoped key as `Authorization: Bearer …` to `GET /v1/me`. `modelGrants`
contains its configured selectors (`null` means no explicit model allow-list);
`models` is the granted, account-filtered catalog. `spend.caps` lists each
configured limit and the settled spend from this bearer against that side.
`spend.windows` reports known dollar amounts by calendar window for capped
and uncapped keys. Reservations affect admission, not settled spend.
Combined and side caps use billed dollars where available, otherwise the
catalog estimate; the amount reported as billed is never the estimate.

The gateway bearer can query `GET /admin/api/activity?requestId=…&model=…&key=…`.
Filters are optional exact matches, combined with AND. `model` is a qualified
catalog ID; `key` is the name authenticated at admission, not a token or an
install header. `/v1/me` keeps the newest 50 outcomes for each live bearer
independently. The owner API returns up to 50 from the newest 4,096 outcomes
across the profile. Each outcome carries the gateway
request ID, start time, resolved model and provider where known, terminal
status, safe reason, observed transport attempts, and any reported tokens,
estimated dollars, or billed dollars. Unverified model selectors are not
stored verbatim. An SSE outcome can be an error or abort even when its
initial HTTP response was `200`. `null` means no evidence, not zero.

The catalog's `price_disposition` and inference header
`x-neopi-price-disposition` distinguish `priced`, explicitly `free`, and
`unknown`. Capped keys cannot use `unknown` models: a missing dollar rate
cannot be used to enforce a cap. Uncapped requests can proceed with a visible
`unknown` disposition, and the outcome explains why no estimate exists. An
upstream-reported charge, including zero, is shown separately where available.

Rotation starts a new member-visible usage history; it does not reset the
existing named key's cap. A retired generation's private spend is removed
when its pending jobs settle. A temporarily unreadable or invalid clients
file disables scoped admission without retiring the last valid roster. The
owner can still query earlier outcomes by key name. Install attribution
headers never select a member's data. The
`auth-gateway.activity.sqlite` journal and the spend file live beside each
profile's key configuration and should remain owner-only.

Video references are opaque and bound to the issuing scoped or owner bearer
and the original upstream credential. Anonymous jobs have a separate
namespace, and a reference stops working after 24 hours. On orderly shutdown,
the gateway waits up to two seconds for dispatched video acknowledgments
before proceeding without an unresponsive transport. Accepted
jobs are collected using the recorded transport even after a disconnect,
rotation, or catalog change. A known pending debit blocks stale cap admission
until the debit and receipt are saved together and synced to disk. The gateway
can replay an interrupted debit after restart without charging again.
A bill included in a completed submit response appears under the original
POST request ID. If writing the outcome fails, settlement replay restores
that same outcome without creating another billed entry.

The owner activity response includes `unreconciledVideo`: submissions whose
acknowledgment was ambiguous and jobs whose original credential or transport
is unavailable. The list uses the same filters and contains no upstream job
IDs, URLs, credentials, or raw errors. OpenRouter does not document
submission idempotency or a job-listing endpoint, so the gateway does not
automatically resubmit an ambiguous POST. It waits a minute after an
unsuccessful poll and retries acknowledged jobs for up to seven days from
submission, even after their references expire. The worker makes one final
poll at the cutoff. If staging a bill from that poll fails, the job remains
eligible for settlement rather than moving to the archive. The private archive
keeps up to 4,096 records and retains any known upstream job ID, original
transport, and credential binding. Archived jobs do not consume admission
slots; known debits awaiting persistence stay eligible for replay.

#### Account selection

The HTTP proxy uses layered selection only when a permitted account has an
operator-declared capacity class. Unconfigured pools keep the native account
selector and retry behavior. Within a configured pool, the proxy checks model
entitlement and active quota/auth blocks before comparing capacity. Set classes
in the operator's `config.toml`:

```toml
[[auth.accountPolicies]]
provider = "openai-codex"
account = { accountId = "account-id-from-the-broker" }
capacityClass = 5
```

Classes are positive integers meaningful only within one provider's pool.
An explicit class overrides a provider tier. The proxy recognizes Claude's
current Max 5x and 20x profile tiers as classes 5 and 20; other unverified tiers
are unknown. Set all classes on the same scale if overriding those defaults.
Unknown capacity sorts after known capacity; subscription dollar prices are
not used as capacity. A configured class also takes effect for native session
ranking; native sessions without classes keep their existing selection.

At equal capacity the proxy considers quota health and reserves, expiring reset
credits only when redemption is authorized, then observed headroom divided by
time to reset. Stale observations, last-good quota after a failed poll, elapsed
resets, and clockless windows cannot create urgency. Account-specific thread
affinity breaks ties where switching can lose cache; Claude OAuth need
not stay on one account. Fable/Mythos requests check the scoped and shared
weekly counters; their percentages are not added together. Meter forecasts
are diagnostic only.

`GET /v1/selection?model=<provider/id>` previews a configured pool using the
gateway bearer and a listed model. It can read usage but never sends inference
or redeems a reset. Unconfigured previews report that native policy applies
without changing pins or rotating accounts. `GET /v1/selection?requestId=<x-request-id>`
shows decisions attached to actual upstream sends, including owner-pinned
requests and retries. A video submission reports how its account was chosen,
not the internal pin that keeps the job on that account. Unverified attempts
are not attributed to an account.
Oversized owner detail may be omitted without affecting the member receipt.
Scoped bearers see only their own request outcome and the last upstream
attempt's plan class, if verified, without comparisons or other accounts.
Owner and member receipts have separate in-memory retention limits.

By default an eligible, expiring Codex credit is explained but not spent.
To authorize salvage (a useful credit that expires before the observed natural
reset), set `redeemCodexResetCredits = true` under `[auth.proxy]` in the
operator's profile `config.toml`. Project, explicit config overlay, session,
and runtime settings cannot authorize spending.
The proxy revalidates the exact account and live offer under the same
cross-process account fence as `npi usage reset`. It spends once per request
and keeps the redeemed account if it can still serve. It never schedules or
assumes a future free reset.

#### Owner diagnostics

These APIs require the gateway bearer in `Authorization`; scoped keys and
anonymous callers cannot use them. The existing admin page is unchanged.

- `GET /admin/api/health` shows admitted keys and each key's latest safe outcome
  from its current bearer generation. It shows stored account row IDs, OAuth
  expiry, disabled/paused state, and known account-wide or scoped rate-limit
  blocks with deadlines. `auth` and `account-policy` blocks apply to the whole
  account; a model-scoped quota block does not. Provider-paused rows are
  listed but never selected. Health does not refresh OAuth or send inference.
  Probe evidence is retained in memory for five minutes; `unknown` means no
  current evidence, not a broken credential. Revoked keys are no longer listed.
- `POST /admin/api/would-allow` with `{ "key": "ci", "model": "openai/gpt-5" }`
  previews Chat Completions admission (spend, grants, route kind and price).
  `allowed: true` means policy permits the model now, not that a credential
  or the upstream is usable. Both are marked `not_checked`. Nothing is reserved
  or sent.
- `POST /admin/api/probe` runs the real chat route and can consume upstream
  quota. For example:

  ```json
  {
    "endpoint": "/v1/chat/completions",
    "credentialId": 42,
    "model": "openai/gpt-5",
    "payload": { "messages": [{ "role": "user", "content": "Say hello." }] }
  }
  ```

  Choose `/v1/chat/completions`, `/v1/responses`, `/v1/messages`, or
  `/v1/pi/stream`; provide that route's JSON body without its model field.
  A qualified `provider/id` may refer to an unlisted model. The upstream
  adapter allowlist is `openai` (Chat Completions and Responses),
  `openai-codex` (Codex Responses over HTTP), `azure` (Azure Responses),
  and `anthropic` (Messages or OpenAI Chat Completions).
  Only a plain token from the pinned row is accepted. Custom headers and
  header resolvers, ambient Anthropic relay authentication and Foundry,
  credential envelopes, delegated/derived bearers (including Copilot and
  GitLab Duo) and non-HTTP transports return `unsupported_adapter`.
  The gateway may refresh the selected row but never tries a sibling.
  Probes replace caller session/cache IDs, verify the final outbound token
  and account selectors, and omit raw requests and responses from logs.
  The result contains the gateway request ID, row ID, stages, attempt count
  and last observed upstream HTTP status, even when a later retry never
  receives a response. It never contains bodies or headers. Completed runs
  use HTTP `200` for the diagnostic envelope, even when the trace reports a
  failure. Unlisted selectors are not copied into diagnostics or telemetry.
  Usage reaches owner activity and bound account drain as `owner_probe`,
  never a scoped key's cap. Unlisted models use a fixed label and match quota
  scopes by digest. Their private window IDs are opaque, not provider strings.
- `PUT /admin/api/probe-presets` takes the same probe object plus a `name`
  and saves it without doing inference. `GET /admin/api/probe-presets?model=…`
  lists its metadata; `POST /admin/api/probe-presets/replay` with
  `{ "model": "openai/gpt-5", "name": "hello" }` runs the saved recipe.
  `DELETE /admin/api/probe-presets?model=…&name=…` removes it. A preset binds
  to the saved credential generation: replacing it with another account or
  API key does not silently retarget the recipe. The owner-only
  `auth-gateway.probes.sqlite` database stores up to 64 recipes of at most
  64 KiB each after serialization. Presets accept self-contained text,
  local function definitions and tool choices, and ordinary inference
  options. They reject headers, credentials, and session and replay fields.
  Known bearer material is rejected in literal, base64,
  base64url, URL-encoded, and hex forms. Arbitrary free text cannot be
  guaranteed secret-free: use test prompts, not private transcripts.

#### Protocol fidelity and limits

Send `Authorization: Bearer <gateway token>` on all four chat routes. For Anthropic SDKs, configure a bearer auth token (for example `authToken` in the TypeScript SDK) and a base URL without `/v1`; an SDK-supplied `x-api-key` alone does not authenticate to the gateway.

| Ingress | Round trips and limits |
|---|---|
| Messages | Signed and redacted thinking can be replayed with its corresponding tool use/results when the gateway verifies its provenance. Server-side fallback markers are not bridged, so only the first reasoning segment is returned. Structured output (`output_config.format` / `output_format`) is rejected. `disable_parallel_tool_use` is forwarded for Anthropic upstreams when tools are available. |
| Chat Completions | Text, compatible `reasoning_content`, and the Gemini tool signature extension can round-trip. That reasoning field cannot replay Claude's opaque signatures/redacted blocks or OpenAI encrypted reasoning items. Audio/file/refusal content parts outside the assistant output channel are not supported; non-data image URLs are rendered as text instead of fetched. Logprobs and request controls `seed`, `logit_bias`, `user`, and `response_format` are not applied. |
| Responses | Send full context, including encrypted reasoning items and typed tool items when present. `store: true` and `previous_response_id` are rejected; this doesn't prevent the provider adapter's own internal chaining. Image file references in tool results require a Responses upstream. Output annotations, output images and Claude redacted thinking are not bridged; tool-result refusal parts replay as text. |
| Pi-native | Canonical signed/replay data and safe terminal diagnostics are retained. Credential row IDs, internal error classification text, and fallback-credit handles are not returned. A recognized provider safety stop has an assistant message even in non-streaming mode; transport errors still return classified HTTP errors. A thrown stream without a terminal message gets a synthesized error. |

The gateway only replays Claude signed/redacted thinking and opaque Responses reasoning it observed on the same gateway, account, and resolved upstream route. It checks the adapter's actual endpoint and wire model or deployment, including OpenRouter's Responses routing, on every credential attempt. On official Anthropic endpoints a bundled public alias can match its known dated snapshot; matching a model family alone is not sufficient. Unverified history is removed before dynamic wrappers such as Factory Droid select an inner adapter. The gateway stores bounded in-memory receipt digests, not transcripts or credentials. Missing receipts, restarts, eviction, and route or account changes drop opaque history. Ordinary text, Responses summaries, and tool history remain available.

Google adapters keep their existing same-model thought-signature replay only for native Gemini wire IDs declared in the bundled catalog, including known effort variants. Antigravity Claude and unknown wire IDs drop unverified signatures even when they use the same Cloud Code Assist protocol.

Messages returns native `stop_reason`/`stop_sequence`/`stop_details`. Chat Completions returns `refusal` plus `finish_reason: content_filter` for refusals; Responses returns refusal items and distinguishes `incomplete_details.reason: content_filter` from `max_output_tokens`. Chat choices and Responses terminal envelopes include `stop_details` and the matched `stop_sequence` when known as NeoPi extensions. `stop_details` never includes fallback credit tokens or frozen requests. A provider that does not report the matched delimiter cannot supply it through the gateway.

The resolved provider still owns its request capabilities. Parallel-tool controls are currently only applied by the Anthropic Messages adapter; the OpenAI ingress spelling maps to the same control when routing to that adapter. Effort is fitted to the target model, unsupported sampling parameters may be stripped, and Cursor uses the external tool executor. Scoped caller options cannot set provider headers, identity, billing tier, cache retention or WebSocket preference. Pi-native cannot enable server-owned callbacks, live steering, or fallback redemption; unknown fields are ignored. Gateway ingress is HTTP/SSE, not a WebSocket endpoint. Cross-model/provider and known cross-account signature protections still apply; a successful text turn alone does not demonstrate lossless signed replay after account rotation.

### Sharing individual accounts with NeoProxy

Connect NeoProxy to the gateway URL and its **gateway bearer**, not the broker URL or broker bearer. The gateway performs inference on NeoProxy's behalf; no provider access token, API key, real refresh token, raw usage payload, or account email is included in this interface.

Scoped client tokens cannot enumerate or select these gateway-wide accounts; both operations require the gateway bearer. Ordinary scoped-client inference retains its configured model and account restrictions.

`GET /v1/neoproxy/accounts` answers `{"object":"list","data":[{"id":"42","provider":"opencode-go","label":"opencode-go account 42","models":["opencode-go/provider-model-id"],"state":"healthy","windows":[]}]}`. IDs are the string form of the broker's durable credential row ID and survive normal OAuth refresh. Each account's model IDs are provider-qualified entries from `/v1/models`, filtered by discovered per-account model access when available. Disabled providers, deleted/disabled credentials, and rows without a usable stored credential are omitted. The gateway revalidates the broker snapshot before enumeration and dispatch, so a cached credential cannot keep a removed account serving.

Each native window has `kind` (the provider's normalized limit ID), `known`, optional `used` (a fraction clamped to 0–1), and optional `resetsAt` (epoch milliseconds). Only the exact account's native report supplies these values. Unreported or stale usage has no `used` value; an empty `windows` array does **not** mean unlimited usage or prove the absence of a five-hour window. Account-level blocks appear as `state: "blocked"`; model-scoped eligibility and quota checks still run at dispatch.

Send `X-Neopi-Credential-Id: 42` on Chat Completions, Responses, Messages, pi-native, or a supported modality request to select exactly that active credential. Its provider must match the selected model, and known model entitlements must allow it. The gateway refreshes the same OAuth row through the broker on expiry or authentication recovery. It never falls through to a sibling, runtime key, environment key, or another provider when a pin fails. Invalid selectors return `400`; unknown, removed, disabled, mismatched, blocked, or unentitled selections return a wire-format permission error before provider traffic. A provider failure after dispatch retains the existing provider error envelope. The private selector is consumed by the gateway and is not forwarded upstream.

Requests without the selector retain the gateway's existing credential precedence and sibling-rotation behavior. Credential-pinned requests use separate storage-affinity identities so they do not repin an ordinary session that supplied the same cache key. A listener with no configured bearer (`--no-auth`) rejects the account endpoint and selected-account inference with `401`, even when the caller supplies an arbitrary bearer.


`idleTimeout` on the underlying `Bun.serve` is set to `255 s` so long thinking-budget calls do not get killed by Bun’s default idle timeout.

## Usage cache: server-side 5-min jitter + client-side 15 s single-flight

Two layers cache provider usage. On the broker, `GET /v1/usage?provider=anthropic` fetches only that provider's credentials; omitting `provider` returns the complete aggregate. Clients can also reuse an existing aggregate fetch, as described below.

### Server-side cache (broker `AuthStorage`)

`AuthStorage` caches successful per-credential `UsageReport`s in the broker's SQLite store with a **5-minute TTL and ±25 % jitter** to stagger upstream probes. Cached good values are retained for 24 hours after their last successful fetch (`fetchedAt`). On fetch failure, providers normally retain the last-good report and apply a short jittered cooldown (default 10 s); a provider can override this policy. Repeated failures never extend the 24-hour window: past it, the account reports no usage until a fetch succeeds. Definitive auth failures (a thrown 401/403 from the usage provider) purge stale usage, and explicit invalidation does not replay invalidated last-good data.

Constants: `USAGE_REPORT_TTL_MS = 5 * 60_000` in `packages/ai/src/auth/sqlite-credential-store.ts`; `USAGE_LAST_GOOD_RETENTION_MS = 24 * 60 * 60_000` and `USAGE_FAILURE_BACKOFF_MS = 10_000` in `packages/ai/src/auth/usage-cache.ts`. Fetch policy is in `packages/ai/src/auth/usage.ts`.

### Client-side single-flight (`RemoteAuthCredentialStore`)

`RemoteAuthCredentialStore` coalesces concurrent usage calls by provider and caches each result for **15 s** in memory. `getUsageReport(provider, credential)` requests only that provider; unscoped `fetchUsageReports()` requests the full aggregate. A fresh or in-flight aggregate can serve a provider lookup, but a provider-only result never stands in for the aggregate.

- `USAGE_CACHE_TTL_MS = 15_000` (`packages/ai/src/auth-broker/remote-store.ts`).
- Calls in the same scope share one in-flight promise; a per-caller `AbortSignal` is **raced** against it, not threaded into it, so one caller’s abort never cancels a peer’s request.
- On fetch failure the error is logged and `null` is cached for 15 s in that scope, so sequential callers do not immediately retry a failed broker. A per-credential lookup may still use a fresh client-observed header overlay.
- Fresh provider response-header hints are overlaid on matching reports for up to 15 s.

The client window is shorter than the broker's per-credential cache. Older brokers ignore `provider`; clients filter their replies correctly, but avoiding unrelated-provider latency requires upgrading the broker.

Session startup calls `authStorage.keys.prefetchUsage(provider, sessionId, options)` to overlap required usage reads with tool/context loading. This uses the selector's eligibility rules without selecting an account, advancing round-robin order, or establishing a session pin; normal request-time selection remains authoritative.

## Client snapshot cache

`discoverAuthStorage()` delegates to `packages/ai/src/auth-broker/discover.ts`, which persists the initial live snapshot and later broker-sourced full snapshots to `~/.omp/cache/auth-broker-snapshot.enc` by default. The file is AES-256-GCM encrypted with SHA-256 of the resolved broker bearer token (whether from env, config, or file) and authenticated with the broker URL and cache format metadata. Changing the token or URL makes the cache unreadable. Writes are atomic with mode `0600`.

Freshness is anchored to `snapshot.generatedAt`, not local write time. Default TTL is 1 h (`OMP_AUTH_BROKER_SNAPSHOT_TTL_MS`); `0` disables cache reads and writes. A fresh cache is used immediately without a blocking revalidation or startup request budget. `RemoteAuthCredentialStore` then synchronizes through SSE/long polling in the background, so one-shot commands are not guaranteed to observe changes made after the cache was written. Revocation of the broker token surfaces through that background path rather than necessarily failing cached startup. Expired OAuth access tokens still require the broker refresh endpoint.

If the broker is down at boot and a fresh cache exists, startup succeeds from the cache. If the cache is missing, expired, corrupt, incompatible, written for another URL, or encrypted with another token, startup requires a live snapshot. Interactive omp fails at once when that fetch fails. Every other host (CLI and print-mode commands, SDK `discoverAuthStorage` unless `retryUnreachableBroker: false`) retries a connection failure (including one that drops mid-response), timeout, or 5xx/408/429 answer with backoff (0.5 s doubling to 8 s) for up to 30 s, so a broker restart or a short network outage does not fail the run; any other answer, such as a 401 for a revoked token or a malformed snapshot, fails at once. On the first retry the CLI prints `Waiting for auth broker at <url> …` to stderr; SDK hosts get each retry through `onBrokerRetry`. A broker switched mid-session through settings gets no retries: the first failure keeps the current store. Startup never silently opens the local credential store instead.

## Client account pools

Broker clients can restrict which broker credentials they see by setting `OMP_AUTH_BROKER_ACCOUNT_POOL_FILE` to a JSON file. Each key is a provider ID (or `"*"`, see below); each value is a rule for that provider's credentials:

```json
{
	"anthropic": ["email:alice@example.com|org:org-team"],
	"openai-codex": []
}
```

An array lists exact `identityKey` values from the broker snapshot protocol. `identityKey` is the token-free identity field already carried by each authenticated `/v1/snapshot` credential entry. Operator tooling should project only `provider` and `identityKey`; it must not retain or print the accompanying credential payload. A dedicated account-listing CLI is intentionally outside this routing feature's scope.

| Value                                             | OAuth accounts visible                                                                   | API keys visible             |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------- | ---------------------------- |
| `["id", …]`                                       | only exact identity matches, including organization/workspace qualifiers; `[]` hides all | yes                          |
| `true`                                            | all                                                                                      | yes                          |
| `false`                                           | none                                                                                     | no                           |
| `{ "accounts"?: ["id", …], "apiKeys"?: boolean }` | `accounts` as with the array form; omitted means all                                     | `apiKeys`; omitted means yes |

Providers without their own key follow the `"*"` rule, and with no `"*"` key they are unrestricted. `"*": false` turns the file into an allow-list: only listed providers are visible, OAuth and API keys alike. For example, this exposes one Codex account and OpenRouter API keys, and nothing else:

```json
{
	"*": false,
	"openai-codex": { "accounts": ["account:acct-123"], "apiKeys": false },
	"openrouter": true
}
```

SDK hosts can supply the same rules as `accountPool` in `discoverAuthStorage()` or `RemoteAuthCredentialStore` (a `Set` of identities, or `{ accounts?: Set, apiKeys?: boolean }`, keyed by provider or `"*"`). An explicit programmatic pool takes precedence over the environment file.

The file is parsed once when broker-backed auth storage starts. An unreadable file, malformed JSON, or invalid entry aborts initialization rather than silently broadening the pool. Full snapshots, SSE updates, refresh responses, and aggregate usage are filtered consistently. For a provider whose OAuth accounts or API keys are restricted, aggregate reports are returned only when they can be attributed to a visible OAuth identity; reports attributable only to an API key or lacking matching identity metadata fail closed. The encrypted snapshot cache remains a raw broker snapshot so trusted processes sharing that cache can apply different pools.

Where the pool applies decides what it protects:

- **Direct broker clients:** a **trusted-client routing policy, not an authorization boundary**. The client holds the broker bearer token, receives raw broker responses before applying its local view, and can call broker endpoints directly.
- **Clients of `omp auth-gateway serve`:** the pool runs inside the gateway process, and the gateway's clients hold only the gateway token. Credentials the pool hides are not in the gateway's credential view, so its routes cannot list, use, or report them. For those clients the pool is the effective boundary, provided they cannot read the gateway host's environment, the pool file, or the broker token.

Use server-side broker authorization, not account pools, when a process holding the broker token must be prevented from retrieving other credentials.

### Per-agent and per-session pools

A process-wide pool decides which accounts a client sees; a session pool narrows one session further with the same identity keys, which `omp usage accounts` lists for every OAuth account the process sees (with organization names and no tokens). Set `task.agentAccountPools` to pool a task agent by exact name ([Settings](./settings.md#providers-and-services)), pass `oauthAccountPools` to `createAgentSession()`, or call `authStorage.sessions.restrict(provider, sessionId, identityKeys)` directly. For each listed provider the session authenticates only with visible OAuth accounts in its list: selection, pins, fallback passes, rotation, and saved-reset restores stay inside it, stored, runtime, and environment API keys are never used, and a request fails rather than borrow another account when none can serve. A config key (a `models.yml` `apiKey`, often for a proxy `baseUrl`) also fails a pooled request, so no pooled OAuth token is sent to that endpoint. An empty list allows no account. Saved resets about to expire are still salvaged on every account, pooled or not, because salvage serves the account that holds the reset. A session created with `oauthAccountPools` enforces its pools on every key lookup through its model registry, whatever provider session id the lookup carries (title generation, skill compression, advisors, and subagents it spawns without their own entry); a lookup with no session id resolves under the session's own id. It lifts its pools when it is disposed, or, when a run outlives the dispose deadline, once that run settles. A direct `restrict` caller passes the lease that `restrict` returned to `authStorage.sessions.unrestrict(provider, sessionId, lease)` once that session ends; a lease never lifts a restriction installed on the same session since. `authStorage.sessions.permits(provider, sessionId, credentialId)` tells whether a stored account may serve a session. Session pools are the same trusted-client routing policy as client pools, not an authorization boundary.

## Logins the broker does not serve

A broker can store a login yet leave it out of every snapshot, e.g. a broker whose version pauses the provider. A broker-only client would report the login as saved and then lose it on the next snapshot or restart. Broker clients detect this: after each upload they re-read the snapshot, and when none of the provider's rows come back (`AuthBrokerUnservedProviderError`) the login is saved in this machine's `agent.db` instead and the provider is recorded there. From then on that provider's logins are read, refreshed, and logged out locally, in every process on the machine; the broker's rows for it are ignored. Logging out of the provider's last local login clears the record, so the next login tries the broker again (for example after the broker is upgraded). Locally kept logins refresh in the client process without the cross-process refresh lease and report no usage through the broker.

## Operator opt-in

Broker-backed credential storage is **off** unless `OMP_AUTH_BROKER_URL` (or `auth.broker.url` in the agent's `config.yml`/`config.yaml`) is set. SDK discovery delegates through `packages/coding-agent/src/session/auth-broker-config.ts` to the shared `pi-ai` resolver and selects `RemoteAuthCredentialStore` (inside `HybridAuthCredentialStore`) instead of local SQLite. Runtime/config/env key overrides still participate in the normal credential ladder; selecting broker storage does not make those keys remote.

### Environment variables

| Variable                            | Purpose                                                                                                                                                                                               | Required when                                                                                                             |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `OMP_AUTH_BROKER_URL`               | Base URL of the remote auth-broker (e.g. `https://broker.tailnet:8765`). Selecting this puts the client in broker mode — local SQLite holds only [logins the broker does not serve](#logins-the-broker-does-not-serve).                                                    | Any time the omp client should resolve credentials through a broker (and required by `omp auth-gateway serve`).           |
| `OMP_AUTH_BROKER_TOKEN`             | Bearer token used for every broker endpoint except `/v1/healthz`.                                                                                                                                     | When `OMP_AUTH_BROKER_URL` is set and no token is available from `auth.broker.token` or `<config-dir>/auth-broker.token`. |
| `OMP_AUTH_BROKER_SNAPSHOT_TTL_MS`   | Freshness window for the encrypted local snapshot cache. Default `3600000` (1 h); `0` disables cache reads and writes.                                                                                | Optional in broker mode.                                                                                                  |
| `OMP_AUTH_BROKER_SNAPSHOT_CACHE`    | Path override for the encrypted local snapshot cache. Default `~/.omp/cache/auth-broker-snapshot.enc` (or XDG cache equivalent).                                                                      | Optional in broker mode.                                                                                                  |
| `OMP_AUTH_BROKER_ACCOUNT_POOL_FILE` | JSON file of per-provider visibility rules for broker credentials (OAuth `identityKey` lists, API-key toggle, `"*"` default for unlisted providers). Parsed once; invalid files abort initialization. | Optional in broker mode.                                                                                                  |

Resolution order in `resolveAuthBrokerConfig()`:

1. `OMP_AUTH_BROKER_URL` env (else `auth.broker.url` from `config.yml`, resolved through `resolveConfigValue`);
2. `OMP_AUTH_BROKER_TOKEN` env (else `auth.broker.token` from `config.yml`, else `<config-dir>/auth-broker.token`);
3. URL set but no token resolvable → hard error pointing at the token file path.

The gateway uses the same broker URL/token resolution and account-pool environment file. Its `serve`/`check` commands fetch a live snapshot directly, so the client snapshot-cache path/TTL variables do not affect those commands.

### `config.yml` keys

| Key                     | Default | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ----------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `auth.broker.url`       | unset   | Same as `OMP_AUTH_BROKER_URL`; env wins. Hidden from the settings UI. Values are resolved as a literal, an environment variable name, or `!<shell command>` to use trimmed stdout.                                                                                                                                                                                                                                                                         |
| `auth.broker.token`     | unset   | Same as `OMP_AUTH_BROKER_TOKEN`; env wins. Values are resolved the same way.                                                                                                                                                                                                                                                                                                                                                                               |
| `auth.accountPolicies`  | `[]`    | Per-account OAuth routing rules: `provider`, identity selector `account` (`email`, `accountId`, `projectId`, optional `orgId`), optional `priority`, `reservePct` (0–100) and `reclaimAbovePct`. With `reclaimAbovePct` (above the account's effective reserve, at most 100), sessions automatically pinned to a lower-priority account move back on their next request once this account has that much quota left; explicitly chosen accounts never move. |
| `retry.usageReservePct` | `10`    | Default protected remaining-quota percentage when an account has no `reservePct` override.                                                                                                                                                                                                                                                                                                                                                                 |

Broker connection values come from the agent's main config file, not project settings. Account policies/reserve use effective settings (including project/explicit config layers). Long-lived SDK sessions follow policy changes and can replace the credential store in place when effective broker settings change; failed changes leave the current store active.

#### How sessions choose and keep an account

When a provider has account policies, OMP ranks its accounts whenever it selects or reconsiders one (not on every request: a warm explicit pin, or a sole account, skips ranking). In order, an account loses when it is blocked (hit a limit), outside a required plan, past its renewable allowance, or inside its reserve; then Codex accounts with an untouched 5-hour window are preferred, accounts whose 5-hour window is at least 85% used fall back, and then higher `priority` wins. Within one priority, accounts with a usage report beat accounts whose report could not be fetched. Ties go to the account whose quota would otherwise expire unused soonest. So `priority` orders healthy accounts, including one whose usage report is momentarily missing; it does not override blocks, reserve or the other checks before it. Reserve, spent allowance and the hot-window check need a usage report, so an account without one is held to them again once its report returns; blocks apply either way.

That ranking picks the account for a **new** session. A running session remembers the account it used last (its pin) and keeps it while the pin is warm, so the provider's prompt cache and signed reasoning stay valid:

- Anthropic pins go cold after an hour without a request; other providers' pins stay warm indefinitely. A cold or blocked pin re-ranks.
- A warm automatic pin moves away from a bad account: when the pinned account enters its reserve and another account is measured outside its own reserve, or when its allowance is spent and an unblocked sibling still has allowance.
- A warm automatic pin moves back to a recovered account only through `reclaimAbovePct`: when the sibling the ranking would pick next has a higher `priority` than the pinned account and has at least its `reclaimAbovePct` left. This is checked on every request, against the quota the provider counts for the requested model (for Anthropic, the shared windows plus that model family's own; an account whose plan includes no usage, such as a usage-billed Enterprise seat, is measured by its Extra Usage spend limit instead), from a usage report refreshed about every five minutes; while a usage fetch fails, the last good report stands in. Without `reclaimAbovePct`, new sessions use the recovered account and running ones stay where they are until one of the cases above applies.
- An account the user chose explicitly for a session is never moved by ranking, reserve or reclaim. It is still skipped while blocked, after a failed token refresh, or when it fails a required plan check; the session then falls through to a sibling.
- Pins are saved with the session. A resumed session restores its pin with its original last-use time, and subagents start on their parent's pins. When a parked subagent is revived in the same session, its saved pin wins over the parent's automatic affinity; an explicit parent pin still wins, subject to the child's account pool.

### Token files

| Path                              | Owner                                                                  | Mode                                |
| --------------------------------- | ---------------------------------------------------------------------- | ----------------------------------- |
| `<config-dir>/auth-broker.token`  | `omp auth-broker token` or `serve`                                     | `0600`; new parent directory `0700` |
| `<config-dir>/auth-gateway.token` | `omp auth-gateway token` or `serve` (serve skips it under `--no-auth`) | `0600`; new parent directory `0700` |
| `<config-dir>/auth-gateway.runtime.json` | `omp auth-gateway serve` while it listens (no secret; removed on clean shutdown) | `0600` |

`<config-dir>` is `getConfigRootDir()`: `~/.omp/` by default, respecting `PI_CONFIG_DIR` and the active profile (`~/.omp/profiles/<name>/` for the default profile layout). Creating a token does not tighten permissions on an already-existing parent directory.

## Interaction with the local API-key resolution order

The broker owns credentials written on its host or uploaded through its API. The standard credential ladder in [models.md](./models.md) is preserved:

- `AuthStorage.keys.setConfig()` / `.removeConfig()` / `.clearConfig()` manage config keys. An explicit `models.yml` `apiKey` beats stored OAuth **without** overriding `--api-key`; `setConfig(..., { fallback: true })` instead ranks a default key reference below stored OAuth and `/login` keys. The gateway deliberately ignores local model-config overrides.

## See also

- [`secrets.md`](./secrets.md) — secret obfuscation around tokens that _do_ leak through (e.g. `OMP_AUTH_BROKER_TOKEN` in shell output).
- [`models.md`](./models.md) — provider auth resolution order; the broker supplies the stored-credential layers.
- [`environment-variables.md`](./environment-variables.md) — full env reference including `OMP_AUTH_BROKER_URL` / `OMP_AUTH_BROKER_TOKEN`.
