/**
 * LINK GROUPS — the pure logic behind the timeline's Link / Unlink.
 *
 * A link group is a set of timeline tiles (`TimelineItemRef`: a video/image/text
 * layer, a caption segment, or an audio clip) that behave as one:
 *
 * - **Selection is all-or-nothing.** There is no selecting a single member;
 *   clicking one selects the group (`expandSelection`).
 * - **Movement is a shared delta.** Every member shifts by the same amount, so
 *   relative offsets and per-tile durations are preserved exactly
 *   (`moveItemsBy`). One clamp for the whole set: the earliest member stops at 0.
 * - **Splitting happens at the PLAYHEAD, per member.** Members the playhead
 *   crosses are cut; members it misses are left alone (`splitItemsAt`). The
 *   right-hand halves form a NEW group so the two sides of a cut can be edited
 *   independently afterwards.
 * - **Deleting takes the whole group** (`removeItems`).
 *
 * Membership lives on the tiles themselves (`linkGroupId`, one id space across
 * `layers` / `captions.segments` / `audioClips`) rather than in a group table:
 * a split or a copy carries the field along for free, and a deleted member can't
 * leave a dangling reference. A group with fewer than two surviving members is
 * treated as unlinked everywhere here and pruned on the next structural edit
 * (`pruneLinkGroups`), so a stale id can never change behavior.
 *
 * Layout layers are NOT linkable (their cells have their own internal timing;
 * nothing about a group would translate onto them) — `timelineTiles` marks them
 * and `linkItems` drops them.
 *
 * Nothing outside the timeline reads link groups: the exporter sees only the
 * final positions, so this is renderer-only (like `lib/timeline.ts`). Typed against `Composition`, so the SAME ops serve the root timeline and any nested comp.
 */

import type {
  AudioClip,
  CaptionSegment,
  Composition,
  FreezeHold,
  Layer,
  TimelineItemKind,
  TimelineItemRef,
  VideoContent
} from '@shared/project'
import { audioTiming } from '@shared/project'
import { playedVideoDuration } from '@shared/layers'
import { hasSpeedRamp, playedAtSource, type Retimed } from '@shared/speed'
import { captionInWindow } from './captions'
import {
  audioTileEnd,
  audioTimelineAt,
  splitAudioClip,
  splitCaptionSegment,
  splitStaticLayer,
  splitVideoLayer,
  splitWorkoutLayer,
  trimAudioEdge,
  trimCaptionEdge,
  trimLayerEdge,
  withAudioHolds,
  type Trimmed,
  type TrimEdge
} from './timeline'

/** Cut tolerance — mirrors the guards in the `split*` helpers so `splittableAt`
 *  can't claim a cut they refuse to make (a test pins that they agree). */
const EPS = 1e-3

/** Stable identity of a tile across the three arrays (ids are only unique
 *  within their own array). */
export const refKey = (ref: TimelineItemRef): string => `${ref.kind}:${ref.id}`

export const sameRef = (a: TimelineItemRef, b: TimelineItemRef): boolean => a.kind === b.kind && a.id === b.id

/** A lookup set for "is this tile in that list of refs". */
export const refKeys = (refs: TimelineItemRef[]): Set<string> => new Set(refs.map(refKey))

/** Resolves an asset's source duration in seconds (0 = unknown). Audio clips
 *  with no explicit out-point end at the source end, which only the library
 *  knows — callers pass a lookup over it. */
export type SourceDuration = (mediaId: string) => number

/** The timeline's visual bands, in render order. */
export type TileLane = 'clips' | 'layout' | 'text' | 'image' | 'graphics' | 'workout' | 'caption' | 'audio' | 'fx'

/**
 * Which band a layer is drawn in. The ONE definition — `timelineTiles` fills
 * `Tile.lane` from it and `Timeline.tsx` groups its lane rows with it, so a new
 * content kind lands in the same band for rendering and for every tile
 * operation (`snapToPreviousDelta`'s notion of "the previous clip" included).
 * A compound clip is clip-like, so it rides with video.
 */
export function layerLane(l: Layer): TileLane {
  switch (l.content.kind) {
    case 'layout':
      return 'layout'
    case 'text':
      return 'text'
    case 'image':
      return 'image'
    case 'graphics':
      return 'graphics'
    case 'workout':
      return 'workout'
    default:
      return 'clips'
  }
}

/** Which band an audio clip is drawn in: a generated effect track is an ADDITION
 *  over source audio, so it gets its own band rather than hiding in Audio. */
export function audioLane(a: AudioClip): TileLane {
  return a.fx ? 'fx' : 'audio'
}

/**
 * One timeline tile, flattened out of whichever array it lives in — the common
 * shape every group operation works against, so the three-array walk exists in
 * exactly one place.
 */
