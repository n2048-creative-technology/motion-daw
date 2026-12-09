'use strict';
/**
 * Thin real-serial wrapper around protocol.js, talking to a Master ESP32
 * board over USB-CDC. Owns the SerialPort instance + a line-reassembly
 * buffer; all encode/decode logic itself lives in protocol.js so it can be
 * tested without any I/O.
 *
 * Mirrors scripts-tools/serial_link.py's behavior: open at 115200, read
 * lines in the background, hand each parsed line to a callback.
 */

const EventEmitter = require('events');
const fs = require('fs');
const protocol = require('./protocol');
const { VIRTUAL_PORT_PATH } = require('./virtual-port');

const BAUD_RATE = 115200;

class SerialLink extends EventEmitter {
  constructor() {
    super();
    this.port = null;
    this.path = null;
    this._buf = '';
    this._lastTargets = new Map(); // node -> {x,y,relay} last commanded (fills relay-only moves, see move())
    // (node) -> {x, y} | null: where a Node actually is, from the Master's
    // {"cmd":"list"} table — set by server/index.js.
    this.positionOf = () => null;
  }

  get isOpen() {
    return !!(this.port && this.port.isOpen);
  }

  /** List serial ports that look like USB-CDC devices (ESP32 boards show up this way). */
  // Can this process open the port? If not, which group owns it — e.g.
  // 'uucp' on Arch, 'dialout' on Debian/Raspberry Pi OS — for the fix hint.
  static access(path) {
    try {
      fs.accessSync(path, fs.constants.R_OK | fs.constants.W_OK);
      return { accessible: true, group: null };
    } catch (e) {
      let group = null;
      try {
        const gid = fs.statSync(path).gid;
        const line = fs.readFileSync('/etc/group', 'utf8').split('\n').find((l) => l.split(':')[2] === String(gid));
        group = line ? line.split(':')[0] : String(gid);
      } catch (e2) { /* unknown */ }
      return { accessible: false, group };
    }
  }

  static permissionHint(path) {
    const { group } = SerialLink.access(path);
    const user = require('os').userInfo().username;
    if (!group) return `Permission denied opening ${path}: the server's user ("${user}") can't read/write it.`;
    // In the group on paper (/etc/group) but not in this process: the server
    // was started from a login session older than the usermod.
    let listed = false;
    let gid = null;
    try {
      const line = fs.readFileSync('/etc/group', 'utf8').split('\n').find((l) => l.split(':')[0] === group);
      if (line) { gid = Number(line.split(':')[2]); listed = line.split(':')[3].split(',').includes(user); }
    } catch (e) { /* unknown */ }
    const has = gid !== null && typeof process.getgroups === 'function' && process.getgroups().includes(gid);
    if (listed && !has) {
      return `Permission denied opening ${path}: "${user}" is in the "${group}" group now, but this server was started from a login session that predates that, so it doesn't have the group yet. Log out of the desktop and back in (or reboot) and start the server again — or, right away, in the server's terminal: stop it, run "newgrp ${group}", then "npm start" again.`;
    }
    return `Permission denied opening ${path}: it belongs to the "${group}" group and the server runs as "${user}", who isn't in it. Fix once: sudo usermod -aG ${group} ${user} — then log out and back in (or reboot) and restart the server.`;
  }

  static async listPorts() {
    const { SerialPort } = require('serialport');
    const ports = await SerialPort.list();
    const list = ports
      // the 32 legacy /dev/ttyS* UARTs with nothing attached are just noise
      .filter((p) => !(/^\/dev\/ttyS\d+$/.test(p.path) && !p.manufacturer && !p.vendorId))
      .map((p) => ({
        path: p.path,
        manufacturer: p.manufacturer || null,
        vendorId: p.vendorId || null,
        productId: p.productId || null,
        serialNumber: p.serialNumber || null,
        ...SerialLink.access(p.path),
      }));
    // tools/virtual-esp32.js (a fake Master + monitor on a PTY) — listed
    // only while it's running; PTYs never appear in SerialPort.list().
    if (fs.existsSync(VIRTUAL_PORT_PATH)) {
      list.unshift({ path: VIRTUAL_PORT_PATH, manufacturer: 'Virtual ESP32 — tools/virtual-esp32.js', vendorId: null, productId: null, serialNumber: null, accessible: true, group: null });
    }
    return list;
  }

