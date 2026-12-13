#!/usr/bin/env bash
# Turns the Raspberry Pi's WiFi into an access point with a sign-in page
# (captive portal) that leads to the Motion DAW over HTTPS.
#
#   sudo bash deploy/install-access-point.sh                      # set up / update
#   sudo bash deploy/install-access-point.sh --ssid X --password Y
#   sudo bash deploy/install-access-point.sh --channel 36 --country NL   # 5 GHz
#   sudo bash deploy/install-access-point.sh --dry-run
#   sudo bash deploy/install-access-point.sh --uninstall
#
# Run deploy/install.sh first. Needs NetworkManager (Ubuntu Desktop, Raspberry
# Pi OS Bookworm or later).
#
# The WiFi radio can't stay joined to another network: use ethernet for the
# uplink. With ethernet plugged in, devices on the access point get internet
# through it (NAT) after the sign-in page. Without it everything but the
# internet still works. Cable changes are picked up by themselves.
#
# Sets up:
#   - NetworkManager profile motion-daw-ap (WPA2, 10.42.0.1/24, DHCP, NAT)
#   - /etc/NetworkManager/dnsmasq-shared.d/motion-daw-ap.conf
#   - /etc/motion-daw-ap.nft (sign-in firewall rules, only for the AP)
#   - motion-daw-portal.service (deploy/captive-portal.js)
#   - the AP address in the self-signed HTTPS certificate
set -euo pipefail

CON=motion-daw-ap
SERVICE=motion-daw-portal
DAW_SERVICE=servo-web-daw
UNIT="/etc/systemd/system/$SERVICE.service"
NFT_FILE=/etc/motion-daw-ap.nft
DNS_FILE=/etc/NetworkManager/dnsmasq-shared.d/motion-daw-ap.conf
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
AP_IP=10.42.0.1
PORTAL_PORT=8088
HTTPS_PORT="${HTTPS_PORT:-7891}"
SSID=motion-daw
PASSWORD=""
IFACE=""
# The ESP32 boards use ESP-NOW on 2.4 GHz channel 1: stay away from it.
CHANNEL=11
COUNTRY=""
FORCE=0; DRY=0; UNINSTALL=0

usage() { sed -n '2,14p' "$0" | sed 's/^# \{0,1\}//'; }
while [ $# -gt 0 ]; do
  case "$1" in
    --ssid) SSID="${2:?--ssid needs a name}"; shift 2 ;;
    --password) PASSWORD="${2:?--password needs a value}"; shift 2 ;;
    --iface) IFACE="${2:?--iface needs a name}"; shift 2 ;;
    --channel) CHANNEL="${2:?--channel needs a number}"; shift 2 ;;
    --country) COUNTRY="${2:?--country needs a code, e.g. NL}"; shift 2 ;;
    --https-port) HTTPS_PORT="${2:?--https-port needs a number}"; shift 2 ;;
    --force) FORCE=1; shift ;;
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
write() { # write FILE MODE < text
  if [ "$DRY" = 1 ]; then printf '   [dry-run] write %s:\n' "$1"; sed 's/^/      /'
  else # not `install /dev/stdin`: Ubuntu's Rust coreutils can't read a pipe there
    mkdir -p "$(dirname "$1")"; cat > "$1.new"; chmod "$2" "$1.new"; mv -f "$1.new" "$1"
  fi
}

[ "$DRY" = 1 ] || [ "$(id -u)" -eq 0 ] || die "run it with sudo: sudo bash deploy/install-access-point.sh"
command -v nmcli >/dev/null || die "NetworkManager (nmcli) is required"
[ "$(nmcli -t -f RUNNING general 2>/dev/null)" = running ] || die "NetworkManager isn't running"

if [ "$UNINSTALL" = 1 ]; then
  say "Removing the access point"
  run systemctl disable --now "$SERVICE" 2>/dev/null || true
  run nmcli connection delete "$CON" 2>/dev/null || true
  run rm -f "$UNIT" "$NFT_FILE" "$DNS_FILE"
  run systemctl daemon-reload
  say "Done. Saved WiFi networks are usable again (nmcli device wifi connect ...)."
  exit 0
