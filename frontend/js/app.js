// Main application glue: project load/save, transport control, MIDI learn
// wiring (Web MIDI API -> WS -> backend), serial port UI, raf loop driving
// playhead + mixer live values.
(function () {
  let project = null;
  let transportState = { state: 'stopped', position: 0, recordingTracks: [], punchIn: null, punchOut: null, preroll: 2 };
  let learnArmedTrackId = null;
  let midiRequested = false;
  let rafId = null;
  // Fetched once from /api/limits in init() — see MOTION_TRACK_LIMIT's
  // definition in server/project-store.js for the full bandwidth/
  // rendering/recording justification. 16 is a safe fallback matching the
  // server's default in case the fetch somehow fails before the real
  // value arrives (e.g. offline-first load edge case); updateAddMotion
  // TrackButton() always reads this variable, never a separate hardcoded
  // number, so there is exactly one source of truth once init() resolves.
  let motionTrackLimit = 16;

  // ---------------------------------------------------------------------
  // "If I reload the page while working on a project, the project is
  // gone and I need to open it and do it all again if I moved the zoom
  // and positions. Find a way to maintain a consistent experience on
  // page reload." — two independent localStorage-backed mechanisms:
  //
  // 1. LAST_OPEN_PROJECT_KEY: just the project id, written every time a
  //    project is successfully loaded. init() reads it back and
  //    auto-loads that same project on a fresh page load, instead of
  //    requiring the user to re-pick it from the dropdown every time.
  //
  // 2. VIEW_STATE_KEY_PREFIX + projectId: the view-only state a reload
  //    would otherwise silently discard — horizontal zoom, vertical
  //    zoom, and scroll position (both axes) — keyed PER PROJECT (not
  //    global) so switching between several projects in one session
  //    doesn't have them fight over a single shared zoom/scroll slot.
  //    Written via Timeline's viewStateChangeCb hook, debounced (zoom
  //    sliders fire on every 'input' tick, scroll fires continuously)
  //    so a drag doesn't spam localStorage dozens of times a second.
  //    Deliberately NOT sent to the server / saved into the project
  //    JSON — this is purely local UI convenience state, exactly like
  //    the mono-mix toggle's own localStorage precedent elsewhere in
  //    this file, and has no business being something a second viewer
  //    (or this same viewer on a different device) inherits.
  const LAST_OPEN_PROJECT_KEY = 'webdaw.lastOpenProjectId';
  const VIEW_STATE_KEY_PREFIX = 'webdaw.viewState.';
  let viewStatePersistTimer = null;
  function persistViewStateDebounced(state) {
    clearTimeout(viewStatePersistTimer);
    viewStatePersistTimer = setTimeout(() => {
      if (!project) return;
      try {
        localStorage.setItem(VIEW_STATE_KEY_PREFIX + project.id, JSON.stringify(state));
      } catch (e) {
        // localStorage can throw (quota, private-browsing lockdown, etc.)
        // — this is pure UI convenience, never worth surfacing an error
        // to the user over.
        console.error('failed to persist view state', e);
      }
    }, 400);
  }
  function loadSavedViewState(projectId) {
    try {
      const raw = localStorage.getItem(VIEW_STATE_KEY_PREFIX + projectId);
      return raw ? JSON.parse(raw) : null;
    } catch (e) {
      return null;
    }
  }

  // ---------------------------------------------------------------------
  // TAPE-STYLE PROGRESSIVE ERASURE (live preview) — supersedes the
  // previous pass's "clear the whole relevant window instantly at the
  // first live sample" approach (the old livePreviewPointIds/
  // clearedForPass pair). Per Mauricio's clarification, a real tape
  // recorder's erase head only erases/replaces whatever is CURRENTLY
  // under it as it physically moves forward — old material ahead of the
  // head stays fully intact and visible until the head actually reaches
  // it. See README "Tape-style progressive erasure" for the full writeup.
  //
  // recordingPass: trackId -> { snapshot, windowStart, windowEnd }, set
  // once per track at the moment ITS pass actually starts (play(), using
  // the already-known punch/no-punch window — mirrors exactly what the
  // server computes into rec.windowStart/windowEnd in the 'play' case).
  //   - snapshot: a frozen deep-copy of this track's curve.points as they
  //     stood the INSTANT the pass began — this is the "old tape" that
  //     stays untouched ahead of the erase head.
  //   - windowStart: where this pass's erase head starts (punchIn, or the
  //     transport position recording began from for a non-punch pass).
  //   - windowEnd: where the erase head's window logically ends (punchOut
  //     for punch mode, Infinity for an open-ended full pass — the head
  //     just keeps advancing with the playhead until Stop/Pause).
  // capturedSamples: trackId -> [{t,v}, ...] — the new samples actually
  // captured so far this pass (populated by Ws.on('recording_sample')),
  // kept SEPARATE from track.curve.points so applyProgressiveErasure()
  // below can always recompute the merged display from (snapshot,
  // capturedSamples, current playhead) rather than mutating in place.
  // Both reset to {} on: a new 'armed' pass, loadProject, and whenever we
  // pull the server's real finalized result (reloadCurvesIfRecorded*).
  let recordingPass = {};
  let capturedSamples = {};
  // Recompute + redraw the merged live-preview curve for every track
  // currently mid-pass, given the CURRENT playhead position. This is the
  // single function that implements the tape model: everything before
  // windowStart is the untouched original; everything from windowStart up
  // to the erase head's current position is the newly captured data;
  // everything beyond the erase head (not yet reached) is STILL the
  // original snapshot, unchanged — this is what makes the erasure track
  // the playhead instead of jumping ahead of it. Driven every frame by
  // startRaf()'s tick() (so the erase boundary advances continuously even
  // between individual recording_sample messages), and also called
  // directly from the recording_sample handler itself for immediate
  // responsiveness on each new sample.
  function applyProgressiveErasure(playheadPos) {
    for (const trackId of Object.keys(recordingPass)) {
      const pass = recordingPass[trackId];
      const track = project && project.motionTracks.find((t) => t.id === trackId);
      if (!track) continue;
      const erasedUpTo = Math.min(Math.max(playheadPos, pass.windowStart), pass.windowEnd);
      const before = pass.snapshot.filter((p) => p.t < pass.windowStart); // untouched: before this pass's window
      const ahead = pass.snapshot.filter((p) => p.t > erasedUpTo); // untouched: not yet reached by the erase head
      const captured = (capturedSamples[trackId] || []).filter((p) => p.t <= erasedUpTo);
      const newPts = captured.map((s, i) => ({
        id: `live_${i}_${Math.round(s.t * 1000)}`,
        t: s.t,
        v: s.v,
        interp: track.curve.defaultInterp || 'linear',
      }));
      track.curve.points = [...before, ...newPts, ...ahead].sort((a, b) => a.t - b.t);
      const canvas = Timeline.getMotionCanvas(trackId);
      if (canvas) Timeline.drawMotionCurve(canvas, track);
    }
  }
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

  // "When loading a project, it takes a while until everything is
  // shown, so add a loading... spinning logo, progress bar, or
  // whatever looks cool." The overlay itself (dial animation) is pure
  // CSS -- these three helpers just toggle visibility and drive the
  // status text / progress bar width from real load-phase data. Kept
  // tiny and dependency-free on purpose: this only ever needs to be
  // called from loadProject() below.
  function showLoadingOverlay(status) {
    el('loadingOverlay').style.display = 'flex';
    setLoadingStatus(status);
    setLoadingProgress(0);
  }
  function hideLoadingOverlay() {
    el('loadingOverlay').style.display = 'none';
  }
  function setLoadingStatus(text) {
    el('loadingStatus').textContent = text;
  }
  function setLoadingProgress(fraction) {
    el('loadingProgressBar').style.width = `${Math.round(Math.max(0, Math.min(1, fraction)) * 100)}%`;
  }

  async function loadProject(id) {
    // "Add a loading... spinning logo, progress bar, or whatever looks
    // cool" -- shown for the whole duration of this function (every
    // real phase: fetching the project doc, decoding+peak-computing
    // each audio clip, then the existing timeline/mixer render work),
    // hidden again in a `finally` so it can never get stuck on screen
    // if any phase throws partway through.
    showLoadingOverlay('Loading project…');
    try {
      project = await Api.getProject(id);
      el('projectSelect').value = id;
      Ws.send({ type: 'select_project', projectId: id });
      await loadAudioBuffers();
      setLoadingStatus('Rendering timeline…');
      Timeline.setProject(project);
      Timeline.setDuration(Math.max(AudioEngine.longestDuration(), maxCurveTime() + 5, 60));
      // "Maintain a consistent experience on page reload" — if this
      // project has a previously-saved view state (zoom + scroll
      // position), restore it instead of always resetting to fitAll().
      // This covers BOTH the literal page-reload case AND simply
      // re-opening a project you'd zoomed into earlier in the same
      // session — both are "I don't want to redo my zoom/scroll work"
      // from the user's point of view, so one mechanism serves both.
      // First time ever opening a project (no saved state yet) still
      // falls back to the pre-existing fitAll() behavior.
      const savedView = loadSavedViewState(id);
      if (savedView) {
        Timeline.setViewState(savedView);
      } else {
        Timeline.fitAll();
      }
      Timeline.render();
      Mixer.render(project);
      Mixer.setVisible(el('mixerToggle').checked);
      el('projectStatus').textContent = `loaded: ${project.name}`;
      el('currentProjectLabel').textContent = `Project: ${project.name}`;
      updateAddMotionTrackButton();
      recordingPass = {};
      capturedSamples = {};
      el('btnDeleteProject').disabled = false;
      el('btnExportProject').disabled = false;
      await refreshSnapshotStatus();
      try {
        localStorage.setItem(LAST_OPEN_PROJECT_KEY, id);
      } catch (e) {
        console.error('failed to persist last-open project id', e);
      }
    } finally {
      hideLoadingOverlay();
    }
  }

  function maxCurveTime() {
    let max = 0;
    for (const t of project.motionTracks) {
      for (const p of t.curve.points || []) max = Math.max(max, p.t);
    }
    return max;
  }

  async function loadAudioBuffers() {
    // CLIP MODEL: iterate every clip of every track (not one file per
    // track) — see AudioEngine.loadClip()'s own header comment for the
    // full writeup. Peaks are cached per-CLIP (clip._peaks), not per-
    // track, since a track can now hold several independently-loaded
    // clips each needing their own waveform.
    //
    // This is the genuinely slow, measurable phase of a project load —
    // each clip is a real network fetch + audio decode + peak
    // computation, done one at a time — so it drives the loading
    // overlay's progress bar and status text with REAL counts (not a
    // fake/simulated progression): "Loading audio 2 of 5…" and the bar
    // filling in exact 1/total increments as each clip finishes,
    // whether it succeeds or fails (a failed clip still counts as
    // "done" for progress purposes — it just logs and moves on, same
    // as before this change).
    const allClips = [];
    for (const track of project.audioTracks) {
      for (const clip of track.clips || []) {
        if (clip.fileName) allClips.push({ track, clip });
      }
    }
    let done = 0;
    if (allClips.length === 0) {
      // No audio clips at all (a motion-only project, or one not yet
      // populated) — nothing to iterate, so just show the bar as
      // complete rather than leaving it sitting at 0% while this
      // phase is technically still "in progress" for zero items.
      setLoadingProgress(1);
    }
    for (const { track, clip } of allClips) {
      setLoadingStatus(`Loading audio ${done + 1} of ${allClips.length}…`);
      try {
        const buf = await AudioEngine.loadClip(clip.id, track.id, `audio/${project.id}/${clip.fileName}`, clip.startTime);
        clip._peaks = Waveform.computePeaks(buf, 1200);
      } catch (e) {
        console.error('failed to load audio for clip', clip.id, 'on track', track.id, e);
      }
      done += 1;
      setLoadingProgress(done / allClips.length);
    }
  }

  async function createNewProject() {
    const name = prompt('Project name:', 'Untitled Project');
    if (name === null) return;
    // Show the loading overlay for the WHOLE operation, not just the
    // inner loadProject() call -- creating the project + refreshing
    // both project-picker lists are real network round-trips too, and
    // "New Project" can otherwise sit with no feedback at all for a
    // moment before loadProject() even starts (confirmed via a
    // throttled-network test: without this, the overlay didn't appear
    // until noticeably after the button click).
    showLoadingOverlay('Creating project…');
    try {
      const doc = await Api.createProject(name);
      await refreshProjectList();
      await refreshPlaybackServiceProjectList();
      await loadProject(doc.id); // re-shows/updates the overlay itself; hideLoadingOverlay() in its own finally is still correct here
    } finally {
      hideLoadingOverlay();
    }
  }

  // "Add an option to Export and Download the project as a project
  // file, in a format that can later be imported" -- fetches the
  // self-contained bundle (project JSON + every referenced audio file's
  // bytes, base64-embedded -- see server/project-store.js's
  // exportProjectBundle()) as a Blob and triggers a real browser
  // download via a throwaway <a download> element. Deliberately NOT
  // `window.open(url)` or setting location.href directly: both would
  // either navigate the tab away or just show raw JSON in a new tab
  // instead of actually saving a file, since there's no
  // Content-Disposition-respecting default for a same-origin fetch()
  // response -- the Blob+anchor dance is the standard way to force an
  // actual save-as download from JS. The filename comes from the
  // server's Content-Disposition header when present (falls back to a
  // generic name using the live project's own name otherwise, so the
  // download is still sensibly named even if that header were ever
  // stripped by an intermediary).
  async function exportCurrentProject() {
    if (!project) return;
    try {
      const blob = await Api.exportProject(project.id);
      const safeName = project.name.replace(/[^a-z0-9_-]+/gi, '_');
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `${safeName}.webdaw.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(a.href);
    } catch (e) {
      alert('Export failed: ' + e.message);
    }
  }

  // Import side of the same feature: accepts the exact file
  // exportCurrentProject() produced (or one from another machine/
  // session -- the bundle is fully self-contained) and always creates
  // a BRAND-NEW project, same posture as "New Project" -- see
  // importProjectBundle()'s own comment in project-store.js for why
  // this deliberately never overwrites an existing project by the
  // bundle's original id.
  async function importProjectFile(file) {
    showLoadingOverlay('Importing project…');
    try {
      const doc = await Api.importProject(file);
      await refreshProjectList();
      await refreshPlaybackServiceProjectList();
      await loadProject(doc.id);
    } catch (e) {
      alert('Import failed: ' + e.message);
    } finally {
      hideLoadingOverlay();
    }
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
    const deletedId = project.id;
    try {
      await Api.deleteProject(project.id);
    } catch (e) {
      alert('Failed to delete project: ' + e.message);
      return;
    }
    // Clean up this project's saved view state + the "last open project"
    // pointer if it pointed at the thing we just deleted — otherwise a
    // future page reload would try to auto-reopen a project that no
    // longer exists (init()'s own stillExists guard would catch that
    // gracefully, but there's no reason to leave the stale entries
    // sitting in localStorage once we know for certain they're dead).
    try {
      localStorage.removeItem(VIEW_STATE_KEY_PREFIX + deletedId);
      if (localStorage.getItem(LAST_OPEN_PROJECT_KEY) === deletedId) {
        localStorage.removeItem(LAST_OPEN_PROJECT_KEY);
      }
    } catch (e) {
      console.error('failed to clean up localStorage for deleted project', e);
    }
    // Reset the authoring UI back to "no project loaded" — don't leave
    // stale references to data that no longer exists on disk.
    project = null;
    el('projectSelect').value = '';
    el('currentProjectLabel').textContent = '';
    el('projectStatus').textContent = 'project deleted';
    el('btnRevertProject').disabled = true;
    el('btnDeleteProject').disabled = true;
    el('btnExportProject').disabled = true;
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
        case 'audio-delete':
          await Api.deleteAudioTrack(project.id, trackId);
          project.audioTracks = project.audioTracks.filter((t) => t.id !== trackId);
          // AudioEngine holds a decoded buffer per track id — drop it
          // too, matching unloadTrack's existing use elsewhere (e.g. on
          // a project reload), so nothing stale lingers in memory.
          AudioEngine.unloadTrack(trackId);
          Timeline.render();
          Mixer.render(project);
          break;
        case 'audio-clip-move':
          // "Move the waveforms to specific starting points" — the drag
          // itself already updated the LOCAL clip.startTime and
          // AudioEngine's copy live (see timeline.js's clipDragMoveTo()
          // and AudioEngine.setClipStartTime()) for instant visual
          // feedback during the drag; this just persists the final
          // position once the user releases it.
          await Api.updateClip(project.id, trackId, data.clipId, { startTime: data.startTime });
          break;
        case 'audio-clip-delete': {
          // "Place more than one file (segment) of audio on any single
          // audio track" — the inverse: removing ONE clip from a track
          // without deleting the whole track or its other clips.
          await Api.deleteClip(project.id, trackId, data.clipId);
          const track = project.audioTracks.find((t) => t.id === trackId);
          if (track) track.clips = (track.clips || []).filter((c) => c.id !== data.clipId);
          AudioEngine.unloadClip(data.clipId);
          Timeline.setDuration(Math.max(AudioEngine.longestDuration(), 60));
          Timeline.render();
          break;
        }
        case 'audio-clip-update': {
          // Clip info modal's Apply — "set the start position [and]
          // track". Up to two sequential server calls depending on what
          // actually changed (data.startTime always present; data.
          // destTrackId only present if the Track dropdown was changed
          // to something other than the clip's current track): a
          // startTime patch via the existing updateClip route, and/or a
          // move via the new moveClip route. Local state + AudioEngine
          // + Timeline are all updated to match AFTER both server calls
          // succeed, rather than optimistically before, since a failed
          // move partway through would otherwise leave the local view
          // inconsistent with the server (unlike a plain drag, this is
          // a modal Apply the user expects to either fully succeed or
          // visibly fail — see the catch block below this switch, which
          // already surfaces any thrown error via alert()).
          const { clipId, startTime, destTrackId } = data;
          const srcTrack = project.audioTracks.find((t) => t.id === trackId);
          const clip = srcTrack && (srcTrack.clips || []).find((c) => c.id === clipId);
          if (!clip) break;
          if (typeof startTime === 'number' && startTime !== clip.startTime) {
            await Api.updateClip(project.id, trackId, clipId, { startTime });
            clip.startTime = startTime;
            AudioEngine.setClipStartTime(clipId, startTime);
          }
          if (destTrackId && destTrackId !== trackId) {
            await Api.moveClip(project.id, trackId, clipId, destTrackId);
            srcTrack.clips = srcTrack.clips.filter((c) => c.id !== clipId);
            const destTrack = project.audioTracks.find((t) => t.id === destTrackId);
            if (destTrack) {
              if (!Array.isArray(destTrack.clips)) destTrack.clips = [];
              destTrack.clips.push(clip);
            }
            // AudioEngine schedules by clip id, not track id, so moving a
            // clip between tracks needs no buffer reload — only app.js's
            // own bookkeeping (track.clips membership) actually changes.
          }
          Timeline.setDuration(Math.max(AudioEngine.longestDuration(), 60));
          Timeline.render();
          break;
        }
        case 'audio-clip-duplicate': {
          // "An option to ... duplicate it" / "the new clip should be
          // placed after the existing one being duplicated" — compute
          // the duplicate's startTime as the ORIGINAL clip's own
          // startTime + its real decoded duration (not an estimate),
          // so the two clips sit back-to-back with no gap and no
          // overlap. Falls back to directly-on-top (omit startTime,
          // server/project-store.js's own fallback) only if the
          // original's buffer somehow isn't loaded yet — should not
          // happen in practice since loadAudioBuffers() loads every
          // clip's buffer on project load, but defensive all the same.
          const srcTrackForDup = project.audioTracks.find((t) => t.id === trackId);
          const srcClip = srcTrackForDup && (srcTrackForDup.clips || []).find((c) => c.id === data.clipId);
          const srcBuf = srcClip ? AudioEngine.getClipBuffer(srcClip.id) : null;
          const afterOriginalStartTime = (srcClip && srcBuf) ? srcClip.startTime + srcBuf.duration : undefined;

          // server does the real work (file copy + new clip entry, see
          // duplicateClip() in project-store.js); load the new clip's
          // audio buffer the same way every other clip gets loaded,
          // then re-render so the duplicate's waveform/drag-handle
          // actually appear.
          const newClip = await Api.duplicateClip(project.id, trackId, data.clipId, undefined, afterOriginalStartTime);
          const track = project.audioTracks.find((t) => t.id === trackId);
          if (track) {
            if (!Array.isArray(track.clips)) track.clips = [];
            track.clips.push(newClip);
          }
          if (newClip.fileName) {
            const buf = await AudioEngine.loadClip(newClip.id, trackId, `audio/${project.id}/${newClip.fileName}`, newClip.startTime);
            newClip._peaks = Waveform.computePeaks(buf, 1200);
          }
          Timeline.setDuration(Math.max(AudioEngine.longestDuration(), 60));
          Timeline.render();
          break;
        }
        case 'audio-output-channel': {
          // "allow the user to map tracks to real available audio
          // channels, so the service can run the project with all the
          // correct mappings for the motors, as well as the audio" --
          // the local project object was already updated optimistically
          // by timeline.js's chSelect.onchange before this fires; this
          // just persists it server-side (and surfaces a failure by
          // reverting the local value + alerting, same pattern other
          // persistence calls in this file use, e.g. the Learn MIDI
          // flow's error handling).
          try {
            await Api.setAudioTrackChannel(project.id, trackId, data.channel);
          } catch (e) {
            alert('Failed to save output channel mapping: ' + e.message);
          }
          break;
        }
        case 'audio-reorder':
        case 'motion-reorder': {
          // "Allow reordering the vertical stack [of] tracks" — move-up/
          // move-down buttons on each track head (see timeline.js's
          // renderAudioTrack()/renderMotionTrack()). Swap the track with
          // its immediate neighbor in the LOCAL array first (optimistic,
          // instant visual feedback — no round-trip wait before the
          // reorder is visible), THEN persist the full new order via the
          // shared PUT .../order endpoint. A no-op at either end (trying
          // to move the first track up, or the last track down) is
          // simply ignored — no error, no network call.
          const field = kind === 'audio-reorder' ? 'audioTracks' : 'motionTracks';
          const list = project[field];
          const idx = list.findIndex((t) => t.id === trackId);
          if (idx === -1) break;
          const swapWith = data.direction === 'up' ? idx - 1 : idx + 1;
          if (swapWith < 0 || swapWith >= list.length) break; // already at that end
          [list[idx], list[swapWith]] = [list[swapWith], list[idx]];
          Timeline.render();
          await Api.reorderTracks(project.id, field, list.map((t) => t.id));
          break;
        }
        case 'motion-point-add': {
          const saved = await Api.addPoint(project.id, trackId, { t: data.t, v: data.v, interp: data.interp });
          // replace local temp id with server id
          const track = project.motionTracks.find((t) => t.id === trackId);
          const idx = track.curve.points.findIndex((p) => p.id === data.id);
          if (idx >= 0) track.curve.points[idx] = saved;
          Timeline.migratePointId(trackId, data.id, saved.id); // keep selection pointed at the same point across the temp-id -> server-id swap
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
    recordingPass = {};
    capturedSamples = {};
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

  // ---- Jog/scrub the playhead by a small step (Left/Right arrow keys,
  // Shift+Left/Right for a coarser step — see handleKeydown). Deliberately
  // keyboard-first per Mauricio's request, no new UI chrome: this is the
  // one sensible way to move the playhead a small amount without either
  // an imprecise ruler-click or jumping all the way to start/end.
  // AudioEngine.gotoPosition() already does the right thing whether
  // transport is currently playing (relocates and keeps playing — a true
  // jog while listening) or stopped/paused (just relocates) — reused
  // as-is, same as gotoStart/gotoEnd/onSeek above. Clamped to
  // [0, known project end] so jogging can't run the playhead negative
  // or past the end of the content. ----
  const JOG_STEP_FINE = 0.5;   // seconds, plain Left/Right
  const JOG_STEP_COARSE = 5;   // seconds, Shift+Left/Right
  function nudgePlayhead(deltaSeconds) {
    const end = AudioEngine.longestDuration() || maxCurveTime() || 0;
    const target = Math.max(0, end > 0 ? Math.min(end, transportState.position + deltaSeconds) : transportState.position + deltaSeconds);
    AudioEngine.gotoPosition(target);
    setPosition(target);
    Ws.send({ type: transportState.state === 'playing' || transportState.state === 'recording' ? 'transport_position' : 'pause', position: target });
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

  // ---- Keyboard shortcuts ----
  // Pending punch-in marker set by the 'I' shortcut while punch-out ('O')
  // hasn't been pressed yet this gesture — see markPunchIn/markPunchOut.
  let pendingPunchIn = null;

  function markPunchIn() {
    if (!project) return;
    pendingPunchIn = transportState.position;
    const existing = Timeline.getPunchRange();
    if (existing && existing.punchOut > pendingPunchIn) {
      // Already have a punch-out from before: re-mark just the in-point,
      // keep the existing out-point, apply immediately.
      Timeline.setPunchRange(pendingPunchIn, existing.punchOut);
    } else {
      // No valid out-point yet: just reflect the in-point into the field
      // so it's visible, full range gets applied once 'O' is pressed.
      el('punchInInput').value = pendingPunchIn.toFixed(2);
    }
  }

  function markPunchOut() {
    if (!project) return;
    const t1 = transportState.position;
    const existing = Timeline.getPunchRange();
    const t0 = pendingPunchIn !== null ? pendingPunchIn
      : (existing ? existing.punchIn : Number(el('punchInInput').value));
    if (!(t0 >= 0) || t1 <= t0) {
      alert('Punch-out (O) must come after a punch-in (I) mark — press I first at an earlier playhead position.');
      return;
    }
    Timeline.setPunchRange(t0, t1);
    pendingPunchIn = null;
  }

  function zoomBy(factor) {
    const range = el('zoomRange');
    const next = Math.round(Math.min(Number(range.max), Math.max(Number(range.min), Number(range.value) * factor)));
    range.value = String(next);
    range.dispatchEvent(new Event('input'));
  }

  // True while focus is somewhere the Space/R/I/O/etc. keys should type
  // normally instead of triggering a transport shortcut — any text/number
  // input, a <select>, or a contenteditable element. Checked by tag/type
  // on document.activeElement, not by guessing from the key target, so it
  // stays correct regardless of which element technically received the
  // keydown (inputs/selects always receive their own keydown first).
  function isEditableFocus() {
    const a = document.activeElement;
    if (!a) return false;
    const tag = a.tagName;
    if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (tag === 'INPUT') {
      // color/checkbox/range/button/file inputs don't consume Space as
      // text, but a bare Space on a focused checkbox/button natively
      // toggles/clicks it (browser default) — treat ALL focused inputs
      // as "editable" so a shortcut never double-fires alongside that
      // native behavior, matching the task's "typing a punch-in time
      // value" example and the general principle of never stealing
      // keystrokes from a focused form control.
      return true;
    }
    if (a.isContentEditable) return true;
    return false;
  }

  // Keyboard shortcut scheme (DAW-convention-aligned; see README
  // "Keyboard shortcuts" section for the full rationale per key and the
  // in-UI reference opened by the '?' button next to the transport):
  //   Space        Play / Stop toggle (the universal DAW/media-player key)
  //   Enter        Stop and return to start (Pro Tools convention)
  //   R            Toggle Record-arm (plain letter, browser-safe, common
  //                single-letter mnemonic; NOT combined with Space so a
  //                stray Space during recording can't also re-arm/disarm)
  //   Home / End   Go to start / Go to end (unambiguous, OS-wide convention)
  //   + / =        Zoom in (horizontal);  -  Zoom out (avoids Ctrl+scroll,
  //                which is reserved for native browser page zoom)
  //   \            Zoom to fit (matches the existing ⛶ "Fit all" button)
  //   I / O        Mark punch-in / punch-out at the current playhead
  //                (Premiere/Avid-style in/out marking, quicker than the
  //                numeric fields during a live take)
  //   Delete /     Delete every currently-selected automation point
  //   Backspace    (across however many tracks the selection spans) —
  //                see timeline.js's point multi-selection model.
  //   Ctrl/Cmd+A   Select ALL automation points, across every motion
  //                track in the project. Deliberately checked BEFORE the
  //                "ignore modifier combos" early-return below (unlike
  //                every other shortcut here) specifically so it can
  //                exist alongside the native "select all text" meaning
  //                Ctrl+A has inside a focused text field — isEditableFocus()
  //                still gates it first, so Ctrl+A in a track-name input
  //                keeps doing the native thing, and only fires the
  //                app's select-all-points behavior when focus is NOT in
  //                an editable field (e.g. on the timeline/canvas area).
  //   Escape       Clear point selection AND close the point-editor
  //                popover if open — one consistent "back out" key.
  //   ?            Open/close the keyboard-shortcuts reference popover
  // All of the above are suppressed while focus is in any text/number
  // input, <select>, or contenteditable element (isEditableFocus()) so
  // normal typing (e.g. a track name, a punch time) is never hijacked.
  function handleKeydown(e) {
    if (isEditableFocus()) return; // let the field handle it normally
    // Ctrl/Cmd+A (select all points) is checked here, BEFORE the general
    // modifier-combo bailout below — see the scheme comment above for why.
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.key === 'a' || e.key === 'A')) {
      e.preventDefault();
      Timeline.selectAll();
      return;
    }
    // Modifier combos are otherwise out of scope for this scheme (no
    // other Ctrl/Alt/Meta chords defined) — ignore them so e.g. Ctrl+R
    // (browser reload) and Cmd+Plus (OS zoom) are never intercepted or
    // double-handled.
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    switch (e.key) {
      case ' ':
        e.preventDefault(); // stop native space-activates-focused-button / page-scroll
        if (transportState.state === 'playing' || transportState.state === 'recording') stop();
        else play();
        break;
      case 'Enter':
        e.preventDefault();
        stop();
        gotoStart();
        break;
      case 'r':
      case 'R':
        e.preventDefault();
        toggleRecord();
        break;
      case 'Home':
        e.preventDefault();
        gotoStart();
        break;
      case 'End':
        e.preventDefault();
        gotoEnd();
        break;
      case 'ArrowLeft':
        e.preventDefault();
        nudgePlayhead(e.shiftKey ? -JOG_STEP_COARSE : -JOG_STEP_FINE);
        break;
      case 'ArrowRight':
        e.preventDefault();
        nudgePlayhead(e.shiftKey ? JOG_STEP_COARSE : JOG_STEP_FINE);
        break;
      case '+':
      case '=':
        e.preventDefault();
        zoomBy(1.25);
        break;
      case '-':
      case '_':
        e.preventDefault();
        zoomBy(0.8);
        break;
      case '\\':
        e.preventDefault();
        Timeline.fitAll();
        break;
      case 'Z':
        // Shift+Z specifically (plain 'z' is left free for now / future use);
        // zoom/scroll to fit the current point selection, same discipline as
        // '\\' for fitAll() above — no-op (handled inside zoomSelected) if
        // nothing is selected.
        if (e.shiftKey) {
          e.preventDefault();
          Timeline.zoomSelected();
        }
        break;
      case 'i':
      case 'I':
        e.preventDefault();
        markPunchIn();
        break;
      case 'o':
      case 'O':
        e.preventDefault();
        markPunchOut();
        break;
      case 'Delete':
      case 'Backspace':
        e.preventDefault();
        deleteSelectedPoints();
        break;
      case 'Escape':
        e.preventDefault();
        Timeline.clearSelection();
        // "Back out of whatever I'm doing" — closes any open floating
        // modal (Project/MIDI/Service/track-edit/clip-info/the
        // automation-point editor, which used to need its own special-
        // cased line here before it joined MODAL_IDS as a real
        // .modal-dialog — see index.html's #pointEditor comment).
        closeAllModals();
        break;
      case '?':
        e.preventDefault();
        toggleShortcutsPopover();
        break;
      default:
        break;
    }
  }

  function toggleShortcutsPopover() {
    // Shares the same window.openModal()/closeAllModals() machinery
    // every other modal uses (see MODAL_IDS above, which
    // #shortcutsPopover joined so it gets centering + viewport-fit +
    // orientation-safety for free — see index.html's #shortcutsPopover
    // comment for the overflow bug this fixed). Toggle semantics (press
    // '?' again to close, not just to open) are preserved by checking
    // current visibility before deciding which shared function to call.
    const isOpen = el('shortcutsPopover').style.display !== 'none';
    if (isOpen) closeAllModals();
    else openModal('shortcutsPopover');
  }

  // ---- Floating modals (Project / MIDI setup / Service run) ----
  // Replaces the earlier inline-expanding <details> sections, which pushed
  // the whole page/timeline down when opened and still occupied topbar
  // width even collapsed. A modal has ZERO layout impact on the rest of
  // the page: position:fixed + a shared backdrop, centered, on top of
  // everything — opening/closing one never moves or resizes the timeline
  // or mixer. Only one modal is ever open at a time (openModal() closes
  // any other first); the backdrop itself is the "tap outside to close"
  // target, and Escape closes whichever is open (folded into the
  // existing handleKeydown Escape case below, alongside its existing
  // clear-selection/close-point-editor behavior — Escape now has ONE
  // consistent "back out of whatever's open" meaning across the app).
  const MODAL_IDS = ['projectModal', 'midiModal', 'serviceModal', 'trackEditModal', 'clipInfoModal', 'mobileMenuModal', 'pointEditor', 'shortcutsPopover'];
  function openModal(id) {
    closeAllModals();
    el('modalBackdrop').style.display = 'block';
    el(id).style.display = 'block';
  }
  function closeAllModals() {
    el('modalBackdrop').style.display = 'none';
    for (const id of MODAL_IDS) el(id).style.display = 'none';
  }
  function anyModalOpen() {
    return MODAL_IDS.some((id) => el(id).style.display !== 'none');
  }

  // ---- Mobile hamburger menu ----
  // "On the mobile version of the gui, everything other than the tracks
  // and transport buttons should be hidden in a hamburger menu." Three
  // groups physically move in/out of #mobileMenuBody as the viewport
  // crosses the mobile breakpoint (see style.css's matching media query
  // for the exact width and for #btnHamburgerMenu's own
  // show/hide-by-breakpoint rule):
  //   1. #topbarTriggers  (Project/MIDI/Service modal-trigger buttons)
  //   2. #timelineToolbar (add-track buttons, zoom/row-height, point tools)
  //   3. #transportExtras (mono-mix, punch controls, Shortcuts, Mixer toggle)
  // Each has a <template> placeholder marking its ORIGINAL position in
  // the document (templates render nothing and take no layout space,
  // so they're a clean "remember where this goes" marker even while
  // empty) — moving the group back out just re-inserts it right before
  // its own placeholder. Moving the REAL DOM nodes (not cloning them)
  // is deliberate: every existing id-based lookup and event listener
  // in this file and timeline.js keeps working completely unchanged no
  // matter which parent the element currently lives under — a clone
  // would silently create a second, dead copy of every id, breaking
  // every el('...') lookup that resolves to "whichever matching id
  // document.getElementById finds first".
  //
  // Driven by a matchMedia listener (not a resize-dimension check on
  // every single resize event) so this only actually runs on the two
  // edges that matter — crossing INTO mobile, or crossing back OUT of
  // it — never redundantly on every pixel of a drag-resize.
  const MobileMenu = (() => {
    const GROUPS = [
      { group: 'topbarTriggers', placeholder: 'topbarTriggersPlaceholder' },
      { group: 'timelineToolbar', placeholder: 'timelineToolbarPlaceholder' },
      { group: 'transportExtras', placeholder: 'transportExtrasPlaceholder' },
    ];
    let mobile = false;

    function enterMobile() {
      const body = el('mobileMenuBody');
      for (const { group } of GROUPS) {
        const node = el(group);
        if (node && node.parentElement !== body) body.appendChild(node);
      }
    }
    function exitMobile() {
      for (const { group, placeholder } of GROUPS) {
        const node = el(group);
        const marker = el(placeholder);
        if (node && marker && node.parentElement !== marker.parentElement) {
          marker.parentElement.insertBefore(node, marker);
        }
      }
    }
    function apply(isMobile) {
      mobile = isMobile;
      if (isMobile) enterMobile(); else exitMobile();
      // The hamburger button itself is the only element whose
      // visibility is driven from JS rather than purely the CSS media
      // query — see style.css: #btnHamburgerMenu is display:none above
      // the breakpoint unconditionally, so this is really just belt-
      // and-suspenders for the (rare) case where matchMedia and the
      // CSS breakpoint value ever drift apart; harmless either way.
      el('btnHamburgerMenu').style.display = isMobile ? '' : 'none';
      // Closing the menu modal when crossing BACK OUT of mobile matters:
      // otherwise a user who opens the hamburger menu on a phone, then
      // rotates/widens past the breakpoint, would be stuck looking at
      // an now-empty modal body (everything just got moved back out of
      // it) instead of the controls reappearing in their normal places.
      if (!isMobile && el('mobileMenuModal').style.display !== 'none') closeAllModals();
    }
    function init() {
      // Must mirror style.css's #btnHamburgerMenu media query EXACTLY
      // (see that CSS comment for the full landscape-phone reasoning) —
      // this is the belt-and-suspenders JS-side check, so a drift
      // between the two would show the button via CSS but never
      // actually move the toolbar groups into the menu via JS (or vice
      // versa), a broken half-state worse than either rule alone.
      const mq = window.matchMedia('(max-width: 720px), (pointer: coarse) and (orientation: landscape) and (max-height: 500px)');
      apply(mq.matches);
      mq.addEventListener('change', (e) => apply(e.matches));
      el('btnHamburgerMenu').addEventListener('click', () => openModal('mobileMenuModal'));
    }
    return { init, isMobile: () => mobile };
  })();

  // Exposed on window so timeline.js (a separate top-level <script>, not
  // an ES module — no shared scope with this IIFE) can reuse the exact
  // same open-one-at-a-time/backdrop/Escape-closes machinery for the
  // track name/color edit modal (#trackEditModal, included in MODAL_IDS
  // above) instead of duplicating it. Minimal surface: just these two
  // functions, not the whole app.js closure.
  window.openModal = openModal;
  window.closeAllModals = closeAllModals;

  // ---- Point multi-selection toolbar (Select All / Clear selection /
  // Delete selected) — see timeline.js's selection model. Buttons live in
  // the timeline toolbar (#timelineToolbar, index.html) alongside zoom
  // controls; kept enabled/disabled based on whether anything is
  // currently selected so it's obvious at a glance whether "Delete
  // selected" would do anything. ----
  function updateSelectionButtons() {
    const count = Timeline.getSelectedPoints().length;
    const btn = el('btnDeleteSelected');
    if (btn) {
      btn.disabled = count === 0;
      btn.textContent = count > 0 ? `Delete selected (${count})` : 'Delete selected';
    }
    const zoomBtn = el('btnZoomSelected');
    if (zoomBtn) zoomBtn.disabled = count === 0;
  }

  function deleteSelectedPoints() {
    if (!project) return;
    // Points belonging to a track CURRENTLY mid-recording-pass are never
    // deleted — editing data out from under an in-progress live capture
    // would create split-brain state between the live-preview points
    // (see the recording_sample handler's tape-style progressive-erasure
    // logic above, recordingPass/capturedSamples/applyProgressiveErasure)
    // and a mid-pass delete. Timeline.deleteSelected() skips those and
    // reports how many it had to leave alone so we can tell the user.
    const { deletedCount, blockedCount } = Timeline.deleteSelected(transportState.recordingTracks);
    if (blockedCount > 0) {
      alert(`${blockedCount} selected point(s) belong to a track that's currently recording and were NOT deleted (can't edit a track mid-pass). Stop/disarm recording first, then delete them.`);
    }
    updateSelectionButtons();
  }

  // "The timescale and time alignment between audio clips and motor
  // automation tracks must be perfect, and it isn't." — root cause: the
  // server extrapolates transport.position from a single Date.now()
  // snapshot taken at Play (see server/index.js's startSerialTicker()
  // and handleIncomingMidiCc(), both of which compute
  // `transport.position + (Date.now() - transport.playStartedAtMs) /
  // 1000`), and was previously ONLY re-synced from the browser's own
  // precise Web Audio clock at play-start/seek/jog/stop — never again
  // during a long continuous pass. setInterval/Date.now() on the server
  // and the browser's Web Audio clock are two independently-ticking
  // clocks with different drift characteristics (GC pauses, event-loop
  // backpressure, OS scheduler jitter) — over a long enough playback
  // pass they WILL diverge, which is exactly what showed up as
  // misaligned audio vs. recorded motion data. Fix: periodically
  // resync the server's position from the browser's authoritative
  // Web Audio clock DURING playback too (every ~500ms, not every
  // animation frame — that would spam the WS connection at ~60/sec for
  // no benefit), not just at transport-state-change boundaries.
  let lastPositionSyncMs = 0;
  const POSITION_SYNC_INTERVAL_MS = 500;

  function startRaf() {
    function tick() {
      if (transportState.state !== 'playing' && transportState.state !== 'recording') return;
      const pos = AudioEngine.currentPosition();
      setPosition(pos);
      const nowMs = performance.now();
      if (nowMs - lastPositionSyncMs >= POSITION_SYNC_INTERVAL_MS) {
        lastPositionSyncMs = nowMs;
        Ws.send({ type: 'transport_position', position: pos });
      }
      // Tape-style progressive erasure: advance the erase boundary for
      // every track currently mid-pass to match the CURRENT playhead
      // position on every single animation frame — this is what makes
      // old data get replaced exactly as the head passes over it rather
      // than all at once at pass-start or only on sample arrival (CC
      // messages can arrive sparsely/in bursts; the playhead moves
      // continuously, so this call must be driven off the playhead, not
      // off 'recording_sample'). See applyProgressiveErasure() above.
      if (transportState.state === 'recording') applyProgressiveErasure(pos);
      // live mixer values from curve playback (for tracks not currently being recorded)
      for (const track of (project ? project.motionTracks : [])) {
        if (!track.showAsFader) continue;
        if (track.muted) continue; // muted motion tracks: inert, skip live mixer display too
        if (transportState.recordingTracks.includes(track.id)) continue; // live MIDI feed drives this one instead
        // Also skip a track whose on-screen fader the user is CURRENTLY
        // dragging with the mouse/touch, even if they haven't (yet, or
        // at all) armed+started a formal recording pass — fixes "if I
        // try to re-record an automation using the mouse on the on-
        // screen faders, the previous automation takes over the
        // control of the fader". Without this, this exact curve-
        // playback write wins every single animation frame over the
        // drag's own Mixer.setValue() call in mixer.js's moveTo(),
        // which (confirmed by direct measurement before this fix) meant
        // the fader never visually moved away from its pre-existing
        // curve value at all, not even momentarily, while Play was
        // running and the track wasn't in transportState.recordingTracks.
        if (Mixer.isDragging(track.id)) continue;
        const v = evaluateCurve(track.curve, pos);
        if (v !== null) Mixer.setValue(track.id, v, track.min, track.max);
      }
      rafId = requestAnimationFrame(tick);
    }
    lastPositionSyncMs = performance.now();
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
      setMidiStatus(`MIDI: ${inputs.length} input(s)`);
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
        setMidiStatus(`MIDI: ${names.join(', ') || 'no devices'}`);
      });
    } catch (e) {
      alert('Web MIDI request failed: ' + e.message);
      setMidiStatus('MIDI: blocked/unavailable', 'MIDI: blocked/unavailable — ' + e.message);
    }
  }

  // Sets the SHORT text shown on the topbar trigger button
  // (#midiStatus, inside #btnOpenMidiModal) plus a full-text tooltip
  // (title attribute) as a fallback, and ALSO writes the full text into
  // #midiStatusDetail inside the MIDI modal body, which has actual room
  // to wrap a long message. See CSS .details-summary-status's
  // max-width/ellipsis for the belt-and-suspenders truncation on the
  // button itself. If 'full' is omitted, short text is used for both.
  function setMidiStatus(shortText, full) {
    const fullText = full || shortText;
    el('midiStatus').textContent = shortText;
    el('midiStatus').title = fullText;
    const detail = el('midiStatusDetail');
    if (detail) detail.textContent = fullText;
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

  // ---- Audio output hardware mapping ("the server side should
  // identify the available audio output hardware, and allow the user
  // to map tracks to real available audio channels, so the service can
  // run the project with all the correct mappings for the motors, as
  // well as the audio") ----
  async function refreshAudioOutputDeviceList() {
    const sel = el('audioOutputDeviceSelect');
    try {
      const devices = await Api.listAudioOutputDevices();
      const current = project ? (project.audioOutput && project.audioOutput.deviceId) : sel.value;
      sel.innerHTML = '<option value="">— none selected —</option>' +
        devices.map((d) => d.managedBy
          // Owned by the desktop sound server: listed so it's not a mystery
          // where the card went, but not selectable (server refuses it too).
          ? `<option value="${d.id}" disabled>${escapeHtml(d.cardName)} — ${escapeHtml(d.deviceName)} (${d.id}, in use by ${escapeHtml(d.managedBy)})</option>`
          : `<option value="${d.id}">${escapeHtml(d.cardName)} — ${escapeHtml(d.deviceName)} (${d.id}, ${d.channels === null ? '? ch' : d.channels + 'ch'})</option>`).join('');
      sel.value = current || '';
      // A device that disappeared since the project was last saved
      // (unplugged) won't match any <option> — value silently resets
      // to "" in that case, which is the correct "can't play, nothing
      // selected" fallback rather than pretending it's still mapped.
    } catch (e) {
      sel.innerHTML = '<option value="">(failed to list devices)</option>';
    }
  }

  async function setProjectAudioOutput() {
    if (!project) return;
    const deviceId = el('audioOutputDeviceSelect').value || null;
    try {
      const result = await Api.setProjectAudioOutput(project.id, deviceId);
      project.audioOutput = result.audioOutput;
      project.audioTracks = result.audioTracks; // server may have cleared out-of-range outputChannel values on a device switch — see project-store.js's setAudioOutput()
      el('audioOutputStatus').textContent = deviceId ? `${result.audioOutput.channelCount} channels available` : '';
    } catch (e) {
      alert('Failed to set audio output device: ' + e.message);
      await refreshAudioOutputDeviceList(); // revert the dropdown to the actually-saved value
    }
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
    // addAudioTrack already seeds track.clips[0] server-side when a file
    // is provided at creation time (see project-store.js) — load that
    // one clip's buffer the same way loadAudioBuffers() does for every
    // other clip.
    for (const clip of track.clips || []) {
      const buf = await AudioEngine.loadClip(clip.id, track.id, `audio/${project.id}/${clip.fileName}`, clip.startTime);
      clip._peaks = Waveform.computePeaks(buf, 1200);
    }
    Timeline.setDuration(Math.max(AudioEngine.longestDuration(), 60));
    Timeline.render();
  }

  // "Place more than one file (segment) of audio on any single audio
  // track" — adds a NEW clip to an EXISTING track (as opposed to
  // addAudioTrack() above, which creates the track itself). Triggered
  // by a track head's "+ Add clip" button (see timeline.js's
  // renderAudioTrack(), which stashes window.__addClipToTrackId/
  // __addClipStartTime before opening the file picker — mirrors the
  // older window.__replaceAudioTrackId pattern already used for the
  // same "which track does this file-input selection belong to" problem).
  async function addClipToTrack(trackId, file, startTime) {
    const clip = await Api.addClip(project.id, trackId, { file, startTime });
    const track = project.audioTracks.find((t) => t.id === trackId);
    if (!track) return;
    if (!Array.isArray(track.clips)) track.clips = [];
    track.clips.push(clip);
    const buf = await AudioEngine.loadClip(clip.id, trackId, `audio/${project.id}/${clip.fileName}`, clip.startTime);
    clip._peaks = Waveform.computePeaks(buf, 1200);
    Timeline.setDuration(Math.max(AudioEngine.longestDuration(), 60));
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
    btn.disabled = count >= motionTrackLimit;
    btn.title = count >= motionTrackLimit ? `Max ${motionTrackLimit} motion tracks reached` : '';
  }

  function escapeHtml(s) { return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;'); }

  // ---- Wiring ----
  function wireUi() {
    el('btnNewProject').addEventListener('click', createNewProject);
    el('btnSaveProject').addEventListener('click', saveProject);
    el('btnRevertProject').addEventListener('click', revertProject);
    el('btnDeleteProject').addEventListener('click', deleteCurrentProject);
    el('btnExportProject').addEventListener('click', exportCurrentProject);
    el('btnImportProject').addEventListener('click', () => el('importProjectInput').click());
    el('importProjectInput').addEventListener('change', async (e) => {
      const file = e.target.files[0];
      e.target.value = ''; // allow re-importing the same file again without a reselect-no-op
      if (!file) return;
      await importProjectFile(file);
    });
    el('projectSelect').addEventListener('change', (e) => { if (e.target.value) loadProject(e.target.value); });

    el('btnAddAudioTrack').addEventListener('click', () => {
      window.__addClipToTrackId = null;
      el('audioFileInput').click();
    });
    el('btnAddMotionTrack').addEventListener('click', addMotionTrack);
    el('audioFileInput').addEventListener('change', async (e) => {
      const file = e.target.files[0];
      e.target.value = '';
      if (!file) return;
      if (window.__addClipToTrackId) {
        // "Place more than one file (segment) of audio on any single
        // audio track" — the + Add clip button (see timeline.js's
        // renderAudioTrack()) stashed which track + what startTime to
        // use before opening this same shared file picker.
        await addClipToTrack(window.__addClipToTrackId, file, window.__addClipStartTime || 0);
        window.__addClipToTrackId = null;
        window.__addClipStartTime = undefined;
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
    // Browser audio: per device, remembered across reloads.
    const browserAudioOn = localStorage.getItem('browserAudio') !== 'off';
    el('browserAudioToggle').checked = browserAudioOn;
    AudioEngine.setMuted(!browserAudioOn);
    el('browserAudioToggle').addEventListener('change', (e) => {
      localStorage.setItem('browserAudio', e.target.checked ? 'on' : 'off');
      AudioEngine.setMuted(!e.target.checked);
    });
    // Host audio: server-side and shared; the checkbox mirrors the server's
    // state via the 'host_audio' broadcast (sent on connect and on change).
    el('hostAudioToggle').addEventListener('change', (e) => {
      Ws.send({ type: 'set_host_audio', enabled: e.target.checked });
    });

    el('punchInInput').addEventListener('change', applyPunchFieldsToTimeline);
    el('punchOutInput').addEventListener('change', applyPunchFieldsToTimeline);
    el('btnClearPunch').addEventListener('click', () => {
      Timeline.clearPunchRange();
      el('punchInInput').value = '';
      el('punchOutInput').value = '';
    });

    el('btnMidiRequest').addEventListener('click', enableWebMidi);
    el('btnMidiRescan').addEventListener('click', () => {
      if (midiRequested) setMidiStatus(`MIDI: ${WebMidi.listInputNames().join(', ') || 'no devices'}`);
      else enableWebMidi();
    });

    document.addEventListener('keydown', handleKeydown);
    el('btnShortcuts').addEventListener('click', toggleShortcutsPopover);
    el('btnSelectAllPoints').addEventListener('click', () => Timeline.selectAll());
    el('btnClearSelection').addEventListener('click', () => Timeline.clearSelection());
    el('btnDeleteSelected').addEventListener('click', deleteSelectedPoints);
    el('btnZoomSelected').addEventListener('click', () => Timeline.zoomSelected());
    // Floating modal triggers/close — see openModal()/closeAllModals() above.
    el('btnOpenProjectModal').addEventListener('click', () => openModal('projectModal'));
    el('btnOpenMidiModal').addEventListener('click', () => openModal('midiModal'));
    el('btnOpenServiceModal').addEventListener('click', () => {
      openModal('serviceModal');
      refreshAudioOutputDeviceList();
    });
    el('modalBackdrop').addEventListener('click', closeAllModals);
    document.querySelectorAll('[data-close-modal]').forEach((btn) => btn.addEventListener('click', closeAllModals));
    // Touch-only "multi-select" toggle: iPads have no Shift/Ctrl key to
    // hold while tapping a second point to ADD it to the current
    // selection, so this on-screen button is the touch equivalent —
    // while active, subsequent taps-to-select on the timeline ADD to
    // the selection instead of replacing it, exactly like holding
    // Shift/Ctrl does for a mouse click. See timeline.js's
    // Timeline.isTouchMultiSelect()/setTouchMultiSelect() + the touch
    // tap-to-select handler in attachMotionMouseHandlers for where this
    // is consumed, and README "Touch multi-select toggle" for the
    // rationale.
    const multiSelectBtn = el('btnTouchMultiSelect');
    if (multiSelectBtn) {
      multiSelectBtn.addEventListener('click', () => {
        const next = !Timeline.isTouchMultiSelect();
        Timeline.setTouchMultiSelect(next);
        multiSelectBtn.classList.toggle('active', next);
        multiSelectBtn.textContent = next ? 'Multi-select: ON' : 'Multi-select';
      });
    }
    // Mixer faders act as a virtual MIDI controller (see mixer.js header
    // comment): wire it to the same project accessor + persistence path
    // timeline.js uses, and the exact same Ws.send({type:'midi_cc',...})
    // call enableWebMidi()'s real Web-MIDI path uses, so a dragged fader
    // is indistinguishable server-side from a real bound controller.
    Mixer.init({
      getProject: () => project,
      onChange: onTimelineChange,
      sendMidiCc: (msg) => Ws.send({ type: 'midi_cc', ...msg }),
    });

    el('btnSerialRefresh').addEventListener('click', refreshSerialPorts);
    el('btnSerialConnect').addEventListener('click', toggleSerialConnect);
    el('btnPlaybackServiceStart').addEventListener('click', startPlaybackService);
    el('btnPlaybackServiceStop').addEventListener('click', stopPlaybackService);
    el('audioOutputDeviceSelect').addEventListener('change', setProjectAudioOutput);

    Ws.on('transport', (msg) => { transportState = msg; });
    Ws.on('host_audio', (msg) => {
      el('hostAudioToggle').checked = !!msg.enabled;
      const status = el('hostAudioStatus');
      status.textContent = msg.error ? '⚠' : (msg.playing ? '♪' : '');
      status.title = msg.error || (msg.playing ? 'playing on host' : '');
      status.style.color = msg.error ? 'var(--danger, #e66)' : '';
    });
    // Another connected client (or this one, echoed back) changed a
    // track's armed/muted flag via set_track_flags. Reflect it into
    // THIS client's local project.motionTracks + re-render so two open
    // tabs on the same project never show divergent Rec/Enabled
    // checkbox state — see README "Multiple browser tabs" verification. The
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
      // render() above already refreshes the Enabled checkbox for free
      // now that it lives back on the track head (see "move the
      // Enabled checkbox from the modal back to the track") -- this
      // call is now only relevant if some OTHER field in the modal
      // ever depends on muted/armed in the future; kept as a harmless
      // no-op today rather than special-cased away.
      Timeline.refreshTrackEditModal(msg.trackId);
    });
    Ws.on('midi_learned', (msg) => {
      if (!project || msg.projectId !== project.id) return;
      const track = project.motionTracks.find((t) => t.id === msg.trackId);
      if (track) {
        track.midiBinding = msg.binding;
        learnArmedTrackId = null;
        Timeline.render();
        // The binding text + "Learn MIDI"/"Move a control…" button now
        // live inside the track-edit modal, OUTSIDE the track-row DOM
        // that Timeline.render() rebuilds above — so if that modal is
        // currently open for THIS track, it needs this explicit nudge
        // to show the newly-learned binding instead of sitting stale
        // until the user closes and reopens it.
        Timeline.refreshTrackEditModal(msg.trackId);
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
      // Lazily seed this track's pass record on its FIRST live sample —
      // takes a frozen snapshot of curve.points as they stood right now
      // (the "old tape") plus this pass's window bounds. windowStart
      // mirrors the server's rec.windowStart (punchIn for punch mode,
      // else wherever this pass's recording actually began — msg.t on
      // the very first sample is close enough for display purposes,
      // but we use the transport's own notion of the window via
      // transportState so a flat gap-fill sample at windowStart, which
      // arrives as msg.t === windowStart itself per the server's
      // gap-fill logic, lines up exactly). windowEnd is punchOut for
      // punch mode, or +Infinity for an open-ended full pass (erase
      // head just keeps advancing with the playhead until Stop/Pause).
      if (!recordingPass[track.id]) {
        const punchActive = transportState.punchIn !== null && transportState.punchIn !== undefined &&
          transportState.punchOut !== null && transportState.punchOut !== undefined;
        recordingPass[track.id] = {
          snapshot: (track.curve.points || []).map((p) => ({ ...p })),
          windowStart: punchActive ? transportState.punchIn : msg.t,
          windowEnd: punchActive ? transportState.punchOut : Infinity,
        };
        capturedSamples[track.id] = [];
      }
      capturedSamples[track.id].push({ t: msg.t, v: msg.v });
      // Immediate redraw for responsiveness on this exact sample, using
      // the LATEST known playhead position (startRaf()'s tick() also
      // calls this every animation frame so the erase boundary keeps
      // advancing smoothly between samples, not just on sample arrival).
      applyProgressiveErasure(transportState.position);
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
      // whether THIS pass is actually capturing anything. Also reset the
      // tape-style progressive-erasure bookkeeping (see recordingPass/
      // capturedSamples above) so the NEXT pass re-seeds a fresh
      // snapshot per track on its own first sample.
      recActivity = {};
      recordingPass = {};
      capturedSamples = {};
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

    Timeline.init({ getProject: () => project, changeCb: onTimelineChange, seekCb: onSeek, punchChangeCb: onPunchChange, selectionChangeCb: updateSelectionButtons, viewStateChangeCb: persistViewStateDebounced });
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
    recordingPass = {};
    capturedSamples = {};
    Timeline.render();
    disarmRecord();
  }

  async function init() {
    wireUi();
    MobileMenu.init();
    Ws.connect();
    try {
      const limits = await Api.getLimits();
      if (limits && typeof limits.motionTrackLimit === 'number') motionTrackLimit = limits.motionTrackLimit;
    } catch (e) {
      // Non-fatal — keep the 16 fallback declared above; updateAddMotion
      // TrackButton() still works correctly, just against the fallback
      // value until a retry (e.g. next page load) succeeds.
      console.error('failed to fetch /api/limits, using fallback motionTrackLimit', e);
    }
    await refreshProjectList();
    // "Maintain a consistent experience on page reload" — if a project
    // was open last time this browser loaded the app, reopen it
    // automatically instead of leaving the user back at the blank
    // "— select project —" state. Guarded against a stale id (the saved
    // project was since deleted, or this is a different server/dataset
    // entirely) by checking it's still actually present in the FRESH
    // list just fetched above — silently falls back to the pre-existing
    // "nothing selected" behavior rather than erroring, since this is
    // pure convenience, not a hard requirement.
    try {
      const lastProjectId = localStorage.getItem(LAST_OPEN_PROJECT_KEY);
      if (lastProjectId) {
        const stillExists = Array.from(el('projectSelect').options).some((o) => o.value === lastProjectId);
        if (stillExists) await loadProject(lastProjectId);
      }
    } catch (e) {
      console.error('failed to auto-reopen last project', e);
    }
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

  // DEBUG-ONLY read-only accessor (zero behavior change): lets an
  // external CDP-driven test/inspection harness read the live
  // project/transportState this module holds in its closure, without
  // needing a source hook per test. Mirrors the existing
  // window.__replaceAudioTrackId precedent of a narrow, explicitly-named
  // debug global rather than exposing the whole module. Never written
  // to by this module itself, never read by any production code path.
  window.__debugGetState = () => ({ project, transportState });

  window.addEventListener('DOMContentLoaded', init);
})();