export interface Tile {
  ref: TimelineItemRef
  startSec: number
  /** Timeline end. `Infinity` for a whole-source audio clip whose source
   *  duration isn't known yet (matching `splitAudioClip`'s tolerance). */
  endSec: number
  /** Which timeline BAND the tile is drawn in — the same grouping the Timeline
   *  renders (compound clips ride with video; an fx track has its own band).
   *  Purely visual to the renderer, but it is what "the previous clip" means to
   *  an operation like `snapToPreviousDelta`. */
  lane: TileLane
  linkGroupId?: string
  /** Whether this tile may join a link group (layout layers may not). */
  linkable: boolean
  /**
   * Whether a cut strictly inside it yields two tiles. True for everything but a
   * layout (whose cells carry their own trims) — video layers via
   * `splitVideoLayer`, text/image via `splitStaticLayer`, captions via
   * `splitCaptionSegment`, audio via `splitAudioClip`. Coincides with `linkable`
   * today, but they answer different questions: keep them apart.
   */
  splittable: boolean
}

/** Every timeline tile in document order: layers (stack order), then captions,
 *  then audio clips. `srcDur` is only needed to bound audio tiles. */
export function timelineTiles(p: Composition, srcDur: SourceDuration = () => 0): Tile[] {
  const tiles: Tile[] = []
  for (const l of p.layers) {
    const k = l.content.kind
    tiles.push({
      ref: { kind: 'layer', id: l.id },
      startSec: l.startSec,
      endSec: l.endSec,
      lane: layerLane(l),
      linkGroupId: l.linkGroupId,
      linkable: k !== 'layout',
      splittable: k !== 'layout'
    })
  }
  for (const s of p.captions.segments) {
    tiles.push({
      ref: { kind: 'caption', id: s.id },
      startSec: s.startSec,
      endSec: s.endSec,
      lane: 'caption',
      linkGroupId: s.linkGroupId,
      linkable: true,
      splittable: true
    })
  }
  for (const a of p.audioClips) {
    tiles.push({
      ref: { kind: 'audio', id: a.id },
      startSec: a.startSec,
      endSec: audioTileEnd(a, srcDur(a.mediaId)),
      lane: audioLane(a),
      linkGroupId: a.linkGroupId,
      linkable: true,
      splittable: true
    })
  }
  return tiles
}

/** The tile a ref points at, or null if it no longer exists. */
export function tileOf(p: Composition, ref: TimelineItemRef, srcDur?: SourceDuration): Tile | null {
  return timelineTiles(p, srcDur).find((t) => sameRef(t.ref, ref)) ?? null
}

/**
 * Grow a selection to whole link groups, deduped and in document order: every
 * ref is replaced by all members of its group. Refs that no longer exist drop
 * out, and a group with only one surviving member contributes just that tile.
 */
export function expandSelection(p: Composition, refs: TimelineItemRef[]): TimelineItemRef[] {
  const tiles = timelineTiles(p)
  const wanted = new Set<string>()
  for (const ref of refs) {
    const self = tiles.find((t) => sameRef(t.ref, ref))
    if (!self) continue
    const gid = self.linkGroupId
    const members = gid ? tiles.filter((t) => t.linkGroupId === gid) : [self]
    for (const m of members.length > 1 ? members : [self]) wanted.add(refKey(m.ref))
  }
  return tiles.filter((t) => wanted.has(refKey(t.ref))).map((t) => t.ref)
}

/**
 * The tiles named by bare ids (what the assistant reads from `get_timeline` /
 * `get_text`), deduped and in document order, plus every id that names no
 * tile. An id is matched in all three arrays, like the kind-less ids it came from.
 */
export function refsForIds(p: Composition, ids: string[]): { refs: TimelineItemRef[]; unknown: string[] } {
  const tiles = timelineTiles(p)
  const wanted = new Set(ids)
  return {
    refs: tiles.filter((t) => wanted.has(t.ref.id)).map((t) => t.ref),
    unknown: [...wanted].filter((id) => !tiles.some((t) => t.ref.id === id))
  }
}

/** Every member of the group `ref` belongs to (including `ref`), in document
 *  order; just `[ref]` when it's unlinked, and `[]` if it no longer exists. */
export function expandGroup(p: Composition, ref: TimelineItemRef): TimelineItemRef[] {
  return expandSelection(p, [ref])
}

/** Whether this tile is in a link group with at least one other member. */
export function isLinked(p: Composition, ref: TimelineItemRef): boolean {
  return expandGroup(p, ref).length > 1
}

/** The linkable tiles among `refs`, deduped (drops layouts and stale refs). */
function linkTargets(p: Composition, refs: TimelineItemRef[]): Tile[] {
  const keys = refKeys(refs)
  return timelineTiles(p).filter((t) => t.linkable && keys.has(refKey(t.ref)))
}

/** Whether Link would change anything: at least two linkable tiles that aren't
 *  already exactly one group. */
export function canLinkItems(p: Composition, refs: TimelineItemRef[]): boolean {
  const targets = linkTargets(p, refs)
  if (targets.length < 2) return false
  const gids = new Set(targets.map((t) => t.linkGroupId))
  if (gids.size > 1) return true
  const gid = targets[0].linkGroupId
  if (!gid) return true
  // All in one group already — a no-op unless the group has outside members
  // (which linking would pull in).
  return timelineTiles(p).filter((t) => t.linkGroupId === gid).length !== targets.length
}

/** Whether any of `refs` is actually linked (so Unlink has something to do). */
export function canUnlinkItems(p: Composition, refs: TimelineItemRef[]): boolean {
  return refs.some((r) => isLinked(p, r))
}

