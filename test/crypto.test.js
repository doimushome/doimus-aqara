"use strict";

const { test } = require("node:test");
const assert = require("node:assert");

const { deriveWriteKey, decryptWriteKey, validateKey, AES_IV, WRITE_KEY_HEX_LENGTH } = require("../src/crypto");

// The vendor protocol document (Lumi gateway LAN communication protocol
// V1.0.7, §6) works this example through by hand: LAN key
// "0987654321qwerty" and token "1234567890abcdef" produce the 16-byte
// ciphertext 3E B4 3E 37 C2 0A FF 4C 58 72 CC 0D 04 D8 13 14. The document
// prints the write key in upper case; the field's community reference emits
// lower case, which is what the gateway accepts.
test("derives the write key the vendor document prints", () => {
  const key = deriveWriteKey("0987654321qwerty", "1234567890abcdef");
  assert.strictEqual(key, "3eb43e37c20aff4c5872cc0d04d81314");
  assert.strictEqual(key, key.toUpperCase().toLowerCase());
  assert.strictEqual(key.length, WRITE_KEY_HEX_LENGTH);
});

// Round-trip: the derived key decrypts back to the token it came from, which
// is the property the gateway itself relies on to authenticate a write.
test("a derived write key decrypts back to the gateway token", () => {
  const samples = [
    ["0123456789abcdef", "0011223344556677"],
    ["synthetic-key-01", "synthetic-token1"],
    ["aaaaaaaaaaaaaaaa", "zzzzzzzzzzzzzzzz"],
  ];
  for (const [lanKey, token] of samples) {
    const writeKey = deriveWriteKey(lanKey, token);
    assert.match(writeKey, /^[0-9a-f]{32}$/);
    assert.strictEqual(decryptWriteKey(lanKey, writeKey), token);
  }
});

test("the write key changes with both the key and the token", () => {
  const base = deriveWriteKey("0987654321qwerty", "1234567890abcdef");
  assert.notStrictEqual(base, deriveWriteKey("0987654321qwertz", "1234567890abcdef"));
  assert.notStrictEqual(base, deriveWriteKey("0987654321qwerty", "1234567890abcdee"));
});

test("a LAN key that is not 16 characters is rejected", () => {
  assert.throws(() => validateKey("too-short"), /16 characters/);
  assert.throws(() => validateKey("waytoolonglanpassword"), /16 characters/);
  assert.throws(() => validateKey(""), /16 characters/);
  assert.throws(() => deriveWriteKey("short", "1234567890abcdef"), /16 characters/);
});

test("a short or long token cannot break the derivation", () => {
  // A malformed token is zero-padded / truncated to the one AES block the
  // gateway validates rather than throwing inside the poll loop.
  const short = deriveWriteKey("0987654321qwerty", "abc");
  const padded = deriveWriteKey("0987654321qwerty", "abc\0\0\0\0\0\0\0\0\0\0\0\0\0");
  assert.strictEqual(short, padded);
  assert.strictEqual(short.length, 32);

  const long = deriveWriteKey("0987654321qwerty", "1234567890abcdefEXTRA");
  assert.strictEqual(long, deriveWriteKey("0987654321qwerty", "1234567890abcdef"));
});

test("a missing token is an error, not a silent all-zero key", () => {
  assert.throws(() => deriveWriteKey("0987654321qwerty", ""), /token/);
  assert.throws(() => deriveWriteKey("0987654321qwerty", null), /token/);
});

test("decryptWriteKey rejects anything that is not 32 hex characters", () => {
  assert.throws(() => decryptWriteKey("0987654321qwerty", "not-hex"), /32 hex/);
  assert.throws(() => decryptWriteKey("0987654321qwerty", "3eb43e37c20aff4c5872cc0d04d8131"), /32 hex/);
});

test("the AES IV is the documented 16-byte constant", () => {
  assert.strictEqual(AES_IV.length, 16);
  assert.strictEqual(AES_IV.toString("hex"), "17996d093d28ddb3ba695a2e6f58562e");
});
