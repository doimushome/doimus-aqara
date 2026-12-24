# doimus-aqara

Doimus plugin for **Aqara / Lumi gateways over your own network** — it talks the gateway's
local LAN protocol (UDP, 16-character LAN key, no cloud account) and registers the Zigbee
sensors, switches, plugs and curtain motors the gateway reports.

## Where this fits next to the other two Aqara paths

| Plugin | Path | Needs |
|---|---|---|
| **doimus-aqara** (this one) | the gateway's **local LAN protocol** — UDP 9898 on your LAN, state pushed by the gateway, writes signed with the gateway's LAN key | the gateway's IP and its 16-character LAN key. No account, no internet |
| [doimus-xiaomi](../doimus-xiaomi) | **Aqara / Mi Home devices through the Xiaomi Mi Cloud** | a Xiaomi account email + password; the plugin signs in to Xiaomi's cloud (and falls back to miIO over the LAN where it can) |
| [doimus-zigbee](../doimus-zigbee) | **Zigbee directly**, with a USB Zigbee coordinator (zigbee-herdsman) — no Aqara gateway at all | a Zigbee stick; devices are paired to it, not to a gateway |

Pick this plugin when you already own an Aqara/Xiaomi gateway and want your sub-devices to
keep working with no cloud dependency. Pick `doimus-xiaomi` when you want the account view
of everything. Pick `doimus-zigbee` when you would rather not run a gateway at all.

## Setup

The gateway has to be told to expose its local protocol, and it shows you the 16-character
LAN key when you do. The vendor's own protocol document sets that key from the **Mi Home
app** (§2: "在米家智能家庭APP上对网关设置KEY … 随机的16个字节长度的字符串KEY"), and the
community walkthrough for that app is what is reproduced here.

1. **Check the gateway.** It must expose the local protocol: the **Mi/Xiaomi gateway v2**
   (`DGNWG02LM` — the one with the radio/speaker; the v1 has too little space for the local
   protocol) on firmware **`1.4.1_141.0141` or later**, per the upstream plugin's own
   prerequisites. Gateways sold for the Aqara Home app usually do not offer the setting —
   see [Limits](#limits).
2. **Enable the local protocol and read the key** in the **Mi Home** app, on the same
   account the gateway is bound to (the app's region must be *Mainland China*, per the
   community walkthrough):
   1. Open the gateway's page in Mi Home.
   2. Tap the **⋮** (three dots) at the top right → **About** (or, on iOS, the blank area
      under *Tutorial*).
   3. Tap the **firmware version number** repeatedly (about 5 times) until the developer
      options appear — two extra entries on Android, three on iOS.
   4. Open the **LAN / local network protocol** entry and switch **LAN functions** on.
      The app now shows a **password**: that 16-character string is the **LAN key**.
      Note it down, then confirm with **OK**. Changing the setting later regenerates the key.
   5. Open the second extra entry if it is there and note the address after `localIp` — the
      gateway's LAN IP.
3. **Reserve the IP** in your router so the gateway does not move (the plugin stores it in
   the config; it does not chase a changed address).
4. **Install this plugin** in the Doimus app's **Add plugin** catalog (or paste this repo's
   git URL under **Manual**) and open **Configure**.
5. **Add a gateway row** — *Name* (optional, shown as a prefix on its devices), *Gateway
   IP*, and *LAN key* (the 16 characters from step 2). Tap **Scan** next to the IP if you
   want the plugin to look for gateways on your network with a `whois` broadcast.
6. **Save.** The app runs the connection test and reports
   `Connected — 1 gateway(s), 6 device(s) found.`; the devices appear in the dashboard
   within a second or two and their state updates arrive by push from then on.

The plugin is installable with an empty config: it then logs
*"No Aqara gateway configured yet — add a gateway IP address and its 16-character LAN key in
the plugin settings, then save."* and still answers the Test and Scan buttons.

Several gateways can be added (one row each); each keeps its own socket, key and
protocol-version detection, and device ids are namespaced per gateway.

## Config

| Field | Required | Description |
|---|---|---|
| `gateways` | no | Array of gateways. Empty installs fine; nothing is registered until a row is valid. |
| `gateways[].name` | no | Label shown as a prefix on the gateway's devices (`Hallway Temperature & Humidity Sensor`). Defaults to `Aqara`. |
| `gateways[].ip` | no (but a row needs it to start) | The gateway's LAN address. **Scan** runs the plugin's `discover` action; manual entry always works. |
| `gateways[].key` | no (but a row needs it to start) | The 16-character **LAN key** from step 2. Masked in the app (`format: "password"`) and redacted by the hub from every API response. |
| `poll_seconds` | no | Advanced. How often the gateway is re-read as a fallback, 10–300 s, default **30**. State changes are pushed immediately; the poll is what repairs a missed push. |

