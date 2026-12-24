"use strict";

// Shared fakes for the plugin tests: a mocked hub API and a fake gateway
// transport. No UDP, no sockets, no timers that outlive a test.

function makeFakeApi(config = {}) {
  const harness = {
    registered: [],
    updates: [],
    logs: [],
    warnings: [],
    handlers: { command: null, action: null },
    disposed: 0,
    config,
  };

  harness.api = {
    registerDevice(device) {
      harness.registered.push(device);
    },
    updateDeviceState(deviceId, state) {
      harness.updates.push({ id: deviceId, state });
    },
    onCommand(handler) {
      harness.handlers.command = handler;
      return () => {
        if (harness.handlers.command === handler) harness.handlers.command = null;
        harness.disposed += 1;
      };
    },
    onAction(handler) {
      harness.handlers.action = handler;
      return () => {
        if (harness.handlers.action === handler) harness.handlers.action = null;
        harness.disposed += 1;
      };
    },
    getConfig() {
      return harness.config;
    },
    log(level, message) {
      harness.logs.push({ level, message: String(message) });
    },
    reportWarning(code, message) {
      harness.warnings.push({ code, message: String(message) });
    },
  };

  harness.command = (...args) => (harness.handlers.command ? harness.handlers.command(...args) : undefined);
  harness.action = (action, params) => (harness.handlers.action ? harness.handlers.action(action, params) : undefined);
  harness.device = (id) => harness.registered.find((device) => device.id === id);
  harness.stateOf = (id) => {
    const seen = harness.updates.filter((update) => update.id === id);
    return seen.length ? seen[seen.length - 1].state : undefined;
  };
  harness.logText = (level) =>
    harness.logs
      .filter((entry) => !level || entry.level === level)
      .map((entry) => entry.message)
      .join("\n");
  return harness;
}

// A fake gateway client with the same surface GatewayClient exposes.
//   listing    — what listDevices() returns
//   readings   — sid -> { sid, model, shortId, payload }
//   connectError / listError — sticky failure messages (set to null to recover)
//   readErrors — sid -> message (a read that fails)
//   writeErrors — sid -> message (a write that fails)
function makeFakeGateway(options = {}) {
  const gw = {
    connected: 0,
    closed: 0,
    calls: [],
    written: [],
    listeners: { push: [] },
    connectError: options.connectError || null,
    listError: options.listError || null,
    readErrors: { ...(options.readErrors || {}) },
    writeErrors: { ...(options.writeErrors || {}) },
    listing: {
      gatewaySid: "6409802da3b3",
      token: "1234567890abcdef",
      sids: [],
      proto: "1.0",
      protoMajor: 1,
      ...(options.listing || {}),
    },
    readings: { ...(options.readings || {}) },
  };

  gw.client = {
    async connect() {
      gw.connected += 1;
      if (gw.connectError) throw new Error(gw.connectError);
    },
    async listDevices() {
      gw.calls.push({ op: "listDevices" });
      if (gw.listError) throw new Error(gw.listError);
      return { ...gw.listing, sids: gw.listing.sids.slice() };
    },
    async readDevice(sid) {
      gw.calls.push({ op: "readDevice", sid });
      if (gw.readErrors[sid]) throw new Error(gw.readErrors[sid]);
      const reading = gw.readings[sid];
      if (!reading) throw new Error(`the gateway reported nothing for ${sid}`);
      return { ...reading, payload: { ...reading.payload } };
    },
    async writeDevice(request) {
      gw.calls.push({ op: "writeDevice", ...request });
      if (gw.writeErrors[request.sid]) throw new Error(gw.writeErrors[request.sid]);
      gw.written.push(request);
      return {};
    },
    close() {
      gw.closed += 1;
    },
    on(event, handler) {
      if (!gw.listeners[event]) gw.listeners[event] = [];
      gw.listeners[event].push(handler);
    },
  };

  // Feed a multicast frame the way the real client does on a `report` or
  // `heartbeat`. `address` is the sending gateway's IP, as Node reports it.
  gw.emitPush = (frame, address = "192.168.1.50") => {
    for (const handler of gw.listeners.push) handler(frame, { address });
  };
  gw.ops = (op) => gw.calls.filter((call) => call.op === op);
  return gw;
}

// A device list that exercises the mapped model families.
function fixtureReadings(overrides = {}) {
  return {
    "158d0000000001": {
      sid: "158d0000000001",
      model: "sensor_ht",
      shortId: 1111,
      payload: { temperature: "2333", humidity: "6678", voltage: "3050" },
      ...overrides["158d0000000001"],
    },
    "158d0000000002": {
      sid: "158d0000000002",
      model: "ctrl_neutral2",
      shortId: 2222,
      payload: { channel_0: "on", channel_1: "off" },
      ...overrides["158d0000000002"],
    },
    "158d0000000003": {
      sid: "158d0000000003",
      model: "curtain",
      shortId: 3333,
      payload: { curtain_level: "50" },
      ...overrides["158d0000000003"],
    },
    "158d0000000004": {
      sid: "158d0000000004",
      model: "magnet",
      shortId: 4444,
      payload: { status: "open", voltage: "2900" },
      ...overrides["158d0000000004"],
    },
    "158d0000000005": {
      sid: "158d0000000005",
      model: "plug",
      shortId: 5555,
      payload: { status: "on", load_power: "9.57", power_consumed: "0.57" },
      ...overrides["158d0000000005"],
    },
    "158d0000000006": {
      sid: "158d0000000006",
      model: "cube",
      shortId: 6666,
      payload: { status: "flip90" },
      ...overrides["158d0000000006"],
    },
  };
}

const FIXTURE_SIDS = [
  "158d0000000001",
  "158d0000000002",
  "158d0000000003",
  "158d0000000004",
  "158d0000000005",
  "158d0000000006",
];

const FIXTURE_GATEWAY = { name: "Hallway", ip: "192.168.1.50", key: "0987654321qwerty" };

module.exports = {
  makeFakeApi,
  makeFakeGateway,
  fixtureReadings,
  FIXTURE_SIDS,
  FIXTURE_GATEWAY,
};
