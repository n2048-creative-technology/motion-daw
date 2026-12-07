'use strict';
/**
 * MIDI detection honesty check. Architecture note: this backend has NO
 * server-side MIDI library (easymidi/node-midi) — MIDI input is captured
 * in the BROWSER via the Web MIDI API, because the controller is plugged
 * into whichever remote machine has the browser open (Mauricio's machine
 * over Tailscale), not into this dev server. See README "MIDI input
 * architecture" section.
 *
 * This script just reports what classic ALSA tooling sees on THIS machine,
 * for context/debugging only — it is NOT how the app gets MIDI input.
 */
const { execSync } = require('child_process');

console.log('--- MIDI input architecture ---');
console.log('This backend does not open MIDI ports. Browser-side Web MIDI API');
console.log('(navigator.requestMIDIAccess) in frontend/js/midi.js is the only');
console.log('MIDI access path, running in whichever browser has the controller.');
console.log('');
console.log('--- `amidi -l` on THIS dev machine (context only, not used by the app) ---');
try {
  console.log(execSync('amidi -l').toString());
} catch (e) {
  console.log('amidi not available or failed:', e.message);
}
