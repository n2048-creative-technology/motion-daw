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
  const listeners = { cc: [], message: [], devicechange: [] };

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
    // BUG ("midi faders are failing to record movements, even after
    // learned. they worked once"): this used to gate on
    // `!openInputs.has(input.name)` -- attach once per device NAME, ever,
    // then skip re-attaching on every subsequent call. But
    // access.onstatechange (below) calls attachAll() again on EVERY
    // MIDI hotplug/reconnect event -- and the browser does not always
    // hand back the SAME MIDIInput object for a device that reconnects
    // (cable wiggle, a powered USB hub cycling the port, the controller
    // itself sleeping/waking, or simply the OS re-enumerating it) -- it
    // can issue a brand-new MIDIInput instance with the same `.name`.
    // The stale guard then permanently skipped re-attaching
    // onmidimessage to that NEW, actually-live object: the OLD object
    // sitting in `openInputs` is disconnected and will never fire again,
    // while the new one -- the one every real fader movement now goes
    // through -- never got a handler at all. A MIDI-learn binding
    // captured before the first such reconnect stays saved correctly
    // (it only needed ONE message to get through), which is exactly why
    // this looked like "it works once" rather than "it never works".
    //
    // Fixed by making this fully idempotent instead: unconditionally
    // (re-)assign onmidimessage on every call, for every currently
    // reported input, and always refresh openInputs' reference to
    // whichever object is CURRENTLY live. Reassigning a handler that's
    // already correct is a no-op in practice (cheap, and attachAll()
    // only runs on an actual Web MIDI request or a genuine
    // connect/disconnect state change -- never on a hot path), so there
    // is no meaningful cost to doing this every time instead of once.
    for (const input of access.inputs.values()) {
      input.onmidimessage = (ev) => handleMessage(input.name, ev.data);
      openInputs.set(input.name, input);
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
      listeners.message.forEach((fn) => fn({ device: deviceName, channel, kind: 'cc', number: controller, value }));
    } else if (type === 0x90 || type === 0x80) {
      // Note on/off: many controllers' buttons and pads send notes, not
      // CCs. Only MIDI Map (midi-map.js) uses these; a note-off, or a
      // note-on with velocity 0, arrives as value 0.
      const value = type === 0x90 ? data[2] : 0;
      listeners.message.forEach((fn) => fn({ device: deviceName, channel, kind: 'note', number: data[1], value }));
    }
  }

  function listInputNames() {
    return [...openInputs.keys()];
  }

  function onCc(fn) { listeners.cc.push(fn); }
  // Every CC and note as {device, channel, kind: 'cc'|'note', number, value}.
  function onMessage(fn) { listeners.message.push(fn); }
  function onDeviceChange(fn) { listeners.devicechange.push(fn); }
  function fireDeviceChange() { listeners.devicechange.forEach((fn) => fn(listInputNames())); }

  function isSupported() { return !!navigator.requestMIDIAccess; }
  function isSecureContext() { return window.isSecureContext; }

  function isEnabled() { return !!access; }

  return { request, listInputNames, onCc, onMessage, onDeviceChange, isSupported, isSecureContext, isEnabled };
})();
