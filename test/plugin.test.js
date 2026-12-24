"use strict";

const { test, beforeEach } = require("node:test");
const assert = require("node:assert");

const plugin = require("../index.js");
const {
  makeFakeApi,
  makeFakeGateway,
  fixtureReadings,
  FIXTURE_SIDS,
  FIXTURE_GATEWAY,
} = require("./helpers/fake-gateway.js");

const GATEWAY_ID = "6409802da3b3";
const id = (sid, channel) => `aqara-${GATEWAY_ID}-${sid}${channel ? `-${channel}` : ""}`;

beforeEach(() => {
  plugin.stop();
  plugin.__setTransport();
  plugin.__setDiscovery();
});

// One gateway serving the whole fixture device list.
function setup(overrides = {}) {
  const h = makeFakeApi(overrides.config || { gateways: [FIXTURE_GATEWAY] });
  const gw = makeFakeGateway({
    listing: { sids: FIXTURE_SIDS, ...(overrides.listing || {}) },
    readings: fixtureReadings(overrides.readings || {}),
    ...(overrides.gateway || {}),
  });
  plugin.__setTransport(() => gw.client);
  return { h, gw };
}

async function startAndPoll(h, gw) {
  plugin.start(h.config, h.api);
  await plugin.__pollOnce();
}

// ── Config guard and actions ─────────────────────────────────────────────────

test("an empty config logs a clear sentence, registers nothing and still answers the setup actions", async () => {
  const h = makeFakeApi({});
  plugin.__setDiscovery(async () => []);
  plugin.start({}, h.api);
  await plugin.__pollOnce();

  assert.strictEqual(h.registered.length, 0);
  assert.match(h.logText(), /No Aqara gateway configured yet/);
  assert.match(h.logText(), /16-character LAN key/);

  // The action handler is registered before the config guard, so the app's
  // Test button and Scan button get a sentence instead of a timeout.
  const tested = await h.action("testConfig");
  assert.strictEqual(tested.ok, false);
  assert.match(tested.message, /gateway IP address and its 16-character LAN key/);

  assert.deepStrictEqual(await h.action("discover"), { candidates: [] });
  await assert.rejects(() => h.action("nonsense"), /unknown action/);
});

test("gateway entries are validated one by one and a bad one is skipped with a reason", async () => {
  const { h, gw } = setup({
    config: {
      gateways: [
        { name: "Hallway", ip: "192.168.1.50", key: "0987654321qwerty" },
        { name: "Kitchen", ip: "not-an-ip", key: "0987654321qwerty" },
        { name: "Bedroom", ip: "192.168.1.60", key: "short" },
        { ip: "192.168.1.50", key: "0987654321qwerty" },
        { name: "No ip" },
      ],
    },
  });
  await startAndPoll(h, gw);

  const warnings = h.logText("warn");
  assert.match(warnings, /Skipping Kitchen — not-an-ip is not an IPv4 address/);
  assert.match(warnings, /Skipping Bedroom — the LAN key for 192\.168\.1\.60 must be 16 characters \(got 5\)/);
  assert.match(warnings, /Skipping 192\.168\.1\.50 — another entry already uses 192\.168\.1\.50/);
  assert.match(warnings, /Skipping No ip — it has no IP address/);
  assert.strictEqual(plugin.__status().gateways, 1);
  assert.ok(h.registered.length > 0, "the valid entry still starts");
});

test("the poll interval is clamped to the schema's 10…300 s window", async () => {
  for (const [configured, expected] of [[5, 10000], [30, 30000], [9999, 300000], [undefined, 30000]]) {
    plugin.stop();
    const { h, gw } = setup({
      config: { gateways: [FIXTURE_GATEWAY], ...(configured === undefined ? {} : { poll_seconds: configured }) },
    });
    await startAndPoll(h, gw);
    assert.strictEqual(plugin.__status().backoff, expected, `poll_seconds=${configured}`);
  }
});

// ── Registration ─────────────────────────────────────────────────────────────

