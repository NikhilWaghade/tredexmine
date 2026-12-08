import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import app from '../src/app.js';
import { getBankTransferConfig } from '../src/config/bankTransferConfig.js';
import { handleWebhook } from '../src/controllers/paymentController.js';
import { handleWebhookEvent } from '../src/services/paymentService.js';
import {
  processDepositCredit,
  reconcileDepositRecord,
  verifyDeposit,
  approveDepositAdmin,
  processWithdrawalAdmin,
  completeWithdrawalAdmin,
  updateWithdrawalStatusAdmin,
} from '../src/services/walletService.js';
import { User } from '../src/models/User.js';
import { Wallet } from '../src/models/Wallet.js';
import { Deposit } from '../src/models/Deposit.js';
import { Withdrawal } from '../src/models/Withdrawal.js';
import { Payment } from '../src/models/Payment.js';
import { Plan } from '../src/models/Plan.js';
import { UserPlan } from '../src/models/UserPlan.js';
import { Transaction } from '../src/models/Transaction.js';
import { WebhookEvent } from '../src/models/WebhookEvent.js';
import { AuditLog } from '../src/models/AuditLog.js';
import { generateAccessToken } from '../src/utils/tokenService.js';
import { setRazorpayInstance } from '../src/config/razorpay.js';

