"use strict";

const { test } = require("node:test");
const assert = require("node:assert");

const protocol = require("../src/protocol");

// ── Frames ───────────────────────────────────────────────────────────────────

test("parses a JSON datagram and drops what is not a JSON object", () => {
  const frame = protocol.parseFrame(Buffer.from('{"cmd":"heartbeat","model":"gateway"}'));
  assert.strictEqual(frame.cmd, "heartbeat");
  assert.strictEqual(protocol.parseFrame("not json"), null);
  assert.strictEqual(protocol.parseFrame("[1,2,3]"), null);
  assert.strictEqual(protocol.parseFrame("null"), null);
  assert.strictEqual(protocol.parseFrame(null), null);
});

test("reads an iam frame the way gateway discovery sends it", () => {
  const frame = protocol.parseFrame(
    '{"cmd":"iam","ip":"192.168.0.42","port":"9898","model":"gateway","sid":"6409802da3b3","proto_version":"1.0.6"}',
  );
  assert.strictEqual(frame.cmd, "iam");
  assert.strictEqual(frame.ip, "192.168.0.42");
  assert.strictEqual(Number(frame.port), 9898);
  assert.strictEqual(protocol.protoMajorOf(frame.proto_version, 1), 1);
  assert.strictEqual(protocol.isGatewayModel(frame.model), true);
  assert.strictEqual(protocol.isGatewayModel("sensor_ht"), false);
});

// ── Payload decoding ─────────────────────────────────────────────────────────

// The vendor document prints a few examples with stray spaces inside the keys
// ("\" temperature \"", "\" channel_0\""); the decoder trims them so both the
// fixture and a real gateway land on the same keys.
test("decodes a proto-1 data string and trims stray spaces in keys", () => {
  const frame = protocol.parseFrame(
    '{"cmd":"report","model":"sensor_ht","sid":"112316","short_id":4343,"data":"{\\" temperature \\":\\"2333\\"}"}',
  );
  const payload = protocol.decodePayload(frame, 1);
  assert.deepStrictEqual(payload, { temperature: "2333" });
});

test("decodes a proto-2 params array into one flat payload", () => {
  const frame = protocol.parseFrame(
    '{"cmd":"read_rsp","model":"motion","sid":"158d0000123456","params":[{"motion_status":"motion"},{"voltage":"3000"}]}',
  );
  const payload = protocol.decodePayload(frame, 2);
  assert.deepStrictEqual(payload, { motion_status: "motion", voltage: "3000" });
});

test("a gateway that answered with a non-JSON data string yields an empty payload", () => {
  const payload = protocol.decodePayload({ data: "ok" }, 1);
  assert.deepStrictEqual(payload, {});
});

// ── Sub-device lists ─────────────────────────────────────────────────────────

test("reads sub-device sids from a proto-1 get_id_list_ack", () => {
  const frame = {
    cmd: "get_id_list_ack",
    sid: "1022780",
    token: "1234567890abcdef",
    data: '["158d0000123456","158d0000123457"]',
  };
  assert.deepStrictEqual(protocol.sidsFromFrame(frame), ["158d0000123456", "158d0000123457"]);
});

test("reads sub-device sids from a proto-2 discovery_rsp dev_list", () => {
  const frame = {
    cmd: "discovery_rsp",
    sid: "6409802da3b3",
    token: "1234567890abcdef",
    dev_list: [{ sid: "158d0000123456", model: "magnet" }, { sid: "158d0000123457" }, { sid: "158d0000123456" }],
  };
  assert.deepStrictEqual(protocol.sidsFromFrame(frame), ["158d0000123456", "158d0000123457"]);
});

test("a garbage data field yields no sids instead of throwing", () => {
  assert.deepStrictEqual(protocol.sidsFromFrame({ data: "not json" }), []);
  assert.deepStrictEqual(protocol.sidsFromFrame({}), []);
});

test("protoMajorOf understands the version strings the gateways send", () => {
  assert.strictEqual(protocol.protoMajorOf("1.0.6", 2), 1);
  assert.strictEqual(protocol.protoMajorOf("2.0.4", 1), 2);
  assert.strictEqual(protocol.protoMajorOf(" 2.1 ", 1), 2);
  assert.strictEqual(protocol.protoMajorOf(undefined, 1), 1);
  assert.strictEqual(protocol.protoMajorOf("", 2), 2);
  assert.strictEqual(protocol.protoMajorOf("nonsense", 1), 1);
});

// ── Request building ─────────────────────────────────────────────────────────

test("builds the read command the vendor document specifies", () => {
  assert.deepStrictEqual(protocol.buildReadCmd("158d0000123456"), { cmd: "read", sid: "158d0000123456" });
});

test("a proto-1 write carries string values and the key inside the data string", () => {
  const cmd = protocol.buildWriteCmd({
    protoMajor: 1,
    sid: "158d0000123456",
    model: "ctrl_neutral2",
    shortId: 4343,
    data: { channel_1: "on", curtain_level: 25 },
    key: "3eb43e37c20aff4c5872cc0d04d81314",
  });
  assert.strictEqual(cmd.cmd, "write");
  assert.strictEqual(cmd.model, "ctrl_neutral2");
  assert.strictEqual(cmd.sid, "158d0000123456");
  assert.strictEqual(cmd.short_id, 4343);
  assert.strictEqual(typeof cmd.data, "string");
  const payload = JSON.parse(cmd.data);
  assert.deepStrictEqual(payload, {
    channel_1: "on",
    curtain_level: "25", // proto 1 quotes every value
    key: "3eb43e37c20aff4c5872cc0d04d81314",
  });
});

test("a proto-2 write puts the key at the top level and values in params", () => {
  const cmd = protocol.buildWriteCmd({
    protoMajor: 2,
    sid: "158d0000123456",
    model: "curtain",
    shortId: 4343,
    data: { curtain_level: 25 },
    key: "3eb43e37c20aff4c5872cc0d04d81314",
  });
  assert.deepStrictEqual(cmd, {
    cmd: "write",
    sid: "158d0000123456",
    key: "3eb43e37c20aff4c5872cc0d04d81314",
    params: [{ curtain_level: 25 }], // proto 2 keeps the number
  });
  assert.strictEqual(cmd.data, undefined);
});

// ── Error detection ──────────────────────────────────────────────────────────

test("detects the gateway's Invalid key rejection in both protocol shapes", () => {
  const proto1 = { cmd: "write_ack", sid: "1", data: '{"error":"Invalid key"}' };
  assert.strictEqual(protocol.isInvalidKey(proto1, protocol.decodePayload(proto1, 1)), true);

  const proto2 = { cmd: "write_rsp", sid: "1", params: [{ error: "Invalid key" }] };
  assert.strictEqual(protocol.isInvalidKey(proto2, protocol.decodePayload(proto2, 2)), true);

  const ok = { cmd: "write_ack", sid: "1", data: '{"channel_0":"on"}' };
  assert.strictEqual(protocol.isInvalidKey(ok, protocol.decodePayload(ok, 1)), false);
});

test("errorText surfaces any other gateway error", () => {
  const frame = { cmd: "write_ack", sid: "1", data: '{"error":"device offline"}' };
  assert.strictEqual(protocol.errorText(protocol.decodePayload(frame, 1), frame), "device offline");
  assert.strictEqual(protocol.errorText({}, { cmd: "write_ack", data: '{"channel_0":"on"}' }), null);
});