test("registers the fixture device list with stable ids, types and capabilities", async () => {
  const { h, gw } = setup();
  await startAndPoll(h, gw);

  const ids = h.registered.map((device) => device.id).sort();
  assert.deepStrictEqual(ids, [
    id("158d0000000001"),
    id("158d0000000002", 1),
    id("158d0000000002", 2),
    id("158d0000000003"),
    id("158d0000000004"),
    id("158d0000000005"),
  ]);

  const climate = h.device(id("158d0000000001"));
  assert.strictEqual(climate.type, "sensor");
  assert.strictEqual(climate.name, "Hallway Temperature & Humidity Sensor");
  assert.deepStrictEqual(climate.capabilities, ["temperature", "humidity", "battery", "battery_low", "online"]);
  assert.strictEqual(climate.state.temperature, 23.3);
  assert.strictEqual(climate.state.humidity, 66.8);
  assert.strictEqual(climate.state.battery, 50);
  assert.strictEqual(climate.state.online, true);
  assert.strictEqual(climate.metadata.model, "sensor_ht");
  assert.strictEqual(climate.metadata.sid, "158d0000000001");
  assert.strictEqual(climate.metadata.gateway, "Hallway");
  assert.ok(climate.metadata.activity.temperature);

  // A two-gang wall switch becomes two switches, one per gang.
  const gang1 = h.device(id("158d0000000002", 1));
  const gang2 = h.device(id("158d0000000002", 2));
  assert.strictEqual(gang1.type, "switch");
  assert.strictEqual(gang1.name, "Hallway Wall Switch 1");
  assert.strictEqual(gang2.name, "Hallway Wall Switch 2");
  assert.strictEqual(gang1.state.on, true);
  assert.strictEqual(gang2.state.on, false);
  assert.deepStrictEqual(gang1.capabilities, ["on", "online"]);

  const curtain = h.device(id("158d0000000003"));
  assert.strictEqual(curtain.type, "blind");
  assert.deepStrictEqual(curtain.capabilities, ["position", "control", "online"]);
  assert.strictEqual(curtain.state.position, 50);

  const contact = h.device(id("158d0000000004"));
  assert.strictEqual(contact.type, "sensor");
  assert.strictEqual(contact.state.contact, true);
  assert.strictEqual(contact.state.battery, 20);
  assert.strictEqual(contact.state.battery_low, false);

  const plug = h.device(id("158d0000000005"));
  assert.strictEqual(plug.type, "switch");
  assert.deepStrictEqual(plug.capabilities, ["on", "online", "power", "energy"]);
  assert.strictEqual(plug.state.on, true);
  assert.strictEqual(plug.state.power, 9.57);
  assert.strictEqual(plug.state.energy, 0.57);
});

test("an unmapped model is logged once and skipped, not registered and not a crash", async () => {
  const { h, gw } = setup();
  await startAndPoll(h, gw);
  assert.strictEqual(h.device(id("158d0000000006")), undefined, "the cube has no Doimus mapping");
  assert.match(h.logText("warn"), /Unsupported Aqara model "cube"/);

  // A second poll does not repeat the warning.
  await plugin.__pollOnce();
  const repeats = h.logs.filter((entry) => /Unsupported Aqara model "cube"/.test(entry.message));
  assert.strictEqual(repeats.length, 1);
});

test("the gateway itself is not registered as a sub-device", async () => {
  const { h, gw } = setup({ listing: { sids: [...FIXTURE_SIDS, GATEWAY_ID] } });
  await startAndPoll(h, gw);
  assert.strictEqual(h.device(id(GATEWAY_ID)), undefined);
});

test("ids and names are stable across a restart", async () => {
  const first = setup();
  await startAndPoll(first.h, first.gw);
  const before = first.h.registered.map((device) => `${device.id}|${device.name}`).sort();
  plugin.stop();

  const second = setup();
  await startAndPoll(second.h, second.gw);
  const after = second.h.registered.map((device) => `${device.id}|${device.name}`).sort();
  assert.deepStrictEqual(after, before);
});

test("without a reported gateway id the ids fall back to the LAN address", async () => {
  const h = makeFakeApi({ gateways: [{ name: "", ip: "192.168.1.50", key: "0987654321qwerty" }] });
  const gw = makeFakeGateway({
    listing: { gatewaySid: "", sids: FIXTURE_SIDS },
    readings: fixtureReadings(),
  });
  plugin.__setTransport(() => gw.client);
  await startAndPoll(h, gw);

  const ids = h.registered.map((device) => device.id);
  assert.ok(ids.includes("aqara-ip-192-168-1-50-158d0000000001"), ids.join(","));
  assert.strictEqual(h.device(ids[0]).name.startsWith("Aqara "), true, "no gateway name falls back to the vendor name");
});

