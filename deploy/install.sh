#!/usr/bin/env bash
# One-step installer for the Servo Web DAW as a boot service.
#
# Target: Raspberry Pi 5 running Raspberry Pi OS (Bookworm or later, 64-bit,
# Lite or Desktop). Also works on other Debian/Ubuntu and Arch systems.
#
#   sudo bash deploy/install.sh                 # install / update + start
#   sudo bash deploy/install.sh --user pi       # run it as another account
#   sudo bash deploy/install.sh --dry-run       # show what it would do
#   sudo bash deploy/install.sh --uninstall     # stop + remove the service
#
# What it does, in order (safe to run again after a `git pull`):
#   1. Installs system packages: Node.js (>= 18), npm, ffmpeg (+ ffprobe),
#      alsa-utils (aplay), pactl (reads a desktop sound server's outputs).
#      Skips what's already there.
#   2. Runs `npm ci` in this checkout as the service account (serialport's
#      native module has prebuilt arm64 binaries; build tools are installed
#      only if it has to compile).
#   3. Permissions: adds the service account to the serial-port group
#      (dialout on Debian/Pi OS, uucp on Arch) and to `audio` (ALSA hw:
#      devices without a desktop login), makes sure projects/ and certs/
#      belong to it, and creates a self-signed HTTPS certificate in certs/
#      if there is none (Web MIDI from another device needs HTTPS).
#   4. Writes /etc/systemd/system/servo-web-daw.service (runs as that
#      account, restarts on crash, starts at boot with no login needed),
#      disables the per-user variant from install-user-service.sh if present
#      so the two never fight over port 7890 and the ESP32 Master, then
#      enables and (re)starts the service.
#   5. Checks it answers on http://localhost:PORT.
#
# No reboot or re-login is needed: a system service gets its groups fresh
# from /etc/group every time it starts.
set -euo pipefail

SERVICE=servo-web-daw
UNIT="/etc/systemd/system/$SERVICE.service"
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PORT="${PORT:-7890}"
HTTPS_PORT="${HTTPS_PORT:-7891}"
RUN_USER="${SUDO_USER:-}"
DRY=0
UNINSTALL=0

usage() { sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'; }

while [ $# -gt 0 ]; do
  case "$1" in
    --user) RUN_USER="${2:?--user needs a name}"; shift 2 ;;
    --port) PORT="${2:?--port needs a number}"; shift 2 ;;
    --https-port) HTTPS_PORT="${2:?--https-port needs a number}"; shift 2 ;;
    --dry-run) DRY=1; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

say()  { printf '\033[1;34m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33mWARNING:\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[1;31mERROR:\033[0m %s\n' "$*" >&2; exit 1; }
run()  { if [ "$DRY" = 1 ]; then printf '   [dry-run] %s\n' "$*"; else "$@"; fi; }
as_user() { run runuser -u "$RUN_USER" -- "$@"; }

if [ "$DRY" = 0 ] && [ "$(id -u)" -ne 0 ]; then
  die "run it with sudo: sudo bash deploy/install.sh"
fi
command -v systemctl >/dev/null || die "systemd is required"

[ -n "$RUN_USER" ] || die "can't tell which account should run the service; pass --user NAME"
[ "$RUN_USER" != root ] || die "don't run the service as root; pass --user NAME (e.g. --user pi)"
id "$RUN_USER" >/dev/null 2>&1 || die "no such user: $RUN_USER"
RUN_UID="$(id -u "$RUN_USER")"
RUN_GROUP="$(id -gn "$RUN_USER")"

# Stop + disable the per-user unit written by install-user-service.sh.
disable_user_unit() {
  local f
  f="$(getent passwd "$RUN_USER" | cut -d: -f6)/.config/systemd/user/$SERVICE.service"
  [ -f "$f" ] || return 0
  say "Disabling the per-user $SERVICE service (replaced by the system service)"
  run systemctl --user -M "$RUN_USER@" disable --now "$SERVICE" 2>/dev/null \
    || warn "couldn't stop the user service (no user session?); removing its unit anyway"
  run rm -f "$f"
}

# ---------------------------------------------------------------- uninstall
if [ "$UNINSTALL" = 1 ]; then
  say "Removing $SERVICE"
  run systemctl disable --now "$SERVICE" 2>/dev/null || true
  run rm -f "$UNIT"
  run systemctl daemon-reload
  disable_user_unit
  say "Done. Projects in $REPO/projects and group memberships were left as they are."
  exit 0
fi

# ------------------------------------------------------------ 1. packages
PKG=""
if command -v apt-get >/dev/null; then PKG=apt
elif command -v pacman >/dev/null; then PKG=pacman
fi

pkg_install() {
  [ $# -gt 0 ] || return 0
  case "$PKG" in
    apt)    run apt-get update -qq; run env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "$@" ;;
    pacman) run pacman -S --needed --noconfirm "$@" ;;
    *)      die "no apt-get or pacman: install these yourself, then run this again: $*" ;;
  esac
}

