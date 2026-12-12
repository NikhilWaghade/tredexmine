import mongoose from 'mongoose';
import { UserPlan } from '../models/UserPlan.js';
import { User } from '../models/User.js';
import { Wallet } from '../models/Wallet.js';
import { Transaction } from '../models/Transaction.js';
import { DailyEarning } from '../models/DailyEarning.js';
import { AuditLog } from '../models/AuditLog.js';
import { getWalletByUserId, persistAuditLog } from './walletService.js';
import { isTransactionSupported } from './planService.js';
import { calculateDailyEarning, toPaise, fromPaise } from '../utils/planCalculations.js';
import { resolveDeploymentEnv, isSchedulerEnabled } from '../config/validateEnv.js';
import { isIntegrityIndexesReady } from '../config/db.js';

const DEFAULT_TIMEZONE = 'Asia/Kolkata';
const DEFAULT_BATCH_SIZE = 100;
const DEFAULT_SCHEDULER_INTERVAL_MS = 15 * 60 * 1000; // 15 minutes (idempotent business-day check)

let schedulerTimer = null;
let isSchedulerActive = false;
let schedulerEpoch = 0;

const isScheduledExecutionPermitted = (options = {}) => {
  if (!options?._fromScheduler) return true;
  return (
    isSchedulerActive &&
    options._schedulerEpoch === schedulerEpoch &&
    isSchedulerEnabled('DAILY_EARNINGS_SCHEDULER_ENABLED')
  );
};

/**
 * Resolve configured application timezone for business-day earnings.
 * Falls back cleanly to Asia/Kolkata when env var is invalid or unset.
 * @returns {string}
 */
export const getConfiguredTimezone = () => {
  const candidate = String(
    process.env.EARNINGS_TIMEZONE || process.env.APP_TIMEZONE || DEFAULT_TIMEZONE
  ).trim();
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: candidate }).format(new Date());
    return candidate;
  } catch {
    return DEFAULT_TIMEZONE;
  }
};

/**
 * Format a Date into YYYY-MM-DD in the configured IANA timezone.
 * @param {Date|string|number} [date=new Date()]
 * @param {string} [timeZone=getConfiguredTimezone()]
 * @returns {string}
 */
export const getBusinessDateString = (date = new Date(), timeZone = getConfiguredTimezone()) => {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) {
    throw new Error('Invalid date provided for business date formatting');
  }
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  return formatter.format(d);
};

/**
 * Resolve immutable daily earning terms strictly from the UserPlan snapshot.
 * Never mutates or pulls live catalog rates onto historical subscriptions.
 *
 * @param {Object} subscription
 * @returns {{ eligiblePrincipal: number, eligiblePrincipalPaise: number, approvedDailyRate: number, dailyAmount: number, dailyAmountPaise: number }}
 */
export const resolveSubscriptionEarningTerms = (subscription) => {
  if (!subscription) {
    return calculateDailyEarning(0, 0);
  }

  const snapshot = subscription.planTermSnapshot || {};
  const principal =
    subscription.eligiblePrincipal ??
    snapshot.eligiblePrincipal ??
    subscription.price ??
    0;
  const approvedDailyRate = Number(
    subscription.dailyRoiRate ?? snapshot.dailyRoiRate ?? 0
  );

  // Use stored integer paise snapshot when valid, else derive accurately in integer paise
  const snapshotPaise = subscription.dailyEarningPaise ?? snapshot.dailyEarningPaise;
  if (Number.isInteger(snapshotPaise) && snapshotPaise >= 0) {
    const principalPaise = Math.max(0, toPaise(principal));
    return {
      eligiblePrincipal: fromPaise(principalPaise),
      eligiblePrincipalPaise: principalPaise,
      approvedDailyRate: Number.isFinite(approvedDailyRate) && approvedDailyRate >= 0 ? approvedDailyRate : 0,
      dailyAmountPaise: snapshotPaise,
      dailyAmount: fromPaise(snapshotPaise),
    };
  }

  return calculateDailyEarning(principal, approvedDailyRate);
};

/**
 * Evaluate whether a subscription is eligible for daily earning on `earningDate`.
 * Enforces start-date boundary, expiry boundary, and active status.
 */
