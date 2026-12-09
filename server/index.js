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
const { evaluateCurve, splicePoints, computeMoveCommands, ccToTrackValue, isRelayTrack } = require('./curve');
// NOTE: resampleToPoints is intentionally NOT imported here anymore — see
// finalizeRecorders() below ("no simplification on finalize" reversal).
// It's left exported from server/curve.js as unused-but-available dead code
// in case a future pass wants an opt-in simplify/export step.
const { SerialLink } = require('./serial-link');
const { PlaybackService } = require('./playback-service');
const { TransportAudio } = require('./transport-audio');
const audioDevices = require('./audio-devices');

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
// Real-time multi-client sync (mixer-style: the server holds all state, every
// connected GUI is a live view of it). Every successful mutating request under
// /api/projects is followed by a WS broadcast of the project's full, saved
// document, so a change made in one GUI shows up in every other one at once
// without a reload. `origin` is the X-Client-Id of the GUI that made the change
// (the WS hello hands each connection its id). Changes landing in the same
// tick are coalesced into one broadcast per project.
// ---------------------------------------------------------------------------
let projectRev = 0;
const pendingProjectChanges = new Map(); // projectId -> origin
function notifyProjectChanged(projectId, origin = null) {
  if (!projectId) return;
  if (!pendingProjectChanges.has(projectId)) {
    setImmediate(() => {
      const from = pendingProjectChanges.get(projectId);
      pendingProjectChanges.delete(projectId);
      const doc = store.loadProject(projectId);
      if (!doc) {
        broadcast({ type: 'project_deleted', projectId, origin: from });
        return;
      }
      broadcast({ type: 'project_changed', projectId, rev: ++projectRev, origin: from, hasSnapshot: store.hasSnapshot(projectId), doc });
      if (projectId === transport.projectId) transportAudio.reconcile(doc, transport.state === 'playing' || transport.state === 'recording', transportPositionNow);
    });
  }
  pendingProjectChanges.set(projectId, origin);
}
function notifyProjectListChanged() {
  broadcast({ type: 'projects_changed', projects: store.listProjects() });
}
app.use('/api', (req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD') return next();
  const origin = req.get('X-Client-Id') || null;
  res.on('finish', () => {
    if (res.statusCode >= 400) return;
    const m = req.originalUrl.split('?')[0].match(/^\/api\/projects(?:\/([^/]+))?(\/.*)?$/);
    if (!m) return;
    const [, id, rest] = m;
    if (!id || id === 'import' || (!rest && req.method === 'DELETE') || rest === '/rename') notifyProjectListChanged();
    if (id && id !== 'import') notifyProjectChanged(id, origin);
  });
  next();
});

// ---------------------------------------------------------------------------
// Project REST API
// ---------------------------------------------------------------------------
app.get('/api/projects', (req, res) => {
  res.json(store.listProjects());
});

