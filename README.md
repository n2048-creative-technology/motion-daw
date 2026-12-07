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

## Data model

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
      "markers": [{ "id": "uuid", "time": 12.34, "label": "string" }]
    }
  ],
  "motionTracks": [           // max 8 (same cap as audio tracks)
    {
      "id": "uuid", "name": "string", "color": "#hex",
      "min": 0, "max": 270,           // automation value range; maps to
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

## Serial protocol subset implemented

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
    index.js            REST API + WebSocket + transport engine
    protocol.js          pure serial-protocol encode/decode (no I/O)
    serial-link.js       real serialport wrapper using protocol.js
    curve.js             point-curve evaluation + MIDI-sample resampling
    project-store.js     JSON project persistence on disk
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
