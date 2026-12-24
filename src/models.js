"use strict";

// Model table and payload mapping for the Aqara / Lumi Zigbee sub-devices a
// gateway reports over the LAN protocol.
//
// Every model in MODELS is one the reference sources can verify:
//   * the vendor's own protocol document V1.0.7 (sensor_ht, weather keys,
//     motion, magnet, switch, plug, 86plug, ctrl_neutral1/2, ctrl_ln1/2,
//     86sw1, 86sw2, curtain, smoke, natgas, cube, vibration …);
//   * the community protocol library PyXiaomiGateway and Home Assistant's
//     `xiaomi_aqara` integration for the `*.aq1` / `*.aq2` / `remote.*`
//     aliases and the protocol-2 field names.
//
// Anything else is reported as unsupported (logged once, never registered) —
// see README.md "Supported devices" for the list and "Limits" for what is
// deliberately left out.

// The gateway reports battery-powered devices as a millivolt reading; the
// percentage conversion and the low-battery threshold are Home Assistant's.
const BATTERY_MIN_MV = 2800;
const BATTERY_MAX_MV = 3300;
const BATTERY_LOW_PERCENT = 20;

// Curtain position: the protocol's percentage is already "0 closed … 100
// open", and 255 means "position unknown" (§ curtain in the vendor document).
const CURTAIN_UNKNOWN = 255;

const BUTTON_EVENTS = new Set([
  "click",
  "double_click",
  "long_click",
  "long_click_press",
  "long_click_release",
  "both_click",
  "double_both_click",
  "long_both_click",
  "shake",
]);

const BLIND_CONTROL = ["open", "close", "stop"];

// ── Per-family Doimus contract ───────────────────────────────────────────────

const FAMILIES = {
  th: {
    type: "sensor",
    label: "Temperature & Humidity Sensor",
    icon: "thermostat",
    capabilities: ["temperature", "humidity", "battery", "battery_low", "online"],
    defaults: { temperature: 0, humidity: 0, battery: 100, battery_low: false, online: true },
    activity: {
      temperature: { label: "Temperature", threshold: 0.5 },
      humidity: { label: "Humidity", threshold: 2 },
    },
  },
  weather: {
    type: "sensor",
    label: "Weather Sensor",
    icon: "thermostat",
    capabilities: ["temperature", "humidity", "pressure", "battery", "battery_low", "online"],
    defaults: { temperature: 0, humidity: 0, pressure: 0, battery: 100, battery_low: false, online: true },
    activity: {
      temperature: { label: "Temperature", threshold: 0.5 },
      humidity: { label: "Humidity", threshold: 2 },
      pressure: { label: "Pressure", threshold: 1 },
    },
  },
  motion: {
    type: "sensor",
    label: "Motion Sensor",
    icon: "motion",
    capabilities: ["motion", "battery", "battery_low", "online"],
    defaults: { motion: false, battery: 100, battery_low: false, online: true },
    activity: { motion: { label: "Motion" } },
  },
  contact: {
    type: "sensor",
    label: "Door & Window Sensor",
    icon: "sensor",
    capabilities: ["contact", "battery", "battery_low", "online"],
    defaults: { contact: false, battery: 100, battery_low: false, online: true },
    activity: { contact: { label: "Contact" } },
  },
  leak: {
    type: "sensor",
    label: "Water Leak Sensor",
    icon: "water",
    capabilities: ["leak", "battery", "battery_low", "online"],
    defaults: { leak: false, battery: 100, battery_low: false, online: true },
    activity: { leak: { label: "Leak" } },
  },
  smoke: {
    type: "sensor",
    label: "Smoke Detector",
    icon: "sensor",
    capabilities: ["smoke", "battery", "battery_low", "online"],
    defaults: { smoke: false, battery: 100, battery_low: false, online: true },
    activity: { smoke: { label: "Smoke" } },
  },
  gas: {
    type: "sensor",
    label: "Gas Detector",
    icon: "sensor",
    capabilities: ["gas", "battery", "battery_low", "online"],
    defaults: { gas: false, battery: 100, battery_low: false, online: true },
    activity: { gas: { label: "Gas" } },
  },
  button: {
    type: "sensor",
    label: "Wireless Switch",
    icon: "switch",
    capabilities: ["active", "battery", "battery_low", "online"],
    defaults: { active: false, battery: 100, battery_low: false, online: true },
    activity: { active: { label: "Button" } },
  },
  relay: {
    type: "switch",
    label: "Wall Switch",
    icon: "switch",
    capabilities: ["on", "online"],
    defaults: { on: false, online: true },
    activity: { on: { label: "Power" } },
  },
  plug: {
    type: "switch",
    label: "Smart Plug",
    icon: "outlet",
    capabilities: ["on", "online", "power", "energy"],
    defaults: { on: false, power: 0, energy: 0, online: true },
    activity: { on: { label: "Power" }, power: { label: "Load", threshold: 5 } },
  },
  blind: {
    type: "blind",
    label: "Curtain",
    icon: "blind",
    capabilities: ["position", "control", "online"],
    defaults: { position: 0, online: true },
    activity: { position: { label: "Position", threshold: 5 } },
  },
};