/**
 * What the Ctrl/Cmd+L toggle does with `refs`: `'link'` whenever Link would
 * change anything (several unlinked tiles, or a group plus tiles outside it),
 * else `'unlink'` when the selection is linked (exactly one group, or groups
 * Link can't merge further), else `null` (nothing to do). Built on
 * `canLinkItems` / `canUnlinkItems`, so the key can't disagree with the
 * toolbar's enabled buttons.
 */
export function linkToggleAction(p: Composition, refs: TimelineItemRef[]): 'link' | 'unlink' | null {
  if (canLinkItems(p, refs)) return 'link'
  if (canUnlinkItems(p, refs)) return 'unlink'
  return null
}

/**
 * Rewrite every tile's `linkGroupId` through `next(ref, current)` — return
 * `undefined` to unlink. Returns `p` unchanged when no id moved, so callers
 * no-op for free (and can't push an empty undo step).
 */
function setGroupIds(
  p: Composition,
  next: (ref: TimelineItemRef, current: string | undefined) => string | undefined
): Composition {
  let changed = false
  const apply = <T extends { id: string; linkGroupId?: string }>(item: T, kind: TimelineItemKind): T => {
    const gid = next({ kind, id: item.id }, item.linkGroupId)
    if (gid === item.linkGroupId) return item
    changed = true
    const copy = { ...item }
    if (gid === undefined) delete copy.linkGroupId
    else copy.linkGroupId = gid
    return copy
  }
  const layers = p.layers.map((l) => apply(l, 'layer'))
  const segments = p.captions.segments.map((s) => apply(s, 'caption'))
  const audioClips = p.audioClips.map((a) => apply(a, 'audio'))
  if (!changed) return p
  return { ...p, layers, captions: { ...p.captions, segments }, audioClips }
}

/** Clear `linkGroupId` wherever a group has fewer than two surviving members. */
export function pruneLinkGroups(p: Composition): Composition {
  const counts = new Map<string, number>()
  for (const t of timelineTiles(p)) {
    if (t.linkGroupId) counts.set(t.linkGroupId, (counts.get(t.linkGroupId) ?? 0) + 1)
  }
  return setGroupIds(p, (_ref, gid) => (gid && (counts.get(gid) ?? 0) > 1 ? gid : undefined))
}

/**
 * Put every linkable tile in `refs` into ONE new group. Groups the targets were
 * already in are absorbed whole, so linking a tile that already has partners
 * brings them along instead of tearing them apart. No-ops (returns `p`) when
 * fewer than two linkable tiles remain — layout layers are never linked.
 */
export function linkItems(p: Composition, refs: TimelineItemRef[], makeId: () => string): Composition {
  // `canLinkItems` is the single authority for "would this change anything", so
  // the disabled Link button and this action can't drift apart (and re-linking
  // one existing group doesn't churn its id into a pointless undo step).
  if (!canLinkItems(p, refs)) return p
  const targets = linkTargets(p, refs)
  const keys = refKeys(targets.map((t) => t.ref))
  const absorbed = new Set(targets.map((t) => t.linkGroupId).filter((g): g is string => !!g))
  const gid = makeId()
  return setGroupIds(p, (ref, current) => (keys.has(refKey(ref)) || (current && absorbed.has(current)) ? gid : current))
}

/** Unlink every group represented in `refs` — all of their members, not just
 *  the tiles passed in (a group is only ever broken as a whole). */
export function unlinkItems(p: Composition, refs: TimelineItemRef[]): Composition {
  const keys = refKeys(refs)
  const dropped = new Set(
    timelineTiles(p)
      .filter((t) => keys.has(refKey(t.ref)))
      .map((t) => t.linkGroupId)
      .filter((g): g is string => !!g)
  )
  if (dropped.size === 0) return p
  return setGroupIds(p, (_ref, current) => (current && dropped.has(current) ? undefined : current))
}

/**
 * Shift every tile in `refs` by `delta` seconds, preserving each one's duration
 * and every offset between them. A single clamp applies to the whole set — the
 * earliest tile stops at 0 and the rest keep their relative placement, so a
 * group can't be squashed by dragging it into the start of the timeline.
 * A caption's word timings are absolute, so they move with it
 * (`captionInWindow`): left behind, the next split puts every word on one side.
 */
export function moveItemsBy(p: Composition, refs: TimelineItemRef[], delta: number): Composition {
  const keys = refKeys(refs)
  const moving = timelineTiles(p).filter((t) => keys.has(refKey(t.ref)))
  if (moving.length === 0) return p
  const d = Math.max(delta, -Math.min(...moving.map((t) => t.startSec)))
  if (d === 0) return p
  return {
    ...p,
    layers: p.layers.map((l) =>
      keys.has(refKey({ kind: 'layer', id: l.id })) ? { ...l, startSec: l.startSec + d, endSec: l.endSec + d } : l
    ),
    captions: {
      ...p.captions,
      segments: p.captions.segments.map((s) =>
        keys.has(refKey({ kind: 'caption', id: s.id })) ? captionInWindow(s, s.startSec + d, s.endSec + d) : s
      )
    },
    audioClips: p.audioClips.map((a) =>
      keys.has(refKey({ kind: 'audio', id: a.id })) ? { ...a, startSec: a.startSec + d } : a
    )
  }
}

