import crypto from 'node:crypto';
import { resolveDeploymentEnv } from '../config/validateEnv.js';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12; // Standard 96-bit IV for AES-GCM
const TAG_LENGTH = 16; // Standard 128-bit auth tag
const INSECURE_DEFAULT_KEY = 'minetrades_default_secure_vault_key_2026';

/**
 * Derive a 32-byte encryption key from environment secret.
 * In staging, strictly requires a dedicated, non-default ENCRYPTION_KEY (>= 32 chars, distinct from JWT secrets).
 * In production, preserves existing ENCRYPTION_KEY || JWT_SECRET derivation for backward decryption compatibility.
 */
const getEncryptionKey = () => {
  const { isStaging } = resolveDeploymentEnv(process.env);
  if (isStaging) {
    const encKey = String(process.env.ENCRYPTION_KEY || '').trim();
    const jwtSecret = String(process.env.JWT_SECRET || '').trim();
    const jwtRefreshSecret = String(process.env.JWT_REFRESH_SECRET || '').trim();
    const lower = encKey.toLowerCase();

    if (
      !encKey ||
      encKey.length < 32 ||
      encKey === INSECURE_DEFAULT_KEY ||
      lower.includes('placeholder') ||
      lower.includes('change_me') ||
      lower.includes('your_') ||
      lower.includes('dummy') ||
      (jwtSecret && encKey === jwtSecret) ||
      (jwtRefreshSecret && encKey === jwtRefreshSecret)
    ) {
      const err = new Error(
        '[SECURITY ERROR] Staging payout encryption requires a dedicated ENCRYPTION_KEY (minimum 32 chars, distinct from JWT secrets).'
      );
      err.code = 'ERR_STAGING_ENCRYPTION_KEY_INVALID';
      throw err;
    }

    return crypto.createHash('sha256').update(encKey).digest();
  }

  const secret =
    process.env.ENCRYPTION_KEY ||
    process.env.JWT_SECRET ||
    INSECURE_DEFAULT_KEY;
  return crypto.createHash('sha256').update(secret).digest();
};

/**
 * Encrypt sensitive payout information at rest using AES-256-GCM
 * @param {Object} data - Plain text object to encrypt (e.g. { upiId, accountNumber, ifscCode, bankName })
 * @returns {{ encryptedData: string, iv: string, tag: string }}
 */
export const encryptPayoutData = (data) => {
  if (!data || typeof data !== 'object') {
    return { encryptedData: '', iv: '', tag: '' };
  }

  const key = getEncryptionKey();
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);

  const jsonStr = JSON.stringify(data);
  let encrypted = cipher.update(jsonStr, 'utf8', 'hex');
  encrypted += cipher.final('hex');
  const tag = cipher.getAuthTag();

  return {
    encryptedData: encrypted,
    iv: iv.toString('hex'),
    tag: tag.toString('hex'),
  };
};

/**
 * Decrypt sensitive payout information at rest using AES-256-GCM
 * @param {{ encryptedData: string, iv: string, tag: string }} encryptedPayload
 * @returns {Object|null} Decrypted payout object
 */
export const decryptPayoutData = ({ encryptedData, iv, tag }) => {
  if (!encryptedData || !iv || !tag) {
    return null;
  }

  try {
    const key = getEncryptionKey();
    const decipher = crypto.createDecipheriv(
      ALGORITHM,
      key,
      Buffer.from(iv, 'hex')
    );
    decipher.setAuthTag(Buffer.from(tag, 'hex'));

    let decrypted = decipher.update(encryptedData, 'hex', 'utf8');
    decrypted += decipher.final('utf8');

    return JSON.parse(decrypted);
  } catch (err) {
    console.error('[CryptoService] Failed to decrypt payout details:', err.message);
    return null;
  }
};

/**
 * Report which key source would be used without exposing any secret bytes.
 * Preserves legacy ENCRYPTION_KEY || JWT_SECRET fallback compatibility in production.
 * @param {Object} [env=process.env]
 * @returns {'ENCRYPTION_KEY'|'JWT_SECRET'|'INSECURE_DEFAULT'}
 */
export const getEffectiveEncryptionKeySource = (env = process.env) => {
  if (env?.ENCRYPTION_KEY && String(env.ENCRYPTION_KEY).trim()) {
    return 'ENCRYPTION_KEY';
  }
  if (env?.JWT_SECRET && String(env.JWT_SECRET).trim()) {
    return 'JWT_SECRET';
  }
  return 'INSECURE_DEFAULT';
};

export default {
  encryptPayoutData,
  decryptPayoutData,
  getEffectiveEncryptionKeySource,
};
