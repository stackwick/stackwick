import { Buffer } from "node:buffer";
import { scrypt, timingSafeEqual } from "node:crypto";

const saltBytes = 16;
const hashBytes = 32;
// Tuned to stay under the free Workers 10 ms CPU limit on a local host.
const passwordVerifierIterations = 10_000;
// Bound stored work factors so a corrupt verifier cannot pin CPU.
const maxPasswordVerifierIterations = 2_000_000;
const passwordEncoder = new TextEncoder();
const legacyPbkdf2Pattern =
  /^pbkdf2-sha256-v1\$([1-9]\d{0,6})\$([\w-]{22})\$([\w-]{43})$/;
const pepperedPbkdf2Pattern =
  /^pbkdf2-sha256-pepper-v1\$([1-9]\d{0,6})\$([\w-]{22})\$([\w-]{43})$/;
const scryptPattern = /^scrypt-v1\$([\w-]{22})\$([\w-]{43})$/;

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

function decodeBase64Url(
  value: string,
  length: number,
): Uint8Array<ArrayBuffer> | null {
  try {
    const binary = atob(
      value.replaceAll("-", "+").replaceAll("_", "/") +
        "=".repeat((4 - (value.length % 4)) % 4),
    );
    if (binary.length !== length) return null;
    const bytes = new Uint8Array(length);
    for (let index = 0; index < length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
  } catch {
    return null;
  }
}

function deriveScryptKey(password: string, salt: Buffer): Promise<Buffer> {
  // The format version fixes these scrypt parameters for future verification.
  return new Promise((resolve, reject) => {
    scrypt(
      password,
      salt,
      hashBytes,
      { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 },
      (error, key) => {
        if (error) reject(error);
        else resolve(key);
      },
    );
  });
}

export function requirePasswordPepper(pepper: string | undefined): string {
  if (typeof pepper !== "string" || pepper.length === 0) {
    throw new Error("PASSWORD_PEPPER must be a non-empty string");
  }
  return pepper;
}

async function derivePepperedPassword(
  password: string,
  pepper: string,
): Promise<Uint8Array<ArrayBuffer>> {
  const key = await crypto.subtle.importKey(
    "raw",
    passwordEncoder.encode(pepper),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    passwordEncoder.encode(password),
  );
  return new Uint8Array(signature);
}

async function derivePbkdf2Key(
  password: string,
  salt: Uint8Array<ArrayBuffer>,
  iterations: number,
  pepper?: string,
): Promise<Uint8Array<ArrayBuffer>> {
  const keyMaterial =
    pepper === undefined
      ? passwordEncoder.encode(password)
      : await derivePepperedPassword(password, pepper);
  const key = await crypto.subtle.importKey(
    "raw",
    keyMaterial,
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations },
    key,
    hashBytes * 8,
  );
  return new Uint8Array(bits);
}

export function needsPasswordVerifierUpgrade(
  verifier: string | undefined,
): boolean {
  if (scryptPattern.test(verifier ?? "")) return true;
  const legacy = legacyPbkdf2Pattern.exec(verifier ?? "");
  // Add the pepper at the current work factor without downgrading stronger verifiers.
  if (legacy) return Number(legacy[1]) <= passwordVerifierIterations;
  const peppered = pepperedPbkdf2Pattern.exec(verifier ?? "");
  return peppered !== null && Number(peppered[1]) < passwordVerifierIterations;
}

export async function createPasswordVerifier(
  password: string,
  pepper: string | undefined,
): Promise<string> {
  const configuredPepper = requirePasswordPepper(pepper);
  const salt = crypto.getRandomValues(new Uint8Array(saltBytes));
  const hash = await derivePbkdf2Key(
    password,
    salt,
    passwordVerifierIterations,
    configuredPepper,
  );
  return `pbkdf2-sha256-pepper-v1$${passwordVerifierIterations}$${encodeBase64Url(salt)}$${encodeBase64Url(hash)}`;
}

export async function verifyPassword(
  password: string,
  verifier: string | undefined,
  pepper?: string,
): Promise<boolean> {
  const peppered = pepperedPbkdf2Pattern.exec(verifier ?? "");
  if (peppered) {
    const configuredPepper = requirePasswordPepper(pepper);
    const iterations = Number(peppered[1]);
    const salt = decodeBase64Url(peppered[2], saltBytes);
    const expected = decodeBase64Url(peppered[3], hashBytes);
    if (iterations <= maxPasswordVerifierIterations && salt && expected) {
      const actual = await derivePbkdf2Key(
        password,
        salt,
        iterations,
        configuredPepper,
      );
      return timingSafeEqual(actual, expected);
    }
  }

  const pbkdf2 = legacyPbkdf2Pattern.exec(verifier ?? "");
  if (pbkdf2) {
    const iterations = Number(pbkdf2[1]);
    const salt = decodeBase64Url(pbkdf2[2], saltBytes);
    const expected = decodeBase64Url(pbkdf2[3], hashBytes);
    if (iterations <= maxPasswordVerifierIterations && salt && expected) {
      const actual = await derivePbkdf2Key(password, salt, iterations);
      return timingSafeEqual(actual, expected);
    }
  }

  const scryptParts = scryptPattern.exec(verifier ?? "");
  if (scryptParts) {
    const salt = Buffer.from(scryptParts[1], "base64url");
    const expected = Buffer.from(scryptParts[2], "base64url");
    const actual = await deriveScryptKey(password, salt);
    return timingSafeEqual(actual, expected);
  }

  // Run the same derivation for an unknown account or malformed verifier.
  await derivePbkdf2Key(
    password,
    new Uint8Array(saltBytes),
    passwordVerifierIterations,
  );
  return false;
}
