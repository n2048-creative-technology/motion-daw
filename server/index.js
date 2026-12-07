'use strict';
/**
 * Servo Web DAW backend.
 *
 * Responsibilities:
 *  - REST API for project CRUD, audio file upload/replace, serial port
 *    list/connect, MIDI device list/rescan/learn.
 *  - WebSocket for: transport state broadcast (play/pause/stop/position),
 *    live MIDI CC meter feed, live recording progress, node-list/hardware
 *    status push.
 *  - Serial link to a Master ESP32 board (server/serial-link.js) driving
 *    real servo hardware via server/protocol.js.
 *  - MIDI hub (server/midi.js) for learn-mode + live recording capture.
 *
 * Binds to 0.0.0.0 so it's reachable over Tailscale, not just localhost.
 */

const express = require('express');
const http = require('http');
const https = require('https');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const { WebSocketServer } = require('ws');
const { v4: uuidv4 } = require('uuid');

const store = require('./project-store');
const { evaluateCurve, splicePoints, computeMoveCommands } = require('./curve');
// NOTE: resampleToPoints is intentionally NOT imported here anymore — see
// finalizeRecorders() below ("no simplification on finalize" reversal).
// It's left exported from server/curve.js as unused-but-available dead code
// in case a future pass wants an opt-in simplify/export step.
const { SerialLink } = require('./serial-link');
const { PlaybackService } = require('./playback-service');

const PORT = process.env.PORT ? Number(process.env.PORT) : 7890;
const HTTPS_PORT = process.env.HTTPS_PORT ? Number(process.env.HTTPS_PORT) : 7891;
const HOST = '0.0.0.0';

/*
 * MIDI input architecture: MIDI is captured in the BROWSER via the Web MIDI
 * API (navigator.requestMIDIAccess()), NOT on this Node backend. The
 * backend has no MIDI library/hardware access at all — it only receives
 * already-decoded CC messages from the frontend over the WebSocket
 * ('midi_cc' messages, see handleWsMessage below) and rebroadcasts/records
 * them. This is deliberate: Mauricio's USB-MIDI controller (nanoKONTROL,
 * AKAI MidiMix, etc.) is plugged into HIS remote machine, not this dev
 * server, so only browser-side Web MIDI running on his machine can see it.
 */

const app = express();
app.use(express.json({ limit: '2mb' }));

// ---------------------------------------------------------------------------
// Static frontend + audio file serving
// ---------------------------------------------------------------------------
const FRONTEND_DIR = path.join(__dirname, '..', 'frontend');
app.use('/', express.static(FRONTEND_DIR));
app.use('/audio', express.static(store.AUDIO_DIR));

// ---------------------------------------------------------------------------
// Project REST API
// ---------------------------------------------------------------------------
app.get('/api/projects', (req, res) => {
  res.json(store.listProjects());
});

app.post('/api/projects', (req, res) => {
  const doc = store.createProject(req.body && req.body.name);
  res.json(doc);
});

app.get('/api/projects/:id', (req, res) => {
  const doc = store.loadProject(req.params.id);
  if (!doc) return res.status(404).json({ error: 'not found' });
  res.json(doc);
});

app.put('/api/projects/:id', (req, res) => {
  const existing = store.loadProject(req.params.id);
  if (!existing) return res.status(404).json({ error: 'not found' });
  const doc = { ...req.body, id: req.params.id, createdAt: existing.createdAt };
  store.saveProject(doc);
  res.json(doc);
});

app.delete('/api/projects/:id', (req, res) => {
  // If the playback-service is currently looping THIS project, auto-stop
  // it first rather than deleting the file out from under an active
  // loop (which would otherwise leave the service referencing a
  // now-missing project on its next tick/status call).
  if (playbackService.status().projectId === req.params.id) {
    playbackService.stop();
  }
  store.deleteProject(req.params.id);
  res.json({ ok: true });
});

app.post('/api/projects/:id/rename', (req, res) => {
  const doc = store.loadProject(req.params.id);
  if (!doc) return res.status(404).json({ error: 'not found' });
  doc.name = req.body.name;
  store.saveProject(doc);
  res.json(doc);
});

// ---- Version snapshot (manual "Save") + revert ----
// Live project JSON is now autosaved continuously by every mutation
// endpoint below (each already calls store.saveProject()) — there is no
// "unsaved changes" state for the live doc. The manual Save button
// instead creates/overwrites a single frozen snapshot slot the user can
// revert to later; see README "Autosave + snapshot/revert".
app.post('/api/projects/:id/snapshot', (req, res) => {
  const doc = store.loadProject(req.params.id);
  if (!doc) return res.status(404).json({ error: 'not found' });
  const snap = store.saveSnapshot(doc);
  res.json({ ok: true, snapshotAt: snap.snapshotAt });
});