/**
 * How far `refs` must move to butt up against whatever precedes them — the
 * delta to hand `moveItemsBy`. `null` when there is nothing to do (already
 * flush, or the refs don't resolve).
 *
 * The set moves as one, so ONE tile decides: the earliest-starting member is the
 * anchor, and its LANE is the lane searched. A candidate is any tile outside the
 * set, in that lane, starting before the anchor; the target is the latest end
 * among them — the nearest preceding neighbour. With no candidate the anchor
 * snaps to 0.
 *
 * The delta is deliberately signed. A gap closes leftwards, but an OVERLAP
 * closes rightwards: a tile that starts before the anchor and ends after it is
 * still "the previous clip", and butting against it means moving out of it.
 * (Picking only candidates that end before the anchor would skip an overlapping
 * neighbour and snap to some earlier one instead — further from what the user
 * pointed at, not closer.)
 *
 * Open-ended audio tiles (unknown source duration → `Infinity`) can't be snapped
 * to and are skipped as candidates.
 *
 * Lives here rather than in `lib/timeline.ts` (where the backlog first put it)
 * because it is a whole-SET operation over the flattened tile model, next to the
 * `moveItemsBy` it feeds — timeline.ts owns single-item source-time math and is
 * imported by this module, so the dependency only runs one way.
 */
export function snapToPreviousDelta(p: Composition, refs: TimelineItemRef[], srcDur?: SourceDuration): number | null {
  const keys = refKeys(refs)
  const tiles = timelineTiles(p, srcDur)
  const moving = tiles.filter((t) => keys.has(refKey(t.ref)))
  if (moving.length === 0) return null
  const anchor = moving.reduce((a, b) => (b.startSec < a.startSec ? b : a))

  let target = 0
  for (const t of tiles) {
    if (keys.has(refKey(t.ref))) continue
    if (t.lane !== anchor.lane) continue
    if (t.startSec >= anchor.startSec - EPS) continue
    if (!Number.isFinite(t.endSec)) continue
    target = Math.max(target, t.endSec)
  }

  const delta = target - anchor.startSec
  return Math.abs(delta) < EPS ? null : delta
}

/**
 * Trim the same `edge` of every tile in `refs` by the same TIMELINE delta — the
 * trim counterpart of `moveItemsBy`. Each member converts that delta through its
 * own mapping (a video walks its speed profile and freeze holds, an audio clip
 * moves its in/out point), so members of different lengths and speeds stay in
 * step: a 3s trim off the right edge takes 3s off every member.
 *
 * The delta is clamped to what the most constrained member can give, measured by
 * trimming each once and reading back how far its edge actually moved. Letting
 * each member clamp itself would silently desync the group the moment one ran out
 * of source — the same reason `moveItemsBy` clamps the SET at 0.
 */
export function trimItemsBy(
  p: Composition,
  refs: TimelineItemRef[],
  edge: TrimEdge,
  delta: number,
  srcDur: SourceDuration = () => 0
): Composition {
  const keys = refKeys(refs)
  if (keys.size === 0 || delta === 0) return p
  const has = (kind: TimelineItemKind, id: string): boolean => keys.has(refKey({ kind, id }))
  const layerSrc = (l: Layer): number =>
    l.content.kind === 'video' || l.content.kind === 'workout' ? srcDur(l.content.mediaId) : 0
  const trimLayer = (l: Layer, d: number): Trimmed<Layer> => trimLayerEdge(l, edge, d, layerSrc(l))
  const trimAudio = (a: AudioClip, d: number): Trimmed<AudioClip> => trimAudioEdge(a, edge, d, srcDur(a.mediaId))

  // Pass 1 — the delta every member can absorb (smallest magnitude wins; a
  // member that can't move at all pins the group at 0).
  let d = delta
  const narrow = (achieved: number): void => {
    if (Math.abs(achieved) < Math.abs(d)) d = achieved
  }
  for (const l of p.layers) if (has('layer', l.id)) narrow(trimLayer(l, delta).achieved)
  for (const s of p.captions.segments) {
    if (has('caption', s.id)) narrow(trimCaptionEdge(s, edge, delta).achieved)
  }
  for (const a of p.audioClips) if (has('audio', a.id)) narrow(trimAudio(a, delta).achieved)
  if (d === 0) return p

  // Pass 2 — apply it. Every member reaches exactly `d` (each trim is monotone
  // in the delta, and `d` is within every member's capacity by construction).
  return {
    ...p,
    layers: p.layers.map((l) => (has('layer', l.id) ? trimLayer(l, d).tile : l)),
    captions: {
      ...p.captions,
      segments: p.captions.segments.map((s) => (has('caption', s.id) ? trimCaptionEdge(s, edge, d).tile : s))
    },
    audioClips: p.audioClips.map((a) => (has('audio', a.id) ? trimAudio(a, d).tile : a))
  }
}

/**
 * The index of the freeze `pick` names on video layer `layerId`, or -1 when the
 * pick is stale: the layer or that freeze (index AND `atSec`) is gone, or the
 * clip is now linked — a freeze on a linked tile is locked, like the Inspector's
 * freeze controls, since re-timing one member would desync the group.
 */
