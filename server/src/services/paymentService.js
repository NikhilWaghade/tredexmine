import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { Plan } from '../models/Plan.js';
import { UserPlan } from '../models/UserPlan.js';
import { Payment } from '../models/Payment.js';
import { Deposit } from '../models/Deposit.js';
import { GatewayPaymentClaim, claimGatewayPaymentId } from '../models/GatewayPaymentClaim.js';
import { Transaction } from '../models/Transaction.js';
import { WebhookEvent } from '../models/WebhookEvent.js';
import { ReferralReward } from '../models/ReferralReward.js';
import { Wallet } from '../models/Wallet.js';
import {
  processDepositCredit,
  reconcileDepositRecord,
  isTestDepositRecord,
  safeUpdateDepositMetadata,
  persistAuditLog,
} from './walletService.js';
import { isTransactionSupported } from './planService.js';
import { dispatchQuarantineAlert } from '../utils/financialAlertService.js';
import { calculateDailyEarning } from '../utils/planCalculations.js';
import {
  processReferralRewardForPlanPurchase,
  calculateReferralReward,
} from './referralService.js';
import {
  getRazorpayInstance,
  isRazorpayConfigured,
  getRazorpayKeyMode,
  isRazorpayTestMode,
  verifyPaymentSignature,
  verifyWebhookSignature,
  verifyRazorpayCapturedPaymentEvidence,
  resolveCapturedPaymentForRazorpayOrder,
  runGatewayWithTimeout,
} from '../config/razorpay.js';
import { isIntegrityIndexesReady } from '../config/db.js';
import {
  resolveDeploymentEnv,
  isFinancialOperationsEnabled,
} from '../config/validateEnv.js';
import {
  classifyFinancialRecordProvenance,
  FINANCIAL_PROVENANCE,
} from '../config/financialProvenance.js';

/**
 * Identify whether a Payment record carries test, simulation, or staging provenance.
 */
export const isTestPaymentRecord = (record) => {
  if (!record) return false;
  const provenance = classifyFinancialRecordProvenance(record, { kind: 'payment' });
  if (
    provenance === FINANCIAL_PROVENANCE.MOCK ||
    provenance === FINANCIAL_PROVENANCE.STAGING ||
    provenance === FINANCIAL_PROVENANCE.VERIFIED_SANDBOX
  ) {
    return true;
  }
  const notesEnv = String(record?.metadata?.notes?.environment || '').trim().toLowerCase();
  return Boolean(
    record.isTest === true ||
      record.gateway === 'dev_simulation' ||
      record.gatewayMode === 'test' ||
      record.gatewayMode === 'dev_simulation' ||
      record.environment === 'staging' ||
      record.metadata?.isDevSimulation === true ||
      record.metadata?.isRazorpayTestMode === true ||
      record.metadata?.gatewayMode === 'test' ||
      record.metadata?.appEnv === 'staging' ||
      notesEnv === 'development' ||
      notesEnv === 'test'
  );
};

/**
 * Enforce environment boundary for plan Payment records before activation or verification.
 */
const assertPaymentRecordEnvironmentCompatible = (record) => {
  if (!record) return;
  const { nodeEnv, isProduction, isStaging, razorpayTestModeAllowed } =
    resolveDeploymentEnv(process.env);
  const provenance = classifyFinancialRecordProvenance(record, { kind: 'payment' });

  if (
    nodeEnv === 'production' &&
    (provenance === FINANCIAL_PROVENANCE.CONTRADICTORY ||
      provenance === FINANCIAL_PROVENANCE.AMBIGUOUS)
  ) {
    const error = new Error(
      provenance === FINANCIAL_PROVENANCE.CONTRADICTORY
        ? 'Payment record contains contradictory environment provenance and cannot be processed'
        : 'Payment record lacks verified environment provenance and cannot be processed'
    );
    error.statusCode = 403;
    error.code =
      provenance === FINANCIAL_PROVENANCE.CONTRADICTORY
        ? 'ERR_PROVENANCE_CONTRADICTORY'
        : 'ERR_PROVENANCE_AMBIGUOUS';
    throw error;
  }

  if (
    isStaging &&
    (provenance === FINANCIAL_PROVENANCE.VERIFIED_LIVE ||
      record.gatewayMode === 'live' ||
      record.environment === 'production')
  ) {
    const error = new Error('Live payment records cannot be processed in staging');
    error.statusCode = 403;
    error.code = 'ERR_STAGING_LIVE_RECORD_BLOCKED';
    throw error;
  }

  const isTestRecord = isTestPaymentRecord(record);
  if (!isTestRecord) return;

  if (
    (record.gateway === 'dev_simulation' ||
      record.metadata?.isDevSimulation === true ||
      provenance === FINANCIAL_PROVENANCE.MOCK) &&
    nodeEnv === 'production'
  ) {
    const error = new Error('Development simulated payments are blocked in production and staging');
    error.statusCode = 403;
    error.code = 'ERR_PRODUCTION_BLOCKED';
    throw error;
  }

  if (isProduction) {
    const error = new Error('Test or simulated payments cannot be activated in production');
    error.statusCode = 403;
    error.code = 'ERR_PRODUCTION_BLOCKED';
    throw error;
  }

  if (isStaging) {
    const isGenuineStagingRazorpay =
      razorpayTestModeAllowed &&
      isRazorpayTestMode(process.env) &&
      (!record.gateway || record.gateway === 'razorpay') &&
      record.gatewayMode !== 'live' &&
      record.environment !== 'production' &&
      provenance !== FINANCIAL_PROVENANCE.MOCK &&
      provenance !== FINANCIAL_PROVENANCE.CONTRADICTORY;

    if (!isGenuineStagingRazorpay) {
      const error = new Error(
        'Test or simulated payments are not authorized in this staging deployment'
      );
      error.statusCode = 403;
      error.code = 'ERR_PRODUCTION_BLOCKED';
      throw error;
    }
  }
};

/**
 * Payment Service - Secure Server-Side Razorpay UPI Integration
 */

/**
 * Create a new payment order for a specific plan
 * Authoritative plan price is retrieved strictly from MongoDB.
 *
 * @param {string|mongoose.Types.ObjectId} userId - Authenticated user ID
 * @param {string|mongoose.Types.ObjectId} planId - MongoDB Plan ID
 * @returns {Promise<Object>} Gateway order details and public configuration
 */
const assertUniquePaymentIdAcrossEntities = async (paymentId, currentPaymentId = null) => {
  const normalized = paymentId ? String(paymentId).trim() : '';
  if (!normalized) return;

  const conflictPayment = await Payment.findOne({
    paymentId: normalized,
    ...(currentPaymentId ? { _id: { $ne: currentPaymentId } } : {}),
  });
  if (
    conflictPayment &&
    conflictPayment._id &&
    (!currentPaymentId || String(conflictPayment._id) !== String(currentPaymentId))
  ) {
    const err = new Error(
      `Duplicate payment ID ${normalized}: already linked to another payment order`
    );
    err.statusCode = 409;
    err.code = 'ERR_DUPLICATE_PAYMENT_ID';
    throw err;
  }

  const canQueryDepositModel =
    typeof Deposit.findOne === 'function' &&
    (mongoose.connection?.readyState === 1 || Deposit.findOne !== mongoose.Model.findOne);

  if (canQueryDepositModel) {
    const conflictDeposit = await Deposit.findOne({ paymentId: normalized });
    if (conflictDeposit && conflictDeposit._id) {
      const err = new Error(
        `Duplicate payment ID ${normalized}: already linked to deposit ${conflictDeposit.depositReference}`
      );
      err.statusCode = 409;
      err.code = 'ERR_DUPLICATE_PAYMENT_ID';
      throw err;
    }
  }
};