export const evaluateSubscriptionEligibility = (subscription, options = {}) => {
  const tz = options.timeZone || getConfiguredTimezone();
  const now = options.now instanceof Date ? options.now : new Date(options.now || Date.now());
  const todayBusinessDate = getBusinessDateString(now, tz);
  const targetDate = options.earningDate || todayBusinessDate;

  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(targetDate))) {
    return { eligible: false, reason: 'invalid_earning_date', targetDate };
  }

  if (!subscription || subscription.status !== 'active') {
    return {
      eligible: false,
      reason: `subscription_${subscription?.status || 'missing'}`,
      targetDate,
    };
  }

  if (
    subscription.quarantined === true ||
    subscription.refundStatus === 'refunded' ||
    ['failed', 'refunded', 'created', 'quarantined'].includes(
      String(subscription.paymentStatus || '').toLowerCase()
    )
  ) {
    return {
      eligible: false,
      reason: 'ineligible_payment_state',
      targetDate,
    };
  }

  if (targetDate > todayBusinessDate) {
    return { eligible: false, reason: 'future_earning_date', targetDate };
  }

  const endMs = subscription.endDate ? new Date(subscription.endDate).getTime() : null;
  if (
    !options.allowMaturedPreExpiryCycle &&
    endMs !== null &&
    !Number.isNaN(endMs) &&
    endMs <= now.getTime()
  ) {
    return {
      eligible: false,
      reason: 'subscription_expired',
      shouldMarkCompleted: true,
      targetDate,
    };
  }

  const startReference = subscription.startDate || subscription.createdAt;
  if (!startReference) {
    return { eligible: false, reason: 'missing_start_date', targetDate };
  }
  const startBusinessDate = getBusinessDateString(startReference, tz);
  if (targetDate < startBusinessDate) {
    return { eligible: false, reason: 'before_start_date', targetDate, startBusinessDate };
  }

  if (endMs !== null && !Number.isNaN(endMs)) {
    const endBusinessDate = getBusinessDateString(new Date(endMs), tz);
    if (targetDate > endBusinessDate) {
      return {
        eligible: false,
        reason: 'after_end_date',
        shouldMarkCompleted: endMs <= now.getTime(),
        targetDate,
      };
    }
  }

  const terms = resolveSubscriptionEarningTerms(subscription);
  if (terms.dailyAmountPaise <= 0) {
    return { eligible: false, reason: 'zero_daily_earning', targetDate, terms };
  }

  return {
    eligible: true,
    targetDate,
    startBusinessDate,
    terms,
    timeZone: tz,
  };
};

/**
 * Mark a UserPlan completed if its contract endDate has elapsed.
 */
export const expireSubscriptionIfEnded = async (subscription, now = new Date()) => {
  if (!subscription || subscription.status !== 'active' || !subscription.endDate) {
    return false;
  }
  const endMs = new Date(subscription.endDate).getTime();
  if (Number.isNaN(endMs) || endMs > now.getTime()) {
    return false;
  }
  const updated = await UserPlan.findOneAndUpdate(
    { _id: subscription._id, status: 'active' },
    { $set: { status: 'completed' } },
    { new: true }
  );
  return Boolean(updated);
};

/**
 * Settle one business day of earnings for a single UserPlan subscription.
 * Guarantees idempotency via DailyEarning {userPlan, earningDate} unique index,
 * Wallet.processedOperations guard, Transaction unique reference, and ACID transaction
 * rollback (or fail-closed FAILED record for controlled retry on standalone instances).
 *
 * @param {Object} subscription - UserPlan document
 * @param {Object} [options]
 * @param {string} [options.earningDate] - YYYY-MM-DD in configured timezone
 * @param {Date} [options.now] - Reference clock timestamp
 * @param {string} [options.timeZone] - IANA timezone override
 * @param {string|mongoose.Types.ObjectId} [options.actorId] - Optional admin actor for AuditLog
 * @returns {Promise<Object>}
 */
