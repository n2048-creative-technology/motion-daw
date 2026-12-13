# Servo Web DAW

**[🎛 Try the live demo](https://n2048-creative-technology.github.io/motion-daw/demo/)**
— runs entirely in your browser (static GitHub Pages build, placeholder
audio + sample automation data, nothing saved). See "Live demo" below.

Browser-based, multitrack DAW-style GUI for choreographing servo motion
automation synced to multichannel audio, driving real ESP32 "Master"
hardware over the existing serial protocol, with MIDI-controller-driven
live automation recording. Companion app for the
[servo-motion-controller](https://github.com/n2048-creative-technology/servo-motion-controller)
firmware/hardware project — this app choreographs the motion, that repo
is what actually drives the servos.

## Scope

Choreograph **physical servo motion** — pan/tilt heads, gates, pulses —
in lockstep with a **multichannel audio piece**, the same way a video
editor lines up cuts to a soundtrack, except the "cuts" are motor
positions driven out over a serial link to real ESP32 hardware. Not a
general-purpose audio DAW: no mixing/EQ/effects chain, and audio tracks
exist as a *timing reference* for the motion automation, not a mix to
be produced. Runs **headless on a Raspberry Pi 5** at the installation
site, reachable from any browser (laptop, iPad, phone) for remote
editing/monitoring.

## Features

- **Multitrack timeline** — any number of audio tracks (multiple
  waveform clips each) alongside motion/automation tracks (own
  min/max range, color, editable curve), scrollable/zoomable canvas
  timeline with a shared playhead. On an iPad, drag with two fingers
  anywhere over the tracks to scroll in any direction; pinch with the
  fingers side by side to zoom time, one above the other to change
  track height.
- **Sample-locked audio playback** via the Web Audio API — every
  clip scheduled against one shared `AudioContext`.
- **Point-and-click curve editing** — drag to add/move points,
  double-click/tap to open an exact editor, marquee-select, ease
  (default for new points)/linear/step interpolation; recorded
  automation is stored as linear.
- **Markers** — labelled time flags on any track (audio or motion):
  add one with the toolbar's **⚑ Marker** button (pick the track, label
  and time — the easy way on an iPad), the track dialog's **＋ Marker at
  playhead**, **M** (adds one right under the mouse; over a track's
  name, at the playhead), or a double-click on an audio lane. Click a
  marker to jump there, drag it (mouse or touch) to move it, other GUIs
  following live; double-click / double-tap it to rename, set an exact
  time or delete it.
- **Live MIDI-fader recording** — bind a controller to a track
  (Learn MIDI), arm + record: moving the fader during playback writes
  new automation in real time, tape-style (only the span actually
  played over gets replaced). Works identically with an on-screen
  touch/mouse fader, no hardware required.
- **MIDI Map** — link controller knobs, faders and buttons to the
  transport (play/stop, play, pause, stop, record, start, end), a jog
  knob or jog buttons, and each motion track's fader, Enabled and Rec.
  Press **🎛 MIDI Map**, click a control (or its row in the panel),
  then move or press the control on the controller; badges show what's
  linked. Transport and track switches are saved in
  `projects/controller-map.json`, so they work in every project; a
  fader is the track's own MIDI binding.
- **Punch-in/out recording** with adjustable pre-roll.
- **Hardware output** — motion tracks assigned to a node/axis on the
  real ESP32 rig, driven live over serial during playback. The track
  dialog's **Hardware node** list shows the Nodes the connected Master
  reports (`{"cmd":"list"}`, polled every 2 s): online/offline, actual
  x/y and light state, and which other tracks already use each one.
  Also "All nodes (broadcast)" and "Other node id…" for linking a Node
  that isn't connected yet.
- **Relay (light) tracks are on/off** — set a track's axis to `relay`
  and it switches the Node's light on D7. Its values are exactly 1 (on)
  and 0 (off), held from each point to the next, and its mixer fader
  becomes an **ON/OFF** switch (tap to flip; a hardware controller counts
  as on in the upper half of its travel). Drawn, dragged and recorded
  points snap to 0/1, and the server enforces it on every load and save,
  so older relay data is split at the middle of its old Min–Max. A move
  carrying only the relay (a Node used just as a light) gets that Node's
  last-sent — or last-reported — angle added, because Master firmware
  before servo-motion-controller's relay-only change rejects a move with
  no `x`/`y`.
- **Multichannel hardware audio output** — the server enumerates real
  ALSA audio interfaces (channel counts probed live) and each audio
  track maps to one real output channel on the selected device; the
  headless installation service mixes and plays every mapped track
  through the actual hardware, synced to the motion loop — not just
  audio-through-the-browser.
- **Where the sound plays (🔊)** — one project setting, shared by every
  GUI, chosen in the transport bar's 🔊 dropdown (in the ☰ menu on a
  phone) or under Service → Audio output; both show the same list:
  - **This browser — mono mix** (first entry, the default for a new
    project): the GUI in control (the one that pressed Play, or last
    moved the playhead) plays a mono mix of all tracks; every other open
    GUI and the server stay silent. Use this when the GUI runs on a
    remote device. The playback service runs motion only.
  - **A server output** (sound-server sink or `hw:` device): pressing
    Play plays the project on the server's sound card, each track on its
    assigned channel (track ✎ → Output channel), following
    play/pause/seek, and the browsers stay silent. Switching a project
    to a server output gives unmapped tracks channels 1, 2, … (wrapping)
    so nothing is silently unmapped; new tracks get the next channel.
    Changing the output or a channel mid-play re-renders and rejoins at
    the current position. While the playback service runs it owns the
    output (and the motors).
