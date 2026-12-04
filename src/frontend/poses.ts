/**
 * Poses, per-pose hit areas and switches, for models from games that wire
 * their interactions up in their own code (Azur Lane's are the model this was
 * built on). Nothing here is in the model file, so it's read from the model:
 *
 * - A pose is one of several idle loops ("idle", "idle1", "idle2"…). The
 *   model's hit-area meshes (TouchIdle2, TouchDrag20…) are parked off the
 *   canvas or hidden except in the poses they belong to, so each pose brings
 *   its own set of hit areas. A tap's motion leads into a pose: it ends where
 *   that pose's idle loop starts, and the model should then stay in that pose
 *   (keep looping that idle) instead of going back to its first idle.
 * - A switch is a parameter that swaps parts of the model (a hairstyle,
 *   stockings…) by showing different art meshes for each of its whole-number
 *   values. A tap on a hit area with no motion of its own over those parts
 *   steps the parameter to its next value.
 *
 * The stage applies all this; here are the guesses, which become editable
 * settings (Model settings > Hit areas: "Then stay in", "Switches").
 */

import { detectHitAreaMeshes, suggestAreaMotion } from './hit-areas';

/** A Cubism 3+ core model (Live2DCubismCore.Model): only the parts used here. */
export interface RawCore {
  parameters: {
    count: number;
    ids: string[];
    values: Float32Array;
    defaultValues: Float32Array;
    minimumValues: Float32Array;
    maximumValues: Float32Array;
  };
  parts: { count: number; ids: string[]; opacities: Float32Array };
  drawables: { count: number; ids: string[]; opacities: Float32Array; vertexPositions: Float32Array[] };
}

/** Parameter values and part opacities at one moment of a motion. */
export interface MotionFrame {
  params: Map<string, number>;
  parts: Map<string, number>;
}

/** The first and last frames of a motion3.json, or null if it isn't one. */
export function motionFrames(json: unknown): { start: MotionFrame; end: MotionFrame } | null {
  const curves = (json as { Curves?: unknown } | null)?.Curves;
  if (!Array.isArray(curves)) return null;
  const start: MotionFrame = { params: new Map(), parts: new Map() };
  const end: MotionFrame = { params: new Map(), parts: new Map() };
  for (const curve of curves) {
    const id = curve?.Id;
    const segments = curve?.Segments;
    if (typeof id !== 'string' || !Array.isArray(segments) || segments.length < 2) continue;
    const kind = curve.Target === 'Parameter' ? 'params' : curve.Target === 'PartOpacity' ? 'parts' : null;
    if (!kind) continue;
    const first = Number(segments[1]);
    const last = Number(segments[segments.length - 1]);
    if (!Number.isFinite(first) || !Number.isFinite(last)) continue;
    start[kind].set(id, first);
    end[kind].set(id, last);
  }
  return start.params.size + start.parts.size > 0 ? { start, end } : null;
}

/** The motion value (as in the settings' motion dropdowns) for one motion of a group. */
export function motionValue(group: string, index: number, count: number): string {
  return count === 1 ? `${group}_id=random` : `${group}_id=${index}`;
}

/** A motion value's group and index (0 for 'random'). */
export function parseMotion(motion: string): { group: string; index: number } {
  const [group = motion, id] = motion.split('_id=');
  const index = id === undefined || id === 'random' ? 0 : Number(id);
  return { group, index: Number.isFinite(index) ? index : 0 };
}

/** Groups that hold a model's idle loops. */
export function idleGroups(motions: Record<string, string[]>): string[] {
  return Object.keys(motions).filter((group) => /^idle/i.test(group) && (motions[group]?.length ?? 0) > 0);
}

/**
 * How far apart two frames are: the mean difference of what both of them set,
 * each parameter as a fraction of its range. Infinity when they share too
 * little to tell: less than a fifth of what `a` sets, or fewer than 10 values.
 */
