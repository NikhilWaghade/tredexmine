/**
 * ============================================================================
 * MINETRADES — STRICTLY READ-ONLY HISTORICAL PAYMENT RECONCILIATION AUDIT
 * ============================================================================
 *
 * Security & Safety Invariants:
 * 1. NEVER writes, updates, deletes, credits wallets, activates plans,
 *    backfills GatewayPaymentClaim, creates Razorpay orders, captures payments,
 *    or initiates refunds.
 * 2. Connects strictly with user-supplied read-only / restricted backup
 *    credentials via masked interactive prompt (never echoed or logged).
 * 3. Uses native MongoDB driver read queries only (`autoIndex: false`,
 *    `autoCreate: false`) so no collections or indexes are touched.
 * 4. Optional Razorpay gateway cross-check executes read-only GET requests
 *    (`orders.fetch`, `orders.fetchPayments`, `payments.fetch`,
 *     `payments.fetchMultipleRefund`) strictly when operator supplies keys.
 * ============================================================================
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline';
import mongoose from 'mongoose';
import Razorpay from 'razorpay';
import {
  classifyFinancialRecordProvenance,
  FINANCIAL_PROVENANCE,
} from '../src/config/financialProvenance.js';

const toPaise = (val) => {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100);
};

const fromPaise = (paise) => Math.round(Number(paise || 0)) / 100;

const maskIdentifier = (value) => {
  if (!value || typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (trimmed.length <= 6) return '***';
  return `${trimmed.slice(0, 3)}***${trimmed.slice(-3)}`;
};

const maskEmail = (email) => {
  if (!email || typeof email !== 'string') return '';
  const parts = email.trim().split('@');
  if (parts.length !== 2) return maskIdentifier(email);
  const local = parts[0];
  const maskedLocal =
    local.length <= 2 ? `${local[0] || '*'}*` : `${local.slice(0, 2)}***${local.slice(-1)}`;
  return `${maskedLocal}@${parts[1]}`;
};

const extractSafeDbDescriptor = (uri) => {
  try {
    const m = String(uri || '').trim().match(/^([^:]+):\/\/(?:[^@]+@)?([^/?]+)(\/[^?]*)?/);
    if (!m) return { host: 'unknown', dbName: 'unknown' };
    return {
      host: m[2] || 'unknown',
      dbName: m[3] ? m[3].replace(/^\//, '') || '(default)' : '(default)',
    };
  } catch {
    return { host: 'unknown', dbName: 'unknown' };
  }
};

/**
 * Fetch read-only gateway evidence for an orderId and/or paymentId when operator
 * has provided Razorpay API credentials. Never creates orders, captures, or refunds.
 */
const inspectGatewayOrderAndPaymentReadOnly = async (
  razorpay,
  { orderId, paymentId, expectedAmountPaise, expectedCurrency = 'INR' }
) => {
  if (!razorpay) {
    return {
      checked: false,
      classification: 'UNKNOWN_NO_GATEWAY_CHECK',
      reason: 'Razorpay API credentials not provided for read-only cross-check',
    };
  }

  const evidence = {
    checked: true,
    orderId: orderId || null,
    paymentId: paymentId || null,
    orderStatus: null,
    orderAttempts: null,
    gatewayPaymentsCount: 0,
    capturedPayments: [],
    refundedAmountPaise: 0,
    classification: 'UNKNOWN_PROVENANCE',
    mismatchDetails: [],
  };

  try {
    if (orderId && typeof razorpay.orders?.fetch === 'function') {
      const rzpOrder = await razorpay.orders.fetch(orderId);
      evidence.orderStatus = rzpOrder?.status || null;
      evidence.orderAttempts = rzpOrder?.attempts ?? null;
    }

    let orderPayments = [];
    if (orderId && typeof razorpay.orders?.fetchPayments === 'function') {
      const res = await razorpay.orders.fetchPayments(orderId);
      orderPayments = Array.isArray(res?.items) ? res.items : [];
      evidence.gatewayPaymentsCount = orderPayments.length;
    }

    if (paymentId && typeof razorpay.payments?.fetch === 'function') {
      const directPay = await razorpay.payments.fetch(paymentId);
      if (directPay && !orderPayments.some((p) => p.id === directPay.id)) {
        orderPayments.push(directPay);
      }
    }

    for (const p of orderPayments) {
      const pStatus = String(p?.status || '').toLowerCase();
      const refundedPaise = Number(p?.amount_refunded || 0);
      if (refundedPaise > 0) {
        evidence.refundedAmountPaise += refundedPaise;
      }
      if (pStatus === 'captured' || p?.captured === true || pStatus === 'refunded') {
        evidence.capturedPayments.push({
          id: p.id,
          orderId: p.order_id || null,
          status: p.status,
          amountPaise: Number(p.amount || 0),
          currency: p.currency || 'INR',
          amountRefundedPaise: refundedPaise,
          refundStatus: p.refund_status || null,
          method: p.method || null,
        });
      }
    }

    const capturedMatches = evidence.capturedPayments.filter((p) => {
      const amtOk =
        expectedAmountPaise === undefined || Number(p.amountPaise) === Number(expectedAmountPaise);
      const curOk = String(p.currency || '').toUpperCase() === String(expectedCurrency).toUpperCase();
      return amtOk && curOk;
    });

    if (evidence.refundedAmountPaise > 0) {
      evidence.classification = 'GATEWAY_REFUNDED';
    } else if (capturedMatches.length === 1) {
      evidence.classification = paymentId
        ? 'GATEWAY_VERIFIED_CAPTURED'
        : 'GATEWAY_CAPTURED_UNLINKED_IN_DB';
    } else if (capturedMatches.length > 1) {
      evidence.classification = 'GATEWAY_MULTIPLE_CAPTURED_ANOMALY';
    } else if (evidence.capturedPayments.length > 0) {
      evidence.classification = 'GATEWAY_AMOUNT_OR_CURRENCY_MISMATCH';
      evidence.mismatchDetails.push(
        `Expected ${expectedAmountPaise} ${expectedCurrency}, got ${evidence.capturedPayments
          .map((p) => `${p.amountPaise} ${p.currency}`)
          .join(', ')}`
      );
    } else if (
      String(evidence.orderStatus || '').toLowerCase() === 'created' &&
      Number(evidence.orderAttempts || 0) === 0 &&
      evidence.gatewayPaymentsCount === 0
    ) {
      evidence.classification = 'CONFIRMED_UNPAID_AT_GATEWAY';
    } else {
      evidence.classification = 'NO_CAPTURED_PAYMENT_AT_GATEWAY';
    }
  } catch (err) {
    evidence.classification = 'GATEWAY_LOOKUP_ERROR';
    evidence.error = err?.error?.description || err?.message || 'Razorpay lookup failed';
  }

  return evidence;
};

