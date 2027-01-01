# @oh-my-pi/browser-relay

The **NeoPi** extension adds a Chrome side panel for sessions and lets Eval drive existing tabs, including logged-in sessions, without relaunching Chrome with a remote debugging port.

The extension's native host binds an OS-assigned loopback port and publishes it for local terminal clients to discover. The relay translates CDP to `chrome.debugger`.

Sidebar-owned chats carry browser commands on the same native messaging port as chat. Their native host gives NeoPi a per-chat loopback CDP endpoint on an OS-assigned port. Existing terminal sessions joined through collab keep their own browser configuration.

## Setup

1. Run `npi browser-relay install` to write the unpacked extension and register its native host. In `chrome://extensions`, enable Developer mode, choose _Load unpacked_, and select the printed folder. The host admits the extension IDs of registered folders. The release ZIP alone does not register a host.
2. Review the permissions before enabling the extension. It can access all sites, capture visible tabs, and inject the overlay used by Teach and element picking. Native messaging connects the panel to NeoPi; the extension also uses notifications, offscreen documents and local storage. This is broader access than the earlier relay. Do not load it into a profile you do not want NeoPi to control.
3. Click NeoPi in the toolbar or press Cmd+E (Ctrl+E outside macOS) to open the panel. Start a new session in a directory or attach to a terminal session that is hosting a collab room (`/collab`, or set `collab.autoStart` to `control`). The panel can send screenshots and element picks, record workflows with Teach, and schedule saved shortcuts even while the panel is closed. A panel session's browser is your Chrome alone: every tab Eval's `browser.open` opens (subagents' included) appears in your window, and NeoPi never starts a browser of its own there.
4. To drive Chrome from Eval outside the panel, opt in one of two ways:
   - **Per call** — pass `app: "relay"` to `browser.open(...)` in Eval. Works without any setting and persists nothing: the configured default for every other call and session stays whatever it already was.
   - **As the default** — `npi config set browser.relay true` makes the relay the default for **every top-level session using this profile, in every project** (project-level settings, `PI_BROWSER_RELAY`, and an explicit `app` choice still take precedence). Any such session's ordinary `browser.open(...)` call will then drive your real browser, including `npi -p` runs and other background sessions you aren't watching; without `target` such a call opens its own background tab in your logged-in profile. Subagents skip the default (and `PI_BROWSER_RELAY=1`) and reach the relay only with `app: "relay"`.

That's it: nothing needs starting. The relay is up whenever Chrome runs with the extension, and the extension badge shows **on** while it is. A relay served by an older NeoPi keeps running across `npi update`; the first browser call from a newer NeoPi asks it to restart, and Chrome starts the next native host from the installed NeoPi. To drive your browser from NeoPi on another machine, forward the discovered local port with SSH and set `browser.relayUrl` on the remote machine.

`target` borrows a specific tab by target ID or URL/title substring; without it, NeoPi opens its own tab in the background, leaving your selected tab and focus alone, and closes it when the Eval tab handle is closed. Tabs NeoPi is **actively driving** are gathered into a per-window **"NeoPi" tab group** (cyan) — released when NeoPi lets go of the tab and dissolved on disconnect; the rest of your tabs, pinned tabs, tabs in your own groups, and tabs you drag out are left alone.

### Updates

Use `npi browser-relay install --dir <folder>` to register a custom unpacked directory. Its path determines its extension ID. Registered builds can reload when idle. A change that expands access requires explicit installation; review the new permissions before enabling it.

## Development

- `bun run build` (after `bun install --frozen-lockfile` at the repository root) bundles the extension into `dist/extension/`, zips it for GitHub releases, and regenerates the CLI's embedded copy, `packages/coding-agent/src/tools/browser/relay/extension.generated.json`.
- That copy is generated, not committed. `bun install` (root `prepare`) writes it for source checkouts; run `bun run gen:relay-extension` after changing the extension, and the next `npi` launch rewrites registered extension folders. Binary and npm builds embed a fresh build themselves. A checkout without it still starts; only `npi browser-relay install`/`sync` fail, naming the command.
- `bun scripts/smoke.ts [relay-url] [target-substring]` — end-to-end smoke replicating NeoPi's supervisor + tab-worker double-connection pattern against a live relay.

## Limitations

- `chrome://`, DevTools, Web Store, and other-extension pages are not attachable and are hidden from the agent.
- Chrome shows its "is debugging this browser" infobar while any tab is attached; dismissing it detaches that tab until it navigates again.
- A tab with DevTools open can't be attached (one debugger per tab — the constraint the relay multiplexes around for its own clients).
- Chrome may refuse debugging because of another debugger or an extension frame. NeoPi reports the refusal without removing or hiding another extension’s content. Close the conflicting UI yourself before retrying.
- The relay binds only to loopback. Treat access to its endpoint as access to your logged-in browser.