// ── Pruning ──────────────────────────────────────────────────────────────────

test("a device that stops being reported is pruned in the same pass as the device map", async () => {
  const { h, gw } = setup();
  await startAndPoll(h, gw);
  assert.strictEqual(plugin.__status().devices, 6);

  gw.listing.sids = FIXTURE_SIDS.filter((sid) => sid !== "158d0000000004");
  await plugin.__pollOnce();

  assert.strictEqual(plugin.__status().devices, 5);
  assert.match(h.logText("info"), /no longer reported/);
  // A device that comes back is re-registered, not resurrected from stale state.
  gw.listing.sids = FIXTURE_SIDS;
  await plugin.__pollOnce();
  assert.strictEqual(plugin.__status().devices, 6);
  assert.strictEqual(h.registered.filter((device) => device.id === id("158d0000000004")).length, 2);
});

test("a device whose read fails this round is kept rather than pruned", async () => {
  const { h, gw } = setup();
  await startAndPoll(h, gw);

  gw.readErrors["158d0000000004"] = "no read_ack";
  gw.listing.sids = FIXTURE_SIDS;
  await plugin.__pollOnce();

  assert.strictEqual(plugin.__status().devices, 6);
  delete gw.readErrors["158d0000000004"];
  await plugin.__pollOnce();
  assert.strictEqual(plugin.__status().devices, 6);
});

// ── Push ─────────────────────────────────────────────────────────────────────

test("a pushed report updates the state the gateway reported and nothing else", async () => {
  const { h, gw } = setup();
  await startAndPoll(h, gw);

  gw.emitPush({
    cmd: "report",
    model: "magnet",
    sid: "158d0000000004",
    short_id: 4444,
    data: '{"status":"close"}',
  });
  assert.deepStrictEqual(h.stateOf(id("158d0000000004")), { contact: false });

  // A sub-device heartbeat carries the battery voltage.
  gw.emitPush({
    cmd: "heartbeat",
    model: "magnet",
    sid: "158d0000000004",
    short_id: 4444,
    data: '{"voltage":"2750"}',
  });
  assert.deepStrictEqual(h.stateOf(id("158d0000000004")), { battery: 0, battery_low: true });
});

test("a report for a sub-device the poll has not seen yet is ignored, not registered", async () => {
  const { h, gw } = setup();
  await startAndPoll(h, gw);
  const before = h.registered.length;

  gw.emitPush({ cmd: "report", model: "magnet", sid: "158d0000000099", data: '{"status":"open"}' });
  assert.strictEqual(h.registered.length, before, "a push is never a registration");
  assert.match(h.logText("debug"), /unknown device sid 158d0000000099/);
});

test("a report that repeats the current state is not forwarded again", async () => {
  const { h, gw } = setup();
  await startAndPoll(h, gw);

  gw.emitPush({ cmd: "report", model: "sensor_ht", sid: "158d0000000001", data: '{"temperature":"2333","humidity":"6678"}' });
  assert.strictEqual(h.updates.filter((update) => update.id === id("158d0000000001")).length, 0);

  gw.emitPush({ cmd: "report", model: "sensor_ht", sid: "158d0000000001", data: '{"temperature":"2400"}' });
  assert.deepStrictEqual(h.stateOf(id("158d0000000001")), { temperature: 24 });
});

test("a wireless switch click raises active and clears it after the pulse", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = makeFakeApi({ gateways: [FIXTURE_GATEWAY] });
  const gw = makeFakeGateway({
    listing: { sids: ["158d00000000aa"] },
    readings: {
      "158d00000000aa": { sid: "158d00000000aa", model: "switch", shortId: 1, payload: { voltage: "3000" } },
    },
  });
  plugin.__setTransport(() => gw.client);
  await startAndPoll(h, gw);

  const buttonId = id("158d00000000aa");
  assert.strictEqual(h.device(buttonId).state.active, false);

  gw.emitPush({ cmd: "report", model: "switch", sid: "158d00000000aa", data: '{"status":"double_click"}' });
  assert.strictEqual(h.stateOf(buttonId).active, true);

  t.mock.timers.tick(2000);
  assert.strictEqual(h.stateOf(buttonId).active, false);
});

