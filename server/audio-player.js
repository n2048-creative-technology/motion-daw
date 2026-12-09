'use strict';
/**
 * Server-side multichannel hardware audio player for the headless
 * installation-runtime service (server/playback-service.js) — this is
 * the "allow the user to map tracks to real available audio channels,
 * so the service can run the project with all the correct mappings for
 * the motors, as well as the audio" half of that feature. Until this
 * module existed, playback-service.js explicitly only drove motion —
 * see its own header comment, "ASSUMPTION ... does NOT play audio out
 * loud" — this closes that gap.
 *
 * APPROACH: pre-render the WHOLE project's audio tracks into one
 * multichannel master file (ffmpeg, one process, run once at render()
 * time) with each track's clips mixed onto its own mapped output
 * channel, silence elsewhere — then stream that single file straight
 * to the chosen ALSA hardware device on loop (a second, long-running
 * ffmpeg process) for actual playback. Rejected alternative: piping
 * live PCM through Node and writing samples ourselves — unnecessary
 * complexity (no live-recording/live-editing concern here, unlike the
 * MIDI path) when ffmpeg already does exact multichannel mixing/
 * filtering/ALSA output correctly and fast. Render happens once per
 * start(); looping/seeking re-uses the same rendered file without
 * re-mixing.
 *
 * SYNC: looping and position reporting mirror playback-service.js's
 * own wall-clock-based model (position = elapsed time since last
 * (re)start/seek, modulo duration) rather than trying to read exact
 * sample position back out of ffmpeg's stderr — consistent with how
 * this service already treats serial-driven motion playback (see
 * PlaybackService._tick()), and simpler: the two subsystems (motion
 * ticker, audio player) share the same project duration and the same
 * "position wraps to 0 and starts the next loop" semantics, so audio
 * and motion loop in lockstep even though they're two separate
 * processes each doing their own thing.
 */

const { spawn, execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const { managedBySoundServer, soundServerSinkName, soundServerSinkForHw } = require('./audio-devices');

const RENDER_SAMPLE_RATE = 48000;

function execFileP(cmd, args, opts) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 120000, maxBuffer: 16 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
      if (err) { err.stdout = stdout; err.stderr = stderr; return reject(err); }
      resolve({ stdout, stderr });
    });
  });
}

class AudioPlayer {
  /** @param {{ audioDir: (projectId: string) => string }} deps - gives
   * this module the same projectAudioDir() resolution project-store.js
   * already uses, without requiring the whole module (avoids a
   * circular require — project-store.js doesn't need to know this
   * module exists). */
  constructor(deps) {
    this.deps = deps;
    // renderTag: distinguishes render files of different AudioPlayer
    // instances (playback service vs. the GUI transport's host audio)
    // so they never overwrite each other's mix for the same project.
    this.renderTag = deps.renderTag || '';
    // loop: the service loops forever; the GUI transport plays once.
    this.loop = deps.loop !== false;
    this.renderPath = null; // path to the currently-rendered master mix file, or null
    this.renderedForProjectId = null;
    this.deviceId = null;
    this.proc = null; // the long-running ffmpeg process streaming to ALSA
    this.startedAtMs = null;
    this.pausedAtSec = 0; // position within the render when stopped/paused
    this.durationSec = 0;
  }

  get isPlaying() {
    return !!this.proc;
  }

  /** Current playback position in seconds, accounting for looping —
   * same wall-clock-elapsed model as PlaybackService._tick(), see this
   * module's header comment for why the two intentionally match. */
  position() {
    if (!this.isPlaying || !this.durationSec) return this.pausedAtSec;
    const elapsed = (performance.now() - this.startedAtMs) / 1000;
    if (!this.loop) return Math.min(this.pausedAtSec + elapsed, this.durationSec);
    return (this.pausedAtSec + elapsed) % this.durationSec;
  }

