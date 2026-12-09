'use strict';
/**
 * HOST AUDIO for the live-editing (GUI) transport.
 *
 * "When I play the project on the GUI, the audio should play on this
 * computer as the motors move." Until this existed, the GUI transport only
 * played audio inside the browser (Web Audio, mono mix), so from an iPad the
 * sound came out of the iPad, while the motors ran from the server. Only the
 * headless playback service played audio on the host.
 *
 * This follows the GUI transport with a second AudioPlayer, using exactly the
 * same output device + per-track channel mapping as the playback service
 * (doc.audioOutput / track.outputChannel, set in the Service modal), so the
 * GUI and the installation sound the same. It plays ONCE (no loop) and has
 * its own render file (renderTag) so it never clobbers the service's mix.
 *
 * SYNC: the browser's Web Audio clock stays authoritative (same as for the
 * motors). The server is told the position on play/seek and every 500ms
 * while playing ('transport_position'); we only restart ffmpeg at a new
 * offset when host audio has drifted more than DRIFT_TOLERANCE_SEC from it,
 * so the routine 500ms sync doesn't cause audible restarts.
 *
 * RENDER: mixing the project to a multichannel file takes ffmpeg time, so it
 * is cached by a signature of everything that affects the mix and re-done
 * only when that changes. prerender() is called when a project is selected
 * and after each stop/pause, so a normal Play starts without waiting. If a
 * render is still needed on Play, the start position is advanced by however
 * long the render took, so audio joins in sync rather than late.
 *
 * Never fights the playback service for the device: while the service runs,
 * host audio for the GUI transport is skipped (and stopped if the service
 * starts mid-play).
 */

const fs = require('fs');
const { AudioPlayer } = require('./audio-player');

const DRIFT_TOLERANCE_SEC = 0.15;

function mixSignature(doc) {
  return JSON.stringify({
    out: doc.audioOutput || null,
    tracks: (doc.audioTracks || []).map((t) => ({
      id: t.id,
      ch: t.outputChannel,
      clips: (t.clips || []).map((c) => [c.fileName, c.startTime || 0]),
    })),
  });
}

class TransportAudio {
  /**
   * @param {object} deps
   * @param {(projectId: string) => string} deps.audioDir
   * @param {() => boolean} deps.serviceRunning - true while the playback service owns audio
   * @param {(state: object) => void} deps.onState - called whenever status() changes
   */
  constructor(deps) {
    this.deps = deps;
    this.player = new AudioPlayer({ audioDir: deps.audioDir, renderTag: 'transport-', loop: false });
    this.enabled = true;
    this.error = null;
    this.signature = null; // mixSignature() of the doc the current render was made from
    this.rendering = null; // in-flight render promise, so concurrent callers share it
    this.generation = 0; // bumped on every play/stop, so a slow render can't start stale audio
  }

  status() {
    return { enabled: this.enabled, playing: this.player.isPlaying, error: this.error };
  }

  _emit() { this.deps.onState(this.status()); }

  async setEnabled(enabled, ctx) {
    this.enabled = !!enabled;
    this.error = null;
    if (!this.enabled) await this.stop();
    else if (ctx && ctx.playing) await this.play(ctx.doc, ctx.positionNow);
    this._emit();
  }

  /** Renders the mix for `doc` if what's cached is stale. Resolves true if a
   * usable render exists afterwards. Never throws (sets this.error). */
  async ensureRendered(doc) {
    if (!doc || !doc.audioOutput) return false;
    const sig = mixSignature(doc);
    // Re-render if the cached file was removed (e.g. /tmp cleanup).
    if (this.signature === sig && this.player.renderPath && fs.existsSync(this.player.renderPath)) return true;
    if (this.rendering && this.rendering.sig === sig) return this.rendering.promise;
    const promise = (async () => {
      try {
        await this.player.render(doc);
        this.signature = sig;
        return true;
      } catch (e) {
        this.error = `audio render failed: ${e.message}`;
        return false;
      } finally {
        if (this.rendering && this.rendering.sig === sig) this.rendering = null;
      }
    })();
    this.rendering = { sig, promise };
    return promise;
  }

  /** Called whenever the current project's document changes. The project's
   * audio output decides where sound plays: no output = "This browser"
   * (each GUI plays its own mono mix, the host stays silent); an output =
   * the host plays per-channel. Switching while the transport runs takes
   * effect immediately. */
  reconcile(doc, playing, positionNow) {
    const dev = doc && doc.audioOutput ? doc.audioOutput.deviceId : null;
    const changed = dev !== this.lastDeviceId;
    this.lastDeviceId = dev;
    if (!dev) {
      if (changed) { this.error = null; this.stop().catch(() => {}); }
      return;
    }
    // A new output, or the mix changed (channel mapping, clips) while the
    // host is playing: re-render and rejoin at the current position.
    if (playing && (changed || mixSignature(doc) !== this.signature)) { this.play(doc, positionNow).catch(() => {}); return; }
    this.prerender(doc);
  }

  /** Background pre-render; safe to call often. */
  prerender(doc) {
    if (!this.enabled || !doc || !doc.audioOutput) return;
    this.ensureRendered(doc).catch(() => {});
  }

  /**
   * Starts host audio for the GUI transport.
   * @param {object} doc - the project being played
   * @param {() => number} positionNow - the transport's CURRENT position in
   *   seconds, read at the moment ffmpeg is actually spawned (after any render)
   */
  async play(doc, positionNow) {
    const gen = ++this.generation;
    this.error = null;
    if (!this.enabled) return;
    if (!doc || !doc.audioOutput) {
      // "This browser" mode: the GUIs play the audio, the host stays silent.
      if (this.player.isPlaying) await this.player.stop();
      this._emit();
      return;
    }
    if (this.deps.serviceRunning()) {
      this.error = 'playback service is running and owns the audio output';
      this._emit();
      return;
    }
    const ok = await this.ensureRendered(doc);
    if (gen !== this.generation) return; // stopped/restarted while rendering
    if (!ok) { this._emit(); return; }
    const pos = positionNow();
    if (pos >= this.player.durationSec) { await this.player.stop(); this._emit(); return; } // past the end of the audio
    try {
      await this.player.start(doc.audioOutput.deviceId, Math.max(0, pos));
    } catch (e) {
      this.error = `host audio failed to start: ${e.message}`;
    }
    if (gen !== this.generation) { await this.player.stop(); return; }
    this._emit();
  }

  /** Re-aligns to the transport's authoritative position if drifted (seek,
   * or the periodic 500ms sync). */
  async sync(doc, position) {
    if (!this.enabled || this.error) return; // a failed/skipped play isn't retried every 500ms
    if (!this.player.isPlaying) {
      // Audio already ended (or never started because the playhead was past
      // its end) but the transport moved back into the audio's span: rejoin.
      if (this.player.renderPath && position < this.player.durationSec - 0.05) await this.play(doc, () => position);
      return;
    }
    if (Math.abs(this.player.position() - position) <= DRIFT_TOLERANCE_SEC) return;
    await this.play(doc, () => position);
  }

  async stop() {
    this.generation++;
    const wasPlaying = this.player.isPlaying;
    await this.player.stop();
    if (wasPlaying) this._emit();
  }
}

module.exports = { TransportAudio, mixSignature };
