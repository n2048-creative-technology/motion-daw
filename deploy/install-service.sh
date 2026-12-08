#!/usr/bin/env bash
# Installs deploy/servo-web-daw.service as a system-wide systemd service
# (runs on boot, independent of any user login) and prints the next
# steps -- it deliberately does NOT enable/start it automatically, since
# AUTOSTART_PROJECT_ID in the unit file is almost certainly still the
# REPLACE_WITH_REAL_PROJECT_ID placeholder the first time this runs.
#
# Usage: sudo bash deploy/install-service.sh
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
  echo "Run this with sudo: sudo bash deploy/install-service.sh" >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
UNIT_SRC="$SCRIPT_DIR/servo-web-daw.service"
UNIT_DEST="/etc/systemd/system/servo-web-daw.service"

cp "$UNIT_SRC" "$UNIT_DEST"
echo "Installed $UNIT_DEST"
echo
echo "Before enabling, edit it:"
echo "  sudo nano $UNIT_DEST"
echo "  - WorkingDirectory: this web-daw checkout's real path"
echo "  - User: the account that should run it (not root)"
echo "  - AUTOSTART_SERIAL_PORT: your ESP32's serial path (ls /dev/ttyACM* or /dev/ttyUSB*)"
echo "  - AUTOSTART_PROJECT_ID: the project id to loop on boot"
echo "    (curl localhost:7890/api/projects to find it)"
echo
echo "Then enable + start it:"
echo "  sudo systemctl daemon-reload"
echo "  sudo systemctl enable --now servo-web-daw"
echo
echo "Check it's running:"
echo "  systemctl status servo-web-daw"
echo "  curl localhost:7890/api/playback-service/status"
echo "  journalctl -u servo-web-daw -f"
