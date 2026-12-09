# ESP32 hardware: setup and troubleshooting

How the Servo Web DAW drives real servos through the
[servo-motion-controller](https://github.com/n2048-creative-technology/servo-motion-controller)
boards: what to flash and configure on the ESP32s, how to connect them to
this app, how to link motion tracks to them, and what to check when
something doesn't move.

The firmware itself (building, flashing, calibration, its own web UI) is
documented in that repository. This page covers the parts that concern this
app, and links there for the rest.

## How it fits together

```
 Web DAW server ──USB serial──▶ Master ESP32 ──ESP-NOW radio──▶ Node 1  (pan/tilt servos + light)
 (this app)      newline JSON    (bridge only)                 ▶ Node 2
                                                               ▶ Node …
```

- **Master**: one board plugged into the computer running this server, over
  USB-C. It drives no servos. It forwards the server's commands to the
  Nodes over ESP-NOW (direct ESP32-to-ESP32 radio, no WiFi router), and
  reports which Nodes it can hear.
- **Node**: one board per pan/tilt head. It has its own **Node ID** (1–250)
  and drives two servos (pan = X on pin D10, tilt = Y on pin D3) plus a
  relay/light on D7. Nodes are usually powered on their own, not plugged
  into the computer.
- **This app** sends one move per Node 20 times a second while the transport
  plays, records or runs the playback service, e.g.
  `{"node":3,"x":120.5,"y":90}`. It also polls the Master's node list
  (`{"cmd":"list"}`) every 2 s. The full wire format is in the controller's
  [docs/serial-protocol.md](https://github.com/n2048-creative-technology/servo-motion-controller/blob/main/docs/serial-protocol.md).

## 1. Prepare the boards

Do this once per board, following the controller repository's README.

1. **Flash every board, Master and Nodes, with the same firmware build.**
   Master and Nodes check a packet version and silently ignore boards on a
   different build. A Node on older firmware simply never shows up.
2. **Wire each Node** as in the controller's
   [docs/wiring.md](https://github.com/n2048-creative-technology/servo-motion-controller/blob/main/docs/wiring.md).
   - Power the servos from their own 5–6 V supply sized for both servos,
     never from the XIAO's pins, and tie its ground to the XIAO's GND.
   - Missing common ground is the classic cause of servos that jitter or
     don't move.
   - An undersized supply makes a Node reset during fast moves.
3. **Set each board's role.** Join the board's own WiFi (`ServoRig-XXXXXX`,
   default password `servo1234`) and open `http://192.168.4.1/`. Then go to
   Settings → Network and reboot after changing anything there:
   - one board → **Master**
   - every other board → **Node**, each with a **unique Node ID** (1–250).
     Two Nodes with the same ID both react to commands for that ID.
4. **Calibrate each Node's servos** (Settings → per-axis min/max angle and
   pulse, invert). The Node clamps every incoming angle to its own
   calibration, so this sets the real travel limits.

All boards must share the firmware's fixed WiFi channel (`AP_WIFI_CHANNEL`,
1 by default). That only matters if you change it, in which case reflash
every board.

## 2. Connect the Master to this app

1. Plug the Master into the server computer over USB-C. On Linux it appears
   as `/dev/ttyACM0` (or `ttyACM1`, …).
2. In the GUI: **🎛 MIDI/HW → ⟳ → pick the port → Connect.**
   - The list shows each USB device's serial number. With several ESP32s
     plugged in (for example a Master and a Node both on USB while setting
     up), they otherwise look identical.
   - Ports the server isn't allowed to open are marked
     "no permission (group …)" (see Troubleshooting).
3. Within a couple of seconds the status pill shows `serial: /dev/ttyACM…`.
   The board is saved in the open project (as its stable
   `/dev/serial/by-id/…` name), like the project's audio output. From
   then on the server connects to it by itself: at startup, when the
   project is opened or its service starts, and within 3 s of the board
   being plugged back in. **Disconnect** pauses that until you connect
   again.
   If you picked a board that isn't a Master (it doesn't answer the node
   list), you get a ⚠ and a message after about 4 s. Disconnect and pick
   the other port.

### Serial port permissions (Linux)

Serial ports belong to a group: **`uucp`** on Arch-based systems,
**`dialout`** on Debian / Ubuntu / Raspberry Pi OS. The account that runs
the server must be in it:

```bash
ls -l /dev/ttyACM0                 # shows the group, e.g. root uucp
sudo usermod -aG uucp "$USER"      # or: dialout
```

Then **log out of the desktop and back in** (or reboot), and start the
server again. Group membership only applies to processes started from a
login session that began after the `usermod`. Terminals already open, and
servers started from them, keep the old groups.

To use the ports right away without logging out, start the server from a
shell that has the group:

```bash
newgrp uucp      # or: newgrp dialout
npm start
```

If Connect still says "Permission denied", the message tells you which of
the two situations you're in: not in the group yet, or in it but the
server was started from an older session.