// Exposes server-side limits the frontend needs to mirror in its own UI
// (e.g. disabling "+ Motion track" once the limit is reached) without
// hardcoding a second copy of the number — see MOTION_TRACK_LIMIT's own
// definition in project-store.js for the full justification.
app.get('/api/limits', (req, res) => {
  res.json({ motionTrackLimit: store.MOTION_TRACK_LIMIT });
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

// "Add an option to Export and Download the project as a project file,
// in a format that can later be imported" -- returns the self-contained
// JSON bundle built by exportProjectBundle() (see its own header comment
// in project-store.js for the full format writeup) with
// Content-Disposition set so a plain browser fetch+Blob download (no
// extra UI chrome needed beyond a button) saves it with a sensible
// filename, same pattern the existing CSV export route below already
// uses for its own download-naming.
app.get('/api/projects/:id/export', (req, res) => {
  try {
    const bundle = store.exportProjectBundle(req.params.id);
    if (!bundle) return res.status(404).json({ error: 'not found' });
    const safeName = (bundle.project.name || 'project').replace(/[^a-z0-9_-]+/gi, '_');
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}.webdaw.json"`);
    res.json(bundle);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.put('/api/projects/:id', (req, res) => {
  const existing = store.loadProject(req.params.id);
  if (!existing) return res.status(404).json({ error: 'not found' });
  const doc = { ...req.body, id: req.params.id, createdAt: existing.createdAt };
  // Hardware settings are changed through their own routes; a whole-project
  // save from a GUI holding an older copy must not drop them.
  for (const k of ['serialPort', 'audioOutput']) if (!(k in req.body) && k in existing) doc[k] = existing[k];
  store.saveProject(doc);
  res.json(doc);
});

app.delete('/api/projects/:id', async (req, res) => {
  // If the playback-service is currently looping THIS project, auto-stop
  // it first rather than deleting the file out from under an active
  // loop (which would otherwise leave the service referencing a
  // now-missing project on its next tick/status call).
  if (playbackService.status().projectId === req.params.id) {
    await playbackService.stop();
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
    res.json(restored);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// ---- Audio tracks ----

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 500 * 1024 * 1024 } });

// "In a format that can later be imported" -- accepts the exported
// bundle as a FILE upload (via the same multer instance used for audio
// files, not express.json()'s small 2mb body limit above -- an exported
// bundle with embedded base64 audio can easily exceed that for anything
// beyond a trivial project). Always creates a brand-new project (see
// importProjectBundle()'s own comment for why this is never an
// overwrite); the frontend re-reads the project list afterward to pick
// it up, same as after "New Project".
app.post('/api/projects/import', upload.single('file'), (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'no file uploaded' });
    let bundle;
    try {
      bundle = JSON.parse(req.file.buffer.toString('utf8'));
    } catch (e) {
      return res.status(400).json({ error: 'not a valid project export file (not JSON)' });
    }
    const doc = store.importProjectBundle(bundle);
    res.json(doc);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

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

// ---- Audio clips (multiple positioned audio segments per track) ----
// "I want to be able to move the waveforms to specific starting points,
// and ... place more than one file (segment) of audio on any single
// audio track." See project-store.js's migrateAudioTracksToClips() for
// the full data-model writeup; these three routes are the REST surface
// for addClip/updateClip/deleteClip there.

app.post('/api/projects/:id/audio-tracks/:trackId/clips', upload.single('file'), (req, res) => {
  const doc = store.loadProject(req.params.id);
  if (!doc) return res.status(404).json({ error: 'not found' });
  try {
    if (!req.file) return res.status(400).json({ error: 'no file uploaded' });
    const dir = store.projectAudioDir(doc.id);
    // Uniquely named per clip (not per track) — a track can now hold
    // several clips, each needing its own distinct on-disk file so
    // deleting one clip's file can never collide with another clip's
    // file on the same track (or any other track's).
    const fileName = `${uuidv4()}-${sanitizeFilename(req.file.originalname)}`;
    fs.writeFileSync(path.join(dir, fileName), req.file.buffer);
    const startTime = req.body.startTime !== undefined ? Number(req.body.startTime) : 0;
    const clip = store.addClip(doc, req.params.trackId, { fileName, startTime });
    store.saveProject(doc);
    res.json(clip);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.patch('/api/projects/:id/audio-tracks/:trackId/clips/:clipId', (req, res) => {
  const doc = store.loadProject(req.params.id);
  if (!doc) return res.status(404).json({ error: 'not found' });
  try {
    const clip = store.updateClip(doc, req.params.trackId, req.params.clipId, pick(req.body, ['startTime', 'fileName', 'filePath']));
    store.saveProject(doc);
    res.json(clip);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.delete('/api/projects/:id/audio-tracks/:trackId/clips/:clipId', (req, res) => {
  const doc = store.loadProject(req.params.id);
  if (!doc) return res.status(404).json({ error: 'not found' });
  try {
    store.deleteClip(doc, req.params.trackId, req.params.clipId);
    store.saveProject(doc);
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// "Set ... [the] track" — moves a clip from req.params.trackId to
// body.trackId. Floating clip-info modal's own "Track" dropdown is the
// only caller today, but this is its own route (not folded into the
// existing PATCH clip route above) since changing a clip's OWNING
// TRACK is conceptually different from patching one of its own fields
// (startTime/fileName) — it mutates TWO tracks' clips[] arrays, not one.
app.post('/api/projects/:id/audio-tracks/:trackId/clips/:clipId/move', (req, res) => {
  const doc = store.loadProject(req.params.id);
  if (!doc) return res.status(404).json({ error: 'not found' });
  try {
    if (!req.body.trackId) return res.status(400).json({ error: 'trackId required' });
    const clip = store.moveClip(doc, req.params.trackId, req.params.clipId, req.body.trackId);
    store.saveProject(doc);
    res.json(clip);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// "An option to ... duplicate it" — body.trackId is OPTIONAL (defaults
// to the same track as the original, see duplicateClip()'s own
// comment) so the modal's Duplicate button works with zero extra
// clicks, but a future "duplicate to a different track" affordance
// could reuse this exact route unchanged. body.startTime is also
// OPTIONAL — "the new clip should be placed after the existing one
// being duplicated": the frontend computes original-start + its own
// decoded duration (server has no audio-decoding capability of its
// own) and sends that through; falls back to directly-on-top if
// omitted (see duplicateClip()'s own comment on that fallback).
app.post('/api/projects/:id/audio-tracks/:trackId/clips/:clipId/duplicate', (req, res) => {
  const doc = store.loadProject(req.params.id);
  if (!doc) return res.status(404).json({ error: 'not found' });
  try {
    const startTime = req.body.startTime !== undefined ? Number(req.body.startTime) : undefined;
    const clip = store.duplicateClip(doc, req.params.trackId, req.params.clipId, req.body.trackId || null, startTime);
    store.saveProject(doc);
    res.json(clip);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// "Allow reordering the vertical stack [of] tracks" — body: { order:
// [trackId, trackId, ...] }. Shared by both audio and motion tracks via
// the :field route param (restricted to the two real array names so an
// arbitrary field on the project doc can't be reordered/clobbered).
app.put('/api/projects/:id/:field(audioTracks|motionTracks)/order', (req, res) => {
  const doc = store.loadProject(req.params.id);
  if (!doc) return res.status(404).json({ error: 'not found' });
  const order = (req.body && req.body.order) || [];
  if (!Array.isArray(order)) return res.status(400).json({ error: 'order must be an array of track ids' });
  store.reorderTracks(doc, req.params.field, order);
  store.saveProject(doc);
  res.json(doc[req.params.field]);
});

app.delete('/api/projects/:id/audio-tracks/:trackId', (req, res) => {
  const doc = store.loadProject(req.params.id);
  if (!doc) return res.status(404).json({ error: 'not found' });
  // Mirrors DELETE /api/projects/:id/motion-tracks/:trackId below, plus
  // the audio-file cleanup motion tracks don't need — see
  // project-store.js's deleteAudioTrack() for the file-removal logic.
  store.deleteAudioTrack(doc, req.params.trackId);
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
    // Second half of the "no new recorded samples" fix (see arm_record's
    // own comment): a track armed BEFORE it ever had a midiBinding gets
    // registered in transport.activeRecorders with binding: null.
    // mixer.js's ensureBinding() auto-assigns a binding on the fader's
    // first drag and PATCHes it through here -- if this track is
    // CURRENTLY an active recorder with no binding yet, back-fill it
    // right now so handleIncomingMidiCc can immediately start matching
    // (and therefore capturing) this exact drag's CC messages, with no
    // disarm/re-arm needed. Harmless no-op for every other PATCH path
    // (unarmed tracks, tracks that already had a binding, non-binding
    // field edits like name/color).
    if (req.body.midiBinding) {
      const rec = transport.activeRecorders.get(track.id);
      if (rec && !rec.binding) rec.binding = req.body.midiBinding;
    }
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

// ---- Markers (labelled time flags) on audio and motion tracks ----
// Same routes for both kinds: /audio-tracks/... and /motion-tracks/...
function markerTrack(doc, kind, trackId) {
  const track = kind === 'audio' ? store.findAudioTrack(doc, trackId) : store.findMotionTrack(doc, trackId);
  if (!Array.isArray(track.markers)) track.markers = [];
  return track;
}
function markerFields(body, partial) {
  const out = {};
  if (body.time !== undefined || !partial) {
    const t = Number(body.time);
    if (!Number.isFinite(t) || t < 0) throw new Error('marker time must be a number of seconds ≥ 0');
    out.time = t;
  }
  if (body.label !== undefined || !partial) out.label = String(body.label || '').slice(0, 80);
  return out;
}
for (const kind of ['audio', 'motion']) {
  const base = `/api/projects/:id/${kind}-tracks/:trackId/markers`;
  app.post(base, (req, res) => {
    const doc = store.loadProject(req.params.id);
    if (!doc) return res.status(404).json({ error: 'not found' });
    try {
      const track = markerTrack(doc, kind, req.params.trackId);
      const marker = { id: uuidv4(), ...markerFields(req.body, false) };
      track.markers.push(marker);
      store.saveProject(doc);
      res.json(marker);
    } catch (e) {
      res.status(400).json({ error: e.message });
    }
  });
  app.patch(`${base}/:markerId`, (req, res) => {
    const doc = store.loadProject(req.params.id);
    if (!doc) return res.status(404).json({ error: 'not found' });
    try {
      const track = markerTrack(doc, kind, req.params.trackId);
      const marker = track.markers.find((m) => m.id === req.params.markerId);
      if (!marker) return res.status(404).json({ error: 'marker not found' });
      Object.assign(marker, markerFields(req.body, true));
      store.saveProject(doc);
      res.json(marker);
    } catch (e) {
      res.status(400).json({ error: e.message });
    }
  });
  app.delete(`${base}/:markerId`, (req, res) => {
    const doc = store.loadProject(req.params.id);
    if (!doc) return res.status(404).json({ error: 'not found' });
    try {
      const track = markerTrack(doc, kind, req.params.trackId);
      track.markers = track.markers.filter((m) => m.id !== req.params.markerId);
      store.saveProject(doc);
      res.json({ ok: true });
    } catch (e) {
      res.status(400).json({ error: e.message });
    }
  });
}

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
      interp: req.body.interp || track.curve.defaultInterp || 'ease',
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
// The Master's table of Nodes it has heard a heartbeat from, refreshed by
// polling {"cmd":"list"} every 2 s. Each reply is the Master's whole table,
// so it replaces ours. The Master never expires entries; a Node is shown
// online if its last heartbeat (~1 s apart) is under NODE_ONLINE_MS old.
const NODE_ONLINE_MS = 5000;
const nodeTable = new Map(); // nodeId -> {id,x,y,relay,ageMs,online}
// A Node's actual angles, for a relay-only move (see SerialLink.move).
serialLink.positionOf = (nodeId) => {
  const n = nodeTable.get(nodeId);
  return n && (typeof n.x === 'number' || typeof n.y === 'number') ? { x: n.x, y: n.y } : null;
};
// Is the connected board answering {"cmd":"list"} like a Master? A Node (or
// any other device) doesn't, which is the usual sign the wrong port of two
// identical-looking ESP32s was picked. null = connected, still waiting.
let serialOpenedAt = 0;
let lastNodesReplyAt = 0;
function masterAnswering() {
  if (!serialLink.isOpen) return null;
  if (lastNodesReplyAt >= serialOpenedAt) return true;
  return performance.now() - serialOpenedAt > 4000 ? false : null;
}
function publicNodes() {
  return { connected: serialLink.isOpen, path: serialLink.path, masterAnswering: masterAnswering(), nodes: [...nodeTable.values()].sort((a, b) => a.id - b.id) };
}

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

// Host audio for the GUI transport (see server/transport-audio.js): plays
// the project on this machine's configured audio output while the GUI
// transport plays, so audio comes out of the host alongside the motors even
// when the GUI runs on an iPad. Shared by every connected client.
const transportAudio = new TransportAudio({
  audioDir: (projectId) => store.projectAudioDir(projectId),
  serviceRunning: () => playbackService.isRunning,
  onState: (state) => broadcast({ type: 'host_audio', ...state }),
});
function transportPositionNow() {
  if ((transport.state !== 'playing' && transport.state !== 'recording') || !transport.playStartedAtMs) return transport.position;
  return transport.position + (performance.now() - transport.playStartedAtMs) / 1000;
}

// The service's on/off state survives restarts and reboots: Start and Stop
// save it in <projects>/service.json and the server resumes it at startup.
const SERVICE_STATE_FILE = path.join(path.dirname(store.DATA_DIR), 'service.json');
function saveServiceState(st) {
  try { fs.writeFileSync(SERVICE_STATE_FILE, JSON.stringify({ ...st, at: new Date().toISOString() }, null, 2)); } catch (e) { console.error('could not save service.json:', e.message); }
}
function loadServiceState() {
  try { return JSON.parse(fs.readFileSync(SERVICE_STATE_FILE, 'utf8')); } catch (e) { return null; }
}

// MIDI controller map: which MIDI control drives which GUI control
// (transport, jog, per-track Enabled/Rec). Kept in one file next to
// service.json instead of in a project, so a controller set up once works
// in every project. Faders are not in here: a fader is a motion track's
// own `midiBinding`, which recording needs and which lives in the project.
// Shape: { mappings: { "<target id>": {device, channel, kind:'cc'|'note', number} } }
const CONTROLLER_MAP_FILE = path.join(path.dirname(store.DATA_DIR), 'controller-map.json');
function loadControllerMap() {
  try {
    const m = JSON.parse(fs.readFileSync(CONTROLLER_MAP_FILE, 'utf8'));
    return { mappings: (m && typeof m.mappings === 'object' && m.mappings) || {} };
  } catch (e) { return { mappings: {} }; }
}
app.get('/api/controller-map', (req, res) => res.json(loadControllerMap()));
app.put('/api/controller-map', (req, res) => {
  const mappings = {};
  const src = (req.body && req.body.mappings) || {};
  for (const [target, b] of Object.entries(src)) {
    if (!b || typeof b !== 'object') continue;
    if (typeof b.device !== 'string' || !Number.isInteger(b.channel) || !Number.isInteger(b.number)) continue;
    if (b.kind !== 'cc' && b.kind !== 'note') continue;
    mappings[String(target)] = { device: b.device, channel: b.channel, kind: b.kind, number: b.number };
  }
  const map = { mappings };
  try {
    fs.writeFileSync(CONTROLLER_MAP_FILE, JSON.stringify(map, null, 2));
  } catch (e) {
    return res.status(500).json({ error: 'could not save controller-map.json: ' + e.message });
  }
  broadcast({ type: 'controller_map', map });
  res.json(map);
});

app.post('/api/playback-service/start', async (req, res) => {
  try {
    const doc = store.loadProject(req.body.projectId);
    if (!doc) return res.status(404).json({ error: 'project not found' });
    await transportAudio.stop(); // the service takes over the audio output
    await playbackService.start(req.body.projectId);
    saveServiceState({ running: true, projectId: req.body.projectId });
    serialAuto = true;
    await ensureSerial('service');
    const linked = (doc.motionTracks || []).filter((t) => t.hardwareTarget && t.hardwareTarget.nodeId !== undefined)
      .map((t) => `${t.name}→node ${t.hardwareTarget.nodeId}/${t.hardwareTarget.axis}${t.muted ? ' (disabled)' : ''}`);
    console.log(`[service] looping "${doc.name}"; serial ${serialLink.isOpen ? serialLink.path : 'NOT connected'}; hardware tracks: ${linked.join(', ') || 'none'}`);
    broadcast({ type: 'playback_service', ...playbackService.status() });
    res.json(playbackService.status());
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/playback-service/stop', async (req, res) => {
  saveServiceState({ running: false, projectId: playbackService.projectId });
  await playbackService.stop();
  broadcast({ type: 'playback_service', ...playbackService.status() });
  res.json(playbackService.status());
});

// Live service status for every GUI while it runs (position, loop count, audio state).
setInterval(() => { if (playbackService.isRunning) broadcast({ type: 'playback_service', ...playbackService.status() }); }, 1000);

app.get('/api/playback-service/status', (req, res) => {
  res.json(playbackService.status());
});

// ---------------------------------------------------------------------------
// Audio output hardware REST API — "the server side should identify the
// available audio output hardware, and allow the user to map tracks to
// real available audio channels, so the service can run the project
// with all the correct mappings for the motors, as well as the audio."
// See server/audio-devices.js (enumeration) + server/audio-player.js
// (actual multichannel mixing/playback, driven by playback-service.js).
// ---------------------------------------------------------------------------
// Read every card's channel count once at startup, while nothing of ours is
// playing yet, so a card that's busy later still shows its count.
audioDevices.listOutputDevices().catch(() => {});

app.get('/api/audio/output-devices', async (req, res) => {
  try {
    res.json(await audioDevices.listOutputDevices());
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.put('/api/projects/:id/audio-output', async (req, res) => {
  const doc = store.loadProject(req.params.id);
  if (!doc) return res.status(404).json({ error: 'not found' });
  try {
    const { deviceId } = req.body;
    if (deviceId === null || deviceId === undefined) {
      store.setAudioOutput(doc, null);
    } else {
      // Look up the real, CURRENT channel count from the live device
      // list rather than trusting a client-supplied number — see
      // project-store.js's setAudioOutput() comment for why this
      // matters (a stale/forged channelCount could desync a track's
      // outputChannel validity from what the hardware actually
      // supports).
      const devices = await audioDevices.listOutputDevices();
      const device = devices.find((d) => d.id === deviceId);
      if (!device) return res.status(400).json({ error: `device "${deviceId}" not found — it may have been unplugged; refresh the device list` });
      if (device.managedBy) return res.status(400).json({ error: `${deviceId} is managed by ${device.managedBy}; opening it directly would cut off desktop audio. Choose the shared "System sound server" output instead.` });
      if (device.channels === null) return res.status(400).json({ error: `could not determine ${deviceId}'s channel count — it may be busy or unsupported` });
      const fromBrowser = !doc.audioOutput;
      store.setAudioOutput(doc, { deviceId, channelCount: device.channels });
      // Moving a project from "This browser" to a server output: give every
      // unmapped track a channel (1, 2, … wrapping) so it's audible straight
      // away; each can be changed in its track dialog.
      if (fromBrowser) {
        (doc.audioTracks || []).filter((t) => typeof t.outputChannel !== 'number')
          .forEach((t, i) => { t.outputChannel = (i % device.channels) + 1; });
      }
    }
    store.saveProject(doc);
    res.json({ audioOutput: doc.audioOutput, audioTracks: doc.audioTracks });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.put('/api/projects/:id/audio-tracks/:trackId/output-channel', (req, res) => {
  const doc = store.loadProject(req.params.id);
  if (!doc) return res.status(404).json({ error: 'not found' });
  try {
    const channel = req.body.channel === null || req.body.channel === undefined ? null : Number(req.body.channel);
    const track = store.setAudioTrackChannel(doc, req.params.trackId, channel);
    store.saveProject(doc);
    res.json(track);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.get('/api/serial/ports', async (req, res) => {
  try {
    res.json(await SerialLink.listPorts());
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ---- Which Master to use, and staying connected to it ----
// Connect saves the Master's port in the open project (doc.serialPort), as
// its stable /dev/serial/by-id name when there is one (ttyACM numbers follow
// plug-in order), and in <projects>/serial.json as the last one used. The
// port wanted is, in order: AUTOSTART_SERIAL_PORT; the running service's
// project's Master; the open project's Master; the last one used. The server
// connects to it at startup, when a project with a Master is opened or the
// service starts, and every 3 s while it's missing (unplugged, or the server
// started first). Disconnect pauses that until the next Connect, project
// switch or service start.
const SERIAL_PREF_FILE = path.join(path.dirname(store.DATA_DIR), 'serial.json');
let serialPref = (() => { try { return JSON.parse(fs.readFileSync(SERIAL_PREF_FILE, 'utf8')); } catch (e) { return null; } })();
let serialAuto = !serialPref || serialPref.wanted !== false;
function stableSerialPath(p) {
  try {
    const dir = '/dev/serial/by-id';
    const real = fs.realpathSync(p);
    const link = fs.readdirSync(dir).find((n) => fs.realpathSync(path.join(dir, n)) === real);
    if (link) return path.join(dir, link);
  } catch (e) { /* no by-id links (virtual port, other OS) */ }
  return p;
}
function samePort(a, b) {
  if (!a || !b) return false;
  try { return fs.realpathSync(a) === fs.realpathSync(b); } catch (e) { return a === b; }
}
function saveSerialPref(pref) {
  serialPref = pref;
  try { fs.writeFileSync(SERIAL_PREF_FILE, JSON.stringify(pref, null, 2)); } catch (e) { console.error('could not save serial.json:', e.message); }
}
function wantedSerialPort() {
  if (process.env.AUTOSTART_SERIAL_PORT) return process.env.AUTOSTART_SERIAL_PORT;
  if (!serialAuto) return null;
  const fromProject = (id) => { const d = id && store.loadProject(id); return d && d.serialPort; };
  return (playbackService.isRunning && fromProject(playbackService.projectId))
    || fromProject(transport.projectId)
    || (serialPref && serialPref.path) || null;
}
let serialConnecting = false;
let lastReconnectError = null;
async function ensureSerial(reason) {
  const wanted = wantedSerialPort();
  if (!wanted || serialConnecting) return;
  if (serialLink.isOpen && samePort(serialLink.path, wanted)) return;
  if (!fs.existsSync(wanted)) {
    if (lastReconnectError !== 'missing:' + wanted) console.log(`[serial] waiting for ${wanted} (not plugged in?)`);
    lastReconnectError = 'missing:' + wanted;
    return;
  }
  serialConnecting = true;
  try {
    await serialLink.connect(wanted); // closes another open port first
    lastReconnectError = null;
    console.log(`[serial] ${reason}: connected to ${wanted}`);
  } catch (e) {
    if (lastReconnectError !== e.message) console.error(`[serial] ${reason}: can't open ${wanted}: ${e.message}`);
    lastReconnectError = e.message;
  } finally {
    serialConnecting = false;
  }
}
setInterval(() => { ensureSerial('reconnect'); }, 3000).unref();

app.post('/api/serial/connect', async (req, res) => {
  try {
    await serialLink.connect(req.body.path);
    const stable = stableSerialPath(req.body.path);
    serialAuto = true;
    saveSerialPref({ path: stable, wanted: true });
    // Part of the project, like its audio output.
    const doc = req.body.projectId && store.loadProject(req.body.projectId);
    if (doc && doc.serialPort !== stable) {
      doc.serialPort = stable;
      store.saveProject(doc);
      notifyProjectChanged(doc.id);
    }
    res.json({ ok: true, path: req.body.path });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.post('/api/serial/disconnect', async (req, res) => {
  serialAuto = false;
  if (serialPref) saveSerialPref({ ...serialPref, wanted: false });
  await serialLink.disconnect();
  res.json({ ok: true });
});

app.get('/api/serial/status', (req, res) => {
  res.json(publicNodes());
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
    lastNodesReplyAt = performance.now();
    nodeTable.clear();
    for (const n of parsed.nodes) {
      if (!Number.isInteger(n.id)) continue;
      const ageMs = typeof n.age_ms === 'number' ? n.age_ms : null;
      nodeTable.set(n.id, {
        id: n.id,
        x: typeof n.x === 'number' ? n.x : null,
        y: typeof n.y === 'number' ? n.y : null,
        relay: typeof n.relay === 'boolean' ? n.relay : null,
        ageMs,
        online: ageMs === null ? true : ageMs < NODE_ONLINE_MS,
      });
    }
    broadcast({ type: 'nodes', ...publicNodes() });
  } else {
    broadcast({ type: 'serial_reply', reply: parsed });
  }
});
serialLink.on('error', (err) => broadcast({ type: 'serial_error', error: String(err) }));
serialLink.on('open', (p) => {
  serialOpenedAt = performance.now();
  lastNodesReplyAt = 0;
  broadcast({ type: 'serial_open', path: p });
  try { serialLink.list(); } catch (e) { /* the 2 s poll retries */ }
});
serialLink.on('close', () => {
  broadcast({ type: 'serial_close' });
  nodeTable.clear(); // no Master, no known nodes
  broadcast({ type: 'nodes', ...publicNodes() });
});

// periodically poll node list when connected (every 2s) for the UI
setInterval(() => {
  if (serialLink.isOpen) {
    try { serialLink.list(); } catch (e) { /* ignore */ }
    // no reply at all: tell the GUIs (a reply broadcasts by itself)
    if (masterAnswering() === false) broadcast({ type: 'nodes', ...publicNodes() });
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
function bindingKey(b) { return b ? `${b.device}||${b.channel}||${b.controller}` : null; }

function handleIncomingMidiCc(msg) {
  // msg: { device, channel, controller, value, t } — already decoded by the
  // browser's Web MIDI API in frontend/js/midi.js, forwarded verbatim here.
  broadcast({ type: 'midi_cc', ...msg });
  lastKnownMidiValue.set(bindingKey(msg), msg.value);

  // Stopped/paused: a bound fader drives its hardware target directly (the
  // serial ticker only runs while playing, so otherwise nothing at all
  // reached the motors). Found with tools/virtual-esp32.js.
  if (transport.state !== 'playing' && transport.state !== 'recording' && !playbackService.isRunning) driveIdleHardware(msg);

  if (learnArmed) {
    const doc = store.loadProject(learnArmed.projectId);
    if (doc) {
      try {
        const track = store.findMotionTrack(doc, learnArmed.trackId);
        track.midiBinding = { device: msg.device, channel: msg.channel, controller: msg.controller };
        store.saveProject(doc);
        broadcast({ type: 'midi_learned', projectId: doc.id, trackId: track.id, binding: track.midiBinding });
        notifyProjectChanged(doc.id);
      } catch (e) { /* track vanished, ignore */ }
    }
    learnArmed = null;
  }

  // live recording capture: if this CC's device/channel/controller matches
  // an armed-and-recording motion track's binding, append a raw sample —
  // UNLESS a punch window is active and the current transport position is
  // outside [punchIn, punchOut). During pre-roll (before punchIn) and at/
  // after punchOut, audio/transport keep running but capture is skipped.
  const t = transport.position + (performance.now() - transport.playStartedAtMs) / 1000;
  const punchActive = transport.punchIn !== null && transport.punchOut !== null;
  const withinPunch = !punchActive || (t >= transport.punchIn && t < transport.punchOut);
  const nowMs = performance.now();
  for (const rec of transport.activeRecorders.values()) {
    if (
      rec.binding &&
      rec.binding.device === msg.device &&
      rec.binding.channel === msg.channel &&
      rec.binding.controller === msg.controller
    ) {
      if (!withinPunch) {
        // Pre-roll (or past punch-out): no capture. But a move during the
        // pre-roll is the performer getting into position, so it becomes the
        // value held from punch-in until the first captured sample (the
        // gap-fill). It used to keep the value from when Play was pressed,
        // which wrote a jump to the OLD fader position at punch-in (found
        // driving the real GUI: 158.7 -> 51.0 -> 171.5 within 43 ms).
        if (!rec.seeded) rec.gapFillValue = ccToTrackValue(rec, msg.value);
        continue;
      }
      // Live mute gate: checked against transport.trackFlags (in-memory,
      // authoritative — see its own comment) on EVERY incoming CC, not
      // once at arm-time. A track muted mid-pass stops accepting new
      // samples from this exact message onward — no stop/restart of the
      // recording pass needed, and no disk read involved in deciding
      // this. (Un-muting mid-pass symmetrically resumes capture on the
      // next CC — there is deliberately no "once muted, stays excluded
      // for the rest of this pass" latch; muted is a live gate, matching
      // how `muted` already behaves for the serial-tick hardware output
      // below.) rec.trackId may have no transport.trackFlags entry if a
      // test harness built activeRecorders directly without going
      // through trackFlags at all — default to not-muted in that case.
      const flags = transport.trackFlags.get(rec.trackId);
      if (flags && flags.muted) continue;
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
      // anything arriving sooner is held (newest wins) and committed at the
      // end of the window — see the trailing-edge flush below — so the
      // fader is sampled at a fixed cadence but its final resting value
      // is never lost.
      const SAMPLE_INTERVAL_MS = 1000 / 30;
      const value = ccToTrackValue(rec, msg.value);
      if (rec.lastAcceptedAtMs !== null && (nowMs - rec.lastAcceptedAtMs) < SAMPLE_INTERVAL_MS) {
        // TRAILING-EDGE FLUSH: don't just drop a throttled sample. Keep the
        // newest one as rec.pending and commit it once the 33ms window has
        // elapsed (or at finalize, whichever comes first). Without this, the
        // LAST CC of a gesture was lost whenever it landed inside the window
        // of the previous accepted sample, so the recorded curve ended at a
        // value the fader never rested at (found in a browser E2E pass:
        // faders dragged to ~176 recorded a final value of ~169).
        rec.pending = { t, value };
        if (!rec.pendingTimer) {
          const wait = Math.max(0, SAMPLE_INTERVAL_MS - (nowMs - rec.lastAcceptedAtMs));
          rec.pendingTimer = setTimeout(() => {
            rec.pendingTimer = null;
            if (transport.activeRecorders.get(rec.trackId) !== rec) return; // pass ended / track disarmed
            flushPendingSample(rec, performance.now());
          }, wait);
        }
        continue;
      }
      rec.pending = null; // superseded by this newer, accepted sample
      acceptRecorderSample(rec, t, value, nowMs);
    }
  }
}

// ---------------------------------------------------------------------------
// LIVE FADER -> HARDWARE WHILE STOPPED
// ---------------------------------------------------------------------------
// mixer.js has always documented that dragging a fader when not recording
// "drives live hardware", but moves were only ever sent by
// startSerialTicker(), which does nothing unless the transport is playing.
// While playing, tracks follow their automation (DAW semantics) and an
// armed+recording track follows the live fader via rec.liveValue; this
// covers the remaining case: stopped/paused, so you can position a servo by
// hand. Throttled to 30 moves/s per CC with a trailing send, so the final
// position of a gesture always goes out.
const IDLE_DRIVE_INTERVAL_MS = 1000 / 30;
const idleDrive = new Map(); // bindingKey -> { lastSentAt, pending, timer }

function driveIdleHardware(msg) {
  if (!serialLink.isOpen) return;
  // The playback service owns the motors while it runs (same rule as the
  // transport ticker): a touched — or noisy — fader must not fight it.
  if (playbackService.isRunning) return;
  const key = bindingKey(msg);
  const st = idleDrive.get(key) || { lastSentAt: 0, pending: null, timer: null };
  idleDrive.set(key, st);
  const now = performance.now();
  if (now - st.lastSentAt >= IDLE_DRIVE_INTERVAL_MS) {
    st.pending = null;
    st.lastSentAt = now;
    sendIdleMoves(msg);
    return;
  }
  st.pending = msg;
  if (!st.timer) {
    st.timer = setTimeout(() => {
      st.timer = null;
      const m = st.pending;
      st.pending = null;
      if (!m || transport.state === 'playing' || transport.state === 'recording' || playbackService.isRunning) return;
      st.lastSentAt = performance.now();
      sendIdleMoves(m);
    }, IDLE_DRIVE_INTERVAL_MS - (now - st.lastSentAt));
  }
}

function sendIdleMoves(msg) {
  const doc = currentDoc();
  if (!doc || !serialLink.isOpen) return;
  const byNode = new Map();
  for (const track of doc.motionTracks || []) {
    const b = track.midiBinding;
    if (!b || b.device !== msg.device || b.channel !== msg.channel || b.controller !== msg.controller) continue;
    if (!track.hardwareTarget || track.hardwareTarget.nodeId === undefined) continue;
    const flags = transport.trackFlags.get(track.id);
    if (flags ? flags.muted : track.muted) continue;
    const value = ccToTrackValue(track, msg.value);
    const entry = byNode.get(track.hardwareTarget.nodeId) || { node: track.hardwareTarget.nodeId };
    if (track.hardwareTarget.axis === 'x') entry.x = value;
    else if (track.hardwareTarget.axis === 'y') entry.y = value;
    else if (track.hardwareTarget.axis === 'relay') entry.relay = value === 1;
    byNode.set(track.hardwareTarget.nodeId, entry);
  }
  for (const cmd of byNode.values()) {
    try { serialLink.move(cmd); } catch (e) { /* not connected */ }
  }
}

// Commits a throttled-and-held sample (see the trailing-edge flush in
// handleIncomingMidiCc). Called from the hold timer and from finalize.
function flushPendingSample(rec, nowMs) {
  if (rec.pendingTimer) { clearTimeout(rec.pendingTimer); rec.pendingTimer = null; }
  const p = rec.pending;
  rec.pending = null;
  if (p) acceptRecorderSample(rec, p.t, p.value, nowMs);
}

// Accepts one capture sample into a recorder (after the 30/sec throttle
// has decided it may pass): no-op filter, gap-fill seeding, push + broadcast.
function acceptRecorderSample(rec, t, value, nowMs) {
  // Value-based no-op filter (on top of the time-based 30Hz cap above):
  // if the control genuinely hasn't moved since the last ACCEPTED
  // sample, there's nothing new to capture or redraw — skip without
  // even advancing the throttle clock, so the next real movement is
  // judged against the last REAL change, not this no-op tick. This is
  // the low-risk "compress the datastream" improvement from req #2
  // (see README \"Realtime datastream — what was/wasn't done\" for the
  // other options considered and why they weren't adopted).
  if (typeof rec.lastAcceptedValue === 'number' && value === rec.lastAcceptedValue) {
    return;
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
  playStartedAtMs: null, // performance.now() (monotonic: immune to system clock steps) when play/record last (re)started, used to extrapolate
  activeRecorders: new Map(), // trackId -> {trackId, binding, min, max, samples:[{t,v}]}
  serialTickInterval: null,
  // Punch-in/out window for the CURRENT/LAST-armed recording pass, in
  // seconds, or null when no punch segment is set (ordinary full-pass
  // record). Set by the 'arm_record' WS message, cleared by disarm.
  punchIn: null,
  punchOut: null,
  preroll: 2, // seconds, adjustable via arm_record's `preroll` field
  // Shared GUI state (every connected GUI mirrors these):
  recordArmed: false, // the Record button
  punchRange: null, // {punchIn, punchOut} drawn on the ruler, or null
  // The connection whose Web Audio clock drives the transport (the one that
  // last pressed Play or sought). Only its periodic position updates are
  // accepted, so several playing GUIs can't fight over the position.
  clockOwner: null,
  // ---------------------------------------------------------------------
  // AUTHORITATIVE, IN-MEMORY per-track armed/muted state.
  //
  // See README "Recording-arm/mute state architecture (in-memory
  // authority, not disk round-trip)" for the full design writeup. Short
  // version: real multitrack DAWs hold record-arm/mute as live session
  // state, updated synchronously the instant the user toggles it — NOT
  // as a value that must round-trip through disk before the engine's
  // own record-decision logic can see it. This Map is that live session
  // state for THIS server process, authoritative for every subsystem
  // that needs to react to arm/mute the instant it changes:
  // arm_record's activeRecorders build, startSerialTicker's per-tick
  // mute check, and (for free, as a consequence of being the single
  // shared Map rather than per-connection state) every connected
  // browser tab/client, since Node's WS message handling is
  // single-threaded/sequential per connection — there is no "disk read"
  // step between a set_track_flags message landing and this Map
  // reflecting it, so there is no window for a race against
  // arm_record/play/capture.
  //
  // trackId -> { armed: bool, muted: bool }. Populated on 'select_project'
  // from the loaded doc (disk is the source of truth for INITIAL state,
  // before anything is "live" yet) and from then on updated ONLY by
  // 'set_track_flags' WS messages — never silently overwritten by a
  // later disk re-read while a project is actively selected (see the
  // 'select_project' handler below: re-selecting the SAME project only
  // seeds entries that don't already exist, so a reloading/second
  // browser tab can't stomp on live state another tab just set).
  trackFlags: new Map(),
};

function currentDoc() {
  return transport.projectId ? store.loadProject(transport.projectId) : null;
}

function startSerialTicker() {
  if (transport.serialTickInterval) return;
  transport.serialTickInterval = setInterval(() => {
    if (transport.state !== 'playing' && transport.state !== 'recording') return;
    const elapsedMs = performance.now() - transport.playStartedAtMs;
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
    // While the playback service runs it owns the hardware: a GUI playing at
    // the same time previews in the browser only, so the motors don't get
    // two competing streams.
    if (playbackService.isRunning) return;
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
    // Live mute gate for hardware output: computeMoveCommands() filters
    // on track.muted, which here would otherwise come straight from the
    // disk doc — exactly the stale-disk-read problem this whole redesign
    // removes for recording-arm. Build an effective track list for THIS
    // tick where `muted` is overridden from transport.trackFlags (the
    // in-memory, always-current value) whenever a live entry exists,
    // so toggling Mute mid-pass (or mid-playback) is reflected on the
    // very next 20Hz tick — no disk round-trip, no restart needed. A
    // track with no trackFlags entry (e.g. one that's never had
    // select_project/set_track_flags touch it) keeps using whatever
    // `muted` the disk doc says, unchanged from previous behavior.
    const effectiveTracks = doc.motionTracks.map((track) => {
      const flags = transport.trackFlags.get(track.id);
      return flags ? { ...track, muted: flags.muted } : track;
    });
    for (const cmd of computeMoveCommands(effectiveTracks, t, liveOverrides)) {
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

function broadcast(msg, except = null) {
  const data = JSON.stringify(msg);
  for (const client of wss.clients) {
    if (client.readyState === 1 && client !== except) client.send(data);
  }
  if (wssSecure) {
    for (const client of wssSecure.clients) {
      if (client.readyState === 1 && client !== except) client.send(data);
    }
  }
}

let nextClientId = 1;
wss.on('connection', (ws) => {
  ws.clientId = `c${nextClientId++}-${uuidv4().slice(0, 8)}`;
  const faders = [...lastKnownMidiValue.entries()].map(([k, value]) => { const [device, channel, controller] = k.split('||'); return { device, channel: Number(channel), controller: Number(controller), value }; });
  ws.send(JSON.stringify({ type: 'hello', clientId: ws.clientId, transport: publicTransportState(), playbackService: playbackService.status(), faders, hwNodes: publicNodes() }));
  ws.send(JSON.stringify({ type: 'host_audio', ...transportAudio.status() }));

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
    position: transportPositionNow(), // live position while running, not the last sync
    recordingTracks: [...transport.activeRecorders.keys()],
    punchIn: transport.punchIn,
    punchOut: transport.punchOut,
    preroll: transport.preroll,
    recordArmed: transport.recordArmed,
    punchRange: transport.punchRange,
    clockOwner: transport.clockOwner,
  };
}

function handleWsMessage(msg, ws) {
  switch (msg.type) {
    case 'select_project': {
      if (typeof msg.projectId !== 'string' || !msg.projectId) break;
      if (msg.projectId !== transport.projectId) {
        // Switching project: every GUI follows (see the transport handler in
        // app.js), and the transport starts fresh at 0 instead of carrying the
        // previous project's position over.
        if (transport.state === 'playing' || transport.state === 'recording') finalizeRecorders();
        transport.state = 'stopped';
        transport.position = 0;
        transport.playStartedAtMs = null;
        transport.recordArmed = false;
        transport.punchRange = null;
        transport.activeRecorders.clear();
        transport.punchIn = null;
        transport.punchOut = null;
        transportAudio.stop().catch(() => {});
      }
      transport.projectId = msg.projectId;
      { const d = store.loadProject(msg.projectId); if (d && d.serialPort) { serialAuto = true; ensureSerial('project opened'); } }
      // Seed transport.trackFlags from disk ONLY for tracks not already
      // present in the live Map. Disk is the source of truth for INITIAL
      // state (nothing is "live" yet for a track id we've never seen),
      // but once a track's flags are live here they are never silently
      // overwritten by a later disk re-read — e.g. re-selecting the same
      // project from a second browser tab, or this same tab reloading,
      // must NOT stomp on armed/muted state that a 'set_track_flags'
      // message already set for a still-connected session. This also
      // means the shared Map is correctly the same object regardless of
      // which/how-many connections are live — see trackFlags' own
      // comment above for why that gives multi-tab consistency for free.
      const doc = store.loadProject(msg.projectId);
      if (doc) {
        for (const track of doc.motionTracks || []) {
          if (!transport.trackFlags.has(track.id)) {
            transport.trackFlags.set(track.id, { armed: !!track.armed, muted: !!track.muted });
          }
        }
        transportAudio.prerender(doc);
      }
      broadcast({ type: 'transport', origin: ws && ws.clientId, ...publicTransportState() });
      break;
    }
    case 'set_track_flags': {
      // THE authoritative, synchronous update: applied immediately to
      // the in-memory session state the instant this WS message is
      // processed, with no disk round-trip anywhere in this handler.
      // Because ws message handling is sequential per the Node event
      // loop, by the time this handler returns, transport.trackFlags
      // reflects the new value for every subsequent synchronous or
      // later-queued handler (arm_record, handleIncomingMidiCc,
      // startSerialTicker's next tick) — there is no window in which a
      // disk read could observe a stale value, because nothing in the
      // recording-decision path reads disk for these two fields anymore.
      // The current entry's OTHER field (whichever of armed/muted this
      // message doesn't mention) is preserved rather than reset, so a
      // mute-only toggle can't accidentally clear an unrelated arm state
      // or vice versa.
      if (typeof msg.trackId !== 'string') break;
      const prev = transport.trackFlags.get(msg.trackId) || { armed: false, muted: false };
      const next = {
        armed: typeof msg.armed === 'boolean' ? msg.armed : prev.armed,
        muted: typeof msg.muted === 'boolean' ? msg.muted : prev.muted,
      };
      transport.trackFlags.set(msg.trackId, next);
      // If this track is CURRENTLY an active recorder and its armed flag
      // just went false, drop it from activeRecorders immediately rather
      // than waiting for the next arm_record — matches the DAW mental
      // model that un-arming mid-pass should stop capture for that track
      // right away. (Muting does NOT remove it from activeRecorders —
      // capture and hardware-output mute are orthogonal; mute only gates
      // the serial tick / mixer display, per the pre-existing semantics
      // of `muted` elsewhere in this codebase.)
      if (!next.armed) transport.activeRecorders.delete(msg.trackId);
      broadcast({ type: 'track_flags', trackId: msg.trackId, armed: next.armed, muted: next.muted });
      break;
    }
    case 'transport_position': {
      // frontend's Web Audio clock is authoritative; keep backend in sync
      // for serial ticking + recording timestamps without drifting.
      // periodic: the clock owner's running update (relayed to the other
      // GUIs as transport_tick for drift correction). Otherwise it's a seek:
      // the sender becomes the clock owner and every GUI jumps there.
      if (typeof msg.position !== 'number') break;
      if (msg.periodic && transport.clockOwner && ws && ws.clientId !== transport.clockOwner) break;
      transport.position = msg.position;
      transport.playStartedAtMs = performance.now();
      const running = transport.state === 'playing' || transport.state === 'recording';
      if (running) {
        transportAudio.sync(currentDoc(), msg.position).catch(() => {});
      }
      if (msg.periodic) {
        if (running) broadcast({ type: 'transport_tick', position: msg.position }, ws);
      } else {
        if (ws && ws.clientId) transport.clockOwner = ws.clientId;
        broadcast({ type: 'transport', origin: ws && ws.clientId, ...publicTransportState() });
      }
      break;
    }
    case 'set_punch': {
      // The punch range drawn on the ruler + pre-roll, shared by every GUI.
      const range = (typeof msg.punchIn === 'number' && typeof msg.punchOut === 'number') ? { punchIn: msg.punchIn, punchOut: msg.punchOut } : null;
      if (typeof msg.preroll === 'number' && msg.preroll >= 0) transport.preroll = msg.preroll;
      transport.punchRange = range;
      broadcast({ type: 'punch', punchRange: range, preroll: transport.preroll }, ws);
      break;
    }
    case 'edit_preview': {
      // Live, unsaved preview of an edit gesture in progress (a point or clip
      // being dragged) so other GUIs follow it as it moves. The saved result
      // still arrives as project_changed when the gesture ends.
      broadcast({ ...msg, origin: ws && ws.clientId }, ws);
      break;
    }
    case 'set_host_audio': {
      const playing = transport.state === 'playing' || transport.state === 'recording';
      transportAudio.setEnabled(!!msg.enabled, { playing, doc: currentDoc(), positionNow: transportPositionNow }).catch(() => {});
      break;
    }
    case 'play': {
      if (typeof msg.position === 'number') transport.position = msg.position;
      transport.state = transport.activeRecorders.size > 0 ? 'recording' : 'playing';
      transport.playStartedAtMs = performance.now();
      if (ws && ws.clientId) transport.clockOwner = ws.clientId;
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
            rec.gapFillValue = ccToTrackValue(rec, lastRaw);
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
      transportAudio.play(currentDoc(), transportPositionNow).catch(() => {});
      broadcast({ type: 'transport', origin: ws && ws.clientId, ...publicTransportState() });
      break;
    }
    case 'pause': {
      finalizeRecorders();
      transport.position = msg.position !== undefined ? msg.position : transport.position;
      transport.state = 'paused';
      transportAudio.stop().then(() => transportAudio.prerender(currentDoc())).catch(() => {});
      broadcast({ type: 'transport', origin: ws && ws.clientId, ...publicTransportState() });
      break;
    }
    case 'stop': {
      // Stop halts and does NOT reset position.
      finalizeRecorders();
      transport.position = msg.position !== undefined ? msg.position : transport.position;
      transport.state = 'stopped';
      transportAudio.stop().then(() => transportAudio.prerender(currentDoc())).catch(() => {});
      broadcast({ type: 'transport', origin: ws && ws.clientId, ...publicTransportState() });
      break;
    }
    case 'goto_start': {
      transport.position = 0;
      transport.playStartedAtMs = performance.now(); // a jump while playing restarts the elapsed-time clock from here
      if ((transport.state === 'playing' || transport.state === 'recording') && ws && ws.clientId) transport.clockOwner = ws.clientId; // a jump while playing takes control, like a timeline seek
      if (transport.state === 'playing' || transport.state === 'recording') transportAudio.sync(currentDoc(), 0).catch(() => {});
      broadcast({ type: 'transport', origin: ws && ws.clientId, ...publicTransportState() });
      break;
    }
    case 'goto_end': {
      transport.position = msg.end || transport.position;
      transport.playStartedAtMs = performance.now();
      if ((transport.state === 'playing' || transport.state === 'recording') && ws && ws.clientId) transport.clockOwner = ws.clientId; // a jump while playing takes control, like a timeline seek
      if (transport.state === 'playing' || transport.state === 'recording') transportAudio.sync(currentDoc(), transport.position).catch(() => {});
      broadcast({ type: 'transport', origin: ws && ws.clientId, ...publicTransportState() });
      break;
    }
    case 'arm_record': {
      // ---------------------------------------------------------------
      // PRIMARY SOURCE OF TRUTH: transport.trackFlags (in-memory,
      // continuously authoritative — see its own comment above). This
      // Map is updated synchronously by every 'set_track_flags' message
      // that has landed by the time THIS message is processed (ws
      // message handling is sequential per connection on the Node event
      // loop, and the Map is shared across all connections), so reading
      // it here can NEVER observe a value older than the user's actual
      // last click — there is no disk round-trip in this path at all
      // for armed/muted.
      //
      // This supersedes the previous pass's fix, which trusted a
      // `trackIds` snapshot carried ONCE inside this very message. That
      // fix closed ONE specific race (checkbox-click then immediate
      // Record-click) but left the underlying problem — disk being in
      // the critical path for an inherently time-sensitive flag — in
      // place for every OTHER way armed/muted could change (e.g. a mute
      // toggle mid-pass, or a different field's PATCH landing at an
      // inconvenient moment). See README for the full writeup of why
      // this is an architectural fix, not another patch.
      //
      // `trackIds` is KEPT as an additional, optional safety-net input
      // (defense in depth) for callers that pass it (older/alternate
      // clients, or direct test harnesses bypassing set_track_flags
      // entirely): if given, a track must be in BOTH trackIds AND have
      // trackFlags.armed === true to be armed. If trackFlags has no
      // entry at all for a track (e.g. a client that never sent
      // select_project nor set_track_flags for it), trackIds alone is
      // honored for that id so direct test harnesses that only ever
      // speak the old protocol keep working. For NORMAL frontend usage,
      // trackFlags is already the complete and current picture by
      // itself and trackIds is redundant but harmless.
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
        const trackIdSet = Array.isArray(msg.trackIds) ? new Set(msg.trackIds) : null;
        const candidateTracks = doc.motionTracks.filter((t) => {
          const flags = transport.trackFlags.get(t.id);
          if (flags) return flags.armed; // trackFlags present: authoritative, trackIds (if any) is just extra belt-and-suspenders, not consulted for the decision
          return trackIdSet ? trackIdSet.has(t.id) : false; // no live flags yet for this id: fall back to the snapshot/disk-armed field
        });
        for (const track of candidateTracks) {
          // Safety re-validation against the authoritative disk doc:
          // even when trusting trackFlags for the ARM decision, a track
          // must STILL actually exist right now (e.g. it wasn't deleted
          // moments ago) before it's armed server-side.
          //
          // BUG FIX -- "while recording, if previous automation data is
          // present on the track, the previous automation takes control
          // over the fader and my actions ... produce no new recorded
          // samples": this USED to require track.midiBinding to already
          // exist before a track could become an active recorder at
          // all. But a motion track's MIDI binding is only ever
          // assigned LAZILY, on the fader's first-ever drag (see
          // mixer.js's ensureBinding()) -- a track that has pre-existing
          // curve data but has NEVER been dragged before (an ordinary
          // case: recorded in a different session, or being re-recorded
          // for the first time this session) has midiBinding: null
          // right up until that first drag. Requiring a binding at
          // arm-time meant arming such a track was silently a no-op --
          // it never made it into activeRecorders, transport.state
          // stayed 'playing' instead of 'recording' (see the 'play'
          // case below, which checks activeRecorders.size), and every
          // subsequent drag's CC messages had nothing in
          // activeRecorders to match against in handleIncomingMidiCc --
          // hence "no new recorded samples", while the OLD curve kept
          // visibly driving the fader via the frontend's raf loop
          // (which only skips a track once it's actually in
          // transportState.recordingTracks -- confirmed server-side
          // recordingTracks really was [] for an unbound armed track
          // via a real reproduction).
          //
          // Fix: register the recorder regardless of whether a binding
          // exists yet (binding: null is fine -- handleIncomingMidiCc's
          // match against null always fails, which is correct: no CC
          // can be captured for a track with no controller assigned
          // yet). The other half of the fix is in the PATCH
          // .../motion-tracks/:trackId route below, which now
          // back-fills activeRecorders' binding the MOMENT the track
          // actually gets one (the auto-bind PATCH fired by the first
          // drag), so capture starts working immediately without
          // needing the user to disarm/re-arm.
          transport.activeRecorders.set(track.id, {
            trackId: track.id,
            binding: track.midiBinding || null,
            min: track.min,
            max: track.max,
            relay: isRelayTrack(track), // on/off: CCs become 0/1 (see ccToTrackValue)
            samples: [],
            lastAcceptedAtMs: null, // 30/sec capture-rate throttle state, per track per pass
            lastAcceptedValue: null, // value-based no-op filter state
            liveValue: null, // latest accepted sample value, for live hardware drive (see startSerialTicker)
          });
        }
      }
      transport.recordArmed = true;
      broadcast({ type: 'armed', recordArmed: true, tracks: [...transport.activeRecorders.keys()], punchIn: transport.punchIn, punchOut: transport.punchOut, preroll: transport.preroll });
      break;
    }
    case 'disarm_record': {
      transport.activeRecorders.clear();
      transport.punchIn = null;
      transport.punchOut = null;
      transport.recordArmed = false;
      broadcast({ type: 'armed', recordArmed: false, tracks: [], punchIn: null, punchOut: null, preroll: transport.preroll });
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
      flushPendingSample(rec, performance.now()); // don't lose a held trailing sample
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
        interp: rec.relay ? 'step' : 'linear', // a relay switches at the sample, never ramps
      }));
      // ---- TAPE-STYLE PROGRESSIVE ERASURE (finalize side) ----
      // Supersedes the previous pass's "replace the ENTIRE nominal
      // window regardless of where capture actually stopped" approach.
      // A real tape recorder's erase head only ever erases/replaces
      // whatever it actually passed over, so the splice boundary here
      // must be based on where THIS pass's capture genuinely reached —
      // rec.samples' LAST entry's timestamp — not the nominal window end
      // (punchOut for punch mode, or "the rest of the track" for a
      // normal full pass). `actualEnd`:
      //  - punch mode: the last captured sample's t, clamped up to
      //    punchOut (capture already only writes inside [punchIn,
      //    punchOut), so this is normally <= punchOut already; the
      //    clamp just guards float-edge cases). If the pass ran all the
      //    way to punchOut this equals punchOut and matches today's
      //    full-window-replace result exactly — no regression for the
      //    common case of a punch pass that completes normally.
      //  - non-punch (open-ended full pass): there is no nominal window
      //    end to compare against — the pass naturally ends wherever it
      //    was stopped, so actualEnd is simply the last captured
      //    sample's t. Everything from there onward (any OLD points
      //    that extended further than this pass reached, e.g. a track
      //    whose curve already had automation past the stop point) is
      //    PRESERVED rather than nuked, which is the actual behavior
      //    change from last pass's unconditional full-curve replace.
      // rec.windowStart (set in the 'play' handler for every recorder,
      // punch or not) is the left boundary either way — everything
      // before it is untouched "before this pass started" data.
      const lastSampleT = rec.samples[rec.samples.length - 1].t;
      const actualEnd = punchActive ? Math.min(Math.max(lastSampleT, rec.windowStart), transport.punchOut) : lastSampleT;
      try {
        const track = store.findMotionTrack(doc, rec.trackId);
        track.curve.points = splicePoints(track.curve.points, points, rec.windowStart, actualEnd);
      } catch (e) { /* track removed mid-recording */ }
    }
    store.saveProject(doc);
    broadcast({ type: 'recording_finalized', projectId: doc.id });
    notifyProjectChanged(doc.id);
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

// ---------------------------------------------------------------------------
// Boot-time autostart for the headless installation runtime — "set up the
// service to run by default after reboot, running the assigned selected
// project." Entirely opt-in via environment variables (unset = today's
// unchanged behavior: nothing auto-starts, matches every session before
// this). See README "Running as a boot service (systemd)" for the full
// setup writeup — this is the piece systemd's unit file actually relies on.
//
// AUTOSTART_SERIAL_PORT: if set, connects to this serial path (e.g.
// /dev/ttyACM0) before anything else — the playback service drives motion
// over this same serialLink, so hardware must be connected before the loop
// starts for the very first tick to actually reach real servos.
//
// AUTOSTART_PROJECT_ID: if set, starts playbackService looping this project
// once the HTTP server is confirmed listening (not before — avoids a
// narrow startup race where a request landing before `server.listen`'s own
// callback fires would hit a not-yet-bound socket). A bad/missing project
// id logs an error and leaves the server otherwise fully functional rather
// than crashing the whole process over a typo in a systemd Environment=
// line — someone can still fix it via the GUI without a restart.
// ---------------------------------------------------------------------------
async function autostart() {
  // The service to resume: AUTOSTART_PROJECT_ID, or the one left running
  // (service.json). Started before connecting so its project's Master wins.
  const saved = loadServiceState();
  const projectId = process.env.AUTOSTART_PROJECT_ID || (saved && saved.running && saved.projectId);
  if (projectId) {
    try {
      await playbackService.start(projectId);
      console.log(`Autostart: playback service looping project ${projectId}${process.env.AUTOSTART_PROJECT_ID ? '' : ' (it was running when the server stopped)'}`);
    } catch (e) {
      console.error(`Autostart: failed to start playback service for project ${projectId}: ${e.message}`);
    }
  }
  await ensureSerial('startup');
}
server.once('listening', () => { autostart().catch((e) => console.error('Autostart failed:', e)); });

module.exports = { app, server, transport, serialLink };
// transport + serialLink are exported in addition to app/server SOLELY so
// test/*.js can drive real WS traffic against a live instance (see
// test/arm_mute_architecture.test.js) and substitute a fake serial port
// object to observe generated move commands without real hardware — this
// does not change any runtime behavior, it's just visibility for tests.
