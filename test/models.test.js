"use strict";

const { test } = require("node:test");
const assert = require("node:assert");

const models = require("../src/models");

function spec(model, protoMajor = 1) {
  const found = models.specFor(model, protoMajor);
  assert.ok(found, `expected ${model} to be mapped`);
  return found;
}

test("temperature and humidity are reported in hundredths", () => {
  const s = spec("sensor_ht");
  assert.strictEqual(s.type, "sensor");
  assert.deepStrictEqual(s.capabilities, ["temperature", "humidity", "battery", "battery_low", "online"]);
  assert.deepStrictEqual(models.translate(s, { temperature: "2333", humidity: "6678" }, s.channels[0]), {
    temperature: 23.3,
    humidity: 66.8,
  });
});

test("out-of-range readings and the invalid sentinel are dropped", () => {
  const s = spec("sensor_ht");
  // 10000 hundredths (100 °C) is the protocol's "no reading" sentinel.
  assert.deepStrictEqual(models.translate(s, { temperature: "10000", humidity: "0" }, s.channels[0]), {});
  assert.deepStrictEqual(models.translate(s, { temperature: "-5100", humidity: "10001" }, s.channels[0]), {});
  assert.deepStrictEqual(models.translate(s, { temperature: "abc", humidity: "" }, s.channels[0]), {});
});

test("the weather sensor maps temperature, humidity and pressure", () => {
  const s = spec("weather.v1");
  assert.ok(s.capabilities.includes("pressure"));
  assert.deepStrictEqual(models.translate(s, { temperature: "2150", humidity: "5012", pressure: "10132" }, s.channels[0]), {
    temperature: 21.5,
    humidity: 50.1,
    pressure: 101.3,
  });
  // A zero pressure reading is the sensor's "no reading" value.
  assert.deepStrictEqual(models.translate(s, { pressure: "0" }, s.channels[0]), {});
});

test("battery millivolts become a percentage and a low flag", () => {
  assert.deepStrictEqual(models.voltageToBattery(3300), { battery: 100, battery_low: false });
  assert.deepStrictEqual(models.voltageToBattery(3050), { battery: 50, battery_low: false });
  assert.deepStrictEqual(models.voltageToBattery(2800), { battery: 0, battery_low: true });
  assert.deepStrictEqual(models.voltageToBattery(3400), { battery: 100, battery_low: false }); // clamped
  assert.deepStrictEqual(models.voltageToBattery(2000), { battery: 0, battery_low: true }); // clamped
  assert.strictEqual(models.voltageToBattery(null), null);
  assert.strictEqual(models.voltageToBattery(0), null);

  const s = spec("magnet");
  assert.deepStrictEqual(models.translate(s, { status: "open", voltage: "2900" }, s.channels[0]), {
    contact: true,
    battery: 20,
    battery_low: false,
  });
  assert.deepStrictEqual(models.translate(s, { voltage: "2700" }, s.channels[0]), {
    battery: 0,
    battery_low: true,
  });
});

test("motion maps a detection and the no-motion report", () => {
  const s = spec("sensor_motion.aq2");
  assert.deepStrictEqual(models.translate(s, { status: "motion" }, s.channels[0]), { motion: true });
  assert.deepStrictEqual(models.translate(s, { status: "no_motion" }, s.channels[0]), { motion: false });
  // Home Assistant documents the aq2 reporting {"no_motion":"120"}.
  assert.deepStrictEqual(models.translate(s, { no_motion: "120" }, s.channels[0]), { motion: false });
  assert.deepStrictEqual(models.translate(s, { status: "unknown" }, s.channels[0]), {});
});

