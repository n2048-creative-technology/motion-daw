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
      const interp = a.interp || curve.defaultInterp || 'linear';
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

module.exports = { evaluateCurve, resampleToPoints, sortPoints };
