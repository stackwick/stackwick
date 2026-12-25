import assert from "node:assert/strict";
import { createHmac, pbkdf2Sync, randomBytes, scryptSync } from "node:crypto";
import { test } from "node:test";
import {
  createPasswordVerifier,
  needsPasswordVerifierUpgrade,
  verifyPassword,
} from "../src/auth/password.ts";

const password = "correct horse battery staple";
const pepper = randomBytes(32).toString("base64");
const otherPepper = randomBytes(32).toString("base64");

function pepperedKey(value, secret) {
  return createHmac("sha256", secret).update(value).digest();
}

test("new password verifiers use peppered PBKDF2-HMAC-SHA-256 with 10,000 iterations", async () => {
  const verifier = await createPasswordVerifier(password, pepper);
  const [format, iterations, salt, hash] = verifier.split("$");
  assert.equal(format, "pbkdf2-sha256-pepper-v1");
  assert.equal(iterations, "10000");
  assert.equal(verifier.split("$").length, 4);
  assert.equal(Buffer.from(salt, "base64url").length, 16);
  assert.equal(Buffer.from(hash, "base64url").length, 32);
  assert.equal(
    pbkdf2Sync(
      pepperedKey(password, pepper),
      Buffer.from(salt, "base64url"),
      10000,
      32,
      "sha256",
    ).toString("base64url"),
    hash,
  );
  assert.equal(await verifyPassword(password, verifier, pepper), true);
  assert.equal(await verifyPassword("wrong password", verifier, pepper), false);
  assert.equal(await verifyPassword(password, verifier, otherPepper), false);
});

test("PBKDF2 verifiers use fresh salts", async () => {
  const first = await createPasswordVerifier(password, pepper);
  const second = await createPasswordVerifier(password, pepper);
  assert.notEqual(first, second);
  assert.equal(await verifyPassword(password, first, pepper), true);
  assert.equal(await verifyPassword(password, second, pepper), true);
});

test("legacy scrypt-v1 verifiers remain accepted", async () => {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 32, {
    N: 32768,
    r: 8,
    p: 3,
    maxmem: 64 * 1024 * 1024,
  });
  const verifier = `scrypt-v1$${salt.toString("base64url")}$${hash.toString("base64url")}`;
  assert.equal(await verifyPassword(password, verifier), true);
  assert.equal(await verifyPassword("wrong password", verifier), false);
});

test("unpeppered PBKDF2 verifiers remain accepted and request an upgrade", async () => {
  const salt = randomBytes(16);
  const hash = pbkdf2Sync(password, salt, 10000, 32, "sha256");
  const verifier = `pbkdf2-sha256-v1$10000$${salt.toString("base64url")}$${hash.toString("base64url")}`;
  assert.equal(await verifyPassword(password, verifier), true);
  assert.equal(await verifyPassword("wrong password", verifier), false);
  assert.equal(needsPasswordVerifierUpgrade(verifier), true);
});

test("verifier upgrade detection covers legacy and weaker peppered verifiers", async () => {
  const current = await createPasswordVerifier(password, pepper);
  assert.equal(needsPasswordVerifierUpgrade(current), false);

  const salt = randomBytes(16);
  const legacy = `scrypt-v1$${salt.toString("base64url")}$${scryptSync(
    password,
    salt,
    32,
    { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 },
  ).toString("base64url")}`;
  assert.equal(needsPasswordVerifierUpgrade(legacy), true);

  const stronger = `pbkdf2-sha256-v1$20000$${salt.toString("base64url")}$${pbkdf2Sync(
    password,
    salt,
    20000,
    32,
    "sha256",
  ).toString("base64url")}`;
  assert.equal(await verifyPassword(password, stronger), true);
  assert.equal(needsPasswordVerifierUpgrade(stronger), false);

  const weaker = `pbkdf2-sha256-pepper-v1$5000$${salt.toString("base64url")}$${pbkdf2Sync(
    pepperedKey(password, pepper),
    salt,
    5000,
    32,
    "sha256",
  ).toString("base64url")}`;
  assert.equal(await verifyPassword(password, weaker, pepper), true);
  assert.equal(needsPasswordVerifierUpgrade(weaker), true);
  assert.equal(needsPasswordVerifierUpgrade(undefined), false);
});

test("peppered verifiers accept any non-empty pepper and reject missing or empty values", async () => {
  const verifier = await createPasswordVerifier(password, pepper);
  const shortVerifier = await createPasswordVerifier(password, "x");
  assert.equal(await verifyPassword(password, shortVerifier, "x"), true);
  assert.equal(
    await verifyPassword("wrong password", shortVerifier, "x"),
    false,
  );
  assert.equal(await verifyPassword(password, shortVerifier, "y"), false);
  assert.equal(await verifyPassword(password, verifier, "x"), false);
  for (const invalid of [undefined, ""]) {
    await assert.rejects(
      verifyPassword(password, verifier, invalid),
      /PASSWORD_PEPPER/,
    );
    await assert.rejects(
      createPasswordVerifier(password, invalid),
      /PASSWORD_PEPPER/,
    );
  }
});

test("malformed and unsupported verifiers fail", async () => {
  const valid = await createPasswordVerifier(password, pepper);
  const [, , salt, hash] = valid.split("$");
  for (const verifier of [
    undefined,
    "",
    "scrypt-v1$invalid",
    "pbkdf2-sha256-v1$600000$short$short",
    `pbkdf2-sha256-v1$0$${salt}$${hash}`,
    `pbkdf2-sha256-v1$9000000$${salt}$${hash}`,
    `pbkdf2-sha256-v1$600000$${hash}$${salt}`,
    "pbkdf2-sha256-pepper-v1$10000$short$short",
    `pbkdf2-sha256-pepper-v1$0$${salt}$${hash}`,
    `pbkdf2-sha256-pepper-v1$9000000$${salt}$${hash}`,
    "argon2id$v=19$m=65536,t=3,p=4$c2FsdA$aGFzaA",
  ]) {
    assert.equal(await verifyPassword(password, verifier, pepper), false);
  }
});
