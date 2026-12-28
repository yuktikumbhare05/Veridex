import crypto from 'node:crypto';
import { env } from '../config/env.js';
import { redactSensitiveText } from '../middleware/requestLogger.js';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;
const HEX_PATTERN = /^[0-9a-fA-F]+$/;

/**
 * Derive a deterministic 32-byte AES-256 key via SHA-256.
 * Prefers dedicated AI_KEY_ENCRYPTION_SECRET; falls back to INTERNAL_SERVICE_TOKEN
 * so existing deployments continue working without crashing.
 */
export function deriveEncryptionKey(secret) {
  const rawSecret =
    secret !== undefined && secret !== null && String(secret).length > 0
      ? String(secret)
      : env.AI_KEY_ENCRYPTION_SECRET || env.INTERNAL_SERVICE_TOKEN;
  return crypto.createHash('sha256').update(rawSecret, 'utf8').digest();
}

/**
 * Encrypt a plaintext secret using AES-256-GCM.
 * Returns "iv:tag:ciphertext" encoded as lowercase hex, or null for empty values.
 */
export function encryptSecret(plaintext, secret) {
  if (plaintext === null || plaintext === undefined) return null;
  const trimmed = String(plaintext).trim();
  if (!trimmed) return null;

  const key = deriveEncryptionKey(secret);
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  const encrypted = Buffer.concat([cipher.update(trimmed, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return `${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}

/**
 * Decrypt an "iv:tag:ciphertext" AES-256-GCM payload.
 * Never includes ciphertext or plaintext in thrown errors.
 */
export function decryptSecret(payload, secret) {
  if (payload === null || payload === undefined || payload === '') return null;
  if (typeof payload !== 'string') {
    throw new Error('Failed to decrypt stored secret.');
  }

  const parts = payload.split(':');
  if (parts.length !== 3) {
    throw new Error('Failed to decrypt stored secret.');
  }

  const [ivHex, tagHex, ciphertextHex] = parts;
  if (
    !ivHex ||
    !tagHex ||
    !ciphertextHex ||
    !HEX_PATTERN.test(ivHex) ||
    !HEX_PATTERN.test(tagHex) ||
    !HEX_PATTERN.test(ciphertextHex) ||
    ivHex.length % 2 !== 0 ||
    tagHex.length % 2 !== 0 ||
    ciphertextHex.length % 2 !== 0
  ) {
    throw new Error('Failed to decrypt stored secret.');
  }

  const iv = Buffer.from(ivHex, 'hex');
  const authTag = Buffer.from(tagHex, 'hex');
  const ciphertext = Buffer.from(ciphertextHex, 'hex');

  if (iv.length !== IV_LENGTH || authTag.length !== AUTH_TAG_LENGTH) {
    throw new Error('Failed to decrypt stored secret.');
  }

  try {
    const key = deriveEncryptionKey(secret);
    const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return decrypted.toString('utf8');
  } catch {
    throw new Error('Failed to decrypt stored secret.');
  }
}

/**
 * Produce a short masked hint suitable for UI badges (e.g., "AIza••••3f9a").
 */
export function maskSecret(plaintext) {
  if (plaintext === null || plaintext === undefined) return null;
  const trimmed = String(plaintext).trim();
  if (!trimmed) return null;
  if (trimmed.length <= 6) {
    return '••••';
  }
  if (trimmed.length <= 8) {
    return `${trimmed.slice(0, 2)}••••${trimmed.slice(-2)}`;
  }
  return `${trimmed.slice(0, 4)}••••${trimmed.slice(-4)}`;
}

/**
 * Strip any known raw secrets plus standard credential patterns from text.
 */
export function sanitizeSecretText(text, secrets = []) {
  let output = redactSensitiveText(typeof text === 'string' ? text : String(text ?? ''));
  for (const secret of secrets) {
    if (typeof secret === 'string') {
      const trimmed = secret.trim();
      if (trimmed.length >= 4) {
        output = output.split(trimmed).join('[REDACTED]');
        const encoded = encodeURIComponent(trimmed);
        if (encoded !== trimmed) {
          output = output.split(encoded).join('[REDACTED]');
        }
      }
    }
  }
  return output;
}
