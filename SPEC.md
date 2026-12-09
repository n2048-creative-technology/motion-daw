# Servo Web DAW — Functional Specification & Use-Case Scenarios

Reference spec for the cross-device/orientation test pass. Documents
*intended* behavior as of this pass, derived from `README.md`'s full
change history plus direct source inspection (`frontend/index.html`,
`frontend/js/*.js`, `server/*.js`). This is a top-down "what should
happen" view; `README.md` remains the bottom-up "what changed and why"
build log — when they disagree, treat a mismatch as a candidate bug
(spec describes intent; a live discrepancy from intent is a bug,
*unless* README documents it as an accepted tradeoff).

## 1. Purpose & architecture summary

Browser-based multitrack DAW-style editor for choreographing servo
motion automation synced to multichannel audio. No build step (vanilla
JS + Canvas). Backend
is Node/Express/`ws`, holding shared transport state and serial
output; all audio playback and MIDI input happen client-side in the
browser (Web Audio API, Web MIDI API) — see README "MIDI input
architecture" / "Tech stack" for the full rationale.

Served over both HTTP (`:7890`) and self-signed HTTPS (`:7891`) via
Tailscale. HTTPS is required for Web MIDI (secure-context constraint);
everything else works over plain HTTP.

## 2. Primary entities

- **Project**: one JSON document — name, `audioTracks[]`,
  `motionTracks[]`, autosaved continuously, with manual named
  snapshot/revert.
- **Audio track**: ordered list of audio clips (file + `startTime`),
  a name/color, mute flag. No "Pin"/separate fader (removed — see
  README "Mute/Pin removed from audio tracks").
- **Motion track**: one automation curve (sparse points: `{id, t, v,
  interp}`), `min`/`max` range, `armed` (Rec), `muted`→displayed
  inverted as "Enabled", optional `midiBinding` (`{device, channel,
  controller}`), optional `hardwareTarget` (`{nodeId, axis}`).
- **Automation point**: `{t, v, interp}` — `interp` is one of
  `linear`/`ease`/`step`, describing interpolation to the *next*
  point.

## 3. Top-level UI regions

1. **Topbar**: hamburger menu (mobile/narrow or short-landscape only),
   Project/MIDI-HW/Service trigger buttons (each opens a centered
   modal).
2. **Transport bar**: 6 transport buttons (⏮ ▶ ⏸ ⏹ ⏺ ⏭) + time
   display + state text (always visible, never moved to the hamburger
   menu) — plus "extras" (punch controls, Shortcuts, Mixer toggle)
   which DO move into the hamburger menu on narrow/short viewports.
3. **Timeline toolbar**: add-track buttons, horizontal/vertical zoom
   sliders, Fit all / Zoom selected, point-selection tools — moves
   into the hamburger menu on narrow/short viewports.
4. **Timeline**: scrollable track list — ruler (sticky top) + one row
   per track (audio: waveform + clips; motion: automation curve).
   Horizontal scroll = time; vertical scroll = track list.
5. **Mixer panel**: pinned to the bottom of the viewport, one fader
   strip per motion track, togglable via the "Mixer" checkbox.
6. **Floating modals** (all share one centering/backdrop/Escape
   system): Project, MIDI/HW, Service, Edit track, Clip info, Edit
   point, Keyboard shortcuts, Mobile menu. Exactly one open at a time.

## 4. Modal system — shared contract (applies to EVERY modal)

- Centered via `position:fixed; top:50%; left:50%;
  transform:translate(-50%,-50%)`.
- `max-width:min(92vw,520px)` and `max-height:85vh` with
  `overflow-y:auto; overflow-x:hidden` — must fit on screen and scroll
  internally rather than clip or force a horizontal scrollbar, on ANY
  viewport size/orientation.
- Opens via `window.openModal(id)`, which also shows the shared
  backdrop and closes any other open modal first (only one open at a
  time, ever).
