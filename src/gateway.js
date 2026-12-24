"use strict";

// The UDP transport that talks to one Aqara / Lumi gateway.
//
// All socket work lives here so the plugin logic can be tested with a fake
// client injected through index.js' `__setTransport` seam — no real UDP in the
// test suite.
//
// Sockets:
//   * one UDP socket, bound to the gateway's protocol port (9898) when it is
//     free so the gateway's multicast `heartbeat` and sub-device `report`
//     frames reach us (join group 224.0.0.50). If 9898 is taken (Home
//     Assistant or another consumer is already listening) we fall back to an
//     ephemeral port: requests and replies still work and the plugin degrades
//     to polling, which `push` reports honestly.
//   * requests are serialised through a promise queue — one datagram in flight
//     at a time — so a chatty poll cannot pile up replies on a slow gateway.

const dgram = require("node:dgram");
const { EventEmitter } = require("node:events");

const protocol = require("./protocol");
const { REQUEST_TIMEOUT_MS, MULTICAST_ADDRESS, PORT } = require("./constants");
const { deriveWriteKey, validateKey } = require("./crypto");

class GatewayClient extends EventEmitter {
  constructor(options) {
    super();
    const opts = options || {};
    this.ip = String(opts.ip || "");
    this.key = String(opts.key || "");
    this.name = String(opts.name || opts.ip || "gateway");
    this.port = opts.port || PORT;
    this.timeoutMs = opts.timeoutMs || REQUEST_TIMEOUT_MS;
    this.log = typeof opts.log === "function" ? opts.log : () => {};

    // Validated up front: a wrong-length key can never authenticate a write.
    validateKey(this.key);

    this.socket = null;
    this.push = false; // did we get the multicast listener on 9898?
    this.closed = false;
    this.token = null;
    this.gatewaySid = null;
    this.proto = "1.0";
    this.protoMajor = null;
    this.pending = new Set();
    this.queue = Promise.resolve();
  }

  // ── Socket ─────────────────────────────────────────────────────────────────

  async open() {
    if (this.socket || this.closed) return;
    let socket = null;
    try {
      socket = await this._bind(this.port);
      try {
        socket.addMembership(MULTICAST_ADDRESS);
        this.push = true;
      } catch (err) {
        this.push = false;
        this.log("warn", `${this.name}: joined no multicast group (${err.message}) — state will be polled only`);
      }
    } catch (err) {
      this.log("warn", `${this.name}: UDP port ${this.port} is not available (${err.message}) — listening on an ephemeral port, state will be polled only`);
      this.push = false;
      socket = await this._bind(0);
    }
    socket.on("message", (message, rinfo) => this._onMessage(message, rinfo));
    socket.on("error", (err) => this.log("warn", `${this.name}: UDP socket error: ${err.message}`));
    this.socket = socket;
    this.closed = false;
  }

  _bind(port) {
    return new Promise((resolve, reject) => {
      const socket = dgram.createSocket({ type: "udp4", reuseAddr: true });
      let settled = false;
      const onError = (err) => {
        if (settled) return;
        settled = true;
        try {
          socket.close();
        } catch (_) {
          // already closed
        }
        reject(err);
      };
      socket.once("error", onError);
      socket.bind(port, () => {
        if (settled) return;
        settled = true;
        socket.removeListener("error", onError);
        resolve(socket);
      });
    });
  }

  async connect() {
    await this.open();
  }

  close() {
    this.closed = true;
    for (const waiter of [...this.pending]) waiter.reject(new Error("the gateway connection was closed"));
    this.pending.clear();
    if (this.socket) {
      const socket = this.socket;
      this.socket = null;
      try {
        socket.removeAllListeners("message");
        socket.close();
      } catch (_) {
        // closing a socket that never bound throws — nothing to do
      }
    }
    this.push = false;
  }

  // ── Requests ───────────────────────────────────────────────────────────────

  _enqueue(work) {
    const run = this.queue.then(work, work);
    this.queue = run.then(() => {}, () => {});
    return run;
  }

