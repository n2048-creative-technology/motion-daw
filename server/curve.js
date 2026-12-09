'use strict';
/**
 * Point-based automation curve evaluation + resampling.
 *
 * A curve is { points: [{id,t,v,interp}], defaultInterp }, points sorted by t.
 * `interp` on a point describes the interpolation of the SEGMENT from that
 * point to the next one:
 *   - 'linear': straight line from (t,v) to (tNext,vNext)
 *   - 'ease':   cosine-based ease-in/ease-out between the two values
 *   - 'step':   holds this point's value until tNext, then jumps
 * This is a deliberately minimal v1 (no bezier handles) per spec.
 */

function sortPoints(points) {
  return [...points].sort((a, b) => a.t - b.t);
}

/** Evaluate a curve's value at time t (seconds). Clamps to first/last point
 * outside the curve's time range. Returns null if curve has no points. */
function evaluateCurve(curve, t) {
  const pts = sortPoints(curve.points || []);
  if (pts.length === 0) return null;
  if (t <= pts[0].t) return pts[0].v;
  if (t >= pts[pts.length - 1].t) return pts[pts.length - 1].v;
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    if (t >= a.t && t <= b.t) {
      const span = b.t - a.t;
      const frac = span === 0 ? 0 : (t - a.t) / span;
      const interp = a.interp || curve.defaultInterp || 'ease';
      switch (interp) {
        case 'step':
          return a.v;
        case 'ease': {
          const eased = 0.5 - 0.5 * Math.cos(Math.PI * frac);
          return a.v + (b.v - a.v) * eased;
        }
        case 'linear':
        default:
          return a.v + (b.v - a.v) * frac;
      }
    }
  }
  return pts[pts.length - 1].v;
}

/**
 * Resample a dense raw recorded sample stream ([{t,v}, ...], typically one
 * sample per MIDI CC message or per fixed tick during an active recording
 * pass) down into a sparse point stream suitable for the canonical
 * points[] model. Collapses runs of near-equal slope into a single segment
 * (simple Douglas-Peucker-ish greedy error-bound simplification), so a long
 * held fader move doesn't produce one point per CC message.
 *
 * epsilon is in the SAME units as v (the track's value range), default
 * picked as ~0.5% of a typical 0-127 CC range.
 */
function resampleToPoints(rawSamples, { epsilon = 0.5, defaultInterp = 'linear' } = {}) {
  const samples = [...rawSamples].sort((a, b) => a.t - b.t);
  if (samples.length === 0) return [];
  if (samples.length <= 2) {
    return samples.map((s, i) => ({ id: `rp_${i}_${Math.round(s.t * 1000)}`, t: s.t, v: s.v, interp: defaultInterp }));
  }

  function simplify(points) {
    if (points.length < 3) return points;
    const first = points[0];
    const last = points[points.length - 1];
    let maxDist = -1;
    let maxIdx = -1;
    const dt = last.t - first.t;
    const dv = last.v - first.v;
    const norm = Math.sqrt(dt * dt + dv * dv) || 1;
    for (let i = 1; i < points.length - 1; i++) {
      const p = points[i];
      // perpendicular distance from p to line(first,last) in (t,v) plane
      const cross = Math.abs((p.t - first.t) * dv - (p.v - first.v) * dt) / norm;
      if (cross > maxDist) {
        maxDist = cross;
        maxIdx = i;
      }
    }
    if (maxDist > epsilon && maxIdx !== -1) {
      const left = simplify(points.slice(0, maxIdx + 1));
      const right = simplify(points.slice(maxIdx));
      return [...left.slice(0, -1), ...right];
    }
    return [first, last];
  }

  const simplified = simplify(samples);
  return simplified.map((s, i) => ({ id: `rp_${i}_${Math.round(s.t * 1000)}`, t: s.t, v: s.v, interp: defaultInterp }));
}

// ---- Relay (on/off) tracks ----
// A motion track whose hardwareTarget.axis is 'relay' drives a Node's
// relay/light output, which is either on or off. Its values are exactly 0
// (off) and 1 (on) — never fractions — and every point holds ('step') until
// the next one, so the light switches at a point rather than halfway along
// a ramp. normalizeRelayTrack() enforces that on every load and save.
function isRelayTrack(track) {
  return !!(track && track.hardwareTarget && track.hardwareTarget.axis === 'relay');
}

/** 0/1 for a relay value: anything at or past the middle of the range is on. */
function relayBit(value, min = 0, max = 1) {
  return value >= (min + max) / 2 ? 1 : 0;
}

/** Converts a 0-127 MIDI CC to a track's value: a fader position for an
 * ordinary track, 0/1 for a relay track (upper half of the travel = on).
 * `track` may be a track or a recorder ({min, max, relay}). */
function ccToTrackValue(track, cc) {
  if (track.relay === true || isRelayTrack(track)) return cc >= 64 ? 1 : 0;
  return track.min + (cc / 127) * (track.max - track.min);
}

