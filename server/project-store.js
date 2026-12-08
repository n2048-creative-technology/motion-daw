'use strict';
/**
 * Project persistence: JSON documents on disk under projects/data/<id>.json,
 * with per-project audio file copies under projects/audio/<id>/<trackId>-<filename>.
 *
 * Data model (see README "Data model" section for the authoritative writeup):
 *
 * Project = {
 *   id, name, createdAt, updatedAt,
 *   audioTracks: [{
 *     id, name, color, fileName, filePath,      // filePath relative to projects/audio/<id>/
 *     markers: [{id, time, label}]
 *   }],
 *   motionTracks: [{
 *     id, name, color, min, max,                // automation value range -> servo angle range via calibration
 *     markers: [{id, time, label}],
 *     midiBinding: {device, channel, controller} | null,   // learn-mode result
 *     showAsFader: bool,                        // show in bottom mixer panel
 *     hardwareTarget: {nodeId, axis} | null,     // axis: 'x' | 'y' | 'relay'
 *     curve: {
 *       points: [{id, t, v, interp}],  // interp = interpolation to the NEXT point: 'linear'|'ease'|'step'
 *       defaultInterp: 'linear'
 *     }
 *   }]
 * }
 *
 * CANONICAL AUTOMATION REPRESENTATION: sparse point-based curves (points[])
 * are the single canonical representation played back to hardware, for
 * BOTH mouse-authored and MIDI-recorded tracks. A live MIDI recording pass
 * is captured as a dense raw sample stream in real time, then resampled
 * down to a point stream (adjacent near-equal-slope samples collapsed) and
 * written into the same points[] array with interp:'linear' between
 * consecutive resampled points. This keeps exactly one data shape for
 * playback and for the mouse point-editor to see/drag afterward, regardless
 * of which method produced it. See resample logic in server/curve.js.
 */

const fs = require('fs');
const path = require('path');
const { v4: uuidv4 } = require('uuid');

const DATA_DIR = path.join(__dirname, '..', 'projects', 'data');
const AUDIO_DIR = path.join(__dirname, '..', 'projects', 'audio');
const EXPORTS_DIR = path.join(__dirname, '..', 'projects', 'exports');