  /** Mixes every mapped audio track's clips onto its assigned output
   * channel of a `channelCount`-channel master file, silence on any
   * unmapped channel. Returns { path, durationSec }. Tracks with
   * outputChannel === null are SKIPPED (not played at all) — an
   * explicit, visible consequence of leaving a track unmapped, rather
   * than an implicit silent fallback to channel 1 that could surprise
   * someone expecting it to just not play. durationSec is the longest
   * clip extent across every mapped track (0 if nothing is mapped).
   */
  // opts.minDurationSec: pad the mix with silence to at least this length.
  // The playback service passes its loop length (which also counts motion
  // automation past the end of the audio) so audio and motion loop together.
  async render(doc, opts = {}) {
    const minDurationSec = Math.max(0, Number(opts.minDurationSec) || 0);
    if (!doc.audioOutput) throw new Error('project has no audio output device selected');
    const channelCount = doc.audioOutput.channelCount;
    const audioDir = this.deps.audioDir(doc.id);
    const mappedTracks = (doc.audioTracks || []).filter((t) => typeof t.outputChannel === 'number');

    if (mappedTracks.length === 0) {
      // Nothing mapped: render a silent channelCount-channel file at a
      // nominal 1s duration rather than erroring — mirrors
      // PlaybackService.computeDuration()'s own "floor at 1s so an
      // empty project doesn't divide-by-zero loop instantly" posture.
      const outPath = path.join(os.tmpdir(), `webdaw-audio-${this.renderTag}${doc.id}.wav`);
      const silentSec = Math.max(1, minDurationSec);
      await execFileP('ffmpeg', ['-y', '-f', 'lavfi', '-i', `anullsrc=channel_layout=${channelCount}c:sample_rate=${RENDER_SAMPLE_RATE}`, '-t', String(silentSec), outPath]);
      this.renderPath = outPath;
      this.renderedForProjectId = doc.id;
      this.durationSec = silentSec;
      return { path: outPath, durationSec: silentSec };
    }

    // Longest extent across every MAPPED track's clips (unmapped tracks
    // don't contribute to duration since they're not in the mix at all).
    let durationSec = 0;
    const inputs = []; // ffmpeg -i args, one per clip across every mapped track
    const clipMeta = []; // { inputIndex, channel, startTime, durationSec }
    for (const track of mappedTracks) {
      for (const clip of track.clips || []) {
        if (!clip.fileName) continue;
        const filePath = path.join(audioDir, clip.fileName);
        if (!fs.existsSync(filePath)) continue; // referenced file missing on disk — skip rather than fail the whole render
        const dur = await probeDuration(filePath);
        if (dur === null) continue;
        inputs.push(filePath);
        clipMeta.push({ inputIndex: inputs.length - 1, channel: track.outputChannel, startTime: clip.startTime || 0, durationSec: dur });
        durationSec = Math.max(durationSec, (clip.startTime || 0) + dur);
      }
    }
    durationSec = Math.max(durationSec, minDurationSec);
    if (clipMeta.length === 0) {
      const outPath = path.join(os.tmpdir(), `webdaw-audio-${this.renderTag}${doc.id}.wav`);
      const silentSec = Math.max(1, minDurationSec);
      await execFileP('ffmpeg', ['-y', '-f', 'lavfi', '-i', `anullsrc=channel_layout=${channelCount}c:sample_rate=${RENDER_SAMPLE_RATE}`, '-t', String(silentSec), outPath]);
      this.renderPath = outPath;
      this.renderedForProjectId = doc.id;
      this.durationSec = silentSec;
      return { path: outPath, durationSec: silentSec };
    }

    // Build a filter_complex: each clip is delayed to its startTime
    // (adelay, in milliseconds, one value per channel of the delayed
    // stream — the clip itself is mono going in), then panned onto its
    // target channel of a channelCount-wide bus (pan=Nc|c<idx>=c0),
    // then all pan outputs for clips sharing the SAME channel are
    // summed together (amix) before being merged across channels
    // (amerge would duplicate the silent channels; instead each
    // channel's clips are pre-mixed down to that ONE channel's mono
    // stream, then the per-channel mono streams are combined with a
    // final pan/amerge into the channelCount-wide output) — see the
    // inline comments below for the exact filter graph this builds.
    const byChannel = new Map(); // channel -> [{ inputIndex, startTime }]
    for (const m of clipMeta) {
      if (!byChannel.has(m.channel)) byChannel.set(m.channel, []);
      byChannel.get(m.channel).push(m);
    }
    const filterParts = [];
    const perChannelLabels = []; // one mono-stream label per channel 1..channelCount, 'silence' marker if nothing mapped there
    for (let ch = 1; ch <= channelCount; ch++) {
      const clipsOnThisChannel = byChannel.get(ch) || [];
      if (clipsOnThisChannel.length === 0) {
        perChannelLabels.push(null); // filled with anullsrc at merge time
        continue;
      }
      const delayed = clipsOnThisChannel.map((m) => {
        const label = `d${m.inputIndex}`;
        // Every clip -> mono at the render rate, so amerge below always
        // sees matching formats whatever each source file's rate is.
        filterParts.push(`[${m.inputIndex}:a]aresample=${RENDER_SAMPLE_RATE},aformat=sample_rates=${RENDER_SAMPLE_RATE}:channel_layouts=mono,adelay=${Math.round(m.startTime * 1000)}:all=1[${label}]`);
        return `[${label}]`;
      });
      const chLabel = `ch${ch}`;
      // apad to the full project length: amerge STOPS AT ITS SHORTEST
      // INPUT, so without this the whole mix was cut off where the
      // earliest-ending channel's audio ended, silencing any channel whose
      // clips come later (reported: channel 2 never played when its clip
      // started after channel 1's last clip had ended).
      const pad = `apad=whole_dur=${durationSec}`;
      if (delayed.length === 1) {
        filterParts.push(`${delayed[0]}${pad}[${chLabel}]`);
      } else {
        filterParts.push(`${delayed.join('')}amix=inputs=${delayed.length}:duration=longest:normalize=0,${pad}[${chLabel}]`);
      }
      perChannelLabels.push(chLabel);
    }
    // Final merge: amerge needs every input to be a real stream, so a
    // channel with nothing mapped gets an explicit silent mono source
    // rather than being skipped (which would shift every later
    // channel's index down by one).
    const mergeInputs = [];
    for (let i = 0; i < channelCount; i++) {
      if (perChannelLabels[i]) {
        mergeInputs.push(`[${perChannelLabels[i]}]`);
      } else {
        const silLabel = `sil${i}`;
        filterParts.push(`anullsrc=channel_layout=mono:sample_rate=${RENDER_SAMPLE_RATE}:d=${durationSec}[${silLabel}]`);
        mergeInputs.push(`[${silLabel}]`);
      }
    }
    filterParts.push(`${mergeInputs.join('')}amerge=inputs=${channelCount}[mixout]`);
    const filterComplex = filterParts.join(';');

    const outPath = path.join(os.tmpdir(), `webdaw-audio-${this.renderTag}${doc.id}.wav`);
    const args = ['-y'];
    for (const f of inputs) args.push('-i', f);
    args.push(
      '-filter_complex', filterComplex,
      '-map', '[mixout]',
      '-ar', String(RENDER_SAMPLE_RATE),
      '-t', String(durationSec),
      outPath,
    );
    await execFileP('ffmpeg', args);
    this.renderPath = outPath;
    this.renderedForProjectId = doc.id;
    this.durationSec = durationSec;
    return { path: outPath, durationSec };
  }

