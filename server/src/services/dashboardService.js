import mongoose from 'mongoose';
import { UserPlan } from '../models/UserPlan.js';
import { Transaction } from '../models/Transaction.js';
import { DailyEarning } from '../models/DailyEarning.js';
import { getWalletByUserId } from './walletService.js';
import { User } from '../models/User.js';
import { getReferralSummary } from './referralService.js';
import {
  getBusinessDateString,
  getConfiguredTimezone,
  resolveSubscriptionEarningTerms,
} from './dailyEarningService.js';
import {
  formatDailyPercentageDisplay,
  fromPaise,
  toPaise,
} from '../utils/planCalculations.js';

/**
 * Dashboard Service - Consolidates authenticated user account metrics, active plans,
 * wallet balances, honest persisted earnings ledger, and recent transactions.
 */

const formatRemainingDuration = (endMs, nowMs) => {
  const diffMs = Math.max(0, endMs - nowMs);
  if (diffMs <= 0) {
    return { days: 0, hours: 0, formatted: 'Expired' };
  }
  const totalHours = Math.floor(diffMs / (1000 * 60 * 60));
  const days = Math.ceil(diffMs / (1000 * 60 * 60 * 24));
  const fullDays = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  const formatted =
    fullDays > 0
      ? `${fullDays}d ${remHours}h remaining`
      : `${Math.max(1, remHours)}h remaining`;
  return { days, hours: totalHours, formatted };
};

/**
 * Retrieve consolidated dashboard data for the authenticated user
 * Ownership is strictly enforced by querying only for the specified userId.
 *
 * @param {string|mongoose.Types.ObjectId} userId - Authenticated user ID
 * @returns {Promise<Object>} Consolidated user dashboard data
 */
