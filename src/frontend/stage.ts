/**
 * The Live2D stage: owns the PIXI applications, the loaded models, interaction
 * (drag, hit areas, cursor following), the talking mouth animation, and
 * expression/motion playback. Ports the behavior of the SillyTavern Live2d
 * extension's live2d.js onto a Lumiverse overlay or embedded container.
 *
 * Every character in the chat that has a model gets one: one in a solo chat,
 * one per member in a group chat, each on its own canvas stacked over the
 * stage (clipping a model erases pixels, which must not reach the others).
 * Over the app the canvases go in a layer shared with the Spine extension and
 * are stacked in one order with its models (Send to front / Send to back).
 * The stage is split into equal columns, one per member with a model, left to
 * right in member order, and each model is laid out inside its column: X/Y
 * offsets are a percent of half the column, and Fit to canvas fits the column.
 * In a group, scale 1 also keeps the model inside its column's width. Members
 * with a Spine model (from the Spine Avatars extension) get columns too; see
 * columns.ts.
 */

import type { ModelAssets, ModelBundle } from './assets';
import {
  type Columns,
  type LayerKind,
  type Stacked,
  LONG_PRESS_MS,
  type MenuItem,
  SharedColumns,
  avatarLayer,
  modelMenu,
  offsetForStageX,
  stageX,
  releaseAvatarLayers,
  sameColumns,
  sameStack,
} from './columns';
import { type HitAreaDef, detectHitAreaMeshes, hitAreaDefsFromBundle, tappedArea } from './hit-areas';
import { type PoseAnalysis, type RawCore, analyzePoses, parseMotion } from './poses';
import { ensureLive2DRuntime } from './runtime';
import { squareThumbnail, THUMBNAIL_RENDER_PIXELS } from './thumbnail';
import {
  type ClickAnimation,
  type CustomHitArea,
  type Live2DSettings,
  type ModelRecord,
  type ModelSettings,
  ID_PARAM_DEFAULT,
  ID_PARAM_PATCH,
  PARAM_MOUTH_OPEN_Y_DEFAULT,
  PARAM_MOUTH_OPEN_Y_PATCH,
} from '../shared/settings';

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** pixi-live2d-display's MotionPriority.IDLE: any other motion interrupts one playing at this priority. */
const MOTION_PRIORITY_IDLE = 1;
/** Motion group the looping default motion is copied into, then used as the model's idle group. */
const DEFAULT_LOOP_GROUP = '__live2d_avatars_default__';
/** How long another expression stays before the looping default expression comes back, unless a motion is still playing. */
const EXPRESSION_HOLD_MS = 5000;
/** How long a model has been on stage before its first thumbnail is taken (its textures and idle pose have settled). */
const THUMBNAIL_DELAY_MS = 1500;
/** How long a tapped hit area stays highlighted while hit areas are shown. */
const HIT_FLASH_MS = 600;
/** A press through the chat on a background model is a tap if released this soon… */
const TAP_MAX_MS = 500;
/** …and this close to where it started (CSS px). */
const TAP_SLOP_PX = 8;
/** Smallest hit area that can be drawn, as a fraction of the model canvas's side. */
const MIN_DRAWN_AREA = 0.01;
/** Hint mode: how far the points of a hit area's star reach from its middle, in CSS pixels. */
const HINT_STAR_RADIUS = 7;
/** Hint mode: where a star tries other spots in its area, the area is split this many times each way. */
const HINT_GRID = 8;
/** Outline colors: hit areas from the model file, the user's own, and one being drawn. */
const MODEL_AREA_COLOR = 0x4aa3ff;
const CUSTOM_AREA_COLOR = 0xffa040;
const DRAWING_AREA_COLOR = 0x5ee08a;
/** This extension's id in the registry shared with the Spine extension (columns.ts). */
const EXTENSION_ID = 'live2d_avatars';

/** Host UI under the pointer that must keep its clicks even where the model is drawn. */
const INTERACTIVE_SELECTOR = [
  'input',
  'textarea',
  'select',
  'button',
  'a[href]',
  'label',
  'summary',
  '[contenteditable]:not([contenteditable="false"])',
  '[role="button"]',
  '[role="textbox"]',
  '[role="menuitem"]',
  '[role="tab"]',
  '[role="slider"]',
].join(',');

export interface ModelDescription {
  expressions: Array<{ name: string; file: string }>;
  /** motion group -> per-motion file names */
  motions: Record<string, string[]>;
  hitAreas: string[];
  /** The hit areas were found among the model's art meshes by name, as its file lists none (known once instantiated). */
  hitAreasDetected?: boolean;
  parameterIds: string[];
  /** The model's canvas size in model units, known once it has been instantiated. */
  size?: { width: number; height: number };
  /** Its idle poses, the hit areas each brings and guesses for their taps (poses.ts); known shortly after it loads. */
  analysis?: PoseAnalysis;
}

export interface StageDeps {
  getSettings(): Live2DSettings;
  getModelRecord(modelId: string): ModelRecord | undefined;
  /**
   * Returns (creating if needed) the per-character per-model settings object.
   * `preset` is a sillytavern_settings.json payload bundled with the model,
   * applied only when the user has no stored settings for this pair yet.
   */
  getModelSettings(
    characterId: string,
    modelId: string,
    description: ModelDescription | null,
    preset?: unknown,
  ): ModelSettings;
  saveSettingsDebounced(): void;
  /** The stage changed a model's position itself (a drag). */
  layoutChanged(): void;
  /** A model's description gained what was read from its motions (poses and their hit areas). */
  descriptionChanged(modelId: string): void;
  /** Show the app's context menu at a viewport point; resolves to the chosen item's key, or null. */
  showContextMenu(x: number, y: number, items: MenuItem[]): Promise<string | null>;
  assets: ModelAssets;
  /**
   * Where the stage draws over the app, in a layer shared with other avatar
   * extensions: in front of the app or as the chat background. Null when it
   * draws in the settings tab instead.
   */
  layer(): LayerKind | null;
  /** Send a hit-area interaction message into the chat, from a click on this character's model. */
  sendInteraction(message: string, characterId: string): void;
  /** Store a model's library thumbnail (an image data URL). */
  saveThumbnail(modelId: string, dataUrl: string): void;
  log(message: string): void;
}

interface LoadedEntry {
  characterId: string;
  modelId: string;
  model: any;
  /** The model's own PIXI application and canvas, the size of the stage. */
  app: any;
  canvas: HTMLCanvasElement;
  /** Place in the stacking order of every model on stage, counted from the bottom. */
  rank: number;
  objectUrls: string[];
  lastMotion: string | null;
  talking: boolean;
  abortTalk: boolean;
  frames: any[];
  /** Erases everything drawn outside the model's canvas; null when clipping is off. */
  clip: any | null;
  /** Last expression played ('none' before any) and when. */
  expression: string;
  expressionAt: number;
  /** The model's own idle motion group, restored when the default stops looping. */
  idleGroup: string | undefined;
  /** Motion currently installed as the idle loop, or null when the model's own idle motions play. */
  loopingMotion: string | null;
  starterTimer: number | null;
  thumbnailTimer: number | null;
  /** Hit areas from the model file, or found among its art meshes (in any of its poses). */
  hitAreaDefs: HitAreaDef[];
  /** The idle motion a tap left the model in ("Then stay in"), looped instead of its own; null for its own. */
  pose: string | null;
  /** Reading the model's poses and the hit areas they bring; settled once done. */
  analysis: Promise<void>;
  /** Outlines and labels of the hit areas, a child of the model; null until first shown. */
  areaFrames: { container: any; graphics: any; labels: Map<string, any> } | null;
  /** The hit area last tapped, highlighted for a moment while hit areas are shown. */
  flash: { name: string; until: number } | null;
  /** When the outlined areas' centers were last written to the canvas (data-live2d-areas). */
  areasNotedAt: number;
  /** Hint stars on the hit areas, a child of the model; null until first shown. */
  hints: any | null;
  /** When the hinted areas' centers were last written to the canvas (data-live2d-hints). */
  hintsNotedAt: number;
}

/** A hit area under a point: its name, what a tap on it plays, and its size (to prefer the smallest). */
interface AreaHit {
  name: string;
  mapping: ClickAnimation;
  size: number;
}

/** A rectangle in the model's local coordinates (model canvas units, y down). */
interface LocalRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** A model's column on the stage, in host CSS pixels. */
interface Column {
  x: number;
  width: number;
  height: number;
}

function dirname(path: string): string {
  const index = path.lastIndexOf('/');
  return index === -1 ? '' : path.slice(0, index);
}

function normalizePath(path: string): string {
  const parts: string[] = [];
  for (const part of path.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return parts.join('/');
}

/** Case-insensitive key lookup used because some models mix `Name`/`name` keys. */
function loose(entry: Record<string, unknown>, key: string): string | undefined {
  const found = Object.keys(entry).find((candidate) => candidate.toLowerCase() === key.toLowerCase());
  return found === undefined ? undefined : String(entry[found]);
}

/**
 * Remove file references that are null or empty (e.g. `"Pose": null`, common in
 * models extracted from games). pixi-live2d-display would otherwise try to
 * resolve them as paths and throw.
 */
function dropEmptyFileReferences(json: any, cubism: 2 | 4): void {
  const refs = cubism === 4 ? json?.FileReferences : json;
  if (!refs || typeof refs !== 'object') return;
  for (const [key, value] of Object.entries(refs)) {
    if (value === null || value === '') delete refs[key];
  }
}

/** How far inside the model canvas the clip cuts: a fraction of its shorter side, and a floor in CSS pixels. */
const CLIP_INSET = 0.004;
const CLIP_INSET_PX = 2;

function modelSize(model: any): { width: number; height: number } {
  return {
    width: model.internalModel?.width || 1,
    height: model.internalModel?.height || model.height || 1,
  };
}

/** Where a drawable (art mesh) is right now, in a model's local coordinates; null if the model has no such drawable. */
function drawableRect(model: any, drawableId: string): LocalRect | null {
  const internal = model?.internalModel;
  const index = internal?.getDrawableIndex?.(drawableId);
  if (typeof index !== 'number' || index < 0) return null;
  // Drawable bounds are in the model's own pixels; its local transform maps them onto the canvas.
  const bounds = internal.getDrawableBounds(index, {});
  const transform = internal.localTransform;
  const a = transform.apply({ x: bounds.x, y: bounds.y });
  const b = transform.apply({ x: bounds.x + bounds.width, y: bounds.y + bounds.height });
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(b.x - a.x), height: Math.abs(b.y - a.y) };
}

/**
 * A loaded model's hit areas: the ones its file lists or, when it lists none,
 * art meshes named like hit areas ("TouchHead") that are on the model's canvas
 * in its starting pose. Game models often park the meshes of hit areas they
 * only use in some scenes far off the canvas; those are left out.
 */
