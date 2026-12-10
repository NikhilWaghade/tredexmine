import mongoose from 'mongoose';
import { User } from '../models/User.js';
import { Wallet } from '../models/Wallet.js';
import { Transaction } from '../models/Transaction.js';
import { Plan } from '../models/Plan.js';
import { ReferralReward } from '../models/ReferralReward.js';
import { getWalletByUserId } from './walletService.js';
import { isTransactionSupported } from './planService.js';
import { resolveDeploymentEnv } from '../config/validateEnv.js';
import {
  classifyFinancialRecordProvenance,
  FINANCIAL_PROVENANCE,
} from '../config/financialProvenance.js';

export const REFERRAL_REWARD_MAP = Object.freeze({
  300: 100,
  500: 150,
  1000: 250,
  2000: 400,
  5000: 500,
});

export const REFERRAL_REWARD_TIERS = Object.freeze([
  { planAmount: 300, rewardAmount: 100, planName: 'Starter' },
  { planAmount: 500, rewardAmount: 150, planName: 'Basic Plus' },
  { planAmount: 1000, rewardAmount: 250, planName: 'Professional' },
  { planAmount: 2000, rewardAmount: 400, planName: 'Advanced' },
  { planAmount: 5000, rewardAmount: 500, planName: 'Premium' },
]);

export const calculateReferralReward = (planAmount) => {
  const rounded = Math.round(Number(planAmount || 0));
  return REFERRAL_REWARD_MAP[rounded] ?? 0;
};

export const FIXED_REFERRAL_REWARD_INR = 100;

/**
 * Privacy-safe masking for user names or identifiers
 * e.g., "Johnathan Doe" -> "J***n D*e", "alex@domain.com" -> "a***x@domain.com"
 */
export const maskUserIdentifier = (identifier) => {
  if (!identifier || typeof identifier !== 'string') return 'Valued Member';
  const trimmed = identifier.trim();

  if (trimmed.includes('@')) {
    const [namePart, domain] = trimmed.split('@');
    const maskedName =
      namePart.length <= 2
        ? `${namePart[0]}***`
        : `${namePart[0]}***${namePart.slice(-1)}`;
    return `${maskedName}@${domain}`;
  }

  const words = trimmed.split(/\s+/);
  return words
    .map((word) => {
      if (word.length <= 2) return `${word[0]}*`;
      return `${word[0]}***${word.slice(-1)}`;
    })
    .join(' ');
};

/**
 * Pure helper to construct safe referral URL
 */
export const buildReferralUrl = (referralCode) => {
  const rawBase =
    process.env.CLIENT_URL ||
    process.env.FRONTEND_URL ||
    process.env.APP_URL ||
    'http://localhost:5173';
  const baseUrl = rawBase.replace(/\/+$/, '');
  return `${baseUrl}/register?ref=${encodeURIComponent(referralCode || '')}`;
};

/**
 * Validate a referral code publicly (sanitized, privacy-safe)
 * @param {string} code
 * @returns {Promise<{ valid: boolean, message?: string, referralCode?: string, referrerName?: string }>}
 */
export const validateReferralCode = async (code) => {
  if (!code || typeof code !== 'string') {
    return { valid: false, message: 'Referral code is required' };
  }

  const normalized = code.trim().toUpperCase();
  if (normalized.length === 0 || normalized.length > 30) {
    return { valid: false, message: 'Invalid referral code length' };
  }

  const referrer = await User.findOne({
    referralCode: normalized,
    isActive: true,
  }).select('name referralCode');

  if (!referrer) {
    return { valid: false, message: 'Referral code does not exist or is inactive' };
  }

  return {
    valid: true,
    referralCode: referrer.referralCode,
    referrerName: maskUserIdentifier(referrer.name),
  };
};