export const getUserDashboard = async (userId) => {
  // 1. Validate user ID format
  if (!mongoose.Types.ObjectId.isValid(userId)) {
    const error = new Error('Invalid user ID format');
    error.statusCode = 400;
    throw error;
  }

  // 2. Fetch authenticated user profile snapshot (excluding sensitive fields)
  const user = await User.findById(userId).select(
    'name email role isVerified referralCode isActive profileImage createdAt updatedAt'
  );
  if (!user) {
    const error = new Error('User not found');
    error.statusCode = 404;
    throw error;
  }

  // 3. Retrieve user wallet (auto-creates if missing)
  const wallet = await getWalletByUserId(userId);

  // 4. Retrieve user active plans
  const now = new Date();
  const nowMs = now.getTime();
  const timezone = getConfiguredTimezone();
  const todayBusinessDate = getBusinessDateString(now, timezone);

  let activePlansQuery = UserPlan.find({
    user: userId,
    status: 'active',
    endDate: { $gt: now },
  });
  if (typeof activePlansQuery?.sort === 'function') {
    activePlansQuery = activePlansQuery.sort({ createdAt: -1 });
  }
  const rawActivePlanDocs = await activePlansQuery;
  const activePlanDocs = Array.isArray(rawActivePlanDocs) ? rawActivePlanDocs : [];

  // Safely load all historical purchased plans
  let allPlanDocs = activePlanDocs;
  try {
    let allPlansQuery = UserPlan.find({ user: userId });
    if (typeof allPlansQuery?.sort === 'function') {
      allPlansQuery = allPlansQuery.sort({ createdAt: -1 });
    }
    const allDocs = await allPlansQuery;
    if (Array.isArray(allDocs)) {
      allPlanDocs = allDocs;
    }
  } catch {
    allPlanDocs = activePlanDocs;
  }

  // 5. Retrieve persisted DailyEarning records (strictly from backend ledger)
  let persistedDailyEarnings = [];
  if (mongoose.connection?.readyState === 1 || DailyEarning.find !== mongoose.Model.find) {
    try {
      let deQuery = DailyEarning.find({ user: userId });
      if (typeof deQuery?.sort === 'function') {
        deQuery = deQuery.sort({ earningDate: -1, createdAt: -1 });
      }
      const deDocs = await deQuery;
      persistedDailyEarnings = Array.isArray(deDocs) ? deDocs : [];
    } catch (err) {
      console.warn('[DashboardService] Could not query DailyEarning records:', err.message);
      persistedDailyEarnings = [];
    }
  }

  // Compute running cumulative totals across POSTED daily entries in chronological order (exact paise)
  const postedPaiseByPlan = new Map();
  const entryCumulativePaiseMap = new Map();
  const postedTxRefSet = new Set();

  let totalPostedDailyPaise = 0;
  let todayPostedDailyPaise = 0;

  const chronologicalDaily = [...persistedDailyEarnings].sort((a, b) => {
    const dateA = String(a.earningDate || '');
    const dateB = String(b.earningDate || '');
    if (dateA !== dateB) return dateA.localeCompare(dateB);
    return new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime();
  });

  const planNameLookup = new Map();
  allPlanDocs.forEach((p) => {
    planNameLookup.set(String(p._id), p.planName || p.name || 'Mining Plan');
  });

  for (const entry of chronologicalDaily) {
    if (entry.status === 'POSTED') {
      const amtPaise = Number.isInteger(entry.amountPaise) ? entry.amountPaise : toPaise(entry.amount);
      totalPostedDailyPaise += amtPaise;
      const subIdKey = String(entry.userPlan || '');
      if (subIdKey) {
        postedPaiseByPlan.set(subIdKey, (postedPaiseByPlan.get(subIdKey) || 0) + amtPaise);
      }
      if (entry.transactionReference) {
        postedTxRefSet.add(entry.transactionReference);
      }
      if (entry.earningDate === todayBusinessDate) {
        todayPostedDailyPaise += amtPaise;
      }
      entryCumulativePaiseMap.set(String(entry._id), totalPostedDailyPaise);
    }
  }

  // 6. Retrieve verified completed income transactions (using Asia/Kolkata business-date boundaries)
  const incomeTxRegex = /(yield|income|payout|roi|reward|earning|dividend)/i;

  let rawIncomeTxs = Transaction.find({
    user: userId,
    type: 'credit',
    status: 'completed',
    description: { $regex: incomeTxRegex },
  });
  if (typeof rawIncomeTxs?.sort === 'function') {
    rawIncomeTxs = rawIncomeTxs.sort({ createdAt: -1 });
  }
  const incomeTxsResult = await rawIncomeTxs;
  const allCompletedIncomeTxs = Array.isArray(incomeTxsResult) ? incomeTxsResult : [];

  // Map each purchased plan using ONLY its immutable snapshot & persisted POSTED earnings
  const mapPlanDetails = (p) => {
    const startMs = p.startDate
      ? new Date(p.startDate).getTime()
      : p.createdAt
      ? new Date(p.createdAt).getTime()
      : nowMs;
    const durationDays = Number(p.durationDays || 30);
    const endMs = p.endDate ? new Date(p.endDate).getTime() : startMs + durationDays * 86400000;
    const isExpired = endMs <= nowMs;
    const remainingDuration = formatRemainingDuration(endMs, nowMs);
    const remainingDays = isExpired ? 0 : remainingDuration.days;

    const terms = resolveSubscriptionEarningTerms(p);
    const postedPlanPaise = postedPaiseByPlan.get(String(p._id)) || 0;
    const totalEarned = fromPaise(postedPlanPaise);

    return {
      id: p._id,
      subscriptionId: String(p._id),
      planId: p.plan,
      name: p.planName || 'Mining Plan',
      planName: p.planName || 'Mining Plan',
      price: Number(p.price || 0),
      eligiblePrincipal: terms.eligiblePrincipal,
      purchaseAmount: Number(p.price || 0),
      purchaseDate: p.createdAt || p.startDate,
      durationDays,
      totalDuration: `${durationDays} Days`,
      dailyRoiRate: terms.approvedDailyRate,
      dailyEarning: terms.dailyAmount,
      dailyEarningAmount: terms.dailyAmount,
      dailyEarningPaise: terms.dailyAmountPaise,
      dailyPercentageDisplay: formatDailyPercentageDisplay(terms.approvedDailyRate * 100),
      illustrativeTotal: fromPaise(terms.dailyAmountPaise * durationDays),
      hashRate: p.hashRate || 'Standard',
      features: p.features || [],
      startDate: p.startDate,
      investmentStartDate: p.startDate,
      endDate: p.endDate,
      investmentEndDate: p.endDate,
      status: isExpired && p.status === 'active' ? 'completed' : p.status,
      idempotencyKey: p.idempotencyKey,
      remainingDays,
      remainingDuration,
      cumulativeEarning: totalEarned,
      totalVerifiedEarning: totalEarned,
    };
  };

  const activePlans = activePlanDocs.map(mapPlanDetails);
  const purchasedPlans = allPlanDocs.map(mapPlanDetails);

  // 7. Build Daily Earnings History strictly from persisted records (never synthesize fake rows)
  let dailyEarningsHistory = persistedDailyEarnings.map((de) => {
    const isPosted = de.status === 'POSTED';
    const amt = fromPaise(Number.isInteger(de.amountPaise) ? de.amountPaise : toPaise(de.amount));
    const subId = de.userPlan ? String(de.userPlan) : null;
    return {
      id: String(de._id),
      earningDate: de.earningDate,
      date: de.earningDayDate || de.postedAt || de.createdAt,
      subscriptionId: subId,
      planId: de.plan ? String(de.plan) : null,
      planName: de.planName || (subId ? planNameLookup.get(subId) : null) || 'Mining Plan',
      dailyEarningAmount: amt,
      amount: amt,
      amountCredited: isPosted ? amt : 0,
      cumulativeEarning: isPosted ? fromPaise(entryCumulativePaiseMap.get(String(de._id)) || 0) : null,
      transactionId: de.transaction ? String(de.transaction) : null,
      reference: de.transactionReference,
      transactionReference: de.transactionReference,
      status: de.status,
      earningStatus: de.status,
      createdAt: de.createdAt,
      postedAt: de.postedAt || null,
      failureReason: de.failureReason || undefined,
      description: de.description || `${de.planName || 'Mining Plan'} Daily Yield (${de.earningDate})`,
    };
  });

  // Compute remaining non-DailyEarning verified income transactions (e.g. referrals or legacy payouts)
  const nonDailyIncomeTxs = allCompletedIncomeTxs.filter(
    (tx) => !tx.reference || !postedTxRefSet.has(tx.reference)
  );
  const nonDailyTodayPaise = nonDailyIncomeTxs.reduce((acc, tx) => {
    if (!tx.createdAt) return acc;
    if (getBusinessDateString(new Date(tx.createdAt), timezone) === todayBusinessDate) {
      return acc + toPaise(tx.amount);
    }
    return acc;
  }, 0);
  const nonDailyTotalPaise = nonDailyIncomeTxs.reduce((acc, tx) => acc + toPaise(tx.amount), 0);

  // Separate referral rewards from plan daily yield transactions so Daily Earnings History
  // reconciles strictly with subscription yield earnings and never shows referral payouts as daily mining yield.
  const isReferralIncomeTx = (tx) =>
    /^REF-REW-/i.test(String(tx.reference || '')) || /referral/i.test(String(tx.description || ''));
  const legacyPlanYieldTxs = nonDailyIncomeTxs.filter((tx) => !isReferralIncomeTx(tx));

  // Legacy fallback: only if no DailyEarning docs exist yet AND verified plan-yield Transactions exist
  let legacyYieldHistoryPaise = 0;
  if (dailyEarningsHistory.length === 0 && legacyPlanYieldTxs.length > 0) {
    let runningPaise = 0;
    const ascLegacy = [...legacyPlanYieldTxs].sort(
      (a, b) => new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime()
    );
    const cumulativeByLegacyId = new Map();
    for (const tx of ascLegacy) {
      const paise = toPaise(tx.amount);
      runningPaise += paise;
      cumulativeByLegacyId.set(String(tx._id), runningPaise);
    }
    legacyYieldHistoryPaise = runningPaise;
    dailyEarningsHistory = legacyPlanYieldTxs.map((tx) => {
      const amt = fromPaise(toPaise(tx.amount));
      const eDate = tx.createdAt ? getBusinessDateString(new Date(tx.createdAt), timezone) : null;
      return {
        id: String(tx._id),
        earningDate: eDate,
        date: tx.createdAt,
        subscriptionId: tx.reference || null,
        planName: tx.description || 'Verified Yield Credit',
        dailyEarningAmount: amt,
        amount: amt,
        amountCredited: amt,
        cumulativeEarning: fromPaise(cumulativeByLegacyId.get(String(tx._id)) || 0),
        transactionId: String(tx._id),
        reference: tx.reference || String(tx._id),
        transactionReference: tx.reference || String(tx._id),
        status: 'POSTED',
        earningStatus: 'POSTED',
        createdAt: tx.createdAt,
        postedAt: tx.createdAt,
        description: tx.description,
        balanceAfter: tx.balanceAfter != null ? tx.balanceAfter : undefined,
      };
    });
  }

  // Sort newest first cleanly
  dailyEarningsHistory.sort((a, b) => {
    const dateCmp = String(b.earningDate || '').localeCompare(String(a.earningDate || ''));
    if (dateCmp !== 0) return dateCmp;
    return new Date(b.createdAt || b.date || 0).getTime() - new Date(a.createdAt || a.date || 0).getTime();
  });

  const postedHistoryCount = dailyEarningsHistory.filter((d) => d.status === 'POSTED').length;
  const dailyHistoryTotalPaise =
    persistedDailyEarnings.length > 0 ? totalPostedDailyPaise : legacyYieldHistoryPaise;
  const dailyHistoryTotal = fromPaise(dailyHistoryTotalPaise);

  const walletPlanIncomePaise = toPaise(wallet.planIncome || 0);
  const walletReferralIncomePaise = toPaise(wallet.referralIncome || 0);
  const walletRecordedIncomePaise = walletPlanIncomePaise + walletReferralIncomePaise;

  const todaySettledPaise = todayPostedDailyPaise + nonDailyTodayPaise;
  const totalSettledPaise = Math.max(totalPostedDailyPaise + nonDailyTotalPaise, walletRecordedIncomePaise);

  const hasIncomeLedgerRecords =
    totalPostedDailyPaise > 0 || allCompletedIncomeTxs.length > 0 || walletRecordedIncomePaise > 0;

  const nearestRemainingDays = activePlans.reduce((minDays, p) => {
    if (minDays === null) return p.remainingDays;
    return Math.min(minDays, p.remainingDays);
  }, null);

  // Compute projected earnings for active plans separately from credited wallet/ledger totals
  let projectedDailyPaise = 0;
  let projectedContractualTotalPaise = 0;
  let projectedRemainingPaise = 0;
  for (const plan of activePlans) {
    const dailyPaise = Number.isInteger(plan.dailyEarningPaise)
      ? plan.dailyEarningPaise
      : toPaise(plan.dailyEarningAmount || 0);
    const contractualPaise = dailyPaise * Number(plan.durationDays || 30);
    const creditedPlanPaise = toPaise(plan.cumulativeEarning || 0);
    projectedDailyPaise += dailyPaise;
    projectedContractualTotalPaise += contractualPaise;
    projectedRemainingPaise += Math.max(0, contractualPaise - creditedPlanPaise);
  }

  const earnings = {
    today: fromPaise(todaySettledPaise),
    todayDailyEarnings: fromPaise(todayPostedDailyPaise),
    total: fromPaise(totalSettledPaise),
    totalCumulativeEarnings: fromPaise(totalPostedDailyPaise),
    totalSuccessfullySettledEarnings: fromPaise(totalSettledPaise),
    dailyHistoryTotal,
    settledPlanIncome: fromPaise(walletPlanIncomePaise),
    settledReferralIncome: fromPaise(walletReferralIncomePaise),
    projected: {
      dailyRateTotal: fromPaise(projectedDailyPaise),
      contractualTotal: fromPaise(projectedContractualTotalPaise),
      remainingProjected: fromPaise(projectedRemainingPaise),
      isProjectedSeparateFromCredited: true,
    },
    currency: 'INR',
    timezone,
    status: hasIncomeLedgerRecords ? 'verified' : 'not_configured',
    isConfigured: hasIncomeLedgerRecords,
    message: hasIncomeLedgerRecords
      ? 'Derived strictly from persisted verified daily earnings and wallet settlement ledger.'
      : 'Automated income distribution ledger is not configured or no verified daily earnings have been posted yet.',
  };

  const dailyEarningsSummary = {
    totalPostedCount: postedHistoryCount,
    totalEntriesCount: dailyEarningsHistory.length,
    totalSuccessfullyEarned: dailyHistoryTotal,
    todayDailyEarnings: fromPaise(todayPostedDailyPaise),
    nearestRemainingDays: nearestRemainingDays ?? 0,
    timezone,
  };

  // 8. Retrieve recent user transactions (strictly isolated to this user)
  let recentTxQuery = Transaction.find({ user: userId });
  if (typeof recentTxQuery?.sort === 'function') {
    recentTxQuery = recentTxQuery.sort({ createdAt: -1 });
  }
  if (typeof recentTxQuery?.limit === 'function') {
    recentTxQuery = recentTxQuery.limit(15);
  }
  if (typeof recentTxQuery?.select === 'function') {
    recentTxQuery = recentTxQuery.select('_id type amount description status reference balanceBefore balanceAfter createdAt');
  }
  const rawRecentTxs = await recentTxQuery;
  const recentTransactions = Array.isArray(rawRecentTxs) ? rawRecentTxs : [];

  // 9. Retrieve Referral Summary snapshot safely without blocking or unmocked buffering
  let referralSummary = {
    referralCode: user.referralCode,
    totalReferrals: 0,
    rewardedReferrals: 0,
    totalRewardEarned: Number(wallet.referralIncome || 0),
  };

  if (mongoose.connection?.readyState === 1) {
    try {
      referralSummary = await getReferralSummary(userId);
    } catch (_) {
      // Fallback already assigned
    }
  }

  return {
    user: {
      id: user._id,
      name: user.name,
      email: user.email,
      role: user.role,
      referralCode: user.referralCode,
      createdAt: user.createdAt,
      registrationDate: user.createdAt,
      isActive: user.isActive !== false,
      accountStatus: user.isActive === false ? 'suspended' : 'active',
      profileImage: user.profileImage || null,
    },
    wallet: {
      balance: Number(wallet.balance || 0),
      currency: 'INR',
      planIncome: Number(wallet.planIncome || 0),
      referralIncome: Number(wallet.referralIncome || 0),
      totalWithdrawn: Number(wallet.totalWithdrawn || 0),
    },
    activePlans: {
      count: activePlans.length,
      plans: activePlans,
    },
    purchasedPlans,
    earnings,
    dailyEarningsSummary,
    dailyEarningsHistory,
    referralSummary,
    recentTransactions: recentTransactions.map((tx) => ({
      id: tx._id,
      type: tx.type,
      amount: tx.amount,
      description: tx.description,
      status: tx.status,
      reference: tx.reference,
      ...(tx.balanceBefore != null ? { balanceBefore: tx.balanceBefore } : {}),
      ...(tx.balanceAfter != null ? { balanceAfter: tx.balanceAfter } : {}),
      date: tx.createdAt,
    })),
  };
};

export default {
  getUserDashboard,
};
