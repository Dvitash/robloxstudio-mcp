# Building from source

Node.js 22 or newer is required. The main plugin also needs the story renderer
submodule, pnpm 10, and `patch` and `tar` on PATH. The pinned lockfile uses
version 9; the verified build used pnpm 10.24.0.

```bash
git submodule update --init vendor/ui-renderer
npm install && cd studio-plugin && npm install && cd ..
npm run build                                            # node packages
cd studio-plugin && npm run build && cd ..               # plugin TS → Luau
node scripts/build-plugin.mjs --variant inspector        # → MCPInspectorPlugin.rbxmx (no renderer)
node scripts/build-ui-renderer.mjs                       # → .local/ui-renderer-build (renderer + adapter)
node scripts/build-plugin.mjs                            # → MCPPlugin.rbxmx
node scripts/build-source-archive.mjs                    # → MCPPlugin-source.tar.gz
```

`npm run build:plugin`, `build:plugin:artifact`, and `build:plugins` run these
steps in order.

## Story renderer (main plugin only)

The main plugin bundles a story renderer (`vendor/ui-renderer`) so `preview_ui`
can render story modules (`*.story`). `scripts/build-ui-renderer.mjs` never
modifies `vendor/ui-renderer`; it refuses a dirty checkout, copies the pinned
source, patches, configs, and `pnpm-lock.yaml` into `.local/ui-renderer-build`,
copies the maintained adapter files from `studio-plugin/ui-renderer/` into
`src/` (`Preview.tsx` becomes `McpPreview.tsx`, any other `X.ts(x)` becomes
`McpX.ts(x)`), applies `studio-plugin/ui-renderer/upstream.patch` with
`patch -p1` when present, then runs `pnpm install --frozen-lockfile` and
`pnpm exec rbxtsc`. `build-plugin.mjs` packages the compiled `out/` as the
plugin's `UIRenderer` folder, with `include/node_modules/@rbxts` and
`@rbxts-js` laid out like the upstream `default.project.json`. The upstream
toolbar plugin script is not bundled, so no extra toolbar appears; the plugin
requires `UIRenderer.McpPreview` on demand. The inspector variant contains no
renderer.

## Previewing UI with `preview_ui`

`preview_ui` keeps one preview per Studio edit DataModel, so story controls and
UI state persist between calls:

```json
{ "action": "mount", "target": "game.ReplicatedStorage.UI[\"Shop.story\"]", "controls": { "Coins": 250 }, "instance_id": "instance:abc-123" }
{ "action": "set_controls", "controls": { "Theme": "Dark", "Accent": "#FF8800" } }
{ "action": "inspect" }
{ "action": "click", "element": "Shop/Buy" }
{ "action": "type", "element": "Search", "text": "sword", "submit": true }
{ "action": "unmount" }
```

- `mount` takes a story module, a ScreenGui, or a GuiObject. Stories render
  through the bundled renderer from their current source. ScreenGuis and
  GuiObjects are cloned; the originals are never changed, and scripts inside
  them do not run in edit mode. The result lists the story's controls (name,
  type, value, options or limits).
- Story previews hot-reload. Editing the story or any module it requires (by
  hand, through MCP script tools, or through file sync) makes the renderer
  reload it in place: the previous load is unmounted and cleaned up, fresh
  source is required, and the story remounts into the same preview. Controls
  set through `preview_ui` are re-applied to each reload; ones whose control
  was removed or changed type are reported as `controlsDropped`. Every action
  waits (up to 15 s) for an in-flight reload and reports reload activity in a
  `reload` field. A failed reload (for example a syntax error) is reported as
  `reload.error`; `click`, `type`, and `set_controls` fail until the source is
  fixed, and the next edit reloads it. After a reported `loading` or `failed`
  state, the next action reports `status: "ready"` once the story settles. An
  edit made on disk is only seen once file sync (Rojo, Carbon) has written it
  into Studio: an action sent before that does not wait for it and reports
  nothing, although a screenshot may already show the reloaded story if sync
  lands during `settle_seconds`; the following action reports the reload.
  Native ScreenGui and GuiObject previews are static clones and do not reload.
- The preview lives in a non-archivable `__MCPUiPreview_*` ScreenGui under
  StarterGui with a very high DisplayOrder and a neutral backdrop
  (`backdrop: false` shows the game UI and 3D view behind it). StarterGui keeps
  it out of saves and playtests, and virtual clicks reach it in edit mode
  (clicks over CoreGui UI are rejected by Studio). If
  `StarterGui.ShowDevelopmentGui` is off, the preview turns it on and restores
  it on unmount.
- `click` targets an element's centre, or the nearest point of it that no
  CoreGui UI (the top bar) or other preview object covers (`clickNote` says
  so), or `x`/`y` read off the last `preview_ui` screenshot, through
  `UserInputService:CreateVirtualInput()`. A failed story mount or reload
  leads with the story's Luau error and its own stack frames, unwrapped from
  Vide's nested `effect error` text, followed by the full error.
  `type` focuses a TextBox, sends the text, and presses Return when `submit`
  is true.
- `mount`, `set_controls`, `click`, `type`, and `screenshot` wait
  `settle_seconds` (0–5, default 0.25) and return a screenshot; `inspect`
  returns the GuiObject tree (paths, classes, visibility, screen rects,
  Text/Image, button and TextBox flags), capped at 300 nodes.
- The preview unmounts on `unmount`, after 10 idle minutes, when a playtest
  starts, and when the plugin unloads. `preview_ui` refuses active playtests and
  never touches a separately installed renderer plugin.