test("only the gateway that sent a multicast frame is used when several are configured", async () => {
  const h = makeFakeApi({
    gateways: [FIXTURE_GATEWAY, { name: "Garage", ip: "192.168.1.60", key: "0987654321qwerty" }],
  });
  const first = makeFakeGateway({ listing: { sids: ["158d0000000001"], gatewaySid: GATEWAY_ID }, readings: fixtureReadings() });
  const second = makeFakeGateway({
    listing: { sids: ["158d0000000001"], gatewaySid: "f0b4299a5b2b" },
    readings: fixtureReadings(),
  });
  const byIp = { "192.168.1.50": first, "192.168.1.60": second };
  plugin.__setTransport((gateway) => byIp[gateway.ip].client);
  await startAndPoll(h, h.api);

  first.emitPush({ cmd: "report", model: "sensor_ht", sid: "158d0000000001", data: '{"temperature":"2500"}' }, "192.168.1.50");
  assert.strictEqual(h.stateOf(`aqara-${GATEWAY_ID}-158d0000000001`).temperature, 25);
  assert.strictEqual(h.stateOf("aqara-f0b4299a5b2b-158d0000000001"), undefined, "the other gateway's device is untouched");

  // A multicast frame from somewhere else is dropped rather than guessed at.
  first.emitPush({ cmd: "report", model: "sensor_ht", sid: "158d0000000001", data: '{"temperature":"9900"}' }, "10.0.0.9");
  assert.match(h.logText("debug"), /not one of the configured gateways/);
  assert.strictEqual(h.stateOf(`aqara-${GATEWAY_ID}-158d0000000001`).temperature, 25);
});

// ── Commands ─────────────────────────────────────────────────────────────────

test("on/off maps to a gateway write and the state is left to the next report", async () => {
  const { h, gw } = setup();
  await startAndPoll(h, gw);
  const updatesBefore = h.updates.length;

  await h.command(id("158d0000000002", 2), "on", true);
  assert.strictEqual(gw.written.length, 1);
  assert.deepStrictEqual(gw.written[0], {
    sid: "158d0000000002",
    model: "ctrl_neutral2",
    shortId: 2222,
    data: { channel_1: "on" },
  });
  assert.strictEqual(h.updates.length, updatesBefore, "a command is confirmed by the gateway's report, not optimistically");

  await h.command(id("158d0000000002", 1), "on", false);
  assert.deepStrictEqual(gw.written[1].data, { channel_0: "off" });
});

test("a curtain position and control map to the documented curtain writes", async () => {
  const { h, gw } = setup();
  await startAndPoll(h, gw);

  await h.command(id("158d0000000003"), "position", 25);
  assert.deepStrictEqual(gw.written[0].data, { curtain_level: 25 });

  await h.command(id("158d0000000003"), "control", "open");
  assert.deepStrictEqual(gw.written[1].data, { status: "open" });
  await h.command(id("158d0000000003"), "control", "stop");
  assert.deepStrictEqual(gw.written[2].data, { status: "stop" });
});

test("a key the model has no gateway equivalent for is logged and not written", async () => {
  const { h, gw } = setup();
  await startAndPoll(h, gw);

  await h.command(id("158d0000000001"), "temperature", 22);
  assert.strictEqual(gw.written.length, 0);
  assert.match(h.logText("warn"), /Ignoring temperature/);
});

test("a rejected write logs the gateway's reason and does not throw", async () => {
  const { h, gw } = setup({ gateway: { writeErrors: { "158d0000000004": "Invalid key" } } });
  await startAndPoll(h, gw);
  // A magnet has no writable key at all, so use the switch for the failing write.
  gw.writeErrors["158d0000000002"] = "the gateway rejected the LAN key (Invalid key)";
  gw.readings["158d0000000002"].model = "ctrl_neutral2";

  await h.command(id("158d0000000002", 1), "on", true);
  assert.match(h.logText("error"), /Failed to set on=true .*Invalid key/);
});

