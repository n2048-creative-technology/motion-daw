#!/usr/bin/env bash
# Rebuilds demo/{css,js,index.html} from the real frontend/ sources, then
# re-applies the demo-only additions (banner CSS/HTML, demo-shim.js
# script tag). Run this after any change to frontend/ that should also
# show up in the live demo -- the demo/ directory is a COPY, not a
# symlink, so it does NOT update itself automatically. See README "Live
# demo" section for why a copy instead of a build step/symlink (GitHub
# Pages serves a plain static directory; no build tooling in this repo).
#
# Usage: bash demo/build-demo.sh
set -euo pipefail
cd "$(dirname "$0")/.."  # repo root (web-daw/)

cp frontend/index.html demo/index.html
cp frontend/css/style.css demo/css/style.css
for f in api.js ws.js audio-engine.js waveform.js midi.js timeline.js mixer.js midi-map.js app.js; do
  cp "frontend/js/$f" "demo/js/$f"
done

# Re-apply the demo-only <title>/<style>/banner block and the
# demo-shim.js <script> tag -- these exist ONLY in demo/index.html, so a
# straight `cp` from frontend/index.html above just overwrote them with
# the plain original. Idempotent: running this script twice in a row
# produces the same result both times.
python3 - <<'PYEOF'
import re

path = "demo/index.html"
with open(path) as f:
    html = f.read()

html = html.replace(
    "<title>Servo Web DAW</title>",
    "<title>Servo Web DAW — Live Demo</title>",
)

banner_style = '''<style>
  /* Demo-only banner: this is a static GitHub Pages build with no
     backend behind it (see js/demo-shim.js) -- a visible disclaimer so
     nobody mistakes placeholder tones + baked-in sample data for a
     real project, or expects "New Project"/audio upload/real MIDI
     hardware/serial output to actually work. */
  #demoBanner {
    position: fixed; top: 0; left: 0; right: 0; z-index: 250;
    background: linear-gradient(90deg, var(--accent), var(--ok));
    color: #0d0f12; font-size: 12px; font-weight: 600;
    text-align: center; padding: 5px 10px;
  }
  #demoBanner a { color: #0d0f12; text-decoration: underline; }
  body { padding-top: 26px; } /* room for the fixed banner above */
</style>
</head>'''
html = html.replace("</head>", banner_style, 1)

banner_html = '''<body>
  <div id="demoBanner">
    \U0001f39b Live demo \u2014 placeholder audio + sample automation data, in-memory only (nothing saved, resets on reload). No real MIDI/serial hardware here.
    <a href="https://github.com/n2048-creative-technology/motion-daw" target="_blank" rel="noopener">Run it for real \u2192</a>
  </div>'''
html = html.replace("<body>", banner_html, 1)

html = html.replace(
    '  <script src="js/api.js"></script>',
    '  <script src="js/demo-shim.js"></script>\n  <script src="js/api.js"></script>',
)

with open(path, "w") as f:
    f.write(html)
PYEOF

echo "demo/ rebuilt from frontend/ sources. Review a diff before committing."