/**
 * Perform all 10 strictly read-only reconciliation checks against a MongoDB Db handle.
 *
 * @param {Object} params
 * @param {import('mongodb').Db} params.db
 * @param {Object|null} [params.razorpay=null]
 * @returns {Promise<Object>}
 */
export const auditHistoricalDatabase = async ({ db, razorpay = null } = {}) => {
  if (!db || typeof db.collection !== 'function') {
    throw new Error('Valid native MongoDB Db instance is required for read-only audit');
  }

  const safeFetch = async (colName) => {
    try {
      return await db.collection(colName).find({}).toArray();
    } catch (err) {
      if (err?.code === 26 || err?.codeName === 'NamespaceNotFound') return [];
      throw err;
    }
  };

  const [
    deposits,
    payments,
    transactions,
    wallets,
    withdrawals,
    userPlans,
    users,
    plans,
    claims,
    referralRewards,
    webhookEvents,
  ] = await Promise.all([
    safeFetch('deposits'),
    safeFetch('payments'),
    safeFetch('transactions'),
    safeFetch('wallets'),
    safeFetch('withdrawals'),
    safeFetch('userplans'),
    safeFetch('users'),
    safeFetch('plans'),
    safeFetch('gatewaypaymentclaims'),
    safeFetch('referralrewards'),
    safeFetch('webhookevents'),
  ]);

  const userById = new Map(users.map((u) => [String(u._id), u]));
  const walletById = new Map(wallets.map((w) => [String(w._id), w]));
  const walletByUserId = new Map();
  for (const w of wallets) {
    const k = String(w.user);
    if (!walletByUserId.has(k)) walletByUserId.set(k, []);
    walletByUserId.get(k).push(w);
  }
  const planById = new Map(plans.map((p) => [String(p._id), p]));
  const userPlanById = new Map(userPlans.map((up) => [String(up._id), up]));

  const txByRef = new Map();
  for (const tx of transactions) {
    const ref = typeof tx.reference === 'string' ? tx.reference.trim() : '';
    if (ref) {
      if (!txByRef.has(ref)) txByRef.set(ref, []);
      txByRef.get(ref).push(tx);
    }
  }

  const txByWalletId = new Map();
  const txByUserId = new Map();
  for (const tx of transactions) {
    if (tx.wallet) {
      const wk = String(tx.wallet);
      if (!txByWalletId.has(wk)) txByWalletId.set(wk, []);
      txByWalletId.get(wk).push(tx);
    }
    if (tx.user) {
      const uk = String(tx.user);
      if (!txByUserId.has(uk)) txByUserId.set(uk, []);
      txByUserId.get(uk).push(tx);
    }
  }

  const claimByPaymentId = new Map();
  for (const c of claims) {
    if (c.paymentId) {
      claimByPaymentId.set(String(c.paymentId).trim(), c);
    }
  }

  // Cache Razorpay read-only checks by `${orderId}|${paymentId}` to avoid redundant API calls
  const gatewayCache = new Map();
  const checkGatewayCached = async (opts) => {
    const cacheKey = `${opts.orderId || ''}|${opts.paymentId || ''}`;
    if (!gatewayCache.has(cacheKey)) {
      gatewayCache.set(cacheKey, await inspectGatewayOrderAndPaymentReadOnly(razorpay, opts));
    }
    return gatewayCache.get(cacheKey);
  };

  // =========================================================================
  // CHECK 1: Completed Razorpay deposits without verified payment IDs
  // =========================================================================
  const completedRazorpayDepositsMissingPaymentId = [];
  for (const d of deposits) {
    const isCompleted = ['completed', 'COMPLETED'].includes(String(d.status || ''));
    const isRazorpay = String(d.provider || '').toLowerCase() === 'razorpay';
    const paymentId = typeof d.paymentId === 'string' ? d.paymentId.trim() : '';
    if (!isCompleted || !isRazorpay || paymentId) continue;

    const matchingTxs = d.depositReference ? txByRef.get(String(d.depositReference).trim()) || [] : [];
    const userWallets = walletByUserId.get(String(d.user)) || [];
    const walletCreditedByOp = userWallets.some(
      (w) =>
        Array.isArray(w.processedOperations) &&
        w.processedOperations.includes(String(d.depositReference || ''))
    );
    const gatewayEvidence = await checkGatewayCached({
      orderId: d.orderId,
      paymentId: null,
      expectedAmountPaise: toPaise(d.amount),
      expectedCurrency: d.currency || 'INR',
    });

    completedRazorpayDepositsMissingPaymentId.push({
      depositId: String(d._id),
      depositReference: d.depositReference || null,
      orderId: d.orderId || null,
      userId: String(d.user),
      userEmailMasked: maskEmail(userById.get(String(d.user))?.email || ''),
      amount: d.amount,
      currency: d.currency || 'INR',
      status: d.status,
      provenance: classifyFinancialRecordProvenance(d, { kind: 'deposit' }),
      hasLedgerTransaction: matchingTxs.length > 0,
      ledgerTransactionCount: matchingTxs.length,
      walletCreditedByOp,
      gatewayEvidence,
      recommendedAction:
        gatewayEvidence.classification === 'CONFIRMED_UNPAID_AT_GATEWAY'
          ? 'QUARANTINE_CRITICAL_UNPAID_DEPOSIT_CREDITED_REQUIRES_ACCOUNTING_REVIEW'
          : gatewayEvidence.classification === 'GATEWAY_CAPTURED_UNLINKED_IN_DB'
            ? 'VERIFY_AND_LINK_CAPTURED_PAYMENT_ID_VIA_REVIEWED_ADMIN_RECONCILIATION'
            : 'QUARANTINE_UNKNOWN_PROVENANCE_PENDING_RAZORPAY_VERIFICATION',
    });
  }

  // =========================================================================
  // CHECK 2: Captured payments without corresponding wallet credits or plan records
  // =========================================================================
  const capturedPaymentsMissingActivation = [];
  for (const p of payments) {
    const status = String(p.status || '').toLowerCase();
    if (status !== 'captured' && status !== 'authorized') continue;

    const hasUserPlanId = Boolean(p.userPlan);
    const linkedUserPlan = hasUserPlanId ? userPlanById.get(String(p.userPlan)) : null;
    const isPlanMissing = status === 'captured' && (!hasUserPlanId || !linkedUserPlan);
    const gatewayEvidence = await checkGatewayCached({
      orderId: p.orderId,
      paymentId: p.paymentId,
      expectedAmountPaise: p.amountInPaise ?? toPaise(p.amount),
      expectedCurrency: p.currency || 'INR',
    });

    const userDoc = userById.get(String(p.user));
    const hasReferrer = Boolean(userDoc?.referredBy);
    const refRewardsForUser = referralRewards.filter(
      (r) => String(r.referredUser) === String(p.user)
    );
    const isGatewayMismatch =
      gatewayEvidence.checked &&
      gatewayEvidence.classification !== 'GATEWAY_VERIFIED_CAPTURED';

    if (isPlanMissing || status === 'authorized' || isGatewayMismatch) {
      capturedPaymentsMissingActivation.push({
        paymentObjectId: String(p._id),
        orderId: p.orderId || null,
        paymentId: p.paymentId || null,
        userId: String(p.user),
        amount: p.amount,
        status: p.status,
        linkedUserPlanId: p.userPlan ? String(p.userPlan) : null,
        userPlanExists: Boolean(linkedUserPlan),
        hasReferrer,
        referralRewardCount: refRewardsForUser.length,
        provenance: classifyFinancialRecordProvenance(p, { kind: 'payment' }),
        gatewayEvidence,
        recommendedAction:
          status === 'authorized'
            ? 'INSPECT_UNCAPTURED_AUTHORIZED_PAYMENT_AT_GATEWAY'
            : isPlanMissing
              ? 'VERIFY_GATEWAY_CAPTURE_AND_RECOVER_OR_QUARANTINE_PLAN_ACTIVATION'
              : 'QUARANTINE_PAYMENT_DUE_TO_GATEWAY_EVIDENCE_DISCREPANCY',
      });
    }
  }

  // Also check Deposits where a paymentId exists or webhook indicates capture, yet Deposit is NOT completed or lacks ledger/wallet credit
  const capturedDepositsMissingCreditOrLedger = [];
  for (const d of deposits) {
    if (String(d.provider || '').toLowerCase() !== 'razorpay') continue;
    const isCompleted = ['completed', 'COMPLETED'].includes(String(d.status || ''));
    const hasPid = Boolean(typeof d.paymentId === 'string' && d.paymentId.trim());
    const matchingTxs = d.depositReference ? txByRef.get(String(d.depositReference).trim()) || [] : [];

    if ((hasPid && !isCompleted) || (isCompleted && matchingTxs.length === 0)) {
      const gatewayEvidence = await checkGatewayCached({
        orderId: d.orderId,
        paymentId: d.paymentId,
        expectedAmountPaise: toPaise(d.amount),
        expectedCurrency: d.currency || 'INR',
      });
      capturedDepositsMissingCreditOrLedger.push({
        depositId: String(d._id),
        depositReference: d.depositReference || null,
        orderId: d.orderId || null,
        paymentId: d.paymentId || null,
        amount: d.amount,
        status: d.status,
        hasLedgerTransaction: matchingTxs.length > 0,
        provenance: classifyFinancialRecordProvenance(d, { kind: 'deposit' }),
        gatewayEvidence,
        recommendedAction: 'RUN_ADMIN_DEPOSIT_RECONCILIATION_AFTER_GATEWAY_EVIDENCE_CHECK',
      });
    }
  }

  // =========================================================================
  // CHECK 3: Duplicate payment IDs across deposits and payments
  // =========================================================================
  const paymentIdOccurrences = new Map();
  for (const d of deposits) {
    const pid = typeof d.paymentId === 'string' ? d.paymentId.trim() : '';
    if (!pid) continue;
    if (!paymentIdOccurrences.has(pid)) paymentIdOccurrences.set(pid, []);
    paymentIdOccurrences.get(pid).push({
      entityType: 'deposit',
      id: String(d._id),
      reference: d.depositReference || null,
      orderId: d.orderId || null,
      status: d.status,
      amount: d.amount,
      userId: String(d.user),
    });
  }
  for (const p of payments) {
    const pid = typeof p.paymentId === 'string' ? p.paymentId.trim() : '';
    if (!pid) continue;
    if (!paymentIdOccurrences.has(pid)) paymentIdOccurrences.set(pid, []);
    paymentIdOccurrences.get(pid).push({
      entityType: 'payment',
      id: String(p._id),
      reference: p.orderId || null,
      orderId: p.orderId || null,
      status: p.status,
      amount: p.amount,
      userId: String(p.user),
    });
  }

  const duplicatePaymentIds = [];
  for (const [paymentId, occurrences] of paymentIdOccurrences.entries()) {
    if (occurrences.length > 1) {
      const entityTypes = Array.from(new Set(occurrences.map((o) => o.entityType)));
      duplicatePaymentIds.push({
        paymentId,
        occurrenceCount: occurrences.length,
        isCrossCollectionCollision: entityTypes.length > 1,
        entityTypes,
        occurrences,
        recommendedAction:
          'QUARANTINE_DUPLICATE_PAYMENT_ID_RECORDS_AND_VERIFY_SINGLE_OWNER_AT_RAZORPAY',
      });
    }
  }

  // =========================================================================
  // CHECK 4: Duplicate or inconsistent ledger references
  // =========================================================================
  const duplicateLedgerReferences = [];
  for (const [ref, rows] of txByRef.entries()) {
    if (rows.length > 1) {
      duplicateLedgerReferences.push({
        reference: ref,
        count: rows.length,
        transactionIds: rows.map((r) => String(r._id)),
        amounts: rows.map((r) => r.amount),
        types: rows.map((r) => r.type),
        recommendedAction:
          'RESOLVE_DUPLICATE_TRANSACTION_REFERENCES_BEFORE_CREATING_UNIQUE_REFERENCE_INDEX',
      });
    }
  }

  const blankOrNullLedgerReferences = [];
  const arithmeticOrChainInconsistencies = [];
  for (const tx of transactions) {
    const hasMissingOrNullRef = tx.reference === null || tx.reference === undefined;
    const isEmptyRef = typeof tx.reference === 'string' && tx.reference.trim() === '';
    const hasWhitespacePadding =
      typeof tx.reference === 'string' && tx.reference !== tx.reference.trim();
    if (hasMissingOrNullRef || isEmptyRef || hasWhitespacePadding) {
      blankOrNullLedgerReferences.push({
        transactionId: String(tx._id),
        userId: String(tx.user),
        referenceType: tx.reference === null ? 'null' : typeof tx.reference,
        issue: hasMissingOrNullRef
          ? 'NULL_OR_UNDEFINED_REFERENCE'
          : isEmptyRef
            ? 'EMPTY_STRING_REFERENCE'
            : 'WHITESPACE_PADDED_REFERENCE',
        amount: tx.amount,
        type: tx.type,
        status: tx.status,
      });
    }

    if (tx.balanceBefore !== undefined && tx.balanceAfter !== undefined) {
      const beforePaise = toPaise(tx.balanceBefore);
      const afterPaise = toPaise(tx.balanceAfter);
      const amtPaise = toPaise(tx.amount);
      const expectedAfterPaise =
        tx.type === 'credit' ? beforePaise + amtPaise : beforePaise - amtPaise;
      if (tx.status !== 'failed' && expectedAfterPaise !== afterPaise) {
        arithmeticOrChainInconsistencies.push({
          transactionId: String(tx._id),
          walletId: String(tx.wallet),
          reference: tx.reference || null,
          issue: 'BALANCE_BEFORE_AFTER_ARITHMETIC_MISMATCH',
          balanceBefore: tx.balanceBefore,
          amount: tx.amount,
          type: tx.type,
          balanceAfter: tx.balanceAfter,
          expectedBalanceAfter: fromPaise(expectedAfterPaise),
        });
      }
    }
  }

  // Chronological per-wallet ledger chain continuity check
  for (const [walletId, wTxs] of txByWalletId.entries()) {
    const ordered = [...wTxs]
      .filter((t) => t.status !== 'failed')
      .sort((a, b) => new Date(a.createdAt || 0) - new Date(b.createdAt || 0));
    for (let i = 0; i < ordered.length - 1; i++) {
      const curr = ordered[i];
      const next = ordered[i + 1];
      if (curr.balanceAfter !== undefined && next.balanceBefore !== undefined) {
        if (toPaise(curr.balanceAfter) !== toPaise(next.balanceBefore)) {
          arithmeticOrChainInconsistencies.push({
            walletId,
            issue: 'CHRONOLOGICAL_CHAIN_DISCONTINUITY',
            priorTxId: String(curr._id),
            priorRef: curr.reference || null,
            priorBalanceAfter: curr.balanceAfter,
            nextTxId: String(next._id),
            nextRef: next.reference || null,
            nextBalanceBefore: next.balanceBefore,
          });
        }
      }
    }
  }

  // =========================================================================
  // CHECK 5: Wallet balance and transaction ledger mismatches
  // =========================================================================
  const walletLedgerMismatches = [];
  for (const w of wallets) {
    const wIdStr = String(w._id);
    const uIdStr = String(w.user);
    const matchingTxs = transactions.filter(
      (t) => String(t.wallet) === wIdStr || (!t.wallet && String(t.user) === uIdStr)
    );

    let netNonFailedPaise = 0;
    let completedCreditPaise = 0;
    let completedDebitPaise = 0;
    let pendingDebitPaise = 0;

    for (const t of matchingTxs) {
      if (t.status === 'failed') continue;
      const amtPaise = toPaise(t.amount);
      if (t.type === 'credit') {
        netNonFailedPaise += amtPaise;
        if (t.status === 'completed') completedCreditPaise += amtPaise;
      } else if (t.type === 'debit') {
        netNonFailedPaise -= amtPaise;
        if (t.status === 'completed') completedDebitPaise += amtPaise;
        else if (t.status === 'pending') pendingDebitPaise += amtPaise;
      }
    }

    const walletBalancePaise = toPaise(w.balance || 0);
    const discrepancyPaise = walletBalancePaise - netNonFailedPaise;

    const orderedCompletedOrPending = [...matchingTxs]
      .filter((t) => t.status !== 'failed' && t.balanceAfter !== undefined)
      .sort((a, b) => new Date(a.createdAt || 0) - new Date(b.createdAt || 0));
    const terminalTx =
      orderedCompletedOrPending.length > 0
        ? orderedCompletedOrPending[orderedCompletedOrPending.length - 1]
        : null;
    const terminalMismatch =
      terminalTx && toPaise(terminalTx.balanceAfter) !== walletBalancePaise;

    if (discrepancyPaise !== 0 || terminalMismatch) {
      walletLedgerMismatches.push({
        walletId: wIdStr,
        userId: uIdStr,
        userEmailMasked: maskEmail(userById.get(uIdStr)?.email || ''),
        storedWalletBalance: w.balance,
        computedLedgerNetBalance: fromPaise(netNonFailedPaise),
        discrepancyAmount: fromPaise(discrepancyPaise),
        completedCredits: fromPaise(completedCreditPaise),
        completedDebits: fromPaise(completedDebitPaise),
        pendingWithdrawalDebits: fromPaise(pendingDebitPaise),
        transactionCount: matchingTxs.length,
        latestTxBalanceAfter: terminalTx ? terminalTx.balanceAfter : null,
        latestTxRef: terminalTx ? terminalTx.reference || null : null,
        provenance: classifyFinancialRecordProvenance(w, { kind: 'deposit' }),
        recommendedAction:
          'AUDIT_LEDGER_HISTORY_AND_MISSING_TRANSACTIONS_BEFORE_BALANCE_CORRECTION',
      });
    }
  }

  // =========================================================================
  // CHECK 6: Historical payment claims missing from GatewayPaymentClaim
  // =========================================================================
  const missingGatewayPaymentClaims = [];
  const duplicatePidSet = new Set(duplicatePaymentIds.map((d) => d.paymentId));

  for (const d of deposits) {
    const pid = typeof d.paymentId === 'string' ? d.paymentId.trim() : '';
    if (!pid || String(d.provider || '').toLowerCase() !== 'razorpay') continue;
    if (!claimByPaymentId.has(pid)) {
      missingGatewayPaymentClaims.push({
        paymentId: pid,
        entityType: 'deposit',
        entityId: String(d._id),
        reference: d.depositReference || null,
        status: d.status,
        hasCollision: duplicatePidSet.has(pid),
        recommendedAction: duplicatePidSet.has(pid)
          ? 'HOLD_BACKFILL_UNTIL_DUPLICATE_PAYMENT_ID_CONFLICT_RESOLVED'
          : 'ELIGIBLE_FOR_REVIEWED_CLAIM_BACKFILL',
      });
    }
  }

  for (const p of payments) {
    const pid = typeof p.paymentId === 'string' ? p.paymentId.trim() : '';
    if (!pid) continue;
    const gw = String(p.gateway || 'razorpay').toLowerCase();
    if (gw !== 'razorpay') continue;
    if (!claimByPaymentId.has(pid)) {
      missingGatewayPaymentClaims.push({
        paymentId: pid,
        entityType: 'payment',
        entityId: String(p._id),
        reference: p.orderId || null,
        status: p.status,
        hasCollision: duplicatePidSet.has(pid),
        recommendedAction: duplicatePidSet.has(pid)
          ? 'HOLD_BACKFILL_UNTIL_DUPLICATE_PAYMENT_ID_CONFLICT_RESOLVED'
          : 'ELIGIBLE_FOR_REVIEWED_CLAIM_BACKFILL',
      });
    }
  }

  // =========================================================================
  // CHECK 7: Refunded payments and corresponding financial adjustments
  // =========================================================================
  const refundedPaymentsAudit = [];
  const refundWebhooks = webhookEvents.filter((e) =>
    String(e.eventType || '').toLowerCase().includes('refund')
  );

  for (const p of payments) {
    const status = String(p.status || '').toLowerCase();
    const isMetaRefunded =
      Boolean(p.metadata?.refundStatus) || Number(p.metadata?.amountRefundedPaise || 0) > 0;
    const gatewayEvidence = await checkGatewayCached({
      orderId: p.orderId,
      paymentId: p.paymentId,
      expectedAmountPaise: p.amountInPaise ?? toPaise(p.amount),
      expectedCurrency: p.currency || 'INR',
    });
    const isGatewayRefunded = gatewayEvidence.refundedAmountPaise > 0;

    if (status === 'refunded' || isMetaRefunded || isGatewayRefunded) {
      const linkedPlan = p.userPlan ? userPlanById.get(String(p.userPlan)) : null;
      const linkedRewards = referralRewards.filter(
        (r) => String(r.qualifyingPayment) === String(p._id) || String(r.referredUser) === String(p.user)
      );
      refundedPaymentsAudit.push({
        paymentObjectId: String(p._id),
        orderId: p.orderId || null,
        paymentId: p.paymentId || null,
        userId: String(p.user),
        amount: p.amount,
        dbStatus: p.status,
        linkedUserPlanId: linkedPlan ? String(linkedPlan._id) : null,
        linkedUserPlanStatus: linkedPlan?.status || null,
        referralRewardCount: linkedRewards.length,
        gatewayRefundedAmount: fromPaise(gatewayEvidence.refundedAmountPaise),
        hasUnadjustedActivePlan: Boolean(linkedPlan && linkedPlan.status === 'active'),
        recommendedAction:
          linkedPlan && linkedPlan.status === 'active'
            ? 'QUARANTINE_ACTIVE_PLAN_LINKED_TO_REFUNDED_PAYMENT_AND_REVIEW_REFERRAL'
            : 'VERIFY_REFUND_LEDGER_ADJUSTMENT_COMPLETE',
      });
    }
  }

  for (const d of deposits) {
    const isDepositRefunded =
      Boolean(d.metadata?.refundStatus) || Number(d.metadata?.amountRefundedPaise || 0) > 0;
    if (isDepositRefunded) {
      refundedPaymentsAudit.push({
        depositId: String(d._id),
        depositReference: d.depositReference || null,
        orderId: d.orderId || null,
        paymentId: d.paymentId || null,
        userId: String(d.user),
        amount: d.amount,
        dbStatus: d.status,
        requiresManualAdjustmentReview: true,
        recommendedAction: 'REVIEW_DEPOSIT_REFUND_AND_WALLET_RECONCILIATION',
      });
    }
  }

  // =========================================================================
  // CHECK 8: Test-mode payments mixed with production records
  // =========================================================================
  const provenanceSummary = {
    deposits: {},
    payments: {},
    wallets: {},
    withdrawals: {},
    userPlans: {},
  };
  const mixedEnvironmentFindings = [];

  const tallyProvenance = (bucket, records, kind) => {
    for (const r of records) {
      const cls = classifyFinancialRecordProvenance(r, { kind });
      bucket[cls] = (bucket[cls] || 0) + 1;
    }
  };
  tallyProvenance(provenanceSummary.deposits, deposits, 'deposit');
  tallyProvenance(provenanceSummary.payments, payments, 'payment');
  tallyProvenance(provenanceSummary.wallets, wallets, 'deposit');
  tallyProvenance(provenanceSummary.withdrawals, withdrawals, 'withdrawal');
  tallyProvenance(provenanceSummary.userPlans, userPlans, 'payment');

  const isTestLikeProvenance = (cls) =>
    [
      FINANCIAL_PROVENANCE.VERIFIED_SANDBOX,
      FINANCIAL_PROVENANCE.STAGING,
      FINANCIAL_PROVENANCE.MOCK,
    ].includes(cls);

  for (const d of deposits) {
    const depProv = classifyFinancialRecordProvenance(d, { kind: 'deposit' });
    const w = walletById.get(String(d.wallet)) || (walletByUserId.get(String(d.user)) || [])[0];
    const walletProv = w ? classifyFinancialRecordProvenance(w, { kind: 'deposit' }) : null;

    if (
      depProv === FINANCIAL_PROVENANCE.CONTRADICTORY ||
      (isTestLikeProvenance(depProv) && walletProv === FINANCIAL_PROVENANCE.VERIFIED_LIVE) ||
      (depProv === FINANCIAL_PROVENANCE.VERIFIED_LIVE && isTestLikeProvenance(walletProv)) ||
      (isTestLikeProvenance(depProv) && ['completed', 'COMPLETED'].includes(d.status))
    ) {
      mixedEnvironmentFindings.push({
        recordType: 'deposit',
        id: String(d._id),
        reference: d.depositReference || null,
        status: d.status,
        amount: d.amount,
        recordProvenance: depProv,
        walletProvenance: walletProv,
        isTestFlag: d.isTest,
        environment: d.environment || null,
        gatewayMode: d.gatewayMode || null,
      });
    }
  }

  for (const p of payments) {
    const payProv = classifyFinancialRecordProvenance(p, { kind: 'payment' });
    const w = (walletByUserId.get(String(p.user)) || [])[0];
    const walletProv = w ? classifyFinancialRecordProvenance(w, { kind: 'deposit' }) : null;

    if (
      payProv === FINANCIAL_PROVENANCE.CONTRADICTORY ||
      (isTestLikeProvenance(payProv) && walletProv === FINANCIAL_PROVENANCE.VERIFIED_LIVE) ||
      (isTestLikeProvenance(payProv) && p.status === 'captured')
    ) {
      mixedEnvironmentFindings.push({
        recordType: 'payment',
        id: String(p._id),
        reference: p.orderId || null,
        status: p.status,
        amount: p.amount,
        recordProvenance: payProv,
        walletProvenance: walletProv,
        isTestFlag: p.isTest,
        environment: p.environment || null,
        gatewayMode: p.gatewayMode || null,
      });
    }
  }

  // =========================================================================
  // CHECK 9: Orphaned wallet records (and orphaned user/plan references)
  // =========================================================================
  const orphanedWallets = [];
  for (const w of wallets) {
    const userExists = userById.has(String(w.user));
    if (!userExists) {
      orphanedWallets.push({
        walletId: String(w._id),
        missingUserId: String(w.user),
        balance: w.balance,
        totalWithdrawn: w.totalWithdrawn || 0,
        transactionCount: (txByWalletId.get(String(w._id)) || []).length,
        recommendedAction: 'QUARANTINE_ORPHANED_WALLET_RETAIN_FOR_AUDIT_DO_NOT_DELETE',
      });
    }
  }

  const duplicateUserWallets = [];
  for (const [uId, list] of walletByUserId.entries()) {
    if (list.length > 1) {
      duplicateUserWallets.push({
        userId: uId,
        walletIds: list.map((w) => String(w._id)),
        balances: list.map((w) => w.balance),
      });
    }
  }

  const orphanedPlanOrDepositRefs = [];
  for (const up of userPlans) {
    if (!userById.has(String(up.user)) || (up.plan && !planById.has(String(up.plan)))) {
      orphanedPlanOrDepositRefs.push({
        recordType: 'userPlan',
        id: String(up._id),
        missingUser: !userById.has(String(up.user)),
        missingPlan: Boolean(up.plan && !planById.has(String(up.plan))),
      });
    }
  }

  // =========================================================================
  // CHECK 10: Unverified or inconsistent completed withdrawals
  // =========================================================================
  const inconsistentWithdrawals = [];
  const totalWithdrawnSumByUser = new Map();

  for (const wth of withdrawals) {
    const st = String(wth.status || '').toUpperCase();
    const wthRef = wth.withdrawalReference || null;
    const matchingDebitTxs = wthRef ? txByRef.get(wthRef) || [] : [];
    const matchingRefundTxs = wthRef ? txByRef.get(`REFUND-${wthRef}`) || [] : [];

    if (st === 'COMPLETED') {
      totalWithdrawnSumByUser.set(
        String(wth.user),
        (totalWithdrawnSumByUser.get(String(wth.user)) || 0) + toPaise(wth.amount)
      );

      const issues = [];
      if (!wth.utr || !String(wth.utr).trim()) issues.push('MISSING_UTR');
      if (!wth.payoutVerificationSource || !String(wth.payoutVerificationSource).trim()) {
        issues.push('MISSING_PAYOUT_VERIFICATION_SOURCE');
      }
      if (!wth.payoutVerifiedAt) issues.push('MISSING_PAYOUT_VERIFIED_AT');
      if (!wth.payoutVerifiedBy) issues.push('MISSING_PAYOUT_VERIFIED_BY');
      if (!wth.payoutDetails?.encryptedData) issues.push('MISSING_ENCRYPTED_PAYOUT_DATA');
      if (matchingDebitTxs.length === 0) issues.push('MISSING_DEBIT_TRANSACTION_LEDGER');
      if (matchingDebitTxs.some((t) => String(t.status) !== 'completed')) {
        issues.push('DEBIT_TRANSACTION_NOT_MARKED_COMPLETED');
      }

      if (issues.length > 0) {
        inconsistentWithdrawals.push({
          withdrawalId: String(wth._id),
          withdrawalReference: wthRef,
          userId: String(wth.user),
          amount: wth.amount,
          status: wth.status,
          issues,
          provenance: classifyFinancialRecordProvenance(wth, { kind: 'withdrawal' }),
          recommendedAction: 'RECONCILE_COMPLETED_WITHDRAWAL_EVIDENCE_AND_LEDGER',
        });
      }
    } else if (['CANCELLED', 'REJECTED', 'FAILED'].includes(st)) {
      const issues = [];
      if (wth.refundIssued !== true) issues.push('REFUND_NOT_MARKED_ISSUED');
      if (matchingRefundTxs.length === 0) issues.push('MISSING_REFUND_CREDIT_TRANSACTION');
      if (issues.length > 0) {
        inconsistentWithdrawals.push({
          withdrawalId: String(wth._id),
          withdrawalReference: wthRef,
          userId: String(wth.user),
          amount: wth.amount,
          status: wth.status,
          issues,
          recommendedAction: 'RUN_WITHDRAWAL_REFUND_FORWARD_RECOVERY_AUDIT',
        });
      }
    }
  }

  for (const w of wallets) {
    const storedTotalPaise = toPaise(w.totalWithdrawn || 0);
    const computedCompletedPaise = totalWithdrawnSumByUser.get(String(w.user)) || 0;
    if (storedTotalPaise !== computedCompletedPaise) {
      inconsistentWithdrawals.push({
        recordType: 'wallet_totalWithdrawn_mismatch',
        walletId: String(w._id),
        userId: String(w.user),
        storedTotalWithdrawn: w.totalWithdrawn || 0,
        computedCompletedWithdrawals: fromPaise(computedCompletedPaise),
        issues: ['WALLET_TOTAL_WITHDRAWN_MISMATCH'],
        recommendedAction: 'VERIFY_COMPLETED_WITHDRAWAL_TOTALS',
      });
    }
  }

  return {
    generatedAt: new Date().toISOString(),
    readOnly: true,
    gatewayCrossCheckEnabled: Boolean(razorpay),
    collectionCounts: {
      deposits: deposits.length,
      payments: payments.length,
      transactions: transactions.length,
      wallets: wallets.length,
      withdrawals: withdrawals.length,
      userPlans: userPlans.length,
      users: users.length,
      plans: plans.length,
      gatewayPaymentClaims: claims.length,
      referralRewards: referralRewards.length,
      webhookEvents: webhookEvents.length,
    },
    provenanceSummary,
    summaryCounts: {
      completedRazorpayDepositsMissingPaymentId: completedRazorpayDepositsMissingPaymentId.length,
      capturedPaymentsMissingActivation: capturedPaymentsMissingActivation.length,
      capturedDepositsMissingCreditOrLedger: capturedDepositsMissingCreditOrLedger.length,
      duplicatePaymentIds: duplicatePaymentIds.length,
      duplicateLedgerReferences: duplicateLedgerReferences.length,
      blankOrNullLedgerReferences: blankOrNullLedgerReferences.length,
      arithmeticOrChainInconsistencies: arithmeticOrChainInconsistencies.length,
      walletLedgerMismatches: walletLedgerMismatches.length,
      missingGatewayPaymentClaims: missingGatewayPaymentClaims.length,
      refundedPaymentsAudit: refundedPaymentsAudit.length,
      refundWebhookEvents: refundWebhooks.length,
      mixedEnvironmentFindings: mixedEnvironmentFindings.length,
      orphanedWallets: orphanedWallets.length,
      duplicateUserWallets: duplicateUserWallets.length,
      orphanedPlanOrDepositRefs: orphanedPlanOrDepositRefs.length,
      inconsistentWithdrawals: inconsistentWithdrawals.length,
    },
    findings: {
      completedRazorpayDepositsMissingPaymentId,
      capturedPaymentsMissingActivation,
      capturedDepositsMissingCreditOrLedger,
      duplicatePaymentIds,
      duplicateLedgerReferences,
      blankOrNullLedgerReferences,
      arithmeticOrChainInconsistencies,
      walletLedgerMismatches,
      missingGatewayPaymentClaims,
      refundedPaymentsAudit,
      mixedEnvironmentFindings,
      orphanedWallets,
      duplicateUserWallets,
      orphanedPlanOrDepositRefs,
      inconsistentWithdrawals,
    },
  };
};

