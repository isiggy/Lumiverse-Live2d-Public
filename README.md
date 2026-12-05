# Live2D Avatars for Lumiverse

A [Spindle](https://docs.lumiverse.chat/) extension for [Lumiverse](https://github.com/prolix-oc/Lumiverse) that brings **Live2D animated models** to your chats as character avatars. It replicates the functionality of the [SillyTavern Live2d extension](https://github.com/SillyTavern/Extension-Live2d) on top of Lumiverse's extension APIs.

Supports **Cubism 2.1** (`*.model.json`) and **Cubism 3/4/5** (`*.model3.json`) models.

## Features

- **Model library** — import Live2D model folders as `.zip` archives straight from the browser. Files are stored in the extension's private storage and cached client-side (Cache Storage) for instant reloads. Shown as tiles with a thumbnail of each model (taken the first time it's shown; *Update thumbnail* under *Model settings* retakes it) or as a list, filtered by name and sorted by name, import date or size.
- **Per-character bindings** — assign a model to each character; the avatar loads automatically when you open that character's chat. The character and model dropdowns have a search field once the list gets long.
- **Group chats** — every member with a model is on stage at once. The stage is split into equal columns, one per member with a model, left to right in member order, which is where each model starts out; drag a model to place it anywhere on the screen (its X offset runs from its column's middle at 0 to the screen's left and right edges at -100 and 100), and *Fit to canvas* puts it back in its column. At zoom 1 a model keeps within its column's width (a solo chat's one column is the whole stage, as before). Talking, emotion and click animations play on the member they belong to, and clicking a member's model with *Reply to click messages* on gets the reply from that member. Members joining or leaving re-lay the stage out. With the [Spine Avatars](https://github.com/isiggy/Lumiverse-Spine-Public) extension installed too, members can have a Live2D or a Spine model: the two extensions share the columns, so one group chat shows both kinds side by side. Where models overlap, right-click one (or touch and hold it) for *Send to front* / *Send to back*, which choose which one is drawn on top and gets the clicks, across Live2D and Spine models alike (the same two buttons are in a member's Model settings). The stacking order is saved per character.
- **Settings files** — *Export settings* saves a character's model and animation settings for its model to a `.json` file; *Import settings* loads one onto the selected character, binding it to the file's model (found by id, then name). The file format is shared with the Spine Avatars extension, which refuses Live2D files and vice versa.
- **Emotion-driven animation** — new character messages are classified into one of the classic 28 emotions (`joy`, `anger`, `surprise`, …) with a quiet LLM generation, and each emotion can be mapped to a model expression and/or motion. Alternatively reuse Lumiverse's own expression detection (`EXPRESSION_CHANGED`) or turn it off.
- **Talking mouth animation** — the mouth-open parameter is animated while the character "speaks", scaled by message length (configurable speed and per-character duration; parameter auto-detected with the same fallbacks as the ST extension).
- **Hit areas & interactions** — tap a part of the model (head, body…) to play an expression or motion set for that hit area, optionally sending a message into the chat and auto-triggering a reply ("Reply to click messages"). Uses the hit areas the model file defines, plus any you draw on the model yourself, per model; new models play their own tap motions (`Tap`, `TapHead`, `touch_body`…) out of the box.
- **Cursor following** — the model's head/eyes/body follow your cursor, with per-model parameter overrides (`ParamAngleX/Y/Z`, `ParamBodyAngleX`, `ParamBreath`, `ParamEyeBallX/Y`) and automatic detection of legacy parameter names.
- **Layout controls** — zoom / X / Y / rotation sliders (type an exact value next to each, or ↺ to reset it), plus drag-and-drop positioning (positions persist as percent offsets, same formula as the ST extension). Anything a model draws outside its own canvas (full-scene models often carry oversized backdrop art) is hidden by default, so a zoomed-out model ends at its canvas edge; a per-model checkbox turns that off.
- **Background mode** — a global toggle that draws the model behind the chat instead of over it, so messages and the input bar sit on top of it like a wallpaper. Needs `app_manipulation`. Taps still reach the model wherever the chat leaves it showing (the empty space around and between messages) and play its hit areas and *On click*; a press that moves, is held, or selects text stays the chat's, so scrolling and selecting work as usual. Messages, the input bar and buttons keep their own clicks, and the model can't be dragged through the chat. The model is drawn over any wallpaper or scene background, so their opacity setting only fades the wallpaper.
- **Chat-open / default / click animations** — play an animation when a chat opens (with delay), fall back to a default animation when an emotion has no mapping (or loop it, so its motion plays whenever nothing else does and its expression returns after others), and configure the default click behavior.
- **Poses and switches** — models whose taps move them into another idle pose with its own hit areas, or switch a part such as a hairstyle, work as in their game: the extension finds the poses and switch parameters in the model and stays in a tapped pose (see *Hit areas*).
- **Debug tools** — show model frame & hit areas, force animation (reset model before each motion, for models without a stable idle state), force animation looping, and a reload button.
- **Buttons in the chat menu bar** — in the row of icons above the message input: reload the Live2D models, put every model in the chat back in its first pose (*Back to the first pose*), and turn hit area hints on and off. Global → *Buttons in the chat menu bar* chooses which show. They're also under Extras (…). Lumiverse puts extension icons after its own and only lets you rearrange its own, unless the Lumiverse Suite extension is enabled: then *Customize composer* (the gear at the end of the row) can add these three anywhere in the row, and one added there takes the place of the fixed one.
- **Hit area hints** — Global → *Show hit area hints* (or the ✦ button in the chat menu bar) puts a small star at the middle of each hit area that does something when tapped, without outlining it or dimming the model. Where a smaller area covers that middle, the star moves to the nearest spot that still taps this area. Stars follow the model's pose, zoom and rotation, and show in group chats and background mode.
- **ST settings presets** — if a model folder ships a `sillytavern_settings.json`, it is applied automatically the first time the model is used.
- **Settings tab** — Global and Debug at the top, then your character's model and its settings, then the model library; rarely used sections (test classification, cursor tracking, mouth) start collapsed, and the tab remembers which sections you opened or closed. *Show help text* (Global) hides the explanations under the settings once you know them.
- **Command palette** — `Live2D: Open Settings`, `Live2D: Reload Models`, `Live2D: Toggle Enabled` (Ctrl/Cmd+K).

