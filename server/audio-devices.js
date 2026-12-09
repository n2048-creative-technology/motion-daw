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

const { execFile, execFileSync } = require('child_process');
const fs = require('fs');

// ---------------------------------------------------------------------------
// SOUND-SERVER COEXISTENCE
// ---------------------------------------------------------------------------
// Opening `hw:C,D` takes the device EXCLUSIVELY. On a machine that also runs
// a desktop sound server (PipeWire/WirePlumber, PulseAudio, JACK) that card
// belongs to the sound server: if it tries to (re)open its sink while we hold
// the device it gets "Device or resource busy", and WirePlumber then DESTROYS
// that sink node and never recreates it (until WirePlumber restarts). Every
// desktop app, including this DAW's own browser tab, then plays into whatever
// sink is left (e.g. a virtual "Network Displays" sink) and is silent.
// Reproduced directly: ffmpeg -f alsa hw:0,0 held for a few seconds while
// pw-play started => "Built-in Audio Analog Stereo" sink permanently gone.
//
// So: hw devices on a card a sound server manages are listed but marked
// `managedBy` and never opened (not even by the channel probe below, which
// is itself an exclusive open), and a shared "via sound server" device
// (ALSA's `pipewire`/`pulse` plugin) is offered instead. A headless Pi with
// no sound server sees exactly the old behavior.
const SOUND_SERVER_COMMS = new Set(['pipewire', 'wireplumber', 'pulseaudio', 'jackd', 'jackdbus']);

/** Returns Map<cardNumber, serverName> of ALSA cards a sound server holds
 * open (detected via its /dev/snd/controlC<N> or pcmC<N>* fds). Only
 * processes of our own user are readable, which is the normal setup (the
 * sound server runs in the same user session as this server). */
function soundServerCards() {
  const cards = new Map();
  let unreadable = null; // a sound server whose open files we may not see
  let pids;
  try { pids = fs.readdirSync('/proc').filter((n) => /^\d+$/.test(n)); } catch (e) { return cards; }
  for (const pid of pids) {
    let comm;
    try { comm = fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim(); } catch (e) { continue; }
    if (!SOUND_SERVER_COMMS.has(comm)) continue;
    let fds;
    try { fds = fs.readdirSync(`/proc/${pid}/fd`); } catch (e) { unreadable = unreadable || comm; continue; }
    for (const fd of fds) {
      let target;
      try { target = fs.readlinkSync(`/proc/${pid}/fd/${fd}`); } catch (e) { if (e.code === 'EACCES' || e.code === 'EPERM') unreadable = unreadable || comm; continue; }
      const m = target.match(/^\/dev\/snd\/(?:controlC|pcmC)(\d+)/);
      if (m && !cards.has(Number(m[1]))) cards.set(Number(m[1]), comm === 'wireplumber' ? 'pipewire' : comm);
    }
  }
  // /proc/<pid>/fd is only readable by a process with the same user AND
  // group ids: a server started from `newgrp uucp` (serial access) can't see
  // into PipeWire's. Ask the sound server for its cards instead.
  if (unreadable) {
    const name = unreadable === 'wireplumber' || unreadable === 'pipewire-pulse' ? 'pipewire' : unreadable;
    try {
      const out = execFileSync('pactl', ['list', 'cards'], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] });
      for (const m of out.matchAll(/^\s*(?:api\.)?alsa\.card = "(\d+)"/gm)) {
        if (!cards.has(Number(m[1]))) cards.set(Number(m[1]), name);
      }
    } catch (e) { /* no pactl, or not reachable: keep what /proc showed */ }
  }
  return cards;
}

/** If `deviceId` is an `hw:C,D` / `plughw:C,D` device on a card a sound
 * server manages, returns that server's name, else null. Checked again
 * right before playback starts, since a sound server may have started
 * (e.g. a desktop login after boot) since the device was selected. */
function managedBySoundServer(deviceId) {
  const m = /^(?:plug)?hw:(\d+)/.exec(String(deviceId));
  if (!m) return null;
  return soundServerCards().get(Number(m[1])) || null;
}

/** Channel count of the sound server's default sink (`pactl list sinks
 * short` reports e.g. "s32le 2ch 48000Hz"). Works for PipeWire (via
 * pipewire-pulse) and PulseAudio. null if pactl is unavailable. */
async function defaultSinkChannels() {
  const def = await execFileP('pactl', ['get-default-sink']);
  if (def.err) return null;
  const name = def.stdout.trim();
  const list = await execFileP('pactl', ['list', 'sinks', 'short']);
  if (list.err) return null;
  for (const line of list.stdout.split('\n')) {
    const cols = line.split('\t');
    if (cols[1] === name) {
      const m = line.match(/\s(\d+)ch\s/);
      return m ? Number(m[1]) : null;
    }
  }
  return null;
}