function hitAreaDefsFor(model: any, json: any, cubism: 2 | 4): HitAreaDef[] {
  const listed = hitAreaDefsFromBundle(json, cubism);
  if (listed.length > 0) return listed;
  let ids: string[] = [];
  try {
    ids = model.internalModel.getDrawableIDs() ?? [];
    // Make sure the meshes are posed (the starting pose) before measuring them.
    if (detectHitAreaMeshes(ids).length > 0) model.internalModel.coreModel?.update?.();
  } catch {
    return [];
  }
  const { width, height } = modelSize(model);
  const defs: HitAreaDef[] = [];
  for (const id of detectHitAreaMeshes(ids)) {
    if (defs.some((def) => def.name === id)) continue;
    const rect = drawableRect(model, id);
    if (!rect || rect.width <= 0 || rect.height <= 0) continue;
    const onCanvas = rect.x < width && rect.y < height && rect.x + rect.width > 0 && rect.y + rect.height > 0;
    if (onCanvas) defs.push({ name: id, drawableId: id, detected: true });
  }
  return defs;
}

/** A file of a model's bundle, by its path in the model file, as JSON. */
function bundleJsonReader(bundle: ModelBundle): (file: string) => Promise<unknown> {
  const baseDir = dirname(bundle.settingsFile);
  const lowerCaseIndex = new Map<string, string>();
  for (const path of bundle.files.keys()) lowerCaseIndex.set(path.toLowerCase(), path);
  return async (file: string) => {
    // Once the model is instantiated, its file names have been swapped for the files' object URLs.
    if (file.startsWith('blob:')) return (await fetch(file)).json();
    const resolved = normalizePath(baseDir ? `${baseDir}/${file}` : file);
    const actual = bundle.files.has(resolved) ? resolved : lowerCaseIndex.get(resolved.toLowerCase());
    const blob = actual === undefined ? undefined : bundle.files.get(actual);
    return blob ? JSON.parse(await blob.text()) : null;
  };
}

/**
 * Read a loaded model's poses (poses.ts) when its hit areas are found among
 * its art meshes, and add the hit areas that only show in other poses to
 * `defs`. Null for models whose file lists its hit areas, Cubism 2 models and
 * models with no such meshes.
 */
async function analyzeModel(
  model: any,
  bundle: ModelBundle,
  json: any,
  motions: Record<string, string[]>,
  defs: HitAreaDef[],
): Promise<PoseAnalysis | null> {
  const core = rawCore(model);
  if (!core || bundle.cubism !== 4 || hitAreaDefsFromBundle(json, 4).length > 0) return null;
  if (detectHitAreaMeshes(core.drawables.ids).length === 0) return null;
  const analysis = await analyzePoses({
    core,
    update: () => model.internalModel.coreModel.update(),
    // The model file's own motion paths: instantiating the model swapped the ones in `json` for object URLs.
    motions,
    readMotion: bundleJsonReader(bundle),
    visible: (id) => drawableShown(model, id),
    baseAreas: defs.map((def) => def.name),
  });
  for (const area of Object.keys(analysis.areaPoses)) {
    if (!defs.some((def) => def.name === area)) defs.push({ name: area, drawableId: area, detected: true });
  }
  return analysis;
}

function describeHitAreas(defs: HitAreaDef[]): Pick<ModelDescription, 'hitAreas' | 'hitAreasDetected'> {
  return {
    hitAreas: [...new Set(defs.map((def) => def.name))],
    hitAreasDetected: defs.length > 0 && defs.every((def) => def.detected),
  };
}

function isEmptyMapping(mapping: ClickAnimation | undefined): boolean {
  return (
    !mapping ||
    (mapping.expression === 'none' &&
      mapping.motion === 'none' &&
      !mapping.message &&
      (mapping.pose ?? 'none') === 'none' &&
      (mapping.param ?? 'none') === 'none')
  );
}

/** The Cubism 3+ core under a loaded model; null for Cubism 2 models. */
function rawCore(model: any): RawCore | null {
  const core = model?.internalModel?.coreModel?._model;
  return core?.parameters?.ids && core?.drawables?.vertexPositions ? (core as RawCore) : null;
}

/** Is a drawable on the model's canvas and drawn, as the model is posed now? */
function drawableShown(model: any, drawableId: string): boolean {
  const rect = drawableRect(model, drawableId);
  if (!rect || rect.width <= 0 || rect.height <= 0) return false;
  const { width, height } = modelSize(model);
  if (rect.x >= width || rect.y >= height || rect.x + rect.width <= 0 || rect.y + rect.height <= 0) return false;
  const core = rawCore(model);
  if (!core) return true;
  const index = core.drawables.ids.indexOf(drawableId);
  return index < 0 || (core.drawables.opacities[index] ?? 1) > 0.01;
}

/**
 * pixi-live2d-display idles with the group named "Idle" (Cubism 3+) or "idle"
 * (Cubism 2) only; a model whose group is spelled otherwise ("idle" in a
 * Cubism 3 model, as in Azur Lane's) never idles. Use the group it has.
 */
function matchIdleGroup(model: any): void {
  const manager = model?.internalModel?.motionManager;
  const wanted = manager?.groups?.idle;
  const definitions = manager?.definitions ?? {};
  if (typeof wanted !== 'string' || definitions[wanted]) return;
  const match = Object.keys(definitions).find((group) => group.toLowerCase() === wanted.toLowerCase());
  if (match) manager.groups.idle = match;
}

export function describeFromBundle(bundleJson: any, cubism: 2 | 4): Omit<ModelDescription, 'parameterIds'> {
  const expressions: Array<{ name: string; file: string }> = [];
  const motions: Record<string, string[]> = {};
  const hitAreas: string[] = [];

  if (cubism === 4) {
    const refs = bundleJson?.FileReferences ?? {};
    for (const entry of refs.Expressions ?? []) {
      expressions.push({ name: String(entry.Name ?? entry.File ?? ''), file: String(entry.File ?? '') });
    }
    for (const [group, defs] of Object.entries<any>(refs.Motions ?? {})) {
      motions[group] = (defs as any[]).map((def) => String(def.File ?? ''));
    }
  } else {
    for (const entry of bundleJson?.expressions ?? []) {
      expressions.push({
        name: loose(entry, 'name') ?? loose(entry, 'file') ?? '',
        file: loose(entry, 'file') ?? '',
      });
    }
    for (const [group, defs] of Object.entries<any>(bundleJson?.motions ?? {})) {
      motions[group] = (defs as any[]).map((def) => loose(def, 'file') ?? '');
    }
  }
  for (const def of hitAreaDefsFromBundle(bundleJson, cubism)) {
    if (!hitAreas.includes(def.name)) hitAreas.push(def.name);
  }
  return { expressions, motions, hitAreas };
}

export class Stage {
  private host: HTMLElement | null = null;
  /** Models on stage, left to right. */
  private loaded: LoadedEntry[] = [];
  private chatId: string | null = null;
  /** Characters in the chat, in member order. */
  private characterIds: string[] = [];
  private columns: Columns = { count: 1, index: new Map() };
  /** Every model in the chat's columns (this extension's and the Spine extension's), bottom to top. */
  private stack: Stacked[] = [];
  private readonly sharedColumns: SharedColumns;
  private loadToken = 0;
  /** A model was set up after the Cubism core's memory grew under the models already on stage (see coreMemoryGrew). */
  private memoryGrew = false;
  /** Reloads in a row because of that; capped so a stage that keeps growing can't reload forever. */
  private memoryReloads = 0;
  /** The Cubism core's memory as the latest model set up sees it; older models on another copy are stale. */
  private coreHeap: ArrayBufferLike | null = null;
  private ticker: number | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private previousInteraction = { characterId: '', message: '' };
  private descriptionCache = new Map<string, ModelDescription>();
  /** A press on a model: a drag once it moves; `menu` once a long touch opened the model menu instead. */
  private drag: {
    entry: LoadedEntry;
    pointerId: number;
    offsetX: number;
    offsetY: number;
    moved: boolean;
    menu: boolean;
  } | null = null;
  private longPress: number | null = null;
  private suppressClick = false;
  /**
   * A press on a background model through the chat (see SharedColumns.topmostAt):
   * left to the chat, so it can still scroll or select text, and taken for a
   * tap on the model if it's released soon, nearby, without selecting anything.
   */
  private pendingTap: { entry: LoadedEntry; pointerId: number; x: number; y: number; at: number } | null = null;
  /** Drawing a hit area on a model (Model settings > Hit areas > Add area / Redraw). */
  private drawing: {
    characterId: string;
    onDone: (rect: CustomHitArea | null) => void;
    press: { pointerId: number; start: { x: number; y: number }; current: { x: number; y: number } } | null;
  } | null = null;
  private hoverFrame: number | null = null;
  private hovering: false | 'grab' | 'tap' = false;

  // The canvas never takes pointer events, so it can't block the chat UI drawn
  // under it. Model interaction is detected at the document level instead.
  private listeners: Array<[EventTarget, string, EventListener, AddEventListenerOptions]> = [
    [document, 'pointerdown', (event) => this.onPointerDown(event as PointerEvent), { capture: true }],
    [document, 'pointermove', (event) => this.onPointerMove(event as PointerEvent), { capture: true }],
    [document, 'pointerup', (event) => this.onPointerUp(event as PointerEvent), { capture: true }],
    [document, 'pointercancel', () => this.endDrag(), { capture: true }],
    [document, 'scroll', () => (this.pendingTap = null), { capture: true, passive: true }],
    [document, 'click', (event) => this.onClickCapture(event as MouseEvent), { capture: true }],
    [document, 'contextmenu', (event) => this.onContextMenu(event as MouseEvent), { capture: true }],
    [document, 'touchstart', (event) => this.capturing() && event.preventDefault(), { capture: true, passive: false }],
    [document, 'touchmove', (event) => this.capturing() && event.preventDefault(), { capture: true, passive: false }],
    [document, 'keydown', (event) => this.onKeyDown(event as KeyboardEvent), { capture: true }],
  ];

  constructor(private deps: StageDeps) {
    for (const [target, type, listener, options] of this.listeners) target.addEventListener(type, listener, options);
    this.sharedColumns = new SharedColumns(EXTENSION_ID, () => this.updateColumns());
    this.sharedColumns.setHitTest((canvas, clientX, clientY) => {
      const entry = this.loaded.find((candidate) => candidate.canvas === canvas);
      if (!entry) return null;
      const point = this.toStagePoint({ clientX, clientY });
      return this.isOverModel(entry, point) || this.hitAreasAt(entry, point).length > 0 ? entry.characterId : null;
    });
  }

  destroy(): void {
    for (const [target, type, listener, options] of this.listeners) {
      target.removeEventListener(type, listener, options);
    }
    if (this.hoverFrame !== null) window.cancelAnimationFrame(this.hoverFrame);
    this.hoverFrame = null;
    this.setHovering(false);
    this.cancelDrawing();
    this.teardownApp();
    this.sharedColumns.destroy();
    if (this.ticker !== null) window.clearInterval(this.ticker);
    this.ticker = null;
  }

  /** Attach the stage to a host element (overlay mount root or embedded panel). */
  setHost(host: HTMLElement | null): void {
    if (this.host === host) return;
    this.teardownApp();
    this.host = host;
    void this.reload();
  }

  /** Show the models of these characters (the chat's members, in order). */
  setChatContext(chatId: string | null, characterIds: string[]): void {
    const unique = [...new Set(characterIds.filter(Boolean))];
    const changed =
      chatId !== this.chatId ||
      unique.length !== this.characterIds.length ||
      unique.some((id, index) => id !== this.characterIds[index]);
    this.chatId = chatId;
    this.characterIds = unique;
    if (changed) void this.reload();
  }

