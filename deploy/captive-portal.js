'use strict';
/**
 * Captive portal ("sign in to network" page) for the Pi's own WiFi access
 * point. Set up by deploy/install-access-point.sh; runs as its own service
 * (motion-daw-portal), independent of the DAW server.
 *
 * Phones and laptops fetch a known http:// address right after joining a
 * WiFi network. dnsmasq points those addresses here. A device that hasn't
 * been through the page yet gets a redirect, which makes its OS open the
 * sign-in page; once its button is pressed the device's IP goes into the
 * nftables set `released` (internet access through the Pi's uplink) and the
 * same addresses answer what the OS expects, so it stays connected, also
 * when the Pi has no uplink at all.
 *
 * The page itself is plain HTTP on purpose: the OS sign-in windows refuse or
 * blank out on a self-signed certificate, and have no Web MIDI. The button
 * leads to the HTTPS DAW.
 */
const http = require('http');
const net = require('net');
const { execFile } = require('child_process');

const AP_IP = process.env.AP_IP || '10.42.0.1';
const PORT = Number(process.env.PORTAL_PORT || 8088);
const RELEASE_HOURS = Number(process.env.RELEASE_HOURS || 12);
const NFT = process.env.NFT || 'nft';
const DAW_URL = `https://${AP_IP}/`;
const PORTAL_URL = `http://${AP_IP}/`;

const apNet = new net.BlockList();
apNet.addSubnet(AP_IP, 24, 'ipv4');

// What each OS expects from its connectivity check once it's online.
const PROBES = {
  'captive.apple.com': () => [200, 'text/html', '<HTML><HEAD><TITLE>Success</TITLE></HEAD><BODY>Success</BODY></HTML>'],
  'connectivitycheck.gstatic.com': () => [204],
  'connectivitycheck.android.com': () => [204],
  'www.msftconnecttest.com': (p) => (p === '/connecttest.txt' ? [200, 'text/plain', 'Microsoft Connect Test'] : null),
  'www.msftncsi.com': (p) => (p === '/ncsi.txt' ? [200, 'text/plain', 'Microsoft NCSI'] : null),
  'detectportal.firefox.com': (p) => (p === '/success.txt'
    ? [200, 'text/plain', 'success\n']
    : [200, 'text/html', '<meta http-equiv="refresh" content="0;url=https://support.mozilla.org/kb/captive-portal"/>']),
  'nmcheck.gnome.org': () => [200, 'text/plain', 'NetworkManager is online\n'],
  'connectivity-check.ubuntu.com': () => [204],
};

const released = new Map(); // ip -> expiry (ms); mirrors the nftables set

function isReleased(ip) {
  const until = released.get(ip);
  if (until && until > Date.now()) return true;
  released.delete(ip);
  return false;
}

function release(ip) {
  return new Promise((resolve, reject) => {
    // `ip` was checked to be an IPv4 address on the AP's subnet.
    execFile(NFT, ['add', 'element', 'inet', 'motion_daw_ap', 'released', `{ ${ip} timeout ${RELEASE_HOURS}h }`], { timeout: 4000 }, (err, _out, stderr) => {
      if (err) return reject(new Error(stderr.trim() || err.message));
      released.set(ip, Date.now() + RELEASE_HOURS * 3600e3);
      resolve();
    });
  });
}

/** OS sign-in windows (iOS/macOS, Android WebView): no Web MIDI, and they
 * won't accept a self-signed certificate. */
function isSignInWindow(ua) {
  return /; wv\)/.test(ua) || (/AppleWebKit/.test(ua) && !/Safari\//.test(ua));
}

const page = (body) => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Motion DAW</title><style>
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#14161a;color:#e8eaed;font:17px/1.5 system-ui,sans-serif}
main{max-width:26rem;padding:1.5rem;text-align:center}h1{font-size:1.6rem;margin:0 0 .5rem}p{margin:.8rem 0}
button,a.btn{display:block;width:100%;box-sizing:border-box;padding:1rem;margin:1.2rem 0;border:0;border-radius:10px;background:#3d8bfd;color:#fff;font:600 1.1rem system-ui,sans-serif;text-decoration:none;cursor:pointer}
code{display:block;padding:.7rem;border-radius:8px;background:#23272e;font-size:1.15rem;user-select:all;-webkit-user-select:all}small{color:#a5adb8}
</style></head><body><main>${body}</main></body></html>`;

const WARNING = `<p><small>The browser will warn about the certificate once, because the Pi signs its own. Choose Advanced, then Proceed.</small></p>`;
const startPage = page(`<h1>Motion DAW</h1><p>You're on the Raspberry Pi's network.</p>
<form method="post" action="/connect"><button>Open Motion DAW</button></form>${WARNING}`);
const connectedPage = page(`<h1>You're connected</h1><p>Open this address in your normal browser (Chrome or Edge for MIDI):</p>
<code>${DAW_URL}</code><a class="btn" href="${DAW_URL}" target="_blank" rel="noopener">Open Motion DAW</a>
<p><small>If the button does nothing, close this window and type the address.</small></p>${WARNING}`);

function send(res, status, type, body) {
  const headers = { 'Cache-Control': 'no-store', Connection: 'close' };
  if (type) headers['Content-Type'] = `${type}; charset=utf-8`;
  res.writeHead(status, headers);
  res.end(body);
}
function redirect(res, status, location) {
  res.writeHead(status, { Location: location, 'Cache-Control': 'no-store', Connection: 'close' });
  res.end();
}

const server = http.createServer(async (req, res) => {
  req.resume();
  const ip = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  if (!net.isIPv4(ip) || !apNet.check(ip, 'ipv4')) return send(res, 403, 'text/plain', 'Only for devices on the access point.\n');
  const host = String(req.headers.host || '').toLowerCase().replace(/:\d+$/, '');
  const path = req.url.split('?')[0];

  if (host !== AP_IP) {
    if (!isReleased(ip)) return redirect(res, 302, PORTAL_URL);
    const answer = PROBES[host] && PROBES[host](path);
    return answer ? send(res, ...answer) : redirect(res, 302, PORTAL_URL);
  }
  if (path === '/connect' && req.method === 'POST') {
    try { await release(ip); } catch (e) {
      console.error(`could not release ${ip}: ${e.message}`);
      return send(res, 500, 'text/html', page(`<h1>Motion DAW</h1><p>Internet access couldn't be enabled, but the DAW still works:</p><code>${DAW_URL}</code>`));
    }
    console.log(`released ${ip} for ${RELEASE_HOURS}h`);
    return redirect(res, 303, isSignInWindow(String(req.headers['user-agent'] || '')) ? '/connected' : DAW_URL);
  }
  return send(res, 200, 'text/html', path === '/connected' ? connectedPage : startPage);
});

server.listen(PORT, '0.0.0.0', () => console.log(`captive portal on port ${PORT}, leading to ${DAW_URL}`));
