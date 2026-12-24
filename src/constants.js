"use strict";

// Wire constants of the Lumi / Aqara gateway LAN protocol.
//
//   * unicast request/report traffic: gateway's UDP port 9898 (the gateway
//     answers `get_id_list`, `read` and `write` on it and sends its own
//     heartbeat and sub-device reports to multicast 224.0.0.50:9898);
//   * discovery: `{"cmd":"whois"}` multicast to 224.0.0.50:4321 — the gateway
//     answers by unicast `{"cmd":"iam","ip":…,"port":"9898",…}`.

const PORT = 9898;
const MULTICAST_ADDRESS = "224.0.0.50";
const DISCOVERY_PORT = 4321;

// How long a single request/response exchange may take before the poll treats
// the gateway as silent.
const REQUEST_TIMEOUT_MS = 3000;

// How long the discovery scan waits for `iam` replies.
const DISCOVERY_TIMEOUT_MS = 3000;

module.exports = {
  PORT,
  MULTICAST_ADDRESS,
  DISCOVERY_PORT,
  REQUEST_TIMEOUT_MS,
  DISCOVERY_TIMEOUT_MS,
};