// ── Models ───────────────────────────────────────────────────────────────────
//
// `channels` maps the protocol major version to the payload fields carrying
// the device's state/command. A single field is one device; two fields are two
// devices (one per gang). Omitted `channels` means a single, channel-less
// device.

function one(field) {
  return { 1: [field], 2: [field] };
}

function two() {
  return { 1: ["channel_0", "channel_1"], 2: ["channel_0", "channel_1"] };
}

function perProto(fieldV1, fieldV2) {
  return { 1: [fieldV1], 2: [fieldV2] };
}

const MODELS = {
  // Temperature / humidity / weather
  sensor_ht: { family: "th" },
  weather: { family: "weather" },
  "weather.v1": { family: "weather" },

  // Motion
  motion: { family: "motion" },
  sensor_motion: { family: "motion" },
  "sensor_motion.aq2": { family: "motion" },

  // Contact
  magnet: { family: "contact" },
  sensor_magnet: { family: "contact" },
  "sensor_magnet.aq2": { family: "contact" },

  // Water leak
  "sensor_wleak.aq1": { family: "leak" },

  // Smoke / gas
  smoke: { family: "smoke" },
  sensor_smoke: { family: "smoke" },
  natgas: { family: "gas" },
  sensor_natgas: { family: "gas" },

  // Wireless switches and buttons — event-only (a click raises `active`).
  switch: { family: "button", channels: perProto("status", "button_0") },
  sensor_switch: { family: "button", channels: perProto("status", "button_0") },
  "sensor_switch.aq2": { family: "button", channels: perProto("status", "button_0") },
  "sensor_switch.aq3": { family: "button", channels: perProto("status", "button_0") },
  "remote.b1acn01": { family: "button", channels: perProto("status", "button_0") },
  "86sw1": { family: "button", channels: perProto("channel_0", "button_0") },
  "sensor_86sw1": { family: "button", channels: perProto("channel_0", "button_0") },
  "sensor_86sw1.aq1": { family: "button", channels: perProto("channel_0", "button_0") },
  "remote.b186acn01": { family: "button", channels: perProto("channel_0", "button_0") },
  "remote.b186acn02": { family: "button", channels: perProto("channel_0", "button_0") },
  "86sw2": { family: "button", channels: { 1: ["channel_0", "channel_1"], 2: ["button_0", "button_1"] } },
  "sensor_86sw2": { family: "button", channels: { 1: ["channel_0", "channel_1"], 2: ["button_0", "button_1"] } },
  "sensor_86sw2.aq1": { family: "button", channels: { 1: ["channel_0", "channel_1"], 2: ["button_0", "button_1"] } },
  "remote.b286acn01": { family: "button", channels: { 1: ["channel_0", "channel_1"], 2: ["button_0", "button_1"] } },
  "remote.b286acn02": { family: "button", channels: { 1: ["channel_0", "channel_1"], 2: ["button_0", "button_1"] } },

  // Wall switches (single / two gang, neutral and live+neutral)
  ctrl_neutral1: { family: "relay", channels: one("channel_0") },
  "ctrl_neutral1.aq1": { family: "relay", channels: one("channel_0") },
  switch_b1lacn02: { family: "relay", channels: one("channel_0") },
  "switch.b1lacn02": { family: "relay", channels: one("channel_0") },
  ctrl_ln1: { family: "relay", channels: one("channel_0") },
  "ctrl_ln1.aq1": { family: "relay", channels: one("channel_0") },
  switch_b1nacn02: { family: "relay", channels: one("channel_0") },
  "switch.b1nacn02": { family: "relay", channels: one("channel_0") },
  ctrl_neutral2: { family: "relay", channels: two() },
  "ctrl_neutral2.aq1": { family: "relay", channels: two() },
  switch_b2lacn02: { family: "relay", channels: two() },
  "switch.b2lacn02": { family: "relay", channels: two() },
  ctrl_ln2: { family: "relay", channels: two() },
  "ctrl_ln2.aq1": { family: "relay", channels: two() },
  switch_b2nacn02: { family: "relay", channels: two() },
  "switch.b2nacn02": { family: "relay", channels: two() },

  // Plugs (status on proto 1, channel_0 on proto 2)
  plug: { family: "plug", channels: perProto("status", "channel_0") },
  "86plug": { family: "plug", channels: perProto("status", "channel_0") },
  ctrl_86plug: { family: "plug", channels: perProto("status", "channel_0") },
  "ctrl_86plug.aq1": { family: "plug", channels: perProto("status", "channel_0") },

  // Curtain motors
  curtain: { family: "blind" },
  "curtain.aq2": { family: "blind" },
  "curtain.hagl04": { family: "blind" },
};

