#!/usr/bin/env node
'use strict';
/**
 * VIRTUAL ESP32 MASTER + LIVE MONITOR
 *
 * For checking, with no ESP32 or servos attached, that GUI fader moves and
 * automation curves really make it all the way out of this machine over the
 * serial protocol.
 *
 * It creates a virtual serial cable (a socat PTY pair). The server connects
 * to one end exactly like a USB ESP32 (MIDI/HW modal → it's listed as
 * "Virtual ESP32"); this script sits on the other end, plays the Master
 * board (answers the node `list` poll, acks commands), and decodes every
 * move line that arrives. What you see here is what a real Master would
 * have received on the wire — the bytes passed through the server's
 * SerialLink, not a copy of GUI state.
 *
 *   npm run virtual-esp32              # monitor on http://localhost:7880
 *   node tools/virtual-esp32.js --nodes 1,2,3 --port 7880
 *
 * The monitor page also connects to the DAW server (default
 * http://localhost:7890, --server to change) to show the transport state
 * and to flag motion tracks with no hardware target (node/axis) — those
 * never send anything to serial, which otherwise looks like a broken link.
 *
 * Needs `socat` (pacman -S socat / apt install socat).
 */

const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { SerialPort } = require('serialport');
const { VIRTUAL_PORT_PATH } = require('../server/virtual-port');

// ---- args ----
const args = process.argv.slice(2);
function arg(name, def) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
}
if (args.includes('--help') || args.includes('-h')) {
  console.log('usage: node tools/virtual-esp32.js [--port 7880] [--nodes 1,2,...] [--offline 4,...] [--server http://localhost:7890]');
  process.exit(0);
}
const HTTP_PORT = Number(arg('port', 7880));
// --offline 4,7: listed by the Master but not heard from lately (large age_ms),
// like a Node that was powered off after it joined.
const OFFLINE_IDS = arg('offline', '').split(',').filter(Boolean).map(Number);
const NODE_IDS = arg('nodes', '1,2,3,4,5,6,7,8').split(',').map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n <= 250);
const DAW_SERVER = arg('server', 'http://localhost:7890');
const MONITOR_END = `${VIRTUAL_PORT_PATH}-monitor`;

// ---- state ----
const startedAt = Date.now();
const nodes = new Map(); // id -> { x, y, relay, lastAt, count, history: [{t, x, y}] }
const recent = []; // last raw lines received, newest last
let totalLines = 0;
let totalMoves = 0;
let lastListAt = null;
let parseErrors = 0;
const moveTimes = []; // timestamps of recent moves, for msgs/sec
const HISTORY_MS = 15000;

function nodeEntry(id) {
  if (!nodes.has(id)) nodes.set(id, { x: null, y: null, relay: null, lastAt: null, count: 0, history: [] });
  return nodes.get(id);
}

// ---- virtual cable ----
fs.mkdirSync(path.dirname(VIRTUAL_PORT_PATH), { recursive: true });
for (const p of [VIRTUAL_PORT_PATH, MONITOR_END]) { try { fs.unlinkSync(p); } catch (e) { /* not there */ } }
const socat = spawn('socat', [
  `pty,raw,echo=0,link=${VIRTUAL_PORT_PATH}`,
  `pty,raw,echo=0,link=${MONITOR_END}`,
], { stdio: ['ignore', 'ignore', 'pipe'] });
socat.on('error', (e) => {
  console.error(e.code === 'ENOENT' ? 'socat not found: install it (pacman -S socat / apt install socat)' : e.message);
  process.exit(1);
});
socat.on('exit', (code) => { console.error(`socat exited (${code})`); cleanup(1); });

let port = null;
function waitForLink(tries = 50) {
  if (fs.existsSync(MONITOR_END) && fs.existsSync(VIRTUAL_PORT_PATH)) return openMonitorEnd();
  if (tries <= 0) { console.error('socat did not create the PTY pair'); cleanup(1); return; }
  setTimeout(() => waitForLink(tries - 1), 100);
}
waitForLink();

function openMonitorEnd() {
  port = new SerialPort({ path: MONITOR_END, baudRate: 115200 });
  let buf = '';
  port.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, '');
      buf = buf.slice(i + 1);
      if (line.trim()) onLine(line);
    }
  });
  port.on('error', (e) => console.error('monitor port error:', e.message));
  port.on('open', () => {
    console.log(`Virtual ESP32 ready.`);
    console.log(`  serial port for the DAW: ${VIRTUAL_PORT_PATH}`);
    console.log(`    (GUI: 🎛 MIDI/HW → refresh → pick "Virtual ESP32" → Connect)`);
    console.log(`  emulated nodes: ${NODE_IDS.join(', ')}`);
    console.log(`  live monitor:   http://localhost:${HTTP_PORT}`);
  });
}

function reply(obj) {
  if (port && port.isOpen) port.write(JSON.stringify(obj) + '\n');
}

