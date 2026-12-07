'use strict';
/**
 * Headless loop-playback service: drives the real ESP32 hardware over
 * serial by continuously looping ONE chosen project's motion automation,
 * indefinitely, with no audio output and no dependency on a browser's
 * Web Audio context — this is the INSTALLATION-RUNTIME mode, distinct
 * from the authoring GUI's normal editing transport (play/pause/stop/
 * record, one-shot, driven by the frontend's Web Audio clock).
 *
 * ASSUMPTION (flagged explicitly, not silently decided): this service
 * drives MOTION automation only. It does NOT play audio out loud. The
 * installation either handles audio playback via a separate system, or
 * audio-out-loud from this headless service is a future ask Mauricio
 * hasn't made yet. If synced audio-from-this-service turns out to be
 * needed, that's new scope (e.g. a Pi audio pipeline) — not implemented
 * here. This keeps the service's only responsibility "evaluate motion
 * curves at a looping position and send serial move commands," which is
 * exactly the GUI's existing serial-ticker behavior, just headless and
 * looping instead of browser-clock-driven and one-shot.
 *
 * Reuses server/curve.js's computeMoveCommands() — the SAME function the
 * live-editing transport's serial ticker uses — so hardware move-command
 * generation can never drift between the two modes. Reuses
 * server/project-store.js's read-only project loading. Does NOT touch
 * server/index.js's `transport` object or any of its WS-driven state —
 * this is deliberately isolated so the authoring GUI's normal transport
 * is completely unaffected by this mode running (or not) in the same
 * process, including for the SAME project open in both places at once.
 *
 * Migration path to a real standalone Pi 5 service (see README
 * "Playback service — Pi 5 migration path" for the full writeup): this
 * module + serial-link.js + protocol.js + curve.js + the read-only
 * subset of project-store.js (loadProject/projectPath) are the only
 * pieces a headless Pi daemon would need — no Express, no WebSocket, no
 * frontend. For now it runs inside this same dev-machine Node process as
 * a toggleable mode so the loop-playback concept can be tested today.
 */

const store = require('./project-store');
const { computeMoveCommands } = require('./curve');

const TICK_MS = 50; // 20Hz, matches the existing live-editing serial ticker's cadence

class PlaybackService {
  /** @param {import('./serial-link').SerialLink} serialLink */
  constructor(serialLink) {
    this.serialLink = serialLink;
    this.projectId = null;
    this.projectName = null;
    this.doc = null; // snapshot of the project loaded at start() time; NOT auto-refreshed while looping (see README)
    this.durationSec = 0;
    this.position = 0; // seconds, within [0, durationSec)
    this.loopCount = 0; // how many times position has wrapped back to 0
    this.startedAtMs = null;
    this.lastTickAtMs = null;
    this.interval = null;
  }

  get isRunning() {
    return !!this.interval;
  }

  status() {
    return {
      running: this.isRunning,
      projectId: this.projectId,
      projectName: this.projectName,
      position: this.position,
      durationSec: this.durationSec,
      loopCount: this.loopCount,
      elapsedMs: this.startedAtMs ? Date.now() - this.startedAtMs : 0,
    };
  }

  /** Project duration = longest audio track OR max curve point time,
   * whichever is longer — consistent with how the GUI's own
   * maxCurveTime()/AudioEngine.longestDuration() combo decides timeline
   * length (frontend/js/app.js's loadProject()). This service has no
   * Web Audio context to ask for audio duration, so it approximates
   * "longest audio track" by... it can't, without decoding the audio
   * file — so for THIS headless motion-only service, duration is simply
   * the max curve point time across all motion tracks. Documented
   * explicitly: if a project's audio runs longer than its last curve
   * point, this service's loop point will be shorter than the GUI's
   * displayed timeline duration. This is acceptable because the service
   * only drives motion — looping motion data past its last point just
   * holds the last value (evaluateCurve's existing clamp behavior)
   * anyway, so looping at "last curve point time" vs "longest audio"
   * only affects how long the hold-at-last-value tail lasts per loop,
   * not correctness.
   */
  static computeDuration(doc) {
    let max = 0;
    for (const t of doc.motionTracks || []) {
      for (const p of (t.curve && t.curve.points) || []) max = Math.max(max, p.t);
    }
    return Math.max(max, 1); // floor at 1s so a totally empty project doesn't divide-by-zero loop instantly
  }

  start(projectId) {
    if (this.isRunning) this.stop();
    const doc = store.loadProject(projectId);
    if (!doc) throw new Error('project not found');
    this.projectId = projectId;
    this.projectName = doc.name;
    this.doc = doc;
    this.durationSec = PlaybackService.computeDuration(doc);
    this.position = 0;
    this.loopCount = 0;
    this.startedAtMs = Date.now();
    this.lastTickAtMs = Date.now();
    this.interval = setInterval(() => this._tick(), TICK_MS);
  }

  stop() {
    if (this.interval) clearInterval(this.interval);
    this.interval = null;
    this.projectId = null;
    this.projectName = null;
    this.doc = null;
    this.position = 0;
    this.loopCount = 0;
    this.startedAtMs = null;
    this.lastTickAtMs = null;
  }

  _tick() {
    const now = Date.now();
    const elapsed = (now - this.lastTickAtMs) / 1000;
    this.lastTickAtMs = now;
    this.position += elapsed;
    // Loop: seek back to 0 once position reaches the project's duration.
    // A brief position reset at the boundary is accepted (per spec) —
    // no attempt at sub-tick interpolation across the wrap, just a clean
    // modulo so the service never crashes or gets stuck past duration.
    if (this.position >= this.durationSec) {
      this.position = this.position % this.durationSec;
      this.loopCount += 1;
    }
    if (!this.doc || !this.serialLink.isOpen) return;
    for (const cmd of computeMoveCommands(this.doc.motionTracks, this.position)) {
      try { this.serialLink.move(cmd); } catch (e) { /* not connected */ }
    }
  }
}

module.exports = { PlaybackService };