export function frameDistance(a: MotionFrame, b: MotionFrame, ranges: Map<string, number>): number {
  let sum = 0;
  let count = 0;
  for (const [id, value] of a.params) {
    const other = b.params.get(id);
    if (other === undefined) continue;
    sum += Math.min(1, Math.abs(value - other) / (ranges.get(id) || 1));
    count++;
  }
  for (const [id, value] of a.parts) {
    const other = b.parts.get(id);
    if (other === undefined) continue;
    sum += Math.min(1, Math.abs(value - other));
    count++;
  }
  const enough = Math.max(MIN_SHARED_VALUES, (a.params.size + a.parts.size) * MIN_SHARED_FRACTION);
  return count === 0 || count < Math.min(enough, a.params.size + a.parts.size) ? Infinity : sum / count;
}

/**
 * The pose a motion ends in: the one whose start frame its last frame
 * matches, if one matches closely and clearly better than any other. A
 * reaction that just ends somewhere near a few poses has none.
 */
function endPose(frame: MotionFrame, poses: Map<string, MotionFrame>, ranges: Map<string, number>): string | null {
  let best: { pose: string; distance: number } | null = null;
  let second = Infinity;
  for (const [pose, start] of poses) {
    const distance = frameDistance(frame, start, ranges);
    if (!best || distance < best.distance) {
      second = best?.distance ?? Infinity;
      best = { pose, distance };
    } else {
      second = Math.min(second, distance);
    }
  }
  if (!best || best.distance > POSE_MATCH_DISTANCE || best.distance > second * POSE_MATCH_MARGIN) return null;
  return best.pose;
}

/** Frames are compared only on enough values they both set. */
const MIN_SHARED_VALUES = 10;
const MIN_SHARED_FRACTION = 0.2;
/** A motion ends in a pose when its last frame is this close to the pose's first… */
const POSE_MATCH_DISTANCE = 0.01;
/** …and closer than this fraction of the distance to any other pose. */
const POSE_MATCH_MARGIN = 0.75;
/** A tap motion for a hit area that has none named after it starts this close to the area's pose. */
const MOTION_MATCH_DISTANCE = 0.01;
/** Among motions that start in an area's pose, prefer one named like it (TouchIdle37 and touch_idle27 over touch_drag1). */
const NAME_BONUS = 0.002;
/** Switches whose parts cover an area within this fraction of each other count as a tie. */
const SWITCH_TIE = 0.05;
/** Parameters with more whole-number values than this aren't switches. */
const MAX_SWITCH_VALUES = 10;

export interface PoseAnalysis {
  /** The model's idle loops, as motion values; empty unless it has more than one idle group. */
  poses: string[];
  /** Hit-area meshes found in some pose: the poses each one is on the canvas in. */
  areaPoses: Record<string, string[]>;
  /** For a tap motion (motion value), the pose it ends in. */
  tapPoses: Record<string, string>;
  /** A tap motion for hit areas with none named after them: the one that starts in the area's pose. */
  areaMotions: Record<string, string>;
  /** For a hit area with no motion, the parameter a tap on it seems to switch. */
  areaSwitches: Record<string, string>;
}

export interface PoseAnalysisInput {
  core: RawCore;
  /** Re-pose the model after its parameters changed (CubismModel.update). */
  update(): void;
  /** Motion group -> files, as in the model file. */
  motions: Record<string, string[]>;
  /** A motion file's JSON, null if it can't be read. */
  readMotion(file: string): Promise<unknown>;
  /** Is this drawable on the model's canvas and drawn, as the model is posed now? */
  visible(drawableId: string): boolean;
  /** Hit areas found on the canvas when the model loaded. */
  baseAreas: string[];
}