export const processDailyEarningForSubscription = async (subscription, options = {}) => {
  if (!isIntegrityIndexesReady()) {
    const err = new Error(
      'Financial operations are paused: required database integrity indexes are missing or misconfigured.'
    );
    err.statusCode = 503;
    err.code = 'ERR_INTEGRITY_INDEXES_MISSING';
    throw err;
  }

  if (!isScheduledExecutionPermitted(options)) {
    const err = new Error('Daily earnings scheduler is disabled or stopped.');
    err.statusCode = 503;
    err.code = 'ERR_SCHEDULER_DISABLED';
    throw err;
  }

  const now = options.now instanceof Date ? options.now : new Date(options.now || Date.now());
  const timeZone = options.timeZone || getConfiguredTimezone();
  const earningDate = options.earningDate || getBusinessDateString(now, timeZone);

  const eligibility = evaluateSubscriptionEligibility(subscription, {
    earningDate,
    now,
    timeZone,
    allowMaturedPreExpiryCycle: options.allowMaturedPreExpiryCycle === true,
  });

  if (!eligibility.eligible) {
    if (
      eligibility.shouldMarkCompleted &&
      (mongoose.connection?.readyState === 1 || UserPlan.findOneAndUpdate !== mongoose.Model.findOneAndUpdate)
    ) {
      await expireSubscriptionIfEnded(subscription, now);
    }
    return {
      status: 'skipped',
      reason: eligibility.reason,
      earningDate,
      subscriptionId: subscription?._id,
    };
  }

  const userId = subscription.user?._id || subscription.user;
  const planId = subscription.plan?._id || subscription.plan || null;
  const subId = subscription._id;
  const { terms } = eligibility;
  const durationDays = Number(subscription.durationDays || 30);

  const { isProduction: deIsProd, isStaging: deIsStaging, appEnv: deAppEnv } =
    resolveDeploymentEnv(process.env);
  if (deIsProd && (subscription?.isTest === true || subscription?.environment === 'staging')) {
    return {
      status: 'skipped',
      reason: 'test_subscription_blocked_in_production',
      earningDate,
      subscriptionId: subId,
    };
  }
  if (deIsStaging && subscription?.environment === 'production') {
    return {
      status: 'skipped',
      reason: 'live_subscription_blocked_in_staging',
      earningDate,
      subscriptionId: subId,
    };
  }

  // Cap total POSTED earnings strictly at subscription.durationDays
  const canQueryDailyEarning =
    mongoose.connection?.readyState === 1 || DailyEarning.findOne !== mongoose.Model.findOne;
  if (canQueryDailyEarning && typeof DailyEarning.countDocuments === 'function') {
    const postedCount = await DailyEarning.countDocuments({
      userPlan: subId,
      status: 'POSTED',
    });
    if (postedCount >= durationDays) {
      return {
        status: 'skipped',
        reason: 'duration_exhausted',
        earningDate,
        subscriptionId: subId,
      };
    }
  }

  const txRef = `DAILY-EARN-${String(subId)}-${earningDate}`;
  const opKey = `DAILY_EARN:${String(subId)}:${earningDate}`;
  const earningDayDate = new Date(`${earningDate}T00:00:00.000Z`);

  // Enforce wallet environment compatibility BEFORE creating or claiming any PENDING DailyEarning row
  if (mongoose.connection?.readyState === 1 || Wallet.findOne !== mongoose.Model.findOne) {
    const precheckWallet = await getWalletByUserId(userId);
    if (deIsProd && (precheckWallet?.isTest === true || precheckWallet?.environment === 'staging')) {
      throw new Error('Test or staging wallet cannot accrue daily earnings in production');
    }
    if (deIsStaging && (precheckWallet?.isTest !== true || precheckWallet?.environment === 'production')) {
      throw new Error('Live wallet cannot accrue daily earnings in staging');
    }
  }

  // Step 1: Check existing record / handle controlled retry for FAILED entries
  const existing = await DailyEarning.findOne({ userPlan: subId, earningDate });
  let claimedDoc = null;

  if (existing) {
    if (existing.status === 'POSTED') {
      return {
        status: 'already_posted',
        isDuplicate: true,
        earningDate,
        subscriptionId: subId,
        dailyEarning: existing,
      };
    }
    if (existing.status === 'REVERSED') {
      return {
        status: 'skipped',
        reason: 'already_reversed',
        earningDate,
        subscriptionId: subId,
        dailyEarning: existing,
      };
    }
    if (existing.status === 'FAILED') {
      claimedDoc = await DailyEarning.findOneAndUpdate(
        { _id: existing._id, status: 'FAILED' },
        {
          $set: { status: 'PENDING', failureReason: '' },
          $inc: { attempts: 1 },
        },
        { new: true }
      );
      if (!claimedDoc) {
        return {
          status: 'in_progress',
          earningDate,
          subscriptionId: subId,
        };
      }
    } else {
      // PENDING record already exists
      if (!options.retryPending) {
        return {
          status: 'in_progress',
          earningDate,
          subscriptionId: subId,
          dailyEarning: existing,
        };
      }
      claimedDoc = existing;
    }
  } else {
    const dayNumber =
      options.dayNumberOverride ??
      Math.min(
        durationDays,
        Math.max(
          1,
          Math.round(
            (new Date(`${earningDate}T00:00:00Z`).getTime() -
              new Date(`${eligibility.startBusinessDate}T00:00:00Z`).getTime()) /
              86400000
          ) + 1
        )
      );

    const payload = {
      user: userId,
      userPlan: subId,
      plan: planId,
      planName: subscription.planName || 'Mining Plan',
      earningDate,
      earningDayDate,
      timezone: timeZone,
      dayNumber,
      eligiblePrincipal: terms.eligiblePrincipal,
      dailyRoiRate: terms.approvedDailyRate,
      amount: terms.dailyAmount,
      amountPaise: terms.dailyAmountPaise,
      transactionReference: txRef,
      status: 'PENDING',
      attempts: 1,
      description: `Daily Mining Yield: ${subscription.planName || 'Mining Plan'} (${earningDate})`,
      ...(subscription?.isTest === true
        ? { isTest: true }
        : subscription?.isTest === false
          ? { isTest: false }
          : {}),
      ...(subscription?.environment || deIsStaging || deIsProd
        ? { environment: subscription?.environment || deAppEnv }
        : {}),
      metadata: {
        opKey,
        ratePercentage: Number((terms.approvedDailyRate * 100).toFixed(4)),
      },
    };

    try {
      const created = await DailyEarning.create(payload);
      claimedDoc = Array.isArray(created) ? created[0] : created;
    } catch (createErr) {
      const isDup =
        createErr.code === 11000 || String(createErr.message || '').includes('E11000');
      if (isDup) {
        const winner = await DailyEarning.findOne({ userPlan: subId, earningDate });
        return {
          status: winner?.status === 'POSTED' ? 'already_posted' : 'in_progress',
          isDuplicate: winner?.status === 'POSTED',
          earningDate,
          subscriptionId: subId,
          dailyEarning: winner,
        };
      }
      throw createErr;
    }
  }

  // Step 2: Execute transactional credit + immutable ledger Transaction + POSTED transition + AuditLog
  let session = null;
  let transactionStarted = false;
  if (isTransactionSupported()) {
    try {
      session = await mongoose.startSession();
      session.startTransaction();
      transactionStarted = true;
    } catch {
      if (session) {
        try {
          await session.endSession();
        } catch (_) {}
      }
      session = null;
      transactionStarted = false;
    }
  }

  const sessionOpt = transactionStarted && session ? { session } : {};
  let walletCreditedInFallback = false;
  let createdTxId = null;

  try {
    // Ensure wallet exists and enforce environment isolation
    const currentWallet = await getWalletByUserId(userId);
    if (deIsProd && (currentWallet?.isTest === true || currentWallet?.environment === 'staging')) {
      throw new Error('Test or staging wallet cannot accrue daily earnings in production');
    }
    if (deIsStaging && (currentWallet?.isTest !== true || currentWallet?.environment === 'production')) {
      throw new Error('Live wallet cannot accrue daily earnings in staging');
    }
    const prevPlanIncomePaise = toPaise(currentWallet.planIncome || 0);

    // Atomic idempotent Wallet credit guarded by processedOperations
    let updatedWallet = await Wallet.findOneAndUpdate(
      { user: userId, processedOperations: { $ne: opKey } },
      {
        $inc: { balance: terms.dailyAmount, planIncome: terms.dailyAmount },
        $addToSet: { processedOperations: opKey },
      },
      { new: true, ...sessionOpt }
    );

    let balanceBefore;
    let balanceAfter;

    if (!updatedWallet) {
      // Check whether operation was already credited in Wallet earlier (crash recovery)
      const refetched = await Wallet.findOne({ user: userId });
      const alreadyApplied =
        refetched &&
        Array.isArray(refetched.processedOperations) &&
        refetched.processedOperations.includes(opKey);

      if (!alreadyApplied) {
        throw new Error('Wallet atomic credit precondition failed');
      }

      updatedWallet = refetched;
      balanceAfter = fromPaise(toPaise(refetched.balance));
      balanceBefore = fromPaise(Math.max(0, toPaise(refetched.balance) - terms.dailyAmountPaise));
    } else {
      walletCreditedInFallback = !transactionStarted;
      const afterPaise = toPaise(updatedWallet.balance);
      const beforePaise = Math.max(0, afterPaise - terms.dailyAmountPaise);
      balanceBefore = fromPaise(beforePaise);
      balanceAfter = fromPaise(afterPaise);
    }

    // Create Transaction ledger record idempotently by unique reference
    let txDoc = null;
    try {
      const txPayload = {
        user: userId,
        wallet: updatedWallet._id,
        type: 'credit',
        amount: terms.dailyAmount,
        description: `Daily Mining Yield: ${subscription.planName || 'Mining Plan'} (${earningDate})`,
        status: 'completed',
        reference: txRef,
        balanceBefore,
        balanceAfter,
        ...(subscription?.isTest === true || currentWallet?.isTest === true
          ? { isTest: true }
          : currentWallet?.isTest === false
            ? { isTest: false }
            : {}),
        ...(deIsStaging || deIsProd ? { environment: deAppEnv } : {}),
      };
      if (transactionStarted && session) {
        const createdTxs = await Transaction.create([txPayload], { session });
        txDoc = Array.isArray(createdTxs) ? createdTxs[0] : createdTxs;
      } else {
        const createdTx = await Transaction.create(txPayload);
        txDoc = Array.isArray(createdTx) ? createdTx[0] : createdTx;
      }
      createdTxId = txDoc?._id || null;
    } catch (txErr) {
      const isDupTx =
        txErr.code === 11000 || String(txErr.message || '').includes('E11000');
      if (isDupTx) {
        txDoc = await Transaction.findOne({ reference: txRef });
      } else {
        throw txErr;
      }
    }

    const postedAt = new Date();
    const postedDoc = await DailyEarning.findOneAndUpdate(
      { _id: claimedDoc._id, status: { $in: ['PENDING', 'FAILED'] } },
      {
        $set: {
          status: 'POSTED',
          transaction: txDoc?._id || null,
          transactionReference: txRef,
          postedAt,
          failureReason: '',
        },
      },
      { new: true, ...sessionOpt }
    );

    if (!postedDoc) {
      throw new Error('DailyEarning CAS transition to POSTED failed');
    }

    // Persist append-only AuditLog (never swallow persistence failures)
    await persistAuditLog(
      {
        entityType: 'DailyEarning',
        entityId: postedDoc._id,
        operationReference: txRef,
        action: 'DAILY_EARNING_POST',
        performedBy: options.actorId || userId,
        decision: 'POST_DAILY_EARNING',
        reason: `Automated daily earning settlement for ${subscription.planName || 'Mining Plan'} on ${earningDate} (INR ${terms.dailyAmount.toFixed(2)})`,
        stateBefore: {
          dailyEarningStatus: 'PENDING',
          walletBalance: balanceBefore,
          walletPlanIncome: fromPaise(prevPlanIncomePaise),
        },
        stateAfter: {
          dailyEarningStatus: 'POSTED',
          walletBalance: balanceAfter,
          walletPlanIncome: fromPaise(prevPlanIncomePaise + terms.dailyAmountPaise),
          transactionReference: txRef,
          amountPaise: terms.dailyAmountPaise,
        },
      },
      sessionOpt
    );

    if (transactionStarted && session) {
      await session.commitTransaction();
    }

    return {
      status: 'posted',
      isDuplicate: false,
      earningDate,
      subscriptionId: subId,
      dailyEarning: postedDoc,
      transaction: txDoc,
      walletBalance: balanceAfter,
      amount: terms.dailyAmount,
      amountPaise: terms.dailyAmountPaise,
    };
  } catch (err) {
    if (transactionStarted && session) {
      try {
        await session.abortTransaction();
      } catch (_) {}
    } else if (walletCreditedInFallback) {
      // Standalone fallback compensation: revert wallet credit if tx/post failed
      try {
        await Wallet.findOneAndUpdate(
          { user: userId, processedOperations: opKey },
          {
            $inc: { balance: -terms.dailyAmount, planIncome: -terms.dailyAmount },
            $pull: { processedOperations: opKey },
          }
        );
      } catch (compErr) {
        console.error('[DailyEarningService] Fallback wallet compensation failed:', compErr.message);
      }
      if (createdTxId && typeof Transaction.findByIdAndDelete === 'function') {
        try {
          if (mongoose.connection?.readyState === 1 || Transaction.findByIdAndDelete !== mongoose.Model.findByIdAndDelete) {
            await Transaction.findByIdAndDelete(createdTxId);
          }
        } catch (_) {}
      }
    }

    // Record FAILED state outside aborted transaction for visibility and controlled retry
    if (claimedDoc?._id) {
      try {
        await DailyEarning.findOneAndUpdate(
          { _id: claimedDoc._id, status: { $ne: 'POSTED' } },
          {
            $set: {
              status: 'FAILED',
              failureReason: String(err.message || 'Unknown settlement error').slice(0, 500),
            },
          },
          { new: true }
        );
      } catch (markErr) {
        console.error('[DailyEarningService] Failed to persist FAILED status:', markErr.message);
      }
    }

    throw err;
  } finally {
    if (session) {
      try {
        await session.endSession();
      } catch (_) {}
    }
  }
};

