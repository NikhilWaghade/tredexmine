import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import app from '../src/app.js';
import { User } from '../src/models/User.js';
import { Wallet } from '../src/models/Wallet.js';
import { Deposit } from '../src/models/Deposit.js';
import { Transaction } from '../src/models/Transaction.js';
import { AuditLog } from '../src/models/AuditLog.js';
import { generateAccessToken } from '../src/utils/tokenService.js';
import { getBankTransferConfig } from '../src/config/bankTransferConfig.js';
import { getRazorpayInstance } from '../src/config/razorpay.js';
import { validateAuthCsrf } from '../src/middleware/csrfProtection.js';

describe('Deposit Provider Selection, Bank Transfer Config & Payment Regression Tests', () => {
  let server;
  let baseUrl;
  let savedEnv;

  const userId = new mongoose.Types.ObjectId();
  const adminId = new mongoose.Types.ObjectId();

  let userToken;
  let adminToken;

  // In-memory state
  let users = new Map();
  let wallets = new Map();
  let deposits = new Map();
  let transactions = [];
  let auditLogs = [];

  // Original Mongoose & gateway methods
  let origUserFindById;
  let origWalletFindOne;
  let origWalletFindOneAndUpdate;
  let origDepositCreate;
  let origDepositFindOne;
  let origDepositFindById;
  let origDepositFindOneAndUpdate;
  let origDepositUpdateOne;
  let origTransactionCreate;
  let origTransactionFindOne;
  let origTransactionFindOneAndUpdate;
  let origAuditLogCreate;
  let origRzpOrdersCreate;

  const setValidBankEnv = () => {
    process.env.BUSINESS_ACCOUNT_NAME = 'Minetrades Corp Pvt Ltd';
    process.env.BUSINESS_BANK_NAME = 'HDFC Bank';
    process.env.BUSINESS_ACCOUNT_NUMBER = '50200012345678';
    process.env.BUSINESS_ACCOUNT_IFSC = 'hdfc0001234';
    process.env.BUSINESS_UPI_ID = 'minetrades@hdfcbank';
  };

  const clearBankEnv = () => {
    delete process.env.BUSINESS_ACCOUNT_NAME;
    delete process.env.BUSINESS_BANK_NAME;
    delete process.env.BUSINESS_ACCOUNT_NUMBER;
    delete process.env.BUSINESS_ACCOUNT_IFSC;
    delete process.env.BUSINESS_UPI_ID;
    delete process.env.BANK_TRANSFER_ENABLED;
    delete process.env.BANK_DEPOSIT_ENABLED;
    delete process.env.BANK_TRANSFER_TEST_MODE;
  };

  before(async () => {
    savedEnv = {
      NODE_ENV: process.env.NODE_ENV,
      JWT_SECRET: process.env.JWT_SECRET,
      JWT_REFRESH_SECRET: process.env.JWT_REFRESH_SECRET,
      BANK_TRANSFER_ENABLED: process.env.BANK_TRANSFER_ENABLED,
      BANK_DEPOSIT_ENABLED: process.env.BANK_DEPOSIT_ENABLED,
      BANK_TRANSFER_TEST_MODE: process.env.BANK_TRANSFER_TEST_MODE,
      MANUAL_WITHDRAWAL_ENABLED: process.env.MANUAL_WITHDRAWAL_ENABLED,
      BUSINESS_ACCOUNT_NAME: process.env.BUSINESS_ACCOUNT_NAME,
      BUSINESS_BANK_NAME: process.env.BUSINESS_BANK_NAME,
      BUSINESS_ACCOUNT_NUMBER: process.env.BUSINESS_ACCOUNT_NUMBER,
      BUSINESS_ACCOUNT_IFSC: process.env.BUSINESS_ACCOUNT_IFSC,
      BUSINESS_UPI_ID: process.env.BUSINESS_UPI_ID,
      RAZORPAY_KEY_ID: process.env.RAZORPAY_KEY_ID,
      RAZORPAY_KEY_SECRET: process.env.RAZORPAY_KEY_SECRET,
    };

    process.env.NODE_ENV = 'test';
    process.env.JWT_SECRET = 'test_bank_provider_access_secret_key_0123456789';
    process.env.JWT_REFRESH_SECRET = 'test_bank_provider_refresh_secret_key_9876543210';
    process.env.RAZORPAY_KEY_ID = 'rzp_test_regression_key_12345';
    process.env.RAZORPAY_KEY_SECRET = 'rzp_test_regression_secret_98765';

    userToken = generateAccessToken({ id: userId, role: 'user' });
    adminToken = generateAccessToken({ id: adminId, role: 'admin' });

    // Stub Mongoose models
    origUserFindById = User.findById;
    origWalletFindOne = Wallet.findOne;
    origWalletFindOneAndUpdate = Wallet.findOneAndUpdate;
    origDepositCreate = Deposit.create;
    origDepositFindOne = Deposit.findOne;
    origDepositFindById = Deposit.findById;
    origDepositFindOneAndUpdate = Deposit.findOneAndUpdate;
    origDepositUpdateOne = Deposit.updateOne;
    origTransactionCreate = Transaction.create;
    origTransactionFindOne = Transaction.findOne;
    origTransactionFindOneAndUpdate = Transaction.findOneAndUpdate;
    origAuditLogCreate = AuditLog.create;

    const rzpOrders = new Map();
    const rzpInstance = getRazorpayInstance();
    if (rzpInstance?.orders) {
      origRzpOrdersCreate = rzpInstance.orders.create;
      rzpInstance.orders.create = async ({ amount, currency = 'INR', notes = {} }) => {
        const order = {
          id: `order_rzp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          amount,
          currency,
          notes,
          status: 'created',
        };
        rzpOrders.set(order.id, order);
        return order;
      };
      rzpInstance.orders.fetch = async (orderId) =>
        rzpOrders.get(orderId) || { id: orderId, amount: 75000, currency: 'INR', status: 'paid' };
      rzpInstance.orders.fetchPayments = async (orderId) => ({
        entity: 'collection',
        count: 1,
        items: [
          {
            id: `pay_mock_${orderId}`,
            order_id: orderId,
            amount: rzpOrders.get(orderId)?.amount ?? 75000,
            currency: rzpOrders.get(orderId)?.currency ?? 'INR',
            notes: rzpOrders.get(orderId)?.notes ?? {},
            status: 'captured',
            captured: true,
            amount_refunded: 0,
          },
        ],
      });
    }
    if (rzpInstance?.payments) {
      rzpInstance.payments.fetch = async (paymentId) => {
        const recentOrder = Array.from(rzpOrders.values()).pop();
        return {
          id: paymentId,
          order_id: recentOrder?.id || 'order_rzp_mock',
          amount: recentOrder?.amount ?? 75000,
          currency: recentOrder?.currency ?? 'INR',
          notes: recentOrder?.notes ?? {},
          status: 'captured',
          captured: true,
          amount_refunded: 0,
        };
      };
    }

    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const address = server.address();
        baseUrl = `http://127.0.0.1:${address.port}`;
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
    Transaction.create = origTransactionCreate;
    Transaction.findOne = origTransactionFindOne;
    Transaction.findOneAndUpdate = origTransactionFindOneAndUpdate;
    AuditLog.create = origAuditLogCreate;

    const rzpInstance = getRazorpayInstance();
    if (rzpInstance?.orders && origRzpOrdersCreate) {
      rzpInstance.orders.create = origRzpOrdersCreate;
    }

    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }

    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  beforeEach(() => {
    process.env.NODE_ENV = 'test';
    clearBankEnv();
    setValidBankEnv();
    process.env.BANK_TRANSFER_ENABLED = 'true';
    process.env.BANK_DEPOSIT_ENABLED = 'true';

    users.clear();
    wallets.clear();
    deposits.clear();
    transactions = [];
    auditLogs = [];

    users.set(String(userId), {
      _id: userId,
      name: 'Nikhil User',
      email: 'nikhil@minetrades.test',
      role: 'user',
      isActive: true,
    });
    users.set(String(adminId), {
      _id: adminId,
      name: 'Finance Admin',
      email: 'admin@minetrades.test',
      role: 'admin',
      isActive: true,
    });

    wallets.set(String(userId), {
      _id: new mongoose.Types.ObjectId(),
      user: userId,
      balance: 1000,
      lockedBalance: 0,
      referralIncome: 0,
      planIncome: 0,
      totalWithdrawn: 0,
      processedOperations: [],
      save: async function () {
        return this;
      },
      toObject: function () {
        return { ...this };
      },
    });

    User.findById = (id) => ({
      select: () => Promise.resolve(users.get(String(id)) || null),
    });

    Wallet.findOne = (query) => {
      const w = wallets.get(String(query.user));
      return Promise.resolve(w ? { ...w } : null);
    };

    Wallet.findOneAndUpdate = async (query, update) => {
      const uId = String(query.user);
      const w = wallets.get(uId);
      if (!w) return null;

      if (query.balance?.$gte !== undefined && w.balance < query.balance.$gte) {
        return null;
      }
      if (query.processedOperations?.$ne && w.processedOperations.includes(query.processedOperations.$ne)) {
        return null;
      }

      if (update.$inc) {
        if (update.$inc.balance !== undefined) w.balance += update.$inc.balance;
        if (update.$inc.totalWithdrawn !== undefined) w.totalWithdrawn += update.$inc.totalWithdrawn;
      }
      if (update.$addToSet?.processedOperations) {
        if (!w.processedOperations.includes(update.$addToSet.processedOperations)) {
          w.processedOperations.push(update.$addToSet.processedOperations);
        }
      }

      wallets.set(uId, w);
      return { ...w };
    };

    Deposit.create = async (doc) => {
      const item = Array.isArray(doc) ? doc[0] : doc;
      const id = new mongoose.Types.ObjectId();
      const created = {
        _id: id,
        status: 'created',
        ...item,
        createdAt: new Date(),
        updatedAt: new Date(),
        save: async function () {
          deposits.set(String(this._id), this);
          return this;
        },
        toObject: function () {
          return { ...this };
        },
      };
      deposits.set(String(id), created);
      return Array.isArray(doc) ? [created] : created;
    };

    Deposit.findOne = (query) => {
      for (const d of deposits.values()) {
        if (query.utr && d.utr === query.utr) {
          return Promise.resolve(d);
        }
        if (query.depositReference && d.depositReference === query.depositReference) {
          return Promise.resolve(d);
        }
        if (query.orderId && d.orderId === query.orderId) {
          return Promise.resolve(d);
        }
        if (
          query.user &&
          String(d.user) === String(query.user) &&
          query.idempotencyKey &&
          d.idempotencyKey === query.idempotencyKey
        ) {
          return Promise.resolve(d);
        }
      }
      return Promise.resolve(null);
    };

    Deposit.findById = (id) => {
      const d = deposits.get(String(id));
      return Promise.resolve(d || null);
    };

    Deposit.findOneAndUpdate = async (query, update) => {
      const d = deposits.get(String(query._id));
      if (!d) return null;

      if (query.status?.$in && !query.status.$in.includes(d.status)) {
        return null;
      }
      if (query.status && typeof query.status === 'string' && d.status !== query.status) {
        return null;
      }

      if (update.$set) {
        Object.assign(d, update.$set);
      }
      if (update.$push?.statusHistory) {
        if (!Array.isArray(d.statusHistory)) d.statusHistory = [];
        d.statusHistory.push(update.$push.statusHistory);
      }
      deposits.set(String(d._id), d);
      return { ...d };
    };

    Deposit.updateOne = async (query, update) => {
      const d = deposits.get(String(query._id));
      if (d && update.$set) {
        Object.assign(d, update.$set);
        deposits.set(String(d._id), d);
      }
      return { acknowledged: true, modifiedCount: 1 };
    };

    Transaction.create = async (doc) => {
      const items = Array.isArray(doc) ? doc : [doc];
      const created = items.map((t) => ({ _id: new mongoose.Types.ObjectId(), ...t }));
      transactions.push(...created);
      return Array.isArray(doc) ? created : created[0];
    };

    Transaction.findOne = async (query) => {
      const found = transactions.find(
        (t) =>
          (!query.referenceId || t.referenceId === query.referenceId) &&
          (!query.type || t.type === query.type)
      );
      return found || null;
    };

    Transaction.findOneAndUpdate = async (query, update) => {
      let found = transactions.find(
        (t) => t.referenceId === query.referenceId && t.type === query.type
      );
      if (!found && update.$setOnInsert) {
        found = { _id: new mongoose.Types.ObjectId(), ...update.$setOnInsert };
        transactions.push(found);
      }
      return found ? { ...found } : null;
    };

    AuditLog.create = async (doc) => {
      const items = Array.isArray(doc) ? doc : [doc];
      auditLogs.push(...items);
      return items;
    };
  });

  describe('1. Frontend Provider Selection Persistence & Infinite Loop Fix', () => {
    it('breaks wallet:updated -> contextWallet loop and guards manual method selection against resets', () => {
      const walletPagePath = path.resolve(
        process.cwd(),
        '../client/src/pages/Wallet/index.jsx'
      );
      const src = fs.readFileSync(walletPagePath, 'utf8');

      // Infinite loop fix: loadWalletDetails must use contextWalletRef and empty dependency array
      assert.match(src, /const contextWalletRef = useRef\(contextWallet\);/);
      assert.match(src, /const isLoadingWalletRef = useRef\(false\);/);
      const loadFnMatch = src.match(
        /const loadWalletDetails = useCallback\(async \(\) => \{[\s\S]*?\n  \}, \[\]\);/
      );
      assert.ok(loadFnMatch, 'loadWalletDetails should use empty dependency array []');
      assert.doesNotMatch(loadFnMatch[0], /contextWallet\)/);

      // User selection persistence refs and handlers must protect depositMethodTab
      assert.match(src, /const hasInitializedMethodRef = useRef\(false\);/);
      assert.match(src, /const hasUserSelectedMethodRef = useRef\(false\);/);
      assert.match(src, /const handleSelectDepositMethod = useCallback/);
      assert.match(
        src,
        /if \(!hasInitializedMethodRef\.current && !hasUserSelectedMethodRef\.current\)/
      );
      assert.match(src, /onClick=\{\(\) => handleSelectDepositMethod\('bank_transfer'\)\}/);
      assert.match(src, /onClick=\{\(\) => handleSelectDepositMethod\('gateway'\)\}/);

      // Prod guard & accurate Razorpay description
      assert.match(
        src,
        /const effectiveProvider = isDevSimulationAvailable \? depositProvider : 'razorpay';/
      );
      assert.match(
        src,
        /description: `Wallet Deposit\$\{gatewayConfig\.isSandbox \? ' \(Test Mode\)' : ''\} - Ref: \$\{intentData\.depositReference\}`/
      );
    });
  });

  describe('2 & 3. Bank Transfer Availability & Missing Bank Configuration', () => {
    it('fails safely with MISSING_BANK_DETAILS when BUSINESS_* env vars are absent', async () => {
      clearBankEnv();
      process.env.BANK_TRANSFER_ENABLED = 'true';
      process.env.BANK_DEPOSIT_ENABLED = 'true';

      const res = await fetch(`${baseUrl}/api/v1/wallet/bank-transfer/config`, {
        headers: { Authorization: `Bearer ${userToken}` },
      });
      assert.strictEqual(res.status, 200);
      const data = await res.json();

      assert.strictEqual(data.success, true);
      assert.strictEqual(data.config.hasValidBankConfiguration, false);
      assert.strictEqual(data.config.bankDepositEnabled, false);
      assert.strictEqual(data.config.businessBankDetails, null);
      assert.strictEqual(data.config.unavailableReason, 'MISSING_BANK_DETAILS');
      assert.ok(data.config.unavailableMessage);

      // Server must also reject direct bank transfer submission with 403
      const submitRes = await fetch(`${baseUrl}/api/v1/wallet/deposit/bank-transfer`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${userToken}`,
        },
        body: JSON.stringify({
          amount: 500,
          utr: 'UTR1122334455',
          paymentDate: new Date().toISOString(),
          payerName: 'Nikhil Payer',
        }),
      });
      assert.strictEqual(submitRes.status, 403);
    });

    it('rejects placeholder bank account values and keeps bankDepositEnabled=false', () => {
      process.env.BUSINESS_ACCOUNT_NAME = 'placeholder_company';
      process.env.BUSINESS_BANK_NAME = 'dummy_bank';
      process.env.BUSINESS_ACCOUNT_NUMBER = 'your_account_number';
      process.env.BUSINESS_ACCOUNT_IFSC = 'change_me';

      const cfg = getBankTransferConfig();
      assert.strictEqual(cfg.hasValidBankConfiguration, false);
      assert.strictEqual(cfg.bankDepositEnabled, false);
      assert.strictEqual(cfg.businessBankDetails, null);
      assert.strictEqual(cfg.unavailableReason, 'MISSING_BANK_DETAILS');
    });
  });

  describe('4. Disabled Manual Deposits', () => {
    it('disables bank deposits when BANK_TRANSFER_ENABLED=false even if bank details exist', async () => {
      process.env.BANK_TRANSFER_ENABLED = 'false';
      process.env.BANK_DEPOSIT_ENABLED = 'true';

      const cfg = getBankTransferConfig();
      assert.strictEqual(cfg.bankTransferEnabled, false);
      assert.strictEqual(cfg.bankDepositEnabled, false);
      assert.strictEqual(cfg.unavailableReason, 'GLOBAL_DISABLED');
      assert.strictEqual(cfg.businessBankDetails, null);

      const submitRes = await fetch(`${baseUrl}/api/v1/wallet/deposit/bank-transfer`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${userToken}`,
        },
        body: JSON.stringify({
          amount: 500,
          utr: 'UTR9988776655',
          paymentDate: new Date().toISOString(),
          payerName: 'Nikhil Payer',
        }),
      });
      assert.strictEqual(submitRes.status, 403);
    });

    it('disables bank deposits when BANK_DEPOSIT_ENABLED=false even if BANK_TRANSFER_ENABLED=true', () => {
      process.env.BANK_TRANSFER_ENABLED = 'true';
      process.env.BANK_DEPOSIT_ENABLED = 'false';

      const cfg = getBankTransferConfig();
      assert.strictEqual(cfg.bankTransferEnabled, true);
      assert.strictEqual(cfg.bankDepositFlag, false);
      assert.strictEqual(cfg.bankDepositEnabled, false);
      assert.strictEqual(cfg.unavailableReason, 'DEPOSIT_DISABLED');
      assert.strictEqual(cfg.businessBankDetails, null);
    });
  });

  describe('5. Valid Bank Configuration (Development & Production)', () => {
    it('exposes formatted corporate bank details when flags and BUSINESS_* vars are valid in production', async () => {
      const prevFinOps = process.env.FINANCIAL_OPERATIONS_ENABLED;
      process.env.NODE_ENV = 'production';
      process.env.FINANCIAL_OPERATIONS_ENABLED = 'true';
      process.env.BANK_TRANSFER_TEST_MODE = 'true'; // Must still force isTestMode=false in prod
      process.env.BANK_TRANSFER_ENABLED = 'true';
      process.env.BANK_DEPOSIT_ENABLED = 'true';
      setValidBankEnv();

      try {
        const res = await fetch(`${baseUrl}/api/v1/wallet/bank-transfer/config`, {
          headers: { Authorization: `Bearer ${userToken}` },
        });
        assert.strictEqual(res.status, 200);
        const data = await res.json();

        assert.strictEqual(data.config.isProd, true);
        assert.strictEqual(data.config.isTestMode, false);
        assert.strictEqual(data.config.hasValidBankConfiguration, true);
        assert.strictEqual(data.config.bankDepositEnabled, true);
        assert.strictEqual(data.config.unavailableReason, null);
        assert.deepStrictEqual(
          {
            accountHolderName: data.config.businessBankDetails.accountHolderName,
            bankName: data.config.businessBankDetails.bankName,
            accountNumber: data.config.businessBankDetails.accountNumber,
            ifscCode: data.config.businessBankDetails.ifscCode,
            upiId: data.config.businessBankDetails.upiId,
          },
          {
            accountHolderName: 'Minetrades Corp Pvt Ltd',
            bankName: 'HDFC Bank',
            accountNumber: '50200012345678',
            ifscCode: 'HDFC0001234',
            upiId: 'minetrades@hdfcbank',
          }
        );
      } finally {
        if (prevFinOps === undefined) delete process.env.FINANCIAL_OPERATIONS_ENABLED;
        else process.env.FINANCIAL_OPERATIONS_ENABLED = prevFinOps;
      }
    });

    it('keeps bank transfer disabled in production unless explicit true flags are configured', () => {
      process.env.NODE_ENV = 'production';
      process.env.BANK_TRANSFER_TEST_MODE = 'true';
      delete process.env.BANK_TRANSFER_ENABLED;
      delete process.env.BANK_DEPOSIT_ENABLED;
      setValidBankEnv();

      const cfg = getBankTransferConfig();
      assert.strictEqual(cfg.isProd, true);
      assert.strictEqual(cfg.isTestMode, false);
      assert.strictEqual(cfg.bankDepositEnabled, false);
      assert.strictEqual(cfg.businessBankDetails, null);
    });
  });

  describe('6. Localhost vs Production Visibility, Blocking & Domain Origins', () => {
    it('blocks mock deposit provider in production while permitting it only in non-prod', async () => {
      process.env.NODE_ENV = 'production';
      const prodMockRes = await fetch(`${baseUrl}/api/v1/wallet/deposit/intent`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${userToken}`,
        },
        body: JSON.stringify({ amount: 500, provider: 'mock', idempotencyKey: 'vis_prod_mock_01' }),
      });
      assert.strictEqual(prodMockRes.status, 403);
      const prodData = await prodMockRes.json();
      assert.match(prodData.message, /blocked in production/i);

      process.env.NODE_ENV = 'development';
      const devMockRes = await fetch(`${baseUrl}/api/v1/wallet/deposit/intent`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${userToken}`,
        },
        body: JSON.stringify({ amount: 500, provider: 'mock', idempotencyKey: 'vis_dev_mock_01' }),
      });
      assert.strictEqual(devMockRes.status, 201);
    });

    it('allows minetrades.in production origin for CORS & auth CSRF and disables sim in client/.env.production', async () => {
      const corsRes = await fetch(`${baseUrl}/api/v1/wallet/bank-transfer/config`, {
        headers: {
          Origin: 'https://minetrades.in',
          Authorization: `Bearer ${userToken}`,
        },
      });
      assert.strictEqual(corsRes.status, 200);
      assert.strictEqual(corsRes.headers.get('access-control-allow-origin'), 'https://minetrades.in');

      let nextCalled = false;
      validateAuthCsrf(
        { headers: { origin: 'https://minetrades.in' } },
        { status: () => ({ json: () => {} }) },
        () => {
          nextCalled = true;
        }
      );
      assert.strictEqual(nextCalled, true);

      let blockedStatus = null;
      validateAuthCsrf(
        { headers: { origin: 'https://evil-attacker.example' } },
        {
          status: (code) => {
            blockedStatus = code;
            return { json: () => {} };
          },
        },
        () => {}
      );
      assert.strictEqual(blockedStatus, 403);
      // Trusted Referer is accepted when Origin is absent.
      let refererNextCalled = false;
      validateAuthCsrf(
        { headers: { referer: 'https://www.minetrades.in/account' } },
        { status: () => ({ json: () => ({}) }) },
        () => {
          refererNextCalled = true;
        }
      );
      assert.strictEqual(refererNextCalled, true);

      // Untrusted Referer is rejected.
      let refererBlockedStatus = null;
      validateAuthCsrf(
        { headers: { referer: 'https://evil-attacker.example/page' } },
        {
          status: (code) => {
            refererBlockedStatus = code;
            return { json: () => ({}) };
          },
        },
        () => {}
      );
      assert.strictEqual(refererBlockedStatus, 403);

      // Missing both Origin and Referer must be rejected.
      let missingHeadersStatus = null;
      validateAuthCsrf(
        { headers: {} },
        {
          status: (code) => {
            missingHeadersStatus = code;
            return { json: () => ({}) };
          },
        },
        () => {}
      );
      assert.strictEqual(missingHeadersStatus, 403);

      const prodEnv = fs.readFileSync(
        path.resolve(process.cwd(), '../client/.env.example'),
        'utf8'
      );
      assert.match(prodEnv, /^VITE_ENABLE_TEST_PAYMENT_SIMULATION=false$/m);
    });
  });

  describe('7. Razorpay Deposit Regression (Non-Prod & Production)', () => {
    it('creates Razorpay deposit intent and verifies HMAC signature to credit wallet', async () => {
      const prevKeyId = process.env.RAZORPAY_KEY_ID;
      const prevFinOps = process.env.FINANCIAL_OPERATIONS_ENABLED;
      process.env.NODE_ENV = 'production';
      process.env.FINANCIAL_OPERATIONS_ENABLED = 'true';
      process.env.RAZORPAY_KEY_ID = 'rzp_live_regression_key_12345';
      const walletBefore = wallets.get(String(userId)).balance;

      try {
        const intentRes = await fetch(`${baseUrl}/api/v1/wallet/deposit/intent`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${userToken}`,
          },
          body: JSON.stringify({
            amount: 750,
            provider: 'razorpay',
            idempotencyKey: 'rzp_reg_001',
          }),
        });

        assert.strictEqual(intentRes.status, 201);
        const intentData = await intentRes.json();
        assert.strictEqual(intentData.success, true);
        assert.strictEqual(intentData.data.provider, 'razorpay');
        assert.ok(intentData.data.orderId);
        assert.strictEqual(intentData.data.mockSignature, undefined);

        const paymentId = 'pay_rzp_regression_001';
        const signature = crypto
          .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
          .update(`${intentData.data.orderId}|${paymentId}`)
          .digest('hex');

        const verifyRes = await fetch(`${baseUrl}/api/v1/wallet/deposit/verify`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${userToken}`,
          },
          body: JSON.stringify({
            depositReference: intentData.data.depositReference,
            orderId: intentData.data.orderId,
            paymentId,
            signature,
          }),
        });

        assert.strictEqual(verifyRes.status, 200);
        const verifyData = await verifyRes.json();
        assert.strictEqual(verifyData.success, true);
        assert.strictEqual(wallets.get(String(userId)).balance, walletBefore + 750);
      } finally {
        process.env.RAZORPAY_KEY_ID = prevKeyId;
        if (prevFinOps === undefined) delete process.env.FINANCIAL_OPERATIONS_ENABLED;
        else process.env.FINANCIAL_OPERATIONS_ENABLED = prevFinOps;
      }
    });
  });

  describe('8 & 9. UTR Duplicate Prevention & Admin Approval Wallet Credit', () => {
    it('prevents duplicate UTR submissions and credits wallet only upon admin approval', async () => {
      const prevFinOps = process.env.FINANCIAL_OPERATIONS_ENABLED;
      process.env.NODE_ENV = 'production';
      process.env.FINANCIAL_OPERATIONS_ENABLED = 'true';
      process.env.BANK_TRANSFER_ENABLED = 'true';
      process.env.BANK_DEPOSIT_ENABLED = 'true';
      setValidBankEnv();

      try {
        const walletBefore = wallets.get(String(userId)).balance;

      // 1. User submits manual bank transfer with UTR
      const submitRes = await fetch(`${baseUrl}/api/v1/wallet/deposit/bank-transfer`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${userToken}`,
        },
        body: JSON.stringify({
          amount: 1200,
          utr: 'UTR556677889900',
          paymentDate: new Date().toISOString(),
          payerName: 'Nikhil Payer',
          receiptNotes: 'NEFT from ICICI',
        }),
      });

      assert.strictEqual(submitRes.status, 201);
      const submitData = await submitRes.json();
      assert.strictEqual(submitData.deposit.status, 'PENDING_VERIFICATION');
      assert.strictEqual(wallets.get(String(userId)).balance, walletBefore);

      // 2. Duplicate UTR must be rejected with 400
      const dupRes = await fetch(`${baseUrl}/api/v1/wallet/deposit/bank-transfer`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${userToken}`,
        },
        body: JSON.stringify({
          amount: 1200,
          utr: 'UTR556677889900',
          paymentDate: new Date().toISOString(),
          payerName: 'Nikhil Payer',
        }),
      });
      assert.strictEqual(dupRes.status, 400);
      assert.strictEqual(wallets.get(String(userId)).balance, walletBefore);

      // 3. Admin approves deposit -> wallet credited atomically once
      const depositId = submitData.deposit._id;
      const approveRes = await fetch(
        `${baseUrl}/api/v1/wallet/admin/deposits/${depositId}/approve`,
        {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${adminToken}`,
          },
          body: JSON.stringify({
            adminNotes: 'Verified against HDFC statement',
            verificationSource: 'HDFC Bank Corporate NetBanking',
          }),
        }
      );

      assert.strictEqual(approveRes.status, 200);
      const approveData = await approveRes.json();
      assert.strictEqual(approveData.success, true);
      assert.strictEqual(wallets.get(String(userId)).balance, walletBefore + 1200);
      } finally {
        if (prevFinOps === undefined) delete process.env.FINANCIAL_OPERATIONS_ENABLED;
        else process.env.FINANCIAL_OPERATIONS_ENABLED = prevFinOps;
      }
    });
  });
});