fi

# ---------------------------------------------------------------- checks
[[ "$CHANNEL" =~ ^[0-9]+$ ]] || die "--channel must be a number"
[[ "$HTTPS_PORT" =~ ^[0-9]+$ ]] || die "--https-port must be a number"
[ "${#SSID}" -le 32 ] || die "--ssid can be at most 32 characters"
BAND=bg; [ "$CHANNEL" -le 14 ] || BAND=a
if [ -z "$IFACE" ]; then
  IFACE="$(nmcli -t -f DEVICE,TYPE,STATE device | awk -F: '$2=="wifi" && $3!="unmanaged" {print $1; exit}')"
fi
[ -n "$IFACE" ] || die "no WiFi device managed by NetworkManager (see: nmcli device)"
[[ "$IFACE" =~ ^[A-Za-z0-9_.-]+$ ]] || die "odd interface name: $IFACE"

# Keep the password on a re-run, unless a new one is given.
[ -n "$PASSWORD" ] || PASSWORD="$(nmcli -s -g 802-11-wireless-security.psk connection show "$CON" 2>/dev/null || true)"
if [ -z "$PASSWORD" ]; then PASSWORD="$(openssl rand -hex 5)"; fi
[ "${#PASSWORD}" -ge 8 ] && [ "${#PASSWORD}" -le 63 ] || die "the WiFi password must be 8 to 63 characters"

# Starting the AP drops whatever network this radio is joined to.
ACTIVE="$(nmcli -g GENERAL.CONNECTION device show "$IFACE" 2>/dev/null || true)"
if [ -n "$ACTIVE" ] && [ "$ACTIVE" != "$CON" ]; then
  if ! ip -4 route show default | grep -qv " dev $IFACE "; then
    [ "$FORCE" = 1 ] || [ "$DRY" = 1 ] || die "this machine is only online through WiFi ('$ACTIVE'). Starting the access point drops that, and any SSH session over it. Plug in ethernet first, or pass --force."
    warn "the only network connection is WiFi ('$ACTIVE'); it will drop"
  else
    warn "leaving WiFi '$ACTIVE'; reach this machine over ethernet or the access point from now on"
  fi
fi
# Another interface on the same subnet (typically ethernet set to "Shared to
# other computers") would clash, and couldn't be the uplink either.
CLASH="$(ip -4 -o addr show | awk -v i="$IFACE" -v n="${AP_IP%.*}." '$2 != i && index($4, n) == 1 {print $2; exit}')"
if [ -n "$CLASH" ]; then
  CLASH_CON="$(nmcli -g GENERAL.CONNECTION device show "$CLASH" 2>/dev/null || true)"
  MSG="$CLASH already uses the access point's network (${AP_IP%.*}.x), connection '$CLASH_CON'. If that is the ethernet uplink, it's set to share instead of to connect. Fix: sudo nmcli connection modify '$CLASH_CON' ipv4.method auto ipv4.addresses '' && sudo nmcli connection up '$CLASH_CON'"
  if [ "$DRY" = 1 ]; then warn "$MSG"; else die "$MSG"; fi
fi
if command -v ufw >/dev/null && ufw status 2>/dev/null | grep -q '^Status: active'; then
  warn "ufw is active and will block the access point until you run: sudo ufw allow in on $IFACE && sudo ufw route allow in on $IFACE"
fi

