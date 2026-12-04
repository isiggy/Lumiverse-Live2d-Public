/**
 * Hit areas: the ones a model file defines (model3.json `HitAreas`, model.json
 * `hit_areas`), and guesses at which of a model's motions are meant for a tap.
 * The stage does the hit testing; see Stage.hitAreasAt.
 */

import type { ClickAnimation, ModelSettings } from '../shared/settings';

/** A hit area from the model file: its name in settings, and the drawable (art mesh) whose bounds it covers. */
export interface HitAreaDef {
  name: string;
  drawableId: string;
  /** Found by its art mesh's name (see detectHitAreaMeshes) rather than listed in the model file. */
  detected?: boolean;
}

/**
 * Art meshes that look like hit areas by name, for models whose file lists
 * none: games often ship their models with the hit areas as invisible
 * meshes ("TouchHead", "TouchBody" in Azur Lane models, "HitAreaHead" in
 * Cubism samples) and wire them up in their own code. The name must start
 * with Touch or Hit followed by a capital, digit or separator (or with HitArea), so
 * an ArtMesh called "Touchpad" or "Hitomi" isn't taken.
 */
export function detectHitAreaMeshes(drawableIds: string[]): string[] {
  return drawableIds.filter((id) => /^hit_?area/i.test(id) || /^([Tt]ouch|[Hh]it)([A-Z0-9_\-.@]|$)/.test(id));
}

/**
 * The model file's hit areas. An area is named by its `Name`, or by its `Id`
 * when the name is empty, as it often is (Cubism Viewer leaves it blank).
 */
export function hitAreaDefsFromBundle(bundleJson: any, cubism: 2 | 4): HitAreaDef[] {
  const raw: unknown[] = cubism === 4 ? bundleJson?.HitAreas : bundleJson?.hit_areas;
  if (!Array.isArray(raw)) return [];
  const defs: HitAreaDef[] = [];
  for (const area of raw) {
    if (!area || typeof area !== 'object') continue;
    const value = area as Record<string, unknown>;
    const field = (key: string) => {
      const found = Object.keys(value).find((candidate) => candidate.toLowerCase() === key);
      const entry = found === undefined ? undefined : value[found];
      return typeof entry === 'string' ? entry.trim() : '';
    };
    const drawableId = field('id');
    const name = field('name') || drawableId;
    if (drawableId && name) defs.push({ name, drawableId });
  }
  return defs;
}

/**
 * An emotion mapping's motion can be a tap instead of one of the model's
 * motions: 'tap:<area>' plays what a tap on that hit area is set to (its
 * expression and motion, not its message), and 'tap:' the "On click" animation.
 */
const TAP_PREFIX = 'tap:';

/** The motion value that plays a tap on this hit area ('' for "On click"). */
export function tapMotion(area: string): string {
  return TAP_PREFIX + area;
}

/** The hit area a motion value taps ('' for "On click"), or null when it's an ordinary motion. */
export function tappedArea(motion: string): string | null {
  return motion.startsWith(TAP_PREFIX) ? motion.slice(TAP_PREFIX.length) : null;
}

const squash = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, '');

/** The motion value for a whole group ('<group>_id=random'), or 'none'. */
function groupMotion(motions: Record<string, string[]>, wanted: string[]): string {
  const groups = Object.keys(motions).filter((group) => (motions[group]?.length ?? 0) > 0);
  for (const name of wanted) {
    const group = groups.find((candidate) => squash(candidate) === name);
    if (group) return `${group}_id=random`;
  }
  return 'none';
}

/**
 * The motion group a model seems to have for tapping this area: "Tap@Head",
 * "TapHead", "tap_head", "touch_head", "Head_Tap"… for an area named "Head"
 * (or "HitAreaHead"). 'none' when there's no such group.
 */
export function suggestAreaMotion(area: string, motions: Record<string, string[]>): string {
  const name = squash(area).replace(/^hitarea/, '').replace(/hitarea$/, '');
  if (!name) return 'none';
  // An area named like its motion group ("TouchHead" and "touch_head") is the surest match.
  return groupMotion(motions, [
    squash(area),
    `tap${name}`,
    `touch${name}`,
    `${name}tap`,
    `${name}touch`,
    `click${name}`,
  ]);
}

/** The motion group a model seems to have for a tap anywhere on it ("Tap", "tap", "touch", "TapBody"…). */
export function suggestClickMotion(motions: Record<string, string[]>): string {
  return groupMotion(motions, ['tap', 'touch', 'click', 'tapbody', 'touchbody']);
}

const unset = (mapping: ClickAnimation | undefined) =>
  !mapping ||
  (mapping.motion === 'none' &&
    mapping.expression === 'none' &&
    mapping.message === '' &&
    (mapping.param ?? 'none') === 'none');

/**
 * Give the hit areas and the "On click" animation the model's own tap motions
 * where they have nothing set yet. Returns how many it set.
 */
export function applyTapMotions(
  settings: ModelSettings,
  areaNames: Iterable<string>,
  motions: Record<string, string[]>,
): number {
  let changed = 0;
  for (const area of areaNames) {
    const mapping = settings.hit_areas[area];
    if (!unset(mapping)) continue;
    const motion = suggestAreaMotion(area, motions);
    if (motion === 'none') continue;
    settings.hit_areas[area] = { expression: 'none', motion, message: mapping?.message ?? '' };
    changed++;
  }
  if (unset(settings.animation_click)) {
    const motion = suggestClickMotion(motions);
    if (motion !== 'none') {
      settings.animation_click.motion = motion;
      changed++;
    }
  }
  return changed;
}

/** What a model's own poses and switches suggest for its hit areas (see poses.ts). */
export interface PoseGuesses {
  /** For a tap motion (motion value), the idle pose it ends in. */
  tapPoses?: Record<string, string>;
  /** A tap motion for areas that have none named after them. */
  areaMotions?: Record<string, string>;
  /** The parameter a tap on an area with no motion switches. */
  areaSwitches?: Record<string, string>;
}

/**
 * Fill in the hit areas' motion (where none is set), "Then stay in" pose and
 * switch from what the model suggests, once each: a field that has been set,
 * even to none, is left alone. Returns how many fields it set.
 */
export function applyPoseGuesses(settings: ModelSettings, areaNames: Iterable<string>, guesses: PoseGuesses): number {
  let changed = 0;
  for (const area of areaNames) {
    const mapping = (settings.hit_areas[area] ??= { expression: 'none', motion: 'none', message: '' });
    const motion = guesses.areaMotions?.[area];
    if (motion && unset(mapping) && mapping.pose === undefined) {
      mapping.motion = motion;
      changed++;
    }
    const pose = mapping.motion !== 'none' ? guesses.tapPoses?.[mapping.motion] : undefined;
    if (mapping.pose === undefined && pose) {
      mapping.pose = pose;
      changed++;
    }
    const param = mapping.motion === 'none' ? guesses.areaSwitches?.[area] : undefined;
    if (mapping.param === undefined && param) {
      mapping.param = param;
      changed++;
    }
  }
  return changed;
}