The boot service installed by `sudo bash deploy/install.sh` adds the
account to the group itself, and picks it up every time it starts, so no
logout or reboot is needed for it (see
[install-raspberry-pi.md](install-raspberry-pi.md#3-what-the-installer-changes)).

## 3. Link motion tracks to Nodes

Open a motion track's dialog (tap its name) and choose a **Hardware node**
and **Axis**:

- **Hardware node** lists the Nodes the Master reports. For each it shows:
  - online/offline (heard within the last 5 s)
  - its actual pan/tilt and light state
  - which other tracks already use it

  It also offers **All nodes (broadcast)** (node 0) and **Other node id…**,
  for a Node that isn't powered up yet. The list updates live while the
  dialog is open.
- **Axis**: `x` = pan (D10), `y` = tilt (D3), `relay` = the light on D7.
  A `relay` track is on/off: its values are 1 (on) and 0 (off), held from
  each point to the next, and its mixer fader becomes an ON/OFF switch.
  Assigning `relay` to a track with older data splits it at the middle of
  its old Min–Max.

**Values are sent as angles in degrees.** A motion track's value goes to
the Node unchanged, so set the track's **Min/Max** to the range of the
servo as calibrated on the Node. New tracks are 0–180, while the
controller's default calibration is 0–270°. Anything outside the Node's
calibrated range is clamped by the Node.

When the hardware moves:

| Situation | What drives the motors |
|---|---|
| Transport playing / recording | Every linked, **Enabled** track, 20 moves/s per Node. Armed tracks follow the live MIDI fader while recording. |
| Stopped or paused | Moving a bound MIDI fader sends its value directly. Seeking does not move the motors. |
| Playback service running | Only the service: a GUI pressing Play then previews in the browser only. |

Unticking a track's **Enabled** box keeps it off the hardware. One move
command carries all axes of a Node; an axis no track drives holds its last
position.

## 4. Unattended installations (boot service)

The playback service runs inside the server, not in a browser, and its
on/off state is saved: a server that restarts while the service was
running resumes it, connecting the project's Master and audio output.
To survive a reboot the server itself has to start at boot:

```bash
sudo bash deploy/install.sh
```

This installs the dependencies, sets the serial/audio permissions, and
enables the systemd service. On a Raspberry Pi 5, follow
[install-raspberry-pi.md](install-raspberry-pi.md) from a blank SD card.
Hardware points:

- The service's user must be in the serial group (see above). The
  installer adds it and the service gets it at its next start. Only the
  per-user variant (`install-user-service.sh`) needs a **reboot** after the
  `usermod`, because systemd's user manager keeps the groups it started
  with.
- Two server processes can't share the Master: run either the boot
  service or `npm start`, not both. (The installer refuses while
  something already listens on port 7890.)
- `ls -l /dev/serial/by-id/` shows which `ttyACM` each board is right
  now; the saved by-id name follows the board, whatever number it gets.

## Testing without boards

`npm run virtual-esp32` plays a Master with Nodes on a virtual serial port,
with a monitor page showing every move that arrives. See the README's
"Testing without hardware". It answers the node list like the real Master;
`--nodes 1,2,3` picks the Node IDs and `--offline 3` makes one report as
not heard from.

## Troubleshooting

| Symptom | Likely cause | What to do |
|---|---|---|
| Connect does nothing, or says "Permission denied" | The server's user isn't in the port's group, or the server was started before you were added | See [Serial port permissions](#serial-port-permissions-linux). The message says which case it is. |
| Port missing from the list | Board not enumerated: charge-only USB cable, unpowered hub, board crashed | Use a data cable, replug, press ⟳. `ls /dev/ttyACM*` should show it. |
| Connected, but ⚠ "doesn't answer the node-list request" | You connected to a **Node** (or a Standalone board), not the Master | Disconnect, pick the other port (compare serial numbers), or set that board to Master in Settings → Network and reboot it. |
| Connected, Master answers, but no Nodes listed | Nodes powered off, out of range, set to Standalone, on a different firmware build, or on a different WiFi channel | Check each Node's Settings → Network (Node role + ID). Reflash all boards with the same build. On the Master's serial console, `[NET] ignoring packet with protocol version…` names a board on mismatched firmware. |
| A Node listed as **offline** | The Master heard it once, but not in the last 5 s (it never forgets Nodes) | Power or range problem on that Node. It comes back online by itself when heard again. |
| Plays from the GUI, but the servos don't move when the playback service runs | The service status line (⚙ Service) says why | It shows `motors: 20 moves/s (node …)` while it sends. A ⚠ means serial isn't connected, no enabled track is linked to a node, or the linked tracks have no points. The service uses the project as saved when it started: restart it after relinking tracks. The server log also prints `[service] looping …` with the serial port and linked tracks. |
| Node listed and online, but the servo doesn't move | Track not linked to that Node/axis, track **Enabled** unticked, transport not playing, or a wiring/power problem | Check the track dialog, and press Play. To split app from hardware, run the same project against `npm run virtual-esp32`: if the moves appear in its monitor, the app side is fine and the problem is on the Node (servo supply, common ground, calibration). |
| Servo moves only part of its range, or stops at a limit | Track Min/Max doesn't match the Node's calibration, or the Node's calibration limits it | Set the track's Min/Max to the servo's degrees. Check the Node's Settings calibration. |
| Servo jitters or twitches at rest | No common ground between the servo supply and the XIAO, or a weak supply | Wire as in the controller's wiring doc. |
| Node resets during fast or large moves | Servo current spikes brown out the board | Bigger servo supply, bulk capacitor near the servo, servos not powered from the XIAO. |
| Movement stutters when a phone is connected to a Node's WiFi | Phone traffic competes with ESP-NOW on the Node's single core | Expected, and recovers on its own. Avoid browsing a Node's web UI during a show. |
| Two heads move together | Two Nodes share a Node ID | Give each a unique ID in Settings → Network. |
| After a reboot the service talks to the wrong board | `ttyACM` numbers swapped, and `AUTOSTART_SERIAL_PORT` names a `ttyACM` path | Remove the override (the project's saved by-id name follows the board), or set it to the `/dev/serial/by-id/…` path. |
| The service log says `serial NOT connected` | The Master was never connected for this project, or it's unplugged | Connect once in 🎛 MIDI/HW with the project open; it's saved and reconnected from then on. The log shows `[serial] waiting for …` while it's unplugged. |
| Light never switches | Track axis isn't `relay`, the track is all 0 (off), or the relay module is active-low | Check the axis and the curve. Tick **Active low** in the Node's Settings → Relay / Light. |
