import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { Plan } from '../models/Plan.js';
import { UserPlan } from '../models/UserPlan.js';
import { Payment } from '../models/Payment.js';
import { Deposit } from '../models/Deposit.js';
import { Transaction } from '../models/Transaction.js';
import { WebhookEvent } from '../models/WebhookEvent.js';
import { processDepositCredit, reconcileDepositRecord } from './walletService.js';
import { dispatchQuarantineAlert } from '../utils/financialAlertService.js';
import { calculateDailyEarning } from '../utils/planCalculations.js';
import {
  processReferralRewardForPlanPurchase,
  calculateReferralReward,
} from './referralService.js';
import {
  getRazorpayInstance,
  isRazorpayConfigured,
  verifyPaymentSignature,
  verifyWebhookSignature,
} from '../config/razorpay.js';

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
export const createPaymentOrder = async (userId, planId) => {
  // 1. Enforce gateway configuration gating before any processing or DB mutations
  if (!isRazorpayConfigured()) {
    const error = new Error('Payment gateway is currently unconfigured or disabled');
    error.statusCode = 503;
    throw error;
  }

  const razorpay = getRazorpayInstance();
  if (!razorpay) {
    const error = new Error('Payment gateway client could not be initialized');
    error.statusCode = 503;
    throw error;
  }

  // 2. Validate plan ID format
  if (!mongoose.Types.ObjectId.isValid(planId)) {
    const error = new Error('Invalid plan ID format');
    error.statusCode = 400;
    throw error;
  }

  // 3. Fetch authoritative active plan from MongoDB (never trust client-supplied amounts)
  const plan = await Plan.findOne({ _id: planId, isActive: true });
  if (!plan) {
    const error = new Error('Plan not found or is currently inactive');
    error.statusCode = 404;
    throw error;
  }

  // 4. Convert INR price to paise accurately (1 INR = 100 paise)
  const amountInPaise = Math.round(plan.price * 100);
  const receipt = `rcpt_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;

  // 5. Create gateway order via Razorpay API
  let gatewayOrderId;
  try {
    const rzpOrder = await razorpay.orders.create({
      amount: amountInPaise,
      currency: 'INR',
      receipt,
      notes: {
        userId: userId.toString(),
        planId: plan._id.toString(),
        planName: plan.name,
      },
    });
    gatewayOrderId = rzpOrder.id;
  } catch (gatewayError) {
    console.error('[PaymentService] Razorpay order creation failed:', gatewayError.message);
    const error = new Error(`Payment gateway order creation failed: ${gatewayError.message}`);
    error.statusCode = 502;
    throw error;
  }

  // 6. Persist payment audit record with status 'created' ONLY after successful gateway order creation
  const payment = await Payment.create({
    user: userId,
    plan: plan._id,
    gateway: 'razorpay',
    orderId: gatewayOrderId,
    amount: plan.price,
    amountInPaise,
    currency: 'INR',
    receipt,
    status: 'created',
    paymentMethod: 'upi',
    metadata: {
      notes: {
        userId: userId.toString(),
        planId: plan._id.toString(),
        planName: plan.name,
      },
    },
  });

  return {
    orderId: payment.orderId,
    amount: payment.amount,
    amountInPaise: payment.amountInPaise,
    currency: payment.currency,
    keyId: isRazorpayConfigured() && process.env.RAZORPAY_KEY_ID ? String(process.env.RAZORPAY_KEY_ID).trim() : '',
    plan: {
      id: plan._id,
      name: plan.name,
      price: plan.price,
      durationDays: plan.durationDays,
      hashRate: plan.hashRate,
    },
  };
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

  // 5. Cryptographically verify payment signature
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

  // 6. Activate the plan atomically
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
      const dailySnapshot = calculateDailyEarning(plan.price, plan.dailyRoiRate);
      const planPayload = {
        user: payment.user,
        plan: plan._id,
        planName: plan.name,
        price: plan.price,
        durationDays: plan.durationDays,
        dailyRoiRate: plan.dailyRoiRate,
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
  payment.paymentId = paymentId || payment.paymentId;
  if (signature) {
    payment.signature = signature;
  }
  payment.status = 'captured';
  payment.userPlan = userPlan._id;
  payment.activatedAt = new Date();
  if (typeof payment.save === 'function') {
    await payment.save(sessionOpt);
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
      if (record.gateway && String(record.gateway).toLowerCase() !== String(provider).toLowerCase()) {
        return rejectWebhookRecord({
          record,
          errorCategory: 'PROVIDER_MISMATCH',
          reason: `Provider mismatch in webhook event: expected ${record.gateway}, received ${provider}`,
        });
      }
    } else if (kind === 'deposit') {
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
      if ((record.isTest === true || record.provider === 'mock') && process.env.NODE_ENV === 'production') {
        return rejectWebhookRecord({
          record,
          errorCategory: 'PRODUCTION_TEST_BLOCKED',
          reason: 'Test or mock deposits cannot be credited in production',
          markFailed: false,
        });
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

  try {
    let result = null;

    if (eventType === 'payment.captured' || eventType === 'order.paid') {
      if (!orderId) {
        if (eventId) {
          await WebhookEvent.updateOne(
            { provider, eventId },
            {
              $set: {
                status: 'processed',
                processedAt: new Date(),
                lastErrorCategory: 'ORDER_ID_ABSENT',
              },
            }
          );
        }
        return { status: 'ignored', reason: 'Order ID absent in webhook event' };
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

          await activatePlanForPayment(payment, paymentId, '');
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
                paymentId: paymentId || '',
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
          if (existingTx) {
            result = {
              status: 'already_processed',
              orderId,
              eventType,
              type: 'wallet_deposit',
              depositReference: deposit.depositReference,
            };
          } else {
            // Forward-recover missing ledger entry or credit uncredited wallet after previous failure
            let isNewlyCredited = false;
            try {
              const reconcileRes = await reconcileDepositRecord(deposit.depositReference);
              isNewlyCredited =
                reconcileRes?.status === 'recovered' &&
                String(reconcileRes?.message || '').includes('successfully completed');
            } catch (_) {}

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
                  paymentId: paymentId || '',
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

        // Reject duplicate paymentId if already linked to another deposit
        if (paymentId) {
          const dupPaymentDeposit = await Deposit.findOne({
            paymentId: String(paymentId).trim(),
            _id: { $ne: deposit._id },
          });
          if (dupPaymentDeposit && String(dupPaymentDeposit._id) !== String(deposit._id)) {
            return rejectWebhookRecord({
              record: deposit,
              errorCategory: 'DUPLICATE_PAYMENT_ID',
              reason: `Duplicate payment ID ${paymentId}: already linked to deposit ${dupPaymentDeposit.depositReference}`,
              markFailed: false,
            });
          }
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

        // Execute atomic single-winner deposit credit
        let creditResult;
        try {
          creditResult = await processDepositCredit({
            deposit,
            paymentId: paymentId || deposit.paymentId,
            effectiveOrderId: orderId,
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
                paymentId: paymentId || '',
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
    return { status: 'ignored', reason: `Unhandled event type: ${eventType}` };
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
  const isConfigured = isRazorpayConfigured();
  return {
    isConfigured,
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
};