/**
 * Derive matured 24-hour earning cycles for an active subscription up to `now` (capped by `durationDays` and `endDate`).
 * Cycle 1 matures 24 hours after `startDate` (`startMs + 86400000`), ensuring no premature purchase-minute credit.
 *
 * @param {Object} subscription
 * @param {Date} [now=new Date()]
 * @param {string} [timeZone=getConfiguredTimezone()]
 * @returns {Array<{ cycleDay: number, earningDate: string, maturedAt: Date }>}
 */
export const getEligibleMaturedDatesForSubscription = (
  subscription,
  now = new Date(),
  timeZone = getConfiguredTimezone()
) => {
  if (!subscription || subscription.status !== 'active') {
    return [];
  }
  const refNow = now instanceof Date ? now : new Date(now || Date.now());
  const startRef = subscription.startDate || subscription.createdAt;
  if (!startRef) return [];

  const startMs = new Date(startRef).getTime();
  if (Number.isNaN(startMs)) return [];

  const durationDays = Math.max(1, parseInt(subscription.durationDays, 10) || 30);
  const endMs = subscription.endDate
    ? new Date(subscription.endDate).getTime()
    : startMs + durationDays * 86400000;
  const effectiveNowMs = Math.min(refNow.getTime(), endMs);

  const seenDates = new Set();
  const cycles = [];
  for (let cycleDay = 1; cycleDay <= durationDays; cycleDay++) {
    const maturedAtMs = startMs + cycleDay * 86400000;
    if (maturedAtMs > effectiveNowMs) break;
    const earningDate = getBusinessDateString(new Date(maturedAtMs), timeZone);
    if (!seenDates.has(earningDate)) {
      seenDates.add(earningDate);
      cycles.push({
        cycleDay,
        earningDate,
        maturedAt: new Date(maturedAtMs),
      });
    }
  }
  return cycles;
};