test("a command before the gateway has connected reports the error instead of throwing", async () => {
  const { h, gw } = setup();
  await startAndPoll(h, gw);
  const entry = plugin.__status();
  assert.ok(entry.devices > 0);

  // Simulate the connection dropping: the next poll fails and the client is dropped.
  gw.connectError = "the gateway stopped answering";
  await plugin.__pollOnce();

  await h.command(id("158d0000000002", 1), "on", true);
  assert.strictEqual(gw.written.length, 0);
  assert.match(h.logText("error"), /is not connected/);
});

// ── Offline / reconnect ──────────────────────────────────────────────────────

test("an unreachable gateway marks its devices offline and backs the poll off", async () => {
  const { h, gw } = setup();
  await startAndPoll(h, gw);
  assert.strictEqual(plugin.__status().backoff, 30000);

  gw.connectError = "no get_id_list_ack reply from 192.168.1.50:9898 within 3000 ms";
  await plugin.__pollOnce();

  assert.match(h.logText("warn"), /no get_id_list_ack reply/);
  assert.deepStrictEqual(h.stateOf(id("158d0000000001")), { online: false });
  assert.strictEqual(plugin.__status().backoff, 60000);
  assert.ok(gw.closed >= 1, "the socket is dropped so the next poll reconnects");

  // Still down: the backoff doubles again.
  await plugin.__pollOnce();
  assert.strictEqual(plugin.__status().backoff, 120000);

  // Back up: the backoff resets and the devices come back online.
  gw.connectError = null;
  await plugin.__pollOnce();
  assert.strictEqual(plugin.__status().backoff, 30000);
  assert.deepStrictEqual(h.stateOf(id("158d0000000001")), { online: true });
});

test("an unreachable gateway raises the offline warning once, and a rejected LAN key raises its own", async () => {
  const { h, gw } = setup();
  await startAndPoll(h, gw);

  gw.connectError = "no get_id_list_ack reply from 192.168.1.50:9898 within 3000 ms";
  await plugin.__pollOnce();
  assert.ok(h.warnings.some((warning) => warning.code === "aqara_gateway_unreachable"));
  await plugin.__pollOnce();
  assert.strictEqual(
    h.warnings.filter((warning) => warning.code === "aqara_gateway_unreachable").length,
    1,
    "the offline warning is not repeated on every failed poll",
  );

  gw.connectError = null;
  await plugin.__pollOnce();

  gw.writeErrors["158d0000000002"] = "the gateway rejected the LAN key (Invalid key)";
  gw.readings["158d0000000002"].model = "ctrl_neutral2";
  await h.command(id("158d0000000002", 1), "on", true);
  assert.ok(h.warnings.some((warning) => warning.code === "aqara_invalid_key"));
  await h.command(id("158d0000000002", 1), "on", false);
  assert.strictEqual(
    h.warnings.filter((warning) => warning.code === "aqara_invalid_key").length,
    1,
    "a repeated bad key does not spam the warning",
  );
});

test("overlapping polls are guarded — one pass in flight at a time", async () => {
  const { h, gw } = setup();
  plugin.start(h.config, h.api);
  const [a, b] = await Promise.all([plugin.__pollOnce(), plugin.__pollOnce()]);
  assert.strictEqual(gw.ops("listDevices").length, 1);
  assert.strictEqual(plugin.__status().inflight, false);
  assert.strictEqual(typeof a, "number");
  assert.strictEqual(a, b);

  await plugin.__pollOnce();
  assert.strictEqual(gw.ops("listDevices").length, 2);
});

// ── Actions ──────────────────────────────────────────────────────────────────

test("testConfig connects, counts gateways and devices, and closes what it opened", async () => {
  const { h, gw } = setup();
  plugin.start(h.config, h.api);

  const result = await h.action("testConfig");
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.message, "Connected — 1 gateway(s), 6 device(s) found.");
  assert.ok(gw.connected >= 1);
  assert.ok(gw.closed >= 1, "the test connection is closed again");
});

test("testConfig answers ok:false with the gateway's own reason when it cannot connect", async () => {
  const { h, gw } = setup({ gateway: { connectError: "no get_id_list_ack reply from 192.168.1.50:9898 within 3000 ms" } });
  plugin.start(h.config, h.api);

  const result = await h.action("testConfig");
  assert.strictEqual(result.ok, false);
  assert.match(result.message, /Could not reach the Aqara gateway/);
  assert.match(result.message, /192\.168\.1\.50/);
  assert.match(result.message, /no get_id_list_ack reply/);
});