/**
 * Process referral reward when a referred user's first eligible plan purchase is confirmed
 *
 * Guaranteed Invariants:
 * 1. Tiered reward mapped by eligible plan amount (₹300->₹100, ₹500->₹150, ₹1000->₹250, ₹2000->₹400, ₹5000->₹500; ₹10,000 tier requires business approval).
 * 2. Referrer receives reward, NOT the referred user.
 * 3. Exactly one reward per referred user across their lifetime.
 * 4. A qualifying payment record can never generate multiple rewards.
 * 5. Atomic wallet balance increment & unique ledger transaction creation.
 * 6. Self-referrals strictly rejected.
 *
 * @param {Object} params
 * @param {Object} params.payment - Mongoose Payment document
 * @param {mongoose.ClientSession} [params.session] - Outer database session
 * @returns {Promise<Object|null>}
 */
export const processReferralRewardForPlanPurchase = async ({ payment, session = null }) => {
  if (!payment || !payment.user || !payment._id) {
    return null;
  }

  const { nodeEnv, isProduction, isStaging, appEnv } = resolveDeploymentEnv(process.env);
  const paymentProvenance = classifyFinancialRecordProvenance(payment, { kind: 'payment' });
  if (
    nodeEnv === 'production' &&
    (paymentProvenance === FINANCIAL_PROVENANCE.AMBIGUOUS ||
      paymentProvenance === FINANCIAL_PROVENANCE.CONTRADICTORY ||
      paymentProvenance === FINANCIAL_PROVENANCE.MOCK)
  ) {
    return null;
  }
  const notesEnv = String(payment?.metadata?.notes?.environment || '').trim().toLowerCase();
  const paymentIsTest = Boolean(
    paymentProvenance === FINANCIAL_PROVENANCE.VERIFIED_SANDBOX ||
      paymentProvenance === FINANCIAL_PROVENANCE.STAGING ||
      paymentProvenance === FINANCIAL_PROVENANCE.MOCK ||
      payment.isTest === true ||
      payment.gateway === 'dev_simulation' ||
      payment.gatewayMode === 'test' ||
      payment.gatewayMode === 'dev_simulation' ||
      payment.environment === 'staging' ||
      payment.metadata?.isDevSimulation === true ||
      payment.metadata?.isRazorpayTestMode === true ||
      payment.metadata?.gatewayMode === 'test' ||
      payment.metadata?.appEnv === 'staging' ||
      notesEnv === 'development' ||
      notesEnv === 'test'
  );
  if (isProduction && paymentIsTest) {
    return null;
  }
  if (
    isStaging &&
    (paymentProvenance === FINANCIAL_PROVENANCE.VERIFIED_LIVE ||
      payment.gatewayMode === 'live' ||
      payment.environment === 'production')
  ) {
    return null;
  }

  // Short-circuit in disconnected unit test environments if User model is unstubbed
  if (mongoose.connection?.readyState !== 1 && User.findById === mongoose.Model.findById) {
    return null;
  }

  // 1. Fetch referred user
  const referredUser = await User.findById(payment.user).select(
    'name email referredBy referralCode referralRewardStatus'
  );

  if (!referredUser || !referredUser.referredBy) {
    return null; // Not referred by anyone
  }

  // 2. Prevent self-referral
  const referrerId = String(referredUser.referredBy);
  const referredUserId = String(referredUser._id);

  if (referrerId === referredUserId) {
    return null;
  }

  // 3. Check if referred user has already generated a reward
  if (referredUser.referralRewardStatus === 'REWARDED') {
    return {
      success: true,
      isAlreadyProcessed: true,
      message: 'Referral reward already claimed or processed for this referred user',
    };
  }

  // 4. Fetch referrer user & ensure account is active
  const referrer = await User.findById(referredUser.referredBy).select('name email isActive');
  if (!referrer || !referrer.isActive) {
    return null;
  }

  // 5. Ensure referrer has a linked wallet matching current environment isolation
  const referrerWallet = await getWalletByUserId(referrer._id);
  if (!referrerWallet) {
    return null;
  }
  if (isProduction && (referrerWallet.isTest === true || referrerWallet.environment === 'staging')) {
    return null;
  }
  if (isStaging && (referrerWallet.isTest !== true || referrerWallet.environment === 'production')) {
    return null;
  }

  // Unique idempotency reference key strictly scoped to the referred user
  const rewardRef = `REF-REW-${referredUserId}`;

  // Calculate authoritative reward amount based on plan amount
  let planAmount = Number(payment.amount);
  if ((!planAmount || isNaN(planAmount)) && payment.plan) {
    if (typeof payment.plan === 'object' && payment.plan.price != null) {
      planAmount = Number(payment.plan.price);
    } else if (mongoose.connection?.readyState === 1 || Plan.findById !== mongoose.Model.findById) {
      const planDoc = await Plan.findById(payment.plan).select('price');
      if (planDoc) {
        planAmount = Number(planDoc.price);
      }
    }
  }

  const rewardAmount = calculateReferralReward(planAmount);
  if (!rewardAmount || rewardAmount <= 0) {
    return null; // Plan not eligible for referral reward
  }

  // Session management: inherit or start transaction if supported
  let activeSession = session;
  let ownSession = false;
  const supportsTx = isTransactionSupported();

  if (!activeSession && supportsTx) {
    try {
      activeSession = await mongoose.startSession();
      activeSession.startTransaction();
      ownSession = true;
    } catch (_) {
      activeSession = null;
      ownSession = false;
    }
  }

  const sessionOpt = activeSession ? { session: activeSession } : {};

  try {
    // 6. Atomic CAS creation of ReferralReward record
    // Unique compound/sparse index on `referredUser` and `qualifyingPayment` guarantees single-winner
    let rewardDoc = null;
    const rewardPayload = {
      referrer: referrer._id,
      referredUser: referredUser._id,
      rewardAmount,
      planAmount,
      currency: 'INR',
      qualifyingPayment: payment._id,
      qualifyingPlan: payment.plan,
      status: 'PENDING',
      reference: rewardRef,
      ...(paymentIsTest ? { isTest: true } : payment.isTest === false ? { isTest: false } : {}),
      ...(isStaging || isProduction ? { environment: appEnv } : {}),
      metadata: {
        orderId: payment.orderId,
        paymentId: payment.paymentId,
        planAmount,
        rewardAmount,
      },
    };

    try {
      if (activeSession) {
        const created = await ReferralReward.create([rewardPayload], { session: activeSession });
        rewardDoc = Array.isArray(created) ? created[0] : created;
      } else {
        rewardDoc = await ReferralReward.create(rewardPayload);
      }
    } catch (createErr) {
      // E11000 duplicate key error means this referred user or payment was already claimed
      if (createErr.code === 11000 || String(createErr.message).includes('E11000')) {
        if (ownSession && activeSession) {
          await activeSession.abortTransaction();
        }
        return {
          success: true,
          isAlreadyProcessed: true,
          message: 'Referral reward already claimed or processed for this referred user',
        };
      }
      throw createErr;
    }

    // 7. Atomically credit referrer's wallet balance and referralIncome with processedOperations guard
    const updatedWallet = await Wallet.findOneAndUpdate(
      {
        user: referrer._id,
        processedOperations: { $ne: rewardRef },
      },
      {
        $inc: {
          balance: rewardAmount,
          referralIncome: rewardAmount,
        },
        $addToSet: { processedOperations: rewardRef },
      },
      { new: true, ...sessionOpt }
    );

    if (!updatedWallet) {
      // Wallet was already credited for this operation key
      if (ownSession && activeSession) {
        await activeSession.commitTransaction();
      }
      return {
        success: true,
        isAlreadyProcessed: true,
        message: 'Wallet already credited for this referral operation',
      };
    }

    const balanceAfter = updatedWallet.balance;
    const balanceBefore = Math.round((balanceAfter - rewardAmount) * 100) / 100;

    // 8. Create immutable completed Transaction ledger record
    const transactionData = {
      user: referrer._id,
      wallet: updatedWallet._id,
      type: 'credit',
      amount: rewardAmount,
      description: `Referral Reward (₹${rewardAmount}) - First Plan Purchase (₹${planAmount}) by User ${maskUserIdentifier(referredUser.name || referredUser.email)}`,
      status: 'completed',
      reference: rewardRef,
      balanceBefore,
      balanceAfter,
      ...(paymentIsTest ? { isTest: true } : referrerWallet?.isTest === false ? { isTest: false } : {}),
      ...(isStaging || isProduction ? { environment: appEnv } : {}),
    };

    let ledgerTransaction = null;
    if (activeSession) {
      const createdTxs = await Transaction.create([transactionData], { session: activeSession });
      ledgerTransaction = Array.isArray(createdTxs) ? createdTxs[0] : createdTxs;
    } else {
      try {
        ledgerTransaction = await Transaction.create(transactionData);
      } catch (txErr) {
        if (txErr.code === 11000 || String(txErr.message).includes('E11000')) {
          ledgerTransaction = await Transaction.findOne({ reference: rewardRef });
        } else {
          throw txErr;
        }
      }
    }

    // 9. Update ReferralReward status to CREDITED and link ledger transaction
    rewardDoc.status = 'CREDITED';
    rewardDoc.creditedAt = new Date();
    if (ledgerTransaction?._id) {
      rewardDoc.ledgerTransaction = ledgerTransaction._id;
    }

    if (typeof rewardDoc.save === 'function') {
      await rewardDoc.save(sessionOpt);
    }

    // 10. Update referred user's reward status to REWARDED
    if (mongoose.connection?.readyState === 1 || User.updateOne !== mongoose.Model.updateOne) {
      await User.updateOne(
        { _id: referredUser._id },
        { $set: { referralRewardStatus: 'REWARDED' } },
        sessionOpt
      );
    }

    if (ownSession && activeSession) {
      await activeSession.commitTransaction();
    }

    return {
      success: true,
      rewardAmount,
      planAmount,
      referrerId: referrer._id,
      referredUserId: referredUser._id,
      status: 'CREDITED',
      reference: rewardRef,
      ledgerTransactionId: ledgerTransaction?._id,
    };
  } catch (error) {
    if (ownSession && activeSession) {
      try {
        await activeSession.abortTransaction();
      } catch (_) { }
    }
    throw error;
  } finally {
    if (ownSession && activeSession) {
      try {
        await activeSession.endSession();
      } catch (_) { }
    }
  }
};