  getChatContext(): { chatId: string | null; characterIds: string[] } {
    return { chatId: this.chatId, characterIds: [...this.characterIds] };
  }

  /** Whether this character's model is loaded and drawn (optionally: this particular model). */
  isOnStage(characterId: string, modelId?: string): boolean {
    const entry = this.entryFor(characterId);
    return entry !== undefined && (modelId === undefined || entry.modelId === modelId);
  }

  /** Characters whose models are on stage, left to right. */
  charactersOnStage(): string[] {
    return this.loaded.map((entry) => entry.characterId);
  }

  private entryFor(characterId: string): LoadedEntry | undefined {
    return this.loaded.find((entry) => entry.characterId === characterId);
  }

  /** Characters with a model in the library, by character. */
  private boundCharacters(settings: Live2DSettings): Map<string, ModelRecord> {
    const bound = new Map<string, ModelRecord>();
    if (!settings.global.enabled) return bound;
    for (const [characterId, modelId] of Object.entries(settings.characterModelMapping)) {
      const record = modelId ? this.deps.getModelRecord(modelId) : undefined;
      if (record) bound.set(characterId, record);
    }
    return bound;
  }

  /**
   * Share which characters have a model here, and their stacking layers, with
   * the other avatar extension; lay the models out again if the columns
   * changed, and restack them if the stacking order did.
   */
  private updateColumns(): void {
    const settings = this.deps.getSettings();
    const own = [...this.boundCharacters(settings).keys()];
    const overApp = this.host !== null && this.deps.layer() !== null;
    this.sharedColumns.publish(overApp ? own : [], settings.characterLayers);
    const columns = this.sharedColumns.layout(this.characterIds, own, overApp);
    const stack = this.sharedColumns.stack(columns, own, settings.characterLayers, overApp);
    const columnsChanged = !sameColumns(columns, this.columns);
    if (!columnsChanged && sameStack(stack, this.stack)) return;
    this.columns = columns;
    this.stack = stack;
    this.sortEntries();
    if (columnsChanged) for (const entry of this.loaded) this.applyLayout(entry);
  }

  /**
   * Draw a character's model above (or below) every other model in the chat,
   * from either extension. False when it isn't on stage with other models, or
   * is already there.
   */
  restack(characterId: string, toFront: boolean): boolean {
    this.updateColumns();
    const self = this.stack.find((item) => item.extension === EXTENSION_ID && item.characterId === characterId);
    if (!self || this.stack.length < 2) return false;
    if (this.stack[toFront ? this.stack.length - 1 : 0] === self) return false;
    const others = this.stack.filter((item) => item !== self).map((item) => item.layer);
    const layer = toFront ? Math.max(...others) + 1 : Math.min(...others) - 1;
    const settings = this.deps.getSettings();
    if (layer === 0) delete settings.characterLayers[characterId];
    else settings.characterLayers[characterId] = layer;
    this.deps.saveSettingsDebounced();
    this.updateColumns();
    return true;
  }

  /** Where the stage draws moved (in front of the app or behind the chat): move the canvases there. */
  layerChanged(): void {
    this.updateColumns();
    this.sortEntries();
    releaseAvatarLayers();
  }

  /** Rebuild the whole stage from current settings + chat context. */
  async reload(): Promise<void> {
    this.teardownApp(); // bumps loadToken, cancelling any in-flight load
    const token = this.loadToken;
    this.updateColumns();

    const settings = this.deps.getSettings();
    if (!settings.global.enabled || !this.host) return;
    const bound = this.boundCharacters(settings);
    const cast = this.characterIds.flatMap((characterId) => {
      const record = bound.get(characterId);
      return record ? [{ characterId, record }] : [];
    });
    if (cast.length === 0) return;

    let PIXI: any;
    try {
      PIXI = await ensureLive2DRuntime();
    } catch (error) {
      this.deps.log(`Failed to prepare the Live2D runtime: ${String(error)}`);
      return;
    }
    if (token !== this.loadToken || !this.host) return;

    // Each model appears as soon as it's ready; one failing doesn't stop the others.
    await Promise.all(
      cast.map(async ({ characterId, record }) => {
        let bundle: ModelBundle;
        try {
          bundle = await this.deps.assets.load(record);
        } catch (error) {
          this.deps.log(`Failed to download model "${record.name}": ${String(error)}`);
          return;
        }
        if (token !== this.loadToken || !this.host) return;
        try {
          await this.loadModel(PIXI, characterId, record, bundle, token);
        } catch (error) {
          if (token === this.loadToken) this.deps.log(`Failed to load model "${record.name}": ${String(error)}`);
        }
      }),
    );

    // The core's memory grew while these models were set up, under the ones set up first: set them all up again.
    if (token === this.loadToken && this.memoryGrew) {
      this.memoryGrew = false;
      if (this.memoryReloads++ < 2) {
        this.deps.log('The Live2D core needed more memory; reloading the models so they keep animating.');
        void this.reload();
        return;
      }
    } else if (token === this.loadToken) {
      this.memoryReloads = 0;
    }

    if (token === this.loadToken && this.loaded.length > 0 && this.ticker === null) {
      this.ticker = window.setInterval(() => this.tick(), 100);
    }
  }

  /** A canvas and PIXI application for one model, filling the stage. */
  private createApp(PIXI: any, host: HTMLElement): { app: any; canvas: HTMLCanvasElement } {
    const canvas = document.createElement('canvas');
    canvas.className = 'live2d-avatars-canvas';
    this.sharedColumns.adopt(canvas);
    host.appendChild(canvas);
    const hostRect = host.getBoundingClientRect();
    if (hostRect.width === 0 || hostRect.height === 0) {
      this.deps.log(`Stage host has no size yet (${hostRect.width}x${hostRect.height}); waiting for it to be shown.`);
    }
    const app = new PIXI.Application({
      resolution: 2 * (window.devicePixelRatio || 1),
      view: canvas,
      autoStart: true,
      resizeTo: host,
      backgroundAlpha: 0,
    });
    if (!this.resizeObserver) {
      // PIXI's resizeTo only reacts to window resizes; the host can also change
      // size on its own (a drawer tab opening, a panel resizing).
      this.resizeObserver = new ResizeObserver(() => {
        for (const entry of this.loaded) {
          entry.app.resize();
          this.applyLayout(entry);
        }
      });
      this.resizeObserver.observe(host);
    }
    return { app, canvas };
  }

  private async loadModel(
    PIXI: any,
    characterId: string,
    record: ModelRecord,
    bundle: ModelBundle,
    token: number,
  ): Promise<void> {
    const settingsText = await bundle.files.get(bundle.settingsFile)?.text();
    if (!settingsText) throw new Error(`Settings file missing from bundle: ${bundle.settingsFile}`);
    const json = JSON.parse(settingsText);

    const partialDescription = describeFromBundle(json, bundle.cubism);
    const baseDescription: ModelDescription = { ...partialDescription, parameterIds: [] };

    // Seed per-model user settings, honoring a bundled sillytavern_settings.json preset.
    const modelSettings = this.deps.getModelSettings(characterId, record.id, baseDescription, bundle.presetSettings);

    const { model, objectUrls } = await this.instantiate(PIXI, bundle, json, modelSettings.eye);
    const host = this.host;
    if (token !== this.loadToken || !host) {
      model.destroy(true, true, true);
      objectUrls.forEach((url) => URL.revokeObjectURL(url));
      return;
    }

    matchIdleGroup(model);
    const parameterIds: string[] = model.internalModel.coreModel?._model?.parameters?.ids ?? [];
    const hitAreaDefs = hitAreaDefsFor(model, json, bundle.cubism);
    const description: ModelDescription = {
      ...partialDescription,
      ...describeHitAreas(hitAreaDefs),
      parameterIds: [...parameterIds].sort(),
      size: modelSize(model),
    };
    this.descriptionCache.set(`${record.id}@${record.version}`, description);
    // Hit areas found in the model itself get settings rows (and their tap motions) now.
    this.deps.getModelSettings(characterId, record.id, description);
    this.autoDetectParameters(modelSettings, description.parameterIds);

    const { app, canvas } = this.createApp(PIXI, host);
    app.stage.addChild(model);
    const entry: LoadedEntry = {
      characterId,
      modelId: record.id,
      model,
      app,
      canvas,
      rank: 0,
      objectUrls,
      lastMotion: null,
      talking: false,
      abortTalk: false,
      frames: [],
      clip: null,
      expression: 'none',
      expressionAt: 0,
      idleGroup: model.internalModel.motionManager?.groups?.idle,
      loopingMotion: null,
      starterTimer: null,
      thumbnailTimer: null,
      hitAreaDefs,
      pose: null,
      analysis: Promise.resolve(),
      areaFrames: null,
      flash: null,
      areasNotedAt: 0,
      hints: null,
      hintsNotedAt: 0,
    };
    entry.analysis = this.readPoses(entry, bundle, json, description);
    // Switched parameters (hit area "Switches") hold over whatever the motions set.
    model.internalModel.on('beforeModelUpdate', () => this.holdSwitches(entry));
    entry.canvas.dataset.live2dSwitches = JSON.stringify(modelSettings.switch_values ?? {});
    // Owned by the stage from here on, so teardown frees it.
    this.loaded.push(entry);
    app.ticker.add(() => {
      this.drawAreaFrames(entry);
      this.drawHints(entry);
    });
    this.sortEntries();

    this.applyCursorParams(entry, modelSettings);
    this.applyLayout(entry, modelSettings);
    if (this.deps.getSettings().global.showFrames) this.showFrames(entry, true);

    // Starter animation
    const starter = modelSettings.animation_starter;
    if (starter.expression !== 'none' || starter.motion !== 'none') {
      entry.starterTimer = window.setTimeout(() => {
        entry.starterTimer = null;
        if (!this.loaded.includes(entry)) return;
        if (starter.expression !== 'none') void this.playExpression(characterId, starter.expression);
        if (starter.motion !== 'none') void this.playMotion(characterId, starter.motion);
      }, Math.max(0, starter.delay));
    }

    // A model's first appearance gives the library its thumbnail.
    if (!record.thumbnail) {
      entry.thumbnailTimer = window.setTimeout(() => {
        entry.thumbnailTimer = null;
        if (!this.loaded.includes(entry) || this.deps.getModelRecord(record.id)?.thumbnail) return;
        const dataUrl = this.captureThumbnail(characterId);
        if (dataUrl) this.deps.saveThumbnail(record.id, dataUrl);
      }, THUMBNAIL_DELAY_MS);
    }
  }

  /**
   * Keep the models in column order, and their canvases in stacking order: in
   * the shared layer over the app, or in the host in the settings tab.
   */
  private sortEntries(): void {
    const column = (entry: LoadedEntry) => this.columns.index.get(entry.characterId) ?? 0;
    this.loaded.sort((a, b) => column(a) - column(b));
    for (const entry of this.loaded) {
      const rank = this.stack.findIndex((item) => item.extension === EXTENSION_ID && item.characterId === entry.characterId);
      entry.rank = rank === -1 ? this.stack.length + column(entry) : rank;
    }
    const host = this.host;
    if (!host || this.loaded.length === 0) return;
    const kind = this.deps.layer();
    this.sharedColumns.place(
      kind ? avatarLayer(kind) : host,
      this.loaded.map((entry) => ({ canvas: entry.canvas, rank: entry.rank })),
    );
  }