/**
 * Reconcile any missed matured daily earning cycles for a subscription idempotently.
 * Existing POSTED dates are strictly skipped without double-crediting.
 */
export const reconcileSubscriptionMissedEarnings = async (subscription, options = {}) => {
  const now = options.now instanceof Date ? options.now : new Date(options.now || Date.now());
  const timeZone = options.timeZone || getConfiguredTimezone();
  const cycles = getEligibleMaturedDatesForSubscription(subscription, now, timeZone);

  const outcomes = [];
  let postedCount = 0;
  let alreadyPostedCount = 0;
  let skippedCount = 0;
  let failedCount = 0;

  for (const cycle of cycles) {
    if (!isScheduledExecutionPermitted(options)) {
      break;
    }
    try {
      const outcome = await processDailyEarningForSubscription(subscription, {
        earningDate: cycle.earningDate,
        now,
        timeZone,
        actorId: options.actorId,
        retryPending: options.retryPending,
        dayNumberOverride: cycle.cycleDay,
        allowMaturedPreExpiryCycle: true,
        _fromScheduler: options._fromScheduler,
        _schedulerEpoch: options._schedulerEpoch,
      });
      if (outcome.status === 'posted') postedCount += 1;
      else if (outcome.status === 'already_posted') alreadyPostedCount += 1;
      else skippedCount += 1;
      outcomes.push(outcome);
    } catch (err) {
      failedCount += 1;
      outcomes.push({
        status: 'failed',
        subscriptionId: subscription?._id,
        earningDate: cycle.earningDate,
        error: err.message,
      });
    }
  }

  return {
    subscriptionId: subscription?._id,
    eligibleCycleCount: cycles.length,
    postedCount,
    alreadyPostedCount,
    skippedCount,
    failedCount,
    outcomes,
  };
};

/**
 * Compute authoritative cumulative POSTED daily earnings per subscription (in exact integer paise)
 * for a given user. Shared single source of truth for Dashboard and Active Subscriptions.
 */
