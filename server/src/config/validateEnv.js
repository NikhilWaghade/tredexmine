/**
 * ============================================================================
 * PRODUCTION ENVIRONMENT VALIDATOR
 * ============================================================================
 *
 * Validates all required environment variables before the server accepts any
 * traffic.  Fails fast (throws) when any critical variable is absent or weak
 * so that misconfigured deployments never silently enter a degraded state.
 *
 * Invariants:
 * - Secret *values* are NEVER interpolated into error messages or logs.
 * - All checks are additive: every violation is collected before throwing.
 * - Only the PRODUCTION environment enforces strength requirements; development
 *   and test environments receive informational warnings only.
 * ============================================================================
 */

const PROD = 'production';
const STAGING = 'staging';
const STAGING_DATABASE_NAME = 'minetrades_staging';
const INSECURE_DEFAULT_ENCRYPTION_KEY = 'minetrades_default_secure_vault_key_2026';

export const VALID_NODE_ENVS = new Set(['development', 'test', 'production']);
export const VALID_APP_ENVS = new Set(['development', 'test', 'production', 'staging']);

const PRODUCTION_FRONTEND_ORIGINS = new Set([
  'https://minetrades.in',
  'https://www.minetrades.in',
]);

/** Known placeholder strings that must never appear in production or staging secrets. */
const GENERIC_PLACEHOLDER_PATTERNS = [
  'placeholder',
  'change_me',
  'your_',
  'dummy',
  'test_secret',
];

/**
 * Returns true when the value looks like a placeholder or unset sentinel.
 * Matches only on well-known placeholder conventions, not generic words.
 * @param {string} value
 * @param {{ disallowTestPrefix?: boolean }} [options]
 */
const isPlaceholder = (value, { disallowTestPrefix = false } = {}) => {
  const lower = String(value || '').trim().toLowerCase();
  if (!lower || lower === 'undefined' || lower === 'null') return true;
  if (GENERIC_PLACEHOLDER_PATTERNS.some((p) => lower.includes(p))) return true;
  if (disallowTestPrefix && lower.includes('rzp_test_')) return true;
  return false;
};

/**
 * Extract and strictly validate the target MongoDB database name from a connection URI
 * without logging credentials. Rejects malformed URIs, unencoded slashes in credentials,
 * whitespace, or extra path segments beyond `/<databaseName>`.
 * @param {string} uri
 * @returns {string} Valid database name, or '' if absent/malformed
 */
export const extractMongoDbName = (uri) => {
  if (!uri || typeof uri !== 'string') return '';
  const trimmed = uri.trim();
  if (!trimmed || /\s/.test(trimmed)) return '';

  const schemeMatch = trimmed.match(/^mongodb(?:\+srv)?:\/\/(.*)$/i);
  if (!schemeMatch) return '';

  const afterScheme = schemeMatch[1];
  const queryIdx = afterScheme.indexOf('?');
  const authorityAndPath = queryIdx === -1 ? afterScheme : afterScheme.slice(0, queryIdx);
  const slashIdx = authorityAndPath.indexOf('/');
  if (slashIdx === -1) return '';

  const authority = authorityAndPath.slice(0, slashIdx);
  const rawPath = authorityAndPath.slice(slashIdx);

  // Reject missing host, multiple '@' in authority (unencoded '@'), or unencoded '/' in userinfo
  if (
    !authority ||
    rawPath.includes('@') ||
    authority.indexOf('@') !== authority.lastIndexOf('@')
  ) {
    return '';
  }
  const hostPart = authority.includes('@') ? authority.slice(authority.lastIndexOf('@') + 1) : authority;
  if (!hostPart) return '';

  // Database path must strictly be `/<singleDbName>` (no extra `/segments` or trailing `/`)
  const dbMatch = rawPath.match(/^\/([A-Za-z0-9_.-]+)$/);
  return dbMatch ? dbMatch[1] : '';
};

/**
 * Resolve NODE_ENV and APP_ENV consistently without mutating process.env.
 * Backward compatible: when NODE_ENV=production and APP_ENV is absent, defaults to production.
 *
 * @param {Object} [env=process.env]
 * @returns {{ nodeEnv: string, appEnv: string, isNodeEnvValid: boolean, isAppEnvValid: boolean, isProduction: boolean, isStaging: boolean, razorpayTestModeAllowed: boolean }}
 */
