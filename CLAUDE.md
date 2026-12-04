# Lumiverse Live2D extension

A Spindle extension for Lumiverse that shows Live2D models as character avatars (a port of SillyTavern's Extension-Live2d). See README.md for features.

## Layout

- `spindle.json`: extension manifest.
- `src/backend.ts`: runs in a Lumiverse-managed Bun process. Settings and model storage, ZIP import, streaming model files to the browser, LLM emotion classification.
- `src/frontend.ts`: browser entry. Wires the stage, settings tab and backend messages together.
- `src/frontend/stage.ts`: PIXI + pixi-live2d-display rendering and model interaction. Every chat member with a bound model is drawn on its own canvas over the stage (clipping erases pixels, so models can't share one), in equal columns in member order; layout, drag and Fit are relative to the model's column (a solo chat has one column). The backend reads the members from `chat.metadata.character_ids` (`metadata.group === true`) and sends them as `chat_context` / `chat_members`. `columns.ts` shares the columns with the Spine extension through a registry on `window`, so a group chat can mix Live2D and Spine members; it's the same file in both repos, keep them in step. It also stacks every model of both extensions in one order (per-character `characterLayers`, Send to front / Send to back): over the app the canvases don't go in the stage host but in a shared layer element (`[data-lumiverse-avatar-layer="front"|"background"]`, created by whichever extension needs it first), sorted by rank, and a click goes to the topmost model under the pointer through hit tests both extensions register. In background mode the chat is above the models, so `topmostAt` looks through the chat's elements that draw nothing at the point (no background, backdrop blur, text, control or media: the chat body, column and message list where they're empty) and reports such a hit as `through`: the stage then leaves the press to the chat and only counts it as a tap if it's released quickly without moving or selecting text. The overlay host only sizes the stage. `ui.ts` is the settings tab, `assets.ts` the model file cache, `runtime.ts` loads the vendored libraries (and patches pixi-live2d-display's Cubism 4 shaders to work per WebGL context, since each model has its own), `tus.ts` the upload client, `thumbnail.ts` turns a stage capture into a library thumbnail, `hit-areas.ts` reads the model file's hit areas and guesses its tap motions (the stage hit-tests those and the areas drawn per model, stored in model canvas fractions, in the model's local coordinates). `poses.ts` reads a model's poses and switches once per load (see below).
- `src/shared/`: the settings schema, the frontend/backend message types, and `settings-file.ts`, the export/import file format (shared with the Spine extension; keep the two copies in step).
- Settings tab building blocks (`ui.ts`, same in both repos): `section()` is a `<details>` whose open/closed state is remembered per title in localStorage; `field()` lines a label up with its control(s); `slider()` has a typed number next to it and a ↺ reset to the default, and its range input carries the label as `aria-label`, which is how e2e finds sliders. A checkbox's optional hint sits inside its `<label>`, so e2e matches the label's first span, not its whole text. `help()` is a `note()` that Global → *Show help text* hides (it toggles `l2d-hide-help` on the root, which also hides checkbox hints); keep `note()` for status and empty states. Order: Global, Debug, Character model, Model settings, Model library, Test emotion classification.
- The Character model dropdowns are Lumiverse's own searchable select (`ctx.components.mountSelect`), mounted after each render into placeholders and destroyed on the next; e2e drives them by clicking the trigger and the `[role="option"]` rows.
- The chat menu bar buttons (the icons above the message input: reload, back to the first pose, hit area hints) go in Lumiverse's `chat_actions` mount (`ctx.ui.mount`) and are styled like the host's own icons. That mount is a fixed slot after the icons the user can rearrange (`ComposerActionBarLive` in `InputArea.tsx`), so they can't be reordered there. The same three are also registered as input bar actions (`registerInputBarAction`): those show under Extras (…), and with the Lumiverse Suite extension enabled the composer's customizer (Customize composer) can place them anywhere in the row. A button the customizer placed in the row (same `aria-label`) hides the fixed one, so nothing shows twice.
- Hit area hints (`Stage.drawHints`): a star per tappable area (mapped, and on canvas in the current pose), drawn every frame in model coordinates but counter-rotated and at a constant screen size; moved off the middle when a smaller area covers it, since the smallest area wins a tap. `data-live2d-hints` on the canvas holds their positions for e2e.
- Long dropdowns (motions, Then, Switch) are `searchSelect()` in `ui.ts`, a button plus a popup on `document.body` with a search field, not native selects or Lumiverse's `mountSelect` (a model's settings can hold a hundred of them). e2e reads `data-value` and clicks `.l2d-sselect-pop [role="option"]` (`choose()` / `pickedValue()` in `e2e.mjs`). Motion groups, parameters and hit areas sort with the numeric collator (`byName`).
- `vendor/`: Live2D and PIXI runtime builds, embedded into `dist/frontend.js` at build time.
- `dist/` is committed, because Lumiverse installs straight from the repo. Rebuild before committing source changes.

