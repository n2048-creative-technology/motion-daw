// Canvas-based multitrack timeline: audio waveform lanes + motion automation
// lanes with mouse point-editing (click-to-add, drag-to-move, per-segment
// interpolation dropdown via the point-editor popover in index.html).
//
// Automation curve editing model (v1, intentionally minimal per spec):
//   - Each motion track's curve.points[] is {id, t, v, interp}.
//   - `interp` describes the SEGMENT from this point to the next: linear
//     (default), ease (cosine in/out), or step (hold then jump).
//   - Click empty lane space -> adds a point at that time/value.
//   - Click+drag an existing point -> repositions it in time and value.
//   - Click a point without dragging -> opens the point editor popover for
//     numeric entry + interp selection + delete.
//   - No bezier handles / curve-shape-per-point beyond the 3 interp modes —
//     documented as the v1 scope boundary.
//
// Vertical zoom: a second, independent zoom axis (horizontal zoom already
// existed via #zoomRange -> pxPerSec). #vZoomRange scales per-track ROW
// HEIGHT only (not any canvas content/resolution meaning, just how tall
// each lane+head renders), so up to 16 rows (8 audio + 8 motion) can be
// seen at once without scrolling. Transient UI state, not persisted.
//
// Punch-in/out segment selection: drag on the ruler to select a time
// range, which becomes the active punch window (shown as a shaded overlay
// on the ruler + all lanes). This is transient UI state communicated to
// app.js via the onPunchChange callback; app.js owns sending it to the
// backend on Record.
const Timeline = (() => {
  const PX_PER_SEC_DEFAULT = 80;
  const PX_PER_SEC_MIN = 10, PX_PER_SEC_MAX = 400; // matches #zoomRange min/max in index.html
  const VZOOM_MIN = 0.4, VZOOM_MAX = 1; // matches #vZoomRange min/max in index.html
  const TRACK_HEAD_WIDTH = 180; // matches .track-head { width: 180px } in style.css
  let pxPerSec = PX_PER_SEC_DEFAULT;
  let durationSec = 60;
  let playheadSec = 0;

  // ---- vertical zoom ----
  const BASE_AUDIO_H = 90;
  const BASE_MOTION_H = 110;
  const MIN_ROW_H = 45; // below this, track-head controls start overlapping/clipping
  // Collapsed-track lane sizing: when a track's head is collapsed (hiding
  // the full control panel down to just name+color+essential toggles),
  // the ROW no longer needs to be tall enough to fit that control panel —
  // so instead of shrinking the lane to match a smaller head (the
  // PREVIOUS pass's behavior: collapsed lane = 0.4x the expanded lane,
  // which just wasted the freed-up space), the lane now GROWS to use the
  // space the full control panel would otherwise have occupied, maximizing
  // the automation-curve/waveform display area per Mauricio's instruction.
  // The boost factor is a deliberately conservative estimate of "how much
  // taller can the lane get while the collapsed head still looks like a
  // normal, uncluttered single-line row" — tuned by eye against the
  // existing track-head CSS padding/line-height, not derived from a precise
  // pixel measurement of the hidden control panel (v1 scope, same posture
  // as the rest of this collapse feature).
  const COLLAPSED_LANE_BOOST = 1.8;
  const MAX_COLLAPSED_ROW_H = 420; // ceiling so one collapsed track can't swallow the whole viewport at high vertical zoom
  let vZoomFactor = 1.0; // 1.0 = today's default sizes; smaller = more rows visible

  // Lane (and row) height is the product of TWO independent axes:
  //   - vertical zoom (vZoomFactor): scales the base height continuously
  //   - collapsed/expanded (per-track): when collapsed, the lane is BOOSTED
  //     (not shrunk) relative to that zoomed expanded height, because the
  //     head's full control panel no longer needs the room — see comment
  //     above COLLAPSED_LANE_BOOST.
  function audioLaneHeight(collapsed, zoomOverride) {
    const z = zoomOverride !== undefined ? zoomOverride : vZoomFactor;
    const expanded = Math.max(MIN_ROW_H, Math.round(BASE_AUDIO_H * z));
    return collapsed ? Math.min(MAX_COLLAPSED_ROW_H, Math.round(expanded * COLLAPSED_LANE_BOOST)) : expanded;
  }
  function motionLaneHeight(collapsed, zoomOverride) {
    const z = zoomOverride !== undefined ? zoomOverride : vZoomFactor;
    const expanded = Math.max(MIN_ROW_H, Math.round(BASE_MOTION_H * z));
    return collapsed ? Math.min(MAX_COLLAPSED_ROW_H, Math.round(expanded * COLLAPSED_LANE_BOOST)) : expanded;
  }
  // head content scale: below ~70% zoom, shrink font/padding/gap so the
  // name/color/min-max/learn/fader/hwtarget/delete rows don't overflow an
  // illegibly-short header — degrade gracefully rather than clip.
  function headScale() { return Math.max(0.65, Math.min(1, vZoomFactor)); }

  let project = null; // current project doc (mutated locally, persisted via API calls from app.js)
  let onChange = null; // callback(trackType, trackId) when user edits something -> app.js persists + syncs
  let onSeek = null; // callback(timeSec) when user clicks ruler/marker to seek
  let onPunchChange = null; // callback({punchIn, punchOut}|null) when user drag-selects a segment on the ruler
  let onPreview = null; // callback(kind, trackId, data) while a point/clip drag is in progress (live view for other GUIs)
  function notifyPreview(kind, trackId, data) { if (onPreview) onPreview(kind, trackId, data); }
  // "Maintain a consistent experience on page reload" — fired (debounced
  // by app.js, not here — this module just reports every raw change)
  // whenever zoom (either axis) or scroll position changes, so app.js
  // can persist {pxPerSec, vZoomFactor, scrollLeft, scrollTop} to
  // localStorage per-project and restore it via setViewState() on the
  // NEXT load of that same project, instead of always resetting to
  // fitAll(). Optional (null-checked at every call site) since not
  // every embedder of this module needs view-state persistence.
  let onViewStateChange = null;
  function notifyViewStateChange() { if (onViewStateChange) onViewStateChange(getViewState()); }
  let draggingPoint = null; // {trackId, pointId}
  let liveValues = {}; // trackId -> current live value (recording / playback) for mixer sync (handled in app.js, not here)
  // Clip drag state (audio tracks) — {trackId, clipId, startClientX,
  // originalStartTime}, module-level (NOT per-render-call-local) so the
  // ONE set of window-level mousemove/mouseup listeners registered once
  // in init() can read/write it across any number of render() calls,
  // exactly the same pattern rulerDrag/marqueeDrag/draggingPoint already
  // use elsewhere in this file — re-registering a new listener inside
  // renderAudioTrack() on every render() would leak a listener per
  // render and was caught/avoided before ever shipping.
  let clipDrag = null;

  // ---- Point multi-selection (transient, not persisted) ----
  // trackId -> Set<pointId>. Supports selecting across MULTIPLE tracks at
  // once (click, shift/ctrl+click to add/remove, or a marquee-drag over
  // empty lane space spanning several tracks — see attachMotionMouseHandlers
  // below and performMarqueeSelect()). Reset on project switch, same
  // transient-state treatment as zoom/punch-range/collapse state.
  const selectedPoints = new Map();
  let onSelectionChange = null; // callback() — fired whenever the selection set changes, so app.js can keep its toolbar buttons (Select All/Clear/Delete selected) in sync without polling.
  // Marquee-drag state while the user drags on EMPTY lane space (not an
  // existing point). Tracked in VIEWPORT (clientX/clientY) coordinates,
  // not canvas-local ones, specifically so the drag can span MULTIPLE
  // track canvases (a marquee started over track A's lane and released
  // over track B's lane correctly selects points from both) — canvas-
  // local coordinates would only ever make sense within the one canvas
  // the mousedown originated on.
  let marqueeDrag = null; // {trackId, canvas, startClientX, startClientY, moved, candidateT, candidateV}
  // Set by a motion lane's touchstart while one finger holds a point:
  // undoes that drag. Called when a second finger lands (see
  // abortOneFingerEdits() in init()).
  let abortPointTouch = null;

  // ---- Touch-only multi-select toggle (see app.js's #btnTouchMultiSelect
  // wiring + the header comment there for the full rationale). iPads have
  // no Shift/Ctrl key to hold while tapping a second point to ADD it to
  // the current selection — this toggle is the touch equivalent: while
  // true, a plain tap-to-select on the timeline behaves as if
  // Shift/Ctrl were held (toggleSelect instead of selectOnly). Has zero
  // effect on mouse interactions, which keep using the real
  // e.shiftKey/e.ctrlKey/e.metaKey modifiers as before.
  let touchMultiSelect = false;
  function isTouchMultiSelect() { return touchMultiSelect; }
  function setTouchMultiSelect(v) { touchMultiSelect = !!v; }

  // Touch double-tap detection state, lifted to MODULE level (not inside
  // attachMotionMouseHandlers' per-canvas closure) — a plain tap-select
  // triggers selectOnly()/render(), which tears down and rebuilds every
  // track's canvas + re-runs attachMotionMouseHandlers from scratch. A
  // closure-local lastTapTime/lastTapPoint would therefore be silently
  // reset back to "no prior tap" the instant the FIRST tap of a
  // double-tap sequence selects the point and triggers that re-render,
  // so the second tap could never see it as a double-tap. Keying by
  // trackId+pointId here survives across render() rebuilds.
  let lastTapTrackId = null, lastTapPointId = null, lastTapTimeMs = 0;
  const DOUBLE_TAP_MS = 350;
  // Same double-tap-detection pattern as above, for audio clips (see
  // clipDragRelease()'s own comment) — separate state since clips are
  // keyed by clip id alone, not a track+point id pair.
  let lastClipTapId = null, lastClipTapTimeMs = 0;

  function notifySelectionChange() { if (onSelectionChange) onSelectionChange(); }
  function isSelected(trackId, pointId) {
    const set = selectedPoints.get(trackId);
    return !!(set && set.has(pointId));
  }
  function addToSelection(trackId, pointId) {
    let set = selectedPoints.get(trackId);
    if (!set) { set = new Set(); selectedPoints.set(trackId, set); }
    set.add(pointId);
  }
  function toggleSelect(trackId, pointId) {
    let set = selectedPoints.get(trackId);
    if (!set) { set = new Set(); selectedPoints.set(trackId, set); }
    if (set.has(pointId)) set.delete(pointId); else set.add(pointId);
    if (set.size === 0) selectedPoints.delete(trackId);
    render();
    notifySelectionChange();
  }
  function selectOnly(trackId, pointId) {
    selectedPoints.clear();
    addToSelection(trackId, pointId);
    render();
    notifySelectionChange();
  }
  // Select every point across EVERY motion track in the current project
  // (global scope, not just the currently-focused track) — matches "select
  // all points across however many tracks" per spec.
  function selectAll() {
    selectedPoints.clear();
    if (project) {
      for (const track of project.motionTracks) {
        for (const p of track.curve.points || []) addToSelection(track.id, p.id);
      }
    }
    render();
    notifySelectionChange();
  }
  function clearSelection() {
    if (selectedPoints.size === 0) return;
    selectedPoints.clear();
    render();
    notifySelectionChange();
  }
  function getSelectedPoints() {
    const out = [];
    for (const [trackId, set] of selectedPoints.entries()) {
      for (const pointId of set) out.push({ trackId, pointId });
    }
    return out;
  }
  // If a just-persisted point's id changed (the 'local_' temp id swapped
  // for the server-assigned id on add — see app.js onTimelineChange's
  // 'motion-point-add' case), keep the selection pointed at the SAME
  // visual point rather than silently losing it because the id it was
  // keyed on no longer exists in track.curve.points.
  function migratePointId(trackId, oldId, newId) {
    const set = selectedPoints.get(trackId);
    if (set && set.has(oldId)) { set.delete(oldId); set.add(newId); }
  }
  // Delete every currently-selected point, across however many tracks it
  // spans, persisting each removal via the same onChange('motion-point-delete', ...)
  // path a single mouse-driven delete already uses (Api.deletePoint under
  // the hood — see app.js's onTimelineChange). Points belonging to a track
  // in `activeRecordingTrackIds` (pass app.js's transportState.recordingTracks)
  // are skipped — deleting out from under an in-progress live capture would
  // create exactly the kind of split-brain state between live-preview
  // points and persisted data this pass's OTHER fix (live-preview
  // clearing) is designed to avoid. Returns {deletedCount, blockedCount}.
  function deleteSelected(activeRecordingTrackIds) {
    const recording = new Set(activeRecordingTrackIds || []);
    let deletedCount = 0, blockedCount = 0;
    for (const [trackId, set] of [...selectedPoints.entries()]) {
      if (recording.has(trackId)) {
        blockedCount += set.size;
        continue; // leave these selected + untouched — see comment above
      }
      const track = project.motionTracks.find((t) => t.id === trackId);
      if (!track) { selectedPoints.delete(trackId); continue; }
      for (const pointId of set) {
        const point = track.curve.points.find((p) => p.id === pointId);
        if (!point) continue;
        track.curve.points = track.curve.points.filter((p) => p.id !== pointId);
        onChange('motion-point-delete', trackId, point);
        deletedCount++;
      }
      selectedPoints.delete(trackId);
    }
    render();
    notifySelectionChange();
    return { deletedCount, blockedCount };
  }

  function marqueeOverlayEl() {
    let elx = document.getElementById('marqueeOverlay');
    if (!elx) {
      elx = document.createElement('div');
      elx.id = 'marqueeOverlay';
      elx.className = 'marquee-overlay';
      elx.style.display = 'none';
      document.body.appendChild(elx);
    }
    return elx;
  }
  function updateMarqueeOverlay(x0, y0, x1, y1) {
    const elx = marqueeOverlayEl();
    elx.style.display = 'block';
    elx.style.left = Math.min(x0, x1) + 'px';
    elx.style.top = Math.min(y0, y1) + 'px';
    elx.style.width = Math.abs(x1 - x0) + 'px';
    elx.style.height = Math.abs(y1 - y0) + 'px';
  }
  function hideMarqueeOverlay() {
    const elx = document.getElementById('marqueeOverlay');
    if (elx) elx.style.display = 'none';
  }
  // Select every point (across every motion track) whose rendered pixel
  // position falls within the viewport rectangle [x0,y0]-[x1,y1]. Uses
  // each track's own canvas.getBoundingClientRect() so it's correct
  // regardless of scroll position or which tracks are collapsed/expanded.
  function performMarqueeSelect(x0, y0, x1, y1, replace) {
    const left = Math.min(x0, x1), right = Math.max(x0, x1);
    const top = Math.min(y0, y1), bottom = Math.max(y0, y1);
    if (replace) selectedPoints.clear();
    if (!project) return;
    for (const track of project.motionTracks) {
      const canvas = getMotionCanvas(track.id);
      if (!canvas) continue;
      const rect = canvas.getBoundingClientRect();
      for (const p of track.curve.points || []) {
        const px = rect.left + timeToX(p.t);
        const py = rect.top + valueToY(p.v, track, canvas.height);
        if (px >= left && px <= right && py >= top && py <= bottom) addToSelection(track.id, p.id);
      }
    }
    render();
    notifySelectionChange();
  }

  // ---- per-track collapse/expand (independent of vertical zoom) ----
  // Transient UI state, not persisted to project JSON — same treatment as
  // horizontal/vertical zoom. DEFAULT IS COLLAPSED for every track (per
  // Mauricio's instruction — this flips the PREVIOUS pass's actual default,
  // which was expanded despite a comment here claiming otherwise: the old
  // `collapsedTracks` Set started empty, and isCollapsed() returned false
  // for anything not explicitly added to it, so every track rendered
  // EXPANDED until a user manually clicked the collapse toggle). We now
  // track the INVERSE — `expandedTracks`, a Set of track ids the user has
  // explicitly chosen to expand — so any track id not yet seen (including
  // every track in a freshly loaded/created project) is collapsed by
  // default with zero special-casing needed at load time.
  const expandedTracks = new Set();
  function isCollapsed(trackId) { return !expandedTracks.has(trackId); }
  function toggleCollapsed(trackId) {
    if (expandedTracks.has(trackId)) expandedTracks.delete(trackId);
    else expandedTracks.add(trackId);
    render();
  }

  let punchIn = null, punchOut = null; // seconds, null = no segment selected
  let rulerDrag = null; // {startX, moved, zoomMode} while dragging a new selection on the ruler
  // "Zoom horizontally into selected timeframe" — the live in-progress
  // range while an Alt+ruler-drag is underway (see rulerCanvas's
  // mousedown/mousemove/mouseup wiring in init()). Kept entirely
  // separate from punchIn/punchOut so dragging a zoom range never
  // mutates the real punch-record selection, even though both reuse the
  // same ruler-shading/full-height-overlay visuals (see drawRuler() and
  // updatePunchOverlay() below — both check zoomRangePreview FIRST and
  // fall back to the real punch range only when no zoom drag is active).
  let zoomRangePreview = null; // {t0, t1} or null

  const container = () => document.getElementById('tracksContainer');
  const rulerCanvas = () => document.getElementById('rulerCanvas');
  const realScrollEl = () => container().parentElement; // #timelineScroll

  // Live visual feedback for a clip move without a full render(): move just
  // this clip's drag-handle div and redraw its track's lane canvas. Used by
  // the local clip drag and by a remote GUI's live drag preview.
  function redrawClipPosition(track, clip) {
    const handle = container().querySelector(`.clip-drag-handle[data-clip-id="${clip.id}"]`);
    if (handle) handle.style.left = timeToX(clip.startTime) + 'px';
    const canvas = getAudioCanvas(track.id);
    if (canvas) {
      const ctx2d = canvas.getContext('2d');
      ctx2d.clearRect(0, 0, canvas.width, canvas.height);
      for (const c of track.clips || []) {
        const b = AudioEngine.getClipBuffer(c.id);
        const d = b ? b.duration : 0;
        if (c._peaks) Waveform.draw(ctx2d, c._peaks, timeToX(c.startTime), Math.max(4, timeToX(d)), canvas.height, track.color);
      }
    }
  }
  function previewClipMove(trackId, clipId, startTime) {
    const track = project && (project.audioTracks || []).find((t) => t.id === trackId);
    const clip = track && (track.clips || []).find((c) => c.id === clipId);
    if (!clip) return;
    clip.startTime = startTime;
    redrawClipPosition(track, clip);
  }
  function previewMotionPoints(trackId, points) {
    const track = project && (project.motionTracks || []).find((t) => t.id === trackId);
    if (!track) return;
    track.curve.points = points;
    const canvas = getMotionCanvas(trackId);
    if (canvas) drawMotionCurve(canvas, track);
  }

  function init({ getProject, changeCb, seekCb, punchChangeCb, selectionChangeCb, viewStateChangeCb, previewCb }) {
    onChange = changeCb;
    onPreview = previewCb || null;
    onSeek = seekCb;
    onPunchChange = punchChangeCb || null;
    onSelectionChange = selectionChangeCb || null;
    onViewStateChange = viewStateChangeCb || null;
    document.getElementById('zoomRange').addEventListener('input', (e) => {
      pxPerSec = Number(e.target.value);
      render();
      notifyViewStateChange();
    });
    const vZoom = document.getElementById('vZoomRange');
    if (vZoom) {
      vZoom.addEventListener('input', (e) => {
        vZoomFactor = Number(e.target.value);
        render();
        notifyViewStateChange();
      });
    }
    const fitBtn = document.getElementById('btnFitAll');
    if (fitBtn) fitBtn.addEventListener('click', fitAll);

    // The hand-rolled ruler-overlay scroll thumb that used to live here
    // (drag-to-scroll gesture + its render()-driven sizing/positioning)
    // was REMOVED — see "propose a more intuitive and easier way to
    // scroll and zoom on the time dimension": wheel/trackpad pan+zoom
    // and touch pinch-to-zoom (below) replace it for everyday use, and
    // the native browser scrollbar on #timelineScroll remains as the
    // visual indicator + fallback drag target. Still keeping a plain
    // 'scroll' listener here (not removed) so notifyViewStateChange()
    // keeps firing on every scroll regardless of what caused it (wheel,
    // native scrollbar drag, keyboard, pan-drag below) — view-state
    // persistence has nothing to do with the thumb and still needs this.
    realScrollEl().addEventListener('scroll', () => notifyViewStateChange());

    // ---- Drag-to-pan the timeline horizontally (mouse AND touch) ----
    // Direct response to "I want to be able to grab and move the timeline
    // left and right to set the portion of automation I see on screen" —
    // explicitly for both laptop and iPad use (a touch-only gesture would
    // have left mouse/trackpad users without it). Single-finger/left-click
    // drag is already claimed by point-add/move/marquee-select on the lane
    // canvases and by punch-range-select on the ruler, so:
    //   - Touch: a SECOND finger pans (the standard one-finger-edits/
    //     two-fingers-navigate disambiguation touch DAWs and map apps use).
    //   - Mouse: the MIDDLE mouse button drags to pan (the standard
    //     convention in Photoshop/Figma/Blender/etc. — zero collision with
    //     left-click's existing point-editing meaning, no modifier key
    //     required to discover it).
    // Mouse/trackpad users also still have the scrollbar + shift+wheel
    // from earlier work; this adds the explicit "grab and drag" gesture
    // requested on top of those, not instead of them.
    //
    // Scoped to #timelineScroll itself (not an individual canvas) so it
    // works uniformly whether the gesture starts over the ruler, an audio
    // lane, or a motion lane. Directly sets scrollLeft (no momentum/
    // inertia — a deliberate v1 scope choice, matching the "minimal but
    // correct" bar the rest of this touch work has held to) so the
    // visible time window tracks the drag 1:1.
    const scrollEl = () => container().parentElement; // #timelineScroll
    let panDrag = null; // {startScrollLeft, startX, startDist}
    function twoFingerMidX(touches) {
      return (touches[0].clientX + touches[1].clientX) / 2;
    }
    function twoFingerDist(touches) {
      return Math.hypot(touches[0].clientX - touches[1].clientX, touches[0].clientY - touches[1].clientY);
    }
    // Two fingers rarely land in the same instant: the first one has
    // usually already started a one-finger edit (point drag, marquee,
    // clip move, ruler punch-drag) by the time the second arrives.
    // Cancel all of them when the gesture becomes a two-finger pan, and
    // put back anything they had already moved, so a sideways swipe
    // never adds, moves or selects anything.
    function abortOneFingerEdits() {
      if (abortPointTouch) { abortPointTouch(); abortPointTouch = null; }
      if (marqueeDrag) { marqueeDrag = null; hideMarqueeOverlay(); }
      rulerDrag = null;
      if (clipDrag) {
        const { trackId, clipId, originalStartTime } = clipDrag;
        clipDrag = null;
        const track = (project && project.audioTracks || []).find((t) => t.id === trackId);
        const clip = track && (track.clips || []).find((c) => c.id === clipId);
        if (clip && clip.startTime !== originalStartTime) {
          clip.startTime = originalStartTime;
          redrawClipPosition(track, clip);
          notifyPreview('clip', track.id, { clipId: clip.id, startTime: originalStartTime });
        }
      }
    }
    // How much the finger spacing must change (fraction of the starting
    // spacing) before a two-finger gesture also zooms. Below it, the
    // gesture only pans, so a sideways swipe doesn't jitter the zoom.
    const PINCH_ENGAGE = 0.1;
    scrollEl().addEventListener('touchstart', (e) => {
      if (e.touches.length !== 2) { panDrag = null; return; }
      e.preventDefault();
      abortOneFingerEdits();
      panDrag = {
        startScrollLeft: scrollEl().scrollLeft,
        startScrollTop: scrollEl().scrollTop,
        startX: twoFingerMidX(e.touches),
        startY: (e.touches[0].clientY + e.touches[1].clientY) / 2,
        startDist: twoFingerDist(e.touches),
        pinching: false,
      };
      // A touch's move/end events go to the element it STARTED on. A
      // zoom step re-renders the track rows, which detaches that
      // element from the page, and events on a detached element never
      // bubble up to #timelineScroll -- so a pinch (or pan) that began
      // over a track used to stop after its first zoom step. Listening
      // on the touched elements themselves keeps the gesture alive.
      // (A move can arrive once per target; both handlers are safe to
      // run twice: the pan is absolute and the zoom re-baselines.)
      watchPanTargets(e.touches);
    }, { passive: false });
    let panTargets = [];
    function watchPanTargets(touches) {
      unwatchPanTargets();
      panTargets = [...new Set([...touches].map((t) => t.target))];
      for (const t of panTargets) {
        t.addEventListener('touchmove', onPanTouchMove, { passive: false });
        t.addEventListener('touchend', endPanDrag);
        t.addEventListener('touchcancel', endPanDrag);
      }
    }
    function unwatchPanTargets() {
      for (const t of panTargets) {
        t.removeEventListener('touchmove', onPanTouchMove, { passive: false });
        t.removeEventListener('touchend', endPanDrag);
        t.removeEventListener('touchcancel', endPanDrag);
      }
      panTargets = [];
    }
    // Vertical counterpart of zoomAnchored(): changes vZoomFactor (track
    // heights) and keeps the content under `anchorClientY` where it is.
    // Track heights don't all scale by the same rule (heads have a
    // floor, see headScale()), so the anchor is kept by the ratio of the
    // whole track stack's height before and after -- close enough that
    // the row under the fingers stays under them.
    function vZoomAnchored(factor, anchorClientY) {
      const se = scrollEl();
      const newV = Math.max(VZOOM_MIN, Math.min(VZOOM_MAX, vZoomFactor * factor));
      if (newV === vZoomFactor) return;
      const tc = container();
      const anchorY = anchorClientY - tc.getBoundingClientRect().top;
      const oldH = tc.offsetHeight || 1;
      const oldScrollTop = se.scrollTop;
      vZoomFactor = newV;
      render();
      const ratio = tc.offsetHeight / oldH;
      se.scrollTop = Math.max(0, oldScrollTop + anchorY * (ratio - 1));
      const vZoomRangeEl = document.getElementById('vZoomRange');
      if (vZoomRangeEl) vZoomRangeEl.value = vZoomFactor;
      notifyViewStateChange();
    }
    // Two-finger gesture over the timeline:
    //   - drag (spacing roughly constant): pans in BOTH directions, the
    //     timeline following the fingers' midpoint.
    //   - pinch (spacing changes by more than PINCH_ENGAGE): zooms. The
    //     direction of the line between the fingers when the pinch
    //     starts picks the axis, and stays locked for the gesture:
    //     side by side -> time zoom, one above the other -> track-height
    //     zoom, diagonal -> both. Panning continues during a pinch.
    const PINCH_MIN_SPAN = 30; // px; floors a near-zero span so its ratio isn't noise
    function onPanTouchMove(e) {
      if (!panDrag || e.touches.length !== 2) return;
      e.preventDefault();
      const t0 = e.touches[0], t1 = e.touches[1];
      const midX = (t0.clientX + t1.clientX) / 2;
      const midY = (t0.clientY + t1.clientY) / 2;
      const dist = twoFingerDist(e.touches);
      const spanX = Math.max(PINCH_MIN_SPAN, Math.abs(t0.clientX - t1.clientX));
      const spanY = Math.max(PINCH_MIN_SPAN, Math.abs(t0.clientY - t1.clientY));
      if (!panDrag.pinching && panDrag.startDist > 10 && Math.abs(dist / panDrag.startDist - 1) > PINCH_ENGAGE) {
        panDrag.pinching = true;
        const dx = Math.abs(t0.clientX - t1.clientX), dy = Math.abs(t0.clientY - t1.clientY);
        panDrag.zoomX = dx >= dy * 0.5;
        panDrag.zoomY = dy >= dx * 0.5;
        // zoom starts from here, without a jump
        panDrag.startSpanX = spanX;
        panDrag.startSpanY = spanY;
      }
      if (panDrag.pinching) {
        const fx = panDrag.zoomX ? spanX / panDrag.startSpanX : 1;
        const fy = panDrag.zoomY ? spanY / panDrag.startSpanY : 1;
        let zoomed = false;
        if (Math.abs(fx - 1) > 0.01) { zoomAnchored(fx, midX); panDrag.startSpanX = spanX; zoomed = true; }
        if (Math.abs(fy - 1) > 0.01) { vZoomAnchored(fy, midY); panDrag.startSpanY = spanY; zoomed = true; }
        if (zoomed) {
          // The zoom functions already moved the scroll position to
          // keep the anchor in place. The pan lines below are ABSOLUTE
          // (offset from the gesture's start), so re-baseline them to
          // the post-zoom state instead of undoing the zoom's scroll.
          panDrag.startScrollLeft = scrollEl().scrollLeft;
          panDrag.startScrollTop = scrollEl().scrollTop;
          panDrag.startX = midX;
          panDrag.startY = midY;
        }
      }
      scrollEl().scrollLeft = panDrag.startScrollLeft - (midX - panDrag.startX);
      scrollEl().scrollTop = panDrag.startScrollTop - (midY - panDrag.startY);
    }
    function endPanDrag() { panDrag = null; unwatchPanTargets(); }
    scrollEl().addEventListener('touchend', endPanDrag);
    scrollEl().addEventListener('touchcancel', endPanDrag);

    // ---- Wheel/trackpad pan + anchored zoom, and touch pinch-to-zoom ----
    // "Propose a more intuitive and easier way to scroll and zoom on the
    // time dimension ... takes best approach on laptop, pc, ipad or
    // mobile." The gap this closes: there was previously NO mouse-wheel
    // or trackpad gesture on the timeline at all (scroll did nothing
    // timeline-specific), so every zoom/pan action required reaching for
    // a slider or the fiddly ruler-overlay scroll thumb. This adds the
    // gesture vocabulary every pro tool (DAWs, Figma, Maps, PDF viewers)
    // already uses on the same axis:
    //   - Plain wheel/trackpad scroll -> PAN horizontally (vertical
    //     deltaY is remapped to horizontal scroll -- a plain two-finger
    //     swipe or mouse-wheel tick over the timeline has no other
    //     meaning here, so there's no gesture collision to worry about).
    //   - Ctrl/Cmd+scroll (how browsers report trackpad PINCH -- a
    //     pinch gesture is delivered to `wheel` listeners as a
    //     ctrlKey-flagged event by every major browser, not as a
    //     separate gesture API) -> ZOOM, anchored at the cursor position
    //     so the point under the cursor stays visually fixed instead of
    //     the view recentering out from under you. This anchored-zoom
    //     math is the single biggest "feel" difference from the zoom
    //     slider, which always zooms from a fixed edge.
    //   - Touch pinch (two-finger spread/pinch, DISTINCT from the
    //     existing two-finger PAN drag above by motion: pinch changes
    //     the distance between the two touches, pan keeps it roughly
    //     constant) -> same anchored zoom, anchored at the pinch
    //     midpoint. Implemented as an extension of the SAME touchstart/
    //     touchmove/touchend handlers already tracking panDrag, not a
    //     parallel set of listeners, so there's exactly one source of
    //     truth for "what are these two fingers currently doing."
    //
    // The zoom slider (#zoomRange) stays as a coarse/absolute control
    // (and is kept in sync with pxPerSec after every wheel/pinch zoom,
    // via syncZoomRangeInput() below) -- this is additive, not a
    // replacement for it or for Fit all / Zoom selected / Alt+drag
    // zoom-to-range, which remain exactly as they were.
    function syncZoomRangeInput() {
      const input = document.getElementById('zoomRange');
      if (input) input.value = String(Math.round(pxPerSec));
    }
    // Zooms by `factor` (>1 = zoom in, <1 = zoom out) with the point
    // currently under `anchorClientX` (viewport coordinate) held fixed
    // on screen -- the actual anchored-zoom math: convert the anchor's
    // CURRENT on-screen position to a time, change pxPerSec, then solve
    // for the scrollLeft that puts that same time back at that same
    // on-screen position. Anchored against rulerCanvas()'s own
    // bounding rect, NOT container()'s (tracksContainer) -- xToTime/
    // timeToX are defined relative to x=0 at the RULER's own left edge,
    // which sits TRACK_HEAD_WIDTH (180px) to the right of
    // tracksContainer's left edge (every track-head column lives
    // between them) -- using container()'s rect here would silently
    // anchor 180px off, caught via a direct before/after "what time is
    // actually under the cursor" measurement that showed real drift
    // before this was corrected to rulerCanvas().
    function zoomAnchored(factor, anchorClientX) {
      const se = scrollEl();
      const rect = rulerCanvas().getBoundingClientRect();
      // anchorX here is simply (anchorClientX - rect.left): since
      // getBoundingClientRect() already nets out the CURRENT scroll
      // position, this equals timeToX(anchorTime) at the CURRENT
      // pxPerSec directly (the scrollLeft terms cancel algebraically --
      // verified by working through the viewport-position equation by
      // hand, not just asserted). No scrollLeft term needed here.
      const anchorX = anchorClientX - rect.left;
      const anchorTime = xToTime(anchorX);
      const oldScrollLeft = se.scrollLeft; // MUST capture before render() changes pxPerSec below
      const newPxPerSec = Math.max(PX_PER_SEC_MIN, Math.min(PX_PER_SEC_MAX, pxPerSec * factor));
      if (newPxPerSec === pxPerSec) return; // already at min/max -- nothing to do, avoid a pointless render
      pxPerSec = newPxPerSec;
      render();
      // scrollLeft_new = scrollLeft_old + (newAnchorX - anchorX) -- see
      // the derivation in this function's own header comment. The
      // `+ oldScrollLeft` term is NOT optional: without it this always
      // computes the delta relative to scrollLeft=0 instead of the
      // actual current scroll position, silently resetting most of the
      // way back toward the timeline's start on every zoom. Caught via
      // a direct before/after "what time is actually under the cursor"
      // measurement showing drift of ~scrollLeft_old/newPxPerSec
      // seconds -- exactly consistent with this missing term, not a
      // coincidence.
      const newAnchorX = timeToX(anchorTime);
      se.scrollLeft = Math.max(0, oldScrollLeft + (newAnchorX - anchorX));
      syncZoomRangeInput();
      notifyViewStateChange();
    }
    scrollEl().addEventListener('wheel', (e) => {
      if (e.ctrlKey || e.metaKey) {
        // Trackpad pinch (reported as ctrlKey) or an explicit Cmd/Ctrl+
        // scroll zoom gesture. deltaY sign matches native browser-zoom
        // convention (negative = zoom in) and this exponential curve
        // gives a smooth, speed-proportional feel across a wide range
        // of trackpad event granularities instead of jumpy fixed steps.
        e.preventDefault();
        const factor = Math.exp(-e.deltaY * 0.01);
        zoomAnchored(factor, e.clientX);
        return;
      }
      // "On the laptop, if I scroll over the track names, the time
      // data moves sideways, but now I can't scroll through the
      // tracks vertically." -- this used to redirect EVERY plain wheel
      // event (deltaX + deltaY combined) into horizontal time-pan,
      // unconditionally calling preventDefault() -- which blocked the
      // browser's own native vertical scroll on #timelineScroll
      // entirely, even when there were more tracks than fit on screen
      // and deltaY was the ONLY signal available (an ordinary mouse
      // wheel, or a trackpad's vertical-only scroll gesture, has no
      // deltaX at all). Fixed by only hijacking the gesture into a
      // horizontal pan when there's an actual HORIZONTAL signal to
      // honor -- a genuine trackpad two-finger horizontal swipe
      // (|deltaX| > |deltaY|) or an explicit Shift+wheel (the standard
      // cross-app convention for "scroll this vertical list
      // horizontally" -- Ableton/Logic/etc. all use it the same way).
      // A plain vertical scroll/wheel tick (deltaY-dominant, no Shift)
      // now falls through untouched -- no preventDefault, no scrollLeft
      // write -- so the browser's native vertical scroll runs exactly
      // as it would on any other scrollable list.
      if (e.shiftKey) {
        e.preventDefault();
        scrollEl().scrollLeft += e.deltaY !== 0 ? e.deltaY : e.deltaX;
      } else if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        e.preventDefault();
        scrollEl().scrollLeft += e.deltaX;
      }
      // else: vertical-dominant plain scroll -- let it fall through to
      // the browser's native vertical scroll (do nothing here).
    }, { passive: false });
    // Middle-mouse-button drag — button index 1. mousedown fires on
    // whatever element is directly under the cursor (could be a canvas),
    // so this is registered on #timelineScroll to catch it regardless,
    // and does NOT call the canvas's own point-editing logic since this
    // is a wholly separate listener/button, not a left-click.
    scrollEl().addEventListener('mousedown', (e) => {
      if (e.button !== 1) return;
      e.preventDefault();
      panDrag = { startScrollLeft: scrollEl().scrollLeft, startX: e.clientX };
    });
    window.addEventListener('mousemove', (e) => {
      if (!panDrag || panDrag.startX === undefined) return;
      // Reuse the same panDrag object shape but distinguish from a
      // touch-originated drag (which is always ended by touchend before
      // any mouse event could fire) — safe to share since the two input
      // types can't be mid-drag simultaneously in practice.
      scrollEl().scrollLeft = panDrag.startScrollLeft - (e.clientX - panDrag.startX);
    });
    window.addEventListener('mouseup', (e) => {
      if (e.button === 1) panDrag = null;
    });

    // ---- Audio clip drag (reposition a clip's startTime) ----
    // "I want to be able to move the waveforms to specific starting
    // points." Module-level clipDrag is set by a clip handle's own
    // mousedown/touchstart (see renderAudioTrack() above); these ONE
    // set of window-level listeners (registered once here in init(),
    // not per-render) handle the actual move/release for every clip
    // handle across every render() — same leak-avoidance reasoning as
    // panDrag/rulerDrag/draggingPoint above.
    function clipDragMoveTo(clientX) {
      if (!clipDrag) return;
      const deltaSec = xToTime(clientX - clipDrag.startClientX) - xToTime(0); // pure delta, zoom-correct
      const newStart = Math.max(0, clipDrag.originalStartTime + deltaSec);
      const track = (project.audioTracks || []).find((t) => t.id === clipDrag.trackId);
      const clip = track && (track.clips || []).find((c) => c.id === clipDrag.clipId);
      if (!clip) return;
      clip.startTime = newStart;
      redrawClipPosition(track, clip);
      notifyPreview('clip', track.id, { clipId: clip.id, startTime: newStart });
    }
    function clipDragRelease() {
      if (!clipDrag) return;
      const { trackId, clipId, originalStartTime } = clipDrag;
      const track = (project.audioTracks || []).find((t) => t.id === trackId);
      const clip = track && (track.clips || []).find((c) => c.id === clipId);
      clipDrag = null;
      if (!clip) return;
      const moved = clip.startTime !== originalStartTime;
      if (moved) {
        AudioEngine.setClipStartTime(clip.id, clip.startTime);
        onChange('audio-clip-move', trackId, { clipId, startTime: clip.startTime });
        lastClipTapId = null; // a drag never counts as part of a double-tap sequence
      } else {
        // "When double clicking or tapping on an audio clip" — touch has
        // no native dblclick event the way mouse does, so a double-TAP
        // is detected manually here: two releases with zero movement on
        // the SAME clip within DOUBLE_TAP_MS of each other. Mirrors the
        // existing motion-point double-tap pattern (lastTapTrackId/
        // lastTapPointId/lastTapTimeMs above) but keyed by clip id since
        // clips have no separate track+point id pair to key by.
        const now = Date.now();
        const isDoubleTap = lastClipTapId === clipId && (now - lastClipTapTimeMs) < DOUBLE_TAP_MS;
        if (isDoubleTap) {
          lastClipTapId = null;
          openClipInfoModal(trackId, clipId);
        } else {
          lastClipTapId = clipId;
          lastClipTapTimeMs = now;
        }
      }
    }
    window.addEventListener('mousemove', (e) => clipDragMoveTo(e.clientX));
    window.addEventListener('mouseup', () => clipDragRelease());
    window.addEventListener('touchmove', (e) => {
      if (!clipDrag) return;
      e.preventDefault();
      clipDragMoveTo(e.touches[0].clientX);
    }, { passive: false });
    window.addEventListener('touchend', () => clipDragRelease());
    window.addEventListener('touchcancel', () => clipDragRelease());

    // Ruler click = seek (unchanged); ruler drag = select a punch segment;
    // Alt+ruler-drag = select a TIMEFRAME to zoom horizontally into ("zoom
    // horizontally into selected timeframe") — a third, deliberately
    // distinct gesture on the same canvas: Alt is free (Shift/Ctrl/Cmd are
    // already used elsewhere for additive point-selection), and keeping
    // it on the ruler (not a new button+modal) matches "drag here to pick
    // a time range" being the most direct way to express the request.
    // Plain drag still does punch-select; Alt+drag never touches punch
    // state. A plain click (no movement) always still seeks, regardless
    // of Alt — same as before.
    // BUG FIX — "clicking on the timeline should set the play header
    // exactly there the click happened ... looks like the scales on the
    // timeline and tracks are slightly off, and the longer the project
    // becomes, the more obvious that error gets": every one of these six
    // ruler mouse/touch handlers computed x as `clientX - rect.left +
    // scrollLeft`. That +scrollLeft was ONLY ever correct for the old
    // (now-removed) horizontally-sticky scrollbar-strip implementation,
    // where rect.left stayed pinned near 0 regardless of scroll position
    // — adding scrollLeft back was how that version compensated. But
    // #rulerCanvas itself is NOT horizontally sticky (see style.css —
    // only `top: 0`, no `left`), so getBoundingClientRect().left ALREADY
    // reflects the real on-screen position at the current scroll offset.
    // Adding scrollLeft again double-counts it: the computed x (and
    // therefore the seeked time) is wrong by exactly scrollLeft/pxPerSec
    // seconds, growing larger the further the user has scrolled right —
    // exactly the "the longer the project becomes, the more obvious that
    // error gets" symptom reported, and confirmed via direct reproduction
    // (clicking at a known on-screen x after scrolling landed at a time
    // offset by precisely scrollLeft/pxPerSec from the correct value).
    // Fix: drop the erroneous `+ scrollLeft` from all six sites below.
    rulerCanvas().addEventListener('mousedown', (e) => {
      const rect = rulerCanvas().getBoundingClientRect();
      const x = e.clientX - rect.left;
      rulerDrag = { startX: x, moved: false, zoomMode: e.altKey };
    });
    // Touch equivalent of the ruler mousedown above — same state object,
    // resolved by the shared touchmove/touchend pair registered below.
    rulerCanvas().addEventListener('touchstart', (e) => {
      if (e.touches.length >= 2) { rulerDrag = null; return; } // reserved for timeline pan, see above
      const touch = e.touches[0];
      if (!touch) return;
      e.preventDefault();
      const rect = rulerCanvas().getBoundingClientRect();
      const x = touch.clientX - rect.left;
      rulerDrag = { startX: x, moved: false, zoomMode: false }; // no Alt-key equivalent on touch; punch-drag only
    }, { passive: false });
    window.addEventListener('mousemove', (e) => {
      if (!rulerDrag) return;
      const rect = rulerCanvas().getBoundingClientRect();
      const x = e.clientX - rect.left;
      if (Math.abs(x - rulerDrag.startX) > 3) rulerDrag.moved = true;
      if (rulerDrag.moved) {
        if (rulerDrag.zoomMode) {
          // Live preview of the zoom-target range as a selection overlay,
          // reusing the SAME visual overlay the punch range uses (it's
          // just a time-span highlight on the ruler/lanes either way) —
          // zoomRangePreview is read by drawRuler()/updatePunchOverlay()
          // instead of punchIn/punchOut while in zoomMode, so dragging a
          // zoom range never mutates the real punch-record state.
          zoomRangePreview = {
            t0: Math.max(0, xToTime(Math.min(rulerDrag.startX, x))),
            t1: Math.max(0, xToTime(Math.max(rulerDrag.startX, x))),
          };
          drawRuler();
          updatePunchOverlay();
        } else {
          const t0 = Math.max(0, xToTime(Math.min(rulerDrag.startX, x)));
          const t1 = Math.max(0, xToTime(Math.max(rulerDrag.startX, x)));
          setPunchRange(t0, t1, { fromDrag: true });
        }
      }
    });
    window.addEventListener('mouseup', (e) => {
      if (!rulerDrag) return;
      if (!rulerDrag.moved) {
        // plain click: seek, same as before
        const rect = rulerCanvas().getBoundingClientRect();
        const x = e.clientX - rect.left;
        const t = xToTime(x);
        if (onSeek) onSeek(Math.max(0, t));
      } else if (rulerDrag.zoomMode) {
        if (zoomRangePreview) zoomToTimeframe(zoomRangePreview.t0, zoomRangePreview.t1);
        zoomRangePreview = null;
        drawRuler();
        updatePunchOverlay();
      } else {
        notifyPunchChange();
      }
      rulerDrag = null;
    });

    // ---- Marquee selection drag (global mousemove/mouseup, started from
    // attachMotionMouseHandlers' mousedown-on-empty-space below) — kept
    // here alongside the ruler's own window-level drag listeners since
    // both need to track the mouse outside their originating canvas. ----
    window.addEventListener('mousemove', (e) => {
      if (!marqueeDrag) return;
      marqueeDrag.moved = marqueeDrag.moved || Math.hypot(e.clientX - marqueeDrag.startClientX, e.clientY - marqueeDrag.startClientY) > 4;
      if (marqueeDrag.moved) updateMarqueeOverlay(marqueeDrag.startClientX, marqueeDrag.startClientY, e.clientX, e.clientY);
    });
    window.addEventListener('mouseup', (e) => {
      if (!marqueeDrag) return;
      if (marqueeDrag.moved) {
        performMarqueeSelect(marqueeDrag.startClientX, marqueeDrag.startClientY, e.clientX, e.clientY, !(e.shiftKey || e.ctrlKey || e.metaKey));
      } else if (marqueeDrag.pendingAddTrack && marqueeDrag.pendingAddCanvas) {
        // Not a drag: resolve as the original "click empty space ->
        // add point" behavior. Handled HERE (not in the per-canvas
        // mouseup listener in attachMotionMouseHandlers) because this
        // global listener was registered first (during init(), before
        // any track canvases exist) and therefore always runs BEFORE
        // any per-canvas listener on the same mouseup event — resolving
        // it in the per-canvas listener would read marqueeDrag AFTER
        // this handler had already nulled it out.
        const track = marqueeDrag.pendingAddTrack;
        const canvas = marqueeDrag.pendingAddCanvas;
        const t = Math.max(0, xToTime(marqueeDrag.pendingAddX));
        const v = yToValue(marqueeDrag.pendingAddY, track, canvas.height);
        const point = { id: 'local_' + Math.random().toString(36).slice(2), t, v, interp: newPointInterp(track) };
        track.curve.points.push(point);
        track.curve.points.sort((a, b) => a.t - b.t);
        drawMotionCurve(canvas, track);
        onChange('motion-point-add', track.id, point);
      }
      hideMarqueeOverlay();
      marqueeDrag = null;
    });

    // ---- Touch equivalents of the two window-level drag pairs above ----
    // Mirrors the mouse logic exactly (same marqueeDrag/rulerDrag state
    // objects, same thresholds, same resulting function calls) so
    // touch and mouse interactions can never drift apart — the ONLY
    // difference is reading touches[0].clientX/clientY instead of
    // e.clientX/clientY, and using { passive: false } + preventDefault
    // so iOS Safari's native page-scroll/pan doesn't compete with the
    // drag (see also .track-lane canvas's touch-action:none in
    // style.css, belt-and-suspenders with this preventDefault).
    window.addEventListener('touchmove', (e) => {
      if (!rulerDrag && !marqueeDrag) return;
      const touch = e.touches[0];
      if (!touch) return;
      e.preventDefault();
      if (rulerDrag) {
        const rect = rulerCanvas().getBoundingClientRect();
        const x = touch.clientX - rect.left;
        if (Math.abs(x - rulerDrag.startX) > 3) rulerDrag.moved = true;
        if (rulerDrag.moved) {
          const t0 = Math.max(0, xToTime(Math.min(rulerDrag.startX, x)));
          const t1 = Math.max(0, xToTime(Math.max(rulerDrag.startX, x)));
          setPunchRange(t0, t1, { fromDrag: true });
        }
      }
      if (marqueeDrag) {
        marqueeDrag.moved = marqueeDrag.moved || Math.hypot(touch.clientX - marqueeDrag.startClientX, touch.clientY - marqueeDrag.startClientY) > 4;
        if (marqueeDrag.moved) updateMarqueeOverlay(marqueeDrag.startClientX, marqueeDrag.startClientY, touch.clientX, touch.clientY);
      }
    }, { passive: false });
    window.addEventListener('touchend', (e) => {
      if (!rulerDrag && !marqueeDrag) return;
      // Use the last-known touch position: changedTouches holds the
      // touch(es) that just ended, which is what we want here (touches
      // is already empty by the time touchend fires for the last finger).
      const touch = (e.changedTouches && e.changedTouches[0]) || null;
      if (rulerDrag) {
        if (!rulerDrag.moved && touch) {
          const rect = rulerCanvas().getBoundingClientRect();
          const x = touch.clientX - rect.left;
          const t = xToTime(x);
          if (onSeek) onSeek(Math.max(0, t));
        } else if (rulerDrag.moved) {
          notifyPunchChange();
        }
        rulerDrag = null;
      }
      if (marqueeDrag) {
        if (marqueeDrag.moved && touch) {
          performMarqueeSelect(marqueeDrag.startClientX, marqueeDrag.startClientY, touch.clientX, touch.clientY, !touchMultiSelect);
        } else if (!marqueeDrag.moved && marqueeDrag.pendingAddTrack && marqueeDrag.pendingAddCanvas) {
          // Tap on empty lane space (no drag): add a point — the touch
          // equivalent of a plain mouse click-to-add, same as the mouse
          // mouseup branch above.
          const track = marqueeDrag.pendingAddTrack;
          const canvas = marqueeDrag.pendingAddCanvas;
          const t = Math.max(0, xToTime(marqueeDrag.pendingAddX));
          const v = yToValue(marqueeDrag.pendingAddY, track, canvas.height);
          const point = { id: 'local_' + Math.random().toString(36).slice(2), t, v, interp: newPointInterp(track) };
          track.curve.points.push(point);
          track.curve.points.sort((a, b) => a.t - b.t);
          drawMotionCurve(canvas, track);
          onChange('motion-point-add', track.id, point);
        }
        hideMarqueeOverlay();
        marqueeDrag = null;
      }
    }, { passive: false });
  }

  function setProject(p) {
    // Switching to a different project (or loading one fresh) must not
    // carry over a punch-in/out range left set from earlier testing on
    // a DIFFERENT project — that range is pixel-coordinates/time-based
    // on THIS project's timeline and has no meaning for another one.
    // Previously `punchIn`/`punchOut` were plain module-level closure
    // variables with no reset hook anywhere, so an active punch range
    // from a prior project (or an earlier session on the same project)
    // would silently persist into a brand new recording pass, scoping
    // capture to a stale/irrelevant time window with the only
    // indication being the small numeric fields + ruler overlay (easy
    // to miss — see the persistent #punchStatus indicator added
    // alongside this fix for the visibility half of this issue). Only
    // reset when the project identity actually changes (not on e.g. a
    // same-project reload after a recording pass finishes), so a punch
    // range intentionally set for THIS project's current session is
    // preserved across ordinary in-session reloads.
    const isDifferentProject = !project || !p || project.id !== p.id;
    project = p;
    if (isDifferentProject && (punchIn !== null || punchOut !== null)) {
      clearPunchRange();
    }
    // Point selection is transient UI state scoped to a session on a
    // given project, same treatment as punch range above — a selection
    // made in project A has no meaning once project B is loaded.
    if (isDifferentProject && selectedPoints.size > 0) {
      selectedPoints.clear();
      notifySelectionChange();
    }
  }
  function setDuration(d) { durationSec = Math.max(10, d); render(); }
  function setPlayhead(t) {
    playheadSec = t;
    drawRuler();
    drawAllPlayheads();
  }

  // ---- punch segment (set programmatically, e.g. from numeric fields near transport, or by drag above) ----
  function setPunchRange(t0, t1, opts) {
    punchIn = t0;
    punchOut = t1;
    drawRuler();
    updatePunchOverlay();
    if (!(opts && opts.fromDrag)) notifyPunchChange();
  }
  function clearPunchRange() {
    punchIn = null;
    punchOut = null;
    drawRuler();
    updatePunchOverlay();
    notifyPunchChange();
  }
  function getPunchRange() {
    return punchIn !== null && punchOut !== null ? { punchIn, punchOut } : null;
  }
  function notifyPunchChange() {
    if (onPunchChange) onPunchChange(getPunchRange());
  }

  function timeToX(t) { return t * pxPerSec; }
  function xToTime(x) { return x / pxPerSec; }

  // ---- Zoom-to-fit / Show-all ----
  // Computes, at CLICK TIME (live against current project + current
  // viewport size — never cached), the horizontal pxPerSec and vertical
  // vZoomFactor that together fit the ENTIRE project (full duration, every
  // audio+motion track at its CURRENT collapsed/expanded state) inside the
  // current #timelineScroll viewport with no scrolling needed, then
  // applies both simultaneously and re-renders. Clamped to the same
  // min/max the manual sliders already enforce (#zoomRange / #vZoomRange
  // in index.html) — an extremely long project or a huge track count may
  // still need some scrolling at the zoom floor rather than rendering
  // illegibly small, which is the accepted tradeoff per spec.
  function fitAll() {
    const scrollEl = document.getElementById('timelineScroll');
    if (!scrollEl || !project) return;
    const viewportW = scrollEl.clientWidth;
    const viewportH = scrollEl.clientHeight;
    const rulerH = rulerCanvas() ? (rulerCanvas().height || 28) : 28;

    // ---- horizontal: fit full project duration into (viewport - track-head column) ----
    const laneViewportW = Math.max(50, viewportW - TRACK_HEAD_WIDTH);
    const neededPxPerSec = durationSec > 0 ? laneViewportW / durationSec : PX_PER_SEC_MAX;
    pxPerSec = Math.max(PX_PER_SEC_MIN, Math.min(PX_PER_SEC_MAX, neededPxPerSec));
    const zoomRangeEl = document.getElementById('zoomRange');
    if (zoomRangeEl) zoomRangeEl.value = pxPerSec;

    // ---- vertical: fit every audio+motion track's row height into (viewport - ruler) ----
    const laneViewportH = Math.max(10, viewportH - rulerH);
    const audioCount = (project.audioTracks || []).length;
    const motionCount = (project.motionTracks || []).length;
    const totalTracks = audioCount + motionCount;
    if (totalTracks > 0) {
      // Binary-search vZoomFactor (height scales monotonically with it) for
      // the largest value whose resulting total row-height sum still fits —
      // cheaper than inverting audioLaneHeight/motionLaneHeight's floor/
      // ceiling clamps analytically, and this only runs on a button click.
      function totalHeightAtZoom(z) {
        let sum = 0;
        for (const t of project.audioTracks || []) sum += audioLaneHeight(isCollapsed(t.id), z);
        for (const t of project.motionTracks || []) sum += motionLaneHeight(isCollapsed(t.id), z);
        return sum;
      }
      let lo = VZOOM_MIN, hi = VZOOM_MAX;
      if (totalHeightAtZoom(hi) <= laneViewportH) {
        vZoomFactor = hi; // everything fits even at max zoom — use it, no need to shrink
      } else if (totalHeightAtZoom(lo) > laneViewportH) {
        vZoomFactor = lo; // doesn't fit even at the zoom floor — clamp and accept scrolling
      } else {
        for (let i = 0; i < 24; i++) {
          const mid = (lo + hi) / 2;
          if (totalHeightAtZoom(mid) <= laneViewportH) lo = mid; else hi = mid;
        }
        vZoomFactor = lo;
      }
      const vZoomRangeEl = document.getElementById('vZoomRange');
      if (vZoomRangeEl) vZoomRangeEl.value = vZoomFactor;
    }

    render();
  }

  // ---- Zoom horizontally into a dragged timeframe (ruler Alt+drag) ----
  // "Zoom horizontally into selected timeframe" — sets pxPerSec so the
  // dragged [t0,t1] range exactly fills the current lane viewport width,
  // then scrolls so t0 sits at the left edge. Horizontal-only,
  // deliberately: vertical zoom/scroll is untouched, same scoping
  // discipline as zoomSelected()'s own horizontal-only fix (see that
  // function's own history — the user explicitly corrected an earlier
  // version of THAT feature for changing vertical zoom when it
  // shouldn't have; this new feature was designed correctly from the
  // start with that lesson already applied). A tiny time padding (5% of
  // the range, floor 0.1s) on each side keeps the selected range's own
  // edges from sitting flush against the viewport edge, matching
  // fitAll()/zoomSelected()'s existing "don't render edge content flush
  // against the edge" convention.
  function zoomToTimeframe(t0, t1) {
    const scrollEl = document.getElementById('timelineScroll');
    if (!scrollEl || !project) return;
    if (t1 <= t0) return; // degenerate/zero-width drag — nothing to zoom into
    const padding = Math.max(0.1, (t1 - t0) * 0.05);
    const paddedT0 = Math.max(0, t0 - padding);
    const paddedT1 = t1 + padding;
    const span = paddedT1 - paddedT0;

    const viewportW = scrollEl.clientWidth;
    const laneViewportW = Math.max(50, viewportW - TRACK_HEAD_WIDTH);
    const neededPxPerSec = span > 0 ? laneViewportW / span : PX_PER_SEC_MAX;
    pxPerSec = Math.max(PX_PER_SEC_MIN, Math.min(PX_PER_SEC_MAX, neededPxPerSec));
    const zoomRangeEl = document.getElementById('zoomRange');
    if (zoomRangeEl) zoomRangeEl.value = pxPerSec;

    render();
    scrollEl.scrollLeft = Math.max(0, timeToX(paddedT0));
  }

  // ---- View-state persistence ("maintain a consistent experience on
  // page reload") ----
  // getViewState() snapshots everything a reload would otherwise lose:
  // horizontal zoom (pxPerSec), vertical zoom (vZoomFactor), and the
  // real scroll position (both axes) of #timelineScroll. setViewState()
  // is the inverse, applied by app.js right after a project loads —
  // app.js decides whether to call fitAll() (first time ever opening
  // this project) or setViewState() (a previously-saved view exists for
  // it), this module itself has no opinion on which. Scroll restoration
  // happens on the NEXT frame (via requestAnimationFrame), not
  // synchronously — render() must finish laying out the (now
  // differently-zoomed) content first, or the browser clamps scrollLeft/
  // scrollTop to the OLD (pre-render) content size and the restore
  // silently truncates to whatever fit at the stale size.
  function getViewState() {
    const scrollEl = document.getElementById('timelineScroll');
    return {
      pxPerSec,
      vZoomFactor,
      scrollLeft: scrollEl ? scrollEl.scrollLeft : 0,
      scrollTop: scrollEl ? scrollEl.scrollTop : 0,
    };
  }
  function setViewState(state) {
    if (!state) return;
    if (typeof state.pxPerSec === 'number') {
      pxPerSec = Math.max(PX_PER_SEC_MIN, Math.min(PX_PER_SEC_MAX, state.pxPerSec));
      const zoomRangeEl = document.getElementById('zoomRange');
      if (zoomRangeEl) zoomRangeEl.value = pxPerSec;
    }
    if (typeof state.vZoomFactor === 'number') {
      vZoomFactor = Math.max(VZOOM_MIN, Math.min(VZOOM_MAX, state.vZoomFactor));
      const vZoomRangeEl = document.getElementById('vZoomRange');
      if (vZoomRangeEl) vZoomRangeEl.value = vZoomFactor;
    }
    render();
    const scrollEl = document.getElementById('timelineScroll');
    if (scrollEl) {
      requestAnimationFrame(() => {
        scrollEl.scrollLeft = state.scrollLeft || 0;
        scrollEl.scrollTop = state.scrollTop || 0;
      });
    }
  }

  // ---- Zoom to selected points ----
  // Same mental model as fitAll() above, but scoped to the current point
  // SELECTION instead of the whole project: horizontal zoom fits the
  // selected points' time span (with a little padding so edge points
  // aren't flush against the viewport edge), and vertical zoom/scroll
  // brings the tracks that actually HAVE a selected point into view.
  // Live-computed at click time against current selection/viewport —
  // never cached, same discipline as fitAll().
  function zoomSelected() {
    const scrollEl = document.getElementById('timelineScroll');
    if (!scrollEl || !project) return;
    const selected = getSelectedPoints();
    if (selected.length === 0) return; // nothing to zoom to — caller (app.js) should disable the button in this case

    // ---- resolve selected point ids to their actual {t, trackId} data ----
    let minT = Infinity, maxT = -Infinity;
    const selectedTrackIds = new Set();
    for (const { trackId, pointId } of selected) {
      const track = project.motionTracks.find((t) => t.id === trackId);
      if (!track) continue;
      const point = (track.curve.points || []).find((p) => p.id === pointId);
      if (!point) continue;
      selectedTrackIds.add(trackId);
      minT = Math.min(minT, point.t);
      maxT = Math.max(maxT, point.t);
    }
    if (!isFinite(minT)) return; // selection existed but none of its points could be resolved (stale ids) — nothing sane to zoom to

    const viewportW = scrollEl.clientWidth;
    const laneViewportW = Math.max(50, viewportW - TRACK_HEAD_WIDTH);

    // ---- horizontal: fit the selection's time span, with padding ----
    // A single selected point (minT === maxT) has zero span — pad it out
    // to a small fixed window around that instant rather than computing
    // an infinite/undefined zoom level.
    const rawSpan = maxT - minT;
    const PADDING_FRACTION = 0.1; // 10% of the span on each side, so edge points aren't flush against the viewport edge
    const MIN_WINDOW_SEC = 2; // floor for a single-point or near-zero-span selection
    const paddedSpan = Math.max(MIN_WINDOW_SEC, rawSpan * (1 + PADDING_FRACTION * 2));
    const windowStart = Math.max(0, minT - (paddedSpan - rawSpan) / 2);

    const neededPxPerSec = laneViewportW / paddedSpan;
    pxPerSec = Math.max(PX_PER_SEC_MIN, Math.min(PX_PER_SEC_MAX, neededPxPerSec));
    const zoomRangeEl = document.getElementById('zoomRange');
    if (zoomRangeEl) zoomRangeEl.value = pxPerSec;

    // ---- vertical: scroll to bring the relevant tracks into view, but
    // do NOT change vertical zoom — "zoom selected should only zoom in
    // the horizontal axis" (direct correction; the original version also
    // computed/applied a vertical zoom level here, same as fitAll()).
    // vZoomFactor is left completely untouched; only scrollTop below
    // moves, so whatever vertical zoom the user already had stays
    // exactly as it was.
    const relevantMotionTracks = (project.motionTracks || []).filter((t) => selectedTrackIds.has(t.id));

    render();

    // ---- scroll so the selection's time window AND the first relevant track are actually visible ----
    // render() rebuilds all track rows, so this must run after it.
    scrollEl.scrollLeft = Math.max(0, timeToX(windowStart));
    if (relevantMotionTracks.length > 0) {
      const firstRow = container().querySelector(`.track-row[data-track-id="${relevantMotionTracks[0].id}"]`);
      if (firstRow) scrollEl.scrollTop = Math.max(0, firstRow.offsetTop - 4);
    }
  }

  function render() {
    if (!project) { container().innerHTML = ''; return; }
    const totalWidth = Math.max(800, timeToX(durationSec) + 200);
    rulerCanvas().width = totalWidth;
    container().innerHTML = '';
    container().style.width = totalWidth + 'px';

    project.audioTracks.forEach((track) => container().appendChild(renderAudioTrack(track, totalWidth)));
    project.motionTracks.forEach((track) => container().appendChild(renderMotionTrack(track, totalWidth)));

    drawRuler();
    updatePunchOverlay();
  }

  function drawRuler() {
    const canvas = rulerCanvas();
    const ctx = canvas.getContext('2d');
    const w = canvas.width, h = canvas.height;
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = '#1c1f26';
    ctx.fillRect(0, 0, w, h);

    // punch segment shading on the ruler itself
    if (punchIn !== null && punchOut !== null) {
      ctx.fillStyle = 'rgba(225, 85, 85, 0.25)';
      ctx.fillRect(timeToX(punchIn), 0, timeToX(punchOut) - timeToX(punchIn), h);
    }
    // "Zoom horizontally into selected timeframe" — Alt+drag preview
    // shading, visually distinct (blue, not punch-red) so it's never
    // confused with the punch-record range while both are shown on the
    // same ruler. Drawn on top of (after) the punch shading so an
    // Alt-drag started while a punch range exists stays visible.
    if (zoomRangePreview) {
      ctx.fillStyle = 'rgba(78, 154, 241, 0.3)';
      ctx.fillRect(timeToX(zoomRangePreview.t0), 0, timeToX(zoomRangePreview.t1) - timeToX(zoomRangePreview.t0), h);
    }

    ctx.strokeStyle = '#444';
    ctx.fillStyle = '#8b909c';
    ctx.font = '10px monospace';
    const step = pxPerSec > 150 ? 1 : pxPerSec > 40 ? 5 : 10;
    for (let t = 0; t <= durationSec + step; t += step) {
      const x = timeToX(t);
      ctx.beginPath();
      ctx.moveTo(x, h - 8);
      ctx.lineTo(x, h);
      ctx.stroke();
      ctx.fillText(formatTime(t), x + 2, h - 10);
    }
    // playhead
    ctx.strokeStyle = '#e15555';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(timeToX(playheadSec), 0);
    ctx.lineTo(timeToX(playheadSec), h);
    ctx.stroke();
    ctx.lineWidth = 1;
  }

  function formatTime(t) {
    const m = Math.floor(t / 60);
    const s = Math.floor(t % 60);
    return `${m}:${String(s).padStart(2, '0')}`;
  }

  function drawAllPlayheads() {
    document.querySelectorAll('.lane-playhead').forEach((el) => {
      el.style.left = timeToX(playheadSec) + 'px';
    });
  }

  // ---- Punch-selection overlay: ONE full-height strip, not per-lane boxes ----
  // Previously each track-lane got its own small `.punch-overlay` div,
  // absolutely positioned WITHIN that lane — so it only ever spanned one
  // lane's height (not a true "this time range, across every track" DAW
  // punch/loop highlight) and, because it lived inside a lane that itself
  // could be repositioned/resized by collapse+vertical-zoom changes, it
  // could visually drift out of alignment with the ruler's own In/Out
  // markers. Fixed by using a SINGLE overlay element (`#punchOverlayFull`,
  // a sibling of `#tracksContainer` inside `#timelineScroll`, see
  // index.html/style.css) whose left/width come from the exact same
  // `timeToX()` the ruler and curves use (so it's always pixel-aligned
  // with the ruler's shaded punch region), offset by `TRACK_HEAD_WIDTH` to
  // land in the same coordinate space as lane content (which starts AFTER
  // the sticky head column), and whose top/height span from just below
  // the ruler down through the full rendered height of every track row —
  // not one lane's height. Being a plain absolutely-positioned element
  // inside the same scrollable `#timelineScroll` container as
  // `#tracksContainer` (not `position:fixed`/`sticky`), it scrolls
  // together with the track content on both axes automatically — no
  // manual scroll-offset tracking needed, unlike the sticky ruler which
  // needs its own `position:sticky` treatment for VERTICAL scroll only.
  function punchOverlayEl() { return document.getElementById('punchOverlayFull'); }
  function updatePunchOverlay() {
    const el = punchOverlayEl();
    if (!el) return;
    if (punchIn === null || punchOut === null) {
      el.style.display = 'none';
      return;
    }
    const rulerH = rulerCanvas() ? rulerCanvas().offsetHeight : 28;
    const contentH = container().offsetHeight; // sum of every rendered track-row's actual height
    el.style.display = 'block';
    el.style.top = rulerH + 'px';
    el.style.height = Math.max(0, contentH) + 'px';
    el.style.left = (TRACK_HEAD_WIDTH + timeToX(punchIn)) + 'px';
    el.style.width = Math.max(0, timeToX(punchOut) - timeToX(punchIn)) + 'px';
  }

  // ---- Audio track row ----
  function renderAudioTrack(track, totalWidth) {
    const row = document.createElement('div');
    row.className = 'track-row audio-track';
    row.dataset.trackId = track.id;
    trackPointer(row, 'audio', track.id);

    const collapsed = isCollapsed(track.id);
    const headH = audioLaneHeight(collapsed);
    const scale = headScale();

    const head = document.createElement('div');
    head.className = 'track-head' + (collapsed ? ' collapsed' : '');
    head.style.fontSize = (11 * scale) + 'px';
    head.style.gap = Math.max(2, 4 * scale) + 'px';
    head.style.padding = `${Math.max(2, 6 * scale)}px ${Math.max(2, 8 * scale)}px`;
    head.innerHTML = `
      <div class="row">
        <button class="collapse-toggle" data-action="toggle-collapse" title="${collapsed ? 'Expand' : 'Collapse'} track controls">${collapsed ? '▸' : '▾'}</button>
        <button class="track-name-trigger" data-action="edit-track" title="Edit name/color">
          <span class="track-color-dot" style="background:${track.color}"></span>
          ${escapeAttr(track.name)}
        </button>
        <button class="reorder-btn" data-action="move-up" title="Move track up">▲</button>
        <button class="reorder-btn" data-action="move-down" title="Move track down">▼</button>
      </div>
      <div class="track-head-extra" style="${collapsed ? 'display:none' : ''}">
        <div class="row">
          <button data-action="add-clip" title="Add another audio segment to this track, placed after the last existing clip">+ Add clip</button>
        </div>
        <div class="row" style="font-size:10px;color:#8b909c">${track.clips && track.clips.length ? `${track.clips.length} clip(s)` : '(no clips)'}</div>
        <div class="row">
          <button data-action="delete" style="font-size:11px;color:#e15555">Delete track</button>
        </div>
      </div>
    `;
    head.querySelector('[data-action="toggle-collapse"]').addEventListener('click', () => toggleCollapsed(track.id));
    head.querySelector('[data-action="edit-track"]').addEventListener('click', () => openTrackEditModal('audio', track));
    head.querySelector('[data-action="move-up"]').addEventListener('click', () => onChange('audio-reorder', track.id, { direction: 'up' }));
    head.querySelector('[data-action="move-down"]').addEventListener('click', () => onChange('audio-reorder', track.id, { direction: 'down' }));
    const deleteBtn = head.querySelector('[data-action="delete"]');
    if (deleteBtn) deleteBtn.addEventListener('click', () => {
      // Same confirm-then-delete pattern as motion tracks' "Delete track"
      // button — deleting also removes every one of this track's
      // clips' audio files on disk (server-side, see
      // project-store.js's deleteAudioTrack).

      if (confirm(`Delete audio track "${track.name}"? This also removes all ${(track.clips || []).length} of its audio clip(s).`)) onChange('audio-delete', track.id, {});
    });
    const addClipBtn = head.querySelector('[data-action="add-clip"]');
    if (addClipBtn) addClipBtn.addEventListener('click', () => {
      // "Place more than one file (segment) of audio on any single
      // audio track" — the new clip is placed right after the last
      // existing clip ends (or at t=0 if this track has none yet), a
      // sensible default starting point that avoids silently
      // overlapping existing clips; the user can then drag it to
      // wherever they actually want it.
      let startAt = 0;
      for (const clip of track.clips || []) {
        const buf = AudioEngine.getClipBuffer(clip.id);
        const end = clip.startTime + (buf ? buf.duration : 0);
        startAt = Math.max(startAt, end);
      }
      window.__addClipToTrackId = track.id;
      window.__addClipStartTime = startAt;
      document.getElementById('audioFileInput').click();
    });

    const lane = document.createElement('div');
    lane.className = 'track-lane';
    lane.style.width = totalWidth + 'px';
    lane.style.height = headH + 'px';

    const canvas = document.createElement('canvas');
    canvas.width = totalWidth;
    canvas.height = headH;
    lane.appendChild(canvas);

    const playheadEl = document.createElement('div');
    playheadEl.className = 'lane-playhead';
    playheadEl.style.cssText = 'position:absolute;top:0;bottom:0;width:1px;background:#e15555;pointer-events:none;';
    lane.appendChild(playheadEl);

    renderMarkers(lane, track, totalWidth, 'audio');

    // ---- Per-clip waveform + draggable positioning block ----
    // "I want to be able to move the waveforms to specific starting
    // points, and ... place more than one file (segment) of audio on
    // any single audio track." Each clip in track.clips[] draws its own
    // waveform at its own pixel offset (xOffset = timeToX(clip.
    // startTime)) on the SHARED lane canvas, and gets its own invisible
    // (but hit-testable) drag-handle div overlaid on top of that same
    // region — dragging it left/right updates clip.startTime, both
    // live (so the waveform visibly follows the drag) and persisted
    // (via onChange('audio-clip-move', ...) on release).
    const ctx2d = canvas.getContext('2d');
    ctx2d.clearRect(0, 0, totalWidth, headH);
    for (const clip of track.clips || []) {
      const peaks = clip._peaks;
      const buf = AudioEngine.getClipBuffer(clip.id);
      const clipDuration = buf ? buf.duration : 0;
      const xOffset = timeToX(clip.startTime);
      const clipWidthPx = Math.max(4, timeToX(clipDuration));
      if (peaks) Waveform.draw(ctx2d, peaks, xOffset, clipWidthPx, headH, track.color);

      const handle = document.createElement('div');
      handle.className = 'clip-drag-handle';
      handle.dataset.clipId = clip.id;
      handle.title = `${clip.fileName || ''} — drag to reposition, double-click/tap for clip info`;
      handle.style.left = xOffset + 'px';
      handle.style.width = clipWidthPx + 'px';
      handle.style.height = headH + 'px';
      lane.appendChild(handle);

      handle.addEventListener('mousedown', (e) => {
        e.preventDefault();
        clipDrag = { trackId: track.id, clipId: clip.id, startClientX: e.clientX, originalStartTime: clip.startTime };
      });
      handle.addEventListener('touchstart', (e) => {
        e.preventDefault();
        clipDrag = { trackId: track.id, clipId: clip.id, startClientX: e.touches[0].clientX, originalStartTime: clip.startTime };
      }, { passive: false });
      handle.addEventListener('dblclick', (e) => {
        e.stopPropagation(); // don't also trigger the lane's own dblclick-adds-a-marker handler below
        openClipInfoModal(track.id, clip.id);
      });
    }

    lane.addEventListener('dblclick', (e) => {
      if (e.target.closest('.marker-flag')) return; // that's "edit this marker"
      const rect = lane.getBoundingClientRect();
      addMarker('audio', track.id, xToTime(e.clientX - rect.left));
    });

    row.appendChild(head);
    row.appendChild(lane);
    return row;
  }

  // ---- Motion track row ----
  function renderMotionTrack(track, totalWidth) {
    const row = document.createElement('div');
    row.className = 'track-row motion-track';
    row.dataset.trackId = track.id;
    trackPointer(row, 'motion', track.id);

    const collapsed = isCollapsed(track.id);
    const headH = motionLaneHeight(collapsed);
    const scale = headScale();

    const head = document.createElement('div');
    head.className = 'track-head' + (collapsed ? ' collapsed' : '');
    head.style.fontSize = (11 * scale) + 'px';
    head.style.gap = Math.max(2, 4 * scale) + 'px';
    head.style.padding = `${Math.max(2, 6 * scale)}px ${Math.max(2, 8 * scale)}px`;
    // "The settings and buttons of the automation tracks are still on
    // the track. I want them moved to the modal that opens when
    // clicking on the track name. Everything except name and the rec
    // enable." Everything that used to live here except name/Rec/
    // Enabled has moved into openTrackEditModal()'s motion-only fields
    // section below — opened by the SAME track-name button that
    // already opened it for editing name/color.
    //
    // "Remove the 'Collapsed (shorter lane)' checkbox, and move the
    // 'Enabled' checkbox from the modal back to the track, next to
    // 'Rec'." Enabled is back here, right next to Rec, exactly as
    // asked (it previously lived here too, before an earlier round
    // moved it into the modal along with everything else — now
    // deliberately un-done for just this one control). The
    // collapse/expand feature itself (isCollapsed()/toggleCollapsed())
    // is UNCHANGED — collapsed is still the default state for any
    // track id not in expandedTracks — there's simply no UI control
    // anywhere to toggle it right now (the modal's checkbox was
    // removed, not replaced). The rec-activity dot/readout stays too,
    // deliberately as a passive STATUS indicator (not a setting or a
    // button the user interacts with) — it's the only way to see live
    // capture is actually happening DURING a recording pass without
    // opening the modal.
    head.innerHTML = `
      <div class="row">
        <button class="track-name-trigger" data-action="edit-track" title="Edit name, color, and every other setting for this track">
          <span class="track-color-dot" style="background:${track.color}"></span>
          ${escapeAttr(track.name)}
        </button>
      </div>
      <div class="row">
        <label style="font-size:11px" title="Record-arm: include this track in the next recording pass (requires a MIDI binding too)"><input type="checkbox" data-field="armed" ${track.armed ? 'checked' : ''}/> Rec</label>
        <!-- "Enabled: stream this track's automation to the motors
             during playback/recording (unchecked = held/skipped)."
             Presentation-only flip of the underlying 'muted' field
             (checked = !muted) — the field/WS-protocol/server logic
             are all unchanged and still speak 'muted' everywhere else
             in the codebase; see this same reasoning in the (removed)
             modal checkbox's old comment history. -->
        <label style="font-size:11px" title="Enabled: stream this track's automation to the motors during playback/recording (unchecked = held/skipped)"><input type="checkbox" data-field="enabled" ${!track.muted ? 'checked' : ''}/> Enabled</label>
        <!-- Real-time recording-activity feedback: shows live whether
             CAPTURE is actually happening for THIS track right now,
             beyond just watching the curve line appear on the canvas
             (which only visibly moves once density is high enough to
             look continuous). Driven by app.js from the 'armed' and
             'recording_sample' WS messages — see setRecordingIndicator()
             there. Deliberately lightweight: a dot + tiny sample-count/
             last-value readout, not a new UI feature. If capture is
             ever silently broken again in the future (a new regression
             of this same class of bug), this makes it immediately
             visible DURING the pass instead of only discoverable by
             checking the saved project afterward. -->
        <span class="rec-activity-dot" data-rec-dot title="Recording activity for this track"></span>
        <span class="rec-activity-readout" data-rec-readout style="font-size:10px;color:#8b909c"></span>
      </div>
    `;
    head.querySelector('[data-action="edit-track"]').addEventListener('click', () => openTrackEditModal('motion', track));
    head.querySelector('[data-field="armed"]').addEventListener('change', (e) => {
      track.armed = e.target.checked;
      // WS FIRST, synchronously, with zero delay: this is what the
      // server's recording-decision logic (arm_record, capture-time
      // gating) actually reads, applied to its in-memory
      // transport.trackFlags the instant this message is processed —
      // see server/index.js's 'set_track_flags' handler + README. The
      // HTTP PATCH below is kept for durable disk persistence only (so
      // a reload reflects this), NOT gated/awaited before letting the
      // user proceed to click Record — there is no race to protect
      // against here any more because the WS path has zero disk
      // round-trip in it at all.
      Ws.send({ type: 'set_track_flags', trackId: track.id, armed: track.armed });
      onChange('motion', track.id, { armed: track.armed });
    });
    head.querySelector('[data-field="enabled"]').addEventListener('change', (e) => {
      track.muted = !e.target.checked;
      // WS-first, same architecture as armed above — mute also matters
      // DURING an active recording pass (gates capture + live serial
      // output), so no stop/restart of the pass is needed for this to
      // take effect. Also refreshes the modal's own (now-removed-but-
      // formerly-shared) state if it happens to be open for this same
      // track from some other code path — harmless no-op otherwise.
      Ws.send({ type: 'set_track_flags', trackId: track.id, muted: track.muted });
      onChange('motion', track.id, { muted: track.muted });
      refreshTrackEditModal(track.id);
    });

    const lane = document.createElement('div');
    lane.className = 'track-lane';
    lane.style.width = totalWidth + 'px';
    lane.style.height = headH + 'px';

    const canvas = document.createElement('canvas');
    canvas.width = totalWidth;
    canvas.height = headH;
    lane.appendChild(canvas);

    const playheadEl = document.createElement('div');
    playheadEl.className = 'lane-playhead';
    playheadEl.style.cssText = 'position:absolute;top:0;bottom:0;width:1px;background:#e15555;pointer-events:none;';
    lane.appendChild(playheadEl);

    renderMarkers(lane, track, totalWidth, 'motion');
    drawMotionCurve(canvas, track);
    attachMotionMouseHandlers(canvas, lane, track);

    row.appendChild(head);
    row.appendChild(lane);
    return row;
  }

  function valueToY(v, track, height) {
    const frac = (v - track.min) / (track.max - track.min || 1);
    return height - frac * height;
  }
  function yToValue(y, track, height) {
    const frac = 1 - y / height;
    // Relay track: on/off only — the upper half of the lane is 1, the lower 0.
    if (isRelayTrack(track)) return frac >= 0.5 ? 1 : 0;
    return track.min + frac * (track.max - track.min);
  }
  function isRelayTrack(track) {
    return !!(track && track.hardwareTarget && track.hardwareTarget.axis === 'relay');
  }
  // A relay switches at a point and holds until the next one.
  function newPointInterp(track) {
    return isRelayTrack(track) ? 'step' : (track.curve.defaultInterp || 'ease');
  }

  function drawMotionCurve(canvas, track) {
    const ctx = canvas.getContext('2d');
    const w = canvas.width, h = canvas.height;
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = '#1a1c22';
    ctx.fillRect(0, 0, w, h);

    const pts = [...(track.curve.points || [])].sort((a, b) => a.t - b.t);
    if (pts.length === 0) {
      ctx.fillStyle = '#555';
      ctx.font = '11px sans-serif';
      ctx.fillText('Click to add automation points, or use MIDI Learn + Record', 10, h / 2);
      return;
    }

    ctx.strokeStyle = track.color;
    ctx.lineWidth = 2;
    ctx.beginPath();
    for (let i = 0; i < pts.length; i++) {
      const x = timeToX(pts[i].t);
      const y = valueToY(pts[i].v, track, h);
      if (i === 0) ctx.moveTo(x, y);
      if (i < pts.length - 1) {
        const next = pts[i + 1];
        const nx = timeToX(next.t);
        const ny = valueToY(next.v, track, h);
        const interp = pts[i].interp || track.curve.defaultInterp || 'ease';
        if (interp === 'step') {
          ctx.lineTo(nx, y);
          ctx.lineTo(nx, ny);
        } else if (interp === 'ease') {
          const steps = Math.max(2, Math.floor((nx - x) / 4));
          for (let s = 1; s <= steps; s++) {
            const frac = s / steps;
            const eased = 0.5 - 0.5 * Math.cos(Math.PI * frac);
            ctx.lineTo(x + (nx - x) * frac, y + (ny - y) * eased);
          }
        } else {
          ctx.lineTo(nx, ny);
        }
      }
    }
    ctx.stroke();

    // draw points
    for (const p of pts) {
      const x = timeToX(p.t);
      const y = valueToY(p.v, track, h);
      const selected = isSelected(track.id, p.id);
      // Selected points get a highlight ring (larger radius, accent-
      // colored outline) in addition to their normal fill, so a glance
      // across potentially several tracks' worth of lanes makes it
      // immediately clear which points are currently selected.
      if (selected) {
        ctx.beginPath();
        ctx.arc(x, y, 8, 0, Math.PI * 2);
        ctx.strokeStyle = '#4e9af1';
        ctx.lineWidth = 2;
        ctx.stroke();
        ctx.lineWidth = 1;
      }
      ctx.beginPath();
      ctx.arc(x, y, 5, 0, Math.PI * 2);
      ctx.fillStyle = selected ? '#ffffff' : track.color;
      ctx.fill();
      ctx.strokeStyle = '#000';
      ctx.stroke();
    }
  }

  function findPointNear(track, x, y, height) {
    const pts = track.curve.points || [];
    for (const p of pts) {
      const px = timeToX(p.t);
      const py = valueToY(p.v, track, height);
      if (Math.abs(px - x) < 8 && Math.abs(py - y) < 8) return p;
    }
    return null;
  }

  // Point-editing + multi-selection interaction model (see header comment
  // + the "Point multi-selection" section above for the full design):
  //   - Click an EXISTING point (no drag): SELECTS it (replacing any prior
  //     selection unless Shift/Ctrl/Cmd is held, in which case it's added
  //     to/removed from the current multi-track selection). Chosen over
  //     "click opens the editor" because selection is now the more common
  //     action (so it can be followed by Delete, or extended with more
  //     shift-clicks/marquee-drags across tracks) — opening the numeric
  //     editor for a single point is now a deliberate DOUBLE-click, a
  //     discoverable and standard "more detail" gesture.
  //   - Double-click an existing point: opens the point-editor popover
  //     (numeric time/value/interp entry + delete), same popover as before.
  //   - Click+drag an existing point: repositions it (unchanged), and also
  //     selects it as a side effect (so you immediately see what you just
  //     moved highlighted).
  //   - Click EMPTY lane space (no drag): adds a new point there (unchanged
  //     prior behavior) — still the primary quick-add gesture.
  //   - Click+drag EMPTY lane space: marquee-selects every point (across
  //     every motion track whose lane the rectangle overlaps) the dragged
  //     rectangle encloses, instead of adding+dragging a new point — see
  //     performMarqueeSelect() + the window-level mousemove/mouseup pair
  //     registered in init(). Distinguishing "about to add a point" vs
  //     "about to marquee-select" is done by movement distance, exactly
  //     the same threshold-based click-vs-drag disambiguation already used
  //     for existing points and the ruler's punch-drag.
  function attachMotionMouseHandlers(canvas, lane, track) {
    let dragState = null; // {point, moved}
    let pendingAdd = null; // {x, y, startClientX, startClientY} — mousedown on empty space, not yet resolved to add-point vs marquee-select

    canvas.addEventListener('mousedown', (e) => {
      const rect = canvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      const hit = findPointNear(track, x, y, canvas.height);
      if (hit) {
        dragState = { point: hit, moved: false };
      } else {
        // Don't add the point immediately — wait to see if this resolves
        // to a plain click (add point, prior behavior) or a drag (marquee
        // select, new behavior). See marqueeDrag's window-level
        // mousemove/mouseup handlers registered in init().
        pendingAdd = { x, y };
        marqueeDrag = { startClientX: e.clientX, startClientY: e.clientY, moved: false, pendingAddTrack: track, pendingAddCanvas: canvas, pendingAddX: x, pendingAddY: y };
      }
    });

    // "On the laptop, clicking on the automation sample point does not
    // open the modal" -- there used to be a canvas.addEventListener
    // ('dblclick', ...) here, relying on the BROWSER's own native
    // double-click detection. That requires both clicks to land on the
    // SAME DOM element within the browser's own time/distance
    // threshold -- but a plain click's mouseup handler below calls
    // selectOnly()/toggleSelect(), which calls render(), which tears
    // down and rebuilds EVERY track's canvas from scratch. By the time
    // the second click of a double-click arrives, it lands on a
    // brand-new <canvas> element with zero click history -- the
    // browser has no way to know it's a "second click on the same
    // thing", so native dblclick silently never fires. Confirmed via a
    // real two-separate-click CDP repro (not a synthetic dblclick
    // event, which doesn't exercise this path) showing the canvas
    // element itself differs between the two clicks.
    //
    // Fixed exactly like the existing touch double-TAP detection just
    // above this function (lastTapTrackId/lastTapPointId/lastTapTimeMs)
    // -- manual double-click detection keyed by track+point id, kept at
    // MODULE level (not in this closure) so it survives the render()
    // rebuild between the two clicks. Reusing the SAME state variables
    // the touch path already uses is deliberate and safe: mouse and
    // touch are mutually exclusive on any one device in practice, and
    // the semantics (same point, within DOUBLE_TAP_MS) are identical
    // either way.

    canvas.addEventListener('mousemove', (e) => {
      if (!dragState) return;
      dragState.moved = true;
      const rect = canvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = Math.max(0, Math.min(canvas.height, e.clientY - rect.top));
      dragState.point.t = Math.max(0, xToTime(x));
      dragState.point.v = yToValue(y, track, canvas.height);
      track.curve.points.sort((a, b) => a.t - b.t);
      drawMotionCurve(canvas, track);
      notifyPreview('points', track.id, track.curve.points);
    });

    window.addEventListener('mouseup', (e) => {
      if (dragState) {
        if (dragState.moved && !dragState.isNew) {
          onChange('motion-point-update', track.id, dragState.point);
          selectOnly(track.id, dragState.point.id); // see interaction-model comment: a drag also selects what you moved
          lastTapTrackId = null; lastTapPointId = null; // a drag never counts as part of a double-click sequence
        } else if (dragState.moved && dragState.isNew) {
          onChange('motion-point-update', track.id, dragState.point);
          selectOnly(track.id, dragState.point.id);
          lastTapTrackId = null; lastTapPointId = null;
        } else if (!dragState.moved) {
          // Plain click on an existing point: check for a double-click
          // FIRST (see this function's own header comment for why
          // native dblclick can't be relied on here) -- if it is one,
          // open the point editor instead of (re-)selecting. Otherwise,
          // SELECT as before (toggle-add with Shift/Ctrl/Cmd, replace
          // otherwise).
          const now = Date.now();
          const isDoubleClick = lastTapTrackId === track.id && lastTapPointId === dragState.point.id && (now - lastTapTimeMs) < DOUBLE_TAP_MS;
          if (isDoubleClick) {
            lastTapTrackId = null; lastTapPointId = null; lastTapTimeMs = 0;
            openPointEditor(track, dragState.point, canvas);
          } else {
            if (e.shiftKey || e.ctrlKey || e.metaKey) toggleSelect(track.id, dragState.point.id);
            else selectOnly(track.id, dragState.point.id);
            lastTapTrackId = track.id;
            lastTapPointId = dragState.point.id;
            lastTapTimeMs = now;
          }
        }
        dragState = null;
      }
      pendingAdd = null; // actual resolution of pendingAdd happens in the global marqueeDrag mouseup handler (init()) — see its comment for why
    });

    // ---- Touch equivalents (iPad: no mouse, no modifier keys) ----
    // Maps each existing mouse gesture onto touch exactly, reusing the
    // SAME dragState/marqueeDrag objects and the SAME resulting calls
    // (onChange, selectOnly/toggleSelect, openPointEditor,
    // performMarqueeSelect) the mouse path already uses — so touch and
    // mouse can never produce different end results for the same
    // gesture:
    //   - touchstart on an existing point: start a potential drag,
    //     exactly like mousedown on a point.
    //   - touchstart on empty space: exactly like mousedown on empty
    //     space — registers as marqueeDrag's pendingAdd candidate,
    //     resolved as "tap to add" or "drag to marquee-select" by the
    //     global touchmove/touchend pair in init().
    //   - touchmove while dragging a point: same math as mousemove.
    //   - touchend on a point with no movement: SELECT — and if this
    //     is the second tap on the SAME point within DOUBLE_TAP_MS,
    //     open the point editor instead (the touch equivalent of
    //     dblclick, since touch has no native double-click event).
    //     Uses the touch multi-select toggle (see its own comment)
    //     instead of a held modifier key for "add to selection".
    // e.preventDefault() throughout + touch-action:none in CSS (see
    // style.css's ".track-lane canvas" rule) together stop iOS
    // Safari's native page-pan from competing with the drag.
    canvas.addEventListener('touchstart', (e) => {
      // Two-finger touches are reserved for timeline pan (see init()'s
      // scrollEl() touchstart/touchmove pair) — back off entirely so a
      // pan gesture that happens to start over a canvas doesn't ALSO
      // register as a point-add/drag using the first finger's position.
      // abortOneFingerEdits() (on #timelineScroll, which this event
      // bubbles to next) clears this lane's drag and puts back a point
      // the first finger had already moved; clearing dragState here
      // first would lose the point's original position.
      if (e.touches.length >= 2) return;
      const touch = e.touches[0];
      if (!touch) return;
      e.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const x = touch.clientX - rect.left;
      const y = touch.clientY - rect.top;
      const hit = findPointNear(track, x, y, canvas.height);
      if (hit) {
        dragState = { point: hit, moved: false };
        const origT = hit.t, origV = hit.v;
        abortPointTouch = () => {
          if (dragState && dragState.moved) {
            dragState.point.t = origT;
            dragState.point.v = origV;
            track.curve.points.sort((a, b) => a.t - b.t);
            drawMotionCurve(canvas, track);
            notifyPreview('points', track.id, track.curve.points);
          }
          dragState = null;
          pendingAdd = null;
        };
      } else {
        abortPointTouch = null;
        pendingAdd = { x, y };
        marqueeDrag = { startClientX: touch.clientX, startClientY: touch.clientY, moved: false, pendingAddTrack: track, pendingAddCanvas: canvas, pendingAddX: x, pendingAddY: y };
      }
    }, { passive: false });

    canvas.addEventListener('touchmove', (e) => {
      if (!dragState) return; // empty-space drags (marquee) are handled by the global touchmove in init()
      if (e.touches.length >= 2) return; // a two-finger pan took over (abortOneFingerEdits)
      const touch = e.touches[0];
      if (!touch) return;
      e.preventDefault();
      dragState.moved = true;
      const rect = canvas.getBoundingClientRect();
      const x = touch.clientX - rect.left;
      const y = Math.max(0, Math.min(canvas.height, touch.clientY - rect.top));
      dragState.point.t = Math.max(0, xToTime(x));
      dragState.point.v = yToValue(y, track, canvas.height);
      track.curve.points.sort((a, b) => a.t - b.t);
      drawMotionCurve(canvas, track);
      notifyPreview('points', track.id, track.curve.points);
    }, { passive: false });

    canvas.addEventListener('touchend', (e) => {
      if (!dragState) { pendingAdd = null; return; } // empty-space case resolved by the global touchend in init()
      e.preventDefault();
      if (dragState.moved) {
        onChange('motion-point-update', track.id, dragState.point);
        selectOnly(track.id, dragState.point.id); // a drag also selects what you moved, matching the mouse path
        lastTapTrackId = null; lastTapPointId = null; // a drag never counts as part of a double-tap sequence
      } else {
        const now = Date.now();
        const isDoubleTap = lastTapTrackId === track.id && lastTapPointId === dragState.point.id && (now - lastTapTimeMs) < DOUBLE_TAP_MS;
        if (isDoubleTap) {
          openPointEditor(track, dragState.point, canvas); // touch equivalent of dblclick
          lastTapTrackId = null; lastTapPointId = null; lastTapTimeMs = 0;
        } else {
          // Plain tap: SELECT — touch multi-select toggle is the
          // equivalent of holding Shift/Ctrl for a mouse click (see its
          // own comment above touchMultiSelect). NOTE: selectOnly/
          // toggleSelect below call render(), which rebuilds this exact
          // canvas + re-runs attachMotionMouseHandlers — see the
          // module-level lastTapTrackId/lastTapPointId/lastTapTimeMs
          // comment above for why this state survives that rebuild
          // while dragState/pendingAdd (fine to lose; they're per-
          // gesture) do not.
          if (touchMultiSelect) toggleSelect(track.id, dragState.point.id);
          else selectOnly(track.id, dragState.point.id);
          lastTapTrackId = track.id;
          lastTapPointId = dragState.point.id;
          lastTapTimeMs = now;
        }
      }
      dragState = null;
    }, { passive: false });
    canvas.addEventListener('touchcancel', () => { dragState = null; pendingAdd = null; });
  }

  // Same as ticking a track head's Rec / Enabled box, for callers that
  // have no checkbox to click (MIDI Map: the head may be collapsed, which
  // hides the boxes). field: 'armed' or 'muted'. Returns the track.
  function setTrackFlag(trackId, field, value) {
    const track = project && project.motionTracks.find((t) => t.id === trackId);
    if (!track || (field !== 'armed' && field !== 'muted')) return null;
    track[field] = !!value;
    Ws.send({ type: 'set_track_flags', trackId: track.id, [field]: track[field] });
    onChange('motion', track.id, { [field]: track[field] });
    render();
    refreshTrackEditModal(track.id);
    return track;
  }

  function openPointEditor(track, point, canvas) {
    // "Some modals are still not centered, the modal to edit automation
    // points is one of them" -- this used to manually position itself
    // near the clicked point via style.left/top with only a partial,
    // one-edge clamp (see the removed Math.min/Math.max calls, which
    // never accounted for the right/bottom/orientation at all). Now
    // reuses the exact same window.openModal()/closeAllModals()
    // machinery every other modal in the app already gets centering +
    // viewport-fit + orientation-safety from for free (see index.html's
    // #pointEditor, now a real .modal-dialog, and app.js's MODAL_IDS,
    // which #pointEditor was added to specifically so Escape/backdrop-
    // click/one-modal-at-a-time all work identically here too).
    window.openModal('pointEditor');
    document.getElementById('peTime').value = point.t.toFixed(3);
    const relay = isRelayTrack(track);
    document.getElementById('peValue').value = relay ? String(point.v >= 0.5 ? 1 : 0) : point.v.toFixed(2);
    document.getElementById('peInterp').value = relay ? 'step' : (point.interp || 'ease');
    // Relay: 0 (off) or 1 (on), always held to the next point.
    document.getElementById('peInterp').disabled = relay;

    document.getElementById('peApply').onclick = () => {
      point.t = Number(document.getElementById('peTime').value);
      point.v = Number(document.getElementById('peValue').value);
      point.interp = document.getElementById('peInterp').value;
      if (relay) { point.v = point.v >= 0.5 ? 1 : 0; point.interp = 'step'; }
      track.curve.points.sort((a, b) => a.t - b.t);
      onChange('motion-point-update', track.id, point);
      window.closeAllModals();
      render();
    };
    document.getElementById('peDelete').onclick = () => {
      track.curve.points = track.curve.points.filter((p) => p.id !== point.id);
      onChange('motion-point-delete', track.id, point);
      const set = selectedPoints.get(track.id);
      if (set) { set.delete(point.id); if (set.size === 0) selectedPoints.delete(track.id); notifySelectionChange(); }
      window.closeAllModals();
      render();
    };
    document.getElementById('peClose').onclick = () => { window.closeAllModals(); };
  }

  // ---- Track name/color editor — floating modal, shared by audio and
  // motion tracks (see index.html's #trackEditModal and the shared
  // #modalBackdrop app.js's openModal()/closeAllModals() already manage
  // for Project/MIDI/Service). Opened by tapping a track's name button
  // in its head (renderAudioTrack/renderMotionTrack below) — replaces
  // the old always-visible inline text input + tiny native color swatch,
  // which were cramped and easy to mis-tap on touch, especially once a
  // track head is collapsed to its minimum width. 'kind' is 'audio' or
  // 'motion', matching onChange's existing first argument so Apply can
  // persist through the exact same path the old inline inputs used. ----
  let currentEditingTrackKind = null;
  let currentEditingTrackId = null;
  function openTrackEditModal(kind, track) {
    // Tracked at module level so a 'midi_learned' WS message arriving
    // WHILE this modal is open (see app.js's Ws.on('midi_learned', ...)
    // + refreshTrackEditModal() below) can refresh the binding text/
    // Learn button in place, instead of the user seeing a stale "Move a
    // control…" button forever until they close and reopen the modal.
    // Previously this "just worked" because Timeline.render() rebuilt
    // the entire inline track head on every change — now that these
    // controls live in a modal OUTSIDE the track-row DOM, render()
    // rebuilding the row no longer touches them, so this explicit path
    // is needed to replace that behavior.
    currentEditingTrackKind = kind;
    currentEditingTrackId = track.id;
    // openModal/closeAllModals are app.js globals (plain <script>, same
    // top-level scope as Timeline — see app.js's MODAL_IDS, which
    // includes 'trackEditModal'). Reusing them (rather than duplicating
    // backdrop/open-one-at-a-time/Escape-closes logic here) means
    // Escape, backdrop-click, and "only one modal open at a time" all
    // just work for free, identically to Project/MIDI/Service.
    openModal('trackEditModal');

    const nameInput = document.getElementById('teName');
    const colorInput = document.getElementById('teColor');
    nameInput.value = track.name;
    colorInput.value = track.color;
    document.getElementById('teAddMarker').onclick = () => {
      window.closeAllModals();
      addMarker(kind, track.id, playheadSec);
    };

    // "The settings and buttons of the automation tracks are still on
    // the track. I want them moved to the modal that opens when
    // clicking on the track name. Everything except name and the rec
    // enable." This section is MOTION-ONLY — hidden entirely for audio
    // tracks, which still only need name+color here (unchanged). Every
    // field is populated fresh on EVERY open (not just once at modal-
    // creation time) since a different track's values need to replace
    // whatever the previously-opened track left behind — same "always
    // repopulate on open" discipline openClipInfoModal() already uses.
    const audioExtra = document.getElementById('teAudioExtra');
    audioExtra.style.display = kind === 'audio' ? '' : 'none';
    if (kind === 'audio') {
      // "allow the user to map tracks to real available audio
      // channels" -- the dropdown's options depend on the PROJECT's
      // selected audioOutput device (set in the Service modal), not
      // anything local to this track, so it's rebuilt from the
      // module's own `project` (kept current by setProject(), same
      // object this whole module already reads everywhere else) fresh
      // on every open rather than cached.
      const chSelect = document.getElementById('teOutputChannel');
      chSelect.innerHTML = project.audioOutput
        ? '<option value="">– (unmapped, won\'t play on the server output) –</option>'
        : '<option value="">– audio plays in the browser (mono mix); choose a server output under 🔊 to map channels –</option>';
      if (project.audioOutput) {
        for (let ch = 1; ch <= project.audioOutput.channelCount; ch++) {
          const opt = document.createElement('option');
          opt.value = String(ch);
          opt.textContent = `Channel ${ch}`;
          chSelect.appendChild(opt);
        }
      }
      chSelect.value = project.audioOutput && track.outputChannel ? String(track.outputChannel) : '';
      chSelect.disabled = !project.audioOutput;
      chSelect.onchange = (e) => {
        const channel = e.target.value === '' ? null : Number(e.target.value);
        track.outputChannel = channel;
        onChange('audio-output-channel', track.id, { channel });
      };
    }
    const motionExtra = document.getElementById('teMotionExtra');
    motionExtra.style.display = kind === 'motion' ? '' : 'none';
    if (kind === 'motion') {
      document.getElementById('teMin').value = track.min;
      document.getElementById('teMax').value = track.max;
      // A relay track's range is fixed at 0 (off) – 1 (on).
      document.getElementById('teMin').disabled = isRelayTrack(track);
      document.getElementById('teMax').disabled = isRelayTrack(track);
      const bindingText = track.midiBinding
        ? `${track.midiBinding.device} ch${track.midiBinding.channel} CC${track.midiBinding.controller}`
        : '(unbound)';
      document.getElementById('teBindingText').textContent = bindingText;
      const learnBtn = document.getElementById('teLearn');
      learnBtn.classList.remove('learning');
      learnBtn.textContent = 'Learn MIDI';
      renderHwNodeOptions(track, true);
      document.getElementById('teHwAxis').value = (track.hardwareTarget && track.hardwareTarget.axis) || 'x';

      // Every motion-only control applies its change IMMEDIATELY (not
      // deferred to the shared Apply button below), matching exactly
      // how these controls behaved when they were inline on the track
      // head — Apply there has only ever applied name+color, and
      // changing that now (making Apply also gate these) would be a
      // silent behavior change nobody asked for. Re-bound on every
      // open via .onclick/.onchange assignment (not addEventListener),
      // same pattern openClipInfoModal() already uses, so re-opening
      // for a DIFFERENT track doesn't stack listeners against the
      // previous track's closure.
      document.getElementById('teMin').onchange = (e) => {
        track.min = Number(e.target.value);
        onChange('motion', track.id, { min: track.min });
        render();
      };
      document.getElementById('teMax').onchange = (e) => {
        track.max = Number(e.target.value);
        onChange('motion', track.id, { max: track.max });
        render();
      };
      learnBtn.onclick = (e) => {
        onChange('midi-learn-arm', track.id, {});
        e.target.classList.add('learning');
        e.target.textContent = 'Move a control…';
      };
      const updateHwTarget = () => {
        let nodeVal = document.getElementById('teHwNode').value;
        const axis = document.getElementById('teHwAxis').value;
        if (nodeVal === 'other') {
          // planning without the hardware connected, or a Node not powered yet
          const answer = prompt('Node id (1–250), as set in the Node\'s own Settings → Network:', '');
          const id = Number(answer);
          if (answer === null || !Number.isInteger(id) || id < 1 || id > 250) {
            if (answer !== null) alert('Node ids are whole numbers from 1 to 250.');
            renderHwNodeOptions(track, true); // back to the current link
            return;
          }
          nodeVal = String(id);
        }
        const hardwareTarget = nodeVal === '' ? null : { nodeId: Number(nodeVal), axis };
        track.hardwareTarget = hardwareTarget;
        onChange('motion', track.id, { hardwareTarget });
        renderHwNodeOptions(track, true);
      };
      document.getElementById('teHwNode').onchange = updateHwTarget;
      document.getElementById('teHwAxis').onchange = updateHwTarget;
      document.getElementById('teMoveUp').onclick = () => onChange('motion-reorder', track.id, { direction: 'up' });
      document.getElementById('teMoveDown').onclick = () => onChange('motion-reorder', track.id, { direction: 'down' });
      document.getElementById('teDeleteTrack').onclick = () => {
        if (confirm(`Delete motion track "${track.name}"?`)) {
          onChange('motion-delete', track.id, {});
          closeAllModals();
        }
      };
    }

    document.getElementById('teApply').onclick = () => {
      const newName = nameInput.value.trim() || track.name;
      const newColor = colorInput.value;
      track.name = newName;
      track.color = newColor;
      onChange(kind, track.id, { name: newName, color: newColor });
      closeAllModals();
      render();
    };
  }

  // Called from app.js's Ws.on('midi_learned', ...) handler so a
  // binding completed WHILE the modal is open refreshes the binding
  // text + Learn button in place — see openTrackEditModal()'s own
  // comment on currentEditingTrackKind/currentEditingTrackId for why
  // this explicit refresh path is needed now that these controls live
  // outside the track-row DOM that render() rebuilds. No-ops harmlessly
  // if the modal isn't currently open for a motion track (e.g. the user
  // already closed it, or a DIFFERENT track's learn just completed).
  //
  // "Move the 'Enabled' checkbox from the modal back to the track" --
  // Enabled no longer needs a refresh HERE: it lives on the track head
  // now, which render() already rebuilds fresh from track.muted on
  // every call (see renderMotionTrack() above), so there's nothing
  // left in this modal that depends on `muted` except the binding
  // text below (Learn MIDI binding, unrelated to Enabled).
  // ---- Hardware nodes reported by the ESP32 Master ----
  // The Master answers {"cmd":"list"} with the Nodes it has heard a
  // heartbeat from (id, actual x/y/relay, age_ms); the server polls it
  // every 2 s and pushes {connected, nodes:[{id,x,y,relay,ageMs,online}]}.
  let hwNodes = { connected: false, nodes: [] };
  function setHardwareNodes(state) {
    hwNodes = { connected: !!(state && state.connected), nodes: (state && state.nodes) || [] };
    if (currentEditingTrackKind !== 'motion' || document.getElementById('trackEditModal').style.display === 'none') return;
    const track = (project.motionTracks || []).find((t) => t.id === currentEditingTrackId);
    if (track) renderHwNodeOptions(track, false);
  }
  function formatAge(ms) {
    if (ms === null || ms === undefined) return '?';
    const s = Math.round(ms / 1000);
    return s < 90 ? `${s}s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`;
  }
  // force: rebuild even if the dropdown has focus (it's open/being used on
  // a live refresh we leave it alone so the list doesn't change under you).
  function renderHwNodeOptions(track, force) {
    const sel = document.getElementById('teHwNode');
    const status = document.getElementById('teHwNodesStatus');
    const cur = track.hardwareTarget ? track.hardwareTarget.nodeId : null;
    const usedBy = new Map(); // nodeId -> ['Fader 2 (x)', ...] — other tracks on that node
    for (const t of project.motionTracks || []) {
      if (t.id === track.id || !t.hardwareTarget) continue;
      const list = usedBy.get(t.hardwareTarget.nodeId) || [];
      list.push(`${t.name} (${t.hardwareTarget.axis})`);
      usedBy.set(t.hardwareTarget.nodeId, list);
    }
    const deg = (v) => (typeof v === 'number' ? `${Math.round(v)}°` : '–');
    const used = (id) => (usedBy.has(id) ? ` · used by ${usedBy.get(id).join(', ')}` : '');
    let html = '<option value="">– not linked –</option>';
    for (const n of hwNodes.nodes) {
      const state = n.online
        ? `online · x ${deg(n.x)} y ${deg(n.y)}${n.relay ? ' · light on' : ''}`
        : `offline · last heard ${formatAge(n.ageMs)}`;
      html += `<option value="${n.id}">Node ${n.id} — ${state}${used(n.id)}</option>`;
    }
    if (cur !== null && cur !== 0 && !hwNodes.nodes.some((n) => n.id === cur)) {
      html += `<option value="${cur}">Node ${cur} — ${hwNodes.connected ? 'not reported by the Master' : 'Master not connected'}${used(cur)}</option>`;
    }
    html += `<option value="0">All nodes (broadcast)${used(0)}</option>`;
    html += '<option value="other">Other node id…</option>';
    if (force || document.activeElement !== sel) {
      sel.innerHTML = html;
      sel.value = cur === null ? '' : String(cur);
    }
    const online = hwNodes.nodes.filter((n) => n.online).length;
    status.textContent = !hwNodes.connected
      ? 'ESP32 Master not connected (MIDI/HW → Serial), so no nodes are listed. Use "Other node id…" to link one by number.'
      : hwNodes.nodes.length === 0
        ? 'The Master reports no nodes yet: are they powered on, on the same WiFi channel and on matching firmware?'
        : `${online} of ${hwNodes.nodes.length} node${hwNodes.nodes.length === 1 ? '' : 's'} online, as reported by the Master.`;
  }

  function refreshTrackEditModal(trackId) {
    if (currentEditingTrackKind !== 'motion' || currentEditingTrackId !== trackId) return;
    const track = (project.motionTracks || []).find((t) => t.id === trackId);
    if (!track) return;
    const minEl = document.getElementById('teMin');
    const maxEl = document.getElementById('teMax');
    if (minEl && maxEl) {
      minEl.value = track.min;
      maxEl.value = track.max;
      minEl.disabled = maxEl.disabled = isRelayTrack(track);
    }
    const bindingText = track.midiBinding
      ? `${track.midiBinding.device} ch${track.midiBinding.channel} CC${track.midiBinding.controller}`
      : '(unbound)';
    const bindingEl = document.getElementById('teBindingText');
    if (bindingEl) bindingEl.textContent = bindingText;
    const learnBtn = document.getElementById('teLearn');
    if (learnBtn) {
      learnBtn.classList.remove('learning');
      learnBtn.textContent = 'Learn MIDI';
    }
  }

  // ---- Clip info modal ("when double clicking or tapping on an audio
  // clip, I want to open a floating modal menu that shows information
  // about the clip, and allows to set the start position, track, and
  // an option to remove it, or duplicate it") ----
  // Opened by a clip handle's own dblclick (mouse) or double-tap
  // (touch, detected manually in clipDragRelease() above — no native
  // dblclick event exists for touch). Reuses the SAME shared
  // #modalBackdrop / openModal() / closeAllModals() app.js globals as
  // openTrackEditModal() just above, for identical Escape/backdrop-
  // click/one-modal-at-a-time behavior across every modal in the app.
  function openClipInfoModal(trackId, clipId) {
    const track = (project.audioTracks || []).find((t) => t.id === trackId);
    const clip = track && (track.clips || []).find((c) => c.id === clipId);
    if (!track || !clip) return;

    openModal('clipInfoModal');

    const buf = AudioEngine.getClipBuffer(clipId);
    document.getElementById('ciFileName').textContent = clip.fileName || '(no file)';
    document.getElementById('ciDuration').textContent = buf
      ? `Duration: ${buf.duration.toFixed(2)}s`
      : 'Duration: (audio not loaded)';

    const startInput = document.getElementById('ciStartTime');
    startInput.value = clip.startTime.toFixed(2);

    // Track dropdown: every audio track on the project, current track
    // pre-selected — lets the user retarget the clip to a different
    // hardware output channel ("every audio track corresponds to a
    // specific hardware audio output channel", from the original
    // multi-clip request) directly from this same modal instead of a
    // separate drag-and-drop-between-lanes gesture that doesn't really
    // exist in this UI anyway.
    const trackSelect = document.getElementById('ciTrack');
    trackSelect.innerHTML = (project.audioTracks || [])
      .map((t) => `<option value="${t.id}"${t.id === trackId ? ' selected' : ''}>${escapeHtmlLocal(t.name)}</option>`)
      .join('');

    document.getElementById('ciApply').onclick = () => {
      const newStartTime = Math.max(0, Number(startInput.value) || 0);
      const newTrackId = trackSelect.value;
      onChange('audio-clip-update', trackId, {
        clipId,
        startTime: newStartTime,
        destTrackId: newTrackId !== trackId ? newTrackId : undefined,
      });
      closeAllModals();
    };

    document.getElementById('ciDuplicate').onclick = () => {
      onChange('audio-clip-duplicate', trackId, { clipId });
      closeAllModals();
    };

    document.getElementById('ciRemove').onclick = () => {
      if (!confirm(`Delete this clip (${clip.fileName || 'audio segment'})?`)) return;
      onChange('audio-clip-delete', trackId, { clipId });
      closeAllModals();
    };
  }

  // Minimal local HTML-escape — app.js already has its own escapeHtml()
  // but it isn't exported/shared with this module, and pulling in a
  // whole shared-utils file for one function isn't worth it here.
  function escapeHtmlLocal(s) {
    return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;');
  }

  // ---- Markers: labelled time flags on any track ----
  // Click a flag: jump there. Double-click / double-tap: edit (label, time)
  // or delete. Added with double-click on an audio lane, the track dialog's
  // "＋ Marker at playhead", or M over a track (app.js).
  let lastFlagTap = { id: null, at: 0 };
  function renderMarkers(lane, track, totalWidth, kind) {
    (track.markers || []).forEach((m) => {
      const flag = document.createElement('div');
      flag.className = 'marker-flag';
      flag.dataset.markerId = m.id;
      flag.style.left = timeToX(m.time) + 'px';
      flag.dataset.label = m.label || '⚑';
      flag.title = `${m.label || 'marker'} @ ${m.time.toFixed(2)}s — click to jump, drag to move, double-click to edit or delete`;
      // keep the lane underneath from starting a point add / drag / marquee
      for (const ev of ['mousedown', 'touchstart', 'dblclick']) flag.addEventListener(ev, (e) => e.stopPropagation(), { passive: true });
      // Drag to move (mouse, pen or touch). Moving less than 4px is a click.
      let drag = null;
      flag.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        e.stopPropagation();
        flag.setPointerCapture(e.pointerId);
        drag = { startX: e.clientX, startLeft: timeToX(m.time), moved: false, time: m.time };
      });
      flag.addEventListener('pointermove', (e) => {
        if (!drag) return;
        const dx = e.clientX - drag.startX;
        if (!drag.moved && Math.abs(dx) < 4) return;
        drag.moved = true;
        drag.time = Math.max(0, xToTime(drag.startLeft + dx));
        flag.style.left = timeToX(drag.time) + 'px';
        flag.dataset.label = `${m.label || '⚑'} · ${drag.time.toFixed(2)}s`;
        flag.classList.add('dragging');
        notifyPreview('marker', track.id, { markerId: m.id, time: drag.time });
      });
      const endDrag = (commit) => {
        if (!drag) return;
        const d = drag;
        drag = null;
        flag.classList.remove('dragging');
        if (!d.moved) return;
        flag.dataset.justDragged = '1'; // swallow the click that follows the release
        setTimeout(() => { delete flag.dataset.justDragged; }, 0);
        if (commit) {
          m.time = d.time; // keep it where it was dropped until the save comes back
          onChange('marker-update', track.id, { kind, markerId: m.id, time: d.time, label: m.label || '' });
        } else {
          flag.style.left = timeToX(m.time) + 'px';
          flag.dataset.label = m.label || '⚑';
        }
      };
      flag.addEventListener('pointerup', () => endDrag(true));
      flag.addEventListener('pointercancel', () => endDrag(false));
      flag.addEventListener('click', (e) => {
        e.stopPropagation();
        if (flag.dataset.justDragged) return;
        const now = performance.now();
        // detected by hand: iOS Safari doesn't fire dblclick for taps
        if (lastFlagTap.id === m.id && now - lastFlagTap.at < 400) {
          lastFlagTap = { id: null, at: 0 };
          openMarkerModal(kind, track.id, m.id);
          return;
        }
        lastFlagTap = { id: m.id, at: now };
        if (onSeek) onSeek(m.time);
      });
      lane.appendChild(flag);
    });
  }

  // Another GUI is dragging a marker: follow it live (the save follows).
  function previewMarkerMove(trackId, markerId, time) {
    const flag = container().querySelector(`.track-row[data-track-id="${trackId}"] .marker-flag[data-marker-id="${markerId}"]`);
    if (flag) flag.style.left = timeToX(time) + 'px';
  }

  function addMarker(kind, trackId, time) {
    const label = prompt(`Marker label (optional) — at ${time.toFixed(2)}s:`, '');
    if (label === null) return;
    onChange('marker-add', trackId, { kind, time: Math.max(0, time), label });
  }

  // The track the pointer was last over (or touched), and the time under
  // it when it's over the lane: M adds a marker there; the ⚑ Marker
  // dialog preselects that track.
  let hoveredTrack = null; // { kind, id, clientX, outside }
  function trackPointer(row, kind, id) {
    const update = (e) => { hoveredTrack = { kind, id, clientX: e.clientX, outside: false }; };
    row.addEventListener('mousemove', update);
    row.addEventListener('mouseenter', update);
    row.addEventListener('mouseleave', () => { if (hoveredTrack && hoveredTrack.id === id) hoveredTrack = { ...hoveredTrack, outside: true }; });
    row.addEventListener('pointerdown', update, true);
  }
  // M: a marker under the mouse (over a track's lane); with the mouse over
  // a track's name area, at the playhead on that track. The time is worked
  // out now, from the lane's current position, so scrolling or zooming
  // with the mouse held still doesn't use a stale time.
  function addMarkerAtPointer() {
    if (!hoveredTrack || hoveredTrack.outside || !project) return false;
    const list = hoveredTrack.kind === 'audio' ? project.audioTracks : project.motionTracks;
    if (!(list || []).some((t) => t.id === hoveredTrack.id)) return false;
    const lane = container().querySelector(`.track-row[data-track-id="${hoveredTrack.id}"] .track-lane`);
    const r = lane && lane.getBoundingClientRect();
    const x = hoveredTrack.clientX;
    const time = r && typeof x === 'number' && x >= r.left && x <= r.right ? Math.max(0, xToTime(x - r.left)) : playheadSec;
    addMarker(hoveredTrack.kind, hoveredTrack.id, time);
    return true;
  }

  // The toolbar's ⚑ Marker button (touch-friendly): pick the track, label
  // and time (prefilled with the playhead) in the marker dialog.
  function openAddMarkerDialog() {
    if (!project) return;
    const tracks = [
      ...(project.audioTracks || []).map((t) => ({ kind: 'audio', t })),
      ...(project.motionTracks || []).map((t) => ({ kind: 'motion', t })),
    ];
    if (!tracks.length) { alert('Add a track first.'); return; }
    const sel = document.getElementById('mkTrack');
    sel.innerHTML = tracks.map(({ kind, t }) => `<option value="${kind}:${t.id}">${kind === 'audio' ? '🔊' : '〰'} ${escapeHtmlLocal(t.name)}</option>`).join('');
    const remembered = hoveredTrack && tracks.some(({ kind, t }) => kind === hoveredTrack.kind && t.id === hoveredTrack.id);
    sel.value = remembered ? `${hoveredTrack.kind}:${hoveredTrack.id}` : `${tracks.find((x) => x.kind === 'motion') ? 'motion' : 'audio'}:${(tracks.find((x) => x.kind === 'motion') || tracks[0]).t.id}`;
    document.getElementById('mkTrackRow').style.display = '';
    document.getElementById('mkTitle').textContent = 'Add marker';
    const label = document.getElementById('mkLabel');
    const time = document.getElementById('mkTime');
    label.value = '';
    time.value = playheadSec.toFixed(2);
    document.getElementById('mkDelete').style.display = 'none';
    document.getElementById('mkApply').textContent = 'Add';
    window.openModal('markerModal');
    const add = () => {
      const t = Number(time.value);
      if (!Number.isFinite(t) || t < 0) { alert('Time must be a number of seconds, 0 or more.'); return; }
      const [kind, trackId] = sel.value.split(':');
      hoveredTrack = { kind, id: trackId, clientX: null, outside: true }; // remembered for the next ⚑ dialog, not for M
      onChange('marker-add', trackId, { kind, time: t, label: label.value });
      window.closeAllModals();
    };
    document.getElementById('mkApply').onclick = add;
    label.onkeydown = time.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } };
    setTimeout(() => label.focus(), 0);
  }

  function openMarkerModal(kind, trackId, markerId) {
    const list = kind === 'audio' ? project.audioTracks : project.motionTracks;
    const track = (list || []).find((t) => t.id === trackId);
    const marker = track && (track.markers || []).find((m) => m.id === markerId);
    if (!marker) return;
    document.getElementById('mkTrackRow').style.display = 'none';
    document.getElementById('mkDelete').style.display = '';
    document.getElementById('mkApply').textContent = 'Save';
    document.getElementById('mkTitle').textContent = `Marker on ${track.name}`;
    const label = document.getElementById('mkLabel');
    const time = document.getElementById('mkTime');
    label.value = marker.label || '';
    time.value = marker.time.toFixed(2);
    window.openModal('markerModal');
    const save = () => {
      const t = Number(time.value);
      if (!Number.isFinite(t) || t < 0) { alert('Time must be a number of seconds, 0 or more.'); return; }
      onChange('marker-update', trackId, { kind, markerId, time: t, label: label.value });
      window.closeAllModals();
    };
    document.getElementById('mkApply').onclick = save;
    label.onkeydown = time.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); save(); } };
    document.getElementById('mkDelete').onclick = () => {
      onChange('marker-delete', trackId, { kind, markerId });
      window.closeAllModals();
    };
    setTimeout(() => label.focus(), 0);
  }

  function escapeAttr(s) {
    return String(s || '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  }

  // Find a motion track's row canvas by trackId, for cheap single-track
  // live redraw during recording (app.js calls this per recording_sample
  // instead of a full render()).
  function getMotionCanvas(trackId) {
    const row = container().querySelector(`.track-row.motion-track[data-track-id="${trackId}"]`);
    return row ? row.querySelector('canvas') : null;
  }

  // Same idea as getMotionCanvas() above, for audio tracks — used by
  // the clip-drag live-redraw path (see init()'s clipDragMoveTo()) to
  // repaint just the one track's lane canvas being dragged, instead of
  // a full render() on every mousemove.
  function getAudioCanvas(trackId) {
    const row = container().querySelector(`.track-row.audio-track[data-track-id="${trackId}"]`);
    return row ? row.querySelector('canvas') : null;
  }

  function liveUpdateMotionValue(trackId, value) {
    // called by app.js during playback/recording to repaint the playhead
    // marker position live; full curve redraw happens on render().
  }

  return {
    init, setProject, setDuration, setPlayhead, render, drawMotionCurve,
    getMotionCanvas, setPunchRange, clearPunchRange, getPunchRange, fitAll,
    zoomSelected, zoomToTimeframe, getViewState, setViewState,
    selectAll, clearSelection, deleteSelected, getSelectedPoints, migratePointId,
    isTouchMultiSelect, setTouchMultiSelect, refreshTrackEditModal, setHardwareNodes, addMarkerAtPointer, previewMarkerMove, openAddMarkerDialog,
    previewClipMove, previewMotionPoints, setTrackFlag,
    __debugDoubleTapState: () => ({ lastTapTrackId, lastTapPointId, lastTapTimeMs }),
  };
})();
