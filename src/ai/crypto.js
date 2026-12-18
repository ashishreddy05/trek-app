/* Encryption at rest for the user's AI provider key.
 *
 * AES-256-GCM with a key derived (scrypt) from the server-only AI_SECRET env.
 * A database dump alone reveals nothing: without AI_SECRET the ciphertext is
 * unopenable. The key exists in plaintext only in server memory, for the
 * duration of one provider call.
 */

import { randomBytes, scryptSync, createCipheriv, createDecipheriv } from 'node:crypto';
import { config } from '../config.js';

const ALGO = 'aes-256-gcm';
/* A fixed salt is acceptable here: the threat model is a leaked database
 * file, and a per-row salt would not stop anything that the AI_SECRET does
 * not already stop. */
const SALT = 'trek-ai-assistant-keys-v1';

let derived = null;
function key() {
  if (!config.ai.secret) {
    throw new AiError('The server has no AI_SECRET configured; AI keys cannot be stored. Ask your administrator to set AI_SECRET.', 'ai_secret_missing');
  }
  if (!derived) {
    derived = scryptSync(config.ai.secret, SALT, 32);
  }
  return derived;
}

export class AiError extends Error {
  constructor(message, code = 'ai_failed') {
    super(message);
    this.status = 502;
    this.code = code;
  }
}

export function secretConfigured() {
  return Boolean(config.ai.secret);
}

export function encryptKey(plaintext) {
  const iv = randomBytes(12);
  const cipher = createCipheriv(ALGO, key(), iv);
  const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), enc]).toString('base64');
}

export function decryptKey(stored) {
  const buf = Buffer.from(stored, 'base64');
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const decipher = createDecipheriv(ALGO, key(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString('utf8');
}