test("contact, leak, smoke and gas map their vendor-documented status values", () => {
  const contact = spec("magnet");
  assert.deepStrictEqual(models.translate(contact, { status: "open" }, contact.channels[0]), { contact: true });
  assert.deepStrictEqual(models.translate(contact, { status: "close" }, contact.channels[0]), { contact: false });

  const leak = spec("sensor_wleak.aq1");
  assert.deepStrictEqual(models.translate(leak, { status: "leak" }, leak.channels[0]), { leak: true });
  assert.deepStrictEqual(models.translate(leak, { status: "no_leak" }, leak.channels[0]), { leak: false });

  const smoke = spec("smoke");
  assert.deepStrictEqual(models.translate(smoke, { alarm: "1" }, smoke.channels[0]), { smoke: true });
  assert.deepStrictEqual(models.translate(smoke, { alarm: "2" }, smoke.channels[0]), { smoke: true });
  assert.deepStrictEqual(models.translate(smoke, { alarm: "0" }, smoke.channels[0]), { smoke: false });
  // 64 is a sensitivity fault, not a smoke event.
  assert.deepStrictEqual(models.translate(smoke, { alarm: "64" }, smoke.channels[0]), {});

  const gas = spec("natgas");
  assert.deepStrictEqual(models.translate(gas, { alarm: "1" }, gas.channels[0]), { gas: true });
  assert.deepStrictEqual(models.translate(gas, { alarm: "0" }, gas.channels[0]), { gas: false });
});

test("a one-gang wall switch is a single switch with an `on` channel", () => {
  const s = spec("ctrl_ln1");
  assert.strictEqual(s.type, "switch");
  assert.strictEqual(s.channels.length, 1);
  assert.deepStrictEqual(s.capabilities, ["on", "online"]);
  assert.deepStrictEqual(models.translate(s, { channel_0: "on" }, s.channels[0]), { on: true });
  assert.deepStrictEqual(models.translate(s, { channel_0: "off" }, s.channels[0]), { on: false });
  // "unknown" is a state the gateway reports after a re-pair; ignore it.
  assert.deepStrictEqual(models.translate(s, { channel_0: "unknown" }, s.channels[0]), {});
});

test("a two-gang wall switch exposes one channel per gang", () => {
  const s = spec("ctrl_neutral2");
  assert.strictEqual(s.channels.length, 2);
  assert.deepStrictEqual(s.channels.map((channel) => channel.field), ["channel_0", "channel_1"]);
  assert.deepStrictEqual(s.channels.map((channel) => channel.count), [2, 2]);
  assert.deepStrictEqual(models.translate(s, { channel_0: "on", channel_1: "off" }, s.channels[0]), { on: true });
  assert.deepStrictEqual(models.translate(s, { channel_0: "on", channel_1: "off" }, s.channels[1]), { on: false });
});

test("the plug carries load power and the cumulative energy counter", () => {
  const s = spec("plug");
  assert.strictEqual(s.type, "switch");
  assert.ok(s.capabilities.includes("power"));
  assert.ok(s.capabilities.includes("energy"));
  assert.deepStrictEqual(
    models.translate(s, { status: "on", load_power: "9.57", power_consumed: "0.57" }, s.channels[0]),
    { on: true, power: 9.57, energy: 0.57 },
  );
});

test("proto 2 renames the plug channel and the button fields", () => {
  const plug1 = spec("plug", 1);
  const plug2 = spec("plug", 2);
  assert.strictEqual(plug1.channels[0].field, "status");
  assert.strictEqual(plug2.channels[0].field, "channel_0");
  assert.deepStrictEqual(models.translate(plug2, { channel_0: "on" }, plug2.channels[0]), { on: true });

  const button1 = spec("86sw2", 1);
  const button2 = spec("86sw2", 2);
  assert.deepStrictEqual(button1.channels.map((c) => c.field), ["channel_0", "channel_1"]);
  assert.deepStrictEqual(button2.channels.map((c) => c.field), ["button_0", "button_1"]);
});

test("a wireless switch click raises `active` and nothing else", () => {
  const s = spec("switch");
  assert.strictEqual(s.type, "sensor");
  assert.ok(s.capabilities.includes("active"));
  assert.deepStrictEqual(models.translate(s, { status: "click" }, s.channels[0]), { active: true });
  assert.deepStrictEqual(models.translate(s, { status: "double_click", voltage: "3000" }, s.channels[0]), {
    active: true,
    battery: 40,
    battery_low: false,
  });
  assert.deepStrictEqual(models.translate(s, { status: "unknown" }, s.channels[0]), {});
});

