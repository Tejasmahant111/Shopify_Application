// Encrypts store credentials at rest with AES-256-GCM (authenticated encryption:
// tampering with the ciphertext makes decryption fail). Format: v1:<iv>:<tag>:<data>.
// Production: use a KMS / secrets manager and store only a reference here.

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { config } from '../config.js';

const key = Buffer.from(config.masterKey, 'base64');
if (key.length !== 32) throw new Error('MASTER_KEY must be 32 bytes, base64-encoded');

export function encrypt(plaintext) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64'), cipher.getAuthTag().toString('base64'), data.toString('base64')].join(':');
}

export function decrypt(blob) {
  const [version, iv, tag, data] = String(blob).split(':');
  if (version !== 'v1') throw new Error('Unknown ciphertext version');
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf8');
}
