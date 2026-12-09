// MIDI Map: learn a MIDI control for the GUI's main controls.
//
// Targets: the transport buttons, jog (a knob/wheel, or back/forward
// buttons), and per motion track its fader, Enabled and Rec switches.
//
// Using it: the "🎛 MIDI Map" button turns map mode on. Mappable
// controls get an outline and a badge naming their MIDI control; a panel
// lists every target, including those without an on-screen control (jog)
// or hidden by a collapsed track head. Click a control (or its row in the
// panel), then move or press the knob/fader/button on the controller.
// Delete/Backspace clears the selected one; Esc or the button leaves.
//
// Where mappings live:
//   - faders: the motion track's own midiBinding (in the project), the
//     binding recording already uses, so the server keeps handling them;
//   - everything else: <projects>/controller-map.json on the server, so a
//     controller set up once works in every project.
//
// Mappings act in the browser the controller is plugged into (Web MIDI is
// per browser) and call the same functions as the on-screen controls, so
// every other open GUI follows through the usual server sync.
const MidiMap = (() => {
  const JOG_TICK = 0.1;      // seconds per knob/encoder step
  const JOG_BUTTON = 0.5;    // seconds per jog-button press (same as the arrow keys)
  const JOG_FLUSH_MS = 40;   // knob steps are applied at most this often

  // Wired by app.js: getProject, actions{playStop, play, pause, stop,
  // record, start, end, jog(sec)}, setFaderBinding(trackId, binding|null),
  // setTrackFlag(trackId, 'armed'|'muted', bool), enableMidi()
  let hooks = {};
  let mappings = {};      // target id -> {device, channel, kind, number}
  let active = false;     // map mode on
  let selected = null;    // target id being learned
  const lastCc = new Map();   // msg key -> last CC value (button edge detection)
  const jogState = new Map(); // msg key -> {abs, last}
  let jogPending = 0, jogTimer = null;
  let saveTimer = null;

  const TRANSPORT = [
    ['transport.playStop', 'Play / Stop'],
    ['transport.play', 'Play'],
    ['transport.pause', 'Pause'],
    ['transport.stop', 'Stop'],
    ['transport.record', 'Record (arm)'],
    ['transport.start', 'Go to start'],
    ['transport.end', 'Go to end'],
  ];
  const JOG = [
    ['jog.wheel', 'Jog knob / wheel'],
    ['jog.back', 'Jog back'],
    ['jog.fwd', 'Jog forward'],
  ];
  const needsCc = (target) => target === 'jog.wheel' || target.startsWith('fader:');

  const key = (b) => b.device + '|' + b.channel + '|' + b.kind + '|' + b.number;
  function faderBinding(track) {
    const b = track && track.midiBinding;
    if (!b || b.device === 'virtual-fader') return null; // on-screen-only binding, not a controller
    return { device: b.device, channel: b.channel, kind: 'cc', number: b.controller };
  }
  function tracks() {
    const p = hooks.getProject && hooks.getProject();
    return (p && p.motionTracks) || [];
  }
  function bindingOf(target) {
    if (target.startsWith('fader:')) return faderBinding(tracks().find((t) => t.id === target.slice(6)));
    return mappings[target] || null;
  }
  function describe(b) {
    if (!b) return '';
    return (b.kind === 'cc' ? 'CC ' : 'Note ') + b.number + (b.channel ? ' ch' + (b.channel + 1) : '');
  }
  function targetLabel(target) {
    const fixed = TRANSPORT.concat(JOG).find(([id]) => id === target);
    if (fixed) return fixed[1];
    const m = target.match(/^(?:fader:(.+)|track:(.+)\.(enabled|rec))$/);
    if (!m) return target;
    const track = tracks().find((t) => t.id === (m[1] || m[2]));
    const name = track ? track.name : 'track';
    return m[1] ? name + ' fader' : name + ' ' + (m[3] === 'rec' ? 'Rec' : 'Enabled');
  }

  // ---- persistence ----
  async function load() {
    try { mappings = (await Api.getControllerMap()).mappings || {}; } catch (e) { mappings = {}; }
    refresh();
  }
  function setMap(map) { mappings = (map && map.mappings) || {}; refresh(); }
  function save() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      Api.putControllerMap({ mappings }).catch((e) => toast('Could not save the MIDI map: ' + e.message));
    }, 200);
  }

  // ---- learning ----
  function assign(target, b) {
    const k = key(b);
    const moved = [];
    // One MIDI control drives one target: take it off whatever had it.
    for (const [t, other] of Object.entries(mappings)) {
      if (t !== target && key(other) === k) { delete mappings[t]; moved.push(targetLabel(t)); }
    }
    for (const track of tracks()) {
      const fb = faderBinding(track);
      if (fb && key(fb) === k && target !== 'fader:' + track.id) {
        hooks.setFaderBinding(track.id, null);
        moved.push(track.name + ' fader');
      }
    }
    if (target.startsWith('fader:')) {
      hooks.setFaderBinding(target.slice(6), { device: b.device, channel: b.channel, controller: b.number });
    } else {
      mappings[target] = { device: b.device, channel: b.channel, kind: b.kind, number: b.number };
    }
    save();
    toast(targetLabel(target) + ' ← ' + describe(b) + (moved.length ? ' (moved from ' + moved.join(', ') + ')' : ''));
  }
  function clear(target) {
    if (!bindingOf(target)) return;
    if (target.startsWith('fader:')) hooks.setFaderBinding(target.slice(6), null);
    else { delete mappings[target]; save(); }
    toast(targetLabel(target) + ': MIDI cleared');
    refresh();
  }

  // ---- incoming MIDI ----
  function onMessage(m) {
    const k = key(m);
    let pressed;
    if (m.kind === 'note') pressed = m.value > 0;
    else {
      const prev = lastCc.get(k);
      pressed = m.value >= 64 && (prev === undefined || prev < 64);
      lastCc.set(k, m.value);
    }

    if (active) {
      if (!selected) return;
      if (needsCc(selected) && m.kind !== 'cc') {
        toast(targetLabel(selected) + ' needs a knob or fader (that was a note)');
        return;
      }
      // A button learns on its press, not on the release that follows.
      if (!needsCc(selected) && !pressed) return;
      assign(selected, m);
      selected = null;
      refresh();
      return;
    }

    // Faders are handled by the server (every CC is forwarded to it).
    let target = null;
    for (const [t, b] of Object.entries(mappings)) if (key(b) === k) { target = t; break; }
    if (!target) return;
    if (target === 'jog.wheel') { if (m.kind === 'cc') queueJog(jogSteps(k, m.value) * JOG_TICK); return; }
    if (!pressed) return;
    run(target);
  }

  // Knobs come in two kinds. An absolute knob sends its position (0-127);
  // an endless encoder sends steps: 1, 2… / 127, 126… (two's complement)
  // or 65, 66… / 63, 62… (offset 64). Detected from the values seen: any
  // value away from those step ranges means an absolute knob.
  function jogSteps(k, v) {
    const st = jogState.get(k) || { abs: false, last: null };
    if (v >= 16 && v <= 111 && !(v >= 57 && v <= 71)) st.abs = true;
    let d;
    if (st.abs) d = st.last === null ? 0 : v - st.last;
    else if (v >= 57 && v <= 71) d = v - 64;
    else d = v < 64 ? v : v - 128;
    st.last = v;
    jogState.set(k, st);
    return d;
  }
  function queueJog(sec) {
    jogPending += sec;
    if (jogTimer) return;
    jogTimer = setTimeout(() => {
      jogTimer = null;
      const s = jogPending;
      jogPending = 0;
      if (s) hooks.actions.jog(s);
    }, JOG_FLUSH_MS);
  }

  function run(target) {
    const a = hooks.actions;
    switch (target) {
      case 'transport.playStop': return a.playStop();
      case 'transport.play': return a.play();
      case 'transport.pause': return a.pause();
      case 'transport.stop': return a.stop();
      case 'transport.record': return a.record();
      case 'transport.start': return a.start();
      case 'transport.end': return a.end();
      case 'jog.back': return a.jog(-JOG_BUTTON);
      case 'jog.fwd': return a.jog(JOG_BUTTON);
    }
    const m = target.match(/^track:(.+)\.(enabled|rec)$/);
    if (!m) return;
    const track = tracks().find((t) => t.id === m[1]);
    if (!track) return; // a track of another project
    if (m[2] === 'rec') {
      hooks.setTrackFlag(track.id, 'armed', !track.armed);
      toast(track.name + ': Rec ' + (track.armed ? 'ON' : 'off'));
    } else {
      hooks.setTrackFlag(track.id, 'muted', !track.muted);
      toast(track.name + ': ' + (track.muted ? 'disabled' : 'Enabled'));
    }
  }

  // ---- on-screen targets ----
  // Static ones carry data-midi-target in index.html; track heads and mixer
  // strips are re-rendered often, so they're tagged here after each render.
  function decorate() {
    document.querySelectorAll('.track-row[data-track-id]').forEach((row) => {
      const id = row.dataset.trackId;
      const rec = row.querySelector('input[data-field="armed"]');
      const en = row.querySelector('input[data-field="enabled"]');
      if (rec && rec.closest('label')) rec.closest('label').dataset.midiTarget = 'track:' + id + '.rec';
      if (en && en.closest('label')) en.closest('label').dataset.midiTarget = 'track:' + id + '.enabled';
    });
    document.querySelectorAll('.mixer-strip[data-track-id]').forEach((strip) => {
      strip.dataset.midiTarget = 'fader:' + strip.dataset.trackId;
    });
    document.querySelectorAll('[data-midi-target]').forEach((elx) => {
      const b = bindingOf(elx.dataset.midiTarget);
      if (b) elx.dataset.midiBadge = describe(b); else delete elx.dataset.midiBadge;
      elx.classList.toggle('midi-target-selected', active && elx.dataset.midiTarget === selected);
    });
  }
  let decorateQueued = false;
  function queueDecorate() {
    if (decorateQueued) return;
    decorateQueued = true;
    requestAnimationFrame(() => { decorateQueued = false; refresh(); });
  }

  function panelEl() { return document.getElementById('midiMapPanel'); }
  function renderPanel() {
    const panel = panelEl();
    if (!panel) return;
    panel.hidden = !active;
    if (!active) return;
    const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const row = (target, label) => {
      const b = bindingOf(target);
      return '<div class="mm-row' + (target === selected ? ' selected' : '') + '" data-mm-target="' + esc(target) + '">' +
        '<span class="mm-label">' + esc(label) + '</span>' +
        '<span class="mm-binding" title="' + esc(b ? b.device : '') + '">' + (target === selected ? 'move a control…' : esc(b ? describe(b) : '—')) + '</span>' +
        (b ? '<button type="button" class="mm-clear" title="Clear">×</button>' : '<span class="mm-clear-spacer"></span>') + '</div>';
    };
    const midiOn = typeof WebMidi !== 'undefined' && WebMidi.isEnabled();
    let html = '<div class="mm-head"><b>🎛 MIDI Map</b><button type="button" class="mm-close" title="Done (Esc)">Done</button></div>' +
      '<div class="mm-hint">Click a control or a row, then move or press it on your MIDI controller. Delete clears the selected one.</div>' +
      (midiOn ? '' : '<div class="mm-warn">MIDI input is off in this browser. <button type="button" class="mm-enable">Enable MIDI</button></div>') +
      '<div class="mm-body"><div class="mm-group">Transport</div>' + TRANSPORT.map(([t, l]) => row(t, l)).join('') +
      '<div class="mm-group">Jog</div>' + JOG.map(([t, l]) => row(t, l)).join('');
    for (const track of tracks()) {
      html += '<div class="mm-group" style="color:' + esc(track.color || '') + '">' + esc(track.name) + '</div>' +
        row('fader:' + track.id, 'Fader') + row('track:' + track.id + '.enabled', 'Enabled') + row('track:' + track.id + '.rec', 'Rec');
    }
    panel.innerHTML = html + '</div>';
  }
  function refresh() {
    decorate();
    renderPanel();
    const btn = document.getElementById('btnMidiMap');
    if (btn) btn.classList.toggle('active', active);
    document.body.classList.toggle('midi-map-mode', active);
  }

  function select(target) {
    selected = selected === target ? null : target;
    refresh();
  }
  function setActive(on) {
    active = !!on;
    selected = null;
    refresh();
  }

  let toastTimer = null;
  function toast(text) {
    let t = document.getElementById('midiToast');
    if (!t) {
      t = document.createElement('div');
      t.id = 'midiToast';
      document.body.appendChild(t);
    }
    t.textContent = text;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), 1800);
  }

  function init(h) {
    hooks = h;
    WebMidi.onMessage(onMessage);

    // In map mode a click on a mappable control selects it instead of
    // operating it (and a mixer fader isn't dragged).
    const block = (e) => {
      if (!active) return;
      const t = e.target.closest && e.target.closest('[data-midi-target]');
      if (!t) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.type === 'pointerdown') select(t.dataset.midiTarget);
    };
    for (const type of ['pointerdown', 'mousedown', 'touchstart', 'click', 'dblclick']) {
      document.addEventListener(type, block, { capture: true, passive: false });
    }
    document.addEventListener('keydown', (e) => {
      if (!active) return;
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setActive(false); }
      else if ((e.key === 'Delete' || e.key === 'Backspace') && selected) {
        e.preventDefault(); e.stopPropagation();
        const t = selected; selected = null; clear(t);
      }
    }, { capture: true });

    const panel = panelEl();
    panel.addEventListener('click', (e) => {
      if (e.target.closest('.mm-close')) return setActive(false);
      if (e.target.closest('.mm-enable')) { Promise.resolve(hooks.enableMidi()).then(refresh); return; }
      const row = e.target.closest('[data-mm-target]');
      if (!row) return;
      if (e.target.closest('.mm-clear')) { if (selected === row.dataset.mmTarget) selected = null; clear(row.dataset.mmTarget); return; }
      select(row.dataset.mmTarget);
    });
    document.getElementById('btnMidiMap').addEventListener('click', () => setActive(!active));

    const obs = new MutationObserver(queueDecorate);
    for (const id of ['tracksContainer', 'mixerPanel']) {
      const elx = document.getElementById(id);
      if (elx) obs.observe(elx, { childList: true, subtree: true });
    }
    load();
  }

  // Called by app.js when the project or a track changes (names, bindings).
  function projectChanged() { refresh(); }

  return { init, setMap, projectChanged, isActive: () => active };
})();