  _send(text) {
    return new Promise((resolve, reject) => {
      if (!this.socket || this.closed) {
        reject(new Error(`not connected to ${this.ip}:${this.port}`));
        return;
      }
      this.socket.send(Buffer.from(text, "utf8"), this.port, this.ip, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  _request(payload, expect) {
    return this._enqueue(() => this._exchange(payload, expect));
  }

  _exchange(payload, expect) {
    const text = typeof payload === "string" ? payload : JSON.stringify(payload);
    const wants = Array.isArray(expect) ? expect : [expect];
    return new Promise((resolve, reject) => {
      const waiter = {
        wants,
        resolve: (frame) => {
          cleanup();
          resolve(frame);
        },
        reject: (err) => {
          cleanup();
          reject(err);
        },
        timer: null,
      };
      const cleanup = () => {
        this.pending.delete(waiter);
        if (waiter.timer) clearTimeout(waiter.timer);
        waiter.timer = null;
      };
      waiter.timer = setTimeout(() => {
        waiter.reject(new Error(`no ${wants.join(" / ")} reply from ${this.ip}:${this.port} within ${this.timeoutMs} ms`));
      }, this.timeoutMs);
      if (typeof waiter.timer.unref === "function") waiter.timer.unref();
      this.pending.add(waiter);
      this._send(text).catch((err) => waiter.reject(err));
    });
  }

  _onMessage(message, rinfo) {
    const frame = protocol.parseFrame(message);
    if (!frame) return;
    if (frame.cmd === "heartbeat" && protocol.isGatewayModel(frame.model) && frame.token) {
      // The gateway rotates its token; pick it up so the next write derives a
      // valid key without an extra round trip.
      this.token = String(frame.token);
    }
    for (const waiter of [...this.pending]) {
      if (waiter.wants.includes(frame.cmd)) {
        waiter.resolve(frame);
        break;
      }
    }
    if (frame.cmd === "report" || frame.cmd === "heartbeat") {
      this.emit("push", frame, rinfo || {});
    }
  }

  // ── Protocol operations ────────────────────────────────────────────────────

  // Enumerates the sub-devices, learns the gateway's id, its protocol version
  // and a fresh token. Both protocol shapes are tried because the configured
  // IP alone cannot tell us the firmware's version; the ack's `cmd` does.
  async listDevices() {
    const firstCmd = this.protoMajor === 2 ? { cmd: "discovery" } : { cmd: "get_id_list" };
    let frame = null;
    let failure = null;
    try {
      frame = await this._request(firstCmd, ["get_id_list_ack", "discovery_rsp"]);
    } catch (err) {
      failure = err;
    }
    if (!frame) {
      const otherCmd = firstCmd.cmd === "discovery" ? { cmd: "get_id_list" } : { cmd: "discovery" };
      try {
        frame = await this._request(otherCmd, ["discovery_rsp", "get_id_list_ack"]);
      } catch (err) {
        failure = err;
      }
    }
    if (!frame) {
      throw new Error(
        `the gateway at ${this.ip}:${this.port} did not answer get_id_list or discovery${failure ? ` (${failure.message})` : ""}`,
      );
    }

    this.gatewaySid = frame.sid ? String(frame.sid) : this.gatewaySid;
    if (frame.token) this.token = String(frame.token);

    if (frame.proto_version) {
      this.proto = String(frame.proto_version);
    } else if (!this.protoMajor) {
      this.proto = frame.cmd === "discovery_rsp" ? "2.0" : "1.0";
    }
    this.protoMajor = protocol.protoMajorOf(this.proto, frame.cmd === "discovery_rsp" ? 2 : 1);

    // The gateway's own read_ack carries `proto_version` (vendor document §
    // "读取网关的状态"). Only a protocol-1 ack leaves the version open, so that
    // is the one case worth the extra round trip.
    if (!frame.proto_version && frame.cmd === "get_id_list_ack" && this.gatewaySid) {
      try {
        const gateway = await this._read(this.gatewaySid);
        const version = gateway.payload ? gateway.payload.proto_version : null;
        if (version) {
          this.proto = String(version);
          this.protoMajor = protocol.protoMajorOf(this.proto, this.protoMajor || 1);
        }
      } catch (_) {
        // best effort: the protocol major from the ack's command stands
      }
    }

    return {
      gatewaySid: this.gatewaySid,
      token: this.token,
      sids: protocol.sidsFromFrame(frame),
      proto: this.proto,
      protoMajor: this.protoMajor,
    };
  }

  async _read(sid) {
    const frame = await this._request(protocol.buildReadCmd(sid), ["read_ack", "read_rsp"]);
    const payload = protocol.decodePayload(frame, this.protoMajor || 1);
    const error = protocol.errorText(payload, frame);
    if (error) throw new Error(`gateway refused the read of ${sid}: ${error}`);
    return {
      sid: frame.sid ? String(frame.sid) : String(sid),
      model: frame.model ? String(frame.model) : null,
      shortId: frame.short_id,
      payload,
      frame,
    };
  }

  readDevice(sid) {
    return this._read(sid);
  }

  async writeDevice({ sid, model, shortId, data }) {
    if (!this.token) await this.listDevices();
    if (!this.token) throw new Error("the gateway has not provided a token yet — cannot derive the write key");

    const send = () =>
      this._request(
        protocol.buildWriteCmd({
          protoMajor: this.protoMajor || 1,
          sid,
          model,
          shortId,
          data,
          key: deriveWriteKey(this.key, this.token),
        }),
        ["write_ack", "write_rsp"],
      );

    let frame = await send();
    let payload = protocol.decodePayload(frame, this.protoMajor || 1);
    if (protocol.isInvalidKey(frame, payload)) {
      // A rotated token looks exactly like a wrong key; refetch it once.
      this.log("warn", `${this.name}: the gateway rejected the write key — refreshing the token and retrying`);
      await this.listDevices();
      frame = await send();
      payload = protocol.decodePayload(frame, this.protoMajor || 1);
    }
    if (protocol.isInvalidKey(frame, payload)) {
      throw new Error("the gateway rejected the LAN key (Invalid key) — check the 16-character LAN key in the plugin settings");
    }
    const error = protocol.errorText(payload, frame);
    if (error) throw new Error(error);
    return payload;
  }
}

module.exports = { GatewayClient };
