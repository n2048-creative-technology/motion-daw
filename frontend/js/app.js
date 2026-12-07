// Main application glue: project load/save, transport control, MIDI learn
// wiring (Web MIDI API -> WS -> backend), serial port UI, raf loop driving
// playhead + mixer live values.
(function () {
  let project = null;
  let transportState = { state: 'stopped', position: 0, recordingTracks: [] };
  let learnArmedTrackId = null;
  let midiRequested = false;
  let rafId = null;

  const el = (id) => document.getElementById(id);

  // ---- curve evaluation (client-side mirror of server/curve.js, for live mixer display) ----
  function evaluateCurve(curve, t) {
    const pts = [...(curve.points || [])].sort((a, b) => a.t - b.t);
    if (pts.length === 0) return null;
    if (t <= pts[0].t) return pts[0].v;
    if (t >= pts[pts.length - 1].t) return pts[pts.length - 1].v;
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i], b = pts[i + 1];
      if (t >= a.t && t <= b.t) {
        const span = b.t - a.t;
        const frac = span === 0 ? 0 : (t - a.t) / span;
        const interp = a.interp || curve.defaultInterp || 'linear';
        if (interp === 'step') return a.v;
        if (interp === 'ease') { const e = 0.5 - 0.5 * Math.cos(Math.PI * frac); return a.v + (b.v - a.v) * e; }
        return a.v + (b.v - a.v) * frac;
      }
    }
    return pts[pts.length - 1].v;
  }

  // ---- Project loading ----
  async function refreshProjectList() {
    const list = await Api.listProjects();
    const sel = el('projectSelect');
    sel.innerHTML = '<option value="">— select project —</option>' +
      list.map((p) => `<option value="${p.id}">${escapeHtml(p.name)}</option>`).join('');
    return list;
  }

  async function loadProject(id) {
    project = await Api.getProject(id);
    el('projectSelect').value = id;
    Ws.send({ type: 'select_project', projectId: id });
    await loadAudioBuffers();
    Timeline.setProject(project);
    Timeline.setDuration(Math.max(AudioEngine.longestDuration(), maxCurveTime() + 5, 60));
    Timeline.render();
    Mixer.render(project);
    Mixer.setVisible(el('mixerToggle').checked);
    el('projectStatus').textContent = `loaded: ${project.name}`;
    updateAddMotionTrackButton();
  }

  function maxCurveTime() {
    let max = 0;
    for (const t of project.motionTracks) {
      for (const p of t.curve.points || []) max = Math.max(max, p.t);
    }
    return max;
  }

  async function loadAudioBuffers() {
    for (const track of project.audioTracks) {
      if (!track.fileName) continue;
      try {
        const buf = await AudioEngine.loadTrack(track.id, `/audio/${project.id}/${track.fileName}`);
        track._peaks = Waveform.computePeaks(buf, 1200);
      } catch (e) {
        console.error('failed to load audio for track', track.id, e);
      }
    }
  }

  async function createNewProject() {
    const name = prompt('Project name:', 'Untitled Project');
    if (name === null) return;
    const doc = await Api.createProject(name);
    await refreshProjectList();
    await loadProject(doc.id);
  }

  async function saveProject() {
    if (!project) return;
    await Api.saveProject(project);
    el('projectStatus').textContent = `saved: ${project.name} @ ${new Date().toLocaleTimeString()}`;
    await refreshProjectList();
  }

  // ---- Timeline change handler: persist edits via REST, keep local doc in sync ----
  async function onTimelineChange(kind, trackId, data) {
    if (!project) return;
    try {
      switch (kind) {
        case 'audio':
          await Api.patchAudioTrack(project.id, trackId, data);
          break;
        case 'audio-marker-add': {
          const marker = await Api.addAudioMarker(project.id, trackId, data.time, data.label);
          project.audioTracks.find((t) => t.id === trackId).markers.push(marker);
          Timeline.render();
          break;
        }
        case 'motion':
          await Api.patchMotionTrack(project.id, trackId, data);
          if (data.showAsFader !== undefined) Mixer.render(project);
          break;
        case 'motion-delete':
          await Api.deleteMotionTrack(project.id, trackId);
          project.motionTracks = project.motionTracks.filter((t) => t.id !== trackId);
          Timeline.render();
          Mixer.render(project);
          updateAddMotionTrackButton();
          break;
        case 'motion-point-add': {
          const saved = await Api.addPoint(project.id, trackId, { t: data.t, v: data.v, interp: data.interp });
          // replace local temp id with server id
          const track = project.motionTracks.find((t) => t.id === trackId);
          const idx = track.curve.points.findIndex((p) => p.id === data.id);
          if (idx >= 0) track.curve.points[idx] = saved;
          break;
        }
        case 'motion-point-update': {
          if (String(data.id).startsWith('local_')) break; // covered by the add's response swap
          await Api.patchPoint(project.id, trackId, data.id, { t: data.t, v: data.v, interp: data.interp });
          break;
        }
        case 'motion-point-delete':
          if (!String(data.id).startsWith('local_')) await Api.deletePoint(project.id, trackId, data.id);
          break;
        case 'midi-learn-arm':
          armMidiLearn(trackId);
          break;
        default:
          break;
      }
    } catch (e) {
      console.error('persist failed', kind, e);
      alert('Save failed: ' + e.message);
    }
  }

  function onSeek(t) {
    setPosition(t);
    Ws.send({ type: 'pause', position: t }); // stay paused/stopped at new position
  }

  // ---- Transport ----
  function setPosition(t) {
    transportState.position = t;
    Timeline.setPlayhead(t);
    el('timeDisplay').textContent = formatTime(t);
  }

  function formatTime(t) {
    const m = Math.floor(t / 60);
    const s = (t % 60).toFixed(3).padStart(6, '0');
    return `${String(m).padStart(2, '0')}:${s}`;
  }

  function play() {
    AudioEngine.play(transportState.position);
    Ws.send({ type: 'transport_position', position: transportState.position });
    Ws.send({ type: 'play' });
    transportState.state = 'playing';
    startRaf();
    el('transportState').textContent = transportState.recordingTracks.length ? 'recording' : 'playing';
  }

  function pause() {
    const pos = AudioEngine.pause();
    Ws.send({ type: 'pause', position: pos });
    transportState.state = 'paused';
    setPosition(pos);
    el('transportState').textContent = 'paused';
    stopRaf();
    reloadCurvesIfRecorded();
  }

  function stop() {
    const pos = AudioEngine.stop();
    Ws.send({ type: 'stop', position: pos });
    transportState.state = 'stopped';
    setPosition(pos); // Stop halts, does NOT reset position per spec
    el('transportState').textContent = 'stopped';
    stopRaf();
    reloadCurvesIfRecorded();
  }

  async function reloadCurvesIfRecorded() {
    if (transportState.recordingTracks.length === 0) return;
    // backend resampled + saved the recorded pass; pull fresh project data
    // for the recorded tracks so the mouse-point-editor sees the result.
    const fresh = await Api.getProject(project.id);
    for (const freshTrack of fresh.motionTracks) {
      const local = project.motionTracks.find((t) => t.id === freshTrack.id);
      if (local) local.curve = freshTrack.curve;
    }
    Timeline.render();
    disarmRecord();
  }

  function gotoStart() {
    AudioEngine.gotoPosition(0);
    setPosition(0);
    Ws.send({ type: 'goto_start' });
  }
  function gotoEnd() {
    const end = Timeline === null ? 0 : (AudioEngine.longestDuration() || maxCurveTime());
    AudioEngine.gotoPosition(end);
    setPosition(end);
    Ws.send({ type: 'goto_end', end });
  }

  let recordArmed = false;
  function toggleRecord() {
    recordArmed = !recordArmed;
    el('btnRecord').classList.toggle('armed', recordArmed);
    if (recordArmed) {
      Ws.send({ type: 'arm_record' });
    } else {
      disarmRecord();
    }
  }
  function disarmRecord() {
    recordArmed = false;
    el('btnRecord').classList.remove('armed');
    Ws.send({ type: 'disarm_record' });
  }

  function startRaf() {
    function tick() {
      if (transportState.state !== 'playing' && transportState.state !== 'recording') return;
      const pos = AudioEngine.currentPosition();
      setPosition(pos);
      // live mixer values from curve playback (for tracks not currently being recorded)
      for (const track of project.motionTracks) {
        if (!track.showAsFader) continue;
        if (transportState.recordingTracks.includes(track.id)) continue; // live MIDI feed drives this one instead
        const v = evaluateCurve(track.curve, pos);
        if (v !== null) Mixer.setValue(track.id, v, track.min, track.max);
      }
      rafId = requestAnimationFrame(tick);
    }
    rafId = requestAnimationFrame(tick);
  }
  function stopRaf() {
    if (rafId) cancelAnimationFrame(rafId);
    rafId = null;
  }

  // ---- MIDI (Web MIDI API, browser-side) ----
  function armMidiLearn(trackId) {
    learnArmedTrackId = trackId;
    Api.midiLearnArm(project.id, trackId).catch((e) => console.error(e));
  }

  async function enableWebMidi() {
    try {
      if (!WebMidi.isSecureContext()) {
        const proceed = confirm(
          'This page is not loaded over a secure context (HTTPS or localhost). ' +
          'Chrome requires a secure context for Web MIDI on non-localhost origins, ' +
          'so requestMIDIAccess() will likely be rejected. Switch to the HTTPS URL ' +
          '(see README) and accept the certificate warning once. Try anyway?'
        );
        if (!proceed) return;
      }
      const inputs = await WebMidi.request();
      midiRequested = true;
      el('midiStatus').textContent = `MIDI: ${inputs.length} input(s)`;
      el('midiStatus').classList.toggle('online', inputs.length > 0);
      el('midiStatus').classList.toggle('offline', inputs.length === 0);
      WebMidi.onCc((msg) => {
        Ws.send({ type: 'midi_cc', device: msg.device, channel: msg.channel, controller: msg.controller, value: msg.value });
      });
      WebMidi.onDeviceChange((names) => {
        el('midiStatus').textContent = `MIDI: ${names.join(', ') || 'no devices'}`;
      });
    } catch (e) {
      alert('Web MIDI request failed: ' + e.message);
      el('midiStatus').textContent = 'MIDI: blocked/unavailable — ' + e.message;
    }
  }

  // ---- Serial ----
  async function refreshSerialPorts() {
    const ports = await Api.listSerialPorts();
    const sel = el('serialPortSelect');
    sel.innerHTML = ports.map((p) => `<option value="${p.path}">${p.path}${p.manufacturer ? ' (' + p.manufacturer + ')' : ''}</option>`).join('')
      || '<option value="">(no ports found)</option>';
  }

  async function toggleSerialConnect() {
    const status = await Api.serialStatus();
    if (status.connected) {
      await Api.serialDisconnect();
    } else {
      const path = el('serialPortSelect').value;
      if (!path) { alert('No serial port selected'); return; }
      await Api.serialConnect(path);
    }
    await refreshSerialStatusUi();
  }

  async function refreshSerialStatusUi() {
    const status = await Api.serialStatus();
    const pill = el('serialStatus');
    pill.textContent = status.connected ? `serial: ${status.path}` : 'serial: offline';
    pill.classList.toggle('online', status.connected);
    pill.classList.toggle('offline', !status.connected);
    el('btnSerialConnect').textContent = status.connected ? 'Disconnect' : 'Connect';
  }

  // ---- Audio file add/replace ----
  async function addAudioTrack(file) {
    if (!project) { alert('Create or load a project first'); return; }
    const track = await Api.addAudioTrack(project.id, { file });
    project.audioTracks.push(track);
    if (track.fileName) {
      const buf = await AudioEngine.loadTrack(track.id, `/audio/${project.id}/${track.fileName}`);
      track._peaks = Waveform.computePeaks(buf, 1200);
      Timeline.setDuration(Math.max(AudioEngine.longestDuration(), 60));
    }
    Timeline.render();
  }

  async function addMotionTrack() {
    if (!project) { alert('Create or load a project first'); return; }
    try {
      const track = await Api.addMotionTrack(project.id, {});
      project.motionTracks.push(track);
      Timeline.render();
      updateAddMotionTrackButton();
    } catch (e) {
      alert(e.message);
    }
  }

  function updateAddMotionTrackButton() {
    const btn = el('btnAddMotionTrack');
    const count = project ? project.motionTracks.length : 0;
    btn.disabled = count >= 8;
    btn.title = count >= 8 ? 'Max 8 motion tracks reached' : '';
  }

  function escapeHtml(s) { return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;'); }

  // ---- Wiring ----
  function wireUi() {
    el('btnNewProject').addEventListener('click', createNewProject);
    el('btnSaveProject').addEventListener('click', saveProject);
    el('projectSelect').addEventListener('change', (e) => { if (e.target.value) loadProject(e.target.value); });

    el('btnAddAudioTrack').addEventListener('click', () => {
      window.__replaceAudioTrackId = null;
      el('audioFileInput').click();
    });
    el('btnAddMotionTrack').addEventListener('click', addMotionTrack);
    el('audioFileInput').addEventListener('change', async (e) => {
      const file = e.target.files[0];
      e.target.value = '';
      if (!file) return;
      if (window.__replaceAudioTrackId) {
        const track = await Api.replaceAudioTrackFile(project.id, window.__replaceAudioTrackId, file);
        const local = project.audioTracks.find((t) => t.id === track.id);
        Object.assign(local, track);
        const buf = await AudioEngine.loadTrack(local.id, `/audio/${project.id}/${local.fileName}`);
        local._peaks = Waveform.computePeaks(buf, 1200);
        Timeline.render();
      } else {
        await addAudioTrack(file);
      }
    });

    el('btnGotoStart').addEventListener('click', gotoStart);
    el('btnGotoEnd').addEventListener('click', gotoEnd);
    el('btnPlay').addEventListener('click', play);
    el('btnPause').addEventListener('click', pause);
    el('btnStop').addEventListener('click', stop);
    el('btnRecord').addEventListener('click', toggleRecord);
    el('mixerToggle').addEventListener('change', (e) => Mixer.setVisible(e.target.checked));

    el('btnMidiRequest').addEventListener('click', enableWebMidi);
    el('btnMidiRescan').addEventListener('click', () => {
      if (midiRequested) el('midiStatus').textContent = `MIDI: ${WebMidi.listInputNames().join(', ') || 'no devices'}`;
      else enableWebMidi();
    });

    el('btnSerialRefresh').addEventListener('click', refreshSerialPorts);
    el('btnSerialConnect').addEventListener('click', toggleSerialConnect);

    Ws.on('transport', (msg) => { transportState = msg; });
    Ws.on('midi_learned', (msg) => {
      if (!project || msg.projectId !== project.id) return;
      const track = project.motionTracks.find((t) => t.id === msg.trackId);
      if (track) {
        track.midiBinding = msg.binding;
        learnArmedTrackId = null;
        Timeline.render();
      }
    });
    Ws.on('midi_cc', (msg) => {
      // live meter feedback for the currently-recording track(s) bound to this CC
      if (!project) return;
      for (const track of project.motionTracks) {
        if (track.midiBinding && track.midiBinding.device === msg.device &&
            track.midiBinding.channel === msg.channel && track.midiBinding.controller === msg.controller) {
          if (track.showAsFader) {
            const v = track.min + (msg.value / 127) * (track.max - track.min);
            Mixer.setValue(track.id, v, track.min, track.max);
          }
        }
      }
    });
    Ws.on('armed', (msg) => { transportState.recordingTracks = msg.tracks; });
    Ws.on('nodes', () => { /* could surface node table in UI; out of scope for this pass */ });

    Timeline.init({ getProject: () => project, changeCb: onTimelineChange, seekCb: onSeek });
  }

  async function init() {
    wireUi();
    Ws.connect();
    await refreshProjectList();
    await refreshSerialPorts();
    await refreshSerialStatusUi();
    setInterval(refreshSerialStatusUi, 3000);
  }

  window.addEventListener('DOMContentLoaded', init);
})();