  /**
   * A square picture of a character's model, upright and centered, as an image
   * data URL; null when it isn't on stage. The model is drawn alone once more
   * into the canvas's corner, copied, and put back, all before the browser
   * shows the canvas again, so nothing flickers.
   */
  captureThumbnail(characterId: string): string | null {
    const entry = this.entryFor(characterId);
    if (!entry) return null;
    const app = entry.app;
    const view: HTMLCanvasElement = app.view;
    const pixels = Math.min(THUMBNAIL_RENDER_PIXELS, view.width, view.height);
    if (pixels < 32) return null;
    const box = pixels / app.renderer.resolution; // in stage units
    const model = entry.model;
    const { width: w, height: h } = modelSize(model);
    const saved = { x: model.x, y: model.y, rotation: model.rotation, scale: model.scale.x };
    let dataUrl: string | null = null;
    try {
      model.anchor.set(0.5, 0.5);
      model.rotation = 0;
      model.scale.set((box * 0.96) / Math.max(w, h));
      model.x = box / 2;
      model.y = box / 2;
      const frames = [
        ...entry.frames,
        ...(entry.areaFrames ? [entry.areaFrames.container] : []),
        ...(entry.hints ? [entry.hints] : []),
      ].map(
        (frame) => [frame, frame.visible] as const,
      );
      for (const [frame] of frames) frame.visible = false;
      app.renderer.render(app.stage);
      for (const [frame, visible] of frames) frame.visible = visible;
      dataUrl = squareThumbnail(view, pixels);
    } catch (error) {
      this.deps.log(`Thumbnail failed: ${String(error)}`);
      return null;
    } finally {
      model.rotation = saved.rotation;
      model.scale.set(saved.scale);
      model.x = saved.x;
      model.y = saved.y;
      app.renderer.render(app.stage);
    }
    return dataUrl;
  }

  private async instantiate(
    PIXI: any,
    bundle: ModelBundle,
    json: any,
    eyeOffset: number,
  ): Promise<{ model: any; objectUrls: string[] }> {
    const baseDir = dirname(bundle.settingsFile);
    const objectUrls: string[] = [];
    const urlByPath = new Map<string, string>();
    const lowerCaseIndex = new Map<string, string>();
    for (const path of bundle.files.keys()) lowerCaseIndex.set(path.toLowerCase(), path);

    const urlFor = (file: string): string => {
      const resolved = normalizePath(baseDir ? `${baseDir}/${file}` : file);
      const actual = bundle.files.has(resolved) ? resolved : lowerCaseIndex.get(resolved.toLowerCase());
      if (!actual) return file; // let the loader fail with a meaningful path
      let url = urlByPath.get(actual);
      if (!url) {
        url = URL.createObjectURL(bundle.files.get(actual)!);
        urlByPath.set(actual, url);
        objectUrls.push(url);
      }
      return url;
    };

    dropEmptyFileReferences(json, bundle.cubism);
    json.url = `live2d://${bundle.modelId}/${bundle.settingsFile}`;
    const SettingsClass = bundle.cubism === 4 ? PIXI.live2d.Cubism4ModelSettings : PIXI.live2d.Cubism2ModelSettings;
    const settings = new SettingsClass(json);
    settings.replaceFiles((file: string) => urlFor(file));
    // File names are already absolute blob: URLs; the library's url.resolve
    // helper mangles them (blob:http// …), so resolution must be a no-op.
    settings.resolveURL = (file: string) => file;

    let model: any;
    try {
      model = await PIXI.live2d.Live2DModel.from(settings, { autoInteract: false }, eyeOffset || 45);
    } catch (error) {
      // Some models reject the patched eye-offset path; retry with defaults.
      model = await PIXI.live2d.Live2DModel.from(settings, { autoInteract: false });
    }
    if (this.coreMemoryGrew(model)) this.memoryGrew = true;
    this.coreHeap = rawCore(model)?.parameters.values.buffer ?? this.coreHeap;
    return { model, objectUrls };
  }

  /**
   * Whether the Cubism 3+ core's memory has grown under the models on stage:
   * a model set up since works on the new memory, while the older ones keep
   * reading and writing a copy of the old memory, so they freeze (no
   * animation, no poses, no switches). `model` is the one just set up.
   */
  private coreMemoryGrew(model: any): boolean {
    const heap = rawCore(model)?.parameters.values.buffer;
    if (!heap) return false;
    return this.loaded.some((entry) => {
      const other = rawCore(entry.model)?.parameters.values.buffer;
      return !!other && other !== heap;
    });
  }

  /** A model set up before the core's memory last grew: what it reads and writes no longer reaches the core. */
  private isStale(model: any): boolean {
    const heap = rawCore(model)?.parameters.values.buffer;
    return !!heap && !!this.coreHeap && heap !== this.coreHeap;
  }

  /** First-load detection of mouth + cursor parameters, mirroring the ST extension. */
  private autoDetectParameters(modelSettings: ModelSettings, parameterIds: string[]): void {
    let changed = false;
    if (modelSettings.param_mouth_open_y_id === 'none') {
      for (const candidate of [PARAM_MOUTH_OPEN_Y_DEFAULT, ...PARAM_MOUTH_OPEN_Y_PATCH]) {
        if (parameterIds.includes(candidate)) {
          modelSettings.param_mouth_open_y_id = candidate;
          changed = true;
          break;
        }
      }
    }
    for (const [param, fallbacks] of Object.entries(ID_PARAM_PATCH)) {
      if (modelSettings.cursor_param[param] !== 'none') continue;
      for (const candidate of [ID_PARAM_DEFAULT[param]!, ...fallbacks]) {
        if (parameterIds.includes(candidate)) {
          modelSettings.cursor_param[param] = candidate;
          changed = true;
          break;
        }
      }
    }
    if (changed) this.deps.saveSettingsDebounced();
  }

  /**
   * Read a model's poses once it's on stage (poses.ts): the hit areas other
   * poses bring join its hit areas, and their taps' guessed motions, poses and
   * switches fill in its settings where nothing is set yet.
   */
  private async readPoses(entry: LoadedEntry, bundle: ModelBundle, json: any, description: ModelDescription): Promise<void> {
    let analysis: PoseAnalysis | null = null;
    try {
      analysis = await analyzeModel(entry.model, bundle, json, description.motions, entry.hitAreaDefs);
    } catch (error) {
      this.deps.log(`Reading the model's poses failed: ${String(error)}`);
    }
    if (analysis) {
      const extra = Object.keys(analysis.areaPoses).filter((area) => !description.hitAreas.includes(area));
      this.deps.log(
        `Poses: ${analysis.poses.length}, hit areas at load: ${description.hitAreas.length}, only in other poses: ${extra.length}, ` +
          `tap poses: ${Object.keys(analysis.tapPoses).length}, switches: ${JSON.stringify(analysis.areaSwitches)}`,
      );
    }
    // Measured on a frozen copy of the model (the core's memory grew meanwhile), it's wrong; the reload reads it again.
    if (!analysis || !this.loaded.includes(entry) || this.isStale(entry.model)) return;
    const record = this.deps.getModelRecord(entry.modelId);
    const next: ModelDescription = { ...description, ...describeHitAreas(entry.hitAreaDefs), analysis };
    if (record) this.descriptionCache.set(`${record.id}@${record.version}`, next);
    this.deps.getModelSettings(entry.characterId, entry.modelId, next);
    this.deps.descriptionChanged(entry.modelId);
  }

  /** Set the switched parameters (hit area "Switches") over what the motions set, every frame. */
  private holdSwitches(entry: LoadedEntry): void {
    const values = this.storedSettings(entry)?.switch_values;
    if (!values) return;
    const core = entry.model?.internalModel?.coreModel;
    if (!core) return;
    for (const id in values) {
      const value = values[id]!;
      if (typeof core.setParameterValueById === 'function') core.setParameterValueById(id, value);
      else if (typeof core.setParamFloat === 'function') core.setParamFloat(id, value);
    }
  }

  /**
   * Step a switch parameter to its next whole-number value, back to its
   * lowest after its highest, and keep it there (stored per model).
   */
  private stepSwitch(entry: LoadedEntry, id: string): void {
    const settings = this.settingsFor(entry);
    const core = rawCore(entry.model);
    let min = 0;
    let max = 1;
    let fallback = 0;
    if (core) {
      const index = core.parameters.ids.indexOf(id);
      if (index < 0) {
        this.deps.log(`Switch "${id}": the model has no such parameter.`);
        return;
      }
      min = Math.ceil(core.parameters.minimumValues[index]!);
      max = Math.floor(core.parameters.maximumValues[index]!);
      fallback = core.parameters.defaultValues[index]!;
    }
    const current = Math.round(settings.switch_values[id] ?? fallback);
    const next = current + 1 > max || current < min ? min : current + 1;
    if (next === fallback) delete settings.switch_values[id];
    else settings.switch_values[id] = next;
    this.deps.saveSettingsDebounced();
    entry.canvas.dataset.live2dSwitches = JSON.stringify(settings.switch_values);
  }

  /**
   * Keep the model in an idle pose once what's playing is done ("Then: …").
   * The model's own idle group, or the looping default animation, takes it
   * back to normal (the looping default, if one is set).
   */
  private enterPose(entry: LoadedEntry, pose: string): void {
    const def = this.storedSettings(entry)?.animation_default;
    const group = parseMotion(pose).group;
    const home = group === entry.idleGroup || (def?.loop && def.motion !== 'none' && group === parseMotion(def.motion).group);
    entry.pose = home ? null : pose;
    // For tests and debugging: the pose the model is held in ('' for its own idle).
    entry.canvas.dataset.live2dPose = entry.pose ?? '';
  }

  /**
   * Back to the model's own idle animation, and with it the hit areas of its
   * first pose: whatever is playing stops (a tap's motion too) and the idle
   * motion starts over. Switched parts stay as they are. Without a character,
   * every model on stage. False when there's no such model on stage.
   */
  resetPose(characterId?: string): boolean {
    const entries = characterId === undefined ? [...this.loaded] : [this.entryFor(characterId)].filter((entry) => !!entry);
    for (const entry of entries) {
      entry.pose = null;
      entry.lastMotion = null;
      entry.canvas.dataset.live2dPose = '';
      try {
        // Put the idle loop back first, so what starts once the motions stop is the model's own idle.
        this.loopDefault(entry);
        entry.model.internalModel.motionManager.stopAllMotions();
      } catch {
        /* model destroyed or mid-reload */
      }
    }
    return entries.length > 0;
  }

  getDescription(characterId: string): ModelDescription | null {
    const entry = this.entryFor(characterId);
    const record = entry ? this.deps.getModelRecord(entry.modelId) : undefined;
    if (!record) return null;
    return this.descriptionCache.get(`${record.id}@${record.version}`) ?? null;
  }