export const getPostedDailyEarningsByUser = async (userId) => {
  const postedPaiseByPlan = new Map();
  let postedEntries = [];
  let allEntries = [];

  if (mongoose.connection?.readyState === 1 || DailyEarning.find !== mongoose.Model.find) {
    let q = DailyEarning.find({ user: userId });
    if (typeof q?.sort === 'function') {
      q = q.sort({ earningDate: -1, createdAt: -1 });
    }
    const res = await q;
    allEntries = Array.isArray(res) ? res : [];
    postedEntries = allEntries.filter((d) => d.status === 'POSTED');
    for (const d of postedEntries) {
      const key = String(d.userPlan || '');
      if (!key) continue;
      const paise = Number.isInteger(d.amountPaise) ? d.amountPaise : toPaise(d.amount);
      postedPaiseByPlan.set(key, (postedPaiseByPlan.get(key) || 0) + paise);
    }
  }

  return { allEntries, postedEntries, postedPaiseByPlan };
};

/**
 * Process a batch of eligible active subscriptions for a business date.
 * Safe to invoke multiple times per day (strictly idempotent).
 *
 * @param {Object} [options]
 * @param {string} [options.earningDate] - Explicit YYYY-MM-DD in configured timezone
 * @param {Date} [options.now] - Reference clock timestamp
 * @param {string} [options.timeZone] - Timezone override
 * @param {number} [options.batchSize] - Max active subscriptions scanned per run
 * @param {string|mongoose.Types.ObjectId} [options.actorId] - Admin actor when triggered manually
 * @returns {Promise<Object>} Batch summary
 */
export const runDailyEarningsBatch = async (options = {}) => {
  if (!isIntegrityIndexesReady()) {
    const err = new Error(
      'Financial operations are paused: required database integrity indexes are missing or misconfigured.'
    );
    err.statusCode = 503;
    err.code = 'ERR_INTEGRITY_INDEXES_MISSING';
    throw err;
  }

  if (!isScheduledExecutionPermitted(options)) {
    return {
      earningDate: getBusinessDateString(options.now || new Date(), options.timeZone || getConfiguredTimezone()),
      aborted: true,
      abortReason: 'SCHEDULER_DISABLED_OR_STOPPED',
      processed: 0,
      posted: 0,
      alreadyPosted: 0,
      skipped: 0,
      failed: 0,
      results: [],
    };
  }

  if (mongoose.connection?.readyState !== 1 && UserPlan.find === mongoose.Model.find) {
    return {
      earningDate: getBusinessDateString(options.now || new Date(), options.timeZone || getConfiguredTimezone()),
      processed: 0,
      posted: 0,
      alreadyPosted: 0,
      skipped: 0,
      failed: 0,
      results: [],
    };
  }

  const now = options.now instanceof Date ? options.now : new Date(options.now || Date.now());
  const timeZone = options.timeZone || getConfiguredTimezone();
  const explicitDate = options.earningDate || null;
  const earningDate = explicitDate || getBusinessDateString(now, timeZone);
  const batchSize = Math.min(500, Math.max(1, parseInt(options.batchSize, 10) || DEFAULT_BATCH_SIZE));

  let query = UserPlan.find({
    status: 'active',
  });
  if (typeof query?.limit === 'function') {
    query = query.limit(batchSize);
  }
  const subscriptions = await query;
  const list = Array.isArray(subscriptions) ? subscriptions : [];

  // In connected DB mode, verify user existence & active flag to skip orphaned test records
  let activeUserIdSet = null;
  if (mongoose.connection?.readyState === 1 && list.length > 0) {
    const userIds = [...new Set(list.map((s) => s.user).filter(Boolean))];
    const existingUsers = await User.find({ _id: { $in: userIds }, isActive: { $ne: false } }).select('_id');
    activeUserIdSet = new Set(existingUsers.map((u) => String(u._id)));
  }

  const summary = {
    earningDate,
    timeZone,
    scanned: list.length,
    posted: 0,
    alreadyPosted: 0,
    skipped: 0,
    failed: 0,
    results: [],
  };

  for (const sub of list) {
    if (!isScheduledExecutionPermitted(options)) {
      summary.aborted = true;
      summary.abortReason = 'SCHEDULER_DISABLED_OR_STOPPED';
      break;
    }

    if (activeUserIdSet && !activeUserIdSet.has(String(sub.user))) {
      summary.skipped += 1;
      summary.results.push({
        status: 'skipped',
        reason: 'orphaned_or_inactive_user',
        subscriptionId: sub?._id,
        earningDate,
      });
      continue;
    }

    if (explicitDate) {
      try {
        const outcome = await processDailyEarningForSubscription(sub, {
          earningDate: explicitDate,
          now,
          timeZone,
          actorId: options.actorId,
          retryPending: options.retryPending,
          _fromScheduler: options._fromScheduler,
          _schedulerEpoch: options._schedulerEpoch,
        });
        if (outcome.status === 'posted') summary.posted += 1;
        else if (outcome.status === 'already_posted') summary.alreadyPosted += 1;
        else summary.skipped += 1;
        summary.results.push(outcome);
      } catch (err) {
        if (err?.code === 'ERR_SCHEDULER_DISABLED') {
          summary.aborted = true;
          summary.abortReason = 'SCHEDULER_DISABLED_OR_STOPPED';
          break;
        }
        summary.failed += 1;
        summary.results.push({
          status: 'failed',
          subscriptionId: sub?._id,
          earningDate: explicitDate,
          error: err.message,
        });
      }
    } else {
      const rec = await reconcileSubscriptionMissedEarnings(sub, {
        now,
        timeZone,
        actorId: options.actorId,
        retryPending: options.retryPending,
        _fromScheduler: options._fromScheduler,
        _schedulerEpoch: options._schedulerEpoch,
      });
      summary.posted += rec.postedCount;
      summary.alreadyPosted += rec.alreadyPostedCount;
      summary.skipped += rec.skippedCount;
      summary.failed += rec.failedCount;
      summary.results.push(...rec.outcomes);
      if (!isScheduledExecutionPermitted(options)) {
        summary.aborted = true;
        summary.abortReason = 'SCHEDULER_DISABLED_OR_STOPPED';
        break;
      }
    }
  }

  // Transition expired active subscriptions AFTER settling any missed pre-expiry cycles
  if (
    typeof UserPlan.updateMany === 'function' &&
    (mongoose.connection?.readyState === 1 || UserPlan.updateMany !== mongoose.Model.updateMany)
  ) {
    await UserPlan.updateMany(
      { status: 'active', endDate: { $lte: now } },
      { $set: { status: 'completed' } }
    );
  }

  return summary;
};