  /** Starts (or restarts, if already playing) streaming the current
   * render to the given ALSA device, from `fromSec` (defaults to 0, or
   * the position where the last pause/stop left off if omitted and
   * pausedAtSec is nonzero). Async: MUST wait for any previous process
   * on this same device to have actually exited (not just been sent a
   * signal — see stop()'s own comment) before spawning a new one, or
   * ALSA correctly refuses the new open with "Device or resource busy"
   * (confirmed via direct reproduction: a synchronous kill()-then-
   * spawn() stop()->start() sequence silently failed to resume
   * playback every time, because the OLD process hadn't released the
   * hardware device yet when the NEW one tried to claim it). */
  async start(deviceId, fromSec) {
    if (!this.renderPath) throw new Error('nothing rendered yet — call render() first');
    // Refuse to grab a card a desktop sound server owns: the exclusive open
    // would make PipeWire/WirePlumber drop its sink for every other app
    // (see audio-devices.js "SOUND-SERVER COEXISTENCE"). Checked here, not
    // only at selection time, because the sound server may have started
    // since (e.g. desktop login after an autostart boot).
    const owner = managedBySoundServer(deviceId);
    // The card is now the sound server's (desktop session started, or it
    // always was): play through the server's own output for that card.
    const viaSink = owner ? soundServerSinkForHw(deviceId) : null;
    if (owner && !viaSink) {
      throw new Error(`${deviceId} is in use by ${owner}; opening it directly would cut off desktop audio. Select the shared "System sound server" output instead, or stop ${owner}.`);
    }
    await this.stop(); // idempotent; also handles "already playing, restart at a new position" (e.g. seek)
    this.deviceId = deviceId;
    const startAt = typeof fromSec === 'number' ? fromSec : this.pausedAtSec;
    const args = ['-hide_banner', '-loglevel', 'error'];
    if (startAt > 0) args.push('-ss', String(startAt));
    if (this.loop) args.push('-stream_loop', '-1');
    const sink = viaSink || soundServerSinkName(deviceId);
    if (sink) args.push('-i', this.renderPath, '-f', 'pulse', '-name', 'Servo Web DAW', '-device', sink, 'webdaw');
    else args.push('-i', this.renderPath, '-f', 'alsa', deviceId);
    const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    this.proc = proc;
    // Only clear this.proc if it's still THIS process (a fast stop+start
    // must not let the old process's late exit null out the new one).
    // If ffmpeg dies on its own (output device gone, sink missing, ...),
    // keep the reason so the service/host-audio status can show it.
    let stderrTail = '';
    this.lastError = null;
    proc.stderr.on('data', (d) => { stderrTail = (stderrTail + d).slice(-400); });
    proc.on('exit', (code, signal) => {
      if (this.proc !== proc) return;
      this.proc = null;
      if (signal !== 'SIGKILL') this.lastError = `audio output stopped (ffmpeg ${signal || 'exit ' + code}): ${stderrTail.trim().split('\n').pop() || 'no details'}`;
    });
    this.startedAtMs = performance.now();
    this.pausedAtSec = startAt;
  }