- **Project save/load, snapshots + revert, export/import** as a
  single self-contained bundle (JSON + every audio file).
- **Responsive**: laptop, iPad, and phone (portrait/landscape, with a
  collapsing hamburger menu) are all first-class, not an afterthought.
- **Real-time multi-GUI sync (mixer-style)** — the server holds all
  state; every open GUI (laptop, iPad, phone, extra tabs) is a live view
  of it, like a digital mixer's web remote. Changes in one show up in
  all the others within tens of milliseconds:
  - transport: Play/Stop/seek/jog anywhere moves every GUI (and its
    browser audio); the GUI that pressed Play is the clock, the others
    follow and correct drift; a GUI opened mid-playback joins in place
  - every edit (points, clips, tracks, names, ranges, hardware targets,
    output device, add/delete/reorder, snapshot revert) — the server
    broadcasts the saved project after each change; a point or clip
    being dragged is streamed live while it moves
  - fader moves, recording (live curve), the Record button, the punch
    range + pre-roll, the open project (all GUIs follow it; switching
    project starts the transport at 0), the project list, serial and
    playback-service status
  - view state (zoom, scroll, selection, open dialogs) stays per device.
  Remote updates are held back while you're mid-gesture or saving, so
  nothing jumps under your finger.

## Screenshots

**Main timeline** — audio waveforms, motion automation curves,
markers, the 🔊 sound-output choice, connected ESP32 Master, mixer:

<img src="images/timeline-overview.png" alt="Servo Web DAW main timeline: audio waveforms, motion automation curves with markers, the audio output dropdown set to This browser, and the mixer panel" width="800">

**Editing a motion track** — name/color/range, markers, Learn MIDI, and
the hardware node list as the Master reports it:

<img src="images/edit-track-modal.png" alt="Edit track modal: name, color, Marker at playhead, min/max range, Learn MIDI, hardware node dropdown showing Node 1 online with its position and which tracks use it, axis" width="700">

**Project loading** — animated dial + a real decode-progress bar:

<img src="images/loading-overlay.png" alt="Loading overlay with animated dial, status text, and progress bar" width="500">

**Phone** (portrait, and landscape with the hamburger menu open):

<img src="images/mobile-phone-portrait.png" alt="Phone portrait view: compact toolbar, track heads with Rec/Enabled, mixer panel" width="320"> <img src="images/mobile-hamburger-menu.png" alt="Phone landscape: open hamburger menu with toolbar controls stacked" width="320">

**iPad landscape** — full desktop-style layout:

<img src="images/ipad-landscape.png" alt="iPad landscape view: full timeline and toolbar, same layout as desktop" width="700">

## Live demo

GitHub Pages only serves static files — no Node process, so no real
backend/WebSocket/serial. `demo/` is a snapshot of `frontend/` plus
`demo/js/demo-shim.js`, which intercepts every `/api/*` call and
replaces `window.WebSocket` with an in-browser port of the server's
own transport/recording logic, both running against an in-memory
sample project instead of a real backend. The real frontend code is
unmodified and has no idea it isn't talking to a server.

**Genuinely works, not mocked**: timeline browsing, playback in sync
with the motion curves (in the browser — "This browser — mono mix" is
the only sound output), live MIDI-fader recording (arm + record +
play, via a real controller or the on-screen fader), punch-in/out,
dragging/editing/deleting automation points, markers (add, drag,
rename, delete), duplicating/moving audio clips, every modal.

**Stubbed, because it needs real hardware/infra**: uploading new audio
files, server audio outputs, serial/hardware output (so the node list
is empty), the headless playback service, and multi-tab sync (each tab
gets its own isolated in-memory project). Nothing fails silently —
unhandled calls log a console warning.