A row is skipped (with its reason logged) when it has no IP, the IP is not IPv4, the key is
not exactly 16 characters, or another row already uses that IP.

## Devices

Every sub-device the gateway lists becomes one Doimus device with a stable id
`aqara-<gatewayId>-<sid>` — `<gatewayId>` is the gateway's own id (`did`) when the gateway
reports one, otherwise its LAN address (`aqara-ip-192-168-1-50-…`) — plus `-1` / `-2` for a
two-gang model. Names are `<gateway name> <model label>`; the LAN protocol does not carry
the names you gave the devices in the vendor app.

| Model(s) | Doimus type | Capabilities | Notes |
|---|---|---|---|
| `sensor_ht` | `sensor` | `temperature`, `humidity`, `battery`, `battery_low`, `online` | both readings arrive in hundredths |
| `weather`, `weather.v1` | `sensor` | `temperature`, `humidity`, `pressure`, `battery`, `battery_low`, `online` | pressure in hPa, also hundredths |
| `motion`, `sensor_motion`, `sensor_motion.aq2` | `sensor` | `motion`, `battery`, `battery_low`, `online` | `motion` is set by `{"status":"motion"}` and cleared by `no_motion` |
| `magnet`, `sensor_magnet`, `sensor_magnet.aq2` | `sensor` | `contact`, `battery`, `battery_low`, `online` | `open` → `contact: true` |
| `sensor_wleak.aq1` | `sensor` | `leak`, `battery`, `battery_low`, `online` | `leak` / `no_leak` |
| `smoke`, `sensor_smoke` | `sensor` | `smoke`, `battery`, `battery_low`, `online` | `alarm` 1 or 2 = smoke, 0 = clear; a 64/32768 fault is not reported as smoke |
| `natgas`, `sensor_natgas` | `sensor` | `gas`, `battery`, `battery_low`, `online` | same `alarm` codes |
| `switch`, `sensor_switch`, `sensor_switch.aq2`, `sensor_switch.aq3`, `remote.b1acn01` | `sensor` | `active`, `battery`, `battery_low`, `online` | a click / double-click pulses `active` for 2 s |
| `86sw1`, `sensor_86sw1`, `sensor_86sw1.aq1`, `remote.b186acn01`, `remote.b186acn02` | `sensor` | `active`, `battery`, `battery_low`, `online` | one button |
| `86sw2`, `sensor_86sw2`, `sensor_86sw2.aq1`, `remote.b286acn01`, `remote.b286acn02` | `sensor` | `active`, `battery`, `battery_low`, `online` | **two devices** (left / right button) |
| `ctrl_neutral1`, `ctrl_neutral1.aq1`, `ctrl_ln1`, `ctrl_ln1.aq1`, `switch_b1lacn02`, `switch.b1lacn02`, `switch_b1nacn02`, `switch.b1nacn02` | `switch` | `on`, `online` | one-gang wall switch; writes `channel_0` |
| `ctrl_neutral2`, `ctrl_neutral2.aq1`, `ctrl_ln2`, `ctrl_ln2.aq1`, `switch_b2lacn02`, `switch.b2lacn02`, `switch_b2nacn02`, `switch.b2nacn02` | `switch` | `on`, `online` | **two devices**, one per gang; writes `channel_0` / `channel_1` |
| `plug`, `86plug`, `ctrl_86plug`, `ctrl_86plug.aq1` | `switch` | `on`, `online`, `power`, `energy` | `load_power` → `power` (W), cumulative `power_consumed` → `energy` (kWh) |
| `curtain`, `curtain.aq2`, `curtain.hagl04` | `blind` | `position`, `control`, `online` | `curtain_level` 0–100 maps straight to `position` (0 closed, 100 open); `control` accepts open / stop / close |

Commands are written back with the model's own payload: `on` → `channel_0`/`status` `on`/`off`,
curtain `position` → `curtain_level`, curtain `control` → `status` (`open`/`close`/`stop`). The
plugin never moves the state optimistically — a command is confirmed by the gateway's next
report, and a gateway that rejects the write has its own error logged (an invalid key is
retried once with a freshly fetched token).

