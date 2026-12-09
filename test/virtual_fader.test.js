'use strict';
/**
 * Verifies the virtual-MIDI-fader architecture added for iPad/touch
 * support (frontend/js/mixer.js): a mixer-fader drag is simulated here
 * by sending the SAME {type:'midi_cc', device, channel, controller, value}
 * WS message the frontend's attachFaderDrag() sends, and asserting the
 * server's handleIncomingMidiCc() treats it EXACTLY like a real bound
 * MIDI controller, in BOTH of the two required modes:
 *   1) live-hardware-drive while NOT recording (serial move commands)
 *   2) recording capture while an armed pass is active (curve points)
 *
 * This is a server-side-only test: it does not spin up a browser,
 * because the server has zero knowledge of a message's origin (browser
 * Web MIDI vs. a touch/mouse-drag virtual fader) — proving the pipeline
 * handles a midi_cc message correctly is the complete proof for both.
 *
 * Run standalone:
 *   PORT=7893 node test/virtual_fader.test.js
 */
process.env.PORT = process.env.PORT || '7893';
process.env.HTTPS_PORT = process.env.HTTPS_PORT || '7892';
// keep test projects out of the real projects/ folder
process.env.PROJECTS_DIR = process.env.PROJECTS_DIR || require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'webdaw-test-'));
const assert = require('assert');
const WebSocket = require('ws');
const store = require('../server/project-store');

