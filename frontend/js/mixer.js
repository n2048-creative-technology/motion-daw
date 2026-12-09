// Bottom mixer panel: one vertical fader per motion track with
// showAsFader=true, label with track name/color. Updates live during
// playback (curve value) or recording (live MIDI CC value).
//
// ---------------------------------------------------------------------
// TOUCH/MOUSE FADER DRAG AS VIRTUAL MIDI CONTROLLER INPUT
// ---------------------------------------------------------------------
// Each fader strip's `.fader-track` is draggable by touch AND mouse.
// Dragging it does NOT just move a local UI value — it sends a
// `midi_cc` WebSocket message, EXACTLY the same shape and through the
// exact same path a real Web MIDI CC event takes (see midi.js's
// WebMidi.onCc -> app.js's enableWebMidi() -> Ws.send({type:'midi_cc',...})).
// The server's handleIncomingMidiCc() (server/index.js) has zero
// awareness of WHERE a midi_cc message originated — it just matches
// device+channel+controller against whatever track.midiBinding is
// currently set, so a dragged virtual fader is indistinguishable, from
// the server's point of view, from a real bound hardware controller
// moving. This means recording capture, live-hardware-drive via the
// 20Hz serial ticker, and MIDI-learn's lastKnownMidiValue tracking all
// treat a touch/mouse fader drag identically to real hardware — this
// is deliberate and is the entire point of this design (see README
// "Virtual MIDI fader architecture" for the full writeup).
//
// BOUND vs UNBOUND TRACKS — the decision:
// A track that already has a real `track.midiBinding` (learned from an
// actual hardware controller) drives that EXACT device/channel/controller
// when its mixer fader is dragged — so it behaves as if that real
// control moved.
// A track with NO binding yet is auto-assigned a SYNTHETIC/VIRTUAL
// binding the first time its fader is dragged:
//   { device: 'virtual-fader', channel: 0, controller: <track index> }
// This is option (b) from the task brief, chosen over blocking
// unbound-track dragging, because Mauricio's stated use case is an
// iPad session with NO physical MIDI controller at all — requiring a
// Learn-mode pass (which itself requires a real controller to move)
// before any fader works would make the touch-only workflow
// non-functional on day one. The synthetic binding is persisted via
// the SAME 'motion-point-update'-style PATCH path 'midi-learn' uses
// (see bindVirtualFader() below -> onChange('motion', ...)), so it
// survives reload and is visible in the track head's binding-text
// line exactly like a real learned binding.
const Mixer = (() => {
  const VIRTUAL_DEVICE = 'virtual-fader';
  const panel = () => document.getElementById('mixerPanel');

  // Wired by app.js at init: { getProject, onChange, sendMidiCc }
  //   getProject()      -> current project doc (same one Timeline/app.js hold)
  //   onChange(kind, trackId, data) -> same persistence path timeline.js uses
  //   sendMidiCc(msg)    -> Ws.send({type:'midi_cc', ...}) — the exact same
  //                         call enableWebMidi()'s WebMidi.onCc handler makes
  let hooks = { getProject: () => null, onChange: () => {}, sendMidiCc: () => {} };
  function init(h) { hooks = { ...hooks, ...h }; }

  // ---- Actively-dragged track id, for app.js's raf loop ----
  // Bug: "if I try to re-record an automation using the mouse on the
  // on-screen faders, the previous automation takes over the control
  // of the fader and doesn't let me use them." Root cause: app.js's
  // startRaf() tick() calls Mixer.setValue() every animation frame for
  // every track NOT in transportState.recordingTracks, evaluating that
  // track's EXISTING curve at the current playhead — including a track
  // whose fader the user is actively dragging but hasn't (yet, or at
  // all — e.g. just scrubbing/previewing with Play running, not
  // necessarily having armed+pressed Record) added to
  // transportState.recordingTracks. The drag's own setValue() call
  // (see attachFaderDrag's moveTo() below) was winning for one frame,
  // then immediately getting stomped back to the curve-evaluated value
  // on the very next raf tick — confirmed by direct measurement before
  // this fix: dragging to a fader position near the top never moved
  // the visual fader away from its curve-driven value at all, not even
  // momentarily.
  //
  // Fix: track which track id (if any) is CURRENTLY being dragged, via
  // isDragging(trackId), and have app.js's raf loop skip its own
  // Mixer.setValue() call for that exact track while true — the SAME
  // suppression transportState.recordingTracks already provides for an
  // actually-armed recording track, just keyed off drag state instead
  // so it also covers plain Play-time scrubbing/previewing, not only a
  // formally armed+recording pass.
  let draggingTrackId = null;
  function isDragging(trackId) { return draggingTrackId === trackId; }

  // ---- Relay tracks: an on/off switch instead of a fader ----
  // A track assigned to a Node's relay output (hardwareTarget.axis 'relay')
  // only ever holds 0 (off) or 1 (on). Its strip is a switch: a tap/click
  // flips it, sending CC 127 (on) or 0 (off) down the same midi_cc path a
  // drag uses, so recording and live hardware drive treat it the same way.
  function isRelay(track) {
    return !!(track && track.hardwareTarget && track.hardwareTarget.axis === 'relay');
  }
  // A 0-127 CC as this track's value: 0/1 for a relay (upper half = on).
  function ccToValue(track, cc) {
    if (isRelay(track)) return cc >= 64 ? 1 : 0;
    return track.min + (cc / 127) * (track.max - track.min);
  }

  function render(project) {
    const el = panel();
    el.innerHTML = '';
    if (!project) return;
    // ALL motion tracks are unconditionally shown on the mixer panel now
    // (the old per-track "Fader" showAsFader toggle was removed per
    // Mauricio's steer — every motion track is always on the fader
    // panel). showAsFader is left in the data model for backward
    // compatibility with existing saved project files but is no longer
    // read here.
    const tracks = project.motionTracks;
    tracks.forEach((track, index) => {
      const strip = document.createElement('div');
      strip.className = 'mixer-strip';
      strip.dataset.trackId = track.id;
      const bound = !!track.midiBinding;
      if (isRelay(track)) {
        strip.classList.add('relay');
        strip.innerHTML = `
        <div class="label" style="color:${track.color}">${escapeHtml(track.name)}</div>
        <button type="button" class="relay-switch" style="--relay-color:${track.color}" title="Relay: tap to switch on/off" aria-pressed="false">OFF</button>
        <div class="value-label">–</div>
      `;
        attachRelaySwitch(strip.querySelector('.relay-switch'), track, index);
        el.appendChild(strip);
        const lastShown = shown.get(track.id);
        if (lastShown) setValue(track.id, lastShown.value, track.min, track.max);
        return;
      }
      strip.innerHTML = `
        <div class="label" style="color:${track.color}">${escapeHtml(track.name)}</div>
        <div class="fader-track${bound ? '' : ' unbound'}" title="${bound ? 'Drag to drive ' + escapeHtml(track.midiBinding.device) + ' ch' + track.midiBinding.channel + ' CC' + track.midiBinding.controller : 'Drag to auto-bind a virtual MIDI fader for this track'}">
          <div class="fader-fill" style="background:${track.color};height:0%"></div>
        </div>
        <div class="value-label">–</div>
      `;
      const track_ = strip.querySelector('.fader-track');
      attachFaderDrag(track_, track, index);
      el.appendChild(strip);
      const last = shown.get(track.id);
      if (last) setValue(track.id, last.value, track.min, track.max);
    });
  }

  // Same binding rule as a fader drag: a track with no MIDI binding gets
  // the synthetic virtual one on first use (see the header comment).
  function ensureBindingFor(track, index) {
    const project = hooks.getProject();
    const liveTrack = (project && project.motionTracks.find((t) => t.id === track.id)) || track;
    if (liveTrack.midiBinding) return { liveTrack, binding: liveTrack.midiBinding };
    const binding = { device: VIRTUAL_DEVICE, channel: 0, controller: index };
    liveTrack.midiBinding = binding;
    hooks.onChange('motion', liveTrack.id, { midiBinding: binding });
    return { liveTrack, binding };
  }

  function attachRelaySwitch(btn, track, index) {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      const { liveTrack, binding } = ensureBindingFor(track, index);
      const last = shown.get(liveTrack.id);
      const next = last && last.value === 1 ? 0 : 1;
      setValue(liveTrack.id, next, 0, 1);
      hooks.sendMidiCc({ device: binding.device, channel: binding.channel, controller: binding.controller, value: next ? 127 : 0 });
    });
  }

  // ---- drag -> virtual MIDI CC pipeline ----
  function attachFaderDrag(trackEl, track, index) {
    let dragging = false;

    function fractionFromClientY(clientY) {
      const rect = trackEl.getBoundingClientRect();
      const y = Math.max(0, Math.min(rect.height, clientY - rect.top));
      return 1 - y / rect.height; // 0 at bottom, 1 at top — matches valueToY/yToValue's convention in timeline.js
    }

    function ensureBinding() {
      const project = hooks.getProject();
      const liveTrack = (project && project.motionTracks.find((t) => t.id === track.id)) || track;
      if (liveTrack.midiBinding) return liveTrack.midiBinding;
      // Auto-assign a synthetic virtual binding on first drag of an
      // unbound track — see header comment for why (b) was chosen over
      // blocking). controller = this track's position among motion
      // tracks at bind time, 0-7 (max 8 motion tracks per project), a
      // stable per-track-slot scheme since there's no real hardware CC
      // number to reuse.
      const binding = { device: VIRTUAL_DEVICE, channel: 0, controller: index };
      liveTrack.midiBinding = binding;
      hooks.onChange('motion', liveTrack.id, { midiBinding: binding });
      // Reflect the now-bound state into this strip's visuals/tooltip
      // immediately, without a full Mixer.render() round-trip.
      trackEl.classList.remove('unbound');
      trackEl.title = `Drag to drive ${binding.device} ch${binding.channel} CC${binding.controller}`;
      return binding;
    }

    function moveTo(clientY) {
      const project = hooks.getProject();
      const liveTrack = (project && project.motionTracks.find((t) => t.id === track.id)) || track;
      const binding = ensureBinding();
      const frac = Math.max(0, Math.min(1, fractionFromClientY(clientY)));
      const value = liveTrack.min + frac * (liveTrack.max - liveTrack.min);
      const midiValue = Math.round(frac * 127);
      // Immediate local visual feedback (don't wait for the server's
      // midi_cc echo round-trip) — smooth continuous tracking of the
      // finger/mouse, same math as Mixer.setValue().
      setValue(liveTrack.id, value, liveTrack.min, liveTrack.max);
      // THE key seam: send the exact same message shape/path a real
      // Web MIDI CC event would (see app.js enableWebMidi()'s
      // WebMidi.onCc handler) — handleIncomingMidiCc on the server
      // treats this identically to real hardware, whether a recording
      // pass is active (captures it) or not (drives live hardware only).
      hooks.sendMidiCc({ device: binding.device, channel: binding.channel, controller: binding.controller, value: midiValue });
    }

    function onDown(clientY) {
      dragging = true;
      draggingTrackId = track.id; // see its own header comment above
      moveTo(clientY);
    }
    function onMove(clientY) {
      if (!dragging) return;
      moveTo(clientY);
    }
    function onUp() {
      dragging = false;
      if (draggingTrackId === track.id) draggingTrackId = null;
    }

    // Mouse path
    trackEl.addEventListener('mousedown', (e) => {
      e.preventDefault();
      onDown(e.clientY);
      const mm = (ev) => onMove(ev.clientY);
      const mu = () => { onUp(); window.removeEventListener('mousemove', mm); window.removeEventListener('mouseup', mu); };
      window.addEventListener('mousemove', mm);
      window.addEventListener('mouseup', mu);
    });

    // Touch path — touchstart/touchmove/touchend, independent of the
    // mouse listeners above (iOS Safari does not synthesize mouse
    // events for touch on a plain div the way it sometimes does for
    // buttons/links, so both paths are wired explicitly rather than
    // relying on one covering the other). preventDefault on touchstart/
    // touchmove stops the page from also scrolling underneath the drag
    // (belt-and-suspenders alongside the CSS touch-action:none on
    // .fader-track — see style.css).
    trackEl.addEventListener('touchstart', (e) => {
      e.preventDefault();
      onDown(e.touches[0].clientY);
    }, { passive: false });
    trackEl.addEventListener('touchmove', (e) => {
      e.preventDefault();
      onMove(e.touches[0].clientY);
    }, { passive: false });
    trackEl.addEventListener('touchend', (e) => {
      e.preventDefault();
      onUp();
    }, { passive: false });
    trackEl.addEventListener('touchcancel', () => onUp());
  }

  // Last value shown per track, re-applied by render() so a re-render (e.g. a
  // project change arriving from another GUI) doesn't blank the faders.
  const shown = new Map(); // trackId -> { value, min, max }
  function setValue(trackId, value, min, max) {
    shown.set(trackId, { value, min, max });
    const strip = panel().querySelector(`.mixer-strip[data-track-id="${trackId}"]`);
    if (!strip) return;
    if (strip.classList.contains('relay')) {
      const on = value >= (min + max) / 2;
      shown.set(trackId, { value: on ? 1 : 0, min: 0, max: 1 });
      const btn = strip.querySelector('.relay-switch');
      btn.classList.toggle('on', on);
      btn.setAttribute('aria-pressed', String(on));
      btn.textContent = on ? 'ON' : 'OFF';
      strip.querySelector('.value-label').textContent = on ? '1' : '0';
      return;
    }
    const frac = Math.max(0, Math.min(1, (value - min) / ((max - min) || 1)));
    strip.querySelector('.fader-fill').style.height = (frac * 100) + '%';
    strip.querySelector('.value-label').textContent = value.toFixed(1);
  }

  // Cheap live label update for a single strip (e.g. on track rename),
  // without touching its current fader position/value — avoids a full
  // Mixer.render(project) round-trip just to refresh text.
  function updateLabel(trackId, name, color) {
    const strip = panel().querySelector(`.mixer-strip[data-track-id="${trackId}"]`);
    if (!strip) return;
    const label = strip.querySelector('.label');
    if (label) {
      label.textContent = name;
      if (color) label.style.color = color;
    }
    // Keep the fader fill's color in sync too — previously only the
    // label text color was updated here, leaving the fader itself
    // showing the track's OLD color until a full Mixer.render(project)
    // happened to run for some other reason (e.g. toggling a track's
    // Fader checkbox back when that existed). Bug: a plain color change
    // visibly updated the title but not the fader.
    if (color) {
      const fill = strip.querySelector('.fader-fill');
      if (fill) fill.style.background = color;
    }
  }

  function setVisible(visible) {
    panel().classList.toggle('hidden', !visible);
  }

  function escapeHtml(s) {
    return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;');
  }

  return { init, render, setValue, setVisible, updateLabel, isDragging, isRelay, ccToValue };
})();
