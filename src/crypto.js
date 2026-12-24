"use strict";

// Key material for the Lumi / Aqara gateway LAN protocol.
//
// Verified against the vendor's own protocol document (Lumi gateway LAN
// communication protocol V1.0.7, 2017-05-25, §2 and §6, shipped in
// eltonfan/aqara-dotnet-sdk) and against the long-lived community
// implementation PyXiaomiGateway:
//
//   * the gateway's LAN key is a 16-byte ASCII string, shown in the Mi Home
//     app once the gateway's local (LAN) protocol is enabled;
//   * a write command carries a 32-hex-character `key`, derived by encrypting
//     the gateway's current 16-byte `token` with AES-128-CBC using the LAN key
//     and a fixed all-zero-except-this IV, then hex-encoding the first
//     16-byte ciphertext block.
//
//   unsigned char const AES_KEY_IV[16] = {
//     0x17, 0x99, 0x6d, 0x09, 0x3d, 0x28, 0xdd, 0xb3,
//     0xba, 0x69, 0x5a, 0x2e, 0x6f, 0x58, 0x56, 0x2e,
//   };
//
// This file is an independent implementation written from those documented
// facts; no upstream code is included (see NOTICE).

const crypto = require("node:crypto");

const AES_IV = Buffer.from([
  0x17, 0x99, 0x6d, 0x09, 0x3d, 0x28, 0xdd, 0xb3,
  0xba, 0x69, 0x5a, 0x2e, 0x6f, 0x58, 0x56, 0x2e,
]);

const KEY_LENGTH = 16;
const TOKEN_LENGTH = 16;
const WRITE_KEY_HEX_LENGTH = 32;

// The LAN key is 16 single-byte ASCII characters — the AES-128 key block.
function validateKey(key) {
  const text = String(key === null || key === undefined ? "" : key).trim();
  if (text.length !== KEY_LENGTH) {
    throw new Error(`the LAN key must be exactly ${KEY_LENGTH} characters (got ${text.length})`);
  }
  const buffer = Buffer.from(text, "ascii");
  if (buffer.length !== KEY_LENGTH) {
    throw new Error(`the LAN key must be ${KEY_LENGTH} single-byte ASCII characters`);
  }
  return buffer;
}

// Exactly one AES block: the token is 16 characters in the documented
// protocol. A shorter token is zero-padded so a malformed token cannot make
// the cipher throw; a longer one is truncated to the first block, which is the
// block the gateway validates.
function tokenBlock(token) {
  const text = String(token === null || token === undefined ? "" : token);
  if (!text) throw new Error("the gateway has not sent a token yet");
  const block = Buffer.alloc(TOKEN_LENGTH);
  Buffer.from(text.slice(0, TOKEN_LENGTH), "ascii").copy(block);
  return block;
}

// hex(AES-128-CBC(lanKey, iv=const, tokenBlock)) — 32 lowercase hex chars.
// The vendor document prints the example in upper case and the field's own
// community reference emits lower case; the gateway accepts the hex either
// way, and lower case is what has been interoperating in the field for years.
function deriveWriteKey(key, token) {
  const cipher = crypto.createCipheriv("aes-128-cbc", validateKey(key), AES_IV);
  cipher.setAutoPadding(false);
  const out = Buffer.concat([cipher.update(tokenBlock(token)), cipher.final()]);
  return out.subarray(0, TOKEN_LENGTH).toString("hex");
}

// The inverse, used by the tests (and by `--diagnose` style debugging): it
// recovers the 16-character token a write key was derived from.
function decryptWriteKey(key, writeKey) {
  const hex = String(writeKey === null || writeKey === undefined ? "" : writeKey).trim();
  if (!new RegExp(`^[0-9a-fA-F]{${WRITE_KEY_HEX_LENGTH}}$`).test(hex)) {
    throw new Error(`a write key must be ${WRITE_KEY_HEX_LENGTH} hex characters`);
  }
  const decipher = crypto.createDecipheriv("aes-128-cbc", validateKey(key), AES_IV);
  decipher.setAutoPadding(false);
  const out = Buffer.concat([decipher.update(Buffer.from(hex, "hex")), decipher.final()]);
  return out.subarray(0, TOKEN_LENGTH).toString("ascii");
}

module.exports = {
  AES_IV,
  KEY_LENGTH,
  TOKEN_LENGTH,
  WRITE_KEY_HEX_LENGTH,
  validateKey,
  deriveWriteKey,
  decryptWriteKey,
};
