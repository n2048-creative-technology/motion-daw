'use strict';
/**
 * Headless loop-playback service: drives the real ESP32 hardware over
 * serial by continuously looping ONE chosen project's motion automation,
 * indefinitely, with no dependency on a browser's Web Audio context —
 * this is the INSTALLATION-RUNTIME mode, distinct from the authoring
 * GUI's normal editing transport (play/pause/stop/record, one-shot,
 * driven by the frontend's Web Audio clock).
 *
 * AUDIO: as of "the server side should identify the available audio
 * output hardware, and allow the user to map tracks to real available
 * audio channels, so the service can run the project with all the
 * correct mappings for the motors, as well as the audio" — this service
 * ALSO drives real multichannel hardware audio output now, via
 * server/audio-player.js, when the project has an audioOutput device
 * selected (see server/project-store.js's setAudioOutput()/
 * setAudioTrackChannel()). A project with no audioOutput selected still
 * runs exactly as before (motion only, silently no audio) — this is
 * backward compatible, not a breaking change for existing projects.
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
 * module + serial-link.js + protocol.js + curve.js + audio-player.js +
 * audio-devices.js + the read-only subset of project-store.js
 * (loadProject/projectPath/projectAudioDir) are the only pieces a
 * headless Pi daemon would need — no Express, no WebSocket, no
 * frontend. For now it runs inside this same dev-machine Node process as
 * a toggleable mode so the loop-playback concept can be tested today.
 */

const store = require('./project-store');
const { computeMoveCommands } = require('./curve');
const { AudioPlayer } = require('./audio-player');

const TICK_MS = 50; // 20Hz, matches the existing live-editing serial ticker's cadence

class PlaybackService {
  /** @param {import('./serial-link').SerialLink} serialLink */
  constructor(serialLink) {
    this.serialLink = serialLink;
    this.audioPlayer = new AudioPlayer({ audioDir: (projectId) => store.projectAudioDir(projectId) });
    this.projectId = null;
    this.projectName = null;
    this.doc = null; // snapshot of the project loaded at start() time; NOT auto-refreshed while looping (see README)
    this.durationSec = 0;
    this.position = 0; // seconds, within [0, durationSec)
    this.loopCount = 0; // how many times position has wrapped back to 0
    this.startedAtMs = null;
    this.lastTickAtMs = null;
    this.interval = null;
    this.audioError = null; // last audio render/start failure, surfaced via status() — motion keeps running regardless
    this._resetMotionStats();
  }

  // What the motion side is actually doing, for status(): moves written to
  // the Master in the last second, the last one, and why nothing is going
  // out when nothing is.
  _resetMotionStats() {
    this.movesSent = 0;
    this.moveTimes = [];
    this.lastMove = null;
    this.motionIdle = null;
  }

