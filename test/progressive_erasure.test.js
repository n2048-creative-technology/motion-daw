'use strict';
/**
 * Verifies the tape-style progressive-erasure refinement to
 * finalizeRecorders() (server/index.js) + splicePoints() (server/curve.js):
 * old automation data must stay intact for any time position the pass's
 * capture never actually reached, and only the splice boundary genuinely
 * covered by captured samples gets replaced — NOT the full nominal window
 * (punchOut, or "whatever's left of the track") regardless of where
 * recording actually stopped. See README "Tape-style progressive erasure"
 * for the full writeup this proves.
 *
 * Run standalone (not via the live production server):
 *   PORT=7897 node test/progressive_erasure.test.js
 */
process.env.PORT = process.env.PORT || '7897';
process.env.HTTPS_PORT = process.env.HTTPS_PORT || '7896';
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

function send(conn, msg) { conn.ws.send(JSON.stringify(msg)); }

async function main() {
  // eslint-disable-next-line global-require
  const { transport, serialLink } = require('../server/index');
  serialLink.path = 'FAKE';
  serialLink.port = { isOpen: true, write: () => {} };

  function freshProject() {
    const doc = store.createProject('PROGRESSIVE_ERASE_TEST_' + Date.now());
    const [a] = doc.motionTracks;
    a.name = 'A';
    a.midiBinding = { device: 'TestDev', channel: 0, controller: 10 };
    a.min = 0; a.max = 100;
    a.hardwareTarget = { nodeId: 1, axis: 'x' };
    store.saveProject(doc);
    return doc;
  }

  function cc(conn, controller, value) {
    send(conn, { type: 'midi_cc', device: 'TestDev', channel: 0, controller, value });
  }

  // Pre-existing curve spanning t=0..10, one point per second with a
  // distinctive easily-recognized value pattern (v = t*10, so v=20 at
  // t=2, v=50 at t=5, v=90 at t=9, etc.) so we can tell at a glance
  // which points are "original old tape" vs "newly captured".
  function seedOriginalCurve(doc) {
    const fresh = store.loadProject(doc.id);
    const track = fresh.motionTracks[0];
    track.curve.points = [];
    for (let t = 0; t <= 10; t += 1) {
      track.curve.points.push({ id: `orig_${t}`, t, v: t * 10, interp: 'linear' });
    }
    store.saveProject(fresh);
  }

  // =====================================================================
  // CORE PROOF 1: EARLY STOP preserves everything beyond the last
  // actually-captured sample, even though it was nominally "inside" the
  // recording window (punch [2,9)). This is the behavior that actually
  // distinguishes this pass from last pass's unconditional full-window
  // replace.
  // =====================================================================
  await test('Early stop: finalize preserves old data beyond last captured sample, within nominal window', async () => {
    const doc = freshProject();
    seedOriginalCurve(doc);
    const conn = await connectWs();
    send(conn, { type: 'select_project', projectId: doc.id });
    await sleep(20);
    const trackA = doc.motionTracks[0];
    send(conn, { type: 'set_track_flags', trackId: trackA.id, armed: true });
    await sleep(10);

    // Punch window [2, 9) — nominal window is wide, but we will only
    // actually feed samples up to ~t=6 before stopping, simulating
    // Mauricio stopping the pass early mid-punch-window.
    send(conn, { type: 'arm_record', trackIds: [trackA.id], punchIn: 2, punchOut: 9 });
    send(conn, { type: 'transport_position', position: 2 });
    send(conn, { type: 'play' });
    await sleep(20);

    // Drive transport position forward in discrete steps, sending one CC
    // sample near each step so rec.samples' timestamps track roughly
    // with the advancing position, stopping once we reach ~t=6.
    for (let pos = 2; pos <= 6; pos += 1) {
      send(conn, { type: 'transport_position', position: pos });
      await sleep(10);
      cc(conn, 10, Math.round(((10 - pos) / 10) * 127)); // distinctive NEW value: inverse ramp, clearly distinguishable from original v=t*10 pattern
      await sleep(40); // clear the 30/sec throttle window between samples
    }
    // STOP early — well before punchOut=9.
    send(conn, { type: 'stop', position: 6 });
    await sleep(40);

    const result = store.loadProject(doc.id).motionTracks[0].curve.points;
    const byT = (t) => result.find((p) => Math.abs(p.t - t) < 0.15);

    // t < 2 (before the punch window): untouched original.
    assert.ok(byT(0) && Math.abs(byT(0).v - 0) < 0.01, 't=0 (before window) must be unchanged original value');
    assert.ok(byT(1) && Math.abs(byT(1).v - 10) < 0.01, 't=1 (before window) must be unchanged original value');

    // 2 <= t <= ~6: should be replaced by NEW captured data — i.e. these
    // points must NOT be the original "orig_*" ids anymore (checking by
    // id rather than value, since the pass's gap-fill sample at
    // windowStart=2 legitimately seeds from the original curve's OWN
    // value there, which can coincidentally match the old v=t*10
    // pattern without meaning the point itself is stale/unreplaced).
    const inRangePoints = result.filter((p) => p.t >= 2 && p.t <= 6);
    assert.ok(inRangePoints.length > 0, 'should have captured new points in [2,6]');
    const anyOriginalIdInRange = inRangePoints.some((p) => p.id.startsWith('orig_'));
    assert.ok(!anyOriginalIdInRange, 'points in [2,6] must be NEW captured points (not original orig_* ids) — this pass genuinely recorded over this range');

    // t > 6 (where the pass's capture actually stopped, well before
    // punchOut=9): must be PRESERVED as original, even though nominally
    // "inside" the [2,9) punch window. THIS is the core early-stop proof.
    assert.ok(byT(7) && Math.abs(byT(7).v - 70) < 0.5, 't=7 (past last captured sample, still inside nominal punch window) must be PRESERVED original value, not blanked/replaced');
    assert.ok(byT(8) && Math.abs(byT(8).v - 80) < 0.5, 't=8 (past last captured sample, still inside nominal punch window) must be PRESERVED original value');
    assert.ok(byT(9) && Math.abs(byT(9).v - 90) < 0.5, 't=9 (punchOut boundary, never reached by this early-stopped pass) must be PRESERVED original value');
    assert.ok(byT(10) && Math.abs(byT(10).v - 100) < 0.5, 't=10 (outside window entirely) must be PRESERVED original value');

    conn.ws.close();
  });

  // =====================================================================
  // CORE PROOF 2 (regression guard): a pass that runs all the way to
  // punchOut still produces the SAME full-window-replace result as
  // before — no regression for the common/expected case.
  // =====================================================================
  await test('Full pass to punchOut: produces same full-window-replace result as before (no regression)', async () => {
    const doc = freshProject();
    seedOriginalCurve(doc);
    const conn = await connectWs();
    send(conn, { type: 'select_project', projectId: doc.id });
    await sleep(20);
    const trackA = doc.motionTracks[0];
    send(conn, { type: 'set_track_flags', trackId: trackA.id, armed: true });
    await sleep(10);

    send(conn, { type: 'arm_record', trackIds: [trackA.id], punchIn: 2, punchOut: 5 });
    send(conn, { type: 'transport_position', position: 2 });
    send(conn, { type: 'play' });
    await sleep(20);

    // Drive all the way to punchOut=5, feeding samples the whole way.
    for (let pos = 2; pos < 5; pos += 0.5) {
      send(conn, { type: 'transport_position', position: pos });
      await sleep(10);
      cc(conn, 10, Math.round((pos / 10) * 127));
      await sleep(40);
    }
    send(conn, { type: 'transport_position', position: 5 });
    await sleep(10);
    cc(conn, 10, 64);
    await sleep(60);
    send(conn, { type: 'stop', position: 5 });
    await sleep(40);

    const result = store.loadProject(doc.id).motionTracks[0].curve.points;
    const byT = (t) => result.find((p) => Math.abs(p.t - t) < 0.15);

    // Entire [2,5) window replaced with new data.
    const inWindow = result.filter((p) => p.t >= 2 && p.t < 5);
    assert.ok(inWindow.length > 0, 'window should contain new captured points');
    const anyOriginalInWindow = inWindow.some((p) => Math.abs(p.v - p.t * 10) < 0.01);
    assert.ok(!anyOriginalInWindow, 'full-window pass to punchOut must replace the ENTIRE window, matching pre-refinement full-replace behavior');

    // Outside the window: untouched, same as always.
    assert.ok(byT(0) && Math.abs(byT(0).v - 0) < 0.01, 't=0 preserved');
    assert.ok(byT(6) && Math.abs(byT(6).v - 60) < 0.5, 't=6 (past punchOut) preserved');
    conn.ws.close();
  });

  // =====================================================================
  // CORE PROOF 3: zero samples captured for an armed track -> existing
  // "preserve everything, nothing changes" behavior still applies.
  // =====================================================================
  await test('Zero samples captured for armed track: everything preserved unchanged', async () => {
    const doc = freshProject();
    seedOriginalCurve(doc);
    const conn = await connectWs();
    send(conn, { type: 'select_project', projectId: doc.id });
    await sleep(20);
    const trackA = doc.motionTracks[0];
    send(conn, { type: 'set_track_flags', trackId: trackA.id, armed: true });
    await sleep(10);

    send(conn, { type: 'arm_record', trackIds: [trackA.id], punchIn: 2, punchOut: 5 });
    send(conn, { type: 'transport_position', position: 2 });
    send(conn, { type: 'play' });
    await sleep(20);
    // No CC at all this pass — control never touched.
    send(conn, { type: 'stop', position: 5 });
    await sleep(40);

    const before = seedOriginalCurveSnapshot();
    function seedOriginalCurveSnapshot() {
      const pts = [];
      for (let t = 0; t <= 10; t += 1) pts.push({ t, v: t * 10 });
      return pts;
    }
    const result = store.loadProject(doc.id).motionTracks[0].curve.points;
    assert.strictEqual(result.length, before.length, 'point count must be unchanged when zero samples were captured');
    for (const b of before) {
      const match = result.find((p) => Math.abs(p.t - b.t) < 0.01);
      assert.ok(match && Math.abs(match.v - b.v) < 0.01, `point at t=${b.t} must be unchanged`);
    }
    conn.ws.close();
  });

  // =====================================================================
  // CORE PROOF 4: non-punch (open-ended) early stop also preserves
  // everything the pass never reached, not just the punch-mode case.
  // =====================================================================
  await test('Non-punch open-ended early stop: preserves old data past the stop point', async () => {
    const doc = freshProject();
    seedOriginalCurve(doc);
    const conn = await connectWs();
    send(conn, { type: 'select_project', projectId: doc.id });
    await sleep(20);
    const trackA = doc.motionTracks[0];
    send(conn, { type: 'set_track_flags', trackId: trackA.id, armed: true });
    await sleep(10);

    // No punch segment — ordinary full-pass record starting at t=1.
    send(conn, { type: 'arm_record', trackIds: [trackA.id] });
    send(conn, { type: 'transport_position', position: 1 });
    send(conn, { type: 'play' });
    await sleep(20);

    for (let pos = 1; pos <= 4; pos += 1) {
      send(conn, { type: 'transport_position', position: pos });
      await sleep(10);
      cc(conn, 10, Math.round((pos / 10) * 127));
      await sleep(40);
    }
    send(conn, { type: 'stop', position: 4 }); // stopped at t=4, original curve extends to t=10
    await sleep(40);

    const result = store.loadProject(doc.id).motionTracks[0].curve.points;
    const byT = (t) => result.find((p) => Math.abs(p.t - t) < 0.15);

    assert.ok(byT(0) && Math.abs(byT(0).v - 0) < 0.01, 't=0 (before window) preserved');
    const inRange = result.filter((p) => p.t >= 1 && p.t <= 4);
    assert.ok(inRange.length > 0, 'captured points present in [1,4]');
    assert.ok(byT(6) && Math.abs(byT(6).v - 60) < 0.5, 't=6 (past where this open-ended pass actually stopped) must be PRESERVED, not blanked');
    assert.ok(byT(9) && Math.abs(byT(9).v - 90) < 0.5, 't=9 preserved');
    conn.ws.close();
  });

  console.log(`\n${passed} passed, ${failed} failed.`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => { console.error('FATAL', e); process.exitCode = 1; });
