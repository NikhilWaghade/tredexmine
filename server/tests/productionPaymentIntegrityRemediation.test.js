/**
 * ============================================================================
 * PRODUCTION PAYMENT INTEGRITY & RELEASE BLOCKER REMEDIATION TESTS
 * File: server/tests/productionPaymentIntegrityRemediation.test.js
 *
 * Strictly uses mocked gateway responses and disposable in-memory MongoDB.
 * NEVER connects to production MongoDB or live Razorpay APIs.
 * ============================================================================
 */

import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import app from '../src/app.js';
import {
  verifyRequiredIntegrityIndexes,
  getIntegrityIndexStatus,
  isIntegrityIndexesReady,
  resetIntegrityIndexStatus,
} from '../src/config/db.js';
import { planOrApplyIndexMigration } from '../scripts/verifyAndMigrateIndexes.js';
import {
  setRazorpayInstance,
  verifyRazorpayCapturedPaymentEvidence,
  resolveCapturedPaymentForRazorpayOrder,
} from '../src/config/razorpay.js';
import { getEffectiveEncryptionKeySource, encryptPayoutData, decryptPayoutData } from '../src/utils/cryptoService.js';
import {
  classifyFinancialRecordProvenance,
  summarizeLegacyProvenanceRecords,
  FINANCIAL_PROVENANCE,
} from '../src/config/financialProvenance.js';
import { isFinancialOperationsEnabled } from '../src/config/validateEnv.js';
import { generateAccessToken } from '../src/utils/tokenService.js';
import {
  createDepositIntent,
  verifyDeposit,
  processDepositCredit,
  reconcileDepositRecord,
} from '../src/services/walletService.js';
import {
  createPaymentOrder,
  verifyPayment,
  handleWebhookEvent,
} from '../src/services/paymentService.js';
import { purchasePlan } from '../src/services/planService.js';
import { processDailyEarningForSubscription } from '../src/services/dailyEarningService.js';
import { reconcileSingleStaleWebhookEvent } from '../src/services/webhookReconciliationService.js';

import { User } from '../src/models/User.js';
import { Wallet } from '../src/models/Wallet.js';
import { Deposit } from '../src/models/Deposit.js';
import { Payment } from '../src/models/Payment.js';
import { Plan } from '../src/models/Plan.js';
import { UserPlan } from '../src/models/UserPlan.js';
import { Transaction } from '../src/models/Transaction.js';
import { WebhookEvent } from '../src/models/WebhookEvent.js';
import { ReferralReward } from '../src/models/ReferralReward.js';
import { Withdrawal } from '../src/models/Withdrawal.js';
import { DailyEarning } from '../src/models/DailyEarning.js';
import { AuditLog } from '../src/models/AuditLog.js';

const PROD_ENV = {
  NODE_ENV: 'production',
  MONGODB_URI: 'mongodb+srv://prod:pass@cluster.mongodb.net/minetrades_prod?retryWrites=true&w=majority',
  JWT_SECRET: 'prod_remediation_jwt_access_secret_32_chars_min_01',
  JWT_REFRESH_SECRET: 'prod_remediation_jwt_refresh_secret_32_chars_02',
  RAZORPAY_KEY_ID: 'rzp_live_remediationTestKey1234',
  RAZORPAY_KEY_SECRET: 'rzp_live_remediationSecret_567890',
  RAZORPAY_WEBHOOK_SECRET: 'prod_remediation_webhook_secret_32_chars_long_xyz',
  CLIENT_URL: 'https://minetrades.in',
};

const signPayment = (orderId, paymentId, secret = PROD_ENV.RAZORPAY_KEY_SECRET) =>
  crypto.createHmac('sha256', secret).update(`${orderId}|${paymentId}`).digest('hex');

const signWebhook = (rawBody, secret = PROD_ENV.RAZORPAY_WEBHOOK_SECRET) =>
  crypto.createHmac('sha256', secret).update(rawBody).digest('hex');