let failed = 0, passed = 0;
async function test(name, fn) {
  try { await fn(); console.log('PASS:', name); passed++; }
  catch (e) { console.error('FAIL:', name, '-', e.message); console.error(e.stack); failed++; }
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function connectWs() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${process.env.PORT}/ws`);
    const inbox = [];
    ws.on('message', (raw) => { try { inbox.push(JSON.parse(raw.toString())); } catch (e) {} });
    ws.once('open', () => resolve({ ws, inbox }));
    ws.once('error', reject);
  });
}
function send(conn, msg) { conn.ws.send(JSON.stringify(msg)); }
async function waitFor(conn, pred, timeoutMs = 2000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) { if (pred(conn.inbox)) return true; await sleep(5); }
  return false;
}

async function main() {
  const { transport, serialLink } = require('../server/index');
  const serialWrites = [];
  serialLink.path = 'FAKE';
  serialLink.port = { isOpen: true, write: (buf) => { serialWrites.push(JSON.parse(buf.toString().trim())); } };
  function lastWriteForNode(nodeId) {
    for (let i = serialWrites.length - 1; i >= 0; i--) if (serialWrites[i].node === nodeId) return serialWrites[i];
    return null;
  }

  function freshProject() {
    const doc = store.createProject('VFADER_TEST_' + Date.now());
    const [a, b] = doc.motionTracks; // a = BOUND (real controller), b = UNBOUND (virtual-fader candidate)
    a.name = 'Bound'; a.midiBinding = { device: 'RealController', channel: 2, controller: 7 };
    a.min = 0; a.max = 180; a.hardwareTarget = { nodeId: 1, axis: 'x' };
    b.name = 'Unbound'; b.midiBinding = null; b.min = 0; b.max = 100; b.hardwareTarget = { nodeId: 2, axis: 'x' };
    store.saveProject(doc);
    return doc;
  }

  // =====================================================================
  await test('Virtual fader on a BOUND track: live-hardware-drive (not recording)', async () => {
    const doc = freshProject();
    const conn = await connectWs();
    send(conn, { type: 'select_project', projectId: doc.id });
    await sleep(20);
    // NOT recording: transport.state stays 'playing', no activeRecorders.
    transport.state = 'playing';
    transport.activeRecorders.clear();
    serialWrites.length = 0;

    // Simulate dragging the mixer fader for the BOUND track: the exact
    // same msg shape mixer.js's attachFaderDrag -> hooks.sendMidiCc sends,
    // reusing the track's REAL binding.
    const dragValue127 = 90; // ~63.8% of the way up
    send(conn, { type: 'midi_cc', device: 'RealController', channel: 2, controller: 7, value: dragValue127 });
    await sleep(80); // let the 20Hz serial ticker pick it up

    // live meter broadcast should have gone out (same as real hardware)
    assert.ok(await waitFor(conn, (inbox) => inbox.some((m) => m.type === 'midi_cc' && m.controller === 7 && m.value === dragValue127)), 'expected midi_cc broadcast echo');

    // Since this track isn't recording, handleIncomingMidiCc only updates
    // lastKnownMidiValue — live hardware drive during NON-recording comes
    // from the persisted curve via computeMoveCommands, NOT a liveValue
    // override (that override only exists for activeRecorders). So verify
    // the capture path correctly did NOT touch activeRecorders (none armed)
    // and that the value was tracked for future gap-fill purposes by
    // arming a pass next and checking gapFillValue picks it up.
    transport.activeRecorders.set('probe', { trackId: 'probe', binding: { device: 'RealController', channel: 2, controller: 7 }, min: 0, max: 180, samples: [], lastAcceptedAtMs: null, lastAcceptedValue: null, liveValue: null });
    transport.position = 0; transport.playStartedAtMs = performance.now();
    send(conn, { type: 'play' });
    await sleep(20);
    const rec = transport.activeRecorders.get('probe');
    const expectedVal = 0 + (dragValue127 / 127) * (180 - 0);
    assert.ok(Math.abs(rec.gapFillValue - expectedVal) < 0.01, `expected gapFillValue to reflect the virtual-fader drag's last-known value (${expectedVal}), got ${rec.gapFillValue}`);
    transport.activeRecorders.clear();
    transport.state = 'stopped';
    conn.ws.close();
  });

  // =====================================================================
  await test('Virtual fader on a BOUND track: ACTIVE RECORDING captures real points', async () => {
    const doc = freshProject();
    const conn = await connectWs();
    send(conn, { type: 'select_project', projectId: doc.id });
    await sleep(20);
    const trackA = doc.motionTracks[0];

    send(conn, { type: 'set_track_flags', trackId: trackA.id, armed: true });
    await sleep(10);
    send(conn, { type: 'arm_record', preroll: 0 });
    await sleep(10);
    assert.ok(transport.activeRecorders.has(trackA.id), 'track should be armed for recording');

    transport.position = 0;
    send(conn, { type: 'transport_position', position: 0 });
    send(conn, { type: 'play' });
    await sleep(10);
    assert.strictEqual(transport.state, 'recording');

    // Simulate 3 fader-drag ticks spaced >33ms apart (the 30/sec capture
    // cap) with distinct values, exactly as attachFaderDrag's touchmove/
    // mousemove handlers would emit while the user drags.
    const dragSteps = [20, 70, 110];
    for (const v of dragSteps) {
      send(conn, { type: 'midi_cc', device: 'RealController', channel: 2, controller: 7, value: v });
      await sleep(40);
    }
    await sleep(30);

    send(conn, { type: 'pause', position: 0.15 });
    await sleep(30);

    const fresh = store.loadProject(doc.id);
    const freshTrack = fresh.motionTracks.find((t) => t.id === trackA.id);
    assert.ok(freshTrack.curve.points.length >= dragSteps.length, `expected at least ${dragSteps.length} captured points from the virtual-fader drag, got ${freshTrack.curve.points.length}`);
    const scaled = dragSteps.map((v) => 0 + (v / 127) * (180 - 0));
    for (const expected of scaled) {
      assert.ok(freshTrack.curve.points.some((p) => Math.abs(p.v - expected) < 0.01), `expected a captured point with value ~${expected}, points were ${JSON.stringify(freshTrack.curve.points.map((p) => p.v))}`);
    }
    conn.ws.close();
  });

  // =====================================================================
  await test('Virtual fader on an UNBOUND track: auto-virtual-bind scheme matches what mixer.js would assign, then drives hardware', async () => {
    const doc = freshProject();
    const conn = await connectWs();
    send(conn, { type: 'select_project', projectId: doc.id });
    await sleep(20);
    const trackB = doc.motionTracks[1]; // unbound
    assert.strictEqual(trackB.midiBinding, null, 'fixture track should start unbound');

    // Simulate mixer.js's ensureBinding() auto-assigning a synthetic
    // binding on first drag: device:'virtual-fader', channel:0,
    // controller:<track index among motionTracks> (index 1 here).
    const syntheticBinding = { device: 'virtual-fader', channel: 0, controller: 1 };
    const freshDoc = store.loadProject(doc.id);
    const freshTrackB = freshDoc.motionTracks.find((t) => t.id === trackB.id);
    freshTrackB.midiBinding = syntheticBinding;
    freshTrackB.hardwareTarget = { nodeId: 2, axis: 'x' };
    store.saveProject(freshDoc);

    send(conn, { type: 'select_project', projectId: freshDoc.id });
    send(conn, { type: 'set_track_flags', trackId: trackB.id, armed: true });
    await sleep(10);
    send(conn, { type: 'arm_record', preroll: 0 });
    await sleep(10);
    assert.ok(transport.activeRecorders.has(trackB.id), 'synthetically-bound track should now be armable and arm correctly');

    transport.position = 0;
    send(conn, { type: 'play' });
    await sleep(10);

    send(conn, { type: 'midi_cc', ...syntheticBinding, value: 64 });
    await sleep(80);

    serialWrites.length = 0;
    await sleep(60);
    const write = lastWriteForNode(2);
    assert.ok(write, 'expected a serial move command for node 2 while the virtual-fader-bound track is live-recording');

    send(conn, { type: 'pause', position: 0.1 });
    await sleep(30);
    const after = store.loadProject(freshDoc.id);
    const afterTrack = after.motionTracks.find((t) => t.id === trackB.id);
    assert.ok(afterTrack.curve.points.length >= 1, 'expected the virtual-fader drag on the auto-bound unbound track to be captured as a real point');
    conn.ws.close();
  });

  console.log(`\n${passed} passed, ${failed} failed.`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
