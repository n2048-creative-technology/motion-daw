# The Pi as its own WiFi access point

`deploy/install-access-point.sh` makes the Raspberry Pi advertise its own
WiFi network. Joining it opens a sign-in page that leads to the DAW over
HTTPS. With ethernet plugged into the Pi, devices on that network also get
internet through it.

Needs NetworkManager (Ubuntu Desktop, Raspberry Pi OS Bookworm or later)
and the DAW installed as a service with `deploy/install.sh`.

## Set it up

Plug in ethernet first: the WiFi radio leaves any network it had joined, so
an SSH session over WiFi drops. The script stops if WiFi is the only
connection (`--force` overrides that).

```bash
cd ~/motion-daw
sudo bash deploy/install-access-point.sh --ssid motion-daw --password 'at-least-8-characters'
```

Without `--password` it makes one up and prints it. Running the script again
keeps the password. `--dry-run` only shows what it would do.

If the HTTPS certificate doesn't cover the access point's address yet, the
script replaces the self-signed one and restarts the DAW, which stops
playback. Browsers then ask to accept the certificate once more.

## Use it

1. Join the WiFi network. The sign-in page opens by itself; if not, go to
   `http://10.42.0.1/`.
2. Press **Open Motion DAW**.
3. Accept the certificate warning (once per browser).

Phones, tablets and Macs show the sign-in page in a small window of their
own, which has no Web MIDI and may refuse a self-signed certificate. There
the button leads to a page with the address to open in the normal browser:
**`https://10.42.0.1/`**. For MIDI use Chrome or Edge.

A device stays signed in for 12 hours, or until the Pi restarts. The DAW is
reachable without signing in; only the internet waits for it.

## After a reboot

The access point comes back by itself, with nobody logged in. The WiFi
profile starts automatically, ahead of other saved networks, and the
sign-in page runs as the `motion-daw-portal` service. Signed-in devices
have to press the button again to get internet.

```bash
nmcli -f NAME,DEVICE,STATE connection show --active      # motion-daw-ap: activated
systemctl is-active motion-daw-portal servo-web-daw      # active, twice
```

## Network

| | |
|---|---|
| Pi's address | `10.42.0.1`, DHCP and DNS for `10.42.0.0/24` |
| Uplink | NAT through ethernet, whenever the cable is in. Devices can then also reach the ethernet network. |
| WiFi channel | 11 (2.4 GHz). The ESP32 boards use channel 1, so don't move it near that. `--channel 36 --country NL` uses 5 GHz instead. |

Anyone with the WiFi password can open the DAW and move the motors.

## How it works

| Part | What it does |
|---|---|
| `motion-daw-ap` (NetworkManager profile) | The WiFi network, DHCP, DNS and NAT |
| `/etc/NetworkManager/dnsmasq-shared.d/motion-daw-ap.conf` | Points the addresses that phones and laptops use to test a connection at the Pi, with or without an uplink |
| `/etc/motion-daw-ap.nft` | Sends port 80 to the sign-in page and port 443 on the Pi to the DAW (7891), and blocks the internet until a device has signed in |
| `motion-daw-portal` (`deploy/captive-portal.js`) | The sign-in page. Its button adds the device to the firewall's `released` list |

The sign-in page is plain HTTP because the small sign-in windows may reject
a self-signed certificate. The DAW behind it is HTTPS.

## Troubleshooting

| Symptom | What to do |
|---|---|
| The network doesn't appear | `journalctl -u NetworkManager -n 50`. On 5 GHz, pass `--country`. |
| No sign-in page | Open `http://10.42.0.1/`. Check `systemctl status motion-daw-portal`. The device may still be signed in. |
| Joined, but no address or no page at all | An active `ufw` blocks it: `sudo ufw allow in on wlan0 && sudo ufw route allow in on wlan0` |
| Android says the network has no internet | Normal without ethernet. Choose to stay connected. |

## Remove it

```bash
sudo bash deploy/install-access-point.sh --uninstall
```
