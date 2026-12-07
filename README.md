# Servo Web DAW — Olga Micinska residency

Browser-based, multitrack DAW-style GUI for choreographing servo motion
automation synced to multichannel audio, driving real ESP32 "Master"
hardware over the existing serial protocol, with MIDI-controller-driven
live automation recording. Built inside the existing `servo-motion-controller`
repo, under `web-daw/`, without touching `firmware/`, `scripts-tools/`, or
`docs/`.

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

Each track-head (audio AND motion) now has a collapse/expand toggle
(▸/▾ button) next to the name field. **Collapsed is the default state**
for a freshly rendered track — fold Mauricio's "tracks take up less
vertical space" ask into practice by starting compact. Collapsed state is
per-track, transient UI state (not persisted to project JSON, consistent
with zoom level), tracked in `timeline.js`'s `collapsedTracks` Set.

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

**Composes with vertical zoom, doesn't fight it**: track-head height and
track-lane height are governed by two independent axes — vertical zoom
scales the base lane height continuously (`vZoomFactor`), and collapsed
state applies an ADDITIONAL `0.4x` multiplier on top of whatever the
current zoomed height is (floored at a legibility minimum). So a collapsed
track at a given zoom level is always shorter than an expanded track at
that same zoom level, and tightening vertical zoom further still keeps
shrinking both collapsed and expanded rows proportionally — "all tracks
collapsed AND at minimum vertical zoom" gives the maximum number of rows
visible at once, as intended.

## Vertical zoom (track row height)

A second, independent zoom axis alongside the existing horizontal zoom
(`#zoomRange`, controls `pxPerSec`): `#vZoomRange` (range 0.4–1.0, default
1.0) scales every track row's rendered height via `vZoomFactor`, so up to
16 rows (8 audio + 8 motion) can be seen at once without scrolling by
dragging it down. This is transient UI state, not persisted to project
JSON — consistent with horizontal zoom's existing behavior.

- Lane height = `max(MIN_ROW_H, round(baseHeight * vZoomFactor))`, further
  multiplied by the collapsed-state factor above when that track's head is
  collapsed. `MIN_ROW_H = 45px` floors the EXPANDED lane height so
  track-head controls at full row height don't become unusably cramped;
  collapsed rows have their own, lower floor (`MIN_COLLAPSED_ROW_H = 26px`)
  since a collapsed head only needs to fit name+color+Rec/Mute.
- Canvas height, point hit-testing (`findPointNear`, `valueToY`/
  `yToValue`), marker flag height, and playhead line height all read the
  live scaled height — there are no hardcoded `90`/`110` constants left in
  the per-row rendering path; `BASE_AUDIO_H`/`BASE_MOTION_H` constants
  exist only as the *default* (100% zoom, expanded) reference values that
  get scaled.
- `.track-head`'s font-size/gap/padding also scale down below ~70% zoom
  (`headScale()`, floored at 0.65x) so the (expanded) control rows degrade
  gracefully rather than visually overflowing at small zoom levels.
- Verified by rendering at 3 vertical zoom levels (1.0 default, 0.6, and
  0.4 minimum) and confirming: waveforms/curves/markers/points all draw
  without corruption at each level; a motion point added by clicking a
  lane at the 0.4 zoom level landed at the value computed from the
  *scaled* canvas height (not the old hardcoded 110px), confirmed by
  reading back the point's `v` and independently computing the expected
  value from click-Y and the known scaled height.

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

## Sample rate: confirmed uncapped, no artificial throttling anywhere

Checked every stage of the pipeline end-to-end for any decimation/
debounce/batching before a CC message becomes a captured sample — **none
exists**:
- **Browser MIDI event handling** (`frontend/js/midi.js`'s
  `handleMessage`): every `onmidimessage` event from the Web MIDI API is
  decoded and forwarded synchronously to all registered listeners — no
  `setTimeout`/`requestAnimationFrame`/debounce wrapper anywhere in the
  file.
- **Outgoing WS send** (`frontend/js/app.js`'s `WebMidi.onCc(...)`
  callback, inside `enableWebMidi()`): calls `Ws.send(...)` directly per
  message, and `Ws.send` (`frontend/js/ws.js`) does an immediate
  `socket.send()` — no queue, no batching, no interval-based flush.
