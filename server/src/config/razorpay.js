import crypto from 'node:crypto';
import Razorpay from 'razorpay';
import { resolveDeploymentEnv } from './validateEnv.js';

/**
 * Razorpay Payment Gateway Configuration and Cryptographic Verification Utilities
 */

let razorpayClient = null;
let customRazorpayClient = null;
let cachedCredentialFingerprint = null;

/**
 * Determine if valid, non-placeholder Razorpay credentials are present
 * @returns {boolean}
 */
export const isRazorpayConfigured = () => {
  const keyId = process.env.RAZORPAY_KEY_ID;
  const keySecret = process.env.RAZORPAY_KEY_SECRET;

  if (!keyId || !keySecret) return false;
  const trimmedId = String(keyId).trim();
  const trimmedSecret = String(keySecret).trim();

  if (!trimmedId || !trimmedSecret) return false;

  const lowerId = trimmedId.toLowerCase();
  const lowerSecret = trimmedSecret.toLowerCase();

  if (
    lowerId === 'undefined' ||
    lowerSecret === 'undefined' ||
    lowerId === 'null' ||
    lowerSecret === 'null' ||
    lowerId.includes('placeholder') ||
    lowerSecret.includes('placeholder') ||
    lowerId.includes('your_') ||
    lowerSecret.includes('your_') ||
    lowerId.includes('dummy') ||
    lowerSecret.includes('dummy') ||
    lowerId.includes('change_me') ||
    lowerSecret.includes('change_me') ||
    lowerId === 'rzp_test_placeholder' ||
    lowerSecret === 'rzp_test_secret_placeholder'
  ) {
    return false;
  }

  return true;
};

/**
 * Classify the active Razorpay Key ID mode without exposing key material.
 * @param {Object} [env=process.env]
 * @returns {'test'|'live'|'unknown'|'unconfigured'}
 */
export const getRazorpayKeyMode = (env = process.env) => {
  const rawId = env?.RAZORPAY_KEY_ID;
  if (!rawId || typeof rawId !== 'string') return 'unconfigured';
  const trimmedId = rawId.trim();
  if (!trimmedId) return 'unconfigured';

  const lowerId = trimmedId.toLowerCase();
  if (
    lowerId === 'undefined' ||
    lowerId === 'null' ||
    lowerId.includes('placeholder') ||
    lowerId.includes('your_') ||
    lowerId.includes('dummy') ||
    lowerId.includes('change_me')
  ) {
    return 'unknown';
  }

  if (trimmedId.startsWith('rzp_test_') && trimmedId.length > 'rzp_test_'.length) {
    return 'test';
  }
  if (trimmedId.startsWith('rzp_live_') && trimmedId.length > 'rzp_live_'.length) {
    return 'live';
  }
  return 'unknown';
};

/**
 * Returns true when configured Razorpay Key ID is a genuine test-mode key (rzp_test_*).
 * @param {Object} [env=process.env]
 * @returns {boolean}
 */
export const isRazorpayTestMode = (env = process.env) => getRazorpayKeyMode(env) === 'test';

/**
 * Verify active deployment environment and Razorpay Key ID mode compatibility
 * before returning or instantiating any Razorpay client (cached or mocked).
 * @param {Object} [env=process.env]
 * @returns {{ eligible: boolean, reason: string|null, keyMode: string }}
 */
const validateRuntimeClientEligibility = (env = process.env) => {
  const { isProduction, isStaging, razorpayTestModeAllowed } = resolveDeploymentEnv(env);
  const keyMode = getRazorpayKeyMode(env);

  if (!isProduction && keyMode === 'live') {
    return { eligible: false, reason: 'LIVE_KEY_IN_NON_PRODUCTION', keyMode };
  }
  if (isProduction && keyMode === 'test') {
    return { eligible: false, reason: 'TEST_KEY_IN_PRODUCTION', keyMode };
  }
  if (isStaging && (!razorpayTestModeAllowed || keyMode !== 'test')) {
    return { eligible: false, reason: 'STAGING_TEST_MODE_MISMATCH', keyMode };
  }

  return { eligible: true, reason: null, keyMode };
};