export const resolveDeploymentEnv = (env = process.env) => {
  const rawNodeEnv =
    env?.NODE_ENV !== undefined && env?.NODE_ENV !== null ? String(env.NODE_ENV).trim() : '';
  const rawAppEnv =
    env?.APP_ENV !== undefined && env?.APP_ENV !== null ? String(env.APP_ENV).trim() : '';

  const nodeEnv = rawNodeEnv ? rawNodeEnv.toLowerCase() : 'development';
  const isNodeEnvValid = VALID_NODE_ENVS.has(nodeEnv);

  const appEnv = rawAppEnv ? rawAppEnv.toLowerCase() : nodeEnv;
  const isAppEnvValid = VALID_APP_ENVS.has(appEnv);

  const razorpayTestModeAllowed =
    String(env?.RAZORPAY_TEST_MODE_ALLOWED ?? '').trim() === 'true';

  return {
    nodeEnv,
    appEnv,
    isNodeEnvValid,
    isAppEnvValid,
    isProduction: isNodeEnvValid && isAppEnvValid && nodeEnv === PROD && appEnv === PROD,
    isStaging: isNodeEnvValid && isAppEnvValid && nodeEnv === PROD && appEnv === STAGING,
    razorpayTestModeAllowed,
  };
};

/**
 * Fail-closed server-enforced financial activation switch.
 * - In NODE_ENV=production (both APP_ENV=production and APP_ENV=staging):
 *   disabled unless FINANCIAL_OPERATIONS_ENABLED==='true'.
 * - In development/test: enabled unless explicitly set to 'false' so offline test suites run normally.
 *
 * @param {Object} [env=process.env]
 * @returns {boolean}
 */
export const isFinancialOperationsEnabled = (env = process.env) => {
  const { nodeEnv } = resolveDeploymentEnv(env);
  const rawFlag =
    env?.FINANCIAL_OPERATIONS_ENABLED !== undefined && env?.FINANCIAL_OPERATIONS_ENABLED !== null
      ? String(env.FINANCIAL_OPERATIONS_ENABLED).trim().toLowerCase()
      : '';

  if (rawFlag && rawFlag !== 'true' && rawFlag !== 'false') {
    return false;
  }

  if (nodeEnv === PROD) {
    return rawFlag === 'true';
  }

  return rawFlag !== 'false';
};

/**
 * Shared scheduler activation rule:
 * - Rejects non-boolean values fail-closed (returns false).
 * - In production/dev/test: enabled by default unless explicitly set to 'false' (backward compatible).
 * - In staging (APP_ENV=staging): disabled by default unless explicitly set to 'true'.
 *
 * @param {string} envVarName
 * @param {Object} [env=process.env]
 * @returns {boolean}
 */
export const isSchedulerEnabled = (envVarName, env = process.env) => {
  const { appEnv } = resolveDeploymentEnv(env);
  const rawFlag =
    env?.[envVarName] !== undefined && env?.[envVarName] !== null
      ? String(env[envVarName]).trim().toLowerCase()
      : '';

  if (rawFlag && rawFlag !== 'true' && rawFlag !== 'false') {
    return false;
  }

  if (appEnv === STAGING) {
    return rawFlag === 'true';
  }
  return rawFlag !== 'false';
};

/**
 * Validate all required environment variables for production and staging deployments.
 *
 * @param {Object} [env=process.env]
 * @throws {Error} Aggregate error listing all violations; code = 'ERR_ENV_INVALID'
 */