function channelsFor(entry, protoMajor) {
  const table = entry.channels;
  if (!table) return [{ index: 1, field: null, count: 1 }];
  const major = protoMajor >= 2 ? 2 : 1;
  const raw = table[major] || table[1] || [];
  const fields = Array.isArray(raw) ? raw : [raw];
  if (!fields.length) return [{ index: 1, field: null, count: 1 }];
  return fields.map((field, position) => ({ index: position + 1, field, count: fields.length }));
}

// Resolve one gateway-reported model to the Doimus contract. Returns null for a
// model this plugin does not map (the caller logs it once).
function specFor(model, protoMajor) {
  const entry = MODELS[model];
  if (!entry) return null;
  const family = FAMILIES[entry.family];
  if (!family) return null;
  return buildSpec(model, entry, family, channelsFor(entry, protoMajor));
}

function buildSpec(model, entry, family, channels) {
  return {
    model,
    family: entry.family,
    type: family.type,
    label: family.label,
    icon: family.icon,
    capabilities: family.capabilities.slice(),
    defaults: { ...family.defaults },
    activity: family.activity ? JSON.parse(JSON.stringify(family.activity)) : undefined,
    channels,
  };
}

// ── Value helpers ────────────────────────────────────────────────────────────

function toNumber(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(String(value).trim());
  return Number.isFinite(n) ? n : null;
}

function toText(value) {
  if (value === null || value === undefined) return "";
  return String(value).trim().toLowerCase();
}

function hundredths(value) {
  const n = toNumber(value);
  return n === null ? null : n / 100;
}

function validTemperature(value) {
  // The protocol's invalid sentinel is 10000 (= 100 °C); Home Assistant rejects
  // anything outside −50…60 °C as well.
  return value !== null && value > -50 && value <= 60;
}

function validHumidity(value) {
  return value !== null && value > 0 && value <= 100;
}

function validPressure(value) {
  return value !== null && value > 0;
}

// Millivolts → percent, clamped to the 2800…3300 mV window the documented
// devices report (a coin cell below 2800 mV is the "low battery" state).
function voltageToBattery(raw) {
  const mv = toNumber(raw);
  if (mv === null || mv <= 0) return null;
  const clamped = Math.min(BATTERY_MAX_MV, Math.max(BATTERY_MIN_MV, mv));
  const percent = Math.round(((clamped - BATTERY_MIN_MV) / (BATTERY_MAX_MV - BATTERY_MIN_MV)) * 100);
  return { battery: percent, battery_low: percent < BATTERY_LOW_PERCENT };
}

function round1(value) {
  return Math.round(value * 10) / 10;
}

// ── Payload → Doimus state ───────────────────────────────────────────────────