  async connect(path) {
    if (this.isOpen) await this.disconnect();
    const { SerialPort } = require('serialport');
    this.path = path;
    this.port = new SerialPort({ path, baudRate: BAUD_RATE });
    this._buf = '';
    this.port.on('data', (chunk) => this._onData(chunk));
    this.port.on('error', (err) => this.emit('error', err));
    this.port.on('close', () => this.emit('close'));
    try {
      await new Promise((resolve, reject) => {
        this.port.once('open', resolve);
        this.port.once('error', reject);
      });
    } catch (e) {
      // don't keep reporting the port we failed to open as ours
      this.port = null;
      this.path = null;
      if (/permission denied|EACCES/i.test(String(e && e.message))) throw new Error(SerialLink.permissionHint(path));
      throw e;
    }
    this.emit('open', path);
  }

  async disconnect() {
    if (this.port && this.port.isOpen) {
      await new Promise((resolve) => this.port.close(() => resolve()));
    }
    this.port = null;
    this.path = null;
    this._lastTargets.clear(); // another Master may be plugged in next
  }

  _onData(chunk) {
    this._buf += chunk.toString('utf8');
    let idx;
    while ((idx = this._buf.indexOf('\n')) >= 0) {
      const rawLine = this._buf.slice(0, idx).replace(/\r$/, '');
      this._buf = this._buf.slice(idx + 1);
      if (!rawLine) continue;
      const parsed = protocol.parseLine(rawLine);
      if (parsed) this.emit('line', parsed, rawLine);
    }
  }

  _write(line) {
    if (!this.isOpen) throw new Error('serial port not open');
    this.port.write(line);
  }

  move({ node, x, y, relay }) {
    const has = (v) => typeof v === 'number' && Number.isFinite(v);
    // A relay-only move (a Node used just as a light, or a relay track
    // whose x/y tracks are muted/empty): the Master firmware wants at least
    // one axis on every move and drops one with none ("expected node+x/y").
    // Its serial protocol says to switch a light without moving anything by
    // re-sending the Node's current angle with the new relay value — so add
    // the angle this server last commanded, else the Node's reported one.
    if (typeof relay === 'boolean' && !has(x) && !has(y)) {
      const last = this._lastTargets.get(node);
      const pos = (last && (has(last.x) || has(last.y))) ? last : this.positionOf(node);
      if (pos) {
        if (has(pos.x)) x = pos.x;
        if (has(pos.y)) y = pos.y;
      }
    }
    const line = protocol.encodeMove({ node, x, y, relay });
    this._write(line);
    const prev = this._lastTargets.get(node) || {};
    this._lastTargets.set(node, {
      x: has(x) ? x : prev.x,
      y: has(y) ? y : prev.y,
      relay: typeof relay === 'boolean' ? relay : prev.relay,
    });
    return line;
  }

  list() {
    const line = protocol.encodeList();
    this._write(line);
    return line;
  }

  remoteRecordStart(node) {
    const line = protocol.encodeRemoteRecordStart(node);
    this._write(line);
    return line;
  }

  remoteRecordStop(node, name) {
    const line = protocol.encodeRemoteRecordStop(node, name);
    this._write(line);
    return line;
  }

  remotePlay(node, name, playId) {
    const line = protocol.encodeRemotePlay(node, name, playId);
    this._write(line);
    return line;
  }

  remoteStop(node) {
    const line = protocol.encodeRemoteStop(node);
    this._write(line);
    return line;
  }
}

module.exports = { SerialLink, BAUD_RATE };