export const validateProductionEnv = (env = process.env) => {
  const {
    nodeEnv,
    appEnv,
    isNodeEnvValid,
    isAppEnvValid,
    isStaging,
    razorpayTestModeAllowed,
  } = resolveDeploymentEnv(env);

  const errors = [];

  if (!isNodeEnvValid) {
    errors.push(
      `[ERR_INVALID_NODE_ENV] Invalid NODE_ENV: "${env.NODE_ENV}". Allowed values are development, test, production.`
    );
  }

  if (!isAppEnvValid) {
    errors.push(
      `[ERR_INVALID_APP_ENV] Invalid APP_ENV: "${env.APP_ENV}". Allowed values are production, staging, development, test.`
    );
  }

  if (isNodeEnvValid && isAppEnvValid) {
    if (appEnv === STAGING && nodeEnv !== PROD) {
      errors.push(
        '[ERR_ENV_CONTRADICTION] APP_ENV=staging requires NODE_ENV=production so all production security controls remain enforced.'
      );
    } else if (appEnv === PROD && nodeEnv !== PROD) {
      errors.push(
        '[ERR_ENV_CONTRADICTION] APP_ENV=production requires NODE_ENV=production.'
      );
    } else if (nodeEnv === PROD && appEnv !== PROD && appEnv !== STAGING) {
      errors.push(
        `[ERR_ENV_CONTRADICTION] NODE_ENV=production cannot be combined with APP_ENV=${appEnv}.`
      );
    }
  }

  // Reject live Razorpay credentials in development immediately so dev runtimes cannot hit live accounts.
  if (nodeEnv === 'development' || appEnv === 'development') {
    const devKeyId = String(env?.RAZORPAY_KEY_ID || '').trim();
    const devKeySecret = String(env?.RAZORPAY_KEY_SECRET || '').trim();
    if (devKeyId.startsWith('rzp_live_') || devKeySecret.startsWith('rzp_live_')) {
      errors.push(
        '[ERR_LIVE_KEY_IN_DEVELOPMENT] Live Razorpay credentials (rzp_live_...) are forbidden in development. Use Razorpay Test Mode (rzp_test_...) keys.'
      );
    }
  }

  // Only skip production/staging checks in valid, non-contradictory development or test environments.
  if (nodeEnv !== PROD && appEnv !== STAGING && appEnv !== PROD) {
    if (errors.length > 0) {
      const message = [
        `[SECURITY ERROR] ${errors.length} environment configuration violation(s) detected. Server startup aborted.`,
        ...errors.map((e, i) => `  ${i + 1}. ${e}`),
      ].join('\n');
      const error = new Error(message);
      error.code = 'ERR_ENV_INVALID';
      throw error;
    }
    return;
  }

  const rawTestAllowedStr =
    env?.RAZORPAY_TEST_MODE_ALLOWED !== undefined && env?.RAZORPAY_TEST_MODE_ALLOWED !== null
      ? String(env.RAZORPAY_TEST_MODE_ALLOWED).trim()
      : '';
  const lowerTestAllowed = rawTestAllowedStr.toLowerCase();

  if (rawTestAllowedStr && !['true', 'false'].includes(lowerTestAllowed)) {
    errors.push(
      '[ERR_RAZORPAY_TEST_MODE_FLAG_INVALID] RAZORPAY_TEST_MODE_ALLOWED must be "true" or "false" when set.'
    );
  }

  if (appEnv === PROD && lowerTestAllowed === 'true') {
    errors.push(
      '[ERR_RAZORPAY_TEST_MODE_FORBIDDEN] RAZORPAY_TEST_MODE_ALLOWED=true is forbidden when APP_ENV=production.'
    );
  }

  if (isStaging && !razorpayTestModeAllowed) {
    errors.push(
      '[ERR_RAZORPAY_TEST_MODE_NOT_AUTHORIZED] APP_ENV=staging requires RAZORPAY_TEST_MODE_ALLOWED=true to authorize Razorpay Test Mode.'
    );
  }

  for (const schedVar of [
    'DAILY_EARNINGS_SCHEDULER_ENABLED',
    'WEBHOOK_RECONCILIATION_SCHEDULER_ENABLED',
  ]) {
    const rawSched =
      env?.[schedVar] !== undefined && env?.[schedVar] !== null
        ? String(env[schedVar]).trim().toLowerCase()
        : '';
    if (rawSched && !['true', 'false'].includes(rawSched)) {
      errors.push(
        `[ERR_SCHEDULER_FLAG_INVALID] ${schedVar} must be "true" or "false" when set.`
      );
    }
  }

  const rawFinOps =
    env?.FINANCIAL_OPERATIONS_ENABLED !== undefined && env?.FINANCIAL_OPERATIONS_ENABLED !== null
      ? String(env.FINANCIAL_OPERATIONS_ENABLED).trim().toLowerCase()
      : '';
  if (rawFinOps && !['true', 'false'].includes(rawFinOps)) {
    errors.push(
      '[ERR_FINANCIAL_OPERATIONS_FLAG_INVALID] FINANCIAL_OPERATIONS_ENABLED must be "true" or "false" when set.'
    );
  }

  // ── MongoDB ────────────────────────────────────────────────────────────────
  const mongoUri = env.MONGODB_URI;
  if (!mongoUri || !String(mongoUri).trim()) {
    errors.push(`[ERR_MONGODB_URI_MISSING] MONGODB_URI is required in ${appEnv}.`);
  } else {
    const dbName = extractMongoDbName(String(mongoUri));
    if (!dbName) {
      errors.push(
        '[ERR_MONGODB_URI_INVALID] MONGODB_URI must specify a valid host and single database path segment.'
      );
    } else if (isStaging && dbName !== STAGING_DATABASE_NAME) {
      errors.push(
        `[ERR_STAGING_DB_NOT_ISOLATED] MONGODB_URI must target the dedicated "${STAGING_DATABASE_NAME}" database when APP_ENV=staging.`
      );
    } else if (appEnv === PROD && dbName === STAGING_DATABASE_NAME) {
      errors.push(
        `[ERR_STAGING_DB_IN_PRODUCTION] Production deployment must not use the "${STAGING_DATABASE_NAME}" database in MONGODB_URI.`
      );
    }
  }

  // ── Razorpay ───────────────────────────────────────────────────────────────
  const rzpKeyId = env.RAZORPAY_KEY_ID;
  const rzpKeySecret = env.RAZORPAY_KEY_SECRET;
  const rzpWebhookSecret = env.RAZORPAY_WEBHOOK_SECRET;

  if (!rzpKeyId || !String(rzpKeyId).trim()) {
    errors.push(`[ERR_RAZORPAY_CONFIG_MISSING] RAZORPAY_KEY_ID is required in ${appEnv}.`);
  } else {
    const trimmedKeyId = String(rzpKeyId).trim();
    if (isPlaceholder(trimmedKeyId, { disallowTestPrefix: appEnv === PROD })) {
      errors.push(
        `[ERR_RAZORPAY_CONFIG_PLACEHOLDER] RAZORPAY_KEY_ID must not use test or placeholder credentials in ${appEnv}.`
      );
    } else if (appEnv === PROD) {
      if (!trimmedKeyId.startsWith('rzp_live_') || trimmedKeyId.length <= 'rzp_live_'.length) {
        errors.push(
          '[ERR_RAZORPAY_KEY_PREFIX_INVALID] RAZORPAY_KEY_ID must use a valid rzp_live_ prefix in production.'
        );
      }
    } else if (isStaging) {
      if (trimmedKeyId.startsWith('rzp_live_')) {
        errors.push(
          '[ERR_LIVE_KEY_IN_STAGING] Live RAZORPAY_KEY_ID (rzp_live_...) is forbidden when APP_ENV=staging.'
        );
      } else if (!trimmedKeyId.startsWith('rzp_test_') || trimmedKeyId.length <= 'rzp_test_'.length) {
        errors.push(
          '[ERR_RAZORPAY_KEY_PREFIX_INVALID] RAZORPAY_KEY_ID must use a valid rzp_test_ prefix when APP_ENV=staging.'
        );
      }
    }
  }

  if (!rzpKeySecret || !String(rzpKeySecret).trim()) {
    errors.push(`[ERR_RAZORPAY_CONFIG_MISSING] RAZORPAY_KEY_SECRET is required in ${appEnv}.`);
  } else {
    const trimmedSecret = String(rzpKeySecret).trim();
    if (isPlaceholder(trimmedSecret, { disallowTestPrefix: appEnv === PROD })) {
      errors.push(
        `[ERR_RAZORPAY_CONFIG_PLACEHOLDER] RAZORPAY_KEY_SECRET must not use a placeholder value in ${appEnv}.`
      );
    } else if (isStaging && trimmedSecret.startsWith('rzp_live_')) {
      errors.push(
        '[ERR_LIVE_KEY_IN_STAGING] Live Razorpay secret prefix is forbidden when APP_ENV=staging.'
      );
    }
  }

  if (!rzpWebhookSecret || !String(rzpWebhookSecret).trim()) {
    errors.push(
      `[ERR_WEBHOOK_SECRET_MISSING] RAZORPAY_WEBHOOK_SECRET is required in ${appEnv}.`
    );
  } else {
    const trimmedWebhook = String(rzpWebhookSecret).trim();
    if (trimmedWebhook.length < 32) {
      errors.push(
        `[ERR_WEBHOOK_SECRET_WEAK] RAZORPAY_WEBHOOK_SECRET must be at least 32 characters in ${appEnv} (current: ${trimmedWebhook.length} chars).`
      );
    }
    if (isPlaceholder(trimmedWebhook, { disallowTestPrefix: false })) {
      errors.push(
        `[ERR_WEBHOOK_SECRET_PLACEHOLDER] RAZORPAY_WEBHOOK_SECRET must not use a placeholder value in ${appEnv}.`
      );
    }
  }

  // ── Staging Encryption Key Isolation ───────────────────────────────────────
  if (isStaging) {
    const rawEncKey = env.ENCRYPTION_KEY;
    if (!rawEncKey || !String(rawEncKey).trim()) {
      errors.push(
        '[ERR_ENCRYPTION_KEY_MISSING] Dedicated ENCRYPTION_KEY (minimum 32 characters) is required when APP_ENV=staging.'
      );
    } else {
      const trimmedEnc = String(rawEncKey).trim();
      if (trimmedEnc.length < 32) {
        errors.push(
          `[ERR_ENCRYPTION_KEY_WEAK] Staging ENCRYPTION_KEY must be at least 32 characters (current: ${trimmedEnc.length} chars).`
        );
      }
      if (
        isPlaceholder(trimmedEnc, { disallowTestPrefix: false }) ||
        trimmedEnc === INSECURE_DEFAULT_ENCRYPTION_KEY
      ) {
        errors.push(
          '[ERR_ENCRYPTION_KEY_PLACEHOLDER] Staging ENCRYPTION_KEY cannot use a placeholder or default fallback value.'
        );
      }
      const trimmedJwt = String(env.JWT_SECRET || '').trim();
      const trimmedRefresh = String(env.JWT_REFRESH_SECRET || '').trim();
      if ((trimmedJwt && trimmedEnc === trimmedJwt) || (trimmedRefresh && trimmedEnc === trimmedRefresh)) {
        errors.push(
          '[ERR_ENCRYPTION_KEY_REUSED] Staging ENCRYPTION_KEY must be distinct from JWT_SECRET and JWT_REFRESH_SECRET.'
        );
      }
    }
  }

  // ── CLIENT_URL & Staging Origin Isolation ──────────────────────────────────
  const clientUrl = env.CLIENT_URL;
  if (!clientUrl || !String(clientUrl).trim()) {
    errors.push(
      `[ERR_CLIENT_URL_MISSING] CLIENT_URL is required in ${appEnv} (used for CORS and CSRF allow-lists).`
    );
  } else {
    try {
      const parsedClient = new URL(String(clientUrl).trim());
      if (!['http:', 'https:'].includes(parsedClient.protocol)) {
        errors.push('[ERR_CLIENT_URL_INVALID] CLIENT_URL must use http or https protocol.');
      } else if (isStaging && PRODUCTION_FRONTEND_ORIGINS.has(parsedClient.origin.toLowerCase())) {
        errors.push(
          '[ERR_PRODUCTION_ORIGIN_IN_STAGING] Staging CLIENT_URL must not reference production frontend origin minetrades.in.'
        );
      }
    } catch {
      errors.push('[ERR_CLIENT_URL_INVALID] CLIENT_URL must be a valid URL.');
    }
  }

  if (env.STAGING_CLIENT_URL && String(env.STAGING_CLIENT_URL).trim()) {
    try {
      const parsedStagingUrl = new URL(String(env.STAGING_CLIENT_URL).trim());
      if (!['http:', 'https:'].includes(parsedStagingUrl.protocol)) {
        errors.push('[ERR_STAGING_CLIENT_URL_INVALID] STAGING_CLIENT_URL must use http or https protocol.');
      } else if (isStaging && PRODUCTION_FRONTEND_ORIGINS.has(parsedStagingUrl.origin.toLowerCase())) {
        errors.push(
          '[ERR_PRODUCTION_ORIGIN_IN_STAGING] STAGING_CLIENT_URL must not reference production frontend origin minetrades.in.'
        );
      }
    } catch {
      errors.push('[ERR_STAGING_CLIENT_URL_INVALID] STAGING_CLIENT_URL must be a valid URL.');
    }
  }

  // ── Aggregate and throw ───────────────────────────────────────────────────
  if (errors.length > 0) {
    const message = [
      `[SECURITY ERROR] ${errors.length} environment configuration violation(s) detected. Server startup aborted.`,
      ...errors.map((e, i) => `  ${i + 1}. ${e}`),
    ].join('\n');
    const error = new Error(message);
    error.code = 'ERR_ENV_INVALID';
    throw error;
  }
};

export default {
  VALID_NODE_ENVS,
  VALID_APP_ENVS,
  extractMongoDbName,
  resolveDeploymentEnv,
  isFinancialOperationsEnabled,
  isSchedulerEnabled,
  validateProductionEnv,
};