## Build

`node_modules` doesn't survive between cloud sessions, so run `bun install` first.

```bash
bun install && bun run typecheck && bun run build
```

## Testing in a real Lumiverse instance

Use `scripts/dev/lumiverse.sh`; don't set Lumiverse up by hand. In a Claude Code session, put its work directory in the session scratchpad:

```bash
export LUMI_WORK=<scratchpad>/lumi
scripts/dev/lumiverse.sh setup    # ~20s: Bun 1.4, clone Lumiverse, install deps
scripts/dev/lumiverse.sh start    # background server on http://127.0.0.1:7860 (owner / live2dtest123)
scripts/dev/lumiverse.sh deploy   # build this repo, install or update the extension, grant permissions, enable
scripts/dev/lumiverse.sh e2e      # headless: create a Haru chat, import and bind the Haru model, check it renders
```

`e2e` prints `OK: avatar overlay is on screen` and writes screenshots to `$LUMI_WORK/shots/`. After changing code, run `deploy` then `e2e` again.

- `e2e --model path/to/model.zip` tests a specific model instead of Haru. The extension names an imported model after its zip file, so `e2e` finds it by that name and imports it only if it isn't in the library yet.
- `e2e --library` then tests the model library (thumbnail, sorting, filter, tiles and list, persistence), search in the model dropdown, and settings file export and import. It imports six copies of the model zip under other names, so the dropdown has enough options to show its search field.
- `e2e --group` tests a four-member group chat (`seed-group` creates it): each member's model in its own column of the stage, a drag moving only one model, and the stage re-laying out when a member leaves and comes back. Repeat `--model` to give members different models in turn. Add `--spine-model path.zip` (repeatable, after deploying the Spine extension from its repo with `LUMI_PASS=live2dtest123` and the same `LUMI_WORK`) to give every other member a Spine model: it then also checks that each extension draws only in its own members' columns and that turning Spine off hands its columns back.
- `e2e --hit-areas` then tests hit areas (Model settings > Hit areas): draws an area on the model's face, gives it a motion, and taps it upright, rotated and after a reload; with a model whose file defines hit areas (`models` gives Haru and Shizuku), or whose art meshes are named like them (baifeng_3's `TouchHead`…), it also taps one of those. The stage records each tap on the model's canvas (`data-live2d-tap`: the area hit, empty for *On click*; `data-live2d-taps`: a count), which is what the test reads. `e2e --group` also checks that a tap reaches only the tapped member's canvas. Add `--background` to then repeat taps with the model as the chat background (through the empty chat they reach the model; a drag, a long press, a message and the input don't) and check that an emotion set to a tap plays the tap's motion (`data-live2d-motion` on the canvas: the last motion started).
- `e2e --hints` checks the chat menu bar buttons and hint mode: stars at the areas' middles, a tap on each star hitting its area (upright, rotated and zoomed), background mode, and turning it off. Run it after `--hit-areas` on a model without file areas (haru_ja), so it has a drawn one. `e2e --group --hints` checks every member's model has stars (use yuanchou_3). `--poses` also checks the menu bar's first pose button and the hit areas' Search and Sort and the motion dropdown's search.
- `e2e --poses` (with a model that has several idle poses, such as yuanchou_3) taps an area that changes pose and checks the model stays in the new pose with the new pose's areas (`data-live2d-pose`, `data-live2d-areas`: the outlined areas' centers, written every 500 ms with *Show hit areas* on), taps one of those, steps a switch through its values (`data-live2d-switches`), checks it survives a reload, and saves `poses-*.png` screenshots. baifeng_3's motions run far slower than real time in headless swiftshader (the PIXI ticker caps its step), so use yuanchou_3 for this.
- `LUMI_LOAD_TIMEOUT_MS` raises how long `e2e` waits for the model to appear (default 3 minutes).
- `e2e --slow` sends the browser's traffic through a 3 MB/s proxy (`scripts/dev/throttle-proxy.mjs`), like a remote user. Use it for anything that touches model downloads: over loopback the browser keeps up with any amount of data, so transfer bugs don't show.

Other commands: `stop`, `restart`, `status`, `logs [n]`, `seed` (character and chat only), `models` (Haru and Shizuku test ZIPs in `$LUMI_WORK/models/`). `export` the variable rather than prefixing one command, since every command reads it.

### Pitfalls the script handles (don't rediscover them)