/**
 * Retrieve or initialize the singleton Razorpay API client.
 * Always enforces environment, key-mode, and credential compatibility BEFORE
 * returning any cached client, and invalidates stale clients when credentials change.
 * @returns {Razorpay|null}
 */
export const getRazorpayInstance = () => {
  const eligibility = validateRuntimeClientEligibility(process.env);
  if (!eligibility.eligible) {
    razorpayClient = null;
    cachedCredentialFingerprint = null;
    return null;
  }

  if (customRazorpayClient) {
    return customRazorpayClient;
  }

  if (!isRazorpayConfigured()) {
    razorpayClient = null;
    cachedCredentialFingerprint = null;
    return null;
  }

  const trimmedId = String(process.env.RAZORPAY_KEY_ID).trim();
  const trimmedSecret = String(process.env.RAZORPAY_KEY_SECRET).trim();
  const fingerprint = crypto
    .createHash('sha256')
    .update(`${trimmedId}\0${trimmedSecret}`)
    .digest('hex');

  if (razorpayClient && cachedCredentialFingerprint !== fingerprint) {
    razorpayClient = null;
    cachedCredentialFingerprint = null;
  }

  if (!razorpayClient) {
    razorpayClient = new Razorpay({
      key_id: trimmedId,
      key_secret: trimmedSecret,
    });
    cachedCredentialFingerprint = fingerprint;
  }

  return razorpayClient;
};

/**
 * Set a custom Razorpay client instance (primarily used for unit/integration testing mocks)
 * @param {Object|null} client
 */
export const setRazorpayInstance = (client) => {
  customRazorpayClient = client || null;
  razorpayClient = null;
  cachedCredentialFingerprint = null;
};

/**
 * Cryptographically verify payment signature returned by the client-side Razorpay checkout
 * Uses timing-safe string comparison to mitigate side-channel timing attacks.
 *
 * @param {Object} params
 * @param {string} params.orderId - Razorpay order ID
 * @param {string} params.paymentId - Razorpay payment ID
 * @param {string} params.signature - Signature sent from checkout callback
 * @returns {boolean}
 */
export const verifyPaymentSignature = ({ orderId, paymentId, signature }) => {
  if (!orderId || !paymentId || !signature) {
    return false;
  }

  const keySecret = process.env.RAZORPAY_KEY_SECRET;
  if (!keySecret) {
    return false;
  }

  try {
    const payload = `${orderId}|${paymentId}`;
    const expectedSignature = crypto
      .createHmac('sha256', keySecret)
      .update(payload)
      .digest('hex');

    const expectedBuffer = Buffer.from(expectedSignature, 'utf8');
    const actualBuffer = Buffer.from(signature, 'utf8');

    if (expectedBuffer.length !== actualBuffer.length) {
      return false;
    }

    return crypto.timingSafeEqual(expectedBuffer, actualBuffer);
  } catch (error) {
    return false;
  }
};

/**
 * Cryptographically verify Razorpay asynchronous webhook signature against the raw request body
 *
 * @param {Object} params
 * @param {Buffer|string} params.rawBody - Raw request body buffer received directly from the gateway
 * @param {string} params.signature - Value of the 'x-razorpay-signature' request header
 * @returns {boolean}
 */
export const verifyWebhookSignature = ({ rawBody, signature }) => {
  if (
    !rawBody ||
    (!Buffer.isBuffer(rawBody) && typeof rawBody !== 'string') ||
    rawBody.length === 0 ||
    !signature ||
    typeof signature !== 'string'
  ) {
    return false;
  }

  const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
  if (!webhookSecret) {
    return false;
  }

  try {
    const expectedSignature = crypto
      .createHmac('sha256', webhookSecret)
      .update(rawBody)
      .digest('hex');

    const expectedBuffer = Buffer.from(expectedSignature, 'utf8');
    const actualBuffer = Buffer.from(signature, 'utf8');

    if (expectedBuffer.length !== actualBuffer.length) {
      return false;
    }

    return crypto.timingSafeEqual(expectedBuffer, actualBuffer);
  } catch (error) {
    return false;
  }
};