export function pickedFreezeIndex(p: Composition, layerId: string, pick: { index: number; atSec: number }): number {
  const c = p.layers.find((l) => l.id === layerId)?.content
  if (c?.kind !== 'video' || c.freezes?.[pick.index]?.atSec !== pick.atSec) return -1
  return isLinked(p, { kind: 'layer', id: layerId }) ? -1 : pick.index
}

/** Whether a cut at `atSec` falls strictly inside this tile and the tile
 *  supports splitting at all. */
export function splittableAt(p: Composition, ref: TimelineItemRef, atSec: number, srcDur?: SourceDuration): boolean {
  const t = tileOf(p, ref, srcDur)
  return !!t && t.splittable && atSec > t.startSec + EPS && atSec < t.endSec - EPS
}

/** Whether a split at `atSec` would cut at least one of `refs`. */
export function canSplitItems(
  p: Composition,
  refs: TimelineItemRef[],
  atSec: number,
  srcDur?: SourceDuration
): boolean {
  return refs.some((r) => splittableAt(p, r, atSec, srcDur))
}

/** Replace an item's link group (undefined = unlinked), sharing nothing when
 *  the id is already what we want. */
function withGroup<T extends { linkGroupId?: string }>(item: T, gid: string | undefined): T {
  if (gid === item.linkGroupId) return item
  const copy = { ...item }
  if (gid === undefined) delete copy.linkGroupId
  else copy.linkGroupId = gid
  return copy
}

/**
 * Split every tile in `refs` that the playhead at `atSec` crosses — one edit,
 * one undo step. Tiles the playhead misses (offset in time, or shorter) are
 * left whole, and tiles with no split op (text/image layers, captions) are
 * never cut.
 *
 * The two sides are then separate groups: left halves keep the original group,
 * right halves — plus any member sitting entirely after the cut — move to a new
 * one, so each side can be dragged independently afterwards. Returns `p`
 * unchanged when nothing was actually cut.
 */
export function splitItemsAt(
  p: Composition,
  refs: TimelineItemRef[],
  atSec: number,
  srcDur: SourceDuration,
  makeId: () => string
): Composition {
  const keys = refKeys(refs)
  if (keys.size === 0) return p
  let changed = false
  // One new group id per original group, minted lazily so an unlinked tile
  // stays unlinked.
  const rightGroups = new Map<string, string>()
  const rightGroup = (gid: string | undefined): string | undefined => {
    if (!gid) return undefined
    const existing = rightGroups.get(gid)
    if (existing) return existing
    const next = makeId()
    rightGroups.set(gid, next)
    return next
  }
  /** A member the cut didn't touch belongs with the right-hand halves when it
   *  lives after the playhead, and stays put when it lives before it. */
  const uncut = <T extends { startSec: number; linkGroupId?: string }>(item: T): T =>
    item.startSec >= atSec - EPS ? withGroup(item, rightGroup(item.linkGroupId)) : item

  const layers: Layer[] = []
  for (const l of p.layers) {
    if (!keys.has(refKey({ kind: 'layer', id: l.id }))) {
      layers.push(l)
      continue
    }
    // Video carries a source trim through the cut; text/image are the same
    // content over two windows (with window-anchored motion/animation split).
    const k = l.content.kind
    const res =
      k === 'video'
        ? splitVideoLayer(l, atSec, makeId)
        : k === 'workout'
          ? splitWorkoutLayer(l, atSec, makeId)
          : splitStaticLayer(l, atSec, makeId)
    if (!res) {
      layers.push(uncut(l))
      continue
    }
    changed = true
    layers.push(res[0], withGroup(res[1], rightGroup(l.linkGroupId)))
  }

  const segments: CaptionSegment[] = []
  for (const s of p.captions.segments) {
    if (!keys.has(refKey({ kind: 'caption', id: s.id }))) {
      segments.push(s)
      continue
    }
    const res = splitCaptionSegment(s, atSec, makeId)
    if (!res) {
      segments.push(uncut(s))
      continue
    }
    changed = true
    segments.push(res[0], withGroup(res[1], rightGroup(s.linkGroupId)))
  }

  const audioClips: AudioClip[] = []
  for (const a of p.audioClips) {
    if (!keys.has(refKey({ kind: 'audio', id: a.id }))) {
      audioClips.push(a)
      continue
    }
    const res = splitAudioClip(a, atSec, srcDur(a.mediaId), makeId)
    if (!res) {
      audioClips.push(uncut(a))
      continue
    }
    changed = true
    audioClips.push(res[0], withGroup(res[1], rightGroup(a.linkGroupId)))
  }

  // No cut, no edit — the re-grouping above only means anything around a cut.
  if (!changed) return p
  return pruneLinkGroups({ ...p, layers, captions: { ...p.captions, segments }, audioClips })
}

/**
 * "Split on silence" for an audio clip in a link group: the clip is cut at the
 * start and end of every speech range (`ranges`, SOURCE seconds of the clip,
 * from `speechSegments`), and every partner the same TIMELINE second crosses is
 * cut there too, through the same per-kind splitters as the playhead ✂ Split
 * (`splitItemsAt`), so freezes/speed on a video member map correctly. Each cut
 * starts a new group for what lies after it, so the slices stay linked
 * pairwise: speech slice N of the audio ↔ the partners' slice N.
 *
 * Then, as for an unlinked clip, the audio's SILENT slices are dropped (they
 * were silent; nothing audible changes). The partners keep theirs: dropping a
 * video's slice would leave a black gap. Left without a partner, such a slice
 * is simply unlinked. One transform, so one undo step. Returns `p` unchanged
 * when nothing was cut.
 */
