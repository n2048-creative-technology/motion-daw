'use strict';
// Protocol encode/decode unit test against the exact examples in
// docs/serial-protocol.md, run without any real/fake serial I/O.
const assert = require('assert');
const protocol = require('../server/protocol');

function test(name, fn) {
  try { fn(); console.log('PASS:', name); } catch (e) { console.error('FAIL:', name, '-', e.message); process.exitCode = 1; }
}

test('encodeMove matches spec example {"node": 3, "x": 120.5, "y": 90.0}', () => {
  const line = protocol.encodeMove({ node: 3, x: 120.5, y: 90.0 });
  assert.strictEqual(line, '{"node":3,"x":120.5,"y":90}\n');
  // Note: spec shows y:90.0 but JSON has no trailing .0 distinction; value is numerically 90.
  const parsed = JSON.parse(line);
  assert.strictEqual(parsed.node, 3);
  assert.strictEqual(parsed.x, 120.5);
  assert.strictEqual(parsed.y, 90);
});

test('encodeMove omits missing axis (holds last commanded position)', () => {
  const line = protocol.encodeMove({ node: 5, x: 45 });
  const parsed = JSON.parse(line);
  assert.strictEqual(parsed.node, 5);
  assert.strictEqual(parsed.x, 45);
  assert.strictEqual('y' in parsed, false);
});

test('encodeMove includes relay only when boolean given', () => {
  const line1 = protocol.encodeMove({ node: 3, x: 1, y: 2, relay: true });
  assert.strictEqual(JSON.parse(line1).relay, true);
  const line2 = protocol.encodeMove({ node: 3, x: 1, y: 2 });
  assert.strictEqual('relay' in JSON.parse(line2), false);
});

test('encodeMove rejects out-of-range node', () => {
  assert.throws(() => protocol.encodeMove({ node: 999, x: 1 }));
});

test('encodeList matches spec {"cmd": "list"}', () => {
  assert.strictEqual(protocol.encodeList(), '{"cmd":"list"}\n');
});

test('encodeRemotePlay matches spec shape', () => {
  const line = protocol.encodeRemotePlay(3, 'dance1', 2718281828);
  assert.deepStrictEqual(JSON.parse(line), { cmd: 'remote_play', node: 3, name: 'dance1', play_id: 2718281828 });
});

test('encodeRemoteStop / encodeRemoteClear / encodeSpaceQuery shapes', () => {
  assert.deepStrictEqual(JSON.parse(protocol.encodeRemoteStop(3)), { cmd: 'remote_stop', node: 3 });
  assert.deepStrictEqual(JSON.parse(protocol.encodeRemoteClear(3)), { cmd: 'remote_clear', node: 3 });
  assert.deepStrictEqual(JSON.parse(protocol.encodeSpaceQuery(3)), { cmd: 'space_query', node: 3 });
});

test('parseLine: move ack ok', () => {
  const parsed = protocol.parseLine('{"ok":true}');
  assert.strictEqual(parsed.kind, 'ack');
  assert.strictEqual(parsed.ok, true);
});

test('parseLine: move ack failure with error', () => {
  const parsed = protocol.parseLine('{"ok":false,"error":"bad_json"}');
  assert.strictEqual(parsed.kind, 'ack');
  assert.strictEqual(parsed.ok, false);
  assert.strictEqual(parsed.error, 'bad_json');
});

test('parseLine: nodes list reply matches spec example', () => {
  const raw = '{"type":"nodes","nodes":[{"id":3,"x":120.5,"y":90.0,"relay":true,"age_ms":840}]}';
  const parsed = protocol.parseLine(raw);
  assert.strictEqual(parsed.kind, 'nodes');
  assert.strictEqual(parsed.nodes.length, 1);
  assert.strictEqual(parsed.nodes[0].id, 3);
  assert.strictEqual(parsed.nodes[0].x, 120.5);
  assert.strictEqual(parsed.nodes[0].relay, true);
});

test('parseLine: upload_result reply matches spec example', () => {
  const raw = '{"type":"upload_result","node":3,"name":"dance1","ok":true,"points":842}';
  const parsed = protocol.parseLine(raw);
  assert.strictEqual(parsed.kind, 'upload_result');
  assert.strictEqual(parsed.points, 842);
});

test('parseLine: play_result reply', () => {
  const raw = '{"type":"play_result","node":3,"name":"dance1","ok":true}';
  const parsed = protocol.parseLine(raw);
  assert.strictEqual(parsed.kind, 'play_result');
  assert.strictEqual(parsed.ok, true);
});

test('parseLine: space_reply', () => {
  const raw = '{"type":"space_reply","node":3,"free_bytes":48200}';
  const parsed = protocol.parseLine(raw);
  assert.strictEqual(parsed.kind, 'space_reply');
  assert.strictEqual(parsed.free_bytes, 48200);
});

test('parseLine: malformed line -> parse_error (not a crash)', () => {
  const parsed = protocol.parseLine('{not json');
  assert.strictEqual(parsed.kind, 'parse_error');
});

test('parseLine: blank line -> null', () => {
  assert.strictEqual(protocol.parseLine(''), null);
  assert.strictEqual(protocol.parseLine('   '), null);
});

// ---- Mock/fake serial port: byte-for-byte loopback check ----
test('mock serial loopback: written line matches expected bytes exactly', () => {
  const written = [];
  const fakePort = { write: (buf) => written.push(buf.toString()) };
  const line = protocol.encodeMove({ node: 3, x: 120.5, y: 90.0 });
  fakePort.write(line);
  assert.strictEqual(written[0], '{"node":3,"x":120.5,"y":90}\n');
  // round-trip: parse what we "sent" back through parseLine's JSON.parse path
  assert.deepStrictEqual(JSON.parse(written[0].trim()), { node: 3, x: 120.5, y: 90 });
});

console.log('protocol.test.js done.');