- Closes via: a `✕` button (`data-close-modal` or a dedicated
  listener), clicking the backdrop, or the `Escape` key — all three
  must work identically for every modal.
- `Escape` closure is suppressed while focus is inside a text/number
  input or `<select>` that is mid-edit in a way where Escape has a
  more specific native meaning (verify actual behavior; not all
  inputs suppress it).

## 5. Responsive breakpoints

- **Mobile/narrow breakpoint**: `max-width:720px` OR (touch-capable
  AND `max-height:500px`, i.e. a phone turned landscape). Below this,
  the hamburger menu button appears and physically re-parents
  `#topbarTriggers`, `#timelineToolbar`, and `#transportExtras` into
  the hamburger menu body; above it, they live inline in their normal
  positions. Must react live to resize/rotation (not just initial
  load).
- **iPad / touch general**: `pointer:coarse` media query drives
  touch-specific layout (larger tap targets, etc.) — distinct from the
  mobile/narrow breakpoint above; an iPad in landscape is touch
  (`pointer:coarse`) but NOT below the mobile/narrow breakpoint
  (720px/500px), so it should show the full desktop-style toolbar
  layout, not the hamburger.
- **Desktop/laptop (mouse)**: no hamburger, full toolbar inline,
  hover/click/wheel/drag all available (no touch equivalents needed,
  though touch ones must not break mouse use if a laptop happens to
  have a touchscreen).

## 6. Input model per device class

### 6.1 Laptop / desktop (mouse + keyboard)

- **Timeline pan**: plain wheel/trackpad scroll over the
  ruler/track-lane area pans horizontally in time; the SAME plain
  scroll over the track-NAME column (left ~180px) scrolls the track
  list vertically instead (native browser scroll, not hijacked) — see
  README "Fixed: scrolling over track names blocked vertical scroll".
- **Timeline zoom**: Ctrl/Cmd+scroll or trackpad pinch (reported as
  `ctrlKey`) zooms anchored at the cursor position.
- **Horizontal-only pan override**: a genuine two-finger horizontal
  trackpad swipe (`|deltaX|>|deltaY|`), or Shift+wheel, pans
  horizontally even over the track-name column.
- **Automation point — single click**: selects (replacing selection
  unless Shift/Ctrl/Cmd held, which toggle-adds).
- **Automation point — click+drag**: repositions the point (and
  selects it as a side effect).