function translate(spec, payload, channel) {
  const out = {};
  const data = payload || {};
  const has = (key) => spec.capabilities.includes(key);

  if (has("battery")) {
    const battery = voltageToBattery(data.voltage !== undefined ? data.voltage : data.battery_voltage);
    if (battery) {
      out.battery = battery.battery;
      out.battery_low = battery.battery_low;
    }
  }

  switch (spec.family) {
    case "th":
    case "weather": {
      const temperature = hundredths(data.temperature);
      if (validTemperature(temperature)) out.temperature = round1(temperature);
      const humidity = hundredths(data.humidity);
      if (validHumidity(humidity)) out.humidity = round1(humidity);
      if (spec.family === "weather") {
        const pressure = hundredths(data.pressure);
        if (validPressure(pressure)) out.pressure = round1(pressure);
      }
      break;
    }
    case "motion": {
      const status = toText(data.status);
      if (status === "motion") out.motion = true;
      else if (status === "no_motion") out.motion = false;
      else if (data.no_motion !== undefined) out.motion = false; // {"no_motion":"120"}
      break;
    }
    case "contact": {
      const status = toText(data.status);
      if (status === "open") out.contact = true;
      else if (status === "close") out.contact = false;
      break;
    }
    case "leak": {
      const status = toText(data.status);
      if (status === "leak") out.leak = true;
      else if (status === "no_leak") out.leak = false;
      break;
    }
    case "smoke":
    case "gas": {
      // alarm: 0 = clear, 1 = fire/gas alarm, 2 = analogue alarm, 8 = battery
      // fault, 64 = sensitivity fault, 32768 = I²C failure (vendor doc).
      const raw = data.alarm;
      if (raw === undefined || raw === null) break;
      const code = toNumber(raw);
      if (code === null) break;
      const key = spec.family === "smoke" ? "smoke" : "gas";
      if (code === 0) out[key] = false;
      else if (code === 1 || code === 2) out[key] = true;
      break;
    }
    case "button": {
      if (!channel || !channel.field) break;
      const value = toText(data[channel.field]);
      if (BUTTON_EVENTS.has(value)) out.active = true;
      break;
    }
    case "relay":
    case "plug": {
      if (!channel || !channel.field) break;
      const value = toText(data[channel.field]);
      if (value === "on") out.on = true;
      else if (value === "off") out.on = false;
      if (spec.family === "plug") {
        const power = toNumber(data.load_power);
        if (power !== null) out.power = Math.round(power * 100) / 100;
        const energy = toNumber(data.power_consumed);
        if (energy !== null) out.energy = Math.round(energy * 1000) / 1000;
      }
      break;
    }
    case "blind": {
      const level = toNumber(data.curtain_level);
      if (level !== null && level !== CURTAIN_UNKNOWN && level >= 0 && level <= 100) {
        out.position = Math.round(level);
      }
      break;
    }
    default:
      break;
  }

  return out;
}

// ── Doimus command → gateway write payload ───────────────────────────────────

function clampPosition(value) {
  const n = toNumber(value);
  if (n === null) return null;
  return Math.min(100, Math.max(0, Math.round(n)));
}

// Returns the `data` object for a write command, or null when this model/key
// has no gateway equivalent (the caller logs and ignores it).
function commandPayload(spec, channel, key, value, protoMajor) {
  const major = protoMajor >= 2 ? 2 : 1;
  switch (spec.family) {
    case "relay":
    case "plug": {
      if (key !== "on" || !channel || !channel.field) return null;
      if (value === undefined || value === null) return null;
      return { [channel.field]: value ? "on" : "off" };
    }
    case "blind": {
      if (key === "position") {
        const position = clampPosition(value);
        if (position === null) return null;
        // Proto 1 takes the level as a quoted string, proto 2 as a number.
        return { curtain_level: position };
      }
      if (key === "control") {
        const action = toText(value);
        if (!BLIND_CONTROL.includes(action)) return null;
        return { [major >= 2 ? "curtain_status" : "status"]: action };
      }
      return null;
    }
    default:
      return null;
  }
}

module.exports = {
  FAMILIES,
  MODELS,
  BUTTON_EVENTS,
  BATTERY_MIN_MV,
  BATTERY_MAX_MV,
  BATTERY_LOW_PERCENT,
  specFor,
  translate,
  commandPayload,
  voltageToBattery,
  hundredths,
};
