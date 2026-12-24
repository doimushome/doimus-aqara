"use strict";

// Message shapes for the Lumi / Aqara gateway LAN protocol (UDP, JSON).
//
// Every fact below comes from the vendor's protocol document (V1.0.7) and the
// protocol-version split that the community implementation PyXiaomiGateway
// documents; see the notes at the top of src/crypto.js and README.md.
//
// Proto version 1 ("1.0.x") — the original gateways:
//   -> {"cmd":"get_id_list"}            <- get_id_list_ack  { sid, token, data: "[\"sid\",…]" }
//   -> {"cmd":"read","sid":sid}         <- read_ack         { sid, model, short_id, data: "{…}" }
//   -> {"cmd":"write",model,sid,short_id,data:"{…,\"key\":\"<32 hex>\"}"}   <- write_ack
//   multicast -> {"cmd":"heartbeat","model":"gateway","sid":…,"token":"16 chars", "data":"{…}"}
//   multicast -> {"cmd":"report","model":…,"sid":…,"short_id":…,"data":"{…}"}
//
// Proto version 2 ("2.0.x") — newer firmware, same device semantics:
//   -> {"cmd":"discovery"}              <- discovery_rsp     { sid, token, dev_list: [{ sid, … }] }
//   -> {"cmd":"read","sid":sid}         <- read_rsp          { sid, model, params: [{ … }] }
//   -> {"cmd":"write","sid":sid,"key":"<32 hex>","params":[{ … }]}        <- write_rsp
//
// Discovery: {"cmd":"whois"} multicast to 224.0.0.50:4321 -> unicast
// {"cmd":"iam","ip":…,"port":"9898","model":"gateway",…}.

const { DISCOVERY_PORT, PORT, MULTICAST_ADDRESS } = require("./constants");

const WHOIS = '{"cmd":"whois"}';

const GATEWAY_MODELS = new Set(["gateway", "gateway.v3", "gateway.aqhm01", "acpartner.v3"]);

function isGatewayModel(model) {
  return GATEWAY_MODELS.has(String(model || ""));
}

// A UDP datagram is JSON, nothing more. Anything else is a stray packet on
// 9898 (there are plenty) and is dropped.
function parseFrame(raw) {
  if (raw === null || raw === undefined) return null;
  let text;
  if (Buffer.isBuffer(raw)) text = raw.toString("utf8");
  else if (typeof raw === "string") text = raw;
  else if (typeof raw === "object") return raw;
  else return null;
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed;
  } catch (_) {
    return null;
  }
}

// The vendor document prints several payloads with stray spaces inside the
// keys ("\" temperature \"", "\" channel_0\""). Trim them so the same fixture
// and a real gateway both decode.
function trimKeys(object) {
  const out = {};
  if (!object || typeof object !== "object") return out;
  for (const [key, value] of Object.entries(object)) {
    out[String(key).trim()] = value;
  }
  return out;
}

// The device payload lives in a JSON *string* on proto 1 and in a `params`
// array of one object on proto 2. Both are folded into one flat object.
// eslint-disable-next-line no-unused-vars
function decodePayload(frame, protoMajor) {
  const source = frame || {};
  const out = {};
  const merge = (value) => {
    if (value && typeof value === "object" && !Array.isArray(value)) Object.assign(out, trimKeys(value));
  };
  if (Array.isArray(source.params)) {
    for (const entry of source.params) merge(entry);
  } else if (source.params && typeof source.params === "object") {
    merge(source.params);
  }
  if (typeof source.data === "string") {
    try {
      const parsed = JSON.parse(source.data);
      if (Array.isArray(parsed)) parsed.forEach(merge);
      else merge(parsed);
    } catch (_) {
      // A gateway that answered with a non-JSON `data` string has nothing we
      // can map; leave the payload empty rather than throwing in the poll.
    }
  } else if (source.data && typeof source.data === "object") {
    if (Array.isArray(source.data)) source.data.forEach(merge);
    else merge(source.data);
  }
  return out;
}

// Sub-device ids: a JSON array in `data` (proto 1) or `dev_list` (proto 2).
function sidsFromFrame(frame) {
  const source = frame || {};
  const sids = [];
  const push = (value) => {
    const sid = typeof value === "object" && value ? value.sid : value;
    if (sid === null || sid === undefined || sid === "") return;
    const text = String(sid);
    if (!sids.includes(text)) sids.push(text);
  };
  if (Array.isArray(source.dev_list)) source.dev_list.forEach(push);
  if (typeof source.data === "string") {
    try {
      const parsed = JSON.parse(source.data);
      if (Array.isArray(parsed)) parsed.forEach(push);
    } catch (_) {
      // not a JSON array — nothing to read
    }
  } else if (Array.isArray(source.data)) {
    source.data.forEach(push);
  }
  return sids;
}

// "1.0.6" -> 1, "2.0.5" -> 2, anything unparseable -> fallback.
function protoMajorOf(version, fallback) {
  const match = /^\s*(\d+)/.exec(String(version === null || version === undefined ? "" : version));
  if (!match) return fallback === undefined ? 1 : fallback;
  return Number(match[1]);
}

function buildReadCmd(sid) {
  return { cmd: "read", sid: String(sid) };
}

// Proto 1 carries every value as a string inside a JSON-encoded `data`
// string, with the derived `key` appended; proto 2 sends a native JSON object
// in `params` and puts the `key` at the top level.
function stringifyValues(data) {
  const out = {};
  for (const [key, value] of Object.entries(data || {})) {
    out[key] = typeof value === "string" ? value : String(value);
  }
  return out;
}

function buildWriteCmd({ protoMajor, sid, model, shortId, data, key }) {
  const values = data || {};
  if (protoMajor >= 2) {
    return { cmd: "write", sid: String(sid), key, params: [{ ...values }] };
  }
  const payload = { ...stringifyValues(values), key };
  const cmd = { cmd: "write", model, sid: String(sid), data: JSON.stringify(payload) };
  if (shortId !== undefined && shortId !== null) cmd.short_id = shortId;
  return cmd;
}

// The gateway answers a write it could not authenticate with
// {"error":"Invalid key"} inside the payload (both protocol shapes).
function isInvalidKey(frame, payload) {
  if (payload && payload.error !== undefined && /invalid key/i.test(String(payload.error))) return true;
  const raw = frame && typeof frame.data === "string" ? frame.data : "";
  if (/invalid\s+key/i.test(raw)) return true;
  if (frame && Array.isArray(frame.params)) {
    for (const entry of frame.params) {
      if (entry && entry.error !== undefined && /invalid\s+key/i.test(String(entry.error))) return true;
    }
  }
  return false;
}

function errorText(payload, frame) {
  if (payload && payload.error !== undefined) return String(payload.error);
  const raw = frame && typeof frame.data === "string" ? frame.data : "";
  const match = /"error"\s*:\s*"([^"]*)"/i.exec(raw);
  return match ? match[1] : null;
}

module.exports = {
  PORT,
  MULTICAST_ADDRESS,
  DISCOVERY_PORT,
  WHOIS,
  GATEWAY_MODELS,
  isGatewayModel,
  parseFrame,
  trimKeys,
  decodePayload,
  sidsFromFrame,
  protoMajorOf,
  buildReadCmd,
  buildWriteCmd,
  stringifyValues,
  isInvalidKey,
  errorText,
};
