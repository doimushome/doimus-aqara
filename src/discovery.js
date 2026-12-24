"use strict";

// LAN discovery for Aqara / Lumi gateways.
//
// The vendor's protocol document defines it exactly (§ "网关设备发现"):
// multicast {"cmd":"whois"} to 224.0.0.50:4321, and every gateway answers by
// unicast with {"cmd":"iam","ip":"192.168.0.42","port":"9898","model":"gateway",…}.
//
// Some firmware never enables the local protocol (see README "Limits"), so an
// empty list is a valid answer and manual IP + key always stays available.

const dgram = require("node:dgram");

const protocol = require("./protocol");
const { DISCOVERY_TIMEOUT_MS } = require("./constants");

function discoverGateways(options) {
  const opts = options || {};
  const timeoutMs = opts.timeoutMs || DISCOVERY_TIMEOUT_MS;
  const log = typeof opts.log === "function" ? opts.log : () => {};

  return new Promise((resolve) => {
    const found = new Map();
    const socket = dgram.createSocket({ type: "udp4", reuseAddr: true });
    let finished = false;
    let timer = null;

    const finish = () => {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      try {
        socket.close();
      } catch (_) {
        // never bound
      }
      resolve([...found.values()]);
    };

    timer = setTimeout(finish, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();

    socket.on("error", (err) => {
      log("warn", `LAN discovery failed: ${err.message}`);
      finish();
    });

    socket.on("message", (message, rinfo) => {
      const frame = protocol.parseFrame(message);
      if (!frame || frame.cmd !== "iam") return;
      const ip = String(frame.ip || (rinfo && rinfo.address) || "").trim();
      if (!ip || found.has(ip)) return;
      found.set(ip, {
        ip,
        port: Number(frame.port) || protocol.PORT,
        sid: frame.sid ? String(frame.sid) : "",
        model: frame.model ? String(frame.model) : "gateway",
        name: `Aqara gateway ${frame.sid ? String(frame.sid) : ip}`,
      });
    });

    socket.bind(0, () => {
      socket.send(Buffer.from(protocol.WHOIS, "utf8"), protocol.DISCOVERY_PORT, protocol.MULTICAST_ADDRESS, (err) => {
        if (err) {
          log("warn", `LAN discovery could not send the whois datagram: ${err.message}`);
          finish();
        }
      });
    });
  });
}

module.exports = { discoverGateways };