### `preview_ui` as an omp tool on a released server

The same preview core also ships as a standalone omp custom tool that needs no
plugin rebuild: it rides any released `@chrrxs/robloxstudio-mcp` server.

```bash
npm run build:preview-tool                         # plugin artifact + bundle into .local/preview-ui-tool
node scripts/build-preview-bundle.mjs --install    # writes ~/.omp/agent/tools/preview_ui
```

`scripts/build-preview-bundle.mjs` (with `rojo` and `lune` on PATH) reshapes
the built plugin into `preview-ui.rbxm`: the core
(`studio-plugin/src/modules/preview/UiPreview.ts`), the modules it imports,
the roblox-ts runtime and the story renderer, without the plugin bootstrap.
The tool (`omp-tool/preview_ui/index.ts`) is an MCP client of the server's
streamable HTTP endpoint (`PREVIEW_UI_MCP_URL`, else port `ROBLOX_STUDIO_PORT`
or 58741; token from `ROBLOX_STUDIO_AUTH_TOKEN` or
`~/.robloxstudio-mcp/auth-token`). It imports the bundle with `import_rbxm`
into a non-archivable `ServerStorage.__OmpPreviewUi` folder (again when the
bundle version changes), calls the core through `execute_luau` (the MCP
plugin's VM keeps the module and its preview state between calls), and
captures with `capture_screenshot`. It has the same parameters and behaviour
as the MCP tool. Playtest start and idle expiry are detected by the core's own
monitor; plugin unload uses the MCP plugin's `Unloading` signal. The bundle
stays loaded after `unmount` for reuse and is never saved.

The corresponding-source archive rebuilds without a Git checkout. Its copy of
`vendor/ui-renderer/UPSTREAM_COMMIT` records the source pin.

## Licensing

The story renderer is GPL-3.0, so `MCPPlugin.rbxmx` and the
`@chrrxs/robloxstudio-mcp` package are distributed as a combined work under
GPL-3.0-only; attribution is in `packages/robloxstudio-mcp/NOTICE`. The
original MCP server and plugin source is MIT (root `LICENSE`); the vendored
renderer, the preview adapter in `studio-plugin/ui-renderer/`, and its
`upstream.patch` overlay are GPL-3.0. The original MIT notice ships as
`LICENSE-MIT` alongside `LICENSE` (GPL-3.0) and `NOTICE`. Prepack stages those files plus
`studio-plugin/MCPPlugin-source.tar.gz`, the complete corresponding source
(MCP plugin source and build scripts, pinned renderer source/patches/configs/
lockfile, the adapter, bundled Luau package sources and licenses, and
`BUILDING.txt` rebuild instructions). Postpack removes them. The inspector
package remains MIT.

On WSL the `.rbxmx` is auto-installed into `/mnt/c/Users/<you>/AppData/Local/Roblox/Plugins/`, and the local build script removes the other plugin variant from that folder. Set `MCP_PLUGINS_DIR` to override. **Fully close and reopen Studio** after a plugin rebuild, and verify only the one variant you intend to test remains in the Plugins folder.

Do not leave both `MCPPlugin.rbxmx` and `MCPInspectorPlugin.rbxmx` in the Studio Plugins folder; Studio loads both and they can register duplicate runtime peers.

## Credential lock helper

Studio is stopped only while the server holds Studio's own sign-in locks, so a
Studio is never killed halfway through refreshing the sign-in that every Studio
on the host shares (see `packages/core/src/studio-credential-lock.ts`). On
Windows and WSL PowerShell takes the locks. Under Wine they live in the
prefix's wineserver, so the server runs
`packages/core/assets/studio-credential-lock.exe` through the Wine launcher.
That helper is built from `packages/core/native/studio-credential-lock.c` with
a pinned, checksum-verified Zig, byte for byte reproducibly, and the server
refuses to run a helper whose SHA-256 differs from
`CREDENTIAL_LOCK_HELPER_SHA256`:

```bash
npm run build:credential-lock   # rebuild after editing the C source, then update the pinned hash
npm run check:credential-lock   # verify the committed helper rebuilds identically
```

## Feature completion gate

A feature is not complete until the short live Studio gate passes:

```bash
npm run test:e2e
```

This checks representative edit-mode, playtest, server, and client behavior.
Before launching Studio, the gate recompiles and assembles
`studio-plugin/MCPPlugin.rbxmx` from the current worktree, then installs that
exact file into its isolated plugin directory. The artifact-only build does
not alter your normal Studio plugin folder, and the installer never falls back
to a published release.
Run the targeted E2E for any specialized subsystem the feature changes. The
auto-install, full functional, lifecycle, and parallel-isolation suites are
reserved for relevant changes and the release gate:

```bash
npm run test:e2e:full
```

See [`tests/README.md`](../tests/README.md) for the selection guide and
individual commands.

## Releasing

`npm run publish:all` publishes the exact tarballs that passed the release
gate, bound to a clean commit. It never edits versions or rebuilds:

```bash
npm run release:sync-versions -- <version>   # then commit
npm run test:e2e:full                        # writes release/release-record.json
npm run publish:all                          # verifies the record, publishes its tarballs
```

Missing, stale (over 7 days), failed, skipped, or mismatched evidence stops
publication. The explicit `--emergency-override --reason "..."` escape hatch
is logged to `release/overrides.jsonl`. See
[Publishing a release](../tests/README.md#publishing-a-release).
