# Installing on a Raspberry Pi 5 (boot service)

This sets up a Raspberry Pi 5 so the web DAW starts on its own at power-on,
with nobody logged in, and resumes looping the installation's project:
motion through the ESP32 Master and, if configured, multichannel audio.
The authoring GUI stays reachable from any browser on the network.

One script does the work: `deploy/install.sh`. This page covers what to do
before it, what it changes and why, and how to check and maintain it.

## 1. Prepare the Pi

- **OS:** Raspberry Pi OS (64-bit), Bookworm or later, or Ubuntu. Use **Lite** for an
  installation with no screen, or **Desktop** if a monitor is attached.
  Flash it with Raspberry Pi Imager and, in its settings, set the hostname
  (e.g. `motion-daw`), a user name and password, WiFi if needed, and
  **enable SSH**.
- **Power:** use the official 27 W (5 V / 5 A) USB-C supply. With a weaker
  supply the Pi 5 limits USB current, and the ESP32 Master or a USB audio
  interface can drop out.
- **Audio:** the Pi 5 has **no headphone jack**. Audio goes out over HDMI,
  a USB audio interface, or an audio HAT. Multichannel installations need a
  USB interface or HAT with that many outputs.
- **ESP32 Master:** plug it into a USB port. It shows up as
  `/dev/ttyACM0` and under `/dev/serial/by-id/`.

Log in (`ssh <user>@motion-daw.local`) and get the code:

```bash
sudo apt update && sudo apt install -y git
git clone https://github.com/n2048-creative-technology/motion-daw.git
cd motion-daw
```

Clone it into the home directory of the account that will run the
service, not into `/root` and not with `sudo git clone`.

## 2. Install the service

```bash
sudo bash deploy/install.sh
```

The service runs as the account you ran `sudo` from (never as root). To
use another account: `sudo bash deploy/install.sh --user pi`. To see what
it would do without changing anything: `--dry-run`.

It takes a few minutes the first time (packages and `npm ci`). At the end
it prints the service status and the GUI address,
`http://motion-daw.local:7890`.

## 3. What the installer changes

| Step | What | Why |
|---|---|---|
| Packages | `nodejs` + `npm` (if Node < 18 or missing), `ffmpeg` (also provides `ffprobe`), `alsa-utils` (`aplay`), `pulseaudio-utils` (`pactl`; `libpulse` on Arch), `curl` | Node runs the server. ffmpeg/ffprobe mix the audio. aplay lists and plays ALSA devices. pactl reads the outputs and channel counts of a desktop's PipeWire/PulseAudio. Without ffmpeg/aplay the service still runs, motion-only. |
| `npm ci --omit=dev` | `node_modules/`, as the service account | `serialport` has prebuilt arm64 binaries. If it ever has to compile, the script installs `build-essential` + `python3` and retries. |
| Group `dialout` | `usermod -aG dialout <user>` (`uucp` on Arch) | `/dev/ttyACM*` belongs to `root:dialout`, mode 660. Without the group, Connect says "Permission denied". |
| Group `audio` | `usermod -aG audio <user>` | `/dev/snd/*` belongs to `root:audio`. A desktop login grants access through logind, but a boot service has no login, so it needs the group to open `hw:` devices. |
| Ownership | `projects/` and `certs/` owned by the service account | The server saves projects, uploaded audio, exports, the remembered Master (`projects/serial.json`) and the service state (`projects/service.json`) there. |
| HTTPS certificate | `certs/tailscale.crt` + `.key`, self-signed, 10 years, for `<hostname>`, `<hostname>.local` and the Pi's IPs. Created only if missing. | Chrome only allows Web MIDI on HTTPS (or localhost). Accept the warning once per browser at `https://motion-daw.local:7891`. A `tailscale cert` pair saved under those names is used instead. |
| systemd unit | `/etc/systemd/system/servo-web-daw.service`, enabled and started | Starts at boot (`multi-user.target`) with no login, restarts 5 s after a crash, logs to the journal. |
| User service | disables and removes `~/.config/systemd/user/servo-web-daw.service` if present | That's the variant from `install-user-service.sh`. Two servers would fight over port 7890 and the Master. |