/**
 * Strictly read-only reconciliation preview for eligible missed daily earning dates.
 * Performs ZERO writes to UserPlan, DailyEarning, Wallet, Transaction, or AuditLog.
 *
 * @param {Object} [options]
 * @param {Date|string} [options.now]
 * @param {string} [options.timeZone]
 * @param {Array<string>} [options.targetDates] - Optional filter (e.g. ['2026-12-11', '2026-12-12'])
 * @param {Array<Object>} [options.subscriptions] - Optional in-memory subscriptions
 * @param {Array<Object>} [options.existingDailyEarnings] - Optional in-memory DailyEarning rows
 * @param {Set<string>} [options.activeUserIds] - Optional in-memory active User IDs
 * @returns {Promise<Object>}
 */
export const previewDailyEarningsReconciliation = async (options = {}) => {
  const now = options.now instanceof Date ? options.now : new Date(options.now || Date.now());
  const timeZone = options.timeZone || getConfiguredTimezone();
  const targetDateSet =
    Array.isArray(options.targetDates) && options.targetDates.length > 0
      ? new Set(options.targetDates.map((d) => String(d).trim()))
      : null;

  const list = Array.isArray(options.subscriptions)
    ? options.subscriptions
    : await UserPlan.find({ status: 'active' });

  let activeUserIdSet = options.activeUserIds instanceof Set ? options.activeUserIds : null;
  if (!activeUserIdSet && mongoose.connection?.readyState === 1 && list.length > 0) {
    const userIds = [...new Set(list.map((s) => s.user).filter(Boolean))];
    const existingUsers = await User.find({ _id: { $in: userIds }, isActive: { $ne: false } }).select('_id');
    activeUserIdSet = new Set(existingUsers.map((u) => String(u._id)));
  }

  const allDeRows = Array.isArray(options.existingDailyEarnings)
    ? options.existingDailyEarnings
    : mongoose.connection?.readyState === 1 || DailyEarning.find !== mongoose.Model.find
      ? await DailyEarning.find({
          userPlan: { $in: list.map((s) => s._id).filter(Boolean) },
        })
      : [];

  const deBySubAndDate = new Map();
  for (const row of allDeRows) {
    const k = `${String(row.userPlan)}|${row.earningDate}`;
    deBySubAndDate.set(k, row);
  }

  const plansPreview = [];
  const excludedPlans = [];
  let totalMissingPaise = 0;

  for (const sub of list) {
    if (!sub || sub.status !== 'active') {
      excludedPlans.push({
        subscriptionId: sub?._id ? String(sub._id) : null,
        reason: `status_${sub?.status || 'missing'}`,
      });
      continue;
    }

    if (activeUserIdSet && !activeUserIdSet.has(String(sub.user))) {
      excludedPlans.push({
        subscriptionId: String(sub._id),
        reason: 'orphaned_or_inactive_user',
      });
      continue;
    }

    const endMs = sub.endDate ? new Date(sub.endDate).getTime() : null;
    const isExpired = endMs !== null && !Number.isNaN(endMs) && endMs <= now.getTime();
    const terms = resolveSubscriptionEarningTerms(sub);
    const maturedCycles = getEligibleMaturedDatesForSubscription(sub, now, timeZone);

    const eligibleMissingDates = [];
    const alreadyPostedDates = [];
    const pendingOrFailedDates = [];

    for (const cycle of maturedCycles) {
      if (targetDateSet && !targetDateSet.has(cycle.earningDate)) continue;
      const existing = deBySubAndDate.get(`${String(sub._id)}|${cycle.earningDate}`);
      if (existing?.status === 'POSTED') {
        alreadyPostedDates.push({
          earningDate: cycle.earningDate,
          cycleDay: cycle.cycleDay,
          amount: fromPaise(
            Number.isInteger(existing.amountPaise) ? existing.amountPaise : toPaise(existing.amount)
          ),
        });
      } else if (existing && ['PENDING', 'FAILED'].includes(existing.status)) {
        pendingOrFailedDates.push({
          earningDate: cycle.earningDate,
          cycleDay: cycle.cycleDay,
          existingStatus: existing.status,
          amount: terms.dailyAmount,
        });
        totalMissingPaise += terms.dailyAmountPaise;
      } else {
        eligibleMissingDates.push({
          earningDate: cycle.earningDate,
          cycleDay: cycle.cycleDay,
          maturedAt: cycle.maturedAt,
          amount: terms.dailyAmount,
          amountPaise: terms.dailyAmountPaise,
        });
        totalMissingPaise += terms.dailyAmountPaise;
      }
    }

    const planMissingPaise =
      (eligibleMissingDates.length + pendingOrFailedDates.length) * terms.dailyAmountPaise;

    plansPreview.push({
      subscriptionId: String(sub._id),
      userId: String(sub.user),
      planName: sub.planName || 'Mining Plan',
      dailyAmount: terms.dailyAmount,
      dailyAmountPaise: terms.dailyAmountPaise,
      isExpiredNow: isExpired,
      eligibleMissingDates,
      alreadyPostedDates,
      pendingOrFailedDates,
      planMissingAmount: fromPaise(planMissingPaise),
    });
  }

  return {
    readOnly: true,
    evaluatedAt: now.toISOString(),
    timeZone,
    targetDates: targetDateSet ? Array.from(targetDateSet) : null,
    scannedPlans: list.length,
    excludedPlans,
    plansPreview,
    totalMissingPaise,
    totalMissingAmount: fromPaise(totalMissingPaise),
  };
};

