'use strict';
/**
 * Project persistence: JSON documents on disk under projects/data/<id>.json,
 * with per-project audio file copies under projects/audio/<id>/<trackId>-<filename>.
 *
 * Data model (see README "Data model" section for the authoritative writeup):
 *
 * Project = {
 *   id, name, createdAt, updatedAt,
 *   audioOutput: { deviceId, channelCount } | null,  // selected real ALSA
 *                                       // hardware device (see server/
 *                                       // audio-devices.js) this project's
 *                                       // audio plays out of, server-side
 *                                       // (headless service) AND as a hint
 *                                       // to the authoring GUI's own
 *                                       // preview routing. null = not yet
 *                                       // mapped (falls back to default
 *                                       // stereo/browser playback).
 *   audioTracks: [{
 *     id, name, color, fileName, filePath,      // filePath relative to projects/audio/<id>/
 *     outputChannel: number | null,     // 1-based channel index on
 *                                       // audioOutput.deviceId this
 *                                       // track's audio is routed to.
 *                                       // null = unmapped (falls back to
 *                                       // channel 1, or stereo downmix in
 *                                       // the browser preview).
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
 *       defaultInterp: 'ease'   // for newly added points ('ease' since the 2026-12 default change)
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
const { normalizeRelayTrack } = require('./curve');

// PROJECTS_DIR overrides the projects/ root (data/, audio/, exports/). The
// test suite points it at a temp dir so test runs never leave projects in
// the real project list.
const PROJECTS_ROOT = process.env.PROJECTS_DIR || path.join(__dirname, '..', 'projects');
const DATA_DIR = path.join(PROJECTS_ROOT, 'data');
const AUDIO_DIR = path.join(PROJECTS_ROOT, 'audio');
const EXPORTS_DIR = path.join(PROJECTS_ROOT, 'exports');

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
        csvCell(p.interp || track.curve.defaultInterp || 'ease'), csvCell(nodeId), csvCell(axis),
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
    audioOutput: null,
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
  const doc = JSON.parse(fs.readFileSync(p, 'utf8'));
  migrateAudioTracksToClips(doc);
  migrateAudioOutputMapping(doc);
  migrateDefaultInterp(doc);
  normalizeRelayTracks(doc);
  return doc;
}

// Relay tracks carry on/off data only (0/1, 'step'): see normalizeRelayTrack
// in curve.js. Run on load (older projects) and on every save (so no REST
// path — point drag, bulk curve PUT, recording — can store a fraction).
function normalizeRelayTracks(doc) {
  for (const track of doc.motionTracks || []) normalizeRelayTrack(track);
}

// ---------------------------------------------------------------------------
// Audio output channel mapping migration: an older project on disk predates
// `audioOutput`/`outputChannel` entirely (both fields were only just added).
// Backfills both to their explicit "unmapped" default — null — rather than
// leaving them simply absent, so every OTHER piece of code (the REST route,
// the frontend UI, the headless playback service) can always assume the
// fields exist on any loaded doc and just check for null, instead of also
// having to handle "missing entirely" as a THIRD state alongside "mapped"/
// "explicitly unmapped". Idempotent and non-destructive — a project that
// already has these fields (including a real non-null mapping) is left
// completely untouched.
// Default interpolation became 'ease' (was 'linear'). Tracks only ever got
// 'linear' from the old hardcoded default (no UI sets it), so switch them
// once; existing points keep their own interp, only new points change.
// doc.easeDefault marks the migration as done so a later explicit
// 'linear' (via the REST API) is never overwritten.
function migrateDefaultInterp(doc) {
  if (doc.easeDefault) return;
  for (const track of doc.motionTracks || []) {
    if (track.curve && (!track.curve.defaultInterp || track.curve.defaultInterp === 'linear')) track.curve.defaultInterp = 'ease';
  }
  doc.easeDefault = true;
}

function migrateAudioOutputMapping(doc) {
  if (!('audioOutput' in doc)) doc.audioOutput = null;
  for (const track of doc.audioTracks || []) {
    if (!('outputChannel' in track)) track.outputChannel = null;
  }
}

// ---------------------------------------------------------------------------
// Audio clips migration: "I want to be able to move the waveforms to
// specific starting points, and since every audio track corresponds to a
// specific hardware audio output channel, I also want to be able to place
// more than one file (segment) of audio on any single audio track."
//
// Changes the audio-track model from ONE file per track (the old
// track.fileName/filePath, always implicitly starting at t=0) to a
// `track.clips` array: [{id, fileName, filePath, startTime}], any number
// of clips per track, each independently positioned in time and
// independently movable/deletable. The track itself stays the "hardware
// output channel" (mirrors a real hardware output's identity — a fixed
// physical destination you can drop multiple segments onto over time),
// while a clip is one specific audio segment placed on it.
//
// BACKWARD COMPATIBILITY: every project written before this change has
// track.fileName/track.filePath and NO track.clips. Rather than a one-time
// destructive migration script (risky — a bug there could silently lose
// every existing project's audio), this runs IDEMPOTENTLY on every
// loadProject() call: if a track has no `clips` array yet, one is
// synthesized from its existing fileName/filePath as a single clip at
// startTime:0 (i.e. exactly reproducing today's "always starts at t=0,
// one file per track" behavior for any pre-existing track) — then saved
// back so the migration only actually touches disk once per track, not
// on every single load. track.fileName/filePath themselves are left in
// place afterward (not deleted) as a redundant legacy reference — cheap
// insurance in case anything downstream still reads them directly during
// the transition, and they're simply ignored once `clips` exists (see
// server/index.js's /audio-tracks/:trackId/replace route comment for the
// one remaining place that still writes them, for the same reason).
function migrateAudioTracksToClips(doc) {
  if (!doc || !Array.isArray(doc.audioTracks)) return;
  let changed = false;
  for (const track of doc.audioTracks) {
    if (Array.isArray(track.clips)) continue; // already migrated
    track.clips = [];
    if (track.fileName) {
      track.clips.push({
        id: uuidv4(),
        fileName: track.fileName,
        filePath: track.filePath || track.fileName,
        startTime: 0,
      });
    }
    changed = true;
  }
  if (changed) saveProject(doc);
}


function saveProject(doc) {
  normalizeRelayTracks(doc);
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
    // Legacy single-file fields — kept populated for backward
    // compatibility (see migrateAudioTracksToClips()'s header comment)
    // but no longer what playback/rendering actually reads; `clips` is
    // now the canonical source. A brand-new track created straight into
    // the clips world is seeded with ONE clip at startTime:0 if a file
    // was provided at creation time (matches the old "upload on add"
    // flow exactly, just expressed as a clip instead of track.fileName).
    fileName: fileName || null,
    filePath: fileName || null,
    clips: fileName ? [{ id: uuidv4(), fileName, filePath: fileName, startTime: 0 }] : [],
    markers: [],
    // With a server output selected, a new track starts on the next channel
    // (1, 2, … wrapping) so it's audible there; with "This browser" (no
    // output) it stays unmapped — the browser plays a mono mix anyway.
    outputChannel: doc.audioOutput ? (doc.audioTracks.length % doc.audioOutput.channelCount) + 1 : null,
    // No mute/pin on audio tracks (removed per explicit request — see
    // this function's git history for the previous `muted`/`pinned`
    // fields if ever needed again). Motion tracks keep their own
    // separate `muted` field (hardware-output mute during live
    // playback/recording) — untouched by this removal.
  };
  doc.audioTracks.push(track);
  return track;
}

// Sets (or clears, if deviceId is null) the project's real hardware audio
// output device. channelCount is looked up from the live device list at
// call time (not trusted from the client) so a stale/forged channelCount
// can never desync from the actual hardware — see server/index.js's
// PUT .../audio-output route for where that lookup happens. Any audio
// track whose existing outputChannel is now OUT OF RANGE for the new
// device (e.g. switching from a 4-channel interface to a 2-channel one
// while track 3 was mapped to channel 3) is reset to null (unmapped)
// rather than left silently pointing at a channel that no longer
// exists — the user must consciously re-map it, same "don't silently
// carry forward a now-invalid state" posture as elsewhere in this file.
function setAudioOutput(doc, device) {
  doc.audioOutput = device; // { deviceId, channelCount } or null
  if (device) {
    for (const track of doc.audioTracks || []) {
      if (typeof track.outputChannel === 'number' && track.outputChannel > device.channelCount) {
        track.outputChannel = null;
      }
    }
  }
}

// Sets one audio track's output channel (1-based) on the project's
// CURRENTLY selected audioOutput device. Rejects out-of-range channels
// up front (rather than silently clamping) so a mapping mistake in the
// UI surfaces immediately as a clear error instead of quietly routing
// to the wrong/nonexistent channel. Requires a device to already be
// selected — "map this track to channel 3" is meaningless without
// first knowing which physical device channel 3 refers to.
function setAudioTrackChannel(doc, trackId, channel) {
  const track = doc.audioTracks.find((t) => t.id === trackId);
  if (!track) throw new Error('track not found');
  if (channel === null) { track.outputChannel = null; return track; }
  if (!doc.audioOutput) throw new Error('select an audio output device for this project first');
  if (!Number.isInteger(channel) || channel < 1 || channel > doc.audioOutput.channelCount) {
    throw new Error(`channel must be between 1 and ${doc.audioOutput.channelCount} for the selected device`);
  }
  track.outputChannel = channel;
  return track;
}

// "I want to be able to place more than one file (segment) of audio on
// any single audio track" — adds one clip to a track's clips[] at the
// given startTime (default 0 if omitted). Multiple clips on the same
// track are independent: no automatic overlap prevention (matches this
// app's existing "minimal but correct" scope elsewhere — e.g. motion
// points can already be placed anywhere without a same-time collision
// check) — overlapping clips on one track is left as the user's call,
// same as a real multitrack DAW lets you do before you notice and fix
// it yourself.
function addClip(doc, trackId, { fileName, filePath, startTime }) {
  const track = doc.audioTracks.find((t) => t.id === trackId);
  if (!track) throw new Error('track not found');
  if (!Array.isArray(track.clips)) track.clips = [];
  const clip = {
    id: uuidv4(),
    fileName,
    filePath: filePath || fileName,
    startTime: typeof startTime === 'number' ? Math.max(0, startTime) : 0,
  };
  track.clips.push(clip);
  return clip;
}

// "I want to be able to move the waveforms to specific starting points" —
// repositions (or otherwise patches) one existing clip. Only `startTime`
// is expected to change in the common case (dragging a clip block left/
// right in the timeline UI), but fileName/filePath are accepted too for
// symmetry/completeness (e.g. a future "replace just this clip's audio"
// action could reuse this same route without needing a new one).
function updateClip(doc, trackId, clipId, patch) {
  const track = doc.audioTracks.find((t) => t.id === trackId);
  if (!track) throw new Error('track not found');
  const clip = (track.clips || []).find((c) => c.id === clipId);
  if (!clip) throw new Error('clip not found');
  if (typeof patch.startTime === 'number') clip.startTime = Math.max(0, patch.startTime);
  if (patch.fileName !== undefined) clip.fileName = patch.fileName;
  if (patch.filePath !== undefined) clip.filePath = patch.filePath;
  return clip;
}

// Deletes one clip from a track AND its backing audio file on disk, by
// the SAME "best-effort, never block on it" posture as deleteAudioTrack
// below — a missing/already-gone file doesn't prevent removing the clip
// entry itself. Does not touch the track or its other clips.
function deleteClip(doc, trackId, clipId) {
  const track = doc.audioTracks.find((t) => t.id === trackId);
  if (!track) throw new Error('track not found');
  const clip = (track.clips || []).find((c) => c.id === clipId);
  if (clip && clip.fileName) {
    const filePath = path.join(projectAudioDir(doc.id), clip.fileName);
    try {
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch (e) {
      // non-fatal, see deleteAudioTrack's identical comment
    }
  }
  track.clips = (track.clips || []).filter((c) => c.id !== clipId);
}

// "Set the ... track" from the clip info modal — moves an existing clip
// from one audio track to another. The underlying audio FILE never
// moves or gets renamed (every clip's file already lives in the same
// shared projectAudioDir() regardless of which track references it, so
// there is no actual file-path dependency on track membership) — this
// is purely a JSON-level move of the clip object from one track's
// clips[] array to another's, same object/id/startTime preserved.
function moveClip(doc, srcTrackId, clipId, destTrackId) {
  if (srcTrackId === destTrackId) {
    // No-op move (modal submitted with the track dropdown left
    // unchanged) — still validate the clip/track exist so callers get a
    // consistent error either way, but there's nothing to actually do.
    const track = doc.audioTracks.find((t) => t.id === srcTrackId);
    if (!track) throw new Error('track not found');
    const clip = (track.clips || []).find((c) => c.id === clipId);
    if (!clip) throw new Error('clip not found');
    return clip;
  }
  const srcTrack = doc.audioTracks.find((t) => t.id === srcTrackId);
  if (!srcTrack) throw new Error('source track not found');
  const destTrack = doc.audioTracks.find((t) => t.id === destTrackId);
  if (!destTrack) throw new Error('destination track not found');
  const idx = (srcTrack.clips || []).findIndex((c) => c.id === clipId);
  if (idx === -1) throw new Error('clip not found');
  const [clip] = srcTrack.clips.splice(idx, 1);
  if (!Array.isArray(destTrack.clips)) destTrack.clips = [];
  destTrack.clips.push(clip);
  return clip;
}

// "An option to ... duplicate it" — copies both the clip's backing
// audio file on disk (new UUID-prefixed filename, same bytes — keeps
// deleteClip()'s per-clip-not-per-track file ownership invariant: two
// clips must NEVER share one file, or deleting one would silently
// corrupt the other, same reasoning as the original clip-model
// migration's own file-naming comment) AND its clip entry (new id).
// startTimeOverride lets the caller place the duplicate somewhere
// other than directly on top of the original — "the new clip should
// be placed after the existing one being duplicated" means the
// duplicate's startTime should be clip.startTime + clip's duration,
// but the SERVER doesn't decode audio/know clip duration (that's a
// browser-side Web Audio fact) — so app.js computes the correct
// after-the-original startTime from the already-loaded buffer and
// passes it through here. Falls back to the original clip's own
// startTime (directly on top) if no override is given, e.g. a future
// caller that doesn't have duration readily available. targetTrackId
// defaults to the same track the original clip is on, but can differ
// (duplicate ACROSS tracks in one step, rather than duplicate-then-
// separately-move).
function duplicateClip(doc, trackId, clipId, targetTrackId, startTimeOverride) {
  const track = doc.audioTracks.find((t) => t.id === trackId);
  if (!track) throw new Error('track not found');
  const clip = (track.clips || []).find((c) => c.id === clipId);
  if (!clip) throw new Error('clip not found');
  const destTrackId = targetTrackId || trackId;
  const destTrack = doc.audioTracks.find((t) => t.id === destTrackId);
  if (!destTrack) throw new Error('destination track not found');

  let newFileName = clip.fileName;
  if (clip.fileName) {
    const dir = projectAudioDir(doc.id);
    const srcPath = path.join(dir, clip.fileName);
    newFileName = `${uuidv4()}-${clip.fileName.replace(/^[0-9a-f-]{36}-/i, '')}`; // strip a pre-existing UUID prefix if present, so names don't grow a new prefix every duplicate-of-a-duplicate
    const destPath = path.join(dir, newFileName);
    try {
      if (fs.existsSync(srcPath)) fs.copyFileSync(srcPath, destPath);
    } catch (e) {
      throw new Error('failed to copy clip audio file: ' + e.message);
    }
  }
  const newClip = {
    id: uuidv4(),
    fileName: newFileName,
    filePath: newFileName,
    startTime: typeof startTimeOverride === 'number' ? Math.max(0, startTimeOverride) : clip.startTime,
  };
  if (!Array.isArray(destTrack.clips)) destTrack.clips = [];
  destTrack.clips.push(newClip);
  return newClip;
}

function replaceAudioTrackFile(doc, trackId, fileName) {
  const track = doc.audioTracks.find((t) => t.id === trackId);
  if (!track) throw new Error('track not found');
  track.fileName = fileName;
  track.filePath = fileName;
  return track;
}

// Deletes an audio track from the project doc AND every one of its
// clips' audio files on disk (if any) — mirrors deleteMotionTrack below,
// extended with the file-cleanup step motion tracks don't need (they
// have no backing file). Safe to call even if the track has no clips
// yet (added via the "+ Audio track" button but never had audio
// uploaded) or if a file somehow already doesn't exist — unlinkSync
// wrapped so a missing file doesn't block removing the track entry
// itself. Does NOT touch other tracks' files: each audio file on disk is
// uniquely named (see the upload/addClip routes in index.js), so there's
// no risk of deleting a file another track or clip still references.
function deleteAudioTrack(doc, trackId) {
  const track = doc.audioTracks.find((t) => t.id === trackId);
  if (track) {
    const filesToDelete = new Set();
    if (track.fileName) filesToDelete.add(track.fileName); // legacy single-file field
    for (const clip of track.clips || []) {
      if (clip.fileName) filesToDelete.add(clip.fileName);
    }
    for (const fileName of filesToDelete) {
      const filePath = path.join(projectAudioDir(doc.id), fileName);
      try {
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      } catch (e) {
        // Non-fatal — the track entry is still removed below even if the
        // on-disk file couldn't be removed (e.g. permissions, already
        // gone); matches deleteProject's own "best-effort file cleanup,
        // never block on it" posture elsewhere in this file.
      }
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
    curve: { points: [], defaultInterp: 'ease' },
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

// ---------------------------------------------------------------------------
// Project export/import ("add an option to Export and Download the project
// as a project file, in a format that can later be imported") -- a single
// self-contained JSON bundle: the full project doc (unchanged, same shape
// as any saved project) PLUS every referenced audio file's bytes, base64-
// encoded inline. Deliberately NOT a zip -- no new dependency needed, the
// whole thing round-trips through plain JSON.parse/stringify, and the
// browser-side Blob/download path is identical to every other JSON
// response this app already produces. The only real cost (base64 is
// ~33% larger than raw binary) is acceptable for occasional project
// export/backup/transfer, not a hot path.
//
// Bundle shape: { kind: 'web-daw-project-export', version: 1, project:
// <full doc>, audioFiles: { '<fileName>': '<base64>', ... } }. kind/
// version let importProjectBundle() reject anything that isn't actually
// one of these (or a future incompatible version) with a clear error
// instead of a confusing JSON.parse/schema failure deep inside project
// reconstruction.
function exportProjectBundle(id) {
  const doc = loadProject(id);
  if (!doc) throw new Error('project not found');
  const dir = projectAudioDir(id);
  const audioFiles = {};
  const fileNames = new Set();
  for (const track of doc.audioTracks || []) {
    if (track.fileName) fileNames.add(track.fileName);
    for (const clip of track.clips || []) {
      if (clip.fileName) fileNames.add(clip.fileName);
    }
  }
  for (const fileName of fileNames) {
    const filePath = path.join(dir, fileName);
    if (fs.existsSync(filePath)) {
      audioFiles[fileName] = fs.readFileSync(filePath).toString('base64');
    }
  }
  return {
    kind: 'web-daw-project-export',
    version: 1,
    exportedAt: new Date().toISOString(),
    project: doc,
    audioFiles,
  };
}

// Imports a previously-exported bundle as a brand-new project (NEW id,
// NEVER overwrites an existing project by the bundle's original id --
// import should always be a safe, additive operation). Every audio FILE
// gets a freshly generated name too (two different projects' clips must
// never share one on-disk file), with old-fileName -> new-fileName
// substituted through every audioTrack.fileName/filePath and every
// clip's fileName/filePath so the re-pointed project doc is internally
// consistent.
function importProjectBundle(bundle) {
  if (!bundle || bundle.kind !== 'web-daw-project-export') {
    throw new Error('not a valid project export file');
  }
  if (bundle.version !== 1) {
    throw new Error('unsupported export version: ' + bundle.version);
  }
  if (!bundle.project) throw new Error('export file is missing its project data');

  const newId = uuidv4();
  const now = new Date().toISOString();
  const doc = JSON.parse(JSON.stringify(bundle.project));
  doc.id = newId;
  doc.createdAt = now;
  doc.updatedAt = now;

  const dir = projectAudioDir(newId);
  const renameMap = new Map();
  const audioFiles = bundle.audioFiles || {};
  for (const [oldFileName, base64Data] of Object.entries(audioFiles)) {
    const newFileName = uuidv4() + '-' + oldFileName.replace(/^[0-9a-f-]{36}-/i, '');
    fs.writeFileSync(path.join(dir, newFileName), Buffer.from(base64Data, 'base64'));
    renameMap.set(oldFileName, newFileName);
  }
  for (const track of doc.audioTracks || []) {
    if (track.fileName && renameMap.has(track.fileName)) {
      const newName = renameMap.get(track.fileName);
      track.fileName = newName;
      track.filePath = newName;
    }
    for (const clip of track.clips || []) {
      if (clip.fileName && renameMap.has(clip.fileName)) {
        const newName = renameMap.get(clip.fileName);
        clip.fileName = newName;
        clip.filePath = newName;
      }
    }
  }
  saveProject(doc);
  return doc;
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
  setAudioOutput,
  setAudioTrackChannel,
  addClip,
  updateClip,
  deleteClip,
  moveClip,
  duplicateClip,
  reorderTracks,
  addMotionTrack,
  findMotionTrack,
  findAudioTrack,
  exportProjectBundle,
  importProjectBundle,
  MOTION_TRACK_LIMIT,
};
