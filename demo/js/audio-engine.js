// Web Audio-based multi-mono playback engine. Schedules every audio
// CLIP's decoded buffer against one shared AudioContext clock so they
// stay sample-locked. Backend doesn't touch audio playback at all.
//
// CLIP MODEL (see server/project-store.js's migrateAudioTracksToClips()
// for the full writeup): a track can now hold multiple clips, each an
// independent audio segment with its own startTime. Buffers are keyed by
// CLIP id, not track id — `longestDuration()` accounts for every clip's
// own startTime + duration, and play() schedules each clip to start at
// its OWN point in time relative to the transport position, not
// unconditionally at t=0 the way the old one-file-per-track model did.
//
// NO per-track mute: audio tracks no longer have a mute control (removed
// along with Pin, per explicit request — "remove the mute and pin from
// audio tracks"). Every loaded clip's source connects to monoMergeGain
// (see ensureMonoMixGraph() below), not straight to ctx.destination —
// "on the browser audio will always be mixed to mono" is now the ONLY
// playback mode (previously an optional #monoMixToggle checkbox; see
// that function's own comment for why).
const AudioEngine = (() => {
  let ctx = null;
  const clips = new Map(); // clipId -> { buf: AudioBuffer, trackId, startTime }
  let sources = new Map(); // clipId -> AudioBufferSourceNode (while playing)
  let startedAtCtxTime = 0; // ctx.currentTime when play started
  let startedAtPosition = 0; // transport position (s) at that moment
  let playing = false;
  let startedAtWallMs = 0; // performance.now() at play, for the fallback clock below
  let wallClock = false; // this play() started with a suspended AudioContext
  // "On the browser audio will always be mixed to mono, so the
  // checkbox is unnecessary" -- what used to be an OPTIONAL per-
  // browser toggle (monoMix / setMonoMix(), with a #monoMixToggle
  // checkbox in the UI) is now simply how this app always plays audio
  // in the browser: there's no separate hardware audio pipeline today
  // (Web Audio in this tab is the only place audio plays), so this
  // was already a purely local playback choice with zero effect on
  // the project file, the Pi host, or any other viewer -- removing the
  // toggle doesn't change that story, it just stops asking the user
  // to confirm a decision that was never actually optional in
  // practice. Every clip's source now unconditionally routes through
  // monoMergeGain (see ensureMonoMixGraph() below) instead of
  // branching on a flag.
  let monoMergeGain = null; // lazily created the first time it's needed
  // Per-device "Browser audio" toggle (app.js, persisted in localStorage):
  // muting here silences only THIS browser's playback; the transport,
  // playhead and host audio are unaffected. Useful when the host machine
  // plays the audio (Host audio) and this browser runs on the same machine,
  // or on an iPad that shouldn't make sound.
  let muted = false;

  function ensureCtx() {
    if (!ctx) ctx = new (window.AudioContext || window.webkitAudioContext)();
    return ctx;
  }

  // Builds (once) the mono-sum routing node: a GainNode forced to
  // channelCount:1 with channelCountMode:'explicit' and
  // channelInterpretation:'speakers' — connecting a stereo source into
  // a node configured this way triggers the Web Audio spec's own
  // standard stereo-to-mono downmix (L and R summed, not one channel
  // dropped), so every clip's audio genuinely combines into one signal
  // rather than silently losing a channel. That mono signal then
  // connects onward to ctx.destination, which upmixes it back to
  // stereo for actual playback (identical on both output channels).
  function ensureMonoMixGraph() {
    if (monoMergeGain) return monoMergeGain;
    monoMergeGain = ctx.createGain();
    monoMergeGain.channelCount = 1;
    monoMergeGain.channelCountMode = 'explicit';
    monoMergeGain.channelInterpretation = 'speakers';
    monoMergeGain.gain.value = muted ? 0 : 1;
    monoMergeGain.connect(ctx.destination);
    return monoMergeGain;
  }

  async function loadClip(clipId, trackId, url, startTime) {
    ensureCtx();
    const res = await fetch(url);
    const arr = await res.arrayBuffer();
    const buf = await ctx.decodeAudioData(arr.slice(0));
    clips.set(clipId, { buf, trackId, startTime: startTime || 0 });
    return buf;
  }

  // Updates a clip's startTime WITHOUT re-fetching/re-decoding its audio
  // (that would be wasteful just to move it in time) — used when a clip
  // block is dragged in the timeline UI. Takes effect on the NEXT play()
  // call; does not retroactively reschedule an already-playing source
  // (matches this app's existing posture elsewhere — e.g. zoom/scroll
  // changes don't live-reschedule playback either).
  function setClipStartTime(clipId, startTime) {
    const entry = clips.get(clipId);
    if (entry) entry.startTime = startTime;
  }

  function unloadClip(clipId) {
    clips.delete(clipId);
  }

  // Removes EVERY clip belonging to a track — used when a whole track is
  // deleted (previously this took a single trackId-keyed buffer; now it
  // has to find every clip entry whose trackId matches, since one track
  // can own several).
  function unloadTrack(trackId) {
    for (const [clipId, entry] of clips.entries()) {
      if (entry.trackId === trackId) clips.delete(clipId);
    }
  }

  function getClipBuffer(clipId) {
    const entry = clips.get(clipId);
    return entry ? entry.buf : undefined;
  }

  // Longest extent across every loaded clip's OWN startTime + duration —
  // not just duration alone, since a clip placed later in time can push
  // the project's effective end further out than its raw buffer length
  // would suggest.
  function longestDuration() {
    let max = 0;
    for (const { buf, startTime } of clips.values()) max = Math.max(max, startTime + buf.duration);
    return max;
  }

  // A browser only lets audio start after a user gesture. A GUI that starts
  // playing because ANOTHER GUI pressed Play (e.g. an iPad nobody has tapped
  // yet) has a suspended AudioContext whose clock doesn't move, so the
  // playhead falls back to the wall clock until the context runs.
  function ctxRunning() { return !!ctx && ctx.state === 'running'; }
  function currentPosition() {
    if (!playing) return startedAtPosition;
    if (wallClock) return startedAtPosition + Math.max(0, performance.now() - startedAtWallMs) / 1000;
    return startedAtPosition + (ctx.currentTime - startedAtCtxTime);
  }
  // Called on every user gesture: resume audio, and if we're playing on the
  // wall clock, restart the sources at the current position on the audio clock.
  function unlock() {
    ensureCtx();
    if (ctx.state === 'running') return;
    ctx.resume().then(() => { if (playing && wallClock) gotoPosition(currentPosition()); }).catch(() => {});
  }

  function stopSources() {
    for (const src of sources.values()) {
      try { src.stop(); } catch (e) { /* already stopped */ }
    }
    sources = new Map();
  }

  function play(fromPosition) {
    ensureCtx();
    stopSources();
    startedAtPosition = fromPosition;
    startedAtCtxTime = ctx.currentTime + 0.05; // small lookahead for scheduling accuracy
    wallClock = !ctxRunning();
    startedAtWallMs = performance.now() + 50; // same lookahead as the audio clock, so all GUIs line up
    // Suspended context: run on the wall clock, and switch to the audio clock
    // (restarting the sources in place) as soon as the browser allows audio.
    if (wallClock) ctx.resume().then(() => { if (playing && wallClock) gotoPosition(currentPosition()); }).catch(() => {});
    const outputNode = ensureMonoMixGraph();
    for (const [clipId, { buf, startTime }] of clips.entries()) {
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(outputNode);
      // Three cases relative to the transport position this play() call
      // starts from:
      //   1. The clip's whole span is in the past (startTime+duration <=
      //      fromPosition) — nothing to schedule, it's already over.
      //   2. The clip starts in the FUTURE (startTime > fromPosition) —
      //      schedule it to start later, at its own startTime, offset 0
      //      into the buffer.
      //   3. The clip has already started by fromPosition (startTime <=
      //      fromPosition < startTime+duration) — start it NOW, but
      //      offset into the buffer by however far past its own
      //      startTime the transport already is (matches the old
      //      single-clip-at-t=0 math exactly when startTime is 0).
      const clipEnd = startTime + buf.duration;
      if (clipEnd <= fromPosition) continue; // case 1: already fully in the past
      if (startTime > fromPosition) {
        // case 2: starts in the future — delay this source's start by
        // exactly that much real time from startedAtCtxTime.
        src.start(startedAtCtxTime + (startTime - fromPosition), 0);
      } else {
        // case 3: already underway — start now, offset into the buffer
        const offset = fromPosition - startTime;
        src.start(startedAtCtxTime, offset);
      }
      sources.set(clipId, src);
    }
    playing = true;
  }

  function pause() {
    const pos = currentPosition();
    stopSources();
    playing = false;
    startedAtPosition = pos;
    return pos;
  }

  function stop() {
    // DAW semantics: stop halts, does NOT reset position.
    return pause();
  }

  function gotoPosition(pos) {
    const wasPlaying = playing;
    stopSources();
    playing = false;
    startedAtPosition = pos;
    if (wasPlaying) play(pos);
  }

  function setMuted(m) {
    muted = !!m;
    if (monoMergeGain) monoMergeGain.gain.value = muted ? 0 : 1;
  }

  return {
    setMuted, unlock,
    ensureCtx, loadClip, setClipStartTime, unloadClip, unloadTrack, getClipBuffer, longestDuration,
    currentPosition, play, pause, stop, gotoPosition,
    get isPlaying() { return playing; },
    get isMuted() { return muted; },
  };
})();