export function splitGroupOnSilence(
  p: Composition,
  audioId: string,
  ranges: { start: number; end: number }[],
  srcDur: SourceDuration,
  makeId: () => string
): Composition {
  const clip = p.audioClips.find((a) => a.id === audioId)
  if (!clip || ranges.length === 0) return p
  const end = audioTimelineAt(clip, sourceOut(clip, srcDur))
  const cuts = [...new Set(ranges.flatMap((r) => [r.start, r.end]).map((s) => audioTimelineAt(clip, s)))]
    .filter((t) => t > clip.startSec + EPS && t < end - EPS)
    .sort((a, b) => a - b)

  let c = p
  // The audio slice still ahead of the cuts; each cut's tiles are its group.
  let tail = audioId
  const pieces = [audioId]
  for (const t of cuts) {
    const before = new Set(c.audioClips.map((a) => a.id))
    c = splitItemsAt(c, expandGroup(c, { kind: 'audio', id: tail }), t, srcDur, makeId)
    const right = c.audioClips.find((a) => !before.has(a.id))
    if (!right) continue
    tail = right.id
    pieces.push(right.id)
  }

  const speaks = (a: AudioClip): boolean => {
    const mid = (a.inSec + sourceOut(a, srcDur)) / 2
    return ranges.some((r) => mid > r.start && mid < r.end)
  }
  const silent = c.audioClips.filter((a) => pieces.includes(a.id) && !speaks(a))
  return removeItems(
    c,
    silent.map((a) => ({ kind: 'audio' as const, id: a.id }))
  )
}

/** An audio clip's source out-point, by `splitAudioClip`'s rule: its explicit
 *  `outSec`, else (0 = "to the end") the file's length — unclamped, so an
 *  unknown duration (0) can't collapse a clip that has an explicit out. */
function sourceOut(a: AudioClip, srcDur: SourceDuration): number {
  return a.outSec > 0 ? a.outSec : srcDur(a.mediaId)
}

/** Delete every tile in `refs`, pruning any group left with a single member. */
export function removeItems(p: Composition, refs: TimelineItemRef[]): Composition {
  const keys = refKeys(refs)
  if (keys.size === 0) return p
  const layers = p.layers.filter((l) => !keys.has(refKey({ kind: 'layer', id: l.id })))
  const segments = p.captions.segments.filter((s) => !keys.has(refKey({ kind: 'caption', id: s.id })))
  const audioClips = p.audioClips.filter((a) => !keys.has(refKey({ kind: 'audio', id: a.id })))
  if (
    layers.length === p.layers.length &&
    segments.length === p.captions.segments.length &&
    audioClips.length === p.audioClips.length
  ) {
    return p
  }
  return pruneLinkGroups({ ...p, layers, captions: { ...p.captions, segments }, audioClips })
}

/**
 * The `M` key: toggle mute on every tile in `refs` that has sound of its own (an
 * audio clip, or a video layer's own audio); other tiles are ignored. A mixed
 * selection mutes everything first; only an all-muted one unmutes. Returns `p`
 * unchanged when nothing in `refs` can be muted.
 */
export function toggleMuteItems(p: Composition, refs: TimelineItemRef[]): Composition {
  const keys = refKeys(refs)
  const layerHit = (l: Layer): boolean => l.content.kind === 'video' && keys.has(refKey({ kind: 'layer', id: l.id }))
  const audioHit = (a: AudioClip): boolean => keys.has(refKey({ kind: 'audio', id: a.id }))
  const states = [
    ...p.layers.filter(layerHit).map((l) => l.content.kind === 'video' && l.content.mute),
    ...p.audioClips.filter(audioHit).map((a) => !!a.mute)
  ]
  if (states.length === 0) return p
  const mute = states.some((m) => !m)
  return {
    ...p,
    layers: p.layers.map((l) =>
      layerHit(l) && l.content.kind === 'video' ? { ...l, content: { ...l.content, mute } } : l
    ),
    audioClips: p.audioClips.map((a) => (audioHit(a) ? { ...a, mute } : a))
  }
}

// --- Re-timing a link group (speed, freeze holds) -----------------------------

/** Why a group can't be re-timed as one: a linked caption's word timings
 *  aren't re-timed yet (#58 follow-up), so a group holding one keeps the lock. */
export const RETIME_CAPTION_LOCK =
  'Not available while a caption is linked — linked captions are not re-timed yet (unlink the caption first)'
/** A constant speed can't apply to a member with a speed ramp (it overrides
 *  `speed`), and an audio clip has no ramp — the group would desync. */
export const RETIME_RAMP_LOCK =
  'Not available while a linked clip has a speed ramp — audio clips have no ramp (clear the ramp or unlink first)'

/**
 * One tile's timing in the SHARED source time of the media its group member
 * plays: a video layer's own source; an audio clip's own source; an effect
 * track's window shifted onto the clip it was rendered from (its file starts at
 * `fx.fromInSec` of that source). `win` is the tile's `Retimed` window there.
 */
