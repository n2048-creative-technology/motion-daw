'use strict';
// Relay (on/off) motion tracks: values are exactly 0/1, held between points,
// and a relay-only move still reaches the Master in a form it accepts.
const assert = require('assert');
const { ccToTrackValue, normalizeRelayTrack, computeMoveCommands, evaluateCurve } = require('../server/curve');
const { SerialLink } = require('../server/serial-link');

function test(name, fn) {
  try { fn(); console.log('PASS:', name); } catch (e) { console.error('FAIL:', name, '-', e.message); process.exitCode = 1; }
}

const relayTrack = (points, min = 0, max = 1) => ({
  id: 'r', min, max, muted: false,
  hardwareTarget: { nodeId: 3, axis: 'relay' },
  curve: { points, defaultInterp: 'ease' },
});

test('a CC on a relay track is 0 or 1, never a fraction', () => {
  const t = relayTrack([]);
  assert.strictEqual(ccToTrackValue(t, 0), 0);
  assert.strictEqual(ccToTrackValue(t, 63), 0);
  assert.strictEqual(ccToTrackValue(t, 64), 1);
  assert.strictEqual(ccToTrackValue(t, 127), 1);
  assert.strictEqual(ccToTrackValue({ min: 0, max: 1, relay: true }, 100), 1); // recorder form
  assert.strictEqual(ccToTrackValue({ min: 0, max: 180 }, 127), 180); // ordinary track unchanged
});

test('normalizing an old relay track splits at its old range middle, 0-1, step', () => {
  const t = relayTrack([{ id: 'a', t: 0, v: 20, interp: 'ease' }, { id: 'b', t: 1, v: 150, interp: 'linear' }], 0, 180);
  assert.strictEqual(normalizeRelayTrack(t), true);
  assert.deepStrictEqual([t.min, t.max], [0, 1]);
  assert.deepStrictEqual(t.curve.points.map((p) => [p.v, p.interp]), [[0, 'step'], [1, 'step']]);
  assert.strictEqual(normalizeRelayTrack(t), false); // idempotent
});

test('normalizing leaves x/y tracks alone', () => {
  const t = relayTrack([{ id: 'a', t: 0, v: 0.3, interp: 'ease' }]);
  t.hardwareTarget.axis = 'x';
  assert.strictEqual(normalizeRelayTrack(t), false);
  assert.strictEqual(t.curve.points[0].v, 0.3);
});

test('a relay holds its value until the next point, then the move carries a boolean', () => {
  const t = relayTrack([{ id: 'a', t: 0, v: 0 }, { id: 'b', t: 2, v: 1 }]);
  normalizeRelayTrack(t);
  assert.strictEqual(evaluateCurve(t.curve, 1.9), 0);
  assert.deepStrictEqual(computeMoveCommands([t], 1.9), [{ node: 3, relay: false }]);
  assert.deepStrictEqual(computeMoveCommands([t], 2.0), [{ node: 3, relay: true }]);
});

function fakeLink() {
  const link = new SerialLink();
  const lines = [];
  link._write = (line) => lines.push(JSON.parse(line));
  return { link, lines };
}

test('a relay-only move re-sends the angle last commanded to that Node', () => {
  const { link, lines } = fakeLink();
  link.move({ node: 3, x: 100, y: 45 });
  link.move({ node: 3, relay: true });
  assert.deepStrictEqual(lines[1], { node: 3, x: 100, y: 45, relay: true });
});

test('with nothing commanded yet, a relay-only move uses the Node\'s reported angle', () => {
  const { link, lines } = fakeLink();
  link.positionOf = (id) => (id === 5 ? { x: 80, y: 95 } : null);
  link.move({ node: 5, relay: true });
  assert.deepStrictEqual(lines[0], { node: 5, x: 80, y: 95, relay: true });
});

test('with no angle known at all, the relay still goes out', () => {
  const { link, lines } = fakeLink();
  link.move({ node: 7, relay: false });
  assert.deepStrictEqual(lines[0], { node: 7, relay: false });
});

test('one-axis moves are not padded with the other axis', () => {
  const { link, lines } = fakeLink();
  link.move({ node: 3, x: 10, y: 20 });
  link.move({ node: 3, x: 30, relay: true });
  assert.deepStrictEqual(lines[1], { node: 3, x: 30, relay: true });
});