/** Makes a relay track's data on/off: range 0-1, every point 0 or 1 and
 * 'step'. Values recorded or drawn under an older range are split at that
 * range's middle. Returns true if anything changed. Idempotent. */
function normalizeRelayTrack(track) {
  if (!isRelayTrack(track)) return false;
  let changed = false;
  const min = Number.isFinite(track.min) ? track.min : 0;
  const max = Number.isFinite(track.max) ? track.max : 1;
  for (const p of (track.curve && track.curve.points) || []) {
    const bit = relayBit(p.v, min, max);
    if (p.v !== bit) { p.v = bit; changed = true; }
    if (p.interp !== 'step') { p.interp = 'step'; changed = true; }
  }
  if (track.min !== 0 || track.max !== 1) { track.min = 0; track.max = 1; changed = true; }
  return changed;
}

module.exports = {
  evaluateCurve, resampleToPoints, sortPoints, splicePoints, computeMoveCommands,
  isRelayTrack, relayBit, ccToTrackValue, normalizeRelayTrack,
};

/**
 * Shared hardware-move-command computation: evaluates every motion
 * track's curve at time `t` and groups the results by hardwareTarget
 * nodeId into one move command per node (per spec: both axes must travel
 * together to avoid "dog-legging" a diagonal move). Used by BOTH the
 * live-editing transport's serial ticker (startSerialTicker() in
 * server/index.js) AND the headless loop-playback service
 * (server/playback-service.js) — factored out here specifically so the
 * two callers can never drift from each other's move-generation logic.
 * Muted motion tracks are skipped entirely (never evaluated/included).
 */
function computeMoveCommands(motionTracks, t, valueOverrides) {
  const byNode = new Map();
  for (const track of motionTracks || []) {
    if (track.muted) continue;
    if (!track.hardwareTarget || track.hardwareTarget.nodeId === undefined) continue;
    // valueOverrides (optional Map<trackId, number>): lets a caller feed a
    // LIVE value instead of evaluating the persisted curve — used by
    // server/index.js's startSerialTicker() so a track currently being
    // actively recorded drives real hardware from "what the fader is
    // doing right now" rather than stale pre-existing curve data (see
    // README "Live hardware drive during recording"). Playback-service.js
    // never passes this, so its headless-loop behavior is unaffected.
    const hasOverride = valueOverrides && valueOverrides.has(track.id);
    const value = hasOverride ? valueOverrides.get(track.id) : evaluateCurve(track.curve, t);
    if (value === null || value === undefined) continue;
    const nodeId = track.hardwareTarget.nodeId;
    const entry = byNode.get(nodeId) || { node: nodeId };
    if (track.hardwareTarget.axis === 'x') entry.x = value;
    else if (track.hardwareTarget.axis === 'y') entry.y = value;
    else if (track.hardwareTarget.axis === 'relay') entry.relay = relayBit(value, track.min, track.max) === 1;
    byNode.set(nodeId, entry);
  }
  return [...byNode.values()];
}

/**
 * Merge newly-resampled punch-recorded points into an existing points
 * array, preserving everything OUTSIDE [punchIn, actualEnd) byte-for-byte
 * and replacing only the points INSIDE that window with `newPoints`.
 *
 * TAPE-STYLE PROGRESSIVE ERASURE (finalize side): `actualEnd` is the
 * boundary up to which THIS pass's capture genuinely reached — NOT
 * necessarily punchOut. A real tape recorder's erase head only ever
 * erases/replaces whatever it actually passed over; if the pass was
 * stopped early (partway through the punch window), everything from
 * that stop-point onward must be PRESERVED untouched, exactly as it
 * stood before the pass, because the head never reached it. Callers
 * compute `actualEnd` as the greater of punchIn and the pass's last
 * actually-captured sample time, clamped to punchOut (see
 * finalizeRecorders() in server/index.js for exactly how). When the
 * pass ran all the way to punchOut (or beyond, which capture itself
 * already clamps against), actualEnd === punchOut and this produces
 * the same full-window-replace result as before — no regression for
 * the common/expected case.
 *
 * Boundary handling: to keep interpolation continuity at the splice
 * seams, we clip `existingPoints` to those strictly outside
 * [punchIn, actualEnd), then merge in `newPoints` (capture itself
 * already only writes samples inside [punchIn, punchOut) per the
 * transport, so newPoints should already respect actualEnd on the
 * high side too when actualEnd < punchOut — the early-stop case).
 */
function splicePoints(existingPoints, newPoints, punchIn, actualEnd) {
  const before = (existingPoints || []).filter((p) => p.t < punchIn);
  const after = (existingPoints || []).filter((p) => p.t >= actualEnd);
  const merged = [...before, ...newPoints, ...after];
  return sortPoints(merged);
}
