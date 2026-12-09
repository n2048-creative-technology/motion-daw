// Demo-mode shim for GitHub Pages — there is no Node backend here, so
// this intercepts window.fetch for every /api/* call the real app
// makes and serves them from an in-memory copy of a baked-in sample
// project instead. Loaded BEFORE app.js/api.js/ws.js so every real
// fetch() call in those files transparently goes through this.
//
// Scope: this exists ONLY to let someone look around the UI with
// real-looking data -- browse the timeline, play back the placeholder
// audio, open modals, drag points -- without a server. It is NOT a
// faithful backend: writes persist only in memory for the current
// page load (reload resets to the baked-in demo project), and
// anything that fundamentally needs a server (MIDI-learn binding
// persistence across reload, serial/hardware output, the headless
// playback service) is stubbed to a harmless no-op/empty response
// rather than pretending to work. See README "Live demo" section.
(function () {
  // Auto-select the demo project on load, reusing app.js's EXISTING
  // "reopen last project" mechanism (LAST_OPEN_PROJECT_KEY in
  // localStorage, read by init()) rather than adding a second,
  // parallel auto-load path -- a demo visitor shouldn't have to pick
  // "Demo Project" from an otherwise-empty dropdown themselves.
  try { localStorage.setItem('webdaw.lastOpenProjectId', 'demo-project-001'); } catch (e) { /* ignore */ }

  let DEMO_PROJECT = null; // lazily cloned from the baked-in JSON on first load
  let activeFakeSocket = null; // the one live FakeWebSocket instance, for the binding-backfill PATCH hook below

  async function loadBakedProject() {
    if (DEMO_PROJECT) return DEMO_PROJECT;
    const res = await fetch('demo-project.json');
    DEMO_PROJECT = await res.json();
    return DEMO_PROJECT;
  }

  function clone(x) { return JSON.parse(JSON.stringify(x)); }
  function jsonResponse(body, status) {
    return new Response(JSON.stringify(body), {
      status: status || 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  // Relay tracks are on/off (0/1, 'step'), as the real server enforces
  // on every save — see normalizeRelayTrack/ccToTrackValue in server/curve.js.
  function isRelayTrack(track) {
    return !!(track && track.hardwareTarget && track.hardwareTarget.axis === 'relay');
  }
  function normalizeRelayTrack(track) {
    if (!isRelayTrack(track)) return;
    const min = Number.isFinite(track.min) ? track.min : 0;
    const max = Number.isFinite(track.max) ? track.max : 1;
    for (const p of track.curve.points) {
      p.v = p.v >= (min + max) / 2 ? 1 : 0;
      p.interp = 'step';
    }
    track.min = 0;
    track.max = 1;
  }
  function ccToTrackValue(rec, cc) {
    if (rec.relay) return cc >= 64 ? 1 : 0;
    return rec.min + (cc / 127) * (rec.max - rec.min);
  }

  function findMotionTrack(doc, id) {
    const t = doc.motionTracks.find((t) => t.id === id);
    if (!t) throw new Error('motion track not found');
    return t;
  }
  function findAudioTrack(doc, id) {
    const t = doc.audioTracks.find((t) => t.id === id);
    if (!t) throw new Error('audio track not found');
    return t;
  }

  const realFetch = window.fetch.bind(window);

  window.fetch = async function demoFetch(input, init) {
    const url = typeof input === 'string' ? input : input.url;
    // Only intercept same-origin /api/* calls; everything else (the
    // demo-project.json bootstrap fetch above, and audio file fetches
    // under audio/<id>/<file>) goes straight through to the real
    // fetch() against this static site's own files.
    if (!url.startsWith('/api/') && !url.includes('/api/')) {
      return realFetch(input, init);
    }

    const method = (init && init.method) || 'GET';
    const path = url.replace(/^.*\/api\//, '/api/').split('?')[0];
    const body = init && init.body && typeof init.body === 'string' ? JSON.parse(init.body) : null;
    const doc = await loadBakedProject();

    try {
      if (path === '/api/limits') return jsonResponse({ motionTrackLimit: 16 });
      // MIDI Map: kept in this browser only (no server behind the demo).
      if (path === '/api/controller-map') {
        if (method === 'PUT') {
          localStorage.setItem('demoControllerMap', JSON.stringify(body || { mappings: {} }));
          return jsonResponse(body || { mappings: {} });
        }
        try { return jsonResponse(JSON.parse(localStorage.getItem('demoControllerMap')) || { mappings: {} }); }
        catch (e) { return jsonResponse({ mappings: {} }); }
      }
      if (path === '/api/projects' && method === 'GET') {
        return jsonResponse([{ id: doc.id, name: doc.name }]);
      }
      if (path === '/api/projects' && method === 'POST') {
        // "New Project" in demo mode: harmless no-op that just hands
        // back the SAME demo project rather than fabricating a second
        // one with no audio/curves behind it.
        return jsonResponse(doc);
      }
      const projectMatch = path.match(/^\/api\/projects\/([^/]+)$/);
      if (projectMatch && method === 'GET') return jsonResponse(doc);
      if (projectMatch && method === 'DELETE') return jsonResponse({ ok: true });

      if (path.match(/^\/api\/projects\/[^/]+\/snapshot\/status$/)) {
        return jsonResponse({ hasSnapshot: false });
      }
      if (path.match(/^\/api\/projects\/[^/]+\/snapshot$/) && method === 'POST') {
        return jsonResponse({ ok: true, snapshotAt: new Date().toISOString() });
      }

      // ---- Motion track point/curve editing -- genuinely mutate the
      // in-memory doc so dragging/adding/deleting points in the demo
      // visibly works for the rest of this page load. ----
      const pointsMatch = path.match(/^\/api\/projects\/[^/]+\/motion-tracks\/([^/]+)\/points$/);
      if (pointsMatch && method === 'POST') {
        const track = findMotionTrack(doc, pointsMatch[1]);
        const point = { id: 'demo_' + Math.random().toString(36).slice(2), t: Number(body.t), v: Number(body.v), interp: body.interp || 'linear' };
        track.curve.points.push(point);
        track.curve.points.sort((a, b) => a.t - b.t);
        normalizeRelayTrack(track);
        return jsonResponse(point);
      }
      const pointIdMatch = path.match(/^\/api\/projects\/[^/]+\/motion-tracks\/([^/]+)\/points\/([^/]+)$/);
      if (pointIdMatch && method === 'PATCH') {
        const track = findMotionTrack(doc, pointIdMatch[1]);
        const point = track.curve.points.find((p) => p.id === pointIdMatch[2]);
        if (!point) return jsonResponse({ error: 'point not found' }, 404);
        if (body.t !== undefined) point.t = Number(body.t);
        if (body.v !== undefined) point.v = Number(body.v);
        if (body.interp !== undefined) point.interp = body.interp;
        track.curve.points.sort((a, b) => a.t - b.t);
        normalizeRelayTrack(track);
        return jsonResponse(point);
      }
      if (pointIdMatch && method === 'DELETE') {
        const track = findMotionTrack(doc, pointIdMatch[1]);
        track.curve.points = track.curve.points.filter((p) => p.id !== pointIdMatch[2]);
        return jsonResponse({ ok: true });
      }
      const curveMatch = path.match(/^\/api\/projects\/[^/]+\/motion-tracks\/([^/]+)\/curve$/);
      if (curveMatch && method === 'PUT') {
        const track = findMotionTrack(doc, curveMatch[1]);
        track.curve.points = (body.points || []).slice().sort((a, b) => a.t - b.t);
        normalizeRelayTrack(track);
        return jsonResponse(track.curve);
      }

      // ---- Motion track field edits (name/color/min/max/armed/muted/
      // hardwareTarget/midiBinding) ----
      const motionTrackMatch = path.match(/^\/api\/projects\/[^/]+\/motion-tracks\/([^/]+)$/);
      if (motionTrackMatch && method === 'PATCH') {
        const track = findMotionTrack(doc, motionTrackMatch[1]);
        Object.assign(track, body);
        normalizeRelayTrack(track);
        // Back-fill an already-active recorder's binding the MOMENT it's
        // assigned (mirrors the real server's own PATCH-time back-fill —
        // see server/index.js's comment on this) — otherwise a track
        // armed BEFORE its very first fader drag (which is when a
        // binding gets created at all, see mixer.js's ensureBinding())
        // would silently capture nothing for the rest of that pass.
        if (body.midiBinding && activeFakeSocket) {
          const rec = activeFakeSocket._transport.activeRecorders.get(track.id);
          if (rec) rec.binding = body.midiBinding;
        }
        return jsonResponse(track);
      }
      if (motionTrackMatch && method === 'DELETE') {
        doc.motionTracks = doc.motionTracks.filter((t) => t.id !== motionTrackMatch[1]);
        return jsonResponse({ ok: true });
      }
      if (path.match(/^\/api\/projects\/[^/]+\/motion-tracks$/) && method === 'POST') {
        const track = {
          id: 'demo_motion_' + Math.random().toString(36).slice(2),
          name: body.name || 'New motion track', color: body.color || '#8b909c',
          min: typeof body.min === 'number' ? body.min : 0, max: typeof body.max === 'number' ? body.max : 180,
          markers: [], midiBinding: null, showAsFader: true, hardwareTarget: null,
          armed: false, muted: false, curve: { points: [], defaultInterp: 'linear' },
        };
        doc.motionTracks.push(track);
        return jsonResponse(track);
      }

      // ---- Audio track/clip edits -- startTime/move/color/name only;
      // uploading a NEW audio file isn't supported in demo mode (no
      // server to store it) -- see the addClip/addAudioTrack handling
      // below, which politely declines with a clear error instead of
      // silently doing nothing. ----
      const audioTrackMatch = path.match(/^\/api\/projects\/[^/]+\/audio-tracks\/([^/]+)$/);
      if (audioTrackMatch && method === 'PATCH') {
        const track = findAudioTrack(doc, audioTrackMatch[1]);
        Object.assign(track, body);
        return jsonResponse(track);
      }
      if (audioTrackMatch && method === 'DELETE') {
        doc.audioTracks = doc.audioTracks.filter((t) => t.id !== audioTrackMatch[1]);
        return jsonResponse({ ok: true });
      }
      const clipMatch = path.match(/^\/api\/projects\/[^/]+\/audio-tracks\/([^/]+)\/clips\/([^/]+)$/);
      if (clipMatch && method === 'PATCH') {
        const track = findAudioTrack(doc, clipMatch[1]);
        const clip = track.clips.find((c) => c.id === clipMatch[2]);
        if (!clip) return jsonResponse({ error: 'clip not found' }, 404);
        if (body.startTime !== undefined) clip.startTime = Number(body.startTime);
        return jsonResponse(clip);
      }
      if (clipMatch && method === 'DELETE') {
        const track = findAudioTrack(doc, clipMatch[1]);
        track.clips = track.clips.filter((c) => c.id !== clipMatch[2]);
        return jsonResponse({ ok: true });
      }
      // "An option to ... duplicate it" -- the demo has no server to
      // copy an audio FILE, but it doesn't need one: duplicating just
      // reuses the SAME fileName (the placeholder tone itself is
      // identical either way, and AudioEngine.loadClip() re-fetches
      // that same static file for the new clip id, exactly like a real
      // second file would behave from the browser's point of view).
      const clipDuplicateMatch = path.match(/^\/api\/projects\/[^/]+\/audio-tracks\/([^/]+)\/clips\/([^/]+)\/duplicate$/);
      if (clipDuplicateMatch && method === 'POST') {
        const srcTrack = findAudioTrack(doc, clipDuplicateMatch[1]);
        const srcClip = srcTrack.clips.find((c) => c.id === clipDuplicateMatch[2]);
        if (!srcClip) return jsonResponse({ error: 'clip not found' }, 404);
        const destTrackId = body.trackId || clipDuplicateMatch[1];
        const destTrack = findAudioTrack(doc, destTrackId);
        const newClip = {
          id: 'demo_clip_' + Math.random().toString(36).slice(2),
          fileName: srcClip.fileName,
          filePath: srcClip.filePath,
          startTime: typeof body.startTime === 'number' ? body.startTime : srcClip.startTime,
        };
        destTrack.clips.push(newClip);
        return jsonResponse(newClip);
      }
      if (path.match(/\/audio-tracks(\/[^/]+\/clips)?$/) && method === 'POST') {
        return jsonResponse({ error: 'Adding new audio files isn\'t available in this static demo (no server to store them). Try the real app — see the README for how to run it locally.' }, 400);
      }
      const orderMatch = path.match(/^\/api\/projects\/[^/]+\/(audioTracks|motionTracks)\/order$/);
      if (orderMatch && method === 'PUT') {
        const field = orderMatch[1];
        const order = body.order || [];
        doc[field].sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
        return jsonResponse(doc[field]);
      }

      // ---- Markers on audio and motion tracks (same shape as the server) ----
      const markerMatch = path.match(/^\/api\/projects\/[^/]+\/(audio|motion)-tracks\/([^/]+)\/markers(?:\/([^/]+))?$/);
      if (markerMatch) {
        const [, kind, trackId, markerId] = markerMatch;
        const track = (kind === 'audio' ? doc.audioTracks : doc.motionTracks).find((t) => t.id === trackId);
        if (!track) return jsonResponse({ error: 'track not found' }, 404);
        if (!Array.isArray(track.markers)) track.markers = [];
        const fields = (partial) => {
          const out = {};
          if (body && (body.time !== undefined || !partial)) {
            const t = Number(body.time);
            if (!Number.isFinite(t) || t < 0) throw new Error('marker time must be a number of seconds ≥ 0');
            out.time = t;
          }
          if (body && (body.label !== undefined || !partial)) out.label = String(body.label || '').slice(0, 80);
          return out;
        };
        if (!markerId && method === 'POST') {
          const marker = { id: 'demo_mk_' + Math.random().toString(36).slice(2), ...fields(false) };
          track.markers.push(marker);
          return jsonResponse(marker);
        }
        const marker = track.markers.find((m) => m.id === markerId);
        if (markerId && method === 'PATCH') {
          if (!marker) return jsonResponse({ error: 'marker not found' }, 404);
          Object.assign(marker, fields(true));
          return jsonResponse(marker);
        }
        if (markerId && method === 'DELETE') {
          track.markers = track.markers.filter((m) => m.id !== markerId);
          return jsonResponse({ ok: true });
        }
      }

      // Moving a clip to another audio track.
      const clipMoveMatch = path.match(/^\/api\/projects\/[^/]+\/audio-tracks\/([^/]+)\/clips\/([^/]+)\/move$/);
      if (clipMoveMatch && method === 'POST') {
        const src = findAudioTrack(doc, clipMoveMatch[1]);
        const clip = src.clips.find((c) => c.id === clipMoveMatch[2]);
        if (!clip) return jsonResponse({ error: 'clip not found' }, 404);
        const dest = findAudioTrack(doc, body.trackId);
        src.clips = src.clips.filter((c) => c !== clip);
        dest.clips.push(clip);
        return jsonResponse(clip);
      }

      // ---- Audio output: a static page has only "This browser" ----
      if (path === '/api/audio/output-devices') return jsonResponse([]);
      if (path.match(/^\/api\/projects\/[^/]+\/audio-output$/) && method === 'PUT') {
        if (body && body.deviceId) return jsonResponse({ error: 'Server audio outputs need the real server — the demo plays in this browser.' }, 400);
        doc.audioOutput = null;
        return jsonResponse({ audioOutput: null, audioTracks: doc.audioTracks });
      }
      const outChMatch = path.match(/^\/api\/projects\/[^/]+\/audio-tracks\/([^/]+)\/output-channel$/);
      if (outChMatch && method === 'PUT') {
        const track = findAudioTrack(doc, outChMatch[1]);
        track.outputChannel = body && body.channel != null ? Number(body.channel) : null;
        return jsonResponse(track);
      }

      // ---- Things that genuinely need a server: politely stubbed ----
      if (path.match(/^\/api\/serial\//)) {
        if (path.endsWith('/ports')) return jsonResponse([]);
        if (path.endsWith('/status')) return jsonResponse({ connected: false, path: null, masterAnswering: null, nodes: [] });
        return jsonResponse({ ok: false, error: 'No real hardware in this static demo.' }, 400);
      }
      if (path.match(/^\/api\/midi\/learn\//)) {
        return jsonResponse({ ok: true }); // MIDI learn itself is client-side (Web MIDI API); this just no-ops the server-side arm call
      }
      if (path.match(/^\/api\/playback-service\//)) {
        if (path.endsWith('/status')) return jsonResponse({ running: false });
        return jsonResponse({ error: 'The headless playback service needs a real server.' }, 400);
      }

      // Unhandled -- fail loudly in the console rather than silently
      // pretending to succeed, so a gap in this shim is easy to spot.
      console.warn('[demo-shim] unhandled API call, returning 501:', method, path);
      return jsonResponse({ error: 'Not available in the static demo' }, 501);
    } catch (e) {
      return jsonResponse({ error: e.message }, 400);
    }
  };

  // -------------------------------------------------------------------
  // FAKE WEBSOCKET SERVER -- ws.js opens a real `new WebSocket(...)`,
  // which has nothing to connect to here and just fails/retries forever
  // (harmless, but means transport sync, MIDI-CC recording capture, and
  // clip duplication's sibling feature -- live point recording -- never
  // actually ran in the demo). This replaces the WebSocket constructor
  // with a fake that never touches the network and instead runs a
  // trimmed port of server/index.js's own transport + recording state
  // machine (arm/play/pause/stop, 30/sec-equivalent capture, tape-style
  // splice-on-finalize) entirely in this tab, replying on the same
  // event-listener interface ws.js already expects. Everything else
  // (serial output, multi-tab sync, the headless playback service) is
  // correctly absent, same as the real server minus hardware.
  // -------------------------------------------------------------------
  function evaluateCurve(curve, t) {
    const pts = (curve.points || []).slice().sort((a, b) => a.t - b.t);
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
  function splicePoints(existing, fresh, punchIn, actualEnd) {
    const before = (existing || []).filter((p) => p.t < punchIn);
    const after = (existing || []).filter((p) => p.t >= actualEnd);
    return [...before, ...fresh, ...after].sort((a, b) => a.t - b.t);
  }

  const DEMO_CLIENT_ID = 'demo-tab';

  class FakeWebSocket {
    constructor() {
      this._listeners = { open: [], close: [], message: [] };
      this.readyState = 1; // OPEN, immediately -- no real handshake needed
      this._transport = { state: 'stopped', position: 0, playStartedAtMs: null, punchIn: null, punchOut: null, preroll: 2, activeRecorders: new Map(), trackFlags: new Map() };
      this._lastKnownMidi = new Map();
      activeFakeSocket = this; // see the PATCH-time binding-backfill hook above
      // Fire 'open' on the next microtask, matching real WebSocket's
      // async-even-when-instant connection semantics (ws.js's connect()
      // wires its 'open'/'message' listeners right after constructing,
      // synchronously -- firing truly synchronously here would run
      // before those listeners exist).
      // Then greet like the server does: the app waits (up to 2 s) for this
      // hello before loading a project.
      Promise.resolve().then(() => {
        this._emit('open');
        this._send({ type: 'hello', clientId: DEMO_CLIENT_ID, transport: this._publicTransportState(), playbackService: { running: false }, faders: [], hwNodes: { connected: false, path: null, masterAnswering: null, nodes: [] } });
      });
    }
    addEventListener(type, fn) { (this._listeners[type] = this._listeners[type] || []).push(fn); }
    _emit(type, detail) { (this._listeners[type] || []).forEach((fn) => fn(detail)); }
    _send(obj) { this._emit('message', { data: JSON.stringify(obj) }); } // server -> client
    send(data) { // client -> server (ws.js's Ws.send())
      let msg; try { msg = JSON.parse(data); } catch (e) { return; }
      this._handle(msg);
    }
    _doc() { return DEMO_PROJECT; }
    _publicTransportState() {
      const t = this._transport;
      return { projectId: t.projectId, clockOwner: DEMO_CLIENT_ID, state: t.state, position: t.position, recordingTracks: [...t.activeRecorders.keys()], punchIn: t.punchIn, punchOut: t.punchOut, preroll: t.preroll };
    }
    _bindingKey(b) { return b ? `${b.device}||${b.channel}||${b.controller}` : ''; }
    _finalizeRecorders() {
      const t = this._transport;
      if (t.activeRecorders.size === 0) return;
      const doc = this._doc();
      const punchActive = t.punchIn !== null && t.punchOut !== null;
      if (doc) {
        for (const rec of t.activeRecorders.values()) {
          if (rec.samples.length === 0) continue;
          const points = rec.samples.map((s, i) => ({ id: `demo_rp_${i}_${Math.round(s.t * 1000)}`, t: s.t, v: s.v, interp: rec.relay ? 'step' : 'linear' }));
          const lastSampleT = rec.samples[rec.samples.length - 1].t;
          const actualEnd = punchActive ? Math.min(Math.max(lastSampleT, rec.windowStart), t.punchOut) : lastSampleT;
          const track = doc.motionTracks.find((tr) => tr.id === rec.trackId);
          if (track) track.curve.points = splicePoints(track.curve.points, points, rec.windowStart, actualEnd);
        }
        this._send({ type: 'recording_finalized', projectId: doc.id });
      }
      t.activeRecorders.clear();
      t.punchIn = null;
      t.punchOut = null;
    }
    _handle(msg) {
      const t = this._transport;
      switch (msg.type) {
        case 'select_project': {
          t.projectId = msg.projectId;
          const doc = this._doc();
          if (doc) for (const track of doc.motionTracks || []) {
            if (!t.trackFlags.has(track.id)) t.trackFlags.set(track.id, { armed: !!track.armed, muted: !!track.muted });
          }
          this._send({ type: 'transport', ...this._publicTransportState() });
          break;
        }
        case 'set_track_flags': {
          if (typeof msg.trackId !== 'string') break;
          const prev = t.trackFlags.get(msg.trackId) || { armed: false, muted: false };
          const next = { armed: typeof msg.armed === 'boolean' ? msg.armed : prev.armed, muted: typeof msg.muted === 'boolean' ? msg.muted : prev.muted };
          t.trackFlags.set(msg.trackId, next);
          if (!next.armed) t.activeRecorders.delete(msg.trackId);
          this._send({ type: 'track_flags', trackId: msg.trackId, armed: next.armed, muted: next.muted });
          break;
        }
        case 'transport_position': {
          t.position = msg.position;
          t.playStartedAtMs = Date.now();
          break;
        }
        case 'play': {
          t.state = t.activeRecorders.size > 0 ? 'recording' : 'playing';
          t.playStartedAtMs = Date.now();
          if (t.state === 'recording') {
            const doc = this._doc();
            const punchActive = t.punchIn !== null && t.punchOut !== null;
            for (const rec of t.activeRecorders.values()) {
              rec.seeded = false;
              rec.windowStart = punchActive ? t.punchIn : t.position;
              const lastRaw = this._lastKnownMidi.get(this._bindingKey(rec.binding));
              if (typeof lastRaw === 'number') {
                rec.gapFillValue = ccToTrackValue(rec, lastRaw);
              } else {
                const track = doc && doc.motionTracks.find((tr) => tr.id === rec.trackId);
                const fallback = track ? evaluateCurve(track.curve, rec.windowStart) : null;
                rec.gapFillValue = fallback !== null && fallback !== undefined ? fallback : rec.min;
              }
            }
          }
          this._send({ type: 'transport', ...this._publicTransportState() });
          break;
        }
        case 'pause': {
          this._finalizeRecorders();
          t.position = msg.position !== undefined ? msg.position : t.position;
          t.state = 'paused';
          this._send({ type: 'transport', ...this._publicTransportState() });
          break;
        }
        case 'stop': {
          this._finalizeRecorders();
          t.position = msg.position !== undefined ? msg.position : t.position;
          t.state = 'stopped';
          this._send({ type: 'transport', ...this._publicTransportState() });
          break;
        }
        case 'goto_start': { t.position = 0; this._send({ type: 'transport', ...this._publicTransportState() }); break; }
        case 'goto_end': { t.position = msg.end || t.position; this._send({ type: 'transport', ...this._publicTransportState() }); break; }
        case 'arm_record': {
          const doc = this._doc();
          t.activeRecorders.clear();
          t.punchIn = typeof msg.punchIn === 'number' ? msg.punchIn : null;
          t.punchOut = typeof msg.punchOut === 'number' ? msg.punchOut : null;
          if (typeof msg.preroll === 'number' && msg.preroll >= 0) t.preroll = msg.preroll;
          if (doc) {
            const trackIdSet = Array.isArray(msg.trackIds) ? new Set(msg.trackIds) : null;
            const candidates = doc.motionTracks.filter((tr) => {
              const flags = t.trackFlags.get(tr.id);
              if (flags) return flags.armed;
              return trackIdSet ? trackIdSet.has(tr.id) : false;
            });
            for (const track of candidates) {
              t.activeRecorders.set(track.id, { trackId: track.id, binding: track.midiBinding || null, min: track.min, max: track.max, relay: isRelayTrack(track), samples: [], lastAcceptedAtMs: null, lastAcceptedValue: null, liveValue: null });
            }
          }
          this._send({ type: 'armed', tracks: [...t.activeRecorders.keys()], punchIn: t.punchIn, punchOut: t.punchOut, preroll: t.preroll });
          break;
        }
        case 'disarm_record': {
          t.activeRecorders.clear();
          t.punchIn = null;
          t.punchOut = null;
          this._send({ type: 'armed', tracks: [], punchIn: null, punchOut: null, preroll: t.preroll });
          break;
        }
        case 'midi_cc': {
          this._send({ type: 'midi_cc', device: msg.device, channel: msg.channel, controller: msg.controller, value: msg.value });
          this._lastKnownMidi.set(this._bindingKey(msg), msg.value);
          const nowMs = Date.now();
          const SAMPLE_INTERVAL_MS = 1000 / 30; // matches the real server's capture-rate cap
          const tNow = t.position + (nowMs - (t.playStartedAtMs || nowMs)) / 1000;
          const punchActive = t.punchIn !== null && t.punchOut !== null;
          const withinPunch = !punchActive || (tNow >= t.punchIn && tNow < t.punchOut);
          for (const rec of t.activeRecorders.values()) {
            if (!rec.binding || rec.binding.device !== msg.device || rec.binding.channel !== msg.channel || rec.binding.controller !== msg.controller) continue;
            if (!withinPunch) continue;
            const flags = t.trackFlags.get(rec.trackId);
            if (flags && flags.muted) continue;
            if (rec.lastAcceptedAtMs !== null && (nowMs - rec.lastAcceptedAtMs) < SAMPLE_INTERVAL_MS) continue;
            const value = ccToTrackValue(rec, msg.value);
            if (typeof rec.lastAcceptedValue === 'number' && value === rec.lastAcceptedValue) continue;
            if (!rec.seeded) {
              rec.seeded = true;
              if (typeof rec.windowStart === 'number' && tNow > rec.windowStart) {
                const held = rec.gapFillValue !== null && rec.gapFillValue !== undefined ? rec.gapFillValue : value;
                rec.samples.push({ t: rec.windowStart, v: held });
                rec.liveValue = held;
                this._send({ type: 'recording_sample', trackId: rec.trackId, t: rec.windowStart, v: held });
              }
            }
            rec.samples.push({ t: tNow, v: value });
            rec.lastAcceptedAtMs = nowMs;
            rec.lastAcceptedValue = value;
            rec.liveValue = value;
            this._send({ type: 'recording_sample', trackId: rec.trackId, t: tNow, v: value });
          }
          break;
        }
        default: break;
      }
    }
    close() { /* no-op: nothing real to tear down */ }
  }

  window.WebSocket = FakeWebSocket;
})();
