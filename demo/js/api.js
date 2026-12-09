// REST API client for the Servo Web DAW backend.
const Api = {
  // Real-time sync: every request carries this GUI's WS client id (so the
  // server can tag the project_changed broadcast it triggers), and app.js
  // holds back remote project updates while a change of ours is in flight.
  clientId: null,
  inflight: 0,
  onIdle: null,
  async _json(url, opts) {
    opts = { ...(opts || {}) };
    opts.headers = { ...(opts.headers || {}) };
    if (this.clientId) opts.headers['X-Client-Id'] = this.clientId;
    const mutating = opts.method && opts.method !== 'GET';
    if (mutating) this.inflight += 1;
    let res;
    try {
      res = await fetch(url, opts);
    } finally {
      if (mutating) {
        this.inflight -= 1;
        if (this.inflight === 0 && this.onIdle) setTimeout(() => this.onIdle(), 0);
      }
    }
    const text = await res.text();
    let data;
    try { data = text ? JSON.parse(text) : {}; } catch (e) { data = { raw: text }; }
    if (!res.ok) throw new Error((data && data.error) || `HTTP ${res.status}`);
    return data;
  },

  listProjects() { return this._json('/api/projects'); },
  createProject(name) {
    return this._json('/api/projects', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) });
  },
  getProject(id) { return this._json(`/api/projects/${id}`); },
  saveProject(doc) {
    return this._json(`/api/projects/${doc.id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(doc) });
  },
  deleteProject(id) { return this._json(`/api/projects/${id}`, { method: 'DELETE' }); },

  // "Export and Download the project as a project file, in a format
  // that can later be imported" -- export is NOT run through _json()
  // above (which assumes a JSON *body*, not a file download): fetch the
  // raw Response so app.js can read it as a Blob for the actual
  // save-to-disk step. Import goes through a real multipart file upload
  // (same FormData pattern as addClip/addAudioTrack below) rather than
  // a JSON body, since an exported bundle with embedded base64 audio
  // can be well beyond express.json()'s small body-size limit.
  async exportProject(id) {
    const res = await fetch(`/api/projects/${id}/export`);
    if (!res.ok) {
      const text = await res.text();
      let data; try { data = JSON.parse(text); } catch (e) { data = {}; }
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    return res.blob();
  },
  importProject(file) {
    const fd = new FormData();
    fd.append('file', file);
    return this._json('/api/projects/import', { method: 'POST', body: fd });
  },

  getLimits() { return this._json('/api/limits'); },

  saveSnapshot(id) { return this._json(`/api/projects/${id}/snapshot`, { method: 'POST' }); },
  snapshotStatus(id) { return this._json(`/api/projects/${id}/snapshot/status`); },
  revertToSnapshot(id) { return this._json(`/api/projects/${id}/revert`, { method: 'POST' }); },

  addAudioTrack(projectId, { name, color, file }) {
    const fd = new FormData();
    if (name) fd.append('name', name);
    if (color) fd.append('color', color);
    if (file) fd.append('file', file);
    return this._json(`/api/projects/${projectId}/audio-tracks`, { method: 'POST', body: fd });
  },
  replaceAudioTrackFile(projectId, trackId, file) {
    const fd = new FormData();
    fd.append('file', file);
    return this._json(`/api/projects/${projectId}/audio-tracks/${trackId}/replace`, { method: 'POST', body: fd });
  },
  patchAudioTrack(projectId, trackId, patch) {
    return this._json(`/api/projects/${projectId}/audio-tracks/${trackId}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch) });
  },
  deleteAudioTrack(projectId, trackId) {
    return this._json(`/api/projects/${projectId}/audio-tracks/${trackId}`, { method: 'DELETE' });
  },
  // "Place more than one file (segment) of audio on any single audio
  // track" / "move the waveforms to specific starting points" — the
  // three clip-level operations. See server/project-store.js's
  // migrateAudioTracksToClips() for the full data-model writeup.
  addClip(projectId, trackId, { file, startTime }) {
    const fd = new FormData();
    if (file) fd.append('file', file);
    if (startTime !== undefined) fd.append('startTime', String(startTime));
    return this._json(`/api/projects/${projectId}/audio-tracks/${trackId}/clips`, { method: 'POST', body: fd });
  },
  updateClip(projectId, trackId, clipId, patch) {
    return this._json(`/api/projects/${projectId}/audio-tracks/${trackId}/clips/${clipId}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch) });
  },
  deleteClip(projectId, trackId, clipId) {
    return this._json(`/api/projects/${projectId}/audio-tracks/${trackId}/clips/${clipId}`, { method: 'DELETE' });
  },
  // "Set ... the track" (clip info modal) — moves a clip from trackId to
  // the given destTrackId. See server's own route comment for why this
  // is a separate endpoint from updateClip() above.
  moveClip(projectId, trackId, clipId, destTrackId) {
    return this._json(`/api/projects/${projectId}/audio-tracks/${trackId}/clips/${clipId}/move`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ trackId: destTrackId }) });
  },
  // "An option to ... duplicate it" — targetTrackId optional, defaults
  // server-side to the same track as the original (see duplicateClip()
  // in project-store.js). startTime optional — "the new clip should be
  // placed after the existing one being duplicated": caller computes
  // original-start + decoded-duration and passes it through; server
  // falls back to directly-on-top if omitted.
  duplicateClip(projectId, trackId, clipId, targetTrackId, startTime) {
    const body = {};
    if (targetTrackId) body.trackId = targetTrackId;
    if (typeof startTime === 'number') body.startTime = startTime;
    return this._json(`/api/projects/${projectId}/audio-tracks/${trackId}/clips/${clipId}/duplicate`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  },
  // "Allow reordering the vertical stack [of] tracks" — field is
  // 'audioTracks' or 'motionTracks', order is the full new array of
  // track ids in the desired order. Shared PUT .../order route on the
  // server, see server/index.js + project-store.js's reorderTracks().
  reorderTracks(projectId, field, order) {
    return this._json(`/api/projects/${projectId}/${field}/order`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ order }) });
  },

  addMotionTrack(projectId, body) {
    return this._json(`/api/projects/${projectId}/motion-tracks`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
  },
  patchMotionTrack(projectId, trackId, patch) {
    return this._json(`/api/projects/${projectId}/motion-tracks/${trackId}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch) });
  },
  deleteMotionTrack(projectId, trackId) {
    return this._json(`/api/projects/${projectId}/motion-tracks/${trackId}`, { method: 'DELETE' });
  },

  // kind: 'audio' | 'motion'
  addMarker(projectId, kind, trackId, time, label) {
    return this._json(`/api/projects/${projectId}/${kind}-tracks/${trackId}/markers`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ time, label }) });
  },
  updateMarker(projectId, kind, trackId, markerId, patch) {
    return this._json(`/api/projects/${projectId}/${kind}-tracks/${trackId}/markers/${markerId}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch) });
  },
  deleteMarker(projectId, kind, trackId, markerId) {
    return this._json(`/api/projects/${projectId}/${kind}-tracks/${trackId}/markers/${markerId}`, { method: 'DELETE' });
  },

  addPoint(projectId, trackId, point) {
    return this._json(`/api/projects/${projectId}/motion-tracks/${trackId}/points`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(point) });
  },
  patchPoint(projectId, trackId, pointId, patch) {
    return this._json(`/api/projects/${projectId}/motion-tracks/${trackId}/points/${pointId}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch) });
  },
  deletePoint(projectId, trackId, pointId) {
    return this._json(`/api/projects/${projectId}/motion-tracks/${trackId}/points/${pointId}`, { method: 'DELETE' });
  },
  putCurve(projectId, trackId, curve) {
    return this._json(`/api/projects/${projectId}/motion-tracks/${trackId}/curve`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(curve) });
  },

  listSerialPorts() { return this._json('/api/serial/ports'); },
  serialConnect(path, projectId) { return this._json('/api/serial/connect', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path, projectId }) }); },
  serialDisconnect() { return this._json('/api/serial/disconnect', { method: 'POST' }); },
  serialStatus() { return this._json('/api/serial/status'); },

  midiLearnArm(projectId, trackId) {
    return this._json('/api/midi/learn/arm', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ projectId, trackId }) });
  },
  midiLearnCancel() { return this._json('/api/midi/learn/cancel', { method: 'POST' }); },

  startPlaybackService(projectId) { return this._json('/api/playback-service/start', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ projectId }) }); },
  stopPlaybackService() { return this._json('/api/playback-service/stop', { method: 'POST' }); },
  playbackServiceStatus() { return this._json('/api/playback-service/status'); },
  getControllerMap() { return this._json('/api/controller-map'); },
  putControllerMap(map) {
    return this._json('/api/controller-map', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(map) });
  },

  // "The server side should identify the available audio output
  // hardware, and allow the user to map tracks to real available audio
  // channels, so the service can run the project with all the correct
  // mappings for the motors, as well as the audio." See server/
  // audio-devices.js (real ALSA hardware enumeration) + server/
  // audio-player.js (the actual multichannel mix + playback, driven by
  // the headless playback-service).
  listAudioOutputDevices() { return this._json('/api/audio/output-devices'); },
  setProjectAudioOutput(projectId, deviceId) {
    return this._json(`/api/projects/${projectId}/audio-output`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ deviceId }) });
  },
  setAudioTrackChannel(projectId, trackId, channel) {
    return this._json(`/api/projects/${projectId}/audio-tracks/${trackId}/output-channel`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ channel }) });
  },
};