test("testConfig reports a malformed LAN key before it ever opens a socket", async () => {
  const h = makeFakeApi({ gateways: [{ name: "Hallway", ip: "192.168.1.50", key: "tooshort" }] });
  plugin.__setTransport(() => {
    throw new Error("the transport must not be built for an invalid config");
  });
  plugin.start({ gateways: [{ name: "Hallway", ip: "192.168.1.50", key: "tooshort" }] }, h.api);

  const result = await h.action("testConfig");
  assert.strictEqual(result.ok, false);
  assert.match(result.message, /16 characters/);
});

test("discover returns the candidates LAN discovery found, and an empty list when it finds nothing", async () => {
  const h = makeFakeApi({});
  plugin.__setDiscovery(async () => [
    { ip: "192.168.1.50", name: "Aqara gateway 6409802da3b3", sid: "6409802da3b3", model: "gateway" },
  ]);
  plugin.start({}, h.api);
  const found = await h.action("discover");
  assert.deepStrictEqual(found, { candidates: [{ name: "Aqara gateway 6409802da3b3", ip: "192.168.1.50" }] });

  plugin.__setDiscovery(async () => {
    throw new Error("network unreachable");
  });
  const none = await h.action("discover");
  assert.deepStrictEqual(none, { candidates: [] });
  assert.match(h.logText("warn"), /LAN discovery failed: network unreachable/);
});

test("the device-scoped refresh action re-reads one sub-device now", async () => {
  const { h, gw } = setup();
  await startAndPoll(h, gw);

  gw.readings["158d0000000004"].payload = { status: "close", voltage: "2900" };
  const result = await h.action("aqara.device.refresh", { deviceId: id("158d0000000004") });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(h.stateOf(id("158d0000000004")).contact, false);

  const missing = await h.action("aqara.device.refresh", { deviceId: "aqara-nope" });
  assert.strictEqual(missing.ok, false);
});

// ── Lifecycle ────────────────────────────────────────────────────────────────

test("setConfig tears the old gateway down and re-registers from the new config", async () => {
  const first = setup();
  await startAndPoll(first.h, first.gw);
  assert.strictEqual(plugin.__status().gateways, 1);

  const second = makeFakeGateway({
    listing: { gatewaySid: "f0b4299a5b2b", sids: ["158d0000000001"] },
    readings: fixtureReadings(),
  });
  plugin.__setTransport(() => second.client);
  first.h.config = { gateways: [{ name: "Garage", ip: "192.168.1.60", key: "0987654321qwerty" }] };

  plugin.setConfig(first.h.config);
  await plugin.__pollOnce();

  assert.ok(first.gw.closed >= 1, "the previous gateway socket is closed");
  const ids = first.h.registered.map((device) => device.id);
  assert.ok(ids.includes("aqara-f0b4299a5b2b-158d0000000001"));
  assert.strictEqual(plugin.__status().gateways, 1);
  assert.strictEqual(plugin.__status().devices, 1);
});

test("stop() disposes the handlers, closes the sockets and makes later polls a no-op", async () => {
  const { h, gw } = setup();
  await startAndPoll(h, gw);
  const listCalls = gw.ops("listDevices").length;

  plugin.stop();

  assert.ok(gw.closed >= 1);
  assert.strictEqual(h.handlers.command, null);
  assert.strictEqual(h.handlers.action, null);
  assert.strictEqual(h.disposed, 2);
  assert.strictEqual(plugin.__status(), null);

  await plugin.__pollOnce();
  assert.strictEqual(gw.ops("listDevices").length, listCalls, "no poll after teardown");
});

test("stop() is safe before start() and idempotent", () => {
  plugin.stop();
  plugin.stop();
  assert.strictEqual(plugin.__status(), null);
});

test("a poll that settles after stop() cannot resurrect a timer", async () => {
  const { h, gw } = setup();
  plugin.start(h.config, h.api);
  const inFlight = plugin.__pollOnce();
  plugin.stop();
  await inFlight;
  assert.strictEqual(plugin.__status(), null);
  // Nothing left that could fire: the module state is gone entirely.
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(plugin.__status(), null);
});