app.get('/api/projects/:id/snapshot/status', (req, res) => {
  res.json({ hasSnapshot: store.hasSnapshot(req.params.id) });
});

app.post('/api/projects/:id/revert', (req, res) => {
  try {
    const restored = store.revertToSnapshot(req.params.id);
    broadcast({ type: 'project_reverted', projectId: req.params.id });
    res.json(restored);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// ---- Audio tracks ----

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 500 * 1024 * 1024 } });

app.post('/api/projects/:id/audio-tracks', upload.single('file'), (req, res) => {
  const doc = store.loadProject(req.params.id);
  if (!doc) return res.status(404).json({ error: 'not found' });
  try {
    let fileName = null;
    if (req.file) {
      const dir = store.projectAudioDir(doc.id);
      const trackIdForFile = uuidv4();
      fileName = `${trackIdForFile}-${sanitizeFilename(req.file.originalname)}`;
      fs.writeFileSync(path.join(dir, fileName), req.file.buffer);
    }
    const track = store.addAudioTrack(doc, { name: req.body.name, color: req.body.color, fileName });
    store.saveProject(doc);
    res.json(track);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/projects/:id/audio-tracks/:trackId/replace', upload.single('file'), (req, res) => {
  const doc = store.loadProject(req.params.id);
  if (!doc) return res.status(404).json({ error: 'not found' });
  try {
    if (!req.file) return res.status(400).json({ error: 'no file uploaded' });
    const dir = store.projectAudioDir(doc.id);
    const fileName = `${req.params.trackId}-${sanitizeFilename(req.file.originalname)}`;
    fs.writeFileSync(path.join(dir, fileName), req.file.buffer);
    const track = store.replaceAudioTrackFile(doc, req.params.trackId, fileName);
    store.saveProject(doc);
    res.json(track);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.patch('/api/projects/:id/audio-tracks/:trackId', (req, res) => {
  const doc = store.loadProject(req.params.id);
  if (!doc) return res.status(404).json({ error: 'not found' });
  try {
    const track = store.findAudioTrack(doc, req.params.trackId);
    Object.assign(track, pick(req.body, ['name', 'color', 'muted']));
    store.saveProject(doc);
    res.json(track);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/projects/:id/audio-tracks/:trackId/markers', (req, res) => {
  const doc = store.loadProject(req.params.id);
  if (!doc) return res.status(404).json({ error: 'not found' });
  try {
    const track = store.findAudioTrack(doc, req.params.trackId);
    const marker = { id: uuidv4(), time: req.body.time, label: req.body.label || '' };
    track.markers.push(marker);
    store.saveProject(doc);
    res.json(marker);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.delete('/api/projects/:id/audio-tracks/:trackId/markers/:markerId', (req, res) => {
  const doc = store.loadProject(req.params.id);
  if (!doc) return res.status(404).json({ error: 'not found' });
  const track = store.findAudioTrack(doc, req.params.trackId);
  track.markers = track.markers.filter((m) => m.id !== req.params.markerId);
  store.saveProject(doc);
  res.json({ ok: true });
});

// ---- Motion tracks ----

app.post('/api/projects/:id/motion-tracks', (req, res) => {
  const doc = store.loadProject(req.params.id);
  if (!doc) return res.status(404).json({ error: 'not found' });
  try {
    const track = store.addMotionTrack(doc, req.body || {});
    store.saveProject(doc);
    res.json(track);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.patch('/api/projects/:id/motion-tracks/:trackId', (req, res) => {
  const doc = store.loadProject(req.params.id);
  if (!doc) return res.status(404).json({ error: 'not found' });
  try {
    const track = store.findMotionTrack(doc, req.params.trackId);
    Object.assign(track, pick(req.body, ['name', 'color', 'min', 'max', 'showAsFader', 'hardwareTarget', 'midiBinding', 'armed', 'muted']));
    store.saveProject(doc);
    res.json(track);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.delete('/api/projects/:id/motion-tracks/:trackId', (req, res) => {
  const doc = store.loadProject(req.params.id);
  if (!doc) return res.status(404).json({ error: 'not found' });
  doc.motionTracks = doc.motionTracks.filter((t) => t.id !== req.params.trackId);
  store.saveProject(doc);
  res.json({ ok: true });
});

app.post('/api/projects/:id/motion-tracks/:trackId/markers', (req, res) => {
  const doc = store.loadProject(req.params.id);
  if (!doc) return res.status(404).json({ error: 'not found' });
  const track = store.findMotionTrack(doc, req.params.trackId);
  const marker = { id: uuidv4(), time: req.body.time, label: req.body.label || '' };
  track.markers.push(marker);
  store.saveProject(doc);
  res.json(marker);
});

// ---- Curve editing (mouse point authoring) ----

app.post('/api/projects/:id/motion-tracks/:trackId/points', (req, res) => {
  const doc = store.loadProject(req.params.id);
  if (!doc) return res.status(404).json({ error: 'not found' });
  try {
    const track = store.findMotionTrack(doc, req.params.trackId);
    const point = {
      id: uuidv4(),
      t: Number(req.body.t),
      v: Number(req.body.v),
      interp: req.body.interp || track.curve.defaultInterp || 'linear',
    };
    track.curve.points.push(point);
    track.curve.points.sort((a, b) => a.t - b.t);
    store.saveProject(doc);
    res.json(point);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.patch('/api/projects/:id/motion-tracks/:trackId/points/:pointId', (req, res) => {
  const doc = store.loadProject(req.params.id);
  if (!doc) return res.status(404).json({ error: 'not found' });
  try {
    const track = store.findMotionTrack(doc, req.params.trackId);
    const point = track.curve.points.find((p) => p.id === req.params.pointId);
    if (!point) return res.status(404).json({ error: 'point not found' });
    if (req.body.t !== undefined) point.t = Number(req.body.t);
    if (req.body.v !== undefined) point.v = Number(req.body.v);
    if (req.body.interp !== undefined) point.interp = req.body.interp;
    track.curve.points.sort((a, b) => a.t - b.t);
    store.saveProject(doc);
    res.json(point);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.delete('/api/projects/:id/motion-tracks/:trackId/points/:pointId', (req, res) => {
  const doc = store.loadProject(req.params.id);
  if (!doc) return res.status(404).json({ error: 'not found' });
  const track = store.findMotionTrack(doc, req.params.trackId);
  track.curve.points = track.curve.points.filter((p) => p.id !== req.params.pointId);
  store.saveProject(doc);
  res.json({ ok: true });
});

// replace the whole points array at once (used after a recorded pass is resampled, or bulk drag-edit commit)
app.put('/api/projects/:id/motion-tracks/:trackId/curve', (req, res) => {
  const doc = store.loadProject(req.params.id);
  if (!doc) return res.status(404).json({ error: 'not found' });
  try {
    const track = store.findMotionTrack(doc, req.params.trackId);
    track.curve.points = (req.body.points || []).slice().sort((a, b) => a.t - b.t);
    if (req.body.defaultInterp) track.curve.defaultInterp = req.body.defaultInterp;
    store.saveProject(doc);
    res.json(track.curve);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// ---------------------------------------------------------------------------
// Serial (hardware) REST API
// ---------------------------------------------------------------------------
const serialLink = new SerialLink();
const nodeTable = new Map(); // nodeId -> {x,y,relay,age_ms,lastSeen}

// ---------------------------------------------------------------------------
// Playback service: headless loop-playback of ONE chosen project's motion
// automation, for the installation-runtime use case (distinct from the
// authoring GUI's normal editing transport below). See
// server/playback-service.js for the full design writeup + explicit
// scope assumptions (motion-only, no audio-out). Shares the SAME
// serialLink connection as the editing GUI's serial port UI — only one
// of {editing-transport serial ticker, playback-service} should
// realistically be actively driving real hardware at once, but nothing
// technically prevents both existing; they don't share mutable state
// with each other (playback-service.js never touches `transport`).
// ---------------------------------------------------------------------------
const playbackService = new PlaybackService(serialLink);

app.post('/api/playback-service/start', (req, res) => {
  try {
    const doc = store.loadProject(req.body.projectId);
    if (!doc) return res.status(404).json({ error: 'project not found' });
    playbackService.start(req.body.projectId);
    res.json(playbackService.status());
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/playback-service/stop', (req, res) => {
  playbackService.stop();
  res.json(playbackService.status());
});

app.get('/api/playback-service/status', (req, res) => {
  res.json(playbackService.status());
});

app.get('/api/serial/ports', async (req, res) => {
  try {
    res.json(await SerialLink.listPorts());
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/serial/connect', async (req, res) => {
  try {
    await serialLink.connect(req.body.path);
    res.json({ ok: true, path: req.body.path });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.post('/api/serial/disconnect', async (req, res) => {
  await serialLink.disconnect();
  res.json({ ok: true });
});

app.get('/api/serial/status', (req, res) => {
  res.json({ connected: serialLink.isOpen, path: serialLink.path, nodes: [...nodeTable.values()] });
});

app.post('/api/serial/move', (req, res) => {
  try {
    const line = serialLink.move(req.body);
    res.json({ ok: true, sent: line.trim() });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.post('/api/serial/list', (req, res) => {
  try {
    serialLink.list();
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

serialLink.on('line', (parsed) => {
  if (parsed.kind === 'nodes') {
    for (const n of parsed.nodes) nodeTable.set(n.id, { ...n, lastSeen: Date.now() });
    broadcast({ type: 'nodes', nodes: parsed.nodes });
  } else {
    broadcast({ type: 'serial_reply', reply: parsed });
  }
});
serialLink.on('error', (err) => broadcast({ type: 'serial_error', error: String(err) }));
serialLink.on('open', (p) => broadcast({ type: 'serial_open', path: p }));
serialLink.on('close', () => broadcast({ type: 'serial_close' }));

// periodically poll node list when connected (every 2s) for the UI
setInterval(() => {
  if (serialLink.isOpen) {
    try { serialLink.list(); } catch (e) { /* ignore */ }
  }
}, 2000);

// ---------------------------------------------------------------------------
// MIDI: browser-side Web MIDI API feeds decoded CC messages to the backend
// over WebSocket ('midi_cc' message type, handled in handleWsMessage below).
// There is no server-side MIDI library — this REST surface only tracks
// learn-arm state (and transport's active recorders) so the WS handler can
// act on incoming CC messages.
// ---------------------------------------------------------------------------

// learn-mode state: when armed, the next CC received from ANY connected
// browser is captured as the binding for the given motion track. GENERIC /
// controller-agnostic: binds on whatever {device, channel, controller}
// combination arrives, with zero branching on controller identity — works
// identically for a Korg nanoKONTROL2, an AKAI MidiMix, or anything else.
let learnArmed = null; // { projectId, trackId }

app.post('/api/midi/learn/arm', (req, res) => {
  learnArmed = { projectId: req.body.projectId, trackId: req.body.trackId };
  res.json({ ok: true, armed: learnArmed });
});

app.post('/api/midi/learn/cancel', (req, res) => {
  learnArmed = null;
  res.json({ ok: true });
});

// Last-known raw CC value (0-127) per MIDI binding (device+channel+
// controller), updated on EVERY incoming CC regardless of recording
// state — in-memory only, does NOT survive a server restart (no need:
// it's just a convenience to avoid a snap/jump at the start of a
// recording pass, not canonical data). Used to gap-fill the period
// between a recording pass starting and the first real CC message this
// pass actually receives from that control — see handleIncomingMidiCc
// below and README "Recording gap-fill" section.
const lastKnownMidiValue = new Map(); // "device||channel||controller" -> raw 0-127 value
function bindingKey(b) { return `${b.device}||${b.channel}||${b.controller}`; }

function handleIncomingMidiCc(msg) {
  // msg: { device, channel, controller, value, t } — already decoded by the
  // browser's Web MIDI API in frontend/js/midi.js, forwarded verbatim here.
  broadcast({ type: 'midi_cc', ...msg });
  lastKnownMidiValue.set(bindingKey(msg), msg.value);

  if (learnArmed) {
    const doc = store.loadProject(learnArmed.projectId);
    if (doc) {
      try {
        const track = store.findMotionTrack(doc, learnArmed.trackId);
        track.midiBinding = { device: msg.device, channel: msg.channel, controller: msg.controller };
        store.saveProject(doc);
        broadcast({ type: 'midi_learned', projectId: doc.id, trackId: track.id, binding: track.midiBinding });
      } catch (e) { /* track vanished, ignore */ }
    }
    learnArmed = null;
  }

  // live recording capture: if this CC's device/channel/controller matches
  // an armed-and-recording motion track's binding, append a raw sample —
  // UNLESS a punch window is active and the current transport position is
  // outside [punchIn, punchOut). During pre-roll (before punchIn) and at/
  // after punchOut, audio/transport keep running but capture is skipped.
  const t = transport.position + (Date.now() - transport.playStartedAtMs) / 1000;
  const punchActive = transport.punchIn !== null && transport.punchOut !== null;
  const withinPunch = !punchActive || (t >= transport.punchIn && t < transport.punchOut);
  const nowMs = Date.now();
  for (const rec of transport.activeRecorders.values()) {
    if (
      rec.binding &&
      rec.binding.device === msg.device &&
      rec.binding.channel === msg.channel &&
      rec.binding.controller === msg.controller
    ) {
      if (!withinPunch) continue; // pre-roll or past punch-out: no capture, but keep running
      // ---- 30 samples/sec capture cap (per track, per recording pass) ----
      // With up to 8 motion tracks recording simultaneously, forwarding
      // every raw hardware MIDI message straight into rec.samples (and
      // broadcasting a 'recording_sample' WS message for each one, which
      // drives a frontend canvas redraw per message — see app.js's
      // Ws.on('recording_sample')) made the browser UI "super slow": 8
      // tracks x an uncapped hardware rate (some controllers send CC
      // continuously, well over 200/sec while a fader is in motion) meant
      // potentially 1000+ redraw/WS events per second in aggregate. This
      // throttle is applied HERE, at the exact point samples are accepted
      // for recording/live-redraw purposes — the earliest point in the
      // pipeline where it's unambiguous which recorder+pass a sample
      // belongs to (letting us throttle per-track independently), and
      // because throttling here ALSO caps the 'recording_sample' broadcast
      // volume for free (no separate broadcast-side throttle needed) and
      // the per-sample curve redraw it drives on the frontend — the two
      // things actually causing the slowdown. The live MIDI meter path
      // (broadcast({type:'midi_cc',...}) above, feeding Mixer.setValue) is
      // NOT throttled: it's cheap (one fader DOM/canvas update, not a
      // full curve redraw) and was not implicated in the reported
      // slowdown, so it's left at full hardware rate for maximum meter
      // responsiveness. 30/sec means one accepted sample every ~33.3ms;
      // anything arriving sooner is simply dropped for capture purposes
      // (the physical fader keeps moving in reality — we're just
      // sampling it at a fixed cadence instead of raw MIDI rate).
      const SAMPLE_INTERVAL_MS = 1000 / 30;
      if (rec.lastAcceptedAtMs !== null && (nowMs - rec.lastAcceptedAtMs) < SAMPLE_INTERVAL_MS) {
        continue;
      }
      const value = rec.min + (msg.value / 127) * (rec.max - rec.min);
      // Value-based no-op filter (on top of the time-based 30Hz cap above):
      // if the control genuinely hasn't moved since the last ACCEPTED
      // sample, there's nothing new to capture or redraw — skip without
      // even advancing the throttle clock, so the next real movement is
      // judged against the last REAL change, not this no-op tick. This is
      // the low-risk "compress the datastream" improvement from req #2
      // (see README \"Realtime datastream — what was/wasn't done\" for the
      // other options considered and why they weren't adopted).
      if (typeof rec.lastAcceptedValue === 'number' && value === rec.lastAcceptedValue) {
        continue;
      }
      // Gap-fill: before this pass's FIRST real sample for this track, hold
      // flat at the control's last-known position (from any prior
      // interaction — live meter, earlier pass, etc.) rather than leaving
      // old pre-existing curve data dangling in the about-to-be-overwritten
      // window, or snapping from nothing straight to this first real value.
      if (!rec.seeded) {
        rec.seeded = true;
        if (typeof rec.windowStart === 'number' && t > rec.windowStart) {
          const heldValue = rec.gapFillValue !== null && rec.gapFillValue !== undefined
            ? rec.gapFillValue
            : value; // no last-known value AND no prior curve data: hold at this first real value itself (flat zero-length gap)
          rec.samples.push({ t: rec.windowStart, v: heldValue });
          rec.liveValue = heldValue;
          broadcast({ type: 'recording_sample', trackId: rec.trackId, t: rec.windowStart, v: heldValue });
        }
      }
      rec.samples.push({ t, v: value });
      rec.lastAcceptedAtMs = nowMs;
      rec.lastAcceptedValue = value;
      // Latest accepted LIVE sample value, read by startSerialTicker() so
      // real hardware follows this fader gesture in near-real-time WHILE
      // it's being recorded, not just on the next tick after finalize —
      // see README "Live hardware drive during recording".
      rec.liveValue = value;
      broadcast({ type: 'recording_sample', trackId: rec.trackId, t, v: value });
    }
  }
}

// ---------------------------------------------------------------------------
// Transport engine: play/pause/stop/position, drives serial moves + owns
// active MIDI recorders. Frontend's Web Audio engine is the actual audio
// clock; this is the shared source of truth both backend subsystems (serial
// output, MIDI recording) stay locked to via periodic position updates sent
// from the frontend over WS ('transport_position').
// ---------------------------------------------------------------------------
const transport = {
  projectId: null,
  state: 'stopped', // 'stopped' | 'playing' | 'paused' | 'recording'
  position: 0, // seconds
  playStartedAtMs: null, // Date.now() when play/record last (re)started, used to extrapolate
  activeRecorders: new Map(), // trackId -> {trackId, binding, min, max, samples:[{t,v}]}
  serialTickInterval: null,
  // Punch-in/out window for the CURRENT/LAST-armed recording pass, in
  // seconds, or null when no punch segment is set (ordinary full-pass
  // record). Set by the 'arm_record' WS message, cleared by disarm.
  punchIn: null,
  punchOut: null,
  preroll: 2, // seconds, adjustable via arm_record's `preroll` field
};

function currentDoc() {
  return transport.projectId ? store.loadProject(transport.projectId) : null;
}

function startSerialTicker() {
  if (transport.serialTickInterval) return;
  transport.serialTickInterval = setInterval(() => {
    if (transport.state !== 'playing' && transport.state !== 'recording') return;
    const elapsedMs = Date.now() - transport.playStartedAtMs;
    const t = transport.position + elapsedMs / 1000;

    // Punch-out auto-stop: ends the ACTIVE RECORDING specifically once
    // transport position reaches punchOut. Playback/transport position
    // keeps running — only the recording state is disarmed, matching
    // ordinary DAW punch-out behavior (record ends, playback continues).
    if (transport.state === 'recording' && transport.punchOut !== null && t >= transport.punchOut) {
      finalizeRecorders();
      transport.state = 'playing';
      broadcast({ type: 'transport', ...publicTransportState() });
    }

    const doc = currentDoc();
    if (!doc || !serialLink.isOpen) return;
    // group by node id so one move command carries both axes per spec —
    // shared with the headless loop-playback service, see computeMoveCommands.
    // Live-recording override: any track currently in transport.activeRecorders
    // drives hardware from its LATEST ACCEPTED LIVE SAMPLE (rec.liveValue,
    // updated in handleIncomingMidiCc at the throttled 30/sec capture rate)
    // instead of evaluating the (stale, not-yet-updated-by-this-pass)
    // persisted curve — so real servo hardware follows Mauricio's live
    // fader gesture WHILE it's being recorded, not just after finalize.
    // Non-recording tracks are untouched and keep evaluating their curve
    // exactly as before. See README "Live hardware drive during recording".
    const liveOverrides = new Map();
    for (const rec of transport.activeRecorders.values()) {
      if (typeof rec.liveValue === 'number') liveOverrides.set(rec.trackId, rec.liveValue);
    }
    for (const cmd of computeMoveCommands(doc.motionTracks, t, liveOverrides)) {
      try { serialLink.move(cmd); } catch (e) { /* not connected */ }
    }
  }, 50); // 20Hz, well under the Master's 300ms resend window
}
startSerialTicker();

// ---------------------------------------------------------------------------
// WebSocket
// ---------------------------------------------------------------------------
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

// Optional HTTPS server (self-signed cert under certs/) — Web MIDI API
// requires a secure context in Chrome for any non-localhost origin,
// including plain-HTTP Tailscale IPs. See README "Web MIDI / HTTPS" section
// for the empirical finding and exactly what to click through.
let httpsServer = null;
let wssSecure = null;
const CERT_PATH = path.join(__dirname, '..', 'certs', 'tailscale.crt');
const KEY_PATH = path.join(__dirname, '..', 'certs', 'tailscale.key');
if (fs.existsSync(CERT_PATH) && fs.existsSync(KEY_PATH)) {
  httpsServer = https.createServer(
    { cert: fs.readFileSync(CERT_PATH), key: fs.readFileSync(KEY_PATH) },
    app
  );
  wssSecure = new WebSocketServer({ server: httpsServer, path: '/ws' });
  wssSecure.on('connection', (ws) => wss.emit('connection', ws));
}

function broadcast(msg) {
  const data = JSON.stringify(msg);
  for (const client of wss.clients) {
    if (client.readyState === 1) client.send(data);
  }
  if (wssSecure) {
    for (const client of wssSecure.clients) {
      if (client.readyState === 1) client.send(data);
    }
  }
}

wss.on('connection', (ws) => {
  ws.send(JSON.stringify({ type: 'hello', transport: publicTransportState() }));

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch (e) { return; }
    handleWsMessage(msg, ws);
  });
});

function publicTransportState() {
  return {
    projectId: transport.projectId,
    state: transport.state,
    position: transport.position,
    recordingTracks: [...transport.activeRecorders.keys()],
    punchIn: transport.punchIn,
    punchOut: transport.punchOut,
    preroll: transport.preroll,
  };
}

function handleWsMessage(msg, ws) {
  switch (msg.type) {
    case 'select_project': {
      transport.projectId = msg.projectId;
      broadcast({ type: 'transport', ...publicTransportState() });
      break;
    }
    case 'transport_position': {
      // frontend's Web Audio clock is authoritative; keep backend in sync
      // for serial ticking + recording timestamps without drifting.
      transport.position = msg.position;
      transport.playStartedAtMs = Date.now();
      break;
    }
    case 'play': {
      transport.state = transport.activeRecorders.size > 0 ? 'recording' : 'playing';
      transport.playStartedAtMs = Date.now();
      if (transport.state === 'recording') {
        // Seed each armed recorder's gap-fill state: windowStart is where
        // THIS pass's actual capture window begins (punchIn for punch
        // mode, else wherever playback starts from — pre-roll already
        // moved transport.position there on the frontend before sending
        // 'play'). gapFillValue is the control's last-known raw CC value
        // (if any interaction with it has ever happened), converted to
        // this track's value range; falls back to the track's own
        // current curve value at windowStart if available, else its min.
        // See handleIncomingMidiCc's gap-fill logic + README "Recording
        // gap-fill" section for the full behavior this seeds.
        const doc = currentDoc();
        const punchActive = transport.punchIn !== null && transport.punchOut !== null;
        for (const rec of transport.activeRecorders.values()) {
          rec.seeded = false;
          rec.windowStart = punchActive ? transport.punchIn : transport.position;
          const key = bindingKey(rec.binding);
          const lastRaw = lastKnownMidiValue.get(key);
          if (typeof lastRaw === 'number') {
            rec.gapFillValue = rec.min + (lastRaw / 127) * (rec.max - rec.min);
          } else {
            let fallback = null;
            if (doc) {
              try {
                const track = store.findMotionTrack(doc, rec.trackId);
                fallback = evaluateCurve(track.curve, rec.windowStart);
              } catch (e) { /* track removed */ }
            }
            rec.gapFillValue = fallback !== null ? fallback : rec.min;
          }
        }
      }
      broadcast({ type: 'transport', ...publicTransportState() });
      break;
    }
    case 'pause': {
      finalizeRecorders();
      transport.position = msg.position !== undefined ? msg.position : transport.position;
      transport.state = 'paused';
      broadcast({ type: 'transport', ...publicTransportState() });
      break;
    }
    case 'stop': {
      // Stop halts and does NOT reset position.
      finalizeRecorders();
      transport.position = msg.position !== undefined ? msg.position : transport.position;
      transport.state = 'stopped';
      broadcast({ type: 'transport', ...publicTransportState() });
      break;
    }
    case 'goto_start': {
      transport.position = 0;
      broadcast({ type: 'transport', ...publicTransportState() });
      break;
    }
    case 'goto_end': {
      transport.position = msg.end || transport.position;
      broadcast({ type: 'transport', ...publicTransportState() });
      break;
    }
    case 'arm_record': {
      // Arm whichever motion tracks the FRONTEND currently believes are
      // record-armed (its in-memory project.motionTracks state, updated
      // synchronously the instant a 'Rec' checkbox is toggled — no
      // network round-trip involved on that side).
      //
      // WHY NOT "re-derive armed from a fresh disk read" (the old
      // behavior): doing `track.armed && track.midiBinding` against
      // currentDoc() here raced against the fire-and-forget HTTP PATCH
      // that /motion-tracks/:id's checkbox handler sends when `armed`
      // is flipped (app.js's onChange('motion', ...) calls
      // Api.patchMotionTrack() but does NOT await it before the UI lets
      // the user click Record). If arm_record's disk read landed before
      // one or more of those PATCH writes finished, this handler would
      // silently arm fewer tracks than the UI showed as checked — with
      // NO error, no broadcast difference the user would notice beyond
      // "almost nothing got recorded" after the fact. Confirmed via
      // test/repro_race.js: firing 3 armed:true PATCHes then an
      // immediate arm_record (near-zero delay, matching a real user's
      // checkbox-clicks -> Record-click sequence) reproducibly armed 0
      // of 3 tracks on every run against the old disk-read logic.
      //
      // FIX: trust msg.trackIds (the ids the frontend's LIVE, race-free
      // in-memory state currently believes are armed+bound) for the ARM
      // DECISION itself, and only consult currentDoc() as a safety
      // check that each id still exists and still has a binding (plus
      // to source min/max/binding for building the recorder) — never to
      // re-derive which tracks are armed. If msg.trackIds is omitted
      // (e.g. an older/alternate client, or a direct test harness),
      // fall back to the previous disk-derived behavior unchanged.
      const doc = currentDoc();
      transport.activeRecorders.clear();
      // Optional punch-in/out + pre-roll, carried from the frontend's
      // segment-selection UI. null/undefined punchIn or punchOut means
      // "no punch segment" -> ordinary full-pass record (existing
      // behavior, unchanged).
      transport.punchIn = typeof msg.punchIn === 'number' ? msg.punchIn : null;
      transport.punchOut = typeof msg.punchOut === 'number' ? msg.punchOut : null;
      if (typeof msg.preroll === 'number' && msg.preroll >= 0) transport.preroll = msg.preroll;
      if (doc) {
        const useClientTrackList = Array.isArray(msg.trackIds);
        const candidateTracks = useClientTrackList
          ? msg.trackIds.map((id) => doc.motionTracks.find((t) => t.id === id)).filter(Boolean)
          : doc.motionTracks.filter((t) => t.armed);
        for (const track of candidateTracks) {
          // Safety re-validation against the authoritative disk doc:
          // even when trusting the client's armed-list, a track must
          // STILL actually exist and STILL have a binding right now
          // (e.g. it wasn't deleted or un-learned moments ago) before
          // it's armed server-side.
          if (track.midiBinding) {
            transport.activeRecorders.set(track.id, {
              trackId: track.id,
              binding: track.midiBinding,
              min: track.min,
              max: track.max,
              samples: [],
              lastAcceptedAtMs: null, // 30/sec capture-rate throttle state, per track per pass
              lastAcceptedValue: null, // value-based no-op filter state
              liveValue: null, // latest accepted sample value, for live hardware drive (see startSerialTicker)
            });
          }
        }
      }
      broadcast({ type: 'armed', tracks: [...transport.activeRecorders.keys()], punchIn: transport.punchIn, punchOut: transport.punchOut, preroll: transport.preroll });
      break;
    }
    case 'disarm_record': {
      transport.activeRecorders.clear();
      transport.punchIn = null;
      transport.punchOut = null;
      broadcast({ type: 'armed', tracks: [], punchIn: null, punchOut: null, preroll: transport.preroll });
      break;
    }
    case 'midi_cc': {
      // Decoded CC from the frontend's Web MIDI API (navigator.requestMIDIAccess
      // running in Mauricio's remote browser). See handleIncomingMidiCc above.
      handleIncomingMidiCc({ device: msg.device, channel: msg.channel, controller: msg.controller, value: msg.value, t: Date.now() });
      break;
    }
    default:
      break;
  }
}

function finalizeRecorders() {
  if (transport.activeRecorders.size === 0) return;
  const doc = currentDoc();
  const punchActive = transport.punchIn !== null && transport.punchOut !== null;
  if (doc) {
    for (const rec of transport.activeRecorders.values()) {
      if (rec.samples.length === 0) continue;
      // NO SIMPLIFICATION ON FINALIZE (reverses the previous pass's
      // resampleToPoints(..., {epsilon: 0.0003}) call entirely, per
      // Mauricio's explicit instruction): every sample ACCEPTED during
      // this recording pass — i.e. every sample that survived the new
      // 30/sec capture-rate throttle + value-based no-op filter in
      // handleIncomingMidiCc above — is written straight into
      // track.curve.points, one point per sample, 'linear' between
      // consecutive points. No Douglas-Peucker-style error-bound
      // collapsing, no point-count reduction of any kind. Point density
      // in the saved curve is therefore exactly the capture rate: a
      // continuous 3s fader move at the 30/sec cap yields ~90 points.
      // This is a deliberate editability-vs-fidelity tradeoff in the
      // OPPOSITE direction from the previous pass — see README "Reversal:
      // no curve simplification on finalize" for the full writeup of why
      // this changed (and that resampleToPoints() itself is left in
      // server/curve.js, unused by this path, as potential future-use
      // dead code rather than deleted).
      const points = rec.samples.map((s, i) => ({
        id: `rp_${i}_${Math.round(s.t * 1000)}`,
        t: s.t,
        v: s.v,
        interp: 'linear',
      }));
      try {
        const track = store.findMotionTrack(doc, rec.trackId);
        if (punchActive) {
          // Punch mode: MERGE — preserve existing points outside
          // [punchIn, punchOut) untouched, replace only the windowed
          // region with this pass's newly captured (raw, unsimplified)
          // points. This is the critical difference from ordinary
          // full-pass recording below. splicePoints' boundary logic is
          // unchanged — it just now receives the raw per-sample points
          // instead of a resampled/collapsed set.
          track.curve.points = splicePoints(track.curve.points, points, transport.punchIn, transport.punchOut);
        } else {
          // No punch segment was set for this pass: preserve the
          // original full-replace behavior exactly as before. Punch is
          // an additive mode, not a replacement for normal recording.
          track.curve.points = points;
        }
      } catch (e) { /* track removed mid-recording */ }
    }
    store.saveProject(doc);
    broadcast({ type: 'recording_finalized', projectId: doc.id });
  }
  transport.activeRecorders.clear();
  transport.punchIn = null;
  transport.punchOut = null;
}

// ---------------------------------------------------------------------------
function sanitizeFilename(name) {
  return String(name).replace(/[^A-Za-z0-9_.\-]/g, '_').slice(-120);
}

function pick(obj, keys) {
  const out = {};
  for (const k of keys) if (obj && obj[k] !== undefined) out[k] = obj[k];
  return out;
}

server.listen(PORT, HOST, () => {
  console.log(`Servo Web DAW (HTTP) listening on http://${HOST}:${PORT}`);
  console.log('Reachable over Tailscale at http://<tailscale-ip>:' + PORT + ' (run `tailscale ip -4` to get it)');
});

if (httpsServer) {
  httpsServer.listen(HTTPS_PORT, HOST, () => {
    console.log(`Servo Web DAW (HTTPS, self-signed) listening on https://${HOST}:${HTTPS_PORT}`);
    console.log('Use this HTTPS URL for Web MIDI over Tailscale — see README for the one-time cert-trust click-through.');
  });
} else {
  console.log('No certs/tailscale.crt + certs/tailscale.key found — HTTPS server not started. Web MIDI will likely be blocked on non-localhost HTTP origins. See README.');
}

module.exports = { app, server };