  motionStatus() {
    const now = performance.now();
    this.moveTimes = this.moveTimes.filter((t) => now - t < 1000);
    let warning = null;
    if (this.isRunning) {
      const linked = ((this.doc && this.doc.motionTracks) || []).filter((t) => t.hardwareTarget && t.hardwareTarget.nodeId !== undefined);
      const active = linked.filter((t) => !t.muted && t.curve && (t.curve.points || []).length);
      if (!this.serialLink.isOpen) warning = 'serial not connected: no moves are sent (MIDI/HW → Connect)';
      else if (!linked.length) warning = 'no motion track is linked to a hardware node';
      else if (!active.length) warning = 'the linked motion tracks are disabled or have no points';
      else if (this.motionIdle) warning = this.motionIdle;
    }
    return { movesPerSec: this.moveTimes.length, movesSent: this.movesSent, lastMove: this.lastMove, motionWarning: warning };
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
      elapsedMs: this.startedAtMs ? performance.now() - this.startedAtMs : 0,
      audioPlaying: this.audioPlayer.isPlaying,
      audioOutput: this.doc && this.doc.audioOutput ? this.doc.audioOutput.deviceId : null,
      ...this.motionStatus(),
      audioError: this.audioError || (this.isRunning && this.doc && this.doc.audioOutput && !this.audioPlayer.isPlaying ? (this.audioPlayer.lastError || 'audio is not playing') : null),
    };
  }


  /** Project duration = longest audio track OR max curve point time,
   * whichever is longer — consistent with how the GUI's own
   * maxCurveTime()/AudioEngine.longestDuration() combo decides timeline
   * length (frontend/js/app.js's loadProject()). Previously this service
   * had no way to know audio duration without decoding the file, so it
   * only ever used the motion curve's own extent — see audioDurationSec
   * below for why that's no longer the limitation (audio-player.js
   * already probes real audio duration via ffprobe as part of
   * rendering the mix, so that real number is available by the time
   * this runs, not a guess).
   */
  static computeDuration(doc, audioDurationSec) {
    let max = audioDurationSec || 0;
    for (const t of doc.motionTracks || []) {
      for (const p of (t.curve && t.curve.points) || []) max = Math.max(max, p.t);
    }
    return Math.max(max, 1); // floor at 1s so a totally empty project doesn't divide-by-zero loop instantly
  }

  /** Async: rendering the audio mix (if the project has an audioOutput
   * device selected) genuinely takes real wall-clock time (ffmpeg
   * decode+mix+encode — see audio-player.js), so this can't be the
   * synchronous call it used to be when it only had to kick off a
   * setInterval. Audio render/start failures are caught and surfaced
   * via this.audioError + status() rather than thrown — a broken/
   * missing audio device should degrade to "motion-only, like before
   * this feature existed" rather than refusing to run the installation
   * at all over an audio problem. */
  async start(projectId) {
    if (this.isRunning) await this.stop();
    const doc = store.loadProject(projectId);
    if (!doc) throw new Error('project not found');
    this.projectId = projectId;
    this.projectName = doc.name;
    this.doc = doc;
    this.audioError = null;
    this._resetMotionStats();

    let audioDurationSec = 0;
    if (doc.audioOutput) {
      try {
        // Pad the mix to the motion's length too, so the audio file loops at
        // exactly the same period as the motion (they used to drift apart by
        // the difference every loop when automation ran past the audio).
        const { durationSec } = await this.audioPlayer.render(doc, { minDurationSec: PlaybackService.computeDuration(doc, 0) });
        audioDurationSec = durationSec;
      } catch (e) {
        this.audioError = `audio render failed: ${e.message}`;
      }
    }

    this.durationSec = PlaybackService.computeDuration(doc, audioDurationSec);
    this.position = 0;
    this.loopCount = 0;

    // Start the audio first, then the motion clock, so spawning the audio
    // process doesn't put the motion ahead of the sound.
    if (doc.audioOutput && !this.audioError) {
      try {
        await this.audioPlayer.start(doc.audioOutput.deviceId, 0);
      } catch (e) {
        this.audioError = `audio playback failed to start: ${e.message}`;
      }
    }
    this.startedAtMs = performance.now();
    this.lastTickAtMs = performance.now();
    this.interval = setInterval(() => this._tick(), TICK_MS);
  }

  async stop() {
    if (this.interval) clearInterval(this.interval);
    this.interval = null;
    this.projectId = null;
    this.projectName = null;
    this.doc = null;
    this.position = 0;
    this.loopCount = 0;
    this.startedAtMs = null;
    this.lastTickAtMs = null;
    await this.audioPlayer.stop();
  }

  _tick() {
    const now = performance.now();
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
    const cmds = computeMoveCommands(this.doc.motionTracks, this.position);
    this.motionIdle = cmds.length ? null : 'nothing to send at this position';
    for (const cmd of cmds) {
      try {
        this.serialLink.move(cmd);
        this.movesSent += 1;
        this.moveTimes.push(now);
        this.lastMove = cmd;
      } catch (e) {
        this.motionIdle = `serial write failed: ${e.message}`;
      }
    }
    if (this.moveTimes.length > 200) this.moveTimes = this.moveTimes.slice(-100);
  }
}

module.exports = { PlaybackService };