The unit sets `SupplementaryGroups=dialout audio`, so the service gets
both groups the moment it starts. **No reboot or re-login is needed**, even
right after the `usermod`. Your own SSH shell only gets the new groups at
your next login, which matters only if you run `npm start` by hand.

Group memberships stay when you uninstall.

### Doing it by hand

The same steps without the script, for user `pi` and a checkout in
`/home/pi/motion-daw`:

```bash
sudo apt install -y nodejs npm ffmpeg alsa-utils pulseaudio-utils
cd ~/motion-daw && npm ci --omit=dev
sudo usermod -aG dialout,audio pi
sudo tee /etc/systemd/system/servo-web-daw.service >/dev/null <<'EOF'
[Unit]
Description=Servo Web DAW
After=network-online.target sound.target
Wants=network-online.target

[Service]
User=pi
SupplementaryGroups=dialout audio
WorkingDirectory=/home/pi/motion-daw
ExecStart=/usr/bin/node server/index.js
Environment=PORT=7890
Environment=HTTPS_PORT=7891
Environment=XDG_RUNTIME_DIR=/run/user/1000
Restart=always
RestartSec=5
TimeoutStopSec=10

[Install]
WantedBy=multi-user.target
EOF
sudo systemctl daemon-reload
sudo systemctl enable --now servo-web-daw
```

`XDG_RUNTIME_DIR` must name the service account's uid (`id -u pi`). It
lets the server see a desktop's PipeWire on Pi OS Desktop so it doesn't
grab a sound card the desktop is using. On Pi OS Lite it does nothing.

## 4. First run: make it play by itself

Once, from a browser on the same network:

1. Open `http://motion-daw.local:7890` and open (or import) the project.
2. 🎛 MIDI/HW → ⟳ → pick the Master's port → **Connect**. This is saved in
   the project as the board's `/dev/serial/by-id/…` name.
3. Optional: ⚙ Service → **Audio output**: pick the HDMI/USB/HAT device.
4. ⚙ Service → **Start**.

