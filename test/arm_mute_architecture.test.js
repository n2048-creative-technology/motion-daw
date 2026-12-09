'use strict';
/**
 * Exhaustive verification of the in-memory trackFlags architecture
 * (transport.trackFlags as the single authoritative holder of
 * armed/muted state for recording purposes) — see README section
 * "Recording-arm/mute state architecture" for the design this verifies.
 *
 * Run standalone (not via the live production server):
 *   PORT=7899 node test/arm_mute_architecture.test.js
 *
 * Starts its own server instance on PORT (default 7899, override via env
 * so it never collides with the production instance on 7890), drives it
 * over real WebSocket connections (server/index.js's own 'ws' server),
 * and tears it down at the end. No real serial hardware required — a
 * fake port object is substituted into the exported `serialLink` so
 * generated move commands can be inspected directly.
 */
process.env.PORT = process.env.PORT || '7899';
process.env.HTTPS_PORT = process.env.HTTPS_PORT || '7898'; // avoid colliding with prod's 7891 too
// keep test projects out of the real projects/ folder
process.env.PROJECTS_DIR = process.env.PROJECTS_DIR || require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'webdaw-test-'));
const assert = require('assert');
const WebSocket = require('ws');
const store = require('../server/project-store');

let failed = 0;
let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log('PASS:', name);
    passed++;
  } catch (e) {
    console.error('FAIL:', name, '-', e.message);
    console.error(e.stack);
    failed++;
  }
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function connectWs() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${process.env.PORT}/ws`);
    const inbox = [];
    ws.on('message', (raw) => {
      try { inbox.push(JSON.parse(raw.toString())); } catch (e) { /* ignore */ }
    });
    ws.once('open', () => resolve({ ws, inbox }));
    ws.once('error', reject);
  });
}

function send(conn, msg) {
  conn.ws.send(JSON.stringify(msg));
}

/** Wait until `pred(conn.inbox)` is true, or timeout. */
async function waitFor(conn, pred, timeoutMs = 2000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (pred(conn.inbox)) return true;
    await sleep(5);
  }
  return false;
}

function latestOfType(inbox, type) {
  for (let i = inbox.length - 1; i >= 0; i--) if (inbox[i].type === type) return inbox[i];
  return null;
}

async function main() {
  // eslint-disable-next-line global-require
  const { transport, serialLink } = require('../server/index');

  // Fake serial port: records every write, reports isOpen === true.
  const serialWrites = [];
  serialLink.path = 'FAKE';
  serialLink.port = {
    isOpen: true,
    write: (buf) => { serialWrites.push(JSON.parse(buf.toString().trim())); },
  };

  function lastWriteForNode(nodeId) {
    for (let i = serialWrites.length - 1; i >= 0; i--) {
      if (serialWrites[i].node === nodeId) return serialWrites[i];
    }
    return null;
  }

  // ---- Fixture project: 3 motion tracks, each armed+bound, each
  // targeting a distinct hardware node/axis so move-commands are
  // unambiguous per track. ----
  function freshProject() {
    const doc = store.createProject('ARCH_TEST_' + Date.now());
    // createProject() seeds 8 "Fader N" tracks; use the first 3 as A/B/C.
    const [a, b, c] = doc.motionTracks;
    a.name = 'A'; a.midiBinding = { device: 'TestDev', channel: 0, controller: 10 }; a.min = 0; a.max = 100; a.hardwareTarget = { nodeId: 1, axis: 'x' };
    b.name = 'B'; b.midiBinding = { device: 'TestDev', channel: 0, controller: 11 }; b.min = 0; b.max = 100; b.hardwareTarget = { nodeId: 2, axis: 'x' };
    c.name = 'C'; c.midiBinding = { device: 'TestDev', channel: 0, controller: 12 }; c.min = 0; c.max = 100; c.hardwareTarget = { nodeId: 3, axis: 'x' };
    store.saveProject(doc);
    return doc;
  }

  function cc(conn, controller, value) {
    send(conn, { type: 'midi_cc', device: 'TestDev', channel: 0, controller, value });
  }

  // All fixture tracks use min:0, max:100 — mirrors handleIncomingMidiCc's
  // `rec.min + (msg.value/127) * (rec.max - rec.min)` scaling, so tests
  // can assert against the SAME scaled value that actually lands in
  // curve.points (raw CC 0-127 is NOT what gets stored).
  function scaled(rawCcValue) { return 0 + (rawCcValue / 127) * (100 - 0); }

  // =====================================================================
  await test('H1-regen: toggle armed via set_track_flags then IMMEDIATE arm_record, 20x tight loop, zero delay', async () => {
    const doc = freshProject();
    const conn = await connectWs();
    send(conn, { type: 'select_project', projectId: doc.id });
    await sleep(20);

    const trackA = doc.motionTracks[0];
    for (let i = 0; i < 20; i++) {
      // Ensure starting state is explicitly un-armed so each iteration is a real transition.
      transport.trackFlags.set(trackA.id, { armed: false, muted: false });
      transport.activeRecorders.clear();
      // Zero-delay back-to-back sends, exactly like a real client firing
      // set_track_flags then arm_record with no awaited gap between them.
      send(conn, { type: 'set_track_flags', trackId: trackA.id, armed: true });
      send(conn, { type: 'arm_record', trackIds: [trackA.id] });
      // Give the event loop one tick to process both messages (they're
      // processed strictly in send order on a single connection; this
      // sleep is just to let the async WS message plumbing flush, not
      // to "win" any race).
      await sleep(2);
      assert.ok(transport.activeRecorders.has(trackA.id), `iteration ${i}: track A should be armed after set_track_flags+arm_record with zero delay`);
    }
    conn.ws.close();
  });

  // =====================================================================
  await test('H3 regen: back-to-back recording passes do not bleed samples across passes', async () => {
    const doc = freshProject();
    const conn = await connectWs();
    send(conn, { type: 'select_project', projectId: doc.id });
    await sleep(20);
    const trackA = doc.motionTracks[0];
    send(conn, { type: 'set_track_flags', trackId: trackA.id, armed: true });
    await sleep(10);

    // Pass 1
    send(conn, { type: 'arm_record', trackIds: [trackA.id] });
    send(conn, { type: 'transport_position', position: 0 });
    send(conn, { type: 'play' });
    await sleep(10);
    cc(conn, 10, 50);
    await sleep(40);
    cc(conn, 10, 60);
    await sleep(40);
    send(conn, { type: 'stop', position: 1 });
    await sleep(30);
    const freshAfterPass1 = store.loadProject(doc.id);
    const pass1Points = freshAfterPass1.motionTracks[0].curve.points.length;
    assert.ok(pass1Points > 0, 'pass 1 should have captured samples');

    // Pass 2: re-arm and record again — must NOT retain pass-1 samples
    // inside the recorder's internal buffer.
    send(conn, { type: 'arm_record', trackIds: [trackA.id] });
    send(conn, { type: 'transport_position', position: 0 });
    send(conn, { type: 'play' });
    await sleep(10);
    cc(conn, 10, 90);
    await sleep(40);
    send(conn, { type: 'stop', position: 0.5 });
    await sleep(30);
    const freshAfterPass2 = store.loadProject(doc.id);
    const pass2Points = freshAfterPass2.motionTracks[0].curve.points;
    // Full-pass (no punch) record REPLACES points entirely — pass2's
    // point values should all derive from pass 2's cc(10,90) activity,
    // not contain pass 1's v=50/60-derived values lingering.
    const anyPass1Value = pass2Points.some((p) => Math.abs(p.v - 50) < 0.01 || Math.abs(p.v - 60) < 0.01);
    assert.ok(!anyPass1Value, 'pass 2 result must not contain pass-1 sample values (no bleed)');
    conn.ws.close();
  });

  // =====================================================================
  await test('Punch-window exact per-sample scoping (before/during/after within ONE pass)', async () => {
    const doc = freshProject();
    const conn = await connectWs();
    send(conn, { type: 'select_project', projectId: doc.id });
    await sleep(20);
    const trackA = doc.motionTracks[0];
    send(conn, { type: 'set_track_flags', trackId: trackA.id, armed: true });
    await sleep(10);

    // Punch window [1,2) seconds. Pre-seed curve so untouched regions are checkable.
    const preDoc = store.loadProject(doc.id);
    preDoc.motionTracks[0].curve.points = [
      { id: 'p0', t: 0, v: 5, interp: 'linear' },
      { id: 'p3', t: 3, v: 5, interp: 'linear' },
    ];
    store.saveProject(preDoc);

    send(conn, { type: 'arm_record', trackIds: [trackA.id], punchIn: 1, punchOut: 2 });
    send(conn, { type: 'transport_position', position: 0 });
    send(conn, { type: 'play' });

    // BEFORE punch (t ~0.3s): should be rejected (not captured as a
    // "real" sample distinguishable from gap-fill at windowStart).
    await sleep(80);
    cc(conn, 10, 11); // around t=0.3-0.4, before punchIn=1 -> rejected
    await sleep(40);

    // Advance position to just inside the window via transport_position
    // (simulates the frontend's clock reaching t=1.3s).
    send(conn, { type: 'transport_position', position: 1.3 });
    await sleep(10);
    cc(conn, 10, 77); // t ~1.3, inside [1,2) -> accepted
    await sleep(40);

    // Advance to just after punchOut.
    send(conn, { type: 'transport_position', position: 2.3 });
    await sleep(10);
    cc(conn, 10, 22); // t ~2.3, after punchOut=2 -> rejected
    await sleep(40);

    send(conn, { type: 'stop', position: 2.5 });
    await sleep(30);

    const result = store.loadProject(doc.id).motionTracks[0].curve.points;
    // The pre-roll value is never captured as a sample of its own; it is
    // only held AT punchIn until the first captured sample (the fader's
    // position when the punch starts), so there's no jump to a stale value.
    const hasBeforeValue = result.some((p) => Math.abs(p.v - scaled(11)) < 0.01 && p.t !== 1);
    assert.ok(result.some((p) => p.t === 1 && Math.abs(p.v - scaled(11)) < 0.01), 'pre-roll fader position held at punchIn');
    const hasAfterValue = result.some((p) => Math.abs(p.v - scaled(22)) < 0.01);
    const hasInsideValue = result.some((p) => Math.abs(p.v - scaled(77)) < 0.01);
    assert.ok(!hasBeforeValue, 'value sent before punchIn must be rejected');
    assert.ok(!hasAfterValue, 'value sent after punchOut must be rejected');
    assert.ok(hasInsideValue, 'value sent inside punch window must be captured');
    // Untouched boundary points preserved (splice semantics).
    assert.ok(result.some((p) => p.t === 0 && p.v === 5), 'point before punch window preserved untouched');
    assert.ok(result.some((p) => p.t === 3 && p.v === 5), 'point after punch window preserved untouched');
    conn.ws.close();
  });

  // =====================================================================
  await test('Unarmed tracks get zero writes while armed tracks capture', async () => {
    const doc = freshProject();
    const conn = await connectWs();
    send(conn, { type: 'select_project', projectId: doc.id });
    await sleep(20);
    const [trackA, trackB] = doc.motionTracks;
    // Only arm A, leave B explicitly unarmed.
    send(conn, { type: 'set_track_flags', trackId: trackA.id, armed: true });
    send(conn, { type: 'set_track_flags', trackId: trackB.id, armed: false });
    await sleep(10);
    send(conn, { type: 'arm_record', trackIds: [trackA.id, trackB.id] }); // B included in trackIds defense-in-depth list but NOT armed in trackFlags
    await sleep(10);
    assert.ok(transport.activeRecorders.has(trackA.id), 'A should be armed');
    assert.ok(!transport.activeRecorders.has(trackB.id), 'B must NOT be armed (trackFlags says unarmed, overriding stale trackIds membership)');

    send(conn, { type: 'transport_position', position: 0 });
    send(conn, { type: 'play' });
    await sleep(10);
    cc(conn, 10, 42); // A's controller
    cc(conn, 11, 99); // B's controller — must be dropped, B has no active recorder
    await sleep(60);
    send(conn, { type: 'stop', position: 0.5 });
    await sleep(30);

    const fresh = store.loadProject(doc.id);
    assert.ok(fresh.motionTracks[0].curve.points.length > 0, 'A should have captured points');
    assert.strictEqual(fresh.motionTracks[1].curve.points.length, 0, 'B (unarmed) must have ZERO captured points');
    conn.ws.close();
  });

  // =====================================================================
  await test('Mid-pass mute toggle immediately gates serial-tick move output (no restart needed)', async () => {
    const doc = freshProject();
    const conn = await connectWs();
    send(conn, { type: 'select_project', projectId: doc.id });
    await sleep(20);
    const trackA = doc.motionTracks[0]; // nodeId 1, axis x
    send(conn, { type: 'set_track_flags', trackId: trackA.id, armed: true, muted: false });
    await sleep(10);
    send(conn, { type: 'arm_record', trackIds: [trackA.id] });
    send(conn, { type: 'transport_position', position: 0 });
    send(conn, { type: 'play' });
    await sleep(10);

    cc(conn, 10, 64); // live value -> node1 x should reflect this on next tick
    await sleep(120); // several 50ms ticks
    const beforeMute = lastWriteForNode(1);
    assert.ok(beforeMute, 'node 1 should have received a move command before mute');

    serialWrites.length = 0; // clear so we can observe post-mute behavior cleanly
    send(conn, { type: 'set_track_flags', trackId: trackA.id, muted: true });
    await sleep(150); // several more ticks

    const afterMuteWrites = serialWrites.filter((w) => w.node === 1);
    assert.strictEqual(afterMuteWrites.length, 0, 'node 1 must receive ZERO move commands on ticks after mute, with no stop/restart of the recording pass');

    // Capture should still be unaffected by mute (per the mute gate
    // being on the hardware-output path AND the capture-accept path
    // independently, both keyed off the same live trackFlags; this
    // test only exercises hardware-output per spec, capture-mute is
    // covered by the dedicated test below).
    send(conn, { type: 'stop', position: 0.5 });
    await sleep(30);
    conn.ws.close();
  });

  // =====================================================================
  await test('Mid-pass mute toggle immediately gates CAPTURE too (per-sample live gate, not latched)', async () => {
    const doc = freshProject();
    const conn = await connectWs();
    send(conn, { type: 'select_project', projectId: doc.id });
    await sleep(20);
    const trackA = doc.motionTracks[0];
    send(conn, { type: 'set_track_flags', trackId: trackA.id, armed: true, muted: false });
    await sleep(10);
    send(conn, { type: 'arm_record', trackIds: [trackA.id] });
    send(conn, { type: 'transport_position', position: 0 });
    send(conn, { type: 'play' });
    await sleep(10);

    cc(conn, 10, 30);
    await sleep(40); // clear the 30/sec throttle window
    // Now mute mid-pass.
    send(conn, { type: 'set_track_flags', trackId: trackA.id, muted: true });
    await sleep(5);
    cc(conn, 10, 88); // sent while muted -> must be rejected
    await sleep(40);
    // Un-mute again — capture should resume immediately (live gate, not a latch).
    send(conn, { type: 'set_track_flags', trackId: trackA.id, muted: false });
    await sleep(5);
    cc(conn, 10, 77);
    await sleep(40);

    send(conn, { type: 'stop', position: 0.5 });
    await sleep(30);
    const fresh = store.loadProject(doc.id);
    const points = fresh.motionTracks[0].curve.points;
    assert.ok(!points.some((p) => Math.abs(p.v - scaled(88)) < 0.01), 'value sent while muted must not be captured');
    assert.ok(points.some((p) => Math.abs(p.v - scaled(77)) < 0.01), 'value sent after un-mute must be captured (mute is a live gate, not a one-way latch)');
    conn.ws.close();
  });

  // =====================================================================
  await test('Two concurrent WS connections share the SAME trackFlags state', async () => {
    const doc = freshProject();
    const conn1 = await connectWs();
    const conn2 = await connectWs();
    send(conn1, { type: 'select_project', projectId: doc.id });
    send(conn2, { type: 'select_project', projectId: doc.id });
    await sleep(20);

    const trackA = doc.motionTracks[0];
    // conn1 arms the track.
    send(conn1, { type: 'set_track_flags', trackId: trackA.id, armed: true });
    // conn2 should receive the broadcast 'track_flags' message.
    const got = await waitFor(conn2, (inbox) => inbox.some((m) => m.type === 'track_flags' && m.trackId === trackA.id && m.armed === true));
    assert.ok(got, 'conn2 should observe the track_flags broadcast from conn1 promptly');

    // arm_record sent from conn2 (the OTHER connection) should still see
    // it armed, proving shared (not per-connection) state.
    send(conn2, { type: 'arm_record', trackIds: [trackA.id] });
    await sleep(20);
    assert.ok(transport.activeRecorders.has(trackA.id), 'arm_record from conn2 must see conn1-set armed state (shared transport.trackFlags)');

    conn1.ws.close();
    conn2.ws.close();
  });

  // =====================================================================
  await test('Realistic end-to-end workflow: 3 tracks armed with human-ish delays, play, stream CC, stop', async () => {
    const doc = freshProject();
    const conn = await connectWs();
    send(conn, { type: 'select_project', projectId: doc.id });
    await sleep(20);
    const [a, b, c] = doc.motionTracks;

    send(conn, { type: 'set_track_flags', trackId: a.id, armed: true });
    await sleep(120); // ~human click gap
    send(conn, { type: 'set_track_flags', trackId: b.id, armed: true });
    await sleep(90);
    send(conn, { type: 'set_track_flags', trackId: c.id, armed: true });
    await sleep(150);

    send(conn, { type: 'arm_record', trackIds: [a.id, b.id, c.id] });
    await sleep(10);
    assert.ok(transport.activeRecorders.size === 3, 'all 3 tracks should be armed');

    send(conn, { type: 'transport_position', position: 0 });
    send(conn, { type: 'play' });
    await sleep(10);

    // Stream realistic CC data across all 3 controllers for ~1.5s.
    const streamStart = Date.now();
    let val = 0;
    while (Date.now() - streamStart < 1500) {
      val = (val + 1) % 100;
      cc(conn, 10, val);
      cc(conn, 11, (val + 20) % 100);
      cc(conn, 12, (val + 40) % 100);
      await sleep(8); // ~125/sec raw rate, well above the 30/sec cap, exercising the throttle
    }
    send(conn, { type: 'stop', position: 1.5 });
    await sleep(50);

    const fresh = store.loadProject(doc.id);
    for (const [idx, name] of [[0, 'A'], [1, 'B'], [2, 'C']]) {
      const pts = fresh.motionTracks[idx].curve.points;
      assert.ok(pts.length > 10, `track ${name} should have captured a meaningful number of points, got ${pts.length}`);
    }
    conn.ws.close();
  });

  console.log(`\n${passed} passed, ${failed} failed.`);
  process.exit(failed > 0 ? 1 : 0); // server.listen() keeps the event loop alive otherwise
}

main().catch((e) => { console.error('FATAL', e); process.exitCode = 1; });