- **Old Bun.** The preinstalled Bun is 1.3.x and Lumiverse refuses to start below 1.4. `bun.sh` is blocked by the network proxy, so the script downloads Bun from GitHub releases.
- **Extension backend crashes with `TypeError: Unable to deserialize data`.** Lumiverse runs extension backends with `bun` from PATH (the old one), and the IPC handshake between Bun versions fails. The script sets `LUMIVERSE_BUN_METHOD=direct` and `LUMIVERSE_BUN_PATH` so they use the same Bun as the server.
- **`EAFNOSUPPORT` on listen.** Lumiverse binds `::` and the container has no IPv6. The script sets `LUMIVERSE_HOST=0.0.0.0`, which newer Lumiverse reads, and patches `src/main.ts` to bind `0.0.0.0` on versions that hard-code `::`.
- **Server exits asking for the setup wizard.** It needs `OWNER_PASSWORD` (and `OWNER_USERNAME`) on first boot to create the owner account.
- **No web app build needed.** Lumiverse commits a prebuilt `frontend/dist`; the server just needs `FRONTEND_DIR` pointing at it.
- **Stopping the server.** Use `lumiverse.sh stop`, which kills the saved PID. `pkill -f "src/index.ts"` also matches the Bash tool's own shell command and kills it (exit code 144).
- **REST quirks.** Log in with `POST /api/auth/sign-in/username` and keep the cookie. `GET /api/v1/spindle/` with a trailing slash returns the web app's HTML. Without the slash it returns `{ extensions: [...] }`.
- **Locally installed extensions** go in `$DATA_DIR/extensions/<identifier>/repo/` and are registered with `POST /api/v1/spindle/import-local`. They install operator-scoped.

### Browser testing notes

- Playwright uses the preinstalled Chromium at `/opt/pw-browsers/chromium`. Pass `--enable-unsafe-swiftshader` or WebGL (and the model) won't render.
- The Live2D drawer tab can be scrolled out of the sidebar, so click it from the DOM (see `scripts/dev/e2e.mjs`).
- A test harness that fakes the host `ctx` is not enough: the first-version bug (zero-height overlay) only showed up in the real app. Check with `e2e`.

## Poses, switches and Cubism memory

- **Poses**: in Azur Lane-style models each idle motion (`idle`, `idle1`…) sets a parameter (yuanchou_3's `CFK`) that decides which `Touch…` meshes are on the canvas, so each idle pose has its own hit areas. A tap motion such as `touch_idle2` ends on the first frame of another idle motion. `analyzePoses()` applies each motion's first and last frame to the model, matches end frames to idle start frames (`frameDistance`, with a minimum share of parameters and a clear margin over the second best so near-misses don't count), records which detected areas each pose shows, and pairs leftover tap motions to areas by the pose they end in. `applyPoseGuesses()` in `hit-areas.ts` fills `pose` (and `param`) on hit areas that haven't been set yet. The stage then plays the pose's idle group instead of the default (`entry.pose`) and hit-tests only the areas the model draws at that moment.
- **Switches**: integer parameters named `Touch…`/`Hit…` with 2 to 10 values that only change which meshes show (`TouchFa`, the hairstyle). The idle motions hold them at 0, so the stage sets `switch_values` in `beforeModelUpdate`, after motions.
- pixi-live2d-display's Cubism 4 idle group is `Idle`; models whose group is `idle` never idled until `matchIdleGroup()`.
- **Cubism memory**: the core starts with a 16 MB heap and grows it when a model needs more, but models made before the growth keep views of the old buffer: they freeze and parameter writes stop showing. `runtime.ts` starts the heap at 128 MB, and the stage reloads (at most twice in a row) if a load still grows it (baifeng_3 takes it to 256 MB). An analysis measured on a stale model is thrown away.

## Sending data to the browser

`spindle.sendToFrontend` messages reach the browser through Bun's WebSocket pub/sub, which **silently drops** messages once about 16 MB is queued for a connection. A large model pushed in one burst lost chunks and hung at "Loading model details…" until it timed out. That's why the browser pulls model files a few 1 MB chunks at a time (`src/frontend/assets.ts`, `get_model_manifest` / `get_model_chunk` in `src/backend.ts`) and re-requests chunks that don't arrive. Keep anything large on that pattern rather than pushing it.

## Reference

docs.lumiverse.chat is blocked by the network proxy. The same docs are in the Lumiverse repo under `developer-docs/docs/`, at `$LUMI_WORK/Lumiverse` after `setup`. Host internals worth knowing:

- `frontend/src/components/spindle/SpindleAppMount.tsx`: an `app-overlay` mount is a zero-height `position: relative` element at the end of the app root. That's why the stage host uses `position: fixed`.
- `src/spindle/runtime-transport.ts`: how extension backends are spawned.
- `src/routes/spindle.routes.ts`: extension install, enable and permission endpoints.
- Messages: Lumiverse documents a `CHARACTER_MESSAGE_RENDERED` event but never emits it. A reply's message is created once it has finished streaming (`MESSAGE_SENT`) and a regenerated reply arrives as `MESSAGE_SWIPED` with `action: 'added'`. In a group chat the message's `extra.character_id` names the member who wrote it (`extra.greeting_character_id` for greetings).
