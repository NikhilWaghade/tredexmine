/**
 * Hermetic test-runner preload:
 * Prevents `import 'dotenv/config'` inside app/config modules from leaking the
 * developer's local `server/.env` or inherited production/staging shell variables
 * into isolated automated tests.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const cachedMongoBinDir = path.resolve(__dirname, '../node_modules/.cache/mongodb-memory-server');

export const TEST_DOTENV_DISABLED_PATH = path.resolve(__dirname, '.env.__test_disabled__');

export const HERMETIC_STRIPPED_ENV_KEYS = Object.freeze([
  'APP_ENV',
  'MONGODB_URI',
  'MONGO_URI',
  'DATABASE_URL',
  'FINANCIAL_OPERATIONS_ENABLED',
  'RAZORPAY_TEST_MODE_ALLOWED',
  'RAZORPAY_KEY_ID',
  'RAZORPAY_KEY_SECRET',
  'RAZORPAY_WEBHOOK_SECRET',
  'DAILY_EARNINGS_SCHEDULER_ENABLED',
  'WEBHOOK_RECONCILIATION_SCHEDULER_ENABLED',
  'JWT_SECRET',
  'JWT_REFRESH_SECRET',
  'ENCRYPTION_KEY',
  'CLIENT_URL',
  'STAGING_CLIENT_URL',
  'CORS_ORIGIN',
  'EMAIL_PROVIDER',
  'EMAIL_HOST',
  'EMAIL_PORT',
  'EMAIL_SECURE',
  'EMAIL_USER',
  'EMAIL_PASSWORD',
  'EMAIL_FROM',
  'RESEND_API_KEY',
  'EMAIL_MOCK',
  'PASSWORD_RESET_TOKEN_EXPIRY_MINUTES',
  'ALLOW_DEV_ADMIN',
  'DEV_ADMIN_EMAIL',
  'DEV_ADMIN_PASSWORD',
  'ENABLE_MANUAL_BANK_DEPOSIT',
  'ENABLE_MANUAL_WITHDRAWAL',
]);

/**
 * Strictly validate that a MongoDB connection URI targets only a local disposable
 * loopback host (`127.0.0.1` or `localhost`) over standard `mongodb://` protocol.
 * @param {string} uri
 * @returns {boolean}
 */
export const isDisposableLoopbackMongoUri = (uri) => {
  if (!uri || typeof uri !== 'string') return false;
  const trimmed = uri.trim();
  const lower = trimmed.toLowerCase();
  if (!lower.startsWith('mongodb://')) return false;
  if (lower.includes('mongodb.net') || lower.includes('atlas')) return false;

  try {
    const parsed = new URL(trimmed);
    const hostname = String(parsed.hostname || '').toLowerCase();
    return hostname === '127.0.0.1' || hostname === 'localhost';
  } catch {
    return false;
  }
};

/**
 * Strip inherited production/staging/secret env vars from a process env object and
 * lock `NODE_ENV=test` + non-existent `DOTENV_CONFIG_PATH`.
 * Isolated unit tests may still override `env` within individual test cases.
 *
 * @param {NodeJS.ProcessEnv} [env=process.env]
 * @returns {NodeJS.ProcessEnv}
 */
export const sanitizeTestProcessEnv = (env = process.env) => {
  env.NODE_ENV = 'test';
  env.DOTENV_CONFIG_PATH = TEST_DOTENV_DISABLED_PATH;
  env.DOTENV_CONFIG_QUIET = 'true';

  for (const key of HERMETIC_STRIPPED_ENV_KEYS) {
    delete env[key];
  }

  if (env.MONGODB_TEST_URI && !isDisposableLoopbackMongoUri(env.MONGODB_TEST_URI)) {
    delete env.MONGODB_TEST_URI;
  }

  // Reuse an already-cached local MongoDB 8.2.6 binary instead of triggering an 880+ MB download on v12
  if (!env.MONGOMS_VERSION && !env.MONGOMS_SYSTEM_BINARY && fs.existsSync(cachedMongoBinDir)) {
    try {
      const cached826 = fs
        .readdirSync(cachedMongoBinDir)
        .find((f) => /^mongod-.*8\.2\.6(\.exe)?$/.test(f));
      if (cached826) {
        env.MONGOMS_VERSION = '8.2.6';
        env.MONGOMS_SYSTEM_BINARY = path.join(cachedMongoBinDir, cached826);
      }
    } catch (_) {}
  }

  return env;
};

sanitizeTestProcessEnv(process.env);
