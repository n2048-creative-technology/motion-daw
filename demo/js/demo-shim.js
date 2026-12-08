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
        return jsonResponse(track.curve);
      }

      // ---- Motion track field edits (name/color/min/max/armed/muted/
      // hardwareTarget/midiBinding) ----
      const motionTrackMatch = path.match(/^\/api\/projects\/[^/]+\/motion-tracks\/([^/]+)$/);
      if (motionTrackMatch && method === 'PATCH') {
        const track = findMotionTrack(doc, motionTrackMatch[1]);
        Object.assign(track, body);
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

      // ---- Things that genuinely need a server: politely stubbed ----
      if (path.match(/^\/api\/serial\//)) {
        if (path.endsWith('/ports')) return jsonResponse([]);
        if (path.endsWith('/status')) return jsonResponse({ connected: false, path: null, nodes: [] });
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
})();