Then unplug the power and plug it back in. Once the Pi has booted, the
loop runs again with no browser open. The Master, the audio output and the
running service are all remembered (see the README's "Running as a boot
service").

### 7.1 USB interface on a desktop system

On Ubuntu Desktop or Pi OS Desktop, PipeWire owns the sound cards. The
server then plays through PipeWire and reads the channel counts with
`pactl`, which the installer adds.

1. USB cards often start in stereo. Switch to the 7.1 profile, as the
   desktop user (names differ per card; PipeWire normally remembers it):

   ```bash
   pactl list cards | grep -E "Name:|output:|pro-audio|Active Profile"
   pactl set-card-profile <card name> output:analog-surround-71
   pactl list sinks short      # should show "8ch"
   ```
2. In ⚙ Service → **Audio output**, pick the card under **System sound
   server**. Its `hw:` entry stays blocked while PipeWire owns the card.
3. Play a short sound on channels 1 to 8 in turn and note which jack it
   comes out of. Surround channel order can differ from the jack order.

PipeWire runs inside the user's session. If the Pi doesn't log in to the
desktop by itself, start that session at boot with
`sudo loginctl enable-linger <user>`, and check the sound after a reboot.

### MIDI controllers: use the HTTPS address

MIDI runs in the browser, so plug the controller into the computer that has
the DAW open, not into the Pi. Browsers only allow it over HTTPS:

1. In Chrome or Edge, open `https://<Pi's address>:7891`. Type the
   `https://`; plain `http://` doesn't work on that port.
2. At the certificate warning choose **Advanced → Proceed** (normally once
   per browser).
3. Turn on MIDI in the DAW and allow access when the browser asks.

Safari and iPad browsers don't support Web MIDI.

The certificate lists the Pi's addresses from when it was made, and the
installer keeps an existing one. If the Pi's IP has changed, use
`https://<hostname>.local:7891`, or make a new certificate (this restarts
the server, so stop the motors first):

```bash
rm certs/tailscale.crt certs/tailscale.key
sudo bash deploy/install.sh
```

### The Pi's own WiFi network

To reach the DAW without an existing network, make the Pi an access point
with a sign-in page: see [access-point.md](access-point.md).

## 5. Check, update, remove

```bash
systemctl status servo-web-daw                      # active (running)
journalctl -u servo-web-daw -f                      # live log
journalctl -u servo-web-daw -b                      # log since this boot
curl localhost:7890/api/playback-service/status     # "running": true
sudo systemctl restart servo-web-daw
```

Check that the running service has its groups (`dialout` is gid 20 and
`audio` gid 29 on Pi OS):

```bash
grep Groups /proc/$(systemctl show -p MainPID --value servo-web-daw)/status
```

Restarting the service stops any motion and audio that's playing. If it says
the unit isn't found, the server was started another way: use
`systemctl --user restart servo-web-daw` for the one from
`install-user-service.sh`, or Ctrl+C and `npm start` for one started by hand.

**Update** after pulling new code. This reinstalls dependencies and
restarts the service. Project data, the HTTPS certificate and any
`AUTOSTART_*` override you enabled are kept:

```bash
cd ~/motion-daw && git pull && sudo bash deploy/install.sh
```

**Force a project or port at every boot** (optional; normally the saved
state is used):

```bash
sudo systemctl edit --full servo-web-daw   # uncomment AUTOSTART_PROJECT_ID / AUTOSTART_SERIAL_PORT
sudo systemctl restart servo-web-daw
```

**Remove** the service (projects and group memberships are kept):

```bash
sudo bash deploy/install.sh --uninstall
```

## Troubleshooting

| Symptom | Cause | What to do |
|---|---|---|
| Installer stops with "port 7890 is already in use" | A server started with `npm start` is still running | Stop it (Ctrl+C in its terminal, or `ss -ltnp 'sport = :7890'` shows the PID) and run the installer again. |
| Installer warns "isn't answering on port 7890" | The server crashed at start | `journalctl -u servo-web-daw -e` shows the error. A `serialport` binding error means `npm ci` didn't finish: run the installer again. |
| `motion-daw.local` doesn't resolve | mDNS blocked, or a Windows PC without Bonjour | Use the IP the installer printed (`hostname -I` on the Pi). |
| Connect says "Permission denied" | The service account isn't in `dialout` | `id <user>` should list it. Run the installer again, which adds it and restarts the service. |
| Audio output list is empty | ffmpeg/alsa-utils missing, or no `audio` group | `aplay -l` as the service account. Run the installer again. |
| "could not determine … channel count" on Pi OS Desktop | `pactl` is missing, so the server can't read PipeWire's outputs | `sudo apt install pulseaudio-utils` (or run the installer again), then pick the card under **System sound server**. |
| A 7.1 USB card shows only 2 channels | PipeWire has it on a stereo profile | `pactl list cards` shows its profiles; then `pactl set-card-profile <card name> output:analog-surround-71`. |
| No sound from HDMI | The monitor or amp is off, or HDMI audio wasn't chosen | Pick the HDMI device under ⚙ Service → Audio output. A Pi 5 has no analog jack. |
| The ESP32 disconnects under load | Undervoltage | `vcgencmd get_throttled` shows a non-zero value. Use the 27 W supply. |
| The service log says `serial NOT connected` after boot | The Master was never connected for this project, or it's unplugged | See [hardware-setup.md](hardware-setup.md#troubleshooting). |

More hardware troubleshooting is in [hardware-setup.md](hardware-setup.md).
