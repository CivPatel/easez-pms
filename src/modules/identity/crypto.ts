/**
 * Zero-dependency password hashing, opaque token hashing, and RFC 6238 TOTP MFA.
 * Enforces FR-001, FR-002, FR-006, NFR-011, and NFR-014.
 */

import { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

const SCRYPT_KEYLEN = 64;
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1 } as const;

export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString('hex');
  const derived = scryptSync(password, salt, SCRYPT_KEYLEN, SCRYPT_PARAMS).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, hexDigest] = parts;
  if (!salt || !hexDigest) return false;
  const derived = scryptSync(password, salt, SCRYPT_KEYLEN, SCRYPT_PARAMS);
  const expected = Buffer.from(hexDigest, 'hex');
  if (derived.length !== expected.length) return false;
  return timingSafeEqual(derived, expected);
}

export function generateOpaqueToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/**
 * Generates an RFC 6238 6-digit TOTP code using a UTF-8 secret key (hex or base32-free demo/dev compatible).
 * In production, decode Base32 secret from envelope-encrypted storage.
 */
export function generateTotpCode(secretHex: string, nowMs = Date.now(), stepSeconds = 30): string {
  const counter = Math.floor(nowMs / 1000 / stepSeconds);
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const hmac = createHmac('sha1', Buffer.from(secretHex, 'hex')).update(buf).digest();
  const lastByte = hmac[hmac.length - 1] ?? 0;
  const offset = lastByte & 0x0f;
  const code =
    (((hmac[offset] ?? 0) & 0x7f) << 24) |
    (((hmac[offset + 1] ?? 0) & 0xff) << 16) |
    (((hmac[offset + 2] ?? 0) & 0xff) << 8) |
    ((hmac[offset + 3] ?? 0) & 0xff);
  return String(code % 1_000_000).padStart(6, '0');
}

export function verifyTotpCode(secretHex: string, suppliedCode: string, nowMs = Date.now()): boolean {
  if (!/^\d{6}$/.test(suppliedCode)) return false;
  const supplied = Buffer.from(suppliedCode, 'utf8');
  for (const drift of [-30_000, 0, 30_000]) {
    const candidate = Buffer.from(generateTotpCode(secretHex, nowMs + drift), 'utf8');
    if (timingSafeEqual(candidate, supplied)) return true;
  }
  return false;
}