test("the curtain percentage maps straight to position, 255 meaning unknown", () => {
  const s = spec("curtain");
  assert.strictEqual(s.type, "blind");
  assert.deepStrictEqual(s.capabilities, ["position", "control", "online"]);
  assert.deepStrictEqual(models.translate(s, { curtain_level: "50" }, s.channels[0]), { position: 50 });
  assert.deepStrictEqual(models.translate(s, { curtain_level: 100 }, s.channels[0]), { position: 100 });
  assert.deepStrictEqual(models.translate(s, { curtain_level: "255" }, s.channels[0]), {});
});

test("commands map to the documented write payloads", () => {
  const switchSpec = spec("ctrl_neutral2");
  assert.deepStrictEqual(models.commandPayload(switchSpec, switchSpec.channels[0], "on", true, 1), { channel_0: "on" });
  assert.deepStrictEqual(models.commandPayload(switchSpec, switchSpec.channels[1], "on", false, 1), { channel_1: "off" });
  assert.strictEqual(models.commandPayload(switchSpec, switchSpec.channels[0], "brightness", 50, 1), null);

  const plug = spec("plug", 1);
  assert.deepStrictEqual(models.commandPayload(plug, plug.channels[0], "on", true, 1), { status: "on" });

  const blind = spec("curtain", 1);
  assert.deepStrictEqual(models.commandPayload(blind, blind.channels[0], "position", 25, 1), { curtain_level: 25 });
  assert.deepStrictEqual(models.commandPayload(blind, blind.channels[0], "position", 140, 1), { curtain_level: 100 });
  assert.deepStrictEqual(models.commandPayload(blind, blind.channels[0], "control", "open", 1), { status: "open" });
  assert.deepStrictEqual(models.commandPayload(blind, blind.channels[0], "control", "stop", 1), { status: "stop" });
  assert.strictEqual(models.commandPayload(blind, blind.channels[0], "control", "dance", 1), null);
  assert.strictEqual(models.commandPayload(blind, blind.channels[0], "position", "abc", 1), null);

  // proto 2 names the curtain status field differently.
  const blind2 = spec("curtain", 2);
  assert.deepStrictEqual(models.commandPayload(blind2, blind2.channels[0], "control", "close", 2), { curtain_status: "close" });
});

test("read-only families refuse write keys", () => {
  const sensorSpec = spec("sensor_ht");
  assert.strictEqual(models.commandPayload(sensorSpec, sensorSpec.channels[0], "temperature", 21, 1), null);
  const button = spec("switch");
  assert.strictEqual(models.commandPayload(button, button.channels[0], "active", true, 1), null);
});

test("models this plugin does not map are reported as unsupported, not guessed", () => {
  // Cube gestures, vibration, door locks and the air-conditioning companion
  // have no honest Doimus state key in this protocol (see README "Limits").
  for (const model of ["cube", "vibration", "vibration.aq1", "lock.aq1", "lock.acn02", "acpartner.v3", "gateway"]) {
    assert.strictEqual(models.specFor(model, 1), null, `${model} must stay unmapped`);
  }
  assert.strictEqual(models.specFor("", 1), null);
});

test("every mapped model resolves to a Doimus device type from the allowed set", () => {
  const allowed = new Set(["light", "switch", "outlet", "fan", "lock", "blind", "thermostat", "air_conditioner", "sensor", "presence_sensor", "camera", "doorbell", "meter", "ai_assistant", "speaker", "bridge"]);
  for (const model of Object.keys(models.MODELS)) {
    const s = models.specFor(model, 1);
    assert.ok(s, `${model} must resolve`);
    assert.ok(allowed.has(s.type), `${model} has a type outside the Doimus set: ${s.type}`);
    assert.ok(s.capabilities.includes("online"), `${model} must declare online`);
    assert.ok(s.channels.length >= 1, `${model} must have at least one channel`);
    for (const channel of s.channels) {
      assert.strictEqual(channel.count, s.channels.length);
    }
  }
});