# -------------------------------------------------------------- packages
need=()
if command -v apt-get >/dev/null; then
  command -v nft >/dev/null || need+=(nftables)
  command -v dnsmasq >/dev/null || need+=(dnsmasq-base)
  command -v openssl >/dev/null || need+=(openssl)
  command -v iw >/dev/null || need+=(iw)
  if [ ${#need[@]} -gt 0 ]; then
    say "Installing: ${need[*]}"
    run apt-get update -qq
    run env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "${need[@]}"
  fi
else
  for c in nft dnsmasq openssl iw; do command -v "$c" >/dev/null || need+=("$c"); done
  [ ${#need[@]} -eq 0 ] || [ "$DRY" = 1 ] || die "install these first: ${need[*]}"
fi
NFT="$(command -v nft || echo /usr/sbin/nft)"

# The portal runs with the DAW service's account and Node.js.
RUN_USER="$(systemctl show -p User --value "$DAW_SERVICE" 2>/dev/null || true)"
NODE="$(sed -n 's/^ExecStart=\([^ ]*\) .*/\1/p' "/etc/systemd/system/$DAW_SERVICE.service" 2>/dev/null || true)"
if [ -z "$RUN_USER" ] || [ -z "$NODE" ]; then
  [ "$DRY" = 1 ] || die "the $DAW_SERVICE service isn't installed; run this first: sudo bash deploy/install.sh"
  RUN_USER="${RUN_USER:-${SUDO_USER:-$USER}}"; NODE="${NODE:-/usr/bin/node}"
fi

# ----------------------------------------------------------- certificate
CRT="$REPO/certs/tailscale.crt"; KEY="$REPO/certs/tailscale.key"
NEW_CERT=0
if [ ! -f "$CRT" ] || [ ! -f "$KEY" ]; then NEW_CERT=1
elif ! openssl x509 -in "$CRT" -noout -checkip "$AP_IP" | grep -q 'does match'; then
  if [ "$(openssl x509 -in "$CRT" -noout -subject | sed 's/^subject=//')" = "$(openssl x509 -in "$CRT" -noout -issuer | sed 's/^issuer=//')" ]; then
    NEW_CERT=1
  else
    warn "certs/tailscale.crt isn't self-signed, so it's left alone; browsers will also warn that it isn't for $AP_IP"
  fi
fi
if [ "$NEW_CERT" = 1 ]; then
  say "Creating a self-signed HTTPS certificate that includes $AP_IP"
  HOST="$(uname -n)"
  SAN="DNS:$HOST,DNS:$HOST.local,DNS:localhost,IP:127.0.0.1,IP:$AP_IP"
  for ip in $(ip -4 -o addr show scope global | awk '{sub("/.*","",$4); print $4}'); do
    [ "$ip" = "$AP_IP" ] || SAN="$SAN,IP:$ip"
  done
  if [ "$DRY" = 1 ]; then echo "   [dry-run] openssl req ... subjectAltName=$SAN"
  else
    mkdir -p "$REPO/certs"
    (umask 077; openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -subj "/CN=$HOST" \
      -addext "subjectAltName=$SAN" -keyout "$KEY.new" -out "$CRT.new" 2>/dev/null)
    [ ! -f "$CRT" ] || cp -p "$CRT" "$CRT.bak"
    [ ! -f "$KEY" ] || cp -p "$KEY" "$KEY.bak"
    chown "$RUN_USER:" "$CRT.new" "$KEY.new"; chmod 644 "$CRT.new"
    mv "$KEY.new" "$KEY"; mv "$CRT.new" "$CRT"
  fi
fi

# ------------------------------------------------------------------- DNS
# Connectivity-check names always resolve to the portal, uplink or not.
say "Writing the portal's DNS, firewall and service files"
{
  echo "# Written by deploy/install-access-point.sh"
  for d in captive.apple.com connectivitycheck.gstatic.com connectivitycheck.android.com \
           www.msftconnecttest.com www.msftncsi.com detectportal.firefox.com \
           nmcheck.gnome.org connectivity-check.ubuntu.com; do
    echo "address=/$d/$AP_IP"
    echo "local=/$d/"
  done
  echo "# Windows compares this one with a fixed address"
  echo "address=/dns.msftncsi.com/131.107.255.255"
} | write "$DNS_FILE" 644

# -------------------------------------------------------------- firewall
# NetworkManager does the NAT. This only holds back devices that haven't been
# through the sign-in page, which is what makes it pop up.
write "$NFT_FILE" 644 <<EOF
# Written by deploy/install-access-point.sh
table inet motion_daw_ap
delete table inet motion_daw_ap
table inet motion_daw_ap {
  set released {
    type ipv4_addr
    flags timeout
  }
  chain prerouting {
    type nat hook prerouting priority dstnat; policy accept;
    iifname "$IFACE" ip daddr $AP_IP tcp dport 80 redirect to :$PORTAL_PORT
    iifname "$IFACE" ip daddr $AP_IP tcp dport 443 redirect to :$HTTPS_PORT
    iifname "$IFACE" ip saddr != @released tcp dport 80 redirect to :$PORTAL_PORT
  }
  chain forward {
    type filter hook forward priority filter - 5; policy accept;
    iifname "$IFACE" ip saddr != @released reject
  }
  chain input {
    type filter hook input priority filter - 5; policy accept;
    iifname != "$IFACE" tcp dport $PORTAL_PORT drop
  }
}
EOF

write "$UNIT" 644 <<EOF
[Unit]
Description=Motion DAW access point sign-in page (captive portal)
Documentation=file://$REPO/docs/access-point.md
After=network.target

[Service]
User=$RUN_USER
# "+": as root. Loading the rules also empties the list of signed-in devices.
ExecStartPre=+$NFT -f $NFT_FILE
ExecStart=$NODE $REPO/deploy/captive-portal.js
ExecStopPost=+-$NFT delete table inet motion_daw_ap
Environment=AP_IP=$AP_IP
Environment=PORTAL_PORT=$PORTAL_PORT
Environment=NFT=$NFT
# Lets it add signed-in devices to the firewall set, and nothing else.
AmbientCapabilities=CAP_NET_ADMIN
CapabilityBoundingSet=CAP_NET_ADMIN
NoNewPrivileges=yes
ProtectSystem=strict
PrivateTmp=yes
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF
run systemctl daemon-reload
run systemctl enable "$SERVICE"
run systemctl restart "$SERVICE"
if [ "$NEW_CERT" = 1 ]; then
  say "Restarting $DAW_SERVICE to load the new certificate"
  run systemctl restart "$DAW_SERVICE"
fi

# ---------------------------------------------------------- access point
if [ -n "$COUNTRY" ]; then
  [[ "$COUNTRY" =~ ^[A-Z]{2}$ ]] || die "--country must be two capitals, e.g. NL"
  run iw reg set "$COUNTRY"
  echo "options cfg80211 ieee80211_regdom=$COUNTRY" | write /etc/modprobe.d/motion-daw-wifi-country.conf 644
elif [ "$BAND" = a ]; then
  warn "5 GHz usually needs --country XX, or the access point won't start"
fi
say "Creating the access point '$SSID' on $IFACE, channel $CHANNEL"
if ! nmcli -g connection.id connection show "$CON" >/dev/null 2>&1; then
  run nmcli connection add type wifi ifname "$IFACE" con-name "$CON" autoconnect no ssid "$SSID"
fi
# pmf disabled (1): the Pi's WiFi firmware doesn't do protected management
# frames as an access point. Priority 100: wins from saved WiFi networks.
MOD=(nmcli connection modify "$CON"
  connection.interface-name "$IFACE" connection.autoconnect yes connection.autoconnect-priority 100
  connection.autoconnect-retries 0
  802-11-wireless.ssid "$SSID" 802-11-wireless.mode ap
  802-11-wireless.band "$BAND" 802-11-wireless.channel "$CHANNEL" 802-11-wireless.powersave 2
  802-11-wireless-security.key-mgmt wpa-psk 802-11-wireless-security.proto rsn
  802-11-wireless-security.pairwise ccmp 802-11-wireless-security.group ccmp
  802-11-wireless-security.pmf 1
  ipv4.method shared ipv4.addresses "$AP_IP/24" ipv6.method disabled)
if [ "$DRY" = 1 ]; then echo "   [dry-run] ${MOD[*]} 802-11-wireless-security.psk ****"
else "${MOD[@]}" 802-11-wireless-security.psk "$PASSWORD"; fi
run nmcli radio wifi on

cat <<EOF

   WiFi name:  $SSID
   Password:   $PASSWORD
   DAW:        https://$AP_IP/
   Log:        journalctl -u $SERVICE -f

EOF
# Last, because it can cut the SSH session this runs in.
say "Starting the access point"
run nmcli --wait 30 connection up "$CON" \
  || die "the access point didn't start; see: journalctl -u NetworkManager -n 50"
[ "$DRY" = 1 ] || say "Ready. Join '$SSID' and the sign-in page should open."