interface RetimeMember {
  ref: TimelineItemRef
  mediaId: string
  offset: number
  startSec: number
  win: Retimed
}

function retimeMember(p: Composition, ref: TimelineItemRef, srcDur: SourceDuration): RetimeMember | null {
  if (ref.kind === 'layer') {
    const l = p.layers.find((x) => x.id === ref.id)
    if (l?.content.kind !== 'video') return null
    return { ref, mediaId: l.content.mediaId, offset: 0, startSec: l.startSec, win: l.content }
  }
  if (ref.kind !== 'audio') return null
  const a = p.audioClips.find((x) => x.id === ref.id)
  if (!a) return null
  const offset = a.fx ? a.fx.fromInSec : 0
  const out = a.outSec > 0 ? a.outSec : srcDur(a.mediaId) > 0 ? srcDur(a.mediaId) : Infinity
  const t = audioTiming(a, out)
  return {
    ref,
    mediaId: a.fx ? a.fx.fromMediaId : a.mediaId,
    offset,
    startSec: a.startSec,
    win: {
      ...t,
      inSec: t.inSec + offset,
      outSec: t.outSec + offset,
      freezes: t.freezes?.map((f) => ({ ...f, atSec: f.atSec + offset }))
    }
  }
}

/**
 * The members of `ref`'s link group that play the SAME source media as `ref`
 * (`ref` included, first): the clip, its extracted audio, an effect track made
 * from that audio. Re-timing one of them re-times them all; members on other
 * media (a music bed linked in, text) keep their place. Just `ref` when it is
 * unlinked; `[]` when it is not a video layer or an audio clip.
 */
function retimeMembers(p: Composition, ref: TimelineItemRef, srcDur: SourceDuration): RetimeMember[] {
  const self = retimeMember(p, ref, srcDur)
  if (!self) return []
  const others = expandGroup(p, ref)
    .filter((r) => !sameRef(r, ref))
    .map((r) => retimeMember(p, r, srcDur))
    .filter((m): m is RetimeMember => !!m && m.mediaId === self.mediaId)
  return [self, ...others]
}

/**
 * Why `ref` can't be re-timed (its speed with `what: 'speed'`, a freeze with
 * `'freeze'`) as a group, or null when it can. Only a LINKED tile is ever
 * locked — and then only while its group holds a caption, or (for speed) a
 * same-source member has a speed ramp. The Inspector shows the reason.
 */
export function retimeLock(p: Composition, ref: TimelineItemRef, what: 'speed' | 'freeze'): string | null {
  const group = expandGroup(p, ref)
  if (group.length < 2) return null
  if (group.some((r) => r.kind === 'caption')) return RETIME_CAPTION_LOCK
  if (what === 'speed' && retimeMembers(p, ref, () => 0).some((m) => m.ref.kind === 'layer' && hasSpeedRamp(m.win))) {
    return RETIME_RAMP_LOCK
  }
  return null
}

/** Shift one tile (a video layer or an audio clip) along the timeline. */
function shiftTile(p: Composition, ref: TimelineItemRef, d: number): Composition {
  if (d === 0) return p
  if (ref.kind === 'layer') {
    return {
      ...p,
      layers: p.layers.map((l) => (l.id === ref.id ? { ...l, startSec: l.startSec + d, endSec: l.endSec + d } : l))
    }
  }
  return { ...p, audioClips: p.audioClips.map((a) => (a.id === ref.id ? { ...a, startSec: a.startSec + d } : a)) }
}

/**
 * Set a constant `speed` on `ref` AND every same-source member of its link
 * group, as one edit. The group's start stays (its earliest same-source member
 * keeps its place) and every member is re-placed so the source it plays stays
 * in sync: each keeps its offset from the shared source→timeline mapping (0
 * for an in-sync pair), measured through the anchor's timing before and after.
 * Each end is recomputed from the new speed (a video's `endSec`; an audio
 * clip's end is derived). Holds are wall-clock, so they keep their length.
 * Returns `p` unchanged when the group is locked (`retimeLock`).
 */
export function setGroupSpeed(
  p: Composition,
  ref: TimelineItemRef,
  speed: number,
  srcDur: SourceDuration = () => 0
): Composition {
  if (retimeLock(p, ref, 'speed')) return p
  const members = retimeMembers(p, ref, srcDur)
  if (members.length === 0) return p
  const stored = speed === 1 ? undefined : speed
  const anchor = members.reduce((a, b) => (b.startSec < a.startSec ? b : a))
  const before = (s: number): number => anchor.startSec + playedAtSource(anchor.win, s)
  const after = (s: number): number => anchor.startSec + playedAtSource({ ...anchor.win, speed: stored }, s)
  const placed = new Map(
    members.map((m) => [refKey(m.ref), Math.max(0, after(m.win.inSec) + m.startSec - before(m.win.inSec))])
  )
  const at = (kind: TimelineItemKind, id: string): number | undefined => placed.get(refKey({ kind, id }))
  return {
    ...p,
    layers: p.layers.map((l) => {
      const start = at('layer', l.id)
      if (start === undefined || l.content.kind !== 'video') return l
      const content: VideoContent = { ...l.content, speed: stored }
      return { ...l, startSec: start, endSec: start + playedVideoDuration(content), content }
    }),
    audioClips: p.audioClips.map((a) => {
      const start = at('audio', a.id)
      if (start === undefined) return a
      const next: AudioClip = { ...a, startSec: start, speed: stored }
      if (stored === undefined) delete next.speed
      return next
    })
  }
}