# Node as the service account sees it (it may come from nvm/mise in $HOME).
find_node() {
  local n
  n="$(runuser -u "$RUN_USER" -- bash -lc 'command -v node' 2>/dev/null || true)"
  [ -n "$n" ] || n="$(command -v node || true)"
  printf '%s' "$n"
}
node_major() { "$1" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0; }

say "Checking system packages"
need=()
NODE="$(find_node)"
if [ -z "$NODE" ] || [ "$(node_major "$NODE")" -lt 18 ]; then need+=(nodejs npm); fi
command -v ffmpeg  >/dev/null || need+=(ffmpeg)
command -v ffprobe >/dev/null || need+=(ffmpeg)
command -v aplay   >/dev/null || need+=(alsa-utils)
# pactl: without it, cards owned by PipeWire/PulseAudio have no known channel
# count and can't be selected. Only a client; it doesn't start a sound server.
if ! command -v pactl >/dev/null; then
  if [ "$PKG" = pacman ]; then need+=(libpulse); else need+=(pulseaudio-utils); fi
fi
command -v curl    >/dev/null || need+=(curl)
mapfile -t need < <(printf '%s\n' "${need[@]}" | sort -u | sed '/^$/d')
if [ ${#need[@]} -gt 0 ]; then
  say "Installing: ${need[*]}"
  pkg_install "${need[@]}"
  NODE="$(find_node)"
fi
if [ "$DRY" = 0 ]; then
  [ -n "$NODE" ] || die "node not found after installing it"
  [ "$(node_major "$NODE")" -ge 18 ] || die "Node.js >= 18 is required, $NODE is $("$NODE" -v)"
  NPM="$(dirname "$NODE")/npm"
  [ -x "$NPM" ] || NPM="$(command -v npm || true)"
  [ -n "$NPM" ] || die "npm not found"
  say "Node $("$NODE" -v) at $NODE"
else
  NODE="${NODE:-/usr/bin/node}"; NPM="$(dirname "$NODE")/npm"
fi

# ------------------------------------------------------- 2. npm dependencies
# The checkout must belong to the service account: npm, projects/, certs/.
REPO_OWNER="$(stat -c %U "$REPO")"
if [ "$REPO_OWNER" != "$RUN_USER" ]; then
  warn "$REPO belongs to $REPO_OWNER, not $RUN_USER"
fi
say "Installing npm dependencies (npm ci)"
NODE_PATH_DIR="$(dirname "$NODE")"
if ! as_user env PATH="$NODE_PATH_DIR:/usr/bin:/bin" HOME="$(getent passwd "$RUN_USER" | cut -d: -f6)" \
     bash -c "cd '$REPO' && '$NPM' ci --omit=dev --no-audit --no-fund"; then
  warn "npm ci failed; installing build tools so serialport can compile, then retrying"
  case "$PKG" in
    apt)    pkg_install build-essential python3 ;;
    pacman) pkg_install base-devel python ;;
  esac
  as_user env PATH="$NODE_PATH_DIR:/usr/bin:/bin" HOME="$(getent passwd "$RUN_USER" | cut -d: -f6)" \
    bash -c "cd '$REPO' && '$NPM' ci --omit=dev --no-audit --no-fund" \
    || die "npm ci failed; see the output above"
fi

# ------------------------------------------------------------ 3. permissions
say "Setting permissions for $RUN_USER"
SERIAL_GROUP=""
for g in dialout uucp; do
  if getent group "$g" >/dev/null; then SERIAL_GROUP="$g"; break; fi
done
[ -n "$SERIAL_GROUP" ] || die "no dialout or uucp group on this system"
EXTRA_GROUPS=("$SERIAL_GROUP")
getent group audio >/dev/null && EXTRA_GROUPS+=(audio)
for g in "${EXTRA_GROUPS[@]}"; do
  if id -nG "$RUN_USER" | tr ' ' '\n' | grep -qx "$g"; then
    echo "   $RUN_USER is already in '$g'"
  else
    echo "   adding $RUN_USER to '$g'"
    run usermod -aG "$g" "$RUN_USER"
  fi
done
# Project data, audio uploads and the remembered Master/service state live
# here; the server must be able to write them.
for d in projects projects/data projects/audio projects/exports certs; do
  run mkdir -p "$REPO/$d"
done
run chown -R "$RUN_USER:$RUN_GROUP" "$REPO/projects" "$REPO/certs"
[ -d "$REPO/node_modules" ] && run chown -R "$RUN_USER:$RUN_GROUP" "$REPO/node_modules"