Models outside the table are logged once —
`Unsupported Aqara model "cube" — skipped` — and never registered; nothing crashes.

### Actions

| Action | Where | What it does |
|---|---|---|
| `testConfig` | every config save (`doimus.test_action`) | connects to each configured gateway, enumerates its sub-devices, answers `Connected — N gateway(s), M device(s) found.` or `ok: false` with the reason the user can act on. Closes what it opened. |
| `discover` | the **Scan** button next to *Gateway IP* | sends the documented `{"cmd":"whois"}` broadcast to `224.0.0.50:4321` and lists the `iam` answers as candidates. An empty list is a valid answer — manual entry always stays available. |
| `aqara.device.refresh` | the device screen's **Refresh** (device-scoped) | re-reads that one sub-device now instead of waiting for the next poll |

## How it works

* **Transport.** One UDP socket per gateway on the protocol's port 9898 (joining multicast
  group `224.0.0.50` for the gateway's `heartbeat` and sub-device `report` frames). Requests
  are serialised, one datagram in flight at a time, each with a timeout. If 9898 is already
  taken by another service the plugin falls back to an ephemeral port, logs it, and polls.
* **Protocol version detection.** Both shapes of the documented protocol are supported —
  protocol 1 (`get_id_list` / `read_ack` / `write_ack`, a JSON string in `data`) and
  protocol 2 (`discovery` / `discovery_rsp` / `read_rsp` / `write_rsp`, a `params` array and
  the key at the top level). The configured IP cannot tell you which one the firmware
  speaks, so the plugin tries both and lets the ack's `cmd` (plus the gateway's
  `proto_version`) decide; the answer is remembered.
* **Write authentication.** A write carries a 32-hex-character key derived from the
  gateway's current 16-character token: `hex(AES-128-CBC(LAN key, iv, token))`, with the
  vendor document's fixed IV. Heartbeats rotate the token, so the plugin picks up a new one
  as soon as it sees it, and re-fetches on `Invalid key`.
* **State.** Push first (the gateway multicasts every report and heartbeat), poll as a
  fallback (`poll_seconds`, default 30 s) — the poll also picks up new sub-devices and prunes
  the ones that vanished. Guarded poller: one pass in flight at a time, recursive timeout,
  `unref()`'d timers, teardown flag, exponential backoff (capped at 5 min) while the gateway
  is unreachable, and `online: false` on every device of a gateway that dropped out. A
  device whose read merely failed once is not pruned.
* **Ids and maps.** One `Map` of devices per run (no companion map to leak), pruned in the
  same loop as registration; ids are built from the gateway id and the Zigbee sid, never
  from the device list.

## Limits

* **Which gateways work.** The implemented protocol is the one the vendor document
  describes, which is what the older Xiaomi/Aqara gateways expose after the key is set in
  the Mi Home app. Aqara-branded hubs that are configured through the **Aqara Home** app —
  the Aqara Hub `lumi.gateway.aqhm01`, the M1S/M2/M3 (`ZHWG15LM`, `ZHWG12LM`, …), the E1,
  the camera hubs — do not offer this setting (Home Assistant's own documentation lists
  `lumi.gateway.aqhm01` as unsupported for exactly this reason, and community sources
  report the v3 / M1S as incompatible). Those hubs speak a **different**, reverse-engineered
  protocol ("LANLink") that authenticates with an Aqara **cloud session token**, not a LAN
  key; it is deliberately not implemented here (this plugin is local-only, with no Aqara
  account — that is what `doimus-xiaomi` is for). If your gateway answers the `whois` scan
  or the test, it is running the supported protocol; if the test times out, it is not.
  **This is the biggest limitation, and it is not verified against hardware in this repo —
  treat the model/firmware list above as "the gateways the protocol document and the
  community describe", not "tested by us".**
* **The key cannot be verified at setup time.** In the documented protocol, reads
  (`get_id_list`, `read`) are not authenticated — only a `write` is. `testConfig` therefore
  proves reachability and counts the sub-devices, but a wrong key only shows up on the first
  command, as `the gateway rejected the LAN key (Invalid key)`. The app's Test button does
  not claim otherwise.
