#!/usr/bin/env bash
# Runs the web DAW server as a systemd *user* service for the current
# account: it starts by itself, restarts if it crashes, keeps running
# without a terminal, and (with lingering on) starts at boot before anyone
# logs in. No root needed except for the one-time linger step it prints.
#
# Nothing to configure: the server itself remembers the project's ESP32
# Master and audio output (saved in the project) and whether the playback
# service was running (projects/service.json), and resumes both on start.
#
# Usage:   bash deploy/install-user-service.sh
# Remove:  systemctl --user disable --now servo-web-daw
#          rm ~/.config/systemd/user/servo-web-daw.service
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NODE="$(command -v node)"
PORT="${PORT:-7890}"
HTTPS_PORT="${HTTPS_PORT:-7891}"
UNIT_DIR="$HOME/.config/systemd/user"
UNIT="$UNIT_DIR/servo-web-daw.service"

if ss -ltnH "sport = :$PORT" 2>/dev/null | grep -q .; then
  if ! systemctl --user is-active --quiet servo-web-daw 2>/dev/null; then
    echo "Port $PORT is in use — probably a server started with 'npm start'." >&2
    echo "Stop it (Ctrl+C in its terminal), then run this again." >&2
    exit 1
  fi
fi

mkdir -p "$UNIT_DIR"
cat > "$UNIT" <<EOF
[Unit]
Description=Servo Web DAW (authoring server + playback service)
After=network-online.target sound.target

[Service]
Type=simple
WorkingDirectory=$REPO
ExecStart=$NODE server/index.js
Environment=PORT=$PORT
Environment=HTTPS_PORT=$HTTPS_PORT
Restart=always
RestartSec=3
TimeoutStopSec=10

[Install]
WantedBy=default.target
EOF
echo "Wrote $UNIT"

systemctl --user daemon-reload
systemctl --user enable --now servo-web-daw
sleep 2
systemctl --user --no-pager --lines=5 status servo-web-daw || true

echo
if [ "$(loginctl show-user "$USER" -p Linger --value 2>/dev/null)" != "yes" ]; then
  echo "It now runs whenever you're logged in. To also start it at boot,"
  echo "before anyone logs in, run once:"
  echo "  sudo loginctl enable-linger $USER"
  echo
fi
echo "The serial port's group (uucp/dialout) applies to the service once"
echo "your login session includes it (log out and back in after usermod)."
echo
echo "Logs:     journalctl --user -u servo-web-daw -f"
echo "Restart:  systemctl --user restart servo-web-daw"
echo "GUI:      http://localhost:$PORT"
