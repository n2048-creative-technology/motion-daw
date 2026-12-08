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
    this._lastTargets = new Map(); // targetKey -> {x,y,relay} last commanded, for resend/diagnostics (UI only; Master itself handles true resend)
  }

  get isOpen() {
    return !!(this.port && this.port.isOpen);
  }

  /** List serial ports that look like USB-CDC devices (ESP32 boards show up this way). */
  static async listPorts() {
    const { SerialPort } = require('serialport');
    const ports = await SerialPort.list();
    const list = ports.map((p) => ({
      path: p.path,
      manufacturer: p.manufacturer || null,
      vendorId: p.vendorId || null,
      productId: p.productId || null,
      serialNumber: p.serialNumber || null,
    }));
    // tools/virtual-esp32.js (a fake Master + monitor on a PTY) — listed
    // only while it's running; PTYs never appear in SerialPort.list().
    if (fs.existsSync(VIRTUAL_PORT_PATH)) {
      list.unshift({ path: VIRTUAL_PORT_PATH, manufacturer: 'Virtual ESP32 — tools/virtual-esp32.js', vendorId: null, productId: null, serialNumber: null });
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
    await new Promise((resolve, reject) => {
      this.port.once('open', resolve);
      this.port.once('error', reject);
    });
    this.emit('open', path);
  }

  async disconnect() {
    if (this.port && this.port.isOpen) {
      await new Promise((resolve) => this.port.close(() => resolve()));
    }
    this.port = null;
    this.path = null;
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
    const line = protocol.encodeMove({ node, x, y, relay });
    this._write(line);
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