describe('Production Payment Integrity & Release Blocker Remediation', () => {
  let server;
  let baseUrl;
  let origEnv;

  const userId = new mongoose.Types.ObjectId();
  const otherUserId = new mongoose.Types.ObjectId();
  const adminId = new mongoose.Types.ObjectId();
  const planId = new mongoose.Types.ObjectId();
  const otherPlanId = new mongoose.Types.ObjectId();

  let userToken;

  // Mocked stores
  let users;
  let wallets;
  let deposits;
  let payments;
  let plans;
  let userPlans;
  let transactions;
  let webhookEvents;
  let referralRewards;
  let dailyEarnings;
  let auditLogs;

  // Original Mongoose static functions
  let originals;

  before(async () => {
    origEnv = { ...process.env };
    Object.assign(process.env, PROD_ENV);
    delete process.env.APP_ENV;
    delete process.env.ENCRYPTION_KEY;
    delete process.env.RAZORPAY_TEST_MODE_ALLOWED;
    process.env.FINANCIAL_OPERATIONS_ENABLED = 'true';

    userToken = generateAccessToken({ id: userId, role: 'user' });

    originals = {
      UserFindById: User.findById,
      WalletFindOne: Wallet.findOne,
      WalletFindOneAndUpdate: Wallet.findOneAndUpdate,
      WalletCreate: Wallet.create,
      DepositCreate: Deposit.create,
      DepositFindOne: Deposit.findOne,
      DepositFindById: Deposit.findById,
      DepositFindOneAndUpdate: Deposit.findOneAndUpdate,
      DepositUpdateOne: Deposit.updateOne,
      PaymentCreate: Payment.create,
      PaymentFindOne: Payment.findOne,
      PlanFindOne: Plan.findOne,
      PlanFindById: Plan.findById,
      UserPlanCreate: UserPlan.create,
      UserPlanFindOne: UserPlan.findOne,
      UserPlanFindById: UserPlan.findById,
      TransactionCreate: Transaction.create,
      TransactionFindOne: Transaction.findOne,
      TransactionFind: Transaction.find,
      WebhookEventCreate: WebhookEvent.create,
      WebhookEventFindOne: WebhookEvent.findOne,
      WebhookEventFindOneAndUpdate: WebhookEvent.findOneAndUpdate,
      WebhookEventUpdateOne: WebhookEvent.updateOne,
      ReferralRewardFind: ReferralReward.find,
      ReferralRewardFindOne: ReferralReward.findOne,
      ReferralRewardUpdateMany: ReferralReward.updateMany,
      DailyEarningCountDocuments: DailyEarning.countDocuments,
      DailyEarningFindOne: DailyEarning.findOne,
      DailyEarningCreate: DailyEarning.create,
      DailyEarningFindOneAndUpdate: DailyEarning.findOneAndUpdate,
      AuditLogCreate: AuditLog.create,
    };

    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${server.address().port}`;
        resolve();
      });
    });
  });

  after(async () => {
    User.findById = originals.UserFindById;
    Wallet.findOne = originals.WalletFindOne;
    Wallet.findOneAndUpdate = originals.WalletFindOneAndUpdate;
    Wallet.create = originals.WalletCreate;
    Deposit.create = originals.DepositCreate;
    Deposit.findOne = originals.DepositFindOne;
    Deposit.findById = originals.DepositFindById;
    Deposit.findOneAndUpdate = originals.DepositFindOneAndUpdate;
    Deposit.updateOne = originals.DepositUpdateOne;
    Payment.create = originals.PaymentCreate;
    Payment.findOne = originals.PaymentFindOne;
    Plan.findOne = originals.PlanFindOne;
    Plan.findById = originals.PlanFindById;
    UserPlan.create = originals.UserPlanCreate;
    UserPlan.findOne = originals.UserPlanFindOne;
    UserPlan.findById = originals.UserPlanFindById;
    Transaction.create = originals.TransactionCreate;
    Transaction.findOne = originals.TransactionFindOne;
    Transaction.find = originals.TransactionFind;
    WebhookEvent.create = originals.WebhookEventCreate;
    WebhookEvent.findOne = originals.WebhookEventFindOne;
    WebhookEvent.findOneAndUpdate = originals.WebhookEventFindOneAndUpdate;
    WebhookEvent.updateOne = originals.WebhookEventUpdateOne;
    ReferralReward.find = originals.ReferralRewardFind;
    ReferralReward.findOne = originals.ReferralRewardFindOne;
    ReferralReward.updateMany = originals.ReferralRewardUpdateMany;
    DailyEarning.countDocuments = originals.DailyEarningCountDocuments;
    DailyEarning.findOne = originals.DailyEarningFindOne;
    DailyEarning.create = originals.DailyEarningCreate;
    DailyEarning.findOneAndUpdate = originals.DailyEarningFindOneAndUpdate;
    AuditLog.create = originals.AuditLogCreate;

    resetIntegrityIndexStatus();
    setRazorpayInstance(null);
    process.env = origEnv;

    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  beforeEach(() => {
    Object.assign(process.env, PROD_ENV);
    delete process.env.APP_ENV;
    delete process.env.ENCRYPTION_KEY;
    delete process.env.RAZORPAY_TEST_MODE_ALLOWED;
    process.env.FINANCIAL_OPERATIONS_ENABLED = 'true';
    resetIntegrityIndexStatus();

    users = new Map();
    wallets = new Map();
    deposits = new Map();
    payments = new Map();
    plans = new Map();
    userPlans = new Map();
    transactions = [];
    webhookEvents = new Map();
    referralRewards = [];
    dailyEarnings = [];
    auditLogs = [];

    users.set(String(userId), { _id: userId, name: 'Prod User', email: 'u@minetrades.in', role: 'user', isActive: true });
    users.set(String(otherUserId), { _id: otherUserId, name: 'Other User', email: 'o@minetrades.in', role: 'user', isActive: true });
    users.set(String(adminId), { _id: adminId, name: 'Admin User', email: 'a@minetrades.in', role: 'admin', isActive: true });

    const userWallet = {
      _id: new mongoose.Types.ObjectId(),
      user: userId,
      balance: 0,
      planIncome: 0,
      referralIncome: 0,
      totalWithdrawn: 0,
      isTest: false,
      environment: 'production',
      processedOperations: [],
    };
    wallets.set(String(userId), userWallet);

    const otherWallet = {
      _id: new mongoose.Types.ObjectId(),
      user: otherUserId,
      balance: 1000,
      planIncome: 0,
      referralIncome: 0,
      totalWithdrawn: 0,
      isTest: false,
      environment: 'production',
      processedOperations: [],
    };
    wallets.set(String(otherUserId), otherWallet);

    plans.set(String(planId), {
      _id: planId,
      name: 'Gold Rig',
      price: 500,
      durationDays: 30,
      dailyRoiRate: 2,
      hashRate: '100 MH/s',
      features: ['24/7'],
      isActive: true,
    });
    plans.set(String(otherPlanId), {
      _id: otherPlanId,
      name: 'Platinum Rig',
      price: 1200,
      durationDays: 60,
      dailyRoiRate: 2.5,
      hashRate: '250 MH/s',
      features: ['24/7'],
      isActive: true,
    });

    User.findById = (id) => ({
      select: () => Promise.resolve(users.get(String(id)) || null),
      then: (r) => r(users.get(String(id)) || null),
    });

    Wallet.findOne = async (q = {}) => {
      if (q.user) return wallets.get(String(q.user)) || null;
      if (q._id) return Array.from(wallets.values()).find((w) => String(w._id) === String(q._id)) || null;
      return null;
    };

    Wallet.findOneAndUpdate = async (filter, update) => {
      const w = wallets.get(String(filter.user));
      if (!w) return null;
      if (filter.isTest?.$ne === true && w.isTest === true) return null;
      if (filter.balance?.$gte !== undefined && w.balance < filter.balance.$gte) return null;
      if (filter.processedOperations?.$ne && w.processedOperations.includes(filter.processedOperations.$ne)) {
        return null;
      }
      if (update.$inc?.balance !== undefined) {
        w.balance = Math.round((w.balance + update.$inc.balance) * 100) / 100;
      }
      if (update.$inc?.planIncome !== undefined) {
        w.planIncome = Math.round((w.planIncome + update.$inc.planIncome) * 100) / 100;
      }
      if (update.$addToSet?.processedOperations && !w.processedOperations.includes(update.$addToSet.processedOperations)) {
        w.processedOperations.push(update.$addToSet.processedOperations);
      }
      return { ...w };
    };

    Deposit.create = async (doc) => {
      if (doc.idempotencyKey) {
        for (const d of deposits.values()) {
          if (String(d.user) === String(doc.user) && d.idempotencyKey === doc.idempotencyKey) {
            const err = new Error('E11000 duplicate idempotencyKey');
            err.code = 11000;
            throw err;
          }
        }
      }
      const d = {
        _id: new mongoose.Types.ObjectId(),
        metadata: {},
        ...doc,
        save: async function () {
          deposits.set(String(this._id), this);
          return this;
        },
      };
      deposits.set(String(d._id), d);
      return d;
    };

    Deposit.findOne = async (q = {}) => {
      for (const d of deposits.values()) {
        if (q._id?.$ne && String(d._id) === String(q._id.$ne)) continue;
        if (q._id && !q._id.$ne && String(d._id) !== String(q._id)) continue;
        if (q.user && String(d.user) !== String(q.user)) continue;
        if (q.idempotencyKey && d.idempotencyKey !== q.idempotencyKey) continue;
        if (q.depositReference && d.depositReference !== q.depositReference) continue;
        if (q.orderId && d.orderId !== q.orderId) continue;
        if (q.paymentId && d.paymentId !== q.paymentId) continue;
        return d;
      }
      return null;
    };

    Deposit.findById = async (id) => deposits.get(String(id)) || null;

    Deposit.findOneAndUpdate = async (filter, update) => {
      for (const d of deposits.values()) {
        if (filter._id && String(d._id) !== String(filter._id)) continue;
        if (filter.user && String(d.user) !== String(filter.user)) continue;
        if (filter.status?.$in && !filter.status.$in.includes(d.status)) continue;
        if ('reservationToken' in filter && (d.reservationToken ?? null) !== filter.reservationToken) continue;
        if (update.$set) {
          for (const [k, v] of Object.entries(update.$set)) {
            if (k.startsWith('metadata.')) {
              d.metadata = { ...d.metadata, [k.slice(9)]: v };
            } else {
              d[k] = v;
            }
          }
        }
        deposits.set(String(d._id), d);
        return { ...d };
      }
      return null;
    };

    Deposit.updateOne = async (filter, update) => {
      const d = deposits.get(String(filter._id));
      if (!d) return { acknowledged: true, modifiedCount: 0 };
      if (update?.$set) {
        for (const [k, v] of Object.entries(update.$set)) {
          if (k.startsWith('metadata.')) {
            d.metadata = { ...d.metadata, [k.slice(9)]: v };
          } else {
            d[k] = v;
          }
        }
      }
      return { acknowledged: true, modifiedCount: 1 };
    };

    Payment.create = async (doc) => {
      if (doc.idempotencyKey) {
        for (const p of payments.values()) {
          if (String(p.user) === String(doc.user) && p.idempotencyKey === doc.idempotencyKey) {
            const err = new Error('E11000 duplicate payment idempotencyKey');
            err.code = 11000;
            throw err;
          }
        }
      }
      const p = {
        _id: new mongoose.Types.ObjectId(),
        metadata: {},
        ...doc,
        save: async function () {
          if (this.paymentId) {
            for (const other of payments.values()) {
              if (String(other._id) !== String(this._id) && other.paymentId === this.paymentId) {
                const err = new Error('E11000 duplicate paymentId');
                err.code = 11000;
                throw err;
              }
            }
          }
          payments.set(String(this._id), this);
          return this;
        },
      };
      payments.set(String(p._id), p);
      return p;
    };

    Payment.findOne = (q = {}) => {
      let found = null;
      for (const p of payments.values()) {
        if (q._id?.$ne && String(p._id) === String(q._id.$ne)) continue;
        if (q.user && String(p.user) !== String(q.user)) continue;
        if (q.idempotencyKey && p.idempotencyKey !== q.idempotencyKey) continue;
        if (q.orderId && p.orderId !== q.orderId) continue;
        if (q.paymentId && p.paymentId !== q.paymentId) continue;
        if (q.receipt && p.receipt !== q.receipt) continue;
        found = p;
        break;
      }
      const wrap = Promise.resolve(found);
      wrap.populate = async () => {
        if (found && found.plan && !found.plan.durationDays) {
          found.plan = plans.get(String(found.plan)) || found.plan;
        }
        return found;
      };
      return wrap;
    };

    Plan.findOne = async (q) => plans.get(String(q._id)) || null;
    Plan.findById = async (id) => plans.get(String(id)) || null;

    UserPlan.create = async (doc) => {
      const item = Array.isArray(doc) ? doc[0] : doc;
      const up = { _id: new mongoose.Types.ObjectId(), ...item };
      userPlans.set(String(up._id), up);
      return Array.isArray(doc) ? [up] : up;
    };
    UserPlan.findOne = async (q = {}) => {
      for (const up of userPlans.values()) {
        if (q.user && String(up.user) !== String(q.user)) continue;
        if (q.idempotencyKey && up.idempotencyKey !== q.idempotencyKey) continue;
        return up;
      }
      return null;
    };
    UserPlan.findById = async (id) => userPlans.get(String(id)) || null;

    Transaction.create = async (doc) => {
      const item = Array.isArray(doc) ? doc[0] : doc;
      if (item.reference && transactions.some((t) => t.reference === item.reference)) {
        const err = new Error('E11000 duplicate tx reference');
        err.code = 11000;
        throw err;
      }
      const tx = { _id: new mongoose.Types.ObjectId(), createdAt: new Date(), ...item };
      transactions.push(tx);
      return Array.isArray(doc) ? [tx] : tx;
    };
    Transaction.findOne = (q = {}) => {
      let filtered = [...transactions];
      if (q.reference && typeof q.reference === 'string') {
        filtered = filtered.filter((t) => t.reference === q.reference);
      } else if (q.reference?.$ne) {
        filtered = filtered.filter((t) => t.reference !== q.reference.$ne);
      }
      if (q.wallet) {
        filtered = filtered.filter((t) => String(t.wallet) === String(q.wallet));
      }
      return {
        sort: () => Promise.resolve(filtered[0] || null),
        then: (r) => r(filtered[0] || null),
      };
    };
    Transaction.find = (q = {}) => {
      let filtered = [...transactions];
      if (q.reference) filtered = filtered.filter((t) => t.reference === q.reference);
      return { sort: () => Promise.resolve(filtered), then: (r) => r(filtered) };
    };

    WebhookEvent.create = async (doc) => {
      const key = `${doc.provider || 'razorpay'}:${doc.eventId}`;
      if (webhookEvents.has(key)) {
        const err = new Error('E11000 duplicate webhook event');
        err.code = 11000;
        throw err;
      }
      const evt = { _id: new mongoose.Types.ObjectId(), metadata: {}, ...doc };
      webhookEvents.set(key, evt);
      return evt;
    };
    WebhookEvent.findOne = async (q = {}) => webhookEvents.get(`${q.provider || 'razorpay'}:${q.eventId}`) || null;
    WebhookEvent.findOneAndUpdate = async (filter, update) => {
      const evt = filter._id
        ? Array.from(webhookEvents.values()).find((e) => String(e._id) === String(filter._id))
        : webhookEvents.get(`${filter.provider || 'razorpay'}:${filter.eventId}`);
      if (!evt) return null;
      if (filter.status && evt.status !== filter.status) return null;
      if (update.$set) Object.assign(evt, update.$set);
      if (update.$inc?.attempts) evt.attempts = (evt.attempts || 0) + update.$inc.attempts;
      return { ...evt };
    };
    WebhookEvent.updateOne = async (filter, update) => {
      const evt = filter._id
        ? Array.from(webhookEvents.values()).find((e) => String(e._id) === String(filter._id))
        : webhookEvents.get(`${filter.provider || 'razorpay'}:${filter.eventId}`);
      if (evt && update?.$set) {
        for (const [k, v] of Object.entries(update.$set)) {
          if (k.startsWith('metadata.')) evt.metadata = { ...evt.metadata, [k.slice(9)]: v };
          else evt[k] = v;
        }
      }
      return { acknowledged: true, modifiedCount: evt ? 1 : 0 };
    };

    ReferralReward.find = async (q = {}) =>
      referralRewards.filter((r) => !q.triggerPayment || String(r.triggerPayment) === String(q.triggerPayment));
    ReferralReward.findOne = async (q = {}) =>
      referralRewards.find((r) => !q.triggerPayment || String(r.triggerPayment) === String(q.triggerPayment)) || null;
    ReferralReward.updateMany = async () => ({ acknowledged: true, modifiedCount: 0 });

    DailyEarning.countDocuments = async (q = {}) =>
      dailyEarnings.filter((d) => !q.userPlan || String(d.userPlan) === String(q.userPlan)).length;
    DailyEarning.findOne = async (q = {}) =>
      dailyEarnings.find(
        (d) => String(d.userPlan) === String(q.userPlan) && d.earningDate === q.earningDate
      ) || null;
    DailyEarning.create = async (doc) => {
      const de = { _id: new mongoose.Types.ObjectId(), ...doc };
      dailyEarnings.push(de);
      return de;
    };
    DailyEarning.findOneAndUpdate = async (filter, update) => {
      const de = dailyEarnings.find((d) => String(d._id) === String(filter._id));
      if (!de) return null;
      if (update?.$set) Object.assign(de, update.$set);
      return de;
    };

    AuditLog.create = async (doc) => {
      const item = Array.isArray(doc) ? doc[0] : doc;
      const log = { _id: new mongoose.Types.ObjectId(), createdAt: new Date(), ...item };
      auditLogs.push(log);
      return Array.isArray(doc) ? [log] : log;
    };
  });

  it('1. Quarantines historical completed INR 100 Razorpay deposit missing paymentId with zero wallet mutation', async () => {
    const dep = await Deposit.create({
      user: userId,
      wallet: wallets.get(String(userId))._id,
      amount: 100,
      currency: 'INR',
      depositReference: 'DEP-PROD-U64-MISSING-PID',
      provider: 'razorpay',
      orderId: 'order_U64DiwyX97HEJE',
      status: 'completed',
      isTest: false,
      environment: 'production',
      gatewayMode: 'live',
      metadata: {},
    });

    const rec = await reconcileDepositRecord(dep.depositReference, {
      adminId,
      ipAddress: '127.0.0.1',
    });

    assert.strictEqual(rec.status, 'uncertain');
    assert.strictEqual(rec.quarantined, true);
    assert.strictEqual(rec.anomaly, 'COMPLETED_DEPOSIT_MISSING_PAYMENT_ID');
    assert.strictEqual(wallets.get(String(userId)).balance, 0);
    assert.strictEqual(transactions.length, 0);
    assert.strictEqual(dep.metadata.reconciliationRequiresManualReview, true);
    assert.strictEqual(auditLogs.length, 1);
    assert.strictEqual(auditLogs[0].action, 'DEPOSIT_MISSING_PAYMENT_ID_QUARANTINE');
  });

  it('2. Rejects missing paymentId across verifyDeposit, processDepositCredit, and uncaptured order.paid webhook', async () => {
    const dep = await Deposit.create({
      user: userId,
      wallet: wallets.get(String(userId))._id,
      amount: 100,
      currency: 'INR',
      depositReference: 'DEP-NO-PID-01',
      provider: 'razorpay',
      orderId: 'order_no_pid_01',
      status: 'created',
      isTest: false,
      environment: 'production',
      gatewayMode: 'live',
    });

    await assert.rejects(
      () => verifyDeposit(userId, { depositReference: dep.depositReference, orderId: dep.orderId, signature: 'sig' }),
      (err) => err.statusCode === 400 && err.code === 'ERR_PAYMENT_ID_REQUIRED'
    );

    await assert.rejects(
      () => processDepositCredit({ deposit: dep, effectiveOrderId: dep.orderId }),
      (err) => err.statusCode === 400 && err.code === 'ERR_PAYMENT_ID_REQUIRED'
    );

    setRazorpayInstance({
      orders: {
        fetch: async (orderId) => ({ id: orderId, amount: 10000, currency: 'INR', status: 'created', attempts: 0 }),
        fetchPayments: async () => ({ items: [] }),
      },
      payments: { fetch: async () => null },
    });

    const payload = {
      id: 'evt_order_paid_missing_pid',
      event: 'order.paid',
      payload: { order: { entity: { id: dep.orderId, amount: 10000, currency: 'INR', status: 'paid' } } },
    };
    const raw = Buffer.from(JSON.stringify(payload));
    const whRes = await handleWebhookEvent(raw, signWebhook(raw), payload, { eventId: payload.id });
    assert.strictEqual(whRes.status, 'quarantined');
    assert.strictEqual(wallets.get(String(userId)).balance, 0);
  });

  it('3. Rejects authorized-only (uncaptured) payment even when HMAC signature is mathematically valid', async () => {
    const dep = await Deposit.create({
      user: userId,
      wallet: wallets.get(String(userId))._id,
      amount: 250,
      currency: 'INR',
      depositReference: 'DEP-AUTH-ONLY-01',
      provider: 'razorpay',
      orderId: 'order_auth_only_01',
      status: 'created',
      isTest: false,
      environment: 'production',
      gatewayMode: 'live',
    });

    setRazorpayInstance({
      payments: {
        fetch: async (paymentId) => ({
          id: paymentId,
          order_id: dep.orderId,
          amount: 25000,
          currency: 'INR',
          status: 'authorized',
          captured: false,
          amount_refunded: 0,
        }),
      },
      orders: { fetch: async () => null, fetchPayments: async () => ({ items: [] }) },
    });

    const pid = 'pay_auth_only_01';
    await assert.rejects(
      () =>
        verifyDeposit(userId, {
          depositReference: dep.depositReference,
          orderId: dep.orderId,
          paymentId: pid,
          signature: signPayment(dep.orderId, pid),
        }),
      (err) => err.statusCode === 400 && err.code === 'ERR_PAYMENT_NOT_CAPTURED'
    );
    assert.strictEqual(wallets.get(String(userId)).balance, 0);
  });

  it('4 & 5 & 6. Rejects gateway amount, currency, order, user mismatch, and test-mode payment in production', async () => {
    const dep = await Deposit.create({
      user: userId,
      wallet: wallets.get(String(userId))._id,
      amount: 500,
      currency: 'INR',
      depositReference: 'DEP-MISMATCH-01',
      provider: 'razorpay',
      orderId: 'order_mismatch_01',
      status: 'created',
      isTest: false,
      environment: 'production',
      gatewayMode: 'live',
    });

    const pid = 'pay_mismatch_01';
    const sig = signPayment(dep.orderId, pid);

    // Wrong amount
    setRazorpayInstance({
      payments: {
        fetch: async () => ({
          id: pid,
          order_id: dep.orderId,
          amount: 10000,
          currency: 'INR',
          status: 'captured',
          captured: true,
          amount_refunded: 0,
        }),
      },
    });
    await assert.rejects(
      () => verifyDeposit(userId, { depositReference: dep.depositReference, orderId: dep.orderId, paymentId: pid, signature: sig }),
      (err) => err.code === 'ERR_PAYMENT_AMOUNT_MISMATCH'
    );

    // Wrong currency
    setRazorpayInstance({
      payments: {
        fetch: async () => ({
          id: pid,
          order_id: dep.orderId,
          amount: 50000,
          currency: 'USD',
          status: 'captured',
          captured: true,
          amount_refunded: 0,
        }),
      },
    });
    await assert.rejects(
      () => verifyDeposit(userId, { depositReference: dep.depositReference, orderId: dep.orderId, paymentId: pid, signature: sig }),
      (err) => err.code === 'ERR_PAYMENT_CURRENCY_MISMATCH'
    );

    // Wrong user in gateway notes
    setRazorpayInstance({
      payments: {
        fetch: async () => ({
          id: pid,
          order_id: dep.orderId,
          amount: 50000,
          currency: 'INR',
          status: 'captured',
          captured: true,
          amount_refunded: 0,
          notes: { userId: String(otherUserId) },
        }),
      },
    });
    await assert.rejects(
      () => verifyDeposit(userId, { depositReference: dep.depositReference, orderId: dep.orderId, paymentId: pid, signature: sig }),
      (err) => err.statusCode === 403 && err.code === 'ERR_PAYMENT_USER_MISMATCH'
    );

    // Staging/test environment note in production
    setRazorpayInstance({
      payments: {
        fetch: async () => ({
          id: pid,
          order_id: dep.orderId,
          amount: 50000,
          currency: 'INR',
          status: 'captured',
          captured: true,
          amount_refunded: 0,
          notes: { userId: String(userId), environment: 'staging' },
        }),
      },
    });
    await assert.rejects(
      () => verifyDeposit(userId, { depositReference: dep.depositReference, orderId: dep.orderId, paymentId: pid, signature: sig }),
      (err) => err.statusCode === 403 && err.code === 'ERR_PRODUCTION_BLOCKED'
    );
    assert.strictEqual(wallets.get(String(userId)).balance, 0);
  });

  it('7. Rejects duplicate paymentId across deposits and across Payment & Deposit entities (409)', async () => {
    const dep1 = await Deposit.create({
      user: userId,
      wallet: wallets.get(String(userId))._id,
      amount: 100,
      currency: 'INR',
      depositReference: 'DEP-DUP-1',
      provider: 'razorpay',
      orderId: 'order_dup_dep_1',
      status: 'completed',
      paymentId: 'pay_shared_collision_01',
      isTest: false,
      environment: 'production',
      gatewayMode: 'live',
    });

    const planPay = await Payment.create({
      user: userId,
      plan: planId,
      gateway: 'razorpay',
      orderId: 'order_plan_collision_01',
      amount: 500,
      amountInPaise: 50000,
      currency: 'INR',
      status: 'created',
      isTest: false,
      environment: 'production',
      gatewayMode: 'live',
    });

    await assert.rejects(
      () =>
        verifyPayment(userId, {
          orderId: planPay.orderId,
          paymentId: dep1.paymentId,
          signature: signPayment(planPay.orderId, dep1.paymentId),
        }),
      (err) => err.statusCode === 409 && err.code === 'ERR_DUPLICATE_PAYMENT_ID'
    );
  });

  it('8. Concurrent verifyDeposit, reconcileDepositRecord, and payment.captured webhook credit wallet at most once', async () => {
    const dep = await Deposit.create({
      user: userId,
      wallet: wallets.get(String(userId))._id,
      amount: 100,
      currency: 'INR',
      depositReference: 'DEP-CONC-100',
      provider: 'razorpay',
      orderId: 'order_U6MheTN6MkZ8Wj',
      status: 'created',
      isTest: false,
      environment: 'production',
      gatewayMode: 'live',
    });
    const pid = 'pay_U6MheVerified01';

    setRazorpayInstance({
      orders: {
        fetch: async (orderId) => ({ id: orderId, amount: 10000, currency: 'INR', status: 'paid', attempts: 1 }),
        fetchPayments: async (orderId) => ({
          items: [
            {
              id: pid,
              order_id: orderId,
              amount: 10000,
              currency: 'INR',
              status: 'captured',
              captured: true,
              amount_refunded: 0,
              notes: { userId: String(userId) },
            },
          ],
        }),
      },
      payments: {
        fetch: async (paymentId) => ({
          id: paymentId,
          order_id: dep.orderId,
          amount: 10000,
          currency: 'INR',
          status: 'captured',
          captured: true,
          amount_refunded: 0,
          notes: { userId: String(userId) },
        }),
      },
    });

    const whPayload = {
      id: 'evt_conc_100',
      event: 'payment.captured',
      payload: {
        payment: {
          entity: {
            id: pid,
            order_id: dep.orderId,
            amount: 10000,
            currency: 'INR',
            status: 'captured',
            captured: true,
          },
        },
      },
    };
    const raw = Buffer.from(JSON.stringify(whPayload));

    await Promise.allSettled([
      verifyDeposit(userId, {
        depositReference: dep.depositReference,
        orderId: dep.orderId,
        paymentId: pid,
        signature: signPayment(dep.orderId, pid),
      }),
      reconcileDepositRecord(dep.depositReference),
      handleWebhookEvent(raw, signWebhook(raw), whPayload, { eventId: whPayload.id }),
    ]);

    assert.strictEqual(wallets.get(String(userId)).balance, 100);
    assert.strictEqual(transactions.length, 1);
  });

  it('9. Rejects missing idempotencyKey on deposit intents and enforces plan createPaymentOrder replay & conflict (409)', async () => {
    // Deposit HTTP & service reject missing idempotencyKey with 400
    const missingKeyHttp = await fetch(`${baseUrl}/api/v1/wallet/deposit/intent`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${userToken}`,
      },
      body: JSON.stringify({ amount: 250, provider: 'razorpay' }),
    });
    assert.strictEqual(missingKeyHttp.status, 400);

    await assert.rejects(
      () => createDepositIntent(userId, { amount: 250, provider: 'razorpay' }),
      (err) => err.statusCode === 400 && err.code === 'ERR_IDEMPOTENCY_KEY_REQUIRED'
    );

    // Plan order creation idempotent replay & different-plan conflict
    let rzpCreateCount = 0;
    setRazorpayInstance({
      orders: {
        create: async (params) => {
          rzpCreateCount += 1;
          return {
            id: `order_plan_idem_${rzpCreateCount}`,
            amount: params.amount,
            currency: params.currency,
            receipt: params.receipt,
          };
        },
      },
    });

    const firstOrder = await createPaymentOrder(userId, planId, { idempotencyKey: 'plan_checkout_key_01' });
    const replayOrder = await createPaymentOrder(userId, planId, { idempotencyKey: 'plan_checkout_key_01' });
    assert.strictEqual(firstOrder.orderId, replayOrder.orderId);
    assert.strictEqual(rzpCreateCount, 1);

    await assert.rejects(
      () => createPaymentOrder(userId, otherPlanId, { idempotencyKey: 'plan_checkout_key_01' }),
      (err) => err.statusCode === 409
    );
  });

  it('10. Gateway timeout (504) and ambiguous lookup outcomes fail closed without crediting wallets', async () => {
    const timeoutErrorPromise = new Promise((_, reject) => {
      const err = new Error('Gateway socket timeout');
      err.code = 'ETIMEDOUT';
      reject(err);
    });
    const fakeRzp = {
      payments: { fetch: () => timeoutErrorPromise },
      orders: {
        fetch: async (orderId) => ({ id: orderId, amount: 10000, currency: 'INR', status: 'paid' }),
        fetchPayments: async (orderId) => ({
          items: [
            { id: 'pay_a', order_id: orderId, amount: 10000, currency: 'INR', status: 'captured', captured: true },
            { id: 'pay_b', order_id: orderId, amount: 10000, currency: 'INR', status: 'captured', captured: true },
          ],
        }),
      },
    };

    const resolvedMulti = await resolveCapturedPaymentForRazorpayOrder({
      razorpay: fakeRzp,
      orderId: 'order_multi_cap',
      expectedAmountPaise: 10000,
    });
    assert.strictEqual(resolvedMulti.status, 'multiple_captured');

    await assert.rejects(
      () =>
        verifyRazorpayCapturedPaymentEvidence({
          razorpay: fakeRzp,
          orderId: 'order_timeout',
          paymentId: 'pay_timeout',
          expectedAmountPaise: 10000,
        }),
      (err) => err.statusCode === 503 && err.isGatewayError === true
    );
  });

  it('11 & 12. Quarantines partial/full refunds idempotently with affected entity detection and zero negative balances/clawbacks', async () => {
    const dep = await Deposit.create({
      user: userId,
      wallet: wallets.get(String(userId))._id,
      amount: 500,
      currency: 'INR',
      depositReference: 'DEP-REFUND-TARGET',
      provider: 'razorpay',
      orderId: 'order_refund_dep_01',
      paymentId: 'pay_refund_dep_01',
      status: 'completed',
      isTest: false,
      environment: 'production',
      gatewayMode: 'live',
    });
    wallets.get(String(userId)).balance = 500;

    // Partial refund webhook
    const partialPayload = {
      id: 'evt_refund_partial_01',
      event: 'refund.processed',
      payload: {
        payment: { entity: { id: dep.paymentId, order_id: dep.orderId, amount: 50000, currency: 'INR' } },
        refund: { entity: { id: 'rfnd_partial_01', payment_id: dep.paymentId, amount: 20000, currency: 'INR', status: 'processed' } },
      },
    };
    const rawPartial = Buffer.from(JSON.stringify(partialPayload));
    const partialRes = await handleWebhookEvent(rawPartial, signWebhook(rawPartial), partialPayload, {
      eventId: partialPayload.id,
    });

    assert.strictEqual(partialRes.status, 'quarantined');
    assert.strictEqual(partialRes.refundType, 'partial');
    assert.strictEqual(partialRes.impactSummary.resourceType, 'wallet_deposit');
    assert.strictEqual(partialRes.impactSummary.reference, dep.depositReference);
    assert.strictEqual(partialRes.impactSummary.affectedWalletId, String(dep.wallet));
    // Zero automatic wallet clawback / negative balance
    assert.strictEqual(wallets.get(String(userId)).balance, 500);
    const partialEvt = await WebhookEvent.findOne({ provider: 'razorpay', eventId: partialPayload.id });
    assert.strictEqual(partialEvt.status, 'quarantined');

    // Duplicate delivery of same refund webhook is idempotent (no duplicate alerts or balance change)
    const auditBeforeDup = auditLogs.length;
    const dupRes = await handleWebhookEvent(rawPartial, signWebhook(rawPartial), partialPayload, {
      eventId: partialPayload.id,
    });
    assert.strictEqual(dupRes.status, 'quarantined');
    assert.strictEqual(auditLogs.length, auditBeforeDup);
    assert.strictEqual(wallets.get(String(userId)).balance, 500);

    // Full refund on direct plan purchase preserves UserPlan & ReferralReward for manual review
    const planUp = await UserPlan.create({
      user: otherUserId,
      plan: planId,
      planName: 'Gold Rig',
      price: 500,
      durationDays: 30,
      dailyRoiRate: 2,
      startDate: new Date(),
      endDate: new Date(Date.now() + 86400000),
      status: 'active',
      idempotencyKey: 'pay_order_refund_plan_01',
    });
    const planPay = await Payment.create({
      user: otherUserId,
      plan: planId,
      gateway: 'razorpay',
      orderId: 'order_refund_plan_01',
      paymentId: 'pay_refund_plan_01',
      amount: 500,
      amountInPaise: 50000,
      currency: 'INR',
      status: 'captured',
      userPlan: planUp._id,
      isTest: false,
      environment: 'production',
      gatewayMode: 'live',
    });

    const fullPayload = {
      id: 'evt_refund_full_plan_01',
      event: 'payment.refunded',
      payload: {
        payment: {
          entity: {
            id: planPay.paymentId,
            order_id: planPay.orderId,
            amount: 50000,
            amount_refunded: 50000,
            currency: 'INR',
          },
        },
        refund: { entity: { id: 'rfnd_full_01', payment_id: planPay.paymentId, amount: 50000, currency: 'INR', status: 'processed' } },
      },
    };
    const rawFull = Buffer.from(JSON.stringify(fullPayload));
    const fullRes = await handleWebhookEvent(rawFull, signWebhook(rawFull), fullPayload, {
      eventId: fullPayload.id,
    });

    assert.strictEqual(fullRes.status, 'quarantined');
    assert.strictEqual(fullRes.refundType, 'full');
    assert.strictEqual(fullRes.impactSummary.resourceType, 'plan_purchase');
    assert.strictEqual(fullRes.impactSummary.reference, planPay.orderId);
    assert.strictEqual(fullRes.impactSummary.affectedUserPlanId, String(planUp._id));
    assert.strictEqual(planUp.status, 'active'); // Not auto-cancelled; held for review
    assert.strictEqual(wallets.get(String(otherUserId)).balance, 1000);
  });

  it('13. Legacy provenance classification and summarizeLegacyProvenanceRecords report accurate buckets without mutation', () => {
    const records = [
      { _id: '1', provider: 'razorpay', isTest: false, gatewayMode: 'live', environment: 'staging' }, // CONTRADICTORY
      { _id: '2', provider: 'razorpay', isTest: false }, // AMBIGUOUS
      { _id: '3', provider: 'razorpay', isTest: true, gatewayMode: 'test', environment: 'development' }, // VERIFIED_SANDBOX
      { _id: '4', provider: 'razorpay', isTest: false, gatewayMode: 'live', environment: 'production' }, // VERIFIED_LIVE
    ];
    assert.strictEqual(classifyFinancialRecordProvenance(records[0], { kind: 'deposit' }), FINANCIAL_PROVENANCE.CONTRADICTORY);
    assert.strictEqual(classifyFinancialRecordProvenance(records[1], { kind: 'deposit' }), FINANCIAL_PROVENANCE.AMBIGUOUS);

    const summary = summarizeLegacyProvenanceRecords(records, { kind: 'deposit' });
    assert.strictEqual(summary.total, 4);
    assert.strictEqual(summary.counts[FINANCIAL_PROVENANCE.CONTRADICTORY], 1);
    assert.strictEqual(summary.counts[FINANCIAL_PROVENANCE.AMBIGUOUS], 1);
    assert.strictEqual(summary.counts[FINANCIAL_PROVENANCE.VERIFIED_SANDBOX], 1);
    assert.strictEqual(summary.counts[FINANCIAL_PROVENANCE.VERIFIED_LIVE], 1);
  });

  it('14. Historical encryption key fallback works when ENCRYPTION_KEY is absent in production', () => {
    delete process.env.ENCRYPTION_KEY;
    const keySource = getEffectiveEncryptionKeySource(process.env);
    assert.strictEqual(keySource, 'JWT_SECRET');

    const encrypted = encryptPayoutData({ accountNumber: '1234567890', ifsc: 'HDFC0001234' });
    const decrypted = decryptPayoutData(encrypted);
    assert.deepStrictEqual(decrypted, { accountNumber: '1234567890', ifsc: 'HDFC0001234' });
  });

  it('15 & 16 & 17. Fails closed on missing/non-unique integrity indexes, runs dry-run + duplicate block + safe apply on disposable MongoMemoryServer', async () => {
    const cachedBinary = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../node_modules/.cache/mongodb-memory-server/mongod-x64-win32-8.2.6.exe'
    );
    const mongod = await MongoMemoryServer.create({
      instance: { dbName: 'minetrades_index_audit_test' },
      ...(fs.existsSync(cachedBinary) ? { binary: { systemBinary: cachedBinary } } : {}),
    });
    const conn = await mongoose.createConnection(mongod.getUri()).asPromise();
    try {
      const TestDeposit = conn.model('Deposit', Deposit.schema);
      const TestPayment = conn.model('Payment', Payment.schema);
      const TestTransaction = conn.model('Transaction', Transaction.schema);
      const TestWebhookEvent = conn.model('WebhookEvent', WebhookEvent.schema);
      const TestWallet = conn.model('Wallet', Wallet.schema);
      const TestWithdrawal = conn.model('Withdrawal', Withdrawal.schema);
      const TestUserPlan = conn.model('UserPlan', UserPlan.schema);
      const TestDailyEarning = conn.model('DailyEarning', DailyEarning.schema);
      const TestReferralReward = conn.model('ReferralReward', ReferralReward.schema);

      await Promise.all([
        TestDeposit.init(),
        TestPayment.init(),
        TestTransaction.init(),
        TestWebhookEvent.init(),
        TestWallet.init(),
        TestWithdrawal.init(),
        TestUserPlan.init(),
        TestDailyEarning.init(),
        TestReferralReward.init(),
      ]);

      // Replace unique utr_1 with legacy non-unique sparse index (matching real Atlas blocker)
      await conn.db.collection('deposits').dropIndex('utr_1');
      await conn.db.collection('deposits').createIndex({ utr: 1 }, { name: 'utr_1', sparse: true });

      const brokenCheck = await verifyRequiredIntegrityIndexes({ conn });
      assert.strictEqual(brokenCheck.verified, false);
      assert.strictEqual(isIntegrityIndexesReady(), false);
      assert.ok(brokenCheck.missingOrInvalid.some((m) => m.collection === 'deposits' && m.reason === 'INDEX_NOT_UNIQUE'));

      // Health endpoint reflects integrityIndexesVerified === false without crashing server
      const healthRes = await fetch(`${baseUrl}/api/v1/health`);
      assert.strictEqual(healthRes.status, 200);
      const healthJson = await healthRes.json();
      assert.strictEqual(healthJson.integrityIndexesVerified, false);

      // Financial mutations fail closed with 503 ERR_INTEGRITY_INDEXES_MISSING
      await assert.rejects(
        () => createDepositIntent(userId, { amount: 200, provider: 'razorpay', idempotencyKey: 'idx_block_01' }),
        (err) => err.statusCode === 503 && err.code === 'ERR_INTEGRITY_INDEXES_MISSING'
      );
      await assert.rejects(
        () => createPaymentOrder(userId, planId, { idempotencyKey: 'idx_block_pay_01' }),
        (err) => err.statusCode === 503 && err.code === 'ERR_INTEGRITY_INDEXES_MISSING'
      );
      await assert.rejects(
        () => purchasePlan(userId, planId, { idempotencyKey: 'idx_block_pur_01' }),
        (err) => err.statusCode === 503 && err.code === 'ERR_INTEGRITY_INDEXES_MISSING'
      );

      // Dry-run detects dropIndex + createIndex for utr_1 without executing
      const dryRun = await planOrApplyIndexMigration({ conn, apply: false });
      assert.strictEqual(dryRun.mode, 'dry-run');
      assert.strictEqual(dryRun.executed.length, 0);
      assert.ok(dryRun.actions.some((a) => a.type === 'dropIndex' && a.collection === 'deposits' && a.indexName === 'utr_1'));
      assert.ok(dryRun.actions.some((a) => a.type === 'createIndex' && a.collection === 'deposits' && a.options?.unique === true));

      // Duplicate non-empty UTR blocks apply
      await conn.db.collection('deposits').insertMany([
        { user: userId, wallet: wallets.get(String(userId))._id, amount: 100, depositReference: 'DEP-LEGACY-A', utr: 'DUP_UTR_001' },
        { user: userId, wallet: wallets.get(String(userId))._id, amount: 100, depositReference: 'DEP-LEGACY-B', utr: 'DUP_UTR_001' },
      ]);
      await assert.rejects(
        () => planOrApplyIndexMigration({ conn, apply: true, confirmed: true }),
        (err) => err.code === 'ERR_DUPLICATE_KEYS_BLOCK_MIGRATION'
      );

      // Once duplicate is cleared, apply drops legacy utr_1 and creates unique sparse utr_1
      await conn.db.collection('deposits').deleteOne({ depositReference: 'DEP-LEGACY-B' });
      const applied = await planOrApplyIndexMigration({ conn, apply: true, confirmed: true });
      assert.strictEqual(applied.mode, 'apply');
      assert.strictEqual(applied.verification.verified, true);
      assert.strictEqual(isIntegrityIndexesReady(), true);

      // Multiple null-utr deposits remain allowed
      await conn.db.collection('deposits').insertMany([
        { user: userId, wallet: wallets.get(String(userId))._id, amount: 100, depositReference: 'DEP-NULL-UTR-1' },
        { user: userId, wallet: wallets.get(String(userId))._id, amount: 100, depositReference: 'DEP-NULL-UTR-2' },
      ]);
    } finally {
      resetIntegrityIndexStatus();
      await conn.close();
      await mongod.stop();
    }
  });

  it('18. Keeps FINANCIAL_OPERATIONS_ENABLED disabled by default in production while daily earnings still settle active obligations', async () => {
    delete process.env.FINANCIAL_OPERATIONS_ENABLED;
    assert.strictEqual(isFinancialOperationsEnabled(process.env), false);

    // Active investment obligation continues settling daily earnings deterministically
    const activePlan = {
      _id: new mongoose.Types.ObjectId(),
      user: userId,
      plan: planId,
      planName: 'Gold Rig',
      price: 500,
      eligiblePrincipal: 500,
      durationDays: 30,
      dailyRoiRate: 2,
      dailyEarningAmount: 10,
      dailyEarningPaise: 1000,
      status: 'active',
      isTest: false,
      environment: 'production',
      startDate: new Date(Date.now() - 86400000),
      endDate: new Date(Date.now() + 29 * 86400000),
      totalEarned: 0,
      daysCredited: 0,
      save: async function () {
        return this;
      },
    };

    const earningRes = await processDailyEarningForSubscription(activePlan, {
      businessDate: '2026-12-08',
    });
    assert.strictEqual(earningRes.status, 'posted');
    assert.strictEqual(earningRes.amount, 10);
    assert.strictEqual(wallets.get(String(userId)).balance, 10);
    assert.strictEqual(wallets.get(String(userId)).planIncome, 10);

    // Also verify unhandled webhook event type quarantines cleanly instead of marked processed
    const unknownPayload = {
      id: 'evt_unknown_001',
      event: 'subscription.charged',
      payload: {},
    };
    const rawUnknown = Buffer.from(JSON.stringify(unknownPayload));
    const unknownRes = await handleWebhookEvent(rawUnknown, signWebhook(rawUnknown), unknownPayload, {
      eventId: unknownPayload.id,
    });
    assert.strictEqual(unknownRes.status, 'quarantined');
  });
});