export async function analyzePoses(input: PoseAnalysisInput): Promise<PoseAnalysis> {
  const { core, motions } = input;
  const result: PoseAnalysis = { poses: [], areaPoses: {}, tapPoses: {}, areaMotions: {}, areaSwitches: {} };
  const ranges = new Map<string, number>();
  for (let i = 0; i < core.parameters.count; i++) {
    ranges.set(core.parameters.ids[i]!, core.parameters.maximumValues[i]! - core.parameters.minimumValues[i]!);
  }
  // Each motion file is read once, and a batch of them at the same time.
  const frames = new Map<string, Promise<{ start: MotionFrame; end: MotionFrame } | null>>();
  const framesOf = (motion: string) => {
    let pending = frames.get(motion);
    if (!pending) {
      const { group, index } = parseMotion(motion);
      const file = motions[group]?.[index];
      pending = file
        ? input.readMotion(file).then(
            (json) => motionFrames(json),
            () => null,
          )
        : Promise.resolve(null);
      frames.set(motion, pending);
    }
    return pending;
  };
  const readAll = (list: string[]) => Promise.all(list.map(framesOf));

  const touchIds = detectHitAreaMeshes(core.drawables.ids);
  const baseAreas = new Set(input.baseAreas);

  // ── Poses and the hit areas each one shows ──
  const groups = idleGroups(motions);
  const poseStarts = new Map<string, MotionFrame>();
  if (groups.length > 1) {
    await readAll(groups.flatMap((group) => motions[group]!.map((_, index, files) => motionValue(group, index, files.length))));
    for (const group of groups) {
      const files = motions[group]!;
      for (let index = 0; index < files.length; index++) {
        const pose = motionValue(group, index, files.length);
        const parsed = await framesOf(pose);
        if (!parsed) continue;
        poseStarts.set(pose, parsed.start);
        result.poses.push(pose);
        const shown = posed(input, parsed.start, () => touchIds.filter((id) => input.visible(id)));
        for (const id of shown) (result.areaPoses[id] ??= []).push(pose);
      }
    }
  }
  const allAreas = [...new Set([...baseAreas, ...Object.keys(result.areaPoses)])];

  // ── Tap motions: those named after an area, then unnamed ones matched to areas by pose ──
  const named = new Map<string, string>();
  for (const area of allAreas) {
    const motion = suggestAreaMotion(area, motions);
    if (motion !== 'none') named.set(area, motion);
  }
  if (poseStarts.size > 1) {
    const claimed = new Set([...named.values()].map((motion) => parseMotion(motion).group));
    const spareMotions = Object.entries(motions)
      .filter(([group]) => !claimed.has(group) && !groups.includes(group) && /touch|tap|click|hit/i.test(group))
      .flatMap(([group, files]) => files.map((_, index) => motionValue(group, index, files.length)));
    const spareFrames = await readAll(spareMotions);
    const spare: Array<{ motion: string; start: MotionFrame }> = [];
    spareMotions.forEach((motion, index) => {
      const parsed = spareFrames[index];
      if (parsed) spare.push({ motion, start: parsed.start });
    });
    // Pair each area that has no motion with the spare motion that starts closest to one of its poses, closest pairs first.
    const pairs: Array<{ area: string; motion: string; distance: number }> = [];
    for (const area of allAreas) {
      if (named.has(area) || !result.areaPoses[area]) continue;
      for (const { motion, start } of spare) {
        let distance = Infinity;
        for (const pose of result.areaPoses[area]!) {
          distance = Math.min(distance, frameDistance(start, poseStarts.get(pose)!, ranges));
        }
        if (distance <= MOTION_MATCH_DISTANCE) pairs.push({ area, motion, distance: distance - NAME_BONUS * nameLikeness(area, motion) });
      }
    }
    pairs.sort((a, b) => a.distance - b.distance);
    const used = new Set<string>();
    for (const { area, motion } of pairs) {
      if (result.areaMotions[area] || used.has(motion)) continue;
      result.areaMotions[area] = motion;
      used.add(motion);
    }
    // The pose each tap motion ends in.
    const taps = [...new Set([...named.values(), ...Object.values(result.areaMotions)])];
    await readAll(taps);
    for (const motion of taps) {
      const parsed = await framesOf(motion);
      const pose = parsed && endPose(parsed.end, poseStarts, ranges);
      if (pose) result.tapPoses[motion] = pose;
    }
  }

  // ── Switches, for areas on the canvas at load that have no motion ──
  const idle = allAreas.filter((area) => baseAreas.has(area) && !named.has(area) && !result.areaMotions[area]);
  if (idle.length > 0) {
    const switches = findSwitches(input, new Set(touchIds));
    for (const area of idle) {
      const index = core.drawables.ids.indexOf(area);
      if (index < 0) continue;
      const box = bounds(core.drawables.vertexPositions[index]!);
      let best: { id: string; cover: number; values: number } | null = null;
      for (const candidate of switches) {
        let cover = 0;
        for (const part of candidate.boxes) cover += overlap(box, part);
        cover /= Math.max(1e-9, (box[2] - box[0]) * (box[3] - box[1]));
        if (cover <= 0) continue;
        const better =
          !best ||
          cover > best.cover * (1 + SWITCH_TIE) ||
          (cover >= best.cover * (1 - SWITCH_TIE) && candidate.values > best.values);
        if (better) best = { id: candidate.id, cover, values: candidate.values };
      }
      if (best) result.areaSwitches[area] = best.id;
    }
  }
  return result;
}

