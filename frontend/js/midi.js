// Browser-side MIDI input via the Web MIDI API (navigator.requestMIDIAccess).
// This is the ONLY place MIDI hardware is touched — runs in whichever
// browser has the controller plugged in (e.g. Mauricio's remote machine
// over Tailscale), NOT on the Node backend. Decoded CC messages are
// forwarded to the backend over the existing WebSocket ('midi_cc' message)
// for learn-mode binding, live meters, and recording capture.
//
// Reference CC maps (for sanity-checking a Learn-mode binding result —
// NOT hardcoded/relied upon anywhere in the actual learn/record logic,
// which binds on whatever {channel, controller} combination arrives):
//
//   Korg nanoKONTROL2, default "CC" scene, channel 1:
//     Faders 1-8: CC 0-7      Knobs 1-8: CC 16-23
//     Solo 1-8:   CC 32-39    Mute 1-8:  CC 48-55
//     Record 1-8: CC 64-71    (transport/marker buttons vary by scene)
//
//   AKAI MIDI Mix, factory default, channel 1:
//     8 channel faders + 1 master fader, 24 knobs (3 per channel column).
//     Exact factory CC numbers vary slightly by firmware revision/editor
//     preset in circulation online — rather than risk documenting a wrong
//     number here, use Learn mode directly: click Learn, move the MidiMix
//     fader/knob you intend to bind, and the UI will show you exactly which
//     CC/channel it sent. (This IS the generic, controller-agnostic path
//     the app always uses — see server/index.js handleIncomingMidiCc.)
const WebMidi = (() => {
  let access = null;
  const openInputs = new Map(); // name -> MIDIInput
  const listeners = { cc: [], devicechange: [] };

  async function request() {
    if (!navigator.requestMIDIAccess) {
      throw new Error('Web MIDI API not available in this browser (try Chrome/Edge)');
    }
    access = await navigator.requestMIDIAccess({ sysex: false });
    attachAll();
    access.onstatechange = () => { attachAll(); fireDeviceChange(); };
    fireDeviceChange();
    return listInputNames();
  }

  function attachAll() {
    if (!access) return;
    for (const input of access.inputs.values()) {
      if (!openInputs.has(input.name)) {
        input.onmidimessage = (ev) => handleMessage(input.name, ev.data);
        openInputs.set(input.name, input);
      }
    }
  }

  function handleMessage(deviceName, data) {
    const status = data[0];
    const type = status & 0xf0;
    const channel = status & 0x0f;
    // Control Change = 0xB0
    if (type === 0xb0) {
      const controller = data[1];
      const value = data[2];
      const msg = { device: deviceName, channel, controller, value, t: performance.now() };
      listeners.cc.forEach((fn) => fn(msg));
    }
  }

  function listInputNames() {
    return [...openInputs.keys()];
  }

  function onCc(fn) { listeners.cc.push(fn); }
  function onDeviceChange(fn) { listeners.devicechange.push(fn); }
  function fireDeviceChange() { listeners.devicechange.forEach((fn) => fn(listInputNames())); }

  function isSupported() { return !!navigator.requestMIDIAccess; }
  function isSecureContext() { return window.isSecureContext; }

  return { request, listInputNames, onCc, onDeviceChange, isSupported, isSecureContext };
})();