const promptInput = (question, { hidden = false } = {}) =>
  new Promise((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: Boolean(process.stdin.isTTY),
    });

    if (!hidden || !process.stdin.isTTY) {
      rl.question(question, (answer) => {
        rl.close();
        resolve(String(answer || '').trim());
      });
      return;
    }

    process.stdout.write(question);
    const stdin = process.stdin;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');

    let value = '';
    const onData = (ch) => {
      if (ch === '\r' || ch === '\n' || ch === '\u0004') {
        stdin.setRawMode(false);
        stdin.pause();
        stdin.removeListener('data', onData);
        process.stdout.write('\n');
        rl.close();
        resolve(value.trim());
      } else if (ch === '\u0003') {
        stdin.setRawMode(false);
        process.stdout.write('\n');
        process.exit(130);
      } else if (ch === '\u007f' || ch === '\b') {
        value = value.slice(0, -1);
      } else {
        value += ch;
      }
    };
    stdin.on('data', onData);
  });

const runCli = async () => {
  console.log('==================================================================');
  console.log('Minetrades — Read-Only Historical Financial Reconciliation Audit');
  console.log('Credentials are masked and NEVER stored or printed.');
  console.log('==================================================================');

  const inputMode = await promptInput(
    'Provide MongoDB URI directly (1) or build from host/user/db (2)? [1/2]: '
  );

  let mongoUri = '';
  if (inputMode === '2') {
    const host = await promptInput('Cluster host (e.g. cluster0.5wszxah.mongodb.net): ');
    const dbName =
      (await promptInput('Target database name [minetrades_restore_verify]: ')) ||
      'minetrades_restore_verify';
    const user = await promptInput('Restricted backup DB username (hidden): ', { hidden: true });
    const pass = await promptInput('Restricted backup DB password (hidden): ', { hidden: true });
    mongoUri = `mongodb+srv://${encodeURIComponent(user)}:${encodeURIComponent(
      pass
    )}@${host}/${encodeURIComponent(dbName)}?retryWrites=true&w=majority`;
  } else {
    mongoUri = await promptInput('Restricted MongoDB URI (hidden): ', { hidden: true });
  }

  if (!mongoUri) {
    throw new Error('MongoDB connection URI is required.');
  }

  const targetInfo = extractSafeDbDescriptor(mongoUri);
  console.log(
    `[Audit] Connecting read-only (secondaryPreferred) to host=${targetInfo.host} database="${targetInfo.dbName}"...`
  );

  const rzpKeyId = await promptInput(
    'Optional read-only Razorpay Key ID for gateway cross-check (hidden, Enter to skip): ',
    { hidden: true }
  );
  let rzpClient = null;
  if (rzpKeyId) {
    const rzpKeySecret = await promptInput('Razorpay Key Secret (hidden): ', { hidden: true });
    if (rzpKeySecret) {
      rzpClient = new Razorpay({ key_id: rzpKeyId, key_secret: rzpKeySecret });
    }
  }

  const conn = await mongoose
    .createConnection(mongoUri, {
      autoIndex: false,
      autoCreate: false,
      readPreference: 'secondaryPreferred',
      serverSelectionTimeoutMS: 10000,
    })
    .asPromise();

  try {
    const report = await auditHistoricalDatabase({
      db: conn.db,
      razorpay: rzpClient,
    });
    console.log(
      JSON.stringify(
        {
          target: targetInfo,
          ...report,
        },
        null,
        2
      )
    );
  } finally {
    await conn.close();
  }
};

const isDirectRun =
  process.argv[1] &&
  (fileURLToPath(import.meta.url) === path.resolve(process.argv[1]) ||
    process.argv[1].endsWith('historicalReconciliationAudit.js'));

if (isDirectRun) {
  runCli().catch((err) => {
    console.error('[HistoricalAudit] Error:', err.message);
    process.exit(1);
  });
}

export default {
  auditHistoricalDatabase,
};