* **Push needs UDP 9898 on the hub host.** If something else already listens on 9898 (for
  example Home Assistant's `xiaomi_aqara` integration does, on its own host), the listener
  binds an ephemeral port instead: state then updates on the poll interval only, and the
  plugin logs that it is polling. Multicast also does not cross VLANs, Docker bridge
  networks or some Wi-Fi setups — same result, slower state.
* **No dimming, colour or light.** The mapped models in this protocol carry no brightness
  or colour capability, so there is no `light` device. (The gateway's own night light and
  illuminance reading are not registered either.)
* **Not mapped on purpose:** cube gestures (`cube`), the vibration sensor
  (`vibration`, `vibration.aq1`), door locks (`lock.aq1`, `lock.acn02`) and the
  air-conditioning companion (`acpartner.v3`) — Doimus has no honest state key for what the
  protocol reports for them (`rotate`, tilt/bed activity, unlock events, IR codes), and the
  lock has no control path at all. The AQ2 motion sensor's illuminance (`lux`) is not mapped
  either. They are logged and skipped.
* **Battery percentage is an estimate.** The gateway reports millivolts; the plugin maps
  2800–3300 mV onto 0–100 % and flags `battery_low` below 20 % — the same conversion Home
  Assistant uses. It is not a fuel gauge.
* **Names.** The LAN protocol returns no friendly names, so a device is named from its
  model (`Hallway Wall Switch 1`). Rename them in the Doimus app — the hub preserves your
  name, room and favourites across restarts and re-registration.
* **`active` pulses for 2 s.** Doimus has no momentary event key, so a button click sets
  `active: true` and clears it two seconds later.
* **Undocumented corners.** The vendor document is from 2017 and no gateway hardware was
  available while writing this plugin: the protocol shapes implemented here are the ones
  documented there and corroborated by the community implementations, and one worked example
  from the document (the write-key derivation) is asserted in the tests. Anything beyond
  that — extra firmware quirks, a gateway that answers with a field the document does not
  mention — is unverified.

## Tests

```bash
npm test
```

No dependencies, no network, no hardware: the suite runs with Node's own runner
(`node --test`) and covers 85 tests in five files.

| File | What it covers |
|---|---|
| `test/crypto.test.js` | the documented write-key derivation (the vendor document's worked example), the decrypt round trip on synthetic keys, key/token length handling |
| `test/protocol.test.js` | frame parsing, payload decoding for both protocol shapes (including the document's stray-space keys), sub-device id lists, read/write command building, `Invalid key` detection |
| `test/models.test.js` | every mapped family: hundredths scaling, invalid sentinels, battery millivolts, alarm codes, two-gang channels, curtain 255, per-protocol field names, and that unmapped models stay unmapped |
| `test/gateway.test.js` | the real transport against a fake socket: enumeration with protocol detection, the fallback from `get_id_list` to `discovery`, read/write framing, token rotation, the `Invalid key` retry, timeouts and close |
| `test/plugin.test.js` | a mocked hub API and a fake gateway: config validation, registration of the fixture device list, stable ids, pruning, pushed reports, the button pulse, command mapping, offline/reconnect/backoff, `testConfig`, `discover`, the device refresh action, `setConfig` and `stop` teardown |

The plugin's test seams are the `__`-prefixed exports on `index.js`: `__setTransport`
(swap the gateway client factory), `__setDiscovery` (swap the discovery runner),
`__pollOnce` (run one poll deterministically) and `__status` (inspect the run state).

## Credits

This plugin is an independent, clean-room reimplementation. The upstream reference for the
Aqara gateway plugin surface is
[snOOrz/homebridge-aqara](https://github.com/snOOrz/homebridge-aqara) (ISC, as declared by
its npm package metadata; the repository carries no LICENSE file). No code from it — or from
any other project — is included here; see [NOTICE](./NOTICE) for the attribution, the
licence text, the statement of changes and the protocol references consulted:

- the vendor's `绿米网关局域网通信协议 V1.0.7` document, distributed with
  [eltonfan/aqara-dotnet-sdk](https://github.com/eltonfan/aqara-dotnet-sdk) (Apache-2.0);
- [Danielhiversen/PyXiaomiGateway](https://github.com/Danielhiversen/PyXiaomiGateway) (MIT);
- Home Assistant's `xiaomi_aqara` integration in
  [home-assistant/core](https://github.com/home-assistant/core) (Apache-2.0);
- [absent42/Aqara-LANLink](https://github.com/absent42/Aqara-LANLink) (MIT), read only to
  establish what the modern Aqara hubs' LAN protocol is — and is not.

## License

MIT — see [LICENSE.md](./LICENSE.md). Copyright (c) 2024-2026 Matteo Crippa.
