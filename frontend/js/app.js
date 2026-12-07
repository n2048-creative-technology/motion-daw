// Main application glue: project load/save, transport control, MIDI learn
// wiring (Web MIDI API -> WS -> backend), serial port UI, raf loop driving
// playhead + mixer live values.
(function () {
  let project = null;
  let transportState = { state: 'stopped', position: 0, recordingTracks: [], punchIn: null, punchOut: null, preroll: 2 };
  let learnArmedTrackId = null;
  let midiRequested = false;
  let rafId = null;
  // trackId -> Set of live-preview point ids injected during the current
  // recording pass (see Ws.on('recording_sample') below). Cleared once the
  // server's finalized/resampled result is pulled in by reloadCurvesIfRecorded.
  let livePreviewPointIds = {};
  // ---- Real-time per-track recording-activity feedback (lightweight) ----
  // trackId -> { count, lastValue, lastMs } for the CURRENT recording
  // pass. Driven by 'armed' (pass starts/tracks list changes) and
  // 'recording_sample' (per-accepted-sample) WS messages; rendered as a
  // small dot + text readout next to each track's Rec checkbox (see
  // timeline.js renderMotionTrack, '[data-rec-dot]'/'[data-rec-readout]').
  // This exists specifically so a FUTURE silent-capture-failure (the same
  // class of bug fixed in arm_record's race condition — see
  // server/index.js) is immediately visible DURING the pass, not only
  // discoverable afterward by inspecting the saved project.
  let recActivity = {};
  const REC_LIVE_HOLD_MS = 250; // dot stays 'live' this long after the last accepted sample before falling back to 'armed-idle' (pulses with activity instead of looking permanently solid)

  function recDotEls(trackId) {
    const row = document.querySelector(`.track-row.motion-track[data-track-id="${trackId}"]`);
    if (!row) return null;
    const dot = row.querySelector('[data-rec-dot]');
    const readout = row.querySelector('[data-rec-readout]');
    return dot ? { dot, readout } : null;
  }

  function renderRecActivity(trackId) {
    const els = recDotEls(trackId);
    if (!els) return; // row not currently in the DOM (e.g. collapsed differently) — nothing to update
    const isArmed = transportState.recordingTracks.includes(trackId);
    const a = recActivity[trackId];
    if (!isArmed) {
      els.dot.className = 'rec-activity-dot';
      els.readout.textContent = '';
      return;
    }
    const liveNow = a && a.lastMs !== undefined && (Date.now() - a.lastMs) < REC_LIVE_HOLD_MS;
    els.dot.className = 'rec-activity-dot ' + (liveNow ? 'live' : 'armed-idle');
    if (a && a.count > 0) {
      els.readout.textContent = `${a.count} smp · ${a.lastValue.toFixed(1)}`;
    } else {
      els.readout.textContent = 'armed, waiting…';
    }
  }

  function renderAllRecActivity() {
    for (const trackId of Object.keys({ ...recActivity, ...Object.fromEntries(transportState.recordingTracks.map((id) => [id, true])) })) {
      renderRecActivity(trackId);
    }
    // also clear the indicator for any armed track with no activity entry yet
    for (const trackId of transportState.recordingTracks) renderRecActivity(trackId);
  }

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
    // apply persisted per-track audio mute to the (just-loaded) AudioEngine buffers
    for (const track of project.audioTracks) AudioEngine.setMuted(track.id, !!track.muted);
    Timeline.setProject(project);
    Timeline.setDuration(Math.max(AudioEngine.longestDuration(), maxCurveTime() + 5, 60));
    Timeline.render();
    Mixer.render(project);
    Mixer.setVisible(el('mixerToggle').checked);
    el('projectStatus').textContent = `loaded: ${project.name}`;
    el('currentProjectLabel').textContent = `Project: ${project.name}`;
    updateAddMotionTrackButton();
    livePreviewPointIds = {};
    el('btnDeleteProject').disabled = false;
    await refreshSnapshotStatus();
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
    await refreshPlaybackServiceProjectList();
    await loadProject(doc.id);
  }

  async function saveProject() {
    // "Save" is now a NAMED VERSION SNAPSHOT, not a persist — the live
    // project state is already continuously autosaved by every
    // individual mutation (see onTimelineChange: every edit calls its
    // own Api.* persist immediately). This button freezes a copy of the
    // CURRENT (already-saved) state that "Revert to snapshot" can later
    // restore, discarding anything that autosaved after this click.
    if (!project) return;
    const res = await Api.saveSnapshot(project.id);
    el('projectStatus').textContent = `snapshot saved: ${project.name} @ ${new Date().toLocaleTimeString()}`;
    el('currentProjectLabel').textContent = `Project: ${project.name}`;
    el('btnRevertProject').disabled = false;
    el('btnRevertProject').title = `Revert to the snapshot saved at ${res.snapshotAt}`;
    await refreshProjectList();
  }

  async function revertProject() {
    if (!project) return;
    if (!confirm('Revert this project to the last saved snapshot? All autosaved changes since then will be discarded.')) return;
    const restored = await Api.revertToSnapshot(project.id);
    // Reload exactly as if the project had just been opened, so every
    // view (timeline, mixer, audio buffers) reflects the restored state.
    await loadProject(restored.id);
    el('projectStatus').textContent = `reverted to snapshot: ${project.name} @ ${new Date().toLocaleTimeString()}`;
  }

  async function deleteCurrentProject() {
    if (!project) return;
    if (!confirm(`Permanently delete project "${project.name}"? This cannot be undone.`)) return;
    try {
      await Api.deleteProject(project.id);
    } catch (e) {
      alert('Failed to delete project: ' + e.message);
      return;
    }
    // Reset the authoring UI back to "no project loaded" — don't leave
    // stale references to data that no longer exists on disk.
    project = null;
    el('projectSelect').value = '';
    el('currentProjectLabel').textContent = '';
    el('projectStatus').textContent = 'project deleted';
    el('btnRevertProject').disabled = true;
    el('btnDeleteProject').disabled = true;
    Timeline.setProject(null);
    Timeline.render();
    Mixer.render({ audioTracks: [], motionTracks: [] });
    // Refresh BOTH project dropdowns (main authoring selector + the
    // playback-service "Run on device" selector) so the deleted project
    // disappears from both immediately, no reload needed.
    await refreshProjectList();
    await refreshPlaybackServiceProjectList();
  }

  async function refreshSnapshotStatus() {
    if (!project) { el('btnRevertProject').disabled = true; return; }
    try {
      const status = await Api.snapshotStatus(project.id);
      el('btnRevertProject').disabled = !status.hasSnapshot;
    } catch (e) { /* non-fatal */ }
  }

  // ---- Timeline change handler: persist edits via REST, keep local doc in sync ----
  async function onTimelineChange(kind, trackId, data) {
    if (!project) return;
    try {
      switch (kind) {
        case 'audio':
          await Api.patchAudioTrack(project.id, trackId, data);
          if (data.muted !== undefined) AudioEngine.setMuted(trackId, data.muted);
          break;
        case 'audio-marker-add': {
          const marker = await Api.addAudioMarker(project.id, trackId, data.time, data.label);
          project.audioTracks.find((t) => t.id === trackId).markers.push(marker);
          Timeline.render();
          break;
        }
        case 'motion':
          await Api.patchMotionTrack(project.id, trackId, data);
          if (data.name !== undefined || data.color !== undefined) {
            // keep the mixer strip's label/color in sync immediately,
            // without requiring a reload — current fader value/position
            // is untouched by this, only the label text/color. Generalized
            // to any track-head field that affects mixer presentation
            // (name OR color), not name-only.
            const track = project.motionTracks.find((t) => t.id === trackId);
            if (track) Mixer.updateLabel(trackId, track.name, track.color);
          }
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

  // ---- Punch segment UI (drag-on-ruler via Timeline, or explicit numeric fields) ----
  function onPunchChange(range) {
    // range: {punchIn, punchOut} | null — reflect into the numeric fields
    // AND into the persistent #punchStatus pill near the transport/
    // Record button (see index.html), so an active punch range is
    // impossible to miss regardless of timeline scroll position — this
    // is the ONLY code path that updates #punchStatus, so it can never
    // drift out of sync with Timeline's actual internal state: every
    // way punchIn/punchOut change (drag on ruler, numeric fields,
    // Clear punch button, project switch) already funnels through
    // Timeline.notifyPunchChange() -> this callback.
    el('punchInInput').value = range ? range.punchIn.toFixed(2) : '';
    el('punchOutInput').value = range ? range.punchOut.toFixed(2) : '';
    const pill = el('punchStatus');
    if (range) {
      pill.textContent = `Punch: ${range.punchIn.toFixed(1)}s–${range.punchOut.toFixed(1)}s`;
      pill.classList.remove('offline');
      pill.classList.add('online');
    } else {
      pill.textContent = 'Punch: off';
      pill.classList.remove('online');
      pill.classList.add('offline');
    }
  }

  function applyPunchFieldsToTimeline() {
    const inVal = el('punchInInput').value;
    const outVal = el('punchOutInput').value;
    if (inVal === '' || outVal === '') {
      Timeline.clearPunchRange();
      return;
    }
    const t0 = Math.max(0, Number(inVal));
    const t1 = Math.max(t0, Number(outVal));
    Timeline.setPunchRange(t0, t1);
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
    // Punch pre-roll: if a punch segment is active AND we're about to
    // record, start playback from (punchIn - preroll) clamped to >= 0,
    // NOT from wherever the playhead currently sits — gives the performer
    // a lead-in before the actual punch-in point. Only applies when
    // Record is armed; a plain Play with a punch segment set but Record
    // not armed just plays from the current position as usual.
    const punch = Timeline.getPunchRange();
    let startPos = transportState.position;
    if (recordArmed && punch) {
      const preroll = Number(el('prerollInput').value) || 0;
      startPos = Math.max(0, punch.punchIn - preroll);
      setPosition(startPos);
    }
    AudioEngine.play(startPos);
    Ws.send({ type: 'transport_position', position: startPos });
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
    // backend resampled + (merged, if punch mode) + saved the recorded
    // pass; pull fresh project data for the recorded tracks so the
    // mouse-point-editor sees the result, and drop any transient live-
    // preview points we injected locally during the pass (see
    // Ws.on('recording_sample') below) so nothing stale lingers.
    const fresh = await Api.getProject(project.id);
    for (const freshTrack of fresh.motionTracks) {
      const local = project.motionTracks.find((t) => t.id === freshTrack.id);
      if (local) local.curve = freshTrack.curve;
    }
    livePreviewPointIds = {};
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
      const punch = Timeline.getPunchRange();
      const preroll = Number(el('prerollInput').value) || 0;
      // Send the CURRENT in-memory armed+bound track ids, not just a
      // bare 'arm_record' that makes the server re-derive armed state
      // from its own fresh disk read. project.motionTracks[] is updated
      // SYNCHRONOUSLY the instant a 'Rec' checkbox is toggled (see the
      // checkbox change handler in timeline.js) — the only async part is
      // the fire-and-forget PATCH that persists it, which has no
      // guaranteed ordering against this Record click. Racing that PATCH
      // against a disk-read-based arm_record silently armed FEWER tracks
      // than the UI showed checked (confirmed via test/repro_race.js —
      // see server/index.js's arm_record handler for the full writeup).
      // Sending the authoritative client-side list here sidesteps the
      // race entirely; the server still re-validates each id still
      // exists + still has a binding against its own doc as a safety
      // check, it just no longer uses a fresh disk read to decide WHICH
      // tracks are armed.
      const trackIds = (project ? project.motionTracks : [])
        .filter((t) => t.armed && t.midiBinding)
        .map((t) => t.id);
      const msg = { type: 'arm_record', preroll, trackIds };
      if (punch) { msg.punchIn = punch.punchIn; msg.punchOut = punch.punchOut; }
      Ws.send(msg);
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
        if (track.muted) continue; // muted motion tracks: inert, skip live mixer display too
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
      // No throttling/decimation of outgoing CC messages HERE — every MIDI
      // message the browser receives is still forwarded immediately over
      // WS as its own 'midi_cc' message (midi.js's handleMessage calls
      // listeners synchronously per onmidimessage event, and Ws.send()
      // here does a direct socket.send() with no queue/batching). The
      // 30 samples/sec RECORDING-CAPTURE throttle lives server-side
      // instead, in handleIncomingMidiCc() (server/index.js) — chosen
      // over a client-side throttle because: (1) it's the one place that
      // already knows which track(s)/recording-pass a given CC belongs
      // to, so per-track throttling composes naturally with per-track
      // 'armed'+binding state already evaluated there; (2) it also caps
      // the 'recording_sample' broadcast volume and the per-sample curve
      // redraw it drives on this frontend (the actual UI-slowdown culprit
      // with 8 simultaneous recording tracks) for free, with one change
      // instead of two; (3) the live MIDI meter feed (Ws.on('midi_cc')
      // below) stays at full hardware rate on purpose — it's cheap and
      // wasn't implicated in the slowdown — which would've needed a
      // separate code path to preserve if throttled client-side before
      // sending. See README "30 samples/sec capture rate cap" for the
      // full writeup + verification evidence.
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

  // ---- Playback service (headless loop-playback for the installation-
  // runtime use case; see server/playback-service.js) ----
  async function refreshPlaybackServiceProjectList() {
    const list = await Api.listProjects();
    const sel = el('playbackServiceProjectSelect');
    const current = sel.value;
    sel.innerHTML = '<option value="">— project —</option>' +
      list.map((p) => `<option value="${p.id}">${escapeHtml(p.name)}</option>`).join('');
    if (current) sel.value = current;
  }

  async function startPlaybackService() {
    const pid = el('playbackServiceProjectSelect').value;
    if (!pid) { alert('Select a project to run on device first'); return; }
    try {
      await Api.startPlaybackService(pid);
      await refreshPlaybackServiceStatus();
    } catch (e) { alert('Failed to start playback service: ' + e.message); }
  }

  async function stopPlaybackService() {
    await Api.stopPlaybackService();
    await refreshPlaybackServiceStatus();
  }

  function formatElapsed(ms) {
    const s = Math.floor(ms / 1000);
    const m = Math.floor(s / 60);
    return `${m}:${String(s % 60).padStart(2, '0')}`;
  }

  async function refreshPlaybackServiceStatus() {
    try {
      const status = await Api.playbackServiceStatus();
      el('btnPlaybackServiceStart').disabled = status.running;
      el('btnPlaybackServiceStop').disabled = !status.running;
      el('playbackServiceStatus').textContent = status.running
        ? `looping "${status.projectName}" — pos ${status.position.toFixed(1)}s/${status.durationSec.toFixed(1)}s, loop #${status.loopCount}, up ${formatElapsed(status.elapsedMs)}`
        : 'not running';
    } catch (e) { /* non-fatal */ }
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
    el('btnRevertProject').addEventListener('click', revertProject);
    el('btnDeleteProject').addEventListener('click', deleteCurrentProject);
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

    el('punchInInput').addEventListener('change', applyPunchFieldsToTimeline);
    el('punchOutInput').addEventListener('change', applyPunchFieldsToTimeline);
    el('btnClearPunch').addEventListener('click', () => {
      Timeline.clearPunchRange();
      el('punchInInput').value = '';
      el('punchOutInput').value = '';
    });

    el('btnMidiRequest').addEventListener('click', enableWebMidi);
    el('btnMidiRescan').addEventListener('click', () => {
      if (midiRequested) el('midiStatus').textContent = `MIDI: ${WebMidi.listInputNames().join(', ') || 'no devices'}`;
      else enableWebMidi();
    });

    el('btnSerialRefresh').addEventListener('click', refreshSerialPorts);
    el('btnSerialConnect').addEventListener('click', toggleSerialConnect);
    el('btnPlaybackServiceStart').addEventListener('click', startPlaybackService);
    el('btnPlaybackServiceStop').addEventListener('click', stopPlaybackService);

    Ws.on('transport', (msg) => { transportState = msg; });
    // Another connected client (or this one, echoed back) changed a
    // track's armed/muted flag via set_track_flags. Reflect it into
    // THIS client's local project.motionTracks + re-render so two open
    // tabs on the same project never show divergent Rec/Mute checkbox
    // state — see README "Multiple browser tabs" verification. The
    // server's transport.trackFlags is the single shared source this
    // broadcast mirrors; this handler just keeps each browser's local
    // copy in sync with it, it does not participate in the arm decision
    // itself (that's entirely server-side).
    Ws.on('track_flags', (msg) => {
      if (!project) return;
      const track = project.motionTracks.find((t) => t.id === msg.trackId);
      if (!track) return;
      track.armed = msg.armed;
      track.muted = msg.muted;
      Timeline.render();
    });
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
        if (track.muted) continue; // muted: don't show live value even if bound/recording
        if (track.midiBinding && track.midiBinding.device === msg.device &&
            track.midiBinding.channel === msg.channel && track.midiBinding.controller === msg.controller) {
          if (track.showAsFader) {
            const v = track.min + (msg.value / 127) * (track.max - track.min);
            Mixer.setValue(track.id, v, track.min, track.max);
          }
        }
      }
    });
    // Live automation curve redraw during recording: the backend already
    // broadcasts one 'recording_sample' message per captured sample (see
    // handleIncomingMidiCc in server/index.js) — this was previously
    // unhandled on the frontend, which is why the timeline only ever
    // updated after Stop/Pause. We push each sample into that track's
    // local curve.points as a 'live_'-prefixed point (NOT persisted to
    // the server — the server's finalizeRecorders() already handles the
    // real resampled persistence on stop/pause) and redraw just that
    // track's canvas, not a full Timeline.render(), to keep this cheap
    // even at high MIDI message rates.
    Ws.on('recording_sample', (msg) => {
      if (!project) return;
      const track = project.motionTracks.find((t) => t.id === msg.trackId);
      if (!track) return;
      const pointId = 'live_' + Math.random().toString(36).slice(2);
      track.curve.points.push({ id: pointId, t: msg.t, v: msg.v, interp: track.curve.defaultInterp || 'linear' });
      track.curve.points.sort((a, b) => a.t - b.t);
      (livePreviewPointIds[track.id] = livePreviewPointIds[track.id] || []).push(pointId);
      const canvas = Timeline.getMotionCanvas(track.id);
      if (canvas) Timeline.drawMotionCurve(canvas, track);
      // Real-time recording-activity feedback (see recActivity/renderRecActivity
      // above): every ACCEPTED sample updates this track's dot/readout
      // immediately, independent of whether the curve redraw above is
      // visually noticeable yet at low point density.
      const a = recActivity[msg.trackId] || (recActivity[msg.trackId] = { count: 0, lastValue: 0, lastMs: 0 });
      a.count += 1;
      a.lastValue = msg.v;
      a.lastMs = Date.now();
      renderRecActivity(msg.trackId);
    });
    Ws.on('recording_finalized', () => {
      // belt-and-suspenders: also triggered directly by reloadCurvesIfRecorded()
      // on Stop/Pause, but if punch-out auto-stopped the recording while
      // Play/Record kept running (no explicit Stop/Pause from the user),
      // this is the only signal we get — pull the merged/resampled result
      // and drop any lingering live-preview points.
      if (!project) return;
      reloadCurvesIfRecorded_punchSafe();
    });
    Ws.on('armed', (msg) => {
      transportState.recordingTracks = msg.tracks;
      if (msg.punchIn !== undefined) transportState.punchIn = msg.punchIn;
      if (msg.punchOut !== undefined) transportState.punchOut = msg.punchOut;
      // New arming pass (or disarm): reset per-track activity counters so
      // a previous pass's sample count doesn't linger and mislead about
      // whether THIS pass is actually capturing anything.
      recActivity = {};
      renderAllRecActivity();
    });
    // Periodic repaint so the 'live' dot state decays back to 'armed-idle'
    // after REC_LIVE_HOLD_MS of no new accepted sample (visible pulsing
    // with actual capture activity, not a static solid dot that can't
    // tell "still capturing" apart from "capture silently stalled").
    setInterval(() => {
      if (transportState.recordingTracks.length === 0) return;
      for (const trackId of transportState.recordingTracks) renderRecActivity(trackId);
    }, 150);
    Ws.on('nodes', () => { /* could surface node table in UI; out of scope for this pass */ });
    // Another connected client (or this one, via its own POST response —
    // harmless no-op double-reload in that case) reverted the project to
    // its snapshot; reload so this client's view matches the new live state.
    Ws.on('project_reverted', (msg) => {
      if (!project || msg.projectId !== project.id) return;
      loadProject(project.id);
    });

    Timeline.init({ getProject: () => project, changeCb: onTimelineChange, seekCb: onSeek, punchChangeCb: onPunchChange });
  }

  // Same as reloadCurvesIfRecorded() but safe to call even when the
  // frontend's own transportState.recordingTracks may already be stale
  // (e.g. punch-out auto-stopped recording server-side while transport
  // kept playing — the frontend never called pause()/stop() itself).
  async function reloadCurvesIfRecorded_punchSafe() {
    const fresh = await Api.getProject(project.id);
    for (const freshTrack of fresh.motionTracks) {
      const local = project.motionTracks.find((t) => t.id === freshTrack.id);
      if (local) local.curve = freshTrack.curve;
    }
    livePreviewPointIds = {};
    Timeline.render();
    disarmRecord();
  }

  async function init() {
    wireUi();
    Ws.connect();
    await refreshProjectList();
    // BUG FIX: the "Run on device" playback-service panel's project
    // dropdown (#playbackServiceProjectSelect) was wired up with a
    // populate function (refreshPlaybackServiceProjectList(), defined
    // above) that was never actually CALLED anywhere — not here on
    // load, not after creating/deleting a project — so it always
    // rendered empty regardless of how many projects existed on disk
    // (the backend /api/projects endpoint itself was fine; this was
    // purely a missing call on the frontend). Now populated on load,
    // and kept in sync by the same call added to createNewProject() and
    // deleteCurrentProject() above.
    await refreshPlaybackServiceProjectList();
    await refreshSerialPorts();
    await refreshSerialStatusUi();
    await refreshPlaybackServiceStatus();
    setInterval(refreshSerialStatusUi, 3000);
  }

  window.addEventListener('DOMContentLoaded', init);
})();