export const GATEWAY_LOOKUP_TIMEOUT_MS = 8 * 1000;

export const runGatewayWithTimeout = async (promise, timeoutMs = GATEWAY_LOOKUP_TIMEOUT_MS, label = 'Razorpay gateway request') => {
  let timerId = null;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timerId = setTimeout(() => {
          const err = new Error(`${label} timed out after ${timeoutMs}ms`);
          err.code = 'ERR_GATEWAY_TIMEOUT';
          err.isTimeout = true;
          err.statusCode = 504;
          reject(err);
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timerId !== null) {
      clearTimeout(timerId);
    }
  }
};

const createGatewayError = (message, statusCode, code, details = {}) => {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  Object.assign(err, details);
  return err;
};

/**
 * Independently verify with Razorpay API that a specific paymentId is genuinely
 * captured, unrefunded, and matches the expected orderId, amount, currency, user, and environment.
 * Fails closed on gateway errors, timeouts, authorized-only/unpaid payments, refunds, or mismatches.
 */
export const verifyRazorpayCapturedPaymentEvidence = async ({
  razorpay = getRazorpayInstance(),
  orderId,
  paymentId,
  expectedAmountPaise,
  expectedCurrency = 'INR',
  expectedUserId = null,
  requireLiveMode = false,
} = {}) => {
  const normalizedPaymentId = typeof paymentId === 'string' ? paymentId.trim() : '';
  const normalizedOrderId = typeof orderId === 'string' ? orderId.trim() : '';
  const normalizedCurrency = String(expectedCurrency || 'INR').trim().toUpperCase();

  if (!normalizedPaymentId) {
    throw createGatewayError(
      'Gateway payment ID is required to verify Razorpay payment capture',
      400,
      'ERR_PAYMENT_ID_REQUIRED'
    );
  }
  if (!normalizedOrderId) {
    throw createGatewayError(
      'Gateway order ID is required to verify Razorpay payment capture',
      400,
      'ERR_ORDER_ID_REQUIRED'
    );
  }
  if (!razorpay || typeof razorpay?.payments?.fetch !== 'function') {
    throw createGatewayError(
      'Payment gateway verification service is unavailable; cannot confirm capture',
      503,
      'ERR_GATEWAY_VERIFICATION_UNAVAILABLE',
      { isGatewayError: true }
    );
  }

  let rzpPayment;
  try {
    rzpPayment = await runGatewayWithTimeout(
      razorpay.payments.fetch(normalizedPaymentId),
      GATEWAY_LOOKUP_TIMEOUT_MS,
      'Razorpay payment lookup'
    );
  } catch (err) {
    if (err.isTimeout || err.code === 'ERR_GATEWAY_TIMEOUT') {
      throw createGatewayError(
        `Payment capture verification timed out at gateway: ${err.message}`,
        504,
        'ERR_GATEWAY_TIMEOUT',
        { isTimeout: true, isGatewayError: true }
      );
    }
    const status = typeof err?.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 500 ? 400 : 503;
    throw createGatewayError(
      `Failed to verify payment with gateway: ${err?.message || 'Unknown gateway error'}`,
      status,
      status === 400 ? 'ERR_GATEWAY_PAYMENT_INVALID' : 'ERR_GATEWAY_VERIFICATION_FAILED',
      { isGatewayError: status >= 500 }
    );
  }

  if (!rzpPayment || typeof rzpPayment !== 'object') {
    throw createGatewayError(
      'Payment gateway returned an empty or malformed payment record',
      502,
      'ERR_GATEWAY_MALFORMED_RESPONSE',
      { isGatewayError: true }
    );
  }

  if (rzpPayment.id && String(rzpPayment.id).trim() !== normalizedPaymentId) {
    throw createGatewayError(
      'Gateway payment ID mismatch in verification response',
      400,
      'ERR_PAYMENT_ID_MISMATCH'
    );
  }

  if (String(rzpPayment.order_id || '').trim() !== normalizedOrderId) {
    throw createGatewayError(
      `Gateway payment ${normalizedPaymentId} does not belong to order ${normalizedOrderId}`,
      400,
      'ERR_PAYMENT_ORDER_MISMATCH'
    );
  }

  const gatewayStatus = String(rzpPayment.status || '').trim().toLowerCase();
  if (gatewayStatus === 'refunded' || Number(rzpPayment.amount_refunded || 0) > 0) {
    throw createGatewayError(
      `Gateway payment ${normalizedPaymentId} has been refunded or partially refunded and cannot be credited`,
      409,
      'ERR_PAYMENT_REFUNDED'
    );
  }

  if (gatewayStatus !== 'captured' || rzpPayment.captured === false) {
    throw createGatewayError(
      `Gateway payment ${normalizedPaymentId} is not captured (status: ${rzpPayment.status || 'unknown'})`,
      400,
      'ERR_PAYMENT_NOT_CAPTURED'
    );
  }

  const actualAmountPaise = Number(rzpPayment.amount);
  if (!Number.isFinite(actualAmountPaise) || actualAmountPaise !== Number(expectedAmountPaise)) {
    throw createGatewayError(
      `Gateway payment amount mismatch: expected ${expectedAmountPaise} paise, got ${rzpPayment.amount}`,
      400,
      'ERR_PAYMENT_AMOUNT_MISMATCH'
    );
  }

  const actualCurrency = String(rzpPayment.currency || '').trim().toUpperCase();
  if (!actualCurrency || actualCurrency !== normalizedCurrency) {
    throw createGatewayError(
      `Gateway payment currency mismatch: expected ${normalizedCurrency}, got ${rzpPayment.currency || 'MISSING'}`,
      400,
      'ERR_PAYMENT_CURRENCY_MISMATCH'
    );
  }

  const notesUserId = rzpPayment.notes?.userId ? String(rzpPayment.notes.userId).trim() : '';
  if (expectedUserId && notesUserId && notesUserId !== String(expectedUserId)) {
    throw createGatewayError(
      'Gateway payment user ownership mismatch',
      403,
      'ERR_PAYMENT_USER_MISMATCH'
    );
  }

  const notesEnv = String(rzpPayment.notes?.environment || '').trim().toLowerCase();
  if (requireLiveMode && ['development', 'test', 'staging'].includes(notesEnv)) {
    throw createGatewayError(
      `Test/staging payment environment (${notesEnv}) is blocked in production`,
      403,
      'ERR_PRODUCTION_BLOCKED'
    );
  }

  return {
    verified: true,
    paymentId: String(rzpPayment.id || normalizedPaymentId).trim(),
    orderId: normalizedOrderId,
    amount: actualAmountPaise,
    currency: actualCurrency,
    status: 'captured',
    method: rzpPayment.method || '',
    raw: rzpPayment,
  };
};