  /** Load a model off-stage just to read its metadata, then free it. */
  async describeModel(record: ModelRecord): Promise<ModelDescription> {
    const cached = this.descriptionCache.get(`${record.id}@${record.version}`);
    if (cached) return cached;
    const [PIXI, bundle] = await Promise.all([ensureLive2DRuntime(), this.deps.assets.load(record)]);
    const settingsText = await bundle.files.get(bundle.settingsFile)?.text();
    if (!settingsText) throw new Error(`Settings file missing from bundle: ${bundle.settingsFile}`);
    const json = JSON.parse(settingsText);
    const partial = describeFromBundle(json, bundle.cubism);

    // Reuse a live instance when it's the same model — no need to load twice.
    const live = this.loaded.find((entry) => entry.modelId === record.id);
    if (live) {
      await live.analysis;
      const again = this.descriptionCache.get(`${record.id}@${record.version}`);
      if (again) return again;
      const parameterIds: string[] = live.model.internalModel.coreModel?._model?.parameters?.ids ?? [];
      const description = {
        ...partial,
        ...describeHitAreas(live.hitAreaDefs),
        parameterIds: [...parameterIds].sort(),
        size: modelSize(live.model),
      };
      this.descriptionCache.set(`${record.id}@${record.version}`, description);
      return description;
    }

    const { model, objectUrls } = await this.instantiate(PIXI, bundle, json, 45);
    const parameterIds: string[] = model.internalModel.coreModel?._model?.parameters?.ids ?? [];
    const size = modelSize(model);
    const defs = hitAreaDefsFor(model, json, bundle.cubism);
    let analysis: PoseAnalysis | null = null;
    try {
      analysis = await analyzeModel(model, bundle, json, partial.motions, defs);
    } catch (error) {
      this.deps.log(`Reading the model's poses failed: ${String(error)}`);
    }
    // Measured on a frozen copy (the core's memory grew meanwhile): describe it without, and don't keep that.
    const stale = this.isStale(model);
    if (stale) analysis = null;
    const hitAreas = describeHitAreas(defs);
    model.destroy(true, true, true);
    objectUrls.forEach((url) => URL.revokeObjectURL(url));
    // Setting up this copy grew the core's memory under the models on stage: set those up again.
    if (this.memoryGrew) {
      this.memoryGrew = false;
      this.deps.log('The Live2D core needed more memory; reloading the models so they keep animating.');
      void this.reload();
    }
    const description: ModelDescription = {
      ...partial,
      ...hitAreas,
      parameterIds: [...parameterIds].sort(),
      size,
      ...(analysis ? { analysis } : {}),
    };
    if (!stale) this.descriptionCache.set(`${record.id}@${record.version}`, description);
    return description;
  }

  // ── Layout ────────────────────────────────────────────────────────────────

  private hostSize(): { width: number; height: number } {
    const rect = this.host?.getBoundingClientRect();
    return { width: rect?.width ?? 0, height: rect?.height ?? 0 };
  }

  /** The model's column for the current stage size. */
  private columnOf(entry: LoadedEntry): Column {
    const { width, height } = this.hostSize();
    const columnWidth = width / Math.max(1, this.columns.count);
    return { x: columnWidth * (this.columns.index.get(entry.characterId) ?? 0), width: columnWidth, height };
  }

  /**
   * Pixels per model unit at scale 1: the model's height fills its column's
   * height. In a group chat the model's width also has to fit its column.
   */
  private unitScale(column: Column, size: { width: number; height: number }): number {
    const byHeight = column.height / size.height;
    return this.columns.count > 1 ? Math.min(byHeight, column.width / size.width) : byHeight;
  }

  private settingsFor(entry: LoadedEntry): ModelSettings {
    return this.deps.getModelSettings(entry.characterId, entry.modelId, this.getDescription(entry.characterId));
  }

  /**
   * The `scale` setting at which a character's whole model canvas, rotated by
   * `rotation` degrees, just fits its column. Null while the model isn't on
   * stage or the stage is hidden.
   */
  fitScale(characterId: string, modelId: string, rotation: number): number | null {
    const entry = this.entryFor(characterId);
    if (!entry || entry.modelId !== modelId) return null;
    const column = this.columnOf(entry);
    if (column.width === 0 || column.height === 0) return null;
    const size = modelSize(entry.model);
    const angle = (rotation * Math.PI) / 180;
    const cos = Math.abs(Math.cos(angle));
    const sin = Math.abs(Math.sin(angle));
    // Pixels per model unit that fit the rotated bounding box in both directions.
    const pixelsPerUnit = Math.min(
      column.width / (size.width * cos + size.height * sin),
      column.height / (size.width * sin + size.height * cos),
    );
    return pixelsPerUnit / this.unitScale(column, size);
  }

  /** Lay a character's model out again after its settings change. */
  applyLayoutFor(characterId: string): void {
    const entry = this.entryFor(characterId);
    if (!entry) return;
    this.applyLayout(entry);
    this.applyCursorParams(entry);
  }

  private applyLayout(entry: LoadedEntry, modelSettings?: ModelSettings): void {
    const settings = modelSettings ?? this.settingsFor(entry);
    const column = this.columnOf(entry);
    // Hidden host (e.g. closed drawer tab): lay out once the resize observer reports a size.
    if (column.width === 0 || column.height === 0) return;
    entry.model.scale.set(this.unitScale(column, modelSize(entry.model)) * settings.scale);
    // Position and rotate around the model's center. At 0° this matches the
    // old top-left placement, so stored x/y offsets keep their meaning.
    entry.model.anchor.set(0.5, 0.5);
    entry.model.rotation = ((settings.rotation || 0) * Math.PI) / 180;
    entry.model.x = stageX(this.hostSize().width, column.x + column.width / 2, settings.x);
    entry.model.y = column.height / 2 + ((column.height / 2) * settings.y) / 100;
    this.applyClip(entry, settings.clip_to_canvas);
  }

  /**
   * Full-scene models often carry backdrop art far bigger than their canvas,
   * which the Cubism editor crops away but a plain render shows, so zooming out
   * leaves an opaque frame around the model. The Cubism renderer turns off
   * scissor and stencil tests, so PIXI masks can't clip it; instead a child
   * drawn after the model erases the stage's pixels everywhere outside the
   * canvas rectangle, in the model's own (rotated, scaled) coordinates. Each
   * model has its own canvas, so the eraser doesn't reach the others.
   */
  private applyClip(entry: LoadedEntry, clip: boolean): void {
    const PIXI = window.PIXI;
    if (!clip || !PIXI) {
      if (entry.clip) {
        entry.model.removeChild(entry.clip);
        entry.clip.destroy();
        entry.clip = null;
      }
      return;
    }
    const { width: w, height: h } = modelSize(entry.model);
    // The art at the very edge of a canvas is usually soft or slightly short of
    // it, so cutting exactly on the edge leaves a thin line of half-transparent
    // pixels and backdrop showing through. Cut a little inside instead: a sliver
    // of the canvas, and never less than a couple of screen pixels.
    const pixelsPerUnit = Math.abs(entry.model.scale.x) || 1;
    const inset = Math.min(Math.max(CLIP_INSET * Math.min(w, h), CLIP_INSET_PX / pixelsPerUnit), Math.min(w, h) / 4);
    if (entry.clip && Math.abs(entry.clip.inset - inset) <= inset * 0.1) return;
    const eraser = entry.clip ?? new PIXI.Graphics();
    eraser.clear();
    eraser.blendMode = PIXI.BLEND_MODES.ERASE;
    const far = 100 * Math.max(w, h);
    const [left, top, right, bottom] = [inset, inset, w - inset, h - inset];
    eraser.beginFill(0xffffff, 1);
    eraser.drawRect(-far, -far, w + 2 * far, far + top); // above
    eraser.drawRect(-far, bottom, w + 2 * far, far + h - bottom); // below
    eraser.drawRect(-far, top, far + left, bottom - top); // left
    eraser.drawRect(right, top, far + w - right, bottom - top); // right
    eraser.endFill();
    eraser.inset = inset;
    if (!entry.clip) {
      // Children render after the model itself; keep it under any debug frames.
      entry.model.addChildAt(eraser, 0);
      entry.clip = eraser;
    }
  }

  private applyCursorParams(entry: LoadedEntry, modelSettings?: ModelSettings): void {
    if (!entry.model?.internalModel) return;
    const settings = modelSettings ?? this.settingsFor(entry);
    for (const [param, value] of Object.entries(settings.cursor_param)) {
      if (value !== 'none') {
        try {
          entry.model.internalModel[param] = value;
        } catch {
          /* model without that parameter */
        }
      }
    }
    if (settings.eye !== undefined) entry.model.eye_offset = settings.eye;
  }

  // ── Interaction ───────────────────────────────────────────────────────────

