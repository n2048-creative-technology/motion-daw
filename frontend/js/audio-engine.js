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
// audio tracks"). Every loaded clip's source connects straight to
// ctx.destination with no GainNode/mute plumbing in between.
const AudioEngine = (() => {
  let ctx = null;
  const clips = new Map(); // clipId -> { buf: AudioBuffer, trackId, startTime }
  let sources = new Map(); // clipId -> AudioBufferSourceNode (while playing)
  let startedAtCtxTime = 0; // ctx.currentTime when play started
  let startedAtPosition = 0; // transport position (s) at that moment
  let playing = false;

  function ensureCtx() {
    if (!ctx) ctx = new (window.AudioContext || window.webkitAudioContext)();
    return ctx;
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

  function currentPosition() {
    if (!playing) return startedAtPosition;
    return startedAtPosition + (ctx.currentTime - startedAtCtxTime);
  }

  function stopSources() {
    for (const src of sources.values()) {
      try { src.stop(); } catch (e) { /* already stopped */ }
    }
    sources = new Map();
  }

  function play(fromPosition) {
    ensureCtx();
    if (ctx.state === 'suspended') ctx.resume();
    stopSources();
    startedAtPosition = fromPosition;
    startedAtCtxTime = ctx.currentTime + 0.05; // small lookahead for scheduling accuracy
    for (const [clipId, { buf, startTime }] of clips.entries()) {
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(ctx.destination);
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

  return {
    ensureCtx, loadClip, setClipStartTime, unloadClip, unloadTrack, getClipBuffer, longestDuration,
    currentPosition, play, pause, stop, gotoPosition,
    get isPlaying() { return playing; },
  };
})();