## Installation

Install from the Lumiverse **Extensions** panel with this repository's GitHub URL, or via the REST API:

```
POST /api/v1/spindle/install  { "url": "https://github.com/isiggy/Lumiverse-Live2d-Public" }
```

The repository ships prebuilt bundles in `dist/`, so no build step is needed at install time.

## Permissions

The extension works with whatever you grant and degrades gracefully:

| Permission | Used for | Without it |
|---|---|---|
| `app_manipulation` | rendering the avatar as a full-app overlay | the avatar renders inside the Live2D drawer tab preview |
| `generation` | LLM emotion classification | no automatic emotion detection (native/off modes still work) |
| `chats` | reading which characters are in the active chat | group chats show only the chat's first character |
| `chat_mutation` | sending hit-area interaction messages | no interaction messages |
| `chats` | resolving which character the active chat belongs to | falls back to the frontend's active-chat context |
| `characters` | listing characters by name in the binding UI | bind models to the current chat's character only |

## Usage

1. Open the **Live2D** tab in the sidebar drawer (or press Ctrl/Cmd+K and search "Live2D").
2. Grant the requested permissions from the banner (or from the Extensions panel).
3. **Import a model**: zip a Live2D model folder — the `*.model3.json` / `*.model.json` file plus its textures, motions, expressions, physics — and use *Import model (.zip)*. Nested single-root zips are handled automatically.
4. **Bind it to a character** under *Character model*.
5. Open that character's chat — the avatar appears. Configure scale/position, mouth and cursor parameters, animations, emotion mappings, and hit areas under *Model settings*.

### Emotion mappings

Under *Emotion mappings*, pick an expression and/or motion for each of the 28 classify labels. When a mapping is `none`, the *Default* animation plays instead. Use the ▶ buttons to preview any mapping on the live model, and *Test emotion classification* to see what label a given text produces.

An emotion's motion can also be one of the model's taps, listed under *Taps* in the motion dropdown: a hit area (*Tap Head*) or *On click*. It then plays what that tap is set to under *Hit areas*: its motion, and its expression unless the emotion sets its own. The tap's message isn't sent.

### Hit areas

Under *Model settings > Hit areas*, every hit area gets a row: expression, motion, an optional message, and ▶ to preview it. Tapping the model (pressing and releasing without dragging) plays the row of the area under the pointer; where areas overlap, such as a head inside a body, the smallest one wins, and a tap anywhere else on the model plays *On click*. If a message is set, it is sent as you; with *Reply to click messages* on the character replies immediately.