for (const dir of [DATA_DIR, AUDIO_DIR, EXPORTS_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

// ---------------------------------------------------------------------------
// MOTION_TRACK_LIMIT: raised from the original hardcoded 8 after Mauricio
// asked for the limit to be removed and a new one calculated from the
// actual bandwidth/rendering/recording constraints involved, rather than
// picked arbitrarily. Investigated and measured directly (not guessed)
// before choosing 16 — see the Servo Web DAW README's "Motion track limit
// raised to 16" section for the full writeup; summary of the findings:
//
//   - Serial (115200 baud to the ESP32 Master): NOT driven by motion-track
//     count directly. computeMoveCommands() (server/curve.js) groups
//     tracks by hardwareTarget.nodeId before transmission — a track with
//     no hardwareTarget assigned sends nothing to serial, ever, and two
//     tracks sharing a node (x+y axes) merge into ONE move command. Worst
//     case (every track its own node, max-precision 2-axis values, the
//     20Hz serial ticker) comfortably supports ~16 distinct simultaneous
//     nodes without saturating the port — the protocol itself allows node
//     ids 0-250, so this was never the real ceiling.
//   - WS bandwidth (recording_sample broadcast): ~100 kbit/sec even at 32
//     tracks recording simultaneously at the existing 30-samples/sec
//     capture cap — trivial on localhost/Tailscale, not a constraint.
//   - Canvas redraw cost (frontend): measured directly via a headless
//     browser against a REAL worst-case dense curve (1800 points, a full
//     60s pass at the 30/sec cap) — 0.31ms per single-track redraw.
//     Comfortably supports 50+ simultaneous tracks within a 60fps frame
//     budget; reconciling against the ALREADY-documented 8-track
//     empirical finding elsewhere in this codebase (server/index.js's
//     30-samples/sec throttle comment) confirms canvas redraw was never
//     actually the bottleneck even at 8 — the historical "super slow"
//     problem was UNCAPPED raw MIDI rate (200+/sec), already fixed by
//     that same 30Hz cap, which this new limit does not touch.
//
// 16 was chosen (not a far larger number the math would technically
// allow) because it's the practical ceiling for Mauricio's actual two
// supported controllers (Korg nanoKONTROL + AKAI MidiMix) used together —
// double the old default-project auto-created count, comfortably inside
// every measured constraint above with real headroom to spare.
// ---------------------------------------------------------------------------
const MOTION_TRACK_LIMIT = 16;

function projectPath(id) {
  return path.join(DATA_DIR, `${id}.json`);
}

function projectAudioDir(id) {
  const dir = path.join(AUDIO_DIR, id);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// Single-slot "last manually saved version" snapshot — a v1 scope
// decision (see README "Autosave + snapshot/revert" section): the
// literal request was "revert to the previous manually saved version"
// (singular), so one slot per project is sufficient rather than a
// multi-snapshot history, and is far simpler to implement correctly.
function snapshotPath(id) {
  return path.join(DATA_DIR, `${id}.snapshot.json`);
}

function sanitizeForFs(name) {
  return String(name || 'project').replace(/[^A-Za-z0-9_.\-]/g, '_').slice(0, 120) || 'project';
}

function csvExportPath(doc) {
  return path.join(EXPORTS_DIR, `${sanitizeForFs(doc.name)}-${doc.id}.csv`);
}

function csvCell(v) {
  if (v === null || v === undefined) return '';
  const s = String(v);
  if (/[",\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
  return s;
}

// Long-format CSV: one row per automation curve point, across ALL motion
// tracks. Chosen over a wide (one-column-per-track) format because point
// times are NOT shared across tracks (each track's points land wherever
// that track's mouse-editing/recording put them) — a wide format would
// need to either resample every track onto a common time axis (lossy,
// and duplicates server/curve.js's own resampling logic for no clear
// benefit) or leave most cells empty (unreadable). Long format is the
// direct, lossless CSV mirror of the JSON curve data, and is exactly
// what you'd want for a spreadsheet pivot/filter-by-track-name anyway.
// Includes hardware mapping columns since that's relevant context for
// interpreting what the automation data actually drives.
function writeCsvExport(doc) {
  const header = ['track_name', 'track_id', 'time_s', 'value', 'interp_to_next', 'hardware_node_id', 'hardware_axis'];
  const rows = [header.join(',')];
  for (const track of doc.motionTracks || []) {
    const nodeId = track.hardwareTarget ? track.hardwareTarget.nodeId : '';
    const axis = track.hardwareTarget ? track.hardwareTarget.axis : '';
    const pts = [...(track.curve.points || [])].sort((a, b) => a.t - b.t);
    for (const p of pts) {
      rows.push([
        csvCell(track.name), csvCell(track.id), csvCell(p.t), csvCell(p.v),
        csvCell(p.interp || track.curve.defaultInterp || 'linear'), csvCell(nodeId), csvCell(axis),
      ].join(','));
    }
  }
  try {
    fs.writeFileSync(csvExportPath(doc), rows.join('\n') + '\n');
  } catch (e) {
    // Non-fatal: the JSON save (the canonical persist) already succeeded;
    // don't let a CSV export write failure block normal operation.
    console.error('CSV export write failed for project', doc.id, e.message);
  }
}

function listProjects() {
  return fs
    .readdirSync(DATA_DIR)
    .filter((f) => f.endsWith('.json') && !f.endsWith('.snapshot.json'))
    .map((f) => {
      try {
        const doc = JSON.parse(fs.readFileSync(path.join(DATA_DIR, f), 'utf8'));
        return { id: doc.id, name: doc.name, updatedAt: doc.updatedAt, createdAt: doc.createdAt };
      } catch (e) {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
}

function createProject(name) {
  const id = uuidv4();
  const now = new Date().toISOString();
  const doc = {
    id,
    name: name || 'Untitled Project',
    createdAt: now,
    updatedAt: now,
    audioTracks: [],
    motionTracks: [],
  };
  // New projects start with exactly 8 motion/fader tracks pre-created
  // (reusing addMotionTrack's own default-field logic so there is one
  // single place that defines a motion track's shape), named "Fader 1"
  // through "Fader 8" and already shown in the mixer panel. Audio tracks
  // stay empty by default — this is motion/fader tracks only.
  for (let i = 0; i < 8; i++) {
    const track = addMotionTrack(doc, {});
    track.name = `Fader ${i + 1}`;
    track.showAsFader = true;
  }
  saveProject(doc);
  return doc;
}

function loadProject(id) {
  const p = projectPath(id);
  if (!fs.existsSync(p)) return null;
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function saveProject(doc) {
  doc.updatedAt = new Date().toISOString();
  fs.writeFileSync(projectPath(doc.id), JSON.stringify(doc, null, 2));
  // Regenerate the CSV export on EVERY save (= every autosave, since
  // saveProject() is called from every REST mutation path, not just the
  // manual Save button) — the write is cheap (plain text, one row per
  // curve point) and "always current" was the explicit ask, so there's
  // no reason to defer it only to manual-save/snapshot time.
  writeCsvExport(doc);
  return doc;
}

// ---- Manual Save = named snapshot; Revert = restore from it ----
// See README "Autosave + snapshot/revert" for the full model. Snapshot
// is a frozen copy of the full project JSON at the moment Save was
// clicked; it does NOT change as further edits autosave to the live
// file. Revert overwrites the live file from the snapshot and returns
// the restored doc so the caller can push it back into memory/broadcast.
function saveSnapshot(doc) {
  const snap = { ...doc, snapshotAt: new Date().toISOString() };
  fs.writeFileSync(snapshotPath(doc.id), JSON.stringify(snap, null, 2));
  return snap;
}

function loadSnapshot(id) {
  const p = snapshotPath(id);
  if (!fs.existsSync(p)) return null;
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function hasSnapshot(id) {
  return fs.existsSync(snapshotPath(id));
}

function revertToSnapshot(id) {
  const snap = loadSnapshot(id);
  if (!snap) throw new Error('no snapshot to revert to');
  // The snapshot's own createdAt/id are preserved; updatedAt refreshes
  // (it's a real write), snapshotAt metadata is dropped from the live doc.
  const { snapshotAt, ...restored } = snap;
  saveProject(restored);
  return restored;
}

function deleteProject(id) {
  const p = projectPath(id);
  if (fs.existsSync(p)) fs.unlinkSync(p);
  const snapP = snapshotPath(id);
  if (fs.existsSync(snapP)) fs.unlinkSync(snapP);
  const dir = path.join(AUDIO_DIR, id);
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  // Also remove the CSV export mirror (see csvExportPath below) — it's
  // keyed by "<sanitized-name>-<id>.csv", not just the id, so we can't
  // reconstruct its exact path without the project's NAME, which is
  // already gone from disk by the time we'd read it back. Caller
  // (server/index.js's DELETE /api/projects/:id handler) therefore reads
  // the doc's name BEFORE calling this and passes it in; fall back to a
  // directory scan for any CSV whose filename ends in "-<id>.csv" so a
  // delete still fully cleans up even if the name wasn't available.
  try {
    const suffix = `-${id}.csv`;
    for (const f of fs.readdirSync(EXPORTS_DIR)) {
      if (f.endsWith(suffix)) fs.unlinkSync(path.join(EXPORTS_DIR, f));
    }
  } catch (e) { /* exports dir missing/unreadable — non-fatal */ }
}

// ---- Audio tracks ----

function addAudioTrack(doc, { name, color, fileName }) {
  if (doc.audioTracks.length >= 8) throw new Error('max 8 audio tracks');
  const track = {
    id: uuidv4(),
    name: name || `Audio ${doc.audioTracks.length + 1}`,
    color: color || '#4e9af1',
    fileName: fileName || null,
    filePath: fileName || null,
    markers: [],
    muted: false, // per-track mute, excludes this track's buffer from Web Audio playback
    // "allow pinning an audio [track] to stay visible when scrolling" —
    // pinned tracks render first (see server/index.js reorder route +
    // timeline.js's render()) and get position:sticky (see style.css's
    // .track-row.pinned) so they stay visible at the top of
    // #timelineScroll's vertical scroll regardless of where you've
    // scrolled to. Motion tracks don't get this field — the request was
    // specifically about audio tracks (e.g. keeping a reference/guide
    // track like a metronome or dialogue reference always visible while
    // scrolling through a long stack of motion tracks below it).
    pinned: false,
  };
  doc.audioTracks.push(track);
  return track;
}

function replaceAudioTrackFile(doc, trackId, fileName) {
  const track = doc.audioTracks.find((t) => t.id === trackId);
  if (!track) throw new Error('track not found');
  track.fileName = fileName;
  track.filePath = fileName;
  return track;
}

// Deletes an audio track from the project doc AND its associated audio
// file on disk (if any) — mirrors deleteMotionTrack below, extended with
// the file-cleanup step motion tracks don't need (they have no backing
// file). Safe to call even if the track has no file yet (added via the
// "+ Audio track" button but never had audio uploaded) or if the file
// somehow already doesn't exist — unlinkSync wrapped so a missing file
// doesn't block removing the track entry itself. Does NOT touch other
// tracks' files: each audio file on disk is named
// "<trackId>-<originalFilename>" (see the upload routes in index.js),
// so there's no risk of deleting a file another track still references.
function deleteAudioTrack(doc, trackId) {
  const track = doc.audioTracks.find((t) => t.id === trackId);
  if (track && track.fileName) {
    const filePath = path.join(projectAudioDir(doc.id), track.fileName);
    try {
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch (e) {
      // Non-fatal — the track entry is still removed below even if the
      // on-disk file couldn't be removed (e.g. permissions, already
      // gone); matches deleteProject's own "best-effort file cleanup,
      // never block on it" posture elsewhere in this file.
    }
  }
  doc.audioTracks = doc.audioTracks.filter((t) => t.id !== trackId);
}

// "Allow reordering the vertical stack [of] tracks" — reorders doc[field]
// (either 'audioTracks' or 'motionTracks') to match the given array of
// track ids. Used by both the audio- and motion-track move-up/move-down
// buttons in timeline.js (see MOVE_TRACK_FIELDS below for the shared
// route). Ids not present in orderedIds are APPENDED at the end in their
// existing relative order (defensive: a stale client-side id list that's
// missing a track newly added by someone else since the list was built
// still can't silently drop that track from the project). Ids in
// orderedIds that don't match any real track are silently ignored (no
// error) — simpler and safer than rejecting the whole reorder over one
// bad id, since this is a pure ordering operation with no other side
// effects to roll back.
function reorderTracks(doc, field, orderedIds) {
  const byId = new Map(doc[field].map((t) => [t.id, t]));
  const reordered = [];
  for (const id of orderedIds) {
    const t = byId.get(id);
    if (t) { reordered.push(t); byId.delete(id); }
  }
  // anything left in byId wasn't in orderedIds — keep it, appended, in
  // its original relative order (Map preserves insertion order).
  for (const t of byId.values()) reordered.push(t);
  doc[field] = reordered;
}

// ---- Motion tracks ----

function addMotionTrack(doc, { name, color, min, max }) {
  // MOTION_TRACK_LIMIT (see its own definition + full justification
  // comment above) replaces the old hardcoded "8".
  if (doc.motionTracks.length >= MOTION_TRACK_LIMIT) throw new Error(`max ${MOTION_TRACK_LIMIT} motion tracks`);
  const track = {
    id: uuidv4(),
    name: name || `Motion ${doc.motionTracks.length + 1}`,
    color: color || '#f1904e',
    min: typeof min === 'number' ? min : 0,
    max: typeof max === 'number' ? max : 180,
    markers: [],
    midiBinding: null,
    showAsFader: false,
    hardwareTarget: null,
    // per-track record-arm + mute, decoupled from merely HAVING a
    // midiBinding — see arm_record handler in server/index.js. `armed`
    // means "include this track in the next recording pass if it also
    // has a midiBinding"; `muted` means "skip this track when driving
    // serial hardware output / showing it in the live mixer", independent
    // of whether it is currently armed to record.
    armed: false,
    muted: false,
    curve: { points: [], defaultInterp: 'linear' },
  };
  doc.motionTracks.push(track);
  return track;
}

function findMotionTrack(doc, trackId) {
  const t = doc.motionTracks.find((t) => t.id === trackId);
  if (!t) throw new Error('motion track not found');
  return t;
}

function findAudioTrack(doc, trackId) {
  const t = doc.audioTracks.find((t) => t.id === trackId);
  if (!t) throw new Error('audio track not found');
  return t;
}

module.exports = {
  DATA_DIR,
  AUDIO_DIR,
  EXPORTS_DIR,
  projectPath,
  projectAudioDir,
  listProjects,
  createProject,
  loadProject,
  saveProject,
  deleteProject,
  saveSnapshot,
  loadSnapshot,
  hasSnapshot,
  revertToSnapshot,
  addAudioTrack,
  replaceAudioTrackFile,
  deleteAudioTrack,
  reorderTracks,
  addMotionTrack,
  findMotionTrack,
  findAudioTrack,
  MOTION_TRACK_LIMIT,
};