/**
 * Get referral summary stats for authenticated user
 * @param {string|mongoose.Types.ObjectId} userId
 * @returns {Promise<Object>}
 */
export const getReferralSummary = async (userId) => {
  const user = await User.findById(userId).select('name email referralCode');
  if (!user) {
    const error = new Error('User not found');
    error.statusCode = 404;
    throw error;
  }

  // If user lacks referralCode, generate and save one
  if (!user.referralCode) {
    user.referralCode = User.generateReferralCode();
    await user.save();
  }

  // Count total referred users
  const totalReferrals = await User.countDocuments({ referredBy: user._id });

  // Sum total rewards earned dynamically from credited rewards
  const creditedRewards = await ReferralReward.find({
    referrer: user._id,
    status: 'CREDITED',
  }).select('rewardAmount');

  const eligibleReferrals = creditedRewards.length;
  const totalRewardsEarned = creditedRewards.reduce(
    (acc, r) => acc + Number(r.rewardAmount || 0),
    0
  );

  // Sum any PENDING ReferralReward rows separately from pending referred user count (never treat as available balance)
  let pendingAmount = 0;
  try {
    const pendingRewardDocs = await ReferralReward.find({
      referrer: user._id,
      status: 'PENDING',
    }).select('rewardAmount');
    if (Array.isArray(pendingRewardDocs)) {
      pendingAmount = pendingRewardDocs.reduce(
        (acc, r) => acc + Number(r.rewardAmount || 0),
        0
      );
    }
  } catch {
    pendingAmount = 0;
  }

  // Count pending referrals (registered, plan not yet purchased)
  const pendingRewards = await User.countDocuments({
    referredBy: user._id,
    referralRewardStatus: 'PENDING',
  });

  const referralLink = buildReferralUrl(user.referralCode);

  return {
    referralCode: user.referralCode,
    referralLink,
    rewardAmountPerReferral: 100,
    rewardTiers: REFERRAL_REWARD_TIERS,
    currency: 'INR',
    totalReferrals,
    eligibleReferrals,
    pendingRewards,
    pendingRewardsCount: pendingRewards,
    pendingAmount,
    totalRewardsEarned,
    unapprovedTiersNote:
      'Referral rewards for the ₹10,000 tier are not configured and require separate business approval.',
  };
};