- **Automation point — double-click**: opens the "Edit point" modal
  (manual double-click detection, NOT the native `dblclick` event —
  see README "double-clicking an automation point didn't open its
  modal" for why native dblclick cannot be relied on here).
- **Empty lane — click**: adds a new point there.
- **Empty lane — click+drag**: marquee-selects every point the
  dragged rectangle encloses (across every motion track it overlaps).
- **Audio clip — click+drag its handle**: repositions the clip's
  start time.
- **Audio clip — double-click its handle**: opens the "Clip info"
  modal (start position / track / duplicate / remove).
- **Track name button — click**: opens "Edit track" modal.
- **Middle-mouse-drag** on the timeline: pans (alternate to
  wheel-scroll).
- **Alt+drag on the ruler**: zooms into the dragged timeframe.
- **Plain drag on the ruler**: selects a punch-in/out range.
- **Keyboard shortcuts** (see `#shortcutsPopover` table): Space
  (play/stop), Enter (stop+home), R (toggle record-arm), Home/End,
  Left/Right (jog 0.5s), Shift+Left/Right (jog 5s), +/- (zoom),
  `\` (fit all), Shift+Z (zoom selected), I/O (mark punch in/out),
  Delete/Backspace (delete selected points), Ctrl/Cmd+A (select all
  points), Escape (clear selection / close modal), `?` (toggle
  shortcuts panel). All disabled while focus is in a text/number
  field or dropdown.

### 6.2 iPad (touch, large screen, both orientations)

- Every mouse gesture above has a touch equivalent reusing the exact
  same resulting code paths (selection, drag, marquee, point-edit) —
  see README "Timeline touch parity".
- **Point — single tap**: selects.
- **Point — tap+drag**: repositions.
- **Point — double-tap**: opens "Edit point" modal (manual
  double-tap detection via `lastTapTrackId`/`lastTapPointId`/
  `lastTapTimeMs`, `DOUBLE_TAP_MS=350`, since touch has no native
  dblclick at all).
- **Clip — double-tap**: opens "Clip info" modal (same
  `lastClipTapId`/`lastClipTapTimeMs` pattern).
- **Two-finger drag** anywhere over the timeline (ruler, track names
  or any lane): pans in both directions, following the fingers'
  midpoint. The second finger cancels whatever the first one had
  started (point drag, marquee, clip move, ruler punch-drag) and puts
  back anything it had already moved, since two fingers rarely land in
  the same instant.
- **Pinch**: zooms anchored at the pinch midpoint. It only starts once
  the finger spacing has changed by more than 10% (`PINCH_ENGAGE`), so a
  two-finger drag never jitters the zoom. The direction of the line
  between the fingers when the pinch starts picks the axis for the
  whole gesture: side by side zooms time (`pxPerSec`), one above the
  other zooms track height (`vZoomFactor`, within the slider's
  0.4–1 range), diagonal zooms both. Panning continues during a pinch.
- **One-finger drag on empty lane space**: marquee-select (same as
  mouse).
- **Mixer faders**: usable via touch as a "virtual MIDI controller"
  (drag a fader strip — see README "Mixer faders as a virtual MIDI
  controller").
- **Native gesture suppression**: pull-to-refresh and edge-swipe-back
  must not fire while interacting with the timeline/mixer (see README
  "Native browser gesture suppression").
- **Breakpoint**: full desktop-style toolbar in BOTH orientations
  (not narrow/short enough to trigger the hamburger) — portrait
  iPad width (~768-834px) and landscape iPad height (~768-834px) both
  exceed the mobile/narrow thresholds.

### 6.3 Phone (touch, small screen, both orientations)

- Same touch gesture set as iPad (6.2).
- **Portrait**: narrow enough (`≤720px` wide) to trigger the hamburger
  menu — topbar triggers, timeline toolbar, and transport extras all
  move into it.
- **Landscape**: narrow in height now instead of width (a phone
  landscape can be wider than 720px) — the `pointer:coarse AND
  max-height:500px` clause must ALSO trigger the hamburger here (see
  README "Mobile hamburger menu now also triggers in phone
  landscape") — this was a dedicated bug fix and is a prime
  regression-risk spot.
- **All modals** must remain fully on-screen and internally scrollable
  at the smallest realistic phone-landscape height (~320-375px tall).

### 6.4 MIDI controller (MIDI Map)

- **🎛 MIDI Map** (transport bar) turns map mode on: mappable controls
  get a dashed outline and a badge naming their MIDI control
  (`Note 36`, `CC 19`, `… chN` off channel 1), and a panel lists every
  target. Clicking a control (or its panel row) selects it instead of
  operating it; the next knob/fader/button moved on the controller is
  linked to it. Delete/Backspace or the row's × clears it; Esc or
  **Done** leaves map mode. The panel offers **Enable MIDI** when this
  browser hasn't requested MIDI access yet.
- **Targets**: Play / Stop (toggle), Play, Pause, Stop, Record (arm),
  Go to start, Go to end; Jog knob/wheel (also the time display), Jog
  back, Jog forward; per motion track: Fader, Enabled, Rec. ("Enabled"
  is the inverse of `muted`; audio tracks have no mute.)
- **Behaviour**: buttons act on press (note-on, or a CC rising past
  64), never on release; Enabled/Rec toggle per press. The jog knob
  moves the playhead 0.1 s per step and works with absolute knobs and
  both kinds of endless encoder (two's complement and offset-64),
  detected from the values seen; jog buttons move 0.5 s, like the
  arrow keys. Faders and the jog knob only accept CC (a note is
  refused with a message).
- **One control, one target**: learning a control already in use moves
  it, with a "moved from …" notice.
- **Storage**: a fader is the track's `midiBinding` (in the project,
  used by recording, handled server-side as before). Everything else is
  in `<projects>/controller-map.json` (`GET`/`PUT /api/controller-map`,
  broadcast as `controller_map`), so one controller setup works in
  every project. Mappings act in the browser the controller is plugged
  into, through the same functions as the on-screen controls.
- MIDI notes are read only for MIDI Map; recording still uses CC.

## 7. Use-case scenarios (end-to-end)

### UC-1: First-time setup on a new device

1. User opens the HTTP or HTTPS Tailscale URL.
2. Project modal/topbar shows no project loaded; "+ New" project flow
   works, or an existing project is selected from the dropdown.
3. On load, last-open project + zoom/scroll view state is restored
   (per-browser, via localStorage — see README "Page-reload
   persistence").

### UC-2: Arrange audio clips and automation on a laptop

1. Add an audio track, upload a WAV/MP3, drag its clip to the desired
   start time.
2. Add a motion track (or use one of the 8 pre-created "Fader N"
   tracks), click its name to open "Edit track", set min/max range
   and a hardware target (node/axis).
3. Click directly on the curve lane to add automation points; drag to
   reposition; double-click a point to fine-tune its exact time/value/
   interpolation via the modal.
4. Zoom/pan via wheel, Ctrl+wheel, or the toolbar sliders; use "Fit
   all" to see everything at once.

### UC-3: Record a MIDI-driven automation pass

1. Click "Enable Web MIDI" (HTTPS only) in the MIDI/HW modal.
2. Click "Learn MIDI" on a motion track's Edit-track modal, move a
   physical controller — binding is captured and shown.
3. Arm Record (⏺) — every motion track with a binding becomes armed.
4. Press Play — curve updates live during capture; serial hardware
   output also drives live (see README "Live hardware drive during
   recording").
5. Stop/Pause — pass finalizes: raw samples persist as the canonical
   curve (no lossy resampling — see README "Finalize: NO
   simplification").

### UC-4: Review/adjust on an iPad, away from the laptop

1. Open the same Tailscale URL on an iPad, portrait or landscape.
2. Pinch-zoom the timeline, tap-select and drag automation points,
   double-tap to fine-tune a point via the modal.
3. Use the mixer's touch-draggable faders to audition values without
   a physical MIDI controller present.
4. All the same modals (Edit track, Edit point, Clip info) must open
   centered and fully on-screen in both orientations.

### UC-5: Quick check/tweak on a phone, in a pinch

1. Open the URL on a phone, portrait first.
2. Tap the hamburger menu to reach Project/MIDI/Service/toolbar
   controls (tracks + transport stay visible outside the menu).
3. Rotate to landscape — hamburger must still be present/working (not
   silently replaced by an overflowing desktop toolbar).
4. Open any modal in this tightest-available viewport — must still be
   centered, fully visible, and internally scrollable if its content
   is tall.

### UC-6: Multi-client consistency

1. Two browser tabs/devices have the same project open.
2. Toggling Rec/Enabled on one tab must reflect on the other within
   one WS round-trip (`track_flags` broadcast) — see README
   "Recording-arm/mute state architecture".
3. A MIDI-learn binding completed on one tab, while a track-edit modal
   for that same track is open on ANOTHER tab, must refresh that
   modal's binding text live (`refreshTrackEditModal` via
   `midi_learned` WS broadcast).

## 8. Explicitly out of scope for this test pass

- Real MIDI hardware I/O (no physical controller available to the
  agent — covered by existing README caveats, not re-tested here).
- Real serial/ESP32 hardware verification.
- Cross-browser testing beyond Chromium (no Safari/Firefox engine
  available in this environment).
- Visual/pixel-perfect design review — functional correctness
  (openable, usable, data-correct, no dead ends) is the bar, not
  aesthetics.
