# Timeline behaviors — regression checklist

`Timeline.tsx` (with its pieces in `components/timeline/`: view-state and
effect hooks in `hooks.ts`, tile press / move / trim in `useTileDrags.ts`, the
toolbar and the lane gutter) is the densest interaction surface in the app.
Pointer drag, edge auto-scroll and scroll math need a real DOM with layout +
rAF, which jsdom fakes badly, so its guarantees live in the e2e suite below. A
lane resize/collapse feature was once lost — silently dropped by an unrelated
timeline refactor because nothing failed; the 2026-10 split of the component was
done only after the manual list below was automated
(`e2e/timelineInteractions.spec.ts`).

**Rule:** before you refactor `Timeline.tsx`, skim this list; after, verify each
item still works. Anything with a test file is guarded automatically — keep it
green. Everything under _Manual_ you must smoke-test in `npm run dev`.

**The e2e suite (`npm run test:e2e`, Playwright driving the real Electron app)
is the migration target for the Manual list** — real pointer drags, keybinds,
and drop-zone state are all expressible there now (see `e2e/fixtures.ts` for
the arrange-via-stores / act-via-events pattern). When you automate a Manual
item, move it into the guarded table below.

## Guarded by tests (keep green)

| Behavior | Test |
| --- | --- |
| Overlapping blocks stack onto rows (`packRows`) | `lib/lanes.test.ts` |
| Lane vertical layout — height = `rows * rowH`, collapsed → thin strip, gaps, `totalH` (`layoutLanes`) | `lib/lanes.test.ts` |
| Lane-resize height math — delta spread across rows, clamped (`resizeRowH`) | `lib/lanes.test.ts` |
| Boundary snapping (`snap`) | `lib/lanes.test.ts` |
| Time-scale tick spacing/labels | `lib/timescale.test.ts` |
| Freeze-aware trim/split — holds survive edge trims, splits partition holds, window invariant (`trimVideoStart`/`trimVideoEnd`/`splitVideoLayer`) | `lib/timeline.test.ts` |
| Splitting a text/image layer (`splitStaticLayer`) — entrance goes left, exit goes right, `wordHighlight` stays on both — and a caption (`splitCaptionSegment`) — words partition, text rebuilt | `lib/timeline.test.ts` |
| Keyframes survive a split — right half re-based, interpolated transform pinned at the seam, full opacity stays absent (video + static layers) | `lib/timeline.test.ts` |
| Block move drag + right-edge trim drag on the real timeline (incl. frozen-clip regression) | `e2e/freezeTrim.spec.ts` |
| S-keybind split at the playhead | `e2e/freezeTrim.spec.ts` |
| Right-edge trim walks back through footage AND holds (`trimVideoEndBy`, lone tile and group): into a freeze it cuts everything past it, then shortens the hold, dropping a used-up hold (or one cut under 1 ms) and carrying on into earlier footage — continuous in the delta incl. exactly at a boundary, through the clip's speed; a link group trimmed into a freeze stays in step; a freeze overlay's edge sets one hold (`setFreezeHold`, ≥ 0.1 s, only the clip end moves); overlay placement (`freezeSpans`); a picked freeze resolves by index + `atSec`, stale or linked = none (`pickedFreezeIndex`) | `lib/timeline.test.ts`, `lib/links.test.ts`, `shared/layers.test.ts` |
| Freeze overlay on a clip tile: a blue box over each hold; dragging its right edge changes the hold (one undo step); dragging the clip's right edge into it cuts past it then shortens it; a freeze on the last frame keeps both handles reachable (the box's sits just inside the clip's); a click (on the box or, without moving, its edge) picks it and Delete / Backspace remove only that freeze; a linked clip's box is display-only (no handle, not pickable) | `e2e/freezeTrim.spec.ts` |
| Re-timing a link group (#58): a speed on a linked clip applies to its same-source audio and effect track (group start kept, a J-cut stays in sync, other media untouched, back to 1× removes the field); a freeze adds the same silent hold to its audio and removing it takes both away; older projects' audio pieces around a freeze move with it; a group with a caption stays locked, and speed too while a same-source video has a ramp | `lib/links.test.ts` |
| Speed picked in the Inspector on a LINKED clip resizes it and its audio together (both tiles double, the audio tile wears the ×N badge), one undo step | `e2e/audioRetime.spec.ts` |
| Re-timed audio clips: trim and split at 2× and with a hold (the edge walks back into the hold; a split inside a hold divides it), Extract audio as ONE clip with the footage's speed and holds; at 1× with no holds every helper equals the old straight offset | `lib/timeline.test.ts`, `shared/audioTiming.test.ts` |
| The audio follower on a re-timed clip: at several playhead times on a 2× clip it sits on the mapped source second (`playbackRate` 2, pitch kept); across a hold it waits on the held point with no gain | `e2e/audioRetime.spec.ts` |
| Link groups — expand/link/unlink/prune, shared-delta move (offsets + durations kept, clamp on the earliest tile), shared-delta TRIM (per-member mapping incl. a 2× clip, clamped to the most constrained member), playhead split incl. the uncut-member and re-grouping rules, group delete | `lib/links.test.ts` |
| Per-tile edge trims report the delta they `achieved` (source limits, minimum window, speed conversion) — what the group clamp is built on | `lib/timeline.test.ts` |
| Linked tiles on the real timeline — a clip with audio is **added linked**, edge drags trim the whole group (from either side), Ctrl-click multi-select → 🔗 Link, group drag keeps the offset, clamp at 0, S/✂ splits every crossed member (and only those, **incl. a text tile**), ⛓ Unlink restores independent move AND trim, click narrows a multi-selection, Del removes the group in one undo step | `e2e/link.spec.ts` |
| Right-click an audio tile → **Add to volume level ▸** (None / each level / New level…) assigns the clip (the whole selection's audio when it's part of one) and badges the tile; a RIGHT-button press only selects — dragging with it never moves the tile; splits (playhead and link-group) keep the level on both halves | `e2e/volumeLevels.spec.ts`, `lib/timeline.test.ts`, `lib/links.test.ts` |
| Volume line on a SELECTED audio tile: an unselected tile shows none and a press where it would be moves the clip; clicking the line adds a point ON it (one undo step); dragging a point down lowers it on the tile's scale and keeps its time (one undo step, Ctrl+Z / Ctrl+Y take it back / redo it whole); sideways it stops 10 ms short of its neighbour; double-click removes it; click + Delete removes only that point, never the clip; the Inspector's level field edits it and Clear flattens the line; the tile body below the line still moves the clip and the points ride along in source time | `e2e/volumeKeyframes.spec.ts`, `lib/volumeLine.test.ts`, `shared/audioEnvelope.test.ts` |
| Volume line through edits: a split pins a point at the cut on both halves (every timeline second plays at the unsplit gain; editing one half can't move the other's seam); an edge trim keeps points outside the window, so trimming back out restores them; a flat clip splits into two flat halves | `lib/timeline.test.ts`, `shared/audioEnvelope.test.ts` |
| Mark-keyframe diamonds on a SELECTED graphics tile (the selected mark's keyframes, at tSec × pxPerSec along the bottom): none for an unselected mark; click picks it (ring), moves the playhead there and highlights the diamond at it; drag retimes it as one undo step (Ctrl+Z restores), stopping 0.03 s short of a neighbour even in one big move, and a drag that ends where it began records no step; keyframes at tSec 0 and at the tile end are drawn clamped fully inside the tile, above the trim handles, and can be dragged/clicked without trimming; click + Delete removes only that keyframe (the mark stays; one Ctrl+Z restores), Escape drops the pick first; double-click removes it; a press away from the diamonds still moves the tile | `e2e/markKeyframes.spec.ts`, `lib/markKeyframes.test.ts` |
| T/Ctrl+Z/Ctrl+Shift+Z/Delete keybind flow | `e2e/keybinds.spec.ts` |
| Editing shortcuts (Delete, Ctrl+Z, T, S, N, M, Ctrl+L, New/Open) are ignored while a timeline drag is held; the drag records exactly one undo step | `e2e/keybinds.spec.ts` |
| An assistant edit that arrives mid-drag (or between press and first move) waits for the release, then lands as its own undo step | `e2e/assistant.spec.ts` |
| Snap-to-previous — the delta closes a gap (left) or an overlap (right), picks the NEAREST preceding tile in the SAME lane, ignores other lanes and the audio/fx split, snaps to 0 with nothing before it, moves a link group off its earliest member, and skips a tile whose end is unknown | `lib/links.test.ts` |
| ⇤ Snap / **N** on the real timeline — button + keybind agree, N is ignored while a field has focus, the button disables when already flush, one undo step, a linked pair keeps its offset | `e2e/snapToPrevious.spec.ts` |
| **M** toggles mute on the selection — a video layer's own audio and an audio clip together (a mixed selection mutes all first), the 🔇 badge follows, one undo step per press, ignored while a field has focus; tiles without sound are skipped | `e2e/keybinds.spec.ts`, `lib/links.test.ts` |
| **Ctrl/Cmd+L** toggles link on the selection — links it when 🔗 Link would change anything (unlinked tiles, or a group plus tiles outside it), otherwise unlinks its group (`linkToggleAction`, so the key and the toolbar buttons agree); the 🔗 badge and the Link / Unlink buttons follow, one undo step per press, ignored while a field has focus | `e2e/keybinds.spec.ts`, `lib/links.test.ts` |
| Edge auto-scroll speed is CONSTANT across the 40px band (no proximity ramp) | `lib/pointerDrag.test.ts` |
| No horizontal shrink runaway — dragging the rightmost tile leftwards never shrinks the scrollable width mid-drag (the clamp used to feed back into the drag and accelerate it), including a mid-drag REVERSAL (right then left without releasing, which a non-ratcheting pin misses); the pin is released afterwards | `e2e/edgeScrollShrink.spec.ts` |
| Numeric Inspector fields keep a draft while typing — clearable, below-minimum intermediates survive, in-range commits live, blur/Enter clamp, Escape abandons | `e2e/numberInput.spec.ts` |
| OS-file import overlay can't get stuck (depth counter; the Timeline drop-ring shares the hook) | `e2e/dropOverlay.spec.ts` |
| Video LEFT-edge trim (end kept, source in-point follows); caption and audio tiles move and trim from both edges (audio's source window follows) | `e2e/timelineInteractions.spec.ts` |
| Playhead: pressing the track scrubs there and follows the drag (playback stops); Space toggles playback | `e2e/timelineInteractions.spec.ts` |
| Zoom: Ctrl+wheel zooms, anchored at the cursor (the second under it stays under it) | `e2e/timelineInteractions.spec.ts` |
| Drop from Library: a clip dropped on the track lands as a layer at the drop point | `e2e/timelineInteractions.spec.ts` |
| Gutter sync: the lane-header gutter follows a vertical scroll of the track | `e2e/timelineInteractions.spec.ts` |
| Lane resize from the header bubble AND the bottom-edge handle, clips scaling with it; collapse/expand from the chevron and by double-clicking the bubble (blocks and handle hidden while collapsed); the Captions bubble selects the lane-wide caption style | `e2e/timelineInteractions.spec.ts` |
| Persistence: lane heights and zoom survive a reload | `e2e/timelineInteractions.spec.ts` |
| New tiles come from the header's Insert menu (Text / Caption / Graphics, at the playhead; the toolbar has no ＋ Text / ＋ Caption); the Graphics lane shows only once a graphics tile exists | `e2e/insertMenu.spec.ts`, `e2e/addCaption.spec.ts` |
| Drawing on a graphics tile: an armed tool draws one mark at the playhead (drag = size, click = default, angle = three clicks, connected line = a click per point then double-click or Enter, teardrop = drag from the point to the round end) then disarms; Escape mid-line drops it; a filled shape's border can go to 0; marks drag whole and by point handles, one undo step each (a mark with keyframes drags by writing a keyframe at the playhead; a crosshair pivot handle on the selected mark moves its rotation/size pivot, also one step); Escape disarms only; a mark on an unselected tile is grabbable from the stage; arming a tool from outside the tile brings the playhead in; Delete with a mark selected removes only that mark | `e2e/graphics.spec.ts` |
| A workout overlay from the library: ＋ End lays the whole recording into 8 s in a Workout lane (shown once a workout tile exists) with its speed on the tile; ＋ Playhead (or a drop) over a clip filmed during the workout syncs to it — the clip's window, real time, linked; widgets drag on the preview (one undo step); the right edge trims the ride window at the tile's speed; S splits into consecutive ride windows | `e2e/workoutOverlay.spec.ts`, `lib/timeline.test.ts`, `lib/links.test.ts` |
| The workout graph window (Inspector ▸ Graph…): lines toggle, Time / Distance axis, the wheel zooms to exactly 1 s, Fit; a press sets the cursor; S splits, Del deletes, handles trim, Ctrl+Z undoes — inside the window only, keys never reaching the editor; Save is one undo step, Cancel changes nothing; a linked range is locked | `e2e/workoutGraph.spec.ts`, `lib/workoutGraph.test.ts` |
| A graphics tile's left-edge trim (lone tile and group) and S-split keep every mark at its absolute moment (re-based `atSec`; one whose moment falls before the new start keeps it as a negative `atSec` — on screen from the start, mid-entrance if cut inside one — so trimming back out restores it; a split's right half gets fresh mark ids, and the left half's marks lose their exit — it would play at the cut). The tile's Motion keyframes still ride the start edge, like an image's | `e2e/graphics.spec.ts`, `lib/timeline.test.ts` |
| A moved caption takes its word timings with it (`moveItemsBy` → `captionInWindow`), so a caption split after a drag still divides between its words (#218) | `lib/links.test.ts`, `e2e/captionMoveSplit.spec.ts` |
| Ripple rules (`lib/ripple.ts`) — "from this point on" is every tile on every lane that STARTS at or after the point (all tile kinds; an open-ended audio tile by its start); a tile that spans the point stays, uncut; a link group moves whole only when its earliest member starts at or after the point (a straddling group stays whole, its later members included); script lines pinned at or after the point follow, on the root timeline only; `closeGap` undoes `openGap` and never moves past 0 (the set stops together); inside a nested composition only that composition ripples and its parent block grows | `lib/ripple.test.ts`, `state/projectStore.test.ts` |
| Where a seam is (`seamNear`, `laneAt`) — two tiles meeting in the lane under the pointer (less than a frame apart), or the timeline start in any lane; a lone tile edge, the end of the last tile and a seam in another lane are not seams | `lib/ripple.test.ts`, `lib/lanes.test.ts` |
| Insert between, new clip: a picture (video / image) dropped from the Library on a seam is inserted — the insert caret shows on the seam while the drag hovers, everything from the seam on moves later by the clip's length (a clip with sound: its group's span), a spanning music bed stays, the timeline start pushes everything; inside a nested composition too. A drop away from a seam (or on another lane's seam) lands on top as before, and so does a dropped SOUND (the Library gives its drag no insert type). One undo step | `e2e/insertBetween.spec.ts`, `state/projectStore.test.ts` |
| **Shift-click** on the Library's ＋ Playhead / ♪ Playhead, and on the shared library's Insert (sound / graphic / video), inserts at the playhead the same way; a plain click places on top | `e2e/insertBetween.spec.ts`, `e2e/sharedLibrary.spec.ts` |
| Insert between, existing tile: **Shift-drag** shows the caret on the seam under the pointer; released there, the dragged set (its link group) is lifted out, the hole it left closes and it lands at the seam, with the script lines pinned on it — one undo step. A Shift-drag released away from a seam, and a plain drag onto one, are the ordinary move (`moveToSeam`) | `e2e/shiftDragInsert.spec.ts`, `lib/ripple.test.ts` |
| The assistant's `place_sequence` `mode: "insert"` makes the same room at `atSec` (required), one undo step | `e2e/assistant.spec.ts`, `lib/sequence.test.ts`, `mcp/tools.test.ts` |
| Transition maths (#64) — the ramp per kind (fade / dissolve in, fade out, a dissolve out holds, a dip out over the first half and in over the second), keyframed opacity × ramps, the export's points equal the keyframe points without a transition and track the product within 1/30 s sampling with one (also where a tile's own in and out ramps overlap after a trim), pairs found from where the tiles sit (same kind and length, overlapping by it), ONE dip card under the lower tile of a pair covering both clips' boxes (`coverIds`), a lone dip side's card under and behind its own tile only, none for a hidden tile; a clip too short for its transitions (`transitionOverrunSec` > 0 exactly when the ramps never reach full); the card's export chain runs the clip's own placement steps (rotation, keyframe scale, position) over a half-open window | `shared/transitions.test.ts`, `main/services/exportTransitions.test.ts` |
| Transitions through edits — a split keeps the transition IN on the left half and OUT on the right (video and image); a trim leaves a tile's transitions as they are | `lib/timeline.test.ts`, `shared/transitions.test.ts` |
| Add transition rules — two video / image clips that meet (or already overlap by no more than the longest they can take), not linked to each other; the incoming clip, its link group and everything after it (every lane, ripple rules, pinned script lines) slide left by the length, it goes above the outgoing clip, both sides stored, the sound that meets at the cut crossfades (the outgoing clip's own sound ending at its end fades out, the incoming clip's own sound starting at its start fades in, by the length; a linked effect, music or an earlier piece is left alone); a pair resizes together (the incoming clip, its group and the tiles after the CUT slide again — a tile starting inside the overlap stays, however often it is resized — and an untouched fade follows); a side a trim left longer than its usual maximum is kept and edits shorten it from where it is; a fade breaks a pair; removal takes both sides and leaves the overlap and fades; a fade at a clip's end held to half the clip, removed with 0; 0.5 s default, 0.1–2 s, never more than half the shorter clip; each one undo step | `lib/transitions.test.ts`, `state/projectStore.test.ts` |
| Transitions on the real timeline — Ctrl-select two clips that meet, right-click ▸ **Add transition ▸ Cross dissolve**: the second tile overlaps the first by the length, later tiles moved left, a wedge on each edge, Ctrl+Z undoes it whole; the row is greyed with the reason for one clip; the trim handle wins at the edge under a wedge (dissolve and fade: the window changes, the transition stays), pressing the wedge body moves the tile, dragging the GRIP on the wedge's inner tip changes the length (a pair's LEFT lengthens it, a fade in's right), one undo step each; a right-press on a grip or corner handle keeps the selection (Add transition works on a Ctrl-selected pair) and never drags, Ctrl-click on one toggles the tile; a fade from the Inspector's Fade out field and from dragging a tile's top-left corner (one undo step), the preview box fading with it; a dip's card in the preview while neither clip shows, its boxes exactly the two clips' boxes (PiP, rotated); a clip trimmed shorter than its fades keeps them, the Inspector warns and its fields take the over-long length | `e2e/transitions.spec.ts` |
| Transitions in the export — a dissolve's middle frame holds both clips, a dip to black / white turns the midpoint the card's colour over a green backdrop (so the card, not the black canvas, does it), the sound through the crossfade never drops more than 6 dB nor rises 1 dB over the clips alone (about −3 dB mid-way: a missing crossfade reads +3.7 dB); a letterboxed and a picture-in-picture dip leave every pixel outside the clips' boxes as it was | `e2e/transitionExport.spec.ts` |
| The assistant's `set_transition` joins a clip to its neighbour (one call, one undo step), `get_timeline` reports both sides with the joined clip's id; no neighbour is refused, changing nothing | `e2e/assistant.spec.ts`, `lib/transitions.test.ts`, `mcp/tools.test.ts`, `shared/assistant/timelineSummary.test.ts` |

If you change any of the above, the math change should show up as a test diff —
if it doesn't, the logic probably drifted back inline into the component (where
it can be deleted silently). Push it back into `lib/`.

## Insert between — what moves (#215)

Placing never used to move anything else. An INSERT does: it opens room at a
point and everything "from that point on" moves later (`lib/ripple.ts`, the
rules in the table above). Three ways in: drop a picture from the Library on a
**seam**, **Shift-click** an add button (the playhead is the point), or
**Shift-drag** a tile onto a seam. The assistant has `place_sequence`
`mode: "insert"`.

What follows from the rules, so it is not a surprise later:

- **Every lane moves**, including ones off screen. The caret spans all lanes to
  say so.
- **A link group that straddles the point stays behind whole**: a clip whose
  linked sound starts before the point does not move, even though the clip
  itself starts after it (pinned in `lib/ripple.test.ts`).
- **Shift-drag closes the hole from the dragged set's START**: every tile that
  started at or after it moves earlier by the set's span, so an UNLINKED tile on
  another lane that started inside the span (a caption over the clip) moves
  earlier too and does not follow the clip. Link what should travel together.
- **A seam needs two tiles that meet** (or the timeline start). A tile edge with
  a gap beside it is not one; a drop there lands on top, as it always did.
- **Shift-click inserts at the playhead as it is**: a tile the playhead is
  inside spans the point and stays.
- Not built yet, on the same primitives: ripple delete (#115), ripple trim
  (#116), close gaps (#121).

## Transitions — what moves (#64)

A transition between two clips is a pair of edges: the outgoing clip's
`transitionOut` and the incoming clip's `transitionIn`, over the window where the
two tiles overlap. Applying one (right-click ▸ Add transition, the Inspector, or
the assistant's `set_transition`) MAKES that overlap, and that is what moves:

- **The incoming clip slides in, and so does everything after it.** Its link
  group and every tile on every lane that starts at or after its start move
  left by the length (`shiftFrom`, the ripple rules above), so the reel gets that
  much shorter. A music bed that spans the point stays where it is.
- **Clips that already overlap** (a transition removed earlier) take that overlap
  as the length instead; nothing slides.
- **The incoming clip goes above the outgoing one** in the stack: a dissolve is it
  fading in OVER the other.
- **The sound that meets at the cut crossfades** over the same window (fade
  fields on the audio clips, editable afterwards): in the outgoing clip's link
  group, its OWN sound (same source) that ends where the clip ends fades out; in
  the incoming clip's group, its own sound that starts where the clip starts
  fades in (times through `shared/audioTiming.ts`, so speed and holds count). A
  linked sound effect or music bed, or an earlier piece of the clip's sound, is
  left alone. Linear fades dip about 3 dB in the middle between two different
  shots (FFMPEG-NOTES "Transitions"). A clip whose sound is its OWN (not
  extracted to a linked audio clip) gets no crossfade.
- **Changing the length slides the incoming clip again** by the change, with its
  link group and the tiles that start at or after the CUT — the outgoing clip's
  end, which is where the incoming clip started before the overlap. No resize
  moves the outgoing clip, so the cut is the same point however often the pair
  is resized. A tile that starts INSIDE the overlap (an unlinked caption over
  the outgoing clip's last words) stays with the outgoing clip. The flip side:
  an unlinked tile that started less than the length after the cut was carried
  into the overlap when the transition was made (or grown), and from then on it
  counts as inside the overlap and stays when the length changes — link it to
  the incoming clip to keep it with that clip. A fade the user changed is left
  alone.
- **Removing leaves the overlap** (and the fades): nothing slides back.
- **Trims, moves, deletes, speed changes and freezes do not touch transitions.**
  Anything that moves the outgoing clip's END or the incoming clip's START
  breaks the pair: a trim under the transition, moving one clip of a pair on
  its own, deleting one, and also a speed change or a freeze (hold) on the
  outgoing clip, which lengthens or shortens it at its end. Each side then
  plays alone — a dissolve in is a fade in, a dissolve out a cut, a dip side a
  fade to or from its colour (`layerOpacityAt`, `transitionPlates`). Re-apply,
  or remove it, from the Inspector.
- **A clip shorter than its transitions keeps them** (owner decision 6): a trim,
  speed change or freeze can leave it too short for its ramps to reach full
  strength (`transitionOverrunSec`); nothing is clamped, and the Inspector warns
  that the clip never reaches full opacity. Its length fields hold the
  over-long length as a valid value, and an edit shortens it from there
  (`maxSideSec` is never below the current length).
- **Splits** keep the transition in on the left half and the transition out on
  the right. Known limitation — a cut INSIDE a ramp's window makes the picture
  jump at the cut: inside a fade (or dip) OUT, the left half loses its out ramp
  (it plays at full strength up to the cut) and the right half starts mid-ramp,
  already partly faded; inside a fade IN, the left half ends mid-ramp and the
  right half has no in ramp, so it shows at full strength from the cut.
- **A dip's colour card sits only behind the clips** (owner decision 5): one
  card for the pair, under the lower of the two tiles, covering the union of
  the two clips' boxes — their position, scale, stretch, crop, rotation and
  position keyframes, exactly as each clip is drawn — over the window
  [start, end) (a lone dip side: behind its own box). So a picture-in-picture
  dip leaves the main video underneath, and a letterboxed clip's bars keep what
  is under them.
- **Only video and image tiles** take transitions; text keeps its own entrance
  and exit animations; layouts, compound clips, graphics and workouts have none.
- **A clip that does not fill the frame, or has a removed background**, fades
  over whatever is underneath it — correct, but not a blend of two full pictures.

**On the tile.** A transition shows as a WEDGE over its window on the tile's
edge. The wedge is only a picture: pressing it moves the tile like any other
part of the tile. Its length changes by dragging the GRIP on the wedge's inner
tip (the end farthest from the tile edge; resize cursor, tooltip): a pair's
grip grows the transition to the LEFT (the incoming clip slides in with the
pointer), a fade's grip follows the pointer away from its edge. The outermost
6 px of each edge always belong to the trim handle, above the wedge and its
grip (a very short wedge's grip sits just inside that band). A side without a
transition has a small corner handle at the top that drags a fade out of the
edge. A right-press on a grip or corner handle only selects, like on the tile
(keeping a selection the tile is already in), and Ctrl/Cmd-click toggles the
tile in the selection. Each drag is one undo step.

## Manual — smoke-test in `npm run dev`

- **Transition wedges on overlapping rows:** after Add transition the two tiles
  stack on two rows of the Clips lane; check the wedges and their grips read
  clearly there and that a tile's top-corner fade handle appears on hover.
  (That the trim handle, the wedge body and the grip each do their own job is
  pinned by `e2e/transitions.spec.ts`.)
- **Transitions with real footage:** play a cross dissolve and a dip between two
  real clips in the preview and in an export, and listen to the crossfade — the
  e2e suite checks flat colours and tones only.

- **Insert caret during a real drag:** drag a picture from the Library over a
  seam (the lime caret appears across all lanes, and goes when the drag leaves
  the track); press Shift part-way through a tile drag (the code re-reads Shift
  on pointer moves only, so expect the caret on the next move rather than on the
  key press). The e2e specs cover the caret through dispatched drag events and
  a Shift held from just after the press; these two are not automated.

- **Horizontal edge auto-scroll:** drag a block near the left/right edge → the
  track scrolls and the block keeps following. The rate is deliberately FLAT
  (12 px/frame anywhere in the 40px band) — judge whether that speed feels
  right; the constant is `EDGE_SCROLL_SPEED` in `lib/pointerDrag.ts`.
- **Drop from Library, other kinds:** an IMAGE or AUDIO asset dropped on the
  track (the video case is guarded).
- **Vertical edge auto-scroll:** resize a lane past the top/bottom edge → the
  track scrolls with you and keeps growing the lane.
- **No shrink runaway:** while shrinking a lane, the scrollable height holds
  constant until release (no accelerating auto-scroll). The horizontal twin —
  dragging the rightmost tile LEFT, which shrinks the width — is now guarded
  the same way (`dragFloorW`) and covered by `e2e/edgeScrollShrink.spec.ts`.
  The floor RATCHETS, so a drag that reverses (right, then left, still held) is
  guarded too — a pin snapshotted at grab time silently misses that case.
- **Link groups (visuals + the paths e2e can't reach):** the 🔗 badge and
  `· linked` tooltip on a linked tile; the Inspector's "Linked to N other tiles"
  banner with its greyed-out re-timing controls (start/end, trim in/out, speed,
  freeze, extract audio); a linked audio clip's **Start (s)**
  field moving the whole group; Ctrl-clicking a **layout** tile selecting it alone
  (layouts can't be linked); selecting a linked layer on the **stage** or in the
  **Layers panel** highlighting its whole group in the timeline.
- **Dropping a real clip with audio:** it lands as a linked pair (both tiles show
  🔗 and highlight together), trimming either edge trims both, and A/V stays in
  sync on playback after a group trim/move — the thing only real media can tell
  you. A clip with no audio track still lands as a single unlinked tile.
- **Container:** the Timeline is a dockview panel (`lib/dockLayout.ts` manifest);
  its height/position live in the dock layout (`dockLayout` localStorage key,
  not the retired `panelSizes`). It must always sit in a sized flex container —
  it fills whatever box the dock gives it, including after drag-redocking.
  Closing the panel unmounts it; zoom/lanes state survives via localStorage.