/**
 * Query Razorpay order and its associated payments to resolve whether an order
 * has an authoritative, single captured, unrefunded payment.
 */
export const resolveCapturedPaymentForRazorpayOrder = async ({
  razorpay = getRazorpayInstance(),
  orderId,
  expectedAmountPaise,
  expectedCurrency = 'INR',
  expectedUserId = null,
  requireLiveMode = false,
} = {}) => {
  const normalizedOrderId = typeof orderId === 'string' ? orderId.trim() : '';
  const normalizedCurrency = String(expectedCurrency || 'INR').trim().toUpperCase();

  if (!normalizedOrderId) {
    return { status: 'missing_order_id', reason: 'Order ID is missing' };
  }

  if (
    !razorpay ||
    typeof razorpay?.orders?.fetch !== 'function' ||
    typeof razorpay?.orders?.fetchPayments !== 'function'
  ) {
    return {
      status: 'gateway_unavailable',
      reason: 'Razorpay order/payment lookup client is unavailable',
    };
  }

  let order;
  let paymentsRes;
  try {
    order = await runGatewayWithTimeout(
      razorpay.orders.fetch(normalizedOrderId),
      GATEWAY_LOOKUP_TIMEOUT_MS,
      'Razorpay order lookup'
    );
    paymentsRes = await runGatewayWithTimeout(
      razorpay.orders.fetchPayments(normalizedOrderId),
      GATEWAY_LOOKUP_TIMEOUT_MS,
      'Razorpay order payments lookup'
    );
  } catch (err) {
    return {
      status: err.isTimeout ? 'gateway_timeout' : 'gateway_error',
      reason: err?.message || 'Gateway lookup failed',
    };
  }

  if (!order || String(order.id || '').trim() !== normalizedOrderId) {
    return { status: 'gateway_error', reason: 'Malformed Razorpay order response' };
  }

  if (
    Number(order.amount) !== Number(expectedAmountPaise) ||
    String(order.currency || '').trim().toUpperCase() !== normalizedCurrency
  ) {
    return {
      status: 'mismatch',
      order,
      reason: `Order amount/currency mismatch: expected ${expectedAmountPaise} ${normalizedCurrency}, got ${order.amount} ${order.currency}`,
    };
  }

  const orderStatus = String(order.status || '').trim().toLowerCase();
  if (orderStatus !== 'paid') {
    return {
      status: 'unpaid',
      orderStatus,
      order,
      reason: `Razorpay order ${normalizedOrderId} is not paid (status: ${order.status || 'unknown'}, attempts: ${order.attempts ?? 0})`,
    };
  }

  const items = Array.isArray(paymentsRes?.items) ? paymentsRes.items : [];
  if (items.length === 0) {
    return {
      status: 'not_captured',
      order,
      reason: `Razorpay order ${normalizedOrderId} has no payment entities`,
    };
  }

  const refundedItems = items.filter(
    (p) =>
      p &&
      (String(p.status || '').toLowerCase() === 'refunded' || Number(p.amount_refunded || 0) > 0)
  );
  if (refundedItems.length > 0) {
    return {
      status: 'refunded',
      order,
      payments: refundedItems,
      reason: `Razorpay order ${normalizedOrderId} includes refunded payment(s)`,
    };
  }

  const matchingCaptured = [];
  for (const p of items) {
    if (!p || String(p.order_id || '').trim() !== normalizedOrderId) continue;
    const pStatus = String(p.status || '').trim().toLowerCase();
    if (pStatus !== 'captured' || p.captured === false) continue;

    const pAmount = Number(p.amount);
    const pCurrency = String(p.currency || '').trim().toUpperCase();
    const pNotesUser = p.notes?.userId ? String(p.notes.userId).trim() : '';
    const pNotesEnv = String(p.notes?.environment || '').trim().toLowerCase();

    if (
      !Number.isFinite(pAmount) ||
      pAmount !== Number(expectedAmountPaise) ||
      pCurrency !== normalizedCurrency ||
      (expectedUserId && pNotesUser && pNotesUser !== String(expectedUserId)) ||
      (requireLiveMode && ['development', 'test', 'staging'].includes(pNotesEnv))
    ) {
      return {
        status: 'mismatch',
        order,
        payment: p,
        reason: `Captured payment ${p.id} metadata/amount/currency mismatch on order ${normalizedOrderId}`,
      };
    }

    matchingCaptured.push(p);
  }

  if (matchingCaptured.length === 0) {
    return {
      status: 'not_captured',
      order,
      reason: `No captured payment found for Razorpay order ${normalizedOrderId}`,
    };
  }

  if (matchingCaptured.length > 1) {
    return {
      status: 'multiple_captured',
      order,
      payments: matchingCaptured,
      reason: `Multiple captured payments (${matchingCaptured.length}) found for Razorpay order ${normalizedOrderId}`,
    };
  }

  return {
    status: 'captured',
    order,
    payment: matchingCaptured[0],
  };
};

export default {
  getRazorpayInstance,
  setRazorpayInstance,
  isRazorpayConfigured,
  getRazorpayKeyMode,
  isRazorpayTestMode,
  verifyPaymentSignature,
  verifyWebhookSignature,
  verifyRazorpayCapturedPaymentEvidence,
  resolveCapturedPaymentForRazorpayOrder,
  runGatewayWithTimeout,
  GATEWAY_LOOKUP_TIMEOUT_MS,
};
