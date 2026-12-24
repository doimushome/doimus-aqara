"use strict";

const { test } = require("node:test");
const assert = require("node:assert");

const { GatewayClient } = require("../src/gateway");
const { deriveWriteKey } = require("../src/crypto");

const IP = "192.168.1.50";
const KEY = "0987654321qwerty";

// A fake UDP socket: every datagram the client sends is handed to the
// responder, whose reply (if any) is delivered back through the client's own
// message handler. No real socket is opened anywhere in this file.
function autopilot(client, responder) {
  const sent = [];
  client.socket = {
    send(buffer, port, ip, callback) {
      const text = buffer.toString("utf8");
      sent.push({ text, json: JSON.parse(text), port, ip });
      callback(null);
      const reply = responder(JSON.parse(text), sent.length);
      if (reply) {
        setImmediate(() => client._onMessage(Buffer.from(JSON.stringify(reply), "utf8"), { address: IP }));
      }
    },
    close() {},
    removeAllListeners() {},
  };
  client.closed = false;
  return sent;
}

function newClient(options = {}) {
  return new GatewayClient({ ip: IP, key: KEY, timeoutMs: options.timeoutMs || 200, ...options });
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("the client refuses a LAN key that is not 16 characters", () => {
  assert.throws(() => new GatewayClient({ ip: IP, key: "short" }), /16 characters/);
});

test("listDevices learns the gateway id, token, protocol version and sub-device ids", async () => {
  const client = newClient();
  const sent = autopilot(client, (cmd) => {
    if (cmd.cmd === "get_id_list") {
      return { cmd: "get_id_list_ack", sid: "1022780", token: "1234567890abcdef", data: '["158d0000123456","158d0000123457"]' };
    }
    if (cmd.cmd === "read" && cmd.sid === "1022780") {
      return { cmd: "read_ack", sid: "1022780", model: "gateway", short_id: 0, data: '{"proto_version":"1.0.6","illumination":350}' };
    }
    return null;
  });

  const listing = await client.listDevices();
  assert.deepStrictEqual(listing, {
    gatewaySid: "1022780",
    token: "1234567890abcdef",
    sids: ["158d0000123456", "158d0000123457"],
    proto: "1.0.6",
    protoMajor: 1,
  });
  assert.deepStrictEqual(sent[0].json, { cmd: "get_id_list" });
  assert.deepStrictEqual(sent[1].json, { cmd: "read", sid: "1022780" });
  assert.strictEqual(sent[0].port, 9898);
  assert.strictEqual(sent[0].ip, IP);
});

test("listDevices falls back to `discovery` on a protocol-2 gateway", async () => {
  const client = newClient({ timeoutMs: 20 });
  const sent = autopilot(client, (cmd) => {
    // A protocol-2 gateway ignores get_id_list entirely.
    if (cmd.cmd === "discovery") {
      return {
        cmd: "discovery_rsp",
        sid: "6409802da3b3",
        token: "1234567890abcdef",
        dev_list: [{ sid: "158d0000123456" }, { sid: "158d0000123457" }],
      };
    }
    return null;
  });

  const listing = await client.listDevices();
  assert.deepStrictEqual(listing.sids, ["158d0000123456", "158d0000123457"]);
  assert.strictEqual(listing.gatewaySid, "6409802da3b3");
  assert.strictEqual(listing.protoMajor, 2);
  assert.deepStrictEqual(sent.map((entry) => entry.json.cmd), ["get_id_list", "discovery"]);
});

test("listDevices reuses the protocol it learned for the next poll", async () => {
  const client = newClient({ timeoutMs: 20 });
  const sent = autopilot(client, (cmd) => {
    if (cmd.cmd === "discovery") {
      return { cmd: "discovery_rsp", sid: "6409802da3b3", token: "1234567890abcdef", dev_list: [] };
    }
    return null;
  });
  await client.listDevices();
  sent.length = 0;
  await client.listDevices();
  assert.deepStrictEqual(sent.map((entry) => entry.json.cmd), ["discovery"], "no wasted timeout on the second poll");
});

test("a gateway that answers neither command produces one clear error", async () => {
  const client = newClient({ timeoutMs: 15 });
  autopilot(client, () => null);
  await assert.rejects(
    () => client.listDevices(),
    /did not answer get_id_list or discovery \(no discovery_rsp \/ get_id_list_ack reply from 192\.168\.1\.50:9898 within 15 ms\)/,
  );
});

test("readDevice decodes a proto-1 read_ack payload", async () => {
  const client = newClient();
  client.protoMajor = 1;
  autopilot(client, (cmd) => {
    if (cmd.cmd === "read") {
      return { cmd: "read_ack", sid: "158d0000123456", model: "ctrl_neutral2", short_id: 4343, data: '{"channel_0":"on","channel_1":"off"}' };
    }
    return null;
  });

  const reading = await client.readDevice("158d0000123456");
  assert.strictEqual(reading.model, "ctrl_neutral2");
  assert.strictEqual(reading.shortId, 4343);
  assert.deepStrictEqual(reading.payload, { channel_0: "on", channel_1: "off" });
});

test("readDevice surfaces a gateway error instead of an empty device", async () => {
  const client = newClient();
  autopilot(client, () => ({ cmd: "read_ack", sid: "158d0000123456", data: '{"error":"device not found"}' }));
  await assert.rejects(() => client.readDevice("158d0000123456"), /device not found/);
});

test("a write carries the derived key for the gateway's current token", async () => {
  const client = newClient();
  client.token = "1234567890abcdef";
  client.protoMajor = 1;
  const sent = autopilot(client, (cmd) => {
    if (cmd.cmd === "write") return { cmd: "write_ack", sid: "158d0000123456", data: '{"channel_0":"on"}' };
    return null;
  });

  await client.writeDevice({
    sid: "158d0000123456",
    model: "ctrl_neutral1",
    shortId: 4343,
    data: { channel_0: "on" },
  });

  assert.strictEqual(sent.length, 1);
  assert.strictEqual(sent[0].json.cmd, "write");
  assert.strictEqual(sent[0].json.model, "ctrl_neutral1");
  assert.strictEqual(sent[0].json.short_id, 4343);
  const payload = JSON.parse(sent[0].json.data);
  assert.strictEqual(payload.channel_0, "on");
  assert.strictEqual(payload.key, deriveWriteKey(KEY, "1234567890abcdef"));
  assert.match(payload.key, /^[0-9a-f]{32}$/);
});

test("a protocol-2 write puts the key at the top level and the values in params", async () => {
  const client = newClient();
  client.token = "1234567890abcdef";
  client.protoMajor = 2;
  const sent = autopilot(client, (cmd) => {
    if (cmd.cmd === "write") return { cmd: "write_rsp", sid: "158d0000123456", params: [{ curtain_level: 25 }] };
    return null;
  });

  await client.writeDevice({ sid: "158d0000123456", model: "curtain", shortId: 4343, data: { curtain_level: 25 } });
  assert.deepStrictEqual(sent[0].json, {
    cmd: "write",
    sid: "158d0000123456",
    key: deriveWriteKey(KEY, "1234567890abcdef"),
    params: [{ curtain_level: 25 }],
  });
});

test("an Invalid key reply refreshes the token and retries the write once", async () => {
  const client = newClient();
  client.token = "stale-token-1234";
  client.protoMajor = 1;
  let writes = 0;
  const sent = autopilot(client, (cmd) => {
    if (cmd.cmd === "get_id_list") {
      return { cmd: "get_id_list_ack", sid: "1022780", token: "fresh-token-5678", data: "[]" };
    }
    if (cmd.cmd === "read") return { cmd: "read_ack", sid: "1022780", model: "gateway", data: '{"proto_version":"1.0.6"}' };
    if (cmd.cmd === "write") {
      writes += 1;
      if (writes === 1) return { cmd: "write_ack", sid: "158d0000123456", data: '{"error":"Invalid key"}' };
      return { cmd: "write_ack", sid: "158d0000123456", data: '{"channel_0":"on"}' };
    }
    return null;
  });

  await client.writeDevice({ sid: "158d0000123456", model: "ctrl_neutral1", shortId: 4343, data: { channel_0: "on" } });

  const writeFrames = sent.filter((entry) => entry.json.cmd === "write");
  assert.strictEqual(writeFrames.length, 2);
  assert.strictEqual(JSON.parse(writeFrames[0].json.data).key, deriveWriteKey(KEY, "stale-token-1234"));
  assert.strictEqual(JSON.parse(writeFrames[1].json.data).key, deriveWriteKey(KEY, "fresh-token-5678"));
});

test("a key the gateway keeps rejecting fails with the settings to check", async () => {
  const client = newClient();
  client.token = "1234567890abcdef";
  client.protoMajor = 1;
  autopilot(client, (cmd) => {
    if (cmd.cmd === "get_id_list") return { cmd: "get_id_list_ack", sid: "1022780", token: "1234567890abcdef", data: "[]" };
    if (cmd.cmd === "read") return { cmd: "read_ack", sid: "1022780", model: "gateway", data: '{"proto_version":"1.0.6"}' };
    if (cmd.cmd === "write") return { cmd: "write_ack", sid: "158d0000123456", data: '{"error":"Invalid key"}' };
    return null;
  });

  await assert.rejects(
    () => client.writeDevice({ sid: "158d0000123456", model: "ctrl_neutral1", shortId: 1, data: { channel_0: "on" } }),
    /rejected the LAN key \(Invalid key\) — check the 16-character LAN key/,
  );
});

test("a write before any token lists the devices first", async () => {
  const client = newClient();
  client.protoMajor = 1;
  const sent = autopilot(client, (cmd) => {
    if (cmd.cmd === "get_id_list") return { cmd: "get_id_list_ack", sid: "1022780", token: "1234567890abcdef", data: "[]" };
    if (cmd.cmd === "read") return { cmd: "read_ack", sid: "1022780", model: "gateway", data: '{"proto_version":"1.0.6"}' };
    if (cmd.cmd === "write") return { cmd: "write_ack", sid: "158d0000123456", data: '{"channel_0":"on"}' };
    return null;
  });

  await client.writeDevice({ sid: "158d0000123456", model: "ctrl_neutral1", shortId: 1, data: { channel_0: "on" } });
  assert.deepStrictEqual(sent.map((entry) => entry.json.cmd), ["get_id_list", "read", "write"]);
});

test("a gateway heartbeat refreshes the token and is forwarded as a push", async () => {
  const client = newClient();
  const pushes = [];
  client.on("push", (frame, rinfo) => pushes.push({ frame, rinfo }));

  client._onMessage(
    Buffer.from(JSON.stringify({ cmd: "heartbeat", model: "gateway", sid: "1022780", short_id: 0, token: "rotated-token-9", data: '{"ip":"192.168.1.50"}' })),
    { address: IP },
  );
  assert.strictEqual(client.token, "rotated-token-9");
  assert.strictEqual(pushes.length, 1);
  assert.strictEqual(pushes[0].frame.model, "gateway");
  assert.strictEqual(pushes[0].rinfo.address, IP);

  client._onMessage(
    Buffer.from(JSON.stringify({ cmd: "report", model: "magnet", sid: "158d0000123456", data: '{"status":"open"}' })),
    { address: IP },
  );
  assert.strictEqual(pushes.length, 2);
  assert.strictEqual(pushes[1].frame.cmd, "report");

  // Stray traffic on 9898 is not JSON and must not be forwarded.
  client._onMessage(Buffer.from("\u0000\u0001garbage"), { address: IP });
  assert.strictEqual(pushes.length, 2);
});

test("closing the client rejects the request in flight", async () => {
  const client = newClient({ timeoutMs: 5000 });
  autopilot(client, () => null);
  const pending = client.readDevice("158d0000123456");
  await tick();
  client.close();
  await assert.rejects(() => pending, /gateway connection was closed/);
});

test("a request with no reply times out with the address in the message", async () => {
  const client = newClient({ timeoutMs: 15 });
  autopilot(client, () => null);
  client.protoMajor = 1;
  await assert.rejects(() => client.readDevice("158d0000123456"), /no read_ack \/ read_rsp reply from 192\.168\.1\.50:9898 within 15 ms/);
});

test("sending on a closed client reports it instead of throwing synchronously", async () => {
  const client = newClient({ timeoutMs: 20 });
  client.socket = null;
  await assert.rejects(() => client.readDevice("158d0000123456"), /not connected to 192\.168\.1\.50:9898/);
});
