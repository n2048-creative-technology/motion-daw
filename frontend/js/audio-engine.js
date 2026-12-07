// Web Audio-based multi-mono playback engine. Schedules every audio
// track's decoded buffer against one shared AudioContext clock so they
// stay sample-locked. Backend doesn't touch audio playback at all.
const AudioEngine = (() => {
  let ctx = null;
  const buffers = new Map(); // trackId -> AudioBuffer
  let sources = new Map(); // trackId -> AudioBufferSourceNode (while playing)
  let gains = new Map(); // trackId -> GainNode (while playing), lets mute toggle live
  const mutedTracks = new Set(); // trackId set, excluded from audible output
  let startedAtCtxTime = 0; // ctx.currentTime when play started
  let startedAtPosition = 0; // transport position (s) at that moment
  let playing = false;

  function ensureCtx() {
    if (!ctx) ctx = new (window.AudioContext || window.webkitAudioContext)();
    return ctx;
  }

  async function loadTrack(trackId, url) {
    ensureCtx();
    const res = await fetch(url);
    const arr = await res.arrayBuffer();
    const buf = await ctx.decodeAudioData(arr.slice(0));
    buffers.set(trackId, buf);
    return buf;
  }

  function unloadTrack(trackId) {
    buffers.delete(trackId);
  }

  function getBuffer(trackId) {
    return buffers.get(trackId);
  }

  function longestDuration() {
    let max = 0;
    for (const buf of buffers.values()) max = Math.max(max, buf.duration);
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
    gains = new Map();
  }

  // Per-track mute: excludes the track's buffer from audible Web Audio
  // output. Takes effect immediately if the track is currently playing
  // (toggles the live GainNode to 0/1) and is honored on the next play()
  // call either way (muted tracks aren't silenced by skipping scheduling —
  // they're still scheduled at gain 0 — so un-muting mid-playback doesn't
  // require a restart, it just raises that track's gain).
  function setMuted(trackId, muted) {
    if (muted) mutedTracks.add(trackId); else mutedTracks.delete(trackId);
    const gainNode = gains.get(trackId);
    if (gainNode) gainNode.gain.value = muted ? 0 : 1;
  }

  function play(fromPosition) {
    ensureCtx();
    if (ctx.state === 'suspended') ctx.resume();
    stopSources();
    startedAtPosition = fromPosition;
    startedAtCtxTime = ctx.currentTime + 0.05; // small lookahead for scheduling accuracy
    for (const [trackId, buf] of buffers.entries()) {
      const src = ctx.createBufferSource();
      src.buffer = buf;
      const gainNode = ctx.createGain();
      gainNode.gain.value = mutedTracks.has(trackId) ? 0 : 1;
      src.connect(gainNode);
      gainNode.connect(ctx.destination);
      const offset = Math.max(0, fromPosition);
      if (offset < buf.duration) {
        src.start(startedAtCtxTime, offset);
      }
      sources.set(trackId, src);
      gains.set(trackId, gainNode);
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
    ensureCtx, loadTrack, unloadTrack, getBuffer, longestDuration,
    currentPosition, play, pause, stop, gotoPosition, setMuted,
    get isPlaying() { return playing; },
  };
})();
