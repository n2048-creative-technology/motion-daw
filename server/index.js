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
const { evaluateCurve, resampleToPoints } = require('./curve');
const { SerialLink } = require('./serial-link');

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
    Object.assign(track, pick(req.body, ['name', 'color']));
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
    Object.assign(track, pick(req.body, ['name', 'color', 'min', 'max', 'showAsFader', 'hardwareTarget', 'midiBinding']));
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

function handleIncomingMidiCc(msg) {
  // msg: { device, channel, controller, value, t } — already decoded by the
  // browser's Web MIDI API in frontend/js/midi.js, forwarded verbatim here.
  broadcast({ type: 'midi_cc', ...msg });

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
  // an armed-and-recording motion track's binding, append a raw sample.
  for (const rec of transport.activeRecorders.values()) {
    if (
      rec.binding &&
      rec.binding.device === msg.device &&
      rec.binding.channel === msg.channel &&
      rec.binding.controller === msg.controller
    ) {
      const value = rec.min + (msg.value / 127) * (rec.max - rec.min);
      const t = transport.position + (Date.now() - transport.playStartedAtMs) / 1000;
      rec.samples.push({ t, v: value });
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
};

function currentDoc() {
  return transport.projectId ? store.loadProject(transport.projectId) : null;
}

function startSerialTicker() {
  if (transport.serialTickInterval) return;
  transport.serialTickInterval = setInterval(() => {
    if (transport.state !== 'playing' && transport.state !== 'recording') return;
    const doc = currentDoc();
    if (!doc || !serialLink.isOpen) return;
    const elapsed = (Date.now() - transport.playStartedAtMs) / 1000;
    const t = transport.position + elapsed;
    // group by node id so one move command carries both axes per spec
    const byNode = new Map();
    for (const track of doc.motionTracks) {
      if (!track.hardwareTarget || track.hardwareTarget.nodeId === undefined) continue;
      const value = evaluateCurve(track.curve, t);
      if (value === null) continue;
      const nodeId = track.hardwareTarget.nodeId;
      const entry = byNode.get(nodeId) || { node: nodeId };
      if (track.hardwareTarget.axis === 'x') entry.x = value;
      else if (track.hardwareTarget.axis === 'y') entry.y = value;
      else if (track.hardwareTarget.axis === 'relay') entry.relay = value > (track.min + track.max) / 2;
      byNode.set(nodeId, entry);
    }
    for (const cmd of byNode.values()) {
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
      // Arm whichever motion tracks currently have an active MIDI-CC binding.
      const doc = currentDoc();
      transport.activeRecorders.clear();
      if (doc) {
        for (const track of doc.motionTracks) {
          if (track.midiBinding) {
            transport.activeRecorders.set(track.id, {
              trackId: track.id,
              binding: track.midiBinding,
              min: track.min,
              max: track.max,
              samples: [],
            });
          }
        }
      }
      broadcast({ type: 'armed', tracks: [...transport.activeRecorders.keys()] });
      break;
    }
    case 'disarm_record': {
      transport.activeRecorders.clear();
      broadcast({ type: 'armed', tracks: [] });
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
  if (doc) {
    for (const rec of transport.activeRecorders.values()) {
      if (rec.samples.length === 0) continue;
      const points = resampleToPoints(rec.samples, { epsilon: (rec.max - rec.min) * 0.005 });
      try {
        const track = store.findMotionTrack(doc, rec.trackId);
        track.curve.points = points;
      } catch (e) { /* track removed mid-recording */ }
    }
    store.saveProject(doc);
    broadcast({ type: 'recording_finalized', projectId: doc.id });
  }
  transport.activeRecorders.clear();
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