# HTTPS on HTTPS_PORT (Web MIDI from another device needs a secure origin).
# The server loads certs/tailscale.{crt,key}; put a `tailscale cert` pair
# there to use that instead. Otherwise: a self-signed one, valid 10 years.
if [ ! -f "$REPO/certs/tailscale.crt" ] || [ ! -f "$REPO/certs/tailscale.key" ]; then
  if command -v openssl >/dev/null; then
    say "Creating a self-signed HTTPS certificate in certs/"
    HOST="$(uname -n)"
    SAN="DNS:$HOST,DNS:$HOST.local,DNS:localhost,IP:127.0.0.1"
    for ip in $( (hostname -I 2>/dev/null || true) ); do
      case "$ip" in *:*) ;; *) SAN="$SAN,IP:$ip" ;; esac
    done
    as_user openssl req -x509 -newkey rsa:2048 -nodes -days 3650 \
      -subj "/CN=$HOST" -addext "subjectAltName=$SAN" \
      -keyout "$REPO/certs/tailscale.key" -out "$REPO/certs/tailscale.crt" 2>/dev/null \
      || warn "couldn't create the certificate; HTTPS stays off (HTTP still works)"
  else
    warn "no openssl: HTTPS stays off until certs/tailscale.crt + .key exist"
  fi
fi

# ---------------------------------------------------------- 4. systemd unit
disable_user_unit

if [ "$DRY" = 0 ] && ss -ltnH "sport = :$PORT" 2>/dev/null | grep -q . && ! systemctl is-active --quiet "$SERVICE"; then
  die "port $PORT is already in use (a server started with 'npm start'?). Stop it, then run this again."
fi

say "Writing $UNIT"
UNIT_TEXT="[Unit]
Description=Servo Web DAW (authoring server + headless playback service)
Documentation=file://$REPO/README.md
After=network-online.target sound.target
Wants=network-online.target

[Service]
Type=simple
User=$RUN_USER
Group=$RUN_GROUP
# Serial ports (ESP32 Master) and ALSA devices. Also granted through
# /etc/group; listed here so they apply even before a re-login.
SupplementaryGroups=${EXTRA_GROUPS[*]}
WorkingDirectory=$REPO
ExecStart=$NODE server/index.js
Environment=NODE_ENV=production
Environment=PORT=$PORT
Environment=HTTPS_PORT=$HTTPS_PORT
# Lets the server find a desktop's PipeWire/PulseAudio (Pi OS Desktop) so it
# doesn't grab a sound card the desktop is using. Harmless on Pi OS Lite.
Environment=XDG_RUNTIME_DIR=/run/user/$RUN_UID
# Optional overrides (see README, \"Running as a boot service\"). Without them
# the server resumes the Master, audio output and playback service it saved.
#Environment=AUTOSTART_SERIAL_PORT=/dev/serial/by-id/usb-Espressif_...-if00
#Environment=AUTOSTART_PROJECT_ID=REPLACE_WITH_REAL_PROJECT_ID
Restart=always
RestartSec=5
# Gives ffmpeg/aplay time to release the ALSA device before a restart.
TimeoutStopSec=10
StandardOutput=journal
StandardError=journal
SyslogIdentifier=$SERVICE

[Install]
WantedBy=multi-user.target
"
if [ "$DRY" = 1 ]; then
  printf '%s' "$UNIT_TEXT" | sed 's/^/   | /'
else
  # Keep AUTOSTART_* lines someone enabled in a previous install.
  if [ -f "$UNIT" ]; then
    while IFS= read -r line; do
      key="${line#Environment=}"; key="${key%%=*}"
      UNIT_TEXT="$(printf '%s\n' "$UNIT_TEXT" | sed "s|^#Environment=$key=.*|$line|")
"
    done < <(grep -E '^Environment=AUTOSTART_' "$UNIT" || true)
  fi
  printf '%s' "$UNIT_TEXT" > "$UNIT"
  chmod 644 "$UNIT"
fi

say "Enabling $SERVICE at boot and (re)starting it"
run systemctl daemon-reload
run systemctl enable "$SERVICE"
run systemctl restart "$SERVICE"

# ------------------------------------------------------------- 5. verify
if [ "$DRY" = 0 ]; then
  ok=0
  for _ in $(seq 1 15); do
    if curl -fsS -o /dev/null "http://localhost:$PORT/api/playback-service/status"; then ok=1; break; fi
    sleep 1
  done
  systemctl --no-pager --lines=8 status "$SERVICE" || true
  echo
  if [ "$ok" = 1 ]; then
    say "Installed. $SERVICE is running and starts on every boot."
  else
    warn "$SERVICE isn't answering on port $PORT yet; check: journalctl -u $SERVICE -e"
  fi
fi

IP="$( (hostname -I 2>/dev/null || true) | awk '{print $1}')"
cat <<EOF

  GUI:      http://${IP:-<this-machine>}:$PORT   (also http://$(uname -n).local:$PORT)
  Status:   systemctl status $SERVICE
  Logs:     journalctl -u $SERVICE -f
  Restart:  sudo systemctl restart $SERVICE
  Remove:   sudo bash deploy/install.sh --uninstall

  Next: open the GUI, open the project, connect the ESP32 Master
  (MIDI/HW -> Connect) and start the playback service (Service -> Start).
  Both are remembered, so after a power cut it all comes back by itself.
EOF