  /** Stops playback, remembering the current position so a later
   * start() with no explicit fromSec resumes from here (matches the
   * authoring GUI's own transport "Stop halts, does NOT reset
   * position" semantics — see README/app.js's stop()). Async: awaits
   * the process's real 'exit' event (not just sending SIGTERM and
   * returning immediately) so the ALSA device is GENUINELY free by the
   * time this resolves — callers that then immediately start() again
   * (resume, seek-while-playing) can rely on that, rather than racing
   * the OS's own device-teardown timing. */
  stop() {
    if (!this.proc) return Promise.resolve();
    const pos = this.position();
    this.pausedAtSec = pos;
    const proc = this.proc;
    // SIGKILL, not SIGTERM: on SIGTERM ffmpeg first plays out its buffered
    // ALSA audio (~700ms measured through PipeWire), so Stop audibly lagged
    // and every seek/restart waited for it. There's nothing to finalize (it
    // only streams an already-rendered file), and the kernel releases the
    // device the moment the process dies (~10ms measured).
    return new Promise((resolve) => {
      if (proc.exitCode !== null || proc.signalCode !== null) return resolve();
      proc.once('exit', () => resolve());
      try { proc.kill('SIGKILL'); } catch (e) { resolve(); }
    });
  }

  /** Jumps to an exact position, continuing to play if it already was. */
  async seek(sec) {
    const wasPlaying = this.isPlaying;
    const deviceId = this.deviceId;
    this.pausedAtSec = Math.max(0, sec);
    if (wasPlaying && deviceId) await this.start(deviceId, this.pausedAtSec);
  }
}

/** Probes a media file's duration in seconds via ffprobe. Returns null
 * (rather than throwing) on any failure — a corrupt/missing/unreadable
 * clip file should drop out of the mix, not abort the whole render. */
async function probeDuration(filePath) {
  try {
    const { stdout } = await execFileP('ffprobe', [
      '-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', filePath,
    ]);
    const n = Number(stdout.trim());
    return Number.isFinite(n) ? n : null;
  } catch (e) {
    return null;
  }
}

module.exports = { AudioPlayer };