/** Every output (sink) of the running sound server, so a specific one
 * (built-in speakers, HDMI, a USB interface, ...) can be chosen instead of
 * only "the default". Played through the sound server, so it never takes
 * the card away from the desktop. Id: `pulse-sink:<sink name>` (works for
 * PipeWire via pipewire-pulse, and PulseAudio). [] if pactl is unavailable. */
async function listSoundServerSinks() {
  const r = await execFileP('pactl', ['-f', 'json', 'list', 'sinks']);
  if (r.err) return [];
  let sinks;
  try { sinks = JSON.parse(r.stdout); } catch (e) { return []; }
  const def = await execFileP('pactl', ['get-default-sink']);
  const defName = def.err ? null : def.stdout.trim();
  return sinks.map((sk) => {
    const m = /(\d+)ch/.exec(sk.sample_specification || '');
    return {
      id: `pulse-sink:${sk.name}`,
      cardName: 'System sound server',
      deviceName: `${sk.description || sk.name}${sk.name === defName ? ' (default)' : ''}`,
      channels: m ? Number(m[1]) : null,
      channelMap: sk.channel_map || null,
      managedBy: null,
    };
  });
}

/** The sound server's sink for ALSA device hw:C,D (matched on the sink's
 * alsa.card / alsa.device properties), or null. Lets a project set to a
 * raw card keep playing on that same card after the desktop's sound server
 * has taken it over. */
function soundServerSinkForHw(deviceId) {
  const m = /^(?:plug)?hw:(\d+)(?:,(\d+))?/.exec(String(deviceId));
  if (!m) return null;
  try {
    const sinks = JSON.parse(execFileSync('pactl', ['-f', 'json', 'list', 'sinks'], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }));
    const sk = sinks.find((x) => x.properties && x.properties['alsa.card'] === m[1] && (m[2] === undefined || x.properties['alsa.device'] === m[2]));
    return sk ? sk.name : null;
  } catch (e) { return null; }
}

/** Sink name of a `pulse-sink:` device id, else null. */
function soundServerSinkName(deviceId) {
  const m = /^pulse-sink:(.+)$/.exec(String(deviceId));
  return m ? m[1] : null;
}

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
const lastKnownChannels = new Map(); // hw id -> channels, from the last successful probe

async function listOutputDevices() {
  const { err, stdout } = await execFileP('aplay', ['-l']);
  if (err) return []; // alsa-utils not installed, or no playback hardware at all
  const parsed = parseAplayList(stdout);
  const managed = soundServerCards();
  const devices = await Promise.all(parsed.map(async (d) => {
    const managedBy = managed.get(d.card) || null;
    // Never probe a sound-server-owned device: the probe is an exclusive
    // open and can knock out the server's sink (see SOUND-SERVER COEXISTENCE).
    const id = `hw:${d.card},${d.device}`;
    let channels = managedBy ? null : await probeMaxChannels(d.card, d.device);
    // The probe opens the device, which fails while it's playing — most
    // often by our own service or transport audio. Keep the last count we
    // read for it rather than showing the card as unknown.
    let busy = false;
    if (channels !== null) lastKnownChannels.set(id, channels);
    else if (!managedBy && lastKnownChannels.has(id)) { channels = lastKnownChannels.get(id); busy = true; }
    return {
      id,
      cardName: d.cardName,
      deviceName: d.deviceName,
      channels, // max channel count this device accepts, or null if unknown
      busy, // true when in use right now and `channels` is the last count read
      managedBy, // e.g. 'pipewire' when a sound server owns this card: not selectable
    };
  }));
  // Shared route through the running sound server, if any. Its channel
  // count is the default sink's (a stereo desktop sink means channels 1-2).
  if (managed.size > 0) {
    const plugins = await execFileP('aplay', ['-L']);
    const names = plugins.stdout.split('\n').filter((l) => /^\S/.test(l));
    const pcm = names.includes('pipewire') ? 'pipewire' : names.includes('pulse') ? 'pulse' : null;
    const sinks = await listSoundServerSinks();
    devices.unshift(...sinks);
    if (pcm) {
      devices.unshift({
        id: pcm,
        cardName: 'System sound server',
        deviceName: `${pcm === 'pipewire' ? 'PipeWire' : 'PulseAudio'} default output (follows the desktop's choice)`,
        channels: await defaultSinkChannels(),
        managedBy: null,
      });
    }
  }
  return devices;
}

module.exports = { listOutputDevices, parseAplayList, managedBySoundServer, soundServerCards, listSoundServerSinks, soundServerSinkName, soundServerSinkForHw };