/**
 * Start the idempotent periodic daily earnings scheduler.
 */
export const startDailyEarningsScheduler = (options = {}) => {
  if (isSchedulerActive) return;
  if (process.env.NODE_ENV === 'test' && !options.forceInTest) return;
  if (!isSchedulerEnabled('DAILY_EARNINGS_SCHEDULER_ENABLED')) return;

  const intervalMs = Math.max(
    60 * 1000,
    parseInt(options.intervalMs || process.env.DAILY_EARNINGS_INTERVAL_MS, 10) ||
      DEFAULT_SCHEDULER_INTERVAL_MS
  );

  schedulerEpoch += 1;
  const activeEpoch = schedulerEpoch;
  isSchedulerActive = true;

  const scheduleNext = () => {
    if (
      !isSchedulerActive ||
      activeEpoch !== schedulerEpoch ||
      !isSchedulerEnabled('DAILY_EARNINGS_SCHEDULER_ENABLED')
    ) {
      if (activeEpoch === schedulerEpoch) {
        isSchedulerActive = false;
      }
      return;
    }
    schedulerTimer = setTimeout(async () => {
      if (
        !isSchedulerActive ||
        activeEpoch !== schedulerEpoch ||
        !isSchedulerEnabled('DAILY_EARNINGS_SCHEDULER_ENABLED')
      ) {
        stopDailyEarningsScheduler();
        return;
      }
      try {
        await runDailyEarningsBatch({
          ...options,
          _fromScheduler: true,
          _schedulerEpoch: activeEpoch,
        });
      } catch (err) {
        console.error('[DailyEarningsScheduler] Unhandled batch error:', err.message);
      } finally {
        if (
          isSchedulerActive &&
          activeEpoch === schedulerEpoch &&
          isSchedulerEnabled('DAILY_EARNINGS_SCHEDULER_ENABLED')
        ) {
          scheduleNext();
        }
      }
    }, intervalMs);

    if (typeof schedulerTimer.unref === 'function') {
      schedulerTimer.unref();
    }
  };

  if (options.runOnStart === true || (process.env.NODE_ENV !== 'test' && options.runOnStart !== false)) {
    const startupTimer = setTimeout(async () => {
      if (
        !isSchedulerActive ||
        activeEpoch !== schedulerEpoch ||
        !isSchedulerEnabled('DAILY_EARNINGS_SCHEDULER_ENABLED')
      ) {
        return;
      }
      try {
        await runDailyEarningsBatch({
          ...options,
          _fromScheduler: true,
          _schedulerEpoch: activeEpoch,
        });
      } catch (err) {
        console.error('[DailyEarningsScheduler] Startup catch-up error:', err.message);
      }
    }, 0);
    if (typeof startupTimer.unref === 'function') {
      startupTimer.unref();
    }
  }

  scheduleNext();
};

export const stopDailyEarningsScheduler = () => {
  isSchedulerActive = false;
  schedulerEpoch += 1;
  if (schedulerTimer) {
    clearTimeout(schedulerTimer);
    schedulerTimer = null;
  }
};

export const getDailyEarningsSchedulerState = () => ({
  isActive: isSchedulerActive,
  epoch: schedulerEpoch,
});

export const isDailyEarningsSchedulerRunning = () => isSchedulerActive;

export default {
  getConfiguredTimezone,
  getBusinessDateString,
  resolveSubscriptionEarningTerms,
  evaluateSubscriptionEligibility,
  getEligibleMaturedDatesForSubscription,
  reconcileSubscriptionMissedEarnings,
  getPostedDailyEarningsByUser,
  expireSubscriptionIfEnded,
  processDailyEarningForSubscription,
  runDailyEarningsBatch,
  previewDailyEarningsReconciliation,
  startDailyEarningsScheduler,
  stopDailyEarningsScheduler,
  isDailyEarningsSchedulerRunning,
};
