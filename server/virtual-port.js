'use strict';
/**
 * Where tools/virtual-esp32.js puts its virtual serial port (a socat PTY
 * symlink). Shared with SerialLink.listPorts() so the GUI lists it next to
 * real USB devices whenever the virtual ESP32 is running. PTYs never show up
 * in serialport's own (udev-based) listing, hence this fixed path.
 */
const os = require('os');
const path = require('path');

const VIRTUAL_PORT_PATH = path.join(process.env.XDG_RUNTIME_DIR || os.tmpdir(), 'servo-web-daw', 'virtual-esp32');

module.exports = { VIRTUAL_PORT_PATH };