- **Server-side capture** (`handleIncomingMidiCc` in `server/index.js`):
  every incoming `midi_cc` WS message is processed synchronously and, if
  it matches an armed+bound recorder, immediately pushed to
  `rec.samples` and broadcast as `recording_sample` — no rate limiting.
- Decimation only ever happens AFTERWARD, once, at finalize time
  (`resampleToPoints` in `server/curve.js`, see "Resampling fidelity"
  below) — this was already true before this pass and remains true.

**Verified by direct test**, not just code inspection: a simulated WS
client sent 51 CC messages over ~250ms during an armed recording pass and
all 51 arrived as individual `recording_sample` broadcasts server-side —
confirmed 1:1, no coalescing. The real-world capture-rate ceiling is
therefore the MIDI hardware's own message rate (typically every few ms
per moving control), exactly as before — no changes were needed here,
this section documents confirmation of the existing design, not a fix.

## Resampling fidelity (recorded curve vs. live performance)

Mauricio flagged that the final SAVED curve after a recording pass looked
noticeably coarser/more linear than the live on-screen redraw during
recording (which, per the section above, already reflects every raw
sample) — because `resampleToPoints`'s original tolerance collapsed a
smooth fader move down to very few points.

**Measured with the original epsilon** (`0.5%` of the track's value
range, used for `finalizeRecorders`'s resample call): a synthetic 5-second
eased fader sweep (0→127), sampled at 200Hz (1001 raw samples, comparable
to real MIDI CC traffic during a slow smooth move), resampled down to
just **2 points** — i.e. ~0.4 points/second — with a **maximum deviation
of ~13.6 units** (on a 0–127 scale) between the resampled curve and the
nearest original raw sample at any given time. That's a real, visible
loss of the performed shape, matching the complaint.

**Fix**: tightened the resampling epsilon in `finalizeRecorders()`
(`server/index.js`) from `0.5%` of the track's value range down to
`0.03%`. On the same synthetic test: **~27 points** (~5.4 points/second),
**maximum deviation ~1.0 unit** — over 13x more faithful to the original
performed gesture, while still comfortably mouse-editable afterward (5
points/sec is nowhere near "hundreds of overlapping draggable points";
it's a clean, inspectable handful per second of recorded motion).

**`ease` vs `linear` segments**: tried defaulting resampled segments to
`'ease'` interpolation instead of `'linear'`, hypothesizing fewer points
could achieve the same fidelity for a naturally-eased human fader move.
At a comparable point count/epsilon, `'ease'` did **not** reduce max
deviation versus `'linear'` — the simplification algorithm
(`resampleToPoints`'s Douglas-Peucker-style greedy error bound) measures
error against a straight-line segment, so the points it chooses to keep
aren't necessarily well-placed for an eased reconstruction between them.
Rather than add complexity for no measured benefit, **recorded segments
still default to `'linear'`** (mouse-drawn points are unaffected either
way — they already default to whatever interp the user picks in the
point editor). Mauricio can still manually set a specific segment to
`'ease'` afterward via the point editor if a particular stretch of a
recorded curve would benefit from it.

This is a deliberate fidelity-over-editability tradeoff, landed
specifically because Mauricio's complaint was "too coarse," not "too
dense" — if ~5 points/sec ever turns out to still feel too sparse (or too
dense) for a specific kind of gesture, the single knob to turn is the
`0.0003` fraction in `finalizeRecorders()`'s `resampleToPoints(...,
{ epsilon: (rec.max - rec.min) * 0.0003 })` call.

**Verified the punch-mode splice still works correctly with the denser
output**: re-ran the punch-recording merge test (see "Punch-in/out
recording" below) with the new epsilon — pre-existing points outside
`[punchIn, punchOut)` remained byte-identical, and the windowed region was
replaced with the new (now denser) resampled points, confirming
`splicePoints()` doesn't care how many points come out of
`resampleToPoints`, only where they fall in time.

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
  `audios/YASI speaker 1 voices Olga_lite 1MIX2_SPEAKER 1 VOICES.wav`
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