/** How alike a hit area's name and a motion group's are: the same kind (touch idle, touch drag) and the same last digit. */
function nameLikeness(area: string, motion: string): number {
  const squash = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, '');
  const a = squash(area);
  const b = squash(parseMotion(motion).group);
  const kind = (text: string) => text.replace(/[0-9]/g, '');
  return (kind(a) === kind(b) ? 2 : 0) + (/[0-9]$/.test(a) && a.slice(-1) === b.slice(-1) ? 1 : 0);
}

/**
 * Parameters that look like switches: named like the hit areas (Touch…), with
 * a few whole-number values, each showing different art meshes. With the
 * bounds of the meshes they swap.
 */
function findSwitches(
  input: PoseAnalysisInput,
  touchIds: Set<string>,
): Array<{ id: string; values: number; boxes: Box[] }> {
  const { core } = input;
  const out: Array<{ id: string; values: number; boxes: Box[] }> = [];
  for (let p = 0; p < core.parameters.count; p++) {
    const id = core.parameters.ids[p]!;
    if (!/^(touch|hit)/i.test(id)) continue;
    const min = Math.ceil(core.parameters.minimumValues[p]!);
    const max = Math.floor(core.parameters.maximumValues[p]!);
    if (max - min < 1 || max - min + 1 > MAX_SWITCH_VALUES) continue;
    const shots: Array<{ shown: boolean[]; boxes: Box[] }> = [];
    for (let value = min; value <= max; value++) {
      const frame: MotionFrame = { params: new Map([[id, value]]), parts: new Map() };
      shots.push(
        posed(input, frame, () => ({
          shown: Array.from(core.drawables.opacities, (opacity) => opacity > 0.5),
          boxes: core.drawables.vertexPositions.map((positions) => bounds(positions)),
        })),
      );
    }
    const boxes: Box[] = [];
    for (let d = 0; d < core.drawables.count; d++) {
      if (touchIds.has(core.drawables.ids[d]!)) continue;
      const first = shots[0]!.shown[d];
      if (shots.every((shot) => shot.shown[d] === first)) continue;
      for (const shot of shots) if (shot.shown[d]) boxes.push(shot.boxes[d]!);
    }
    if (boxes.length > 0) out.push({ id, values: max - min + 1, boxes });
  }
  return out;
}

type Box = [number, number, number, number];

function bounds(positions: Float32Array): Box {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (let i = 0; i + 1 < positions.length; i += 2) {
    x0 = Math.min(x0, positions[i]!);
    x1 = Math.max(x1, positions[i]!);
    y0 = Math.min(y0, positions[i + 1]!);
    y1 = Math.max(y1, positions[i + 1]!);
  }
  return [x0, y0, x1, y1];
}

function overlap(a: Box, b: Box): number {
  const width = Math.min(a[2], b[2]) - Math.max(a[0], b[0]);
  const height = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
  return width > 0 && height > 0 ? width * height : 0;
}

/**
 * Run `measure` with the model posed in a frame (from its default pose), then
 * put the model back as it was. Synchronous, so no frame is drawn in between.
 */
function posed<T>(input: PoseAnalysisInput, frame: MotionFrame, measure: () => T): T {
  const { core } = input;
  const values = Float32Array.from(core.parameters.values);
  const opacities = Float32Array.from(core.parts.opacities);
  try {
    core.parameters.values.set(core.parameters.defaultValues);
    core.parts.opacities.fill(1);
    for (let i = 0; i < core.parameters.count; i++) {
      const value = frame.params.get(core.parameters.ids[i]!);
      if (value !== undefined) core.parameters.values[i] = value;
    }
    for (let i = 0; i < core.parts.count; i++) {
      const value = frame.parts.get(core.parts.ids[i]!);
      if (value !== undefined) core.parts.opacities[i] = value;
    }
    input.update();
    return measure();
  } finally {
    core.parameters.values.set(values);
    core.parts.opacities.set(opacities);
    input.update();
  }
}
