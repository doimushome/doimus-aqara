"use strict";

// doimus-aqara — local (LAN) Aqara / Lumi gateway integration.
//
// One UDP conversation per gateway over the vendor's documented gateway LAN
// protocol: state reports and gateway heartbeats arrive by multicast push and
// are backed by a guarded poll; on/off, curtain position and curtain control
// are written back with the AES-derived write key. No cloud account, no hub
// vendor app session, no internet round trip.
//
// The Zigbee sub-devices the gateway reports are registered in Doimus with
// stable ids `aqara-<gatewayId>-<sid>` (plus `-1` / `-2` for a multi-gang
// model) and pruned in the same pass as the device map.
//
// Protocol facts and what is *not* implemented: see README.md.

const models = require("./src/models");
const protocol = require("./src/protocol");
const { GatewayClient } = require("./src/gateway");
const { discoverGateways } = require("./src/discovery");
const { PORT } = require("./src/constants");

const DEFAULT_POLL_SECONDS = 30;
const MIN_POLL_SECONDS = 10;
const MAX_POLL_SECONDS = 300;
const MAX_BACKOFF_MS = 5 * 60 * 1000;
// A wireless switch has no "off" report; the button pulse clears itself.
const ACTIVE_PULSE_MS = 2000;

let state = null;
let disposeCommand = null;
let disposeAction = null;
let log = null;

// ── Transport seam ───────────────────────────────────────────────────────────
// All gateway I/O goes through this factory; the tests swap it for a fake
// gateway so the suite never opens a UDP socket. Never called by the hub.

function defaultTransport(gateway) {
  return new GatewayClient({
    ip: gateway.ip,
    key: gateway.key,
    name: gateway.name || gateway.ip,
    port: PORT,
    log: (level, message) => {
      if (log) log(level, message);
    },
  });
}

let transportFactory = defaultTransport;
let discoveryRunner = discoverGateways;

function __setTransport(factory) {
  transportFactory = factory || defaultTransport;
}

function __setDiscovery(runner) {
  discoveryRunner = runner || discoverGateways;
}

// ── Config ───────────────────────────────────────────────────────────────────

function clamp(value, low, high) {
  return Math.min(high, Math.max(low, value));
}