  /**
   * The model a pointer event at this position belongs to, or null: the
   * canvas must be the topmost layer there (no drawer or modal above it), the
   * element underneath must not be a control (input, button, link…), and the
   * point must fall on one of a model's visible drawn parts. Where models
   * overlap, the one drawn on top wins. `through`: a background model under
   * an empty part of the chat, which can be tapped but not dragged.
   */
  private modelAt(event: MouseEvent): { entry: LoadedEntry; through: boolean } | null {
    if (this.loaded.length === 0) return null;
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest(INTERACTIVE_SELECTOR)) return null;
    // Over the app, a Spine model may be drawn over ours: the topmost model wins.
    const hit = this.sharedColumns.topmostAt(event.clientX, event.clientY);
    const entry = hit?.extension === EXTENSION_ID ? this.entryFor(hit.characterId) : undefined;
    return entry ? { entry, through: hit!.through } : null;
  }

  /** Whether a tap on a model at this stage point would play or send anything. */
  private tapDoesSomething(entry: LoadedEntry, point: { x: number; y: number }): boolean {
    const settings = this.storedSettings(entry);
    if (!settings) return false;
    return this.hitAreasAt(entry, point, settings).length > 0 || !isEmptyMapping(settings.animation_click);
  }

  private isOverModel(entry: LoadedEntry, point: { x: number; y: number }): boolean {
    const PIXI = window.PIXI;
    const internal = entry.model?.internalModel;
    if (!PIXI || !internal) return false;
    try {
      if (entry.clip) {
        // Parts outside the canvas aren't drawn, so they can't be grabbed either.
        const onStage = entry.model.toLocal(new PIXI.Point(point.x, point.y));
        const { width, height } = modelSize(entry.model);
        if (onStage.x < 0 || onStage.y < 0 || onStage.x > width || onStage.y > height) return false;
      }
      const local = entry.model.toModelPosition(new PIXI.Point(point.x, point.y));
      const core = internal.coreModel;
      const hasOpacity = typeof core?.getDrawableOpacity === 'function';
      const bounds = { x: 0, y: 0, width: 0, height: 0 };
      const count: number = internal.getDrawableIDs().length;
      for (let index = 0; index < count; index++) {
        if (hasOpacity && core.getDrawableOpacity(index) < 0.05) continue;
        internal.getDrawableBounds(index, bounds);
        if (
          local.x >= bounds.x &&
          local.x <= bounds.x + bounds.width &&
          local.y >= bounds.y &&
          local.y <= bounds.y + bounds.height
        ) {
          return true;
        }
      }
    } catch {
      /* model destroyed or mid-reload */
    }
    return false;
  }

  /** Whether a press on a model is being followed (a drag or a hit area being drawn), so touch mustn't scroll. */
  private capturing(): boolean {
    return this.drag !== null || this.drawing?.press != null;
  }

  private onPointerDown(event: PointerEvent): void {
    if (event.button !== 0) return;
    if (this.drawing) {
      this.startDrawingPress(event);
      return;
    }
    const hit = this.modelAt(event);
    if (!hit) return;
    const { entry } = hit;
    if (hit.through) {
      // Through the chat (a background model): only a tap, and the chat keeps the press.
      this.pendingTap = { entry, pointerId: event.pointerId, x: event.clientX, y: event.clientY, at: performance.now() };
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const point = this.toStagePoint(event);
    const drag = {
      entry,
      pointerId: event.pointerId,
      offsetX: point.x - entry.model.x,
      offsetY: point.y - entry.model.y,
      moved: false,
      menu: false,
    };
    this.drag = drag;
    this.suppressClick = true;
    if (event.pointerType !== 'mouse') {
      // Touch has no right-click: holding still on a model opens its menu.
      const { clientX, clientY } = event;
      this.cancelLongPress();
      this.longPress = window.setTimeout(() => {
        this.longPress = null;
        if (this.drag !== drag || drag.moved || !this.loaded.includes(entry)) return;
        if (this.openModelMenu(entry, clientX, clientY)) drag.menu = true;
      }, LONG_PRESS_MS);
    }
  }

  private cancelLongPress(): void {
    if (this.longPress !== null) window.clearTimeout(this.longPress);
    this.longPress = null;
  }

  /** A right-click on a model sharing the stage opens its menu instead of the browser's. */
  private onContextMenu(event: MouseEvent): void {
    if (this.drawing) return;
    // A touch held on a model: its long press opens the menu (see onPointerDown).
    if (this.drag) {
      event.preventDefault();
      return;
    }
    const hit = this.modelAt(event);
    if (!hit) return;
    // Through the chat, leave a right-click over selected text to the chat.
    const selection = window.getSelection();
    if (hit.through && selection && !selection.isCollapsed) return;
    if (!this.openModelMenu(hit.entry, event.clientX, event.clientY)) return;
    event.preventDefault();
    event.stopPropagation();
  }

  /**
   * Show the menu of a model that shares the stage with others (Send to front
   * / Send to back) and do what's picked. False when it's alone.
   */
  private openModelMenu(entry: LoadedEntry, clientX: number, clientY: number): boolean {
    this.updateColumns();
    const items = modelMenu(this.stack, this.columns, EXTENSION_ID, entry.characterId);
    if (!items) return false;
    void this.deps.showContextMenu(clientX, clientY, items).then((key) => {
      const { characterId } = entry;
      if (!key || !this.entryFor(characterId)) return;
      if (key === 'front' || key === 'back') this.restack(characterId, key === 'front');
    });
    return true;
  }

  private onPointerMove(event: PointerEvent): void {
    const press = this.drawing?.press;
    if (press && event.pointerId === press.pointerId) {
      event.preventDefault();
      event.stopPropagation();
      const entry = this.entryFor(this.drawing!.characterId);
      if (entry) press.current = this.localPoint(entry, event);
      return;
    }
    const drag = this.drag;
    if (drag && event.pointerId === drag.pointerId) {
      event.preventDefault();
      event.stopPropagation();
      this.dragTo(drag, event);
      return;
    }
    const pending = this.pendingTap;
    if (
      pending &&
      event.pointerId === pending.pointerId &&
      Math.hypot(event.clientX - pending.x, event.clientY - pending.y) > TAP_SLOP_PX
    ) {
      this.pendingTap = null;
    }
    if (this.loaded.length === 0) return;
    if (this.deps.getSettings().global.followCursor) {
      const rect = this.host?.getBoundingClientRect();
      if (rect) {
        for (const entry of this.loaded) {
          try {
            entry.model.focus(event.clientX - rect.left, event.clientY - rect.top);
          } catch {
            /* model without focus controller */
          }
        }
      }
    }
    if (event.pointerType === 'mouse' && this.hoverFrame === null) {
      this.hoverFrame = window.requestAnimationFrame(() => {
        this.hoverFrame = null;
        if (this.drawing) {
          const entry = this.entryFor(this.drawing.characterId);
          this.setDrawCursor(!!entry && this.canvasReachableAt(entry, event) && this.onModelCanvas(entry, event));
        } else {
          const hit = this.modelAt(event);
          if (!hit) this.setHovering(false);
          else if (!hit.through) this.setHovering('grab');
          // Through the chat a model can only be tapped: say so where a tap plays something.
          else this.setHovering(this.tapDoesSomething(hit.entry, this.toStagePoint(event)) ? 'tap' : false);
        }
      });
    }
  }

  private dragTo(drag: NonNullable<Stage['drag']>, event: PointerEvent): void {
    const { entry } = drag;
    if (drag.menu || !this.loaded.includes(entry)) return;
    const { width } = this.hostSize();
    if (width === 0) return;
    const point = this.toStagePoint(event);
    const newX = point.x - drag.offsetX;
    const newY = point.y - drag.offsetY;
    if (!drag.moved && Math.abs(newX - entry.model.x) < 3 && Math.abs(newY - entry.model.y) < 3) return;
    drag.moved = true;
    this.cancelLongPress();
    const column = this.columnOf(entry);
    if (column.width === 0 || column.height === 0) return;
    // Persist as percent offsets of the model's center (anchor 0.5): X from
    // its column's center toward the stage's edge (stageX), so a group chat's
    // models can go anywhere on the stage; Y of half the stage's height.
    const settings = this.settingsFor(entry);
    const percent = (value: number) => Math.min(100, Math.max(-100, Math.round(value * 10) / 10));
    settings.x = percent(offsetForStageX(width, column.x + column.width / 2, newX));
    settings.y = percent(((newY - column.height / 2) / (column.height / 2)) * 100);
    this.applyLayout(entry, settings);
    this.deps.saveSettingsDebounced();
    this.deps.layoutChanged();
  }

  private onPointerUp(event: PointerEvent): void {
    if (this.drawing?.press && event.pointerId === this.drawing.press.pointerId) {
      event.preventDefault();
      event.stopPropagation();
      this.finishDrawingPress(event);
      this.endDrag();
      return;
    }
    const pending = this.pendingTap;
    if (pending && event.pointerId === pending.pointerId) {
      this.pendingTap = null;
      const selection = window.getSelection();
      if (
        this.loaded.includes(pending.entry) &&
        performance.now() - pending.at <= TAP_MAX_MS &&
        Math.hypot(event.clientX - pending.x, event.clientY - pending.y) <= TAP_SLOP_PX &&
        (!selection || selection.isCollapsed)
      ) {
        void this.onModelClick(pending.entry, event);
      }
      return;
    }
    const drag = this.drag;
    if (!drag || event.pointerId !== drag.pointerId) return;
    event.preventDefault();
    event.stopPropagation();
    this.endDrag();
    if (!drag.moved && !drag.menu && this.loaded.includes(drag.entry)) void this.onModelClick(drag.entry, event);
  }

  private endDrag(): void {
    this.cancelLongPress();
    this.drag = null;
    this.pendingTap = null;
    // The browser dispatches `click` right after `pointerup`; if the pointer was
    // released over a different element no click comes, so stop suppressing.
    window.setTimeout(() => {
      this.suppressClick = false;
    }, 0);
  }

  private onClickCapture(event: MouseEvent): void {
    if (!this.suppressClick) return;
    this.suppressClick = false;
    event.preventDefault();
    event.stopPropagation();
  }

  private setHovering(hovering: false | 'grab' | 'tap'): void {
    if (hovering === this.hovering) return;
    this.hovering = hovering;
    document.documentElement.classList.toggle('live2d-avatars-hover', hovering === 'grab');
    document.documentElement.classList.toggle('live2d-avatars-tap', hovering === 'tap');
  }

  private toStagePoint(event: { clientX: number; clientY: number }): { x: number; y: number } {
    const rect = this.host?.getBoundingClientRect();
    return { x: event.clientX - (rect?.left ?? 0), y: event.clientY - (rect?.top ?? 0) };
  }

  /**
   * A tap on a model (a press and release without dragging): play what its hit
   * area under the pointer is set to, or the "On click" animation when the
   * pointer is on no hit area with something set. Where areas overlap (a head
   * inside a body), the smallest wins.
   */
  private async onModelClick(entry: LoadedEntry, event: PointerEvent): Promise<void> {
    const settings = this.settingsFor(entry);
    const hits = this.hitAreasAt(entry, this.toStagePoint(event), settings);
    const hit = hits.reduce<AreaHit | null>((best, next) => (best && best.size <= next.size ? best : next), null);
    const mapping = hit?.mapping ?? settings.animation_click;
    if (hit) entry.flash = { name: hit.name, until: performance.now() + HIT_FLASH_MS };
    // For tests and debugging: what the last tap hit ('' for the model outside any hit area).
    entry.canvas.dataset.live2dTap = hit?.name ?? '';
    entry.canvas.dataset.live2dTaps = String(Number(entry.canvas.dataset.live2dTaps ?? 0) + 1);

    if (mapping.message && mapping.message !== '') {
      if (
        this.previousInteraction.characterId === entry.characterId &&
        this.previousInteraction.message === mapping.message
      ) {
        this.deps.log('Same as last interaction, message not sent again.');
      } else {
        this.previousInteraction = { characterId: entry.characterId, message: mapping.message };
        this.deps.sendInteraction(mapping.message, entry.characterId);
      }
    }

    if (mapping.param && mapping.param !== 'none') this.stepSwitch(entry, mapping.param);
    if (mapping.expression !== 'none') await this.playExpression(entry.characterId, mapping.expression);
    const started = mapping.motion === 'none' || (await this.playMotion(entry.characterId, mapping.motion));
    // A tap that leads into another pose leaves the model there (unless its motion didn't get to play).
    if (started && mapping.pose && mapping.pose !== 'none' && this.loaded.includes(entry)) this.enterPose(entry, mapping.pose);
  }

  // ── Hit areas ─────────────────────────────────────────────────────────────

  /** A stage point in the model's local coordinates (model canvas units, turning and scaling with it). */
  private localPoint(entry: LoadedEntry, point: { clientX: number; clientY: number }): { x: number; y: number } {
    const PIXI = window.PIXI;
    const stagePoint = this.toStagePoint(point);
    const local = entry.model.toLocal(new PIXI.Point(stagePoint.x, stagePoint.y));
    return { x: local.x, y: local.y };
  }

  /** Where a hit area from the model file is right now, in the model's local coordinates; null if it has no drawable. */
  private modelAreaRect(entry: LoadedEntry, def: HitAreaDef): LocalRect | null {
    return drawableRect(entry.model, def.drawableId);
  }

  private customAreaRect(entry: LoadedEntry, area: CustomHitArea): LocalRect {
    const { width, height } = modelSize(entry.model);
    return { x: area.x * width, y: area.y * height, width: area.width * width, height: area.height * height };
  }

  /**
   * The hit areas under a stage point that have something set to play, from
   * the model file and the user's own. Tested in the model's local
   * coordinates, so they follow its rotation, scale and position.
   */
  private hitAreasAt(entry: LoadedEntry, point: { x: number; y: number }, settings?: ModelSettings): AreaHit[] {
    const PIXI = window.PIXI;
    if (!PIXI || !entry.model?.internalModel) return [];
    const modelSettings = settings ?? this.storedSettings(entry);
    if (!modelSettings) return [];
    const hits: AreaHit[] = [];
    try {
      const local = entry.model.toLocal(new PIXI.Point(point.x, point.y));
      const consider = (name: string, rect: LocalRect | null) => {
        const mapping = modelSettings.hit_areas?.[name];
        if (!rect || !mapping || isEmptyMapping(mapping)) return;
        if (local.x < rect.x || local.y < rect.y || local.x > rect.x + rect.width || local.y > rect.y + rect.height) return;
        const existing = hits.find((hit) => hit.name === name);
        const size = rect.width * rect.height;
        if (existing) existing.size = Math.min(existing.size, size);
        else hits.push({ name, mapping, size });
      };
      for (const area of modelSettings.custom_hit_areas ?? []) consider(area.name, this.customAreaRect(entry, area));
      for (const def of entry.hitAreaDefs) {
        // Areas found among the art meshes count only while they're on the canvas: each pose shows its own.
        if (def.detected && !drawableShown(entry.model, def.drawableId)) continue;
        consider(def.name, this.modelAreaRect(entry, def));
      }
    } catch {
      /* model destroyed or mid-reload */
    }
    return hits;
  }

  /** A character's stored settings for the model on stage, without creating any (cheap enough for every frame). */
  private storedSettings(entry: LoadedEntry): ModelSettings | undefined {
    return this.deps.getSettings().characterModelsSettings[entry.characterId]?.[entry.modelId];
  }

  /**
   * Let the user draw a hit area on a character's model: the next press and
   * drag over the model's canvas gives the rectangle, in fractions of the
   * model canvas (name left empty). `onDone` gets null if drawing is
   * cancelled (Escape, the model leaving the stage, another drawing starting).
   * False when the model isn't on stage.
   */
  startDrawing(characterId: string, onDone: (rect: CustomHitArea | null) => void): boolean {
    this.cancelDrawing();
    if (!this.entryFor(characterId)) return false;
    this.drawing = { characterId, onDone, press: null };
    this.setHovering(false);
    return true;
  }

  cancelDrawing(): void {
    const drawing = this.drawing;
    if (!drawing) return;
    this.drawing = null;
    this.setDrawCursor(false);
    drawing.onDone(null);
  }

  isDrawing(characterId: string): boolean {
    return this.drawing?.characterId === characterId;
  }

  private onKeyDown(event: KeyboardEvent): void {
    if (event.key !== 'Escape' || !this.drawing) return;
    event.preventDefault();
    event.stopPropagation();
    this.cancelDrawing();
  }

  /**
   * Whether a model's canvas is what the pointer is on at this point: no part
   * of the app (a drawer, a modal, the chat over a background model) and no
   * control is above it there. Other avatar canvases don't count.
   */
  private canvasReachableAt(entry: LoadedEntry, event: PointerEvent): boolean {
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest(INTERACTIVE_SELECTOR)) return false;
    const canvas = entry.canvas;
    const previous = canvas.style.pointerEvents;
    canvas.style.pointerEvents = 'auto';
    try {
      return document.elementFromPoint(event.clientX, event.clientY) === canvas;
    } finally {
      canvas.style.pointerEvents = previous;
    }
  }

  /** Whether the pointer is inside the model's canvas rectangle (turned and scaled with the model). */
  private onModelCanvas(entry: LoadedEntry, event: PointerEvent): boolean {
    const point = this.localPoint(entry, event);
    const { width, height } = modelSize(entry.model);
    return point.x >= 0 && point.y >= 0 && point.x <= width && point.y <= height;
  }

  private setDrawCursor(on: boolean): void {
    document.documentElement.classList.toggle('live2d-avatars-drawing', on);
  }

  private startDrawingPress(event: PointerEvent): void {
    const drawing = this.drawing!;
    const entry = this.entryFor(drawing.characterId);
    if (!entry) {
      this.cancelDrawing();
      return;
    }
    if (!this.canvasReachableAt(entry, event) || !this.onModelCanvas(entry, event)) return;
    const point = this.localPoint(entry, event);
    event.preventDefault();
    event.stopPropagation();
    drawing.press = { pointerId: event.pointerId, start: point, current: point };
    this.suppressClick = true;
  }

  private finishDrawingPress(event: PointerEvent): void {
    const drawing = this.drawing!;
    const press = drawing.press!;
    drawing.press = null;
    const entry = this.entryFor(drawing.characterId);
    if (!entry) {
      this.cancelDrawing();
      return;
    }
    press.current = this.localPoint(entry, event);
    const { width, height } = modelSize(entry.model);
    const clamp = (value: number) => Math.min(1, Math.max(0, value));
    const x1 = clamp(Math.min(press.start.x, press.current.x) / width);
    const x2 = clamp(Math.max(press.start.x, press.current.x) / width);
    const y1 = clamp(Math.min(press.start.y, press.current.y) / height);
    const y2 = clamp(Math.max(press.start.y, press.current.y) / height);
    // A plain click draws nothing; keep waiting for a drag.
    if (x2 - x1 < MIN_DRAWN_AREA || y2 - y1 < MIN_DRAWN_AREA) return;
    this.drawing = null;
    this.setDrawCursor(false);
    const round = (value: number) => Math.round(value * 10000) / 10000;
    drawing.onDone({ name: '', x: round(x1), y: round(y1), width: round(x2 - x1), height: round(y2 - y1) });
  }

  /**
   * Outline the model's hit areas, every frame while they're shown (the
   * model file's move with the model's animation): when the model's "Show hit
   * areas" or the debug "Show model frames & hit areas" is on, or while an
   * area is being drawn on it.
   */
  private drawAreaFrames(entry: LoadedEntry): void {
    const PIXI = window.PIXI;
    if (!PIXI || !this.loaded.includes(entry)) return;
    const settings = this.storedSettings(entry);
    const drawing = this.drawing?.characterId === entry.characterId ? this.drawing : null;
    const show = !!settings && (settings.show_hit_areas || this.deps.getSettings().global.showFrames || drawing !== null);
    if (!show) {
      if (entry.areaFrames) entry.areaFrames.container.visible = false;
      return;
    }
    try {
      if (!entry.areaFrames) {
        const container = new PIXI.Container();
        const graphics = new PIXI.Graphics();
        container.addChild(graphics);
        entry.model.addChild(container);
        entry.areaFrames = { container, graphics, labels: new Map() };
      }
      const frames = entry.areaFrames;
      frames.container.visible = true;
      const graphics = frames.graphics;
      graphics.clear();
      // Keep lines and labels the same size on screen whatever the model's scale.
      const pixel = 1 / (Math.abs(entry.model.scale.x) || 1);
      const now = performance.now();
      const flash = entry.flash && entry.flash.until > now ? entry.flash.name : null;
      const seen = new Set<string>();
      // For tests and debugging: where each outlined area's center is on the canvas (CSS px), twice a second.
      const centers: Record<string, [number, number]> | null = now - entry.areasNotedAt > 500 ? {} : null;
      const outline = (name: string, rect: LocalRect, color: number) => {
        if (centers) {
          const point = entry.model.toGlobal(new PIXI.Point(rect.x + rect.width / 2, rect.y + rect.height / 2));
          centers[name] = [Math.round(point.x), Math.round(point.y)];
        }
        const mapped = !isEmptyMapping(settings.hit_areas?.[name]);
        graphics.lineStyle(2 * pixel, color, mapped ? 1 : 0.6);
        graphics.beginFill(color, name === flash ? 0.4 : 0.12);
        graphics.drawRect(rect.x, rect.y, rect.width, rect.height);
        graphics.endFill();
        let label = frames.labels.get(name);
        if (!label) {
          label = new PIXI.Text(name, {
            fontFamily: 'sans-serif',
            fontSize: 14,
            fill: 0xffffff,
            stroke: 0x000000,
            strokeThickness: 3,
          });
          frames.labels.set(name, label);
          frames.container.addChild(label);
        }
        label.visible = true;
        label.scale.set(pixel);
        label.position.set(rect.x + 4 * pixel, rect.y + 2 * pixel);
        seen.add(name);
      };
      for (const def of entry.hitAreaDefs) {
        if (def.detected && !drawableShown(entry.model, def.drawableId)) continue;
        const rect = this.modelAreaRect(entry, def);
        if (rect) outline(def.name, rect, MODEL_AREA_COLOR);
      }
      for (const area of settings.custom_hit_areas ?? []) outline(area.name, this.customAreaRect(entry, area), CUSTOM_AREA_COLOR);
      const press = drawing?.press;
      if (press) {
        graphics.lineStyle(2 * pixel, DRAWING_AREA_COLOR, 1);
        graphics.beginFill(DRAWING_AREA_COLOR, 0.2);
        graphics.drawRect(
          Math.min(press.start.x, press.current.x),
          Math.min(press.start.y, press.current.y),
          Math.abs(press.current.x - press.start.x),
          Math.abs(press.current.y - press.start.y),
        );
        graphics.endFill();
      }
      if (centers) {
        entry.areasNotedAt = now;
        entry.canvas.dataset.live2dAreas = JSON.stringify(centers);
      }
      for (const [name, label] of frames.labels) {
        if (seen.has(name)) continue;
        frames.container.removeChild(label);
        label.destroy();
        frames.labels.delete(name);
      }
    } catch {
      /* model destroyed or mid-reload */
    }
  }

  /**
   * Hint mode (Global > Show hit area hints): a small star at the middle of
   * each hit area that does something when tapped, as the model is posed now
   * (the same areas a tap would find). It keeps the same size on screen and
   * stays upright whatever the model's zoom and rotation.
   */
  private drawHints(entry: LoadedEntry): void {
    const PIXI = window.PIXI;
    if (!PIXI || !this.loaded.includes(entry)) return;
    const settings = this.storedSettings(entry);
    if (!settings || !this.deps.getSettings().global.showHitAreaHints) {
      if (entry.hints) entry.hints.visible = false;
      if (entry.canvas.dataset.live2dHints !== undefined) delete entry.canvas.dataset.live2dHints;
      return;
    }
    try {
      if (!entry.hints) {
        entry.hints = new PIXI.Graphics();
        entry.model.addChild(entry.hints);
      }
      const graphics = entry.hints;
      // Above the outlines, if those are shown too.
      if (entry.model.children[entry.model.children.length - 1] !== graphics) entry.model.addChild(graphics);
      graphics.visible = true;
      graphics.clear();
      const transform = entry.model.worldTransform;
      const pixel = 1 / (Math.hypot(transform.a, transform.b) || 1);
      // Undo the model's rotation (and a mirrored model's flip) so the star points up on screen.
      const angle = Math.atan2(transform.b, transform.a);
      const flip = transform.a * transform.d - transform.b * transform.c < 0 ? -1 : 1;
      const now = performance.now();
      // A slow, faint twinkle: easy to spot, never in the way.
      const alpha = 0.72 + 0.2 * Math.sin(now / 450);
      const centers: Record<string, [number, number]> | null = now - entry.hintsNotedAt > 500 ? {} : null;
      // The areas a tap can hit right now (the same as hitAreasAt).
      const areas: Array<{ name: string; rect: LocalRect }> = [];
      const consider = (name: string, rect: LocalRect | null) => {
        const mapping = settings.hit_areas?.[name];
        if (rect && mapping && !isEmptyMapping(mapping)) areas.push({ name, rect });
      };
      for (const area of settings.custom_hit_areas ?? []) consider(area.name, this.customAreaRect(entry, area));
      for (const def of entry.hitAreaDefs) {
        // Areas found among the art meshes count only while they're on the canvas: each pose shows its own.
        if (def.detected && !drawableShown(entry.model, def.drawableId)) continue;
        consider(def.name, this.modelAreaRect(entry, def));
      }
      const inside = (rect: LocalRect, x: number, y: number) =>
        x >= rect.x && y >= rect.y && x <= rect.x + rect.width && y <= rect.y + rect.height;
      for (const { name, rect } of areas) {
        // Where the overlapping areas leave a tap to this one: a tap goes to the smallest area under it, so
        // if a smaller one covers the middle, use the point nearest the middle that none covers.
        const size = rect.width * rect.height;
        const smaller = areas.filter((other) => other.rect.width * other.rect.height < size);
        const free = (x: number, y: number) => !smaller.some((other) => inside(other.rect, x, y));
        let cx = rect.x + rect.width / 2;
        let cy = rect.y + rect.height / 2;
        if (!free(cx, cy)) {
          let best: [number, number] | null = null;
          let bestDistance = Infinity;
          for (let i = 1; i < HINT_GRID; i++) {
            for (let j = 1; j < HINT_GRID; j++) {
              const x = rect.x + (rect.width * i) / HINT_GRID;
              const y = rect.y + (rect.height * j) / HINT_GRID;
              const distance = Math.hypot(x - cx, y - cy);
              if (distance < bestDistance && free(x, y)) {
                best = [x, y];
                bestDistance = distance;
              }
            }
          }
          // Covered all over: no tap reaches it, so no star.
          if (!best) continue;
          [cx, cy] = best;
        }
        if (centers) {
          const point = entry.model.toGlobal(new PIXI.Point(cx, cy));
          centers[name] = [Math.round(point.x), Math.round(point.y)];
        }
        const points = (outer: number, inner: number) => {
          const list: number[] = [];
          for (let i = 0; i < 8; i++) {
            const radius = (i % 2 === 0 ? outer : inner) * pixel;
            const theta = flip * (i * (Math.PI / 4) - Math.PI / 2 - angle);
            list.push(cx + Math.cos(theta) * radius, cy + Math.sin(theta) * radius);
          }
          return list;
        };
        // A soft dark rim, so the star shows on light hair and skin too.
        graphics.lineStyle(0);
        graphics.beginFill(0x000000, 0.28 * alpha);
        graphics.drawPolygon(points(HINT_STAR_RADIUS + 2, HINT_STAR_RADIUS * 0.3 + 1.6));
        graphics.endFill();
        graphics.beginFill(0xffffff, alpha);
        graphics.drawPolygon(points(HINT_STAR_RADIUS, HINT_STAR_RADIUS * 0.3));
        graphics.endFill();
      }
      if (centers) {
        entry.hintsNotedAt = now;
        // For tests and debugging: where each hint star is on the canvas (CSS px), twice a second.
        entry.canvas.dataset.live2dHints = JSON.stringify(centers);
      }
    } catch {
      /* model destroyed or mid-reload */
    }
  }

  private tick(): void {
    const globals = this.deps.getSettings().global;
    for (const entry of this.loaded) {
      if (globals.force_loop && entry.lastMotion) {
        try {
          if (!entry.model.internalModel.motionManager.playing) {
            void this.playMotion(entry.characterId, entry.lastMotion);
          }
        } catch {
          /* mid-reload */
        }
      }
      try {
        this.loopDefault(entry);
      } catch {
        /* mid-reload */
      }
    }
  }

  /**
   * Keeps the default animation playing when "Loop the default animation" is on.
   * The default motion becomes the model's idle motion, which pixi-live2d-display
   * restarts whenever nothing else plays and which any other motion interrupts.
   * The default expression comes back once other animations are done with it.
   */
  private loopDefault(entry: LoadedEntry): void {
    const manager = entry.model.internalModel?.motionManager;
    if (!manager) return;
    const mapping = this.deps.getSettings().characterModelsSettings[entry.characterId]?.[entry.modelId]?.animation_default;
    const loop = mapping?.loop === true;

    const motion = entry.pose ?? (loop && mapping.motion !== 'none' ? mapping.motion : null);
    if (motion !== entry.loopingMotion) {
      if (motion) {
        const [group = motion, id] = motion.split('_id=');
        const definitions: any[] = manager.definitions?.[group] ?? [];
        manager.definitions[DEFAULT_LOOP_GROUP] =
          id === undefined || id === 'random' ? definitions : definitions.slice(Number(id), Number(id) + 1);
        manager.motionGroups[DEFAULT_LOOP_GROUP] = [];
        manager.groups.idle = DEFAULT_LOOP_GROUP;
      } else {
        manager.groups.idle = entry.idleGroup;
      }
      entry.loopingMotion = motion;
      // Swap out an idle motion that's already playing; leave any other motion to finish.
      if (manager.state.currentPriority <= MOTION_PRIORITY_IDLE) manager.stopAllMotions();
    }

    if (!loop || entry.pose !== null || mapping.expression === 'none' || entry.expression === mapping.expression) return;
    const state = manager.state;
    if (Math.max(state.currentPriority, state.reservePriority) > MOTION_PRIORITY_IDLE) return;
    if (performance.now() - entry.expressionAt < EXPRESSION_HOLD_MS) return;
    void this.playExpression(entry.characterId, mapping.expression);
  }

  // ── Playback ──────────────────────────────────────────────────────────────

  /**
   * What an animation mapping plays once a tap in it ('tap:<area>', see
   * tapMotion) is replaced by what that tap is set to: the tap's motion, and
   * its expression unless the mapping has its own. The tapped area is
   * highlighted, as for a real tap, while hit areas are shown. A tap never
   * sends its message here.
   */
  expandTap(characterId: string, mapping: { expression: string; motion: string }): { expression: string; motion: string } {
    const area = tappedArea(mapping.motion);
    if (area === null) return mapping;
    const entry = this.entryFor(characterId);
    const settings = entry && this.storedSettings(entry);
    const tap = area === '' ? settings?.animation_click : settings?.hit_areas[area];
    if (entry && area !== '') entry.flash = { name: area, until: performance.now() + HIT_FLASH_MS };
    const motion = tap?.motion && tappedArea(tap.motion) === null ? tap.motion : 'none';
    return { expression: mapping.expression !== 'none' ? mapping.expression : (tap?.expression ?? 'none'), motion };
  }

  async playExpression(characterId: string, expression: string): Promise<void> {
    const entry = this.entryFor(characterId);
    if (!entry || expression === 'none') return;
    try {
      await entry.model.expression(expression);
      entry.expression = expression;
      entry.expressionAt = performance.now();
    } catch (error) {
      this.deps.log(`Expression "${expression}" failed: ${String(error)}`);
    }
  }

  /** Play a motion; resolves to whether it started (another motion of the same priority can be in the way). */
  async playMotion(characterId: string, motion: string, force = false): Promise<boolean> {
    if (tappedArea(motion) !== null) motion = this.expandTap(characterId, { expression: 'none', motion }).motion;
    if (!this.entryFor(characterId) || motion === 'none') return false;
    if (force || this.deps.getSettings().global.force_animation) {
      await this.reload();
    }
    const entry = this.entryFor(characterId);
    if (!entry) return false;
    const split = motion.split('_id=');
    const group = split[0] ?? motion;
    const id = split[1];
    try {
      const started =
        id === undefined || id === 'random' ? await entry.model.motion(group) : await entry.model.motion(group, Number(id));
      entry.lastMotion = motion;
      // For tests and debugging: the last motion started.
      entry.canvas.dataset.live2dMotion = motion;
      return started !== false;
    } catch (error) {
      this.deps.log(`Motion "${motion}" failed: ${String(error)}`);
      return false;
    }
  }

  /** Message-length-driven mouth animation, same shape as the ST extension. */
  async playTalk(characterId: string, textLength: number): Promise<void> {
    const entry = this.entryFor(characterId);
    if (!entry || textLength <= 0) return;
    const settings = this.settingsFor(entry);
    const paramId = settings.param_mouth_open_y_id;
    if (paramId === 'none') return;
    const core = entry.model.internalModel?.coreModel;
    if (typeof core?.addParameterValueById !== 'function') return;

    const live = () => this.loaded.includes(entry);
    if (entry.talking) {
      entry.abortTalk = true;
      while (entry.talking && live()) await delay(50);
      entry.abortTalk = false;
    }
    if (!live()) return;

    entry.talking = true;
    const start = Date.now();
    const duration = textLength * settings.mouth_time_per_character;
    try {
      while (Date.now() - start < duration) {
        if (entry.abortTalk || !live()) break;
        const coreModel = entry.model?.internalModel?.coreModel;
        if (!coreModel) break;
        coreModel.addParameterValueById(paramId, Math.sin(Date.now() - start));
        await delay(100 / Math.max(0.1, settings.mouth_open_speed));
      }
      entry.model?.internalModel?.coreModel?.addParameterValueById(paramId, -100);
    } catch {
      /* model destroyed while talking */
    } finally {
      entry.talking = false;
    }
  }

  setShowFrames(show: boolean): void {
    for (const entry of this.loaded) this.showFrames(entry, show);
  }

  private showFrames(entry: LoadedEntry, show: boolean): void {
    const PIXI = window.PIXI;
    for (const frame of entry.frames) {
      try {
        entry.model.removeChild(frame);
        frame.destroy();
      } catch {
        /* already gone */
      }
    }
    entry.frames = [];
    if (!show || !PIXI) return;
    try {
      const foreground = PIXI.Sprite.from(PIXI.Texture.WHITE);
      foreground.width = entry.model.internalModel.width;
      foreground.height = entry.model.internalModel.height;
      foreground.alpha = 0.2;
      // The hit areas are outlined by drawAreaFrames.
      entry.model.addChildAt(foreground, entry.clip ? 1 : 0);
      entry.frames = [foreground];
    } catch (error) {
      this.deps.log(`Show frames failed: ${String(error)}`);
    }
  }

  // ── Teardown ──────────────────────────────────────────────────────────────

  private teardownApp(): void {
    this.loadToken++;
    this.cancelDrawing();
    // A press that started on a model won't get its pointerup handled now,
    // so don't leave the next click anywhere swallowed.
    if (this.drag) this.suppressClick = false;
    this.drag = null;
    this.cancelLongPress();
    this.setHovering(false);
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    const entries = this.loaded;
    this.loaded = [];
    for (const entry of entries) {
      if (entry.starterTimer !== null) window.clearTimeout(entry.starterTimer);
      if (entry.thumbnailTimer !== null) window.clearTimeout(entry.thumbnailTimer);
      entry.abortTalk = true;
      try {
        entry.model.destroy(true, true, true);
      } catch {
        /* already destroyed */
      }
      entry.objectUrls.forEach((url) => URL.revokeObjectURL(url));
      try {
        entry.app.destroy();
      } catch {
        /* already destroyed */
      }
      entry.canvas.remove();
    }
    releaseAvatarLayers();
  }
}