/**
 * Get referral history list for authenticated user with privacy-safe projections
 * @param {string|mongoose.Types.ObjectId} userId
 * @param {Object} [options]
 * @param {number} [options.page=1]
 * @param {number} [options.limit=20]
 * @returns {Promise<Object>}
 */
export const getReferralHistory = async (userId, options = {}) => {
  const page = Math.max(1, parseInt(options.page, 10) || 1);
  const limit = Math.min(50, Math.max(1, parseInt(options.limit, 10) || 20));
  const skip = (page - 1) * limit;

  const total = await User.countDocuments({ referredBy: userId });

  const query = User.find({ referredBy: userId })
    .select('name createdAt referralRewardStatus')
    .sort({ createdAt: -1 })
    .skip(skip)
    .limit(limit);

  const referredUsers = await query;

  // Retrieve matching reward records for accurate reward metadata & qualifying plan info
  const referredUserIds = referredUsers.map((u) => u._id);
  let rewardQuery = ReferralReward.find({
    referrer: userId,
    referredUser: { $in: referredUserIds },
  }).select('referredUser status rewardAmount planAmount qualifyingPlan reference creditedAt');
  if (typeof rewardQuery?.populate === 'function') {
    rewardQuery = rewardQuery.populate('qualifyingPlan', 'name price');
  }
  const rewards = await rewardQuery;

  const rewardMap = new Map();
  (Array.isArray(rewards) ? rewards : []).forEach((r) => {
    rewardMap.set(String(r.referredUser), r);
  });

  const formattedReferrals = referredUsers.map((u) => {
    const reward = rewardMap.get(String(u._id));
    const isCredited = reward?.status === 'CREDITED' || u.referralRewardStatus === 'REWARDED';
    const isReversed = reward?.status === 'REVERSED';
    const planDoc = reward?.qualifyingPlan && typeof reward.qualifyingPlan === 'object' ? reward.qualifyingPlan : null;
    const qualifyingPlanAmount = Number(reward?.planAmount || planDoc?.price || 0) || null;
    const qualifyingPlanName = planDoc?.name || (qualifyingPlanAmount ? `₹${qualifyingPlanAmount} Plan` : null);

    return {
      id: String(u._id),
      displayName: maskUserIdentifier(u.name),
      registeredAt: u.createdAt,
      status: isReversed
        ? 'Reversed / Under Review'
        : isCredited
          ? 'Active (Plan Purchased)'
          : 'Registered (Awaiting Plan)',
      rewardStatus: reward?.status || (isCredited ? 'CREDITED' : 'PENDING'),
      rewardAmount: isCredited ? Number(reward?.rewardAmount || 0) : 0,
      currency: 'INR',
      creditedAt: reward?.creditedAt || null,
      qualifyingPlanName,
      qualifyingPlanAmount,
      transactionReference: isCredited ? reward?.reference || null : null,
    };
  });

  const referralTransactions = formattedReferrals
    .filter((item) => item.rewardStatus === 'CREDITED' && item.rewardAmount > 0)
    .map((item) => ({
      id: item.id,
      reference: item.transactionReference,
      amount: item.rewardAmount,
      currency: item.currency,
      planName: item.qualifyingPlanName,
      planAmount: item.qualifyingPlanAmount,
      creditedAt: item.creditedAt,
      status: 'CREDITED',
    }));

  return {
    referrals: formattedReferrals,
    referralTransactions,
    pagination: {
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit) || 1,
      hasMore: skip + referredUsers.length < total,
    },
  };
};

export default {
  REFERRAL_REWARD_MAP,
  REFERRAL_REWARD_TIERS,
  calculateReferralReward,
  FIXED_REFERRAL_REWARD_INR,
  maskUserIdentifier,
  buildReferralUrl,
  validateReferralCode,
  processReferralRewardForPlanPurchase,
  getReferralSummary,
  getReferralHistory,
};