/**
 * Add a freeze hold of `holdSec` at source second `atSec` of `ref` (clamped to
 * its window) — and the same hold at the same SOURCE moment on every
 * same-source member of its group, as one edit, so the picture and its sound
 * pause together (an audio clip's hold is silence). A member whose window
 * contains the moment gets the hold and grows by it; a member that starts after
 * it in the source moves later by it; one that ends before it is untouched.
 * Members on other media keep their place. Returns `p` unchanged when locked.
 */
export function addGroupFreeze(
  p: Composition,
  ref: TimelineItemRef,
  atSec: number,
  holdSec: number,
  srcDur: SourceDuration = () => 0
): Composition {
  if (!(holdSec > 0) || retimeLock(p, ref, 'freeze')) return p
  const members = retimeMembers(p, ref, srcDur)
  if (members.length === 0) return p
  const self = members[0]
  const s = Math.min(self.win.outSec, Math.max(self.win.inSec, atSec + self.offset))
  let next = p
  for (const m of members) {
    if (s < m.win.inSec) next = shiftTile(next, m.ref, holdSec)
    else if (s <= m.win.outSec) next = withHold(next, m.ref, { atSec: s - m.offset, holdSec })
  }
  return next
}

/**
 * Remove freeze `index` of `ref` — and the matching hold (same source moment)
 * from every same-source member of its group, as one edit. A member without
 * that hold that starts at or after the moment moves earlier by it (the pieces
 * an older project cut its extracted audio into around a freeze). Returns `p`
 * unchanged when locked or when there is no such freeze.
 */
export function removeGroupFreeze(
  p: Composition,
  ref: TimelineItemRef,
  index: number,
  srcDur: SourceDuration = () => 0
): Composition {
  if (retimeLock(p, ref, 'freeze')) return p
  const members = retimeMembers(p, ref, srcDur)
  const f = members.length ? ownFreezes(p, ref)?.[index] : undefined
  if (!f) return p
  const s = f.atSec + members[0].offset
  let next = p
  for (const m of members) {
    const i = m === members[0] ? index : matchingHold(ownFreezes(next, m.ref) ?? [], s - m.offset, f.holdSec)
    if (i >= 0) next = withoutHold(next, m.ref, i)
    else if (m.win.inSec >= s - HOLD_EPS) next = shiftTile(next, m.ref, -f.holdSec)
  }
  return next
}

/** Source-time tolerance for "the same moment" across members. */
const HOLD_EPS = 1e-6

function ownFreezes(p: Composition, ref: TimelineItemRef): FreezeHold[] | undefined {
  if (ref.kind === 'layer') {
    const c = p.layers.find((l) => l.id === ref.id)?.content
    return c?.kind === 'video' ? (c.freezes ?? []) : undefined
  }
  const a = p.audioClips.find((x) => x.id === ref.id)
  return a ? (a.freezes ?? []) : undefined
}

/** The index of the hold at source `atSec` (preferring one `holdSec` long), or -1. */
function matchingHold(freezes: FreezeHold[], atSec: number, holdSec: number): number {
  const at = freezes.map((f, i) => ({ f, i })).filter(({ f }) => Math.abs(f.atSec - atSec) < HOLD_EPS)
  return (at.find(({ f }) => Math.abs(f.holdSec - holdSec) < HOLD_EPS) ?? at[0])?.i ?? -1
}

function withHold(p: Composition, ref: TimelineItemRef, hold: FreezeHold): Composition {
  const sorted = (fs: FreezeHold[] | undefined): FreezeHold[] => [...(fs ?? []), hold].sort((a, b) => a.atSec - b.atSec)
  if (ref.kind === 'layer') {
    return {
      ...p,
      layers: p.layers.map((l) =>
        l.id === ref.id && l.content.kind === 'video'
          ? { ...l, endSec: l.endSec + hold.holdSec, content: { ...l.content, freezes: sorted(l.content.freezes) } }
          : l
      )
    }
  }
  return { ...p, audioClips: p.audioClips.map((a) => (a.id === ref.id ? { ...a, freezes: sorted(a.freezes) } : a)) }
}

function withoutHold(p: Composition, ref: TimelineItemRef, index: number): Composition {
  if (ref.kind === 'layer') {
    return {
      ...p,
      layers: p.layers.map((l) => {
        if (l.id !== ref.id || l.content.kind !== 'video') return l
        const freezes = l.content.freezes ?? []
        const f = freezes[index]
        if (!f) return l
        const kept = freezes.filter((_, i) => i !== index)
        return {
          ...l,
          endSec: Math.max(l.startSec + 0.2, l.endSec - f.holdSec),
          content: { ...l.content, freezes: kept.length ? kept : undefined }
        }
      })
    }
  }
  return {
    ...p,
    audioClips: p.audioClips.map((a) =>
      a.id === ref.id
        ? withAudioHolds(
            a,
            (a.freezes ?? []).filter((_, i) => i !== index)
          )
        : a
    )
  }
}
