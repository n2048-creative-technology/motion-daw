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

for (const dir of [DATA_DIR, AUDIO_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

function projectPath(id) {
  return path.join(DATA_DIR, `${id}.json`);
}

function projectAudioDir(id) {
  const dir = path.join(AUDIO_DIR, id);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function listProjects() {
  return fs
    .readdirSync(DATA_DIR)
    .filter((f) => f.endsWith('.json'))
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
  return doc;
}

function deleteProject(id) {
  const p = projectPath(id);
  if (fs.existsSync(p)) fs.unlinkSync(p);
  const dir = path.join(AUDIO_DIR, id);
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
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

// ---- Motion tracks ----

function addMotionTrack(doc, { name, color, min, max }) {
  if (doc.motionTracks.length >= 8) throw new Error('max 8 motion tracks');
  const track = {
    id: uuidv4(),
    name: name || `Motion ${doc.motionTracks.length + 1}`,
    color: color || '#f1904e',
    min: typeof min === 'number' ? min : 0,
    max: typeof max === 'number' ? max : 270,
    markers: [],
    midiBinding: null,
    showAsFader: false,
    hardwareTarget: null,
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
  projectPath,
  projectAudioDir,
  listProjects,
  createProject,
  loadProject,
  saveProject,
  deleteProject,
  addAudioTrack,
  replaceAudioTrackFile,
  addMotionTrack,
  findMotionTrack,
  findAudioTrack,
};