export const createPaymentOrder = async (userId, planId, options = {}) => {
  // 0. Fail-closed DB integrity index and global financial operations gate
  if (!isIntegrityIndexesReady()) {
    const error = new Error(
      'Financial operations are paused: required database integrity indexes are missing or misconfigured.'
    );
    error.statusCode = 503;
    error.code = 'ERR_INTEGRITY_INDEXES_MISSING';
    throw error;
  }
  if (!isFinancialOperationsEnabled()) {
    const error = new Error(
      'Financial operations are currently paused pending operational activation.'
    );
    error.statusCode = 503;
    error.code = 'ERR_FINANCIAL_OPERATIONS_DISABLED';
    throw error;
  }

  // 1. Enforce gateway configuration gating and environment-key isolation before any DB mutations
  if (!isRazorpayConfigured()) {
    const error = new Error('Payment gateway is currently unconfigured or disabled');
    error.statusCode = 503;
    throw error;
  }

  const { appEnv, isProduction, isStaging, razorpayTestModeAllowed } =
    resolveDeploymentEnv(process.env);
  const razorpayKeyMode = getRazorpayKeyMode(process.env);
  if (isProduction && razorpayKeyMode === 'test') {
    const error = new Error('Razorpay Test Mode credentials are not permitted in production');
    error.statusCode = 403;
    error.code = 'ERR_PRODUCTION_BLOCKED';
    throw error;
  }
  if (!isProduction && razorpayKeyMode === 'live') {
    const error = new Error(
      'Live Razorpay credentials (rzp_live_...) are forbidden outside production. Configure rzp_test_ credentials.'
    );
    error.statusCode = 403;
    error.code = 'ERR_LIVE_KEY_IN_SANDBOX';
    throw error;
  }
  if (isStaging && (!razorpayTestModeAllowed || razorpayKeyMode !== 'test')) {
    const error = new Error(
      'Staging plan payments require RAZORPAY_TEST_MODE_ALLOWED=true and valid rzp_test_ credentials'
    );
    error.statusCode = 403;
    error.code = 'ERR_STAGING_TEST_MODE_REQUIRED';
    throw error;
  }

  const razorpay = getRazorpayInstance();
  if (!razorpay) {
    const error = new Error('Payment gateway client could not be initialized');
    error.statusCode = 503;
    throw error;
  }

  // 2. Validate plan ID format and optional idempotencyKey
  if (!mongoose.Types.ObjectId.isValid(planId)) {
    const error = new Error('Invalid plan ID format');
    error.statusCode = 400;
    throw error;
  }

  const rawIdempotencyKey = options?.idempotencyKey;
  let trimmedIdempotencyKey = null;
  if (rawIdempotencyKey !== undefined && rawIdempotencyKey !== null && rawIdempotencyKey !== '') {
    if (typeof rawIdempotencyKey !== 'string' || !rawIdempotencyKey.trim()) {
      const error = new Error('Idempotency key must be a non-empty string');
      error.statusCode = 400;
      throw error;
    }
    if (rawIdempotencyKey.trim().length > 255) {
      const error = new Error('Idempotency key cannot exceed 255 characters');
      error.statusCode = 400;
      throw error;
    }
    trimmedIdempotencyKey = rawIdempotencyKey.trim();
  }

  // 3. Fetch authoritative active plan from MongoDB (never trust client-supplied amounts)
  const plan = await Plan.findOne({ _id: planId, isActive: true });
  if (!plan) {
    const error = new Error('Plan not found or is currently inactive');
    error.statusCode = 404;
    throw error;
  }

  const keyId =
    isRazorpayConfigured() && process.env.RAZORPAY_KEY_ID ? String(process.env.RAZORPAY_KEY_ID).trim() : '';

  const formatPlanOrderResponse = (paymentRecord, isIdempotent = false) => ({
    orderId: paymentRecord.orderId,
    amount: paymentRecord.amount,
    amountInPaise: paymentRecord.amountInPaise,
    currency: paymentRecord.currency,
    keyId,
    isIdempotent,
    plan: {
      id: plan._id,
      name: plan.name,
      price: plan.price,
      durationDays: plan.durationDays,
      hashRate: plan.hashRate,
    },
  });

  // 3b. Idempotent replay lookup when idempotencyKey is supplied
  if (trimmedIdempotencyKey) {
    const existingByKey = await Payment.findOne({
      user: userId,
      idempotencyKey: trimmedIdempotencyKey,
    });
    if (existingByKey) {
      if (String(existingByKey.plan) !== String(plan._id)) {
        const err = new Error('Idempotency key cannot be reused for a different plan');
        err.statusCode = 409;
        throw err;
      }
      return formatPlanOrderResponse(existingByKey, true);
    }
  }

  // 4. Convert INR price to paise accurately (1 INR = 100 paise)
  const amountInPaise = Math.round(plan.price * 100);
  const receipt = trimmedIdempotencyKey
    ? `rcpt_p_${crypto
        .createHash('sha256')
        .update(`${String(userId)}:${String(plan._id)}:${trimmedIdempotencyKey}`)
        .digest('hex')
        .slice(0, 24)}`
    : `rcpt_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;

  // 5. Create gateway order via Razorpay API (or recover via deterministic receipt on retry/timeout)
  let gatewayOrderId = '';
  if (trimmedIdempotencyKey && typeof razorpay?.orders?.all === 'function') {
    try {
      const existingOrders = await runGatewayWithTimeout(
        razorpay.orders.all({ receipt, count: 10 }),
        8000,
        'Razorpay plan receipt pre-check'
      );
      const matched = Array.isArray(existingOrders?.items)
        ? existingOrders.items.find(
            (o) =>
              o &&
              String(o.receipt || '').trim() === receipt &&
              Number(o.amount) === amountInPaise &&
              String(o.currency || '').toUpperCase() === 'INR'
          )
        : null;
      if (matched?.id) {
        gatewayOrderId = matched.id;
      }
    } catch (_) {}
  }

  if (!gatewayOrderId) {
    try {
      const rzpOrder = await runGatewayWithTimeout(
        razorpay.orders.create({
          amount: amountInPaise,
          currency: 'INR',
          receipt,
          notes: {
            userId: userId.toString(),
            planId: plan._id.toString(),
            planName: plan.name,
            environment: appEnv,
          },
        }),
        10000,
        'Razorpay plan order creation'
      );
      gatewayOrderId = rzpOrder.id;
    } catch (gatewayError) {
      console.error('[PaymentService] Razorpay order creation failed:', gatewayError.message);
      const error = new Error(`Payment gateway order creation failed: ${gatewayError.message}`);
      error.statusCode = gatewayError.isTimeout ? 504 : 502;
      throw error;
    }
  }

  // 6. Persist payment audit record with status 'created'
  let payment;
  try {
    payment = await Payment.create({
      user: userId,
      plan: plan._id,
      gateway: 'razorpay',
      orderId: gatewayOrderId,
      amount: plan.price,
      amountInPaise,
      currency: 'INR',
      receipt,
      ...(trimmedIdempotencyKey ? { idempotencyKey: trimmedIdempotencyKey } : {}),
      status: 'created',
      paymentMethod: 'upi',
      isTest: razorpayKeyMode === 'test',
      ...(razorpayKeyMode === 'test' || razorpayKeyMode === 'live'
        ? { gatewayMode: razorpayKeyMode }
        : {}),
      environment: appEnv,
      metadata: {
        appEnv,
        ...(razorpayKeyMode === 'test' || razorpayKeyMode === 'live'
          ? { gatewayMode: razorpayKeyMode }
          : {}),
        isRazorpayTestMode: razorpayKeyMode === 'test',
        notes: {
          userId: userId.toString(),
          planId: plan._id.toString(),
          planName: plan.name,
          environment: appEnv,
        },
      },
    });
  } catch (persistErr) {
    if (
      trimmedIdempotencyKey &&
      (persistErr.code === 11000 || String(persistErr?.message || '').includes('E11000'))
    ) {
      const concurrent = await Payment.findOne({
        user: userId,
        idempotencyKey: trimmedIdempotencyKey,
      });
      if (concurrent) {
        return formatPlanOrderResponse(concurrent, true);
      }
    }
    console.error(
      `[PaymentService] CRITICAL: Gateway order ${gatewayOrderId} (receipt=${receipt}) created but DB persistence failed: ${persistErr.message}`
    );
    throw persistErr;
  }

  return formatPlanOrderResponse(payment, false);
};

/**
 * Verify payment signature and activate the subscribed plan exactly once
 *
 * @param {string|mongoose.Types.ObjectId} userId - Authenticated user ID
 * @param {Object} verificationData
 * @param {string} verificationData.orderId - Gateway order ID
 * @param {string} verificationData.paymentId - Gateway payment ID
 * @param {string} verificationData.signature - HMAC SHA-256 signature from checkout
 * @returns {Promise<Object>} Verification outcome and activated UserPlan
 */
export const verifyPayment = async (userId, { orderId, paymentId, signature }) => {
  if (!isIntegrityIndexesReady()) {
    const error = new Error(
      'Financial operations are paused: required database integrity indexes are missing or misconfigured.'
    );
    error.statusCode = 503;
    error.code = 'ERR_INTEGRITY_INDEXES_MISSING';
    throw error;
  }

  // 1. Validate required payload parameters
  if (!orderId || !paymentId || !signature) {
    const error = new Error('Missing required payment verification parameters: orderId, paymentId, and signature are required');
    error.statusCode = 400;
    throw error;
  }

  // 2. Fetch existing Payment record
  const payment = await Payment.findOne({ orderId }).populate('plan');
  if (!payment) {
    const error = new Error('Payment order not found');
    error.statusCode = 404;
    throw error;
  }

  // 3. Verify user ownership
  if (payment.user.toString() !== userId.toString()) {
    const error = new Error('Forbidden: Payment does not belong to the authenticated user');
    error.statusCode = 403;
    throw error;
  }

  assertPaymentRecordEnvironmentCompatible(payment);

  // 4. Idempotency safeguard: if plan is already activated, return immediately without duplicate provisioning
  if (payment.userPlan) {
    const existingUserPlan = await UserPlan.findById(payment.userPlan);
    return {
      success: true,
      isAlreadyActivated: true,
      message: 'Plan has already been activated for this payment',
      userPlan: existingUserPlan,
      payment: {
        orderId: payment.orderId,
        paymentId: payment.paymentId,
        status: payment.status,
      },
    };
  }

  // 5. Cryptographically verify payment signature before collision checks or gateway queries
  const isSignatureValid = verifyPaymentSignature({ orderId, paymentId, signature });
  if (!isSignatureValid) {
    payment.status = 'failed';
    payment.metadata = {
      ...payment.metadata,
      failureReason: 'Invalid cryptographic signature',
      failedAt: new Date(),
    };
    await payment.save();

    const error = new Error('Invalid payment signature: verification failed');
    error.statusCode = 400;
    throw error;
  }

  await assertUniquePaymentIdAcrossEntities(paymentId, payment._id);

  // 5b. Verify payment capture directly with Razorpay API before activating plan
  const { isProduction } = resolveDeploymentEnv(process.env);
  if ((!payment.gateway || payment.gateway === 'razorpay') && (isRazorpayConfigured() || isProduction)) {
    const expectedAmountPaise = payment.amountInPaise ?? Math.round(Number(payment.amount) * 100);
    await verifyRazorpayCapturedPaymentEvidence({
      razorpay: getRazorpayInstance(),
      orderId,
      paymentId,
      expectedAmountPaise,
      expectedCurrency: payment.currency || 'INR',
      expectedUserId: userId,
      requireLiveMode: isProduction,
    });
  }

  // 6. Activate the plan atomically (wrapped in ACID transaction when Replica Set / Sharded cluster is active)
  const useTx = isTransactionSupported();
  let session = null;
  let committed = false;

  if (useTx) {
    try {
      session = await mongoose.startSession();
      session.startTransaction();
      const result = await activatePlanForPayment(payment, paymentId, signature, { session });
      await session.commitTransaction();
      committed = true;
      return result;
    } catch (txErr) {
      if (!committed && session) {
        try {
          await session.abortTransaction();
        } catch (_) {}
      }
      if (session) {
        try {
          await session.endSession();
        } catch (_) {}
        session = null;
      }

      // Handle concurrent same-order callback race vs genuine cross-entity duplicate
      const isTxRace =
        txErr?.isGatewayClaimConflict ||
        txErr?.code === 'ERR_CONCURRENT_PAYMENT_CLAIM' ||
        txErr?.code === 112 ||
        txErr?.codeName === 'WriteConflict';
      if (isTxRace) {
        for (let attempt = 0; attempt < 15; attempt++) {
          await new Promise((r) => setTimeout(r, 40));
          const latestClaim = await GatewayPaymentClaim.findOne({ paymentId: String(paymentId).trim() }).catch(
            () => null
          );
          if (
            latestClaim &&
            (latestClaim.entityType !== 'payment' || String(latestClaim.entityId) !== String(payment._id))
          ) {
            const dupErr = new Error(
              `Duplicate payment ID ${paymentId}: already claimed by another ${latestClaim.entityType}`
            );
            dupErr.statusCode = 409;
            dupErr.code = 'ERR_DUPLICATE_PAYMENT_ID';
            throw dupErr;
          }
          const latestPayment = await Payment.findById(payment._id).catch(() => null);
          if (latestPayment?.userPlan) {
            const existingUserPlan = await UserPlan.findById(latestPayment.userPlan).catch(() => null);
            return {
              success: true,
              isAlreadyActivated: true,
              message: 'Plan has already been activated for this payment',
              userPlan: existingUserPlan,
              payment: {
                orderId: latestPayment.orderId,
                paymentId: latestPayment.paymentId,
                status: latestPayment.status,
              },
            };
          }
        }
        const conflictOut = new Error(
          `Duplicate payment ID ${paymentId}: already claimed by another financial transaction`
        );
        conflictOut.statusCode = 409;
        conflictOut.code = 'ERR_DUPLICATE_PAYMENT_ID';
        throw conflictOut;
      }
      throw txErr;
    } finally {
      if (session) {
        try {
          await session.endSession();
        } catch (_) {}
      }
    }
  }

  return activatePlanForPayment(payment, paymentId, signature);
};

/**
 * Internal helper to activate UserPlan for a verified payment record
 * Ensures exactly-once activation using unique idempotency key
 *
 * @param {Payment} payment
 * @param {string} paymentId
 * @param {string} signature
 * @returns {Promise<Object>}
 */
export const activatePlanForPayment = async (payment, paymentId, signature = '', options = {}) => {
  const session = options.session || null;
  const sessionOpt = session ? { session } : {};

  assertPaymentRecordEnvironmentCompatible(payment);

  // Check if plan has already been activated
  if (payment.userPlan) {
    const existingUserPlan = await UserPlan.findById(payment.userPlan);
    return {
      success: true,
      isAlreadyActivated: true,
      message: 'Plan already activated',
      userPlan: existingUserPlan,
      payment: {
        orderId: payment.orderId,
        paymentId: payment.paymentId,
        status: payment.status,
      },
    };
  }

  // Ensure plan object is loaded
  let plan = payment.plan;
  if (!plan || !plan.durationDays) {
    plan = await Plan.findById(payment.plan);
    if (!plan) {
      const error = new Error('Associated plan could not be located in database');
      error.statusCode = 500;
      throw error;
    }
  }

  // Check cross-order/cross-deposit paymentId collisions atomically BEFORE creating UserPlan
  const nextPaymentId = paymentId
    ? String(paymentId).trim()
    : payment.paymentId
      ? String(payment.paymentId).trim()
      : '';
  if (nextPaymentId) {
    await assertUniquePaymentIdAcrossEntities(nextPaymentId, payment._id);
    await claimGatewayPaymentId({
      paymentId: nextPaymentId,
      entityType: 'payment',
      entityId: payment._id,
      session,
    });
  }

  // Calculate subscription timeframe
  const startDate = new Date();
  const durationMs = plan.durationDays * 24 * 60 * 60 * 1000;
  const endDate = new Date(startDate.getTime() + durationMs);

  // Idempotency key scoped to payment order
  const idempotencyKey = `pay_${payment.orderId}`;

  // Check if UserPlan with this idempotency key already exists
  const upQuery = UserPlan.findOne({ user: payment.user, idempotencyKey });
  let userPlan = session && typeof upQuery?.session === 'function' ? await upQuery.session(session) : await upQuery;

  if (!userPlan) {
    try {
      const dailySnapshot = calculateDailyEarning(plan.price, plan.dailyRoiRate, plan.dailyAmountPaise);
      const planPayload = {
        user: payment.user,
        plan: plan._id,
        planName: plan.name,
        price: plan.price,
        durationDays: plan.durationDays,
        dailyRoiRate: dailySnapshot.approvedDailyRate,
        eligiblePrincipal: dailySnapshot.eligiblePrincipal,
        dailyEarningAmount: dailySnapshot.dailyAmount,
        dailyEarningPaise: dailySnapshot.dailyAmountPaise,
        planTermSnapshot: {
          planId: plan._id,
          planName: plan.name,
          price: plan.price,
          eligiblePrincipal: dailySnapshot.eligiblePrincipal,
          durationDays: plan.durationDays,
          dailyRoiRate: dailySnapshot.approvedDailyRate,
          dailyEarningAmount: dailySnapshot.dailyAmount,
          dailyEarningPaise: dailySnapshot.dailyAmountPaise,
          hashRate: plan.hashRate || '',
          capturedAt: startDate,
        },
        hashRate: plan.hashRate,
        features: plan.features,
        startDate,
        endDate,
        status: 'active',
        idempotencyKey,
        ...(isTestPaymentRecord(payment) ? { isTest: true } : {}),
        ...(payment.environment ? { environment: payment.environment } : {}),
      };
      if (session) {
        const created = await UserPlan.create([planPayload], { session });
        userPlan = Array.isArray(created) ? created[0] : created;
      } else {
        userPlan = await UserPlan.create(planPayload);
      }
    } catch (createErr) {
      if (createErr.code === 11000 || String(createErr.message).includes('E11000')) {
        const upQuery2 = UserPlan.findOne({ user: payment.user, idempotencyKey });
        userPlan = session && typeof upQuery2?.session === 'function' ? await upQuery2.session(session) : await upQuery2;
      } else {
        throw createErr;
      }
    }
  }

  // Update payment record with captured status and linked UserPlan
  payment.paymentId = nextPaymentId || payment.paymentId;
  if (signature) {
    payment.signature = signature;
  }
  payment.status = 'captured';
  payment.userPlan = userPlan._id;
  payment.activatedAt = new Date();
  if (typeof payment.save === 'function') {
    try {
      await payment.save(sessionOpt);
    } catch (saveErr) {
      if (saveErr.code === 11000 || String(saveErr?.message || '').includes('E11000')) {
        const dupErr = new Error(
          `Duplicate payment ID ${nextPaymentId}: already linked to another payment order`
        );
        dupErr.statusCode = 409;
        dupErr.code = 'ERR_DUPLICATE_PAYMENT_ID';
        throw dupErr;
      }
      throw saveErr;
    }
  }

  // 7. Process referral reward for referrer if this is referred user's first eligible plan purchase
  let referralReward = null;
  try {
    referralReward = await processReferralRewardForPlanPurchase({
      payment,
      session,
    });
  } catch (refErr) {
    // If a database session is active, propagate error to trigger atomic rollback
    if (session) {
      throw refErr;
    }
    console.error('[PaymentService] Error executing referral reward for plan purchase:', refErr);
  }

  return {
    success: true,
    isAlreadyActivated: false,
    message: 'Plan activated successfully',
    userPlan,
    referralReward,
    payment: {
      orderId: payment.orderId,
      paymentId: payment.paymentId,
      status: payment.status,
    },
  };
};

/**
 * Handle asynchronous webhook events from Razorpay with persistent event deduplication
 * Verifies raw request body signature and processes captured/failed events idempotently.
 *
 * @param {Buffer|string} rawBody - Raw body buffer
 * @param {string} signature - Header 'x-razorpay-signature'
 * @param {Object} event - Parsed JSON webhook payload
 * @param {Object} [options] - Optional context, provider name, and incoming headers
 * @returns {Promise<Object>}
 */
export const handleWebhookEvent = async (rawBody, signature, event, options = {}) => {
  // 1. Verify webhook signature against raw request body before trusting event contents
  const isSignatureValid = verifyWebhookSignature({ rawBody, signature });
  if (!isSignatureValid) {
    const error = new Error('Invalid webhook signature');
    error.statusCode = 400;
    throw error;
  }

  const provider = options.provider || 'razorpay';
  const eventType = event?.event;

  const paymentEntity = event?.payload?.payment?.entity;
  const orderEntity = event?.payload?.order?.entity;

  const orderId = paymentEntity?.order_id || orderEntity?.id;
  const paymentId = paymentEntity?.id;

  // Resolve unique provider event ID:
  // Checked in precedence:
  // 1. Explicit options.eventId or header 'x-razorpay-event-id'
  // 2. event.event_id or event.id
  // 3. Fallback: deterministic SHA-256 hash of rawBody
  const rawEventId =
    options.eventId ||
    (options.headers && (options.headers['x-razorpay-event-id'] || options.headers['X-Razorpay-Event-Id'])) ||
    event?.event_id ||
    event?.id;

  const eventId = rawEventId
    ? String(rawEventId).trim()
    : crypto.createHash('sha256').update(rawBody || '').digest('hex');

  // 2. Persistent Event Deduplication Registry: Atomic Claim Lock
  const STALE_PROCESSING_TIMEOUT_MS = 60 * 1000; // 60-second recovery threshold

  let isClaimed = false;
  let eventDoc = null;

  // Attempt atomic insert claim in WebhookEvent collection
  try {
    eventDoc = await WebhookEvent.create({
      provider,
      eventId,
      eventType: eventType || 'unknown',
      status: 'processing',
      orderId: orderId || '',
      paymentId: paymentId || '',
      attempts: 1,
      firstReceivedAt: new Date(),
      lastReceivedAt: new Date(),
      metadata: {
        currency: paymentEntity?.currency || orderEntity?.currency,
        amount: paymentEntity?.amount ?? orderEntity?.amount,
      },
    });
    isClaimed = true;
  } catch (err) {
    // E11000 duplicate key error: another concurrent or earlier delivery already created this event record
    if (err.code === 11000 || err.name === 'MongoServerError' || String(err.message).includes('E11000')) {
      isClaimed = false;
    } else {
      // Genuine database registry failure: fail closed safely
      throw err;
    }
  }

  // If duplicate insert race, inspect existing record state
  if (!isClaimed) {
    const existingEvent = await WebhookEvent.findOne({ provider, eventId });

    if (existingEvent) {
      if (existingEvent.status === 'processed') {
        // Already durably processed: acknowledge immediately without re-applying business effects
        return {
          status: 'already_processed',
          eventId,
          orderId: existingEvent.orderId || orderId,
          eventType,
          type: existingEvent.resourceType,
          depositReference: existingEvent.resourceReference,
          message: 'Webhook event has already been processed',
        };
      }

      if (existingEvent.status === 'processing') {
        const elapsedMs = Date.now() - new Date(existingEvent.lastReceivedAt || existingEvent.createdAt).getTime();
        if (elapsedMs < STALE_PROCESSING_TIMEOUT_MS) {
          // Concurrently active in another worker: return retryable in-flight response
          return {
            status: 'in_flight',
            eventId,
            orderId: existingEvent.orderId || orderId,
            eventType,
            retryable: true,
            message: 'Webhook event is currently in-flight in another worker; retry later',
          };
        }

        // Bounded CAS recovery for crash after event claim but before completion
        const reclaimed = await WebhookEvent.findOneAndUpdate(
          {
            provider,
            eventId,
            status: 'processing',
            lastReceivedAt: existingEvent.lastReceivedAt,
          },
          {
            $set: { lastReceivedAt: new Date() },
            $inc: { attempts: 1 },
          },
          { new: true }
        );

        if (!reclaimed) {
          return {
            status: 'in_flight',
            eventId,
            orderId: existingEvent.orderId || orderId,
            eventType,
            retryable: true,
            message: 'Webhook event recovery claim won by concurrent worker',
          };
        }
        eventDoc = reclaimed;
        isClaimed = true;
      } else if (existingEvent.status === 'failed') {
        // Safe retry of previously failed event: atomic transition failed -> processing
        const retryClaim = await WebhookEvent.findOneAndUpdate(
          {
            provider,
            eventId,
            status: 'failed',
          },
          {
            $set: {
              status: 'processing',
              lastReceivedAt: new Date(),
            },
            $inc: { attempts: 1 },
          },
          { new: true }
        );

        if (!retryClaim) {
          return {
            status: 'in_flight',
            eventId,
            orderId: existingEvent.orderId || orderId,
            eventType,
            retryable: true,
            message: 'Webhook event retry claim won by concurrent worker',
          };
        }
        eventDoc = retryClaim;
        isClaimed = true;
      } else if (existingEvent.status === 'quarantined') {
        return {
          status: 'quarantined',
          eventId,
          orderId: existingEvent.orderId || orderId,
          eventType,
          message: 'Webhook event is quarantined for manual administrative reconciliation',
        };
      }
    }
  }

  // 3. Business Processing with State Finalization
  const rejectWebhookRecord = async ({
    record,
    errorCategory,
    reason,
    markFailed = true,
  }) => {
    if (markFailed && record && !['completed', 'captured'].includes(record.status)) {
      record.status = 'failed';
      if ('failureReason' in record) {
        record.failureReason = reason;
      } else {
        record.metadata = {
          ...record.metadata,
          failureReason: reason,
          failedAt: new Date(),
        };
      }
      if (typeof record.save === 'function') {
        await record.save();
      }
    }

    if (eventId) {
      await WebhookEvent.updateOne(
        { provider, eventId },
        {
          $set: {
            status: 'failed',
            failedAt: new Date(),
            lastErrorCategory: errorCategory,
            lastErrorMessage: reason,
          },
        }
      );
    }

    return {
      status: 'rejected',
      reason,
      orderId,
    };
  };

  const validateWebhookEntityForRecord = async ({ record, kind }) => {
    if (eventType === 'payment.captured') {
      if (!paymentId) {
        return rejectWebhookRecord({
          record,
          errorCategory: 'PAYMENT_ID_MISSING',
          reason: 'Payment ID mismatch or missing in captured webhook event',
        });
      }
      if (paymentEntity?.status && String(paymentEntity.status).toLowerCase() !== 'captured') {
        return rejectWebhookRecord({
          record,
          errorCategory: 'INVALID_PAYMENT_STATUS',
          reason: `Payment status mismatch: expected captured, received ${paymentEntity.status}`,
        });
      }
      if (paymentEntity?.captured === false) {
        return rejectWebhookRecord({
          record,
          errorCategory: 'INVALID_PAYMENT_STATUS',
          reason: 'Payment status is not captured in webhook payload',
        });
      }
    } else if (eventType === 'order.paid') {
      if (orderEntity?.status && String(orderEntity.status).toLowerCase() !== 'paid') {
        return rejectWebhookRecord({
          record,
          errorCategory: 'INVALID_ORDER_STATUS',
          reason: `Order status mismatch: expected paid, received ${orderEntity.status}`,
        });
      }
      if (
        paymentEntity?.status &&
        !['captured', 'authorized'].includes(String(paymentEntity.status).toLowerCase())
      ) {
        return rejectWebhookRecord({
          record,
          errorCategory: 'INVALID_PAYMENT_STATUS',
          reason: `Payment status invalid for order.paid event: ${paymentEntity.status}`,
        });
      }
    }

    if (paymentEntity?.order_id && orderEntity?.id && paymentEntity.order_id !== orderEntity.id) {
      return rejectWebhookRecord({
        record,
        errorCategory: 'ORDER_MISMATCH',
        reason: 'Order ID mismatch between payment and order entities',
      });
    }

    if (String(record.orderId || '') !== String(orderId || '')) {
      return rejectWebhookRecord({
        record,
        errorCategory: 'ORDER_MISMATCH',
        reason: 'Order ID mismatch in webhook event',
      });
    }

    if (kind === 'payment') {
      const {
        nodeEnv: whNodeEnv,
        isProduction: whIsProd,
        isStaging: whIsStaging,
        razorpayTestModeAllowed: whTestAllowed,
      } = resolveDeploymentEnv(process.env);
      const paymentProvenance = classifyFinancialRecordProvenance(record, { kind: 'payment' });
      if (
        whNodeEnv === 'production' &&
        (paymentProvenance === FINANCIAL_PROVENANCE.CONTRADICTORY ||
          paymentProvenance === FINANCIAL_PROVENANCE.AMBIGUOUS)
      ) {
        return rejectWebhookRecord({
          record,
          errorCategory:
            paymentProvenance === FINANCIAL_PROVENANCE.CONTRADICTORY
              ? 'PROVENANCE_CONTRADICTORY'
              : 'PROVENANCE_AMBIGUOUS',
          reason: 'Payment record lacks verified environment provenance for webhook processing',
          markFailed: false,
        });
      }
      if (
        whIsStaging &&
        (paymentProvenance === FINANCIAL_PROVENANCE.VERIFIED_LIVE ||
          record.gatewayMode === 'live' ||
          record.environment === 'production')
      ) {
        return rejectWebhookRecord({
          record,
          errorCategory: 'STAGING_LIVE_RECORD_BLOCKED',
          reason: 'Live payment records cannot be processed by staging webhooks',
          markFailed: false,
        });
      }
      if (isTestPaymentRecord(record)) {
        const isDevSimBlocked =
          (record.gateway === 'dev_simulation' ||
            record.metadata?.isDevSimulation === true ||
            paymentProvenance === FINANCIAL_PROVENANCE.MOCK) &&
          whNodeEnv === 'production';
        const isStagingRazorpayValid =
          whIsStaging &&
          whTestAllowed &&
          isRazorpayTestMode(process.env) &&
          record.gateway === 'razorpay' &&
          !isDevSimBlocked;
        if (whIsProd || isDevSimBlocked || (whIsStaging && !isStagingRazorpayValid)) {
          return rejectWebhookRecord({
            record,
            errorCategory: 'PRODUCTION_TEST_BLOCKED',
            reason: 'Test or simulated payments cannot be activated in this environment',
            markFailed: false,
          });
        }
      }
      if (record.gateway && String(record.gateway).toLowerCase() !== String(provider).toLowerCase()) {
        return rejectWebhookRecord({
          record,
          errorCategory: 'PROVIDER_MISMATCH',
          reason: `Provider mismatch in webhook event: expected ${record.gateway}, received ${provider}`,
        });
      }
    } else if (kind === 'deposit') {
      const {
        nodeEnv: whNodeEnv,
        isProduction: whIsProd,
        isStaging: whIsStaging,
        razorpayTestModeAllowed: whTestAllowed,
      } = resolveDeploymentEnv(process.env);
      const depositProvenance = classifyFinancialRecordProvenance(record, { kind: 'deposit' });
      if (
        whNodeEnv === 'production' &&
        (depositProvenance === FINANCIAL_PROVENANCE.CONTRADICTORY ||
          depositProvenance === FINANCIAL_PROVENANCE.AMBIGUOUS)
      ) {
        return rejectWebhookRecord({
          record,
          errorCategory:
            depositProvenance === FINANCIAL_PROVENANCE.CONTRADICTORY
              ? 'PROVENANCE_CONTRADICTORY'
              : 'PROVENANCE_AMBIGUOUS',
          reason: 'Deposit record lacks verified environment provenance for webhook processing',
          markFailed: false,
        });
      }
      if (
        record.provider === 'bank_transfer' ||
        ['PENDING_VERIFICATION', 'ON_HOLD', 'REJECTED'].includes(record.status)
      ) {
        return rejectWebhookRecord({
          record,
          errorCategory: 'INVALID_PROVIDER_FOR_WEBHOOK',
          reason: 'Manual bank transfer deposits cannot be credited via payment gateway webhook',
          markFailed: false,
        });
      }
      if (
        whIsStaging &&
        (depositProvenance === FINANCIAL_PROVENANCE.VERIFIED_LIVE ||
          record.gatewayMode === 'live' ||
          record.environment === 'production')
      ) {
        return rejectWebhookRecord({
          record,
          errorCategory: 'STAGING_LIVE_RECORD_BLOCKED',
          reason: 'Live deposit records cannot be processed by staging webhooks',
          markFailed: false,
        });
      }
      if (isTestDepositRecord(record)) {
        const isMockInProdOrStaging =
          (record.provider === 'mock' || depositProvenance === FINANCIAL_PROVENANCE.MOCK) &&
          whNodeEnv === 'production';
        const isStagingRazorpayValid =
          whIsStaging &&
          whTestAllowed &&
          isRazorpayTestMode(process.env) &&
          record.provider === 'razorpay' &&
          !isMockInProdOrStaging;
        if (whIsProd || isMockInProdOrStaging || (whIsStaging && !isStagingRazorpayValid)) {
          return rejectWebhookRecord({
            record,
            errorCategory: 'PRODUCTION_TEST_BLOCKED',
            reason: 'Test or mock deposits cannot be credited in production',
            markFailed: false,
          });
        }
      }
      if (
        record.provider &&
        String(record.provider).toLowerCase() !== String(provider).toLowerCase() &&
        !(process.env.NODE_ENV !== 'production' && record.provider === 'mock')
      ) {
        return rejectWebhookRecord({
          record,
          errorCategory: 'PROVIDER_MISMATCH',
          reason: `Provider mismatch in webhook event: expected ${record.provider}, received ${provider}`,
        });
      }
    }

    if (record.paymentId && paymentId && String(record.paymentId) !== String(paymentId)) {
      return rejectWebhookRecord({
        record,
        errorCategory: 'PAYMENT_ID_MISMATCH',
        reason: 'Payment ID mismatch with existing order record',
      });
    }

    const expectedCurrency = String(record.currency || 'INR').toUpperCase();
    const eventCurrency = String(paymentEntity?.currency || orderEntity?.currency || '').toUpperCase();
    if (!eventCurrency || expectedCurrency !== eventCurrency) {
      return rejectWebhookRecord({
        record,
        errorCategory: 'CURRENCY_MISMATCH',
        reason: `Currency mismatch in webhook event: expected ${expectedCurrency}, received ${eventCurrency || 'MISSING'}`,
      });
    }

    const eventAmountPaise = paymentEntity?.amount ?? orderEntity?.amount;
    const expectedAmountPaise = record.amountInPaise ?? Math.round(Number(record.amount) * 100);
    if (
      eventAmountPaise === undefined ||
      eventAmountPaise === null ||
      !Number.isFinite(Number(eventAmountPaise)) ||
      Number(eventAmountPaise) !== expectedAmountPaise
    ) {
      return rejectWebhookRecord({
        record,
        errorCategory: 'AMOUNT_MISMATCH',
        reason: `Amount mismatch in webhook event: expected ${expectedAmountPaise} paise, received ${eventAmountPaise} paise`,
      });
    }

    const notesUserId = paymentEntity?.notes?.userId || orderEntity?.notes?.userId;
    if (notesUserId && String(notesUserId) !== String(record.user)) {
      return rejectWebhookRecord({
        record,
        errorCategory: 'USER_MISMATCH',
        reason: 'User mismatch in webhook event notes',
      });
    }

    return null;
  };

  const resolveAndVerifyWebhookCaptureEvidence = async ({ record, kind, candidatePaymentId }) => {
    const { isProduction: whProd } = resolveDeploymentEnv(process.env);
    const expectedAmountPaise = record.amountInPaise ?? Math.round(Number(record.amount) * 100);
    const expectedCurrency = String(record.currency || 'INR').toUpperCase();
    const recordProvider = String(record.provider || record.gateway || '').toLowerCase();

    if (
      process.env.NODE_ENV !== 'production' &&
      (recordProvider === 'mock' || recordProvider === 'dev_simulation')
    ) {
      return {
        ok: true,
        paymentId: candidatePaymentId || '',
        evidence: {
          verified: true,
          paymentId: candidatePaymentId || '',
          orderId,
          amount: expectedAmountPaise,
          currency: expectedCurrency,
          status: 'captured',
        },
      };
    }

    const markRetryableGatewayError = async (category, message) => {
      if (eventId) {
        await WebhookEvent.updateOne(
          { provider, eventId },
          {
            $set: {
              status: 'failed',
              failedAt: new Date(),
              lastErrorCategory: category,
              lastErrorMessage: message,
            },
          }
        );
      }
      return {
        ok: false,
        response: {
          status: 'gateway_pending',
          eventId,
          orderId,
          eventType,
          retryable: true,
          reason: message,
        },
      };
    };

    const quarantineWebhookAnomaly = async (category, message) => {
      if (eventId) {
        await WebhookEvent.updateOne(
          { provider, eventId },
          {
            $set: {
              status: 'quarantined',
              orderId: orderId || '',
              paymentId: candidatePaymentId || '',
              lastErrorCategory: category,
              lastErrorMessage: message,
              'metadata.requiresManualReview': true,
              'metadata.quarantinedAt': new Date(),
            },
          }
        );
      }
      if (kind === 'deposit' && record?._id) {
        await safeUpdateDepositMetadata(record._id, record, {
          'metadata.reconciliationRequiresManualReview': true,
          'metadata.quarantineReason': category,
          'metadata.quarantinedAt': new Date(),
        });
      }
      try {
        await dispatchQuarantineAlert({
          withdrawal: {
            _id: record?._id || eventId,
            withdrawalReference: record?.depositReference || record?.orderId || `WEBHOOK-${eventId}`,
            amount: record?.amount || 0,
            currency: expectedCurrency,
            status: record?.status || 'quarantined',
            user: record?.user,
            metadata: record?.metadata || {},
          },
          reason: message,
        });
      } catch (_) {}

      return {
        ok: false,
        response: {
          status: 'quarantined',
          eventId,
          orderId,
          eventType,
          reason: message,
        },
      };
    };

    if (!candidatePaymentId) {
      if (eventType !== 'order.paid') {
        return {
          ok: false,
          response: await rejectWebhookRecord({
            record,
            errorCategory: 'PAYMENT_ID_MISSING',
            reason: 'Payment ID is missing in captured webhook event',
          }),
        };
      }

      if (!isRazorpayConfigured() && process.env.NODE_ENV !== 'production') {
        return quarantineWebhookAnomaly(
          'ORDER_PAID_MISSING_PAYMENT_ID',
          `order.paid webhook for order ${orderId} lacked paymentId and gateway client is unconfigured; quarantined`
        );
      }

      const resolved = await resolveCapturedPaymentForRazorpayOrder({
        razorpay: getRazorpayInstance(),
        orderId,
        expectedAmountPaise,
        expectedCurrency,
        expectedUserId: record.user,
        requireLiveMode: whProd,
      });

      if (resolved.status === 'gateway_timeout' || resolved.status === 'gateway_error') {
        return markRetryableGatewayError('GATEWAY_LOOKUP_FAILED', resolved.reason);
      }
      if (resolved.status !== 'captured' || !resolved.payment?.id) {
        return quarantineWebhookAnomaly(
          `ORDER_PAID_${String(resolved.status || 'UNVERIFIED').toUpperCase()}`,
          resolved.reason || `order.paid could not verify a single captured payment for order ${orderId}`
        );
      }

      const verifiedPid = String(resolved.payment.id).trim();
      return {
        ok: true,
        paymentId: verifiedPid,
        evidence: {
          verified: true,
          paymentId: verifiedPid,
          orderId,
          amount: Number(resolved.payment.amount),
          currency: String(resolved.payment.currency || expectedCurrency).toUpperCase(),
          status: 'captured',
          raw: resolved.payment,
        },
      };
    }

    if (isRazorpayConfigured() || whProd) {
      try {
        const evidence = await verifyRazorpayCapturedPaymentEvidence({
          razorpay: getRazorpayInstance(),
          orderId,
          paymentId: candidatePaymentId,
          expectedAmountPaise,
          expectedCurrency,
          expectedUserId: record.user,
          requireLiveMode: whProd,
        });
        return {
          ok: true,
          paymentId: evidence.paymentId,
          evidence,
        };
      } catch (err) {
        if (err.isGatewayError || err.isTimeout) {
          return markRetryableGatewayError(err.code || 'GATEWAY_VERIFICATION_FAILED', err.message);
        }
        return quarantineWebhookAnomaly(err.code || 'GATEWAY_CAPTURE_REJECTED', err.message);
      }
    }

    // Offline unit-test mode without Razorpay API credentials: require cryptographic signature + captured fields
    const payloadStatus = String(paymentEntity?.status || '').trim().toLowerCase();
    if (eventType === 'order.paid' && payloadStatus && payloadStatus !== 'captured') {
      return quarantineWebhookAnomaly(
        'UNCAPTURED_ORDER_PAID_WEBHOOK',
        `order.paid webhook payment status is "${paymentEntity.status}", not captured`
      );
    }

    return {
      ok: true,
      paymentId: String(candidatePaymentId).trim(),
      evidence: {
        verified: true,
        paymentId: String(candidatePaymentId).trim(),
        orderId,
        amount: expectedAmountPaise,
        currency: expectedCurrency,
        status: 'captured',
      },
    };
  };

  try {
    let result = null;

    if (eventType === 'payment.captured' || eventType === 'order.paid') {
      if (!orderId) {
        if (eventId) {
          await WebhookEvent.updateOne(
            { provider, eventId },
            {
              $set: {
                status: 'quarantined',
                lastErrorCategory: 'ORDER_ID_ABSENT',
                lastErrorMessage: 'Captured/paid webhook arrived without orderId; quarantined for review',
                'metadata.requiresManualReview': true,
                'metadata.quarantinedAt': new Date(),
              },
            }
          );
        }
        return { status: 'quarantined', reason: 'Order ID absent in webhook event' };
      }

      // A. Check for Plan Purchase record (Payment model)
      const paymentQuery = Payment.findOne({ orderId });
      const payment =
        typeof paymentQuery?.populate === 'function'
          ? await paymentQuery.populate('plan')
          : await paymentQuery;
      if (payment) {
        // Plan purchases must NEVER credit a wallet
        if (payment.userPlan) {
          result = { status: 'already_processed', orderId, eventType, type: 'plan_purchase' };
        } else {
          const validationRejection = await validateWebhookEntityForRecord({
            record: payment,
            kind: 'payment',
          });
          if (validationRejection) {
            return validationRejection;
          }

          const gwCheck = await resolveAndVerifyWebhookCaptureEvidence({
            record: payment,
            kind: 'payment',
            candidatePaymentId: paymentId,
          });
          if (!gwCheck.ok) {
            return gwCheck.response;
          }

          await activatePlanForPayment(payment, gwCheck.paymentId, '');
          result = { status: 'processed', orderId, eventType, type: 'plan_purchase' };
        }

        if (eventId) {
          await WebhookEvent.updateOne(
            { provider, eventId },
            {
              $set: {
                status: 'processed',
                processedAt: new Date(),
                resourceType: 'plan_purchase',
                resourceReference: payment.orderId,
                orderId: payment.orderId,
                paymentId: payment.paymentId || paymentId || '',
              },
            }
          );
        }
        return result;
      }

      // B. Check for Wallet Deposit record (Deposit model)
      const deposit = await Deposit.findOne({ orderId });
      if (deposit) {
        // Wallet deposits must NEVER activate a plan or touch UserPlan

        // Idempotency: if already completed, check if transaction ledger entry exists
        if (deposit.status === 'completed') {
          const existingTx = await Transaction.findOne({ reference: deposit.depositReference });
          const missingPid = deposit.provider === 'razorpay' && !String(deposit.paymentId || '').trim();
          if (existingTx && !missingPid) {
            result = {
              status: 'already_processed',
              orderId,
              eventType,
              type: 'wallet_deposit',
              depositReference: deposit.depositReference,
            };
          } else {
            // Missing ledger OR completed Razorpay deposit missing paymentId -> delegate to hardened reconcileDepositRecord.
            // Never swallow reconciliation errors as already_processed: propagate transient DB/gateway failures so event retries safely.
            const reconcileRes = await reconcileDepositRecord(deposit.depositReference);

            if (reconcileRes?.quarantined || reconcileRes?.status === 'uncertain') {
              if (eventId) {
                await WebhookEvent.updateOne(
                  { provider, eventId },
                  {
                    $set: {
                      status: 'quarantined',
                      resourceType: 'wallet_deposit',
                      resourceReference: deposit.depositReference,
                      orderId,
                      paymentId: paymentId || '',
                      lastErrorCategory: 'DEPOSIT_ANOMALY_QUARANTINED',
                      lastErrorMessage: reconcileRes.message || 'Deposit inconsistency quarantined',
                      'metadata.requiresManualReview': true,
                      'metadata.quarantinedAt': new Date(),
                    },
                  }
                );
              }
              return {
                status: 'quarantined',
                orderId,
                eventType,
                type: 'wallet_deposit',
                depositReference: deposit.depositReference,
                reason: reconcileRes.message,
              };
            }

            const isNewlyCredited =
              reconcileRes?.status === 'recovered' &&
              String(reconcileRes?.message || '').includes('successfully completed');

            result = {
              status: isNewlyCredited ? 'processed' : 'already_processed',
              orderId,
              eventType,
              type: 'wallet_deposit',
              depositReference: deposit.depositReference,
            };
          }

          if (eventId) {
            await WebhookEvent.updateOne(
              { provider, eventId },
              {
                $set: {
                  status: 'processed',
                  processedAt: new Date(),
                  resourceType: 'wallet_deposit',
                  resourceReference: deposit.depositReference,
                  orderId,
                  paymentId: deposit.paymentId || paymentId || '',
                },
              }
            );
          }
          return result;
        }

        const validationRejection = await validateWebhookEntityForRecord({
          record: deposit,
          kind: 'deposit',
        });
        if (validationRejection) {
          return validationRejection;
        }

        // Handle late capture webhook for cancelled or failed deposit safely without auto-credit
        if (deposit.status === 'cancelled' || deposit.status === 'failed') {
          deposit.metadata = {
            ...deposit.metadata,
            reconciliationRequiresManualReview: true,
            lateWebhookCapturedAfterTermination: true,
            lateWebhookEventId: eventId || undefined,
            lateWebhookPaymentId: paymentId || undefined,
            lateWebhookReceivedAt: new Date(),
          };
          if (typeof deposit.save === 'function') {
            await deposit.save();
          }
          if (typeof Deposit.updateOne === 'function') {
            try {
              await Deposit.updateOne(
                { _id: deposit._id },
                {
                  $set: {
                    'metadata.reconciliationRequiresManualReview': true,
                    'metadata.lateWebhookCapturedAfterTermination': true,
                    'metadata.lateWebhookEventId': eventId || undefined,
                    'metadata.lateWebhookPaymentId': paymentId || undefined,
                    'metadata.lateWebhookReceivedAt': new Date(),
                  },
                }
              );
            } catch (_) {}
          }

          if (eventId) {
            await WebhookEvent.updateOne(
              { provider, eventId },
              {
                $set: {
                  status: 'quarantined',
                  resourceType: 'wallet_deposit',
                  resourceReference: deposit.depositReference,
                  orderId,
                  paymentId: paymentId || '',
                  lastErrorCategory: 'LATE_CAPTURE_ON_TERMINATED_DEPOSIT',
                  lastErrorMessage: `Received ${eventType} webhook for ${deposit.status} deposit ${deposit.depositReference}; quarantined without automatic wallet credit.`,
                  'metadata.requiresManualReview': true,
                  'metadata.quarantinedAt': new Date(),
                },
              }
            );
          }

          try {
            await dispatchQuarantineAlert({
              withdrawal: {
                _id: deposit._id,
                withdrawalReference: deposit.depositReference,
                amount: deposit.amount,
                currency: deposit.currency || 'INR',
                status: deposit.status,
                user: deposit.user,
                metadata: deposit.metadata,
              },
              reason: `Late ${eventType} webhook received for ${deposit.status} deposit ${deposit.depositReference} (paymentId=${paymentId || 'N/A'}). Wallet was NOT credited.`,
            });
          } catch (_) {}

          return {
            status: 'quarantined',
            orderId,
            eventType,
            type: 'wallet_deposit',
            depositReference: deposit.depositReference,
            reason: `Deposit is ${deposit.status}; late captured payment quarantined without crediting wallet`,
          };
        }

        const gwCheck = await resolveAndVerifyWebhookCaptureEvidence({
          record: deposit,
          kind: 'deposit',
          candidatePaymentId: paymentId || deposit.paymentId,
        });
        if (!gwCheck.ok) {
          return gwCheck.response;
        }

        const effectivePid = gwCheck.paymentId || paymentId || deposit.paymentId;

        // Reject duplicate paymentId if already linked to another deposit or payment
        if (effectivePid) {
          const dupPaymentDeposit = await Deposit.findOne({
            paymentId: String(effectivePid).trim(),
            _id: { $ne: deposit._id },
          });
          if (dupPaymentDeposit && String(dupPaymentDeposit._id) !== String(deposit._id)) {
            return rejectWebhookRecord({
              record: deposit,
              errorCategory: 'DUPLICATE_PAYMENT_ID',
              reason: `Duplicate payment ID ${effectivePid}: already linked to deposit ${dupPaymentDeposit.depositReference}`,
              markFailed: false,
            });
          }
        }

        // Execute atomic single-winner deposit credit with verified gateway evidence
        let creditResult;
        try {
          creditResult = await processDepositCredit({
            deposit,
            paymentId: effectivePid,
            effectiveOrderId: orderId,
            gatewayPaymentEvidence: gwCheck.evidence,
          });
        } catch (creditErr) {
          if (creditErr?.statusCode === 409) {
            return rejectWebhookRecord({
              record: deposit,
              errorCategory: 'DUPLICATE_PAYMENT_ID',
              reason: creditErr.message,
              markFailed: false,
            });
          }
          if (creditErr?.isGatewayError || creditErr?.isTimeout) {
            if (eventId) {
              await WebhookEvent.updateOne(
                { provider, eventId },
                {
                  $set: {
                    status: 'failed',
                    failedAt: new Date(),
                    lastErrorCategory: creditErr.code || 'GATEWAY_VERIFICATION_FAILED',
                    lastErrorMessage: creditErr.message,
                  },
                }
              );
            }
            return {
              status: 'gateway_pending',
              eventId,
              orderId,
              eventType,
              retryable: true,
              reason: creditErr.message,
            };
          }
          throw creditErr;
        }

        if (eventId) {
          await WebhookEvent.updateOne(
            { provider, eventId },
            {
              $set: {
                status: 'processed',
                processedAt: new Date(),
                resourceType: 'wallet_deposit',
                resourceReference: deposit.depositReference,
                orderId,
                paymentId: effectivePid || '',
              },
            }
          );
        }

        return {
          status: creditResult.isAlreadyVerified ? 'already_processed' : 'processed',
          orderId,
          eventType,
          type: 'wallet_deposit',
          depositReference: deposit.depositReference,
        };
      }

      if (eventId) {
        await WebhookEvent.updateOne(
          { provider, eventId },
          {
            $set: {
              status: 'failed',
              failedAt: new Date(),
              lastErrorCategory: 'ORDER_NOT_FOUND',
              lastErrorMessage: `Payment or deposit record not found for order ${orderId}; awaiting order persistence`,
            },
          }
        );
      }
      return {
        status: 'order_pending',
        orderId,
        eventType,
        retryable: true,
        reason: `Payment or deposit record not found for order ${orderId}`,
      };
    }

    // 4. Handle payment failure event
    if (eventType === 'payment.failed') {
      const paymentEntity = event?.payload?.payment?.entity;
      const orderId = paymentEntity?.order_id;

      if (orderId) {
        // Check Plan Purchase
        const payment = await Payment.findOne({ orderId });
        if (payment && payment.status !== 'captured') {
          payment.status = 'failed';
          payment.metadata = {
            ...payment.metadata,
            errorCode: paymentEntity?.error_code,
            errorDescription: paymentEntity?.error_description,
            failedAt: new Date(),
          };
          await payment.save();

          if (eventId) {
            await WebhookEvent.updateOne(
              { provider, eventId },
              {
                $set: {
                  status: 'processed',
                  processedAt: new Date(),
                  resourceType: 'plan_purchase',
                  resourceReference: payment.orderId,
                },
              }
            );
          }
          return { status: 'processed', orderId, eventType, type: 'plan_purchase' };
        }

        // Check Wallet Deposit
        const deposit = await Deposit.findOne({ orderId });
        if (deposit) {
          if (['created', 'pending'].includes(deposit.status)) {
            deposit.status = 'failed';
            deposit.failureReason = paymentEntity?.error_description || 'Payment failed at gateway';
            deposit.metadata = {
              ...deposit.metadata,
              errorCode: paymentEntity?.error_code,
              errorDescription: paymentEntity?.error_description,
              failedAt: new Date(),
            };
            await deposit.save();
          }

          if (eventId) {
            await WebhookEvent.updateOne(
              { provider, eventId },
              {
                $set: {
                  status: 'processed',
                  processedAt: new Date(),
                  resourceType: 'wallet_deposit',
                  resourceReference: deposit.depositReference,
                },
              }
            );
          }
          return { status: 'processed', orderId, eventType, type: 'wallet_deposit' };
        }
      }

      if (eventId) {
        await WebhookEvent.updateOne(
          { provider, eventId },
          {
            $set: {
              status: 'processed',
              processedAt: new Date(),
            },
          }
        );
      }
      return { status: 'processed', eventType };
    }

    // 5. Handle Razorpay refund webhooks (payment.refunded, refund.created, refund.processed, refund.failed)
    // Safe quarantine + impact detection + alert without automatic negative wallet balances,
    // balance clawbacks, or cancelling existing obligations without reviewed accounting policy.
    if (['payment.refunded', 'refund.created', 'refund.processed', 'refund.failed'].includes(eventType)) {
      const refundEntity = event?.payload?.refund?.entity;
      const refundId = refundEntity?.id ? String(refundEntity.id).trim() : '';
      const refundPaymentId = String(refundEntity?.payment_id || paymentEntity?.id || '').trim();
      const refundOrderId = String(paymentEntity?.order_id || refundEntity?.notes?.order_id || '').trim();
      const refundStatusRaw = String(
        refundEntity?.status || (eventType === 'payment.refunded' ? 'processed' : '')
      )
        .trim()
        .toLowerCase();
      const refundAmountPaise =
        refundEntity?.amount !== undefined && refundEntity?.amount !== null
          ? Number(refundEntity.amount)
          : Number(paymentEntity?.amount_refunded ?? 0);
      const totalRefundedPaise = Number(paymentEntity?.amount_refunded ?? refundAmountPaise ?? 0);

      if (!refundPaymentId && !refundOrderId) {
        if (eventId) {
          await WebhookEvent.updateOne(
            { provider, eventId },
            {
              $set: {
                status: 'quarantined',
                lastErrorCategory: 'REFUND_IDENTIFIERS_MISSING',
                lastErrorMessage: `Refund webhook ${eventType} missing both paymentId and orderId`,
                'metadata.requiresManualReview': true,
                'metadata.quarantinedAt': new Date(),
              },
            }
          );
        }
        return { status: 'quarantined', eventId, eventType, reason: 'Missing paymentId and orderId on refund event' };
      }

      if (eventType.startsWith('refund.') && !refundId) {
        if (eventId) {
          await WebhookEvent.updateOne(
            { provider, eventId },
            {
              $set: {
                status: 'quarantined',
                orderId: refundOrderId,
                paymentId: refundPaymentId,
                lastErrorCategory: 'REFUND_ID_MISSING',
                lastErrorMessage: `Refund webhook ${eventType} missing refund.entity.id`,
                'metadata.requiresManualReview': true,
                'metadata.quarantinedAt': new Date(),
              },
            }
          );
        }
        return { status: 'quarantined', eventId, eventType, reason: 'Missing refund ID on refund event' };
      }

      // Optional gateway verification when Razorpay credentials are active
      if ((isRazorpayConfigured() || resolveDeploymentEnv(process.env).isProduction) && refundPaymentId) {
        const razorpay = getRazorpayInstance();
        if (razorpay?.payments?.fetch) {
          try {
            const livePayment = await runGatewayWithTimeout(
              razorpay.payments.fetch(refundPaymentId),
              8000,
              'Razorpay refund payment lookup'
            );
            if (livePayment && Number(livePayment.amount_refunded || 0) === 0 && eventType !== 'refund.failed') {
              if (eventId) {
                await WebhookEvent.updateOne(
                  { provider, eventId },
                  {
                    $set: {
                      status: 'quarantined',
                      orderId: refundOrderId,
                      paymentId: refundPaymentId,
                      lastErrorCategory: 'REFUND_GATEWAY_STATE_MISMATCH',
                      lastErrorMessage: `Gateway reports amount_refunded=0 for ${eventType} on ${refundPaymentId}`,
                      'metadata.requiresManualReview': true,
                      'metadata.quarantinedAt': new Date(),
                    },
                  }
                );
              }
              return {
                status: 'quarantined',
                eventId,
                eventType,
                reason: 'Gateway payment does not reflect refunded amount',
              };
            }
          } catch (err) {
            if (eventId) {
              await WebhookEvent.updateOne(
                { provider, eventId },
                {
                  $set: {
                    status: 'failed',
                    failedAt: new Date(),
                    lastErrorCategory: 'GATEWAY_REFUND_VERIFY_ERROR',
                    lastErrorMessage: err.message,
                  },
                }
              );
            }
            return {
              status: 'gateway_pending',
              eventId,
              eventType,
              retryable: true,
              reason: err.message,
            };
          }
        }
      }

      // Locate affected Deposit or Payment
      const deposit =
        (refundPaymentId && (await Deposit.findOne({ paymentId: refundPaymentId }))) ||
        (refundOrderId && (await Deposit.findOne({ orderId: refundOrderId }))) ||
        null;

      const paymentQuery =
        !deposit &&
        ((refundPaymentId && Payment.findOne({ paymentId: refundPaymentId })) ||
          (refundOrderId && Payment.findOne({ orderId: refundOrderId })));
      const payment = paymentQuery
        ? typeof paymentQuery?.populate === 'function'
          ? await paymentQuery.populate('plan')
          : await paymentQuery
        : null;

      const targetRecord = deposit || payment;
      if (!targetRecord) {
        if (eventId) {
          await WebhookEvent.updateOne(
            { provider, eventId },
            {
              $set: {
                status: 'quarantined',
                orderId: refundOrderId,
                paymentId: refundPaymentId,
                lastErrorCategory: 'REFUND_TARGET_NOT_FOUND',
                lastErrorMessage: `Refund webhook ${eventType} could not be matched to any deposit or payment`,
                'metadata.requiresManualReview': true,
                'metadata.quarantinedAt': new Date(),
              },
            }
          );
        }
        return {
          status: 'quarantined',
          eventId,
          eventType,
          reason: 'Refund target deposit or payment not found',
        };
      }

      const dedupKey = refundId || `${eventType}:${refundPaymentId}:${totalRefundedPaise}`;
      const existingRefundIds = Array.isArray(targetRecord.metadata?.refundIds)
        ? targetRecord.metadata.refundIds
        : [];
      if (eventType !== 'refund.failed' && existingRefundIds.includes(dedupKey)) {
        if (eventId) {
          await WebhookEvent.updateOne(
            { provider, eventId },
            {
              $set: {
                status: 'processed',
                processedAt: new Date(),
                resourceType: deposit ? 'wallet_deposit' : 'plan_purchase',
                resourceReference: deposit ? deposit.depositReference : payment.orderId,
                orderId: refundOrderId || targetRecord.orderId || '',
                paymentId: refundPaymentId,
              },
            }
          );
        }
        return {
          status: 'already_processed',
          eventId,
          eventType,
          refundId: dedupKey,
          type: deposit ? 'wallet_deposit' : 'plan_purchase',
        };
      }

      const expectedTotalPaise =
        targetRecord.amountInPaise ?? Math.round(Number(targetRecord.amount || 0) * 100);
      const effectiveRefundPaise = totalRefundedPaise || refundAmountPaise || 0;
      const refundType =
        eventType === 'refund.failed'
          ? 'failed'
          : effectiveRefundPaise > 0 && effectiveRefundPaise < expectedTotalPaise
            ? 'partial'
            : 'full';

      if (eventType === 'refund.failed') {
        const failedMeta = {
          ...(targetRecord.metadata || {}),
          lastRefundFailure: {
            refundId: refundId || null,
            eventId,
            amountPaise: refundAmountPaise,
            reason: refundEntity?.error_reason || refundStatusRaw || 'refund_failed',
            recordedAt: new Date(),
          },
        };
        if (deposit) {
          await safeUpdateDepositMetadata(deposit._id, deposit, {
            'metadata.lastRefundFailure': failedMeta.lastRefundFailure,
          });
        } else if (payment) {
          payment.metadata = failedMeta;
          if (typeof payment.save === 'function') await payment.save();
        }
        if (eventId) {
          await WebhookEvent.updateOne(
            { provider, eventId },
            {
              $set: {
                status: 'processed',
                processedAt: new Date(),
                resourceType: deposit ? 'wallet_deposit' : 'plan_purchase',
                resourceReference: deposit ? deposit.depositReference : payment.orderId,
                orderId: refundOrderId || targetRecord.orderId || '',
                paymentId: refundPaymentId,
              },
            }
          );
        }
        return {
          status: 'processed',
          eventId,
          eventType,
          refundType: 'failed',
          reason: 'Refund failure recorded without altering ledger',
        };
      }

      // Detect impacted downstream entities without mutating customer balances or plans
      let linkedTransaction = null;
      let linkedWallet = null;
      let linkedUserPlan = null;
      let linkedReferralReward = null;

      if (deposit) {
        if (typeof Transaction.findOne === 'function') {
          linkedTransaction = await Transaction.findOne({ reference: deposit.depositReference });
        }
        if (typeof Wallet.findOne === 'function') {
          linkedWallet = await Wallet.findOne({ user: deposit.user });
        }
      } else if (payment) {
        if (payment.userPlan && typeof UserPlan.findById === 'function') {
          linkedUserPlan = await UserPlan.findById(payment.userPlan);
        }
        if (typeof ReferralReward.findOne === 'function') {
          linkedReferralReward = await ReferralReward.findOne({ qualifyingPayment: payment._id });
        }
      }

      const refundAuditEntry = {
        refundId: dedupKey,
        eventId,
        eventType,
        refundType,
        refundStatus: refundStatusRaw || 'processed',
        refundAmountPaise,
        totalRefundedPaise: effectiveRefundPaise,
        paymentId: refundPaymentId,
        recordedAt: new Date(),
      };

      const impactSummary = {
        resourceType: deposit ? 'wallet_deposit' : 'plan_purchase',
        reference: deposit ? deposit.depositReference : payment.orderId,
        refundType,
        refundAmountPaise,
        totalRefundedPaise: effectiveRefundPaise,
        wasCompletedOrCredited: deposit
          ? ['completed', 'COMPLETED'].includes(deposit.status) || Boolean(linkedTransaction)
          : Boolean(payment.userPlan || payment.status === 'captured'),
        affectedTransactionId: linkedTransaction?._id ? String(linkedTransaction._id) : null,
        affectedWalletId: linkedWallet?._id ? String(linkedWallet._id) : null,
        affectedWalletBalanceSnapshot: linkedWallet?.balance ?? null,
        affectedUserPlanId: linkedUserPlan?._id ? String(linkedUserPlan._id) : payment?.userPlan ? String(payment.userPlan) : null,
        affectedReferralRewardId: linkedReferralReward?._id ? String(linkedReferralReward._id) : null,
      };

      const nextRefundIds = [...existingRefundIds, dedupKey];
      const existingRefundEvents = Array.isArray(targetRecord.metadata?.refundEvents)
        ? targetRecord.metadata.refundEvents
        : [];
      const nextRefundEvents = [...existingRefundEvents, refundAuditEntry];

      if (deposit) {
        await safeUpdateDepositMetadata(deposit._id, deposit, {
          'metadata.reconciliationRequiresManualReview': true,
          'metadata.refundRequiresManualReview': true,
          'metadata.quarantineReason': `GATEWAY_${refundType.toUpperCase()}_REFUND`,
          'metadata.refundStatus': refundType,
          'metadata.refundedAmountPaise': effectiveRefundPaise,
          'metadata.refundIds': nextRefundIds,
          'metadata.refundEvents': nextRefundEvents,
          'metadata.refundImpactSummary': impactSummary,
          'metadata.quarantinedAt': new Date(),
        });
      } else if (payment) {
        payment.metadata = {
          ...(payment.metadata || {}),
          reconciliationRequiresManualReview: true,
          refundRequiresManualReview: true,
          quarantineReason: `GATEWAY_${refundType.toUpperCase()}_REFUND`,
          refundStatus: refundType,
          refundedAmountPaise: effectiveRefundPaise,
          refundIds: nextRefundIds,
          refundEvents: nextRefundEvents,
          refundImpactSummary: impactSummary,
          quarantinedAt: new Date(),
        };
        if (typeof payment.save === 'function') {
          await payment.save();
        }
      }

      await dispatchQuarantineAlert({
        withdrawal: {
          _id: targetRecord._id,
          withdrawalReference: deposit ? deposit.depositReference : payment.orderId,
          amount: targetRecord.amount,
          currency: targetRecord.currency || 'INR',
          status: targetRecord.status,
          user: targetRecord.user,
          metadata: targetRecord.metadata,
        },
        reason: `${refundType.toUpperCase()} refund webhook (${eventType}, refundId=${dedupKey}) received. Quarantined for manual accounting reconciliation; wallet/obligations were NOT automatically modified.`,
      });

      await persistAuditLog({
        entityType: deposit ? 'Deposit' : 'Payment',
        entityId: targetRecord._id,
        operationReference: deposit ? deposit.depositReference : payment.orderId,
        action: deposit ? 'WEBHOOK_REFUND_QUARANTINE' : 'PAYMENT_REFUND_QUARANTINE',
        performedBy: targetRecord.user,
        decision: 'QUARANTINE_REFUND',
        reason: `Gateway ${refundType} refund ${dedupKey} quarantined via ${eventType} without balance clawback`,
        stateBefore: { status: targetRecord.status, walletBalance: linkedWallet?.balance ?? null },
        stateAfter: { status: targetRecord.status, quarantined: true, impactSummary },
      });

      if (eventId) {
        await WebhookEvent.updateOne(
          { provider, eventId },
          {
            $set: {
              status: 'quarantined',
              resourceType: deposit ? 'wallet_deposit' : 'plan_purchase',
              resourceReference: deposit ? deposit.depositReference : payment.orderId,
              orderId: refundOrderId || targetRecord.orderId || '',
              paymentId: refundPaymentId,
              lastErrorCategory: `GATEWAY_${refundType.toUpperCase()}_REFUND_QUARANTINED`,
              lastErrorMessage: `Refund (${refundType}) requires manual accounting review`,
              'metadata.requiresManualReview': true,
              'metadata.refundType': refundType,
              'metadata.refundId': dedupKey,
              'metadata.impactSummary': impactSummary,
              'metadata.quarantinedAt': new Date(),
            },
          }
        );
      }

      return {
        status: 'quarantined',
        eventId,
        eventType,
        refundId: dedupKey,
        refundType,
        type: deposit ? 'wallet_deposit' : 'plan_purchase',
        impactSummary,
        reason: 'Refund detected and quarantined for manual accounting review without altering customer balance',
      };
    }

    // 6. Unknown / unsupported webhook events must be quarantined for manual review
    // rather than silently marked resolved.
    if (eventId) {
      await WebhookEvent.updateOne(
        { provider, eventId },
        {
          $set: {
            status: 'quarantined',
            orderId: orderId || '',
            paymentId: paymentId || '',
            lastErrorCategory: 'UNSUPPORTED_WEBHOOK_EVENT_TYPE',
            lastErrorMessage: `Unsupported webhook event type "${eventType || 'unknown'}" requires reconciliation`,
            'metadata.requiresManualReview': true,
            'metadata.quarantinedAt': new Date(),
          },
        }
      );
    }
    try {
      await dispatchQuarantineAlert({
        withdrawal: {
          _id: eventDoc?._id || eventId,
          withdrawalReference: `WEBHOOK-${eventId}`,
          amount: eventDoc?.metadata?.amount || 0,
          currency: eventDoc?.metadata?.currency || 'INR',
          status: 'quarantined',
          metadata: eventDoc?.metadata || {},
        },
        reason: `Unsupported webhook event type "${eventType || 'unknown'}" quarantined for manual review`,
      });
    } catch (_) {}

    return {
      status: 'quarantined',
      eventId,
      eventType,
      reason: `Unsupported event type requires reconciliation: ${eventType || 'unknown'}`,
    };
  } catch (err) {
    if (eventId) {
      try {
        await WebhookEvent.updateOne(
          { provider, eventId },
          {
            $set: {
              status: 'failed',
              failedAt: new Date(),
              lastErrorCategory: err.name || 'PROCESSING_ERROR',
              lastErrorMessage: err.message,
            },
          }
        );
      } catch (_) {}
    }
    throw err;
  }
};

/**
 * Get payment order status and details by order ID
 *
 * @param {string} orderId
 * @param {string|mongoose.Types.ObjectId} userId
 * @returns {Promise<Payment>}
 */
export const getPaymentStatus = async (orderId, userId) => {
  const payment = await Payment.findOne({ orderId, user: userId })
    .populate('plan')
    .populate('userPlan');

  if (!payment) {
    const error = new Error('Payment record not found');
    error.statusCode = 404;
    throw error;
  }

  return payment;
};

/**
 * Fetch public payment configuration
 * Returns explicit isConfigured boolean and public Key ID (never secrets)
 * @returns {Object} Public configuration
 */
export const getPaymentConfig = () => {
  const integrityIndexesReady = isIntegrityIndexesReady();
  const financialOperationsFlagEnabled = isFinancialOperationsEnabled();
  const financialOperationsEnabled = financialOperationsFlagEnabled && integrityIndexesReady;

  const { isProduction, isStaging, razorpayTestModeAllowed } = resolveDeploymentEnv(process.env);
  const razorpayKeyMode = getRazorpayKeyMode(process.env);
  const credentialsPresent = isRazorpayConfigured();
  const keyModeCompatible = isProduction
    ? razorpayKeyMode === 'live'
    : isStaging
      ? razorpayTestModeAllowed && razorpayKeyMode === 'test'
      : credentialsPresent && razorpayKeyMode !== 'live';

  const gatewayAvailable = financialOperationsEnabled && credentialsPresent && keyModeCompatible;
  const walletAvailable = financialOperationsEnabled;
  const isConfigured = gatewayAvailable;

  let unavailableReason = null;
  let unavailableMessage = null;
  if (!integrityIndexesReady) {
    unavailableReason = 'INTEGRITY_INDEXES_MISSING';
    unavailableMessage = 'Payments are temporarily unavailable. Please try again later or contact support.';
  } else if (!financialOperationsFlagEnabled) {
    unavailableReason = 'FINANCIAL_OPERATIONS_DISABLED';
    unavailableMessage = 'Financial operations are currently paused pending operational activation.';
  } else if (!credentialsPresent) {
    unavailableReason = 'GATEWAY_UNCONFIGURED';
    unavailableMessage = 'Online UPI gateway is temporarily unavailable.';
  } else if (!keyModeCompatible) {
    unavailableReason = 'GATEWAY_MODE_MISMATCH';
    unavailableMessage =
      !isProduction && razorpayKeyMode === 'live'
        ? 'Live Razorpay keys are blocked in local development/sandbox mode. Configure Razorpay Test Mode (rzp_test_) credentials.'
        : 'Online UPI gateway configuration is unavailable for this deployment environment.';
  }

  return {
    isConfigured,
    gatewayAvailable,
    walletAvailable,
    financialOperationsEnabled,
    financialOperationsFlagEnabled,
    integrityIndexesReady,
    razorpayConfigured: credentialsPresent,
    unavailableReason,
    unavailableMessage,
    keyId: isConfigured && process.env.RAZORPAY_KEY_ID ? String(process.env.RAZORPAY_KEY_ID).trim() : '',
    currency: 'INR',
    isSandbox: Boolean(
      process.env.RAZORPAY_KEY_ID &&
        String(process.env.RAZORPAY_KEY_ID).trim().startsWith('rzp_test_')
    ),
  };
};

/**
 * Development-only test simulation for plan purchase and referral rewards.
 * Simulates a direct plan purchase (UPI) without invoking Razorpay Checkout or real APIs.
 *
 * @param {string|mongoose.Types.ObjectId} userId - Authenticated user ID
 * @param {Object} options
 * @param {string|mongoose.Types.ObjectId} options.planId - Target Plan ID
 * @param {'success'|'failure'} [options.outcome='success'] - Simulation outcome
 * @param {string} [options.idempotencyKey] - Optional idempotency key for deduplication
 * @returns {Promise<Object>}
 */
export const simulatePlanPurchaseDev = async (
  userId,
  { planId, outcome = 'success', idempotencyKey = null }
) => {
  if (!planId) {
    const error = new Error('Plan ID is required to simulate plan purchase');
    error.statusCode = 400;
    throw error;
  }

  if (outcome !== 'success' && outcome !== 'failure') {
    const error = new Error("Invalid outcome. Outcome must be 'success' or 'failure'");
    error.statusCode = 400;
    throw error;
  }

  // 1. Authoritative plan lookup strictly from MongoDB
  const plan = await Plan.findOne({ _id: planId, isActive: true });
  if (!plan) {
    const error = new Error('Plan not found or is currently inactive');
    error.statusCode = 404;
    throw error;
  }

  const trimmedKey =
    idempotencyKey && typeof idempotencyKey === 'string' ? idempotencyKey.trim() : null;

  // 2. Check duplicate simulation via idempotencyKey if provided
  if (trimmedKey) {
    const existingPayment = await Payment.findOne({
      user: userId,
      'metadata.devSimIdempotencyKey': trimmedKey,
    }).populate('plan');

    if (existingPayment) {
      let existingUserPlan = null;
      if (existingPayment.userPlan) {
        existingUserPlan = await UserPlan.findById(existingPayment.userPlan);
      }
      return {
        success: existingPayment.status === 'captured',
        simulated: true,
        isAlreadyProcessed: true,
        message: 'Simulation request already processed for this idempotency key',
        data: {
          payment: existingPayment,
          userPlan: existingUserPlan,
          referralReward: null,
        },
      };
    }
  }

  const now = Date.now();
  const rand = Math.random().toString(36).substring(2, 9);
  const orderId = `dev_sim_ord_${now}_${rand}`;
  const paymentId = `dev_sim_pay_${now}_${rand}`;
  const receipt = `rcpt_dev_sim_${now}_${Math.random().toString(36).substring(2, 8)}`;
  const amountInPaise = Math.round(plan.price * 100);

  // 3. Handle Failure Simulation Outcome
  if (outcome === 'failure') {
    const failedPayment = await Payment.create({
      user: userId,
      plan: plan._id,
      gateway: 'dev_simulation',
      orderId,
      paymentId,
      amount: plan.price,
      amountInPaise,
      currency: 'INR',
      receipt,
      status: 'failed',
      paymentMethod: 'dev_simulation',
      metadata: {
        isDevSimulation: true,
        devSimIdempotencyKey: trimmedKey || undefined,
        failureReason: 'Simulated payment failure by developer',
        simulatedAt: new Date(),
      },
    });

    return {
      success: false,
      simulated: true,
      message:
        'Payment simulation completed with failed outcome. No plan activated and no referral reward credited.',
      data: {
        payment: failedPayment,
        userPlan: null,
        referralReward: null,
      },
    };
  }

  // 4. Handle Success Simulation Outcome
  const payment = await Payment.create({
    user: userId,
    plan: plan._id,
    gateway: 'dev_simulation',
    orderId,
    amount: plan.price,
    amountInPaise,
    currency: 'INR',
    receipt,
    status: 'created',
    paymentMethod: 'dev_simulation',
    metadata: {
      isDevSimulation: true,
      devSimIdempotencyKey: trimmedKey || undefined,
      simulatedAt: new Date(),
    },
  });

  // Assign plan instance to reuse pre-loaded duration and tier properties
  payment.plan = plan;

  const signature = `dev_sim_sig_${Math.random().toString(36).substring(2, 15)}`;
  const activationResult = await activatePlanForPayment(payment, paymentId, signature);

  return {
    success: true,
    simulated: true,
    message: 'Payment simulation succeeded. Plan activated successfully.',
    data: {
      userPlan: activationResult.userPlan,
      payment: activationResult.payment,
      referralReward: activationResult.referralReward
        ? {
            ...activationResult.referralReward,
            amount:
              activationResult.referralReward.rewardAmount ||
              activationResult.referralReward.amount ||
              calculateReferralReward(plan.price) ||
              0,
            rewardAmount:
              activationResult.referralReward.rewardAmount ||
              activationResult.referralReward.amount ||
              calculateReferralReward(plan.price) ||
              0,
          }
        : null,
    },
  };
};

export default {
  createPaymentOrder,
  verifyPayment,
  activatePlanForPayment,
  handleWebhookEvent,
  getPaymentStatus,
  getPaymentConfig,
  simulatePlanPurchaseDev,
  isTestPaymentRecord,
};
