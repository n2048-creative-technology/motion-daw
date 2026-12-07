'use strict';
/**
 * Native Node reimplementation of the subset of docs/serial-protocol.md
 * needed by the web DAW: move commands + node list (+ remote play/stop as
 * a nice-to-have pass-through). Pure encode/decode logic lives here with NO
 * I/O so it can be unit-tested without a real or fake serial port.
 *
 * Wire format: one JSON object per line, '\n'-terminated. '\r' tolerated.
 */

/** Build the line for a move command. Omitted axes are left out entirely so
 * the Master holds last-commanded position for that axis (per the spec). */
function encodeMove({ node, x, y, relay }) {
  if (typeof node !== 'number' || node < 0 || node > 250) {
    throw new Error('node must be 0-250');
  }
  const obj = { node };
  if (typeof x === 'number' && Number.isFinite(x)) obj.x = x;
  if (typeof y === 'number' && Number.isFinite(y)) obj.y = y;
  if (typeof relay === 'boolean') obj.relay = relay;
  return JSON.stringify(obj) + '\n';
}

function encodeList() {
  return JSON.stringify({ cmd: 'list' }) + '\n';
}

function encodeRemoteRecordStart(node) {
  return JSON.stringify({ cmd: 'remote_record_start', node }) + '\n';
}

function encodeRemoteRecordStop(node, name) {
  return JSON.stringify({ cmd: 'remote_record_stop', node, name }) + '\n';
}

function encodeRemotePlay(node, name, playId) {
  const obj = { cmd: 'remote_play', node, name };
  if (playId !== undefined) obj.play_id = playId;
  return JSON.stringify(obj) + '\n';
}

function encodeRemoteStop(node) {
  return JSON.stringify({ cmd: 'remote_stop', node }) + '\n';
}

function encodeRemoteClear(node) {
  return JSON.stringify({ cmd: 'remote_clear', node }) + '\n';
}

function encodeSpaceQuery(node) {
  return JSON.stringify({ cmd: 'space_query', node }) + '\n';
}

/**
 * Parse one received line (already stripped of \r\n) into a classified
 * reply object: { kind, raw, ...fields }. Unknown/malformed -> kind:'unknown'.
 */
function parseLine(line) {
  const text = line.trim();
  if (!text) return null;
  let obj;
  try {
    obj = JSON.parse(text);
  } catch (e) {
    return { kind: 'parse_error', raw: text, error: e.message };
  }
  if (obj && obj.type === 'nodes') {
    return { kind: 'nodes', nodes: obj.nodes || [] };
  }
  if (obj && obj.type === 'upload_result') {
    return { kind: 'upload_result', node: obj.node, name: obj.name, ok: obj.ok, points: obj.points, reason: obj.reason };
  }
  if (obj && obj.type === 'play_result') {
    return { kind: 'play_result', node: obj.node, name: obj.name, ok: obj.ok, reason: obj.reason };
  }
  if (obj && obj.type === 'space_reply') {
    return { kind: 'space_reply', node: obj.node, free_bytes: obj.free_bytes };
  }
  if (obj && typeof obj.ok === 'boolean') {
    return { kind: 'ack', ok: obj.ok, error: obj.error };
  }
  return { kind: 'unknown', raw: obj };
}

module.exports = {
  encodeMove,
  encodeList,
  encodeRemoteRecordStart,
  encodeRemoteRecordStop,
  encodeRemotePlay,
  encodeRemoteStop,
  encodeRemoteClear,
  encodeSpaceQuery,
  parseLine,
};