**Nothing is saved** — all edits live only in that tab's memory and
reset on reload. Run `bash demo/build-demo.sh` after changing anything
under `frontend/` to resync the demo (idempotent), and give a new
`/api` route a counterpart in `demo/js/demo-shim.js` — then open the
demo with the browser console showing: a `[demo-shim] unhandled API
call` warning means a route is missing.

## Running it

```bash
cd web-daw
npm install
npm start        # node server/index.js
```

Starts HTTP on `7890` and, when `certs/tailscale.crt` + `certs/tailscale.key`
exist, HTTPS on `7891`. `deploy/install.sh` creates a self-signed pair there
if there is none; a `tailscale cert` pair works too. Use the HTTPS URL if you
need Web MIDI input from a remote browser (Chrome requires a secure
context) — accept the self-signed certificate warning once per
browser/device.

MIDI is captured **entirely in the browser** via the Web MIDI API
(`frontend/js/midi.js`) — the Node backend has no MIDI library or
hardware access at all.

Multichannel hardware audio output (device enumeration + mixing +
playback) needs `ffmpeg`, `ffprobe`, and `aplay` (alsa-utils) on PATH,
plus `pactl` (pulseaudio-utils) on a system running PipeWire/PulseAudio.
`deploy/install.sh` installs what's missing.
Without them, audio-output-device listing returns empty and the
headless service simply runs motion-only, same as before this feature
existed — no hard failure.

**ESP32 boards:** setting up the Master and Nodes for this app, linking
tracks to them, and troubleshooting are covered in
[docs/hardware-setup.md](docs/hardware-setup.md).

**Connecting the ESP32 Master:** plug it in over USB, then 🎛 MIDI/HW →
⟳ → pick its port → Connect. The server's user needs permission to open
serial ports: on Arch-based systems they belong to the `uucp` group, on
Debian/Raspberry Pi OS to `dialout`. If Connect reports "Permission
denied", run the command it shows (`sudo usermod -aG <group> $USER`),
log out and back in, and restart the server. (A server started from a
login session older than the usermod still lacks the group; to avoid
logging out, run `newgrp <group>` in its terminal and start it from
there.) The port list marks ports
the server can't open. With several ESP32s plugged in (a Master plus a
Node on USB, say), they look alike: the list shows each one's serial
number, and if the board you connected doesn't answer the node-list
request within ~4 s, the GUI warns that it's probably not the Master.

## Testing without hardware: virtual ESP32 + monitor

To check that fader moves and automation really leave this machine over
serial when no ESP32/servos are attached:

```bash
npm run virtual-esp32        # needs socat; monitor at http://localhost:7880
```

It creates a virtual serial cable (socat PTY pair) and plays the Master
board on one end. In the GUI, **🎛 MIDI/HW → refresh → "Virtual ESP32" →
Connect**. The monitor page (also reachable from an iPad at
`http://<host>:7880`) shows, per node, the x/y/relay values decoded from
the serial lines that actually arrived, with 15 s history, moves/s, the
raw line log, and checks for the usual reasons nothing arrives (not
connected, no project open, transport stopped, tracks with no hardware
target or muted). It answers the node list like the real Master
(`{id, x, y, relay, age_ms}`). Options: `--nodes 1,2,3`, `--offline 3`
(listed but not heard from lately), `--port`, `--server`.