function onLine(line) {
  totalLines++;
  const now = Date.now();
  recent.push({ t: now, line });
  if (recent.length > 200) recent.shift();
  let msg;
  try { msg = JSON.parse(line); } catch (e) { parseErrors++; broadcastEvent({ kind: 'raw', t: now, line, error: 'not JSON' }); return; }

  if (msg && msg.cmd === 'list') {
    lastListAt = now;
    // Same shape as the real Master's reply (servo-motion-controller
    // docs/serial-protocol.md): the Node's actual x/y/relay plus age_ms
    // since its last heartbeat (~1 s apart).
    reply({ type: 'nodes', nodes: NODE_IDS.map((id) => {
      const n = nodes.get(id);
      return {
        id,
        x: n && n.x !== null ? n.x : 90,
        y: n && n.y !== null ? n.y : 90,
        relay: !!(n && n.relay),
        age_ms: OFFLINE_IDS.includes(id) ? 600000 + Math.round(Math.random() * 1000) : Math.round(Math.random() * 1000),
      };
    }) });
    return; // polled every 2s by the server: not shown in the line log
  }
  if (msg && typeof msg.node === 'number' && !msg.cmd) {
    // move command (protocol.js encodeMove): omitted axes hold their last position
    totalMoves++;
    moveTimes.push(now);
    const n = nodeEntry(msg.node);
    if (typeof msg.x === 'number') n.x = msg.x;
    if (typeof msg.y === 'number') n.y = msg.y;
    if (typeof msg.relay === 'boolean') n.relay = msg.relay;
    n.lastAt = now;
    n.count++;
    n.history.push({ t: now, x: n.x, y: n.y });
    while (n.history.length && now - n.history[0].t > HISTORY_MS) n.history.shift();
    broadcastEvent({ kind: 'move', t: now, line, node: msg.node, known: NODE_IDS.includes(msg.node) });
    return;
  }
  if (msg && msg.cmd) {
    reply({ ok: true });
    broadcastEvent({ kind: 'cmd', t: now, line });
    return;
  }
  broadcastEvent({ kind: 'raw', t: now, line });
}

function movesPerSec() {
  const now = Date.now();
  while (moveTimes.length && now - moveTimes[0] > 1000) moveTimes.shift();
  return moveTimes.length;
}

function snapshot() {
  return {
    t: Date.now(),
    uptimeMs: Date.now() - startedAt,
    serverConnected: lastListAt !== null && Date.now() - lastListAt < 5000, // the server polls `list` every 2s while connected
    totalLines, totalMoves, parseErrors,
    movesPerSec: movesPerSec(),
    emulatedNodes: NODE_IDS,
    nodes: [...nodes.entries()].sort((a, b) => a[0] - b[0]).map(([id, n]) => ({ id, ...n })),
  };
}

// ---- terminal summary (1/s, only when something changed) ----
let lastPrinted = '';
setInterval(() => {
  const s = snapshot();
  const parts = s.nodes.filter((n) => Date.now() - n.lastAt < 2000).map((n) => {
    const v = [];
    if (n.x !== null) v.push(`x=${n.x.toFixed(1)}`);
    if (n.y !== null) v.push(`y=${n.y.toFixed(1)}`);
    if (n.relay !== null) v.push(`relay=${n.relay ? 'on' : 'off'}`);
    return `node ${n.id}: ${v.join(' ')}`;
  });
  const text = `[${s.serverConnected ? 'DAW connected' : 'DAW not connected'}] ${s.movesPerSec} moves/s` + (parts.length ? ' | ' + parts.join(' | ') : '');
  if (text !== lastPrinted) { console.log(text); lastPrinted = text; }
}, 1000);

// ---- web monitor (SSE) ----
const clients = new Set();
function broadcastEvent(ev) {
  const data = `event: line\ndata: ${JSON.stringify(ev)}\n\n`;
  for (const res of clients) res.write(data);
}
setInterval(() => {
  const data = `event: state\ndata: ${JSON.stringify(snapshot())}\n\n`;
  for (const res of clients) res.write(data);
}, 100);

const PAGE = fs.readFileSync(path.join(__dirname, 'virtual-esp32.html'), 'utf8');
const httpServer = http.createServer((req, res) => {
  if (req.url === '/events') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    res.write(`event: config\ndata: ${JSON.stringify({ dawServer: DAW_SERVER, portPath: VIRTUAL_PORT_PATH })}\n\n`);
    for (const r of recent.slice(-50)) res.write(`event: line\ndata: ${JSON.stringify({ kind: 'history', t: r.t, line: r.line })}\n\n`);
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }
  if (req.url === '/state') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(snapshot()));
    return;
  }
  // Same-origin proxy to the DAW server's REST API, so the page can check
  // projects/tracks without CORS (read-only GETs only).
  if (req.url.startsWith('/daw/api/') && req.method === 'GET') {
    const target = new URL(req.url.slice(4), DAW_SERVER);
    http.get(target, (up) => {
      res.writeHead(up.statusCode, { 'content-type': up.headers['content-type'] || 'application/json' });
      up.pipe(res);
    }).on('error', (e) => { res.writeHead(502); res.end(JSON.stringify({ error: e.message })); });
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(PAGE);
});
httpServer.listen(HTTP_PORT, '0.0.0.0');
httpServer.on('error', (e) => { console.error(`monitor HTTP port ${HTTP_PORT}: ${e.message}`); cleanup(1); });

// ---- cleanup ----
let cleaningUp = false;
function cleanup(code = 0) {
  if (cleaningUp) return;
  cleaningUp = true;
  try { if (port && port.isOpen) port.close(); } catch (e) { /* ignore */ }
  try { socat.kill(); } catch (e) { /* ignore */ }
  for (const p of [VIRTUAL_PORT_PATH, MONITOR_END]) { try { fs.unlinkSync(p); } catch (e) { /* gone */ } }
  process.exit(code);
}
process.on('SIGINT', () => cleanup(0));
process.on('SIGTERM', () => cleanup(0));
