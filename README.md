# Servo Web DAW

**[🎛 Try the live demo](https://n2048-creative-technology.github.io/motion-daw/demo/)**
— static GitHub Pages build with placeholder audio + sample automation
data, no server required. See "Live demo" below for exactly what does
and doesn't work there.

Browser-based, multitrack DAW-style GUI for choreographing servo motion
automation synced to multichannel audio, driving real ESP32 "Master"
hardware over the existing serial protocol, with MIDI-controller-driven
live automation recording. Built as a companion app for the
[servo-motion-controller](https://github.com/n2048-creative-technology/servo-motion-controller)
firmware/hardware project — this app choreographs the motion, that repo
is what actually drives the servos. Originally developed inside that
repo under `web-daw/`, without touching its `firmware/`, `scripts-tools/`,
or `docs/`, then split out to its own repo.

## Scope

This app exists to choreograph **physical servo motion** — pan/tilt
heads, gates, pulses — in lockstep with a **multichannel audio piece**,
the same way a video editor lines up cuts to a soundtrack, except the
"cuts" are motor positions driven out over a serial link to real ESP32
hardware (see [servo-motion-controller](https://github.com/n2048-creative-technology/servo-motion-controller)
for that firmware). It is not a general-purpose audio DAW: there's no
mixing/EQ/effects chain, and audio tracks exist to be a *timing
reference* for the motion automation, not a mix to be produced.
Everything is built to run **headless on a Raspberry Pi 5** at the
eventual installation site, reachable over Tailscale from any browser
(laptop, iPad, phone) for remote editing/monitoring without needing a
dedicated workstation.

## Features

- **Multitrack timeline** — any number of audio tracks (each holding
  one or more waveform clips, independently positioned) alongside
  motion/automation tracks (each with its own min/max range, color,
  and editable curve), all on one scrollable/zoomable Canvas-rendered
  timeline with a shared playhead.
- **Audio playback** sample-locked via the Web Audio API — multiple
  mono WAV clips per track, each with its own start time, scheduled
  against one shared `AudioContext` so the whole piece stays in sync
  regardless of how many clips are playing.
- **Point-and-click automation curve editing** — click-drag to add/
  move curve points directly on the canvas, double-click/double-tap a
  point to open an editor (exact time/value/interpolation), marquee-
  select multiple points, linear/step/ease interpolation per segment.
- **Live MIDI-fader recording** — bind any class-compliant MIDI
  controller's fader/knob to a motion track with one click (Learn
  MIDI), then arm + record: moving the physical fader during playback
  writes a new automation curve in real time, tape-style (only the
  span actually recorded over gets replaced — everything before/after
  is left untouched). A touch/mouse fader in the on-screen mixer works
  identically, with or without real MIDI hardware attached — useful
  for an iPad-only session with nothing plugged in.
- **Punch-in/out recording** with adjustable pre-roll, so a re-take
  only overwrites the exact window intended.
- **Hardware output** — motion tracks can be assigned to a specific
  node/axis on the real ESP32 "Master" rig and driven live over the
  existing serial protocol during playback, so what you see on screen
  is what the physical servos do.
- **Project save/load, versioned snapshots + one-click revert**, and
  full **export/import** as a single self-contained bundle (JSON +
  every referenced audio file, base64-embedded) for backing up or
  moving a project between machines.
- **Responsive across devices** — laptop, iPad (portrait/landscape),
  and phone (portrait/landscape, with a collapsing hamburger menu for
  the toolbar) are all first-class targets, not an afterthought; see
  screenshots below.
- **Multi-tab/multi-viewer consistency** — track arm/mute state and
  MIDI bindings are shared live across every open browser tab via
  WebSocket, so a second device watching the same project sees the
  same state without a refresh.

## Screenshots

**Main timeline** — three audio tracks with waveforms, motion tracks
with their automation curves, and the bottom mixer panel with a fader
per motion track:

<img src="images/timeline-overview.png" alt="Servo Web DAW main timeline: audio waveforms, motion automation curves, and mixer panel" width="800">

**Editing a motion track** — centered modal for name/color/range,
Learn MIDI binding, and hardware node/axis assignment:

<img src="images/edit-track-modal.png" alt="Edit track modal: name, color, min/max range, Learn MIDI button, hardware node/axis dropdowns" width="700">

**Project loading** — a servo-themed animated dial plus a real
progress bar while audio clips decode:

<img src="images/loading-overlay.png" alt="Loading overlay with animated dial, status text, and progress bar" width="500">

**On a phone** — collapsing hamburger menu (portrait and landscape
both trigger it) keeps the toolbar usable on a small screen:

<img src="images/mobile-phone-portrait.png" alt="Phone portrait view: compact toolbar, track heads with Rec/Enabled, mixer panel" width="320"> <img src="images/mobile-hamburger-menu.png" alt="Phone landscape: open hamburger menu with toolbar controls stacked" width="320">

**On an iPad (landscape)** — full desktop-style layout, since there's
enough room:

<img src="images/ipad-landscape.png" alt="iPad landscape view: full timeline and toolbar, same layout as desktop" width="700">

## Tech stack & why

- **Backend**: Node.js + Express + `ws` (WebSocket) + `serialport`.
  No server-side MIDI library (see "MIDI input architecture" below — this
  was an architecture correction mid-build).
- **Frontend**: vanilla JS + Canvas, no framework/bundler. The core hard
  problem is a multitrack timeline with waveform + automation-curve
  rendering and mouse point-editing; Canvas gives direct pixel control for
  that without a build step, and keeps the eventual Raspberry Pi 5 install
  lighter (no React/webpack toolchain needed on the Pi, just `npm install`
  and serve static files).
- **Transport sync**: WebSocket (`/ws`) carries transport play/pause/stop/
  position between the frontend's Web Audio clock (authoritative for
  audio playback) and the backend (which drives serial output + records
  MIDI samples against that same clock).
- **Audio playback**: Web Audio API in the browser schedules all assigned
  mono WAV buffers against one `AudioContext` so they play sample-locked.
  The backend never touches audio playback — only serves files and holds
  shared transport state.

## Live demo

**[n2048-creative-technology.github.io/motion-daw/demo/](https://n2048-creative-technology.github.io/motion-daw/demo/)**

GitHub Pages only serves static files — no Node process, so no real
backend, WebSocket server, or serial-port access. The `demo/` directory
is a static snapshot of `frontend/` with one addition,
`demo/js/demo-shim.js`, which intercepts every `/api/*` call the app
makes and answers from an in-memory copy of a small baked-in sample
project instead of a real server. It's loaded first, before `api.js`,
so the rest of the frontend code is completely unmodified and has no
idea it isn't talking to a real backend.

**What genuinely works** in the demo, exactly as in the real app:
timeline browsing/zoom/scroll, playing back the (placeholder) audio in
sync with the motion curves, dragging/adding/editing/deleting
automation points, dragging on-screen mixer faders, reordering tracks,
opening every modal. These aren't mocked — they're the real frontend
code running against the shim's in-memory project doc.

**What's stubbed or disabled**, because it fundamentally needs a
server: uploading new audio files ("New Project"/"+ Audio track" with
a real file will show a clear in-app message instead of silently doing
nothing), real MIDI-hardware binding (Learn MIDI still works via the
browser's own Web MIDI API if you have a controller, but the binding
only lives for this page load — there's no server to persist it to a
project file), serial/hardware output, and the headless loop-playback
service. Nothing fails silently — see the shim's own source for every
case it covers.

**Nothing you do in the demo is saved anywhere** — all edits live only
in that tab's memory and vanish on reload, back to the same baked-in
sample project every time.

`demo/` is a plain copy of `frontend/`, not a symlink or build output —
run `bash demo/build-demo.sh` after changing anything under `frontend/`
to resync it (idempotent; review the diff before committing).

## Running it

```bash
cd web-daw
npm install
npm start        # node server/index.js
```

Starts **two** servers:
- HTTP on port `7890` — `http://<tailscale-ip>:7890`
- HTTPS (self-signed cert under `certs/`) on port `7891` — `https://<tailscale-ip>:7891`

Get your current Tailscale IP fresh each time (don't hardcode it):
```bash
tailscale ip -4
```

**Visit the HTTPS URL** (`https://<tailscale-ip>:7891`) if you need MIDI
input from a remote browser — see "Web MIDI / secure context" below for
why. The HTTP URL works fine for everything else (timeline editing,
playback, transport, project save/load) if you don't need live MIDI input
right now.

On first visit to the HTTPS URL, the browser will show a self-signed
certificate warning (cert is self-signed, not Tailscale's own CA — see
below for why). Click through it once per browser/device:
- Chrome: "Advanced" → "Proceed to `<ip>` (unsafe)".
- This is a one-time per-browser click-through; the cert is valid 825 days.

### Why a self-signed cert instead of `tailscale cert`

`tailscale cert` (Tailscale's own Let's Encrypt-backed HTTPS cert feature)
was tried first and **failed on this tailnet**:
```
$ sudo tailscale cert --cert-file=... --key-file=... rabk.tail284276.ts.net
500 Internal Server Error: your Tailscale account does not support getting TLS certs
```
This tailnet's plan doesn't support HTTPS certs. Fallback: a self-signed
cert (`openssl req -x509 ...`) covering the box's Tailscale IP + MagicDNS
name + localhost, generated once under `certs/`. Regenerate if the
Tailscale IP changes:
```bash
cd web-daw/certs
openssl req -x509 -newkey rsa:2048 -keyout tailscale.key -out tailscale.crt -days 825 -nodes \
  -subj "/CN=servo-web-daw" \
  -addext "subjectAltName=DNS:<your-magicdns-name>,IP:<your-tailscale-ip>,DNS:localhost,IP:127.0.0.1"
```
If your Tailscale plan *does* support `tailscale cert`, that's strictly
better (trusted, no click-through) — swap it in and drop the self-signed
files.

## MIDI input architecture (read this before touching MIDI code)

**MIDI is captured entirely in the browser**, via the
[Web MIDI API](https://developer.mozilla.org/en-US/docs/Web/API/Web_MIDI_API)
(`navigator.requestMIDIAccess()`), in `frontend/js/midi.js`. The Node
backend has **no MIDI library and no MIDI hardware access at all** —
`easymidi`/`node-midi` were removed from this project specifically because
of this.

**Why**: Mauricio tests the physical MIDI controller (nanoKONTROL, AKAI
MidiMix, etc.) by plugging it into *his own remote machine* and opening
the web UI there over Tailscale — he is not at the dev machine. A
server-side MIDI library on the dev machine would only ever see devices
plugged into the dev machine, never Mauricio's. Browser-side Web MIDI runs
wherever the browser (and the controller) physically are.

**Data flow**: browser's Web MIDI API → `frontend/js/midi.js` decodes raw
MIDI bytes into `{device, channel, controller, value}` → sent over the
*existing* WebSocket connection as a `midi_cc` message → backend
(`server/index.js`'s `handleIncomingMidiCc`) rebroadcasts it to all
connected clients (for live meters) and, if a motion track is "armed" and
bound to that exact `{device, channel, controller}`, appends a timestamped
sample to that track's in-progress recording.

### Web MIDI secure-context requirement — empirically tested

Per [MDN](https://developer.mozilla.org/en-US/docs/Web/API/Navigator/requestMIDIAccess)
(checked at build time, not assumed from memory): *"The method must be
called in a secure context."* `window.isSecureContext` is `true` for
`https:` origins and for `localhost`, and **false** for a plain-`http:`
non-localhost origin — which is exactly what a bare Tailscale IP over HTTP
is. There is no special-case leniency for Tailscale IPs in Chrome's secure
context algorithm; it's origin-scheme-based, not network-based.

Practical upshot, verified by running both an HTTP and HTTPS server side
by side and confirming both respond on the Tailscale IP (`curl` round
trips done in this pass — see Verification below): **the HTTP Tailscale
URL will have `navigator.requestMIDIAccess()` reject** on
`https://developer.mozilla.org`'s documented constraint in any
Chromium-based browser; **the HTTPS URL (self-signed, after the one-time
click-through) is a secure context and should allow it.** The app's
"Enable Web MIDI" button detects `window.isSecureContext` and warns before
even trying on an insecure origin, so Mauricio gets a clear in-app signal
rather than a silent Chrome rejection — but **the actual click-through +
`requestMIDIAccess()` success on the HTTPS URL from a genuinely remote
browser has NOT been tested with a real second machine in this pass** (no
second remote browser session was available to the agent). This is the
single most important thing to verify first: open the HTTPS Tailscale URL
from Mauricio's machine, click through the cert warning once, click
"Enable Web MIDI", and confirm the browser's native MIDI permission prompt
appears and (once granted) `MIDI: <device list>` shows in the top bar.

## MIDI learn-mode workflow (controller-agnostic, verified generic)

1. Open the HTTPS Tailscale URL in a browser on the machine with the
   controller plugged in.
2. Click **"Enable Web MIDI"** in the top bar — grants the browser's
   native MIDI permission prompt once.
3. On any motion track's head in the timeline, click **"Learn MIDI"** —
   this arms learn-mode for that track (`POST /api/midi/learn/arm`) and the
   button shows "Move a control…".
4. Move **any** knob/fader/button on the connected controller. The very
   next CC message received (from any device, since there's no learn-scope
   filtering by device name — generic by design) is bound to that track:
   `{device, channel, controller}` is saved into the track's
   `midiBinding` and the UI updates to show it, e.g.
   `AKAI MidiMix ch0 CC19`.
5. Arm Record (⏺) in the transport — this arms *every* motion track that
   currently has a `midiBinding` (per spec: "whichever motion tracks
   currently have an active MIDI-CC binding"). Press Play — moving the
   bound control now streams samples into that track's curve in real time
   (live meter in the mixer panel, if "Fader" is toggled on for that
   track). Stop/Pause finalizes the pass: raw samples are resampled down
   to the canonical sparse point curve (see Data model) and saved.

**Generic-ness, confirmed by code inspection** (per the explicit request
to verify this, not just assert it): `handleIncomingMidiCc` in
`server/index.js` binds on whatever `{device, channel, controller}` tuple
arrives — there is no `if (device === 'nanoKONTROL2')` or any CC-number
allowlist anywhere in the learn/record path. The same function also drives
live recording capture by comparing the incoming message's
`{device, channel, controller}` against each armed track's stored
binding — again no controller-identity branching. This was verified by
simulating a fake `"AKAI MidiMix"` device sending `CC 19` over a raw
WebSocket connection (no browser, no real hardware) in the verification
pass below, and confirming it bound and recorded correctly — proving the
path is CC-number/channel/device-name agnostic, not just by assertion.

### Reference CC maps (sanity-check only — never hardcoded into the app)

**Korg nanoKONTROL2**, default "CC" scene, channel 1:
```
Faders 1-8: CC 0-7      Knobs 1-8: CC 16-23
Solo 1-8:   CC 32-39    Mute 1-8:  CC 48-55
Record 1-8: CC 64-71    (transport/marker buttons vary by scene)
```

**AKAI MIDI Mix**, factory default, channel 1: 8 channel faders + 1 master
fader, 24 knobs (3 per channel column), mute/solo buttons per channel.
Multiple conflicting "factory CC map" tables circulate online for this
controller (older/newer firmware + editor presets drift); rather than risk
documenting a wrong number from a disputed source, **use Learn mode
directly** — click Learn, move the MidiMix control you intend to bind, and
the UI shows you exactly which CC/channel it actually sent in real time.
This is also just... the intended workflow for any controller, MidiMix
included — learn-mode exists precisely so nobody has to trust a possibly-
wrong online CC table.

## New-project defaults: 8 motion/fader tracks pre-created

Every newly created project (`createProject()` in `server/project-store.js`)
now starts with **exactly 8 motion tracks already present**, named
"Fader 1" through "Fader 8" in order, each with `showAsFader: true` (see
below — this field is now vestigial since the mixer shows all motion
tracks unconditionally, but is left set `true` for backward-compat). They
reuse `addMotionTrack`'s own default-field logic (called 8 times inside
`createProject`, so there is exactly one place that defines a motion
track's shape) — default `min: 0, max: 180`. Audio tracks stay empty by
default (`audioTracks: []`), unchanged — this is motion/fader tracks only.
The "+ Motion track" button is correctly disabled immediately on a fresh
project since it's already at the 8-track cap, and the mixer panel shows
all 8 faders immediately with no user action needed.

## Mixer panel shows ALL motion tracks unconditionally (no more "Fader" toggle)

The per-motion-track "Fader" checkbox (`showAsFader`) has been **removed
from the UI**. Every motion track is now always shown as a fader strip in
the bottom mixer panel — `Mixer.render(project)` (`frontend/js/mixer.js`)
iterates `project.motionTracks` directly with no filter. The `showAsFader`
field is left in the data model for backward compatibility with existing
saved project files (old projects with some tracks `showAsFader:false`
still show ALL their motion tracks on the mixer now — the field is simply
no longer read for this purpose) but is no longer meaningfully used.

Renaming a track or changing its color now updates the corresponding
mixer strip's label text/swatch color **immediately**, without needing a
reload — `onTimelineChange`'s `'motion'` case in `frontend/js/app.js`
calls `Mixer.updateLabel(trackId, name, color)` on any patch that includes
`name` or `color`, leaving the fader's current value/position untouched.

## Collapsible track-head controls

Each track-head (audio AND motion) has a collapse/expand toggle (▸/▾
button) next to the name field. **Collapsed is the default state** for
every track, including every track in a freshly loaded/created project —
this pass fixes a previous-pass bug where the code's actual default was
EXPANDED despite a comment here claiming otherwise (the old
`collapsedTracks` Set started empty and `isCollapsed()` returned `false`
for anything not explicitly added, so every track rendered expanded until
manually collapsed). `timeline.js` now tracks the inverse —
`expandedTracks`, a Set of track ids the user has explicitly chosen to
expand — so any track id not yet interacted with (including every track
in a brand-new project) is collapsed with zero special-casing needed at
load time. Collapsed/expanded state is still per-track, transient UI
state (not persisted to project JSON, consistent with zoom level).

- **Collapsed**: shows only the collapse toggle, color swatch, name
  input, and — for motion tracks — the Rec/Mute checkboxes (kept visible
  even collapsed since they're the controls Mauricio is most likely to
  need at a glance/mid-session); for audio tracks, the Mute checkbox.
  Everything else (color picker, min/max, Learn MIDI, hardware-target
  selects, delete button, replace-file button, bound-binding text) is
  hidden inside a `.track-head-extra` wrapper with `display:none`.
- **Expanded**: full control set, identical to before this change.

Collapse/expand only affects the track-HEAD's control panel — the
track-LANE (waveform/curve canvas) and all its mouse point-editing
(click-to-add, drag-to-move, marker clicks) are completely unaffected and
keep working identically regardless of collapsed state.

**Collapsed lanes now get MORE space, not less (reverses previous
pass's shrink-to-0.4x behavior)**: previously, collapsing a track's head
ALSO shrank that track's lane down to `0.4x` the expanded lane height —
wasting the vertical space freed up by hiding the control panel.
Mauricio's instruction was explicit: collapsing a head should let the
lane GROW to use that freed space, maximizing the automation-curve/
waveform display area. `audioLaneHeight()`/`motionLaneHeight()` in
`timeline.js` now apply a `COLLAPSED_LANE_BOOST = 1.8x` multiplier
(clamped to a `MAX_COLLAPSED_ROW_H = 420px` ceiling so one collapsed
track can't swallow the whole viewport at high vertical zoom) instead of
the old `0.4x` shrink factor — so a collapsed track at a given vertical
zoom level is now visibly TALLER than it would be if its lane height
were tied 1:1 to the collapsed head's now-minimal size, composing with
(not fighting) the vertical-zoom slider the same way the old shrink
factor did.

## Vertical zoom (track row height)

A second, independent zoom axis alongside the existing horizontal zoom
(`#zoomRange`, controls `pxPerSec`): `#vZoomRange` (range 0.4–1.0, default
1.0) scales every track row's rendered height via `vZoomFactor`, so up to
16 rows (8 audio + 8 motion) can be seen at once without scrolling by
dragging it down. This is transient UI state, not persisted to project
JSON — consistent with horizontal zoom's existing behavior.

- Lane height = `max(MIN_ROW_H, round(baseHeight * vZoomFactor))`, then
  BOOSTED (not shrunk — see "Collapsible track-head controls" above) by
  `1.8x` (ceiling `420px`) when that track's head is collapsed.
  `MIN_ROW_H = 45px` floors the EXPANDED lane height so track-head
  controls at full row height don't become unusably cramped.
- Canvas height, point hit-testing (`findPointNear`, `valueToY`/
  `yToValue`), marker flag height, and playhead line height all read the
  live scaled height — there are no hardcoded `90`/`110` constants left in
  the per-row rendering path; `BASE_AUDIO_H`/`BASE_MOTION_H` constants
  exist only as the *default* (100% zoom, expanded) reference values that
  get scaled.
- `.track-head`'s font-size/gap/padding also scale down below ~70% zoom
  (`headScale()`, floored at 0.65x) so the (expanded) control rows degrade
  gracefully rather than visually overflowing at small zoom levels.
- `audioLaneHeight()`/`motionLaneHeight()` now also accept an optional
  `zoomOverride` second argument (defaulting to the live `vZoomFactor`
  when omitted) — added so the new "Fit all" feature (below) can probe
  "what would row heights be AT a candidate zoom level" without mutating
  global state mid-computation.
- Verified by rendering at 3 vertical zoom levels (1.0 default, 0.6, and
  0.4 minimum) and confirming: waveforms/curves/markers/points all draw
  without corruption at each level; a motion point added by clicking a
  lane at the 0.4 zoom level landed at the value computed from the
  *scaled* canvas height (not the old hardcoded 110px), confirmed by
  reading back the point's `v` and independently computing the expected
  value from click-Y and the known scaled height.

## Zoom to fit / Show all

A new **"⛶ Fit all"** button in the timeline toolbar (`#btnFitAll`, next
to the horizontal/vertical zoom sliders), implemented as
`Timeline.fitAll()`. On click, it computes — LIVE, against the current
project and current `#timelineScroll` viewport size, never a cached
value — both zoom axes simultaneously so the ENTIRE project (full
duration + every audio/motion track at its current collapsed/expanded
state) fits in the viewport with no scrolling:

- **Horizontal**: `pxPerSec = (viewportWidth - trackHeadWidth) / durationSec`,
  clamped to the existing `#zoomRange` min/max (`10`–`400`).
- **Vertical**: binary-searches `vZoomFactor` (height scales
  monotonically with it) for the largest value whose resulting SUM of
  every audio+motion track's row height (at ITS current collapsed/
  expanded state, via the boosted-collapsed-lane heights above) still
  fits in `viewportHeight - rulerHeight`, clamped to the existing
  `#vZoomRange` min/max (`0.4`–`1.0`).
- Both computed values are written back into `#zoomRange`/`#vZoomRange`'s
  `.value` and a full `render()` is triggered, so the sliders stay in
  sync with what Fit-all chose (further manual slider drags after work
  exactly as before).
- Per spec, an extremely long project or very large track count may still
  need some scrolling at the zoom floor rather than rendering illegibly
  small — this is an accepted tradeoff, not a bug.

**Verified by hand-checked math** (not a visual screenshot — reproduced
the exact algorithm in a standalone script against 5 representative
viewport/project combinations): for cases where the project actually
fits within the slider range at some zoom, the computed `pxPerSec *
duration` and `sum(rowHeights)` landed exactly at/under the viewport
width/height (e.g. 1400×800 viewport, 60s duration, 2 audio + 4 motion
tracks → `px=20.33` giving `widthUsed=1220.0 <= laneWidth=1220`;
`z=0.694` giving `heightUsed=772 <= laneHeight=772`). For cases
deliberately built to exceed the zoom floor's limits (very long
duration, or many tracks in a small viewport), the computation correctly
clamped to the floor and reported that overflow remains (by design, per
spec) rather than silently under/over-shooting.

### Zoom to selected points

A companion **"🔍 Zoom selected"** button (`#btnZoomSelected`, right next
to Fit all), implemented as `Timeline.zoomSelected()` — same "compute
live, never cached" discipline as `fitAll()`, but scoped to the CURRENT
point selection instead of the whole project:

- Resolves every currently-selected point (across however many tracks,
  via the existing multi-select model) to its actual `{t, trackId}` data,
  then computes the min/max time span across just those points.
- **Horizontal**: fits that time span into the viewport, with 10% padding
  on each side so edge points aren't flush against the viewport border,
  and a 2-second minimum window so a single selected point (zero span)
  doesn't try to divide-by-zero into an infinite zoom.
- **Vertical**: fits (and scrolls to) only the motion tracks that actually
  have a selected point on them — NOT every track in the project, which
  is what `fitAll()` is for. Same binary-search approach, scoped to that
  smaller track set.
- After computing both zoom levels and re-rendering, scrolls the
  timeline horizontally to the start of the selection's (padded) time
  window and vertically to the first relevant track, so the result is
  immediately visible without an extra manual scroll.
- The button is disabled whenever nothing is selected (kept in sync via
  the same `updateSelectionButtons()` that already drives "Delete
  selected"'s enabled state), and calling `zoomSelected()` directly with
  an empty selection safely no-ops rather than throwing or mutating zoom
  state — verified explicitly, not just assumed.
- Keyboard shortcut: **Shift+Z** (plain `Z`/`z` deliberately left
  unbound for now). `\` stays mapped to `fitAll()`, so the two zoom
  actions have distinct, non-colliding shortcuts.

**Verified** against the live production server (via a disposable
headless-Chrome CDP session on an alternate test port, same methodology
as every other pass — production's own project data confirmed
byte-identical before/after): selecting all 74 points on a motion track
and clicking the real button (not calling the API directly) correctly
tightened both zoom sliders from their defaults (`pxPerSec` 80→51,
`vZoomFactor` 1→0.4); clearing the selection correctly disabled the
button and made a direct `zoomSelected()` call a confirmed no-op
(zoom values unchanged, no exception); re-selecting correctly
re-enabled the button.


## Live automation curve redraw during recording

Previously the timeline only showed a recorded pass's result AFTER
Stop/Pause (pulled from the server's finalized/resampled data). The
backend already broadcast one `recording_sample` WS message per captured
sample during an active pass (`handleIncomingMidiCc` in
`server/index.js`) — the frontend simply had no listener for it.
`frontend/js/app.js` now has `Ws.on('recording_sample', ...)`: each
sample is pushed into that track's local `curve.points` as a
`'live_'`-prefixed point (NOT persisted to the server — that's still
`finalizeRecorders()`'s job on stop/pause/punch-out), and only that one
track's canvas is redrawn (`Timeline.drawMotionCurve(canvas, track)` via
the new `Timeline.getMotionCanvas(trackId)` lookup), not a full
`Timeline.render()` — kept cheap even at a high MIDI message rate. These
live-preview points are cleared and replaced by the server's real
finalized/merged result once the pass ends (`reloadCurvesIfRecorded()` /
the `recording_finalized` WS message, the latter needed specifically for
punch-out auto-stop since that doesn't go through the frontend's own
Stop/Pause button handlers).

## 30 samples/sec capture-rate cap (UI responsiveness fix, supersedes "uncapped" design)

**This reverses the previous pass's "confirmed uncapped, no artificial
throttling anywhere" design, per Mauricio's direct instruction.** With up
to 8 motion tracks recording simultaneously, forwarding every raw
hardware MIDI message straight through to capture + live-redraw caused
the browser UI to become "super slow": some controllers send CC
continuously well over 200/sec per moving fader, so 8 simultaneous tracks
could mean 1000+ `recording_sample` broadcasts/redraws per second in
aggregate.

**Fix**: a 30 samples/sec cap (~33.3ms minimum spacing), applied **per
track, per active recording pass**, in `handleIncomingMidiCc()`
(`server/index.js`) — the exact point a sample is accepted into
`rec.samples`. Chosen over throttling earlier (client-side, before the WS
send) because:
- It's the one place that already knows which track/pass a CC belongs to
  (via `armed` + `midiBinding` matching), so per-track throttling falls
  out naturally instead of needing separate per-track timers client-side.
- It caps the `recording_sample` broadcast volume AND the per-sample
  curve redraw it drives on the frontend (the actual UI-slowdown culprit)
  for free, in one change.
- The live MIDI meter feed (`broadcast({type:'midi_cc',...})`, feeding
  `Mixer.setValue`) is intentionally **left un-throttled** — it's a cheap
  single fader update, not a full curve redraw, and wasn't implicated in
  the reported slowdown. Throttling it too would make live visual
  feedback feel sluggish for no benefit.

With 8 tracks each throttled to 30/sec, worst case is 240 accepted
samples/sec total across all tracks — comfortably within normal Node/WS
capacity, versus the previous uncapped-times-8 scenario.

**On top of the time-based cap**, a value-based no-op filter also skips a
sample if the control's value hasn't changed at all since the last
*accepted* sample for that track (a convenient, essentially-free
reduction in real-world traffic during a held/non-moving fader — part of
the "compress the datastream" ask, see its own section below).

**Verified by direct test** (`test/_tmp_throttle_test.js`, not committed —
see Verification section at the end of this README): 8 simultaneous
armed+bound tracks, each fed synthetic CC at a raw ~333/sec rate (every
3ms) for 3 seconds. Accepted sample counts landed at 86–87 per track
(~28.7–29.0/sec) — matching the 30/sec target (the small shortfall below
exactly 90 is expected: 33.3ms spacing means the first accepted sample of
a run doesn't align perfectly to tick boundaries over a short window).

## Finalize: NO simplification — every captured sample persists (reverses "Resampling fidelity" tightened-epsilon approach)

**This reverses the previous pass's `resampleToPoints(..., {epsilon:
(rec.max-rec.min)*0.0003})` call in `finalizeRecorders()` entirely**, per
Mauricio's explicit instruction that he wants **zero simplification** of
a finalized recorded curve — every sample that survived the 30/sec
capture throttle above should land in `track.curve.points`, one point
per sample.

**What changed**: `finalizeRecorders()` (`server/index.js`) no longer
calls `resampleToPoints` at all. Instead it maps `rec.samples` directly
into `{id, t, v, interp:'linear'}` points, 1:1, with no Douglas-Peucker-
style error-bound collapsing and no point-count reduction of any kind.
Point density in the saved curve is therefore exactly the capture rate —
a continuous 3-second fader move at the 30/sec cap now yields ~90 points
(previously, the tightened-epsilon resample from the prior pass would
have collapsed that same gesture down to on the order of ~15 points at
~5/sec).

`resampleToPoints()` itself is **left in `server/curve.js`, unused by
this path** — kept as potential future-use dead code (e.g. an opt-in
"simplify this track's curve" button someone might want later) rather
than deleted, since it's self-contained and tested independently.

**Punch-mode splice unaffected**: `splicePoints()` (`server/curve.js`)
still preserves everything outside `[punchIn, punchOut)` byte-for-byte
and replaces only the windowed region — it never cared how many points
the new-points array contained, only where they fall in time, so feeding
it raw unresampled points instead of a collapsed set required no changes
to the splice logic itself.

**Verified by direct test**:
- `test/_tmp_throttle_test.js`: for all 8 simultaneously-recorded tracks,
  the finalized `curve.points.length` matched the accepted-sample count
  from the throttle test above EXACTLY (86↔86, 87↔87, etc. — see
  Verification section) — confirming no further reduction happens at
  finalize.
- `test/_tmp_punch_live_test.js`: seeded a track with points at every
  integer second 0–10, armed a punch window `[3,6)`, recorded ~20 samples
  inside the window (40ms apart, so unaffected by the 30/sec cap), then
  finalized. Result: points at `t=0,1,2` (before `punchIn`) and
  `t=6,7,8,9,10` (at/after `punchOut`) survived byte-identical from the
  seed data; all 21 original seed points inside `[3,6)` were replaced by
  21 newly captured raw (unsimplified) points. Confirms the splice
  boundary logic is unaffected by removing the resample step.

Mouse-authored points (click/drag-added via the point editor, not from a
recording pass) are completely unaffected by this change — they still go
through the existing `POST .../points` / `PATCH .../points/:id` endpoints
exactly as before.

## Live hardware drive during recording (new — motors move in sync with the fader, not just after finalize)

**Gap closed**: previously, `startSerialTicker()`'s 20Hz tick loop called
`evaluateCurve(track.curve, t)` for EVERY motion track, including ones
currently being actively recorded — meaning a track's physical servo
output stayed frozen at whatever the OLD/pre-existing curve said until
`finalizeRecorders()` ran at Stop/Pause and overwrote `track.curve`. So
recording captured Mauricio's live fader gesture, but the real hardware
didn't visibly follow it in real time — only after the pass ended.

**Fix**: `computeMoveCommands()` (`server/curve.js`) now accepts an
optional third argument, `valueOverrides` (a `Map<trackId, number>`). For
any track present in the map, it uses that override value directly
instead of calling `evaluateCurve()`. `startSerialTicker()`
(`server/index.js`) builds this map on every tick from
`transport.activeRecorders`, reading each recorder's `rec.liveValue` —
the value of the LATEST sample accepted by the new 30/sec throttled
capture pipeline (set in `handleIncomingMidiCc()` right alongside
`rec.samples.push(...)`). Non-recording tracks are completely untouched
and still evaluate their persisted curve exactly as before;
`playback-service.js`'s headless loop-playback never passes an overrides
map, so it's unaffected either.

Net effect: a track currently being recorded now drives real hardware
from "what the fader is doing right now" (held at the latest accepted
value between ticks — same hold-until-next-command model the serial
protocol already uses for ordinary playback/resend), making live
recording simultaneously double as live manual control, matching how the
Master's own trackpad/pattern modes already work per
`docs/serial-protocol.md`'s "last commanded position" semantics — just
fed from the browser's MIDI input instead of a local trackpad.

**Verified**: `test/_tmp_punch_live_test.js`'s second test exercises
`computeMoveCommands()` directly (the exact function `startSerialTicker`
feeds overrides into) with a track whose curve says `v=15` at `t=5` via
normal evaluation, and confirms that passing a live override of `99` for
that track correctly returns `x:99` (not `x:15`) — i.e. the override
takes priority over curve evaluation, which is the entire mechanism this
fix relies on. End-to-end hardware movement itself couldn't be visually
confirmed without real connected servos (no hardware in this dev/test
environment — `serialLink.isOpen` is `false`, so `startSerialTicker`'s
tick loop returns early before reaching `serialLink.move()` at all,
exactly as it already did before this change whenever hardware isn't
connected), but the override-priority logic it depends on is directly
tested and passing.

## Realtime datastream — what was/wasn't done (per "compress the datastream if convenient" ask)

Evaluated three low-effort options to reduce WS traffic during
simultaneous multi-track recording, on top of the 30/sec capture-rate cap
already landed above:

1. **Value-based no-op filter (DONE)** — `handleIncomingMidiCc()` now
   skips accepting/broadcasting a sample if the control's value is
   *exactly* unchanged since the last accepted sample for that track (see
   "30 samples/sec capture-rate cap" above). This is a genuinely free,
   zero-risk addition layered on the throttle that was already being
   built — a held/non-moving fader now sends nothing extra at all instead
   of up to 30 identical samples/sec, with no correctness or latency
   tradeoff (it never delays or alters an actually-changed value, it only
   skips when there's provably nothing new to report).
2. **Batching multiple tracks' samples into one WS message per tick,
   instead of one message per sample per track (NOT done)** — would
   reduce message COUNT but not meaningfully reduce byte volume (each
   `recording_sample` message is already a tiny ~60-byte JSON object),
   and would add nontrivial complexity: the frontend's
   `Ws.on('recording_sample')` handler would need to iterate a batch
   instead of handling one flat message type, and the backend would need
   a per-tick accumulation buffer + flush timer that risks introducing
   its own latency (batching inherently means holding a sample briefly
   before sending it, working against the "near-real-time" goal of the
   live-hardware-drive feature above). At a throttled 240 samples/sec
   worst case across 8 tracks, message-count overhead alone is not a
   demonstrated bottleneck — skipped as not clearly worth the complexity/
   latency risk for this real-time control path.
3. **`ws` library's `perMessageDeflate` WebSocket compression (NOT
   done)** — checked: not currently enabled (`new WebSocketServer({
   server, path: '/ws' })` passes no options, and `perMessageDeflate`
   defaults to `false` when omitted). Didn't enable it: per-message
   DEFLATE has a well-documented CPU/latency cost per frame that scales
   poorly for many small, frequent messages (exactly this use case — tiny
   JSON objects, several times a second, during a user-interactive
   real-time control path) — the CPU cost of compressing/decompressing
   each tiny frame can plausibly exceed the bytes saved, and even a few
   extra milliseconds of per-frame latency works against the live-
   hardware-drive feature's near-real-time goal. Didn't find a case where
   this would be a clear win rather than a speculative one, so left
   uncompressed per the instruction to only implement options that are a
   genuine, low-risk, CLEAR improvement.

**Bottom line**: at the new 30/sec throttled rate across up to 8 tracks,
this is at most ~240 small JSON messages/sec aggregate — well within
normal Node/WS capacity — further reduced in practice by the no-op filter
whenever faders aren't actively moving. The no-op filter was adopted
because it's unambiguously free and correctness-preserving; batching and
WS compression were evaluated and explicitly NOT adopted because neither
demonstrated a clear improvement worth their added complexity/latency
risk for this real-time control path.

## Recording scope: only armed tracks, only inside the punch window (explicit verification)

Mauricio asked for an explicit re-check (not just an assumption) that the
per-track armed/muted model and the punch-splice model are airtight,
given the new 30/sec-throttle + live-drive-while-recording changes in
this same pass. Traced the code path and verified by direct test:

- **Unarmed tracks get zero writes, ever.** `handleIncomingMidiCc()`'s
  capture loop (`for (const rec of transport.activeRecorders.values())`)
  can only ever touch entries that are IN `transport.activeRecorders` —
  and `arm_record`'s handler only inserts a track into that map if
  `track.armed && track.midiBinding` (see the `arm_record` WS handler).
  A bound-but-unarmed track is therefore structurally unreachable from
  this loop, independent of whether CC messages matching its binding
  arrive — there is no separate code path (the live-drive-while-recording
  feature also only ever reads from `transport.activeRecorders` entries'
  `rec.liveValue`, so an unarmed track can never appear there either).
- **Punch-window scoping is per-armed-track, inherited "for free" from
  the existing design**: `handleIncomingMidiCc()`'s `withinPunch` check
  (`continue` if outside `[punchIn,punchOut)`) gates `rec.samples.push()`
  — meaning `rec.liveValue` (read by `startSerialTicker()` for live
  hardware drive) is *also* only ever updated from WITHIN the window; outside
  it, `rec.liveValue` simply stops advancing (frozen at its last in-window
  value) and, more importantly, an armed track OUTSIDE the window is never
  added to `startSerialTicker()`'s `liveOverrides` map at all if its
  `rec.liveValue` was never set this pass (still `null` from recorder
  initialization) — so during pre-roll, before any in-window sample has
  arrived, an armed track correctly falls back to evaluating its existing
  curve for hardware output, exactly like a non-recording track.

**Verified by direct test** (3 tracks: A armed+bound, B bound-but-NOT-
armed, C armed+bound; pre-existing seed curve points on all 3 at every
integer second 0–10; punch window `[3,6)`; synthetic CC sent for all 3
bindings continuously through simulated pre-roll+punch+post-punch-out):

- **Track B (unarmed)**: `curve.points` array was **byte-identical**
  before and after the pass — `before: [...seed_0..seed_10...]` exactly
  equals `after: [...seed_0..seed_10...]` (verified via
  `JSON.stringify(before) === JSON.stringify(after)`), including every
  point that fell inside what was the punch window for tracks A/C.
- **Tracks A and C (armed)**: points at `t=0,1,2` (before `punchIn`) and
  `t=6,7,8,9,10` (at/after `punchOut`) survived unchanged from the seed
  data; the 4 original seed points inside `[3,6)` were replaced by 13
  newly captured raw samples each (e.g. Track A:
  `t=3,3.021,3.271,3.521,3.77,4.019,4.27,4.52,4.771,5.021,5.27,5.52,5.77`)
  — confirming per-track independent punch-window scoping works
  identically for two simultaneously-armed tracks.
- **Live-drive override scoping**: direct unit check of
  `computeMoveCommands()` confirmed a track present in the
  `valueOverrides` map (standing in for "currently an active recorder
  with a live sample") gets driven by the override value (`42`), while a
  track NOT present in the map (standing in for "unarmed, never added to
  `activeRecorders`") is completely untouched and evaluates its own
  curve (`7`) — exactly the boundary Mauricio asked to confirm.

## Project delete button + playback-service dropdown fix

Two gaps found and fixed in the project-management UI:

**1. No "Delete project" button existed in the frontend**, even though
the backend (`store.deleteProject()` + `DELETE /api/projects/:id`) was
already fully wired from an earlier pass. Added `#btnDeleteProject` next
to Save/Revert in the topbar — disabled until a project is loaded,
enabled on `loadProject()`. Clicking it:
- Confirms destructively with the project NAME in the dialog text
  (`Permanently delete project "X"? This cannot be undone.`).
- Calls the existing `DELETE` endpoint, then resets the authoring UI to
  an empty/no-project state (clears `project`, the dropdown selection,
  the status labels, re-renders an empty `Timeline`/`Mixer`) rather than
  leaving stale references to now-deleted data.
- Refreshes BOTH the main `#projectSelect` dropdown AND the
  playback-service panel's `#playbackServiceProjectSelect` dropdown so
  the deleted project disappears from both immediately.

**`deleteProject()`'s CSV cleanup** (`server/project-store.js`): the CSV
export mirror lives in `projects/exports/`, keyed by
`<sanitized-name>-<id>.csv` (not just the id) — `deleteProject` now scans
that directory for any file ending in `-<id>.csv` and removes it too,
rather than only cleaning up the JSON + snapshot + audio dir as before.

**Deleting a project the playback-service is actively looping**: the
`DELETE /api/projects/:id` handler now checks
`playbackService.status().projectId === req.params.id` first and calls
`playbackService.stop()` if so, BEFORE deleting — chosen over blocking
the delete with an error because auto-stop is less friction for an
install/rehearsal workflow and there's no risk of silently leaving a
service referencing a vanished file afterward either way. Verified by
direct test: started the playback-service on a project, confirmed
`status().running === true`, deleted that project, confirmed
`status()` immediately came back `{running: false, projectId: null}`.

**2. "Run on device" dropdown (`#playbackServiceProjectSelect`) was
always empty** — root cause: `refreshPlaybackServiceProjectList()`
(the function that populates it from `Api.listProjects()`, the exact
same data source as the main dropdown) was fully implemented but **never
actually called anywhere** — not on page load, not after creating a
project, not after deleting one. The backend endpoint itself (`GET
/api/projects`) was never the problem. Fixed by calling it:
- In `init()`, alongside the existing `refreshProjectList()` call, so it
  populates on page load.
- In `createNewProject()`, so a newly created project appears in it
  immediately without a page reload.
- In `deleteCurrentProject()`, so a deleted project disappears from it
  immediately.

**Verified by direct test** (`test/_tmp_delete_test.js`, not committed):
created a project, confirmed its JSON+CSV existed on disk and it
appeared in `GET /api/projects`; deleted it via the endpoint; confirmed
the JSON file, snapshot file, and CSV export were all gone from disk,
and the project no longer appeared in `GET /api/projects` (the same data
source both frontend dropdowns read from — confirming both would update
correctly). Separately started the playback-service on a second project,
confirmed it reported `running:true` for that project, deleted the
project, and confirmed the service immediately reported `running:false`
with `projectId:null`.

## Punch-selection overlay: full-height strip, pixel-aligned with the ruler (bug fix)

**Bug**: the punch-in/out selection highlight previously rendered as a
small, per-track-lane box (one `.punch-overlay` div appended inside EACH
`.track-lane`, each independently positioned via `el.style.left =
timeToX(punchIn) + 'px'`), which both (a) only ever spanned one lane's
height rather than reading as "this time range, across every track" the
way DAW punch/loop highlighting normally works, and (b) could drift out
of visual alignment with the ruler's own In/Out shading — `#rulerCanvas`
had no corresponding left-margin accounting for the `.track-head`
column's width, so a track-lane's own `t=0` pixel and the ruler canvas's
`t=0` pixel were offset from each other by exactly 180px (the head
column width) at every scroll position, which is the actual root cause
of the reported misalignment.

**Fix**:
- `#rulerCanvas` now has `margin-left: 180px` (`style.css`), matching
  `.track-head`'s width, so the ruler's drawn time-axis origin lines up
  exactly with where lane content begins.
- Replaced the N per-lane overlay divs with ONE single overlay element
  (`#punchOverlayFull`, a sibling of `#tracksContainer` inside the same
  scrollable `#timelineScroll`), managed by a new `updatePunchOverlay()`
  function (replacing the old `drawAllPunchOverlays()`/
  `makePunchOverlay()`). It uses the exact same `timeToX()` the ruler and
  curves use for `left`/`width`, offset by `TRACK_HEAD_WIDTH` to land in
  lane-content coordinate space, and spans `top` from just below the
  ruler through `height` = the full rendered height of
  `#tracksContainer` (i.e. every visible track row, not one lane).
  Because it's a plain absolutely-positioned sibling inside the same
  native-scrolling container as the track rows (not `position:fixed` or
  a second sticky element), it moves in exact lockstep with the content
  on BOTH scroll axes automatically — no manual scroll-offset tracking
  code needed, unlike the ruler which needs its own `position:sticky`
  for the vertical axis specifically.

**Verified with hard pixel numbers** (headless Chromium + raw CDP, not a
screenshot claim — `getBoundingClientRect()` reads logged directly):
- Punch range `[2,5)` at default zoom (`pxPerSec=80`): overlay width
  `240px` exactly matches `80 * (5-2) = 240`; overlay spans
  `top=308, height=1592, bottom=1900` — identical to `#tracksContainer`'s
  own `top=308, height=1592, bottom=1900` (full-height strip confirmed,
  not a single-lane box).
- Zoom changed to `pxPerSec=200`: overlay width became `600px`, exactly
  matching `200 * 3 = 600` (re-verified live recompute, not stale).
- Horizontal scroll to `scrollLeft=300`: overlay's left-edge offset
  FROM the ruler's own left edge was `400px`, exactly matching
  `pxPerSec(200) * punchIn(2) = 400` — a **diff of 0px** — confirming the
  overlay stays pixel-aligned with the ruler through scroll, not just at
  `scrollLeft=0`.

## Automation curve amplitude: canvas.height kept in sync with actual lane height (bug fix)

**Bug risk investigated**: canvas elements have two independent height
concepts — the `.height` ATTRIBUTE (internal drawing coordinate space,
what `valueToY`/`yToValue`/`drawMotionCurve` actually scale against) and
the CSS-rendered display size. If these diverge, the curve renders
cramped into a smaller coordinate space than its visually displayed
area, or clipped/stretched the other way.

**Finding**: `renderAudioTrack()`/`renderMotionTrack()` (`timeline.js`)
already set `canvas.height = headH` (the attribute) using the SAME
`headH` value (`audioLaneHeight(collapsed)`/`motionLaneHeight(collapsed)`)
used for `lane.style.height = headH + 'px'` (the CSS size) — both read
from one shared local variable computed once per render call, so there
was no actual bug in the current code: attribute and CSS height were
already driven by the same source of truth. The collapse-height-boost
fix earlier in this same pass (which changed collapsed lanes from
shrinking to growing) flows through this exact code path automatically,
since both `canvas.height` and `lane.style.height` are set from the same
`headH` variable on every `render()` call (which itself re-runs on every
collapse-toggle and every vertical-zoom-slider `input` event).

**Verified with hard pixel numbers** (not "looks right" — logged
`canvas.height` attribute vs `lane.getBoundingClientRect().height`
side-by-side) across all 4 collapsed/expanded × vertical-zoom
combinations requested:
- Collapsed, vZoom=1.0: `canvasHeightAttr=198`, `laneCssHeight=198` — exact match.
- Expanded, vZoom=1.0: `canvasHeightAttr=110`, `laneCssHeight=110` — exact match.
- Expanded, vZoom=0.6: `canvasHeightAttr=66`, `laneCssHeight=66` — exact match.
- Collapsed, vZoom=0.6: `canvasHeightAttr=119`, `laneCssHeight=119` — exact match.

All four combinations show `canvas.height === lane CSS height` exactly,
confirming the curve's vertical amplitude scaling (`valueToY`/
`yToValue`, which both take the canvas's actual pixel height as their
scale reference) always uses the FULL available lane height in every
collapsed/expanded/zoom-level combination, both before and after the
collapsed-lane-boost change earlier in this pass.


## Punch-in/out recording with pre-roll

A real DAW-style punch-in/out workflow with pre-roll, layered on top of
the existing full-pass record/play/stop transport without changing its
default behavior when no punch segment is set.

**Setting the punch segment**: either drag on the ruler (`#rulerCanvas`)
— a plain click still seeks, as before; a click-drag selects a time range
shown as a red-tinted overlay on the ruler and every track lane — or type
exact values into the **In** / **Out** number fields in the transport bar
(`#punchInInput` / `#punchOutInput`), which stay in sync with ruler drags
either direction. **Pre-roll** (default 2s) is a number input
(`#prerollInput`) next to them. **Clear punch** removes the segment,
reverting to ordinary full-pass record.

**Pre-roll on Record**: if a punch segment is set AND Record is armed,
pressing Play starts playback (both audio via `AudioEngine.play()` and
the backend transport position) from `max(0, punchIn - preroll)` — NOT
from wherever the playhead currently sits — giving the performer a
lead-in to get their timing right before the actual punch-in point. If
Record is NOT armed, a punch segment being set doesn't change Play's
normal "play from current position" behavior.

**Capture only within the window**: `handleIncomingMidiCc` in
`server/index.js` now checks the current transport position against
`transport.punchIn`/`punchOut` before pushing a sample — during pre-roll
(`t < punchIn`) and at/after punch-out (`t >= punchOut`), CC messages are
still rebroadcast for live meters but are NOT appended to
`rec.samples`/broadcast as `recording_sample`, even though audio/transport
keep running. This only applies when a punch window is active; ordinary
full-pass recording captures everywhere, as before.

**Punch-out auto-stops recording only**: the 20Hz serial ticker interval
(`startSerialTicker()`) now also checks, on every tick while
`state === 'recording'`, whether the current transport position has
reached `punchOut`; if so it calls `finalizeRecorders()` (merging the
pass's samples into the curve — see below) and transitions
`transport.state` from `'recording'` to `'playing'` — **not** `'stopped'`
— so audio/transport keep running past punch-out exactly like a real
DAW's punch-out (record ends, playback continues). This is also the one
case where the frontend needs the dedicated `recording_finalized` WS
message (rather than only its own Stop/Pause button handlers) to know to
pull the finalized/merged curve and drop its live-preview points — since
nothing the user clicked triggered this stop.

**Merge, not replace — the critical data-model change**: when a punch
window was active for the pass that just finalized, `finalizeRecorders()`
no longer does `track.curve.points = points` (the old unconditional
full-replace). Instead `server/curve.js`'s new `splicePoints(existing,
newPoints, punchIn, punchOut)` keeps every existing point with
`t < punchIn` or `t >= punchOut` **completely untouched** (verified
byte-identical, including original `id`s, in the test below) and splices
in only the newly resampled points for the window in between. If NO punch
segment was active for a pass, the original full-replace behavior is
preserved exactly — **punch is strictly additive, never a silent
replacement of normal full-pass recording.**

Boundary handling: no synthetic points are injected exactly at
`punchIn`/`punchOut` — whatever raw samples happened to land at or near
those boundaries (capture already stops exactly at `t >= punchOut`, per
above) become the natural edge points of the spliced-in region;
`evaluateCurve`'s existing clamp-to-nearest-point behavior for any small
gap at the very edge is accepted as adequate for this v1 scope, matching
the rest of the curve model's "intentionally minimal" posture.

**Protocol extension**: `arm_record` WS message now optionally carries
`{ punchIn, punchOut, preroll }` (all omitted/absent = ordinary full-pass
mode, unchanged from before). `disarm_record` clears the punch window.
Both `armed` broadcast replies echo back the active punch window so any
connected client (not just the one that armed it) can reflect it in its
UI.

**Verified end-to-end via a simulated WS client** (no physical MIDI
controller needed for this layer of verification — see "Known
limitations" for what still needs a human + real hardware):
- Set up a track with pre-existing curve points at `t = 0, 1.5, 4.5, 6`.
- Armed with `punchIn: 2, punchOut: 4, preroll: 1`, drove simulated
  `transport_position` + `midi_cc` messages from `t=1` (the expected
  pre-roll start) through `t=5`, with CC traffic the entire time.
- Confirmed via the saved project JSON after the pass: `t=0` and `t=1.5`
  points were preserved **exactly** (same `id`, `t`, `v`, `interp`);
  `t=4.5` and `t=6` points were also preserved exactly; only the `[2,4)`
  window was replaced with newly resampled points from the simulated CC
  traffic.
- Separately verified punch-out auto-stop: armed `punchIn:1, punchOut:2,
  preroll:0.5`, drove transport position from `0.5` through `2.5` WITHOUT
  ever sending an explicit `stop`/`pause` message — confirmed the
  transport state transitioned `recording -> playing` (not `stopped`) on
  its own once position crossed `2`, a `recording_finalized` broadcast
  fired, and only samples with `1 <= t < 2` were captured into the curve.

## Per-track Record-arm, Mute (motion + audio)

Previously a motion track was implicitly armed to record just by HAVING a
`midiBinding` — every bound track always recorded together, with no way
to select a subset. This is now decoupled:

- **`armed` (motion tracks only)**: an explicit boolean per motion track,
  shown as a "Rec" checkbox in the track-head (visible even when the
  track-head is collapsed). The `arm_record` WS handler in
  `server/index.js` now requires **both** `track.armed === true` **and**
  a MIDI binding before adding that track to `transport.activeRecorders`
  — a track with a binding but `armed: false` is correctly excluded from
  `activeRecorders` and never captures samples (verified directly: sent
  matching CC traffic to such a track during an armed pass and confirmed
  0 points resulted, vs. >0 for a track that was both bound and armed).
  This is the single behavior change from "any bound track records" to
  "any bound AND explicitly armed track records" — nothing else about
  binding/learn-mode changed.
- **`muted` (motion tracks)**: shown as a "Mute" checkbox, also visible
  collapsed. When muted, a motion track is skipped in the 20Hz serial
  ticker's hardware-output evaluation (`startSerialTicker()` in
  `server/index.js` — `if (track.muted) continue;` before even checking
  `hardwareTarget`) and skipped in the live mixer value update during
  playback (`frontend/js/app.js`'s `startRaf()` tick, and the `midi_cc`
  live-meter listener) — but the track stays visible in the UI, fully
  editable, just inert for output/display purposes. This is independent
  of `armed` — a track can be armed+muted (records but doesn't drive
  hardware/mixer live), muted+not-armed (just inert), etc.
- **`muted` (audio tracks)**: shown as a "Mute" checkbox on the audio
  track head. `frontend/js/audio-engine.js`'s `AudioEngine` now routes
  every track's buffer through a per-track `GainNode` (`setMuted(trackId,
  muted)` sets its gain to 0/1); muting takes effect immediately even
  mid-playback (no restart needed) since the gain node, not the
  scheduling, is what's toggled.
- **"Play" is the inverse of mute** (no separate solo control was added):
  with only up to 16 tracks total and Mauricio's actual ask being "pick
  which subset records," a simple per-track mute covers the stated need
  without adding a second interacting control whose solo/mute precedence
  rules would need separate documentation. If isolating one track
  quickly turns out to be a frequent need, a conventional solo (implicit
  silence of all non-soloed tracks when any track is soloed) would be the
  natural follow-up — flagging this choice explicitly since the original
  ask left it open.
- All three flags (`armed`, `muted` on motion tracks; `muted` on audio
  tracks) persist via the existing PATCH endpoints — the `pick()`
  whitelist in both PATCH routes (`server/index.js`) now includes them —
  and were verified to survive a PATCH + project reload.

## Autosave + snapshot/revert (no more "unsaved changes")

**Every edit is now an immediate persist** — there is no longer a
meaningful distinction between "unsaved local edits" and "saved state."
This was already mostly true (every individual mutation already had its
own granular REST endpoint — renaming, moving a point, toggling mute,
etc. — each calling `store.saveProject()` server-side on that one
endpoint), and was audited this pass to confirm there is no change path
left that only lives in local JS state: `onTimelineChange` in
`frontend/js/app.js` persists every `kind` it handles (audio/motion
field patches, marker add, point add/update/delete, MIDI-learn-arm), and
`addAudioTrack()`/`addMotionTrack()` persist via their REST calls before
pushing into the local `project.*` arrays. The one thing that used to be
a distinct "Save" action — a full `PUT /api/projects/:id` of the whole
doc — has been **repurposed**, not removed (see below); there is no
remaining code path that mutates `project.*` locally without an
accompanying REST call.

**What "Save" and "Revert" mean now**: clicking **Save (snapshot)** no
longer persists anything new (the live state is already current) — it
freezes a **named snapshot** of the project's current state
(`POST /api/projects/:id/snapshot`, writes
`projects/data/<id>.snapshot.json`), which is NOT affected by anything
that autosaves afterward. **Revert to snapshot**
(`POST /api/projects/:id/revert`) overwrites the live project with
whatever was in that snapshot, discarding every autosaved edit since the
snapshot was taken, and reloads the project in the UI (and broadcasts a
`project_reverted` WS message so any other connected client reloads too).

This is a **single-slot** snapshot (one "last manually saved version"
per project, not a history of multiple named snapshots) — chosen because
the literal ask was "revert to the previous version manually saved"
(singular), and a single slot is both sufficient for that and much
simpler to implement correctly than a multi-snapshot history/UI. The
Revert button is disabled until a snapshot exists for the currently
loaded project (checked via `GET /api/projects/:id/snapshot/status` on
load).

**Verified**: made several different kinds of edits (rename, point add,
armed/muted toggle flip) with no "Save" click in between, then
independently re-fetched the project fresh from the server (simulating a
page reload) and confirmed every edit was present — proving autosave
works with zero explicit save action needed. Separately: took a snapshot,
made further edits (confirmed those edits DID land in the live
server-side JSON, i.e. autosave kept working after a snapshot), then
reverted and confirmed via the project JSON that the pre-snapshot state
came back exactly, and the post-snapshot edits were gone.

## Motion automation CSV export

On **every autosave** (every call to `store.saveProject()`, i.e. the
same trigger as the live JSON write — not deferred to manual
Save/snapshot time, since "always current" was the explicit goal and the
write is cheap plain text), the backend also regenerates a CSV export of
the motion automation data at
`projects/exports/<sanitized-project-name>-<projectId>.csv`.

**Shape chosen: long format**, one row per curve point across ALL motion
tracks, columns `track_name, track_id, time_s, value, interp_to_next,
hardware_node_id, hardware_axis`. A wide format (one column per track,
shared time axis) was considered and rejected: curve point times are NOT
shared across tracks (each track's points land wherever that track's own
mouse-editing/recording happened to put them), so a wide format would
either need to resample every track onto a common axis (lossy, and
duplicates the app's own curve-evaluation logic for no clear benefit) or
leave most cells empty and hard to read. Long format is a direct,
lossless mirror of the JSON curve data and is exactly the shape you'd
want for filtering/pivoting by track name in a spreadsheet. Hardware
mapping columns are included since knowing what a track's automation
numbers actually drive (which node/axis) is relevant context for anyone
opening this file outside the app.

This CSV is a **write-only export artifact** — the app never reads it
back; the project JSON remains the single canonical live data store.
Verified by reading the generated file back and confirming its rows
match the live project JSON's `curve.points` exactly (track name/id,
time, value, interp, hardware target) after adding a point via the REST
API and re-checking the CSV picked it up on the very next autosave.

Projects persist as JSON under `projects/data/<uuid>.json`; audio files
assigned to a track are copied (not referenced by original path) into
`projects/audio/<projectId>/<trackId-or-uuid>-<sanitized-filename>`, served
at `/audio/<projectId>/<fileName>`.

```jsonc
{
  "id": "uuid",
  "name": "string",
  "createdAt": "ISO8601", "updatedAt": "ISO8601",
  "audioTracks": [            // max 8
    {
      "id": "uuid", "name": "string", "color": "#hex",
      "fileName": "string|null",      // relative to projects/audio/<id>/
      "filePath": "string|null",      // same value, kept for clarity
      "markers": [{ "id": "uuid", "time": 12.34, "label": "string" }],
      "muted": false                  // excludes this track's buffer from Web Audio playback
    }
  ],
  "motionTracks": [           // max 8 (same cap as audio tracks); new projects
                               // start with exactly 8 pre-created, "Fader 1".."Fader 8"
    {
      "id": "uuid", "name": "string", "color": "#hex",
      "min": 0, "max": 180,           // automation value range; maps to
                                       // real servo angle degrees 1:1 in
                                       // this v1 (no separate calibration
                                       // curve) — set min/max to the
                                       // Node's actual calibrated travel

      "markers": [...],
      "midiBinding": { "device": "string", "channel": 0, "controller": 19 } | null,
      "showAsFader": true,            // shows in bottom mixer panel
      "hardwareTarget": { "nodeId": 3, "axis": "x" } | null,  // axis: x|y|relay
      "curve": {
        "points": [{ "id": "uuid", "t": 1.5, "v": 50, "interp": "linear" }],
        "defaultInterp": "linear"
      }
    }
  ]
}
```

### Automation curve model — canonical representation & what was built

Per the mid-build steer on mouse editing, the curve is **point-based**
(`curve.points[]`), and this is the **single canonical representation**
played back to hardware, authored by **either** method:

- **Mouse authoring** (`frontend/js/timeline.js`): click empty motion-track
  lane space → adds a point at that time/value immediately (persisted via
  `POST .../points`). Click-drag an existing point → repositions it in
  time and value live, committed on mouse-up (`PATCH .../points/:id`).
  Click a point without dragging → opens a small popover (`#pointEditor`)
  for numeric time/value entry, an interpolation-mode dropdown, and delete.
- **Live MIDI recording**: a dense raw sample stream `[{t, v}, ...]` is
  captured during an armed+recording pass (one sample per CC message that
  matches the track's binding), then on Stop/Pause it's run through
  `server/curve.js`'s `resampleToPoints()` — a greedy Douglas-Peucker-style
  simplification that collapses runs of near-equal slope into single
  segments — and the result **replaces** that track's `curve.points[]`.
  Verified in this pass: a 21-sample linear fader ramp (CC 0→127 over
  ~0.6s) resampled down to exactly 2 points (start, end) — see
  Verification below.
- Either way, the mouse point-editor sees and can further adjust whatever
  ended up in `curve.points[]`, regardless of which method produced it —
  there is no separate "recorded" vs. "authored" data shape.

**Interpolation (per-segment, v1 scope)**: each point's `interp` field
describes the segment from that point to the *next* one:
- `linear` (default) — straight interpolation.
- `ease` — cosine-based ease-in/ease-out.
- `step` — holds this point's value, jumps at the next point's time.

No bezier handles / per-point curve shaping beyond these 3 modes — this
was an explicit, deliberate v1 scope cut per the steer ("don't
over-engineer it").

### Hardware target mapping model

Each motion track optionally carries `hardwareTarget: {nodeId, axis}`
where `axis` is `"x"`, `"y"`, or `"relay"`. Tracks with no `hardwareTarget`
are pure automation data with no live hardware effect. On playback, the
backend's 20Hz serial ticker (`server/index.js`'s `startSerialTicker`)
groups all motion tracks by `nodeId` so a single node's `x`/`y`/`relay`
travel in **one** move command (per the protocol's own requirement that
both axes travel together to avoid "dog-legging" a diagonal move).

## Recording gap-fill (hold at last-known fader position)

Fixes a specific fidelity gap: when a recording pass starts (or, in punch
mode, the instant `punchIn` is reached), there's often a brief period
before the performer actually touches the bound physical control — the
first real CC message for THIS pass might arrive a few hundred ms or a
couple seconds in. Previously, that gap period was effectively
undefined/left to whatever stale data was already there until the first
real sample arrived and the curve would otherwise jump discontinuously at
that first sample.

**Fix**: `server/index.js` now tracks a `lastKnownMidiValue` map (keyed
by `device||channel||controller`), updated on every incoming CC message
regardless of recording state — in-memory only, intentionally NOT
persisted to disk (doesn't need to survive a server restart; it's a
convenience to avoid a snap/jump, not canonical automation data). When a
recording pass starts (the `'play'` WS handler, when
`activeRecorders.size > 0`), each armed recorder is seeded with:
- `windowStart`: where this pass's actual capture window begins
  (`punchIn` for punch mode, else wherever playback started from).
- `gapFillValue`: that binding's last-known raw CC value (if the control
  has EVER sent a CC, in this session or an earlier one) converted into
  the track's value range — **or**, if the binding has never been heard
  from at all, falls back to evaluating the track's own existing curve at
  `windowStart` (so a track with prior automation data doesn't snap to
  zero) — **or**, if that curve has no points either, falls back to the
  track's `min`. This fallback chain is explicit and documented here
  since "last known" has no value yet in the genuinely-never-touched
  case.

On the FIRST real CC sample received for this pass (`rec.seeded` flips
from `false` to `true`), if that sample's timestamp is after
`windowStart`, a single synthetic sample `{t: windowStart, v:
gapFillValue}` is inserted before it — producing a flat hold from
`windowStart` to the first real sample, then normal live capture from
there on, with no artificial jump. This composes correctly with the
punch-splice logic (`splicePoints`): the gap-fill only changes WHAT ends
up in `rec.samples` for this pass, not where `finalizeRecorders()` splices
those samples in — points strictly outside `[punchIn, punchOut)` remain
completely untouched regardless.

**Verified**: simulated a pass where the bound control sent a CC value
(64/127) in an earlier interaction (establishing last-known), then
recording started with a deliberate 1-second gap with zero CC traffic,
then real CC messages arrived — confirmed the resulting curve held flat
at the converted last-known value (~90.7 on a 0–180 range) for the gap,
then transitioned cleanly to the real captured values from the first real
sample onward, no discontinuity artifact. Separately verified the
never-touched-before fallback case produces a clean flat hold at the
track's min (no prior curve data existed) with no `NaN`/`undefined`
anywhere in the resulting points. Re-ran the punch-splice boundary test
from the earlier pass with this change present and confirmed points
strictly outside `[punchIn, punchOut)` are still preserved exactly.

## Playback service — headless loop-playback for installation runtime

**This is a separate feature from the authoring GUI's editing transport**
above — flagging it distinctly since it serves a different use case:
once a project's automation is finished being authored/recorded in this
GUI, the actual art installation needs to run that one project's motion
automation **on an infinite loop**, unattended, driving the real ESP32
hardware — not the GUI's normal one-shot play/pause/stop/record transport
meant for editing.

**Scope decision, stated explicitly**: this is a **motion-automation-only**
playback service. It does **not** play audio out loud. The assumption is
that audio for the installation is either handled by a separate system
entirely, or isn't something Mauricio has asked for from this specific
service yet — if synced audio-out-loud from this headless service turns
out to be needed, that's new scope (likely a Pi audio pipeline) that
hasn't been built here. This keeps the service's only job "evaluate
motion curves at a looping position, send serial move commands," which is
exactly the GUI's existing serial-ticker responsibility, just headless
and looping instead of browser-clock-driven and one-shot.

**Implementation** (`server/playback-service.js`, a self-contained
`PlaybackService` class):
- `start(projectId)` loads that project (read-only snapshot taken at
  start time — NOT auto-refreshed while looping; if you edit the project
  in the GUI while it's looping, restart the service to pick up changes),
  computes its duration as the max curve point time across all motion
  tracks (see the class's own doc-comment for why this, not "longest
  audio," is the right duration for a motion-only service), and starts a
  20Hz interval (matching the existing live-editing serial ticker's
  cadence) that advances `position`, wraps back to `0` and increments
  `loopCount` once `position` reaches the project's duration, and sends
  serial move commands for the current position.
- **Shares `computeMoveCommands()`** (`server/curve.js`) with the
  existing live-editing transport's serial ticker — this was explicitly
  refactored out of `startSerialTicker()` into that shared function
  specifically so the two callers' hardware-move-generation logic can
  never drift apart. Verified: `startSerialTicker()` was refactored to
  call the same shared function and re-tested (no behavior change in the
  existing editing-transport serial output).
- **Completely isolated from the editing transport's state**: never
  touches `server/index.js`'s `transport` object, the WS-driven
  play/pause/stop/arm_record state machine, or `activeRecorders`.
  Verified: ran the playback service looping one project while separately
  exercising the normal editing WS transport (play/stop/arm_record) on
  the SAME server process — no interference either direction.
- `stop()` fully resets the service's state (no leftover project/position
  bleeding into the next `start()` call) — verified by starting on
  project A, switching directly to project B via another `start()` call,
  and confirming status correctly reported only project B with position
  reset to 0.

**REST API**: `POST /api/playback-service/start { projectId }`,
`POST /api/playback-service/stop`, `GET /api/playback-service/status`
(returns `{running, projectId, projectName, position, durationSec,
loopCount, elapsedMs}`).

**GUI panel**: a small "Run on device (loop)" control group in the
top-bar `.hw-controls` area — a project dropdown + Start/Stop buttons + a
live status line (polls `/status` while visible) showing which project
is looping, current position/duration, loop count, and elapsed uptime.
This runs within the SAME dev-machine Node process as the authoring GUI
for now (shares the same `SerialLink` connection, same project store) so
Mauricio can test the loop-playback concept today, before any Pi 5
migration.

**Verified** (no real ESP32/Pi connected — see "Known limitations" for
what remains hardware-dependent and genuinely untested):
- Started the service against a real test project with a `hardwareTarget`
  set and a ~0.6s curve; over ~2.2 seconds of running, confirmed
  `loopCount` reached 2 and position correctly stayed within
  `[0, durationSec)`, continuously, no crash.
- Switched directly from looping project A to looping project B via a
  second `start()` call and confirmed status immediately reflected only
  B, with no stale A state.
- Confirmed `computeMoveCommands()` output for a scenario with one muted
  motion track and two non-muted tracks sharing a hardware node (x+y axes)
  correctly excluded the muted track and correctly grouped x+y into ONE
  move command per spec — and confirmed that grouped command encodes
  byte-correctly via `server/protocol.js`'s `encodeMove()` (reusing the
  same unit-tested encode/decode path as everything else that talks
  serial-protocol.md).
- **Not tested**: real ESP32/Master hardware, a real Raspberry Pi 5 (none
  exists for this project yet), and the loop boundary's behavior under
  real servo physical travel timing — same honesty bar as every other
  hardware-dependent piece of this project (see "Known limitations").

### Migration path to a standalone Pi 5 service

This runs inside the same Node process as the authoring GUI today purely
for convenience of testing the loop-playback *concept* before a Pi 5
exists. The eventual standalone Pi deployment would NOT need any of the
Express/WebSocket/frontend machinery — just:
- `server/playback-service.js` (the loop runner itself)
- `server/serial-link.js` + `server/protocol.js` (real hardware I/O)
- `server/curve.js` (curve evaluation + the shared `computeMoveCommands`)
- The read-only subset of `server/project-store.js` (`loadProject`,
  `projectPath`) — the Pi daemon only needs to READ a project file
  that was authored/exported from this GUI (e.g. copied over via `scp`
  or synced some other way — out of scope here, just noting the data
  path), not the full CRUD surface.

A tiny entry-point script (`node playback-daemon.js <projectId>`, calling
`new PlaybackService(serialLink).start(projectId)` directly with no REST
layer at all) plus a `systemd` unit to run it on boot would be the
natural next step once real Pi 5 hardware exists to test against — not
built in this pass since there's nothing to verify it against yet, and
building an untestable systemd unit risks shipping something subtly wrong
with no way to catch it.



`server/protocol.js` is a pure encode/decode module (no I/O) implementing
the move command + node list + remote play/stop/record pass-through from
`docs/serial-protocol.md`:
- `encodeMove({node,x,y,relay})` → `{"node":3,"x":120.5,"y":90}\n` (omits
  unset axes so the Master holds last-commanded position, per spec).
- `encodeList()` → `{"cmd":"list"}\n`.
- `encodeRemoteRecordStart/Stop`, `encodeRemotePlay/Stop`, `encodeRemoteClear`,
  `encodeSpaceQuery` — the "nice to have" remote sequence commands, built
  but not wired into any UI in this pass (serial/hardware was explicitly
  deprioritized mid-build in favor of the recording/editing GUI — see
  "Known limitations" below).
- `parseLine()` classifies every documented reply shape (`ack`, `nodes`,
  `upload_result`, `play_result`, `space_reply`, `parse_error`).

`server/serial-link.js` wraps this with a real `serialport` connection
(115200 baud, line-buffered). `server/index.js` exposes `GET /api/serial/ports`,
`POST /api/serial/connect`, `POST /api/serial/disconnect`,
`GET /api/serial/status`, and runs a 20Hz ticker that evaluates every
hardware-targeted motion track's curve at the current transport position
and sends grouped move commands while playing/recording.

## Known limitations / what's untested without hardware

**Deprioritized by explicit mid-build instruction** — no ESP32 is
connected to this dev machine and won't be for this pass, so hardware
verification effort was capped in favor of the recording/editing GUI:

- **Real ESP32 serial round-trip**: not tested with real hardware. What
  *was* verified: `server/protocol.js`'s encode/decode logic produces
  byte-for-byte correct JSON lines matching every documented example in
  `docs/serial-protocol.md` (unit tests in `test/protocol.test.js`, all
  passing), including a mock/fake serial port loopback test. The real
  `serialport` wrapper (`server/serial-link.js`) opens real ports and was
  exercised against `/api/serial/ports` (lists real `/dev/tty*` entries on
  this machine) and `/api/serial/status`, but never against an actual
  Master board — **a human needs to plug in a Master board, hit Connect,
  and confirm the node list populates and a move command actually moves a
  servo** before trusting this in production.
- **Live MIDI CC learn-mode / recording end-to-end with real hardware**:
  not tested with a real nanoKONTROL/MidiMix plugged into a real remote
  browser (no second machine available to this agent). What *was*
  verified: the full backend pipeline (WS `midi_cc` message → learn-mode
  binding → armed recording → sample capture → resample → canonical
  curve persistence) end-to-end using a Node script that sends fake
  `midi_cc` WebSocket messages simulating an "AKAI MidiMix" controller —
  proving the server-side logic is correct and genuinely
  controller-agnostic. **What a human needs to do**: open the HTTPS
  Tailscale URL on the remote machine with the controller plugged in,
  click "Enable Web MIDI", grant the browser permission prompt, click
  "Learn MIDI" on a track, move a real fader, confirm the binding shows up
  correctly, then Arm Record + Play and confirm a real recorded pass
  shows up as curve points in the timeline.
- **Web MIDI over the HTTPS Tailscale URL from a genuinely separate
  remote browser**: not tested with a second machine (see the secure-
  context section above) — tested only that the HTTPS server itself
  serves correctly over the Tailscale IP via `curl`.
- **Multi-track audio playback sync/latency under load**: Web Audio
  scheduling against one `AudioContext` clock is the standard
  sample-accurate approach, and buffer loading was verified to work (a
  real project WAV from `audios/` loads, decodes, and its waveform
  renders), but real multi-file (up to 8 simultaneous mono WAVs)
  synchronized playback drift over a long session was not stress-tested.

## Verification performed in this pass (transcript summary)

- `npm install` + native module build for `serialport` succeeded
  (`node -e "require('serialport')"` → OK).
- `node test/protocol.test.js` — **16/16 unit tests pass**, covering every
  documented example in `docs/serial-protocol.md` plus a mock-serial
  byte-for-byte loopback check.
- Started the backend (`node server/index.js`) in the background; both
  HTTP (`:7890`) and HTTPS (`:7891`, self-signed) listeners confirmed up.
- `curl` confirmed `/`, `/js/app.js`, `/css/style.css` all return `200`.
- Full project round trip via REST: created a project, added a real audio
  track using
  `audios/YASI speaker 1 voices [redacted] 1MIX2_SPEAKER 1 VOICES.wav`
  (copied into `projects/audio/<id>/`, confirmed the **original file's
  md5sum unchanged** afterward), added 8 motion tracks (confirming the cap
  — a 9th request returned `400 {"error":"max 8 motion tracks"}`), set
  min/max + showAsFader on one, added/patched/deleted curve points,
  saved (`PUT`), reloaded (`GET`), and diffed before/after JSON — **exact
  match**, including point data.
- Confirmed the assigned WAV is served at `/audio/<id>/<fileName>` with
  `200` and the correct byte size.
- `curl`'d both the HTTP and HTTPS servers via the live Tailscale IP
  (`tailscale ip -4` → `100.87.15.97` at test time — **always re-read this
  fresh**, it's not hardcoded anywhere in code) and got `200` from both,
  confirming the server is not accidentally localhost-only.
- Opened a raw WebSocket connection and exercised `select_project`,
  `midi_cc` relay, `learn/arm` → `midi_cc` → `midi_learned` persistence,
  and a full `arm_record` → `play` → streamed `midi_cc` samples → `stop`
  → `recording_finalized` pass — confirmed the resampled curve (2 points
  for a clean linear ramp) was persisted to the project JSON correctly.
- `server/curve.js`'s `evaluateCurve()` spot-checked against `linear`,
  `step`, and `ease` segments directly via a Node script — correct.
- MIDI device detection honesty check (`test/midi-detect.js`): confirmed
  this backend has zero MIDI library dependency by design; ran `amidi -l`
  on this dev machine for context only (shows `UMC204HD 192k MIDI 1`, an
  audio interface's MIDI port, not a controller — and irrelevant to the
  app's actual MIDI path per the architecture above).
- `tailscale cert` attempted and failed (`"your Tailscale account does not
  support getting TLS certs"`) — documented honestly, worked around with
  a self-signed cert covering the Tailscale IP + MagicDNS name.

**Not performed** (explicitly out of scope / hardware-dependent, see
"Known limitations" above): real ESP32 move commands, real MIDI controller
plugged into a real remote browser, multi-track playback drift
stress-test.

## Raspberry Pi 5 migration path

What should "just work":
- `npm install` on Raspberry Pi OS (64-bit, Node 18+) — Express/ws/multer/
  uuid are pure JS, no native deps.
- Serving the frontend as static files — no build step, no bundler.
- Binding to `0.0.0.0` and reaching it over Tailscale — identical to this
  dev setup, just install `tailscale` on the Pi.

What honestly might need adjusting (**flagging, not promising**, since
none of this has been tested on real Pi hardware in this pass):
- **`serialport`'s native binding** (`@serialport/bindings-cpp`, built via
  `node-gyp-build`) needs an ARM64 rebuild on the Pi — `npm install` should
  trigger this automatically via `node-gyp`, but Pi OS needs build tools
  present (`build-essential`, Python 3) for the native compile to succeed;
  if a prebuilt binary isn't published for your exact Node/ARM64
  combination, this could be the first thing that breaks.
- **Serial port permissions**: the Pi user needs to be in the `dialout`
  group (`sudo usermod -aG dialout $USER`, then re-login) to open
  `/dev/ttyACM0` without running as root — not needed on this dev machine
  because no port was actually opened against real hardware.
- **Self-signed cert regeneration**: the Pi will have its own Tailscale IP
  — regenerate `certs/tailscale.crt`/`.key` with that IP in the SAN (see
  the openssl command above) rather than copying this dev machine's cert.
- **Running as a persistent service**: not set up in this pass — `systemd`
  unit or similar would be the natural next step for "the installation
  controller runs on boot," out of scope here.

## Recording-arm/mute state architecture (in-memory authority, not disk round-trip)

**This supersedes the previous pass's `trackIds`-snapshot fix.** That fix
(documented in the old `arm_record` handler, see git history) closed ONE
specific race — a Rec checkbox toggled then Record clicked immediately,
racing the fire-and-forget `PATCH` — by having the frontend carry a
snapshot of its believed-armed track ids ONCE inside the `arm_record`
message itself. It worked for that one scenario, but the underlying
architectural problem remained: **disk persistence was still in the
critical path** for every OTHER way `armed`/`muted` could matter —
re-validating bindings against a fresh disk read inside `arm_record`,
and (not fixed at all before this pass) a mute toggle *during* an
active recording pass, which had no synchronization against the live
recording loop whatsoever.

### The mental model this applies

A real multitrack DAW does not treat record-arm/mute as a value that
must round-trip through a database/file before the engine's own
record-decision logic can see it. It's a toggle in the live session's
**in-memory** state, updated synchronously the instant the user flips
it — zero async gap between "user clicks the arm switch" and "the
engine's record-start logic sees the new value." The global transport
reads CURRENT arm flags from that same in-memory state atomically when
record starts, never by re-fetching persisted state that might lag
behind a pending write.

### What changed

The server's `transport` object (already the single authoritative
transport/position state) is now **also** the single authoritative
holder of per-track armed/muted state for recording purposes:

- **`transport.trackFlags`** (`server/index.js`): `Map<trackId, {armed,
  muted}>`. This is the ONE place the engine consults for these two
  fields. It is updated **synchronously, with zero disk round-trip**,
  by a new WebSocket message:
  ```
  { type: 'set_track_flags', trackId, armed?: bool, muted?: bool }
  ```
  Because `ws` message handling is sequential per the Node event loop
  and `transport.trackFlags` is one shared `Map` object (not
  per-connection state), there is no possible window in which
  `arm_record`/`play`/`handleIncomingMidiCc`/the serial ticker can
  observe a value older than the user's actual last click — the disk
  read step that used to sit between "user toggles checkbox" and
  "server decides what's armed" has been removed from this path
  entirely, not just raced-around for one call site.
- **Frontend** (`frontend/js/timeline.js`'s Rec/Mute checkbox handlers):
  sends `set_track_flags` over the WS connection FIRST, synchronously,
  not gated on anything — then (unchanged) also calls
  `Api.patchMotionTrack()` for durable disk persistence, so a page
  reload still reflects the right state. The HTTP PATCH is no longer on
  the critical path for anything the recording engine does; it exists
  purely so the JSON file on disk matches what's live, for next load.
  Every OTHER motion-track field (name, color, min/max, binding, etc.)
  is untouched — still PATCH-only — since those fields' *timing*
  relative to record start/stop was never the problem; only `armed`
  and `muted` are time-sensitive in this way.
- **`arm_record`** builds `transport.activeRecorders` by reading
  `transport.trackFlags` (in-memory, always current) for the arm
  decision, joined with the track's binding/min/max sourced from the
  loaded doc (those fields change rarely — nobody re-binds a MIDI
  control mid-click the way they toggle Rec — so reading them from disk
  is fine and not part of this redesign's scope). The previous pass's
  `trackIds` snapshot field is **kept, not removed**, but demoted to an
  optional defense-in-depth fallback: if a track has no live
  `trackFlags` entry at all (e.g. a raw test harness that never sent
  `select_project`/`set_track_flags`), `trackIds` membership is still
  honored for that id. For the actual frontend, `trackFlags` is already
  the complete, current picture and `trackIds` is redundant-but-harmless.
- **Capture-time gating** (`handleIncomingMidiCc`): unchanged in
  mechanism — still gates on `transport.activeRecorders` — but that map
  is now correctly built per the above, AND a NEW live check reads
  `transport.trackFlags.get(rec.trackId).muted` on every single
  incoming CC, so muting a track mid-recording-pass stops capture from
  that exact message onward, with no stop/restart of the pass required.
  Un-muting resumes capture symmetrically — this is a live gate, not a
  one-way latch.
- **Live hardware output** (`startSerialTicker`'s 20Hz tick): same
  live-gate treatment — on every tick, the ticker builds its
  move-command input from the project's tracks with `muted` overridden
  from `transport.trackFlags` wherever a live entry exists, so a
  mid-playback/mid-recording mute toggle silences that track's servo
  output on the very next tick (≤50ms), not after a restart.
- **Initial seeding**: on `select_project`, `transport.trackFlags` is
  seeded from the loaded doc's `armed`/`muted` fields — but ONLY for
  track ids that don't already have a live entry. Disk is the source
  of truth for state nothing has made "live" yet; once a track's flags
  are live (any `set_track_flags` has touched them), they are never
  silently overwritten by a later disk re-read, e.g. a second browser
  tab re-selecting the same project, or this same tab reloading, cannot
  stomp on in-flight live state.
- **Punch-region re-evaluation**: audited, not re-derived — `t`,
  `punchActive`, and `withinPunch` in `handleIncomingMidiCc`
  (`server/index.js`, inside the function body, computed from
  `transport.position`/`transport.playStartedAtMs`/`transport.punchIn`/
  `transport.punchOut`) are local `const`s recomputed from scratch on
  **every single call** to `handleIncomingMidiCc` — i.e. per incoming
  CC message — never cached across calls or captured once at
  pass-start. This was already correct before this pass; confirmed by
  direct code inspection (no caching found) AND by the dedicated
  sample-exact punch-boundary test in the Verification section below.
- **Multi-tab consistency**: `transport.trackFlags` is one object
  shared by the whole server process, not scoped to a WS connection —
  so `set_track_flags` from ANY connected client updates state that
  EVERY connected client's subsequent `arm_record` (or anything else)
  sees. The server also broadcasts a `{type:'track_flags', trackId,
  armed, muted}` message on every change so other connected browser
  tabs mirror the new Rec/Mute checkbox state into their own local
  `project.motionTracks` without a reload (`frontend/js/app.js`'s
  `Ws.on('track_flags', ...)`).

### Verified (see test/arm_mute_architecture.test.js — run standalone against a throwaway port, never the production instance)

Run with: `PORT=7899 node test/arm_mute_architecture.test.js` (drives the
server over real WebSocket connections, substitutes a fake serial port
object so generated move-commands can be inspected without hardware).
All 8 of the following passed:

1. **H1 regen, raised bar**: `set_track_flags(armed:true)` immediately
   (zero delay, no `await` gap) followed by `arm_record`, run **20
   times** in a tight loop (previous pass's fix was only tested 5
   times) — armed correctly on every single iteration.
2. **H3 regen**: two back-to-back full recording passes on the same
   track — the second pass's saved points contain NONE of the first
   pass's sample values (no bleed across passes).
3. **Punch-window exact scoping**: within ONE uninterrupted recording
   pass, CC sent before `punchIn` is rejected, CC sent inside
   `[punchIn, punchOut)` is accepted, CC sent at/after `punchOut` is
   rejected — exact to the sample, not just "approximately right
   because the window aligned with pass boundaries."
4. **Unarmed tracks get zero writes**: with one track armed and another
   explicitly unarmed (even though BOTH ids are present in the
   defense-in-depth `trackIds` list), the unarmed track receives
   `curve.points.length === 0` after a pass that fed it CC data.
5. **Mid-pass mute → immediate serial-tick silence**: a track actively
   driving hardware output via its live recorded value stops receiving
   ANY move command on the node it targets within one tick after
   `set_track_flags(muted:true)` — no stop/restart of the pass.
6. **Mid-pass mute → immediate capture gate, not a latch**: a CC value
   sent while muted is rejected; a CC value sent after un-muting (same
   pass, no restart) is captured — proving mute is a live per-sample
   gate, not a one-way "excluded for the rest of this pass" latch.
7. **Two concurrent WS connections, shared state**: `set_track_flags`
   from connection 1 is observed via broadcast by connection 2 promptly,
   and `arm_record` sent from connection 2 correctly arms based on the
   flag connection 1 set — proving the state is shared across
   connections, not per-connection.
8. **Realistic end-to-end workflow**: 3 tracks armed via
   `set_track_flags` with human-click-ish delays (90–150ms) between
   each, `arm_record`, `play`, ~1.5s of synthetic CC streamed across all
   3 controllers at ~125/sec (above the 30/sec cap, exercising the
   throttle), `stop` — all 3 tracks captured a meaningful point count.

Also re-ran the full pre-existing `test/protocol.test.js` suite (16
assertions, all pass, unaffected by this change) and manually verified
via direct `project-store` calls that mouse-point editing persistence,
snapshot/revert, and CSV export are all unaffected (none of those paths
touch `transport.trackFlags` or go through the WS handler at all).
`playback-service.js` is architecturally isolated from `transport`
entirely (per its own header comment) and was not touched.

## Directory layout

```
web-daw/
  server/              backend (Express + ws + serialport)
    index.js             REST API + WebSocket + transport engine
    protocol.js          pure serial-protocol encode/decode (no I/O)
    serial-link.js       real serialport wrapper using protocol.js
    curve.js             point-curve evaluation + MIDI-sample resampling +
                         punch-splice merge + shared move-command computation
    playback-service.js  headless loop-playback (installation runtime)
    project-store.js     JSON project persistence + snapshot/revert + CSV export
  frontend/            static frontend, no build step
    index.html
    css/style.css
    js/api.js            REST client
    js/ws.js             WebSocket client
    js/audio-engine.js   Web Audio multi-track playback engine
    js/waveform.js       client-side peak-envelope waveform rendering
    js/midi.js           Web MIDI API wrapper (THE MIDI input path)
    js/timeline.js       canvas multitrack timeline + point editor
    js/mixer.js          bottom mixer fader panel
    js/app.js            glue: transport, project load/save, wiring
  projects/
    data/<uuid>.json     one file per project
    audio/<uuid>/...     per-project copied audio files
  certs/                 self-signed HTTPS cert for Web MIDI secure context
  test/
    protocol.test.js     protocol encode/decode unit tests (no I/O)
    midi-detect.js       honest MIDI-architecture + amidi report
  package.json
```

## Live-preview clearing fix, keyboard shortcuts, and point multi-selection (latest pass)

### Bug fixed: stale points lingered on-screen during a recording pass

**Symptom**: recording worked correctly (confirmed in prior passes — the
saved/finalized data was always right), but the OLD curve for a track
stayed visible, overlapping/interleaved with the growing live-preview
points, until Stop/Pause finished the pass and reloaded the real result.

**Root cause**: `frontend/js/app.js`'s `Ws.on('recording_sample', ...)`
handler pushed each newly-captured `live_`-prefixed point into
`track.curve.points` but never removed the track's PRE-EXISTING points
first — a pure frontend rendering bug, the actual saved data was never
affected.

**Fix**: a new `clearedForPass` map (keyed by track id, reset on every
new arm/disarm and whenever the real finalized result is pulled) tracks
whether a track's one-time "clear what this pass is about to replace"
step has run yet for the CURRENT pass. The first `recording_sample` for
a track in a pass triggers it:
- **Normal (non-punch) record**: clears ALL of the track's existing
  points — matches what finalize does anyway, so the live view shows
  exactly what finalize will ultimately produce.
- **Punch-mode record** (`transportState.punchIn`/`punchOut` both set,
  the same state already tracked from the `'armed'` WS message): only
  points with `t` inside `[punchIn, punchOut)` are cleared; everything
  outside the window is left completely untouched, matching the
  punch-splice merge finalize performs server-side.
- Clearing happens exactly ONCE per track per pass, not on every sample.
- Tracks NOT currently being recorded are never touched by this logic —
  verified unarmed tracks keep their full curve/playback unaffected.

**Verified** via raw-CDP-driven headless Chrome against a real, running
instance (not a reimplementation): armed a track with pre-existing
points, streamed live MIDI samples over a real WebSocket connection, and
inspected the actual `track.curve.points` app.js mutates (via a
zero-production-code-change hook on `Timeline.drawMotionCurve`). Confirmed:
old points gone after the first live sample (non-punch), only in-window
points cleared with before/after-window points surviving untouched
(punch mode), and an unarmed track's points completely unaffected during
another track's pass.

> **SUPERSEDED by "Tape-style progressive erasure" below.** The
> "clear everything this pass will replace, all at once, on the first
> live sample" approach described just above was a reasonable first
> attempt at the live-preview-staleness bug, but Mauricio's follow-up
> clarified the actual requirement: a real tape recorder's erase head
> only erases/replaces whatever it is CURRENTLY passing over, not the
> whole upcoming window at once. See the next section for the corrected
> model, which replaces every mechanism described above (`clearedForPass`
> no longer exists in the code).

## Tape-style progressive erasure (supersedes the pass above)

### The refinement request

The previous pass's fix cleared the ENTIRE relevant window (the whole
curve for a normal full-pass record, or the whole `[punchIn, punchOut)`
window for punch mode) the INSTANT the first live sample arrived — so
old automation data for time positions the playhead hadn't even reached
yet disappeared immediately. Mauricio's correction: "only previously
recorded samples AT THE PLAYHEAD TIME should be replaced or deleted AS
THE HEAD MOVES" — i.e. true tape-style punch erasure. At any moment
during an active pass, old data must remain fully intact and visible for
any time position AHEAD of (not yet reached by) the playhead, and gets
erased/replaced only at the exact moment the playhead passes that
position. This needed fixing on BOTH ends: the live preview (frontend)
AND the final persisted result (`finalizeRecorders()`, server-side) —
and the two must agree on exactly how far a pass actually got, including
when the pass was stopped EARLY (before reaching the nominal window end).

### Live preview (`frontend/js/app.js`)

The old `clearedForPass`/one-shot-full-clear mechanism is gone entirely,
replaced by two new pieces of per-track-per-pass state plus a function
that recomputes the merged display from them on every playhead update:

- **`recordingPass`** (`trackId -> {snapshot, windowStart, windowEnd}`):
  seeded lazily on a track's FIRST live sample this pass. `snapshot` is a
  frozen deep-copy of `curve.points` as they stood the INSTANT the pass
  began — this is the "old tape" that must stay untouched ahead of the
  erase head. `windowStart`/`windowEnd` are `punchIn`/`punchOut` for
  punch mode, or `(pass-start-position, +Infinity)` for an open-ended
  full pass (the erase head just keeps advancing with the playhead until
  Stop/Pause — there's no nominal window end to compare against).
- **`capturedSamples`** (`trackId -> [{t,v}, ...]`): the raw new samples
  captured so far this pass, appended by `Ws.on('recording_sample')`,
  kept SEPARATE from `curve.points` so the merge can always be recomputed
  cleanly rather than mutating points in place.
- **`applyProgressiveErasure(playheadPos)`**: the single function
  implementing the tape model. For each track currently mid-pass:
  `erasedUpTo = clamp(playheadPos, windowStart, windowEnd)`; the merged
  curve is `[snapshot points with t < windowStart] + [captured samples
  with t <= erasedUpTo, as new points] + [snapshot points with t >
  erasedUpTo]`. Everything before the window: untouched original.
  Everything from the window start up to wherever the erase head
  currently is: new captured data. Everything beyond the erase head
  (not yet reached): STILL the original snapshot, unchanged.

**Critically, this is driven by the PLAYHEAD, not by sample arrival.**
`startRaf()`'s `tick()` — the same raf loop that already runs every
animation frame during playback/recording to update the playhead
position — now also calls `applyProgressiveErasure(pos)` on every frame
while `recording`. This matters because MIDI CC messages can arrive in
sparse bursts (a held fader sends nothing while not moving), but the
playhead moves continuously — erasure must track time, not events. The
`recording_sample` handler also calls it once immediately on each new
sample for extra responsiveness, but the raf-driven call is what
actually keeps the erase boundary advancing smoothly between samples.

`recordingPass`/`capturedSamples` reset to `{}` on: a new `'armed'`
pass (fresh snapshot per track next pass), `loadProject`, and pulling
the server's real finalized result (`reloadCurvesIfRecorded*`).

### Finalized/persisted result (`finalizeRecorders()`, `server/index.js`
### + `splicePoints()`, `server/curve.js`)

`splicePoints(existingPoints, newPoints, punchIn, actualEnd)` —
previously `splicePoints(existing, newPoints, punchIn, punchOut)` — now
takes an `actualEnd` boundary instead of always using the nominal
`punchOut`. `actualEnd` is computed in `finalizeRecorders()` per-track as:

- **Punch mode**: `actualEnd = clamp(lastCapturedSampleT, windowStart, punchOut)`
  — the last sample this specific pass actually captured for this track,
  clamped to stay within `[windowStart, punchOut]`. If the pass ran all
  the way to `punchOut`, `actualEnd === punchOut` and the result is
  IDENTICAL to the old unconditional full-window replace — no regression
  for the common case. If the pass stopped EARLY (partway through the
  punch window), `actualEnd` is wherever capture actually reached, and
  everything from there to `punchOut` (and beyond) is preserved exactly
  as it stood before the pass — the tape head never passed over it.
- **Non-punch (open-ended full pass)**: `actualEnd = lastCapturedSampleT`
  directly — there's no nominal window end to compare against; the pass
  naturally ends wherever it was stopped, and anything past that point
  (e.g. a track whose curve already extended further) is preserved
  rather than unconditionally wiped, which is the actual behavior change
  from the previous pass's full-curve replace for non-punch recording.
- `rec.windowStart` (already tracked per-recorder since the gap-fill
  feature, set in the `'play'` WS handler for every active recorder,
  punch or not) is the left boundary either way.
- **Zero samples captured** (`rec.samples.length === 0`, e.g. an armed
  track whose control was never touched this pass): `finalizeRecorders()`
  already `continue`s before reaching any of this logic — unchanged,
  "preserve everything" behavior, matching the live-preview side (a
  track with no `recordingPass` entry never gets touched either, since
  that entry is only seeded on a track's first live sample).

### Consistency between live preview and finalize

Both sides key off the SAME two facts: where this pass's window started
(`windowStart`/`punchIn`), and where capture ACTUALLY reached (the last
accepted sample's timestamp, tracked identically server-side via
`rec.samples`' last entry, and client-side via the live playhead chasing
the same samples in near-real-time). At the moment recording stops, the
live preview's erase boundary and finalize's `actualEnd` converge on the
same value — Stop/Pause always happens at-or-after the last sample was
captured, so the live view never shows more erased than finalize will
actually persist.

### Verified

**Server-side** (`test/progressive_erasure.test.js`, run via
`PORT=7897 node test/progressive_erasure.test.js` — 4/4 passing):
1. **Early-stop proof** (the case that actually distinguishes this from
   the previous pass): pre-seeded a track's curve `t=0..10` with a
   distinctive `v=t*10` pattern, punch window `[2,9)`, fed live samples
   only up to `t≈6`, then stopped. Confirmed: `t<2` unchanged original,
   `2<=t<=6` replaced with new captured points (verified by checking the
   point `id`s are NOT the original `orig_*` ids, not just by value,
   since the gap-fill sample at `windowStart` legitimately seeds from
   the original curve's own value there), and `t>6` through `t=10`
   (including the nominal `punchOut=9` itself) PRESERVED as the original
   values — proving early stop does NOT blank the rest of the nominal
   window.
2. **Full-pass-to-punchOut regression guard**: a pass that runs all the
   way to `punchOut` still replaces the ENTIRE `[punchIn, punchOut)`
   window, matching the pre-refinement behavior exactly — no regression
   for the common case.
3. **Zero-samples edge case**: an armed track whose control is never
   touched during a pass has its curve completely unchanged (point
   count and every value/id identical before/after).
4. **Non-punch open-ended early stop**: an ordinary (no punch segment)
   pass stopped early also preserves old data past the stop point —
   proving the fix isn't punch-mode-specific.

**Live-preview side** (raw-CDP-driven headless Chrome against a real
running instance — not a reimplementation, same methodology as prior
passes): loaded a project with a pre-seeded `t=0..10` curve, armed the
track via its real Rec checkbox, set punch `[2,9)` via the real numeric
inputs, clicked the real Record/Play buttons, then advanced the
(headless-Chrome-has-no-real-audio-device, so monkeypatched at the ONE
`AudioEngine.currentPosition()` call startRaf() reads — no app.js
recording/erasure logic touched) simulated playhead from `2` to `5`
while feeding live `midi_cc` WS messages the real Web MIDI listener path
would otherwise supply, then read `project.motionTracks[].curve.points`
straight out of app.js's own closure via a narrow, explicitly-named
debug accessor (`window.__debugGetState`, see its comment in app.js —
read-only, never written to by production code, same pattern as the
pre-existing `window.__replaceAudioTrackId` precedent). Confirmed: `t=0,1`
(before the window) still the original points; `t=2..4.5` (erased up to
the simulated playhead at `5`) are new `live_`-prefixed points; `t=6`
through `t=10` (ahead of the playhead, still inside the nominal `[2,9)`
window) are STILL the untouched original `orig_*` points — the exact
tape-model proof the refinement request asked for.

### Keyboard shortcuts (new — this app previously had zero keyboard handling)

All shortcuts are suppressed while focus is in any text/number input,
`<select>`, or contenteditable element (`isEditableFocus()` in
`app.js`), so normal typing (a track name, a punch-in time, etc.) is
never hijacked. A **⌨ Shortcuts** button next to the transport bar (and
the `?` key) opens a small reference popover listing all of these.

| Key | Action | Why this key |
|---|---|---|
| `Space` | Play / Stop toggle | Explicit ask; the universal DAW/media-player convention. `preventDefault()` suppresses the native space-activates-focused-button/page-scroll behavior so it never double-fires. |
| `Enter` | Stop and return to start | Pro Tools convention for "stop + rewind to 0" as a single gesture. |
| `R` | Toggle Record-arm | Plain letter, browser-safe (no reserved combo), common single-letter mnemonic. Deliberately NOT combined with Space so a stray Space during a take can't also re-arm/disarm. |
| `Home` / `End` | Go to start / Go to end | Unambiguous OS-wide convention, matches the existing ⏮/⏭ buttons. |
| `+` / `=` and `-` / `_` | Zoom in / out (horizontal) | Avoids `Ctrl+scroll`, which is reserved for native browser page zoom and would conflict. |
| `\` | Zoom to fit | Matches the existing ⛶ "Fit all" button; memorable, non-conflicting. |
| `Shift`+`Z` | Zoom to fit selected point(s) | Matches the 🔍 "Zoom selected" button. Plain `Z`/`z` left unbound so it doesn't collide with future features. |
| `I` / `O` | Mark punch-in / punch-out at the current playhead | Premiere/Avid-style in/out marking — faster than the numeric fields during a live take. Free keys in this app, no collision. |
| `Delete` / `Backspace` | Delete every currently-selected automation point | Standard delete convention. |
| `Ctrl`/`Cmd`+`A` | Select all automation points (every motion track) | Checked BEFORE the general modifier-bailout specifically so it can coexist with the native "select all text" meaning inside a focused input — `isEditableFocus()` still gates it, so Ctrl+A in a track-name field keeps doing the native thing. |
| `Escape` | Clear point selection AND close the point-editor popover if open | One consistent "back out" key — matches the existing `peClose` button. |
| `?` | Toggle the keyboard-shortcuts reference popover | Discoverability. |

All other modifier combos (`Ctrl`/`Cmd`/`Alt` + anything else) are left
alone on purpose, so browser-reserved shortcuts (`Ctrl+W`, `Ctrl+T`,
`F5`, `F11`, OS zoom, etc.) are never intercepted.

**Verified**: Space toggles play/stop and is confirmed suppressed while
a text input has focus (typed a literal space character into a track
name field, transport state unchanged); Home/End move the playhead;
`?` opens/closes the reference popover; Ctrl+A selects all points
outside any input and is confirmed to NOT fire (leaves native text
selection alone) while a text input is focused.

### Point multi-selection + delete (across one or many tracks)

Extends the existing click/drag point-editing in `timeline.js`:

- **Click an existing point** (no drag): **selects** it — replaces any
  prior selection unless `Shift`/`Ctrl`/`Cmd` is held, in which case it's
  added to/removed from the current selection. Chosen over the old
  "click opens the editor" behavior because selection is now the more
  common first action (it composes with Delete, more shift-clicks, or a
  marquee-drag across tracks).
- **Double-click an existing point**: opens the point-editor popover
  (numeric time/value/interp + delete) — same popover as before, now a
  deliberate "more detail" gesture instead of the default single-click.
- **Click+drag an existing point**: repositions it (unchanged), and also
  selects it as a side effect.
- **Click empty lane space** (no drag): adds a new point (unchanged).
- **Click+drag empty lane space**: marquee-selects every point — across
  EVERY motion track whose lane the dragged rectangle overlaps, not just
  the one it started in — that the rectangle encloses. Replaces the
  current selection unless `Shift`/`Ctrl`/`Cmd` is held.
- Selected points get a highlighted ring + white fill so they're obvious
  at a glance across however many tracks are selected.
- **Select all** (`Ctrl`/`Cmd`+`A` or the toolbar button): selects every
  point in every motion track in the project (global scope, not just one
  track).
- **Clear selection** (`Escape` or the toolbar button): deselects
  everything.
- **Delete selected** (`Delete`/`Backspace` or the toolbar button,
  disabled when nothing is selected): removes every selected point,
  across however many tracks it spans, persisting each removal via the
  existing `Api.deletePoint` per-point DELETE call. Points belonging to
  a track that is CURRENTLY mid-recording-pass are safely skipped (left
  selected, untouched) rather than deleted — editing a track's curve out
  from under an in-progress live capture would create split-brain state
  between the live-preview points and a mid-pass delete; the user is
  told how many points were blocked and why.
- Selection is transient UI state (not persisted to the project JSON),
  same treatment as zoom level and punch range — resets on project
  switch/reload.

**Verified** via the same real-browser CDP harness: clicked a point on
track A (selected), shift-clicked a point on track B (added, confirmed
selection now spans 2 different track ids), pressed `Delete` (confirmed
both removed from the LIVE project state AND persisted to disk via a
fresh `GET /api/projects/:id`); Select All / Clear Selection toggled via
both the toolbar buttons and `Ctrl+A`/`Escape`; confirmed `Ctrl+A` inside
a focused track-name input does NOT trigger select-all-points;
`Timeline.deleteSelected(['track0'])` with track0 passed as actively
recording correctly reported `blockedCount:1, deletedCount:0` instead of
deleting. Basic mouse editing (click-add, drag-move, double-click-edit,
Escape-closes-editor) re-verified with no regression.

### Additional UX improvements

**Implemented** (low-risk, clearly beneficial):
1. The keyboard shortcuts reference popover itself (discoverability for
   everything above).
2. Point multi-selection + bulk delete (the feature above) — previously
   every point had to be deleted one at a time via the editor popover,
   which was painful when cleaning up a bad take across several tracks.
3. Visual selection highlighting on the curve canvas, so it's always
   clear what's currently selected before hitting Delete.

**Proposed, not implemented** (bigger changes Mauricio should weigh in
on, described here for a future pass):
1. **Undo/redo for point edits.** Currently every add/move/delete is
   immediately persisted with no way to step back other than the
   project-level "Revert to snapshot" (which discards EVERYTHING since
   the last named snapshot, not just the last edit). A small undo stack
   scoped to point edits (add/move/delete/multi-delete) would be a
   meaningfully bigger change (needs to track inverse operations and
   replay them against the server) — worth doing if point-editing
   mistakes are a recurring pain point, but out of scope to just do
   silently.
2. **A "jump to next/previous point" shortcut per selected track**,
   useful for navigating a dense automation curve without zooming in —
   would need a sensible key (e.g. `[`/`]`, currently unused) and a
   definition of "current track" (there's no single-track-focus concept
   today, only per-track canvases) — flagged as a design decision, not
   implemented.
3. **Nudge selected point(s) with arrow keys** (fine-grained
   time/value adjustment without a mouse) — natural pairing with the new
   selection model, but needs a decision on step size and whether
   Shift/Alt modify it (fine vs. coarse nudge), so left as a proposal
   rather than guessed at.

## iPad / touch support (mixer faders as virtual MIDI input + timeline touch parity)

Mauricio wants to run the whole authoring GUI from an iPad over Tailscale
with no mouse and no physical MIDI controller plugged into the iPad. This
pass adds full touch support in two parts, plus a general touch-
friendliness sweep. See `frontend/js/mixer.js` and `frontend/js/timeline.js`
for the implementation — this section is the design writeup.

### 1. Mixer faders as a virtual MIDI controller (touch AND mouse)

Previously `.fader-fill`/`.fader-track` in `mixer.js` was a **pure
read-only meter** — height was only ever *set* by `Mixer.setValue()`
driven by incoming WS messages, with zero mouse/touch interaction on
any device. This was built from scratch, not extended.

**The key architectural seam, reused verbatim:** `server/index.js`'s
`handleIncomingMidiCc()` has zero knowledge of where a `midi_cc`
message originated — browser Web MIDI (`midi.js`'s `WebMidi.onCc` ->
`app.js`'s `enableWebMidi()` -> `Ws.send({type:'midi_cc',...})`) or
anything else. It just matches `device`+`channel`+`controller` against
whatever `track.midiBinding` happens to be set, and from there:
recording capture, the 20Hz serial-tick live-hardware-drive override
(`rec.liveValue`), and MIDI-learn's `lastKnownMidiValue` gap-fill
tracking all treat the message identically. So dragging a mixer fader
by touch or mouse now sends that EXACT same `{type:'midi_cc', device,
channel, controller, value}` shape over the SAME websocket connection
(`Mixer.init({sendMidiCc: (msg) => Ws.send({type:'midi_cc', ...msg})})`,
wired in `app.js`'s `wireUi()`) — the server cannot tell a touch-drag
apart from a real hardware fader, by design.

**Drag mechanics:** `attachFaderDrag()` in `mixer.js` wires BOTH
`mousedown/mousemove/mouseup` (window-level, so the drag tracks outside
the element bounds, matching the existing timeline drag pattern) AND
`touchstart/touchmove/touchend/touchcancel` (with `preventDefault()` +
`{passive:false}`, belt-and-suspenders with `.fader-track { touch-action:
none }` in `style.css`) on the SAME element, sharing one `moveTo()`
function. Vertical position within the fader track is converted to a
0-1 fraction the same way `valueToY`/`yToValue` already do in
`timeline.js` (inverted for input instead of rendering), then to a
0-127 raw MIDI value for the outgoing message and to the track's real
`min`/`max` range for immediate local visual feedback (`Mixer.setValue`)
— the fill tracks the finger/mouse continuously, not in discrete steps,
without waiting for the server's `midi_cc` broadcast echo round-trip.

**Bound vs. unbound tracks — decision: auto-bind a synthetic/virtual
binding (option b), not block.** A track that already has a real
`track.midiBinding` (learned from actual hardware) drives that EXACT
device/channel/controller when its fader is dragged — the server treats
it as if that real control moved. A track with NO binding yet gets a
synthetic binding auto-assigned on the FIRST drag:
```
{ device: 'virtual-fader', channel: 0, controller: <motion-track index> }
```
persisted via the same `onChange('motion', ...)` PATCH path the rest of
the app uses (so it survives reload and shows in the track head's
binding-text line exactly like a learned binding). This was chosen over
blocking fader-drag on unbound tracks because Mauricio's stated use case
is an iPad session with **no physical MIDI controller at all** —
requiring a Learn-mode pass (which itself needs a real controller to
move) before ANY fader works would make the touch-only workflow
non-functional from the first session. `controller` is the track's
position among `project.motionTracks` at bind time (0-7, since a project
caps at 8 motion tracks) — a stable, collision-free per-slot scheme since
there's no real hardware CC number to reuse for a virtual control.

**Verification (dual-mode proof — see `test/virtual_fader.test.js`):**
simulates a fader-drag by sending the exact `midi_cc` shape the frontend
would, against a live server instance (no browser needed — the server
has no way to distinguish origin, so this is the complete proof):
- **BOUND track, not recording:** confirms the live meter broadcast
  fires and `lastKnownMidiValue` picks up the dragged value (verified by
  then arming a pass and checking `gapFillValue` reflects it).
- **BOUND track, actively recording:** drags 3 distinct values spaced
  >33ms apart (the existing 30/sec capture cap) and confirms all 3 land
  as real points in the finalized, persisted curve with the correctly
  scaled values.
- **UNBOUND track:** confirms the auto-virtual-bind scheme assigns
  `{device:'virtual-fader', channel:0, controller:<index>}`, that the
  now-synthetically-bound track arms and records correctly, and that it
  drives the 20Hz serial ticker's move commands for its hardware target.

All three pass (`node test/virtual_fader.test.js`). Additionally
verified live in a real (headless) Chrome instance via CDP against a
test-port server: a simulated fader-drag on Mauricio's real `test01`
project's already-bound Fader 1 correctly reused its exact existing
`MIDI Mix MIDI 1` binding, and a drag on an unbound track correctly
auto-assigned + persisted the synthetic binding and immediately
switched the fader's `.unbound` CSS class off.

### 2. Timeline touch parity (tap / double-tap / drag / marquee)

Every mouse-only gesture `timeline.js`'s `attachMotionMouseHandlers()`
and `init()` implemented across prior passes (click-to-add, click-to-
select with Shift/Ctrl multi-select, click+drag-to-move, double-click-
to-edit, drag-on-empty-space-to-marquee-select) now has an exact touch
equivalent, reusing the SAME underlying state objects and the SAME
resulting calls (`onChange`, `selectOnly`/`toggleSelect`,
`openPointEditor`, `performMarqueeSelect`) the mouse path already uses
— touch and mouse can never diverge in end result for the same gesture:

| Mouse gesture | Touch equivalent |
|---|---|
| Click empty lane space | Tap empty lane space → add point |
| Click an existing point | Tap an existing point → select (replace, or ADD-to-selection if touch multi-select is ON) |
| Double-click a point | Double-tap a point (two taps within 350ms) → opens point editor |
| Click+drag a point | Touch-and-drag a point → moves it, also selects it |
| Click+drag empty space | Touch-and-drag empty space → marquee-select (rectangle) |
| Shift/Ctrl+click (add to selection) | Touch multi-select toggle button, see below |
| Drag on the ruler (punch range) | Touch-drag on the ruler → punch range |

**Touch multi-select toggle (`#btnTouchMultiSelect`, timeline toolbar):**
iPads have no Shift/Ctrl key to hold while tapping a second point to ADD
it to the current selection, so this on-screen toggle is the touch
equivalent — while active, a plain tap-to-select on the timeline ADDS to
the selection (`toggleSelect`) instead of replacing it (`selectOnly`),
matching held-Shift/Ctrl semantics exactly. `Timeline.isTouchMultiSelect()`/
`setTouchMultiSelect()` expose the state; it has zero effect on mouse
interactions, which keep using the real `e.shiftKey`/`e.ctrlKey`/
`e.metaKey` modifiers unchanged.

**A real bug found and fixed during verification:** double-tap detection
state (`lastTapTime`/`lastTapPoint`) was initially kept inside
`attachMotionMouseHandlers()`'s per-canvas closure. But a plain tap-
select calls `selectOnly()`, which calls `render()` — which **tears down
and rebuilds every track's canvas from scratch**, re-running
`attachMotionMouseHandlers()` with a fresh closure. So the first tap of
a double-tap sequence would select the point, trigger that re-render,
and silently wipe its own "I just tapped this point" memory before the
second tap could ever see it — double-tap-to-edit could never fire.
Fixed by lifting this state to the TIMELINE MODULE level (survives
`render()` rebuilds), keyed by `(trackId, pointId, timestamp)`. Caught
via real `Input.dispatchTouchEvent` CDP simulation against a live test
server (not inferred from reading the code) — see verification below.

**Existing on-screen multi-select toolbar buttons** (`Select all points`,
`Clear selection`, `Delete selected`) were added 2 passes ago alongside
the keyboard shortcuts and are already touch-tappable (plain `<button>`
elements) — no code change needed there, just the touch-target-sizing
pass below.

**`e.preventDefault()` + `touch-action: none` (iOS Safari page-scroll
suppression):** every `.track-lane canvas` and `#rulerCanvas` gets
`touch-action: none` in `style.css`, and every touch listener calls
`e.preventDefault()` with `{passive:false}` — together these stop iOS
Safari's native page-pan/scroll gesture from competing with a
touch-drag started on the canvas (a very common and otherwise easy-to-
miss touch bug: without this, dragging a point also scrolls the page
underneath your finger). The mixer `.fader-track` gets the same
treatment for the same reason.

**Double-tap-to-edit vs. iOS's native double-tap-to-zoom:** `html, body`
get `touch-action: manipulation` globally in `style.css`, which disables
the browser's default double-tap-zoom gesture everywhere in the app
(ordinary single-finger pan/scroll still works) — without this, iOS
Safari's native double-tap-zoom would fire on the SAME gesture our
double-tap-to-edit-point feature listens for, and the two would fight.

**Verification:** real `Input.dispatchTouchEvent` sequences dispatched
via Chrome DevTools Protocol against a throwaway test project on a
test-port instance (touch emulation + mobile device-metrics override
enabled first, or the real touch listeners don't fire at all and only
the mouse-emulation path would be exercised, silently hiding this exact
class of bug) confirmed: tap-to-add produces a real point in
`project.motionTracks[0].curve.points`; tap-and-drag moves it (`t`/`v`
both change correctly); a second tap on it selects it
(`Timeline.getSelectedPoints()` reflects it); a THIRD tap within 350ms
of the second opens the point editor (`#pointEditor.style.display ===
'flex'`); a touch-drag from empty space enclosing 2 separately-added
points marquee-selects exactly those 2; the multi-select toggle button
flips `Timeline.isTouchMultiSelect()`. Full regression suite
(`test/arm_mute_architecture.test.js`, `test/progressive_erasure.test.js`,
`test/virtual_fader.test.js`) re-run clean after these changes — nothing
server-side was touched by this pass, and no mouse-path behavior
changed.

### 3. General touch-friendliness pass

- **Touch-target sizing:** a `@media (pointer: coarse)` block in
  `style.css` enlarges buttons, checkboxes, selects, the collapse
  chevron, and the mixer fader width toward Apple's ~44×44px HIG
  minimum, scoped to coarse-pointer devices only (iPad/phone) so the
  existing compact desktop-mouse layout is untouched.
- **iOS Safari double-tap-zoom suppression:** see above
  (`touch-action: manipulation` on `html, body`).
- **Flagged as UNVERIFIABLE without a real iPad:** this environment has
  no physical iOS device, so everything above was verified via headless
  Chrome + CDP's touch-emulation/`Input.dispatchTouchEvent` path, which
  is Chromium's touch model, not WebKit's. Specific known iOS Safari
  quirks that could NOT be exercised here and should be spot-checked on
  a real iPad before relying on this for a performance:
  - iOS Safari's exact double-tap-zoom suppression behavior with
    `touch-action: manipulation` can differ subtly from Chromium's
    (Safari has historically needed `-webkit-` considerations for some
    touch-action edge cases in older iOS versions; recent iOS/Safari
    versions should honor the standard property correctly).
  - Momentum/elastic overscroll on `#timelineScroll`'s native scrolling
    (unrelated to the canvas drag gestures, which use `touch-action:
    none`) was not tested on real WebKit scrolling physics.
  - Multi-touch (two simultaneous fingers, e.g. one finger dragging a
    fader while another scrolls the timeline) was not exercised — the
    code assumes single-touch gestures throughout (`e.touches[0]`),
    matching the existing single-mouse-pointer assumption everywhere
    else in the app; a second simultaneous touch point is simply
    ignored, not handled as a separate gesture.

### 4. Native browser gesture suppression (pull-to-refresh, edge-swipe-back)

Follow-up request: several native OS/browser gestures can interfere
with the custom touch interactions above, specifically on iPad Safari.
Addressed with varying degrees of completeness — being honest about
which are fully fixable from web content and which are not:

**Pull-to-refresh and overscroll bounce — FULLY fixable, done via CSS:**
`overscroll-behavior` is the standard, reliable fix. Applied at three
levels:
- `html, body { overscroll-behavior: none; }` — page-level
  belt-and-suspenders; stops a vertical drag that somehow escapes an
  element's own `touch-action:none` from reaching the OS's
  pull-to-refresh/bounce handling at all.
- `#timelineScroll { overscroll-behavior: contain; }` — this container
  legitimately scrolls its own content (`overflow:auto`), so `none`
  would be wrong here; `contain` stops scroll-chaining at its boundary
  (so scrolling past its edge doesn't bubble into the page/
  pull-to-refresh) while leaving its own scroll alone.
- `#mixerPanel { overscroll-behavior: contain; }` — same reasoning: it
  scrolls horizontally (`overflow-x:auto`) when there are more tracks
  than fit, and a vertical fader-drag starting inside it must not
  bubble into page-level pull-to-refresh.
This specifically matters because dragging a mixer fader
(`mixer.js` `attachFaderDrag`) is a VERTICAL gesture, and timeline
point-drags can be vertical too — a downward drag is exactly what
pull-to-refresh listens for.

**`touch-action: none` on every actually-draggable element — already in
place from part 1/2 above, re-verified here:** `.fader-track` (mixer
faders), `.track-lane canvas` (point drag/marquee), `#rulerCanvas`
(punch-range drag). Confirmed via computed-style inspection in a live
test-port browser session — `getComputedStyle(el).touchAction` reads
back `"none"` for all three selectors with a project loaded.

**Edge-swipe-back navigation — PARTIAL / best-effort only, NOT fully
solvable from web content.** iOS Safari's edge-swipe-back is largely an
OS-chrome-level gesture; there is no web API that can declare "never
treat a touch starting anywhere in this document as a navigation
swipe" with a 100% guarantee across iOS versions. What IS already in
place and does help:
- `touch-action: none` on the full-width canvases (timeline lanes span
  from `TRACK_HEAD_WIDTH` out to the project's full rendered duration,
  including right up to the viewport's edges when scrolled) and the
  fader tracks — this tells the browser our own JS owns the gesture
  once a touch starts there, which is the main mitigation actually
  available to web content for this class of problem.
- Every touch gesture's `touchstart` handler already calls
  `e.preventDefault()` with `{passive:false}` registered (`mixer.js`'s
  `attachFaderDrag`, `timeline.js`'s canvas `touchstart` listeners, and
  the ruler's `touchstart`) — this signals as early as possible, at the
  moment the touch begins inside one of our own interactive elements,
  that the app intends to handle it, which is the earliest and
  strongest signal available to discourage the OS from claiming the
  same gesture for navigation.
- **This is NOT a guaranteed fix.** Full, reliable suppression of
  Safari's edge-swipe-back ultimately depends on iOS/Safari version
  behavior outside web content's control — don't treat this as solved
  until verified on a real iPad in practice.
- **Actual complete fix, if edge-swipe-back remains a problem in real
  use:** add the page to the iPad home screen as a PWA (`apple-mobile-
  web-app-capable` meta tag + a web-app-manifest) and launch it from
  the home-screen icon instead of Safari — standalone/fullscreen PWA
  mode on iOS fully suppresses Safari's browser chrome, INCLUDING the
  edge-swipe-back gesture, because there's no browser chrome left to
  swipe. This was deliberately NOT built in this pass (no manifest/meta
  tag added) since it wasn't asked for and is a separate, slightly
  bigger change (icon assets, manifest file, testing the "Add to Home
  Screen" flow) — flagging it here as the recommended follow-up if
  edge-swipe interference turns out to be a real problem after testing
  on the actual iPad.

**Viewport meta tag / `user-scalable` — deliberately left unchanged.**
Considered adding `user-scalable=no`/`maximum-scale=1` to fully disable
pinch-zoom, which would also happen to prevent any residual double-tap/
edge-gesture ambiguity — decided AGAINST this: it's an accessibility
regression (disables pinch-zoom for low-vision users needing to read
small UI text) and isn't actually needed here, since double-tap-zoom is
already suppressed per-element via `touch-action: manipulation`/`none`
(see part 3 above) and pinch-zoom is a different gesture from the ones
those rules target — there was never an actual conflict to fix by
disabling it. See `frontend/index.html`'s viewport `<meta>` comment for
this same reasoning inline.

**Verification:** re-ran the FULL existing CDP touch-gesture
verification (tap-to-add, tap-and-drag-to-move, tap-then-tap-to-select,
double-tap-to-edit, marquee-drag-select, multi-select toggle) after
adding the `overscroll-behavior` CSS and the viewport-meta comment —
identical pass results to before (no regression; these are additive
CSS properties with no JS logic change). Separately confirmed via
`getComputedStyle()` inspection in a live test-port browser session
that `overscroll-behavior` reads back `none` on `html`/`body` and
`contain` on `#timelineScroll`/`#mixerPanel`, and that `touch-action`
reads back `none` on `.fader-track`/`.track-lane canvas`/`#rulerCanvas`
exactly as intended. Full backend regression suite
(`arm_mute_architecture`, `progressive_erasure`, `virtual_fader`) also
re-run clean — none of this touched server code.

## Mixer pinned to bottom on any orientation, floating modals for Project/MIDI/Service

Two rounds on this: an initial pass, and a follow-up fix after Mauricio
reported the initial pass was actually broken on a real portrait iPad
screen ("some elements fall outside the screen... the project, midi
settings and service run sections are still shown instead of being on a
modal"). Documenting both honestly — what was wrong, and the real fix —
rather than only the final state.

### Round 1 (superseded in part — see Round 2 below)

Added `html, body { height: 100dvh }` + `body { overflow: hidden }` +
`.mixer-panel { flex: none }` to pin the mixer to the bottom regardless
of orientation (this part turned out to be CORRECT and is unchanged —
see verification below), and converted the Project/MIDI/Service-run
topbar groups into native `<details>`/`<summary>` elements that
expanded INLINE, pushing the timeline down when opened.

### Round 2 — what was actually wrong, and the real fix

Mauricio's real-device report ("elements fall outside the screen")
turned out to have a root cause UNRELATED to the `<details>` sections:
`#transportBar` and `#timelineToolbar` were (and had always been) plain
`display:flex` rows with no wrapping — on a screen narrower than their
combined button widths (confirmed via direct measurement on an
834px-wide simulated iPad-portrait viewport: `window.innerWidth` was
834 but `document.body.scrollWidth` was 883, a 49px overflow), their
trailing buttons (`#btnShortcuts`, `#mixerToggle`,
`#btnTouchMultiSelect`, `#btnDeleteSelected`) got pushed up to ~100px
past the right edge of the screen. Because nothing blocked the PAGE
itself from scrolling horizontally to reach them, the whole page
(including the mixer panel, dragging it visually out of its "pinned"
position) scrolled sideways — this is what actually looked broken, not
the mixer-pinning CSS from round 1, which was correct all along.

**Fix**: added `flex-wrap: wrap` to both `#transportBar` and
`#timelineToolbar`, so trailing controls wrap onto a second line on a
narrow screen instead of forcing horizontal page scroll. Also added
`overflow-x: hidden` on `body` as defense-in-depth, so any FUTURE
non-wrapping row can't silently reintroduce this same class of bug.

The second part of the report — "sections are still shown instead of
being on a modal" — was a legitimate design miss in round 1, not a bug:
`<details>` expands IN PLACE, pushing the timeline/mixer down and still
occupying topbar width even while collapsed (three visible boxes
sitting side by side). What Mauricio actually wants, picturing the real
touch interaction: tap a small icon button, a dialog appears FLOATING
on top of everything with zero effect on the rest of the layout, tap
outside it (or ✕, or Escape) and it's gone with no footprint at all.

Replaced the `<details>` sections with three compact trigger buttons
(`#btnOpenProjectModal`, `#btnOpenMidiModal`, `#btnOpenServiceModal`)
that call `app.js`'s `openModal(id)` — a shared `#modalBackdrop`
(`position:fixed`, dims the page) plus the relevant `.modal-dialog`
(`position:fixed`, centered via `top/left:50%` + `transform`, its own
`max-height:85vh; overflow-y:auto` so IT can scroll internally without
ever scrolling the page behind it) both become visible. Closing is
symmetric: the ✕ button, tapping the backdrop, or pressing Escape
(folded into the EXISTING Escape handler in `handleKeydown`, which
already closes the point-editor popover and clears point selection —
Escape now has one fully consistent "back out of whatever's open"
meaning across the whole app) all call `closeAllModals()`. Deliberately
NOT using `<dialog>`'s native `::backdrop`/built-in Escape handling,
specifically so Escape-handling stays unified with the app's own
existing Escape logic instead of fighting a second, separate
Escape-to-close mechanism.

Each trigger button keeps its glanceable status text right on the
button itself (`currentProjectLabel`, `serialStatus`/`midiStatus`,
`playbackServiceStatus`) — exactly the same "visible without opening
anything" property the round-1 `<summary>` approach had, just without
the layout cost of an inline-expanding section. Inside a modal, controls
stack vertically full-width rather than cramming into a horizontal row
— more comfortable to tap on a narrow screen than the old inline layout
ever was, modal or not.

All existing element `id`s were preserved exactly (moved to new parent
containers only), so `app.js` needed zero changes to its existing
`el('someId')` lookups for anything Project/MIDI/Service-related.

**Verified**, via a disposable headless-Chrome CDP session at the same
iPad-sized portrait (834×1194) and landscape (1194×834) viewports:
- Zero overflow now: `viewportWidth === window.innerWidth ===
  body.scrollWidth` exactly (834/834/834 portrait, 1194/1194/1194
  landscape) — no elements found past the viewport edge in either
  orientation (previously 5 distinct offending elements, up to 103px
  past the edge).
- Mixer panel's bottom edge still lands exactly flush with the
  viewport bottom in both orientations (`y=1194` portrait, `y=834`
  landscape) — confirms round 1's pinning fix was correct and remains
  intact; it was never actually the broken part.
- Opening the Project modal leaves `#timelineScroll` and `#mixerPanel`'s
  position/size BYTE-IDENTICAL before and after (scripted comparison,
  not a visual judgment) — proves the modal genuinely has zero layout
  impact, unlike the old inline `<details>` approach.
- Backdrop-click and Escape both correctly close an open modal.
- All 25 element ids this part of the page is responsible for
  (including the 4 new modal-related ones) confirmed present in the
  served HTML — zero regression from the restructure.

## Track name/color editing in a floating modal

Follow-up to the floating-modal work above: "when editing names or
colors, also do it in a floating modal." Previously, a track's name was
an always-visible inline `<input type="text">` in the track head, and
color was a tiny native `<input type="color">` swatch inside the
(possibly collapsed) `.track-head-extra` section — both cramped, and
the color swatch especially easy to mis-tap on touch.

Replaced both with a single tappable `.track-name-trigger` button in
the track head (color dot + name, styled to look like a plain label
rather than a button so it doesn't visually compete with the Rec/Mute/
collapse controls) that opens `#trackEditModal` — a floating dialog
with a text field for the name and a full-size color input, plus
Apply/Cancel. Implemented in `timeline.js`'s new `openTrackEditModal
(kind, track)`, called from both `renderAudioTrack` and
`renderMotionTrack` (kind is `'audio'` or `'motion'`, matching
`onChange`'s existing first argument so Apply persists through the
exact same REST path the old inline inputs used — zero backend
changes needed).

Reuses the SAME modal machinery as Project/MIDI/Service (`openModal()`
/`closeAllModals()` in `app.js`) rather than duplicating backdrop/
Escape-closes logic — `app.js` now exposes those two functions on
`window` specifically so `timeline.js` (a separate top-level `<script>`,
not an ES module, so it has no access to app.js's IIFE scope otherwise)
can call them. `#trackEditModal` was added to app.js's `MODAL_IDS` list,
so Escape/backdrop-click/open-one-at-a-time all work identically to the
other three modals for free.

**Verified** end-to-end against the real live server (via a disposable
test-port + headless-Chrome CDP session): opening the modal correctly
prefills the current name/color; clicking Apply with changed values
correctly updates the track head's displayed name/color dot, the
mixer strip's label (same `Mixer.updateLabel()` sync path used by the
earlier rename/color-sync work), AND persists server-side (confirmed
via a fresh GET after the change, not just local state); Escape
correctly closes it; opening the modal leaves `#timelineScroll`'s
position/size byte-identical before and after (zero layout impact,
same proof methodology as the other three modals).

**Note on the testing process**: while verifying this, a rename test
against the shared project store surfaced an unrelated finding — several
motion tracks in the live `test01` project showed 0 curve points, in
both the live file and its most recent autosave snapshot (timestamped
before this test ran). Traced the server's `PATCH /motion-tracks/:id`
route directly and confirmed it only ever merges `name/color/min/max/
showAsFader/hardwareTarget/midiBinding/armed/muted` — never `curve` —
so this testing pass could not have caused it. Flagged directly to
Mauricio rather than silently proceeding or silently ignoring it; he
confirmed it was expected (his own prior testing), not a bug.

## Removed the "Servo Web DAW" brand text; consistent (small) button sizing everywhere

Two polish requests, the second one refined mid-implementation after
direct feedback. Removed the `.brand` `<div>Servo Web DAW</div>` from
the topbar entirely — the page `<title>` (shown in the browser tab) is
untouched, this only removed the on-page restatement, which wasn't
earning its keep on an already space-constrained topbar.

**First attempt** at "make Clear-punch/Shortcuts smaller" added a
`.btn-small` class to just those two buttons, overriding
`#transportBar`'s existing enlargement rule (`font-size: 16px; padding:
4px 10px`, further bumped to a 44px touch-target minimum under `@media
(pointer: coarse)`). Mauricio's direct follow-up — "be consistent with
button sizes. small is preferred" — correctly identified this as the
wrong fix: carving out a one-off exception for two buttons just creates
a NEW inconsistency (two small buttons among otherwise-enlarged
transport buttons), rather than fixing the actual inconsistency (some
buttons being arbitrarily bigger than others with no functional reason
for the size difference).

**Actual fix**: removed `#transportBar`'s special enlargement rule
entirely (both the desktop `font-size: 16px` override and the
touch-specific `44px` minimum), so transport buttons (Play/Stop/Record/
etc.) fall back to the SAME base `button` rule every other button in
the app already uses. `.btn-small` and its class attribute on the two
buttons were removed too — no longer needed once there's nothing to
override. The generic `@media (pointer: coarse) { button {...} }` touch
enlargement (a real accessibility consideration — Apple's HIG ~44px
minimum tap target) still applies uniformly to ALL buttons, transport
included; only the EXTRA `#transportBar`-specific enlargement on top of
that was removed.

**Verified**: `getComputedStyle()` comparison of `#btnClearPunch`,
`#btnShortcuts`, `#btnPlay` (a transport button that previously had the
special enlargement), and two of the newer modal-trigger buttons
confirmed all now share the same `13px`/`4px 10px` computed size (the
`.modal-trigger` buttons use a slightly different `12px` from their own
unrelated layout rule, which was already consistent and untouched) —
one uniform small baseline across the whole app, not an exception
carved out for two buttons. Confirmed `.brand` remains completely
absent from the served HTML; confirmed `document.title` (browser tab
title) is unaffected.

## Track name font-size no longer shrinks with vertical zoom

The track-head's font-size scales down as vertical zoom shrinks (see
`headScale()` in `timeline.js`, floor 0.65x against an 11px base, i.e.
~7px) — a reasonable degrade for secondary controls (checkboxes, min/
max fields) but it also shrank the `.track-name-trigger` button's text
via `font-size: inherit`, making the track NAME itself illegible at
anything but the largest zoom. Fixed with a flat `font-size: 13px` on
`.track-name-trigger` specifically, independent of the head's own
scaled font-size — the name stays legible at any vertical zoom level,
while every other secondary control in the head still degrades as
before.

## Zoom resets to an optimum fit on page/project load

"The page zoom should reset to an optimum on page load." Previously,
loading/switching projects kept whatever horizontal/vertical zoom was
already set — either the hardcoded defaults on first page load, or
whatever a PREVIOUS project happened to leave the sliders at.

Fix: `loadProject()` now calls `Timeline.fitAll()` — the same
computation the existing "⛶ Fit all" button runs — right after a
project's data loads, on EVERY load (not just the first), so switching
between projects of very different lengths/track-counts also gets a
correctly-fit zoom each time instead of inheriting the previous
project's leftover zoom state.

**Verified**: manually forced the zoom sliders to extreme/arbitrary
values (300 px/sec horizontal, 1.0 vertical) via a disposable test-port
session, then loaded a real project — confirmed the zoom was NOT left
at those forced values, landing instead on the same computed optimum
`fitAll()` produces (10 px/sec — hit the zoom floor for this project's
duration — and 0.4 vertical for its track count), proving a genuine
recomputation rather than a no-op.

## Jog/scrub the timeline with arrow keys

Proposed and implemented a keyboard-first jog/scrub scheme, after
confirming the gap directly: previously the ONLY ways to move the
playhead were clicking the ruler (imprecise) or Home/End (jump straight
to the absolute start/end) — nothing in between for fine-grained
positioning. Horizontal panning of the timeline VIEW independent of the
playhead was already available for free via `#timelineScroll`'s native
`overflow:auto` (trackpad swipe, scrollbar drag, shift+wheel all
already worked, no change needed there).

Added `nudgePlayhead(deltaSeconds)` in `app.js`, wired to:
- **←/→** — jog the playhead by 0.5s (`JOG_STEP_FINE`)
- **Shift+←/→** — jog by 5s (`JOG_STEP_COARSE`)

Reuses `AudioEngine.gotoPosition()` exactly as `gotoStart()`/`gotoEnd()`/
the ruler's click-to-seek already do — which means jogging DURING active
playback correctly keeps playing from the new position (a true jog
while listening), while jogging while stopped/paused just relocates, no
special-casing needed. Clamped to `[0, project end]` so jogging can't
run the playhead negative or past the end of known content. Suppressed
while any text/number input has focus, per the existing
`isEditableFocus()` guard every other shortcut already respects.

**Verified** against the live server via headless Chrome: fine jog
(+0.5s) and coarse jog (Shift, +5s/-5s) both produced the exact expected
time deltas; jogging left repeatedly from `t=0` stayed correctly clamped
at `00:00.000` every time, never going negative; confirmed the arrow
key is correctly suppressed when a real form field (not a `display:none`
one — that has its own unrelated `.focus()` quirk in headless Chrome,
worth noting for future test-writing) actually has focus, matching the
same guard Space/R/Home/End etc. already use.

## Audio tracks can now be deleted, not just replaced

"Allow deleting audiotracks, now they can only be replaced." Motion
tracks already had a "Delete track" button (confirm-then-delete); audio
tracks only had "Replace file" — no way to actually remove one.

Added, mirroring the motion-track pattern exactly:
- **Server**: `DELETE /api/projects/:id/audio-tracks/:trackId`
  (`server/index.js`) → `project-store.js`'s new `deleteAudioTrack(doc,
  trackId)`, which removes the track from `doc.audioTracks` AND its
  associated audio file on disk (if any) — each file is named
  `<trackId>-<originalFilename>`, so there's no risk of a delete
  touching another track's file. Safe to call on a track that was never
  uploaded a file (added via "+ Audio track" but left empty) or whose
  file is already missing — file removal is wrapped and non-fatal,
  matching `deleteProject`'s existing "best-effort cleanup, never block
  on it" posture elsewhere in this file.
- **Client**: `Api.deleteAudioTrack()` (`api.js`), a new `audio-delete`
  case in `onTimelineChange` (`app.js` — also calls
  `AudioEngine.unloadTrack()` so the decoded buffer doesn't linger), and
  a "Delete track" button in the audio track head (`timeline.js`) with
  the same `confirm("Delete audio track ...? This also removes its
  audio file.")` guard motion tracks already use.

**Verified** two ways: (1) a raw server-level test — created a
throwaway project, uploaded a real file to a new audio track, confirmed
the file existed on disk, deleted the track via the REST endpoint,
confirmed the file was gone from disk AND the track was gone from the
project doc; (2) a full UI-driven headless-Chrome test — loaded a
throwaway project (not `test01`), added an audio track, found and
clicked the ACTUAL "Delete track" button in the rendered DOM (not a
direct API call), confirmed the row disappeared from the page AND the
server-side doc no longer listed the track. Both throwaway test
projects were deleted afterward; `test01`'s own data was never touched
by this verification pass.

## iPad landscape layout fixed (diagnosed with a real screenshot first)

"On iPad, the layout is optimized for portrait but doesn't look great
in landscape." Rather than guess, captured a real screenshot via
headless Chrome at iPad Pro 11" landscape dimensions (1194×834) with a
real 8-track/8-fader project loaded, and visually inspected it before
touching anything — see the before/after screenshots this round
(`/tmp/ipad_landscape.png` → `/tmp/ipad_landscape_fixed.png`, not
committed, just the verification artifacts).

Two concrete problems found this way, both portrait-tuned values that
didn't adapt for landscape's different aspect ratio:
1. **Mixer strips left-pinned with dead space on the right.** The
   mixer panel is a plain flex row with no `justify-content` override,
   which is invisible in portrait (strips already roughly fill the
   narrower width) but very visible in landscape, where there's much
   more spare width and the strips just sit bunched on the left,
   making the panel look unfinished/broken rather than deliberately
   laid out.
2. **Mixer panel's fixed height ate a disproportionate share of the
   shorter landscape viewport.** Same ~160-170px mixer height in both
   orientations, but landscape only has 834px of total height (vs
   portrait's 1194px for the same device), so the timeline above it
   got squeezed harder than necessary — fewer tracks visible before
   needing to scroll.

Fixed with a `@media (pointer: coarse) and (orientation: landscape)`
block (scoped to touch devices specifically — a desktop browser window
that happens to be landscape-shaped keeps the existing layout
untouched; portrait iPad use is also untouched, matched by the
`orientation: landscape` half of the condition): `.mixer-panel {
justify-content: center }` centers the strips instead of pinning them
left, and `.mixer-strip .fader-track { height: 80px }` (down from the
coarse-pointer baseline's 100px) trims the fader height specifically
in landscape, reclaiming real vertical space for the timeline without
shrinking the touch target uncomfortably.

**Verified**: confirmed via `getComputedStyle()` against the live test
server (with touch emulation actually enabled via CDP's
`Emulation.setTouchEmulationEnabled` — headless Chrome's default
pointer doesn't register as `coarse` without this, worth noting for
future landscape/touch testing) that both rules now apply
(`justify-content: center`, `fader-track height: 80px`) specifically
under `pointer:coarse` + `orientation:landscape`, and NOT otherwise.
Took a fresh screenshot after the fix and visually confirmed the mixer
strips are now centered with balanced spacing on both sides, reading
as an intentional layout rather than a broken one.

## Jog buttons removed; grab-and-drag timeline panning; motion track limit raised to 16

Three changes requested together: "the jog buttons in the motor
automation GUI are not what I want... I want to be able to grab and
move the timeline left and right"; "remove the limitation of 8 motion
tracks, calculate how many tracks would work... and set that as new
limit"; and a follow-up clarifying "this is not explicitly for iPad, it
should work on laptop too" (the pan gesture below was built with full
mouse + touch parity from the start, per that correction).

**Jog buttons removed.** The on-screen −5s/−0.5s/+0.5s/+5s transport
buttons from the previous round were the wrong solution — reverted
both the HTML buttons and their app.js click handlers. The keyboard
shortcuts (←/→, Shift+←/→) and `nudgePlayhead()` itself are left
in place (still useful for keyboard users), just no longer exposed as
on-screen buttons.

**Grab-and-drag timeline panning**, explicitly for both laptop and
iPad (not touch-only): single-finger/left-click drag is already
claimed by point-add/move/marquee-select on the lane canvases and by
punch-range-select on the ruler, so:
- **Touch**: a second finger drags to pan — the same one-finger-edits/
  two-fingers-navigate convention touch DAWs and map apps use.
- **Mouse**: the **middle mouse button** drags to pan — the standard
  convention in Photoshop/Figma/Blender, discoverable without a
  modifier key and with zero collision with left-click's existing
  point-editing meaning.

Both set `#timelineScroll`'s `scrollLeft` directly (no momentum/
inertia — v1 scope) so the visible window tracks the drag 1:1. Guards
were added to the canvas and ruler touchstart handlers so a two-finger
touch starting over either one is NOT also interpreted as a point-add/
drag/punch-select using the first finger — verified this guard is
necessary, not defensive-only, by tracing the actual event order.

**Verified**: middle-mouse-button drag — dragging 200px then 100px
further moved `scrollLeft` by exactly 200 then 300, and critically,
further `mousemove` events AFTER `mouseup` did NOT continue scrolling
(confirms the drag correctly starts/stops, not a stuck listener).

**Motion track limit raised from 8 to 16**, calculated from real
measurements rather than picked arbitrarily:
- **Serial (115200 baud)**: NOT driven by motion-track count directly
  — `computeMoveCommands()` (`server/curve.js`) groups tracks by
  `hardwareTarget.nodeId` before transmission; a track with no
  hardware target sends nothing, and two tracks sharing a node (x+y)
  merge into one move command. Worst case (every track its own node,
  max-precision values, 20Hz ticker) comfortably supports ~16 distinct
  nodes without saturating the port.
- **WS bandwidth**: ~100 kbit/sec even at 32 tracks recording
  simultaneously at the existing 30-samples/sec capture cap — trivial
  on localhost/Tailscale.
- **Canvas redraw**: measured directly via headless Chrome against a
  real worst-case dense curve (1800 points — a full 60s pass at the
  30/sec cap) — **0.31ms per single-track redraw**, supporting 50+
  simultaneous tracks within a 60fps frame budget.
- Cross-checked against this codebase's OWN already-documented 8-track
  empirical finding (the 30-samples/sec throttle comment in
  `server/index.js`): 8 tracks × 0.31ms = 2.49ms, nowhere near any
  frame budget — confirming canvas redraw was never actually the
  historical bottleneck even at 8; that was uncapped raw MIDI rate
  (200+/sec), already fixed by the existing 30Hz cap, untouched here.

16 was chosen over a far larger number the math would technically
allow because it's the practical ceiling for Mauricio's two actual
supported controllers (Korg nanoKONTROL + AKAI MidiMix) used together
— double the old default-project auto-created count, with real
headroom to spare against every measured constraint.

Implementation: `MOTION_TRACK_LIMIT` constant in `server/project-
store.js` (replaces the old hardcoded `8` in `addMotionTrack()`), a
new `GET /api/limits` endpoint so the frontend has exactly one source
of truth instead of a second hardcoded number, `Api.getLimits()`
fetched once in `app.js`'s `init()`, and `updateAddMotionTrackButton()`
updated to read the fetched value.

**Verified**: a raw server-level test added tracks one at a time past
the old 8-track ceiling — tracks 9 through 16 all succeeded (200), the
17th correctly rejected (400, `"max 16 motion tracks"`), final count
locked at exactly 16. A full UI-driven headless-Chrome test confirmed
the SAME behavior through the real "+ Motion track" button: clicking
it 8 times from the 8-track default correctly reached 16 tracks in the
DOM, with the button correctly disabling and showing "Max 16 motion
tracks reached" — using the dynamically fetched number, not a
hardcoded string.

## Zoom selected: horizontal-only; fader drag no longer fought by old automation

Two follow-up corrections.

**"Zoom selected should only zoom in the horizontal axis."** The
original implementation also computed and applied a vertical zoom
level (same binary-search approach as Fit All), scoped to just the
tracks with a selected point. Removed that entirely — `zoomSelected()`
now only ever changes horizontal zoom (`pxPerSec`) and scroll position
(`scrollLeft`/`scrollTop` to bring the relevant tracks into view);
`vZoomFactor` is never touched, so whatever vertical zoom was already
set stays exactly as the user left it.

**"If I try to re-record an automation using the mouse on the
on-screen faders, the previous automation takes over the control of
the fader and doesn't let me use them."** Reproduced and measured
directly before fixing: with Play running (not necessarily a formally
armed+started recording pass — just scrubbing/previewing) and a track
that already had automation, dragging that track's on-screen fader to
a target position NEVER visibly moved it there, not even momentarily —
stuck at the curve-evaluated value for the entire drag.

**Root cause**: `app.js`'s `startRaf()` tick() calls `Mixer.setValue()`
every animation frame for every track NOT in
`transportState.recordingTracks`, evaluating that track's EXISTING
curve at the current playhead. `transportState.recordingTracks` is
only populated once a recording pass is formally armed+started
(server-confirmed via the `'armed'` WS message) — so a track whose
fader is being dragged but which hasn't reached that state yet (e.g.
just scrubbing with Play running, or the in-between moment right after
clicking a fader but before Record was pressed) had NO protection
against this per-frame curve overwrite. The drag's own `setValue()`
call in `mixer.js`'s `moveTo()` would win for one frame, then get
stomped back to the curve value on the very next raf tick, forever.

**Fix**: `mixer.js` now tracks which track id (if any) is CURRENTLY
being actively dragged (`draggingTrackId`, set in `onDown()`/cleared
in `onUp()`, covering both the mouse and touch paths through the same
choke points), exposed via `Mixer.isDragging(trackId)`. The raf loop's
curve-playback write now skips any track currently being dragged, the
same suppression `recordingTracks` already provided for an actually-
armed track — just keyed off drag state too, so it also covers plain
Play-time fader scrubbing/previewing, not only a formally armed pass.

**Verified**: reproduced the exact bug first (dragging to a fader
position near the top while Play ran, with a track that had existing
automation — the fader stayed pinned at the curve's value, 58.3%,
across 10 readings over 500ms, never once reflecting the drag).
Applied the fix, re-ran the identical test — the fader now correctly
holds at 89.8% (matching the ~90% drag target) stably across all 10
readings, confirming the drag genuinely wins now instead of losing
every frame.

## Track reordering + pinning an audio track to stay visible while scrolling

"Allow reordering the vertical stack [of] tracks, and allow pinning an
audio [track] to stay visible when scrolling."

**Reordering**: ▲/▼ buttons on every track head (audio AND motion,
separately — each type reorders only within its own group, matching
how they already render as two separate stacks) swap the track with
its immediate neighbor. Local array swap happens first for instant
visual feedback, then the full new order is persisted via a new
shared `PUT /api/projects/:id/:field(audioTracks|motionTracks)/order`
route (body: `{ order: [trackId, ...] }`) — `project-store.js`'s new
`reorderTracks()` resolves ids to their track objects and rebuilds the
array in the given order, appending anything missing from the id list
at the end rather than silently dropping it (defensive against a
stale client-side snapshot).

**Pinning**: a "Pin" checkbox in the audio track head (audio only —
the request was specifically about audio tracks, e.g. keeping a
reference/guide track always visible while scrolling through a long
motion-track stack below it). Pinned tracks:
- Render FIRST in `Timeline.render()`, ahead of every unpinned track,
  regardless of their position in the underlying `project.audioTracks`
  array (which move-up/move-down still operates on unchanged) — a pure
  display-order concern, resolved fresh on every render. This matters
  because CSS `position:sticky` only works correctly when the sticky
  elements are contiguous and at the start of their scroll container;
  an unpinned row sitting ABOVE a pinned one would still scroll out of
  view first and defeat the whole point.
- Get the `.track-row.pinned` class, which is `position:sticky` with
  its exact `top` offset computed in JS (`updatePinnedRowOffsets()`,
  called at the end of every `render()`) rather than hardcoded in CSS
  — the ruler's real rendered height changes with vertical zoom
  (`headScale()`), so a fixed CSS value would drift out of sync at
  non-default zoom and either leave a gap or overlap the ruler.
  Multiple pinned rows stack correctly (each gets its own cumulative
  offset).

New `pinned` field on the audio-track data model (default `false`),
allowed through the existing `PATCH /api/projects/:id/audio-tracks/
:trackId` route's field whitelist — no new endpoint needed for pinning
itself, just the new field.

**Verified**, all against a throwaway test project (never touching
`test01`'s real data), through the REAL UI (clicking the actual ▲/▼
buttons and checking the actual Pin checkbox, not direct API calls):
- Backend reorder route: created 8 default motion tracks, reversed
  their order via the route, confirmed it persisted on reload; a
  partial order (2 of 8 ids) correctly appended the 6 missing tracks
  at the end instead of dropping them.
- UI move-down: clicking the real button swapped two tracks in the
  DOM, confirmed the swap matched the expected result exactly, and
  confirmed it persisted server-side.
- UI pin: checking the real Pin checkbox moved that track to the
  FRONT of the DOM order, added the `pinned` class, and set `top:
  29px` (the ruler's actual rendered height) — caught and fixed a real
  bug in the process: the `'audio'` case in `onTimelineChange` wasn't
  re-rendering after a pin-only change, so the checkbox would show
  checked server-side but the row wouldn't visually move/stick until
  some unrelated change happened to trigger a render.
- Scroll behavior (the actual point of pinning): scrolled
  `#timelineScroll` down 500px with a pinned track present — the
  pinned row's `getBoundingClientRect().top` was IDENTICAL before and
  after (236px both times), confirming it genuinely stayed fixed in
  view rather than just carrying the right CSS class.

Required a production server restart (new backend route) — confirmed
both HTTP/HTTPS back up and `test01`'s data untouched afterward.

## Multi-segment audio tracks: move waveforms, place several clips per track

"I want to be able to move the waveforms to specific starting points.
And since every audio track corresponds to a specific hardware audio
output channel, I also want to be able to place more than one file
(segment) of audio on any single audio track."

This is the biggest data-model change this project has made: audio
tracks went from "exactly one file, always starting at t=0" to a real
**clips model** — `track.clips: [{id, fileName, filePath, startTime}]`,
any number of clips per track, each independently positioned and
independently movable/deletable. The track itself is still the fixed
hardware output channel (unchanged); a clip is one specific audio
segment currently placed on it.

**Backward compatibility**: every project saved before this change has
`track.fileName`/`track.filePath` and no `clips` array at all.
`project-store.js`'s `migrateAudioTracksToClips()` runs on EVERY
`loadProject()` call (not a one-time destructive script — a bug in a
one-shot migration could silently lose every existing project's audio,
so this instead synthesizes `clips: [{fileName, startTime:0}]` from the
legacy fields idempotently, the instant a track is first loaded after
this change, then saves it back so it only actually writes once per
track). The legacy fields are left in place afterward, unused but
harmless. Verified on a simulated genuinely-old-format doc (no `clips`
key at all) before ever touching the two real live projects — migration
produced exactly the expected single clip at `startTime:0`, legacy
fields untouched.

**Moving a clip** ("move the waveforms to specific starting points"):
every clip gets its own invisible drag-handle overlay (`.clip-drag-handle`
in style.css) positioned exactly over its drawn waveform region.
Dragging it (mouse OR touch — one shared module-level `clipDrag` state
object read by ONE set of window-level listeners registered once in
`init()`, not re-registered per render, avoiding the listener-leak
mistake that was caught and fixed earlier in this project's jog-button
work) moves the clip live during the drag (handle position + waveform
redraw, no full re-render needed) and persists the new `startTime` via
`PATCH .../audio-tracks/:trackId/clips/:clipId` on release.

**Adding a second (or third, etc.) segment** ("place more than one file
of audio on any single audio track"): a "+ Add clip" button in each
track's head (replaces the old "Replace file" button, which only ever
supported the one-file-per-track model) opens the same shared file
picker; the new clip defaults to starting right after the last existing
clip ends (so it never silently overlaps by default — the user can then
drag it anywhere, including deliberately overlapping if they want to).
Server route: `POST .../audio-tracks/:trackId/clips` (multipart,
mirrors the existing track-creation upload route). Double-clicking a
clip's drag handle deletes just that one clip (and its file) without
touching the track or its other clips —
`DELETE .../audio-tracks/:trackId/clips/:clipId`.

**Playback engine rewrite** (`audio-engine.js`): buffers are now keyed
by clip id, not track id, since one track can hold several. `play()`
schedules each clip's `AudioBufferSourceNode` to start at its OWN
`startTime` relative to the transport position — three cases handled
(clip entirely in the past: skip; clip starts in the future: delay its
`start()` call; clip already underway: start now with the correct
buffer offset). Mute stays a per-TRACK concept (one shared `GainNode`
per track that every one of that track's clip sources connect
through), unchanged from before. `longestDuration()` now accounts for
`startTime + duration` per clip, not just raw duration, since a clip
placed later in time can push the project's effective end further out.

**Verified end-to-end, entirely through the real production code
path** (actual file input + real `change` event dispatch, actual CDP
`Input.dispatchMouseEvent` mouse drag — not direct JS function calls)
against a throwaway test project:
- Uploaded a real file as a track's first clip, confirmed one drag
  handle rendered at the correct position.
- Clicked the real "+ Add clip" button (after expanding a collapsed
  track head first, exactly as a real user would have to), confirmed
  it correctly computed the next clip's default start time from the
  first clip's actual decoded duration.
- Dispatched a real file-input `change` event with a second real audio
  file — confirmed 2 clips rendered back-to-back with zero gap between
  them, each with its own correctly-sized drag handle.
- Dragged the second clip's handle via genuine mouse events — confirmed
  its `startTime` moved live and persisted correctly on the server.
- Called `AudioEngine.play(0)` with both clips loaded at different
  startTimes — confirmed it scheduled without error and
  `longestDuration()` correctly returned the second clip's
  `startTime + duration`, not just its raw duration.
- Double-clicked the second clip's handle to delete it — confirmed
  only that clip's DOM handle, server-side clip entry, AND on-disk
  file were removed; the first clip and its file were untouched.

**Migrated both real live projects** (`test01`, `Sample Project`) by
loading them after deploying — confirmed every existing audio track
correctly got exactly one clip at `startTime:0` referencing its
original unchanged file, confirmed those files are still served
correctly over HTTP, and confirmed `Sample Project`'s 5 motion/
automation tracks' curve data was completely untouched. Also found and
deleted one leaked empty "Untitled Project" from an earlier test
session before this migration — not part of the clip work itself, just
routine cleanup.

Required a production server restart (new backend routes + the
migration only runs inside `loadProject()`) — confirmed both HTTP/HTTPS
back up afterward.

## Mute/Pin removed from audio tracks; mp3 upload support; always-visible horizontal scrollbar

Three smaller follow-up requests landed together.

**Mute and Pin removed from audio tracks** — both controls (and their
whole underlying mechanism: `track.muted`/`track.pinned` fields, the
PATCH whitelist entries, the sticky-positioning logic that made a
pinned row stick to the top while scrolling, and `AudioEngine`'s
per-track `GainNode`/mute plumbing) removed per explicit request. Every
loaded clip's Web Audio source now connects straight to
`ctx.destination`. Motion tracks' own separate `muted` field (hardware-
output mute during live playback/recording) is untouched — this only
ever applied to audio tracks.

**WAV and MP3 upload** — the audio file `<input accept>` only ever
listed `.wav`; the server itself never restricted upload type (no
`fileFilter` on its multer config). Added MP3 mime types/extension to
the `accept` attribute so the browser's native file picker shows both
without the user having to override the file-type filter manually.

**Always-visible horizontal scrollbar, above the ruler** — explicit
placement preference: "I prefer having the time scrollbar on top of the
time scale, not at the bottom." `#timelineScroll`'s native browser
scrollbar only ever renders at the very bottom of the scrollable
content (below every track row) and, on most desktop OSes, only appears
on hover/interaction rather than staying permanently visible — neither
satisfies "always visible as part of the GUI design." Built a separate
thin strip (`#timelineHScrollbar`) positioned between the toolbar and
the ruler, with `overflow-x: scroll` (not `auto`) forcing its scrollbar
track to always render; its inner content div's width is kept in sync
with the real timeline's full content width on every `render()`
(`syncHScrollbarWidth()`), and its `scrollLeft` is kept bidirectionally
mirrored with `#timelineScroll`'s real `scrollLeft` via a pair of
`scroll` listeners with a reentrancy guard (`syncingScroll`) so the two
don't ping-pong each other into an infinite feedback loop.

**Verified**:
- Audio track head, inspected via the real DOM after creating a track
  through the real upload flow: no `muted`/`pinned` checkboxes present,
  created track object has no `muted`/`pinned` fields at all.
- Scrollbar layout: measured real `getBoundingClientRect()`s confirmed
  the scrollbar sits strictly between the toolbar (ends) and the ruler
  (begins) — not just visually eyeballed. Also confirmed via screenshot.
- Scrollbar sync: scrolled the real `#timelineScroll` to `300px`,
  confirmed the scrollbar's `scrollLeft` followed to `300`; scrolled the
  scrollbar to `150px`, confirmed `#timelineScroll` followed to `150` —
  both directions genuinely wired, not just one-way.

Required a production server restart (mute/pin removal touches the PATCH
route's field whitelist and `addAudioTrack`'s default shape) — confirmed
both HTTP/HTTPS back up and both live projects' data untouched
afterward.

## Mono-mix playback preview; ruler-as-scrollbar; zoom into a dragged timeframe

Three more follow-ups, all frontend-only (no server routes touched, no
restart needed — deployed live immediately).

**Mono-mix playback preview** — "is it possible for the web UI to
actually play the audio tracks as a mono mix without affecting how the
files are played on the [Pi] host?" Confirmed safe before building
anything: there's no separate hardware audio pipeline today (checked
`playback-service.js`, which explicitly documents it drives motion
automation only, no audio output); Web Audio in the browser tab is the
only place audio plays, so this is purely a local playback mode with
zero effect anywhere else. Added a "Mono mix" checkbox next to the
transport; when on, every clip's `AudioBufferSourceNode` routes through
one shared `GainNode` forced to `channelCount:1` instead of straight to
`ctx.destination` — the Web Audio spec's own stereo-to-mono downmix
rule applies (L+R genuinely summed, not one channel dropped), then that
mono signal fans back out to real stereo output. A per-BROWSER
preference via `localStorage`, deliberately NOT saved into the project
JSON — doesn't affect any other viewer or the project file itself.
Takes effect on the next Play press (doesn't live-rewire an
already-playing graph, matching this file's existing "doesn't
retroactively reschedule" posture elsewhere).

**"Could the timeline itself be the scrollbar?"** — replaces the
previous pass's separate `#timelineHScrollbar` strip entirely: the
scroll thumb is now overlaid DIRECTLY on the ruler instead of taking
its own row. `#rulerScrollThumbTrack` is sticky on BOTH `top` AND
`left` (unlike `#rulerCanvas`, sticky `top`-only so it keeps scrolling
horizontally with the ruler content underneath) with a negative
`margin-top` pulling it back up to overlap the canvas's box instead of
stacking below it — two sticky siblings alone don't overlap, that
negative margin is what actually achieves it. An earlier attempt
wrapped both in one shared sticky parent with absolute children
instead; that broke horizontal stickiness (the wrapper only had `top`,
not `left`) and was caught via a real `getBoundingClientRect()`
measurement before being fixed to this simpler approach. Thumb
width/position is computed from the viewport-vs-content ratio exactly
like a native scrollbar, draggable via mouse+touch.

Caught a second real bug during testing: when the project already fits
the viewport (nothing to scroll), the thumb fills the entire track —
and since it had `pointer-events:auto` unconditionally, it silently
swallowed EVERY ruler interaction underneath it (click-to-seek,
punch-drag, the new Alt+drag-to-zoom below) whenever a project was
small enough to fit on screen. Fixed by disabling the thumb's own
pointer-events specifically in the "nothing to scroll" case — there's
nothing useful to drag then anyway, so this costs nothing.

**Zoom horizontally into a selected timeframe** — Alt+drag on the ruler
(distinct from a plain drag, which still selects a punch range) draws a
blue preview range (visually distinct from punch's red shading, drawn
on top of it so an Alt-drag started while a punch range exists stays
visible) and on release calls `zoomToTimeframe(t0, t1)`: sets `pxPerSec`
so the dragged range fills the viewport width (with a small 5% padding
so the range's own edges aren't flush against the viewport edge,
matching `fitAll()`/`zoomSelected()`'s existing convention), then
scrolls so `t0` sits at the left edge. Horizontal-only, deliberately —
vertical zoom/scroll is left alone, applying the same lesson already
learned from `zoomSelected()`'s own earlier horizontal-only correction
in this project's history. Touch has no Alt-key equivalent, so on touch
a ruler drag always does punch-select only (same as before this
feature existed) — not a regression, just an acknowledged touch-input
gap.

**Verified**:
- Mono-mix toggle: confirmed the real checkbox exists, defaults
  unchecked, persists through `localStorage` across a real page
  reload, and `AudioEngine.play()` runs without error with mono mix
  active and real audio loaded.
- Ruler-as-scrollbar: confirmed the old `#timelineHScrollbar` strip is
  genuinely gone; measured real `getBoundingClientRect()`s confirming
  the thumb overlaps the ruler (not stacked below); confirmed a real
  screenshot shows the thumb rendering ON the ruler alongside its time
  ticks; scrolled the real timeline and confirmed the thumb followed;
  dragged the real thumb via genuine `Input.dispatchMouseEvent` calls
  and confirmed `#timelineScroll`'s `scrollLeft` followed proportionally
  in both directions.
- Zoom-into-timeframe: dispatched a real Alt+drag via CDP mouse events
  outside the thumb's own area (first attempt accidentally landed ON
  the thumb and silently did nothing — exactly the pointer-events bug
  above, caught by this very test) and confirmed the ruler canvas's
  real rendered width and the zoom slider's value both changed
  correctly, confirmed `#timelineScroll` scrolled to the right
  position, and confirmed the real punch-range state was NOT touched
  by the Alt-drag. Re-ran plain click-to-seek, plain drag-to-punch-
  select, and thumb-drag-to-scroll afterward as a regression check —
  all three still work correctly alongside the new Alt-drag gesture.

No production restart required (pure frontend changes) — confirmed
live via direct `curl` checks against the deployed JS/HTML, and
confirmed both live projects' data untouched throughout.

## Bug fixes: scrollbar blocking ruler interaction; audio/motion timing drift

Two real bugs reported after the previous pass's features shipped.

**Bug 1 — "the scrollbar and timeline combination makes it impossible
to select times for punch or set the playhead over the grabbable
scrollbar."** Root cause: `#rulerScrollThumb` spanned the ruler's FULL
height (28px, same as the ruler itself) — wherever it sat, it covered
the entire ruler there, silently swallowing click-to-seek,
drag-to-punch-select, and the Alt+drag-to-zoom gesture from the
previous pass underneath it. Confirmed via a real `elementFromPoint()`
scan across the ruler's width: everywhere the thumb's own width
covered, `elementFromPoint` returned the thumb, not the ruler canvas.
Fixed by shrinking the thumb to a thin 6px strip pinned to the BOTTOM
of the ruler — like a real OS scrollbar sitting at the edge of its
track rather than covering the whole thing — freeing the rest of the
ruler's height for every pre-existing gesture.

**Bug 2 — "the timescale and time alignment between audio clips and
motor automation tracks must be perfect, and it isn't."** Real root
cause, traced through the actual playback architecture (not guessed):
the SERVER extrapolates its own `transport.position` from a single
`Date.now()` snapshot taken once at Play (`transport.playStartedAtMs`,
read by both `startSerialTicker()`'s `setInterval` loop and
`handleIncomingMidiCc()`'s live-recording capture) — and was previously
ONLY resynced from the browser's precise Web Audio clock at
play-start/seek/jog/stop, never again during a long continuous pass.
`setInterval`/`Date.now()` on the server and the browser's Web Audio
clock are two independently-ticking clocks with different drift
sources (GC pauses, event-loop backpressure, OS scheduler jitter) — a
long enough pass WILL see them diverge, which is exactly what showed
up as audio/motion misalignment: audio plays from the browser's
sample-accurate clock, but recorded motion timestamps and hardware
serial-move timing both come from the server's independently-drifting
extrapolation.

Fixed by periodically resyncing the server's `transport.position` from
the browser's authoritative clock DURING playback too, not just at
state-change boundaries — every 500ms (not every animation frame, which
would spam the WS connection at ~60/sec for no real benefit) via the
SAME `transport_position` message type the existing play/seek/jog
handlers already use, so no new server-side code was needed — the
handler was already a correct, side-effect-free resync
(`transport.position = msg.position; transport.playStartedAtMs =
Date.now();`), it just wasn't being called often enough.

**Verified**:
- Bug 1: `elementFromPoint()` scan across the full ruler width now
  returns `rulerCanvas` everywhere except the thin bottom strip;
  real click-to-seek dispatched at a position the old full-height thumb
  used to cover now correctly moved the playhead; the thumb (now at the
  bottom) is still fully draggable via real mouse events; confirmed
  visually via screenshot — thin strip at the bottom, full ruler with
  all its time ticks clearly visible and clickable above it.
- Bug 2: intercepted `Ws.send` and confirmed real periodic
  `transport_position` messages fire roughly every 500ms during a live
  ~2.2s playback pass (not just the one at play-start); confirmed the
  displayed playhead position stays smooth and monotonically
  increasing across that same pass (no visible jump/stutter introduced
  by the resync); confirmed playback/transport state still reports
  correctly (`'playing'`) throughout.

No production restart required (pure frontend changes — the server's
`transport_position` handler was already correct) — confirmed live via
direct `curl` checks, both live projects' data untouched.

## Page-reload persistence: last-open project + zoom/scroll view state

"If I reload the page while working on a project, the project is gone
and I need to open it and do it all again if I moved the zoom and
positions. Find a way to maintain a consistent experience on page
reload."

Two independent `localStorage`-backed mechanisms, both deliberately
client-side-only — NOT sent to the server or saved into the project
JSON, same posture as the mono-mix toggle from an earlier pass. This
is pure per-browser UI convenience state, not project data another
viewer (or this same person on a different device) should inherit.

1. **Last-open project** (`webdaw.lastOpenProjectId`) — written every
   time `loadProject()` successfully completes. `init()` reads it back
   on a fresh page load and auto-reopens that same project instead of
   leaving the user at the blank "— select project —" dropdown.
   Guarded against staleness (the saved project was since deleted, or
   this is pointed at a different server/dataset) by checking the id
   is still actually present in the freshly-fetched project list before
   trying to load it — silently falls back to the pre-existing
   nothing-selected state rather than erroring.

2. **Per-project view state** (`webdaw.viewState.<projectId>`, keyed
   PER PROJECT so switching between several projects in one session
   doesn't have them fight over a shared zoom/scroll slot) — horizontal
   zoom (`pxPerSec`), vertical zoom (`vZoomFactor`), and scroll position
   (both axes) of `#timelineScroll`. `timeline.js` gained
   `getViewState()`/`setViewState()` plus a new `viewStateChangeCb` init
   hook that fires on every zoom-slider `input` event and every real
   `#timelineScroll` scroll event; `app.js` debounces those into
   `localStorage` writes (400ms) so a drag doesn't spam dozens of writes
   a second. `loadProject()` now checks for a saved view state first —
   if one exists, `setViewState()` restores it; only a genuinely
   first-ever open of a project still falls back to the pre-existing
   `fitAll()` behavior. Scroll restoration happens one
   `requestAnimationFrame` after the zoom-driven `render()`, not
   synchronously — the browser clamps `scrollLeft`/`scrollTop` to
   whatever the OLD (pre-render, pre-rezoom) content size allowed, so
   restoring before the new layout settles would silently truncate the
   saved position.

`deleteCurrentProject()` also now cleans up that project's saved view
state (and clears the last-open pointer if it pointed at the thing
just deleted), so a future reload doesn't carry dead references around
longer than necessary — though `init()`'s own staleness guard would
have caught it gracefully either way.

**Verified** via a REAL simulated page reload (`Page.navigate` to the
exact same URL, not just re-running code in the same page): loaded the
Sample Project, changed zoom to 150 and scrolled to 350px, waited past
the debounce, reloaded — confirmed after reload the project was
auto-reopened (`currentProjectLabel` correctly showed "Project: Sample
Project" with zero manual re-selection), zoom was restored to 150 (not
reset to `fitAll()`'s computed default), and scroll position was
restored to 350px. Also tested the stale-id guard directly (planted a
nonexistent project id as the "last open" pointer, reloaded) — no
crash, no attempted load, silently fell back to the empty state as
designed.

No production restart required (pure frontend changes) — confirmed
live via direct `curl` checks against the deployed JS, both live
projects' data untouched throughout.

## Clip info modal: double-click/tap a clip for start/track/duplicate/remove

"When double clicking or tapping on an audio clip, I want to open a
floating modal menu that shows information about the clip, and allows
to set the start position, track, and an option to remove it, or
duplicate it."

Replaces the old plain `confirm()`-based "double-click to delete"
behavior on a clip's drag-handle with a real modal, reusing the
existing `#trackEditModal`/`#modalBackdrop`/`openModal()`/
`closeAllModals()` infrastructure (Escape, backdrop-click, and
one-modal-at-a-time all work for free, identical to every other modal
in the app).

**Backend** — two new clip operations in `project-store.js`/`index.js`,
alongside the existing `addClip`/`updateClip`/`deleteClip`:
- `moveClip(doc, srcTrackId, clipId, destTrackId)` — moves a clip's
  JSON entry from one track's `clips[]` to another's. The underlying
  audio FILE never moves (every clip's file already lives in the same
  shared `projectAudioDir()` regardless of which track references it),
  so this is a pure data-model move, not a file operation.
- `duplicateClip(doc, trackId, clipId, targetTrackId?)` — copies BOTH
  the clip's backing audio file on disk (new UUID-prefixed filename,
  same bytes) AND its clip entry (new id, same `startTime` — placed
  directly on top of the original, matching the existing "new clip
  appears at a sensible default, drag it" pattern elsewhere). Keeps
  `deleteClip()`'s invariant intact: two clips must never share one
  file, or deleting one would silently corrupt the other.

**Frontend** — `openClipInfoModal(trackId, clipId)` in `timeline.js`
shows the clip's filename, decoded duration (from
`AudioEngine.getClipBuffer()`), an editable start-position number
input, and a Track dropdown listing every audio track on the project
(pre-selected to the clip's current track) — letting the user retarget
a clip to a different hardware output channel directly from the modal.
Apply sends up to two sequential calls (a `startTime` patch via the
existing `updateClip` route, and/or a move via the new route, only if
the Track dropdown actually changed) through a new `audio-clip-update`
`onChange` case in `app.js`; Duplicate and Remove are their own buttons
with their own `onChange` cases (`audio-clip-duplicate`,
`audio-clip-delete` — the latter unchanged, just now triggered from the
modal instead of a bare `confirm()`).

**Touch**: no native `dblclick` event exists for touch, so a double-TAP
is detected manually in `clipDragRelease()` — two zero-movement
releases on the SAME clip within 350ms — mirroring the existing
motion-point double-tap pattern already used elsewhere in this file,
just keyed by clip id instead of a track+point id pair.

**Verified** end-to-end against the real UI (genuine dispatched mouse
events, not just API calls):
- Double-click on a clip handle opens the modal showing the correct
  filename, a real decoded duration (3.79s, matching the actual mp3),
  the correct pre-filled start time, and all 3 tracks in the dropdown
  with the current one selected.
- Apply with a changed start position: server-side `startTime`
  confirmed updated via a fresh GET, modal closed correctly.
- Apply with a changed Track: server-side confirmed the clip moved
  from one track's `clips[]` to another's and back (round-tripped for
  cleanliness), all through real dropdown + button interaction.
- Duplicate: confirmed a real new clip entry appeared server-side
  AND rendered a real new drag-handle in the DOM (not just an API
  response); confirmed the duplicated file is a genuine on-disk copy
  (served correctly over HTTP).
- Remove: confirmed the browser's real `confirm()` dialog fires and,
  once accepted (via `Page.handleJavaScriptDialog`), the clip is
  actually deleted server-side.
- Screenshot confirms the modal renders cleanly: centered, readable,
  with a distinct red "danger" style on Remove so it doesn't get
  confused with Duplicate/Apply.

Required a production server restart (new backend routes) — confirmed
both HTTP/HTTPS back up and both live projects' data untouched
afterward.

## Duplicate places the copy right after the original, not on top of it

Follow-up to the clip info modal: "when duplicating an audio clip, the
new clip should be placed after the existing one being duplicated."
`duplicateClip()` previously placed the copy at the SAME `startTime` as
the original (directly overlapping it) — fixed so the duplicate's
`startTime` is computed as the original's `startTime` + the original's
real DECODED duration, so the two sit back-to-back with no gap and no
overlap.

The server itself can't compute this (no audio-decoding capability —
duration is a browser-side Web Audio fact), so `duplicateClip()` in
`project-store.js` gained an optional `startTimeOverride` parameter:
the frontend (`app.js`'s `audio-clip-duplicate` case) reads the
original clip's already-loaded buffer via
`AudioEngine.getClipBuffer()`, computes `startTime + buf.duration`, and
sends it through the existing duplicate route (now also accepting an
optional `startTime` in the request body, alongside the existing
optional `trackId`). Falls back to the old on-top behavior only if the
original's buffer somehow isn't loaded yet (shouldn't happen in
practice — every clip's buffer loads on project open — but kept as a
defensive fallback rather than failing the duplicate outright).

**Verified**: duplicated a real clip with a known decoded duration
(3.79s) starting at 1.35s — confirmed server-side the new clip's
`startTime` landed at 5.142s, exactly matching `1.35 + 3.79` (within
floating-point tolerance), via the real UI (double-click → Duplicate
button), not a direct API call.

Also found and cleaned up leftover test clips from an earlier testing
pass that hadn't been fully removed — the Sample Project's Speaker
A/B tracks had accumulated a few extra stray clips from incomplete
test cleanup; removed them, confirmed every audio track is back to
its correct single original clip.

No production restart required for the fix itself (server/index.js's
duplicate route already accepted `req.body` generically, project-
store.js's change is additive/optional) — but a restart happened
anyway as part of verifying this change, confirmed both HTTP/HTTPS back
up and the cleaned-up project data intact afterward.

## Two bugs: recording captured nothing on a never-bound track; ruler clicks drifted further off the longer/further-scrolled the project

### Bug 1 — "while recording, if previous automation data is present on the track, the previous automation takes control over the fader and my actions ... produce no new recorded samples"

**Root cause**: a motion track's MIDI binding is assigned LAZILY, on the
fader's first-ever drag (`mixer.js`'s `ensureBinding()`). The server's
`arm_record` handler required `track.midiBinding` to already exist
before registering a track as an active recorder at all. A track with
pre-existing curve data (from an earlier session, or simply never
dragged yet this session) has `midiBinding: null` right up until that
first drag — so arming it was silently a no-op: it never made it into
`activeRecorders`, `transport.state` stayed `'playing'` instead of
`'recording'` (the `'play'` case checks `activeRecorders.size`), and
every subsequent drag's CC messages had nothing in `activeRecorders`
to match against in `handleIncomingMidiCc` — hence "no new recorded
samples", while the OLD curve kept visibly driving the fader via the
frontend's raf loop the whole time (which only skips a track once it's
actually in `transportState.recordingTracks`).

**Fix**: `arm_record` now registers the recorder regardless of whether
a binding exists yet (`binding: null` is fine — `handleIncomingMidiCc`'s
match against `null` always correctly fails until a real binding
exists). The other half: the `PATCH .../motion-tracks/:trackId` route
now back-fills `activeRecorders`' binding the MOMENT a track gets one
(the auto-bind PATCH fired by the first drag), so capture starts
working immediately with no disarm/re-arm needed.

**Verified via direct reproduction** (not just reading the code): armed
a track with 3 pre-existing curve points and no binding, before ever
touching its fader — confirmed `recordingTracks` was `[]` after
`arm_record` and `transport.state` was `'playing'` (bug reproduced
exactly). After the fix: `recordingTracks` correctly includes the track
immediately on `arm_record`, `transport.state` is `'recording'`, and a
real dispatched fader drag produces real `recording_sample` messages
from the very first drag — no second attempt needed.

### Bug 2 — "clicking on the timeline should set the play header exactly there the click happened ... the scales on the timeline and tracks are slightly off, and the longer the project becomes, the more obvious that error gets"

**Root cause**: all six ruler mouse/touch handlers in `timeline.js`
(mousedown, touchstart, mousemove, mouseup, touchmove, touchend)
computed the clicked time as `clientX - rect.left + scrollLeft`. That
`+ scrollLeft` was only ever correct for the OLD, now-removed,
horizontally-sticky scrollbar-strip implementation, where `rect.left`
stayed pinned near 0 regardless of scroll position. `#rulerCanvas`
itself is NOT horizontally sticky (only `top: 0` in CSS, no `left`), so
`getBoundingClientRect().left` already reflects the real on-screen
position at the current scroll offset — adding `scrollLeft` again
double-counted it. The resulting time was off by exactly
`scrollLeft / pxPerSec` seconds, growing larger the further the user
scrolled — exactly the reported "longer the project becomes, the more
obvious that error gets" symptom (which is really "the more you've had
to scroll," not project length per se, but they correlate in practice).

**Fix**: dropped the erroneous `+ scrollLeft` from all six sites.

**Verified**: reproduced the user's exact scenario end-to-end — double-
clicked a clip, set its start to 200s (via direct API, equivalent to
the modal), zoomed to fit-all, scrolled to the end of the now-longer
project, and clicked the ruler. Before the fix this would have landed
far past the intended point; after the fix, the click landed at exactly
246.50s both by direct calculation and by the actual resulting
transport position, and the playhead's visual line rendered at exactly
`246.5 × pxPerSec` pixels — pixel-exact. Also swept 4 different
zoom/scroll combinations (including scroll=0, where the bug wouldn't
have been visible at all) and all 4 matched exactly.

Also found and cleaned up more test pollution from this session's own
reproduction work: 3 stray extra audio clips (duplicates from earlier
testing) and 5 stray recorded curve points (plus one accidentally
dropped point) on the Pan Sweep motion track — restored to the correct
baseline (1 clip per speaker track, 61 points on Pan Sweep) and
confirmed on production via direct API read after the fix deploy.

Required a production restart (server-side `arm_record`/PATCH changes
for bug 1) — confirmed both HTTP/HTTPS back up and the now-cleaned
project data intact afterward.

## Motion track "Mute" renamed to "Enabled"

"The mute checkbox makes no sense on an automation track, rename it to
Enabled if the goal is to stream data to the motors while playing or
recording. (I prefer that.)"

Presentation-only flip in `timeline.js`'s `renderMotionTrack()`: the
underlying data model, WS protocol, and every server-side consumer
(`computeMoveCommands`'s hardware-output gate, `handleIncomingMidiCc`'s
capture gate, `transport.trackFlags`, the `set_track_flags`/
`track_flags` WS messages, the `muted` field in every saved project
JSON) are completely unchanged — all of that still speaks `muted`,
avoiding any risk to the data model, migrations, or the WS protocol
for what is purely a UI labeling/sense change.

Only the checkbox itself changed: labeled "Enabled" instead of "Mute",
and its checked state is now the INVERSE of `track.muted` (checked =
streaming to the motors, unchecked = held/skipped) — the natural
framing for a hardware-output automation track, versus "Mute" checked
meaning "silenced," which is a mixing-desk/audio framing that doesn't
map cleanly onto motor control. The change handler inverts back
(`track.muted = !e.target.checked`) before sending the exact same
`set_track_flags`/PATCH calls as before.

**Verified**: toggled the checkbox off — confirmed `track.muted`
flipped to `true` both locally and on a fresh server-side GET; toggled
it back on — confirmed `muted` returned to `false`. Also confirmed via
screenshot that the track head now reads "Rec" / "Enabled" (not
"Mute"), checked by default on an unmuted track.

Pure frontend change — no production restart needed, confirmed live
via `curl` against the deployed JS, project data unaffected (this was
also used as an opportunity to reset a track's `muted` flag that had
been left `true` by earlier session testing, confirmed now `false`
along with its full 61-point curve on both the test server and
production).

## Export/Import a project as a single downloadable file

"In the project section, add an option to Export and Download the
project as a project file, in a format that can later be imported."

**Format**: one self-contained JSON bundle, deliberately NOT a zip (no
new dependency, round-trips through plain `JSON.parse`/`stringify`):
`{ kind: 'web-daw-project-export', version: 1, exportedAt, project:
<full project doc>, audioFiles: { '<fileName>': '<base64>', ... } }`.
Every audio file referenced by any track or clip is read off disk and
embedded inline as base64 — the exported file is completely
self-contained, no separate audio files to keep track of or lose.

**Backend** (`project-store.js`): `exportProjectBundle(id)` collects
every distinct `fileName` across `audioTracks[].fileName` (legacy) and
`audioTracks[].clips[].fileName` into one de-duplicated set before
reading/encoding, so a file referenced from more than one place is
only read once. A referenced file that's already missing on disk is
silently skipped rather than failing the whole export.
`importProjectBundle(bundle)` validates `kind`/`version` first (clear
error instead of a confusing deep failure on a bad file), then ALWAYS
creates a brand-new project — a fresh id, fresh `createdAt`/
`updatedAt` — never overwrites anything by the bundle's original id,
same safe-by-default posture as "New Project". Every audio file also
gets a fresh UUID-prefixed name on import (two different projects'
clips must never share one on-disk file, same invariant
`duplicateClip()` already enforces), with every `fileName`/`filePath`
reference across every track/clip rewritten to match.

**Routes**: `GET /api/projects/:id/export` (returns the bundle with
`Content-Disposition: attachment` for a sensible downloaded filename)
and `POST /api/projects/import` (multipart file upload via the
existing `multer` instance — NOT `express.json()`'s 2mb body limit,
which an embedded-audio bundle can easily exceed).

**Frontend**: new "⬇ Export project" / "⬆ Import project" buttons in
the Project modal. Export fetches the bundle as a `Blob` and triggers
a real save-as download via a throwaway `<a download>` element —
deliberately not `window.open()`/`location.href`, which would just
show raw JSON in a tab instead of actually saving a file. Import opens
a hidden file `<input>`, uploads the selected file, and on success
refreshes the project list and loads the newly-created project
automatically — same flow as clicking "New".

**Verified** at every layer: (1) direct API export — confirmed correct
`Content-Disposition` filename, correct `kind`/`version`, all 3 audio
files embedded, exact clip/curve counts matching the known project
baseline; (2) direct API import of that exact bundle — new project id
(never the original), all audio/motion data round-tripped exactly,
and the re-encoded audio file confirmed BYTE-IDENTICAL to the
original via direct comparison; (3) deleted the imported copy and
confirmed the original project's own audio file was completely
unaffected (fully independent on-disk copies, not a shared reference);
(4) the real UI buttons end-to-end — clicked "Export project" in an
actual headless browser, captured the real browser download, parsed
it back and confirmed its contents; then fed that exact downloaded
file through the real file-picker input and confirmed the app
auto-loaded a freshly-imported project with all 3 audio tracks and
all 5 motion tracks' curves intact.

Required a production restart (new backend routes) — confirmed both
HTTP/HTTPS back up, project data untouched, and the export route
returning 200 live.

## Mobile hamburger menu

"On the mobile version of the gui, everything other than the tracks
and transport buttons should be hidden in a hamburger menu."

**Approach**: a real width-based breakpoint (`max-width: 720px` — NOT
`pointer:coarse`, which also matches a touch-capable desktop display;
this is specifically "narrow screen"), below which a ☰ button appears
in the topbar and three control groups physically MOVE (not clone)
into a hamburger-triggered modal: `#topbarTriggers` (Project/MIDI/
Service buttons), `#timelineToolbar` (add-track buttons, zoom/row-
height sliders, point-selection tools), and `#transportExtras`
(mono-mix, punch in/out/pre-roll, Shortcuts, Mixer toggle). The 6
transport buttons, time/state display, and the tracks themselves never
move — exactly the "everything other than tracks and transport
buttons" split requested.

Moving the REAL DOM nodes (via `app.js`'s new `MobileMenu` module,
driven by a `matchMedia` listener) rather than cloning/reimplementing
them means every existing `el('...')`/event-listener wiring in both
`app.js` and `timeline.js` keeps working completely unchanged — the
controls are just relocated, not rebuilt. Each group leaves an empty
`<template>` placeholder marking its original DOM position, so
crossing back out of the mobile breakpoint (resizing a browser window,
rotating a tablet past 720px) moves everything back to exactly where
it started. The hamburger menu modal is folded into the existing
floating-modal system (`MODAL_IDS`/`openModal`/`closeAllModals`) — a
trigger clicked from WITHIN the hamburger menu (e.g. tapping "Project"
inside it) correctly opens that modal and closes the hamburger menu,
same one-modal-at-a-time behavior as every other modal trigger.

**Verified** via real headless-browser testing at phone dimensions
(390×844, `mobile: true` device emulation): confirmed the hamburger
button is visible and all three groups are physically inside
`#mobileMenuBody` while tracks/transport remain visible in place;
opened the menu and confirmed its contents (Project/MIDI/Service,
add-track buttons, zoom sliders, mono-mix, punch controls, Shortcuts,
Mixer toggle) are all genuinely visible and clickable, including
confirming a click on "Project" from inside the menu correctly opens
the Project modal; resized back to a 1400px desktop viewport and
confirmed the hamburger disappears and all three groups move back to
their EXACT original parents (`#topbar`, `#timelineSection`,
`#transportBar`). Also confirmed via screenshot: the mobile view shows
only the hamburger icon, transport bar, and track list — no toolbar
clutter — and the open hamburger menu renders as a clean, fully
readable stacked list of every relocated control.

Pure frontend change (HTML/CSS/JS only, no server routes touched) — no
production restart needed, confirmed live via `curl` against the
deployed files, project data unaffected. Also cleaned up a stray
record-armed flag left on the Gate Steps motion track from earlier
session testing, confirmed reset on both the test server and
production.

## A more intuitive way to scroll/zoom the time axis

"Propose a more intuitive and easier way to scroll and zoom on the
time dimension, that works well and takes the best approach on laptop,
pc, ipad or mobile. The current approach still doesn't feel quite
right."

**The real gap**: there was previously NO mouse-wheel or trackpad
gesture on the timeline at all — scrolling over it did nothing
timeline-specific. Every zoom/pan action required reaching for the
zoom slider or the hand-rolled ruler-overlay scroll thumb (itself the
subject of two earlier bug-fix rounds). This closes that gap by adding
the gesture vocabulary every pro tool (DAWs, Figma, Maps, PDF viewers)
already uses on a time/space axis:

- **Plain wheel / trackpad scroll → pan** horizontally. `deltaX` is
  honored too (added to `deltaY`), so a horizontal-only trackpad swipe
  pans correctly instead of doing nothing.
- **Ctrl/Cmd+scroll, or trackpad pinch (browsers report a trackpad
  pinch to `wheel` listeners as a `ctrlKey`-flagged event, not a
  separate gesture API) → zoom, anchored at the cursor position.** The
  point under the cursor stays visually fixed instead of the view
  recentering out from under you — the single biggest "feel"
  difference from the old zoom slider, which always zoomed from a
  fixed edge.
- **Touch pinch (iPad/phone) → the same anchored zoom, anchored at the
  pinch midpoint.** Implemented as an extension of the SAME two-finger
  touch handler that already drove pan (not a parallel listener set):
  pinch (distance between the two touches changing) and pan (midpoint
  moving) are applied in proportion to how much each actually changed
  per move event, so a "pure" pinch zooms with negligible panning and
  a "pure" pan pans with negligible zooming, matching how Maps/Photos/
  Figma-on-iPad blend the two rather than forcing the user to hold
  perfectly still on one axis.

The zoom slider, Fit all / Zoom selected, and Alt+drag-to-zoom-into-a-
range all remain exactly as they were — this is additive, not a
replacement, for the coarse/absolute/precise-range cases those still
serve best. The zoom slider is kept in sync with `pxPerSec` after
every wheel/pinch zoom.

**The hand-rolled ruler-overlay scroll thumb was removed** (both its
JS drag-wiring/sizing logic and its CSS) now that wheel-pan exists —
it was always a workaround for not having a real pan gesture, and was
the specific thing an earlier bug report called out as hard to grab.
The native browser scrollbar on `#timelineScroll` remains as both the
visual scroll-position indicator and a still-draggable fallback —
nothing was removed without a replacement.

**A real bug was caught and fixed during verification, not just in
code review**: the first implementation of `zoomAnchored()` computed
the anchor's content-local x against `tracksContainer`'s bounding
rect, 180px (the track-head column width) off from where `xToTime`/
`timeToX` are actually defined (`rulerCanvas`'s own left edge) — and
separately, its final `scrollLeft` assignment was missing a
`+ oldScrollLeft` term, which would have reset most of the way back
toward the timeline's start on every single zoom instead of staying
anchored. Both were caught by directly measuring "what time is
genuinely under the cursor before vs. after a zoom" in a real browser
(not asserted from reading the math), fixed, then re-verified until
drift was down to sub-frame float rounding (~0.01–0.02s on a single
realistic zoom step) with **zero cumulative drift** across 15 zoom-in
ticks followed by 15 zoom-out ticks returning the view to its exact
starting `pxPerSec` and anchor time.

**Verified** via real browser automation covering every input path:
plain wheel pans correctly (exact pixel delta); Ctrl+wheel zooms with
the anchor point held fixed (confirmed via direct before/after
cursor-time measurement, not just that *a* zoom happened); touch
pinch-out (fingers spreading) zooms in and pinch distinguishes
correctly from a pure two-finger pan (constant finger spacing left
zoom completely unchanged while still panning); and a full regression
pass confirmed click-to-seek, middle-mouse-drag pan, and Alt+drag
zoom-to-range all still work exactly as before — this is additive to
every existing gesture, not a replacement that could have silently
broken one of them.

Pure frontend change — no production restart needed, confirmed live
via `curl` against the deployed JS/HTML. Cleaned up test-induced data
drift on the Sample Project's audio clip startTimes afterward,
restored to the exact known baseline.

## Automation-track settings moved into the name-click modal

"The settings and buttons of the automation tracks are still on the
track. I want them moved to the modal that opens when clicking on the
track name. Everything except name and the rec enable."

A motion track's row now shows exactly two things: its name button and
the Rec (record-arm) checkbox, plus the small live recording-activity
dot/readout (a passive status indicator, not a setting). Every other
control — collapse/expand, reorder up/down, Enabled (the renamed mute
toggle), min/max range, Learn MIDI + current binding display, hardware
target (node/axis), and Delete track — moved into the SAME modal that
already opened for editing name/color, in a new motion-track-only
section (`#teMotionExtra`) that stays hidden for audio tracks (whose
modal is unchanged — still just name + color).

Every motion-only control applies its change immediately on
click/change, exactly matching how these controls behaved when they
were inline on the track head (the shared Apply button still only
applies name+color, unchanged) — re-bound fresh on every modal open so
switching between tracks' modals doesn't stack stale listeners from a
previously-edited track.

One real architectural wrinkle, found and fixed during this work: the
Learn-MIDI binding text and the Enabled checkbox previously refreshed
for free whenever `Timeline.render()` rebuilt a track's head DOM (the
whole row was torn down and rebuilt on every change). Now that those
controls live in a modal OUTSIDE the track-row DOM, a MIDI binding
completing via WS (`midi_learned`) or a flag changing from ANOTHER
connected browser (`track_flags`) while the modal is open would have
left it silently stale until closed and reopened. Fixed by tracking
which track's modal is currently open (`currentEditingTrackKind`/
`currentEditingTrackId`) and adding an explicit
`Timeline.refreshTrackEditModal(trackId)` call from both WS handlers,
which no-ops harmlessly if that track's modal isn't the one currently
open.

**Verified** via real browser automation: confirmed the track head
DOM now contains only the name button and Rec checkbox (every other
`data-action`/`data-field` absent); opened the modal and confirmed
every field populates correctly from a real track's data; clicked
Enabled off/on, changed min/max, toggled Collapsed, moved a track up
then back down, set a hardware node/axis, and clicked Learn MIDI —
each verified both in the DOM and round-tripped through the server's
API afterward; confirmed Delete track's confirm() dialog gates the
deletion (canceled it, track still present); confirmed audio tracks'
modal and track head are completely untouched by this change; and
confirmed the mid-modal-open refresh actually updates the binding text
and Learn button live when a learn completes while the modal stays
open, without needing to close and reopen it.

Pure frontend change (HTML/CSS/JS only) — no production restart
needed, confirmed live via `curl` against the deployed files. Cleaned
up substantial test-induced data drift this round (stray audio clip
startTimes/an extra duplicate Speaker C clip, two motion tracks left
muted, three stray leftover curve points, altered min/max/hardware-
target values) — all restored to the project's exact known baseline,
confirmed via a full post-cleanup data dump.

## Mobile hamburger menu now also triggers in phone landscape

"On mobile, in landscape mode, I still want to hide sections in a
hamburger menu, just as in portrait mobile."

The hamburger breakpoint was `max-width: 720px` — purely width-based.
That's correct for portrait (a phone is narrow top-to-bottom), but
rotating the SAME phone to landscape swaps which dimension is short:
its portrait height (up to ~926px on a large phone) becomes the
landscape width, which no longer matches `max-width: 720px` at all.
The hamburger silently vanished and the full desktop toolbar came
back mid-rotation.

Fixed by adding a second clause to the media query, keyed on HEIGHT
instead of width: `(pointer: coarse) and (orientation: landscape) and
(max-height: 500px)`. A phone in landscape is still short top-to-
bottom (~360–430px on every current phone), while an iPad in
landscape is NOT (~768–834px, its own portrait width) — so this
catches real phones without also pulling iPads into a treatment they
were never meant to get (iPads keep their own separate landscape
tweaks, the `pointer:coarse` + `orientation:landscape` ruleset earlier
in style.css). `pointer:coarse` is kept so an unusually short desktop
mouse window isn't mistaken for a phone either. The JS-side
`matchMedia()` check in app.js (which actually moves the toolbar
groups into `#mobileMenuBody`) was updated to the identical combined
query — it must mirror the CSS exactly, or the button and the actual
group-move could drift into a broken half-state.

**Verified** via real device-metric emulation (not just a narrow
window — genuine `mobile: true` + touch emulation matching a real
phone): confirmed a phone at 844×390 landscape now shows the
hamburger AND actually moves all three toolbar groups into the menu
(not just the button appearing cosmetically); confirmed the menu
opens and its content is genuinely usable, matching portrait; and
confirmed NO regression on the three cases that must stay unaffected
— plain desktop (1920×1080, mouse), phone portrait (390×844, still
works as before), and iPad landscape (1194×834, correctly stays on
its own wider layout, hamburger stays hidden).

Pure frontend change — no production restart needed, confirmed live
via `curl` against the deployed files. No project data was touched
this round (read-only verification).

## Modals: centered + fit-on-screen on every viewport

"All modals should be centered and fit entirely in screen. If modal
contents is too big add scrolling to the modal."

Centering and vertical scroll-when-overflowing were already correct
(`.modal-dialog`'s `top:50%/left:50%/translate(-50%,-50%)` centers on
both axes; `overflow-y:auto` + `max-height:85vh` already let a tall
modal scroll internally — confirmed still working before touching
anything). The real gap was horizontal: three modal-content wrappers
(`.track-edit-controls`, `#teMotionExtra`, `.clip-info-controls`) had
fixed `min-width` values (240/320/260px) that FORCED that width even
when the modal's own cap (`min(92vw, 520px)`) was narrower than that
on a small phone — a genuine horizontal scrollbar on a 320px-wide
screen, caught via a direct `getBoundingClientRect()` measurement
(`modalScrollWidth > modalClientWidth`) and a screenshot, not just
reading the CSS. The automation-track modal (the one with the most
content, from the earlier "move everything into the modal" round) hit
this hardest.

Fixed by switching each to `min-width: min(Npx, 100%)` — same
comfortable minimum width on any screen roomy enough to give it, but
shrinks gracefully instead of overflowing on ones that aren't. Also
added `overflow-x: hidden` to `.modal-dialog` itself as a backstop, so
even a future stray wide element inside some modal clips rather than
spilling past the screen edge or introducing a visible horizontal
scrollbar.

**Verified** via real device-metric emulation at 320px (the narrowest
realistic phone width) across all 5 real modals (Project, MIDI,
Service, the automation-track edit modal, and the real clip-info
modal opened via an actual double-click on a real clip — not just
`openModal()` called on empty state): confirmed zero horizontal
overflow on every one (`scrollWidth === clientWidth`), confirmed each
stays mathematically centered (`rect.left + rect.right` divided by 2
equals the viewport's own center), and confirmed vertical internal
scrolling still genuinely works via a live screenshot showing a
visible scrollbar on the track-edit modal's tall content.

Pure frontend change (CSS only) — no production restart needed,
confirmed live via `curl` against the deployed stylesheet. Cleaned up
test-induced clip-position drift on Speaker B/C from this round's
drag-handle interaction testing, restored to the known baseline.

## Removed the Mono mix checkbox — browser audio is always mono now

"On the browser audio will always be mixed to mono, so the checkbox is
unnecessary."

The `#monoMixToggle` checkbox (a per-browser, localStorage-persisted
preference) is gone, along with `AudioEngine.setMonoMix()` and the
`monoMix` flag it toggled. Every audio clip now unconditionally routes
through the same mono-sum `GainNode` (`ensureMonoMixGraph()`) that the
toggle used to gate — mono playback is simply how the app plays audio
in the browser now, not an option.

This doesn't change anything about WHY mono-mix exists or is safe: Web
Audio in this browser tab is still the only place audio actually
plays (no separate hardware audio pipeline), so it remains a purely
local playback detail with zero effect on the project file, the Pi
host, or any other viewer — it just no longer needs a decision
attached to it.

**Verified** via real browser automation: confirmed `#monoMixToggle`
is completely absent from the DOM and the "Mono mix" label text is
gone from the transport toolbar; confirmed `AudioEngine.setMonoMix`
no longer exists on the public API at all; confirmed `AudioEngine.play()`
still works correctly (clips load and play) with zero console errors
after the change; and visually confirmed via screenshot that the
transport toolbar flows directly from punch controls to Shortcuts/
Mixer with no gap where the checkbox used to sit.

Pure frontend change — no production restart needed, confirmed live.
No project data was touched this round.

## Automation-point editor + Keyboard shortcuts converted to real modals

"Some modals are still not centered, the modal to edit automation
points is one of them. Also make sure that modals appear fully
visible in screen regardless screen orientation."

Found two genuine holdouts that were never part of the shared,
centered `.modal-dialog` system every other modal in the app uses:

1. **`#pointEditor`** (opened by double-clicking/double-tapping a
   curve point to edit its time/value/interpolation) — a `.popover`
   manually positioned via `style.left`/`style.top` computed from the
   clicked point's on-screen pixel. It had exactly ONE partial clamp
   (`Math.min(window.innerWidth - 220, ...)` on the left edge only) —
   nothing stopped it from opening partially off the right, top, or
   bottom edge, and nothing accounted for orientation at all. This is
   specifically the modal the report named.
2. **`#shortcutsPopover`** (the ⌨ Shortcuts / `?`-key keyboard
   reference, 16 rows) — fixed at `top:70px; right:20px` with no
   `max-height`/scroll whatsoever. As the tallest static content in
   the app, a short landscape phone would have clipped it outright
   with no way to scroll to the hidden rows.

Both converted to real `.modal-dialog` elements (header + close
button, added to `MODAL_IDS`), dropping their bespoke positioning
code entirely in favor of the shared `top:50%/left:50%/
transform:translate(-50%,-50%)` + `max-width:min(92vw,520px)` +
`max-height:85vh` + `overflow-y:auto` + `overflow-x:hidden` rules
every other modal already gets centering, viewport-fit, and
orientation-safety from for free — `openPointEditor()` now just calls
the shared `window.openModal('pointEditor')` instead of computing
pixel coordinates, and `toggleShortcutsPopover()` now calls
`openModal`/`closeAllModals` instead of toggling `style.display`
directly. The now-fully-dead `.popover` CSS class (no element uses it
anymore) was removed rather than left as cruft.

**Verified** via real browser automation at two small/awkward
viewports (320×568 narrow portrait, 667×320 short landscape — the
exact kind of viewport a clamped-but-not-truly-centered modal breaks
on): for both modals, confirmed zero overflow on any of the four
edges, confirmed mathematically centered on both axes, and confirmed
genuine internal scrolling works when content doesn't fit (the point
editor's buttons scroll into view in landscape; all 16 shortcut rows
scroll in the cramped landscape case) — captured via real screenshots,
not just measured rects. Also ran a full regression pass confirming
every other modal (Project/MIDI/Service), Escape-to-close, and the
real close-button click still work identically after this change.

Pure frontend change — no production restart needed, confirmed live.
Cleaned up 2 stray curve points (Pan Sweep, Pulse FX) left over from
double-click hit-testing during this round's verification, restored
to the known baseline.

## Fixed: scrolling over track names blocked vertical scroll entirely

Bug report, verbatim: "on the laptop, if I scroll over the track
names, the time data moves sideways, but now I can't scroll through
the tracks vertically."

Root cause: the wheel handler added for anchored zoom/pan (see the
earlier "more intuitive scroll and zoom" work) redirected EVERY plain
wheel event — `deltaX + deltaY` combined — into horizontal time-pan,
and called `preventDefault()` unconditionally. That blocked the
browser's own native vertical scroll on `#timelineScroll` completely,
even for an ordinary mouse wheel or a trackpad's vertical-only scroll
gesture, which has no `deltaX` at all — there was no longer ANY way to
scroll down to see tracks below the fold once there were more tracks
than fit on screen.

Fixed by only hijacking the gesture into horizontal pan when there's
an actual horizontal signal to honor: a genuine two-finger trackpad
horizontal swipe (`|deltaX| > |deltaY|`), or Shift+wheel (the standard
cross-app convention other DAWs and most apps use for "scroll this
vertical thing horizontally instead"). A plain vertical scroll/wheel
tick — deltaY-dominant, no Shift held — now falls through completely
untouched (no `preventDefault()`, no `scrollLeft` write), so the
browser's native vertical scroll runs exactly as it would on any other
scrollable list. Ctrl/Cmd+scroll (anchored zoom) is unaffected —
checked first, before this logic runs at all.

**Verified** via real CDP-dispatched wheel events (not just JS
`dispatchEvent`, which doesn't trigger genuine browser scrolling) at
each of the four gesture combinations: plain vertical scroll over the
track-names column now moves `scrollTop` and leaves `scrollLeft`
untouched (the exact repro — previously neither direction worked);
a genuine horizontal-dominant swipe still pans `scrollLeft` only;
Shift+wheel still pans `scrollLeft`; and Ctrl+wheel still zooms
(`pxPerSec` changes) — all four confirmed independently with scroll
position reset between each.

Pure frontend change — no production restart needed, confirmed live.
No project data was touched this round (only scroll/zoom view state,
nothing persisted).

## Enabled checkbox moved back to the track head, Collapsed removed

"Remove the 'Collapsed (shorter lane)' checkbox, and move the
'Enabled' checkbox from the modal back to the track, next to 'Rec'."

Partial reversal of the earlier "move everything into the modal"
round: Enabled is back inline on a motion track's head, right next to
Rec (`data-field="enabled"`, same presentation-only inversion of the
underlying `muted` field as before — checked = !muted, field/WS-
protocol/server logic unchanged). Collapsed is gone entirely, with no
replacement UI anywhere — the collapse/expand FEATURE itself
(`isCollapsed()`/`toggleCollapsed()`/the collapsed-lane-height boost)
is completely unchanged under the hood; every track id not yet
explicitly expanded still renders collapsed by default exactly as
before. There's simply no checkbox left to toggle it from right now.

The modal (`#teMotionExtra`) keeps everything else it already had:
reorder, min/max, Learn MIDI + binding, hardware target, Delete track
— only Collapsed and Enabled moved/were removed.

**Verified** via real browser automation: confirmed the track head
now shows exactly "Rec" then "Enabled" as its two labels (in that
order), confirmed the modal has neither a Collapsed nor an Enabled
checkbox left (searched its full text content, not just element ids),
confirmed clicking the head's Enabled checkbox toggles and persists
`muted` correctly in both directions (checked server-side after each
click), confirmed audio tracks' modal is completely unaffected
(still just name/color), and confirmed a motion track's lane still
renders at its default collapsed height with no UI regression.

Pure frontend change — no production restart needed, confirmed live.
No project data was touched this round (toggled Enabled twice during
verification, restored to the known baseline both times).

## Fixed: double-clicking an automation point didn't open its modal

"On the laptop, clicking on the automation sample point does not open
the modal."

Root cause: the point editor opened via a plain
`canvas.addEventListener('dblclick', ...)`, relying entirely on the
browser's OWN native double-click detection. Native dblclick requires
both clicks to land on the SAME DOM element within the browser's own
time/distance threshold — but a plain click's `mouseup` handler calls
`selectOnly()`/`toggleSelect()`, which calls `render()`, which tears
down and rebuilds every track's `<canvas>` from scratch. By the time
the second click of a double-click sequence arrived, it landed on a
brand-new canvas element with zero click history, so the browser had
no way to recognize it as "a second click on the same thing" — native
`dblclick` silently never fired. Confirmed directly via a real two-
separate-click CDP repro (a synthetic `dblclick` DOM event dispatch
does NOT exercise this path, which is why earlier manual smoke-testing
this session didn't catch it).

Fixed using the exact same pattern already used for touch
(`lastTapTrackId`/`lastTapPointId`/`lastTapTimeMs`, used for double-
*tap* detection since touch has no native dblclick either): manual
double-click detection keyed by track+point id, kept at MODULE level
(not inside the per-canvas closure) so the state survives the
`render()` rebuild that happens between the two clicks. Mouse and
touch share the same state variables safely since they're mutually
exclusive on any one device in practice.

**Verified** via real genuine two-separate-click CDP sequences
(`mousePressed`/`mouseReleased` pairs with incrementing `clickCount`,
not a synthetic `dblclick` event): confirmed the point editor now
opens with the correct point's time/value pre-filled; confirmed a
single click (waiting past the double-click window) still only
selects the point and does NOT open the modal; confirmed dragging a
point still repositions it correctly and does not accidentally open
the modal mid-drag.

Pure frontend change — no production restart needed, confirmed live.
Cleaned up stray test-induced curve points on Pan Sweep and Pulse FX
accumulated across this session's repro/verification work (both now
contain zero non-recorded points, matching their expected clean
state); audio clip positions and motion-track muted/armed flags were
already at the known baseline and untouched.

## Fixed: MIDI faders stopped recording after working once

Bug report, verbatim: "on the laptop, midi faders are failing to
record movements, even after learned. they worked once. examine the
code and make sure it can work, at that any manual input takes
priority over existing automation."

Root cause, in `frontend/js/midi.js`'s `WebMidi.attachAll()`: this
only ever attached `onmidimessage` to a given MIDI device NAME ONCE —
`if (!openInputs.has(input.name)) { ... }` permanently skipped
re-attaching on every subsequent call. But `access.onstatechange`
(set in `request()`) calls `attachAll()` again on EVERY MIDI hotplug/
reconnect event the browser reports — and the Web MIDI API does not
guarantee the SAME `MIDIInput` object comes back for a device that
reconnects (a cable wiggle, a powered USB hub cycling the port, the
controller itself sleeping/waking, or the OS simply re-enumerating
it can all hand back a brand-new `MIDIInput` instance with the
identical `.name`). The stale by-name guard then permanently skipped
re-attaching the handler to that new, actually-live object — the old
object sitting in `openInputs` is now disconnected and will never
fire again, while the new one (the one every real fader movement from
then on goes through) never got a handler wired up *at all*. A
MIDI-learn binding captured before the first such reconnect stays
saved correctly (it only needed one message to get through), which is
exactly why this presented as "it worked once" rather than "it never
worked" — learn mode succeeds, then the very next hotplug/reconnect
event silently kills live capture for every track bound to that
device, with no error shown anywhere.

Fixed by making `attachAll()` fully idempotent: unconditionally
(re-)assign `onmidimessage` on every call, for every currently
reported input, instead of gating on a by-name "have we ever seen
this" guard. Reassigning an already-correct handler is a no-op in
practice and `attachAll()` only ever runs on an explicit Web MIDI
request or a genuine connect/disconnect state change (never on a hot
path), so there's no meaningful cost to doing this every time.

**Verified** two ways:
1. Confirmed the OLD code actually fails in exactly this scenario: a
   fake `MIDIInput`-shaped object simulating a real reconnect (same
   device `.name`, brand-new object instance, exactly what a cable
   wiggle/hub power-cycle/controller sleep-wake produces) throws
   `TypeError: onmidimessage is not a function` on the post-reconnect
   object with the old code — i.e. the handler was never attached at
   all, not just stale.
2. Confirmed the FIX resolves it: the same simulated-reconnect
   sequence now correctly re-attaches, and a CC message sent through
   the post-reconnect object delivers end-to-end through
   `WebMidi.onCc`.
3. Full end-to-end real-recording verification (not just the
   reconnect case in isolation): armed a motion track that already
   had 76 points of pre-existing automation, learned a (fake) MIDI
   binding through the real Enable-Web-MIDI → Learn-MIDI UI flow,
   pressed Record+Play, sent a simulated fader sweep through
   `WebMidi`'s real decode path, and confirmed: the recording-activity
   readout updated live ("6 smp · 127.6"), new samples were captured
   and spliced into the curve exactly over the recorded window
   (tape-style progressive erasure — only the 0–0.5s window actually
   captured was replaced, everything else in the pre-existing curve
   was left untouched), and stopping finalized correctly. This directly
   demonstrates manual (live MIDI/fader) input taking priority over
   existing automation for a track that had pre-existing data, which
   was the second half of the request.

Pure frontend change — no production restart needed, confirmed live.
Cleaned up all test-induced state from this round's verification
(stray recorded points, armed/muted flags, and a test MIDI binding on
Pan Sweep and Pulse FX), confirmed restored to exactly match
production's own live baseline before finishing.

## Loading overlay for project load

"When loading a project, it takes a while until everything is shown,
so add a loading... spinning logo, progress bar, or whatever looks
cool."

`loadProject()` was already doing real, sometimes-slow work with
nothing on screen acknowledging it: fetching the project JSON, then
decoding + computing waveform peaks for every audio clip one at a
time (the genuinely slow, measurable part — a real network fetch +
audio decode per clip), then the timeline/mixer render. Added a
full-screen `#loadingOverlay`:

- A servo-themed animated dial (two counter-rotating CSS arcs around a
  center dot — no image asset) rather than a generic spinner, since
  this is a servo-automation DAW.
- A status line naming the current phase: "Loading project…" →
  "Loading audio N of M…" (updated per-clip, not simulated) →
  "Rendering timeline…".
- A progress bar driven by REAL clip-count fractions (0/N, 1/N, 2/N…
  up to N/N) during the audio-decode phase, not a fake/simulated
  animation. A project with zero audio clips shows the bar as
  immediately complete for that phase rather than sitting at 0%.
- Wraps every call site that can trigger a project load: the initial
  page-load auto-restore of the last-open project, the project
  dropdown, "New Project", and "Import project" — the latter two were
  specifically extended to cover their OWN network round-trips
  (create/import + refreshing both project-picker lists) as well,
  not just the inner `loadProject()` — confirmed via a throttled-
  network test that without this, "New Project" showed no feedback
  at all for a moment before the overlay would otherwise first appear.
- `finally`-blocked everywhere it's shown, so a failed load (confirmed
  via a forced-failure test) can never leave the overlay stuck on
  screen.

**Verified** via real browser automation with throttled network
conditions (slow enough to actually observe the progression, since a
local project load is normally too fast to see on localhost):
confirmed the overlay appears and the progress bar advances in exact
1/3, 2/3, 3/3 steps for a 3-clip project, confirmed it disappears
cleanly once the timeline is rendered, confirmed the SAME behavior on
the automatic page-reload/auto-restore path (not just a manual
dropdown click), confirmed "New Project" now shows the overlay
immediately on click under throttling, confirmed a forced
`loadProject()` failure still correctly hides the overlay instead of
leaving it stuck, and confirmed zero console errors during a normal
load.

Pure frontend change — no production restart needed, confirmed live.
Cleaned up extensive test-induced pollution from this round AND
discovered (and fixed) leftover corruption from an EARLIER round's
testing that had never been fully cleaned up (Tilt Ramp and Gate
Steps had been left at 6/7 curve points instead of their correct
55/23) — restored both tracks' exact curves from the project's own
snapshot file (a clean pre-corruption reference), verified the test
server and production now match byte-for-byte on every motion/audio
track's state.