- **From the model file**: the `HitAreas` of a model3.json (or `hit_areas` of a Cubism 2 model.json). An area with an empty name is listed by its Id.
- **Found in the model**: when the file lists none, art meshes named like hit areas (`TouchHead`, `TouchBody`, `HitAreaHead`…) are used instead, as long as they're on the model's canvas in its starting pose. Models from games often come this way (Azur Lane's, like baifeng_3, wire their `Touch…` meshes up in the game's own code). A mesh's area gets the motion group named like it (`TouchHead` plays `touch_head`).
- **Drawn on the model**: many models, especially ones taken from games, define no hit areas. Type a name, press *Add area*, and drag a rectangle over that part of the model. The rectangle belongs to the model's canvas, so it follows the model when you move, zoom or rotate it. Rename an area in its name field, *Redraw* it, or delete it with ✕.
- **Show hit areas on the model** outlines them (blue from the model file, orange drawn by you) and briefly highlights the one you tap.
- **Search and Sort** above the list (from four areas on): typing narrows the list by name; *Sort* orders it by name in natural order (TouchIdle2 before TouchIdle13), by pose (the first pose's areas first) or as the model lists them.
- The motion, *Then* and *Switch* dropdowns (and the motions under *Animations* and *Emotion mappings*) have a search field and list motions and parameters in natural order.
- **Use the model's tap motions** fills areas that play nothing yet with the model's motion groups named for them (`Tap@Head`, `TapHead`, `tap_head`, `touch_head` for an area called *Head*), and *On click* with a `Tap`, `touch` or `TapBody` group. A newly bound model gets this automatically.

#### Poses and switches

Some models, Azur Lane's especially, have several idle poses, and each pose shows its own set of hit areas: in yuanchou_3, tapping *TouchIdle2* plays `touch_idle2`, which ends with her sitting in another pose (`idle2`), where *TouchIdle3*, *TouchIdle6*… take over from the first pose's areas. The extension reads this from the model itself (which `Touch…` meshes each idle motion puts on the canvas, and which idle motion each tap motion ends in) and sets it up when the model is bound:

- **Then: …** on an area's row is the pose the model stays in after that area's motion, instead of going back to its default idle. *Then: as usual* goes back to the pose the model was in. Areas that only appear in other poses are tagged with them (*in idle2*), and only the current pose's areas take taps and are outlined.
- **Switch: …** steps a parameter to its next value on each tap, wrapping round, to swap a part of the model: yuanchou_3's *TouchDrag20* switches `TouchFa`, her hairstyle. Switched parts are saved per model, so they stay after a reload. The extension picks the switch whose values change the most of that area's art; it's a guess, so change it if another part should switch.
- **Back to the first pose** and **Undo switches** under the list put the model back as it started. The chat menu bar has a button for *Back to the first pose* too, for every model in the chat.

Hit areas also catch taps where the model's art is transparent (around the hair, say), as long as they have something to play. In background mode they work through the empty parts of the chat, as noted above.

## How it works

- **Backend** (`dist/backend.js`, Bun worker): stores settings + model files in extension user storage, unpacks ZIPs (via [fflate](https://github.com/101arrowz/fflate)), streams model files to the browser in chunked messages, classifies emotions with `spindle.generate.quiet`, and relays chat lifecycle events.
- **Frontend** (`dist/frontend.js`): injects the Live2D runtimes, renders the stage with PIXI + pixi-live2d-display into an app overlay (`ctx.ui.mountApp`) or the drawer tab, and drives all interaction. Model files are loaded from blob URLs via `ModelSettings.replaceFiles`, so nothing is ever served from disk paths.
- The overlay is a `position: fixed` full-viewport canvas with `pointer-events: none`, so it never blocks the app. Clicks and drags are picked up at the document level and go to the model only when they land on one of its visible parts, nothing (like a drawer or modal) is drawn above it there, and the element underneath isn't a control such as the message box, a button or a link.

## Development

```bash
bun install
bun run typecheck
bun run build     # writes dist/backend.js + dist/frontend.js
```

To try the extension in a real local Lumiverse instance (Linux), use `scripts/dev/lumiverse.sh`: `setup`, `start`, `deploy`, then `e2e` for a headless check that the avatar renders. `CLAUDE.md` explains each step and the environment workarounds.

## Bundled third-party runtimes (`vendor/`)

The `vendor/` directory contains the same runtime builds shipped by the SillyTavern Live2d extension, embedded into `dist/frontend.js` at build time:

- `pixi.min.js` — [PixiJS](https://pixijs.com/) v6.5.2, MIT License
- `index.min.js`, `extra.min.js` — [pixi-live2d-display](https://github.com/guansss/pixi-live2d-display) (patched build with eye-offset support), MIT License
- `live2dcubismcore.min.js` — Live2D Cubism Core for Web, © Live2D Inc., distributed under the [Live2D Proprietary Software License Agreement](https://www.live2d.com/eula/live2d-proprietary-software-license-agreement_en.html)
- `live2d.min.js` — Live2D Cubism 2.1 core library, © Live2D Inc.

Live2D and Cubism are trademarks of Live2D Inc. This project is not affiliated with Live2D Inc. If you distribute an application containing the Cubism Core, review Live2D's license terms.

## Known limitations

- A character bound to a model in both Live2D Avatars and Spine Avatars gets one column, with both models drawn in it.
- Motion sounds referenced by models play only if the browser allows autoplay.
- Very large models (hundreds of MB) transfer to the browser on first load; subsequent loads come from the local cache.

## License

MIT (see `LICENSE`). Bundled third-party runtimes keep their own licenses as listed above.
