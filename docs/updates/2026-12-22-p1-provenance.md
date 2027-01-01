# P1 nightly: provenance and recovery receipt

This is the pre-JSX cut only, not the proposed full sync in [the conflict ledger](2026-12-20-upstream-v19.8.6.md). The later trial and its fixes are outside this ancestry. Fork input 75361eeb4bec9f42127729a76d2a501282cf3ed9; signed merge a33d23e1d29fb9decbee4c9f12376c3f716138ac (tree 7f565500cf3fca14d4e21fce2bac73997f21fef3). Recovery tag sync-checkpoints/v19.8.6-pre-jsx-7f565500 in the sync repository. 240 original resolutions. The physical Ctrl+U finding in that ledger was subsequently withdrawn: Tern's test accelerator sent Super instead of Control; traced Control worked on the parent and later candidate.

[Upstream v19.1.1](https://github.com/can1357/oh-my-pi/releases/tag/v19.1.1) peels to 31ffee513f27a01bba7d4dfbe12bae239cdc646a. P1 includes 243 additional upstream commits through the actual pre-rewrite parent. The prior integrated v19.0.0 endpoint below, not the subsequently moved tag, defines the exclusive boundary. Both registries have 24 distinct endpoints; all 23 earlier ranges remain in order. No glyph shapes changed.

| Integrated version | Exclusive | Inclusive | Star | Active |
| --- | --- | --- | --- | ---: |
| 19.1.1+pre-jsx | 028f1d6b495425022db0a417e4bb134a919cfed3 | 22cf5e8204fd1665b74bc49764faa8721efe917e | gold | 17 |
| 19.0.0 | 679691a78141de0dd6ba1b7a5d5c1b1d7d967a63 | 028f1d6b495425022db0a417e4bb134a919cfed3 | silver | 38 |
| 18.18.8 | 31147f9d1a76608549821c3759f8487b4d66c72d | 679691a78141de0dd6ba1b7a5d5c1b1d7d967a63 | bronze | 43 |
| 18.14.0 | 81e1d8927a3c16cfaff2e9456baa8c060e1e0e9b | 31147f9d1a76608549821c3759f8487b4d66c72d | bronze | 32 |
| 18.10.3 | cb0d5295e5edd48d000c1979e195186ec92aac79 | 81e1d8927a3c16cfaff2e9456baa8c060e1e0e9b | bronze | 26 |
| 18.4.10 | d3a32f6c9e2db84a54741464099422b8f2b2ad51 | cb0d5295e5edd48d000c1979e195186ec92aac79 | bronze | 2 |
| 18.4.9 | 2b023d1b80133c523d66412602d99b5427408395 | d3a32f6c9e2db84a54741464099422b8f2b2ad51 | bronze | 6 |
| 18.4.4+main.20260930 | 5a4dde457446bfb7dc0c41fcc323afdcdbbe2e05 | 2b023d1b80133c523d66412602d99b5427408395 | bronze | 1 |
| 18.4.4+main.20260929 | 7853b4e499936f9dcc13c9b64adb55f6b342aabf | 5a4dde457446bfb7dc0c41fcc323afdcdbbe2e05 | bronze | 9 |
| 18.3.2 | e4151593ace2781d1dc2f06d760301f88af3e9dc | 7853b4e499936f9dcc13c9b64adb55f6b342aabf | bronze | 12 |
| 18.2.11 | 37273117021129e96bd05d8277b140ec3fd61990 | e4151593ace2781d1dc2f06d760301f88af3e9dc | bronze | 16 |
| 18.2.5 | acf943d3c8dc1ed135b42aa33fef4d9d2ff61c9a | 37273117021129e96bd05d8277b140ec3fd61990 | bronze | 4 |
| 18.2.1 | a33cc26824e3c91edd9fa42d681f10dceb4ac2f0 | acf943d3c8dc1ed135b42aa33fef4d9d2ff61c9a | bronze | 17 |
| 18.1.15 | daf07999c2fee9b22edc7bf8fea1fb6272e0df5e | a33cc26824e3c91edd9fa42d681f10dceb4ac2f0 | bronze | 3 |
| 18.1.14 | 5964a0f7649275bcde818f20073193fd032451f2 | daf07999c2fee9b22edc7bf8fea1fb6272e0df5e | bronze | 1 |
| 18.1.10 | 86bf72f52947f62ecaf9bd28e35572812e725a92 | 5964a0f7649275bcde818f20073193fd032451f2 | bronze | 17 |
| 18.1.2 | b8ce33a58911c26bed1d84f0db9a5e2e727c49a2 | 86bf72f52947f62ecaf9bd28e35572812e725a92 | bronze | 3 |
| 18.0.11 | 33cc6b9a043a74e00a157e72ca909272796d8461 | b8ce33a58911c26bed1d84f0db9a5e2e727c49a2 | bronze | 0 |
| 18.0.10 | 6be4a1bec9c53ed9eef33e65a70a060970f30cce | 33cc6b9a043a74e00a157e72ca909272796d8461 | bronze | 6 |
| 18.0.7 | b4e8e856ad40294167679a3f88417c07429fe59b | 6be4a1bec9c53ed9eef33e65a70a060970f30cce | bronze | 0 |
| 18.0.6 | 160ed439ac0df594347e7d7018b813a7ffdb5e81 | b4e8e856ad40294167679a3f88417c07429fe59b | bronze | 5 |
| 18.0.3 | 68874ddd906440da213ff9ee630d6822051ca219 | 160ed439ac0df594347e7d7018b813a7ffdb5e81 | bronze | 3 |
| 18.0.0 | 37eee71978951fccf66b21f7e3e2b74596ac9d74 | 68874ddd906440da213ff9ee630d6822051ca219 | bronze | 33 |
| 17.3.5 | 45e12e5bb758198a920c6070e7e64cb33b21beac | 37eee71978951fccf66b21f7e3e2b74596ac9d74 | bronze | 4 |

### Verification

The earlier signed checkpoint recorded 2,582 passes across 149 selected suites plus 33 Chromium cases, not a full green repository. The 19.0.0 [promotion PR run](https://github.com/PsychedelicShayna/neopi/actions/runs/50991915395) had failures in VCS status, session catalog, browser cancellation and Live timing. These are not results for the P1 branch. No clean-coverage claim is made for either release.

The P1 build ran with Bun 1.4.4. Type-checked coding-agent and tui independently (bun check --no-script --all -p tsconfig.json). Ran 18 suites in separate Bun processes: 514 pass, zero failures or skips. Included command and settings completions, native rendering, four-cohort aging, adoption, scope menus, tray, Bash/Jobs, shell playback, agent hub, settings navigation and status-line configuration.

- packages/coding-agent/test/entry-provenance.test.ts: 3 passed
- packages/coding-agent/test/interactive-mode-tray.test.ts: 13 passed
- packages/coding-agent/test/tray.test.ts: 28 passed
- packages/tui/test/advisor-config.test.ts: 43 passed
- packages/tui/test/advisor-scopes.test.ts: 23 passed
- packages/tui/test/agent-hub-native.test.ts: 18 passed
- packages/tui/test/bash-render.test.ts: 25 passed
- packages/tui/test/chain-config.test.ts: 38 passed
- packages/tui/test/entry-provenance.test.ts: 4 passed
- packages/tui/test/jobs-panel.test.ts: 25 passed
- packages/tui/test/model-picker-native.test.ts: 69 passed
- packages/tui/test/persona-config.test.ts: 67 passed
- packages/tui/test/scope-section.test.ts: 1 passed
- packages/tui/test/settings-list-navigation.test.ts: 5 passed
- packages/tui/test/settings-list.test.ts: 32 passed
- packages/tui/test/settings-prefs-native.test.ts: 83 passed
- packages/tui/test/shell-viz-playback.test.ts: 6 passed
- packages/tui/test/status-line-config.test.ts: 31 passed

A separate real-theme check exercised dark, light and amethyst with Unicode and Nerd Font presets, checking all five semantic colors, ANSI-free plain suffixes and separately styled native spans. Inspected the actual Settings F2 footer in a private 170×50 PTY with copies of the operator settings, model definitions and project config, network isolated. The captures below are cropped rasterizations of the terminal cells. The input/navigation values are unchanged. No symbol preset or private-use outline was added. A live Tern connection, every conditional path, authenticated calls and the full P1 workspace suite were not exercised for this refresh.

![Settings footer before](2026-12-22-markers/before.png)

![Settings footer after](2026-12-22-markers/after.png)

## Stable cutoff

At this refresh, [the latest published non-prerelease](https://github.com/PsychedelicShayna/neopi/releases/tag/v18.10.3%2Bbuild.40993232157.1) is v18.10.3+build.40993232157.1 → 4f821b135cda8a46ab7669c8522f9e58fe4a84d0. [Promotion #1111](https://github.com/PsychedelicShayna/neopi/pull/1111) merged 19.0.0 as 57d93c8c764750aa5784d0ba67d0e922261c0f4e, exactly the previous nightly tree, but its [first release run](https://github.com/PsychedelicShayna/neopi/actions/runs/51087375801) skipped publication after a cancelled Apple Silicon smoke. A branch alone does not move the cutoff.

Both inventories were checked against the receipt: 1,207 unique registry rows; 245 stable and 73 nightly crescents, 17 gold, 38 silver and 243 bronze stars, 591 unmarked. The native label style stays separate from its marker.

## Commands and settings

Evidence keys in these two tables: `P` = fork `a33d23e1d29fb9decbee4c9f12376c3f716138ac`; `U` = integrated upstream `22cf5e8204fd1665b74bc49764faa8721efe917e`; `S` = published `v18.10.3+build.40993232157.1` (`4f821b135cda8a46ab7669c8522f9e58fe4a84d0`). Source paths after those keys are relative to `packages/coding-agent/src/`. `R:line` refers to the matching row in [the previous receipt](2026-12-10-provenance-refresh.md) at P, retaining its fork-point, first-integrated, release and introduction citations; **class here supersedes the old color**. Unmarked means older upstream at the fork point, not unknown. Nightly IDs are absent from both U and S; stable IDs are absent from U. Stars take precedence over shipped status.

| Registry | Nightly | Stable | Gold | Silver | Bronze | Unmarked | Total |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| commands | 10 | 19 | 0 | 1 | 25 | 77 | 132 |
| settings | 27 | 187 | 15 | 35 | 179 | 415 | 858 |

### Commands

`P:slash-commands/builtin-registry.ts:58–79,157–171` assembles 112 primary names and 10 aliases (including hidden ones). The four independently marked subcommands, three bundled custom commands, two SDK extension registrations and one embedded file complete the inventory. `P:modes/interactive-mode.ts:3913–3945,3964–3975,4022–4033` uses extension-supplied metadata and source-gates the bundled file/custom paths; user, project, MCP and dynamically discovered skills are not shipped command IDs. Tool catalog completions share `/tool`. The new upstream range added no command IDs.

`a51a660f79` removed the separate `idioma` hidden alias (R:426). Spanish `/idioma` now uses the `language` ID and its nightly mark, not an additional registry lookup. See `P:slash-commands/builtin-registry.ts:92–129,238–244`, `a33d23e1d2:packages/utils/src/i18n-catalogs/command-tokens.toml:1–9` and `a33d23e1d2:packages/tui/src/autocomplete.ts:567`. Localized presentation, alternate search tags and argument values do not add independent command IDs.

| ID | Class | Evidence |
| --- | --- | --- |
| `add-dir` | unmarked | `P:slash-commands/builtin-lifecycle.ts:1070` (builtin); `U:slash-commands/builtin-lifecycle.ts:760`; R:381 |
| `advisor` | unmarked | `P:slash-commands/builtin-collaboration.ts:325` (builtin); `U:slash-commands/builtin-collaboration.ts:64`; R:382 |
| `advisor restart` | nightly | `P:slash-commands/builtin-collaboration.ts:354–358` (marked subcommand); R:383 |
| `agents` | unmarked | `P:slash-commands/builtin-session.ts:825` (builtin); `U:slash-commands/builtin-session.ts:592`; R:384 |
| `annotate` | bronze (v18.3.2) | `P:extensibility/custom-commands/bundled/annotate/index.ts:352 + extensibility/custom-commands/loader.ts:180` (bundled custom); `U:extensibility/custom-commands/loader.ts:180`; R:385 |
| `autoresearch` | unmarked | `P:autoresearch/index.ts:126 + sdk.ts:3505` (bundled extension); `U:autoresearch/index.ts:125 + sdk.ts:3169`; R:386 |
| `branch` | unmarked | `P:slash-commands/builtin-session.ts:890` (builtin); `U:slash-commands/builtin-session.ts:633`; R:387 |
| `browser` | unmarked | `P:slash-commands/builtin-collaboration.ts:1093` (builtin); `U:slash-commands/builtin-collaboration.ts:506`; R:388 |
| `btw` | unmarked | `P:slash-commands/builtin-lifecycle.ts:591` (builtin); `U:slash-commands/builtin-lifecycle.ts:424`; R:389 |
| `chain` | stable | `P:slash-commands/builtin-collaboration.ts:494` (builtin); `S:slash-commands/builtin-collaboration.ts:293`; R:390 |
| `changelog` | unmarked | `P:slash-commands/builtin-session.ts:657` (builtin); `U:slash-commands/builtin-session.ts:496`; R:391 |
| `chat` | stable | `P:slash-commands/builtin-modes.ts:1142` (builtin); `S:slash-commands/builtin-modes.ts:662`; R:392 |
| `chron` | nightly | `P:slash-commands/builtin-chronicler.ts:143` (builtin); R:393 |
| `cleanse` | bronze (v18.0.0) | `P:slash-commands/builtin-lifecycle.ts:666` (builtin); `U:slash-commands/builtin-lifecycle.ts:466`; R:394 |
| `clear` | unmarked | `P:slash-commands/builtin-lifecycle.ts:382` (builtin); `U:slash-commands/builtin-lifecycle.ts:281`; R:395 |
| `collab` | unmarked | `P:slash-commands/builtin-collaboration.ts:856` (builtin); `U:slash-commands/builtin-collaboration.ts:320`; R:396 |
| `commit` | silver (v19.0.0) | `P:slash-commands/builtin-commit.ts:16` (builtin); `U:slash-commands/builtin-commit.ts:15`; R:397 |
| `compact` | unmarked | `P:slash-commands/builtin-lifecycle.ts:421` (builtin); `U:slash-commands/builtin-lifecycle.ts:301`; R:398 |
| `computer` | unmarked | `P:slash-commands/builtin-modes.ts:1220` (builtin); `U:slash-commands/builtin-modes.ts:647`; R:399 |
| `context` | unmarked | `P:slash-commands/builtin-session.ts:786` (builtin); `U:slash-commands/builtin-session.ts:563`; R:400 |
| `contract` | stable | `P:work-contracts/index.ts:147–149 + sdk.ts:3506` (bundled extension); `S:work-contracts/index.ts:93 + sdk.ts:2917`; R:401 |
| `copy` | unmarked | `P:slash-commands/builtin-collaboration.ts:1180` (builtin); `U:slash-commands/builtin-collaboration.ts:576`; R:402 |
| `debug` | unmarked | `P:slash-commands/builtin-lifecycle.ts:719` (builtin); `U:slash-commands/builtin-lifecycle.ts:514`; R:403 |
| `defer` | stable | `P:slash-commands/builtin-neopi.ts:494` (builtin); `S:slash-commands/builtin-neopi.ts:226`; R:404 |
| `delete` | bronze (v18.2.1) | `P:slash-commands/builtin-lifecycle.ts:410` (builtin); `U:slash-commands/builtin-lifecycle.ts:292`; R:405 |
| `dirs` | unmarked | `P:slash-commands/builtin-lifecycle.ts:1146` (builtin); `U:slash-commands/builtin-lifecycle.ts:821`; R:406 |
| `dump` | unmarked | `P:slash-commands/builtin-collaboration.ts:758` (builtin); `U:slash-commands/builtin-collaboration.ts:232`; R:407 |
| `effort` | bronze (v18.10.3) | `P:slash-commands/builtin-modes.ts:1516` (builtin); `U:slash-commands/builtin-modes.ts:851`; R:408 |
| `exit` | unmarked | `P:slash-commands/builtin-lifecycle.ts:1159` (builtin); `U:slash-commands/builtin-lifecycle.ts:830`; R:409 |
| `export` | unmarked | `P:slash-commands/builtin-collaboration.ts:702` (builtin); `U:slash-commands/builtin-collaboration.ts:181`; R:410 |
| `extended-context` | bronze (v18.0.0) | `P:slash-commands/builtin-modes.ts:1168` (builtin); `U:slash-commands/builtin-modes.ts:620`; R:411 |
| `extensions` | unmarked | `P:slash-commands/builtin-session.ts:813` (builtin); `U:slash-commands/builtin-session.ts:582`; R:412 |
| `fast` | unmarked | `P:slash-commands/builtin-modes.ts:921` (builtin); `U:slash-commands/builtin-modes.ts:508`; R:413 |
| `force` | unmarked | `P:slash-commands/builtin-control.ts:99` (builtin); `U:slash-commands/builtin-control.ts:44`; R:414 |
| `force:` | unmarked | `P:slash-commands/builtin-control.ts:104` (aliases of /force); `U:slash-commands/builtin-control.ts:47`; R:415 |
| `forget-approvals` | bronze (v18.14.0) | `P:slash-commands/builtin-control.ts:231` (builtin); `U:slash-commands/builtin-control.ts:122`; R:416 |
| `fork` | unmarked | `P:slash-commands/builtin-session.ts:902` (builtin); `U:slash-commands/builtin-session.ts:643`; R:417 |
| `fresh` | unmarked | `P:slash-commands/builtin-lifecycle.ts:360` (builtin); `U:slash-commands/builtin-lifecycle.ts:259`; R:418 |
| `git` | bronze (v18.0.6) | `P:slash-commands/builtin-session.ts:836` (builtin); `U:slash-commands/builtin-session.ts:601`; R:419 |
| `goal` | unmarked | `P:slash-commands/builtin-modes.ts:624` (builtin); `U:slash-commands/builtin-modes.ts:335`; R:420 |
| `green` | unmarked | `P:extensibility/custom-commands/bundled/ci-green/index.ts:48 + extensibility/custom-commands/loader.ts:168` (bundled custom); `U:extensibility/custom-commands/loader.ts:168`; R:421 |
| `guided-goal` | unmarked | `P:slash-commands/builtin-modes.ts:700` (builtin); `U:slash-commands/builtin-modes.ts:361`; R:422 |
| `handoff` | unmarked | `P:slash-commands/builtin-lifecycle.ts:503` (builtin); `U:slash-commands/builtin-lifecycle.ts:349`; R:423 |
| `hotkeys` | unmarked | `P:slash-commands/builtin-session.ts:701` (builtin); `U:slash-commands/builtin-session.ts:525`; R:424 |
| `hub` | bronze (v18.1.2) | `P:slash-commands/builtin-session.ts:863` (builtin); `U:slash-commands/builtin-session.ts:623`; R:425 |
| `init` | unmarked | `P:task/commands.ts:15,39–51` (embedded file); `U:task/commands.ts:13`; R:427 |
| `irc` | stable | `P:slash-commands/builtin-session.ts:879` (builtin); `S:slash-commands/builtin-session.ts:635`; R:428 |
| `issue` | stable | `P:slash-commands/builtin-lifecycle.ts:635` (builtin); `S:slash-commands/builtin-lifecycle.ts:507`; R:429 |
| `jobs` | unmarked | `P:slash-commands/builtin-session.ts:456` (builtin); `U:slash-commands/builtin-session.ts:335`; R:430 |
| `join` | unmarked | `P:slash-commands/builtin-collaboration.ts:1032` (builtin); `U:slash-commands/builtin-collaboration.ts:449`; R:431 |
| `kernel` | stable | `P:slash-commands/builtin-neopi.ts:822` (builtin); `S:slash-commands/builtin-neopi.ts:449`; R:432 |
| `language` | nightly | `P:slash-commands/builtin-language.ts:22` (builtin); R:433 |
| `launch-profile` | stable | `P:slash-commands/builtin-lifecycle.ts:283` (builtin); `S:slash-commands/builtin-lifecycle.ts:140`; R:434 |
| `leave` | unmarked | `P:slash-commands/builtin-collaboration.ts:1066` (builtin); `U:slash-commands/builtin-collaboration.ts:481`; R:435 |
| `live` | unmarked | `P:slash-commands/builtin-control.ts:152` (builtin); `U:slash-commands/builtin-control.ts:94`; R:436 |
| `live configure` | nightly | `P:slash-commands/builtin-control.ts:172–176` (marked subcommand); R:437 |
| `live model` | stable | `P:slash-commands/builtin-control.ts:161–165` (marked subcommand); `S:slash-commands/builtin-control.ts:90`; R:438 |
| `loadout` | stable | `P:slash-commands/builtin-neopi.ts:733` (builtin); `S:slash-commands/builtin-neopi.ts:378`; R:439 |
| `local` | bronze (v18.14.0) | `P:slash-commands/builtin-session.ts:850` (builtin); `U:slash-commands/builtin-session.ts:612`; R:440 |
| `login` | unmarked | `P:slash-commands/builtin-session.ts:970` (builtin); `U:slash-commands/builtin-session.ts:692`; R:441 |
| `logout` | unmarked | `P:slash-commands/builtin-session.ts:1043` (builtin); `U:slash-commands/builtin-session.ts:745`; R:442 |
| `loop` | unmarked | `P:slash-commands/builtin-modes.ts:720` (builtin); `U:slash-commands/builtin-modes.ts:373`; R:443 |
| `marketplace` | unmarked | `P:slash-commands/builtin-marketplace.ts:133` (builtin); `U:slash-commands/builtin-marketplace.ts:46`; R:444 |
| `mcp` | unmarked | `P:slash-commands/builtin-session.ts:1069` (builtin); `U:slash-commands/builtin-session.ts:768`; R:445 |
| `memory` | unmarked | `P:slash-commands/builtin-lifecycle.ts:730` (builtin); `U:slash-commands/builtin-lifecycle.ts:523`; R:446 |
| `moa` | stable | `P:slash-commands/builtin-collaboration.ts:579` (builtin); `S:slash-commands/builtin-collaboration.ts:337`; R:447 |
| `moa web` | nightly | `P:slash-commands/builtin-collaboration.ts:598–602` (marked subcommand); R:448 |
| `model` | unmarked | `P:slash-commands/builtin-modes.ts:808` (builtin); `U:slash-commands/builtin-modes.ts:413`; R:449 |
| `modelpreset` | bronze (v18.4.9) | `P:slash-commands/builtin-modes.ts:1437` (builtin); `U:slash-commands/builtin-modes.ts:801`; R:450 |
| `models` | unmarked | `P:slash-commands/builtin-modes.ts:765` (hiddenAliases of /roles); `U:slash-commands/builtin-modes.ts:414`; R:451 |
| `monitor` | stable | `P:slash-commands/builtin-control.ts:243` (builtin); `S:slash-commands/builtin-control.ts:131`; R:452 |
| `move` | unmarked | `P:slash-commands/builtin-lifecycle.ts:995` (builtin); `U:slash-commands/builtin-lifecycle.ts:691`; R:453 |
| `neoproxy` | nightly | `P:slash-commands/builtin-neopi.ts:901` (builtin); R:454 |
| `new` | unmarked | `P:slash-commands/builtin-lifecycle.ts:349` (builtin); `U:slash-commands/builtin-lifecycle.ts:250`; R:455 |
| `notice` | stable | `P:slash-commands/builtin-neopi.ts:639` (builtin); `S:slash-commands/builtin-neopi.ts:297`; R:456 |
| `omfg` | unmarked | `P:slash-commands/builtin-lifecycle.ts:651` (builtin); `U:slash-commands/builtin-lifecycle.ts:453`; R:457 |
| `open` | bronze (v18.1.10) | `P:slash-commands/builtin-collaboration.ts:1251` (builtin); `U:slash-commands/builtin-collaboration.ts:637`; R:458 |
| `pause` | unmarked | `P:slash-commands/builtin-control.ts:219` (builtin); `U:slash-commands/builtin-control.ts:112`; R:459 |
| `persona` | stable | `P:slash-commands/builtin-neopi.ts:685` (builtin); `S:slash-commands/builtin-neopi.ts:338`; R:460 |
| `personality` | nightly | `P:slash-commands/builtin-neopi.ts:406` (builtin); R:461 |
| `pin` | bronze (v18.0.0) | `P:slash-commands/builtin-lifecycle.ts:555` (builtin); `U:slash-commands/builtin-lifecycle.ts:394`; R:462 |
| `plan` | unmarked | `P:slash-commands/builtin-modes.ts:550` (builtin); `U:slash-commands/builtin-modes.ts:285`; R:463 |
| `plan-review` | unmarked | `P:slash-commands/builtin-modes.ts:583` (builtin); `U:slash-commands/builtin-modes.ts:306`; R:464 |
| `plugin` | bronze (v18.2.1) | `P:slash-commands/builtin-marketplace.ts:567` (aliases of /plugins); `U:slash-commands/builtin-marketplace.ts:427`; R:465 |
| `plugins` | unmarked | `P:slash-commands/builtin-marketplace.ts:566` (builtin); `U:slash-commands/builtin-marketplace.ts:426`; R:466 |
| `prewalk` | unmarked | `P:slash-commands/builtin-modes.ts:1332` (builtin); `U:slash-commands/builtin-modes.ts:726`; R:467 |
| `providers` | unmarked | `P:slash-commands/builtin-modes.ts:524` (aliases of /setup); `U:slash-commands/builtin-modes.ts:268`; R:468 |
| `proxy` | nightly | `P:slash-commands/builtin-neopi.ts:873` (builtin); R:469 |
| `q` | unmarked | `P:slash-commands/builtin-control.ts:318` (aliases of /quit); `U:slash-commands/builtin-control.ts:133`; R:470 |
| `queue` | unmarked | `P:slash-commands/builtin-modes.ts:748` (builtin); `U:slash-commands/builtin-modes.ts:400`; R:471 |
| `quit` | unmarked | `P:slash-commands/builtin-control.ts:317` (builtin); `U:slash-commands/builtin-control.ts:132`; R:472 |
| `ratchet` | bronze (v18.4.4+main.20260929) | `P:slash-commands/builtin-modes.ts:1294` (builtin); `U:slash-commands/builtin-modes.ts:692`; R:473 |
| `record` | bronze (v18.2.11) | `P:slash-commands/builtin-control.ts:208` (builtin); `U:slash-commands/builtin-control.ts:103`; R:474 |
| `reload-plugins` | unmarked | `P:slash-commands/builtin-marketplace.ts:655` (builtin); `U:slash-commands/builtin-marketplace.ts:490`; R:475 |
| `remove-dir` | unmarked | `P:slash-commands/builtin-lifecycle.ts:1110` (builtin); `U:slash-commands/builtin-lifecycle.ts:792`; R:476 |
| `rename` | unmarked | `P:slash-commands/builtin-lifecycle.ts:915` (builtin); `U:slash-commands/builtin-lifecycle.ts:613`; R:477 |
| `repl` | stable | `P:slash-commands/builtin-neopi.ts:784` (builtin); `S:slash-commands/builtin-neopi.ts:419`; R:478 |
| `restart` | bronze (v18.0.10) | `P:slash-commands/builtin-lifecycle.ts:1166` (builtin); `U:slash-commands/builtin-lifecycle.ts:835`; R:479 |
| `resume` | unmarked | `P:slash-commands/builtin-lifecycle.ts:516` (builtin); `U:slash-commands/builtin-lifecycle.ts:358`; R:480 |
| `retry` | unmarked | `P:slash-commands/builtin-lifecycle.ts:682` (builtin); `U:slash-commands/builtin-lifecycle.ts:479`; R:481 |
| `review` | unmarked | `P:extensibility/custom-commands/bundled/review/index.ts:678 + extensibility/custom-commands/loader.ts:174` (bundled custom); `U:extensibility/custom-commands/loader.ts:174`; R:482 |
| `rewind` | bronze (v18.1.10) | `P:slash-commands/builtin-session.ts:891` (aliases of /branch); `U:slash-commands/builtin-session.ts:634`; R:483 |
| `roles` | nightly | `P:slash-commands/builtin-modes.ts:764` (builtin); R:484 |
| `security` | unmarked | `P:slash-commands/builtin-modes.ts:449` (builtin); `U:slash-commands/builtin-modes.ts:237`; R:485 |
| `session` | unmarked | `P:slash-commands/builtin-session.ts:343` (builtin); `U:slash-commands/builtin-session.ts:248`; R:486 |
| `settings` | unmarked | `P:slash-commands/builtin-modes.ts:461` (builtin); `U:slash-commands/builtin-modes.ts:258`; R:487 |
| `setup` | unmarked | `P:slash-commands/builtin-modes.ts:523` (builtin); `U:slash-commands/builtin-modes.ts:267`; R:488 |
| `shake` | unmarked | `P:slash-commands/builtin-lifecycle.ts:455` (builtin); `U:slash-commands/builtin-lifecycle.ts:320`; R:489 |
| `share` | unmarked | `P:slash-commands/builtin-collaboration.ts:828` (builtin); `U:slash-commands/builtin-collaboration.ts:294`; R:490 |
| `skillful` | bronze (v18.1.10) | `P:slash-commands/builtin-modes.ts:1039` (builtin); `U:slash-commands/builtin-modes.ts:564`; R:491 |
| `skills` | bronze (v18.2.11) | `P:slash-commands/builtin-skills.ts:143` (builtin); `U:slash-commands/builtin-skills.ts:66`; R:492 |
| `slow` | bronze (v18.3.2) | `P:slash-commands/builtin-modes.ts:987` (builtin); `U:slash-commands/builtin-modes.ts:536`; R:493 |
| `sounds` | stable | `P:slash-commands/builtin-control.ts:56` (builtin); `S:slash-commands/builtin-control.ts:14`; R:494 |
| `spawn` | nightly | `P:slash-commands/builtin-agent-launcher.ts:9` (builtin); R:495 |
| `ssh` | unmarked | `P:slash-commands/builtin-lifecycle.ts:293` (builtin); `U:slash-commands/builtin-lifecycle.ts:227`; R:496 |
| `stats` | unmarked | `P:slash-commands/builtin-session.ts:616` (builtin); `U:slash-commands/builtin-session.ts:458`; R:497 |
| `status` | unmarked | `P:slash-commands/builtin-session.ts:814` (aliases of /extensions); `U:slash-commands/builtin-session.ts:583`; R:498 |
| `statusline` | stable | `P:slash-commands/builtin-modes.ts:512` (builtin); `S:slash-commands/builtin-modes.ts:284`; R:499 |
| `subagents` | bronze (v18.14.0) | `P:slash-commands/builtin-session.ts:864` (aliases of /hub); `U:slash-commands/builtin-session.ts:624`; R:500 |
| `switch` | unmarked | `P:slash-commands/builtin-modes.ts:809` (hiddenAliases of /model); `U:slash-commands/builtin-modes.ts:457`; R:501 |
| `tan` | unmarked | `P:slash-commands/builtin-lifecycle.ts:609` (builtin); `U:slash-commands/builtin-lifecycle.ts:440`; R:502 |
| `todo` | unmarked | `P:slash-commands/builtin-session.ts:235` (builtin); `U:slash-commands/builtin-session.ts:210`; R:503 |
| `tool` | stable | `P:slash-commands/builtin-session.ts:712` (builtin); `P:modes/interactive-mode.ts:3964–3975` (tool namespace); `S:slash-commands/builtin-session.ts:512`; R:504 |
| `tools` | unmarked | `P:slash-commands/builtin-session.ts:751` (builtin); `U:slash-commands/builtin-session.ts:534`; R:505 |
| `trace` | bronze (v18.1.2) | `P:slash-commands/builtin-collaboration.ts:729` (builtin); `U:slash-commands/builtin-collaboration.ts:205`; R:506 |
| `tree` | unmarked | `P:slash-commands/builtin-session.ts:959` (builtin); `U:slash-commands/builtin-session.ts:683`; R:507 |
| `unpin` | bronze (v18.18.8) | `P:slash-commands/builtin-lifecycle.ts:573` (builtin); `U:slash-commands/builtin-lifecycle.ts:409`; R:508 |
| `usage` | unmarked | `P:slash-commands/builtin-session.ts:556` (builtin); `U:slash-commands/builtin-session.ts:411`; R:509 |
| `vibe` | unmarked | `P:slash-commands/builtin-modes.ts:604` (builtin); `U:slash-commands/builtin-modes.ts:317`; R:510 |
| `voice` | stable | `P:slash-commands/builtin-modes.ts:890` (builtin); `S:slash-commands/builtin-modes.ts:535`; R:511 |
| `worktree` | bronze (v18.1.10) | `P:slash-commands/builtin-lifecycle.ts:1030` (aliases of /wt); `U:slash-commands/builtin-lifecycle.ts:722`; R:512 |
| `wt` | bronze (v18.1.10) | `P:slash-commands/builtin-lifecycle.ts:1029` (builtin); `U:slash-commands/builtin-lifecycle.ts:721`; R:513 |

### Settings

`P:config/all-settings.ts:7–169` includes placed domains and nested handles. `P:config/settings-ui.ts:38–55,79–133` derives its entries and visibility gates from that same inventory. Rows below include non-UI settings, global-only and conditional entries, the `context.rules` re-export, both Chronicler re-exports, numeric factories (`P:chronicler/settings.ts:8–9`), severity delivery (`P:advisor/settings.ts:16–18`), reset windows (`P:session/settings.ts:1634–1636`) and all generated magic keywords. The inventory compares declarations rather than the rows visible under a particular profile.

The 15 new upstream IDs are the surviving additions in `028f1d6b495425022db0a417e4bb134a919cfed3..22cf5e8204fd1665b74bc49764faa8721efe917e`. The new command-host settings replace the `xd://` device settings under new IDs (`de21c0ac45`; `a33d23e1d2:packages/coding-agent/CHANGELOG.md:664`); `computer.takeover` replaces the old fallback setting with a new mode selector (line 557). Their predecessors are identified below and no longer registered. `tui.completeScrollback` was removed (`6fe5dd0578`, line 666; R:1525); `edit.magic.format` appeared and disappeared inside the range (`009b48e82f`, `e2cc2bb449`). Neither is an active entry. `live.personaDefinitions` is a new fork-only ID since the previous receipt.

| ID | Class | Evidence |
| --- | --- | --- |
| `advisor.activationSet` | stable | `P:advisor/settings.ts:85`; `S:advisor/settings.ts:28`; R:714 |
| `advisor.continueSeverity` | bronze (v18.14.0) | `P:advisor/settings.ts:178`; `U:advisor/settings.ts:66`; R:715 |
| `advisor.delivery.blocker` | nightly | `P:advisor/settings.ts:52`; R:716 |
| `advisor.delivery.concern` | nightly | `P:advisor/settings.ts:51`; R:717 |
| `advisor.delivery.nit` | nightly | `P:advisor/settings.ts:50`; R:718 |
| `advisor.enabled` | unmarked | `P:advisor/settings.ts:71`; `U:advisor/settings.ts:13`; R:719 |
| `advisor.evictStaleResults` | bronze (v18.3.2) | `P:advisor/settings.ts:261`; `U:advisor/settings.ts:151`; R:720 |
| `advisor.immuneTurns` | unmarked | `P:advisor/settings.ts:155`; `U:advisor/settings.ts:43`; R:721 |
| `advisor.maxNotesPerUpdate` | bronze (v18.1.15) | `P:advisor/settings.ts:239`; `U:advisor/settings.ts:129`; R:722 |
| `advisor.reviewInterval` | bronze (v18.4.10) | `P:advisor/settings.ts:218`; `U:advisor/settings.ts:107`; R:723 |
| `advisor.reviewMode` | bronze (v18.4.10) | `P:advisor/settings.ts:199`; `U:advisor/settings.ts:87`; R:724 |
| `advisor.syncBacklog` | unmarked | `P:advisor/settings.ts:139`; `U:advisor/settings.ts:27`; R:725 |
| `archive.enabled` | bronze (v18.10.3) | `P:tools/settings.ts:746`; `U:tools/settings.ts:733`; R:726 |
| `ask.enabled` | unmarked | `P:tools/settings.ts:983`; `U:tools/settings.ts:968`; R:727 |
| `ask.notify` | unmarked | `P:modes/settings.ts:1842`; `U:modes/settings.ts:1511`; R:728 |
| `ask.timeout` | unmarked | `P:modes/settings.ts:1812`; `U:modes/settings.ts:1481`; R:729 |
| `astEdit.enabled` | unmarked | `P:tools/settings.ts:591`; `U:tools/settings.ts:582`; R:730 |
| `astGrep.enabled` | unmarked | `P:tools/settings.ts:578`; `U:tools/settings.ts:570`; R:731 |
| `async.enabled` | unmarked | `P:tools/settings.ts:1095`; `U:tools/settings.ts:1074`; R:732 |
| `async.maxJobs` | unmarked | `P:tools/settings.ts:1108`; `U:tools/settings.ts:1087`; R:733 |
| `async.printWake` | bronze (v18.14.0) | `P:tools/settings.ts:1118`; `U:tools/settings.ts:1097`; R:734 |
| `async.widgets` | bronze (v18.14.0) | `P:tools/settings.ts:1131`; `U:tools/settings.ts:1110`; R:735 |
| `auth.accountPolicies` | bronze (v18.3.2) | `P:config/model-settings.ts:63`; `U:config/model-settings.ts:60`; R:736 |
| `auth.broker.token` | unmarked | `P:config/model-settings.ts:55`; `U:config/model-settings.ts:52`; R:737 |
| `auth.broker.url` | unmarked | `P:config/model-settings.ts:48`; `U:config/model-settings.ts:45`; R:738 |
| `auth.proxy.redeemCodexResetCredits` | nightly | `P:config/model-settings.ts:71`; R:739 |
| `auth.unpausedProviders` | silver (v19.0.0) | `P:config/model-settings.ts:87`; `U:config/model-settings.ts:75`; R:740 |
| `autoResume` | unmarked | `P:modes/settings.ts:78`; `U:modes/settings.ts:35`; R:741 |
| `autocompleteMaxVisible` | unmarked | `P:modes/settings.ts:1483`; `U:modes/settings.ts:1157`; R:742 |
| `autolearn.autoContinue` | unmarked | `P:autolearn/settings.ts:24`; `U:autolearn/settings.ts:24`; R:743 |
| `autolearn.enabled` | unmarked | `P:autolearn/settings.ts:11`; `U:autolearn/settings.ts:11`; R:744 |
| `autolearn.minToolCalls` | unmarked | `P:autolearn/settings.ts:38`; `U:autolearn/settings.ts:38`; R:745 |
| `bash.allowCompoundCommands` | bronze (v18.1.14) | `P:exec/settings.ts:130`; `U:exec/settings.ts:130`; R:746 |
| `bash.allowedEnvVars` | silver (v19.0.0) | `P:exec/settings.ts:184`; `U:exec/settings.ts:184`; R:747 |
| `bash.autoBackground.enabled` | unmarked | `P:exec/settings.ts:143`; `U:exec/settings.ts:143`; R:748 |
| `bash.autoBackground.thresholdMs` | unmarked | `P:exec/settings.ts:315`; `U:exec/settings.ts:315`; R:749 |
| `bash.direnv` | unmarked | `P:exec/settings.ts:218`; `U:exec/settings.ts:218`; R:750 |
| `bash.direnvLoadTimeoutMs` | unmarked | `P:exec/settings.ts:232`; `U:exec/settings.ts:232`; R:751 |
| `bash.enabled` | unmarked | `P:exec/settings.ts:118`; `U:exec/settings.ts:118`; R:752 |
| `bash.gitGuard` | bronze (v18.10.3) | `P:exec/settings.ts:156`; `U:exec/settings.ts:156`; R:753 |
| `bash.patterns` | unmarked | `P:exec/settings.ts:169`; `U:exec/settings.ts:169`; R:754 |
| `bashInterceptor.enabled` | unmarked | `P:exec/settings.ts:198`; `U:exec/settings.ts:198`; R:755 |
| `bashInterceptor.patterns` | unmarked | `P:exec/settings.ts:210`; `U:exec/settings.ts:210`; R:756 |
| `binja.installDir` | gold (v19.1.1+pre-jsx) | `P:binja/settings.ts:9`; `U:binja/settings.ts:9`; introduced in `28c1d44bd0` |
| `binja.python` | gold (v19.1.1+pre-jsx) | `P:binja/settings.ts:23`; `U:binja/settings.ts:23`; introduced in `28c1d44bd0` |
| `branchSummary.enabled` | unmarked | `P:session/context-settings.ts:634`; `U:session/context-settings.ts:613`; R:757 |
| `branchSummary.reserveTokens` | unmarked | `P:session/context-settings.ts:646`; `U:session/context-settings.ts:625`; R:758 |
| `browser.cdpUrl` | unmarked | `P:tools/browser/settings.ts:28`; `U:tools/browser/settings.ts:20`; R:759 |
| `browser.cmux` | unmarked | `P:tools/browser/settings.ts:78`; `U:tools/browser/settings.ts:72`; R:760 |
| `browser.enabled` | unmarked | `P:tools/browser/settings.ts:16`; `U:tools/browser/settings.ts:8`; R:761 |
| `browser.freezeOnTurnEnd` | bronze (v18.1.15) | `P:tools/browser/settings.ts:128`; `U:tools/browser/settings.ts:124`; R:762 |
| `browser.headless` | unmarked | `P:tools/browser/settings.ts:65`; `U:tools/browser/settings.ts:59`; R:763 |
| `browser.idleCloseSec` | bronze (v18.1.15) | `P:tools/browser/settings.ts:140`; `U:tools/browser/settings.ts:137`; R:764 |
| `browser.relay` | unmarked | `P:tools/browser/settings.ts:41`; `U:tools/browser/settings.ts:33`; R:765 |
| `browser.relayUrl` | unmarked | `P:tools/browser/settings.ts:53`; `U:tools/browser/settings.ts:46`; R:766 |
| `browser.screenshotDir` | unmarked | `P:tools/browser/settings.ts:186`; `U:tools/browser/settings.ts:156`; R:767 |
| `browser.screenshotMaxHeight` | stable | `P:tools/browser/settings.ts:172`; `S:tools/browser/settings.ts:145`; R:768 |
| `browser.screenshotMaxWidth` | stable | `P:tools/browser/settings.ts:158`; `S:tools/browser/settings.ts:132`; R:769 |
| `browser.tern` | bronze (v18.4.4+main.20260929) | `P:tools/browser/settings.ts:91`; `U:tools/browser/settings.ts:85`; R:770 |
| `browser.webkit` | silver (v19.0.0) | `P:tools/browser/settings.ts:103`; `U:tools/browser/settings.ts:98`; R:771 |
| `browser.webkitPath` | silver (v19.0.0) | `P:tools/browser/settings.ts:116`; `U:tools/browser/settings.ts:111`; R:772 |
| `btw.inject` | bronze (v18.18.8) | `P:modes/settings.ts:1270`; `U:modes/settings.ts:947`; R:773 |
| `chaining.active` | stable | `P:chains/settings.ts:21`; `S:chains/settings.ts:21`; R:774 |
| `chaining.auto` | stable | `P:chains/settings.ts:9`; `S:chains/settings.ts:9`; R:775 |
| `chat.include` | stable | `P:chat/settings.ts:35`; `S:chat/settings.ts:31`; R:776 |
| `chat.mode` | stable | `P:chat/settings.ts:11`; `S:chat/settings.ts:11`; R:777 |
| `checkpoint.enabled` | unmarked | `P:tools/settings.ts:869`; `U:tools/settings.ts:855`; R:778 |
| `chronicler.backfill.concurrency` | stable | `P:chronicler/backfill-settings.ts:4`; `S:chronicler/backfill-settings.ts:4`; R:779 |
| `chronicler.backfill.drainMs` | stable | `P:chronicler/backfill-settings.ts:61`; `S:chronicler/backfill-settings.ts:61`; R:780 |
| `chronicler.backfill.pollMs` | stable | `P:chronicler/backfill-settings.ts:80`; `S:chronicler/backfill-settings.ts:80`; R:781 |
| `chronicler.backfill.scanConcurrency` | stable | `P:chronicler/backfill-settings.ts:23`; `S:chronicler/backfill-settings.ts:23`; R:782 |
| `chronicler.backfill.timeoutMs` | stable | `P:chronicler/backfill-settings.ts:42`; `S:chronicler/backfill-settings.ts:42`; R:783 |
| `chronicler.capture.attempts` | stable | `P:chronicler/capture-settings.ts:84`; `S:chronicler/capture-settings.ts:80`; R:784 |
| `chronicler.capture.beatListing` | stable | `P:chronicler/capture-settings.ts:35`; `S:chronicler/capture-settings.ts:31`; R:785 |
| `chronicler.capture.carryChars` | stable | `P:chronicler/capture-settings.ts:259`; `S:chronicler/capture-settings.ts:246`; R:786 |
| `chronicler.capture.contextFraction` | stable | `P:chronicler/capture-settings.ts:68`; `S:chronicler/capture-settings.ts:64`; R:787 |
| `chronicler.capture.deadlineMs` | stable | `P:chronicler/capture-settings.ts:170`; `S:chronicler/capture-settings.ts:162`; R:788 |
| `chronicler.capture.drainMs` | stable | `P:chronicler/capture-settings.ts:181`; `S:chronicler/capture-settings.ts:173`; R:789 |
| `chronicler.capture.fallbackTokens` | stable | `P:chronicler/capture-settings.ts:57`; `S:chronicler/capture-settings.ts:53`; R:790 |
| `chronicler.capture.includeThinking` | stable | `P:chronicler/capture-settings.ts:247`; `S:chronicler/capture-settings.ts:235`; R:791 |
| `chronicler.capture.indexSourceIds` | stable | `P:chronicler/capture-settings.ts:303`; `S:chronicler/capture-settings.ts:290`; R:792 |
| `chronicler.capture.leaseRetries` | stable | `P:chronicler/capture-settings.ts:314`; `S:chronicler/capture-settings.ts:301`; R:793 |
| `chronicler.capture.materialCriteria` | stable | `P:chronicler/capture-settings.ts:214`; `S:chronicler/capture-settings.ts:206`; R:794 |
| `chronicler.capture.maxWords` | stable | `P:chronicler/capture-settings.ts:236`; `S:chronicler/capture-settings.ts:228`; R:795 |
| `chronicler.capture.minWords` | stable | `P:chronicler/capture-settings.ts:225`; `S:chronicler/capture-settings.ts:217`; R:796 |
| `chronicler.capture.ownershipCheckMs` | stable | `P:chronicler/capture-settings.ts:148`; `S:chronicler/capture-settings.ts:140`; R:797 |
| `chronicler.capture.prefixEntries` | stable | `P:chronicler/capture-settings.ts:24`; `S:chronicler/capture-settings.ts:24`; R:798 |
| `chronicler.capture.readPageMax` | stable | `P:chronicler/capture-settings.ts:281`; `S:chronicler/capture-settings.ts:268`; R:799 |
| `chronicler.capture.readPageSize` | stable | `P:chronicler/capture-settings.ts:270`; `S:chronicler/capture-settings.ts:257`; R:800 |
| `chronicler.capture.readTitleChars` | stable | `P:chronicler/capture-settings.ts:292`; `S:chronicler/capture-settings.ts:279`; R:801 |
| `chronicler.capture.recoveryExponent` | stable | `P:chronicler/capture-settings.ts:137`; `S:chronicler/capture-settings.ts:129`; R:802 |
| `chronicler.capture.recoveryMaxMs` | stable | `P:chronicler/capture-settings.ts:115`; `S:chronicler/capture-settings.ts:111`; R:803 |
| `chronicler.capture.recoveryMultiplier` | stable | `P:chronicler/capture-settings.ts:126`; `S:chronicler/capture-settings.ts:122`; R:804 |
| `chronicler.capture.retryBackoffMs` | stable | `P:chronicler/capture-settings.ts:95`; `S:chronicler/capture-settings.ts:91`; R:805 |
| `chronicler.capture.settledKeys` | stable | `P:chronicler/capture-settings.ts:192`; `S:chronicler/capture-settings.ts:184`; R:806 |
| `chronicler.capture.sleepPollMs` | stable | `P:chronicler/capture-settings.ts:203`; `S:chronicler/capture-settings.ts:195`; R:807 |
| `chronicler.capture.streamStallMs` | stable | `P:chronicler/capture-settings.ts:159`; `S:chronicler/capture-settings.ts:151`; R:808 |
| `chronicler.capture.unseenFlushChars` | stable | `P:chronicler/capture-settings.ts:46`; `S:chronicler/capture-settings.ts:42`; R:809 |
| `chronicler.enabled` | stable | `P:chronicler/settings.ts:31`; `S:chronicler/settings.ts:30`; R:810 |
| `chronicler.index.concurrency` | stable | `P:chronicler/settings.ts:130`; `S:chronicler/settings.ts:114`; R:811 |
| `chronicler.index.diagnosticLimit` | stable | `P:chronicler/settings.ts:359`; `S:chronicler/settings.ts:311`; R:812 |
| `chronicler.index.dir` | stable | `P:chronicler/settings.ts:68`; `S:chronicler/settings.ts:54`; R:813 |
| `chronicler.index.hopTokens` | stable | `P:chronicler/settings.ts:99`; `S:chronicler/settings.ts:83`; R:814 |
| `chronicler.index.leadTokens` | stable | `P:chronicler/settings.ts:112`; `S:chronicler/settings.ts:96`; R:815 |
| `chronicler.index.overviewHopShare` | stable | `P:chronicler/settings.ts:156`; `S:chronicler/settings.ts:140`; R:816 |
| `chronicler.index.overviewMinTokens` | stable | `P:chronicler/settings.ts:164`; `S:chronicler/settings.ts:148`; R:817 |
| `chronicler.index.overviewShare` | stable | `P:chronicler/settings.ts:148`; `S:chronicler/settings.ts:132`; R:818 |
| `chronicler.index.shortNames` | stable | `P:chronicler/settings.ts:119`; `S:chronicler/settings.ts:103`; R:819 |
| `chronicler.index.slugChars` | stable | `P:chronicler/settings.ts:142`; `S:chronicler/settings.ts:126`; R:820 |
| `chronicler.index.summaryMinWords` | stable | `P:chronicler/settings.ts:177`; `S:chronicler/settings.ts:161`; R:821 |
| `chronicler.index.summaryResponseMinTokens` | stable | `P:chronicler/settings.ts:365`; `S:chronicler/settings.ts:317`; R:822 |
| `chronicler.index.summaryResponseMultiplier` | stable | `P:chronicler/settings.ts:371`; `S:chronicler/settings.ts:323`; R:823 |
| `chronicler.index.summaryResponsePaddingTokens` | stable | `P:chronicler/settings.ts:378`; `S:chronicler/settings.ts:330`; R:824 |
| `chronicler.index.summaryTokens` | stable | `P:chronicler/settings.ts:92`; `S:chronicler/settings.ts:76`; R:825 |
| `chronicler.index.summaryWordsPerToken` | stable | `P:chronicler/settings.ts:170`; `S:chronicler/settings.ts:154`; R:826 |
| `chronicler.index.terminalAtoms` | stable | `P:chronicler/settings.ts:106`; `S:chronicler/settings.ts:90`; R:827 |
| `chronicler.index.timezone` | stable | `P:chronicler/settings.ts:80`; `S:chronicler/settings.ts:65`; R:828 |
| `chronicler.index.titleChars` | stable | `P:chronicler/settings.ts:136`; `S:chronicler/settings.ts:120`; R:829 |
| `chronicler.notices` | nightly | `P:chronicler/settings.ts:44`; R:830 |
| `chronicler.recall.adjacentShare` | stable | `P:chronicler/settings.ts:325`; `S:chronicler/settings.ts:277`; R:831 |
| `chronicler.recall.atomMin` | stable | `P:chronicler/settings.ts:262`; `S:chronicler/settings.ts:214`; R:832 |
| `chronicler.recall.beam` | stable | `P:chronicler/settings.ts:183`; `S:chronicler/settings.ts:167`; R:833 |
| `chronicler.recall.branchFloor` | nightly | `P:chronicler/settings.ts:208`; R:834 |
| `chronicler.recall.candidatePeriods` | stable | `P:chronicler/settings.ts:303`; `S:chronicler/settings.ts:255`; R:835 |
| `chronicler.recall.cliTraceLimit` | stable | `P:chronicler/settings.ts:346`; `S:chronicler/settings.ts:298`; R:836 |
| `chronicler.recall.concurrency` | stable | `P:chronicler/settings.ts:333`; `S:chronicler/settings.ts:285`; R:837 |
| `chronicler.recall.confidence` | stable | `P:chronicler/settings.ts:254`; `S:chronicler/settings.ts:206`; R:838 |
| `chronicler.recall.dropRatio` | stable | `P:chronicler/settings.ts:246`; `S:chronicler/settings.ts:198`; R:839 |
| `chronicler.recall.enabled` | stable | `P:chronicler/settings.ts:56`; `S:chronicler/settings.ts:42`; R:840 |
| `chronicler.recall.evidenceChars` | stable | `P:chronicler/settings.ts:290`; `S:chronicler/settings.ts:242`; R:841 |
| `chronicler.recall.frontierFactor` | stable | `P:chronicler/settings.ts:278`; `S:chronicler/settings.ts:230`; R:842 |
| `chronicler.recall.labelShare` | stable | `P:chronicler/settings.ts:317`; `S:chronicler/settings.ts:269`; R:843 |
| `chronicler.recall.maxHops` | stable | `P:chronicler/settings.ts:284`; `S:chronicler/settings.ts:236`; R:844 |
| `chronicler.recall.maxNeighbors` | stable | `P:chronicler/settings.ts:296`; `S:chronicler/settings.ts:248`; R:845 |
| `chronicler.recall.neighborhoodMinutes` | stable | `P:chronicler/settings.ts:240`; `S:chronicler/settings.ts:192`; R:846 |
| `chronicler.recall.queryShare` | stable | `P:chronicler/settings.ts:309`; `S:chronicler/settings.ts:261`; R:847 |
| `chronicler.recall.ranker` | stable | `P:chronicler/settings.ts:195`; `S:chronicler/settings.ts:179`; R:848 |
| `chronicler.recall.responseMinTokens` | stable | `P:chronicler/settings.ts:385`; `S:chronicler/settings.ts:337`; R:849 |
| `chronicler.recall.responsePaddingTokens` | stable | `P:chronicler/settings.ts:397`; `S:chronicler/settings.ts:349`; R:850 |
| `chronicler.recall.responseTokensPerCandidate` | stable | `P:chronicler/settings.ts:391`; `S:chronicler/settings.ts:343`; R:851 |
| `chronicler.recall.results` | stable | `P:chronicler/settings.ts:189`; `S:chronicler/settings.ts:173`; R:852 |
| `chronicler.recall.tieMargin` | stable | `P:chronicler/settings.ts:270`; `S:chronicler/settings.ts:222`; R:853 |
| `chronicler.recall.traceCandidates` | stable | `P:chronicler/settings.ts:353`; `S:chronicler/settings.ts:305`; R:854 |
| `chronicler.recall.traceLimit` | stable | `P:chronicler/settings.ts:339`; `S:chronicler/settings.ts:291`; R:855 |
| `claudeResets.autoRedeem5h` | bronze (v18.18.8) | `P:session/settings.ts:1725`; `U:session/settings.ts:1624`; R:856 |
| `claudeResets.autoRedeemFable` | bronze (v18.18.8) | `P:session/settings.ts:1737`; `U:session/settings.ts:1636`; R:857 |
| `claudeResets.autoRedeemWeekly` | bronze (v18.18.8) | `P:session/settings.ts:1731`; `U:session/settings.ts:1630`; R:858 |
| `claudeResets.keepCredits` | bronze (v18.2.11) | `P:session/settings.ts:1756`; `U:session/settings.ts:1655`; R:859 |
| `claudeResets.minBlockedMinutes` | bronze (v18.2.11) | `P:session/settings.ts:1743`; `U:session/settings.ts:1642`; R:860 |
| `claudeResets.salvageHorizonHours` | bronze (v18.2.11) | `P:session/settings.ts:1769`; `U:session/settings.ts:1668`; R:861 |
| `codexResets.autoRedeem5h` | bronze (v18.18.8) | `P:session/settings.ts:1661`; `U:session/settings.ts:1560`; R:862 |
| `codexResets.autoRedeemWeekly` | bronze (v18.18.8) | `P:session/settings.ts:1667`; `U:session/settings.ts:1566`; R:863 |
| `codexResets.keepCredits` | unmarked | `P:session/settings.ts:1686`; `U:session/settings.ts:1585`; R:864 |
| `codexResets.minBlockedMinutes` | unmarked | `P:session/settings.ts:1673`; `U:session/settings.ts:1572`; R:865 |
| `codexResets.salvageHorizonHours` | unmarked | `P:session/settings.ts:1699`; `U:session/settings.ts:1598`; R:866 |
| `collab.autoStart` | bronze (v18.2.1) | `P:collab/settings.ts:48`; `U:collab/settings.ts:47`; R:867 |
| `collab.displayName` | unmarked | `P:collab/settings.ts:36`; `U:collab/settings.ts:35`; R:868 |
| `collab.relayUrl` | unmarked | `P:collab/settings.ts:11`; `U:collab/settings.ts:10`; R:869 |
| `collab.webUrl` | unmarked | `P:collab/settings.ts:23`; `U:collab/settings.ts:22`; R:870 |
| `colorBlindMode` | unmarked | `P:modes/settings.ts:218`; `U:modes/settings.ts:116`; R:871 |
| `commands.enableClaudeProject` | unmarked | `P:extensibility/settings.ts:123`; `U:extensibility/settings.ts:123`; R:872 |
| `commands.enableClaudeUser` | unmarked | `P:extensibility/settings.ts:111`; `U:extensibility/settings.ts:111`; R:873 |
| `commands.enableOpencodeProject` | unmarked | `P:extensibility/settings.ts:147`; `U:extensibility/settings.ts:147`; R:874 |
| `commands.enableOpencodeUser` | unmarked | `P:extensibility/settings.ts:135`; `U:extensibility/settings.ts:135`; R:875 |
| `commit.cacheEnabled` | bronze (v18.0.6) | `P:commit/settings.ts:17`; `U:commit/settings.ts:17`; R:876 |
| `commit.cacheTtlDays` | bronze (v18.0.6) | `P:commit/settings.ts:19`; `U:commit/settings.ts:19`; R:877 |
| `commit.changelogMaxDiffChars` | unmarked | `P:commit/settings.ts:22`; `U:commit/settings.ts:22`; R:878 |
| `commit.enabled` | silver (v19.0.0) | `P:tools/settings.ts:759`; `U:tools/settings.ts:746`; R:879 |
| `commit.mapBatchTokenBudget` | bronze (v18.0.6) | `P:commit/settings.ts:12`; `U:commit/settings.ts:12`; R:880 |
| `commit.mapReduceEnabled` | unmarked | `P:commit/settings.ts:7`; `U:commit/settings.ts:7`; R:881 |
| `commit.mapReduceThreshold` | bronze (v18.0.6) | `P:commit/settings.ts:9`; `U:commit/settings.ts:9`; R:882 |
| `compaction.agentControl` | stable | `P:session/context-settings.ts:299`; `S:session/context-settings.ts:297`; R:883 |
| `compaction.asyncEnabled` | bronze (v18.0.0) | `P:session/context-settings.ts:268`; `U:session/context-settings.ts:260`; R:884 |
| `compaction.autoContinue` | unmarked | `P:session/context-settings.ts:296`; `U:session/context-settings.ts:288`; R:885 |
| `compaction.dropUseless` | unmarked | `P:session/context-settings.ts:393`; `U:session/context-settings.ts:372`; R:886 |
| `compaction.enabled` | unmarked | `P:session/context-settings.ts:107`; `U:session/context-settings.ts:107`; R:887 |
| `compaction.experimentalContextManagement` | bronze (v18.2.1) | `P:session/context-settings.ts:120`; `U:session/context-settings.ts:119`; R:888 |
| `compaction.handoffSaveToDisk` | unmarked | `P:session/context-settings.ts:244`; `U:session/context-settings.ts:236`; R:889 |
| `compaction.idleEnabled` | unmarked | `P:session/context-settings.ts:325`; `U:session/context-settings.ts:304`; R:890 |
| `compaction.idleThresholdTokens` | unmarked | `P:session/context-settings.ts:337`; `U:session/context-settings.ts:316`; R:891 |
| `compaction.idleTimeoutSeconds` | unmarked | `P:session/context-settings.ts:360`; `U:session/context-settings.ts:339`; R:892 |
| `compaction.keepRecentTokens` | unmarked | `P:session/context-settings.ts:291`; `U:session/context-settings.ts:283`; R:893 |
| `compaction.methodOrder` | bronze (v18.0.0) | `P:session/context-settings.ts:145`; `U:session/context-settings.ts:144`; R:894 |
| `compaction.midTurnEnabled` | unmarked | `P:session/context-settings.ts:132`; `U:session/context-settings.ts:131`; R:895 |
| `compaction.modelThresholds` | bronze (v18.10.3) | `P:session/context-settings.ts:226`; `U:session/context-settings.ts:218`; R:896 |
| `compaction.modelThresholdsEnabled` | bronze (v18.10.3) | `P:session/context-settings.ts:238`; `U:session/context-settings.ts:230`; R:897 |
| `compaction.remoteEndpoint` | unmarked | `P:session/context-settings.ts:312`; `U:session/context-settings.ts:291`; R:898 |
| `compaction.remoteStreamingV2Enabled` | unmarked | `P:session/context-settings.ts:256`; `U:session/context-settings.ts:248`; R:899 |
| `compaction.reserveTokens` | unmarked | `P:session/context-settings.ts:285`; `U:session/context-settings.ts:277`; R:900 |
| `compaction.supersedeReads` | unmarked | `P:session/context-settings.ts:381`; `U:session/context-settings.ts:360`; R:901 |
| `compaction.thresholdPercent` | unmarked | `P:session/context-settings.ts:160`; `U:session/context-settings.ts:159`; R:902 |
| `compaction.thresholdTokens` | unmarked | `P:session/context-settings.ts:188`; `U:session/context-settings.ts:186`; R:903 |
| `compaction.v2RetainedMessageBudget` | unmarked | `P:session/context-settings.ts:318`; `U:session/context-settings.ts:297`; R:904 |
| `completion.notify` | unmarked | `P:modes/settings.ts:1786`; `U:modes/settings.ts:1455`; R:905 |
| `composer.predictionAlternatives` | bronze (v18.18.8) | `P:modes/settings.ts:1568`; `U:modes/settings.ts:1236`; R:906 |
| `composer.predictions` | bronze (v18.10.3) | `P:modes/settings.ts:1551`; `U:modes/settings.ts:1222`; R:907 |
| `composer.recallClearedDrafts` | bronze (v18.2.1) | `P:modes/settings.ts:1412`; `U:modes/settings.ts:1089`; R:908 |
| `composer.shape` | bronze (v18.0.0) | `P:modes/settings.ts:232`; `U:modes/settings.ts:130`; R:909 |
| `composer.tokenRate` | bronze (v18.2.5) | `P:modes/settings.ts:246`; `U:modes/settings.ts:144`; R:910 |
| `computer.display` | unmarked | `P:tools/settings.ts:772`; `U:tools/settings.ts:759`; R:912 |
| `computer.enabled` | unmarked | `P:tools/settings.ts:721`; `U:tools/settings.ts:709`; R:913 |
| `computer.maxHeight` | unmarked | `P:tools/settings.ts:797`; `U:tools/settings.ts:783`; R:914 |
| `computer.maxWidth` | unmarked | `P:tools/settings.ts:784`; `U:tools/settings.ts:771`; R:915 |
| `computer.takeover` | gold (v19.1.1+pre-jsx) | `P:tools/settings.ts:810`; `U:tools/settings.ts:795`; introduced in `925fc00609`; replaces `computer.backgroundFallback` (R:911) |
| `context.rules` | stable | `P:config/context-policy.ts:20`; `S:config/context-policy.ts:20`; R:916 |
| `contextFiles.extra` | bronze (v18.10.3) | `P:session/context-settings.ts:50`; `U:session/context-settings.ts:49`; R:917 |
| `contextPromotion.enabled` | unmarked | `P:session/context-settings.ts:77`; `U:session/context-settings.ts:77`; R:918 |
| `control.approvals` | stable | `P:control/settings.ts:24`; `S:control/settings.ts:23`; R:919 |
| `control.enabled` | stable | `P:control/settings.ts:11`; `S:control/settings.ts:11`; R:920 |
| `control.secretInput` | stable | `P:control/settings.ts:37`; `S:control/settings.ts:35`; R:921 |
| `customPersonalities` | nightly | `P:session/settings.ts:563`; R:922 |
| `cycleOrder` | unmarked | `P:config/model-settings.ts:302`; `U:config/model-settings.ts:166`; R:923 |
| `debug.enabled` | unmarked | `P:tools/settings.ts:661`; `U:tools/settings.ts:650`; R:924 |
| `defaultThinkingLevel` | unmarked | `P:session/settings.ts:280`; `U:session/settings.ts:242`; R:925 |
| `dev.autoqa` | unmarked | `P:tools/settings.ts:1206`; `U:tools/settings.ts:1185`; R:926 |
| `dev.autoqaConsent` | unmarked | `P:tools/settings.ts:1252`; `U:tools/settings.ts:1231`; R:927 |
| `dev.autoqaPush.endpoint` | unmarked | `P:tools/settings.ts:1220`; `U:tools/settings.ts:1199`; R:928 |
| `dev.autoqaPush.token` | unmarked | `P:tools/settings.ts:1232`; `U:tools/settings.ts:1211`; R:929 |
| `disabledExtensions` | unmarked | `P:extensibility/settings.ts:13`; `U:extensibility/settings.ts:12`; R:930 |
| `disabledProviders` | unmarked | `P:config/model-settings.ts:122`; `U:config/model-settings.ts:109`; R:931 |
| `disassembler.backend` | silver (v19.0.0) | `P:disasm/settings.ts:5`; `U:disasm/settings.ts:5`; R:932 |
| `disassembler.idleCloseSec` | silver (v19.0.0) | `P:disasm/settings.ts:65`; `U:disasm/settings.ts:65`; R:933 |
| `disassembler.maxOpen` | silver (v19.0.0) | `P:disasm/settings.ts:45`; `U:disasm/settings.ts:45`; R:934 |
| `display.advisorCollapsedLines` | bronze (v18.14.0) | `P:modes/settings.ts:1153`; `U:modes/settings.ts:833`; R:935 |
| `display.cacheMissMarker` | unmarked | `P:modes/settings.ts:1129`; `U:modes/settings.ts:809`; R:936 |
| `display.collapseCompacted` | unmarked | `P:modes/settings.ts:1186`; `U:modes/settings.ts:866`; R:937 |
| `display.hideToolActivity` | unmarked | `P:modes/settings.ts:1093`; `U:modes/settings.ts:773`; R:938 |
| `display.pinnedAgents` | bronze (v18.2.1) | `P:modes/settings.ts:858`; `U:modes/settings.ts:729`; R:939 |
| `display.shellVisualization` | bronze (v18.18.8) | `P:modes/settings.ts:1141`; `U:modes/settings.ts:821`; R:940 |
| `display.shimmer` | unmarked | `P:modes/settings.ts:802`; `U:modes/settings.ts:673`; R:941 |
| `display.shortModelSlugs` | nightly | `P:modes/settings.ts:1066`; R:942 |
| `display.showTokenUsage` | unmarked | `P:modes/settings.ts:1105`; `U:modes/settings.ts:785`; R:943 |
| `display.showTurnTime` | bronze (v18.0.10) | `P:modes/settings.ts:1117`; `U:modes/settings.ts:797`; R:944 |
| `display.smoothStreaming` | unmarked | `P:modes/settings.ts:1080`; `U:modes/settings.ts:760`; R:945 |
| `display.subagentLivePreview` | bronze (v18.4.4+main.20260930) | `P:modes/settings.ts:1055`; `U:modes/settings.ts:748`; R:946 |
| `doubleEscapeAction` | unmarked | `P:modes/settings.ts:1429`; `U:modes/settings.ts:1103`; R:947 |
| `edit.autoRepair.enabled` | bronze (v18.0.3) | `P:edit/settings.ts:189`; `U:edit/settings.ts:185`; R:948 |
| `edit.blackbox.enabled` | bronze (v18.0.3) | `P:edit/settings.ts:176`; `U:edit/settings.ts:173`; R:949 |
| `edit.blockAutoGenerated` | unmarked | `P:edit/settings.ts:152`; `U:edit/settings.ts:149`; R:950 |
| `edit.enforceSeenLines` | unmarked | `P:edit/settings.ts:164`; `U:edit/settings.ts:161`; R:951 |
| `edit.fuzzyMatch` | unmarked | `P:edit/settings.ts:87`; `U:edit/settings.ts:87`; R:952 |
| `edit.fuzzyThreshold` | unmarked | `P:edit/settings.ts:101`; `U:edit/settings.ts:100`; R:953 |
| `edit.magic.model` | gold (v19.1.1+pre-jsx) | `P:edit/settings.ts:62`; `U:edit/settings.ts:62`; introduced in `009b48e82f` |
| `edit.mode` | unmarked | `P:edit/settings.ts:45`; `U:edit/settings.ts:45`; R:954 |
| `edit.modelVariants` | bronze (v18.3.2) | `P:edit/settings.ts:76`; `U:edit/settings.ts:76`; R:955 |
| `edit.recoverInlineEdits` | bronze (v18.1.2) | `P:edit/settings.ts:139`; `U:edit/settings.ts:137`; R:956 |
| `edit.streamingAbort` | unmarked | `P:edit/settings.ts:127`; `U:edit/settings.ts:125`; R:957 |
| `effort.mode` | stable | `P:config/effort-policy.ts:72`; `S:config/effort-policy.ts:71`; R:958 |
| `effort.rules` | stable | `P:config/effort-policy.ts:98`; `S:config/effort-policy.ts:96`; R:959 |
| `emojiAutocomplete` | unmarked | `P:modes/settings.ts:1596`; `U:modes/settings.ts:1264`; R:960 |
| `enabledModels` | unmarked | `P:config/model-settings.ts:107`; `U:config/model-settings.ts:95`; R:961 |
| `enabledProviders` | bronze (v18.1.10) | `P:config/model-settings.ts:115`; `U:config/model-settings.ts:102`; R:962 |
| `encourageEdits` | silver (v19.0.0) | `P:session/settings.ts:534`; `U:session/settings.ts:493`; R:963 |
| `error.notify` | unmarked | `P:modes/settings.ts:1799`; `U:modes/settings.ts:1468`; R:964 |
| `eval.autoBackground.enabled` | bronze (v18.0.0) | `P:eval/settings.ts:73`; `U:eval/settings.ts:72`; R:965 |
| `eval.autoBackground.thresholdMs` | bronze (v18.0.0) | `P:eval/settings.ts:86`; `U:eval/settings.ts:85`; R:966 |
| `eval.autoProvision` | bronze (v18.2.11) | `P:eval/settings.ts:36`; `U:eval/settings.ts:35`; R:967 |
| `eval.js` | unmarked | `P:eval/settings.ts:22`; `U:eval/settings.ts:22`; R:968 |
| `eval.py` | unmarked | `P:eval/settings.ts:9`; `U:eval/settings.ts:9`; R:969 |
| `eval.tools.enabled` | bronze (v18.1.10) | `P:eval/settings.ts:48`; `U:eval/settings.ts:47`; R:970 |
| `eval.workpool.freshAgents` | bronze (v18.1.10) | `P:eval/settings.ts:61`; `U:eval/settings.ts:60`; R:971 |
| `eventAudio.gain` | stable | `P:event-audio/settings.ts:18`; `S:event-audio/settings.ts:18`; R:972 |
| `eventAudio.mappingPath` | stable | `P:event-audio/settings.ts:5`; `S:event-audio/settings.ts:5`; R:973 |
| `eventAudio.minIntervalMs` | stable | `P:event-audio/settings.ts:23`; `S:event-audio/settings.ts:23`; R:974 |
| `eventAudio.streamIntervalMs` | stable | `P:event-audio/settings.ts:28`; `S:event-audio/settings.ts:28`; R:975 |
| `exa.enabled` | unmarked | `P:web/settings.ts:9`; `U:web/settings.ts:9`; R:976 |
| `exa.searchDelayMs` | unmarked | `P:web/settings.ts:21`; `U:web/settings.ts:21`; R:977 |
| `expandThinkingBlocks` | bronze (v18.10.3) | `P:session/settings.ts:306`; `U:session/settings.ts:268`; R:978 |
| `extendedContext` | bronze (v18.0.0) | `P:session/context-settings.ts:93`; `U:session/context-settings.ts:93`; R:979 |
| `extensionHandlers.modeControl` | bronze (v18.14.0) | `P:extensibility/settings.ts:171`; `U:extensibility/settings.ts:172`; R:980 |
| `extensionHandlers.toolCallTimeoutMs` | bronze (v17.3.5) | `P:extensibility/settings.ts:159`; `U:extensibility/settings.ts:159`; R:981 |
| `extensionRenderers.assistantText` | bronze (v18.14.0) | `P:extensibility/settings.ts:184`; `U:extensibility/settings.ts:185`; R:982 |
| `extensionRenderers.transcriptPresenters` | bronze (v18.18.8) | `P:extensibility/settings.ts:197`; `U:extensibility/settings.ts:198`; R:983 |
| `extensions` | unmarked | `P:extensibility/settings.ts:11`; `U:extensibility/settings.ts:10`; R:984 |
| `externalThinking` | bronze (v17.3.5) | `P:session/settings.ts:344`; `U:session/settings.ts:305`; R:985 |
| `features.unexpectedStopDetection` | unmarked | `P:session/settings.ts:1266`; `U:session/settings.ts:1176`; R:986 |
| `fetch.enabled` | unmarked | `P:tools/settings.ts:882`; `U:tools/settings.ts:868`; R:987 |
| `find.enabled` | bronze (v18.2.11) | `P:tools/settings.ts:618`; `U:tools/settings.ts:607`; R:988 |
| `find.hitThreshold` | silver (v19.0.0) | `P:tools/settings.ts:646`; `U:tools/settings.ts:635`; R:989 |
| `find.verifyModel` | silver (v19.0.0) | `P:tools/settings.ts:604`; `U:tools/settings.ts:594`; R:990 |
| `followUpMode` | unmarked | `P:modes/settings.ts:1242`; `U:modes/settings.ts:921`; R:991 |
| `gc.archive` | unmarked | `P:cli/gc-settings.ts:9`; `U:cli/gc-settings.ts:9`; R:992 |
| `gc.autoCompress` | bronze (v18.14.0) | `P:cli/gc-settings.ts:41`; `U:cli/gc-settings.ts:41`; R:993 |
| `gc.blobs` | unmarked | `P:cli/gc-settings.ts:7`; `U:cli/gc-settings.ts:7`; R:994 |
| `gc.coldArchiveAfterDays` | unmarked | `P:cli/gc-settings.ts:13`; `U:cli/gc-settings.ts:13`; R:995 |
| `gc.compress` | bronze (v18.14.0) | `P:cli/gc-settings.ts:29`; `U:cli/gc-settings.ts:29`; R:996 |
| `gc.compressAfterDays` | bronze (v18.14.0) | `P:cli/gc-settings.ts:31`; `U:cli/gc-settings.ts:31`; R:997 |
| `gc.retainNewestGlobal` | unmarked | `P:cli/gc-settings.ts:15`; `U:cli/gc-settings.ts:15`; R:998 |
| `gc.retainNewestPerCwd` | unmarked | `P:cli/gc-settings.ts:17`; `U:cli/gc-settings.ts:17`; R:999 |
| `gc.stale` | bronze (v18.4.9) | `P:cli/gc-settings.ts:21`; `U:cli/gc-settings.ts:21`; R:1000 |
| `gc.staleRetainDays` | bronze (v18.4.9) | `P:cli/gc-settings.ts:25`; `U:cli/gc-settings.ts:25`; R:1001 |
| `gc.staleRetainNewest` | bronze (v18.4.9) | `P:cli/gc-settings.ts:23`; `U:cli/gc-settings.ts:23`; R:1002 |
| `gc.strip` | bronze (v18.18.8) | `P:cli/gc-settings.ts:35`; `U:cli/gc-settings.ts:35`; R:1003 |
| `gc.stripAfterDays` | bronze (v18.18.8) | `P:cli/gc-settings.ts:37`; `U:cli/gc-settings.ts:37`; R:1004 |
| `gc.wal` | unmarked | `P:cli/gc-settings.ts:11`; `U:cli/gc-settings.ts:11`; R:1005 |
| `generate_image.enabled` | unmarked | `P:tools/settings.ts:708`; `U:tools/settings.ts:696`; R:1006 |
| `ghidra.installDir` | silver (v19.0.0) | `P:ghidra/settings.ts:5`; `U:ghidra/settings.ts:5`; R:1007 |
| `ghidra.python` | silver (v19.0.0) | `P:ghidra/settings.ts:19`; `U:ghidra/settings.ts:19`; R:1008 |
| `git.enabled` | unmarked | `P:modes/settings.ts:91`; `U:modes/settings.ts:48`; R:1009 |
| `github.cache.enabled` | unmarked | `P:tools/settings.ts:920`; `U:tools/settings.ts:906`; R:1010 |
| `github.cache.hardTtlSec` | unmarked | `P:tools/settings.ts:946`; `U:tools/settings.ts:930`; R:1011 |
| `github.cache.softTtlSec` | unmarked | `P:tools/settings.ts:933`; `U:tools/settings.ts:918`; R:1012 |
| `github.enabled` | unmarked | `P:tools/settings.ts:907`; `U:tools/settings.ts:893`; R:1013 |
| `glob.enabled` | unmarked | `P:tools/settings.ts:515`; `U:tools/settings.ts:507`; R:1014 |
| `goal.continuationModes` | unmarked | `P:goals/settings.ts:30`; `U:goals/settings.ts:30`; R:1015 |
| `goal.enabled` | unmarked | `P:goals/settings.ts:4`; `U:goals/settings.ts:4`; R:1016 |
| `goal.statusInFooter` | unmarked | `P:goals/settings.ts:16`; `U:goals/settings.ts:16`; R:1017 |
| `grep.contextAfter` | unmarked | `P:tools/settings.ts:558`; `U:tools/settings.ts:550`; R:1018 |
| `grep.contextBefore` | unmarked | `P:tools/settings.ts:539`; `U:tools/settings.ts:531`; R:1019 |
| `grep.enabled` | unmarked | `P:tools/settings.ts:527`; `U:tools/settings.ts:519`; R:1020 |
| `hideThinkingBlock` | unmarked | `P:session/settings.ts:294`; `U:session/settings.ts:256`; R:1021 |
| `hindsight.apiToken` | unmarked | `P:hindsight/settings.ts:31`; `U:hindsight/settings.ts:31`; R:1022 |
| `hindsight.apiUrl` | unmarked | `P:hindsight/settings.ts:17`; `U:hindsight/settings.ts:17`; R:1023 |
| `hindsight.autoRecall` | unmarked | `P:hindsight/settings.ts:123`; `U:hindsight/settings.ts:123`; R:1024 |
| `hindsight.autoRetain` | unmarked | `P:hindsight/settings.ts:137`; `U:hindsight/settings.ts:137`; R:1025 |
| `hindsight.bankId` | unmarked | `P:hindsight/settings.ts:46`; `U:hindsight/settings.ts:46`; R:1026 |
| `hindsight.bankIdPrefix` | unmarked | `P:hindsight/settings.ts:59`; `U:hindsight/settings.ts:59`; R:1027 |
| `hindsight.bankMission` | unmarked | `P:hindsight/settings.ts:110`; `U:hindsight/settings.ts:110`; R:1028 |
| `hindsight.debug` | unmarked | `P:hindsight/settings.ts:226`; `U:hindsight/settings.ts:224`; R:1029 |
| `hindsight.globalScope` | bronze (v18.18.8) | `P:hindsight/settings.ts:96`; `U:hindsight/settings.ts:96`; R:1030 |
| `hindsight.mentalModelAutoSeed` | unmarked | `P:hindsight/settings.ts:275`; `U:hindsight/settings.ts:273`; R:1031 |
| `hindsight.mentalModelMaxRenderChars` | unmarked | `P:hindsight/settings.ts:289`; `U:hindsight/settings.ts:287`; R:1032 |
| `hindsight.mentalModelsEnabled` | unmarked | `P:hindsight/settings.ts:261`; `U:hindsight/settings.ts:259`; R:1033 |
| `hindsight.recallBudget` | unmarked | `P:hindsight/settings.ts:191`; `U:hindsight/settings.ts:189`; R:1034 |
| `hindsight.recallContextTurns` | unmarked | `P:hindsight/settings.ts:206`; `U:hindsight/settings.ts:204`; R:1035 |
| `hindsight.recallMaxQueryChars` | unmarked | `P:hindsight/settings.ts:213`; `U:hindsight/settings.ts:211`; R:1036 |
| `hindsight.recallMaxTokens` | unmarked | `P:hindsight/settings.ts:199`; `U:hindsight/settings.ts:197`; R:1037 |
| `hindsight.recallTimeoutMs` | unmarked | `P:hindsight/settings.ts:247`; `U:hindsight/settings.ts:245`; R:1038 |
| `hindsight.recallTypes` | unmarked | `P:hindsight/settings.ts:220`; `U:hindsight/settings.ts:218`; R:1039 |
| `hindsight.reflectTimeoutMs` | unmarked | `P:hindsight/settings.ts:240`; `U:hindsight/settings.ts:238`; R:1040 |
| `hindsight.requestTimeoutMs` | unmarked | `P:hindsight/settings.ts:233`; `U:hindsight/settings.ts:231`; R:1041 |
| `hindsight.retainContext` | unmarked | `P:hindsight/settings.ts:188`; `U:hindsight/settings.ts:186`; R:1042 |
| `hindsight.retainEveryNTurns` | unmarked | `P:hindsight/settings.ts:176`; `U:hindsight/settings.ts:174`; R:1043 |
| `hindsight.retainMission` | unmarked | `P:hindsight/settings.ts:117`; `U:hindsight/settings.ts:117`; R:1044 |
| `hindsight.retainMode` | unmarked | `P:hindsight/settings.ts:152`; `U:hindsight/settings.ts:151`; R:1045 |
| `hindsight.retainOverlapTurns` | unmarked | `P:hindsight/settings.ts:183`; `U:hindsight/settings.ts:181`; R:1046 |
| `hindsight.retainTimeoutMs` | unmarked | `P:hindsight/settings.ts:254`; `U:hindsight/settings.ts:252`; R:1047 |
| `hindsight.scoping` | unmarked | `P:hindsight/settings.ts:62`; `U:hindsight/settings.ts:62`; R:1048 |
| `ida.installDir` | bronze (v18.3.2) | `P:ida/settings.ts:22`; `U:ida/settings.ts:22`; R:1049 |
| `ida.python` | bronze (v18.3.2) | `P:ida/settings.ts:9`; `U:ida/settings.ts:9`; R:1050 |
| `images.autoResize` | unmarked | `P:modes/settings.ts:446`; `U:modes/settings.ts:317`; R:1051 |
| `images.blockImages` | unmarked | `P:modes/settings.ts:458`; `U:modes/settings.ts:329`; R:1052 |
| `images.describeForTextModels` | unmarked | `P:session/settings.ts:262`; `U:session/settings.ts:224`; R:1053 |
| `images.questionTimeoutMs` | bronze (v18.1.10) | `P:tools/settings.ts:849`; `U:tools/settings.ts:835`; R:1054 |
| `images.urls.backends` | bronze (v18.0.0) | `P:blob-broker/settings.ts:39`; `U:blob-broker/settings.ts:39`; R:1055 |
| `images.urls.bindHost` | bronze (v18.0.0) | `P:blob-broker/settings.ts:106`; `U:blob-broker/settings.ts:104`; R:1056 |
| `images.urls.command` | bronze (v18.0.0) | `P:blob-broker/settings.ts:67`; `U:blob-broker/settings.ts:66`; R:1057 |
| `images.urls.credentials` | bronze (v18.0.0) | `P:blob-broker/settings.ts:60`; `U:blob-broker/settings.ts:59`; R:1058 |
| `images.urls.enabled` | bronze (v18.0.0) | `P:blob-broker/settings.ts:26`; `U:blob-broker/settings.ts:26`; R:1059 |
| `images.urls.options` | bronze (v18.0.0) | `P:blob-broker/settings.ts:54`; `U:blob-broker/settings.ts:53`; R:1060 |
| `images.urls.publicBaseUrl` | bronze (v18.0.0) | `P:blob-broker/settings.ts:80`; `U:blob-broker/settings.ts:79`; R:1061 |
| `images.urls.sshRemotePort` | bronze (v18.0.0) | `P:blob-broker/settings.ts:131`; `U:blob-broker/settings.ts:128`; R:1062 |
| `images.urls.sshTarget` | bronze (v18.0.0) | `P:blob-broker/settings.ts:119`; `U:blob-broker/settings.ts:116`; R:1063 |
| `images.urls.ttlHours` | bronze (v18.0.0) | `P:blob-broker/settings.ts:93`; `U:blob-broker/settings.ts:91`; R:1064 |
| `includeModelInPrompt` | unmarked | `P:session/settings.ts:458`; `U:session/settings.ts:417`; R:1065 |
| `includeWorkspaceTree` | unmarked | `P:session/settings.ts:520`; `U:session/settings.ts:479`; R:1066 |
| `inlineToolDescriptors` | unmarked | `P:session/settings.ts:436`; `U:session/settings.ts:394`; R:1067 |
| `input.bareExitOnEmptySession` | bronze (v18.4.4+main.20260929) | `P:modes/settings.ts:1444`; `U:modes/settings.ts:1118`; R:1068 |
| `input.bareSlashCommands` | bronze (v18.4.4+main.20260929) | `P:modes/settings.ts:1457`; `U:modes/settings.ts:1131`; R:1069 |
| `interruptMode` | unmarked | `P:modes/settings.ts:1256`; `U:modes/settings.ts:934`; R:1070 |
| `irc.history.maxEntries` | stable | `P:irc/settings.ts:98`; `S:irc/settings.ts:53`; R:1071 |
| `irc.operator.directMessages` | nightly | `P:irc/settings.ts:45`; R:1072 |
| `irc.operator.handle` | stable | `P:irc/settings.ts:20`; `S:irc/settings.ts:14`; R:1073 |
| `irc.operator.notifyDefault` | nightly | `P:irc/settings.ts:65`; R:1074 |
| `irc.operator.relayToMainTranscript` | stable | `P:irc/settings.ts:84`; `S:irc/settings.ts:39`; R:1075 |
| `irc.operator.viewerEnabled` | stable | `P:irc/settings.ts:33`; `S:irc/settings.ts:27`; R:1076 |
| `isolation.backend` | bronze (v18.1.10) | `P:task/settings.ts:42`; `U:task/settings.ts:41`; R:1077 |
| `issues.checkouts` | stable | `P:issues/settings.ts:11`; `S:issues/settings.ts:11`; R:1078 |
| `judgment.attemptTimeoutMs` | bronze (v18.18.8) | `P:config/model-settings.ts:252`; `U:config/model-settings.ts:144`; R:1079 |
| `language` | nightly | `P:modes/settings.ts:49`; R:1080 |
| `launch.brokerScope` | stable | `P:launch/settings.ts:12`; `S:launch/settings.ts:12`; R:1081 |
| `launch.brokerSlice` | stable | `P:launch/settings.ts:19`; `S:launch/settings.ts:19`; R:1082 |
| `launch.enabled` | unmarked | `P:tools/settings.ts:674`; `U:tools/settings.ts:662`; R:1083 |
| `launch.persist` | silver (v19.0.0) | `P:tools/settings.ts:690`; `U:tools/settings.ts:678`; R:1084 |
| `live.apiKey` | silver (v19.0.0) | `P:live/settings.ts:253`; `U:live/settings.ts:49`; R:1085 |
| `live.blockDelegateKeyword` | stable | `P:live/settings.ts:175`; `S:live/settings.ts:143`; R:1086 |
| `live.delegationDelivery` | stable | `P:live/settings.ts:83`; `S:live/settings.ts:54`; R:1087 |
| `live.endpoint` | silver (v19.0.0) | `P:live/settings.ts:239`; `U:live/settings.ts:35`; R:1088 |
| `live.forceDelegateKeyword` | stable | `P:live/settings.ts:162`; `S:live/settings.ts:130`; R:1089 |
| `live.forceUtteranceKeyword` | stable | `P:live/settings.ts:115`; `S:live/settings.ts:85`; R:1090 |
| `live.holdMode` | stable | `P:live/settings.ts:128`; `S:live/settings.ts:98`; R:1091 |
| `live.model` | stable | `P:live/settings.ts:11`; `S:live/settings.ts:10`; R:1092 |
| `live.modelCatalogPath` | stable | `P:live/settings.ts:71`; `S:live/settings.ts:42`; R:1093 |
| `live.persona` | nightly | `P:live/settings.ts:55`; R:1094 |
| `live.personaDefinitions` | nightly | `P:live/settings.ts:45`; introduced in `103f690007` |
| `live.quietFloorMs` | stable | `P:live/settings.ts:141`; `S:live/settings.ts:110`; R:1095 |
| `live.submitKeyword` | stable | `P:live/settings.ts:188`; `S:live/settings.ts:155`; R:1096 |
| `live.submitSilenceMs` | stable | `P:live/settings.ts:201`; `S:live/settings.ts:167`; R:1097 |
| `live.suppressDelegateKeyword` | stable | `P:live/settings.ts:102`; `S:live/settings.ts:72`; R:1098 |
| `live.voice` | unmarked | `P:live/settings.ts:31`; `U:live/settings.ts:9`; R:1099 |
| `loop.conditionTimeoutMs` | bronze (v18.2.1) | `P:modes/settings.ts:1392`; `U:modes/settings.ts:1069`; R:1100 |
| `loop.mode` | unmarked | `P:modes/settings.ts:1366`; `U:modes/settings.ts:1043`; R:1101 |
| `lsp.diagnosticsDeduplicate` | unmarked | `P:lsp/settings.ts:84`; `U:lsp/settings.ts:84`; R:1102 |
| `lsp.diagnosticsOnEdit` | unmarked | `P:lsp/settings.ts:72`; `U:lsp/settings.ts:72`; R:1103 |
| `lsp.diagnosticsOnWrite` | unmarked | `P:lsp/settings.ts:60`; `U:lsp/settings.ts:60`; R:1104 |
| `lsp.enabled` | unmarked | `P:lsp/settings.ts:9`; `U:lsp/settings.ts:9`; R:1105 |
| `lsp.formatOnWrite` | unmarked | `P:lsp/settings.ts:48`; `U:lsp/settings.ts:48`; R:1106 |
| `lsp.lazy` | unmarked | `P:lsp/settings.ts:22`; `U:lsp/settings.ts:22`; R:1107 |
| `lsp.requestTimeout` | bronze (v18.14.0) | `P:lsp/settings.ts:96`; `U:lsp/settings.ts:96`; R:1108 |
| `lsp.shared` | unmarked | `P:lsp/settings.ts:35`; `U:lsp/settings.ts:35`; R:1109 |
| `magicKeywords.chillax` | bronze (v18.18.8) | `P:modes/settings.ts:1776 + modes/magic-keywords.ts:96`; `U:modes/settings.ts:1445 + modes/magic-keywords.ts:102`; R:1110 |
| `magicKeywords.enabled` | unmarked | `P:modes/settings.ts:1756`; `U:modes/settings.ts:1429`; R:1111 |
| `magicKeywords.jevify` | bronze (v18.2.11) | `P:modes/settings.ts:1776 + modes/magic-keywords.ts:127`; `U:modes/settings.ts:1445 + modes/magic-keywords.ts:133`; R:1112 |
| `magicKeywords.orchestrate` | unmarked | `P:modes/settings.ts:1776 + modes/magic-keywords.ts:108`; `U:modes/settings.ts:1445 + modes/magic-keywords.ts:114`; R:1113 |
| `magicKeywords.ultrathink` | unmarked | `P:modes/settings.ts:1776 + modes/magic-keywords.ts:87`; `U:modes/settings.ts:1445 + modes/magic-keywords.ts:93`; R:1114 |
| `magicKeywords.workflow` | unmarked | `P:modes/settings.ts:1776 + modes/magic-keywords.ts:118`; `U:modes/settings.ts:1445 + modes/magic-keywords.ts:124`; R:1115 |
| `marketplace.autoUpdate` | unmarked | `P:modes/settings.ts:1703`; `U:modes/settings.ts:1381`; R:1116 |
| `mcp.builtinTransforms` | silver (v19.0.0) | `P:mcp/settings.ts:82`; `U:mcp/settings.ts:72`; R:1117 |
| `mcp.enableProjectConfig` | unmarked | `P:mcp/settings.ts:10`; `U:mcp/settings.ts:10`; R:1118 |
| `mcp.evalNamespaces` | silver (v19.0.0) | `P:mcp/settings.ts:69`; `U:mcp/settings.ts:59`; R:1119 |
| `mcp.idleStopMinutes` | gold (v19.1.1+pre-jsx) | `P:mcp/settings.ts:58`; `U:mcp/settings.ts:47`; introduced in `acdfffa248` |
| `mcp.includeServers` | stable | `P:mcp/settings.ts:39`; `S:mcp/settings.ts:38`; R:1120 |
| `mcp.notificationDebounceMs` | unmarked | `P:mcp/settings.ts:120`; `U:mcp/settings.ts:110`; R:1121 |
| `mcp.notifications` | unmarked | `P:mcp/settings.ts:108`; `U:mcp/settings.ts:98`; R:1122 |
| `mcp.renderMarkdownResults` | unmarked | `P:mcp/settings.ts:95`; `U:mcp/settings.ts:85`; R:1123 |
| `mcp.shared` | gold (v19.1.1+pre-jsx) | `P:mcp/settings.ts:45`; `U:mcp/settings.ts:34`; introduced in `acdfffa248` |
| `mcp.startupTimeoutMs` | bronze (v18.3.2) | `P:mcp/settings.ts:22`; `U:mcp/settings.ts:22`; R:1124 |
| `memories.enabled` | unmarked | `P:memories/settings.ts:11`; `U:memories/settings.ts:11`; R:1125 |
| `memories.fallbackTokenLimit` | unmarked | `P:memories/settings.ts:84`; `U:memories/settings.ts:84`; R:1126 |
| `memories.maxRawMemoriesForGlobal` | unmarked | `P:memories/settings.ts:34`; `U:memories/settings.ts:34`; R:1127 |
| `memories.maxRolloutAgeDays` | unmarked | `P:memories/settings.ts:23`; `U:memories/settings.ts:23`; R:1128 |
| `memories.maxRolloutsPerStartup` | unmarked | `P:memories/settings.ts:18`; `U:memories/settings.ts:18`; R:1129 |
| `memories.minRolloutIdleHours` | unmarked | `P:memories/settings.ts:26`; `U:memories/settings.ts:26`; R:1130 |
| `memories.phase1InputTokenLimit` | unmarked | `P:memories/settings.ts:78`; `U:memories/settings.ts:78`; R:1131 |
| `memories.phase2HeartbeatSeconds` | unmarked | `P:memories/settings.ts:66`; `U:memories/settings.ts:66`; R:1132 |
| `memories.phase2LeaseSeconds` | unmarked | `P:memories/settings.ts:54`; `U:memories/settings.ts:54`; R:1133 |
| `memories.phase2RetryDelaySeconds` | unmarked | `P:memories/settings.ts:60`; `U:memories/settings.ts:60`; R:1134 |
| `memories.rolloutPayloadPercent` | unmarked | `P:memories/settings.ts:72`; `U:memories/settings.ts:72`; R:1135 |
| `memories.stage1Concurrency` | unmarked | `P:memories/settings.ts:39`; `U:memories/settings.ts:39`; R:1136 |
| `memories.stage1LeaseSeconds` | unmarked | `P:memories/settings.ts:42`; `U:memories/settings.ts:42`; R:1137 |
| `memories.stage1RetryDelaySeconds` | unmarked | `P:memories/settings.ts:48`; `U:memories/settings.ts:48`; R:1138 |
| `memories.summaryInjectionTokenLimit` | unmarked | `P:memories/settings.ts:90`; `U:memories/settings.ts:90`; R:1139 |
| `memories.threadScanLimit` | unmarked | `P:memories/settings.ts:31`; `U:memories/settings.ts:31`; R:1140 |
| `memory.backend` | unmarked | `P:memory-backend/settings.ts:13`; `U:memory-backend/settings.ts:13`; R:1141 |
| `minP` | unmarked | `P:session/settings.ts:675`; `U:session/settings.ts:612`; R:1142 |
| `mnemopi.autoRecall` | unmarked | `P:mnemopi/settings.ts:95`; `U:mnemopi/settings.ts:95`; R:1143 |
| `mnemopi.autoRetain` | unmarked | `P:mnemopi/settings.ts:137`; `U:mnemopi/settings.ts:137`; R:1144 |
| `mnemopi.bank` | unmarked | `P:mnemopi/settings.ts:23`; `U:mnemopi/settings.ts:23`; R:1145 |
| `mnemopi.dbPath` | unmarked | `P:mnemopi/settings.ts:9`; `U:mnemopi/settings.ts:9`; R:1146 |
| `mnemopi.debug` | unmarked | `P:mnemopi/settings.ts:366`; `U:mnemopi/settings.ts:359`; R:1147 |
| `mnemopi.embeddingApiKey` | unmarked | `P:mnemopi/settings.ts:236`; `U:mnemopi/settings.ts:234`; R:1148 |
| `mnemopi.embeddingApiUrl` | unmarked | `P:mnemopi/settings.ts:222`; `U:mnemopi/settings.ts:221`; R:1149 |
| `mnemopi.embeddingInputType` | silver (v19.0.0) | `P:mnemopi/settings.ts:265`; `U:mnemopi/settings.ts:262`; R:1150 |
| `mnemopi.embeddingModel` | unmarked | `P:mnemopi/settings.ts:206`; `U:mnemopi/settings.ts:205`; R:1151 |
| `mnemopi.embeddingQueryPrefix` | silver (v19.0.0) | `P:mnemopi/settings.ts:251`; `U:mnemopi/settings.ts:248`; R:1152 |
| `mnemopi.embeddingVariant` | unmarked | `P:mnemopi/settings.ts:68`; `U:mnemopi/settings.ts:68`; R:1153 |
| `mnemopi.enhancedRecall` | unmarked | `P:mnemopi/settings.ts:164`; `U:mnemopi/settings.ts:164`; R:1154 |
| `mnemopi.injectionTokenLimit` | unmarked | `P:mnemopi/settings.ts:361`; `U:mnemopi/settings.ts:354`; R:1155 |
| `mnemopi.llmApiKey` | unmarked | `P:mnemopi/settings.ts:322`; `U:mnemopi/settings.ts:315`; R:1156 |
| `mnemopi.llmBaseUrl` | unmarked | `P:mnemopi/settings.ts:309`; `U:mnemopi/settings.ts:302`; R:1157 |
| `mnemopi.llmMode` | unmarked | `P:mnemopi/settings.ts:281`; `U:mnemopi/settings.ts:278`; R:1158 |
| `mnemopi.llmModel` | unmarked | `P:mnemopi/settings.ts:336`; `U:mnemopi/settings.ts:329`; R:1159 |
| `mnemopi.noEmbeddings` | unmarked | `P:mnemopi/settings.ts:192`; `U:mnemopi/settings.ts:192`; R:1160 |
| `mnemopi.polyphonicRecall` | unmarked | `P:mnemopi/settings.ts:150`; `U:mnemopi/settings.ts:150`; R:1161 |
| `mnemopi.proactiveLinking` | unmarked | `P:mnemopi/settings.ts:178`; `U:mnemopi/settings.ts:178`; R:1162 |
| `mnemopi.recallContextTurns` | unmarked | `P:mnemopi/settings.ts:352`; `U:mnemopi/settings.ts:345`; R:1163 |
| `mnemopi.recallLimit` | unmarked | `P:mnemopi/settings.ts:350`; `U:mnemopi/settings.ts:343`; R:1164 |
| `mnemopi.recallMaxQueryChars` | unmarked | `P:mnemopi/settings.ts:355`; `U:mnemopi/settings.ts:348`; R:1165 |
| `mnemopi.recallRelevance` | silver (v19.0.0) | `P:mnemopi/settings.ts:108`; `U:mnemopi/settings.ts:108`; R:1166 |
| `mnemopi.retainEveryNTurns` | unmarked | `P:mnemopi/settings.ts:348`; `U:mnemopi/settings.ts:341`; R:1167 |
| `mnemopi.scoping` | unmarked | `P:mnemopi/settings.ts:36`; `U:mnemopi/settings.ts:36`; R:1168 |
| `moa.budget_usd` | stable | `P:moa/settings.ts:74`; `S:moa/settings.ts:69`; R:1169 |
| `moa.conversation_budget_tokens` | stable | `P:moa/settings.ts:61`; `S:moa/settings.ts:57`; R:1170 |
| `moa.decision_state_tokens` | stable | `P:moa/settings.ts:140`; `S:moa/settings.ts:130`; R:1171 |
| `moa.hard_budget_usd` | stable | `P:moa/settings.ts:87`; `S:moa/settings.ts:81`; R:1172 |
| `moa.hard_max_hops` | stable | `P:moa/settings.ts:22`; `S:moa/settings.ts:21`; R:1173 |
| `moa.judge_min_confidence` | stable | `P:moa/settings.ts:127`; `S:moa/settings.ts:118`; R:1174 |
| `moa.max_hops` | stable | `P:moa/settings.ts:9`; `S:moa/settings.ts:9`; R:1175 |
| `moa.on_limit` | stable | `P:moa/settings.ts:113`; `S:moa/settings.ts:105`; R:1176 |
| `moa.part_budget_tokens` | stable | `P:moa/settings.ts:48`; `S:moa/settings.ts:45`; R:1177 |
| `moa.show_trace_cards` | stable | `P:moa/settings.ts:35`; `S:moa/settings.ts:33`; R:1178 |
| `moa.summary_model` | stable | `P:moa/settings.ts:166`; `S:moa/settings.ts:154`; R:1179 |
| `moa.transcript_budget_tokens` | stable | `P:moa/settings.ts:153`; `S:moa/settings.ts:142`; R:1180 |
| `moa.wall_clock_minutes` | stable | `P:moa/settings.ts:100`; `S:moa/settings.ts:93`; R:1181 |
| `model.loopGuard.checkAssistantContent` | unmarked | `P:session/settings.ts:372`; `U:session/settings.ts:332`; R:1182 |
| `model.loopGuard.enabled` | unmarked | `P:session/settings.ts:357`; `U:session/settings.ts:318`; R:1183 |
| `model.loopGuard.toolCallReminder` | unmarked | `P:session/settings.ts:384`; `U:session/settings.ts:344`; R:1184 |
| `model.toolCallLoopGuard.enabled` | unmarked | `P:session/settings.ts:397`; `U:session/settings.ts:357`; R:1185 |
| `model.toolCallLoopGuard.exemptTools` | unmarked | `P:session/settings.ts:423`; `U:session/settings.ts:381`; R:1186 |
| `model.toolCallLoopGuard.threshold` | unmarked | `P:session/settings.ts:410`; `U:session/settings.ts:369`; R:1187 |
| `modelFacts.enabled` | stable | `P:config/model-facts.ts:285`; `S:config/model-facts.ts:285`; R:1188 |
| `modelFacts.overrides` | stable | `P:config/model-facts.ts:304`; `S:config/model-facts.ts:304`; R:1189 |
| `modelFacts.sources` | stable | `P:config/model-facts.ts:294`; `S:config/model-facts.ts:294`; R:1190 |
| `modelFolders` | nightly | `P:config/model-settings.ts:272`; R:1191 |
| `modelPresets` | bronze (v18.4.9) | `P:config/model-settings.ts:265`; `U:config/model-settings.ts:157`; R:1192 |
| `modelProviderOrder` | unmarked | `P:config/model-settings.ts:300`; `U:config/model-settings.ts:164`; R:1193 |
| `modelRoleStorage` | unmarked | `P:config/model-settings.ts:129`; `U:config/model-settings.ts:116`; R:1194 |
| `modelRoles` | unmarked | `P:config/model-settings.ts:248`; `U:config/model-settings.ts:140`; R:1195 |
| `modelTags` | unmarked | `P:config/model-settings.ts:298`; `U:config/model-settings.ts:162`; R:1196 |
| `modelVariants` | nightly | `P:config/model-variant-settings.ts:170`; R:1197 |
| `models.catalogProviderStalenessMinutes` | nightly | `P:config/model-settings.ts:215`; R:1198 |
| `models.catalogRefreshCycleMinutes` | nightly | `P:config/model-settings.ts:200`; R:1199 |
| `models.defaultScope` | nightly | `P:config/model-settings.ts:154`; R:1200 |
| `models.newModelTierDays` | nightly | `P:config/model-settings.ts:230`; R:1201 |
| `models.noJudge` | silver (v19.0.0) | `P:config/auxiliary-model-policy.ts:4`; `U:config/auxiliary-model-policy.ts:4`; R:1202 |
| `models.noSpotlight` | silver (v19.0.0) | `P:config/auxiliary-model-policy.ts:7`; `U:config/auxiliary-model-policy.ts:7`; R:1203 |
| `models.offline` | silver (v19.0.0) | `P:config/auxiliary-model-policy.ts:10`; `U:config/auxiliary-model-policy.ts:10`; R:1204 |
| `models.sessionPicker` | nightly | `P:config/model-settings.ts:172`; R:1205 |
| `monitor.tmux.autoStart` | stable | `P:monitor/settings.ts:13`; `S:monitor/settings.ts:13`; R:1206 |
| `monitor.tmux.columnWidth` | stable | `P:monitor/settings.ts:150`; `S:monitor/settings.ts:150`; R:1207 |
| `monitor.tmux.direction` | stable | `P:monitor/settings.ts:120`; `S:monitor/settings.ts:120`; R:1208 |
| `monitor.tmux.fillOrder` | stable | `P:monitor/settings.ts:76`; `S:monitor/settings.ts:76`; R:1209 |
| `monitor.tmux.growth` | stable | `P:monitor/settings.ts:94`; `S:monitor/settings.ts:94`; R:1210 |
| `monitor.tmux.includeAdvisors` | stable | `P:monitor/settings.ts:26`; `S:monitor/settings.ts:26`; R:1211 |
| `monitor.tmux.maxColumns` | stable | `P:monitor/settings.ts:63`; `S:monitor/settings.ts:63`; R:1212 |
| `monitor.tmux.maxRows` | stable | `P:monitor/settings.ts:50`; `S:monitor/settings.ts:50`; R:1213 |
| `monitor.tmux.rowHeight` | stable | `P:monitor/settings.ts:137`; `S:monitor/settings.ts:137`; R:1214 |
| `notifyAgent.when` | nightly | `P:session/wake-settings.ts:21`; R:1215 |
| `omitThinking` | unmarked | `P:session/settings.ts:331`; `U:session/settings.ts:293`; R:1216 |
| `out.enabled` | bronze (v18.14.0) | `P:tools/settings.ts:995`; `U:tools/settings.ts:980`; R:1217 |
| `ovnfs.path` | bronze (v18.18.8) | `P:task/settings.ts:175`; `U:task/settings.ts:174`; R:1218 |
| `paste.largeMenuThreshold` | unmarked | `P:modes/settings.ts:1609`; `U:modes/settings.ts:1277`; R:1219 |
| `personality` | unmarked | `P:session/settings.ts:579`; `U:session/settings.ts:521`; R:1220 |
| `plan.autosave` | bronze (v18.2.1) | `P:plan-mode/settings.ts:38`; `U:plan-mode/settings.ts:38`; R:1221 |
| `plan.autosaveDir` | bronze (v18.2.1) | `P:plan-mode/settings.ts:51`; `U:plan-mode/settings.ts:51`; R:1222 |
| `plan.defaultOnStartup` | unmarked | `P:plan-mode/settings.ts:25`; `U:plan-mode/settings.ts:25`; R:1223 |
| `plan.enabled` | unmarked | `P:plan-mode/settings.ts:13`; `U:plan-mode/settings.ts:13`; R:1224 |
| `power.sleepPrevention` | unmarked | `P:session/settings.ts:63`; `U:session/settings.ts:60`; R:1225 |
| `presencePenalty` | unmarked | `P:session/settings.ts:695`; `U:session/settings.ts:630`; R:1226 |
| `prewalk.auto` | bronze (v18.14.0) | `P:session/settings.ts:173`; `U:session/settings.ts:135`; R:1227 |
| `prewalk.autoTarget` | bronze (v18.14.0) | `P:session/settings.ts:201`; `U:session/settings.ts:163`; R:1228 |
| `prewalk.enabled` | unmarked | `P:session/settings.ts:100`; `U:session/settings.ts:97`; R:1229 |
| `prewalk.execution` | stable | `P:session/settings.ts:127`; `S:session/settings.ts:104`; R:1230 |
| `prewalk.executionFallbacks` | stable | `P:session/settings.ts:157`; `S:session/settings.ts:132`; R:1231 |
| `prewalk.planner` | stable | `P:session/settings.ts:113`; `S:session/settings.ts:91`; R:1232 |
| `prewalk.plannerFallbacks` | stable | `P:session/settings.ts:141`; `S:session/settings.ts:117`; R:1233 |
| `proseOnlyThinking` | unmarked | `P:session/settings.ts:319`; `U:session/settings.ts:281`; R:1234 |
| `provider.appendOnlyContext` | unmarked | `P:session/settings.ts:1817`; `U:session/settings.ts:1716`; R:1235 |
| `providers.anthropic.serverSideFallback` | unmarked | `P:session/settings.ts:1090`; `U:session/settings.ts:1008`; R:1236 |
| `providers.anthropic.slowMode` | bronze (v18.3.2) | `P:session/settings.ts:1110`; `U:session/settings.ts:1028`; R:1237 |
| `providers.antigravityEndpoint` | unmarked | `P:session/settings.ts:1150`; `U:session/settings.ts:1067`; R:1238 |
| `providers.autoThinkingMaxEffort` | unmarked | `P:session/settings.ts:1239`; `U:session/settings.ts:1157`; R:1239 |
| `providers.cacheRetention` | bronze (v18.0.0) | `P:session/settings.ts:1389`; `U:session/settings.ts:1297`; R:1240 |
| `providers.cacheWarming` | bronze (v18.4.4+main.20260929) | `P:session/settings.ts:1427`; `U:session/settings.ts:1331`; R:1241 |
| `providers.cacheWarmingCompactPercent` | silver (v19.0.0) | `P:session/settings.ts:1483`; `U:session/settings.ts:1387`; R:1242 |
| `providers.cacheWarmingCompactTokens` | silver (v19.0.0) | `P:session/settings.ts:1503`; `U:session/settings.ts:1407`; R:1243 |
| `providers.cacheWarmingStrategy` | silver (v19.0.0) | `P:session/settings.ts:1455`; `U:session/settings.ts:1359`; R:1244 |
| `providers.fetch` | unmarked | `P:session/settings.ts:1588`; `U:session/settings.ts:1492`; R:1245 |
| `providers.fireworksTier` | unmarked | `P:session/settings.ts:1180`; `U:session/settings.ts:1097`; R:1246 |
| `providers.kimiApiFormat` | unmarked | `P:session/settings.ts:1293`; `U:session/settings.ts:1203`; R:1247 |
| `providers.maxInFlightRequests` | unmarked | `P:session/settings.ts:245`; `U:session/settings.ts:206`; R:1248 |
| `providers.muse-code.storeResponses` | bronze (v18.10.3) | `P:session/settings.ts:1356`; `U:session/settings.ts:1264`; R:1249 |
| `providers.ollama-cloud.maxConcurrency` | unmarked | `P:session/settings.ts:1118`; `U:session/settings.ts:1036`; R:1250 |
| `providers.openai-codex.daybreak` | bronze (v18.18.8) | `P:session/settings.ts:1373`; `U:session/settings.ts:1281`; R:1251 |
| `providers.openaiLiveSteering` | bronze (v18.3.2) | `P:session/settings.ts:1343`; `U:session/settings.ts:1251`; R:1252 |
| `providers.openaiResponsesWebsockets` | bronze (v18.18.8) | `P:session/settings.ts:1330`; `U:session/settings.ts:1239`; R:1253 |
| `providers.openaiWebsockets` | unmarked | `P:session/settings.ts:1311`; `U:session/settings.ts:1221`; R:1254 |
| `providers.openrouterVariant` | unmarked | `P:session/settings.ts:1563`; `U:session/settings.ts:1467`; R:1255 |
| `providers.streamFirstEventTimeoutSeconds` | unmarked | `P:session/settings.ts:1523`; `U:session/settings.ts:1427`; R:1256 |
| `providers.streamIdleTimeoutSeconds` | unmarked | `P:session/settings.ts:1543`; `U:session/settings.ts:1447`; R:1257 |
| `providers.tinyModelDevice` | unmarked | `P:session/settings.ts:1202`; `U:session/settings.ts:1119`; R:1258 |
| `providers.tinyModelDtype` | unmarked | `P:session/settings.ts:1220`; `U:session/settings.ts:1138`; R:1259 |
| `providers.webKeyless` | silver (v19.0.0) | `P:session/settings.ts:1619`; `U:session/settings.ts:1523`; R:1260 |
| `providers.webSearchTimeoutSeconds` | unmarked | `P:session/settings.ts:1131`; `U:session/settings.ts:1048`; R:1261 |
| `pty.notify` | gold (v19.1.1+pre-jsx) | `P:modes/settings.ts:1855`; `U:modes/settings.ts:1524`; introduced in `e92630eb2e` |
| `python.interpreter` | unmarked | `P:eval/settings.ts:108`; `U:eval/settings.ts:106`; R:1262 |
| `python.kernelMode` | unmarked | `P:eval/settings.ts:94`; `U:eval/settings.ts:93`; R:1263 |
| `ratchet.enabled` | bronze (v18.4.4+main.20260929) | `P:tools/settings.ts:733`; `U:tools/settings.ts:721`; R:1264 |
| `read.defaultLimit` | unmarked | `P:tools/settings.ts:167`; `U:tools/settings.ts:161`; R:1265 |
| `read.renderMarkdown` | unmarked | `P:tools/settings.ts:186`; `U:tools/settings.ts:180`; R:1266 |
| `read.summarize.enabled` | unmarked | `P:tools/settings.ts:198`; `U:tools/settings.ts:192`; R:1267 |
| `read.summarize.minBodyLines` | unmarked | `P:tools/settings.ts:224`; `U:tools/settings.ts:216`; R:1268 |
| `read.summarize.minCommentLines` | unmarked | `P:tools/settings.ts:237`; `U:tools/settings.ts:228`; R:1269 |
| `read.summarize.minTotalLines` | unmarked | `P:tools/settings.ts:250`; `U:tools/settings.ts:240`; R:1270 |
| `read.summarize.prose` | unmarked | `P:tools/settings.ts:211`; `U:tools/settings.ts:204`; R:1271 |
| `read.summarize.unfoldLimit` | unmarked | `P:tools/settings.ts:276`; `U:tools/settings.ts:265`; R:1272 |
| `read.summarize.unfoldUntil` | unmarked | `P:tools/settings.ts:263`; `U:tools/settings.ts:252`; R:1273 |
| `read.toolResultPreview` | unmarked | `P:tools/settings.ts:289`; `U:tools/settings.ts:278`; R:1274 |
| `readLineNumbers` | unmarked | `P:tools/settings.ts:155`; `U:tools/settings.ts:149`; R:1275 |
| `recap.enabled` | unmarked | `P:modes/settings.ts:1868`; `U:modes/settings.ts:1537`; R:1276 |
| `recap.idleSeconds` | unmarked | `P:modes/settings.ts:1880`; `U:modes/settings.ts:1549`; R:1277 |
| `repetitionPenalty` | unmarked | `P:session/settings.ts:716`; `U:session/settings.ts:649`; R:1278 |
| `retry.baseDelayMs` | unmarked | `P:session/settings.ts:882`; `U:session/settings.ts:809`; R:1279 |
| `retry.enabled` | unmarked | `P:session/settings.ts:861`; `U:session/settings.ts:788`; R:1280 |
| `retry.fallbackChains` | unmarked | `P:session/settings.ts:1028`; `U:session/settings.ts:956`; R:1281 |
| `retry.fallbackEffortSelections` | stable | `P:config/effort-policy.ts:155`; `S:config/effort-policy.ts:153`; R:1282 |
| `retry.fallbackOn` | bronze (v18.10.3) | `P:session/settings.ts:924`; `U:session/settings.ts:852`; R:1283 |
| `retry.fallbackRevertPolicy` | unmarked | `P:session/settings.ts:1051`; `U:session/settings.ts:969`; R:1284 |
| `retry.maxDelayMs` | unmarked | `P:session/settings.ts:885`; `U:session/settings.ts:812`; R:1285 |
| `retry.maxRetries` | unmarked | `P:session/settings.ts:864`; `U:session/settings.ts:791`; R:1286 |
| `retry.modelFallback` | unmarked | `P:session/settings.ts:911`; `U:session/settings.ts:839`; R:1287 |
| `retry.rateLimitWalksChain` | bronze (v18.14.0) | `P:session/settings.ts:950`; `U:session/settings.ts:878`; R:1288 |
| `retry.usageAwareFallback` | unmarked | `P:session/settings.ts:963`; `U:session/settings.ts:891`; R:1289 |
| `retry.usageReservePct` | unmarked | `P:session/settings.ts:976`; `U:session/settings.ts:904`; R:1290 |
| `retry.usageReservePolicy` | unmarked | `P:session/settings.ts:997`; `U:session/settings.ts:925`; R:1291 |
| `retry.waitForUsageReset` | bronze (v18.1.10) | `P:session/settings.ts:898`; `U:session/settings.ts:825`; R:1292 |
| `roleEffortSelections` | stable | `P:config/effort-policy.ts:131`; `S:config/effort-policy.ts:129`; R:1293 |
| `roleSettings` | stable | `P:config/role-settings.ts:8`; `S:config/role-settings.ts:8`; R:1294 |
| `routingPolicies` | stable | `P:config/routing-policies.ts:24`; `S:config/routing-policies.ts:24`; R:1295 |
| `searxng.basicPassword` | unmarked | `P:web/settings.ts:64`; `U:web/settings.ts:63`; R:1296 |
| `searxng.basicUsername` | unmarked | `P:web/settings.ts:56`; `U:web/settings.ts:55`; R:1297 |
| `searxng.categories` | unmarked | `P:web/settings.ts:71`; `U:web/settings.ts:70`; R:1298 |
| `searxng.endpoint` | unmarked | `P:web/settings.ts:35`; `U:web/settings.ts:34`; R:1299 |
| `searxng.engines` | unmarked | `P:web/settings.ts:73`; `U:web/settings.ts:72`; R:1300 |
| `searxng.language` | unmarked | `P:web/settings.ts:75`; `U:web/settings.ts:74`; R:1301 |
| `searxng.safesearch` | bronze (v17.3.5) | `P:web/settings.ts:77`; `U:web/settings.ts:76`; R:1302 |
| `searxng.token` | unmarked | `P:web/settings.ts:48`; `U:web/settings.ts:47`; R:1303 |
| `secrets.enabled` | unmarked | `P:secrets/settings.ts:14`; `U:secrets/settings.ts:14`; R:1304 |
| `security.enabled` | unmarked | `P:tools/settings.ts:971`; `U:tools/settings.ts:955`; R:1305 |
| `session.maxCost` | bronze (v18.14.0) | `P:session/settings.ts:1880`; `U:session/settings.ts:1774`; R:1306 |
| `session.warnCost` | bronze (v18.14.0) | `P:session/settings.ts:1872`; `U:session/settings.ts:1766`; R:1307 |
| `session.worktreeScope` | bronze (v18.14.0) | `P:session/settings.ts:44`; `U:session/settings.ts:41`; R:1308 |
| `settings.defaultScope` | nightly | `P:modes/settings.ts:64`; R:1309 |
| `setupVersion` | unmarked | `P:modes/settings.ts:47`; `U:modes/settings.ts:32`; R:1310 |
| `share.redactSecrets` | unmarked | `P:commands/settings.ts:47`; `U:commands/settings.ts:47`; R:1311 |
| `share.serverUrl` | unmarked | `P:commands/settings.ts:9`; `U:commands/settings.ts:9`; R:1312 |
| `share.store` | unmarked | `P:commands/settings.ts:22`; `U:commands/settings.ts:22`; R:1313 |
| `sharpshooter.injectionTokenLimit` | bronze (v18.0.10) | `P:sharpshooter/settings.ts:34`; `U:sharpshooter/settings.ts:32`; R:1314 |
| `sharpshooter.intervalMinutes` | bronze (v18.0.10) | `P:sharpshooter/settings.ts:28`; `U:sharpshooter/settings.ts:26`; R:1315 |
| `sharpshooter.minPromptLength` | bronze (v18.14.0) | `P:sharpshooter/settings.ts:22`; `U:sharpshooter/settings.ts:20`; R:1316 |
| `sharpshooter.model` | bronze (v18.0.10) | `P:sharpshooter/settings.ts:8`; `U:sharpshooter/settings.ts:8`; R:1317 |
| `shellCommandPrefix` | bronze (v18.14.0) | `P:exec/settings.ts:115`; `U:exec/settings.ts:115`; R:1318 |
| `shellMinimizer.enabled` | unmarked | `P:exec/settings.ts:246`; `U:exec/settings.ts:246`; R:1319 |
| `shellMinimizer.except` | unmarked | `P:exec/settings.ts:270`; `U:exec/settings.ts:270`; R:1320 |
| `shellMinimizer.legacyFilters` | unmarked | `P:exec/settings.ts:295`; `U:exec/settings.ts:295`; R:1321 |
| `shellMinimizer.maxCaptureBytes` | unmarked | `P:exec/settings.ts:276`; `U:exec/settings.ts:276`; R:1322 |
| `shellMinimizer.only` | unmarked | `P:exec/settings.ts:264`; `U:exec/settings.ts:264`; R:1323 |
| `shellMinimizer.settingsPath` | unmarked | `P:exec/settings.ts:258`; `U:exec/settings.ts:258`; R:1324 |
| `shellMinimizer.sourceOutlineLevel` | unmarked | `P:exec/settings.ts:282`; `U:exec/settings.ts:282`; R:1325 |
| `shellPath` | unmarked | `P:exec/settings.ts:112`; `U:exec/settings.ts:112`; R:1326 |
| `showHardwareCursor` | unmarked | `P:modes/settings.ts:1199`; `U:modes/settings.ts:879`; R:1327 |
| `sidebar.agents.autoscroll` | nightly | `P:modes/settings.ts:918`; R:1328 |
| `sidebar.agents.filters` | nightly | `P:modes/settings.ts:911`; R:1329 |
| `sidebar.agents.order` | nightly | `P:modes/settings.ts:924`; R:1330 |
| `sidebar.enabled` | stable | `P:modes/settings.ts:877`; `S:modes/settings.ts:723`; R:1331 |
| `sidebar.side` | stable | `P:modes/settings.ts:941`; `S:modes/settings.ts:753`; R:1332 |
| `sidebar.splitAt` | stable | `P:modes/settings.ts:1036`; `S:modes/settings.ts:827`; R:1333 |
| `sidebar.view` | stable | `P:modes/settings.ts:889`; `S:modes/settings.ts:735`; R:1334 |
| `sidebar.width.columns` | nightly | `P:modes/settings.ts:1017`; R:1335 |
| `sidebar.width.max` | stable | `P:modes/settings.ts:998`; `S:modes/settings.ts:809`; R:1336 |
| `sidebar.width.min` | stable | `P:modes/settings.ts:979`; `S:modes/settings.ts:790`; R:1337 |
| `sidebar.width.ratio` | stable | `P:modes/settings.ts:958`; `S:modes/settings.ts:770`; R:1338 |
| `skillful` | bronze (v18.1.10) | `P:session/settings.ts:546`; `U:session/settings.ts:505`; R:1339 |
| `skills.customDirectories` | unmarked | `P:extensibility/settings.ts:66`; `U:extensibility/settings.ts:66`; R:1340 |
| `skills.enableAgentsProject` | unmarked | `P:extensibility/settings.ts:60`; `U:extensibility/settings.ts:60`; R:1341 |
| `skills.enableAgentsUser` | unmarked | `P:extensibility/settings.ts:57`; `U:extensibility/settings.ts:57`; R:1342 |
| `skills.enableClaudeProject` | unmarked | `P:extensibility/settings.ts:48`; `U:extensibility/settings.ts:48`; R:1343 |
| `skills.enableClaudeUser` | unmarked | `P:extensibility/settings.ts:45`; `U:extensibility/settings.ts:45`; R:1344 |
| `skills.enableCodexUser` | unmarked | `P:extensibility/settings.ts:43`; `U:extensibility/settings.ts:43`; R:1345 |
| `skills.enablePiProject` | unmarked | `P:extensibility/settings.ts:55`; `U:extensibility/settings.ts:55`; R:1346 |
| `skills.enablePiUser` | unmarked | `P:extensibility/settings.ts:53`; `U:extensibility/settings.ts:53`; R:1347 |
| `skills.enableSkillCommands` | unmarked | `P:extensibility/settings.ts:32`; `U:extensibility/settings.ts:32`; R:1348 |
| `skills.enabled` | unmarked | `P:extensibility/settings.ts:29`; `U:extensibility/settings.ts:29`; R:1349 |
| `skills.ignoredSkills` | unmarked | `P:extensibility/settings.ts:72`; `U:extensibility/settings.ts:72`; R:1350 |
| `skills.includeSkills` | unmarked | `P:extensibility/settings.ts:84`; `U:extensibility/settings.ts:84`; R:1351 |
| `skills.manualSkills` | bronze (v18.18.8) | `P:extensibility/settings.ts:78`; `U:extensibility/settings.ts:78`; R:1352 |
| `skills.registryUrl` | bronze (v18.2.11) | `P:extensibility/settings.ts:17`; `U:extensibility/settings.ts:16`; R:1353 |
| `snapcompact.shape` | unmarked | `P:session/context-settings.ts:524`; `U:session/context-settings.ts:503`; R:1354 |
| `snapcompact.systemPrompt` | unmarked | `P:session/context-settings.ts:437`; `U:session/context-settings.ts:416`; R:1355 |
| `snapcompact.toolResults` | unmarked | `P:session/context-settings.ts:464`; `U:session/context-settings.ts:443`; R:1356 |
| `speech.enabled` | unmarked | `P:tts/settings.ts:64`; `U:tts/settings.ts:42`; R:1357 |
| `speech.enhanced` | unmarked | `P:tts/settings.ts:95`; `U:tts/settings.ts:73`; R:1358 |
| `speech.mode` | unmarked | `P:tts/settings.ts:76`; `U:tts/settings.ts:54`; R:1359 |
| `speech.speed` | bronze (v18.10.3) | `P:tts/settings.ts:122`; `U:tts/settings.ts:100`; R:1360 |
| `speech.voice` | unmarked | `P:tts/settings.ts:108`; `U:tts/settings.ts:86`; R:1361 |
| `speechgen.enabled` | unmarked | `P:tools/settings.ts:696`; `U:tools/settings.ts:684`; R:1362 |
| `spelling.autocomplete` | bronze (v18.0.0) | `P:modes/settings.ts:1516`; `U:modes/settings.ts:1190`; R:1363 |
| `spelling.autocorrect` | bronze (v18.0.0) | `P:modes/settings.ts:1583`; `U:modes/settings.ts:1251`; R:1364 |
| `spelling.typoDetection` | bronze (v18.0.0) | `P:modes/settings.ts:1503`; `U:modes/settings.ts:1177`; R:1365 |
| `spotlight.experiment.enabled` | bronze (v18.18.8) | `P:spotlight/settings.ts:9`; `U:spotlight/settings.ts:9`; R:1366 |
| `spotlight.experiment.holdout` | bronze (v18.18.8) | `P:spotlight/settings.ts:27`; `U:spotlight/settings.ts:27`; R:1367 |
| `spotlight.experiment.scoreFree` | bronze (v18.18.8) | `P:spotlight/settings.ts:39`; `U:spotlight/settings.ts:39`; R:1368 |
| `spotlight.experiment.tools` | bronze (v18.18.8) | `P:spotlight/settings.ts:51`; `U:spotlight/settings.ts:51`; R:1369 |
| `spotlight.model` | bronze (v18.18.8) | `P:spotlight/settings.ts:87`; `U:spotlight/settings.ts:87`; R:1370 |
| `spotlight.thinking` | bronze (v18.18.8) | `P:spotlight/settings.ts:94`; `U:spotlight/settings.ts:93`; R:1371 |
| `spotlight.timeoutMs` | bronze (v18.18.8) | `P:spotlight/settings.ts:102`; `U:spotlight/settings.ts:101`; R:1372 |
| `spotlight.url` | bronze (v18.18.8) | `P:spotlight/settings.ts:80`; `U:spotlight/settings.ts:80`; R:1373 |
| `startup.changelogMode` | unmarked | `P:modes/settings.ts:1726`; `U:modes/settings.ts:1399`; R:1374 |
| `startup.quiet` | unmarked | `P:modes/settings.ts:1629`; `U:modes/settings.ts:1297`; R:1375 |
| `startup.setupWizard` | unmarked | `P:modes/settings.ts:1654`; `U:modes/settings.ts:1322`; R:1376 |
| `startup.showSplash` | unmarked | `P:modes/settings.ts:1641`; `U:modes/settings.ts:1309`; R:1377 |
| `startupBranding` | stable | `P:modes/settings.ts:181`; `S:modes/settings.ts:146`; R:1378 |
| `statusLine.compactThinkingLevel` | unmarked | `P:modes/settings.ts:360`; `U:modes/settings.ts:258`; R:1379 |
| `statusLine.contextLine` | bronze (v18.0.0) | `P:modes/settings.ts:304`; `U:modes/settings.ts:202`; R:1380 |
| `statusLine.leftSegments` | unmarked | `P:modes/settings.ts:390`; `U:modes/settings.ts:283`; R:1381 |
| `statusLine.preset` | unmarked | `P:modes/settings.ts:260`; `U:modes/settings.ts:158`; R:1382 |
| `statusLine.rightSegments` | unmarked | `P:modes/settings.ts:401`; `U:modes/settings.ts:290`; R:1383 |
| `statusLine.segmentOptions` | unmarked | `P:modes/settings.ts:412`; `U:modes/settings.ts:297`; R:1384 |
| `statusLine.separator` | unmarked | `P:modes/settings.ts:282`; `U:modes/settings.ts:180`; R:1385 |
| `statusLine.sessionAccent` | unmarked | `P:modes/settings.ts:335`; `U:modes/settings.ts:233`; R:1386 |
| `statusLine.showHookStatus` | unmarked | `P:modes/settings.ts:373`; `U:modes/settings.ts:271`; R:1387 |
| `statusLine.transparent` | unmarked | `P:modes/settings.ts:347`; `U:modes/settings.ts:245`; R:1388 |
| `steeringMode` | unmarked | `P:modes/settings.ts:1229`; `U:modes/settings.ts:908`; R:1389 |
| `stream.redactPatterns` | bronze (v18.2.5) | `P:stream/settings.ts:25`; `U:stream/settings.ts:25`; R:1390 |
| `stream.serverUrl` | bronze (v18.2.5) | `P:stream/settings.ts:13`; `U:stream/settings.ts:12`; R:1391 |
| `stt.enabled` | unmarked | `P:stt/settings.ts:10`; `U:stt/settings.ts:10`; R:1392 |
| `stt.language` | unmarked | `P:stt/settings.ts:21`; `U:stt/settings.ts:21`; R:1393 |
| `stt.submitTrigger` | unmarked | `P:stt/settings.ts:24`; `U:stt/settings.ts:24`; R:1394 |
| `stt.wake.cancelMs` | stable | `P:stt/settings.ts:85`; `S:stt/settings.ts:85`; R:1395 |
| `stt.wake.chirpPath` | stable | `P:stt/settings.ts:113`; `S:stt/settings.ts:113`; R:1396 |
| `stt.wake.continueChirpPath` | stable | `P:stt/settings.ts:125`; `S:stt/settings.ts:125`; R:1397 |
| `stt.wake.enabled` | stable | `P:stt/settings.ts:39`; `S:stt/settings.ts:39`; R:1398 |
| `stt.wake.endChirpPath` | stable | `P:stt/settings.ts:137`; `S:stt/settings.ts:137`; R:1399 |
| `stt.wake.endWord` | stable | `P:stt/settings.ts:101`; `S:stt/settings.ts:101`; R:1400 |
| `stt.wake.playbackTailMs` | stable | `P:stt/settings.ts:163`; `S:stt/settings.ts:163`; R:1401 |
| `stt.wake.silenceMs` | stable | `P:stt/settings.ts:51`; `S:stt/settings.ts:51`; R:1402 |
| `stt.wake.speechSensitivity` | stable | `P:stt/settings.ts:67`; `S:stt/settings.ts:67`; R:1403 |
| `stt.wake.suppressWhileSpeaking` | stable | `P:stt/settings.ts:150`; `S:stt/settings.ts:150`; R:1404 |
| `symbolBrandGlyph` | stable | `P:modes/settings.ts:160`; `S:modes/settings.ts:125`; R:1405 |
| `symbolEffortGlyphs` | stable | `P:modes/settings.ts:198`; `S:modes/settings.ts:163`; R:1406 |
| `symbolPreset` | unmarked | `P:modes/settings.ts:136`; `U:modes/settings.ts:93`; R:1407 |
| `systemPromptTemplates` | silver (v19.0.0) | `P:session/settings.ts:507`; `U:session/settings.ts:466`; R:1408 |
| `task.agentAccountPools` | bronze (v18.10.3) | `P:task/settings.ts:733`; `U:task/settings.ts:696`; R:1409 |
| `task.agentAdvisor` | bronze (v17.3.5) | `P:task/settings.ts:756`; `U:task/settings.ts:718`; R:1410 |
| `task.agentCompactionThresholdOverrides` | bronze (v18.3.2) | `P:task/settings.ts:725`; `U:task/settings.ts:688`; R:1411 |
| `task.agentIdleTtlMs` | unmarked | `P:task/settings.ts:610`; `U:task/settings.ts:578`; R:1412 |
| `task.agentModelOverrides` | unmarked | `P:task/settings.ts:709`; `U:task/settings.ts:673`; R:1413 |
| `task.agentPrewalk` | unmarked | `P:task/settings.ts:741`; `U:task/settings.ts:704`; R:1414 |
| `task.agentPrewalkAuto` | silver (v19.0.0) | `P:task/settings.ts:749`; `U:task/settings.ts:711`; R:1415 |
| `task.agentServiceTierOverrides` | bronze (v18.2.1) | `P:task/settings.ts:717`; `U:task/settings.ts:680`; R:1416 |
| `task.agentSoftRequestBudget` | bronze (v18.10.3) | `P:task/settings.ts:663`; `U:task/settings.ts:631`; R:1417 |
| `task.autoParallel` | silver (v19.0.0) | `P:task/settings.ts:287`; `U:task/settings.ts:281`; R:1418 |
| `task.batch` | unmarked | `P:task/settings.ts:315`; `U:task/settings.ts:309`; R:1419 |
| `task.completionProbe` | bronze (v18.10.3) | `P:task/settings.ts:572`; `U:task/settings.ts:565`; R:1420 |
| `task.crossInstance` | silver (v19.0.0) | `P:task/settings.ts:520`; `U:task/settings.ts:513`; R:1421 |
| `task.definitionGenerationConversationTtlMs` | nightly | `P:task/settings.ts:585`; R:1422 |
| `task.disabledAgents` | unmarked | `P:task/settings.ts:702`; `U:task/settings.ts:666`; R:1423 |
| `task.eager` | unmarked | `P:task/settings.ts:259`; `U:task/settings.ts:258`; R:1424 |
| `task.enableEffort` | unmarked | `P:task/settings.ts:370`; `U:task/settings.ts:363`; R:1425 |
| `task.enableLsp` | unmarked | `P:task/settings.ts:506`; `U:task/settings.ts:499`; R:1426 |
| `task.isolation.apply` | unmarked | `P:task/settings.ts:161`; `U:task/settings.ts:160`; R:1427 |
| `task.isolation.commits` | unmarked | `P:task/settings.ts:220`; `U:task/settings.ts:219`; R:1428 |
| `task.isolation.enabled` | bronze (v18.1.10) | `P:task/settings.ts:29`; `U:task/settings.ts:28`; R:1429 |
| `task.isolation.merge` | unmarked | `P:task/settings.ts:202`; `U:task/settings.ts:201`; R:1430 |
| `task.maxConcurrency` | unmarked | `P:task/settings.ts:450`; `U:task/settings.ts:443`; R:1431 |
| `task.maxEffort` | unmarked | `P:task/settings.ts:683`; `U:task/settings.ts:651`; R:1432 |
| `task.maxRecursionDepth` | unmarked | `P:task/settings.ts:532`; `U:task/settings.ts:525`; R:1433 |
| `task.maxRuntimeMs` | unmarked | `P:task/settings.ts:552`; `U:task/settings.ts:545`; R:1434 |
| `task.perCallModel` | bronze (v18.18.8) | `P:task/settings.ts:383`; `U:task/settings.ts:376`; R:1435 |
| `task.perCallModelAllow` | bronze (v18.18.8) | `P:task/settings.ts:433`; `U:task/settings.ts:426`; R:1436 |
| `task.prewalk` | unmarked | `P:task/settings.ts:764`; `U:task/settings.ts:725`; R:1437 |
| `task.showResolvedModelBadge` | unmarked | `P:task/settings.ts:777`; `U:task/settings.ts:738`; R:1438 |
| `task.softRequestBudget` | unmarked | `P:task/settings.ts:623`; `U:task/settings.ts:591`; R:1439 |
| `task.softRequestBudgetNotice` | unmarked | `P:task/settings.ts:670`; `U:task/settings.ts:638`; R:1440 |
| `task.speculativeLaunch` | bronze (v18.4.4+main.20260929) | `P:task/settings.ts:357`; `U:task/settings.ts:350`; R:1441 |
| `task.steps` | silver (v19.0.0) | `P:task/settings.ts:329`; `U:task/settings.ts:323`; R:1442 |
| `task.structured` | bronze (v18.10.3) | `P:task/settings.ts:343`; `U:task/settings.ts:337`; R:1443 |
| `task.workerThreads` | bronze (v18.18.8) | `P:task/settings.ts:484`; `U:task/settings.ts:477`; R:1444 |
| `tasks.todoClearDelay` | unmarked | `P:tools/settings.ts:493`; `U:tools/settings.ts:485`; R:1445 |
| `telemetry.agent_context` | stable | `P:telemetry-settings.ts:23`; `S:telemetry-settings.ts:23`; R:1446 |
| `telemetry.otlpExportEnabled` | bronze (v18.4.4+main.20260929) | `P:telemetry-settings.ts:9`; `U:telemetry-settings.ts:9`; R:1447 |
| `telemetry.threshold_events` | stable | `P:telemetry-settings.ts:53`; `S:telemetry-settings.ts:51`; R:1448 |
| `telemetry.tool_results` | stable | `P:telemetry-settings.ts:38`; `S:telemetry-settings.ts:37`; R:1449 |
| `temperature` | unmarked | `P:session/settings.ts:610`; `U:session/settings.ts:553`; R:1450 |
| `terminal.imageProtocol` | stable | `P:modes/settings.ts:419`; `S:modes/settings.ts:383`; R:1451 |
| `terminal.programStatus` | bronze (v18.10.3) | `P:modes/settings.ts:540`; `U:modes/settings.ts:410`; R:1452 |
| `terminal.showImages` | unmarked | `P:modes/settings.ts:433`; `U:modes/settings.ts:304`; R:1453 |
| `terminal.showProgress` | unmarked | `P:modes/settings.ts:527`; `U:modes/settings.ts:397`; R:1454 |
| `textVerbosity` | unmarked | `P:session/settings.ts:762`; `U:session/settings.ts:693`; R:1455 |
| `theme.dark` | unmarked | `P:modes/settings.ts:108`; `U:modes/settings.ts:65`; R:1456 |
| `theme.light` | unmarked | `P:modes/settings.ts:122`; `U:modes/settings.ts:79`; R:1457 |
| `thinkingBudgets.high` | unmarked | `P:session/settings.ts:1846`; `U:session/settings.ts:1740`; R:1458 |
| `thinkingBudgets.low` | unmarked | `P:session/settings.ts:1842`; `U:session/settings.ts:1736`; R:1459 |
| `thinkingBudgets.max` | unmarked | `P:session/settings.ts:1850`; `U:session/settings.ts:1744`; R:1460 |
| `thinkingBudgets.medium` | unmarked | `P:session/settings.ts:1844`; `U:session/settings.ts:1738`; R:1461 |
| `thinkingBudgets.minimal` | unmarked | `P:session/settings.ts:1840`; `U:session/settings.ts:1734`; R:1462 |
| `thinkingBudgets.xhigh` | unmarked | `P:session/settings.ts:1848`; `U:session/settings.ts:1742`; R:1463 |
| `tier.advisor` | unmarked | `P:session/settings.ts:844`; `U:session/settings.ts:771`; R:1464 |
| `tier.anthropic` | unmarked | `P:session/settings.ts:797`; `U:session/settings.ts:726`; R:1465 |
| `tier.google` | unmarked | `P:session/settings.ts:813`; `U:session/settings.ts:741`; R:1466 |
| `tier.openai` | unmarked | `P:session/settings.ts:781`; `U:session/settings.ts:711`; R:1467 |
| `tier.subagent` | unmarked | `P:session/settings.ts:829`; `U:session/settings.ts:756`; R:1468 |
| `title.generator` | bronze (v18.10.3) | `P:utils/title-settings.ts:36`; `U:utils/title-settings.ts:36`; R:1469 |
| `title.icons` | bronze (v18.10.3) | `P:utils/title-settings.ts:14`; `U:utils/title-settings.ts:14`; R:1470 |
| `title.refreshAfterPrompts` | bronze (v18.18.8) | `P:utils/title-settings.ts:70`; `U:utils/title-settings.ts:70`; R:1471 |
| `title.refreshOnReplan` | unmarked | `P:utils/title-settings.ts:58`; `U:utils/title-settings.ts:58`; R:1472 |
| `todo.backend` | gold (v19.1.1+pre-jsx) | `P:tools/settings.ts:480`; `U:tools/settings.ts:472`; introduced in `459b280a69` |
| `todo.eager` | unmarked | `P:tools/settings.ts:455`; `U:tools/settings.ts:447`; R:1473 |
| `todo.enabled` | unmarked | `P:tools/settings.ts:386`; `U:tools/settings.ts:378`; R:1474 |
| `todo.midRunNudges` | silver (v19.0.0) | `P:tools/settings.ts:428`; `U:tools/settings.ts:420`; R:1475 |
| `todo.reminders` | unmarked | `P:tools/settings.ts:398`; `U:tools/settings.ts:390`; R:1476 |
| `todo.remindersMax` | unmarked | `P:tools/settings.ts:410`; `U:tools/settings.ts:402`; R:1477 |
| `tools.abortOnFabricatedResult` | unmarked | `P:tools/settings.ts:1028`; `U:tools/settings.ts:1008`; R:1478 |
| `tools.approval` | unmarked | `P:tools/settings.ts:307`; `U:tools/settings.ts:295`; R:1479 |
| `tools.approvalMode` | unmarked | `P:tools/settings.ts:326`; `U:tools/settings.ts:314`; R:1480 |
| `tools.artifactHeadBytes` | unmarked | `P:tools/settings.ts:66`; `U:tools/settings.ts:61`; R:1481 |
| `tools.artifactMaxBytes` | bronze (v18.4.9) | `P:tools/settings.ts:134`; `U:tools/settings.ts:128`; R:1482 |
| `tools.artifactSpillThreshold` | unmarked | `P:tools/settings.ts:16`; `U:tools/settings.ts:13`; R:1483 |
| `tools.artifactTailBytes` | unmarked | `P:tools/settings.ts:43`; `U:tools/settings.ts:39`; R:1484 |
| `tools.artifactTailLines` | unmarked | `P:tools/settings.ts:112`; `U:tools/settings.ts:107`; R:1485 |
| `tools.commandDocs` | gold (v19.1.1+pre-jsx) | `P:tools/settings.ts:1157`; `U:tools/settings.ts:1136`; introduced in `de21c0ac45`; replaces `tools.xdevDocs` (R:1494) |
| `tools.commandInline` | gold (v19.1.1+pre-jsx) | `P:tools/settings.ts:1180`; `U:tools/settings.ts:1159`; introduced in `de21c0ac45`; replaces `tools.xdevInlineDevices` (R:1495) |
| `tools.commandNotices` | gold (v19.1.1+pre-jsx) | `P:tools/settings.ts:1193`; `U:tools/settings.ts:1172`; introduced in `de21c0ac45`; replaces `tools.xdevNotices` (R:1496) |
| `tools.commands` | gold (v19.1.1+pre-jsx) | `P:tools/settings.ts:1144`; `U:tools/settings.ts:1123`; introduced in `de21c0ac45`; replaces `tools.xdev` (R:1493) |
| `tools.format` | unmarked | `P:session/context-settings.ts:477`; `U:session/context-settings.ts:456`; R:1486 |
| `tools.intentTracing` | unmarked | `P:tools/settings.ts:1009`; `U:tools/settings.ts:994`; R:1487 |
| `tools.maxTimeout` | unmarked | `P:tools/settings.ts:1073`; `U:tools/settings.ts:1052`; R:1488 |
| `tools.outputMaxColumns` | unmarked | `P:tools/settings.ts:90`; `U:tools/settings.ts:85`; R:1489 |
| `tools.restrictedFolders` | bronze (v18.14.0) | `P:tools/settings.ts:363`; `U:tools/settings.ts:354`; R:1490 |
| `tools.speculativeExecution.enabled` | bronze (v18.2.1) | `P:tools/settings.ts:1041`; `U:tools/settings.ts:1021`; R:1491 |
| `tools.speculativeExecution.maxInFlight` | bronze (v18.2.1) | `P:tools/settings.ts:1054`; `U:tools/settings.ts:1034`; R:1492 |
| `topK` | unmarked | `P:session/settings.ts:654`; `U:session/settings.ts:593`; R:1497 |
| `topP` | unmarked | `P:session/settings.ts:632`; `U:session/settings.ts:573`; R:1498 |
| `treeFilterMode` | unmarked | `P:modes/settings.ts:1470`; `U:modes/settings.ts:1144`; R:1499 |
| `tts.localSpeed` | bronze (v18.10.3) | `P:tts/settings.ts:51`; `U:tts/settings.ts:29`; R:1500 |
| `tts.localVoice` | unmarked | `P:tts/settings.ts:37`; `U:tts/settings.ts:15`; R:1501 |
| `tts.pacing` | stable | `P:tts/settings.ts:148`; `S:tts/settings.ts:148`; R:1502 |
| `tts.pacingMarginMs` | stable | `P:tts/settings.ts:159`; `S:tts/settings.ts:159`; R:1503 |
| `tts.pacingThreads` | stable | `P:tts/settings.ts:135`; `S:tts/settings.ts:135`; R:1504 |
| `tts.segmentCommas` | stable | `P:tts/settings.ts:230`; `S:tts/settings.ts:226`; R:1505 |
| `tts.segmentConjunctions` | stable | `P:tts/settings.ts:241`; `S:tts/settings.ts:237`; R:1506 |
| `tts.segmentEllipsis` | stable | `P:tts/settings.ts:264`; `S:tts/settings.ts:260`; R:1507 |
| `tts.segmentFirstChars` | stable | `P:tts/settings.ts:195`; `S:tts/settings.ts:193`; R:1508 |
| `tts.segmentMaxChars` | stable | `P:tts/settings.ts:183`; `S:tts/settings.ts:182`; R:1509 |
| `tts.segmentMaxWords` | stable | `P:tts/settings.ts:207`; `S:tts/settings.ts:204`; R:1510 |
| `tts.segmentMinChars` | stable | `P:tts/settings.ts:171`; `S:tts/settings.ts:171`; R:1511 |
| `tts.segmentPunctuation` | stable | `P:tts/settings.ts:252`; `S:tts/settings.ts:248`; R:1512 |
| `tts.segmentSentences` | stable | `P:tts/settings.ts:219`; `S:tts/settings.ts:215`; R:1513 |
| `ttsr.builtinRules` | unmarked | `P:export/ttsr-settings.ts:121`; `U:export/ttsr-settings.ts:108`; R:1514 |
| `ttsr.contextMode` | unmarked | `P:export/ttsr-settings.ts:45`; `U:export/ttsr-settings.ts:44`; R:1515 |
| `ttsr.disabledRules` | unmarked | `P:export/ttsr-settings.ts:133`; `U:export/ttsr-settings.ts:120`; R:1516 |
| `ttsr.enabled` | unmarked | `P:export/ttsr-settings.ts:9`; `U:export/ttsr-settings.ts:9`; R:1517 |
| `ttsr.interruptMode` | unmarked | `P:export/ttsr-settings.ts:59`; `U:export/ttsr-settings.ts:57`; R:1518 |
| `ttsr.judge` | bronze (v18.2.11) | `P:export/ttsr-settings.ts:22`; `U:export/ttsr-settings.ts:21`; R:1519 |
| `ttsr.repeatGap` | unmarked | `P:export/ttsr-settings.ts:101`; `U:export/ttsr-settings.ts:89`; R:1520 |
| `ttsr.repeatMode` | unmarked | `P:export/ttsr-settings.ts:88`; `U:export/ttsr-settings.ts:76`; R:1521 |
| `tui.autoGraph` | bronze (v18.10.3) | `P:modes/settings.ts:617`; `U:modes/settings.ts:487`; R:1522 |
| `tui.codexResetFireworks` | unmarked | `P:modes/settings.ts:662`; `U:modes/settings.ts:532`; R:1523 |
| `tui.colorfulMarkdown` | bronze (v18.18.8) | `P:modes/settings.ts:566`; `U:modes/settings.ts:436`; R:1524 |
| `tui.hyperlinks` | unmarked | `P:modes/settings.ts:759`; `U:modes/settings.ts:629`; R:1526 |
| `tui.imeSafeCursor` | unmarked | `P:modes/settings.ts:1211`; `U:modes/settings.ts:891`; R:1527 |
| `tui.maxFps` | bronze (v18.18.8) | `P:modes/settings.ts:734`; `U:modes/settings.ts:604`; R:1528 |
| `tui.maxInlineImageColumns` | unmarked | `P:modes/settings.ts:470`; `U:modes/settings.ts:341`; R:1529 |
| `tui.maxInlineImageRows` | unmarked | `P:modes/settings.ts:479`; `U:modes/settings.ts:350`; R:1530 |
| `tui.maxInlineImages` | unmarked | `P:modes/settings.ts:488`; `U:modes/settings.ts:359`; R:1531 |
| `tui.motion` | bronze (v18.18.8) | `P:modes/settings.ts:820`; `U:modes/settings.ts:691`; R:1532 |
| `tui.mouse` | bronze (v18.2.1) | `P:modes/settings.ts:776`; `U:modes/settings.ts:646`; R:1533 |
| `tui.reactions` | bronze (v18.1.10) | `P:modes/settings.ts:650`; `U:modes/settings.ts:520`; R:1534 |
| `tui.renderEmbeds` | silver (v19.0.0) | `P:modes/settings.ts:604`; `U:modes/settings.ts:474`; R:1535 |
| `tui.renderMermaid` | unmarked | `P:modes/settings.ts:579`; `U:modes/settings.ts:449`; R:1536 |
| `tui.renderSvg` | bronze (v18.10.3) | `P:modes/settings.ts:591`; `U:modes/settings.ts:461`; R:1537 |
| `tui.resizeScrollback` | bronze (v18.0.0) | `P:modes/settings.ts:496`; `U:modes/settings.ts:367`; R:1538 |
| `tui.spinnerInterval` | bronze (v18.18.8) | `P:modes/settings.ts:709`; `U:modes/settings.ts:579`; R:1539 |
| `tui.textSizing` | unmarked | `P:modes/settings.ts:553`; `U:modes/settings.ts:423`; R:1540 |
| `tui.tight` | unmarked | `P:modes/settings.ts:790`; `U:modes/settings.ts:661`; R:1541 |
| `tui.titleSpinner` | bronze (v18.2.1) | `P:modes/settings.ts:689`; `U:modes/settings.ts:559`; R:1542 |
| `tui.titleState` | unmarked | `P:modes/settings.ts:676`; `U:modes/settings.ts:546`; R:1543 |
| `tui.vimMode` | bronze (v18.2.1) | `P:modes/settings.ts:1283`; `U:modes/settings.ts:960`; R:1544 |
| `tui.vimModeDisplay` | bronze (v18.2.1) | `P:modes/settings.ts:1297`; `U:modes/settings.ts:974`; R:1545 |
| `tui.vimShowCommand` | gold (v19.1.1+pre-jsx) | `P:modes/settings.ts:1320`; `U:modes/settings.ts:997`; introduced in `ac36e6f732` |
| `tui.vimStartMode` | gold (v19.1.1+pre-jsx) | `P:modes/settings.ts:1348`; `U:modes/settings.ts:1025`; introduced in `072018f658` |
| `tui.vimYankToClipboard` | gold (v19.1.1+pre-jsx) | `P:modes/settings.ts:1334`; `U:modes/settings.ts:1011`; introduced in `396c013000` |
| `update.auto` | bronze (v18.18.8) | `P:modes/settings.ts:1684`; `U:modes/settings.ts:1369`; R:1546 |
| `update.channel` | bronze (v18.0.3) | `P:modes/settings.ts:1666`; `U:modes/settings.ts:1346`; R:1547 |
| `usageNotices.contextPercent` | stable | `P:telemetry-settings.ts:106`; `S:telemetry-settings.ts:103`; R:1548 |
| `usageNotices.enabled` | stable | `P:telemetry-settings.ts:65`; `S:telemetry-settings.ts:63`; R:1549 |
| `usageNotices.quotaPercent` | stable | `P:telemetry-settings.ts:78`; `S:telemetry-settings.ts:75`; R:1550 |
| `usageNotices.remainingPercent` | stable | `P:telemetry-settings.ts:92`; `S:telemetry-settings.ts:89`; R:1551 |
| `vault.enabled` | unmarked | `P:tools/settings.ts:894`; `U:tools/settings.ts:880`; R:1552 |
| `voice.enabled` | stable | `P:tts/settings.ts:18`; `S:tts/settings.ts:18`; R:1553 |
| `voice.postprocess` | stable | `P:tts/settings.ts:24`; `S:tts/settings.ts:24`; R:1554 |
| `web_search.enabled` | unmarked | `P:tools/settings.ts:959`; `U:tools/settings.ts:943`; R:1555 |
| `workspace.additionalDirectories` | unmarked | `P:session/context-settings.ts:14`; `U:session/context-settings.ts:13`; R:1556 |
| `worktree.base` | unmarked | `P:task/settings.ts:238`; `U:task/settings.ts:237`; R:1557 |
| `worktree.cleanSource` | bronze (v18.1.10) | `P:task/settings.ts:98`; `U:task/settings.ts:97`; R:1558 |
| `worktree.clone` | bronze (v18.1.10) | `P:task/settings.ts:84`; `U:task/settings.ts:83`; R:1559 |
| `worktree.onExit` | bronze (v18.10.3) | `P:task/settings.ts:131`; `U:task/settings.ts:130`; R:1560 |
| `worktree.onStart` | bronze (v18.10.3) | `P:task/settings.ts:112`; `U:task/settings.ts:111`; R:1561 |

## Auxiliary UI inventory

The 217 rows below are the P1 auxiliary inventory: 36 nightly, 39 stable, 2 gold, 2 silver, 39 bronze and 99 unmarked. Source locations use the input tree `a33d23e1d29f`, before marker edits. “Prior L…” refers to the exact row of [the previous provenance ledger](2026-12-10-provenance-refresh.md), including its introduction, move and published-stable evidence. Stable is unchanged at `4f821b135cda`; unmarked means upstream at the fork point. The pinned upstream declaration comparison is `028f1d6b4954..22cf5e8204fd` (v19.1.1+pre-jsx), not the later release tag. No earlier range was dropped.

The model role `classifier` retired in `10e32fe40d:packages/tui/src/overlays/model-browser.ts:90` (prior L687). Its work moved to the existing Judge role; Judge retains its original cohort. The generated usage family counts once, separately from the aggregate `usage` widget. Vim gestures reuse existing editors and history search, and the usage click reuses the Usage dashboard; neither creates a new registered action or standalone component. The jobs output-source menu and the corresponding bash step view are one feature, distinct from the older Jobs panel.

Display wiring (paths under `packages/tui/src`, line numbers at P1): `overlays/status-line-config.ts:1010–1012` already maps `tree` through the registry. `overlays/jobs-panel.ts:775` marks the plain native output-source title; `tools/bash.ts:536` marks the selected step’s native header. `overlays/settings-selector.ts:186,1227` marks the F2 Full details launch, rather than changing the inspected setting’s name. `components/copy-to-scope.ts:8` supplies copy provenance to `overlays/advisor-config.ts:443,839,1940,2121`, `overlays/agent-definition-editor.ts:725,2424,2710,2957`, `overlays/agents-hub.ts:1536,1990,2453`, `overlays/chain-config.ts:343,364,404` and `overlays/persona-config.ts:396,405,2126`. `native/overlay.ts:20,46` carries separate glyph spans for native launch hints and headers; native string-only fields use uncolored suffixes. Action IDs, search labels and destination values stay independent of the markers.

### composerShapes

| ID | Class | Evidence |
| --- | --- | --- |
| `band` | bronze (v18.0.10) | `a33d23e1d29f:packages/tui/src/overlays/composer-shape-registry.ts:12`; prior L519 |
| `borderless` | bronze (v18.0.0) | `a33d23e1d29f:packages/tui/src/overlays/composer-shape-registry.ts:44`; prior L520 |
| `box` | bronze (v18.0.0) | `a33d23e1d29f:packages/tui/src/overlays/composer-shape-registry.ts:21`; prior L521 |
| `claude` | bronze (v18.0.0) | `a33d23e1d29f:packages/tui/src/overlays/composer-shape-registry.ts:30`; prior L522 |
| `field` | bronze (v18.0.0) | `a33d23e1d29f:packages/tui/src/overlays/composer-shape-registry.ts:62`; prior L523 |
| `pi` | bronze (v18.0.0) | `a33d23e1d29f:packages/tui/src/overlays/composer-shape-registry.ts:37`; prior L524 |
| `rail` | bronze (v18.0.0) | `a33d23e1d29f:packages/tui/src/overlays/composer-shape-registry.ts:71`; prior L525 |
| `rule` | bronze (v18.0.0) | `a33d23e1d29f:packages/tui/src/overlays/composer-shape-registry.ts:53`; prior L526 |

### features

| ID | Class | Evidence |
| --- | --- | --- |
| `activity-tray` | silver (v19.0.0) | `a33d23e1d29f:packages/coding-agent/src/modes/tray.ts:1645`; prior L532 |
| `advisor-activation-sets` | nightly | `a33d23e1d29f:packages/tui/src/overlays/advisor-activation-sets.ts:298`; prior L533 |
| `advisor-scope-section` | nightly | `a33d23e1d29f:packages/tui/src/overlays/advisor-scopes.ts:514`; 4b6b159f97:packages/tui/src/overlays/advisor-scopes.ts:103 (scoped configuration strip, not the older advisor editor); not present at published stable or the integrated upstream tip |
| `agent-definition-editor` | nightly | `a33d23e1d29f:packages/tui/src/overlays/agent-definition-editor.ts:2716`; prior L534 |
| `agent-menu` | nightly | `a33d23e1d29f:packages/tui/src/overlays/agent-menu.ts:20`; prior L535 |
| `annotation-overlay` | bronze (v18.3.2) | `a33d23e1d29f:packages/tui/src/overlays/annotation-overlay.ts:1587`; prior L536 |
| `approval-dialog` | bronze (v18.14.0) | `a33d23e1d29f:packages/tui/src/overlays/approval-dialog.ts:214`; prior L537 |
| `author-generation` | nightly | `a33d23e1d29f:packages/tui/src/overlays/author-generation.ts:89`; 2d2acfd992:packages/tui/src/overlays/author-generation.ts:89 (shared attended author panel, not the earlier Agent author role); not present at published stable or the integrated upstream tip |
| `btw-note` | silver (v19.0.0) | `a33d23e1d29f:packages/tui/src/overlays/btw-note.ts:136`; prior L538 |
| `btw-panel` | unmarked | `a33d23e1d29f:packages/tui/src/overlays/btw-panel.ts:33`; prior L539 |
| `context-viewer` | bronze (v18.14.0) | `a33d23e1d29f:packages/tui/src/overlays/context-viewer.ts:221`; prior L540 |
| `copy-to-scope` | nightly | `a33d23e1d29f:packages/tui/src/components/copy-to-scope.ts:40`; a7879bd93f:packages/tui/src/components/copy-to-scope.ts:40 (inactive definition destination chooser, not same-scope duplication); not present at published stable or the integrated upstream tip |
| `html-form` | bronze (v18.18.8) | `a33d23e1d29f:packages/tui/src/html-form/dialog.ts:1789`; prior L541 |
| `irc-client` | nightly | `a33d23e1d29f:packages/coding-agent/src/modes/components/irc-client.ts:1147`; prior L542 |
| `irc-viewer` | stable | `a33d23e1d29f:packages/tui/src/overlays/irc-viewer.ts:337`; prior L543 |
| `jobs-panel` | bronze (v18.4.4+main.20260929) | `a33d23e1d29f:packages/tui/src/overlays/jobs-panel.ts:191`; prior L544 |
| `link-browser` | bronze (v18.18.8) | `a33d23e1d29f:packages/tui/src/overlays/link-browser.ts:291`; prior L545 |
| `local-file-picker` | bronze (v18.14.0) | `a33d23e1d29f:packages/coding-agent/src/modes/local-file-editor.ts:94`; prior L546 |
| `moa-web-editor` | nightly | `a33d23e1d29f:packages/coding-agent/src/moa/web-server.ts:92`; prior L547 |
| `model-folder-rules` | nightly | `a33d23e1d29f:packages/tui/src/overlays/model-folder-rules-panel.ts:354`; prior L548 |
| `model-folders` | nightly | `a33d23e1d29f:packages/tui/src/overlays/model-hub.ts:5425`; prior L549 |
| `model-hub` | stable | `a33d23e1d29f:packages/tui/src/overlays/model-hub.ts:5380`; prior L550 |
| `model-variants` | nightly | `a33d23e1d29f:packages/tui/src/overlays/model-variants.ts:478`; prior L551 |
| `neoproxy-panel` | nightly | `a33d23e1d29f:packages/coding-agent/src/slash-commands/builtin-neopi.ts:924`; prior L552 |
| `new-models` | nightly | `a33d23e1d29f:packages/tui/src/overlays/model-hub.ts:4952`; prior L553 |
| `persona-inherit` | nightly | `a33d23e1d29f:packages/tui/src/overlays/persona-config.ts:1099`; 2b2eb0427d:packages/tui/src/overlays/persona-config.ts:979 (clear this layer’s selection, not the stable “Inherit to tasks” control at 4f821b135cda:packages/tui/src/overlays/persona-config.ts:980); not present at published stable or the integrated upstream tip |
| `personality-editor` | nightly | `a33d23e1d29f:packages/tui/src/overlays/persona-config.ts:429`; prior L554 |
| `proxy-admin` | nightly | `a33d23e1d29f:packages/coding-agent/src/slash-commands/builtin-neopi.ts:892`; prior L555 |
| `proxy-login` | nightly | `a33d23e1d29f:packages/coding-agent/src/neopi/neoproxy-connect.ts:16`; prior L556 |
| `settings-inspector` | nightly | `a33d23e1d29f:packages/tui/src/overlays/settings-selector.ts:1267`; f1b66f216f:packages/tui/src/overlays/settings-selector.ts:175,1227 (F2 scrollable details, not the static help text); not present at published stable or the integrated upstream tip |
| `settings-tool-catalogue` | nightly | `a33d23e1d29f:packages/tui/src/overlays/settings-selector.ts:3019`; a0f5773303:packages/tui/src/overlays/settings-selector.ts:102,2471 (session tool groups); not present at published stable or the integrated upstream tip |
| `shell-output-source` | gold (v19.1.1+pre-jsx) | `a33d23e1d29f:packages/tui/src/overlays/jobs-panel.ts:775`; 1d65d00a3e:packages/tui/src/overlays/jobs-panel.ts:600 and packages/tui/src/tools/bash.ts:464; integrated 22cf5e8204fd:packages/tui/src/overlays/jobs-panel.ts:601 and packages/tui/src/tools/bash.ts:513; P1 bash card at a33d23e1d29f:packages/tui/src/tools/bash.ts:525; no such selector in 028f1d6b4954 |
| `shell-visualizer` | bronze (v18.18.8) | `a33d23e1d29f:packages/tui/src/apps/shell-visualizer.ts:111`; prior L557 |
| `side-panel-filters` | nightly | `a33d23e1d29f:packages/coding-agent/src/modes/side-panel/agents-section.ts:172`; prior L558 |
| `spawn-screen` | nightly | `a33d23e1d29f:packages/coding-agent/src/modes/spawn-screen.ts:443`; prior L559 |
| `spotlight-sheet` | bronze (v18.18.8) | `a33d23e1d29f:packages/tui/src/overlays/spotlight-sheet.ts:572`; prior L560 |
| `task-model-picker` | nightly | `a33d23e1d29f:packages/tui/src/overlays/model-hub.ts:5380`; prior L561 |
| `transcript-copy-mode` | nightly | `a33d23e1d29f:packages/tui/src/overlays/transcript-copy-mode.ts:275`; prior L562 |

### keybindings

| ID | Class | Evidence |
| --- | --- | --- |
| `app.agent.menu` | nightly | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:126`; prior L568 |
| `app.agents.hub` | unmarked | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:276`; prior L569 |
| `app.approval.approve` | bronze (v18.14.0) | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:192`; prior L570 |
| `app.ask.cancel` | nightly | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:179`; prior L571 |
| `app.ask.hide` | bronze (v18.10.3) | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:175`; prior L572 |
| `app.ask.note` | bronze (v18.18.8) | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:187`; prior L573 |
| `app.btw.inject` | bronze (v18.18.8) | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:240`; prior L574 |
| `app.chain.skipStep` | nightly | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:183`; prior L575 |
| `app.clipboard.copyLine` | unmarked | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:252`; prior L576 |
| `app.clipboard.copyPrompt` | unmarked | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:256`; prior L577 |
| `app.clipboard.pasteImage` | unmarked | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:244`; prior L578 |
| `app.clipboard.pasteTextRaw` | unmarked | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:248`; prior L579 |
| `app.dictation.toggle` | stable | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:374`; prior L580; `4f821b135cda:packages/tui/src/app-keybindings.ts:305` |
| `app.display.reset` | unmarked | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:134`; prior L581 |
| `app.editor.external` | unmarked | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:198`; prior L582 |
| `app.history.search` | unmarked | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:336`; prior L583 |
| `app.interrupt` | unmarked | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:118`; prior L584 |
| `app.irc.quickReply` | nightly | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:288`; prior L585 |
| `app.irc.traffic` | nightly | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:284`; prior L586 |
| `app.irc.viewer` | stable | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:280`; prior L587; `4f821b135cda:packages/tui/src/app-keybindings.ts:237` |
| `app.links.hint` | bronze (v18.14.0) | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:344`; prior L588 |
| `app.live.destination.cycle` | stable | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:386`; prior L589; `4f821b135cda:packages/tui/src/app-keybindings.ts:317` |
| `app.live.mute` | stable | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:382`; prior L590; `4f821b135cda:packages/tui/src/app-keybindings.ts:313` |
| `app.live.toggle` | unmarked | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:378`; prior L591 |
| `app.local.open` | bronze (v18.14.0) | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:202`; prior L592 |
| `app.message.chain` | stable | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:213`; prior L593; `4f821b135cda:packages/tui/src/app-keybindings.ts:170` |
| `app.message.dequeue` | unmarked | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:234`; prior L594 |
| `app.message.followUp` | unmarked | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:206`; prior L595 |
| `app.model.cycleBackward` | unmarked | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:150`; prior L596 |
| `app.model.cycleForward` | unmarked | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:146`; prior L597 |
| `app.model.select` | unmarked | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:154`; prior L598 |
| `app.model.selectTemporary` | unmarked | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:158`; prior L599 |
| `app.navigation.back` | stable | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:340`; prior L600; `4f821b135cda:packages/tui/src/app-keybindings.ts:281` |
| `app.navigation.dismiss` | nightly | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:122`; prior L601 |
| `app.navigation.forward` | stable | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:354`; prior L602; `4f821b135cda:packages/tui/src/app-keybindings.ts:285` |
| `app.plan.toggle` | unmarked | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:332`; prior L603 |
| `app.repl.execute` | stable | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:223`; prior L604; `4f821b135cda:packages/tui/src/app-keybindings.ts:181` |
| `app.repl.toggle` | stable | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:219`; prior L605; `4f821b135cda:packages/tui/src/app-keybindings.ts:176` |
| `app.retry` | unmarked | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:230`; prior L606 |
| `app.session.delete` | unmarked | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:308`; prior L607 |
| `app.session.deleteNoninvasive` | unmarked | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:312`; prior L608 |
| `app.session.fork` | unmarked | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:268`; prior L609 |
| `app.session.new` | unmarked | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:260`; prior L610 |
| `app.session.observe` | unmarked | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:292`; prior L611 |
| `app.session.pin` | bronze (v18.14.0) | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:316`; prior L612 |
| `app.session.rename` | unmarked | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:304`; prior L613 |
| `app.session.resume` | unmarked | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:272`; prior L614 |
| `app.session.togglePath` | unmarked | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:296`; prior L615 |
| `app.session.toggleSort` | unmarked | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:300`; prior L616 |
| `app.session.tree` | unmarked | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:264`; prior L617 |
| `app.session.unpin` | bronze (v18.14.0) | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:320`; prior L618 |
| `app.settings.open` | nightly | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:162`; prior L619 |
| `app.sidebar.scrollDown` | stable | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:398`; prior L620; `4f821b135cda:packages/tui/src/app-keybindings.ts:329` |
| `app.sidebar.scrollUp` | stable | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:394`; prior L621; `4f821b135cda:packages/tui/src/app-keybindings.ts:325` |
| `app.sidebar.toggle` | stable | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:390`; prior L622; `4f821b135cda:packages/tui/src/app-keybindings.ts:321` |
| `app.stt.toggle` | unmarked | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:370`; prior L623 |
| `app.suspend` | unmarked | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:130`; prior L624 |
| `app.thinking.cycle` | unmarked | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:138`; prior L625 |
| `app.thinking.toggle` | unmarked | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:142`; prior L626 |
| `app.tools.expand` | unmarked | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:166`; prior L627 |
| `app.tools.toggleVisibility` | unmarked | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:171`; prior L628 |
| `app.transcript.copyMode` | nightly | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:348`; prior L629 |
| `app.tree.nextBranch` | bronze (v18.10.3) | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:328`; prior L630 |
| `app.tree.previousBranch` | bronze (v18.10.3) | `a33d23e1d29f:packages/tui/src/app-keybindings.ts:324`; prior L631 |
| `tui.editor.cursorDown` | unmarked | `a33d23e1d29f:packages/tui/src/keybindings.ts:87`; prior L632 |
| `tui.editor.cursorLeft` | unmarked | `a33d23e1d29f:packages/tui/src/keybindings.ts:88`; prior L633 |
| `tui.editor.cursorLineEnd` | unmarked | `a33d23e1d29f:packages/tui/src/keybindings.ts:108`; prior L634 |
| `tui.editor.cursorLineStart` | unmarked | `a33d23e1d29f:packages/tui/src/keybindings.ts:104`; prior L635 |
| `tui.editor.cursorRight` | unmarked | `a33d23e1d29f:packages/tui/src/keybindings.ts:92`; prior L636 |
| `tui.editor.cursorUp` | unmarked | `a33d23e1d29f:packages/tui/src/keybindings.ts:86`; prior L637 |
| `tui.editor.cursorWordLeft` | unmarked | `a33d23e1d29f:packages/tui/src/keybindings.ts:96`; prior L638 |
| `tui.editor.cursorWordRight` | unmarked | `a33d23e1d29f:packages/tui/src/keybindings.ts:100`; prior L639 |
| `tui.editor.deleteCharBackward` | unmarked | `a33d23e1d29f:packages/tui/src/keybindings.ts:122`; prior L640 |
| `tui.editor.deleteCharForward` | unmarked | `a33d23e1d29f:packages/tui/src/keybindings.ts:126`; prior L641 |
| `tui.editor.deleteToLineEnd` | unmarked | `a33d23e1d29f:packages/tui/src/keybindings.ts:142`; prior L642 |
| `tui.editor.deleteToLineStart` | unmarked | `a33d23e1d29f:packages/tui/src/keybindings.ts:138`; prior L643 |
| `tui.editor.deleteWordBackward` | unmarked | `a33d23e1d29f:packages/tui/src/keybindings.ts:130`; prior L644 |
| `tui.editor.deleteWordForward` | unmarked | `a33d23e1d29f:packages/tui/src/keybindings.ts:134`; prior L645 |
| `tui.editor.jumpBackward` | unmarked | `a33d23e1d29f:packages/tui/src/keybindings.ts:116`; prior L646 |
| `tui.editor.jumpForward` | unmarked | `a33d23e1d29f:packages/tui/src/keybindings.ts:112`; prior L647 |
| `tui.editor.pageDown` | unmarked | `a33d23e1d29f:packages/tui/src/keybindings.ts:121`; prior L648 |
| `tui.editor.pageUp` | unmarked | `a33d23e1d29f:packages/tui/src/keybindings.ts:120`; prior L649 |
| `tui.editor.redo` | nightly | `a33d23e1d29f:packages/tui/src/keybindings.ts:149`; prior L650 |
| `tui.editor.spellingSuggestions` | bronze (v18.0.0) | `a33d23e1d29f:packages/tui/src/keybindings.ts:150`; prior L651 |
| `tui.editor.undo` | unmarked | `a33d23e1d29f:packages/tui/src/keybindings.ts:148`; prior L652 |
| `tui.editor.yank` | unmarked | `a33d23e1d29f:packages/tui/src/keybindings.ts:146`; prior L653 |
| `tui.editor.yankPop` | unmarked | `a33d23e1d29f:packages/tui/src/keybindings.ts:147`; prior L654 |
| `tui.input.copy` | unmarked | `a33d23e1d29f:packages/tui/src/keybindings.ts:157`; prior L655 |
| `tui.input.newLine` | unmarked | `a33d23e1d29f:packages/tui/src/keybindings.ts:154`; prior L656 |
| `tui.input.submit` | unmarked | `a33d23e1d29f:packages/tui/src/keybindings.ts:155`; prior L657 |
| `tui.input.tab` | unmarked | `a33d23e1d29f:packages/tui/src/keybindings.ts:156`; prior L658 |
| `tui.select.cancel` | unmarked | `a33d23e1d29f:packages/tui/src/keybindings.ts:184`; prior L659 |
| `tui.select.confirm` | unmarked | `a33d23e1d29f:packages/tui/src/keybindings.ts:183`; prior L660 |
| `tui.select.down` | unmarked | `a33d23e1d29f:packages/tui/src/keybindings.ts:159`; prior L661 |
| `tui.select.first` | stable | `a33d23e1d29f:packages/tui/src/keybindings.ts:172`; prior L662; `4f821b135cda:packages/tui/src/keybindings.ts:156` |
| `tui.select.halfPageDown` | stable | `a33d23e1d29f:packages/tui/src/keybindings.ts:166`; prior L663; `4f821b135cda:packages/tui/src/keybindings.ts:150` |
| `tui.select.halfPageUp` | stable | `a33d23e1d29f:packages/tui/src/keybindings.ts:165`; prior L664; `4f821b135cda:packages/tui/src/keybindings.ts:149` |
| `tui.select.last` | stable | `a33d23e1d29f:packages/tui/src/keybindings.ts:173`; prior L665; `4f821b135cda:packages/tui/src/keybindings.ts:157` |
| `tui.select.left` | stable | `a33d23e1d29f:packages/tui/src/keybindings.ts:174`; prior L666; `4f821b135cda:packages/tui/src/keybindings.ts:158` |
| `tui.select.nextContext` | stable | `a33d23e1d29f:packages/tui/src/keybindings.ts:177`; prior L667; `4f821b135cda:packages/tui/src/keybindings.ts:161` |
| `tui.select.pageDown` | unmarked | `a33d23e1d29f:packages/tui/src/keybindings.ts:161`; prior L668 |
| `tui.select.pageUp` | unmarked | `a33d23e1d29f:packages/tui/src/keybindings.ts:160`; prior L669 |
| `tui.select.prevContext` | stable | `a33d23e1d29f:packages/tui/src/keybindings.ts:178`; prior L670; `4f821b135cda:packages/tui/src/keybindings.ts:162` |
| `tui.select.right` | stable | `a33d23e1d29f:packages/tui/src/keybindings.ts:175`; prior L671; `4f821b135cda:packages/tui/src/keybindings.ts:159` |
| `tui.select.scrollDown` | stable | `a33d23e1d29f:packages/tui/src/keybindings.ts:168`; prior L672; `4f821b135cda:packages/tui/src/keybindings.ts:152` |
| `tui.select.scrollUp` | stable | `a33d23e1d29f:packages/tui/src/keybindings.ts:167`; prior L673; `4f821b135cda:packages/tui/src/keybindings.ts:151` |
| `tui.select.search` | stable | `a33d23e1d29f:packages/tui/src/keybindings.ts:182`; prior L674; `4f821b135cda:packages/tui/src/keybindings.ts:166` |
| `tui.select.toggle` | stable | `a33d23e1d29f:packages/tui/src/keybindings.ts:176`; prior L675; `4f821b135cda:packages/tui/src/keybindings.ts:160` |
| `tui.select.up` | unmarked | `a33d23e1d29f:packages/tui/src/keybindings.ts:158`; prior L676 |

### roles

| ID | Class | Evidence |
| --- | --- | --- |
| `advisor` | unmarked | `a33d23e1d29f:packages/tui/src/overlays/model-browser.ts:104`; prior L682 |
| `agent-author` | stable | `a33d23e1d29f:packages/tui/src/overlays/model-browser.ts:97`; prior L683; `4f821b135cda:packages/tui/src/overlays/model-browser.ts:87` |
| `chronicler` | stable | `a33d23e1d29f:packages/tui/src/overlays/model-browser.ts:105`; prior L684; `4f821b135cda:packages/tui/src/overlays/model-browser.ts:95` |
| `chronicler-recall` | stable | `a33d23e1d29f:packages/tui/src/overlays/model-browser.ts:107`; prior L685; `4f821b135cda:packages/tui/src/overlays/model-browser.ts:97` |
| `chronicler-summary` | stable | `a33d23e1d29f:packages/tui/src/overlays/model-browser.ts:106`; prior L686; `4f821b135cda:packages/tui/src/overlays/model-browser.ts:96` |
| `commit` | unmarked | `a33d23e1d29f:packages/tui/src/overlays/model-browser.ts:99`; prior L688 |
| `compaction` | stable | `a33d23e1d29f:packages/tui/src/overlays/model-browser.ts:98`; prior L689; `4f821b135cda:packages/tui/src/overlays/model-browser.ts:88` |
| `deck-inbox` | stable | `a33d23e1d29f:packages/tui/src/overlays/model-browser.ts:111`; prior L690; `4f821b135cda:packages/tui/src/overlays/model-browser.ts:102` |
| `default` | unmarked | `a33d23e1d29f:packages/tui/src/overlays/model-browser.ts:92`; prior L691 |
| `dictation` | bronze (v18.2.11) | `a33d23e1d29f:packages/tui/src/overlays/model-browser.ts:116`; prior L692 |
| `effort` | stable | `a33d23e1d29f:packages/tui/src/overlays/model-browser.ts:108`; prior L693; `4f821b135cda:packages/tui/src/overlays/model-browser.ts:99` |
| `image` | bronze (v18.2.11) | `a33d23e1d29f:packages/tui/src/overlays/model-browser.ts:113`; prior L694 |
| `issues` | stable | `a33d23e1d29f:packages/tui/src/overlays/model-browser.ts:110`; prior L695; `4f821b135cda:packages/tui/src/overlays/model-browser.ts:101` |
| `judge` | bronze (v18.2.11) | `a33d23e1d29f:packages/tui/src/overlays/model-browser.ts:117`; prior L696 |
| `memory` | bronze (v18.2.11) | `a33d23e1d29f:packages/tui/src/overlays/model-browser.ts:102`; prior L697 |
| `plan` | unmarked | `a33d23e1d29f:packages/tui/src/overlays/model-browser.ts:96`; prior L698 |
| `prose` | stable | `a33d23e1d29f:packages/tui/src/overlays/model-browser.ts:109`; prior L699; `4f821b135cda:packages/tui/src/overlays/model-browser.ts:100` |
| `slow` | unmarked | `a33d23e1d29f:packages/tui/src/overlays/model-browser.ts:94`; prior L700 |
| `smol` | unmarked | `a33d23e1d29f:packages/tui/src/overlays/model-browser.ts:93`; prior L701 |
| `speech` | bronze (v18.2.11) | `a33d23e1d29f:packages/tui/src/overlays/model-browser.ts:115`; prior L702 |
| `task` | unmarked | `a33d23e1d29f:packages/tui/src/overlays/model-browser.ts:103`; prior L703 |
| `tiny` | unmarked | `a33d23e1d29f:packages/tui/src/overlays/model-browser.ts:100`; prior L704 |
| `title` | stable | `a33d23e1d29f:packages/tui/src/overlays/model-browser.ts:101`; prior L705; `4f821b135cda:packages/tui/src/overlays/model-browser.ts:91` |
| `vision` | unmarked | `a33d23e1d29f:packages/tui/src/overlays/model-browser.ts:95`; prior L706 |
| `web` | bronze (v18.2.11) | `a33d23e1d29f:packages/tui/src/overlays/model-browser.ts:114`; prior L707 |
| `widget` | bronze (v18.14.0) | `a33d23e1d29f:packages/tui/src/overlays/model-browser.ts:112`; prior L708 |

### statusSegments

| ID | Class | Evidence |
| --- | --- | --- |
| `cache` | bronze (v18.18.8) | `a33d23e1d29f:packages/tui/src/status-line/schema.ts:28`; prior L1567 |
| `cache_hit` | unmarked | `a33d23e1d29f:packages/tui/src/status-line/schema.ts:27`; prior L1568 |
| `cache_read` | unmarked | `a33d23e1d29f:packages/tui/src/status-line/schema.ts:25`; prior L1569 |
| `cache_write` | unmarked | `a33d23e1d29f:packages/tui/src/status-line/schema.ts:26`; prior L1570 |
| `collab` | unmarked | `a33d23e1d29f:packages/tui/src/status-line/schema.ts:31`; prior L1571 |
| `context_bar` | stable | `a33d23e1d29f:packages/tui/src/status-line/schema.ts:20`; prior L1572; `4f821b135cda:packages/tui/src/status-line/schema.ts:19` |
| `context_pct` | unmarked | `a33d23e1d29f:packages/tui/src/status-line/schema.ts:18`; prior L1573 |
| `context_total` | unmarked | `a33d23e1d29f:packages/tui/src/status-line/schema.ts:19`; prior L1574 |
| `cost` | unmarked | `a33d23e1d29f:packages/tui/src/status-line/schema.ts:17`; prior L1575 |
| `git` | unmarked | `a33d23e1d29f:packages/tui/src/status-line/schema.ts:10`; prior L1576 |
| `hostname` | unmarked | `a33d23e1d29f:packages/tui/src/status-line/schema.ts:24`; prior L1577 |
| `irc_unread` | nightly | `a33d23e1d29f:packages/tui/src/status-line/schema.ts:34`; prior L1578 |
| `irc_unread_hex` | nightly | `a33d23e1d29f:packages/tui/src/status-line/schema.ts:36`; prior L1579 |
| `irc_unread_k` | nightly | `a33d23e1d29f:packages/tui/src/status-line/schema.ts:35`; prior L1580 |
| `live` | stable | `a33d23e1d29f:packages/tui/src/status-line/schema.ts:6`; prior L1581; `4f821b135cda:packages/tui/src/status-line/schema.ts:6` |
| `live_meter` | nightly | `a33d23e1d29f:packages/tui/src/status-line/schema.ts:7`; prior L1582 |
| `mode` | unmarked | `a33d23e1d29f:packages/tui/src/status-line/schema.ts:8`; prior L1583 |
| `model` | unmarked | `a33d23e1d29f:packages/tui/src/status-line/schema.ts:5`; prior L1584 |
| `path` | unmarked | `a33d23e1d29f:packages/tui/src/status-line/schema.ts:9`; prior L1585 |
| `pi` | unmarked | `a33d23e1d29f:packages/tui/src/status-line/schema.ts:3`; prior L1586 |
| `pr` | unmarked | `a33d23e1d29f:packages/tui/src/status-line/schema.ts:11`; prior L1587 |
| `session` | unmarked | `a33d23e1d29f:packages/tui/src/status-line/schema.ts:23`; prior L1588 |
| `session_name` | unmarked | `a33d23e1d29f:packages/tui/src/status-line/schema.ts:29`; prior L1589 |
| `status` | bronze (v18.1.10) | `a33d23e1d29f:packages/tui/src/status-line/schema.ts:4`; prior L1590 |
| `stream` | bronze (v18.2.5) | `a33d23e1d29f:packages/tui/src/status-line/schema.ts:32`; prior L1591 |
| `subagents` | unmarked | `a33d23e1d29f:packages/tui/src/status-line/schema.ts:12`; prior L1592 |
| `time` | unmarked | `a33d23e1d29f:packages/tui/src/status-line/schema.ts:22`; prior L1593 |
| `time_spent` | unmarked | `a33d23e1d29f:packages/tui/src/status-line/schema.ts:21`; prior L1594 |
| `token_in` | unmarked | `a33d23e1d29f:packages/tui/src/status-line/schema.ts:13`; prior L1595 |
| `token_out` | unmarked | `a33d23e1d29f:packages/tui/src/status-line/schema.ts:14`; prior L1596 |
| `token_rate` | unmarked | `a33d23e1d29f:packages/tui/src/status-line/schema.ts:16`; prior L1597 |
| `token_total` | unmarked | `a33d23e1d29f:packages/tui/src/status-line/schema.ts:15`; prior L1598 |
| `tree` | gold (v19.1.1+pre-jsx) | `a33d23e1d29f:packages/tui/src/status-line/schema.ts:37`; c9f03a4657:packages/tui/src/status-line/schema.ts:31; integrated 22cf5e8204fd:packages/tui/src/status-line/schema.ts:31; absent at 028f1d6b4954:packages/tui/src/status-line/schema.ts:2 |
| `usage` | unmarked | `a33d23e1d29f:packages/tui/src/status-line/schema.ts:30`; prior L1599 |
| `usage:<provider>:<windowId>[:<tier>]` | stable | `a33d23e1d29f:packages/tui/src/overlays/status-line-config.ts:1010`; prior L1600 |
| `vim` | bronze (v18.2.1) | `a33d23e1d29f:packages/tui/src/status-line/schema.ts:33`; prior L1601 |