function numberOr(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function warnApi(current, code, message) {
  if (current && current.api && typeof current.api.reportWarning === "function") {
    current.api.reportWarning(code, message);
  }
}

function warnInvalidKey(current, err) {
  const message = String((err && err.message) || err || "");
  if (!/invalid key|rejected the lan key/i.test(message)) return;
  if (current.warnedKey) return;
  current.warnedKey = true;
  warnApi(
    current,
    "aqara_invalid_key",
    "The gateway rejected the LAN key. Check the 16-character LAN key in the plugin settings.",
  );
}

const IPV4 = /^(?:\d{1,3}\.){3}\d{1,3}$/;

// Nothing is required (an installed plugin must be able to sit with an empty
// config), so every entry is validated here and a bad one is skipped with a
// reason the log can print.
function readConfig(raw) {
  const config = raw && typeof raw === "object" ? raw : {};
  const rows = Array.isArray(config.gateways) ? config.gateways : [];
  const gateways = [];
  const skipped = [];
  const seenIps = new Set();

  for (const row of rows) {
    const entry = row && typeof row === "object" ? row : {};
    const name = String(entry.name === null || entry.name === undefined ? "" : entry.name).trim();
    const ip = String(entry.ip === null || entry.ip === undefined ? "" : entry.ip).trim();
    const key = String(entry.key === null || entry.key === undefined ? "" : entry.key).trim();

    const label = name || ip || "a gateway entry";
    if (!ip) {
      skipped.push({ label, reason: "it has no IP address" });
      continue;
    }
    if (!IPV4.test(ip)) {
      skipped.push({ label, reason: `${ip} is not an IPv4 address` });
      continue;
    }
    if (seenIps.has(ip)) {
      skipped.push({ label, reason: `another entry already uses ${ip}` });
      continue;
    }
    if (key.length !== 16) {
      skipped.push({ label, reason: `the LAN key for ${ip} must be 16 characters (got ${key.length})` });
      continue;
    }
    seenIps.add(ip);
    gateways.push({ name, ip, key });
  }

  const pollSeconds = clamp(numberOr(config.poll_seconds, DEFAULT_POLL_SECONDS), MIN_POLL_SECONDS, MAX_POLL_SECONDS);
  return { gateways, skipped, pollMs: pollSeconds * 1000 };
}

// ── Device identity ──────────────────────────────────────────────────────────

function gatewayIdFor(gateway, gatewaySid) {
  if (gatewaySid) return String(gatewaySid).toLowerCase().replace(/[^a-z0-9]/g, "");
  // No gateway id yet (an older firmware that never answers get_id_list with
  // one) — the LAN address is stable enough to keep the ids from moving.
  return `ip-${String(gateway.ip).replace(/[^0-9a-z]+/gi, "-").toLowerCase()}`;
}

function sanitizeSid(sid) {
  return String(sid).toLowerCase().replace(/[^a-z0-9]/g, "");
}

function makeDeviceId(gatewayId, sid, channel) {
  const base = `aqara-${gatewayId}-${sanitizeSid(sid)}`;
  return channel && channel.count > 1 ? `${base}-${channel.index}` : base;
}

function makeDeviceName(gateway, spec, channel) {
  const prefix = gateway.name || "Aqara";
  const suffix = channel && channel.count > 1 ? ` ${channel.index}` : "";
  return `${prefix} ${spec.label}${suffix}`;
}

function deviceMetadata(gateway, entry) {
  const metadata = {
    model: entry.model,
    sid: entry.sid,
    gateway: gateway.name || gateway.ip,
    icon: entry.spec.icon,
  };
  if (entry.spec.activity) metadata.activity = entry.spec.activity;
  return metadata;
}

// ── State publishing ─────────────────────────────────────────────────────────

// Push only what actually changed: the hub de-duplicates identical payloads
// anyway, but a quiet log and a quiet timeline are worth the two lines.
function applyPatch(current, entry, patch) {
  const next = {};
  for (const [key, value] of Object.entries(patch || {})) {
    if (value === null || value === undefined) continue;
    if (entry.state[key] === value) continue;
    next[key] = value;
  }
  if (entry.online !== true) next.online = true;
  if (!Object.keys(next).length) return false;
  Object.assign(entry.state, next);
  entry.online = true;
  current.api.updateDeviceState(entry.id, next);
  return true;
}

function registerOrUpdate(current, gateway, reading, spec, channel) {
  const id = makeDeviceId(gateway.gatewayId, reading.sid, channel);
  const name = makeDeviceName(gateway, spec, channel);
  const patch = models.translate(spec, reading.payload, channel);
  const existing = current.devices.get(id);

  if (existing) {
    existing.spec = spec;
    existing.channel = channel;
    existing.name = name;
    existing.shortId = reading.shortId;
    applyPatch(current, existing, patch);
    return existing;
  }

  const initialState = { ...spec.defaults, ...patch, online: true };
  const entry = {
    id,
    sid: reading.sid,
    model: reading.model,
    shortId: reading.shortId,
    spec,
    channel,
    name,
    gatewayIp: gateway.ip,
    gatewayId: gateway.gatewayId,
    state: initialState,
    online: true,
    pulseTimer: null,
  };
  current.devices.set(id, entry);
  current.api.registerDevice({
    id,
    name,
    type: spec.type,
    capabilities: spec.capabilities,
    state: initialState,
    metadata: deviceMetadata(gateway, entry),
  });
  log("info", `Registered ${name} (${spec.model}) as ${spec.type} — ${spec.capabilities.join(", ")}`);
  return entry;
}

function schedulePulse(current, entry) {
  if (entry.pulseTimer) clearTimeout(entry.pulseTimer);
  entry.pulseTimer = setTimeout(() => {
    entry.pulseTimer = null;
    if (current.stopped) return;
    applyPatch(current, entry, { active: false });
  }, ACTIVE_PULSE_MS);
  if (typeof entry.pulseTimer.unref === "function") entry.pulseTimer.unref();
}

function markGatewayOffline(current, gateway) {
  for (const entry of current.devices.values()) {
    if (entry.gatewayIp !== gateway.ip) continue;
    if (entry.online === false) continue;
    entry.online = false;
    entry.state.online = false;
    current.api.updateDeviceState(entry.id, { online: false });
  }
}

// ── Sync (one poll of one gateway) ───────────────────────────────────────────

// One client per gateway; recreated after a failed poll so the next attempt
// reconnects from scratch. The push listener is attached here so a recreated
// client still feeds the plugin.
function ensureClient(current, gateway) {
  if (gateway.client) return gateway.client;
  const client = transportFactory(gateway);
  if (client && typeof client.on === "function") {
    client.on("push", (frame, rinfo) => {
      if (state !== current) return;
      handlePush(current, frame, rinfo);
    });
  }
  gateway.client = client;
  return client;
}

async function syncGateway(current, gateway) {
  const client = ensureClient(current, gateway);
  await client.connect();

  const listing = await client.listDevices();
  gateway.gatewayId = gatewayIdFor(gateway, listing.gatewaySid);
  gateway.proto = listing.proto;
  gateway.protoMajor = listing.protoMajor;
  gateway.online = true;

  const seen = new Set();
  const unresolved = new Set();

  for (const sid of listing.sids) {
    if (current.stopped) return;
    // The gateway lists itself; it is the hub, not a sub-device to register.
    if (listing.gatewaySid && String(sid) === String(listing.gatewaySid)) continue;

    let reading = null;
    try {
      reading = await client.readDevice(sid);
    } catch (err) {
      unresolved.add(String(sid));
      log("debug", `${gateway.name || gateway.ip}: could not read ${sid} (${err.message}) — left as it is`);
      continue;
    }
    if (!reading || !reading.model) {
      unresolved.add(String(sid));
      log("debug", `${gateway.name || gateway.ip}: no model reported for ${sid} — left as it is`);
      continue;
    }

    const spec = models.specFor(reading.model, gateway.protoMajor);
    if (!spec) {
      noteUnsupported(current, reading.model);
      continue;
    }

    for (const channel of spec.channels) {
      const entry = registerOrUpdate(current, gateway, reading, spec, channel);
      seen.add(entry.id);
    }
  }

  // Prune in the same loop as the device map — one map, so there is no
  // companion to leak. A device whose read merely failed this round is kept.
  for (const [id, entry] of current.devices) {
    if (entry.gatewayIp !== gateway.ip) continue;
    if (seen.has(id)) continue;
    if (unresolved.has(String(entry.sid))) continue;
    if (entry.pulseTimer) clearTimeout(entry.pulseTimer);
    current.devices.delete(id);
    log("info", `${entry.name} (${id}) is no longer reported by ${gateway.name || gateway.ip} — removed`);
  }
}

function noteUnsupported(current, model) {
  if (!current.unreportedModels) current.unreportedModels = new Set();
  if (current.unreportedModels.has(model)) return;
  current.unreportedModels.add(model);
  log("warn", `Unsupported Aqara model "${model}" — skipped (not mapped to a Doimus device; see README "Supported devices")`);
}

// ── Poll loop ────────────────────────────────────────────────────────────────

function schedule(current, delayMs) {
  if (!current || current.stopped) return;
  if (current.timer) clearTimeout(current.timer);
  // A recursive timeout: the next poll is armed only after the previous one
  // settles, so a slow gateway can never stack two polls on top of each other.
  current.timer = setTimeout(() => {
    refresh(current).catch(() => {});
  }, delayMs);
  if (typeof current.timer.unref === "function") current.timer.unref(); // never hold the process open
}

async function doRefresh(current) {
  let reachable = 0;
  try {
    for (const gateway of current.gateways) {
      if (current.stopped) break;
      try {
        await syncGateway(current, gateway);
        current.warnedOffline.delete(gateway.ip);
        reachable += 1;
      } catch (err) {
        gateway.online = false;
        log("warn", `${gateway.name || gateway.ip}: ${err.message}`);
        markGatewayOffline(current, gateway);
        if (!current.warnedOffline.has(gateway.ip)) {
          current.warnedOffline.add(gateway.ip);
          warnApi(
            current,
            "aqara_gateway_unreachable",
            `${gateway.name || gateway.ip} is not answering. Check that it is powered on and on the same network as the hub.`,
          );
        }
        // Drop the client so the next poll reconnects from scratch.
        try {
          if (gateway.client) gateway.client.close();
        } catch (_) {
          // already gone
        }
        gateway.client = null;
      }
    }
  } finally {
    current.inflight = false;
    if (!current.stopped) {
      if (reachable > 0) current.backoff = current.baseMs; // back to the configured cadence
      else current.backoff = Math.min(current.backoff * 2, MAX_BACKOFF_MS); // back off while offline
      schedule(current, current.backoff);
    }
  }
  return reachable;
}

// A single in-flight poll per plugin: a second caller gets the running promise
// instead of starting another pass (the in-flight guard), and a `stopped`
// instance never starts one at all (the teardown guard).
function refresh(current) {
  if (!current || current.stopped) return Promise.resolve(0);
  if (current.inflightPromise) return current.inflightPromise;
  current.inflight = true;
  const run = doRefresh(current).finally(() => {
    if (current.inflightPromise === run) current.inflightPromise = null;
  });
  current.inflightPromise = run;
  return run;
}

// Test seam: run one poll deterministically instead of waiting on the timer.
function __pollOnce() {
  return refresh(state);
}

// ── Push ─────────────────────────────────────────────────────────────────────

// A multicast frame names a sid, never a gateway — so the sending gateway's
// address decides which device of that sid it belongs to.
function devicesForSid(current, gateway, sid) {
  const out = [];
  for (const entry of current.devices.values()) {
    if (entry.gatewayIp !== gateway.ip) continue;
    if (String(entry.sid) === String(sid)) out.push(entry);
  }
  return out;
}

function gatewayForPush(current, rinfo) {
  const address = rinfo && rinfo.address ? String(rinfo.address) : "";
  if (address) {
    const matched = current.gateways.find((gateway) => gateway.ip === address);
    if (matched) return matched;
    if (current.gateways.length > 1) return null;
  }
  return current.gateways[0] || null;
}

function handlePush(current, frame, rinfo) {
  if (!current || current.stopped || !frame) return;
  const gateway = gatewayForPush(current, rinfo);
  if (!gateway) {
    log("debug", `Ignoring a multicast frame from ${rinfo && rinfo.address} — not one of the configured gateways`);
    return;
  }
  const payload = protocol.decodePayload(frame, gateway.protoMajor || 1);
  const entries = devicesForSid(current, gateway, frame.sid);
  if (!entries.length) {
    log("debug", `Report for an unknown device sid ${frame.sid} (${frame.model || "no model"}) — the next poll will pick it up`);
    return;
  }
  for (const entry of entries) {
    const patch = models.translate(entry.spec, payload, entry.channel);
    if (Object.keys(patch).length) applyPatch(current, entry, patch);
    if (patch.active === true) schedulePulse(current, entry);
  }
}

// ── Commands ─────────────────────────────────────────────────────────────────

async function handleCommand(deviceId, key, value) {
  const current = state;
  if (!current || current.stopped) return;
  const entry = current.devices.get(deviceId);
  if (!entry) return;

  const gateway = current.gateways.find((candidate) => candidate.ip === entry.gatewayIp);
  if (!gateway || !gateway.client) {
    log("error", `Cannot send ${key} to ${entry.name}: the gateway ${entry.gatewayId} is not connected.`);
    return;
  }

  let payload;
  try {
    payload = models.commandPayload(entry.spec, entry.channel, key, value, gateway.protoMajor || 1);
  } catch (err) {
    log("error", `Cannot map ${key}=${JSON.stringify(value)} for ${entry.name}: ${err.message}`);
    return;
  }
  if (!payload) {
    log("warn", `Ignoring ${key} on ${entry.name} (${entry.model}) — that key has no gateway equivalent.`);
    return;
  }

  try {
    await gateway.client.writeDevice({
      sid: entry.sid,
      model: entry.model,
      shortId: entry.shortId,
      data: payload,
    });
    current.warnedKey = false;
    log("info", `Sent ${key}=${JSON.stringify(value)} to ${entry.name}; the gateway confirms on its next report.`);
  } catch (err) {
    log("error", `Failed to set ${key}=${JSON.stringify(value)} on ${entry.name}: ${err.message}`);
    warnInvalidKey(current, err);
  }
}

// ── Actions (setup + refresh) ────────────────────────────────────────────────

// Connects, enumerates the gateway and reports what came back. The LAN key
// itself can only be checked by a command (reads are unauthenticated in the
// documented protocol), which is why a successful test does not claim the key
// is right — README "Limits" says so too.
async function testConfig(config) {
  const parsed = readConfig(config);
  if (!parsed.gateways.length) {
    const first = parsed.skipped[0];
    return {
      ok: false,
      message: first
        ? `No usable gateway: ${first.reason}.`
        : "Enter a gateway IP address and its 16-character LAN key first.",
    };
  }

  let gateways = 0;
  let devices = 0;
  const problems = [];

  for (const gateway of parsed.gateways) {
    let client = null;
    try {
      client = transportFactory(gateway);
      await client.connect();
      const listing = await client.listDevices();
      gateways += 1;
      devices += listing.sids.filter((sid) => String(sid) !== String(listing.gatewaySid)).length;
    } catch (err) {
      problems.push(`${gateway.name || gateway.ip}: ${err.message}`);
    } finally {
      try {
        if (client) client.close();
      } catch (_) {
        // nothing to close
      }
    }
  }

  if (!gateways) {
    return { ok: false, message: `Could not reach the Aqara gateway — ${problems[0] || "no gateway answered"}.` };
  }
  const message = `Connected — ${gateways} gateway(s), ${devices} device(s) found.`;
  log("info", message);
  return { ok: true, message };
}

async function discover() {
  try {
    const found = await discoveryRunner({
      log: (level, message) => {
        if (log) log(level, message);
      },
    });
    return { candidates: found.map((gateway) => ({ name: gateway.name, ip: gateway.ip })) };
  } catch (err) {
    log("warn", `LAN discovery failed: ${err.message}`);
    return { candidates: [] };
  }
}

// Device-scoped Refresh: re-read one sub-device now instead of waiting for the
// next poll.
async function refreshDevice(params) {
  const current = state;
  const deviceId = params && params.deviceId ? String(params.deviceId) : "";
  const entry = current ? current.devices.get(deviceId) : null;
  if (!entry) return { ok: false, message: "That device is not managed by this plugin." };
  const gateway = current.gateways.find((candidate) => candidate.ip === entry.gatewayIp);
  if (!gateway || !gateway.client) return { ok: false, message: "The gateway is not connected." };
  try {
    const reading = await gateway.client.readDevice(entry.sid);
    const patch = models.translate(entry.spec, reading.payload, entry.channel);
    applyPatch(current, entry, patch);
    return { ok: true, message: `Refreshed ${entry.name}.` };
  } catch (err) {
    warnInvalidKey(current, err);
    return { ok: false, message: `Could not read ${entry.name}: ${err.message}` };
  }
}

function wireActions(api) {
  return api.onAction(async (action, params) => {
    const config = api.getConfig() || {};
    switch (action) {
      case "testConfig":
        return testConfig(config);
      case "discover":
        return discover();
      case "aqara.device.refresh":
        return refreshDevice(params);
      default:
        throw new Error(`unknown action: ${action}`);
    }
  });
}

// ── Lifecycle ────────────────────────────────────────────────────────────────

function start(config, api) {
  stop();
  log = (level, message) => api.log(level, `[Aqara] ${message}`);

  // Registered before the config guard: an unconfigured plugin must still
  // answer "Test connection" and the Scan button with a sentence instead of
  // timing out.
  disposeAction = wireActions(api);

  const parsed = readConfig(config);
  for (const entry of parsed.skipped) {
    log("warn", `Skipping ${entry.label} — ${entry.reason}`);
  }

  state = {
    api,
    gateways: [],
    devices: new Map(),
    unreportedModels: new Set(),
    warnedOffline: new Set(),
    warnedKey: false,
    timer: null,
    baseMs: parsed.pollMs,
    backoff: parsed.pollMs,
    inflight: false,
    inflightPromise: null,
    stopped: true,
  };

  disposeCommand = api.onCommand(handleCommand);

  if (!parsed.gateways.length) {
    log(
      "info",
      "No Aqara gateway configured yet — add a gateway IP address and its 16-character LAN key in the plugin settings, then save.",
    );
    return;
  }

  state.gateways = parsed.gateways.map((entry) => ({
    name: entry.name,
    ip: entry.ip,
    key: entry.key,
    client: null,
    gatewayId: null,
    proto: null,
    protoMajor: 1,
    online: false,
  }));

  const current = state;
  state.stopped = false;
  log("info", `Starting ${current.gateways.length} gateway(s), polling every ${Math.round(parsed.pollMs / 1000)} s.`);
  // First pass straight away: devices should appear within a second of a save.
  refresh(current).catch(() => {});
}

function setConfig(config) {
  const api = state && state.api;
  if (!api) return;
  stop();
  start(config, api);
}

function stop() {
  if (state) {
    const current = state;
    current.stopped = true;
    if (current.timer) clearTimeout(current.timer);
    current.timer = null;
    for (const entry of current.devices.values()) {
      if (entry.pulseTimer) clearTimeout(entry.pulseTimer);
    }
    for (const gateway of current.gateways) {
      try {
        if (gateway.client) gateway.client.close();
      } catch (_) {
        // already closed
      }
      gateway.client = null;
    }
    current.devices.clear();
    current.gateways = [];
    state = null;
  }
  if (disposeCommand) {
    disposeCommand();
    disposeCommand = null;
  }
  if (disposeAction) {
    disposeAction();
    disposeAction = null;
  }
  log = null;
}

// Test seam.
function __status() {
  if (!state) return null;
  return {
    timerActive: Boolean(state.timer),
    inflight: state.inflight,
    stopped: state.stopped,
    gateways: state.gateways.length,
    devices: state.devices.size,
    backoff: state.backoff,
  };
}

module.exports = {
  start,
  setConfig,
  stop,
  __setTransport,
  __setDiscovery,
  __pollOnce,
  __status,
};