What gets sent: while playing, every motion track with a hardware target
(node + axis, set in the track's edit dialog) at 20 moves/s per node;
while recording, armed tracks follow the live fader; while stopped or
paused, dragging a bound fader sends its value directly.

## Running as a boot service (systemd)

The server keeps its own state, so no GUI is needed after a restart or a
power cut:

- **The ESP32 Master is part of the project.** Connect (🎛 MIDI/HW) saves
  the board in the open project, as its stable `/dev/serial/by-id/…` name
  (`ttyACM` numbers follow plug-in order). Opening that project or starting
  the service on it connects to it; while it's unplugged the server waits
  and connects as soon as it appears (checked every 3 s). Disconnect pauses
  that until you connect again. The project's audio output is saved the
  same way.
- **The playback service keeps its state.** Start/Stop (⚙ Service) are
  saved in `projects/service.json`; a server that starts while the service
  was running resumes it, Master and audio included.

What's left is starting the server itself at boot. One script does it,
permissions included:

```bash
# stop a server started with npm start first (Ctrl+C), then:
sudo bash deploy/install.sh
```

It installs what's missing (Node.js ≥ 18, ffmpeg, alsa-utils, pactl), runs
`npm ci`, puts the account you ran `sudo` from in the serial-port group
(`dialout` on Raspberry Pi OS/Debian, `uucp` on Arch) and in `audio`,
makes `projects/` writable for it, writes and enables
`/etc/systemd/system/servo-web-daw.service`, starts it, and checks that it
answers. The service starts at boot with nobody logged in, restarts if it
crashes, and needs no reboot or re-login for the new groups. Run the
script again after a `git pull`. It's safe to repeat and keeps any
`AUTOSTART_*` override you enabled. Options: `--user NAME` (run as another
account), `--port N`, `--dry-run`, `--uninstall`.

**Setting up a Raspberry Pi 5 from a blank SD card**, with what each
permission is for and how to set them by hand, is covered step by step in
[docs/install-raspberry-pi.md](docs/install-raspberry-pi.md).

**The Pi as its own WiFi network:** `sudo bash
deploy/install-access-point.sh` makes it an access point whose sign-in page
leads to the DAW over HTTPS, with internet through ethernet when that's
plugged in. See [docs/access-point.md](docs/access-point.md).

`AUTOSTART_PROJECT_ID` and `AUTOSTART_SERIAL_PORT` in the unit are
optional overrides: they force a project to loop and a port to use on
every start, whatever was saved. Leave them out to use the saved state.
A wrong project id or port logs an error and leaves the server working,
so you can fix it from the GUI. To set one, uncomment it with `sudo
systemctl edit --full servo-web-daw`, then `sudo systemctl restart
servo-web-daw`.

```bash
systemctl status servo-web-daw
curl localhost:7890/api/playback-service/status   # "running": true
journalctl -u servo-web-daw -f
```

**Without root (a desktop or laptop you log in to):** `bash
deploy/install-user-service.sh` runs it as a systemd *user* service
instead, plus `sudo loginctl enable-linger $USER` once to start it at boot.
Its serial group only reaches the service after a **reboot** following the
`usermod` (systemd's user manager keeps the groups it started with). Use
one or the other: `install.sh` disables this user service when it runs.

The authoring GUI still works completely normally while this is
running — opening a browser to `http://<the-pi>:7890` lets you edit
other projects, pick a different one to loop live (Service modal →
Stop, pick another project, Start), or just watch the installation's
live transport position, same as always. The ⚙ Service status updates
live in every GUI (position, loop count, and the audio state, with
the reason if the audio output fails). While the service runs it owns
the motors and the audio output: pressing Play in a GUI then previews
in the browser only, so the motors never get two competing streams.
The service pads the audio mix to the loop length (automation may run
past the end of the audio) so sound and motion loop together.

**Audio output and desktop sound servers:** the service plays audio
by opening an ALSA `hw:C,D` device exclusively. On a machine that also
runs PipeWire/PulseAudio (any desktop session), that would make the
sound server lose its output for every other app, including the
browser tab, which then plays silently. So any `hw:` device on a card
a sound server owns is shown as "in use by pipewire" and can't be
selected; a project already set to one plays through the sound
server's output for that same card instead. A card that's busy when
the list is read shows its last known channel count, marked "in use". Pick a **Sound server** output instead: every PipeWire/Pulse
sink is listed (e.g. "Built-in Audio Analog Stereo", HDMI or USB
interfaces with their real channel counts), plus **PipeWire default
output**, which follows whatever the desktop's default is. A
headless Pi with no sound server lists and uses `hw:` devices directly,
as before. If desktop audio has already vanished (only a virtual sink
like "GNOME Network Displays" left), `systemctl --user restart
wireplumber` brings the real output back. Setting up a 7.1 USB card this
way is covered in
[docs/install-raspberry-pi.md](docs/install-raspberry-pi.md#71-usb-interface-on-a-desktop-system).

## Directory layout

```
web-daw/
  server/              Express + ws + serialport backend
    index.js             REST API + WebSocket + transport engine
    protocol.js          serial-protocol encode/decode
    serial-link.js       serialport wrapper
    curve.js             curve evaluation, MIDI-sample resampling, punch-splice
    playback-service.js  headless loop-playback (installation runtime)
    audio-devices.js     real ALSA hardware output device enumeration
    audio-player.js      multichannel mixdown + ALSA playback for the installation service
    project-store.js     JSON persistence + snapshot/revert + CSV export
  frontend/            static frontend, no build step
    js/api.js, ws.js, audio-engine.js, waveform.js, midi.js, timeline.js, mixer.js, app.js
  demo/                static GitHub Pages build (see "Live demo" above)
  deploy/              install.sh: one-step boot-service installer (see "Running as a boot service" above)
                       install-access-point.sh + captive-portal.js: the Pi as a WiFi access point (docs/access-point.md)
  projects/            per-project JSON + copied audio files
  certs/               self-signed HTTPS cert for Web MIDI
  test/                protocol unit tests
```
