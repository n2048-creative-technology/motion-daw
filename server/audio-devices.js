'use strict';
/**
 * Server-side audio OUTPUT hardware enumeration + multichannel mixdown,
 * for the headless installation-runtime playback service (and the REST
 * endpoint the authoring GUI uses to populate its own channel-mapping
 * UI). Mirrors server/serial-link.js's SerialLink.listPorts() pattern:
 * a static enumerator with zero persistent state, shelling out to the
 * OS rather than a native Node audio binding (no `speaker`/`naudiodon`
 * native-addon dependency — those need a compiled binary per platform/
 * Node version, which is exactly the kind of fragile cross-platform
 * dependency this project has avoided elsewhere, e.g. the MIDI
 * architecture decision in README "MIDI input architecture"). `aplay`/
 * `ffmpeg` are both already relied on by this environment and are
 * standard on a Raspberry Pi OS install (alsa-utils + ffmpeg).
 *
 * SCOPE: this module only talks to ALSA hardware PCM devices (`hw:C,D`)
 * — not PulseAudio/PipeWire named sinks — because the headless
 * installation-runtime target is a Raspberry Pi where the DAW's own
 * Node process should own the audio device directly for a live
 * multichannel installation (minimal, deterministic latency; no desktop
 * sound server in the loop). A dev machine that also runs PipeWire/
 * PulseAudio will still see its real hardware cards+devices here (ALSA
 * underlies both), just not PipeWire's own virtual/software sinks.
 */

const { execFile } = require('child_process');

function execFileP(cmd, args, opts) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 4000, ...opts }, (err, stdout, stderr) => {
      resolve({ err, stdout: stdout || '', stderr: stderr || '' });
    });
  });
}

/** Parses `aplay -l` output into [{ card, device, name }, ...]. */
function parseAplayList(stdout) {
  const devices = [];
  const re = /^card (\d+): [^[]*\[([^\]]*)\], device (\d+): ([^\[]*)\[([^\]]*)\]/gm;
  let m;
  while ((m = re.exec(stdout))) {
    devices.push({
      card: Number(m[1]),
      cardName: m[2].trim(),
      device: Number(m[3]),
      deviceName: m[5].trim(),
    });
  }
  return devices;
}

/** Probes a device's max channel count via `aplay --dump-hw-params`.
 * This always "fails" (aplay errors out because /dev/zero isn't a real
 * audio stream) — the hw params block printed to stderr BEFORE that
 * error is all we actually want. Returns null if parsing fails for any
 * reason (device busy, permissions, etc.) rather than throwing, so one
 * bad device can't break enumeration of the rest. */
async function probeMaxChannels(card, device) {
  const { stdout, stderr } = await execFileP('aplay', [
    '-D', `hw:${card},${device}`, '--dump-hw-params', '/dev/zero',
  ]);
  const combined = stdout + stderr;
  // Two shapes seen in practice: a fixed "CHANNELS: 4" or a range
  // "CHANNELS: [2 8]" — take the max either way.
  const rangeMatch = combined.match(/CHANNELS:\s*\[(\d+)\s+(\d+)\]/);
  if (rangeMatch) return Number(rangeMatch[2]);
  const fixedMatch = combined.match(/CHANNELS:\s*(\d+)/);
  if (fixedMatch) return Number(fixedMatch[1]);
  return null;
}

/** Lists real ALSA playback hardware devices, each with its probed max
 * channel count (null if probing failed/timed out for that device —
 * the device is still listed, just with channels:null so the UI can
 * show "channel count unknown" rather than silently dropping it). */
async function listOutputDevices() {
  const { err, stdout } = await execFileP('aplay', ['-l']);
  if (err) return []; // alsa-utils not installed, or no playback hardware at all
  const parsed = parseAplayList(stdout);
  const devices = await Promise.all(parsed.map(async (d) => {
    const channels = await probeMaxChannels(d.card, d.device);
    return {
      id: `hw:${d.card},${d.device}`,
      cardName: d.cardName,
      deviceName: d.deviceName,
      channels, // max channel count this device accepts, or null if unknown
    };
  }));
  return devices;
}

module.exports = { listOutputDevices, parseAplayList };