describe('Targeted Payment Security Hardening Tests', () => {
  let server;
  let baseUrl;

  const userId = new mongoose.Types.ObjectId();
  const otherUserId = new mongoose.Types.ObjectId();
  const adminId = new mongoose.Types.ObjectId();
  const planId = new mongoose.Types.ObjectId();

  let userToken;
  let adminToken;
  let origEnvSnapshot;

  // In-memory mock stores
  let users = new Map();
  let wallets = new Map();
  let deposits = new Map();
  let withdrawals = new Map();
  let payments = new Map();
  let userPlans = [];
  let transactions = [];
  let webhookEvents = new Map();
  let auditLogs = [];

  // Originals
  let origUserFindById;
  let origWalletFindOne;
  let origWalletFindOneAndUpdate;
  let origDepositCreate;
  let origDepositFindOne;
  let origDepositFindById;
  let origDepositFindOneAndUpdate;
  let origDepositUpdateOne;
  let origWithdrawalCreate;
  let origWithdrawalFindOne;
  let origWithdrawalFindById;
  let origWithdrawalFindOneAndUpdate;
  let origPaymentFindOne;
  let origPlanFindById;
  let origUserPlanFindOne;
  let origUserPlanCreate;
  let origTransactionCreate;
  let origTransactionFindOne;
  let origTransactionFindOneAndUpdate;
  let origWebhookEventCreate;
  let origWebhookEventFindOne;
  let origWebhookEventUpdateOne;
  let origAuditLogCreate;

  const webhookSecret = 'test_security_webhook_secret_at_least_32_chars';

  const signWebhook = (rawBody) =>
    crypto.createHmac('sha256', webhookSecret).update(rawBody).digest('hex');

  before(async () => {
    origEnvSnapshot = { ...process.env };
    process.env.JWT_SECRET = 'test_jwt_secret_minimum_32_characters_here';
    process.env.RAZORPAY_WEBHOOK_SECRET = webhookSecret;

    userToken = generateAccessToken({ id: userId, role: 'user' });
    adminToken = generateAccessToken({ id: adminId, role: 'admin' });

    origUserFindById = User.findById;
    origWalletFindOne = Wallet.findOne;
    origWalletFindOneAndUpdate = Wallet.findOneAndUpdate;
    origDepositCreate = Deposit.create;
    origDepositFindOne = Deposit.findOne;
    origDepositFindById = Deposit.findById;
    origDepositFindOneAndUpdate = Deposit.findOneAndUpdate;
    origDepositUpdateOne = Deposit.updateOne;
    origWithdrawalCreate = Withdrawal.create;
    origWithdrawalFindOne = Withdrawal.findOne;
    origWithdrawalFindById = Withdrawal.findById;
    origWithdrawalFindOneAndUpdate = Withdrawal.findOneAndUpdate;
    origPaymentFindOne = Payment.findOne;
    origPlanFindById = Plan.findById;
    origUserPlanFindOne = UserPlan.findOne;
    origUserPlanCreate = UserPlan.create;
    origTransactionCreate = Transaction.create;
    origTransactionFindOne = Transaction.findOne;
    origTransactionFindOneAndUpdate = Transaction.findOneAndUpdate;
    origWebhookEventCreate = WebhookEvent.create;
    origWebhookEventFindOne = WebhookEvent.findOne;
    origWebhookEventUpdateOne = WebhookEvent.updateOne;
    origAuditLogCreate = AuditLog.create;

    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${server.address().port}`;
        resolve();
      });
    });
  });

  after(async () => {
    User.findById = origUserFindById;
    Wallet.findOne = origWalletFindOne;
    Wallet.findOneAndUpdate = origWalletFindOneAndUpdate;
    Deposit.create = origDepositCreate;
    Deposit.findOne = origDepositFindOne;
    Deposit.findById = origDepositFindById;
    Deposit.findOneAndUpdate = origDepositFindOneAndUpdate;
    Deposit.updateOne = origDepositUpdateOne;
    Withdrawal.create = origWithdrawalCreate;
    Withdrawal.findOne = origWithdrawalFindOne;
    Withdrawal.findById = origWithdrawalFindById;
    Withdrawal.findOneAndUpdate = origWithdrawalFindOneAndUpdate;
    Payment.findOne = origPaymentFindOne;
    Plan.findById = origPlanFindById;
    UserPlan.findOne = origUserPlanFindOne;
    UserPlan.create = origUserPlanCreate;
    Transaction.create = origTransactionCreate;
    Transaction.findOne = origTransactionFindOne;
    Transaction.findOneAndUpdate = origTransactionFindOneAndUpdate;
    WebhookEvent.create = origWebhookEventCreate;
    WebhookEvent.findOne = origWebhookEventFindOne;
    WebhookEvent.updateOne = origWebhookEventUpdateOne;
    AuditLog.create = origAuditLogCreate;

    process.env = origEnvSnapshot;
    setRazorpayInstance(null);
    await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    process.env.NODE_ENV = 'test';
    process.env.RAZORPAY_WEBHOOK_SECRET = webhookSecret;
    delete process.env.BANK_TRANSFER_ENABLED;
    delete process.env.BANK_DEPOSIT_ENABLED;
    delete process.env.MANUAL_WITHDRAWAL_ENABLED;
    delete process.env.BANK_TRANSFER_TEST_MODE;
    process.env.BUSINESS_ACCOUNT_NAME = 'Sandbox Escrow Corp';
    process.env.BUSINESS_BANK_NAME = 'Sandbox Bank';
    process.env.BUSINESS_ACCOUNT_NUMBER = 'SBX9988776655';
    process.env.BUSINESS_ACCOUNT_IFSC = 'SBOX0009988';
    process.env.BUSINESS_UPI_ID = 'sandbox@sboxbank';

    users.clear();
    wallets.clear();
    deposits.clear();
    withdrawals.clear();
    payments.clear();
    userPlans = [];
    transactions = [];
    webhookEvents.clear();
    auditLogs = [];

    setRazorpayInstance({
      orders: {
        fetch: async (orderId) => {
          const dep = Array.from(deposits.values()).find((d) => d.orderId === orderId);
          return {
            id: orderId,
            amount: dep ? Math.round(dep.amount * 100) : 100000,
            currency: dep?.currency || 'INR',
            status: 'created',
          };
        },
        fetchPayments: async () => ({ entity: 'collection', count: 0, items: [] }),
      },
      payments: {
        fetch: async (paymentId) => ({
          id: paymentId,
          status: 'created',
          captured: false,
          amount_refunded: 0,
        }),
      },
    });

    users.set(String(userId), { _id: userId, name: 'Test Miner', email: 'miner@test.com', role: 'user', isActive: true });
    users.set(String(adminId), { _id: adminId, name: 'Test Admin', email: 'admin@test.com', role: 'admin', isActive: true });

    wallets.set(String(userId), {
      _id: new mongoose.Types.ObjectId(),
      user: userId,
      balance: 2000,
      referralIncome: 0,
      planIncome: 0,
      totalWithdrawn: 0,
      processedOperations: [],
    });

    User.findById = (id) => ({
      select: () => Promise.resolve(users.get(String(id)) || null),
    });

    Wallet.findOne = (query) => {
      const w = wallets.get(String(query.user));
      return Promise.resolve(w ? { ...w } : null);
    };

    Wallet.findOneAndUpdate = async (query, update) => {
      const w = wallets.get(String(query.user));
      if (!w) return null;
      if (query.balance?.$gte !== undefined && w.balance < query.balance.$gte) return null;
      if (query.processedOperations?.$ne && w.processedOperations.includes(query.processedOperations.$ne)) {
        return null;
      }
      if (update.$inc?.balance !== undefined) w.balance += update.$inc.balance;
      if (update.$inc?.totalWithdrawn !== undefined) w.totalWithdrawn += update.$inc.totalWithdrawn;
      if (update.$addToSet?.processedOperations && !w.processedOperations.includes(update.$addToSet.processedOperations)) {
        w.processedOperations.push(update.$addToSet.processedOperations);
      }
      wallets.set(String(query.user), w);
      return { ...w };
    };

    Deposit.create = async (doc) => {
      const item = Array.isArray(doc) ? doc[0] : doc;
      const id = new mongoose.Types.ObjectId();
      const created = {
        _id: id,
        ...item,
        save: async function () {
          deposits.set(String(this._id), this);
          return this;
        },
      };
      deposits.set(String(id), created);
      return created;
    };

    Deposit.findOne = async (query) => {
      for (const d of deposits.values()) {
        if (query.depositReference && d.depositReference === query.depositReference) return d;
        if (query.orderId && d.orderId === query.orderId) return d;
        if (query.utr && d.utr === query.utr) return d;
      }
      return null;
    };

    Deposit.findById = async (id) => {
      const d = deposits.get(String(id));
      if (!d) return null;
      return {
        ...d,
        save: async function () {
          deposits.set(String(this._id), this);
          return this;
        },
      };
    };

    Deposit.findOneAndUpdate = async (filter, update) => {
      const d = deposits.get(String(filter._id));
      if (!d) return null;
      if (filter.status?.$in && !filter.status.$in.includes(d.status)) return null;
      if (filter.provider === 'bank_transfer' && d.provider !== 'bank_transfer') return null;
      if (filter.provider?.$ne && d.provider === filter.provider.$ne) return null;
      if (update.$set) {
        for (const [k, v] of Object.entries(update.$set)) {
          if (k.startsWith('metadata.')) {
            d.metadata = { ...(d.metadata || {}), [k.slice(9)]: v };
          } else {
            d[k] = v;
          }
        }
      }
      deposits.set(String(d._id), d);
      return { ...d };
    };

    Deposit.updateOne = async (filter, update) => {
      const d = deposits.get(String(filter._id));
      if (d && update.$set) {
        for (const [k, v] of Object.entries(update.$set)) {
          if (k.startsWith('metadata.')) {
            d.metadata = { ...(d.metadata || {}), [k.slice(9)]: v };
          } else {
            d[k] = v;
          }
        }
        deposits.set(String(d._id), d);
      }
      return { acknowledged: true, modifiedCount: d ? 1 : 0 };
    };

    Withdrawal.create = async (doc) => {
      const item = Array.isArray(doc) ? doc[0] : doc;
      const id = new mongoose.Types.ObjectId();
      const created = {
        _id: id,
        ...item,
        save: async function () {
          withdrawals.set(String(this._id), this);
          return this;
        },
      };
      withdrawals.set(String(id), created);
      return Array.isArray(doc) ? [created] : created;
    };

    Withdrawal.findOne = async (query) => {
      for (const w of withdrawals.values()) {
        if (query.user && String(w.user) !== String(query.user)) continue;
        if (query.idempotencyKey && w.idempotencyKey !== query.idempotencyKey) continue;
        if (query.utr) {
          if (w.utr !== query.utr) continue;
          if (query._id?.$ne && String(w._id) === String(query._id.$ne)) continue;
          return { ...w };
        }
        if (query.idempotencyKey) return { ...w };
      }
      return null;
    };

    Withdrawal.findById = async (id) => {
      const w = withdrawals.get(String(id));
      if (!w) return null;
      return {
        ...w,
        save: async function () {
          withdrawals.set(String(this._id), this);
          return this;
        },
      };
    };

    Withdrawal.findOneAndUpdate = async (filter, update) => {
      const w = withdrawals.get(String(filter._id));
      if (!w) return null;
      if (filter.status?.$in && !filter.status.$in.includes(w.status)) return null;
      if (typeof filter.status === 'string' && w.status !== filter.status) return null;
      if (filter.refundIssued !== undefined && w.refundIssued !== filter.refundIssued) return null;
      if (filter['metadata.totalWithdrawnIncremented']?.$ne === true && w.metadata?.totalWithdrawnIncremented === true) {
        return null;
      }
      if (update.$set) {
        for (const [k, v] of Object.entries(update.$set)) {
          if (k.startsWith('metadata.')) {
            w.metadata = { ...(w.metadata || {}), [k.slice(9)]: v };
          } else {
            w[k] = v;
          }
        }
      }
      if (update.$push?.statusHistory) {
        if (!Array.isArray(w.statusHistory)) w.statusHistory = [];
        w.statusHistory.push(update.$push.statusHistory);
      }
      withdrawals.set(String(w._id), w);
      return { ...w };
    };

    Payment.findOne = (query) => {
      const p = payments.get(query.orderId) || null;
      if (!p) return { populate: async () => null };
      const wrapped = {
        ...p,
        save: async function () {
          payments.set(this.orderId, this);
          return this;
        },
      };
      return {
        populate: async () => wrapped,
        then: (resolve) => resolve(wrapped),
      };
    };

    Plan.findById = async () => ({
      _id: planId,
      name: 'Starter Plan',
      price: 300,
      durationDays: 30,
      dailyRoiRate: 0.01,
      hashRate: '15 MH/s',
      features: [],
    });

    UserPlan.findOne = async () => null;
    UserPlan.create = async (doc) => {
      const item = Array.isArray(doc) ? doc[0] : doc;
      const created = { _id: new mongoose.Types.ObjectId(), ...item };
      userPlans.push(created);
      return created;
    };

    Transaction.create = async (doc) => {
      const items = Array.isArray(doc) ? doc : [doc];
      const created = items.map((i) => ({ _id: new mongoose.Types.ObjectId(), ...i }));
      transactions.push(...created);
      return Array.isArray(doc) ? created : created[0];
    };
    Transaction.findOne = async (query) => transactions.find((t) => t.reference === query.reference) || null;
    Transaction.findOneAndUpdate = async (query, update) => {
      const t = transactions.find((item) => item.reference === query.reference);
      if (t && update.$set) Object.assign(t, update.$set);
      return t || null;
    };

    WebhookEvent.create = async (doc) => {
      const item = Array.isArray(doc) ? doc[0] : doc;
      const key = `${item.provider || 'razorpay'}:${item.eventId}`;
      if (webhookEvents.has(key)) {
        const err = new Error('E11000 duplicate key');
        err.code = 11000;
        throw err;
      }
      const created = { _id: new mongoose.Types.ObjectId(), ...item };
      webhookEvents.set(key, created);
      return created;
    };
    WebhookEvent.findOne = async (query) => webhookEvents.get(`${query.provider || 'razorpay'}:${query.eventId}`) || null;
    WebhookEvent.updateOne = async (filter, update) => {
      const doc = webhookEvents.get(`${filter.provider || 'razorpay'}:${filter.eventId}`);
      if (doc && update.$set) Object.assign(doc, update.$set);
      return { acknowledged: true, modifiedCount: doc ? 1 : 0 };
    };

    AuditLog.create = async (doc) => {
      const items = Array.isArray(doc) ? doc : [doc];
      auditLogs.push(...items);
      return items;
    };
  });

  describe('1. Bank Transfer Configuration Security', () => {
    it('never activates test mode in production even if BANK_TRANSFER_TEST_MODE=true', () => {
      process.env.NODE_ENV = 'production';
      process.env.BANK_TRANSFER_TEST_MODE = 'true';
      delete process.env.BANK_TRANSFER_ENABLED;
      delete process.env.BANK_DEPOSIT_ENABLED;
      delete process.env.MANUAL_WITHDRAWAL_ENABLED;

      const cfg = getBankTransferConfig();
      assert.strictEqual(cfg.isProd, true);
      assert.strictEqual(cfg.isTestMode, false);
      assert.strictEqual(cfg.bankTransferEnabled, false);
      assert.strictEqual(cfg.bankDepositEnabled, false);
      assert.strictEqual(cfg.manualWithdrawalEnabled, false);
      assert.strictEqual(cfg.businessBankDetails, null);
    });

    it('enforces BANK_TRANSFER_ENABLED=false as a global kill switch', () => {
      process.env.NODE_ENV = 'test';
      process.env.BANK_TRANSFER_ENABLED = 'false';
      process.env.BANK_DEPOSIT_ENABLED = 'true';
      process.env.MANUAL_WITHDRAWAL_ENABLED = 'true';

      const cfg = getBankTransferConfig();
      assert.strictEqual(cfg.bankTransferEnabled, false);
      assert.strictEqual(cfg.bankDepositEnabled, false);
      assert.strictEqual(cfg.manualWithdrawalEnabled, false);
      assert.strictEqual(cfg.businessBankDetails, null);
    });

    it('controls deposit and withdrawal flags independently', () => {
      process.env.NODE_ENV = 'test';
      process.env.BANK_TRANSFER_ENABLED = 'true';
      process.env.BANK_TRANSFER_TEST_MODE = 'false';
      process.env.BANK_DEPOSIT_ENABLED = 'true';
      process.env.MANUAL_WITHDRAWAL_ENABLED = 'false';

      const cfg1 = getBankTransferConfig();
      assert.strictEqual(cfg1.bankDepositEnabled, true);
      assert.strictEqual(cfg1.manualWithdrawalEnabled, false);
      assert.ok(cfg1.businessBankDetails);

      process.env.BANK_DEPOSIT_ENABLED = 'false';
      process.env.MANUAL_WITHDRAWAL_ENABLED = 'true';
      const cfg2 = getBankTransferConfig();
      assert.strictEqual(cfg2.bankDepositEnabled, false);
      assert.strictEqual(cfg2.manualWithdrawalEnabled, true);
      assert.strictEqual(cfg2.businessBankDetails, null);
    });

    it('fails safely with zero fabricated banking details when bank account env vars are missing', () => {
      process.env.NODE_ENV = 'production';
      process.env.BANK_TRANSFER_ENABLED = 'true';
      process.env.BANK_DEPOSIT_ENABLED = 'true';
      delete process.env.BUSINESS_ACCOUNT_NAME;
      delete process.env.BUSINESS_BANK_NAME;
      delete process.env.BUSINESS_ACCOUNT_NUMBER;
      delete process.env.BUSINESS_ACCOUNT_IFSC;
      delete process.env.BUSINESS_UPI_ID;

      const cfg = getBankTransferConfig();
      assert.strictEqual(cfg.bankDepositEnabled, false);
      assert.strictEqual(cfg.businessBankDetails, null);
    });
  });

  describe('2. User Withdrawal Feature Flag Enforcement', () => {
    it('rejects new withdrawals with HTTP 403 when manual withdrawals are disabled', async () => {
      process.env.MANUAL_WITHDRAWAL_ENABLED = 'false';

      const res = await fetch(`${baseUrl}/api/v1/wallet/withdraw`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${userToken}`,
        },
        body: JSON.stringify({
          amount: 200,
          idempotencyKey: 'wth_disabled_key_01',
          payoutMethod: 'upi',
          payoutDetails: { upiId: 'miner@okaxis' },
        }),
      });

      assert.strictEqual(res.status, 403);
      const data = await res.json();
      assert.strictEqual(data.success, false);
      assert.match(data.message, /disabled/i);
      assert.strictEqual(wallets.get(String(userId)).balance, 2000);
    });

    it('preserves idempotency for already-created withdrawals even after withdrawals are disabled', async () => {
      const existing = await Withdrawal.create({
        user: userId,
        wallet: wallets.get(String(userId))._id,
        amount: 250,
        withdrawalReference: 'WTH-EXISTING-IDEMP',
        idempotencyKey: 'wth_existing_retry_01',
        status: 'PENDING',
      });

      process.env.MANUAL_WITHDRAWAL_ENABLED = 'false';

      const res = await fetch(`${baseUrl}/api/v1/wallet/withdraw`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${userToken}`,
        },
        body: JSON.stringify({
          amount: 250,
          idempotencyKey: 'wth_existing_retry_01',
          payoutMethod: 'upi',
          payoutDetails: { upiId: 'miner@okaxis' },
        }),
      });

      assert.strictEqual(res.status, 201);
      const data = await res.json();
      assert.strictEqual(data.isIdempotent, true);
      assert.strictEqual(data.withdrawal.withdrawalReference, existing.withdrawalReference);
    });
  });

  describe('3. Admin Withdrawal State Machine & Evidence Hardening', () => {
    it('prevents PENDING withdrawal from bypassing approval directly to PROCESSING or COMPLETED', async () => {
      const wth = await Withdrawal.create({
        user: userId,
        wallet: wallets.get(String(userId))._id,
        amount: 300,
        withdrawalReference: 'WTH-BYPASS-01',
        status: 'PENDING',
      });

      await assert.rejects(
        () => processWithdrawalAdmin(adminId, wth._id, { utr: 'UTR999888777' }),
        (err) => err.statusCode === 400 && /must be APPROVED/i.test(err.message)
      );

      await assert.rejects(
        () =>
          updateWithdrawalStatusAdmin(adminId, wth._id, {
            status: 'PROCESSING',
            utr: 'UTR999888777',
          }),
        (err) => err.statusCode === 400 && /Invalid state transition/i.test(err.message)
      );

      await assert.rejects(
        () =>
          updateWithdrawalStatusAdmin(adminId, wth._id, {
            status: 'COMPLETED',
            utr: 'UTR999888777',
            verificationSource: 'HDFC Statement Ref #9988',
          }),
        (err) => err.statusCode === 400 && /Invalid state transition/i.test(err.message)
      );
    });

    it('rejects duplicate UTR across different withdrawals and enforces APPROVED -> PROCESSING -> COMPLETED', async () => {
      await Withdrawal.create({
        user: userId,
        wallet: wallets.get(String(userId))._id,
        amount: 200,
        withdrawalReference: 'WTH-UTR-ORIG',
        status: 'PROCESSING',
        utr: 'HDFC987654321',
      });

      const wth2 = await Withdrawal.create({
        user: userId,
        wallet: wallets.get(String(userId))._id,
        amount: 300,
        withdrawalReference: 'WTH-UTR-DUP',
        status: 'APPROVED',
      });

      await assert.rejects(
        () => processWithdrawalAdmin(adminId, wth2._id, { utr: 'HDFC987654321' }),
        (err) => err.statusCode === 400 && /Duplicate UTR/i.test(err.message)
      );

      // Cannot complete APPROVED directly without PROCESSING
      await assert.rejects(
        () =>
          completeWithdrawalAdmin(adminId, wth2._id, {
            verificationSource: 'HDFC Corporate Statement Ref #1234',
          }),
        (err) => err.statusCode === 400 && /PROCESSING/i.test(err.message)
      );
    });

    it('rejects trivial free-text verification sources and prevents double totalWithdrawn updates', async () => {
      const wth = await Withdrawal.create({
        user: userId,
        wallet: wallets.get(String(userId))._id,
        amount: 400,
        withdrawalReference: 'WTH-EVIDENCE-01',
        status: 'PROCESSING',
        utr: 'HDFC112233445',
      });

      // Trivial free text rejected
      await assert.rejects(
        () => completeWithdrawalAdmin(adminId, wth._id, { verificationSource: 'verified' }),
        (err) => err.statusCode === 400
      );

      // Echoing UTR rejected
      await assert.rejects(
        () => completeWithdrawalAdmin(adminId, wth._id, { verificationSource: 'HDFC112233445' }),
        (err) => err.statusCode === 400
      );

      // Valid structured statement ref succeeds once
      const res1 = await completeWithdrawalAdmin(adminId, wth._id, {
        verificationSource: 'HDFC Corporate Statement Batch #4455',
      });
      assert.strictEqual(res1.success, true);
      assert.strictEqual(wallets.get(String(userId)).totalWithdrawn, 400);

      // Duplicate completion is idempotent and does not increment totalWithdrawn twice
      const res2 = await completeWithdrawalAdmin(adminId, wth._id, {
        verificationSource: 'HDFC Corporate Statement Batch #4455',
      });
      assert.strictEqual(res2.isAlreadyCompleted, true);
      assert.strictEqual(wallets.get(String(userId)).totalWithdrawn, 400);
    });

    it('does not swallow AuditLog write failures during admin withdrawal actions', async () => {
      const wth = await Withdrawal.create({
        user: userId,
        wallet: wallets.get(String(userId))._id,
        amount: 150,
        withdrawalReference: 'WTH-AUDIT-FAIL',
        status: 'APPROVED',
      });

      AuditLog.create = async () => {
        throw new Error('AuditLog storage unavailable');
      };

      await assert.rejects(
        () => processWithdrawalAdmin(adminId, wth._id, { utr: 'IMPS55667788' }),
        /AuditLog storage unavailable/
      );
    });
  });

  describe('4. Deposit Credit & Reconciliation Security', () => {
    it('requires independent bank settlement evidence to approve deposit and avoids synthetic paymentIds', async () => {
      const dep = await Deposit.create({
        user: userId,
        wallet: wallets.get(String(userId))._id,
        amount: 500,
        currency: 'INR',
        depositReference: 'DEP-EVIDENCE-01',
        provider: 'bank_transfer',
        status: 'PENDING_VERIFICATION',
        utr: 'USERUTR998877',
        isTest: true,
      });

      // Missing verification source -> rejected
      await assert.rejects(
        () => approveDepositAdmin(adminId, dep._id, {}),
        (err) => err.statusCode === 400 && /settlement evidence/i.test(err.message)
      );
      assert.strictEqual(wallets.get(String(userId)).balance, 2000);

      // Repeating user's submitted UTR alone -> rejected
      await assert.rejects(
        () => approveDepositAdmin(adminId, dep._id, { verificationSource: 'USERUTR998877' }),
        (err) => err.statusCode === 400
      );
      assert.strictEqual(wallets.get(String(userId)).balance, 2000);

      // Valid bank statement evidence credits once without synthetic pay_apprv_ ID
      const approved = await approveDepositAdmin(adminId, dep._id, {
        verificationSource: 'HDFC Statement Credit Entry #88123',
      });
      assert.strictEqual(approved.success, true);
      assert.strictEqual(approved.deposit.status, 'COMPLETED');
      assert.strictEqual(wallets.get(String(userId)).balance, 2500);
      assert.strictEqual(approved.deposit.paymentId, undefined);
    });

    it('prevents PENDING_VERIFICATION, ON_HOLD, and created deposits from crediting via generic or reconcile paths', async () => {
      const depPending = await Deposit.create({
        user: userId,
        wallet: wallets.get(String(userId))._id,
        amount: 1000,
        currency: 'INR',
        depositReference: 'DEP-PENDING-BLOCK',
        provider: 'bank_transfer',
        status: 'PENDING_VERIFICATION',
        utr: 'UTR_PEND_001',
      });

      const depHold = await Deposit.create({
        user: userId,
        wallet: wallets.get(String(userId))._id,
        amount: 1000,
        currency: 'INR',
        depositReference: 'DEP-HOLD-BLOCK',
        provider: 'bank_transfer',
        status: 'ON_HOLD',
        utr: 'UTR_HOLD_001',
      });

      const depCreated = await Deposit.create({
        user: userId,
        wallet: wallets.get(String(userId))._id,
        amount: 1000,
        currency: 'INR',
        depositReference: 'DEP-CREATED-UNPAID',
        provider: 'razorpay',
        orderId: 'order_unpaid_001',
        status: 'created',
      });

      await assert.rejects(
        () => processDepositCredit({ deposit: depPending }),
        (err) => err.statusCode === 403
      );
      await assert.rejects(
        () => processDepositCredit({ deposit: depHold }),
        (err) => err.statusCode === 403
      );
      await assert.rejects(
        () => verifyDeposit(userId, { depositReference: depPending.depositReference, signature: 'x' }),
        (err) => err.statusCode === 400
      );

      const recPending = await reconcileDepositRecord(depPending.depositReference);
      const recHold = await reconcileDepositRecord(depHold.depositReference);
      const recCreated = await reconcileDepositRecord(depCreated.depositReference);

      assert.strictEqual(recPending.status, 'unmodified');
      assert.strictEqual(recHold.status, 'unmodified');
      assert.strictEqual(recCreated.status, 'unmodified');
      assert.strictEqual(wallets.get(String(userId)).balance, 2000);
    });

    it('blocks crediting test or mock deposits in production', async () => {
      process.env.NODE_ENV = 'production';
      const testDep = await Deposit.create({
        user: userId,
        wallet: wallets.get(String(userId))._id,
        amount: 500,
        currency: 'INR',
        depositReference: 'DEP-TEST-PROD-BLOCK',
        provider: 'mock',
        status: 'pending',
        isTest: true,
      });

      await assert.rejects(
        () => processDepositCredit({ deposit: testDep }),
        (err) => err.statusCode === 403
      );
      await assert.rejects(
        () => reconcileDepositRecord(testDep.depositReference),
        (err) => err.statusCode === 403
      );
      assert.strictEqual(wallets.get(String(userId)).balance, 2000);
    });
  });

  describe('5. Razorpay Webhook Verification & Integrity', () => {
    it('rejects missing rawBody with 400 instead of falling back to JSON.stringify(req.body)', async () => {
      const bodyObj = {
        id: 'evt_no_raw_body',
        event: 'payment.captured',
        payload: { payment: { entity: { id: 'pay_1', order_id: 'ord_1', amount: 30000, currency: 'INR' } } },
      };
      const forgedSigUsingJson = signWebhook(JSON.stringify(bodyObj));

      const req = {
        headers: {
          'x-razorpay-signature': forgedSigUsingJson,
          'x-razorpay-event-id': 'evt_no_raw_body',
        },
        body: bodyObj,
        // rawBody intentionally omitted
      };

      let statusCode = 0;
      let jsonData = null;
      const res = {
        status(code) {
          statusCode = code;
          return this;
        },
        json(data) {
          jsonData = data;
          return this;
        },
      };

      await handleWebhook(req, res, () => {});
      assert.strictEqual(statusCode, 400);
      assert.strictEqual(jsonData.success, false);
      assert.match(jsonData.message, /Raw webhook request body is required/i);
    });

    it('rejects plan-purchase webhooks with mismatched amount, currency, userId, or invalid status', async () => {
      const orderId = 'order_plan_sec_001';
      payments.set(orderId, {
        _id: new mongoose.Types.ObjectId(),
        user: userId,
        plan: planId,
        gateway: 'razorpay',
        orderId,
        amount: 300,
        amountInPaise: 30000,
        currency: 'INR',
        status: 'created',
      });

      const makeEvent = (overrideEntity = {}) => {
        const payload = {
          id: `evt_${Math.random().toString(36).slice(2, 10)}`,
          event: 'payment.captured',
          payload: {
            payment: {
              entity: {
                id: 'pay_plan_sec_001',
                order_id: orderId,
                amount: 30000,
                currency: 'INR',
                status: 'captured',
                notes: { userId: String(userId) },
                ...overrideEntity,
              },
            },
          },
        };
        const rawBody = JSON.stringify(payload);
        return { rawBody, signature: signWebhook(rawBody), payload };
      };

      // Mismatched amount
      const amtEvt = makeEvent({ amount: 10000 });
      const resAmt = await handleWebhookEvent(amtEvt.rawBody, amtEvt.signature, amtEvt.payload);
      assert.strictEqual(resAmt.status, 'rejected');
      assert.match(resAmt.reason, /Amount mismatch/i);

      // Mismatched currency
      payments.get(orderId).status = 'created';
      const currEvt = makeEvent({ currency: 'USD' });
      const resCurr = await handleWebhookEvent(currEvt.rawBody, currEvt.signature, currEvt.payload);
      assert.strictEqual(resCurr.status, 'rejected');
      assert.match(resCurr.reason, /Currency mismatch/i);

      // Mismatched userId
      payments.get(orderId).status = 'created';
      const userEvt = makeEvent({ notes: { userId: String(otherUserId) } });
      const resUser = await handleWebhookEvent(userEvt.rawBody, userEvt.signature, userEvt.payload);
      assert.strictEqual(resUser.status, 'rejected');
      assert.match(resUser.reason, /User mismatch/i);

      // Invalid status ('failed' instead of 'captured')
      payments.get(orderId).status = 'created';
      const statusEvt = makeEvent({ status: 'failed' });
      const resStatus = await handleWebhookEvent(statusEvt.rawBody, statusEvt.signature, statusEvt.payload);
      assert.strictEqual(resStatus.status, 'rejected');
      assert.match(resStatus.reason, /Payment status mismatch/i);

      // Zero plans activated
      assert.strictEqual(userPlans.length, 0);
    });
  });
});
